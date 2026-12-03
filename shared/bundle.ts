/**
 * A branch handed from the job that ran the agent to the job that pushes it,
 * as a `git bundle`, described once, here, for every workflow that hands one
 * over (PRD #466, #483): made by `fix:bundle`, `update-branch:bundle` and
 * `implement:bundle`, and checked the one way before anything is pushed or
 * rescued from it.
 */
import { execFileSync } from "node:child_process";
import type { GitReader, NewCommit } from "../engine/git.js";
import { closingReferences } from "./clean.js";
import { ALLOW_PROTECTED_LABEL } from "./record.js";
import { protectedIn } from "./protected-paths.js";
import { findSecrets, foundIn, NOT_REPEATED, SecretFound } from "./secrets.js";
import { findSkips, type Skip } from "./test-skips.js";

/** Git's last word on stderr, which is its reason where it gives one. */
const gitReason = (error: unknown): string => {
  const stderr = typeof error === "object" && error !== null ? (error as { stderr?: unknown }).stderr : undefined;
  const lines = String(stderr ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.at(-1) ?? (error instanceof Error ? error.message : String(error));
};

/**
 * What bundling a branch came to: the bundle, or why there is none. Which of
 * the two "none"s is a refusal is the command's to say.
 */
export type Bundled =
  | { readonly kind: "bundled"; readonly bytes: Buffer }
  | { readonly kind: "no-branch" }
  | { readonly kind: "no-commits" };

/**
 * `refs/heads/<branch>` in `checkout`, as a thin bundle holding exactly that
 * one ref, with each of `prerequisites` a prerequisite: the commits the
 * pushing job already has. No such ref is `no-branch`, and no commit on it
 * that none of `prerequisites` holds is `no-commits`, since git makes no empty
 * bundle. A failure of git throws, its message git's reason.
 */
export const bundleBranch = (checkout: string, branch: string, prerequisites: readonly string[]): Bundled => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: checkout, maxBuffer: Number.POSITIVE_INFINITY, stdio: ["ignore", "pipe", "pipe"] });
  const ref = `refs/heads/${branch}`;
  const excluded = prerequisites.map((commit) => `^${commit}`);

  try {
    git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  } catch {
    return { kind: "no-branch" };
  }
  try {
    if (git("rev-list", "-n", "1", ref, ...excluded).toString().trim() === "") return { kind: "no-commits" };
    return { kind: "bundled", bytes: git("bundle", "create", "-", ref, ...excluded) };
  } catch (error) {
    throw new Error(gitReason(error), { cause: error });
  }
};

/** What a bundle is checked for before a stopped run's commits are rescued: what every bundle is. */
export interface Rescue {
  readonly unless: "rescued";
  /** What the sentences call `started`; `the PR's head` where not given. */
  readonly on?: string;
}

/**
 * What a bundle is checked for before it is pushed: what every bundle is, and
 * the two guards a push has and a rescue has not (#891), since a rescue
 * branch runs nothing and a stopped run's commits are worth keeping.
 */
export interface Push {
  readonly unless: "pushed";
  /** What the sentences call `started`; `the PR's head` where not given. */
  readonly on?: string;
  /**
   * The base commit an `update-branch` resolution merges in, whose content
   * the base branch has already: its commits are not the agent's to scan,
   * and a protected path is the agent's change only where the push differs
   * from it as well as from `started`.
   */
  readonly merged?: string;
  /** Whether `agent:allow-protected` is on where this run reads it, the gate's `ALLOW_PROTECTED`. */
  readonly allowProtected: boolean;
  /** Where a maintainer adds it, as the refusal names it: `this issue`, `this PR`. */
  readonly labelOn: string;
  /**
   * The issues the loop's own pull-request body closes (#391): the one
   * `implement` writes, or the existing pull request's closing references.
   * A commit message's closing keyword may name only these, since merging
   * the pull request closes them anyway, in `repository` or with no
   * repository named.
   */
  readonly closes: { readonly repository: string; readonly issues: ReadonlySet<number> };
}

/**
 * What a pull request's body closes, as `Push`'s `closes` reads it: the
 * issues its closing keywords name in `repository`, or with no repository
 * named. For `fix` and `update-branch`, which push to a pull request whose
 * body the loop wrote when it opened it.
 */
export const closedBy = (body: string, repository: string): Push["closes"] => ({
  repository,
  issues: new Set(
    closingReferences(body)
      .filter((reference) => reference.repository === undefined || reference.repository.toLowerCase() === repository.toLowerCase())
      .map(({ number }) => number),
  ),
});

/**
 * The bundle's one tip, where it is intact, holds exactly the pull request's
 * branch and nothing else, builds on the head this run was started for, and
 * brings nothing that reads as a secret (#890). Each failure is its own
 * sentence, ending in what was not done because of it: `pushed` for a push,
 * `rescued` for a rescue. `on` is what the sentence calls `started`: the PR's
 * head where a pull request's run started from it, and the base branch,
 * named, where `implement` cut a new branch from it.
 *
 * The secret scan reads every commit from `started` to the tip, its message
 * and the lines it adds, and none that `merged` holds. A secret throws
 * `SecretFound`, so a rescue tells it apart from a bundle that is damaged or
 * builds on the wrong commit, and names the detector and where, never the
 * value.
 *
 * A push is checked for three things more, from the same commits: that no
 * line it adds to a test file skips a test unconditionally
 * (`shared/test-skips.ts`), which nothing allows (#891); that no commit
 * message closes an issue the pull request does not (#391); and, last, that
 * it changes no protected path (`shared/protected-paths.ts`) unless
 * `allowProtected`, which throws `ProtectedChange`.
 * A rescue is not held to the last: a closing keyword acts only when the
 * pull request merges into the default branch, and a rescue ref is never
 * merged.
 */
export const checkBundle = async (git: GitReader, bundle: string, branch: string, started: string, check: Rescue | Push): Promise<string> => {
  const { unless } = check;
  const on = check.on ?? "the PR's head";
  let heads;
  try {
    heads = await git.verifyBundle(bundle);
  } catch (error) {
    throw new Error(`The agent's commits arrived damaged or incomplete, so nothing was ${unless}.`, { cause: error });
  }
  const [head, ...others] = heads;
  if (head === undefined || others.length > 0 || head.ref !== `refs/heads/${branch}`) {
    throw new Error(`The agent's commits arrived on a branch other than \`${branch}\`, or beside other branches, so nothing was ${unless}.`);
  }
  let builds: boolean;
  try {
    builds = await git.isAncestor(started, head.commit);
  } catch (error) {
    throw new Error(
      `Couldn't tell whether the agent's commits build on ${on} as this run found it, so nothing was ${unless}: ${message(error)}`,
      { cause: error },
    );
  }
  if (!builds) throw new Error(`The agent's commits don't build on ${on} as this run found it, so nothing was ${unless}.`);
  const merged = check.unless === "pushed" && check.merged !== undefined ? [check.merged] : [];
  const commits = await read(unless, "secrets", () => git.newCommits(head.commit, [started, ...merged]));
  scanCommits(commits, unless);
  if (check.unless === "pushed") {
    // The protected paths last, so a `ProtectedChange` is a bundle every other
    // check passed: what `implement`, `fix`, `update-branch` and
    // `implement-prd` stage for approval (#903, #928).
    await refuseSkips(git, commits);
    refuseClosing(commits, check.closes);
    if (!check.allowProtected) await refuseProtected(git, started, head.commit, check);
  }
  return head.commit;
};

/**
 * A push refused for its protected paths alone (#903): every other check
 * `checkBundle` makes passed, so `tip` is a commit a maintainer's approval can
 * push as it is. `paths` are the protected paths it changes, in git's order.
 */
export class ProtectedChange extends Error {
  constructor(
    message: string,
    readonly tip: string,
    readonly paths: readonly string[],
  ) {
    super(message);
    this.name = "ProtectedChange";
  }
}

/**
 * A staged commit, `tip`, checked as a push of it is before an approval pushes
 * it (#903): the secret scan, the test-skip guard and the closing-keyword
 * guard over every commit it has and none of `started` has, and no protected
 * path guard, since the approval is the permission. `tip` and `started` have
 * to be in the repository. Each failure is a sentence ending in what was not
 * pushed, as `checkBundle`'s are.
 */
export const checkStaged = async (git: GitReader, tip: string, started: readonly string[], closes: Push["closes"]): Promise<void> => {
  const commits = await read("pushed", "secrets", () => git.newCommits(tip, started));
  scanCommits(commits, "pushed");
  await refuseSkips(git, commits);
  refuseClosing(commits, closes);
};

/**
 * `file`, a path the agent's commits chose, as inline code nothing in it can
 * close, as every refusal names one (#895).
 */
export const namedPath = (file: string): string => named(file);

/**
 * `file`, a path the agent's commits chose, as inline code nothing in it can
 * close (#895): git takes a path holding a backtick, which would end the span
 * and let what follows render as Markdown (an image, a mention), so each is
 * written as `'`; and one holding a control character, a newline among them,
 * which could end the paragraph, so each is written as `?`.
 */
const named = (file: string): string => `\`${file.replaceAll("`", "'").replace(/[\u0000-\u001f\u007f]/g, "?")}\``;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `fetch`, or a sentence saying the agent's commits could not be read to check them for `what`. */
const read = async <T>(unless: "pushed" | "rescued", what: string, fetch: () => Promise<T>): Promise<T> => {
  try {
    return await fetch();
  } catch (error) {
    throw new Error(`Couldn't read the agent's commits to check them for ${what}, so nothing was ${unless}: ${message(error)}`, { cause: error });
  }
};

/** The secret scan over `commits`, which throws `SecretFound` on a find. */
const scanCommits = (commits: readonly NewCommit[], unless: "pushed" | "rescued"): void => {
  const places = commits.flatMap(({ sha, message, added }) => {
    const commit = sha.slice(0, 7);
    const inMessage = findSecrets(message).map(({ detector }) => ({ detector, where: `the message of commit ${commit}` }));
    const inFiles = added.flatMap(({ path, lines }) =>
      findSecrets(lines.map((line) => line.text).join("\n")).map(({ detector, line }) => ({
        detector,
        where: `${named(path)} line ${lines[line - 1]?.line ?? line}, commit ${commit}`,
      })),
    );
    return [...inMessage, ...inFiles];
  });
  if (places.length > 0) {
    const found = foundIn(places);
    throw new SecretFound(`The agent's commits hold what reads as a credential, ${found}, so nothing was ${unless}. ${NOT_REPEATED}`, found);
  }
};

/** At most this many paths or skips are named in a refusal; the rest are counted. */
const NAMED = 10;

/** `items` named, the rest counted, joined as a sentence lists them. */
export const listed = (items: readonly string[]): string => {
  const named = items.slice(0, NAMED);
  const all = items.length > NAMED ? [...named, `${items.length - NAMED} more`] : named;
  return all.length <= 1 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
};

/**
 * The protected-path guard: every path the push changes from `started`, and
 * on a merge from the base commit as well, so what the base branch brought in
 * is the base's and never the agent's. A path one side changes and the other
 * holds as the push does is not the agent's change.
 */
const refuseProtected = async (git: GitReader, started: string, tip: string, check: Push): Promise<void> => {
  const changed = await read("pushed", "protected paths", () => git.changedPaths(started, tip, "."));
  let touched = protectedIn(changed);
  if (check.merged !== undefined && touched.length > 0) {
    const merged = check.merged;
    const fromBase = new Set(await read("pushed", "protected paths", () => git.changedPaths(merged, tip, ".")));
    touched = touched.filter((file) => fromBase.has(file));
  }
  if (touched.length === 0) return;
  throw new ProtectedChange(
    `The agent's commits change protected paths, ${listed(touched.map(named))}, so nothing was pushed. A change under \`.github/workflows/\`, \`.github/actions/\` or \`.claude/\` runs outside the agent's sandbox, so it is pushed only where a maintainer added \`${ALLOW_PROTECTED_LABEL}\` to ${check.labelOn}. Add it and run again to let these through, or ask for the change without them.`,
    tip,
    touched,
  );
};

/**
 * The test-skip guard: every line the commits add to a test file, read for an
 * unconditional skip, and every line of a file a commit renames into a test
 * file from one the rules read otherwise, since a rename adds none.
 */
const refuseSkips = async (git: GitReader, commits: readonly NewCommit[]): Promise<void> => {
  const found: (Skip & { readonly commit: string })[] = [];
  for (const { sha, added } of commits) {
    for (const { path, from, lines } of added) {
      const skips = await read("pushed", "test skips", () => findSkips(path, lines, () => git.fileAt(sha, path), from));
      found.push(...skips.map((skip) => ({ ...skip, commit: sha.slice(0, 7) })));
    }
  }
  if (found.length === 0) return;
  const skips = listed(found.map(({ pattern, path, line, commit }) => `\`${pattern}\` at ${named(path)} line ${line} (commit ${commit})`));
  throw new Error(
    `The agent's commits skip tests unconditionally, ${skips}, so nothing was pushed. A test that cannot pass is to be fixed or reported, not turned off; a skip that names its condition, such as \`it.skipIf(cond)\` or \`@pytest.mark.skipif(...)\`, is allowed.`,
  );
};

/**
 * The closing-keyword guard (#391): every closing reference in the commits'
 * messages that names an issue outside `closes`. The pull request squash-
 * merges with the repository's message setting, so a commit's `Fixes #12`
 * can reach the default branch and close #12. A message is never rewritten:
 * the push is refused, naming each commit and reference.
 */
const refuseClosing = (commits: readonly NewCommit[], closes: Push["closes"]): void => {
  const outside = commits.flatMap(({ sha, message }) =>
    closingReferences(message)
      .filter(({ repository, number }) => !closes.issues.has(number) || (repository !== undefined && repository.toLowerCase() !== closes.repository.toLowerCase()))
      .map(({ written }) => `\`${written.replaceAll("`", "'")}\` in commit ${sha.slice(0, 7)}`),
  );
  if (outside.length === 0) return;
  const allowed = [...closes.issues].sort((a, b) => a - b).map((issue) => `#${issue}`);
  throw new Error(
    `The agent's commit messages close issues this pull request does not, ${listed(outside)}, so nothing was pushed. A closing keyword in a commit message closes its issue when the pull request merges, so a commit may name only ${allowed.length === 0 ? "no issue" : listed(allowed)} that way. Reword the commits without it and run again.`,
  );
};
