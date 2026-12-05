import * as path from "node:path";
import { GitHubError } from "../engine/github.js";
import { GitError, type GitFetcher } from "../engine/git.js";
import { WriteFailed, type Limits, type Writer } from "../engine/writer.js";
import { checkBundle, checkStaged, closedBy, ProtectedChange } from "../shared/bundle.js";
import { clean, fitted, onServer, type Cleaned } from "../shared/clean.js";
import { describe, inWriteLog, pullRequestNumber, seconds, tolerated } from "../shared/command-helpers.js";
import type { CheckoutIo } from "../shared/command-io.js";
import { COMMANDS } from "../shared/contract.js";
import type { InputValues } from "../shared/env.js";
import { MAX_OUT_OF_SCOPE_NOTES, renderOutOfScopeNote } from "../shared/fix-notes.js";
import { MAX_TOP_LEVEL_COMMENTS, renderConversationOutcomes, renderTopLevelComment } from "../shared/fix-output.js";
import { choice, json, list, matching, object, optional, NO_TEXT, readDirectory, target, text, type Parser } from "../shared/hand-over.js";
import { waitForHead } from "../shared/head-wait.js";
import { FIX_LABEL, fixStagedRef, PRD_BRANCH_PREFIX, pullRequestStagedRefs, REVIEW_LABEL } from "../shared/record.js";
import { renderHandBackStatus, spliceStatus, statusBlock } from "../shared/progress-list.js";
import { lastFindingMarker, maintainerOnlyIds, openingClaim } from "../shared/review-findings.js";
import { isWorkflowBot, loopAccounts, type LoopAccounts } from "../shared/loop-accounts.js";
import { NEEDS_THE_MAINTAINER } from "../shared/prd-round.js";
import { headed, ROUND_HEADER } from "../shared/round-header.js";
import { present, rescueIgnored, setAsideNote } from "./hand-over.js";
import { checkRescueRef } from "../shared/rescue.js";
import { clearStaged, deleteStaged, expireStaged, fetchStaged, refusedSentence, stageChange, useUpGrant, type Staged } from "../shared/staging.js";

type Declared = (typeof COMMANDS)["fix:publish"];
type Inputs = InputValues<Declared["inputs"]>;
/** With a fetcher, which fetches an approved staged change into the checkout (#903). */
type Io = CheckoutIo<Declared["outputs"]> & { readonly fetcher: GitFetcher };

/**
 * `fix:publish` (#468): the publish job's success arm, as a command. It
 * pushes the agent's commits, deletes the rescue ref, replies to the
 * threads, posts the conversation record, the top-level comments and the
 * out-of-scope notes, and then asks for the re-review or marks the pull
 * request ready, in that order and with the text the loop has always posted.
 * What happens after it, the rescue, the failure comment and the label, is
 * `fix:conclude`'s (#469).
 *
 * **It writes every final string itself** (ADR 0007). The runner hands over
 * decisions and raw text: each outcome's id, status and reply, each comment's
 * text, each note's fields, the rescue it set aside, and the round header as
 * plain text. Every marker, every record and every note is composed here,
 * from text the readers give out cleaned. So the agent's runner, which can
 * write those files, cannot write a marker review or `follow-ups` reads back.
 *
 * **Everything it is aimed at, it found itself.** Every thread id has to be a
 * review thread on this pull request, and every conversation comment id a
 * comment on its conversation, whose author and link are taken from that
 * read and never from the hand-over, so the record cannot credit the wrong
 * person or link elsewhere. The bundle has to verify, hold exactly
 * `refs/heads/<BRANCH>`, and build on `HEAD_SHA`, the head the label's event
 * named, which no file the agent's job wrote can move (ADR 0006). All of it is
 * checked before the first write, so a hand-over that is wrong anywhere
 * writes nothing.
 *
 * **A protected change without `agent:allow-protected` is staged** (#903):
 * a bundle every other check passed is pushed to `refs/agent-staged/fix-<pr>`
 * instead of the branch, recorded in `published.json` for `fix:conclude`'s stop
 * comment to show, and the run stops before its first reply. **An approval**,
 * `APPROVED`, the commit the gate found staged and shown, is fetched, checked
 * but for the protected paths, pushed onto the head it builds on and handed to
 * the re-review, with no agent run and so nothing else to post. Either push a
 * grant allowed takes `agent:allow-protected` off the pull request: it is used
 * up by the one push.
 *
 * Throws to stop, in a sentence a human can act on, which the CLI turns into
 * `fail()` and the publish job into the failure comment. A reply, a comment or
 * a note GitHub refuses is caught here, on purpose, as `continue-on-error`
 * tolerated it, said as a warning, and stays in the write log as a failure its
 * last line does not name. A failed push or `agent:review` add stops it.
 */
export const publish = async (inputs: Inputs, io: Io): Promise<void> => {
  const pr = pullRequestNumber(inputs.PR_NUMBER);
  const started = commit(inputs.HEAD_SHA, "HEAD_SHA");
  const branch = inputs.BRANCH;
  const finished = inputs.AGENT_RESULT === "success";
  // ADR 0016: a rescue outside `refs/agent-rescue/` stops the run before its
  // first write, rather than being deleted in step 4.
  const rescueRef = checkRescueRef(inputs.RESCUE_REF);
  if (inputs.APPROVED !== "") {
    await approve(inputs, io, pr, started, rescueRef);
    return;
  }

  // What the hand-over is checked against, read before it is: the threads and
  // the conversation comments on the pull request the number names.
  const threads = await read(`PR #${pr}'s review threads`, () => io.github.reviewThreadIds(pr));
  const comments = await read(`PR #${pr}'s conversation comments`, () => io.github.conversationComments(pr));
  const handOver = readDirectory(
    COMMANDS["fix:publish"].inputs.FIX_DIR,
    inputs.FIX_DIR,
    handOverParsers({ threads, comments: new Set(comments.map((comment) => comment.id)), rescueRef }),
    { server: inputs.GITHUB_SERVER_URL },
  );
  const bundled = readDirectory(COMMANDS["fix:publish"].inputs.BUNDLE_DIR, inputs.BUNDLE_DIR, { "branch.bundle": present }, NO_TEXT);
  const rescue = handOver["rescue_ignored.json"];
  const nothing = handOver["nothing_to_do.txt"] !== undefined;

  // **A finished agent's hand-over must have arrived.** A runner that ends
  // well writes one of these two every time; without either, every file below
  // would read as "nothing of that kind", and the run would push nothing, say
  // nothing and mark the PR ready, green, with the agent's work dropped.
  if (finished && handOver["thread_outcomes.json"] === undefined && !nothing) {
    throw new Error("The agent finished, but what it handed over did not arrive, so nothing was pushed or posted.");
  }

  // The bundle, checked before anything is pushed from it: its content is the
  // agent's to write and the review's to judge, and what it is is ours.
  let tip: string | undefined;
  try {
    tip =
      finished && !nothing && bundled["branch.bundle"] !== undefined
        ? await checkBundle(io.git, path.join(inputs.BUNDLE_DIR, "branch.bundle"), branch, started, {
            unless: "pushed",
            allowProtected: inputs.ALLOW_PROTECTED === "true",
            labelOn: `PR #${pr}`,
            closes: closedBy((await read(`PR #${pr}'s body`, () => io.github.issueBody(pr))).body, inputs.GH_REPO),
          })
        : undefined;
  } catch (error) {
    if (!(error instanceof ProtectedChange)) throw error;
    // Staged for approval (#903), and nothing else written: the replies and
    // the record speak of commits that are not on the pull request.
    const { loop } = io.writers({ pushRef: 1 });
    const state: Published = { pushed: false, notesPosted: false, nothingToDo: false, rescueNoted: false };
    io.outputs.writeJson("published.json", state);
    state.staged = await stageChange({ git: io.git, github: io.github, loop, ref: fixStagedRef(pr), from: started, refused: error });
    io.outputs.writeJson("published.json", state);
    throw new Error(`${refusedSentence(error)} The change is staged for approval, as said below.`, { cause: error });
  }

  const { loop, workflow } = io.writers(limits(threads.size));
  const state: Published = { pushed: false, notesPosted: false, nothingToDo: false, rescueNoted: false };
  const record = (): void => io.outputs.writeJson("published.json", state);
  record();

  // Step 1: a rescue ref the runner set aside because the pull request's
  // head moved since it was saved (#303), said however the run ended, so work
  // nobody built on is not dropped silently.
  // Recorded once it went up, so `fix:conclude` says it wherever this did not.
  if (rescue !== undefined) {
    const noted = await tolerated(
      inWriteLog(`Could not say on PR #${pr} that ${rescue.branch} was set aside.`),
      () => workflow.comment(pr, setAsideNote(rescue.branch)),
    );
    if (noted) {
      state.rescueNoted = true;
      record();
    }
  }
  // Every other ending is `fix:conclude`'s.
  if (!finished) {
    console.log(`The agent's job ended ${inputs.AGENT_RESULT}, so nothing is pushed or posted here.`);
    return;
  }

  // Step 2: a fix with nothing to act on is a note, not a failure (#253). It
  // is not a round that ended either: nothing was read, so nothing was
  // decided, and it pushes nothing, deletes no rescue, and asks for nothing.
  if (nothing) {
    state.nothingToDo = true;
    record();
    await tolerated(inWriteLog(`Could not post the nothing-to-do note on PR #${pr}.`), () => workflow.comment(pr, NOTHING_TO_DO));
    return;
  }

  // Step 3: the push, under a lease on the head this run started from: if
  // anything else moved the branch during the run, it is refused rather than
  // clobbered. With the loop's token, since the agent's commits may touch a
  // workflow file and a push made with the workflow token starts CI that waits
  // for a maintainer's approval.
  if (tip === undefined) {
    console.log("No new commits, so there is nothing to push.");
  } else {
    try {
      await loop.pushRef({ ref: `refs/heads/${branch}`, commit: tip, lease: { tip: started } });
    } catch (error) {
      if (!(error instanceof WriteFailed)) throw error;
      const lost = error.cause instanceof GitError && error.cause.leaseLost;
      throw new Error(
        lost
          ? `\`${branch}\` moved while this run worked, so the agent's commits were not pushed over what is there now.`
          : `Couldn't push the agent's commits to \`${branch}\`, so nothing was pushed: ${describe(error.cause)}`,
        { cause: error },
      );
    }
    state.pushed = true;
    state.head = tip;
    record();
    console.log(`Pushed ${tip} to ${branch}.`);
    // The grant, used up by the push it allowed (#903).
    if (inputs.ALLOW_PROTECTED === "true") await useUpGrant(workflow, pr, `PR #${pr}`);
  }

  // Step 4: a run that succeeded leaves no rescue ref behind (#303),
  // whether it resumed from it or set it aside, and no staged change (#928):
  // it ended well without staging, which declines what an earlier run staged.
  await deleteRescue(io, workflow, rescueRef);
  await clearStaged(io.github, loop, pullRequestStagedRefs(pr));

  // Step 5: a reply in every thread the agent reported on, resolving **none**
  // of them (#111, and #109 decision 1). A thread closes when a review has read
  // the code, or a human closes it, never on the claim of its own fixer. So
  // the write is `reply`, and this command's limits name no other. Each reply's
  // link is kept, for the hand-back comment to point at (#973).
  const replies = new Map<string, string>();
  for (const outcome of handOver["thread_outcomes.json"] ?? []) {
    await tolerated(
      inWriteLog(`Could not reply to review thread ${outcome.threadId}.`),
      async () => {
        const replied = await workflow.reply({ threadId: outcome.threadId, body: fitted((part) => part(outcome.reply)) });
        if (replied.url !== undefined) replies.set(outcome.threadId, replied.url);
        console.log(`Replied to ${outcome.threadId} (${outcome.status}).`);
      },
    );
  }

  // Step 6: what the run did with the **conversation** comments (#104), as one
  // record, under its own marker. Each comment's author and link are GitHub's.
  const header = handOver["round_header.txt"];
  // Each body within GitHub's limit (#391), cut in the agent's text and never in the loop's.
  const conversation = fitted((part) =>
    headed(
      header,
      renderConversationOutcomes(
        (handOver["conversation_outcomes.json"] ?? []).map((outcome) => ({ ...outcome, reply: part(outcome.reply) })),
        comments.map((comment) => ({ commentId: comment.id, author: comment.author, url: comment.url })),
      ),
    ),
  );
  if (conversation === "") {
    console.log("No conversation comment outcomes, so there is nothing to record.");
  } else {
    await tolerated(
      inWriteLog(`Could not post the conversation comment outcomes on PR #${pr}.`),
      () => workflow.comment(pr, conversation),
    );
  }

  // Step 7: what belongs to no thread, each under the top-level marker, which
  // keeps it out of the next run's feedback. Silence is the normal outcome,
  // and the runner caps and dedupes the list.
  for (const [i, comment] of (handOver["top_level_comments.json"] ?? []).entries()) {
    await tolerated(
      inWriteLog(`Could not post top-level comment ${i} on PR #${pr}.`),
      () => workflow.comment(pr, fitted((part) => headed(header, renderTopLevelComment(part(comment.body))))),
    );
  }

  // Step 8: what the run noticed outside this pull request's scope (#213),
  // one comment per note, for the next review to rule on. A note counts as
  // posted only where it went up: a note that failed is one no review can
  // rule on.
  for (const [i, note] of (handOver["out_of_scope_notes.json"] ?? []).entries()) {
    const posted = await tolerated(
      inWriteLog(`Could not post out-of-scope note ${i} on PR #${pr}.`),
      () => workflow.comment(pr, fitted((part) => headed(header, renderOutOfScopeNote({ ...note, body: part(note.body) })))),
    );
    if (posted && !state.notesPosted) {
      state.notesPosted = true;
      record();
    }
  }

  // Step 9: the fix closes itself out, last, so a review never starts before
  // every reply and note is posted. A push asks for the review of what it
  // changed (#96), and a note for the review that rules on it (#213). **On a
  // PRD PR every run that got this far asks for one, whether or not it
  // pushed** (PRD #222), since there the end of a round is a verdict, and is
  // never marked ready. Anywhere else, a run that pushed nothing and noted
  // nothing hands the pull request back to the human (#159).
  if (state.pushed || state.notesPosted || branch.startsWith(PRD_BRANCH_PREFIX)) {
    await requestReview(inputs, io, pr, loop, workflow, state.head);
  } else {
    await handBack(inputs, io, workflow, pr, header, replies);
    await tolerated(
      inWriteLog(`Could not mark PR #${pr} ready for review. If neither the loop's App nor AGENT_PAT is set this is expected: GITHUB_TOKEN cannot do it. Mark it ready by hand.`),
      () => loop.markReadyForReview(pr),
    );
  }
};

/**
 * Where the round hands the pull request back (#919, #973): it pushed nothing
 * and noted nothing, so no review follows. One comment says why and the ways
 * on, and the status line is rewritten to parked, linking that comment.
 *
 * **The findings are read off the pull request, not off the hand-over.** The
 * open ones are the unresolved threads the loop opened whose first comment
 * carries a finding's marker (anyone can type a marker): the findings a review
 * opened and nothing has closed, which a fix round never does (#111). The agent's outcomes are what it chose to
 * answer, so a thread it omitted or declined, or a human's thread it answered,
 * made the count wrong in either direction. Each is listed by its marker's
 * title, linked to this run's reply on its thread where it made one; one the
 * newest review this loop posted flagged maintainer-only is marked as needing
 * the maintainer (#974). Where the threads cannot be read, nothing is written:
 * the line is left as the review wrote it rather than written with a guess.
 *
 * Every string in the comment is this command's own (ADR 0007), the titles
 * aside, which the review wrote and which are cleaned before they are posted.
 * Tolerated, both of them: the pull request is marked ready whether or not
 * either went up, and a status line whose comment
 * did not post is written without the link, as one is without a server URL.
 */
const handBack = async (
  inputs: Inputs,
  io: Io,
  workflow: Writer,
  pr: number,
  header: string | undefined,
  replies: ReadonlyMap<string, string>,
): Promise<void> => {
  const accounts = loopAccounts(inputs.AGENT_LOOP_LOGINS);
  const allowed = onServer(inputs.GITHUB_SERVER_URL);
  let open: (HandedBack & { readonly title: Cleaned })[];
  try {
    open = (await io.github.reviewThreadStates(pr)).flatMap((thread) => {
      // The loop's own threads only: the marker is a selector, not a control,
      // so a thread anyone else opened with one is no finding (as `findingOn`
      // has it on the review's side).
      if (thread.isResolved || !isWorkflowBot(thread.author, accounts)) return [];
      const marker = lastFindingMarker(thread.opening);
      if (marker === undefined) return [];
      const reply = replies.get(thread.id);
      // Cleaned: the review wrote the title, and the workflow token posts it.
      // Made one line first, so the clean sees the text it posts.
      const title = clean((marker.title ?? openingClaim(thread.opening)).replace(/\s+/g, " ").trim() || marker.id, allowed);
      return [{ id: marker.id, title, ...(reply === undefined ? {} : { reply }) }];
    });
  } catch (error) {
    console.log(`::warning::Could not read PR #${pr}'s review threads, so its status line still says what the review left there: ${describe(error)}`);
    return;
  }
  const flagged = await maintainerOnlyOn(accounts, io, pr);
  const comment = fitted((part) =>
    headed(header, renderHandBack(open.map((f) => ({ ...f, title: part(f.title), maintainerOnly: flagged.has(f.id) })))),
  );
  let posted: string | undefined;
  await tolerated(inWriteLog(`Could not post the hand-back comment on PR #${pr}; the status line is written without its link.`), async () => {
    posted = (await workflow.comment(pr, comment)).url;
  });
  const line = statusBlock(renderHandBackStatus({ open: open.length, comment: posted }));
  await tolerated(inWriteLog(`Could not write PR #${pr}'s status line; it still says what the review left there.`), async () => {
    const done = await workflow.editPullRequest(pr, { body: (live) => spliceStatus(live, line) });
    console.log(
      done.outcome === "applied"
        ? `Wrote PR #${pr}'s status line: the round hands it back.`
        : `PR #${pr}'s body has no status line, or half of one, or two, or it already says this, so none is written.`,
    );
  });
};

/** An open finding as the hand-back comment lists it. */
interface HandedBack {
  readonly id: string;
  readonly title: string;
  /** This run's reply on its thread, where it made one and GitHub said where. */
  readonly reply?: string;
}

/**
 * The ids the newest review this loop posted flagged maintainer-only (#974),
 * read off its body; none where the reviews cannot be read, which is said, and
 * the comment then marks none.
 */
const maintainerOnlyOn = async (accounts: LoopAccounts, io: Io, pr: number): Promise<ReadonlySet<string>> => {
  try {
    const newest = (await io.github.reviews(pr)).filter((review) => isWorkflowBot(review.author, accounts) && review.body.trim() !== "").at(-1);
    return maintainerOnlyIds(newest?.body ?? "");
  } catch (error) {
    console.log(`::warning::Could not read PR #${pr}'s reviews, so the hand-back comment marks no finding as the maintainer's: ${describe(error)}`);
    return new Set();
  }
};

/**
 * The hand-back comment (#973): the round changed no code and left no note,
 * so no review follows; each finding still open, linked to this run's reply on
 * its thread where there is one, a maintainer-only one marked (#974); and the
 * three ways on.
 */
export const renderHandBack = (open: readonly (HandedBack & { readonly maintainerOnly: boolean })[]): string => {
  const listed = open.map(
    (f) =>
      `- ${f.title}${f.reply === undefined ? "" : ` · [the fix run's reply](${f.reply})`}${f.maintainerOnly ? NEEDS_THE_MAINTAINER : ""}`,
  );
  return [
    `**\`${FIX_LABEL}\` handed this pull request back:** the round changed no code and left no note, so no review follows it.`,
    listed.length === 0 ? "**Still open:** no findings." : `**Still open:**\n\n${listed.join("\n")}`,
    [
      "**Ways on:**",
      "",
      `- add \`${FIX_LABEL}\` for another fix round;`,
      `- decline a finding by replying on its thread, then add \`${REVIEW_LABEL}\`;`,
      `- push a commit, then add \`${REVIEW_LABEL}\`.`,
    ].join("\n"),
  ].join("\n\n");
};

/** What `published.json` holds, written as each becomes true, so a later failure still leaves it. */
interface Published {
  pushed: boolean;
  head?: string;
  notesPosted: boolean;
  nothingToDo: boolean;
  /** Whether the rescue-set-aside note went up: where it did not, `fix:conclude` posts it. */
  rescueNoted: boolean;
  /** The protected change staged for approval, where publish refused it (#903). */
  staged?: Staged;
}

/**
 * **An approval** (#903): the staged commit `APPROVED`, which the gate found
 * on the staged ref and in the stop comment, pushed onto the head this run
 * started from, which it has to build on: a head that moved since staging is
 * refused, pushing nothing. No agent ran, so there is no reply or note to
 * post: the grant comes off, the staged ref and a rescue holding the same
 * commit are deleted, and the re-review is asked for, as the round that
 * staged it would have.
 */
const approve = async (inputs: Inputs, io: Io, pr: number, started: string, rescueRef: string): Promise<void> => {
  const branch = inputs.BRANCH;
  const ref = fixStagedRef(pr);
  const tip = await fetchStaged(io.fetcher, ref, inputs.APPROVED);
  let builds: boolean;
  try {
    builds = await io.git.isAncestor(started, tip);
  } catch (error) {
    throw new Error(`Couldn't tell whether the approved commit builds on the PR's head, so nothing was pushed: ${describe(error)}`, { cause: error });
  }
  if (!builds) {
    // Never pushable now, so it ends here (#928).
    const { loop, workflow } = io.writers({ deleteRef: 1, removeLabel: 1 });
    return await expireStaged({
      loop,
      workflow,
      ref,
      sha: tip,
      item: pr,
      where: `PR #${pr}`,
      trigger: FIX_LABEL,
      moved: `PR #${pr}'s head moved since the protected change was staged, so the approved commit \`${tip.slice(0, 7)}\` was not pushed over it.`,
    });
  }
  await checkStaged(io.git, tip, [started], closedBy((await read(`PR #${pr}'s body`, () => io.github.issueBody(pr))).body, inputs.GH_REPO));

  const { loop, workflow } = io.writers(limits(0));
  const state: Published = { pushed: false, notesPosted: false, nothingToDo: false, rescueNoted: false };
  const record = (): void => io.outputs.writeJson("published.json", state);
  record();
  if (tip !== started) {
    try {
      await loop.pushRef({ ref: `refs/heads/${branch}`, commit: tip, lease: { tip: started } });
    } catch (error) {
      if (!(error instanceof WriteFailed)) throw error;
      const lost = error.cause instanceof GitError && error.cause.leaseLost;
      throw new Error(
        lost
          ? `\`${branch}\` moved while this run worked, so the approved commit was not pushed over what is there now.`
          : `Couldn't push the approved commit to \`${branch}\`, so nothing was pushed: ${describe(error.cause)}`,
        { cause: error },
      );
    }
    state.pushed = true;
    state.head = tip;
    record();
    console.log(`Pushed the approved ${tip} to ${branch}.`);
  }
  await useUpGrant(workflow, pr, `PR #${pr}`);
  await deleteStaged(loop, ref, tip);
  // A resolution staged on the same branch builds on the head this replaced (#928).
  await clearStaged(io.github, loop, pullRequestStagedRefs(pr).filter((other) => other !== ref));
  await deleteRescue(io, workflow, rescueRef, tip);
  await requestReview(inputs, io, pr, loop, workflow, state.head);
};

const NOTHING_TO_DO =
  `**\`${FIX_LABEL}\` had nothing to do:** There are no open review findings or comments for it to act on.`;

const NO_REVIEW_STARTS =
  `This run asked for a re-review, but none will start on its own: neither the loop's App nor \`AGENT_PAT\` is set, so the \`${REVIEW_LABEL}\` label this run added triggers nothing. Remove and re-add \`${REVIEW_LABEL}\` by hand to review the fix and rule on any out-of-scope notes.`;

const STATUSES = ["addressed", "declined"] as const;

/**
 * The runner's files, each read strictly: an id has to be one the command
 * read for itself, a status one of its two, the header of the round header's
 * one shape, and every other field is cleaned text. Each list is held to what
 * it can name: a thread outcome per thread, a conversation outcome per
 * comment, and comments and notes to the runner's own caps.
 */
const handOverParsers = (known: {
  readonly threads: ReadonlySet<string>;
  readonly comments: ReadonlySet<string>;
  readonly rescueRef: string;
}) => ({
  "nothing_to_do.txt": present,
  "rescue_ignored.json": rescueIgnored(known.rescueRef),
  "round_header.txt": ((value, at, context) => matching(ROUND_HEADER, "a round header")(String(value).trim(), at, context)) satisfies Parser<string>,
  "thread_outcomes.json": json(
    list(
      object({ threadId: target(known.threads, "a review thread on this pull request"), status: choice(STATUSES), reply: text }),
      { max: known.threads.size },
    ),
  ),
  "conversation_outcomes.json": json(
    list(
      object({
        commentId: target(known.comments, "a comment on this pull request's conversation"),
        status: choice(STATUSES),
        reply: text,
      }),
      { max: known.comments.size },
    ),
  ),
  "top_level_comments.json": json(list(object({ body: text }), { max: MAX_TOP_LEVEL_COMMENTS })),
  "out_of_scope_notes.json": json(list(object({ title: text, body: text, location: optional(text) }), { max: MAX_OUT_OF_SCOPE_NOTES })),
});

/**
 * The rescue ref, deleted under a lease on its tip as read here, so one
 * rewritten during the run is not removed. Never stops the command: a rescue
 * left behind is set aside by the next run, whose head has moved past it.
 */
const deleteRescue = async (io: Io, workflow: Writer, rescue: string, only?: string): Promise<void> => {
  let tip: string;
  try {
    tip = await io.github.refTip(rescue);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) {
      console.log(`No ${rescue} to delete.`);
    } else {
      console.log(`::warning::Could not read ${rescue}, so it was not deleted. The next run sets it aside; delete it by hand: ${describe(error)}`);
    }
    return;
  }
  if (only !== undefined && tip !== only) {
    console.log(`${rescue} holds ${tip}, not the approved commit, so it was left for the run it belongs to.`);
    return;
  }
  const deleted = await tolerated(
    inWriteLog(`Could not delete ${rescue}. The next run sets it aside; delete it by hand.`),
    () => workflow.deleteRef({ ref: rescue, lease: { tip } }),
  );
  if (deleted) console.log(`Deleted ${rescue}: this run succeeded.`);
};

/**
 * The re-review, asked for once the pull request shows the pushed head
 * (#229): GitHub moves a pull request's head asynchronously after a push, and
 * a label added first can carry the commit before it. Bounded: past it, the
 * label goes on anyway, since review reads the branch tip itself. Then this
 * run's own label off (#236), `agent:review` removed first so its add fires
 * (#236), and the add, with the loop's token, since a label added with the
 * workflow token triggers nothing.
 *
 * A failed add stops the command, naming the review as what is missing: this
 * run's threads are answered and still open, so a second fix run would answer
 * them again (#111). Without the App or `AGENT_PAT` the label goes on and
 * fires nothing, so the pull request is told (#105).
 */
const requestReview = async (
  inputs: Inputs,
  io: Io,
  pr: number,
  loop: Writer,
  workflow: Writer,
  pushed: string | undefined,
): Promise<void> => {
  if (pushed !== undefined) {
    await waitForHead(io.github, pr, pushed, {
      waitSeconds: seconds(inputs.HEAD_WAIT_SECONDS, "HEAD_WAIT_SECONDS"),
      pollSeconds: seconds(inputs.HEAD_POLL_SECONDS, "HEAD_POLL_SECONDS"),
    });
  }
  await tolerated(inWriteLog(`Could not take \`${FIX_LABEL}\` off PR #${pr}.`), () => loop.removeLabel(pr, FIX_LABEL));
  await tolerated(
    inWriteLog(`Could not take \`${REVIEW_LABEL}\` off PR #${pr} before adding it.`),
    () => loop.removeLabel(pr, REVIEW_LABEL),
  );
  try {
    await loop.addLabel(pr, REVIEW_LABEL);
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    throw new Error(`Couldn't add \`${REVIEW_LABEL}\` after this run, so no re-review was requested.`, { cause: error });
  }
  if (inputs.LOOP_TOKEN_SOURCE === "app" || inputs.LOOP_TOKEN_SOURCE === "pat") return;
  console.log(
    `::warning::Neither the loop's App nor AGENT_PAT is set, so this label was added with GITHUB_TOKEN and will NOT trigger agent-review. Add ${REVIEW_LABEL} by hand on PR #${pr}.`,
  );
  await tolerated(inWriteLog("…and that could not be said on the pull request either."), () => workflow.comment(pr, NO_REVIEW_STARTS));
};

/**
 * What `fix:publish` may write, and how many of each (ADR 0005): one push,
 * one rescue deletion and the pull request's two staged refs' (#928); a reply per
 * thread on the pull request, and no resolve; a comment each for the rescue
 * note, the nothing-to-do note, the conversation record and the note that no
 * review will start, and the runner's caps of top-level comments and notes;
 * three label removals, the third `agent:allow-protected` once used, and one
 * `agent:review`; one edit of the body's status line, and one comment saying
 * why, where the round hands the pull request back (#919, #973); and one ready mark. Anything else is refused and stops it.
 */
const limits = (threads: number): Limits => ({
  pushRef: 1,
  deleteRef: 3,
  reply: threads,
  comment: 5 + MAX_TOP_LEVEL_COMMENTS + MAX_OUT_OF_SCOPE_NOTES,
  removeLabel: 3,
  addLabel: 1,
  editPullRequest: 1,
  markReadyForReview: 1,
});

/** A read publish cannot go on without, its failure said as a sentence: nothing has been written yet. */
const read = async <T>(what: string, request: () => Promise<T>): Promise<T> => {
  try {
    return await request();
  } catch (error) {
    throw new Error(`Could not read ${what} from GitHub, so nothing was pushed or posted: ${describe(error)}`, { cause: error });
  }
};

const commit = (value: string, name: string): string => {
  if (!/^[0-9a-f]{40}$/.test(value)) {
    throw new Error(`${name} is ${JSON.stringify(value)}, which is not a full commit id, so there is no head to check the agent's commits against.`);
  }
  return value;
};
