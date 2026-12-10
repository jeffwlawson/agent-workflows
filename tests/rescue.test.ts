import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitFetcher } from "../engine/git.js";
import { checkRescueRef, ignoredNote, keepSetAside, rescueCompareUrl, rescueHowTo, rescueRef, resumeFromRescue, resumeSection, setAsideRef } from "../shared/rescue.js";
import { fakeGitHub, fakeWriters, type FakeGitHub } from "./engine/fakes.js";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";

/**
 * The runner's half of rescue and resume (#303), against real git: a
 * repository standing in for the agent's checkout, at the head the run
 * started from, with the rescue ref fetched where the workflow fetches it.
 *
 * Skipped where `git` is not on PATH.
 */

const CAN_RUN = spawnSync("git", ["--version"], { timeout: SUBPROCESS_TIMEOUT }).status === 0;

/** A few git spawns to build the repository, and the helper's own. */
const CEILING = 12 * SUBPROCESS_TIMEOUT;

const BRANCH = "refs/agent-rescue/fix-12";

const IDENTITY = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT,
    env: { ...process.env, ...IDENTITY },
  }).trim();

const commit = (cwd: string, file: string): string => {
  fs.writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "--quiet", "-m", file);
  return git(cwd, "rev-parse", "HEAD");
};

const home = process.cwd();
afterEach(() => process.chdir(home));

/** A checkout at `head`, the commit the run starts from, and that commit. */
const checkout = (): { readonly dir: string; readonly head: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-rescue-"));
  git(dir, "init", "--quiet", "--initial-branch=work");
  const head = commit(dir, "base.txt");
  return { dir, head };
};

/** Commits on top of `from`, saved at the rescue ref as the agent's job fetches it, with `HEAD` left where it was. */
const rescue = (dir: string, from: string, files: readonly string[]): string => {
  const back = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "--quiet", "--detach", from);
  for (const file of files) commit(dir, file);
  const tip = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", rescueRef(BRANCH), tip);
  git(dir, "checkout", "--quiet", "work");
  git(dir, "reset", "--quiet", "--hard", back);
  return tip;
};

describe.skipIf(!CAN_RUN)("resumeFromRescue", () => {
  it(
    "starts from the rescued commits where they build on the head",
    () => {
      const { dir, head } = checkout();
      const tip = rescue(dir, head, ["one.txt", "two.txt"]);
      process.chdir(dir);

      expect(resumeFromRescue(BRANCH)).toEqual({ kind: "resumed", commits: 2 });
      expect(git(dir, "rev-parse", "HEAD")).toBe(tip);
      expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("work");
    },
    CEILING,
  );

  it(
    "sets the rescue aside where the head moved since it was saved",
    () => {
      const { dir, head } = checkout();
      rescue(dir, head, ["one.txt"]);
      const moved = commit(dir, "moved.txt");
      process.chdir(dir);

      expect(resumeFromRescue(BRANCH)).toEqual({ kind: "ignored" });
      expect(git(dir, "rev-parse", "HEAD")).toBe(moved);
    },
    CEILING,
  );

  it(
    "does nothing where there is no rescue ref",
    () => {
      const { dir, head } = checkout();
      process.chdir(dir);

      expect(resumeFromRescue(BRANCH)).toEqual({ kind: "none" });
      expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    },
    CEILING,
  );

  /**
   * A rescue at the head holds nothing to resume. One behind it was saved
   * before the head moved, as any other is, and is set aside.
   */
  it(
    "does nothing where the rescue is the head itself, and sets aside one behind it",
    () => {
      const { dir } = checkout();
      const head = commit(dir, "landed.txt");
      git(dir, "update-ref", rescueRef(BRANCH), git(dir, "rev-parse", "HEAD~1"));
      process.chdir(dir);

      expect(resumeFromRescue(BRANCH)).toEqual({ kind: "ignored" });
      git(dir, "update-ref", rescueRef(BRANCH), head);
      expect(resumeFromRescue(BRANCH)).toEqual({ kind: "none" });
    },
    CEILING,
  );
});

describe("the resume prompt section", () => {
  it("tells a resumed agent its commits are unverified and to run the verify command first", () => {
    const section = resumeSection({ kind: "resumed", commits: 3 }, BRANCH);

    expect(section).toContain(`\`${BRANCH}\``);
    expect(section).toContain("3 commit(s)");
    expect(section).toContain("unverified");
    expect(section).toContain("Run the verify command your project instructions name before going further");
  });

  it("is empty where the run did not resume", () => {
    expect(resumeSection({ kind: "none" }, BRANCH)).toBe("");
    expect(resumeSection({ kind: "ignored" }, BRANCH)).toBe("");
  });

  it("says a set-aside rescue was not used, naming the branch", () => {
    const note = ignoredNote("agent:fix", BRANCH, "this pull request's head");

    expect(note).toMatch(/^\*\*`agent:fix` started fresh:\*\* /);
    expect(note).toContain(`\`${BRANCH}\``);
    expect(note).toContain("this pull request's head has moved since");
    expect(note).not.toContain("—");
  });
});

/**
 * Each prompt the rescue serves (#303, and implement's since #270): the section a resumed run opens with,
 * and the line asking for the first commit as soon as the work passes, since
 * only committed work survives a run stopped at its limit.
 */
describe.each([
  { prompt: "fix/prompt.md", runner: "fix/fix.ts" },
  { prompt: "implement-prd/prompt.md", runner: "implement-prd/implement-prd.ts" },
  // #270.
  { prompt: "implement/prompt.md", runner: "implement/implement.ts" },
])("$prompt resumes and commits early", ({ prompt, runner }) => {
  const text = fs.readFileSync(prompt, "utf8");

  it("asks for a commit as soon as the work first passes the verify command", () => {
    expect(text.replace(/\s+/g, " ")).toContain(
      "Commit as soon as the work first passes the verify command your project instructions name, and make later changes as further commits.",
    );
  });

  it("has a place for the resume section, which its runner fills", () => {
    expect(text).toContain("{{RESUME}}");
    expect(fs.readFileSync(runner, "utf8")).toContain("RESUME: resumeSection(resume, RESCUE_REF)");
  });
});

/**
 * A set-aside rescue kept on a ref of its own (#578) before a stopped run
 * pushes over it: fetched from the remote into a ref of the job's own, then
 * pushed to the side ref under `{ absent: true }`, with the loop's token.
 */
describe("keepSetAside", () => {
  const RESCUE = "refs/agent-rescue/issue-135";
  const TIP = "c".repeat(40);
  const SIDE = `${RESCUE}-set-aside-ccccccc`;
  let github: FakeGitHub;
  let fetched: { readonly ref: string; readonly into: string }[];
  let logged: string[];
  beforeEach(() => {
    github = fakeGitHub([]);
    github.branches.set(RESCUE, TIP);
    fetched = [];
    logged = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A fetcher from the fake remote, recording each fetch. */
  const fetcher: GitFetcher = {
    fetchRef: async (ref, into) => {
      fetched.push({ ref, into });
      const tip = github.branches.get(ref.replace(/^refs\/heads\//, ""));
      if (tip === undefined) throw new Error(`couldn't find remote ref ${ref}`);
      return tip;
    },
  };
  const keep = async () => {
    const made = fakeWriters(github, ["loop"] as const, { pushRef: 1 });
    return { kept: await keepSetAside(fetcher, made.writers.loop, RESCUE, TIP), made };
  };

  it("names the side ref after the rescue and the first 7 of the tip, under refs/agent-rescue/ with it (#924)", () => {
    expect(setAsideRef(RESCUE, TIP)).toBe(SIDE);
    expect(SIDE).toMatch(/^refs\/agent-rescue\/[a-z0-9-]+$/);
  });

  it("fetches the rescue into a ref of its own, then pushes it to the side ref, new", async () => {
    const { kept, made } = await keep();

    expect(kept).toEqual({ kind: "kept", ref: SIDE });
    expect(fetched).toEqual([{ ref: RESCUE, into: "refs/set-aside/issue-135" }]);
    expect(made.writes.map((w) => w.args)).toEqual([[{ ref: SIDE, commit: TIP, lease: { absent: true } }]]);
    expect(github.branches.get(SIDE)).toBe(TIP);
    expect(github.branches.get(RESCUE)).toBe(TIP);
  });

  it("keeps it again on a rerun that finds the side branch already holding it", async () => {
    github.branches.set(SIDE, TIP);

    expect((await keep()).kept).toEqual({ kind: "kept", ref: SIDE });
  });

  it("does not clobber a side branch holding something else", async () => {
    github.branches.set(SIDE, "e".repeat(40));

    const { kept } = await keep();

    expect(kept).toEqual({ kind: "unkept", ref: SIDE, why: "GitHub refused the push, and the workflow run's log says why." });
    expect(github.branches.get(SIDE)).toBe("e".repeat(40));
  });

  it("says why where GitHub refuses the push", async () => {
    github.fails = (write) => write.type === "pushRef";

    const { kept } = await keep();

    expect(kept).toEqual({ kind: "unkept", ref: SIDE, why: "GitHub refused the push, and the workflow run's log says why." });
    expect(github.branches.has(SIDE)).toBe(false);
  });

  it("pushes nothing where the rescue cannot be fetched", async () => {
    github.branches.delete(RESCUE);

    const { kept, made } = await keep();

    expect(kept).toEqual({ kind: "unkept", ref: SIDE, why: "it could not be fetched, and the workflow run's log says why." });
    expect(made.writes).toEqual([]);
    expect(logged.some((line) => line.startsWith(`::warning::Could not fetch ${RESCUE}`))).toBe(true);
  });

  it("pushes nothing where the rescue moved since it was set aside", async () => {
    const moved = "f".repeat(40);
    github.branches.set(RESCUE, moved);

    const { kept, made } = await keep();

    expect(kept).toEqual({ kind: "unkept", ref: SIDE, why: `the rescue moved since this run set it aside, to ${moved}.` });
    expect(made.writes).toEqual([]);
  });
});

/**
 * Where a rescue lives (#924): under `refs/agent-rescue/`, which no workflow
 * runs on a push to, and never a branch; and what a stop comment tells a
 * maintainer about it.
 */
describe("the rescue ref", () => {
  it("takes a ref under refs/agent-rescue/ and fetches it to refs/rescue/", () => {
    expect(checkRescueRef("refs/agent-rescue/fix-12")).toBe("refs/agent-rescue/fix-12");
    expect(rescueRef("refs/agent-rescue/fix-12")).toBe("refs/rescue/fix-12");
  });

  it.each(["agent/rescue/fix-12", "refs/heads/agent/rescue/fix-12", "refs/agent-rescue/", "refs/agent-rescue/../heads/x", "refs/tags/fix-12"])(
    "refuses %s, which a push could start a workflow run from",
    (ref) => {
      expect(() => checkRescueRef(ref)).toThrow("not a ref under `refs/agent-rescue/`");
      expect(() => rescueRef(ref)).toThrow("not a ref under `refs/agent-rescue/`");
    },
  );

  it("links the rescued commits' diff by sha, and nothing without a server and a repository", () => {
    expect(rescueCompareUrl("https://github.com", "o/r", "a".repeat(40), "b".repeat(40))).toBe(`https://github.com/o/r/compare/${"a".repeat(40)}...${"b".repeat(40)}`);
    expect(rescueCompareUrl("", "o/r", "a", "b")).toBeUndefined();
    expect(rescueCompareUrl("https://github.com", "", "a", "b")).toBeUndefined();
  });

  it("says how to fetch, list and delete it, and that the branch list does not show it", () => {
    const howTo = rescueHowTo("refs/agent-rescue/issue-5");

    expect(howTo).toContain("no workflow runs from it");
    expect(howTo).toContain("the branch list does not show it");
    expect(howTo).toContain("`git fetch origin refs/agent-rescue/issue-5`");
    expect(howTo).toContain("`git ls-remote origin 'refs/agent-rescue/*'`");
    expect(howTo).toContain("`git push origin :refs/agent-rescue/issue-5`");
    expect(howTo).not.toContain("\u2014");
  });
});
