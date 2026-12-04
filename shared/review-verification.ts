import { fitted, type Cleaned } from "./clean.js";
import { asRecord, asString } from "./common.js";
import { maintainerOnlyIn, withSeverityBadgesAsText, type Severity } from "./review-findings.js";
import { RESOLUTION_MARKER } from "./record.js";

/**
 * A finding an earlier review of this pull request raised and **nothing has yet
 * verified as fixed**.
 *
 * It is carried rather than re-found: the id was written by the workflow when
 * the finding was first posted (#110) and is read back off the surface it was
 * posted on, so a finding survives being reworded, re-anchored, or answered by
 * a fix run that reworded it again. Text is never matched across rounds.
 *
 * Every review is handed these, after a fix round or not (#109, decision 1). A human
 * may have pushed the fix, and the question "is this still true of the code in
 * front of me" has the same answer whoever wrote the commit.
 */
export interface CarriedFinding {
  /** The identifier the workflow wrote when the finding was first posted. */
  readonly id: string;
  /**
   * The thread it lives in, and the thing this file exists to be able to
   * resolve. Every finding has one since #127, and since #224 nothing reads a
   * finding out of a review body, so there is no carried finding without it.
   */
  readonly threadId: string;
  /** One line: where it is and what it claims, as the review that raised it wrote it. */
  readonly text: string;
  /**
   * What the record lists a **threaded** finding as (#134): the title the
   * review that raised it wrote, read back off the thread's marker — or, on a
   * thread an older release wrote, the claim alone. Never `text`, which is the
   * anchor, any `(outdated …)` clause and the claim, and reads as a paragraph
   * inside a link.
   */
  readonly title: string;
  /** `path:line`, rendered beside the title as every entry's is. */
  readonly anchor: string;
  /**
   * The rating the review that raised it gave it, read back off the marker the
   * workflow wrote (#109, decision 9). Absent where the finding was posted by a
   * release that wrote no severity, which the record renders as a badge-less
   * entry rather than inventing one.
   *
   * Never re-rated here. Severity is the judgement of the review that found the
   * problem, and a later round that quietly moved it would make the record
   * disagree with the thread it came from.
   */
  readonly severity?: Severity;
  /**
   * A link to the thread it lives in, where the response carried one — the
   * record entry's link back to where it was raised (#109, decision 8).
   *
   * It matters most here rather than on a fresh finding: a fresh finding's
   * thread is opened by the same mutation that posts the body, so its URL does
   * not exist yet, and its thread renders directly beneath that review anyway.
   * A carried one's thread sits under an older review, which is where a reader
   * has to be taken rather than told to scroll.
   */
  readonly url?: string;
  /**
   * The finding as its thread holds it, the badge and the marker taken off
   * (`threadFindingBody`), where the thread holds any: what a review that
   * records it as a minor finding (#616) records and files it with.
   */
  readonly body?: string;
  /**
   * A maintainer's own word on this finding, where one of them answered the
   * thread it lives in (#109, decision 10).
   *
   * Present only where the reply passed the author gate, which is what makes it
   * usable as a permission rather than as evidence: a review may rule a finding
   * `declined`, and that ruling closes the thread **only** if a maintainer is
   * on record here. Every feedback surface is world-writable, so a decline the
   * gate did not pass is a stranger's, and a loop that closed its own findings
   * on one would be taking instructions from the pull request it is reviewing.
   */
  readonly maintainerReply?: MaintainerReply;
  /**
   * The closing reply this workflow already posted, where **no human has
   * answered it since** (#133). It says the finding was verified, but the
   * resolve after it did not go through. The workflow's own later comments do
   * not clear it: `agent:fix` is still shown the thread and still owes it an
   * outcome (`closedAsOn` in `shared/pr-feedback.ts`).
   *
   * Carried so the ruling that would repeat it resolves without replying again.
   * A reply is the record of why a thread closed, and a thread that gets one
   * per round is how #130 collected nine identical ones.
   */
  readonly closedAs?: ResolutionReason;
  /**
   * Whether the review that left it open last flagged it **maintainer-only**
   * (#974): read off that review's body, where the newest one this loop posted
   * records the ids. What the fix round after that review was not handed, and
   * so what the early stop does not judge it by. Once this review rules on it,
   * `verifyCarried` sets it from this review's ruling instead: the latest
   * review's ruling decides.
   */
  readonly maintainerOnly?: true;
  /**
   * This review's one line on what changed about it, where it ruled the
   * finding `open` and said what closes it is now different (#974): posted as
   * a reply on its thread, and marked *updated* in the *Open* list. Set only
   * by `verifyCarried`.
   */
  readonly updated?: string;
}

/**
 * What a maintainer said on one of this loop's threads, and who they were.
 *
 * Both halves are quoted into the reply that closes the thread. GitHub records
 * `resolutionReason` and exposes it nowhere afterwards (#109), so a thread
 * closed as `WONT_FIX` has nothing on it saying whose decision that was unless
 * the reply carries it — and "the reviewer decided not to pursue its own
 * finding" and "the maintainer declined it" are the two readings that must not
 * collapse.
 */
export interface MaintainerReply {
  readonly login: string;
  readonly body: string;
}

/**
 * An open review thread this loop opened, read off the pull request by
 * `pr-feedback.ts`.
 *
 * Separate from `CarriedFinding` because the two answer different questions: a
 * thread is a surface GitHub has, and a carried finding is a claim about the
 * code the review is asked to rule on.
 */
export interface AgentThread {
  readonly threadId: string;
  readonly findingId: string;
  /** Where the thread is anchored and what its first comment claims. */
  readonly text: string;
  /** What a record entry lists it as. See `CarriedFinding.title`. */
  readonly title: string;
  /** `path:line`, with no clause. See `CarriedFinding.anchor`. */
  readonly anchor: string;
  /** The rating on the marker the review that raised it wrote, where it carries one. */
  readonly severity?: Severity;
  /** The thread's own permalink, where the response carried one. */
  readonly url?: string;
  /** The finding as the thread holds it. See `CarriedFinding.body`. */
  readonly body?: string;
  /**
   * The **latest** thing a maintainer said on it, where one of them did — and
   * the only reply a review may rule `declined` on, which is what keeps the
   * reply the review read and the reply the thread closes on one comment. See
   * `maintainerReplyOn` in `shared/pr-feedback.ts`.
   */
  readonly maintainerReply?: MaintainerReply;
  /** The closing reply already on it, unanswered by a human. See `CarriedFinding`. */
  readonly closedAs?: ResolutionReason;
  /** Whether the newest review this loop posted flagged it maintainer-only (#974). See `CarriedFinding`. */
  readonly maintainerOnly?: true;
}

/**
 * A finding a **human** closed, read off a thread this loop opened whose
 * `resolvedBy` is somebody other than the workflow bot (#109, decision 10).
 *
 * Not a `CarriedFinding`, and the difference is the whole point: a carried
 * finding is something this review is asked to rule on, and this is something
 * it is told not to. There is nothing left to verify and nothing left to close
 * — what it is handed for is so that it does not re-derive the same problem
 * from the diff and post it again, which is the one move that overrules a
 * maintainer without anybody deciding to.
 */
export interface SettledFinding {
  readonly findingId: string;
  /** Who closed it. Named in the prompt, so the reviewer can see it was not this loop. */
  readonly resolvedBy: string;
  /** One line: where it was and what it claimed, as the review that raised it wrote it. */
  readonly text: string;
}

/**
 * Everything an earlier review of this pull request left open, read off the
 * threads this loop opened.
 *
 * Only threads (#224). A v0.4.0 review recorded a finding with no anchor in
 * the diff as a line in its body, and a later round used to read those back out
 * of the latest review body; since #127 every finding has a thread, so the
 * body is no longer a source. One finding per id: an id somehow on two
 * threads is carried once, from the first.
 */
export const carriedFindings = (threads: readonly AgentThread[]): CarriedFinding[] => {
  const seen = new Set<string>();
  const carried: CarriedFinding[] = [];

  for (const thread of threads) {
    if (seen.has(thread.findingId)) continue;
    seen.add(thread.findingId);
    carried.push({
      id: thread.findingId,
      threadId: thread.threadId,
      text: thread.text,
      title: thread.title,
      anchor: thread.anchor,
      ...(thread.severity === undefined ? {} : { severity: thread.severity }),
      ...(thread.url === undefined ? {} : { url: thread.url }),
      ...(thread.body === undefined ? {} : { body: thread.body }),
      ...(thread.maintainerReply === undefined ? {} : { maintainerReply: thread.maintainerReply }),
      ...(thread.closedAs === undefined ? {} : { closedAs: thread.closedAs }),
      ...(thread.maintainerOnly === true ? { maintainerOnly: true as const } : {}),
    });
  }

  return carried;
};

/** Said where there is nothing to verify, so the absence is a statement rather than a gap. */
const NOTHING_CARRIED =
  "(no finding from an earlier review of this pull request is open: either this is the first review, or every earlier finding has been verified fixed.)";

/**
 * Said beside a finding whose thread already carries this workflow's closing
 * reply (#133). Without it, a finding the last round verified shows up again
 * with nothing to say why, which reads like a regression.
 */
const CLOSE_DID_NOT_LAND =
  " _(an earlier review already verified this and replied, but the close did not go through; rule on the code as it is now)_";

/**
 * Said beside a finding the last review flagged maintainer-only (#974), so
 * this one rules on the flag again knowing what it was.
 */
const FLAGGED_BEFORE = " _(the last review flagged this maintainer-only: rule on the flag again)_";

/**
 * What the open findings are, said above them, and how to rule on them, said
 * below: printed only where there is one to rule on (#749, audit #704 H4), so
 * a review with none is handed the one line `NOTHING_CARRIED` says and not
 * the rules. Moved from `review/prompt.md` as they were written there.
 */
const CARRIED_INTRO = [
  "These were raised by an earlier review of this pull request and nothing has verified them fixed.",
  "Each carries the identifier the workflow gave it when it was posted; the evidence is on the thread",
  "it was raised in, under **EXISTING FEEDBACK** above.",
].join("\n");

const CARRIED_RULES = [
  "**Rule on every one of them, by identifier, in `verified`.** For each: `landed` if the current code",
  "resolves it, `open` if it does not, `declined` if a maintainer has refused it, and one line saying",
  "why. Check the code in front of you rather than a claim that it was fixed; a reply saying a finding",
  "was addressed is an assertion, and verifying it is the whole of this job. **`open` is the ruling",
  "for a finding the current code does not clearly resolve.**",
  "",
  "This is asked of **every** review, this round included. A finding does not need a fix round to have",
  "been settled: a human may have pushed the fix, or the finding may have been wrong.",
  "",
  "A finding you rule `landed` has its thread closed by the workflow, with your line as the reason.",
  "One you rule `open` counts against this pull request exactly as a finding of your own would, and",
  "**ruling it `open` is the whole of reporting it**. If there is more to say about it than the line",
  "beside its identifier, say it in that line.",
  "",
  "**`declined` is a maintainer's decision, and you only report it.** Rule a finding `declined` only",
  "on the maintainer's latest reply on its thread, and only where that reply refuses it in words",
  "(\"won't fix\", \"this is intended\", \"leave it\"). The workflow closes the thread as *won't fix*,",
  "quoting that reply. Every other reply (an explanation, a question, \"I'll get to it\", or a refusal",
  "the maintainer has since revisited) leaves the finding `open`.",
  "",
  "**On every `open` ruling, rule on two more things.** `maintainerOnly: true` where closing the",
  "finding needs a step only a maintainer can take (*A FINDING NO FIX ROUND CAN CLOSE*, below), and",
  "left off otherwise: your ruling replaces the last review's, so one flagged before and ruled `open`",
  "without the flag is an ordinary finding again. And `changed: true` where what closes the finding is",
  "now different from what its thread says (a round edited the prompt again, so the eval must cover the",
  "new wording): the `note` is then posted on its thread as what changed. The finding keeps its",
  "identifier and its thread while the code moves under it; never rule it `landed` as outdated and",
  "raise it again as a new finding.",
].join("\n");

/**
 * The open findings as the review agent is shown them: one line each, the id
 * first.
 *
 * The id is what the agent answers on, so it leads. What follows it is the
 * earlier review's own one-line claim — enough to know which finding is meant,
 * and not a re-statement of the evidence, which is still on the thread the
 * agent can read in the feedback it was already given. The exception is a
 * thread already carrying its closing reply. That thread is no longer open
 * feedback (`shared/pr-feedback.ts`), so its line says why it is here instead.
 *
 * A badge image reaching here comes out as its alt text
 * (`withSeverityBadgesAsText`): a thread's claim may quote one, and this is
 * prompt text (#135).
 */
export const renderCarriedFindings = (carried: readonly CarriedFinding[]): string =>
  carried.length === 0
    ? NOTHING_CARRIED
    : [
        CARRIED_INTRO,
        "",
        carried
          .map(
            (finding) =>
              `- \`${finding.id}\`: ${withSeverityBadgesAsText(finding.text)}` +
              (finding.maintainerOnly === true ? FLAGGED_BEFORE : "") +
              (finding.closedAs === undefined ? "" : CLOSE_DID_NOT_LAND),
          )
          .join("\n"),
        "",
        CARRIED_RULES,
      ].join("\n");

/** Said where no maintainer has closed anything, for the reason `NOTHING_CARRIED` is said. */
const NOTHING_SETTLED = "(no finding on this pull request has been closed by a maintainer.)";

/**
 * What the settled findings are, and what a maintainer's close means, printed
 * only beside one (#749, as `CARRIED_INTRO` is). Moved from `review/prompt.md`
 * as they were written there.
 */
const SETTLED_INTRO = [
  "Findings an earlier review raised that a **human** then closed by hand: settled, and out of every",
  "field.",
].join("\n");

const SETTLED_RULES = [
  "A maintainer closing a thread is the decision on that point; re-posting it as though it were new",
  "is this loop overruling the person it works for, and the record has no way to recognise that it has",
  "happened. If you believe one of them is now a different problem (the code has changed since and",
  "broken something else), say so about *that* problem, naming what changed.",
].join("\n");

/**
 * What a maintainer has already closed, as the review agent is shown it — and
 * the instruction that goes with it, which is the whole of why the section
 * exists (#109, decision 10).
 *
 * No identifier leads these, unlike `renderCarriedFindings`: there is nothing
 * for the review to answer about them, and an id in a list it may not respond
 * to is an invitation to respond. What it is given instead is who closed it and
 * what it said, which is what a reviewer needs to recognise the same problem if
 * it derives it again from the diff.
 *
 * *Including by rephrasing* is stated rather than implied. The record matches
 * findings by id and never by text (#109, decision 2), so a re-derived finding
 * gets a **new** id and nothing downstream can tell it is the settled one
 * coming back — this line is the only thing standing between a maintainer's
 * decision and a loop that re-litigates it every round.
 */
export const renderSettledFindings = (settled: readonly SettledFinding[]): string =>
  settled.length === 0
    ? NOTHING_SETTLED
    : [
        SETTLED_INTRO,
        "",
        ...settled.map(
          (finding) =>
            `- ${withSeverityBadgesAsText(finding.text)} · closed by @${finding.resolvedBy}`,
        ),
        "",
        "Each of these is **settled by the maintainer**. Do not raise it again, in these words or in any others.",
        "",
        SETTLED_RULES,
      ].join("\n");

/**
 * What a review says about one carried finding.
 *
 * Two of these answer *did the code change*, and there is no third answer to
 * that question. *Partly* is the value that is not here on purpose: a finding
 * that is half fixed is a finding, and the surface it is open on is the place
 * to say what is left. A middle value would have to decide whether it closes
 * the thread, and either answer is one of the two below written less plainly.
 *
 * `declined` answers a different question, which is why it is a third value
 * rather than a shade of the other two (#109, decision 10; #112): a maintainer
 * replied on the thread saying they will not fix this, and the code is
 * therefore not going to change. The review reports what it read; whether that
 * reading closes anything is `verifyCarried`'s, and it does only where a
 * maintainer is on record.
 */
export type VerificationStatus = "landed" | "open" | "declined";

export interface VerificationEntry {
  /** The id, exactly as it was given. One this file did not hand over is dropped. */
  readonly id: string;
  readonly status: VerificationStatus;
  /**
   * Why, in one line — posted into the thread as the reply that records the
   * resolution.
   *
   * Optional, and defaulted rather than required, for the reason a missing
   * title is: this is display. Refusing the output over it would lose the whole
   * review, including the verification it is part of.
   */
  readonly note?: string;
  /**
   * On an `open` ruling, whether closing the finding needs a step only a
   * maintainer can take (#974). Ruled again by every review: one flagged
   * before and ruled `open` without it here is an ordinary finding again.
   */
  readonly maintainerOnly?: true;
  /**
   * On an `open` ruling, whether the finding changed: what closes it is now
   * different (#974), which `note` says. The finding keeps its id and its
   * thread; it is never closed as outdated and raised again.
   */
  readonly changed?: true;
}

export const parseVerification = (value: unknown): VerificationEntry => {
  const record = asRecord(value, "verification");
  const status = asString(record["status"], "verification status");
  if (status !== "landed" && status !== "open" && status !== "declined") {
    throw new Error(`verification status must be "landed", "open" or "declined", got "${status}"`);
  }

  const note = record["note"] ?? record["why"];
  // Both flags are about a finding still open: on a closing ruling there is
  // nothing for either to change, so they are dropped there.
  const open = status === "open";
  return {
    id: asString(record["id"] ?? record["findingId"] ?? record["finding_id"], "verification id"),
    status,
    ...(typeof note === "string" && note.trim() !== "" ? { note: note.trim() } : {}),
    ...(open && maintainerOnlyIn(record) ? { maintainerOnly: true as const } : {}),
    ...(open && record["changed"] === true ? { changed: true as const } : {}),
  };
};

/**
 * Why a thread closed.
 *
 * Two are GitHub's own words, two of the three `resolveReviewThread` takes.
 * `INVALID` is the one left out: a finding that was never real is one this
 * loop has no way to establish — the review that would say so is the same one
 * that raised it — and a maintainer saying it is arrives here as a decline,
 * which is a `WONT_FIX` with a human behind it rather than a judgement of its
 * own.
 *
 * The third is the loop's (#616): `MINOR`, a thread a review resolved because
 * every finding left open on the pull request is below the repository's
 * `AGENT_FIX_MIN_SEVERITY`, so the finding is recorded as a **minor finding**
 * and filed at merge instead. Not fixed and not declined, so neither of
 * GitHub's words is true of it: `review:publish` sends GitHub `WONT_FIX` for
 * it (`githubReason`), the nearest it takes, and the reply and its marker
 * say which it was.
 */
export type ResolutionReason = "ADDRESSED" | "WONT_FIX" | "MINOR";

/** The `resolutionReason` GitHub is sent for a closure: its own word, or `WONT_FIX` for a minor one. */
export const githubReason = (reason: ResolutionReason): "ADDRESSED" | "WONT_FIX" =>
  reason === "MINOR" ? "WONT_FIX" : reason;

/**
 * One thread the workflow closes, as the review runner hands it to
 * `review:publish` (ADR 0007): which thread, why, and the words the reply is
 * made of, never the reply itself. `closingReply` writes that, marker and
 * all, from what publish read; the runner composing it would put the loop's
 * marker in a file the agent's runner can write.
 *
 * `reason` is what the workflow sends as `resolutionReason`. GitHub validates
 * it and then exposes it on no field at all, so it is the reply, not this, that
 * a later reader can see; both come from this one value so the two cannot
 * disagree. A thread closed as verified carries the review's note on it, and
 * one a maintainer declined carries their reply, which the closing reply
 * quotes.
 */
export type ThreadResolution = {
  readonly threadId: string;
  /**
   * True where the thread already carries this reply's kind: a closing reply
   * this workflow posted for the same reason, which no human has answered
   * (#133). The workflow then retries the resolve and posts nothing. It posts
   * on any other value, since a thread must never close without a record of
   * why.
   *
   * What the thread is read for is the **marker** on such a reply, never the
   * words it opens with — see `resolutionMarker`. A prose match is one the fix
   * agent can satisfy, and this field deciding "no reply needed" on the
   * strength of the fixer's own words is a thread closing with no review's
   * record on it.
   */
  readonly alreadyReplied: boolean;
} & (
  | { readonly reason: "ADDRESSED"; readonly note?: string | undefined }
  | { readonly reason: "WONT_FIX"; readonly maintainerReply: MaintainerReply }
  /** Below the repository's threshold, which the reply names (#616). */
  | { readonly reason: "MINOR"; readonly threshold: Severity }
);

/**
 * How each closing reply opens — what a **human** reads first, and nothing this
 * loop decides anything on. Which reason a reply records is the marker below.
 */
export const VERIFIED_FIXED = "**Verified fixed.**";
export const CLOSED_AS_WONT_FIX = "**Closed as won't fix.**";
export const RECORDED_AS_MINOR = "**Recorded as a minor finding.**";

/**
 * The marker every closing reply ends with, and the whole of what says a thread
 * already carries one (#133).
 *
 * **A marker rather than the prose above it**, for the reason no other state in
 * this loop is matched across rounds either (#109, decision 2; `findingMarker`
 * is the same mechanism for the same reason). The words are written into the
 * `inline` surface verbatim, and the fix agent — which is shown that surface,
 * owes an outcome on every thread in it, and has its replies posted **by this
 * same bot** — could open one with them. Matched on prose, that reply said "this
 * thread already has its closing reply": the next review would skip its own,
 * resolve the thread, and leave the fixer's claim as the only record of why it
 * closed, which is the one thing the reply-before-resolve ordering exists to
 * prevent. A marker cannot be reached that way, because
 * `withoutFindingMarkers` takes it out of every string a model wrote before any
 * of it is posted.
 *
 * Spelled here, beside the composers, and read by `closingReplyReason` below.
 * `shared/review-findings.ts` holds only the name, which is what its strip
 * needs.
 */
const resolutionMarker = (reason: ResolutionReason): string =>
  `<!-- ${RESOLUTION_MARKER} ${reason} -->`;

/**
 * The same marker as read. One format, one place it is spelled — the reader
 * beside the composer, for the reason `parseFindingMarkers` lives beside
 * `findingMarker`: two descriptions of one format drift on the release that
 * changes either.
 *
 * It accepts the three reasons and nothing else, which is narrower than the strip
 * in `shared/review-findings.ts` matches. That direction is deliberate: a
 * payload this version does not understand is not a record, and is still a
 * marker a model must not be able to post.
 */
const CLOSING_REPLY_MARKER = new RegExp(
  `<!--\\s*${RESOLUTION_MARKER}\\s+(ADDRESSED|WONT_FIX|MINOR)\\s*-->`,
  "g",
);

/**
 * Which closing reply `body` is, or `undefined` for anything else — read off
 * the marker, never off the prose.
 *
 * The caller must still check the comment's author: a marker is a selector, not
 * a control (`FINDING_MARKER`), and only the workflow bot's copy is a record.
 * The two together are what make it one: a model's copy is stripped before it
 * is posted, and anyone else's is a comment from somebody who is not us.
 *
 * A reply posted by a release before the marker existed reads as `undefined`
 * here. That is one further reply on a thread that already has one, once, and
 * then the marker is there — the alternative is keeping a prose match that the
 * loop's own fixer can satisfy, which is the bug this replaces.
 */
export const closingReplyReason = (body: string): ResolutionReason | undefined => {
  const found = [...body.matchAll(CLOSING_REPLY_MARKER)];
  // The last, by `lastMarkerOn`'s rule: the workflow writes its own at the end
  // of what it posts, so an earlier one is a marker the body quoted.
  return found[found.length - 1]?.[1] as ResolutionReason | undefined;
};

/** Said in the reply where the review verified the fix but wrote nothing about it. */
const NO_NOTE = "The current change resolves this.";

/**
 * The reply posted into a thread as it closes.
 *
 * It says who closed it, because that is the part a reader cannot see: GitHub
 * records `resolutionReason` and exposes it nowhere afterwards (#109), so the
 * reply is the only record that this thread was closed by a review that read
 * the code rather than by the run that claimed to have fixed it.
 *
 * The footnote names only the closer. The contrast with the fix run is why the
 * line exists, and that belongs here rather than in every thread it closes.
 */
export const resolutionReply = (note: string | undefined): string =>
  [
    `${VERIFIED_FIXED} ${note ?? NO_NOTE}`,
    "",
    "_Resolved by the review agent._",
    "",
    resolutionMarker("ADDRESSED"),
  ].join("\n");

/**
 * The reply posted into a thread the maintainer declined.
 *
 * It is **their words, quoted**, and not the review's summary of them. The
 * review read a reply and judged it a decline; if it read wrong, a quote is
 * what lets the maintainer see that in one glance and reopen the thread, while
 * a paraphrase would close their thread under a sentence they did not write.
 *
 * What it quotes is the **latest** maintainer reply on the thread, which is the
 * only one a review may rule on (`maintainerReplyOn`), and it is written as
 * *this is the reply the review read as a refusal* rather than as *@x declined
 * this*. The difference is the whole of what this reply can honestly claim: no
 * field on a `VerificationEntry` names which comment the review read, so an
 * assertion about who decided would be this file inventing an attribution on a
 * thread where two people spoke. Stating the evidence instead leaves a
 * misreading legible — a quoted question is plainly not a decline — where an
 * attribution would put a maintainer's name on a decision they never took.
 *
 * Quoted line by line rather than as one block, so a reply carrying its own
 * blank lines, list or fence stays inside the quote instead of ending it half
 * way through.
 */
export const declineReply = (reply: MaintainerReply): string => {
  const quoted = reply.body
    .trim()
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");

  return [
    `${CLOSED_AS_WONT_FIX} The review read @${reply.login}'s latest reply as declining this finding. If it wasn't, reopen this thread.`,
    "",
    quoted,
    "",
    resolutionMarker("WONT_FIX"),
  ].join("\n");
};

/**
 * The reply posted into a thread a review resolved as **minor** (#616): every
 * finding left open on the pull request is below the repository's
 * `AGENT_FIX_MIN_SEVERITY`, so this one is recorded in the review body's
 * *Minor findings* and filed at merge, unless a later commit fixes it first.
 * It says so, because the thread closing is otherwise indistinguishable from
 * a fix, and it says how to have it fixed before the merge.
 */
export const minorReply = (threshold: Severity): string =>
  [
    `${RECORDED_AS_MINOR} Every finding left open on this pull request is below the repository's \`AGENT_FIX_MIN_SEVERITY\` (\`${threshold}\`), so this thread is resolved and the finding is recorded under *Minor findings* in the review, to be filed when the pull request merges unless a later commit fixes it first. To have it fixed before the merge, add the \`agent:fix\` label.`,
    "",
    "_Resolved by the review agent._",
    "",
    resolutionMarker("MINOR"),
  ].join("\n");

/** The reply a resolution closes its thread with, written from what the runner handed over. */
export const closingReply = (resolution: ThreadResolution): string =>
  // Within GitHub's limit on a reply (#391), cut in the handed-over text and never in the loop's lines or marker.
  fitted((part) =>
    resolution.reason === "WONT_FIX"
      ? declineReply({ ...resolution.maintainerReply, body: part(resolution.maintainerReply.body as Cleaned) })
      : resolution.reason === "MINOR"
        ? minorReply(resolution.threshold)
        : resolutionReply(resolution.note === undefined ? undefined : part(resolution.note as Cleaned)),
  );

/** Said on a finding's thread where a review marked it changed and wrote no line on what changed. */
const NO_CHANGE_NOTE = "What closes this finding has changed since it was raised.";

/**
 * A carried finding as this review ruled it `open` (#974): flagged
 * maintainer-only where this ruling flags it, and not otherwise, since the
 * latest ruling decides; and carrying this review's line on what changed,
 * where it says the finding changed.
 */
const ruledOpen = (finding: CarriedFinding, entry: VerificationEntry): CarriedFinding => {
  const { maintainerOnly: _earlier, updated: _before, ...rest } = finding;
  return {
    ...rest,
    ...(entry.maintainerOnly === true ? { maintainerOnly: true as const } : {}),
    ...(entry.changed === true ? { updated: entry.note ?? NO_CHANGE_NOTE } : {}),
  };
};

/**
 * What the review's verification means for each carried finding: the threads to
 * close, and the findings still owed.
 *
 * **Silence is "still open".** A carried finding the review said nothing about
 * stays open and counts, rather than being taken as settled — the same
 * direction every other unreadable thing in this loop fails in. A review that
 * ran out of attention before it reached the last finding must not thereby
 * close it, and the cost of the other reading is a thread that vanishes with
 * nobody having checked it.
 *
 * An id nobody handed over is dropped, for the reason `filterOutcomes` drops an
 * invented thread id: models invent plausible-looking ones, and an invented id
 * here would either resolve nothing or — if it collided — close a finding the
 * review never looked at.
 *
 * A **declined** one closes too, as `WONT_FIX` rather than `ADDRESSED` — the
 * code did not change, the person who owns it decided — and stops counting
 * toward the verdict, which is what "the maintainer's decisions stick" costs
 * and is meant to cost. It closes only where a maintainer's reply reached this
 * far; see the gate inside.
 */
export const verifyCarried = (
  carried: readonly CarriedFinding[],
  verified: readonly VerificationEntry[],
): {
  resolutions: ThreadResolution[];
  stillOpen: CarriedFinding[];
  /**
   * Every carried finding that stopped being open on this round, whatever
   * closed it — the record's *Resolved since last review* (#109, decision 8).
   * The findings whose threads `resolutions` closes, and the list the record
   * renders them from.
   */
  resolved: CarriedFinding[];
} => {
  const known = new Map(carried.map((finding) => [finding.id, finding] as const));
  const reported = new Map<string, VerificationEntry>();

  for (const entry of verified) {
    if (!known.has(entry.id)) {
      console.warn(`Dropping a verification of unknown finding ${entry.id}.`);
      continue;
    }
    if (reported.has(entry.id)) {
      console.warn(`Dropping a duplicate verification of finding ${entry.id}.`);
      continue;
    }
    reported.set(entry.id, entry);
  }

  const resolutions: ThreadResolution[] = [];
  const stillOpen: CarriedFinding[] = [];
  const resolved: CarriedFinding[] = [];

  for (const finding of carried) {
    const entry = reported.get(finding.id);
    if (entry === undefined) {
      console.warn(`Finding ${finding.id} was not verified either way; it stays open.`);
      stillOpen.push(finding);
      continue;
    }
    if (entry.status === "open") {
      stillOpen.push(ruledOpen(finding, entry));
      continue;
    }
    if (entry.status === "declined") {
      // **The author gate, and the one place it is spent.** The review read
      // prose and called it a decline; what makes that closeable is not the
      // reading but the reply it read, which reaches here only where
      // `isTrustedAuthor` passed its author. So a decline with no maintainer
      // behind it, an untrusted stranger's, leaves the finding open and
      // counting, which is the direction every other unreadable thing in this
      // loop fails in.
      if (finding.maintainerReply === undefined) {
        console.warn(
          `Finding ${finding.id} was ruled declined, but no maintainer reply on it passed the author gate; it stays open.`,
        );
        stillOpen.push(finding);
        continue;
      }
      resolutions.push({
        threadId: finding.threadId,
        reason: "WONT_FIX",
        maintainerReply: finding.maintainerReply,
        alreadyReplied: finding.closedAs === "WONT_FIX",
      });
      resolved.push(finding);
      continue;
    }
    resolutions.push({
      threadId: finding.threadId,
      reason: "ADDRESSED",
      ...(entry.note === undefined ? {} : { note: entry.note }),
      alreadyReplied: finding.closedAs === "ADDRESSED",
    });
    resolved.push(finding);
  }

  return { resolutions, stillOpen, resolved };
};
