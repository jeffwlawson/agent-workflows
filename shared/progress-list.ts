import type { Verdict } from "./review-output.js";
import type { RoundCount, RoundCounts } from "./round-header.js";
import type { SliceRanges } from "./slice-ranges.js";
import { FINAL_REVIEW_MARK, PROGRESS_END, PROGRESS_START, STATUS_END, STATUS_START } from "./record.js";
import { spliceBlock } from "../engine/splice.js";

/**
 * The **progress list** in a PRD PR's body (PRD #222, #246): since #298 a
 * table, one row per sub-issue, saying where the chain is, with each slice's
 * reviews, fix rounds and diff, so a maintainer reads the chain's state off the
 * PRD PR rather than off closed issues or state labels. Like
 * the `Closes` block beside it, it is workflow-owned, between its own
 * markers, which the review's rewrite of the summary (#218) splices around
 * byte for byte.
 *
 * **Re-rendered from live state, never edited incrementally.** Every
 * `implement-prd` run that builds renders it as its round is asked for, and
 * `review:advance` renders and writes it for how a review's round ended, from
 * the data the review handed over.
 * The two jobs that run no toolchain and still write it, the gate showing a
 * slice building (#312) and the finishing run requesting the final review,
 * each rewrite one row in place to exactly what this renders, held equal by a
 * test. So each render is a pure function of the
 * sub-issues, the slice ranges, the head's verdict, what is running, the
 * finishing state and the rounds counted off the PRD PR, and a render from
 * unchanged state is byte for byte the one before it. The **status line** at
 * the top of the PRD PR's note is rendered from the same state, beside it.
 *
 * Its markers, the status line's and the final review's mark are record
 * strings, spelled in `shared/record.ts`.
 */

/** One of the parent's sub-issues, as the sub-issues API lists them. */
export interface ProgressSubIssue {
  readonly number: number;
  readonly title: string;
  readonly state: "OPEN" | "CLOSED";
}

/** Where one sub-issue is in the chain. */
export type SliceState =
  | "not started"
  | "building"
  | "in review"
  | "fixing"
  | "parked"
  | "approved"
  | "landed before upgrade";

/** Where the final review is, once it is requested. */
export type FinalReviewState = "in review" | "fixing" | "parked" | "approved";

export interface ProgressInputs {
  /** In the sub-issues API's order, which is execution order. No title is rendered. */
  readonly subIssues: readonly Pick<ProgressSubIssue, "number" | "state">[];
  /** `sliceRanges` over the PRD branch and the same sub-issues. */
  readonly ranges: SliceRanges;
  /**
   * The `agent-review` verdict on the PRD PR's head: an approval, any other
   * verdict, or none at all.
   */
  readonly verdict: "approval" | "other" | "none";
  /**
   * What is running on the chain: a build run building the sub-issue named,
   * which has no slice range yet, a review round on the PRD PR, or a fix
   * round a review started there.
   */
  readonly running:
    | { readonly kind: "build"; readonly subIssue: number }
    | { readonly kind: "review" }
    | { readonly kind: "fix" }
    | null;
  /** Whether the finishing run has requested the final review. */
  readonly finalReview: "not requested" | "requested";
  /**
   * The PRD PR's page, `…/pull/<n>`, which every diff link goes under. Absent
   * before the PRD PR is open, and the table links no diff.
   */
  readonly prUrl?: string | undefined;
  /**
   * Each slice's reviews and fix rounds, and the final review's, from
   * `roundCounts` (#298). Absent where they could not be read, and the table
   * says so in each cell rather than showing a count of none.
   */
  readonly rounds?: RoundCounts | undefined;
  /**
   * The findings open on the round that is current, the current slice's or the
   * final review's, where it is known: said beside its status where it is not
   * none.
   */
  readonly open?: number | undefined;
  /**
   * The minor findings the round that is current leaves recorded (#616),
   * where it is known: said beside its status where it is approved and there
   * are any, since an approval over minor findings is not one over nothing.
   */
  readonly minor?: number | undefined;
  /**
   * Where the round is parked because every open finding is maintainer-only
   * (#974), each one's title: the status line reads *Needs you* and names
   * them. Absent on every other ending.
   */
  readonly maintainerOnly?: readonly string[] | undefined;
}

/** What a round ended or stands on: running, or else the verdict's reading. */
const roundState = (inputs: ProgressInputs): FinalReviewState =>
  inputs.running?.kind === "review"
    ? "in review"
    : inputs.running?.kind === "fix"
      ? "fixing"
      : inputs.verdict === "approval"
        ? "approved"
        : "parked";

/**
 * Each sub-issue's state, in the list's order.
 *
 * - A sub-issue with a slice range that is not the latest is **approved**: the
 *   chain builds the next slice only on an approval.
 * - The latest one, the current slice, is **in review** while a round runs,
 *   **fixing** while a fix round it started runs, **approved** on an approval,
 *   and otherwise **parked**: waiting on a maintainer. Once the final review is
 *   requested every slice was approved, and what is running is that review,
 *   not the slice's.
 * - One with no range is **building** where a build run is building it,
 *   **landed before upgrade** where it is closed (a release before #222 closed
 *   each slice's sub-issue as it landed), and **not started** otherwise.
 *
 * "Landed before upgrade" is pre-upgrade compatibility, removable under #224
 * (#248), with its icon below.
 */
export const sliceStates = (inputs: ProgressInputs): { readonly subIssue: number; readonly state: SliceState }[] => {
  const current = inputs.ranges.current?.subIssue;
  const ranged = new Set(inputs.ranges.slices.filter((s) => s.range !== null).map((s) => s.subIssue));
  return inputs.subIssues.map(({ number, state }) => {
    const at = (s: SliceState): { readonly subIssue: number; readonly state: SliceState } => ({ subIssue: number, state: s });
    if (ranged.has(number)) {
      if (number !== current || inputs.finalReview === "requested") return at("approved");
      return at(roundState(inputs));
    }
    if (inputs.running?.kind === "build" && inputs.running.subIssue === number) return at("building");
    return at(state === "CLOSED" ? "landed before upgrade" : "not started");
  });
};

const ICON: Readonly<Record<SliceState, string>> = {
  "not started": "⏳",
  building: "🔨",
  "in review": "🔍",
  fixing: "🔧",
  parked: "⏸️",
  approved: "✅",
  "landed before upgrade": "☑️",
};

const capitalised = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** A full commit id, as opposed to a stand-in for commits not made yet. */
const isSha = (sha: string | null | undefined): sha is string => sha !== null && sha !== undefined && /^[0-9a-f]{7,64}$/.test(sha);

/** Where a count could not be read, or is of nothing that has happened. */
const UNKNOWN = "–";

/**
 * A state's cell: its icon and word, and the open findings where the state is
 * waiting on them and there are any. An approved round has none open, and
 * says how many minor findings it recorded where it recorded any (#616).
 */
const statusCell = (state: SliceState, open: number | undefined, minor?: number): string =>
  `${ICON[state]} ${capitalised(state)}${
    (state === "parked" || state === "fixing") && open !== undefined && open > 0 ? ` · ${open} open` : ""
  }${state === "approved" && minor !== undefined && minor > 0 ? ` · ${minor} minor` : ""}`;

const countCells = (count: RoundCount | undefined): [string, string] =>
  count === undefined
    ? [UNKNOWN, UNKNOWN]
    : [count.latestReview === undefined ? String(count.reviews) : `[${count.reviews}](${count.latestReview})`, String(count.fixes)];

/** The final review's row, as it closes the table. */
const finalRow = (state: FinalReviewState, inputs: Pick<ProgressInputs, "prUrl" | "rounds" | "open" | "minor">): string => {
  const [reviews, fixes] = countCells(inputs.rounds?.final);
  const diff = inputs.prUrl === undefined ? UNKNOWN : `[all](${inputs.prUrl}/files)`;
  return `| Final review | ${statusCell(state, inputs.open, inputs.minor)} | ${reviews} | ${fixes} | ${diff} |`;
};

/**
 * The lines the finishing run adds when it requests the final review: the
 * final review's row, in review with no round yet, and the mark. Exactly what
 * `renderProgressList` renders for that state below the slices, so
 * `implement-prd:publish`, which reads no rounds on that run, writes them in
 * front of the end marker of the list the last slice's round left, and the
 * result is the render. No `prUrl` links no diff, as the table does.
 */
export const finalReviewRequestedLines = (prUrl: string | undefined): string =>
  `${finalRow("in review", { prUrl, rounds: { slices: {}, final: { reviews: 0, fixes: 0 }, all: { reviews: 0, fixes: 0 } } })}\n${FINAL_REVIEW_MARK}\n`;

/** A slice's row up to its status cell: its position from 1 and its sub-issue, which name the row. */
const rowPrefix = (position: number, subIssue: number): string => `| ${position} · #${subIssue} |`;

/**
 * The progress table, markers and all: the block a PRD PR's body carries
 * (#298). One row per sub-issue: its status, with the findings open where it
 * waits on them; its reviews, linking the latest; the fix rounds run, automatic
 * or added by hand; and a diff of its slice range alone. The final review has a
 * row of its own once it is requested, with a diff of the whole pull request.
 *
 * No title beside a reference: GitHub renders `#N` with its title already.
 */
export const renderProgressList = (inputs: ProgressInputs): string => {
  const ranges = new Map(inputs.ranges.slices.map((s) => [s.subIssue, s.range]));
  const current = inputs.ranges.current?.subIssue;
  const rows = sliceStates(inputs).map(({ subIssue, state }, i) => {
    const range = ranges.get(subIssue) ?? null;
    const isCurrent = subIssue === current && inputs.finalReview !== "requested";
    const count = inputs.rounds === undefined ? undefined : (inputs.rounds.slices[subIssue] ?? { reviews: 0, fixes: 0 });
    const [reviews, fixes] = range === null ? [UNKNOWN, UNKNOWN] : countCells(count);
    const last = range?.commits.at(-1);
    const diff =
      inputs.prUrl !== undefined && isSha(range?.base) && isSha(last) ? `[diff](${inputs.prUrl}/files/${range?.base}..${last})` : UNKNOWN;
    return `${rowPrefix(i + 1, subIssue)} ${statusCell(state, isCurrent ? inputs.open : undefined, isCurrent ? inputs.minor : undefined)} | ${reviews} | ${fixes} | ${diff} |`;
  });
  const final =
    inputs.finalReview === "requested" ? [finalRow(roundState(inputs), inputs), FINAL_REVIEW_MARK] : [];
  return [
    PROGRESS_START,
    "## Progress",
    "",
    "| Slice | Status | Reviews | Fixes | Diff |",
    "|---|---|---|---|---|",
    ...rows,
    ...final,
    PROGRESS_END,
  ].join("\n");
};

const findings = (open: number | undefined): string | undefined =>
  open === undefined || open === 0 ? undefined : `${open} ${open === 1 ? "finding" : "findings"} open`;

/**
 * The findings a maintainer is handed (#974), by title, each in quotes and one
 * line, as the *Needs you* status line names them.
 */
const named = (titles: readonly string[]): string => titles.map((title) => `“${title.replace(/\s+/g, " ").trim()}”`).join(", ");

/** The *Needs you* status line's opening, where every open finding is maintainer-only (#974). */
const NEEDS_YOU = "**👤 Needs you:**";

/** How many minor findings an approval recorded (#616), or nothing where it recorded none. */
const minorRecorded = (minor: number | undefined): string =>
  minor === undefined || minor === 0 ? "" : ` · ${minor} minor ${minor === 1 ? "finding" : "findings"} recorded`;

/** The status line for the state given, without its markers. */
export const renderPrdStatus = (inputs: ProgressInputs): string => {
  const n = inputs.subIssues.length;
  const open = findings(inputs.open);
  if (inputs.finalReview === "requested") {
    const state = roundState(inputs);
    const seeIt = inputs.rounds?.final.latestReview;
    const link = seeIt === undefined ? "" : ` [See it](${seeIt})`;
    if (state === "in review") return `**🔍 Final review of all ${n} slices**`;
    if (state === "approved") {
      return inputs.minor === undefined || inputs.minor === 0
        ? `**✅ Final review approved:** ready for you to merge.${link}`
        : `**✅ Final review approved:** ready for you to merge, with ${inputs.minor} minor ${inputs.minor === 1 ? "finding" : "findings"} recorded.${link}`;
    }
    if (state === "parked" && inputs.maintainerOnly !== undefined && inputs.maintainerOnly.length > 0) {
      return `${NEEDS_YOU} the final review's open findings need a step only you can take: ${named(inputs.maintainerOnly)}.${link}`;
    }
    const word = state === "fixing" ? "🔧 Final review fixing" : "⏸️ Final review parked";
    return `**${word}:** ${open ?? "no findings open"}.${link}`;
  }
  const building = inputs.running?.kind === "build" ? inputs.running.subIssue : undefined;
  if (building !== undefined) {
    return buildingStatus({ position: inputs.subIssues.findIndex((s) => s.number === building) + 1, subIssue: building, total: n });
  }
  const current = inputs.ranges.current;
  if (current === null) return `**${ICON["not started"]} Not started**`;
  const state = sliceStates(inputs).find((s) => s.subIssue === current.subIssue)?.state ?? "parked";
  const slice = `slice ${current.k} of ${n}`;
  const seeIt = inputs.rounds?.slices[current.subIssue]?.latestReview;
  const link = seeIt === undefined ? "" : ` [See it](${seeIt})`;
  if (state === "in review") return `**🔍 Reviewing ${slice}** · #${current.subIssue}`;
  if (state === "approved") return `**✅ ${capitalised(slice)} approved** · #${current.subIssue}${minorRecorded(inputs.minor)}`;
  if (state === "parked" && inputs.maintainerOnly !== undefined && inputs.maintainerOnly.length > 0) {
    return `${NEEDS_YOU} ${slice} · #${current.subIssue} · its open findings need a step only you can take: ${named(inputs.maintainerOnly)}.${link}`;
  }
  const word = state === "fixing" ? `🔧 Fixing ${slice}` : `⏸️ ${capitalised(slice)} parked`;
  return `**${word}** · #${current.subIssue}${open === undefined ? "" : ` · ${open}`}.${link}`;
};

/** A slice a build run is building: where it sits in the list, its sub-issue, and how many the PRD has. */
export interface BuildingSlice {
  readonly position: number;
  readonly subIssue: number;
  readonly total: number;
}

/** The status line while `slice` is building, without its markers. */
const buildingStatus = (slice: BuildingSlice): string =>
  `**${ICON.building} Building slice ${slice.position} of ${slice.total}** · #${slice.subIssue}`;

/**
 * What showing `slice` building does to a PRD PR's body (#312): its row in the
 * progress list, and the status line, rewritten to what `renderProgressList`
 * and `renderPrdStatus` render with the slice building. Built from the slice
 * alone, because a slice with no range has no counts and no diff, so its row
 * is the same whatever the rest of the table says; that is what lets
 * `implement-prd:gate`, which reads no branch, write it.
 *
 * `half` for half a list, or two, and `no row` for a list with no row, or two,
 * for the slice: each is left alone, since which text is the loop's is not a
 * guess to make. `none` for a body with no list. Otherwise `write`, with the
 * new body, its status line rewritten only where it carries exactly one.
 */
export const showBuilding = (
  body: string,
  slice: BuildingSlice,
): { readonly kind: "half" | "none" | "no row" } | { readonly kind: "write"; readonly body: string } => {
  const list = blockIn(body, PROGRESS_START, PROGRESS_END);
  if (list === undefined) return { kind: "half" };
  if (list === null) return { kind: "none" };
  const prefix = rowPrefix(slice.position, slice.subIssue);
  const lines = list.split("\n");
  if (lines.filter((line) => line.startsWith(prefix)).length !== 1) return { kind: "no row" };
  const row = `${prefix} ${statusCell("building", undefined)} | ${UNKNOWN} | ${UNKNOWN} | ${UNKNOWN} |`;
  const progressed = spliceProgressList(body, lines.map((line) => (line.startsWith(prefix) ? row : line)).join("\n")) ?? body;
  if (typeof blockIn(progressed, STATUS_START, STATUS_END) !== "string") return { kind: "write", body: progressed };
  return { kind: "write", body: spliceStatus(progressed, statusBlock(buildingStatus(slice))) ?? progressed };
};

/**
 * The one block between `start` and `end` in `body`, markers and all: `null`
 * where it has neither marker, and undefined for half a block, or two, by
 * `spliceBlock`'s rule.
 */
const blockIn = (body: string, start: string, end: string): string | null | undefined => {
  const starts = body.split(start);
  const ends = body.split(end);
  if (starts.length === 1 && ends.length === 1) return null;
  const inside = (starts[1] ?? "").split(end);
  if (starts.length !== 2 || ends.length !== 2 || inside.length !== 2) return undefined;
  return `${start}${inside[0] ?? ""}${end}`;
};

/**
 * A regular pull request's status line (#298), as its review leaves it: ready
 * for a human on an approval, fixing where a fix round starts, and parked on
 * a human otherwise, linking the review. The opening run writes the first one,
 * and every review rewrites it.
 */
export const renderPrStatus = (review: {
  readonly verdict: Verdict;
  readonly startsFixRound: boolean;
  readonly open: number;
  /** The minor findings the review leaves recorded (#616); absent is none. */
  readonly minor?: number | undefined;
  /**
   * Where every open finding is maintainer-only (#974), each one's title: no
   * round starts, and the line hands them to the maintainer by name.
   */
  readonly maintainerOnly?: readonly string[] | undefined;
  /** The review, once posted, or the slot the posting job puts its link in. */
  readonly review: string;
}): string => {
  const link = `[See it](${review.review})`;
  if (review.verdict === "changes recommended" && !review.startsFixRound && review.maintainerOnly !== undefined && review.maintainerOnly.length > 0) {
    return `${NEEDS_YOU} the open findings need a step only you can take: ${named(review.maintainerOnly)}. ${link}`;
  }
  if (review.verdict === "approval recommended") {
    const minor = review.minor ?? 0;
    return minor === 0
      ? `**✅ Ready for you:** the review recommends approval. ${link}`
      : `**✅ Ready for you:** the review recommends approval, with ${minor} minor ${minor === 1 ? "finding" : "findings"} recorded. ${link}`;
  }
  if (review.verdict === "needs a closer look") return `**⏸️ Parked:** the review needs a closer look. ${link}`;
  const open = findings(review.open) ?? "no findings open";
  return review.startsFixRound ? `**🔧 Fixing:** ${open}. ${link}` : `**⏸️ Parked:** ${open}. ${link}`;
};

/**
 * A regular pull request's status line where a fix round hands it back
 * (#159, #919): the round pushed nothing and noted nothing, so no review
 * follows to rewrite the review's "Fixing", and the pull request is parked on
 * its human. Rendered from data alone: how many findings are still open, the
 * unresolved threads a review opened (a fix resolves none, #111), and the
 * comment the round posted saying why and the ways on (#973), where it posted
 * one; written without a link where it did not.
 */
export const renderHandBackStatus = (round: { readonly open: number; readonly comment: string | undefined }): string => {
  const said = `**⏸️ Parked:** the fix round changed no code; ${findings(round.open) ?? "no findings open"}.`;
  return round.comment === undefined ? said : `${said} [See why](${round.comment})`;
};

/** The status line a pull request opens with, before its first review. */
export const OPENING_STATUS = "**🔍 In review:** waiting for its first review.";

/**
 * The status line between its markers: the block a pull request's note opens
 * with. Each marker on a quoted line of its own, since the block sits in the
 * note's `> [!NOTE]` quote: a line that *starts* `<!--` opens a raw HTML block
 * in GitHub's markdown, so a marker in front of the status on one line left
 * its bold and its `[See it]` link printed as literal text.
 */
export const statusBlock = (line: string): string => `${STATUS_START}\n> ${line}\n> ${STATUS_END}`;

/**
 * `body` with its status line replaced by `block`. A body with none is left as
 * it is: the line belongs at the top of the note the opening run wrote, and
 * appended anywhere else it would be a second note. Undefined for half a line,
 * or two, by the progress list's rule. The workflows' copies are held to this
 * one by a test.
 */
export const spliceStatus = (body: string, block: string): string | undefined =>
  spliceBlock(body, { start: STATUS_START, end: STATUS_END }, block, "leave");

/**
 * `body` with its progress list replaced by `block`, or `block` appended to a
 * body that has none. Undefined for half a list, or two: which marker is the
 * real one is where a maintainer's text ends, and that is not a guess to make.
 * The same rule the summary's splice keeps (#218), and the workflows' copies
 * are held to this one by a test.
 */
export const spliceProgressList = (body: string, block: string): string | undefined =>
  spliceBlock(body, { start: PROGRESS_START, end: PROGRESS_END }, block, "append");

/**
 * How a review round on the PRD PR can leave the chain, as `review:advance`
 * tells them apart: on an approval, parked on any other ending, or still
 * running because the verdict started a fix round.
 */
export type RoundEnding = "approved" | "parked" | "running";

/** What a review knows of its own round as it renders the list for each ending. */
export interface RoundEnd {
  /** The reviews and fix rounds before this review, where they could be read. */
  readonly rounds?: RoundCounts | undefined;
  /** The posted review, or the pull request where none was posted. */
  readonly review: string;
  /** The findings open as this review leaves them. */
  readonly open: number;
  /** The minor findings it leaves recorded (#616); absent is none. */
  readonly minor?: number | undefined;
  /** Where every open finding is maintainer-only (#974), each one's title, for the parked status line. */
  readonly maintainerOnly?: readonly string[] | undefined;
  readonly prUrl?: string | undefined;
}

/** `count` with one more review, this one, and `fixes` more fix rounds. */
const plusThisReview = (count: RoundCount | undefined, review: string, fixes: number): RoundCount => ({
  reviews: (count?.reviews ?? 0) + 1,
  latestReview: review,
  fixes: (count?.fixes ?? 0) + fixes,
});

/**
 * The progress table and the status line for each way a round can end,
 * rendered by `review:advance`, the one that knows how the round ended, from
 * the PRD branch and the rounds the review read while it held the token.
 *
 * The round's own scope, the current slice or the final review, counts this
 * review and links it; the ending that starts a fix round counts that round
 * too, since the table then shows it fixing.
 */
export const progressAtRoundEnd = (
  branch: Pick<ProgressInputs, "subIssues" | "ranges" | "finalReview">,
  end: RoundEnd,
): Readonly<Record<RoundEnding, { readonly progress: string; readonly status: string }>> => {
  const counted = (fixes: number): RoundCounts | undefined => {
    const rounds = end.rounds;
    if (rounds === undefined) return undefined;
    if (branch.finalReview === "requested") return { ...rounds, final: plusThisReview(rounds.final, end.review, fixes) };
    const current = branch.ranges.current?.subIssue;
    if (current === undefined) return rounds;
    return { ...rounds, slices: { ...rounds.slices, [current]: plusThisReview(rounds.slices[current], end.review, fixes) } };
  };
  const at = (
    verdict: ProgressInputs["verdict"],
    running: ProgressInputs["running"],
    fixes: number,
  ): { readonly progress: string; readonly status: string } => {
    const inputs: ProgressInputs = {
      ...branch,
      verdict,
      running,
      prUrl: end.prUrl,
      rounds: counted(fixes),
      open: end.open,
      ...(end.minor === undefined || end.minor === 0 ? {} : { minor: end.minor }),
      // Only where it parks (#974): a round that runs or approves hands nothing over.
      ...(end.maintainerOnly === undefined || verdict !== "other" || running !== null ? {} : { maintainerOnly: end.maintainerOnly }),
    };
    return { progress: renderProgressList(inputs), status: statusBlock(renderPrdStatus(inputs)) };
  };
  return {
    approved: at("approval", null, 0),
    parked: at("other", null, 0),
    running: at("other", { kind: "fix" }, 1),
  };
};
