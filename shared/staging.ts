/**
 * A refused protected change, staged for a maintainer's approval (#903, #928).
 *
 * Without `agent:allow-protected`, publish refuses commits that change a
 * protected path (`shared/protected-paths.ts`). `implement`, `fix`,
 * `update-branch` (a resolution) and `implement-prd` (a slice) then stage
 * them: the commit is pushed to a ref of its own under
 * `refs/agent-staged/`, which fires no workflow, and the stop comment shows the
 * protected change and records the commit in a marker. A person with write
 * access approves it by adding `agent:allow-protected` and then the trigger
 * label: the gate finds the staged commit the comment recorded, the agent's
 * job is skipped, and publish pushes exactly that commit, under the usual
 * lease and every check but the protected one, and carries on as the run that
 * staged it would have. The flag has to be added after that comment, and a
 * staged change ends rather than block its item (`expireStaged`,
 * `clearStaged`).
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
    new Error(`${UNSTAGED_STOP} ${refusedSentence(refused)} It could not be staged for approval either: ${why}`, { cause });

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

/**
 * How publish's reason opens where a refused protected change could not be
 * staged either (#931), and what a stop comment's opening says of it: that a
 * protected change was refused, and nothing more. The rest of the reason,
 * which names each protected path and the staged ref, goes in a section
 * `withoutStagedSection` cuts out (`stopParts`), so no agent is handed it.
 */
export const UNSTAGED_STOP = "Nothing was pushed: the agent's commits make a change only a maintainer can allow, and it could not be staged for approval, as said below.";

/**
 * How the gate's reason opens where a change is staged and this run was not
 * taken as its approval (#928): who added the flag, when, or what the stop
 * comment showed. The rest names the flag and the staged ref.
 */
export const UNAPPROVED_STOP = "Nothing was started: a change waits for a maintainer's approval, and this run was not taken as one, as said below.";

/** How the gate's reason opens where what an approval needs could not be read (#928). The rest names the flag or the staged ref. */
export const APPROVAL_UNREAD_STOP = "Nothing was started: whether this run approves a change that waits for a maintainer could not be read, as said below.";

/**
 * How publish's reason opens where an approved change was not pushed (#928):
 * it was not the commit approved, could not be fetched, or no longer builds on
 * the branch (`expireStaged`). The rest names the staged ref and the flag.
 */
export const APPROVAL_UNPUSHED_STOP = "Nothing was pushed: the change a maintainer approved could not be pushed, as said below.";

/**
 * Every opening a reason naming the flag, the staged ref or a protected path
 * starts with (#931, #928), with what `stopParts` adds below the rest of it.
 * The opening is all an agent is handed of such a reason.
 */
const HELD_BACK: readonly (readonly [opening: string, after: string])[] = [
  [
    UNSTAGED_STOP,
    `\n\nNothing is staged, so there is nothing to approve: add \`${ALLOW_PROTECTED_LABEL}\` before the trigger label to let the next run push its protected change, or add the trigger label alone to have it staged for your approval.`,
  ],
  [UNAPPROVED_STOP, ""],
  [APPROVAL_UNREAD_STOP, ""],
  [APPROVAL_UNPUSHED_STOP, ""],
];

/** `details` under `opening`, one of `HELD_BACK`'s, as a reason `stopParts` splits. */
const heldBack = (opening: string, details: string): string => `${opening} ${details}`;

/**
 * **A stop comment's reason, split where an agent may be handed it** (#903,
 * #931): the opening, which agents read, and the section after it, which they
 * never do. With `section`, the staged section of a change publish staged, the
 * opening is `STAGED_STOP`. With a reason opening with one of `HELD_BACK`'s
 * sentences, `UNSTAGED_STOP` for a change that could not be staged, or a
 * refused or failed approval's (#928), the opening is that sentence alone, and
 * the rest of the reason, naming the paths, the flag or the staged ref, goes
 * below it after `STAGED_SECTION_START`, which `withoutStagedSection` cuts to
 * the end of the comment. Any other reason is the opening, with nothing below.
 * A gate that posts its own refusal splits it here too.
 *
 * `shown` is what goes at the end of the comment, `""` or a section with a
 * newline either side, so `BODY_LIMIT - shown.length` is what the rest may fill.
 */
export const stopParts = (reason: string, section?: string): { readonly opening: string; readonly shown: string } => {
  if (section !== undefined) return { opening: STAGED_STOP, shown: `\n${section}\n` };
  const held = HELD_BACK.find(([opening]) => reason.startsWith(opening));
  if (held === undefined) return { opening: reason, shown: "" };
  const [opening, after] = held;
  return { opening, shown: `\n${STAGED_SECTION_START}\n${reason.slice(opening.length).trim()}${after}\n` };
};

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
    `**To approve it**, add \`${ALLOW_PROTECTED_LABEL}\`, then \`${trigger}\`. That pushes exactly commit \`${short}\` and runs no agent, then ${then}; it refuses, pushing nothing, if the branch moved since, and deletes this change, so the next \`${trigger}\` runs the agent again. ` +
      `Add \`${ALLOW_PROTECTED_LABEL}\` after this comment: one added before it is not taken as an approval of a change it had not been shown. ` +
      `**To decline it**, do nothing: adding \`${trigger}\` without \`${ALLOW_PROTECTED_LABEL}\` runs the agent again, which deletes this change, and a protected change it makes is staged in its place.`,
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
 *   holds now, so what is pushed is what the comment showed;
 * - the label was last added after that comment was posted (#928), so a flag
 *   already on when the change was staged, or put on while the run that
 *   staged it worked, approves nothing nobody had been shown.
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
    throw new Error(heldBack(APPROVAL_UNREAD_STOP, `Couldn't read whether a protected change is staged on \`${ref}\`, so nothing was started. ${describe(error)}`), { cause: error });
  }
  const again = `Remove \`${ALLOW_PROTECTED_LABEL}\`, then add \`${trigger}\` to have the agent build it again.`;
  if (loopGithub === undefined) {
    return {
      kind: "refused",
      sentence: heldBack(UNAPPROVED_STOP, `A protected change is staged on \`${ref}\`, but the loop's token was not minted for this run, so who added \`${ALLOW_PROTECTED_LABEL}\` could not be checked, and it was not taken as an approval. Check the loop's App or \`AGENT_PAT\`, then add \`${trigger}\` again. ${again}`),
    };
  }
  const by = await readOrThrow(`who added \`${ALLOW_PROTECTED_LABEL}\``, () => loopGithub.labellers(item, ALLOW_PROTECTED_LABEL));
  const login = by.at(-1) ?? "";
  if (login === "" || login.toLowerCase().endsWith("[bot]")) {
    return {
      kind: "refused",
      sentence: heldBack(UNAPPROVED_STOP, `A protected change is staged on \`${ref}\`, but \`${ALLOW_PROTECTED_LABEL}\` was added ${login === "" ? "by an account GitHub no longer names" : `by \`${login}\``}, not by a person, so it was not taken as an approval. Someone with write access has to add it, then \`${trigger}\`. ${again}`),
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
      sentence: heldBack(UNAPPROVED_STOP, `A protected change is staged on \`${ref}\`, but whether \`${login}\`, who added \`${ALLOW_PROTECTED_LABEL}\`, can write to this repository ${permission === "unknown" ? "could not be established" : "is not so"}, so it was not taken as an approval. Someone with write access has to add it, then \`${trigger}\`. ${again}`),
    };
  }
  const comments = await readOrThrow("the comments", () => github.authoredComments(item));
  const showing = comments
    .filter((comment) => isWorkflowBot(comment.author, accounts))
    .flatMap((comment) => stagedMarks(comment.body).map((sha) => ({ sha, at: comment.createdAt })))
    .at(-1);
  const shown = showing?.sha;
  if (shown !== tip) {
    return {
      kind: "refused",
      sentence: heldBack(
        UNAPPROVED_STOP,
        shown === undefined
          ? `A protected change is staged on \`${ref}\`, but no stop comment here shows it, so there is nothing an approval could be of. ${again}`
          : `The protected change the last stop comment showed, commit \`${shown.slice(0, 7)}\`, is no longer what \`${ref}\` holds, so nothing was pushed. ${again}`,
      ),
    };
  }
  // **The flag has to come after the change was shown** (#928): one added
  // before the stop comment, a pre-grant left on, or added while the run that
  // staged it worked, approved nothing anybody had seen when it went on.
  const added = await readOrThrow(`when \`${ALLOW_PROTECTED_LABEL}\` was added`, () => loopGithub.labelledAt(item, ALLOW_PROTECTED_LABEL));
  const flagged = Date.parse(added.at(-1) ?? "");
  const commented = Date.parse(showing?.at ?? "");
  const unknown = Number.isNaN(flagged) || Number.isNaN(commented);
  if (unknown || flagged <= commented) {
    const when = unknown
      ? `whether \`${ALLOW_PROTECTED_LABEL}\` was added after the stop comment that showed commit \`${tip.slice(0, 7)}\` could not be told`
      : `\`${ALLOW_PROTECTED_LABEL}\` was last added before the stop comment that showed commit \`${tip.slice(0, 7)}\``;
    return {
      kind: "refused",
      sentence: heldBack(UNAPPROVED_STOP, `A protected change is staged on \`${ref}\`, but ${when}, so it was not taken as an approval of a change nobody had been shown when it went on. To approve it, remove \`${ALLOW_PROTECTED_LABEL}\`, add it again, then add \`${trigger}\`. ${again}`),
    };
  }
  console.log(`${login} approved the protected change staged on ${ref}, commit ${tip}.`);
  return { kind: "approved", sha: tip };
};

const readOrThrow = async <T>(what: string, fetch: () => Promise<T>): Promise<T> => {
  try {
    return await fetch();
  } catch (error) {
    throw new Error(heldBack(APPROVAL_UNREAD_STOP, `Couldn't read ${what}, so nothing was started. ${describe(error)}`), { cause: error });
  }
};

/**
 * **Publish's half of an approval**: the staged ref fetched into the checkout,
 * where it must still hold `approved`, the commit the gate read and the stop
 * comment showed. Throws a sentence otherwise, naming what was not pushed.
 */
export const fetchStaged = async (fetcher: GitFetcher, ref: string, approved: string): Promise<string> => {
  if (!/^[0-9a-f]{40}$/.test(approved)) {
    throw new Error(heldBack(APPROVAL_UNPUSHED_STOP, `APPROVED is ${JSON.stringify(approved)}, which is not a full commit id, so nothing was pushed.`));
  }
  let fetched: string;
  try {
    fetched = await fetcher.fetchRef(ref, `refs/staged/${ref.slice(STAGED_REF_PREFIX.length)}`);
  } catch (error) {
    throw new Error(heldBack(APPROVAL_UNPUSHED_STOP, `Couldn't fetch the staged change from \`${ref}\`, so nothing was pushed: ${describe(error)}`), { cause: error });
  }
  if (fetched !== approved) {
    throw new Error(
      heldBack(
        APPROVAL_UNPUSHED_STOP,
        `\`${ref}\` holds commit \`${fetched.slice(0, 7)}\`, not \`${approved.slice(0, 7)}\`, the one approved, so nothing was pushed. Remove \`${ALLOW_PROTECTED_LABEL}\` and add the trigger label again to have the agent build it again.`,
      ),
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

/**
 * **An approval the branch moved under, ended with its staged change** (#928):
 * the approved commit no longer builds on the branch as it is, so it can never
 * be pushed, and a staged ref left holding it would refuse every later flag
 * and trigger the same way. So the staged ref is deleted, leased on the
 * approved commit, and `agent:allow-protected` taken off, since it approved
 * that change and grants nothing else; the next trigger then runs the agent
 * from the branch as it is. Throws the refusal: `moved`, the sentence saying
 * what moved, then what was done and how to go on, under
 * `APPROVAL_UNPUSHED_STOP`, so no agent is handed it. A deletion that fails says
 * how to delete the ref by hand, which is the one way on then.
 */
export const expireStaged = async (opts: {
  readonly loop: Writer;
  readonly workflow: Writer;
  readonly ref: string;
  readonly sha: string;
  readonly item: number;
  readonly where: string;
  readonly trigger: string;
  readonly moved: string;
}): Promise<never> => {
  const { loop, workflow, ref, sha, item, where, trigger, moved } = opts;
  const deleted = await tolerated(inWriteLog(`Could not delete ${ref}, whose change can no longer be approved.`), () =>
    loop.deleteRef({ ref, lease: { tip: sha } }),
  );
  await useUpGrant(workflow, item, where);
  if (deleted) console.log(`Deleted ${ref}: the branch moved since its change was staged.`);
  throw new Error(
    heldBack(
      APPROVAL_UNPUSHED_STOP,
      deleted
        ? `${moved} The staged change is deleted, and \`${ALLOW_PROTECTED_LABEL}\` taken off, so add \`${trigger}\` again to have the agent build it from the branch as it is now.`
        : `${moved} The staged change could not be deleted, so delete it by hand with \`git push origin :${ref}\`, then add \`${trigger}\` again to have the agent build it from the branch as it is now.`,
    ),
  );
};

/**
 * **A staged change a later run declined, deleted** (#928): a run on the item
 * that ends well without staging anything is the agent's newer work, done
 * without the protected change, so whatever an earlier run staged on `refs`,
 * the item's staged refs, is deleted, each leased on its tip as read here.
 * Never stops the
 * command: a staged ref left behind is still one an approval refuses once the
 * branch has moved, which deletes it then.
 */
export const clearStaged = async (github: GitHubReader, writer: Writer, refs: readonly string[]): Promise<void> => {
  for (const ref of refs) {
    let tip: string;
    try {
      tip = await github.refTip(ref);
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) {
        console.log(`::warning::Could not read ${ref}, so a change staged there was not deleted; delete it by hand with \`git push origin :${ref}\`. ${describe(error)}`);
      }
      continue;
    }
    const deleted = await tolerated(inWriteLog(`Could not delete ${ref}; delete it by hand with \`git push origin :${ref}\`.`), () =>
      writer.deleteRef({ ref, lease: { tip } }),
    );
    if (deleted) console.log(`Deleted ${ref}: this run ended well without staging, which declines the change staged there.`);
  }
};
