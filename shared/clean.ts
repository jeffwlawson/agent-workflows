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

/** A line and its terminator, which CommonMark takes to be `\r\n`, `\r` or `\n`. */
const LINE = /([^\r\n]*)(\r\n|\r|\n|$)/g;

/** A fence opener `clean` trusts: at the margin, and for backticks, an info string with none. */
const OPENER = /^(?:(`{3,})[^`]*|(~{3,}).*)$/;

/**
 * A line GitHub may read as a fence, opening or closing, inside a container
 * or not. One that `clean` has not placed makes the text's code uncertain.
 */
const FENCE_LIKE = /^[\s>*+\-\d.)]*(?:`{3,}|~{3,})/;

/** What could start an HTML tag, an HTML block or an autolink. */
const ANGLE = /<\S/g;

/**
 * What could start an HTML block: a `<` that starts a line, indented up to
 * three spaces. A `<` within a line can open only inline HTML, and a fence
 * at the margin interrupts a paragraph whatever inline HTML is open in it.
 */
const BLOCK_ANGLE = /^ {0,3}<\S/gm;

/** A run of backticks, maximal. */
const BACKTICKS = /`+/g;

/**
 * Where `text` is code GitHub renders as written, as `[start, end)` pairs in
 * order, so an image there is code and not an image (#895). A fenced block,
 * and a code span; nothing is called code where GitHub could read it
 * otherwise, since code called prose costs only an escaped image in it, and
 * prose called code lets an image render:
 *
 * - A fence opens only at the margin, so no container (a list item, a
 *   blockquote) can end it early. A line that only looks like a fence
 *   anywhere else means no code at all.
 * - A code span only where every line's backticks pair within that line, so
 *   no pairing across lines differs from GitHub's, and on no line holding a
 *   `|`, which a table splits before it reads a span.
 * - No fence after the first `<` that starts a line outside code, which
 *   could open an HTML block, and no code span after the first `<` anywhere
 *   outside code, which could also open a tag whose attribute holds a
 *   backtick.
 */
const codeIn = (text: string): Array<readonly [number, number]> => {
  const fences: Array<readonly [number, number]> = [];
  const prose: Array<readonly [number, string]> = [];
  let open: { readonly at: number; readonly closer: RegExp } | undefined;
  for (const match of text.matchAll(LINE)) {
    const [whole, line = ""] = match;
    const at = match.index;
    if (whole === "" && at > 0) break;
    if (open !== undefined) {
      if (open.closer.test(line)) {
        fences.push([open.at, at + line.length]);
        open = undefined;
      }
    } else {
      const opener = OPENER.exec(line);
      if (opener !== null) {
        const [, ticks, tildes] = opener;
        const run = ticks ?? tildes ?? "";
        open = { at, closer: new RegExp(`^ {0,3}${run[0] === "`" ? "`" : "~"}{${run.length},}[ \\t]*$`) };
      } else if (FENCE_LIKE.test(line)) {
        return [];
      } else {
        prose.push([at, line]);
      }
    }
    if (whole === "") break;
  }
  if (open !== undefined) fences.push([open.at, text.length]);

  const spans: Array<readonly [number, number]> = [];
  for (const [at, line] of prose) {
    const found = spansIn(line);
    if (found === undefined) return fencesBefore(text, fences);
    if (!line.includes("|")) spans.push(...found.map(([start, end]) => [at + start, at + end] as const));
  }
  const kept = fencesBefore(text, fences);
  const code = [...kept, ...spans].sort(([a], [b]) => a - b);
  const limit = firstAngle(text, code, ANGLE);
  return [...kept, ...spans.filter(before(limit))].sort(([a], [b]) => a - b);
};

/** `fences` up to the first `<` outside them that could open an HTML block. */
const fencesBefore = (text: string, fences: Array<readonly [number, number]>): Array<readonly [number, number]> =>
  fences.filter(before(firstAngle(text, fences, BLOCK_ANGLE)));

/** The code spans in `line`, or `undefined` where a run of backticks in it is left unpaired. */
const spansIn = (line: string): Array<readonly [number, number]> | undefined => {
  const runs = [...line.matchAll(BACKTICKS)].map((run) => [run.index, run[0].length] as const);
  const spans: Array<readonly [number, number]> = [];
  let after = 0;
  for (let i = 0; i < runs.length; i++) {
    let [start, length] = runs[i] ?? [0, 0];
    let slashes = 0;
    while (start - slashes - 1 >= after && line[start - slashes - 1] === "\\") slashes++;
    if (slashes % 2 === 1) {
      start++;
      length--;
      if (length === 0) continue;
    }
    const closing = runs.findIndex(([, n], j) => j > i && n === length);
    if (closing === -1) return undefined;
    const [end, n] = runs[closing] ?? [0, 0];
    spans.push([start, end + n]);
    after = end + n;
    i = closing;
  }
  return spans;
};

/** Where the first match of `angle` outside `code` is, or the text's end. */
const firstAngle = (text: string, code: ReadonlyArray<readonly [number, number]>, angle: RegExp): number => {
  for (const { index } of text.matchAll(angle)) {
    if (!code.some(([start, end]) => index >= start && index < end)) return index;
  }
  return text.length;
};

const before =
  (limit: number) =>
  ([start]: readonly [number, number]): boolean =>
    start < limit;

/** `text`'s images made plain text, outside `code`. */
const plainImages = (text: string, code: ReadonlyArray<readonly [number, number]>): string => {
  let out = "";
  let at = 0;
  for (const [start, end] of [...code, [text.length, text.length] as const]) {
    out += text.slice(at, start).replace(MARKDOWN_IMAGE, "!\\[").replace(HTML_IMAGE, "&lt;$1$2") + text.slice(start, end);
    at = end;
  }
  return out;
};

/**
 * `text` with every HTML comment and every `INVISIBLE` character removed, and
 * every image outside code made plain text: a Markdown image's `[` escaped,
 * so it reads as the characters it was written with, and an image tag's `<`
 * written as `&lt;`, so it reads as the tag. Code (`codeIn`) is left as
 * written, so a suggestion commits what was suggested: nothing renders as an
 * image there. Comments and invisible characters go from code too, since a
 * marker is read from the text and not from what renders. Repeated until
 * nothing changes, so a comment split around another (`<!<!-- -->-- ... -->`),
 * or an image joined by removing one (`!<!-- -->[`), does not survive as the
 * join of the halves: what comes out holds no `<!--`, and no `![` outside
 * code.
 */
export const clean = (text: string): Cleaned => {
  let cleaned = text;
  for (let previous = ""; previous !== cleaned; ) {
    previous = cleaned;
    const visibleText = visible(cleaned.replace(COMMENT, ""));
    cleaned = plainImages(visibleText, codeIn(visibleText));
  }
  return cleaned as Cleaned;
};
