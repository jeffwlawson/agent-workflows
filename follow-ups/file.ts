import { GitHubError } from "../engine/github.js";
import type { GitHubReader } from "../engine/read.js";
import { ReadBackFailed, WriteFailed, type Limits, type Writer } from "../engine/writer.js";
import { describe, inWriteLog, pullRequestNumber } from "../shared/command-helpers.js";
import type { CommandIo } from "../shared/command-io.js";
import type { COMMANDS } from "../shared/contract.js";
import type { InputValues } from "../shared/env.js";
import { planChecklist, type ChecklistIssue } from "./checklist.js";
import { isCommentFor, isStubFor, planFollowUps, type PlannedComment, type PlannedIssue } from "../shared/follow-up-plan.js";
import { isWorkflowBot, loopAccounts, type LoopAccounts } from "../shared/loop-accounts.js";
import { FOLLOW_UP_STUB_LABEL, FOLLOW_UPS_LABEL, LINKED_ISSUE } from "../shared/record.js";
import { FOLLOW_UPS_LIST_LIMIT } from "../shared/review-output.js";

type Declared = (typeof COMMANDS)["follow-ups:file"];
type Inputs = InputValues<Declared["inputs"]>;
type Io = CommandIo<Declared["outputs"]>;

/**
 * File the out-of-scope findings a review recorded, once the pull request has
 * closed (#49).
 *
 * The first command (ADR 0004), `follow-ups:file`, which was the sixth runner,
 * the one that **runs no model**. There is no prompt beside this file and no
 * agent below it: the workflow that invokes it is the only one in the loop
 * holding `issues: write`, and reading arbitrary issue bodies with a model
 * while holding that is a prompt-injection surface nothing here has. What
 * would be the agent's judgement is a pure function instead: `planFollowUps`,
 * which every dedup and authenticity rule is unit-tested through.
 *
 * It has two jobs since #544. On every merge it posts the **post-merge
 * checklist**, the linked briefs' *After merge, by a human* items, planned by
 * `planChecklist` (`follow-ups/checklist.ts`). Then, only where the marker is
 * on, it **files**: three lines of work and an order, gather, plan, perform.
 * It decides exactly one thing itself, and only because a plan cannot be made
 * without it: whether the marker is still on the pull request, which gates
 * the filing and nothing else. The CLI reads
 * its inputs and hands them over, and turns anything it throws into `fail()`.
 *
 * It reads through the engine's reader and writes through its writer (#510),
 * with the workflow's token alone and within `LIMITS`, so every write it makes
 * is capped and in its write log, and a test drives it with the fakes. Issues
 * first, because the report names them and cannot be written until they have
 * numbers; then the comments on open issues that already record a finding
 * (#606); the report; and the marker **last, and only on a plan that asked for
 * it**: it is left in place on every refusal and every failure, where it is both
 * the retry affordance and the signal that this pull request's findings are
 * unfiled. A retry is safe: every stub carries its finding's identity in its
 * marker, so the retry reports it as *already filed* and creates only what is
 * missing, and every comment carries the same key, so the retry finds its own
 * and posts it once.
 *
 * The off switch is **the caller**. `follow-ups.yml` invokes this subcommand,
 * and nothing invokes a reusable except a caller's reference — so a repository
 * that copies the rest of the loop and not the `follow-ups` job in the PR-side
 * caller file (#225) never files anything, and turning it off later is deleting
 * that one job.
 * This said "no reusable references this one yet" while that was true (#49) and
 * stopped being true at #50, which is worse than an ordinary stale line: it
 * named an off switch nobody can use, where every other artifact here
 * (the PR-side caller file, `docs/ADOPTING.md` §4, `README.md`, `GLOSSARY.md`)
 * names the caller.
 */

export const file = async (inputs: Inputs, io: Io): Promise<void> => {
  // Read before anything else, so a malformed list fails the run before it
  // reads the pull request.
  const accounts = loopAccounts(inputs.AGENT_LOOP_LOGINS);
  // Parsed rather than carried as text: it is the key the same-pull-request
  // case matches on, so a `NaN` would match nothing, quietly turning every
  // retry into a second copy of every stub.
  const pr = pullRequestNumber(inputs.PR_NUMBER);

  const pull = await io.github.pullRequest(pr);
  const { workflow } = io.writers(LIMITS);

  // On every merge, labelled or not (#544): the label is the opt-out of
  // filing, not of being reminded, and a brief can name a post-merge check on
  // a pull request whose review found nothing out of scope. So it comes first,
  // and the label below gates the filing alone. Only on a merge, though: the
  // manual entry point also starts this run on a pull request closed without
  // merging, on either orchestrator, and its work never landed, so there is
  // nothing to check after it. Read live, as REST's `merged` says it.
  //
  // A checklist that cannot be gathered or posted never costs the filing: its
  // failure is held while the findings are filed, and fails the run after
  // them, so the conclude comment still says the checklist may be missing.
  let checklistFailed: Error | undefined;
  if (pull.merged) {
    try {
      await postChecklist(io.github, workflow, pr, pull.body, accounts, inputs.GITHUB_SERVER_URL);
    } catch (error) {
      checklistFailed = error instanceof Error ? error : new Error(String(error));
      console.log(`::warning::${checklistFailed.message} Filing goes on.`);
    }
  } else console.log(`#${pr} has not merged, so there is no post-merge checklist.`);

  await fileFindings(io, workflow, pr, pull.labels, accounts);
  if (checklistFailed !== undefined) throw checklistFailed;
};

/** The filing: the findings the reviews recorded, filed where the marker is on. */
const fileFindings = async (io: Io, workflow: Writer, pr: number, labels: readonly string[], accounts: LoopAccounts): Promise<void> => {
  // The only branch in the filing. The label is the opt-out, so it is re-read
  // here rather than taken from the event payload, which is assembled when the
  // event fires and does not reflect a label removed a second before the merge
  // button. A pull request that cannot be read throws rather than reading as
  // unmarked: that would drop its findings in silence, with the marker that
  // makes the retry possible still on.
  if (!labels.includes(FOLLOW_UPS_LABEL)) {
    // No comment, no refusal, no label. A job condition cannot make an API
    // call, so this job starts on every merge and mostly ends here: most
    // merges have no findings, and a comment on each of those is how a
    // channel teaches people to stop reading it.
    console.log(`#${pr} does not carry \`${FOLLOW_UPS_LABEL}\`. Nothing to file.`);
    return;
  }

  const plan = planFollowUps(
    { prNumber: pr, reviews: await io.github.reviewHistory(pr), stubs: await io.github.labelledIssues(FOLLOW_UP_STUB_LABEL) },
    accounts,
  );
  // Bounded before anything is written, so a runaway plan fails whole rather
  // than at the limit half way through: each finding is one stub or one
  // comment, and together they stay within the cap the stubs always had.
  const planned = plan.issues.length + plan.comments.length;
  if (planned > FOLLOW_UPS_LIST_LIMIT) {
    throw new Error(
      `The plan files ${plan.issues.length} issue(s) and comments on ${plan.comments.length}, more than the ${FOLLOW_UPS_LIST_LIMIT} one run may write, so nothing was filed and \`${FOLLOW_UPS_LABEL}\` is left on.`,
    );
  }
  const available = new Set(plan.issues.length === 0 ? [] : await io.github.repoLabels());

  const created: number[] = [];
  let report = plan.report;
  for (const issue of plan.issues) {
    const number = await createStub(workflow, issue, available);
    created.push(number);
    report = report?.replace(issue.placeholder, `#${number}`);
  }

  let commented = 0;
  for (const comment of plan.comments) {
    if (await commentOnMatch(io.github, workflow, comment, accounts)) commented += 1;
  }

  if (report !== undefined) {
    await stopping(`Couldn't post the report on #${pr}`, () => workflow.comment(pr, report));
  }
  if (plan.removeMarker) {
    await stopping(`Couldn't remove \`${FOLLOW_UPS_LABEL}\` from #${pr}`, () => workflow.removeLabel(pr, FOLLOW_UPS_LABEL));
  }

  console.log(`Filed ${created.length} issue(s)${created.length === 0 ? "" : `: ${created.map((n) => `#${n}`).join(", ")}`}.`);
  if (plan.comments.length > 0) console.log(`Commented on ${commented} matched issue(s) of ${plan.comments.length}.`);
  // Both are worth a line even when nothing was filed. A run that reported
  // without removing the marker is a refusal, and a run that removed it
  // without reporting decided there was nothing to say — and telling those
  // two apart in a log is the whole reason they are printed.
  console.log(`Reported on #${pr}: ${report !== undefined}.`);
  console.log(`Marker removed: ${plan.removeMarker}.`);
};

/**
 * What it may write, and how many of each, on the workflow's writer: stubs up
 * to the most a review's hand-over may carry, a guard against a runaway plan
 * rather than a quota; comments up to that same figure, for the findings
 * written onto the open issue that records them (#606), and two more, the
 * post-merge checklist and the one report; and the marker's removal. The plan
 * is held to the figure before anything is written, stubs and those comments
 * together, one per finding. Every other
 * type is limited to none, and the loop's writer is never used: a stub made
 * with the workflow token starts no workflow, and a repository without
 * `AGENT_PAT` still files.
 */
const LIMITS: Limits = { createIssue: FOLLOW_UPS_LIST_LIMIT, comment: 2 + FOLLOW_UPS_LIST_LIMIT, removeLabel: 1 };

/**
 * The post-merge checklist (#544), gathered, planned by `planChecklist` and
 * posted. The linked issue is the first a closing keyword in the body names;
 * where it has sub-issues it is a PRD's parent, read first, then each
 * sub-issue in the list's order, open or closed: the list, not the `Closes`
 * block, which names only those open when it was last written.
 *
 * A link to a number that is no issue here posts nothing. An issue that cannot
 * be read otherwise fails the run, after the filing, rather than leaving its
 * items out of a checklist that would then look whole.
 */
const postChecklist = async (github: GitHubReader, workflow: Writer, pr: number, body: string, accounts: LoopAccounts, server: string): Promise<void> => {
  const linked = LINKED_ISSUE.exec(body)?.[1];
  if (linked === undefined) {
    console.log(`#${pr} links no issue, so there is no post-merge checklist.`);
    return;
  }
  const parent = Number(linked);
  // The link is read as the review reads it, where the number is no issue of
  // this repository: a pull request's number, an issue deleted, or one
  // transferred out. Those name no brief, so there is no checklist, and they
  // fail nothing. Any other read that fails, fails the run.
  const parentBody = await reading(`#${parent}`, async () => {
    try {
      const text = await github.issueBody(parent);
      return text.isIssue ? text : undefined;
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return undefined;
      throw error;
    }
  });
  if (parentBody === undefined) {
    console.log(`#${pr} links #${parent}, which is not an issue of this repository, so there is no post-merge checklist.`);
    return;
  }
  const subs = await reading(`#${parent}`, async () =>
    (await github.issueShape(parent)).subIssues > 0 ? (await github.subIssues(parent)).map((sub) => sub.number) : [],
  );
  const issues: ChecklistIssue[] = [{ number: parent, body: parentBody, comments: await reading(`#${parent}`, () => github.authoredComments(parent)) }];
  for (const number of subs) {
    issues.push(await reading(`#${number}`, async () => ({ number, body: await github.issueBody(number), comments: await github.authoredComments(number) })));
  }
  const existing = await reading(`the comments on #${pr}`, () => github.authoredComments(pr));

  const plan = planChecklist({ issues, existing }, accounts, server);
  if (plan.kind === "none") {
    console.log("No linked brief names a check for after the merge, so there is no post-merge checklist.");
    return;
  }
  if (plan.kind === "posted") {
    console.log(`#${pr} already carries the post-merge checklist, so it is not posted again.`);
    return;
  }
  try {
    await workflow.comment(pr, plan.body);
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    throw new Error(`Couldn't post the post-merge checklist on #${pr}: ${describe(error.cause)}`, { cause: error });
  }
  console.log(`Posted the post-merge checklist on #${pr}.`);
};

/** `read`, or a sentence naming what could not be read for the checklist. */
const reading = async <T>(what: string, read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    throw new Error(`Couldn't read ${what} for the post-merge checklist: ${describe(error)}`, { cause: error });
  }
};

/**
 * One planned stub, filed with the labels of its own the repository has, and
 * its number. A server error is read back by the `pr-follow-up` issues and the
 * planner's own match, and a stub found there is carried on with, said as a
 * warning.
 */
const createStub = async (workflow: Writer, issue: PlannedIssue, available: ReadonlySet<string>): Promise<number> => {
  const labels = issue.labels.filter((label) => available.has(label));
  const missing = issue.labels.filter((label) => !available.has(label));
  const title = JSON.stringify(issue.title);

  let created;
  try {
    created = await workflow.createIssue({
      title: issue.title,
      body: issue.body,
      labels,
      readBack: { label: FOLLOW_UP_STUB_LABEL, matches: isStubFor(issue) },
    });
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    if (error.cause instanceof ReadBackFailed) {
      throw new Error(
        `GitHub answered filing ${title} with a server error, and whether it was filed anyway could not be read back (${describe(error.cause.read)}). \`${FOLLOW_UPS_LABEL}\` is left on, so removing it and adding it back files whatever is missing, and nothing twice.`,
        { cause: error },
      );
    }
    throw new Error(`Couldn't file ${title}, so \`${FOLLOW_UPS_LABEL}\` is left on: ${describe(error.cause)}`, { cause: error });
  }
  if (created.readBack !== undefined) {
    console.log(
      `::warning::${inWriteLog(`GitHub answered filing ${title} with a server error (${created.readBack}), but #${created.number} is that stub, so this run goes on with it.`)}`,
    );
  }

  // Filed unlabelled rather than not filed. Both labels are newer than the
  // ones `docs/ADOPTING.md` §3 mandates, so an adopter can be current on the
  // pin and not have them — and a stub outside the triage flow is worth more
  // than a finding that was dropped for want of a label. Said out loud,
  // because an unlabelled stub is invisible to exactly the queue it was
  // filed for. On stdout, where the runner reads workflow commands from.
  if (missing.length > 0) {
    console.log(
      `::warning::Filed #${created.number} without ${missing.map((label) => `\`${label}\``).join(" and ")}, which this repository does not have. Create the label${missing.length === 1 ? "" : "s"} and add ${missing.length === 1 ? "it" : "them"} to the issue.`,
    );
  }
  return created.number;
};

/**
 * One finding written onto the open issue that records it (#606), unless a
 * comment the loop's own account wrote there already carries its key: a run
 * that commented and stopped before the marker came off, run again, posts it
 * once. Only the loop's comments are read back, because anyone can comment on
 * an issue and a comment quoting the key must not stop a finding being written.
 * Whether it posted.
 */
const commentOnMatch = async (github: GitHubReader, workflow: Writer, comment: PlannedComment, accounts: LoopAccounts): Promise<boolean> => {
  let existing;
  try {
    existing = await github.authoredComments(comment.issue);
  } catch (error) {
    throw new Error(`Couldn't read the comments on #${comment.issue}, so \`${FOLLOW_UPS_LABEL}\` is left on: ${describe(error)}`, { cause: error });
  }
  const own = isCommentFor(comment);
  if (existing.some((posted) => isWorkflowBot(posted.author, accounts) && own(posted.body))) {
    console.log(`#${comment.issue} already carries this pull request's comment for \`${comment.path}\`, so it is not posted again.`);
    return false;
  }
  await stopping(`Couldn't comment on #${comment.issue}`, () => workflow.comment(comment.issue, comment.body));
  return true;
};

/** `write`, or a sentence saying what failed and that `agent:follow-ups` is left on. */
const stopping = async (what: string, write: () => Promise<unknown>): Promise<void> => {
  try {
    await write();
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    throw new Error(`${what}, so \`${FOLLOW_UPS_LABEL}\` is left on: ${describe(error.cause)}`, { cause: error });
  }
};
