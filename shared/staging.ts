/**
 * A refused protected change, staged for a maintainer's approval (#903).
 *
 * Without `agent:allow-protected`, publish refuses commits that change a
 * protected path (`shared/protected-paths.ts`). `implement` and `fix` then
 * stage them: the commit is pushed to a ref of its own under
 * `refs/agent-staged/`, which fires no workflow, and the stop comment shows the
 * protected change and records the commit in a marker. A person with write
 * access approves it by adding `agent:allow-protected` and then the trigger
 * label: the gate finds the staged commit the comment recorded, the agent's
 * job is skipped, and publish pushes exactly that commit, under the usual
 * lease and every check but the protected one, and carries on as the run that
 * staged it would have.
 *
 * The agent never hears of any of it: no prompt names a protected path.
 */
import type { GitFetcher, GitReader, LineCount } from "../engine/git.js";
import { GitHubError } from "../engine/github.js";
import type { GitHubReader } from "../engine/read.js";
import { WriteFailed, type Writer } from "../engine/writer.js";
import { listed, namedPath, type ProtectedChange } from "./bundle.js";
import type { Cleaned, Code } from "./clean.js";
import { describe, inWriteLog, tolerated } from "./command-helpers.js";
import { code, count, list, matching, object, optional, target, text } from "./hand-over.js";
import { isWorkflowBot, type LoopAccounts } from "./loop-accounts.js";
import { ALLOW_PROTECTED_LABEL, STAGED_REF_PREFIX, STAGED_SECTION_START, stagedMark, stagedMarks } from "./record.js";

/**
 * The protected change's changed lines, added and removed together, at or
 * under which the stop comment shows its diff inline, so a typical edit is
 * approved from the comment. Above it, the compare link is the diff.
 */
export const INLINE_DIFF_LINES = 100;

/** The longest diff shown inline, in characters, whatever its line count: the comment has GitHub's limit to keep to. */
const INLINE_DIFF_CHARS = 20_000;

/** At most this many protected files are listed in the stop comment's table; the rest are counted. */
const LISTED_FILES = 50;

/** What publish staged, as `published.json` carries it to conclude. */
export interface Staged {
  /** The staged commit: the one an approval pushes. */
  readonly sha: string;
  /** The ref it is staged on. */
  readonly ref: string;
  /** The commit an earlier run staged there, which this one replaced. */
  readonly replaced?: string;
  /** Each protected file, with its lines added and removed; absent for a binary file. */
  readonly files: readonly { readonly path: string; readonly added?: number; readonly removed?: number }[];
  /** The protected part of the diff, where it is small enough to show inline. */
  readonly diff?: string;
}

const SHA = /[0-9a-f]{40}/;

/**
 * `published.json`'s `staged`, as conclude reads it: the commit and the ref,
 * which has to be `ref`, the item's own; and the paths and the diff, which the
 * agent's commits chose, cleaned and kept as code.
 */
export const stagedParser = (ref: string) =>
  optional(
    object({
      sha: matching(SHA, "a full commit id"),
      ref: target(new Set([ref]), `this item's staged ref, \`${ref}\``),
      replaced: optional(matching(SHA, "a full commit id")),
      files: list(
        object({ path: text, added: optional(count({ min: 0, max: Number.MAX_SAFE_INTEGER })), removed: optional(count({ min: 0, max: Number.MAX_SAFE_INTEGER })) }),
        { max: 100_000 },
      ),
      diff: optional(code),
    }),
  );

/**
 * **Publish's half: the refused change, staged** (#903). `refused` is the
 * bundle check's refusal, whose every other check passed; `from` is the commit
 * the agent's commits build on, which the summary and the diff are taken
 * against. The commit is pushed to `ref` with `loop`, leased on what is there
 * as read here, so a newer staging replaces an older one and nothing that
 * moved it in between is lost silently.
 *
 * Throws a sentence where it cannot be staged, saying nothing was pushed.
 */
export const stageChange = async (opts: {
  readonly git: GitReader;
  readonly github: GitHubReader;
  readonly loop: Writer;
  readonly ref: string;
  readonly from: string;
  readonly refused: ProtectedChange;
}): Promise<Staged> => {
  const { git, github, loop, ref, from, refused } = opts;
  const unstaged = (why: string, cause?: unknown): Error =>
    new Error(`${refusedSentence(refused)} It could not be staged for approval either: ${why}`, { cause });

  let counts: readonly LineCount[];
  let diff: string | undefined;
  try {
    counts = await git.lineCounts(from, refused.tip, refused.paths);
    const total = counts.reduce((sum, file) => sum + (file.added ?? Number.POSITIVE_INFINITY) + (file.removed ?? Number.POSITIVE_INFINITY), 0);
    diff = total <= INLINE_DIFF_LINES ? await git.patch(from, refused.tip, refused.paths) : undefined;
  } catch (error) {
    throw unstaged(`its protected change could not be read. ${describe(error)}`, error);
  }
  if (diff !== undefined && (diff.length > INLINE_DIFF_CHARS || diff.trim() === "")) diff = undefined;

  let replaced: string | undefined;
  try {
    replaced = await github.refTip(ref);
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 404)) {
      throw unstaged(`GitHub would not say whether \`${ref}\` already holds a staged change, so pushing could have overwritten one. ${describe(error)}`, error);
    }
  }
  try {
    await loop.pushRef({ ref, commit: refused.tip, lease: replaced === undefined ? { absent: true } : { tip: replaced } });
  } catch (error) {
    if (!(error instanceof WriteFailed)) throw error;
    throw unstaged(inWriteLog(`GitHub refused the push to \`${ref}\`.`), error);
  }
  console.log(`Staged ${refused.tip} on ${ref} for a maintainer's approval${replaced === undefined || replaced === refused.tip ? "" : `, replacing ${replaced}`}.`);
  return {
    sha: refused.tip,
    ref,
    ...(replaced === undefined || replaced === refused.tip ? {} : { replaced }),
    files: counts.map(({ path, added, removed }) => ({ path, ...(added === undefined ? {} : { added }), ...(removed === undefined ? {} : { removed }) })),
    ...(diff === undefined ? {} : { diff }),
  };
};

/** The protected-path refusal, as a stop comment's reason says it where the change was staged. */
export const refusedSentence = (refused: ProtectedChange): string =>
  `The agent's commits change protected paths, ${listed(refused.paths.map(namedPath))}, so nothing was pushed.`;

/**
 * What a stop comment's opening says where the run staged a change (#903), in
 * place of publish's refusal, which names the protected paths: the opening is
 * the part of the comment an agent is handed later, and the section below it,
 * which says the rest, is cut out first (`withoutStagedSection`).
 */
export const STAGED_STOP = "Nothing was pushed: the change waits for a maintainer's approval, as said below.";

/** What a stop comment says of a staged change, beside what the run staged. */
export interface StagedComment {
  /** Why publish refused it, as its `failure_reason.txt` says: the section's first sentence. */
  readonly reason: string;
  readonly staged: {
    readonly sha: string;
    readonly ref: string;
    readonly replaced?: string;
    readonly files: readonly { readonly path: Cleaned; readonly added?: number; readonly removed?: number }[];
    readonly diff?: Code;
  };
  /** The trigger label that approves it with the flag: `agent:implement`, `agent:fix`. */
  readonly trigger: string;
  /** What an approval goes on to do once it has pushed, as a clause: "opens the draft pull request and asks for its review". */
  readonly then: string;
  /** The compare view of what the change builds on against the staged commit, where there is a repository to link. */
  readonly compare?: string;
}

/**
 * **The stop comment's staged section** (#903): opened by
 * `STAGED_SECTION_START`, then publish's refusal, every protected file with
 * its lines added and removed, the diff inline where `stageChange` kept it,
 * the compare link, how to approve and what approving does, and last the
 * marker the gate reads the staged commit from, which closes it. No agent is
 * handed any of it (`withoutStagedSection`).
 */
export const stagedSection = ({ reason, staged, trigger, then, compare }: StagedComment): string => {
  const short = staged.sha.slice(0, 7);
  const shown = staged.files.slice(0, LISTED_FILES);
  const more = staged.files.length - shown.length;
  const rows = shown.map(
    ({ path, added, removed }) => `| ${namedPath(path).replaceAll("|", "\\|")} | ${added === undefined ? "binary" : `+${added}`} | ${removed === undefined ? "binary" : `-${removed}`} |`,
  );
  const lines = [
    STAGED_SECTION_START,
    reason.trim(),
    "",
    `**The change is staged for your approval** as commit \`${short}\` on \`${staged.ref}\`${compare === undefined ? "" : ` ([compare](${compare}))`}.` +
      (staged.replaced === undefined
        ? ""
        : ` It replaces commit \`${staged.replaced.slice(0, 7)}\`, which an earlier run staged there: an approval pushes only this one.`),
    "",
    "| Protected file | Added | Removed |",
    "| --- | --- | --- |",
    ...rows,
    ...(more > 0 ? [`| and ${more} more | | |`] : []),
    "",
    ...(staged.diff === undefined
      ? [compare === undefined ? "The protected part of the diff is too long to show here." : "The protected part of the diff is too long to show here; the compare link shows it.", ""]
      : [fenced(staged.diff, "diff"), ""]),
    `**To approve it**, add \`${ALLOW_PROTECTED_LABEL}\`, then \`${trigger}\`. That pushes exactly commit \`${short}\` and runs no agent, then ${then}; it refuses, pushing nothing, if the branch moved since. ` +
      `**To decline it**, do nothing: adding \`${trigger}\` without \`${ALLOW_PROTECTED_LABEL}\` runs the agent again, and a protected change it makes is staged in place of this one.`,
    "",
    stagedMark(staged.sha),
  ];
  return lines.join("\n");
};

/** `body` in a fence no line of it can close: one backtick longer than its longest run of them. */
const fenced = (body: string, info: string): string => {
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${body.replace(/\n$/, "")}\n${fence}`;
};

/** What the gate found of a staged change on an item carrying `agent:allow-protected`. */
export type Approval =
  /** Nothing is staged: the label is a pre-grant for this run. */
  | { readonly kind: "none" }
  /** A person with write access approved the commit the stop comment recorded, which the staged ref still holds. */
  | { readonly kind: "approved"; readonly sha: string }
  /** A change is staged, but this is not an approval of it, for the reason `sentence` gives. */
  | { readonly kind: "refused"; readonly sentence: string };

const WRITERS: ReadonlySet<string> = new Set(["admin", "maintain", "write"]);

/**
 * **The gate's half** (#903): whether the trigger label on an item carrying
 * `agent:allow-protected` approves a staged change. Nothing on `ref` is no
 * staged change, and the label is the pre-grant it always was. Otherwise it is
 * an approval only where:
 *
 * - the last time the label was added, a person did it, with write access
 *   (`admin`, `maintain` or `write`): never an account ending `[bot]`, the
 *   loop's App among them, and never one whose permission could not be read;
 * - the newest staged-change marker in a comment the loop posted (its author
 *   one of the loop's `accounts`, and no other bot's) names the commit `ref`
 *   holds now, so what is pushed is what the comment showed.
 *
 * Who added the label, and their permission, are read with `loopGithub`, the
 * reader over the loop's token, as `merge:gate` reads its labeller's: whether
 * the workflow token may ask is #77's open question. `undefined` is a loop
 * token the gate was not handed, and refuses, since the labeller cannot then
 * be checked. The staged ref and the comments are read with `github`.
 *
 * Anything else is a refusal, never an agent run: a maintainer who meant to
 * approve a change is told why it was not taken as one. A read that fails
 * throws a sentence.
 */
export const stagedApproval = async (opts: {
  readonly github: GitHubReader;
  readonly loopGithub: GitHubReader | undefined;
  readonly accounts: LoopAccounts;
  readonly item: number;
  readonly ref: string;
  readonly trigger: string;
}): Promise<Approval> => {
  const { github, loopGithub, accounts, item, ref, trigger } = opts;
  let tip: string;
  try {
    tip = await github.refTip(ref);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return { kind: "none" };
    throw new Error(`Couldn't read whether a protected change is staged on \`${ref}\`, so nothing was started. ${describe(error)}`, { cause: error });
  }
  const again = `Remove \`${ALLOW_PROTECTED_LABEL}\`, then add \`${trigger}\` to have the agent build it again.`;
  if (loopGithub === undefined) {
    return {
      kind: "refused",
      sentence: `A protected change is staged on \`${ref}\`, but the loop's token was not minted for this run, so who added \`${ALLOW_PROTECTED_LABEL}\` could not be checked, and it was not taken as an approval. Check the loop's App or \`AGENT_PAT\`, then add \`${trigger}\` again. ${again}`,
    };
  }
  const by = await readOrThrow(`who added \`${ALLOW_PROTECTED_LABEL}\``, () => loopGithub.labellers(item, ALLOW_PROTECTED_LABEL));
  const login = by.at(-1) ?? "";
  if (login === "" || login.toLowerCase().endsWith("[bot]")) {
    return {
      kind: "refused",
      sentence: `A protected change is staged on \`${ref}\`, but \`${ALLOW_PROTECTED_LABEL}\` was added ${login === "" ? "by an account GitHub no longer names" : `by \`${login}\``}, not by a person, so it was not taken as an approval. Someone with write access has to add it, then \`${trigger}\`. ${again}`,
    };
  }
  let permission: string;
  try {
    permission = await loopGithub.permission(login);
  } catch (error) {
    console.log(`::warning::Could not read ${login}'s permission. ${describe(error)}`);
    permission = "unknown";
  }
  if (!WRITERS.has(permission)) {
    return {
      kind: "refused",
      sentence: `A protected change is staged on \`${ref}\`, but whether \`${login}\`, who added \`${ALLOW_PROTECTED_LABEL}\`, can write to this repository ${permission === "unknown" ? "could not be established" : "is not so"}, so it was not taken as an approval. Someone with write access has to add it, then \`${trigger}\`. ${again}`,
    };
  }
  const comments = await readOrThrow("the comments", () => github.authoredComments(item));
  const shown = comments
    .filter((comment) => isWorkflowBot(comment.author, accounts))
    .flatMap((comment) => stagedMarks(comment.body))
    .at(-1);
  if (shown !== tip) {
    return {
      kind: "refused",
      sentence:
        shown === undefined
          ? `A protected change is staged on \`${ref}\`, but no stop comment here shows it, so there is nothing an approval could be of. ${again}`
          : `The protected change the last stop comment showed, commit \`${shown.slice(0, 7)}\`, is no longer what \`${ref}\` holds, so nothing was pushed. ${again}`,
    };
  }
  console.log(`${login} approved the protected change staged on ${ref}, commit ${tip}.`);
  return { kind: "approved", sha: tip };
};

const readOrThrow = async <T>(what: string, fetch: () => Promise<T>): Promise<T> => {
  try {
    return await fetch();
  } catch (error) {
    throw new Error(`Couldn't read ${what}, so nothing was started. ${describe(error)}`, { cause: error });
  }
};

/**
 * **Publish's half of an approval**: the staged ref fetched into the checkout,
 * where it must still hold `approved`, the commit the gate read and the stop
 * comment showed. Throws a sentence otherwise, naming what was not pushed.
 */
export const fetchStaged = async (fetcher: GitFetcher, ref: string, approved: string): Promise<string> => {
  if (!/^[0-9a-f]{40}$/.test(approved)) {
    throw new Error(`APPROVED is ${JSON.stringify(approved)}, which is not a full commit id, so nothing was pushed.`);
  }
  let fetched: string;
  try {
    fetched = await fetcher.fetchRef(ref, `refs/staged/${ref.slice(STAGED_REF_PREFIX.length)}`);
  } catch (error) {
    throw new Error(`Couldn't fetch the staged change from \`${ref}\`, so nothing was pushed: ${describe(error)}`, { cause: error });
  }
  if (fetched !== approved) {
    throw new Error(
      `\`${ref}\` holds commit \`${fetched.slice(0, 7)}\`, not \`${approved.slice(0, 7)}\`, the one approved, so nothing was pushed. Remove \`${ALLOW_PROTECTED_LABEL}\` and add the trigger label again to have the agent build it again.`,
    );
  }
  return fetched;
};

/**
 * Once an approved commit is pushed, its staged ref deleted, leased on that
 * commit, so a newer staging is never removed. Never stops the command.
 */
export const deleteStaged = async (writer: Writer, ref: string, sha: string): Promise<void> => {
  const deleted = await tolerated(inWriteLog(`Could not delete ${ref}; delete it by hand with \`git push origin :${ref}\`.`), () =>
    writer.deleteRef({ ref, lease: { tip: sha } }),
  );
  if (deleted) console.log(`Deleted ${ref}: its change is pushed.`);
};

/**
 * **The grant, used up** (#903): `agent:allow-protected` off `item` once a
 * push it allowed has landed, an approval's or a pre-granted run's, so the next
 * protected change there is staged and shown again. Tolerated, and said where
 * it fails, since a label left on is a standing grant.
 */
export const useUpGrant = async (writer: Writer, item: number, where: string): Promise<void> => {
  await tolerated(
    inWriteLog(`Could not take \`${ALLOW_PROTECTED_LABEL}\` off ${where}, which its push used; take it off by hand, or a later run's protected change pushes too.`),
    () => writer.removeLabel(item, ALLOW_PROTECTED_LABEL),
  );
};
