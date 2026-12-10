import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { SANDBOX_WORKTREE } from "../engine/bwrap-args.js";
import { COMMANDS, RUNNERS, type Command, type Runner } from "../shared/contract.js";
import type { HostEnvironment } from "../shared/env.js";
import { sandboxRefusal } from "../shared/sandbox.js";
import { branchIssue, fixRescueRef, IMPLEMENT_LABEL, issueRescueRef, PRD_BRANCH_PREFIX, prdRescueRef, SERVICE_ORCHESTRATOR } from "../shared/record.js";
import { usageLimitReset } from "../shared/usage-limit.js";
import type { DoorRequest, DoorResponse } from "./dispatcher.js";
import {
  briefOutcome,
  FOLLOW_UPS_MINUTES,
  PHASES_MAX,
  fixTimeLimit,
  MERGE_MINUTES,
  SETUP_CHECK_REPORT_MINUTES,
  HELD_REQUEST_MAX_AGE_MINUTES,
  HELD_REQUEST_MAX_SKEW_MINUTES,
  heldOf,
  parseHeldRequest,
  parseJob,
  reviewTimeLimit,
  SIGNATURE_HEADER,
  verifySignature,
  type EndedNotice,
  type FixJob,
  type FollowUpsJob,
  type HeldJobDetail,
  type HeldReply,
  type HeldState,
  type JobOutcome,
  type LaneSummary,
  type PhaseOutcome,
  type ImplementJob,
  type JobKind,
  type ImplementPrdJob,
  type Job,
  type MergeJob,
  type ReviewJob,
  type SetupCheckJob,
  type TokenKind,
  type UpdateBranchJob,
} from "./job.js";

/**
 * The service orchestrator's worker (#457): it receives jobs from the
 * dispatcher and runs each the way its workflow's reusable does, by running
 * the same subcommands in the same order, each told what the reusable tells
 * it: one run function per job kind, built from shared phase primitives. It writes nothing to the record and spells no record string: every
 * write is a command's. What it reads between them is the hand-over the
 * reusable's glue steps read, `gate.json`, `budget.json`, `verdict.json` and
 * `ended.json`, copied across as they are; where a phase is not started, the
 * reason, as `failure_reason.txt` in the directory it would have written.
 *
 * Its decisions are here, over edges it is handed: the dispatcher's token
 * door, the launcher that starts a subcommand, git, and the host. `serve.ts`
 * puts them behind HTTP, over the live ones in `worker-live.ts`.
 */

/** A subcommand the worker starts. */
export type Subcommand = Runner | Command;

/**
 * One subcommand to start: its name, its whole environment, where it runs,
 * the file its output goes to, and the signal its time limit aborts, on which
 * it is ended.
 */
export interface Launch {
  readonly subcommand: Subcommand;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly log: string;
  readonly signal: AbortSignal;
}

/**
 * Starts a subcommand of the worker's own package, and answers with its exit
 * code once it has ended, which it is made to where `signal` aborts.
 */
export type Launcher = (launch: Launch) => Promise<number>;

/** The checkout a job runs in. */
export interface Git {
  /**
   * Check `sha` out in `dir`, a directory that does not exist yet, as the
   * local branch `branch`, with `baseRef` fetched as a local branch of the
   * same name beside it, every tag of `repo` fetched too, as `fetch-depth: 0`
   * fetches them on Actions, and `committer` the name commits made there are
   * made under. `sha` is a commit, or a branch of `repo` by its name, where
   * a run checks a branch out at whatever commit it is at, as
   * `actions/checkout` checks out a `ref:`. `token` reads `repo`, and is passed with each command that
   * needs it, never stored in the checkout's configuration.
   */
  checkout(options: {
    readonly dir: string;
    readonly repo: string;
    readonly branch: string;
    readonly sha: string;
    readonly baseRef: string;
    readonly token: string;
    /** The login the agent's commits are made as: the App's. */
    readonly committer: string;
    /** Aborted at the job's time limit, which ends the checkout. */
    readonly signal: AbortSignal;
  }): Promise<void>;
}

/**
 * One script to run in the sandbox: the repository's setup, in the checkout.
 * Nothing in it is a token, and nothing of the worker's environment reaches
 * the sandbox but what the sandbox's own settings give it.
 */
export interface SandboxRun {
  /**
   * The script, which reaches the sandbox's shell through its environment, as
   * `variable`, and is never spliced into a command line.
   */
  readonly script: string;
  /**
   * The environment variable the script reaches the sandbox's shell as: a
   * repository variable, `AGENT_SETUP`, the repository's setup, or
   * `AGENT_VERIFY`, its verify command, which a setup check runs after it
   * (#821); or `AGENT_TOOLCHAIN`, the worker's own script installing what the
   * repository's `mise.toml` asks for (#822).
   */
  readonly variable: SandboxScript;
  /**
   * More of the sandbox's environment, set beside the script: the toolchain's
   * mise settings. None of it is a token.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** The host directory bound read-write: the checkout. */
  readonly dir: string;
  /**
   * Where the checkout is seen inside the sandbox, and the script's working
   * directory: where the agent will work, so a path setup records still
   * holds there (#526). The agent's working path with `AGENT_SANDBOX=bwrap`,
   * and `dir` itself with `none`, where the agent works in the checkout.
   */
  readonly at: string;
  /** Host directories bound read-only at the same path inside: the toolchain. */
  readonly roBinds: readonly string[];
  /** `PATH` inside the sandbox. */
  readonly path: string;
  /**
   * The proxy every request from the sandbox leaves through, and its only way
   * out: the sandbox's network is its own, as the agent's is (#537). Absent is
   * none, possible only with `AGENT_SANDBOX=none`, and the one case whose
   * network is the host's, with no proxy variables.
   */
  readonly proxy?: string;
  /** The file its output goes to. */
  readonly log: string;
  /** Aborted at its time limit, which ends the sandbox and everything in it. */
  readonly signal: AbortSignal;
}

/** The repository variables the worker runs in the sandbox, each as the script of its own phase. */
export type SandboxVariable = "AGENT_SETUP" | "AGENT_VERIFY";

/**
 * The variable the toolchain phase's script reaches the sandbox's shell as
 * (#822): the worker's own script, not a repository variable.
 */
export const TOOLCHAIN_VARIABLE = "AGENT_TOOLCHAIN";

/** Every variable a script reaches the sandbox's shell as. */
export type SandboxScript = SandboxVariable | typeof TOOLCHAIN_VARIABLE;

/**
 * Runs a script in the bwrap sandbox, never on the worker's host, and answers
 * with its exit code once it has ended, which it is made to where `signal`
 * aborts. Throws where the sandbox could not be started.
 */
export type Sandbox = (run: SandboxRun) => Promise<number>;

/** Asks the dispatcher for a token for one phase of this job. Throws, with the dispatcher's reason, where none is granted. */
export type TokenSource = (kind: TokenKind) => Promise<string>;

export interface JobEdges {
  readonly token: TokenSource;
  readonly launch: Launcher;
  readonly git: Git;
  /** Where the repository's setup runs: the bwrap sandbox, whatever `AGENT_SANDBOX` says of the agent's. */
  readonly sandbox: Sandbox;
  /**
   * The worker's own `PATH`, `HOME` and `LANG`, and its proxy where it has one
   * (`hostEnvironment`): the only part of its environment a subcommand gets.
   */
  readonly host: HostEnvironment;
  /**
   * What the runner is handed from the worker's settings: the agent's token
   * and the sandbox's four inputs, the CLI's prefix already in them.
   */
  readonly agent: Readonly<Record<string, string>>;
  /** Where the worker's own `claude` is, put first on the runner's `PATH` and the agent's, ahead of any toolchain's (#822). */
  readonly cliBin: string;
  /**
   * Where the box's mise is, on the host and so in the sandbox, which sees
   * the host's `/usr`: `BOX_MISE`, where unset, as `install-box.sh` installs
   * it. A test points it elsewhere.
   */
  readonly mise?: string;
  /** The run's own directory, fresh: the checkout, and each subcommand's output directory and log, go under it. */
  readonly runDir: string;
  /** How long a minute of a time limit is, in milliseconds: a minute, but where a test shortens it. */
  readonly minuteMs?: number;
  /**
   * Waits for the worker's agent lane (`lanes`), for a job that runs in the
   * light lane until it would start an agent: an update-branch job whose merge
   * conflicted, before its agent's job. Resolves at once where unset.
   */
  readonly agentLane?: () => Promise<void>;
  /**
   * Told the instant the plan's usage limit resets, where a runner ended on
   * the CLI's usage-limit message (#635): the worker's queue holds its agent
   * lane until then (`lanes`). Nothing is told where unset.
   */
  readonly limited?: (until: Date) => void;
  /**
   * Told each time a phase begins (#882): a subcommand's launch, a
   * checkout, a sandboxed phase (`toolchain`, `setup`, `verify`), and a
   * hand-off's wait for the agent lane (`AGENT_LANE_PHASE`), by its name.
   * Nothing is told where unset.
   */
  readonly onPhase?: (name: string) => void;
  /**
   * Told each time a phase's ending is noted (#882), its outcome redacted and
   * in brief (`briefOutcome`), as the run summary records it. Nothing is told where unset.
   */
  readonly onPhaseEnded?: (phase: PhaseOutcome) => void;
}

/** The phase a hand-off is in while it waits for the agent lane (#882), as `onPhase` names it. */
export const AGENT_LANE_PHASE = "waiting for the agent lane";

/**
 * Each posting command's own time limit, in minutes: the posting job's
 * `timeout-minutes` in `review.yml`. Each command gets the whole of it, so a
 * publish that hangs still leaves conclude its time to say so.
 */
export const POSTING_MINUTES = 10;

/** `review:advance`'s time limit, in minutes: the advance job's `timeout-minutes` in `review.yml`. */
export const ADVANCE_MINUTES = 5;

/** `fix:gate`'s time limit, in minutes: the gate job's `timeout-minutes` in `fix.yml`. */
export const FIX_GATE_MINUTES = 15;

/**
 * `fix:bundle`'s time limit, in minutes. On Actions it runs in the agent's
 * job, `always()`, in the time GitHub gives a cancelled job's last steps; the
 * worker gives it a limit of its own instead, so a round stopped at its time
 * limit still hands its commits over.
 */
export const BUNDLE_MINUTES = 5;

/**
 * The publish phase's checkout and `fix:publish`'s time limit, in minutes,
 * and `fix:conclude`'s, each: the publish job's `timeout-minutes` in
 * `fix.yml`.
 */
export const FIX_POSTING_MINUTES = 15;

/** `update-branch:gate`'s and `update-branch:merge`'s time limit, in minutes, together: the gate job's `timeout-minutes` in `update-branch.yml`. */
export const UPDATE_BRANCH_GATE_MINUTES = 15;

/**
 * The publish phase's checkout and `update-branch:publish`'s time limit, in
 * minutes, and `update-branch:conclude`'s, each: the publish job's
 * `timeout-minutes` in `update-branch.yml`.
 */
export const UPDATE_BRANCH_POSTING_MINUTES = 15;

/** `implement:gate`'s time limit, in minutes: the gate job's `timeout-minutes` in `implement.yml`. */
export const IMPLEMENT_GATE_MINUTES = 10;

/**
 * The publish phase's checkout and `implement:publish`'s time limit, in
 * minutes, and `implement:conclude`'s, each: the publish job's
 * `timeout-minutes` in `implement.yml`.
 */
export const IMPLEMENT_POSTING_MINUTES = 15;

/** `implement-prd:gate`'s time limit, in minutes: the gate job's `timeout-minutes` in `implement-prd.yml`. */
export const IMPLEMENT_PRD_GATE_MINUTES = 10;

/** The catch-up's checkout and `implement-prd:catch-up`'s time limit, in minutes, together: the catch-up job's `timeout-minutes` in `implement-prd.yml`. */
export const CATCH_UP_MINUTES = 10;

/**
 * The publish phase's checkout and `implement-prd:publish`'s time limit, in
 * minutes, and `implement-prd:conclude`'s, each: the publish job's
 * `timeout-minutes` in `implement-prd.yml`.
 */
export const IMPLEMENT_PRD_POSTING_MINUTES = 15;

/**
 * `RUN_URL` on the service, which has no run page: the App's own page, which
 * names the App that ran it, with a fragment naming the job, `#job-<id>`
 * (#604). GitHub ignores the fragment, so the link still opens; the id in it
 * is the one the run's directory under `WORK_DIR/runs` is named for and its
 * `SUMMARY_FILE` holds, which `deploy/box/runs.sh` finds the run by. The id
 * is no credential: a token is minted only for a request signed with the
 * shared secret. The implement, implement-prd and follow-ups commands require
 * it, and link it from the start comment, the pull request's frame, the link
 * on the issue and the failure comment, where Actions links the workflow run.
 * `fix:gate` takes it too, optional, and links it from its start comment
 * (#932). Review, update-branch and the rest of fix take no `RUN_URL`: on the
 * service they post no run link.
 */
export const serviceRunUrl = (appLogin: string, jobId: string): string =>
  `https://github.com/apps/${appLogin.replace(/\[bot\]$/, "")}#job-${encodeURIComponent(jobId)}`;

export const SUMMARY_FILE = "summary.json";

/** What stands in for a token in the run summary and the worker's log. */
export const REDACTED = "[redacted]";

/**
 * `review:collect-checks`'s `SELF_CHECK`. On Actions it is the check run the
 * review job appears under, left out of the wait as not CI. The service has no
 * check of its own on the pull request, so it names the review job's id, which
 * the command leaves out anyway: nothing more is left out of the wait.
 */
export const SERVICE_SELF_CHECK = "review";

/** The setup phase's name, in the summary and the worker's log. */
export const SETUP_PHASE = "setup";

/** The verify phase's name (#821), in the summary and the worker's log: a setup check's, after its setup. */
export const VERIFY_PHASE = "verify";

/**
 * The toolchain phase's name (#822), in the summary and the worker's log:
 * `mise install` from the repository's `mise.toml`, right before its setup.
 */
export const TOOLCHAIN_PHASE = "toolchain";

/**
 * The files at the checkout's root that ask for a toolchain (#822), either
 * one. Without one the toolchain phase is skipped and the job runs on the
 * box's own tools. Once one is there, `mise install` reads whatever else mise
 * reads, `.tool-versions` included.
 */
export const TOOLCHAIN_FILES = ["mise.toml", ".mise.toml"] as const;

/**
 * The folder in the checkout the toolchain is installed into, mise's data
 * directory (#822). Git ignores it, through the checkout's
 * `.git/info/exclude`, before mise runs, so nothing committed or pushed can
 * carry it, and it goes with the checkout, so nothing is kept between jobs
 * (ADR 0012). The checkout is seen at the agent's path, so the paths an
 * install records still hold for the agent.
 */
export const TOOLCHAIN_DIR = ".agent-toolchain";

/** The file in `TOOLCHAIN_DIR` the toolchain's script writes `mise bin-paths` to: one directory a line. */
export const TOOLCHAIN_BIN_PATHS = "bin-paths.txt";

/** How long `git check-ignore` on the toolchain folder may take, in milliseconds. */
const GIT_CHECK_MS = 30_000;

/** Where `install-box.sh` installs mise on the box. */
export const BOX_MISE = "/usr/local/bin/mise";

/** Each sandboxed phase, by the variable it runs: its name, and what its reasons call it. */
const SANDBOXED: Readonly<Record<SandboxVariable, { readonly phase: string; readonly what: string }>> = {
  AGENT_SETUP: { phase: SETUP_PHASE, what: "The repository's setup (`AGENT_SETUP`)" },
  AGENT_VERIFY: { phase: VERIFY_PHASE, what: "The repository's verify command (`AGENT_VERIFY`)" },
};

/**
 * The most of a sandboxed step's output's end a setup check hands its report
 * (#821), in characters, past its last lines: it travels in the command's
 * environment, where one variable's size is bounded.
 */
const SANDBOXED_TAIL_CHARACTERS = 6000;

/** How many of its output's last lines a failed setup's reason quotes. */
const SETUP_TAIL_LINES = 20;

/** Every token source a command reads `app` from: the service's tokens are its App's. */
const TOKEN_SOURCE = "app";

/**
 * A subcommand's whole environment, built from its declaration in the
 * contract: every input it declares that `values` has a value for, and the
 * host's `PATH`, `HOME` and `LANG`, with the proxy variables where the worker
 * has a proxy. Nothing else, so nothing of the worker's
 * own environment, its settings or a token another phase holds reaches it
 * unless its declaration names it. An empty value is left out, which every
 * subcommand reads as unset.
 */
export const environmentFor = (
  subcommand: Subcommand,
  values: Readonly<Record<string, string | undefined>>,
  host: HostEnvironment,
): Record<string, string> => {
  const declared = subcommand in RUNNERS ? RUNNERS[subcommand as Runner].inputs : COMMANDS[subcommand as Command].inputs;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(host)) if (value !== undefined) env[name] = value;
  for (const name of Object.keys(declared)) {
    const value = values[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return env;
};

/** The server the service talks to, its only one (`github-app.ts`): the base of every link a command builds. */
export const SERVICE_SERVER_URL = "https://github.com";

/**
 * What every phase is told of where its links point (#972), handed to each
 * command that declares them: the server and the job's repository, which a
 * command links a pull request's files, a compare or a commit under.
 * `GITHUB_RUN_ID` is not among them: there is no Actions run, so
 * `workflowRunUrl` renders no run link rather than a dead one.
 */
const linkBase = (job: Job): Readonly<Record<string, string>> => ({ GITHUB_SERVER_URL: SERVICE_SERVER_URL, GITHUB_REPOSITORY: job.repo });

/** How one phase of a run ended, for the worker's log. */
export interface Phase {
  readonly name: string;
  readonly outcome: string;
}

/** A hand-over's values, every one as a string the way the reusable's `jq` copies them, or none where the file is missing or unreadable. */
const decisions = (dir: string, file: string): Readonly<Record<string, string>> => {
  try {
    const read: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    if (typeof read !== "object" || read === null || Array.isArray(read)) return {};
    return Object.fromEntries(
      Object.entries(read).flatMap(([name, value]) =>
        value === null || typeof value === "object" ? [] : [[name, String(value)] as const],
      ),
    );
  } catch {
    return {};
  }
};

/**
 * The slice a PRD gate's `gate.json` names, its number and title, as the
 * reusable's glue copies them into `sub` and `sub_title`, or none where it
 * names none: `decisions` leaves the nested `slice` out.
 */
const sliceOf = (dir: string): { readonly number?: string; readonly title?: string } => {
  try {
    const read: unknown = JSON.parse(fs.readFileSync(path.join(dir, "gate.json"), "utf8"));
    const slice = typeof read === "object" && read !== null ? (read as { readonly slice?: unknown }).slice : undefined;
    if (typeof slice !== "object" || slice === null) return {};
    const { number, title } = slice as { readonly number?: unknown; readonly title?: unknown };
    return {
      ...(typeof number === "number" ? { number: String(number) } : {}),
      ...(typeof title === "string" ? { title } : {}),
    };
  } catch {
    return {};
  }
};

/** A reason a subcommand wrote, or `undefined` where it wrote none. */
const reason = (dir: string, file: string): string | undefined => {
  try {
    return fs.readFileSync(path.join(dir, file), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
};

/** The last lines of a log, raw, or `""` where it wrote nothing. */
const lastLines = (log: string): string => {
  let text = "";
  try {
    text = fs.readFileSync(log, "utf8").trimEnd();
  } catch {
    // Nothing was written.
  }
  return text === "" ? "" : text.split("\n").slice(-SETUP_TAIL_LINES).join("\n");
};

/** The last lines of a log, as a sentence's continuation, or that it wrote nothing. */
const tail = (lines: string): string => (lines === "" ? "It wrote no output." : `The end of its output:\n\n\`\`\`\n${lines}\n\`\`\``);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Makes git ignore `name`, a folder at the checkout's root, through the
 * checkout's own `.git/info/exclude`, which nothing is ever pushed from, so
 * nothing committed in the checkout can carry it and no diff shows it. A
 * checkout with no `.git` folder has no git to tell.
 */
const excludeFromGit = (checkout: string, name: string): boolean => {
  const git = path.join(checkout, ".git");
  if (fs.lstatSync(git, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
  const exclude = path.join(git, "info", "exclude");
  const line = `/${name}/`;
  let held = "";
  try {
    held = fs.readFileSync(exclude, "utf8");
  } catch {
    // None yet.
  }
  if (held.split("\n").includes(line)) return true;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, `${held === "" || held.endsWith("\n") ? "" : "\n"}${line}\n`);
  return true;
};

/**
 * Whether git, in `checkout`, ignores `name`, a folder at its root: the
 * exclude line does not win against the repository's own `.gitignore`,
 * where `!/<name>/` or `!.*` un-ignores it. Exit 0 is ignored, 1 is not;
 * anything else is thrown, so a caller fails closed on it too.
 */
const gitIgnores = (checkout: string, name: string): boolean => {
  try {
    execFileSync("git", ["-C", checkout, "check-ignore", "-q", `${name}/`], { stdio: "ignore", timeout: GIT_CHECK_MS });
    return true;
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return false;
    throw error;
  }
};

/**
 * The toolchain's `bin` directories, as `mise bin-paths` wrote them into
 * `folder`'s `TOOLCHAIN_BIN_PATHS`, each as the sandbox sees it: only an
 * absolute path inside `inside`, the folder as the sandbox sees it, is kept,
 * since what mise wrote passed through the repository's install hooks first.
 * None where the file is missing, or is not a plain file.
 */
const binPaths = (folder: string, inside: string): readonly string[] => {
  const file = path.join(folder, TOOLCHAIN_BIN_PATHS);
  if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) return [];
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) return [];
  const kept = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => path.posix.isAbsolute(line) && !line.includes(":") && path.posix.normalize(line).startsWith(`${inside}/`))
    .map((line) => path.posix.normalize(line).replace(/\/$/, ""));
  return [...new Set(kept)];
};

/** How a subcommand a run started ended, and the output directory it wrote into. */
interface Ran {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly dir: string;
}

/** How the repository's setup ended: skipped and succeeded are both `ok`. */
export interface SetupRan {
  readonly ok: boolean;
  readonly timedOut: boolean;
  /** Where it failed, the sentence a person can act on: its exit status and the end of its output. */
  readonly failureReason?: string;
}

/**
 * How a script run in the sandbox ended, as a setup check reports it (#821):
 * passed, failed, timed out, or skipped where its variable is unset. A failure
 * carries its exit code where it ran, and `output`, the end of what it wrote,
 * raw and redacted, or why it could not be started; `failureReason` is the
 * sentence the other kinds hand on.
 */
export interface SandboxedRan {
  readonly result: "passed" | "failed" | "timed-out" | "unset";
  readonly exit?: number;
  readonly output?: string;
  readonly failureReason?: string;
}

/**
 * How the toolchain phase ended (#822), as a setup check reports it: passed,
 * failed, timed out, or skipped where the checkout has no `mise.toml`. A
 * failure carries what `SandboxedRan`'s does.
 */
export interface ToolchainRan {
  readonly result: "passed" | "failed" | "timed-out" | "skipped";
  readonly exit?: number;
  readonly output?: string;
  readonly failureReason?: string;
}

/**
 * The phase primitives every kind's run function is built from (ADR 0008):
 * each is a step one of the reusables' jobs takes, and a run function says in
 * which order, under which conditions and handed what.
 */
export interface Run {
  /** Records how a phase ended, for the summary and the worker's log. */
  readonly note: (name: string, outcome: string) => void;
  /** A time limit of `minutes` from now: the signal it aborts, and the timer to clear once what it bounds has ended. */
  readonly limit: (minutes: number) => { readonly signal: AbortSignal; readonly clear: () => void };
  /** The fresh output directory `subcommand` writes into, which a command reading its files is pointed at. */
  readonly outputDir: (subcommand: Subcommand) => string;
  /** Where the pull request is checked out. */
  readonly checkout: string;
  /**
   * Asks the dispatcher for a token of `kind`, which the run then redacts
   * wherever it appears. `undefined`, and the refusal noted, where none is granted.
   */
  readonly ask: (kind: TokenKind) => Promise<string | undefined>;
  /**
   * Starts a subcommand in a fresh output directory, with the environment its
   * declaration builds from `values`, and notes how it ended. A launch that
   * throws, or ends at `signal`, is an ending like an exit.
   */
  readonly run: (subcommand: Subcommand, values: Readonly<Record<string, string | undefined>>, cwd: string, signal: AbortSignal) => Promise<Ran>;
  /**
   * Starts a runner as `run` does, handed what the worker's settings give the
   * agent and the sandbox, with the worker's own `claude` first on its `PATH`.
   * After a toolchain was installed (#822), its `bin` directories come next,
   * right after that `claude`, on `AGENT_SANDBOX_PATH`, under `bwrap` alone:
   * with `AGENT_SANDBOX=none` the runner is a host process holding the
   * tokens, so the toolchain stays off its `PATH`, and that is noted.
   */
  readonly runAgent: (runner: Runner, values: Readonly<Record<string, string | undefined>>, cwd: string, signal: AbortSignal) => Promise<Ran>;
  /**
   * Runs the repository's setup, `script`, the job's `AGENT_SETUP`, in the
   * bwrap sandbox, in the checkout, with no token, the sandbox's proxy its
   * only way out where the worker's settings name one, and notes how it
   * ended, as Actions runs a caller's `setup:` in the agent's job. A proxy
   * the relay would not take fails it unstarted, with the reason the worker's
   * start-up check would give under `bwrap`. Empty is skipped, and noted so, as an empty `setup:` is on Actions.
   * A setup that could not start, or exited non-zero, is a failure with its
   * reason; one still running at `signal` is ended with its sandbox.
   *
   * The toolchain phase (#822), `toolchain`, runs first, under the same
   * `signal`, so it shares setup's time limit. Where it failed or timed out,
   * so does this, with its reason, and the setup is not run.
   */
  readonly setup: (script: string, signal: AbortSignal) => Promise<SetupRan>;
  /**
   * The toolchain phase (#822): where the checkout has a `mise.toml` (or
   * `.mise.toml`) at its root, `mise install` in the sandbox as `setup` runs
   * the setup, with mise's data directory `TOOLCHAIN_DIR` in the checkout,
   * which git is first made to ignore, and the checkout trusted for that run
   * alone. Once it passed, the `bin` directories mise reports, those inside
   * `TOOLCHAIN_DIR` alone, come first on the `PATH` of every later sandboxed
   * phase, and right after the worker's own `claude` on the agent's under
   * `bwrap`. A `.gitignore` that un-ignores `TOOLCHAIN_DIR` is refused too.
   * A tree that already has `TOOLCHAIN_DIR` is refused as a failed install,
   * and so is any error preparing for mise or reading what it wrote: none
   * is thrown out of the job. Nothing else of `mise.toml` reaches them.
   * Without one it is noted as skipped and no sandbox is started.
   */
  readonly toolchain: (signal: AbortSignal) => Promise<ToolchainRan>;
  /**
   * Runs `script`, the job's `variable`, in the sandbox as `setup` runs the
   * setup, and answers how it ended in full, for a setup check's report
   * (#821): its exit code and the end of its output. `setup` is this, for
   * `AGENT_SETUP`, told in brief.
   */
  readonly sandboxed: (variable: SandboxVariable, script: string, signal: AbortSignal) => Promise<SandboxedRan>;
  /**
   * Records that `subcommand` was not started, and why, as the
   * `failure_reason.txt` it would have written, in the directory it would
   * have written it to: so a command reading that directory gives the reason.
   */
  readonly notStarted: (subcommand: Subcommand, why: string) => void;
  /** Writes the run summary, and answers the phases, redacted: the end of every path through a run. */
  readonly done: () => readonly Phase[];
}

/** The tokens among what the runner is handed from the worker's settings, each one a run redacts. */
const agentSecrets = (agent: Readonly<Record<string, string>>): Set<string> =>
  new Set(Object.entries(agent).flatMap(([name, value]) => (name.endsWith("TOKEN") && value !== "" ? [value] : [])));

/** `text` with each of `secrets` replaced by `REDACTED`. */
const redacted = (secrets: ReadonlySet<string>, text: string): string => [...secrets].reduce((done, secret) => done.split(secret).join(REDACTED), text);

/**
 * A run of `job` begun: its directories made, and the primitives its kind's
 * run function is built from.
 *
 * **The run leaves a summary**, `SUMMARY_FILE` in the run's directory: the
 * job, each phase's outcome, and each subcommand's directory, log and
 * environment, with every token it was handed redacted, as are the phases
 * `done` returns.
 */
export const startRun = (job: Job, edges: JobEdges): Run => {
  const phases: Phase[] = [];
  const note = (name: string, outcome: string): void => {
    phases.push({ name, outcome });
    edges.onPhaseEnded?.({ name, outcome: briefOutcome(redact(outcome)) });
  };
  /** What each subcommand, and the setup, was started with, for the run summary. */
  const started: {
    readonly subcommand: Subcommand | typeof TOOLCHAIN_PHASE | typeof SETUP_PHASE | typeof VERIFY_PHASE;
    readonly env: Readonly<Record<string, string>>;
    readonly cwd: string;
    readonly log: string;
  }[] = [];
  /**
   * Every token this run holds, the dispatcher's and the agent's, each
   * replaced wherever it appears in what the run leaves for a person to read.
   */
  const secrets = agentSecrets(edges.agent);
  const redact = (text: string): string => redacted(secrets, text);
  const done = (): readonly Phase[] => {
    const summary = {
      job,
      phases,
      subcommands: started.map((launch) => ({ ...launch, outputDir: launch.env["OUTPUT_DIR"] })),
    };
    fs.writeFileSync(path.join(edges.runDir, SUMMARY_FILE), `${redact(JSON.stringify(summary, null, 2))}\n`);
    return phases.map(({ name, outcome }) => ({ name, outcome: redact(outcome) }));
  };
  const checkout = path.join(edges.runDir, "checkout");
  const outputDir = (name: Subcommand): string => path.join(edges.runDir, "out", name.replace(":", "-"));
  const logs = path.join(edges.runDir, "logs");
  const logFile = (name: Subcommand): string => path.join(logs, `${name.replace(":", "-")}.log`);
  fs.mkdirSync(logs, { recursive: true });

  const minuteMs = edges.minuteMs ?? 60_000;
  const limit = (minutes: number): { readonly signal: AbortSignal; readonly clear: () => void } => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), minutes * minuteMs);
    return { signal: controller.signal, clear: () => clearTimeout(timer) };
  };

  const launch = async (
    subcommand: Subcommand,
    values: Readonly<Record<string, string | undefined>>,
    cwd: string,
    signal: AbortSignal,
    host: HostEnvironment,
  ): Promise<Ran> => {
    const dir = outputDir(subcommand);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const env = environmentFor(subcommand, { ...linkBase(job), ...values, OUTPUT_DIR: dir }, host);
    started.push({ subcommand, env, cwd, log: logFile(subcommand) });
    let code: number;
    try {
      code = await edges.launch({ subcommand, env, cwd, log: logFile(subcommand), signal });
    } catch (error) {
      fs.writeFileSync(path.join(dir, "failure_reason.txt"), `It could not be started: ${message(error)}`);
      code = -1;
    }
    // Ended by its time limit, whatever it exited with, as Actions cancels a
    // step at its job's `timeout-minutes`.
    if (signal.aborted) {
      note(subcommand, "timed out");
      return { ok: false, timedOut: true, dir };
    }
    const why = code === 0 ? undefined : reason(dir, "failure_reason.txt");
    note(subcommand, code === 0 ? "success" : `failure (exit ${code})${why === undefined ? "" : `: ${why}`}`);
    // A runner the plan's usage limit stopped (#635): every agent job after
    // it would stop the same way until the reset, so the queue is told.
    const until = subcommand in RUNNERS ? usageLimitReset(why, new Date()) : undefined;
    if (until !== undefined) {
      note("usage limit", `the plan's usage limit stopped ${subcommand}; it resets at ${until.toISOString()}`);
      edges.limited?.(until);
    }
    return { ok: code === 0, timedOut: false, dir };
  };

  const ask = async (kind: TokenKind): Promise<string | undefined> => {
    try {
      const token = await edges.token(kind);
      if (token !== "") secrets.add(token);
      note(`${kind} token`, "success");
      return token;
    } catch (error) {
      note(`${kind} token`, `failure: ${message(error)}`);
      return undefined;
    }
  };

  /** Where the checkout is seen in the sandbox: the agent's path under `bwrap`, its own under `none`. */
  const at = edges.agent["AGENT_SANDBOX"] === "bwrap" ? SANDBOX_WORKTREE : checkout;
  /**
   * The installed toolchain's `bin` directories, as the sandbox sees them,
   * once the toolchain phase passed (#822): first on every later `PATH`.
   */
  let toolBins: readonly string[] = [];
  const withTools = (pathList: string): string => [...toolBins, pathList].filter((part) => part !== "").join(":");

  /** One script run in the sandbox as a phase of its own, and how it ended. */
  const inSandbox = async (
    step: {
      readonly phase: typeof TOOLCHAIN_PHASE | typeof SETUP_PHASE | typeof VERIFY_PHASE;
      readonly what: string;
      readonly variable: SandboxScript;
      readonly script: string;
      readonly env?: Readonly<Record<string, string>>;
    },
    signal: AbortSignal,
  ): Promise<Omit<SandboxedRan, "result"> & { readonly result: "passed" | "failed" | "timed-out" }> => {
    const { phase, what, variable, script } = step;
    const log = path.join(logs, `${phase}.log`);
    const proxy = edges.agent["AGENT_SANDBOX_PROXY"] ?? "";
    started.push({ subcommand: phase, env: { ...step.env, [variable]: script }, cwd: checkout, log });
    // A proxy is the sandbox's only way out (#537), so one the relay would not
    // take is refused here, by the rule the worker's start-up check reads
    // under `bwrap`: under `none` the worker starts with it, and a sandbox
    // started on it would reach nothing.
    const refused = proxy === "" ? undefined : sandboxRefusal("bwrap", proxy);
    if (refused !== undefined) {
      const failureReason = `${what} could not be started in the sandbox: ${refused}`;
      note(phase, `failure: ${failureReason}`);
      return { result: "failed", output: refused, failureReason };
    }
    let code: number;
    try {
      code = await edges.sandbox({
        script,
        variable,
        ...(step.env === undefined ? {} : { env: step.env }),
        dir: checkout,
        at,
        roBinds: (edges.agent["AGENT_SANDBOX_RO_BINDS"] ?? "").split(":").filter((dir) => dir !== ""),
        path: withTools(edges.agent["AGENT_SANDBOX_PATH"] ?? ""),
        ...(proxy === "" ? {} : { proxy }),
        log,
        signal,
      });
    } catch (error) {
      const failureReason = `${what} could not be started in the sandbox: ${message(error)}`;
      note(phase, `failure: ${failureReason}`);
      return { result: "failed", output: message(error), failureReason };
    }
    if (signal.aborted) {
      note(phase, "timed out");
      return { result: "timed-out" };
    }
    if (code === 0) {
      note(phase, "success");
      return { result: "passed" };
    }
    const lines = redact(lastLines(log));
    note(phase, `failure (exit ${code})`);
    return {
      result: "failed",
      exit: code,
      output: lines.length > SANDBOXED_TAIL_CHARACTERS ? lines.slice(-SANDBOXED_TAIL_CHARACTERS) : lines,
      failureReason: redact(`${what} exited with status ${code}. ${tail(lines)}`),
    };
  };

  const sandboxed = async (variable: SandboxVariable, script: string, signal: AbortSignal): Promise<SandboxedRan> => {
    const { phase, what } = SANDBOXED[variable];
    if (script === "") {
      note(phase, `skipped: ${variable} is unset`);
      return { result: "unset" };
    }
    return inSandbox({ phase: phase as typeof SETUP_PHASE | typeof VERIFY_PHASE, what, variable, script }, signal);
  };

  const toolchain = async (signal: AbortSignal): Promise<ToolchainRan> => {
    const asked = TOOLCHAIN_FILES.find((file) => fs.existsSync(path.join(checkout, file)));
    if (asked === undefined) {
      note(TOOLCHAIN_PHASE, "skipped: the checkout has no mise.toml at its root");
      return { result: "skipped" };
    }
    const what = `The toolchain \`${asked}\` asks for (\`mise install\`)`;
    const mise = edges.mise ?? BOX_MISE;
    if (!fs.existsSync(mise)) {
      const failureReason = `${what} could not be installed: \`${mise}\` is missing from the agent box. Re-run \`install-box.sh\` on the agent box to install mise.`;
      note(TOOLCHAIN_PHASE, `failure: ${failureReason}`);
      return { result: "failed", output: failureReason, failureReason };
    }
    /** A toolchain that did not get as far as mise, or whose result could not be read: failed, with why, never thrown. */
    const refused = (failureReason: string): ToolchainRan => {
      note(TOOLCHAIN_PHASE, `failure: ${failureReason}`);
      return { result: "failed", output: failureReason, failureReason };
    };
    const folder = path.join(checkout, TOOLCHAIN_DIR);
    // The folder is the sandbox's to make, and the host reads it after, so
    // anything the tree put at its name (a file, a link, a folder, anything
    // in one) is refused rather than removed or read: what is tracked there
    // is not hidden by the git exclude, and would be committed beside it.
    let held: boolean;
    let ignored = true;
    try {
      held = fs.lstatSync(folder, { throwIfNoEntry: false }) !== undefined;
      if (!held && excludeFromGit(checkout, TOOLCHAIN_DIR)) ignored = gitIgnores(checkout, TOOLCHAIN_DIR);
    } catch (error) {
      return refused(`${what} could not be prepared: ${message(error)}`);
    }
    if (held) {
      return refused(
        `${what} was not installed: the repository's tree already has \`${TOOLCHAIN_DIR}\`, the folder the worker installs the toolchain into. Remove it from the tree, or rename it, and run again.`,
      );
    }
    if (!ignored) {
      return refused(
        `${what} was not installed: git does not ignore \`${TOOLCHAIN_DIR}/\`, the folder the worker installs the toolchain into, though the checkout's \`.git/info/exclude\` names it, so the repository's \`.gitignore\` un-ignores it (\`!/${TOOLCHAIN_DIR}/\`, or \`!.*\`). Make the \`.gitignore\` leave \`${TOOLCHAIN_DIR}/\` ignored, and run again.`,
      );
    }
    const inside = `${at}/${TOOLCHAIN_DIR}`;
    const quotedMise = `'${mise.replaceAll("'", `'\\''`)}'`;
    const ran = await inSandbox(
      {
        phase: TOOLCHAIN_PHASE,
        what,
        variable: TOOLCHAIN_VARIABLE,
        script: `${quotedMise} install\n${quotedMise} bin-paths > "$MISE_DATA_DIR/${TOOLCHAIN_BIN_PATHS}"`,
        // Colour off, so a failure reason quoting mise carries no escape codes.
        env: { MISE_DATA_DIR: inside, MISE_TRUSTED_CONFIG_PATHS: at, MISE_YES: "1", NO_COLOR: "1" },
      },
      signal,
    );
    if (ran.result !== "passed") return ran;
    try {
      toolBins = binPaths(folder, inside);
    } catch (error) {
      return refused(`${what} installed, but what \`mise bin-paths\` wrote could not be read: ${message(error)}`);
    }
    return ran;
  };

  const setup = async (script: string, signal: AbortSignal): Promise<SetupRan> => {
    const tools = await toolchain(signal);
    if (tools.result === "timed-out" || tools.result === "failed") {
      note(SETUP_PHASE, "not run: the toolchain mise.toml asks for was not installed");
      if (tools.result === "timed-out") return { ok: false, timedOut: true };
      return { ok: false, timedOut: false, ...(tools.failureReason === undefined ? {} : { failureReason: tools.failureReason }) };
    }
    const ran = await sandboxed("AGENT_SETUP", script, signal);
    if (ran.result === "passed" || ran.result === "unset") return { ok: true, timedOut: false };
    if (ran.result === "timed-out") return { ok: false, timedOut: true };
    return { ok: false, timedOut: false, ...(ran.failureReason === undefined ? {} : { failureReason: ran.failureReason }) };
  };

  const notStarted = (subcommand: Subcommand, why: string): void => {
    const dir = outputDir(subcommand);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "failure_reason.txt"), why);
    note(subcommand, `not run: ${why}`);
  };

  return {
    note,
    limit,
    outputDir,
    checkout,
    ask,
    run: (subcommand, values, cwd, signal) => launch(subcommand, values, cwd, signal, edges.host),
    runAgent: (runner, values, cwd, signal) => {
      const sandboxPath = edges.agent["AGENT_SANDBOX_PATH"];
      // Only under `bwrap` does the agent see the toolchain, through
      // `AGENT_SANDBOX_PATH`. With no sandbox the runner is a host process
      // holding `GH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` that runs `git` by its
      // bare name, so a `git` an install hook put in the toolchain's `bin`
      // would run outside bwrap with both: there the toolchain reaches the
      // setup and the verify command alone, which always run in bwrap.
      // The worker's own `claude` stays first, ahead of the toolchain's, so a
      // `claude` the repository installs never shadows the one pinned at
      // `CLAUDE_CODE_VERSION`.
      const agentTools = edges.agent["AGENT_SANDBOX"] === "bwrap" ? toolBins : [];
      if (toolBins.length > 0 && agentTools.length === 0) {
        note(TOOLCHAIN_PHASE, "not on the agent's PATH: with AGENT_SANDBOX=none the agent runs on the host, so the toolchain reaches the setup and the verify command only");
      }
      const cliFirst = (rest: readonly (string | undefined)[], tools: readonly string[]): string =>
        [edges.cliBin, ...tools, ...rest.flatMap((part) => (part ?? "").split(":")).filter((part) => part !== edges.cliBin)].filter((part) => part !== "").join(":");
      return launch(
        runner,
        { ...edges.agent, ...(sandboxPath === undefined || agentTools.length === 0 ? {} : { AGENT_SANDBOX_PATH: cliFirst([sandboxPath], agentTools) }), ...values },
        cwd,
        signal,
        { ...edges.host, PATH: cliFirst([edges.host.PATH], []) },
      );
    },
    setup,
    toolchain,
    sandboxed,
    notStarted,
    done,
  };
};

/** The phase each script run in the sandbox is, as `onPhase` names it. */
const SANDBOX_PHASES: Readonly<Record<SandboxScript, string>> = {
  AGENT_SETUP: SETUP_PHASE,
  AGENT_VERIFY: VERIFY_PHASE,
  [TOOLCHAIN_VARIABLE]: TOOLCHAIN_PHASE,
};

/**
 * `edges`, with `onPhase` told as each phase begins (#882): every launch,
 * checkout, sandbox and wait for the agent lane goes through one of these
 * edges, so no run function names a phase twice. Unchanged where `onPhase`
 * is unset.
 */
const tracked = (edges: JobEdges): JobEdges => {
  const { onPhase } = edges;
  if (onPhase === undefined) return edges;
  const { agentLane } = edges;
  return {
    ...edges,
    launch: (launch) => {
      onPhase(launch.subcommand);
      return edges.launch(launch);
    },
    git: {
      checkout: (options) => {
        onPhase("checkout");
        return edges.git.checkout(options);
      },
    },
    sandbox: (run) => {
      onPhase(SANDBOX_PHASES[run.variable]);
      return edges.sandbox(run);
    },
    ...(agentLane === undefined
      ? {}
      : {
          agentLane: () => {
            onPhase(AGENT_LANE_PHASE);
            return agentLane();
          },
        }),
  };
};

/**
 * **One job**: its kind's run function, which follows that workflow's
 * `Actions orchestrator:` blocks in the spec, §6 for implement, §7 for
 * implement-prd, §8 for
 * review, §9 for fix, §10 for update-branch, §11 for follow-ups, §12 for
 * merge, and §13 for a setup check, which has no Actions orchestrator.
 * Never throws: how each phase ended is in what this returns, for the
 * worker's log.
 */
export const runJob = async (job: Job, given: JobEdges): Promise<readonly Phase[]> => {
  const edges = tracked(given);
  switch (job.workflow) {
    case "review":
      return runReview(job, edges);
    case "fix":
      return runFix(job, edges);
    case "update-branch":
      return runUpdateBranch(job, edges);
    case "implement":
      return runImplement(job, edges);
    case "implement-prd":
      return runImplementPrd(job, edges);
    case "follow-ups":
      return runFollowUps(job, edges);
    case "merge":
      return runMerge(job, edges);
    case "setup-check":
      return runSetupCheck(job, edges);
  }
};

/**
 * Whether `subcommand`, a command that writes through the engine's writer,
 * ran in `runDir` and wrote nothing: it left no write log, as one that never
 * asked for its writers leaves none, or the log's last line says it finished
 * with no write.
 */
const wroteNothing = (runDir: string, subcommand: Subcommand): boolean => {
  let log: string;
  try {
    log = fs.readFileSync(path.join(runDir, "out", subcommand.replace(":", "-"), "write_log.jsonl"), "utf8");
  } catch {
    return true;
  }
  const last = log.trimEnd().split("\n").at(-1) ?? "";
  if (last === "") return true;
  try {
    const ending = JSON.parse(last) as { readonly ended?: unknown; readonly writes?: unknown };
    return ending.ended === "finished" && ending.writes === 0;
  } catch {
    return false;
  }
};

/** Whether a phase's outcome is an ending that failed: a failure, a timeout, or a phase not run. */
const failedOutcome = (outcome: string): boolean => /^(failure|timed out|not run)/.test(outcome);

/**
 * **How a job ended**, for the dispatcher's notice (#882), from the phases
 * `runJob` answered and the hand-over its run left in `runDir`:
 *
 * - `failed`, any run where a phase failed, timed out or was not run,
 *   whatever else it decided;
 * - `skipped`, any other run that ended silently by design: an implement or
 *   implement-prd gate that deferred the other kind's issue shape (it decided
 *   not to go ahead and wrote nothing), though an implement job whose gate
 *   deferred to implement-prd's run in the same job (#902) is judged by that
 *   run's phases, a merge gate that decided `wait`, and
 *   a follow-ups run whose filing wrote nothing and whose conclude had
 *   nothing to say;
 * - `ok`, every other.
 */
export const outcomeOf = (job: Job, phases: readonly Phase[], runDir: string): JobOutcome => {
  const ended = (name: string): string | undefined => phases.findLast((phase) => phase.name === name)?.outcome;
  // First, so that no silent ending below can hide a phase that failed after it (a waiting merge's conclude).
  if (phases.some((phase) => failedOutcome(phase.outcome))) return "failed";
  if (job.workflow === "implement" || job.workflow === "implement-prd") {
    // An implement job that went on to implement-prd's run is judged by its
    // phases, its gate's among them, not by the deferral that handed it over.
    const prd = job.workflow === "implement-prd" || phases.some((phase) => phase.name === "implement-prd:gate");
    const gate = prd ? "implement-prd:gate" : "implement:gate";
    const decided = decisions(path.join(runDir, "out", gate.replace(":", "-")), "gate.json");
    if (decided["proceed"] === "false" && phases.some((phase) => phase.name === gate && phase.outcome === "success") && wroteNothing(runDir, gate)) {
      return "skipped";
    }
  }
  if (job.workflow === "merge" && ended("merge:gate") === "success" && decisions(path.join(runDir, "out", "merge-gate"), "gate.json")["decision"] === "wait") {
    return "skipped";
  }
  if (
    job.workflow === "follow-ups" &&
    ended("follow-ups:file") === "success" &&
    ended("follow-ups:conclude") === "success" &&
    wroteNothing(runDir, "follow-ups:file")
  ) {
    return "skipped";
  }
  return "ok";
};

/**
 * The worker's notice that `job` has ended (#882): what it was, in which
 * lane, when it started and ended, how (`outcomeOf`), and its phases with
 * each outcome in brief (`briefOutcome`), already redacted by `runJob`.
 */
export const endedNotice = (
  job: Job,
  ending: { readonly startedAt: Date; readonly endedAt: Date; readonly outcome: JobOutcome; readonly phases: readonly Phase[] },
): EndedNotice => {
  const { title, branch } = shownOf(job);
  return {
    ...heldOf(job),
    ...(title === undefined ? {} : { title }),
    ...(branch === undefined ? {} : { branch }),
    lane: LANES[job.workflow],
    startedAt: ending.startedAt.toISOString(),
    endedAt: ending.endedAt.toISOString(),
    outcome: ending.outcome,
    phases: ending.phases.slice(-PHASES_MAX).map(({ name, outcome }) => ({ name, outcome: briefOutcome(outcome) })),
  };
};

/**
 * What a run keeps of its directory once it has ended (#948): each
 * subcommand's output directory, the logs and the summary, which
 * `agent-box-ctl runs` reads. Everything else in it is a checkout, removed.
 */
export const KEPT_RUN_ENTRIES: readonly string[] = ["out", "logs", SUMMARY_FILE];

/** The phase a job that threw ends on (#948), its outcome the failure the throw gave. */
export const THROWN_PHASE = "the job";

/** How a job the worker ran ended: its phases, for the worker's log, and the notice for the dispatcher. */
export interface WorkedJob {
  readonly phases: readonly Phase[];
  readonly notice: EndedNotice;
}

/**
 * **A job run to its end** (#948): its run directory made, `runJob` run in
 * it, and its ended notice (`endedNotice`) made however it ended.
 *
 * - **A job that throws ends like any other.** A throw, such as a full disk
 *   at a `mkdir`, is a `failed` notice whose `error` is the throw's message,
 *   redacted as a phase's outcome is, with the phases noted before it and a
 *   last one, `THROWN_PHASE`, failed with it.
 * - **Its checkouts go when it ends**, however it ended: every entry of the
 *   run directory but `KEPT_RUN_ENTRIES`, unless `keepCheckouts`. A removal
 *   that fails is told to `log` and ends nothing.
 *
 * Never throws.
 */
export const workJob = async (
  job: Job,
  edges: JobEdges,
  ending: { readonly startedAt: Date; readonly keepCheckouts: boolean; readonly log: (line: string) => void; readonly now?: () => Date },
): Promise<WorkedJob> => {
  const now = ending.now ?? (() => new Date());
  // Every token the run is handed, so a throw's message is redacted as its phases are.
  const secrets = agentSecrets(edges.agent);
  const noted: Phase[] = [];
  const tracking: JobEdges = {
    ...edges,
    token: async (kind) => {
      const token = await edges.token(kind);
      if (token !== "") secrets.add(token);
      return token;
    },
    onPhaseEnded: (phase) => {
      noted.push(phase);
      edges.onPhaseEnded?.(phase);
    },
  };
  try {
    fs.mkdirSync(edges.runDir, { recursive: true });
    const phases = await runJob(job, tracking);
    return { phases, notice: endedNotice(job, { startedAt: ending.startedAt, endedAt: now(), outcome: outcomeOf(job, phases, edges.runDir), phases }) };
  } catch (error) {
    const thrown = briefOutcome(redacted(secrets, message(error)));
    const phases = [...noted, { name: THROWN_PHASE, outcome: `failure: ${thrown}` }];
    return { phases, notice: { ...endedNotice(job, { startedAt: ending.startedAt, endedAt: now(), outcome: "failed", phases }), error: thrown } };
  } finally {
    if (!ending.keepCheckouts) removeCheckouts(edges.runDir, ending.log);
  }
};

/** Removes every entry of `runDir` but `KEPT_RUN_ENTRIES` (#948), telling `log` of each it could not. */
const removeCheckouts = (runDir: string, log: (line: string) => void): void => {
  let entries: string[];
  try {
    entries = fs.readdirSync(runDir);
  } catch (error) {
    log(`its checkouts could not be listed for removal: ${message(error)}`);
    return;
  }
  for (const entry of entries.filter((name) => !KEPT_RUN_ENTRIES.includes(name))) {
    try {
      fs.rmSync(path.join(runDir, entry), { recursive: true, force: true });
    } catch (error) {
      log(`${path.join(runDir, entry)} could not be removed: ${message(error)}`);
    }
  }
};

/** What a job carries for the status door to show (#882): its title and its branch, where it has them. */
const shownOf = (job: Job): { readonly title?: string; readonly branch?: string } => ({
  ...("title" in job && job.title !== undefined ? { title: job.title } : {}),
  ...("branch" in job && job.branch !== undefined ? { branch: job.branch } : {}),
});

/**
 * **A review job**: review on one pull request, in `review.yml`'s order and
 * under its conditions, which the `Actions orchestrator:` blocks of spec §8
 * describe.
 *
 * 1. A `read` token, then `review:gate`. Where it does not go ahead, on to 7.
 * 2. The checkout of the commit the gate settled, as `BRANCH`, with the base.
 * 3. `review:budget`, with the budget the gate settled from `AGENT_MAX_FIX_ROUNDS`.
 *    The runner, in 6, is handed the threshold it settled from `AGENT_FIX_MIN_SEVERITY`.
 * 4. The repository's setup, through `setup`: the toolchain from `mise.toml`,
 *    then `AGENT_SETUP`, in the sandbox, in the checkout, with no token, as
 *    the review job's *Install dependencies* step runs the caller's `setup:`
 *    (#940). A failed setup fails the review with its reason, and the runner
 *    does not start.
 * 5. A `ci` token, then `review:collect-checks`, whose failure the review
 *    reads as checks unknown. Where the `ci` token is refused, it reads with
 *    the gate's `read` token, without the failed runs' logs.
 * 6. A fresh `read` token, then the runner, with it as `GH_TOKEN`.
 * 7. A `resolve` token, then `review:publish`, where the review finished:
 *    `write`'s permissions and Contents: write, without which a thread on a
 *    pull request a person opened cannot be resolved (#571). Where it is
 *    refused, a `write` token instead: the review posts, and the threads it
 *    found fixed stay open and are listed so.
 * 8. Publish's token, `resolve` or the `write` it fell back to, where
 *    publish got one, or else a fresh `write` token, then `review:conclude`,
 *    however the phases before it ended, told how each did. Conclude marks a
 *    finished review's pull request ready, which needs Contents: write as
 *    well (#904): with the `write` fallback the ready mark is refused, and
 *    conclude warns so and runs on.
 * 9. On a PRD pull request, where the gate went ahead, the head did not
 *    move and conclude does not say the review resumes after the plan's
 *    usage limit, a `write` token and `review:advance`, told how the review
 *    and the posting ended.
 *
 * Each subcommand gets a fresh output directory of its own, and a command
 * that reads another's files is pointed at that one's. A phase that fails is
 * an ending conclude is told, and one conclude cannot be run for is the last
 * phase in what this returns, with the reason the run ended, for the worker's
 * log, since nothing on the pull request will say it.
 *
 * **Every phase has a time limit**, as every job on Actions does. Phases 1 to
 * 6 share the review's, its CI wait plus `AGENT_REVIEW_TIMEOUT_MINUTES`, twice
 * where the skeptic pass is on (`reviewTimeLimit`), and one still running at it is ended and told to
 * conclude as a timeout. Publish and conclude get `POSTING_MINUTES` each, and
 * advance `ADVANCE_MINUTES`.
 */
const runReview = async (job: ReviewJob, edges: JobEdges): Promise<readonly Phase[]> => {
  const { note, limit, outputDir, checkout, ask, run, runAgent, setup, done } = startRun(job, edges);

  /** What every phase of this job is told: the pull request, and the loop's account, the App's login (spec §4.1). */
  const common = {
    GH_REPO: job.repo,
    PR_NUMBER: String(job.pr),
    BRANCH: job.branch,
    AGENT_LOOP_LOGINS: job.appLogin,
  };

  /** How the review job ended, as the reusable's `needs.review` outputs say it. */
  const review: { result: "success" | "failure" | "cancelled"; timedOut: boolean; failureReason?: string; refusalReason?: string } = {
    result: "success",
    timedOut: false,
  };
  const failed = (why: string | undefined): void => {
    review.result = "failure";
    if (why !== undefined) review.failureReason = why;
  };
  /** The review's phases ran past its time limit, which ends them as Actions ends a job at its `timeout-minutes`. */
  const timedOut = (): void => {
    review.result = "cancelled";
    review.timedOut = true;
  };

  // The review job's time limit, `review.yml`'s `time-limit` sum, over the
  // phases that job runs: the gate, the checkout, the budget, the setup, the
  // CI wait and the runner. A phase still running at it is ended, and conclude is told
  // the review timed out, so a hung agent neither holds the queue nor leaves
  // the pull request without an ending.
  const minutes = reviewTimeLimit(job.variables.AGENT_REVIEW_TIMEOUT_MINUTES, job.variables.AGENT_REVIEW_SKEPTIC);
  /** When that limit started, in epoch seconds, as `review.yml`'s clock writes `JOB_STARTED`: the runner counts the skeptic pass's limit from it (#863). Rounded down, so the runner's deadline is never later than this one. */
  const reviewStarted = String(Math.floor(Date.now() / 1000));
  const reviewLimit = limit(minutes);

  // 1. The gate, with the pull request as the label's event saw it, and the
  // repository's own variables, which it refuses the way it does on Actions.
  const read = await ask("read");
  let gate: Readonly<Record<string, string>> = {};
  if (read === undefined) {
    failed("The service's dispatcher granted no token to read the pull request with, so the review did not start.");
  } else {
    const ran = await run(
      "review:gate",
      {
        ...common,
        GH_TOKEN: read,
        HEAD_SHA: job.headSha,
        PR_STATE: job.state,
        PR_MERGED: String(job.merged),
        REVIEW_TIMEOUT_MINUTES: job.variables.AGENT_REVIEW_TIMEOUT_MINUTES,
        MAX_FIX_ROUNDS: job.variables.AGENT_MAX_FIX_ROUNDS,
        FIX_MIN_SEVERITY: job.variables.AGENT_FIX_MIN_SEVERITY,
      },
      edges.runDir,
      reviewLimit.signal,
    );
    gate = decisions(ran.dir, "gate.json");
    if (ran.timedOut) timedOut();
    else if (!ran.ok) {
      failed(reason(ran.dir, "failure_reason.txt"));
      const refusal = reason(ran.dir, "refusal_reason.txt");
      if (refusal !== undefined) review.refusalReason = refusal;
    }
  }
  const proceeds = read !== undefined && review.result === "success" && gate["proceed"] === "true";
  const sha = gate["sha"] ?? "";

  // 2 to 6: the checkout, the budget, the setup, the CI wait and the runner,
  // each only where everything before it succeeded, as the review job's
  // steps run.
  let budget: Readonly<Record<string, string>> = {};
  let verdict: Readonly<Record<string, string>> = {};
  let reviewDir = outputDir("review");
  if (proceeds && read !== undefined) {
    try {
      await edges.git.checkout({
        dir: checkout,
        repo: job.repo,
        branch: job.branch,
        sha,
        baseRef: job.baseRef,
        token: read,
        committer: job.appLogin,
        signal: reviewLimit.signal,
      });
      note("checkout", "success");
    } catch (error) {
      if (reviewLimit.signal.aborted) {
        note("checkout", "timed out");
        timedOut();
      } else {
        note("checkout", `failure: ${message(error)}`);
        failed(`The pull request's head could not be checked out: ${message(error)}`);
      }
    }
  }
  if (proceeds && read !== undefined && review.result === "success") {
    const counted = await run(
      "review:budget",
      {
        ...common,
        GH_TOKEN: read,
        BASE_REF: job.baseRef,
        ROUND: gate["round"],
        FIX_ROUND_BUDGET: gate["budget"],
        LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
      },
      checkout,
      reviewLimit.signal,
    );
    budget = decisions(counted.dir, "budget.json");
    if (counted.timedOut) timedOut();
    else if (!counted.ok) failed(reason(counted.dir, "failure_reason.txt"));
  }
  // The toolchain and the repository's setup, with no token, as the review
  // job's *Install dependencies* step runs the caller's `setup:` before the
  // agent starts, so the agent can run the tests a change touches (#940). A
  // failed one fails the job, as that step does, and the runner never starts.
  if (proceeds && review.result === "success") {
    const set = await setup(job.variables.AGENT_SETUP, reviewLimit.signal);
    if (set.timedOut) timedOut();
    else if (!set.ok) failed(set.failureReason ?? "The repository's setup (`AGENT_SETUP`) failed.");
  }
  if (proceeds && read !== undefined && review.result === "success") {
    // Its failure fails nothing: the runner reads checks it has no word for
    // as unknown, as on Actions, where the step continues on error. It reads
    // with a `ci` token, `read` with Actions: read, for the failed runs'
    // logs (#632), which no token the agent holds asks for. Where that is
    // refused, an installation that has not accepted Actions: read, it reads
    // with the gate's, and its evidence says the logs were refused.
    const ci = await ask("ci");
    if (ci === undefined) note("ci token fallback", "reading CI with the `read` token, without Actions: read, so failed runs' logs are refused");
    const checks = await run(
      "review:collect-checks",
      { ...common, GH_TOKEN: ci ?? read, REVIEWED_SHA: sha, SELF_CHECK: SERVICE_SELF_CHECK },
      checkout,
      reviewLimit.signal,
    );
    if (checks.timedOut) timedOut();
  }
  // The runner gets a `read` token of its own, minted as it starts: one
  // installation token lasts an hour, and the setup and the CI wait before it
  // can take much of that, so the gate's could expire while the agent still
  // reads.
  const runnerToken = proceeds && review.result === "success" ? await ask("read") : undefined;
  if (proceeds && review.result === "success" && runnerToken === undefined) {
    failed("The service's dispatcher granted no token for the review to read the pull request with.");
  }
  if (proceeds && runnerToken !== undefined && review.result === "success") {
    const checks = outputDir("review:collect-checks");
    const reviewed = await runAgent(
      "review",
      {
        ...common,
        GH_TOKEN: runnerToken,
        ...job.variables,
        BASE_REF: job.baseRef,
        ROUND: gate["round"],
        CI_STATUS_FILE: path.join(checks, "ci_status.md"),
        CI_RESULT_FILE: path.join(checks, "ci_result.txt"),
        AUTO_FIX: budget["start"],
        FIX_ROUNDS_SPENT: budget["spent"],
        FIX_ROUND_BUDGET: budget["budget"],
        FIX_MIN_SEVERITY: gate["threshold"],
        // The review limit's clock, which the skeptic pass ends its call
        // inside of (#863), as review.yml hands over its job's.
        JOB_STARTED: reviewStarted,
        JOB_TIMEOUT_MINUTES: String(minutes),
      },
      checkout,
      reviewLimit.signal,
    );
    reviewDir = reviewed.dir;
    if (reviewed.timedOut) timedOut();
    else if (reviewed.ok) verdict = decisions(reviewed.dir, "verdict.json");
    else failed(reason(reviewed.dir, "failure_reason.txt"));
  }
  reviewLimit.clear();

  // 7. The posting phase's token, then publish, only where the review
  // finished. There is nothing to download: the hand-over is on this disk,
  // so the download the reusable's posting job makes is always a success.
  // Publish is handed `resolve`, the one phase that resolves threads, and
  // conclude reuses it, since its ready mark needs Contents: write (#904);
  // where it is refused, the `write` token publish falls back to is the one
  // conclude reuses.
  const finished = proceeds && review.result === "success";
  let posting: string | undefined;
  let mintOutcome = "";
  let publishOutcome = "";
  const publishDir = outputDir("review:publish");
  if (finished) {
    posting = await ask("resolve");
    if (posting === undefined) {
      posting = await ask("write");
      if (posting !== undefined) {
        note(
          "thread resolution",
          "not possible: the `resolve` token was refused, so publish posts with a `write` token, and a thread on a pull request the App did not open stays open, listed as still open, until a review with Contents: write resolves it",
        );
        note(
          "ready mark",
          "may fail: the `resolve` token was refused, so conclude runs with a `write` token, which lacks the Contents: write that marking a draft pull request ready needs; conclude warns where it is refused, and the pull request is marked ready by hand",
        );
      }
    }
    mintOutcome = posting === undefined ? "failure" : "success";
    if (posting !== undefined) {
      const publishLimit = limit(POSTING_MINUTES);
      const published = await run(
        "review:publish",
        { ...common, GH_TOKEN: posting, LOOP_TOKEN: posting, LOOP_TOKEN_SOURCE: TOKEN_SOURCE, REVIEWED_SHA: sha, REVIEW_DIR: reviewDir },
        edges.runDir,
        publishLimit.signal,
      );
      publishLimit.clear();
      // A publish ended by its limit is a step a cancel ended, which conclude
      // says as cancelled rather than as failed.
      publishOutcome = published.timedOut ? "cancelled" : published.ok ? "success" : "failure";
    }
  }

  // 8. Conclude, however the run ended. It writes, so it needs a token that
  // writes even where publish never asked for one, and publish's where it
  // got one: `resolve`, so the ready mark can be made (#904).
  const concluding = posting ?? (await ask("write"));
  if (concluding === undefined) {
    // Nothing can say so on the pull request, so the worker's log says why
    // the run ended as well.
    const ended = review.failureReason ?? (review.timedOut ? `the review timed out after ${minutes} minutes` : `the review's result was ${review.result}`);
    note("review:conclude", `not run: the dispatcher granted no token to write the ending with, and the run had ended so: ${ended}`);
    return done();
  }
  const concludeLimit = limit(POSTING_MINUTES);
  const concluded = await run(
    "review:conclude",
    {
      ...common,
      GH_TOKEN: concluding,
      ORCHESTRATOR: SERVICE_ORCHESTRATOR,
      LOOP_TOKEN: concluding,
      LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
      PUBLISH_DIR: publishDir,
      REVIEW_RESULT: review.result,
      PROCEED: gate["proceed"],
      REFUSAL: gate["refusal"],
      BLOCKED: gate["blocked"],
      REVIEWED_SHA: sha,
      VERDICT: verdict["verdict"],
      FIX_ROUND: verdict["fixRound"],
      STOP: verdict["stop"],
      ROUND: gate["round"],
      FAILURE_REASON: review.failureReason,
      REFUSAL_REASON: review.refusalReason,
      TIMED_OUT: String(review.timedOut),
      TIMEOUT_MINUTES: String(minutes),
      MINT_OUTCOME: mintOutcome,
      DOWNLOAD_OUTCOME: finished ? "success" : "",
      PUBLISH_OUTCOME: publishOutcome,
      FIX_ROUND_BUDGET: budget["budget"],
      FIX_ROUNDS_SPENT: budget["spent"],
    },
    edges.runDir,
    concludeLimit.signal,
  );
  concludeLimit.clear();
  const ended = decisions(concluded.dir, "ended.json");

  // 9. The PRD chain's advance, on a PRD pull request only, where the gate
  // went ahead, since a refusal ended no round, and where the head did not
  // move, since the review of the new head decides. Every job is from this
  // repository: the dispatcher refuses a fork.
  // Nor where the plan's usage limit stopped the review and it resumes (#635):
  // the round has not ended, so there is nothing to advance or park on.
  if (!job.branch.startsWith(PRD_BRANCH_PREFIX) || gate["proceed"] !== "true" || ended["moved"] === "true" || ended["resumes"] === "true") {
    return done();
  }
  // The posting job's result: failed where a step of it did, cancelled where
  // one was ended at its limit, as `needs.post-review.result` says it.
  const postingResult =
    mintOutcome === "failure" || publishOutcome === "failure" || (!concluded.ok && !concluded.timedOut)
      ? "failure"
      : publishOutcome === "cancelled" || concluded.timedOut
        ? "cancelled"
        : "success";
  // A token of its own, as the advance job mints its own. Where none is
  // granted nothing can write the chain's progress, and the log says so.
  const advancing = await ask("write");
  if (advancing === undefined) {
    note("review:advance", "not run: the dispatcher granted no token to advance the PRD chain with");
    return done();
  }
  const advanceLimit = limit(ADVANCE_MINUTES);
  await run(
    "review:advance",
    {
      ...common,
      GH_TOKEN: advancing,
      LOOP_TOKEN: advancing,
      LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
      PARK_DIR: reviewDir,
      REVIEW_RESULT: review.result,
      POSTING_RESULT: postingResult,
      MOVED: ended["moved"],
      REVIEW_URL: ended["reviewUrl"],
      VERDICT: verdict["verdict"],
      FIX_ROUND: verdict["fixRound"],
      ROUND: gate["round"],
      MINT_OUTCOME: "success",
    },
    edges.runDir,
    advanceLimit.signal,
  );
  advanceLimit.clear();
  return done();
};

/** How a job of a reusable ended, as Actions' `needs.<job>.result` says it. */
type JobResult = "success" | "failure" | "cancelled" | "skipped";

/**
 * **A fix job**: a fix round on one pull request, in `fix.yml`'s order and
 * under its conditions, which the `Actions orchestrator:` blocks of spec §9
 * describe.
 *
 * 1. The gate job: a `write` token, then `fix:gate`, which refuses or claims
 *    the pull request and writes as it does. A refusal ends the run there.
 * 2. The agent's job, where the gate succeeded and claimed the run: a `read`
 *    token, the checkout of the head the label's event named, as `BRANCH`,
 *    with the base; `fix:prepare`, which fetches the rescue ref; the
 *    repository's setup, in the sandbox; a fresh `read` token, then the
 *    runner, with it as `GH_TOKEN`; and `fix:bundle`, with no token, however
 *    the steps before it ended.
 * 3. The publish job: a `push` token, or where that is refused a `write`
 *    token for conclude; where the gate claimed the round, a checkout of the
 *    head of its own, with whichever was granted; then `fix:publish` in it,
 *    where the agent's job ran and the mint and the checkout succeeded, told
 *    how the agent's job ended.
 * 4. `fix:conclude`, however the run ended, in publish's checkout, with the
 *    `push` token, told how each job and step ended: it rescues a stopped
 *    round's commits. Where `push` was refused, the `write` token, since it
 *    then rescues nothing.
 *
 * **A checkout per job**, as on Actions, where the publish job checks the
 * head out again: nothing the agent's job touched is where `push` is used.
 *
 * The runner never holds a token that writes: `push` is asked for only once
 * the agent's job is over, and handed to publish and conclude alone, as both
 * `GH_TOKEN` and `LOOP_TOKEN`.
 *
 * **Every phase has a time limit**, as every job on Actions does: the gate
 * `FIX_GATE_MINUTES`; the checkout, prepare, the setup and the runner share
 * the agent's job's, `AGENT_TIMEOUT_MINUTES` (`fixTimeLimit`), and one still
 * running at it is ended and the round told to conclude as a timeout; the
 * bundle `BUNDLE_MINUTES`, so a stopped round still hands its commits over;
 * publish's checkout and publish share `FIX_POSTING_MINUTES`, and conclude
 * has as long.
 */
const runFix = async (job: FixJob, edges: JobEdges): Promise<readonly Phase[]> => {
  const { note, limit, outputDir, checkout, ask, run, runAgent, setup, notStarted, done } = startRun(job, edges);
  const publishCheckout = path.join(edges.runDir, "publish-checkout");
  const rescueRef = fixRescueRef(job.pr);

  /** What every phase of this job is told: the pull request, and the loop's account, the App's login (spec §4.1). */
  const common = {
    GH_REPO: job.repo,
    PR_NUMBER: String(job.pr),
    BRANCH: job.branch,
    AGENT_LOOP_LOGINS: job.appLogin,
  };
  /** The head the label's event named, as `BRANCH`, with the base, into `dir`, with `token`. */
  const checkOut = (dir: string, token: string, signal: AbortSignal): Promise<void> =>
    edges.git.checkout({ dir, repo: job.repo, branch: job.branch, sha: job.headSha, baseRef: job.baseRef, token, committer: job.appLogin, signal });

  // 1. The gate. It writes, its refusal and its label transitions, so its
  // token is `write`, as the gate job's own token has `pull-requests: write`.
  let gateResult: JobResult = "failure";
  let gateReason: string | undefined;
  let gate: Readonly<Record<string, string>> = {};
  const claiming = await ask("write");
  if (claiming === undefined) {
    note("fix:gate", "not run: the dispatcher granted no token to claim the pull request with");
  } else {
    const gateLimit = limit(FIX_GATE_MINUTES);
    const gated = await run(
      "fix:gate",
      // The loop's token, the App's as the claiming one is, for the labeller
      // an approval of a staged change is read for (#903), as the gate job's
      // mint hands it on Actions.
      // The run its start comment links (#932), as the gate job's `RUN_URL` on Actions.
      {
        ...common,
        GH_TOKEN: claiming,
        LOOP_TOKEN: claiming,
        LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
        HEAD_SHA: job.headSha,
        PR_STATE: job.state,
        PR_MERGED: String(job.merged),
        RUN_URL: serviceRunUrl(job.appLogin, job.id),
      },
      edges.runDir,
      gateLimit.signal,
    );
    gateLimit.clear();
    gate = decisions(gated.dir, "gate.json");
    gateResult = gated.timedOut ? "cancelled" : gated.ok ? "success" : "failure";
    gateReason = reason(gated.dir, "failure_reason.txt");
  }
  // The gate job's `refused`: empty where the gate decided nothing.
  const refused = gate["proceed"] === "true" ? "false" : gate["proceed"] === "false" ? "true" : "";
  // The gate said it, and took the label off: the publish job does not run,
  // so no token is asked for after it and conclude does not run.
  if (refused === "true") {
    note("fix:gate", "refused: the run ends here, as the publish job does not run after a refusal");
    return done();
  }

  // 2. The agent's job, where the gate succeeded and claimed the run, and
  // found no approval (#903): an approved staged change is pushed by publish
  // with no agent, as the gate job's `approved` skips the agent's job.
  const minutes = fixTimeLimit(job.variables.AGENT_TIMEOUT_MINUTES);
  const agent: { result: JobResult; timedOut: boolean } = { result: "skipped", timedOut: false };
  const fixDir = outputDir("fix");
  const bundleDir = outputDir("fix:bundle");
  const approved = gate["approved"] ?? "";
  const approving = gateResult === "success" && refused === "false" && approved !== "";
  if (gateResult === "success" && refused === "false" && approved === "") {
    agent.result = "success";
    const agentLimit = limit(minutes);
    /** The agent's job ran past its time limit, which ends it as Actions ends a job at its `timeout-minutes`. */
    const timedOut = (): void => {
      agent.result = "cancelled";
      agent.timedOut = true;
    };
    const going = (): boolean => agent.result === "success";

    const read = await ask("read");
    if (read === undefined) {
      agent.result = "failure";
      notStarted("fix:prepare", "The service's dispatcher granted no token to read the pull request with, so the fix did not start.");
    } else {
      try {
        await checkOut(checkout, read, agentLimit.signal);
        note("checkout", "success");
      } catch (error) {
        if (agentLimit.signal.aborted) {
          note("checkout", "timed out");
          timedOut();
        } else {
          note("checkout", `failure: ${message(error)}`);
          agent.result = "failure";
          notStarted("fix:prepare", `The pull request's head could not be checked out: ${message(error)}`);
        }
      }
    }
    if (going() && read !== undefined) {
      const prepared = await run(
        "fix:prepare",
        { ...common, GH_TOKEN: read, CHECKOUT: checkout, RESCUE_REF: rescueRef },
        edges.runDir,
        agentLimit.signal,
      );
      if (prepared.timedOut) timedOut();
      else if (!prepared.ok) agent.result = "failure";
    }
    if (going()) {
      const set = await setup(job.variables.AGENT_SETUP, agentLimit.signal);
      if (set.timedOut) timedOut();
      else if (!set.ok) {
        agent.result = "failure";
        notStarted("fix", set.failureReason ?? "The repository's setup (`AGENT_SETUP`) failed.");
      }
    }
    // The runner gets a `read` token of its own, minted as it starts, since
    // the setup before it can take a good part of the gate's token's hour.
    const runnerToken = going() ? await ask("read") : undefined;
    if (going() && runnerToken === undefined) {
      agent.result = "failure";
      notStarted("fix", "The service's dispatcher granted no token for the fix to read the pull request with.");
    }
    if (going() && runnerToken !== undefined) {
      const fixed = await runAgent(
        "fix",
        {
          ...common,
          GH_TOKEN: runnerToken,
          ...job.variables,
          BASE_REF: job.baseRef,
          RESCUE_REF: rescueRef,
        },
        checkout,
        agentLimit.signal,
      );
      if (fixed.timedOut) timedOut();
      else if (!fixed.ok) agent.result = "failure";
    }
    agentLimit.clear();

    // However the steps before it ended, so a failed or stopped round hands
    // its commits over too. It is handed no token.
    const bundleLimit = limit(BUNDLE_MINUTES);
    const bundled = await run("fix:bundle", { CHECKOUT: checkout, BRANCH: job.branch, HEAD_SHA: job.headSha }, edges.runDir, bundleLimit.signal);
    bundleLimit.clear();
    if (bundled.timedOut && agent.result === "success") agent.result = "cancelled";
    else if (!bundled.ok && agent.result === "success") agent.result = "failure";
  }
  const agentRan = agent.result !== "skipped";
  /** Whether publish runs: after the agent's job, or on an approval, where none ran. */
  const publishing = agentRan || approving;

  // 3. The publish job's token, then, where the gate claimed the round, a
  // checkout of the head of its own, which publish checks the bundle in and
  // pushes from and conclude rescues from. Where `push` was refused, conclude
  // is told the mint failed and is handed a `write` token instead, for its
  // comment and labels: a second `push` would be refused for the reason the
  // first was. The checkout is made with whichever was granted, so conclude
  // still checks the bundle in it. There is nothing to download: the
  // hand-over is on this disk.
  const push = await ask("push");
  const mintOutcome = push === undefined ? "failure" : "success";
  const concluding = push ?? (await ask("write"));
  const publishLimit = limit(FIX_POSTING_MINUTES);
  let checkedOut = false;
  let checkoutFailed: { readonly timedOut: boolean; readonly why: string } | undefined;
  if (refused === "false" && concluding !== undefined) {
    try {
      await checkOut(publishCheckout, concluding, publishLimit.signal);
      note("checkout", "success");
      checkedOut = true;
    } catch (error) {
      const timedOut = publishLimit.signal.aborted;
      note("checkout", timedOut ? "timed out" : `failure: ${message(error)}`);
      checkoutFailed = { timedOut, why: message(error) };
    }
  }
  // Publish, where the agent's job ran and the mint and the checkout
  // succeeded. A checkout that failed is publish's failure, with its reason,
  // or its cancel where it ran out of time.
  let publishOutcome = "";
  const publishDir = outputDir("fix:publish");
  if (push !== undefined && publishing && checkoutFailed !== undefined) {
    publishOutcome = checkoutFailed.timedOut ? "cancelled" : "failure";
    if (!checkoutFailed.timedOut) {
      notStarted("fix:publish", `The pull request's head could not be checked out to publish the fix: ${checkoutFailed.why}`);
    }
  }
  if (push !== undefined && publishing && checkedOut) {
    const published = await run(
      "fix:publish",
      {
        ...common,
        GH_TOKEN: push,
        LOOP_TOKEN: push,
        LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
        HEAD_SHA: job.headSha,
        RESCUE_REF: rescueRef,
        AGENT_RESULT: agent.result,
        CHECKOUT: publishCheckout,
        // The gate job's `allow-protected` (#891) and `approved` (#903), as its glue copies them.
        ALLOW_PROTECTED: gate["allowProtected"],
        APPROVED: approved,
        FIX_DIR: fixDir,
        BUNDLE_DIR: bundleDir,
      },
      edges.runDir,
      publishLimit.signal,
    );
    publishOutcome = published.timedOut ? "cancelled" : published.ok ? "success" : "failure";
  }
  publishLimit.clear();

  // 4. Conclude, however the run ended, with the `push` token, since it
  // rescues, or the `write` token where that was refused, when it rescues
  // nothing.
  if (concluding === undefined) {
    // Nothing can say so on the pull request, so the worker's log says why
    // the run ended as well.
    const ended = agent.timedOut ? `the fix timed out after ${minutes} minutes` : `the gate's result was ${gateResult}, and the agent's ${agent.result}`;
    note("fix:conclude", `not run: the dispatcher granted no token to write the ending with, and the run had ended so: ${ended}`);
    return done();
  }
  const concludeLimit = limit(FIX_POSTING_MINUTES);
  await run(
    "fix:conclude",
    {
      ...common,
      GH_TOKEN: concluding,
      ORCHESTRATOR: SERVICE_ORCHESTRATOR,
      LOOP_TOKEN: concluding,
      LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
      HEAD_SHA: job.headSha,
      RESCUE_REF: rescueRef,
      CHECKOUT: publishCheckout,
      REFUSED: refused,
      GATE_RESULT: gateResult,
      GATE_REASON: gateReason,
      AGENT_RESULT: agent.result,
      TIMED_OUT: String(agent.timedOut),
      TIMEOUT_MINUTES: String(minutes),
      MINT_OUTCOME: mintOutcome,
      DOWNLOAD_OUTCOME: agentRan ? "success" : "",
      PUBLISH_OUTCOME: publishOutcome,
      APPROVED: approved,
      PUBLISH_DIR: publishDir,
      PREPARE_DIR: outputDir("fix:prepare"),
      FIX_DIR: fixDir,
      BUNDLE_DIR: bundleDir,
    },
    edges.runDir,
    concludeLimit.signal,
  );
  concludeLimit.clear();
  return done();
};

/**
 * **An update-branch job**: a refresh of one pull request from its base, in
 * `update-branch.yml`'s order and under its conditions, which the `Actions
 * orchestrator:` blocks of spec §10 describe.
 *
 * 1. The gate job: a `write` token, then `update-branch:gate`, which refuses
 *    or claims the pull request. A refusal ends the run there, as on Actions
 *    it skips the publish job: no token is asked for after it, and neither
 *    publish nor conclude runs. Where it claimed the run, the checkout of the
 *    head the label's event named, as `BRANCH`, with the base, and
 *    `update-branch:merge` in it, with the same token. The merge runs none of
 *    the pull request's code and pushes nothing, so it holds no `push` token
 *    and runs outside the sandbox, as it runs in the gate job on Actions.
 * 2. The agent's job, only where the merge conflicted and the gate found no
 *    approval of a staged resolution (#928): a `read` token, a
 *    checkout of its own, `update-branch:prepare`, which makes the gate's
 *    merge again there; the repository's setup, in the sandbox; a fresh `read`
 *    token, then the runner, with it as `GH_TOKEN`; and, where those
 *    succeeded, `update-branch:bundle`, with no token. A clean merge runs none
 *    of it.
 * 3. The publish job: a `push` token, then, where the gate claimed the run
 *    and, on a conflict, the agent's job succeeded or the gate found an
 *    approval, a checkout of its own and `update-branch:publish` in it.
 * 4. `update-branch:conclude`, however the run ended, with the `push` token,
 *    or a `write` token where `push` was refused.
 *
 * **A checkout per job**, as on Actions, where each job checks the head out
 * again: the gate's merge leaves its own checkout merged, or stopped on its
 * conflicts, and `update-branch:prepare` and `update-branch:publish` each
 * make that merge again from the head the event named.
 *
 * **Every phase has a time limit**, as every job on Actions does: the gate,
 * its checkout and the merge share `UPDATE_BRANCH_GATE_MINUTES`; the agent's
 * job's steps share `AGENT_TIMEOUT_MINUTES` (`fixTimeLimit`), and one still
 * running at it is ended and conclude told the run timed out, which on
 * Actions the agent's job's last step measures; publish's checkout and
 * publish share `UPDATE_BRANCH_POSTING_MINUTES`, and conclude has as long.
 */
const runUpdateBranch = async (job: UpdateBranchJob, edges: JobEdges): Promise<readonly Phase[]> => {
  const { note, limit, outputDir, checkout, ask, run, runAgent, setup, notStarted, done } = startRun(job, edges);
  const gateCheckout = path.join(edges.runDir, "gate-checkout");
  const publishCheckout = path.join(edges.runDir, "publish-checkout");

  /** What every phase of this job is told: the pull request, its base, and the loop's account, the App's login (spec §4.1). */
  const common = {
    GH_REPO: job.repo,
    PR_NUMBER: String(job.pr),
    BRANCH: job.branch,
    BASE_REF: job.baseRef,
    AGENT_LOOP_LOGINS: job.appLogin,
  };
  /** The head the label's event named, as `BRANCH`, with the base, into `dir`, with `token`. */
  const checkOut = (dir: string, token: string, signal: AbortSignal): Promise<void> =>
    edges.git.checkout({ dir, repo: job.repo, branch: job.branch, sha: job.headSha, baseRef: job.baseRef, token, committer: job.appLogin, signal });

  // 1. The gate job. It writes, its refusal and its permission probe, so its
  // token is `write`, as the gate job's own token has `pull-requests: write`.
  let gateResult: JobResult = "failure";
  let gateReason: string | undefined;
  let gate: Readonly<Record<string, string>> = {};
  let merged: Readonly<Record<string, string>> = {};
  const claiming = await ask("write");
  if (claiming === undefined) {
    note("update-branch:gate", "not run: the dispatcher granted no token to claim the pull request with");
  } else {
    const gateLimit = limit(UPDATE_BRANCH_GATE_MINUTES);
    // The loop's token, the App's as the claiming one is, for the labeller
    // an approval of a staged resolution is read for (#928), as the gate
    // job's mint hands it on Actions.
    const gated = await run(
      "update-branch:gate",
      { ...common, GH_TOKEN: claiming, LOOP_TOKEN: claiming, LOOP_TOKEN_SOURCE: TOKEN_SOURCE, PR_STATE: job.state, PR_MERGED: String(job.merged) },
      edges.runDir,
      gateLimit.signal,
    );
    gate = decisions(gated.dir, "gate.json");
    gateResult = gated.timedOut ? "cancelled" : gated.ok ? "success" : "failure";
    gateReason = reason(gated.dir, "failure_reason.txt");
    if (gateResult === "success" && gate["proceed"] === "true") {
      try {
        await checkOut(gateCheckout, claiming, gateLimit.signal);
        note("checkout", "success");
      } catch (error) {
        if (gateLimit.signal.aborted) {
          note("checkout", "timed out");
          gateResult = "cancelled";
        } else {
          note("checkout", `failure: ${message(error)}`);
          gateResult = "failure";
          gateReason = `The pull request's head could not be checked out: ${message(error)}`;
        }
      }
    }
    if (gateResult === "success" && gate["proceed"] === "true") {
      const merging = await run("update-branch:merge", { ...common, GH_TOKEN: claiming, CHECKOUT: gateCheckout }, edges.runDir, gateLimit.signal);
      merged = decisions(merging.dir, "merge.json");
      gateResult = merging.timedOut ? "cancelled" : merging.ok ? "success" : "failure";
      gateReason = reason(merging.dir, "failure_reason.txt");
    }
    gateLimit.clear();
  }
  // The gate job's `refused`: empty where the gate decided nothing.
  const refused = gate["proceed"] === "true" ? "false" : gate["proceed"] === "false" ? "true" : "";
  // The gate said it, and took the label off: the publish job does not run,
  // so no token is asked for after it and conclude does not run, as for fix.
  if (refused === "true") {
    note("update-branch:gate", "refused: the run ends here, as the publish job does not run after a refusal");
    return done();
  }
  const claimed = gateResult === "success" && refused === "false";
  const status = merged["status"] ?? "";
  const base = merged["base"] ?? "";
  // An approved staged resolution (#928) is pushed by publish with no agent,
  // whatever the merge found, as the gate job's `approved` skips the agent's job.
  const approved = gate["approved"] ?? "";

  // 2. The agent's job, only where the gate claimed the run and the merge
  // stopped on its conflicts, and found no approval.
  const minutes = fixTimeLimit(job.variables.AGENT_TIMEOUT_MINUTES);
  const agent: { result: JobResult; timedOut: boolean } = { result: "skipped", timedOut: false };
  const runnerDir = outputDir("update-branch");
  const bundleDir = outputDir("update-branch:bundle");
  if (claimed && status === "conflicts" && approved === "") {
    // The hand-off (#582): the gate's end ran in the light lane, and the
    // agent's job waits its turn in the agent lane, behind the agent jobs that
    // arrived before this one. Its time limit starts once it has the lane; its
    // deadline is the dispatcher's, so a wait past it ends at the next token.
    await edges.agentLane?.();
    agent.result = "success";
    const agentLimit = limit(minutes);
    /** The agent's job ran past its time limit, which ends it as Actions ends a job at its `timeout-minutes`. */
    const timedOut = (): void => {
      agent.result = "cancelled";
      agent.timedOut = true;
    };
    const going = (): boolean => agent.result === "success";

    const read = await ask("read");
    if (read === undefined) {
      agent.result = "failure";
      notStarted("update-branch:prepare", "The service's dispatcher granted no token to read the pull request with, so the conflicts were not handed to the agent.");
    } else {
      try {
        await checkOut(checkout, read, agentLimit.signal);
        note("checkout", "success");
      } catch (error) {
        if (agentLimit.signal.aborted) {
          note("checkout", "timed out");
          timedOut();
        } else {
          note("checkout", `failure: ${message(error)}`);
          agent.result = "failure";
          notStarted("update-branch:prepare", `The pull request's head could not be checked out: ${message(error)}`);
        }
      }
    }
    if (going() && read !== undefined) {
      const prepared = await run(
        "update-branch:prepare",
        { ...common, GH_TOKEN: read, CHECKOUT: checkout, BASE_SHA: base },
        edges.runDir,
        agentLimit.signal,
      );
      if (prepared.timedOut) timedOut();
      else if (!prepared.ok) agent.result = "failure";
    }
    if (going()) {
      const set = await setup(job.variables.AGENT_SETUP, agentLimit.signal);
      if (set.timedOut) timedOut();
      else if (!set.ok) {
        agent.result = "failure";
        notStarted("update-branch", set.failureReason ?? "The repository's setup (`AGENT_SETUP`) failed.");
      }
    }
    // The runner gets a `read` token of its own, minted as it starts, since
    // the setup before it can take a good part of the first one's hour.
    const runnerToken = going() ? await ask("read") : undefined;
    if (going() && runnerToken === undefined) {
      agent.result = "failure";
      notStarted("update-branch", "The service's dispatcher granted no token for the agent to read the pull request with.");
    }
    if (going() && runnerToken !== undefined) {
      const resolved = await runAgent(
        "update-branch",
        {
          ...common,
          GH_TOKEN: runnerToken,
          ...job.variables,
        },
        checkout,
        agentLimit.signal,
      );
      if (resolved.timedOut) timedOut();
      else if (!resolved.ok) agent.result = "failure";
    }
    // Only where the runner succeeded, as the bundle step's `if: success()`:
    // a resolution that stopped is never pushed. It is handed no token.
    if (going()) {
      const bundled = await run(
        "update-branch:bundle",
        { CHECKOUT: checkout, BRANCH: job.branch, HEAD_SHA: job.headSha, BASE_SHA: base },
        edges.runDir,
        agentLimit.signal,
      );
      if (bundled.timedOut) timedOut();
      else if (!bundled.ok) agent.result = "failure";
    }
    agentLimit.clear();
  }
  const agentRan = agent.result !== "skipped";

  // 3. The publish job: its token, then publish, in a checkout of its own. A
  // checkout that failed is publish's failure, with its reason, or its cancel
  // where it ran out of time, where Actions runs publish in an empty
  // workspace. There is nothing to download: the hand-over is on this disk.
  const push = await ask("push");
  const mintOutcome = push === undefined ? "failure" : "success";
  let publishOutcome = "";
  const publishDir = outputDir("update-branch:publish");
  if (push !== undefined && claimed && (status !== "conflicts" || agent.result === "success" || approved !== "")) {
    const publishLimit = limit(UPDATE_BRANCH_POSTING_MINUTES);
    let checkedOut = false;
    try {
      await checkOut(publishCheckout, push, publishLimit.signal);
      note("checkout", "success");
      checkedOut = true;
    } catch (error) {
      if (publishLimit.signal.aborted) {
        note("checkout", "timed out");
        publishOutcome = "cancelled";
      } else {
        note("checkout", `failure: ${message(error)}`);
        publishOutcome = "failure";
        notStarted("update-branch:publish", `The pull request's head could not be checked out to publish the refresh: ${message(error)}`);
      }
    }
    if (checkedOut) {
      const published = await run(
        "update-branch:publish",
        {
          ...common,
          GH_TOKEN: push,
          LOOP_TOKEN: push,
          LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
          // The App's login, the account an arm is read back by: without it a
          // clean refresh carries no \`agent-merge\` arm, and the merge gate
          // disarms what it was asked to refresh (#589).
          LOOP_LOGIN: job.appLogin,
          HEAD_SHA: job.headSha,
          STATUS: status,
          BASE_SHA: base,
          AGENT_RESULT: agent.result,
          CHECKOUT: publishCheckout,
          // The gate job's `allow-protected` (#891) and `approved` (#928), as its glue copies them.
          ALLOW_PROTECTED: gate["allowProtected"],
          APPROVED: approved,
          UPDATE_BRANCH_DIR: runnerDir,
          BUNDLE_DIR: bundleDir,
        },
        edges.runDir,
        publishLimit.signal,
      );
      publishOutcome = published.timedOut ? "cancelled" : published.ok ? "success" : "failure";
    }
    publishLimit.clear();
  }

  // 4. Conclude, however the run ended, with the `push` token. Where that was
  // refused it is told the mint failed, so it asks for `write` instead, for
  // its comment and labels: a second `push` would be refused for the reason
  // the first was.
  const concluding = push ?? (await ask("write"));
  if (concluding === undefined) {
    // Nothing can say so on the pull request, so the worker's log says why
    // the run ended as well.
    const ended = agent.timedOut
      ? `the refresh timed out after ${minutes} minutes`
      : `the gate's result was ${gateResult}, and the agent's ${agent.result}`;
    note("update-branch:conclude", `not run: the dispatcher granted no token to write the ending with, and the run had ended so: ${ended}`);
    return done();
  }
  const concludeLimit = limit(UPDATE_BRANCH_POSTING_MINUTES);
  await run(
    "update-branch:conclude",
    {
      ...common,
      GH_TOKEN: concluding,
      ORCHESTRATOR: SERVICE_ORCHESTRATOR,
      LOOP_TOKEN: concluding,
      LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
      HEAD_SHA: job.headSha,
      REFUSED: refused,
      GATE_RESULT: gateResult,
      GATE_REASON: gateReason,
      STATUS: status,
      APPROVED: approved,
      AGENT_RESULT: agent.result,
      TIMED_OUT: String(agent.timedOut),
      TIMEOUT_MINUTES: String(minutes),
      MINT_OUTCOME: mintOutcome,
      DOWNLOAD_OUTCOME: agentRan ? "success" : "",
      PUBLISH_OUTCOME: publishOutcome,
      PUBLISH_DIR: publishDir,
      PREPARE_DIR: outputDir("update-branch:prepare"),
      UPDATE_BRANCH_DIR: runnerDir,
      BUNDLE_DIR: bundleDir,
    },
    edges.runDir,
    concludeLimit.signal,
  );
  concludeLimit.clear();
  return done();
};

/**
 * **An implement job**: one regular issue built into a pull request, in
 * `implement.yml`'s order and under each of its jobs' and steps' `if:`s, which
 * the `Actions orchestrator:` blocks of spec §6 describe.
 *
 * 1. The gate job: a `write` token, then `implement:gate`, which defers an
 *    issue with sub-issues to implement-prd without a word, refuses, or
 *    claims the issue. A refusal (`refused` `true`) ends the run there, as on
 *    Actions it skips both jobs after the gate: no token is asked for after
 *    it, and neither the agent's job, publish nor conclude runs. A deferral
 *    (`deferred` `true` beside it) hands the issue to implement-prd's run in
 *    this same job (#902), holding the same item and lane: where Actions
 *    starts `implement-prd.yml` beside this workflow, the service starts one
 *    job, and the gates decide which run it is.
 * 2. The agent's job, where the gate succeeded and claimed the run: a `read`
 *    token, the checkout of `BASE_REF` by name; `implement:prepare`, with the
 *    same token, which creates the gate's `BRANCH` there at the commit the
 *    gate read the base at and fetches the rescue ref (#270); the
 *    repository's setup, in the sandbox; a fresh `read` token, then the
 *    runner, with it as `GH_TOKEN`; and `implement:bundle`, with no token,
 *    however those ended.
 * 3. The publish job, wherever the gate did not refuse, an undecided gate
 *    included: a `push` token, or where that is refused a `write` token, and
 *    where the gate claimed the run a checkout of the base, by name, of its
 *    own, which the bundle is checked in. Then, where the agent's job and the
 *    mint succeeded, `implement:publish` in it, which pushes, opens the
 *    pull request, deletes the rescue ref, links it on the issue and adds
 *    `agent:review`.
 * 4. `implement:conclude`, however the run ended, in the same checkout, with
 *    the `push` token, which it rescues a stopped run's commits with, or a
 *    `write` token where `push` was refused, and then no loop token.
 *
 * The runner never holds a token that writes: `push` is asked for only once
 * the agent's job is over, and handed to publish and conclude alone.
 *
 * **Every phase has a time limit**, as every job on Actions does: the gate
 * `IMPLEMENT_GATE_MINUTES`; the agent's job's steps share
 * `AGENT_TIMEOUT_MINUTES` (`fixTimeLimit`), and one still running at it is
 * ended and conclude told the run timed out; the bundle `BUNDLE_MINUTES`, so
 * a stopped run still hands its commits over; publish's checkout and publish
 * share `IMPLEMENT_POSTING_MINUTES`, and conclude has as long.
 */
const runImplement = async (job: ImplementJob, edges: JobEdges): Promise<readonly Phase[]> => {
  const started = startRun(job, edges);
  const { note, limit, outputDir, checkout, ask, run, runAgent, setup, notStarted, done } = started;
  const publishCheckout = path.join(edges.runDir, "publish-checkout");
  const runUrl = serviceRunUrl(job.appLogin, job.id);
  const rescueRef = issueRescueRef(job.issue);
  /**
   * The base branch by its name, as each of the reusable's jobs checks it
   * out, into `dir`, with `token`: `implement:prepare` and
   * `implement:publish` each find `BASE_SHA` in it themselves.
   */
  const checkOut = (dir: string, token: string, signal: AbortSignal): Promise<void> =>
    edges.git.checkout({ dir, repo: job.repo, branch: job.baseRef, sha: job.baseRef, baseRef: job.baseRef, token, committer: job.appLogin, signal });

  /** What every phase of this job is told: the issue, its base, the run's link, and the loop's account, the App's login (spec §4.1). */
  const common = {
    GH_REPO: job.repo,
    ISSUE_NUMBER: String(job.issue),
    ISSUE_TITLE: job.title,
    BASE_REF: job.baseRef,
    RUN_URL: runUrl,
    AGENT_LOOP_LOGINS: job.appLogin,
  };

  // 1. The gate job. It writes, its refusals, the permission probe and the
  // start comment, so its token is `write`, as the gate job's own token has
  // `issues: write`.
  let gateResult: JobResult = "failure";
  let gateReason: string | undefined;
  let gate: Readonly<Record<string, string>> = {};
  const claiming = await ask("write");
  if (claiming === undefined) {
    note("implement:gate", "not run: the dispatcher granted no token to claim the issue with");
  } else {
    const gateLimit = limit(IMPLEMENT_GATE_MINUTES);
    // The loop's token, the App's as the claiming one is, for the labeller an
    // approval of a staged change is read for (#903), as the gate job's mint
    // hands it on Actions.
    const gated = await run(
      "implement:gate",
      { ...common, GH_TOKEN: claiming, LOOP_TOKEN: claiming, LOOP_TOKEN_SOURCE: TOKEN_SOURCE, ISSUE_STATE: job.state },
      edges.runDir,
      gateLimit.signal,
    );
    gateLimit.clear();
    gate = decisions(gated.dir, "gate.json");
    gateResult = gated.timedOut ? "cancelled" : gated.ok ? "success" : "failure";
    gateReason = reason(gated.dir, "failure_reason.txt");
  }
  // The gate job's `refused`: empty where the gate decided nothing.
  const refused = gate["proceed"] === "true" ? "false" : gate["proceed"] === "false" ? "true" : "";
  // The issue has sub-issues: implement-prd's, whose run this job goes on to,
  // its gate first, which says nothing of this one's deferral (#902).
  if (refused === "true" && gateResult === "success" && gate["deferred"] === "true") {
    note("implement:gate", "deferred: the issue has sub-issues, so this job goes on to implement-prd's gate");
    return runImplementPrd(job, edges, started);
  }
  // The gate said it and took the label off: the agent's job and the publish
  // job do not run, so no token is asked for after it and conclude does not
  // run.
  if (refused === "true") {
    note("implement:gate", "refused or deferred: the run ends here, as neither job after the gate runs then");
    return done();
  }
  const branch = gate["branch"];
  const base = gate["base"] ?? "";

  // 2. The agent's job, where the gate succeeded and claimed the run.
  const minutes = fixTimeLimit(job.variables.AGENT_TIMEOUT_MINUTES);
  const agent: { result: JobResult; timedOut: boolean } = { result: "skipped", timedOut: false };
  const bundleDir = outputDir("implement:bundle");
  // How `implement:bundle` ended, as the bundle step's `outcome`: one stopped
  // at its limit writes nothing, which conclude must not read as no commits.
  let bundleOutcome = "";
  // An approved staged change (#903) is pushed by publish with no agent, as
  // the gate job's `approved` skips the agent's job.
  const approved = gate["approved"] ?? "";
  const approving = gateResult === "success" && refused === "false" && approved !== "";
  if (gateResult === "success" && refused === "false" && approved === "") {
    agent.result = "success";
    const agentLimit = limit(minutes);
    /** The agent's job ran past its time limit, which ends it as Actions ends a job at its `timeout-minutes`. */
    const timedOut = (): void => {
      agent.result = "cancelled";
      agent.timedOut = true;
    };
    const going = (): boolean => agent.result === "success";

    const read = await ask("read");
    if (read === undefined) {
      agent.result = "failure";
      notStarted("implement:prepare", "The service's dispatcher granted no token to read the repository with, so the issue was not built.");
    } else {
      try {
        await checkOut(checkout, read, agentLimit.signal);
        note("checkout", "success");
      } catch (error) {
        if (agentLimit.signal.aborted) {
          note("checkout", "timed out");
          timedOut();
        } else {
          note("checkout", `failure: ${message(error)}`);
          agent.result = "failure";
          notStarted("implement:prepare", `\`${job.baseRef}\` could not be checked out: ${message(error)}`);
        }
      }
    }
    if (going() && read !== undefined) {
      // The agent's job's read token, as on Actions, where it fetches the
      // rescue ref.
      const prepared = await run(
        "implement:prepare",
        { ...common, GH_TOKEN: read, CHECKOUT: checkout, BRANCH: branch, BASE_SHA: base, RESCUE_REF: rescueRef },
        edges.runDir,
        agentLimit.signal,
      );
      if (prepared.timedOut) timedOut();
      else if (!prepared.ok) agent.result = "failure";
    }
    if (going()) {
      const set = await setup(job.variables.AGENT_SETUP, agentLimit.signal);
      if (set.timedOut) timedOut();
      else if (!set.ok) {
        agent.result = "failure";
        notStarted("implement", set.failureReason ?? "The repository's setup (`AGENT_SETUP`) failed.");
      }
    }
    // The runner gets a `read` token of its own, minted as it starts, since
    // the setup before it can take a good part of the first one's hour.
    const runnerToken = going() ? await ask("read") : undefined;
    if (going() && runnerToken === undefined) {
      agent.result = "failure";
      notStarted("implement", "The service's dispatcher granted no token for the agent to read the issue with.");
    }
    if (going() && runnerToken !== undefined) {
      const built = await runAgent(
        "implement",
        {
          ...common,
          GH_TOKEN: runnerToken,
          ...job.variables,
          BRANCH: branch,
          RESCUE_REF: rescueRef,
        },
        checkout,
        agentLimit.signal,
      );
      if (built.timedOut) timedOut();
      else if (!built.ok) agent.result = "failure";
    }
    agentLimit.clear();

    // However the steps before it ended, as the bundle step's `always()`, so
    // a stopped run hands its commits over for conclude to rescue (#270). It
    // is handed no token, and has a limit of its own, since the agent's may
    // have fired.
    const bundleLimit = limit(BUNDLE_MINUTES);
    const bundled = await run("implement:bundle", { CHECKOUT: checkout, BRANCH: branch, BASE_SHA: base }, edges.runDir, bundleLimit.signal);
    bundleLimit.clear();
    bundleOutcome = bundled.timedOut ? "cancelled" : bundled.ok ? "success" : "failure";
    if (bundled.timedOut && agent.result === "success") agent.result = "cancelled";
    else if (!bundled.ok && agent.result === "success") agent.result = "failure";
  }
  const agentRan = agent.result !== "skipped";

  // 3. The publish job, which runs wherever the gate did not refuse: its
  // token, then, where the gate claimed the run, a checkout of the base of
  // its own, which publish pushes from and conclude checks a stopped run's
  // bundle in before it rescues it; then, where the agent's job succeeded and
  // the mint did, publish. Where `push` was refused, conclude is handed a
  // `write` token instead, for its comment and labels, and the checkout is
  // made with that. A checkout that failed is publish's failure, with its
  // reason, or its cancel where it ran out of time, where Actions skips
  // publish. There is nothing to download: the hand-over is on this disk.
  const push = await ask("push");
  const mintOutcome = push === undefined ? "failure" : "success";
  const concluding = push ?? (await ask("write"));
  const publishLimit = limit(IMPLEMENT_POSTING_MINUTES);
  let checkedOut = false;
  let checkoutFailed: { readonly timedOut: boolean; readonly why: string } | undefined;
  if (refused === "false" && concluding !== undefined) {
    try {
      await checkOut(publishCheckout, concluding, publishLimit.signal);
      note("checkout", "success");
      checkedOut = true;
    } catch (error) {
      const timedOut = publishLimit.signal.aborted;
      note("checkout", timedOut ? "timed out" : `failure: ${message(error)}`);
      checkoutFailed = { timedOut, why: message(error) };
    }
  }
  let publishOutcome = "";
  const publishDir = outputDir("implement:publish");
  if (push !== undefined && (agent.result === "success" || approving)) {
    if (checkoutFailed !== undefined) {
      publishOutcome = checkoutFailed.timedOut ? "cancelled" : "failure";
      if (!checkoutFailed.timedOut) {
        notStarted("implement:publish", `\`${job.baseRef}\` could not be checked out to publish the branch: ${checkoutFailed.why}`);
      }
    }
    if (checkedOut) {
      const published = await run(
        "implement:publish",
        {
          ...common,
          GH_TOKEN: push,
          LOOP_TOKEN: push,
          LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
          BRANCH: branch,
          BASE_SHA: base,
          BRANCH_TIP: gate["tip"],
          // The gate job's `allow-protected` (#891) and `approved` (#903), as its glue copies them.
          ALLOW_PROTECTED: gate["allowProtected"],
          APPROVED: approved,
          RESCUE_REF: rescueRef,
          CHECKOUT: publishCheckout,
          BUNDLE_DIR: bundleDir,
        },
        edges.runDir,
        publishLimit.signal,
      );
      publishOutcome = published.timedOut ? "cancelled" : published.ok ? "success" : "failure";
    }
  }
  publishLimit.clear();

  // 4. Conclude, however the run ended, with the `push` token. Where that was
  // refused it is told the mint failed, and holds the `write` token, which is
  // all its comment and labels need, and no loop token, so it rescues nothing.
  if (concluding === undefined) {
    // Nothing can say so on the issue, so the worker's log says why the run
    // ended as well.
    const ended = agent.timedOut ? `the build timed out after ${minutes} minutes` : `the gate's result was ${gateResult}, and the agent's ${agent.result}`;
    note("implement:conclude", `not run: the dispatcher granted no token to write the ending with, and the run had ended so: ${ended}`);
    return done();
  }
  const concludeLimit = limit(IMPLEMENT_POSTING_MINUTES);
  await run(
    "implement:conclude",
    {
      ...common,
      GH_TOKEN: concluding,
      ORCHESTRATOR: SERVICE_ORCHESTRATOR,
      // The loop's token is the `push` token alone: empty where the mint
      // failed, as the publish job's is, so conclude rescues nothing then.
      LOOP_TOKEN: push,
      LOOP_TOKEN_SOURCE: push === undefined ? undefined : TOKEN_SOURCE,
      CHECKOUT: publishCheckout,
      RESCUE_REF: rescueRef,
      BRANCH: branch,
      BASE_SHA: base,
      REFUSED: refused,
      GATE_RESULT: gateResult,
      GATE_REASON: gateReason,
      AGENT_RESULT: agent.result,
      TIMED_OUT: String(agent.timedOut),
      TIMEOUT_MINUTES: String(minutes),
      MINT_OUTCOME: mintOutcome,
      DOWNLOAD_OUTCOME: agentRan ? "success" : "",
      PUBLISH_OUTCOME: publishOutcome,
      BUNDLE_OUTCOME: bundleOutcome,
      APPROVED: approved,
      PUBLISH_DIR: publishDir,
      PREPARE_DIR: outputDir("implement:prepare"),
      IMPLEMENT_DIR: outputDir("implement"),
      BUNDLE_DIR: bundleDir,
    },
    edges.runDir,
    concludeLimit.signal,
  );
  concludeLimit.clear();
  return done();
};

/**
 * Why an implement job that `implement:gate` handed over for sub-issues ended
 * failed where `implement-prd:gate` then found none (#902): nothing was built
 * or written, and the label is still on.
 */
export const SUB_ISSUES_CHANGED = (issue: number): string =>
  `#${issue} had sub-issues when \`implement:gate\` read it and none when \`implement-prd:gate\` did, so its sub-issues changed while this run started, and nothing was built. Remove \`${IMPLEMENT_LABEL}\` and add it again.`;

/**
 * **An implement-prd job**: one run of a PRD's chain, in `implement-prd.yml`'s
 * order and under each of its jobs' and steps' `if:`s, which the `Actions
 * orchestrator:` blocks of spec §7 describe. An implement job runs it,
 * handing over `started`, its own run, where `implement:gate` deferred for
 * sub-issues (#902); an implement-prd job a worker holds from an earlier
 * release, dispatched beside an implement job, runs it on its own.
 *
 * Where it was handed over and its gate in turn defers because the issue has
 * no sub-issues, they were removed between the two gates' reads: neither run
 * builds, so the job ends failed, saying so, rather than silent with the
 * label on and nothing running.
 *
 * 1. The gate job: a `write` token, then `implement-prd:gate`, which defers a
 *    regular issue to implement without a word, refuses, or claims the PRD and
 *    decides what the run does: `build` the next slice, `open-only` a missing
 *    PRD PR, or `finishing`, hand the PRD PR over. A refusal or a deferral
 *    (`refused` `true`) ends the run there, as on Actions it skips every job
 *    after the gate: no token is asked for after it, and neither the
 *    catch-up, the agent's job, publish nor conclude runs.
 * 2. The catch-up job, only where the gate succeeded, claimed the run and
 *    decided to build, and found no approval of a staged slice (#928): a `push` token, a checkout of the base branch, and
 *    `implement-prd:catch-up` in it, which merges the base into the PRD
 *    branch and pushes, or parks the chain on a conflict.
 * 3. The agent's job, only where the catch-up succeeded and did not park: a
 *    `read` token, a checkout of the base branch, by name, of its own;
 *    `implement-prd:prepare`, with the same token, which fetches the PRD
 *    branch and checks it out at the tip the catch-up left, and the rescue
 *    branch; the repository's setup, in the sandbox; a fresh `read`
 *    token, then the runner, with it as `GH_TOKEN`; and
 *    `implement-prd:bundle`, with no token, however those ended.
 * 4. The publish job, wherever the gate did not refuse, an undecided gate
 *    included: a `push` token, or where that is refused a `write` token, and
 *    where the gate claimed the run a checkout of its own: of the tip the
 *    catch-up left, as the PRD branch, where it left one, which the bundle
 *    needs, and of the base branch by name otherwise. Then
 *    `implement-prd:publish`, only where the gate succeeded, the push token
 *    was granted and the checkout made, and the run is the finishing one,
 *    builds nothing, its agent's job succeeded, or the gate found an
 *    approval, which skips the catch-up and the agent's job; and
 *    `implement-prd:conclude`, however the run ended.
 *
 * The runner never holds a token that writes: `push` is asked for by the
 * catch-up, before the agent's job and in a checkout of its own, and again
 * once the agent's job is over, and handed to the commands alone.
 *
 * **Every phase has a time limit**, as every job on Actions does: the gate
 * `IMPLEMENT_PRD_GATE_MINUTES`; the catch-up's checkout and the catch-up
 * `CATCH_UP_MINUTES`; the agent's job's steps share `AGENT_TIMEOUT_MINUTES`
 * (`fixTimeLimit`), and one still running at it is ended and conclude told
 * the run timed out; the bundle `BUNDLE_MINUTES`, so a stopped build still
 * hands its commits over for the rescue; publish's checkout and publish share
 * `IMPLEMENT_PRD_POSTING_MINUTES`, and conclude has as long.
 */
const runImplementPrd = async (job: ImplementJob | ImplementPrdJob, edges: JobEdges, started?: Run): Promise<readonly Phase[]> => {
  const { note, limit, outputDir, checkout, ask, run, runAgent, setup, notStarted, done } = started ?? startRun(job, edges);
  const catchUpCheckout = path.join(edges.runDir, "catch-up-checkout");
  const publishCheckout = path.join(edges.runDir, "publish-checkout");
  const rescueRef = prdRescueRef(job.issue);

  /** What every phase of this job is told: the parent, its base, the run's link, and the loop's account, the App's login (spec §4.1). */
  const common = {
    GH_REPO: job.repo,
    ISSUE_NUMBER: String(job.issue),
    ISSUE_TITLE: job.title,
    BASE_REF: job.baseRef,
    RUN_URL: serviceRunUrl(job.appLogin, job.id),
    AGENT_LOOP_LOGINS: job.appLogin,
  };

  // 1. The gate job. It writes, its refusals, the permission probe, the start
  // comments and the slice building in the PRD PR's list, so its token is
  // `write`, as the gate job's own token has `issues: write` and
  // `pull-requests: write`.
  let gateResult: JobResult = "failure";
  let gateReason: string | undefined;
  let gate: Readonly<Record<string, string>> = {};
  let slice: { readonly number?: string; readonly title?: string } = {};
  const gateDir = outputDir("implement-prd:gate");
  const claiming = await ask("write");
  if (claiming === undefined) {
    note("implement-prd:gate", "not run: the dispatcher granted no token to claim the PRD with");
  } else {
    const gateLimit = limit(IMPLEMENT_PRD_GATE_MINUTES);
    // The loop's token, the App's as the claiming one is, for the labeller an
    // approval of a staged slice is read for (#928), as the gate job's mint
    // hands it on Actions.
    const gated = await run(
      "implement-prd:gate",
      { ...common, GH_TOKEN: claiming, LOOP_TOKEN: claiming, LOOP_TOKEN_SOURCE: TOKEN_SOURCE, ISSUE_STATE: job.state },
      edges.runDir,
      gateLimit.signal,
    );
    gateLimit.clear();
    gate = decisions(gated.dir, "gate.json");
    slice = sliceOf(gated.dir);
    gateResult = gated.timedOut ? "cancelled" : gated.ok ? "success" : "failure";
    gateReason = reason(gated.dir, "failure_reason.txt");
  }
  // The gate job's `refused`: empty where the gate decided nothing.
  const refused = gate["proceed"] === "true" ? "false" : gate["proceed"] === "false" ? "true" : "";
  // Handed over for sub-issues, and deferred for none: the issue changed
  // between the two reads, and neither gate went ahead (#902).
  if (refused === "true" && started !== undefined && gate["deferred"] === "true") {
    note("implement-prd:gate", `failure: ${SUB_ISSUES_CHANGED(job.issue)}`);
    return done();
  }
  // The gate said it and took the label off, or deferred a regular issue to
  // implement and says nothing by design: no job after the gate runs, so no
  // token is asked for after it and conclude does not run.
  if (refused === "true") {
    note("implement-prd:gate", "refused or deferred: the run ends here, as no job after the gate runs then");
    return done();
  }
  // The gate job's outputs, as its glue step copies them out of `gate.json`:
  // `build` and `finishing` empty where it decided nothing.
  const decision = gate["decision"];
  const build = decision === undefined ? "" : String(decision === "build");
  const finishing = decision === undefined ? "" : String(decision === "finishing");
  const prdBranch = gate["prdBranch"] ?? "";
  const prdTip = gate["prdTip"] ?? "";
  const prdPr = gate["prdPr"];
  const sub = slice.number;
  // An approved staged slice (#928): no catch-up and no agent, as the gate
  // job's `approved` skips both on Actions, and publish pushes it.
  const approved = gate["approvedChange"] ?? "";

  /**
   * A checkout into `dir`, with `token`: of the base branch by its name, as
   * each of the reusable's jobs checks it out, unless `head` is given, the tip
   * the catch-up left, which is then checked out as the PRD branch, with the
   * base fetched beside it. `implement-prd:prepare` fetches the PRD branch
   * and checks it out at that tip itself, so the agent's job takes the base.
   * The publish job takes `head` where there is one: the bundle is the PRD
   * branch less that tip, and `implement-prd:publish` and
   * `implement-prd:conclude` each check it before fetching anything, so the
   * checkout must already hold it. On Actions `fetch-depth: 0` fetches every
   * branch, the PRD branch among them; this checkout fetches the base alone,
   * with every tag, as `fetch-depth: 0` brings them.
   */
  const checkOut = (dir: string, token: string, signal: AbortSignal, head = ""): Promise<void> =>
    edges.git.checkout({
      dir,
      repo: job.repo,
      branch: head === "" ? job.baseRef : prdBranch,
      sha: head === "" ? job.baseRef : head,
      baseRef: job.baseRef,
      token,
      committer: job.appLogin,
      signal,
    });

  // 2. The catch-up job, where the gate succeeded, claimed the run and decided
  // to build. It pushes, the merge of the base, and parks on a conflict, so
  // its token is `push`.
  let catchUpResult: JobResult = "skipped";
  let caughtUp: Readonly<Record<string, string>> = {};
  if (gateResult === "success" && refused === "false" && build === "true" && approved === "") {
    const pushing = await ask("push");
    if (pushing === undefined) {
      catchUpResult = "failure";
      notStarted("implement-prd:catch-up", "The service's dispatcher granted no token to bring the PRD branch up to date with, so nothing was built.");
    } else {
      const catchUpLimit = limit(CATCH_UP_MINUTES);
      let checkedOut = false;
      try {
        await checkOut(catchUpCheckout, pushing, catchUpLimit.signal);
        note("checkout", "success");
        checkedOut = true;
      } catch (error) {
        if (catchUpLimit.signal.aborted) {
          note("checkout", "timed out");
          catchUpResult = "cancelled";
        } else {
          note("checkout", `failure: ${message(error)}`);
          catchUpResult = "failure";
          notStarted("implement-prd:catch-up", `\`${job.baseRef}\` could not be checked out to bring the PRD branch up to date, so nothing was built: ${message(error)}`);
        }
      }
      if (checkedOut) {
        const caught = await run(
          "implement-prd:catch-up",
          {
            ...common,
            GH_TOKEN: pushing,
            LOOP_TOKEN: pushing,
            LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
            PRD_BRANCH: prdBranch,
            PRD_TIP: prdTip,
            PRD_PR: prdPr,
            SUB: sub,
            CHECKOUT: catchUpCheckout,
          },
          edges.runDir,
          catchUpLimit.signal,
        );
        caughtUp = decisions(caught.dir, "catch-up.json");
        catchUpResult = caught.timedOut ? "cancelled" : caught.ok ? "success" : "failure";
      }
      catchUpLimit.clear();
    }
  }
  // The catch-up job's outputs: whether it parked, the merge it pushed, and the tip it left.
  const parked = caughtUp["parked"] ?? "";
  const head = caughtUp["head"] ?? "";

  // 3. The agent's job, where the gate and the catch-up succeeded and the
  // catch-up did not park the chain.
  const minutes = fixTimeLimit(job.variables.AGENT_TIMEOUT_MINUTES);
  const agent: { result: JobResult; timedOut: boolean } = { result: "skipped", timedOut: false };
  const runnerDir = outputDir("implement-prd");
  const bundleDir = outputDir("implement-prd:bundle");
  if (gateResult === "success" && refused === "false" && build === "true" && approved === "" && catchUpResult === "success" && parked !== "true") {
    agent.result = "success";
    const agentLimit = limit(minutes);
    /** The agent's job ran past its time limit, which ends it as Actions ends a job at its `timeout-minutes`. */
    const timedOut = (): void => {
      agent.result = "cancelled";
      agent.timedOut = true;
    };
    const going = (): boolean => agent.result === "success";

    const read = await ask("read");
    if (read === undefined) {
      agent.result = "failure";
      notStarted("implement-prd:prepare", "The service's dispatcher granted no token to read the repository with, so nothing was built.");
    } else {
      try {
        await checkOut(checkout, read, agentLimit.signal);
        note("checkout", "success");
      } catch (error) {
        if (agentLimit.signal.aborted) {
          note("checkout", "timed out");
          timedOut();
        } else {
          note("checkout", `failure: ${message(error)}`);
          agent.result = "failure";
          notStarted("implement-prd:prepare", `\`${job.baseRef}\` could not be checked out to build on, so nothing was built: ${message(error)}`);
        }
      }
    }
    if (going() && read !== undefined) {
      // The agent's job's read token, as on Actions, where it fetches the PRD
      // branch and the rescue ref.
      const prepared = await run(
        "implement-prd:prepare",
        { ...common, GH_TOKEN: read, CHECKOUT: checkout, PRD_BRANCH: prdBranch, PRD_TIP: prdTip, BASE_SHA: head, SUB: sub, RESCUE_REF: rescueRef },
        edges.runDir,
        agentLimit.signal,
      );
      if (prepared.timedOut) timedOut();
      else if (!prepared.ok) agent.result = "failure";
    }
    if (going()) {
      const set = await setup(job.variables.AGENT_SETUP, agentLimit.signal);
      if (set.timedOut) timedOut();
      else if (!set.ok) {
        agent.result = "failure";
        notStarted("implement-prd", set.failureReason ?? "The repository's setup (`AGENT_SETUP`) failed.");
      }
    }
    // The runner gets a `read` token of its own, minted as it starts, since
    // the setup before it can take a good part of the first one's hour.
    const runnerToken = going() ? await ask("read") : undefined;
    if (going() && runnerToken === undefined) {
      agent.result = "failure";
      notStarted("implement-prd", "The service's dispatcher granted no token for the agent to read the PRD with.");
    }
    if (going() && runnerToken !== undefined) {
      const built = await runAgent(
        "implement-prd",
        {
          ...common,
          GH_TOKEN: runnerToken,
          ...job.variables,
          BRANCH: prdBranch,
          SUB_NUMBER: sub,
          SUB_TITLE: slice.title,
          RESCUE_REF: rescueRef,
        },
        checkout,
        agentLimit.signal,
      );
      if (built.timedOut) timedOut();
      else if (!built.ok) agent.result = "failure";
    }
    agentLimit.clear();

    // However the steps before it ended, as the bundle step's `always()`, so
    // a stopped build hands its commits over for conclude to rescue. It is
    // handed no token.
    const bundleLimit = limit(BUNDLE_MINUTES);
    const bundled = await run("implement-prd:bundle", { CHECKOUT: checkout, PRD_BRANCH: prdBranch, BASE_SHA: head }, edges.runDir, bundleLimit.signal);
    bundleLimit.clear();
    if (bundled.timedOut && agent.result === "success") agent.result = "cancelled";
    else if (!bundled.ok && agent.result === "success") agent.result = "failure";
  }
  const agentRan = agent.result !== "skipped";

  // 4. The publish job, which runs wherever the gate did not refuse. Its
  // token, then, where the gate claimed the run, a checkout of its own: of
  // the tip the catch-up left, as the PRD branch, where it left one, since
  // the bundle is built on it and publish and conclude's rescue check it
  // there before fetching anything; of the base by name otherwise. Where
  // `push` was refused,
  // conclude is told the mint failed and is handed a `write` token instead,
  // for its comment and labels, and the checkout is made with that. There is
  // nothing to download: the hand-over is on this disk.
  const push = await ask("push");
  const mintOutcome = push === undefined ? "failure" : "success";
  const concluding = push ?? (await ask("write"));
  const publishLimit = limit(IMPLEMENT_PRD_POSTING_MINUTES);
  let checkedOut = false;
  let checkoutFailed: { readonly timedOut: boolean; readonly why: string } | undefined;
  if (refused === "false" && concluding !== undefined) {
    try {
      // On an approval, the PRD branch at the tip the gate read, which the
      // approved slice has to build on, as `fetch-depth: 0` brings it on Actions.
      await checkOut(publishCheckout, concluding, publishLimit.signal, head === "" && approved !== "" ? prdTip : head);
      note("checkout", "success");
      checkedOut = true;
    } catch (error) {
      const timedOut = publishLimit.signal.aborted;
      note("checkout", timedOut ? "timed out" : `failure: ${message(error)}`);
      checkoutFailed = { timedOut, why: message(error) };
    }
  }
  // "Publish the slice" runs where the gate succeeded and the run is the
  // finishing one, builds nothing, or its agent's job succeeded, and every
  // step before it in the publish job did, the mint and the checkout among
  // them. A checkout that failed is publish's failure, with its reason, or
  // its cancel where it ran out of time, where Actions skips publish; a
  // publish its own `if:` skips is `skipped`, which conclude reads for a
  // parked chain.
  const publishes = gateResult === "success" && (finishing === "true" || build === "false" || agent.result === "success" || (build === "true" && approved !== ""));
  let publishOutcome = "skipped";
  const publishDir = outputDir("implement-prd:publish");
  if (publishes && push !== undefined && checkoutFailed !== undefined) {
    publishOutcome = checkoutFailed.timedOut ? "cancelled" : "failure";
    if (!checkoutFailed.timedOut) {
      notStarted("implement-prd:publish", `\`${head === "" ? job.baseRef : prdBranch}\` could not be checked out to publish with: ${checkoutFailed.why}`);
    }
  }
  if (publishes && push !== undefined && checkedOut) {
    const published = await run(
      "implement-prd:publish",
      {
        ...common,
        GH_TOKEN: push,
        LOOP_TOKEN: push,
        LOOP_TOKEN_SOURCE: TOKEN_SOURCE,
        CHECKOUT: publishCheckout,
        GATE_DIR: gateDir,
        BUNDLE_DIR: bundleDir,
        PRD_BRANCH: prdBranch,
        PRD_TIP: prdTip,
        BUILD: build,
        FINISHING: finishing,
        PRD_PR: prdPr,
        LANDED: gate["landed"],
        BASE_SHA: head,
        SUB: sub,
        RESCUE_REF: rescueRef,
        // The gate job's `allow-protected` (#891) and `approved` (#928), as its glue copies them.
        ALLOW_PROTECTED: gate["allowProtected"],
        APPROVED: approved,
      },
      edges.runDir,
      publishLimit.signal,
    );
    publishOutcome = published.timedOut ? "cancelled" : published.ok ? "success" : "failure";
  }
  publishLimit.clear();

  // Conclude, however the run ended.
  if (concluding === undefined) {
    // Nothing can say so on the parent, so the worker's log says why the run
    // ended as well.
    const ended = agent.timedOut
      ? `the build timed out after ${minutes} minutes`
      : `the gate's result was ${gateResult}, the catch-up's ${catchUpResult}, and the agent's ${agent.result}`;
    note("implement-prd:conclude", `not run: the dispatcher granted no token to write the ending with, and the run had ended so: ${ended}`);
    return done();
  }
  const concludeLimit = limit(IMPLEMENT_PRD_POSTING_MINUTES);
  await run(
    "implement-prd:conclude",
    {
      ...common,
      GH_TOKEN: concluding,
      ORCHESTRATOR: SERVICE_ORCHESTRATOR,
      // The loop's token is the `push` token alone: empty where the mint
      // failed, as the publish job's is, so conclude rescues nothing then.
      LOOP_TOKEN: push,
      LOOP_TOKEN_SOURCE: push === undefined ? undefined : TOKEN_SOURCE,
      CHECKOUT: publishCheckout,
      RESCUE_REF: rescueRef,
      REFUSED: refused,
      BUILD: build,
      FINISHING: finishing,
      PRD_BRANCH: prdBranch,
      PRD_PR: prdPr,
      SUB: sub,
      BASE_SHA: head,
      MERGED: caughtUp["merged"],
      APPROVED: approved,
      GATE_RESULT: gateResult,
      GATE_REASON: gateReason,
      CATCH_UP_RESULT: catchUpResult,
      AGENT_RESULT: agent.result,
      TIMED_OUT: String(agent.timedOut),
      TIMEOUT_MINUTES: String(minutes),
      MINT_OUTCOME: mintOutcome,
      // The agent's hand-over is fetched on a build alone, and is missing
      // where the agent's job did not run, as an artifact never uploaded is.
      DOWNLOAD_OUTCOME: build === "true" && approved === "" ? (agentRan ? "success" : "failure") : "skipped",
      PUBLISH_OUTCOME: publishOutcome,
      GATE_DIR: gateDir,
      // Holds a reason only where the catch-up failed, as its hand-over is
      // uploaded only then.
      CATCH_UP_DIR: outputDir("implement-prd:catch-up"),
      PREPARE_DIR: outputDir("implement-prd:prepare"),
      IMPLEMENT_PRD_DIR: runnerDir,
      BUNDLE_DIR: bundleDir,
      PUBLISH_DIR: publishDir,
    },
    edges.runDir,
    concludeLimit.signal,
  );
  concludeLimit.clear();
  return done();
};

/**
 * **A follow-ups job**: the filing run on one closed pull request, as
 * `follow-ups.yml`'s one job runs it, which the `Actions orchestrator:`
 * blocks of spec §11 describe.
 *
 * 1. A `write` token, the job's one: `follow-ups:file` files the stubs,
 *    posts the report and takes the marker off with it, as the job's token
 *    has `issues: write` and `pull-requests: write`.
 * 2. `follow-ups:file`, held to the job's `FOLLOW_UPS_MINUTES`.
 * 3. `follow-ups:conclude`, however file ended, told how and whether it ran
 *    out of time, and pointed at its directory, with the same token.
 *
 * No checkout, no setup and no agent: nothing here reads the repository's
 * code. Each command runs in the run's own directory.
 *
 * **One at a time per pull request is the lock.** Actions holds this job in
 * the pull request's concurrency group, so a label added while a merge's run
 * files cannot file twice. Here the worker's queue (`lanes`) runs one job at a
 * time for each pull request, in the order they arrived, whatever lane each
 * runs in and however many slots the agent lane has (#627), so the second run
 * finds the marker the first took off and ends silently. That holds on one
 * worker only: the chain per item is in its memory.
 */
const runFollowUps = async (job: FollowUpsJob, edges: JobEdges): Promise<readonly Phase[]> => {
  const { note, limit, ask, run, done } = startRun(job, edges);
  const common = { GH_REPO: job.repo, PR_NUMBER: String(job.pr) };

  const write = await ask("write");
  if (write === undefined) {
    // Nothing can say so on the pull request, so the worker's log says it.
    // The marker stays on, so adding it again is the retry.
    note("follow-ups:file", "not run: the dispatcher granted no token to file with, so neither it nor follow-ups:conclude ran, and nothing was written");
    return done();
  }

  const fileLimit = limit(FOLLOW_UPS_MINUTES);
  const filed = await run("follow-ups:file", { ...common, GH_TOKEN: write, AGENT_LOOP_LOGINS: job.appLogin }, edges.runDir, fileLimit.signal);
  fileLimit.clear();

  // `always()` on Actions, cancel and timeout included: conclude gets a limit
  // of its own, as a step after a timed-out one still runs there.
  const concludeLimit = limit(FOLLOW_UPS_MINUTES);
  await run(
    "follow-ups:conclude",
    {
      ...common,
      GH_TOKEN: write,
      RUN_URL: serviceRunUrl(job.appLogin, job.id),
      // A time limit ends a job on Actions as a cancel, which the measuring
      // step then reads as a timeout.
      JOB_STATUS: filed.timedOut ? "cancelled" : filed.ok ? "success" : "failure",
      TIMED_OUT: String(filed.timedOut),
      TIMEOUT_MINUTES: String(FOLLOW_UPS_MINUTES),
      FILE_DIR: filed.dir,
    },
    edges.runDir,
    concludeLimit.signal,
  );
  concludeLimit.clear();
  return done();
};

/**
 * `merge:gate`'s wait bound on the service, `CHECK_WAIT_SECONDS`: none. On
 * Actions the gate polls for up to the review's CI wait; here a polling gate
 * would hold the light lane, which follow-ups and update-branch's clean merges
 * run in too, and the dispatcher's deliveries, a push, a check suite's
 * completion and a final status, start it again instead (#591).
 */
export const MERGE_WAIT_SECONDS = 0;

/**
 * **A merge job** (#591): one start of the gate on a pull request carrying
 * `agent:merge`, as `merge.yml`'s one job runs it, which the `Actions
 * orchestrator:` blocks of spec §12 describe.
 *
 * 1. A `write` token, then `merge:gate`, with the loop's token the same one,
 *    the App's login as the account an arm is read back by, and a wait bound
 *    of `MERGE_WAIT_SECONDS`.
 * 2. Where the gate succeeded and decided `merge`, a `push` token, then
 *    `merge:publish` with it: a pull request changing `.github/workflows/`
 *    merges only with Workflows: write. The only phase that holds one.
 * 3. A fresh `write` token, or the gate's where it is refused, then
 *    `merge:conclude`, however the run went, told how.
 *
 * No checkout, no setup, no sandbox and no runner: nothing here reads the
 * pull request's code, so Contents: write with Workflows: write is never
 * where an agent runs. Each command runs in the run's own directory. The gate
 * and publish share the job's `MERGE_MINUTES`, and conclude gets as many of
 * its own.
 */
const runMerge = async (job: MergeJob, edges: JobEdges): Promise<readonly Phase[]> => {
  const { note, limit, outputDir, ask, run, notStarted, done } = startRun(job, edges);
  const common = { GH_REPO: job.repo, PR_NUMBER: String(job.pr), AGENT_LOOP_LOGINS: job.appLogin };
  const loop = (token: string) => ({ GH_TOKEN: token, LOOP_TOKEN: token, LOOP_TOKEN_SOURCE: TOKEN_SOURCE, LOOP_LOGIN: job.appLogin });

  const write = await ask("write");
  if (write === undefined) {
    // Nothing can say so on the pull request, so the worker's log says it.
    // The label stays on, so the next delivery, or adding it again, is the retry.
    note("merge:gate", "not run: the dispatcher granted no token to decide with, so neither it nor merge:conclude ran, and nothing was written");
    return done();
  }

  const jobLimit = limit(MERGE_MINUTES);
  const gated = await run(
    "merge:gate",
    {
      ...common,
      ...loop(write),
      BASE_REF: job.baseRef,
      ACTION: job.action,
      SENDER: job.sender,
      HEAD_SHA: job.headSha,
      // The dispatcher refuses a fork's delivery, so the head is the repository's.
      HEAD_REPO: job.repo,
      PR_STATE: job.state,
      PR_MERGED: String(job.merged),
      PR_DRAFT: String(job.draft),
      CHECK_WAIT_SECONDS: String(MERGE_WAIT_SECONDS),
    },
    edges.runDir,
    jobLimit.signal,
  );
  let ended = gated;
  if (gated.ok && decisions(gated.dir, "gate.json")["decision"] === "merge") {
    const push = await ask("push");
    if (push === undefined) {
      notStarted("merge:publish", "The dispatcher granted no `push` token to merge with, so nothing was merged. The worker's log has the reason.");
      ended = { ok: false, timedOut: false, dir: gated.dir };
    } else {
      ended = await run("merge:publish", { ...common, ...loop(push), BASE_REF: job.baseRef, GATE_DIR: gated.dir }, edges.runDir, jobLimit.signal);
    }
  }
  jobLimit.clear();

  // `always()` on Actions, cancel and timeout included: conclude gets a limit
  // of its own, as a step after a timed-out one still runs there.
  const concluding = (await ask("write")) ?? write;
  const concludeLimit = limit(MERGE_MINUTES);
  await run(
    "merge:conclude",
    {
      ...common,
      GH_TOKEN: concluding,
      // A time limit ends a job on Actions as a cancel, which the measuring
      // step then reads as a timeout.
      JOB_STATUS: ended.timedOut ? "cancelled" : ended.ok ? "success" : "failure",
      TIMED_OUT: String(ended.timedOut),
      TIMEOUT_MINUTES: String(MERGE_MINUTES),
      GATE_DIR: gated.dir,
      PUBLISH_DIR: outputDir("merge:publish"),
    },
    edges.runDir,
    concludeLimit.signal,
  );
  concludeLimit.clear();
  return done();
};

/**
 * **A setup check** (#821): the repository's setup and its verify command,
 * run on its default branch in the sandbox a real job gets, with no agent, and
 * reported on the issue that asked. The one kind with no reusable behind it:
 * on Actions a caller's `setup:` already runs in every agent's job. It follows
 * the agent's job of `implement.yml` up to its runner, and stops there.
 *
 * 1. A `read` token, then the checkout of the default branch at its head, by
 *    its name, as implement's agent's job checks it out.
 * 2. The toolchain (#822), through the toolchain primitive: `mise install`
 *    in the sandbox where the checkout has a `mise.toml`, as an agent's job
 *    runs it before its setup. Without one it is skipped, and the check goes
 *    on.
 * 3. Where the toolchain passed or was skipped, `AGENT_SETUP`, through the
 *    sandbox primitive: in the sandbox, in the checkout, with no token, the
 *    sandbox's proxy its only way out. Unset is skipped, and the check goes on.
 * 4. Where the setup passed or was skipped, `AGENT_VERIFY` the same way, as a
 *    phase of its own. Unset is skipped.
 * 5. A `write` token, then `setup-check:report`, however the steps before it
 *    ended, handed how each did: the report and the label's removal are its.
 *
 * **No agent is started**, so no runner is, and no `read` token is minted for
 * one. Steps 1 to 4 share the agent's job's limit, `AGENT_TIMEOUT_MINUTES`
 * (`fixTimeLimit`), since they are what that job runs before its agent; the
 * report gets `SETUP_CHECK_REPORT_MINUTES` of its own. Where no `write` token
 * is granted the report cannot run, the label stays on, and the worker's log
 * says why; the next scan runs the check again.
 */
const runSetupCheck = async (job: SetupCheckJob, edges: JobEdges): Promise<readonly Phase[]> => {
  const { note, limit, checkout, ask, run, toolchain, sandboxed, done } = startRun(job, edges);
  const minutes = fixTimeLimit(job.variables.AGENT_TIMEOUT_MINUTES);
  const checkLimit = limit(minutes);

  let checkoutResult: "passed" | "failed" | "timed-out" = "failed";
  let checkoutReason = "";
  const read = await ask("read");
  if (read === undefined) {
    checkoutReason = "the service's dispatcher granted no token to read the repository with";
    note("checkout", `not run: ${checkoutReason}`);
  } else {
    try {
      await edges.git.checkout({ dir: checkout, repo: job.repo, branch: job.baseRef, sha: job.baseRef, baseRef: job.baseRef, token: read, committer: job.appLogin, signal: checkLimit.signal });
      note("checkout", "success");
      checkoutResult = "passed";
    } catch (error) {
      if (checkLimit.signal.aborted) {
        note("checkout", "timed out");
        checkoutResult = "timed-out";
      } else {
        note("checkout", `failure: ${message(error)}`);
        checkoutReason = `\`${job.baseRef}\` could not be checked out: ${message(error)}`;
      }
    }
  }

  /** A step as the report is told it: how it ran, or that it was not run, since one before it did not pass. */
  type Step = Omit<SandboxedRan, "result" | "failureReason"> & { readonly result: SandboxedRan["result"] | "not-run" };
  type ToolchainStep = Omit<ToolchainRan, "result" | "failureReason"> & { readonly result: ToolchainRan["result"] | "not-run" };
  const notRun = { result: "not-run" } as const;
  const tools: ToolchainStep = checkoutResult === "passed" ? await toolchain(checkLimit.signal) : notRun;
  const toolsPassed = tools.result === "passed" || tools.result === "skipped";
  const setup: Step = toolsPassed ? await sandboxed("AGENT_SETUP", job.variables.AGENT_SETUP, checkLimit.signal) : notRun;
  if (checkoutResult === "passed" && !toolsPassed) note(SETUP_PHASE, "not run: the toolchain mise.toml asks for was not installed");
  const setupPassed = setup.result === "passed" || setup.result === "unset";
  const verify: Step = setupPassed ? await sandboxed("AGENT_VERIFY", job.variables.AGENT_VERIFY, checkLimit.signal) : notRun;
  if (!setupPassed) {
    const why = checkoutResult !== "passed" ? "the checkout did not finish" : toolsPassed ? "the setup did not pass" : "the toolchain mise.toml asks for was not installed";
    note(VERIFY_PHASE, `not run: ${why}`);
  }
  checkLimit.clear();

  const write = await ask("write");
  if (write === undefined) {
    // Nothing can say so on the issue, so the worker's log says it. The label
    // stays on, so the next scan runs the check again.
    note("setup-check:report", "not run: the dispatcher granted no token to report with, so nothing was written and the label stays on");
    return done();
  }
  const reportLimit = limit(SETUP_CHECK_REPORT_MINUTES);
  await run(
    "setup-check:report",
    {
      GH_REPO: job.repo,
      GH_TOKEN: write,
      ISSUE_NUMBER: String(job.issue),
      BASE_REF: job.baseRef,
      RUN_URL: serviceRunUrl(job.appLogin, job.id),
      CHECKOUT: checkoutResult === "passed" ? checkout : "",
      TIMEOUT_MINUTES: String(minutes),
      CHECKOUT_RESULT: checkoutResult,
      CHECKOUT_REASON: checkoutReason,
      TOOLCHAIN_RESULT: tools.result,
      TOOLCHAIN_EXIT: tools.exit === undefined ? "" : String(tools.exit),
      TOOLCHAIN_OUTPUT: tools.output ?? "",
      SETUP_RESULT: setup.result,
      SETUP_EXIT: setup.exit === undefined ? "" : String(setup.exit),
      SETUP_OUTPUT: setup.output ?? "",
      VERIFY_RESULT: verify.result,
      VERIFY_EXIT: verify.exit === undefined ? "" : String(verify.exit),
      VERIFY_OUTPUT: verify.output ?? "",
    },
    edges.runDir,
    reportLimit.signal,
  );
  reportLimit.clear();
  return done();
};

/** What the job door needs: the shared secret, the worker's own release, and where an accepted job goes. */
export interface WorkerDoorEdges {
  readonly secret: string;
  readonly version: string;
  /** Queues the job; called only for one that is accepted. */
  readonly accept: (job: Job) => void;
}

const answer = (status: number, body: unknown): DoorResponse => ({ status, body: JSON.stringify(body) });

/**
 * **The job door.** A job whose signature does not verify is refused, `401`,
 * as is one that is not a job, `400`, and one from a dispatcher of another
 * release, `409`: the job's format only has to hold within one. Every other is
 * answered `202` and queued.
 */
export const jobDoor =
  (edges: WorkerDoorEdges) =>
  (request: DoorRequest): DoorResponse => {
    if (!verifySignature(edges.secret, request.body, request.headers[SIGNATURE_HEADER])) return answer(401, { refusal: "bad signature" });
    let body: unknown;
    try {
      body = JSON.parse(request.body.toString("utf8"));
    } catch {
      return answer(400, { refusal: "the body is not JSON" });
    }
    // The release first (#601): a job from another reads as malformed wherever the format moved, and the mismatch is the cause.
    const { version, id } = typeof body === "object" && body !== null ? (body as Readonly<Record<string, unknown>>) : {};
    if (typeof version === "string" && version !== "" && version !== edges.version) {
      const which = typeof id === "string" && id !== "" ? `job ${id}` : "the job";
      return answer(409, { refusal: `${which} is from a dispatcher at ${version}, and this worker is at ${edges.version}` });
    }
    const job = parseJob(body);
    if (typeof job === "string") return answer(400, { refusal: job });
    edges.accept(job);
    return answer(202, { accepted: job.id });
  };

/** What the held door needs: the shared secret, what the worker holds now, and how it drops a queued job. */
export interface HeldDoorEdges {
  readonly secret: string;
  /** Every job queued or running, in the order they arrived. */
  readonly held: () => readonly Job[];
  /** Takes every queued job `dropped` matches out of the queue, never one that has started, so it never runs. */
  readonly drop: (dropped: (job: Job) => boolean) => readonly Job[];
  /** The worker's clock, which a question's `asked` is held to. */
  readonly now?: () => Date;
  /**
   * The whole answer (#882), read once any drop is done: the worker's
   * release, start, hold and lanes, and each job with how far it has got.
   * Where unset, the answer is each job's id, kind, repository and number alone.
   */
  readonly reply?: () => HeldReply;
}

/**
 * **The held door** (#581). The dispatcher's scan asks, signed with the
 * shared secret as a job is, which jobs the worker has queued or is running,
 * so a label a job is already held for is not dispatched twice. A request
 * whose signature does not verify is refused, `401`, and one that is not the
 * question, `400`, as is one asked more than `HELD_REQUEST_MAX_AGE_MINUTES`
 * ago or `HELD_REQUEST_MAX_SKEW_MINUTES` ahead (#601), so a captured question
 * cannot be replayed later to empty the queue. The question names the
 * dispatcher instance asking (#597): every job queued from another is
 * dropped first, since no dispatcher running now would mint for it, and the
 * scan dispatches its item again. A job that has started is not, running in
 * either lane (`lanes`) or waiting for the agent lane: this door cannot stop
 * it, and it ends at its next token request. A question naming no
 * instance drops nothing (#601): it only reads. Every other request is
 * answered `200` with each job still held: its id, kind, repository and
 * number, and, where `reply` is given (#882), the worker's release, start,
 * hold and lanes, and how far each job has got (`HeldReply`).
 */
export const heldDoor =
  (edges: HeldDoorEdges) =>
  (request: DoorRequest): DoorResponse => {
    if (!verifySignature(edges.secret, request.body, request.headers[SIGNATURE_HEADER])) return answer(401, { refusal: "bad signature" });
    let body: unknown;
    try {
      body = JSON.parse(request.body.toString("utf8"));
    } catch {
      return answer(400, { refusal: "the body is not JSON" });
    }
    const asked = parseHeldRequest(body);
    if (typeof asked === "string") return answer(400, { refusal: asked });
    const age = ((edges.now ?? (() => new Date()))().getTime() - Date.parse(asked.asked)) / 60_000;
    if (age > HELD_REQUEST_MAX_AGE_MINUTES) {
      return answer(400, { refusal: `\`asked\` is ${asked.asked}, more than ${HELD_REQUEST_MAX_AGE_MINUTES} minutes ago by this worker's clock` });
    }
    if (-age > HELD_REQUEST_MAX_SKEW_MINUTES) {
      return answer(400, { refusal: `\`asked\` is ${asked.asked}, more than ${HELD_REQUEST_MAX_SKEW_MINUTES} minute ahead of this worker's clock` });
    }
    const { instance } = asked;
    if (instance !== undefined) edges.drop((job) => job.instance !== instance);
    return answer(200, edges.reply?.() ?? { jobs: edges.held().map(heldOf) });
  };

/** A queue, and what it holds. */
export interface Queue<T> {
  /** Puts `item` at the back. */
  readonly add: (item: T) => void;
  /** Every item queued or running, in the order they arrived: one leaves once its work has ended, or when it is dropped before its turn. */
  readonly held: () => readonly T[];
  /**
   * Takes every queued item `dropped` matches out of the queue, so its work
   * never starts, and answers them in the order they arrived. An item
   * whose work has started is never taken, waiting for a lane or not.
   */
  readonly drop: (dropped: (item: T) => boolean) => readonly T[];
  /**
   * Every item whose work is running, in the order they arrived: one in the
   * light lane at most, and up to the agent lane's slots there (#627).
   */
  readonly running: () => readonly T[];
}

/**
 * Which of the worker's two lanes a kind runs in (#582), decided by what the
 * kind *can* do, since whether a job starts an agent is often known only once
 * its gate or merge has run. `light` starts no agent: follow-ups. `agent` can
 * start one, and a gate that refuses ends it early in the same lane. A setup
 * check (#821) starts none, but is `agent` all the same: its setup and verify
 * run for as long as an agent's job's limit, which in the light lane would
 * hold a merge or a follow-ups job, and a hand-off keeping the agent lane's
 * front, behind a build.
 * `hand-off` runs in the light lane until it would start an agent, then waits
 * for the agent lane: update-branch, whose clean merge needs no agent.
 */
export const LANES: Readonly<Record<JobKind, "light" | "agent" | "hand-off">> = {
  review: "agent",
  fix: "agent",
  "update-branch": "hand-off",
  implement: "agent",
  "implement-prd": "agent",
  "follow-ups": "light",
  merge: "light",
  "setup-check": "agent",
};

/**
 * The items a job is ordered by: its own pull request or issue, and, for a
 * job on a pull request whose head is a loop branch, the issue that branch is
 * built for (`branchIssue`). A PRD PR's jobs and its parent's implement jobs
 * (and held implement-prd ones) push to one branch, the PRD branch, so they share a chain, as an issue
 * branch's PR shares one with its issue's implement jobs.
 */
const itemsOf = (job: Job): readonly string[] => {
  const { repo, number } = heldOf(job);
  const issue = "branch" in job ? branchIssue(job.branch) : undefined;
  return issue === undefined || issue === number ? [`${repo}#${number}`] : [`${repo}#${number}`, `${repo}#${issue}`];
};

/** A job the queue holds, and how far it has got. */
interface Held {
  readonly job: Job;
  readonly lane: (typeof LANES)[JobKind];
  /** The items it is for (`itemsOf`): two jobs sharing one never run at once. */
  readonly items: readonly string[];
  /** Waiting its turn; in the light lane; handed off and waiting for the agent lane; in one of the agent lane's slots. */
  state: HeldState;
  /** Ends a hand-off's wait, once it has the agent lane. */
  resume?: () => void;
  /** When it was queued, and when its work started, in milliseconds (#882). */
  readonly queuedAt: number;
  startedAt?: number;
  /** The phase its work is in now, where it is in one, and since when (#882). */
  phase?: { readonly name: string; readonly startedAt: number };
  /** Each phase its work has ended, in brief, the last `PHASES_MAX` (#882). */
  readonly completed: PhaseOutcome[];
}

/**
 * What the queue hands a job's work beside its wait for the agent lane
 * (#882): when the work started, and where it tells the queue each phase
 * beginning and ending, which the held door reports.
 */
export interface Progress {
  readonly startedAt: Date;
  readonly phase: (name: string) => void;
  readonly ended: (phase: PhaseOutcome) => void;
}

/** The worker's lanes, by the name the held door reports them by, and how a person reads it. */
const LANE_LABELS = { agent: "Agent", light: "Light" } as const;

/**
 * How long after the plan's usage limit resets the agent lane opens and the
 * dispatcher is asked to scan (#635): a margin for the two machines' clocks,
 * which the held door holds within a minute of each other, so the scan finds
 * the resume note's time passed.
 */
export const RESET_MARGIN_MINUTES = 2;

/** The clock the agent lane's hold reads (#635): now, in milliseconds, and a timer. */
export interface HoldClock {
  readonly now: () => number;
  /** Calls `then` once `ms` have passed. */
  readonly after: (ms: number, then: () => void) => void;
}

const REAL_CLOCK: HoldClock = {
  now: () => Date.now(),
  after: (ms, then) => {
    setTimeout(then, ms);
  },
};

/** The worker's queue: a queue of jobs, which the plan's usage limit can hold. */
export interface Lanes extends Queue<Job> {
  /**
   * Holds the agent lane until `until`, the instant the plan's usage limit
   * resets, and `RESET_MARGIN_MINUTES` after it (#635). A later instant
   * extends the hold; an earlier one changes nothing.
   */
  readonly limit: (until: Date) => void;
  /** When the agent lane's hold ends, or `undefined` where it is not held. */
  readonly heldUntil: () => Date | undefined;
  /**
   * The lanes and every job held, as the held door reports them (#882): each
   * lane's capacity, how many it runs and whether it is held, and each job's
   * lane, state, times, phase and the phases it has ended.
   */
  readonly report: () => Pick<HeldReply, "lanes" | "jobs">;
}

/**
 * **The worker's queue** (#582): two lanes beneath a chain per pull request or
 * issue. The light lane runs one job at a time; the agent lane runs up to
 * `agentLanes` (#627, `AGENT_LANES`, default `1`).
 *
 * - **The agent lane** runs `agent` jobs, and a `hand-off` job's agent part.
 *   A free slot goes to the earliest-arrived agent-lane entry that can take
 *   one, walking them in arrival order, each taking or keeping a slot until
 *   none is left:
 *   - one that can start now takes a slot: a hand-off that has asked for the
 *     lane (`agentLane`, handed to its work), or an agent job whose item is
 *     free;
 *   - one waiting only on work outside the agent lane **keeps** a slot: a
 *     hand-off that has not asked yet (in the light lane, or waiting for it),
 *     which then waits at its place until it asks or ends without asking, and
 *     an agent job whose item waits on a light job. Light work is short, so
 *     it keeps its place rather than be overtaken;
 *   - one whose item waits on an earlier agent-lane entry (an agent job, or a
 *     hand-off) is **passed over**, keeping no slot: that entry holds or keeps
 *     one already, and a later entry for another item may start meanwhile.
 *
 *   So no agent job starts ahead of an earlier job for its item, a hand-off
 *   included; none waits forever, since a slot is kept only for light work,
 *   which ends, or a hand-off, which asks or ends; and with one slot the lane
 *   runs strictly in arrival order, as before #627: two agent jobs never run
 *   at once, and no agent job waits behind one that arrived after it. One
 *   wait is added to strict arrival order: a `hand-off` job whose item is
 *   busy when the light lane comes free lets a later light job start first,
 *   and it and the agent jobs after it wait for that one.
 * - **The light lane** runs `light` jobs and a `hand-off` job until it asks
 *   for the agent lane, which frees the light lane for the next. It takes the
 *   first that arrived whose item is free, so a light job waiting on its item
 *   holds up no other.
 * - **Per item**, a job starts only once every job for its item that arrived
 *   before it has ended, so two jobs for one item run in arrival order and
 *   never overlap, whatever their lanes. A PRD chain is one item: its
 *   parent's jobs and its PRD PR's share the parent (`itemsOf`).
 *
 * - **While the plan's usage limit holds** (#635, `limit`), no agent slot
 *   starts anything: no agent job, and no hand-off's agent part, until the
 *   reset and its margin; a job already running is left to end. The light
 *   lane runs on meanwhile. At the end of the hold every queued job already
 *   past its deadline is dropped, the agent lane fills its slots with the rest
 *   by the rule above, and `reset` is called
 *   with the dropped ones, which asks the dispatcher to scan, so it
 *   dispatches each dropped job's item again. The hold is in memory only, so
 *   a restarted worker forgets it.
 *
 * Nothing else here reads a deadline: it is the dispatcher's, set at dispatch, so a
 * job's wait counts against it in either lane, a hold's included, and a job
 * late by its turn ends at its first token request. More slots never make a
 * job wait longer than one would. A job that throws does not stop the ones behind it, and one
 * dropped before its turn is passed over.
 */
export const lanes = (
  work: (job: Job, agentLane: () => Promise<void>, progress: Progress) => Promise<void>,
  onError: (error: unknown) => void,
  {
    clock = REAL_CLOCK,
    reset = () => {},
    agentLanes = 1,
  }: { readonly clock?: HoldClock; readonly reset?: (late: readonly Job[]) => void; readonly agentLanes?: number } = {},
): Lanes => {
  const entries: Held[] = [];
  let light: Held | undefined;
  /** The entries in one of the agent lane's slots. */
  const inAgentLane = (): Held[] => entries.filter((entry) => entry.state === "agent");
  /** When the agent lane's hold ends, in milliseconds, or `undefined` where it is not held. */
  let until: number | undefined;

  /** The jobs held that arrived before `entry` and share one of its items. */
  const aheadOnItem = (entry: Held): Held[] =>
    entries.slice(0, entries.indexOf(entry)).filter((before) => before.items.some((item) => entry.items.includes(item)));

  /** No job sharing one of its items arrived before it and is still held. */
  const itemFree = (entry: Held): boolean => aheadOnItem(entry).length === 0;

  const start = (entry: Held): void => {
    const startedAt = clock.now();
    entry.startedAt = startedAt;
    const progress: Progress = {
      startedAt: new Date(startedAt),
      phase: (name) => {
        entry.phase = { name, startedAt: clock.now() };
      },
      ended: (phase) => {
        entry.completed.push(phase);
        entry.completed.splice(0, entry.completed.length - PHASES_MAX);
        if (entry.phase?.name === phase.name) delete entry.phase;
      },
    };
    const agentLane = (): Promise<void> => {
      // Only a hand-off waits: any other job is already in the lane it ends in.
      if (entry.state !== "light" || entry.lane !== "hand-off") return Promise.resolve();
      return new Promise<void>((resolve) => {
        entry.state = "waiting";
        entry.resume = resolve;
        light = undefined;
        pump();
      });
    };
    void Promise.resolve()
      .then(() => work(entry.job, agentLane, progress))
      .catch(onError)
      .finally(() => {
        entries.splice(entries.indexOf(entry), 1);
        if (light === entry) light = undefined;
        pump();
      });
  };

  const pump = (): void => {
    const held = until !== undefined && clock.now() < until;
    let free = held ? 0 : agentLanes - inAgentLane().length;
    // The agent lane's rule, in `lanes`' doc comment: take, keep or pass over.
    for (const entry of entries) {
      if (free <= 0) break;
      if (entry.lane === "light" || entry.state === "agent") continue;
      if (aheadOnItem(entry).some((before) => before.lane !== "light")) continue;
      free -= 1;
      if (entry.state === "waiting") {
        entry.state = "agent";
        entry.resume?.();
      } else if (entry.lane === "agent" && itemFree(entry)) {
        entry.state = "agent";
        start(entry);
      }
    }
    if (light === undefined) {
      const next = entries.find((entry) => entry.lane !== "agent" && entry.state === "queued" && itemFree(entry));
      if (next !== undefined) {
        light = next;
        next.state = "light";
        start(next);
      }
    }
  };

  return {
    add: (job) => {
      entries.push({ job, lane: LANES[job.workflow], items: itemsOf(job), state: "queued", queuedAt: clock.now(), completed: [] });
      pump();
    },
    held: () => entries.map((entry) => entry.job),
    drop: (dropped) => {
      const taken = entries.filter((entry) => entry.state === "queued" && dropped(entry.job));
      for (const entry of taken) entries.splice(entries.indexOf(entry), 1);
      pump();
      return taken.map((entry) => entry.job);
    },
    running: () => entries.filter((entry) => entry === light || entry.state === "agent").map((entry) => entry.job),
    limit: (resets) => {
      const ends = resets.getTime() + RESET_MARGIN_MINUTES * 60_000;
      if (until !== undefined && ends <= until) return;
      until = ends;
      clock.after(Math.max(0, ends - clock.now()), () => {
        // A later limit extended the hold, and its own timer ends it.
        if (until !== ends) return;
        until = undefined;
        // A job queued past its deadline would end at its first token request
        // with nothing posted, its label still on: dropped here instead, so
        // the scan `reset` asks for finds nothing held for its item and
        // dispatches it again, with a deadline of its own.
        const late = entries.filter((entry) => entry.state === "queued" && Date.parse(entry.job.deadline) <= clock.now());
        for (const entry of late) entries.splice(entries.indexOf(entry), 1);
        reset(late.map((entry) => entry.job));
        pump();
      });
    },
    heldUntil: () => (until === undefined || clock.now() >= until ? undefined : new Date(until)),
    report: () => {
      const paused = until !== undefined && clock.now() < until;
      const summaries: LaneSummary[] = [
        { name: "agent", label: LANE_LABELS.agent, capacity: agentLanes, active: inAgentLane().length, paused },
        { name: "light", label: LANE_LABELS.light, capacity: 1, active: light === undefined ? 0 : 1, paused: false },
      ];
      const at = (ms: number): string => new Date(ms).toISOString();
      const jobs = entries.map((entry): HeldJobDetail => {
        const { title, branch } = shownOf(entry.job);
        return {
          ...heldOf(entry.job),
          ...(title === undefined ? {} : { title }),
          ...(branch === undefined ? {} : { branch }),
          lane: entry.lane,
          state: entry.state,
          queuedAt: at(entry.queuedAt),
          ...(entry.startedAt === undefined ? {} : { startedAt: at(entry.startedAt) }),
          deadline: entry.job.deadline,
          ...(entry.state === "queued" ? { blockedByItem: !itemFree(entry) } : {}),
          ...(entry.phase === undefined ? {} : { phase: { name: entry.phase.name, startedAt: at(entry.phase.startedAt) } }),
          completedPhases: [...entry.completed],
        };
      });
      return { lanes: summaries, jobs };
    },
  };
};

/** Whether a merge job is the one that may arm: `agent:merge` added by a person, not the App. */
const arms = (job: MergeJob): boolean => job.action === "labeled" && job.sender.toLowerCase() !== job.appLogin.toLowerCase();

/**
 * **What the job door queues** (#591): every job, but a `merge` job is
 * coalesced, so merge jobs cannot pile up in the light lane. Per pull
 * request at most one runs and at most one waits: a merge job for a pull
 * request with one queued and not yet started is **absorbed** by it, and
 * queues nothing; one for a pull request whose merge job is running queues
 * the one successor, which later ones are absorbed by. A gate decides from
 * the record, read fresh when it starts, never from the delivery, so two
 * queued gates on one pull request decide the same thing.
 *
 * But one: the gate arms only on a person's `agent:merge`, at the head its
 * delivery named, so that job is the one fact a delivery carries. A job that
 * arms **replaces** the one queued, rather than being absorbed by it, and
 * goes to the back; one that does not is absorbed by a queued one that arms
 * as by any. Absorbing into the running job is never done: a gate that read
 * a pending check just before the check completed ends `wait`, and the
 * absorbed delivery was the one that would have started it again.
 *
 * And the deadline (#645): a job is absorbed only by a queued one whose
 * deadline is no earlier than its own, and otherwise **replaces** it, and
 * goes to the back, as one that arms does. A job that waits past its deadline
 * behind the jobs before it for its item ends at its first token request with
 * nothing written, and the fresher delivery it had absorbed, CI's final
 * status say, would be lost with it, nothing to start the gate again until the
 * next push, check, status or restart. A queued job that arms is still never
 * replaced by one that does not, since the arm is the one fact it carries.
 *
 * Answers the line to log where a job was absorbed or replaced, and
 * `undefined` where it was queued as it came.
 */
export const admit = (queue: Queue<Job>, job: Job): string | undefined => {
  if (job.workflow !== "merge") {
    queue.add(job);
    return undefined;
  }
  const running = queue.running();
  const waiting = queue
    .held()
    .find((held): held is MergeJob => !running.includes(held) && held.workflow === "merge" && held.repo === job.repo && held.pr === job.pr);
  if (waiting === undefined) {
    queue.add(job);
    return undefined;
  }
  const where = `${job.repo}#${job.pr}`;
  const later = Date.parse(job.deadline) > Date.parse(waiting.deadline);
  if (later && !(arms(waiting) && !arms(job))) {
    queue.drop((held) => held === waiting);
    queue.add(job);
    return `job ${job.id}: replaced merge job ${waiting.id}, queued for ${where} and not yet started, since its deadline, ${job.deadline}, is later than that job's, ${waiting.deadline}`;
  }
  if (!arms(job)) return `job ${job.id}: absorbed by merge job ${waiting.id}, queued for ${where} and not yet started, which reads the record fresh when it starts`;
  queue.drop((held) => held === waiting);
  queue.add(job);
  return `job ${job.id}: replaced merge job ${waiting.id}, queued for ${where} and not yet started, since it is a person's \`agent:merge\` and arms the head its delivery named`;
};
