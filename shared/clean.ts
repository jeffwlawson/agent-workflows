/**
 * Cleanup of free text read from a hand-over (ADR 0005, ADR 0007): the one
 * function every piece of it passes through, whoever wrote it. The agent's
 * words, a maintainer's reply the agent quotes and red-check output all sit in
 * files the agent's runner can write, so all of them are cleaned the same way,
 * when a command reads them, and before the loop adds a string of its own.
 *
 * The floor is every HTML comment,
 * which is every marker the loop writes: text with none in it can neither
 * forge a marker nor hide an instruction from the human reading the record.
 * Beside it (#890): every invisible character a reader cannot see and a model
 * still reads (`INVISIBLE`), and every image, which a renderer fetches with
 * whatever its address carries, so an image can carry text out of the record
 * without anyone clicking. The loop's own severity chips are added after
 * `clean` (ADR 0007), so they are untouched.
 *
 * And three rules for prose (#391), each of which makes something GitHub
 * would act on into text that reads the same and links nothing: a mention
 * (`@name`, `@org/team`), which pings a person or wakes a bot; a closing
 * keyword with its reference (`Fixes #12`), which closes another issue on
 * merge; and a link to a host the loop does not post links to. Each is
 * neutralised with a zero-width joiner (`U+200D`, `JOINER`): `@\u200Dname`,
 * `#\u200D12`, `evil\u200D.com`. GitHub's renderer links none of them, in
 * prose, inside inline code or inside a fence, which the fixtures in
 * `tests/fixtures/github-markdown/` record, and the text reads as it was
 * written. Unlike backticks, an invisible character cannot unbalance the
 * Markdown around it, wherever a joined field's fences put it. The joiner is
 * the one invisible character `clean` keeps, so the rules run inside its
 * fixpoint loop and do not undo each other.
 *
 * Each rule reads what GitHub reads rather than what is written: a
 * character reference (`&#64;`) is made the characters it is written with
 * before the rules run, and a link is judged where it goes, decoded and
 * resolved with the WHATWG `URL` (`refusedHost`), so `https\://` and
 * `http:evil.com` are the addresses they spell.
 *
 * The loop's own mentions, `Closes #N` and links are added after `clean`
 * (ADR 0007), so these rules never see them.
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
export const clean = (text: string, allowed: Allowed): Cleaned => cleaning(text, allowed).text;

/**
 * `clean`, and what its three prose rules changed (#391), in the order they
 * changed it: each mention by its name, each closing reference as written,
 * each link by its host. A command logs it beside its writes. What the
 * floor removes (comments, invisible characters, images) is not reported:
 * the report says what the record would have acted on, and it never repeats
 * more of the text than the name, the reference or the host.
 *
 * Every rule runs on every pass of the loop, so a link that removing a
 * comment joins (`https:<!-- -->//evil.com`) is caught, and so is a comment
 * opener that removing a link joins (`<!-[-x](https://evil.com)`).
 */
export const cleaning = (text: string, allowed: Allowed): Cleaning => {
  const changes: Change[] = [];
  const isAllowed = allowedHost(allowed.hosts);
  let cleaned = text;
  for (let previous = ""; previous !== cleaned; ) {
    previous = cleaned;
    cleaned = visible(cleaned.replace(COMMENT, ""))
      .replace(MARKDOWN_IMAGE, "!\\[")
      .replace(HTML_IMAGE, "&lt;$1$2")
      .replace(SUGGESTION_OPENER, "$1$2text");
    cleaned = neutraliseReferences(cleaned);
    cleaned = neutraliseLinks(cleaned, isAllowed, changes);
    cleaned = neutraliseClosing(cleaned, isAllowed, changes);
    cleaned = neutraliseMentions(cleaned, changes);
  }
  return { text: cleaned as Cleaned, changes };
};

/**
 * What `cleaning` is told to keep: the hosts, beside `github.com` and its
 * subdomains, whose links stay links. Required, with no default, so a caller
 * cannot leave out `GITHUB_SERVER_URL`'s host and have the server's own links
 * cut to their host on GitHub Enterprise Server (#391): it says `onServer`.
 */
export interface Allowed {
  /** Host names, such as `GITHUB_SERVER_URL`'s on GitHub Enterprise Server. Compared without case. */
  readonly hosts: readonly string[];
}

/**
 * What `clean` keeps for a command on `server`, its `GITHUB_SERVER_URL`: that
 * address's host, where it is an address with one. Empty keeps `github.com`'s
 * alone, as in a local run with no server set.
 */
export const onServer = (server: string): Allowed => {
  if (server === "") return { hosts: [] };
  try {
    return { hosts: [new URL(server).hostname] };
  } catch {
    return { hosts: [] };
  }
};

/** One thing a prose rule neutralised. */
export type Change =
  | { readonly rule: "mention"; readonly name: string }
  | { readonly rule: "closing-keyword"; readonly reference: string }
  | { readonly rule: "link"; readonly host: string };

/** Cleaned text, and what the prose rules changed in it. */
export interface Cleaning {
  readonly text: Cleaned;
  readonly changes: readonly Change[];
}

/** A change as one line of a log: the rule, and the name, the reference or the host. */
export const describeChange = (change: Change): string =>
  change.rule === "mention"
    ? `neutralised the mention @${change.name}`
    : change.rule === "closing-keyword"
      ? `neutralised the closing reference ${change.reference}`
      : `replaced a link to ${change.host} with its host`;

/**
 * The zero-width joiner, which every prose rule neutralises with: put after
 * an `@`, a `#` or a `//`, or before a host's dot, it ends the run GitHub
 * links, and it shows nothing.
 */
const JOINER = "\u200D";

/** `host` as text that links nothing: a joiner before each dot, so neither GitHub nor a `www.` autolink reads it as a host. */
const unlinked = (host: string): string => host.replaceAll(".", `${JOINER}.`);

const allowedHost =
  (hosts: readonly string[]) =>
  (host: string): boolean => {
    const name = host.toLowerCase().replace(/\.$/, "");
    return name === "github.com" || name.endsWith(".github.com") || hosts.some((allowed) => allowed.toLowerCase() === name);
  };

/**
 * A character reference GitHub's renderer or a browser decodes before
 * anything is linked (#391): numeric, with its `;` or without, since a browser
 * reads `&#58` in an attribute as `:`; and named, with its `;`, such as
 * `&commat;`, `&num;` and `&colon;`. Left whole, `&#64;octocat` would be a
 * mention, `Fixes &#35;12` a closing reference and `https&#58;//` an address
 * that none of the rules below read as one. The four the image rule and an
 * ordinary text write, `&amp;`, `&lt;`, `&gt;` and `&quot;`, decode to
 * nothing a rule acts on, and are kept.
 */
const CHARACTER_REFERENCE = /&(#(?=\d{1,7}|[xX][0-9a-fA-F]{1,6})|(?=(?!(?:amp|lt|gt|quot);)[A-Za-z][A-Za-z0-9]{1,31};))/g;

/**
 * Every character reference made the characters it is written with, so
 * nothing decodes it and it reads as written, in prose and in code alike: a
 * joiner after a numeric one's `#`, since after its `&` it would leave `#64`
 * for GitHub to link as an issue, and after a named one's `&`. Not reported:
 * it is not itself a mention, a reference or a link, and what it would have
 * decoded to is what the rules then never see.
 */
const neutraliseReferences = (text: string): string =>
  text.replace(CHARACTER_REFERENCE, `&$1${JOINER}`);

/**
 * `address` as GitHub's renderer hands it on: each backslash escape of ASCII
 * punctuation made the character it escapes (`https\://` is `https://`), and
 * the four character references `neutraliseReferences` keeps decoded.
 */
const decoded = (address: string): string =>
  address
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/&(amp|lt|gt|quot);/g, (_reference, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[name] ?? "");

/**
 * The bases a link is resolved against, as a browser resolves it on the page:
 * both schemes, since `http:evil.com` is on the page's own host where the page
 * is `http:` and on `evil.com` where it is `https:`, and either is a page
 * GitHub, a proxy or a mail client may show the text on.
 */
const BASES = ["https://github.com/", "http://github.com/"] as const;

/**
 * Where a link to `address` goes, judged as a browser judges it (#391): the
 * address decoded as GitHub decodes it, and as written, since an autolink is
 * not decoded and a backslash in it is a browser's slash, each resolved with
 * the WHATWG `URL` against each of `BASES`; refused where any is refused. `undefined` where every resolution is to an
 * allowed host over `http:` or `https:`, or is a `mailto:`; otherwise what
 * the refusal shows: the host, or the scheme where there is none. One that
 * does not resolve is refused (fail closed). A bare `www.` address is
 * resolved as GitHub autolinks it, over `http:`.
 */
const refusedHost = (address: string, isAllowed: (host: string) => boolean): string | undefined => {
  const written = address.trim().replace(/^<([\s\S]*)>$/, "$1");
  for (const target of new Set([decoded(written), written])) {
    const host = resolvedHost(target, isAllowed);
    if (host !== undefined) return host;
  }
  return undefined;
};

/** `refusedHost` for one spelling of the address. */
const resolvedHost = (target: string, isAllowed: (host: string) => boolean): string | undefined => {
  const absolute = /^www\./i.test(target) ? `http://${target}` : target;
  for (const base of BASES) {
    let url: URL;
    try {
      url = new URL(absolute, base);
    } catch {
      // Shown as what follows its scheme, up to its path.
      return target.replace(/^[a-z][a-z0-9+.-]*:/i, "").replace(/^[\\/]+/, "").split(/[\\/?#]/)[0] || "an address";
    }
    if (url.protocol === "mailto:") continue;
    if ((url.protocol === "http:" || url.protocol === "https:") && isAllowed(url.hostname)) continue;
    return url.hostname === "" ? url.protocol.replace(/:$/, "") : url.hostname;
  }
  return undefined;
};

/**
 * An address GitHub, or a browser handed it, reads as on another host: one
 * with a scheme and `//`; `http:` or `https:` and a single slash; one starting
 * `//` where a link's destination or an attribute can start, which a browser
 * reads as on another host; and a bare `www.`, which GitHub autolinks. Either
 * slash of `//` may be a backslash, and any of the scheme's colon, its
 * slashes and the `www.` dot may be backslash-escaped. Runs to the next space
 * or delimiter; trailing punctuation is trimmed by `trimmed`, as GitHub trims
 * it.
 */
const ADDRESS =
  /(?:\b[a-z][a-z0-9+.-]*\\?:(?:\\?[\\/]){2}|\bhttps?\\?:\\?[\\/]|(?<=^|[\s(<="'])(?:\\?[\\/]){2}(?=[^\s\\/]+\.)|(?<![\p{L}\p{N}_.-])www\\?\.)[^\s<>"'`]*/giu;

/** `address` without the punctuation GitHub leaves out of an autolink: a sentence's last character, and an unmatched `)`. */
const trimmed = (address: string): string => {
  let end = address;
  for (let previous = ""; previous !== end; ) {
    previous = end;
    end = end.replace(/[?!.,:;*_~]+$/, "");
    if (end.endsWith(")") && (end.match(/\(/g)?.length ?? 0) < (end.match(/\)/g)?.length ?? 0)) end = end.slice(0, -1);
  }
  return end;
};

/**
 * An autolink as CommonMark reads one, `<scheme:…>` with any scheme of two
 * characters or more, so `<http:evil.com>` too, or `<//…>` and `<www.…>`: its
 * brackets go with it, so no `<host>` is left to read as a tag.
 */
const AUTOLINK = /<((?:[a-z][a-z0-9+.-]{1,31}:|[\\/]{2})[^\s<>]*|www\.[^\s<>]*)>/gi;

/** The value of an attribute a browser follows as an address, in an HTML tag, quoted or not. */
const ATTRIBUTE = /\s(?:href|src|srcset|action|formaction|cite|longdesc|poster|background|data|ping|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/** An HTML tag, opening or closing, through its `>`. */
const HTML_TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi;

/** A reference definition, `[label]: destination`, at the start of a line, its destination perhaps on the next. */
const REFERENCE = /^( {0,3})\[((?:[^\[\]\\\n]|\\.)+)\]:[^\S\n]*\n?[^\S\n]*(<[^<>\n]*>|\S+)(.*)$/gm;

/**
 * An inline link, `[text](destination "title")`: the text with no bracket in
 * it but an escaped one, and the destination in `<>` or with balanced
 * parentheses one level deep.
 */
const INLINE_LINK = /(?<!\\)\[((?:[^\[\]\\]|\\.)*)\]\([^\S\n]*\n?[^\S\n]*(<[^<>\n]*>|(?:[^\s()]|\([^\s()]*\))*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g;

/**
 * Every link to a host `isAllowed` refuses, made its host in text that links
 * nothing (`unlinked`), the link's own text kept as text: a tag carrying
 * one in an attribute (`<a href>`) is removed and what it wrapped kept; a
 * reference definition is escaped, so `[text][label]` links nothing; an
 * inline link is its text and the host; an autolink (`<…>`), a bare address
 * and a `www.` one are the host.
 */
const neutraliseLinks = (text: string, isAllowed: (host: string) => boolean, changes: Change[]): string => {
  const refused = (address: string): string | undefined => {
    const host = refusedHost(address, isAllowed);
    if (host !== undefined) changes.push({ rule: "link", host });
    return host;
  };
  return text
    .replace(HTML_TAG, (tag) => {
      // Every value a browser would follow is judged as an address, and so is any address in the tag.
      const values = [...tag.matchAll(ATTRIBUTE)].map(([, double, single, bare]) => double ?? single ?? bare ?? "");
      const hosts = [...values.map((value) => refused(value)), ...[...tag.matchAll(ADDRESS)].map(([address]) => refused(trimmed(address)))];
      return hosts.some((host) => host !== undefined) ? "" : tag;
    })
    .replace(REFERENCE, (definition, indent: string, label: string, destination: string) => {
      const host = refused(destination);
      return host === undefined ? definition : `${indent}\\[${label}]: ${unlinked(host)}`;
    })
    .replace(INLINE_LINK, (link, label: string, destination: string) => {
      const host = refused(destination);
      return host === undefined ? link : `${label} (${unlinked(host)})`;
    })
    .replace(AUTOLINK, (autolink, address: string) => {
      const host = refused(address);
      return host === undefined ? autolink : unlinked(host);
    })
    .replace(ADDRESS, (match) => {
      const address = trimmed(match);
      const host = refused(address);
      return host === undefined ? match : `${unlinked(host)}${match.slice(address.length)}`;
    });
};

/**
 * One of the nine closing keywords, in any case, a colon or space after it,
 * and the reference GitHub would close: `#N`, `owner/repo#N`, or an address
 * of an issue or a pull request, each perhaps with its punctuation
 * backslash-escaped (`Fixes \\#12`), which GitHub reads as the character.
 */
const CLOSING =
  /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:?\s*)(\\?#\d+|[\w.-]+\/[\w.-]+\\?#\d+|[a-z][a-z0-9+.-]*\\?:(?:\\?\/){2}(?:\\.|[^\s/\\])+(?:\\?\/[\w.-]+){2}\\?\/(?:issues|pull)\\?\/\d+)/gi;

/** A closing keyword's reference: as written, and the issue it names, in the repository it names where it names one. */
export interface ClosingReference {
  readonly written: string;
  /** `owner/repo`, where the reference names a repository; a bare `#N` names none. */
  readonly repository?: string;
  readonly number: number;
}

/**
 * Every reference a closing keyword in `text` makes, as GitHub would read it
 * from a pull request's body or a commit's message: what `checkBundle`
 * holds a commit's message to (#391), which is never rewritten.
 */
export const closingReferences = (text: string): readonly ClosingReference[] =>
  [...text.matchAll(CLOSING)].map(([, , , written = ""]) => {
    const plain = decoded(written);
    const [, repository, number = "0"] = /^(?:([\w.-]+\/[\w.-]+)#|#)(\d+)$/.exec(plain) ?? /\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)$/.exec(plain) ?? [];
    return { written, ...(repository === undefined ? {} : { repository }), number: Number(number) };
  });

/**
 * Every closing keyword's reference made one GitHub links nothing to and so
 * closes nothing with: a joiner after its `#`, or, in an address on a host
 * `isAllowed` keeps, after the scheme's `:`, before each dot of the host and
 * before the number. The keyword is left as it is.
 */
const neutraliseClosing = (text: string, isAllowed: (host: string) => boolean, changes: Change[]): string =>
  text.replace(CLOSING, (match, keyword: string, between: string, reference: string) => {
    if (reference.includes("#")) {
      changes.push({ rule: "closing-keyword", reference });
      return `${keyword}${between}${reference.replace("#", `#${JOINER}`)}`;
    }
    // Written as GitHub reads it, so an escaped address is judged and rewritten whole.
    const plain = decoded(reference);
    const [, scheme = "", host = "", path = "", number = ""] = /^([^:]+):\/\/([^/]+)(\/.*\/)(\d+)$/.exec(plain) ?? [];
    // An address on another host closes nothing, and the link rule has already made it its host.
    if (host === "" || refusedHost(plain, isAllowed) !== undefined) return match;
    changes.push({ rule: "closing-keyword", reference });
    return `${keyword}${between}${scheme}:${JOINER}//${unlinked(host)}${path}${JOINER}${number}`;
  });

/**
 * A mention as GitHub reads one: `@` and a login, or `@org/team`, where no
 * letter, digit or `/` comes right before it, so an email address (`a@b.com`)
 * and a path in an address are not one.
 */
const MENTION = /(?<![\p{L}\p{N}/])@([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][\w-]*)?)/giu;

/** Every mention made one GitHub links nothing to and notifies no one of: a joiner after its `@`. */
const neutraliseMentions = (text: string, changes: Change[]): string =>
  text.replace(MENTION, (_mention, name: string) => {
    changes.push({ rule: "mention", name });
    return `@${JOINER}${name}`;
  });

/**
 * GitHub's limit on the body of an issue, a pull request, an issue comment, a
 * review and a review comment or reply: a longer one fails the write rather
 * than posting cut (#391).
 */
export const BODY_LIMIT = 65_536;

/** The line a part cut to fit ends with: the loop's, never the agent's. */
export const TRUNCATED = `_The loop truncated the text above to fit GitHub's ${BODY_LIMIT.toLocaleString("en-US")}-character limit on a body._`;

/**
 * A body within `limit` (#391), cut where it has to be in the agent's parts
 * and never in the loop's own text. `render` builds the body, passing each
 * cleaned part it joins through `part` and adding its own text, markers,
 * status lines and `Closes #N`, after. Rendered whole first; over `limit`,
 * rendered again with every part longer than a cap cut to it (`cut`), the cap
 * the largest that fits, so the shortest parts keep the most. Counted in
 * JavaScript string length, which is never less than GitHub's count.
 *
 * Where the loop's own text alone is over `limit`, every part is cut to its
 * truncation line and the body is still over: the write is refused as it
 * would have been.
 */
export const fitted = (render: (part: (text: Cleaned) => Cleaned) => string, limit: number = BODY_LIMIT): string => fitting(render, limit).body;

/**
 * `fitted`'s body, and the `part` it was rendered with, for a caller that
 * renders the same parts again (a review body before and after its threads
 * resolve) and has to cut them the same way.
 */
export const fitting = (
  render: (part: (text: Cleaned) => Cleaned) => string,
  limit: number = BODY_LIMIT,
): { readonly body: string; readonly part: (text: Cleaned) => Cleaned } => {
  const whole = (text: Cleaned): Cleaned => text;
  const body = render(whole);
  if (body.length <= limit) return { body, part: whole };
  // A part is cut only where cutting shortens it: a short one would grow by its truncation line.
  const capped =
    (cap: number) =>
    (text: Cleaned): Cleaned => {
      if (text.length <= cap) return text;
      const shorter = cut(text, cap);
      return shorter.length < text.length ? shorter : text;
    };
  let fits = -1;
  for (let low = 0, high = body.length; low <= high; ) {
    const cap = Math.floor((low + high) / 2);
    if (render(capped(cap)).length <= limit) {
      fits = cap;
      low = cap + 1;
    } else {
      high = cap - 1;
    }
  }
  const part = capped(Math.max(fits, 0));
  return { body: render(part), part };
};

/**
 * `text` cut to its first `cap` characters, never between the halves of a
 * surrogate pair, with a fence it leaves open closed, so the loop's text that
 * follows is not read as code, and `TRUNCATED` after it.
 */
const cut = (text: Cleaned, cap: number): Cleaned => {
  let end = Math.max(0, Math.min(cap, text.length));
  if (end > 0 && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
  const kept = text.slice(0, end);
  const fence = openFence(kept);
  return `${kept}${fence === undefined ? "" : `\n${fence}`}\n\n${TRUNCATED}` as Cleaned;
};

/** The fence a text leaves open at its end, as the run that would close it, or `undefined` where it leaves none. */
const openFence = (text: string): string | undefined => {
  let open: string | undefined;
  for (const line of text.split("\n")) {
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (run === null) continue;
    const [, fence = "", rest = ""] = run;
    if (open === undefined) {
      // A backtick fence whose info string holds a backtick opens nothing.
      if (!(fence.startsWith("`") && rest.includes("`"))) open = fence;
    } else if (fence[0] === open[0] && fence.length >= open.length && rest.trim() === "") {
      open = undefined;
    }
  }
  return open;
};
