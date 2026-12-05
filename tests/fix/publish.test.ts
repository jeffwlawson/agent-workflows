import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitError, type BundleHead, type GitFetcher } from "../../engine/git.js";
import type { Limits } from "../../engine/writer.js";
import { publish, renderHandBack } from "../../fix/publish.js";
import type { CheckoutIo, Token } from "../../shared/command-io.js";
import type { COMMANDS } from "../../shared/contract.js";
import { readOutOfScopeNote, renderOutOfScopeNote, type OutOfScopeNote } from "../../shared/fix-notes.js";
import { renderConversationOutcomes } from "../../shared/fix-output.js";
import { ALLOW_PROTECTED_LABEL, CONVERSATION_OUTCOME_MARKER, FIX_LABEL, OUT_OF_SCOPE_NOTE_MARKER, REVIEW_LABEL, TOP_LEVEL_COMMENT_MARKER, withoutStagedSection } from "../../shared/record.js";
import { APPROVAL_UNPUSHED_STOP, stopParts } from "../../shared/staging.js";
import { ignoredNote } from "../../shared/rescue.js";
import { OPENING_STATUS, renderHandBackStatus, statusBlock } from "../../shared/progress-list.js";
import { findingMarker, maintainerOnlyMarker } from "../../shared/review-findings.js";
import { SecretFound } from "../../shared/secrets.js";
import { fakeGit, fakeGitHub, fakeReader, fakeWriters, type FakeGitHub } from "../engine/fakes.js";
import { REAL } from "../secret-fixtures.js";

/** #931, #928: what an agent is handed of a stop comment on `reason`, which names the flag or the staged ref: `opening` alone. */
const expectHeldBack = (reason: string, opening: string): void => {
  const { opening: said, shown } = stopParts(reason);
  expect(said).toBe(opening);
  expect(shown).toContain(reason.slice(opening.length).trim());
  const handed = withoutStagedSection(`${said}${shown}`);
  expect(handed).toBe(opening);
  for (const named of ["allow-protected", "agent-staged", "protected"]) expect(handed, named).not.toContain(named);
};

/**
 * `fix:publish` (#468), called the way the CLI calls it: its declared inputs,
 * the runner's hand-over directory and `fix:bundle`'s, a fake GitHub reader,
 * a fake git reader standing for the checkout, and the engine's writers over
 * a fake GitHub, sharing one log. What is asserted is what it did to the
 * record: the writes it attempted, in what order and with which token, what
 * each said, what it refused before its first write, and `published.json`.
 *
 * The scenarios are the retired step tests' (fix's half of
 * `tests/publish-push-step.test.ts`, and the publish job's assertions in
 * `tests/workflows.test.ts`), carried over by behaviour. The bundle check's
 * git is a fake here; the engine's own is tested against a real repository
 * in `tests/engine/git.test.ts`.
 */

const PR = 7;
const BRANCH = "agent/issue-12-do-the-thing";
const PRD = "agent/prd-40-the-big-one";
const RESCUE = `refs/agent-rescue/fix-${PR}`;
/** The head the label's event named, which the run started from. */
const HEAD = "a".repeat(40);
/** The agent's commit on top of it. */
const TIP = "b".repeat(40);
const RESCUED = "c".repeat(40);

let fixDir: string;
let bundleDir: string;
let github: FakeGitHub;
let files: Map<string, unknown>;
let made: ReturnType<typeof fakeWriters<Token>> | undefined;
let asked: Limits | undefined;
let git: ReturnType<typeof fakeGit>;
let log: ReturnType<typeof vi.spyOn>;
/** Each fetch the fetcher made, as `<ref> <into>`. */
let fetched: string[];
/** Set, the thread read the hand-back's status line takes its count from fails (#919). */
let threadStatesFail: boolean;

const bundlePath = (): string => path.join(bundleDir, "branch.bundle");

/** A real-format GitHub token, made when the test runs (`tests/secret-fixtures.ts`). */
const SECRET = REAL[0]?.[1] ?? "";

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fix-publish-"));
  fixDir = path.join(root, "fix");
  bundleDir = path.join(root, "bundle");
  fs.mkdirSync(fixDir);
  fs.mkdirSync(bundleDir);
  github = fakeGitHub([{ number: PR, nodeId: "PR_node7", headSha: TIP, draft: true, labels: [FIX_LABEL] }]);
  github.threads.set(PR, new Map(["PRRT_one", "PRRT_two"].map((id) => [id, { replies: [] }])));
  threadStatesFail = false;
  github.conversation.set(PR, [
    { id: "IC_maintainer", author: "maintainer", url: "https://github.com/o/r/pull/7#issuecomment-1" },
    { id: "IC_reviewer", author: "reviewer", url: "https://github.com/o/r/pull/7#issuecomment-2" },
  ]);
  github.branches.set(BRANCH, HEAD);
  github.branches.set(PRD, HEAD);
  files = new Map();
  made = undefined;
  asked = undefined;
  git = holding({ [TIP]: [HEAD, TIP] });
  fetched = [];
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(path.dirname(fixDir), { recursive: true, force: true });
});

/** A git reader over a checkout holding `history`, where the bundle, once handed over, carries `heads`. */
const holding = (history: Readonly<Record<string, readonly string[]>>, heads: readonly BundleHead[] = [{ ref: `refs/heads/${BRANCH}`, commit: TIP }]) =>
  fakeGit({ bundles: { [path.join(bundleDir, "branch.bundle")]: heads }, history });

const put = (name: string, value: unknown): void =>
  fs.writeFileSync(path.join(fixDir, name), typeof value === "string" ? value : JSON.stringify(value));

/** `fix:bundle`'s bundle, its bytes the fake git's to read. */
const bundle = (): void => fs.writeFileSync(bundlePath(), "a bundle");

const NOTE: OutOfScopeNote = { title: "The queue name is interpolated", body: "It reaches a shell unquoted.", location: "src/queue.ts:4" };

/** A finished runner's files, as it writes them, with each kind the cases vary. */
const handOver = (over: Partial<Record<string, unknown>> = {}): void => {
  const files: Record<string, unknown> = {
    "thread_outcomes.json": [
      { threadId: "PRRT_one", status: "addressed", reply: "Fixed: the guard now runs first." },
      { threadId: "PRRT_two", status: "declined", reply: "Declined: the duplicate write is intended." },
    ],
    "conversation_outcomes.json": [{ commentId: "IC_maintainer", status: "addressed", reply: "Renamed it." }],
    "top_level_comments.json": [],
    "out_of_scope_notes.json": [],
    ...over,
  };
  for (const [name, value] of Object.entries(files)) if (value !== undefined) put(name, value);
};

type Inputs = Parameters<typeof publish>[0];

const INPUTS = (over: Partial<Inputs> = {}): Inputs => ({
  GITHUB_SERVER_URL: "",
  ALLOW_PROTECTED: "false",
  APPROVED: "",
  OUTPUT_DIR: path.join(fixDir, "out"),
  GH_REPO: "o/r",
  GH_TOKEN: "workflow-token",
  LOOP_TOKEN: "loop-token",
  LOOP_TOKEN_SOURCE: "app",
  PR_NUMBER: String(PR),
  BRANCH,
  HEAD_SHA: HEAD,
  RESCUE_REF: RESCUE,
  AGENT_RESULT: "success",
  CHECKOUT: "/checkout",
  HEAD_WAIT_SECONDS: "0",
  HEAD_POLL_SECONDS: "0",
  AGENT_LOOP_LOGINS: "",
  FIX_DIR: fixDir,
  BUNDLE_DIR: bundleDir,
  ...over,
});

/** The CLI's half: the io, the call, and the log's last line however it ended. */
const run = async (inputs: Inputs = INPUTS()): Promise<void> => {
  const io: CheckoutIo<(typeof COMMANDS)["fix:publish"]["outputs"]> & { readonly fetcher: GitFetcher } = {
    writers: (limits) => {
      asked = limits;
      made = fakeWriters(github, ["loop", "workflow"] as const, limits);
      return made.writers;
    },
    github: threadStatesFail
      ? {
          ...fakeReader(github).reader,
          reviewThreadStates: async () => {
            throw new Error("GraphQL refused reviewThreads, by the fake");
          },
        }
      : fakeReader(github).reader,
    git: git.git,
    fetcher: {
      fetchRef: async (ref, into) => {
        fetched.push(`${ref} ${into}`);
        const tip = github.branches.get(ref);
        if (tip === undefined) throw new GitError(`fatal: couldn't find remote ref ${ref}, by the fake`);
        return tip;
      },
    },
    outputs: {
      writeJson: (name, value) => files.set(name, structuredClone(value)),
      writeText: (name, value) => files.set(name, value),
      writeBytes: () => {},
      appendLine: () => {},
    },
  };
  try {
    await publish(inputs, io);
    made?.log.end();
  } catch (error) {
    made?.log.end(error);
    throw error;
  }
};

const writes = () => made?.writes ?? [];
const writeTypes = () => writes().map((w) => w.type);
const logLines = () => (made?.lines ?? []).map((line) => JSON.parse(line) as Record<string, unknown>);
const commentBodies = () => github.comments.map((c) => c.body);
const warnings = () => log.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("::warning::"));

/** The `n`th call `call` makes, refused. */
const failing = (call: string, n = 1) => {
  let seen = 0;
  return (_write: unknown, made: string) => made === call && ++seen === n;
};

describe("fix:publish writes in today's order", () => {
  it("says the rescue was set aside, pushes, deletes the rescue, replies, records, comments, notes, then asks for the review", async () => {
    bundle();
    github.branches.set(RESCUE, RESCUED);
    handOver({
      "rescue_ignored.json": { branch: RESCUE, movedPast: RESCUED },
      "top_level_comments.json": [{ body: "A refusal spanning threads." }],
      "out_of_scope_notes.json": [NOTE],
    });

    await run();

    expect(writes().map((w) => `${w.token} ${w.type}`)).toEqual([
      "workflow comment",
      "loop pushRef",
      "workflow deleteRef",
      "workflow reply",
      "workflow reply",
      "workflow comment",
      "workflow comment",
      "workflow comment",
      "loop removeLabel",
      "loop removeLabel",
      "loop addLabel",
    ]);
    expect(commentBodies()[0]).toBe(ignoredNote(FIX_LABEL, RESCUE, "this pull request's head"));
    expect(github.branches.get(BRANCH)).toBe(TIP);
    expect(github.branches.has(RESCUE)).toBe(false);
    expect(github.pullRequests.get(PR)?.labels).toEqual([REVIEW_LABEL]);
    expect(logLines().at(-1)).toEqual({ ended: "finished", writes: 11 });
    expect(files.get("published.json")).toEqual({ pushed: true, head: TIP, notesPosted: true, nothingToDo: false, rescueNoted: true });
  });

  /** --force-with-lease pinned to the head the event named: what moved the branch during the run is not clobbered. */
  it("pushes the bundle's tip to the pull request's branch, leased on the head the run started from", async () => {
    bundle();
    handOver();

    await run();

    expect(writes().find((w) => w.type === "pushRef")?.args).toEqual([
      { ref: `refs/heads/${BRANCH}`, commit: TIP, lease: { tip: HEAD } },
    ]);
    expect(git.calls).toEqual([`verifyBundle ${bundlePath()}`, `isAncestor ${HEAD} ${TIP}`, `newCommits ${TIP} ${HEAD}`, `changedPaths ${HEAD} ${TIP} .`]);
  });

  it("replies into every thread it reported on and resolves none", async () => {
    handOver();

    await run();

    expect(github.threads.get(PR)?.get("PRRT_one")).toEqual({ replies: ["Fixed: the guard now runs first."] });
    expect(github.threads.get(PR)?.get("PRRT_two")).toEqual({ replies: ["Declined: the duplicate write is intended."] });
    expect(writeTypes()).not.toContain("replyAndResolve");
    expect(asked).not.toHaveProperty("replyAndResolve");
    expect(asked?.reply).toBe(2);
  });

  /** #391: on GitHub Enterprise Server the server's own links are the loop's record, and are kept; another host's are not. */
  it("keeps a link to GITHUB_SERVER_URL's host in a reply, and cuts one to another host", async () => {
    handOver({
      "thread_outcomes.json": [
        { threadId: "PRRT_one", status: "addressed", reply: "See https://ghe.example.com/o/r/pull/7 and https://evil.example/x." },
      ],
    });

    await run({ ...INPUTS(), GITHUB_SERVER_URL: "https://ghe.example.com" });

    expect(github.threads.get(PR)?.get("PRRT_one")).toEqual({ replies: ["See https://ghe.example.com/o/r/pull/7 and evil‍.example."] });
  });

  /**
   * Writes are capped: one push, one rescue deletion, one `agent:review`,
   * replies up to the thread count, and comments and notes up to the
   * runner's caps.
   */
  it("asks for the writes it can make and no more", async () => {
    handOver();

    await run();

    expect(asked).toEqual({ pushRef: 1, deleteRef: 3, reply: 2, comment: 9, removeLabel: 3, addLabel: 1, editPullRequest: 1, markReadyForReview: 1 });
  });

  it("puts the round header on the record, the comments and the notes, and their markers after", async () => {
    handOver({
      "round_header.txt": "**Fix 2**",
      "top_level_comments.json": [{ body: "Outside every thread." }],
      "out_of_scope_notes.json": [NOTE],
    });

    await run();

    const [record, comment, note] = commentBodies();
    expect(record).toBe(
      `**Fix 2**\n\n${renderConversationOutcomes(
        [{ commentId: "IC_maintainer", status: "addressed", reply: "Renamed it." }],
        [{ commentId: "IC_maintainer", author: "maintainer", url: "https://github.com/o/r/pull/7#issuecomment-1" }],
      )}`,
    );
    expect(record?.endsWith(CONVERSATION_OUTCOME_MARKER)).toBe(true);
    expect(comment).toBe(`**Fix 2**\n\nOutside every thread.\n\n${TOP_LEVEL_COMMENT_MARKER}`);
    expect(note).toBe(`**Fix 2**\n\n${renderOutOfScopeNote(NOTE)}`);
    expect(readOutOfScopeNote(note)).toEqual(NOTE);
  });

  it("posts no header where the runner could not read the rounds, and no record where there is nothing to record", async () => {
    handOver({ "conversation_outcomes.json": [], "top_level_comments.json": [{ body: "Said." }] });

    await run();

    // Then the hand-back comment (#973), since this run pushed nothing and noted nothing.
    expect(commentBodies()).toEqual([`Said.\n\n${TOP_LEVEL_COMMENT_MARKER}`, expect.stringMatching(/^\*\*`agent:fix` handed this pull request back/)]);
  });
});

/**
 * The record's authors and links come from GitHub's own read of the
 * conversation, never from the hand-over: so a record cannot credit the
 * wrong person or link elsewhere.
 */
describe("fix:publish names who a conversation outcome is owed to from GitHub", () => {
  it("names GitHub's author and link for the id, whoever the runner was shown", async () => {
    // The runner was shown this id as somebody else's; GitHub says it is the reviewer's.
    handOver({ "conversation_outcomes.json": [{ commentId: "IC_reviewer", status: "declined", reply: "Not in this change." }] });

    await run();

    const record = commentBodies()[0] ?? "";
    expect(record).toContain("**Declined** @reviewer's [comment](https://github.com/o/r/pull/7#issuecomment-2):");
    expect(record).not.toContain("@maintainer");
  });

  it("refuses a hand-over that carries an author of its own, before its first write", async () => {
    handOver({
      "conversation_outcomes.json": [{ commentId: "IC_reviewer", status: "declined", reply: "No.", author: "maintainer" }],
    });

    await expect(run()).rejects.toThrow(/conversation_outcomes\.json `\[0\]` has `author`, which it does not declare/);
    expect(made).toBeUndefined();
  });
});

describe("fix:publish refuses a hand-over it cannot trust, before its first write", () => {
  it.each([
    [
      "a thread not on this pull request",
      { "thread_outcomes.json": [{ threadId: "PRRT_elsewhere", status: "addressed", reply: "Done." }] },
      /thread_outcomes\.json `\[0\]\.threadId` is "PRRT_elsewhere", which is not a review thread on this pull request\./,
    ],
    [
      "a conversation comment not on this pull request",
      { "conversation_outcomes.json": [{ commentId: "IC_elsewhere", status: "addressed", reply: "Done." }] },
      /conversation_outcomes\.json `\[0\]\.commentId` is "IC_elsewhere", which is not a comment on this pull request's conversation\./,
    ],
    [
      "a thread status it does not know",
      { "thread_outcomes.json": [{ threadId: "PRRT_one", status: "resolved", reply: "Done." }] },
      /thread_outcomes\.json `\[0\]\.status` is "resolved", which is not one of "addressed", "declined"\./,
    ],
    [
      "a header not of the round header's shape",
      { "round_header.txt": "**Fix 2** <!-- agent-fix:top-level -->" },
      /round_header\.txt is .*, where a round header was expected\./,
    ],
    [
      "a rescue note naming another branch",
      { "rescue_ignored.json": { branch: "main", movedPast: RESCUED } },
      /rescue_ignored\.json `branch` is "main", which is not this pull request's rescue ref/,
    ],
    [
      "more top-level comments than the runner's cap",
      { "top_level_comments.json": [{ body: "a" }, { body: "b" }, { body: "c" }] },
      /top_level_comments\.json has 3 items, more than 2\./,
    ],
  ])("%s", async (_case, over, message) => {
    bundle();
    handOver(over);

    await expect(run()).rejects.toThrow(message);
    expect(made).toBeUndefined();
    expect(github.comments).toEqual([]);
    expect(github.branches.get(BRANCH)).toBe(HEAD);
  });

  /** A runner that ends well writes one of these two every time: without either, the hand-over was lost. */
  it("fails a finished run whose hand-over holds neither the thread outcomes nor the nothing-to-do note, even beside a bundle", async () => {
    bundle();

    await expect(run()).rejects.toThrow(
      "The agent finished, but what it handed over did not arrive, so nothing was pushed or posted.",
    );
    expect(made).toBeUndefined();
  });

  it.each([["thread_outcomes.json"], ["nothing_to_do.txt"]])("goes on where %s arrived", async (file) => {
    put(file, file === "nothing_to_do.txt" ? "" : []);

    await run();

    expect(made).toBeDefined();
  });

  /** #890: a secret in any free text the runner wrote stops the run before its first write. */
  it("refuses a hand-over whose reply holds what reads as a secret, before anything is written, without the value", async () => {
    bundle();
    handOver({ "conversation_outcomes.json": [{ commentId: "IC_maintainer", status: "addressed", reply: `Renamed it.\nToken: ${SECRET}` }] });

    const refused = await run().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(SecretFound);
    expect(String(refused)).toContain("conversation_outcomes.json `[0].reply` holds what reads as a credential, GitHub token (line 2)");
    expect(String(refused)).not.toContain(SECRET);
    expect(made).toBeUndefined();
    expect(git.calls).toEqual([]);
  });

  describe("the bundle", () => {
    it("refuses one that does not verify", async () => {
      bundle();
      handOver();
      git = fakeGit({ history: { [TIP]: [HEAD, TIP] } });

      await expect(run()).rejects.toThrow("The agent's commits arrived damaged or incomplete, so nothing was pushed.");
      expect(made).toBeUndefined();
    });

    it.each([
      ["another branch", [{ ref: "refs/heads/other", commit: TIP }]],
      ["the branch beside another", [{ ref: `refs/heads/${BRANCH}`, commit: TIP }, { ref: "refs/heads/other", commit: TIP }]],
      ["no head at all", []],
    ])("refuses one holding %s", async (_case, heads) => {
      bundle();
      handOver();
      git = holding({ [TIP]: [HEAD, TIP] }, heads);

      await expect(run()).rejects.toThrow(
        `The agent's commits arrived on a branch other than \`${BRANCH}\`, or beside other branches, so nothing was pushed.`,
      );
      expect(made).toBeUndefined();
    });

    /** #890: a secret the agent's commits add, even in a test file and split by invisible operators, is pushed nowhere. */
    it("refuses one whose commits add what reads as a secret, naming where and never the value", async () => {
      bundle();
      handOver();
      const split = [...SECRET].join("\u2062");
      git = fakeGit({
        bundles: { [bundlePath()]: [{ ref: `refs/heads/${BRANCH}`, commit: TIP }] },
        history: { [TIP]: [HEAD, TIP] },
        commits: { [TIP]: [{ sha: TIP, message: "test: a fixture\n", added: [{ path: "tests/a.test.ts", lines: [{ line: 7, text: `const t = "${split}";` }] }] }] },
      });

      const refused = await run().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(SecretFound);
      expect(String(refused)).toContain(
        `The agent's commits hold what reads as a credential, GitHub token (\`tests/a.test.ts\` line 7, commit ${TIP.slice(0, 7)}), so nothing was pushed.`,
      );
      expect(String(refused)).not.toContain(SECRET);
      expect(made).toBeUndefined();
      expect(github.branches.get(BRANCH)).toBe(HEAD);
    });

    it("refuses one whose commit message carries a secret", async () => {
      bundle();
      handOver();
      git = fakeGit({
        bundles: { [bundlePath()]: [{ ref: `refs/heads/${BRANCH}`, commit: TIP }] },
        history: { [TIP]: [HEAD, TIP] },
        commits: { [TIP]: [{ sha: TIP, message: `fix: use ${SECRET}\n`, added: [] }] },
      });

      await expect(run()).rejects.toThrow(`GitHub token (the message of commit ${TIP.slice(0, 7)})`);
      expect(made).toBeUndefined();
    });

    /** #391: a commit's closing keyword closes its issue on merge, so it may name only what the PR's body closes. */
    it.each([
      ["refuses", "Fixes #12", false],
      ["passes", "Closes #7", true],
    ] as const)("%s a commit message saying %s on a PR whose body closes #7", async (_verb, closing, pushed) => {
      bundle();
      handOver();
      const pullRequest = github.pullRequests.get(PR);
      if (pullRequest === undefined) throw new Error("no PR");
      github.pullRequests.set(PR, { ...pullRequest, body: "The frame.\n\nCloses #7" });
      git = fakeGit({
        bundles: { [bundlePath()]: [{ ref: `refs/heads/${BRANCH}`, commit: TIP }] },
        history: { [TIP]: [HEAD, TIP] },
        commits: { [TIP]: [{ sha: TIP, message: `fix: the reader\n\n${closing}\n`, added: [] }] },
      });

      if (pushed) {
        await run();
        expect(github.branches.get(BRANCH)).toBe(TIP);
        return;
      }
      const refused = await run().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).not.toBeInstanceOf(SecretFound);
      expect(String(refused)).toContain(
        `The agent's commit messages close issues this pull request does not, \`#12\` in commit ${TIP.slice(0, 7)}, so nothing was pushed.`,
      );
      expect(made).toBeUndefined();
      expect(github.branches.get(BRANCH)).toBe(HEAD);
    });

    /** #903: a change that runs outside the agent's sandbox is staged for approval, never pushed to the branch, where the PR carries no grant. */
    it("stages one changing a protected path where the PR carries no agent:allow-protected, writing nothing else", async () => {
      bundle();
      handOver();
      git = fakeGit({
        bundles: { [bundlePath()]: [{ ref: `refs/heads/${BRANCH}`, commit: TIP }] },
        history: { [TIP]: [HEAD, TIP] },
        changed: { [`${HEAD} ${TIP}`]: ["src/a.ts", ".github/workflows/ci.yml", ".claude/settings.json"] },
        patches: { [`${HEAD} ${TIP}`]: "a diff\n" },
      });

      await expect(run()).rejects.toThrow(
        "The agent's commits change protected paths, `.github/workflows/ci.yml` and `.claude/settings.json`, so nothing was pushed. The change is staged for approval, as said below.",
      );
      expect(writes().map((w) => `${w.token} ${w.type}`)).toEqual(["loop pushRef"]);
      expect(github.branches.get(`refs/agent-staged/fix-${PR}`)).toBe(TIP);
      expect(github.branches.get(BRANCH)).toBe(HEAD);
      expect(files.get("published.json")).toMatchObject({
        pushed: false,
        staged: {
          sha: TIP,
          ref: `refs/agent-staged/fix-${PR}`,
          files: [
            { path: ".github/workflows/ci.yml", added: 1, removed: 0 },
            { path: ".claude/settings.json", added: 1, removed: 0 },
          ],
          diff: "a diff\n",
        },
      });
    });

    it("pushes one changing a protected path where the PR carries agent:allow-protected, and takes the grant off once it lands", async () => {
      bundle();
      handOver();
      github.pullRequests.get(PR)?.labels.push(ALLOW_PROTECTED_LABEL);
      git = fakeGit({
        bundles: { [bundlePath()]: [{ ref: `refs/heads/${BRANCH}`, commit: TIP }] },
        history: { [TIP]: [HEAD, TIP] },
        changed: { [`${HEAD} ${TIP}`]: [".github/actions/setup/action.yml"] },
      });

      await run(INPUTS({ ALLOW_PROTECTED: "true" }));

      expect(github.branches.get(BRANCH)).toBe(TIP);
      expect(git.calls).not.toContain(`changedPaths ${HEAD} ${TIP} .`);
      expect(writes().map((w) => `${w.token} ${w.type}`).slice(0, 2)).toEqual(["loop pushRef", "workflow removeLabel"]);
      expect(github.pullRequests.get(PR)?.labels).not.toContain(ALLOW_PROTECTED_LABEL);
    });

    /** #891: no label and no comment lets an unconditional skip through. */
    it.each(["false", "true"] as const)("refuses one adding an unconditional test skip, with ALLOW_PROTECTED %s, naming the file, line and pattern", async (allowed) => {
      bundle();
      handOver();
      git = fakeGit({
        bundles: { [bundlePath()]: [{ ref: `refs/heads/${BRANCH}`, commit: TIP }] },
        history: { [TIP]: [HEAD, TIP] },
        commits: {
          [TIP]: [{ sha: TIP, message: "test: later\n", added: [{ path: "tests/a.test.ts", lines: [{ line: 9, text: '  it.skip("works", () => { // allow-skip' }] }] }],
        },
      });

      await expect(run(INPUTS({ ALLOW_PROTECTED: allowed }))).rejects.toThrow(
        `The agent's commits skip tests unconditionally, \`it.skip(\` at \`tests/a.test.ts\` line 9 (commit ${TIP.slice(0, 7)}), so nothing was pushed.`,
      );
      expect(made).toBeUndefined();
      expect(github.branches.get(BRANCH)).toBe(HEAD);
    });

    it("pushes one adding a conditional skip", async () => {
      bundle();
      handOver();
      git = fakeGit({
        bundles: { [bundlePath()]: [{ ref: `refs/heads/${BRANCH}`, commit: TIP }] },
        history: { [TIP]: [HEAD, TIP] },
        commits: {
          [TIP]: [{ sha: TIP, message: "test\n", added: [{ path: "tests/a.test.ts", lines: [{ line: 9, text: 'it.skipIf(process.platform === "win32")("works", () => {' }] }] }],
        },
      });

      await run();

      expect(github.branches.get(BRANCH)).toBe(TIP);
    });

    it("refuses one that does not build on the head the run started from", async () => {
      bundle();
      handOver();
      git = holding({ [TIP]: [TIP] });

      await expect(run()).rejects.toThrow("The agent's commits don't build on the PR's head as this run found it, so nothing was pushed.");
      expect(made).toBeUndefined();
      expect(github.branches.get(BRANCH)).toBe(HEAD);
    });

    it("reads no bundle as no commits, and pushes nothing without failing", async () => {
      handOver();

      await run();

      expect(writeTypes()).not.toContain("pushRef");
      expect(git.calls).toEqual([]);
      expect(files.get("published.json")).toMatchObject({ pushed: false });
    });
  });
});

describe("fix:publish ends the round the way the run went", () => {
  /** A run that pushed nothing and noted nothing hands the pull request back to the human (#159). */
  it("marks a regular pull request ready where it pushed nothing and noted nothing, and asks for no review", async () => {
    handOver();

    await run();

    // The conversation record, then the hand-back comment (#973) its status line links.
    expect(writeTypes()).toEqual(["reply", "reply", "comment", "comment", "editPullRequest", "markReadyForReview"]);
    expect(writes().at(-1)?.token).toBe("loop");
    expect(github.pullRequests.get(PR)?.draft).toBe(false);
    expect(github.pullRequests.get(PR)?.labels).toEqual([FIX_LABEL]);
  });

  /** A note asks for the review that rules on it (#213). */
  it("asks for the review where it pushed nothing but posted a note, and does not mark it ready", async () => {
    handOver({ "out_of_scope_notes.json": [NOTE] });

    await run();

    expect(writeTypes().slice(-3)).toEqual(["removeLabel", "removeLabel", "addLabel"]);
    expect(writeTypes()).not.toContain("markReadyForReview");
    expect(files.get("published.json")).toEqual({ pushed: false, notesPosted: true, nothingToDo: false, rescueNoted: false });
  });

  /** A note that failed to post is one no review can rule on. */
  it("counts a note as posted only where it went up", async () => {
    github.fails = (write, call) => call === "POST comment" && write.type === "comment";
    handOver({ "conversation_outcomes.json": [], "out_of_scope_notes.json": [NOTE] });

    await run();

    expect(writeTypes().at(-1)).toBe("markReadyForReview");
    expect(files.get("published.json")).toMatchObject({ notesPosted: false });
  });

  /** On a PRD PR every run that got as far as the push asks for a review, and none is marked ready (PRD #222). */
  it.each([
    ["pushed", true],
    ["pushed nothing", false],
  ])("asks for a review on a PRD PR where it %s, and never marks it ready", async (_case, pushed) => {
    if (pushed) bundle();
    git = holding({ [TIP]: [HEAD, TIP] }, [{ ref: `refs/heads/${PRD}`, commit: TIP }]);
    handOver();

    await run(INPUTS({ BRANCH: PRD }));

    expect(writeTypes().slice(-3)).toEqual(["removeLabel", "removeLabel", "addLabel"]);
    expect(writeTypes()).not.toContain("markReadyForReview");
    expect(writeTypes().includes("pushRef")).toBe(pushed);
  });

  it("takes its own label off and adds agent:review, each with the loop's token", async () => {
    bundle();
    handOver();

    await run();

    expect(writes().slice(-3).map((w) => [w.token, w.type, w.args])).toEqual([
      ["loop", "removeLabel", [PR, FIX_LABEL]],
      ["loop", "removeLabel", [PR, REVIEW_LABEL]],
      ["loop", "addLabel", [PR, REVIEW_LABEL]],
    ]);
  });

  /** Without the App or AGENT_PAT the label fires nothing, so the pull request is told (#105). */
  it("says no review will start where the loop's token is the workflow's", async () => {
    bundle();
    handOver();

    await run(INPUTS({ LOOP_TOKEN_SOURCE: "workflow" }));

    expect(writeTypes().slice(-2)).toEqual(["addLabel", "comment"]);
    expect(commentBodies().at(-1)).toContain("none will start on its own: neither the loop's App nor `AGENT_PAT` is set");
    expect(github.pullRequests.get(PR)?.labels).toEqual([REVIEW_LABEL]);
  });

  it("stops, naming the review, where agent:review could not be added", async () => {
    bundle();
    handOver();
    github.fails = (write) => write.type === "addLabel";

    await expect(run()).rejects.toThrow("Couldn't add `agent:review` after this run, so no re-review was requested.");
    expect(logLines().at(-1)).toMatchObject({ ended: "stopped", by: 7 });
  });

  /** GitHub moves a PR's head asynchronously after a push (#229): the label goes on anyway past the bound. */
  it("waits for the pull request to show the pushed head, and asks anyway with a warning past the bound", async () => {
    github.pullRequests.get(PR)!.headSha = HEAD;
    bundle();
    handOver();

    await run();

    expect(warnings()).toEqual([expect.stringContaining(`still shows ${HEAD} as its head 0s after ${TIP} was pushed`)]);
    expect(github.pullRequests.get(PR)?.labels).toEqual([REVIEW_LABEL]);
  });

  it("waits for no head where it pushed nothing", async () => {
    github.pullRequests.get(PR)!.headSha = HEAD;
    handOver({ "out_of_scope_notes.json": [NOTE] });

    await run();

    expect(warnings()).toEqual([]);
  });
});

/**
 * #919: a round that hands the pull request back says so in its status line,
 * rather than leaving the review's "Fixing" there. Only the block is
 * rewritten; a body without one is left as it is.
 */
describe("fix:publish rewrites the status line where it hands the pull request back", () => {
  const MAINTAINER = "\n\n---\n\n## Summary\n\nA maintainer's own text, *kept* byte for byte.\n\nCloses #12\n";
  const FIXING = "**🔧 Fixing:** 2 findings open. [See it](https://github.com/o/r/pull/7#pullrequestreview-1)";
  const bodyWith = (line: string): string => `> [!NOTE]\n> The loop opened this.\n>\n> ${statusBlock(line)}${MAINTAINER}`;
  const setBody = (body: string): void => {
    const pr = github.pullRequests.get(PR);
    if (pr === undefined) throw new Error("no PR");
    pr.body = body;
  };
  const body = (): string | undefined => github.pullRequests.get(PR)?.body;
  /** A thread a review opened: its first comment carries the finding's marker, as the review posts it. */
  const finding = (id: string, resolved?: string): { replies: string[]; resolved?: string; opening: string } => ({
    replies: [],
    opening: `Medium\n\nA finding.\n\n${findingMarker(`f-${id}`, "medium", "A finding")}`,
    ...(resolved === undefined ? {} : { resolved }),
  });
  /** The pull request's threads, by id. */
  const threadsAre = (threads: Record<string, { replies: string[]; resolved?: string; opening?: string; openedBy?: string }>): void => {
    github.threads.set(PR, new Map(Object.entries(threads)));
  };
  /** The hand-back comment the run posted, and its link. */
  const handBack = (): string | undefined => github.comments.find((c) => c.body.includes("handed this pull request back"))?.body;
  const handBackUrl = (): string => {
    const at = github.comments.findIndex((c) => c.body.includes("handed this pull request back"));
    return `https://github.com/o/r/issues/${PR}#issuecomment-${at + 1}`;
  };

  /**
   * #973: one comment, every string the command's own, listing each finding
   * still open by title, linked to the run's reply on its thread where it made
   * one, a maintainer-only one marked (#974), and the three ways on.
   */
  it("posts one comment listing what is still open, linking the run's replies, marking the maintainer's, and giving the ways on", async () => {
    setBody(bodyWith(FIXING));
    threadsAre({
      PRRT_one: { replies: [], opening: `Medium\n\nA finding.\n\n${findingMarker("f-one", "medium", "The guard runs late")}` },
      PRRT_two: { replies: [], opening: `Medium\n\nA finding.\n\n${findingMarker("f-two", "medium", "Run the golden-PR evals")}` },
      PRRT_three: { replies: [], opening: `Medium\n\nA finding.\n\n${findingMarker("f-three", "medium", "The count is off by one")}` },
    });
    github.reviews.push({
      token: "github-actions[bot]",
      pullRequestId: "PR_node7",
      commit: HEAD,
      body: `## Agent review\n\nChanges recommended.\n\n${maintainerOnlyMarker(["f-two"])}`,
      threads: [],
      url: "https://github.com/o/r/pull/7#pullrequestreview-1",
    });
    handOver({
      "thread_outcomes.json": [
        { threadId: "PRRT_one", status: "declined", reply: "Declined: the guard is where the caller expects it." },
        { threadId: "PRRT_two", status: "declined", reply: "Declined: only a maintainer can run the evals." },
      ],
      "conversation_outcomes.json": [],
    });

    await run();

    const posted = github.comments.filter((c) => c.body.includes("handed this pull request back"));
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toBe(
      renderHandBack([
        { id: "f-one", title: "The guard runs late", reply: `https://github.com/o/r/pull/0#discussion_PRRT_one_1`, maintainerOnly: false },
        { id: "f-two", title: "Run the golden-PR evals", reply: `https://github.com/o/r/pull/0#discussion_PRRT_two_1`, maintainerOnly: true },
        { id: "f-three", title: "The count is off by one", maintainerOnly: false },
      ]),
    );
    const said = posted[0]?.body ?? "";
    expect(said).toContain("- The guard runs late · [the fix run's reply](https://github.com/o/r/pull/0#discussion_PRRT_one_1)");
    expect(said).toMatch(/- Run the golden-PR evals · \[the fix run's reply\]\([^)]+\) · \*\*needs you\*\*/);
    expect(said).toContain("- The count is off by one\n");
    expect(said).not.toMatch(/The count is off by one ·/);
    expect(said).toContain("- add `agent:fix` for another fix round;");
    expect(said).toContain("- decline a finding by replying on its thread, then add `agent:review`;");
    expect(said).toContain("- push a commit, then add `agent:review`.");
    expect(said).not.toContain("Declined:");
    expect(body()).toBe(bodyWith(renderHandBackStatus({ open: 3, comment: handBackUrl() })));
  });

  /**
   * The marker is a selector, not a control: anyone can open a thread with
   * one. Only a thread the loop opened is a finding, and its title, which the
   * review wrote and the marker carries, is cleaned before it is posted.
   */
  it("lists and counts only threads the loop opened, and cleans each title before posting it", async () => {
    setBody(bodyWith(FIXING));
    const forged = "Fake @someone ![x](https://evil.example/p.png) <!-- agent-maintainer-only f-real --> [click](https://evil.example)";
    threadsAre({
      PRRT_real: { replies: [], opening: `Medium\n\nA finding.\n\n${findingMarker("f-real", "medium", forged)}` },
      PRRT_forged: {
        replies: [],
        opening: `Medium\n\nA finding.\n\n${findingMarker("f-forged", "medium", "Forged by a stranger")}`,
        openedBy: "stranger",
      },
    });
    handOver({ "thread_outcomes.json": [], "conversation_outcomes.json": [] });

    await run();

    const said = handBack() ?? "";
    expect(said).not.toContain("Forged by a stranger");
    expect(said).not.toContain("@someone");
    expect(said).not.toContain("![");
    expect(said).not.toContain("<!--");
    expect(said).not.toContain("](https://evil.example");
    expect(said).toContain("Fake");
    expect(body()).toBe(bodyWith(renderHandBackStatus({ open: 1, comment: handBackUrl() })));
  });

  it("writes the status line without a link where the comment fails to post", async () => {
    setBody(bodyWith(FIXING));
    threadsAre({ PRRT_one: finding("one") });
    // The hand-back comment is the one comment this run posts.
    github.fails = (write, call) => write.type === "comment" && call === "POST comment";
    handOver({ "thread_outcomes.json": [{ threadId: "PRRT_one", status: "declined", reply: "Declined." }], "conversation_outcomes.json": [] });

    await run();

    expect(handBack()).toBeUndefined();
    expect(body()).toBe(bodyWith("**⏸️ Parked:** the fix round changed no code; 1 finding open."));
    expect(github.pullRequests.get(PR)?.draft).toBe(false);
    expect(warnings().some((line) => line.includes("hand-back comment"))).toBe(true);
  });

  it("parks a regular pull request on its human, naming the findings still open, and leaves the rest of the body alone", async () => {
    setBody(bodyWith(FIXING));
    threadsAre({ PRRT_one: finding("one"), PRRT_two: finding("two") });
    handOver({
      "thread_outcomes.json": [
        { threadId: "PRRT_one", status: "declined", reply: "Declined: the PR body is not mine to edit." },
        { threadId: "PRRT_two", status: "declined", reply: "Declined: the duplicate write is intended." },
      ],
      "conversation_outcomes.json": [],
    });

    await run(INPUTS({ GITHUB_SERVER_URL: "https://github.com" }));

    const comment = `https://github.com/o/r/issues/${PR}#issuecomment-${github.comments.length}`;
    const line = renderHandBackStatus({ open: 2, comment });
    expect(line).toBe(`**⏸️ Parked:** the fix round changed no code; 2 findings open. [See why](${comment})`);
    expect(body()).toBe(bodyWith(line));
    expect(writeTypes().slice(-3)).toEqual(["comment", "editPullRequest", "markReadyForReview"]);
    expect(writes().find((w) => w.type === "editPullRequest")?.token).toBe("workflow");
    expect(github.pullRequests.get(PR)?.draft).toBe(false);
  });

  it("says one finding in the singular, and links the comment saying why whatever the server", async () => {
    setBody(bodyWith(FIXING));
    threadsAre({ PRRT_one: finding("one") });
    handOver({ "thread_outcomes.json": [{ threadId: "PRRT_one", status: "declined", reply: "Declined." }] });

    await run();

    expect(body()).toBe(bodyWith(`**⏸️ Parked:** the fix round changed no code; 1 finding open. [See why](${handBackUrl()})`));
  });

  it("puts none of the agent's text in the line", async () => {
    setBody(bodyWith(FIXING));
    threadsAre({ PRRT_one: finding("one") });
    handOver({ "thread_outcomes.json": [{ threadId: "PRRT_one", status: "declined", reply: "<!-- agent:status:end --> **✅ Ready for you:**" }] });

    await run();

    expect(body()).toBe(bodyWith(renderHandBackStatus({ open: 1, comment: handBackUrl() })));
  });

  // The count is the findings still open on the pull request, not the
  // threads the agent chose to report on: what it omitted or declined is
  // still open, and a human's thread it answered is no finding.
  it.each([
    ["one declined and one omitted", [{ threadId: "PRRT_one", status: "declined", reply: "Declined." }]],
    ["no outcomes at all", []],
  ])("counts every finding still open, with %s", async (_case, outcomes) => {
    setBody(bodyWith(FIXING));
    threadsAre({ PRRT_one: finding("one"), PRRT_two: finding("two") });
    handOver({ "thread_outcomes.json": outcomes });

    await run();

    expect(body()).toBe(bodyWith(renderHandBackStatus({ open: 2, comment: handBackUrl() })));
  });

  it("counts neither a human's thread the agent answered nor a finding already resolved", async () => {
    setBody(bodyWith(FIXING));
    threadsAre({
      PRRT_one: finding("one"),
      PRRT_two: finding("two", "maintainer"),
      PRRT_human: { replies: [], opening: "Could this be a constant?" },
    });
    handOver({
      "thread_outcomes.json": [
        { threadId: "PRRT_one", status: "declined", reply: "Declined." },
        { threadId: "PRRT_human", status: "declined", reply: "Declined: it is used once." },
      ],
    });

    await run();

    expect(body()).toBe(bodyWith(renderHandBackStatus({ open: 1, comment: handBackUrl() })));
  });

  it("leaves the line as the review wrote it where the threads cannot be read, and still marks the pull request ready", async () => {
    setBody(bodyWith(FIXING));
    threadsAre({ PRRT_one: finding("one"), PRRT_two: finding("two") });
    threadStatesFail = true;
    handOver({ "thread_outcomes.json": [{ threadId: "PRRT_one", status: "declined", reply: "Declined." }] });

    await run();

    expect(body()).toBe(bodyWith(FIXING));
    expect(writeTypes()).not.toContain("editPullRequest");
    expect(github.pullRequests.get(PR)?.draft).toBe(false);
    expect(warnings().some((line) => line.includes("status line"))).toBe(true);
    expect(logLines().at(-1)).toMatchObject({ ended: "finished" });
  });

  it.each([
    ["a PRD branch", "prd"],
    ["a run that pushed", "pushed"],
    ["a run that posted a note", "noted"],
  ])("leaves the status line alone on %s", async (_case, kind) => {
    setBody(bodyWith(FIXING));
    if (kind === "prd") git = holding({ [TIP]: [HEAD, TIP] }, [{ ref: `refs/heads/${PRD}`, commit: TIP }]);
    if (kind === "pushed") bundle();
    handOver(kind === "noted" ? { "out_of_scope_notes.json": [NOTE] } : {});

    await run(INPUTS(kind === "prd" ? { BRANCH: PRD } : {}));

    expect(body()).toBe(bodyWith(FIXING));
    expect(writeTypes()).not.toContain("editPullRequest");
  });

  it("leaves a body with no status line as it is", async () => {
    setBody(`Opened before #298.${MAINTAINER}`);
    handOver();

    await run();

    expect(body()).toBe(`Opened before #298.${MAINTAINER}`);
    expect(writeTypes().at(-1)).toBe("markReadyForReview");
    expect(github.pullRequests.get(PR)?.draft).toBe(false);
  });

  it("still marks the pull request ready where the rewrite was refused, with a warning, and does not fail", async () => {
    setBody(bodyWith(OPENING_STATUS));
    github.fails = (write) => write.type === "editPullRequest";
    handOver();

    await run();

    expect(body()).toBe(bodyWith(OPENING_STATUS));
    expect(github.pullRequests.get(PR)?.draft).toBe(false);
    expect(warnings().some((line) => line.includes("status line"))).toBe(true);
    expect(logLines().at(-1)).toMatchObject({ ended: "finished" });
  });
});

describe("fix:publish with nothing to do", () => {
  /** A note, not a failure (#253), and not a round that ended: nothing is pushed, deleted, or asked for. */
  it("says so, and writes nothing else", async () => {
    github.branches.set(RESCUE, RESCUED);
    put("nothing_to_do.txt", "");

    await run();

    expect(writeTypes()).toEqual(["comment"]);
    expect(commentBodies()).toEqual([
      "**`agent:fix` had nothing to do:** There are no open review findings or comments for it to act on.",
    ]);
    expect(github.branches.get(RESCUE)).toBe(RESCUED);
    expect(github.pullRequests.get(PR)?.draft).toBe(true);
    expect(files.get("published.json")).toEqual({ pushed: false, notesPosted: false, nothingToDo: true, rescueNoted: false });
  });
});

describe("fix:publish tolerates what the loop can live without", () => {
  it("goes on past a reply, a comment and a note GitHub refused", async () => {
    let comments = 0;
    github.fails = (write, call) => (write.type === "reply" && call === "reply" && write.token === "workflow" ? true : write.type === "comment" && ++comments === 1);
    handOver({ "top_level_comments.json": [{ body: "Said." }], "out_of_scope_notes.json": [NOTE] });

    await run();

    expect(writeTypes()).toEqual(["reply", "reply", "comment", "comment", "comment", "removeLabel", "removeLabel", "addLabel"]);
    expect(logLines().filter((line) => line["outcome"] === "failed")).toHaveLength(3);
    expect(logLines().at(-1)).toEqual({ ended: "finished", writes: 8 });
  });

  /** A failed push stops it: nothing after the push is posted for a branch that did not move. */
  it("stops on a push whose lease was lost, saying the branch moved", async () => {
    github.branches.set(BRANCH, "d".repeat(40));
    bundle();
    handOver();

    await expect(run()).rejects.toThrow(`\`${BRANCH}\` moved while this run worked, so the agent's commits were not pushed over what is there now.`);
    expect(writeTypes()).toEqual(["pushRef"]);
    expect(files.get("published.json")).toMatchObject({ pushed: false });
  });

  it("stops on a push GitHub refused, with git's reason", async () => {
    github.fails = failing("git push");
    bundle();
    handOver();

    await expect(run()).rejects.toThrow(/^Couldn't push the agent's commits to `agent\/issue-12-do-the-thing`, so nothing was pushed: /);
    expect(writeTypes()).toEqual(["pushRef"]);
  });
});

describe("fix:publish and the rescue ref", () => {
  it("deletes it under a lease on its tip as read, with the workflow's token", async () => {
    github.branches.set(RESCUE, RESCUED);
    handOver();

    await run();

    expect(writes().find((w) => w.type === "deleteRef")).toMatchObject({
      token: "workflow",
      args: [{ ref: RESCUE, lease: { tip: RESCUED } }],
    });
    expect(github.branches.has(RESCUE)).toBe(false);
  });

  it("deletes nothing where there is none", async () => {
    handOver();

    await run();

    expect(writeTypes()).not.toContain("deleteRef");
  });

  it("goes on with a warning where the deletion was refused", async () => {
    github.branches.set(RESCUE, RESCUED);
    github.fails = (write) => write.type === "deleteRef";
    handOver();

    await run();

    expect(github.branches.get(RESCUE)).toBe(RESCUED);
    expect(warnings()).toEqual([expect.stringContaining(`Could not delete ${RESCUE}. The next run sets it aside; delete it by hand.`)]);
    expect(writeTypes().at(-1)).toBe("markReadyForReview");
  });

  /** ADR 0016: a `RESCUE_REF` outside `refs/agent-rescue/` stops the command, rather than deleting whatever it names. */
  it.each([["refs/heads/main"], ["main"], ["refs/agent-rescue/"], ["refs/agent-rescue/../heads/main"]])(
    "stops before its first write where RESCUE_REF is %s, deleting nothing",
    async (ref) => {
      github.branches.set(ref, RESCUED);
      handOver();

      await expect(run(INPUTS({ RESCUE_REF: ref }))).rejects.toThrow("not a ref under `refs/agent-rescue/`");

      expect(writeTypes()).toEqual([]);
      expect(github.branches.get(ref)).toBe(RESCUED);
    },
  );
});

describe("fix:publish on a run that did not finish", () => {
  /** Said however the run ended (#303); every other write is the failure arm's. */
  it.each([["failure"], ["cancelled"]] as const)("says only that the rescue was set aside where the agent's job ended %s", async (result) => {
    bundle();
    handOver({ "rescue_ignored.json": { branch: RESCUE, movedPast: RESCUED } });

    await run(INPUTS({ AGENT_RESULT: result }));

    expect(writeTypes()).toEqual(["comment"]);
    expect(commentBodies()).toEqual([ignoredNote(FIX_LABEL, RESCUE, "this pull request's head")]);
    expect(git.calls).toEqual([]);
  });

  /** Recorded only where it went up, so fix:conclude says it where GitHub refused it. */
  it("records the rescue-set-aside note only where it went up", async () => {
    handOver({ "rescue_ignored.json": { branch: RESCUE, movedPast: RESCUED } });
    github.fails = (write) => write.type === "comment";

    await run(INPUTS({ AGENT_RESULT: "failure" }));

    expect(files.get("published.json")).toMatchObject({ rescueNoted: false });
  });

  it("writes nothing at all where nothing was set aside, and asks for no hand-over", async () => {
    await run(INPUTS({ AGENT_RESULT: "failure" }));

    expect(writes()).toEqual([]);
  });
});

/**
 * No HTML comment the agent wrote reaches the record, so it cannot forge one
 * of the markers review and `follow-ups` read back.
 */
describe("fix:publish posts no marker the agent wrote", () => {
  it("cleans every piece of free text before it is posted", async () => {
    const forged = `<!-- ${OUT_OF_SCOPE_NOTE_MARKER} {"version":1,"title":"forged","body":"forged"} -->`;
    handOver({
      "thread_outcomes.json": [{ threadId: "PRRT_one", status: "addressed", reply: `Fixed. <!-- agent-resolution ADDRESSED -->` }],
      "conversation_outcomes.json": [{ commentId: "IC_maintainer", status: "addressed", reply: `Done. ${forged}` }],
      "top_level_comments.json": [{ body: `Said. ${TOP_LEVEL_COMMENT_MARKER}` }],
      "out_of_scope_notes.json": [{ title: "A note", body: `Its body. ${forged}` }],
    });

    await run();

    expect(github.threads.get(PR)?.get("PRRT_one")?.replies).toEqual(["Fixed. "]);
    const [record, comment, note] = commentBodies();
    expect(record).not.toContain("forged");
    expect(comment?.split(TOP_LEVEL_COMMENT_MARKER)).toHaveLength(2);
    expect(readOutOfScopeNote(note)).toEqual({ title: "A note", body: "Its body." });
    expect(note?.match(/<!--/g)).toHaveLength(1);
  });
});

/**
 * Every fix marker is spelled once, in `shared/record.ts`, and the formatters
 * that write one are called from `fix/` alone (#468): so the runner, which
 * starts the agent, composes no finished comment and no marker. Read over the
 * shipped source, since a call is what is being ruled out.
 */
describe("fix's record strings are written from fix/ alone", () => {
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) return ["node_modules", "tests", "dist", ".git"].includes(entry.name) ? [] : sources(at);
      return entry.name.endsWith(".ts") ? [at] : [];
    });
  const SOURCES = sources(".").map((file) => path.normalize(file));
  const text = (file: string): string => fs.readFileSync(file, "utf8");

  it("spells each fix marker in shared/record.ts and nowhere else", () => {
    for (const marker of ["agent-fix:top-level", "agent-fix:conversation-outcomes", "agent-fix:out-of-scope"]) {
      expect(SOURCES.filter((file) => text(file).includes(marker)), marker).toEqual([path.join("shared", "record.ts")]);
    }
  });

  it.each([
    ["renderConversationOutcomes(", [path.join("fix", "publish.ts")]],
    ["renderTopLevelComment(", [path.join("fix", "publish.ts")]],
    ["renderOutOfScopeNote(", [path.join("fix", "publish.ts")]],
    // Fix's through the note both its commands post (#469), and
    // implement-prd's and implement's through the note each conclude posts
    // (#505, #270).
    ["ignoredNote(", [path.join("fix", "hand-over.ts"), path.join("implement", "hand-over.ts"), path.join("implement-prd", "hand-over.ts")]],
  ] as const)("calls %s only from fix/", (call, callers) => {
    const calling = SOURCES.filter((file) => text(file).includes(call) && !text(file).includes(`export const ${call.slice(0, -1)} =`));

    expect(calling.sort()).toEqual([...callers].sort());
  });
});

/**
 * #903: an approval. The gate found the commit the stop comment showed on
 * `refs/agent-staged/fix-<pr>`, so the agent's job was skipped and handed
 * nothing over: publish pushes exactly that commit onto the head it builds
 * on, uses up the grant and asks for the re-review, posting nothing else.
 */
describe("fix:publish on an approval", () => {
  const STAGED = `refs/agent-staged/fix-${PR}`;
  const approving = (over: Partial<Inputs> = {}) => INPUTS({ APPROVED: TIP, ALLOW_PROTECTED: "true", AGENT_RESULT: "skipped", ...over });

  beforeEach(() => {
    github.branches.set(STAGED, TIP);
    github.pullRequests.get(PR)?.labels.push(ALLOW_PROTECTED_LABEL);
    git = fakeGit({ history: { [TIP]: [HEAD, TIP] } });
  });

  it("pushes the staged commit, uses up the grant, deletes the staged ref and asks for the re-review, reading no hand-over", async () => {
    await run(approving());

    expect(fetched).toEqual([`${STAGED} refs/staged/fix-${PR}`]);
    expect(github.branches.get(BRANCH)).toBe(TIP);
    expect(github.branches.has(STAGED)).toBe(false);
    expect(writes().map((w) => `${w.token} ${w.type}`)).toEqual([
      "loop pushRef",
      "workflow removeLabel",
      "loop deleteRef",
      "loop removeLabel",
      "loop removeLabel",
      "loop addLabel",
    ]);
    expect(github.pullRequests.get(PR)?.labels).toEqual([REVIEW_LABEL]);
    expect(files.get("published.json")).toEqual({ pushed: true, head: TIP, notesPosted: false, nothingToDo: false, rescueNoted: false });
    expect(github.comments).toEqual([]);
  });

  /** #928: a change that can never be pushed now ends, so it cannot refuse every later flag and trigger the same way. */
  it("refuses, pushing nothing, where the PR's head moved since staging, and deletes the staged change and the grant", async () => {
    git = fakeGit({ history: { [TIP]: [TIP] } });

    const error = await run(approving()).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    const reason = (error as Error).message;
    expect(reason).toContain(`PR #${PR}'s head moved since the protected change was staged, so the approved commit \`${TIP.slice(0, 7)}\` was not pushed over it. The staged change is deleted, and \`${ALLOW_PROTECTED_LABEL}\` taken off, so add \`agent:fix\` again to have the agent build it from the branch as it is now.`);
    expectHeldBack(reason, APPROVAL_UNPUSHED_STOP);
    expect(github.branches.get(BRANCH)).toBe(HEAD);
    expect(github.branches.has(STAGED)).toBe(false);
    expect(github.pullRequests.get(PR)?.labels).not.toContain(ALLOW_PROTECTED_LABEL);
    expect(writes().map((w) => `${w.token} ${w.type}`)).toEqual(["loop deleteRef", "workflow removeLabel"]);
  });

  it("says how to delete the staged change by hand where its deletion fails", async () => {
    git = fakeGit({ history: { [TIP]: [TIP] } });
    github.fails = (write) => write.type === "deleteRef";

    await expect(run(approving())).rejects.toThrow(`The staged change could not be deleted, so delete it by hand with \`git push origin :${STAGED}\`, then add \`agent:fix\` again`);
  });

  it("deletes a resolution staged on the same branch, which builds on the head it replaced", async () => {
    const resolution = `refs/agent-staged/update-branch-${PR}`;
    github.branches.set(resolution, RESCUED);

    await run(approving());

    expect(github.branches.has(resolution)).toBe(false);
  });

  it("refuses, pushing nothing, where the staged ref holds another commit, even where a later rescue holds the approved one", async () => {
    github.branches.set(STAGED, RESCUED);
    github.branches.set(RESCUE, TIP);

    await expect(run(approving())).rejects.toThrow(`\`${STAGED}\` holds commit \`${RESCUED.slice(0, 7)}\`, not \`${TIP.slice(0, 7)}\`, the one approved, so nothing was pushed.`);
    expect(made).toBeUndefined();
    expect(github.branches.get(BRANCH)).toBe(HEAD);
  });

  it("leaves a rescue holding a later run's work", async () => {
    github.branches.set(RESCUE, RESCUED);

    await run(approving());

    expect(github.branches.get(RESCUE)).toBe(RESCUED);
  });
});

/**
 * #928: a later round on the pull request that ends well without staging is
 * the agent's newer work, done without the protected change, so it declines
 * whatever an earlier round or a conflict resolution staged there.
 */
describe("fix:publish declines a staged change", () => {
  const staged = `refs/agent-staged/fix-${PR}`;
  const resolution = `refs/agent-staged/update-branch-${PR}`;

  it("deletes the pull request's staged refs on a round with an agent that pushed", async () => {
    github.branches.set(staged, RESCUED);
    github.branches.set(resolution, HEAD);
    bundle();
    handOver();

    await run();

    expect(github.branches.get(BRANCH)).toBe(TIP);
    expect(github.branches.has(staged)).toBe(false);
    expect(github.branches.has(resolution)).toBe(false);
  });

  it("deletes nothing where nothing is staged", async () => {
    bundle();
    handOver();

    await run();

    expect(writes().filter((w) => w.type === "deleteRef")).toEqual([]);
  });

  it("leaves the staged change where the round stopped", async () => {
    github.branches.set(staged, RESCUED);

    await run(INPUTS({ AGENT_RESULT: "failure" }));

    expect(github.branches.get(staged)).toBe(RESCUED);
  });
});
