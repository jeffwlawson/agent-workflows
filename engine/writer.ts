/**
 * The engine's writer (ADR 0005): a command calls it once per write, each write
 * a type named for what GitHub does, never for what the loop means. Every
 * write is counted against the command's limit for its type, appended to the
 * write log as it lands, and thrown on failure.
 *
 * Two writers, one per token, share one log and one set of limits, so the log
 * reads in one order across tokens. The writer does not latch: a failed write
 * throws, and whether the command stops is whether the loop caught the throw.
 * Only the loop knows which writes it can live without.
 *
 * What a write does is a `Backend`: `githubWrites` in `engine/writes.ts` and
 * `gitWrites` in `engine/git.ts` for a run, a fake for a test. Limits, the log
 * and the throw are this module's, so a test exercises the same ones a run does.
 */
import { GitHubError } from "./github.js";

/**
 * A refusal a write type accepts, declared where it makes the call: `when`
 * picks it out of what the call threw, and `reason` is what the log says of it,
 * an expected result rather than an error. The call still throws it, for the
 * write type to turn into its outcome.
 */
export interface Tolerated {
  readonly when: (error: unknown) => boolean;
  readonly reason: string;
}

/** One GitHub call a write makes: a read only looks, a write changes something. */
export type Call = <C>(label: string, request: () => Promise<C>, kind?: "read" | "write", tolerated?: Tolerated) => Promise<C>;

/** A write that landed, or found the record already as asked. */
export interface Done {
  readonly outcome: "applied" | "unchanged";
}

/** A write that made something with a URL of its own. */
export interface Posted {
  readonly outcome: "applied";
  readonly url: string;
}

/** One thread of a review, as `AddPullRequestReviewInput.threads` takes it. No `line` is a file-level thread. */
export interface ReviewThread {
  readonly path: string;
  readonly body: string;
  readonly line?: number;
  readonly side?: "LEFT" | "RIGHT";
  readonly startLine?: number;
  readonly startSide?: "LEFT" | "RIGHT";
}

/**
 * A review's variables, and only its variables: the mutation is the engine's
 * own, so no caller can choose what runs with the token (#399). The event is
 * the engine's too, always `COMMENT`.
 */
export interface ReviewVariables {
  readonly pullRequestId: string;
  /** The commit reviewed, so a push during the run does not move what the threads anchor to. */
  readonly commitOID: string;
  readonly body: string;
  readonly threads: readonly ReviewThread[];
}

export type ResolutionReason = "ADDRESSED" | "WONT_FIX";

export interface CommitStatusWrite {
  readonly sha: string;
  readonly context: string;
  readonly state: "error" | "failure" | "pending" | "success";
  readonly description: string;
  readonly targetUrl?: string;
}

export interface ThreadClose {
  readonly threadId: string;
  /** The reply to post before the resolve, or `undefined` where the thread already carries it. */
  readonly reply: string | undefined;
  readonly reason: ResolutionReason;
}

/** A reply posted, with its permalink where GitHub answered with one. */
export interface Replied {
  readonly outcome: "applied";
  readonly url?: string;
}

/** A reply to a review thread, which leaves the thread as it was: open, if it was open. */
export interface ThreadReply {
  readonly threadId: string;
  readonly body: string;
}

/**
 * What a ref must hold on the remote for a push to it to go ahead, as git's
 * `--force-with-lease` checks it: the commit the caller read it at, or no
 * such ref at all.
 */
export type Lease = { readonly tip: string } | { readonly absent: true };

/** `commit` pushed to `ref`, a full ref name such as `refs/heads/x`, under `lease`. */
export interface RefPush {
  readonly ref: string;
  readonly commit: string;
  readonly lease: Lease;
}

/** `ref` deleted on the remote, leased against the tip the caller read. */
export interface RefDelete {
  readonly ref: string;
  readonly lease: { readonly tip: string };
}

/** A pull request to open, from `head` into `base`, both branch names. */
export interface PullRequestOpen {
  readonly base: string;
  readonly head: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
}

/**
 * A pull request opened: its number and link. `readBack` is the server error
 * GitHub answered the open with, where it did and the read-back found the
 * pull request open all the same, so the caller can say so.
 */
export interface Opened {
  readonly outcome: "applied";
  readonly number: number;
  readonly url: string;
  readonly readBack?: string;
}

/**
 * An issue to open, with its labels set in the same call. `readBack` is how a
 * server error is read past: the issues carrying `label` are listed, and the
 * first whose body `matches` accepts is the one this write made. Both are the
 * caller's, so the engine spells no label and parses no marker.
 */
export interface IssueCreate {
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly readBack: {
    readonly label: string;
    readonly matches: (body: string) => boolean;
  };
}

/**
 * An issue opened: its number and link. `readBack` is the server error GitHub
 * answered the create with, where it did and the read-back found the issue
 * all the same, so the caller can say so.
 */
export interface IssueCreated {
  readonly outcome: "applied";
  readonly number: number;
  readonly url: string;
  readonly readBack?: string;
}

/**
 * A pull request's title and body. `body` is handed the body as it is now and
 * returns the new one, or `undefined` to leave it, so a splice is made against
 * what a maintainer wrote while the run worked rather than against a copy read
 * before it.
 */
export interface PullRequestEdit {
  readonly title?: string;
  readonly body?: (live: string) => string | undefined;
}

/**
 * A pull request squash-merged, guarded on its head: GitHub refuses the merge
 * where the head is no longer `sha`. The message is left to the repository's
 * squash setting where it is not given.
 */
export interface PullRequestMerge {
  readonly pr: number;
  /** The head to guard on, all 40 characters: a short one is refused before any call. */
  readonly sha: string;
  readonly title: string;
  readonly message?: string;
}

/** A pull request merged: the merge commit it made. */
export interface Merged {
  readonly outcome: "applied";
  readonly sha: string;
}

export interface Writer {
  addLabel(issue: number, label: string): Promise<Done>;
  /** A label that is not there is `unchanged`, not a failure. */
  removeLabel(issue: number, label: string): Promise<Done>;
  setCommitStatus(status: CommitStatusWrite): Promise<Done>;
  comment(issue: number, body: string): Promise<Posted>;
  /** A pull request that is not a draft is `unchanged`. */
  markReadyForReview(pr: number): Promise<Done>;
  postReview(variables: ReviewVariables): Promise<Posted>;
  /**
   * The reply, then the resolve, the resolve only once the reply landed: a
   * thread closed with no reply loses the only record of why. Logged `partial`
   * where the reply landed and the resolve did not.
   */
  replyAndResolve(thread: ThreadClose): Promise<Done>;
  /** A reply alone: the thread is never resolved by it. Its permalink where GitHub answered with one. */
  reply(reply: ThreadReply): Promise<Replied>;
  /** Nothing to change, by title or by what `body` returns for the live body, is `unchanged`. */
  editPullRequest(pr: number, edit: PullRequestEdit): Promise<Done>;
  /**
   * A pull request opened. **A server error is not "not opened"**: GitHub
   * allows one open pull request per head and base, so on one the open pull
   * requests from exactly this head into exactly this base are read back, and
   * the one found is the result. Never matched on anything the body says, and
   * never retried. A read-back that fails too throws `ReadBackFailed`, naming
   * both errors.
   */
  openPullRequest(open: PullRequestOpen): Promise<Opened>;
  /**
   * An issue opened, its labels set at creation. **A server error is not "not
   * created"**: on one, and only on one, the issues carrying the read-back
   * label are listed, never searched, and the first the caller's match
   * accepts is the result. One not found throws the server error; a read-back
   * that fails too throws `ReadBackFailed`, naming both. Never retried.
   */
  createIssue(create: IssueCreate): Promise<IssueCreated>;
  /**
   * A push of a commit to a ref, forced where the lease holds and failed where
   * it does not. A ref already at the commit is `unchanged`.
   */
  pushRef(push: RefPush): Promise<Done>;
  /** A ref deleted, where the lease holds, and failed where it does not. */
  deleteRef(remove: RefDelete): Promise<Done>;
  /**
   * A squash merge of the pull request, guarded on `sha`. Each refusal GitHub
   * answers with (409 the head moved, 405 not mergeable or squash not allowed,
   * 422) fails the write with its answer kept, and none is retried: whether to
   * try again is a decision, and a decision is the loop's.
   */
  mergePullRequest(merge: PullRequestMerge): Promise<Merged>;
}

export type WriteType = keyof Writer;

/** The write types made over git rather than GitHub's API: `gitWrites` in `engine/git.ts`. */
export type GitWriteType = "pushRef" | "deleteRef";

/** What each write does, handed a `Call` for every call it makes, to GitHub or to git, so the log can list them. */
export type Backend = {
  readonly [K in WriteType]: (call: Call, ...args: Parameters<Writer[K]>) => ReturnType<Writer[K]>;
};

/**
 * A command's limit per write type. A type it does not name is limited to
 * none: a write the command never declared it makes is the bug the limit is
 * there to catch.
 */
export type Limits = Readonly<Partial<Record<WriteType, number>>>;

export type Outcome = "applied" | "unchanged" | "partial" | "failed" | "refused";

/** One line of the write log: one write, the token that made it, and what came of it. */
export interface LogEntry {
  readonly seq: number;
  readonly token: string;
  readonly type: WriteType;
  /** What it was aimed at: `#12 agent:fix`, a thread id, a commit and a context. */
  readonly target: string;
  readonly outcome: Outcome;
  /**
   * The GitHub calls it made, in order: `<label> ok`; `<label> expected: <reason>`
   * for a refusal the write type accepts; or, refused, `<label> <status> <reason>`
   * with GitHub's own short reason, and the status where it gave one.
   */
  readonly calls: readonly string[];
  /** What it made, where it made something with a URL. */
  readonly url?: string;
  /** GitHub's answer to the call that failed, capped: only on a `failed` or `partial` write, as evidence. */
  readonly response?: string;
}

/**
 * The log's last line: how the command ended. `by` is the entry of the write
 * whose throw stopped it, where one did, so a `failed` entry it does not name
 * is a failure the loop caught and lived with.
 */
export type Ending =
  | { readonly ended: "finished"; readonly writes: number }
  | { readonly ended: "stopped"; readonly writes: number; readonly by?: number; readonly reason: string };

/**
 * A write that failed, thrown with its log entry, and with what GitHub threw
 * as its `cause`: whether a failure is one the loop can read past, such as a
 * server error on a write that may have landed, is the loop's to judge from it.
 */
export class WriteFailed extends Error {
  constructor(
    readonly entry: LogEntry,
    cause?: unknown,
  ) {
    super(`${entry.type} ${entry.target} ${entry.outcome}: ${entry.calls.at(-1) ?? (cause instanceof Error ? cause.message : "no call made")}`, { cause });
    this.name = "WriteFailed";
  }
}

/**
 * A write GitHub answered with a server error, whose read-back, of whether it
 * landed anyway, failed too: neither "done" nor "not done" is known. Thrown by
 * the write type, as the `cause` of its `WriteFailed`.
 */
export class ReadBackFailed extends Error {
  constructor(
    readonly written: unknown,
    readonly read: unknown,
  ) {
    super(`GitHub answered with a server error (${describe(written)}), and reading back whether the write landed failed too (${describe(read)})`, {
      cause: written,
    });
    this.name = "ReadBackFailed";
  }
}

/** A write past its type's limit, refused before any call: our own code's bug, so never trimmed. */
export class LimitReached extends Error {
  constructor(
    readonly entry: LogEntry,
    readonly limit: number,
  ) {
    super(`${entry.type} ${entry.target} refused: past the limit of ${limit}`);
    this.name = "LimitReached";
  }
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A refused call's line: its label, GitHub's status and short reason, and none of the raw answer. */
const refusal = (label: string, error: unknown): string =>
  error instanceof GitHubError
    ? [label, error.status, error.reason].filter((part) => part !== undefined && part !== "").join(" ")
    : `${label} ${describe(error)}`;

/**
 * The write whose throw stopped a command, where one did: `error` itself, or
 * what it was thrown for. The loop rethrows a write's failure as a sentence a
 * person can act on, with the write's error as its `cause`, and the log still
 * names the write.
 */
const stoppedBy = (error: unknown): WriteFailed | LimitReached | undefined => {
  for (let at = error, depth = 0; at instanceof Error && depth < 10; at = at.cause, depth++) {
    if (at instanceof WriteFailed || at instanceof LimitReached) return at;
  }
  return undefined;
};

/** Each write's target, as the log names it. */
const TARGETS: { readonly [K in WriteType]: (...args: Parameters<Writer[K]>) => string } = {
  addLabel: (issue, label) => `#${issue} ${label}`,
  removeLabel: (issue, label) => `#${issue} ${label}`,
  setCommitStatus: (status) => `${status.sha.slice(0, 7)} ${status.context}=${status.state}`,
  comment: (issue) => `#${issue}`,
  markReadyForReview: (pr) => `#${pr}`,
  postReview: (variables) => `${variables.pullRequestId} ${variables.commitOID.slice(0, 7)}`,
  replyAndResolve: (thread) => `${thread.threadId} ${thread.reason}${thread.reply === undefined ? " (already replied)" : ""}`,
  reply: (reply) => reply.threadId,
  editPullRequest: (pr, edit) => `#${pr}${edit.title === undefined ? "" : " title"}${edit.body === undefined ? "" : " body"}`,
  openPullRequest: (open) => `${open.head} into ${open.base}${open.draft ? " draft" : ""}`,
  // By its title and labels: the body is the caller's prose, and the log is not where it is kept.
  createIssue: (create) => `${JSON.stringify(create.title)}${create.labels.length === 0 ? "" : ` ${create.labels.join(" ")}`}`,
  pushRef: (push) => `${push.ref} ${push.commit.slice(0, 7)} ${"tip" in push.lease ? `over ${push.lease.tip.slice(0, 7)}` : "new"}`,
  deleteRef: (remove) => `${remove.ref} at ${remove.lease.tip.slice(0, 7)}`,
  // The guard in full, since it is the evidence of what was merged; the title, never a body.
  mergePullRequest: (merge) => `#${merge.pr} at ${merge.sha} ${JSON.stringify(merge.title)}`,
};

/** A full commit SHA, as a merge's guard takes it. */
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * Why a write's arguments are refused before any call, where they are: our own
 * code's bug, as a limit past is, so it reaches neither GitHub nor a fake.
 */
const MALFORMED: { readonly [K in WriteType]?: (...args: Parameters<Writer[K]>) => string | undefined } = {
  // A short SHA is a lesson learned by hand: GitHub does not take it as the guard it reads like.
  mergePullRequest: (merge) =>
    FULL_SHA.test(merge.sha) ? undefined : `the head to guard the merge on is not a full 40-character SHA: ${JSON.stringify(merge.sha)}`,
};

export interface WriteLog {
  /** Every entry so far, in the order they were made. */
  readonly entries: readonly LogEntry[];
  /**
   * Append the last line: finished, or stopped by `error`. The caller of the
   * command calls it once, after the command returns or throws.
   */
  end(error?: unknown): Ending;
}

/**
 * One writer per token in `backends`, sharing `limits` and a log, each line of
 * which is handed to `appendLine` as it is made: a command declares the file
 * it lands in, and a command cancelled half way leaves what it did.
 */
export const createWriters = <T extends string>(options: {
  readonly backends: Readonly<Record<T, Backend>>;
  readonly limits: Limits;
  readonly appendLine: (line: string) => void;
}): { readonly writers: Readonly<Record<T, Writer>>; readonly log: WriteLog } => {
  const entries: LogEntry[] = [];
  const counts = new Map<WriteType, number>();

  const record = (entry: Omit<LogEntry, "seq">): LogEntry => {
    const full: LogEntry = { seq: entries.length + 1, ...entry };
    entries.push(full);
    options.appendLine(JSON.stringify(full));
    return full;
  };

  const write = async <K extends WriteType>(
    token: T,
    backend: Backend,
    type: K,
    args: Parameters<Writer[K]>,
  ): Promise<Awaited<ReturnType<Writer[K]>>> => {
    const target = (TARGETS[type] as (...a: Parameters<Writer[K]>) => string)(...args);
    const limit = options.limits[type] ?? 0;
    const used = (counts.get(type) ?? 0) + 1;
    counts.set(type, used);
    if (used > limit) {
      throw new LimitReached(record({ token, type, target, outcome: "refused", calls: [] }), limit);
    }
    const malformed = (MALFORMED[type] as ((...a: Parameters<Writer[K]>) => string | undefined) | undefined)?.(...args);
    if (malformed !== undefined) {
      // No call was made, so `calls` stays empty, as a limit past leaves it: the reason is the error's.
      throw new WriteFailed(record({ token, type, target, outcome: "refused", calls: [] }), new Error(malformed));
    }
    const calls: string[] = [];
    let wrote = false;
    let thrown: unknown;
    const call: Call = async (label, request, kind = "write", tolerated) => {
      try {
        const value = await request();
        calls.push(`${label} ok`);
        if (kind === "write") wrote = true;
        return value;
      } catch (error) {
        calls.push(tolerated?.when(error) === true ? `${label} expected: ${tolerated.reason}` : refusal(label, error));
        thrown = error;
        throw error;
      }
    };
    const apply = backend[type] as (call: Call, ...a: Parameters<Writer[K]>) => ReturnType<Writer[K]>;
    let done: Awaited<ReturnType<Writer[K]>>;
    try {
      done = await apply(call, ...args);
    } catch (error) {
      // A throw outside any call, such as from an edit's `body`, still says what it was.
      if (error !== thrown) calls.push(describe(error));
      const response = error instanceof GitHubError ? error.raw : undefined;
      throw new WriteFailed(
        record({ token, type, target, outcome: wrote ? "partial" : "failed", calls, ...(response === undefined ? {} : { response }) }),
        error,
      );
    }
    const result = done as Done | Posted | Opened | IssueCreated | Merged;
    record({ token, type, target, outcome: result.outcome, calls, ...("url" in result ? { url: result.url } : {}) });
    return done;
  };

  const writer = (token: T, backend: Backend): Writer => {
    const bound = <K extends WriteType>(type: K) =>
      ((...args: Parameters<Writer[K]>) => write(token, backend, type, args)) as unknown as Writer[K];
    return {
      addLabel: bound("addLabel"),
      removeLabel: bound("removeLabel"),
      setCommitStatus: bound("setCommitStatus"),
      comment: bound("comment"),
      markReadyForReview: bound("markReadyForReview"),
      postReview: bound("postReview"),
      replyAndResolve: bound("replyAndResolve"),
      reply: bound("reply"),
      editPullRequest: bound("editPullRequest"),
      openPullRequest: bound("openPullRequest"),
      createIssue: bound("createIssue"),
      pushRef: bound("pushRef"),
      deleteRef: bound("deleteRef"),
      mergePullRequest: bound("mergePullRequest"),
    };
  };

  const writers = Object.fromEntries(
    (Object.entries(options.backends) as [T, Backend][]).map(([token, backend]) => [token, writer(token, backend)]),
  ) as Record<T, Writer>;

  const end = (error?: unknown): Ending => {
    const writes = entries.length;
    const by = stoppedBy(error);
    const ending: Ending =
      error === undefined
        ? { ended: "finished", writes }
        : { ended: "stopped", writes, ...(by === undefined ? {} : { by: by.entry.seq }), reason: describe(error) };
    options.appendLine(JSON.stringify(ending));
    return ending;
  };

  return { writers, log: { entries, end } };
};
