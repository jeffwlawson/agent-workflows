/**
 * A branch handed from the job that ran the agent to the job that pushes it,
 * as a `git bundle`, described once, here, for every workflow that hands one
 * over (PRD #466, #483): made by `fix:bundle`, `update-branch:bundle` and
 * `implement:bundle`, and checked the one way before anything is pushed or
 * rescued from it.
 */
import { execFileSync } from "node:child_process";
import type { GitReader } from "../engine/git.js";
import { findSecrets, foundIn, NOT_REPEATED, SecretFound } from "./secrets.js";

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
 * and the lines it adds, and none that `merged` holds: the base commit an
 * `update-branch` resolution merges in, whose content the base branch has
 * already. A secret throws `SecretFound`, so a rescue tells it apart from a
 * bundle that is damaged or builds on the wrong commit, and names the
 * detector and where, never the value.
 */
export const checkBundle = async (
  git: GitReader,
  bundle: string,
  branch: string,
  started: string,
  unless: "pushed" | "rescued",
  on = "the PR's head",
  merged: readonly string[] = [],
): Promise<string> => {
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
      `Couldn't tell whether the agent's commits build on ${on} as this run found it, so nothing was ${unless}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!builds) throw new Error(`The agent's commits don't build on ${on} as this run found it, so nothing was ${unless}.`);
  await scanCommits(git, head.commit, [started, ...merged], unless);
  return head.commit;
};

/** The secret scan over what `tip` brings beyond `exclude`, which throws `SecretFound` on a find. */
const scanCommits = async (git: GitReader, tip: string, exclude: readonly string[], unless: "pushed" | "rescued"): Promise<void> => {
  let commits;
  try {
    commits = await git.newCommits(tip, exclude);
  } catch (error) {
    throw new Error(
      `Couldn't read the agent's commits to check them for secrets, so nothing was ${unless}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const places = commits.flatMap(({ sha, message, added }) => {
    const commit = sha.slice(0, 7);
    const inMessage = findSecrets(message).map(({ detector }) => ({ detector, where: `the message of commit ${commit}` }));
    const inFiles = added.flatMap(({ path, lines }) =>
      findSecrets(lines.map((line) => line.text).join("\n")).map(({ detector, line }) => ({
        detector,
        where: `\`${path}\` line ${lines[line - 1]?.line ?? line}, commit ${commit}`,
      })),
    );
    return [...inMessage, ...inFiles];
  });
  if (places.length > 0) {
    const found = foundIn(places);
    throw new SecretFound(`The agent's commits hold what reads as a credential, ${found}, so nothing was ${unless}. ${NOT_REPEATED}`, found);
  }
};
