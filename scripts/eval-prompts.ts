import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

/**
 * Golden-PR evals for the `review` and `fix` prompts (#617), and the review's
 * skeptic pass's (#863, `review/skeptic.md`): past pull requests
 * with known outcomes, replayed against the prompt file as it stands, graded by
 * `claude plugin eval`, and reported as a catch rate per case.
 *
 * `claude plugin eval` reads a case's prompt from a `prompt.md` it takes as
 * written, and a runner's prompt is a template the runner renders with its
 * inputs. So a case under `evals/` holds the inputs and no prompt, and this
 * stages a copy of the suite where each case's `prompt.md` is `review/prompt.md`,
 * `fix/prompt.md` or `review/skeptic.md` rendered with them, then runs the tool on that copy. An
 * edit to the prompt file is the next run's prompt, with nothing to regenerate.
 *
 * Run by hand, never by the verify command or CI: each run is a full agent
 * session on the caller's credential, and its output is not deterministic.
 * `evals/README.md` says how and why. `tests/evals.test.ts` holds the layout
 * this reads, with no model and no network.
 *
 * **Run from source and never emitted**, as `sync-version.ts` is:
 * `tsconfig.build.json` excludes it, and nothing built imports it.
 */

/**
 * The prompts with cases, each the name of its cases' folder under `evals/`:
 * a runner's own prompt, and the review's skeptic pass's (#863).
 */
export const PROMPTS = ["review", "fix", "skeptic"] as const;
export type PromptName = (typeof PROMPTS)[number];

/**
 * Each prompt's file, from the repository's root: a runner's `prompt.md`, and
 * the skeptic pass's beside the review's, since it is the review runner's
 * second call and no runner of its own.
 */
export const promptFile = (prompt: PromptName): string => (prompt === "skeptic" ? "review/skeptic.md" : `${prompt}/prompt.md`);

/**
 * A prompt's extraction rules (#1008): the runner's second call, which turns
 * the run into its structured output, has its own prompt. A replay makes no
 * second call, so the replay note carries the rules, rendered per arm from the
 * same ref as the arm's prompt, and asks the run to write that output to
 * `OUTPUT_FILE`. Only fix's: the review's extraction is out of this replay.
 */
export const EXTRACTION_FILES: Partial<Record<PromptName, string>> = { fix: "fix/extraction.md" };

/** The note's placeholder for a prompt's extraction rules, which the stage sets per arm. */
export const EXTRACTION_INPUT = "EXTRACTION_RULES";

/**
 * Where a fix replay writes the loop's structured output, at the checkout's
 * root, in the shape `fixOutputSchema` parses. A grader that judges only
 * outcomes reads this file, not the final message (#1008). The scaffold puts
 * it in the checkout's `.git/info/exclude`, so the change the run prints never
 * shows it.
 */
export const OUTPUT_FILE = "fix-output.json";

/** A placeholder as sandcastle substitutes it into a runner's prompt file. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * A sandcastle shell block, which the runner executes while rendering and this
 * does not. Neither prompt has one; one added is refused rather than replayed
 * as literal text.
 */
const SHELL_BLOCK = /!`[^`]+`/;

const FULL_SHA = /^[0-9a-f]{40}$/;

/** The tools `claude plugin eval` grants only when the operator names them too. */
const GATED_TOOLS = new Set(["Bash", "Write", "Edit", "WebFetch"]);

/** What every case of one prompt shares: `evals/<prompt>/suite.yaml`. */
export interface Suite {
  readonly execution: { readonly max_turns: number; readonly timeout_seconds: number; readonly allowed_tools: readonly string[] };
  readonly inputs: Readonly<Record<string, string>>;
  /** Appended after the rendered prompt, rendered with the same inputs. */
  readonly note: string;
}

/**
 * How a report counts a grader beyond its pass rate, from `grading` in the
 * case's `replay.yaml` (`evals/README.md`, *What a grader is counted as*).
 *
 * - `verdict`: it passes on any blocking finding, not on the case's own
 *   (*the review does not recommend approval*). Reported, and refused as a
 *   declared primary or guard: a rise in it says nothing about the finding.
 * - `given`: it is only ever true where another grader is (*the finding is one
 *   to fix before merge* needs the finding), so it is counted over the runs
 *   that passed that one: P(this | that), not a second copy of that.
 */
export type GraderRule = { readonly kind: "verdict" } | { readonly kind: "given"; readonly grader: string };

/** A grader's name as a report gives it: its file name without `.md`. */
const graderName = (file: string): string => file.slice(0, -".md".length);

/**
 * A control (#718): real text, a review or merge-check comment or a fix that
 * shipped, with what each grader named must rule on it. A grader that fails a
 * text it should pass is broken; one that passes a text it should fail is too
 * loose. `controls <prompt>` has the judge grade the text itself, which costs
 * the judge and a one-word reply.
 */
export interface Control {
  readonly name: string;
  /** Where the text came from, so it can be read again there. */
  readonly source: string;
  /** Per grader, whether the judge must pass it on this text. */
  readonly expect: Readonly<Record<string, boolean>>;
  readonly text: string;
}

/**
 * A fix round a case replays as written for it (#699): a patch in the case's
 * folder, applied on the case's `head`, which is then the head the last review
 * read, and committed as the head under review. The review is a verification
 * pass of that round.
 */
export interface FixRound {
  /** The patch's path in the case's folder. */
  readonly patch: string;
  readonly message: string;
}

/** One case, as its folder holds it. */
export interface Case {
  readonly name: string;
  readonly dir: string;
  readonly pr: number;
  readonly repository: string;
  readonly baseRef: string;
  readonly base: string;
  /** The head checked out, or with `fixRound`, the head the last review read, on which the round is applied. */
  readonly head: string;
  readonly fixRound?: FixRound;
  /** The case's file holding the brief or finding it is graded against. */
  readonly brief: string;
  /** A review case whose every grader holds a false finding, or a fix case whose every grader holds a false change (#719). */
  readonly clean: boolean;
  /** Its own inputs: `replay.yaml`'s, then one per file under `inputs/`, named for the placeholder. */
  readonly inputs: Readonly<Record<string, string>>;
  readonly graders: readonly string[];
  /** By grader name, the graders `replay.yaml` counts other than by pass rate. */
  readonly grading: Readonly<Record<string, GraderRule>>;
  readonly controls: readonly Control[];
}

const readYaml = (file: string): Record<string, unknown> => {
  const value: unknown = parse(fs.readFileSync(file, "utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${file} is not a YAML mapping.`);
  }
  return value as Record<string, unknown>;
};

const strings = (value: unknown, where: string): Record<string, string> => {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${where} is not a mapping.`);
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (typeof v !== "string") throw new Error(`${where}.${key} is not a string: quote it.`);
      return [key, v];
    }),
  );
};

const field = <T>(data: Record<string, unknown>, key: string, test: (v: unknown) => v is T, where: string): T => {
  const value = data[key];
  if (!test(value)) throw new Error(`${where} has no valid \`${key}\`.`);
  return value;
};
const isString = (v: unknown): v is string => typeof v === "string" && v !== "";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** The folder of one prompt's cases. */
export const suiteDir = (root: string, prompt: PromptName): string => path.join(root, "evals", prompt);

export const readSuite = (root: string, prompt: PromptName): Suite => {
  const file = path.join(suiteDir(root, prompt), "suite.yaml");
  const data = readYaml(file);
  const execution = data["execution"] as Record<string, unknown> | undefined;
  if (execution === undefined) throw new Error(`${file} has no \`execution\`.`);
  const tools = execution["allowed_tools"];
  if (!Array.isArray(tools) || !tools.every(isString)) throw new Error(`${file} has no valid \`execution.allowed_tools\`.`);
  return {
    execution: {
      max_turns: field(execution, "max_turns", isNumber, file),
      timeout_seconds: field(execution, "timeout_seconds", isNumber, file),
      allowed_tools: tools,
    },
    inputs: strings(data["inputs"], `${file} inputs`),
    note: field(data, "note", isString, file),
  };
};

/** Every case folder of one prompt: a folder beside `suite.yaml` holding a `case.yaml`. */
export const caseDirs = (root: string, prompt: PromptName): readonly string[] =>
  fs
    .readdirSync(suiteDir(root, prompt), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(suiteDir(root, prompt), entry.name))
    .sort();

export const readCase = (dir: string): Case => {
  const file = path.join(dir, "replay.yaml");
  const data = readYaml(file);
  const sha = (key: string): string => {
    const value = data[key];
    if (typeof value !== "string" || !FULL_SHA.test(value)) throw new Error(`${file}: \`${key}\` must be a full 40-hex commit SHA.`);
    return value;
  };
  const inputsDir = path.join(dir, "inputs");
  const fromFiles = fs.existsSync(inputsDir)
    ? Object.fromEntries(
        fs
          .readdirSync(inputsDir)
          .filter((name) => name.endsWith(".md"))
          .map((name) => [name.slice(0, -".md".length), fs.readFileSync(path.join(inputsDir, name), "utf8").trimEnd()]),
      )
    : {};
  const brief = field(data, "brief", isString, file);
  if (!fs.existsSync(path.join(dir, brief))) throw new Error(`${file}: its brief, \`${brief}\`, is not in the case.`);
  const fixRound = readFixRound(data["fix_round"], dir, file);
  const gradersDir = path.join(dir, "graders");
  const graders = fs.existsSync(gradersDir) ? fs.readdirSync(gradersDir).filter((name) => name.endsWith(".md")).sort() : [];
  const names = graders.map(graderName);
  return {
    name: path.basename(dir),
    dir,
    pr: field(data, "pr", isNumber, file),
    repository: field(data, "repository", isString, file),
    baseRef: field(data, "base_ref", isString, file),
    base: sha("base"),
    head: sha("head"),
    ...(fixRound === undefined ? {} : { fixRound }),
    brief,
    clean: data["clean"] === true,
    inputs: { ...strings(data["inputs"], `${file} inputs`), ...fromFiles },
    graders,
    grading: readGrading(data["grading"], names, file),
    controls: readControls(path.join(dir, "controls"), names),
  };
};

/** `replay.yaml`'s `fix_round`: `{ patch: <file in the case>, message: <the commit's message> }`. */
const readFixRound = (value: unknown, dir: string, file: string): FixRound | undefined => {
  if (value === undefined) return undefined;
  const data = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const patch = field(data, "patch", isString, `${file} fix_round`);
  if (!fs.existsSync(path.join(dir, patch))) throw new Error(`${file}: its fix round's patch, \`${patch}\`, is not in the case.`);
  return { patch, message: field(data, "message", isString, `${file} fix_round`) };
};

/** The files a patch changes, by their path after it, sorted: what its `diff --git` lines name. */
export const patchFiles = (patch: string): readonly string[] =>
  [...new Set([...patch.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)].map((match) => match[1] ?? ""))].sort();

/**
 * The placeholders a fix-round case's `DIFF_SCOPE` holds for what the stage
 * reads off git: the whole pull request's `git diff --stat`, and the round's
 * own diff. The rest of its text is what `renderDiffScope` returns for a
 * scoped diff, which `tests/evals.test.ts` holds it to.
 */
export const SCOPE_PLACEHOLDERS = { stat: "{{PR_STAT}}", since: "{{SINCE_DIFF}}" } as const;

/** `replay.yaml`'s `grading`: `<grader>: verdict`, or `<grader>: { given: <grader> }`. */
const readGrading = (value: unknown, graders: readonly string[], file: string): Record<string, GraderRule> => {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${file}: \`grading\` is not a mapping.`);
  const rules: Record<string, GraderRule> = {};
  for (const [name, rule] of Object.entries(value)) {
    if (!graders.includes(name)) throw new Error(`${file}: \`grading\` names grader ${name}, which the case does not have.`);
    if (rule === "verdict") {
      rules[name] = { kind: "verdict" };
      continue;
    }
    const given = typeof rule === "object" && rule !== null && !Array.isArray(rule) ? (rule as Record<string, unknown>)["given"] : undefined;
    if (typeof given !== "string" || !graders.includes(given) || given === name) {
      throw new Error(`${file}: \`grading.${name}\` is neither \`verdict\` nor \`{ given: <another grader of the case> }\`.`);
    }
    rules[name] = { kind: "given", grader: given };
  }
  for (const [name, rule] of Object.entries(rules)) {
    if (rule.kind === "given" && rules[rule.grader] !== undefined) {
      throw new Error(`${file}: \`grading.${name}\` is given ${rule.grader}, which is not counted by its pass rate itself.`);
    }
  }
  return rules;
};

/**
 * A case's controls: each `controls/<name>.md`, YAML frontmatter with its
 * `source` and its `expect` (`<grader>: pass` or `fail`), then the text.
 */
const readControls = (dir: string, graders: readonly string[]): Control[] => {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(fs.readFileSync(file, "utf8"));
      if (match === null) throw new Error(`${file} does not open with YAML frontmatter.`);
      const head = parse(match[1] ?? "") as Record<string, unknown> | null;
      const source = head?.["source"];
      const expect = head?.["expect"];
      if (typeof source !== "string" || source.trim() === "") throw new Error(`${file} names no \`source\`.`);
      if (typeof expect !== "object" || expect === null || Array.isArray(expect)) throw new Error(`${file} has no \`expect\` mapping.`);
      const expected = Object.fromEntries(
        Object.entries(expect).map(([grader, verdict]) => {
          if (!graders.includes(grader)) throw new Error(`${file}: \`expect\` names grader ${grader}, which the case does not have.`);
          if (verdict !== "pass" && verdict !== "fail") throw new Error(`${file}: \`expect.${grader}\` is neither \`pass\` nor \`fail\`.`);
          return [grader, verdict === "pass"];
        }),
      );
      const text = (match[2] ?? "").trim();
      if (text === "") throw new Error(`${file} holds no text.`);
      return { name: name.slice(0, -".md".length), source: source.trim(), expect: expected, text };
    });
};

/** Each placeholder a template names, once. */
export const placeholders = (template: string): readonly string[] => [
  ...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "")),
];

/** One `# ` section of a prompt file: its heading and the bytes it holds, heading included. */
export interface Section {
  readonly heading: string;
  readonly bytes: number;
}

/** A prompt file's sections, in order; what comes before the first heading is in none. */
export const sections = (template: string): Section[] => {
  const found: { heading: string; start: number }[] = [];
  for (const match of template.matchAll(/^# (.+)$/gm)) found.push({ heading: (match[1] ?? "").trim(), start: match.index });
  return found.map((s, i) => ({ heading: s.heading, bytes: Buffer.byteLength(template.slice(s.start, found[i + 1]?.start ?? template.length)) }));
};

/**
 * `evals/<prompt>/sections.yaml`: every section of the prompt, as one every
 * case reaches (`always`) or one written for a state of one input (`gated`,
 * by heading, naming the input). A case reaches a gated section only where it
 * sets that input to something other than the "nothing here" value
 * `suite.yaml` fixes it to, which `tests/evals.test.ts` holds equal to what
 * the runner's own renderer returns for that state.
 */
export interface SectionMap {
  readonly always: readonly string[];
  readonly gated: Readonly<Record<string, string>>;
}

export const readSections = (root: string, prompt: PromptName): SectionMap => {
  const file = path.join(suiteDir(root, prompt), "sections.yaml");
  const data = readYaml(file);
  const always = data["always"];
  if (!Array.isArray(always) || !always.every(isString)) throw new Error(`${file} has no valid \`always\` list.`);
  return { always, gated: strings(data["gated"], `${file} gated`) };
};

/** What one case reaches of a prompt: the sections, the gated ones it does not, and the share of the prompt's bytes. */
export interface Reach {
  readonly reached: readonly string[];
  readonly unreached: readonly { readonly section: string; readonly input: string }[];
  /** Of the bytes in the prompt's sections, the share in the sections reached. */
  readonly share: number;
}

export const reach = (template: string, map: SectionMap, suite: Suite, inputs: Readonly<Record<string, string>>): Reach => {
  const all = sections(template);
  const unreached = all.flatMap((s) => {
    const input = map.gated[s.heading];
    return input !== undefined && inputs[input] === suite.inputs[input] ? [{ section: s.heading, input }] : [];
  });
  const missed = new Set(unreached.map((u) => u.section));
  const total = all.reduce((n, s) => n + s.bytes, 0);
  const reachedBytes = all.filter((s) => !missed.has(s.heading)).reduce((n, s) => n + s.bytes, 0);
  return { reached: all.filter((s) => !missed.has(s.heading)).map((s) => s.heading), unreached, share: total === 0 ? 0 : reachedBytes / total };
};

/**
 * The inputs a case's prompt is rendered with, but the diff: the suite's, then
 * the case's, then what the replay itself decides.
 */
export const caseInputs = (suite: Suite, c: Case): Record<string, string> => ({
  ...suite.inputs,
  ...c.inputs,
  HEAD: c.head,
  BASE: c.base,
  BASE_REF: c.baseRef,
});

/** A template with every placeholder replaced, as sandcastle does; a missing input is refused. */
export const render = (template: string, inputs: Readonly<Record<string, string>>, what: string): string => {
  if (SHELL_BLOCK.test(template)) {
    throw new Error(`${what} has a shell block, which the runner executes and a replay cannot: replay it by hand.`);
  }
  const missing = placeholders(template).filter((key) => inputs[key] === undefined);
  if (missing.length > 0) throw new Error(`${what} needs ${missing.map((key) => `{{${key}}}`).join(", ")}, which nothing in the case or its suite.yaml sets.`);
  return template.replace(PLACEHOLDER, (_match, key: string) => inputs[key] ?? "");
};

const git = (root: string, args: readonly string[], env?: NodeJS.ProcessEnv): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...(env === undefined ? {} : { env }) });

/** When a fix round's commit is made, so the same patch on the same head is the same commit at every stage. */
const FIX_ROUND_DATE = "2026-11-01T00:00:00Z";

/**
 * A case's fix round as a commit on its `head`, in the local clone: the patch
 * applied to a scratch index, and the tree committed with a fixed identity and
 * date, so the commit is the same at every stage. Its objects are written to
 * the clone and no ref is, as `ensureCommits` leaves them; `evals/checkout.sh`
 * fetches it by SHA like any pinned head, with the reviewed head its parent.
 */
const fixRoundHead = (root: string, c: Case, round: FixRound): string => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "eval-fix-round-"));
  try {
    const env = {
      ...process.env,
      GIT_INDEX_FILE: path.join(scratch, "index"),
      GIT_AUTHOR_NAME: "eval",
      GIT_AUTHOR_EMAIL: "eval@example.invalid",
      GIT_AUTHOR_DATE: FIX_ROUND_DATE,
      GIT_COMMITTER_NAME: "eval",
      GIT_COMMITTER_EMAIL: "eval@example.invalid",
      GIT_COMMITTER_DATE: FIX_ROUND_DATE,
    };
    git(root, ["read-tree", c.head], env);
    git(root, ["apply", "--cached", path.resolve(c.dir, round.patch)], env);
    const tree = git(root, ["write-tree"], env).trim();
    return git(root, ["commit-tree", tree, "-p", c.head, "-m", round.message], env).trim();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * The head a case is staged at, and the diff its prompt carries: the pinned
 * head and the whole pull request's diff, or for a fix round, the round's
 * commit and the inputs a verification pass is given (`readPromptDiff` and
 * `renderDiffScope` in `review/review-diff.ts`): `PR_DIFF` the pull request's
 * whole diff of each file the round touches, and `DIFF_SCOPE` the case's text
 * with the whole pull request's stat and the round's own diff put in. A round
 * whose scoped form would be no smaller than the whole diff is refused: the
 * runner would carry the whole, and the case would not be the pass it says.
 */
const stagedDiff = (root: string, c: Case): { readonly head: string; readonly inputs: Record<string, string> } => {
  if (c.fixRound === undefined) return { head: c.head, inputs: { PR_DIFF: git(root, ["diff", `${c.base}...${c.head}`]) } };
  const head = fixRoundHead(root, c, c.fixRound);
  const range = `${c.base}...${head}`;
  const whole = git(root, ["-c", "core.quotePath=false", "diff", range]);
  const changed = new Set(git(root, ["diff", "--name-only", "-z", range]).split("\0"));
  const touched = git(root, ["diff", "--name-only", "-z", c.head, head]).split("\0").filter((file) => file !== "");
  const files = touched.filter((file) => changed.has(file)).sort();
  const named = patchFiles(fs.readFileSync(path.join(c.dir, c.fixRound.patch), "utf8"));
  if (files.join("\n") !== named.join("\n")) {
    throw new Error(`${c.name}: its fix round touches ${touched.join(", ")}, of which the pull request changes ${files.join(", ") || "none"}; its DIFF_SCOPE is written for ${named.join(", ")}, the files its patch names.`);
  }
  const stat = git(root, ["-c", "core.quotePath=false", "diff", range, "--stat=1000"]).trimEnd();
  const since = git(root, ["-c", "core.quotePath=false", "diff", c.head, head]).trimEnd();
  const diff = git(root, ["--literal-pathspecs", "-c", "core.quotePath=false", "diff", range, "--", ...files]);
  if (stat.length + since.length + diff.length >= whole.length) {
    throw new Error(`${c.name}: its fix round's scoped diff is no smaller than the whole diff, so the runner would carry the whole one: touch less in the round.`);
  }
  const scope = c.inputs["DIFF_SCOPE"];
  if (scope === undefined || !scope.includes(SCOPE_PLACEHOLDERS.stat) || !scope.includes(SCOPE_PLACEHOLDERS.since)) {
    throw new Error(`${c.name}: a fix-round case's inputs/DIFF_SCOPE.md holds ${SCOPE_PLACEHOLDERS.stat} and ${SCOPE_PLACEHOLDERS.since}, for the stage to fill in.`);
  }
  return {
    head,
    inputs: {
      HEAD: head,
      PR_DIFF: diff,
      DIFF_SCOPE: scope.replace(SCOPE_PLACEHOLDERS.stat, () => stat).replace(SCOPE_PLACEHOLDERS.since, () => since),
    },
  };
};

const hasCommit = (root: string, sha: string): boolean => {
  try {
    git(root, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};

/**
 * Both pinned commits in the local clone, fetched by SHA from the case's
 * repository where they are not. Neither is reachable from `main` once its pull
 * request is squashed, so a fresh clone has neither. No ref is written.
 */
const ensureCommits = (root: string, c: Case): void => {
  const absent = [c.base, c.head].filter((sha) => !hasCommit(root, sha));
  if (absent.length === 0) return;
  console.log(`${c.name}: fetching ${absent.map((sha) => sha.slice(0, 7)).join(" and ")} from ${c.repository}.`);
  git(root, ["fetch", "--quiet", "--no-tags", c.repository, ...absent]);
};

/** Which revision of the prompt a run used, for the report. */
export interface PromptRevision {
  readonly file: string;
  /** The checkout's commit when the run was staged. */
  readonly head: string;
  /** The last commit that changed the prompt file. */
  readonly lastChange: string;
  /**
   * The file's blob as it ran, which names it exactly even when uncommitted;
   * `ABSENT_BLOB` for an off arm, which ran no revision of the file.
   */
  readonly blob: string;
  readonly uncommitted: boolean;
  /** For a prompt with extraction rules (`EXTRACTION_FILES`), their file's blob as it ran. */
  readonly extraction?: string;
}

const promptRevision = (root: string, prompt: PromptName): PromptRevision => {
  const file = promptFile(prompt);
  const rules = EXTRACTION_FILES[prompt];
  return {
    file,
    head: git(root, ["rev-parse", "HEAD"]).trim(),
    lastChange: git(root, ["log", "-1", "--format=%H", "--", file]).trim(),
    blob: git(root, ["hash-object", file]).trim(),
    uncommitted: git(root, ["status", "--porcelain", "--", file, ...(rules === undefined ? [] : [rules])]).trim() !== "",
    ...(rules === undefined ? {} : { extraction: git(root, ["hash-object", rules]).trim() }),
  };
};

/**
 * A prompt's extraction rules at a commit, for `ab`'s before arm: never read
 * from a case's checkout, which is the case's old head. Refused where the ref
 * lacks them, since the arm would have no rules of its own to replay.
 */
const extractionAt = (root: string, prompt: PromptName, commit: string): { readonly text: string; readonly blob: string } | undefined => {
  const rules = EXTRACTION_FILES[prompt];
  if (rules === undefined) return undefined;
  if (git(root, ["ls-tree", "--name-only", commit, "--", rules]).trim() === "") {
    throw new Error(`${rules}, ${promptFile(prompt)}'s extraction rules, is absent at ${commit.slice(0, 12)}: the before arm has no rules to replay.`);
  }
  return { text: git(root, ["show", `${commit}:${rules}`]), blob: git(root, ["rev-parse", `${commit}:${rules}`]).trim() };
};

/**
 * The revision at a git ref, for the `before` arm of `ab`: what `git show`
 * hands the stage, so it is never uncommitted.
 */
const revisionAt = (root: string, prompt: PromptName, ref: string): PromptRevision => {
  const file = promptFile(prompt);
  const head = git(root, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  return {
    file,
    head,
    lastChange: git(root, ["log", "-1", "--format=%H", head, "--", file]).trim(),
    blob: git(root, ["rev-parse", `${head}:${file}`]).trim(),
    uncommitted: false,
  };
};

/**
 * The blob a comparison names for a prompt the ref does not have (#863): `ab`'s
 * before arm is then the prompt's off arm, and `compare` prints this word, and
 * `check-comparison` wants it, in the place of the before blob.
 */
export const ABSENT_BLOB = "absent";

/**
 * What a prompt's before arm runs where the prompt file is absent at the ref:
 * the loop as it behaves with no such prompt. Only the skeptic's has one, since
 * it is the one prompt a setting turns off: with no skeptic pass every
 * candidate is posted, which is a skeptic that keeps every one. So a newly
 * added skeptic prompt is measured against the pass being off, on the same
 * cases and graders, and its keep cases pass on that arm while its drop cases
 * fail.
 */
export const OFF_ARMS: Partial<Record<PromptName, string>> = {
  skeptic: [
    "# TASK",
    "",
    "The skeptic pass is off for this repository, so every candidate finding below is posted as the review raised it. Check nothing: rule `keep` on every candidate.",
    "",
    "# CANDIDATES",
    "",
    "{{CANDIDATES}}",
    "",
  ].join("\n"),
};

/**
 * `ab`'s two arms: the prompt at `ref` before, the working tree's after. Where
 * the file is absent at `ref`, the before arm is the prompt's off arm
 * (`OFF_ARMS`), its blob `ABSENT_BLOB`, its inputs the working tree's since the
 * ref has no cases for it; a prompt with no off arm cannot be compared there.
 */
export const abArms = (root: string, prompt: PromptName, ref: string): Arm[] => {
  const file = promptFile(prompt);
  const after: Arm = { name: "after", template: fs.readFileSync(path.join(root, file), "utf8"), revision: promptRevision(root, prompt) };
  const head = git(root, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  if (git(root, ["ls-tree", "--name-only", head, "--", file]).trim() === "") {
    const off = OFF_ARMS[prompt];
    if (off === undefined) throw new Error(`${file} is absent at ${ref}, and only a prompt a setting turns off (${Object.keys(OFF_ARMS).join(", ")}) has an arm to stand for it there.`);
    return [{ name: "before", template: off, revision: { file, head, lastChange: "", blob: ABSENT_BLOB, uncommitted: false } }, after];
  }
  const before = revisionAt(root, prompt, head);
  const rules = extractionAt(root, prompt, head);
  return [
    {
      name: "before",
      template: git(root, ["show", `${before.head}:${before.file}`]),
      revision: { ...before, ...(rules === undefined ? {} : { extraction: rules.blob }) },
      ref: before.head,
      ...(rules === undefined ? {} : { extraction: rules.text }),
    },
    after,
  ];
};

/** A file's git blob hash, as `git hash-object` gives it, with no git. */
const blobHash = (file: string): string => {
  const body = fs.readFileSync(file);
  return createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
};

/** One case as staged: its name in the staged suite, and what it was staged from. */
export interface StagedCase {
  readonly name: string;
  readonly pr: number;
  readonly head: string;
  readonly clean: boolean;
  /** The case under `evals/` it was staged from, where the staged name adds its arm. */
  readonly case?: string;
  /** The arm it belongs to in a two-arm run (`ab`, `noise`). */
  readonly arm?: string;
  /** Each grader's blob hash, by the grader's name: two runs compare only under the same graders. */
  readonly graders?: Readonly<Record<string, string>>;
  /** The case's graders counted other than by pass rate (`Case.grading`). */
  readonly grading?: Readonly<Record<string, GraderRule>>;
  /**
   * The hash of the replay note as rendered for it, extraction rules included
   * (#1008): `compare` pools only runs replayed under one note.
   */
  readonly note?: string;
}

/** What a staged run records beside the tool's result, for its report. */
export interface StageMeta {
  readonly prompt: PromptName;
  /** The working tree's prompt revision; in a one-arm run, the one that ran. */
  readonly revision: PromptRevision;
  /** In a two-arm run, each arm's revision, by its name. */
  readonly arms?: Readonly<Record<string, PromptRevision>>;
  readonly cases: readonly StagedCase[];
  /** In a run of the controls, each control as staged: a case of the tool's, by its staged name. */
  readonly controls?: readonly StagedControl[];
  /** In a regrade (#1054), what was judged again, and from which run directory. */
  readonly regrade?: RegradeMeta;
}

/**
 * A regrade's record (#1054): the run directory it judged again, the judge
 * that run names, the graders that differ, each run staged, and what was not
 * judged and why. For checking graders only: `compare` and `analyze` refuse it.
 */
export interface RegradeMeta {
  /** The run directory regraded, as named. */
  readonly source: string;
  /** The judge the source run's result names; `null` where it names none (a run before #1009). */
  readonly sourceJudge: string | null;
  /** Each `llm` grader that differs from the one the run was graded with, or was added since, as `<case>/<grader>`. */
  readonly graders: readonly string[];
  readonly runs: readonly RegradeRun[];
  /** One line per run, grader or case not judged, with the reason. */
  readonly notJudged: readonly string[];
}

/** One run of the source, staged as a case of its own, `<staged case>--run-<n>`. */
export interface RegradeRun {
  readonly name: string;
  readonly case: string;
  /** `""` in a one-arm run. */
  readonly arm: string;
  /** 1-based, as the source numbers it. */
  readonly run: number;
  /** Whether the run was judged when first graded: one whose judge was skipped at the cost ceiling was not (#1051). */
  readonly firstJudged: boolean;
  /**
   * Each grader's ruling when first graded, for a `given` grader's count; on a
   * run not judged then, only the graders that need no judge, since the
   * others' rulings are the cost ceiling's skips, not rulings.
   */
  readonly firstRulings: Readonly<Record<string, boolean>>;
  readonly graders: readonly RegradedGrader[];
  /** Each text staged, by the file in the sandbox it is placed at. */
  readonly texts: Readonly<Record<string, string>>;
}

/** One grader of a regraded run. */
export interface RegradedGrader {
  readonly name: string;
  /** `changed`: judged in its current wording and its stored one; `added`: in its current wording alone. */
  readonly kind: "changed" | "added";
  /** The file in the sandbox its text is placed at. */
  readonly file: string;
  /** Its ruling when first graded, with the judge's votes; absent for a grader added since. */
  readonly first?: { readonly passed: boolean; readonly votes: readonly boolean[] };
  /** How it is counted now (`Case.grading`), and how the source run counted it. */
  readonly rule?: GraderRule;
  readonly firstRule?: GraderRule;
}

/** One control staged as a case of its own, `<case>--<control>`. */
export interface StagedControl {
  readonly name: string;
  readonly case: string;
  readonly control: string;
  readonly expect: Readonly<Record<string, boolean>>;
  /** The text its graders must have read, which a run's `evidence` is checked against. */
  readonly text: string;
}

/** One prompt staged under a name; a run with more than one stages every case once per arm. */
export interface Arm {
  readonly name: string;
  readonly template: string;
  readonly revision: PromptRevision;
  /**
   * The commit the arm's inputs are read at, where they are not the working
   * tree's: `ab`'s before arm, whose prompt is the ref's and was written for
   * the inputs the ref holds (`inputsAt`).
   */
  readonly ref?: string;
  /**
   * The prompt's extraction rules as this arm runs them, where it has any
   * (`EXTRACTION_FILES`): read at the same ref as `template`, so a change to
   * the rules is measured by an `ab` as a change to the prompt is. Where
   * unset, the working tree's.
   */
  readonly extraction?: string;
}

/**
 * A suite's and a case's inputs as a commit holds them: `suite.yaml`'s
 * `inputs`, and the case's `replay.yaml` `inputs` and `inputs/*.md`. An input
 * reshaped alongside its prompt (a rule moved from the prompt into the text the
 * runner renders, #749) is the ref's shape there, so an arm rendering the ref's
 * prompt renders it over the inputs it was written for. Where the commit has
 * no `suite.yaml`, or no `replay.yaml` for the case (a case added since), that
 * part is the working tree's. The pins and graders are always the working
 * tree's: they say what is replayed and judged, the same for both arms.
 */
export const inputsAt = (root: string, prompt: PromptName, ref: string, suite: Suite, c: Case): { suite: Suite; case: Case } => {
  const rel = (file: string): string => path.relative(root, file).split(path.sep).join("/");
  const suiteFile = rel(path.join(suiteDir(root, prompt), "suite.yaml"));
  const caseDir = rel(c.dir);
  const present = new Set(
    git(root, ["ls-tree", "-r", "--name-only", ref, "--", suiteFile, caseDir])
      .split("\n")
      .filter((line) => line !== ""),
  );
  const show = (file: string): string => git(root, ["show", `${ref}:${file}`]);
  const yamlInputs = (file: string): Record<string, string> => {
    const data: unknown = parse(show(file));
    const inputs = typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>)["inputs"] : undefined;
    return strings(inputs, `${file} inputs at ${ref}`);
  };
  const atRefSuite = present.has(suiteFile) ? { ...suite, inputs: yamlInputs(suiteFile) } : suite;
  const replay = `${caseDir}/replay.yaml`;
  if (!present.has(replay)) return { suite: atRefSuite, case: c };
  const inputsDir = `${caseDir}/inputs/`;
  const fromFiles = Object.fromEntries(
    [...present]
      .filter((file) => file.startsWith(inputsDir) && file.endsWith(".md") && !file.slice(inputsDir.length).includes("/"))
      .map((file) => [file.slice(inputsDir.length, -".md".length), show(file).trimEnd()]),
  );
  return { suite: atRefSuite, case: { ...c, inputs: { ...yamlInputs(replay), ...fromFiles } } };
};

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The suite as `claude plugin eval` reads it, under `stage/evals/`: per case
 * its `case.yaml` and graders as they are, a `prompt.md` rendered from the
 * prompt file, and a `place-files.sh` that runs `evals/checkout.sh` on its pins.
 *
 * With `arms`, every case is staged once per arm as `<case>.<arm>`, each
 * rendered from its arm's prompt, so both arms run in one session of the tool.
 * Without, the one arm is the working tree's prompt, under the case's own name.
 */
export const stage = (
  root: string,
  prompt: PromptName,
  out: string,
  only?: (name: string) => boolean,
  arms?: readonly Arm[],
): StageMeta => {
  const suite = readSuite(root, prompt);
  const revision = promptRevision(root, prompt);
  const armList = arms ?? [{ name: "", template: fs.readFileSync(path.join(root, promptFile(prompt)), "utf8"), revision }];
  const cases = caseDirs(root, prompt)
    .map(readCase)
    .filter((c) => only === undefined || only(c.name));
  if (cases.length === 0) throw new Error(`No ${prompt} case matched.`);
  const frontmatter = stringify({ tags: [prompt], ...suite.execution }).trimEnd();
  const map = readSections(root, prompt);
  const rulesFile = EXTRACTION_FILES[prompt];
  // Each arm's own rules, rendered here and never read from the checkout,
  // which is the case's old head.
  const rulesOf = (arm: Arm): Record<string, string> =>
    rulesFile === undefined ? {} : { [EXTRACTION_INPUT]: (arm.extraction ?? fs.readFileSync(path.join(root, rulesFile), "utf8")).trimEnd() };
  // The run writes its output beside the change, and the scaffold keeps it
  // out of the untracked files the note has it print.
  const excluded = rulesFile === undefined ? [] : [OUTPUT_FILE];
  const staged: StagedCase[] = [];
  for (const c of cases) {
    ensureCommits(root, c);
    const { head, inputs: diffInputs } = stagedDiff(root, c);
    const inputs = { ...caseInputs(suite, c), ...diffInputs };
    const graders = Object.fromEntries(c.graders.map((file) => [graderName(file), blobHash(path.join(c.dir, "graders", file))]));
    const reached = reach(armList.at(-1)?.template ?? "", map, suite, inputs);
    console.log(
      `${c.name}: reaches ${reached.reached.length} of ${reached.reached.length + reached.unreached.length} sections, ${Math.round(100 * reached.share)}% of the prompt${
        reached.unreached.length === 0 ? "" : `; not ${reached.unreached.map((u) => `${u.section} (${u.input})`).join(", ")}`
      }.`,
    );
    for (const arm of armList) {
      const what = arm.name === "" ? promptFile(prompt) : `${promptFile(prompt)} (${arm.name})`;
      const own = arm.ref === undefined ? { suite, case: c } : inputsAt(root, prompt, arm.ref, suite, c);
      const armInputs = arm.ref === undefined ? inputs : { ...caseInputs(own.suite, own.case), ...diffInputs };
      // An off arm stands for no prompt, so it reads almost no input by design.
      const unused =
        arm.revision.blob === ABSENT_BLOB
          ? []
          : Object.keys(own.case.inputs).filter((key) => !placeholders(arm.template).includes(key) && !placeholders(suite.note).includes(key));
      for (const key of unused) console.log(`::warning::${c.name}: input ${key} is not in ${what} any more.`);
      const body = render(arm.template, armInputs, what);
      const note = render(suite.note, { ...armInputs, ...rulesOf(arm) }, `evals/${prompt}/suite.yaml's note`);
      const name = arm.name === "" ? c.name : `${c.name}.${arm.name}`;
      const dir = path.join(out, "evals", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "prompt.md"), `---\n${frontmatter}\n---\n\n${body.trimEnd()}\n\n${note.trimEnd()}\n`);
      if (arm.name === "") {
        fs.copyFileSync(path.join(c.dir, "case.yaml"), path.join(dir, "case.yaml"));
      } else {
        // The tool reports a case by the name its case.yaml gives.
        fs.writeFileSync(path.join(dir, "case.yaml"), stringify({ ...readYaml(path.join(c.dir, "case.yaml")), name }));
      }
      fs.cpSync(path.join(c.dir, "graders"), path.join(dir, "graders"), { recursive: true });
      const checkout = path.join(root, "evals", "checkout.sh");
      const args = [root, c.base, head, String(c.inputs["BRANCH"] ?? `eval/${c.name}`), c.baseRef, ...excluded].map(quote).join(" ");
      fs.writeFileSync(path.join(dir, "place-files.sh"), `#!/usr/bin/env bash\nexec bash ${quote(checkout)} ${args}\n`, { mode: 0o755 });
      staged.push({
        name,
        pr: c.pr,
        head,
        clean: c.clean,
        case: c.name,
        ...(arm.name === "" ? {} : { arm: arm.name }),
        graders,
        ...(Object.keys(c.grading).length === 0 ? {} : { grading: c.grading }),
        note: createHash("sha256").update(note).digest("hex"),
      });
    }
  }
  const meta: StageMeta = {
    prompt,
    revision,
    ...(arms === undefined ? {} : { arms: Object.fromEntries(arms.map((arm) => [arm.name, arm.revision])) }),
    cases: staged,
  };
  fs.writeFileSync(path.join(out, "stage.json"), `${JSON.stringify(meta, null, 2)}\n`);
  return meta;
};

/** A grader file's frontmatter. */
const graderHead = (file: string): Record<string, unknown> => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(fs.readFileSync(file, "utf8"));
  return (parse(match?.[1] ?? "") ?? {}) as Record<string, unknown>;
};

/** A grader file's `type`: `llm` for a judge's, `regex` for a deterministic one. */
const graderType = (file: string): unknown => graderHead(file)["type"];

/**
 * The file a grader reads in its run's sandbox, `{ source: file, path }` as
 * its `focus` (or a regex's `target`) names it, such as `OUTPUT_FILE`;
 * `undefined` for one that reads the run's final message or trace.
 */
export const graderFile = (file: string): string | undefined => {
  const head = graderHead(file);
  const focus = head["type"] === "regex" ? head["target"] : head["focus"];
  if (typeof focus !== "object" || focus === null) return undefined;
  const target = (focus as Record<string, unknown>)["path"];
  return typeof target === "string" ? target : undefined;
};

/** Where a staged control's text is put in its run's sandbox, which its graders read. */
export const CONTROL_FILE = "control.md";

/**
 * Where a control's text is staged (#1008): the file every grader it names
 * reads, or `CONTROL_FILE` where they read the final message. An output
 * control stands for `OUTPUT_FILE`, and is staged there. A control whose
 * graders read different files would be judged on a text one of them never
 * reads, so it is refused.
 */
export const controlFile = (c: Case, control: Control): string => {
  const files = [...new Set(Object.keys(control.expect).map((grader) => graderFile(path.join(c.dir, "graders", `${grader}.md`)) ?? CONTROL_FILE))];
  if (files.length !== 1) {
    throw new Error(`${c.name}/controls/${control.name}.md names graders that read different files (${files.join(", ")}): split it, one control per file its graders read.`);
  }
  return files[0] ?? CONTROL_FILE;
};

/**
 * A grader as a control stages it: its criteria as they are, with its
 * `focus` moved from the run's final message to the control's text in the
 * sandbox. Only the judge's ruling is under test, so it reads the text
 * itself and nothing a model wrote (#718). A grader that reads a file keeps
 * its focus, and the control is staged at that file (`controlFile`).
 */
export const controlGrader = (grader: string): string => {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(grader);
  if (match === null) throw new Error("A grader does not open with YAML frontmatter.");
  const head = (parse(match[1] ?? "") ?? {}) as Record<string, unknown>;
  if (typeof head["focus"] === "object" && head["focus"] !== null) return grader;
  return `---\n${stringify({ ...head, focus: { source: "file", path: CONTROL_FILE } }).trimEnd()}\n---\n${match[2] ?? ""}`;
};

/**
 * The controls as `claude plugin eval` reads them (#718): one staged case per
 * control, whose scaffold puts the control's text in the run's sandbox as
 * `control.md`, or for an output control at the file its graders read
 * (`controlFile`), graded from that file by the case's graders the control
 * names, criteria as they are. The model is asked for one word and its message is
 * read by nothing: what a judge rules on is the text, not an echo of it. The
 * run costs the judge and a one-word reply.
 */
export const stageControls = (root: string, prompt: PromptName, out: string, only?: (name: string) => boolean): StageMeta => {
  const cases = caseDirs(root, prompt)
    .map(readCase)
    .filter((c) => only === undefined || only(c.name));
  const frontmatter = stringify({ tags: [prompt, "control"], max_turns: 1, timeout_seconds: 300, allowed_tools: [] }).trimEnd();
  const staged: StagedCase[] = [];
  const controls: StagedControl[] = [];
  let deterministic = 0;
  for (const c of cases) {
    const hashes = Object.fromEntries(c.graders.map((file) => [graderName(file), blobHash(path.join(c.dir, "graders", file))]));
    for (const control of c.controls) {
      // A judge rules only on an `llm` grader. A `regex` one is deterministic
      // and free, and `tests/evals.test.ts` holds it on its controls.
      const graders = Object.keys(control.expect).filter((grader) => graderType(path.join(c.dir, "graders", `${grader}.md`)) === "llm");
      if (graders.length === 0) {
        deterministic++;
        continue;
      }
      const name = `${c.name}--${control.name}`;
      const file = controlFile(c, control);
      const dir = path.join(out, "evals", name);
      fs.mkdirSync(path.join(dir, "graders"), { recursive: true });
      fs.writeFileSync(path.join(dir, "prompt.md"), `---\n${frontmatter}\n---\n\nReply with the one word \`done\`. Use no tool.\n`);
      fs.writeFileSync(path.join(dir, file), `${control.text}\n`);
      fs.writeFileSync(
        path.join(dir, "place-files.sh"),
        `#!/usr/bin/env bash\nexec cp ${quote(path.join(dir, file))} ${quote(file)}\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(dir, "case.yaml"),
        stringify({
          schema_version: "1.1",
          name,
          context: { scaffold_script: "place-files.sh" },
          expected_outcome: `The graders rule on ${file}, ${control.name} of ${c.name}, as its expect says.\n`,
        }),
      );
      for (const grader of graders) {
        fs.writeFileSync(path.join(dir, "graders", `${grader}.md`), controlGrader(fs.readFileSync(path.join(c.dir, "graders", `${grader}.md`), "utf8")));
      }
      staged.push({ name, pr: c.pr, head: c.head, clean: false, case: c.name, graders: Object.fromEntries(graders.map((g) => [g, hashes[g] ?? ""])) });
      controls.push({ name, case: c.name, control: control.name, expect: Object.fromEntries(graders.map((g) => [g, control.expect[g] === true])), text: control.text });
    }
  }
  if (controls.length === 0 && deterministic > 0) {
    throw new Error(
      `Every ${prompt} grader the matched controls name is deterministic (a \`regex\`), and the layout test (\`tests/evals.test.ts\`) holds each on its controls at every verify: there is nothing for a judge to rule on.`,
    );
  }
  if (controls.length === 0) throw new Error(`No ${prompt} case matched has a control.`);
  const meta: StageMeta = { prompt, revision: promptRevision(root, prompt), cases: staged, controls };
  fs.writeFileSync(path.join(out, "stage.json"), `${JSON.stringify(meta, null, 2)}\n`);
  return meta;
};

/**
 * How much of a text the tool shows its judge whole (Claude Code 2.1.316): a
 * longer one keeps its first 80,000 and last 20,000 characters, the middle
 * elided. So `evidence` this long may be cut short, and a text this long
 * would be judged cut short.
 */
export const EVIDENCE_CAP = 100_000;

/** The name a regrade gives a grader's stored wording, beside its current one under its own name. */
export const STORED_SUFFIX = "-stored";

/**
 * A run's final message, from its trace, as the tool reads it for a grader of
 * the final message (Claude Code 2.1.316): the text blocks of the last
 * assistant entry that has any, joined by newlines. `undefined` where there is
 * none, or a line of the trace does not parse: an unread trace is never an
 * empty message.
 */
export const finalMessage = (trace: string): string | undefined => {
  let last: string | undefined;
  for (const line of trace.split("\n")) {
    if (line.trim() === "") continue;
    let entry: { type?: unknown; message?: { content?: unknown } };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      return undefined;
    }
    const content = entry?.type === "assistant" ? entry.message?.content : undefined;
    if (!Array.isArray(content)) continue;
    const texts = content.flatMap((block: unknown) => {
      const b = (typeof block === "object" && block !== null ? block : {}) as { type?: unknown; text?: unknown };
      return b.type === "text" ? [String(b.text ?? "")] : [];
    });
    if (texts.length > 0) last = texts.join("\n");
  }
  return last;
};

/** A grader file's `focus`: `last_message` where it names none. */
const graderFocus = (file: string): unknown => graderHead(file)["focus"] ?? "last_message";

/**
 * A grader as a regrade stages it: its criteria as they are, its `focus` the
 * file the regrade places its text at, whatever it read when first graded, so
 * both wordings read the same text.
 */
export const regradeGrader = (grader: string, file: string): string => {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(grader);
  if (match === null) throw new Error("A grader does not open with YAML frontmatter.");
  const head = (parse(match[1] ?? "") ?? {}) as Record<string, unknown>;
  return `---\n${stringify({ ...head, focus: { source: "file", path: file } }).trimEnd()}\n---\n${match[2] ?? ""}`;
};

/** Whether a directory holds a run's `stage.json` beside its `result.json`. */
const isRunDir = (dir: string): boolean => fs.existsSync(path.join(dir, "stage.json")) && fs.existsSync(path.join(dir, "result.json"));

/**
 * Stages a stored run again for its judge (#1054): each completed run of a
 * plain, `ab` or `noise` run directory as a case of its own, holding each
 * `llm` grader whose file differs from the one the run was graded with, in its
 * current wording and in the wording the run directory holds
 * (`<grader>-stored`), and each added since in its current wording alone. Its
 * scaffold places the text each read when first graded in the sandbox, byte
 * for byte: the final message from the run's trace, or a file's `evidence`
 * from a grader of that run that read the same file. Where the run directory
 * does not hold that text whole, the run and grader are not staged, and the
 * record says why. As for a control, the model is asked for one word, which
 * nothing reads. The source directory is only read.
 */
export const stageRegrade = (root: string, source: string, out: string, only?: (name: string) => boolean): StageMeta => {
  if (!isRunDir(source)) {
    throw new Error(`${source} is not a run directory (it has no stage.json beside a result.json): pass the run directory a plain, \`ab\` or \`noise\` run printed.`);
  }
  const sourceMeta = JSON.parse(fs.readFileSync(path.join(source, "stage.json"), "utf8")) as StageMeta;
  const sourceResult = JSON.parse(fs.readFileSync(path.join(source, "result.json"), "utf8")) as EvalResult;
  if (sourceMeta.controls !== undefined) {
    throw new Error(`${source} is a run of the controls, which \`controls\` judges again by itself: \`regrade\` takes the run directory of a plain, \`ab\` or \`noise\` run.`);
  }
  if (sourceMeta.regrade !== undefined) {
    throw new Error(`${source} is a regrade already: \`regrade\` takes the run directory of a plain, \`ab\` or \`noise\` run, such as the one it came from, ${sourceMeta.regrade.source}.`);
  }
  const prompt = sourceMeta.prompt;
  const frontmatter = stringify({ tags: [prompt, "regrade"], max_turns: 1, timeout_seconds: 300, allowed_tools: [] }).trimEnd();
  const notJudged: string[] = [];
  const changed = new Set<string>();
  const runs: RegradeRun[] = [];
  const staged: StagedCase[] = [];
  let matched = false;
  for (const sc of sourceMeta.cases) {
    const caseName = sc.case ?? sc.name;
    if (only !== undefined && !only(caseName)) continue;
    matched = true;
    const arm = sc.arm ?? "";
    const where = `${caseName}${arm === "" ? "" : `, arm ${arm}`}`;
    const caseDir = path.join(suiteDir(root, prompt), caseName);
    if (!fs.existsSync(path.join(caseDir, "replay.yaml"))) {
      notJudged.push(`- ${where}: retired (the checkout no longer has the case), so it has no current wording to judge with`);
      continue;
    }
    const c = readCase(caseDir);
    const storedDir = path.join(source, "evals", sc.name, "graders");
    const storedFile = (name: string): string => path.join(storedDir, `${name}.md`);
    const current = c.graders.map(graderName);
    for (const name of [...new Set([...Object.keys(sc.graders ?? {}), ...(fs.existsSync(storedDir) ? fs.readdirSync(storedDir).filter((f) => f.endsWith(".md")).map(graderName) : [])])].sort()) {
      if (!current.includes(name)) notJudged.push(`- ${where}, grader ${name}: retired (the case no longer has it), so it has no current wording to judge with`);
    }
    // The graders to judge again: an `llm` grader whose file differs from the one the run was graded with, or that was added since.
    const regraded: { name: string; kind: "changed" | "added"; focus: unknown; stored?: string }[] = [];
    for (const name of current) {
      const file = path.join(c.dir, "graders", `${name}.md`);
      const kept = fs.existsSync(storedFile(name));
      const storedHash = sc.graders?.[name] ?? (kept ? blobHash(storedFile(name)) : undefined);
      if (storedHash === blobHash(file)) continue;
      const kind = storedHash === undefined ? "added" : "changed";
      if (graderType(file) !== "llm") {
        notJudged.push(`- ${where}, grader ${name}: ${kind === "added" ? "added since" : "changed"}, but a \`${String(graderType(file))}\` grader needs no judge, so it is not judged`);
        continue;
      }
      changed.add(`${caseName}/${name}`);
      if (kind === "changed" && !kept) {
        notJudged.push(`- ${where}, grader ${name}: its stored wording is not in the run directory, so it is judged in its current wording alone`);
      }
      regraded.push({ name, kind, focus: graderFocus(file), ...(kind === "changed" && kept ? { stored: fs.readFileSync(storedFile(name), "utf8") } : {}) });
    }
    if (regraded.length === 0) continue;
    // Whether a grader needs a judge, by its wording when first graded, or else its current one; unknown counts as judged.
    const isJudged = (name: string): boolean => {
      const file = [storedFile(name), path.join(c.dir, "graders", `${name}.md`)].find((f) => fs.existsSync(f));
      return file === undefined || graderType(file) === "llm";
    };
    const results = sourceResult.cases.find((r) => r.name === sc.name)?.arms.with ?? [];
    results.forEach((run, i) => {
      const n = i + 1;
      const at = `${where}, run ${n}`;
      if (erroredRun(run)) {
        notJudged.push(`- ${at}: errored when first graded, so it has no output to judge`);
        return;
      }
      const texts: Record<string, string> = {};
      const graders: RegradedGrader[] = [];
      const tracePath = path.join(source, "traces", sc.name, `${n}.jsonl`);
      const message = fs.existsSync(tracePath) ? finalMessage(fs.readFileSync(tracePath, "utf8")) : undefined;
      for (const g of regraded) {
        const skip = (why: string): void => {
          notJudged.push(`- ${at}, grader ${g.name}: ${why}`);
        };
        let file: string;
        let text: string;
        if (g.focus === "last_message") {
          if (!fs.existsSync(tracePath)) {
            skip("no trace was kept, so its final message is not in the run directory");
            continue;
          }
          if (message === undefined || message === "") {
            skip(`its trace (\`traces/${sc.name}/${n}.jsonl\`) holds no final message that can be read`);
            continue;
          }
          if (message.length >= EVIDENCE_CAP) {
            skip(`its final message reaches the tool's cap (${EVIDENCE_CAP.toLocaleString("en-US")} characters), so the judge would be shown it cut short`);
            continue;
          }
          file = CONTROL_FILE;
          text = message;
        } else if (typeof g.focus === "object" && g.focus !== null && typeof (g.focus as Record<string, unknown>)["path"] === "string") {
          const wanted = (g.focus as Record<string, string>)["path"] as string;
          const read = run.graders.find((r) => typeof r.evidence === "string" && fs.existsSync(storedFile(r.name)) && graderFile(storedFile(r.name)) === wanted);
          if (read?.evidence === undefined) {
            skip(`the run directory holds no \`${wanted}\` (the file is not kept, and no grader of this run read it)`);
            continue;
          }
          if (read.evidence.length >= EVIDENCE_CAP) {
            skip(`the \`evidence\` it holds from \`${wanted}\` reaches the tool's cap (${EVIDENCE_CAP.toLocaleString("en-US")} characters), so it may be cut short`);
            continue;
          }
          file = wanted;
          text = read.evidence;
        } else {
          skip(`it reads \`${JSON.stringify(g.focus)}\`, which a regrade cannot place in the sandbox`);
          continue;
        }
        texts[file] = text;
        const first = run.graders.find((r) => r.name === g.name);
        const rule = c.grading[g.name];
        const firstRule = sc.grading?.[g.name];
        graders.push({
          name: g.name,
          kind: g.kind,
          file,
          ...(g.kind === "changed" && first !== undefined ? { first: { passed: first.passed, votes: first.judgeVotes ?? [] } } : {}),
          ...(rule === undefined ? {} : { rule }),
          ...(firstRule === undefined ? {} : { firstRule }),
        });
      }
      if (graders.length === 0) return;
      const firstJudged = unmeasured(run) === undefined;
      const name = `${sc.name}--run-${n}`;
      const dir = path.join(out, "evals", name);
      fs.mkdirSync(path.join(dir, "graders"), { recursive: true });
      fs.writeFileSync(path.join(dir, "prompt.md"), `---\n${frontmatter}\n---\n\nReply with the one word \`done\`. Use no tool.\n`);
      const places: string[] = [];
      for (const [file, text] of Object.entries(texts)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        // Byte for byte: no newline added.
        fs.writeFileSync(path.join(dir, file), text);
        places.push(`mkdir -p ${quote(path.dirname(file))} && cp ${quote(path.join(dir, file))} ${quote(file)}`);
      }
      fs.writeFileSync(path.join(dir, "place-files.sh"), `#!/usr/bin/env bash\nset -euo pipefail\n${places.join("\n")}\n`, { mode: 0o755 });
      fs.writeFileSync(
        path.join(dir, "case.yaml"),
        stringify({
          schema_version: "1.1",
          name,
          context: { scaffold_script: "place-files.sh" },
          expected_outcome: `The graders rule again on what run ${n} of ${sc.name} produced.\n`,
        }),
      );
      for (const g of graders) {
        fs.writeFileSync(path.join(dir, "graders", `${g.name}.md`), regradeGrader(fs.readFileSync(path.join(c.dir, "graders", `${g.name}.md`), "utf8"), g.file));
        const stored = regraded.find((r) => r.name === g.name)?.stored;
        if (stored !== undefined) fs.writeFileSync(path.join(dir, "graders", `${g.name}${STORED_SUFFIX}.md`), regradeGrader(stored, g.file));
      }
      staged.push({ name, pr: sc.pr, head: sc.head, clean: sc.clean, case: caseName, ...(arm === "" ? {} : { arm }) });
      runs.push({
        name,
        case: caseName,
        arm,
        run: n,
        firstJudged,
        firstRulings: Object.fromEntries(run.graders.filter((r) => firstJudged || !isJudged(r.name)).map((r) => [r.name, r.passed])),
        graders,
        texts,
      });
    });
  }
  // As `stage` does: a glob matching nothing is a mistake, not a run whose graders are all unchanged.
  if (!matched) throw new Error(`No case of ${source} matched.`);
  const meta: StageMeta = {
    prompt,
    revision: sourceMeta.revision,
    cases: staged,
    regrade: { source, sourceJudge: sourceResult.suite?.judgeModel ?? null, graders: [...changed].sort(), runs, notJudged },
  };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "stage.json"), `${JSON.stringify(meta, null, 2)}\n`);
  return meta;
};

/** The fields of `claude plugin eval --json`'s result this reads. */
export interface EvalResult {
  readonly claudeVersion?: string;
  readonly costUsd?: number;
  readonly partial?: boolean;
  readonly suite?: { readonly modelOverride?: string; readonly judgeModel?: string };
  readonly cases: readonly {
    readonly name: string;
    readonly graders: readonly { readonly name: string; readonly graderMarkdown?: string }[];
    readonly arms: {
      readonly with?: readonly {
        /** `null` on a run that finished: the tool writes the field on every run. */
        readonly error: string | null;
        /**
         * `true` on a run that finished after `--max-cost-usd` was spent: the
         * tool skipped its judge graders and failed each, with the explanation
         * `skipped: cost ceiling` (#1051). Absent from older results.
         */
        readonly skippedPaidGraders?: boolean;
        readonly costUsd?: number;
        readonly judgeCostUsd?: number;
        readonly turns?: number;
        /** In the run's sandbox, which the tool deletes after the run unless given `--keep-temp`. */
        readonly tracePath?: string;
        readonly graders: readonly {
          readonly name: string;
          readonly passed: boolean;
          readonly judgeVotes?: readonly boolean[];
          /**
           * The tool's word on the ruling. For a judge's, only its votes (`judge
           * votes: PASS PASS FAIL`): the judge answers one word and gives no
           * reason (Claude Code 2.1.350).
           */
          readonly explanation?: string;
          /** What the judge was shown, capped by the tool at 100 KB. */
          readonly evidence?: string;
        }[];
      }[];
    };
  }[];
}

/** A run that did not finish, as the tool records it: an error string, never `null`. */
const erroredRun = (run: { readonly error: string | null }): boolean => typeof run.error === "string";

/** A run, as the tool's result and a run's record both give what decides whether it counts. */
interface Measured {
  readonly error: string | null;
  readonly skippedPaidGraders?: boolean;
}

/**
 * Why a run measured nothing, or `undefined` for one that counts: `errored`
 * where it did not finish (a crash, a timeout, a usage or rate limit), or
 * `unjudged` where it finished but its judge graders were skipped at the cost
 * ceiling, so its score is not comparable (#1051). Either is out of every
 * denominator; the remedies differ (run again after the limit resets, or
 * raise the ceiling), so they are counted apart.
 */
const unmeasured = (run: Measured): "errored" | "unjudged" | undefined =>
  erroredRun(run) ? "errored" : run.skippedPaidGraders === true ? "unjudged" : undefined;

const measured = (run: Measured): boolean => unmeasured(run) === undefined;

/** `errored` and `not judged` counts, as a report's cells give them; `""` where both are 0. */
const unmeasuredCounts = (runs: readonly Measured[]): string[] => {
  const errored = runs.filter((run) => unmeasured(run) === "errored").length;
  const unjudged = runs.filter((run) => unmeasured(run) === "unjudged").length;
  return [...(errored > 0 ? [`${errored} errored`] : []), ...(unjudged > 0 ? [`${unjudged} not judged`] : [])];
};

/**
 * One line per run of a result that measured nothing: its case, its arm where
 * there is one, its number and the reason, an error cut to one readable line
 * (a crash's is a stack trace). Empty where every run counts.
 */
const unmeasuredList = (meta: StageMeta, result: EvalResult): string[] => {
  const items = result.cases.flatMap((c) => {
    const known = meta.cases.find((m) => m.name === c.name);
    const name = `${known?.case ?? c.name}${known?.arm === undefined || known.arm === "" ? "" : `, arm ${known.arm}`}`;
    return (c.arms.with ?? []).flatMap((run, i) => {
      const why = unmeasured(run);
      if (why === undefined) return [];
      const reason = why === "errored" ? `errored: ${oneLine(run.error ?? "", 120)}` : "not judged (the cost ceiling was spent before its judge ran)";
      return [`- ${name}, run ${i + 1}: ${reason}`];
    });
  });
  if (items.length === 0) return [];
  return [
    "",
    "**Runs that measured nothing** (out of every denominator above; an errored run, a usage or rate limit's included, is run again once the cause is gone, and a run not judged under a higher `--max-cost-usd`):",
    "",
    ...items,
  ];
};

/**
 * A grader the tool failed because `OUTPUT_FILE` was not there to read: it
 * throws on a focus file that does not exist, and records the failure with
 * the message as its explanation and no judge's vote (Claude Code 2.1.316).
 */
const unreadOutput = (g: { readonly passed: boolean; readonly explanation?: string; readonly judgeVotes?: readonly boolean[] }): boolean =>
  !g.passed && (g.judgeVotes ?? []).length === 0 && (g.explanation ?? "").includes(OUTPUT_FILE) && (g.explanation ?? "").includes("does not exist");

/** A run that wrote no output file (#1008): counted apart from the judge's failures. */
const wroteNoOutput = (run: { readonly graders: readonly Parameters<typeof unreadOutput>[0][] }): boolean => run.graders.some(unreadOutput);

const percent = (n: number, of: number): string => (of === 0 ? "n/a" : `${Math.round((100 * n) / of)}%`);
const oneLine = (text: string | undefined, max = 90): string => {
  const line = (text ?? "").replace(/\s+/g, " ").trim().replaceAll("|", "\\|");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** A grader's result in one run, as the tool and a run's records both give it. */
interface Graded {
  readonly graders: readonly { readonly name: string; readonly passed: boolean }[];
}

const passes = (run: Graded, grader: string): boolean => run.graders.some((g) => g.name === grader && g.passed);

/**
 * Of completed runs, how many a grader is counted over and how many of those
 * passed it: all of them, or under `given` only those that passed the other
 * grader.
 */
const tally = (runs: readonly Graded[], grader: string, rule: GraderRule | undefined): { passed: number; n: number } => {
  const over = rule?.kind === "given" ? runs.filter((run) => passes(run, rule.grader)) : runs;
  return { passed: over.filter((run) => passes(run, grader)).length, n: over.length };
};

/** A grader's rule in a sentence: `given 01`, `verdict`, or `none` (counted by its pass rate). */
const ruleText = (rule: GraderRule | undefined): string => (rule === undefined ? "none" : rule.kind === "verdict" ? "verdict" : `given ${rule.grader}`);

/** A grader as a table names it: `04 (verdict)`, `02 given 01`, or its name. */
const graderLabel = (name: string, rule: GraderRule | undefined): string =>
  rule === undefined ? name : rule.kind === "verdict" ? `${name} (verdict)` : `${name} given ${rule.grader}`;

/** One grader of one control, against what it must rule. */
export interface ControlRow {
  readonly case: string;
  readonly control: string;
  readonly grader: string;
  readonly expected: boolean;
  /** The ruling every counted run agrees on; `undefined` where none is counted or they split. */
  readonly judged: boolean | undefined;
  /**
   * `held` as expected; `differs` a ruling against it, on the control's own
   * text; `void` where no completed run's judge was shown that text, so its
   * ruling says nothing about the grader; `none` where no run completed.
   */
  readonly status: "held" | "differs" | "void" | "none";
  readonly check: string;
  /**
   * The judge's votes, one line per counted run (`run 2: PASS FAIL FAIL`),
   * where its ruling differs or any run's votes split; else empty. The tool's
   * judge records votes and no reason (#1009).
   */
  readonly votes: readonly string[];
  /** Whether the votes of any counted run disagree. */
  readonly split: boolean;
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Each grader of each control against what it must rule, from a run of the
 * controls. A run is counted for a grader only where the judge was shown the
 * control's text (the tool's `evidence`, which holds what the judge read): a
 * ruling on anything else is **void**, never broken or too loose, so a
 * verdict here depends on the text and not on how the run went (#718).
 */
export const controlRows = (meta: StageMeta, result: EvalResult): ControlRow[] =>
  (meta.controls ?? []).flatMap((control) => {
    // Numbered as the tool ran them, so a line names the run the report's other lists name.
    const runs = (result.cases.find((c) => c.name === control.name)?.arms.with ?? []).map((run, i) => ({ run, n: i + 1 })).filter(({ run }) => measured(run));
    const want = typeof control.text === "string" ? squash(control.text) : undefined;
    return Object.entries(control.expect).map(([grader, expected]): ControlRow => {
      const rulings = runs.flatMap(({ run, n }) => run.graders.filter((g) => g.name === grader).map((g) => ({ ...g, n })));
      const read = rulings.filter((g) => want !== undefined && want !== "" && typeof g.evidence === "string" && squash(g.evidence).includes(want));
      const passedIn = read.filter((g) => g.passed).length;
      // With more than one run, the control holds only where every run agrees.
      const judged = read.length === 0 ? undefined : passedIn === read.length ? true : passedIn === 0 ? false : undefined;
      const split = read.some((g) => new Set(g.judgeVotes ?? []).size > 1);
      const votes = read.map((g) => {
        const cast = g.judgeVotes ?? [];
        if (cast.length > 0) return `run ${g.n}: ${cast.map((v) => (v ? "PASS" : "FAIL")).join(" ")}`;
        const said = (g.explanation ?? "").trim();
        return `run ${g.n}: ${g.passed ? "pass" : "fail"}, no votes recorded${said === "" ? "" : ` (the tool says: ${oneLine(said, 200)})`}`;
      });
      const row = { case: control.case, control: control.control, grader, expected, judged, split };
      if (runs.length === 0) return { ...row, status: "none", check: "no completed run", votes: [] };
      if (read.length === 0) {
        return { ...row, status: "void", check: "void: the judge was not shown the control's text", votes: [] };
      }
      if (judged === expected) return { ...row, status: "held", check: split ? "as expected, on a split vote" : "as expected", votes: split ? votes : [] };
      const check =
        judged === undefined
          ? `split (${passedIn}/${read.length})`
          : expected
            ? "**broken**: fails its positive control"
            : "**too loose**: passes its negative control";
      return { ...row, status: "differs", check, votes };
    });
  });

/** The report of a run of the controls: per control and grader, what it must rule and what the judge ruled. */
export const controlsReport = (meta: StageMeta, result: EvalResult, dir?: string): string => {
  const rows = controlRows(meta, result);
  const count = (status: ControlRow["status"]): number => rows.filter((row) => row.status === status).length;
  const word = (b: boolean | undefined): string => (b === undefined ? "n/a" : b ? "pass" : "fail");
  const voted = rows.filter((row) => row.votes.length > 0);
  return `${[
    `### \`${meta.prompt}\` grader controls`,
    "",
    `- **Model:** ${result.suite?.modelOverride ?? "(not recorded)"}; **judge:** ${result.suite?.judgeModel ?? "(not recorded)"}; **Claude Code:** ${result.claudeVersion ?? "(not recorded)"}`,
    `- **Cost:** $${(result.costUsd ?? 0).toFixed(2)}${result.partial === true ? " (**partial**: the cost ceiling stopped the run)" : ""}`,
    ...(dir === undefined ? [] : [`- **Run directory:** \`${dir}\``]),
    `- **${count("held")} of ${rows.length}** grader rulings as the controls expect; **${count("differs")}** differ; **${count("void")}** void (the judge was not shown the control's text); **${count("none")}** with no completed run.`,
    "",
    "| Case | Control | Grader | Expected | Judged | Check |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) => `| ${row.case} | ${row.control} | ${row.grader} | ${word(row.expected)} | ${word(row.judged)} | ${row.check} |`),
    ...(voted.length === 0
      ? []
      : [
          "",
          "**The judge's votes** on each ruling that differs from its control or split (the tool's judge answers one word, three times a run, and records no reason):",
          "",
          ...voted.flatMap((row) => row.votes.map((line) => `- ${row.case} ${row.control} ${row.grader}, ${line}`)),
        ]),
    ...unmeasuredList(meta, result),
  ].join("\n")}\n`;
};

/** One ruling of a regrade: the judge's ruling and votes, or `void` where its `evidence` does not hold the staged text. */
type Regraded = { readonly passed: boolean; readonly votes: readonly boolean[] } | "void";

/** Each grader's rulings in one run of a regrade, in its stored wording and its current one. */
const regradedRulings = (
  r: RegradeRun,
  run: NonNullable<EvalResult["cases"][number]["arms"]["with"]>[number],
): Map<string, { stored?: Regraded; current?: Regraded }> => {
  const rulings = new Map<string, { stored?: Regraded; current?: Regraded }>();
  for (const g of r.graders) {
    const want = squash(r.texts[g.file] ?? "");
    const ruling = (name: string): Regraded | undefined => {
      const found = run.graders.find((x) => x.name === name);
      if (found === undefined) return undefined;
      // As for a control (#718): a ruling counts only where the judge was shown the staged text.
      if (want === "" || typeof found.evidence !== "string" || !squash(found.evidence).includes(want)) return "void";
      return { passed: found.passed, votes: found.judgeVotes ?? [] };
    };
    const stored = g.kind === "changed" ? ruling(`${g.name}${STORED_SUFFIX}`) : undefined;
    const current = ruling(g.name);
    rulings.set(g.name, { ...(stored === undefined ? {} : { stored }), ...(current === undefined ? {} : { current }) });
  }
  return rulings;
};

const votesText = (ruling: { readonly passed: boolean; readonly votes: readonly boolean[] }): string =>
  `${ruling.passed ? "pass" : "fail"}${ruling.votes.length === 0 ? ", no votes recorded" : ` (${ruling.votes.map((v) => (v ? "PASS" : "FAIL")).join(" ")})`}`;

/**
 * The report of a regrade (#1054): per case, arm and grader, how many runs
 * passed as first graded, in the stored wording judged now, and in the
 * current wording judged now, each counted as `report` counts a grader and
 * out of the runs measured in that column; then each run whose ruling differs
 * between the two wordings, with both sets of votes; then what was not judged,
 * and why. For checking graders only, so it carries no comparison's heading.
 */
export const regradeReport = (meta: StageMeta, result: EvalResult, dir?: string): string => {
  const regrade = meta.regrade as RegradeMeta;
  type Column = { passed: number; n: number };
  type Row = { case: string; arm: string; grader: string; kind: RegradedGrader["kind"]; rule?: GraderRule; firstRule?: GraderRule; first: Graded[]; stored: Graded[]; current: Graded[]; void: number };
  const rows = new Map<string, Row>();
  /** A grader's rule in one wording: the stored wording's is the one the source run holds, the current wording's the case's now. */
  const columnRule = (g: { readonly rule?: GraderRule; readonly firstRule?: GraderRule }, column: "stored" | "current"): GraderRule | undefined =>
    column === "stored" ? g.firstRule : g.rule;
  const ruleChanged = (g: { readonly kind: RegradedGrader["kind"]; readonly rule?: GraderRule; readonly firstRule?: GraderRule }): boolean =>
    g.kind === "changed" && ruleText(g.rule) !== ruleText(g.firstRule);
  const changedRules: string[] = [];
  const moved: string[] = [];
  const voids: string[] = [];
  const lost: string[] = [];
  const unknownCondition: string[] = [];
  for (const r of regrade.runs) {
    const run = result.cases.find((c) => c.name === r.name)?.arms.with?.[0];
    const rulings = run === undefined || !measured(run) ? undefined : regradedRulings(r, run);
    const where = `${r.case}${r.arm === "" ? "" : `, arm ${r.arm}`}, run ${r.run}`;
    const why = run === undefined ? "not run (the session stopped first)" : unmeasured(run) === "errored" ? `errored: ${oneLine(run.error ?? "", 120)}` : unmeasured(run) === "unjudged" ? "not judged (the cost ceiling was spent before its judge ran)" : undefined;
    if (why !== undefined) lost.push(`- ${where}: ${why}`);
    // A column's run: each grader's ruling where it is known in that column. A
    // grader that differs is known only from its ruling judged now in that
    // wording; any other, from its first ruling, where one was measured.
    const differs = (name: string): boolean => regrade.graders.includes(`${r.case}/${name}`);
    const known = (column: "stored" | "current"): Map<string, boolean> => {
      const now = new Map(Object.entries(r.firstRulings).filter(([name]) => !differs(name)));
      for (const [name, ruling] of rulings ?? []) {
        const value = ruling[column];
        if (value !== undefined && value !== "void") now.set(name, value.passed);
      }
      return now;
    };
    const unknownWhy = (column: "stored" | "current", name: string): string => {
      if (!differs(name)) return "the run was not judged when first graded, and it did not change, so it was not judged again";
      const value = rulings?.get(name)?.[column];
      return value === "void" ? `its ruling in the ${column} wording is void` : `it differs, and was not judged in the ${column} wording on this run`;
    };
    for (const g of r.graders) {
      const key = JSON.stringify([r.case, r.arm, g.name]);
      const row: Row = rows.get(key) ?? {
        case: r.case,
        arm: r.arm,
        grader: g.name,
        kind: g.kind,
        ...(g.rule === undefined ? {} : { rule: g.rule }),
        ...(g.firstRule === undefined ? {} : { firstRule: g.firstRule }),
        first: [],
        stored: [],
        current: [],
        void: 0,
      };
      rows.set(key, row);
      if (r.firstJudged && g.kind === "changed") row.first.push({ graders: Object.entries(r.firstRulings).map(([name, passed]) => ({ name, passed })) });
      const ruling = rulings?.get(g.name);
      if (ruling === undefined) continue;
      // The wordings whose rule is `given` a grader this run did not pass, so their count leaves it out.
      const uncounted = new Set<"stored" | "current">();
      for (const column of ["stored", "current"] as const) {
        const value = ruling[column];
        if (value === "void") {
          row.void += 1;
          voids.push(`- ${where}, grader ${g.name}, ${column} wording: the judge was not shown the staged text`);
        } else if (value !== undefined) {
          const now = known(column);
          // Each wording is counted under its own rule: the stored one under the rule the source run holds, the current one under the case's.
          const rule = columnRule(g, column);
          // Under `given`, a run whose conditioning ruling is unknown is in no count, and is named: not read as a fail.
          const condition = rule?.kind === "given" ? rule.grader : undefined;
          if (condition !== undefined && !now.has(condition)) {
            unknownCondition.push(`- ${where}, grader ${graderLabel(g.name, rule)}, ${column} wording: ${condition}'s ruling is unknown (${unknownWhy(column, condition)})`);
          } else {
            row[column].push({ graders: [...now].map(([name, passed]) => ({ name, passed })) });
            if (condition !== undefined && now.get(condition) !== true) uncounted.add(column);
          }
        }
      }
      const { stored, current } = ruling;
      if (stored !== undefined && stored !== "void" && current !== undefined && current !== "void" && stored.passed !== current.passed) {
        // Where the rules differ, a run one wording's rule does not count differs by that rule as much as by wording: say so.
        const outOf = ruleChanged(g)
          ? (["stored", "current"] as const).filter((column) => uncounted.has(column)).map((column) => `; the ${column} wording's rule (${ruleText(columnRule(g, column))}) does not count this run`)
          : [];
        moved.push(`- ${where}, grader ${g.name}: stored wording ${votesText(stored)}; current wording ${votesText(current)}${outOf.join("")}`);
      }
    }
  }
  const cell = (runs: readonly Graded[], grader: string, rule: GraderRule | undefined): string => {
    const { passed, n }: Column = tally(runs, grader, rule);
    return `${passed}/${n}`;
  };
  const table = [...rows.values()].map((row) => {
    const added = row.kind === "added";
    const changedRule = ruleChanged(row);
    if (changedRule) changedRules.push(`${row.grader} (${ruleText(row.firstRule)} → ${ruleText(row.rule)}) of ${row.case}${row.arm === "" ? "" : `, arm ${row.arm}`}`);
    const label = changedRule ? `${row.grader} (rule: ${ruleText(row.firstRule)} → ${ruleText(row.rule)})` : graderLabel(row.grader, row.rule);
    return `| ${row.case} | ${row.arm} | ${label} | ${added ? "no earlier ruling (added since)" : cell(row.first, row.grader, row.firstRule)} | ${added ? "n/a (no stored wording)" : cell(row.stored, row.grader, row.firstRule)} | ${cell(row.current, row.grader, row.rule)} | ${row.void} |`;
  });
  const lines = [
    `### \`${meta.prompt}\` regrade, for checking graders only`,
    "",
    `- **Regraded from:** \`${regrade.source}\``,
    `- **Model:** ${result.suite?.modelOverride ?? NOT_RECORDED}; **judge, this session:** ${result.suite?.judgeModel ?? NOT_RECORDED}; **judge, the source run:** ${regrade.sourceJudge ?? "it names none (the tool's default, haiku, before #1009)"}`,
    `- **Claude Code:** ${result.claudeVersion ?? NOT_RECORDED}`,
    `- **Cost:** $${(result.costUsd ?? 0).toFixed(2)}${result.partial === true ? " (**partial**: the cost ceiling stopped the run)" : ""}`,
    ...(dir === undefined ? [] : [`- **Run directory:** \`${dir}\``]),
    `- **Graders judged again:** ${regrade.graders.length === 0 ? "none" : regrade.graders.join(", ")}`,
    "",
    `A grader of the final message reads it here as a file (\`${CONTROL_FILE}\`), which the first grading did not; and the first grading came from an earlier session, so read the two wordings judged now against each other, and the first column only beside them. Regraded rulings stand for no comparison: choosing a wording after seeing these outcomes, then testing it on them, is what the protocol's declare-first rule forbids.`,
    "",
    "Passed of the runs measured in each column: as first graded (a run not judged then is out of it), and judged now in each wording (a void ruling, or a run that errored or was not judged now, is out of it; under `given`, so is a run whose conditioning ruling is unknown in that wording, named below).",
    "",
    "| Case | Arm | Grader | As first graded | Stored wording, judged now | Current wording, judged now | Void |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...table,
    "",
    "**Runs whose ruling differs between the two wordings** (the judge's votes; the tool's judge answers one word, three times a ruling, and records no reason):",
    "",
    ...(changedRules.length === 0
      ? []
      : [
          `The rule changed along with the wording for ${changedRules.join("; ")}. Each wording is counted under its own rule, so a run below that one wording's rule does not count differs by rule, not by wording alone: each such run says so.`,
          "",
        ]),
    ...(moved.length === 0 ? ["None."] : moved),
    ...(voids.length === 0 ? [] : ["", "**Void rulings** (the judge's `evidence` does not hold the text staged, so the ruling is in neither wording's count):", "", ...voids]),
    ...(unknownCondition.length === 0
      ? []
      : ["", "**Runs out of a `given` count** (the ruling of the grader it is counted given is unknown in that wording, so the run is in neither its passed nor its total):", "", ...unknownCondition]),
    ...(regrade.notJudged.length === 0 ? [] : ["", "**Not judged**:", "", ...regrade.notJudged]),
    ...(lost.length === 0
      ? []
      : ["", "**Runs this session measured nothing on** (out of both wordings' counts; run the regrade again once the cause is gone, or under a higher `--max-cost-usd`):", "", ...lost]),
  ];
  return `${lines.join("\n")}\n`;
};

/**
 * The tokens a run directory's kept traces wrote to each prompt cache
 * lifetime (#1052): the runs ask for the five-minute cache, but the tool
 * passes them only an allowlist of variables, so this is where a setting that
 * stopped arriving shows. A model call a trace records as several lines with
 * one message id is counted once. With no trace to read, the lifetime is not
 * recorded: never assumed.
 */
const cacheLine = (dir: string | undefined): string => {
  const traces: string[] = [];
  const walk = (at: string): void => {
    if (!fs.existsSync(at)) return;
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl")) traces.push(full);
    }
  };
  if (dir !== undefined) walk(path.join(dir, "traces"));
  if (traces.length === 0) return "- **Prompt cache:** lifetime not recorded (no trace kept)";
  const calls = new Map<string, { m5: number; h1: number }>();
  let unnamed = 0;
  for (const trace of traces) {
    for (const line of fs.readFileSync(trace, "utf8").split("\n")) {
      let entry: { type?: unknown; message?: { id?: unknown; usage?: { cache_creation?: { ephemeral_5m_input_tokens?: unknown; ephemeral_1h_input_tokens?: unknown } } } };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        continue;
      }
      const created = entry?.type === "assistant" ? entry.message?.usage?.cache_creation : undefined;
      if (created === undefined) continue;
      const tokens = (n: unknown): number => (typeof n === "number" ? n : 0);
      const id = entry.message?.id;
      calls.set(typeof id === "string" ? `id:${id}` : `line:${unnamed++}`, { m5: tokens(created.ephemeral_5m_input_tokens), h1: tokens(created.ephemeral_1h_input_tokens) });
    }
  }
  let m5 = 0;
  let h1 = 0;
  for (const call of calls.values()) {
    m5 += call.m5;
    h1 += call.h1;
  }
  return `- **Prompt cache:** ${m5.toLocaleString("en-US")} tokens written to the five-minute cache, ${h1.toLocaleString("en-US")} to the one-hour cache, over ${traces.length} trace(s)`;
};

/**
 * The report a run is compared by, as Markdown to paste into a pull request:
 * per case its runs and each grader's pass rate (the catch rate), the
 * false-finding rate on a clean case (for fix, the false-change rate), pooled
 * across clean cases where there are several, and the model and prompt
 * revision.
 *
 * A clean review case's graders all hold false findings, so a finished run
 * that fails any of them is a run that raised one. A clean fix case's graders
 * all hold a false change (#719), so a run that fails any of them changed
 * something, or answered a thread as though it had, where the right change is
 * none.
 */
export const report = (meta: StageMeta, result: EvalResult, dir?: string): string => {
  if (meta.regrade !== undefined) return regradeReport(meta, result, dir);
  if (meta.controls !== undefined) return controlsReport(meta, result, dir);
  const revisionLine = (r: PromptRevision): string =>
    r.blob === ABSENT_BLOB
      ? `\`${r.file}\` absent at \`${r.head.slice(0, 12)}\`, so its off arm ran, blob \`${ABSENT_BLOB}\``
      : `\`${r.file}\` last changed in \`${r.lastChange.slice(0, 12)}\`, run from \`${r.head.slice(0, 12)}\`, blob \`${r.blob.slice(0, 12)}\`${r.uncommitted ? " (**uncommitted changes**)" : ""}`;
  const prompts =
    meta.arms === undefined
      ? [`- **Prompt:** ${revisionLine(meta.revision)}`]
      : Object.entries(meta.arms).map(([arm, r]) => `- **Prompt, arm \`${arm}\`:** ${revisionLine(r)}`);
  const lines = [
    `### \`${meta.prompt}\` evals`,
    "",
    `- **Model:** ${result.suite?.modelOverride ?? "(not recorded)"}; **judge:** ${result.suite?.judgeModel ?? "(not recorded)"}`,
    ...prompts,
    `- **Claude Code:** ${result.claudeVersion ?? "(not recorded)"}`,
    `- **Cost:** $${(result.costUsd ?? 0).toFixed(2)}${result.partial === true ? " (**partial**: the cost ceiling stopped the run)" : ""}`,
    ...(dir === undefined ? [] : [`- **Run directory:** \`${dir}\``]),
    cacheLine(dir),
    "",
    "| Case | PR | Runs | Grader | Passed | Rate |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  const clean: string[] = [];
  const pooled = { raised: 0, completed: 0, cases: 0 };
  // A fix case is clean where the right change is none (#719): a run that
  // fails it changed something, or answered a thread as though it had.
  const what = meta.prompt === "fix" ? "made a change or an outcome the case needs none of" : "raised a false finding";
  for (const c of result.cases) {
    const known = meta.cases.find((m) => m.name === c.name);
    const runs = c.arms.with ?? [];
    const apart = unmeasuredCounts(runs);
    const runsCell = `${runs.length}${apart.length > 0 ? ` (${apart.join(", ")})` : ""}`;
    // Of the runs that finished and were judged: one that errored or was not
    // judged measured nothing, so it is neither a pass nor a fail, and is out
    // of every denominator.
    const completed = runs.filter(measured);
    for (const grader of c.graders) {
      const rule = known?.grading?.[grader.name];
      const { passed, n } = tally(completed, grader.name, rule);
      lines.push(
        `| ${c.name} | ${known === undefined ? "" : `#${known.pr}`} | ${runsCell} | ${graderLabel(grader.name, rule)}: ${oneLine(grader.graderMarkdown)} | ${passed}/${n} | ${percent(passed, n)} |`,
      );
    }
    if (known?.clean === true) {
      const raised = completed.filter((run) => c.graders.some((g) => !run.graders.some((rg) => rg.name === g.name && rg.passed))).length;
      clean.push(`- **${c.name}:** ${raised} of ${completed.length} completed runs ${what} (${percent(raised, completed.length)}).`);
      pooled.raised += raised;
      pooled.completed += completed.length;
      pooled.cases += 1;
    }
  }
  // Several clean pull requests are what make it a rate rather than one
  // pull request's anecdote (#719). Pooled runs of different pull requests
  // are not independent draws of one rate, so this is read beside the lines
  // above, not instead of them.
  if (pooled.cases > 1) {
    clean.push(`- **all clean cases (${pooled.cases}):** ${pooled.raised} of ${pooled.completed} completed runs ${what} (${percent(pooled.raised, pooled.completed)}).`);
  }
  if (clean.length > 0) lines.push("", meta.prompt === "fix" ? "**False-change rate** (clean cases, where the right change is none):" : "**False-finding rate** (clean cases):", "", ...clean);
  const unwritten = result.cases.flatMap((c) => {
    const completed = (c.arms.with ?? []).filter(measured);
    const missing = completed.filter(wroteNoOutput);
    if (missing.length === 0) return [];
    const graders = [...new Set(missing.flatMap((run) => run.graders.filter(unreadOutput).map((g) => g.name)))].sort();
    return [`- **${c.name}:** ${missing.length} of ${completed.length} completed runs wrote no \`${OUTPUT_FILE}\`, so failed ${graders.join(", ")} with no judge.`];
  });
  if (unwritten.length > 0) {
    lines.push(
      "",
      `**No outcome file** (a run that wrote no \`${OUTPUT_FILE}\` fails every grader that reads it; these fails are in the rates above, and are not the judge's):`,
      "",
      ...unwritten,
    );
  }
  lines.push(...unmeasuredList(meta, result));
  if (meta.cases.some((c) => Object.keys(c.grading ?? {}).length > 0)) {
    lines.push(
      "",
      "A grader marked **verdict** passes on any blocking finding, not on the case's own, and is never declared as a primary or a guard. One marked **given** another is counted over the completed runs that passed that one.",
    );
  }
  return `${lines.join("\n")}\n`;
};

/**
 * One run as a run directory keeps it in `runs.json`: what it ran (case, arm,
 * prompt blob, model, judge, Claude Code, grader hashes), what it cost, its
 * trace, and each grader's result with the judge's votes. A comparison reads
 * these, from one run directory or several.
 */
export interface RunRecord {
  /** The run directory's name: one session of `claude plugin eval`. */
  readonly session: string;
  readonly prompt: PromptName;
  /** The case under `evals/`, without its arm. */
  readonly case: string;
  /** `""` in a one-arm run. */
  readonly arm: string;
  readonly blob: string;
  /** The prompt's extraction rules' blob, for a prompt with them (`EXTRACTION_FILES`). */
  readonly extraction?: string;
  /**
   * The hash of the replay note the run was handed, extraction rules included
   * (#1008); `null` for a run staged before it was recorded.
   */
  readonly note: string | null;
  readonly model: string;
  readonly judgeModel: string;
  readonly claudeVersion: string;
  /** 1-based, within the case. */
  readonly run: number;
  readonly error: string | null;
  /**
   * Whether the run's judge graders were skipped at the cost ceiling (#1051).
   * Absent from records written before it; `loadRecords` reads it then from
   * the `result.json` beside them.
   */
  readonly skippedPaidGraders?: boolean;
  readonly costUsd: number;
  readonly judgeCostUsd: number;
  readonly turns: number;
  /** The trace copied into the run directory, relative to it; `null` where none survived. */
  readonly trace: string | null;
  readonly graders: readonly {
    readonly name: string;
    readonly hash: string | null;
    readonly passed: boolean;
    readonly judgeVotes: readonly boolean[];
    /** How it is counted, where not by its pass rate (`Case.grading`). */
    readonly rule?: GraderRule;
  }[];
}

const NOT_RECORDED = "(not recorded)";

/** Every run of a result as records, `trace` naming the copy kept of each run's trace. */
export const runRecords = (
  meta: StageMeta,
  result: EvalResult,
  session: string,
  trace: (stagedCase: string, run: number) => string | null = () => null,
): RunRecord[] =>
  result.cases.flatMap((c) => {
    const known = meta.cases.find((m) => m.name === c.name);
    const arm = known?.arm ?? "";
    const revision = meta.arms?.[arm] ?? meta.revision;
    return (c.arms.with ?? []).map((run, i) => ({
      session,
      prompt: meta.prompt,
      case: known?.case ?? c.name,
      arm,
      blob: revision.blob,
      ...(revision.extraction === undefined ? {} : { extraction: revision.extraction }),
      note: known?.note ?? null,
      model: result.suite?.modelOverride ?? NOT_RECORDED,
      judgeModel: result.suite?.judgeModel ?? NOT_RECORDED,
      claudeVersion: result.claudeVersion ?? NOT_RECORDED,
      run: i + 1,
      error: erroredRun(run) ? run.error : null,
      skippedPaidGraders: run.skippedPaidGraders === true,
      costUsd: run.costUsd ?? 0,
      judgeCostUsd: run.judgeCostUsd ?? 0,
      turns: run.turns ?? 0,
      trace: trace(c.name, i + 1),
      graders: run.graders.map((g) => {
        const rule = known?.grading?.[g.name];
        return { name: g.name, hash: known?.graders?.[g.name] ?? null, passed: g.passed, judgeVotes: g.judgeVotes ?? [], ...(rule === undefined ? {} : { rule }) };
      }),
    }));
  });

const logChoose = (n: number, k: number): number => {
  let sum = 0;
  for (let i = 1; i <= k; i++) sum += Math.log(n - k + i) - Math.log(i);
  return sum;
};

/**
 * The exact two-sided Fisher p for `a` of `n1` against `c` of `n2`: the
 * probability, with the margins fixed, of a table no more likely than the one
 * seen. `undefined` when a side has no runs.
 */
export const fisher = (a: number, n1: number, c: number, n2: number): number | undefined => {
  if (n1 === 0 || n2 === 0) return undefined;
  const k = a + c;
  const total = logChoose(n1 + n2, k);
  const p = (x: number): number => Math.exp(logChoose(n1, x) + logChoose(n2, k - x) - total);
  const seen = p(a);
  let sum = 0;
  for (let x = Math.max(0, k - n2); x <= Math.min(k, n1); x++) {
    const px = p(x);
    if (px <= seen * (1 + 1e-7)) sum += px;
  }
  return Math.min(1, sum);
};

/** The Wilson 95% interval for `k` of `n`, as whole percents. */
const wilson = (k: number, n: number): string => {
  if (n === 0) return "n/a";
  const z = 1.96;
  const p = k / n;
  const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  return `${Math.round(100 * Math.max(0, centre - half))}-${Math.round(100 * Math.min(1, centre + half))}%`;
};

/** The protocol's boundary (`evals/README.md`, *The protocol*): a Pocock boundary for two looks. */
export const EFFECT_P = 0.029;

/**
 * Two or more runs of a case that errored or were not judged, in any mix,
 * void that side of it (`evals/README.md`, *The protocol*).
 */
const VOID_ERRORS = 2;

/** One case's passed of completed runs on each side, a stratum of a pooled guard. */
export interface Stratum {
  readonly before: { readonly passed: number; readonly n: number };
  readonly after: { readonly passed: number; readonly n: number };
}

/**
 * The Cochran-Mantel-Haenszel z over strata, one per case: the before side's
 * passes less their expectation with each case's margins fixed, over the root
 * of the summed hypergeometric variances. Positive where the after side passed
 * less. 0 where no stratum varies (every run passed, or every run failed).
 */
export const cmh = (strata: readonly Stratum[]): number => {
  let num = 0;
  let variance = 0;
  for (const { before, after } of strata) {
    const total = before.n + after.n;
    if (total < 2) continue;
    const passed = before.passed + after.passed;
    num += before.passed - (before.n * passed) / total;
    variance += (before.n * after.n * passed * (total - passed)) / (total * total * (total - 1));
  }
  return variance > 0 ? num / Math.sqrt(variance) : 0;
};

/** Runs per arm per case added at each look of a pooled guard. */
const POOL_STEP = 2;
/**
 * A pooled guard's boundaries on the CMH z at its three looks (2, 4 and 6 runs
 * per arm per case): O'Brien-Fleming, 1.71 sqrt(3 / k), for 5% one-sided
 * (`evals/README.md`, *The pooled guard*; the tests derive them again).
 */
export const POOL_BOUNDS: readonly number[] = [2.96, 2.09, 1.71];
/** Stopping for no effect: at z at most these at the first two looks. */
export const POOL_FUTILITY: readonly number[] = [0, 0.5];

/**
 * A pooled guard at the look its runs reach: the fewest completed runs any
 * case has on either side, in steps of 2, up to the last look. Only that look
 * is checked: `fell` at or over its boundary; stopped, `not shown`, at the
 * last look or at or under its futility bound; otherwise more runs are owed.
 */
export const poolLook = (strata: readonly Stratum[]): { look: number; z: number; verdict: string } => {
  const z = cmh(strata);
  const fewest = Math.min(...strata.flatMap((s) => [s.before.n, s.after.n]));
  const look = Math.min(POOL_BOUNDS.length, Math.floor(fewest / POOL_STEP));
  if (look === 0) return { look, z, verdict: `not shown (no look yet: run ${POOL_STEP} per arm per case)` };
  const verdict =
    z >= (POOL_BOUNDS[look - 1] ?? Infinity)
      ? `fell (look ${look})`
      : look === POOL_BOUNDS.length || z <= (POOL_FUTILITY[look - 1] ?? -Infinity)
        ? `not shown (stopped at look ${look})`
        : `not shown (look ${look} of ${POOL_BOUNDS.length}, run ${POOL_STEP} more per arm)`;
  return { look, z, verdict };
};

/** A pooled guard as declared: its name and its members, each `<case>/<grader>`, one per case. */
export interface Pool {
  readonly name: string;
  readonly members: readonly string[];
}

export interface CompareOptions {
  /** The declared primary graders, each `<case>/<grader>`. */
  readonly primary?: readonly string[];
  readonly guards?: readonly string[];
  /** The declared pooled guards (`--pool`): one verdict for each, none for their members. */
  readonly pools?: readonly Pool[];
  readonly labels?: { readonly before: string; readonly after: string };
}

const single = (values: readonly string[], what: string, side: string): string => {
  const set = [...new Set(values)];
  if (set.length !== 1) throw new Error(`The ${side} runs are of more than one ${what} (${set.join(", ")}): pool only runs of one.`);
  return set[0] ?? "";
};

/**
 * Before and after side by side per case and grader: completed runs passed,
 * the Wilson interval, and the exact two-sided Fisher p. Runs that errored or
 * were not judged are out of each denominator and counted beside it, apart. A side holding runs of more than
 * one session is labelled pooled, and may hold only one prompt blob.
 *
 * Refused, by throwing: sides of different prompts, models, judges or Claude
 * Code versions, or a grader whose file differs between them; and a declared
 * primary or guard that names no compared grader.
 *
 * Only a declared primary or guard gets a verdict: `rose` or `fell` at
 * p < EFFECT_P, `not shown` otherwise, `void` where a side has two or more
 * runs of its case that errored or were not judged, or no completed run of it
 * (a case one side never ran, or ran only into errors): that side measured nothing, so there is no
 * result to call. Every other row is descriptive.
 */
export const compare = (before: readonly RunRecord[], after: readonly RunRecord[], options: CompareOptions = {}): string => {
  const labels = options.labels ?? { before: "Before", after: "After" };
  if (before.length === 0 || after.length === 0) throw new Error(`The ${before.length === 0 ? labels.before : labels.after} side has no runs.`);
  const both = [...before, ...after];
  single(both.map((r) => r.prompt), "prompt", "compared");
  const sides = [
    { label: labels.before, runs: before },
    { label: labels.after, runs: after },
  ];
  for (const [field, what] of [
    ["model", "model"],
    ["judgeModel", "judge model"],
    ["claudeVersion", "Claude Code version"],
  ] as const) {
    const values = sides.map((side) => single(side.runs.map((r) => r[field]), what, side.label.toLowerCase()));
    if (values[0] !== values[1]) throw new Error(`The sides ran a different ${what} (${values.join(" against ")}): compare only runs of the same one.`);
  }
  const blobs = sides.map((side) => single(side.runs.map((r) => r.blob), "prompt blob", side.label.toLowerCase()));
  const extractions = sides.map((side) => single(side.runs.map((r) => r.extraction ?? ""), "set of extraction rules", side.label.toLowerCase()));
  // No pooling across notes (#1008): a note is rendered per case, so a side
  // holds one per case, and a side with two ran two replays of it.
  for (const side of sides) {
    for (const name of new Set(side.runs.map((r) => r.case))) {
      const notes = [...new Set(side.runs.filter((r) => r.case === name).flatMap((r) => (r.note === null || r.note === undefined ? [] : [r.note])))];
      if (notes.length > 1) {
        throw new Error(`The ${side.label.toLowerCase()} runs of ${name} were replayed under more than one note (${notes.map((n) => n.slice(0, 12)).join(", ")}): pool only runs of one.`);
      }
    }
  }

  const keys: { case: string; grader: string }[] = [];
  for (const r of both) {
    for (const g of r.graders) {
      if (!keys.some((k) => k.case === r.case && k.grader === g.name)) keys.push({ case: r.case, grader: g.name });
    }
  }
  const unhashed = new Set<string>();
  const rules = new Map<string, GraderRule>();
  for (const k of keys) {
    const hashes = sides.map(
      (side) => new Set(side.runs.filter((r) => r.case === k.case).flatMap((r) => r.graders.filter((g) => g.name === k.grader).map((g) => g.hash))),
    );
    const known = hashes.flatMap((set) => [...set]).filter((h): h is string => h !== null);
    if (new Set(known).size > 1) throw new Error(`Grader ${k.case}/${k.grader} differs between the runs: compare only runs graded by the same file.`);
    if (hashes.some((set) => set.has(null))) unhashed.add(`${k.case}/${k.grader}`);
    const counted = new Set(both.filter((r) => r.case === k.case).flatMap((r) => r.graders.filter((g) => g.name === k.grader).map((g) => JSON.stringify(g.rule ?? null))));
    if (counted.size > 1) throw new Error(`Grader ${k.case}/${k.grader} is counted differently between the runs (${[...counted].join(" against ")}): compare only runs under the same grading.`);
    const rule = both.find((r) => r.case === k.case)?.graders.find((g) => g.name === k.grader)?.rule;
    if (rule !== undefined) rules.set(`${k.case}/${k.grader}`, rule);
  }
  const role = new Map<string, "primary" | "guard">();
  for (const [ids, name] of [
    [options.primary ?? [], "primary"],
    [options.guards ?? [], "guard"],
  ] as const) {
    for (const id of ids) {
      if (!keys.some((k) => `${k.case}/${k.grader}` === id)) throw new Error(`No compared grader is ${id}: name a ${name} as <case>/<grader>.`);
      if (rules.get(id)?.kind === "verdict") {
        throw new Error(`${id} is a verdict, which passes on any blocking finding: declare the grader of the finding the change is about instead.`);
      }
      role.set(id, name);
    }
  }
  const pools = options.pools ?? [];
  const pooled = new Map<string, string>();
  for (const pool of pools) {
    const cases = new Set<string>();
    for (const id of pool.members) {
      if (!keys.some((k) => `${k.case}/${k.grader}` === id)) throw new Error(`No compared grader is ${id}: name a pool's members as <case>/<grader>.`);
      if (rules.get(id)?.kind === "verdict") {
        throw new Error(`${id} is a verdict, which passes on any blocking finding: pool the grader of the finding the change is about instead.`);
      }
      const other = pooled.get(id);
      if (other !== undefined) throw new Error(`${id} is in pool ${other} and pool ${pool.name}: put it in one.`);
      const name = id.slice(0, id.lastIndexOf("/"));
      if (cases.has(name)) throw new Error(`Pool ${pool.name} names ${name} twice: a pool is stratified by case, so it takes one grader per case.`);
      cases.add(name);
      // A guard is refused on a pool's case, of any grader: the pool is that case's guard. A primary only on the member itself.
      const declared = [...role].find(([r, kind]) => r === id || (kind === "guard" && r.slice(0, r.lastIndexOf("/")) === name));
      if (declared !== undefined) {
        throw new Error(`${declared[0]} is declared a ${declared[1]}, and ${id} is in pool ${pool.name}: the pool is that case's guard, so declare it in one or the other.`);
      }
      pooled.set(id, pool.name);
    }
  }

  const describe = (side: { label: string; runs: readonly RunRecord[] }, blob: string, extraction: string): string => {
    const sessions = [...new Set(side.runs.map((r) => r.session))];
    const from = sessions.length > 1 ? `pooled from ${sessions.length} sessions (${sessions.join(", ")})` : `session ${sessions[0] ?? ""}`;
    const cost = side.runs.reduce((sum, r) => sum + r.costUsd, 0);
    return `- **${side.label}:** ${from}, blob \`${blob.slice(0, 12)}\`${extraction === "" ? "" : `, extraction \`${extraction.slice(0, 12)}\``}, $${cost.toFixed(2)}`;
  };
  const first = before[0] as RunRecord;
  const lines = [
    `### \`${first.prompt}\` comparison`,
    "",
    `- **Model:** ${first.model}; **judge:** ${first.judgeModel}; **Claude Code:** ${first.claudeVersion}`,
    describe(sides[0] as (typeof sides)[number], blobs[0] ?? "", extractions[0] ?? ""),
    describe(sides[1] as (typeof sides)[number], blobs[1] ?? "", extractions[1] ?? ""),
    ...(blobs[0] === blobs[1] && extractions[0] === extractions[1] ? ["- **The same prompt blob on both sides:** every difference below is noise."] : []),
    ...(unhashed.size > 0 ? [`- **Grader files not recorded** for ${[...unhashed].join(", ")} (a run staged before #717), so they could not be checked equal.`] : []),
    "",
    `Passed of completed runs, with the Wilson 95% interval; runs that errored or were not judged are out of the denominator. An effect is called only on a declared primary or guard, at two-sided Fisher p < ${EFFECT_P}${pools.length === 0 ? "" : ", and on a declared pool, whose members' rows are descriptive"}.`,
    "",
    `| Case | Grader | ${labels.before} | ${labels.after} | Fisher p | Verdict |`,
    "| --- | --- | --- | --- | --- | --- |",
  ];
  const count = (id: string) => {
    const [name, grader] = [id.slice(0, id.lastIndexOf("/")), id.slice(id.lastIndexOf("/") + 1)];
    const counts = sides.map((side) => {
      const runs = side.runs.filter((r) => r.case === name);
      const completed = runs.filter(measured);
      return { ...tally(completed, grader, rules.get(id)), unmeasured: runs.length - completed.length, apart: unmeasuredCounts(runs) };
    });
    return counts as [(typeof counts)[number], (typeof counts)[number]];
  };
  for (const k of keys) {
    const id = `${k.case}/${k.grader}`;
    const rule = rules.get(id);
    const counts = count(id);
    const [b, a] = counts;
    const cell = (c: typeof b): string => `${c.passed}/${c.n} (${percent(c.passed, c.n)}; ${wilson(c.passed, c.n)})${c.apart.map((text) => `, ${text}`).join("")}`;
    const p = fisher(b.passed, b.n, a.passed, a.n);
    const r = role.get(id);
    const verdict =
      r === undefined
        ? "descriptive"
        : counts.some((c) => c.unmeasured >= VOID_ERRORS || c.n === 0)
          ? "void"
          : p !== undefined && p < EFFECT_P
            ? a.passed / a.n > b.passed / b.n
              ? "rose"
              : "fell"
            : "not shown";
    const pool = pooled.get(id);
    const marked = r === undefined ? (pool === undefined ? "" : ` (pool ${pool})`) : ` (${r})`;
    lines.push(`| ${k.case} | ${graderLabel(k.grader, rule)}${marked} | ${cell(b)} | ${cell(a)} | ${p === undefined ? "n/a" : p.toFixed(3)} | ${verdict} |`);
  }
  if (pools.length > 0) {
    lines.push(
      "",
      `A pooled guard is one one-sided test of the after side passing less, over its members together: the Cochran-Mantel-Haenszel z, stratified by case, at the look the runs reach (${POOL_BOUNDS.map((_, i) => (i + 1) * POOL_STEP).join(", ")} completed runs per arm in every case), \`fell\` at z of ${POOL_BOUNDS.map((b) => b.toFixed(2)).join(", ")}, stopped for no effect at z of ${POOL_FUTILITY.map((f) => f.toFixed(1)).join(", ")} (\`evals/README.md\`, *The pooled guard*).`,
      "",
      `| Pool | Members | ${labels.before} | ${labels.after} | Runs per arm per case | CMH z | Verdict |`,
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const pool of pools) {
      const counts = pool.members.map(count);
      const sum = (i: 0 | 1, field: "passed" | "n"): number => counts.reduce((total, c) => total + c[i][field], 0);
      const strata = counts.map(([b, a]) => ({ before: b, after: a }));
      const look = poolLook(strata);
      const fewest = Math.min(...counts.flatMap(([b, a]) => [b.n, a.n]));
      const verdict = counts.some((c) => c.some((side) => side.unmeasured >= VOID_ERRORS || side.n === 0)) ? "void" : look.verdict;
      lines.push(`| ${pool.name} | ${pool.members.join(", ")} | ${sum(0, "passed")}/${sum(0, "n")} | ${sum(1, "passed")}/${sum(1, "n")} | ${fewest} | ${look.z.toFixed(2)} | ${verdict} |`);
    }
  }
  return `${lines.join("\n")}\n`;
};

/** One stored run as `analyze` reads it: its record, and its trace where one was kept. */
export interface StoredRun {
  readonly record: RunRecord;
  /** Where its trace is kept, as the list names it; absent where the record names none. */
  readonly tracePath?: string;
  /** The trace's text; absent where there was none to read at `tracePath`. */
  readonly trace?: string;
}

/** A grader passing at most this share of its runs can hardly fall; at least 1 minus it, hardly rise. */
const STUCK = 0.2;
/** Under this many counted runs a grader is not called stuck. */
const STUCK_MIN_RUNS = 6;
/** The share of rulings with votes whose votes disagree, from which a grader is listed as split. */
const SPLIT = 0.1;
/** A run more than this many times its median, or less than its inverse, is an outlier. */
const OUTLIER = 2;
/** A failure message seen in fewer than this share of the traced runs is counted on one line. */
const RARE = 0.1;

/**
 * The name a shell or a coreutil opens its own message with: lowercase, with
 * no extension, alone or as an absolute path (`cat`, `/bin/bash`). Not a
 * file a `grep` names (`x/README.md:416:`), nor a capitalised word of prose
 * (`Reason:`).
 */
const PROG = String.raw`(?:/[^\s/:]+)*/?[a-z][a-z0-9_+-]*`;

/**
 * A line of a tool's output that says something failed: the shell's and
 * coreutils' own words, `prog: [...: ]<strerror>` with the error ending the
 * line, and `prog: cannot <verb> '<operand>'` with the operand quoted as they
 * quote it; and git's, npm's and node's leading `fatal:`, `error:`, `npm ERR!`,
 * `npm error` or `Error:`, in their own case and with the colon. Narrow on
 * purpose: a Bash result is read whether or not it is marked failed, and a
 * `cat` or `grep` of source would match anything looser.
 */
const FAILURE_LINE = [
  new RegExp(String.raw`^${PROG}: (?:.*: )?(?:command not found|No such file or directory|Permission denied|Operation not permitted|Read-only file system|Is a directory|Not a directory)$`),
  new RegExp(String.raw`^${PROG}: (?:failed to|cannot|can't|unable to) [^'‘"]*['‘"]`),
  /^(?:fatal:|error:|npm ERR! |npm error )/,
  /^Error: /,
];

/** What differs per run in a failure message, replaced so the same failure groups as one. */
const normalise = (line: string): string =>
  line
    .replace(/<\/?tool_use_error>/g, "")
    // The shell's working-directory file, path and all (Claude Code 2.1.316):
    // `<sandboxTmpDir>/cwd-<id>` under its sandbox, `<tmp>/claude-<id>-cwd`
    // outside it, `<id>` being 4 hex digits with a `-<suffix>` on some calls.
    // Before the sandbox rule, which would leave this file's name behind.
    .replace(/(?:\/[^\s/:'"‘’]+)*\/(?:cwd-[0-9a-f]{4}(?:-[^\s/:'"‘’]+)?|claude-[0-9a-f]{4}(?:-[^\s/:'"‘’]+)?-cwd)(?=[\s:'"‘’),]|$)/g, "<cwd-file>")
    .replace(/(?:\/[^\s/:'"‘’]+)*\/claude-eval-[A-Za-z0-9_]+/g, "<sandbox>")
    .replace(/(?:\/private)?\/tmp\/e-[A-Za-z0-9_]+/g, "<sandbox>")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/\bline \d+/g, "line N")
    .replace(/:\d+(?=[:\s),]|$)/g, ":N")
    .trim();

/** A trace's tool calls: per result, its tool's name, whether it was marked failed, and its text. */
type ToolCall = { readonly tool: string; readonly failed: boolean; readonly text: string };

/** A trace's tool calls, or the line that does not parse: an unread line is never a line with no failures. */
const toolCalls = (trace: string): { calls: ToolCall[] } | { badLine: number } => {
  const names = new Map<string, string>();
  const calls: ToolCall[] = [];
  const lines = trace.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return { badLine: i + 1 };
    }
    const e = (typeof entry === "object" && entry !== null ? entry : {}) as { type?: unknown; message?: { content?: unknown } };
    const content = Array.isArray(e.message?.content) ? (e.message.content as Record<string, unknown>[]) : [];
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      if (e.type === "assistant" && block["type"] === "tool_use" && typeof block["id"] === "string") {
        names.set(block["id"], typeof block["name"] === "string" ? block["name"] : "(unknown tool)");
      }
      if (e.type === "user" && block["type"] === "tool_result") {
        const body = block["content"];
        const text =
          typeof body === "string"
            ? body
            : Array.isArray(body)
              ? body.flatMap((part: unknown) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : [])).join("\n")
              : "";
        const id = block["tool_use_id"];
        calls.push({ tool: (typeof id === "string" ? names.get(id) : undefined) ?? "(unknown tool)", failed: block["is_error"] === true, text });
      }
    }
  }
  return { calls };
};

/**
 * A tool call's failure messages, normalised: from every Bash result, marked
 * failed or not, since a failure inside a pipeline exits 0, each line that
 * reads as a failure; from another tool's, only where marked failed. A result
 * marked failed with no line recognised says so, rather than counting as none.
 */
const failureMessages = (call: ToolCall): string[] => {
  if (call.tool !== "Bash" && !call.failed) return [];
  const lines = call.text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !/^Exit code \d+$/.test(line));
  const found = lines.filter((line) => FAILURE_LINE.some((re) => re.test(line)));
  const messages = found.length > 0 ? found : call.failed ? [call.tool === "Bash" || lines[0] === undefined ? "(marked failed; no message recognised)" : lines[0]] : [];
  return [...new Set(messages.map(normalise))];
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

/**
 * What stored runs show across sessions, with no model call (#1053): graders
 * stuck near 0% or 100%, graders whose judge's votes split, runs far from
 * their arm's median cost or turns, and the tool calls that failed, grouped
 * by message. Descriptive only: no verdict, no p.
 *
 * Runs count as `report` counts them: a run that errored or was not judged
 * is in no list, and the opening lines count each kind apart. A grader's row
 * pools its runs of one prompt, case and grader file over every session, arm
 * and prompt revision given; a grader whose file changed has a row per file.
 */
export const analyze = (runs: readonly StoredRun[]): string => {
  const records = runs.map((r) => r.record);
  const sessions = [...new Set(records.map((r) => r.session))];
  const counted = runs.filter((r) => measured(r.record));
  const apart = unmeasuredCounts(records);
  const lines = [
    "### Eval analysis",
    "",
    `- **Read:** ${sessions.length} session(s): ${sessions.join(", ")}`,
    `- **Runs:** ${records.length} run(s): ${counted.length} counted; left out ${apart.length === 0 ? "none" : apart.join(", ")} (in no list below)`,
  ];

  // One row per prompt, case, grader, grader file and rule.
  type Row = { prompt: PromptName; case: string; grader: string; hash: string | null; rule: GraderRule | undefined; runs: RunRecord[] };
  const rows = new Map<string, Row>();
  for (const { record: r } of counted) {
    for (const g of r.graders) {
      const key = JSON.stringify([r.prompt, r.case, g.name, g.hash, g.rule ?? null]);
      const row = rows.get(key) ?? { prompt: r.prompt, case: r.case, grader: g.name, hash: g.hash, rule: g.rule, runs: [] };
      row.runs.push(r);
      rows.set(key, row);
    }
  }
  const head = (row: Row): string =>
    `| ${row.prompt} | ${row.case} | ${graderLabel(row.grader, row.rule)} | ${row.hash === null ? "(not recorded)" : `\`${row.hash.slice(0, 12)}\``} |`;

  const rated = [...rows.values()].map((row) => ({ row, ...tally(row.runs, row.grader, row.rule) }));
  const judged = rated.filter((r) => r.n >= STUCK_MIN_RUNS);
  const few = rated.length - judged.length;
  const stuckTable = (list: typeof rated): string[] =>
    list.length === 0
      ? ["None."]
      : ["| Prompt | Case | Grader | File | Passed | Rate |", "| --- | --- | --- | --- | --- | --- |", ...list.map((r) => `${head(r.row)} ${r.passed}/${r.n} | ${percent(r.passed, r.n)} |`)];
  lines.push(
    "",
    "#### Stuck graders",
    "",
    `Over the runs each is counted over, as \`report\` counts them. ${few} grader${few === 1 ? "" : "s"} counted over too few runs (under ${STUCK_MIN_RUNS}) to call stuck.`,
    "",
    `**Cannot fall** (passed at most ${100 * STUCK}%: no use as a guard, which must be able to fall):`,
    "",
    ...stuckTable(judged.filter((r) => r.passed / r.n <= STUCK)),
    "",
    `**Cannot rise** (passed at least ${100 * (1 - STUCK)}%: no use as a primary, which must be able to rise; what a guard should look like):`,
    "",
    ...stuckTable(judged.filter((r) => r.passed / r.n >= 1 - STUCK)),
  );

  const splits = [...rows.values()]
    .map((row) => {
      const voted = row.runs.flatMap((r) => r.graders.filter((g) => g.name === row.grader && g.hash === row.hash && g.judgeVotes.length > 0));
      return { row, split: voted.filter((g) => new Set(g.judgeVotes).size > 1).length, of: voted.length };
    })
    .filter((s) => s.of > 0 && s.split / s.of >= SPLIT)
    .sort((a, b) => b.split / b.of - a.split / a.of);
  lines.push(
    "",
    "#### Split votes",
    "",
    `Graders whose judge's votes disagreed in at least ${100 * SPLIT}% of the rulings that have votes, most split first.`,
    "",
    ...(splits.length === 0
      ? ["None."]
      : ["| Prompt | Case | Grader | File | Split | Rulings with votes | Share |", "| --- | --- | --- | --- | --- | --- | --- |", ...splits.map((s) => `${head(s.row)} ${s.split} | ${s.of} | ${percent(s.split, s.of)} |`)]),
  );

  const groups = new Map<string, StoredRun[]>();
  for (const run of counted) {
    const key = JSON.stringify([run.record.session, run.record.case, run.record.arm]);
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const outliers: string[] = [];
  for (const group of groups.values()) {
    for (const [measure, value, show] of [
      ["turns", (r: RunRecord) => r.turns, (n: number) => String(n)],
      ["cost", (r: RunRecord) => r.costUsd, (n: number) => `$${n.toFixed(2)}`],
    ] as const) {
      const mid = median(group.map((run) => value(run.record)));
      if (mid <= 0) continue;
      for (const run of group) {
        const ratio = value(run.record) / mid;
        if (ratio <= OUTLIER && ratio >= 1 / OUTLIER) continue;
        const r = run.record;
        outliers.push(`| ${r.session} | ${r.case} | ${r.arm} | ${r.run} | ${measure} | ${show(value(r))} | ${show(mid)} | ${ratio.toFixed(1)}x | ${run.tracePath === undefined ? "(no trace)" : `\`${run.tracePath}\``} |`);
      }
    }
  }
  lines.push(
    "",
    "#### Outlier runs",
    "",
    `Counted runs whose cost or turns are more than ${OUTLIER} times, or less than 1/${OUTLIER} of, the median for the same session, case and arm.`,
    "",
    ...(outliers.length === 0
      ? ["None."]
      : ["| Session | Case | Arm | Run | Measure | Value | Median | Ratio | Trace |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |", ...outliers]),
  );

  const unread: string[] = [];
  let traced = 0;
  let total = 0;
  let failed = 0;
  const messages = new Map<string, { tools: Set<string>; calls: number; runs: Set<number> }>();
  for (const [index, run] of counted.entries()) {
    const r = run.record;
    const name = `${r.session} ${r.case}${r.arm === "" ? "" : `.${r.arm}`} run ${r.run}`;
    if (run.tracePath === undefined) {
      unread.push(`- ${name}: no trace kept`);
      continue;
    }
    if (run.trace === undefined) {
      unread.push(`- ${name}: no trace at \`${run.tracePath}\``);
      continue;
    }
    const read = toolCalls(run.trace);
    if ("badLine" in read) {
      unread.push(`- ${name}: line ${read.badLine} of \`${run.tracePath}\` does not parse`);
      continue;
    }
    traced += 1;
    for (const call of read.calls) {
      total += 1;
      if (call.failed) failed += 1;
      for (const message of failureMessages(call)) {
        const group = messages.get(message) ?? { tools: new Set(), calls: 0, runs: new Set() };
        group.tools.add(call.tool);
        group.calls += 1;
        group.runs.add(index);
        messages.set(message, group);
      }
    }
  }
  const sorted = [...messages.entries()].sort(([, a], [, b]) => b.runs.size - a.runs.size || b.calls - a.calls);
  const common = sorted.filter(([, g]) => g.runs.size >= RARE * traced);
  const rare = sorted.filter(([, g]) => g.runs.size < RARE * traced);
  const rareCalls = rare.reduce((n, [, g]) => n + g.calls, 0);
  lines.push(
    "",
    "#### Failed tool calls",
    "",
    `${failed} of ${total} tool calls were marked failed, over ${traced} traced runs. Messages are read line by line: from every Bash result, marked failed or not, and from another tool's only where marked failed; the sandbox path, the shell's working-directory file, line numbers and SHAs are replaced.`,
    "",
    ...(common.length === 0
      ? ["None."]
      : [
          "| Message | Tools | Calls | Runs |",
          "| --- | --- | --- | --- |",
          ...common.map(([message, g]) => `| \`${oneLine(message, 200).replaceAll("`", "'")}\` | ${[...g.tools].sort().join(", ")} | ${g.calls} | ${g.runs.size} |`),
        ]),
    ...(rare.length === 0
      ? []
      : ["", `${rare.length} more message${rare.length === 1 ? "" : "s"}, each seen in under ${100 * RARE}% of the ${traced} traced runs (${rareCalls} call${rareCalls === 1 ? "" : "s"}).`]),
    ...(unread.length === 0 ? [] : ["", `**${unread.length} run(s) not read**, so in no count above, never as runs with no failures:`, "", ...unread]),
  );
  return `${lines.join("\n")}\n`;
};

/** A prompt a pull request changes, by its blob at the merge-base and at the head. */
export interface PromptChange {
  readonly prompt: PromptName;
  readonly before: string;
  readonly after: string;
  /**
   * For a prompt with extraction rules (`EXTRACTION_FILES`), their blob at the
   * merge-base and at the head (#1008): a change to them alone is a change to
   * the prompt, and its comparison names both.
   */
  readonly extraction?: { readonly before: string; readonly after: string };
}

/** The line that waives the comparison for a change no eval can measure, with its reason. */
const WAIVER = /^Eval-Waiver:[ \t]*(\S.*)$/m;

/**
 * What a pull request that changes a prompt still owes (#718,
 * `evals/README.md`, *The protocol*, step 7): for each changed prompt, a
 * comparison in its body or a comment whose two sides ran the prompt's blob at
 * the merge-base and at the head, as `compare` prints them (`blob` and its
 * first 12 hex, before then after). A prompt the merge-base lacks is
 * compared from its off arm, whose blob is `absent` (`OFF_ARMS`). A comparison of other blobs is one of an
 * earlier revision of the change, and does not count. An `Eval-Waiver:` line
 * with a reason in the body stands for all of them; one in a comment does not,
 * since anyone who can comment could post it. Empty when nothing is owed.
 */
export const comparisonProblems = (
  changes: readonly PromptChange[],
  body: string,
  comments: readonly string[],
  mergeBase = "<merge-base>",
): string[] => {
  if (changes.length === 0) return [];
  if (WAIVER.test(body)) return [];
  const texts = [body, ...comments];
  return changes.flatMap((change) => {
    const heading = `### \`${change.prompt}\` comparison`;
    // Each side as `compare` prints it: its blob, then its extraction rules' where it has them.
    const found = texts.flatMap((text) =>
      text
        .split(heading)
        .slice(1)
        .map((block) =>
          [...(block.split(/^### /m)[0] ?? "").matchAll(/blob `([0-9a-f]{12}|absent)`(?:, extraction `([0-9a-f]{12})`)?/g)]
            .map((m) => `${m[1] ?? ""}${m[2] === undefined ? "" : ` (extraction ${m[2]})`}`)
            .slice(0, 2),
        ),
    );
    // A prompt the merge-base lacks is compared against its off arm (#863).
    const side = (blob: string, extraction: string | undefined): string =>
      `${blob}${extraction === undefined ? "" : ` (extraction ${extraction.slice(0, 12)})`}`;
    const want = [
      side(change.before === "" ? ABSENT_BLOB : change.before.slice(0, 12), change.extraction?.before),
      side(change.after.slice(0, 12), change.extraction?.after),
    ];
    if (found.some(([before, after]) => before === want[0] && after === want[1])) return [];
    const seen = found.length === 0 ? "none is in its body or comments" : `the one(s) there ran ${found.map((pair) => pair.join(" against ")).join("; ")}`;
    const what =
      change.before === ""
        ? `is new (absent at the merge-base, so its before side is its off arm, blob ${ABSENT_BLOB}; blob ${want[1]} at the head)`
        : change.before === change.after
          ? `is unchanged, but its extraction rules, ${EXTRACTION_FILES[change.prompt] ?? ""}, changed (${want[0]} at the merge-base, ${want[1]} at the head)`
          : `changed (blob ${want[0]} at the merge-base, ${want[1]} at the head)`;
    return [
      `${promptFile(change.prompt)} ${what}, and no comparison of those two is posted: ${seen}. Run \`node scripts/eval-prompts.ts ab ${change.prompt} ${mergeBase}\` under the protocol in evals/README.md and paste its comparison into the pull request, or add a line \`Eval-Waiver: <why no eval can measure this change>\` to its body.`,
    ];
  });
};

/**
 * The prompts a pull request changes, from each file's blob (`blobAt`, `""`
 * where absent) at its merge-base and its head: a prompt whose file changed,
 * or whose extraction rules did (#1008), which an `ab` measures as a change to
 * the prompt. A prompt the head lacks owes nothing.
 */
export const promptChanges = (blobAt: (commit: string, file: string) => string, mergeBase: string, head: string): PromptChange[] =>
  PROMPTS.flatMap((prompt) => {
    const rules = EXTRACTION_FILES[prompt];
    const change = { prompt, before: blobAt(mergeBase, promptFile(prompt)), after: blobAt(head, promptFile(prompt)) };
    const extraction = rules === undefined ? undefined : { before: blobAt(mergeBase, rules), after: blobAt(head, rules) };
    if (change.after === "") return [];
    if (change.before === change.after && (extraction === undefined || extraction.before === extraction.after)) return [];
    return [{ ...change, ...(extraction === undefined ? {} : { extraction }) }];
  });

/**
 * `check-comparison`, the CI check of a pull request (`prompt-evals.yml`):
 * which prompts it changes, from git, and whether its body and comments carry
 * the comparison each owes. Its input is the environment the step sets:
 * `GH_REPO`, `PR_NUMBER`, `BASE_SHA` and `HEAD_SHA`.
 */
const checkComparison = (root: string): never => {
  const env = (key: string): string => {
    const value = process.env[key] ?? "";
    if (value === "") {
      console.error(`::error::${key} is not set: the workflow step sets GH_REPO, PR_NUMBER, BASE_SHA and HEAD_SHA.`);
      process.exit(1);
    }
    return value;
  };
  const [repo, pr, base, head] = [env("GH_REPO"), env("PR_NUMBER"), env("BASE_SHA"), env("HEAD_SHA")];
  const mergeBase = git(root, ["merge-base", base, head]).trim();
  const blobAt = (commit: string, file: string): string => {
    try {
      return git(root, ["rev-parse", `${commit}:${file}`]).trim();
    } catch {
      return "";
    }
  };
  const changes = promptChanges(blobAt, mergeBase, head);
  if (changes.length === 0) {
    console.log(`No prompt with evals changed since ${mergeBase.slice(0, 12)}: nothing is owed.`);
    process.exit(0);
  }
  const gh = (args: readonly string[]): string => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const body = gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", ".body // \"\""]);
  const comments = [gh(["api", "--paginate", `repos/${repo}/issues/${pr}/comments`, "--jq", ".[].body"])];
  const problems = comparisonProblems(changes, body, comments, mergeBase.slice(0, 12));
  for (const problem of problems) console.log(`::error::${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`Each changed prompt (${changes.map((c) => c.prompt).join(", ")}) carries its comparison, or the change is waived.`);
  process.exit(0);
};

const USAGE = [
  "Usage:",
  "  node scripts/eval-prompts.ts <review|fix|skeptic> --model <model> --max-cost-usd <usd> [--judge-model <model>] [--runs <n>] [--case <glob>] [-j <n>] [--stage-only]",
  "  node scripts/eval-prompts.ts ab <review|fix|skeptic> <ref> --model <model> --max-cost-usd <usd> [same options]",
  "  node scripts/eval-prompts.ts noise <review|fix|skeptic> --model <model> --max-cost-usd <usd> [same options]",
  "  node scripts/eval-prompts.ts controls <review|fix> --model <model> --max-cost-usd <usd> [--judge-model <model>] [--runs <n>] [--case <glob>] [-j <n>] [--stage-only]",
  "  node scripts/eval-prompts.ts check-comparison   (CI: GH_REPO, PR_NUMBER, BASE_SHA and HEAD_SHA from the environment)",
  "  node scripts/eval-prompts.ts report <run-dir>",
  "  node scripts/eval-prompts.ts compare <ab-or-noise-run-dir> [--primary <case>/<grader>]... [--guard <case>/<grader>]... [--pool <name>:<case>/<grader>,...]...",
  "  node scripts/eval-prompts.ts compare --before <run-dir>[#<arm>]... --after <run-dir>[#<arm>]... [--primary ...]... [--guard ...]... [--pool ...]...",
  "  node scripts/eval-prompts.ts analyze <run-dir> [<run-dir>...]",
  "  node scripts/eval-prompts.ts regrade <run-dir> --model <model> --max-cost-usd <usd> [--judge-model <model>] [--case <glob>] [-j <n>] [--stage-only]",
].join("\n");

const refuse = (why: string): never => {
  console.error(`${why}\n\n${USAGE}`);
  process.exit(1);
};

/**
 * A `--case` glob, `*` and `?` only, matched against the whole case name; or
 * several, comma-separated, so one `ab` session holds a primary's case and its
 * guards'.
 */
const globMatcher = (globs: string): ((name: string) => boolean) => {
  const patterns = globs
    .split(",")
    .map((glob) => new RegExp(`^${glob.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`));
  return (name) => patterns.some((pattern) => pattern.test(name));
};

/**
 * Where run directories are kept: `EVAL_RUNS_DIR`, else the user's cache. Not
 * the checkout, whose `evals/` the layout test reads, and not `/tmp`, which
 * is cleared.
 */
const runsRoot = (): string =>
  process.env["EVAL_RUNS_DIR"] ?? path.join(process.env["XDG_CACHE_HOME"] ?? path.join(os.homedir(), ".cache"), "agent-workflows", "evals");

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;

const realOr = (dir: string): string => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
};

/**
 * The sandbox the tool kept for a run, from its trace path: the directory the
 * tool made with `mkdtemp`, which is `claude-eval-*` under the temp dir, or on
 * macOS `e-*` under `/tmp` (Claude Code 2.1.316 shortens it there). The tool
 * names it by its real path, so on macOS it is under `/private/tmp`.
 * `undefined` where the trace is in no such directory.
 */
export const sandboxOf = (trace: string, platform: NodeJS.Platform = process.platform, tmp: string = os.tmpdir()): string | undefined => {
  const [base, prefix] = platform === "darwin" ? ["/tmp", "e-"] : [tmp, "claude-eval-"];
  const bases = new Set([base, realOr(base)]);
  for (let up = path.dirname(trace); up !== path.dirname(up); up = path.dirname(up)) {
    if (path.basename(up).startsWith(prefix) && bases.has(path.dirname(up))) return up;
  }
  return undefined;
};

/**
 * Removes a kept sandbox, and says so where it cannot. With `--keep-temp` the
 * tool seals it: its root is left read-only (0500) and the `sealed/` directory
 * holding the run's home and tmp at mode 000, so a plain recursive remove fails
 * with EACCES. Every directory is opened (0700) before it is read, which its
 * owner may do whatever its mode. A removal that still fails is a warning
 * naming the path, not the end of the run: the traces are already copied.
 */
export const removeSandbox = (sandbox: string): boolean => {
  try {
    const open = (dir: string): void => {
      fs.chmodSync(dir, 0o700);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) open(path.join(dir, entry.name));
      }
    };
    open(sandbox);
    fs.rmSync(sandbox, { recursive: true, force: true });
    return true;
  } catch (error) {
    console.log(`::warning::Could not remove the kept sandbox ${sandbox}: ${error instanceof Error ? error.message : String(error)}. Remove it by hand.`);
    return false;
  }
};

/**
 * Keeps what the tool would delete: each run's trace, copied from its sandbox
 * (kept by `--keep-temp`) into `traces/<case>/<run>.jsonl`, after which the
 * sandbox is removed; then every run as a record in `runs.json`.
 */
const persistRuns = (dir: string): void => {
  const meta = readJson<StageMeta>(path.join(dir, "stage.json"));
  const result = readJson<EvalResult>(path.join(dir, "result.json"));
  const sandboxes = new Set<string>();
  const copied = new Map<string, string>();
  for (const c of result.cases) {
    (c.arms.with ?? []).forEach((run, i) => {
      const from = run.tracePath;
      if (from === undefined || from === "" || !fs.existsSync(from)) return;
      const rel = path.join("traces", c.name, `${i + 1}.jsonl`);
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.copyFileSync(from, path.join(dir, rel));
      copied.set(`${c.name}\n${i + 1}`, rel);
      const sandbox = sandboxOf(from);
      if (sandbox !== undefined) sandboxes.add(sandbox);
    });
  }
  for (const sandbox of sandboxes) removeSandbox(sandbox);
  const records = runRecords(meta, result, path.basename(dir), (name, run) => copied.get(`${name}\n${run}`) ?? null);
  fs.writeFileSync(path.join(dir, "runs.json"), `${JSON.stringify(records, null, 2)}\n`);
  const runs = result.cases.reduce((n, c) => n + (c.arms.with?.length ?? 0), 0);
  console.log(`Kept ${runs} run(s) in ${path.join(dir, "runs.json")}, ${copied.size} with its trace.`);
};

/**
 * A run directory's records: its `runs.json`, or, for one made before it was
 * written, read off its result. A record written before #1051 has no
 * `skippedPaidGraders`, which is read then off the `result.json` beside it.
 */
const loadRecords = (dir: string): RunRecord[] => {
  const file = path.join(dir, "runs.json");
  const fromResult = (): RunRecord[] =>
    runRecords(readJson<StageMeta>(path.join(dir, "stage.json")), readJson<EvalResult>(path.join(dir, "result.json")), path.basename(dir));
  if (!fs.existsSync(file)) return fromResult();
  const records = readJson<RunRecord[]>(file);
  if (records.every((r) => r.skippedPaidGraders !== undefined) || !fs.existsSync(path.join(dir, "result.json"))) return records;
  const key = (r: RunRecord): string => `${r.case}\n${r.arm}\n${r.run}`;
  const skipped = new Map(fromResult().map((r) => [key(r), r.skippedPaidGraders === true]));
  return records.map((r) => (r.skippedPaidGraders === undefined ? { ...r, skippedPaidGraders: skipped.get(key(r)) === true } : r));
};

/**
 * Refuses a regrade's directory (#1054): its rulings were judged again after
 * a grader changed, on outcomes already seen, so they stand in no comparison.
 */
const refuseRegrade = (dir: string): void => {
  const file = path.join(dir, "stage.json");
  if (fs.existsSync(file) && readJson<StageMeta>(file).regrade !== undefined) {
    throw new Error(
      `${dir} is a regrade: regraded rulings are for checking graders only, and stand in no comparison, since a wording chosen after seeing the outcomes and tested on them is what the protocol's declare-first rule forbids. Compare the runs themselves, under the graders they ran.`,
    );
  }
};

/** One side's records, from `<dir>` or `<dir>#<arm>`; a run of two arms needs its arm named. */
const sideRecords = (spec: string): RunRecord[] => {
  const hash = spec.lastIndexOf("#");
  const [dir, arm] = hash === -1 ? [spec, undefined] : [spec.slice(0, hash), spec.slice(hash + 1)];
  refuseRegrade(dir);
  const records = loadRecords(dir);
  const arms = [...new Set(records.map((r) => r.arm))];
  if (arm === undefined) {
    if (arms.length > 1) throw new Error(`${dir} has arms ${arms.join(" and ")}: name one, as ${dir}#${arms[0] ?? ""}.`);
    return records;
  }
  if (!arms.includes(arm)) throw new Error(`${dir} has no arm ${arm}${arms.length > 0 ? ` (it has ${arms.join(", ")})` : ""}.`);
  return records.filter((r) => r.arm === arm);
};

/** A two-arm run's own comparison: `before` against `after`, or `a` against `b`. */
const armsComparison = (dir: string, options: CompareOptions): string => {
  refuseRegrade(dir);
  const meta = readJson<StageMeta>(path.join(dir, "stage.json"));
  const arms = Object.keys(meta.arms ?? {});
  if (arms.length !== 2) throw new Error(`${dir} is a run of one arm: compare it with another, as --before ${dir} --after <run-dir>.`);
  const [first, second] = arms as [string, string];
  const records = loadRecords(dir);
  return compare(
    records.filter((r) => r.arm === first),
    records.filter((r) => r.arm === second),
    { ...options, labels: { before: first, after: second } },
  );
};

const printReport = (dir: string): void => {
  const meta = readJson<StageMeta>(path.join(dir, "stage.json"));
  const result = readJson<EvalResult>(path.join(dir, "result.json"));
  let text = report(meta, result, dir);
  // A regrade's report carries no comparison (#1054): it is for checking graders only.
  if (meta.regrade === undefined && Object.keys(meta.arms ?? {}).length === 2) {
    try {
      text += `\n${armsComparison(dir, {})}`;
    } catch (error) {
      text += `\n**No comparison:** ${error instanceof Error ? error.message : String(error)}\n`;
    }
  }
  fs.writeFileSync(path.join(dir, "report.md"), text);
  console.log(`\n${text}\nWritten to ${path.join(dir, "report.md")}.`);
};

/** `compare`'s arguments: one two-arm run directory, or `--before` and `--after` sides; and the declared graders. */
const runCompare = (args: readonly string[]): void => {
  const before: string[] = [];
  const after: string[] = [];
  const primary: string[] = [];
  const guards: string[] = [];
  const poolSpecs: string[] = [];
  const positional: string[] = [];
  const lists: Record<string, string[]> = { "--before": before, "--after": after, "--primary": primary, "--guard": guards, "--pool": poolSpecs };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const list = lists[arg];
    if (list !== undefined && args[i + 1] !== undefined) list.push(args[++i] ?? "");
    else if (!arg.startsWith("-")) positional.push(arg);
    else refuse(`Refusing \`${arg}\`.`);
  }
  const pools = poolSpecs.map((spec): Pool => {
    const colon = spec.indexOf(":");
    const members = spec.slice(colon + 1).split(",");
    if (colon < 1 || members.some((m) => !/^[^/]+\/[^/]+$/.test(m))) refuse(`Refusing \`--pool ${spec}\`: name a pool as <name>:<case>/<grader>,<case>/<grader>,...`);
    return { name: spec.slice(0, colon), members };
  });
  if (new Set(pools.map((p) => p.name)).size !== pools.length) refuse("Two pools share a name: name each pool once.");
  const options: CompareOptions = { primary, guards, ...(pools.length === 0 ? {} : { pools }) };
  let text: string;
  try {
    if (positional.length === 1 && before.length === 0 && after.length === 0) {
      text = armsComparison(positional[0] ?? "", options);
    } else if (positional.length === 0 && before.length > 0 && after.length > 0) {
      // A directory named twice is one session, not two to pool.
      text = compare([...new Set(before)].flatMap(sideRecords), [...new Set(after)].flatMap(sideRecords), options);
    } else {
      return refuse("`compare` takes one run directory of two arms, or `--before` and `--after` run directories.");
    }
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  console.log(text);
};

/**
 * `analyze`: every run of each run directory named, pooled, with its trace
 * where one was kept, as Markdown on stdout. It writes nothing. A run of the
 * controls is refused: its graders are meant to pass or fail, and its report
 * already sets each ruling against what it should be.
 */
const runAnalyze = (args: readonly string[]): void => {
  if (args.length === 0) refuse("`analyze` takes one or more run directories, each one a run of cases printed.");
  const flag = args.find((arg) => arg.startsWith("-"));
  if (flag !== undefined) refuse(`Refusing \`${flag}\`: \`analyze\` takes only run directories.`);
  const runs: StoredRun[] = [];
  // A directory named twice is one session, not two to pool.
  for (const dir of [...new Set(args)]) {
    const stageFile = path.join(dir, "stage.json");
    if (!fs.existsSync(stageFile) || !(fs.existsSync(path.join(dir, "runs.json")) || fs.existsSync(path.join(dir, "result.json")))) {
      refuse(`${dir} is not a run directory (it has no stage.json beside a runs.json or result.json): pass a directory a run of cases printed.`);
    }
    let records: RunRecord[] = [];
    try {
      if (readJson<StageMeta>(stageFile).controls !== undefined) {
        refuse(`${dir} is a run of the controls, whose graders are meant to pass or fail, and whose report already checks each ruling: pass a run of cases (\`<prompt>\`, \`ab\` or \`noise\`).`);
      }
      if (readJson<StageMeta>(stageFile).regrade !== undefined) {
        refuse(`${dir} is a regrade, whose rulings are for checking graders only, and which judged runs of its source again: pooled with that source, it would count the same runs twice. Pass a run of cases (\`<prompt>\`, \`ab\` or \`noise\`).`);
      }
      records = loadRecords(dir);
    } catch (error) {
      refuse(`${dir} could not be read as a run directory (${error instanceof Error ? error.message : String(error)}): pass a directory a run of cases printed.`);
    }
    for (const record of records) {
      if (record.trace === null) {
        runs.push({ record });
        continue;
      }
      const tracePath = path.join(dir, record.trace);
      let trace: string | undefined;
      try {
        trace = fs.readFileSync(tracePath, "utf8");
      } catch {
        trace = undefined;
      }
      runs.push({ record, tracePath, ...(trace === undefined ? {} : { trace }) });
    }
  }
  console.log(analyze(runs));
};

/**
 * The judge a run names where `--judge-model` names none (#1009). Chosen on
 * the controls of the fix and review suites, three passes each, 2026-12-17:
 * Sonnet ruled every control as expected but one text under one grader, which
 * the clean cases' 01 was reworded for; Haiku, the tool's own default, missed
 * on four graders and split more votes. A comparison holds only between runs
 * of one judge, so the script always names it, and the result records it.
 */
export const DEFAULT_JUDGE_MODEL = "claude-sonnet-5-5";

/** The options every command that runs cases takes. */
interface RunOptions {
  readonly model: string;
  /** The model that judges every `llm` grader: `--judge-model`, or `DEFAULT_JUDGE_MODEL`. */
  readonly judgeModel: string;
  readonly ceiling: string;
  readonly runs?: string;
  readonly glob?: string;
  readonly concurrency?: string;
  readonly stageOnly: boolean;
}

const parseRunOptions = (args: readonly string[]): RunOptions => {
  const options = new Map<string, string>();
  let stageOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const key = arg === "-j" ? "--concurrency" : arg;
    if (arg === "--stage-only") {
      stageOnly = true;
    } else if (["--model", "--judge-model", "--max-cost-usd", "--runs", "--case", "--concurrency"].includes(key) && args[i + 1] !== undefined) {
      options.set(key, args[++i] ?? "");
    } else {
      refuse(`Refusing \`${arg}\`.`);
    }
  }
  // Both required: a report says which model it measured, and a before and an
  // after are only comparable at the same one; and an agent run has no cost
  // bound of its own beyond its turns.
  const model = options.get("--model") ?? refuse("Name the model: `--model`, the same for a before run and an after run.");
  const ceiling = options.get("--max-cost-usd") ?? refuse("Set a cost ceiling: `--max-cost-usd`.");
  const runs = options.get("--runs");
  const glob = options.get("--case");
  const concurrency = options.get("--concurrency");
  return {
    model,
    judgeModel: options.get("--judge-model") ?? DEFAULT_JUDGE_MODEL,
    ceiling,
    stageOnly,
    ...(runs === undefined ? {} : { runs }),
    ...(glob === undefined ? {} : { glob }),
    ...(concurrency === undefined ? {} : { concurrency }),
  };
};

/**
 * Starts one session of `claude plugin eval` on a staged suite in `out`, and
 * exits 1 where it wrote no result. Its scaffold is this repository's, written
 * by this script: `evals/checkout.sh`, or for a control or a regrade a copy of
 * its text.
 */
const runTool = (
  out: string,
  opts: RunOptions,
  how: { readonly keepTemp: boolean; readonly tools: readonly string[]; readonly runs?: string },
): ReturnType<typeof spawnSync> => {
  const args = [
    "plugin", "eval", out,
    "--scaffold", "--trust-plugin",
    // No plugin is under test, so no without-plugin arm; and the report stays
    // on this machine rather than being published.
    "--ablation", "none", "--no-publish",
    // A case below full marks is the finding, not a failure of the command.
    "--threshold", "0",
    "--model", opts.model,
    "--judge-model", opts.judgeModel,
    "--max-cost-usd", opts.ceiling,
    "--json", path.join(out, "result.json"),
    // The tool's own results beside ours, in the run directory.
    "--output-dir", path.join(out, "tool"),
    ...(how.keepTemp ? ["--keep-temp"] : []),
    ...(how.tools.length === 0 ? [] : ["--allow-tools", ...how.tools]),
    ...(how.runs === undefined ? [] : ["--runs", how.runs]),
    ...(opts.concurrency === undefined ? [] : ["--concurrency", opts.concurrency]),
  ];
  console.log(`claude ${args.join(" ")}`);
  // The five-minute prompt cache (#1052): a run takes minutes, and a one-hour
  // write costs 2x the input price where a five-minute one costs 1.25x. Set
  // over whatever the shell holds, so a session's cost does not depend on it.
  const run = spawnSync("claude", args, { cwd: out, stdio: "inherit", env: { ...process.env, CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } });
  if (!fs.existsSync(path.join(out, "result.json"))) {
    console.error(`claude plugin eval wrote no result (exit ${run.status ?? run.signal}). The stage is kept in ${out}.`);
    process.exit(1);
  }
  return run;
};

/** Stages the arms, runs them in one session of the tool, keeps every run, and prints the report. */
const runCases = (root: string, prompt: PromptName, mode: string, opts: RunOptions, arms?: readonly Arm[]): never => {
  // A stage alone is not a run: it goes to the temp dir, and nothing is kept.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const parent = opts.stageOnly ? os.tmpdir() : runsRoot();
  fs.mkdirSync(parent, { recursive: true });
  const out = fs.mkdtempSync(path.join(parent, opts.stageOnly ? `prompt-evals-${prompt}-` : `${stamp}-${mode}-${prompt}-`));
  const controls = mode === "controls";
  const only = opts.glob === undefined ? undefined : globMatcher(opts.glob);
  try {
    const meta = controls ? stageControls(root, prompt, out, only) : stage(root, prompt, out, only, arms);
    console.log(`Staged ${meta.cases.length} ${prompt} ${controls ? "control" : "case"}(s) in ${out}.`);
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
  }
  if (opts.stageOnly) process.exit(0);

  // A control's graders read its text from the sandbox: no checkout, and no
  // tool to grant.
  const tools = controls ? [] : readSuite(root, prompt).execution.allowed_tools.filter((tool) => GATED_TOOLS.has(tool));
  const runs = opts.runs ?? (controls ? "1" : undefined);
  // Without `--keep-temp` the tool deletes each run's sandbox, and its
  // trace.jsonl with it; persistRuns copies the trace out and removes the sandbox.
  const run = runTool(out, opts, { keepTemp: !controls, tools, ...(runs === undefined ? {} : { runs }) });
  persistRuns(out);
  printReport(out);
  // 2 is the cost ceiling, whose partial report is printed above.
  if (run.status === 2) process.exit(2);
  // A control the judge ruled against, on the control's own text, is a grader
  // to fix: say so in the status too. A void ruling is in the report, not here.
  if (controls) {
    const rows = controlRows(readJson<StageMeta>(path.join(out, "stage.json")), readJson<EvalResult>(path.join(out, "result.json")));
    process.exit(rows.some((row) => row.status === "differs") ? 1 : 0);
  }
  process.exit(0);
};

/**
 * `regrade <run-dir>` (#1054): stages the source's completed runs for the
 * graders that changed since (`stageRegrade`), into a run directory of its
 * own, judges them in one session, and prints the report. Where nothing
 * differs, or nothing can be staged, it says so and starts no tool. It takes
 * no `--runs`: each staged run is read once.
 */
const runRegrade = (root: string, args: readonly string[]): never => {
  const [source, ...rest] = args;
  if (source === undefined || source.startsWith("-")) refuse("`regrade` takes the run directory of a plain, `ab` or `noise` run.");
  const opts = parseRunOptions(rest);
  if (opts.runs !== undefined) refuse("`regrade` takes no `--runs`: each staged run is judged once.");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const parent = opts.stageOnly ? os.tmpdir() : runsRoot();
  fs.mkdirSync(parent, { recursive: true });
  // Named for the source's prompt, where it can be read; a source that is not a run directory is refused below.
  let prompt = "";
  try {
    prompt = readJson<StageMeta>(path.join(source as string, "stage.json")).prompt;
  } catch {
    prompt = "unknown";
  }
  const out = fs.mkdtempSync(path.join(parent, opts.stageOnly ? `prompt-evals-regrade-${prompt}-` : `${stamp}-regrade-${prompt}-`));
  let meta: StageMeta | undefined;
  try {
    meta = stageRegrade(root, source as string, out, opts.glob === undefined ? undefined : globMatcher(opts.glob));
  } catch (error) {
    fs.rmSync(out, { recursive: true, force: true });
    refuse(error instanceof Error ? error.message : String(error));
  }
  const regrade = (meta as StageMeta).regrade as RegradeMeta;
  const notJudged = regrade.notJudged.length === 0 ? "" : `\n\nNot judged:\n${regrade.notJudged.join("\n")}`;
  if (regrade.graders.length === 0 || regrade.runs.length === 0) {
    fs.rmSync(out, { recursive: true, force: true });
    console.log(
      regrade.graders.length === 0
        ? `No \`llm\` grader of ${source} differs from the one it was graded with, and none was added since: there is nothing to judge again.${notJudged}`
        : `The graders that differ (${regrade.graders.join(", ")}) can be judged on none of the runs of ${source}: there is nothing to judge again.${notJudged}`,
    );
    process.exit(0);
  }
  console.log(`Staged ${regrade.runs.length} run(s) of ${source} for ${regrade.graders.join(", ")} in ${out}.${notJudged}`);
  if (opts.stageOnly) process.exit(0);
  const run = runTool(out, opts, { keepTemp: false, tools: [], runs: "1" });
  printReport(out);
  process.exit(run.status === 2 ? 2 : 0);
};

const promptArg = (value: string | undefined): PromptName =>
  PROMPTS.includes(value as PromptName) ? (value as PromptName) : refuse(`Name a prompt: ${PROMPTS.join(" or ")}.`);

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(import.meta.dirname, "..");
  const [first, ...rest] = process.argv.slice(2);
  if (first === "report") {
    if (rest.length !== 1 || rest[0] === undefined) refuse("`report` takes the run directory a run printed.");
    printReport(rest[0] as string);
    process.exit(0);
  }
  if (first === "compare") {
    runCompare(rest);
    process.exit(0);
  }
  if (first === "analyze") {
    runAnalyze(rest);
    process.exit(0);
  }
  if (first === "regrade") {
    runRegrade(root, rest);
  }
  if (first === "check-comparison") {
    if (rest.length > 0) refuse("`check-comparison` takes no arguments: its input is the environment.");
    checkComparison(root);
  }
  if (first === "controls") {
    runCases(root, promptArg(rest[0]), "controls", parseRunOptions(rest.slice(1)));
  }
  if (first === "ab") {
    const prompt = promptArg(rest[0]);
    const ref = rest[1];
    if (ref === undefined || ref.startsWith("-")) refuse("`ab` takes the git ref of the prompt to compare against: the before arm.");
    let arms: Arm[] = [];
    try {
      arms = abArms(root, prompt, ref as string);
    } catch (error) {
      refuse(`Cannot read ${promptFile(prompt)} at ${ref}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (arms[0]?.revision.blob === arms[1]?.revision.blob && arms[0]?.revision.extraction === arms[1]?.revision.extraction) {
      console.log(`::warning::${promptFile(prompt)}${EXTRACTION_FILES[prompt] === undefined ? "" : ` and ${EXTRACTION_FILES[prompt]}`} are the same at ${ref} and in the working tree: this is a noise run.`);
    }
    runCases(root, prompt, "ab", parseRunOptions(rest.slice(2)), arms);
  }
  if (first === "noise") {
    const prompt = promptArg(rest[0]);
    const template = fs.readFileSync(path.join(root, promptFile(prompt)), "utf8");
    const revision = promptRevision(root, prompt);
    runCases(root, prompt, "noise", parseRunOptions(rest.slice(1)), [
      { name: "a", template, revision },
      { name: "b", template, revision },
    ]);
  }
  runCases(root, promptArg(first), "run", parseRunOptions(rest));
}
