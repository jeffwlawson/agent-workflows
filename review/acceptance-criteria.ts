import { FIX_BEFORE_MERGE_LABEL, type Finding } from "../shared/review-findings.js";
import type { CriterionResult, CriterionRuling } from "../shared/review-output.js";

/**
 * The linked issue's acceptance criteria, checked one by one by every review
 * of a pull request that has a linked issue (#214).
 *
 * Read here, from the issue's text, rather than left to the model to find: the
 * list the review rules on is then the list the body shows, and a criterion
 * the review skipped is visible as skipped instead of absent. The review
 * reports each as met, changed on purpose with the reason, or unmet; an unmet
 * one is a fix-before-merge finding like any other.
 */

/** The id a criterion is handed to the review under, and a ruling names it by. */
export const criterionId = (index: number): string => `C${index + 1}`;

const HEADING = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
/**
 * A bold label on a line of its own, as a brief writes `**Acceptance criteria:**`,
 * or followed by a parenthetical and a colon, as `**Acceptance additions** (beside
 * the ones above):` is (#929). A bold lead-in to a sentence is not one, even where
 * the sentence ends in a colon (`**Also:** these must hold as well:`), since
 * reading it as a label would close the section and drop the items after it.
 */
const LABEL = /^ {0,3}\*\*([^*]+?)\*\*(?:\s*\([^)]*\)\s*:|:)?\s*$/;
const FENCE = /^ {0,3}(?:```|~~~)/;
const ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;
const CHECKLIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+(.*)$/;
const ACCEPTANCE = /\bacceptance\b/i;
/** An acceptance section titled as adding to the list in force rather than restating it (#929). */
const ADDITION = /\badd(?:ed|ition|itions|itional)\b/i;

const indentOf = (line: string): number => (/^\s*/.exec(line)?.[0] ?? "").length;

/**
 * The items of one section's list: an item at the list's outer indent starts a
 * criterion, and anything indented deeper (a wrapped line, a nested item) is
 * part of the one above it. A paragraph back at the outer indent ends it.
 */
const listItems = (lines: readonly string[]): string[] => {
  const outer = Math.min(
    ...lines.filter((line) => ITEM.test(line)).map(indentOf),
    Number.POSITIVE_INFINITY,
  );
  const items: string[][] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const item = ITEM.exec(line);
    if (item !== null && indentOf(line) === outer) {
      current = [item[2] ?? ""];
      items.push(current);
    } else if (current !== undefined && indentOf(line) > outer) {
      current.push(item === null ? line : (item[2] ?? ""));
    } else {
      current = undefined;
    }
  }
  return items.map((parts) => parts.map((part) => part.trim()).join(" ").trim()).filter(Boolean);
};

/** A text's lines with everything inside a code fence removed. */
const unfenced = (text: string): string[] => {
  let fenced = false;
  return text.split(/\r?\n/).filter((line) => {
    if (FENCE.test(line)) {
      fenced = !fenced;
      return false;
    }
    return !fenced;
  });
};

/**
 * Every section of one text whose title `title` matches, in order, with that
 * title. A section opens at a heading, or a bold label on a line of its own,
 * and runs to the next of either.
 */
const titledSections = (lines: readonly string[], title: RegExp): { title: string; lines: string[] }[] => {
  const sections: { title: string; lines: string[] }[] = [];
  let section: string[] | undefined;
  for (const line of lines) {
    const found = HEADING.exec(line)?.[1] ?? LABEL.exec(line)?.[1];
    if (found !== undefined) {
      section = title.test(found) ? [] : undefined;
      if (section !== undefined) sections.push({ title: found, lines: section });
      continue;
    }
    section?.push(line);
  }
  return sections;
};

/** The lines of every section of one text whose title `title` matches, in order. */
const sectionsTitled = (lines: readonly string[], title: RegExp): string[][] =>
  titledSections(lines, title).map((section) => section.lines);

/** One text's acceptance sections that list any items, in order, each marked as adding or restating. */
const acceptanceSections = (lines: readonly string[]): { adds: boolean; items: string[] }[] =>
  titledSections(lines, ACCEPTANCE)
    .map((section) => ({ adds: ADDITION.test(section.title), items: listItems(section.lines) }))
    .filter((section) => section.items.length > 0);

/**
 * Which text some of a brief's criteria came from, and how many (#929): the
 * issue's body, or one of its trusted comments by its index in the list
 * `readBrief` was handed.
 */
export type CriteriaFrom =
  | { readonly from: "body"; readonly count: number }
  | { readonly from: "comment"; readonly index: number; readonly count: number };

/**
 * The linked issue's **brief**: the one text its criteria are read from, and
 * every other section of it a workflow reads (#541). `lines` are that text's,
 * with code fences removed; `criteria` are its acceptance items, with any a
 * later text added; `sources` say which text each run of them came from, in
 * order.
 */
export interface Brief {
  readonly lines: readonly string[];
  readonly criteria: readonly string[];
  readonly sources: readonly CriteriaFrom[];
}

/**
 * The brief of a linked issue, read across its body and `comments` (its
 * trusted comments, oldest first) in order, one **acceptance section** at a
 * time. A section that restates the list replaces every criterion before it,
 * and the text it is in becomes the brief; a section titled as an addition
 * ("Acceptance addition", "Added acceptance criterion", "Additional acceptance
 * criteria") appends its items to the list in force (#929). Where no section
 * restates the list, the list in force is the body's **checklist**, and the
 * brief is the body. With neither, the body and no criteria, which is the case
 * the review's section is omitted for.
 *
 * A section opens at a heading or a bold label naming *acceptance*, and runs
 * to the next of either. Triage posts its brief as a comment on the issue as
 * filed (or appends it to the body), and the brief's criteria are the ones the
 * work was scoped to, superseding the body's own. A decision after it that adds
 * one is not a new brief, and replacing the list with it graded #927 on one
 * criterion of sixteen. The checklist fallback reads the body only, since a
 * checklist in a comment is somebody's notes rather than the issue asking for
 * anything. Nothing inside a code fence is read, for the same reason: a quoted
 * template is not a request.
 *
 * The one reader of "the latest brief": a section of it is read with
 * `briefSection`, so every section comes from the text the criteria did.
 */
export const readBrief = (body: string, comments: readonly string[] = []): Brief => {
  const bodyLines = unfenced(body);
  const texts = [bodyLines, ...comments.map(unfenced)];

  // The last section that restates the list, and every addition after it.
  let restated: { at: number; items: string[] } | undefined;
  let added: { at: number; items: string[] }[] = [];
  for (const [at, lines] of texts.entries()) {
    for (const { adds, items } of acceptanceSections(lines)) {
      if (adds) {
        added.push({ at, items });
      } else {
        restated = { at, items };
        added = [];
      }
    }
  }

  const runs: { at: number; items: string[] }[] = [];
  if (restated === undefined) {
    // An addition in the body may be checklist items, which the checklist already holds.
    const checklist = bodyLines.map((line) => CHECKLIST_ITEM.exec(line)?.[1]?.trim() ?? "").filter((item) => item !== "");
    runs.push({ at: 0, items: checklist });
    added = added.map(({ at, items }) => ({ at, items: at === 0 ? items.filter((item) => !checklist.includes(item)) : items }));
  } else {
    runs.push(restated);
  }
  runs.push(...added);

  // Runs are in the texts' order, so one count per text, in insertion order, is the order they were read.
  const counts = new Map<number, number>();
  for (const { at, items } of runs) {
    if (items.length > 0) counts.set(at, (counts.get(at) ?? 0) + items.length);
  }
  const sources = [...counts].map(
    ([at, count]): CriteriaFrom => (at === 0 ? { from: "body", count } : { from: "comment", index: at - 1, count }),
  );
  return {
    lines: texts[restated?.at ?? 0] ?? bodyLines,
    criteria: runs.flatMap((run) => run.items),
    sources,
  };
};

/** The criteria of a linked issue, as `readBrief` reads them. */
export const extractCriteria = (body: string, comments: readonly string[] = []): string[] => [
  ...readBrief(body, comments).criteria,
];

/**
 * The lines of the brief's last section whose heading or bold label `title`
 * matches, and that holds anything but blank lines, or `undefined` where it
 * has none.
 */
export const briefSection = (brief: Brief, title: RegExp): string[] | undefined =>
  sectionsTitled(brief.lines, title)
    .filter((lines) => lines.some((line) => line.trim() !== ""))
    .at(-1);

/**
 * The list items of the brief's last section `title` names, read as criteria
 * are: a wrapped or nested line belongs to the item above it. Empty where the
 * brief has no such section, or the section lists nothing.
 */
export const briefItems = (brief: Brief, title: RegExp): string[] =>
  listItems(
    sectionsTitled(brief.lines, title)
      .filter((lines) => listItems(lines).length > 0)
      .at(-1) ?? [],
  );

const NO_CRITERIA =
  "(The linked issue names no acceptance criteria this workflow could identify, or there is no linked issue, so there is nothing to rule on: leave `criteria` empty.)";

/**
 * The criteria as the review agent is shown them, each under the id a ruling
 * names, then the pull request's body: some criteria are about the pull
 * request itself ("the description says which tests…"), and those are checked
 * against its title and body.
 */
export const renderCriteriaForReview = (criteria: readonly string[], prBody: string): string => {
  if (criteria.length === 0) return NO_CRITERIA;
  const quoted = prBody.trim() === "" ? "> (empty)" : prBody.trim().split(/\r?\n/).map((line) => `> ${line}`.trimEnd()).join("\n");
  return [
    criteria.map((text, index) => `- \`${criterionId(index)}\`: ${text}`).join("\n"),
    "The pull request's body as it stands, for the criteria about the pull request itself:",
    quoted,
  ].join("\n\n");
};

/**
 * The review's rulings, made into the body's list and the findings they add.
 *
 * Every criterion handed over is listed once, in the issue's order. A ruling
 * naming a criterion the review was not handed is dropped, the first ruling on
 * one is the one kept, and one nobody ruled on is listed as **not checked**
 * rather than left out. An **unmet** criterion is a fix-before-merge finding at
 * the anchor the review gave it, which meets the repository's fix threshold
 * whatever its severity (#616); a **changed** one is not, and carries its
 * reason instead.
 */
export const applyCriteriaRulings = (
  criteria: readonly string[],
  rulings: readonly CriterionRuling[],
): { results: CriterionResult[]; findings: Finding[] } => {
  const ids = new Set(criteria.map((_, index) => criterionId(index)));
  const ruled = new Map<string, CriterionRuling>();
  for (const ruling of rulings) {
    if (!ids.has(ruling.id)) {
      console.warn(`Dropping a ruling on criterion ${ruling.id}, which this review was not handed.`);
      continue;
    }
    if (ruled.has(ruling.id)) {
      console.warn(`Dropping a second ruling on criterion ${ruling.id}.`);
      continue;
    }
    ruled.set(ruling.id, ruling);
  }

  const results: CriterionResult[] = [];
  const findings: Finding[] = [];
  criteria.forEach((text, index) => {
    const id = criterionId(index);
    const ruling = ruled.get(id);
    if (ruling === undefined) {
      results.push({ id, text, status: "unchecked" });
      return;
    }
    const reason = ruling.status === "met" ? undefined : ruling.reason;
    results.push({ id, text, status: ruling.status, ...(reason === undefined ? {} : { reason }) });
    if (ruling.status === "unmet") {
      findings.push({
        title: `Acceptance criterion not met: ${text}`,
        path: ruling.path,
        line: ruling.line,
        severity: ruling.severity,
        // Whatever it was rated (#616): an approval over a criterion this
        // review says is unmet is the contradiction the threshold must not make.
        alwaysMeets: true,
        // A criterion only a maintainer can meet (#974), such as a paid eval.
        ...(ruling.maintainerOnly === true ? { maintainerOnly: true as const } : {}),
        body: [
          `**${FIX_BEFORE_MERGE_LABEL}.** The linked issue's acceptance criterion is not met: "${text}".`,
          ruling.reason,
          "If this pull request departs from it on purpose, say why in its body, and the next review records the criterion as changed.",
        ]
          .filter((part) => part !== undefined && part !== "")
          .join(" "),
      });
    }
  });
  return { results, findings };
};
