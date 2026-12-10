import { GitHubError } from "../engine/github.js";
import type { GitHubReader } from "../engine/read.js";
import { WriteFailed, type Limits, type Writer } from "../engine/writer.js";
import { describe, pullRequestNumber, seconds, tolerated } from "../shared/command-helpers.js";
import type { LoopReadingIo } from "../shared/command-io.js";
import type { COMMANDS } from "../shared/contract.js";
import type { InputValues } from "../shared/env.js";
import { loopAccounts } from "../shared/loop-accounts.js";
import { fixRoundScope, fixRoundWork, readPullRequestFeedback } from "../shared/pr-feedback.js";
import { ALLOW_PROTECTED_LABEL, BLOCKED_LABEL, FIX_LABEL, fixStagedRef } from "../shared/record.js";
import { stagedApproval } from "../shared/staging.js";
import { waitForReviewPosting } from "../shared/review-posting.js";

type Declared = (typeof COMMANDS)["fix:gate"];
type Inputs = InputValues<Declared["inputs"]>;
/** With a reader over the loop's token, which reads who approved a staged change (#903). */
type Io = LoopReadingIo<Declared["outputs"]>;

/**
 * `fix:gate` (#470): everything the gate job settles before the agent's job,
 * in the order it settles it. Whether this run goes ahead, said on the pull
 * request where it does not; the permission probe; `agent:blocked` off; the
 * wait for a review's posting to finish; and whether the pull request carries
 * `agent:allow-protected` (#891), and if a protected change is staged on it,
 * whether that is a person's approval of it (#903), handed on as `approved`,
 * the commit publish pushes with no agent run. Last, on a run it claims, the
 * start comment, saying what the round will work on (#932).
 *
 * `gate.json` is its decision, `proceed`, `true` or `false`, which the
 * adapter copies into the job's `refused`. It is written as soon as it is
 * decided, ahead of the probe and the wait, and again however this ends,
 * with what was decided by then: a gate that died before deciding writes no
 * file where an input could not be read, and `{}`, with no `proceed`, where
 * it failed after that. The later jobs read either as the third value of
 * `refused`, empty. One that decided to go ahead and then failed, at the
 * probe, still says so, and its job's failure is what keeps the agent's job
 * from starting.
 *
 * Every write is the workflow token's: nothing here has to start a run.
 */
export const gate = async (inputs: Inputs, io: Io): Promise<void> => {
  const pr = pullRequestNumber(inputs.PR_NUMBER);
  const waitSeconds = seconds(inputs.POST_WAIT_SECONDS, "POST_WAIT_SECONDS");
  const pollSeconds = seconds(inputs.POST_POLL_SECONDS, "POST_POLL_SECONDS");
  const accounts = loopAccounts(inputs.AGENT_LOOP_LOGINS);
  const decided: { proceed?: "true" | "false"; allowProtected?: "true" | "false"; approved?: string } = {};
  // Written the moment it is decided, and again however this ends: a cancel
  // reaches Node as a signal, which ends the process without running a
  // `finally`, so a decision written only there is lost to one landing in the
  // wait, and a run already claimed would read as undecided.
  const decide = (proceed: "true" | "false"): void => {
    decided.proceed = proceed;
    io.outputs.writeJson("gate.json", decided);
  };
  try {
    const { workflow } = io.writers(LIMITS);
    const refusal = await preflight(inputs, io.github);
    if (refusal !== undefined) {
      await refuse(pr, workflow, refusal);
      decide("false");
      return;
    }
    decide("true");

    // **The permission probe**: the label write a short token feels first,
    // ahead of the agent pass it would otherwise spend. It adds the label
    // this run already holds, which changes nothing, and is not tolerated,
    // so a short token fails the run here, before the agent's job starts.
    try {
      await workflow.addLabel(pr, FIX_LABEL);
    } catch (error) {
      if (!(error instanceof WriteFailed)) throw error;
      throw new Error(
        `Couldn't add \`${FIX_LABEL}\` to PR #${pr}, which it already carries, so this job's token cannot write labels here and nothing was started. Check that the caller grants \`pull-requests: write\`.`,
        { cause: error },
      );
    }
    // The trigger label stays on while this run works and comes off in its
    // last step (#236), so the one label to take off here is a block an
    // earlier run left. Re-adding `agent:fix` is the retry, and this clears it.
    await tolerated(undefined, () => workflow.removeLabel(pr, BLOCKED_LABEL));

    await waitForReviewPosting(io.github, pr, { waitSeconds, pollSeconds });

    // Whether the pull request carries `agent:allow-protected` (#891), the
    // permission publish holds the push to, read here, as the run is
    // claimed, where the agent's job cannot reach. A failed read fails the
    // run: read as "not on", it would refuse a push the maintainer allowed.
    let labels: readonly string[];
    try {
      labels = (await io.github.pullRequest(pr)).labels;
    } catch (error) {
      throw new Error(`Couldn't read PR #${pr}'s labels, so nothing was started. ${describe(error)}`, { cause: error });
    }
    decided.allowProtected = labels.includes(ALLOW_PROTECTED_LABEL) ? "true" : "false";
    // **An approval** (#903): the grant, with a protected change staged on
    // this pull request, approves that change, which publish then pushes with
    // no agent run. With nothing staged it is the pre-grant it always was; a
    // change staged that it cannot approve stops the run, saying why, rather
    // than run the agent the maintainer meant to skip.
    if (decided.allowProtected === "true") {
      const approval = await stagedApproval({
        github: io.github,
        loopGithub: inputs.LOOP_TOKEN === "" ? undefined : io.loopGithub,
        accounts,
        item: pr,
        ref: fixStagedRef(pr),
        trigger: FIX_LABEL,
      });
      if (approval.kind === "refused") {
        decided.allowProtected = "false";
        io.outputs.writeJson("gate.json", decided);
        throw new Error(approval.sentence);
      }
      if (approval.kind === "approved") decided.approved = approval.sha;
    }
    io.outputs.writeJson("gate.json", decided);

    const scope = decided.approved === undefined ? await roundScope(pr, io.github, accounts) : APPROVED;
    if (scope !== NOTHING) {
      const link = inputs.RUN_URL === "" ? "" : ` [Workflow run](${inputs.RUN_URL})`;
      await tolerated(`Could not post the start comment on PR #${pr}. The run goes on.`, () =>
        workflow.comment(pr, `**\`${FIX_LABEL}\` started:**${scope === UNREAD ? "" : ` ${scope}.`}${link}`),
      );
    }
  } finally {
    io.outputs.writeJson("gate.json", decided);
  }
};

/** What the start comment says where the run pushes a staged change a person approved (#903). */
const APPROVED = "pushing the approved protected change; no agent runs";
/** Where the feedback could not be read: the comment claims no scope it could not see. */
const UNREAD = Symbol("unread");
/** Where it was read and holds nothing to act on: no start comment, and the runner posts its note. */
const NOTHING = Symbol("nothing");

/**
 * What the round will work on (#932), read off the same surfaces and by the
 * same functions the fix runner builds its prompt from
 * (`readPullRequestFeedback`, `fixRoundWork`, `fixRoundScope`), so the start
 * comment and the prompt cannot disagree.
 *
 * Read after the wait, so a review that was posting is in it. A read that
 * fails, or answers with an error for any part of it, is `UNREAD`, never
 * nothing to act on: the runner reads again, and refuses where it must.
 */
const roundScope = async (pr: number, github: GitHubReader, accounts: ReturnType<typeof loopAccounts>): Promise<string | typeof UNREAD | typeof NOTHING> => {
  try {
    const scope = fixRoundScope(fixRoundWork(readPullRequestFeedback(await github.pullRequestFeedback(pr), String(pr), accounts)));
    console.log(`Scope: ${scope ?? "nothing to act on, so no start comment; the run says so"}.`);
    return scope ?? NOTHING;
  } catch (error) {
    console.log(`::warning::Could not read PR #${pr}'s feedback, so the start comment names no scope. ${describe(error)}`);
    return UNREAD;
  }
};

/** Why this run does not go ahead, and whether a human has to act on it. */
interface Refusal {
  readonly sentence: string;
  readonly blocked: boolean;
}

/**
 * **The pre-flight.** A closed or merged pull request is refused; then the
 * event's head, `HEAD_SHA`, is checked against `BRANCH`'s live tip (#188).
 * Everything after this is pinned to that commit, the checkout and the push's
 * lease, so a run started behind the branch fast-forwards onto work already
 * done, finds nothing to do, and re-posts its replies to threads it has
 * already answered. Each such run stacked another near-identical reply on
 * every thread.
 *
 * The tip is the **branch ref**, not the pull request's head: in the case that
 * raised this, the pull request went on reporting the old commit after the
 * branch had moved, so asking it would have agreed with the stale event.
 *
 * **An unreadable tip refuses, deliberately**, the opposite of `review:gate`,
 * which proceeds on an API blip. Review only reads; this run pushes and
 * replies, and replying twice is the harm the check exists to stop, so "could
 * not tell" must not read as "not stale". A 404 is the branch gone, and
 * anything else an unreadable tip, each with its own sentence. The cost is a
 * human re-adding the label after a blip, which is cheap.
 *
 * The ones the maintainer has to act on, an unreadable tip and a stale one,
 * are blocked (#253). A closed pull request and a deleted branch leave
 * nothing to act on, so they get the note alone.
 */
const preflight = async (inputs: Inputs, github: GitHubReader): Promise<Refusal | undefined> => {
  if (inputs.PR_STATE !== "open" || inputs.PR_MERGED === "true") return { sentence: "This PR is closed.", blocked: false };

  const branch = inputs.BRANCH;
  let tip: string;
  try {
    tip = await github.branchTip(branch);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) {
      console.log(`::warning::Branch ${branch} was not found on the remote.`);
      return { sentence: "This PR's branch no longer exists, so there's nothing to fix.", blocked: false };
    }
    console.log(`::warning::Could not read the live head of ${branch}; refusing rather than risk working from a stale SHA. ${describe(error)}`);
    return { sentence: `Couldn't check whether the PR changed since \`${FIX_LABEL}\` was added. Add \`${FIX_LABEL}\` to try again.`, blocked: true };
  }
  if (tip !== inputs.HEAD_SHA) {
    console.log(
      `::warning::Stale head: this run was started for ${inputs.HEAD_SHA}, but ${branch} is at ${tip}. Refusing rather than redo finished work.`,
    );
    return {
      sentence: `The PR changed after \`${FIX_LABEL}\` was added. Add \`${FIX_LABEL}\` again to work on the latest version. If the PR still shows the old commit, close and reopen it so GitHub catches up.`,
      blocked: true,
    };
  }
  return undefined;
};

/**
 * A refusal, in the loop's one order (#236): the comment first, then this
 * run's own label off, then `agent:blocked`, so the label that names the next
 * step goes on last. One pattern for every refusal (#253): the label that did
 * not run, then a sentence saying why and what to do. Each write is tolerated:
 * a comment that fails still takes the label off, rather than leaving it on
 * with nothing behind it.
 */
const refuse = async (pr: number, workflow: Writer, refusal: Refusal): Promise<void> => {
  await tolerated(`Could not post the refusal comment on PR #${pr}.`, () =>
    workflow.comment(pr, `**\`${FIX_LABEL}\` didn't run:** ${refusal.sentence}`),
  );
  await tolerated(undefined, () => workflow.removeLabel(pr, FIX_LABEL));
  if (refusal.blocked) await tolerated(undefined, () => workflow.addLabel(pr, BLOCKED_LABEL));
};

/**
 * What the gate may write, and how many of each (ADR 0005). A refusal is one
 * comment, `agent:fix` off and `agent:blocked` on; a run that goes ahead is
 * the probe's `agent:fix`, `agent:blocked` off, and its start comment. Never
 * both.
 */
const LIMITS: Limits = { comment: 1, removeLabel: 1, addLabel: 1 };

