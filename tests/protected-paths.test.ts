import { describe, expect, it } from "vitest";
import { isProtected, protectedIn } from "../shared/protected-paths.js";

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
