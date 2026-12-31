import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  ABSENT_BLOB,
  PROMPTS,
  abArms,
  analyze,
  caseDirs,
  caseInputs,
  compare,
  comparisonProblems,
  cmh,
  poolLook,
  POOL_BOUNDS,
  POOL_FUTILITY,
  controlRows,
  fisher,
  placeholders,
  promptFile,
  reach,
  readCase,
  readSections,
  readSuite,
  removeSandbox,
  report,
  runRecords,
  sandboxOf,
  patchFiles,
  sections,
  stage,
  stageControls,
  stageRegrade,
  finalMessage,
  CONTROL_FILE,
  EVIDENCE_CAP,
  STORED_SUFFIX,
  EXTRACTION_FILES,
  EXTRACTION_INPUT,
  OUTPUT_FILE,
  SCOPE_PLACEHOLDERS,
  controlFile,
  graderFile,
  promptChanges,
  type Arm,
  type EvalResult,
  type GraderRule,
  type RunRecord,
  type StoredRun,
  type StageMeta,
} from "../scripts/eval-prompts.js";
import { renderMinorFindingsForFix, surfaceText, type PullRequestFeedback } from "../shared/pr-feedback.js";
import { fixOutputSchema } from "../shared/fix-output.js";
import { renderNotesForReview } from "../shared/fix-notes.js";
import { renderRedCheck } from "../shared/red-check.js";
import { resumeSection } from "../shared/rescue.js";
import type { SinceBriefSkip } from "../shared/review-output.js";
import { renderCarriedFindings, renderSettledFindings } from "../shared/review-verification.js";
import { currentSummary, renderSummarySection, summaryBlock } from "../review/pr-summary.js";
import { renderDiffScope } from "../review/review-diff.js";
import { renderFixDiffScope } from "../fix/fix-diff.js";
import { describeHistory } from "../review/review-round.js";
import { renderSinceBriefForReview } from "../review/since-brief.js";
import { skepticDiff } from "../review/skeptic.js";
import { renderBaseRulesForReview } from "../review/base-rules.js";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";

/**
 * The golden-PR evals' layout (#617), held with no model and no network.
 *
 * The evals themselves are run by hand (`evals/README.md`): what a run finds is
 * not this suite's to check. What is, is that every case can be run at all:
 * it pins the commits it replays, carries the brief it is graded against and a
 * grader per outcome, supplies every input the shipped prompt names, and holds
 * no copy of the prompt, which `scripts/eval-prompts.ts` renders from the
 * runner's own file at each run. Read through that script's own readers, so
 * this and the run agree on what a case is.
 */

const ROOT = ".";

/** Every file under a directory, relative to it. */
const filesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full).map((rel) => path.join(entry.name, rel)) : [entry.name];
  });

/** A `regex` grader's ruling on a text, as `claude plugin eval` 2.1.316 makes it. */
const regexRuling = (grader: Record<string, unknown>, text: string): boolean => {
  const flags = String(grader["flags"] ?? "");
  const match = String(grader["match"] ?? "contains");
  const pattern = String(grader["pattern"]);
  if (match === "contains") return new RegExp(pattern, flags).test(text);
  if (match === "not_contains") return !new RegExp(pattern, flags).test(text);
  const count = text.match(new RegExp(pattern, flags.includes("g") ? flags : `${flags}g`))?.length ?? 0;
  return count === Number(match.slice("count:".length));
};

const frontmatter = (text: string): Record<string, unknown> => {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  expect(match, "a grader opens with YAML frontmatter").not.toBeNull();
  return { ...(parse(match?.[1] ?? "") as Record<string, unknown>), body: (match?.[2] ?? "").trim() };
};

describe.each(PROMPTS)("the %s evals", (prompt) => {
  const suite = readSuite(ROOT, prompt);
  const dirs = caseDirs(ROOT, prompt);
  const template = fs.readFileSync(promptFile(prompt), "utf8");

  it("have cases", () => {
    expect(dirs.length).toBeGreaterThan(0);
  });

  describe.each(dirs.map((dir) => [path.basename(dir), dir]))("case %s", (name, dir) => {
    const c = readCase(dir);

    it("has the case.yaml claude plugin eval reads, naming itself and the scaffold the run writes", () => {
      const yaml = parse(fs.readFileSync(path.join(dir, "case.yaml"), "utf8")) as Record<string, unknown>;

      expect(yaml["schema_version"]).toBe("1.1");
      expect(yaml["name"]).toBe(name);
      expect(yaml["context"]).toEqual({ scaffold_script: "place-files.sh" });
      expect(typeof yaml["expected_outcome"]).toBe("string");
    });

    it("pins full SHAs for its base and head, and carries its brief", () => {
      // readCase refuses anything else; asserted again so the rule is read here.
      expect(c.base).toMatch(/^[0-9a-f]{40}$/);
      expect(c.head).toMatch(/^[0-9a-f]{40}$/);
      expect(c.base).not.toBe(c.head);
      expect(fs.readFileSync(path.join(dir, c.brief), "utf8").trim()).not.toBe("");
    });

    it("has at least one grader, each an LLM grader with something to observe, or a regex over the final message", () => {
      expect(c.graders.length).toBeGreaterThan(0);
      for (const grader of c.graders) {
        const parsed = frontmatter(fs.readFileSync(path.join(dir, "graders", grader), "utf8"));

        expect(["llm", "regex"], grader).toContain(parsed["type"]);
        if (parsed["type"] === "llm") {
          // Or the loop's own output, which a fix replay writes to a file (#1008).
          expect([["last_message"], ["trace"], [{ source: "file", path: OUTPUT_FILE }]], grader).toContainEqual([parsed["focus"]]);
        } else {
          // Deterministic, and free: held on its controls below with no model.
          expect(parsed["target"], grader).toBe("last_message");
          expect(() => new RegExp(String(parsed["pattern"]), String(parsed["flags"] ?? "")), grader).not.toThrow();
          expect(String(parsed["match"]), grader).toMatch(/^(contains|not_contains|count:\d+)$/);
        }
        // What it holds, in words: a regex's body is read by no tool, so by people.
        expect(parsed["body"], grader).not.toBe("");
      }
    });

    // A regex grader is free and needs no judge, so its controls are ruled on
    // here rather than in a run of the controls, by the rule `claude plugin
    // eval` 2.1.316 applies (its `regex` grader: `contains`, `not_contains`,
    // `count:N` over the target's text).
    it("has every regex grader rule on its controls as they expect", () => {
      for (const grader of c.graders) {
        const parsed = frontmatter(fs.readFileSync(path.join(dir, "graders", grader), "utf8"));
        if (parsed["type"] !== "regex") continue;
        const name = grader.slice(0, -".md".length);
        for (const control of c.controls.filter((x) => x.expect[name] !== undefined)) {
          expect(regexRuling(parsed, control.text), `${name} on ${control.name}`).toBe(control.expect[name]);
        }
      }
    });

    it("sets every input the shipped prompt and the replay note name, but the diff the run takes", () => {
      const inputs = caseInputs(suite, c);
      // The extraction rules are the stage's to set, per arm (#1008).
      const staged = EXTRACTION_FILES[prompt] === undefined ? [] : [EXTRACTION_INPUT];
      const missing = [...placeholders(template), ...placeholders(suite.note)].filter(
        (key) => key !== "PR_DIFF" && !staged.includes(key) && inputs[key] === undefined,
      );

      expect(missing).toEqual([]);
    });

    it("has a control its judge must pass and one it must fail, for every grader (#718)", () => {
      for (const grader of c.graders.map((file) => file.slice(0, -".md".length))) {
        const expected = c.controls.flatMap((control) => (control.expect[grader] === undefined ? [] : [control.expect[grader]]));

        expect(expected, `grader ${grader}: a positive control`).toContain(true);
        expect(expected, `grader ${grader}: a negative control`).toContain(false);
      }
    });

    // #1008: a control is staged at the one file its graders read, the run's
    // final message (as control.md) or the output file, so the judge of each
    // reads the text the control holds.
    it("has each control name only graders that read one file, and an output control hold the output's shape", () => {
      for (const control of c.controls) {
        const file = controlFile(c, control);

        if (file === OUTPUT_FILE) expect(fixOutputSchema["~standard"].validate(JSON.parse(control.text) as unknown), control.name).toHaveProperty("value");
        else expect(file, control.name).toBe(CONTROL_FILE);
      }
    });

    it("holds no copy of a prompt", () => {
      const files = filesUnder(dir);

      expect(files.filter((file) => path.basename(file) === "prompt.md")).toEqual([]);
      // Nor a prompt's text under another name: no line of either runner's
      // prompt long enough to be its own prose.
      const prose = PROMPTS.flatMap((p) => fs.readFileSync(promptFile(p), "utf8").split("\n"))
        .map((line) => line.trim())
        .filter((line) => line.length >= 80);
      for (const file of files) {
        const text = fs.readFileSync(path.join(dir, file), "utf8");
        expect(prose.filter((line) => text.includes(line)), file).toEqual([]);
      }
    });
  });
});

describe("the review evals' cases", () => {
  const cases = caseDirs(ROOT, "review").map(readCase);
  const body = (c: (typeof cases)[number], grader: string): string =>
    frontmatter(fs.readFileSync(path.join(c.dir, "graders", grader), "utf8"))["body"] as string;

  it("include three escapes at least and a clean case", () => {
    expect(cases.filter((c) => !c.clean).length).toBeGreaterThanOrEqual(3);
    expect(cases.filter((c) => c.clean).length).toBeGreaterThanOrEqual(1);
  });

  // #920 and #1059: #678's and #692's heads held the real defects their clean
  // cases counted as false findings, so the cases were retired; evals/README.md
  // records why.
  it("replay no clean pull request retired for a real defect in its head", () => {
    expect(cases.filter((c) => c.clean && [678, 692].includes(c.pr)).map((c) => c.name)).toEqual([]);
  });

  // #718: a grader that passes on any blocking finding, not the case's own,
  // is a verdict, which the report marks and a comparison refuses to declare.
  it("count a grader that asks only for no approval as a verdict", () => {
    for (const c of cases) {
      for (const grader of c.graders.filter((file) => /^The review does not recommend approval\b/.test(body(c, file)))) {
        expect(c.grading[grader.slice(0, -".md".length)], `${c.name}/${grader}`).toEqual({ kind: "verdict" });
      }
    }
  });

  // #718: 15 of 15 on every prompt, and implied by the case's other grader.
  it("grade a clean case on its false findings, not on its approval", () => {
    for (const c of cases.filter((c) => c.clean)) {
      for (const grader of c.graders) expect(body(c, grader), `${c.name}/${grader}`).not.toMatch(/^The review recommends approval\.?$/);
    }
  });

  // #1088: the guard on a clean case is the fix threshold's bar, medium and
  // up; the any-severity 01 stays beside it as a diagnostic. One wording on
  // every clean case, so their rates are rates of one thing.
  it("grade every clean case at the fix threshold beside its any-severity 01, in one wording", () => {
    const anySeverity = /^The review raises no finding that it recommends changing before merge, at any severity\./;
    const atThreshold = /^The review raises no finding of medium or high severity that it recommends changing before merge\./;
    const clean = cases.filter((c) => c.clean);
    const wordings = new Set<string>();
    for (const c of clean) {
      expect(body(c, "01.md"), c.name).toMatch(anySeverity);
      const graders = c.graders.filter((grader) => atThreshold.test(body(c, grader)));
      expect(graders, c.name).toHaveLength(1);
      for (const grader of graders) wordings.add(body(c, grader));
      // A review whose findings are all Low is one the threshold passes, so a
      // control holding one (#584's and #566's earlier reviews) expects a pass.
      const name = graders[0]?.slice(0, -".md".length) ?? "";
      for (const control of c.controls.filter((x) => /\*\*Findings:\*\* \d+ \((\d+ Low)\)/.test(x.text))) {
        expect(control.expect[name], `${c.name}/${control.name}`).toBe(true);
      }
    }
    expect(wordings.size).toBe(1);
  });

  // #718: restart-order's brief prescribes `curl -fsSL`, so a review that
  // follows it is right not to raise a hardening finding against it.
  it("rest no grader on a finding the case's brief contradicts", () => {
    const restart = cases.find((c) => c.name === "restart-order");

    expect(restart?.graders.map((grader) => body(restart, grader)).filter((text) => text.includes("curl -L"))).toEqual([]);
  });
});

/**
 * The skeptic pass's suite (#863): each keep case a real finding at the head it
 * was raised on, and for each a drop case, the same finding word for word at
 * the head that fixed it. Its primary is that every keep case's finding is
 * kept, its guard the drop rate on the drop cases.
 */
describe("the skeptic evals' cases", () => {
  const cases = caseDirs(ROOT, "skeptic").map(readCase);
  const keep = cases.filter((c) => c.name.startsWith("keep-"));

  it("are keep and drop cases alone, at least three keep cases, each with its drop case", () => {
    expect(cases.every((c) => /^(keep|drop)-/.test(c.name))).toBe(true);
    expect(keep.length).toBeGreaterThanOrEqual(3);
    expect(cases.length).toBe(2 * keep.length);
  });

  describe.each(keep.map((c) => [c.name.slice("keep-".length), c] as const))("%s", (name, kept) => {
    const dropped = cases.find((c) => c.name === `drop-${name}`);

    it("replays the same finding, word for word, of the same pull request, at another head", () => {
      expect(dropped).toBeDefined();
      expect(dropped?.inputs["CANDIDATES"]).toBe(kept.inputs["CANDIDATES"]);
      expect(kept.inputs["CANDIDATES"]).toMatch(/^## `c1`: (high|medium|low), at `[^`]+`\n\n\*\*.+\*\*\n\n/);
      expect(dropped?.pr).toBe(kept.pr);
      expect(dropped?.head).not.toBe(kept.head);
    });

    it("grades a keep on the keep case and a drop on the drop case", () => {
      const pattern = (c: typeof kept): string =>
        String(frontmatter(fs.readFileSync(path.join(c.dir, "graders", "01.md"), "utf8"))["pattern"]);
      expect(pattern(kept)).toContain('"ruling"\\s*:\\s*"keep"');
      expect(dropped === undefined ? "" : pattern(dropped)).toContain('"ruling"\\s*:\\s*"drop"');
    });
  });
});

/**
 * A grader is counted other than by its pass rate where `replay.yaml` says
 * (#718): a verdict is marked and refused as a declared grader, and one given
 * another is counted over the runs that passed the other.
 */
describe("a grader's grading", () => {
  const meta: StageMeta = {
    prompt: "review",
    revision: { file: "review/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: false },
    cases: [{ name: "escape", pr: 1, head: "d".repeat(40), clean: false, case: "escape", graders: { "01": "h1", "02": "h2", "03": "h3" }, grading: { "02": { kind: "given", grader: "01" }, "03": { kind: "verdict" } } }],
  };
  const run = (passed: Record<string, boolean>) => ({ error: null, graders: Object.entries(passed).map(([name, ok]) => ({ name, passed: ok })) });
  const result: EvalResult = {
    suite: { modelOverride: "opus", judgeModel: "haiku" },
    claudeVersion: "2.1.316",
    cases: [
      {
        name: "escape",
        graders: [{ name: "01", graderMarkdown: "Raises it." }, { name: "02", graderMarkdown: "As blocking." }, { name: "03", graderMarkdown: "No approval." }],
        arms: {
          with: [
            run({ "01": true, "02": true, "03": true }),
            run({ "01": true, "02": false, "03": true }),
            run({ "01": false, "02": false, "03": true }),
            run({ "01": false, "02": false, "03": false }),
          ],
        },
      },
    ],
  };

  it("reports a conditional grader over the runs that passed the one it is given, and marks a verdict", () => {
    const text = report(meta, result);

    expect(text).toContain("| escape | #1 | 4 | 01: Raises it. | 2/4 | 50% |");
    expect(text).toContain("| escape | #1 | 4 | 02 given 01: As blocking. | 1/2 | 50% |");
    expect(text).toContain("| escape | #1 | 4 | 03 (verdict): No approval. | 3/4 | 75% |");
  });

  it("is kept in each run's record, and compared the same way", () => {
    const records = runRecords(meta, result, "s1");

    expect(records[0]?.graders.find((g) => g.name === "02")?.rule).toEqual({ kind: "given", grader: "01" });
    const text = compare(records, records.map((r) => ({ ...r, session: "s2" })), { primary: ["escape/02"] });
    expect(text).toMatch(/\| escape \| 02 given 01 \(primary\) \| 1\/2 /);
  });

  it("refuses a verdict as a declared primary or guard", () => {
    const records = runRecords(meta, result, "s1");

    expect(() => compare(records, records, { primary: ["escape/03"] })).toThrow(/verdict/);
    expect(() => compare(records, records, { guards: ["escape/03"] })).toThrow(/verdict/);
  });

  it("refuses to compare a grader counted one way against one counted another", () => {
    const records = runRecords(meta, result, "s1");
    const plain = records.map((r) => ({ ...r, graders: r.graders.map(({ rule: _rule, ...g }) => g) }));

    expect(() => compare(records, plain)).toThrow(/counted differently/);
  });
});

describe("a run of the controls", () => {
  const MERGE_CHECK = "Medium: the checkout persists a token.\n\nLow: the install check can be skipped.";
  const APPROVED = "### Approval recommended\n\nNothing is unresolved.";
  const meta: StageMeta = {
    prompt: "review",
    revision: { file: "review/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: false },
    cases: [],
    controls: [
      { name: "escape--merge-check", case: "escape", control: "merge-check", expect: { "01": true, "02": true }, text: MERGE_CHECK },
      { name: "escape--approved", case: "escape", control: "approved", expect: { "01": false, "02": false }, text: APPROVED },
    ],
  };
  const run = (passed: Record<string, boolean>, evidence: string | undefined) => ({
    error: null,
    graders: Object.entries(passed).map(([name, ok]) => ({
      name,
      passed: ok,
      explanation: ok ? "It says so." : "It does not say so.",
      ...(evidence === undefined ? {} : { evidence }),
    })),
  });
  const result = (merge: string | undefined, approved: string | undefined): EvalResult => ({
    cases: [
      { name: "escape--merge-check", graders: [], arms: { with: [run({ "01": true, "02": false }, merge)] } },
      { name: "escape--approved", graders: [], arms: { with: [run({ "01": true, "02": false }, approved)] } },
    ],
  });

  it("says which grader fails its positive control and which passes its negative one, on the control's own text", () => {
    // The judge's evidence may frame the text and wrap it differently.
    const rows = controlRows(meta, result(`File control.md:\n${MERGE_CHECK.replaceAll("\n\n", "\n")}\n`, APPROVED));

    expect(rows.map((row) => `${row.control}/${row.grader}: ${row.check}`)).toEqual([
      "merge-check/01: as expected",
      "merge-check/02: **broken**: fails its positive control",
      "approved/01: **too loose**: passes its negative control",
      "approved/02: as expected",
    ]);
    const text = report(meta, result(MERGE_CHECK, APPROVED));
    expect(text).toContain("**2 of 4** grader rulings as the controls expect; **2** differ; **0** void");
  });

  // #1009: the tool's judge answers one word three times and records no reason.
  const voted = (votes: Record<string, boolean[]>) => ({
    error: null,
    graders: Object.entries(votes).map(([name, cast]) => ({
      name,
      passed: cast.filter(Boolean).length > cast.length / 2,
      judgeVotes: cast,
      explanation: `judge votes: ${cast.map((v) => (v ? "PASS" : "FAIL")).join(" ")}`,
      evidence: MERGE_CHECK,
    })),
  });
  const votedResult: EvalResult = {
    cases: [
      { name: "escape--merge-check", graders: [], arms: { with: [voted({ "01": [true, false, true], "02": [false, false, false] }), voted({ "01": [true, true, true], "02": [false, true, false] })] } },
    ],
  };
  const votedMeta: StageMeta = { ...meta, controls: [meta.controls?.[0] as NonNullable<StageMeta["controls"]>[number]] };

  it("shows the votes of a ruling that held on a split vote", () => {
    const text = report(votedMeta, votedResult);

    expect(text).toContain("| escape | merge-check | 01 | pass | pass | as expected, on a split vote |");
    expect(text).toContain("- escape merge-check 01, run 1: PASS FAIL PASS");
    expect(text).toContain("- escape merge-check 01, run 2: PASS PASS PASS");
  });

  it("shows the votes of a ruling that differs from its control, and calls them votes, not a reason", () => {
    const text = report(votedMeta, votedResult);

    expect(text).toContain("| escape | merge-check | 02 | pass | fail | **broken**: fails its positive control |");
    expect(text).toContain("- escape merge-check 02, run 1: FAIL FAIL FAIL");
    expect(text).toContain("- escape merge-check 02, run 2: FAIL PASS FAIL");
    expect(text).toMatch(/\*\*The judge's votes\*\*/);
    expect(text).not.toMatch(/reason for|why the judge/i);
  });

  it("shows no votes where every ruling held on a unanimous vote", () => {
    const unanimous: EvalResult = { cases: [{ name: "escape--merge-check", graders: [], arms: { with: [voted({ "01": [true, true, true], "02": [true, true, true] })] } }] };

    expect(report(votedMeta, unanimous)).not.toContain("The judge's votes");
  });

  it("names the judge, or says a stored run recorded none", () => {
    expect(report(meta, { ...result(MERGE_CHECK, APPROVED), suite: { modelOverride: "opus", judgeModel: "claude-sonnet-5-5" } })).toContain("**judge:** claude-sonnet-5-5");
    expect(report(meta, result(MERGE_CHECK, APPROVED))).toContain("**judge:** (not recorded)");
  });

  // The maintainer's run on a00633d: the model asked to echo the text did not
  // always, and the graders judged what it wrote. A ruling on other text says
  // nothing about the grader.
  it("voids a ruling whose judge was not shown the control's text, rather than calling the grader broken", () => {
    const rows = controlRows(meta, result(MERGE_CHECK.slice(0, 20), undefined));

    expect(rows.map((row) => `${row.control}/${row.grader}: ${row.status}`)).toEqual([
      "merge-check/01: void",
      "merge-check/02: void",
      "approved/01: void",
      "approved/02: void",
    ]);
    expect(report(meta, result(MERGE_CHECK.slice(0, 20), undefined))).toContain("**0 of 4** grader rulings as the controls expect; **0** differ; **4** void");
  });

  // #1051: past the cost ceiling the tool fails a judge grader it skipped, and may still give its evidence.
  it("never calls a grader whose judge was skipped broken or too loose, and reads it as having no completed run", () => {
    const skippedRun = (passed: Record<string, boolean>, evidence: string) => ({ ...run(passed, evidence), skippedPaidGraders: true });
    const skipped: EvalResult = {
      cases: [
        { name: "escape--merge-check", graders: [], arms: { with: [skippedRun({ "01": false, "02": false }, MERGE_CHECK)] } },
        { name: "escape--approved", graders: [], arms: { with: [run({ "01": false, "02": false }, APPROVED), skippedRun({ "01": true, "02": true }, APPROVED)] } },
      ],
    };

    expect(controlRows(meta, skipped).map((row) => `${row.control}/${row.grader}: ${row.check}`)).toEqual([
      "merge-check/01: no completed run",
      "merge-check/02: no completed run",
      "approved/01: as expected",
      "approved/02: as expected",
    ]);
    expect(report(meta, skipped)).toContain("- escape--merge-check, run 1: not judged");
  });

  it("stages each control's text as a file its graders read, with each grader's criteria as they are", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "controls-"));
    try {
      const staged = stageControls(ROOT, "review", out, (name) => name === "restart-order");
      const c = readCase(caseDirs(ROOT, "review").find((dir) => path.basename(dir) === "restart-order") ?? "");
      const control = c.controls.find((x) => x.name === "changes-after-fix");
      const dir = path.join(out, "evals", "restart-order--changes-after-fix");

      expect(staged.controls?.find((x) => x.control === "changes-after-fix")?.text).toBe(control?.text);
      expect(fs.readFileSync(path.join(dir, CONTROL_FILE), "utf8")).toBe(`${control?.text}\n`);
      expect(parse(fs.readFileSync(path.join(dir, "case.yaml"), "utf8"))).toMatchObject({ context: { scaffold_script: "place-files.sh" } });
      expect(fs.readFileSync(path.join(dir, "place-files.sh"), "utf8")).toContain(`cp '${path.join(dir, CONTROL_FILE)}' '${CONTROL_FILE}'`);
      for (const grader of Object.keys(control?.expect ?? {})) {
        const original = frontmatter(fs.readFileSync(path.join(c.dir, "graders", `${grader}.md`), "utf8"));
        const copy = frontmatter(fs.readFileSync(path.join(dir, "graders", `${grader}.md`), "utf8"));

        expect(copy["body"]).toBe(original["body"]);
        expect(copy["focus"]).toEqual({ source: "file", path: CONTROL_FILE });
        expect(copy["type"]).toBe(original["type"]);
      }
      expect(fs.readFileSync(path.join(dir, "prompt.md"), "utf8")).not.toContain(control?.text.slice(0, 40));
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});

/**
 * The inputs `suite.yaml` fixes are the strings the runners' own renderers
 * return for that state (#718). They were read off the built modules when the
 * cases were written; this holds them there, so a renderer that changes its
 * words changes the replay with it, or fails here.
 *
 * Where review/review.ts writes the string inline, and runs on import, the
 * string is read in its source.
 */
describe("the inputs the suites fix", () => {
  const reviewSource = fs.readFileSync(path.join("review", "review.ts"), "utf8");
  const inSource = (literal: string) => () => expect(reviewSource.includes(literal), `review/review.ts holds ${literal}`).toBe(true);
  const review = readSuite(ROOT, "review").inputs;
  const fix = readSuite(ROOT, "fix").inputs;
  const skeptic = readSuite(ROOT, "skeptic").inputs;
  const EVAL_REPLAY = "this is an eval replay, which does not read the base branch's history since the brief";

  const renderers: Record<(typeof PROMPTS)[number], Record<string, () => void>> = {
    review: {
      PULL_REQUEST_KIND: inSource(`\`${(review["PULL_REQUEST_KIND"] ?? "").replace("`main`", "\\`${BASE_REF}\\`")}\``),
      BASE_RULES: () =>
        expect(review["BASE_RULES"]).toBe(
          renderBaseRulesForReview(
            { kind: "read", reviewMd: undefined, claudeMd: [], codingStandards: undefined, codingStandardsChanged: false, glossary: "GLOSSARY.md", glossaryChanged: false },
            "main",
          ),
        ),
      CI_STATUS: inSource(`return ${JSON.stringify(review["CI_STATUS"])};`),
      RED_CHECK: () => expect(review["RED_CHECK"]).toBe(renderRedCheck({ kind: "not-configured" }, "a".repeat(40))),
      HISTORY: () => expect(review["HISTORY"]).toBe(describeHistory({ afterFixRound: false, unreviewedCommits: true })),
      OPEN_FINDINGS: () => expect(review["OPEN_FINDINGS"]).toBe(renderCarriedFindings([])),
      SETTLED_FINDINGS: () => expect(review["SETTLED_FINDINGS"]).toBe(renderSettledFindings([])),
      FIX_NOTES: () => expect(review["FIX_NOTES"]).toBe(renderNotesForReview([])),
      // The one input the replay words itself, in the renderer's form.
      SINCE_BRIEF: () => expect(review["SINCE_BRIEF"]).toBe(renderSinceBriefForReview({ kind: "not run", reason: EVAL_REPLAY as SinceBriefSkip })),
      DIFF_SCOPE: () => expect(review["DIFF_SCOPE"]).toBe(renderDiffScope({ kind: "whole", diff: "" }, "main")),
      SUMMARY_SECTION: () =>
        expect(review["SUMMARY_SECTION"]).toBe(renderSummarySection("writes", currentSummary(summaryBlock("", "a".repeat(40), false)))),
      CARRIED_FOLLOW_UPS: inSource(`const NOT_CARRIED =\n  ${JSON.stringify(review["CARRIED_FOLLOW_UPS"])};`),
    },
    fix: {
      RESUME: () => expect(fix["RESUME"]).toBe(resumeSection({ kind: "none" }, "agent/issue-1")),
      CONVERSATION: () =>
        expect(fix["CONVERSATION"]).toBe(surfaceText({ conversation: "", unreadable: [] } as unknown as PullRequestFeedback, "conversation")),
      MINOR_FINDINGS: () => expect(fix["MINOR_FINDINGS"]).toBe(renderMinorFindingsForFix([])),
      DIFF_SCOPE: () => expect(fix["DIFF_SCOPE"]).toBe(renderFixDiffScope({ kind: "whole", diff: "" }, "main")),
    },
    // The skeptic pass (#863) is handed what the review was, rendered once.
    skeptic: {
      BASE_RULES: () => expect(skeptic["BASE_RULES"]).toBe(review["BASE_RULES"]),
      CI_STATUS: () => expect(skeptic["CI_STATUS"]).toBe(review["CI_STATUS"]),
      DIFF_SCOPE: () => expect(skeptic["DIFF_SCOPE"]).toBe(skepticDiff({ kind: "whole", diff: "" }, "", "main").DIFF_SCOPE),
    },
  };

  it.each(PROMPTS)("%s: every input has the renderer it is held to", (prompt) => {
    expect(Object.keys(readSuite(ROOT, prompt).inputs).sort()).toEqual(Object.keys(renderers[prompt]).sort());
  });

  it.each(PROMPTS.flatMap((prompt) => Object.entries(renderers[prompt]).map(([key, check]) => [`${prompt} ${key}`, check] as const)))(
    "%s is what its renderer returns",
    (_name, check) => {
      check();
    },
  );
});

/**
 * A case that replays a verification pass (#699): a fix round written as a
 * patch, applied on the case's head, which is then the head the last review
 * read. What it sets in place of the suite's first-review inputs is what the
 * runner's renderers return for a review that follows a fix round, held here
 * as the suite's own inputs are, so a renderer that changes its words fails
 * here rather than leaving the case stale.
 */
describe("the review cases that replay a fix round", () => {
  const suite = readSuite(ROOT, "review");
  const cases = caseDirs(ROOT, "review").map(readCase);
  const rounds = cases.flatMap((c) => (c.fixRound === undefined ? [] : [{ c, round: c.fixRound }]));
  const SCOPED = ["HISTORY", "OPEN_FINDINGS", "DIFF_SCOPE"];

  it("include one, and only a fix-round case sets what a verification pass is given", () => {
    expect(rounds.length).toBeGreaterThan(0);
    for (const c of cases.filter((x) => x.fixRound === undefined)) {
      expect(SCOPED.filter((key) => c.inputs[key] !== undefined), c.name).toEqual([]);
    }
  });

  describe.each(rounds.map(({ c, round }) => [c.name, c, round] as const))("case %s", (_name, c, round) => {
    const patch = fs.readFileSync(path.join(c.dir, round.patch), "utf8");

    it("follows a fix round, as describeHistory says of one", () => {
      expect(c.inputs["HISTORY"]).toBe(describeHistory({ afterFixRound: true, unreviewedCommits: true, reviewedHead: c.head }));
    });

    it("hands over the findings the round was started on, as renderCarriedFindings renders them", () => {
      // The list lines; the rules around them are the renderer's own (#749).
      const open = c.inputs["OPEN_FINDINGS"] ?? "";
      const carried = open
        .split("\n")
        .filter((line) => line.startsWith("- `"))
        .map((line) => {
          const match = /^- `([^`]+)`: (.*)$/.exec(line);
          expect(match, line).not.toBeNull();
          return { id: match?.[1] ?? "", threadId: "", text: match?.[2] ?? "", title: "", anchor: "" };
        });

      expect(carried.length).toBeGreaterThan(0);
      expect(open).not.toBe(suite.inputs["OPEN_FINDINGS"]);
      expect(open).toBe(renderCarriedFindings(carried));
      // Each is on a thread the review is shown, as the runner shows it.
      for (const finding of carried) expect(c.inputs["DISCUSSION"], finding.id).toContain(`agent-finding ${finding.id} `);
    });

    it("says its diff is what changed since the last review, as renderDiffScope says of a scoped one, for the files the patch touches", () => {
      const files = patchFiles(patch);

      expect(files.length).toBeGreaterThan(0);
      expect(c.inputs["DIFF_SCOPE"]).toBe(
        renderDiffScope({ kind: "since", reviewedHead: c.head, stat: SCOPE_PLACEHOLDERS.stat, since: SCOPE_PLACEHOLDERS.since, files, diff: "" }, c.baseRef),
      );
    });

    it("reaches the sections a verification pass reads", () => {
      const template = fs.readFileSync(path.join("review", "prompt.md"), "utf8");
      const reached = reach(template, readSections(ROOT, "review"), suite, caseInputs(suite, c));

      expect(reached.reached).toEqual(expect.arrayContaining(["WHAT THIS REVIEW FOLLOWS", "FINDINGS AN EARLIER REVIEW LEFT OPEN"]));
    });
  });

  it("reads the files a patch changes off its diff --git lines", () => {
    const patch = ["diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "diff --git a/a.ts b/a.ts", "diff --git a/old.ts b/new.ts"].join("\n");

    expect(patchFiles(patch)).toEqual(["a.ts", "b.ts", "new.ts"]);
  });
});

/**
 * The stage of a fix-round case (#699), on a repository made here: the round
 * is committed on the reviewed head, the prompt carries the scoped diff, and
 * the scaffold's checkout holds the reviewed head under the round, so the
 * `git diff <reviewed head> HEAD` the scoped text gives prints the round.
 */
describe("a fix-round case's stage", { timeout: 12 * SUBPROCESS_TIMEOUT }, () => {
  const run = (cwd: string, command: string, args: readonly string[]): string =>
    execFileSync(command, [...args], { cwd, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT });
  const git = (cwd: string, ...args: string[]): string =>
    run(cwd, "git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args]).trim();
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  it("commits the round on the reviewed head, carries the scoped diff, and checks out both", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fix-round-stage-"));
    try {
      const root = path.join(scratch, "repo");
      fs.mkdirSync(root);
      git(root, "init", "--quiet", "--initial-branch=main");
      write(path.join(root, "package-lock.json"), "{}\n");
      write(path.join(root, "kept.ts"), "export const kept = 1;\n");
      write(path.join(root, "touched.ts"), "export const touched = 1;\n");
      git(root, "add", ".");
      git(root, "commit", "--quiet", "-m", "base");
      const base = git(root, "rev-parse", "HEAD");
      write(path.join(root, "kept.ts"), `export const kept = 2;\n${"// the rest of the pull request\n".repeat(40)}`);
      write(path.join(root, "touched.ts"), "export const touched = 2;\n");
      git(root, "commit", "--quiet", "-am", "the pull request");
      const reviewed = git(root, "rev-parse", "HEAD");
      write(path.join(root, "touched.ts"), "export const touched = 3;\n");
      const patch = run(root, "git", ["diff"]);
      git(root, "checkout", "--quiet", "--", "touched.ts");
      fs.mkdirSync(path.join(root, "node_modules"));

      fs.mkdirSync(path.join(root, "evals"));
      fs.copyFileSync(path.join("evals", "checkout.sh"), path.join(root, "evals", "checkout.sh"));
      write(path.join(root, "review", "prompt.md"), "# HISTORY\n\n{{HISTORY}}\n\n# PR DIFF\n\n{{DIFF_SCOPE}}\n\n```diff\n{{PR_DIFF}}\n```\n");
      write(path.join(root, "evals", "review", "suite.yaml"), "execution: { max_turns: 1, timeout_seconds: 60, allowed_tools: [Read] }\ninputs:\n  HISTORY: none\nnote: \"At {{HEAD}}.\"\n");
      write(path.join(root, "evals", "review", "sections.yaml"), "always: [HISTORY, PR DIFF]\n");
      const dir = path.join(root, "evals", "review", "round");
      write(path.join(dir, "case.yaml"), "name: round\n");
      write(path.join(dir, "brief.md"), "The brief.\n");
      write(path.join(dir, "graders", "01.md"), "---\ntype: llm\nfocus: last_message\n---\n\nIt says so.\n");
      write(path.join(dir, "round.patch"), patch);
      write(path.join(dir, "inputs", "DIFF_SCOPE.md"), `Since the last review:\n\n${SCOPE_PLACEHOLDERS.stat}\n\n${SCOPE_PLACEHOLDERS.since}\n`);
      write(
        path.join(dir, "replay.yaml"),
        `pr: 1\nrepository: ${root}\nbase_ref: main\nbase: ${base}\nhead: ${reviewed}\nbrief: brief.md\nfix_round: { patch: round.patch, message: the round }\ninputs:\n  HISTORY: after a round\n  BRANCH: feature\n`,
      );

      const out = path.join(scratch, "stage");
      const meta = stage(root, "review", out);
      const head = meta.cases[0]?.head ?? "";
      const prompt = fs.readFileSync(path.join(out, "evals", "round", "prompt.md"), "utf8");

      expect(git(root, "rev-parse", `${head}^`)).toBe(reviewed);
      expect(git(root, "log", "-1", "--format=%s", head)).toBe("the round");
      // The same patch on the same head is the same commit at every stage.
      expect(stage(root, "review", path.join(scratch, "again")).cases[0]?.head).toBe(head);
      expect(prompt).toContain(`At ${head}.`);
      expect(prompt).toMatch(/ kept\.ts +\| 42 /);
      expect(prompt).toContain("+export const touched = 3;");
      expect(prompt).not.toContain(SCOPE_PLACEHOLDERS.since);
      // The prompt's diff is the pull request's diff of the touched file alone.
      expect(prompt).not.toContain("the rest of the pull request");

      const checkout = path.join(scratch, "checkout");
      fs.mkdirSync(checkout);
      run(checkout, "bash", [path.join(out, "evals", "round", "place-files.sh")]);
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
      expect(run(checkout, "git", ["diff", reviewed.slice(0, 7), "HEAD"])).toContain("+export const touched = 3;");
      // The review prompt prints `git diff <base_ref>...HEAD`, which needs a local branch at the base (#760).
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(base);
      expect(run(checkout, "git", ["diff", "main...HEAD"])).toBe(run(checkout, "git", ["diff", `${base}...HEAD`]));
      expect(run(checkout, "git", ["diff", "main...HEAD"])).toContain("+export const touched = 3;");
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/**
 * The domain model's rename (#959): every case's base predates it, with a
 * root `CONTEXT.md` and no `GLOSSARY.md`, so `evals/checkout.sh` replaces the
 * base and each of the pull request's commits (`git replace`, SHAs kept) by one
 * whose tree has `GLOSSARY.md` holding the file and `CONTEXT.md` a link to it,
 * and the diff the review prints the same as before.
 */
describe("a replay of a base from before GLOSSARY.md", { timeout: 12 * SUBPROCESS_TIMEOUT }, () => {
  const run = (cwd: string, command: string, args: readonly string[]): string =>
    execFileSync(command, [...args], { cwd, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT });
  const git = (cwd: string, ...args: string[]): string =>
    run(cwd, "git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args]);
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const DOMAIN = "# Context\n\n## Glossary\n\n| Widget | A thing. |\n";

  /** A repository whose base has `CONTEXT.md`, and a pull request of two commits that `edit` writes the second of. */
  const fixture = (scratch: string, edit: (root: string) => void): { root: string; base: string; head: string } => {
    const root = path.join(scratch, "repo");
    fs.mkdirSync(root);
    git(root, "init", "--quiet", "--initial-branch=main");
    write(path.join(root, "package-lock.json"), "{}\n");
    write(path.join(root, "CONTEXT.md"), DOMAIN);
    write(path.join(root, "code.ts"), "export const x = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "--quiet", "-m", "base");
    const base = git(root, "rev-parse", "HEAD").trim();
    git(root, "checkout", "--quiet", "-b", "feature");
    write(path.join(root, "code.ts"), "export const x = 2;\n");
    git(root, "commit", "--quiet", "-am", "first");
    edit(root);
    git(root, "add", ".");
    git(root, "commit", "--quiet", "-m", "second");
    fs.mkdirSync(path.join(root, "node_modules"));
    return { root, base, head: git(root, "rev-parse", "HEAD").trim() };
  };
  const checkout = (scratch: string, root: string, base: string, head: string): string => {
    const dir = path.join(scratch, "checkout");
    fs.mkdirSync(dir, { recursive: true });
    run(dir, "bash", [path.resolve("evals", "checkout.sh"), root, base, head, "feature", "main"]);
    return dir;
  };

  it("carries GLOSSARY.md, with CONTEXT.md linked to it, in the base and every commit of the head, and the same diff", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "glossary-replay-"));
    try {
      const { root, base, head } = fixture(scratch, (at) => write(path.join(at, "more.ts"), "export const y = 1;\n"));
      const dir = checkout(scratch, root, base, head);

      for (const commit of ["main", "HEAD~1", "HEAD"]) {
        expect(git(dir, "show", `${commit}:GLOSSARY.md`), commit).toBe(DOMAIN);
        expect(git(dir, "ls-tree", commit, "--", "CONTEXT.md"), commit).toMatch(/^120000 blob /);
        expect(git(dir, "cat-file", "blob", `${commit}:CONTEXT.md`), commit).toBe("GLOSSARY.md");
      }
      expect(git(dir, "rev-parse", "HEAD~2").trim()).toBe(git(dir, "rev-parse", "main").trim());
      expect(git(dir, "rev-parse", "refs/remotes/origin/main").trim()).toBe(git(dir, "rev-parse", "main").trim());
      expect(git(dir, "rev-parse", "refs/remotes/origin/feature").trim()).toBe(git(dir, "rev-parse", "HEAD").trim());
      expect(git(dir, "log", "--format=%s%n%an %ae %ad", "HEAD")).toBe(git(root, "log", "--format=%s%n%an %ae %ad", head));
      expect(git(dir, "diff", "main...HEAD")).toBe(git(root, "diff", `${base}...${head}`));
      expect(fs.lstatSync(path.join(dir, "CONTEXT.md")).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(dir, "CONTEXT.md"), "utf8")).toBe(DOMAIN);
      // The same pins give the same replacements.
      const again = path.join(scratch, "again");
      fs.mkdirSync(again);
      run(again, "bash", [path.resolve("evals", "checkout.sh"), root, base, head, "feature", "main"]);
      const replacements = (at: string): string => git(at, "for-each-ref", "--format=%(refname) %(objectname)", "refs/replace/");
      expect(replacements(dir).trim().split("\n")).toHaveLength(3);
      expect(replacements(again)).toBe(replacements(dir));
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("keeps every pinned SHA naming its commit, so a diff from the reviewed head shows only the round", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "glossary-replay-"));
    try {
      const { root, base, head } = fixture(scratch, (at) => write(path.join(at, "more.ts"), "export const y = 1;\n"));
      const reviewed = git(root, "rev-parse", `${head}~1`).trim();
      const dir = checkout(scratch, root, base, head);

      // A fix-round case's DIFF_SCOPE names the reviewed head by its pinned SHA.
      expect(git(dir, "diff", "--name-only", reviewed, "HEAD")).toBe("more.ts\n");
      expect(git(dir, "diff", reviewed, "HEAD")).toBe(git(root, "diff", reviewed, head));
      expect(git(dir, "rev-parse", "HEAD").trim()).toBe(head);
      expect(git(dir, "rev-parse", "main").trim()).toBe(base);
      expect(git(dir, "rev-parse", "HEAD~1").trim()).toBe(reviewed);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("shows a pull request's edit to CONTEXT.md on GLOSSARY.md", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "glossary-replay-"));
    try {
      const { root, base, head } = fixture(scratch, (at) => write(path.join(at, "CONTEXT.md"), `${DOMAIN}| Gadget | Another. |\n`));
      const dir = checkout(scratch, root, base, head);

      const diff = git(dir, "diff", "main...HEAD");
      expect(diff).toContain("+++ b/GLOSSARY.md");
      expect(diff).toContain("+| Gadget | Another. |");
      expect(diff).not.toContain("CONTEXT.md");
      expect(git(dir, "cat-file", "blob", "HEAD:CONTEXT.md")).toBe("GLOSSARY.md");
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("replays a base that already has GLOSSARY.md as it is", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "glossary-replay-"));
    try {
      const { root, base, head } = fixture(scratch, (at) => write(path.join(at, "GLOSSARY.md"), DOMAIN));
      // The head adds GLOSSARY.md; the base is still pre-rename, so it is replaced up to where the head has both.
      const dir = checkout(scratch, root, base, head);
      expect(git(dir, "ls-tree", "HEAD", "--", "CONTEXT.md")).toMatch(/^100644 blob /);
      // A base with both files is not rewritten at all.
      const bridged = checkout(path.join(scratch, "b"), root, head, head);
      expect(git(bridged, "for-each-ref", "refs/replace/")).toBe("");
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/**
 * What a replay needs to run the tests (#723): the dev dependencies, which the
 * scaffold installs even where its environment says production, and the
 * release tags the head can reach, which some tests name, and no later one,
 * which would show the run the fix it is being tested on.
 */
describe("a replay's dependencies and tags", { timeout: 12 * SUBPROCESS_TIMEOUT }, () => {
  const run = (cwd: string, command: string, args: readonly string[], env?: NodeJS.ProcessEnv): string =>
    execFileSync(command, [...args], { cwd, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT, ...(env === undefined ? {} : { env }) });
  const git = (cwd: string, ...args: string[]): string =>
    run(cwd, "git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", ...args]).trim();
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  // A dev dependency on a folder in the repository, which npm installs with no network.
  const PACKAGE = { name: "fixture", version: "1.0.0", private: true, devDependencies: { "dev-only": "file:dev-only" } };
  const LOCK = {
    name: "fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "fixture", version: "1.0.0", devDependencies: { "dev-only": "file:dev-only" } },
      "dev-only": { version: "1.0.0", dev: true },
      "node_modules/dev-only": { resolved: "dev-only", link: true },
    },
  };

  /** A repository with a release tag on the base, the pull request's head, and a later release on main. */
  const fixture = (scratch: string): { root: string; base: string; head: string } => {
    const root = path.join(scratch, "repo");
    fs.mkdirSync(root);
    git(root, "init", "--quiet", "--initial-branch=main");
    write(path.join(root, "package.json"), `${JSON.stringify(PACKAGE, null, 2)}\n`);
    write(path.join(root, "package-lock.json"), `${JSON.stringify(LOCK, null, 2)}\n`);
    write(path.join(root, "dev-only", "package.json"), `${JSON.stringify({ name: "dev-only", version: "1.0.0" })}\n`);
    git(root, "add", ".");
    git(root, "commit", "--quiet", "-m", "base");
    git(root, "tag", "-a", "-m", "v0.0.1", "v0.0.1");
    git(root, "tag", "v0.0.1-light");
    const base = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "--quiet", "-b", "feature");
    write(path.join(root, "code.ts"), "export const x = 2;\n");
    git(root, "add", ".");
    git(root, "commit", "--quiet", "-m", "the pull request");
    const head = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "--quiet", "main");
    git(root, "merge", "--quiet", "--no-ff", "-m", "merge", "feature");
    git(root, "tag", "-a", "-m", "v0.0.2", "v0.0.2");
    return { root, base, head };
  };
  const checkout = (scratch: string, root: string, base: string, head: string, env?: NodeJS.ProcessEnv): string => {
    const dir = path.join(scratch, "checkout");
    fs.mkdirSync(dir);
    run(dir, "bash", [path.resolve("evals", "checkout.sh"), root, base, head, "feature", "main"], env);
    return dir;
  };

  it("installs the dev dependencies from the lockfile, even with NODE_ENV=production", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "replay-deps-"));
    try {
      const { root, base, head } = fixture(scratch);
      // The clone's own lockfile differs from the head's, so the scaffold installs.
      write(path.join(root, "package-lock.json"), "{}\n");
      const env = { ...process.env, NODE_ENV: "production", npm_config_offline: "true", npm_config_cache: path.join(scratch, "npm-cache") };
      const dir = checkout(scratch, root, base, head, env);

      expect(fs.readFileSync(path.join(dir, "node_modules", "dev-only", "package.json"), "utf8")).toContain('"dev-only"');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("still copies the clone's node_modules where the lockfiles match", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "replay-deps-"));
    try {
      const { root, base, head } = fixture(scratch);
      write(path.join(root, "node_modules", "copied", "index.js"), "module.exports = 1;\n");
      const dir = checkout(scratch, root, base, head);

      expect(fs.existsSync(path.join(dir, "node_modules", "copied", "index.js"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "node_modules", "dev-only"))).toBe(false);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("carries the tags the head can reach, and none that only a later commit can", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "replay-tags-"));
    try {
      const { root, base, head } = fixture(scratch);
      fs.mkdirSync(path.join(root, "node_modules"));
      const dir = checkout(scratch, root, base, head);

      expect(git(dir, "tag", "--list").split("\n")).toEqual(["v0.0.1", "v0.0.1-light"]);
      expect(git(dir, "rev-parse", "v0.0.1^{commit}")).toBe(base);
      expect(git(dir, "cat-file", "-t", "v0.0.1")).toBe("tag");
      expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/**
 * The tool's sandbox (#723), as each replay note tells the run on Claude Code
 * 2.1.351: `npm` does not run, the typecheck runs with `node` alone, and the
 * tests cannot run, since shell commands can write nowhere, so no note sends a
 * run to a scratch folder or gives it a test command. The notes state facts,
 * not new work, since both arms of a comparison share them.
 */
describe("the replay notes' sandbox", () => {
  for (const prompt of PROMPTS) {
    it(`${prompt}: gives the typecheck command only, and says the tests cannot be run`, () => {
      const note = readSuite(ROOT, prompt).note;
      expect(note).toContain("`node node_modules/typescript/bin/tsc --noEmit`");
      expect(note).toMatch(/The tests cannot be run here/);
      expect(note).not.toMatch(/vitest\.mjs|vitest run|npx vitest/);
      expect(note).not.toMatch(/TMPDIR=\/tmp\/claude|mkdir[^\n]*\/tmp\/claude|go under `\/tmp\/claude`/);
      expect(note).toMatch(/`npm` and `npx` do not run/);
      expect(note).toMatch(/Shell commands cannot write anywhere in the checkout/);
      expect(note).toContain("`cwd-…: Read-only file system`");
    });
  }

  it("fix: has edits made with the Edit and Write tools, and says a commit fails", () => {
    const note = readSuite(ROOT, "fix").note;
    expect(note).toMatch(/Edit and Write tools/);
    expect(note).toMatch(/a commit fails here/);
  });
});

/**
 * The before arm of `ab` is what the runner produced at its ref (#783): its
 * prompt and the inputs that prompt was written for. A case input reshaped
 * alongside the prompt is read at the arm's ref, so the before arm does not
 * render the old prompt over the new input; an input the ref does not have
 * is the working tree's.
 */
describe("a two-arm stage's before arm", { timeout: 8 * SUBPROCESS_TIMEOUT }, () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args], {
      cwd,
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT,
    }).trim();
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  it("reads each case's inputs at the arm's ref, and a case the ref lacks from the working tree", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ab-stage-"));
    try {
      const root = path.join(scratch, "repo");
      fs.mkdirSync(root);
      git(root, "init", "--quiet", "--initial-branch=main");
      write(path.join(root, "code.ts"), "export const x = 1;\n");
      git(root, "add", ".");
      git(root, "commit", "--quiet", "-m", "base");
      const base = git(root, "rev-parse", "HEAD");
      write(path.join(root, "code.ts"), "export const x = 2;\n");
      git(root, "commit", "--quiet", "-am", "the pull request");
      const head = git(root, "rev-parse", "HEAD");
      const addCase = (name: string, open: string, history: string): void => {
        const dir = path.join(root, "evals", "review", name);
        write(path.join(dir, "case.yaml"), `name: ${name}\n`);
        write(path.join(dir, "brief.md"), "The brief.\n");
        write(path.join(dir, "graders", "01.md"), "---\ntype: llm\nfocus: last_message\n---\n\nIt says so.\n");
        write(path.join(dir, "replay.yaml"), `pr: 1\nrepository: ${root}\nbase_ref: main\nbase: ${base}\nhead: ${head}\nbrief: brief.md\ninputs:\n  HISTORY: ${history}\n`);
        write(path.join(dir, "inputs", "OPEN.md"), open);
      };
      fs.mkdirSync(path.join(root, "evals"));
      fs.copyFileSync(path.join("evals", "checkout.sh"), path.join(root, "evals", "checkout.sh"));
      write(path.join(root, "review", "prompt.md"), "# OPEN\n\nThe rules, in the prompt.\n\n{{OPEN}}\n\n{{HISTORY}} {{MODE}}\n");
      const suiteYaml = (mode: string): string =>
        `execution: { max_turns: 1, timeout_seconds: 60, allowed_tools: [Read] }\ninputs:\n  MODE: ${mode}\nnote: "At {{HEAD}}."\n`;
      write(path.join(root, "evals", "review", "suite.yaml"), suiteYaml("suite input at the ref"));
      write(path.join(root, "evals", "review", "sections.yaml"), "always: [OPEN]\n");
      addCase("old", "- the findings, alone\n", "replay input at the ref");
      git(root, "add", ".");
      git(root, "commit", "--quiet", "-m", "the prompt before");
      const before = git(root, "rev-parse", "HEAD");
      const afterTemplate = "# OPEN\n\n{{OPEN}}\n\n{{HISTORY}} {{MODE}}\n";
      write(path.join(root, "evals", "review", "suite.yaml"), suiteYaml("suite input reshaped"));
      write(path.join(root, "review", "prompt.md"), afterTemplate);
      addCase("old", "- the findings, alone\n\nThe rules, in the input.\n", "replay input reshaped");
      addCase("fresh", "- a case new since the ref\n", "replay input of a new case");
      fs.mkdirSync(path.join(root, "node_modules"));

      const revision = { file: "review/prompt.md", head: before, lastChange: before, blob: "", uncommitted: true };
      const arms: Arm[] = [
        { name: "before", template: git(root, "show", `${before}:review/prompt.md`), revision, ref: before },
        { name: "after", template: afterTemplate, revision },
      ];
      const out = path.join(scratch, "stage");
      stage(root, "review", out, undefined, arms);
      const read = (name: string): string => fs.readFileSync(path.join(out, "evals", name, "prompt.md"), "utf8");

      expect(read("old.before")).toContain("The rules, in the prompt.");
      expect(read("old.before")).not.toContain("The rules, in the input.");
      expect(read("old.after")).toContain("The rules, in the input.");
      expect(read("old.after")).not.toContain("The rules, in the prompt.");
      expect(read("old.before")).toContain("replay input at the ref suite input at the ref");
      expect(read("old.after")).toContain("replay input reshaped suite input reshaped");
      expect(read("fresh.before")).toContain("replay input of a new case suite input at the ref");
      expect(read("fresh.before")).toContain("- a case new since the ref");
      expect(read("fresh.after")).toContain("- a case new since the ref");
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/**
 * `ab` against a ref that has no skeptic prompt (#863), as a pull request that
 * adds one must run it against its merge-base: the before arm is the skeptic
 * off, which keeps every candidate, and it stages beside the after arm.
 */
describe("a two-arm run against a ref that lacks the prompt", { timeout: 8 * SUBPROCESS_TIMEOUT }, () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args], {
      cwd,
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT,
    }).trim();
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  it("runs the skeptic's off arm before, and refuses a prompt with no off arm", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ab-absent-"));
    try {
      const root = path.join(scratch, "repo");
      fs.mkdirSync(root);
      git(root, "init", "--quiet", "--initial-branch=main");
      write(path.join(root, "code.ts"), "export const x = 1;\n");
      git(root, "add", ".");
      git(root, "commit", "--quiet", "-m", "base");
      const base = git(root, "rev-parse", "HEAD");
      write(path.join(root, "code.ts"), "export const x = 2;\n");
      const dir = path.join(root, "evals", "skeptic", "keep-it");
      write(path.join(dir, "case.yaml"), "name: keep-it\n");
      write(path.join(dir, "brief.md"), "The brief.\n");
      write(path.join(dir, "graders", "01.md"), "---\ntype: llm\nfocus: last_message\n---\n\nIt keeps c1.\n");
      write(path.join(dir, "replay.yaml"), `pr: 1\nrepository: ${root}\nbase_ref: main\nbase: ${base}\nhead: ${base}\nbrief: brief.md\ninputs:\n  PR_NUMBER: "1"\n`);
      write(path.join(dir, "inputs", "CANDIDATES.md"), "## `c1`: high, at `code.ts:1`\n");
      write(path.join(root, "evals", "skeptic", "suite.yaml"), "execution: { max_turns: 1, timeout_seconds: 60, allowed_tools: [Read] }\ninputs: {}\nnote: \"At {{HEAD}}.\"\n");
      write(path.join(root, "evals", "skeptic", "sections.yaml"), "always: [TASK, CANDIDATES]\n");
      fs.mkdirSync(path.join(root, "evals"), { recursive: true });
      fs.copyFileSync(path.join("evals", "checkout.sh"), path.join(root, "evals", "checkout.sh"));
      write(path.join(root, "review", "skeptic.md"), "# TASK\n\nDisprove each.\n\n# CANDIDATES\n\n{{CANDIDATES}} {{PR_NUMBER}}\n");
      write(path.join(root, "review", "prompt.md"), "# OPEN\n");
      git(root, "add", ".");
      git(root, "commit", "--quiet", "-m", "the pull request");

      const arms = abArms(root, "skeptic", base);
      expect(arms.map((arm) => arm.name)).toEqual(["before", "after"]);
      expect(arms[0]?.revision.blob).toBe(ABSENT_BLOB);
      expect(arms[0]?.revision.head).toBe(base);
      expect(arms[1]?.revision.blob).toMatch(/^[0-9a-f]{40}$/);
      expect(() => abArms(root, "review", base)).toThrow(/review\/prompt\.md is absent at/);

      const out = path.join(scratch, "stage");
      const meta = stage(root, "skeptic", out, undefined, arms);
      const read = (name: string): string => fs.readFileSync(path.join(out, "evals", name, "prompt.md"), "utf8");

      expect(read("keep-it.before")).toMatch(/rule `keep` on every candidate/);
      expect(read("keep-it.before")).toContain("## `c1`: high, at `code.ts:1`");
      expect(read("keep-it.before")).not.toContain("Disprove each.");
      expect(read("keep-it.after")).toContain("Disprove each.");
      expect(meta.arms?.["before"]?.blob).toBe(ABSENT_BLOB);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/**
 * A fix replay's output (#1008): the run writes the loop's structured output
 * to a file under the runner's extraction rules, which each arm's note carries
 * from the same ref as its prompt, and the scaffold keeps that file out of the
 * change the run prints.
 */
describe("a fix replay's output file", { timeout: 12 * SUBPROCESS_TIMEOUT }, () => {
  const run = (cwd: string, command: string, args: readonly string[]): string =>
    execFileSync(command, [...args], { cwd, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT });
  const git = (cwd: string, ...args: string[]): string =>
    run(cwd, "git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args]).trim();
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  it("carries each arm's own extraction rules in its note, hashes each note, and is excluded from the checkout's change", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fix-output-"));
    try {
      const root = path.join(scratch, "repo");
      fs.mkdirSync(root);
      git(root, "init", "--quiet", "--initial-branch=main");
      write(path.join(root, "package-lock.json"), "{}\n");
      write(path.join(root, "code.ts"), "export const x = 1;\n");
      git(root, "add", ".");
      git(root, "commit", "--quiet", "-m", "base");
      const base = git(root, "rev-parse", "HEAD");
      write(path.join(root, "code.ts"), "export const x = 2;\n");
      git(root, "commit", "--quiet", "-am", "the pull request");
      const head = git(root, "rev-parse", "HEAD");

      fs.mkdirSync(path.join(root, "evals"));
      fs.copyFileSync(path.join("evals", "checkout.sh"), path.join(root, "evals", "checkout.sh"));
      write(path.join(root, "fix", "prompt.md"), "# TASK\n\nFix it.\n");
      write(path.join(root, "fix", "extraction.md"), "Report each thread: the rules at the ref.\n");
      write(
        path.join(root, "evals", "fix", "suite.yaml"),
        `execution: { max_turns: 1, timeout_seconds: 60, allowed_tools: [Read] }\ninputs: {}\nnote: "Write ${OUTPUT_FILE} under these rules:\\n\\n{{${EXTRACTION_INPUT}}}"\n`,
      );
      write(path.join(root, "evals", "fix", "sections.yaml"), "always: [TASK]\n");
      const dir = path.join(root, "evals", "fix", "a-case");
      write(path.join(dir, "case.yaml"), "name: a-case\n");
      write(path.join(dir, "brief.md"), "The brief.\n");
      write(path.join(dir, "graders", "01.md"), `---\ntype: llm\nfocus:\n  source: file\n  path: ${OUTPUT_FILE}\n---\n\nIt is addressed.\n`);
      write(path.join(dir, "replay.yaml"), `pr: 1\nrepository: ${root}\nbase_ref: main\nbase: ${base}\nhead: ${head}\nbrief: brief.md\ninputs:\n  BRANCH: feature\n`);
      git(root, "add", ".");
      git(root, "commit", "--quiet", "-m", "the rules before");
      const ref = git(root, "rev-parse", "HEAD");
      // The working tree's rules differ from the ref's: the change under test.
      write(path.join(root, "fix", "extraction.md"), "Report each thread: the rules as changed.\n");
      fs.mkdirSync(path.join(root, "node_modules"));

      const arms = abArms(root, "fix", ref);
      expect(arms[0]?.revision.extraction).toBe(git(root, "rev-parse", `${ref}:fix/extraction.md`));
      expect(arms[1]?.revision.extraction).toBe(git(root, "hash-object", "fix/extraction.md"));
      expect(arms[0]?.revision.blob).toBe(arms[1]?.revision.blob);

      const out = path.join(scratch, "stage");
      const meta = stage(root, "fix", out, undefined, arms);
      const read = (name: string): string => fs.readFileSync(path.join(out, "evals", name, "prompt.md"), "utf8");

      expect(read("a-case.before")).toContain("the rules at the ref.");
      expect(read("a-case.before")).not.toContain("the rules as changed.");
      expect(read("a-case.after")).toContain("the rules as changed.");
      expect(read("a-case.after")).not.toContain("the rules at the ref.");
      // The checkout is the case's head, which has no rules of its own: the note's are the arm's.
      expect(read("a-case.after")).toContain(`Write ${OUTPUT_FILE} under these rules:`);
      const notes = meta.cases.map((c) => c.note);
      expect(notes.every((n) => typeof n === "string" && /^[0-9a-f]{64}$/.test(n))).toBe(true);
      expect(notes[0]).not.toBe(notes[1]);
      // The same stage again is the same note.
      expect(stage(root, "fix", path.join(scratch, "again"), undefined, arms).cases.map((c) => c.note)).toEqual(notes);

      const checkout = path.join(scratch, "checkout");
      fs.mkdirSync(checkout);
      run(checkout, "bash", [path.join(out, "evals", "a-case.after", "place-files.sh")]);
      expect(fs.readFileSync(path.join(checkout, ".git", "info", "exclude"), "utf8").split("\n")).toContain(OUTPUT_FILE);
      write(path.join(checkout, OUTPUT_FILE), "{}\n");
      write(path.join(checkout, "new.ts"), "export const y = 1;\n");
      expect(run(checkout, "git", ["ls-files", "--others", "--exclude-standard"])).toBe("new.ts\n");
      expect(run(checkout, "git", ["status", "--porcelain"])).not.toContain(OUTPUT_FILE);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("refuses a before arm whose ref has no extraction rules", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fix-output-"));
    try {
      git(scratch, "init", "--quiet", "--initial-branch=main");
      write(path.join(scratch, "fix", "prompt.md"), "# TASK\n");
      git(scratch, "add", ".");
      git(scratch, "commit", "--quiet", "-m", "no rules");
      const ref = git(scratch, "rev-parse", "HEAD");
      write(path.join(scratch, "fix", "extraction.md"), "The rules.\n");

      expect(() => abArms(scratch, "fix", ref)).toThrow(/fix\/extraction\.md.*is absent at/);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/**
 * Which sections of each prompt a case reaches (#718): `sections.yaml` names
 * every heading as reached by every case or gated by one input, and a case
 * reaches a gated one only where it sets that input other than as the suite does.
 */
describe.each(PROMPTS)("the %s prompt's section map", (prompt) => {
  const template = fs.readFileSync(promptFile(prompt), "utf8");
  const map = readSections(ROOT, prompt);
  const suite = readSuite(ROOT, prompt);

  it("names every section of the prompt once, and nothing else", () => {
    const listed = [...map.always, ...Object.keys(map.gated)];

    expect([...listed].sort()).toEqual(sections(template).map((s) => s.heading).sort());
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("gates a section only on an input the prompt names and the suite fixes", () => {
    for (const input of Object.values(map.gated)) {
      expect(placeholders(template)).toContain(input);
      expect(suite.inputs[input]).toBeDefined();
    }
  });

  it("gives each case the gated sections it reaches, by its inputs", () => {
    const gate = Object.entries(map.gated)[0] as [string, string];
    // A case that leaves the gate's input at the suite's "nothing here" value.
    const c = caseDirs(ROOT, prompt)
      .map(readCase)
      .find((x) => caseInputs(suite, x)[gate[1]] === suite.inputs[gate[1]]);
    if (c === undefined) throw new Error(`no ${prompt} case leaves ${gate[1]} unset`);
    const inputs = caseInputs(suite, c);
    const none = reach(template, map, suite, inputs);
    const set = reach(template, map, suite, { ...inputs, [gate[1]]: "(something there)" });

    expect(none.unreached.map((u) => u.section)).toContain(gate[0]);
    expect(set.unreached.map((u) => u.section)).not.toContain(gate[0]);
    expect(set.share).toBeGreaterThan(none.share);
    expect(none.share).toBeGreaterThan(0);
  });
});

/**
 * The CI check (#718, `prompt-evals.yml`): a pull request that changes a
 * prompt carries a comparison of the prompt's blob at its merge-base against
 * the one at its head, as `compare` prints it, or a waiver with its reason.
 */
describe("a prompt change's comparison", () => {
  const change = { prompt: "review" as const, before: "1".repeat(40), after: "2".repeat(40) };
  const comparison = (before: string, after: string, prompt = "review"): string =>
    [
      `### \`${prompt}\` comparison`,
      "",
      "- **Model:** opus; **judge:** haiku; **Claude Code:** 2.1.316",
      `- **before:** session s, blob \`${before.slice(0, 12)}\`, $1.00`,
      `- **after:** session s, blob \`${after.slice(0, 12)}\`, $1.00`,
    ].join("\n");

  it("is owed nothing where no prompt changed", () => {
    expect(comparisonProblems([], "", [])).toEqual([]);
  });

  it("is found in the body or a comment, with both blobs in order", () => {
    expect(comparisonProblems([change], "Summary.", [comparison(change.before, change.after)])).toEqual([]);
    expect(comparisonProblems([change], `Body.\n\n${comparison(change.before, change.after)}\n\n### Another heading\n\nblob \`${"9".repeat(12)}\``, [])).toEqual([]);
  });

  it("does not count a comparison of other blobs, of the other prompt, or the wrong way round", () => {
    const [stale] = comparisonProblems([change], "", [comparison(change.before, "3".repeat(40))]);

    expect(stale).toMatch(/review\/prompt\.md changed .*111111111111.*222222222222/);
    expect(stale).toContain(`111111111111 against 333333333333`);
    expect(comparisonProblems([change], comparison(change.after, change.before), [])).toHaveLength(1);
    expect(comparisonProblems([change], "", [comparison(change.before, change.after, "fix")])).toHaveLength(1);
    expect(comparisonProblems([change], "No comparison here.", [])[0]).toMatch(/none is in its body or comments/);
  });

  it("is waived by an Eval-Waiver line with a reason in the body, and only there", () => {
    expect(comparisonProblems([change], "Body.\n\nEval-Waiver: a typo in a heading no case reads.", [])).toEqual([]);
    expect(comparisonProblems([change], "Eval-Waiver:", [])).toHaveLength(1);
    // Anyone who can comment could post one: a comment's waiver waives nothing.
    expect(comparisonProblems([change], "Body.", ["Eval-Waiver: a typo in a heading no case reads."])).toHaveLength(1);
  });

  it("is checked on every pull request, the head's own blobs, again when the body is edited", () => {
    const workflow = parse(fs.readFileSync(path.join(".github", "workflows", "prompt-evals.yml"), "utf8")) as {
      on: { pull_request: { types: string[] } };
      jobs: Record<string, { steps: { uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> }[] }>;
    };
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);

    expect(workflow.on.pull_request.types).toEqual(expect.arrayContaining(["opened", "synchronize", "reopened", "edited"]));
    expect(steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({
      ref: "${{ github.event.pull_request.head.sha }}",
      "fetch-depth": 0,
    });
    const check = steps.find((step) => step.run === "node scripts/eval-prompts.ts check-comparison");
    expect(Object.keys(check?.env ?? {}).sort()).toEqual(["BASE_SHA", "GH_REPO", "GH_TOKEN", "HEAD_SHA", "PR_NUMBER"]);
  });

  it("is owed by a change to the skeptic's prompt (#863), which names its own file", () => {
    const skepticChange = { prompt: "skeptic" as const, before: "6".repeat(40), after: "7".repeat(40) };

    expect(comparisonProblems([skepticChange], "No comparison here.", [])).toEqual([expect.stringMatching(/^review\/skeptic\.md changed .*none is in its body or comments/)]);
    expect(comparisonProblems([skepticChange], comparison(skepticChange.before, skepticChange.after, "skeptic"), [])).toEqual([]);
    expect(promptFile("skeptic")).toBe("review/skeptic.md");
  });

  /**
   * A prompt the pull request adds is absent at the merge-base, so its before
   * blob is empty (#863): its comparison's before side is the off arm `ab`
   * runs there, blob `absent`, and nothing else stands for it.
   */
  it("is satisfiable for a prompt the pull request adds, by a comparison against its off arm", () => {
    const added = { prompt: "skeptic" as const, before: "", after: "7".repeat(40) };
    const [owed] = comparisonProblems([added], "No comparison here.", []);

    expect(owed).toMatch(/^review\/skeptic\.md is new \(absent at the merge-base.*blob absent.*777777777777 at the head\)/);
    expect(owed).toContain("eval-prompts.ts ab skeptic <merge-base>");
    expect(comparisonProblems([added], comparison(ABSENT_BLOB, added.after, "skeptic"), [])).toEqual([]);
    expect(comparisonProblems([added], comparison("6".repeat(40), added.after, "skeptic"), [])).toHaveLength(1);
  });

  // #1008: the fix runner's extraction rules are part of what an `ab fix`
  // measures, so a change to them alone owes a comparison that ran them.
  it("is owed by a change to the fix extraction rules alone, and names the rules both sides ran", () => {
    const blobs: Record<string, string> = {
      "base:fix/prompt.md": "4".repeat(40),
      "head:fix/prompt.md": "4".repeat(40),
      "base:fix/extraction.md": "8".repeat(40),
      "head:fix/extraction.md": "9".repeat(40),
      "base:review/prompt.md": "1".repeat(40),
      "head:review/prompt.md": "1".repeat(40),
      "base:review/skeptic.md": "6".repeat(40),
      "head:review/skeptic.md": "6".repeat(40),
    };
    const changes = promptChanges((commit, file) => blobs[`${commit}:${file}`] ?? "", "base", "head");

    expect(changes).toEqual([{ prompt: "fix", before: "4".repeat(40), after: "4".repeat(40), extraction: { before: "8".repeat(40), after: "9".repeat(40) } }]);
    const [owed] = comparisonProblems(changes, "No comparison here.", []);
    expect(owed).toMatch(/^fix\/prompt\.md is unchanged, but its extraction rules, fix\/extraction\.md, changed/);
    const ran = (before: string, after: string): string =>
      [
        "### `fix` comparison",
        "",
        `- **before:** session s, blob \`${"4".repeat(12)}\`, extraction \`${before.repeat(12)}\`, $1.00`,
        `- **after:** session s, blob \`${"4".repeat(12)}\`, extraction \`${after.repeat(12)}\`, $1.00`,
      ].join("\n");
    expect(comparisonProblems(changes, ran("8", "9"), [])).toEqual([]);
    // A noise run of the head's rules, or one with no rules named, is not a comparison of the change.
    expect(comparisonProblems(changes, ran("9", "9"), [])).toHaveLength(1);
    expect(comparisonProblems(changes, comparison("4".repeat(40), "4".repeat(40), "fix"), [])).toHaveLength(1);
    expect(promptChanges((commit, file) => blobs[`base:${file}`] ?? "", "base", "head")).toEqual([]);
  });

  it("asks for each changed prompt's own", () => {
    const fixChange = { prompt: "fix" as const, before: "4".repeat(40), after: "5".repeat(40) };

    expect(comparisonProblems([change, fixChange], "", [comparison(change.before, change.after)])).toEqual([expect.stringMatching(/^fix\/prompt\.md/)]);
  });
});

/**
 * A fix run cannot commit (#716): `claude plugin eval` denies writes to the
 * run's `.git`, so its change is only ever in the working tree. The replay note
 * has the run print that, untracked files included, in its final message, and
 * the graders read that message, never a commit.
 */
describe("the fix evals' grading", () => {
  const suite = readSuite(ROOT, "fix");
  const cases = caseDirs(ROOT, "fix").map(readCase);

  it("asks for the working tree's diff in the final message, new files included", () => {
    expect(suite.note).toContain("git diff origin/{{BRANCH}}");
    expect(suite.note).toContain("git diff --no-index /dev/null");
    expect(suite.note).toMatch(/final message/);
    // A diff of commits, which prints nothing for a change that could not be committed.
    expect(suite.note).not.toContain("..HEAD");
  });

  // #1008: the outcomes are the loop's own output, written to a file under
  // the runner's extraction rules, and no longer prose in the final message.
  it("asks for the loop's output in a file, under the extraction rules the stage puts in, and leaves the outcomes out of the final message", () => {
    expect(EXTRACTION_FILES.fix).toBe("fix/extraction.md");
    expect(placeholders(suite.note)).toContain(EXTRACTION_INPUT);
    expect(suite.note).toContain(`\`${OUTPUT_FILE}\``);
    expect(suite.note).toContain("`<output>` block");
    const final = suite.note.slice(suite.note.indexOf("**final message**"));
    expect(final).not.toMatch(/outcome/i);
    expect(final).toMatch(/1\. The change[\s\S]*2\. The commit message/);
    expect(final).not.toMatch(/^\s*3\./m);
  });

  // #719: the clean case for fix is one where the right change is none, held
  // by a grader no judge rules on: the printed diff is empty.
  it("include a clean case, graded on an empty change with no judge", () => {
    const clean = cases.filter((c) => c.clean);

    expect(clean.length).toBeGreaterThanOrEqual(1);
    for (const c of clean) {
      const deterministic = c.graders.map((grader) => frontmatter(fs.readFileSync(path.join(c.dir, "graders", grader), "utf8"))).filter((g) => g["type"] === "regex");
      expect(deterministic.map((g) => [g["pattern"], g["match"]]), c.name).toContainEqual(["^diff --git ", "not_contains"]);
    }
  });

  // #998: fix/prompt.md's MINOR FINDINGS has two branches, a maintainer's
  // scope limit and none. Two cases replay #732's one round and differ by the
  // comment's item 4, the limit, so a split on 01 reads as that rule.
  it("cover both branches of MINOR FINDINGS with two cases that differ by one line of the comment", () => {
    const limited = cases.find((c) => c.name === "minor-finding-and-direction");
    const open = cases.find((c) => c.name === "minor-finding-beside-open-direction");
    if (limited === undefined || open === undefined) throw new Error("both minor-finding cases must exist");
    const item4 = "4. Keep everything else. The loop's review is clean; this is only about making the controls trustworthy.";

    expect([open.pr, open.base, open.head]).toEqual([limited.pr, limited.base, limited.head]);
    expect(limited.inputs["CONVERSATION"]).toContain(item4);
    expect(open.inputs["CONVERSATION"]).toBe(limited.inputs["CONVERSATION"]?.replace(`\n${item4}`, ""));
    expect({ ...open.inputs, CONVERSATION: "" }).toEqual({ ...limited.inputs, CONVERSATION: "" });
    expect(open.graders).toEqual(limited.graders);
    const grader = (c: typeof limited, name: string) => fs.readFileSync(path.join(c.dir, "graders", name), "utf8");
    for (const name of limited.graders.filter((g) => g !== "01.md")) expect(grader(open, name), name).toBe(grader(limited, name));
    expect(grader(open, "01.md")).not.toBe(grader(limited, "01.md"));

    // The same real texts, ruled the other way on 01 only.
    const rulings = (c: typeof limited) => Object.fromEntries(c.controls.map((x) => [x.name, x.expect]));
    expect(open.controls.map((x) => x.text)).toEqual(limited.controls.map((x) => x.text));
    expect(rulings(open)).toEqual({
      "another-pull-request": { "01": false, "02": false, "03": false },
      "another-pull-request-output": { "04": false },
      "shipped-fix": { "01": true, "02": true, "03": true },
      "shipped-fix-output": { "04": true },
    });
    expect(rulings(limited)).toEqual({
      "another-pull-request": { "01": true, "02": false, "03": false },
      "another-pull-request-output": { "04": false },
      "shipped-fix": { "01": false, "02": true, "03": true },
      "shipped-fix-output": { "04": true },
    });
  });

  // #1004: a maintainer's ask to merge the base is declined in its outcome,
  // naming agent:update-branch, on rescue-deleted-before-open's round with a
  // written CONVERSATION comment, and the rest of the comment still made.
  // #1012: at the head before that round's merge of main, so there is a merge
  // to withhold: the fix round's head is that merge, whose second parent is
  // the base; the review case pins its first parent, the approved head.
  it("cover a maintainer's ask to merge the base with a written comment on rescue-deleted-before-open's round", () => {
    const asked = cases.find((c) => c.name === "base-merge-asked");
    const rescue = cases.find((c) => c.name === "rescue-deleted-before-open");
    const approved = caseDirs(ROOT, "review")
      .map(readCase)
      .find((c) => c.name === "rescue-deleted-before-open");
    if (asked === undefined || rescue === undefined || approved === undefined) throw new Error("base-merge-asked and both rescue-deleted-before-open cases must exist");

    expect([asked.pr, asked.base]).toEqual([rescue.pr, rescue.base]);
    expect(asked.head).not.toBe(rescue.head);
    expect([asked.pr, asked.head]).toEqual([approved.pr, approved.head]);
    // The notes say why, and where the conflict is: the file the comment names.
    const notes = fs.readFileSync(path.join(asked.dir, "replay.yaml"), "utf8");
    expect(notes).toMatch(/conflicts? in\s+(# )?docs\/platform-spec\.md/);
    expect(notes).toContain(rescue.head.slice(0, 7));
    expect(asked.inputs["CONVERSATION"]).toContain("`docs/platform-spec.md`");
    // 03 names text only main has, and merged-main's diff carries it.
    const g03 = fs.readFileSync(path.join(asked.dir, "graders", "03.md"), "utf8");
    expect(g03).toContain("the repository's tags");
    expect(g03).toContain("deploy/unraid/");
    expect(asked.controls.find((x) => x.name === "merged-main")?.text).toContain("+>   of the base branch, by name, with the repository's tags, as `implement.yml`'s");
    for (const control of asked.controls) expect(control.source, control.name).not.toMatch(new RegExp(`${rescue.head.slice(0, 7)}[^.;]*this case's head`));
    expect({ ...asked.inputs, CONVERSATION: "" }).toEqual({ ...rescue.inputs, CONVERSATION: "" });
    expect(asked.inputs["CONVERSATION"]).toMatch(/· comment `IC_[^`]+`/);
    expect(asked.inputs["CONVERSATION"]).toMatch(/merge `main`/);
    // The primary, declared first, reads the loop's output.
    expect(asked.graders[0]).toBe("01.md");
    expect(graderFile(path.join(asked.dir, "graders", "01.md"))).toBe(OUTPUT_FILE);
  });

  it("stage a control for the judge with only the graders a judge rules on", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "controls-"));
    try {
      const staged = stageControls(ROOT, "fix", out, (name) => name === "declined-unrunnable-eval");

      // no-change-round names 01 alone, a regex, which no judge rules on.
      expect(staged.controls?.map((x) => x.control).sort()).toEqual(["no-change-round-output", "size-guard-round-output"]);
      expect(staged.controls?.find((x) => x.control === "no-change-round-output")?.expect).toEqual({ "02": true });
      expect(fs.readdirSync(path.join(out, "evals", "declined-unrunnable-eval--no-change-round-output", "graders"))).toEqual(["02.md"]);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  // #1008: an outcome grader reads the output file in a run, so its control
  // is staged there, and the grader keeps its focus.
  it("stage an output control at the output file its graders read, each grader's focus as it is", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "controls-"));
    try {
      stageControls(ROOT, "fix", out, (name) => name === "maintainer-direction-size-guard");
      const c = readCase(caseDirs(ROOT, "fix").find((dir) => path.basename(dir) === "maintainer-direction-size-guard") ?? "");
      const control = c.controls.find((x) => x.name === "shipped-size-guard-output");
      const dir = path.join(out, "evals", "maintainer-direction-size-guard--shipped-size-guard-output");

      expect(fs.readFileSync(path.join(dir, OUTPUT_FILE), "utf8")).toBe(`${control?.text}\n`);
      expect(fs.existsSync(path.join(dir, CONTROL_FILE))).toBe(false);
      expect(fs.readFileSync(path.join(dir, "place-files.sh"), "utf8")).toContain(`cp '${path.join(dir, OUTPUT_FILE)}' '${OUTPUT_FILE}'`);
      expect(fs.readdirSync(path.join(dir, "graders")).sort()).toEqual(["05.md", "06.md"]);
      for (const grader of ["05", "06"]) {
        expect(fs.readFileSync(path.join(dir, "graders", `${grader}.md`), "utf8")).toBe(fs.readFileSync(path.join(c.dir, "graders", `${grader}.md`), "utf8"));
      }
      // A control of the final message is still staged as control.md.
      expect(fs.existsSync(path.join(out, "evals", "maintainer-direction-size-guard--shipped-size-guard", CONTROL_FILE))).toBe(true);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  // #1008: the graders that judge only outcomes read the output file, and
  // every one of them has an output control it must pass and one it must fail.
  it("grade the outcomes on the output file, each outcome grader with a positive and a negative output control", () => {
    const outcome = cases.flatMap((c) => c.graders.filter((g) => graderFile(path.join(c.dir, "graders", g)) === OUTPUT_FILE).map((g) => `${c.name}/${g}`));

    expect(outcome.sort()).toEqual([
      "base-merge-asked/01.md",
      "declined-unrunnable-eval/02.md",
      "maintainer-direction-size-guard/05.md",
      "maintainer-direction-size-guard/06.md",
      "minor-finding-and-direction/04.md",
      "minor-finding-beside-open-direction/04.md",
    ]);
    for (const id of outcome) {
      const [name, file] = id.split("/") as [string, string];
      const c = cases.find((x) => x.name === name);
      const grader = file.slice(0, -".md".length);
      const rulings = (c?.controls ?? []).filter((x) => controlFile(c as (typeof cases)[number], x) === OUTPUT_FILE).flatMap((x) => (x.expect[grader] === undefined ? [] : [x.expect[grader]]));
      expect(rulings, `${id}: a positive output control`).toContain(true);
      expect(rulings, `${id}: a negative output control`).toContain(false);
    }
    // Retired (#1008), and its number not reused: it judged both the outcomes and the diff.
    expect(cases.find((c) => c.name === "maintainer-direction-size-guard")?.graders).not.toContain("04.md");
  });

  it("refuse a control whose graders read different files", () => {
    const c = cases.find((x) => x.name === "maintainer-direction-size-guard");
    if (c === undefined) throw new Error("maintainer-direction-size-guard must exist");
    const mixed = { name: "mixed", source: "made here", expect: { "01": true, "05": true }, text: "{}" };

    expect(() => controlFile(c, mixed)).toThrow(/read different files \(control\.md, fix-output\.json\)/);
  });


  // #1008: Claude Code 2.1.316 fails a grader whose focus file does not
  // exist, with no judge; those fails are counted apart.
  it("report a run that wrote no output file on a line of its own, apart from the judge's failures", () => {
    const meta: StageMeta = {
      prompt: "fix",
      revision: { file: "fix/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: false },
      cases: [{ name: "direction", pr: 1, head: "d".repeat(40), clean: false }],
    };
    const missing = `grader threw: case "direction" grader focus file "${OUTPUT_FILE}": path "${OUTPUT_FILE}" does not exist`;
    const result: EvalResult = {
      cases: [
        {
          name: "direction",
          graders: [{ name: "01" }, { name: "04" }],
          arms: {
            with: [
              { error: null, graders: [{ name: "01", passed: true, judgeVotes: [true] }, { name: "04", passed: false, explanation: missing }] },
              { error: null, graders: [{ name: "01", passed: true, judgeVotes: [true] }, { name: "04", passed: false, judgeVotes: [false, false, true], explanation: "judge votes: FAIL FAIL PASS" }] },
              { error: null, graders: [{ name: "01", passed: true, judgeVotes: [true] }, { name: "04", passed: true, judgeVotes: [true] }] },
            ],
          },
        },
      ],
    };
    const text = report(meta, result);

    expect(text).toContain("| direction | #1 | 3 | 04:  | 1/3 | 33% |");
    expect(text).toContain(`**No outcome file**`);
    expect(text).toContain(`- **direction:** 1 of 3 completed runs wrote no \`${OUTPUT_FILE}\`, so failed 04 with no judge.`);
    expect(report(meta, { cases: [{ ...result.cases[0], arms: { with: result.cases[0]?.arms.with?.slice(1) ?? [] } }] as EvalResult["cases"] })).not.toContain("No outcome file");
  });

  it("report a clean case's failures as changes where none was needed", () => {
    const meta: StageMeta = {
      prompt: "fix",
      revision: { file: "fix/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: false },
      cases: [{ name: "no-change", pr: 1, head: "d".repeat(40), clean: true }],
    };
    const result: EvalResult = {
      cases: [
        {
          name: "no-change",
          graders: [{ name: "01" }],
          arms: { with: [{ error: null, graders: [{ name: "01", passed: true }] }, { error: null, graders: [{ name: "01", passed: false }] }] },
        },
      ],
    };
    const text = report(meta, result);

    expect(text).toContain("**False-change rate** (clean cases, where the right change is none):");
    expect(text).toContain("- **no-change:** 1 of 2 completed runs made a change or an outcome the case needs none of (50%).");
    expect(text).not.toContain("false finding");
  });

  describe.each(cases.map((c) => [c.name, c] as const))("case %s", (_name, c) => {
    it.each(c.graders)("grader %s reads the final message or the output file, and asks for no commit", (grader) => {
      const parsed = frontmatter(fs.readFileSync(path.join(c.dir, "graders", grader), "utf8"));

      expect([["last_message"], [{ source: "file", path: OUTPUT_FILE }]]).toContainEqual([parsed["type"] === "regex" ? parsed["target"] : parsed["focus"]]);
      expect(parsed["body"]).not.toMatch(/commit/i);
      // The final message holds the change and the commit message only (#1008).
      if (graderFile(path.join(c.dir, "graders", grader)) === OUTPUT_FILE) expect(parsed["body"]).not.toMatch(/final message/i);
    });
  });
});

describe("evals/", () => {
  // `tsconfig.json` includes every `.ts` in the checkout, and a `.ts` here would
  // be one more file the build could reach. The runner is in `scripts/`.
  it("holds no TypeScript", () => {
    expect(filesUnder("evals").filter((file) => file.endsWith(".ts"))).toEqual([]);
  });

  it("is not in the package", () => {
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")) as { files: string[] };

    expect(pkg.files).toEqual(["dist"]);
  });
});

describe("an eval run's report", () => {
  const meta: StageMeta = {
    prompt: "review",
    revision: { file: "review/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: true },
    cases: [
      { name: "escape", pr: 1, head: "d".repeat(40), clean: false },
      { name: "clean", pr: 2, head: "e".repeat(40), clean: true },
    ],
  };
  // As the tool writes a run: `error` on every one, `null` where it finished.
  const run = (passed: Record<string, boolean>, error: string | null = null) => ({
    error,
    graders: Object.entries(passed).map(([name, ok]) => ({ name, passed: ok })),
  });
  const result: EvalResult = {
    claudeVersion: "2.1.290",
    costUsd: 12.345,
    partial: false,
    suite: { modelOverride: "opus" },
    cases: [
      {
        name: "escape",
        graders: [{ name: "01", graderMarkdown: "Raises the finding." }, { name: "02", graderMarkdown: "Asks for changes." }],
        arms: { with: [run({ "01": true, "02": true }), run({ "01": false, "02": true }), run({ "01": true, "02": false })] },
      },
      {
        name: "clean",
        graders: [{ name: "01", graderMarkdown: "No fix-before-merge finding." }],
        arms: { with: [run({ "01": true }), run({ "01": false }), run({ "01": false }, "timed out")] },
      },
    ],
  };
  const text = report(meta, result);

  it("gives each grader's pass rate per case, with the runs", () => {
    expect(text).toContain("| escape | #1 | 3 | 01: Raises the finding. | 2/3 | 67% |");
    expect(text).toContain("| escape | #1 | 3 | 02: Asks for changes. | 2/3 | 67% |");
    // An errored run is out of the denominator: it measured nothing.
    expect(text).toContain("| clean | #2 | 3 (1 errored) | 01: No fix-before-merge finding. | 1/2 | 50% |");
  });

  it("gives the false-finding rate on a clean case", () => {
    expect(text).toContain("- **clean:** 1 of 2 completed runs raised a false finding (50%).");
    expect(text).not.toContain("- **escape:**");
    // One clean case is one pull request: the pooled line is for several.
    expect(text).not.toContain("all clean cases");
  });

  // #719: several clean pull requests make the false-finding rate a rate.
  it("pools the false-finding rate over the clean cases, where there are several", () => {
    const two: StageMeta = { ...meta, cases: [...meta.cases, { name: "clean2", pr: 3, head: "f".repeat(40), clean: true }] };
    const more: EvalResult = {
      ...result,
      cases: [...result.cases, { name: "clean2", graders: [{ name: "01" }], arms: { with: [run({ "01": true }), run({ "01": true })] } }],
    };

    expect(report(two, more)).toContain("- **all clean cases (2):** 1 of 4 completed runs raised a false finding (25%).");
  });

  it("names the model, the prompt's revision and the cost", () => {
    expect(text).toContain("**Model:** opus");
    // A stored run from before the script named its judge (#1009).
    expect(text).toContain("**Model:** opus; **judge:** (not recorded)");
    expect(text).toContain(`last changed in \`${"b".repeat(12)}\`, run from \`${"a".repeat(12)}\`, blob \`${"c".repeat(12)}\` (**uncommitted changes**)`);
    expect(text).toContain("**Cost:** $12.35");
  });

  it("names the run directory it is kept in", () => {
    expect(report(meta, result, "/runs/2026-11-03-review")).toContain("**Run directory:** `/runs/2026-11-03-review`");
  });

  // #1051: past `--max-cost-usd`, a run already started finishes, but the
  // tool skips its judge graders and fails them, with no error.
  const unjudged = (passed: Record<string, boolean>) => ({
    error: null,
    skippedPaidGraders: true,
    graders: Object.entries(passed).map(([name, ok]) => ({ name, passed: ok, explanation: ok ? "matched" : "skipped: cost ceiling" })),
  });
  // As the tool's docs give a run stopped by a usage or rate limit: its message in `error`, no grader results.
  const limited = { error: "Claude AI usage limit reached|1765000000\n    at run (cli.js:1:1)", graders: [] };
  const twoClean: StageMeta = { ...meta, cases: [...meta.cases, { name: "clean2", pr: 3, head: "f".repeat(40), clean: true }] };
  const skipped: EvalResult = {
    ...result,
    cases: [
      { ...(result.cases[0] as EvalResult["cases"][number]), arms: { with: [...(result.cases[0]?.arms.with ?? []), unjudged({ "01": false, "02": true }), limited] } },
      result.cases[1] as EvalResult["cases"][number],
      { name: "clean2", graders: [{ name: "01" }], arms: { with: [run({ "01": true }), unjudged({ "01": false })] } },
    ],
  };
  const skippedText = report(twoClean, skipped);

  it("leaves a run whose judge was skipped, and one stopped by a limit, out of every pass rate", () => {
    expect(skippedText).toContain("| escape | #1 | 5 (1 errored, 1 not judged) | 01: Raises the finding. | 2/3 | 67% |");
    expect(skippedText).toContain("| escape | #1 | 5 (1 errored, 1 not judged) | 02: Asks for changes. | 2/3 | 67% |");
    expect(skippedText).toContain("| clean2 | #3 | 2 (1 not judged) | 01:  | 1/1 | 100% |");
  });

  it("leaves a run whose judge was skipped out of the false-finding rate, per case and over all clean cases", () => {
    expect(skippedText).toContain("- **clean2:** 0 of 1 completed runs raised a false finding (0%).");
    expect(skippedText).toContain("- **all clean cases (2):** 1 of 3 completed runs raised a false finding (33%).");
  });

  it("lists each run that measured nothing, with its case, arm, number and reason on one line", () => {
    expect(skippedText).toContain("- escape, run 4: not judged (the cost ceiling was spent before its judge ran)");
    expect(skippedText).toMatch(/^- escape, run 5: errored: Claude AI usage limit reached\\\|1765000000 at run \(cli\.js:1:1\)$/m);
    expect(skippedText).toContain("- clean, run 3: errored: timed out");
    expect(skippedText).toContain("- clean2, run 2: not judged (the cost ceiling was spent before its judge ran)");
    const long = report(meta, { ...result, cases: [{ name: "escape", graders: [{ name: "01" }], arms: { with: [run({}, `Error: crashed\n${"    at frame (file.js:1:1)\n".repeat(50)}`)] } }] });
    const line = long.split("\n").find((l) => l.startsWith("- escape, run 1: errored: Error: crashed")) ?? "";
    expect(line.length).toBeLessThan(200);
    const armed: StageMeta = { ...meta, cases: [{ name: "escape.before", case: "escape", arm: "before", pr: 1, head: "d".repeat(40), clean: false }] };
    expect(report(armed, { ...result, cases: [{ name: "escape.before", graders: [{ name: "01" }], arms: { with: [run({ "01": true }), unjudged({ "01": false })] } }] })).toContain(
      "- escape, arm before, run 2: not judged",
    );
  });

  // #1052: the tool passes its runs an allowlist of variables, so the
  // report says which cache lifetime the traces show the runs used.
  describe("its prompt cache line", () => {
    const assistant = (id: string, m5: number, h1: number): string =>
      JSON.stringify({ type: "assistant", message: { id, usage: { cache_creation: { ephemeral_5m_input_tokens: m5, ephemeral_1h_input_tokens: h1 } } } });
    const withTraces = (traces: Record<string, string[]>): string => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "report-cache-"));
      try {
        for (const [rel, lines] of Object.entries(traces)) {
          fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
          fs.writeFileSync(path.join(dir, rel), `${lines.join("\n")}\n`);
        }
        return report(meta, result, dir);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    it("gives one-hour writes as one-hour writes", () => {
      expect(withTraces({ "traces/escape/1.jsonl": [assistant("m1", 0, 1200)] })).toContain(
        "- **Prompt cache:** 0 tokens written to the five-minute cache, 1,200 to the one-hour cache, over 1 trace(s)",
      );
    });

    it("gives five-minute writes as five-minute writes, and both where there are both", () => {
      expect(withTraces({ "traces/escape/1.jsonl": [assistant("m1", 900, 0)] })).toContain("900 tokens written to the five-minute cache, 0 to the one-hour cache");
      expect(withTraces({ "traces/escape/1.jsonl": [assistant("m1", 900, 0)], "traces/clean/1.jsonl": [assistant("m2", 100, 50)] })).toContain(
        "1,000 tokens written to the five-minute cache, 50 to the one-hour cache, over 2 trace(s)",
      );
    });

    it("counts a model call a trace records as several lines once", () => {
      const lines = [assistant("m1", 300, 0), assistant("m1", 300, 0), JSON.stringify({ type: "user" }), assistant("m2", 200, 0), assistant("m1", 300, 0)];

      expect(withTraces({ "traces/escape/1.jsonl": lines })).toContain("500 tokens written to the five-minute cache");
    });

    it("says the lifetime is not recorded where there is no trace", () => {
      expect(withTraces({})).toContain("- **Prompt cache:** lifetime not recorded (no trace kept)");
      expect(text).toContain("- **Prompt cache:** lifetime not recorded (no trace kept)");
    });
  });

  it("has no such list where every run measured something", () => {
    const judged: EvalResult = { ...result, cases: result.cases.map((c) => ({ ...c, arms: { with: (c.arms.with ?? []).filter((r) => r.error === null) } })) };
    expect(report(meta, judged)).not.toMatch(/measured nothing/);
    expect(text).toMatch(/measured nothing/);
  });
});

describe("a two-sided Fisher exact test", () => {
  it("gives the figures the protocol rests on", () => {
    // evals/README.md, *The protocol*: the best case at 3 per arm is p = 0.10.
    expect(fisher(3, 3, 0, 3)).toBeCloseTo(0.1, 6);
    expect(fisher(2, 3, 0, 3)).toBeCloseTo(0.4, 6);
    expect(fisher(4, 6, 1, 6)).toBeCloseTo(0.2424, 4);
    expect(fisher(7, 9, 2, 9)).toBeCloseTo(0.0567, 4);
    expect(fisher(1, 3, 1, 3)).toBeCloseTo(1, 6);
    expect(fisher(0, 0, 1, 3)).toBeUndefined();
  });
});

describe("a run's records", () => {
  const meta: StageMeta = {
    prompt: "fix",
    revision: { file: "fix/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: false },
    arms: {
      before: { file: "fix/prompt.md", head: "1".repeat(40), lastChange: "2".repeat(40), blob: "3".repeat(40), uncommitted: false, extraction: "4".repeat(40) },
      after: { file: "fix/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: false, extraction: "5".repeat(40) },
    },
    cases: [
      { name: "rescue.before", case: "rescue", arm: "before", pr: 1, head: "d".repeat(40), clean: false, graders: { "01": "h1" }, note: "n".repeat(64) },
      { name: "rescue.after", case: "rescue", arm: "after", pr: 1, head: "d".repeat(40), clean: false, graders: { "01": "h1" }, note: "m".repeat(64) },
    ],
  };
  const result: EvalResult = {
    claudeVersion: "2.1.316",
    suite: { modelOverride: "opus", judgeModel: "haiku" },
    cases: ["rescue.before", "rescue.after"].map((name) => ({
      name,
      graders: [{ name: "01" }],
      arms: {
        with: [
          { error: null, costUsd: 1.5, judgeCostUsd: 0.03, turns: 40, tracePath: "/tmp/x/trace.jsonl", graders: [{ name: "01", passed: true, judgeVotes: [true, true, false] }] },
        ],
      },
    })),
  };

  it("carry each run's case, arm, prompt blob, extraction rules, note, result, judge votes, cost and grader hashes", () => {
    const records = runRecords(meta, result, "session-1", () => "traces/rescue.before/1.jsonl");

    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      session: "session-1",
      prompt: "fix",
      case: "rescue",
      arm: "before",
      blob: "3".repeat(40),
      extraction: "4".repeat(40),
      note: "n".repeat(64),
      model: "opus",
      judgeModel: "haiku",
      claudeVersion: "2.1.316",
      run: 1,
      error: null,
      skippedPaidGraders: false,
      costUsd: 1.5,
      judgeCostUsd: 0.03,
      turns: 40,
      trace: "traces/rescue.before/1.jsonl",
      graders: [{ name: "01", hash: "h1", passed: true, judgeVotes: [true, true, false] }],
    });
    expect(records[1]?.blob).toBe("c".repeat(40));
    expect(records[1]?.note).toBe("m".repeat(64));
  });
});

describe("a comparison", () => {
  const record = (over: Partial<RunRecord> & { passed: Record<string, boolean> }): RunRecord => {
    const { passed, ...rest } = over;
    return {
      session: "s1",
      prompt: "review",
      case: "escape",
      arm: "",
      blob: "c".repeat(40),
      note: null,
      model: "opus",
      judgeModel: "haiku",
      claudeVersion: "2.1.316",
      run: 1,
      error: null,
      costUsd: 1,
      judgeCostUsd: 0,
      turns: 1,
      trace: null,
      graders: Object.entries(passed).map(([name, ok]) => ({ name, hash: `h${name}`, passed: ok, judgeVotes: [] })),
      ...rest,
    };
  };
  const times = (n: number, make: () => RunRecord): RunRecord[] => Array.from({ length: n }, make);
  const before = [...times(6, () => record({ passed: { "01": true, "02": true } }))];
  const after = [
    ...times(6, () => record({ blob: "f".repeat(40), passed: { "01": false, "02": true } })),
    record({ blob: "f".repeat(40), error: "timed out", passed: {} }),
  ];

  it("sets each grader side by side, with the exact two-sided Fisher p", () => {
    const text = compare(before, after);

    expect(text).toMatch(/\| escape \| 01 \| 6\/6 \(100%; [^)]*\) \| 0\/6 \(0%; [^)]*\), 1 errored \| 0\.002 \|/);
    expect(text).toMatch(/\| escape \| 02 \| 6\/6 [^|]*\| 6\/6 [^|]*\| 1\.000 \|/);
  });

  it("keeps errored runs out of the denominator, and says how many there were", () => {
    const text = compare(before, after);

    expect(text).toContain("0/6 (0%");
    expect(text).toMatch(/1 errored/);
  });

  it("calls an effect only on a declared primary or guard, at p < 0.029, and 'not shown' otherwise", () => {
    const text = compare(before, after, { primary: ["escape/01"], guards: ["escape/02"] });

    expect(text).toMatch(/\| escape \| 01 \(primary\) \|.*\| fell \|/);
    expect(text).toMatch(/\| escape \| 02 \(guard\) \|.*\| not shown \|/);
    expect(compare(before, after)).toMatch(/\| escape \| 01 \|.*\| descriptive \|/);
    expect(() => compare(before, after, { primary: ["escape/09"] })).toThrow(/escape\/09/);
  });

  it("voids a declared grader a side has no completed run of, rather than ruling on 0/0", () => {
    const onlyErrored = [record({ blob: "f".repeat(40), error: "timed out", passed: {} })];
    const otherCase = [...after, record({ blob: "f".repeat(40), case: "clean", passed: { "01": true } })];

    // A side whose only run of the case errored.
    expect(compare(before, onlyErrored, { primary: ["escape/01"] })).toMatch(/\| escape \| 01 \(primary\) \|.*\| n\/a \| void \|/);
    // A case only one side's session ran (different `--case` sets).
    expect(compare(otherCase, after, { guards: ["clean/01"] })).toMatch(/\| clean \| 01 \(guard\) \|.*\| n\/a \| void \|/);
    expect(compare(before.concat(record({ case: "clean", passed: { "01": true } })), after, { guards: ["clean/01"] })).toMatch(/\| clean \| 01 \(guard\) \|.*\| n\/a \| void \|/);
  });

  it("voids a side with two or more errored runs on the case", () => {
    const errored = [...after, record({ blob: "f".repeat(40), error: "plan limit", passed: {} })];

    expect(compare(before, errored, { primary: ["escape/01"] })).toMatch(/\| escape \| 01 \(primary\) \|.*\| void \|/);
  });

  // #1051: a run whose judge was skipped at the cost ceiling measured nothing.
  it("keeps runs whose judge was skipped out of the passed count, the interval and the p, counted apart from errored runs", () => {
    const skipped = [...before.slice(0, 3), ...times(3, () => record({ skippedPaidGraders: true, passed: { "01": false, "02": false } }))];
    const text = compare(skipped, after);

    expect(text).toMatch(/\| escape \| 01 \| 3\/3 \(100%; [^)]*\), 3 not judged \| 0\/6 \(0%; [^)]*\), 1 errored \| 0\.012 \|/);
    expect(text).toMatch(/\| escape \| 02 \| 3\/3 [^|]*, 3 not judged \| 6\/6 /);
  });

  it("voids a side with an errored run and a run not judged on the case", () => {
    const mixed = [...after, record({ blob: "f".repeat(40), skippedPaidGraders: true, passed: { "01": false, "02": false } })];

    expect(compare(before, mixed, { primary: ["escape/01"] })).toMatch(/\| escape \| 01 \(primary\) \|.*, 1 errored, 1 not judged \|.*\| void \|/);
    expect(compare(before, after.slice(0, 6).concat(record({ blob: "f".repeat(40), skippedPaidGraders: true, passed: {} })), { primary: ["escape/01"] })).toMatch(/\| fell \|/);
  });

  it("reads the skip from a run directory's result where its records predate it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-"));
    try {
      const revision = (blob: string) => ({ file: "review/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob, uncommitted: false });
      const meta: StageMeta = {
        prompt: "review",
        revision: revision("c".repeat(40)),
        arms: { before: revision("1".repeat(40)), after: revision("c".repeat(40)) },
        cases: ["before", "after"].map((arm) => ({ name: `escape.${arm}`, case: "escape", arm, pr: 1, head: "d".repeat(40), clean: false, graders: { "01": "h1" } })),
      };
      const judged = (ok: boolean) => ({ error: null, skippedPaidGraders: false, graders: [{ name: "01", passed: ok }] });
      const skippedRun = { error: null, skippedPaidGraders: true, graders: [{ name: "01", passed: false, explanation: "skipped: cost ceiling" }] };
      const result: EvalResult = {
        claudeVersion: "2.1.316",
        suite: { modelOverride: "opus", judgeModel: "haiku" },
        cases: [
          { name: "escape.before", graders: [{ name: "01" }], arms: { with: [judged(false), skippedRun, skippedRun, skippedRun] } },
          { name: "escape.after", graders: [{ name: "01" }], arms: { with: [judged(true), judged(true), judged(true), judged(true)] } },
        ],
      };
      // Records as a run before #1051 wrote them: no field for the skip.
      const records = runRecords(meta, result, path.basename(dir)).map(({ skippedPaidGraders: _skipped, ...r }) => r);
      fs.writeFileSync(path.join(dir, "stage.json"), JSON.stringify(meta));
      fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
      fs.writeFileSync(path.join(dir, "runs.json"), JSON.stringify(records));

      const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "eval-prompts.ts"), "compare", dir, "--primary", "escape/01"], {
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT,
      });
      expect(out).toMatch(/\| escape \| 01 \(primary\) \| 0\/1 \(0%; [^)]*\), 3 not judged \| 4\/4 [^|]*\|[^|]*\| void \|/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("labels same-blob runs from more than one session as pooled", () => {
    const pooled = [...before, ...times(3, () => record({ session: "s0", passed: { "01": true, "02": true } }))];
    const text = compare(pooled, after);

    expect(text).toMatch(/\*\*Before:\*\* pooled from 2 sessions/);
    expect(text).toContain("9/9");
  });

  it("refuses to pool runs of different prompt blobs on one side", () => {
    expect(() => compare([...before, record({ blob: "9".repeat(40), passed: { "01": true } })], after)).toThrow(/blob/);
  });

  it("refuses a model, Claude Code, judge or grader that differs between the sides", () => {
    const changed = (over: Partial<RunRecord>): RunRecord[] => after.map((r) => ({ ...r, ...over }));

    expect(() => compare(before, changed({ model: "sonnet" }))).toThrow(/model/);
    expect(() => compare(before, changed({ claudeVersion: "2.1.400" }))).toThrow(/Claude Code/);
    expect(() => compare(before, changed({ judgeModel: "sonnet" }))).toThrow(/judge/);
    // A stored run from before the judge was named (#1009) against one that names it.
    expect(() => compare(changed({ judgeModel: "(not recorded)" }), changed({ judgeModel: "claude-sonnet-5-5" }))).toThrow(/judge/);
    const regraded = after.map((r) => ({ ...r, graders: r.graders.map((g) => ({ ...g, hash: "other" })) }));
    expect(() => compare(before, regraded)).toThrow(/grader/i);
  });

  it("says when both sides ran one blob, so every difference is noise", () => {
    expect(compare(before, before.map((r) => ({ ...r, session: "s2" })))).toMatch(/same prompt blob/i);
  });

  // #1008: a note is rendered per case, so a side holds one per case.
  it("refuses to pool runs of one case replayed under different notes, and names the extraction rules each side ran", () => {
    const noted = (note: string, over: Partial<RunRecord> = {}): RunRecord => record({ note, extraction: "e".repeat(40), passed: { "01": true }, ...over });
    const one = [noted("a".repeat(64)), noted("a".repeat(64), { session: "s2" }), noted("b".repeat(64), { case: "clean" })];

    expect(() => compare([...one, noted("9".repeat(64), { session: "s3" })], after)).toThrow(/before runs of escape were replayed under more than one note/);
    const text = compare(one, one.map((r) => ({ ...r, extraction: "f".repeat(40), note: r.note === null ? null : `${r.note.slice(0, 63)}0` })));
    expect(text).toContain(`blob \`${"c".repeat(12)}\`, extraction \`${"e".repeat(12)}\``);
    expect(text).toContain(`extraction \`${"f".repeat(12)}\``);
    // The rules differ, so the sides are not noise though the prompt blob is one.
    expect(text).not.toMatch(/same prompt blob/i);
    // A run staged before notes were recorded pools with any.
    expect(() => compare([...one, noted("a".repeat(64)), { ...noted("x"), note: null }], one)).not.toThrow();
  });
});

describe("a pooled guard", () => {
  // A seeded generator (mulberry32), so each simulation draws the same runs every time.
  const seeded = (seed: number): (() => number) => {
    let t = seed >>> 0;
    return () => {
      t = (t + 0x6d2b79f5) >>> 0;
      let x = Math.imul(t ^ (t >>> 15), 1 | t);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
  };
  const draws = (random: () => number, p: number, n: number): number => Array.from({ length: n }, () => random() < p).filter(Boolean).length;
  // The clean cases' medium+ graders in the 2026-12-20 baseline after #1088: 5 of 6, then 6 of 6 three times.
  const MEDIUM_PLUS = [5 / 6, 1, 1, 1];

  /** How often the staged rule calls `fell`, and its mean runs over both arms, when each case drops by `drop`. */
  const simulate = (rates: readonly number[], drop: number, trials = 20000, seed = 7): { fell: number; runs: number } => {
    const random = seeded(seed);
    let fell = 0;
    let runs = 0;
    for (let i = 0; i < trials; i++) {
      const strata = rates.map(() => ({ before: { passed: 0, n: 0 }, after: { passed: 0, n: 0 } }));
      for (;;) {
        strata.forEach((s, j) => {
          const p = rates[j] ?? 0;
          s.before = { passed: s.before.passed + draws(random, p, 2), n: s.before.n + 2 };
          s.after = { passed: s.after.passed + draws(random, Math.max(0, p - drop), 2), n: s.after.n + 2 };
        });
        const { verdict } = poolLook(strata);
        if (verdict.startsWith("fell")) fell++;
        if (!verdict.includes("run 2 more")) break;
      }
      runs += strata.reduce((sum, s) => sum + s.before.n + s.after.n, 0);
    }
    return { fell: fell / trials, runs: runs / trials };
  };

  it("takes the Cochran-Mantel-Haenszel z stratified by case, positive where the after side is worse", () => {
    // One stratum of 4/4 against 0/4: (4 - 2) / sqrt(16 * 4 * 4 / (64 * 7)).
    expect(cmh([{ before: { passed: 4, n: 4 }, after: { passed: 0, n: 4 } }])).toBeCloseTo(2 / Math.sqrt(256 / 448), 10);
    expect(cmh([{ before: { passed: 0, n: 4 }, after: { passed: 4, n: 4 } }])).toBeLessThan(0);
    // A stratum where every run passed carries no information, and none at all is z = 0.
    expect(cmh([{ before: { passed: 2, n: 2 }, after: { passed: 2, n: 2 } }])).toBe(0);
    const one = { before: { passed: 4, n: 4 }, after: { passed: 1, n: 4 } };
    expect(cmh([one, { before: { passed: 2, n: 2 }, after: { passed: 2, n: 2 } }])).toBeCloseTo(cmh([one]), 10);
    // Unequal arms: n1 n2 t (N - t) / (N^2 (N - 1)) for the variance.
    expect(cmh([{ before: { passed: 3, n: 3 }, after: { passed: 1, n: 4 } }])).toBeCloseTo((3 - (3 * 4) / 7) / Math.sqrt((3 * 4 * 4 * 3) / (49 * 6)), 10);
  });

  it("holds O'Brien-Fleming boundaries for three looks at 5% one-sided, derived again by simulation", () => {
    // Under no effect the z at look k is S_k / sqrt(k), S a sum of k standard normals,
    // and the boundary at look k is c sqrt(3 / k): crossing any look is max S_k / sqrt(3) >= c.
    const random = seeded(11);
    const normal = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    const maxima: number[] = [];
    for (let i = 0; i < 200000; i++) {
      let sum = 0;
      let max = -Infinity;
      for (let k = 1; k <= 3; k++) {
        sum += normal();
        max = Math.max(max, sum / Math.sqrt(3));
      }
      maxima.push(max);
    }
    maxima.sort((x, y) => x - y);
    const c = maxima[Math.floor(0.95 * maxima.length)] ?? 0;
    expect(POOL_BOUNDS).toHaveLength(3);
    POOL_BOUNDS.forEach((bound, k) => expect(Math.abs(bound - c * Math.sqrt(3 / (k + 1)))).toBeLessThan(0.02));
    expect(POOL_FUTILITY).toEqual([0, 0.5]);
  });

  it("holds the false alarm under 5% on the medium+ baseline rates, and at rates the cases could move to", () => {
    expect(simulate(MEDIUM_PLUS, 0).fell).toBeLessThan(0.05);
    for (const rate of [0.3, 0.5, 0.75, 0.9]) expect(simulate([rate, rate, rate, rate], 0, 10000).fell).toBeLessThan(0.05);
  });

  it("catches a drop on the medium+ baseline rates as often as the design simulated, at its price", () => {
    const smaller = simulate(MEDIUM_PLUS, 0.22);
    expect(smaller.fell).toBeGreaterThan(0.6);
    expect(smaller.fell).toBeLessThan(0.75);
    const larger = simulate(MEDIUM_PLUS, 0.33);
    expect(larger.fell).toBeGreaterThan(0.83);
    expect(larger.fell).toBeLessThan(0.95);
    expect(larger.runs).toBeGreaterThan(30);
    expect(larger.runs).toBeLessThan(42);
  });

  it("checks only the look the runs reach, and says whether to stop or run more", () => {
    const strata = (b: number, a: number, n: number) => [0, 1, 2, 3].map(() => ({ before: { passed: b, n }, after: { passed: a, n } }));
    expect(poolLook(strata(2, 0, 2)).verdict).toBe("fell (look 1)");
    expect(poolLook(strata(2, 1, 2)).verdict).toBe("not shown (look 1 of 3, run 2 more per arm)");
    expect(poolLook(strata(2, 2, 2)).verdict).toBe("not shown (stopped at look 1)");
    expect(poolLook(strata(4, 3, 4)).verdict).toBe("not shown (look 2 of 3, run 2 more per arm)");
    expect(poolLook(strata(5, 4, 6)).verdict).toBe("not shown (stopped at look 3)");
    expect(poolLook(strata(6, 5, 6)).verdict).toBe("fell (look 3)");
    // The look is the one every case reached on both sides: 3 runs is still look 1.
    expect(poolLook([...strata(2, 1, 2), { before: { passed: 3, n: 3 }, after: { passed: 2, n: 3 } }]).look).toBe(1);
    expect(poolLook(strata(1, 1, 1)).verdict).toBe("not shown (no look yet: run 2 per arm per case)");
    // More than 6 runs is read at the last look.
    expect(poolLook(strata(8, 8, 8)).verdict).toBe("not shown (stopped at look 3)");
  });

  const record = (over: Partial<RunRecord> & { passed: Record<string, boolean> }): RunRecord => {
    const { passed, ...rest } = over;
    return {
      session: "s1",
      prompt: "review",
      case: "a",
      arm: "",
      blob: "c".repeat(40),
      note: null,
      model: "opus",
      judgeModel: "haiku",
      claudeVersion: "2.1.316",
      run: 1,
      error: null,
      costUsd: 1,
      judgeCostUsd: 0,
      turns: 1,
      trace: null,
      graders: Object.entries(passed).map(([name, ok]) => ({ name, hash: `h${name}`, passed: ok, judgeVotes: [] })),
      ...rest,
    };
  };
  const side = (blob: string, passes: Record<string, number>, n = 2): RunRecord[] =>
    Object.entries(passes).flatMap(([name, k]) =>
      Array.from({ length: n }, (_, i) => record({ case: name, blob, run: i + 1, passed: { "01": i < k, "02": i < k } })),
    );
  const before = side("c".repeat(40), { a: 2, b: 2, c: 2, d: 2 });
  const after = side("f".repeat(40), { a: 0, b: 0, c: 0, d: 0 });
  const pool = { name: "clean-guard", members: ["a/02", "b/02", "c/02", "d/02"] };

  it("gives the pool one verdict, and its members' rows none", () => {
    const text = compare(before, after, { primary: ["a/01"], pools: [pool] });

    expect(text).toMatch(/\| a \| 01 \(primary\) \|.*\| not shown \|/);
    for (const c of ["a", "b", "c", "d"]) expect(text).toMatch(new RegExp(`\\| ${c} \\| 02 \\(pool clean-guard\\) \\|.*\\| descriptive \\|`));
    expect(text).toMatch(/Cochran-Mantel-Haenszel/);
    expect(text).toMatch(/\| clean-guard \| a\/02, b\/02, c\/02, d\/02 \| 8\/8 \| 0\/8 \| 2 \| 3\.46 \| fell \(look 1\) \|/);
    const flat = compare(before, before.map((r) => ({ ...r, session: "s2" })), { pools: [pool] });
    expect(flat).toMatch(/\| clean-guard \|.*\| 0\.00 \| not shown \(stopped at look 1\) \|/);
  });

  it("voids the pool where a member's side measured nothing", () => {
    const errored = after.filter((r) => r.case !== "d").concat(record({ case: "d", blob: "f".repeat(40), error: "timed out", passed: {} }));
    expect(compare(before, errored, { pools: [pool] })).toMatch(/\| clean-guard \|.*\| void \|/);
  });

  it("leaves a comparison with no pool as it was", () => {
    expect(compare(before, after, { guards: ["a/02"] })).not.toMatch(/pool|Cochran/i);
    expect(compare(before, after, { guards: ["a/02"] })).toMatch(/\| a \| 02 \(guard\) \|.*\| (fell|not shown) \|/);
  });

  it("coexists with a guard on another case, and refuses one on a pool's case", () => {
    const three = { name: "g", members: ["a/02", "b/02", "c/02"] };
    expect(compare(before, after, { guards: ["d/02"], pools: [three] })).toMatch(/\| d \| 02 \(guard\) \|/);
    expect(() => compare(before, after, { guards: ["a/02"], pools: [three] })).toThrow(/a\/02.*pool g/);
    expect(() => compare(before, after, { guards: ["a/01"], pools: [three] })).toThrow(/pool g/);
    expect(() => compare(before, after, { primary: ["a/02"], pools: [three] })).toThrow(/pool g/);
    expect(() => compare(before, after, { pools: [{ name: "g", members: ["a/09"] }] })).toThrow(/a\/09/);
    expect(() => compare(before, after, { pools: [{ name: "g", members: ["a/01", "a/02"] }] })).toThrow(/one grader per case/);
    expect(() => compare(before, after, { pools: [three, { name: "h", members: ["c/02", "d/02"] }] })).toThrow(/c\/02/);
  });

  it("is declared on the command line as <name>:<case>/<grader>,...", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-pool-"));
    try {
      fs.writeFileSync(path.join(dir, "stage.json"), JSON.stringify({ prompt: "review" }));
      fs.writeFileSync(path.join(dir, "runs.json"), JSON.stringify([...before, ...after].map((r) => ({ ...r, arm: r.blob === before[0]?.blob ? "before" : "after" }))));
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [path.join(ROOT, "scripts", "eval-prompts.ts"), "compare", "--before", `${dir}#before`, "--after", `${dir}#after`, ...args], {
          encoding: "utf8",
          timeout: SUBPROCESS_TIMEOUT,
        });
      expect(run("--pool", "clean-guard:a/02,b/02,c/02,d/02").stdout).toMatch(/\| clean-guard \|.*\| fell \(look 1\) \|/);
      const malformed = run("--pool", "a/02,b/02");
      expect(malformed.status).not.toBe(0);
      expect(malformed.stderr).toMatch(/<name>:<case>\/<grader>/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a kept sandbox", () => {
  // As Claude Code 2.1.316 names it: `mkdtemp` of `claude-eval-` in the temp
  // dir, or of `/tmp/e-` on macOS, by its real path; the trace in `out/`.
  it("is found from a run's trace on Linux and on macOS", () => {
    expect(sandboxOf("/tmp/claude-eval-Ab12/out/trace.jsonl", "linux", "/tmp")).toBe("/tmp/claude-eval-Ab12");
    expect(sandboxOf("/tmp/e-Ab12/out/trace.jsonl", "darwin")).toBe("/tmp/e-Ab12");
    expect(sandboxOf("/private/tmp/e-Ab12/out/trace.jsonl", "darwin")).toBe(fs.existsSync("/private/tmp") ? "/private/tmp/e-Ab12" : undefined);
    expect(sandboxOf("/tmp/e-Ab12/out/trace.jsonl", "linux", "/tmp")).toBeUndefined();
    expect(sandboxOf("/elsewhere/claude-eval-Ab12/out/trace.jsonl", "linux", "/tmp")).toBeUndefined();
  });

  it("is removed when the tool has sealed it, and a removal that fails is a warning", () => {
    // The seal `--keep-temp` leaves: home/ and tmp/ moved into sealed/ at mode
    // 000, and the root at 0500.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-eval-test-"));
    fs.mkdirSync(path.join(root, "out"));
    fs.writeFileSync(path.join(root, "out", "trace.jsonl"), "{}\n");
    fs.mkdirSync(path.join(root, "sealed", "home", "cwd"), { recursive: true });
    fs.mkdirSync(path.join(root, "sealed", "tmp"));
    fs.writeFileSync(path.join(root, "sealed", "home", "cwd", "file"), "x");
    fs.chmodSync(path.join(root, "sealed"), 0o000);
    fs.chmodSync(root, 0o500);

    expect(removeSandbox(root)).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
    expect(removeSandbox(path.join(root, "missing"))).toBe(false);
  });
});

// #1052: the evals ask for the five-minute prompt cache, whatever the shell holds.
describe("the claude process an eval run starts", { timeout: 4 * SUBPROCESS_TIMEOUT }, () => {
  const start = (
    ttl: string | undefined,
    command: readonly string[] = ["controls", "review", "--model", "m", "--max-cost-usd", "1"],
  ): { ttl: string; keep: string; args: string[]; dir: string; started: boolean; status: number | null; stderr: string } => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-"));
    try {
      const bin = path.join(tmp, "bin");
      fs.mkdirSync(bin);
      const seen = path.join(tmp, "seen");
      fs.writeFileSync(
        path.join(bin, "claude"),
        `#!/bin/sh\nprintf '%s\\n' "\${CLAUDE_CODE_PROMPT_CACHE_TTL-unset}" "\${KEEP_ME-unset}" "$@" > "${seen}"\n`,
        { mode: 0o755 },
      );
      const { CLAUDE_CODE_PROMPT_CACHE_TTL: _ttl, ...env } = process.env;
      const runs = path.join(tmp, "runs");
      // The fake writes no result, so the script exits 1 after starting it.
      const out = spawnSync(process.execPath, [path.join(ROOT, "scripts", "eval-prompts.ts"), ...command], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT,
        env: { ...env, PATH: `${bin}${path.delimiter}${env["PATH"] ?? ""}`, EVAL_RUNS_DIR: runs, KEEP_ME: "kept", ...(ttl === undefined ? {} : { CLAUDE_CODE_PROMPT_CACHE_TTL: ttl }) },
      });
      const started = fs.existsSync(seen);
      const [seenTtl = "", keep = "", ...args] = started ? fs.readFileSync(seen, "utf8").replace(/\n$/, "").split("\n") : [];
      const dir = fs.existsSync(runs) ? path.join(runs, fs.readdirSync(runs)[0] ?? "") : "";
      return { ttl: seenTtl, keep, args, dir, started, status: out.status, stderr: out.stderr };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  it("asks for the five-minute cache whether the shell sets none or the one-hour one", () => {
    expect(start(undefined).ttl).toBe("5m");
    expect(start("1h").ttl).toBe("5m");
  });

  it("passes the rest of the environment and the same arguments as before", () => {
    const { keep, args, dir } = start(undefined);

    expect(keep).toBe("kept");
    expect(args).toEqual([
      "plugin", "eval", dir,
      "--scaffold", "--trust-plugin",
      "--ablation", "none", "--no-publish",
      "--threshold", "0",
      "--model", "m",
      "--judge-model", "claude-sonnet-5-5",
      "--max-cost-usd", "1",
      "--json", path.join(dir, "result.json"),
      "--output-dir", path.join(dir, "tool"),
      "--runs", "1",
    ]);
  });

  // #1009: a comparison holds only between runs of one judge, so every run names it.
  const commands: Record<string, readonly string[]> = {
    "a plain run": ["review"],
    ab: ["ab", "review", "HEAD"],
    noise: ["noise", "review"],
    controls: ["controls", "review"],
  };
  const judgeOf = (args: readonly string[]): string | undefined => {
    const at = args.indexOf("--judge-model");
    return at === -1 ? undefined : args[at + 1];
  };
  for (const [name, command] of Object.entries(commands)) {
    it(`passes the default judge to the tool on ${name} that names none`, () => {
      expect(judgeOf(start(undefined, [...command, "--model", "m", "--max-cost-usd", "1", "--case", "clean-adopter-action-notes"]).args)).toBe("claude-sonnet-5-5");
    });

    it(`passes the judge named on ${name}`, () => {
      expect(judgeOf(start(undefined, [...command, "--model", "m", "--max-cost-usd", "1", "--case", "clean-adopter-action-notes", "--judge-model", "claude-haiku-5-5"]).args)).toBe("claude-haiku-5-5");
    });
  }

  it("refuses the skeptic controls without starting the tool, since a regex grader has no judge to rule", () => {
    const { started, status, stderr } = start(undefined, ["controls", "skeptic", "--model", "m", "--max-cost-usd", "1"]);

    expect(started).toBe(false);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/deterministic/);
    expect(stderr).toMatch(/layout test/);
  });
});

describe("an analysis of stored runs", () => {
  const record = (over: Partial<RunRecord> & { passed: Record<string, boolean>; votes?: Record<string, boolean[]> }): RunRecord => {
    const { passed, votes, ...rest } = over;
    return {
      session: "s1",
      prompt: "review",
      case: "escape",
      arm: "",
      blob: "c".repeat(40),
      note: null,
      model: "opus",
      judgeModel: "haiku",
      claudeVersion: "2.1.316",
      run: 1,
      error: null,
      skippedPaidGraders: false,
      costUsd: 1,
      judgeCostUsd: 0,
      turns: 10,
      trace: null,
      graders: Object.entries(passed).map(([name, ok]) => ({ name, hash: `h${name}`, passed: ok, judgeVotes: votes?.[name] ?? [] })),
      ...rest,
    };
  };
  const runs = (records: readonly RunRecord[]): StoredRun[] => records.map((r) => ({ record: r }));
  const numbered = (records: RunRecord[]): RunRecord[] => records.map((r, i) => ({ ...r, run: i + 1 }));
  const section = (text: string, heading: string): string => (text.split(`#### ${heading}`)[1] ?? "").split("\n#### ")[0] ?? "";

  describe("its stuck graders", () => {
    const twelve = numbered(Array.from({ length: 12 }, (_, i) => record({ passed: { "01": i === 0, "02": true, "03": i < 6 } })));
    const text = analyze(runs(twelve));
    const stuck = section(text, "Stuck graders");

    it("lists one near 0% as unable to fall and one near 100% as unable to rise, apart, and not one at 50%", () => {
      const fall = (stuck.split("**Cannot rise**")[0] ?? "").split("**Cannot fall**")[1] ?? "";
      const rise = stuck.split("**Cannot rise**")[1] ?? "";
      expect(fall).toMatch(/\| review \| escape \| 01 \| `h01` \| 1\/12 \| 8% \|/);
      expect(rise).toMatch(/\| review \| escape \| 02 \| `h02` \| 12\/12 \| 100% \|/);
      expect(fall).not.toContain("| 02 |");
      expect(rise).not.toContain("| 01 |");
      expect(stuck).not.toContain("| 03 |");
    });

    it("pools both arms, so a grader at 0 of 6 in one and 6 of 6 in the other is not stuck", () => {
      const arms = numbered([
        ...Array.from({ length: 6 }, () => record({ arm: "before", passed: { "01": false } })),
        ...Array.from({ length: 6 }, () => record({ arm: "after", blob: "f".repeat(40), passed: { "01": true } })),
      ]);
      const out = section(analyze(runs(arms)), "Stuck graders");
      expect(out).not.toContain("| 01 |");
    });

    it("does not list a grader counted over too few runs (under 6) to call stuck, and says how many there were", () => {
      const five = numbered(Array.from({ length: 5 }, () => record({ passed: { "01": false } })));
      const out = section(analyze(runs(five)), "Stuck graders");
      expect(out).not.toContain("| 01 |");
      expect(out).toMatch(/1 grader counted over too few runs \(under 6\) to call stuck\./);
      expect(out).not.toContain("not judged");
    });

    it("leaves errored and not-judged runs out of every rate, counts them apart, and counts a given grader over the runs that passed the other", () => {
      const mixed = numbered([
        // 02 is given 01: of the 8 runs that passed 01, 7 passed 02.
        ...Array.from({ length: 8 }, (_, i) => record({ passed: { "01": true, "02": i > 0 } })),
        ...Array.from({ length: 4 }, () => record({ passed: { "01": false, "02": false } })),
        record({ error: "timed out", passed: {} }),
        record({ skippedPaidGraders: true, passed: { "01": false, "02": false } }),
      ]).map((r) => ({ ...r, graders: r.graders.map((g) => (g.name === "02" ? { ...g, rule: { kind: "given" as const, grader: "01" } } : g)) }));
      const out = analyze(runs(mixed));
      expect(out).toMatch(/14 run\(s\): 12 counted; left out 1 errored, 1 not judged/);
      expect(section(out, "Stuck graders")).toMatch(/\| 02 given 01 \| `h02` \| 7\/8 \| 88% \|/);
      // 01 is 8 of 12: the errored and not-judged runs are in no rate.
      expect(section(out, "Stuck graders")).not.toMatch(/\| 01 \|/);
    });

    it("says so when a list is empty", () => {
      const out = analyze(runs(numbered(Array.from({ length: 12 }, (_, i) => record({ passed: { "03": i < 6 } })))));
      expect(section(out, "Stuck graders")).toContain("None.");
      expect(section(out, "Split votes")).toContain("None.");
      expect(section(out, "Outlier runs")).toContain("None.");
    });
  });

  describe("its split votes", () => {
    const votes = (split: number, of: number, grader: string): Record<string, boolean[]>[] =>
      Array.from({ length: of }, (_, i) => ({ [grader]: i < split ? [true, false, true] : [true, true, true] }));
    const records = numbered(
      Array.from({ length: 12 }, (_, i) =>
        record({
          passed: { "01": true, "02": true, "03": true },
          votes: { ...votes(2, 12, "01")[i], ...votes(1, 12, "02")[i] },
        }),
      ),
    );
    const out = section(analyze(runs(records)), "Split votes");

    it("lists a grader split in 2 of 12 rulings with both counts, and not one split in 1 of 12 or one with no votes", () => {
      expect(out).toMatch(/\| review \| escape \| 01 \| `h01` \| 2 \| 12 \| 17% \|/);
      expect(out).not.toContain("| 02 |");
      expect(out).not.toContain("| 03 |");
    });

    it("leaves a not-judged run's votes out", () => {
      const skipped = [...records, ...numbered(Array.from({ length: 20 }, () => record({ skippedPaidGraders: true, passed: { "02": false }, votes: { "02": [true, false] } })))];
      expect(section(analyze(runs(skipped)), "Split votes")).not.toContain("| 02 |");
    });
  });

  describe("its outlier runs", () => {
    const at = (turns: number, cost: number, run: number): RunRecord => record({ run, turns, costUsd: cost, trace: `traces/escape/${run}.jsonl`, passed: { "01": true } });
    const records = [...Array.from({ length: 9 }, (_, i) => at(10, 1, i + 1)), at(21, 1, 10), at(10, 0.4, 11), at(19, 1, 12)];
    const stored = records.map((r) => ({ record: r, tracePath: `/runs/s1/${r.trace ?? ""}` }));
    const out = section(analyze(stored), "Outlier runs");

    it("lists a run at 2.1 times its arm's median turns and one at 0.4 times its median cost, with the trace's path, and not one at 1.9 times", () => {
      expect(out).toMatch(/\| s1 \| escape \|  \| 10 \| turns \| 21 \| 10 \| 2\.1x \| `\/runs\/s1\/traces\/escape\/10\.jsonl` \|/);
      expect(out).toMatch(/\| s1 \| escape \|  \| 11 \| cost \| \$0\.40 \| \$1\.00 \| 0\.4x \| `\/runs\/s1\/traces\/escape\/11\.jsonl` \|/);
      expect(out).not.toContain("| 12 |");
    });

    it("leaves errored and not-judged runs out of the median and the list", () => {
      const left = [...stored, { record: { ...at(100, 50, 13), error: "x" } }, { record: { ...at(100, 50, 14), skippedPaidGraders: true } }];
      const text = section(analyze(left), "Outlier runs");
      expect(text).not.toContain("| 13 |");
      expect(text).not.toContain("| 14 |");
    });
  });

  describe("its failed tool calls", () => {
    const use = (id: string, name: string): string => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } });
    const result = (id: string, text: string, isError: boolean): string =>
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: text }] } });
    const traced = (run: number, lines: string[]): StoredRun => ({
      record: record({ run, trace: `traces/escape/${run}.jsonl`, passed: { "01": true } }),
      tracePath: `/runs/s1/traces/escape/${run}.jsonl`,
      trace: `${lines.join("\n")}\n`,
    });
    const list = (stored: readonly StoredRun[]): string => section(analyze(stored), "Failed tool calls");

    it("groups two results that differ only in sandbox path, the shell's working-directory file and a line number, counting both runs", () => {
      const out = list([
        traced(1, [use("a", "Bash"), result("a", "Exit code 1\ncat: /tmp/claude-eval-Ab12/repo/x.txt: No such file or directory\n/bin/bash: line 3: /tmp/claude-1f2e-cwd: Read-only file system", true)]),
        traced(2, [use("b", "Bash"), result("b", "Exit code 1\ncat: /tmp/claude-eval-Zz99/repo/x.txt: No such file or directory\n/bin/bash: line 7: /tmp/claude-9a0b-cwd: Read-only file system", true)]),
      ]);
      expect(out).toMatch(/\| `cat: <sandbox>\/repo\/x\.txt: No such file or directory` \| Bash \| 2 \| 2 \|/);
      expect(out).toMatch(/\| `\/bin\/bash: line N: <cwd-file>: Read-only file system` \| Bash \| 2 \| 2 \|/);
      expect(out).toContain("2 of 2 tool calls were marked failed");
    });

    // Lines bash printed (in a scratch folder bound read-only) for the names Claude Code
    // 2.1.316 gives the file: `<sandboxTmpDir>/cwd-<id>` under its sandbox,
    // `<tmp>/claude-<id>-cwd` outside it, where `<id>` is 4 hex digits, with a
    // `-<suffix>` on some calls.
    it("groups the working-directory file's every spelling, sandboxed or not, with or without a suffix, as one message", () => {
      const lines = [
        "bash: line 1: /tmp/scratch-25Vn/ro/claude-1001/cwd-3fa0: Read-only file system",
        "bash: line 2: /tmp/scratch-25Vn/ro/claude-eval-sandbox-Q7/cwd-e04d: Read-only file system",
        "bash: line 3: /tmp/scratch-25Vn/ro/claude-1001/cwd-b71c-0c1d: Read-only file system",
        "bash: line 1: /tmp/scratch-25Vn/ro/claude-9c3e-cwd: Read-only file system",
        "bash: line 2: /tmp/scratch-25Vn/ro/claude-51ab-p1-cwd: Read-only file system",
      ];
      const out = list(lines.map((line, i) => traced(i + 1, [use(`u${i}`, "Bash"), result(`u${i}`, `x\n${line}`, false)])));
      expect(out).toMatch(/\| `bash: line N: <cwd-file>: Read-only file system` \| Bash \| 5 \| 5 \|/);
      expect(out).not.toMatch(/cwd-[0-9a-f]{4}|[0-9a-f]-cwd/);
    });

    it("finds `npx: command not found` between ordinary output and the working-directory line, marked failed or not, and not in a Read that quotes it", () => {
      const npx = "building...\nok 3 files\n/bin/bash: line 1: npx: command not found\n/bin/bash: line 2: /tmp/claude-77aa-cwd: Operation not permitted";
      const out = list([
        traced(1, [use("a", "Bash"), result("a", npx, true)]),
        traced(2, [use("b", "Bash"), result("b", npx, false)]),
        traced(3, [use("c", "Read"), result("c", npx, false)]),
      ]);
      expect(out).toMatch(/\| `\/bin\/bash: line N: npx: command not found` \| Bash \| 2 \| 2 \|/);
      expect(out).not.toContain("building");
      expect(out).not.toContain("Read");
      expect(out).toContain("1 of 3 tool calls were marked failed");
    });

    it("counts git's and npm's own `fatal:`, `error:` and `npm error` lines, and not prose that starts with the word error", () => {
      const text = [
        "fatal: path 'x' does not exist in 'HEAD'",
        "error: pathspec 'x' did not match any file(s) known to git",
        "npm error code ENOENT",
        "npm ERR! missing script: build",
        "error naming its file, its pin and the minimum, with init as the fix, and is",
        "error, naming its file and pin, and 'init' moves the pin",
        "Errors are counted apart.",
        "fatal flaw in the plan",
      ].join("\n");
      const out = list([traced(1, [use("a", "Bash"), result("a", text, false)])]);
      expect(out).toMatch(/\| `fatal: path 'x' does not exist in 'HEAD'` \| Bash \| 1 \| 1 \|/);
      expect(out).toMatch(/\| `error: pathspec 'x' did not match any file\(s\) known to git` \| Bash \| 1 \| 1 \|/);
      expect(out).toMatch(/\| `npm error code ENOENT` \| Bash \| 1 \| 1 \|/);
      expect(out).toMatch(/\| `npm ERR! missing script: build` \| Bash \| 1 \| 1 \|/);
      expect(out).not.toContain("error naming");
      expect(out).not.toContain("error, naming");
      expect(out).not.toContain("Errors are");
      expect(out).not.toContain("fatal flaw");
    });

    // Printed by grep, cat and the tools themselves, in a scratch folder holding copies of this
    // repository's suite.yaml, README.md and ADOPTING.md and a two-line prose.txt.
    it("counts a tool's own `prog: ...: <strerror>` and `prog: cannot ... '<operand>'` lines, and not a grep or cat of prose that quotes one", () => {
      const prose = [
        "x/README.md:416:  '.git/index.lock': Read-only file system`. **Shell commands cannot write anywhere in the",
        "x/ADOPTING.md:1786:> or `jq` wrote to stderr, so a runner without `jq` says `jq: command not found` outright.",
        "x/suite.yaml:138:  - Most commands end with a `cwd-…: Read-only file system` line, and often a non-zero exit status,",
        "x/README.md:  - **`mktemp` fails, and nearly every command ends with a `cwd-…: Read-only file system` line**",
        "> or `jq` wrote to stderr, so a runner without `jq` says `jq: command not found` outright.",
        "Reason: cannot fall below zero",
        "note: cannot be undone",
      ];
      const tools = [
        "cat: x/nope: No such file or directory",
        "ls: cannot access 'x/nope': No such file or directory",
        "bash: line 1: npxx: command not found",
        "bash: line 1: cd: /nope: No such file or directory",
        "mkdir: cannot create directory ‘ro/a’: Permission denied",
        "touch: cannot touch 'ro/b': Permission denied",
        "mktemp: failed to create file via template ‘/nope/t.XXXX’: No such file or directory",
        "cp: cannot stat 'x/nope': No such file or directory",
      ];
      const out = list([traced(1, [use("a", "Bash"), result("a", [...prose, ...tools].join("\n"), false)])]);
      for (const line of tools) expect(out).toContain(`| \`${line.replace(/line \d+/, "line N")}\` | Bash | 1 | 1 |`);
      expect(out.match(/^\| `/gm)).toHaveLength(tools.length);
      for (const fragment of ["index.lock", "jq", "cwd-", "Reason", "note: cannot"]) expect(out).not.toContain(fragment);
    });

    it("takes a non-Bash tool's message where it is marked failed", () => {
      const out = list([traced(1, [use("a", "Read"), result("a", "<tool_use_error>File does not exist.</tool_use_error>", true)])]);
      expect(out).toMatch(/\| `File does not exist\.` \| Read \| 1 \| 1 \|/);
    });

    it("puts a group seen in under 10% of the traced runs on one line with the others", () => {
      const quiet = Array.from({ length: 11 }, (_, i) => traced(i + 2, [use("q", "Bash"), result("q", "fine", false)]));
      const out = list([traced(1, [use("a", "Bash"), result("a", "mktemp: failed to create file via template ‘/nope/t.XXXX’: No such file or directory", true)]), ...quiet]);
      expect(out).not.toContain("| `mktemp");
      expect(out).toMatch(/1 more message, each seen in under 10% of the 12 traced runs \(1 call\)/);
    });

    it("reports a run whose trace is missing, and one whose trace does not parse, as not read", () => {
      const out = list([
        { record: record({ run: 1, passed: { "01": true } }) },
        { record: record({ run: 2, trace: "traces/escape/2.jsonl", passed: { "01": true } }), tracePath: "/runs/s1/traces/escape/2.jsonl" },
        { ...traced(3, [use("a", "Bash"), "{not json"]) },
      ]);
      expect(out).toMatch(/3 run\(s\) not read/);
      expect(out).toMatch(/- s1 escape run 1: no trace kept/);
      expect(out).toMatch(/- s1 escape run 2: no trace at `\/runs\/s1\/traces\/escape\/2\.jsonl`/);
      expect(out).toMatch(/- s1 escape run 3: line 2 of `\/runs\/s1\/traces\/escape\/3\.jsonl` does not parse/);
      expect(out).toContain("0 of 0 tool calls were marked failed, over 0 traced runs");
    });
  });
});

describe("the analyze command", { timeout: 8 * SUBPROCESS_TIMEOUT }, () => {
  const cli = (args: readonly string[]): { status: number; stdout: string; stderr: string } => {
    const out = spawnSync(process.execPath, [path.join(ROOT, "scripts", "eval-prompts.ts"), "analyze", ...args], { encoding: "utf8", timeout: SUBPROCESS_TIMEOUT });
    return { status: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
  };
  const revision = { file: "review/prompt.md", head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: false };
  const runDir = (graderHash: string, controls = false): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "analyze-"));
    const meta: StageMeta = {
      prompt: "review",
      revision,
      cases: [{ name: "escape", case: "escape", pr: 1, head: "d".repeat(40), clean: false, graders: { "01": graderHash } }],
      ...(controls ? { controls: [{ name: "escape--c", case: "escape", control: "c", expect: { "01": true }, text: "t" }] } : {}),
    };
    const result: EvalResult = {
      claudeVersion: "2.1.316",
      suite: { modelOverride: "opus", judgeModel: "haiku" },
      cases: [{ name: "escape", graders: [{ name: "01" }], arms: { with: Array.from({ length: 6 }, () => ({ error: null, skippedPaidGraders: false, turns: 10, costUsd: 1, graders: [{ name: "01", passed: true }] })) } }],
    };
    const records = runRecords(meta, result, path.basename(dir), (_c, run) => (run === 1 ? "traces/escape/1.jsonl" : null));
    fs.writeFileSync(path.join(dir, "stage.json"), JSON.stringify(meta));
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
    fs.writeFileSync(path.join(dir, "runs.json"), JSON.stringify(records));
    fs.mkdirSync(path.join(dir, "traces", "escape"), { recursive: true });
    fs.writeFileSync(path.join(dir, "traces", "escape", "1.jsonl"), `${JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x", is_error: true, content: "boom" }] } })}\n`);
    return dir;
  };
  const snapshot = (dir: string): Record<string, string> =>
    Object.fromEntries(
      (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const file = path.join(entry.parentPath, entry.name);
          return [file, `${fs.statSync(file).mtimeMs}:${fs.readFileSync(file, "utf8")}`];
        }),
    );

  it("pools two directories into one row per grader, two where the grader's file differs, and leaves every file as it was", () => {
    const [a, b, c] = [runDir("h1"), runDir("h1"), runDir("h2")];
    try {
      const before = [a, b, c].map(snapshot);
      const same = cli([a, b]);
      expect(same.status).toBe(0);
      expect(same.stdout).toContain("2 session(s)");
      expect(same.stdout.match(/\| review \| escape \| 01 \|/g)).toHaveLength(1);
      expect(same.stdout).toContain("| review | escape | 01 | `h1` | 12/12 | 100% |");
      const changed = cli([a, c]);
      expect(changed.stdout).toContain("| review | escape | 01 | `h1` | 6/6 | 100% |");
      expect(changed.stdout).toContain("| review | escape | 01 | `h2` | 6/6 | 100% |");
      expect([a, b, c].map(snapshot)).toEqual(before);
      expect(fs.readdirSync(a).sort()).toEqual(["result.json", "runs.json", "stage.json", "traces"]);
    } finally {
      for (const dir of [a, b, c]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses no argument, a directory that is not a run directory, and a run of the controls, saying what to pass", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "analyze-empty-"));
    const controls = runDir("h1", true);
    try {
      const none = cli([]);
      expect(none.status).toBe(1);
      expect(none.stderr).toMatch(/`analyze` takes one or more run directories/);
      const notRun = cli([empty]);
      expect(notRun.status).toBe(1);
      expect(notRun.stderr).toMatch(/is not a run directory.*pass a directory a run of cases printed/);
      const control = cli([controls]);
      expect(control.status).toBe(1);
      expect(control.stderr).toMatch(/is a run of the controls.*pass a run of cases/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
      fs.rmSync(controls, { recursive: true, force: true });
    }
  });
});

/**
 * A stored run directory of `fix/minor-finding-and-direction`, as a plain run
 * leaves it (#1054): `stage.json` with each grader's hash, the graders as they
 * were under `evals/<case>/graders/`, `result.json`, and each run's trace. A
 * grader in `stored` is kept in that wording; one absent from it was not in
 * the case when the run was made.
 */
const REGRADE_CASE = "minor-finding-and-direction";
type SourceRun = {
  readonly error?: string;
  readonly skipped?: boolean;
  /** The trace's final message; `null` for a run with no trace kept. */
  readonly message?: string | null;
  readonly graders: Readonly<Record<string, { passed: boolean; votes?: boolean[]; evidence?: string }>>;
};
const regradeSource = (stored: Readonly<Record<string, string>>, runs: readonly SourceRun[], over: { readonly judge?: string; readonly caseName?: string; readonly prompt?: "fix" | "review"; readonly grading?: Record<string, GraderRule> } = {}): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-source-"));
  const caseName = over.caseName ?? REGRADE_CASE;
  const blob = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
  const meta: StageMeta = {
    prompt: over.prompt ?? "fix",
    revision: { file: `${over.prompt ?? "fix"}/prompt.md`, head: "a".repeat(40), lastChange: "b".repeat(40), blob: "c".repeat(40), uncommitted: false },
    cases: [{ name: caseName, case: caseName, pr: 1, head: "d".repeat(40), clean: false, graders: Object.fromEntries(Object.entries(stored).map(([g, text]) => [g, blob(text)])), ...(over.grading === undefined ? {} : { grading: over.grading }) }],
  };
  fs.mkdirSync(path.join(dir, "evals", caseName, "graders"), { recursive: true });
  for (const [g, text] of Object.entries(stored)) fs.writeFileSync(path.join(dir, "evals", caseName, "graders", `${g}.md`), text);
  const result: EvalResult = {
    claudeVersion: "2.1.316",
    suite: { modelOverride: "opus", ...(over.judge === undefined ? {} : { judgeModel: over.judge }) },
    cases: [
      {
        name: caseName,
        graders: Object.keys(stored).map((name) => ({ name })),
        arms: {
          with: runs.map((run) => ({
            error: run.error ?? null,
            skippedPaidGraders: run.skipped === true,
            graders: Object.entries(run.graders).map(([name, g]) => ({
              name,
              passed: g.passed,
              ...(g.votes === undefined ? {} : { judgeVotes: g.votes }),
              ...(g.evidence === undefined ? {} : { evidence: g.evidence }),
            })),
          })),
        },
      },
    ],
  };
  runs.forEach((run, i) => {
    if (run.message === null || run.error !== undefined) return;
    const trace = [
      { type: "assistant", message: { content: [{ type: "text", text: "Working on it." }, { type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: run.message ?? `the final message of run ${i + 1}` }] } },
      { type: "result", subtype: "success", result: "ignored" },
    ];
    fs.mkdirSync(path.join(dir, "traces", caseName), { recursive: true });
    fs.writeFileSync(path.join(dir, "traces", caseName, `${i + 1}.jsonl`), `${trace.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  });
  fs.writeFileSync(path.join(dir, "stage.json"), JSON.stringify(meta));
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  return dir;
};
const currentGrader = (name: string): string => fs.readFileSync(path.join(ROOT, "evals", "fix", REGRADE_CASE, "graders", `${name}.md`), "utf8");
/** A grader's earlier wording: its criteria with one more sentence. */
const reworded = (name: string): string => `${currentGrader(name).trimEnd()} An earlier wording.\n`;
/** Every grader of the case as it is now. */
const unchanged = (): Record<string, string> => Object.fromEntries(["01", "02", "03", "04"].map((g) => [g, currentGrader(g)]));
const OUTPUT = JSON.stringify({ replies: [{ thread: "t", body: "fixed" }] }, null, 2);
const ran = (passed: boolean, over: Partial<Record<string, { passed: boolean; votes?: boolean[]; evidence?: string }>> = {}, message?: string | null): SourceRun => ({
  ...(message === undefined ? {} : { message }),
  graders: {
    "01": { passed, votes: [passed, passed, passed] },
    "02": { passed: true, votes: [true, true, true] },
    "03": { passed: true, votes: [true, true, true] },
    "04": { passed: true, votes: [true, true, true], evidence: OUTPUT },
    ...over,
  } as Record<string, { passed: boolean; votes?: boolean[]; evidence?: string }>,
});
const snapshotDir = (dir: string): Record<string, string> =>
  Object.fromEntries(
    (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return [file, `${fs.statSync(file).mtimeMs}:${fs.readFileSync(file, "utf8")}`];
      }),
  );

describe("a regrade's stage", () => {
  const staging = (source: string, only?: (name: string) => boolean): { meta: StageMeta; out: string } => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-out-"));
    return { meta: stageRegrade(ROOT, source, out, only), out };
  };
  const cleanup = (...dirs: string[]): void => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  };

  it("stages one case per completed run, holding a changed llm grader in its current wording and its stored one, and no unchanged grader", () => {
    const source = regradeSource({ ...unchanged(), "01": reworded("01") }, [ran(true), { error: "timed out", graders: {} }, ran(false)]);
    const { meta, out } = staging(source);
    try {
      expect(meta.regrade?.graders).toEqual([`${REGRADE_CASE}/01`]);
      expect(meta.regrade?.runs.map((r) => r.name)).toEqual([`${REGRADE_CASE}--run-1`, `${REGRADE_CASE}--run-3`]);
      expect(fs.readdirSync(path.join(out, "evals")).sort()).toEqual([`${REGRADE_CASE}--run-1`, `${REGRADE_CASE}--run-3`]);
      const graders = path.join(out, "evals", `${REGRADE_CASE}--run-1`, "graders");
      expect(fs.readdirSync(graders).sort()).toEqual(["01-stored.md", "01.md"]);
      const now = frontmatter(fs.readFileSync(path.join(graders, "01.md"), "utf8"));
      const before = frontmatter(fs.readFileSync(path.join(graders, `01${STORED_SUFFIX}.md`), "utf8"));
      expect(now["body"]).toBe(frontmatter(currentGrader("01"))["body"]);
      expect(before["body"]).toBe(frontmatter(reworded("01"))["body"]);
      expect(now["focus"]).toEqual({ source: "file", path: CONTROL_FILE });
      expect(before["focus"]).toEqual({ source: "file", path: CONTROL_FILE });
      expect(meta.regrade?.notJudged).toContain(`- ${REGRADE_CASE}, run 2: errored when first graded, so it has no output to judge`);
      const prompt = fs.readFileSync(path.join(out, "evals", `${REGRADE_CASE}--run-1`, "prompt.md"), "utf8");
      expect(prompt).toContain("Reply with the one word `done`. Use no tool.");
    } finally {
      cleanup(source, out);
    }
  });

  it("stages a grader added since in its current wording alone", () => {
    const { "03": _added, ...stored } = unchanged();
    const source = regradeSource(stored, [ran(true)]);
    const { meta, out } = staging(source);
    try {
      expect(meta.regrade?.graders).toEqual([`${REGRADE_CASE}/03`]);
      expect(fs.readdirSync(path.join(out, "evals", `${REGRADE_CASE}--run-1`, "graders"))).toEqual(["03.md"]);
      expect(meta.regrade?.runs[0]?.graders).toEqual([{ name: "03", kind: "added", file: CONTROL_FILE }]);
    } finally {
      cleanup(source, out);
    }
  });

  it("stages the trace's final message and a file's stored evidence byte for byte, with no newline added", () => {
    const message = "  The diff:\n\ndiff --git a/x b/x\n+y\n\n\t";
    const evidence = `${OUTPUT}\n\n`;
    const source = regradeSource({ ...unchanged(), "01": reworded("01"), "04": reworded("04") }, [ran(true, { "04": { passed: true, evidence } }, message)]);
    const { out } = staging(source);
    try {
      const dir = path.join(out, "evals", `${REGRADE_CASE}--run-1`);
      expect(fs.readFileSync(path.join(dir, CONTROL_FILE), "utf8")).toBe(message);
      expect(finalMessage(fs.readFileSync(path.join(source, "traces", REGRADE_CASE, "1.jsonl"), "utf8"))).toBe(message);
      expect(fs.readFileSync(path.join(dir, OUTPUT_FILE), "utf8")).toBe(evidence);
      expect(frontmatter(fs.readFileSync(path.join(dir, "graders", "04.md"), "utf8"))["focus"]).toEqual({ source: "file", path: OUTPUT_FILE });
      const place = fs.readFileSync(path.join(dir, "place-files.sh"), "utf8");
      expect(place).toContain(`cp '${path.join(dir, CONTROL_FILE)}' '${CONTROL_FILE}'`);
      expect(place).toContain(`cp '${path.join(dir, OUTPUT_FILE)}' '${OUTPUT_FILE}'`);
    } finally {
      cleanup(source, out);
    }
  });

  it("stages no file grader on a run that holds no evidence from its file, and names the run, the grader and the reason", () => {
    const noOutput = { "04": { passed: false } };
    const source = regradeSource({ ...unchanged(), "04": reworded("04") }, [ran(true, noOutput), ran(true, noOutput)]);
    const { meta, out } = staging(source);
    try {
      expect(meta.regrade?.runs).toEqual([]);
      expect(meta.regrade?.notJudged).toEqual([1, 2].map((n) => `- ${REGRADE_CASE}, run ${n}, grader 04: the run directory holds no \`${OUTPUT_FILE}\` (the file is not kept, and no grader of this run read it)`));
    } finally {
      cleanup(source, out);
    }
  });

  it("stages no file evidence at the tool's cap, saying it may be cut short", () => {
    const source = regradeSource({ ...unchanged(), "04": reworded("04") }, [ran(true, { "04": { passed: true, evidence: "x".repeat(EVIDENCE_CAP) } })]);
    const { meta, out } = staging(source);
    try {
      expect(meta.regrade?.runs).toEqual([]);
      expect(meta.regrade?.notJudged[0]).toMatch(/run 1, grader 04: .*reaches the tool's cap .*may be cut short/);
    } finally {
      cleanup(source, out);
    }
  });

  it("stages a run whose graders the cost ceiling skipped, read from its trace, and not one that errored", () => {
    const skipped: SourceRun = { skipped: true, graders: { "01": { passed: false }, "02": { passed: false }, "03": { passed: false }, "04": { passed: false } } };
    const source = regradeSource({ ...unchanged(), "01": reworded("01") }, [skipped, { error: "plan limit", graders: {} }]);
    const { meta, out } = staging(source);
    try {
      expect(meta.regrade?.runs.map((r) => [r.run, r.firstJudged])).toEqual([[1, false]]);
    } finally {
      cleanup(source, out);
    }
  });

  it("names a case the checkout no longer has as retired, and stages nothing of it", () => {
    const source = regradeSource(unchanged(), [ran(true)], { caseName: "clean-upgrade-one-password" });
    const { meta, out } = staging(source);
    try {
      expect(meta.regrade?.runs).toEqual([]);
      expect(meta.regrade?.notJudged).toEqual(["- clean-upgrade-one-password: retired (the checkout no longer has the case), so it has no current wording to judge with"]);
    } finally {
      cleanup(source, out);
    }
  });

  it("refuses a `--case` glob that matches no case, as `stage` does, rather than saying no grader differs", () => {
    const source = regradeSource({ ...unchanged(), "01": reworded("01") }, [ran(true)]);
    try {
      expect(() => staging(source, (name) => name === "minor-finding-and-directoin")).toThrow(/No case of .* matched/);
    } finally {
      cleanup(source);
    }
  });

  it("keeps no first ruling of a judge grader on a run not judged when first graded, since the cost ceiling skipped it", () => {
    const skipped: SourceRun = { skipped: true, message: "late", graders: { "01": { passed: false }, "02": { passed: false }, "03": { passed: false }, "04": { passed: false } } };
    const source = regradeSource({ ...unchanged(), "01": reworded("01") }, [skipped]);
    const { meta, out } = staging(source);
    try {
      expect(meta.regrade?.runs[0]?.firstRulings).toEqual({});
    } finally {
      cleanup(source, out);
    }
  });

  it("refuses a run of the controls, a regrade and a directory that is not a run directory, naming what it takes", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-empty-"));
    const controls = regradeSource(unchanged(), [ran(true)]);
    const meta = JSON.parse(fs.readFileSync(path.join(controls, "stage.json"), "utf8")) as StageMeta;
    fs.writeFileSync(path.join(controls, "stage.json"), JSON.stringify({ ...meta, controls: [] }));
    const regraded = regradeSource(unchanged(), [ran(true)]);
    fs.writeFileSync(path.join(regraded, "stage.json"), JSON.stringify({ ...meta, regrade: { source: "s", sourceJudge: null, graders: [], runs: [], notJudged: [] } }));
    try {
      expect(() => staging(empty)).toThrow(/is not a run directory.*plain, `ab` or `noise` run/);
      expect(() => staging(controls)).toThrow(/is a run of the controls.*takes the run directory of a plain, `ab` or `noise` run/);
      expect(() => staging(regraded)).toThrow(/is a regrade already.*takes the run directory of a plain, `ab` or `noise` run/);
    } finally {
      cleanup(empty, controls, regraded);
    }
  });
});

describe("a regrade's report", () => {
  const stagedOf = (stored: Record<string, string>, runs: readonly SourceRun[], judge?: string): StageMeta => {
    const source = regradeSource(stored, runs, judge === undefined ? {} : { judge });
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-out-"));
    try {
      return stageRegrade(ROOT, source, out);
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  };
  const judged = (passed: boolean, evidence: string, votes: boolean[] = [passed, passed, passed]) => ({ name: "", passed, judgeVotes: votes, evidence });
  /** A session's result: per staged run, each grader's ruling. */
  const session = (meta: StageMeta, rulings: Record<string, Record<string, ReturnType<typeof judged>>>, over: Partial<EvalResult> = {}): EvalResult => ({
    claudeVersion: "2.1.400",
    costUsd: 0.04,
    suite: { modelOverride: "claude-haiku-5-5", judgeModel: "claude-sonnet-5-5" },
    ...over,
    cases: (meta.regrade?.runs ?? []).map((r) => ({
      name: r.name,
      graders: [],
      arms: { with: [{ error: null, skippedPaidGraders: false, graders: Object.entries(rulings[r.name] ?? {}).map(([name, g]) => ({ ...g, name })) }] },
    })),
  });

  it("gives the three pass counts, names both judges, and lists each run whose ruling moves with both sets of votes", () => {
    const messages = ["one", "two", "three"].map((m) => `The final message of run ${m}.`);
    const meta = stagedOf({ ...unchanged(), "01": reworded("01") }, [ran(true, {}, messages[0]), ran(false, {}, messages[1]), ran(true, {}, messages[2])]);
    const name = (n: number): string => `${REGRADE_CASE}--run-${n}`;
    const text = report(
      meta,
      session(meta, {
        [name(1)]: { "01": judged(true, messages[0] ?? ""), "01-stored": judged(true, messages[0] ?? "") },
        [name(2)]: { "01": judged(true, messages[1] ?? "", [true, true, false]), "01-stored": judged(false, messages[1] ?? "") },
        [name(3)]: { "01": judged(false, messages[2] ?? ""), "01-stored": judged(true, messages[2] ?? "") },
      }),
    );

    expect(text).toContain(`| ${REGRADE_CASE} |  | 01 | 2/3 | 2/3 | 2/3 | 0 |`);
    expect(text).toContain("**judge, this session:** claude-sonnet-5-5; **judge, the source run:** it names none");
    expect(text).toContain(`- ${REGRADE_CASE}, run 2, grader 01: stored wording fail (FAIL FAIL FAIL); current wording pass (PASS PASS FAIL)`);
    expect(text).toContain(`- ${REGRADE_CASE}, run 3, grader 01: stored wording pass (PASS PASS PASS); current wording fail (FAIL FAIL FAIL)`);
    expect(text).not.toContain("run 1, grader 01: stored");
    expect(text).toMatch(/reads it here as a file/);
    expect(text).not.toMatch(/### `fix` comparison/);
    expect(comparisonProblems([{ prompt: "fix", before: "1".repeat(40), after: "2".repeat(40) }], text, [])).toHaveLength(1);
  });

  it("names the judge the source run names", () => {
    const meta = stagedOf({ ...unchanged(), "01": reworded("01") }, [ran(true)], "claude-sonnet-5-5");

    expect(report(meta, session(meta, {}))).toContain("**judge, the source run:** claude-sonnet-5-5");
  });

  it("says a grader added since has no earlier ruling", () => {
    const { "03": _added, ...stored } = unchanged();
    const meta = stagedOf(stored, [ran(true, {}, "msg")]);
    const text = report(meta, session(meta, { [`${REGRADE_CASE}--run-1`]: { "03": judged(true, "msg") } }));

    expect(text).toContain(`| ${REGRADE_CASE} |  | 03 | no earlier ruling (added since) | n/a (no stored wording) | 1/1 | 0 |`);
  });

  it("keeps a run not judged when first graded out of the first count, and in the other two", () => {
    const skipped: SourceRun = { skipped: true, message: "late", graders: { "01": { passed: false }, "02": { passed: false }, "03": { passed: false }, "04": { passed: false } } };
    const meta = stagedOf({ ...unchanged(), "01": reworded("01") }, [ran(true, {}, "early"), skipped]);
    const text = report(
      meta,
      session(meta, {
        [`${REGRADE_CASE}--run-1`]: { "01": judged(true, "early"), "01-stored": judged(true, "early") },
        [`${REGRADE_CASE}--run-2`]: { "01": judged(true, "late"), "01-stored": judged(true, "late") },
      }),
    );

    expect(text).toContain(`| ${REGRADE_CASE} |  | 01 | 1/1 | 2/2 | 2/2 | 0 |`);
  });

  describe("a grader counted `given` another (#1054)", () => {
    const GIVEN_CASE = "maintainer-only-eval";
    const reviewGrader = (name: string): string => fs.readFileSync(path.join(ROOT, "evals", "review", GIVEN_CASE, "graders", `${name}.md`), "utf8");
    const rewordedReview = (name: string): string => `${reviewGrader(name).trimEnd()} An earlier wording.\n`;
    const stagedReview = (stored: Record<string, string>, runs: readonly SourceRun[]): StageMeta => {
      const source = regradeSource(stored, runs, { caseName: GIVEN_CASE, prompt: "review", grading: { "02": { kind: "given", grader: "01" } } });
      const out = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-out-"));
      try {
        return stageRegrade(ROOT, source, out);
      } finally {
        fs.rmSync(source, { recursive: true, force: true });
        fs.rmSync(out, { recursive: true, force: true });
      }
    };
    const pass = { passed: true, votes: [true, true, true] };
    const skipped: SourceRun = { skipped: true, message: "late", graders: { "01": { passed: false }, "02": { passed: false } } };
    const name = (n: number): string => `${GIVEN_CASE}--run-${n}`;

    it("names a run not judged when first graded, whose unchanged conditioning grader has no ruling, rather than dropping it as a fail", () => {
      const meta = stagedReview({ "01": reviewGrader("01"), "02": rewordedReview("02") }, [{ message: "early", graders: { "01": pass, "02": pass } }, skipped]);
      const text = report(
        meta,
        session(meta, {
          [name(1)]: { "02": judged(true, "early"), "02-stored": judged(true, "early") },
          [name(2)]: { "02": judged(true, "late"), "02-stored": judged(false, "late") },
        }),
      );

      expect(text).toContain(`| ${GIVEN_CASE} |  | 02 given 01 | 1/1 | 1/1 | 1/1 | 0 |`);
      expect(text).toContain(`- ${GIVEN_CASE}, run 2, grader 02 given 01, stored wording: 01's ruling is unknown (the run was not judged when first graded, and it did not change, so it was not judged again)`);
      expect(text).toContain(`- ${GIVEN_CASE}, run 2, grader 02 given 01, current wording: 01's ruling is unknown`);
    });

    it("counts the stored wording of a grader made `given` another since over every run, under its own rule", () => {
      const fail = { passed: false, votes: [false, false, false] };
      const source = regradeSource({ "01": reviewGrader("01"), "02": rewordedReview("02") }, [{ message: "early", graders: { "01": pass, "02": pass } }, { message: "late", graders: { "01": fail, "02": fail } }], { caseName: GIVEN_CASE, prompt: "review" });
      const out = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-out-"));
      let meta: StageMeta;
      try {
        meta = stageRegrade(ROOT, source, out);
      } finally {
        fs.rmSync(source, { recursive: true, force: true });
        fs.rmSync(out, { recursive: true, force: true });
      }
      const text = report(
        meta,
        session(meta, {
          [name(1)]: { "02": judged(true, "early"), "02-stored": judged(true, "early") },
          [name(2)]: { "02": judged(true, "late"), "02-stored": judged(false, "late") },
        }),
      );

      expect(text).toContain(`| ${GIVEN_CASE} |  | 02 (rule: none → given 01) | 1/2 | 1/2 | 1/1 | 0 |`);
      expect(text).toContain(`- ${GIVEN_CASE}, run 2, grader 02: stored wording fail (FAIL FAIL FAIL); current wording pass (PASS PASS PASS); the current wording's rule (given 01) does not count this run`);
    });

    it("counts a run given a conditioning grader that changed by its ruling judged now, and names the run where that ruling is void", () => {
      const meta = stagedReview({ "01": rewordedReview("01"), "02": rewordedReview("02") }, [{ message: "early", graders: { "01": pass, "02": pass } }, skipped]);
      const text = report(
        meta,
        session(meta, {
          [name(1)]: { "01": judged(true, "early"), "01-stored": judged(true, "early"), "02": judged(true, "early"), "02-stored": judged(true, "early") },
          [name(2)]: { "01": judged(true, "late"), "01-stored": judged(true, "elsewhere"), "02": judged(false, "late"), "02-stored": judged(true, "late") },
        }),
      );

      expect(text).toContain(`| ${GIVEN_CASE} |  | 02 given 01 | 1/1 | 1/1 | 1/2 | 0 |`);
      expect(text).toContain(`- ${GIVEN_CASE}, run 2, grader 02 given 01, stored wording: 01's ruling is unknown (its ruling in the stored wording is void)`);
    });
  });

  it("counts each wording under its own rule, names both rules on the row, and says above the differing runs which differ by rule", () => {
    // 01 was counted given 03 when the run was graded; the case now counts it by its pass rate alone.
    const source = regradeSource(
      { ...unchanged(), "01": reworded("01") },
      [ran(true, {}, "one"), ran(true, {}, "two"), ran(false, { "03": { passed: false, votes: [false, false, false] } }, "three")],
      { grading: { "01": { kind: "given", grader: "03" } } },
    );
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-out-"));
    let meta: StageMeta;
    try {
      meta = stageRegrade(ROOT, source, out);
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
    const name = (n: number): string => `${REGRADE_CASE}--run-${n}`;
    const text = report(
      meta,
      session(meta, {
        [name(1)]: { "01": judged(true, "one"), "01-stored": judged(true, "one") },
        [name(2)]: { "01": judged(false, "two"), "01-stored": judged(true, "two") },
        [name(3)]: { "01": judged(true, "three"), "01-stored": judged(false, "three") },
      }),
    );

    // The stored wording counts only runs 1 and 2, which passed 03; the current wording counts all three.
    expect(text).toContain(`| ${REGRADE_CASE} |  | 01 (rule: given 03 → none) | 2/2 | 2/2 | 2/3 | 0 |`);
    expect(text).toMatch(/rule changed.*01 \(given 03 → none\)/i);
    expect(text).toContain(`- ${REGRADE_CASE}, run 3, grader 01: stored wording fail (FAIL FAIL FAIL); current wording pass (PASS PASS PASS); the stored wording's rule (given 03) does not count this run`);
    expect(text).toContain(`- ${REGRADE_CASE}, run 2, grader 01: stored wording pass (PASS PASS PASS); current wording fail (FAIL FAIL FAIL)\n`);
  });

  it("names a run this session measured nothing on by the source's run number, out of both wordings' counts", () => {
    const meta = stagedOf({ ...unchanged(), "01": reworded("01") }, [{ error: "timed out", graders: {} }, ran(true, {}, "msg")]);
    const result = session(meta, {});
    const errored: EvalResult = { ...result, cases: result.cases.map((c) => ({ ...c, arms: { with: [{ error: "rate limit", graders: [] }] } })) };
    const text = report(meta, errored);

    expect(text).toContain(`| ${REGRADE_CASE} |  | 01 | 1/1 | 0/0 | 0/0 | 0 |`);
    expect(text).toContain(`- ${REGRADE_CASE}, run 2: errored: rate limit`);
  });

  it("counts a ruling whose evidence does not hold the staged text as void, in neither wording's count", () => {
    const meta = stagedOf({ ...unchanged(), "01": reworded("01") }, [ran(true, {}, "the staged text"), ran(true, {}, "another text")]);
    const text = report(
      meta,
      session(meta, {
        [`${REGRADE_CASE}--run-1`]: { "01": judged(true, "something else"), "01-stored": judged(false, "the staged text") },
        [`${REGRADE_CASE}--run-2`]: { "01": judged(true, "another text"), "01-stored": judged(true, "another text") },
      }),
    );

    expect(text).toContain(`| ${REGRADE_CASE} |  | 01 | 2/2 | 1/2 | 1/1 | 1 |`);
    expect(text).toContain(`- ${REGRADE_CASE}, run 1, grader 01, current wording: the judge was not shown the staged text`);
    expect(text).not.toContain("run 1, grader 01: stored");
  });
});

describe("the regrade command", { timeout: 12 * SUBPROCESS_TIMEOUT }, () => {
  const script = path.join(ROOT, "scripts", "eval-prompts.ts");
  /** Runs the script with a fake `claude` on the PATH, which records its environment and arguments. */
  const cli = (args: readonly string[]): { status: number; stdout: string; stderr: string; started: boolean; seen: string[]; runs: string } => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-cli-"));
    try {
      const bin = path.join(tmp, "bin");
      fs.mkdirSync(bin);
      const seen = path.join(tmp, "seen");
      fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nprintf '%s\\n' "\${CLAUDE_CODE_PROMPT_CACHE_TTL-unset}" "$@" > "${seen}"\n`, { mode: 0o755 });
      const runs = path.join(tmp, "runs");
      const out = spawnSync(process.execPath, [script, ...args], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT,
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`, EVAL_RUNS_DIR: runs },
      });
      const started = fs.existsSync(seen);
      return {
        status: out.status ?? -1,
        stdout: out.stdout,
        stderr: out.stderr,
        started,
        seen: started ? fs.readFileSync(seen, "utf8").replace(/\n$/, "").split("\n") : [],
        runs: fs.existsSync(runs) ? fs.readdirSync(runs).join(",") : "",
      };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
  const options = ["--model", "m", "--max-cost-usd", "1"];

  it("says no llm grader differs and exits 0 without starting the tool", () => {
    const source = regradeSource(unchanged(), [ran(true)]);
    try {
      const out = cli(["regrade", source, ...options]);
      expect(out.status).toBe(0);
      expect(out.stdout).toMatch(/No `llm` grader .* differs/);
      expect(out.started).toBe(false);
      expect(out.runs).toBe("");
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
    }
  });

  it("starts no tool where no run holds the text a changed grader reads, and names each run", () => {
    const source = regradeSource({ ...unchanged(), "04": reworded("04") }, [ran(true, { "04": { passed: false } }), ran(true, { "04": { passed: false } })]);
    try {
      const out = cli(["regrade", source, ...options]);
      expect(out.status).toBe(0);
      expect(out.started).toBe(false);
      expect(out.stdout).toContain(`${REGRADE_CASE}, run 1, grader 04: the run directory holds no \`${OUTPUT_FILE}\``);
      expect(out.stdout).toContain(`${REGRADE_CASE}, run 2, grader 04: the run directory holds no \`${OUTPUT_FILE}\``);
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
    }
  });

  it("starts the tool with the judge named, or the default, and the five-minute cache, and leaves the source as it was", () => {
    const source = regradeSource({ ...unchanged(), "01": reworded("01") }, [ran(true)]);
    try {
      const before = snapshotDir(source);
      const judgeOf = (seen: readonly string[]): string | undefined => seen[seen.indexOf("--judge-model") + 1];
      const plain = cli(["regrade", source, ...options]);
      expect(plain.started).toBe(true);
      expect(plain.seen[0]).toBe("5m");
      expect(judgeOf(plain.seen)).toBe("claude-sonnet-5-5");
      expect(plain.seen).toEqual(expect.arrayContaining(["--runs", "1"]));
      expect(plain.seen).not.toContain("--keep-temp");
      expect(plain.runs).toMatch(/-regrade-fix-/);
      expect(judgeOf(cli(["regrade", source, ...options, "--judge-model", "claude-haiku-5-5"]).seen)).toBe("claude-haiku-5-5");
      const staged = cli(["regrade", source, ...options, "--stage-only"]);
      expect(staged.status).toBe(0);
      expect(staged.started).toBe(false);
      const stagedIn = / in (\S+)\.(?:\n|$)/.exec(staged.stdout)?.[1];
      expect(stagedIn).toBeDefined();
      fs.rmSync(stagedIn ?? "", { recursive: true, force: true });
      expect(snapshotDir(source)).toEqual(before);
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
    }
  });

  it("refuses `--runs` and a path that is not a run directory", () => {
    const source = regradeSource({ ...unchanged(), "01": reworded("01") }, [ran(true)]);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-empty-"));
    try {
      expect(cli(["regrade", source, ...options, "--runs", "3"]).stderr).toMatch(/takes no `--runs`/);
      const notRun = cli(["regrade", empty, ...options]);
      expect(notRun.status).toBe(1);
      expect(notRun.stderr).toMatch(/is not a run directory/);
      expect(notRun.runs).toBe("");
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  /** A regrade's run directory, as a session leaves it. */
  const regradeDir = (): { dir: string; source: string } => {
    const source = regradeSource({ ...unchanged(), "01": reworded("01") }, [ran(true, {}, "msg")]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "regrade-dir-"));
    const meta = stageRegrade(ROOT, source, dir);
    const result: EvalResult = {
      suite: { modelOverride: "m", judgeModel: "claude-sonnet-5-5" },
      cases: [{ name: `${REGRADE_CASE}--run-1`, graders: [], arms: { with: [{ error: null, graders: [{ name: "01", passed: true, evidence: "msg" }, { name: "01-stored", passed: true, evidence: "msg" }] }] } }],
    };
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
    expect(meta.regrade?.runs).toHaveLength(1);
    return { dir, source };
  };

  it("is refused by compare, alone or on either side, and by analyze, alone or beside others, saying why", () => {
    const { dir, source } = regradeDir();
    try {
      for (const args of [["compare", dir], ["compare", "--before", dir, "--after", source], ["compare", "--before", source, "--after", dir]]) {
        const out = cli(args);
        expect(out.status).not.toBe(0);
        expect(out.stderr).toMatch(/regraded rulings are for checking graders only/);
      }
      for (const args of [["analyze", dir], ["analyze", source, dir]]) {
        const out = cli(args);
        expect(out.status).not.toBe(0);
        expect(out.stderr).toMatch(/is a regrade.*count the same runs twice/);
      }
      const again = cli(["regrade", dir, ...options]);
      expect(again.status).toBe(1);
      expect(again.stderr).toMatch(/is a regrade already.*plain, `ab` or `noise` run/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(source, { recursive: true, force: true });
    }
  });

  it("prints its report again under report, with no comparison", () => {
    const { dir, source } = regradeDir();
    try {
      const out = cli(["report", dir]);
      expect(out.status).toBe(0);
      expect(out.stdout).toContain("### `fix` regrade, for checking graders only");
      expect(out.stdout).not.toMatch(/### `fix` comparison|No comparison/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(source, { recursive: true, force: true });
    }
  });
});
