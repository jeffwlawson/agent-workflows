import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The body of a tag's GitHub Release (#621): the install sentence, and an
 * **Adopter action** section listing what a repository running the loop must
 * do on moving its pin to this release.
 *
 * The section is read from `Adopter-Action: <sentence>` lines in the messages
 * of the commits between the previous `v*` tag and this one. A trailer lives in
 * the history the tag points at, so this reads it offline and a re-run reads
 * the same thing. Plain lines rather than `git interpret-trailers`: a squash
 * merge puts each commit's message end to end, so a trailer of an early commit
 * sits mid-body rather than in the final paragraph.
 *
 * The same trailers, scoped, are also written as `release-manifest.json`
 * (#856, ADR 0013): every release the tag's history holds, so a version check
 * reads the actions of every release it skips from one tokenless asset. Git
 * history stays the one source: a mistyped trailer in a tagged commit is
 * corrected by a later release, never by editing a Release body.
 *
 * Release policy for this repository, not something an adopter's install runs:
 * run from source by `publish.yml` like `sync-version.ts`, and excluded from
 * the build. Nothing built may import it.
 */

export const INSTALL =
  "Install without a registry token: npm install the tarball attached below, by its URL. Check it against the .sha256 beside it first.";

export const NO_ACTION = "No adopter action.";

export const NO_EARLIER_RELEASE = "No earlier release to compare with.";

/** Each commit a record: the separator, the short SHA on its own line, then the whole message. */
export const LOG_FORMAT = "%x1e%h%n%B";

const TRAILER = /^adopter-action:(.*)$/i;
const PULL_REQUEST = /\(#(\d+)\)\s*$/;
const SCOPED = /^per (box|app|repository):\s*(.*)$/i;

/** Where an action is done (#825): once per box, once in the App, in each repository, or unsaid. */
export type Scope = "per-box" | "per-app" | "per-repository" | "unscoped";

/** One `Adopter-Action:` trailer, as the manifest records it. */
export interface AdopterAction {
  readonly scope: Scope;
  /** The sentence, its `Per …:` prefix taken off into `scope`. */
  readonly text: string;
  /** The short SHA of the commit whose message carries the trailer. */
  readonly commit: string;
  /** The pull request the commit's subject ends in, where it ends in one. */
  readonly pullRequest?: number;
}

interface Trailer {
  readonly sentence: string;
  readonly sha: string;
  readonly pr: string | undefined;
}

/** Every trailer in `git log --format=LOG_FORMAT` text, in log order: oldest first, as `rangeOf` reads it. */
const trailers = (log: string): readonly Trailer[] => {
  const found: Trailer[] = [];
  for (const record of log.split("\x1e")) {
    const [sha = "", subject = "", ...rest] = record.replace(/\r/g, "").split("\n");
    if (sha.trim() === "") continue;
    const pr = PULL_REQUEST.exec(subject)?.[1];
    for (const line of rest) {
      const sentence = TRAILER.exec(line)?.[1]?.trim();
      if (sentence) found.push({ sentence, sha: sha.trim(), pr });
    }
  }
  return found;
};

/**
 * A code span, or a mention as `shared/clean.ts` reads one: `@` and a login,
 * or `@org/team`, where no letter, digit or `/` comes right before it.
 */
const SPAN_OR_MENTION = /(`[^`\n]*`)|(?<![\p{L}\p{N}/])@([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][\w-]*)?)/giu;

/**
 * A trailer's text with each mention broken as `shared/clean.ts` breaks one, a
 * zero-width joiner after its `@`, so the Release body notifies nobody (#682).
 * A mention in a code span notifies nobody already and is left as written, so
 * a command quoted there copies whole. Inlined rather than imported: this
 * script runs from source.
 */
const unmentioned = (text: string): string =>
  text.replace(SPAN_OR_MENTION, (match, span: string | undefined, name: string) => (span === undefined ? `@\u200D${name}` : match));

/**
 * The section, from `git log --format=LOG_FORMAT` text, or from `undefined`
 * where there is no earlier tag to read a range from.
 */
export const adopterActionSection = (log: string | undefined): string => {
  const heading = "## Adopter action\n\n";
  if (log === undefined) return `${heading}${NO_EARLIER_RELEASE}\n`;

  const items = trailers(log).map(({ sentence, sha, pr }) => `- ${unmentioned(sentence)} (${pr === undefined ? sha : `${sha}, #${pr}`})`);
  return `${heading}${items.length === 0 ? NO_ACTION : items.join("\n")}\n`;
};

/**
 * A release's actions, from the same log text the section reads. A trailer
 * whose scope prefix has no sentence after it is skipped, as one with no
 * sentence at all is.
 */
export const adopterActions = (log: string | undefined): readonly AdopterAction[] =>
  log === undefined
    ? []
    : trailers(log).flatMap(({ sentence, sha, pr }) => {
        const scoped = SCOPED.exec(sentence);
        const scope: Scope = scoped === null ? "unscoped" : (`per-${scoped[1]?.toLowerCase()}` as Scope);
        const text = scoped === null ? sentence : (scoped[2] ?? "").trim();
        if (text === "") return [];
        return [{ scope, text, commit: sha, ...(pr === undefined ? {} : { pullRequest: Number(pr) }) }];
      });

/** A `v<major>.<minor>.<patch>` tag's version, or `undefined` for any other name. */
export const semverOf = (tag: string): string | undefined => /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];

const compareSemver = (a: string, b: string): number => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) {
    const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};

/** One release as the manifest's caller read it from git: its tag, the tag before it, and the log between. */
export interface ReleaseRange {
  readonly tag: string;
  /** The nearest earlier `v*` tag, or `undefined` for a first release. */
  readonly previous: string | undefined;
  /** `git log --format=LOG_FORMAT previous..tag`, or `undefined` where `previous` is. */
  readonly log: string | undefined;
}

/** A release's entry in the manifest. */
export interface ManifestRelease {
  readonly tag: string;
  /** The range's start, or `null` for a first release, whose actions are then empty. */
  readonly previous: string | null;
  readonly adopterActions: readonly AdopterAction[];
}

/**
 * `release-manifest.json` (#856): every release up to and including `version`,
 * keyed by its version in ascending semver order, each with its scoped actions.
 * Cumulative, so a version check reads every action across skipped releases
 * from the latest release's one asset.
 */
export interface ReleaseManifest {
  readonly schema: 1;
  readonly version: string;
  readonly releases: Readonly<Record<string, ManifestRelease>>;
}

/** The manifest, from each release's range. A range whose tag is not `v<semver>` is left out. */
export const releaseManifest = (version: string, ranges: readonly ReleaseRange[]): ReleaseManifest => {
  const entries = ranges
    .flatMap((range) => {
      const semver = semverOf(range.tag);
      return semver === undefined ? [] : [{ semver, range }];
    })
    .sort((a, b) => compareSemver(a.semver, b.semver));
  const releases: Record<string, ManifestRelease> = {};
  for (const { semver, range } of entries) {
    releases[semver] = { tag: range.tag, previous: range.previous ?? null, adopterActions: adopterActions(range.log) };
  }
  return { schema: 1, version, releases };
};

/** The whole Release body. */
export const releaseNotes = (log: string | undefined): string => `${INSTALL}\n\n${adopterActionSection(log)}`;

// In the C locale, so `previousTag` can tell git's "no names found" by its words.
const git = (args: readonly string[]): string =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } });

/**
 * The nearest release tag, `v*` but not a pre-release `v*-*`, reachable from
 * `tag`'s parent, or `undefined` where there is none: the first release, or a
 * tag on a root commit. A `tag` git does not know is an error, never "no
 * earlier release", and so is any other failure of `git describe` than its
 * finding no tag to describe with (#682).
 */
const previousTag = (tag: string): string | undefined => {
  try {
    git(["rev-parse", "--verify", "--quiet", `${tag}^{commit}`]);
  } catch {
    console.error(`::error::${tag} names no commit in this checkout, so there is no range to read the Release's adopter actions from.`);
    process.exit(1);
  }
  try {
    git(["rev-parse", "--verify", "--quiet", `${tag}^`]);
  } catch {
    return undefined; // a root commit, which has no parent to describe from
  }
  try {
    return git(["describe", "--tags", "--abbrev=0", "--match", "v*", "--exclude", "v*-*", `${tag}^`]).trim() || undefined;
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (/No names found|No tags can describe/.test(stderr)) return undefined;
    console.error(`::error::The release before ${tag} could not be read, so there is no range to read the Release's adopter actions from: ${stderr.trim() || String(error)}`);
    process.exit(1);
  }
};

/** One release's range, read from this checkout's history. */
const rangeOf = (tag: string): ReleaseRange => {
  const previous = previousTag(tag);
  const log = previous === undefined ? undefined : git(["log", "--reverse", `--format=${LOG_FORMAT}`, `${previous}..${tag}`]);
  return { tag, previous, log };
};

/**
 * The manifest for `tag`: every `v<semver>` tag its history holds, itself
 * included, each read the way the Release body reads its own range. A tag
 * pushed after `tag`, or on a branch it does not contain, is not in it.
 */
const manifestFor = (tag: string): ReleaseManifest => {
  const version = semverOf(tag);
  previousTag(tag); // refuses a tag that names no commit
  if (version === undefined) {
    console.error(`::error::${tag} is not a v<major>.<minor>.<patch> tag, so it has no version to key a manifest by.`);
    process.exit(1);
  }
  const tags = git(["tag", "--merged", tag, "--list", "v*"]).split("\n").map((t) => t.trim()).filter((t) => semverOf(t) !== undefined);
  return releaseManifest(version, tags.map(rangeOf));
};

// Run by `publish.yml`, not when imported by a test: the same realpath guard
// `bundled-tree.ts` uses. The argument is the tag being released; the body is
// written to stdout, which the workflow puts in a file for `gh release create`.
// With `--manifest` first, stdout is `release-manifest.json` instead (#856).
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const manifest = args[0] === "--manifest";
  const rest = manifest ? args.slice(1) : args;
  const [tag] = rest;
  if (tag === undefined || rest.length !== 1 || tag.startsWith("-")) {
    console.error(`Usage: release-notes.ts [--manifest] <tag>. Refusing: ${args.join(" ")}`);
    process.exit(1);
  }
  process.stdout.write(manifest ? `${JSON.stringify(manifestFor(tag), null, 2)}\n` : releaseNotes(rangeOf(tag).log));
}
