import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { conclude, MINT_FAILED } from "../../review/conclude.js";
import type { CommandIo, Token } from "../../shared/command-io.js";
import type { COMMANDS } from "../../shared/contract.js";
import { FIX_LABEL, FIX_ROUND_STATUS, MERGE_LABEL, UPDATE_BRANCH_LABEL, VERDICT_CONTEXT } from "../../shared/record.js";
import { fakeGitHub, fakeReader, fakeWriters, type FakeGitHub } from "../engine/fakes.js";

/**
 * `review:conclude` (#419), called the way the CLI calls it: its declared
 * inputs, a directory holding what `review:publish` wrote, a fake GitHub
 * reader, and the engine's writers over a fake GitHub, sharing one log. What
 * is asserted is what it did to the record: the writes it attempted, in what
 * order and with which token, the log, and `ended.json`.
 *
 * The scenarios are the retired step tests' (`tests/failure-step.test.ts`'s
 * review cases, `tests/trigger-label-step.test.ts`'s, the ready mark in
 * `tests/loop-token-step.test.ts`, and the posting job's hand-off assertions
 * in `tests/workflows.test.ts`), carried over by behaviour, and prototype
 * #399's: success, a fix round, a refused review, the head moved, a failed
 * hand-off and a failed mint.
 */

const PR = 7;
const SHA = "c".repeat(40);
const PUSHED = "e".repeat(40);
const RUN_URL = "https://github.com/o/r/actions/runs/42";
const REVIEW_URL = "https://github.com/o/r/pull/7#pullrequestreview-1";
const LOOP = "github-actions[bot]";

let dir: string;
let github: FakeGitHub;
let files: Map<string, unknown>;
let made: ReturnType<typeof fakeWriters<Token>> | undefined;
let logged: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "conclude-"));
  github = fakeGitHub([{ number: PR, nodeId: "PR_node7", headSha: SHA, draft: true, labels: ["agent:review", "agent:blocked"] }]);
  files = new Map();
  made = undefined;
  logged = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logged.push(String(line));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** What publish wrote, as it writes it: `published.json` the moment the review is posted. */
const publishedReview = (url = REVIEW_URL, header?: unknown): void =>
  fs.writeFileSync(path.join(dir, "published.json"), JSON.stringify({ reviewUrl: url, ...(header === undefined ? {} : { header }) }));
const publishFailed = (reason: string): void => fs.writeFileSync(path.join(dir, "failure_reason.txt"), reason);

/** The statuses publish posted on the reviewed commit, as the loop's account, newest first. */
const verdictPosted = (over: { fixRound?: boolean; url?: string; sha?: string; creator?: string } = {}): void => {
  const url = over.url ?? REVIEW_URL;
  const creator = over.creator ?? LOOP;
  github.statuses.set(over.sha ?? SHA, [
    ...(over.fixRound === false ? [] : [{ context: FIX_ROUND_STATUS.context, state: "success", targetUrl: url, description: "", creator }]),
    { context: VERDICT_CONTEXT, state: "failure", targetUrl: url, description: "", creator },
  ]);
};

type Inputs = Parameters<typeof conclude>[0];

/** A review that finished and posted, on an ordinary pull request, approving. */
const INPUTS = (over: Partial<Inputs> = {}): Inputs => ({
  OUTPUT_DIR: path.join(dir, "out"),
  GH_REPO: "o/r",
  GH_TOKEN: "workflow-token",
  AGENT_LOOP_LOGINS: "",
  ORCHESTRATOR: "actions",
  LOOP_TOKEN: "loop-token",
  LOOP_TOKEN_SOURCE: "app",
  PR_NUMBER: String(PR),
  BRANCH: "agent/issue-12-do-the-thing",
  REVIEW_RESULT: "success",
  PROCEED: "true",
  REFUSAL: "",
  BLOCKED: "",
  REVIEWED_SHA: SHA,
  VERDICT: "approval recommended",
  FIX_ROUND: "false",
  ROUND: "",
  FAILURE_REASON: "",
  REFUSAL_REASON: "",
  TIMED_OUT: "false",
  TIMEOUT_MINUTES: "20",
  MINT_OUTCOME: "success",
  DOWNLOAD_OUTCOME: "success",
  PUBLISH_OUTCOME: "success",
  STOP: "",
  FIX_ROUND_BUDGET: "3",
  FIX_ROUNDS_SPENT: "0",
  PUBLISH_DIR: dir,
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "o/r",
  GITHUB_RUN_ID: "42",
  ...over,
});

/** A changes-recommended review that asked for a fix round, as publish leaves it. */
const FIX_ROUND = { VERDICT: "changes recommended", FIX_ROUND: "true" } as const satisfies Partial<Inputs>;

/** The review job's outcome where it did not finish, as the posting job reads it. */
const reviewEnded = (result: "failure" | "cancelled", over: Partial<Inputs> = {}): Partial<Inputs> => ({
  REVIEW_RESULT: result,
  VERDICT: "",
  FIX_ROUND: "",
  MINT_OUTCOME: "skipped",
  DOWNLOAD_OUTCOME: "skipped",
  PUBLISH_OUTCOME: "skipped",
  ...over,
});

/** The CLI's half: the io, the call, and the log's last line however it ended. */
const run = async (inputs: Inputs = INPUTS()): Promise<void> => {
  const io: CommandIo<(typeof COMMANDS)["review:conclude"]["outputs"]> = {
    writers: (limits) => {
      made = fakeWriters(github, ["loop", "workflow"] as const, limits);
      return made.writers;
    },
    github: fakeReader(github).reader,
    outputs: {
      writeJson: (name, value) => files.set(name, value),
      writeText: (name, value) => files.set(name, value),
      writeBytes: () => {},
      appendLine: () => {},
    },
  };
  try {
    await conclude(inputs, io);
    made?.log.end();
  } catch (error) {
    made?.log.end(error);
    throw error;
  }
};

/** Every write attempted, as `<token> <type> <first argument after the target>`. */
const writes = (): string[] =>
  (made?.writes ?? []).map((w) => {
    const [first, second] = w.args;
    if (w.type === "setCommitStatus") {
      const status = first as { context: string; state: string };
      return `${w.token} setCommitStatus ${status.context}=${status.state}`;
    }
    return `${w.token} ${w.type}${typeof second === "string" && w.type !== "comment" ? ` ${second}` : ""}`;
  });
const comments = () => github.comments.map((c) => c.body);
const labels = () => github.pullRequests.get(PR)?.labels ?? [];
const ended = () => files.get("ended.json");
const logLines = () => (made?.lines ?? []).map((line) => JSON.parse(line) as Record<string, unknown>);

describe("review:conclude ends a refused review", () => {
  /**
   * The pre-flight's refusal, which the review job could decide and not say
   * (#257). The comment, then this run's label off, then `agent:blocked`
   * where a maintainer has to act (#236).
   */
  it("says why it didn't run, takes its label off, then blocks", async () => {
    await run(INPUTS({ PROCEED: "false", REFUSAL: "PR #7 is a draft.", BLOCKED: "true", REVIEWED_SHA: "" }));

    expect(writes()).toEqual(["workflow comment", "workflow removeLabel agent:review", "workflow addLabel agent:blocked"]);
    expect(comments()).toEqual(["**`agent:review` didn't run:** PR #7 is a draft."]);
    expect(labels()).toEqual(["agent:blocked"]);
    expect(ended()).toEqual({ moved: false });
  });

  /** A closed pull request gets the note alone (#253): there is nothing left for anyone to act on. */
  it("adds no block where the refusal needs no maintainer", async () => {
    await run(INPUTS({ PROCEED: "false", REFUSAL: "PR #7 is closed.", BLOCKED: "false" }));

    expect(writes()).toEqual(["workflow comment", "workflow removeLabel agent:review"]);
  });

  /** A failed comment would otherwise leave the label on with nothing behind it. */
  it("still takes its label off where the comment fails", async () => {
    github.fails = (write) => write.type === "comment";

    await run(INPUTS({ PROCEED: "false", REFUSAL: "PR #7 is a draft.", BLOCKED: "true" }));

    expect(labels()).toEqual(["agent:blocked"]);
    expect(logged).toContain("::warning::Could not post the refusal comment on PR #7.");
  });

  /** A review cancelled before its gate decided: there is nothing to say, and the label still comes off. */
  it("takes only its label off where the review was cancelled before deciding", async () => {
    await run(INPUTS({ ...reviewEnded("cancelled"), PROCEED: "", REVIEWED_SHA: "" }));

    expect(writes()).toEqual(["workflow removeLabel agent:review"]);
    expect(github.statuses.size).toBe(0);
  });

  /**
   * A gate that failed before it decided (#420), as one whose package would
   * not install, is a run that stopped, and says so: a label that vanished
   * with nothing said is the silent failure the convention exists against.
   * No verdict, since no commit was settled.
   */
  it("says a review that failed before deciding stopped, with no verdict, and blocks", async () => {
    await run(INPUTS({ ...reviewEnded("failure", { FAILURE_REASON: "PR_NUMBER is \"x\", which is not a pull request number." }), PROCEED: "", REVIEWED_SHA: "" }));

    expect(writes()).toEqual(["workflow comment", "workflow removeLabel agent:review", "workflow addLabel agent:blocked"]);
    expect(github.comments[0]?.body).toContain('**`agent:review` stopped:** PR_NUMBER is "x", which is not a pull request number.');
    expect(github.statuses.size).toBe(0);
    expect(logged).toContain("::warning::The review job named no reviewed commit, so no error verdict was posted.");
  });

  it("says one that failed before deciding without a reason stopped without giving one", async () => {
    await run(INPUTS({ ...reviewEnded("failure"), PROCEED: "", REVIEWED_SHA: "" }));

    expect(github.comments[0]?.body).toContain("It stopped without giving a reason.");
  });
});

describe("review:conclude ends a review that did not finish", () => {
  /** One pattern for every run that stopped (#253): the reason as a sentence, the run, and what to do. */
  const PATTERN =
    /^\*\*`agent:review` stopped:\*\* [A-Z][^\n]*[.!?]\n\n\[Workflow run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/42\) · To try again, add `agent:review`\.\n$/;

  // The service has no run page, so no run id, and an empty link links nowhere.
  it("links no run where it has none, as on the service", async () => {
    await run(INPUTS(reviewEnded("failure", { FAILURE_REASON: "The agent stopped.", GITHUB_RUN_ID: "" })));

    expect(comments()).toEqual(["**`agent:review` stopped:** The agent stopped.\n\nTo try again, add `agent:review`.\n"]);
  });

  /**
   * The error verdict, then the comment, then the label off, then the block
   * (#220, #236, #257): a status is per commit and per context, so a review
   * that died half way reads like an approval until something replaces it.
   */
  it("posts the error verdict, then comments, then takes its label off, then blocks", async () => {
    await run(INPUTS(reviewEnded("failure", { FAILURE_REASON: "The agent stopped." })));

    expect(writes()).toEqual([
      `workflow setCommitStatus ${VERDICT_CONTEXT}=error`,
      "workflow comment",
      "workflow removeLabel agent:review",
      "workflow addLabel agent:blocked",
    ]);
    expect(github.statuses.get(SHA)).toEqual([{ context: VERDICT_CONTEXT, state: "error", targetUrl: RUN_URL, description: expect.any(String), creator: "workflow" }]);
    const description = (made?.writes[0]?.args[0] as { description: string }).description;
    expect(description).toBe("The review run did not finish, so there's no verdict. Check the run, then re-add agent:review.");
    // GitHub refuses a status description holding a 4-byte character (#121).
    expect([...description].filter((ch) => (ch.codePointAt(0) ?? 0) > 0xffff)).toEqual([]);
    expect(comments()).toEqual([
      `**\`agent:review\` stopped:** The agent stopped.\n\n[Workflow run](${RUN_URL}) · To try again, add \`agent:review\`.\n`,
    ]);
    expect(labels()).toEqual(["agent:blocked"]);
    expect(ended()).toEqual({ moved: false });
  });

  it("says a review that reached its limit timed out, naming the limit", async () => {
    await run(INPUTS(reviewEnded("cancelled", { TIMED_OUT: "true", TIMEOUT_MINUTES: "35" })));

    expect(comments()[0]).toMatch(PATTERN);
    expect(comments()[0]).toContain(
      "It timed out after 35 minutes. The repository variable `AGENT_REVIEW_TIMEOUT_MINUTES` raises the review's own time, which its CI wait is added to.",
    );
    expect(labels()).toContain("agent:blocked");
  });

  it("says a review stopped by hand was cancelled, not timed out, and reads no reason", async () => {
    await run(INPUTS(reviewEnded("cancelled", { FAILURE_REASON: "Something the runner wrote." })));

    expect(comments()[0]).toContain("It was cancelled before it finished, by hand or by GitHub.");
    expect(comments()[0]).not.toContain("timed out");
    expect(comments()[0]).not.toContain("Something the runner wrote.");
  });

  it("makes the reason a sentence, and says when there was none", async () => {
    await run(INPUTS(reviewEnded("failure", { FAILURE_REASON: "the push was rejected" })));
    expect(comments()[0]).toContain("stopped:** The push was rejected.\n");
    expect(comments()[0]).toMatch(PATTERN);

    github.comments.length = 0;
    await run(INPUTS(reviewEnded("failure")));
    expect(comments()[0]).toContain("It stopped without giving a reason. The workflow run's log has the details.");
    expect(comments()[0]).toMatch(PATTERN);
  });

  /**
   * The other pattern (#253): a variable the review refused before it
   * reviewed anything did not run, rather than stopped, and is still blocked.
   */
  it("says a review that refused a variable didn't run, and still blocks", async () => {
    const refusal =
      "The repository variable `AGENT_MAX_FIX_ROUNDS` is `abc`. It must be a whole number (0 or more), or delete it to use the default of 3. Then add `agent:review` again.";
    await run(INPUTS(reviewEnded("failure", { REFUSAL_REASON: refusal, FAILURE_REASON: "Also this." })));

    expect(comments()).toEqual([`**\`agent:review\` didn't run:** ${refusal}\n`]);
    expect(labels()).toContain("agent:blocked");
  });

  it("finishes, and still takes its label off and blocks, where the verdict and the comment fail", async () => {
    github.fails = (write) => write.type === "setCommitStatus" || write.type === "comment";

    await run(INPUTS(reviewEnded("failure")));

    expect(labels()).toEqual(["agent:blocked"]);
    expect(logged.some((line) => line.startsWith(`::warning::Could not post the failed \`${VERDICT_CONTEXT}\` verdict for ${SHA}.`))).toBe(true);
    expect(logged).toContain("::warning::Could not post the failure comment on PR #7.");
    expect(logLines().at(-1)).toMatchObject({ ended: "finished" });
  });
});

describe("review:conclude ends a review whose posting did not finish", () => {
  /**
   * A failed mint skips publish, so nothing is posted, and nothing is written
   * with the loop's token, which there is none of (prototype #399's 08).
   */
  it("reports a mint that failed, with the workflow token alone", async () => {
    await run(INPUTS({ LOOP_TOKEN: "", LOOP_TOKEN_SOURCE: "", MINT_OUTCOME: "failure", DOWNLOAD_OUTCOME: "success", PUBLISH_OUTCOME: "skipped" }));

    expect(writes()).toEqual([
      `workflow setCommitStatus ${VERDICT_CONTEXT}=error`,
      "workflow comment",
      "workflow removeLabel agent:review",
      "workflow addLabel agent:blocked",
    ]);
    expect(comments()[0]).toContain(`stopped:** ${MINT_FAILED}\n`);
    expect(ended()).toEqual({ moved: false });
  });

  /** The mint's reason is the resolver's, which writes it where only its own job can read it. */
  it("says the mint's reason in the resolver's words", () => {
    const action = parse(fs.readFileSync(path.join(".github", "actions", "loop-token", "action.yml"), "utf8")) as {
      runs: { steps: { name?: string; run?: string }[] };
    };
    const say = action.runs.steps.find((step) => step.name === "Say why the App's token was not minted");

    expect(say?.run).toContain(`printf '%s\\n' "${MINT_FAILED.replace(/`/g, "\\`")}"`);
  });

  /** Prototype #399's 03: a review GitHub refused, and the reason publish wrote. */
  it("reports publish's reason where it stopped", async () => {
    publishFailed("GitHub refused the review, so it was not posted.\n");

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(writes()[0]).toBe(`workflow setCommitStatus ${VERDICT_CONTEXT}=error`);
    expect(comments()).toEqual([
      `**\`agent:review\` stopped:** GitHub refused the review, so it was not posted.\n\n[Workflow run](${RUN_URL}) · To try again, add \`agent:review\`.\n`,
    ]);
    expect(labels()).toEqual(["agent:blocked"]);
    expect(ended()).toEqual({ moved: false });
  });

  it("says publish gave no reason where it wrote none", async () => {
    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(comments()[0]).toContain("It stopped without giving a reason.");
  });

  /** Cancelled is not failed (#220): what wrote a reason was stopped, not failing. */
  it.each([
    { MINT_OUTCOME: "cancelled" },
    { DOWNLOAD_OUTCOME: "cancelled" },
    { DOWNLOAD_OUTCOME: "skipped", PUBLISH_OUTCOME: "skipped" },
    { PUBLISH_OUTCOME: "cancelled" },
  ] as const)("says a posting cancelled at %o was cancelled", async (outcomes) => {
    publishFailed("Half a reason.");

    await run(INPUTS(outcomes));

    expect(comments()[0]).toContain("It was cancelled before it finished, by hand or by GitHub.");
    expect(comments()[0]).not.toContain("Half a reason.");
  });

  it("says the hand-over could not be fetched where the download failed", async () => {
    await run(INPUTS({ DOWNLOAD_OUTCOME: "failure", PUBLISH_OUTCOME: "skipped" }));

    expect(comments()[0]).toContain("what it wrote for posting could not be fetched");
  });

  it("refuses a published.json it cannot read, before its first write", async () => {
    fs.writeFileSync(path.join(dir, "published.json"), JSON.stringify({ reviewUrl: "javascript:alert(1)" }));

    await expect(run()).rejects.toThrow(/^review:publish's published\.json `reviewUrl` is "javascript:alert\(1\)", where a link was expected\.$/);
    expect(writes()).toEqual([]);
  });

  it("refuses a publish that finished and handed over no URL, before its first write", async () => {
    await expect(run()).rejects.toThrow(/handed over no `published\.json`/);
    expect(writes()).toEqual([]);
  });
});

describe("review:conclude ends a posted review", () => {
  beforeEach(() => publishedReview());

  /**
   * In the loop's one order: the block an earlier run left off, the ready
   * mark, then this run's own label, last but for the hand-off, so `fix` and
   * `update-branch`, which wait on it, start only after the review posted.
   */
  it("clears the block, marks the pull request ready, then takes its label off", async () => {
    await run();

    expect(writes()).toEqual(["workflow removeLabel agent:blocked", "loop markReadyForReview", "workflow removeLabel agent:review"]);
    expect(labels()).toEqual([]);
    expect(github.pullRequests.get(PR)?.draft).toBe(false);
    expect(github.statuses.size).toBe(0);
    expect(github.comments).toEqual([]);
    expect(ended()).toEqual({ moved: false, reviewUrl: REVIEW_URL });
  });

  /** The loop's token: the workflow token cannot mark a draft ready, and a warning keeps it visible. */
  it.each(["app", "pat", "workflow"])("marks it ready with the loop's token (source %s), and warns where that fails", async (source) => {
    github.fails = (write) => write.type === "markReadyForReview";

    await run(INPUTS({ LOOP_TOKEN_SOURCE: source }));

    expect(writes()).toContain("loop markReadyForReview");
    expect(logged.some((line) => line.startsWith("::warning::Could not mark PR #7 ready for review."))).toBe(true);
    expect(labels()).toEqual([]);
  });

  /**
   * #904: on the service the App is always set, so the warning names the
   * token conclude held and the permission the ready mark needs, not a
   * missing App or AGENT_PAT.
   */
  it("warns, on the service, that a refused ready mark needs Contents: write, naming the token kinds", async () => {
    github.fails = (write) => write.type === "markReadyForReview";

    await run(INPUTS({ ORCHESTRATOR: "service" }));

    const warning = logged.find((line) => line.startsWith("::warning::Could not mark PR #7 ready for review."));
    expect(warning).toContain("Contents: write");
    expect(warning).toContain("`write`");
    expect(warning).toContain("`resolve`");
    expect(warning).toContain("Mark it ready by hand.");
    expect(warning).not.toContain("GITHUB_TOKEN");
    expect(warning).not.toContain("AGENT_PAT");
    expect(warning).not.toContain("App");
    expect(labels()).toEqual([]);
  });

  it("warns, on Actions, that the workflow token cannot mark it ready", async () => {
    github.fails = (write) => write.type === "markReadyForReview";

    await run(INPUTS({ LOOP_TOKEN_SOURCE: "workflow" }));

    const warning = logged.find((line) => line.startsWith("::warning::Could not mark PR #7 ready for review."));
    expect(warning).toContain("GITHUB_TOKEN cannot do it");
    expect(warning).toContain("AGENT_PAT");
  });

  it.each([
    ["a fix round is about to start", { ...FIX_ROUND }, false],
    ["a PRD PR's slice round approves", { BRANCH: "agent/prd-14-a-prd", ROUND: "slice" }, false],
    ["a PRD PR's final review recommends changes", { BRANCH: "agent/prd-14-a-prd", ROUND: "final", VERDICT: "changes recommended" }, false],
    ["a PRD PR's final review approves", { BRANCH: "agent/prd-14-a-prd", ROUND: "final" }, true],
    ["a review needs a closer look", { VERDICT: "needs a closer look" }, true],
    ["a review recommends changes with no round", { VERDICT: "changes recommended", FIX_ROUND: "false" }, true],
    // A review whose open findings were all below the fix threshold (#616) is
    // an approval: it hands over the verdict and nothing finer, so conclude
    // marks it ready on a regular PR, and on a PRD PR on the final review alone.
    ["a regular PR's review recorded only minor findings, and approves", { VERDICT: "approval recommended", FIX_ROUND: "false" }, true],
    ["a PRD PR's slice round recorded only minor findings, and approves", { BRANCH: "agent/prd-14-a-prd", ROUND: "slice", VERDICT: "approval recommended" }, false],
    ["a PRD PR's final review recorded only minor findings, and approves", { BRANCH: "agent/prd-14-a-prd", ROUND: "final", VERDICT: "approval recommended" }, true],
  ] as const)("marks it ready or not where %s", async (_case, over, ready) => {
    verdictPosted();

    await run(INPUTS(over));

    expect(writes().includes("loop markReadyForReview")).toBe(ready);
  });
});

/**
 * **The review's approval hands off to merge** (#589): the review waits for
 * CI, so its approval is usually the last thing an armed pull request waits
 * on. It re-adds `agent:merge` with the loop's token, after its own label is
 * off, and the gate's own rules decide.
 */
describe("review:conclude hands an approval of an armed pull request to the merge gate", () => {
  const HAND_BACK = [`loop removeLabel ${MERGE_LABEL}`, `loop addLabel ${MERGE_LABEL}`];
  const armed = (...more: string[]): void => {
    github.pullRequests.get(PR)!.labels.push(MERGE_LABEL, ...more);
  };

  beforeEach(() => publishedReview());

  it("re-adds agent:merge with the loop's token, removing it first, after agent:review is off", async () => {
    armed();

    await run();

    expect(writes()).toEqual(["workflow removeLabel agent:blocked", "loop markReadyForReview", "workflow removeLabel agent:review", ...HAND_BACK]);
    expect(labels()).toEqual([MERGE_LABEL]);
  });

  it.each([
    ["a review that recommends changes with no round", { VERDICT: "changes recommended", FIX_ROUND: "false" }],
    ["one that needs a closer look", { VERDICT: "needs a closer look" }],
    ["a PRD PR's slice round, approving", { BRANCH: "agent/prd-14-a-prd", ROUND: "slice" }],
  ] as const)("re-adds nothing after %s", async (_, over) => {
    armed();

    await run(INPUTS(over));

    expect(writes().filter((w) => w.includes(MERGE_LABEL))).toEqual([]);
  });

  it("re-adds nothing where it starts a fix round", async () => {
    armed();
    verdictPosted();

    await run(INPUTS(FIX_ROUND));

    expect(writes()).toContain("loop addLabel agent:fix");
    expect(writes().filter((w) => w.includes(MERGE_LABEL))).toEqual([]);
  });

  it("hands off a PRD PR's final approval", async () => {
    armed();

    await run(INPUTS({ BRANCH: "agent/prd-14-a-prd", ROUND: "final" }));

    expect(writes().slice(-2)).toEqual(HAND_BACK);
  });

  it("re-adds nothing on a pull request without agent:merge", async () => {
    await run();

    expect(writes().filter((w) => w.includes(MERGE_LABEL))).toEqual([]);
  });

  it.each([FIX_LABEL, UPDATE_BRANCH_LABEL])("re-adds nothing while %s is on", async (other) => {
    armed(other);

    await run();

    expect(writes().filter((w) => w.includes(MERGE_LABEL))).toEqual([]);
  });

  it("re-adds nothing where the head moved, and asks for the review again instead", async () => {
    armed();
    github.pullRequests.get(PR)!.headSha = PUSHED;

    await run();

    expect(writes()).toContain("loop addLabel agent:review");
    expect(writes().filter((w) => w.includes(MERGE_LABEL))).toEqual([]);
  });

  it("re-adds nothing with the workflow token alone, which would start nothing, and says so", async () => {
    armed();

    await run(INPUTS({ LOOP_TOKEN_SOURCE: "workflow" }));

    expect(writes().filter((w) => w.includes(MERGE_LABEL))).toEqual([]);
    expect(logged.some((line) => line.startsWith("::warning::") && line.includes(`carries ${MERGE_LABEL}`))).toBe(true);
  });
});

describe("review:conclude asks for the review again where the head moved", () => {
  beforeEach(() => {
    publishedReview();
    Object.assign(github.pullRequests.get(PR) ?? {}, { headSha: PUSHED });
  });

  /**
   * The acceptance case: a push while the run worked moved the head, and a
   * label added then fired nothing, since it was on. So it asks again,
   * removed and then added, the add with the loop's token so it starts a run.
   */
  it.each(["app", "pat"])("re-adds agent:review with the loop's token (source %s)", async (source) => {
    await run(INPUTS({ LOOP_TOKEN_SOURCE: source }));

    expect(writes().slice(-2)).toEqual(["workflow removeLabel agent:review", "loop addLabel agent:review"]);
    expect(labels()).toEqual(["agent:review"]);
    expect(ended()).toEqual({ moved: true, reviewUrl: REVIEW_URL });
  });

  /**
   * Another trigger label is a run queued in the group, which a request now
   * would cancel while pending, leaving its label on with no run behind it.
   * Read after this run took its own label off, so an `agent:review` there is
   * one a human or another run added meanwhile.
   */
  it.each(["agent:fix", "agent:update-branch", "agent:review"])("asks for nothing, and leaves a queued run alone, where %s is on", async (other) => {
    const { reader } = fakeReader(github);
    const io: CommandIo<(typeof COMMANDS)["review:conclude"]["outputs"]> = {
      writers: (limits) => {
        made = fakeWriters(github, ["loop", "workflow"] as const, limits);
        return made.writers;
      },
      github: { ...reader, pullRequest: async (n) => ({ ...(await reader.pullRequest(n)), labels: [other] }) },
      outputs: { writeJson: (name, value) => files.set(name, value), writeText: () => {}, writeBytes: () => {}, appendLine: () => {} },
    };

    await conclude(INPUTS(), io);

    expect(writes().filter((w) => w.includes("addLabel"))).toEqual([]);
    expect(github.comments).toEqual([]);
    expect(logged.some((line) => line.startsWith(`::notice::PR #7 moved on to ${PUSHED}`) && line.includes(`carries ${other}`))).toBe(true);
    expect(ended()).toEqual({ moved: true, reviewUrl: REVIEW_URL });
  });

  /** A label added with `GITHUB_TOKEN` starts nothing, so it says so instead of adding one. */
  it("says so on the pull request rather than adding a label that starts nothing, with neither the App nor the PAT", async () => {
    await run(INPUTS({ LOOP_TOKEN_SOURCE: "workflow" }));

    expect(writes().filter((w) => w.includes("addLabel"))).toEqual([]);
    expect(writes().at(-1)).toBe("workflow comment");
    expect(comments()[0]).toContain(PUSHED);
    expect(comments()[0]).toContain("Add `agent:review` by hand");
    expect(ended()).toEqual({ moved: true, reviewUrl: REVIEW_URL });
  });

  /** The verdict is about a commit the pull request has left, so no round starts off it. */
  it("starts no fix round", async () => {
    verdictPosted();

    await run(INPUTS(FIX_ROUND));

    expect(writes().filter((w) => w.includes("agent:fix"))).toEqual([]);
    expect(labels()).toEqual(["agent:review"]);
  });

  it.each([
    ["the pull request is closed", () => Object.assign(github.pullRequests.get(PR) ?? {}, { state: "closed" })],
    ["the pull request cannot be read", () => github.pullRequests.clear()],
  ] as const)("says nothing about the head where %s", async (_case, arrange) => {
    arrange();

    await run();

    expect(writes().filter((w) => w.includes("addLabel"))).toEqual([]);
    expect(ended()).toEqual({ moved: false, reviewUrl: REVIEW_URL });
  });

  it("asks for nothing after a review that did not finish", async () => {
    await run(INPUTS(reviewEnded("failure")));

    expect(writes().filter((w) => w.includes("agent:review"))).toEqual(["workflow removeLabel agent:review"]);
    expect(ended()).toEqual({ moved: false });
  });
});

describe("review:conclude starts the automatic fix round", () => {
  beforeEach(() => publishedReview());

  /**
   * Prototype #399's 01: the round the review asked for, `agent:fix`
   * removed then added with the loop's token, after `agent:review` came off,
   * so the timeline never shows the next step's label beside this run's.
   */
  it("adds agent:fix with the loop's token, after its own label came off", async () => {
    verdictPosted();

    await run(INPUTS(FIX_ROUND));

    expect(writes()).toEqual([
      "workflow removeLabel agent:blocked",
      "workflow removeLabel agent:review",
      "loop removeLabel agent:fix",
      "loop addLabel agent:fix",
    ]);
    expect(labels()).toEqual(["agent:fix"]);
    expect(github.pullRequests.get(PR)?.draft).toBe(true);
    expect(ended()).toEqual({ moved: false, reviewUrl: REVIEW_URL });
    expect(logLines().at(-1)).toMatchObject({ ended: "finished" });
  });

  it("adds nothing where agent:fix is already on: a round is starting anyway", async () => {
    verdictPosted();
    github.pullRequests.get(PR)?.labels.push("agent:fix");

    await run(INPUTS(FIX_ROUND));

    expect(writes().filter((w) => w.includes("agent:fix"))).toEqual([]);
    expect(github.comments).toEqual([]);
  });

  /** A newer verdict on the head stands, and this review's round is not started over it. */
  it("adds nothing where a newer verdict stands on the head", async () => {
    verdictPosted();
    github.statuses.get(SHA)?.unshift({ context: VERDICT_CONTEXT, state: "success", targetUrl: "https://github.com/o/r/pull/7#pullrequestreview-9", description: "", creator: LOOP });

    await run(INPUTS(FIX_ROUND));

    expect(writes().filter((w) => w.includes("agent:fix"))).toEqual([]);
    expect(github.comments).toEqual([]);
  });

  /** Only the loop's own statuses count (§4.1): a verdict anyone else set is not this one, nor newer. */
  it("reads only the loop's statuses", async () => {
    verdictPosted();
    github.statuses.get(SHA)?.unshift({ context: VERDICT_CONTEXT, state: "success", targetUrl: "https://elsewhere.invalid", description: "", creator: "someone" });

    await run(INPUTS(FIX_ROUND));

    expect(labels()).toEqual(["agent:fix"]);
  });

  /**
   * An orchestrator posting as its own App (#376): the statuses its publish
   * posted are the loop's once its account is passed in, and not before.
   */
  it("reads the statuses an account the orchestrator passes in posted", async () => {
    verdictPosted({ creator: "my-loop[bot]" });

    await run(INPUTS({ ...FIX_ROUND, AGENT_LOOP_LOGINS: "my-loop" }));

    expect(labels()).toEqual(["agent:fix"]);
    expect(github.comments).toEqual([]);
  });

  it("does not read another account's statuses as the loop's with the list unset", async () => {
    verdictPosted({ creator: "my-loop[bot]" });

    await expect(run(INPUTS(FIX_ROUND))).rejects.toThrow("the verdict that asked for it is not on the head commit");
  });

  it("fails, naming the entry, before its first write, on an account that is not a login", async () => {
    verdictPosted();

    await expect(run(INPUTS({ ...FIX_ROUND, AGENT_LOOP_LOGINS: "my-loop/bot" }))).rejects.toThrow(
      "`AGENT_LOOP_LOGINS` holds `my-loop/bot`, which is not a GitHub login.",
    );
    expect(made).toBeUndefined();
  });

  /**
   * Say only what will happen (#297): every arm that does not start the round
   * it should says so on the pull request, with the loop's token, marks it
   * ready, since it is the human's turn now, and ends red.
   */
  it.each([
    [
      "the verdict is not on the head",
      () => github.statuses.clear(),
      `the verdict that asked for it is not on the head commit \`${SHA}\``,
    ],
    [
      "the fix round's status is not on the head",
      () => verdictPosted({ fixRound: false }),
      `the \`${FIX_ROUND_STATUS.context}\` status that counts it against the fix-round budget is not on the head commit \`${SHA}\`, and a round the budget cannot see is one nothing bounds`,
    ],
    [
      "adding agent:fix fails",
      () => {
        verdictPosted();
        github.fails = (write, call) => write.type === "addLabel" && call === "POST labels";
      },
      "adding `agent:fix` failed, and GitHub's reply is in the workflow run's log",
    ],
  ] as const)("says no round started, marks it ready and ends red where %s", async (_case, arrange, why) => {
    arrange();

    await expect(run(INPUTS(FIX_ROUND))).rejects.toThrow(`No fix round started on PR #7: ${why}.`);

    expect(github.comments).toEqual([
      { token: "loop", issue: PR, body: `No automatic fix round started: ${why}. Add \`agent:fix\` to start one by hand.` },
    ]);
    expect(writes().slice(-2)).toEqual(["loop comment", "loop markReadyForReview"]);
    expect(github.pullRequests.get(PR)?.draft).toBe(false);
    // The review is posted, so this is a failed hand-off and not a failed
    // review: no error verdict, no block, and the advance job still reads both.
    expect(writes().filter((w) => w.includes("setCommitStatus") || w.includes("agent:blocked") && w.includes("addLabel"))).toEqual([]);
    expect(ended()).toEqual({ moved: false, reviewUrl: REVIEW_URL });
    expect(logLines().at(-1)).toMatchObject({ ended: "stopped" });
  });

  it("names Contents: write, on the service, where the ready mark after no round started is refused too", async () => {
    verdictPosted();
    github.fails = (write, call) => (write.type === "addLabel" && call === "POST labels") || write.type === "markReadyForReview";

    await expect(run(INPUTS({ ...FIX_ROUND, ORCHESTRATOR: "service" }))).rejects.toThrow("No fix round started on PR #7");

    const warning = logged.find((line) => line.startsWith("::warning::Could not mark PR #7 ready for review either."));
    expect(warning).toContain("Contents: write");
    expect(warning).toContain("Mark it ready by hand.");
  });

  it("says no round started where the head's statuses cannot be read", async () => {
    verdictPosted();
    const { reader } = fakeReader(github);
    const io: CommandIo<(typeof COMMANDS)["review:conclude"]["outputs"]> = {
      writers: (limits) => {
        made = fakeWriters(github, ["loop", "workflow"] as const, limits);
        return made.writers;
      },
      github: { ...reader, commitStatuses: () => Promise.reject(new Error("403")) },
      outputs: { writeJson: (name, value) => files.set(name, value), writeText: () => {}, writeBytes: () => {}, appendLine: () => {} },
    };

    await expect(conclude(INPUTS(FIX_ROUND), io)).rejects.toThrow(
      "No fix round started on PR #7: the verdicts on its head could not be read, so whether a newer one stands could not be told.",
    );
  });

  it("says no round started where the pull request cannot be read", async () => {
    verdictPosted();
    const { reader } = fakeReader(github);
    const io: CommandIo<(typeof COMMANDS)["review:conclude"]["outputs"]> = {
      writers: (limits) => {
        made = fakeWriters(github, ["loop", "workflow"] as const, limits);
        return made.writers;
      },
      github: { ...reader, pullRequest: () => Promise.reject(new Error("502")) },
      outputs: { writeJson: (name, value) => files.set(name, value), writeText: () => {}, writeBytes: () => {}, appendLine: () => {} },
    };

    await expect(conclude(INPUTS(FIX_ROUND), io)).rejects.toThrow(
      "No fix round started on PR #7: its labels could not be read, so whether a round was already starting could not be told.",
    );
  });

  /** A PRD PR stays a draft until its final review approves it (PRD #222), even when no round comes. */
  it("leaves a PRD PR a draft where no round started", async () => {
    await expect(run(INPUTS({ ...FIX_ROUND, BRANCH: "agent/prd-14-a-prd", ROUND: "slice" }))).rejects.toThrow(/No fix round started/);

    expect(writes().filter((w) => w.includes("markReadyForReview"))).toEqual([]);
    expect(github.pullRequests.get(PR)?.draft).toBe(true);
  });

  it.each([
    ["approval recommended", "false"],
    ["changes recommended", "false"],
    ["needs a closer look", "true"],
  ])("starts nothing on %s with fix-round %s", async (VERDICT, FIX) => {
    verdictPosted();

    await run(INPUTS({ VERDICT, FIX_ROUND: FIX }));

    expect(writes().filter((w) => w.includes("agent:fix"))).toEqual([]);
  });
});

describe("review:conclude says on the pull request when a review stops without a fix round", () => {
  /** The ways on every stop gives, and the one a spent budget adds. */
  const WAYS_ON = [
    "- To start another fix round anyway, add `agent:fix`.",
    "- To decline a finding, reply to it saying why, then add `agent:review`.",
  ].join("\n");
  const RAISE = "- To allow more automatic fix rounds, raise the repository variable `AGENT_MAX_FIX_ROUNDS`.";
  const CHANGES = { VERDICT: "changes recommended", FIX_ROUND: "false" } as const satisfies Partial<Inputs>;

  beforeEach(() => publishedReview(REVIEW_URL, { scope: { kind: "regular" }, number: 4 }));

  /**
   * #200's two stops (#425): the verdict line is the same whether or not a
   * round starts (#297), so the stop is said beside it, opening with the
   * round header, and before `agent:review` comes off: it is a result.
   */
  it("names a spent budget, the rounds spent and the budget, and the ways on, before its label comes off", async () => {
    await run(INPUTS({ ...CHANGES, STOP: "budget spent", FIX_ROUNDS_SPENT: "3", FIX_ROUND_BUDGET: "3" }));

    expect(comments()).toEqual([
      `**Review 4**\n\nNo automatic fix round is starting: this pull request's automatic fix rounds are spent (3 of 3).\n\n${WAYS_ON}\n${RAISE}\n`,
    ]);
    expect(writes()).toEqual([
      "workflow removeLabel agent:blocked",
      "loop markReadyForReview",
      "workflow comment",
      "workflow removeLabel agent:review",
    ]);
  });

  it("names a fix round that made no progress, and the ways on, with no word of the budget", async () => {
    await run(INPUTS({ ...CHANGES, STOP: "no progress", FIX_ROUNDS_SPENT: "1" }));

    expect(comments()).toEqual([
      `**Review 4**\n\nNo automatic fix round is starting: the last fix round closed none of the findings it was given.\n\n${WAYS_ON}\n`,
    ]);
  });

  /** `deriveVerdict` checks no progress first, and conclude takes the row's stop as given. */
  it("names no progress where both stops apply", async () => {
    await run(INPUTS({ ...CHANGES, STOP: "no progress", FIX_ROUNDS_SPENT: "3", FIX_ROUND_BUDGET: "3" }));

    expect(comments()).toHaveLength(1);
    expect(comments()[0]).toContain("the last fix round closed none of the findings it was given");
    expect(comments()[0]).not.toContain("3 of 3");
  });

  /** A count that could not be read is no round started (`review:budget`), never a spent budget. */
  it("says the rounds could not be counted, rather than that the budget is spent", async () => {
    await run(INPUTS({ ...CHANGES, FIX_ROUNDS_SPENT: "" }));

    expect(comments()).toEqual([
      `**Review 4**\n\nNo automatic fix round is starting: the automatic fix rounds already spent could not be counted, so whether the budget allows another could not be told. The workflow run's log says why.\n\n${WAYS_ON}\n`,
    ]);
  });

  /** On a PRD PR the budget is the round's (#331), as the park comment words it, which this adds to. */
  it.each([
    ["slice", { kind: "slice", k: 2, n: 3, subIssue: 12 }, "**Slice 2 of 3 · #12 · review 1**", "this slice's"],
    ["final", { kind: "final" }, "**Final review · review 1**", "the final review's"],
  ] as const)("names a PRD PR's %s round's budget, under its header", async (ROUND, scope, header, whose) => {
    publishedReview(REVIEW_URL, { scope, number: 1 });

    await run(INPUTS({ ...CHANGES, BRANCH: "agent/prd-14-a-prd", ROUND, STOP: "budget spent", FIX_ROUNDS_SPENT: "2", FIX_ROUND_BUDGET: "2" }));

    expect(comments()[0]).toMatch(new RegExp(`^${header.replace(/[*.]/g, "\\$&")}\n\nNo automatic fix round is starting: ${whose} automatic fix rounds are spent \\(2 of 2\\)\\.`));
  });

  it("still says it where no header was handed over", async () => {
    publishedReview();

    await run(INPUTS({ ...CHANGES, STOP: "no progress" }));

    expect(comments()).toEqual([`No automatic fix round is starting: the last fix round closed none of the findings it was given.\n\n${WAYS_ON}\n`]);
  });

  it("says it whether or not the head moved, beside the moved comment", async () => {
    Object.assign(github.pullRequests.get(PR) ?? {}, { headSha: PUSHED });

    await run(INPUTS({ ...CHANGES, STOP: "budget spent", FIX_ROUNDS_SPENT: "3", LOOP_TOKEN_SOURCE: "workflow" }));

    expect(comments()).toHaveLength(2);
    expect(comments()[0]).toContain("automatic fix rounds are spent (3 of 3)");
    expect(comments()[1]).toContain(PUSHED);
  });

  /** Neither is a stop: no automatic round was ever possible, and the verdict line asks for the label. */
  it.each([
    ["an automatic fix round starts", { ...FIX_ROUND }],
    ["the review approves", { VERDICT: "approval recommended" }],
    ["the review needs a closer look", { VERDICT: "needs a closer look", FIX_ROUNDS_SPENT: "" }],
    ["changes are recommended with budget to spare", { ...CHANGES }],
    ["the budget is 0", { ...CHANGES, FIX_ROUND_BUDGET: "0", FIX_ROUNDS_SPENT: "0" }],
    ["the budget is 0 and nothing was counted", { ...CHANGES, FIX_ROUND_BUDGET: "0", FIX_ROUNDS_SPENT: "" }],
    ["neither the App nor the PAT is set", { ...CHANGES, LOOP_TOKEN_SOURCE: "workflow" }],
    ["neither is set and nothing was counted", { ...CHANGES, LOOP_TOKEN_SOURCE: "workflow", FIX_ROUNDS_SPENT: "" }],
  ] as const)("says nothing where %s", async (_case, over) => {
    verdictPosted();

    await run(INPUTS(over));

    expect(github.comments).toEqual([]);
  });

  /**
   * #974: where every open finding is maintainer-only, no round could close
   * them and the review's own line asks for the step and `agent:review`, so
   * no note offers `agent:fix`, whether the count was read or not.
   */
  it.each([
    ["the count was read", { FIX_ROUNDS_SPENT: "1", FIX_ROUND_BUDGET: "3" }],
    ["the count could not be read", { FIX_ROUNDS_SPENT: "", FIX_ROUND_BUDGET: "3" }],
  ] as const)("says nothing where every open finding is maintainer-only and %s", async (_case, over) => {
    fs.writeFileSync(
      path.join(dir, "published.json"),
      JSON.stringify({ reviewUrl: REVIEW_URL, header: { scope: { kind: "regular" }, number: 4 }, maintainerOnly: true }),
    );

    await run(INPUTS({ ...CHANGES, ...over }));

    expect(github.comments).toEqual([]);
    expect(labels()).toEqual([]);
  });

  it("says nothing on a review that did not finish", async () => {
    await run(INPUTS(reviewEnded("failure", { STOP: "budget spent", FIX_ROUNDS_SPENT: "3" })));

    expect(comments().filter((body) => body.includes("No automatic fix round"))).toEqual([]);
  });

  it("warns, and still takes its label off, where the comment cannot be posted", async () => {
    github.fails = (write) => write.type === "comment";

    await run(INPUTS({ ...CHANGES, STOP: "no progress" }));

    expect(logged).toContain("::warning::Could not say on PR #7 that no automatic fix round is starting.");
    expect(labels()).toEqual([]);
    expect(logLines().at(-1)).toMatchObject({ ended: "finished" });
  });

  it("refuses a header it cannot read, before its first write", async () => {
    publishedReview(REVIEW_URL, { scope: { kind: "slice" }, number: 1 });

    await expect(run(INPUTS({ ...CHANGES, STOP: "no progress" }))).rejects.toThrow(/published\.json `header`/);
    expect(writes()).toEqual([]);
  });
});

describe("review:conclude's writes are its own", () => {
  it("asks for its writers once, limited to the writes it makes", async () => {
    let asked = 0;
    let limits: unknown;
    publishedReview();
    const io: CommandIo<(typeof COMMANDS)["review:conclude"]["outputs"]> = {
      writers: (given) => {
        asked += 1;
        limits = given;
        made = fakeWriters(github, ["loop", "workflow"] as const, given);
        return made.writers;
      },
      github: fakeReader(github).reader,
      outputs: { writeJson: () => {}, writeText: () => {}, writeBytes: () => {}, appendLine: () => {} },
    };

    await conclude(INPUTS(), io);

    expect(asked).toBe(1);
    expect(limits).toEqual({ removeLabel: 3, addLabel: 1, comment: 2, markReadyForReview: 1, setCommitStatus: 1 });
  });

  it("keeps a log line per write, and a last line for how it ended", async () => {
    await run(INPUTS(reviewEnded("failure")));

    expect(logLines().map((line) => line["type"] ?? line["ended"])).toEqual([
      "setCommitStatus",
      "comment",
      "removeLabel",
      "addLabel",
      "finished",
    ]);
    expect(logLines().map((line) => line["token"]).slice(0, -1)).toEqual(["workflow", "workflow", "workflow", "workflow"]);
  });
});

describe("review:conclude ends a review the plan's usage limit stopped (#635)", () => {
  const LIMIT = "claude-code exited with code 1: You've hit your session limit · resets 5:50am (UTC)";
  const SERVICE = { ORCHESTRATOR: "service", AGENT_LOOP_LOGINS: "loop-app[bot]", GITHUB_RUN_ID: "" } as const;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T07:00:00Z"));
    github.pullRequests.get(PR)!.labels = ["agent:review"];
    github.labelled.set(PR, [{ label: "agent:review", at: "2026-11-01T06:00:00Z" }]);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("on the service, posts the error verdict and says it will resume after the reset, label on and nothing blocked", async () => {
    await run(INPUTS(reviewEnded("failure", { FAILURE_REASON: LIMIT, ...SERVICE })));

    expect(writes()).toEqual([`workflow setCommitStatus ${VERDICT_CONTEXT}=error`, "workflow comment"]);
    expect(comments()).toEqual([
      "**`agent:review` is waiting:** It hit the plan's usage limit, and will resume after 2026-11-02 05:50 UTC. `agent:review` stays on: the service runs it again once the limit resets, and nobody needs to add it.\n\n<!-- agent:resume-after 2026-11-02T05:50:00.000Z stopped 2026-11-01T07:00:00.000Z -->\n",
    ]);
    expect(labels()).toEqual(["agent:review"]);
    expect(ended()).toEqual({ moved: false, resumes: true });
  });

  it("on Actions, gives the reset time and says to add the label after it", async () => {
    await run(INPUTS(reviewEnded("failure", { FAILURE_REASON: LIMIT })));

    expect(writes()).toEqual([`workflow setCommitStatus ${VERDICT_CONTEXT}=error`, "workflow comment", "workflow removeLabel agent:review", "workflow addLabel agent:blocked"]);
    expect(comments()[0]).toContain(`[Workflow run](${RUN_URL}) · To run it again, add \`agent:review\` after 2026-11-02 05:50 UTC.`);
    expect(labels()).toEqual(["agent:blocked"]);
    expect(ended()).toEqual({ moved: false, resumes: false });
  });

  it("ends a second stop as any other, where the pull request already resumed since a person last added the label", async () => {
    github.discussion.set(PR, [
      { body: "<!-- agent:resume-after 2026-11-01T05:50:00.000Z stopped 2026-11-01T06:10:00.000Z -->", author: "loop-app[bot]", association: "NONE" },
    ]);

    await run(INPUTS(reviewEnded("failure", { FAILURE_REASON: LIMIT, ...SERVICE })));

    expect(comments()[0]).toMatch(/^\*\*`agent:review` stopped:\*\* Claude-code exited with code 1: You've hit your session limit/);
    expect(comments()[0]).toContain("To try again, add `agent:review`.");
    expect(labels()).toEqual(["agent:blocked"]);
    expect(ended()).toEqual({ moved: false });
  });

  it("ends any other failure exactly as before", async () => {
    await run(INPUTS(reviewEnded("failure", { FAILURE_REASON: "The model refused.", ...SERVICE })));

    expect(comments()).toEqual(["**`agent:review` stopped:** The model refused.\n\nTo try again, add `agent:review`.\n"]);
    expect(labels()).toEqual(["agent:blocked"]);
  });
});
