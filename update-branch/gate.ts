import { WriteFailed, type Limits, type Writer } from "../engine/writer.js";
import { describe, pullRequestNumber, seconds, tolerated } from "../shared/command-helpers.js";
import type { LoopReadingIo } from "../shared/command-io.js";
import type { COMMANDS } from "../shared/contract.js";
import type { InputValues } from "../shared/env.js";
import { loopAccounts } from "../shared/loop-accounts.js";
import { ALLOW_PROTECTED_LABEL, BLOCKED_LABEL, UPDATE_BRANCH_LABEL, updateBranchStagedRef } from "../shared/record.js";
import { stagedApproval } from "../shared/staging.js";
import { waitForReviewPosting } from "../shared/review-posting.js";

type Declared = (typeof COMMANDS)["update-branch:gate"];
type Inputs = InputValues<Declared["inputs"]>;
/** With a reader over the loop's token, which reads who approved a staged resolution (#928). */
type Io = LoopReadingIo<Declared["outputs"]>;

/**
 * `update-branch:gate` (#481): everything the gate job settles before its
 * checkout, in the order it settles it. Whether this run goes ahead, said on
 * the pull request where it does not; the permission probe; `agent:blocked`
 * off; the wait for a review's posting to finish, since this run reads
 * the verdict a review posts and carries it on to the merge commit; and
 * whether the pull request carries `agent:allow-protected` (#891), and
 * whether that approves a conflict resolution staged for it (#928), as
 * `fix:gate` reads one.
 *
 * The same shape as `fix:gate`, with one refusal fewer: a closed or merged
 * pull request is the only one, as it was in the shell pre-flight this
 * replaced. It reads no branch tip, so a deleted base or head is not refused
 * here; `update-branch:merge`'s fetch fails on it, and says so.
 *
 * `gate.json` is its decision, `proceed`, written as soon as it is decided
 * and again however this ends, as `fix:gate`'s is, for the same reason: a
 * cancel reaches Node as a signal, which runs no `finally`. A gate that died
 * before deciding writes none, which the job's `refused` reads as empty.
 *
 * Every write is the workflow token's: nothing here has to start a run.
 */
export const gate = async (inputs: Inputs, io: Io): Promise<void> => {
  const pr = pullRequestNumber(inputs.PR_NUMBER);
  const waitSeconds = seconds(inputs.POST_WAIT_SECONDS, "POST_WAIT_SECONDS");
  const pollSeconds = seconds(inputs.POST_POLL_SECONDS, "POST_POLL_SECONDS");
  const accounts = loopAccounts(inputs.AGENT_LOOP_LOGINS);
  const decided: { proceed?: "true" | "false"; allowProtected?: "true" | "false"; approved?: string } = {};
  const decide = (proceed: "true" | "false"): void => {
    decided.proceed = proceed;
    io.outputs.writeJson("gate.json", decided);
  };
  try {
    const { workflow } = io.writers(LIMITS);
    if (inputs.PR_STATE !== "open" || inputs.PR_MERGED === "true") {
      await refuse(pr, workflow, "This PR is closed.");
      decide("false");
      return;
    }
    decide("true");

    // **The permission probe**: the label write a short token feels first,
    // ahead of the agent pass it would otherwise spend. It adds the label
    // this run already holds, which changes nothing, and is not tolerated,
    // so a short token fails the run here, before the checkout.
    try {
      await workflow.addLabel(pr, UPDATE_BRANCH_LABEL);
    } catch (error) {
      if (!(error instanceof WriteFailed)) throw error;
      throw new Error(
        `Couldn't add \`${UPDATE_BRANCH_LABEL}\` to PR #${pr}, which it already carries, so this job's token cannot write labels here and nothing was started. Check that the caller grants \`pull-requests: write\`.`,
        { cause: error },
      );
    }
    // The trigger label stays on while this run works and comes off in its
    // last step (#236), so the one label to take off here is a block an
    // earlier run left. Re-adding `agent:update-branch` is the retry.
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
    // **An approval** (#928): the grant, with a conflict resolution staged on
    // this pull request, approves it, and publish pushes it with no agent run.
    // With nothing staged it is the pre-grant it always was; a resolution
    // staged that it cannot approve stops the run, saying why, rather than run
    // the agent the maintainer meant to skip.
    if (decided.allowProtected === "true") {
      const approval = await stagedApproval({
        github: io.github,
        loopGithub: inputs.LOOP_TOKEN === "" ? undefined : io.loopGithub,
        accounts,
        item: pr,
        ref: updateBranchStagedRef(pr),
        trigger: UPDATE_BRANCH_LABEL,
      });
      if (approval.kind === "refused") {
        decided.allowProtected = "false";
        io.outputs.writeJson("gate.json", decided);
        throw new Error(approval.sentence);
      }
      if (approval.kind === "approved") decided.approved = approval.sha;
    }
    io.outputs.writeJson("gate.json", decided);
    console.log(`Claimed PR #${pr} to refresh ${inputs.BRANCH}.`);
  } finally {
    io.outputs.writeJson("gate.json", decided);
  }
};

/**
 * A refusal, in the loop's one order (#236): the comment first, then this
 * run's own label off. A closed pull request leaves nothing to act on, so
 * nothing is blocked (#253). Each write is tolerated: a comment that fails
 * still takes the label off.
 */
const refuse = async (pr: number, workflow: Writer, sentence: string): Promise<void> => {
  await tolerated(`Could not post the refusal comment on PR #${pr}.`, () =>
    workflow.comment(pr, `**\`${UPDATE_BRANCH_LABEL}\` didn't run:** ${sentence}`),
  );
  await tolerated(undefined, () => workflow.removeLabel(pr, UPDATE_BRANCH_LABEL));
};

/**
 * What the gate may write, and how many of each (ADR 0005). A refusal is one
 * comment and `agent:update-branch` off; a run that goes ahead is the probe's
 * `agent:update-branch` and `agent:blocked` off. Never both.
 */
const LIMITS: Limits = { comment: 1, removeLabel: 2, addLabel: 1 };

