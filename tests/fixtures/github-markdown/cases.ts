/**
 * The cases `clean`'s prose rules are checked against GitHub's own renderer
 * with (#391): each as the agent wrote it, as one cleaned field or as several
 * joined the way a formatter joins them. `record.ts` renders each, raw and
 * cleaned, and `rendered.json` keeps what GitHub answered, which
 * `tests/clean.test.ts` reads.
 */

/** The repository the renderer is given as context, so `#N` and `owner/repo#N` resolve as they would on the loop's own record. */
export const CONTEXT = "jeffwlawson/agent-workflows";

export interface Case {
  readonly name: string;
  /** The fields, each cleaned alone, then joined with a blank line between: one field is the plain case. */
  readonly fields: readonly string[];
  /** Whether the cleaned render keeps the raw render's tags, links aside. A reference definition's does not: escaped, it renders as a paragraph. */
  readonly sameTags: boolean;
}

const EVIL = "https://evil.example";

export const CASES: readonly Case[] = [
  { name: "mentions in prose", fields: ["Thanks @octocat, and _@octocat_ and **@github/security** will look."], sameTags: true },
  { name: "mentions in inline code", fields: ["Run `npm i @octocat/pkg`, then ask `@octocat`."], sameTags: true },
  { name: "mentions in a fenced block", fields: ["```\n@octocat wrote this\n```"], sameTags: true },
  {
    name: "closing keywords in prose",
    fields: [`Fixes #1, closes: ${CONTEXT}#2 and Resolved https://github.com/${CONTEXT}/issues/3.`],
    sameTags: true,
  },
  { name: "closing keywords in inline code", fields: ["`Fixes #1` and `closes #2`"], sameTags: true },
  { name: "closing keywords in a fenced block", fields: ["```\nFixes #1\n```"], sameTags: true },
  {
    name: "links in prose",
    fields: [`See ${EVIL}/x, www.evil.example, <${EVIL}/a> and [click here](${EVIL}/b "t"), beside https://github.com/${CONTEXT} and https://docs.github.com/en.`],
    sameTags: true,
  },
  { name: "a link by reference", fields: [`[the docs][r]\n\n[r]: ${EVIL}/x`], sameTags: false },
  { name: "an HTML link", fields: [`<a href="${EVIL}/c">the text</a> stays`], sameTags: true },
  { name: "links in inline code", fields: [`\`curl ${EVIL}/x\``], sameTags: true },
  { name: "links in a fenced block", fields: [`\`\`\`\ncurl ${EVIL}/x\n\`\`\``], sameTags: true },
  {
    name: "a fence one field leaves open, closed by the next",
    fields: ["Looks fine.\n\n```", `Ping @octocat. Fixes #1. See ${EVIL}/x.`, `\`\`\`\nThen @octocat, Fixes #1 and [x](${EVIL}/y) as prose.`],
    sameTags: true,
  },
  {
    name: "character references",
    fields: [`&#64;octocat and &commat;octocat. Fixes &#35;1, closes &num;2, [a](https&#58;//evil.example/a) and [b](&#47;&#47;evil.example/b).`],
    sameTags: true,
  },
  {
    name: "backslash escapes",
    fields: [`\\@octocat. Fixes \\#1. [e](https\\://evil.example/e) and [f](https://github.com\\.evil.example/f).`],
    sameTags: true,
  },
  {
    name: "schemes with fewer than two slashes",
    fields: ["[a](http:evil.example/a), [b](http:/evil.example/b), <http:evil.example/c> and http:/evil.example/d."],
    sameTags: true,
  },
  { name: "an email address and a github.com address", fields: [`Write to a@b.com, or see https://github.com/${CONTEXT}/issues.`], sameTags: true },
];
