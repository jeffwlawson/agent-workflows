import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { isProtected, PROTECTED_ROOTS, protectedIn } from "../shared/protected-paths.js";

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
