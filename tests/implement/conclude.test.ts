import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import type { Limits } from "../../engine/writer.js";
import { GitHubError } from "../../engine/github.js";
import { conclude, MINT_FAILED } from "../../implement/conclude.js";
import type { BundleHead, GitFetcher } from "../../engine/git.js";
import type { CheckoutIo, Token } from "../../shared/command-io.js";
import type { COMMANDS } from "../../shared/contract.js";
import { BLOCKED_LABEL, IMPLEMENT_LABEL, withoutStagedSection } from "../../shared/record.js";
import { UNSTAGED_STOP } from "../../shared/staging.js";
import { MAX_BACKTICK_RUN } from "../../shared/fence.js";
import { ignoredNote, rescueHowTo } from "../../shared/rescue.js";
import { fakeGit, fakeGitHub, fakeReader, fakeWriters, type FakeGitHub } from "../engine/fakes.js";
import { REAL } from "../secret-fixtures.js";

/**
 * `implement:conclude` (#493), called the way the CLI calls it: its declared
 * inputs, the four directories it reads (`implement:publish`'s,
 * `implement:prepare`'s, the runner's and `implement:bundle`'s), a fake
 * GitHub reader, and the engine's writers over a fake GitHub, sharing one
 * log. What is asserted is what it did to the record: the writes it
 * attempted, in what order and with which token, and what the failure comment
 * said.
 *
 * The scenarios are the retired shell steps' (implement's halves of
 * `tests/failure-step.test.ts` and `tests/trigger-label-step.test.ts`, its
 * implement-only cases included), carried over by behaviour, with the PR a
 * run opened and then stopped named. The agent's job's own measure of whether
 * it timed out stays YAML, and stays there.
 */

const ISSUE = 135;
const PR = 152;
const RUN_URL = "https://github.com/acme/widgets/actions/runs/1";
const BRANCH = "agent/issue-135-add-a-widget";
const RESCUE = `refs/agent-rescue/issue-${ISSUE}`;
/** The commit the gate read `main` at. */
const BASE = "b".repeat(40);
/** The agent's last commit, the bundle's one tip. */
const TIP = "d".repeat(40);

let root: string;
let github: FakeGitHub;
let made: ReturnType<typeof fakeWriters<Token>> | undefined;
let asked: Limits | undefined;
let logged: string[];
let git: ReturnType<typeof fakeGit>;
/** Each fetch the fetcher made, as `<ref> <into>`. */
let fetched: string[];
/** Set to make reading the rescue's tip fail the way GitHub does on a server error. */
let tipFails: boolean;

type Dir = "publish" | "prepare" | "runner" | "bundle";
const dirOf = (name: Dir): string => path.join(root, name);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "implement-conclude-"));
  for (const name of ["publish", "prepare", "runner", "bundle"] as const) fs.mkdirSync(dirOf(name));
  github = fakeGitHub([]);
  github.issueLabels.set(ISSUE, [IMPLEMENT_LABEL]);
  made = undefined;
  asked = undefined;
  logged = [];
  git = holding();
  tipFails = false;
  fetched = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logged.push(String(line));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const put = (dir: Dir, name: string, value: unknown): void =>
  fs.writeFileSync(path.join(dirOf(dir), name), typeof value === "string" ? value : JSON.stringify(value));

/** What `implement:publish` wrote, as it writes it. */
const published = (over: Partial<{ pushed: boolean; head: string; pr: number; requested: boolean }> = {}): void =>
  put("publish", "published.json", { pushed: false, requested: false, ...over });

type Inputs = Parameters<typeof conclude>[0];

const bundlePath = (): string => path.join(dirOf("bundle"), "branch.bundle");

/** A git reader over a checkout holding `history`, where the bundle, once handed over, carries `heads`. */
const holding = (
  history: Readonly<Record<string, readonly string[]>> = { [TIP]: [BASE, TIP] },
  heads: readonly BundleHead[] = [{ ref: `refs/heads/${BRANCH}`, commit: TIP }],
) => fakeGit({ bundles: { [bundlePath()]: heads }, history });

/** The agent's commits, handed over as `implement:bundle` writes them. */
const bundled = (): void => put("bundle", "branch.bundle", "a bundle");

/** A run that finished, implement:publish included. */
const INPUTS = (over: Partial<Inputs> = {}): Inputs => ({
  GITHUB_SERVER_URL: "",
  GITHUB_REPOSITORY: "",
  OUTPUT_DIR: path.join(root, "out"),
  GH_REPO: "acme/widgets",
  GH_TOKEN: "workflow-token",
  AGENT_LOOP_LOGINS: "",
  ORCHESTRATOR: "actions",
  LOOP_TOKEN: "loop-token",
  LOOP_TOKEN_SOURCE: "app",
  ISSUE_NUMBER: String(ISSUE),
  BASE_REF: "main",
  RUN_URL,
  RESCUE_REF: RESCUE,
  APPROVED: "",
  CHECKOUT: "/checkout",
  BRANCH,
  BASE_SHA: BASE,
  REFUSED: "false",
  GATE_RESULT: "success",
  GATE_REASON: "",
  AGENT_RESULT: "success",
  TIMED_OUT: "false",
  TIMEOUT_MINUTES: "30",
  MINT_OUTCOME: "success",
  DOWNLOAD_OUTCOME: "success",
  PUBLISH_OUTCOME: "success",
  BUNDLE_OUTCOME: "success",
  PUBLISH_DIR: dirOf("publish"),
  PREPARE_DIR: dirOf("prepare"),
  IMPLEMENT_DIR: dirOf("runner"),
  BUNDLE_DIR: dirOf("bundle"),
  ...over,
});

/** An agent's job that ended `result`, publish skipped behind it. */
const AGENT = (result: "failure" | "cancelled", over: Partial<Inputs> = {}): Partial<Inputs> => ({
  AGENT_RESULT: result,
  PUBLISH_OUTCOME: "skipped",
  ...over,
});

/** A gate that ended `result` after claiming the run, so the agent's job never ran. */
const GATE = (result: "failure" | "cancelled", over: Partial<Inputs> = {}): Partial<Inputs> => ({
  GATE_RESULT: result,
  AGENT_RESULT: "skipped",
  DOWNLOAD_OUTCOME: "skipped",
  PUBLISH_OUTCOME: "skipped",
  TIMED_OUT: "",
  ...over,
});

/** A gate that died, or was cancelled, before it decided: `refused` is empty, and the download and checkout never ran. */
const UNDECIDED = (result: "failure" | "cancelled" = "failure", over: Partial<Inputs> = {}): Partial<Inputs> => GATE(result, { REFUSED: "", ...over });

/** The CLI's half: the io, the call, and the log's last line however it ended. */
const run = async (inputs: Inputs = INPUTS()): Promise<void> => {
  const io: CheckoutIo<(typeof COMMANDS)["implement:conclude"]["outputs"]> & { readonly fetcher: GitFetcher } = {
    writers: (limits) => {
      asked = limits;
      made = fakeWriters(github, ["loop", "workflow"] as const, limits);
      return made.writers;
    },
    github: {
      ...fakeReader(github).reader,
      ...(tipFails
        ? {
            refTip: async () => {
              throw new GitHubError("GET branches failed", 502);
            },
          }
        : {}),
    },
    git: git.git,
    fetcher: {
      fetchRef: async (ref, into) => {
        fetched.push(`${ref} ${into}`);
        const tip = github.branches.get(ref.replace(/^refs\/heads\//, ""));
        if (tip === undefined) throw new Error(`couldn't find remote ref ${ref}`);
        return tip;
      },
    },
    outputs: { writeJson: () => {}, writeText: () => {}, writeBytes: () => {}, appendLine: () => {} },
  };
  try {
    await conclude(inputs, io);
    made?.log.end();
  } catch (error) {
    made?.log.end(error);
    throw error;
  }
};

/** Each write, as `<token> <type> <what>`. */
const writes = (): string[] =>
  (made?.writes ?? []).map((w) => {
    const [first, second] = w.args;
    return `${w.token} ${w.type} ${String(first)}${w.type === "comment" ? "" : ` ${String(second)}`}`;
  });
const comments = (): string[] => github.comments.map((c) => c.body);
const comment = (): string => comments().at(-1) ?? "";
const warnings = (): string[] => logged.filter((line) => line.startsWith("::warning::"));

/** The one pattern for every run that stopped (#253). */
const STOPPED =
  /^\*\*`agent:implement` stopped:\*\* [A-Z][^\n]*[.!?]\n\n\[Workflow run\]\(https:\/\/github\.com\/acme\/widgets\/actions\/runs\/1\) · [A-Z][^\n]*\.\n$/;

/** What every stopped run writes, in the loop's one order (#236): the comment, the run's own label off, then `agent:blocked`. */
const STOPPED_WRITES = [`workflow comment ${ISSUE}`, `workflow removeLabel ${ISSUE} ${IMPLEMENT_LABEL}`, `workflow addLabel ${ISSUE} ${BLOCKED_LABEL}`];

/** And a gate that never decided: the same, but the label stays on. */
const UNDECIDED_WRITES = [`workflow comment ${ISSUE}`, `workflow addLabel ${ISSUE} ${BLOCKED_LABEL}`];

const RETRY = "To try again, add `agent:implement`.";
const UNDECIDED_RETRY = "To try again, remove `agent:implement` if it is still on this issue, then add it.";

describe("implement:conclude says how a stopped run stopped", () => {
  it("says a run that reached its limit timed out, naming the limit, and reads no reason file", async () => {
    put("runner", "failure_reason.txt", "The runner wrote this.\n");

    await run(INPUTS(AGENT("cancelled", { TIMED_OUT: "true" })));

    expect(comment()).toContain("timed out after 30 minutes");
    expect(comment()).toContain("`AGENT_TIMEOUT_MINUTES` raises the limit");
    expect(comment()).not.toMatch(/cancelled|failed/);
    expect(comment()).not.toContain("The runner wrote this.");
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("says a run stopped by hand was cancelled, not timed out", async () => {
    await run(INPUTS(AGENT("cancelled")));

    expect(comment()).toContain("It was cancelled before it finished, by hand or by GitHub.");
    expect(comment()).not.toContain("timed out");
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("reads a failed run's reason, whatever the clock says", async () => {
    put("runner", "failure_reason.txt", "The runner wrote this.\n");

    await run(INPUTS(AGENT("failure", { TIMED_OUT: "true" })));

    expect(comment()).toContain("stopped:** The runner wrote this.\n");
    expect(comment()).not.toMatch(/timed out|cancelled/);
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  /**
   * The agent's job's result is the `needs` context's, where a job that
   * reached its limit may read as failed, and a runner that was killed wrote
   * no reason: so a failure without one is measured too.
   */
  it("says a run that failed at its limit with no reason timed out", async () => {
    await run(INPUTS(AGENT("failure", { TIMED_OUT: "true" })));

    expect(comment()).toContain("timed out after 30 minutes");
  });

  it("says a run that failed early with no reason gave none", async () => {
    await run(INPUTS(AGENT("failure")));

    expect(comment()).toContain("stopped:** It stopped without giving a reason. The workflow run's log has the details.\n");
    expect(comment()).not.toContain("timed out");
  });

  it("says a run cancelled while it published was cancelled, though the agent's job succeeded", async () => {
    await run(INPUTS({ PUBLISH_OUTCOME: "cancelled" }));

    expect(comment()).toContain("cancelled");
    expect(comment()).not.toContain("timed out");
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("says a run cancelled in its gate after claiming the run was cancelled, though the agent's job never ran", async () => {
    await run(INPUTS(GATE("cancelled")));

    expect(comment()).toContain("cancelled");
    expect(comment()).not.toContain("timed out");
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  /**
   * One pattern for every run that stopped (#253), whichever way it stopped:
   * the label in bold and `stopped:`, the reason as a sentence starting with a
   * capital and ending in a full stop, then the run's link and what to do.
   */
  it.each([
    ["failed", AGENT("failure")],
    ["cancelled", AGENT("cancelled")],
    ["timed out", AGENT("cancelled", { TIMED_OUT: "true" })],
    ["failed at publish", { PUBLISH_OUTCOME: "failure" }],
    ["failed in its gate", GATE("failure")],
  ] as const)("says it stopped in the one pattern, where it %s", async (_, over) => {
    await run(INPUTS(over));

    expect(comment()).toMatch(STOPPED);
    expect(comment()).toContain(`[Workflow run](${RUN_URL}) · ${RETRY}\n`);
  });

  it("makes a reason written in lower case and with no full stop a sentence", async () => {
    put("runner", "failure_reason.txt", "the push was rejected\n");

    await run(INPUTS(AGENT("failure")));

    expect(comment()).toContain("stopped:** The push was rejected.\n");
  });

  /**
   * `implement:gate` writes its reason on the gate's runner, so a gate that
   * failed after claiming the run, at the probe or a read after it, reaches
   * conclude as `GATE_REASON` (#490): said where no reason file came, and
   * never over one that did.
   */
  it("names the reason a gate that failed after claiming the run handed on", async () => {
    const reason = "Couldn't add `agent:implement` to #135, which it already carries.";

    await run(INPUTS(GATE("failure", { GATE_REASON: reason })));

    expect(comment()).toContain(`stopped:** ${reason}\n`);
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("names a reason file over the gate's reason", async () => {
    put("runner", "failure_reason.txt", "The runner wrote this.\n");

    await run(INPUTS(GATE("failure", { GATE_REASON: "The gate wrote this." })));

    expect(comment()).toContain("The runner wrote this.");
    expect(comment()).not.toContain("The gate wrote this.");
  });

  it("says a gate that failed after claiming the run with no reason gave none", async () => {
    await run(INPUTS(GATE("failure")));

    expect(comment()).toContain("It stopped without giving a reason.");
    expect(comment()).not.toContain("timed out");
  });

  /**
   * `implement:prepare` and `implement:bundle` write their reasons in
   * directories of their own (#491): each is said, and a failure that left
   * one is never measured against the clock as a stop.
   */
  it.each(["prepare", "bundle"] as const)("names implement:%s's reason, not a timeout, where the agent's job failed at its limit", async (dir) => {
    put(dir, "failure_reason.txt", `The ${dir} step wrote this.\n`);

    await run(INPUTS(AGENT("failure", { TIMED_OUT: "true" })));

    expect(comment()).toContain(`stopped:** The ${dir} step wrote this.\n`);
    expect(comment()).not.toContain("timed out");
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  /** The order the failure step read them in: the runner's, then prepare's, then bundle's. */
  it("names the runner's reason ahead of prepare's and bundle's", async () => {
    put("runner", "failure_reason.txt", "The runner wrote this.\n");
    put("prepare", "failure_reason.txt", "Prepare wrote this.\n");
    put("bundle", "failure_reason.txt", "Bundle wrote this.\n");

    await run(INPUTS(AGENT("failure")));

    expect(comment()).toContain("stopped:** The runner wrote this.\n");
  });

  it("names implement:publish's reason where it stopped", async () => {
    put("publish", "failure_reason.txt", "`agent/issue-135-widget` changed while this run worked, so the agent's commits were not pushed over what is there now.\n");
    published();

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toContain("stopped:** `agent/issue-135-widget` changed while this run worked");
    expect(comment()).toContain(RETRY);
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("says a publish that stopped with no reason gave none", async () => {
    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toContain("It stopped without giving a reason.");
  });

  /** A failed mint is an ending, not a run with no comment. */
  it("says the mint failed where it did", async () => {
    await run(INPUTS({ MINT_OUTCOME: "failure", PUBLISH_OUTCOME: "skipped" }));

    expect(comment()).toContain(`stopped:** ${MINT_FAILED}\n`);
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("says the mint's reason in the resolver's words", () => {
    const action = parse(fs.readFileSync(path.join(".github", "actions", "loop-token", "action.yml"), "utf8")) as {
      runs: { steps: { name?: string; run?: string }[] };
    };
    const say = action.runs.steps.find((step) => step.name === "Say why the App's token was not minted");

    expect(say?.run).toContain(`printf '%s\\n' "${MINT_FAILED.replace(/`/g, "\\`")}"`);
  });

  /** A download that failed leaves publish no bundle, and publish says so: that is the reason. */
  it("names publish's reason where the download failed and publish ran without a bundle", async () => {
    put("publish", "failure_reason.txt", "The agent's job finished without handing over its commits, so nothing was pushed.\n");

    await run(INPUTS({ DOWNLOAD_OUTCOME: "failure", PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toContain("stopped:** The agent's job finished without handing over its commits, so nothing was pushed.\n");
  });

  it("says a hand-over that could not be fetched was lost, where nothing else said why", async () => {
    await run(INPUTS({ DOWNLOAD_OUTCOME: "failure", PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toContain("stopped:** The agent finished, but what it handed over could not be fetched from its job");
  });

  /** A file that does not read costs the comment nothing another producer gave it. */
  it("still names a reason where publish's published.json does not read", async () => {
    put("publish", "published.json", "{not json");
    put("runner", "failure_reason.txt", "The runner wrote this.\n");

    await run(INPUTS(AGENT("failure")));

    expect(comment()).toContain("The runner wrote this.");
    expect(comment()).toContain(RETRY);
    expect(warnings().some((line) => line.includes("published.json"))).toBe(true);
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("still names the PR where a reason file beside published.json does not read", async () => {
    published({ pushed: true, pr: PR });
    put("prepare", "failure_reason.txt", "Prepare wrote this.\n");
    fs.mkdirSync(path.join(dirOf("runner"), "failure_reason.txt", "not a file"), { recursive: true });

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toContain("stopped:** Prepare wrote this.\n");
    expect(comment()).toContain(`PR #${PR}`);
  });

  it("takes its label off and blocks, where the comment cannot be posted", async () => {
    github.fails = (write) => write.type === "comment";

    await run(INPUTS(AGENT("failure")));

    expect(writes()).toEqual(STOPPED_WRITES);
    expect(github.issueLabels.get(ISSUE)).toEqual([BLOCKED_LABEL]);
    expect(warnings()).toEqual([`::warning::Could not post the failure comment on #${ISSUE}.`]);
  });
});

/**
 * A run that opened its pull request and then stopped (#489): asking for the
 * review, or anything after the open. A retry would be refused, since the
 * gate refuses an issue an open PR closes, so the comment names the PR and
 * says to add `agent:review` on it.
 */
describe("implement:conclude names the pull request a stopped run opened", () => {
  it("names the PR, and says to add agent:review on it rather than retry", async () => {
    put("publish", "failure_reason.txt", `Couldn't add \`agent:review\` to PR #${PR}, so no review was requested.\n`);
    published({ pushed: true, head: "d".repeat(40), pr: PR });

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toMatch(STOPPED);
    expect(comment()).toContain(
      `· It opened PR #${PR} before it stopped, so adding \`agent:implement\` again would be refused. Fix the problem above, then add \`agent:review\` to PR #${PR}.\n`,
    );
    expect(comment()).not.toContain(RETRY);
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("names it where the run was cancelled after it opened the PR", async () => {
    published({ pushed: true, head: "d".repeat(40), pr: PR });

    await run(INPUTS({ PUBLISH_OUTCOME: "cancelled" }));

    expect(comment()).toContain("It was cancelled before it finished");
    expect(comment()).toContain(`add \`agent:review\` to PR #${PR}.`);
  });

  it("gives the plain retry where the push landed and no PR was opened", async () => {
    put("publish", "failure_reason.txt", "Couldn't open a pull request.\n");
    published({ pushed: true, head: "d".repeat(40) });

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toContain(`· ${RETRY}\n`);
  });

  it("refuses a PR number that is not one, and still comments", async () => {
    put("publish", "published.json", JSON.stringify({ pushed: true, pr: "152; rm -rf", requested: false }));

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toContain(`· ${RETRY}\n`);
    expect(warnings().some((line) => line.includes("published.json"))).toBe(true);
  });
});

/**
 * A gate that died before it decided the issue was this run's, the shape
 * query erroring on a schema or permissions mismatch, writes no decision.
 * That is the run that most needs the comment, and the one whose label must
 * stay on: it may have been the event `agent-implement-prd` answers, which
 * holds the label while it works.
 */
describe("implement:conclude after a gate that never decided", () => {
  it("says why, blocks, and leaves agent:implement on", async () => {
    await run(INPUTS(UNDECIDED("failure", { GATE_REASON: "Couldn't read the shape of #135, so nothing was started." })));

    expect(comment()).toMatch(STOPPED);
    expect(comment()).toContain("stopped:** Couldn't read the shape of #135, so nothing was started.\n");
    expect(comment()).toContain(`· ${UNDECIDED_RETRY}\n`);
    expect(writes()).toEqual(UNDECIDED_WRITES);
    expect(github.issueLabels.get(ISSUE)).toEqual([IMPLEMENT_LABEL, BLOCKED_LABEL]);
  });

  it("says a gate that gave no reason gave none", async () => {
    await run(INPUTS(UNDECIDED()));

    expect(comment()).toContain("It stopped without giving a reason.");
    expect(comment()).toContain(UNDECIDED_RETRY);
    expect(writes()).toEqual(UNDECIDED_WRITES);
  });

  it("says a gate cancelled before it decided was cancelled", async () => {
    await run(INPUTS(UNDECIDED("cancelled")));

    expect(comment()).toContain("cancelled");
    expect(comment()).not.toContain("timed out");
    expect(writes()).toEqual(UNDECIDED_WRITES);
  });
});

describe("implement:conclude takes the trigger label off however a decided run ends", () => {
  it.each([
    ["failed", AGENT("failure")],
    ["was cancelled", AGENT("cancelled")],
    ["timed out", AGENT("cancelled", { TIMED_OUT: "true" })],
    ["failed at publish", { PUBLISH_OUTCOME: "failure" }],
    ["failed in its gate after claiming the run", GATE("failure")],
  ] as const)("takes it off a run that %s, after the comment and before agent:blocked", async (_, over) => {
    await run(INPUTS(over));

    expect(writes()).toEqual(STOPPED_WRITES);
    expect(github.issueLabels.get(ISSUE)).toEqual([BLOCKED_LABEL]);
  });

  it("takes it off a run that finished where publish did not", async () => {
    published({ pushed: true, pr: PR, requested: false });

    await run();

    expect(writes()).toEqual([`workflow removeLabel ${ISSUE} ${IMPLEMENT_LABEL}`]);
    expect(comments()).toEqual([]);
  });

  /**
   * Publish takes the label off before it asks for the review (#236), but
   * that removal is tolerated, so a finished run takes it off again: always
   * removed after a decided gate, whatever publish managed.
   */
  it("takes it off a run that finished where publish's own removal failed", async () => {
    published({ pushed: true, pr: PR, requested: true });

    await run();

    expect(writes()).toEqual([`workflow removeLabel ${ISSUE} ${IMPLEMENT_LABEL}`]);
    expect(github.issueLabels.get(ISSUE)).toEqual([]);
    expect(comments()).toEqual([]);
  });

  it("removes it again, harmlessly, where publish already took it off", async () => {
    published({ pushed: true, pr: PR, requested: true });
    github.issueLabels.set(ISSUE, []);

    await run();

    expect(writes()).toEqual([`workflow removeLabel ${ISSUE} ${IMPLEMENT_LABEL}`]);
    expect(github.issueLabels.get(ISSUE)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it("does nothing after a refusal or a deferral, which the gate said or must not", async () => {
    await run(INPUTS({ REFUSED: "true" }));

    expect(made).toBeUndefined();
  });

  it("writes within its limits", async () => {
    await run(INPUTS(AGENT("failure")));

    expect(asked).toEqual({ comment: 2, removeLabel: 1, addLabel: 1, pushRef: 2 });
  });

  it("writes everything with the workflow's token", async () => {
    published({ pr: PR });

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(made?.writes.every((w) => w.token === "workflow")).toBe(true);
  });
});

/**
 * A stopped run's commits (#270), kept on the issue's rescue ref rather
 * than lost with the agent's runner: never `BRANCH`, no pull request, no
 * review, and no label beyond the failure path's. The comment names the
 * rescue and says re-adding the label resumes from it.
 */
describe("implement:conclude rescues a stopped run's commits to a side branch", () => {
  it.each([
    ["timed out", AGENT("cancelled", { TIMED_OUT: "true" })],
    ["was cancelled", AGENT("cancelled")],
    ["failed", AGENT("failure")],
  ] as const)("pushes the commits of a run that %s to the rescue ref, and nothing else", async (_name, over) => {
    bundled();

    await run(INPUTS(over));

    expect(github.branches.get(RESCUE)).toBe(TIP);
    expect(github.branches.has(BRANCH)).toBe(false);
    expect(made?.writes[0]?.args).toEqual([{ ref: `${RESCUE}`, commit: TIP, lease: { absent: true } }]);
    expect(made?.writes.map((w) => `${w.token} ${w.type}`)[0]).toBe("loop pushRef");
    expect(writes().slice(1)).toEqual(STOPPED_WRITES);
    expect(github.pullRequests.size).toBe(0);
    expect(comment()).toMatch(STOPPED);
    expect(comment()).toContain(`· Its commits so far are saved on \`${RESCUE}\`. To resume from them, add \`agent:implement\`. ${rescueHowTo(RESCUE)}\n`);
    expect(logged).toContain(`Rescued the agent's commits, up to ${TIP}, to ${RESCUE}.`);
  });

  /** #924: a ref has no branch page, so the comment links the rescued commits' diff from the base they build on, where it knows the repository. */
  it("links the rescued commits' diff where it knows the server and the repository", async () => {
    bundled();

    await run(INPUTS(AGENT("failure", { GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "acme/widgets" })));

    expect(comment()).toContain(
      `· Its commits so far are saved on \`${RESCUE}\` ([see them](https://github.com/acme/widgets/compare/${BASE}...${TIP})). To resume from them, add \`agent:implement\`. ` +
        "It is a ref, not a branch, so no workflow runs from it and the branch list does not show it: `git fetch origin refs/agent-rescue/issue-135` fetches it, " +
        "`git ls-remote origin 'refs/agent-rescue/*'` lists every saved rescue, and `git push origin :refs/agent-rescue/issue-135` deletes this one.\n",
    );
  });

  it("names the rescue beside a retry that names something else", async () => {
    bundled();

    await run(INPUTS(UNDECIDED("failure", { REFUSED: "false", GATE_RESULT: "success", AGENT_RESULT: "failure", DOWNLOAD_OUTCOME: "success" })));

    expect(github.branches.get(RESCUE)).toBe(TIP);
    expect(comment()).toContain(`Its commits so far are saved on \`${RESCUE}\``);
  });

  /** A run that resumed from a rescue and stopped again holds everything the rescue held, so its own replaces it. */
  it("overwrites an earlier rescue, leased on its tip as read", async () => {
    const earlier = "c".repeat(40);
    github.branches.set(RESCUE, earlier);
    git = holding({ [TIP]: [BASE, earlier, TIP] });
    bundled();

    await run(INPUTS(AGENT("cancelled", { TIMED_OUT: "true" })));

    expect(made?.writes[0]?.args).toEqual([{ ref: `${RESCUE}`, commit: TIP, lease: { tip: earlier } }]);
    expect(github.branches.get(RESCUE)).toBe(TIP);
  });

  it("fetches nothing where the runner set nothing aside", async () => {
    github.branches.set(RESCUE, "c".repeat(40));
    git = holding({ [TIP]: [BASE, "c".repeat(40), TIP] });
    bundled();

    await run(INPUTS(AGENT("failure")));

    expect(fetched).toEqual([]);
    expect(made?.writes.filter((w) => w.type === "pushRef")).toHaveLength(1);
  });

  it("saves nothing, and says nothing of a rescue, where the run had no commits ahead of the base", async () => {
    await run(INPUTS(AGENT("cancelled", { TIMED_OUT: "true" })));

    expect(github.branches.has(RESCUE)).toBe(false);
    expect(writes()).toEqual(STOPPED_WRITES);
    expect(comment()).toContain(`· ${RETRY}\n`);
    expect(logged).toContain("No commits ahead of the base this run started from, so there is nothing to rescue.");
  });

  it("saves nothing where publish pushed the branch before it stopped", async () => {
    bundled();
    published({ pushed: true, head: TIP });

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    expect(github.branches.has(RESCUE)).toBe(false);
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("saves nothing on a run that finished", async () => {
    bundled();

    await run();

    expect(github.branches.has(RESCUE)).toBe(false);
  });

  it("says the commits were not saved, and why, where the loop's token was not minted", async () => {
    bundled();

    await run(INPUTS(AGENT("cancelled", { TIMED_OUT: "true", MINT_OUTCOME: "failure", LOOP_TOKEN: "", LOOP_TOKEN_SOURCE: "" })));

    expect(github.branches.has(RESCUE)).toBe(false);
    expect(writes().filter((w) => w.startsWith("loop"))).toEqual([]);
    expect(comment()).toContain(
      `· ${RETRY} Its commits were not saved on \`${RESCUE}\`: the loop's token was not minted, so there was nothing to push them with.\n`,
    );
  });

  /**
   * Every way a stopped run's commits go unsaved is said in the comment, with
   * why (#270), never the plain retry, which would read as though there were
   * none: a bundle that fails a check (the service's checkout missing among
   * them, since the check reads it), a rescue whose tip cannot be read, a push
   * GitHub refuses, a bundle step that failed, and a hand-over that could not
   * be fetched.
   */
  const unsaved = (why: string): string => `· ${RETRY} Its commits were not saved on \`${RESCUE}\`: ${why}\n`;
  const UNCHECKED = unsaved("they could not be checked against `main` before the push, and the workflow run's log says why.");

  it("says the commits were not saved, and why, where they do not build on the base the run started from", async () => {
    git = holding({ [TIP]: [TIP] });
    bundled();

    await run(INPUTS(AGENT("failure")));

    expect(github.branches.has(RESCUE)).toBe(false);
    expect(warnings()).toContain("::warning::The agent's commits don't build on `main` as this run found it, so nothing was rescued.");
    expect(comment()).toContain(UNCHECKED);
  });

  /** #890: a secret is its own reason, never the ancestry one, and its value is in no comment and no log. */
  it("says the commits were not saved because they hold what reads as a secret, naming where and never the value", async () => {
    const secret = REAL[5]?.[1] ?? "";
    git = fakeGit({
      bundles: { [bundlePath()]: [{ ref: `refs/heads/${BRANCH}`, commit: TIP }] },
      history: { [TIP]: [BASE, TIP] },
      commits: { [TIP]: [{ sha: TIP, message: "wip\n", added: [{ path: "config.ts", lines: [{ line: 3, text: `key: "${secret}",` }] }] }] },
    });
    bundled();

    await run(INPUTS(AGENT("failure")));

    expect(github.branches.has(RESCUE)).toBe(false);
    expect(writes().filter((w) => w.includes("pushRef"))).toEqual([]);
    expect(comment()).toContain(
      unsaved(
        `they hold what reads as a credential, AWS access key ID (\`config.ts\` line 3, commit ${TIP.slice(0, 7)}), so they were pushed nowhere. The value is not repeated here: remove it, and revoke it if it is real.`,
      ),
    );
    expect(comment()).not.toContain(UNCHECKED);
    expect([...comments(), ...logged].join("\n")).not.toContain(secret);
  });

  it("says the commits were not saved, and why, where the bundle holds another branch", async () => {
    git = holding(undefined, [{ ref: "refs/heads/main", commit: TIP }]);
    bundled();

    await run(INPUTS(AGENT("failure")));

    expect(github.branches.has(RESCUE)).toBe(false);
    expect(comment()).toContain(UNCHECKED);
  });

  it("says the commits were not saved, and why, where the bundle cannot be read in the checkout", async () => {
    git = fakeGit({ bundles: {}, history: {} });
    bundled();

    await run(INPUTS(AGENT("failure")));

    expect(github.branches.has(RESCUE)).toBe(false);
    expect(comment()).toContain(UNCHECKED);
  });

  it("says the commits were not saved, and why, where the rescue's tip cannot be read", async () => {
    tipFails = true;
    bundled();

    await run(INPUTS(AGENT("failure")));

    expect(writes().filter((w) => w.startsWith("loop"))).toEqual([]);
    expect(warnings()[0]).toMatch(/^::warning::Could not read refs\/agent-rescue\/issue-135, so the agent's commits were not saved there: /);
    expect(comment()).toContain(
      unsaved("GitHub would not say whether the rescue ref already holds commits, so pushing could have overwritten them."),
    );
  });

  it("warns, still comments and blocks, and says the commits were not saved, where the rescue push fails", async () => {
    github.fails = (write) => write.type === "pushRef";
    bundled();

    await run(INPUTS(AGENT("failure")));

    expect(github.branches.has(RESCUE)).toBe(false);
    expect(writes().slice(1)).toEqual(STOPPED_WRITES);
    expect(warnings()[0]).toMatch(/^::warning::Could not push the agent's commits to refs\/agent-rescue\/issue-135, so nothing was rescued\./);
    expect(comment()).toContain(unsaved("GitHub refused the push, and the workflow run's log says why."));
  });

  it("says the commits were not saved, and why, where implement:bundle failed", async () => {
    put("bundle", "failure_reason.txt", "Couldn't bundle the agent's commits.");

    await run(INPUTS(AGENT("failure")));

    expect(writes()).toEqual(STOPPED_WRITES);
    expect(comment()).toContain(unsaved("the agent's job could not bundle them, and the workflow run's log says why."));
  });

  /**
   * A bundle step ended before it wrote anything (#270): stopped at its own
   * limit on the service, or in a cancel on Actions, or failed before the
   * command could write its reason. No file is then unknown, not no commits.
   */
  it.each([
    ["was stopped", "cancelled", "the agent's job was stopped before it finished bundling them, and the workflow run's log says why."],
    ["failed without a reason", "failure", "the agent's job could not bundle them, and the workflow run's log says why."],
  ] as const)("says the commits were not saved, and why, where the bundle step %s before it wrote anything", async (_name, outcome, why) => {
    await run(INPUTS(AGENT("cancelled", { BUNDLE_OUTCOME: outcome })));

    expect(writes()).toEqual(STOPPED_WRITES);
    expect(comment()).toContain(unsaved(why));
    expect(logged).not.toContain("No commits ahead of the base this run started from, so there is nothing to rescue.");
  });

  it("reads no bundle as no commits where the bundle step succeeded", async () => {
    await run(INPUTS(AGENT("failure", { BUNDLE_OUTCOME: "success" })));

    expect(comment()).toContain(`· ${RETRY}\n`);
  });

  it("says the commits were not saved, and why, where the hand-over could not be fetched", async () => {
    await run(INPUTS(AGENT("failure", { DOWNLOAD_OUTCOME: "failure" })));

    expect(writes()).toEqual(STOPPED_WRITES);
    expect(comment()).toContain(unsaved("what the agent's job handed over could not be fetched, so there were none to push."));
  });
});

/**
 * A rescue the runner set aside because the base moved since it was saved
 * (#270), said on the issue however the run ended, so work nobody built on is
 * not dropped silently.
 */
describe("implement:conclude says a rescue was set aside", () => {
  const note = ignoredNote(IMPLEMENT_LABEL, RESCUE, "`main`");

  it("on the issue, first, on a run that finished", async () => {
    put("runner", "rescue_ignored.json", { branch: RESCUE, movedPast: "c".repeat(40) });

    await run();

    expect(comments()).toEqual([note]);
    expect(note).toBe(
      `**\`agent:implement\` started fresh:** An earlier run saved its unfinished commits on \`${RESCUE}\`, but \`main\` has moved since, so this run did not build on them. The rescue is deleted once a run succeeds.\n`,
    );
    expect(writes()).toEqual([`workflow comment ${ISSUE}`, `workflow removeLabel ${ISSUE} ${IMPLEMENT_LABEL}`]);
  });

  it("before the failure comment, on a run that stopped", async () => {
    put("runner", "rescue_ignored.json", { branch: RESCUE, movedPast: "c".repeat(40) });

    await run(INPUTS(AGENT("failure")));

    expect(comments()[0]).toBe(note);
    expect(writes()).toEqual([`workflow comment ${ISSUE}`, ...STOPPED_WRITES]);
  });

  /** #578: the set-aside commits are not in the run's own, so overwriting the rescue would leave them on no branch. */
  describe("and keeps it on a branch of its own before a stopped run's commits replace it", () => {
    const EARLIER = "c".repeat(40);
    const SIDE = `${RESCUE}-set-aside-ccccccc`;
    beforeEach(() => {
      github.branches.set(RESCUE, EARLIER);
      put("runner", "rescue_ignored.json", { branch: RESCUE, movedPast: EARLIER });
      bundled();
    });

    it("pushes the set-aside tip to the side branch, then the run's commits over the rescue, and names both", async () => {
      await run(INPUTS(AGENT("failure")));

      expect(fetched).toEqual([`${RESCUE} refs/set-aside/${RESCUE.slice("refs/agent-rescue/".length)}`]);
      expect(made?.writes.filter((w) => w.type === "pushRef").map((w) => [w.token, ...w.args])).toEqual([
        ["loop", { ref: `${SIDE}`, commit: EARLIER, lease: { absent: true } }],
        ["loop", { ref: `${RESCUE}`, commit: TIP, lease: { tip: EARLIER } }],
      ]);
      expect(github.branches.get(SIDE)).toBe(EARLIER);
      expect(github.branches.get(RESCUE)).toBe(TIP);
      expect(comment()).toMatch(STOPPED);
      expect(comment()).toContain(
        `· Its commits so far are saved on \`${RESCUE}\`. To resume from them, add \`agent:implement\`. ` +
          `The earlier commits it set aside are kept on \`${SIDE}\`, which nothing resumes from; delete it with \`git push origin :${SIDE}\` once you are done with them. ${rescueHowTo(RESCUE)}\n`,
      );
    });

    it("leaves the rescue as it was, and says the run's commits went unsaved, where the side branch cannot be pushed", async () => {
      github.branches.set(SIDE, "e".repeat(40));

      await run(INPUTS(AGENT("failure")));

      expect(github.branches.get(RESCUE)).toBe(EARLIER);
      expect(github.branches.get(SIDE)).toBe("e".repeat(40));
      expect(comment()).toMatch(STOPPED);
      expect(comment()).toContain(
        `· ${RETRY} Its commits were not saved on \`${RESCUE}\`: the earlier commits this run set aside there could not be kept on \`${SIDE}\` first, ` +
          "so the rescue was left as it was rather than lose them. GitHub refused the push, and the workflow run's log says why.\n",
      );
    });

    it("names the side branch where the set-aside commits were kept but the run's own push was then refused (#773)", async () => {
      let pushes = 0;
      github.fails = (write) => write.type === "pushRef" && ++pushes === 2;

      await run(INPUTS(AGENT("failure")));

      expect(github.branches.get(SIDE)).toBe(EARLIER);
      expect(github.branches.get(RESCUE)).toBe(EARLIER);
      expect(comment()).toMatch(STOPPED);
      expect(comment()).toContain(
        `· ${RETRY} Its commits were not saved on \`${RESCUE}\`: GitHub refused the push, and the workflow run's log says why. ` +
          `The earlier commits this run set aside there are kept on \`${SIDE}\`; delete it with \`git push origin :${SIDE}\` once you are done with them.\n`,
      );
    });

    it("leaves the rescue as it was where it moved since the runner set it aside", async () => {
      const moved = "f".repeat(40);
      github.branches.set(RESCUE, moved);

      await run(INPUTS(AGENT("failure")));

      expect(github.branches.get(RESCUE)).toBe(moved);
      expect(github.branches.has(SIDE)).toBe(false);
      expect(comment()).toContain(`The rescue moved since this run set it aside, to ${moved}.\n`);
    });
  });

  it("skips a note naming another branch, and still gives the runner's reason", async () => {
    put("runner", "rescue_ignored.json", { branch: "refs/agent-rescue/issue-1", movedPast: "c".repeat(40) });
    put("runner", "failure_reason.txt", "The runner wrote this.");

    await run(INPUTS(AGENT("failure")));

    expect(comments()).toHaveLength(1);
    expect(comment()).toContain("The runner wrote this.");
  });
});

describe("implement:conclude ends a run the plan's usage limit stopped (#635)", () => {
  const LIMIT = "claude-code exited with code 1: You've hit your session limit · resets 11am (UTC)";
  const SERVICE = { ORCHESTRATOR: "service", AGENT_LOOP_LOGINS: "loop-app[bot]" } as const;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T22:00:00Z"));
    github.discussion.set(ISSUE, []);
    github.labelled.set(ISSUE, [{ label: IMPLEMENT_LABEL, at: "2026-11-01T21:00:00Z" }]);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("on the service, says it will resume after the reset, the next day's, and leaves agent:implement on and nothing blocked", async () => {
    put("runner", "failure_reason.txt", LIMIT);

    await run(INPUTS(AGENT("failure", SERVICE)));

    expect(comment()).toMatch(/^\*\*`agent:implement` is waiting:\*\* It hit the plan's usage limit, and will resume after 2026-11-02 11:00 UTC\./);
    expect(writes()).toEqual([`workflow comment ${ISSUE}`]);
    expect(github.issueLabels.get(ISSUE)).toEqual([IMPLEMENT_LABEL]);
  });

  it("on the service, reads the CLI's 5-hour wording as the same ending (#739)", async () => {
    put("runner", "failure_reason.txt", "Claude-code exited with code 1: You've hit your 5-hour limit · resets 6:50pm (UTC).");

    await run(INPUTS(AGENT("failure", SERVICE)));

    expect(comment()).toMatch(/^\*\*`agent:implement` is waiting:\*\* It hit the plan's usage limit, and will resume after 2026-11-02 18:50 UTC\./);
    expect(writes()).toEqual([`workflow comment ${ISSUE}`]);
    expect(github.issueLabels.get(ISSUE)).toEqual([IMPLEMENT_LABEL]);
  });

  it("on Actions, gives the reset time and says to add the label after it", async () => {
    put("runner", "failure_reason.txt", LIMIT);

    await run(INPUTS(AGENT("failure")));

    expect(comment()).toContain("It hit the plan's usage limit, which resets at 2026-11-02 11:00 UTC.");
    expect(comment()).toContain(`[Workflow run](${RUN_URL}) · To run it again, add \`agent:implement\` after 2026-11-02 11:00 UTC.`);
    expect(writes()).toEqual(STOPPED_WRITES);
    expect(github.issueLabels.get(ISSUE)).toEqual([BLOCKED_LABEL]);
  });

  it("ends a second stop as any other, where the issue already resumed since a person last added the label", async () => {
    put("runner", "failure_reason.txt", LIMIT);
    github.discussion.set(ISSUE, [
      { body: "<!-- agent:resume-after 2026-11-01T11:00:00.000Z stopped 2026-11-01T21:30:00.000Z -->", author: "loop-app[bot]", association: "NONE" },
    ]);

    await run(INPUTS(AGENT("failure", SERVICE)));

    expect(comment()).toMatch(STOPPED);
    expect(comment()).toContain(RETRY);
    expect(writes()).toEqual(STOPPED_WRITES);
  });

  it("ends a gate that never decided as before, whatever its reason says", async () => {
    await run(INPUTS(UNDECIDED("failure", { GATE_REASON: LIMIT, ...SERVICE })));

    expect(comment()).toContain(UNDECIDED_RETRY);
    expect(writes()).toEqual(UNDECIDED_WRITES);
  });
});

/**
 * #903: a protected change publish staged for approval is shown under the
 * reason: each protected file with its line counts, the diff where it is
 * small, the compare link, how to approve, and the marker the gate reads.
 */
describe("implement:conclude shows a staged protected change", () => {
  const STAGED = `refs/agent-staged/issue-${ISSUE}`;
  const staging = (over: Record<string, unknown> = {}): void => {
    bundled();
    put("publish", "published.json", {
      pushed: false,
      requested: false,
      staged: { sha: TIP, ref: STAGED, files: [{ path: ".github/workflows/agent-issue.yml", added: 1, removed: 1 }], diff: "-uses: x@1\n+uses: x@2\n", ...over },
    });
    put("publish", "failure_reason.txt", "The agent's commits change protected paths, `.github/workflows/agent-issue.yml`, so nothing was pushed. The change is staged for approval, as said below.");
  };
  const stopped = () => INPUTS({ PUBLISH_OUTCOME: "failure", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "acme/widgets" });

  it("lists the file with its counts, shows the diff, links the compare view, says how to approve, and ends in the marker", async () => {
    staging();

    await run(stopped());

    const body = comment();
    expect(body).toMatch(/^\*\*`agent:implement` stopped:\*\* Nothing was pushed: the change waits for a maintainer's approval, as said below\./);
    expect(body).toContain("<!-- agent:staged-section -->\nThe agent's commits change protected paths, `.github/workflows/agent-issue.yml`, so nothing was pushed.");
    expect(body).toContain(`**The change is staged for your approval** as commit \`${TIP.slice(0, 7)}\` on \`${STAGED}\` ([compare](https://github.com/acme/widgets/compare/${BASE}...${TIP})).`);
    expect(body).toContain("| `.github/workflows/agent-issue.yml` | +1 | -1 |");
    expect(body).toContain("```diff\n-uses: x@1\n+uses: x@2\n```");
    expect(body).toContain(
      `**To approve it**, add \`agent:allow-protected\`, then \`agent:implement\`. That pushes exactly commit \`${TIP.slice(0, 7)}\` and runs no agent, then opens the draft pull request and asks for its review`,
    );
    expect(body.trimEnd().endsWith(`<!-- agent:staged ${TIP} -->`)).toBe(true);
    expect(writes().slice(-2)).toEqual([`workflow removeLabel ${ISSUE} ${IMPLEMENT_LABEL}`, `workflow addLabel ${ISSUE} agent:blocked`]);
  });

  /** #903: the agent never hears of protected paths, so what it is later handed of this comment names none. */
  it("leaves nothing naming a protected path or the label outside the section an agent is never handed", async () => {
    staging();

    await run(stopped());

    const handed = withoutStagedSection(comment());
    expect(handed).toMatch(/^\*\*`agent:implement` stopped:\*\* Nothing was pushed/);
    expect(handed).toContain("[Workflow run]");
    for (const named of [".github/", ".claude", "protected", "allow-protected", "agent-staged"]) expect(handed, named).not.toContain(named);
  });

  it("says where the diff is too long to show, and which earlier staging it replaced", async () => {
    staging({ diff: undefined, replaced: "e".repeat(40) });

    await run(stopped());

    expect(comment()).toContain("The protected part of the diff is too long to show here; the compare link shows it.");
    expect(comment()).toContain("It replaces commit `eeeeeee`, which an earlier run staged there: an approval pushes only this one.");
  });

  it("fences a diff holding backticks so none of it closes the fence", async () => {
    staging({ diff: "+run: echo ```x```\n" });

    await run(stopped());

    expect(comment()).toContain("````diff\n+run: echo ```x```\n````");
  });

  // GitHub mishandles a fence of 256 backticks or more (#835).
  it("caps a diff's run of backticks, so its fence stays at most one longer than the cap", async () => {
    staging({ diff: `+${"`".repeat(300)}\n` });

    await run(stopped());

    const fence = "`".repeat(MAX_BACKTICK_RUN + 1);
    expect(comment()).toContain(`${fence}diff\n+${"`".repeat(MAX_BACKTICK_RUN)} (100 more backticks removed)\n${fence}`);
    expect(Math.max(...[...comment().matchAll(/`+/g)].map(([found]) => found.length))).toBe(MAX_BACKTICK_RUN + 1);
  });

  it("refuses a staged record naming another item's ref, posting the reason without it", async () => {
    staging({ ref: "refs/agent-staged/issue-99" });

    await run(stopped());

    expect(comment()).not.toContain("agent:staged");
    expect(warnings().some((line) => line.includes("published.json"))).toBe(true);
  });
});

/** #903: an approval runs no agent and downloads nothing, so its skipped agent's job and download are how it goes well. */
describe("implement:conclude after an approval", () => {
  it("ends a finished approval as finished: agent:implement off, nothing posted", async () => {
    await run(INPUTS({ APPROVED: TIP, AGENT_RESULT: "skipped", DOWNLOAD_OUTCOME: "skipped", BUNDLE_OUTCOME: "skipped" }));

    expect(comments()).toEqual([]);
    expect(writes()).toEqual([`workflow removeLabel ${ISSUE} ${IMPLEMENT_LABEL}`]);
  });

  it("ends an approval publish refused as stopped, with publish's reason, and rescues nothing", async () => {
    put("publish", "failure_reason.txt", "`refs/agent-staged/issue-12` holds commit `eeeeeee`, not `ddddddd`, the one approved, so nothing was pushed.");

    await run(INPUTS({ APPROVED: TIP, AGENT_RESULT: "skipped", DOWNLOAD_OUTCOME: "skipped", BUNDLE_OUTCOME: "skipped", PUBLISH_OUTCOME: "failure" }));

    expect(comment()).toMatch(/^\*\*`agent:implement` stopped:\*\* `refs\/agent-staged\/issue-12` holds commit `eeeeeee`/);
    expect(writes().some((write) => write.includes("pushRef"))).toBe(false);
  });
});

/**
 * #931: a protected change that could not be staged either. The opening, the
 * part a later agent is handed, says only that a change was refused; the
 * paths, the staged ref and the label go below it, in the section
 * `withoutStagedSection` cuts out.
 */
describe("implement:conclude on a protected change that could not be staged", () => {
  const PATHS = [".github/workflows/agent-issue.yml", ".github/actions/setup/action.yml", ".claude/settings.json"];

  it("names no protected path, the staged ref or the label in what an agent is handed, and every path below it", async () => {
    bundled();
    put("publish", "published.json", { pushed: false, requested: false });
    put(
      "publish",
      "failure_reason.txt",
      `${UNSTAGED_STOP} The agent's commits change protected paths, ${PATHS.map((p) => `\`${p}\``).join(", ")}, so nothing was pushed. It could not be staged for approval either: GitHub refused the push to \`refs/agent-staged/issue-${ISSUE}\`.`,
    );

    await run(INPUTS({ PUBLISH_OUTCOME: "failure" }));

    const body = comment();
    expect(body).toMatch(/^\*\*`agent:implement` stopped:\*\* Nothing was pushed: the agent's commits make a change only a maintainer can allow/);
    for (const path of PATHS) expect(body, path).toContain(path);
    const handed = withoutStagedSection(body);
    expect(handed).toContain("[Workflow run]");
    for (const named of [...PATHS, ".github/", ".claude", "protected", "allow-protected", "agent-staged"]) expect(handed, named).not.toContain(named);
  });
});

/** #903: a later run on the item that stops saves its rescue, and leaves a staged change and its commit untouched. */
describe("implement:conclude leaves a staged change alone", () => {
  it("rescues a stopped run's commits on the rescue ref, never on the staged ref", async () => {
    const staged = `refs/agent-staged/issue-${ISSUE}`;
    const shown = "e".repeat(40);
    github.branches.set(staged, shown);
    bundled();

    await run(INPUTS({ AGENT_RESULT: "failure", PUBLISH_OUTCOME: "skipped" }));

    expect(github.branches.get(RESCUE)).toBe(TIP);
    expect(github.branches.get(staged)).toBe(shown);
  });
});
