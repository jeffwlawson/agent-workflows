import { fitted, type Cleaned } from "../shared/clean.js";
import type { PullRequest } from "../engine/read.js";
import { WriteFailed, type Limits, type Writer } from "../engine/writer.js";
import { describe, pullRequestNumber, tolerated } from "../shared/command-helpers.js";
import type { CommandIo } from "../shared/command-io.js";
import { workflowRunUrl } from "../shared/common.js";
import { COMMANDS } from "../shared/contract.js";
import type { InputValues } from "../shared/env.js";
import { choice, json, matching, object, optional, readDirectory, text } from "../shared/hand-over.js";
import { isWorkflowBot, loopAccounts, type LoopAccounts } from "../shared/loop-accounts.js";
import {
  BLOCKED_LABEL,
  FIX_LABEL,
  FIX_ROUND_STATUS,
  MERGE_LABEL,
  PRD_BRANCH_PREFIX,
  REVIEW_LABEL,
  SERVICE_ORCHESTRATOR,
  UPDATE_BRANCH_LABEL,
  USAGE_LIMIT,
  VERDICT_CONTEXT,
} from "../shared/record.js";
import { roundHeader, withHeader } from "../shared/round-header.js";
import { limitEnding, type LimitEnding } from "../shared/usage-limit.js";
import { newestVerdict } from "../shared/verdict-status.js";
import { roundHeaderData } from "./hand-over.js";

/**
 * `review:conclude`: how every review run ends, success included (#408,
 * #419). It runs `always()`, after `review:publish`, and writes in the loop's
 * one order: every result posted, then `agent:review` off, then the label that
 * names the next step.
 *
 * - **A refusal** the review job decided and could not say: the note, then
 *   `agent:review` off, then `agent:blocked` where a maintainer has to act.
 * - **A run that did not finish**, the review job's or this job's: the error
 *   verdict, the failure comment, `agent:review` off, `agent:blocked`.
 * - **A run the plan's usage limit stopped** (#635): the error verdict, then
 *   on the service the comment saying it will resume after the reset, and
 *   nothing more: `agent:review` stays on, `agent:blocked` is not added, and
 *   `ended.json` says `resumes`, since the service resumes it. On Actions,
 *   the comment giving the reset time and saying to add the label after it,
 *   then `agent:review` off and `agent:blocked`. A second such stop with no
 *   add of the label since the first ends as a run that did not finish.
 * - **A review that was posted**: `agent:blocked` off, the ready mark, the
 *   note that no automatic fix round is starting where one of #200's stops
 *   kept it from asking (#425), then `agent:review` off, and the hand-off:
 *   `agent:review` again where the head moved while the review ran, else
 *   `agent:fix` where it asked for a round, else, on an approval of a pull
 *   request carrying `agent:merge`, that label re-added for the merge gate
 *   (#589).
 *
 * "A failed hand-off is not a failed review" used to be step order: the error
 * verdict sat above the hand-off, so a hand-off that failed after the review
 * was posted could not reach it. It is data now (#399). What ran and how it
 * ended are inputs, each step's outcome as the adapter saw it, and this works
 * out the ending from them, so a hand-off that fails is said as one and ends
 * red, and posts no error verdict over the one the review posted.
 *
 * Every write the loop can live without is tolerated, as the shell before it
 * tolerated each with `|| true` or a warning: a run that cannot comment still
 * takes its label off. The one throw is a fix round the review asked for that
 * does not start, which the job's result has to say, since the advance job
 * reads "everything posted" off it.
 */
export const conclude = async (
  inputs: InputValues<(typeof COMMANDS)["review:conclude"]["inputs"]>,
  io: CommandIo<(typeof COMMANDS)["review:conclude"]["outputs"]>,
): Promise<void> => {
  const pr = pullRequestNumber(inputs.PR_NUMBER);
  // The loop's accounts (#376), read and checked before the first write, like
  // what publish left: its URL where it posted, and its reason where it stopped.
  const accounts = loopAccounts(inputs.AGENT_LOOP_LOGINS);
  const published = readDirectory(COMMANDS["review:conclude"].inputs.PUBLISH_DIR, inputs.PUBLISH_DIR, {
    "published.json": json(object({ reviewUrl: LINK, header: optional(roundHeaderData), maintainerOnly: optional(choice([true])) })),
    "failure_reason.txt": text,
  }, { server: inputs.GITHUB_SERVER_URL });
  const ending = endingOf(inputs, published["failure_reason.txt"]);
  const { workflow, loop } = io.writers(LIMITS);
  const say = { pr, workflow };

  if (ending.kind === "undecided") {
    // The review job was cancelled before its gate decided anything: nothing
    // is known to say, and the label is all there is to take off.
    await removeTrigger(say);
    io.outputs.writeJson("ended.json", { moved: false });
    return;
  }

  if (ending.kind === "refused") {
    // The pre-flight's refusal (#257). A closed pull request gets the note
    // alone (#253): there is nothing left for anyone to act on.
    await tolerated(`Could not post the refusal comment on PR #${pr}.`, () =>
      workflow.comment(pr, `**\`${REVIEW_LABEL}\` didn't run:** ${inputs.REFUSAL}`),
    );
    await removeTrigger(say);
    if (inputs.BLOCKED === "true") await tolerated(undefined, () => workflow.addLabel(pr, BLOCKED_LABEL));
    io.outputs.writeJson("ended.json", { moved: false });
    return;
  }

  if (ending.kind === "stopped") {
    // The plan's usage limit (#635) is a wait, not a failure: one ending of
    // its own, which resumes by itself on the service.
    const limited = await limitEnding({
      reason: ending.reason,
      orchestrator: inputs.ORCHESTRATOR,
      item: pr,
      label: REVIEW_LABEL,
      github: io.github,
      accounts,
      now: new Date(),
    });
    if (limited !== undefined) {
      await limitStopped(inputs, say, limited);
      io.outputs.writeJson("ended.json", { moved: false, resumes: limited.kind === "resumes" });
      return;
    }
    await stopped(inputs, say, ending.comment);
    io.outputs.writeJson("ended.json", { moved: false });
    return;
  }

  // The review is posted. publish wrote its URL the moment it was, so a
  // finished publish without one is a publish this cannot read.
  const reviewUrl = published["published.json"]?.reviewUrl;
  if (reviewUrl === undefined) {
    throw new Error(
      "review:publish finished but handed over no `published.json`, so the posted review cannot be linked and nothing after it was done. Check the run's log, then add `agent:review` again.",
    );
  }

  // The label an earlier run left: a review that finished clears its block,
  // and one that failed adds it straight back.
  await tolerated(undefined, () => workflow.removeLabel(pr, BLOCKED_LABEL));
  await markReady(inputs, pr, loop);
  const header = published["published.json"]?.header;
  // Not where every open finding is maintainer-only (#974): no round could
  // close them, the review's own line already asks for the step and
  // `agent:review`, and a note offering `agent:fix` would say the opposite.
  if (published["published.json"]?.maintainerOnly !== true) {
    await sayStopped(inputs, say, header === undefined ? undefined : roundHeader(header.scope, "review", header.number));
  }
  await removeTrigger(say);

  const live = await readLive(io, pr);
  const moved = await askAgainIfMoved(inputs, say, loop, live);
  // Before the hand-off, which may stop this: the advance job reads both
  // either way, and a round that did not start still has a posted review.
  io.outputs.writeJson("ended.json", { moved, reviewUrl });
  if (moved) return;

  if (inputs.VERDICT === "changes recommended" && inputs.FIX_ROUND === "true") {
    await startFixRound(inputs, io, { pr, loop, live, reviewUrl, accounts });
  } else if (inputs.VERDICT === "approval recommended") {
    await handOffToMerge(inputs, pr, loop, live);
  }
};

/**
 * How the run ended, from what the adapter reported: the review job's result
 * and outputs, and the outcome of each of this job's steps that runs before
 * this one. `comment` is the failure comment's body, where it stopped.
 */
type Ending =
  | { readonly kind: "undecided" }
  | { readonly kind: "refused" }
  | { readonly kind: "stopped"; readonly comment: string; readonly reason?: string }
  | { readonly kind: "posted" };

type Inputs = InputValues<(typeof COMMANDS)["review:conclude"]["inputs"]>;

const endingOf = (inputs: Inputs, publishReason: string | undefined): Ending => {
  if (inputs.PROCEED === "false") return { kind: "refused" };
  const runUrl = workflowRunUrl(inputs);
  // Within GitHub's limit (#391), cut in the reason and never in the loop's lines.
  const stoppedWith = (reason: string): Ending => ({
    kind: "stopped",
    comment: fitted((part) => stoppedComment(part(reason as Cleaned), runUrl)),
    reason,
  });
  // A gate that failed before it decided (#420), as a package that would not
  // install does, is a run that stopped, said with what reason it gave and
  // with no verdict, since no commit was settled. Only a cancel that early
  // has nothing to say.
  if (inputs.PROCEED !== "true") {
    return inputs.REVIEW_RESULT === "failure" ? stoppedWith(inputs.FAILURE_REASON === "" ? NO_REASON : inputs.FAILURE_REASON) : { kind: "undecided" };
  }

  if (inputs.REVIEW_RESULT === "cancelled") {
    return stoppedWith(
      inputs.TIMED_OUT === "true"
        ? `It timed out after ${inputs.TIMEOUT_MINUTES} minutes. The repository variable \`AGENT_REVIEW_TIMEOUT_MINUTES\` raises the review's own time, which its CI wait is added to.`
        : CANCELLED,
    );
  }
  if (inputs.REVIEW_RESULT !== "success") {
    // A variable the review refused before it reviewed anything is the other
    // pattern (#253): it didn't run, and the sentence says what to do. Still
    // `agent:blocked`, since the maintainer has to fix it.
    if (inputs.REFUSAL_REASON !== "") return { kind: "stopped", comment: `**\`${REVIEW_LABEL}\` didn't run:** ${inputs.REFUSAL_REASON}\n` };
    return stoppedWith(inputs.FAILURE_REASON === "" ? NO_REASON : inputs.FAILURE_REASON);
  }

  // The review finished; what stopped is the first of this job's steps that
  // did not succeed. Cancelled is not failed (#220), and a step a cancel
  // skipped did not fail either. The mint wrote its reason where only a step
  // in its own job could read it, so the sentence is said here, word for
  // word as `.github/actions/loop-token` writes it, and a test holds the two
  // equal.
  const steps: readonly (readonly [string, string | undefined])[] = [
    [inputs.MINT_OUTCOME, MINT_FAILED],
    [inputs.DOWNLOAD_OUTCOME, DOWNLOAD_FAILED],
    [inputs.PUBLISH_OUTCOME, publishReason?.trim() || NO_REASON],
  ];
  for (const [outcome, reason] of steps) {
    if (outcome === "success") continue;
    return stoppedWith(outcome === "failure" && reason !== undefined ? reason : CANCELLED);
  }
  return { kind: "posted" };
};

const CANCELLED = "It was cancelled before it finished, by hand or by GitHub.";
const NO_REASON = "It stopped without giving a reason. The workflow run's log has the details.";
export const MINT_FAILED =
  "Couldn't mint a token for the loop's GitHub App, so nothing was written with it. Check that `AGENT_APP_ID` and `AGENT_APP_PRIVATE_KEY` belong to the same App, and that the App is installed on this repository.";
const DOWNLOAD_FAILED =
  "The review finished, but what it wrote for posting could not be fetched from its job, so nothing was posted.";

/**
 * One pattern for every run that stopped (#253): the reason as a sentence,
 * starting with a capital and ending in a full stop, then the run and what to
 * do.
 */
const stoppedComment = (reason: string, runUrl: string | undefined): string => {
  const trimmed = reason.trim();
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  const sentence = /[.!?]$/.test(capital) ? capital : `${capital}.`;
  // No run, no link: the service has no run page, and `[Workflow run]()` links nowhere.
  const link = runUrl === undefined ? "" : `[Workflow run](${runUrl}) · `;
  return `**\`${REVIEW_LABEL}\` stopped:** ${sentence}\n\n${link}To try again, add \`${REVIEW_LABEL}\`.\n`;
};

interface Say {
  readonly pr: number;
  readonly workflow: Writer;
}

/**
 * A run that did not finish, said where the verdict goes and on the pull
 * request (#220, #257). The error verdict first: a status is per commit and
 * per context, so a review that died half way reads from the outside exactly
 * like one that recommended approval until something replaces it. Then the
 * comment, then this run's own label off, then `agent:blocked` (#236).
 */
const stopped = async (inputs: Inputs, { pr, workflow }: Say, comment: string): Promise<void> => {
  await errorVerdict(inputs, workflow, "The review run did not finish, so there's no verdict. Check the run, then re-add agent:review.");
  await tolerated(`Could not post the failure comment on PR #${pr}.`, () => workflow.comment(pr, comment));
  await removeTrigger({ pr, workflow });
  await tolerated(undefined, () => workflow.addLabel(pr, BLOCKED_LABEL));
};

/**
 * **A run the plan's usage limit stopped** (#635): the error verdict too,
 * since the head has no verdict either way, then the limit's own comment. On
 * the service the label stays on and nothing more is written, since the item
 * waits on the run that resumes it; on Actions the label comes off and
 * `agent:blocked` goes on, as for any stop, since a person adds it again.
 */
const limitStopped = async (inputs: Inputs, { pr, workflow }: Say, limited: LimitEnding): Promise<void> => {
  await errorVerdict(inputs, workflow, "The review hit the plan's usage limit, so there's no verdict yet.");
  const comment =
    limited.kind === "resumes"
      ? USAGE_LIMIT.resumes(REVIEW_LABEL, limited.until, limited.stopped)
      : USAGE_LIMIT.waits(REVIEW_LABEL, limited.until, workflowRunUrl(inputs));
  await tolerated(`Could not post the usage-limit comment on PR #${pr}.`, () => workflow.comment(pr, comment));
  if (limited.kind === "resumes") return;
  await removeTrigger({ pr, workflow });
  await tolerated(undefined, () => workflow.addLabel(pr, BLOCKED_LABEL));
};

/** The error verdict on the reviewed commit, where the review named one, saying `description`. */
const errorVerdict = async (inputs: Inputs, workflow: Writer, description: string): Promise<void> => {
  const sha = inputs.REVIEWED_SHA;
  if (sha === "") {
    console.log("::warning::The review job named no reviewed commit, so no error verdict was posted.");
  } else {
    const runUrl = workflowRunUrl(inputs);
    await tolerated(
      `Could not post the failed \`${VERDICT_CONTEXT}\` verdict for ${sha}. The failure comment on the pull request is the only record of this run.`,
      () =>
        workflow.setCommitStatus({
          sha,
          context: VERDICT_CONTEXT,
          state: "error",
          description,
          ...(runUrl === undefined ? {} : { targetUrl: runUrl }),
        }),
    );
  }
};

/**
 * The trigger label comes off however the run ends (#236), except where the
 * plan's usage limit stopped it on the service (#635), which keeps it on so the run resumes;
 * after every result and before every hand-off (#257): `fix` and `update-branch` wait while it is
 * on, so it coming off is what tells them the review is posted.
 */
const removeTrigger = ({ pr, workflow }: Say): Promise<boolean> => tolerated(undefined, () => workflow.removeLabel(pr, REVIEW_LABEL));

/**
 * Ready for review, on a posted review. Draft means "the automated pipeline
 * has not finished", so the human's turn begins here and not before.
 *
 * - **Not where a fix round is about to start** (#102): the next thing to
 *   happen is another agent run. Where the hand-off does not start the round
 *   it should have, it marks the pull request ready itself.
 * - **A PRD PR stays a draft through every slice round** (PRD #222): only
 *   the final review's approval marks it.
 *
 * With the loop's token: the workflow token cannot mark a draft ready even
 * with `pull-requests: write` (docs/ADOPTING.md §1). A warning, never a
 * failure: a pull request stuck in draft is not worth failing a review over,
 * and a warning keeps it visible where `|| true` did not.
 */
const markReady = async (inputs: Inputs, pr: number, loop: Writer): Promise<void> => {
  if (inputs.FIX_ROUND === "true") return;
  if (inputs.BRANCH.startsWith(PRD_BRANCH_PREFIX) && !(inputs.ROUND === "final" && inputs.VERDICT === "approval recommended")) return;
  await tolerated(`Could not mark PR #${pr} ready for review. ${notReadyWhy(inputs)}Mark it ready by hand.`, () => loop.markReadyForReview(pr));
};

/**
 * Why a ready mark may be refused, for its warning. On the service the App
 * is always set, and the token is the dispatcher's (#904): `resolve` where it
 * was granted, or the `write` it fell back to, which lacks the Contents:
 * write the mark needs. On Actions, the workflow token, where neither the
 * App nor `AGENT_PAT` is set, cannot make it.
 */
const notReadyWhy = (inputs: Inputs): string =>
  inputs.ORCHESTRATOR === SERVICE_ORCHESTRATOR
    ? "Marking a draft ready needs Contents: write beside Pull requests: write: the service's `resolve` token has it, and the `write` token conclude holds where `resolve` was refused does not (the worker's log says which it held). "
    : "If neither the loop's App nor AGENT_PAT is set this is expected: GITHUB_TOKEN cannot do it. ";

/**
 * **A review that stops the loop says so** (#425). The verdict line is the
 * same whether or not a round starts (#297), so it never says that none is
 * coming, or why; and the absence of an `agent-fix-round` status is a sign
 * nobody reads. So where a *changes recommended* review asked for no round
 * because of one of #200's stops, a note says which, and the ways on. On a
 * PRD PR it adds to the park comment on the parent, which stays as it is.
 *
 * - **The stop the runner's row records**, taken as given: `no progress`
 *   where both apply, since `deriveVerdict` checks it first.
 * - **A count that could not be read**, with budget to spend and a token
 *   that could start a round, which `review:budget` turned into no round and
 *   a warning. Said as uncounted, never as spent.
 *
 * Not on a budget of 0, nor with neither the App nor `AGENT_PAT` set and no
 * stop: neither is a stop, since no automatic round was ever possible, and
 * the verdict line already asks for the label. Nor where every open finding
 * is maintainer-only (#974), which the caller checks: no round could close
 * them, and the verdict line asks for the step instead. Written before `agent:review`
 * comes off, as a result, so it is said whether or not the head moved: this
 * review started no round either way.
 */
const sayStopped = async (inputs: Inputs, { pr, workflow }: Say, header: string | undefined): Promise<void> => {
  if (inputs.VERDICT !== "changes recommended" || inputs.FIX_ROUND === "true") return;
  const budget = /^[0-9]+$/.test(inputs.FIX_ROUND_BUDGET) ? Number(inputs.FIX_ROUND_BUDGET) : undefined;
  if (budget === 0) return;
  const loopCanStart = inputs.LOOP_TOKEN_SOURCE === "app" || inputs.LOOP_TOKEN_SOURCE === "pat";

  let why: string;
  if (inputs.STOP === "no progress") {
    why = "the last fix round closed none of the findings it was given";
  } else if (inputs.STOP === "budget spent") {
    const prd = inputs.BRANCH.startsWith(PRD_BRANCH_PREFIX);
    // The budget is the round's on a PRD PR (#331), as the park comment says.
    const whose = !prd ? "this pull request's" : inputs.ROUND === "final" ? "the final review's" : "this slice's";
    const used = budget === undefined || inputs.FIX_ROUNDS_SPENT === "" ? "" : ` (${inputs.FIX_ROUNDS_SPENT} of ${budget})`;
    why = `${whose} automatic fix rounds are spent${used}`;
  } else if (budget !== undefined && inputs.FIX_ROUNDS_SPENT === "" && loopCanStart) {
    why =
      "the automatic fix rounds already spent could not be counted, so whether the budget allows another could not be told. The workflow run's log says why";
  } else {
    return;
  }

  const ways = [
    `- To start another fix round anyway, add \`${FIX_LABEL}\`.`,
    `- To decline a finding, reply to it saying why, then add \`${REVIEW_LABEL}\`.`,
    ...(inputs.STOP === "budget spent" ? ["- To allow more automatic fix rounds, raise the repository variable `AGENT_MAX_FIX_ROUNDS`."] : []),
  ].join("\n");
  const note = `No automatic fix round is starting: ${why}.\n\n${ways}\n`;
  await tolerated(`Could not say on PR #${pr} that no automatic fix round is starting.`, () =>
    workflow.comment(pr, header === undefined ? note : withHeader(header, note)),
  );
};

/** The pull request as it is now, or `undefined` where it cannot be read, which each arm below says in its own words. */
const readLive = async (io: CommandIo<(typeof COMMANDS)["review:conclude"]["outputs"]>, pr: number): Promise<PullRequest | undefined> => {
  try {
    return await io.github.pullRequest(pr);
  } catch (error) {
    console.log(`::warning::Could not read PR #${pr} after the review was posted: ${describe(error)}`);
    return undefined;
  }
};

/** The labels a run queued in this pull request's concurrency group carries. */
const TRIGGERS = [REVIEW_LABEL, FIX_LABEL, UPDATE_BRANCH_LABEL];

/**
 * **A request made while this run worked is not lost.** Adding `agent:review`
 * then fired nothing, since it was already on. So where the head moved on from
 * the commit this run reviewed, it asks for its own step again, with the
 * loop's token, since a label added with the workflow token starts nothing.
 *
 * **Not while another trigger label is on**: that label is a run queued in the
 * group, whose waiting slot holds one run, and a request now would cancel it
 * while pending and leave its label on with nothing behind it.
 *
 * **Whichever it does, it says the head moved**, and the fix round and the
 * advance stand down on it: this verdict is about a commit the pull request
 * has left. Never a cycle: nothing in the loop pushes while a review runs.
 */
const askAgainIfMoved = async (
  inputs: Inputs,
  { pr, workflow }: Say,
  loop: Writer,
  live: PullRequest | undefined,
): Promise<boolean> => {
  const left = inputs.REVIEWED_SHA;
  if (live === undefined || left === "" || live.state !== "open" || live.headSha === left) return false;
  const head = live.headSha;
  const busy = live.labels.filter((label) => TRIGGERS.includes(label)).join(",");
  if (busy !== "") {
    console.log(
      `::notice::PR #${pr} moved on to ${head} while this run reviewed ${left}, but it carries ${busy}, so ${REVIEW_LABEL} was not asked for again: that run is queued, and a new one would cancel it and leave its label on with no run behind it. Add ${REVIEW_LABEL} by hand once ${busy} is off, if the new head still needs it.`,
    );
    return true;
  }
  if (inputs.LOOP_TOKEN === "" || (inputs.LOOP_TOKEN_SOURCE !== "app" && inputs.LOOP_TOKEN_SOURCE !== "pat")) {
    console.log(
      `::warning::PR #${pr} moved on to ${head} while this run reviewed ${left}, but neither the loop's App nor AGENT_PAT is set, so ${REVIEW_LABEL} was not asked for again: a label added with GITHUB_TOKEN starts nothing. Add ${REVIEW_LABEL} by hand to review the new head.`,
    );
    await tolerated("…and that could not be said on the pull request either.", () =>
      workflow.comment(
        pr,
        `This PR moved on to \`${head}\` while its review of \`${left}\` ran. No review of the new head will start on its own: neither the loop's App nor \`AGENT_PAT\` is set, and a label added with \`GITHUB_TOKEN\` starts nothing. Add \`${REVIEW_LABEL}\` by hand to review it.`,
      ),
    );
    return true;
  }
  await tolerated(
    `PR #${pr} moved on to ${head} while this run reviewed ${left}, and ${REVIEW_LABEL} could not be added again. Add it by hand to review the new head.`,
    () => loop.addLabel(pr, REVIEW_LABEL),
  );
  return true;
};

/**
 * The automatic fix round (#102, #201, #297): `agent:fix`, added with the
 * loop's token, since one added with the workflow token fires nothing.
 * Whether a round starts was settled before the review, by the budget, and
 * the review asked for one only where that said it would; so the budget is
 * restated nowhere here.
 *
 * **Decided from live state** (#201): nothing is added where `agent:fix` is
 * already on, or where a newer verdict than this review's stands on the head,
 * by the review URL the status links. A head that moved is not a reason on its
 * own (#240): a clean `update-branch` copies this verdict on to the new head.
 *
 * **No record, no round** (#297): the `agent-fix-round` status publish posted
 * beside the verdict is what the budget counts, so a round without it is one
 * nothing bounds.
 *
 * **Say only what will happen.** The review left the pull request a draft for
 * this round, so every arm that does not start it when it should says so on
 * the pull request, marks it ready (off a PRD PR, which stays a draft until
 * its final review), and ends red.
 */
const startFixRound = async (
  inputs: Inputs,
  io: CommandIo<(typeof COMMANDS)["review:conclude"]["outputs"]>,
  {
    pr,
    loop,
    live,
    reviewUrl,
    accounts,
  }: { pr: number; loop: Writer; live: PullRequest | undefined; reviewUrl: string; accounts: LoopAccounts },
): Promise<void> => {
  const noRound = async (why: string): Promise<never> => {
    await tolerated("…and that could not be said on the pull request either.", () =>
      loop.comment(pr, `No automatic fix round started: ${why}. Add \`${FIX_LABEL}\` to start one by hand.`),
    );
    if (!inputs.BRANCH.startsWith(PRD_BRANCH_PREFIX)) {
      await tolerated(`Could not mark PR #${pr} ready for review either. ${notReadyWhy(inputs)}Mark it ready by hand.`, () =>
        loop.markReadyForReview(pr),
      );
    }
    throw new Error(`No fix round started on PR #${pr}: ${why}.`);
  };

  if (live === undefined) return noRound("its labels could not be read, so whether a round was already starting could not be told");
  if (live.labels.includes(FIX_LABEL)) {
    console.log(`PR #${pr} already carries ${FIX_LABEL}, so a fix round is starting anyway. Adding nothing.`);
    return;
  }

  const head = live.headSha;
  const where = `the head commit \`${head}\`${head === inputs.REVIEWED_SHA ? "" : `, which moved on from the reviewed \`${inputs.REVIEWED_SHA}\``}`;
  // Read with the workflow token (#345): the App `init` registers holds no
  // `statuses` scope, and the loop's token is kept for the label. The loop's
  // are those posted by one of its accounts, in a creator's REST spelling.
  let statuses;
  try {
    statuses = (await io.github.commitStatuses(head)).filter((status) => isWorkflowBot(status.creator, accounts));
  } catch {
    return noRound("the verdicts on its head could not be read, so whether a newer one stands could not be told");
  }
  const newest = newestVerdict(statuses, accounts);
  if (newest === undefined) return noRound(`the verdict that asked for it is not on ${where}`);
  if ((newest.targetUrl ?? "") !== reviewUrl) {
    console.log(`A newer verdict stands on ${head} than the review that asked for this round. Adding nothing.`);
    return;
  }
  if (!statuses.some((status) => status.context === FIX_ROUND_STATUS.context && status.targetUrl === reviewUrl)) {
    return noRound(
      `the \`${FIX_ROUND_STATUS.context}\` status that counts it against the fix-round budget is not on ${where}, and a round the budget cannot see is one nothing bounds`,
    );
  }

  // Removed first, as every trigger label the loop adds (#236): an add on a
  // label that is somehow still there fires nothing.
  await tolerated(undefined, () => loop.removeLabel(pr, FIX_LABEL));
  try {
    await loop.addLabel(pr, FIX_LABEL);
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    return noRound(`adding \`${FIX_LABEL}\` failed, and GitHub's reply is in the workflow run's log`);
  }
  console.log(`Added ${FIX_LABEL} to PR #${pr}: an automatic fix round starts.`);
};

/**
 * **The review's approval hands off to merge** (#589). The review waits for
 * CI, so its approval is usually the last thing an armed pull request waits
 * on, and nothing else would re-start the gate once it lands. So where the
 * verdict posted is an approval, the head did not move, and `agent:merge` is
 * on with no other trigger label, that label is re-added, removed first so
 * the add fires (#236), with the loop's token, since a label the workflow
 * token adds starts nothing. The gate's own rules then decide: a label the
 * loop adds never arms. The fix-round hand-off and this one never both
 * happen, since only *changes recommended* asks for a round.
 *
 * On a PRD PR only the final review's approval hands off: a slice round's is
 * the slice's, not the pull request's.
 */
const handOffToMerge = async (inputs: Inputs, pr: number, loop: Writer, live: PullRequest | undefined): Promise<void> => {
  if (live === undefined || live.state !== "open" || !live.labels.includes(MERGE_LABEL)) return;
  if (inputs.BRANCH.startsWith(PRD_BRANCH_PREFIX) && inputs.ROUND !== "final") return;
  const busy = live.labels.filter((label) => TRIGGERS.includes(label));
  if (busy.length > 0) {
    console.log(`PR #${pr} carries ${busy.join(",")}, so ${MERGE_LABEL} was not handed back: that run is not done, and the gate waits on it anyway.`);
    return;
  }
  if (inputs.LOOP_TOKEN === "" || (inputs.LOOP_TOKEN_SOURCE !== "app" && inputs.LOOP_TOKEN_SOURCE !== "pat")) {
    console.log(
      `::warning::PR #${pr} carries ${MERGE_LABEL}, but neither the loop's App nor AGENT_PAT is set, so the approval was not handed to the merge gate: a label added with GITHUB_TOKEN starts nothing. Remove ${MERGE_LABEL} and add it again to re-start it.`,
    );
    return;
  }
  await tolerated(undefined, () => loop.removeLabel(pr, MERGE_LABEL));
  await tolerated(
    `PR #${pr} carries ${MERGE_LABEL}, and it could not be added again to hand the approval to the merge gate. Remove ${MERGE_LABEL} and add it again to re-start it.`,
    () => loop.addLabel(pr, MERGE_LABEL),
  );
  console.log(`Handed PR #${pr}'s approval to the merge gate: ${MERGE_LABEL} re-added.`);
};

/**
 * What conclude may write, and how many of each (ADR 0005): three removals
 * (`agent:blocked`, `agent:review`, and `agent:fix` or `agent:merge` before
 * it is added), one label added (`agent:blocked`, `agent:review`, `agent:fix`
 * or `agent:merge`, never two),
 * two comments (the note that a stop started no round, and the one that the
 * head moved with no token to ask again; every other comment ends the run
 * alone), one ready mark and one status, the error verdict.
 */
const LIMITS: Limits = { removeLabel: 3, addLabel: 1, comment: 2, markReadyForReview: 1, setCommitStatus: 1 };

const LINK = matching(/https?:\/\/[^\s<>()]+/, "a link");

