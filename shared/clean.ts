/**
 * Cleanup of free text read from a hand-over (ADR 0005, ADR 0007): the one
 * function every piece of it passes through, whoever wrote it. The agent's
 * words, a maintainer's reply the agent quotes and red-check output all sit in
 * files the agent's runner can write, so all of them are cleaned the same way,
 * when a command reads them, and before the loop adds a string of its own.
 *
 * What it removes is #391's to strengthen. The floor is every HTML comment,
 * which is every marker the loop writes: text with none in it can neither
 * forge a marker nor hide an instruction from the human reading the record.
 * Beside it (#890): every invisible character a reader cannot see and a model
 * still reads (`INVISIBLE`), and every image, which a renderer fetches with
 * whatever its address carries, so an image can carry text out of the record
 * without anyone clicking. The loop's own severity chips are added after
 * `clean` (ADR 0007), so they are untouched.
 *
 * No imports, so a formatter can name the type without loading the reader.
 */

/**
 * Text that has been through `clean`. A formatter takes this, not `string`,
 * so a write built from unread text fails typechecking.
 */
export type Cleaned = string & { readonly __cleaned: unique symbol };

/**
 * Code the loop posts inside a fence it writes itself (#917): a review
 * finding's suggested change. A formatter that fences code takes this, and one
 * that writes prose takes `Cleaned`, so neither can be handed the other.
 */
export type Code = string & { readonly __code: unique symbol };

/**
 * An HTML comment, through its close or, unclosed, through the end of the
 * text, since that is how far a renderer hides it. It ends at the first
 * `-->`, which may be later than where a parser ends it (`<!-->`, `--!>`):
 * removing more than the comment is safe, and removing less is not.
 */
const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/**
 * The characters that render as nothing, or reorder what is around them, and
 * that a model still reads: word joiners and invisible operators
 * (`U+2060`-`U+2064`), zero-width space and non-joiner (`U+200B`, `U+200C`),
 * the byte-order mark (`U+FEFF`), the soft hyphen (`U+00AD`), Unicode tags
 * (`U+E0000`-`U+E007F`) and every bidi control (`U+202A`-`U+202E`,
 * `U+2066`-`U+2069`, `U+061C`, `U+200E`, `U+200F`). The zero-width joiner,
 * `U+200D`, is kept: compound emoji are made with it.
 */
const INVISIBLE = /[\u2060-\u2064\u200B\u200C\uFEFF\u00AD\u202A-\u202E\u2066-\u2069\u061C\u200E\u200F\u{E0000}-\u{E007F}]/gu;

/**
 * `text` with every `INVISIBLE` character removed: what a reader sees, and
 * what the secret scan reads (`shared/secrets.ts`), so a token split by an
 * invisible operator is read whole.
 */
export const visible = (text: string): string => text.replace(INVISIBLE, "");

/**
 * The opening of a Markdown image, inline (`![alt](url)`), by reference
 * (`![alt][ref]`, `![alt][]`) or shortcut (`![alt]`): every form starts so.
 */
const MARKDOWN_IMAGE = /!\[/g;

/**
 * An HTML tag a renderer fetches an image for: `<img>`, `<picture>`,
 * `<source>`, and `<image>`, which a browser reads as `<img>`; opening or
 * closing, in any case.
 */
const HTML_IMAGE = /<(\/?)(img|image|picture|source)(?=[\s/>]|$)/gi;

/**
 * A fence opener whose info string starts with `suggestion`, backticks or
 * tildes, matched anywhere on a line rather than only where CommonMark opens a
 * fence: a list item, a quote or a joined field (#895) can each put a run
 * there that opens one. GitHub renders such a block as a patch a human applies
 * in one click, and only the loop writes one (#917), around code it reads as
 * `Code` rather than prose.
 */
const SUGGESTION_OPENER = /(`{3,}|~{3,})([^\S\n]*)suggestion/gi;

/**
 * Code as the loop posts it inside a fence it writes (#917): every `INVISIBLE`
 * character removed, since an invisible or bidi character in code is the
 * Trojan-Source risk, and nothing else changed. A comment, an image or a
 * mention inside a fence renders as the characters it is, so it is posted as
 * written, and a human applying the suggestion commits what the agent wrote.
 */
export const code = (text: string): Code => visible(text) as Code;

/**
 * `text` with every HTML comment and every `INVISIBLE` character removed, and
 * every image made plain text: a Markdown image's `[` escaped, so it reads as
 * the characters it was written with, and an image tag's `<` written as
 * `&lt;`, so it reads as the tag. Code is not exempt (#895): a cleaned field
 * is joined with others into one body, where a fence one field leaves open is
 * closed by the next field's opener, so what `clean` took for code in one
 * field can render as Markdown in the body. Whatever the fences, no image is
 * left to render, at the cost of an image-like run in a code block reading as
 * escaped. For the same reason a ```` ```suggestion ```` opener is made an
 * ordinary code block's (`SUGGESTION_OPENER`): a suggested change is carried as
 * `Code` and fenced by the loop, so one written in prose would be code a
 * human applies that was cleaned as prose. Repeated until nothing changes, so a comment
 * split around another (`<!<!-- -->-- ... -->`), or an image or an opener
 * joined by removing one (`!<!-- -->[`), does not survive as the join of the
 * halves: what comes out holds no `<!--`, no `![` and no suggestion opener.
 */
export const clean = (text: string): Cleaned => {
  let cleaned = text;
  for (let previous = ""; previous !== cleaned; ) {
    previous = cleaned;
    cleaned = visible(cleaned.replace(COMMENT, ""))
      .replace(MARKDOWN_IMAGE, "!\\[")
      .replace(HTML_IMAGE, "&lt;$1$2")
      .replace(SUGGESTION_OPENER, "$1$2text");
  }
  return cleaned as Cleaned;
};
