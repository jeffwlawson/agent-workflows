import { describe, expect, it } from "vitest";
import { planFollowUps } from "../shared/follow-up-plan.js";
import { loopAccounts } from "../shared/loop-accounts.js";
import { readFileSync } from "node:fs";
import { branchIssue, issueBranch, matchedCommentMarker, minorFindingsMarker, prdBranch, prdBranchParent, stubMarker } from "../shared/record.js";
import { renderFollowUpsBlock } from "../shared/review-output.js";

/**
 * The stub's dedupe marker (#510): the one string a retry, and every run after
 * it, matches a filed stub by. Every stub filed so far carries these bytes, so
 * a changed byte makes each of them unmatchable and the next merge files
 * duplicates of them. Pinned for a fixed input, including a location that
 * needs embedding, against the bytes the planner wrote before the marker moved
 * into `shared/record.ts`.
 */
const PINNED = [
  { location: "src/a.ts:12", pr: 32, seq: 0, bytes: `<!--{"version":2,"location":"src/a.ts:12","pr":32,"seq":0}-->` },
  {
    location: "src/<a>.ts --> x",
    pr: 7,
    seq: 3,
    bytes: `<!--{"version":2,"location":"src/\\u003ca\\u003e.ts --\\u003e x","pr":7,"seq":3}-->`,
  },
] as const;

describe("the stub's dedupe marker", () => {
  it.each(PINNED)("ends a planned stub's body in exactly its bytes for $location", ({ location, pr, seq, bytes }) => {
    const followUps = Array.from({ length: seq + 1 }, (_, i) => ({
      title: `Finding ${i}`,
      location: i === seq ? location : `src/other-${i}.ts`,
      body: "Evidence.",
      severity: "low" as const,
    }));
    const plan = planFollowUps(
      {
        prNumber: pr,
        reviews: [{ author: "github-actions", body: renderFollowUpsBlock(followUps, 0, 0, 10), lastEditedAt: null, url: "https://github.com/o/r/pull/1" }],
        stubs: [],
      },
      loopAccounts(""),
    );

    expect(plan.issues[seq]?.body.split("\n").at(-1)).toBe(bytes);
  });

  it.each(PINNED)("is spelled in the record in exactly its bytes for $location", ({ location, pr, seq, bytes }) => {
    expect(stubMarker(location, pr, seq)).toBe(bytes);
  });
});

/**
 * The issue a loop branch is built for, read off its name (#582's pre-merge
 * check): what puts a PRD PR's jobs in line with its parent's, and an issue
 * branch's PR's with its issue's. Read off the names the loop itself writes.
 */
describe("the issue a branch is built for", () => {
  it("reads the parent of a PRD branch and the issue of an issue branch, as the loop names them", () => {
    expect(branchIssue(prdBranch(585, "The two-lane worker"))).toBe(585);
    expect(branchIssue(issueBranch(17, "A thing"))).toBe(17);
    expect(branchIssue("agent/prd-17-x")).toBe(17);
  });

  it("reads no issue off any other branch, nor off a loop prefix without a number and its dash", () => {
    for (const branch of ["main", "feature/prd-5-x", "refs/agent-rescue/prd-5", "agent/prd-", "agent/prd-17", "agent/prd-x-17-y", "agent/issue-017-x", "agent/issue-0-x"]) {
      expect(branchIssue(branch)).toBeUndefined();
    }
  });
});

/**
 * A PRD branch's parent (#644): one reader, `prdBranchParent`, for the four
 * runners that need it, so a branch one of them reads as a PRD's another
 * cannot read as none. PRD branches only: an issue branch names no parent.
 */
describe("a PRD branch's parent", () => {
  it("reads the parent off a PRD branch, as branchIssue does", () => {
    expect(prdBranchParent(prdBranch(585, "The two-lane worker"))).toBe(585);
    expect(prdBranchParent("agent/prd-17-x")).toBe(17);
  });

  it("reads none off a leading zero, an issue branch, or any other branch", () => {
    for (const branch of ["agent/prd-07-x", "agent/prd-0-x", "agent/issue-17-x", "main", "agent/prd-", "agent/prd-17", "feature/prd-5-x"]) {
      expect(prdBranchParent(branch)).toBeUndefined();
    }
  });

  it("is the only reader of a PRD branch's parent in the runners that need one", () => {
    for (const file of ["fix/fix.ts", "review/review.ts", "review/advance.ts", "review/budget.ts"]) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      expect(source, file).toContain("prdBranchParent(");
      expect(source, file).not.toMatch(/agent\\\/prd-/);
    }
  });
});

/**
 * The minor-findings issue's key (#625): additive beside the stub's, the same
 * version with a shape of its own, so a stub filed under `stubMarker` is read
 * as it was. Pinned because every minor-findings issue filed carries it.
 */
describe("the minor-findings issue's key", () => {
  it("is spelled in exactly its bytes", () => {
    expect(minorFindingsMarker(32)).toBe(`<!--{"version":2,"kind":"minor","pr":32}-->`);
  });
});

/**
 * The key on a finding written as a comment on the open issue that records it
 * (#606): the stub's fields with a kind of its own, under the same version.
 * Pinned because a retry reads every such comment back by it.
 */
describe("the matched comment's key", () => {
  it("is spelled in exactly its bytes", () => {
    expect(matchedCommentMarker("src/a.ts:12", 32, 1)).toBe(`<!--{"version":2,"kind":"comment","location":"src/a.ts:12","pr":32,"seq":1}-->`);
  });
});
