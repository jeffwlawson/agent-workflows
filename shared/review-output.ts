import { randomUUID } from "node:crypto";
import { asArray, asRecord, asString, standardSchema } from "./common.js";
import {
  DEFAULT_SEVERITY,
  findingTitle,
  isPreviouslyMissed,
  maintainerOnlyIn,
  maintainerOnlyMarker,
  meetsThreshold,
  parseFinding,
  parseSeverity,
  severityBadge,
  severityRank,
  SEVERITIES,
  withoutFindingMarkers,
  withoutOpeningLabel,
  withSuggestedChange,
  type Finding,
  type PlacedFinding,
  type Severity,
} from "./review-findings.js";
import {
  parseVerification,
  type CarriedFinding,
  type VerificationEntry,
} from "./review-verification.js";
import { BODY_HEADING, embeddableJson, FIX_ROUND_STATUS, FOLLOW_UPS_LABEL, FOLLOW_UPS_MARKER } from "./record.js";

/**
 * A problem the review found and this pull request will not fix — a defect in a
 * function the diff only calls, a missing test for behaviour it did not change.
 * The third output channel, beside the summary and the findings (#47).
 *
 * It exists because both of the other two lose it. A finding in the summary is
 * text on a review nobody reads once the PR has merged; and a finding is
 * about this pull request by definition, which an out-of-scope one is not.
 */
export interface FollowUp {
  /** One line, as a human scans it in a triage list. */
  readonly title: string;
  /** `path` or `path:line` — where a reader starts. Not validated against the diff. */
  readonly location: string;
  /** Evidence it is real, then why this PR cannot fix it. */
  readonly body: string;
  /**
   * How bad it is, for display (#109, decision 9) — shown in the recorded block
   * on the pull request and written into the stub filed once it merges, which
   * is the surface it matters on: a triage list is read at a glance, and a
   * stub that arrives without one is rated by whoever opens it first.
   *
   * It does **not** reorder this list. The cap drops from the end and the
   * finding's place in it is half the dedup key a filing run recognises its own
   * work by (`shared/follow-up-plan.ts`), so sorting here would change which
   * findings are filed and which stub a retry matched — a display field
   * deciding an outcome, which is the thing severity exists not to be.
   */
  readonly severity: Severity;
  /**
   * The id the workflow gave it when it was first recorded (#247), carried
   * verbatim in the payload from then on. What a later round on a PRD PR
   * carries it forward by and de-duplicates on, never its text: a finding
   * reworded between rounds is the case an id exists for.
   *
   * Never the model's: `recordFollowUps` gives everything the model recorded a
   * fresh one, so an entry cannot name an earlier round's to displace it.
   * Absent on a payload written before ids existed.
   */
  readonly id?: string;
  /**
   * Which kind of follow-up it is (#616). Absent is **out of scope**, a
   * problem this pull request will not fix, which is every entry written
   * before kinds existed. `minor` is a **minor finding**: a finding in this
   * pull request's own code that the review recorded rather than threaded,
   * because every finding open on the pull request was below the repository's
   * `AGENT_FIX_MIN_SEVERITY` (`placeByThreshold`). It is carried and ruled by
   * id on every pull request, is exempt from the cap and from the body's
   * shedding, and is listed under *Minor findings* rather than *Follow-ups*.
   *
   * The workflow's to write, never the model's, as `id` is: `parseFollowUp`
   * never reads it, and only `parseFollowUpsBlock` does, off a payload.
   */
  readonly kind?: "minor";
  /**
   * Whether a later review narrowed it (#932): a commit fixed part of it, and
   * the review replaced its location and text with what still holds. Shown as
   * *narrowed* beside the entry, so a reader sees the round did act on it.
   *
   * The workflow's to write, never the model's, as `kind` is: `recordFollowUps`
   * sets it on applying a `narrowed` ruling, and only `parseFollowUpsBlock`
   * reads it back, off a payload. Additive under `FOLLOW_UPS_VERSION` 1: a
   * reader that has never heard of it files the narrowed text all the same.
   */
  readonly narrowed?: true;
}

/** Whether a follow-up is a minor finding (#616), rather than out of scope. */
export const isMinor = (followUp: FollowUp): boolean => followUp.kind === "minor";

/**
 * At most this many **out-of-scope** follow-ups per review — the ones the
 * model records in `followUps`. Enforced by `capFollowUps` and *never* by the
 * schema — see the comment there.
 *
 * Not a bound on the recorded list as a whole. Findings the diff could not
 * anchor are moved to follow-ups ahead of these and are exempt (#127), so the
 * list runs past this by exactly their number — see `recordFollowUps`.
 */
export const MAX_FOLLOW_UPS = 3;

/**
 * The most follow-ups a review's hand-over may carry, and so the most issues
 * one `follow-ups:file` run may open (#510): far past any review, a guard
 * against a runaway rather than a budget. **Not** `MAX_FOLLOW_UPS`, which is
 * how many one round records; a PRD PR's review carries every round's
 * forward. One figure for both workflows, so the guard and the limit it
 * guards cannot drift apart.
 */
export const FOLLOW_UPS_LIST_LIMIT = 200;

/**
 * The cap for a pull request with `landedSlices` slices on it (#247):
 * `MAX_FOLLOW_UPS` per slice. A PRD PR carries every slice of its PRD, and its
 * newest review carries forward what every earlier round recorded, so a
 * six-slice PRD is not held to one pull request's budget. A regular pull
 * request is one slice, and anything under one is read as one, so its cap
 * stays `MAX_FOLLOW_UPS`.
 */
export const followUpsCap = (landedSlices: number): number =>
  MAX_FOLLOW_UPS * Math.max(1, Number.isFinite(landedSlices) ? Math.floor(landedSlices) : 1);

/**
 * A fresh follow-up id, random for the reason a finding's is (`newFindingId`):
 * derived from the text, it would change when a round reworded the entry.
 */
export const newFollowUpId = (): string => `fu-${randomUUID().replace(/-/g, "").slice(0, 8)}`;

/**
 * The hard limit on the pull request's `title`, in characters (#218). A title
 * is one line a reader scans in a list, and the commit subject a squash merge
 * lands; GitHub's own limit is far past where either reads well.
 */
export const MAX_TITLE_LENGTH = 100;

/**
 * The hard limit on the pull request's `summary`, in words (#218). The brief
 * asks for something short about what was built; this is where that stops
 * being a request.
 */
export const MAX_SUMMARY_WORDS = 150;

/**
 * The hard limit on `howChecked`, in words. The brief asks for under 150;
 * this is where that stops being a request.
 *
 * Truncated rather than refused, which is the choice `capFollowUps` and
 * `parseFinding` both make: a reviewer that wrote a long paragraph about what
 * it verified has not produced a broken review, and rejecting the output would
 * lose every finding in it.
 */
export const MAX_HOW_CHECKED_WORDS = 150;

/**
 * What the review decided about one **out-of-scope note** the fix run left
 * (#213): record it as a follow-up, filed on merge like any other, or drop it
 * with a reason the body states. See `applyNoteRulings`.
 *
 * A drop carries a reason by type, because a drop with none is the silent loss
 * the ruling exists to end. A promotion carries what makes it a follow-up and
 * the note does not have: a severity, and a location where the review can name
 * a better one than the note gave.
 */
export type NoteRuling =
  | {
      readonly noteId: string;
      readonly status: "promoted";
      readonly severity: Severity;
      readonly location?: string;
    }
  | { readonly noteId: string; readonly status: "dropped"; readonly reason: string };

/**
 * What the review decided about one follow-up **an earlier round on a PRD PR
 * recorded** (#495), or one minor finding an earlier review recorded on any
 * pull request (#616), named by the id the workflow gave it: still open at the
 * reviewed head, narrowed since (#932), with the location and text of the part
 * that still holds, or resolved since, with a reason the body states. See
 * `recordFollowUps`, which drops a resolved one, replaces a narrowed one, and
 * keeps every other.
 *
 * A resolution carries its reason by type, as a dropped note does: a carried
 * follow-up that disappears with nothing saying why is a loss nobody can check.
 * A narrowing carries its replacement the same way: one with no new text would
 * leave the stale one standing.
 */
export type FollowUpRuling =
  | { readonly id: string; readonly status: "open" }
  | { readonly id: string; readonly status: "narrowed"; readonly location: string; readonly text: string }
  | { readonly id: string; readonly status: "resolved"; readonly reason: string };

/** A carried follow-up the review ruled resolved, as the body lists it (#495). */
export interface ResolvedFollowUp {
  readonly title: string;
  readonly location: string;
  readonly reason: string;
  /** `minor` where it was a minor finding a later commit fixed (#616). */
  readonly kind?: "minor" | undefined;
}

/**
 * What the review decided about one of the linked issue's **acceptance
 * criteria** (#214), named by the id it was handed it under (`C1`, `C2`, …).
 *
 * `changed` carries its reason by type: a criterion dropped or replaced on
 * purpose with nothing saying why is the silent change #214 exists to end. An
 * `unmet` one carries an anchor, because it becomes a fix-before-merge finding
 * (`applyCriteriaRulings`) and a finding is posted on the diff.
 */
export type CriterionRuling =
  | { readonly id: string; readonly status: "met" }
  | { readonly id: string; readonly status: "changed"; readonly reason: string }
  | {
      readonly id: string;
      readonly status: "unmet";
      readonly reason?: string;
      readonly path: string;
      readonly line: number;
      readonly severity: Severity;
      /** Where closing it needs a step only a maintainer can take (#974), as on a finding. */
      readonly maintainerOnly?: true;
    };

/**
 * One criterion as the body lists it: the issue's own words, and what the
 * review said. `unchecked` is a criterion the review said nothing about, shown
 * as such rather than left out, so a list that looks complete is complete.
 */
export interface CriterionResult {
  readonly id: string;
  readonly text: string;
  readonly status: "met" | "changed" | "unmet" | "unchecked";
  readonly reason?: string;
}

/**
 * Whether a revert undoes the change (#356): a **one-way** door is one it
 * cannot (a published release, deleted data, a migration). *When* a change
 * takes effect is its blast radius, not its door.
 */
export type Door = "one-way" | "two-way";

/**
 * What one failing-first test checks, as the review sketches it for the
 * body's Evidence (#355): pseudocode, above the assertion it failed on. The
 * workflow attaches it only to a test the test-first check's report lists as
 * failing first (`pickSketches`), so a sketch can describe a test and never add
 * one or mark one proven.
 */
export interface TestSketch {
  /** The test's name, as the report lists it. */
  readonly test: string;
  readonly sketch: string;
}

/**
 * A finding the skeptic pass disproved (#863), as the body lists it under
 * *Disproved by the skeptic*: its severity, its title, its anchor and the
 * skeptic's reason. Not posted, not counted, and not recorded as open.
 */
export interface DisprovedFinding {
  readonly severity: Severity;
  readonly title: string;
  readonly location: string;
  readonly reason: string;
}

/**
 * What the skeptic pass did (#863), where the body has anything to say about
 * it: `ran`, with the findings it disproved, or `failed`, where the call did
 * not come back with rulings and every candidate was posted.
 */
export type SkepticRecord =
  | { readonly kind: "ran"; readonly disproved: readonly DisprovedFinding[] }
  | { readonly kind: "failed" };

/** A note the review dropped, as the body lists it. */
export interface DroppedNote {
  readonly title: string;
  readonly reason: string;
  /** The note's permalink, where GitHub returned one. */
  readonly url?: string;
}

export interface ReviewOutput {
  /**
   * **One sentence naming what is unresolved**, written by the review (#109,
   * decision 8), and the line the body carries under its assessment heading.
   *
   * What it is for is the thing a count cannot say. *Changes recommended* is
   * three words over one finding and over nine, and `**Findings:** 3` says how
   * many rather than what — so this names the subjects: "Sequence validation,
   * empty-column rules and undo-safe state handling have blocking defects."
   *
   * Optional, and a blank one is absent: the body falls back to a sentence
   * built from the record, so a slot in the layout is never empty. Counts stay
   * on the `**Findings:**` line and are not repeated here.
   */
  readonly assessment?: string;
  /**
   * What the reviewer actually verified — tests run, behaviour traced, files
   * scanned. Rendered collapsed, on every review, under *How this was checked*.
   *
   * Capped at `MAX_HOW_CHECKED_WORDS`.
   */
  readonly howChecked?: string;
  /**
   * The pull request's title as the review would have it: one line, true of
   * the change as it now stands, in the adopter's commit convention (#218).
   * Written by the workflow, and only where anything was pushed since the
   * summary was last written (`summaryDue`).
   *
   * Capped at `MAX_TITLE_LENGTH`.
   */
  readonly title?: string;
  /**
   * What this pull request does, for the **summary block** in its body rather
   * than for the review comment (#218): the description lives in one place, and
   * it is the place a reader opens first. Written under the same rule as
   * `title`, between the block's markers and nowhere else.
   *
   * Capped at `MAX_SUMMARY_WORDS`.
   */
  readonly summary?: string;
  /**
   * The body's **Merge Danger** (#356), written beside `summary` and rendered
   * by the workflow under it (`renderMergeDanger`), so it is laid out the same
   * on every pull request whatever the model's formatting. `door` and
   * `blastRadius` (one word, free text: the review runs in repositories whose
   * words this one does not know) are absent where the model gave none, and
   * the render says so; the notes are absent where there is nothing to add.
   */
  readonly door?: Door;
  readonly doorNote?: string;
  readonly blastRadius?: string;
  /** Who is reached, and from when: on merge, or at the next release. */
  readonly blastRadiusNote?: string;
  /** One line per change a caller or a user has to act on. Absent where there is none. */
  readonly breaking?: string[];
  /**
   * A pseudocode sketch of a failing-first test, for the body's Evidence
   * (#355). The model's to write and the workflow's to place: one naming a test
   * the report does not list as failing first is dropped there. Absent where
   * there are none.
   */
  readonly testSketches?: TestSketch[];
  /**
   * Every problem the review found in this pull request, as the model produced
   * them. Where each one is posted — a line thread or a file-level thread — is
   * decided from the diff by `placeFindings`, not here and not by the model
   * (#110); one it can anchor nowhere in the diff is moved to `followUps`
   * rather than posted (#127, decision 3).
   */
  readonly findings: Finding[];
  readonly followUps: FollowUp[];
  /**
   * One ruling per finding an earlier review of this pull request left open:
   * did it land, or is it still owed (#111)?
   *
   * The review's own answer about somebody else's finding, which is why it is
   * a field of its own rather than more `findings`. What it decides is not the
   * review's to act on either — a landed finding is resolved by the workflow,
   * with the reason stated in the thread, and one still open is counted toward
   * this review's verdict. See `shared/review-verification.ts`.
   */
  readonly verified: VerificationEntry[];
  /**
   * The agent's judgement that **another pass over this branch will not settle
   * it**, in one line naming which case it is: the wrong thing was built, the
   * issue itself was wrong or unclear (doing what it asked is the defect, or the
   * code does not settle which of its readings was meant), or a check fails and
   * the diff does not explain why.
   *
   * Absent on nearly every review, and that is the point — it is what tells a
   * maintainer they have to read this one rather than act on it, so a review
   * that sets it for an ordinary finding spends the only signal that says so.
   */
  readonly needsYou?: string;
  /**
   * One ruling per out-of-scope note the fix run left since the last verdict
   * (#213). Absent where the review was handed none, which is nearly every
   * review.
   */
  readonly noteRulings?: NoteRuling[];
  /**
   * One ruling per follow-up an earlier round on a PRD PR recorded (#495).
   * Absent where the review was handed none, which is every regular pull
   * request's review.
   */
  readonly followUpRulings?: FollowUpRuling[];
  /**
   * One ruling per acceptance criterion of the linked issue (#214). Absent
   * where the review was handed none: no linked issue, or one with no
   * criteria to identify.
   */
  readonly criteria?: CriterionRuling[];
  /**
   * The review's one-line ruling on the commits that touched the brief's files
   * since it was read (#541): whether any of them changes what a criterion
   * means, naming the criterion and the commit where one does. Wanted only
   * where it was handed any; absent, the body says it gave none. It derives
   * no verdict: a criterion it moves is ruled in `criteria`.
   */
  readonly sinceBrief?: string;
  /**
   * What the review's own test run left unrun (#543): whether it ran tests,
   * and each test or suite exercising changed code that skipped for want of
   * something in the environment, with the reason. Absent where the review
   * did not say, which the body says rather than reading it as no run. It
   * derives nothing: not the verdict, not `needsYou`, not the follow-ups.
   */
  readonly notChecked?: NotChecked;
}

/** A test or suite the review's own run skipped, and why, as the run reported it (#543). */
export interface SkippedTest {
  readonly test: string;
  readonly reason: string;
}

/** Whether the review ran tests, and what its run skipped of the ones exercising the change (#543). */
export interface NotChecked {
  readonly ranTests: boolean;
  readonly skipped: readonly SkippedTest[];
}

/** The most skipped tests the body lists; the rest are counted in one line. */
export const MAX_NOT_CHECKED = 20;

/**
 * What the pull request's other checks said when the review ran, collected by
 * the workflow from the check-runs API rather than read out of the prose the
 * same step hands the agent.
 *
 * `unknown` is its own value and is **not** folded into `red`: a review that
 * could not see CI has not seen a failure, it has seen nothing. Both send a
 * finding-free review to a human, and they say different things about why.
 */
export type CiResult = "green" | "red" | "unknown";

/**
 * What a review answers, derived from what it found rather than written in it
 * (#96). The names are GitHub's own Copilot code review headings, verbatim, so
 * anyone who has read one of those already knows what ours mean.
 *
 * Three keys for three headings. *Changes recommended* used to have a second
 * key, the one the workflow posted where it was adding `agent:fix` itself
 * (#102), and its line said a fix round had started. That key is retired
 * (#297, #201's *Verdict lines*): every verdict now carries one fixed line,
 * true in every state, and whether a round starts is `startsFixRound` on the
 * row, which no line reads.
 *
 * A fourth, *changes recommended after a fix round*, was the round-2 answer and
 * went with the round rule (#202, PRD #200 decision 6): a later review may now
 * start another round, and the budget and the early stop bound the loop.
 */
export type Verdict = "approval recommended" | "changes recommended" | "needs a closer look";

export interface VerdictRow {
  readonly verdict: Verdict;
  /**
   * The heading the posted review body opens with: the assessment's marker and
   * its `label`. Copilot code review's own wording, so it is recognised rather
   * than learned — which is why it is a literal here rather than composed from
   * the key beside it.
   *
   * Shared by the three causes of *needs a closer look*: what differs between
   * those is the step, not the assessment.
   */
  readonly heading: string;
  /**
   * The heading without its marker, and the front of the status description.
   *
   * Two fields rather than one because the two surfaces accept different text.
   * A review body takes the emoji; a commit status description refuses any
   * character outside the Basic Multilingual Plane — `422 Description doesn't
   * accept 4-byte Unicode` — and every marker here is one. v0.3.0 put the
   * heading in the description, so every verdict it tried to post was
   * rejected, and the round detection that read them back saw none (#121).
   */
  readonly label: string;
  /**
   * The commit status's state. Only *approval recommended* is `success`: every
   * other row is something left to do, and a green tick beside one of those is
   * the verdict saying the opposite of what it means.
   */
  readonly state: "success" | "failure";
  /**
   * The next human step, and the whole promise of the feature: this line is
   * what makes the outcome actionable without reading the review.
   *
   * The body carries this on its own, under the heading. It is the long form,
   * and it is fixed per verdict (#201's *Verdict lines*, #297): true whatever
   * the pull request's state, PRD or not, auto-fix on or off, whichever round,
   * budget left or spent. A line that changes with any of those is a line that
   * can claim something the review cannot know.
   */
  readonly nextStep: string;
  /**
   * What GitHub shows beside the status: `<label>. <status line>`, written out
   * rather than composed, so the line a maintainer reads is in this table
   * verbatim. The status line is the short form of `nextStep`, and may differ
   * from it on every row: a status has 140 characters and no formatting. A
   * test holds it under GitHub's 140-character limit, which truncates where
   * the character ran out rather than where the sentence ends, and free of any
   * character GitHub refuses there (see `label`).
   */
  readonly description: string;
  /**
   * Which of #200's stops a *changes recommended* row is, where it is one: the
   * automatic fix rounds are spent, or the last one made no progress. Absent on
   * every row of the table itself. Read by the PRD chain's park comment
   * (`shared/prd-round.ts`), which names the reason a round stopped; the key
   * cannot, since both stops keep the plain row's key and its line.
   */
  readonly stop?: "budget spent" | "no progress";
  /**
   * Why a *changes recommended* row starts no round where the workflow would
   * have started one: on a PRD PR, the review carries no round header the
   * budget could count it by (#442). Not a stop: nothing about the loop is
   * spent, and a later numbered round starts its own. The body says it, under
   * *How this was checked*; the line does not change (#297).
   */
  readonly withheld?: "unnumbered";
  /**
   * Whether the workflow adds `agent:fix` itself on this verdict: a *changes
   * recommended* row where the budget step said a round would start and the
   * early stop did not fire (#201, #202). Present only then.
   *
   * A field rather than a key or a line (#297). The line is fixed and makes no
   * promise about automatic fixing, so this is the one thing that tells the
   * two cases apart, and the hand-off to the fix round selects on it.
   */
  readonly startsFixRound?: true;
  /**
   * Set on a *changes recommended* row where **every** open fix-before-merge
   * finding is a maintainer-only finding (#974): no fix round can close any of
   * them, so none starts, whatever budget is left, and the maintainer is handed
   * them. Not a stop: nothing is spent and nothing stalled. Its lines are
   * `MAINTAINER_ONLY`'s, which ask for the step and `agent:review` rather
   * than `agent:fix`.
   */
  readonly maintainerOnly?: true;
  /**
   * Which of *needs a closer look*'s causes chose this row's lines, on that
   * row and no other: what the runner hands over for publish to choose the
   * same lines by, since the key alone names three.
   */
  readonly cause?: CloserLookCause;
}

/**
 * The table, verbatim: #201's *Verdict lines*, settled with the maintainer on
 * 2026-09-30 and shipped by #297. The issue is the copy a human argues with.
 *
 * *Needs a closer look* is here once, for its key, heading, label and state,
 * and its lines are `CLOSER_LOOK`'s: three causes, one row each.
 */
export const VERDICTS: Readonly<Record<Verdict, VerdictRow>> = {
  "approval recommended": {
    verdict: "approval recommended",
    heading: "🟢 Approval recommended",
    label: "Approval recommended",
    state: "success",
    // True with or without minor findings (#616): an approval over one says
    // nothing blocks, never that nothing is left (the #105 and #124 class).
    nextStep:
      "Nothing here blocks the merge; any minor findings below are filed as one follow-up. You can merge once the PR is ready and no longer a draft.",
    description:
      "Approval recommended. Nothing blocks the merge; any minor findings are filed as one follow-up. You can merge once the PR is ready.",
  },
  "changes recommended": {
    verdict: "changes recommended",
    heading: "🟡 Changes recommended",
    label: "Changes recommended",
    state: "failure",
    nextStep:
      "The review found changes to make. To skip one, reply to its comment explaining why you're leaving it as is. Then, if the agent isn't already working, add the `agent:fix` label.",
    description:
      "Changes recommended. If the agent isn't already working on them, add the agent:fix label to have it make the changes.",
  },
  "needs a closer look": {
    verdict: "needs a closer look",
    heading: "🔵 Needs a closer look",
    label: "Needs a closer look",
    state: "failure",
    nextStep:
      "This needs your judgement before anything is changed. Read the review, then do one of these: (1) comment with what to change and add the `agent:fix` label, (2) push a fix yourself, (3) merge as is if you're satisfied, or (4) close the PR.",
    description:
      "Needs a closer look. Read the review, then tell the agent what to fix, fix it yourself, merge as is, or close the PR.",
  },
};

/**
 * Why a review needs a closer look, which decides what the step says (#209).
 * Three ways into one row: the agent said a fix round cannot settle it, a
 * failing check the review could not explain, and CI that never reported, or
 * had not finished (waiting for approval, or still running at the wait's
 * ceiling, #221). The action differs and the review knows the cause.
 */
export type CloserLookCause = "needs you" | Exclude<CiResult, "green">;

/**
 * *Needs a closer look*'s lines, one per cause, verbatim from the same table.
 * None depends on PRD, auto-fix or round.
 */
export const CLOSER_LOOK: Readonly<
  Record<CloserLookCause, Pick<VerdictRow, "nextStep" | "description">>
> = {
  "needs you": {
    nextStep: VERDICTS["needs a closer look"].nextStep,
    description: VERDICTS["needs a closer look"].description,
  },
  red: {
    nextStep:
      "A CI check failed, and the review couldn't trace it to the code. Read the failing check named in the review, then do one of these: (1) comment with what to change and add the `agent:fix` label, (2) push a fix yourself, (3) merge as is if the failure doesn't matter here, or (4) close the PR.",
    description:
      "Needs a closer look. A CI check failed and the review couldn't trace it to the code. Read the failing check, then fix it or merge as is.",
  },
  unknown: {
    nextStep:
      "CI hadn't finished, or couldn't be read, when the review ran. Approve any run that's waiting for approval, and once CI is done, add the `agent:review` label to review again. If this change doesn't need CI, you can merge it as is.",
    description:
      "Needs a closer look. CI hadn't finished or couldn't be read. Once it's done, add agent:review, or merge as is if CI isn't needed.",
  },
};

/**
 * *Changes recommended*'s lines where every open finding is maintainer-only
 * (#974): the step is the maintainer's, so the line asks for it and for
 * `agent:review` after it, or a decline by reply, in place of `agent:fix`.
 */
export const MAINTAINER_ONLY: Readonly<Pick<VerdictRow, "nextStep" | "description">> = {
  nextStep:
    "Every finding left open needs a step only you can take, so no fix round starts. Do the step each one names, then add the `agent:review` label; or, to leave one as is, reply to its comment explaining why, then add `agent:review`.",
  description:
    "Changes recommended. Each open finding needs a step only you can take: do it, or decline by reply, then add agent:review.",
};

/**
 * Everything the verdict depends on that is not in the review itself.
 *
 * An object rather than positional arguments, and the facts a caller could
 * forget are required rather than defaulted: a default is a caller that forgot
 * one silently getting the reading with no symptom.
 */
export interface VerdictInputs {
  readonly ci: CiResult;
  /**
   * What the fix round this review follows did with the findings it was given
   * (#202, PRD #200 decision 5), or `undefined` where this review follows no
   * fix round: the first review, or one nothing was pushed for.
   *
   * Where it closed none of them, no further automatic round starts, whatever
   * budget is left, and the verdict says why. New findings this review raised
   * are not in it: they neither count as progress nor reset anything.
   *
   * Required rather than optional, for the reason `stillOpen` is: a caller that
   * forgot it would never early-stop, and a loop that keeps spending rounds on
   * a fix that changes nothing looks, from outside, like a loop working.
   */
  readonly fixRoundProgress: FixRoundProgress | undefined;
  /**
   * How many findings an **earlier** review raised that this one checked and
   * found still open (#111, and #109 decision 1).
   *
   * They count exactly as this review's own do: a finding lives until a review
   * verifies it fixed, so one that has survived a round is more reason to stop
   * the merge than a fresh one, not less. A review that found nothing new and
   * three things still unfixed is not an approval.
   *
   * Required rather than defaulted to zero: a caller that forgot it recommends approving a pull request with unfixed
   * findings on it, which is the one failure here with no symptom.
   */
  readonly stillOpen: number;
  /**
   * How many of this review's own findings the workflow moved to `followUps`
   * because their anchor is in no file this pull request changes (#127,
   * decision 3).
   *
   * Subtracted rather than counted: a follow-up is by definition what this
   * pull request is not going to fix, so one of these blocking the merge is the
   * finding a maintainer has no thread to settle on — the state #124 closed.
   *
   * Required rather than defaulted to zero, for the reason `stillOpen` is. The
   * failure a default hides is the quiet one: the record is built from the
   * findings that were *placed* and so drops these on its own, so a caller that
   * forgot this derives a verdict from a bigger number than the body states —
   * the disagreement #105 closed, reopened from the other end.
   */
  readonly movedToFollowUps: number;
  /**
   * How many of this review's own findings `placeByThreshold` recorded as
   * **minor findings** rather than threads (#616): every finding open on the
   * pull request was below the repository's `AGENT_FIX_MIN_SEVERITY`.
   * Subtracted as `movedToFollowUps` is, since a minor finding has no thread
   * and blocks nothing, and `stillOpen` is then zero, the carried ones having
   * become minor entries too.
   *
   * Optional, and absent is none, because a caller that forgot it derives
   * *changes recommended* over minor findings: the direction that blocks an
   * approval rather than granting one.
   */
  readonly minorFindings?: number;
  /**
   * How many of the open fix-before-merge findings (this review's own and the
   * earlier ones it ruled still open) it flagged **maintainer-only** (#974).
   * Where they are all of them, no round starts, whatever budget is left or
   * whatever the last round did; where they are some, a round starts on the
   * rest. Optional, and absent is none: a caller that forgot it starts the
   * round it always started.
   */
  readonly maintainerOnly?: number;
  /**
   * Whether the workflow will add `agent:fix` itself if this review recommends
   * changes: the pull request's automatic fix rounds, or on a PRD PR this
   * round's (#331), are fewer than its fix-round budget, and `AGENT_PAT` is there to start one (#201, PRD #200).
   *
   * Facts only the workflow holds, and none is about the review: a repository
   * variable, the verdicts already posted on the pull request, and a secret.
   * Whether the last fix round made progress is not one of them (it is an
   * input of its own, and the arm below reads it first), so the conditions the
   * automatic fix fires on are ruled on in one place.
   *
   * Required rather than defaulted to `false`, for the reason `stillOpen` is. A
   * caller that forgot it derives a row without `startsFixRound`, which the
   * automatic-fix step selects on: the fix never starts, and the feature is off
   * with nothing anywhere saying so.
   */
  readonly autoFix: boolean;
  /**
   * Where this review carries no round header, because the pull request's
   * earlier rounds could not be read (#298), and on which kind of pull
   * request. Absent where it is numbered.
   *
   * On a PRD PR the budget counts a fix-round status by the header of the
   * review it links, so a round started from this one could not be counted:
   * the count would be unreadable from then on, and no later round on the PR
   * would start (#442). So there it starts none, and says why. A regular PR's
   * budget counts every status, so its review asks with or without a header.
   */
  readonly unnumbered?: "prd pr" | "regular pr";
  /**
   * The fix-round budget and how much of it this pull request has spent, or
   * on a PRD PR this round (#331), where the workflow could count it (#201). Read only where no round is starting:
   * a spent budget is a reason the loop has stopped, which the PRD chain's
   * park comment names (`stop`). The line does not: it is the same either way.
   *
   * Optional, because nothing is lost where it is absent: the row carries no
   * `stop`, and the park comment gives the plain reason.
   */
  readonly fixRounds?: FixRounds;
}

/** A pull request's fix-round budget, or a PRD PR round's (#331), and the automatic rounds spent against it. */
export interface FixRounds {
  readonly spent: number;
  readonly budget: number;
}

/**
 * The findings a fix round was asked to address, and how many of them the
 * review after it closed, matched by the ids the workflow wrote into them
 * (#202). Counts rather than the ids themselves, because the early stop only
 * asks whether any closed; the matching is `fixRoundProgress`'s, in
 * `review/review-round.ts`.
 */
export interface FixRoundProgress {
  readonly given: number;
  readonly closed: number;
}

/**
 * How many findings this pull request must not merge without fixing.
 *
 * **Every entry in `findings`**, whatever its placement and whatever its body
 * opens with. The label is not read here and is
 * not read anywhere that counts or records: by #96's decision 1 a finding is
 * one of two kinds and `followUps` is the other, so an entry in this list is
 * fix-before-merge by definition, and a predicate over the label was a second
 * definition of that which disagreed with the first — in the unsafe direction,
 * since an unlabelled finding then derived *approval recommended* over a
 * record that listed it.
 *
 * **This review's own findings, and not the ones it carried.** What an earlier
 * review left open is verified rather than re-found (#111) and reaches the
 * verdict through `VerdictInputs.stillOpen`; counting it here as well would
 * make every still-open finding worth two.
 *
 * Counted over the findings **as produced**, independently of which of the two
 * threadable placements each one got. Placement is the workflow's decision and
 * it can no longer lose a finding (#110), but the count must not depend on it
 * either way: what a review found and where GitHub would let it be posted are
 * two different questions.
 *
 * The one thing that does come off the count is `movedToFollowUps` — the
 * findings whose anchor is in no changed file at all, which by #127 decision 3
 * are follow-ups rather than blockers. That is not a placement decision wearing
 * a different hat: it changes which of the review's **two kinds** a finding is,
 * and a follow-up has never counted.
 *
 * `findings` alone (#224). The model once restated each finding in a second
 * list as well, and a line there with no finding behind it counted too; since
 * #127 every finding has a thread, and that list is gone. A model that still
 * writes one has it ignored by `parseReviewOutput`.
 */
export const countFixBeforeMerge = (output: ReviewOutput, movedToFollowUps: number): number =>
  output.findings.length - movedToFollowUps;

/**
 * One line of the review's record: what the finding is, how bad, where, and
 * whether this round is the one that found it (#109, decision 8).
 *
 * Three of its five fields are optional because the record holds two
 * populations that know different amounts about themselves. A finding this
 * review produced knows its severity and its anchor. A finding **carried** from
 * an earlier review knows the title and anchor its thread's marker carries, the
 * severity that review gave it where it gave one (read back rather than
 * re-rated), and the link to its thread.
 */
export interface RecordEntry {
  /** One line, as a reader scans a list of what is open. */
  readonly title: string;
  readonly severity?: Severity;
  /** `path:line`, where the entry has one of its own rather than inside `title`. */
  readonly anchor?: string;
  /**
   * A link to the thread the entry lives in, where there is one to link to
   * (#109, decision 8).
   *
   * Present on a **carried** entry and absent on a fresh one, which is a fact
   * about GitHub rather than a choice: a fresh finding's thread is opened by
   * the same `addPullRequestReview` call that posts this body, so its URL does
   * not exist while the body is being composed — and its thread renders
   * directly beneath the review anyway. A carried one's thread sits under an
   * older review, several screens up, which is where the link earns its keep.
   */
  readonly url?: string;
  /** Whether this review is the one that raised it — rendered as *new*. */
  readonly isNew: boolean;
  /** Whether this review flagged it maintainer-only (#974): rendered as *needs you*. */
  readonly maintainerOnly?: true | undefined;
  /** Whether this review said it changed (#974): rendered as *updated*. */
  readonly updated?: true | undefined;
}

/**
 * The review's findings as a record, in the three groups decision 8 names.
 *
 * A pure function of what the review produced and what it verified, separate
 * from the rendering so the grouping and the ordering can be argued with
 * directly rather than read out of a Markdown string.
 *
 * The groups are **disjoint**: a previously-missed finding is open, and it is
 * listed under *Previously missed* and nowhere else. That is decision 4 shown
 * rather than stated — the record having been wrong about this pull request is
 * the thing worth a group of its own.
 */
export interface ReviewRecord {
  /** Everything owed now: this round's findings and the earlier ones still unfixed. */
  readonly open: RecordEntry[];
  /** What this round verified landed, or closed on a maintainer's decline. */
  readonly resolved: RecordEntry[];
  /** This round's findings in code an earlier review had already read. */
  readonly missed: RecordEntry[];
  /**
   * The number the body states, which is **what is unresolved**: `open` plus
   * `missed`.
   *
   * Exactly `countFixBeforeMerge(output, moved) + stillOpen.length` — the
   * count `deriveVerdict` was given, entry for entry, because both are taken
   * from one set: this list is built from the findings that were *placed*, and
   * the count subtracts exactly the ones that were not. A test asserts it over
   * every shape of review, including the two an unlabelled finding used to
   * break it in and the one #127 added.
   */
  readonly findings: number;
}

/**
 * One line each, for the same reason a follow-up title is collapsed: a finding
 * the model wrapped cannot be allowed to break the list it sits in.
 */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * A finding this review produced, as an entry.
 *
 * The title rather than the claim, which is what `title` is for — by
 * `findingTitle`, the same derivation the thread's marker carries forward, so a
 * later round lists this finding under the words this one did.
 */
const placedEntry = (placed: PlacedFinding): RecordEntry => {
  // No id and no evidence: every finding this review raises now has a thread
  // (#127, decision 1), and the thread carries both.
  return {
    title: oneLine(findingTitle(placed.finding)),
    severity: placed.finding.severity,
    anchor: `${placed.finding.path}:${placed.finding.line}`,
    isNew: true,
    ...(placed.finding.maintainerOnly === true ? { maintainerOnly: true as const } : {}),
  };
};

/**
 * A finding an earlier review raised, as an entry: its thread's own title
 * (#134) and anchor. No id: its thread is its record.
 */
const carriedEntry = (finding: CarriedFinding): RecordEntry => ({
  title: oneLine(finding.title),
  anchor: finding.anchor,
  ...(finding.severity === undefined ? {} : { severity: finding.severity }),
  ...(finding.url === undefined ? {} : { url: finding.url }),
  isNew: false,
  ...(finding.maintainerOnly === true ? { maintainerOnly: true as const } : {}),
  ...(finding.updated === undefined ? {} : { updated: true as const }),
});

/** A carried finding this review closed, as an entry: no flag, since nothing about it is open. */
const closedEntry = (finding: CarriedFinding): RecordEntry => {
  const { maintainerOnly: _flag, updated: _updated, ...entry } = carriedEntry(finding);
  return entry;
};

/**
 * Worst first, stable within a rating. A plain sort, because `Array#sort` has
 * been stable since ES2019 and the order the review produced its findings in is
 * the tie-break worth keeping.
 */
const worstFirst = (entries: readonly RecordEntry[]): RecordEntry[] =>
  [...entries].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));

/**
 * The record, from the review and what it verified.
 *
 * Handed `placed` rather than `output.findings` so every entry can carry the id
 * and the placement the workflow decided, and handed the whole `output` so the
 * set it records cannot be a different set from the one `deriveVerdict`
 * counted, which is the disagreement #105 closed.
 */
export const reviewRecord = (parts: {
  readonly output: ReviewOutput;
  readonly placed: readonly PlacedFinding[];
  readonly stillOpen: readonly CarriedFinding[];
  readonly resolved: readonly CarriedFinding[];
}): ReviewRecord => {
  // **Every placed finding, whatever its body opens with.** The label is
  // presentation and is read only for which group an entry lands in (below): a
  // record that filtered on it recorded a different set from the one the
  // verdict counted, and the two disagreed in the unsafe direction — an
  // unlabelled finding in an untouched file was posted *nowhere*, since the
  // body was its only surface, while the runner logged it as "in the body" and
  // `docs/ADOPTING.md` told an adopter to trust that counter; an unlabelled
  // one on a diff line got a thread and an id, reached no group and no count
  // in the round that raised it, and then counted through `stillOpen` in every
  // round after — blocking a merge it had not blocked when it was found.
  //
  // *Placed* rather than produced is the one filter here, and it is the same
  // set the count reads: a finding with no anchor in the diff is not in
  // `parts.placed`, is subtracted from the count, and is in `followUps`
  // instead (#127, decision 3).
  const missed = parts.placed.filter((placed) => isPreviouslyMissed(placed.finding));
  const fresh = parts.placed.filter((placed) => !isPreviouslyMissed(placed.finding));

  const open = worstFirst([
    ...fresh.map(placedEntry),
    ...parts.stillOpen.map(carriedEntry),
  ]);
  const missedEntries = worstFirst(missed.map(placedEntry));

  return {
    open,
    resolved: worstFirst(parts.resolved.map(closedEntry)),
    missed: missedEntries,
    findings: open.length + missedEntries.length,
  };
};

/**
 * The repository's fix threshold where `AGENT_FIX_MIN_SEVERITY` is unset
 * (#616): a review whose open findings are all `low` approves.
 */
export const DEFAULT_FIX_MIN_SEVERITY: Severity = "medium";

/**
 * Review's own time where `AGENT_REVIEW_TIMEOUT_MINUTES` is unset or not a
 * positive integer: the figure `review.yml`'s `time-limit` job uses, which
 * `review:gate` names when it refuses the variable.
 */
export const DEFAULT_REVIEW_MINUTES = 5;

/**
 * Review's own time, in minutes, from the variable as the job carries it: the
 * service's time limit reads it, and the review runner's skeptic pass (#863).
 */
export const reviewMinutes = (variable: string): number =>
  /^[1-9][0-9]*$/.test(variable) ? Number(variable) : DEFAULT_REVIEW_MINUTES;

/**
 * Where a review's open findings go, decided **once per review** by the
 * repository's threshold (#616): after verification, before the record is
 * written, and handed over so publish writes what was decided (ADR 0007).
 *
 * - `mixed`: some open finding meets the threshold. Exactly the review this
 *   loop always posted: every finding a thread, lows included, and the
 *   carried ones still open.
 * - `all below`: at least one is open and none meets it. No finding of this
 *   review is a thread, and every carried one still open is resolved
 *   (`transitioned`): each becomes a **minor finding**, an entry in the
 *   follow-ups payload, so nothing is open and the checks decide the verdict.
 * - `none`: nothing is open.
 */
export interface ThresholdPlacement {
  readonly kind: "mixed" | "all below" | "none";
  /** The findings to open a thread for: every placed one, or none where all are below. */
  readonly placed: readonly PlacedFinding[];
  /** The carried findings still open and counted: every one, or none where all are below. */
  readonly stillOpen: readonly CarriedFinding[];
  /**
   * The minor entries this review records: the carried findings it resolved
   * first, with their own ids, then its own findings, in the reviewer's
   * order, each with a fresh id. Empty unless all are below.
   */
  readonly minor: readonly FollowUp[];
  /** The carried findings whose threads publish resolves as `MINOR`. */
  readonly transitioned: readonly CarriedFinding[];
  /** How many of `minor` are this review's own, which the count subtracts (`VerdictInputs.minorFindings`). */
  readonly minorOwn: number;
}

/**
 * The **open set** is this review's findings that would be posted (the
 * moved ones, #127, are not in `placed`) and the carried threads it verified
 * still open. A finding meets the threshold where `meetsThreshold` says so of
 * its severity, or where it is marked to meet every threshold (an unrated
 * finding, or an unmet criterion: `Finding.alwaysMeets`); a carried one with
 * no severity on its marker meets it too. So a missing rating can only make
 * a review mixed.
 *
 * Severity decides this and nothing finer: the order of the record and of
 * the minor entries is the one it would be without it, and no finding is
 * dropped, since each is in the record as a thread or as a minor entry. With
 * the threshold at `low` every finding meets it, so the review is never all
 * below and is byte for byte what it was before.
 */
export const placeByThreshold = (parts: {
  readonly placed: readonly PlacedFinding[];
  readonly stillOpen: readonly CarriedFinding[];
  readonly threshold: Severity;
  /** The id each of this review's own minor entries is given. A parameter so a test can name them. */
  readonly nextId?: () => string;
}): ThresholdPlacement => {
  const { placed, stillOpen, threshold, nextId = newFollowUpId } = parts;
  const kept = { placed, stillOpen, minor: [], transitioned: [], minorOwn: 0 };
  if (placed.length + stillOpen.length === 0) return { kind: "none", ...kept };
  const meets =
    placed.some((p) => p.finding.alwaysMeets === true || meetsThreshold(p.finding.severity, threshold)) ||
    stillOpen.some((c) => meetsThreshold(c.severity, threshold));
  if (meets) return { kind: "mixed", ...kept };
  return {
    kind: "all below",
    placed: [],
    stillOpen: [],
    minor: [...stillOpen.map(carriedMinor), ...placed.map((p) => ownMinor(p.finding, nextId()))],
    transitioned: stillOpen,
    minorOwn: placed.length,
  };
};

/** One of this review's findings as the minor entry it becomes: the finding whole, its suggested change with it (#917), its label taken off. */
const ownMinor = (finding: Finding, id: string): FollowUp => ({
  title: oneLine(findingTitle(finding)),
  location: `${finding.path}:${finding.line}`,
  body: withSuggestedChange(withoutOpeningLabel(finding.body).trim(), finding),
  severity: finding.severity,
  id,
  kind: "minor",
});

/**
 * A carried finding as the minor entry it becomes, with its own id, so a
 * later review rules on it by the id its thread carried. Its text is the
 * thread's, or the one-line claim where the thread's could not be read.
 */
export const carriedMinor = (finding: CarriedFinding): FollowUp => ({
  title: oneLine(finding.title),
  location: finding.anchor,
  body: finding.body ?? finding.text,
  // Always rated here: an unrated carried finding meets every threshold.
  severity: finding.severity ?? DEFAULT_SEVERITY,
  id: finding.id,
  kind: "minor",
});

/**
 * One entry, as the body writes it: the badge, the claim, where it is, and
 * whether it is new. No id: every entry's thread is its record (#224).
 *
 * The badge is the image chip of #135 — self-hosted and tag-pinned, which is
 * what decision 9 ruled out a *hotlink* of: see `severityBadge`.
 */
const entryLine = (entry: RecordEntry): string =>
  [
    "-",
    entry.severity === undefined ? undefined : severityBadge(entry.severity),
    // Linked where there is a thread to link to, which is a carried entry and
    // not a fresh one — see `RecordEntry.url`. The link wraps the title rather
    // than sitting beside it as "(thread)", so the line a reader scans is the
    // claim and the way to reach it is the claim.
    entry.url === undefined ? entry.title : `[${entry.title}](${entry.url})`,
    entry.anchor === undefined ? undefined : `· \`${entry.anchor}\``,
    entry.isNew ? "*new*" : undefined,
    entry.updated === true ? "*updated*" : undefined,
    entry.maintainerOnly === true ? "*needs you*" : undefined,
  ]
    .filter((part) => part !== undefined && part !== "")
    .join(" ");

/**
 * The subtitle under *Previously missed*, in Copilot code review's own words
 * for the same group.
 *
 * The group name alone does not say what was missed or by whom, and the
 * sentence that would say it in the prose is the prose this body spent #113
 * getting out of the way of the record. Copilot puts one line directly under
 * the summary; borrowing the wording is the point, the way the body's order is
 * borrowed — a maintainer who has read one of those overviews already knows
 * what the group means.
 */
export const PREVIOUSLY_MISSED_SUBTITLE = "In code that hasn't changed since last review";

/**
 * How one of the resolved groups opens: its title, whether it starts
 * expanded, and the line under its summary where it has one (#257).
 */
export interface GroupHead {
  readonly title: string;
  readonly open: boolean;
  readonly subtitle?: string;
}

/** *Resolved since last review*: the closures publish made. */
export const RESOLVED_GROUP: GroupHead = { title: "Resolved since last review", open: false };

/**
 * The group a closure the posting job could not make lands in (#257): this
 * review closed the finding, and GitHub refused to resolve its thread or take
 * the reply before it. The thread is still open, so the record says so rather
 * than listing it under *Resolved*, and the next review retries it.
 *
 * Expanded, as *Open* is: an open thread is something a reader may have to act
 * on. Only `review:publish` can tell which closures held, since it makes them,
 * so the runner hands every one over as resolved and publish moves the ones
 * that did not hold here.
 */
export const UNCLOSED_GROUP: GroupHead = {
  title: "Still open",
  open: true,
  subtitle:
    "This review closed these, but their threads could not be resolved, so they stay open until the next review retries",
};

/**
 * One group, or `undefined` where it is empty — so the body drops the heading
 * rather than leaving a disclosure widget over nothing, which is how a channel
 * teaches people to stop opening it.
 *
 * `open` is the attribute rather than the group name: *Open* and *Previously
 * missed* are the findings the verdict has just told a reader to act on, so
 * they render expanded and a click is not put between the line and the work.
 * *Resolved since last review* is the record's memory rather than its to-do
 * list and starts folded. Both are `<details>` either way, which is what
 * decision 8 asks for — collapsible, not collapsed.
 *
 * `subtitle` is one line under the summary, and the blank line before it is
 * load-bearing: GitHub renders no Markdown in a `<details>` until the content
 * is separated from `</summary>`.
 */
const renderGroup = (
  title: string,
  entries: readonly RecordEntry[],
  expanded: boolean,
  subtitle?: string,
): string | undefined => {
  if (entries.length === 0) return undefined;

  return [
    `<details${expanded ? " open" : ""}>`,
    `<summary><b>${title}</b> (${entries.length})</summary>`,
    ...(subtitle === undefined ? [] : ["", `_${subtitle}_`]),
    "",
    ...entries.map(entryLine),
    "",
    "</details>",
  ].join("\n");
};

/** Because "1 findings are open" is the sentence a reader stops trusting. */
const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/**
 * The count line: how many are unresolved, and how they are rated.
 *
 * The number is `open` plus `missed` — what this pull request still owes — and
 * the follow-ups are **not** in it, at any rating: they are what this pull
 * request is not going to fix, and a count that mixed them would be a number a
 * reader has to subtract before acting on.
 *
 * The breakdown lists only the ratings that occur, worst first, and is dropped
 * entirely where nothing carries one (a finding a release before ratings
 * raised has none), and `— 0 High, 0 Medium` is noise standing in for a fact.
 */
const findingsLine = (record: ReviewRecord): string => {
  const entries = [...record.open, ...record.missed];
  const counted = SEVERITIES.map((severity) => ({
    severity,
    count: entries.filter((entry) => entry.severity === severity).length,
  })).filter(({ count }) => count > 0);

  const breakdown = counted
    .map(({ severity, count }) => `${count} ${severityBadge(severity)}`)
    .join(", ");

  return `**Findings:** ${record.findings}${breakdown === "" ? "" : ` (${breakdown})`}`;
};

/**
 * What the body says about the findings the workflow moved out of the record
 * (#127, decision 3), or `undefined` where it moved none.
 *
 * Said in the body rather than only in the run log, because this is the one
 * thing about the record a reader cannot otherwise see: the finding is not in
 * *Open*, it is not in the count, and the entry that does appear — down in
 * *Follow-ups*, folded — does not look like something a review meant to block
 * the merge with. A record that quietly demoted a blocker would be the same
 * silence #110 removed, one door along.
 *
 * Directly under the count, because it is what the count does not say.
 *
 * It states where the finding could not go, and **not** why: "nothing this
 * change causes it" is the demotion's inference, and it is false for a path
 * error (`pathErrors`), whose `needsYou` warning sits two lines above this
 * one. A line that asserted it would contradict that warning for the one case
 * the warning exists for.
 */
const movedSentence = (moved: number): string | undefined =>
  moved === 0
    ? undefined
    : `_${moved} ${plural(moved, "finding was", "findings were")} moved to follow-ups: ${plural(moved, "it points", "they point")} at no file this pull request changes, so there was nowhere in the diff to comment on ${plural(moved, "it", "them")}._`;

/**
 * What the body says under the verdict's line where the pull request carries
 * minor findings (#616), or `undefined` where it carries none, so a review
 * with none reads as it always did.
 *
 * On an approval it is the half the fixed line cannot say: that nothing
 * blocks the merge, and how many minor findings will be filed. Then the ways
 * on: `agent:fix` to have them fixed now, or the threshold at `low` to have
 * automatic rounds fix every finding. On *changes recommended* the minor
 * findings are an earlier review's, and the round that verdict starts is
 * handed them.
 */
const minorSentence = (verdict: Verdict, count: number): string | undefined => {
  if (count === 0) return undefined;
  const findings = `${count} minor ${plural(count, "finding", "findings")}`;
  const waysOn = `To fix ${plural(count, "it", "them")} now, add the \`agent:fix\` label; to have automatic fix rounds fix every finding, set the repository variable \`AGENT_FIX_MIN_SEVERITY\` to \`low\`.`;
  if (verdict === "approval recommended") {
    return `_Nothing here blocks the merge: the ${findings} below ${plural(count, "is", "are")} filed as one follow-up when this pull request merges. ${waysOn}_`;
  }
  if (verdict === "changes recommended") {
    return `_The ${findings} below ${plural(count, "is", "are")} filed as one follow-up when this pull request merges, unless a fix round fixes ${plural(count, "it", "them")} first._`;
  }
  return `_The ${findings} below ${plural(count, "is", "are")} under the repository's fix threshold, so ${plural(count, "it is", "they are")} recorded rather than threaded, and filed as one follow-up when this pull request merges. ${waysOn}_`;
};

/**
 * A minor finding's location as the body shows it (#616): a link to the line
 * at the reviewed commit where publish could name the commit, and code
 * otherwise.
 *
 * Every shape a location takes: `path:line` and `path:start-end` (a carried
 * thread's anchor over a range, `locationOf` in `shared/pr-feedback.ts`) link
 * to the line or the range; `path:?` (a thread whose line GitHub no longer
 * reports) and a bare `path` (a file-level thread) link to the file; and
 * `unknown`, a thread with no path, links to nothing.
 */
const locationLink = (location: string, blobBase: string | undefined): string => {
  const shown = `\`${oneLine(location)}\``;
  if (blobBase === undefined) return shown;
  const match = /^(.+?):(?:(\d+)(?:-(\d+))?|\?)$/.exec(oneLine(location));
  const file = match === null ? oneLine(location) : match[1];
  if (file === undefined || file === "" || file === "unknown" || /\s/.test(file)) return shown;
  const start = match?.[2];
  const end = match?.[3];
  const fragment = start === undefined ? "" : end === undefined ? `#L${start}` : `#L${start}-L${end}`;
  return `[${shown}](${blobBase}/${file.split("/").map(encodeURIComponent).join("/")}${fragment})`;
};

/**
 * The mark beside a carried entry a review narrowed (#932), as *updated* marks
 * a threaded finding that changed: the text shown is what still holds, and the
 * mark says a commit fixed the rest.
 */
const narrowedMark = (followUp: FollowUp): string => (followUp.narrowed === true ? " *narrowed*" : "");

/**
 * The *Minor findings* group (#616): the findings in this pull request's own
 * code that the review recorded rather than threaded, because every finding
 * open on the pull request was below the repository's
 * `AGENT_FIX_MIN_SEVERITY`. Directly after *Open*, since these are about
 * this pull request rather than out of its scope, and collapsed, since none
 * of them blocks the merge. Each with its badge, its location as a link and
 * its title; their bodies are in the payload. Not counted on the
 * `**Findings:**` line, which counts what blocks.
 */
export const renderMinorFindingsGroup = (
  minor: readonly FollowUp[],
  shorten = false,
  blobBase?: string,
): string | undefined => {
  if (minor.length === 0) return undefined;
  const title = (value: string): string => (shorten ? shortened(oneLine(value), SHED_TITLE_LENGTH) : oneLine(value));
  return [
    "<details>",
    `<summary><b>Minor findings</b> (${minor.length}) · in this pull request's code, below the fix threshold; filed together as one issue on merge, remove <code>${FOLLOW_UPS_LABEL}</code> to skip</summary>`,
    "",
    ...minor.map((f) => `- ${severityBadge(f.severity)} ${locationLink(f.location, blobBase)} ${title(f.title)}${narrowedMark(f)}`),
    "",
    "</details>",
  ].join("\n");
};

/**
 * A label name the body mentions, rendered as code.
 *
 * One renderer rather than a second copy of each sentence, because the same
 * words go to two surfaces that accept different text: a commit status
 * description renders no Markdown at all, so backticks show up in it literally
 * — `VERDICTS` therefore holds the plain wording, and this is what the body
 * does to it on the way out. Every other place the loop names a label already
 * writes it as code, and the review body was the one that did not.
 *
 * A label already in backticks is left alone, so this is safe to run over a
 * line that was written with them.
 */
const BARE_LABEL = /(^|[^`])(agent:[a-z][a-z-]*)(?![`a-z-])/g;

export const labelsAsCode = (line: string): string => line.replace(BARE_LABEL, "$1`$2`");

/**
 * The one sentence under the heading: what is unresolved, in numbers.
 *
 * It is what the heading cannot say. *Changes recommended* is the same three
 * words over one finding and over nine, and over a round that found nothing new
 * and left three of the last round's unfixed — which is the case a reader most
 * needs told apart, because nothing they can see distinguishes it from a fresh
 * review that went badly.
 */
const unresolvedSentence = (record: ReviewRecord): string => {
  if (record.findings === 0) {
    return record.resolved.length === 0
      ? "Nothing is open on this pull request."
      : `Nothing is open on this pull request; ${record.resolved.length} ${plural(record.resolved.length, "finding an earlier review raised was", "findings an earlier review raised were")} closed this round.`;
  }

  const carried = record.open.filter((entry) => !entry.isNew).length;
  const clauses = [
    carried === 0 ? undefined : `${carried} carried from an earlier review`,
    record.missed.length === 0
      ? undefined
      : `${record.missed.length} in code an earlier review had already read`,
  ].filter((clause) => clause !== undefined);

  const head = `${record.findings} ${plural(record.findings, "finding is", "findings are")} open`;
  return clauses.length === 0 ? `${head}.` : `${head}, ${clauses.join(", ")}.`;
};

/**
 * How this was checked: the collapsed section that, with the summary block in
 * the pull request's body (#218), replaced one 250-word paragraph.
 *
 * Rendered from fields the schema caps rather than from prose the brief asked
 * to be short, which is the whole of the change: the cap is the part a review
 * cannot talk its way past.
 *
 * On a PRD PR it also names each carried follow-up the review ruled resolved
 * (#495), with the reason: it leaves the record here, and this is the one place
 * that says so.
 */
const renderHowChecked = (
  howChecked: string | undefined,
  withheld?: "unnumbered",
  resolvedFollowUps: readonly ResolvedFollowUp[] = [],
): string | undefined => {
  const resolvedList = (entries: readonly ResolvedFollowUp[], one: string, many: string): string | undefined =>
    entries.length === 0
      ? undefined
      : [
          `_${entries.length === 1 ? one : `${entries.length} ${many}`} ${entries.length === 1 ? "is" : "are"} resolved at this head, so ${entries.length === 1 ? "it is" : "they are"} no longer carried and will not be filed:_`,
          "",
          ...entries.map((entry) => `- **${oneLine(entry.title)}** · \`${oneLine(entry.location)}\`: ${oneLine(entry.reason)}`),
        ].join("\n");
  const lines = [
    howChecked,
    withheld === undefined ? undefined : WITHHELD_SENTENCE[withheld],
    resolvedList(
      resolvedFollowUps.filter((entry) => entry.kind !== "minor"),
      "One follow-up an earlier round recorded",
      "follow-ups an earlier round recorded",
    ),
    // A minor finding a later commit fixed (#616), on any pull request.
    resolvedList(
      resolvedFollowUps.filter((entry) => entry.kind === "minor"),
      "One minor finding an earlier review recorded",
      "minor findings an earlier review recorded",
    ),
  ].filter((line) => line !== undefined);
  return lines.length === 0
    ? undefined
    : ["<details>", "<summary><b>How this was checked</b></summary>", "", lines.join("\n\n"), "", "</details>"].join("\n");
};

/**
 * Why no automatic fix round started where one would have (#442). In the
 * body because the verdict's line is the same either way (#297), so this is
 * where a maintainer learns that the round is theirs to start.
 */
const WITHHELD_SENTENCE: Readonly<Record<"unnumbered", string>> = {
  unnumbered:
    "_No automatic fix round was started: this pull request's earlier rounds could not be read, so this review carries no round number, and the fix-round budget could not have counted a round it started. To have the agent make the changes, add the `agent:fix` label._",
};

/**
 * GitHub's ceiling on a review body. Over it, `addPullRequestReview` answers
 * with a 422 and posts nothing — the inline threads included, since they go out
 * in the same call (#140).
 */
export const REVIEW_BODY_LIMIT = 65_536;

/**
 * What `renderReviewBody` holds a body to: the ceiling less a margin for what is
 * added after it measures — the GraphQL request escaping nothing GitHub counts,
 * but a margin costing a kilobyte of a sixty-four kilobyte record is cheaper
 * than finding out which of the two was wrong.
 */
export const REVIEW_BODY_BUDGET = REVIEW_BODY_LIMIT - 1_024;

/**
 * A body's size as it is held to `REVIEW_BODY_BUDGET`: **UTF-8 bytes**.
 *
 * GitHub's message says *characters* and documents nothing more, and the
 * reports of it disagree about multibyte text. So this counts the unit that is
 * never smaller than any of the candidates — bytes are at least code points and
 * at least UTF-16 units — which makes the wrong guess an entry shortened that
 * would have fitted rather than a review lost to a 422.
 */
export const reviewBodySize = (body: string): number => Buffer.byteLength(body, "utf8");

/**
 * How long a record entry's title may run once the body has to shed. Long
 * enough to say what the finding is; the rest is on its thread.
 */
const SHED_TITLE_LENGTH = 160;

/** By code point, so a cut never lands inside a surrogate pair. */
const shortened = (text: string, max: number): string => {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join("").trimEnd()}…`;
};

/**
 * What `renderReviewBody` gave up to fit, in the order it gives it up. Each
 * later step keeps every earlier one.
 */
interface Shed {
  /** The record's entries were cut to `SHED_TITLE_LENGTH`. */
  readonly titles: boolean;
  /** The *Follow-ups* group lists no titles, only how many there are. */
  readonly followUpTitles: boolean;
  /** How many entries were cut off the payload's tail, out-of-scope half only. */
  readonly cutFollowUps: number;
}

const NOTHING_SHED: Shed = { titles: false, followUpTitles: false, cutFollowUps: 0 };

/**
 * The visible sentence saying what was cut, or `undefined` where nothing was —
 * so a body that fits is the body it always was.
 */
const shedSentence = (shed: Shed): string | undefined => {
  const clauses = [
    shed.titles ? "the evidence quoted in the entries below was shortened" : undefined,
    shed.followUpTitles ? "the follow-up titles were left out" : undefined,
    shed.cutFollowUps === 0
      ? undefined
      : `${shed.cutFollowUps} out-of-scope ${plural(shed.cutFollowUps, "follow-up was", "follow-ups were")} cut from the end of the list filed on merge`,
  ].filter((clause) => clause !== undefined);

  return clauses.length === 0
    ? undefined
    : `_To fit GitHub's ${REVIEW_BODY_LIMIT.toLocaleString("en-US")}-character limit on a review body, ${clauses.join("; ")}._`;
};

/**
 * The body as it is posted: the findings record decision 8 describes, in one
 * fixed order. `renderBody` below writes that order down, and is the copy to
 * trust where this one lags it.
 *
 * Top to bottom: the round header (#298) where there is one, the heading that
 * says which comment this is, the assessment, the review's own sentence naming
 * what is unresolved, the step in italics, the count and — on the rounds that
 * have one — the line saying a finding was moved to the follow-ups, then
 * *Open*, *Minor findings* (#616), *Previously missed*, *Still open* (#257),
 * *Resolved since last review*, *Acceptance criteria* (#214), *Since the brief*
 * (#541), *Not checked here* (#543), *Follow-ups*, the fix notes not filed and
 * *How this was checked*, then a rule and the run that produced it. What the change *is* is not here: it is the summary block
 * in the pull request's body (#218), so it is said in one place. The order is Copilot code review's
 * own overview, which is the point — a maintainer who has read one of those
 * already knows where to look.
 *
 * Three rules about the groups are worth stating because breaking one of them
 * is invisible. **A group with nothing in it is omitted**, so a disclosure
 * widget never opens on nothing. The one exception is *Not checked here*, on
 * every body: with nothing to list it is one italic line saying the run skipped
 * none, ran none, or did not say, so its content and never its absence says
 * what went unchecked; it is a widget only where it lists something. **What is
 * owed is expanded and what is done is folded**: *Open* and *Previously missed*
 * are what the verdict has just told a reader to act on — and *Previously
 * missed* counts toward that verdict, which is why it is not collapsed the way
 * Copilot collapses its equivalent — and *Since the brief* and *Not checked
 * here* are what to read before merging, while
 * *Resolved*, *Follow-ups* and *How this was checked* start closed. And **the
 * only horizontal rule in the body is the one above the run link**: a divider
 * between groups reads as a section break in a list that is one record.
 *
 * Two parts sit between the step and the count and are in none of that, because
 * they qualify the assessment rather than the record: `needsYou` is why another
 * pass will not settle it, and it reached the derivation and nobody else until
 * #105; the round note is how the round was established, and is a fact about
 * the run rather than about the change. Both belong above the count, where a
 * reader meets them before deciding what the count means.
 *
 * Written by `review:publish` (ADR 0007), from what the runner handed over and
 * the threads publish managed to resolve, which is why it is the last thing
 * publish composes before the post.
 */
export const renderReviewBody = (parts: ReviewBodyParts): string => renderReviewPost(parts).body;

/**
 * The body, and the follow-ups it records once it fits: the list the shedding
 * left, which is what `agent:follow-ups` is added for, and only where it is
 * not empty.
 */
export interface ReviewPost {
  readonly body: string;
  readonly followUps: readonly FollowUp[];
}

/** A resolved entry, with the thread the review closed for it. */
export interface ClosingEntry extends RecordEntry {
  readonly threadId: string;
}

/**
 * What the review runner hands `review:publish` for the body (ADR 0007):
 * every choice, and the agent's text raw, with nothing rendered. The record's
 * groups as the runner sorted them, the verdict as its key and, on *needs a
 * closer look*, its cause, and the follow-ups with the numbers their payload
 * carries. The runner adds the header's, the round note's and the red tests'
 * data beside these, which publish formats into `ReviewBodyParts`.
 */
export interface ReviewBodyHandOver {
  readonly verdict: Verdict;
  readonly cause?: CloserLookCause | undefined;
  /** The review's sentence naming what is unresolved, where it wrote one. */
  readonly assessment?: string | undefined;
  readonly needsYou?: string | undefined;
  readonly howChecked?: string | undefined;
  /** Why the review started no automatic fix round where it would have (#442), from the verdict's row; said under *How this was checked*. */
  readonly fixRoundWithheld?: "unnumbered" | undefined;
  /**
   * Set where every open finding is maintainer-only (#974), from the verdict's
   * row: the guidance line asks for the step and `agent:review`.
   */
  readonly maintainerOnly?: true | undefined;
  /**
   * The ids of the open findings this review flagged maintainer-only (#974),
   * which publish records in the body's marker for the next fix run and the
   * next review to read. Absent where there are none.
   */
  readonly maintainerOnlyIds?: readonly string[] | undefined;
  /**
   * The earlier findings this review ruled `open` and said changed (#974): the
   * thread each lives in, and the review's line on what changed, which publish
   * posts there as a reply. Absent where there are none.
   */
  readonly updates?: readonly { readonly threadId: string; readonly note: string }[] | undefined;
  readonly open: readonly RecordEntry[];
  readonly missed: readonly RecordEntry[];
  /** Worst first, in the record's order, each with the thread it closes where it has one. */
  readonly resolved: readonly ClosingEntry[];
  /**
   * How many of this review's findings were moved to `followUps` for having no
   * anchor in the diff, the same number `deriveVerdict` subtracted, and the
   * length of the list's exempt prefix.
   */
  readonly movedToFollowUps: number;
  /**
   * This review's whole follow-up list, from `recordFollowUps`: the moved
   * findings first, then the out-of-scope ones the cap kept. And what the cap
   * cost, which is a number about the second half alone.
   *
   * **The moved ones lead it**, and that is a fact this relies on rather than
   * one it checks: `movedToFollowUps` above is written into the payload as the
   * length of the exempt prefix, so a list that appended them instead would
   * exempt the wrong entries at the filing end. One function builds the list and
   * the count together for that reason.
   *
   * The **payload** goes out with every review, empty list included: the filing
   * half reads it on merge, and a round that recorded nothing has to be able to
   * say so.
   */
  readonly followUps: readonly FollowUp[];
  /**
   * The minor findings on the pull request (#616), from `recordFollowUps`:
   * listed under *Minor findings*, and written into the payload ahead of
   * `followUps`, inside its exempt prefix, so neither the cap nor the body's
   * shedding reaches one. Absent where there are none.
   */
  readonly minorFindings?: readonly FollowUp[] | undefined;
  readonly droppedFollowUps: number;
  /** The cap `recordFollowUps` held the list to, written into the payload for the filing end to re-apply (#247). */
  readonly followUpsCap: number;
  /**
   * Whether earlier rounds' entries lead the capped list (#247): the cap then
   * drops the newest rather than the least serious, and the body says so.
   */
  readonly followUpsCarried: boolean;
  /**
   * The carried follow-ups this review ruled resolved, each with its reason
   * (#495), from `recordFollowUps`: said under *How this was checked*. Absent
   * where it dropped none, which is every regular pull request's review.
   */
  readonly resolvedFollowUps?: readonly ResolvedFollowUp[] | undefined;
  /**
   * Every carried follow-up ruled resolved on this pull request so far, by id
   * (#495), for the payload. Absent where there are none.
   */
  readonly resolvedFollowUpIds?: readonly string[] | undefined;
  /**
   * The fix run's out-of-scope notes this review chose not to file, each with
   * its reason (#213), from `applyNoteRulings`. The promoted ones are in
   * `followUps` above and are not repeated here.
   */
  readonly droppedNotes: readonly DroppedNote[];
  /**
   * What the skeptic pass did (#863): the findings it disproved, or that it
   * did not run. Absent where the setting is off, there was no candidate, or
   * it ran and disproved nothing, so the body says nothing.
   */
  readonly skeptic?: SkepticRecord | undefined;
  /** The linked issue's acceptance criteria and what this review said about each (#214), from `applyCriteriaRulings`. */
  readonly criteria: readonly CriterionResult[];
  /**
   * Whether this review was handed criteria, and why not where it was not
   * (#435), from `criteriaCase`: the body says so in a line where the group
   * would be. Absent on a PRD PR's final review, which skips criteria on
   * purpose and says nothing.
   */
  readonly criteriaCase?: CriteriaCase | undefined;
  /**
   * What merged since the brief was read, and the review's ruling on it
   * (#541), from `checkSinceBrief`. Absent where the review was handed no
   * criteria, which is where the check does not run and the body says nothing.
   */
  readonly sinceBrief?: SinceBrief | undefined;
  /**
   * What the review's own test run left unrun (#543), at most
   * `MAX_NOT_CHECKED` entries and how many more there were. Absent where the
   * review did not say, and the body says so.
   */
  readonly notChecked?: (NotChecked & { readonly more: number }) | undefined;
}

/** One commit the since-the-brief check lists (#541). */
export interface SinceCommit {
  readonly sha: string;
  readonly subject: string;
}

/** The commits of one group, newest first, at most `MAX_SINCE_COMMITS`, and how many more there were. */
export interface SinceCommits {
  readonly commits: readonly SinceCommit[];
  readonly more: number;
}

/** The most commits the since-the-brief check lists in all, so a brief read long ago cannot crowd the body. */
export const MAX_SINCE_COMMITS = 20;

/**
 * Why the since-the-brief check could not run (#541): the brief has no *Where
 * things are* section, or no read-at commit in it; the commit it names does
 * not resolve, or is not an ancestor of the base; no file it names exists
 * at that commit; or git failed reading it, which costs the check and never
 * the review.
 */
export type SinceBriefSkip = "no section" | "no read-at commit" | "unresolved" | "not an ancestor" | "no file found" | "unreadable";

/**
 * The since-the-brief check (#541): the commits that touched the files a
 * brief's *Where things are* names since the commit it says it was read at,
 * on the base branch, and on a PRD PR's slice round on the PRD branch before
 * this slice. Never the commits under review. Read by the workflow, before
 * the agent starts; the review only rules on it, in `ruling`.
 *
 * `commit` is the read-at word as the brief writes it. `notFound` are the
 * backticked words with a `/` that name no path at it, and `gone` the files
 * that existed there and do not at the base.
 */
export type SinceBrief =
  | {
      readonly kind: "not run";
      readonly reason: SinceBriefSkip;
      readonly commit?: string | undefined;
      readonly notFound?: readonly string[] | undefined;
    }
  | {
      readonly kind: "ran";
      readonly commit: string;
      readonly files: readonly string[];
      readonly gone: readonly string[];
      readonly notFound: readonly string[];
      readonly onBase: SinceCommits;
      /** On a slice round, the PRD branch's commits before this slice: earlier slices and catch-up merges. */
      readonly onBranch?: SinceCommits | undefined;
      /**
       * On a slice round, set where this slice starts on the PRD branch
       * could not be read, so its earlier commits are not listed and the body
       * says so rather than showing the base's alone.
       */
      readonly branchUnread?: true | undefined;
      readonly ruling?: string | undefined;
    };

/** Whether the check listed any commit, which is where the review is asked to rule. */
export const sinceBriefListed = (since: SinceBrief | undefined): boolean =>
  since?.kind === "ran" && since.onBase.commits.length + (since.onBranch?.commits.length ?? 0) > 0;

/**
 * The linked issue as the runner read it (#435): none, its text read, or its
 * text not read because of who opened it.
 */
export type LinkedIssue =
  | { readonly kind: "none" }
  | { readonly kind: "read"; readonly number: number }
  | { readonly kind: "untrusted"; readonly number: number };

/**
 * Which text of the linked issue some of a review's criteria came from, and
 * how many, in the order they were handed over (#929): its body, or a trusted
 * comment, each with its link where GitHub gave one. The body says so, so a
 * list that shrank to one comment's is visible.
 */
export interface CriteriaSource {
  readonly from: "body" | "comment";
  readonly count: number;
  readonly url?: string;
}

/**
 * Why a review was or was not handed criteria (#435): a choice, with the issue
 * it names where it names one, so the sentence is publish's to write.
 */
export type CriteriaCase =
  | { readonly kind: "criteria found"; readonly sources?: readonly CriteriaSource[] }
  | { readonly kind: "none in the issue"; readonly issue: number }
  | { readonly kind: "no linked issue" }
  | { readonly kind: "untrusted issue"; readonly issue: number };

/** The case the runner hands over, from the linked issue and how many criteria came out of it. */
export const criteriaCase = (issue: LinkedIssue, criteria: number, sources?: readonly CriteriaSource[]): CriteriaCase => {
  if (criteria > 0) return sources === undefined || sources.length === 0 ? { kind: "criteria found" } : { kind: "criteria found", sources };
  if (issue.kind === "none") return { kind: "no linked issue" };
  return issue.kind === "read" ? { kind: "none in the issue", issue: issue.number } : { kind: "untrusted issue", issue: issue.number };
};

/** What the runner decided, which `reviewBodyHandOver` turns into what it hands over. */
export interface ReviewDecisions {
  /** The row the derivation chose. */
  readonly verdict: VerdictRow;
  /** The review as the agent produced it, which is what the verdict was derived from. */
  readonly output: ReviewOutput;
  /**
   * The findings with their placements, from `placeFindings` — every one of
   * which has a thread (#127, decision 1), so each entry here is the one-line
   * version of something a maintainer can reply to.
   *
   * The ones that reached no placement are not in this list and are not in the
   * record: they are in `followUps`, and `movedToFollowUps` is what the body
   * says about them.
   *
   * Required rather than defaulted to empty: the wrong default is the one with
   * no symptom, a body with a finding missing from it and nothing saying so.
   */
  readonly placed: readonly PlacedFinding[];
  readonly movedToFollowUps: number;
  /**
   * The earlier reviews' findings this one checked and found still open, from
   * `verifyCarried`. Listed under *Open* beside this round's, each with the id
   * it has carried since it was raised (#111).
   *
   * Required for the reason `placed` is: one forgotten is a body whose record
   * is shorter than the count the verdict was derived from — the exact
   * disagreement #105 closed.
   */
  readonly stillOpen: readonly CarriedFinding[];
  /**
   * The ones it found settled, from the same call. This is the half with no
   * other trace at all: a thread closes and disappears from the next round's
   * feedback, so a body that omitted this would be a record with no memory of
   * the work that was done.
   */
  readonly resolved: readonly CarriedFinding[];
  readonly followUps: readonly FollowUp[];
  /** The minor findings on the pull request (#616), from `recordFollowUps`. Absent or empty where there are none. */
  readonly minorFindings?: readonly FollowUp[] | undefined;
  readonly droppedFollowUps: number;
  /** `MAX_FOLLOW_UPS` where absent, which is every regular pull request's. */
  readonly followUpsCap?: number | undefined;
  readonly followUpsCarried?: boolean | undefined;
  readonly resolvedFollowUps?: readonly ResolvedFollowUp[] | undefined;
  readonly resolvedFollowUpIds?: readonly string[] | undefined;
  readonly droppedNotes?: readonly DroppedNote[] | undefined;
  /** What the skeptic pass did (#863), from `skepticPass`. */
  readonly skeptic?: SkepticRecord | undefined;
  readonly criteria?: readonly CriterionResult[] | undefined;
  /**
   * The linked issue as the runner read it, which with `criteria` decides the
   * hand-over's `criteriaCase`. Absent on a PRD PR's final review, which is
   * handed no criteria on purpose.
   */
  readonly linkedIssue?: LinkedIssue | undefined;
  /** Which text the criteria came from (#929), from the context; handed over with the case that found them. */
  readonly criteriaSources?: readonly CriteriaSource[] | undefined;
  /** What the since-the-brief check found (#541), where it was asked; the ruling is `output.sinceBrief`. */
  readonly sinceBrief?: SinceBrief | undefined;
}

/**
 * The body's half of the hand-over, from what the runner decided: the record
 * grouped and sorted, each resolved entry with the thread whose closure it
 * stands on.
 *
 * Handed the whole `output` so the set it records cannot be a different set
 * from the one `deriveVerdict` counted, which is the disagreement #105 closed.
 */
export const reviewBodyHandOver = (decisions: ReviewDecisions): ReviewBodyHandOver => {
  const record = reviewRecord(decisions);
  // The resolved entries with their threads, in the record's order: the same
  // comparator over the same list, and `Array#sort` is stable.
  const resolved = decisions.resolved
    .map((finding) => ({ ...closedEntry(finding), threadId: finding.threadId }))
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  const { output } = decisions;
  // The maintainer-only findings left open (#974): this review's own by the
  // id the workflow gave them, and the earlier ones by theirs.
  const flagged = [
    ...decisions.placed.filter((p) => p.finding.maintainerOnly === true).map((p) => p.id),
    ...decisions.stillOpen.filter((f) => f.maintainerOnly === true).map((f) => f.id),
  ];
  const updates = decisions.stillOpen.flatMap((f) => (f.updated === undefined ? [] : [{ threadId: f.threadId, note: f.updated }]));
  return {
    verdict: decisions.verdict.verdict,
    ...(decisions.verdict.cause === undefined ? {} : { cause: decisions.verdict.cause }),
    ...(output.assessment === undefined ? {} : { assessment: output.assessment }),
    ...(output.needsYou === undefined ? {} : { needsYou: output.needsYou }),
    ...(output.howChecked === undefined ? {} : { howChecked: output.howChecked }),
    ...(decisions.verdict.withheld === undefined ? {} : { fixRoundWithheld: decisions.verdict.withheld }),
    ...(decisions.verdict.maintainerOnly === true ? { maintainerOnly: true as const } : {}),
    ...(flagged.length === 0 ? {} : { maintainerOnlyIds: flagged }),
    ...(updates.length === 0 ? {} : { updates }),
    open: record.open,
    missed: record.missed,
    resolved,
    movedToFollowUps: decisions.movedToFollowUps,
    followUps: decisions.followUps,
    // Only where there are any, so a review with none hands over what it
    // always did (#616).
    ...(decisions.minorFindings === undefined || decisions.minorFindings.length === 0
      ? {}
      : { minorFindings: decisions.minorFindings }),
    droppedFollowUps: decisions.droppedFollowUps,
    followUpsCap: decisions.followUpsCap ?? MAX_FOLLOW_UPS,
    followUpsCarried: decisions.followUpsCarried ?? false,
    // Only where there are any, so a regular pull request's hand-over, and
    // the payload written from it, is the one it always was.
    ...(decisions.resolvedFollowUps === undefined || decisions.resolvedFollowUps.length === 0
      ? {}
      : { resolvedFollowUps: decisions.resolvedFollowUps }),
    ...(decisions.resolvedFollowUpIds === undefined || decisions.resolvedFollowUpIds.length === 0
      ? {}
      : { resolvedFollowUpIds: decisions.resolvedFollowUpIds }),
    droppedNotes: decisions.droppedNotes ?? [],
    // Only where there is something to say, so a review with the pass off
    // hands over what it always did.
    ...(decisions.skeptic === undefined || (decisions.skeptic.kind === "ran" && decisions.skeptic.disproved.length === 0)
      ? {}
      : { skeptic: decisions.skeptic }),
    criteria: decisions.criteria ?? [],
    ...(decisions.linkedIssue === undefined
      ? {}
      : { criteriaCase: criteriaCase(decisions.linkedIssue, decisions.criteria?.length ?? 0, decisions.criteriaSources) }),
    // The ruling is kept only where there was anything to rule on.
    ...(decisions.sinceBrief === undefined
      ? {}
      : {
          sinceBrief:
            sinceBriefListed(decisions.sinceBrief) && output.sinceBrief !== undefined && decisions.sinceBrief.kind === "ran"
              ? { ...decisions.sinceBrief, ruling: output.sinceBrief }
              : decisions.sinceBrief,
        }),
    ...(output.notChecked === undefined
      ? {}
      : {
          notChecked: {
            ranTests: output.notChecked.ranTests,
            skipped: output.notChecked.skipped.slice(0, MAX_NOT_CHECKED),
            more: Math.max(0, output.notChecked.skipped.length - MAX_NOT_CHECKED),
          },
        }),
  };
};

/** A review body over `REVIEW_BODY_BUDGET` after shedding everything it can: what a caller cutting the agent's prose to fit reads as "over" (#391). */
export class ReviewBodyTooLarge extends Error {
  override name = "ReviewBodyTooLarge";
}

/** What `renderReviewBody` is handed: the hand-over, and what only publish knows. */
export interface ReviewBodyParts extends ReviewBodyHandOver {
  /**
   * The threads publish resolved, of those the resolved entries stand on
   * (#257). An entry whose thread is not here moves from *Resolved since last
   * review* to `UNCLOSED_GROUP`, in the same place in the body, so the record
   * never claims a closure that did not happen.
   */
  readonly closed: ReadonlySet<string>;
  /** The note a round that could not be established carries; see `review/review-round.ts`. */
  readonly roundNote?: string | undefined;
  /**
   * On a PRD PR's slice round, the red check's record of the slice's red tests
   * (#235), as `renderRedTestsBlock` writes it: invisible, and read back by the
   * final review, which lists each slice's.
   */
  readonly redTestsBlock?: string | undefined;
  /**
   * The run that produced this review. Optional — it is a link, and a review
   * that could not name its own run is still a review — so a caller outside
   * Actions renders a body without one rather than failing.
   */
  readonly runUrl?: string | undefined;
  /** The round's header (#298), from `roundHeader` in `shared/round-header.ts`: the body's first line. */
  readonly header?: string | undefined;
  /**
   * The reviewed commit's tree on GitHub, `…/blob/<sha>`, which a minor
   * finding's location links into (#616). Absent where publish could not name
   * it, and the location is shown as code.
   */
  readonly blobBase?: string | undefined;
  /** Where to say what was shed when the body had to be made to fit: the run log's copy. */
  readonly log?: ((line: string) => void) | undefined;
}

export const renderReviewPost = (parts: ReviewBodyParts): ReviewPost => {
  const findings = parts.open.length + parts.missed.length;
  const record: ReviewRecord = {
    open: [...parts.open],
    missed: [...parts.missed],
    resolved: [...parts.resolved],
    findings,
  };
  const unclosed = parts.resolved.filter((entry) => !parts.closed.has(entry.threadId));
  const closed = parts.resolved.filter((entry) => parts.closed.has(entry.threadId));
  const { text, shed } = renderBody(parts, record, { closed, unclosed });
  return {
    body: text,
    followUps: [...(parts.minorFindings ?? []), ...parts.followUps.slice(0, parts.followUps.length - shed.cutFollowUps)],
  };
};

/** The record's entries as a shed renders them: titles cut where it cut them. */
const cutFor =
  (shed: Shed) =>
  (entries: readonly RecordEntry[]): RecordEntry[] =>
    shed.titles
      ? entries.map((entry) => ({ ...entry, title: shortened(entry.title, SHED_TITLE_LENGTH) }))
      : [...entries];

/**
 * The verdict's row, from the key and, on *needs a closer look*, the cause the
 * hand-over names; on *changes recommended* whose open findings are all
 * maintainer-only (#974), with `MAINTAINER_ONLY`'s lines.
 */
export const verdictRow = (verdict: Verdict, cause?: CloserLookCause, maintainerOnly?: boolean): VerdictRow =>
  verdict === "needs a closer look"
    ? closerLook(cause ?? "needs you")
    : verdict === "changes recommended" && maintainerOnly === true
      ? { ...VERDICTS[verdict], ...MAINTAINER_ONLY, maintainerOnly: true }
      : VERDICTS[verdict];

/** The body, measured and shed until it fits. */
const renderBody = (
  parts: ReviewBodyParts,
  record: ReviewRecord,
  resolved: { readonly closed: readonly RecordEntry[]; readonly unclosed: readonly RecordEntry[] },
): {
  readonly text: string;
  readonly shed: Shed;
} => {
  const verdict = verdictRow(parts.verdict, parts.cause, parts.maintainerOnly);

  // The review's own sentence, and a sentence built from the record where it
  // wrote none. The fallback is not a lesser version of the same thing: it says
  // how many and where they came from, where the field says *what* — but an
  // empty slot in a fixed layout reads as a rendering fault, so the body never
  // has one.
  //
  // Blank is absent here as well as in the schema. The schema normalises what a
  // model emits, and this is the same question asked of whatever a caller was
  // handed — a body with an empty line under its heading is the failure either
  // one of them missing it produces.
  const written = parts.assessment?.trim();
  const assessment = written === undefined || written === "" ? unresolvedSentence(record) : written;

  const compose = (shed: Shed): string => {
    const cut = cutFor(shed);
    const followUps = parts.followUps.slice(0, parts.followUps.length - shed.cutFollowUps);
    // The payload accounts for every entry it does not carry, so `dropped` is
    // the sum and `cut` names the part of it the size took. The visible group
    // gets the cap's count alone: the shed sentence already says what the size
    // took, and "dropped by the cap" is the wrong cause for any of that.
    const dropped = parts.droppedFollowUps + shed.cutFollowUps;
    const minor = parts.minorFindings ?? [];

    return [
      // Which round of which slice this is (#298), above everything else.
      parts.header,
      BODY_HEADING,
      `### ${verdict.heading}`,
      assessment,
      `_${labelsAsCode(verdict.nextStep)}_`,
      minorSentence(parts.verdict, minor.length),
      parts.needsYou,
      parts.roundNote === undefined ? undefined : labelsAsCode(parts.roundNote),
      findingsLine(record),
      movedSentence(parts.movedToFollowUps),
      shedSentence(shed),
      renderGroup("Open", cut(record.open), true),
      // Directly after *Open*, in its place where nothing is open (#616): the
      // findings in this pull request's own code the review recorded rather
      // than threaded.
      renderMinorFindingsGroup(minor, shed.titles, parts.blobBase),
      renderGroup("Previously missed", cut(record.missed), true, PREVIOUSLY_MISSED_SUBTITLE),
      // A closure GitHub would not make is listed as still open, ahead of the
      // ones it made, in the place the resolved group has (#257).
      renderGroup(UNCLOSED_GROUP.title, cut(resolved.unclosed), UNCLOSED_GROUP.open, UNCLOSED_GROUP.subtitle),
      renderGroup(RESOLVED_GROUP.title, cut(resolved.closed), RESOLVED_GROUP.open),
      renderCriteriaGroup(
        parts.criteria,
        shed.titles,
        parts.criteriaCase?.kind === "criteria found" ? parts.criteriaCase.sources : undefined,
      ) ?? criteriaNote(parts.criteriaCase),
      renderSinceBrief(parts.sinceBrief, shed.titles),
      renderNotChecked(parts.notChecked, shed.titles),
      renderFollowUpsGroup(followUps, parts.droppedFollowUps, !shed.followUpTitles, parts.followUpsCap, parts.followUpsCarried),
      renderDroppedNotesGroup(parts.droppedNotes),
      renderSkepticGroup(parts.skeptic),
      renderHowChecked(parts.howChecked, parts.fixRoundWithheld, parts.resolvedFollowUps),
      // The only rule in the body, and it is here rather than between the groups
      // because this is the only place the subject changes: everything above is
      // the review, and this is the run that posted it.
      parts.runUrl === undefined
        ? undefined
        : `---\n\n_Posted by the review agent · [Workflow run](${parts.runUrl})_`,
      // Invisible, like the payload after it (#235).
      parts.redTestsBlock,
      // Invisible too (#974): the findings no fix round can close, by id, for
      // the next fix run to leave out and the next review to rule on again.
      parts.maintainerOnlyIds === undefined || parts.maintainerOnlyIds.length === 0
        ? undefined
        : maintainerOnlyMarker(parts.maintainerOnlyIds),
      // Last, and invisible. The filing half reads the latest one off the body
      // (#47), so it goes out on every review including the one that recorded
      // nothing — which is how a round retracts an earlier round's list.
      // The minor findings lead it, inside the exempt prefix (#616), so the
      // filing end caps neither them nor the moved ones behind them.
      followUpsPayload(
        [...minor, ...followUps],
        dropped,
        minor.length + parts.movedToFollowUps,
        shed.cutFollowUps,
        parts.followUpsCap,
        parts.resolvedFollowUpIds,
      ),
    ]
      .filter((part) => part !== undefined && part !== "")
      .join("\n\n");
  };

  // Measured, and shed in a fixed order until it fits (#140) — least costly to
  // lose first. The entries' quoted text goes first: a threaded finding's
  // thread holds all of it. The follow-up titles next: the payload still files
  // every one. And the payload last, from its **tail** and never from the
  // moved prefix, because an entry cut from it is a follow-up retracted — the
  // out-of-scope half is the one the cap already announces a loss on, and the
  // moved half is the last door a finding has (`recordFollowUps`).
  //
  // A body that fits is returned before any of this, so it is byte for byte
  // the body it was before the measurement existed.
  let shed = NOTHING_SHED;
  let body = compose(shed);
  if (reviewBodySize(body) <= REVIEW_BODY_BUDGET) return { text: body, shed };

  const unexempt = parts.followUps.length - parts.movedToFollowUps;
  const steps: Shed[] = [
    { titles: true, followUpTitles: false, cutFollowUps: 0 },
    { titles: true, followUpTitles: true, cutFollowUps: 0 },
    ...Array.from({ length: Math.max(0, unexempt) }, (_, i) => ({
      titles: true,
      followUpTitles: true,
      cutFollowUps: i + 1,
    })),
  ];
  for (const step of steps) {
    shed = step;
    body = compose(shed);
    if (reviewBodySize(body) <= REVIEW_BODY_BUDGET) break;
  }

  // Refused by name rather than met as a 422. What is left — the assessment,
  // the moved findings' whole text — is nothing this can cut without deleting
  // something the verdict or the filing run was told is there.
  const size = reviewBodySize(body);
  if (size > REVIEW_BODY_BUDGET) {
    throw new ReviewBodyTooLarge(
      `The review body is ${size} bytes after shedding everything it can, over the ${REVIEW_BODY_BUDGET} this holds it to beneath GitHub's ${REVIEW_BODY_LIMIT}-character limit. Posting it would be refused with a 422 that loses the review's threads as well, so nothing was posted.`,
    );
  }

  parts.log?.(
    `Review body: ${shedSentence(shed)?.replace(/^_|_$/g, "")} It is now ${size} bytes.`,
  );
  return { text: body, shed };
};

/**
 * The verdict, from the review and the checks and nothing else.
 *
 * The order of the arms is the whole of it. The agent's own "a fix round will
 * not settle this" comes first, because it is a statement about the findings
 * rather than one more of them. Findings come next, *including* when the checks
 * are red: red checks with findings have an explanation and something for a fix
 * round to aim at. Red or unreadable checks with **nothing** behind them is the
 * case with no finding to act on at all, and it is precisely the one a
 * derivation keyed only on findings would recommend approving.
 */
export const deriveVerdict = (output: ReviewOutput, inputs: VerdictInputs): VerdictRow => {
  if (output.needsYou !== undefined) return closerLook("needs you");
  // This review's findings **and** the earlier ones it checked and found still
  // open. Added, because the two are disjoint sets — one this review found,
  // one it verified. Their sum is the record's own size, which is what
  // `**Findings:** N` states.
  // Less the findings recorded as minor (#616): on a review whose open
  // findings are all below the threshold, none is threaded and `stillOpen` is
  // zero, so the count is zero and the checks decide, as on a clean review.
  const open = countFixBeforeMerge(output, inputs.movedToFollowUps) - (inputs.minorFindings ?? 0) + inputs.stillOpen;
  if (open > 0) {
    const row = VERDICTS["changes recommended"];
    // **A round starts only on findings a round can close** (#974). Where
    // every open one needs a step only a maintainer can take, none starts,
    // ahead of the early stop and the budget: there is no round to judge and
    // none to spend, and the maintainer is handed the findings instead.
    if ((inputs.maintainerOnly ?? 0) >= open) return { ...row, ...MAINTAINER_ONLY, maintainerOnly: true };
    // **A fix round that closed none of its findings stops the loop** (#202,
    // PRD #200 decision 5), whatever budget is left, and ahead of `autoFix` so
    // no round can start out of it. Judged by id, not by count: a round that
    // closed two findings and uncovered two new ones made progress, and one
    // where the same finding returns reworded did not. Where this review
    // follows no fix round there is nothing to judge, so a pull request with
    // one review round so far never stops here.
    //
    // This and the budget are what bound review → fix now. The round rule that
    // did it before, a later review barred from recommending another round,
    // is retired: it asked for guidance 9 times in 40 PRs and got it 0 times.
    const progress = inputs.fixRoundProgress;
    if (progress !== undefined && progress.given > 0 && progress.closed === 0) {
      return { ...row, stop: "no progress" };
    }
    // Whether the workflow is about to add `agent:fix` itself is a fact about
    // the *workflow* rather than about the review (#102), so it changes the
    // row's `startsFixRound` and nothing a maintainer reads (#297). The
    // automatic fix selects on that field, which is what makes the derivation
    // and the job one decision.
    //
    // Except from a PRD PR's review with no header (#442): its round would
    // be one the budget cannot attribute, which stops every later round on
    // the PR. One `agent:fix` by hand is the cheaper loss.
    if (inputs.autoFix) return inputs.unnumbered === "prd pr" ? { ...row, withheld: "unnumbered" } : { ...row, startsFixRound: true };
    // And where no round starts because the budget is spent, the row records
    // why (#201), for the park comment. Not on a budget of 0, where nothing
    // was spent.
    const rounds = inputs.fixRounds;
    if (rounds !== undefined && rounds.budget > 0 && rounds.spent >= rounds.budget) {
      return { ...row, stop: "budget spent" };
    }
    return row;
  }
  if (inputs.ci !== "green") return closerLook(inputs.ci);
  return VERDICTS["approval recommended"];
};

/**
 * The *needs a closer look* row for one cause.
 *
 * The key, heading, label and state are the table's, so everything that
 * selects on the verdict (the PRD chain's advance job parks on it) reads all
 * three causes as one. Only the step and the status line differ.
 */
const closerLook = (cause: CloserLookCause): VerdictRow => ({
  ...VERDICTS["needs a closer look"],
  ...CLOSER_LOOK[cause],
  cause,
});

/**
 * One criterion ruling, thrown on where it is malformed as a note ruling is: a
 * change with no reason, or an unmet criterion with nowhere to post it, is the
 * extraction retry's to get right rather than this file's to guess.
 */
const parseCriterionRuling = (value: unknown): CriterionRuling => {
  const record = asRecord(value, "criterion ruling");
  const id = asString(record["id"] ?? record["criterionId"], "criterion ruling id").trim();
  const status = asString(record["status"], "criterion ruling status");
  const reason = optionalReason(record["reason"], "criterion reason");
  if (status === "met") return { id, status };
  if (status === "changed") {
    if (reason === undefined) throw new Error(`criterion ${id} is changed but carries no reason`);
    return { id, status, reason: reason.trim() };
  }
  if (status !== "unmet") {
    throw new Error(`criterion ruling status must be "met", "changed" or "unmet", got "${status}"`);
  }
  const path = asString(record["path"] ?? record["file"], `unmet criterion ${id} path`);
  const line = record["line"];
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) {
    throw new Error(`unmet criterion ${id} line must be a positive integer`);
  }
  return {
    id,
    status,
    ...(reason === undefined ? {} : { reason: reason.trim() }),
    path,
    line,
    severity: parseSeverity(record["severity"]),
    ...(maintainerOnlyIn(record) ? { maintainerOnly: true as const } : {}),
  };
};

/**
 * One ruling, thrown on rather than dropped where it is malformed, as a
 * verification is: a drop without a reason would be a note lost with nothing
 * said, and the extraction retry is what gets the reason written.
 */
const parseNoteRuling = (value: unknown): NoteRuling => {
  const record = asRecord(value, "note ruling");
  const noteId = asString(record["noteId"] ?? record["note_id"] ?? record["id"], "note ruling noteId");
  const status = asString(record["status"], "note ruling status");
  if (status === "dropped") {
    return { noteId, status, reason: asString(record["reason"], "dropped note reason").trim() };
  }
  if (status !== "promoted") {
    throw new Error(`note ruling status must be "promoted" or "dropped", got "${status}"`);
  }
  const location = record["location"];
  return {
    noteId,
    status,
    severity: parseSeverity(record["severity"]),
    ...(typeof location === "string" && location.trim() !== "" ? { location: location.trim() } : {}),
  };
};

/**
 * One ruling on a carried follow-up, thrown on where it is malformed as a note
 * ruling is: a resolution with no reason is the extraction retry's to get
 * written, not this file's to keep or drop on a guess.
 */
const parseFollowUpRuling = (value: unknown): FollowUpRuling => {
  const record = asRecord(value, "follow-up ruling");
  const id = asString(record["id"] ?? record["followUpId"] ?? record["follow_up_id"], "follow-up ruling id").trim();
  const status = asString(record["status"], "follow-up ruling status");
  if (status === "resolved") {
    return { id, status, reason: asString(record["reason"], "resolved follow-up reason").trim() };
  }
  if (status === "narrowed") {
    return {
      id,
      status,
      location: asString(record["location"], "narrowed follow-up location").trim(),
      text: asString(record["text"], "narrowed follow-up text").trim(),
    };
  }
  if (status !== "open") {
    throw new Error(`follow-up ruling status must be "open", "narrowed" or "resolved", got "${status}"`);
  }
  return { id, status };
};

const parseFollowUp = (value: unknown): FollowUp => {
  const record = asRecord(value, "follow-up");
  return {
    title: asString(record["title"], "follow-up title"),
    location: asString(record["location"], "follow-up location"),
    body: asString(record["body"], "follow-up body"),
    // Defaulted rather than required, like a finding's: this is read back out
    // of a block a previous release wrote as well as out of a model's answer,
    // and neither is worth losing a follow-up over.
    severity: parseSeverity(record["severity"]),
    // Read back off a payload, where the workflow wrote it. A model's answer
    // goes through this same door, and `recordFollowUps` replaces whatever it
    // carries.
    ...(typeof record["id"] === "string" && record["id"] !== "" ? { id: record["id"] } : {}),
  };
};

/**
 * An optional string comes back from a model in four shapes — omitted, `null`,
 * `""` and `"   "` — and all four mean the same thing here.
 * Read as present, a blank one is a review that sends every pull request to a
 * human and gives no reason for it, which is the verdict at its least useful
 * and the hardest state to notice from the outside.
 */
const optionalReason = (value: unknown, label: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim().length === 0) return undefined;
  return asString(value, label);
};

/**
 * `howChecked`, held to `MAX_HOW_CHECKED_WORDS`.
 *
 * Truncated rather than refused. The words are display — a collapsed section
 * saying what the reviewer verified — and the review they are part of carries
 * the findings, so losing it over a long paragraph is the trade `capFollowUps`
 * and `parseFinding` both refuse to make. The ellipsis is what says the cap
 * bit, so a reader is not left thinking the sentence ended there.
 */
const cappedWords = (text: string, limit: number): string => {
  const words = text.trim().split(/\s+/);
  return words.length <= limit ? text.trim() : `${words.slice(0, limit).join(" ")}…`;
};

/**
 * `cappedWords` for prose whose line breaks are its shape: the summary is
 * Markdown, a sentence over a few bullets, and joining it on spaces would make
 * one paragraph of it. Cut at the last word kept, with everything before it
 * exactly as written.
 *
 * Only prose counts (#354). A fenced block is a sketch the brief puts outside
 * the budget, so its words are not counted and the cut never lands inside
 * one: a fence left open would turn the rest of the body into code.
 */
const cappedWordsKeepingLines = (text: string, limit: number): string => {
  const trimmed = text.trim();
  let count = 0;
  let fence: string | undefined;
  let start = 0;
  for (const line of trimmed.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === undefined && marker !== undefined) {
      fence = marker;
    } else if (fence !== undefined) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
        fence = undefined;
      }
    } else {
      for (const word of line.matchAll(/\S+/g)) {
        count += 1;
        if (count === limit) {
          const end = start + word.index + word[0].length;
          if (end < trimmed.length) return `${trimmed.slice(0, end)}…`;
        }
      }
    }
    start += line.length + 1;
  }
  return trimmed;
};

/**
 * An HTML comment, taken out of what the review writes into a pull request's
 * title or body. It renders as nothing, so no reader loses a word, and the
 * block's own markers are comments: a summary carrying one would end the block
 * early, or start a second, on the next splice.
 */
const withoutComments = (text: string): string => text.replace(/<!--[\s\S]*?(?:-->|$)/g, "");

/**
 * `title`, one line held to `MAX_TITLE_LENGTH` characters. Truncated rather
 * than refused, as `howChecked` is: a long title is not a broken review.
 */
const parseTitle = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const title = oneLine(withoutComments(value));
  if (title === "") return undefined;
  const chars = Array.from(title);
  return chars.length <= MAX_TITLE_LENGTH ? title : `${chars.slice(0, MAX_TITLE_LENGTH - 1).join("").trimEnd()}…`;
};

/**
 * `summary`, held to `MAX_SUMMARY_WORDS`.
 *
 * Lenient about its shape, because a summary is display and the review it
 * comes with carries the findings: a model that answers with the
 * `{ summary, changes }` object this field replaced has its sentence and its
 * lines kept, and anything else that is not a string is no summary rather than
 * a refused review.
 */
const parseSummary = (value: unknown): string | undefined => {
  let text: string | undefined;
  if (typeof value === "string") {
    text = value;
  } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const sentence = typeof record["summary"] === "string" ? record["summary"] : "";
    const changes = Array.isArray(record["changes"])
      ? record["changes"].filter((change): change is string => typeof change === "string")
      : [];
    text = [sentence, changes.map((change) => `- ${oneLine(change)}`).join("\n")]
      .filter((part) => part.trim() !== "")
      .join("\n\n");
  }
  if (text === undefined) return undefined;
  const summary = withoutComments(text).trim();
  return summary === "" ? undefined : cappedWordsKeepingLines(summary, MAX_SUMMARY_WORDS);
};

/**
 * **The one boundary a finding marker is stripped at** (`withoutFindingMarkers`).
 *
 * Every string below this line is the model's, and the whole output goes
 * through the strip before any of it is read — titles and bodies,
 * `assessment`, `howChecked`, `title`, `summary`, `needsYou`, a
 * follow-up's title, body and location, and whatever is added next. The
 * per-field version of this stripped `body` alone, so a marker in `howChecked`
 * reached the posted body and carried a closed finding's id into the next
 * round as a fragment of prose.
 */
export const reviewOutputSchema = standardSchema<ReviewOutput>((raw) => {
  const record = asRecord(withoutFindingMarkers(raw), "review output");
  const needsYou = optionalReason(record["needsYou"] ?? record["needs_you"], "needsYou");
  // Blank-normalised exactly as `needsYou` is: omitted, `null`, `""` and
  // `"   "` all mean the same thing from a model, and read as present this
  // would put an empty line where the body's one sentence should be.
  const assessment = optionalReason(record["assessment"], "assessment");
  const howChecked = optionalReason(record["howChecked"] ?? record["how_checked"], "howChecked");
  // `whatChanged` is the field `summary` replaced (#218), and a model prompted
  // for the new shape may still reach for the old one.
  const title = parseTitle(record["title"]);
  const summary = parseSummary(record["summary"] ?? record["whatChanged"] ?? record["what_changed"]);
  const noteRulings = asArray(
    record["noteRulings"] ?? record["note_rulings"] ?? [],
    "noteRulings",
  ).map(parseNoteRuling);
  const followUpRulings = asArray(
    record["followUpRulings"] ?? record["follow_up_rulings"] ?? [],
    "followUpRulings",
  ).map(parseFollowUpRuling);
  const criteria = asArray(record["criteria"] ?? [], "criteria").map(parseCriterionRuling);
  const sinceBrief = optionalReason(record["sinceBrief"] ?? record["since_brief"], "sinceBrief");
  const notChecked = parseNotChecked(record["notChecked"] ?? record["not_checked"]);
  const door = parseDoor(record["door"]);
  const doorNote = parseNote(record["doorNote"] ?? record["door_note"]);
  const blastRadius = parseBlastRadius(record["blastRadius"] ?? record["blast_radius"]);
  const blastRadiusNote = parseNote(record["blastRadiusNote"] ?? record["blast_radius_note"]);
  const breaking = parseBreaking(record["breaking"]);
  const testSketches = asArray(record["testSketches"] ?? record["test_sketches"] ?? [], "testSketches").flatMap(
    parseTestSketch,
  );
  return {
    ...(assessment === undefined ? {} : { assessment }),
    ...(howChecked === undefined ? {} : { howChecked: cappedWords(howChecked, MAX_HOW_CHECKED_WORDS) }),
    ...(title === undefined ? {} : { title }),
    ...(summary === undefined ? {} : { summary }),
    // Both spellings, because the field was `inlineComments` until placement
    // stopped being the model's to state (#110) and a model prompted for one
    // shape still reaches for the other.
    findings: asArray(record["findings"] ?? record["inlineComments"] ?? [], "findings").map(
      parseFinding,
    ),
    // Absent is the ordinary case — most reviews find nothing out of scope —
    // so it defaults rather than being required. Nothing here rejects a list
    // longer than the cap: see `capFollowUps`.
    followUps: asArray(record["followUps"] ?? record["follow_ups"] ?? [], "followUps").map(
      parseFollowUp,
    ),
    // A second list restating each finding was asked for until #224, and a
    // model may still write one: it is not read, and not refused either.
    // Absent is an ordinary answer too — the first review of a pull request
    // has nothing carried to rule on. An id this review was not given is
    // dropped later, by `verifyCarried`, rather than here: what the model may
    // rule on is a fact about the run and not about the shape of its output.
    verified: asArray(record["verified"] ?? [], "verified").map(parseVerification),
    ...(needsYou === undefined ? {} : { needsYou }),
    // Absent on nearly every review, and left out of the output then, so a
    // review handed no notes reads exactly as it did before they existed. An
    // id this review was not handed is dropped by `applyNoteRulings`, for the
    // reason `verified` defers the same check.
    ...(noteRulings.length === 0 ? {} : { noteRulings }),
    // Absent off a PRD PR, where nothing is carried. An id this review was not
    // handed is dropped by `recordFollowUps`, for the reason `verified` defers
    // the same check.
    ...(followUpRulings.length === 0 ? {} : { followUpRulings }),
    // Absent where the review was handed no criteria, for the same reason.
    ...(criteria.length === 0 ? {} : { criteria }),
    // Absent where the review was handed no commits since the brief, or ruled none.
    ...(sinceBrief === undefined ? {} : { sinceBrief: oneLine(sinceBrief) }),
    // Absent where the review did not say whether it ran tests, which is not
    // the same as saying it ran none.
    ...(notChecked === undefined ? {} : { notChecked }),
    // Merge Danger (#356), each part absent where the model gave none.
    ...(door === undefined ? {} : { door }),
    ...(doorNote === undefined ? {} : { doorNote }),
    ...(blastRadius === undefined ? {} : { blastRadius }),
    ...(blastRadiusNote === undefined ? {} : { blastRadiusNote }),
    ...(breaking.length === 0 ? {} : { breaking }),
    // Absent where the review sketched no test, which is most reviews.
    ...(testSketches.length === 0 ? {} : { testSketches }),
  };
});

/** A fence wrapped round the whole sketch: the body fences it itself, and a second fence would show as text. */
const SKETCH_FENCE = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1[ \t]*$/;

/**
 * A test sketch, or none where it names no test or sketches nothing: it is
 * display, and the review beside it is worth more than refusing it.
 */
const parseTestSketch = (value: unknown): TestSketch[] => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const test = typeof record["test"] === "string" ? record["test"].trim() : "";
  const raw = typeof record["sketch"] === "string" ? record["sketch"].trim() : "";
  const sketch = (SKETCH_FENCE.exec(raw)?.[2] ?? raw).replace(/\s+$/, "");
  return test === "" || sketch.trim() === "" ? [] : [{ test, sketch }];
};

/**
 * What the review's own test run left unrun (#543), read leniently: it is
 * display. An entry naming no test or no reason is dropped, and a field with
 * no `ranTests` to read is absent rather than a run of none, unless it lists
 * a skip, which only a run can have met. A list every entry of which was
 * dropped, or a run with no list, is absent too, rather than a run that
 * skipped nothing.
 */
const parseNotChecked = (value: unknown): NotChecked | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const listed = record["skipped"];
  const skipped = (Array.isArray(listed) ? listed : []).flatMap(parseSkippedTest);
  const ran = record["ranTests"] ?? record["ran_tests"];
  if (skipped.length > 0) return { ranTests: true, skipped };
  // A list whose every entry was dropped, or a run with no list, says nothing
  // about what skipped: not that nothing did.
  if (Array.isArray(listed) && listed.length > 0) return undefined;
  if (ran === true && !Array.isArray(listed)) return undefined;
  return typeof ran === "boolean" ? { ranTests: ran, skipped } : undefined;
};

const parseSkippedTest = (value: unknown): SkippedTest[] => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const test = typeof record["test"] === "string" ? oneLine(withoutComments(record["test"])) : "";
  const reason = typeof record["reason"] === "string" ? oneLine(withoutComments(record["reason"])) : "";
  return test === "" || reason === "" ? [] : [{ test, reason }];
};

/**
 * Merge Danger's parts (#356), read leniently: each is display, and the review
 * beside it is worth more than refusing it. A part that cannot be read is
 * absent, and the render says the review did not give it.
 */
const parseDoor = (value: unknown): Door | undefined => {
  if (typeof value !== "string") return undefined;
  const door = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  return door === "oneway" ? "one-way" : door === "twoway" ? "two-way" : undefined;
};

const parseNote = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const note = oneLine(withoutComments(value));
  return note === "" ? undefined : note;
};

/** One word, as the body gives it: the first, without the emphasis or the full stop a model puts round it. */
const parseBlastRadius = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const word = (oneLine(withoutComments(value)).split(" ")[0] ?? "").replace(/^[*_`]+|[*_`.,;:]+$/g, "");
  return word === "" ? undefined : word;
};

/** One line per breaking change, a bare string read as one, and the mark the workflow writes taken off. */
const parseBreaking = (value: unknown): string[] =>
  (typeof value === "string" ? [value] : Array.isArray(value) ? value : []).flatMap((entry): string[] => {
    if (typeof entry !== "string") return [];
    const line = oneLine(withoutComments(entry)).replace(/^(?:[-*]\s+)?\*{0,2}Breaking:\*{0,2}\s*/i, "");
    return line === "" ? [] : [line];
  });

/**
 * Apply the cap, and report what it cost.
 *
 * Truncation rather than a schema error, deliberately: throwing would fail
 * extraction and lose the *whole* review — summary and findings with it — and
 * a model that emitted a fourth follow-up has not produced a broken review.
 * It drops bad output rather than rejecting the run, which is the same choice
 * `parseFinding` makes over a missing title.
 *
 * The first three, not a re-ranked three. The extraction prompt states the
 * ordering axis and states that anything past the third is dropped from the
 * end, so the order is a contract the model can be held to; re-deriving one
 * here would need a seriousness judgement nothing in this file can make.
 *
 * **The model's out-of-scope list, and only that.** A moved finding is not in
 * what this is handed — `recordFollowUps` caps this half and then puts the
 * moved ones in front of the result — because the cap's whole justification is
 * that the model wrote the list knowing it was out of scope and was told where
 * it would be cut. A finding the review meant to stop the merge with was told
 * nothing of the kind, and dropping one leaves it on no surface at all: not a
 * thread, not the count, not the payload the filing run reads.
 */
export const capFollowUps = (
  followUps: readonly FollowUp[],
  cap: number = MAX_FOLLOW_UPS,
): { kept: FollowUp[]; dropped: number } => ({
  kept: followUps.slice(0, cap),
  dropped: Math.max(0, followUps.length - cap),
});

/**
 * The sentence appended to a moved finding, so the issue filed for it says why
 * it arrived as a follow-up rather than as a thread on the pull request.
 *
 * It is written to the person who opens the filed stub, which is the surface
 * that outlives everything else here: the finding's own body opens with *Fix
 * before merge* — the review meant it — and without this line that label is the
 * first thing they read on an issue nobody is being asked to fix before a
 * merge that has already happened.
 *
 * It names no issue and no repository. A filed stub lands in the adopter's own
 * tracker, where `#127` is one of *their* issues; a cross-reference this loop
 * cannot resolve is worse than none.
 */
const MOVED_NOTE =
  "_Raised by the review as a problem to fix before merge, then moved here: it points at no file that pull request changed, so nothing in the change caused it and there was nowhere in the diff to comment on it._";

/**
 * The same sentence for a finding whose path is **no file in the repository**
 * (`pathErrors`), where `MOVED_NOTE`'s inference does not hold: the path is a
 * slip, and the problem behind it may be in a file the pull request did
 * change. The review body says so in *needs you*, but the body is not what the
 * filed stub's reader opens — this line is, so the correction has to travel
 * with it rather than stay behind in the review.
 */
const PATH_ERROR_NOTE =
  "_Raised by the review as a problem to fix before merge, then moved: its path is no file in the repository, so the diff could not place it. That is a slip in the review, not evidence the change is uninvolved; the problem may be in a file that pull request changed. Check it against the merged change before triaging it as pre-existing._";

/**
 * A finding the diff gives no anchor to, as the follow-up it becomes (#127,
 * decision 3).
 *
 * The finding is kept whole — title, location and evidence — because the thing
 * that changed is which of the review's two kinds it is, not how good it is.
 * What is added is the sentence above saying how it got here.
 *
 * The `location` is the finding's own `path:line`. It is the follow-up field
 * that is read back verbatim on merge — half the key a filing run recognises
 * its own work by — and a finding's anchor is exactly the "where a reader
 * should open first" that field asks for.
 */
export const movedFollowUp = (finding: Finding, pathError = false): FollowUp => ({
  title: finding.title,
  location: `${finding.path}:${finding.line}`,
  body: `${withSuggestedChange(finding.body.trim(), finding)}\n\n${pathError ? PATH_ERROR_NOTE : MOVED_NOTE}`,
  severity: finding.severity,
});

/** The review's whole follow-up list, and how it is divided. */
export interface RecordedFollowUps {
  /**
   * The minor findings on the pull request (#616): the ones earlier reviews
   * recorded and this one did not rule fixed, then this review's own. Kept
   * apart from `followUps`, since the body lists them in a group of their
   * own, and written into the payload ahead of it, inside the exempt prefix,
   * so no cap and no shedding reaches one. Empty where there are none.
   */
  readonly minor: FollowUp[];
  /** The moved findings, then what survived the cap. In filing order. */
  readonly followUps: FollowUp[];
  /**
   * How many entries at the **front** of that list are moved findings — the
   * length of the exempt prefix, written into the payload so the filing end can
   * apply the same cap to the same half (`shared/follow-up-plan.ts`).
   *
   * A count rather than a flag on each entry, because a flag would be a field
   * the *model* can write: `parseFollowUp` reads a model's answer and a payload
   * through the same door, and an entry that exempts itself from the cap is a
   * control handed to the thing the cap exists to bound.
   */
  readonly moved: number;
  /** What the cap cost — out-of-scope entries only, by the rule above. */
  readonly dropped: number;
  /** The cap it was held to, written into the payload for the filing end to re-apply (#247). */
  readonly cap: number;
  /**
   * Whether earlier rounds' out-of-scope entries lead the capped half (#247),
   * so the cap drops the newest rather than the least serious.
   */
  readonly carried: boolean;
  /**
   * Every carried follow-up ruled resolved on this pull request so far, by id
   * (#495): the earlier rounds' and this one's. Written into the payload, so a
   * later round leaves them out although the older reviews still list them.
   * Empty off a PRD PR, and the payload then carries no such field.
   */
  readonly resolved: string[];
  /** The ones this round ruled resolved, with the review's reason, for the body. */
  readonly resolvedNow: ResolvedFollowUp[];
  /** How many carried entries this round ruled narrowed (#932), for the runner's log. */
  readonly narrowedNow: number;
}

/**
 * One earlier round's recorded follow-ups, split where its payload's `moved`
 * splits them: the exempt prefix, and the out-of-scope rest.
 */
export interface EarlierFollowUps {
  /** The minor findings it recorded (#616), absent on a payload that holds none. */
  readonly minor?: readonly FollowUp[];
  readonly moved: readonly FollowUp[];
  readonly rest: readonly FollowUp[];
}

export interface RecordOptions {
  /** `followUpsCap` of the slices landed; `MAX_FOLLOW_UPS` where absent. */
  readonly cap?: number;
  /**
   * What every earlier round on the pull request recorded, oldest first, to
   * carry forward (#247). A PRD PR's review is handed all of it: there each
   * round is scoped to one slice, so no round restates another's, and the
   * newest review body is the one `follow-ups` files from. Any other pull
   * request's review is handed the newest review's minor entries alone
   * (#616), since its out-of-scope list is restated every round.
   */
  readonly carried?: readonly EarlierFollowUps[];
  /**
   * The ids earlier rounds ruled resolved (#495), which `earlierFollowUps`
   * has already left out of `carried`, carried on into this round's payload.
   */
  readonly resolved?: readonly string[];
  /** This round's rulings on the carried entries (#495), minor ones included (#616). */
  readonly rulings?: readonly FollowUpRuling[];
  /**
   * The minor findings this review recorded (#616), from `placeByThreshold`,
   * each with its id and `kind` already: after the carried ones, and one
   * whose id is already carried is that one, not a second.
   */
  readonly minor?: readonly FollowUp[];
  /** The id each new entry is given. A parameter so a test can name them. */
  readonly nextId?: () => string;
}

/**
 * Entries in order, each once: by id, or where an entry from before ids has
 * none, by being the same entry byte for byte, which is a copy and not a
 * rewording. One already in `seen` from an earlier call is left out.
 *
 * Each keeps the place it was **first** seen at, so earlier rounds still lead
 * the cap, and takes its **newest** version (#932): a round that narrowed an
 * entry wrote the newer copy, and keeping the first would bring the stale
 * location and text back on the round after.
 */
export const dedupeFollowUps = (entries: readonly FollowUp[], seen: Set<string>): FollowUp[] => {
  const kept = new Map<string, FollowUp>();
  for (const entry of entries) {
    const key = entry.id ?? JSON.stringify(entry);
    if (seen.has(key) && !kept.has(key)) continue;
    seen.add(key);
    // A `Map` keeps a key where it was first set, so this replaces in place.
    kept.set(key, entry);
  }
  return [...kept.values()];
};

/**
 * The review's follow-ups: the moved findings first, then the ones the model
 * recorded as out of scope, capped.
 *
 * **First and exempt**, which are two separate facts about them. First, because
 * the order is the filing order and a finding the review meant to stop the
 * merge with reads ahead of a note about a function the diff only calls. Exempt,
 * because the cap can only be the announced, survivable loss it is for a list
 * whose writer was told where it would be cut — and for these it is the last
 * door out: an unanchored finding is already off the count and out of the
 * record, so a cap that dropped one would delete it. The body would then state
 * *"4 findings were moved to follow-ups"* over three, and no stub would ever be
 * filed for the fourth.
 *
 * So the list can run past the cap, and only ever by the number of findings
 * the diff gave no anchor to.
 *
 * **On a PRD PR, every earlier round's entries lead their half** (#247),
 * de-duplicated by id: the moved ones an earlier round kept stay exempt, and
 * its out-of-scope ones join this round's under the one cap, ahead of them, so
 * what the cap drops is the newest. The cap there is `followUpsCap` of the
 * slices landed, three per slice. Everything this round records gets a fresh
 * id, whatever the model wrote.
 *
 * **A carried entry the review ruled resolved is left out** (#495), and its id
 * joins `resolved`, which the payload carries so no later round brings it back
 * from an older review. Every other carried entry stays: one ruled open, one
 * the review said nothing about, and one from before ids, which no ruling can
 * name. Losing a real follow-up is worse than filing a stale one. A ruling on
 * an id that was not carried is dropped with a warning, and so is a second
 * ruling on one.
 *
 * `pathErrors` is the subset of `unanchored` whose path names no file — by
 * identity, as `pathErrors` returns them — and those carry `PATH_ERROR_NOTE`
 * instead of `MOVED_NOTE`.
 */
export const recordFollowUps = (
  unanchored: readonly Finding[],
  followUps: readonly FollowUp[],
  pathErrors: readonly Finding[] = [],
  options: RecordOptions = {},
): RecordedFollowUps => {
  const { cap = MAX_FOLLOW_UPS, carried = [], resolved = [], rulings = [], nextId = newFollowUpId, minor: minorNow = [] } = options;
  const seen = new Set<string>();
  const earlierMinor = dedupeFollowUps(carried.flatMap((earlier) => earlier.minor ?? []), seen);
  const earlierMoved = dedupeFollowUps(carried.flatMap((earlier) => earlier.moved), seen);
  const earlierRestAll = dedupeFollowUps(carried.flatMap((earlier) => earlier.rest), seen);

  const known = new Map(
    [...earlierMinor, ...earlierMoved, ...earlierRestAll].flatMap((entry) => (entry.id === undefined ? [] : [[entry.id, entry] as const])),
  );
  const ruled = new Map<string, FollowUpRuling>();
  for (const ruling of rulings) {
    if (!known.has(ruling.id)) {
      console.warn(`Dropping a ruling on follow-up ${ruling.id}, which this review was not handed.`);
      continue;
    }
    if (ruled.has(ruling.id)) {
      console.warn(`Dropping a second ruling on follow-up ${ruling.id}.`);
      continue;
    }
    ruled.set(ruling.id, ruling);
  }
  const resolvedNow: ResolvedFollowUp[] = [];
  let narrowedNow = 0;
  // A carried entry as this review leaves it: dropped where it was ruled
  // resolved, its location and text replaced where it was ruled narrowed
  // (#932), and otherwise unchanged. A narrowed one keeps its id, severity and
  // kind: it is the same finding, smaller.
  const ruledOn = (entries: readonly FollowUp[]): FollowUp[] =>
    entries.flatMap((entry) => {
      const ruling = entry.id === undefined ? undefined : ruled.get(entry.id);
      if (ruling?.status === "resolved") {
        resolvedNow.push({ title: entry.title, location: entry.location, reason: ruling.reason, ...(isMinor(entry) ? { kind: "minor" as const } : {}) });
        return [];
      }
      if (ruling?.status === "narrowed") {
        narrowedNow += 1;
        return [{ ...entry, location: ruling.location, title: oneLine(ruling.text), body: ruling.text, narrowed: true as const }];
      }
      return [entry];
    });

  // A carried minor finding stays a minor finding (#616), whatever this
  // review is: it never re-enters the open set, and is never posted as a
  // thread. Only a ruling that a commit fixed it drops it.
  const minor = [...ruledOn(earlierMinor), ...dedupeFollowUps(minorNow, seen)];

  const moved = [
    ...ruledOn(earlierMoved),
    ...unanchored.map((finding) => ({ ...movedFollowUp(finding, pathErrors.includes(finding)), id: nextId() })),
  ];
  const earlierRest = ruledOn(earlierRestAll);
  const rest = [...earlierRest, ...followUps.map((followUp) => ({ ...followUp, id: nextId() }))];
  const { kept, dropped } = capFollowUps(rest, cap);
  return {
    minor,
    followUps: [...moved, ...kept],
    moved: moved.length,
    dropped,
    cap,
    carried: earlierRest.length > 0,
    resolved: [...new Set([...resolved, ...[...ruled.values()].filter((r) => r.status === "resolved").map((r) => r.id)])],
    resolvedNow,
    narrowedNow,
  };
};

/**
 * The payload shape a reader gets back. Versioned because the review runner and
 * whatever reads this are same-version at *install* time and not at *read*
 * time: a review posted before a release is read after it. The field is the
 * cheapest way for a reader to refuse a shape it does not know.
 *
 * **This block and nothing else** — the dedup key on a filed stub carries its
 * own `STUB_KEY_VERSION` (`shared/record.ts`), and the two move
 * separately on purpose (#81). One constant for both made a bump for either
 * payload refuse the other, so a key change cost the filing of every review
 * body the previous release had already posted.
 */
export const FOLLOW_UPS_VERSION = 1;

/** Re-exported where its readers have always found it; it is spelled in `shared/record.ts`. */
export { embeddableJson };

/**
 * The block as written, found wherever it sits in a body.
 *
 * The **last** match wins. The block is appended after the summary, and the
 * summary is model prose that may quote one — so a body holding two carries the
 * real one last.
 */
const BLOCK = new RegExp(`<!-- ${FOLLOW_UPS_MARKER} (.*) -->`, "g");

/** Cheap enough to run over every review on a pull request, and answers only "is one here". */
export const hasFollowUpsBlock = (body: string): boolean =>
  new RegExp(`<!-- ${FOLLOW_UPS_MARKER} `).test(body);

/**
 * Read a block back out of a review body: `undefined` when there is none, and a
 * **throw** when there is one this cannot read.
 *
 * The split is the difference between the two failure modes a reader has to
 * keep apart. No block at all means *no review run of this version posted this
 * body* — an older release, a `fix` run's thread replies, a human's review —
 * and is answered with silence; a run that found nothing out of scope writes an
 * **empty** block rather than no block, which is a different answer and the one
 * that retracts. A block that cannot be read is a shape this version does not
 * know, which is an ordinary consequence of a release rather than a defect, and
 * the message is what says so out loud instead of guessing at fields that may
 * have moved.
 *
 * Lives beside the renderer because the two are one format. A parser in the
 * half that files would be a second description of it, drifting from the first
 * on the release that changes either.
 */
export const parseFollowUpsBlock = (
  body: string,
): { followUps: FollowUp[]; dropped: number; moved: number; cut: number; cap: number; resolved: string[] } | undefined => {
  const matches = [...body.matchAll(BLOCK)];
  const raw = matches[matches.length - 1]?.[1];
  if (raw === undefined) return undefined;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error("its payload is not readable JSON");
  }

  const record = asRecord(payload, "follow-ups payload");
  const version = record["version"];
  if (version !== FOLLOW_UPS_VERSION) {
    throw new Error(
      `it declares payload version ${JSON.stringify(version)}, and this version reads ${FOLLOW_UPS_VERSION}`,
    );
  }

  const dropped = record["dropped"];
  // The kind and the narrowed flag are read here and nowhere else (#616): a payload is the
  // workflow's, and `parseFollowUp` is also the door a model's answer comes
  // in by. An entry without one, or with one this version does not know, is
  // out of scope, which is every entry written before kinds existed.
  const followUps = asArray(record["followUps"] ?? [], "followUps").map((entry): FollowUp => {
    const followUp = parseFollowUp(entry);
    const written = asRecord(entry, "follow-up");
    return {
      ...followUp,
      ...(written["kind"] === "minor" ? { kind: "minor" as const } : {}),
      // Read off a payload like the kind (#932), and only `true` is a narrowing.
      ...(written["narrowed"] === true ? { narrowed: true as const } : {}),
    };
  });
  // Absent on a payload written before the moved findings existed, which reads
  // as "none of these are exempt" — the behaviour that release had, applied to
  // the list it wrote. Clamped to the list because it is an index into it, and
  // an exempt prefix longer than the list would exempt the whole of one this
  // block did not come from.
  const moved = record["moved"];
  // The part of `dropped` cut to fit the body rather than by the cap (#140).
  // Absent wherever nothing was cut, which is every payload before it existed.
  // Clamped to `dropped` because it is a part of it.
  const count = typeof dropped === "number" && dropped > 0 ? Math.floor(dropped) : 0;
  const cut = record["cut"];
  // The cap the review held the list to (#247), which the filing end re-applies:
  // three per landed slice on a PRD PR. Absent on a payload written before it
  // was recorded, which is one capped at `MAX_FOLLOW_UPS`, and anything that is
  // not a whole number of at least that reads the same.
  const cap = record["cap"];
  // The ids of the carried entries a PRD PR's review ruled resolved (#495),
  // every round's so far. Absent where none was, which is every payload
  // before it existed and every regular pull request's. Anything that is not
  // an id is not one.
  const resolved = asArray(record["resolved"] ?? [], "resolved").filter(
    (id): id is string => typeof id === "string" && id !== "",
  );
  return {
    followUps,
    resolved,
    cap: typeof cap === "number" && Number.isInteger(cap) && cap >= MAX_FOLLOW_UPS ? cap : MAX_FOLLOW_UPS,
    dropped: count,
    moved:
      typeof moved === "number" && moved > 0 ? Math.min(Math.floor(moved), followUps.length) : 0,
    cut: typeof cut === "number" && cut > 0 ? Math.min(Math.floor(cut), count) : 0,
  };
};

/**
 * The payload, and nothing a reader can see.
 *
 * **Written on every review, including the one that recorded nothing**, where
 * it is the whole of what this contributes. That empty list is the
 * *retraction*, and it is why this is called unconditionally: the filing half
 * reads the latest list, so a round that recorded none has to be able to say
 * so. Without it a round 2 that found the out-of-scope defect fixed leaves
 * round 1's list standing as the newest, and the merge files a stub for work
 * already done.
 *
 * A review body has a hard ceiling (`REVIEW_BODY_LIMIT`) whose overflow is a
 * 422 that takes the review's threads down with it, so the bodies live here and
 * the visible group carries titles alone — and `renderReviewBody` measures the
 * whole and cuts this list's tail, never its moved prefix, where nothing else
 * it can shed is enough.
 *
 * `moved` is the length of the exempt prefix (`recordFollowUps`), carried so the
 * cap the filing end re-applies bites on the same half this one capped. Without
 * it that second cap — a belt at the end holding `issues: write` — would cut a
 * list of four back to three and file nothing for the moved finding this end
 * deliberately kept. The field is additive and the version stays `1`: a reader
 * that has never heard of it reads `0` and caps exactly as it does today, where
 * a bump would make it refuse the block and file nothing at all.
 *
 * `cut` is how much of `dropped` the body's size took rather than the cap
 * (#140), so the merge comment names the right cause for each. Additive on the
 * same terms as `moved`, and written only where it is not zero, so a body that
 * fits carries the payload it always did. `dropped` stays the sum: a reader
 * that has never heard of `cut` still accounts for every entry, if under the
 * cap's name.
 *
 * `cap` is the cap the list was held to (#247), three per landed slice, so
 * the filing end re-applies the one this end applied rather than its own.
 * Additive on the same terms: a reader that has never heard of it caps at
 * three, which is every regular pull request's cap anyway.
 *
 * `resolved` is the ids of the carried entries a PRD PR's review ruled
 * resolved (#495), every round's so far, so the next round leaves them out
 * although the older reviews it reads still list them. Additive on the same
 * terms, and written only where it is not empty: a reader that has never heard
 * of it reads `followUps`, which already leaves them out, so the filing end
 * files the same list either way.
 */
export const followUpsPayload = (
  kept: readonly FollowUp[],
  dropped: number,
  moved: number,
  cut = 0,
  cap: number = MAX_FOLLOW_UPS,
  resolved: readonly string[] = [],
): string =>
  `<!-- ${FOLLOW_UPS_MARKER} ${embeddableJson({
    version: FOLLOW_UPS_VERSION,
    dropped,
    moved,
    cap,
    ...(cut > 0 ? { cut } : {}),
    ...(resolved.length > 0 ? { resolved } : {}),
    followUps: kept,
  })} -->`;

/**
 * The visible half: one collapsed group in the body, shaped like every other
 * group in it (#109, decision 8 as the maintainer settled it).
 *
 * It used to be appended *after* the body, so it landed below the run link and
 * looked unlike everything above it — the shape a reader learns to skip. What
 * has not changed is what it is for: the opt-out has to be visible or it is not
 * an opt-out, and the question it asks an author (*do I want these filed?*) is
 * answered by the titles alone.
 *
 * Collapsed, and **not counted** on the `**Findings:**` line: that number is
 * what blocks this pull request, and a follow-up is by definition what does
 * not.
 *
 * `<code>` rather than backticks inside the `<summary>`, as `<b>` is used for
 * the group names: the summary line is HTML, and Markdown inside one is not
 * something to rely on for the sentence that teaches an author the opt-out.
 */
export const renderFollowUpsGroup = (
  kept: readonly FollowUp[],
  dropped: number,
  titles = true,
  cap: number = MAX_FOLLOW_UPS,
  carried = false,
): string | undefined => {
  if (kept.length === 0) return undefined;

  // Badged but **not reordered** — see `FollowUp.severity`. The order is the
  // reviewer's, the cap drops from the end of it, and the index into it is half
  // the key a filing run recognises its own work by.
  //
  // Without titles only where the body had to shed them to fit (#140), and the
  // sentence above the record says so; the payload still carries every one.
  const items = titles
    ? kept.map(
        (f) => `- ${severityBadge(f.severity)} **${oneLine(f.title)}** · \`${oneLine(f.location)}\`${narrowedMark(f)}`,
      )
    : ["_Titles left out to fit the review body; every one counted here is still filed on merge._"];

  // Said here as well as after the merge, because this is the half that is
  // actionable: it reaches the author while the pull request is still open and
  // raising the dropped finding by hand is still cheap.
  //
  // *Out-of-scope* is load-bearing since the list can be longer than the cap: a
  // moved finding is exempt (`recordFollowUps`), so a sentence claiming only
  // three entries are listed would be false above four and would name the wrong
  // population for the loss either way.
  //
  // Without titles nothing is listed, and what is kept may be fewer than the
  // cap once the body's size has cut some too (#140) — so that case says only
  // what the cap did, and leaves what the size did to the shed sentence.
  //
  // Where earlier rounds' entries lead the list (#247), the cap drops the
  // newest whatever their severity, and the sentence says that instead: the
  // order is not re-ranked, so "most serious" would be a claim about it that
  // no longer holds.
  const newest = dropped === 1 ? "the newest was" : `the ${dropped} newest were`;
  const truncation =
    dropped === 0
      ? []
      : [
          "",
          carried
            ? titles
              ? `Only ${cap} out-of-scope findings are listed, earlier rounds' first; ${newest} dropped by the cap, whatever their severity. Raise them here if they matter.`
              : `The cap keeps ${cap} out-of-scope findings, earlier rounds' first; ${newest} dropped by it, whatever their severity. Raise them here if they matter.`
            : titles
              ? `Only the ${cap} most serious out-of-scope findings are listed; ${dropped} more were dropped by the cap. Raise them here if they matter.`
              : `The cap keeps the ${cap} most serious out-of-scope findings; ${dropped} more were dropped by it. Raise them here if they matter.`,
        ];

  return [
    "<details>",
    `<summary><b>Follow-ups</b> (${kept.length}) · out of scope, each filed as its own issue on merge; remove <code>${FOLLOW_UPS_LABEL}</code> to skip</summary>`,
    "",
    ...items,
    ...truncation,
    "",
    "</details>",
  ].join("\n");
};

/** How the body names each status, in the order the summary counts them. */
const CRITERION_STATUS: readonly [CriterionResult["status"], string, string][] = [
  ["met", "Met", "met"],
  ["changed", "Changed", "changed"],
  ["unmet", "Unmet", "unmet"],
  ["unchecked", "Not checked", "not checked"],
];

/**
 * Where the criteria came from (#929), as the first line of their group: each
 * text and how many it gave, linked where the review was handed its link. The
 * review of #927 ruled on the one criterion of a later comment, of sixteen, and
 * nothing in its body said the list had shrunk.
 */
const criteriaSourcesLine = (sources: readonly CriteriaSource[]): string => {
  const named = sources.map(({ from, count, url }) => {
    const name = from === "body" ? "the issue's body" : "a comment";
    return `${url === undefined ? name : `[${name}](${url})`} (${count})`;
  });
  const listed = named.length < 2 ? named.join("") : `${named.slice(0, -1).join(", ")}, and ${named.at(-1) ?? ""}`;
  return `_Read from ${listed}._`;
};

/**
 * The linked issue's acceptance criteria, one line each with what the review
 * said (#214), or `undefined` where there are none, where the body says why
 * in a line instead (#435).
 *
 * In the issue's order rather than by status, because that is the order a
 * reader holding the issue checks them in. Expanded where any is not met: a
 * change or a gap is what a reader deciding whether to merge has to see, and
 * a list that is all *met* is the record's memory, folded like *Resolved*.
 *
 * An unmet one is also a finding, in *Open* with a thread to answer it on;
 * this list is the issue's view of the same pass, not a second count.
 */
export const renderCriteriaGroup = (
  criteria: readonly CriterionResult[],
  shorten = false,
  sources?: readonly CriteriaSource[],
): string | undefined => {
  if (criteria.length === 0) return undefined;
  const label = new Map(CRITERION_STATUS.map(([status, word]) => [status, word]));
  const counts = CRITERION_STATUS.map(([status, , word]) => ({
    word,
    count: criteria.filter((criterion) => criterion.status === status).length,
  }))
    .filter(({ count }) => count > 0)
    .map(({ word, count }) => `${count} ${word}`)
    .join(", ");
  const text = (value: string): string =>
    shorten ? shortened(oneLine(value), SHED_TITLE_LENGTH) : oneLine(value);
  const items = criteria.map(
    (criterion) =>
      `- **${label.get(criterion.status) ?? criterion.status}:** ${text(criterion.text)}` +
      (criterion.reason === undefined ? "" : ` · ${text(criterion.reason)}`),
  );
  const expanded = criteria.some((criterion) => criterion.status !== "met");
  return [
    `<details${expanded ? " open" : ""}>`,
    `<summary><b>Acceptance criteria</b> (${criteria.length}) · ${counts}</summary>`,
    "",
    ...(sources === undefined || sources.length === 0 ? [] : [criteriaSourcesLine(sources), ""]),
    ...items,
    "",
    "</details>",
  ].join("\n");
};

/**
 * Where a review was handed no criteria, the line that says why (#435), in the
 * group's place: a silent gap reads the same for an issue with none, a pull
 * request with no issue, and criteria under a heading the loop does not read.
 *
 * Never opening `<summary><b>Acceptance criteria</b>`, which `readCriteriaChanges`
 * reads back as a recorded group. The untrusted case suggests nothing to the
 * issue's author, since nothing they could write would be read; it tells a
 * maintainer instead, whose comment is read for criteria (#444).
 */
const criteriaNote = (found: CriteriaCase | undefined): string | undefined => {
  switch (found?.kind) {
    case "none in the issue":
      return `_No acceptance criteria found in #${found.issue}. To have each one checked, put them under a heading containing "Acceptance criteria", or write them as \`- [ ]\` items in the issue body._`;
    case "no linked issue":
      return "_No linked issue, so there are no acceptance criteria to check._";
    case "untrusted issue":
      return `_The text of #${found.issue} was not read, because of who opened it, so no acceptance criteria were checked. A maintainer can restate them in a comment on the issue, under a heading containing "Acceptance criteria"._`;
    default:
      return undefined;
  }
};

/** Why the since-the-brief check could not run, as the body says it. */
const SINCE_SKIPPED: Readonly<Record<SinceBriefSkip, (commit: string) => string>> = {
  "no section": () => "the brief has no *Where things are* section",
  "no read-at commit": () => "the brief's *Where things are* section names no commit it was read at",
  unresolved: (commit) => `the commit the brief says it was read at, \`${commit}\`, could not be found`,
  "not an ancestor": (commit) => `the commit the brief says it was read at, \`${commit}\`, is not on the base branch`,
  "no file found": (commit) => `no file the brief's *Where things are* names exists at \`${commit}\``,
  unreadable: () => "git could not read the commits since the commit the brief says it was read at",
};

/** The body's note where a slice round's earlier commits could not be listed. */
const BRANCH_UNREAD =
  "**Not listed:** this branch's commits before this slice, since where this slice starts on the PRD branch could not be read.";

const codeList = (words: readonly string[]): string => words.map((word) => `\`${word}\``).join(", ");

/**
 * What merged since the linked issue's brief was read (#541), beside the
 * *Acceptance criteria* group: the commits that touched the files its *Where
 * things are* names since the commit it was read at, and the review's ruling
 * on whether any changes what a criterion means. One line where the check
 * could not run, saying why, or where no commit touched them; `undefined`
 * where it was not asked, which is where the review was handed no criteria.
 *
 * The workflow's to lay out, so a commit the review ruled nothing on is still
 * listed, and a ruling it did not give is said. Not a record: nothing reads it
 * back.
 */
export const renderSinceBrief = (since: SinceBrief | undefined, shorten = false): string | undefined => {
  if (since === undefined) return undefined;
  if (since.kind === "not run") {
    const notFound =
      since.notFound === undefined || since.notFound.length === 0
        ? ""
        : ` (not found there: ${codeList(since.notFound)})`;
    return `_**Since the brief:** not checked, because ${SINCE_SKIPPED[since.reason](since.commit ?? "")}${notFound}._`;
  }
  const notes = [
    since.gone.length === 0 ? undefined : `**No longer at the base:** ${codeList(since.gone)}.`,
    since.notFound.length === 0 ? undefined : `**Not found at \`${since.commit}\`:** ${codeList(since.notFound)}.`,
    since.branchUnread === true ? BRANCH_UNREAD : undefined,
  ].filter((note) => note !== undefined);
  const files = `${since.files.length} ${since.files.length === 1 ? "file" : "files"}`;
  if (!sinceBriefListed(since)) {
    return [`_**Since the brief:** no commit since \`${since.commit}\` touched the ${files} its *Where things are* names._`, ...notes].join(
      "\n\n",
    );
  }
  const subject = (value: string): string => (shorten ? shortened(oneLine(value), SHED_TITLE_LENGTH) : oneLine(value));
  const group = (title: string, group: SinceCommits | undefined): string[] =>
    group === undefined || group.commits.length + group.more === 0
      ? []
      : [
          title,
          "",
          ...group.commits.map((c) => `- \`${c.sha.slice(0, 7)}\` ${subject(c.subject)}`),
          ...(group.more === 0 ? [] : [`- …and ${group.more} more.`]),
          "",
        ];
  const listed = since.onBase.commits.length + since.onBase.more + (since.onBranch === undefined ? 0 : since.onBranch.commits.length + since.onBranch.more);
  const ruling = since.ruling === undefined ? "_The review gave no ruling on these._" : `**Ruling:** ${oneLine(since.ruling)}`;
  return [
    "<details open>",
    `<summary><b>Since the brief</b> (${listed}) · commits since <code>${since.commit}</code> that touched the files it names</summary>`,
    "",
    `Files checked: ${codeList(since.files)}.`,
    "",
    ...group("On the base branch, newest first:", since.onBase),
    ...group("On this branch before this slice, newest first:", since.onBranch),
    ruling,
    ...notes.flatMap((note) => ["", note]),
    "",
    "</details>",
  ].join("\n");
};

/**
 * What the review's own test run left unrun (#543), after *Since the brief*
 * and before *Follow-ups*, on every review: the tests or suites exercising
 * the change that skipped for want of something in the environment, each
 * with its reason, or one line saying the run skipped none, that the review
 * ran no tests, or that it did not say. Its content, never its absence, says
 * whether anything went unchecked. Never shed; under `shorten` each entry is
 * cut as a commit subject is. Not a record: nothing reads it back.
 */
export const renderNotChecked = (notChecked: ReviewBodyHandOver["notChecked"], shorten = false): string => {
  const line = (text: string): string => `_**Not checked here:** ${text}_`;
  if (notChecked === undefined) return line("The review did not say whether it ran tests.");
  if (!notChecked.ranTests) return line("The review ran no tests.");
  const listed = notChecked.skipped.length + notChecked.more;
  if (listed === 0) return line("The review's own test run skipped nothing that exercises this change.");
  const cut = (value: string): string => (shorten ? shortened(oneLine(value), SHED_TITLE_LENGTH) : oneLine(value));
  return [
    "<details open>",
    `<summary><b>Not checked here</b> (${listed}) · tests exercising this change that the review's own run skipped</summary>`,
    "",
    ...notChecked.skipped.map((entry) => `- **${cut(entry.test)}**: ${cut(entry.reason)}`),
    ...(notChecked.more === 0 ? [] : [`- …and ${notChecked.more} more.`]),
    "",
    "</details>",
  ].join("\n");
};

/** A criterion a round's record says was not met as written: changed on purpose, or unmet. */
export interface CriterionChange {
  readonly status: "changed" | "unmet";
  /** The criterion and its reason, as the record's line gives them. */
  readonly line: string;
}

/**
 * The criteria a review body's *Acceptance criteria* group lists as changed or
 * unmet, read back out of what `renderCriteriaGroup` wrote (#247): the final
 * review collects each slice round's record from it. `undefined` where the body
 * has no such group, which is a round that was handed no criteria.
 *
 * Beside the renderer because the two are one format.
 */
export const readCriteriaChanges = (body: string): CriterionChange[] | undefined => {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("<summary><b>Acceptance criteria</b>"));
  if (start < 0) return undefined;
  const changes: CriterionChange[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("</details>")) break;
    const match = /^- \*\*(Changed|Unmet):\*\* (.*)$/.exec(line);
    if (match !== null) {
      changes.push({ status: match[1] === "Changed" ? "changed" : "unmet", line: match[2] ?? "" });
    }
  }
  return changes;
};

/**
 * The fix run's out-of-scope notes this review decided not to file, each with
 * the reason (#213). A note the loop posted ends as a filed issue or as a
 * decision not to file one, and this group is where the second is recorded:
 * on the pull request, while raising it by hand is still cheap, and in the body
 * that is the round's record.
 *
 * Collapsed like the follow-ups beside it: neither counts against the merge.
 */
export const renderDroppedNotesGroup = (dropped: readonly DroppedNote[]): string | undefined => {
  if (dropped.length === 0) return undefined;
  const items = dropped.map(
    (note) =>
      `- **${oneLine(note.title)}**${note.url === undefined ? "" : ` ([note](${note.url}))`}: ${oneLine(note.reason)}`,
  );
  return [
    "<details>",
    `<summary><b>Notes from <code>agent:fix</code> not filed</b> (${dropped.length}) · out of scope, and judged not worth an issue</summary>`,
    "",
    ...items,
    "",
    "</details>",
  ].join("\n");
};

/** The line a body carries where the skeptic pass did not run (#863). */
export const SKEPTIC_NOT_RUN =
  "_The skeptic pass did not run, so every finding above is posted as the review raised it._";

/**
 * What the skeptic pass did (#863): where it disproved any finding, each one
 * with its severity, title, anchor and the skeptic's reason, collapsed like
 * the dropped notes beside it, since none of them counts; where it failed, a
 * line saying so. Nothing where it is off, had no candidate, or dropped none.
 */
export const renderSkepticGroup = (skeptic: SkepticRecord | undefined): string | undefined => {
  if (skeptic === undefined) return undefined;
  if (skeptic.kind === "failed") return SKEPTIC_NOT_RUN;
  if (skeptic.disproved.length === 0) return undefined;
  const items = skeptic.disproved.map(
    (finding) => `- **${finding.severity}** · **${oneLine(finding.title)}** · \`${oneLine(finding.location)}\`: ${oneLine(finding.reason)}`,
  );
  return [
    "<details>",
    `<summary><b>Disproved by the skeptic</b> (${skeptic.disproved.length}) · not posted and not counted</summary>`,
    "",
    ...items,
    "",
    "</details>",
  ].join("\n");
};

/**
 * Both halves together, as a body carries them.
 *
 * The posted body composes the two separately — the group sits with the other
 * groups and the payload goes last, invisibly — so this is not how the review
 * is assembled. It is one call for "everything this run recorded", and having
 * it here is what keeps the *format* described once: a second rendering in the
 * runner would drift on the release that changes either half.
 */
export const renderFollowUpsBlock = (
  kept: readonly FollowUp[],
  dropped: number,
  moved: number,
  cap: number = MAX_FOLLOW_UPS,
  carried = false,
  resolved: readonly string[] = [],
): string => {
  const group = renderFollowUpsGroup(kept, dropped, true, cap, carried);
  const payload = followUpsPayload(kept, dropped, moved, 0, cap, resolved);
  return group === undefined ? payload : `${group}\n\n${payload}`;
};
