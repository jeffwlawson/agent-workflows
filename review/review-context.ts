import { readBrief, type Brief } from "./acceptance-criteria.js";
import {
  fetchTrustedCommentList,
  fetchTrustedIssue,
  gh,
  renderTrustedComments,
} from "../shared/common.js";
import {
  fetchPullRequestFeedback,
  unreadableNote,
  type UnreadableSelection,
} from "../shared/pr-feedback.js";
import { keyedByChangedFiles, parseDiffLines } from "../shared/diff-lines.js";
import type { LoopAccounts } from "../shared/loop-accounts.js";
import { LINKED_ISSUE } from "../shared/record.js";
import type { PostedNote } from "../shared/fix-notes.js";
import type { CriteriaSource, LinkedIssue } from "../shared/review-output.js";
import {
  carriedFindings,
  type CarriedFinding,
  type SettledFinding,
} from "../shared/review-verification.js";

export interface PullRequestContext {
  /**
   * The pull request's GraphQL node id. The review is posted through
   * `addPullRequestReview`, whose input names the pull request by node id
   * rather than by number (#110) — so it is read here, while the token is still
   * in hand, and not by the step that posts.
   */
  readonly prId: string;
  readonly prTitle: string;
  readonly prBody: string;
  readonly issueNumber: string;
  readonly issueTitle: string;
  readonly linkedIssue: string;
  /** Whether there is a linked issue, and whether its text was read (#435): the case its criteria's absence is. */
  readonly issueRead: LinkedIssue;
  /**
   * The linked issue's acceptance criteria, as `readBrief` reads them
   * off its body and its trusted comments, where triage posts its brief (#214). Where
   * its author is untrusted, off its trusted comments alone (#444): its own text
   * never reaches the agent. Empty where there is no linked issue, or where it
   * names none.
   */
  readonly criteria: readonly string[];
  /**
   * Which text `criteria` came from, in order, and how many from each, with
   * each text's link where GitHub gave one (#929): so the review can say so,
   * and a list that shrank to one comment's is visible.
   */
  readonly criteriaSources: readonly CriteriaSource[];
  /**
   * The text `criteria` were read from, the linked issue's brief, for the
   * sections of it a review reads besides (#541). Undefined where there is no
   * linked issue.
   */
  readonly brief: Brief | undefined;
  /** Collaborator-authored conversation comments on the PR and linked issue. */
  readonly discussion: string;
  /**
   * Feedback selections the API refused, already rendered into `discussion` for
   * the agent. Carried separately so the runner can say the same thing in its
   * own log, where a human debugging the run reads it.
   */
  readonly unreadableFeedback: readonly UnreadableSelection[];
  /**
   * What an earlier review of this pull request raised and nothing has verified
   * fixed yet — the open threads this loop opened, and the open entries in the
   * latest review body it posted (#111).
   *
   * Handed to **every** review, after a fix round or not. A human may have
   * pushed the fix, and "is this still true of the code in front of me" has
   * the same answer whoever wrote the commit; a record only the review after a
   * fix round read would be one that a human's push silently emptied.
   */
  readonly carriedFindings: readonly CarriedFinding[];
  /**
   * What a **maintainer** has already closed on this pull request (#109,
   * decision 10). Handed to every review as settled, so the one thing it is
   * never asked to do is raise it again.
   *
   * Beside `carriedFindings` rather than inside it, because the two are
   * opposite instructions: rule on these, leave those alone. A single list with
   * a flag on it would make "settled" one more property of a finding a review
   * is answering about, and a review that answered would be overruling a human
   * by filling in a field.
   */
  readonly settledFindings: readonly SettledFinding[];
  /**
   * The out-of-scope notes the fix run posted since this loop's last review
   * (#213), each of which this review rules on: filed on merge, or dropped with
   * a reason. Read off the conversation by marker and by bot author, in the
   * fetch.
   */
  readonly fixNotes: readonly PostedNote[];
  readonly diff: string;
  readonly diffLines: Map<string, Set<number>>;
}

/**
 * How the review reads the note `unreadableNote` writes, printed only where a
 * feedback selection was refused (#780, audit #704 H4), ahead of the feedback
 * the note sits with. Moved out of `review/prompt.md` as it was.
 */
export const UNREADABLE_FEEDBACK_RULE = [
  "A note headed *Feedback that could not be read* below says what the API refused and what that",
  "leaves unknown, which can change a conclusion (`howChecked` records where it does)."
].join("\n");

/**
 * Gather everything the review agent needs, read here rather than by the agent
 * so it has no reason to reach for `gh` itself (see the token-boundary note in
 * implement.ts). This is the *lite* context: PR metadata, the linked issue, and
 * the diff. It deliberately omits the review-thread GraphQL that the full
 * workflow uses to reply to human comments.
 */
export const fetchPullRequestContext = (
  ghRepo: string,
  prNumber: string,
  baseRef: string,
  accounts: LoopAccounts,
  issue?: string,
): PullRequestContext => {
  const prView = JSON.parse(gh(["pr", "view", prNumber, "--json", "id,title,body"])) as {
    id: string;
    title: string;
    body?: string | null;
  };

  const issueMatch = (prView.body ?? "").match(LINKED_ISSUE);
  // `issue` is the one issue this review is about, where the body cannot say:
  // a PRD PR's slice round, whose body closes the parent and every sub-issue,
  // and which reviews one of them (PRD #222). It wins over the body's first
  // closing keyword, which there names the parent.
  const issueNumber = issue ?? issueMatch?.[1] ?? "";

  // SECURITY: `fetchTrustedIssue` returns the title/body only when the issue's
  // author is trusted by `isTrustedAuthor` — org-adjacent or better, which is
  // not the same as write access (see `TRUSTED_ASSOCIATIONS`, #68) — and never
  // fetches comments. On a public repo anyone can open an issue or comment on
  // one, and this text reaches an unsandboxed, token-holding agent that posts
  // public output — so untrusted issue text is a prompt-injection /
  // exfiltration source. Gating on author association (not on field type)
  // keeps this input behind the same boundary the rest of the loop assumes,
  // and holds even once community-authored issues enter the backlog.
  //
  // On an untrusted issue, only its trusted comments are read (#444): as the
  // discussion, as on any issue, and for criteria, by the acceptance-section
  // rule alone. Never its title or body, so the checklist fallback, which reads
  // only the body, does not apply. A maintainer restating the criteria is how
  // an outsider's report is adopted; quoting the outsider in that comment
  // carries the quote in, as it already does on a trusted issue.
  let issueTitle = "";
  let linkedIssue = "(no linked issue found)";
  let brief: Brief | undefined;
  let bodyUrl: string | undefined;
  let issueRead: LinkedIssue = { kind: "none" };
  // Read once, for both the discussion below and the criteria: triage posts
  // its brief, and with it the criteria the work was scoped to, as a comment
  // on the issue rather than into its body (#214).
  const trustedIssueComments = issueNumber ? fetchTrustedCommentList(ghRepo, issueNumber, accounts) : [];
  if (issueNumber) {
    const fetched = fetchTrustedIssue(ghRepo, issueNumber, accounts);
    if (fetched.trusted) {
      issueRead = { kind: "read", number: Number(issueNumber) };
      issueTitle = fetched.title;
      linkedIssue = fetched.body || "(linked issue has no description)";
      bodyUrl = fetched.url;
      brief = readBrief(
        fetched.body,
        trustedIssueComments.map((comment) => comment.body),
      );
    } else {
      issueRead = { kind: "untrusted", number: Number(issueNumber) };
      brief = readBrief(
        "",
        trustedIssueComments.map((comment) => comment.body),
      );
      linkedIssue = `(linked issue #${issueNumber} was opened by a non-collaborator; its text is omitted so world-writable input never reaches the agent)`;
    }
  }

  // Every feedback surface on the PR, author-gated, via the same shared fetch
  // `agent:fix` uses: review summaries, unresolved inline threads (replies
  // included), and conversation comments. A re-review therefore sees the notes
  // a human left on the previous one instead of repeating itself. Not its own
  // earlier review bodies (#224): it has their findings as the open findings
  // and the threads already.
  const feedback = fetchPullRequestFeedback(ghRepo, prNumber, baseRef, accounts);
  const issueComments = renderTrustedComments(trustedIssueComments);
  // A review **degrades** where the fix runner refuses: it holds `contents:
  // read` and produces text, so proceeding on what survived is right. What it
  // must not do is proceed *silently* — a refused selection used to render as an
  // absent section, and an absent section reads as agreement, so the agent
  // repeated work a human had already commented on with nothing recording why
  // (#76).
  //
  // The note sits with the feedback it qualifies rather than at the end. What
  // follows it comes from a different fetch — `fetchTrustedCommentList` on the
  // linked issue — which the refusal says nothing about, and a caveat that
  // spans a section it has no bearing on is one the agent has to guess the
  // scope of.
  const discussion = [
    feedback.unreadable.length === 0 ? "" : UNREADABLE_FEEDBACK_RULE,
    feedback.allForReview,
    unreadableNote(feedback.unreadable),
    issueComments && `### On the linked issue\n\n${issueComments}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  // The three-dot diff against the PR's *base branch* (changes since the
  // merge-base) — never a two-dot fallback, which has different semantics and
  // would silently mis-filter inline comments. Empty legitimately means "no
  // changes", not an error. See `diffCommandAgainstBase` for why the base must
  // be the PR's real base rather than a hardcoded `main`.
  const diff = feedback.diff;

  return {
    prId: prView.id,
    prTitle: prView.title,
    prBody: prView.body ?? "",
    issueNumber,
    issueTitle,
    linkedIssue,
    issueRead,
    criteria: brief?.criteria ?? [],
    criteriaSources: (brief?.sources ?? []).map((source): CriteriaSource => {
      const url = source.from === "body" ? bodyUrl : trustedIssueComments[source.index]?.url;
      return { from: source.from, count: source.count, ...(url === undefined ? {} : { url }) };
    }),
    brief,
    discussion,
    unreadableFeedback: feedback.unreadable,
    // Assembled here rather than in the fetch, which reads GitHub surfaces and
    // reports what it read. Which threads make one finding is the review's
    // question.
    carriedFindings: carriedFindings(feedback.agentThreads),
    settledFindings: feedback.settledFindings,
    fixNotes: feedback.outOfScopeNotes,
    diff,
    // The files come from git's file list and the lines from the patch — see
    // `keyedByChangedFiles` for why the list, not the patch, decides the keys.
    diffLines: keyedByChangedFiles(parseDiffLines(diff), feedback.changedFiles),
  };
};
