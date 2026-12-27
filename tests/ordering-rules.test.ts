import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { skillNames } from "./skills.js";

/**
 * The rules several skills share for ordering work (#1031): the readiness
 * check made before `agent:implement` goes on, when a set is a PRD, what a
 * tracking issue holds, and the shared paid check. Each has one home in
 * `docs/agents/`; the other files point to it. The skills read these files at
 * the release a repository pins, and nothing under `skills/` restates them.
 */
const READINESS = path.join("docs", "agents", "readiness-check.md");
const TICKET_SHAPE = path.join("docs", "agents", "ticket-shape.md");
const ISSUE_TRACKER = path.join("docs", "agents", "issue-tracker.md");

const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

/** A section, from its heading to the next heading at the same level or above. */
const section = (text: string, heading: RegExp): string => {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => /^#{2,6} /.test(line) && heading.test(line));
  if (at < 0) return "";
  const level = /^#+/.exec(lines[at] ?? "")?.[0].length ?? 2;
  const rest = lines.slice(at + 1).findIndex((line) => new RegExp(`^#{1,${level}} `).test(line));
  return lines.slice(at, rest < 0 ? undefined : at + 1 + rest).join("\n");
};

/** The rows of the first table under a section, as cells. */
const tableRows = (text: string): readonly (readonly string[])[] =>
  (text.match(/^\|.*\|$/gm) ?? [])
    .slice(2)
    .map((row) =>
      row
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim()),
    );

describe("the readiness check has one home in docs/agents/", () => {
  const text = read(READINESS);
  const rows = tableRows(section(text, /The check/));
  const verdictOf = (finding: RegExp): string => rows.find((row) => finding.test(row[0] ?? ""))?.[1] ?? "";
  const indexOf = (finding: RegExp): number => rows.findIndex((row) => finding.test(row[0] ?? ""));

  it("exists, and says it is not a workflow's gate job", () => {
    expect(text).not.toBe("");
    expect(text).toContain("`implement:gate`");
  });

  it("defines briefed and the stale-brief test", () => {
    expect(text).toMatch(/\*\*Briefed\*\*/);
    expect(text).toContain("git log <read-at>..origin/main -- <files>");
  });

  it("gives exactly one verdict and next step for each case the issue names, in order", () => {
    const cases: readonly [RegExp, RegExp][] = [
      [/`agent:tracking`/, /Not implementable/],
      [/trigger label/, /Already running or stopped/],
      [/sub-issue of a PRD/, /Wrong level/],
      [/`parked`/, /Not the loop's now/],
      [/A PRD parent/, /Ready/],
      [/design questions open/, /`\/grill-with-docs #N`/],
      [/too big for one pull request/, /`\/to-tickets #N`/],
      [/nobody has reproduced/, /`\/triage #N`/],
      [/stale brief/, /`\/triage #N`/],
      [/open native blocker/, /waits on #M/],
      [/^Otherwise$/, /^\*\*Ready\*\*/],
    ];
    for (const [finding, verdict] of cases) {
      expect(rows.filter((row) => finding.test(row[0] ?? "")), String(finding)).toHaveLength(1);
      expect(verdictOf(finding), String(finding)).toMatch(verdict);
    }
    const order = cases.map(([finding]) => indexOf(finding));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("never gives Ready to an issue labelled needs-triage, briefed or not", () => {
    const triage = indexOf(/`needs-triage`/);
    expect(rows.filter((row) => /`needs-triage`/.test(row[0] ?? ""))).toHaveLength(1);
    expect(verdictOf(/`needs-triage`/)).toMatch(/^\*\*Needs a brief\*\*/);
    expect(verdictOf(/`needs-triage`/)).toContain("`/triage #N`");
    // After the unbriefed rows, so an unbriefed issue keeps its verdict; before every Ready row.
    expect(triage).toBeGreaterThan(indexOf(/nobody has reproduced/));
    expect(triage).toBeLessThan(indexOf(/open native blocker/));
    expect(triage).toBeLessThan(indexOf(/^Otherwise$/));
    // The PRD parent row comes earlier, so it must refuse Ready to a needs-triage PRD itself.
    expect(verdictOf(/A PRD parent/)).toMatch(/`needs-triage`[^|]*\*\*Needs a brief\*\*/);
  });

  it("gives a PRD parent with an open blocker of its own Ready, but waits on #M", () => {
    expect(verdictOf(/A PRD parent/)).toMatch(/open native blocker of its own[^|]*\*\*Ready, but waits on #M\*\*/);
  });

  it("does not read agent:tracking as a running job", () => {
    expect(indexOf(/`agent:tracking`/)).toBeLessThan(indexOf(/trigger label/));
    expect(verdictOf(/trigger label/)).not.toContain("agent:tracking");
    expect(rows.find((row) => /trigger label/.test(row[0] ?? ""))?.[0]).toMatch(/other/);
  });

  it("says a grilling may end in /to-tickets, and that Ready is not permission to label", () => {
    expect(text).toMatch(/too big for one pull request[\s\S]{0,80}`\/to-tickets`/);
    expect(text).toMatch(/Ready[^.]*not permission/);
  });

  it("links only to files that exist", () => {
    const links = [...text.matchAll(/\]\((\.{1,2}\/[^)#\s]+)(?:#[^)]*)?\)/g)].map((match) => match[1] ?? "");
    expect(links.filter((link) => !fs.existsSync(path.join(path.dirname(READINESS), link)))).toEqual([]);
  });
});

describe("the other files point to the readiness check", () => {
  it("AGENTS.md points to it, triggered before adding agent:implement", () => {
    const bullet = read("AGENTS.md")
      .split(/\n(?=- )/)
      .find((b) => b.includes("](./docs/agents/readiness-check.md)"));
    expect(bullet).toMatch(/^- \*\*Before adding `agent:implement`/);
  });

  it("the skills index points to it", () => {
    expect(read(path.join("docs", "agents", "agent-skills.md"))).toContain("](./readiness-check.md)");
  });
});

describe("ticket-shape.md decides PRD or separate issues, and what a tracking issue holds", () => {
  const text = read(TICKET_SHAPE);

  it("makes a PRD of pieces that only make sense merged together, never of a shared area alone", () => {
    const rule = section(text, /When a set is a PRD/);
    expect(rule).toMatch(/only make sense merged together/);
    expect(rule).toMatch(/worth merging alone/);
    expect(rule).toMatch(/shared area alone never makes a PRD/);
    expect(rule).toContain("](#what-a-tracking-issue-holds)");
  });

  it("says what a tracking issue holds", () => {
    const holds = section(text, /What a tracking issue holds/);
    expect(holds).toContain("`agent:tracking`");
    expect(holds).toMatch(/\*\*While its rows are links, the progress list\*\*/);
    for (const stage of ["needs grilling", "needs slicing", "needs a brief", "ready", "building", "PR open", "merged"]) {
      expect(holds).toContain(`*${stage}*`);
    }
    expect(holds).toMatch(/last refreshed/);
    expect(holds).toMatch(/waits on[^.]*no link for,\s+such as a\s+release/);
    expect(holds).toMatch(/refresh keeps a wait no link records until it is\s+met/);
    // #1068: the label keeps a tracking issue from reading as a PRD, so its rows may be sub-issues.
    expect(holds).toMatch(/\*\*A row may be a sub-issue\*\*/);
    expect(holds).toMatch(/sub-issue list's order decides the rest/);
    expect(holds).not.toMatch(/never sub-issues/);
    expect(holds).toMatch(/closes when its last row merges/);
  });

  it("points to the readiness check for a row's stage rather than restating it", () => {
    expect(section(text, /What a tracking issue holds/)).toContain("](./readiness-check.md)");
  });
});

describe("When to block names the shared paid check", () => {
  it("blocks two changes owing the same paid check one on the other", () => {
    const rule = section(read(ISSUE_TRACKER), /When to block/);
    expect(rule).toMatch(/same paid check/);
    expect(rule).toMatch(/Grilling and briefing may run ahead/);
  });
});

describe("the glossary has the tracking issue and the readiness check", () => {
  const rowOf = (term: string): string =>
    read("GLOSSARY.md")
      .split("\n")
      .find((line) => line.startsWith(`| ${term} |`)) ?? "";

  /** "Queue" is retired (#1069): the tracking issue is the page, its blocked-by links the order. */
  it("has no Queue row, and a Tracking issue row that holds the order and avoids 'queue'", () => {
    expect(rowOf("Queue")).toBe("");
    expect(rowOf("Tracking issue").split("|")[2]).toMatch(/blocked-by links/);
    expect(rowOf("Tracking issue").split("|")[3]).toMatch(/"queue"/);
  });

  it("has a Readiness check row that avoids 'gate'", () => {
    expect(rowOf("Readiness check").split("|")[3]).toMatch(/"gate"/);
  });

  it("covers both progress lists in its Progress list row", () => {
    expect(rowOf("Progress list")).toMatch(/PRD PR/);
    expect(rowOf("Progress list")).toMatch(/tracking issue/);
    expect(rowOf("Progress list")).not.toMatch(/by hand|rebuilt by/);
  });
});

/** One home per rule: the stage names live in ticket-shape.md, the verdicts in the readiness check. */
describe("each rule has one home", () => {
  it("names the tracking issue's stages only in ticket-shape.md", () => {
    for (const file of [READINESS, ISSUE_TRACKER, "GLOSSARY.md", "AGENTS.md"]) {
      expect(read(file), file).not.toMatch(/\*needs slicing\*/);
    }
  });

  it("restates neither under skills/, which reads both at the pinned release (#976)", () => {
    const files = skillNames("skills").flatMap((name) =>
      fs
        .readdirSync(path.join("skills", name), { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".md"))
        .map((file) => path.join("skills", name, file)),
    );
    expect(files).toContain(path.join("skills", "work", "SKILL.md"));
    for (const file of files) {
      expect(read(file), file).not.toMatch(/needs slicing/i);
      expect(read(file), file).not.toMatch(/only make sense merged together/);
    }
    expect(read(path.join("skills", "work", "SKILL.md"))).toContain("docs/agents/readiness-check.md");
  });

  it("gives the readiness table only in the readiness check", () => {
    for (const file of [TICKET_SHAPE, ISSUE_TRACKER, path.join("docs", "agents", "triage-labels.md"), "GLOSSARY.md"]) {
      expect(read(file), file).not.toMatch(/Needs slicing/);
    }
  });
});
