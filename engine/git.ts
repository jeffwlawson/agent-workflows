/**
 * The engine's door to git, beside `github.ts`'s door to GitHub's API: the
 * write types git makes (`pushRef`, `deleteRef`); a fetch, which reads the
 * remote with a token and changes nothing there; a merge of the base branch,
 * which fetches it so and changes only the checkout; a bundle check, and a
 * read of the commits a branch brings, both reads that hold no token; and a rewrite of commit messages, which makes
 * new commits in the repository, moves no ref and holds no token either.
 *
 * Each runs `git` in a repository the backend is bound to, with the
 * environment it is handed and only two additions: `GIT_TERMINAL_PROMPT=0`,
 * and, on a write or a fetch, the token as an `http.extraHeader` set through
 * `GIT_CONFIG_*`. So the token is in no argument, where a process listing
 * would show it, and in no file, where whatever next runs in the repository
 * could read it. The environment is handed in rather than read, since the
 * engine reads none (ADR 0005), and whoever builds it keeps any proxy the
 * process was given, so git leaves the way the API calls do.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Backend, Call, GitWriteType, Lease } from "./writer.js";

const run = promisify(execFile);

/** The environment a git spawn starts from, before the engine's additions. */
export type GitEnvironment = Readonly<Record<string, string>>;

/** A repository git runs in: its directory, and the environment each spawn there starts from. */
export interface GitRepository {
  readonly dir: string;
  readonly env: GitEnvironment;
}

/** The remote a run pushes to for `repo` (`owner/name`). */
export const githubRemote = (repo: string): string => `https://github.com/${repo}.git`;

/**
 * A git command that failed, with git's own reason for it. `leaseLost` is a
 * push or a delete refused because the ref was not where its lease said.
 */
export class GitError extends Error {
  constructor(
    message: string,
    readonly leaseLost = false,
  ) {
    super(message);
    this.name = "GitError";
  }
}

/** One ref's line of `git push --porcelain`: its flag, and git's summary of what it did. */
interface Pushed {
  readonly flag: string;
  readonly summary: string;
}

/** The line for `ref` in porcelain `output`, where git wrote one. */
const pushedLine = (output: string, ref: string): Pushed | undefined => {
  for (const line of output.split("\n")) {
    const [flag, refs, summary] = line.split("\t");
    if (flag === undefined || refs === undefined || summary === undefined) continue;
    if (refs.endsWith(`:${ref}`)) return { flag, summary };
  }
  return undefined;
};

/** Git's last word on stderr, which is its reason where it gives one. */
const lastLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1) ?? "";

const outputOf = (error: unknown, stream: "stdout" | "stderr"): string => {
  const value = typeof error === "object" && error !== null ? (error as Record<string, unknown>)[stream] : undefined;
  return typeof value === "string" ? value : "";
};

const leaseArgument = (ref: string, lease: Lease): string => `--force-with-lease=${ref}:${"tip" in lease ? lease.tip : ""}`;

/** `env` with the token as git's `http.extraHeader`, through `GIT_CONFIG_*`. */
const authorized = (env: GitEnvironment, token: string): GitEnvironment => ({
  ...env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.extraHeader",
  GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
});

/** `ref`, refused where it is not a full ref name. */
const fullRef = (ref: string): string => {
  if (!ref.startsWith("refs/")) throw new GitError(`\`${ref}\` is not a full ref name; name it as \`refs/heads/${ref}\`.`);
  return ref;
};

/**
 * The git writes, pushing to `remote` from `repository` with `token`. A ref is
 * a full ref name, since git takes a commit pushed to a bare name only where
 * the ref already exists.
 */
export const gitWrites = (repository: GitRepository & { readonly remote: string }, token: string): Pick<Backend, GitWriteType> => {
  const env = authorized(repository.env, token);

  /** `git push` of `refspec` under `lease`: `applied`, or `unchanged` where the ref was already there. */
  const push = async (call: Call, ref: string, refspec: string, lease: Lease): Promise<{ readonly outcome: "applied" | "unchanged" }> => {
    fullRef(ref);
    const output = await call("git push", async () => {
      try {
        const { stdout } = await run(
          "git",
          ["push", "--porcelain", "--no-verify", leaseArgument(ref, lease), repository.remote, refspec],
          { cwd: repository.dir, env, encoding: "utf8" },
        );
        return stdout;
      } catch (error) {
        const pushed = pushedLine(outputOf(error, "stdout"), ref);
        if (pushed !== undefined && pushed.flag === "!") {
          throw new GitError(`rejected: ${pushed.summary}`, pushed.summary.includes("stale info"));
        }
        throw new GitError(lastLine(outputOf(error, "stderr")) || (error instanceof Error ? error.message : String(error)));
      }
    });
    return { outcome: pushedLine(output, ref)?.flag === "=" ? "unchanged" : "applied" };
  };

  return {
    pushRef: (call, { ref, commit, lease }) => push(call, ref, `${commit}:${ref}`, lease),
    deleteRef: (call, { ref, lease }) => push(call, ref, `:${ref}`, lease),
  };
};

/**
 * What git can fetch for a command with a token: a read of the remote, which
 * changes nothing there, so it is no write and goes through no writer. It
 * changes only the repository it fetches into.
 */
export interface GitFetcher {
  /**
   * `ref` on the remote fetched to `into` in the repository, over whatever
   * `into` held: the commit fetched. Both are full ref names. A ref the
   * remote does not have throws, and leaves `into` as it was.
   */
  fetchRef(ref: string, into: string): Promise<string>;
}

/** The fetcher into `repository`, from `remote`, with `token`. */
export const gitFetcher = (repository: GitRepository & { readonly remote: string }, token: string): GitFetcher => {
  const env = authorized(repository.env, token);
  const git = async (args: readonly string[]): Promise<string> => {
    try {
      return (await run("git", args, { cwd: repository.dir, env, encoding: "utf8" })).stdout;
    } catch (error) {
      throw new GitError(lastLine(outputOf(error, "stderr")) || (error instanceof Error ? error.message : String(error)));
    }
  };
  return {
    fetchRef: async (ref, into) => {
      await git(["fetch", "--quiet", "--no-tags", repository.remote, `+${fullRef(ref)}:${fullRef(into)}`]);
      return (await git(["rev-parse", "--verify", `${into}^{commit}`])).trim();
    },
  };
};

/** One head a bundle carries: the ref it names, and the commit there. */
export interface BundleHead {
  readonly ref: string;
  readonly commit: string;
}

/**
 * One commit of a first-parent log: its parents, in git's order, and the
 * values of each trailer key asked for, as git's own trailer parser reads
 * them, by key, with no entry for a key the commit does not carry.
 */
export interface LoggedCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly trailers: Readonly<Record<string, readonly string[]>>;
}

/**
 * The lines a commit adds to one file: where each is in the file as the
 * commit leaves it, from 1, and what it says. A file the commit renames is
 * here with `from`, the path it had, whether or not it adds a line: a rename
 * adds none of the lines it moves, so what reads a line by the file it is in
 * has to know the file was another one before.
 */
export interface AddedLines {
  readonly path: string;
  readonly from?: string;
  readonly lines: readonly { readonly line: number; readonly text: string }[];
}

/**
 * One commit a range brings in: its message, byte for byte, and the lines it
 * adds, by file. A merge's are the lines in none of its parents, as git's
 * combined diff reads them, so what a merge takes from one side is that
 * side's, not the merge's. A file a merge holds under a name no parent
 * held it under, which a parent held under another, is here with that
 * name as `from`, though the combined diff names no rename.
 */
export interface NewCommit {
  readonly sha: string;
  readonly message: string;
  readonly added: readonly AddedLines[];
}

/** One path's changed lines, as `git diff --numstat` counts them: `undefined` for a binary file. */
export interface LineCount {
  readonly path: string;
  readonly added: number | undefined;
  readonly removed: number | undefined;
}

/** What git can tell a command without a token. */
export interface GitReader {
  /**
   * The bundle at `path` checked against the repository, which must hold
   * every commit it builds on, and unbundled into it: the heads it carries.
   * Which of them is acceptable is the caller's to decide. A bundle that does
   * not verify throws.
   */
  verifyBundle(path: string): Promise<readonly BundleHead[]>;
  /**
   * Whether `ancestor` is in `commit`'s history, `commit` itself included:
   * whether a commit builds on another. Both have to be in the repository.
   */
  isAncestor(ancestor: string, commit: string): Promise<boolean>;
  /**
   * Every path under `under` that `to` changes from `from`, in git's order:
   * which files a commit touches there. A rename is both of its paths, so a
   * file moved out of `under` is named as surely as one deleted there. Both
   * have to be in the repository.
   */
  changedPaths(from: string, to: string, under: string): Promise<readonly string[]>;
  /**
   * The lines `to` adds and removes in each of `paths` from `from`, in git's
   * order, renames read as a deletion and an addition: `git diff --numstat`.
   * A binary file counts `undefined` either way. Both commits have to be in
   * the repository.
   */
  lineCounts(from: string, to: string, paths: readonly string[]): Promise<readonly LineCount[]>;
  /**
   * The patch `to` makes to `paths` from `from`, as text, with no diff driver
   * or text conversion a repository names run, and no renames. Both commits
   * have to be in the repository.
   */
  patch(from: string, to: string, paths: readonly string[]): Promise<string>;
  /**
   * The file at `path` as `commit` holds it, byte for byte as text, read from
   * the object store with no text conversion. Both have to be in the
   * repository.
   */
  fileAt(commit: string, path: string): Promise<string>;
  /**
   * The commits of `head`'s first-parent history that `base`'s lacks, newest
   * first, as `git log --first-parent` lists them, each with the values of
   * the trailer keys in `keys`. The keys are the caller's: the engine spells
   * no record string. Both have to be in the repository.
   */
  firstParentLog(base: string, head: string, keys: readonly string[]): Promise<readonly LoggedCommit[]>;
  /**
   * Every commit in `head`'s history and in none of `exclude`'s, oldest
   * first, with its message and the lines it adds: what a branch brings that
   * its remote does not hold. Read from the object store, nothing checked
   * out, and with `--no-ext-diff --no-textconv --text`, so no diff driver or
   * text conversion a repository's attributes or config name runs, and no
   * file is read as binary and passed over. Every commit has to be in the
   * repository.
   */
  newCommits(head: string, exclude: readonly string[]): Promise<readonly NewCommit[]>;
}

/** A path as a pathspec that matches it and nothing else, whatever characters it holds. */
const literal = (path: string): string => `:(literal)${path}`;

/** The escapes git writes in a quoted path, but for octal, which is a byte. */
const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * A path as a patch header names it, unquoted where git quoted it: a path
 * holding a `"`, a `\\`, a control character or, under the default
 * `core.quotePath`, any byte above ASCII is written C-style in double
 * quotes, each such byte an octal escape.
 */
const unquoted = (named: string): string => {
  if (!named.startsWith('"') || !named.endsWith('"') || named.length < 2) return named;
  const chars = Array.from(named.slice(1, -1));
  const bytes: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i] ?? "";
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(chars.slice(i + 1, i + 4).join(""));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
      continue;
    }
    const next = chars[i + 1] ?? "";
    bytes.push(...(ESCAPES[next] === undefined ? Buffer.from(next, "utf8") : [ESCAPES[next]]));
    i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
};

/**
 * The lines `patch`, one commit's `git show` with no header, adds, by file.
 * A hunk header has one `@` more than the commit has parents, and each line
 * of the hunk a column per parent: a line with a `-` in any column is in no
 * version of the file the commit leaves, and one with a `+` in every column
 * is in none of the parents.
 */
const addedLines = (patch: string): AddedLines[] => {
  type File = { path: string; from?: string; lines: { line: number; text: string }[] };
  const files: File[] = [];
  let file: File | undefined;
  let renamedFrom: string | undefined;
  let columns = 0;
  let line = 0;
  let inHunk = false;
  for (const row of patch.split("\n")) {
    if (row.startsWith("diff ")) {
      file = undefined;
      renamedFrom = undefined;
      inHunk = false;
      continue;
    }
    const hunk = /^(@{2,}) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? @{2,}/.exec(row);
    if (hunk !== null) {
      columns = (hunk[1] ?? "").length - 1;
      line = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      // A rename's header names both paths before any `+++`, which a rename
      // that changes nothing in the file never prints.
      if (row.startsWith("rename from ")) renamedFrom = unquoted(row.slice("rename from ".length));
      else if (row.startsWith("rename to ") && renamedFrom !== undefined) {
        file = { path: unquoted(row.slice("rename to ".length)), from: renamedFrom, lines: [] };
        files.push(file);
      } else if (row.startsWith("+++ ") && file === undefined) {
        // git ends the line with a tab where the path holds a space, as GNU
        // patch reads it; the tab is not the path's.
        const named = unquoted(row.slice(4).replace(/\t$/, ""));
        file = named === "/dev/null" ? undefined : { path: named.replace(/^b\//, ""), lines: [] };
        if (file !== undefined) files.push(file);
      }
      continue;
    }
    if (row.startsWith("\\")) continue;
    const prefix = row.slice(0, columns);
    if (prefix.length < columns || /[^ +-]/.test(prefix)) {
      inHunk = false;
      continue;
    }
    if (prefix.includes("-")) continue;
    if (file !== undefined && /^\++$/.test(prefix)) file.lines.push({ line, text: row.slice(columns) });
    line += 1;
  }
  return files;
};

/**
 * What `diff --name-status -z --find-renames` of a parent against a commit
 * says the parent lacks: each path the commit holds that the parent does not,
 * and, of those, each the parent held under another name, by that name.
 */
const newPathsIn = (status: string): { readonly paths: Set<string>; readonly renamedFrom: Map<string, string> } => {
  const fields = status.split("\0");
  const paths = new Set<string>();
  const renamedFrom = new Map<string, string>();
  for (let i = 0; i < fields.length; ) {
    const kind = fields[i] ?? "";
    if (kind === "") break;
    if (kind.startsWith("R") || kind.startsWith("C")) {
      const [from, to] = [fields[i + 1] ?? "", fields[i + 2] ?? ""];
      paths.add(to);
      if (kind.startsWith("R")) renamedFrom.set(to, from);
      i += 3;
    } else {
      if (kind === "A") paths.add(fields[i + 1] ?? "");
      i += 2;
    }
  }
  return { paths, renamedFrom };
};

/** The reader over `repository`. */
export const gitReader = (repository: GitRepository): GitReader => {
  const env = { ...repository.env, GIT_TERMINAL_PROMPT: "0" };
  const git = async (args: readonly string[]): Promise<string> => {
    try {
      return (await run("git", args, { cwd: repository.dir, env, encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY })).stdout;
    } catch (error) {
      throw new GitError(lastLine(outputOf(error, "stderr")) || (error instanceof Error ? error.message : String(error)));
    }
  };
  return {
    isAncestor: async (ancestor, commit) => {
      try {
        await run("git", ["merge-base", "--is-ancestor", ancestor, commit], { cwd: repository.dir, env, encoding: "utf8" });
        return true;
      } catch (error) {
        // 1 is git's "not an ancestor"; anything else is a failure to answer.
        if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === 1) return false;
        throw new GitError(lastLine(outputOf(error, "stderr")) || (error instanceof Error ? error.message : String(error)));
      }
    },
    changedPaths: async (from, to, under) =>
      (await git(["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, to, "--", under]))
        .split("\0")
        .filter((p) => p !== ""),
    lineCounts: async (from, to, paths) => {
      if (paths.length === 0) return [];
      const fields = (await git(["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, to, "--", ...paths.map(literal)]))
        .split("\0")
        .filter((field) => field !== "");
      return fields.map((field) => {
        const [added = "-", removed = "-", ...rest] = field.split("\t");
        const count = (n: string): number | undefined => (/^[0-9]+$/.test(n) ? Number(n) : undefined);
        return { path: rest.join("\t"), added: count(added), removed: count(removed) };
      });
    },
    patch: async (from, to, paths) =>
      paths.length === 0
        ? ""
        : await git(["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", from, to, "--", ...paths.map(literal)]),
    fileAt: async (commit, path) => await git(["cat-file", "blob", `${commit}:${path}`]),
    firstParentLog: async (base, head, keys) => {
      // A unit separator between fields, a group separator between a key's
      // values and a record separator between commits: none can be in a sha,
      // and git's trailer parser folds a value onto one line.
      const fields = ["%H", "%P", ...keys.map((key) => `%(trailers:key=${key},valueonly,separator=%x1d)`)];
      const log = await git(["log", "--first-parent", `--format=${fields.join("%x1f")}%x1e`, `${base}..${head}`, "--"]);
      return log
        .split("\x1e")
        .map((record) => record.replace(/^\n/, ""))
        .filter((record) => record !== "")
        .map((record) => {
          const [sha = "", parents = "", ...values] = record.split("\x1f");
          const trailers = Object.fromEntries(
            keys.flatMap((key, i) => {
              const found = (values[i] ?? "").split("\x1d").map((value) => value.trim()).filter((value) => value !== "");
              return found.length === 0 ? [] : [[key, found]];
            }),
          );
          return { sha, parents: parents.split(" ").filter((parent) => parent !== ""), trailers };
        });
    },
    newCommits: async (head, exclude) => {
      const commits = (await git(["rev-list", "--reverse", "--topo-order", head, ...exclude.map((commit) => `^${commit}`), "--"]))
        .split("\n")
        .filter((sha) => sha !== "");
      const read: NewCommit[] = [];
      for (const sha of commits) {
        const raw = await git(["cat-file", "commit", sha]);
        const split = raw.indexOf("\n\n");
        const patch = await git([
          "show",
          "--format=",
          "--patch",
          "--cc",
          "--no-ext-diff",
          "--no-textconv",
          "--text",
          "--no-color",
          "--find-renames",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          sha,
          "--",
        ]);
        const header = split === -1 ? raw : raw.slice(0, split);
        const parents = header
          .split("\n")
          .filter((row) => row.startsWith("parent "))
          .map((row) => row.slice("parent ".length));
        let added = addedLines(patch);
        if (parents.length > 1) {
          // A merge's combined diff prints no rename header, and leaves out
          // a file the merge holds as one of its parents does under another
          // name: a file one parent held elsewhere shows only its new path,
          // with no hunk where the merge changed nothing in it, or is not
          // there at all where every parent held it so. So a path no parent
          // holds, which a parent held under another name, is the merge's
          // rename, as each parent's own diff with renames names it. A path
          // some parent holds came in under that name, and its lines in no
          // parent are the combined diff's.
          const lacking = await Promise.all(
            parents.map(async (parent) =>
              newPathsIn(await git(["diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", "--no-textconv", parent, sha, "--"])),
            ),
          );
          const [first, ...rest] = lacking;
          for (const path of first?.paths ?? []) {
            if (!rest.every(({ paths }) => paths.has(path))) continue;
            const from = lacking.map(({ renamedFrom }) => renamedFrom.get(path)).find((named) => named !== undefined);
            if (from === undefined) continue;
            const shown = added.find((file) => file.path === path);
            if (shown === undefined) added.push({ path, from, lines: [] });
            else if (shown.from === undefined) added = added.map((file) => (file === shown ? { ...file, from } : file));
          }
        }
        read.push({
          sha,
          message: split === -1 ? "" : raw.slice(split + 2),
          added: added.filter((file) => file.lines.length > 0 || file.from !== undefined),
        });
      }
      return read;
    },
    verifyBundle: async (path) => {
      await git(["bundle", "verify", "--quiet", path]);
      const listed = await git(["bundle", "unbundle", path]);
      return listed
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          const [commit = "", ref = ""] = line.trim().split(/\s+/);
          return { ref, commit };
        });
    },
  };
};

/** What a rewrite of commit messages came to: the new head, and how many commits it rewrote. */
export interface Rewritten {
  readonly head: string;
  readonly rewritten: number;
}

/** What git can make in a repository without a token: new commits from old ones, moving no ref. */
export interface GitRewriter {
  /**
   * Every commit in `head`'s history and in none of `exclude`'s made again
   * with its message passed through `message`: the same tree, its author and
   * committer, names, emails and dates, kept, and each parent that was
   * rewritten replaced by its rewrite, a merge's every parent included. The
   * new head, which is `head` itself where the range is empty, and how many
   * it rewrote. No ref and no working tree is touched: the commits are made
   * in the object store, and what is done with the head is the caller's.
   * What any message says is the caller's too; this spells none.
   */
  rewriteMessages(options: {
    readonly head: string;
    readonly exclude: readonly string[];
    readonly message: (message: string) => string;
  }): Promise<Rewritten>;
}

/** One person line of a raw commit, `Name <email> <seconds> <zone>`, as git's environment takes it. */
const person = (line: string): { readonly name: string; readonly email: string; readonly date: string } => {
  const match = /^(.*) <([^>]*)> (\S+ \S+)$/.exec(line);
  if (match === null) throw new GitError(`Couldn't read the person line ${JSON.stringify(line)}.`);
  return { name: match[1] ?? "", email: match[2] ?? "", date: match[3] ?? "" };
};

/** The rewriter in `repository`. */
export const gitRewriter = (repository: GitRepository): GitRewriter => {
  const env = { ...repository.env, GIT_TERMINAL_PROMPT: "0" };
  const git = async (args: readonly string[], options: { readonly env?: GitEnvironment; readonly input?: string } = {}): Promise<string> => {
    try {
      const running = run("git", args, { cwd: repository.dir, env: options.env ?? env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      if (options.input !== undefined) {
        // An error writing is git's to report, by its exit and its stderr.
        running.child.stdin?.on("error", () => {});
        running.child.stdin?.end(options.input);
      }
      return (await running).stdout;
    } catch (error) {
      throw new GitError(lastLine(outputOf(error, "stderr")) || (error instanceof Error ? error.message : String(error)));
    }
  };
  return {
    rewriteMessages: async ({ head: named, exclude, message }) => {
      const head = (await git(["rev-parse", "--verify", `${named}^{commit}`])).trim();
      const range = (await git(["rev-list", "--reverse", "--topo-order", head, ...exclude.map((commit) => `^${commit}`), "--"]))
        .split("\n")
        .filter((line) => line !== "");
      const rewritten = new Map<string, string>();
      for (const commit of range) {
        // The raw commit: its headers, a blank line, and its message byte for byte.
        const raw = await git(["cat-file", "commit", commit]);
        const split = raw.indexOf("\n\n");
        const headers = (split === -1 ? raw : raw.slice(0, split)).split("\n");
        const text = split === -1 ? "" : raw.slice(split + 2);
        const field = (name: string): string[] =>
          headers.filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(name.length + 1));
        const [tree] = field("tree");
        const [author] = field("author");
        const [committer] = field("committer");
        if (tree === undefined || author === undefined || committer === undefined) {
          throw new GitError(`Couldn't read commit ${commit}: it has no tree, author or committer.`);
        }
        const by = person(author);
        const at = person(committer);
        const parents = field("parent").flatMap((parent) => ["-p", rewritten.get(parent) ?? parent]);
        const made = await git(["commit-tree", tree, ...parents], {
          env: {
            ...env,
            GIT_AUTHOR_NAME: by.name,
            GIT_AUTHOR_EMAIL: by.email,
            GIT_AUTHOR_DATE: by.date,
            GIT_COMMITTER_NAME: at.name,
            GIT_COMMITTER_EMAIL: at.email,
            GIT_COMMITTER_DATE: at.date,
          },
          input: message(text),
        });
        rewritten.set(commit, made.trim());
      }
      return { head: rewritten.get(head) ?? head, rewritten: rewritten.size };
    },
  };
};

/** Who a merge commit is made by: the name and email git writes into it. */
export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * What a merge of the base into a branch came to, with the base commit it
 * merged: the branch already contained it, it merged cleanly into `commit`, or
 * it stopped on the conflicts in `conflicts`, left in the working tree.
 */
export type Merged =
  | { readonly status: "uptodate"; readonly base: string }
  | { readonly status: "clean"; readonly base: string; readonly commit: string }
  | { readonly status: "conflicts"; readonly base: string; readonly conflicts: readonly string[] };

/** A fetch that failed, as against a merge that did: the remote was not read. */
export class FetchFailed extends GitError {
  constructor(message: string) {
    super(message);
    this.name = "FetchFailed";
  }
}

/** A base commit handed to a merge that the base, fetched, no longer contains. */
export class BaseMoved extends GitError {
  constructor(message: string) {
    super(message);
    this.name = "BaseMoved";
  }
}

/** What git can do for a command in its checkout with a fetch: merge the base branch in. */
export interface GitMerger {
  /**
   * The branch `base` fetched from the remote, to `refs/remotes/origin/<base>`,
   * then the commit checked out as the branch `into`, and the base merged
   * into it as `identity`. A fetch that fails throws `FetchFailed` and leaves
   * the repository as it was; a merge that fails without a conflict throws
   * `GitError`.
   *
   * With `commit`, the merge an earlier one read is made again: that commit,
   * which the base fetched has to contain, is what is merged, under the
   * base's name, so the merge and its message are the earlier one's. A base
   * that no longer contains it throws `BaseMoved`, before anything is
   * checked out.
   *
   * With `from`, the branch `into` is made at that commit, or ref, rather
   * than at the one checked out: resolved after the fetch, so the base's
   * remote-tracking name is the base as fetched. With `message`, a merge
   * commit is made with that message, and always made, never a fast-forward,
   * so a mark the message carries is never lost; without it, the merge is
   * made under the subject a person's `git merge origin/<base>` makes,
   * `Merge remote-tracking branch 'origin/<base>' into <into>`, spelled here
   * rather than left to git, so config such as `merge.suppressDest` does not
   * change it.
   */
  merge(options: {
    readonly base: string;
    readonly into: string;
    readonly identity: GitIdentity;
    readonly commit?: string;
    readonly from?: string;
    readonly message?: string;
  }): Promise<Merged>;
}

/**
 * The merger in `repository`, fetching with `fetcher`. Its spawns start from
 * the repository's environment, as the fetcher's do, and hold no token: only
 * the fetch reaches the remote. The identity is written to the repository's
 * config, as the shell steps before it did, so a commit made in the checkout
 * after a conflicted merge, the resolution's, is made by the same account.
 */
export const gitMerger = (repository: GitRepository, fetcher: GitFetcher): GitMerger => {
  const env = { ...repository.env, GIT_TERMINAL_PROMPT: "0" };
  const git = async (args: readonly string[]): Promise<string> => {
    try {
      return (await run("git", args, { cwd: repository.dir, env, encoding: "utf8" })).stdout;
    } catch (error) {
      throw new GitError(lastLine(outputOf(error, "stderr")) || (error instanceof Error ? error.message : String(error)));
    }
  };
  /** Whether `tip` contains `commit`; false too where the repository holds no such commit. */
  const contains = async (tip: string, commit: string): Promise<boolean> => {
    try {
      await git(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
    } catch {
      return false;
    }
    try {
      await run("git", ["merge-base", "--is-ancestor", commit, tip], { cwd: repository.dir, env, encoding: "utf8" });
      return true;
    } catch (error) {
      // 1 is git's "not an ancestor"; anything else is a failure to answer.
      if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === 1) return false;
      throw new GitError(lastLine(outputOf(error, "stderr")) || (error instanceof Error ? error.message : String(error)));
    }
  };
  return {
    merge: async ({ base, into, identity, commit: earlier, from, message }) => {
      const tracking = `refs/remotes/origin/${base}`;
      let commit: string;
      try {
        commit = await fetcher.fetchRef(`refs/heads/${base}`, tracking);
      } catch (error) {
        throw new FetchFailed(error instanceof Error ? error.message : String(error));
      }
      if (earlier !== undefined) {
        if (!(await contains(commit, earlier))) {
          throw new BaseMoved(`\`${base}\` is at ${commit}, which does not contain ${earlier}.`);
        }
        await git(["update-ref", tracking, earlier]);
        commit = (await git(["rev-parse", "--verify", `${tracking}^{commit}`])).trim();
      }
      await git(["config", "user.name", identity.name]);
      await git(["config", "user.email", identity.email]);
      await git(["checkout", "--quiet", "-B", into, ...(from === undefined ? [] : [from])]);
      try {
        await run("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: repository.dir, env, encoding: "utf8" });
        return { status: "uptodate", base: commit };
      } catch (error) {
        // 1 is git's "not an ancestor"; anything else is a failure to answer.
        if (!(typeof error === "object" && error !== null && (error as { code?: unknown }).code === 1)) {
          throw new GitError(lastLine(outputOf(error, "stderr")) || (error instanceof Error ? error.message : String(error)));
        }
      }
      try {
        // By its full remote-tracking ref, where a tag named `origin/<base>`
        // would win over the short name (#569), and with the message a
        // person's `git merge origin/<base>` makes, which git would otherwise
        // spell with the full ref.
        const own =
          message === undefined ? ["-m", `Merge remote-tracking branch 'origin/${base}' into ${into}`] : ["--no-ff", "-m", message];
        await run("git", ["merge", "--no-edit", "--no-verify", ...own, tracking], { cwd: repository.dir, env, encoding: "utf8" });
      } catch (error) {
        const conflicts = (await git(["diff", "--name-only", "-z", "--diff-filter=U"])).split("\0").filter((p) => p !== "");
        if (conflicts.length > 0) return { status: "conflicts", base: commit, conflicts };
        throw new GitError(lastLine(outputOf(error, "stderr")) || lastLine(outputOf(error, "stdout")) || (error instanceof Error ? error.message : String(error)));
      }
      return { status: "clean", base: commit, commit: (await git(["rev-parse", "--verify", "HEAD^{commit}"])).trim() };
    },
  };
};
