/**
 * `checkBundle` against a real repository and a real bundle (#891), where what
 * it reads is git's own output: a rename, which `git show` prints with no hunk
 * at all where nothing in the file changed, is the case a fake would only
 * restate. Every spawn the test makes itself is bounded at `SUBPROCESS_TIMEOUT`.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitReader, type GitEnvironment } from "../engine/git.js";
import { bundleBranch, checkBundle } from "../shared/bundle.js";
import { unsavedForSecret } from "../shared/rescue.js";
import { SecretFound } from "../shared/secrets.js";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";
import { REAL } from "./secret-fixtures.js";

let scratch: string;
let repo: string;
let env: GitEnvironment;

const git = (...args: string[]): string =>
  execFileSync("git", args, {
    cwd: repo,
    env: { ...env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT,
  }).trim();

const write = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
};

const commitAll = (message: string): string => {
  git("add", "-A");
  git("commit", "--quiet", "--no-verify", "-m", message);
  return git("rev-parse", "HEAD");
};

/** `from` moved to `to` with `git mv`, whose directory need not exist yet. */
const move = (from: string, to: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, to)), { recursive: true });
  git("mv", from, to);
};

/** What the pull request the tests push to closes: #7, in `o/r`. */
const CLOSES = { repository: "o/r", issues: new Set([7]) };

/** The branch `agent` bundled on top of `started`, and checked as a push, or as `check` says. */
const pushing = async (started: string, check: Parameters<typeof checkBundle>[4] = PUSH): Promise<string> => {
  const bundled = bundleBranch(repo, "agent", [started]);
  if (bundled.kind !== "bundled") throw new Error(`no bundle: ${bundled.kind}`);
  const bundle = path.join(scratch, "agent.bundle");
  fs.writeFileSync(bundle, bundled.bytes);
  return await checkBundle(gitReader({ dir: repo, env }), bundle, "agent", started, check);
};

const PUSH = { unless: "pushed", allowProtected: false, labelOn: "this PR", closes: CLOSES } as const;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-"));
  env = { PATH: process.env["PATH"] ?? "", HOME: scratch };
  repo = path.join(scratch, "repo");
  fs.mkdirSync(repo);
  git("init", "--quiet", "--initial-branch=main");
  write("README.md", "start\n");
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("checkBundle reads every skip a commit brings into a test file, by a rename or under a path git quotes", { timeout: 20 * SUBPROCESS_TIMEOUT }, () => {
  it.each([
    ["from a file that is no test file", "src/helper.ts", "tests/helper.test.ts"],
    ["from a file no rule reads", "src/helper.txt", "tests/helper.test.ts"],
    ["from a test file in another language", "tests/test_helper.py", "tests/helper.test.ts"],
  ])("refuses a skip added %s and then renamed, unchanged, into one", async (_name, from, to) => {
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    write(from, 'import { it } from "vitest";\n\nit.skip("works", () => {});\n');
    commitAll("add a helper");
    move(from, to);
    const renamed = commitAll("move it");

    await expect(pushing(started)).rejects.toThrow(
      `The agent's commits skip tests unconditionally, \`it.skip(\` at \`${to}\` line 3 (commit ${renamed.slice(0, 7)}), so nothing was pushed.`,
    );
  });

  it("refuses a skip renamed into a test file along with a change to it", async () => {
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    write("src/helper.ts", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    commitAll("add a helper");
    move("src/helper.ts", "tests/helper.test.ts");
    write("tests/helper.test.ts", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n\nexport const a = 1;\nexport const b = 2;\nexport const c = 4;\n');
    const renamed = commitAll("move it");

    await expect(pushing(started)).rejects.toThrow(`\`it.skip(\` at \`tests/helper.test.ts\` line 3 (commit ${renamed.slice(0, 7)})`);
  });

  it("refuses a skip added to a test file whose path holds a space, which git's patch ends with a tab", async () => {
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    write("tests/a b.test.ts", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n');
    const tip = commitAll("add a test");

    await expect(pushing(started)).rejects.toThrow(`\`it.skip(\` at \`tests/a b.test.ts\` line 3 (commit ${tip.slice(0, 7)})`);
  });

  /**
   * A merge's combined diff prints no rename header: a file one parent held
   * under another name shows only its new path, and no hunk where the merge
   * changed nothing in it.
   */
  it.each([
    ["unchanged", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n'],
    ["with a change to it", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n\nexport const z = 1;\n'],
  ])("refuses a skip a merge renames, %s, into a test file from one a side commit added", async (_name, content) => {
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    git("checkout", "--quiet", "-b", "side");
    write("src/helper.ts", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n');
    commitAll("add a helper");
    git("checkout", "--quiet", "agent");
    write("other.txt", "other\n");
    commitAll("other");
    git("merge", "--quiet", "--no-commit", "--no-ff", "side");
    move("src/helper.ts", "tests/helper.test.ts");
    write("tests/helper.test.ts", content);
    const merge = commitAll("Merge side");

    await expect(pushing(started)).rejects.toThrow(`\`it.skip(\` at \`tests/helper.test.ts\` line 3 (commit ${merge.slice(0, 7)})`);
  });

  it("refuses a skip a merge renames into a test file from a file both parents held, which its combined diff leaves out", async () => {
    write("src/helper.ts", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n');
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    git("checkout", "--quiet", "-b", "side");
    write("side.txt", "side\n");
    commitAll("side");
    git("checkout", "--quiet", "agent");
    write("other.txt", "other\n");
    commitAll("other");
    git("merge", "--quiet", "--no-commit", "--no-ff", "side");
    move("src/helper.ts", "tests/helper.test.ts");
    const merge = commitAll("Merge side");

    await expect(pushing(started)).rejects.toThrow(`\`it.skip(\` at \`tests/helper.test.ts\` line 3 (commit ${merge.slice(0, 7)})`);
  });

  it("passes a merge of a base that renamed a file holding a skip into a test file, which the merge takes as the base has it", async () => {
    write("src/helper.ts", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n');
    const started = commitAll("start");
    move("src/helper.ts", "tests/helper.test.ts");
    const base = commitAll("the base moves it");
    git("checkout", "--quiet", "-b", "agent", started);
    write("other.txt", "other\n");
    commitAll("other");
    git("merge", "--quiet", "--no-edit", "main");
    const merge = git("rev-parse", "HEAD");

    const bundled = bundleBranch(repo, "agent", [started, base]);
    if (bundled.kind !== "bundled") throw new Error(`no bundle: ${bundled.kind}`);
    const bundle = path.join(scratch, "agent.bundle");
    fs.writeFileSync(bundle, bundled.bytes);
    expect(
      await checkBundle(gitReader({ dir: repo, env }), bundle, "agent", started, { ...PUSH, merged: base }),
    ).toBe(merge);
  });

  it("passes a merge that renames a test file whose skip was there before the run", async () => {
    write("tests/old.test.ts", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n');
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    git("checkout", "--quiet", "-b", "side");
    write("side.txt", "side\n");
    commitAll("side");
    git("checkout", "--quiet", "agent");
    write("other.txt", "other\n");
    commitAll("other");
    git("merge", "--quiet", "--no-commit", "--no-ff", "side");
    move("tests/old.test.ts", "tests/new.test.ts");
    const merge = commitAll("Merge side");

    expect(await pushing(started)).toBe(merge);
  });

  it("passes a test file renamed to another, whose skip was there before the run", async () => {
    write("tests/old.test.ts", 'import { it } from "vitest";\n\nit.skip("works", () => {});\n');
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    move("tests/old.test.ts", "tests/new.test.ts");
    const tip = commitAll("rename");

    expect(await pushing(started)).toBe(tip);
  });
});

/**
 * A path is the agent's to name, and git takes nearly any (#895): one that
 * holds a backtick closes the code span a sentence names it in, so what
 * follows renders as Markdown. Every sentence the check builds names a path
 * in a span nothing in the path can close.
 */
describe("checkBundle names a path the agent chose as code nothing in it can close", { timeout: 20 * SUBPROCESS_TIMEOUT }, () => {
  const HOSTILE = "a`![x](https:evil.example/s?d=1) @someone `";
  const closedSpans = (sentence: string): void => {
    expect(sentence).not.toContain("![");
    // Every backtick the sentence holds opens or closes a span: none is left from the path.
    expect(sentence).not.toContain("`![");
    expect(sentence).not.toMatch(/`[^`]*`!/);
  };
  const reason = async (check: Promise<string>): Promise<string> => {
    const refused: unknown = await check.then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!(refused instanceof Error)) throw new Error("not refused");
    return refused.message;
  };

  it("in a secret's place, on a rescue", async () => {
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    const secret = REAL[0]?.[1] ?? "";
    write(HOSTILE, `const t = "${secret}";\n`);
    commitAll("add");
    const bundled = bundleBranch(repo, "agent", [started]);
    if (bundled.kind !== "bundled") throw new Error(`no bundle: ${bundled.kind}`);
    const bundle = path.join(scratch, "agent.bundle");
    fs.writeFileSync(bundle, bundled.bytes);

    const refused = await checkBundle(gitReader({ dir: repo, env }), bundle, "agent", started, { unless: "rescued" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(SecretFound);
    const found = (refused as SecretFound).found;
    expect(found).toContain("a'![x](https:evil.example/s?d=1) @someone '");
    expect(found).toMatch(/^GitHub token \(`a'!\[x\]\(https:evil\.example\/s\?d=1\) @someone '` line 1, commit [0-9a-f]{7}\)$/);
    expect(unsavedForSecret(refused as SecretFound, "")).not.toContain("![");
  });

  it("in a protected path and in a skip, on a push", async () => {
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    write(`.claude/${HOSTILE}`, "{}\n");
    commitAll("protected");
    const protectedReason = await reason(pushing(started));
    expect(protectedReason).toContain("`.claude/a'![x](https:evil.example/s?d=1) @someone '`");
    closedSpans(protectedReason.replace("`.claude/a'![x](https:evil.example/s?d=1) @someone '`", ""));

    git("reset", "--quiet", "--hard", started);
    write(`tests/${HOSTILE}.test.ts`, 'it.skip("works", () => {});\n');
    commitAll("skip");
    const skipReason = await reason(pushing(started));
    expect(skipReason).toContain("`tests/a'![x](https:evil.example/s?d=1) @someone '.test.ts`");
  });
});

/**
 * A closing keyword in a commit message closes its issue when the pull
 * request merges (#391), so a push may name only what the pull request closes
 * already. A rescue is never merged, and is pushed whatever it says.
 */
describe("checkBundle holds commit messages to what the pull request closes", { timeout: 20 * SUBPROCESS_TIMEOUT }, () => {
  const agentCommit = (message: string): { started: string; tip: string } => {
    const started = commitAll("start");
    git("checkout", "--quiet", "-b", "agent");
    write("a.txt", "a\n");
    return { started, tip: commitAll(message) };
  };

  it("refuses a commit that closes an issue the pull request does not, naming the commit and the reference", async () => {
    const { started, tip } = agentCommit("Tidy the reader\n\nFixes #12");

    const refused = await pushing(started).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(Error);
    expect(refused).not.toBeInstanceOf(SecretFound);
    expect((refused as Error).message).toBe(
      `The agent's commit messages close issues this pull request does not, \`#12\` in commit ${tip.slice(0, 7)}, so nothing was pushed. A closing keyword in a commit message closes its issue when the pull request merges, so a commit may name only #7 that way. Reword the commits without it and run again.`,
    );
  });

  it.each([
    ["in another repository", "closes other/repo#7"],
    ["by address in another repository", "Resolves https://github.com/other/repo/issues/7"],
    ["in capitals, with a colon", "FIXED: #8"],
  ])("refuses one %s", async (_case, message) => {
    const { started } = agentCommit(`Work\n\n${message}`);

    await expect(pushing(started)).rejects.toThrow("close issues this pull request does not");
  });

  it.each([
    ["by number", "Closes #7"],
    ["in its own repository", "fixes o/r#7"],
    ["by address", "Resolves https://github.com/o/r/issues/7"],
    ["with no keyword", "See #12"],
  ])("passes one naming what the pull request closes, or closing nothing, %s", async (_case, message) => {
    const { started, tip } = agentCommit(`Work\n\n${message}`);

    expect(await pushing(started)).toBe(tip);
  });

  it("rescues the same commit, which is never merged", async () => {
    const { started, tip } = agentCommit("Tidy the reader\n\nFixes #12");

    expect(await pushing(started, { unless: "rescued" })).toBe(tip);
  });

  it("does not read the commits a merge brings from the base", async () => {
    const started = commitAll("start");
    write("base.txt", "base\n");
    const base = commitAll("On the base\n\nFixes #12");
    git("checkout", "--quiet", "-b", "agent", started);
    write("other.txt", "other\n");
    commitAll("other");
    git("merge", "--quiet", "--no-edit", "main");
    const merge = git("rev-parse", "HEAD");

    const bundled = bundleBranch(repo, "agent", [started, base]);
    if (bundled.kind !== "bundled") throw new Error(`no bundle: ${bundled.kind}`);
    const bundle = path.join(scratch, "agent.bundle");
    fs.writeFileSync(bundle, bundled.bytes);
    expect(await checkBundle(gitReader({ dir: repo, env }), bundle, "agent", started, { ...PUSH, merged: base })).toBe(merge);
  });
});
