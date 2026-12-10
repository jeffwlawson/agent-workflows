import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import {
  fail,
  readInputs,
  readLoopAccounts,
  scrubGitHubTokens,
  sh,
  writers,
} from "../shared/common.js";
import { agentSandbox, claudeAgent, runWithExtraction, usageLedger } from "../shared/agent.js";
import { RUNNERS } from "../shared/contract.js";
import { applyCriteriaRulings, renderCriteriaForReview } from "./acceptance-criteria.js";
import { applyNoteRulings, renderNotesForReview } from "../shared/fix-notes.js";
import { fetchReviews } from "../shared/follow-up-filing.js";
import { earlierFollowUps } from "../shared/follow-up-plan.js";
import { describeUnreadable } from "../shared/pr-feedback.js";
import {
  firstLine,
  parkReasonOf,
  readPrdBranch,
  readSliceRound,
  renderFinalReviewBrief,
  renderSliceRoundBrief,
  roundName,
  sliceCriteria,
  sliceRedTests,
  type ParkFinding,
  type ParkRound,
  type PrdBranch,
  type PrdRound,
  type SliceCriteria,
} from "../shared/prd-round.js";
import { currentSummary, renderSummarySection, summaryDue } from "./pr-summary.js";
import {
  describeRedCheck,
  evidenceCheck,
  readRedCheck,
  redTestsRecord,
  renderRedCheck,
  renderRedCheckForFinal,
  type SliceRedTests,
} from "../shared/red-check.js";
import { prdBranchParent } from "../shared/record.js";
import { baseRulesLogLine, readBaseRules, renderBaseRulesForReview } from "./base-rules.js";
import { fetchPullRequestContext } from "./review-context.js";
import { readPromptDiff, renderDiffScope, scopedSize } from "./review-diff.js";
import { checkSinceBrief, renderSinceBriefForReview } from "./since-brief.js";
import { skepticDiff, skepticOutputSchema, skepticPass, skepticTimeLimitMs } from "./skeptic.js";
import {
  findingsHandOver,
  isPreviouslyMissed,
  pathErrorNote,
  pathErrors,
  placeFindings,
  type Severity,
} from "../shared/review-findings.js";
import {
  countFixBeforeMerge,
  dedupeFollowUps,
  deriveVerdict,
  followUpsCap,
  MAX_FOLLOW_UPS,
  carriedMinor as carriedAsMinor,
  placeByThreshold,
  recordFollowUps,
  type EarlierFollowUps,
  reviewBodyHandOver,
  reviewOutputSchema,
  type CiResult,
  type FixRounds,
  type SinceBrief,
} from "../shared/review-output.js";
import {
  describeHistory,
  fixRoundProgress,
  readReviewHistory,
} from "./review-round.js";
import {
  renderCarriedFindings,
  renderSettledFindings,
  verifyCarried,
  type CarriedFinding,
  type ResolutionReason,
} from "../shared/review-verification.js";
import {
  readRoundRecord,
  reviewHeader,
  reviewNumber,
  roundCounts,
  type RoundCounts,
  type RoundScope,
} from "../shared/round-header.js";
import type {
  ParkHandOver,
  ProgressHandOver,
  PrSummary,
  PrSummaryText,
  ReviewBody,
  ThreadResolutions,
  VerdictHandOver,
} from "./hand-over.js";

/** When the runner started, from which the skeptic pass's time limit is counted where the job's clock is not handed over (#863). */
const STARTED = Date.now();
const INPUTS = readInputs(RUNNERS["review"].inputs);
/** Chosen at start, so a sandbox that cannot run the agent stops the run before any of its work. */
const SANDBOX = agentSandbox(INPUTS);
const LOOP_ACCOUNTS = readLoopAccounts(INPUTS.AGENT_LOOP_LOGINS);
const { writeJson, writeText } = writers(RUNNERS["review"].outputs);
/** What the agent spent, pass by pass (#637). */
const USAGE = usageLedger((usage) => writeJson("usage.json", usage));

const PR_NUMBER = INPUTS.PR_NUMBER;
const BRANCH = INPUTS.BRANCH;
const BASE_REF = INPUTS.BASE_REF;

/**
 * The repository's fix threshold, `AGENT_FIX_MIN_SEVERITY`, as `review:gate`
 * settled it (#616): where every finding open on the pull request is below
 * it, none is threaded, each is recorded as a minor finding, and the review
 * approves on green checks.
 */
const THRESHOLD: Severity = INPUTS.FIX_MIN_SEVERITY;

/**
 * The PRD this pull request delivers, when its head is a PRD branch:
 * `agent/prd-<parent>-<slug>`, the name `implement-prd` gives it. Every slice of
 * the PRD is built on that branch and reviewed on this pull request, one
 * **slice round** at a time, and then, where more than one slice landed, once
 * more as the **final review** (PRD #222).
 */
const prdParent = prdBranchParent(BRANCH)?.toString();

/**
 * Which round of a PRD PR this is, as the workflow decided it from the final
 * review's mark in the PRD PR's body before this process started: `final`, or
 * a slice round. Decided there rather than here so that a run which fails
 * before it gets this far still knows which round it was.
 */
const FINAL_REVIEW = INPUTS.ROUND === "final";

/**
 * What kind of pull request the reviewer is reading. An ordinary one is the
 * whole change; a PRD PR's slice round is one slice of it, bounded by that
 * slice's commits; its final review is every slice together.
 */
const pullRequestKind = (round: PrdRound | undefined): string =>
  round === undefined
    ? `An ordinary pull request into \`${BASE_REF}\`. Review the whole change.`
    : round.kind === "final"
      ? renderFinalReviewBrief(round.parent, BRANCH, BASE_REF)
      : renderSliceRoundBrief(round, BRANCH, BASE_REF);

/**
 * Results of the PR's other checks, gathered by the workflow after waiting for
 * them to finish. This is the only evidence in the prompt that comes from
 * *outside* the repo's own assumptions — the diff, the issue and the tests all
 * encode what the team already believes, whereas a check that compares the
 * code against real-world inputs does not. Absent (or timed out) it
 * degrades to a note; it never blocks the review.
 */
const readCiStatus = (): string => {
  const file = INPUTS.CI_STATUS_FILE;
  if (!file) return "(CI results were not collected for this run.)";
  try {
    return fs.readFileSync(file, "utf8").trim() || "(no other checks reported.)";
  } catch {
    return "(CI results were not available.)";
  }
};

/**
 * The same checks as one word, written by the same workflow step — and the
 * half of the verdict that is not the agent's to decide.
 *
 * Deliberately not read out of the prose above: that file is evidence for the
 * agent, and a derivation that parsed it would be a second description of a
 * format written two steps away. Anything this cannot read is `unknown`, which
 * the derivation treats as "not green" — a review that could not see the checks
 * is not one that can recommend approving a pull request.
 */
const readCiResult = (): CiResult => {
  const file = INPUTS.CI_RESULT_FILE;
  if (!file) return "unknown";
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    return value === "green" || value === "red" ? value : "unknown";
  } catch {
    return "unknown";
  }
};

/**
 * Whether the workflow will start a fix round itself if this review recommends
 * changes (#201): what `review:budget` decided from the
 * repository's budget, the rounds spent against it and the PAT. The rounds
 * are this pull request's, or on a PRD PR this round's (#331).
 * None of those is readable here once the token is gone, and the job that adds
 * `agent:fix` selects on the field this decides, so the step's one answer is
 * taken rather than a second one worked out.
 *
 * Absent is off: a run that could not say must not claim a fix round started.
 */
const willAutoFix = (): boolean => INPUTS.AUTO_FIX === "true";

/**
 * The budget and the rounds spent against it, where the same step could count
 * them, for the stop a spent budget records. Anything unreadable is left out,
 * and the row records no stop.
 */
const fixRounds = (): FixRounds | undefined => {
  const count = (value: string): number | undefined => (/^[0-9]+$/.test(value) ? Number(value) : undefined);
  const spent = count(INPUTS.FIX_ROUNDS_SPENT);
  const budget = count(INPUTS.FIX_ROUND_BUDGET);
  return spent === undefined || budget === undefined ? undefined : { spent, budget };
};

/** Off a PRD PR, the brief's follow-ups section is the ordinary one. */
const NOT_CARRIED =
  "(None. `followUps` is a complete restatement every round on this pull request, so re-record the entries an earlier round listed that are still true.)";

try {
  // On a PRD PR, which round this is, read while the token is still in hand.
  // A slice round reads its slice off the PRD branch's history, and is handed
  // that slice's sub-issue as its linked issue: the PRD PR's body closes the
  // parent and every sub-issue, and what this round checks is one of them.
  const round: PrdRound | undefined =
    prdParent === undefined
      ? undefined
      : FINAL_REVIEW
        ? { kind: "final", parent: prdParent }
        : readSliceRound(INPUTS.GH_REPO, prdParent, BASE_REF);
  console.log(`Round: ${round === undefined ? "an ordinary pull request" : roundName(round)}.`);
  const subIssue = round?.kind === "slice" ? round.slice?.subIssue : undefined;
  const context = fetchPullRequestContext(INPUTS.GH_REPO, PR_NUMBER, BASE_REF, LOOP_ACCOUNTS, subIssue === undefined ? undefined : String(subIssue));

  // The linked issue's acceptance criteria, which this review rules on one by
  // one (#214): on a slice round, its sub-issue's. Not on the final review,
  // whose linked issue is the PRD: each slice was held to its own sub-issue's
  // criteria in its own round, and a PRD's checklist (often its slices) is not
  // this pass's.
  const criteria = round?.kind === "final" ? [] : context.criteria;
  console.log(`Acceptance criteria handed to the review: ${criteria.length}.`);
  if (criteria.length > 0) {
    // Which text each run came from (#929): a list that shrank to one comment's shows here and in the body.
    const from = context.criteriaSources.map((source) => `${source.count} from ${source.from === "body" ? "the body" : (source.url ?? "a comment")}`);
    console.log(`Read from: ${from.join(", ")}.`);
  }

  // What the verdicts already on this pull request say about this review,
  // read off the repository before the token goes (#202). Whether it follows a
  // fix round changes what the agent is asked to do (verify that the last
  // round's findings landed) and what the derivation may conclude: the early
  // stop judges that round, which is the half that is not the agent's.
  // A fix round that pushed nothing but left a note asked for this review as
  // well (#213), and is one the early stop judges like any other.
  const history = readReviewHistory(INPUTS.GH_REPO, PR_NUMBER, LOOP_ACCOUNTS, context.fixNotes.length > 0);
  console.log(
    `Follows a fix round: ${history.afterFixRound ? "yes" : "no"}${history.unreadable === undefined ? "" : `, assumed because ${history.unreadable}`}.`,
  );

  // The diff the prompt carries (#641): on a verification pass, what changed
  // since the last review, with the rest of the diff on disk; on a slice
  // round, the slice's own change (#341). Placement below still reads the
  // whole pull request's `diffLines`.
  const promptDiff = readPromptDiff(history, round, BASE_REF, context.diff, context.diffLines.keys());
  console.log(
    promptDiff.kind === "since"
      ? `Prompt diff: scoped to the commits since ${promptDiff.reviewedHead.slice(0, 7)}, ${scopedSize(promptDiff)} bytes of the pull request's ${context.diff.length}.`
      : promptDiff.kind === "slice"
        ? `Prompt diff: ${promptDiff.slice}'s own, ${promptDiff.diff.length} bytes, against the whole pull request's ${context.diff.length}.`
        : promptDiff.kind === "unreadable" || promptDiff.kind === "slice-whole"
          ? `Prompt diff: the whole pull request's, ${context.diff.length} bytes, because ${promptDiff.reason}.`
          : promptDiff.scopedSize !== undefined
            ? `Prompt diff: the whole pull request's, ${context.diff.length} bytes, because the scoped form would be ${promptDiff.scopedSize} bytes.`
            : `Prompt diff: the whole pull request's, ${context.diff.length} bytes.`,
  );

  // A review proceeds on what survived a partial answer — but says so twice:
  // here, for whoever reads the run, and in the discussion the agent is handed.
  // An unreadable selection that is only *absent* is indistinguishable from a
  // PR nobody has commented on (#76).
  if (context.unreadableFeedback.length > 0) {
    console.log(
      `Feedback selections that could not be read: ${describeUnreadable(context.unreadableFeedback)}`,
    );
  }

  // The head this review reads, and whether the title and the summary block
  // are rewritten by it (#218): only where anything was pushed since the
  // summary was last written, which the block records itself.
  // The final review writes them however little was pushed (#247): the last
  // slice round wrote them at this same head, about one slice.
  //
  // A slice round of a PRD of more than one slice writes neither (#298): the
  // PRD PR's summary is the final review's, and holds its placeholder until
  // then. A PRD of one slice has no final review, so its round writes them.
  const headSha = sh("git rev-parse HEAD").trim();
  const final = round?.kind === "final";
  const sliceOfMany = round?.kind === "slice" && (round.slice?.n ?? 2) > 1;
  const writesSummary = !sliceOfMany && summaryDue(context.prBody, headSha, final);
  console.log(
    `Title and summary: ${
      sliceOfMany
        ? "left for the final review, since this is a slice round of a PRD of more than one slice"
        : !writesSummary
        ? "left as they are, since nothing was pushed after the summary was last written"
        : final
          ? "rewritten with the PRD's sections, since this is the final review"
          : "rewritten, since something was pushed after the summary was last written"
    }.`,
  );

  // The red check's report (#232), where the caller configured the check: the
  // `red-check` job's artifact, downloaded beside the CI evidence. Whether it is
  // configured is the workflow's to say, since a check that is off and one
  // whose report was lost both leave no file, and only the second is unknown.
  const redCheck = readRedCheck(INPUTS.RED_CHECK_CONFIGURED === "true", INPUTS.RED_CHECK_FILE);
  console.log(`Red check: ${describeRedCheck(redCheck)}.`);

  // What every earlier review on this pull request recorded in its follow-ups
  // payload, read while the token is in hand. On a PRD PR every round's is
  // carried forward (#247); on any pull request the minor findings are
  // (#616), from the newest review that recorded its list, since each
  // review carries the ones before it.
  const reviews = fetchReviews(INPUTS.GH_REPO, PR_NUMBER);
  const earlier = earlierFollowUps(reviews, LOOP_ACCOUNTS);
  for (const skipped of earlier.skipped) {
    console.log(`::warning::Follow-ups not carried forward from ${skipped}.`);
  }
  const carriedMinor = new Set(
    (round === undefined ? (earlier.carried.at(-1)?.minor ?? []) : earlier.carried.flatMap((e) => e.minor ?? [])).flatMap((entry) =>
      entry.id === undefined ? [] : [entry.id],
    ),
  );

  // A thread an earlier review resolved as minor (#616) and GitHub did not
  // close, or whose finding an earlier review already recorded as minor, is
  // not open: it is a minor finding, carried by its id. Its resolve is
  // retried, replying only where the reply did not land, and it is handed to
  // nothing that rules on what is open.
  const pendingMinor = context.carriedFindings.filter((f) => f.closedAs === "MINOR" || carriedMinor.has(f.id));
  const carriedFindings = context.carriedFindings.filter((f) => !pendingMinor.includes(f));
  if (pendingMinor.length > 0) {
    console.log(`Threads already recorded as minor findings, their resolve retried: ${pendingMinor.length}.`);
  }

  // What `review:advance` parks the chain with (PRD #222), as data (ADR
  // 0007), written now because a failure later has no chance to: it parks on
  // the PRD's parent if the review or its posting fails. What is open is what
  // was open before this review, since nothing after this point is known to
  // have happened. Written again, with the review's ruling, once it has one.
  const parkRound = round === undefined ? undefined : toParkRound(round);
  const openBefore = carriedFindings.map(carriedForPark);
  if (parkRound !== undefined) writeJson("park.json", { round: parkRound, carried: openBefore } satisfies ParkHandOver);

  // The PRD branch, read once for what follows, while the token is in hand.
  // Undefined off a PRD PR, or where it cannot be read, which each use below
  // says in its own words.
  let prdBranch: PrdBranch | undefined;
  if (round !== undefined) {
    try {
      prdBranch = readPrdBranch(INPUTS.GH_REPO, round.parent, BASE_REF);
    } catch (error) {
      console.log(`::warning::The PRD branch's history could not be read: ${firstLine(error)}`);
    }
  }

  // What merged since the linked issue's brief was read (#541): the commits
  // since the commit its *Where things are* names that touched the files it
  // names, read from git before the agent starts, so the review only rules on
  // them. Only where the review is handed criteria: not on the final review,
  // not without a linked issue, and not where its brief yields none. On a
  // slice round, also the PRD branch's commits before this slice, which the
  // slice range's base marks; never the slice's own. Null on a slice round
  // where that base could not be read, which the body says.
  const sliceBase =
    round?.kind === "slice"
      ? (prdBranch?.ranges.slices.find((s) => s.subIssue === round.slice?.subIssue)?.range?.base ?? null)
      : undefined;
  // A git failure the check does not expect costs the check, never the review,
  // and is said in the body like any other reason it could not run.
  let sinceBrief: SinceBrief | undefined;
  if (criteria.length > 0 && context.brief !== undefined) {
    try {
      sinceBrief = checkSinceBrief(context.brief, BASE_REF, sliceBase);
    } catch (error) {
      console.log(`::warning::What merged since the brief could not be read: ${firstLine(error)}`);
      sinceBrief = { kind: "not run", reason: "unreadable" };
    }
  }
  console.log(
    `Since the brief: ${
      sinceBrief === undefined
        ? "not checked, since there are no criteria"
        : sinceBrief.kind === "not run"
          ? `could not run (${sinceBrief.reason}${sinceBrief.commit === undefined ? "" : `, ${sinceBrief.commit}`})`
          : `${sinceBrief.onBase.commits.length + sinceBrief.onBase.more} commits on the base${
              sinceBrief.onBranch === undefined
                ? ""
                : ` and ${sinceBrief.onBranch.commits.length + sinceBrief.onBranch.more} on the branch before this slice`
            }${
              sinceBrief.branchUnread === true ? " (the branch before this slice could not be read)" : ""
            } since ${sinceBrief.commit} touched ${sinceBrief.files.length} named files`
    }.`,
  );

  // Every review and fix round on this pull request so far, by slice on a PRD
  // PR (#298): what this review's header is numbered from, and what the
  // progress table counts. Undefined where they could not be read, and the
  // header and the counts are left out rather than guessed.
  let counts: RoundCounts | undefined;
  try {
    counts = roundCounts(readRoundRecord(INPUTS.GH_REPO, PR_NUMBER), LOOP_ACCOUNTS, prdBranch?.ranges, round !== undefined);
  } catch (error) {
    console.log(`::warning::This pull request's earlier rounds could not be read, so the review is not numbered: ${firstLine(error)}`);
  }
  const scope: RoundScope =
    round?.kind === "final"
      ? { kind: "final" }
      : round?.kind === "slice" && round.slice !== undefined
        ? { kind: "slice", k: round.slice.k, n: round.slice.n, subIssue: round.slice.subIssue }
        : { kind: "regular" };
  // The header's scope and number, for publish to write (#298).
  const header = counts === undefined ? undefined : { scope, number: reviewNumber(scope, counts) };
  console.log(`Header: ${counts === undefined ? "none, since the earlier rounds could not be read" : reviewHeader(scope, counts)}.`);

  // What the PRD PR's progress table and status line are rendered from
  // (#246, #298), for `review:advance`, which knows how the round ended, to
  // render and write into the body. Data, not the table (ADR 0007): the PRD
  // branch and the rounds, read here while the token is in hand, and the
  // findings left open. Written now, so a run that fails has it, and again
  // once the review knows what it leaves open. A list that cannot be read is
  // left as it stands, and says so: it is a view of the chain, and a review
  // is worth more than it.
  const writeProgress = (open: number, minor = 0, needsYou?: readonly string[]): void => {
    if (round === undefined) return;
    if (prdBranch === undefined) {
      console.log("::warning::The PRD PR's progress list could not be rendered, so it is left as it stands.");
      return;
    }
    writeJson("progress.json", {
      subIssues: prdBranch.subIssues.map(({ number, state }) => ({ number, state })),
      ranges: prdBranch.ranges,
      finalReview: round.kind === "final" ? "requested" : "not requested",
      ...(counts === undefined
        ? {}
        : {
            rounds: {
              slices: Object.entries(counts.slices).map(([subIssue, count]) => ({ subIssue: Number(subIssue), ...count })),
              final: counts.final,
              all: counts.all,
            },
          }),
      open,
      ...(minor === 0 ? {} : { minor }),
      ...(needsYou === undefined ? {} : { maintainerOnly: needsYou }),
    } satisfies ProgressHandOver);
  };
  writeProgress(carriedFindings.length);

  // On a PRD PR, the follow-ups (#247): what every earlier round on it
  // recorded, carried forward into this review's record, since `follow-ups`
  // files from the newest body alone and each round here is scoped to one
  // slice; and the cap, three per landed slice. Off a PRD PR, neither: a
  // regular pull request's review restates its list every round, and its cap
  // stays three. The final review also reads each slice round's criteria
  // record off the same reviews, by the commit each one reviewed.
  //
  // Off a PRD PR, the minor findings alone (#616): the newest review's, which
  // this review rules on by id and carries on, while its out-of-scope list is
  // still a complete restatement.
  const newestMinor = earlier.carried.at(-1)?.minor ?? [];
  let carried: EarlierFollowUps[] = newestMinor.length === 0 ? [] : [{ minor: newestMinor, moved: [], rest: [] }];
  let resolvedEarlier: string[] = newestMinor.length === 0 ? [] : earlier.resolved;
  let cap = MAX_FOLLOW_UPS;
  let slicesCriteria: SliceCriteria[] | undefined;
  let slicesRedTests: SliceRedTests[] | undefined;
  if (round !== undefined) {
    carried = earlier.carried;
    resolvedEarlier = earlier.resolved;
    if (prdBranch === undefined) {
      console.log(`::warning::The landed slices could not be counted, so the follow-ups cap is ${cap}.`);
    } else {
      const landed = prdBranch.ranges.slices.filter((slice) => slice.range !== null).length;
      cap = followUpsCap(landed);
      if (round.kind === "final") {
        slicesCriteria = sliceCriteria(reviews, prdBranch.ranges, LOOP_ACCOUNTS);
        slicesRedTests = sliceRedTests(reviews, prdBranch.ranges, LOOP_ACCOUNTS);
      }
    }
    console.log(
      `Follow-ups: ${carried.reduce((n, e) => n + e.moved.length + e.rest.length, 0)} recorded by earlier rounds, carried forward under a cap of ${cap}; ${resolvedEarlier.length} ruled resolved by an earlier round and left out.`,
    );
  }
  console.log(
    `Minor findings recorded by earlier reviews and carried: ${dedupeFollowUps(carried.flatMap((e) => e.minor ?? []), new Set()).length}; fix threshold ${THRESHOLD}.`,
  );

  // The base branch's `REVIEW.md`, and each `CLAUDE.md` or `AGENTS.md` (#960) this pull request
  // changes as the base has it (#889), read from the base's remote-tracking
  // ref and never from the checkout, which is the pull request's. Where that
  // cannot be read the review is told so, and nothing stands in for it.
  const baseRules = readBaseRules(BASE_REF);
  console.log(baseRulesLogLine(baseRules));

  // All `gh`-based context fetching is done; the review agent must not hold the
  // GitHub token (it has no legitimate use for it, and posting happens in a
  // separate workflow step). Remove it before the unsandboxed agent starts.
  scrubGitHubTokens();

  const result = await runWithExtraction({
    name: `review-pr-${PR_NUMBER}`,
    agent: claudeAgent("review", INPUTS),
    usage: USAGE,
    ...SANDBOX,
    logging: { type: "stdout" },
    promptFile: path.join(import.meta.dirname, "prompt.md"),
    promptArgs: {
      PR_NUMBER,
      BRANCH,
      PR_TITLE: context.prTitle,
      PULL_REQUEST_KIND: pullRequestKind(round),
      BASE_RULES: renderBaseRulesForReview(baseRules, BASE_REF),
      ISSUE_NUMBER: context.issueNumber || "(none)",
      ISSUE_TITLE: context.issueTitle || "(no linked issue)",
      LINKED_ISSUE: context.linkedIssue,
      ACCEPTANCE_CRITERIA: renderCriteriaForReview(criteria, context.prBody),
      SINCE_BRIEF: renderSinceBriefForReview(sinceBrief),
      DISCUSSION: context.discussion || "(no collaborator comments)",
      CI_STATUS: readCiStatus(),
      // The final review's red evidence is each slice round's record (#235),
      // not a run of its own: against the merge-base a later slice's tests
      // read as broken, and the job runs nothing on it.
      RED_CHECK:
        final && redCheck.kind !== "not-configured"
          ? renderRedCheckForFinal(slicesRedTests)
          : renderRedCheck(redCheck, headSha),
      HISTORY: describeHistory(history),
      OPEN_FINDINGS: renderCarriedFindings(carriedFindings),
      SETTLED_FINDINGS: renderSettledFindings(context.settledFindings),
      FIX_NOTES: renderNotesForReview(context.fixNotes),
      DIFF_SCOPE: renderDiffScope(promptDiff, BASE_REF),
      PR_DIFF: promptDiff.diff,
      SUMMARY_SECTION: renderSummarySection(
        sliceOfMany ? "slice" : !writesSummary ? "unchanged" : final ? "final" : "writes",
        currentSummary(context.prBody),
      ),
      CARRIED_FOLLOW_UPS:
        round === undefined && carried.length === 0
          ? NOT_CARRIED
          : renderCarriedFollowUps(carried, round === undefined),
    },
    output: sandcastle.Output.object({ tag: "output", schema: reviewOutputSchema }),
    extractionPrompt: fs.readFileSync(path.join(import.meta.dirname, "extraction.md"), "utf8"),
  });

  // **The skeptic pass** (#863), where `AGENT_REVIEW_SKEPTIC` is `true` and
  // the review raised a candidate: a second call, in a fresh session, handed
  // the candidates and what they could rest on (the diff, the checkout, the
  // CI results, the criteria and the base rules as the review had them) and
  // none of the review's own prose. It keeps or drops each candidate; a
  // dropped one is gone before anything below reads the findings, so it is
  // not posted, not counted and not recorded, and the body lists it. A call
  // that fails changes nothing, and the body says the pass did not run; so
  // does one still running at what is left of the job's limit, counted from
  // the job's start, less a margin for the hand-over, which the pass ends
  // before the job ends both.
  const skeptic = await skepticPass({
    timeLimitMs: skepticTimeLimitMs({
      now: Date.now(),
      runnerStarted: STARTED,
      jobStarted: INPUTS.JOB_STARTED,
      jobMinutes: INPUTS.JOB_TIMEOUT_MINUTES,
      variable: INPUTS.AGENT_REVIEW_TIMEOUT_MINUTES,
    }),
    enabled: INPUTS.AGENT_REVIEW_SKEPTIC === "true",
    findings: result.output.findings,
    threshold: THRESHOLD,
    template: fs.readFileSync(path.join(import.meta.dirname, "skeptic.md"), "utf8"),
    context: {
      PR_NUMBER,
      BRANCH,
      PR_TITLE: context.prTitle,
      BASE_RULES: renderBaseRulesForReview(baseRules, BASE_REF),
      ACCEPTANCE_CRITERIA: renderCriteriaForReview(criteria, context.prBody),
      CI_STATUS: readCiStatus(),
      // The slice's own change on a slice round that read one (#341); the
      // whole diff on every other review.
      ...skepticDiff(promptDiff, context.diff, BASE_REF),
    },
    run: async (prompt, signal) =>
      (
        await runWithExtraction({
          name: `review-pr-${PR_NUMBER}-skeptic`,
          signal,
          agent: claudeAgent("review-skeptic", INPUTS, "review"),
          usage: USAGE,
          passes: ["skeptic", "skeptic extract"],
          ...SANDBOX,
          logging: { type: "stdout" },
          prompt,
          output: sandcastle.Output.object({ tag: "output", schema: skepticOutputSchema }),
          extractionPrompt: fs.readFileSync(path.join(import.meta.dirname, "skeptic-extraction.md"), "utf8"),
        })
      ).output,
  });
  console.log(
    INPUTS.AGENT_REVIEW_SKEPTIC !== "true"
      ? "Skeptic pass: off, since AGENT_REVIEW_SKEPTIC is not `true`."
      : skeptic.candidates === 0
        ? `Skeptic pass: not run, since no new finding is at or above the fix threshold of ${THRESHOLD} and not maintainer-only.`
        : skeptic.record?.kind === "failed"
          ? `::warning::Skeptic pass: did not run, so all ${skeptic.candidates} candidates are posted: ${skeptic.failure ?? "no reason given"}`
          : `Skeptic pass: ${skeptic.candidates} candidates handed over, ${skeptic.record?.kind === "ran" ? skeptic.record.disproved.length : 0} disproved and dropped.`,
  );

  // Where each finding goes, decided here from the diff rather than by the
  // agent (#110). The guard that kept an unresolvable line anchor out of the
  // payload is still the guard it was — one such anchor makes GitHub reject the
  // whole review — but it reroutes the finding to a thread on the file instead
  // of dropping it. A finding the verdict counted and the review never showed
  // is the failure that change removed.
  //
  // And a finding in a file this pull request never touched is not posted as a
  // blocking finding at all (#127, decision 3): there is no thread for a
  // maintainer to answer it on, so it would count against a merge nobody could
  // release it from (#124). The brief asks the model to anchor such a problem
  // at the change that causes it; where it did not, nothing in the diff causes
  // it, and `unanchored` is what comes back — recorded below as a follow-up.
  //
  // An unmet acceptance criterion is one of those findings (#214): the review
  // rules on each criterion, and `applyCriteriaRulings` makes each unmet one a
  // fix-before-merge finding at the anchor the review gave it. Added to the
  // output here, before anything reads it, so placement, the count and the
  // record all see one set.
  //
  // The findings are the ones the skeptic pass left (#863), the review's
  // whole list where it did not run.
  const criteriaRulings = applyCriteriaRulings(criteria, result.output.criteria ?? []);
  const reviewed = {
    ...result.output,
    findings: [...skeptic.findings, ...criteriaRulings.findings],
  };
  const { placed: allPlaced, unanchored } = placeFindings(reviewed.findings, context.diffLines);

  // **Unless the path names nothing.** "Outside the diff" only means "not this
  // pull request's" for a file that exists; a path that is no file at the
  // reviewed head is a slip in the review, and the finding behind it may be a
  // blocker in a file the change did touch. Those still go to the follow-ups
  // with the rest — the record stays one set — but the review says a human has
  // to look, so the verdict cannot come out green over them (`pathErrors`).
  const unplaceable = pathErrors(unanchored, isFileAtHead);
  const pathErrorReason = pathErrorNote(unplaceable);
  const output =
    pathErrorReason === undefined
      ? reviewed
      : {
          ...reviewed,
          needsYou: [reviewed.needsYou, pathErrorReason].filter(Boolean).join("\n\n"),
        };

  // What the review said about the findings it was handed: which threads the
  // workflow closes, and which findings are still owed (#111). The reviewer
  // decides this and the fixer no longer does — a fix run replies and resolves
  // nothing, so the only thing that closes a finding is a pass that read the
  // code afterwards.
  //
  // A carried finding the review said nothing about stays open. That is the
  // safe direction and it is `verifyCarried`'s to take, not this file's.
  const verification = verifyCarried(carriedFindings, output.verified);
  const { resolved } = verification;

  // **Where the open findings go**, decided once, here, by the repository's
  // threshold (#616): this review's findings that would be threaded and the
  // carried ones still open. Where any one meets it, the review is the one
  // this loop always posted, every finding a thread, lows included. Where
  // none does, none is threaded: each is recorded as a minor finding, the
  // carried ones' threads are resolved as minor, and nothing is open, so the
  // checks decide the verdict. Never reordered and never dropped.
  const placement = placeByThreshold({ placed: allPlaced, stillOpen: verification.stillOpen, threshold: THRESHOLD });
  const placed = placement.placed;
  const stillOpen = placement.stillOpen;
  const resolutions: ThreadResolutions = [
    ...verification.resolutions,
    ...placement.transitioned.map((f) => ({ threadId: f.threadId, reason: "MINOR" as const, threshold: THRESHOLD, alreadyReplied: false })),
    ...pendingMinor.map((f) => ({ threadId: f.threadId, reason: "MINOR" as const, threshold: THRESHOLD, alreadyReplied: f.closedAs === "MINOR" })),
  ];
  // A thread already recorded as minor whose finding no earlier payload holds
  // (its review's post went out without one) is recorded here, so resolving
  // its thread cannot lose it.
  const pendingEntries = pendingMinor.filter((f) => !carriedMinor.has(f.id)).map(carriedAsMinor);
  // The third channel, serialised into the body on the way out. It cannot stay
  // a sibling of the findings in the posted artifact: a review has one body, and
  // the body is the only part of a review that is still readable — by a human
  // or by anything else — after the pull request has merged.
  //
  // Capped here rather than in the schema. A fourth follow-up is not a broken
  // review, and rejecting the output would lose every finding with it.
  //
  // **Posted on every run, including the run that recorded nothing**, where the
  // group renders not at all and the payload goes out alone. The list is a
  // complete restatement each round and the filing half reads the latest one,
  // so recording none has to be sayable: otherwise round 1's findings stay the
  // newest thing on the pull request and a merge after round 2 fixed them files
  // a stub for work already done. Both halves are publish's to write, from
  // the list handed over here.
  //
  // The findings the diff gave no anchor to lead the list and are exempt from
  // that cap: a moved finding is one the review meant to stop the merge with,
  // already off the count and out of the record, so the follow-ups are the last
  // door it has. `recordFollowUps` owns both halves — the order and the
  // exemption — because the payload carries the length of the exempt prefix and
  // a list assembled anywhere else would name the wrong entries to the filing
  // run.
  //
  // The fix run's out-of-scope notes join the review's own follow-ups here
  // (#213), ahead of them and inside the cap: the review chose to promote each
  // one over dropping it. A note it dropped is listed in the body with its
  // reason instead, so every note ends one way or the other.
  //
  // On a PRD PR the review also rules on each follow-up it was shown as
  // carried (#495): one ruled resolved at this head leaves the record, and
  // its id goes into the payload so no later round carries it back from an
  // older review. One ruled open, or not ruled on, stays.
  const notes = applyNoteRulings(context.fixNotes, output.noteRulings ?? []);
  const {
    followUps,
    dropped: droppedFollowUps,
    moved: movedFollowUps,
    cap: followUpsCapUsed,
    carried: followUpsCarried,
    resolved: resolvedFollowUpIds,
    resolvedNow: resolvedFollowUps,
    narrowedNow: narrowedFollowUps,
    minor: minorFindings,
  } = recordFollowUps(unanchored, [...notes.promoted, ...output.followUps], unplaceable, {
    cap,
    carried,
    resolved: resolvedEarlier,
    rulings: output.followUpRulings ?? [],
    minor: [...pendingEntries, ...placement.minor],
  });

  // The verdict, derived from the review and the checks rather than written by
  // the agent (#96). Its heading and next-step line open the body, so the
  // outcome is the first thing a reader sees, and the commit status carries
  // the short form of the same line from the same row (#297).
  const ci = readCiResult();
  const rounds = fixRounds();
  // What the fix round this review follows closed of the findings it was
  // given, matched by id (#202). New findings this review raised are in
  // neither half, so they neither count as progress nor reset anything.
  const progress = fixRoundProgress(history, carriedFindings, resolved);
  // The open findings this review flagged maintainer-only (#974), its own and
  // the earlier ones it ruled so: a round starts only on the rest.
  const flaggedOwn = placed.filter((p) => p.finding.maintainerOnly === true);
  const flaggedCarried = stillOpen.filter((f) => f.maintainerOnly === true);
  const verdict = deriveVerdict(output, {
    ci,
    fixRoundProgress: progress,
    stillOpen: stillOpen.length,
    movedToFollowUps: unanchored.length,
    minorFindings: placement.minorOwn,
    maintainerOnly: flaggedOwn.length + flaggedCarried.length,
    autoFix: willAutoFix(),
    // A review with no header (#442): on a PRD PR it asks for no round,
    // which the budget there could not count.
    ...(header === undefined ? { unnumbered: round === undefined ? "regular pr" : "prd pr" } : {}),
    ...(rounds === undefined ? {} : { fixRounds: rounds }),
  });
  if (verdict.withheld === "unnumbered") {
    console.log(
      "::warning::This review is not numbered, so it starts no automatic fix round: on a PRD PR the fix-round budget could not count one. The body says so. Add `agent:fix` by hand to start one.",
    );
  }
  // What `review:publish` posts the review from (ADR 0007): the decisions
  // and the agent's raw text, and nothing rendered. Publish writes the body,
  // each thread, the closing replies and every marker in them, from what it
  // reads back cleaned, so no file here holds a loop string an agent steered
  // by what it read could have rewritten. It also holds the body to GitHub's
  // limit, since only the finished text can be measured.
  //
  // `findings.json`: a thread per placed finding, where and what.
  writeJson("findings.json", findingsHandOver(placed));

  // `review_body.json`: the record as this review decided it (#109, decision
  // 8), handed the output whole so the set it records is the set the verdict
  // was counted from and not a second reading of it (#113). Every resolved
  // entry carries the thread it closes, so publish lists one whose thread it
  // could not resolve as still open (#257).
  //
  // A history nothing could establish says so in the body as well as in the
  // brief: the agent was told it followed a fix round, and what it cannot
  // say, and what changes how a reader weighs the review, is that this was
  // the stricter reading rather than a fact about this pull request.
  //
  // A slice round records its red tests in its review (#235), invisibly: the
  // body's failing-first list is rewritten by the next slice, and the review
  // is the one record of a slice that outlives it, for the final review to
  // list by slice.
  const redTests = round?.kind === "slice" ? redTestsRecord(redCheck) : undefined;
  const reviewBody: ReviewBody = {
    ...reviewBodyHandOver({
      verdict,
      output,
      placed,
      movedToFollowUps: movedFollowUps,
      stillOpen,
      resolved,
      followUps,
      minorFindings,
      droppedFollowUps,
      followUpsCap: followUpsCapUsed,
      followUpsCarried,
      resolvedFollowUps,
      resolvedFollowUpIds,
      droppedNotes: notes.dropped,
      ...(skeptic.record === undefined ? {} : { skeptic: skeptic.record }),
      criteria: criteriaRulings.results,
      // The final review skips criteria on purpose, and says nothing about it.
      ...(round?.kind === "final" ? {} : { linkedIssue: context.issueRead, criteriaSources: context.criteriaSources }),
      ...(sinceBrief === undefined ? {} : { sinceBrief }),
    }),
    ...(header === undefined ? {} : { header }),
    ...(history.unreadable === undefined ? {} : { historyUnreadable: history.unreadable }),
    ...(redTests === undefined ? {} : { redTests }),
  };
  writeJson("review_body.json", reviewBody);

  // `thread_resolutions.json`: the threads this review verified, why each
  // closes, and the words its reply quotes. Written on every run, empty list
  // included: "there was nothing to resolve" is an answer publish should not
  // have to infer from a missing file.
  writeJson("thread_resolutions.json", resolutions satisfies ThreadResolutions);

  // `pr_summary.json`: the title and the summary block, for publish to write
  // (#218). Written only where this review rewrites them, so the file's
  // existence is the whole condition. Publish splices the summary into the
  // body as it stands then, not as it was read here, so an edit made outside
  // the block while this review ran survives it.
  //
  // The agent's words and the data the rest of the block is laid out from,
  // and nothing rendered (ADR 0007): publish writes the Evidence (#355) and
  // the Merge Danger (#356) under the summary, and on the final review the
  // PRD's lines per slice (#247, #356), with every marker the block carries.
  // Each comes from what this review decided: CI's result at the head, the
  // sketches the review wrote, the red check as it was read here, or each
  // landed slice's records off the reviews of it. The Merge Danger's known
  // issues are the follow-ups `review_body.json` records.
  if (writesSummary && (final || output.title !== undefined || output.summary !== undefined)) {
    const text: PrSummaryText = {
      ...(output.title === undefined ? {} : { title: output.title }),
      ...(output.summary === undefined ? {} : { summary: output.summary }),
      ci,
      testSketches: output.testSketches ?? [],
      danger: {
        ...(output.door === undefined ? {} : { door: output.door }),
        ...(output.doorNote === undefined ? {} : { doorNote: output.doorNote }),
        ...(output.blastRadius === undefined ? {} : { blastRadius: output.blastRadius }),
        ...(output.blastRadiusNote === undefined ? {} : { blastRadiusNote: output.blastRadiusNote }),
        ...(output.breaking === undefined ? {} : { breaking: output.breaking }),
      },
    };
    const summary: PrSummary = final
      ? {
          ...text,
          final,
          prd: {
            ...(slicesCriteria === undefined ? {} : { criteria: slicesCriteria }),
            // Each slice's red tests (#235), where the check is configured.
            ...(redCheck.kind === "not-configured" ? {} : { redTests: slicesRedTests === undefined ? {} : { slices: slicesRedTests } }),
          },
        }
      : { ...text, final, redCheck: evidenceCheck(redCheck) };
    writeJson("pr_summary.json", summary);
  }

  // `verdict.json`: what publish posts the commit status from, and the rest
  // of the posting job reads the verdict by. The row's key rather than its
  // heading, so everything that selects on it selects on something no
  // rewording moves, and whether the automatic fix (#102) starts a round
  // (#297). Publish takes the context, the state and the line from its own
  // table, keyed by this and by the cause in `review_body.json`, so nothing
  // here names a status. Beside them, how many findings this review leaves
  // open, for the status line publish writes into the note (#298), and the
  // stop that kept it from asking for a round, which `review:conclude` says
  // on the pull request (#425).
  const open = stillOpen.length + placed.length;
  // Where every open finding is maintainer-only (#974), their titles, which
  // the status line names: the earlier ones first, as the record lists them.
  const needsYou =
    verdict.maintainerOnly === true ? [...flaggedCarried.map((f) => f.title), ...flaggedOwn.map((p) => p.finding.title)] : undefined;
  writeJson("verdict.json", {
    verdict: verdict.verdict,
    fixRound: verdict.startsFixRound === true,
    open,
    ...(minorFindings.length === 0 ? {} : { minor: minorFindings.length }),
    ...(verdict.stop === undefined ? {} : { stop: verdict.stop }),
    ...(needsYou === undefined ? {} : { maintainerOnly: needsYou }),
  } satisfies VerdictHandOver);

  // And on a PRD PR, what `review:advance` parks the chain with, now with
  // the review's ruling (PRD #222): the verdict, the reason its round stops
  // where it does, and every finding still open, the ones raised here to be
  // linked to the review the posting job is about to post. The reason is
  // absent where the round moves on or a fix round starts; the verdict is
  // there whatever it is, since a posting job that fails after it parks the
  // chain on any verdict.
  if (parkRound !== undefined) {
    const parkReason = parkReasonOf(verdict);
    writeJson("park.json", {
      round: parkRound,
      carried: openBefore,
      review: {
        verdict: verdict.verdict,
        ...(verdict.cause === undefined ? {} : { cause: verdict.cause }),
        ...(parkReason === undefined ? {} : { reason: parkReason }),
        stillOpen: stillOpen.map(carriedForPark),
        raised: placed.map((p) => ({
          title: p.finding.title,
          anchor: `${p.finding.path}:${p.finding.line}`,
          ...(p.finding.maintainerOnly === true ? { maintainerOnly: true as const } : {}),
        })),
      },
    } satisfies ParkHandOver);
  }

  // The progress table and status line again, now that this review knows
  // what it leaves open (#298). Off a PRD PR, publish writes the status line
  // from `verdict.json`.
  writeProgress(open, minorFindings.length, needsYou);

  console.log("Review complete.");
  console.log(
    `Maintainer-only findings: ${flaggedOwn.length} of this review's and ${flaggedCarried.length} carried${
      verdict.maintainerOnly === true ? ", which are every open finding, so no fix round starts and the maintainer is handed them" : ""
    }; ${stillOpen.filter((f) => f.updated !== undefined).length} earlier ones ruled changed.`,
  );
  console.log(
    `Verdict: ${verdict.verdict} (${countFixBeforeMerge(output, unanchored.length) - placement.minorOwn} to fix before merge, checks ${ci}).`,
  );
  console.log(
    placement.kind === "all below"
      ? `Placement: every open finding is below the fix threshold of ${THRESHOLD}, so none is threaded: ${placement.minorOwn} of this review's and ${placement.transitioned.length} carried recorded as minor findings, the carried threads resolved.`
      : placement.kind === "mixed"
        ? `Placement: an open finding meets the fix threshold of ${THRESHOLD}, so every finding is threaded.`
        : "Placement: nothing is open.",
  );
  console.log(`Minor findings: ${minorFindings.length} recorded on this pull request.`);
  if (progress !== undefined) {
    console.log(
      `Fix round progress: ${progress.closed} of the ${progress.given} findings it was given closed by this review.`,
    );
  }
  const placements = (kind: string): number => allPlaced.filter((p) => p.placement === kind).length;
  const missed = output.findings.filter(isPreviouslyMissed).length;
  console.log(
    `Findings: ${output.findings.length} produced: ${placements("line")} on a line, ${placements("file")} on a file, ${unanchored.length} moved to follow-ups for having no anchor in the diff; ${missed} in code an earlier review had already read.`,
  );
  // The ratings, for a human explaining why the record reads the way it does.
  // They decide one thing above, through the threshold (#616), and nothing
  // finer, which the placement line says.
  const rated = (severity: Severity): number =>
    output.findings.filter((f) => f.severity === severity).length;
  console.log(`Severity: ${rated("high")} high, ${rated("medium")} medium, ${rated("low")} low.`);
  // Split by reason rather than counted together: "the code was fixed" and "a
  // maintainer said no" are the two ways a finding stops counting, and a human
  // reading this log to explain a verdict needs to know which one happened.
  const closedAs = (reason: ResolutionReason): number =>
    resolutions.filter((r) => r.reason === reason).length;
  console.log(
    `Earlier findings: ${carriedFindings.length} open before this review: ${closedAs("ADDRESSED")} verified fixed, ${closedAs("WONT_FIX")} closed on a maintainer's decline, ${closedAs("MINOR") - pendingMinor.length} recorded as minor, ${stillOpen.length} still open.`,
  );
  console.log(`Settled by a maintainer and not raised again: ${context.settledFindings.length}.`);
  console.log(
    `Follow-ups: ${followUps.length} recorded, ${droppedFollowUps} dropped by the cap of ${followUpsCapUsed}, ${resolvedFollowUps.length} carried ones ruled resolved and left out, ${narrowedFollowUps} narrowed to what still holds.`,
  );
  const ruledAs = (status: string): number =>
    criteriaRulings.results.filter((r) => r.status === status).length;
  console.log(
    `Acceptance criteria: ${criteriaRulings.results.length} checked: ${ruledAs("met")} met, ${ruledAs("changed")} changed with a reason, ${ruledAs("unmet")} unmet and raised as findings, ${ruledAs("unchecked")} not ruled on.`,
  );
  console.log(
    `Notes from the fix run: ${context.fixNotes.length} handed over, ${notes.promoted.length} recorded as follow-ups, ${notes.dropped.length} dropped with a reason.`,
  );
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

/**
 * The follow-ups the earlier rounds on a PRD PR recorded (#247), which the
 * workflow carries into this review's record itself: so the review records
 * only what is new, and a second copy of one of these would be filed twice.
 * Each with the id the review rules on it by (#495); one from before ids has
 * none to name, and is kept.
 *
 * And on any pull request the minor findings an earlier review recorded
 * (#616), which are this pull request's own code: carried the same way, and
 * never raised again as a finding, since a later commit fixing one is what
 * the ruling is for. Off a PRD PR they are all that is carried, and the
 * out-of-scope list is still restated (`minorOnly`).
 */
function renderCarriedFollowUps(carried: readonly EarlierFollowUps[], minorOnly = false): string {
  const minor = dedupeFollowUps(carried.flatMap((earlier) => earlier.minor ?? []), new Set());
  const entries = dedupeFollowUps(
    carried.flatMap((earlier) => [...(earlier.minor ?? []), ...earlier.moved, ...earlier.rest]),
    new Set(),
  );
  const lines = entries.map(
    (entry) =>
      `- ${entry.id === undefined ? "(no id: kept)" : `\`${entry.id}\``}${entry.kind === "minor" ? " minor finding:" : ""} **${entry.title.replace(/\s+/g, " ").trim()}** · \`${entry.location}\``,
  );
  return [
    ...(minorOnly ? [NOT_CARRIED, "", "Beside them, the minor findings earlier reviews recorded:", ""] : []),
    lines.length === 0 ? "(None yet.)" : lines.join("\n"),
    "",
    minorOnly
      ? "**These minor findings are carried forward by the workflow**, into this review's record, and filed when this pull request merges. Do not record any of them in `followUps`, and do not raise any of them again as a finding: each is already recorded."
      : "**These are carried forward by the workflow**, into this review's record, and filed when this pull request merges. Do not record any of them again in `followUps`: record only what is new in this round.",
    ...(minor.length > 0 && !minorOnly
      ? [
          "",
          "A **minor finding** is one in this pull request's own code that an earlier review recorded rather than posted as a thread, because it was below the repository's fix threshold. Do not raise one again as a finding: it is already recorded.",
        ]
      : []),
    ...(entries.some((entry) => entry.id !== undefined)
      ? [
          "",
          "**Rule on every one with an id, by that id, in `followUpRulings`.** Read the code it points at, at the head you are reviewing, then rule it one of three ways:",
          "",
          "- **open**: it still holds as written. The workflow keeps carrying it, unchanged.",
          "- **narrowed**, with a new `location` and `text`: a commit since it was recorded fixed part of it, and a smaller problem still holds. The `location` is where what is left is now, and the `text` says only what is left, not what was fixed. The workflow carries it under the same id with your location and text in place of the old ones, marks it narrowed, and files your text when the pull request merges. Use it when the recorded location or wording would now point a reader at code that is fixed.",
          "- **resolved**, with a `reason` the body shows: a commit since it was recorded fixed it, so it no longer holds. The workflow drops it from the record for good, and it is not filed. Say what fixed it.",
          "",
          "Rule one narrowed or resolved only where the code at the head you are reviewing shows the fix: not on a reply saying it was fixed, and not where it merely seems less important.",
        ]
      : []),
  ].join("\n");
}

/** A PRD PR's round as a park comment names it: no parent and no commits. */
function toParkRound(round: PrdRound): ParkRound {
  if (round.kind === "final") return { kind: "final" };
  const slice = round.slice;
  return { kind: "slice", slice: slice === undefined ? undefined : { subIssue: slice.subIssue, k: slice.k, n: slice.n } };
}

/** An earlier finding still open, as a park comment lists it: linked to its thread. */
function carriedForPark(finding: CarriedFinding): ParkFinding {
  return {
    title: finding.title,
    anchor: finding.anchor,
    ...(finding.url === undefined ? {} : { url: finding.url }),
    ...(finding.maintainerOnly === true ? { maintainerOnly: true as const } : {}),
  };
}

/**
 * Whether `path` is a file at the reviewed head — one `git cat-file` per path
 * asked about, which prints a single word rather than the tree, so no size of
 * repository can overflow what is read back. Argv, not a shell string: the
 * path is the model's, and a path may legally hold anything a shell parses.
 * Anything git cannot answer — no such path, a directory, an unreadable
 * object — is "not a file", which is the loud direction: it asks a human.
 */
function isFileAtHead(candidate: string): boolean {
  if (candidate === "") return false;
  try {
    return (
      execFileSync("git", ["cat-file", "-t", `HEAD:${candidate}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() === "blob"
    );
  } catch {
    return false;
  }
}
