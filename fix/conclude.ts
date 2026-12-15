import { BODY_LIMIT, fitted, type Cleaned } from "../shared/clean.js";
import * as path from "node:path";
import type { GitFetcher } from "../engine/git.js";
import { GitHubError } from "../engine/github.js";
import { WriteFailed, type Lease, type Limits, type Writer } from "../engine/writer.js";
import { checkBundle } from "../shared/bundle.js";
import { SecretFound } from "../shared/secrets.js";
import { describe, pullRequestNumber, tolerated } from "../shared/command-helpers.js";
import type { CheckoutIo } from "../shared/command-io.js";
import { workflowRunUrl } from "../shared/common.js";
import { COMMANDS } from "../shared/contract.js";
import type { InputValues } from "../shared/env.js";
import { choice, json, matching, object, optional, readDirectory, text, NO_TEXT } from "../shared/hand-over.js";
import { loopAccounts } from "../shared/loop-accounts.js";
import { BLOCKED_LABEL, FIX_LABEL, fixStagedRef, REVIEW_LABEL, USAGE_LIMIT } from "../shared/record.js";
import { checkRescueRef, keepSetAside, rescueCompareUrl, rescueHowTo, savedOn, unpushedButKept, unsavedForSecret } from "../shared/rescue.js";
import { stagedParser, stagedSection, stopParts } from "../shared/staging.js";
import { limitEnding } from "../shared/usage-limit.js";
import { present, rescueIgnored, setAsideNote } from "./hand-over.js";

type Declared = (typeof COMMANDS)["fix:conclude"];
type Inputs = InputValues<Declared["inputs"]>;
/** With a fetcher, which fetches a set-aside rescue before it is kept (#578). */
type Io = CheckoutIo<Declared["outputs"]> & { readonly fetcher: GitFetcher };

/**
 * `fix:conclude` (#469): how every fix run ends, success included. It runs
 * `always()`, after `fix:publish`, and writes in the loop's one order: every
 * result posted, then `agent:fix` off, then `agent:blocked` where the run
 * stopped.
 *
 * - **A pre-flight that died before deciding**: `agent:fix` off, and nothing
 *   else, since nothing is known to say.
 * - **A run that finished**, `fix:publish` included: `agent:fix` off. Every
 *   other word of a finished run is publish's.
 * - **A run that stopped**, the agent's job's or this job's: its commits
 *   rescued, where nothing was pushed to the pull request; the failure
 *   comment, with the reason and the retry the ending calls for; `agent:fix`
 *   off; `agent:blocked`.
 * - **A run the plan's usage limit stopped** (#635), where nothing was pushed
 *   and no note posted: its commits rescued, as for any stop. On the service,
 *   the comment saying it will resume after the reset, and nothing more:
 *   `agent:fix` stays on and `agent:blocked` is not added, since the service
 *   resumes it. On Actions, the comment giving the reset time and saying to
 *   add `agent:fix` after it, then `agent:fix` off and `agent:blocked`. Not
 *   worded as a fix that failed either way. A second such stop with no add of
 *   the label since the first ends as a run that stopped.
 *
 * What ran and how it ended are inputs, each job's result and each step's
 * outcome as the adapter saw it, and this works out the ending from them.
 * What publish did, and the reasons `fix:prepare`, the runner and
 * `fix:bundle` stopped with, it reads from each producer's own directory
 * (ADR 0006), so which reason the comment gives is decided here, in the order
 * the publish job's failure step read them.
 *
 * Every write is tolerated, as the shell before it tolerated each with
 * `|| true`, `continue-on-error` or a warning: a run that cannot comment still
 * takes its label off, and a rescue that fails is said and skipped.
 */
export const conclude = async (inputs: Inputs, io: Io): Promise<void> => {
  const pr = pullRequestNumber(inputs.PR_NUMBER);
  const accounts = loopAccounts(inputs.AGENT_LOOP_LOGINS);
  const ending = endingOf(inputs);
  if (ending.kind === "refused") {
    // The gate said it and took the label off: there is nothing left to say.
    console.log("The gate refused this run and said why, so there is nothing to conclude.");
    return;
  }
  const started = commit(inputs.HEAD_SHA);

  // What each producer left, read and checked before the first write.
  const published = readDirectory(COMMANDS["fix:conclude"].inputs.PUBLISH_DIR, inputs.PUBLISH_DIR, {
    "published.json": json(
      object({
        pushed: FLAG,
        head: optional(matching(/[0-9a-f]{40}/, "a full commit id")),
        notesPosted: FLAG,
        nothingToDo: FLAG,
        rescueNoted: FLAG,
        staged: stagedParser(fixStagedRef(pr)),
      }),
    ),
    "failure_reason.txt": text,
  }, { server: inputs.GITHUB_SERVER_URL });
  const prepared = readDirectory(COMMANDS["fix:conclude"].inputs.PREPARE_DIR, inputs.PREPARE_DIR, {
    "failure_reason.txt": text,
  }, { server: inputs.GITHUB_SERVER_URL });
  const handOver = readRunner(inputs);
  const bundled = readDirectory(COMMANDS["fix:conclude"].inputs.BUNDLE_DIR, inputs.BUNDLE_DIR, {
    "branch.bundle": present,
    "failure_reason.txt": text,
  }, { server: inputs.GITHUB_SERVER_URL });

  const { workflow, loop } = io.writers(LIMITS);

  // A rescue the runner set aside, said however the run ended, wherever
  // publish did not say it: it did not run, or stopped before its first write
  // (reading the pull request or checking the hand-over), or GitHub refused
  // its note. What it said, it records in `published.json`.
  const setAside = handOver["rescue_ignored.json"];
  if (setAside !== undefined && published["published.json"]?.rescueNoted !== true) {
    await tolerated(`Could not say on PR #${pr} that ${setAside.branch} was set aside.`, () =>
      workflow.comment(pr, setAsideNote(setAside.branch)),
    );
  }

  if (ending.kind === "undecided" || ending.kind === "finished") {
    await removeTrigger(pr, workflow);
    return;
  }

  const state = published["published.json"];
  const pushed = state?.pushed === true;
  const reason = ending.reason({
    prepare: prepared["failure_reason.txt"],
    runner: handOver["failure_reason.txt"],
    bundle: bundled["failure_reason.txt"],
    publish: published["failure_reason.txt"],
  });
  const saved = pushed ? { kind: "none" as const } : await rescueCommits(inputs, io, loop, started, bundled["branch.bundle"] !== undefined, setAside?.movedPast);

  // The plan's usage limit (#635) is a wait, not a fix that failed, and said
  // as one. Not where anything was pushed or posted, whose retry is a review.
  // A rescue is made as for any stop, and the run that resumes builds on it.
  const limited =
    pushed || state?.notesPosted === true
      ? undefined
      : await limitEnding({ reason, orchestrator: inputs.ORCHESTRATOR, item: pr, label: FIX_LABEL, github: io.github, accounts, now: new Date() });
  if (limited?.kind === "resumes") {
    await tolerated(`Could not post the usage-limit comment on PR #${pr}.`, () =>
      workflow.comment(pr, USAGE_LIMIT.resumes(FIX_LABEL, limited.until, limited.stopped)),
    );
    return;
  }
  // A protected change publish staged for approval (#903), shown in a section
  // under the opening, with publish's reason, how to approve it and the marker
  // the gate reads it from. The opening says only that it waits: the section
  // is cut out of every comment an agent is handed, and the rest is not.
  const staged = state?.staged;
  const compare = staged === undefined ? undefined : rescueCompareUrl(inputs.GITHUB_SERVER_URL, inputs.GITHUB_REPOSITORY, started, staged.sha);
  // A protected change that could not be staged either (#931) names its paths
  // only below the opening, in the part no agent is handed.
  const { opening, shown } = stopParts(
    reason,
    staged === undefined
      ? undefined
      : stagedSection({ reason, staged, trigger: FIX_LABEL, then: "asks for the re-review", ...(compare === undefined ? {} : { compare }) }),
  );
  const comment =
    limited === undefined
      ? fitted(
          (part) => failureComment(inputs, part(opening as Cleaned), retryOf(pushed, state?.notesPosted === true, saved, inputs.RESCUE_REF)),
          BODY_LIMIT - shown.length,
        ) + shown
      : USAGE_LIMIT.waits(FIX_LABEL, limited.until, workflowRunUrl(inputs));

  await tolerated(`Could not post the failure comment on PR #${pr}.`, () => workflow.comment(pr, comment));
  await removeTrigger(pr, workflow);
  await tolerated(undefined, () => workflow.addLabel(pr, BLOCKED_LABEL));
};

/**
 * The runner's two files, which the agent's runner can write anything into,
 * each read on its own. The reason is text, which always reads. The
 * set-aside note is checked against this pull request's rescue ref, and
 * one that does not read is said and skipped rather than stopping this: a
 * hand-over nobody can trust must not keep the run's label on, nor cost the
 * comment the reason the runner gave beside it. On a finished agent's run
 * `fix:publish` refuses the same note, and the comment gives its reason.
 */
const readRunner = (
  inputs: Inputs,
): { readonly "failure_reason.txt"?: string | undefined; readonly "rescue_ignored.json"?: { readonly branch: string; readonly movedPast: string } | undefined } => {
  const declared = COMMANDS["fix:conclude"].inputs.FIX_DIR;
  const skipped = () => undefined;
  const reason = readDirectory(declared, inputs.FIX_DIR, { "failure_reason.txt": text, "rescue_ignored.json": skipped }, { server: inputs.GITHUB_SERVER_URL })[
    "failure_reason.txt"
  ];
  try {
    const note = readDirectory(declared, inputs.FIX_DIR, {
      "failure_reason.txt": skipped,
      "rescue_ignored.json": rescueIgnored(inputs.RESCUE_REF),
    }, NO_TEXT)["rescue_ignored.json"];
    return { "failure_reason.txt": reason, "rescue_ignored.json": note };
  } catch (error) {
    console.log(`::warning::${describe(error)} So no rescue is said to have been set aside here.`);
    return { "failure_reason.txt": reason };
  }
};

/** The reasons a stopped run can give, each where its producer wrote one. */
interface Reasons {
  readonly prepare: string | undefined;
  readonly runner: string | undefined;
  readonly bundle: string | undefined;
  readonly publish: string | undefined;
}

/**
 * How the run ended, from what the adapter reported: the gate's decision and
 * result, the agent's job's result, and the outcome of each of this job's
 * steps that runs before this one. A stopped run's `reason` is chosen once
 * the producers' files are read.
 */
type Ending =
  | { readonly kind: "refused" }
  | { readonly kind: "undecided" }
  | { readonly kind: "finished" }
  | { readonly kind: "stopped"; readonly reason: (reasons: Reasons) => string };

const endingOf = (inputs: Inputs): Ending => {
  if (inputs.REFUSED === "true") return { kind: "refused" };
  // The pre-flight died before it decided, or was cancelled there: whether
  // this run was ever the pull request's is not known, so nothing is said.
  if (inputs.REFUSED === "") return { kind: "undecided" };

  // Cancelled is not failed (#220), and a job that reached its limit is
  // cancelled too, or may read as failed: so a cancel, and a failure that left
  // no reason, are measured against the time limit, which the adapter
  // measured. A reason file is not read on either; what wrote one was stopped,
  // not failing.
  const measured = (otherwise: string): string =>
    inputs.TIMED_OUT === "true"
      ? `It timed out after ${inputs.TIMEOUT_MINUTES} minutes. The repository variable \`AGENT_TIMEOUT_MINUTES\` raises the limit.`
      : otherwise;
  const stopped = (reason: (reasons: Reasons) => string): Ending => ({ kind: "stopped", reason });
  // An approval (#903) runs no agent and fetches no hand-over: its agent's
  // job and its download are skipped, which is how it goes well.
  const approving = inputs.APPROVED !== "";
  const checked: readonly (readonly [string, (reasons: Reasons) => string])[] = [
    [inputs.MINT_OUTCOME, () => MINT_FAILED],
    ...(approving ? [] : [[inputs.DOWNLOAD_OUTCOME, () => DOWNLOAD_FAILED] as const]),
    [inputs.PUBLISH_OUTCOME, ({ publish }) => publish?.trim() || NO_REASON],
  ];
  const steps = checked.map(([outcome]) => outcome);

  if (inputs.AGENT_RESULT === (approving ? "skipped" : "success")) {
    // The agent finished; what stopped is the first of this job's steps that
    // did not succeed. A step a cancel skipped did not fail. The mint wrote
    // its reason where only a step in its own job could read it, so the
    // sentence is said here, word for word as `.github/actions/loop-token`
    // writes it, and a test holds the two equal.
    for (const [outcome, reason] of checked) {
      if (outcome === "success") continue;
      return stopped(outcome === "failure" ? reason : () => CANCELLED);
    }
    return { kind: "finished" };
  }

  if (inputs.GATE_RESULT === "cancelled" || inputs.AGENT_RESULT === "cancelled" || steps.includes("cancelled")) {
    return stopped(() => measured(CANCELLED));
  }
  // The agent's job failed, or never ran behind a gate that failed after it
  // claimed the run: the gate's reason, which its job hands on as an output
  // since its file is on its own runner; then `fix:prepare`'s, for an agent's
  // job that stopped before the runner started, then the runner's, and
  // failing that `fix:bundle`'s, for an agent's job that failed only at the
  // bundle.
  const gate = inputs.GATE_RESULT === "failure" ? inputs.GATE_REASON.trim() : "";
  return stopped(({ prepare, runner, bundle }) => {
    const reason = gate || prepare?.trim() || runner?.trim() || bundle?.trim();
    if (reason !== undefined && reason !== "") return reason;
    return inputs.AGENT_RESULT === "failure" ? measured(NO_REASON) : NO_REASON;
  });
};

const CANCELLED = "It was cancelled before it finished, by hand or by GitHub.";
const NO_REASON = "It stopped without giving a reason. The workflow run's log has the details.";
export const MINT_FAILED =
  "Couldn't mint a token for the loop's GitHub App, so nothing was written with it. Check that `AGENT_APP_ID` and `AGENT_APP_PRIVATE_KEY` belong to the same App, and that the App is installed on this repository.";
const DOWNLOAD_FAILED = "The agent finished, but what it handed over could not be fetched from its job, so nothing was pushed or posted.";

/** What became of a stopped run's commits. */
type Saved =
  | { readonly kind: "none" }
  /**
   * `compare` is the link to the rescued commits' diff, where there is a repository to link (#924), and `kept`
   * the side ref a set-aside rescue was kept on before the push (#578).
   */
  | { readonly kind: "rescued"; readonly compare?: string; readonly kept?: string }
  | { readonly kind: "no token" }
  /**
   * A set-aside rescue that could not be kept, so nothing was pushed over it (#578), or one kept on its
   * side branch before GitHub refused the run's own push, which `why` names beside the refusal (#773);
   * `why` as the comment says it.
   */
  | { readonly kind: "unsaved"; readonly why: string };

/**
 * **A stopped run's commits, kept on a side branch** (#303): the rescue
 * branch, with a fixed name, and never the pull request's. A commit pushed
 * there would stand on the pull request's head unverified and with no
 * verdict, so rescued work reaches the pull request only through the resumed
 * run's own push, after its verify. Nothing else: no pull request, no review
 * asked for, no label.
 *
 * Only where nothing was pushed to the pull request, which the caller checks,
 * and where there is a bundle: none is a run with no commits ahead of the
 * head it started from. The bundle is checked as `fix:publish` checks it, and
 * one that fails a check is not rescued.
 *
 * Under a lease on the rescue as it is read here: a run that stops again
 * overwrites the earlier rescue, which it started from and so holds all of,
 * and nothing that moved it in between is lost silently. **A rescue the
 * runner set aside** (#578), at `setAside`, the run does not hold, so it is
 * kept on a branch of its own first and the push is leased on it; where it
 * cannot be kept, nothing is pushed over it, and the comment says why. With
 * the loop's token, as `fix:publish` pushes, since the agent's commits may touch a
 * workflow file; a mint that failed leaves none to push with, which the
 * comment says.
 */
const rescueCommits = async (
  inputs: Inputs,
  io: Io,
  loop: Writer,
  started: string,
  bundled: boolean,
  setAside: string | undefined,
): Promise<Saved> => {
  if (!bundled) {
    console.log("No commits ahead of the head this run started from, so there is nothing to rescue.");
    return { kind: "none" };
  }
  const rescue = checkRescueRef(inputs.RESCUE_REF);
  // The token first: with none there is nothing to push with whatever the
  // bundle holds, and checked after the bundle, a check that failed for
  // another reason (no checkout to place it in) would hide that the commits
  // went unsaved.
  if (inputs.LOOP_TOKEN === "" || inputs.MINT_OUTCOME !== "success") {
    console.log(`::warning::The loop's token was not minted, so the agent's commits were not saved on ${rescue}.`);
    return { kind: "no token" };
  }
  let tip: string;
  try {
    tip = await checkBundle(io.git, path.join(inputs.BUNDLE_DIR, "branch.bundle"), inputs.BRANCH, started, { unless: "rescued" });
  } catch (error) {
    console.log(`::warning::${describe(error)}`);
    // A secret is said in the comment, so its commits are not taken for none (#890).
    return error instanceof SecretFound ? { kind: "unsaved", why: unsavedForSecret(error, inputs.GITHUB_SERVER_URL) } : { kind: "none" };
  }

  let lease: Lease;
  let kept: string | undefined;
  if (setAside === undefined) {
    try {
      lease = { tip: await io.github.refTip(rescue) };
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) {
        console.log(`::warning::Could not read ${rescue}, so the agent's commits were not saved there: ${describe(error)}`);
        return { kind: "none" };
      }
      lease = { absent: true };
    }
  } else {
    const side = await keepSetAside(io.fetcher, loop, rescue, setAside);
    if (side.kind === "unkept") {
      console.log(`::warning::The commits set aside on ${rescue} could not be kept on ${side.ref}, so the agent's commits were not pushed over them.`);
      return { kind: "unsaved", why: UNKEPT(side.ref, side.why) };
    }
    kept = side.ref;
    lease = { tip: setAside };
  }
  try {
    await loop.pushRef({ ref: rescue, commit: tip, lease });
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    console.log(`::warning::Could not push the agent's commits to ${rescue}, so nothing was rescued. Git's reply is in the write log.`);
    // A kept side branch is named, so its commits are not taken for lost (#773).
    return kept === undefined ? { kind: "none" } : { kind: "unsaved", why: unpushedButKept(kept) };
  }
  console.log(`Rescued the agent's commits, up to ${tip}, to ${rescue}.`);
  const compare = rescueCompareUrl(inputs.GITHUB_SERVER_URL, inputs.GITHUB_REPOSITORY, started, tip);
  return { kind: "rescued", ...(compare === undefined ? {} : { compare }), ...(kept === undefined ? {} : { kept }) };
};

/** Why the run's commits went unsaved where a set-aside rescue could not be kept, as the comment says it after "were not saved on `<rescue>`:". */
const UNKEPT = (side: string, why: string): string =>
  `the earlier commits this run set aside there could not be kept on \`${side}\` first, so the rescue was left as it was rather than lose them. ` +
  `${why.charAt(0).toUpperCase()}${why.slice(1)}`;

/**
 * What to do next, which depends on what the run left behind (#105).
 * Everything after the push can fail on a branch that already moved: the
 * replies, the comments and the re-review. "Add `agent:fix` to retry" is the
 * wrong answer to all three, since the threads are answered by then and stay
 * open until a review verifies the fix (#111), so a second fix run would
 * answer them twice. A rescue is named whatever else it says, and is the
 * retry where nothing else was: adding the label resumes from it.
 */
const retryOf = (pushed: boolean, noted: boolean, saved: Saved, rescue: string): string => {
  const plain = `To try again, add \`${FIX_LABEL}\`.`;
  const retry = pushed
    ? `Its changes were pushed before it stopped, so running it again would repeat work. Fix the problem above, then add \`${REVIEW_LABEL}\`.`
    : noted
      ? `Its out-of-scope notes were posted before it stopped, so running it again would repeat work. Fix the problem above, then add \`${REVIEW_LABEL}\` to have them ruled on.`
      : plain;
  if (saved.kind === "rescued") {
    const kept =
      saved.kept === undefined
        ? ""
        : ` The earlier commits it set aside are kept on \`${saved.kept}\`, which nothing resumes from; delete it with \`git push origin :${saved.kept}\` once you are done with them.`;
    return retry === plain
      ? `${savedOn(rescue, saved.compare)}. To resume from them, add \`${FIX_LABEL}\`.${kept} ${rescueHowTo(rescue)}`
      : `${retry} ${savedOn(rescue, saved.compare)}, and adding \`${FIX_LABEL}\` resumes from them.${kept} ${rescueHowTo(rescue)}`;
  }
  if (saved.kind === "unsaved") return `${retry} Its commits were not saved on \`${rescue}\`: ${saved.why}`;
  if (saved.kind === "no token") {
    return `${retry} Its commits were not saved on \`${rescue}\`: the loop's token was not minted, so there was nothing to push them with.`;
  }
  return retry;
};

/**
 * One pattern for every run that stopped (#253): the reason as a sentence,
 * starting with a capital and ending in a full stop, then the run and what to
 * do.
 */
const failureComment = (inputs: Inputs, reason: string, retry: string): string => {
  const trimmed = reason.trim();
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  const sentence = /[.!?]$/.test(capital) ? capital : `${capital}.`;
  // No run, no link: the service has no run page, and `[Workflow run]()` links nowhere.
  const runUrl = workflowRunUrl(inputs);
  return `**\`${FIX_LABEL}\` stopped:** ${sentence}\n\n${runUrl === undefined ? "" : `[Workflow run](${runUrl}) · `}${retry}\n`;
};

/**
 * The trigger label comes off however the run ends (#236), so it never
 * outlives the run, except where the plan's usage limit stopped it on the service (#635),
 * which keeps it on so the run resumes. Unlike review and update-branch, a fix run whose pull
 * request moved while it worked does **not** ask for itself again: a second
 * fix run reads the same threads, which stay open until a review verifies
 * them (#111), and answers them twice. A push made during a fix makes this
 * run's own push fail its lease anyway, which is `agent:blocked` and a
 * human's call.
 */
const removeTrigger = (pr: number, workflow: Writer): Promise<boolean> => tolerated(undefined, () => workflow.removeLabel(pr, FIX_LABEL));

/**
 * What conclude may write, and how many of each (ADR 0005): the rescue push,
 * and before it the push keeping a set-aside rescue (#578), two comments (the rescue-set-aside note and the failure comment),
 * `agent:fix` off and `agent:blocked` on.
 */
const LIMITS: Limits = { pushRef: 2, comment: 2, removeLabel: 1, addLabel: 1 };

const FLAG = choice([true, false]);

const commit = (value: string): string => {
  if (!/^[0-9a-f]{40}$/.test(value)) {
    throw new Error(`HEAD_SHA is ${JSON.stringify(value)}, which is not a full commit id, so there is no head to check the agent's commits against.`);
  }
  return value;
};
