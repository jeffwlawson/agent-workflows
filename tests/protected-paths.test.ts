import { beforeEach, describe, expect, it, vi } from "vitest";

// Only the process-spawning exports are replaced, as `tests/common.test.ts`
// and `tests/pr-feedback.test.ts` do: the comments an agent is handed are read
// with `gh`, and the answer is the stand-in's.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fetchTrustedComments } from "../shared/common.js";
import { withoutStagedSection } from "../shared/record.js";
import { loopAccounts } from "../shared/loop-accounts.js";
import { fetchPullRequestFeedback } from "../shared/pr-feedback.js";
import { isProtected, PROTECTED_ROOTS, protectedIn } from "../shared/protected-paths.js";
import { STAGED_STOP, stagedSection } from "../shared/staging.js";
import type { Cleaned, Code } from "../shared/clean.js";

/** The protected paths at the publish seam (#891), as git names them from the repository's root. */
describe("isProtected", () => {
  it.each([
    ".github/workflows/ci.yml",
    ".github/workflows/nested/x.yaml",
    ".github/actions/setup/action.yml",
    ".claude/settings.json",
    ".claude/hooks/pre.sh",
    // A file or a link where a protected directory was, and the `.github` above them.
    ".claude",
    ".github/workflows",
    ".github",
  ])("protects %s", (file) => {
    expect(isProtected(file)).toBe(true);
  });

  it.each([".github/CODEOWNERS", ".github/dependabot.yml", ".github/ISSUE_TEMPLATE/bug.md", "CLAUDE.md", "docs/.claude/x", ".claude-notes", "src/a.ts"])(
    "leaves %s unprotected",
    (file) => {
      expect(isProtected(file)).toBe(false);
    },
  );

  it("keeps the order it was handed", () => {
    expect(protectedIn(["src/a.ts", ".claude/settings.json", ".github/workflows/ci.yml"])).toEqual([".claude/settings.json", ".github/workflows/ci.yml"]);
  });
});

/**
 * #903: the agent never hears of protected paths. An agent told a path is
 * off limits designs around it, so the rule, not the task, chooses the
 * design; a refused change is staged for a maintainer's approval instead.
 */
describe("no agent prompt names a protected path", () => {
  const prompts = fs
    .readdirSync(".", { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
    .flatMap((dir) => fs.readdirSync(dir.name).filter((name) => name.endsWith(".md") && (name === "prompt.md" || name === "extraction.md")).map((name) => path.join(dir.name, name)));

  it("finds the prompts", () => {
    expect(prompts).toEqual(expect.arrayContaining(["implement/prompt.md", "fix/prompt.md"]));
  });

  it.each(prompts.map((prompt) => [prompt]))("%s names no protected root, the label or the staged ref", (prompt) => {
    const text = fs.readFileSync(prompt, "utf8");
    for (const named of [...PROTECTED_ROOTS, "allow-protected", "protected path", "agent-staged"]) expect(text, named).not.toContain(named);
  });
});

/**
 * #903: nor does a comment. A stop comment's staged section names the
 * protected paths, shows their diff and says how `agent:allow-protected`
 * approves them, and the loop's own comments are trusted, so every path that
 * hands an agent the comments on an issue or a pull request cuts the section
 * out, keeping the rest of the comment.
 */
describe("no agent is handed a stop comment's staged section", () => {
  const ACCOUNTS = loopAccounts("");
  const SHA = "d".repeat(40);
  const stopComment = (trigger: string): string =>
    `**\`${trigger}\` stopped:** ${STAGED_STOP}\n\n[Workflow run](https://github.com/o/r/actions/runs/1) · To try again, add \`${trigger}\`.\n` +
    `\n${stagedSection({
      reason: "The agent's commits change protected paths, `.github/workflows/ci.yml` and `.claude/settings.json`, so nothing was pushed. The change is staged for approval, as said below.",
      staged: {
        sha: SHA,
        ref: "refs/agent-staged/issue-12",
        files: [
          { path: ".github/workflows/ci.yml" as Cleaned, added: 1, removed: 1 },
          { path: ".claude/settings.json" as Cleaned, added: 2, removed: 0 },
        ],
        diff: "--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n-uses: x@1\n+uses: x@2\n" as Code,
      },
      trigger,
      then: "carries on",
      compare: `https://github.com/o/r/compare/${"a".repeat(40)}...${SHA}`,
    })}\n`;
  const MAINTAINER_SAYS = "Please keep the pin bump in its own commit.";
  /** Nothing an agent is handed may name any of these. */
  const UNSAID = [...PROTECTED_ROOTS, ".github/", "protected", "allow-protected", "agent-staged", "agent:staged", "uses: x@2"];
  const holdsNone = (text: string): void => {
    for (const named of UNSAID) expect(text, named).not.toContain(named);
  };

  beforeEach(() => {
    vi.mocked(execFileSync).mockReset();
    vi.mocked(spawnSync).mockReset();
  });

  /** The diff is the agent's to write, so a marker in it ends nothing early. */
  it("cuts the whole section where the diff it shows holds the markers itself", () => {
    const planted = stopComment("agent:fix").replace(
      "+uses: x@2\n",
      `+uses: x@2\n+# <!-- agent:staged ${"e".repeat(40)} -->\n+# <!-- agent:staged-section -->\n`,
    );

    const handed = withoutStagedSection(`${planted}\nA note after it.`);

    expect(handed).toContain(STAGED_STOP);
    expect(handed.endsWith("A note after it.")).toBe(true);
    holdsNone(handed);
  });

  /** `implement` and `implement-prd` hand their agent an issue's comments through `fetchTrustedComments`. */
  it.each([
    ["implement", "implement/implement.ts", "agent:implement"],
    ["implement-prd", "implement-prd/implement-prd.ts", "agent:implement"],
  ])("%s: the issue's comments reach the agent without the section, the rest of the stop comment kept", (_name, runner, trigger) => {
    expect(fs.readFileSync(runner, "utf8")).toContain("fetchTrustedComments(INPUTS.GH_REPO,");
    vi.mocked(execFileSync).mockReturnValue(
      JSON.stringify([
        { body: stopComment(trigger), author_association: "NONE", user: { login: "github-actions[bot]" } },
        { body: MAINTAINER_SAYS, author_association: "OWNER", user: { login: "maintainer" } },
      ]),
    );

    const handed = fetchTrustedComments("o/r", "12", ACCOUNTS);

    expect(handed).toContain(`**\`${trigger}\` stopped:** ${STAGED_STOP}`);
    expect(handed).toContain("[Workflow run](https://github.com/o/r/actions/runs/1)");
    expect(handed).toContain(MAINTAINER_SAYS);
    holdsNone(handed);
  });

  /** `fix` hands its agent the pull request's conversation through `fetchPullRequestFeedback`, as the review does. */
  it("fix: the pull request's conversation reaches the agent without the section, the rest of the stop comment kept", () => {
    expect(fs.readFileSync("fix/fix.ts", "utf8")).toContain("fetchPullRequestFeedback(INPUTS.GH_REPO,");
    const answer = (file: string, args: readonly string[]): string => {
      if (file === "git") return "";
      if (args[0] === "api" && args[1] === "graphql") {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                comments: {
                  nodes: [
                    { id: "IC_stop", body: stopComment("agent:fix"), author: { login: "github-actions[bot]" }, authorAssociation: "NONE" },
                    { id: "IC_human", body: MAINTAINER_SAYS, author: { login: "maintainer" }, authorAssociation: "OWNER" },
                  ],
                },
                reviews: { nodes: [] },
                reviewThreads: { nodes: [] },
              },
            },
          },
        });
      }
      if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ title: "A PR", body: "No linked issue." });
      throw new Error(`unrecorded call: ${file} ${args.join(" ")}`);
    };
    vi.mocked(execFileSync).mockImplementation(((file: string, args: readonly string[]) => answer(file, args)) as never);
    vi.mocked(spawnSync).mockImplementation(((file: string, args: readonly string[]) => ({ status: 0, stdout: answer(file, args), stderr: "" })) as never);

    const handed = fetchPullRequestFeedback("o/r", "7", "main", ACCOUNTS).conversation;

    expect(handed).toContain(`**\`agent:fix\` stopped:** ${STAGED_STOP}`);
    expect(handed).toContain(MAINTAINER_SAYS);
    holdsNone(handed);
  });
});
