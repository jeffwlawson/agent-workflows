import * as path from "node:path";
import { BaseMoved, FetchFailed, GitError } from "../engine/git.js";
import type { CommitStatus } from "../engine/read.js";
import { WriteFailed, type CommitStatusWrite, type Limits, type Writer } from "../engine/writer.js";
import { checkBundle, checkStaged, closedBy, ProtectedChange } from "../shared/bundle.js";
import { fitted, type Cleaned } from "../shared/clean.js";
import { describe, inWriteLog, pullRequestNumber, seconds, tolerated } from "../shared/command-helpers.js";
import type { MergingCheckoutIo } from "../shared/command-io.js";
import { COMMANDS } from "../shared/contract.js";
import type { InputValues } from "../shared/env.js";
import { NO_TEXT, readDirectory, text, type Parser } from "../shared/hand-over.js";
import { waitForHead } from "../shared/head-wait.js";
import { loopAccounts } from "../shared/loop-accounts.js";
import { armOn } from "../shared/merge-arm.js";
import {
  armDescription,
  LOOP_COMMITTER,
  MERGE_CONTEXT,
  pullRequestStagedRefs,
  REVIEW_LABEL,
  UPDATE_BRANCH_LABEL,
  updateBranchStagedRef,
  VERDICT_CONTEXT,
} from "../shared/record.js";
import { clearStaged, deleteStaged, expireStaged, fetchStaged, refusedSentence, stageChange, useUpGrant, type Staged } from "../shared/staging.js";
import { newestVerdict } from "../shared/verdict-status.js";

type Declared = (typeof COMMANDS)["update-branch:publish"];
type Inputs = InputValues<Declared["inputs"]>;
type Io = MergingCheckoutIo<Declared["outputs"]>;

/**
 * `update-branch:publish` (#484): the publish job's success arm, as a
 * command. It pushes what the gate's merge came to, carries the verdict over
 * to a clean merge, says on the pull request what it did, and asks for a
 * review of a resolution, in that order and with the text the loop has always
 * posted. Each path does one of the two hand-offs, never both: a clean merge
 * carries the old verdict forward because it is still true, and a resolution
 * carries nothing forward because it is not, so it asks for a review instead
 * (#96, decision 6). The failure comment and the trigger label are
 * `update-branch:conclude`'s, which runs after it on every ending.
 *
 * **What is pushed is never the agent's job's word alone** (ADR 0006). A
 * clean merge is made here again, through the engine's merge, of `BASE_SHA`,
 * the base commit the gate merged cleanly: the same two commits under the
 * same name, so the same merge. A resolution is `update-branch:bundle`'s
 * bundle, checked the way `fix:publish` checks its own (`shared/bundle.ts`),
 * and then for holding `BASE_SHA` too. Its content is the agent's to write and
 * the review's to judge. All of it is checked before the first write, and
 * every push is leased on `HEAD_SHA`, the head the label's event named, so a
 * branch someone pushed to during the run is refused rather than clobbered.
 *
 * **A resolution that changes a protected path without
 * `agent:allow-protected` is staged** (#928), as `fix:publish` stages a fix:
 * the bundle passed every other check, so its tip is pushed to
 * `refs/agent-staged/update-branch-<pr>` instead of the branch, recorded in
 * `published.json` for `update-branch:conclude`'s stop comment, and the run
 * stops, having pushed and posted nothing else.
 *
 * **An approval pushes the staged resolution with no agent** (#928): with
 * `APPROVED`, whatever the gate's merge found, the commit the stop comment
 * showed is fetched, must build on `HEAD_SHA`, is checked as a resolution is
 * but for the protected paths, and is pushed, said and reviewed as the run
 * that staged it would have done. A head that moved since staging ends the
 * staged resolution instead (`expireStaged`).
 *
 * **A push that stages nothing declines what was staged** (#928): the pull
 * request's staged refs, this command's and `fix`'s, are deleted once the
 * branch has moved, since neither builds on it any more.
 *
 * Throws to stop, in a sentence a human can act on, which the CLI turns into
 * `fail()` and the publish job into the failure comment. The verdict
 * carry-over never stops it: the merge is pushed by then, so a failure there
 * would mark the pull request blocked over a branch that moved.
 */
export const publish = async (inputs: Inputs, io: Io): Promise<void> => {
  const pr = pullRequestNumber(inputs.PR_NUMBER);
  const started = commit(inputs.HEAD_SHA, "HEAD_SHA");
  const base = commit(inputs.BASE_SHA, "BASE_SHA");
  const accounts = loopAccounts(inputs.AGENT_LOOP_LOGINS);
  const status = inputs.STATUS;
  if (inputs.APPROVED !== "") {
    await approve(inputs, io, pr, started);
    return;
  }

  const state: Published = { pushed: false, requested: false };
  const record = (): void => io.outputs.writeJson("published.json", state);
  record();

  if (status === "conflicts" && inputs.AGENT_RESULT !== "success") {
    console.log(`The agent's job ended ${inputs.AGENT_RESULT}, so nothing is pushed or posted here.`);
    return;
  }

  const ran = readDirectory(COMMANDS["update-branch:publish"].inputs.UPDATE_BRANCH_DIR, inputs.UPDATE_BRANCH_DIR, {
    "update_comment.md": text,
  }, { server: inputs.GITHUB_SERVER_URL });
  const bundled = readDirectory(COMMANDS["update-branch:publish"].inputs.BUNDLE_DIR, inputs.BUNDLE_DIR, { "branch.bundle": present }, NO_TEXT);

  // What is pushed, settled before anything is written.
  let tip: string | undefined;
  try {
    tip =
      status === "clean"
        ? await mergeAgain(inputs, io, base)
        : status === "conflicts"
          ? await checkResolution(inputs, io, started, base, bundled["branch.bundle"] !== undefined)
          : undefined;
  } catch (error) {
    if (!(error instanceof ProtectedChange)) throw error;
    // Staged for approval (#928), and nothing else written.
    const { loop } = io.writers({ pushRef: 1 });
    state.staged = await stageChange({ git: io.git, github: io.github, loop, ref: updateBranchStagedRef(pr), from: started, refused: error });
    record();
    throw new Error(`${refusedSentence(error)} The resolution is staged for approval, as said below.`, { cause: error });
  }

  const { loop, workflow } = io.writers(LIMITS);

  // Step 1: the push, with the loop's token, since a merge may touch a
  // workflow file and a push made with the workflow token starts CI that
  // waits for a maintainer's approval. An up-to-date branch pushes nothing.
  if (tip === undefined) {
    console.log(`Already up to date with ${inputs.BASE_REF}, so there is nothing to push.`);
  } else {
    await push(inputs, loop, tip, started, status === "clean" ? "the merge" : "the agent's resolution");
    state.pushed = true;
    state.head = tip;
    record();
    console.log(`Pushed ${tip} to ${inputs.BRANCH}.`);
    // The grant, used up by the push it allowed (#903): only a resolution is
    // held to it, so a clean merge, which reads none, leaves it on.
    if (status === "conflicts" && inputs.ALLOW_PROTECTED === "true") await useUpGrant(workflow, pr, `PR #${pr}`);
    // What was staged on the pull request builds on the head this replaced (#928).
    await clearStaged(io.github, loop, pullRequestStagedRefs(pr));
  }

  // Step 2: the verdict standing on the old head, carried on to a clean
  // merge, and the maintainer's arm beside it (#589).
  if (status === "clean" && tip !== undefined) {
    const statuses = await readStatuses(io, started, tip);
    if (statuses !== undefined) {
      await carryVerdict(workflow, accounts, statuses, started, tip);
      await carryArm(inputs, loop, statuses, started, tip);
    }
  }

  // Step 3: what this run did, said on the pull request.
  const body =
    status === "uptodate"
      ? `\`${UPDATE_BRANCH_LABEL}\`: already up to date with \`${inputs.BASE_REF}\`, so no merge was needed.`
      : status === "clean"
        ? `\`${UPDATE_BRANCH_LABEL}\`: merged \`${inputs.BASE_REF}\` (\`${base.slice(0, 7)}\`) cleanly, with no conflicts.`
        : // Within GitHub's limit (#391), cut in the agent's text and never in the loop's.
          fitted((part) => {
            const written = ran["update_comment.md"];
            return resolutionComment(written === undefined ? undefined : part(written), inputs.BASE_REF);
          });
  try {
    await workflow.comment(pr, body);
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    throw new Error(`Couldn't comment on PR #${pr} to say what this run did. GitHub's reply is in the write log.`, { cause: error });
  }

  // Step 4: a resolution closes itself out, last of the success arms, so the
  // review it asks for reads the pull request after this run has finished
  // speaking.
  if (status === "conflicts" && tip !== undefined) {
    await requestReview(inputs, io, pr, loop, workflow, tip);
    state.requested = true;
    record();
  }
};

/**
 * What `published.json` holds, written as each becomes true, so a later
 * failure still leaves it: whether the branch moved, which is what the
 * failure comment's remedy turns on; the head this run left; and whether it
 * asked for a review, so `update-branch:conclude` asks for nothing more.
 */
interface Published {
  pushed: boolean;
  head?: string;
  requested: boolean;
  /** The resolution staged for approval, where publish refused it (#928). */
  staged?: Staged;
}

/**
 * **An approval** (#928): the staged resolution `APPROVED`, which the gate
 * found on the staged ref and in the stop comment, pushed onto the head this
 * run started from, which it has to build on. No agent ran, so there is no
 * account of the resolution to post: the comment says the approved one was
 * pushed, the grant comes off, the staged refs are deleted, and the review is
 * asked for, as the run that staged it would have.
 */
const approve = async (inputs: Inputs, io: Io, pr: number, started: string): Promise<void> => {
  const ref = updateBranchStagedRef(pr);
  const name = inputs.BASE_REF;
  const tip = await fetchStaged(io.fetcher, ref, inputs.APPROVED);
  let builds: boolean;
  try {
    builds = await io.git.isAncestor(started, tip);
  } catch (error) {
    throw new Error(`Couldn't tell whether the approved resolution builds on the PR's head, so nothing was pushed: ${describe(error)}`, { cause: error });
  }
  if (!builds) {
    // Never pushable now, so it ends here.
    const { loop, workflow } = io.writers({ deleteRef: 1, removeLabel: 1 });
    return await expireStaged({
      loop,
      workflow,
      ref,
      sha: tip,
      item: pr,
      where: `PR #${pr}`,
      trigger: UPDATE_BRANCH_LABEL,
      moved: `PR #${pr}'s head moved since the conflict resolution was staged, so the approved commit \`${tip.slice(0, 7)}\` was not pushed over it.`,
    });
  }
  // The base's own commits are the base branch's, so only what the
  // resolution brings beside them is checked, as `checkResolution` does.
  let fetched: string;
  try {
    fetched = await io.fetcher.fetchRef(`refs/heads/${name}`, `refs/remotes/origin/${name}`);
  } catch (error) {
    throw new Error(`Couldn't fetch \`${name}\` to check the approved resolution against it, ${UNTOUCHED}: ${describe(error)}`, { cause: error });
  }
  await checkStaged(io.git, tip, [started, fetched], closedBy(await closingBody(io, pr), inputs.GH_REPO));

  const { loop, workflow } = io.writers(LIMITS);
  const state: Published = { pushed: false, requested: false };
  const record = (): void => io.outputs.writeJson("published.json", state);
  record();
  await push(inputs, loop, tip, started, "the approved resolution");
  state.pushed = true;
  state.head = tip;
  record();
  console.log(`Pushed the approved ${tip} to ${inputs.BRANCH}.`);
  await useUpGrant(workflow, pr, `PR #${pr}`);
  await deleteStaged(loop, ref, tip);
  await clearStaged(io.github, loop, pullRequestStagedRefs(pr).filter((other) => other !== ref));
  try {
    await workflow.comment(pr, `\`${UPDATE_BRANCH_LABEL}\`: pushed the approved resolution of the conflicts merging \`${name}\`, commit \`${tip.slice(0, 7)}\`.`);
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    throw new Error(`Couldn't comment on PR #${pr} to say what this run did. GitHub's reply is in the write log.`, { cause: error });
  }
  await requestReview(inputs, io, pr, loop, workflow, tip);
  state.requested = true;
  record();
};

/** A file whose presence is the whole of it. */
const present: Parser<true> = () => true;

const UNTOUCHED = "so the branch was left untouched";

/** The pull request's body, read for what it closes (#391): a commit may close only those. */
const closingBody = async (io: Io, pr: number): Promise<string> => {
  try {
    return (await io.github.issueBody(pr)).body;
  } catch (error) {
    throw new Error(`Couldn't read PR #${pr}'s body to check the agent's commits against what it closes, ${UNTOUCHED}: ${describe(error)}`, { cause: error });
  }
};

/**
 * The clean merge, made again in the checkout, of the base commit the gate
 * merged: a merge that no longer goes cleanly, or a base that no longer holds
 * that commit, is not the run the gate decided on.
 */
const mergeAgain = async (inputs: Inputs, io: Io, base: string): Promise<string> => {
  const name = inputs.BASE_REF;
  let merged;
  try {
    merged = await io.merger.merge({ base: name, into: inputs.BRANCH, identity: LOOP_COMMITTER, commit: base });
  } catch (error) {
    if (error instanceof FetchFailed) {
      throw new Error(`Couldn't fetch \`${name}\` to merge it, ${UNTOUCHED}: ${error.message}`, { cause: error });
    }
    if (error instanceof BaseMoved) {
      throw new Error(`\`${name}\` no longer holds the commit this run set out to merge, ${UNTOUCHED}.`, { cause: error });
    }
    throw new Error(`Couldn't merge \`${name}\` into \`${inputs.BRANCH}\` again, ${UNTOUCHED}: ${describe(error)}`, { cause: error });
  }
  if (merged.status !== "clean") {
    throw new Error(`Merging \`${name}\` again didn't go cleanly, though it did a moment before, ${UNTOUCHED}.`);
  }
  return merged.commit;
};

/**
 * The agent's resolution, checked: the base fetched, so the bundle's
 * prerequisites are here and the base still holds the commit the gate merged;
 * the shared bundle check, against the head this run started from; and the
 * base commit in its history, so what is pushed is a merge of the two.
 */
const checkResolution = async (inputs: Inputs, io: Io, started: string, base: string, handedOver: boolean): Promise<string> => {
  const name = inputs.BASE_REF;
  if (!handedOver) throw new Error(`The agent's job finished without handing over its resolution, ${UNTOUCHED}.`);
  let fetched: string;
  try {
    fetched = await io.fetcher.fetchRef(`refs/heads/${name}`, `refs/remotes/origin/${name}`);
  } catch (error) {
    throw new Error(`Couldn't fetch \`${name}\` to merge it, ${UNTOUCHED}: ${describe(error)}`, { cause: error });
  }
  let holds: boolean;
  try {
    holds = await io.git.isAncestor(base, fetched);
  } catch {
    // The one commit the repository can lack here is the base commit, which
    // a base rewritten since the gate read it no longer reaches.
    holds = false;
  }
  if (!holds) throw new Error(`\`${name}\` no longer holds the commit this run set out to merge, ${UNTOUCHED}.`);

  // The base commit's own content is the base branch's, so the secret scan
  // reads only what the agent's commits bring beside it, and a protected path
  // the base changed is the base's, not the agent's (#891).
  const tip = await checkBundle(io.git, path.join(inputs.BUNDLE_DIR, "branch.bundle"), inputs.BRANCH, started, {
    unless: "pushed",
    merged: base,
    allowProtected: inputs.ALLOW_PROTECTED === "true",
    labelOn: `PR #${pullRequestNumber(inputs.PR_NUMBER)}`,
    closes: closedBy(await closingBody(io, pullRequestNumber(inputs.PR_NUMBER)), inputs.GH_REPO),
  });
  let merges: boolean;
  try {
    merges = await io.git.isAncestor(base, tip);
  } catch (error) {
    throw new Error(`Couldn't tell whether the agent's resolution takes in \`${name}\` as this run found it, ${UNTOUCHED}: ${describe(error)}`, {
      cause: error,
    });
  }
  if (!merges) {
    throw new Error(`The agent's resolution isn't a merge of \`${name}\` into the PR's head as this run found them, ${UNTOUCHED}.`);
  }
  return tip;
};

/** The push, under a lease on the head this run started from. */
const push = async (inputs: Inputs, loop: Writer, tip: string, started: string, what: string): Promise<void> => {
  const branch = inputs.BRANCH;
  try {
    await loop.pushRef({ ref: `refs/heads/${branch}`, commit: tip, lease: { tip: started } });
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    const lost = error.cause instanceof GitError && error.cause.leaseLost;
    throw new Error(
      lost
        ? `\`${branch}\` moved while this run worked, so ${what} was not pushed over what is there now.`
        : `Couldn't push ${what} to \`${branch}\`, ${UNTOUCHED}: ${describe(error.cause)}`,
      { cause: error },
    );
  }
};

/**
 * The statuses on the old head, read once for both carries. **A read that
 * failed is not "there is no verdict"** (#105): it warns, and carries
 * neither.
 */
const readStatuses = async (io: Io, from: string, to: string): Promise<readonly CommitStatus[] | undefined> => {
  try {
    return await io.github.commitStatuses(from);
  } catch (error) {
    console.log(
      `::warning::Could not read the statuses on ${from}, so no \`${VERDICT_CONTEXT}\` verdict was carried on to ${to} and this pull request now reads as unreviewed, which is not the same as its having none. No \`${MERGE_CONTEXT}\` arm was carried either, so an \`agent:merge\` on it disarms at the next gate. It is not the caller's \`statuses:\` grant: a caller granting less than this job declares fails the run before any job starts, so a token that got this far holds the write (jeffwlawson/agent-workflows docs/ADOPTING.md §4). What lands here is transient (a 5xx, a secondary rate limit, a dropped connection), and re-running this workflow recovers none of it: the branch is refreshed already. Any verdict that stood is still the one on ${from}; this read could not tell whether there was one; add \`${REVIEW_LABEL}\` for a fresh one. GitHub's reply: ${describe(error)}`,
    );
    return undefined;
  }
};

/**
 * A verdict is per commit, so the merge commit carries none until something
 * posts one, and a clean refresh would otherwise wipe the review's answer off
 * every open pull request each time the base branch moves (#96, decision 6).
 * Sound because a clean merge changed nothing the review read, so the verdict
 * standing on the old head is still the verdict on this one, and it is
 * **copied, never parsed**: the state, the line a human acts on and the link
 * are the review's own words.
 *
 * Which status is the verdict is `newestVerdict`'s, the selection
 * `review:conclude` makes: never an outside integration's under the same
 * context. An `error` is copied with the rest: it says the last review of this
 * branch produced no verdict, which a merge does not make untrue.
 *
 * Posted with the **workflow** token, and that is the whole of why the copy is
 * worth making: a status created by any other account is one the next round
 * does not read as the loop's.
 *
 * Never stops the command. **A read that failed is not "there is no
 * verdict"** (#105): each is said its own way, and only the first warns. And
 * neither is a write GitHub refused. Re-running recovers none of these: the
 * branch is refreshed by then, so the next run has nothing to merge.
 */
const carryVerdict = async (
  workflow: Writer,
  accounts: ReturnType<typeof loopAccounts>,
  statuses: readonly CommitStatus[],
  from: string,
  to: string,
): Promise<void> => {
  const verdict = newestVerdict(statuses, accounts);
  if (verdict === undefined) {
    console.log(`No ${VERDICT_CONTEXT} verdict of ours on ${from}, so there is nothing to carry over.`);
    return;
  }
  if (!isState(verdict.state)) {
    console.log(`::warning::The \`${VERDICT_CONTEXT}\` verdict on ${from} is in state ${JSON.stringify(verdict.state)}, which is not one GitHub sets, so it was not carried on to ${to}. Add \`${REVIEW_LABEL}\` for a fresh one.`);
    return;
  }
  const copy: CommitStatusWrite = {
    sha: to,
    context: VERDICT_CONTEXT,
    state: verdict.state,
    description: verdict.description,
    ...(verdict.targetUrl === null || verdict.targetUrl === "" ? {} : { targetUrl: verdict.targetUrl }),
  };
  try {
    await workflow.setCommitStatus(copy);
    console.log(`Carried the ${VERDICT_CONTEXT} verdict from ${from} on to ${to}.`);
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    console.log(
      `::warning::Could not carry the \`${VERDICT_CONTEXT}\` verdict from ${from} on to ${to}. The merge is pushed; what is missing is the line saying what to do about it, so this pull request now reads as unreviewed. GitHub's reply is in the write log. It is not the caller's \`statuses:\` grant: a caller granting less than this job declares fails the run before any job starts, so a token that got this far holds the write (jeffwlawson/agent-workflows docs/ADOPTING.md §4); a 422 is the status itself being refused, which is ours to fix. Re-running this workflow recovers none of it: the branch is refreshed already, so the next run has nothing to merge and never reaches this write. The verdict still stands on ${from}; add \`${REVIEW_LABEL}\` for a fresh one on ${to}.`,
    );
  }
};

const STATES = ["error", "failure", "pending", "success"] as const;
const isState = (state: string): state is CommitStatusWrite["state"] => (STATES as readonly string[]).includes(state);

/**
 * **The arm survives the refresh the up-to-date rule forces** (#589, ADR
 * 0009): a clean merge adds only the base's code to the commit the maintainer
 * armed, so the newest `agent-merge` the loop token's account posted on the
 * old head is copied on to the merge commit, its state and link as they
 * were, and its description with the human and the arm's time unchanged and
 * its refresh count one higher, which the gate's cap reads. Read only off
 * that account, as the gate reads it, so a count no pull request's branch can
 * post is the only one copied.
 *
 * Posted with the **loop's** token, so the copy is still the loop token's: a
 * status the workflow token posts is one any workflow in the pull request's
 * branch could post too, and is no arm. With `LOOP_TOKEN_SOURCE` `workflow`,
 * or no `LOOP_LOGIN` to read the arm by, it copies nothing and says so.
 *
 * Never stops the command, as the verdict's carry does not: the merge is
 * pushed by then. A copy that fails warns; the next gate then finds no arm and
 * disarms, naming the human.
 */
const carryArm = async (inputs: Inputs, loop: Writer, statuses: readonly CommitStatus[], from: string, to: string): Promise<void> => {
  const arm = inputs.LOOP_LOGIN === "" ? undefined : armOn(statuses, inputs.LOOP_LOGIN);
  if (arm === undefined) {
    if (inputs.LOOP_LOGIN === "" && statuses.some((s) => s.context === MERGE_CONTEXT)) {
      console.log(`::notice::No \`LOOP_LOGIN\` was given, so whether ${from} carries the loop's \`${MERGE_CONTEXT}\` arm could not be told, and none was carried on to ${to}.`);
    } else {
      console.log(`No ${MERGE_CONTEXT} arm of the loop's on ${from}, so there is none to carry over.`);
    }
    return;
  }
  if (inputs.LOOP_TOKEN_SOURCE !== "app" && inputs.LOOP_TOKEN_SOURCE !== "pat") {
    console.log(
      `::warning::${from} is armed to merge, but neither the loop's App nor AGENT_PAT is set, so the \`${MERGE_CONTEXT}\` arm was not carried on to ${to}: a copy posted with GITHUB_TOKEN is no arm. The next gate disarms it.`,
    );
    return;
  }
  if (arm.login === undefined) {
    // A count it cannot read is one it cannot raise, and an arm carried
    // without one would escape the cap.
    console.log(`::warning::The \`${MERGE_CONTEXT}\` arm on ${from} names no one this can read, so its refresh count could not be raised, and it was not carried on to ${to}. The next gate disarms it.`);
    return;
  }
  const description = armDescription({ login: arm.login, ...(arm.at === undefined ? {} : { at: arm.at }), refreshes: arm.refreshes + 1 });
  try {
    await loop.setCommitStatus({
      sha: to,
      context: MERGE_CONTEXT,
      state: "success",
      description,
      ...(arm.status.targetUrl === null || arm.status.targetUrl === "" ? {} : { targetUrl: arm.status.targetUrl }),
    });
    console.log(`Carried the ${MERGE_CONTEXT} arm from ${from} on to ${to}, after ${arm.refreshes + 1} clean refreshes.`);
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    console.log(
      `::warning::Could not carry the \`${MERGE_CONTEXT}\` arm from ${from} on to ${to}. The merge is pushed; what is missing is the maintainer's merge decision on it, so the next gate disarms it and asks for \`agent:merge\` again. GitHub's reply is in the write log. Check that the loop's App has **Commit statuses: write**, or that \`AGENT_PAT\` can write commit statuses here.`,
    );
  }
};

/**
 * The runner's own account of what it resolved, cleaned, so no HTML comment
 * it wrote reaches the pull request (ADR 0007); today's sentence where it
 * wrote none, or nothing but what cleaning removed.
 */
const resolutionComment = (written: Cleaned | undefined, base: string): string =>
  written === undefined || written.trim() === "" ? `\`${UPDATE_BRANCH_LABEL}\`: resolved conflicts merging \`${base}\`.` : written;

const NO_REVIEW_STARTS = `The conflicts are resolved and pushed, but no review of the resolution will start on its own: neither the loop's App nor \`AGENT_PAT\` is set, so the \`${REVIEW_LABEL}\` label this run added triggers nothing. Remove and re-add \`${REVIEW_LABEL}\` by hand to review it.`;

/**
 * The review of the resolution, the one thing this loop writes that no review
 * has seen. On a PRD PR too (#249): it is a round of the current slice, and
 * its verdict is the one the chain's approval gate reads on the new head.
 *
 * Asked for once the pull request shows the pushed head (#229). Then this
 * run's own label off (#236), `agent:review` removed first so its add fires
 * (#236), and the add, with the loop's token, since a label added with the
 * workflow token triggers nothing. A failed add stops the command, naming
 * the way out: the failure comment's own remedy, re-adding
 * `agent:update-branch`, is inert on a branch that is merged already. Without
 * the App or `AGENT_PAT` the label goes on and fires nothing, so the pull
 * request is told (#105).
 */
const requestReview = async (inputs: Inputs, io: Io, pr: number, loop: Writer, workflow: Writer, pushed: string): Promise<void> => {
  await waitForHead(io.github, pr, pushed, {
    waitSeconds: seconds(inputs.HEAD_WAIT_SECONDS, "HEAD_WAIT_SECONDS"),
    pollSeconds: seconds(inputs.HEAD_POLL_SECONDS, "HEAD_POLL_SECONDS"),
  });
  await tolerated(inWriteLog(`Could not take \`${UPDATE_BRANCH_LABEL}\` off PR #${pr}.`), () => loop.removeLabel(pr, UPDATE_BRANCH_LABEL));
  await tolerated(
    inWriteLog(`Could not take \`${REVIEW_LABEL}\` off PR #${pr} before adding it.`),
    () => loop.removeLabel(pr, REVIEW_LABEL),
  );
  try {
    await loop.addLabel(pr, REVIEW_LABEL);
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    throw new Error(
      `Couldn't add \`${REVIEW_LABEL}\` after pushing the resolved conflicts, so no review of them was requested. Add \`${REVIEW_LABEL}\` to this PR by hand.`,
      { cause: error },
    );
  }
  if (inputs.LOOP_TOKEN_SOURCE === "app" || inputs.LOOP_TOKEN_SOURCE === "pat") return;
  console.log(
    `::warning::Neither the loop's App nor AGENT_PAT is set, so this label was added with GITHUB_TOKEN and will NOT trigger agent-review. Add ${REVIEW_LABEL} by hand on PR #${pr}.`,
  );
  await tolerated(inWriteLog("…and that could not be said on the pull request either."), () => workflow.comment(pr, NO_REVIEW_STARTS));
};

/**
 * What `update-branch:publish` may write, and how many of each (ADR 0005):
 * one push; the carried verdict and the carried arm, two statuses; the comment saying what the
 * run did and the note that no review will start; the pull request's two
 * staged refs deleted (#928); this run's label and `agent:review` off, a
 * resolution's `agent:allow-protected` off once used, and `agent:review` on.
 * Anything else is refused and stops it.
 */
const LIMITS: Limits = { pushRef: 1, deleteRef: 2, setCommitStatus: 2, comment: 2, removeLabel: 3, addLabel: 1 };

const commit = (value: string, name: string): string => {
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`${name} is ${JSON.stringify(value)}, which is not a full commit id.`);
  return value;
};
