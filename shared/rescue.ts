import type { GitFetcher } from "../engine/git.js";
import { GitHubError } from "../engine/github.js";
import type { GitHubReader } from "../engine/read.js";
import { WriteFailed, type Writer } from "../engine/writer.js";
import { describe, inWriteLog } from "./command-helpers.js";
import { clean, onServer } from "./clean.js";
import { git } from "./common.js";
import { RESCUE_REF_PREFIX } from "./record.js";
import { NOT_REPEATED, type SecretFound } from "./secrets.js";

/**
 * Rescue and resume (#303): a fix, implement-prd or implement (#270) run that
 * stops before it finishes (its time limit, a cancel, a failure) leaves the
 * commits it made on a ref with a fixed name, `RESCUE_REF`, and the next run
 * of the same label starts from them where they still build on the head it
 * starts from. The ref is under `refs/agent-rescue/`, never a branch (#924):
 * a push there fires no workflow, so commits publish refused, a workflow edit
 * among them, cannot run by being saved.
 *
 * The publish job pushes the rescue and deletes it; the agent's job fetches it
 * to `rescueRef(branch)`, and the runner decides here whether to build on it.
 */

/**
 * `rescue` itself, where it is under `refs/agent-rescue/` (#924), and a
 * sentence thrown otherwise: a rescue anywhere else, a branch above all, could
 * fire a workflow when it is pushed, so none is fetched from or pushed there.
 */
export const checkRescueRef = (rescue: string): string => {
  const name = rescue.slice(RESCUE_REF_PREFIX.length);
  if (!rescue.startsWith(RESCUE_REF_PREFIX) || name === "" || name.split("/").includes("..")) {
    throw new Error(
      `RESCUE_REF is ${JSON.stringify(rescue)}, which is not a ref under \`${RESCUE_REF_PREFIX}\`, so no rescue was read or saved there: a rescue anywhere else could start a workflow run when it is pushed.`,
    );
  }
  return rescue;
};

/**
 * Where the agent's job fetches the rescue `rescue` to: `refs/rescue/<name>`,
 * with `<name>` what follows `refs/agent-rescue/`. Outside `refs/remotes/` on
 * purpose: a rescued commit was never pushed anywhere it counts, so it is the
 * resuming run's, and `implement-prd:publish` marks it as that run's slice's
 * (#502).
 */
export const rescueRef = (rescue: string): string => `refs/rescue/${checkRescueRef(rescue).slice(RESCUE_REF_PREFIX.length)}`;

/**
 * The agent's job's half (#303): the rescue ref `branch`, where an earlier
 * stopped run left one, fetched into the checkout as `rescueRef(branch)` for
 * the runner to resume from, as `fix:prepare`, `implement-prd:prepare` and
 * `implement:prepare` fetch it. The runner decides whether it still builds on
 * the head; this only fetches it.
 *
 * **An unreadable answer stops the run**, rather than reading as "no
 * rescue": a run that started over without the rescue, and succeeded, would
 * delete it. So a 404 for the ref is the one answer that is "none", and any
 * other failure to read its tip, or to fetch a rescue that is there, throws a
 * sentence. The tip is read as a ref, not a branch: the branches API does not
 * list a ref under `refs/agent-rescue/`.
 */
export const fetchRescue = async (github: GitHubReader, fetcher: GitFetcher, branch: string): Promise<void> => {
  const local = rescueRef(branch);
  try {
    await github.refTip(branch);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) {
      console.log(`No ${branch}, so there is nothing to resume from.`);
      return;
    }
    console.log(`::warning::Could not read the tip of ${branch}. ${describe(error)}`);
    throw new Error(
      `Couldn't check whether an earlier run left commits on \`${branch}\`, so this run stopped rather than start over without them.`,
      { cause: error },
    );
  }
  try {
    await fetcher.fetchRef(branch, local);
  } catch (error) {
    throw new Error(
      `Couldn't fetch \`${branch}\`, which an earlier run left, so this run stopped rather than start over without it: ${describe(error)}`,
      { cause: error },
    );
  }
  console.log(`Fetched ${branch}, which an earlier run left, for the runner to resume from.`);
};

/** What the runner did with the rescue, if there was one. */
export type Resume =
  /** No rescue, or one holding nothing the head does not already have. */
  | { readonly kind: "none" }
  /** Built on the head this run started from, and fast-forwarded onto. */
  | { readonly kind: "resumed"; readonly commits: number }
  /** Built on some other head: the branch moved since it was saved. */
  | { readonly kind: "ignored" };

const succeeds = (args: readonly string[]): boolean => {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
};

/**
 * Move `HEAD` onto the rescue's commits where they still build on it.
 *
 * "Still builds on it" is ancestry: the head this run started from is in the
 * rescue's history. A rescue saved before the head moved does not have the
 * new head, so it is set aside rather than merged: its commits are unverified,
 * and reconciling them with a moved head is a decision for a human or a fresh
 * run, not a silent merge. A fast-forward, never a reset, so a working tree
 * that is somehow dirty stops the run rather than losing anything.
 */
export const resumeFromRescue = (branch: string): Resume => {
  const ref = rescueRef(branch);
  if (!succeeds(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) return { kind: "none" };
  if (!succeeds(["merge-base", "--is-ancestor", "HEAD", ref])) return { kind: "ignored" };
  const commits = Number(git(["rev-list", "--count", `HEAD..${ref}`]).trim());
  if (commits === 0) return { kind: "none" };
  git(["merge", "--ff-only", "--quiet", ref]);
  return { kind: "resumed", commits };
};

/**
 * The prompt section a resumed run opens with, and "" otherwise. The commits
 * are the agent's own, from a run that never reached its verify, so it is told
 * to run the verify command before it builds on them.
 */
export const resumeSection = (resume: Resume, branch: string): string =>
  resume.kind !== "resumed"
    ? ""
    : [
        "# RESUMING AN EARLIER RUN",
        "",
        `An earlier run of this task stopped before it finished, and saved the ${resume.commits} ` +
          `commit(s) it had made on \`${branch}\`. You are starting from them: they are already on ` +
          "`HEAD`, on top of the branch as described below.",
        "",
        "**They are unverified.** Nothing checked them after they were made, and the run that made " +
          "them may have stopped partway through a change. Run the verify command your project " +
          "instructions name before going further, read what they did, and carry on from there: fix what is broken, " +
          "finish what is unfinished, and do not redo what is already done.",
        "",
      ].join("\n");

/**
 * The note a run that set a rescue aside posts, so the work it did not use is
 * not lost silently. `label` is the run's trigger label, `moved` what moved.
 */
export const ignoredNote = (label: string, branch: string, moved: string): string =>
  `**\`${label}\` started fresh:** An earlier run saved its unfinished commits on \`${branch}\`, ` +
  `but ${moved} has moved since, so this run did not build on them. ` +
  "The rescue is deleted once a run succeeds.\n";

/**
 * The ref a set-aside rescue is kept on before a stopped run's own commits
 * replace it (#578): the rescue's full ref, with a suffix that keeps it one,
 * and the first 7 of the tip it keeps, so a second set-aside rescue gets a ref
 * of its own. Under `refs/agent-rescue/` with the rescue, so keeping it fires
 * no workflow either (#924).
 */
export const setAsideRef = (rescue: string, tip: string): string => `${checkRescueRef(rescue)}-set-aside-${tip.slice(0, 7)}`;

/**
 * How a maintainer finds and deletes the rescue ref `ref` (#924), as a stop
 * comment closes with it: the ref is in no branch list and in no plain clone,
 * so the comment says how to list it and how to delete it.
 */
export const rescueHowTo = (ref: string): string =>
  `It is a ref, not a branch, so no workflow runs from it and the branch list does not show it: ` +
  `\`git fetch origin ${ref}\` fetches it, \`git ls-remote origin '${RESCUE_REF_PREFIX}*'\` lists every saved rescue, and \`git push origin :${ref}\` deletes this one.`;

/**
 * Where a stopped run's rescued commits can be read (#924): the compare page
 * from `from`, the commit they build on, to `tip`, on `server`'s `repo`. A ref
 * outside `refs/heads/` has no branch page, but its commits compare by sha.
 * `undefined` where there is no server or repository to link, as in a local
 * run with neither set; Actions and the service set both (#972).
 */
export const rescueCompareUrl = (server: string, repo: string, from: string, tip: string): string | undefined =>
  server === "" || repo === "" ? undefined : `${server.replace(/\/+$/, "")}/${repo}/compare/${from}...${tip}`;

/**
 * Where a stop comment says a stopped run's commits are saved (#924): on
 * `rescue`, linked to their diff where `compare` is a link, then how to list
 * and delete the ref.
 */
export const savedOn = (rescue: string, compare: string | undefined): string =>
  `Its commits so far are saved on \`${rescue}\`${compare === undefined ? "" : ` ([see them](${compare}))`}`;

/**
 * Why a stopped run's commits went unsaved where its set-aside rescue was kept
 * on `side` but the push of its own was then refused (#773), as a comment says
 * it after "were not saved on `<rescue>`:": the side branch is named, so the
 * earlier commits are not taken for lost with the run's.
 */
export const unpushedButKept = (side: string): string =>
  `GitHub refused the push, and the workflow run's log says why. The earlier commits this run set aside there are kept on \`${side}\`; delete it with \`git push origin :${side}\` once you are done with them.`;

/**
 * Why a stopped run's commits went unsaved where the bundle check found what
 * reads as a secret in them (#890), as a comment says it after "were not
 * saved on `<rescue>`:": the detectors and places `SecretFound` names, never
 * the value, so it is told apart from a bundle that is damaged or builds on
 * the wrong commit. `server` is the command's `GITHUB_SERVER_URL`, whose
 * links `clean` keeps (#391).
 */
export const unsavedForSecret = (refused: SecretFound, server: string): string =>
  // The places name the agent's own paths, so the sentence is cleaned as
  // every other text a comment carries from the agent is (#895).
  clean(`they hold what reads as a credential, ${refused.found}, so they were pushed nowhere. ${NOT_REPEATED}`, onServer(server));

/** Where the agent's job fetches a set-aside rescue to before it keeps it: a ref of its own, outside `refs/heads/`. */
const setAsideLocal = (rescue: string): string => `refs/set-aside/${rescue.slice(RESCUE_REF_PREFIX.length)}`;

/**
 * What became of a set-aside rescue: kept on `ref`, or not, with `why` the
 * clause a comment gives for it after "could not be kept on `<ref>`:".
 */
export type Kept = { readonly kind: "kept"; readonly ref: string } | { readonly kind: "unkept"; readonly ref: string; readonly why: string };

/**
 * **A set-aside rescue kept on a ref of its own** (#578), before a stopped
 * run pushes its own commits over it: the runner set the rescue at `tip`
 * aside, so the run's commits do not hold it, and overwriting it would leave
 * its commits on no ref.
 *
 * The rescue is fetched from the remote first, since the push sends a commit
 * the checkout must hold, and what is there must still be `tip`: a rescue that
 * moved or went since it was set aside is not what this run set aside, and is
 * not kept in its place. The side ref, under `refs/agent-rescue/` (#924), is pushed under `{ absent: true }`,
 * so a rerun cannot clobber one; a rerun that finds it already at `tip` has
 * nothing to push. With `writer`, the loop's token, since the commits may
 * touch a workflow file. A person deletes the side ref.
 *
 * Only a refused push is caught: anything else is our own bug, and throws.
 */
export const keepSetAside = async (fetcher: GitFetcher, writer: Writer, rescue: string, tip: string): Promise<Kept> => {
  const ref = setAsideRef(rescue, tip);
  let fetched: string;
  try {
    fetched = await fetcher.fetchRef(rescue, setAsideLocal(rescue));
  } catch (error) {
    console.log(`::warning::Could not fetch ${rescue} to keep it on ${ref}: ${describe(error)}`);
    return { kind: "unkept", ref, why: "it could not be fetched, and the workflow run's log says why." };
  }
  if (fetched !== tip) {
    console.log(`::warning::${rescue} is at ${fetched}, not at ${tip}, which this run set aside, so it was not kept on ${ref}.`);
    return { kind: "unkept", ref, why: `the rescue moved since this run set it aside, to ${fetched}.` };
  }
  try {
    await writer.pushRef({ ref, commit: tip, lease: { absent: true } });
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    console.log(`::warning::${inWriteLog(`Could not push ${rescue}'s set-aside commits to ${ref}.`)}`);
    return { kind: "unkept", ref, why: "GitHub refused the push, and the workflow run's log says why." };
  }
  console.log(`Kept the commits set aside on ${rescue}, up to ${tip}, on ${ref}.`);
  return { kind: "kept", ref };
};
