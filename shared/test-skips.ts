/**
 * The unconditional test skips at the publish seam (#891): a line an agent's
 * commits add to a test file that turns a test off whatever the run, which is
 * how a test that cannot pass is made to stop failing without anyone deciding
 * it should. The bundle check (`shared/bundle.ts`) runs it on every line the
 * commits add, before the first write.
 *
 * **Statement-level and unconditional only.** A skip that names its condition
 * (`it.skipIf(cond)`, `describe.runIf(cond)`, Playwright's `test.skip(cond,
 * "why")`, `@pytest.mark.skipif(...)`,
 * `@unittest.skipIf(...)`, `#[cfg_attr(cond, ignore)]`, a Go `t.Skip` inside an
 * `if`) is a decision the code states, and is left to the review. There is no
 * inline ignore comment and no path exemption: either would be written by
 * whoever wrote the skip, which here is the agent.
 *
 * Text is read as `visible` reads it, so a skip split by invisible characters
 * is read whole.
 */
import { visible } from "./clean.js";

/** One skip found: the file, its line in the file as the commit leaves it, and the pattern, as the refusal names it. */
export interface Skip {
  readonly path: string;
  readonly line: number;
  readonly pattern: string;
}

type Language = "js" | "python" | "go" | "rust";

/** The language a file is read as, by its name, where it is one these rules know. */
const languageOf = (file: string): Language | undefined => {
  if (/\.[cm]?[jt]sx?$/.test(file)) return "js";
  if (/\.py$/.test(file)) return "python";
  if (/_test\.go$/.test(file)) return "go";
  if (/\.rs$/.test(file)) return "rust";
  return undefined;
};

/** A directory a test suite is kept under. */
const TEST_DIRECTORY = /(?:^|\/)(?:__tests__|tests?|spec|e2e)\//;

/**
 * Whether `file` is a test file: one named or kept as each language's runners
 * find tests. Go's `_test.go` is a test file wherever it is; every Rust file
 * is, since Rust keeps its unit tests beside the code they test and
 * `#[ignore]` means nothing outside a test.
 */
export const isTestFile = (file: string): boolean => {
  const name = file.slice(file.lastIndexOf("/") + 1);
  switch (languageOf(file)) {
    case "js":
      return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name) || TEST_DIRECTORY.test(file);
    case "python":
      return /^test_.*\.py$/.test(name) || /_test\.py$/.test(name) || name === "conftest.py" || TEST_DIRECTORY.test(file);
    case "go":
    case "rust":
      return true;
    default:
      return false;
  }
};

/** One rule: what it matches on a line, and whether its call's arguments decide it. */
interface Rule {
  readonly language: Language;
  readonly pattern: RegExp;
  /** The pattern as a refusal names it, where it is not the text matched. */
  readonly name?: string;
  /**
   * Whether the call's arguments decide it: a test's `.skip(` or `.fixme(`,
   * which Playwright also takes as a condition (`test.skip(isMobile, "why")`).
   */
  readonly declares?: true;
}

const RULES: readonly Rule[] = [
  // `test.describe.skip(`, `describe.skip.each`: a statement that opens with a
  // skipped suite, which no runner takes a condition for. `.skipIf(` is not
  // `.skip` followed by `(`.
  { language: "js", pattern: /^\s*(?:[\w$]+\.)*(?:describe|context|suite)\.skip(?=\s*[(.`])/ },
  { language: "js", pattern: /^\s*(?:[\w$]+\.)*describe\.fixme(?=\s*[(.`])/ },
  // `it.skip(`, `test.fixme(`: a skipped test where the call declares one, or
  // skips the test it is in unconditionally; see `declaresSkip`.
  { language: "js", pattern: /^\s*(?:[\w$]+\.)*(?:it|test)\.(?:skip|fixme)(?=\s*[(.`])/, declares: true },
  { language: "js", pattern: /^\s*x(?:it|test|describe)(?=\s*[(.`])/ },
  // A condition that is always true is no condition.
  { language: "js", pattern: /\.skipIf\s*\(\s*true\s*\)/, name: "skipIf(true)" },
  // `@pytest.mark.skip`, bare or called, and never `skipif`, which `\b` keeps out.
  { language: "python", pattern: /^\s*@(?:pytest\.)?mark\.skip\b/ },
  { language: "python", pattern: /^\s*pytestmark\s*=.*\bpytest\.mark\.skip\b/, name: "pytestmark = pytest.mark.skip" },
  { language: "python", pattern: /^\s*@unittest\.skip\b/ },
  { language: "go", pattern: /^\s*\w+\.(?:Skip|Skipf|SkipNow)(?=\s*\()/ },
  { language: "rust", pattern: /^\s*#\[\s*ignore\b/, name: "#[ignore]" },
];

/** An argument that is a function: `async`, `function`, `(a, b) =>` or `a =>`. */
const FUNCTION = /^(?:async\b|function\b|\([^()]*\)\s*=>|[\w$]+\s*=>)/;

/**
 * The arguments `text` holds after a call's `(`, each trimmed, as far as it
 * goes: those a top-level comma or the closing `)` ended, what of the next
 * one it has begun, and whether the call closed. Strings are skipped over
 * whole, so a comma or a bracket in one counts for nothing.
 */
const argumentsOf = (text: string): { readonly args: readonly string[]; readonly partial: string; readonly closed: boolean } => {
  const args: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (quote !== undefined) {
      current += c;
      if (c === "\\") {
        current += text.charAt(i + 1);
        i += 1;
      } else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth += 1;
    else if (")]}".includes(c)) {
      if (depth === 0) {
        // A trailing comma leaves an empty last argument, which is none.
        if (current.trim() !== "" || args.length === 0) args.push(current.trim());
        return { args: args.filter((arg) => arg !== ""), partial: "", closed: true };
      }
      depth -= 1;
    } else if (c === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      continue;
    }
    current += c;
  }
  return { args, partial: current.trim(), closed: false };
};

/**
 * Whether a test's `.skip` or `.fixme`, followed by `rest` (what comes after
 * the name), skips unconditionally: `undefined` where `rest` ends before that
 * can be told.
 *
 * It does where the call declares a test (`it.skip("works", () => {})`,
 * `it.skip(title, () => {})`, `it.skip.each`, `` it.skip`...` ``): a string
 * first, or a function second. It does where it skips the test it is in with
 * no condition (`test.skip()`) or one always true (`test.skip(true, "why")`).
 * It does not where the first argument is anything else, which is
 * Playwright's condition (`test.skip(browserName === "webkit", "why")`), or
 * its callback computing one (`test.fixme(({ isMobile }) => isMobile)`): a
 * skip that names its condition is the review's to judge.
 */
const declaresSkip = (rest: string): boolean | undefined => {
  const opened = /^\s*(.)/s.exec(rest)?.[1];
  if (opened === undefined) return undefined;
  if (opened !== "(") return true;
  const { args, partial, closed } = argumentsOf(rest.slice(rest.indexOf("(") + 1));
  const first = args[0];
  if (first === undefined) return closed ? true : /^["'`]/.test(partial) ? true : undefined;
  if (/^["'`]/.test(first) || first === "true") return true;
  const second = args[1] ?? partial;
  if (second === "") return closed ? false : undefined;
  return FUNCTION.test(second);
};

/** A Go line that opens a block only some runs enter. */
const GO_CONDITION = /^\s*(?:\}\s*)?(?:if|else|for|switch|select|case|default)\b/;

/**
 * Whether the Go statement at `line` (from 1) of `text` runs on every run of
 * the function holding it: whether the nearest line above it that is
 * indented less, gofmt's block, opens no condition. A statement with nothing
 * above it to read is taken as unconditional.
 */
const unconditionalInGo = (text: string, line: number): boolean => {
  const lines = text.split("\n");
  const indent = (row: string): number => /^\s*/.exec(row)?.[0].length ?? 0;
  const own = indent(lines[line - 1] ?? "");
  for (let i = line - 2; i >= 0; i -= 1) {
    const row = lines[i] ?? "";
    const trimmed = row.trim();
    if (trimmed === "" || trimmed.startsWith("//")) continue;
    if (indent(row) < own) return !GO_CONDITION.test(row);
  }
  return true;
};

/**
 * Whether a file moved from `from` to `to` was read by the same rules before
 * as after: a test file both times, in the one language.
 */
const readAlike = (from: string, to: string): boolean => isTestFile(from) && languageOf(from) === languageOf(to);

/**
 * The unconditional skips among `lines`, the lines a commit adds to `path`,
 * each numbered in the file as that commit leaves it. `read` gives that whole
 * file, and is called where a Go skip needs the block around it, since the
 * lines a commit adds may not include the `if` it sits in. Nothing where
 * `path` is not a test file.
 *
 * `from` is the path a commit renamed `path` from. A rename adds none of the
 * lines it moves, so where `from` was not read as `path` is (no test file, or
 * another language), every line of the file is read as added: otherwise a
 * skip written outside a test file, and moved into one, is never read.
 */
export const findSkips = async (
  path: string,
  lines: readonly { readonly line: number; readonly text: string }[],
  read: () => Promise<string>,
  from?: string,
): Promise<readonly Skip[]> => {
  if (!isTestFile(path)) return [];
  const language = languageOf(path);
  const rules = RULES.filter((rule) => rule.language === language);
  const found: Skip[] = [];
  let file: string | undefined;
  const whole = async (): Promise<string> => (file ??= visible(await read()));
  const added = from === undefined || readAlike(from, path) ? lines : (await whole()).split("\n").map((text, i) => ({ line: i + 1, text }));
  for (const { line, text } of added) {
    const seen = visible(text);
    for (const rule of rules) {
      const match = rule.pattern.exec(seen);
      if (match === null) continue;
      if (language === "go") {
        if (!unconditionalInGo(await whole(), line)) continue;
      }
      if (rule.declares === true) {
        // The arguments may go on below this line: read on into the file.
        const rest = seen.slice(match.index + match[0].length);
        const decided = declaresSkip(rest) ?? declaresSkip(`${rest}\n${(await whole()).split("\n").slice(line).join("\n")}`);
        if (decided !== true) continue;
      }
      found.push({ path, line, pattern: rule.name ?? `${match[0].trim()}${language === "go" || language === "js" ? "(" : ""}` });
      break;
    }
  }
  return found;
};
