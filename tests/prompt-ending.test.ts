import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { renderBaseRulesForReview } from "../review/base-rules.js";
import { RUNNERS } from "../shared/contract.js";

const read = (prompt: string): string => fs.readFileSync(prompt, "utf8").replace(/\s+/g, " ");

/**
 * Nothing reads a closing summary (#338): fix's runner reads only the
 * extraction pass's `<output>` block, and implement's (#272) and
 * implement-prd's only a `<stale>` tag. So a finished run ends on the promise and nothing else.
 */
describe.each(["fix/prompt.md", "implement/prompt.md", "implement-prd/prompt.md"])("%s ends without a summary", (prompt) => {
  it("asks for only the promise, and no summary", () => {
    const text = read(prompt);
    expect(text).toContain("output only `<promise>COMPLETE</promise>`, with no summary of what you did");
  });
});

it("fix still keeps track of which thread each change answers, which the extraction pass relies on", () => {
  expect(read("fix/prompt.md")).toContain("Keep track as you go of which thread each change answers");
});

it.each(["implement/prompt.md", "implement-prd/prompt.md"])("%s's stale stop still ends with its tag rather than the promise", (prompt) => {
  const text = read(prompt);
  expect(text).toContain("End your output with `<stale>` and `</stale>`");
  expect(text).toContain("A run you stopped as stale ends with its `<stale>` tag instead");
});

/**
 * implement-prd (#338) and implement (#272) verified after every round of edits. It runs the tests
 * that cover the change while iterating, and the verify command before committing. When to run it
 * again is said once (#706), at the commit it gates: a later commit is a change after the pass.
 */
describe.each(["implement/prompt.md", "implement-prd/prompt.md"])("%s verifies before committing", (prompt) => {
  const text = read(prompt);

  it("runs the test files that cover the change while iterating", () => {
    expect(text).toContain("While iterating, run the test files that cover your change, not the whole suite.");
  });

  it("runs the verify command before committing, and states its re-run only at the commit", () => {
    expect(text.replace(/\s+/g, " ")).toContain("Run the verify command your project instructions name before committing. It must pass.");
    expect(text).not.toContain("Run it again only if anything changed after it passed.");
  });

  it("words a later commit as the change that re-runs it", () => {
    expect(text).toContain("A later commit is a change after that pass, so run the verify command again before making it.");
  });
});

it("implement searches a saved test run rather than running the tests again to search them", () => {
  expect(read("implement/prompt.md")).toContain(
    "Save the full output of a test run to a file and search that file, rather than running the tests again to search them.",
  );
});

/**
 * `claude -p` loads `CLAUDE.md` itself (#272), so implement says the project
 * instructions are in context rather than asking for a second copy, and keeps
 * the reason it defers to them. It names no file for them (#960): an adopter's
 * may live in `AGENTS.md`, behind a one-line `CLAUDE.md`. `GLOSSARY.md` is not loaded, so that read stays.
 */
describe("implement treats its project instructions as already loaded", () => {
  const text = read("implement/prompt.md");

  it("says the project instructions are already in context and the rules to follow", () => {
    expect(text.replace(/\s+/g, " ")).toContain("Your project instructions are already in your context; do not read them again. They are the rules to follow");
  });

  it("keeps the reason for deferring to it", () => {
    expect(text.replace(/\s+/g, " ")).toContain("they are the copy that is kept current");
  });

  it("still asks for GLOSSARY.md to be read", () => {
    expect(text).toContain("Read `GLOSSARY.md` before changing code");
  });
});

/**
 * The same holds for every runner (#638): each starts `claude -p` in the
 * checkout, which loads `CLAUDE.md` before the prompt is read, so a prompt
 * asking for it again pays for a second copy on every run. Each says it is
 * already loaded, and none asks for it to be read; the domain model's read stays.
 * None names `CLAUDE.md` (#960): each says "your project instructions", which
 * an adopter may keep in `AGENTS.md` behind a one-line `CLAUDE.md`.
 */
describe.each(Object.keys(RUNNERS).map((runner) => `${runner}/prompt.md`))("%s does not re-read CLAUDE.md", (prompt) => {
  const text = fs.readFileSync(prompt, "utf8");

  it("asks for no read of CLAUDE.md", () => {
    // A sentence runs to a full stop that ends it, not the one in a file name.
    expect(read(prompt)).not.toMatch(/\bRead\b(?:[^.]|\.(?!\s))*`CLAUDE\.md`/);
    // Nor a list of what to read with it as an item.
    expect(text).not.toMatch(/^\s*- `CLAUDE\.md`:/m);
  });

  it("says the project instructions are already in context, and still asks for the domain model", () => {
    expect(read(prompt)).toContain("Your project instructions are already in your context; do not read them again.");
    expect(read(prompt)).toMatch(prompt === "review/prompt.md" ? /Read the domain model first/ : /Read `GLOSSARY\.md`/);
  });
});

/**
 * The prompts name no instruction file (#960). An adopter may keep its
 * instructions in `CLAUDE.md`, or in `AGENTS.md` behind a one-line `CLAUDE.md`
 * holding `@AGENTS.md`; either way the agent has them in context, so every
 * prompt and extraction file says "your project instructions" instead.
 */
it.each([
  ...Object.keys(RUNNERS).map((runner) => `${runner}/prompt.md`),
  ...fs.readdirSync(".").filter((dir) => fs.existsSync(`${dir}/extraction.md`)).map((dir) => `${dir}/extraction.md`),
])("%s names no CLAUDE.md", (file) => {
  expect(fs.readFileSync(file, "utf8")).not.toContain("CLAUDE.md");
});

/**
 * The domain model, `GLOSSARY.md`, is read before any work on every run, and
 * here runs to hundreds of lines (#640). Each runner reads its glossary first
 * and only the sections the change touches, and falls back to the whole file
 * where an adopter's has no glossary, so a repository without one reads what
 * it read before. The sentence names no section and no term: the prompts name
 * no domain. The writers read their checkout's copy; the review reads the base
 * branch's (#959), so its sentence is in what the workflow renders under
 * *THE BASE BRANCH'S RULES*.
 */
const GLOSSARY_READ =
  "In `GLOSSARY.md`, read the `## Glossary` at the top first, then only the sections below it that the change touches; where it has no glossary, read it whole.";

const WRITERS = Object.keys(RUNNERS)
  .filter((runner) => runner !== "review")
  .map((runner) => `${runner}/prompt.md`);

describe.each(WRITERS)("%s reads its checkout's GLOSSARY.md by its glossary", (prompt) => {
  it("reads the glossary first, then by section, with the whole-file fallback", () => {
    expect(read(prompt)).toContain(GLOSSARY_READ);
  });
});

describe("the review's domain model (#959)", () => {
  const review = read("review/prompt.md");

  it("is the one THE BASE BRANCH'S RULES names, and is never read from the checkout", () => {
    expect(review).toContain("Read the domain model *THE BASE BRANCH'S RULES* names");
    expect(review).toContain("Read the domain model first, as *THE BASE BRANCH'S RULES* says: the base branch's `GLOSSARY.md`, never this checkout's copy");
    expect(review).toContain("the distinctions the domain model draws");
    expect(review).not.toMatch(/Read `GLOSSARY\.md`/);
    expect(review).not.toContain("In `GLOSSARY.md`, read");
  });

  it("is read by its glossary first, as the base rules render it", () => {
    const rendered = renderBaseRulesForReview(
      { kind: "read", reviewMd: undefined, claudeMd: [], codingStandards: undefined, codingStandardsChanged: false, glossary: "GLOSSARY.md", glossaryChanged: false },
      "main",
    );
    expect(rendered).toContain("`git show refs/remotes/origin/main:GLOSSARY.md`: its `## Glossary` first, then only the sections below it that the change touches; where it has no glossary, read it whole.");
  });
});

/** The domain model's old name, which nothing in the loop reads since #959. */
describe.each(Object.keys(RUNNERS).map((runner) => `${runner}/prompt.md`))("%s", (prompt) => {
  it("names no CONTEXT.md", () => {
    expect(fs.readFileSync(prompt, "utf8")).not.toContain("CONTEXT.md");
  });
});
