import * as fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  applySkepticRulings,
  renderSkepticPrompt,
  skepticCandidates,
  skepticDiff,
  SKEPTIC_WHOLE_DIFF_SCOPE,
  skepticOutputSchema,
  skepticPass,
  skepticTimeLimitMs,
  SKEPTIC_HAND_OVER_MS,
  type SkepticContext,
  type SkepticOutput,
} from "../../review/skeptic.js";
import { RUNNERS } from "../../shared/contract.js";
import { parseDiffLines } from "../../shared/diff-lines.js";
import { placeFindings, type Finding, type Severity } from "../../shared/review-findings.js";
import {
  deriveVerdict,
  placeByThreshold,
  recordFollowUps,
  SKEPTIC_NOT_RUN,
  type ReviewOutput,
  type SkepticRecord,
} from "../../shared/review-output.js";
import { renderDecided } from "./decided.js";

/**
 * The skeptic pass (#863). Its decision step is observed as the runner makes
 * it: `skepticPass` from the extracted findings and the rulings, then the
 * placement, the verdict and the body the runner derives from what it left.
 * The call is observed through `run`, the agent boundary the runner hands in,
 * and the prompt as the text that call is handed.
 */

const TEMPLATE = fs.readFileSync("review/skeptic.md", "utf8");

const finding = (over: Partial<Finding> = {}): Finding => ({
  title: "The guard runs after the return",
  path: "src/a.ts",
  line: 2,
  body: "**Fix before merge.** The guard on line 2 runs after the early return.",
  severity: "medium",
  ...over,
});

const CONTEXT: SkepticContext = {
  PR_NUMBER: "7",
  BRANCH: "agent/issue-7",
  PR_TITLE: "feat: parse the header",
  BASE_RULES: "BASE-RULES-TEXT: the base branch's CODING_STANDARDS.md",
  ACCEPTANCE_CRITERIA: "- `ac-1`: CRITERION-TEXT",
  CI_STATUS: "CI-STATUS-TEXT: test (failure)",
  DIFF_SCOPE: SKEPTIC_WHOLE_DIFF_SCOPE,
  PR_DIFF: DIFF_FOR(["src/a.ts", "src/b.ts", "src/c.ts"]),
};

function DIFF_FOR(paths: readonly string[]): string {
  return paths
    .map((p) => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, "@@ -0,0 +1,3 @@", "+one", "+two", "+three"].join("\n"))
    .join("\n");
}

/** A minute, in milliseconds. */
const MINUTE = 60 * 1000;

/** A `run` that records each prompt it is handed and answers `output`, or throws `error`. */
const agent = (answer: SkepticOutput | Error) => {
  const prompts: string[] = [];
  const run = vi.fn(async (prompt: string): Promise<SkepticOutput> => {
    prompts.push(prompt);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { run, prompts };
};

const pass = (findings: readonly Finding[], run: (prompt: string) => Promise<SkepticOutput>, enabled = true, threshold: Severity = "medium") =>
  skepticPass({ enabled, findings, threshold, template: TEMPLATE, context: CONTEXT, timeLimitMs: 10 * MINUTE, run });

/**
 * The review's decision step, as the runner takes it after the pass: the
 * findings placed on the diff, placed again by the threshold, the minor ones
 * recorded, the verdict derived and the body rendered.
 */
const decide = (output: ReviewOutput, skeptic: { findings: readonly Finding[]; record?: SkepticRecord }, threshold: Severity = "medium") => {
  const reviewed: ReviewOutput = { ...output, findings: [...skeptic.findings] };
  let n = 0;
  const { placed: all, unanchored } = placeFindings(reviewed.findings, parseDiffLines(CONTEXT.PR_DIFF), () => `f-${(n += 1)}`);
  const placement = placeByThreshold({ placed: all, stillOpen: [], threshold });
  const recorded = recordFollowUps(unanchored, reviewed.followUps, [], { minor: placement.minor });
  const verdict = deriveVerdict(reviewed, {
    ci: "green",
    fixRoundProgress: undefined,
    stillOpen: placement.stillOpen.length,
    movedToFollowUps: unanchored.length,
    minorFindings: placement.minorOwn,
    autoFix: true,
  });
  const body = renderDecided({
    verdict,
    output: reviewed,
    placed: placement.placed,
    movedToFollowUps: recorded.moved,
    stillOpen: placement.stillOpen,
    resolved: [],
    followUps: recorded.followUps,
    minorFindings: recorded.minor,
    droppedFollowUps: recorded.dropped,
    ...(skeptic.record === undefined ? {} : { skeptic: skeptic.record }),
  });
  return { placed: placement.placed, minor: recorded.minor, verdict, body, open: placement.stillOpen.length + placement.placed.length };
};

const OUTPUT = (findings: Finding[]): ReviewOutput => ({
  findings,
  followUps: [],
  verified: [],
  assessment: "ASSESSMENT-PROSE the reviewer wrote",
  howChecked: "HOW-CHECKED-PROSE the reviewer wrote",
});

describe("the skeptic pass, off", () => {
  it("makes no call where AGENT_REVIEW_SKEPTIC is unset or `false`, which read as `false`, and the review is today's", async () => {
    // Unset is the declaration's default, `false`: the runner turns it on only on `true`.
    expect(RUNNERS.review.inputs.AGENT_REVIEW_SKEPTIC).toEqual({ required: false, default: "false", accepts: ["true", "false"] });
    const enabled = false;
    const { run } = agent({ rulings: [{ id: "c1", ruling: "drop", reason: "would drop it" }] });
    const output = OUTPUT([finding()]);
    const result = await pass(output.findings, run, enabled);
    expect(run).not.toHaveBeenCalled();
    expect(result.findings).toEqual(output.findings);
    expect(result.record).toBeUndefined();
    // The body and the verdict are the ones the review derives with no pass at all.
    expect(decide(output, result)).toEqual(decide(output, { findings: output.findings }));
    expect(decide(output, result).placed).toHaveLength(1);
  });
});

describe("the skeptic pass, on", () => {
  it("is handed only the candidates: not a maintainer-only finding, one below the threshold, or a carried one", async () => {
    const { run, prompts } = agent({ rulings: [] });
    const candidate = finding({ title: "CANDIDATE-TITLE", body: "CANDIDATE-BODY", path: "src/a.ts", line: 3 });
    const missed = finding({ title: "MISSED-TITLE", body: "**Previously missed.** MISSED-BODY", severity: "high", path: "src/b.ts" });
    const own = [
      candidate,
      finding({ title: "MAINTAINER-ONLY-TITLE", body: "MAINTAINER-ONLY-BODY", maintainerOnly: true }),
      finding({ title: "LOW-TITLE", body: "LOW-BODY", severity: "low" }),
      missed,
    ];
    await pass(own, run);
    expect(run).toHaveBeenCalledTimes(1);
    const [prompt = ""] = prompts;
    expect(prompt).toContain("CANDIDATE-TITLE");
    expect(prompt).toContain("CANDIDATE-BODY");
    expect(prompt).toContain("## `c1`: medium, at `src/a.ts:3`");
    expect(prompt).toContain("MISSED-BODY");
    expect(prompt).toContain("## `c4`: high, at `src/b.ts:2`");
    for (const left of ["MAINTAINER-ONLY", "LOW-"]) expect(prompt).not.toContain(left);
    // A carried finding is the review's `verified`, never its `findings`: the
    // pass is handed the second alone, so no carried one can be a candidate.
    expect(skepticCandidates(own, "medium").map((c) => c.finding)).toEqual([candidate, missed]);
  });

  it("makes no call where nothing is a candidate", async () => {
    const { run } = agent({ rulings: [] });
    const own = [finding({ severity: "low" }), finding({ maintainerOnly: true, severity: "high" })];
    const result = await pass(own, run);
    expect(run).not.toHaveBeenCalled();
    expect(result.findings).toEqual(own);
    expect(result.record).toBeUndefined();
  });

  it("counts an unrated finding, which meets every threshold, as a candidate", () => {
    expect(skepticCandidates([finding({ severity: "medium", alwaysMeets: true })], "high")).toHaveLength(1);
    expect(skepticCandidates([finding({ severity: "medium" })], "high")).toHaveLength(0);
  });

  it("renders the candidates, the diff, the CI results, the criteria and the base rules, and none of the review's prose", async () => {
    const { run, prompts } = agent({ rulings: [] });
    const output = OUTPUT([finding({ body: "CANDIDATE-BODY" })]);
    await pass(output.findings, run);
    const [prompt = ""] = prompts;
    for (const handed of ["CANDIDATE-BODY", CONTEXT.PR_DIFF, "CI-STATUS-TEXT", "CRITERION-TEXT", "BASE-RULES-TEXT"]) {
      expect(prompt).toContain(handed);
    }
    expect(prompt).not.toContain("ASSESSMENT-PROSE");
    expect(prompt).not.toContain("HOW-CHECKED-PROSE");
    expect(prompt).not.toMatch(/\{\{\s*[A-Z_]+\s*\}\}/);
  });

  /**
   * A slice round's skeptic (#341) is handed the slice's own change, as the
   * review was; every other review's, the whole diff under the line it always
   * had, which the skeptic eval cases replay.
   */
  it("hands a slice round's skeptic the slice's own change, under a line that says so", () => {
    const handed = skepticDiff(
      { kind: "slice", slice: "slice 2 of 3: #11", base: "abcdef0123456789", diff: "SLICE-DIFF" },
      "WHOLE-DIFF",
      "main",
    );
    const prompt = renderSkepticPrompt(TEMPLATE, [], { ...CONTEXT, ...handed });

    expect(handed.PR_DIFF).toBe("SLICE-DIFF");
    expect(prompt).toContain("**slice 2 of 3: #11**'s own change, the diff the review was handed: `git diff abcdef0 HEAD`");
    expect(prompt).toContain("The earlier slices of this PRD PR are context, in the checkout as files to open");
    expect(prompt).toContain("```diff\nSLICE-DIFF\n```");
    expect(prompt).not.toContain("WHOLE-DIFF");
    expect(prompt).not.toContain(SKEPTIC_WHOLE_DIFF_SCOPE);
  });

  it.each([
    ["an ordinary pull request's first review, or a final review", { kind: "whole", diff: "PROMPT-DIFF" }],
    [
      "a verification pass",
      { kind: "since", reviewedHead: "abcdef0123", stat: "", since: "SINCE", files: [], diff: "PROMPT-DIFF" },
    ],
    ["a verification pass whose history could not be read", { kind: "unreadable", reason: "r", diff: "PROMPT-DIFF" }],
    ["a slice round that fell back to the whole diff", { kind: "slice-whole", slice: "slice 2 of 3: #11", reason: "r", diff: "PROMPT-DIFF" }],
  ] as const)("hands %s's skeptic the whole diff, under the line it always had", (_name, promptDiff) => {
    const handed = skepticDiff(promptDiff, "WHOLE-DIFF", "main");
    const prompt = renderSkepticPrompt(TEMPLATE, [], { ...CONTEXT, ...handed });

    expect(handed).toEqual({ DIFF_SCOPE: "The whole pull request's diff against its base:", PR_DIFF: "WHOLE-DIFF" });
    expect(prompt).toContain("# PR DIFF\n\nThe whole pull request's diff against its base:\n\n```diff\nWHOLE-DIFF\n```");
  });

  it("substitutes a placeholder once, so a diff that spells one is handed over as written", () => {
    const prompt = renderSkepticPrompt(TEMPLATE, [], { ...CONTEXT, PR_DIFF: "+ {{CANDIDATES}}" });
    expect(prompt).toContain("+ {{CANDIDATES}}");
  });

  it("tells the skeptic a finding on a failing check is kept, and what a drop's reason names", () => {
    const text = TEMPLATE.replace(/\s+/g, " ");
    expect(text).toContain("**A finding that rests on a failing CI check is kept.** A check outranks reasoning");
    expect(text).toContain("a caller");
    expect(text).toContain("a guard");
    expect(text).toContain("a type");
    expect(text).toContain("a test");
    expect(text).toContain("a check result");
  });

  it("drops a finding ruled `drop` with a reason: no thread, no count, not open, and listed under Disproved by the skeptic", async () => {
    const kept = finding({ title: "Kept high", severity: "high", path: "src/b.ts", line: 1 });
    const dropped = finding({ title: "Dropped medium\nsecond line", path: "src/a.ts", line: 2 });
    const output = OUTPUT([dropped, kept]);
    const { run } = agent({ rulings: [{ id: "c1", ruling: "drop", reason: "`src/a.ts:1` returns before line 2 on that input." }, { id: "c2", ruling: "keep" }] });
    const result = await pass(output.findings, run);
    expect(result.findings).toEqual([kept]);
    const decided = decide(output, result);
    expect(decided.placed.map((p) => p.finding)).toEqual([kept]);
    expect(decided.open).toBe(1);
    expect(decided.body).toContain("**Findings:** 1");
    expect(decided.body).toContain("<summary><b>Disproved by the skeptic</b> (1) · not posted and not counted</summary>");
    expect(decided.body).toContain("- **medium** · **Dropped medium second line** · `src/a.ts:2`: `src/a.ts:1` returns before line 2 on that input.");
    // `howChecked` is the review's, untouched.
    expect(decided.body).toContain("HOW-CHECKED-PROSE the reviewer wrote");
  });

  it("drops every finding at the threshold and leaves a low one, which is recorded as a minor finding and not threaded", async () => {
    const low = finding({ title: "A low one", severity: "low", path: "src/c.ts", line: 1 });
    const output = OUTPUT([finding(), low]);
    const { run } = agent({ rulings: [{ id: "c1", ruling: "drop", reason: "the type at `src/a.ts:1` rules it out." }] });
    const result = await pass(output.findings, run);
    const decided = decide(output, result);
    expect(decided.placed).toEqual([]);
    expect(decided.open).toBe(0);
    expect(decided.minor.map((m) => m.title)).toEqual(["A low one"]);
    expect(decided.verdict.verdict).toBe("approval recommended");
    // Exactly as if the dropped one had never been raised, but for the list of it.
    const never = decide(OUTPUT([low]), { findings: [low] });
    expect(decided.verdict).toEqual(never.verdict);
    expect(decided.minor.map(({ id: _, ...m }) => m)).toEqual(never.minor.map(({ id: _, ...m }) => m));
  });

  it.each([
    ["a keep", { id: "c1", ruling: "keep" as const }],
    ["a drop with an empty reason", { id: "c1", ruling: "drop" as const }],
    ["a ruling for an id that wasn't handed in", { id: "c9", ruling: "drop" as const, reason: "a reason" }],
  ])("leaves the finding exactly as extracted on %s", async (_, ruling) => {
    const output = OUTPUT([finding()]);
    const result = await pass(output.findings, agent({ rulings: [ruling] }).run);
    expect(result.findings).toEqual(output.findings);
    expect(result.record).toEqual({ kind: "ran", disproved: [] });
    expect(decide(output, result)).toEqual(decide(output, { findings: output.findings }));
  });

  it("leaves the finding exactly as extracted where it has no ruling", async () => {
    const output = OUTPUT([finding(), finding({ title: "second", path: "src/b.ts" })]);
    const result = await pass(output.findings, agent({ rulings: [{ id: "c2", ruling: "keep" }] }).run);
    expect(result.findings).toEqual(output.findings);
  });

  it("reads a drop with a blank reason as no reason", () => {
    const parsed = skepticOutputSchema["~standard"].validate({ rulings: [{ id: "c1", ruling: "drop", reason: "   " }] });
    expect(parsed).toEqual({ value: { rulings: [{ id: "c1", ruling: "drop" }] } });
    expect(applySkepticRulings([finding()], skepticCandidates([finding()], "medium"), [{ id: "c1", ruling: "drop" }]).disproved).toEqual([]);
  });

  it("has no field for a severity, a text or an anchor, so a ruling cannot change one", () => {
    const parsed = skepticOutputSchema["~standard"].validate({
      rulings: [{ id: "c1", ruling: "keep", severity: "low", title: "new", body: "new", path: "x.ts", line: 9 }],
    });
    expect(parsed).toEqual({ value: { rulings: [{ id: "c1", ruling: "keep" }] } });
  });

  it.each([
    ["a call that fails", new Error("the agent exited 1")],
    ["output that doesn't parse", new Error("Output validation failed: rulings must be an array")],
  ])("posts every candidate on %s, and the body says the pass did not run", async (_, error) => {
    const output = OUTPUT([finding(), finding({ title: "second", severity: "high", path: "src/b.ts" })]);
    const result = await pass(output.findings, agent(error).run);
    expect(result.findings).toEqual(output.findings);
    expect(result.record).toEqual({ kind: "failed" });
    expect(result.failure).toBe(error.message);
    const decided = decide(output, result);
    expect(decided.placed).toHaveLength(2);
    expect(decided.body).toContain(SKEPTIC_NOT_RUN);
    expect(decided.body).not.toContain("Disproved by the skeptic");
  });

  /**
   * A call that stalls or runs long must end before the job's own time limit
   * does, which would post nothing at all: the pass hands the call a signal
   * its time limit aborts, and stops waiting there whether or not the call
   * honours it.
   */
  it.each([
    ["rejects with the signal's reason, as sandcastle's run does", true],
    ["never settles", false],
  ])("posts every candidate where a call past its time limit %s", async (_, honours) => {
    const output = OUTPUT([finding(), finding({ title: "second", severity: "high", path: "src/b.ts" })]);
    let handed: AbortSignal | undefined;
    const hangs = (_prompt: string, signal: AbortSignal): Promise<SkepticOutput> => {
      handed = signal;
      return new Promise((_resolve, reject) => {
        if (honours) signal.addEventListener("abort", () => reject(signal.reason));
      });
    };
    const result = await skepticPass({ enabled: true, findings: output.findings, threshold: "medium", template: TEMPLATE, context: CONTEXT, timeLimitMs: 20, run: hangs });
    expect(handed?.aborted).toBe(true);
    expect(result.findings).toEqual(output.findings);
    expect(result.record).toEqual({ kind: "failed" });
    expect(result.failure).toMatch(/time limit of 1 minute|timed out|aborted/i);
    expect(decide(output, result).body).toContain(SKEPTIC_NOT_RUN);
  });

  describe("its time limit", () => {
    const NOW = 1_800_000_000_000;
    const at = (minutesAgo: number): string => String(Math.floor((NOW - minutesAgo * MINUTE) / 1000));

    it("is counted from the job's start, not the runner's, so the setup and CI wait before the runner are not given again", () => {
      // The finding's case: own time 5, so a 25-minute job; 3 minutes of
      // setup and the full 15-minute CI wait before the runner, which started
      // 18 minutes into the job. Its review call returned at once.
      const limit = skepticTimeLimitMs({ now: NOW, runnerStarted: NOW, jobStarted: at(18), jobMinutes: "25", variable: "5" });
      expect(NOW + limit).toBe(NOW + (25 - 18) * MINUTE - SKEPTIC_HAND_OVER_MS);
      expect(NOW + limit).toBeLessThan(NOW + 7 * MINUTE);
    });

    it("leaves the hand-over its margin, and is never less than nothing", () => {
      expect(skepticTimeLimitMs({ now: NOW, runnerStarted: NOW, jobStarted: at(10), jobMinutes: "20", variable: "" })).toBe(10 * MINUTE - SKEPTIC_HAND_OVER_MS);
      expect(skepticTimeLimitMs({ now: NOW, runnerStarted: NOW, jobStarted: at(24), jobMinutes: "25", variable: "5" })).toBe(0);
      expect(skepticTimeLimitMs({ now: NOW, runnerStarted: NOW, jobStarted: at(40), jobMinutes: "25", variable: "5" })).toBe(0);
    });

    it("falls back to the review's two allowances from the runner's start where the job's clock is not handed over", () => {
      for (const [jobStarted, jobMinutes] of [["", "25"], [at(1), ""], ["soon", "25"], [at(1), "0"], [at(1), "1.5"]] as const) {
        expect(skepticTimeLimitMs({ now: NOW, runnerStarted: NOW - MINUTE, jobStarted, jobMinutes, variable: "" })).toBe(9 * MINUTE);
      }
      expect(skepticTimeLimitMs({ now: NOW, runnerStarted: NOW, jobStarted: "", jobMinutes: "", variable: "12" })).toBe(24 * MINUTE);
      expect(skepticTimeLimitMs({ now: NOW, runnerStarted: NOW, jobStarted: "", jobMinutes: "", variable: "not a number" })).toBe(10 * MINUTE);
      expect(skepticTimeLimitMs({ now: NOW, runnerStarted: NOW - 11 * MINUTE, jobStarted: "", jobMinutes: "", variable: "5" })).toBe(0);
    });
  });

  it("refuses output that is not one ruling list, so the pass fails safe", () => {
    for (const raw of [{}, { rulings: "keep" }, { rulings: [{ id: "c1", ruling: "maybe" }] }, { rulings: [{ ruling: "keep" }] }]) {
      expect(skepticOutputSchema["~standard"].validate(raw)).toHaveProperty("issues");
    }
  });
});
