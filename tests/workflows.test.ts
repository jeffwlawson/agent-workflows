import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { APP_PERMISSIONS } from "../setup/app.js";
import { isWorkflowBot, loopAccounts } from "../shared/loop-accounts.js";
import { COMMANDS, type DirectoryInput, readsFrom, type Runner, RUNNERS, SANDBOX } from "../shared/contract.js";
import {
  FIX_BEFORE_MERGE_LABEL,
  type Finding,
  type PlacedFinding,
  PREVIOUSLY_MISSED_LABEL,
  SEVERITIES,
  severityAssetPath,
  severityBadge,
  severityWord,
} from "../shared/review-findings.js";
import {
  CLOSER_LOOK,
  deriveVerdict,
  type Verdict,
  VERDICTS,
} from "../shared/review-output.js";
import { CI_WAIT_SECONDS } from "../review/collect-checks.js";
import { AGENT_CHECKS } from "../shared/loop-checks.js";
import { OPENING_STATUS, statusBlock } from "../shared/progress-list.js";
import { renderPullRequestFrame } from "../shared/pr-frame.js";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";
import {
  DEFAULT_LOOP_ACCOUNT,
  FINAL_REVIEW_MARK,
  FIX_ROUND_STATUS,
  FOLLOW_UPS_LABEL,
  ORCHESTRATOR_VARIABLE,
  PRD_BRANCH_PREFIX,
  prdBranch,
  prdBranchParent,
  PROGRESS_END,
  PROGRESS_START,
  RESCUE_REF_PREFIX,
  SERVICE_ORCHESTRATOR,
  STATUS_END,
  STATUS_START,
  VERDICT_CONTEXT,
} from "../shared/record.js";
import { renderDecided, type Decided } from "./review/decided.js";

/**
 * Guards `.github/workflows/**` against a failure class nothing else here
 * catches. `npm run verify` typechecks and runs tests; it never parses the
 * workflow files. So an invalid one reaches `main` with every check green and
 * then fails at *startup* — zero jobs, no log, and the run surfaces only under
 * `push` events the workflow was never meant to handle.
 *
 * The fix workflow was down that way for two days. The trigger was a comment
 * *about* expression interpolation that contained a literal empty expression.
 *
 * The rule being encoded: **GitHub evaluates `${{ … }}` everywhere except YAML
 * comments** — including inside a `run:` block, where a `#` line is a comment
 * to bash but still an expression host to GitHub. That is the whole distinction
 * between the harmless note in `agent-review-reusable.yml` and the fatal one it
 * was written about, which sat in the fix workflow's base-fetch step.
 */

const WORKFLOW_DIR = ".github/workflows";

/**
 * The reference callers, shipped as files rather than as a code block in
 * `docs/ADOPTING.md`. Two reasons, and the second is why they are under test.
 *
 * An adopter copies a file instead of transcribing a fenced block, so the thing
 * they install is the thing that was checked. And the caller/reusable coupling
 * — above all `self-check`, whose value is `<caller job id> / <called job id>`
 * and which has no runtime error when wrong — needs *both* halves present to be
 * asserted at all. Before these existed the reusable half lived here and the
 * caller half lived in whichever repo had adopted the loop, so the pair could
 * only be verified by hand, in a repo this one cannot see.
 */
const CALLER_DIR = "examples/callers";

/**
 * The version the reference callers pin. Read from the manifest rather than
 * written twice: a caller left on a stale pin is an adopter running last
 * release's runners against this release's docs.
 */
const PIN = `v${(JSON.parse(fs.readFileSync("package.json", "utf8")) as { version: string }).version}`;

/**
 * The three forms a reusable's step runs the package in, and the only three
 * (see *a job that installs the package early runs it from that install*):
 *
 * - `npm exec`, which installs the package at the version it names, into
 *   npm's cache, and runs a subcommand of it. Its one capture group past the
 *   version is the subcommand's workflow, the part before any `:<step>`.
 * - The early install (#422), into `RUNNER_TEMP` while nothing of the PR's has
 *   run, at the version it names.
 * - That install's binary, run by its path, for the runner of a job holding
 *   one: the runner works in the checkout, where `npm exec` finds no install
 *   under its `--prefix` (#486's fix round).
 */
const PACKAGE_EXEC =
  /^npm exec --prefix "\$RUNNER_TEMP" --yes --package=@jeffwlawson\/agent-workflows@(\d+\.\d+\.\d+) -- agent-workflows ([a-z-]+)(?::[a-z-]+)?$/;
const EARLY_INSTALL = /^npm install --prefix "\$RUNNER_TEMP" --no-save @jeffwlawson\/agent-workflows@(\d+\.\d+\.\d+)$/;
const INSTALLED_BIN = /^"\$RUNNER_TEMP\/node_modules\/\.bin\/agent-workflows" ([a-z-]+)(?::[a-z-]+)?$/;

/** The subcommand a step runs, `<workflow>` or `<workflow>:<step>`, in either form that runs one. */
const subcommandRun = (step: { readonly run?: string }): string | undefined => {
  const run = (step.run ?? "").trim();
  return / -- agent-workflows (\S+)$/.exec(run)?.[1] ?? (INSTALLED_BIN.test(run) ? run.split(" ")[1] : undefined);
};

/**
 * The three PR workflows that act on a PR's branch. Every one of them has to
 * work against the PR's *real* base, not a hardcoded `main`
 * (jeffwlawson/winget-manifest-lint#71, jeffwlawson/winget-manifest-lint#100).
 *
 * All three are named by their **reusable** half: the guards, the env and every
 * step live there, and each caller is a trigger and two wires
 * (jeffwlawson/winget-manifest-lint#97 for review,
 * jeffwlawson/winget-manifest-lint#98 for the rest). A check aimed at a caller
 * would pass by reading a file that no longer contains the thing it is checking
 * — which is the coverage failure this whole file exists to catch, one level
 * up.
 */
const PR_WORKFLOWS = [
  "review.yml",
  "fix.yml",
  "update-branch.yml",
].map((f) => path.join(WORKFLOW_DIR, f));

/**
 * The fourth `pull_request_target` reusable, which is in none of the sets above
 * and gets its own describe at the bottom of this file (#50).
 *
 * It files a **closed** pull request's recorded findings, so five of the shared
 * set's assertions are false of it — no base ref, no state environment, an
 * *inverted* closed-PR guard, no checkout, no label transition, and two
 * of those assert that a checkout step and a transition step *exist*, which
 * the set's exemption idiom cannot express. Keeping it in would also make the
 * set's own premise ("every one of them has to work against the PR's real
 * base") false the moment a member has no base ref at all.
 *
 * Named as a set of one rather than as a lone constant because the partition
 * test below is what makes leaving the shared set safe: a seventh
 * `pull_request_target` reusable in neither set is a named failure there rather
 * than a workflow that quietly gets no assertions.
 */
const FOLLOW_UPS = path.join(WORKFLOW_DIR, "follow-ups.yml");
const MERGE_GATED: readonly string[] = [FOLLOW_UPS];

/**
 * The merge workflow (#588): `agent:merge`, the maintainer's merge decision,
 * carried out. Like follow-ups it runs no model and checks nothing out, so it
 * declares no inputs and takes no model credential, and gets its own describe
 * at the bottom of this file. Unlike follow-ups it acts on an open pull
 * request and mints the loop's token, in its one job.
 */
const MERGE = path.join(WORKFLOW_DIR, "merge.yml");

/** The reusables that carry no wire: no inputs, no toolchain, no model credential. */
const UNWIRED: readonly string[] = [...MERGE_GATED, MERGE];

const workflowFiles = fs
  .readdirSync(WORKFLOW_DIR)
  .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
  .map((f) => path.join(WORKFLOW_DIR, f));

/**
 * Everything committed under `.sandcastle/`, found by walking rather than by
 * listing: the point of the checks below is to hold a *file added later* to the
 * same rule, and a hand-maintained list is precisely what a new prompt would not
 * be added to.
 *
 * Three directory names are skipped, all gitignored and none authored here:
 * `output/` is scratch written by a local run (`shared/env.ts`'s
 * `outputDir()`), `dist/` is the compiled package a local build leaves behind —
 * checking it would test `tsc`'s copy of a file already checked — and
 * `node_modules/` is somebody else's source entirely. The last is latent today,
 * since the package's build resolves `tsc` from the hoisted root install and
 * nothing has ever run `npm install` in that prefix; the day something does, the
 * de-domain and gate-command greps below would walk the whole dependency tree
 * and fail on a stranger's word. `copy-assets.ts` — the walker over this same
 * tree, written in this same slice — already skips all three.
 */
const SKIPPED_DIRS = new Set(["output", "dist", "node_modules", ".git"]);

/**
 * The runner surface: the code and prompts that reach an adopter, which is what
 * the de-domain and gate-command checks below are actually about.
 *
 * Named explicitly rather than "the repo minus a skip list". While this package
 * lived at `.sandcastle/agent-workflows/` the walk started there and got that
 * scoping for free; at a repository root, "everything" sweeps in `tests/`,
 * `docs/`, `.github/` and the dotfiles, none of which ship — and one of which is
 * *this file*, whose `DOMAIN` regex contains the very words it searches for, so
 * a whole-repo walk fails on itself.
 */
const RUNNER_SURFACE = ["cli.ts", "shared", "scripts", "setup", "fix", "follow-ups", "implement", "implement-prd", "review", "update-branch"];

/**
 * A runner is a directory holding a file named after it — the same shape
 * `tests/agent-cli.test.ts` derives "the runners" from. Read here only to hold
 * the list above to it; see the check at the bottom of this file.
 */
const runnerDirs = fs
  .readdirSync(".", { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(entry.name, `${entry.name}.ts`)))
  .map((entry) => entry.name)
  .sort();

const filesUnder = (dir: string): readonly string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? SKIPPED_DIRS.has(entry.name)
          ? []
          : filesUnder(path.join(dir, entry.name))
        : [path.join(dir, entry.name)],
    );

const sandcastleFiles = RUNNER_SURFACE.flatMap((entry) =>
  fs.statSync(entry).isDirectory() ? filesUnder(entry) : [entry],
);

/**
 * The only workflows allowed to hold `issues: write`, each with the reason it
 * needs one. Everything else is derived, not listed: a workflow added later is
 * held to the rule on arrival rather than on someone remembering to add it to a
 * list — which is the same granted-but-unnoticed failure the check exists to
 * catch, one level up.
 */
const ISSUES_WRITE_EXEMPT = new Set([
  // Reads the issue and transitions its labels; the permission is used. Both
  // halves of the pair: the called job spends it, and the caller has to *grant*
  // it — a called workflow can only downgrade the token it is handed
  // (jeffwlawson/winget-manifest-lint#98).
  "implement.yml",
  // Same, plus it closes each sub-issue it finishes and re-labels the parent to
  // chain the next one. Note what it still cannot do: create an issue. Closing
  // one the PRD already lists is not filing work, so "an agent that raises work
  // never files it" (docs/parity.md §10) is untouched.
  "implement-prd.yml",
  // Files the AGENT_PAT expiry issue. Acts on no PR at all.
  "token-expiry.yml",
  // The first entry here that genuinely **creates** new issues — the others
  // close, re-label or file one fixed issue about the loop itself — so it is the
  // first that has to argue `docs/parity.md` §10's parity invariant rather than
  // sidestep it (#50).
  //
  // The argument: the invariant's concern is an unattended cycle, and the gate
  // has moved from *before filing* to *before building* — the stubs arrive
  // `needs-triage`, never `agent:implement`, so a human still decides what gets
  // built. Both halves of the invariant that carry the weight survive intact.
  // **The agent that raises the finding still never files it**: the review
  // agent emits the findings into its own review body under `contents: read`
  // and `issues: read`, which files nothing. And **the workflow holding the permission runs no
  // model** — this pair installs no Claude Code and invokes a runner whose
  // judgement is a pure function, which is also what keeps reading arbitrary
  // issue bodies with `issues: write` from being a prompt-injection surface.
  "follow-ups.yml",
]);

/**
 * The caller files (#225) are held to the same rule **per caller** rather than
 * per file: a caller file holds callers of exempt and unexempt workflows side
 * by side, so the exemption is the one its reusable half carries, and a caller
 * of anything else may not grant the scope. See the check beside the file one.
 */
const issuesWriteChecked = workflowFiles.filter(
  (f) => !ISSUES_WRITE_EXEMPT.has(path.basename(f)) && !path.basename(f).startsWith("agent-"),
);

const indentOf = (s: string): number => s.length - s.trimStart().length;

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  /** A step whose failure must not fail the run — the tidying after a posted review. */
  readonly "continue-on-error"?: boolean;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, string>;
  readonly "working-directory"?: string;
}

interface Job {
  readonly if?: string;
  /**
   * The job's display name, which GitHub writes into the check run in place of
   * the id. Read here so a reusable half that grew one could not rename the
   * second half of every adopter's `self-check` unnoticed.
   */
  readonly name?: string;
  readonly permissions?: Record<string, string>;
  readonly concurrency?: { readonly group?: string; readonly "cancel-in-progress"?: boolean };
  readonly steps?: readonly Step[];
  readonly needs?: string | readonly string[];
  readonly env?: Record<string, string>;
  readonly outputs?: Record<string, string>;
  /** A number, or an expression that comes to one (#220). */
  readonly "timeout-minutes"?: number | string;
  /**
   * Set on a caller job — the reusable workflow it hands the work to
   * (jeffwlawson/winget-manifest-lint#97).
   */
  readonly uses?: string;
  readonly with?: Record<string, string>;
  readonly secrets?: Record<string, string> | "inherit";
}

interface CallInput {
  readonly description?: string;
  readonly type?: string;
  readonly required?: boolean;
  readonly default?: string;
}

interface Workflow {
  readonly name?: string;
  readonly on?: {
    readonly workflow_call?: {
      readonly inputs?: Record<string, CallInput>;
      readonly secrets?: Record<string, { readonly required?: boolean }>;
    };
    readonly pull_request_target?: { readonly types?: readonly string[] };
    readonly issues?: { readonly types?: readonly string[] };
    readonly push?: { readonly tags?: readonly string[] };
    readonly workflow_dispatch?: unknown;
  };
  readonly concurrency?: { readonly group?: string; readonly "cancel-in-progress"?: boolean };
  readonly jobs: Record<string, Job>;
}

/**
 * Parses a YAML text once per distinct text and hands each caller its own
 * copy, so a test that mutates what it got cannot leak into the next. Keyed by
 * the text rather than the path, so a file rewritten mid-run is parsed afresh.
 * Re-parsing on every call was most of this file's wall clock (#271).
 */
const parsedByText = new Map<string, unknown>();
const parseYaml = (text: string): unknown => {
  if (!parsedByText.has(text)) parsedByText.set(text, parse(text));
  return structuredClone(parsedByText.get(text));
};
const parseFile = (file: string): unknown => parseYaml(fs.readFileSync(file, "utf8"));

const workflowOf = (file: string): Workflow => parseFile(file) as Workflow;

/**
 * The skip every job of every reusable opens its `if:` with (#455): a
 * repository that opts into the service orchestrator gets no Actions run.
 * Built from the record's spelling, so the YAML is held to it.
 */
const SKIP = `vars.${ORCHESTRATOR_VARIABLE} != '${SERVICE_ORCHESTRATOR}'`;

/**
 * A job's condition with the skip taken off its front, which is the condition
 * it had before the skip and is what every assertion about a job's own guards
 * reads. One without the skip comes back as it is, for the test that every job
 * carries it to fail on.
 */
const unskipped = (condition: string | undefined): string | undefined =>
  condition?.startsWith(`${SKIP} && `) ? condition.slice(SKIP.length + 4) : condition;

/**
 * The jobs a workflow declares **beside** the one that does its work, keyed by
 * file. This is a declared list rather than a derivation, the same shape as
 * `CALLER_FILES`. A second job in a reusable workflow is a second set of
 * permissions under the caller's grant, and it should arrive with an entry here
 * that says so, not slip past a check that picks "the" job.
 *
 * Not for a caller file, which holds one `uses:` job per caller (#225) and is
 * read through `callersOf` rather than through `jobOf`.
 */
const EXTRA_JOBS: Readonly<Record<string, readonly string[]>> = {
  /**
   * The posting job (#257): everything the review writes, in one job that runs
   * no model. The review job reads untrusted pull-request content and runs a
   * model over it, and holds no write scope at all; this job resolves the
   * threads the review closed (`resolveReviewThread` wants `contents: write`,
   * #133), posts the review and its verdict, takes the trigger label off and
   * hands off, spending the loop's token on the labels something fires on.
   *
   * …and the PRD chain's advance job (PRD #222), which follows the posting
   * job on a PRD PR and moves the chain on from a slice round's approval, or
   * parks it with a comment on the parent.
   *
   * …and the review's time limit (#220), which is its CI wait plus its own
   * time: an expression cannot add, so a job ahead of the review does the sum.
   * It holds no permission at all. It also says which token the loop writes
   * with, minting none, so the review job, which runs the agent, names no
   * secret that writes (#316, #320).
   *
   * …and the red check (#231), which runs the pull request's new and changed
   * tests against the merge-base ahead of the review. It runs the PR's code,
   * so it holds `contents: read` and no secret.
   */
  [path.join(WORKFLOW_DIR, "review.yml")]: ["time-limit", "red-check", "post-review", "advance"],
  /**
   * The gate and the publish job: implement's run split three ways so the job
   * that runs the agent holds no token that writes and names no PAT. The gate
   * refuses or claims the issue, and the publish job pushes the agent's
   * bundled commits and opens the PR from a runner the agent never touched.
   * See `SPLIT_RUNS`.
   */
  [path.join(WORKFLOW_DIR, "implement.yml")]: ["gate", "publish"],
  /** The same split as implement's, for fix (#308). */
  [path.join(WORKFLOW_DIR, "fix.yml")]: ["gate", "publish"],
  /**
   * The same split as implement's, for update-branch (#308). The gate also
   * tries the merge, so the agent's job runs only on a conflicted one.
   */
  [path.join(WORKFLOW_DIR, "update-branch.yml")]: ["gate", "publish"],
  /**
   * The same split as implement's, for implement-prd (#308), and one job
   * more: the catch-up, which merges the default branch into the PRD branch
   * and pushes it before the agent runs. It spends the PAT, so it is neither
   * the gate nor the agent's job.
   */
  [path.join(WORKFLOW_DIR, "implement-prd.yml")]: ["gate", "catch_up", "publish"],
};

/**
 * Runs split across jobs that hand off in a fixed order — a gate, the job that
 * runs the agent, and a publish job — read in that order wherever a check is
 * about the run's steps. The order is the run's: each job `needs` the one
 * before it, which a check below asserts, so a step's position in this list
 * is when it runs.
 *
 * The split is a security boundary, not a refactor. The agent's job ran with
 * `sudo` until *Drop sudo* (#891), when the agent could read every secret its
 * own job names, from memory. It still runs as its job's user, so it can read
 * what that user can and leave something behind for a later step on the same
 * runner; so the job that runs
 * it is read-only and names no PAT, and everything that writes runs on a
 * runner it never touched.
 */
const SPLIT_RUNS: Readonly<Record<string, readonly string[]>> = {
  [path.join(WORKFLOW_DIR, "implement.yml")]: ["gate", "implement", "publish"],
  [path.join(WORKFLOW_DIR, "fix.yml")]: ["gate", "fix", "publish"],
  [path.join(WORKFLOW_DIR, "update-branch.yml")]: ["gate", "update-branch", "publish"],
  [path.join(WORKFLOW_DIR, "implement-prd.yml")]: ["gate", "catch_up", "implement-prd", "publish"],
};

/**
 * A split run's three roles: the gate, first; the publish job, last; and the
 * agent's job, the one the runner is named for. Any job between the gate and
 * the agent's (implement-prd's catch-up) is neither.
 */
const rolesOf = (file: string): { readonly gate: string; readonly agent: string; readonly publish: string } => {
  const split = SPLIT_RUNS[file] ?? [];
  return { gate: split[0] as string, agent: path.basename(file, ".yml"), publish: split.at(-1) as string };
};

/**
 * The job each agent workflow does its work in. Parsed rather than pattern
 * matched: the checks below are about step *order* and which step carries which
 * `if:`, and a regex over the raw text cannot see either.
 *
 * Exactly one job remains once the declared extras are set aside, and every
 * declared extra has to exist, so an entry cannot outlive its job.
 */
const jobOf = (file: string): Job => {
  const jobs = workflowOf(file).jobs;
  const extra = EXTRA_JOBS[file] ?? [];

  for (const id of extra) expect(jobs[id], `${file} declares no job \`${id}\``).toBeDefined();
  const primary = Object.keys(jobs).filter((id) => !extra.includes(id));

  expect(primary).toHaveLength(1);
  return jobs[primary[0] as string] as Job;
};

/** A job by id, for the extras `jobOf` sets aside. */
const jobNamed = (file: string, id: string): Job => {
  const job = workflowOf(file).jobs[id];

  expect(job, `${file} declares no job \`${id}\``).toBeDefined();
  return job as Job;
};

/** Every job a file declares: its main one and the declared extras. */
const jobsOf = (file: string): readonly Job[] => Object.values(workflowOf(file).jobs);

const stepsOf = (file: string): readonly Step[] => {
  // A caller file holds one `uses:` job per caller and no steps, which the
  // caller-file checks assert; it has no single job to read them from (#225).
  if (path.basename(file).startsWith("agent-")) return jobsOf(file).flatMap((job) => job.steps ?? []);
  const split = SPLIT_RUNS[file];
  if (split === undefined) return jobOf(file).steps ?? [];
  jobOf(file);
  return split.flatMap((id) => jobNamed(file, id).steps ?? []);
};

/**
 * The files an artifact step hands over or fetches, by name: its `path:`, one
 * per line, each `${{ runner.temp }}/<name>` since `OUTPUT_DIR` is
 * `runner.temp`. A line of any other shape comes back whole, so a comparison
 * names it rather than dropping it.
 */
const artifactFiles = (step: Step | undefined): readonly string[] =>
  String(step?.with?.["path"] ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.replace(/^\$\{\{ runner\.temp \}\}\/(?=[^/]+$)/, ""));

/**
 * A runner's declared outputs less `usage.json` (#637), which stays in the
 * agent's job: what it is for there is the job's summary line, and nothing
 * after the job reads it yet.
 */
const handedOver = (runner: Runner): readonly string[] => RUNNERS[runner].outputs.filter((file) => file !== "usage.json");

/**
 * Holds an artifact step's paths equal to the files a directory input
 * declares (ADR 0006), both ways: a file the step hands over and no command
 * reads, and a file a command reads and the step never hands over, each fail
 * by name. So the list is the declaration's, and the YAML is checked against
 * it rather than kept beside it by hand.
 *
 * `beside` is the files of producers whose `OUTPUT_DIR` is a directory of its
 * own under `runner.temp`, by that directory, which the same artifact carries
 * (#472): each is handed over at `${{ runner.temp }}/<dir>/<name>`.
 */
const expectHandsOver = (
  step: Step | undefined,
  declared: DirectoryInput,
  beside: Readonly<Record<string, DirectoryInput>> = {},
): void => {
  expect(step, "no such artifact step").toBeDefined();
  const handed = artifactFiles(step);
  const files = [
    ...Object.keys(declared.files),
    ...Object.entries(beside).flatMap(([dir, input]) => Object.keys(input.files).map((file) => `\${{ runner.temp }}/${dir}/${file}`)),
  ];
  const undeclared = handed.filter((file) => !files.includes(file));
  const missing = files.filter((file) => !handed.includes(file));
  expect(
    { undeclared, missing },
    `handed over, not declared: ${undeclared.join(", ") || "none"}; declared, not handed over: ${missing.join(", ") || "none"}`,
  ).toEqual({ undeclared: [], missing: [] });
};

/**
 * The job that carries a workflow's trigger-label guard: its gate, where the
 * run is split, since every job after it follows from the gate's outputs.
 */
const guardJobOf = (file: string): Job => {
  const split = SPLIT_RUNS[file];
  return split === undefined ? jobOf(file) : jobNamed(file, split[0] as string);
};

/**
 * Everything a step runs only if: its job's `if:` and its own, joined. Where a
 * run is split, a step's gate can sit on its job rather than on itself.
 */
const conditionOf = (file: string, step: Step): string => {
  const job = Object.values(workflowOf(file).jobs).find((j) => (j.steps ?? []).some((s) => JSON.stringify(s) === JSON.stringify(step)));
  return [job?.if, step.if].filter((c) => c !== undefined).join(" && ");
};

/**
 * The job a workflow writes from, where that is not the job that does its work
 * (#257). The review job runs the model and holds no write scope, so every
 * comment, label, status and post the review makes is its posting job's.
 */
const POSTING_JOB: Readonly<Record<string, string>> = {
  [path.join(WORKFLOW_DIR, "review.yml")]: "post-review",
};

/** The steps a workflow's labels, comments and failure arms live in. */
const writerStepsOf = (file: string): readonly Step[] => {
  const posting = POSTING_JOB[file];
  return posting === undefined ? stepsOf(file) : (jobNamed(file, posting).steps ?? []);
};

/** The go-ahead a writer step is gated on: its own job's, or the review job's handed over. */
const writerProceed = (file: string): string =>
  POSTING_JOB[file] === undefined ? "steps.state.outputs.proceed == 'true'" : "needs.review.outputs.proceed == 'true'";

/**
 * The step every runner workflow's job starts with (#220): it notes the time,
 * which is how the failure step tells a run that timed out from one cancelled
 * by hand, and does nothing else.
 */
const CLOCK = 'echo "JOB_STARTED=$(date +%s)" >> "$GITHUB_ENV"';

/**
 * A split run's clock: the gate's last step, an output rather than an env
 * entry, because the failure step that reads it is in another job. Read from
 * the gate and never from the agent's job, whose outputs the agent can write.
 */
const SPLIT_CLOCK = 'echo "started=$(date +%s)" >> "$GITHUB_OUTPUT"';

/**
 * The step a job's work starts with: the first after the clock. A split run's
 * gate has no clock ahead of its work: the limit is the agent's job's, so the
 * clock starts as the gate hands over, last in it (`SPLIT_CLOCK`).
 */
const firstWorkStep = (file: string): Step | undefined => {
  if (SPLIT_RUNS[file] !== undefined) return stepsOf(file)[0];
  const [clock, first] = stepsOf(file);

  expect(clock?.run).toBe(CLOCK);
  return first;
};

/**
 * Every workflow in the loop, split by which half of a `workflow_call` pair it
 * is. A **caller** declares the trigger and hands over (`uses:`); a **runner
 * workflow** is the one carrying the guards, the permissions and the steps.
 *
 * Derived from the job rather than from the file name, so a conversion cannot
 * put a file in the wrong bucket: the thing being asked is "does this file do
 * the work", and `uses:` is that question answered.
 */
const RUNNER_COMMANDS = ["fix", "follow-ups", "implement", "implement-prd", "merge", "review", "update-branch"];
/** Both halves of the loop: what a caller grants and what the called job bounds. */
const agentWorkflows = (): readonly string[] => [...callerFiles, ...runnerWorkflows];
const runnerWorkflows = RUNNER_COMMANDS.map((c) => path.join(WORKFLOW_DIR, `${c}.yml`));

/**
 * What a workflow's `permissions:` blocks say about themselves, unwrapped: one
 * string per block with no `scope`, and with one the comment attached to that
 * scope **inside** each block that grants it.
 *
 * Unwrapped before anything matches over it, because a claim in a YAML comment
 * wraps at whatever point the line ran out — a regex over the raw text only
 * catches a phrase that happens not to straddle a `#`. All the blocks rather
 * than the first, since a reusable has one per job.
 *
 * The per-scope form is the one worth having. A block read whole is a surface
 * where one correct paragraph satisfies a match that every scope under it
 * fails, which is how #146's sweep left `statuses: write` describing a failure
 * the docblock three lines above it had just retired.
 */
const permissionComments = (file: string, scope?: string): readonly string[] => {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  const unwrap = (from: number, to: number): string =>
    lines
      .slice(from, to)
      .filter((l) => l.trimStart().startsWith("#"))
      .map((l) => l.trimStart().replace(/^#\s?/, ""))
      .join(" ");
  /** Where the contiguous run of comment lines ending at `at` begins. */
  const commentsAbove = (at: number, floor: number): number => {
    let from = at;
    while (from > floor && (lines[from - 1] ?? "").trimStart().startsWith("#")) from -= 1;
    return from;
  };

  return lines.flatMap((line, at) => {
    if (line.trim() !== "permissions:") return [];
    const indent = indentOf(line);
    // The block ends where the indentation returns to the key's own or the
    // mapping runs out, whichever comes first.
    let to = at + 1;
    while (to < lines.length) {
      const next = lines[to] ?? "";
      if (next.trim() === "" || indentOf(next) <= indent) break;
      to += 1;
    }

    if (scope === undefined) return [unwrap(commentsAbove(at, 0), to)];

    const granted = lines.slice(at + 1, to).findIndex((l) => l.trim() === scope);

    return granted === -1 ? [] : [unwrap(commentsAbove(at + 1 + granted, at + 1), at + 1 + granted)];
  });
};

/**
 * Every caller under test, from **both** places they live.
 *
 * `examples/callers/` is the reference set an adopter copies. This repository
 * also installs its own, prefixed `agent-` so they do not collide by filename
 * with the reusable workflows they call — the job ids stay unprefixed, since
 * `self-check` is built from job ids and not from filenames.
 *
 * Both sets are read here rather than just the examples, because otherwise a
 * release could bump `package.json` and `examples/callers/`, pass, and leave
 * this repo's own callers on the previous tag. Silently — which is the exact
 * failure the version-derived `PIN` exists to prevent, reintroduced one
 * directory over.
 */
const callerFilesIn = (dir: string, prefix = ""): readonly string[] =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".yml") && f.startsWith(prefix))
    .map((f) => path.join(dir, f));
const callerFiles = [...callerFilesIn(CALLER_DIR), ...callerFilesIn(WORKFLOW_DIR, "agent-")];

/**
 * One **caller**: a calling job, and the caller file it sits in (#225). A
 * caller file holds one or more of them and owns the trigger; each caller owns
 * its grant, its inputs and its secrets. So a check about a wire reads the
 * caller, and a check about the trigger reads the file.
 */
interface Caller {
  readonly file: string;
  readonly id: string;
  readonly job: Job;
}

const callersOf = (file: string): readonly Caller[] =>
  Object.entries(workflowOf(file).jobs).map(([id, job]) => ({ file, id, job }));
const callers: readonly Caller[] = callerFiles.flatMap(callersOf);

/** How a caller is named in a test title: its file, then its job. */
const callerName = (caller: Caller): string => `${caller.file} ${caller.id}`;

/** `it.each` rows for a set of callers, titled by `callerName`. */
const eachCaller = (set: readonly Caller[]): readonly (readonly [string, Caller])[] =>
  set.map((caller) => [callerName(caller), caller] as const);

/** The runner half a caller hands over to. */
const targetOf = (caller: Caller): string =>
  (caller.job.uses ?? "").replace(/^[^/]+\/[^/]+\//, "").replace(/@.*$/, "");

/** Every caller of one reusable workflow, from both caller sets. */
const callersOfWorkflow = (file: string): readonly Caller[] =>
  callers.filter((caller) => targetOf(caller) === file);

/**
 * The loop minus its merge-gated half, in both directions.
 *
 * Four of the checks below are about a **wire**: the three shared inputs, the
 * toolchain they configure, the auth step's position relative to that toolchain,
 * and the two secrets a caller hands over. `follow-ups.yml` declares no inputs
 * and no secrets on purpose — nothing is checked out, so there is no toolchain
 * to describe and no command to run, and it runs no model, so there is no
 * credential to pass (#50). `merge.yml` is the same on every count but the
 * loop's token, whose secrets it does declare (#588). Asserting the absence
 * is each workflow's own describe; what is excluded here is only the
 * *presence*.
 *
 * Filtered rather than exempted by filename, because the question each of those
 * four asks is "does this half carry the wire the other half declares", and a
 * pair that declares none is out of that question rather than failing it.
 */
const wiredWorkflows = (): readonly string[] =>
  runnerWorkflows.filter((file) => !UNWIRED.includes(file));
const wiredCallers = (): readonly Caller[] =>
  callers.filter((caller) => !UNWIRED.includes(targetOf(caller)));

/**
 * The caller files, one per side (#225), and what each holds: the trigger it
 * fires on and the callers in it, by job id. Both caller sets hold exactly
 * these, the reference one under these names and this repository's own under
 * `agent-<name>.yml`.
 *
 * A declared table rather than a derivation, the same shape as `EXTRA_JOBS`.
 * `pull_request_target` reaching a job that holds write is a security surface,
 * so a caller file must not be able to widen its own trigger unnoticed, and
 * the job ids are the first half of every check-run name the loop produces
 * (`self-check`'s `review / review` among them), so they must not move either.
 *
 * `closed` on the PR side is `follow-ups`' (#50): what that feature is *for*,
 * findings filed when the pull request merges, and **not** a default
 * `pull_request_target` activity type, so a file that listed only `labeled`
 * would file nothing on a merge and read exactly like one that did. Every job
 * of the other PR-side reusables skips it. `synchronize` is `merge`'s (#589),
 * and every other job skips that (`TYPES_OF_JOB`).
 */
const CALLER_FILES: Readonly<
  Record<string, { readonly event: "pull_request_target" | "issues"; readonly types: readonly string[]; readonly jobs: readonly string[] }>
> = {
  "pr.yml": {
    event: "pull_request_target",
    types: ["labeled", "closed", "synchronize"],
    jobs: ["review", "fix", "update-branch", "follow-ups", "merge"],
  },
  "issue.yml": { event: "issues", types: ["labeled"], jobs: ["implement", "implement-prd"] },
};

/** The table's entry for a caller file from either set. */
const callerFileSpec = (file: string) => CALLER_FILES[path.basename(file).replace(/^agent-/, "")];

/**
 * The activity types a caller job alone answers, by its job id (#589): a
 * copy of the caller file without that job leaves its types out, as the local
 * copy does while the job waits for a release (`awaitingRelease`), since
 * nothing else answers them.
 */
const TYPES_OF_JOB: Readonly<Record<string, readonly string[]>> = { merge: ["synchronize"] };

/**
 * **The reusables the local callers wait for** (#588): those the release the
 * local callers pin does not have yet. A local caller runs against the
 * released reusable its pin names, and a caller naming a workflow that release
 * lacks is refused by GitHub, every job in its file (ADR 0010, *This repo
 * runs its own loop*). So the release that first ships a reusable is cut with
 * the local set one caller short, and `scripts/sync-version.ts` allows exactly
 * that; once the local pin is a release that has it, this is empty again and
 * every check below demands the local caller.
 *
 * Read out of git at the local pin, once, as the describe that holds the local
 * callers to their release reads it, and with the same need for the tag.
 */
let awaited: readonly string[] | undefined;
const awaitingRelease = (): readonly string[] => {
  if (awaited !== undefined) return awaited;
  const refs = new Set(
    callerFiles
      .filter((file) => file.startsWith(WORKFLOW_DIR))
      .flatMap(callersOf)
      .map((caller) => (caller.job.uses ?? "").replace(/^.*@/, "")),
  );
  const [ref] = refs;
  expect(refs.size, "the local callers pin one release").toBe(1);
  let listed: string;
  try {
    listed = execFileSync("git", ["ls-tree", "--name-only", `${ref ?? ""}^{commit}`, "--", `${WORKFLOW_DIR}/`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: SUBPROCESS_TIMEOUT,
    });
  } catch (error) {
    const { stderr } = error as { readonly stderr?: string };
    throw new Error(
      `The local callers pin ${ref ?? ""}, but \`git ls-tree ${ref ?? ""}\` failed: ${String(stderr ?? error).trim()}. Fetch the tags (\`git fetch --tags\`); a shallow checkout has none.`,
    );
  }
  const released = new Set(listed.split("\n").filter(Boolean));
  awaited = runnerWorkflows.filter((file) => !released.has(file));
  return awaited;
};

/** The job ids of the callers the local set waits for: each reusable's caller is the job named after it. */
const awaitingJobs = (): readonly string[] => awaitingRelease().map((file) => path.basename(file, ".yml"));

/**
 * A caller file's text without the callers `ids` name, each with the comment
 * above it and the blank line before that, and the trigger types only they
 * answer (`TYPES_OF_JOB`): the reference copy as the local one reads while it
 * waits for a release.
 */
const withoutJobs = (text: string, ids: readonly string[]): string => {
  let lines = text.split("\n");
  for (const id of ids) {
    const at = lines.indexOf(`  ${id}:`);
    if (at === -1) continue;
    let from = at;
    while (from > 0 && (lines[from - 1] ?? "").startsWith("  #")) from -= 1;
    if (from > 0 && lines[from - 1] === "") from -= 1;
    let to = at + 1;
    while (to < lines.length && !/^ {2}\S/.test(lines[to] ?? "")) to += 1;
    // A caller in the middle keeps the blank line before the next one; the
    // last leaves the file ending, newline and all, where the one before it
    // ended.
    const last = to >= lines.length;
    if (!last && lines[to - 1] === "") to -= 1;
    lines = [...lines.slice(0, from), ...lines.slice(to), ...(last ? [""] : [])];
    const types = TYPES_OF_JOB[id] ?? [];
    lines = lines.map((line) => {
      const listed = /^( {4}types: \[)(.*)\]$/.exec(line);
      if (listed === null) return line;
      const kept = (listed[2] ?? "").split(", ").filter((type) => !types.includes(type));
      return `${listed[1] ?? ""}${kept.join(", ")}]`;
    });
  }
  return lines.join("\n");
};

/**
 * The review job — the reusable half, where every step now lives
 * (jeffwlawson/winget-manifest-lint#97).
 */
const REVIEW = path.join(WORKFLOW_DIR, "review.yml");
const FIX = path.join(WORKFLOW_DIR, "fix.yml");

/** …and the reference caller file holding the caller that triggers it. */
const REVIEW_CALLER = path.join(CALLER_DIR, "pr.yml");

/**
 * The two workflows that share the `agent:implement` label
 * (jeffwlawson/winget-manifest-lint#92), again named by the half that holds the
 * steps (jeffwlawson/winget-manifest-lint#98).
 */
const IMPLEMENT = path.join(WORKFLOW_DIR, "implement.yml");
const PRD = path.join(WORKFLOW_DIR, "implement-prd.yml");

/**
 * The loop's token resolver (#319, PRD #314): the App's, else `AGENT_PAT`,
 * else the workflow token. The App's two secrets, and the workflows that
 * resolve their token through it and so are handed them: every one that
 * writes with more than the workflow token, both sides (#320).
 */
const TOKEN_ACTION = path.join(".github", "actions", "loop-token", "action.yml");
const APP_SECRETS = ["AGENT_APP_ID", "AGENT_APP_PRIVATE_KEY"] as const;
const RESOLVING: readonly string[] = [
  IMPLEMENT,
  PRD,
  path.join(WORKFLOW_DIR, "review.yml"),
  path.join(WORKFLOW_DIR, "fix.yml"),
  path.join(WORKFLOW_DIR, "update-branch.yml"),
  MERGE,
];

/** `agent-review`'s CI-collection step, `review:collect-checks` (#421). */
const waitStep = (): Step => {
  const step = stepsOf(REVIEW).find((s) => (s.name ?? "").startsWith("Wait for other checks"));

  expect(step).toBeDefined();
  return step as Step;
};

/**
 * Line numbers (1-based) GitHub hands to the shell: the body of a `run:` block
 * scalar, and a single-line `run: <command>`. The inline form matters —
 * review's base fetch is written that way, so a check that only walked block
 * scalars would pass over the very line jeffwlawson/winget-manifest-lint#71
 * fixed.
 */
const runBlockLines = (lines: readonly string[]): ReadonlySet<number> => {
  const inside = new Set<number>();
  let runIndent: number | null = null;

  for (const [i, line] of lines.entries()) {
    if (/^\s*(- )?run:\s*[|>]/.test(line ?? "")) {
      runIndent = indentOf(line ?? "");
      continue;
    }
    if (/^\s*(- )?run:\s*\S/.test(line ?? "")) {
      inside.add(i + 1);
      runIndent = null;
      continue;
    }
    if (runIndent === null) continue;

    // The block ends at the first non-blank line indented no further than the
    // `run:` key itself.
    if ((line ?? "").trim() !== "" && indentOf(line ?? "") <= runIndent) {
      runIndent = null;
      continue;
    }
    inside.add(i + 1);
  }
  return inside;
};

/** The `run:` script of a step, found by id. */
const runOf = (file: string, id: string): string =>
  stepsOf(file).find((s) => s.id === id)?.run ?? "";

/**
 * The two steps that make a run *expensive* — the Node setup and the dependency
 * install — which a refusal must reach neither of. Keyed on the `setup` input
 * rather than on `npm ci`: the command is the adopter's since
 * jeffwlawson/winget-manifest-lint#98, and a filter still naming this repo's
 * would match nothing and pass by finding nothing.
 */
const isInstallStep = (s: Step): boolean =>
  (s.run ?? "").includes("${{ inputs.setup }}") ||
  (s.uses ?? "").startsWith("actions/setup-node@");

describe("workflow files", () => {
  it("finds workflows to check", () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
  });

  /**
   * An empty `${{ }}` is not inert — GitHub tries to evaluate it and rejects
   * the entire file with "An expression was expected". It is also the exact
   * shape you reach for when writing *about* interpolation, which is how it
   * gets in.
   *
   * A YAML comment is exempt because GitHub never reads one. A `#` line inside
   * a `run:` block is NOT a YAML comment and gets no exemption.
   */
  it.each(workflowFiles)("%s: no empty expression where GitHub evaluates", (file) => {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const inRun = runBlockLines(lines);

    const offenders = lines
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line, n }) => {
        const isYamlComment = /^\s*#/.test(line) && !inRun.has(n);
        return !isYamlComment && /\$\{\{\s*\}\}/.test(line);
      })
      .map(({ line, n }) => `${file}:${n} ${line.trim()}`);

    expect(offenders).toEqual([]);
  });

  /**
   * Even a *non-empty* expression in a run-block comment is wrong: GitHub
   * substitutes it before bash ever sees the line, so the comment silently
   * stops saying what it was written to say. Prose about expressions belongs at
   * step level.
   */
  it.each(workflowFiles)("%s: no expression inside a run-block comment", (file) => {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const inRun = runBlockLines(lines);

    const offenders = lines
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line, n }) => inRun.has(n) && /^\s*#/.test(line) && line.includes("${{"))
      .map(({ line, n }) => `${file}:${n} ${line.trim()}`);

    expect(offenders).toEqual([]);
  });

  /**
   * `docs/parity.md` §10: an agent that raises work never files it. The
   * permission is what makes that technical rather than conventional, so it has
   * to stay absent from everything outside `ISSUES_WRITE_EXEMPT` — including
   * `review`, which was granted it unused
   * (jeffwlawson/winget-manifest-lint#101). Granted-but-unused reads as
   * sanctioned to the next person editing the file.
   */
  it.each(issuesWriteChecked)("%s: grants no issues: write", (file) => {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const inRun = runBlockLines(lines);

    const offenders = lines
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line, n }) => !inRun.has(n) && /^\s*issues:\s*write\s*$/.test(line))
      .map(({ n }) => `${file}:${n}`);

    expect(offenders).toEqual([]);
  });

  /** …and in a caller file, each caller whose reusable half is not exempt. */
  it("grants issues: write to no caller of an unexempt workflow", () => {
    const offenders = callers
      .filter((caller) => !ISSUES_WRITE_EXEMPT.has(path.basename(targetOf(caller))))
      .filter((caller) => caller.job.permissions?.["issues"] === "write")
      .map(callerName);

    expect(offenders).toEqual([]);
    // Not vacuous: the exempt callers are in the same files and do grant it.
    expect(callers.filter((caller) => caller.job.permissions?.["issues"] === "write")).toHaveLength(6);
  });
});

/**
 * **A repository opted into the service orchestrator gets no Actions run**
 * (#455). Every job of every reusable either caller set calls opens its `if:`
 * with the skip, so the service and Actions never both answer one label. Each
 * job carries it rather than only the first, because a job whose `if:` holds
 * `always()` runs after a skipped one.
 *
 * Unset, `vars` gives the empty string and the skip is true, so a condition is
 * its old self only where the rest of it is one operand of the `&&`: a `||`
 * outside parentheses would bind the skip to its first half alone.
 */
describe("every reusable job skips on a service-served repository", () => {
  const reusables = [...new Set(callers.map(targetOf))].sort();
  const jobs = reusables.flatMap((file) =>
    Object.entries(workflowOf(file).jobs).map(([id, job]) => [`${file} ${id}`, job] as const),
  );

  /** Whether `||` appears outside every parenthesis. */
  const topLevelOr = (condition: string): boolean => {
    let depth = 0;
    for (let i = 0; i < condition.length; i += 1) {
      if (condition[i] === "(") depth += 1;
      if (condition[i] === ")") depth -= 1;
      if (depth === 0 && condition.startsWith("||", i)) return true;
    }
    return false;
  };

  it("finds every reusable", () => {
    expect(reusables).toHaveLength(7);
  });

  it.each(jobs)("%s: opens its condition with the skip, as one operand of an `&&`", (_, job) => {
    const condition = (job.if ?? "").replace(/\s+/g, " ").trim();

    expect(condition.startsWith(`${SKIP} && `), condition).toBe(true);
    expect(topLevelOr(unskipped(condition) ?? "")).toBe(false);
  });

  it("refuses a condition that does not open with it, or whose rest is a bare `||`", () => {
    expect(unskipped("github.event.label.name == 'agent:review'")).toBe("github.event.label.name == 'agent:review'");
    expect(topLevelOr("a && ( b || c )")).toBe(false);
    expect(topLevelOr("a && b || c")).toBe(true);
  });
});

/**
 * The agent's own runtime, pinned (#638): an unpinned install takes whatever
 * Claude Code released last, so its default effort for the model, and so a
 * run's cost, could move between two runs with nothing here changed. Held to
 * one version across the reusables, like the runner pin, so bumping it is one
 * decision rather than five.
 */
describe("every reusable that starts the agent installs one pinned Claude Code", () => {
  const CLAUDE_CODE_INSTALL = /^npm install -g @anthropic-ai\/claude-code@(\d+\.\d+\.\d+)$/;
  const agentRuns = (file: string): readonly Step[] => stepsOf(file).filter((s) => subcommandRun(s) === path.basename(file, ".yml"));
  const starting = runnerWorkflows.filter((file) => agentRuns(file).length > 0);

  it("finds the five that start it", () => {
    expect(starting.map((file) => path.basename(file, ".yml")).sort()).toEqual(["fix", "implement", "implement-prd", "review", "update-branch"]);
  });

  it("installs it at one version, the same in each", () => {
    const versions = starting.map((file) => {
      const installs = stepsOf(file).filter((s) => (s.run ?? "").includes("@anthropic-ai/claude-code"));
      expect(installs, file).toHaveLength(1);
      const version = CLAUDE_CODE_INSTALL.exec((installs[0]?.run ?? "").trim())?.[1];
      expect(version, `${file} installs Claude Code unpinned`).toBeDefined();
      return version;
    });
    expect(new Set(versions).size, versions.join(", ")).toBe(1);
  });

  /**
   * The service orchestrator's worker installs `CLAUDE_CODE_VERSION` (#651),
   * which the box's install script defaults and the example conf repeats: held
   * to the reusables' pin, so a box freshly installed at a release runs the
   * Claude Code its reusables do. An upgrade leaves `worker.env` as it is, so
   * this holds the default only, not what an upgraded box runs.
   */
  it("is the version the service's worker installs by default", () => {
    const pinned = starting.map((file) => CLAUDE_CODE_INSTALL.exec(stepsOf(file).find((s) => (s.run ?? "").includes("@anthropic-ai/claude-code"))?.run?.trim() ?? "")?.[1]);
    const defaulted = /^CLAUDE_CODE_VERSION=\$\{CLAUDE_CODE_VERSION:-([^}]+)\}$/m.exec(fs.readFileSync("deploy/box/install-box.sh", "utf8"))?.[1];
    const example = /^#CLAUDE_CODE_VERSION=(.+)$/m.exec(fs.readFileSync("deploy/agent-service.conf.example", "utf8"))?.[1];
    expect(pinned[0]).toBeDefined();
    expect(defaulted, "install-box.sh's default").toBe(pinned[0]);
    expect(example, "agent-service.conf.example's").toBe(pinned[0]);
  });

  /** The effort and the TTL arrive as the model does: repository variables, `""` where unset. */
  it.each(starting)("%s hands its runner the effort and the prompt cache's TTL", (file) => {
    const workflow = path.basename(file, ".yml").toUpperCase().replace(/-/g, "_");
    for (const step of agentRuns(file)) {
      for (const name of ["AGENT_EFFORT", `AGENT_EFFORT_${workflow}`, "AGENT_PROMPT_CACHE_TTL"]) {
        expect(step.env?.[name], name).toBe(`\${{ vars.${name} }}`);
      }
    }
  });
});

/**
 * A hardcoded `main` is the failure class of
 * jeffwlawson/winget-manifest-lint#71 and jeffwlawson/winget-manifest-lint#100:
 * on a PR stacked on another branch — or in a repo whose default branch is
 * `master` — every git operation silently addresses the wrong branch. No error,
 * wrong result.
 *
 * jeffwlawson/winget-manifest-lint#71 and jeffwlawson/winget-manifest-lint#100
 * fixed the three PR workflows, which read the base from the event. The two
 * `implement` workflows have no event field to read: they *choose* a branch to
 * work from, and jeffwlawson/winget-manifest-lint#98 made that choice the
 * `default-branch` input rather than a literal. So the rule is now one rule
 * over the whole loop — no workflow, and no runner, names a default branch of
 * its own.
 */
describe("the loop works against a base ref it is told, never a literal", () => {
  /**
   * Where the base comes from, per event. A PR event carries the real base and
   * the input is only the fallback for an event that somehow carries none; an
   * `issues` event carries nothing, so the input *is* the answer.
   *
   * Both are asserted as exact strings rather than a permissive regex: the
   * failure being prevented is a base read from somewhere else entirely, and a
   * pattern loose enough to allow either shape would allow that too.
   */
  it.each(PR_WORKFLOWS)("%s: falls back from the event to the input", (file) => {
    expect(fs.readFileSync(file, "utf8")).toContain(
      "BASE_REF: ${{ github.event.pull_request.base.ref || inputs.default-branch }}",
    );
  });

  it.each([IMPLEMENT, PRD])("%s: takes the base from the input alone", (file) => {
    expect(fs.readFileSync(file, "utf8")).toContain("BASE_REF: ${{ inputs.default-branch }}");
  });

  /**
   * The word, not just `origin/main`. The failure class is "a git verb was
   * handed `main`", which `git merge main --no-edit`, `git rev-parse main`,
   * `gh pr create --base main` and `base="main"` all are while matching no
   * `origin/`-shaped pattern.
   *
   * One exemption, and it is narrow: shell lines only, so a YAML comment may
   * still say `origin/main` while explaining what the input replaced. The
   * `${VAR:-main}` exemption this check used to carry is gone — every workflow
   * now gets a non-empty `BASE_REF` from an input whose own default is the
   * adopter's, so a second in-shell fallback would only ever fire on a repo
   * that had already said `default-branch: ''` and meant it.
   */
  it.each(runnerWorkflows)("%s: no shell line names main as a branch", (file) => {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const inRun = runBlockLines(lines);

    const offenders = lines
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line, n }) => inRun.has(n) && !/^\s*#/.test(line))
      .filter(({ line }) => /\bmain\b/.test(line))
      .map(({ line, n }) => `${file}:${n} ${line.trim()}`);

    expect(offenders).toEqual([]);
  });

  /**
   * The prompts, which are the half an adopter cannot edit: they ship inside the
   * package (jeffwlawson/winget-manifest-lint#96), so a `main` in one is not a
   * hand-edit an adopter forgot but a branch name they have no way to change at
   * all.
   *
   * Walked rather than listed, for the same reason the de-domaining checks below
   * are: the next prompt is written by someone with this repo's default branch
   * in their head. `update-branch/extraction.md` is the one that bites hardest —
   * on the conflicts path its output *is* the comment posted to the PR, and it
   * cannot be templated, because `runWithExtraction` drops `promptArgs` before
   * the extraction run and a `{{BASE_REF}}` there would arrive literal. A
   * `main`-shaped few-shot is the whole steer it gets.
   */
  const promptFiles = sandcastleFiles.filter((f) => f.endsWith(".md") && !f.endsWith("README.md"));

  it("finds prompts to check", () => {
    expect(promptFiles.length).toBeGreaterThan(0);
  });

  it.each(promptFiles)("%s: does not hardcode main", (file: string) => {
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/\borigin\/main\b|`main`|\bmain\.\.\.?/);
  });

  /**
   * The three prompts that talk about a branch relationship say which branch,
   * and say it from the environment. `update-branch` describes the merge it is
   * cleaning up after; the two `implement` prompts tell the agent what its own
   * branch was cut from and, for a PRD, what to diff to see the earlier slices.
   */
  it.each(["update-branch", "implement", "implement-prd"])(
    "%s/prompt.md is templated with the base ref",
    (dir: string) => {
      expect(
        fs.readFileSync(`${dir}/prompt.md`, "utf8"),
      ).toContain("{{BASE_REF}}");
    },
  );

  /**
   * `implement.ts` counted commits with `git rev-list --count main..HEAD` — the
   * only unconditional `main` in a runner rather than in YAML, and the only one
   * that *hard-errors*: `sh` is `execSync`, so on a repo with no `main` ref the
   * run aborts after the agent has done all of its work (docs/ADOPTING.md §5).
   */
  it("implement counts its commits against the base it was given", () => {
    const text = fs.readFileSync("implement/implement.ts", "utf8");

    expect(text).not.toContain("main..HEAD");
    expect(text).toContain("const BASE_REF = INPUTS.BASE_REF;");
    expect(RUNNERS.implement.inputs.BASE_REF).toEqual({ required: true });
  });

  /**
   * …and `update-branch.ts` renders the base into its prompt, so an unset
   * `BASE_REF` there described the wrong merge rather than failing. Required
   * now: the workflow always supplies one, so an absent value is a
   * misconfiguration to say out loud rather than to paper over.
   */
  it("update-branch requires the base ref rather than defaulting to one", () => {
    const text = fs.readFileSync(
      "update-branch/update-branch.ts",
      "utf8",
    );

    expect(text).toContain("const BASE_REF = INPUTS.BASE_REF;");
    expect(RUNNERS["update-branch"].inputs.BASE_REF).toEqual({ required: true });
    expect(text).not.toMatch(/\|\|\s*"main"/);
  });
});

/**
 * One group per PR, across every workflow that touches it
 * (jeffwlawson/winget-manifest-lint#102). Review used to sit in
 * `agent-review-pr-*` while fix and update-branch shared `agent-mutate-pr-*`,
 * so a review could diff a branch *while* a fix pushed to it — a review of a
 * tree state that never existed. The hazard is review reading during another
 * job's write, which its `contents: read` does nothing to prevent.
 */
describe("every PR workflow shares one concurrency group per PR", () => {
  const PR_GROUP = "agent-pr-${{ github.event.pull_request.number }}";

  /**
   * A split run's group is the workflow's, keyed so another label's event
   * takes one of its own (#309): the same per-PR group for the run's own
   * label, which is the one that matters here.
   */
  const groupOf = (file: string): string => {
    if (SPLIT_RUNS[file] === undefined) return PR_GROUP;
    const label = `agent:${path.basename(file, ".yml")}`;
    return `${PR_GROUP}\${{ github.event.label.name != '${label}' && format('-other-{0}', github.run_id) || '' }}`;
  };

  it.each(PR_WORKFLOWS)("%s: is in the per-PR group, first-come", (file) => {
    const concurrency = SPLIT_RUNS[file] === undefined ? jobOf(file).concurrency : workflowOf(file).concurrency;

    expect(concurrency?.group).toBe(groupOf(file));
    expect(concurrency?.["cancel-in-progress"]).toBe(false);
  });

  /**
   * Sharing a group turns review's CI wait into a trap: a `fix` labelled
   * mid-review is queued behind it, a queued job is a check run in a
   * non-completed state, and review would spend 15 of its 20 minutes waiting
   * for a job that cannot start until review ends. Every agent job is excluded
   * from the wait, not just review's own.
   */
  it("agent-review waits on no agent job", () => {
    const excluded = AGENT_CHECKS;

    // The names the loop actually produces, derived from the workflows rather
    // than listed: a called workflow's job is `<caller job id> / <called job
    // id>`, so every sibling was renamed by the conversion
    // (jeffwlawson/winget-manifest-lint#98). This check used to assert the
    // pattern *contained* the words `review`, `fix` and so on — which
    // `^(review|fix|update-branch|implement)$` did while matching none of the
    // names below, so it stayed green over a review that would queue behind a
    // labelled `fix` and burn its whole 900 s on it.
    //
    // Deduplicated because there are two caller sets — the reference copies and
    // this repo's own — and they deliberately share job ids, so both produce
    // the same five names. The property is about the names the loop emits, not
    // how many files happen to emit them.
    //
    // Every called job, not just the first: `review / post-review` is a check
    // run on the pull request too (#257).
    const checkRuns = [
      ...new Set(
        callers.flatMap((caller) =>
          Object.keys(workflowOf(targetOf(caller)).jobs).map((called) => `${caller.id} / ${called}`),
        ),
      ),
    ];

    expect(checkRuns).toHaveLength(20);
    // implement's gate and publish jobs, around the job that runs its agent,
    // and the same for fix, update-branch and implement-prd (#308), whose run
    // has a catch-up job besides. Matched by the caller job's id, as
    // `implement` always was.
    expect(checkRuns).toContain("implement / gate");
    expect(checkRuns).toContain("implement / publish");
    expect(checkRuns).toContain("fix / gate");
    expect(checkRuns).toContain("fix / publish");
    expect(checkRuns).toContain("update-branch / gate");
    expect(checkRuns).toContain("update-branch / publish");
    expect(checkRuns).toContain("implement-prd / gate");
    expect(checkRuns).toContain("implement-prd / catch_up");
    expect(checkRuns).toContain("implement-prd / publish");
    // The posting job (#257): it runs after this wait, and it is not evidence
    // about the diff whenever it does.
    expect(checkRuns).toContain("review / post-review");
    // …and the PRD chain's advance job (PRD #222), which runs after it on a
    // PRD PR, so a later round on the same head sees it.
    expect(checkRuns).toContain("review / advance");
    // …and the review's time limit (#220), which finishes before the review
    // starts and is no evidence about the diff either.
    expect(checkRuns).toContain("review / time-limit");
    expect("agent-review / time-limit").toMatch(excluded);
    // …and the red check (#231), whose check run reads red exactly when it
    // finds what it looks for, and so must never read as CI.
    expect(checkRuns).toContain("review / red-check");
    expect("agent-review / red-check").toMatch(excluded);
    // …and the merge gate (#588), which polls for the very verdict this wait
    // is collecting the evidence for: each waiting on the other would hold
    // both until their bounds ran out.
    expect(checkRuns).toContain("merge / merge");
    expect("agent-merge / merge").toMatch(excluded);
    // Every one but follow-ups' (#224): it runs only on a closed pull
    // request, so it never meets this wait.
    expect(checkRuns).toContain("follow-ups / follow-ups");
    for (const name of checkRuns) {
      if (name === "follow-ups / follow-ups") expect(name).not.toMatch(excluded);
      else expect(name).toMatch(excluded);
    }
    expect("agent-review / advance").toMatch(excluded);
    // And under a caller job an adopter renamed, where only the second half is
    // ours to know.
    expect("agent-review / post-review").toMatch(excluded);
    // Named `post-review` rather than `post`, so a repository's own CI job
    // called `post` is still CI.
    expect("CI / post").not.toMatch(excluded);
    // Bare job ids too — an adopter is free to inline a job rather than call
    // one, and the pattern predates the split.
    for (const name of ["review", "fix", "update-branch", "implement", "implement-prd"]) {
      expect(name).toMatch(excluded);
    }
    // Not `follow-ups` (#224): that workflow only fires on a closed pull
    // request (#50), and this wait only runs on an open one.
    expect("follow-ups").not.toMatch(excluded);

    // Bounded at both ends, or the exclusion eats the CI it exists to collect.
    // These are repo checks whose names merely start or end near an agent's.
    for (const name of ["fixtures", "CI", "CI / verify", "CI / fix-lint", "build / fixtures"]) {
      expect(name).not.toMatch(excluded);
    }
    // The pattern is the command's (#421), which reads every check run through
    // one filter: the wait, the list written into the prompt and the verdict's
    // single word (#96) alike, as `tests/review/collect-checks.test.ts` runs.
    expect(waitStep().run ?? "").toMatch(/-- agent-workflows review:collect-checks$/);
  });

  /**
   * The grant the workflow-runs read spends (#221), in all three places it has
   * to be: the reusable half's ceiling, and both caller sets, where it is
   * actually granted. A run waiting for approval has created no check run, so
   * without the scope the wait cannot see it and reads "no CI" as green.
   */
  it("holds the actions grant in the review ceiling and in every review caller", () => {
    const halves = [jobOf(REVIEW), ...callersOfWorkflow(REVIEW).map((caller) => caller.job)];

    expect(halves).toHaveLength(3);
    for (const job of halves) expect(job.permissions?.["actions"]).toBe("read");
    // Only the review job: the posting job and the rest read no runs.
    expect(workflowOf(REVIEW).jobs["post-review"]?.permissions).not.toHaveProperty("actions");
  });

  /**
   * A group declared at workflow level too would put the same job in two
   * groups, which GitHub rejects; a second job-level one would mean a second
   * job, which `jobOf` already refuses.
   */
  it.each(PR_WORKFLOWS)("%s: declares exactly one group", (file) => {
    const groups = [...fs.readFileSync(file, "utf8").matchAll(/^\s*group:\s*(.+)$/gm)].map((m) =>
      (m[1] ?? "").trim(),
    );

    expect(groups).toEqual([groupOf(file)]);
  });
});

/**
 * A closed or merged PR is refused before any work happens. `agent-review` had
 * no guard at all: labelling a merged PR ran a full agent pass over merged
 * work, then failed at `gh pr ready` — which cannot convert a merged PR — and
 * blamed a missing `AGENT_PAT` for it (jeffwlawson/winget-manifest-lint#102).
 */
describe("PR workflows refuse a closed or merged PR", () => {
  it.each(PR_WORKFLOWS)("%s: reads the PR state from the event", (file) => {
    const text = fs.readFileSync(file, "utf8");

    expect(text).toContain("PR_STATE: ${{ github.event.pull_request.state }}");
    expect(text).toContain("PR_MERGED: ${{ github.event.pull_request.merged }}");
  });

  /**
   * Review's guard is `review:gate` (#420), which refuses a closed or merged
   * pull request from the state the job hands it (`tests/review/gate.test.ts`).
   * Its first work is the Node the command runs on, ungated, then the step
   * that keeps that Node's registry to the package's steps (#429), then the
   * gate, ungated, then the step that hands its decisions on as `state`'s
   * outputs, which every later step reads.
   */
  it("review.yml: the gate is the first work after its Node, ungated, and hands on its decisions as `state`", () => {
    const steps = stepsOf(REVIEW);
    expect(firstWorkStep(REVIEW)?.name).toBe(steps[1]?.name);
    const at = 1;

    expect(steps.slice(at, at + 4).map((s) => [s.name, s.id, s.if])).toEqual([
      ["Set up Node for the gate", undefined, undefined],
      ["Keep the package's registry to the package's steps", "npmrc", undefined],
      ["Settle what this run reviews", "gate", undefined],
      ["Hand the gate's decisions to the job", "state", "always()"],
    ]);
    expect(steps[at + 2]?.run ?? "").toMatch(/-- agent-workflows review:gate$/);
  });

  /**
   * Fix's guard is `fix:gate` (#470), which refuses a closed or merged pull
   * request from the state the job hands it (`tests/fix/gate.test.ts`). Its
   * first work is the Node the command runs on, ungated, then the gate,
   * ungated, then the step that hands its decision on as `state`'s outputs,
   * which the job's `refused` and the clock read.
   */
  it("fix.yml: the gate is the first work after its Node, ungated, and hands on its decision as `state`", () => {
    const steps = stepsOf(FIX);

    expect(steps.slice(0, 5).map((s) => [s.name, s.id, s.if])).toEqual([
      ["Set up Node for the gate", undefined, undefined],
      // The loop's token, read with and never written with (#903).
      ["Resolve the loop's token", "token", undefined],
      ["Refuse or claim the pull request", "gate", undefined],
      ["Hand the gate's decision to the job", "state", "always()"],
      ["Start the agent's clock", "clock", "steps.state.outputs.proceed == 'true'"],
    ]);
    expect(steps[2]?.run ?? "").toMatch(/-- agent-workflows fix:gate$/);
    expect(jobNamed(FIX, "gate").steps).toHaveLength(5);
  });

  /**
   * Update-branch's guard is `update-branch:gate` (#481), which refuses a
   * closed or merged pull request from the state the job hands it
   * (`tests/update-branch/gate.test.ts`). The gate job's steps, in order: the
   * Node the commands run on, the gate, the glue handing its decision on as
   * `state`, the checkout, `update-branch:merge`, the glue handing the merge
   * on as `merged`, and the clock. Every step past the glue waits on the
   * gate's decision, and only the two commands hold a token.
   */
  it("update-branch.yml: the gate job is two commands either side of the checkout, and their glue", () => {
    const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
    const gate = jobNamed(UPDATE, "gate");
    const steps = gate.steps ?? [];

    expect(steps.map((s) => [s.name, s.id, s.if])).toEqual([
      ["Set up Node for the gate", undefined, undefined],
      ["Install the package", undefined, undefined],
      // The loop's token, read with and never written with (#928).
      ["Resolve the loop's token", "token", undefined],
      ["Refuse or claim the pull request", "gate", undefined],
      ["Hand the gate's decision to the job", "state", "always()"],
      ["Checkout PR head", undefined, "steps.state.outputs.proceed == 'true'"],
      ["Attempt the merge", "merge", "steps.state.outputs.proceed == 'true'"],
      ["Hand the merge to the job", "merged", "always() && steps.state.outputs.proceed == 'true'"],
      ["Start the agent's clock", "clock", "steps.state.outputs.proceed == 'true'"],
    ]);
    expect(steps[3]?.run ?? "").toMatch(/-- agent-workflows update-branch:gate$/);
    expect(steps[6]?.run ?? "").toMatch(/-- agent-workflows update-branch:merge$/);
    // Only the two command steps run the package, both from the install
    // made before the checkout, which is the one step handed the registry
    // token: `npm exec` finds a package it ran itself in its own cache, not
    // under the prefix, so the merge could not reuse the gate's. From
    // `RUNNER_TEMP`, so no `.npmrc` of the checkout is read. The job's `GH_TOKEN` is the workflow token, which only the
    // commands spend: no other step names `gh` or `git`.
    expect(steps.filter((s) => /npm exec/.test(s.run ?? "")).map((s) => s.id)).toEqual(["gate", "merge"]);
    expect(steps.filter((s) => s.env?.["NODE_AUTH_TOKEN"] !== undefined).map((s) => s.name)).toEqual(["Install the package"]);
    expect(steps[1]?.run).toBe(`npm install --prefix "$RUNNER_TEMP" --no-save @jeffwlawson/agent-workflows@${PIN.slice(1)}`);
    expect(steps[1]?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(steps[1]?.env).toEqual({ NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
    expect(steps[6]?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(steps[6]?.env).toEqual({ OUTPUT_DIR: "${{ runner.temp }}/merge", CHECKOUT: "${{ github.workspace }}" });
    expect(gate.env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    for (const step of steps.filter((s) => s.id !== "gate" && s.id !== "merge" && s.id !== "token" && s.name !== "Install the package")) {
      expect(step.run ?? "", step.name).not.toMatch(/\bgh |\bgit |GH_TOKEN|secrets\./);
      expect(JSON.stringify(step.env ?? {}), step.name).not.toMatch(/secrets\./);
    }
    // Nothing the gate writes has to start a run, but it reads who approved a
    // staged resolution with the loop's token (#928), as `fix:gate` does:
    // minted in a step of its own, and a mint that fails leaves the input
    // empty rather than failing the run.
    for (const step of steps.filter((s) => s.id !== "token")) {
      expect(JSON.stringify(step), step.name).not.toMatch(/AGENT_PAT|AGENT_APP|loop-token/);
    }
    expect(COMMANDS["update-branch:gate"].inputs.LOOP_TOKEN).toEqual({ required: false, default: "" });
    expect(steps[3]?.env?.["LOOP_TOKEN"]).toBe("${{ steps.token.outputs.token }}");
    expect(steps[3]?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ steps.token.outputs.source }}");
    expect(steps[2]?.["continue-on-error"]).toBe(true);
    // The wait's bound is the command's default, not a setting of this file's.
    expect(steps[3]?.env?.["POST_WAIT_SECONDS"]).toBeUndefined();
    expect(gate.env?.["PR_STATE"]).toBe("${{ github.event.pull_request.state }}");
    expect(gate.env?.["PR_MERGED"]).toBe("${{ github.event.pull_request.merged }}");
  });

  /**
   * The gate job has no Node before its checkout, so Node and the registry
   * are set up for the gate, as fix's gate job does, and the job is bounded
   * at `packages: read` for the install.
   */
  it("update-branch.yml: sets up Node for the gate, and installs the package with `packages: read`", () => {
    const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
    const node = (jobNamed(UPDATE, "gate").steps ?? []).find((s) => s.name === "Set up Node for the gate");

    expect(node?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(jobNamed(UPDATE, "gate").permissions).toEqual({ contents: "read", "pull-requests": "write", packages: "read" });
  });

  /**
   * The job's outputs keep their names and meanings, so the agent's and the
   * publish jobs read them unchanged: `refused` with its three values,
   * `status`, `base` and `conflicts` from `merge.json`, and the reason either
   * command failed with as `failure-reason`, which `update-branch:conclude`
   * reads as its `GATE_REASON`.
   */
  it("update-branch.yml: hands both commands' files on as the job's outputs", () => {
    const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
    const gate = jobNamed(UPDATE, "gate");
    const steps = gate.steps ?? [];
    const state = steps.find((s) => s.id === "state")?.run ?? "";
    const merged = steps.find((s) => s.id === "merged")?.run ?? "";

    expect(gate.outputs).toEqual({
      refused: "${{ steps.state.outputs.proceed == 'true' && 'false' || steps.state.outputs.proceed == 'false' && 'true' || '' }}",
      status: "${{ steps.merged.outputs.status }}",
      base: "${{ steps.merged.outputs.base }}",
      conflicts: "${{ steps.merged.outputs.conflicts }}",
      "allow-protected": "${{ steps.state.outputs.allowProtected }}",
      approved: "${{ steps.state.outputs.approved }}",
      started: "${{ steps.clock.outputs.started }}",
      "failure-reason": "${{ steps.state.outputs.failure-reason || steps.merged.outputs.failure-reason }}",
    });
    expect(COMMANDS["update-branch:gate"].outputs).toContain("gate.json");
    expect(COMMANDS["update-branch:merge"].outputs).toContain("merge.json");
    expect(steps[3]?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}");
    expect(state).toContain('file="${RUNNER_TEMP}/gate.json"');
    expect(state).toContain(`jq -r 'to_entries[] | "\\(.key)=\\(.value)"' "$file" >> "$GITHUB_OUTPUT"`);
    expect(merged).toContain('file="${RUNNER_TEMP}/merge/merge.json"');
    expect(merged).toContain('"conflicts=\\(.conflicts | join(" ") | gsub("[\\r\\n]"; " "))"');
    for (const [run, dir] of [[state, ""], [merged, "/merge"]] as const) {
      expect(run).toContain(`reason="\${RUNNER_TEMP}${dir}/failure_reason.txt"`);
      expect(run).toContain('echo "failure-reason<<${delimiter}"');
      expect(run.indexOf("failure-reason<<")).toBeLessThan(run.indexOf(".json"));
    }
    const conclude = (jobNamed(UPDATE, "publish").steps ?? []).find((s) => s.name === "Conclude the run");
    expect(conclude?.env?.["GATE_REASON"]).toBe("${{ needs.gate.outputs.failure-reason }}");
    expect(COMMANDS["update-branch:conclude"].inputs).toHaveProperty("GATE_REASON");
  });

  const PROCEED = "steps.state.outputs.proceed == 'true'";

  /**
   * The two things a refused run must not have done: checked the branch out,
   * and told the PR an agent is working on it. Both are asserted on the step
   * that does them rather than on step order, so moving a step cannot quietly
   * escape the guard.
   */
  it.each(PR_WORKFLOWS)("%s: checkout is gated on the guard", (file) => {
    const checkout = stepsOf(file).filter((s) => (s.uses ?? "").startsWith("actions/checkout@"));

    expect(checkout).not.toHaveLength(0);
    // Where the run is split, a checkout past the gate is in a job that runs
    // only where the gate went ahead, or behind a step that needs the agent's
    // job to have succeeded, which it cannot have where it never ran.
    const goAhead = [PROCEED, "needs.gate.outputs.refused == 'false'", "needs.gate.outputs.status == '", `needs.${path.basename(file, ".yml")}.result == 'success'`];
    for (const step of checkout) {
      const condition = conditionOf(file, step);
      expect(goAhead.some((c) => condition.includes(c)), `${step.name}: ${condition}`).toBe(true);
    }
  });

});

// The pushing half of #229, every run that pushes and then asks for a review
// waiting for the pull request to show the pushed commit as its head first, is
// each command's now, through `waitForHead` in `shared/head-wait.ts`: fix's
// `fix:publish`'s (#468), update-branch's `update-branch:publish`'s (#484),
// implement's `implement:publish`'s (#492) and implement-prd's
// `implement-prd:publish`'s (#503), each held in that command's tests.

/**
 * Which commit a review is about (#229). The `labeled` payload names the head
 * at label time, and that is stale twice over: a review queued behind a fix
 * starts after the fix has pushed, and GitHub moves a pull request's head
 * asynchronously after a push, so a label added the moment a run pushed can
 * carry the commit before the push, with `headRefOid` agreeing. #228 posted its
 * verdict on the pre-fix commit that way.
 *
 * So `review:gate` reads the branch tip from the repository's refs, reviews
 * it where it descends from the payload's commit, refuses by name where it
 * does not, and everything after reads the one commit it settled on (#420).
 * The branches are executed in `tests/review/gate.test.ts`; what is held here
 * is the wiring, which no call of the command can see.
 */
describe("agent-review settles on one commit and reads nothing else", () => {
  const gateStep = (): Step | undefined => stepsOf(REVIEW).find((s) => s.id === "gate");
  const copyStep = (): Step | undefined => stepsOf(REVIEW).find((s) => s.id === "state");
  const RESOLVED = "${{ steps.state.outputs.sha }}";

  it("hands the gate the commit and the state the label's event carried", () => {
    expect(gateStep()?.env?.["HEAD_SHA"]).toBe("${{ github.event.pull_request.head.sha }}");
    expect(jobOf(REVIEW).env?.["PR_STATE"]).toBe("${{ github.event.pull_request.state }}");
    expect(jobOf(REVIEW).env?.["PR_MERGED"]).toBe("${{ github.event.pull_request.merged }}");
    expect(jobOf(REVIEW).env?.["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
    // The wait for the pull request's head is the command's default, not a
    // setting of this file's.
    expect(gateStep()?.env?.["HEAD_WAIT_SECONDS"]).toBeUndefined();
    expect(COMMANDS["review:gate"].inputs.HEAD_WAIT_SECONDS).toEqual({ required: false, default: "60" });
  });

  /**
   * `gate.json` is a declared output of the gate, written into the
   * directory the copy reads, and the copy names no key itself: the gate's
   * keys are the step's outputs, which are today's names.
   */
  it("copies the gate's decisions into the step outputs, under the gate's own names", () => {
    expect(COMMANDS["review:gate"].outputs).toContain("gate.json");
    expect(gateStep()?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}");
    const run = copyStep()?.run ?? "";
    expect(run).toContain('file="${RUNNER_TEMP}/gate.json"');
    expect(run).toContain(`jq -r 'to_entries[] | "\\(.key)=\\(.value)"' "$file" >> "$GITHUB_OUTPUT"`);
    for (const name of ["proceed", "refusal", "blocked", "sha", "round"]) {
      expect(jobOf(REVIEW).outputs?.[name], name).toBe(`\${{ steps.state.outputs.${name} }}`);
    }
  });

  /**
   * The acceptance criterion in one place: the checkout, the CI wait and both
   * status posts read the resolved commit, and no step past the guard reads the
   * payload's head again.
   */
  it("checks out, waits on CI for, and posts every status on the resolved commit", () => {
    const steps = stepsOf(REVIEW);
    const named = (prefix: string): Step | undefined => steps.find((s) => (s.name ?? "").startsWith(prefix));

    expect(named("Checkout PR head")?.with?.["ref"]).toBe(RESOLVED);
    expect(named("Wait for other checks")?.env?.["REVIEWED_SHA"]).toBe(RESOLVED);
    // The posting job reads the same answer, handed over as the review job's
    // `sha` (#257), and never the payload's.
    expect(jobOf(REVIEW).outputs?.["sha"]).toBe(RESOLVED);
    const posting = writerStepsOf(REVIEW);
    const posted = (prefix: string): Step | undefined => posting.find((s) => (s.name ?? "").startsWith(prefix));
    expect(posted("Publish the review")?.env?.["REVIEWED_SHA"]).toBe("${{ needs.review.outputs.sha }}");
    expect(posted("Conclude the run")?.env?.["REVIEWED_SHA"]).toBe("${{ needs.review.outputs.sha }}");
    for (const step of [...steps.slice(steps.findIndex((s) => s.id === "state") + 1), ...posting]) {
      expect(JSON.stringify(step)).not.toContain("pull_request.head.sha");
    }
  });
});

/**
 * The fix's own version of that refusal (#188), against the **branch ref**
 * rather than the pull request's head: the case that raised it had the pull
 * request reporting the old SHA after the branch moved, so asking the pull
 * request would agree with the stale event. A fix run started behind the
 * branch fast-forwards, finds nothing to do, and replies to every thread
 * again.
 *
 * Since #470 it is `fix:gate`'s, and its refusals, their sentences, their
 * labels and the unreadable head that refuses where review's proceeds are
 * executed in `tests/fix/gate.test.ts`. What is held here is the wiring,
 * which no call of the command can see.
 */
describe("agent-fix's gate is `fix:gate`, handed the event's head", () => {
  const gateStep = (): Step | undefined => jobNamed(FIX, "gate").steps?.find((s) => s.id === "gate");
  const copyStep = (): Step | undefined => jobNamed(FIX, "gate").steps?.find((s) => s.id === "state");

  /**
   * Still the SHA the push's lease pins, so the two agree on what "current"
   * is: `fix:publish` leases on `HEAD_SHA`, the same event field (#468).
   */
  it("hands the gate the commit and the state the label's event carried", () => {
    const gate = jobNamed(FIX, "gate");

    expect(gateStep()?.env?.["HEAD_SHA"]).toBe("${{ github.event.pull_request.head.sha }}");
    expect(gate.env?.["PR_STATE"]).toBe("${{ github.event.pull_request.state }}");
    expect(gate.env?.["PR_MERGED"]).toBe("${{ github.event.pull_request.merged }}");
    expect(gate.env?.["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
    expect(gate.env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(stepsOf(FIX).find((s) => s.id === "publish")?.env?.["HEAD_SHA"]).toBe("${{ github.event.pull_request.head.sha }}");
    // The wait's bound is the command's default, not a setting of this file's.
    expect(gateStep()?.env?.["POST_WAIT_SECONDS"]).toBeUndefined();
    // Nothing the gate writes has to start a run, but it reads who approved a
    // staged change with the loop's token (#903), as `merge:gate` reads its
    // labeller's: minted in a step of its own, and a mint that fails leaves
    // the input empty rather than failing the run.
    expect(COMMANDS["fix:gate"].inputs.LOOP_TOKEN).toEqual({ required: false, default: "" });
    expect(gateStep()?.env?.["LOOP_TOKEN"]).toBe("${{ steps.token.outputs.token }}");
    expect(gateStep()?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ steps.token.outputs.source }}");
    // The run the start comment links (#932).
    expect(gateStep()?.env?.["RUN_URL"]).toBe("${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}");
    const mint = (gate.steps ?? []).find((s) => s.id === "token");
    expect(mint?.["continue-on-error"]).toBe(true);
    for (const step of (gate.steps ?? []).filter((s) => s.id !== "token")) {
      expect(JSON.stringify(step), step.name).not.toMatch(/AGENT_PAT|AGENT_APP|loop-token/);
    }
  });

  /**
   * `gate.json` is a declared output of the gate, written into the directory
   * the copy reads. `refused` keeps its three values, `false`, `true`, and
   * empty for a gate that wrote no decision, so the later jobs' `if:`s are
   * unchanged.
   */
  it("copies the gate's decision into `refused`, with its three values", () => {
    expect(COMMANDS["fix:gate"].outputs).toContain("gate.json");
    expect(gateStep()?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}");
    const run = copyStep()?.run ?? "";
    expect(run).toContain('file="${RUNNER_TEMP}/gate.json"');
    expect(run).toContain('[ -f "$file" ] ||');
    expect(run).toContain(`jq -r 'to_entries[] | "\\(.key)=\\(.value)"' "$file" >> "$GITHUB_OUTPUT"`);
    expect(jobNamed(FIX, "gate").outputs?.["refused"]).toBe(
      "${{ steps.state.outputs.proceed == 'true' && 'false' || steps.state.outputs.proceed == 'false' && 'true' || '' }}",
    );
  });

  /**
   * A gate that claimed the run and then failed, at the probe, wrote its
   * sentence on its own runner: the copy step hands it on whole, under a
   * delimiter of its own, as the job's `failure-reason`, and `fix:conclude`
   * is told it as `GATE_REASON`.
   */
  it("hands the gate's reason on to fix:conclude", () => {
    const run = copyStep()?.run ?? "";

    expect(run).toContain('reason="${RUNNER_TEMP}/failure_reason.txt"');
    expect(run).toContain('echo "failure-reason<<${delimiter}"');
    expect(run.indexOf("failure-reason<<")).toBeLessThan(run.indexOf("gate.json"));
    expect(jobNamed(FIX, "gate").outputs?.["failure-reason"]).toBe("${{ steps.state.outputs.failure-reason }}");
    const conclude = (jobNamed(FIX, "publish").steps ?? []).find((s) => s.name === "Conclude the run");
    expect(conclude?.env?.["GATE_REASON"]).toBe("${{ needs.gate.outputs.failure-reason }}");
    expect(COMMANDS["fix:conclude"].inputs).toHaveProperty("GATE_REASON");
  });

  /**
   * The gate job has no checkout, so Node and the registry are set up for
   * the command alone, as review's gate job does. No adopter step runs in
   * it, so it needs none of the `userconfig` handling (#429) review's has.
   */
  it("sets up Node for the gate, and installs the package with `packages: read`", () => {
    const steps = jobNamed(FIX, "gate").steps ?? [];
    const node = steps.find((s) => s.name === "Set up Node for the gate");

    expect(node?.uses).toMatch(/^actions\/setup-node@/);
    expect(node?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(steps.map((s) => s.id)).not.toContain("npmrc");
    expect(gateStep()?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(jobNamed(FIX, "gate").permissions).toEqual({ contents: "read", "pull-requests": "write", packages: "read" });
    expect(steps.some((s) => (s.uses ?? "").startsWith("actions/checkout@"))).toBe(false);
  });

  /** No shell is left in the gate job that reads the head or writes the record. */
  it("leaves no shell pre-flight, transition or wait behind", () => {
    const shell = JSON.stringify(jobNamed(FIX, "gate"));

    expect(shell).not.toMatch(/ls-remote|gh pr (edit|comment|view)/);
    expect(stepsOf(FIX).map((s) => s.name)).not.toContain("Transition labels");
  });
});

/**
 * A PRD PR's review is a **slice round** or the **final review** (PRD #222).
 * The workflow tells the two apart by the mark the finishing run writes into
 * the PRD PR's body, before anything can fail, and hands the runner that one
 * answer; a slice round reads its slice off the PRD branch with the one
 * function every "which slice" question uses. The briefs' wording is
 * `shared/prd-round.ts`'s, and tested in `tests/prd-round.test.ts`; what is
 * held here is the wiring, which has no runtime symptom when it breaks: a
 * slice round handed the wrong brief reviews the whole PRD again, and a final
 * review taken for a slice round advances the chain off it.
 */
describe("agent-review tells a slice round from the final review on a PRD PR", () => {
  const RUNNER = "review/review.ts";
  const runner = (): string => fs.readFileSync(RUNNER, "utf8");
  const runStep = (): Step | undefined => stepsOf(REVIEW).find((s) => s.name === "Run review agent");

  /**
   * `review:gate` decides it (#420), on the head branch the job hands it,
   * against the prefix `shared/record.ts` spells; its arms are executed in
   * `tests/review/gate.test.ts`.
   */
  it("recognises a PRD PR by the prefix implement-prd names its branch with, and nothing else", () => {
    expect(prdBranch(171, "PRD slice PRs")).toBe("agent/prd-171-prd-slice-prs");
    // One reader of a PRD branch's parent (#644).
    expect(runner()).toContain("prdBranchParent(BRANCH)");
    expect(prdBranchParent("agent/issue-179-integration-review")).toBeUndefined();
    expect(prdBranchParent("agent/prd-171-prd-slice-prs")).toBe(171);
    expect(PRD_BRANCH_PREFIX).toBe("agent/prd-");
    expect(jobOf(REVIEW).env?.["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
  });

  /**
   * The mark is spelled once, in `shared/record.ts`, which
   * `implement-prd:publish` writes it by on the finishing run (#504) and
   * `implement-prd:gate` reads it by (#498): a reader looking for a mark
   * nobody writes would take every final review for a slice round.
   */
  it("reads the final review's mark the finishing run writes", () => {
    expect(FINAL_REVIEW_MARK).toBe("<!-- agent:final-review requested -->");
    expect(fs.readFileSync(PRD, "utf8")).not.toContain(FINAL_REVIEW_MARK);
    expect(fs.readFileSync("implement-prd/publish.ts", "utf8")).toContain("FINAL_REVIEW_MARK");
    expect(fs.readFileSync("implement-prd/chain.ts", "utf8")).toContain("FINAL_REVIEW_MARK");
  });

  it("hands the runner and every later job that one answer", () => {
    expect(runStep()?.env?.["ROUND"]).toBe("${{ steps.state.outputs.round }}");
    expect(jobOf(REVIEW).outputs?.["round"]).toBe("${{ steps.state.outputs.round }}");
    expect(runner()).toContain('INPUTS.ROUND === "final"');
    // Before the agent's checkout and every step that can fail after it.
    const names = stepsOf(REVIEW).map((s) => s.name ?? "");
    expect(names.indexOf("Settle what this run reviews")).toBeLessThan(names.indexOf("Checkout PR head"));
  });

  it("reads the slice off the PRD branch while the token is still in hand", () => {
    const text = runner();

    expect(text.indexOf("readSliceRound(INPUTS.GH_REPO, prdParent, BASE_REF)")).toBeGreaterThan(-1);
    expect(text.indexOf("readSliceRound(INPUTS.GH_REPO, prdParent, BASE_REF)")).toBeLessThan(text.indexOf("scrubGitHubTokens();"));
    expect(fs.readFileSync("shared/prd-round.ts", "utf8")).toContain("sliceRanges(");
  });

  /**
   * A PRD PR's body closes the parent and every sub-issue, so the first
   * closing keyword names the parent. A slice round is about one sub-issue,
   * and is handed it as its linked issue, with its acceptance criteria (#214).
   */
  it("hands a slice round its sub-issue as the linked issue", () => {
    expect(runner()).toMatch(
      /fetchPullRequestContext\(INPUTS\.GH_REPO, PR_NUMBER, BASE_REF, LOOP_ACCOUNTS, subIssue === undefined \? undefined : String\(subIssue\)\)/,
    );
    expect(runner()).toContain('const criteria = round?.kind === "final" ? [] : context.criteria;');
  });

  it("has no integration review, no PRD context and no slice PR left", () => {
    expect(fs.existsSync("shared/prd-context.ts")).toBe(false);
    expect(runner()).not.toContain("integration");
    expect(runner()).not.toContain("slice PR");
    expect(runner()).not.toContain("agent\\/slice-");
    expect(fs.readFileSync("shared/review-output.ts", "utf8")).not.toContain("sliceParent");
  });

  it("needs no new required input, so no caller changes", () => {
    const inputs = Object.entries(RUNNERS.review.inputs)
      .filter(([, input]) => input.required)
      .map(([name]) => name);
    expect(inputs).toEqual(["OUTPUT_DIR", "GH_REPO", "GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "PR_NUMBER", "BRANCH", "BASE_REF"]);
  });
});

/**
 * The review's third output channel (#47). The findings themselves live in the
 * review body, where a human reads them before merging; the label is what a
 * later workflow selects on, and what removing opts a PR out of.
 *
 * Neither half of that has a runtime symptom when it breaks. A marker that
 * never goes on leaves the findings visible and unfiled — indistinguishable
 * from a review that found nothing out of scope — and a marker that goes on
 * every review makes the whole channel noise.
 */
describe("agent-review marks a PR whose review recorded follow-ups", () => {
  /**
   * The label goes on in `review:publish` now (#417), after the review it
   * points at, and only where follow-ups survive the body's shedding;
   * `tests/review/publish.test.ts` holds each half. What the YAML still owns
   * is that no step of its own adds it, so the one rule is the command's.
   */
  it("adds the label in the command, and in no step of its own", () => {
    expect(FOLLOW_UPS_LABEL).toBe("agent:follow-ups");
    expect(fs.readFileSync(REVIEW, "utf8")).not.toContain(`--add-label "${FOLLOW_UPS_LABEL}"`);
    expect(fs.readFileSync("review/publish.ts", "utf8")).toContain("addLabel(pr, FOLLOW_UPS_LABEL)");
  });

  /**
   * Removed here only by a review that records no follow-ups (#888), so the
   * marker never points at an empty list: that cannot race a person's opt-out,
   * which wants it gone as well. A review that records some never removes it,
   * so the opt-out stays the human's. `tests/review/publish.test.ts` holds the
   * behaviour; this pins that the workflow itself removes nothing.
   */
  it("removes the marker only from publish, where the review recorded no follow-ups", () => {
    expect(fs.readFileSync(REVIEW, "utf8")).not.toContain(`--remove-label "${FOLLOW_UPS_LABEL}"`);
    expect(fs.readFileSync("review/publish.ts", "utf8")).toContain("removeLabel(pr, FOLLOW_UPS_LABEL)");
  });
});

/**
 * The verdict (#96): an outcome a maintainer can act on without reading the
 * review, posted where GitHub already shows the state of a commit.
 *
 * A commit status rather than a comment or a label, for one property neither of
 * those has — it is attached to a **commit**. A new commit carries no verdict
 * until one is posted for it, so a stale approval cannot survive a
 * push, and the status history is the only record of what past rounds said.
 *
 * Nothing here has a runtime symptom when it breaks. A status posted under the
 * wrong context is a second opinion nobody reconciles; one posted on the wrong
 * commit is a verdict about a tree that was not reviewed; and a run that fails
 * without posting one leaves the last verdict standing, which is the stale
 * "ready" this design exists to make impossible.
 */
describe("agent-review posts its verdict as a commit status", () => {
  const stepNamed = (name: string): Step | undefined =>
    [...stepsOf(REVIEW), ...writerStepsOf(REVIEW)].find((s) => s.name === name);
  const concludeStep = (): Step | undefined => stepNamed("Conclude the run");
  /**
   * On the commit the pre-flight settled on (#229), which is the same one the
   * checkout, the CI wait and the review's own `commitOID` are pinned to, and
   * which the review job hands the posting job as `sha` (#257). `review:publish`
   * posts the verdict on `REVIEWED_SHA` (#418), and `review:conclude` the
   * error on the same input (#419). Reading the payload or the live head here
   * instead would post a verdict about a diff nobody read.
   */
  it("posts the verdict, and an error, on the commit that was reviewed", () => {
    expect(jobOf(REVIEW).outputs?.["sha"]).toBe("${{ steps.state.outputs.sha }}");
    expect(stepNamed("Publish the review")?.env?.["REVIEWED_SHA"]).toBe("${{ needs.review.outputs.sha }}");
    expect(concludeStep()?.env?.["REVIEWED_SHA"]).toBe("${{ needs.review.outputs.sha }}");
  });

  /**
   * One context, and one place it is written. A reader of these statuses
   * selects on it, so a drift between the halves is a verdict nothing
   * recognises. `review:publish` posts it from `VERDICT_CONTEXT` (#418), and
   * `review:conclude` the error from the same constant (#419), so no step in
   * YAML posts a status.
   */
  it("posts every status from a command, and spells no context in YAML", () => {
    expect(VERDICT_CONTEXT).toBe("agent-review");
    expect(writerStepsOf(REVIEW).filter((step) => (step.run ?? "").includes("/statuses/"))).toEqual([]);
    expect(writerStepsOf(REVIEW).map((step) => step.run ?? "").join("\n")).not.toContain(`context=${VERDICT_CONTEXT}`);
  });

  /**
   * What the advance job reads, `moved` and `review-url`, is what conclude
   * reports in `ended.json` (#408, #419), and glue copies it into the job's
   * outputs, its only ones: the package never writes `$GITHUB_OUTPUT`. On
   * every ending, a hand-off that failed included, since that one still has
   * a posted review the park comment links.
   */
  it("copies what conclude reports into the job's outputs, and nothing else", () => {
    const glue = stepNamed("Hand the ending to the advance job");

    expect(glue?.id).toBe("ended");
    expect(glue?.if).toBe("always()");
    expect(glue?.run ?? "").toContain('"${RUNNER_TEMP}/conclude/ended.json"');
    expect(glue?.run ?? "").toContain('"moved=\\(.moved)", "review-url=\\(.reviewUrl // "")"');
    expect(glue?.run ?? "").toContain('"$GITHUB_OUTPUT"');
    expect(glue?.env).toBeUndefined();
    expect(jobNamed(REVIEW, "post-review").outputs).toEqual({
      moved: "${{ steps.ended.outputs.moved }}",
      "review-url": "${{ steps.ended.outputs.review-url }}",
    });
    expect(concludeStep()?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}/conclude");
  });

  /**
   * The review goes up from the command, which builds the mutation in the
   * engine and takes only its variables (#399, #417): nothing in YAML
   * composes a query or sends a file as one.
   */
  it("posts the review through the command, and composes no mutation of its own", () => {
    const scripts = writerStepsOf(REVIEW).map((s) => s.run ?? "").join("\n");

    expect(stepNamed("Publish the review")?.run ?? "").toMatch(/-- agent-workflows review:publish$/);
    expect(scripts).not.toContain("gh api graphql --input");
    expect(scripts).not.toContain("addPullRequestReview");
    expect(scripts).not.toContain("resolveReviewThread");
  });

  /**
   * A failed run posts `error` rather than nothing (#220, #257): conclude
   * does, on every ending, after publish, so a publish that stopped before
   * its verdict still leaves one. Which ending it is, conclude works out from
   * what it is told (`tests/review/conclude.test.ts`).
   */
  it("concludes on every ending, after publish", () => {
    const names = writerStepsOf(REVIEW).map((s) => s.name ?? "");

    expect(concludeStep()?.if).toBe("always()");
    expect(concludeStep()?.run ?? "").toMatch(/-- agent-workflows review:conclude$/);
    expect(names.indexOf("Conclude the run")).toBe(names.indexOf("Publish the review") + 1);
  });

  /**
   * The CI half of the derivation, which the runner must not read out of the
   * prose the same step writes for the agent: one word, in a file of its own.
   * Both are `review:collect-checks`'s declared outputs (#421), written into
   * its own directory, and the runner reads them from there. What the word is
   * on each surface, the verdict's own context skipped, is
   * `tests/review/collect-checks.test.ts`'s.
   */
  it("hands the runner the checks' result as a word, not as prose", () => {
    const wait = waitStep();
    const agent = stepsOf(REVIEW).find((s) => (s.name ?? "") === "Run review agent");

    expect(COMMANDS["review:collect-checks"].outputs).toEqual(expect.arrayContaining(["ci_status.md", "ci_result.txt"]));
    expect(wait.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}/collect-checks");
    expect(agent?.env?.["CI_RESULT_FILE"]).toBe(`${wait.env?.["OUTPUT_DIR"]}/ci_result.txt`);
    // Distinct from the evidence file: one is what the agent reads, the other
    // is what the verdict is derived from, and collapsing them would put the
    // derivation back in the prose it was taken out of.
    expect(agent?.env?.["CI_STATUS_FILE"]).toBe(`${wait.env?.["OUTPUT_DIR"]}/ci_status.md`);
  });

  /**
   * Like the shell step before it, it never fails the review: missing CI
   * context degrades the review, it does not invalidate it, and a command that
   * wrote no word leaves the runner reading `unknown`. It runs where the gate
   * let the run go ahead, after the adopter's installs and before the red
   * check's report is fetched.
   */
  it("waits for the other checks where the run goes ahead, and never fails the job", () => {
    const wait = waitStep();
    const names = stepsOf(REVIEW).map((s) => s.name ?? "");

    expect(wait["continue-on-error"]).toBe(true);
    expect(wait.if).toBe("steps.state.outputs.proceed == 'true'");
    expect(wait.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(wait.env ?? {}).not.toHaveProperty("GH_TOKEN");
    expect(wait.env?.["SELF_RUN_ID"]).toBe("${{ github.run_id }}");
    expect(names.indexOf("Install Claude Code")).toBeLessThan(names.indexOf(wait.name ?? ""));
    expect(names.indexOf(wait.name ?? "")).toBeLessThan(names.indexOf("Fetch the red check's report"));
  });
});

/**
 * The automatic fix round (#102, and the fix-round budget of #201, PRD #200).
 * Where the verdict is the round-1 *Changes recommended* and the pull request
 * has automatic rounds left in its budget, the review workflow adds
 * `agent:fix` itself.
 *
 * This is the review → fix leg `docs/parity.md` §10 forbade outright, so every
 * bound on it is asserted here rather than left to read correctly. None has a
 * runtime symptom when it breaks and each fails differently: a job that fires
 * on the wrong verdict spends a fix round on findings a maintainer was supposed
 * to read; one that fires past the budget is the cycle the invariant exists to prevent;
 * one that never fires is a feature switched on and silently off, under a
 * verdict telling a maintainer a fix round started.
 */
describe("agent-review starts fix rounds itself, within the fix-round budget", () => {
  const AUTO_FIX_VERDICT = "changes recommended";
  /** The posting job (#257), whose `review:conclude` starts the round (#419). */
  const job = (): Job => jobNamed(REVIEW, "post-review");
  const startStep = (): Step | undefined => (job().steps ?? []).find((s) => s.name === "Conclude the run");
  /** `review:gate`, which settles the budget's value (#420). */
  const budgetStep = (): Step | undefined => stepsOf(REVIEW).find((s) => s.id === "gate");
  /** `review:budget`, which counts the rounds spent against it (#331). */
  const countStep = (): Step | undefined =>
    stepsOf(REVIEW).find((s) => /-- agent-workflows review:budget$/.test(s.run ?? ""));
  const handStep = (): Step | undefined => stepsOf(REVIEW).find((s) => s.id === "budget");
  const runnerStep = (): Step | undefined =>
    stepsOf(REVIEW).find((s) => (s.name ?? "") === "Run review agent");

  /**
   * **It selects on 🟡 plus the budget, not on a verdict key** (#297). The
   * *fix round started* key is retired, and 🟡 is one row with one line, so
   * what tells the round apart is `fix-round`: the runner's `startsFixRound`,
   * set only where the budget step said a round would start and the early
   * stop did not fire, handed over from the file the runner wrote.
   */
  it("selects on changes recommended plus the round the review asked for", () => {
    const handOff = stepsOf(REVIEW).find((s) => s.id === "verdict");

    expect(VERDICTS[AUTO_FIX_VERDICT].verdict).toBe(AUTO_FIX_VERDICT);
    expect(Object.keys(VERDICTS)).not.toContain("changes recommended, fix round started");
    // Told the key and the claim, as the review job handed them over, and
    // selecting on both is `review:conclude`'s (`tests/review/conclude.test.ts`).
    expect(startStep()?.env?.["VERDICT"]).toBe("${{ needs.review.outputs.verdict }}");
    expect(startStep()?.env?.["FIX_ROUND"]).toBe("${{ needs.review.outputs.fix-round }}");
    expect(jobNamed(REVIEW, "review").outputs?.["fix-round"]).toBe("${{ steps.verdict.outputs.fix-round }}");
    expect(handOff?.run ?? "").toContain('"fix-round=\\(.fixRound)"');
    expect(fs.readFileSync(path.join("review", "review.ts"), "utf8")).toContain("fixRound: verdict.startsFixRound === true,");
    // No step anywhere selects on the retired key.
    for (const file of fs.readdirSync(WORKFLOW_DIR)) {
      expect(fs.readFileSync(path.join(WORKFLOW_DIR, file), "utf8"), file).not.toContain("fix round started'");
    }
  });

  /**
   * **The budget, and its default** (#201, PRD #200 decision 2). The
   * repository variable `AGENT_MAX_FIX_ROUNDS`, 3 where unset, read by the
   * reusable half: `vars.*` resolves against the caller's repository, so no
   * caller carries it. Settled before the agent runs, so a value that is not a
   * non-negative integer fails the run before an agent pass is spent, into the
   * refusal file the failure comment posts as "didn't run" (#253), naming the
   * variable and the value.
   */
  it("reads the budget from AGENT_MAX_FIX_ROUNDS, in the gate, before the runner", () => {
    const step = budgetStep();
    const names = stepsOf(REVIEW).map((s) => s.name ?? "");

    expect(step?.env?.["MAX_FIX_ROUNDS"]).toBe("${{ vars.AGENT_MAX_FIX_ROUNDS }}");
    // Before the runner, which reads the answer.
    expect(names.indexOf(step?.name ?? "")).toBeLessThan(names.indexOf("Run review agent"));

    // And no caller passes it: the reusable reads the caller's variables itself.
    for (const caller of callersOfWorkflow(REVIEW)) {
      expect(caller.job.with ?? {}, callerName(caller)).not.toHaveProperty("max-fix-rounds");
      expect(fs.readFileSync(caller.file, "utf8")).not.toContain("max-fix-rounds");
    }
  });

  /**
   * **The comparison** is `review:budget`'s, counted from the loop's
   * `agent-fix-round` statuses (#297) and executed in
   * `tests/review/budget.test.ts`. What is held here is what it is handed and
   * what it hands on: the budget the gate settled, and which token the loop
   * writes with, from a job that never runs the agent (#316, #320), since
   * naming a secret here, even to compare it, puts it on the agent's runner;
   * and the answer, not the facts, to the runner, so the line it writes and
   * the job that makes it true come from one decision.
   */
  it("hands the count the gate's budget and the loop token's source, and the runner the count's answer", () => {
    expect(countStep()?.env?.["FIX_ROUND_BUDGET"]).toBe("${{ steps.state.outputs.budget }}");
    expect(countStep()?.env?.["ROUND"]).toBe("${{ steps.state.outputs.round }}");
    expect(countStep()?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ needs.time-limit.outputs.token-source }}");
    expect(countStep()?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}");
    expect(countStep()?.if).toBe("steps.state.outputs.proceed == 'true'");
    expect(budgetStep()?.env?.["LOOP_TOKEN_SOURCE"]).toBeUndefined();
    expect(jobNamed(REVIEW, "time-limit").outputs?.["token-source"]).toBe("${{ steps.token.outputs.source }}");
    expect(JSON.stringify(jobNamed(REVIEW, "review"))).not.toMatch(/secrets\.(AGENT_PAT|AGENT_APP_)/);

    // `budget.json`, the count's one decision, copied into step outputs.
    expect(COMMANDS["review:budget"].outputs).toContain("budget.json");
    expect(handStep()?.run ?? "").toContain('"${RUNNER_TEMP}/budget.json"');
    expect(runnerStep()?.env?.["AUTO_FIX"]).toBe("${{ steps.budget.outputs.start }}");
    expect(runnerStep()?.env?.["FIX_ROUNDS_SPENT"]).toBe("${{ steps.budget.outputs.spent }}");
    expect(runnerStep()?.env?.["FIX_ROUND_BUDGET"]).toBe("${{ steps.budget.outputs.budget }}");
  });

  /**
   * **On a PRD PR the budget is the round's** (#331): which slice is current
   * is read off the checkout's history against the base, so the count runs
   * after the checkout and the base fetch, by the same reading the review's
   * header scope comes from. And before the adopter's toolchain, the CI wait
   * and the agent, so nothing of the pull request's own code has run when it
   * decides what the runner may ask for, in a job holding no write.
   */
  it("counts after the checkout and the base fetch, and before the adopter's toolchain and the runner", () => {
    const names = stepsOf(REVIEW).map((s) => s.name ?? "");
    const at = names.indexOf(countStep()?.name ?? "");

    expect(at).toBeGreaterThan(names.indexOf("Hand the gate's decisions to the job"));
    expect(at).toBeGreaterThan(names.indexOf("Checkout PR head"));
    expect(at).toBeGreaterThan(names.indexOf("Make the PR base available for diffing"));
    expect(names.indexOf(handStep()?.name ?? "")).toBe(at + 1);
    expect(at).toBeLessThan(names.indexOf("Setup Node.js"));
    expect(at).toBeLessThan(names.indexOf("Install dependencies"));
    expect(at).toBeLessThan(names.indexOf("Wait for other checks, collect results"));
    expect(at).toBeLessThan(names.indexOf("Run review agent"));
    // The job holds no write, so neither does the count.
    for (const [scope, grant] of Object.entries(jobNamed(REVIEW, "review").permissions ?? {})) {
      expect(grant, scope).toBe("read");
    }
    expect(fs.readFileSync(path.join("review", "budget.ts"), "utf8")).toContain("readPrdBranch(");
  });

  /**
   * **The deprecated alias is gone** (#366). `auto-fix` was kept past its one
   * release for six; the budget is the variable alone, and a caller still
   * passing the input is `doctor`'s to name, since GitHub refuses it before
   * any job starts.
   */
  it("declares no auto-fix input, and hands the gate no DEPRECATED_AUTO_FIX", () => {
    expect(workflowOf(REVIEW).on?.workflow_call?.inputs?.["auto-fix"]).toBeUndefined();
    expect(budgetStep()?.env?.["DEPRECATED_AUTO_FIX"]).toBeUndefined();
    expect(budgetStep()?.env?.["MAX_FIX_ROUNDS"]).toBe("${{ vars.AGENT_MAX_FIX_ROUNDS }}");
  });

  /**
   * **Never after a fix round that made no progress** (#202). The key above is
   * unreachable from a derivation whose fix round closed none of the findings
   * it was given (`deriveVerdict`, asserted in `tests/review-output.test.ts`),
   * whatever budget is left.
   *
   * **And no round rule** (PRD #200 decision 6). The guard selected on
   * `round == '1'` and the review handed the round across; both are gone, so a
   * later round with open findings and budget left starts another.
   */
  it("cannot fire after a fix round that closed nothing, and reads no round", () => {
    const findings = { findings: [], followUps: [], verified: [] };
    const inputs = { ci: "green", stillOpen: 1, movedToFollowUps: 0, autoFix: true } as const;
    expect(
      deriveVerdict(findings, { ...inputs, fixRoundProgress: { given: 3, closed: 0 } }).startsFixRound,
      "a fix round that made no progress must not be able to ask for the round this job starts",
    ).toBeUndefined();
    expect(deriveVerdict(findings, { ...inputs, fixRoundProgress: { given: 3, closed: 2 } })).toMatchObject({
      verdict: AUTO_FIX_VERDICT,
      startsFixRound: true,
    });

    // The one `round` the review hands across is which round of a PRD PR it
    // was, a slice round or the final review (PRD #222), and it is no count.
    expect(jobOf(REVIEW).outputs?.["round"]).toBe("${{ steps.state.outputs.round }}");
    expect(stepsOf(REVIEW).find((s) => s.name === "Hand the verdict to what reads it")?.run ?? "").not.toMatch(/"round=|spent|budget/);
    expect(jobOf(REVIEW).outputs?.["verdict"]).toBe("${{ steps.verdict.outputs.verdict }}");
  });

  /**
   * **Nothing writes or reads `agent:auto-fixed`** (#201). The count is the
   * pull request's own verdicts, so the marker label is retired from the
   * workflows, both caller sets, `init` and `doctor` alike.
   */
  it("neither writes nor reads the retired marker label", () => {
    const files = [
      ...workflowFiles,
      ...fs.readdirSync(CALLER_DIR).map((f) => path.join(CALLER_DIR, f)),
      ...fs.readdirSync("setup").filter((f) => f.endsWith(".ts")).map((f) => path.join("setup", f)),
      "review/review.ts",
      // Where the one list of the loop's labels moved (#823), and the dispatcher that converges them.
      "shared/loop-labels.ts",
      "service/dispatcher.ts",
    ];
    // `init` deletes it by name (#236), from the one list of retired labels,
    // which is the only place it may still be written.
    for (const file of files) {
      expect(
        fs.readFileSync(file, "utf8").replace(/^export const RETIRED_LABELS\b.*$/m, ""),
        file,
      ).not.toContain("agent:auto-fixed");
    }
    expect(runnerStep()?.env?.["AUTO_FIXED"]).toBeUndefined();
  });

  /**
   * The two standing guards, restated rather than inherited through `needs:`:
   * the posting job is `always()`, so that a failed review still has its
   * comment written, and a status function drops the implicit "every need
   * succeeded" that would otherwise have carried both guards over.
   */
  it.each([
    ["the trigger label", "github.event.label.name == 'agent:review'"],
    ["the fork", "github.event.pull_request.head.repo.full_name == github.repository"],
  ])("restates %s guard rather than inheriting it", (_case: string, guard: string) => {
    expect(job().if ?? "").toContain(guard);
    expect(job().if ?? "").toContain("always()");
    expect(job().needs).toEqual(["time-limit", "review"]);
  });

  /**
   * **No checkout and no agent** (decision 2). This job spends the loop's
   * token, and it must not be the one that reads untrusted pull-request
   * content and runs a model over it. The actions it uses resolve that token,
   * set up the Node the package runs on, fetch what the review wrote and keep
   * the write logs, and check nothing out. What it installs is this release's
   * package, by its two command steps (#417, #419).
   */
  it("checks nothing out, runs no model, and installs only the package its commands run from", () => {
    const steps = job().steps ?? [];

    expect(steps.map((s) => s.uses).filter((uses) => uses !== undefined)).toEqual([
      `jeffwlawson/agent-workflows/.github/actions/loop-token@${PIN}`,
      "actions/setup-node@v7",
      "actions/download-artifact@v8",
      "actions/upload-artifact@v7",
    ]);
    expect(steps.filter((s) => (s.run ?? "").includes("npm ")).map((s) => s.name)).toEqual(["Publish the review", "Conclude the run"]);
    for (const step of steps) expect(step.run ?? "").not.toContain("claude");
  });

  /**
   * …and holds the writes the review's three posting jobs held, and the status
   * write the review job held, and nothing more (#257). Not `issues: write`:
   * that covers labels on an *issue*, and the one thing this must never be
   * able to do is file work (docs/parity.md §10).
   */
  it("holds the writes the posting spends, and no others", () => {
    expect(job().permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
      statuses: "write",
      // The install both commands run from: GitHub Packages has no
      // anonymous install, and the caller already grants it.
      packages: "read",
    });
  });

  /**
   * MUST use the loop's App or `AGENT_PAT`: a label added with `GITHUB_TOKEN`
   * fires no `labeled` event. The command is handed the resolved token beside
   * the workflow's, and picks the loop's for the label (its tests hold that).
   */
  it("hands the command the loop's token", () => {
    expect(startStep()?.env?.["LOOP_TOKEN"]).toBe("${{ steps.token.outputs.token }}");
    expect(startStep()?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ steps.token.outputs.source }}");
  });

  /**
   * **And this job is the only place review adds a trigger label at all.** The
   * invariant `docs/parity.md` §10 amended is about that arrow and no other, so
   * a second one added anywhere in this file — in the review job, or here — is
   * the cycle it bounds, arriving by a route nothing else would catch.
   *
   * The trigger labels are derived from the workflows' own guards rather than
   * listed, so a seventh workflow's label is covered on arrival — minus the
   * merge-gated half, whose label review has always added. `agent:follow-ups`
   * fires that workflow's `labeled` entry point and it refuses an open pull
   * request outright (#50), so it starts no run on the pull request being
   * reviewed. It is a marker this workflow writes for a later one to read, and
   * the arrow this test is about is the one that comes back here.
   */
  it("is the only place in the workflow that adds a label something fires on", () => {
    const triggers = new Set(
      runnerWorkflows
        .filter((file) => !MERGE_GATED.includes(file))
        .flatMap((file) =>
          [...(guardJobOf(file).if ?? "").matchAll(/github\.event\.label\.name == '(agent:[a-z-]+)'/g)].map(
            ([, label]) => label ?? "",
          ),
        ),
    );

    expect(triggers.size).toBeGreaterThan(0);
    // Every label review adds is a command's now (#417, #419), each named by
    // its constant in `shared/record.ts`, so it is read off the calls.
    const recordLabels = new Map(
      [...fs.readFileSync(path.join("shared", "record.ts"), "utf8").matchAll(/^export const ([A-Z_]+_LABEL) = "([^"]+)";$/gm)].map(
        ([, name, label]) => [name ?? "", label ?? ""] as const,
      ),
    );
    const addedBy = (file: string): string[] =>
      [...fs.readFileSync(path.join("review", file), "utf8").matchAll(/\.addLabel\(pr, ([A-Z_]+)\)/g)].map(
        ([, name]) => recordLabels.get(name ?? "") ?? `unknown ${name}`,
      );
    const added = [...new Set(fs.readdirSync("review").filter((f) => f.endsWith(".ts")).flatMap(addedBy))].filter((label) =>
      triggers.has(label),
    );

    // The second is the review asking for itself again (#236), which is no
    // arrow of the loop's: only where the head moved on from the commit it
    // reviewed while it worked, which nothing in the loop does, since every
    // run that pushes shares the review job's concurrency group. A human
    // pushed. The PRD chain's advance is not a label on the pull request
    // under review at all: it goes on the PRD PR's **parent issue**, from
    // `review:advance`, which the `advance` job runs (#423).
    // The third is the approval's hand-off to the merge gate (#589), which
    // starts no run on this workflow's group and never arms.
    expect([...added].sort()).toEqual(["agent:fix", "agent:merge", "agent:review"]);
    expect(addedBy("conclude.ts").filter((label) => triggers.has(label)).sort()).toEqual(["agent:fix", "agent:merge", "agent:review"]);
    // …and never in YAML: the review job writes nothing at all (#257), and
    // the posting job's writes are its commands'.
    expect(fs.readFileSync(REVIEW, "utf8")).not.toContain("--add-label");
    expect(jobOf(REVIEW).concurrency?.group).toBe("agent-pr-${{ github.event.pull_request.number }}");
    expect(fs.readFileSync(path.join("review", "advance.ts"), "utf8")).toContain("loop.addLabel(parent, IMPLEMENT_LABEL)");
  });

  /**
   * The wire the two halves meet on: the runner derives the key and writes it
   * into `verdict.json`; one step lifts it into a job output; the job and the
   * draft step read it back. A job cannot read another job's `RUNNER_TEMP`,
   * and nothing in YAML may re-derive the key: that would be a second copy of
   * #96's table where nothing can test it.
   */
  it("carries the key out of the file the runner wrote, deriving nothing", () => {
    const hand = stepsOf(REVIEW).find((s) => s.id === "verdict");

    expect(hand?.if).toBe("steps.state.outputs.proceed == 'true' && success()");
    expect(hand?.run ?? "").toContain("${RUNNER_TEMP}/verdict.json");
    expect(hand?.run ?? "").toContain("verdict=");
    expect(hand?.run ?? "").toContain("fix-round=");
    expect(hand?.run ?? "").not.toMatch(/(^|[^-])round=/);
    // A run that wrote no file hands over nothing, and this job does not run.
    expect(hand?.run ?? "").toContain('[ -f "$file" ]');
  });

  /**
   * **The record a round is counted by** (#297): the `agent-fix-round` status
   * publish posts beside the verdict, which conclude looks for before it adds
   * `agent:fix` (both commands' tests hold that). A status description is
   * capped at 140 characters, and one longer is refused.
   */
  it("keeps the fix-round record a status GitHub accepts", () => {
    expect(FIX_ROUND_STATUS.description.length).toBeLessThanOrEqual(140);
  });

  /**
   * In no concurrency group: the `agent-pr-*` waiter slot has depth 1 and holds
   * the newest arrival, so joining would let this job evict a fix a human
   * queued while the review ran, or be evicted itself and post nothing.
   */
  it("joins no concurrency group", () => {
    expect(job().concurrency).toBeUndefined();
  });

  /**
   * And both caller sets move with it: neither offers the deprecated input,
   * and both name the variable instead. This repository's caller kept
   * `auto-fix: true` while its pin predated the budget, and it then capped
   * every pull request here at one round of three (#296); the alias wins
   * wherever it is passed, so no caller set carries it.
   */
  it("names the variable in both caller sets, and passes the deprecated input in neither", () => {
    for (const caller of callersOfWorkflow(REVIEW)) {
      const text = fs.readFileSync(caller.file, "utf8");
      expect(caller.job.with?.["auto-fix"], callerName(caller)).toBeUndefined();
      expect(text, caller.file).not.toMatch(/auto-fix:/);
      expect(text, caller.file).toContain("AGENT_MAX_FIX_ROUNDS");
    }
  });
});

/**
 * The fix round closes itself out (#96): a push asks for the review of what it
 * pushed, a note asks for the review that rules on it (#213), and a run that
 * did neither marks the pull request ready (#159). Since #468 that is
 * `fix:publish`'s, last of its writes, and held in `tests/fix/publish.test.ts`
 * by the writes it attempts. What is held here is the wiring the YAML still
 * owns: the failure comment's remedy is `fix:conclude`'s (#469), which reads
 * whether the run pushed or posted a note from `fix:publish`'s own directory,
 * never from a step output or a file the agent wrote.
 */
describe("agent-fix asks for the re-review its own push needs", () => {
  const FIX = path.join(WORKFLOW_DIR, "fix.yml");
  const stepNamed = (name: string): Step | undefined => stepsOf(FIX).find((s) => s.name === name);

  it("leaves the re-review and the ready mark to fix:publish, and no gh call in the YAML makes either", () => {
    const text = fs.readFileSync(FIX, "utf8");

    expect(text).not.toContain('--add-label "agent:review"');
    expect(text).not.toContain("gh pr ready");
    expect(stepNamed("Request re-review")).toBeUndefined();
    expect(stepNamed("Mark PR ready for review")).toBeUndefined();
  });

  /**
   * The glue that copied `published.json` into step outputs is gone (#469):
   * `fix:conclude` reads the file itself, through a directory input naming
   * `fix:publish`, and nothing in the job reads publish's results any other
   * way.
   */
  it("hands fix:publish's results to fix:conclude through its directory, and through no step output", () => {
    const steps = jobNamed(FIX, "publish").steps ?? [];
    const conclude = steps.find((s) => (s.run ?? "").trim().endsWith(" agent-workflows fix:conclude"));

    expect(steps.find((s) => s.id === "published")).toBeUndefined();
    expect(JSON.stringify(steps)).not.toContain("steps.published.");
    expect(JSON.stringify(steps)).not.toContain("published.json");
    expect(COMMANDS["fix:conclude"].inputs.PUBLISH_DIR.producer).toBe("fix:publish");
    expect(COMMANDS["fix:conclude"].inputs.PUBLISH_DIR.files).toHaveProperty("published.json");
    expect(conclude?.env?.["PUBLISH_DIR"]).toBe(steps.find((s) => s.id === "publish")?.env?.["OUTPUT_DIR"]);
  });
});

/**
 * A refresh moves the branch, and a verdict is per commit — so without this
 * every merge into a base branch wipes the verdict off every open pull request
 * that refreshes against it (#99), and the trial of whether the verdicts can be
 * trusted is read off pull requests carrying none.
 *
 * Two paths, opposite answers, settled by #96's decision 6. A clean merge
 * reviewed nothing and changed nothing the review read, so the verdict standing
 * on the old head is still true of the new one and is copied verbatim. A
 * conflict resolution is the loop writing code no review has seen, so nothing is
 * copied and a review is asked for instead, one that follows no fix round
 * unless the latest verdict started one (`review/review-round.ts`, #202).
 *
 * Neither has a runtime symptom when it breaks. A copy that never fires leaves a
 * refreshed pull request looking unreviewed, which is merely the cost of the
 * feature being off; a copy that fired on the conflicts path would put "ready to
 * merge" on code an agent wrote and nobody read.
 */
/**
 * A PRD PR's round ends in **one advance job**, in `review` (PRD #222), which
 * runs `review:advance` (#423). Each slice of a PRD is reviewed in a slice
 * round on the PRD PR, and the next slice is built only after an approval.
 * What advance does at each ending (the table, `agent:implement` on the
 * parent, the park comment) is held in `tests/review/advance.test.ts`; what
 * is held here is what the YAML still owns: when the job runs, its steps,
 * what each is handed, and its grant. `fix` carries no copy: on a PRD PR
 * every fix run ends by asking for a review, so every ending of a round is a
 * verdict, and every verdict lands here.
 *
 * Nothing here has a runtime symptom when it breaks. An advance that never
 * runs is a chain that stops after one slice looking finished, and one not
 * told how the round ended moves on or parks on the wrong ending.
 */
describe("a PRD PR's round ends in one advance job", () => {
  const FIX = path.join(WORKFLOW_DIR, "fix.yml");
  const job = (): Job => jobNamed(REVIEW, "advance");
  const flat = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
  const step = (name: string): Step | undefined => (job().steps ?? []).find((s) => s.name === name);
  const advanceStep = (): Step | undefined => step("Advance the PRD chain");

  it("is exactly one job, in review: fix has no advance, and review no advance-merged", () => {
    const holders = runnerWorkflows.flatMap((file) =>
      Object.keys(workflowOf(file).jobs)
        .filter((id) => id.startsWith("advance"))
        .map((id) => `${path.basename(file)} ${id}`),
    );

    expect(holders).toEqual(["review.yml advance"]);
    expect(workflowOf(FIX).jobs).not.toHaveProperty("advance");
    expect(workflowOf(REVIEW).jobs).not.toHaveProperty("advance-merged");
    // And it is the one step that runs the command.
    const runs = runnerWorkflows.flatMap((file) =>
      Object.values(workflowOf(file).jobs).flatMap((j) => (j.steps ?? []).filter((s) => / review:advance$/.test(s.run ?? ""))),
    );
    expect(runs).toEqual([advanceStep()]);
  });

  /**
   * On a PRD PR, recognised by its head, from this repository, on the review's
   * own label: the review job's guards, restated, because `always()` drops
   * them. `always()` because a failed review or a failed post is an ending
   * too, and the one a maintainer most needs told about.
   */
  it("fires on a same-repo PRD PR's agent:review, after the posting job, however it ended", () => {
    const condition = flat(job().if);

    expect(condition).toContain("always()");
    expect(condition).toContain("github.event.label.name == 'agent:review'");
    expect(condition).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(condition).toContain("startsWith(github.event.pull_request.head.ref, 'agent/prd-')");
    expect(job().needs).toEqual(["review", "post-review"]);
  });

  /**
   * Not on a refusal, which ended no round; and not where the head moved while
   * the review ran, since the review of the new head decides (#236).
   */
  it("stands down on a refusal and on a head that moved", () => {
    const condition = flat(job().if);

    expect(condition).toContain("needs.review.outputs.proceed == 'true'");
    expect(condition).toContain("needs.post-review.outputs.moved != 'true'");
    expect(jobNamed(REVIEW, "post-review").outputs?.["moved"]).toBe("${{ steps.ended.outputs.moved }}");
  });

  /**
   * Node, the token's mint, the download and the command (#423). The
   * download and the command on `!cancelled()`, so a failed mint skips
   * neither: it is one of the endings advance reports. A failed download
   * stops nothing, since a review that stopped early handed nothing over,
   * and advance says so.
   */
  it("sets up Node, mints, fetches and runs review:advance, and nothing else", () => {
    expect((job().steps ?? []).map((s) => s.name)).toEqual([
      "Authenticate to GitHub Packages",
      "Resolve the loop's token",
      "Fetch the park data",
      "Advance the PRD chain",
    ]);
    expect((job().steps ?? []).map((s) => s.uses)).toEqual([
      "actions/setup-node@v7",
      `jeffwlawson/agent-workflows/.github/actions/loop-token@${PIN}`,
      "actions/download-artifact@v8",
      undefined,
    ]);
    expect(step("Authenticate to GitHub Packages")?.if).toBeUndefined();
    expect(step("Resolve the loop's token")?.if).toBeUndefined();
    expect(step("Fetch the park data")?.if).toBe("!cancelled()");
    expect(step("Fetch the park data")?.["continue-on-error"]).toBe(true);
    expect(advanceStep()?.if).toBe("!cancelled()");
    expect(advanceStep()?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${PIN.replace(/^v/, "")} -- agent-workflows review:advance`,
    );
    for (const s of job().steps ?? []) {
      expect(s.uses ?? "").not.toMatch(/^actions\/checkout@/);
      expect(s.run ?? "").not.toContain("claude");
    }
  });

  /**
   * **Advance is told the facts** (#423): how the review job and the posting
   * job ended, the posting job's `moved` and `review-url`, the review job's
   * verdict, fix round and round, and the mint's outcome, so the package
   * works out the ending and the YAML decides nothing. Each input it declares
   * is set, and nothing it does not.
   */
  it("tells advance how each job ended, their outputs and the mint's outcome", () => {
    expect(advanceStep()?.env).toMatchObject({
      REVIEW_RESULT: "${{ needs.review.result }}",
      POSTING_RESULT: "${{ needs.post-review.result }}",
      MOVED: "${{ needs.post-review.outputs.moved }}",
      REVIEW_URL: "${{ needs.post-review.outputs.review-url }}",
      VERDICT: "${{ needs.review.outputs.verdict }}",
      FIX_ROUND: "${{ needs.review.outputs.fix-round }}",
      ROUND: "${{ needs.review.outputs.round }}",
      MINT_OUTCOME: "${{ steps.token.outcome }}",
      BRANCH: "${{ github.event.pull_request.head.ref }}",
      PR_NUMBER: "${{ github.event.pull_request.number }}",
    });
    expect(jobNamed(REVIEW, "post-review").outputs?.["review-url"]).toBe("${{ steps.ended.outputs.review-url }}");
    // Actions sets the three run-link variables itself, and Node's own
    // `NODE_AUTH_TOKEN` is the install's.
    const set = Object.keys(advanceStep()?.env ?? {}).filter((name) => name !== "NODE_AUTH_TOKEN");
    const declared = Object.keys(COMMANDS["review:advance"].inputs).filter((name) => !name.startsWith("GITHUB_"));
    expect(set.sort()).toEqual(declared.sort());
  });

  /**
   * The runner's park hand-over, uploaded however the review ended, since a
   * failed run is one of the endings it is for, held to the files advance
   * declares (ADR 0006), and downloaded where advance reads it.
   */
  it("hands advance exactly the files it declares, uploaded however the review ended", () => {
    const upload = stepsOf(REVIEW).find((s) => s.name === "Hand the park data to the advance job");
    const declared = COMMANDS["review:advance"].inputs.PARK_DIR;

    expect(upload?.uses).toBe("actions/upload-artifact@v7");
    expect(flat(upload?.if)).toBe("always() && steps.state.outputs.round != ''");
    expect(upload?.with?.["name"]).toBe("agent-review-park");
    expect(upload?.with?.["if-no-files-found"]).toBe("ignore");
    expect(declared.producer).toBe("review");
    expectHandsOver(upload, declared);
    expect(step("Fetch the park data")?.with?.["name"]).toBe("agent-review-park");
    expect(step("Fetch the park data")?.with?.["path"]).toBe(advanceStep()?.env?.["PARK_DIR"]);
  });

  /**
   * **A token only where it writes.** The command step alone is handed one,
   * and the loop's; the setup and the download hold none, and the job sets
   * none for every step.
   */
  it("hands a token only to the command step", () => {
    const tokens = (s: Step): string[] => Object.keys(s.env ?? {}).filter((name) => /TOKEN/.test(name));

    expect(job().env ?? {}).not.toHaveProperty("GH_TOKEN");
    for (const name of ["Authenticate to GitHub Packages", "Fetch the park data"]) {
      expect(tokens(step(name) ?? {}), name).toEqual([]);
    }
    expect(tokens(advanceStep() ?? {}).sort()).toEqual(["GH_TOKEN", "LOOP_TOKEN", "LOOP_TOKEN_SOURCE", "NODE_AUTH_TOKEN"]);
    expect(advanceStep()?.env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  /**
   * **One more grant, and none from a caller.** `pull-requests: write` for the
   * table and the comment on the PRD PR; `packages: read` for the install,
   * which GitHub Packages gives no one anonymously (#422), and which every
   * caller already grants the review. The parent is written with the loop's
   * App or the PAT, or not at all, so `issues: write` stays out of this job
   * and out of every caller's grant. The callers grant `issues: read`, for the
   * review job's reads (#348), and that is all they grant of it.
   */
  it("holds only what it needs, and asks no caller for more", () => {
    expect(job().permissions).toEqual({ "pull-requests": "write", packages: "read" });
    expect(job().concurrency).toBeUndefined();
    for (const caller of callersOfWorkflow(REVIEW)) {
      expect(caller.job.permissions?.["pull-requests"], callerName(caller)).toBe("write");
      expect(caller.job.permissions?.["issues"], callerName(caller)).toBe("read");
      expect(caller.job.permissions?.["packages"], callerName(caller)).toBe("read");
    }
  });

  it("leaves no slice PR reference in review or fix", () => {
    for (const file of [REVIEW, FIX]) {
      expect(fs.readFileSync(file, "utf8"), file).not.toContain("agent/slice-");
    }
  });
});

/**
 * **A PRD PR stays a draft through every slice round** (PRD #222), and every
 * ending of a round on it is a review verdict. "Ready" on a PRD PR means the
 * whole PRD is ready, so only the final review's approval marks it, from
 * `review`; a one-slice PRD is the finishing run's. And `fix` asks for a review
 * on a PRD PR whatever it pushed, so a round that declined every finding still
 * ends in a verdict the advance job reads.
 */
describe("a PRD PR's draft state and fix rounds", () => {
  const FIX = path.join(WORKFLOW_DIR, "fix.yml");
  const flat = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
  const posting = (name: string): Step | undefined =>
    (jobNamed(REVIEW, "post-review").steps ?? []).find((s) => s.name === name);
  const fixStep = (name: string): Step | undefined => stepsOf(FIX).find((s) => s.name === name);

  /**
   * Review's ready mark is `review:conclude`'s (#419), which marks a PRD PR
   * only on the final review's approval and leaves one a draft where a round
   * it announced did not start: its tests hold both. What the YAML owns is
   * telling it the head and the round, and marking nothing itself.
   */
  it("review's command is told the head and the round, and YAML marks nothing ready", () => {
    const conclude = posting("Conclude the run");

    expect(conclude?.env?.["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
    expect(conclude?.env?.["ROUND"]).toBe("${{ needs.review.outputs.round }}");
    expect(conclude?.env?.["VERDICT"]).toBe("${{ needs.review.outputs.verdict }}");
    for (const job of Object.values(workflowOf(REVIEW).jobs)) {
      for (const step of job.steps ?? []) expect(step.run ?? "", step.name).not.toContain("gh pr ready");
    }
  });

  /**
   * Fix's are `fix:publish`'s (#468): on a PRD PR every run that got as far
   * as the push asks for a review, whatever it pushed, and none is marked
   * ready, which `tests/fix/publish.test.ts` holds. What the YAML owns is
   * telling it the head branch, from the event, and marking nothing itself.
   */
  it("fix's command is told the head branch, and fix's YAML marks nothing ready and asks for no review", () => {
    const text = fs.readFileSync(FIX, "utf8");

    expect(jobNamed(FIX, "publish").env?.["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
    expect(fixStep("Publish the fix")?.run ?? "").toMatch(/ agent-workflows fix:publish$/);
    expect(text).not.toContain("gh pr ready");
    expect(text).not.toContain('--add-label "agent:review"');
  });
});

/**
 * **The reviewer closes a thread and the fixer never does** (#109, decision 1;
 * #111). Two halves in two workflows, asserted together because either one
 * alone is a loop that loses findings: a fixer that still resolved would close
 * its own work unchecked, and a reviewer that resolved nothing would leave
 * every finding open for ever, counting against every later verdict.
 *
 * Neither half has a runtime symptom. A resolved thread is dropped from the
 * feedback the next review is handed, so a fixer closing its own threads
 * produces a review that looks clean because it cannot see what it is meant to
 * check — the failure #105 patched with a body checklist and this moved the
 * cause of.
 */
describe("the reviewer closes a thread, and the fix run never does", () => {
  const FIX = path.join(WORKFLOW_DIR, "fix.yml");
  const RESOLVE_MUTATION = "resolveReviewThread";
  const REPLY_MUTATION = "addPullRequestReviewThreadReply";
  /** The posting job (#257), which resolves before it posts, in `review:publish` (#417). */
  const resolveJob = (): Job => jobNamed(REVIEW, "post-review");
  const resolveStep = (): Step | undefined => (resolveJob().steps ?? []).find((s) => s.name === "Publish the review");
  const handoff = (): Step | undefined => stepsOf(REVIEW).find((s) => s.name === "Hand the review to the posting job");

  /**
   * Over the file's whole text rather than its steps: the mutation is a string
   * inside a `run:` block, and what is being asserted is that no step anywhere
   * in the workflow performs it — including one added later for another reason.
   */
  it("has no step in agent-fix that resolves anything", () => {
    expect(fs.readFileSync(FIX, "utf8")).not.toContain(RESOLVE_MUTATION);
  });

  /**
   * And it still replies to every thread, which is the half that stays. "I
   * looked and declined" is worth saying out loud, and the reply is what the
   * next review reads before it rules. Since #468 the replies are
   * `fix:publish`'s, `reply` writes from the runner's `thread_outcomes.json`,
   * and its limits name no resolve (`tests/fix/publish.test.ts`); no step of
   * the YAML makes a reply at all.
   */
  it("still replies in every thread the fix run was shown, from fix:publish", () => {
    expect(fs.readFileSync(FIX, "utf8")).not.toContain(REPLY_MUTATION);
    expect(RUNNERS.fix.outputs).toContain("thread_outcomes.json");
    expect(COMMANDS["fix:publish"].inputs.FIX_DIR.files).toHaveProperty("thread_outcomes.json");
  });

  /**
   * **And the conversation gets the same report** (#104). The other surface has
   * no threads to reply into, so the outcomes are one comment on the pull
   * request, rendered by `fix:publish` from the runner's data, each comment's
   * author and link read from GitHub (#468).
   */
  it("records what it did with the conversation comments too", () => {
    expect(RUNNERS.fix.outputs).toContain("conversation_outcomes.json");
    expect(COMMANDS["fix:publish"].inputs.FIX_DIR.files).toHaveProperty("conversation_outcomes.json");
    expect(fs.readFileSync(FIX, "utf8")).not.toContain("conversation_outcomes.md");
  });

  /**
   * **Not in the review job** (#133). `resolveReviewThread` is refused there:
   * an installation token needs `contents: write` for it, and the review job
   * holds no write at all (#257). The step that tried it replied into every
   * thread and resolved none, for a release.
   */
  it("resolves nothing in the review job, which cannot", () => {
    for (const step of stepsOf(REVIEW)) expect(step.run ?? "").not.toContain(RESOLVE_MUTATION);
  });

  /**
   * The review job's half is a handoff: the list the runner wrote, in the
   * artifact the posting job fetches, on a review that finished (#257).
   */
  it("hands the runner's list over in the review artifact, only on a finished review", () => {
    expect(handoff()?.uses).toBe("actions/upload-artifact@v7");
    expect(handoff()?.with?.["path"] ?? "").toContain("${{ runner.temp }}/thread_resolutions.json");
    expect(handoff()?.if).toBe("steps.state.outputs.proceed == 'true' && success()");
    const fetch = (resolveJob().steps ?? []).find((s) => s.id === "fetch");
    expect(fetch?.uses).toBe("actions/download-artifact@v8");
    expect(fetch?.with?.["name"]).toBe(handoff()?.with?.["name"]);
    expect(fetch?.with?.["path"]).toBe("${{ runner.temp }}");
    expect(resolveStep()?.if).toBe("steps.fetch.outcome == 'success'");
    expect(resolveStep()?.env?.["REVIEW_DIR"]).toBe(fetch?.with?.["path"]);
  });

  /**
   * The posting job holds `contents: write`, so what it *cannot* do is the
   * point. It has no checkout and no runner, and the one thing it installs is
   * this release's package, pinned, so the scope reaches nothing but the
   * command's writes over data. A checkout or the pull request's own toolchain
   * added later would bring its code into a job holding the write.
   */
  it("resolves in a job with nothing to write with", () => {
    for (const step of resolveJob().steps ?? []) {
      expect(step.uses ?? "").not.toMatch(/checkout/);
      expect(step.with?.["node-version-file"]).toBeUndefined();
      // Any git write, not the words: the warning text names this repository,
      // and that is not a checkout.
      expect(step.run ?? "").not.toMatch(/\bnpx\b|\bgit (clone|fetch|checkout|push)\b/);
      if (/\bnpm\b/.test(step.run ?? "")) {
        expect(step.run).toMatch(
          new RegExp(
            `^npm exec --prefix "\\$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${PIN.slice(1).replace(/\./g, "\\.")} -- agent-workflows review:(publish|conclude)$`,
          ),
        );
      }
    }
  });

  /**
   * And it is the only job in the file holding the write. The review job,
   * which reads untrusted content and runs the agent, stays read-only
   * (docs/parity.md §10).
   */
  it("is the only job in review.yml that can write contents", () => {
    const writers = Object.entries(workflowOf(REVIEW).jobs)
      .filter(([, job]) => job.permissions?.["contents"] === "write")
      .map(([id]) => id);

    expect(writers).toEqual(["post-review"]);
  });

  /**
   * The list is a file, read by path: a reply quotes a maintainer's words, and
   * an expression spliced into the script would make those words a script.
   * What the command does with it (the reply before the resolve, a thread
   * that already carries its reply, the two reasons, a thread that will not
   * close) is `tests/review/publish.test.ts`'s.
   */
  it("reads the list from the directory the review's files were fetched into, never interpolated", () => {
    expect(resolveStep()?.env?.["REVIEW_DIR"]).toBe("${{ runner.temp }}");
    expect(resolveStep()?.run ?? "").not.toContain("${{");
    for (const step of resolveJob().steps ?? []) {
      expect(step.run ?? "", step.name).not.toContain(RESOLVE_MUTATION);
      expect(step.run ?? "", step.name).not.toContain(REPLY_MUTATION);
    }
  });
});

/**
 * **The review posts last, from one job** (#257). The review job runs the model
 * and posts nothing; one job that runs no model then answers and resolves the
 * earlier findings, posts the overview and the new findings, sets the verdict,
 * marks the pull request ready, takes `agent:review` off and hands off, in that
 * order, which is the label order settled for every workflow: label on, do the
 * work, post every result, take your own label off, add the next step's label.
 * Until then the overview's *Resolved since last review* went out before
 * anything was resolved, and claimed closures that never happened wherever the
 * resolve failed.
 */
describe("the review posts last, from one job", () => {
  const posting = (): Job => jobNamed(REVIEW, "post-review");

  /**
   * The PRD chain's advance job (PRD #222) follows it on a PRD PR, and posts
   * nothing on the pull request under review but the no-PAT note.
   */
  it("has one posting job, and no resolve or auto-fix job beside it", () => {
    const jobs = Object.keys(workflowOf(REVIEW).jobs);

    expect(jobs).toEqual(["time-limit", "red-check", "review", "post-review", "advance"]);
    for (const retired of ["resolve", "auto-fix", "advance-merged"]) expect(jobs).not.toContain(retired);
  });

  /**
   * The order, step by step: the seven #408 decided. The loop's token is
   * minted first, so both commands hold it (ADR 0005); Node, and the
   * hand-over; then `review:publish`, which resolves before it posts and
   * posts the verdict last (#417, #418); then `review:conclude`, which ends
   * the run however it ended, `agent:review` off last but for the hand-off
   * (#419); then the glue that copies its ending into the job's outputs, and
   * the write logs.
   */
  it("mints, sets up Node, fetches, publishes, concludes, hands the ending over and keeps the logs", () => {
    expect((posting().steps ?? []).map((s) => s.name)).toEqual([
      "Resolve the loop's token",
      "Authenticate to GitHub Packages",
      "Fetch what the review wrote",
      "Publish the review",
      "Conclude the run",
      "Hand the ending to the advance job",
      "Keep the write logs",
    ]);
  });

  /**
   * Each step's `if:`. The mint, only where a review finished; Node always,
   * since conclude runs on every ending; the download wherever the review
   * finished, a failed mint included (#408), and publish only on a fetched
   * hand-over and a mint that succeeded, the implicit `success()`; then
   * conclude, the glue and the logs always.
   */
  it("runs publish only on what it needs, and the rest of the ending always", () => {
    const step = (name: string): Step | undefined => (posting().steps ?? []).find((s) => s.name === name);
    const flat = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

    expect(step("Resolve the loop's token")?.if).toBe("needs.review.outputs.proceed == 'true' && needs.review.result == 'success'");
    expect(step("Authenticate to GitHub Packages")?.if).toBe("always()");
    expect(flat(step("Fetch what the review wrote")?.if)).toBe(
      "!cancelled() && needs.review.outputs.proceed == 'true' && needs.review.result == 'success'",
    );
    expect(step("Publish the review")?.if).toBe("steps.fetch.outcome == 'success'");
    for (const name of ["Conclude the run", "Hand the ending to the advance job", "Keep the write logs"]) {
      expect(step(name)?.if, name).toBe("always()");
    }
  });

  /**
   * **Conclude is told the facts** (#408): the outcome of each step before it,
   * the review job's result and outputs, and where publish wrote, so the
   * package works out the ending and the YAML decides nothing. Each input it
   * declares is set, and nothing it does not.
   */
  it("tells conclude the step outcomes and the review job's outputs", () => {
    const steps = posting().steps ?? [];
    const conclude = steps.find((s) => s.name === "Conclude the run");
    const publish = steps.find((s) => s.name === "Publish the review");

    expect(conclude?.env).toMatchObject({
      MINT_OUTCOME: "${{ steps.token.outcome }}",
      DOWNLOAD_OUTCOME: "${{ steps.fetch.outcome }}",
      PUBLISH_OUTCOME: "${{ steps.publish.outcome }}",
      PUBLISH_DIR: publish?.env?.["OUTPUT_DIR"],
      REVIEW_RESULT: "${{ needs.review.result }}",
      PROCEED: "${{ needs.review.outputs.proceed }}",
      REFUSAL: "${{ needs.review.outputs.refusal }}",
      BLOCKED: "${{ needs.review.outputs.blocked }}",
      FAILURE_REASON: "${{ needs.review.outputs.failure-reason }}",
      REFUSAL_REASON: "${{ needs.review.outputs.refusal-reason }}",
      TIMED_OUT: "${{ needs.review.outputs.timed-out }}",
      TIMEOUT_MINUTES: "${{ needs.time-limit.outputs.minutes }}",
      STOP: "${{ needs.review.outputs.stop }}",
      FIX_ROUND_BUDGET: "${{ needs.review.outputs.fix-round-budget }}",
      FIX_ROUNDS_SPENT: "${{ needs.review.outputs.fix-rounds-spent }}",
    });
    // What the stop comment is said with (#425): the runner's stop, out of
    // `verdict.json`, and the budget step's own count, never the runner's.
    expect(jobNamed(REVIEW, "review").outputs).toMatchObject({
      stop: "${{ steps.verdict.outputs.stop }}",
      "fix-round-budget": "${{ steps.budget.outputs.budget }}",
      "fix-rounds-spent": "${{ steps.budget.outputs.spent }}",
    });
    expect(stepsOf(REVIEW).find((s) => s.name === "Hand the verdict to what reads it")?.run ?? "").toContain('"stop=\\(.stop // "")"');
    expect(steps.map((s) => s.id)).toContain("token");
    expect(steps.map((s) => s.id)).toContain("fetch");
    expect(steps.map((s) => s.id)).toContain("publish");
    // Actions sets the three run-link variables itself, and Node's own
    // `NODE_AUTH_TOKEN` is the install's. `AGENT_LOOP_LOGINS` is left unset:
    // Actions posts as the default account, which the list always holds (#376).
    // `ORCHESTRATOR` is left unset too: its default, `actions`, is this one,
    // and only the service's worker sets `service` (#635).
    const set = Object.keys(conclude?.env ?? {}).filter((name) => name !== "NODE_AUTH_TOKEN");
    const declared = Object.keys(COMMANDS["review:conclude"].inputs).filter(
      (name) => !name.startsWith("GITHUB_") && name !== "GH_REPO" && name !== "PR_NUMBER" && name !== "AGENT_LOOP_LOGINS" && name !== "ORCHESTRATOR",
    );
    expect(set.sort()).toEqual(declared.sort());
    expect(posting().env).toMatchObject({ PR_NUMBER: "${{ github.event.pull_request.number }}", GH_REPO: "${{ github.repository }}" });
  });

  /**
   * Both write logs, as one artifact, each by the path its command declares
   * (ADR 0005): the command's `OUTPUT_DIR` and the log it lists among its
   * outputs. No wildcard, so a file nothing declared is never kept.
   */
  it("keeps both write logs by their declared paths", () => {
    const steps = posting().steps ?? [];
    const upload = steps.find((s) => s.name === "Keep the write logs");
    const logOf = (name: string, command: keyof typeof COMMANDS): string => {
      expect(COMMANDS[command].outputs as readonly string[]).toContain("write_log.jsonl");
      return `${steps.find((s) => s.name === name)?.env?.["OUTPUT_DIR"] ?? "?"}/write_log.jsonl`;
    };

    expect(upload?.uses).toBe("actions/upload-artifact@v7");
    expect(String(upload?.with?.["path"] ?? "").trim().split("\n")).toEqual([
      logOf("Publish the review", "review:publish"),
      logOf("Conclude the run", "review:conclude"),
    ]);
    expect(String(upload?.with?.["path"] ?? "")).not.toContain("*");
  });

  /**
   * **A token only where it writes** (#417, #419). No job-level `GH_TOKEN`,
   * so the Node setup, the download, the glue and the logs' upload hold none;
   * the two command steps are the ones handed tokens, and the only ones the
   * loop's reaches.
   */
  it("hands a token only to the command steps", () => {
    const steps = posting().steps ?? [];
    const tokens = (step: Step): string[] => Object.keys(step.env ?? {}).filter((name) => /TOKEN/.test(name));
    const loopToken = (step: Step): boolean => JSON.stringify(step.env ?? {}).includes("steps.token.outputs.token");

    expect(posting().env ?? {}).not.toHaveProperty("GH_TOKEN");
    for (const name of ["Authenticate to GitHub Packages", "Fetch what the review wrote", "Hand the ending to the advance job", "Keep the write logs"]) {
      const step = steps.find((s) => s.name === name);
      expect(step, name).toBeDefined();
      expect(tokens(step ?? {}), name).toEqual([]);
    }
    for (const name of ["Publish the review", "Conclude the run"]) {
      expect(tokens(steps.find((s) => s.name === name) ?? {}).sort(), name).toEqual([
        "GH_TOKEN",
        "LOOP_TOKEN",
        "LOOP_TOKEN_SOURCE",
        "NODE_AUTH_TOKEN",
      ]);
    }
    expect(steps.filter(loopToken).map((s) => s.name)).toEqual(["Publish the review", "Conclude the run"]);
  });

  /** And the review job writes nothing: no comment, label, status or review. */
  it("posts nothing from the job that runs the model", () => {
    for (const step of stepsOf(REVIEW)) {
      expect(step.run ?? "", step.name).not.toMatch(/gh pr (comment|edit|ready)|gh api graphql|--method POST|gh issue/);
    }
    expect(Object.values(jobOf(REVIEW).permissions ?? {})).not.toContain("write");
  });
});

/**
 * `update-branch:publish` (#484): the publish job's success arm, the push,
 * the verdict carried over to a clean merge, the comment and the review of a
 * resolution, as one command; and `update-branch:conclude` (#485), every
 * ending, as another. What each writes, in what order and with which token,
 * and what it refuses, is held in `tests/update-branch/publish.test.ts` and
 * `tests/update-branch/conclude.test.ts`, and the verdict's selection in
 * `tests/verdict-status.test.ts`; what is held here is what the YAML owns: the
 * job's steps, its one checkout, its grant, which step is handed which token,
 * and what each command is told.
 */
describe("update-branch's publish job publishes the refresh with update-branch:publish and ends it with update-branch:conclude", () => {
  const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
  const job = (): Job => jobNamed(UPDATE, "publish");
  const steps = (): readonly Step[] => job().steps ?? [];
  const command = (): Step | undefined => steps().find((s) => s.id === "publish");
  const stepNamed = (name: string): Step | undefined => steps().find((s) => s.name === name);
  const VERSION = PIN.slice(1);

  const conclude = (): Step | undefined => stepNamed("Conclude the run");

  /**
   * The mint, the checkout, Node, the download, the two commands and the
   * write logs: no step decides anything in inline shell (#485).
   */
  it("is the mint, the checkout, Node, the download, the two commands and the write logs, in that order", () => {
    expect(steps().map((s) => s.uses?.replace(/@.*$/, "") ?? s.name)).toEqual([
      "jeffwlawson/agent-workflows/.github/actions/loop-token",
      "actions/checkout",
      "actions/setup-node",
      "actions/download-artifact",
      "Publish the refresh",
      "Conclude the run",
      "actions/upload-artifact",
    ]);
    for (const name of [
      "Push branch",
      "Carry the verdict over to the merge commit",
      "Comment on the PR",
      "Request a review of the resolution",
      "Hand what publish did to the job",
      "Mark blocked on failure",
      "Always remove the trigger label",
    ]) {
      expect(stepNamed(name), name).toBeUndefined();
    }
  });

  it("runs update-branch:publish, from RUNNER_TEMP, at the pin, in the checkout", () => {
    expect(command()?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows update-branch:publish`,
    );
    expect(command()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(command()?.env?.["CHECKOUT"]).toBe("${{ github.workspace }}");
    expect(command()?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  /**
   * Only where the gate claimed the run and the merge has something to
   * publish: up to date or clean, a resolution the agent's job finished, or
   * an approved resolution (#928), where no agent ran.
   * On a mint that succeeded, so a failed mint publishes nothing and is
   * `update-branch:conclude`'s to say, and never on a run being cancelled.
   */
  it("runs where the gate claimed the run and there is something to publish", () => {
    expect(command()?.if).toBe(
      "always() && steps.token.outcome == 'success' && needs.gate.result == 'success' && needs.gate.outputs.refused == 'false' && (needs.gate.outputs.status != 'conflicts' || needs.update-branch.result == 'success' || needs.gate.outputs.approved != '') && !cancelled()",
    );
  });

  it("runs update-branch:conclude, from RUNNER_TEMP, at the pin, however the run ended", () => {
    expect(conclude()?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows update-branch:conclude`,
    );
    expect(conclude()?.if).toBe("always()");
    expect(conclude()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(conclude()?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  /**
   * Told the facts, not the conclusions: how the gate and the agent's job
   * ended, what the merge came to, whether the agent's job ran out of time,
   * and each step's outcome; and where each producer's files are.
   */
  it("tells update-branch:conclude exactly its declared inputs", () => {
    // The job's `BRANCH` and `BASE_REF` are publish's, which conclude reads neither of.
    const declared = COMMANDS["update-branch:conclude"].inputs;
    const shared = Object.fromEntries(Object.entries(job().env ?? {}).filter(([name]) => Object.hasOwn(declared, name)));
    const env = { ...shared, ...(conclude()?.env ?? {}) };
    const set = Object.keys(env).filter((input) => input !== "NODE_AUTH_TOKEN");
    const optional = Object.entries(COMMANDS["update-branch:conclude"].inputs)
      .filter(([, input]) => !input.required)
      .map(([input]) => input);

    expect(conclude()?.env).toMatchObject({
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
      OUTPUT_DIR: "${{ runner.temp }}/conclude",
      PUBLISH_DIR: "${{ runner.temp }}/publish",
      PREPARE_DIR: "${{ runner.temp }}/agent-update-branch/prepare",
      UPDATE_BRANCH_DIR: "${{ runner.temp }}/agent-update-branch",
      BUNDLE_DIR: "${{ runner.temp }}/agent-update-branch/bundle",
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      REFUSED: "${{ needs.gate.outputs.refused }}",
      GATE_RESULT: "${{ needs.gate.result }}",
      GATE_REASON: "${{ needs.gate.outputs.failure-reason }}",
      STATUS: "${{ needs.gate.outputs.status }}",
      AGENT_RESULT: "${{ needs.update-branch.result }}",
      TIMED_OUT: "${{ needs.update-branch.outputs.timed-out }}",
      TIMEOUT_MINUTES: "${{ vars.AGENT_TIMEOUT_MINUTES || '30' }}",
      MINT_OUTCOME: "${{ steps.token.outcome }}",
      DOWNLOAD_OUTCOME: "${{ steps.fetch.outcome }}",
      PUBLISH_OUTCOME: "${{ steps.publish.outcome }}",
    });
    expect([...new Set([...set, ...optional])].sort()).toEqual(Object.keys(COMMANDS["update-branch:conclude"].inputs).sort());
    for (const input of set) expect(COMMANDS["update-branch:conclude"].inputs, input).toHaveProperty(input);
  });

  /**
   * One checkout, of the head the run started from, with no credential left
   * in it, wherever the gate claimed the run (#473's last bug): a step after
   * it that runs on every ending never works in an empty workspace.
   */
  it("checks out once, without credentials, wherever the gate claimed the run", () => {
    const checkouts = steps().filter((s) => (s.uses ?? "").startsWith("actions/checkout@"));

    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.if).toBe("always() && needs.gate.outputs.refused == 'false'");
    expect(checkouts[0]?.with).toMatchObject({
      ref: "${{ github.event.pull_request.head.sha }}",
      "fetch-depth": 0,
      "persist-credentials": false,
    });
  });

  it("sets up Node and the package's registry before the command, and may read the package", () => {
    const node = steps().findIndex((s) => (s.uses ?? "").startsWith("actions/setup-node@"));

    expect(job().permissions).toEqual({ contents: "write", "pull-requests": "write", statuses: "write", packages: "read" });
    expect(steps()[node]?.if).toBe("always()");
    expect(steps()[node]?.with).toMatchObject({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(node).toBeLessThan(steps().findIndex((s) => s.id === "publish"));
  });

  /**
   * No job-level `GH_TOKEN`. The two commands are given both tokens: nothing
   * else holds one.
   */
  it("sets no job-level token, and hands the tokens to the two commands alone", () => {
    expect(job().env ?? {}).not.toHaveProperty("GH_TOKEN");
    expect(command()?.env).toMatchObject({
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
    });
    for (const step of steps()) {
      if (step.name === command()?.name || step.name === conclude()?.name) continue;
      expect(Object.keys(step.env ?? {}).filter((name) => /TOKEN/.test(name)), step.name).toEqual([]);
    }
  });

  /**
   * Its inputs, each set by the step or its job: the head everything is
   * checked against and leased on from the label's event, and the status and
   * the base commit from the gate's outputs, never a file the agent's job
   * wrote (ADR 0006). `AGENT_LOOP_LOGINS` is unset on Actions, so the
   * verdict's creator is the workflow's account alone.
   */
  it("sets exactly its declared inputs, the head from the event and the merge from the gate", () => {
    const env = { ...(job().env ?? {}), ...(command()?.env ?? {}) };
    const set = Object.keys(env).filter((input) => input !== "NODE_AUTH_TOKEN");
    const optional = Object.entries(COMMANDS["update-branch:publish"].inputs)
      .filter(([, input]) => !input.required)
      .map(([input]) => input);

    expect(command()?.env).toMatchObject({
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      STATUS: "${{ needs.gate.outputs.status }}",
      BASE_SHA: "${{ needs.gate.outputs.base }}",
      AGENT_RESULT: "${{ needs.update-branch.result }}",
      OUTPUT_DIR: "${{ runner.temp }}/publish",
      UPDATE_BRANCH_DIR: "${{ runner.temp }}/agent-update-branch",
      BUNDLE_DIR: "${{ runner.temp }}/agent-update-branch/bundle",
    });
    expect(env).not.toHaveProperty("AGENT_LOOP_LOGINS");
    expect([...new Set([...set, ...optional])].sort()).toEqual(Object.keys(COMMANDS["update-branch:publish"].inputs).sort());
    for (const input of set) expect(COMMANDS["update-branch:publish"].inputs, input).toHaveProperty(input);
  });

  /**
   * The download puts the agent's artifact in a directory of its own, so the
   * mint's reason file at `runner.temp` never reads as the runner's: the
   * runner's files there, `update-branch:prepare`'s under `prepare/` and
   * `update-branch:bundle`'s under `bundle/`, where each command's directory
   * inputs read them.
   */
  it("downloads the hand-over where the commands' directory inputs read it", () => {
    const download = steps().find((s) => s.id === "fetch");

    expect(download?.uses?.replace(/@.*$/, "")).toBe("actions/download-artifact");
    expect(download?.with?.["path"]).toBe("${{ runner.temp }}/agent-update-branch");
    expect(download?.if).toBe("always() && needs.gate.outputs.status == 'conflicts' && needs.gate.outputs.approved == ''");
    expect(download?.["continue-on-error"]).toBe(true);
  });

  /**
   * `update-branch:conclude` reads what publish did through its directory, and
   * no step output carries it (#485): whether it pushed, the head it left, and
   * whether it asked for a review.
   */
  it("hands update-branch:publish's results to update-branch:conclude through its directory, and through no step output", () => {
    expect(COMMANDS["update-branch:publish"].outputs).toContain("published.json");
    expect(COMMANDS["update-branch:conclude"].inputs.PUBLISH_DIR.producer).toBe("update-branch:publish");
    expect(COMMANDS["update-branch:conclude"].inputs.PUBLISH_DIR.files).toEqual({
      "published.json": "sometimes",
      "failure_reason.txt": "sometimes",
    });
    expect(command()?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}/publish");
    expect(conclude()?.env?.["PUBLISH_DIR"]).toBe("${{ runner.temp }}/publish");
    expect(fs.readFileSync(UPDATE, "utf8")).not.toContain("steps.published.outputs");
  });

  it("keeps both commands' write logs", () => {
    const keep = stepNamed("Keep the write logs");

    expect(keep?.if).toBe("always()");
    expect(artifactFiles(keep)).toEqual(["${{ runner.temp }}/publish/write_log.jsonl", "${{ runner.temp }}/conclude/write_log.jsonl"]);
    expect(COMMANDS["update-branch:publish"].outputs).toContain("write_log.jsonl");
    expect(COMMANDS["update-branch:conclude"].outputs).toContain("write_log.jsonl");
  });

  /**
   * The grant the copy spends, in all three places it has to be: the reusable
   * half's ceiling, which is the authoritative statement of what this job
   * costs, and both caller sets, which is where it is actually granted. The
   * generic check above holds caller and callee equal; this is the pair where
   * the value is the point, because a status is its own scope and nothing this
   * job already held covers it.
   */
  it("holds the statuses grant in the ceiling and in every caller", () => {
    const halves = [jobNamed(UPDATE, "publish"), ...callersOfWorkflow(UPDATE).map((caller) => caller.job)];

    expect(halves).toHaveLength(3);
    for (const job of halves) expect(job.permissions?.["statuses"]).toBe("write");
  });
});

/**
 * The filing half (#50): the workflow that turns a merged pull request's
 * recorded findings into triageable issues. Its own describe, and its own
 * constant, because it is the one `pull_request_target` reusable that is **not**
 * in `PR_WORKFLOWS` — see the comment on `MERGE_GATED` for why five of that
 * set's assertions are false of it and two of them cannot be exempted at all.
 *
 * **The four properties below are restated, not inherited.** That is the cost of
 * leaving the shared set, paid here explicitly: the single-file precedent in this
 * file is *additive*, where this one gets none of the shared assertions, so the
 * properties that do still hold would silently lapse. The shape diverges on the
 * guard and on the checkout; it does not diverge on the fork guard or on the
 * concurrency group, and both of those are exactly as load-bearing here as they
 * are there — more so for the fork guard, since this is the one workflow in the
 * loop holding `issues: write`.
 *
 * **The residual, named so nobody closes it with a test that cannot.** Every
 * check here reads YAML: the trigger, the condition, the permissions, the
 * concurrency group, the pin, and the absence of the house guard. Nothing here
 * reaches *"GitHub really did dispatch this job on `merged == true`"* — that is
 * a statement about the platform, and the research behind the condition is
 * evidence rather than proof. It gets proven by this repository's own loop, one
 * release later: the callers here run on the last release, this repo merges pull
 * requests constantly, and the merged path is exercised on the first merge after
 * the tag. An unstated gap invites someone to add a test that pretends to close
 * it.
 */
describe("the follow-ups workflow files a merged PR rather than refusing it", () => {
  /** Both halves of the pair, found the way every other check here finds them. */
  const CALLERS = callersOfWorkflow(FOLLOW_UPS);

  /**
   * The file with its YAML comments dropped — what GitHub actually acts on.
   *
   * Needed because three of the absences below are *argued for in the header*,
   * at length: the file says why it installs no Claude Code and why it reaches
   * for no `AGENT_PAT`, and a raw-text search would then find the very strings
   * whose absence it is checking. A prose-shaped assertion that fails on prose
   * teaches the next editor to delete the explanation.
   */
  const declared = (file: string): string =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");

  it("has both caller sets pointing at it", () => {
    expect(CALLERS.map((caller) => `${path.basename(caller.file)} ${caller.id}`).sort()).toEqual([
      "agent-pr.yml follow-ups",
      "pr.yml follow-ups",
    ]);
  });

  /**
   * **The one assertion this workflow most needs, and the reason it is an exact
   * string.**
   *
   * This is the loop's first job-level condition mixing `&&` and `||`, and `&&`
   * binds tighter. Written flat — without the parentheses around the
   * disjunction — the fork guard attaches to the first disjunct only, and a fork
   * pull request reaches the `labeled` branch of the one workflow in the loop
   * holding `issues: write`. The broken expression and this one contain
   * **identical substrings**, so no amount of per-clause substring matching can
   * tell them apart: only comparing the whole thing can.
   *
   * Normalised on whitespace alone, because the YAML shape is folded across
   * lines and the newlines are not the property. Everything else — the hoisted
   * fork guard, both trigger branches, the literal `true`, and which clause
   * reads which field — is pinned byte for byte, so a rearrangement that changes
   * the meaning cannot pass.
   *
   * The marker string in it is held to `FOLLOW_UPS_LABEL` by the review describe
   * above, which is where the rendered opt-out line and the label step meet.
   */
  it("hoists the fork guard out of the disjunction, exactly", () => {
    const condition = (unskipped(jobOf(FOLLOW_UPS).if) ?? "").replace(/\s+/g, " ").trim();

    expect(condition).toBe(
      "github.event.pull_request.head.repo.full_name == github.repository && " +
        "( ( github.event.action == 'closed' && github.event.pull_request.merged == true ) || " +
        "( github.event.action == 'labeled' && github.event.label.name == 'agent:follow-ups' " +
        "&& github.event.pull_request.state == 'closed' ) )",
    );
  });

  /**
   * The tripwire the exact condition does **not** cover, and the one failure
   * here that is silent and green.
   *
   * A first step refusing a non-open pull request can be added *alongside* an
   * untouched condition — as a "consistency" fix, since the other three PR
   * workflows all have one — and since a merged pull request is not open, it
   * would refuse every single run. No failed job, no comment, nothing to
   * notice: the feature simply stops, and the workflow still reads correct.
   *
   * So this is the inversion stated as a test: **this workflow requires what
   * the other three refuse.** Merged is the normal case here, and the merge gate
   * is the job condition alone — no state step, no shell guard. A shell guard
   * exists elsewhere to explain a refusal in a comment; the case refused here is
   * a pull request closed without merging, where nobody is waiting and a comment
   * on a dead PR is noise.
   */
  it("carries neither the house state guard nor the environment that feeds it", () => {
    const text = fs.readFileSync(FOLLOW_UPS, "utf8");

    expect(stepsOf(FOLLOW_UPS).map((step) => step.id)).not.toContain("state");
    expect(text).not.toContain('"$PR_STATE" != "open"');
    expect(text).not.toContain("PR_MERGED");
  });

  /**
   * Restated (1): the per-pull-request concurrency group. Not conformism — this
   * workflow has **two entry points**, so a manual label add can race the
   * merge-triggered run, and both would list the existing stubs *before* either
   * filed: a read-then-write with no lock, whose result is two issues for one
   * finding. The usual objection to this group — a job waiting on CI deadlocking
   * behind a queued sibling — does not apply, because this job waits on no
   * checks at all.
   */
  it("joins the loop's per-PR group, first-come", () => {
    const { concurrency } = jobOf(FOLLOW_UPS);

    expect(concurrency?.group).toBe("agent-pr-${{ github.event.pull_request.number }}");
    expect(concurrency?.["cancel-in-progress"]).toBe(false);
  });

  /** Restated (2): one group, or GitHub rejects a job declared in two. */
  it("declares exactly one group", () => {
    const groups = [...fs.readFileSync(FOLLOW_UPS, "utf8").matchAll(/^\s*group:\s*(.+)$/gm)].map(
      (m) => (m[1] ?? "").trim(),
    );

    expect(groups).toEqual(["agent-pr-${{ github.event.pull_request.number }}"]);
  });

  /**
   * Restated (3): the fork guard, on this side of the seam. The exact-string
   * check above already pins it, and it is restated as its own case because
   * *this* is the property the shared set would have been asserting — losing it
   * to a rearrangement of that string should fail as "the fork guard", not as
   * "the condition changed".
   */
  it("guards the fork on this side of the seam", () => {
    expect(jobOf(FOLLOW_UPS).if ?? "").toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
  });

  /**
   * Zero inputs and zero declared secrets, which is why the wire checks above
   * skip this pair rather than exempting it.
   *
   * No `setup`: nothing is checked out, and executing an adopter-supplied
   * command is the sharpest edge in the reusable surface — declaring no input
   * keeps it structurally impossible rather than merely absent. No
   * `node-version-file`, whose default names a file that does not exist without
   * a checkout. No model credential, because no model runs, which is what keeps
   * a `pull_request_target` job holding `issues: write` free of one. And no
   * `AGENT_PAT`: the loop PAT is optional everywhere, so a filing step depending
   * on it would file **nothing**, silently, on a repository without one — which
   * is the exact failure class this feature exists to fix.
   */
  it("declares no inputs and no secrets, on either side", () => {
    const call = workflowOf(FOLLOW_UPS).on?.workflow_call;

    expect(call?.inputs).toBeUndefined();
    expect(call?.secrets).toBeUndefined();
    for (const caller of CALLERS) {
      expect(caller.job.with, callerName(caller)).toBeUndefined();
      expect(caller.job.secrets, callerName(caller)).toBeUndefined();
    }
  });

  /**
   * …and no model, stated as the three things that would have to be there for
   * one: a credential, the install, and a checkout for it to read.
   */
  it("installs no agent and checks nothing out", () => {
    const text = declared(FOLLOW_UPS);

    expect(text).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(text).not.toContain("@anthropic-ai/claude-code");
    expect(stepsOf(FOLLOW_UPS).filter((s) => (s.uses ?? "").startsWith("actions/checkout@"))).toEqual(
      [],
    );
  });

  /**
   * The half of the registry-auth ordering that survives having no toolchain.
   *
   * `%s: authenticates after the toolchain, before the run` runs over the wired
   * set only, because it asserts a toolchain step *exists* and there is none
   * here — but the reason that step is ordered at all is the second half of its
   * name: both it and a toolchain `setup-node` write the same `.npmrc` and the
   * last one wins, and the runner cannot install from GitHub Packages before the
   * entry exists. That half still applies, so it is restated rather than
   * dropped with the premise that carried it.
   */
  it("authenticates before the run, with no toolchain step to sit after", () => {
    const steps = stepsOf(FOLLOW_UPS);
    const auth = steps.findIndex((step) => (step.with ?? {})["registry-url"] !== undefined);
    const run = steps.findIndex((step) => (step.run ?? "").trim().startsWith("npm exec"));

    expect(auth).toBeGreaterThanOrEqual(0);
    expect(auth).toBeLessThan(run);
    expect(steps.filter((step) => step.with?.["node-version-file"] !== undefined)).toEqual([]);
  });

  /**
   * The permissions, by value rather than by equality between the halves — the
   * generic check already holds those equal to each other, and here the *values*
   * are the decision.
   *
   * `issues: write` is the grant this feature is about. `pull-requests: write`
   * posts the report and removes the marker, since a PR's labels live under that
   * scope. `packages: read` installs the runner and is needed in both halves,
   * because a called workflow can only downgrade. `contents: read` is strictly
   * unnecessary and kept on purpose: the block is a *replacement*, so omitting
   * it sets `contents: none`, an untested configuration for the install.
   *
   * What is absent is the security statement, which is why it is asserted rather
   * than merely commented in the file: no `contents: write`, no `checks: read`,
   * no `actions: write`.
   */
  it.each([
    ["the called job bounds", jobOf(FOLLOW_UPS)],
    ...CALLERS.map((caller): [string, Job] => [`${callerName(caller)} grants`, caller.job]),
  ] as [string, Job][])("%s exactly the four scopes the job spends", (_half: string, job: Job) => {
    expect(job.permissions).toEqual({
      contents: "read",
      issues: "write",
      packages: "read",
      "pull-requests": "write",
    });
  });

  /**
   * The issues are created with the workflow token, and the file says which one
   * it is: `GH_TOKEN` is what every `gh` call in the runner reads, and nothing
   * here ever reaches for the PAT. A repository without `AGENT_PAT` files
   * exactly as much as one with it.
   */
  it("files with the always-present workflow token", () => {
    const text = declared(FOLLOW_UPS);

    expect(text).toContain("GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}");
    expect(text).not.toContain("AGENT_PAT");
  });

  /**
   * Three statements that live in the file's header because they are invisible
   * anywhere else, and each of which someone would otherwise have to re-derive
   * from a condition, an absence, and a thing that is not there at all.
   *
   * The behaviour table is the one artifact that says, per trigger and per pull
   * request state, whether the job fires and what it does. The structural
   * consequence is that a job condition cannot make an API call — so the marker
   * is re-read in the runner, this job starts on *every* merge in the repository,
   * and most runs end having done nothing and said nothing. And the manual entry
   * point does **not** override the edited-body refusal, which is an absence: a
   * control with a one-label bypass is not a control.
   */
  it("states the behaviour table, the silent exit and the absent bypass", () => {
    const header = fs.readFileSync(FOLLOW_UPS, "utf8").split("\non:")[0] ?? "";
    const rows = (header.match(/^# \|.*\|$/gm) ?? []).filter((row) => !/^# \|-+/.test(row));

    // A header, a separator and one row per case the trigger can produce.
    expect(rows.length).toBeGreaterThanOrEqual(7);
    expect(header).toMatch(/job condition cannot make an API call/i);
    expect(header).toMatch(/silent exit/i);
    expect(header).toMatch(/does not override the edited-body refusal/i);
  });

  /**
   * And the seam this describe sits on, made into a named failure rather than a
   * silent gap.
   *
   * Leaving the shared set is safe exactly while the two sets **partition** the
   * `pull_request_target` reusables. A seventh workflow in neither would get the
   * general assertions at the top of this file and nothing else — the same
   * silent-coverage failure this whole suite exists to catch, one level up. The
   * file's stated preference is derived-not-listed, and this is what converts
   * "someone forgot" into a test that says so by name.
   */
  it("partitions the pull_request_target reusables with the shared set", () => {
    const triggered = [
      ...new Set(
        callers
          .filter((caller) => workflowOf(caller.file).on?.pull_request_target !== undefined)
          .map(targetOf),
      ),
    ].sort();

    expect(triggered).toEqual([...PR_WORKFLOWS, ...MERGE_GATED, MERGE].sort());
    expect(PR_WORKFLOWS.filter((file) => MERGE_GATED.includes(file))).toEqual([]);
  });
});

/**
 * `follow-ups:file` writes through the engine's writer (#510), so it keeps a
 * write log like every command that does, in a directory of its own: what it
 * filed, posted and removed, readable after the runner is gone however the job
 * ended. And `follow-ups:conclude` ends the run (#511), in place of the shell
 * step *Report the failure on the PR*: told how the job ended and whether it
 * ran out of time, it reads `follow-ups:file`'s reason from that directory,
 * and keeps a write log of its own beside it.
 */
describe("the follow-ups workflow files with follow-ups:file and ends with follow-ups:conclude", () => {
  const step = (name: string): Step | undefined => stepsOf(FOLLOW_UPS).find((s) => s.name === name);
  const declared = (producer: string, outputs: readonly string[]): DirectoryInput => ({
    required: true,
    producer,
    files: Object.fromEntries(outputs.map((file) => [file, "sometimes" as const])),
  });
  const writeLog = (command: "follow-ups:file" | "follow-ups:conclude"): DirectoryInput =>
    declared(command, COMMANDS[command].outputs.filter((file) => file === "write_log.jsonl"));

  it("runs, in order, the clock, the auth, the filing, the measure, conclude and the upload", () => {
    expect(stepsOf(FOLLOW_UPS).map((s) => s.name)).toEqual([
      "Start the clock",
      "Authenticate to GitHub Packages",
      "File the recorded follow-ups",
      "Measure how the job ended",
      "Conclude the run",
      "Keep the write logs",
    ]);
  });

  /** The only shell left records facts: when the job started, and whether it ran out of time. */
  it("runs no inline shell but the clock and the measure", () => {
    const shell = stepsOf(FOLLOW_UPS).filter((s) => s.run !== undefined && !(s.run.trim().startsWith("npm exec")));

    expect(shell.map((s) => s.name)).toEqual(["Start the clock", "Measure how the job ended"]);
    expect(stepsOf(FOLLOW_UPS).map((s) => subcommandRun(s)).filter((run) => run !== undefined)).toEqual([
      "follow-ups:file",
      "follow-ups:conclude",
    ]);
  });

  it("gives each command an OUTPUT_DIR of its own", () => {
    expect(step("File the recorded follow-ups")?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}/file");
    expect(step("Conclude the run")?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}/conclude");
  });

  it("measures whether the job ran out of time always(), comparing only a cancel with the limit", () => {
    const measure = step("Measure how the job ended");

    expect(measure?.id).toBe("outcome");
    expect(measure?.if).toBe("always()");
    expect(measure?.env).toEqual({ JOB_STATUS: "${{ job.status }}" });
    expect(measure?.run ?? "").toContain('[ "$JOB_STATUS" = "cancelled" ] && [ -n "${JOB_STARTED:-}" ] && [[ "$TIMEOUT_MINUTES" =~ ^[1-9][0-9]*$ ]]');
    expect(measure?.run ?? "").toContain("TIMEOUT_MINUTES * 60 - 60");
    expect(measure?.run ?? "").toContain('echo "timed-out=${timed_out}" >> "$GITHUB_OUTPUT"');
  });

  it("runs follow-ups:conclude always(), told how the job ended, and reading follow-ups:file's directory", () => {
    const conclude = step("Conclude the run");

    expect(conclude?.if).toBe("always()");
    expect(conclude?.env).toEqual({
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      OUTPUT_DIR: "${{ runner.temp }}/conclude",
      FILE_DIR: "${{ runner.temp }}/file",
      JOB_STATUS: "${{ job.status }}",
      TIMED_OUT: "${{ steps.outcome.outputs.timed-out }}",
      RUN_URL: "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
    });
    expect(COMMANDS["follow-ups:conclude"].inputs.FILE_DIR.producer).toBe("follow-ups:file");
    // Every input conclude requires is set, here or on the job.
    const set = { ...(jobOf(FOLLOW_UPS).env ?? {}), ...(conclude?.env ?? {}) };
    for (const [name, input] of Object.entries(COMMANDS["follow-ups:conclude"].inputs)) {
      if (input.required) expect(set[name], name).toBeDefined();
    }
  });

  /** `timeout-minutes` cannot read `env`, so the figure is spelled twice, and held equal here. */
  it("names its limit once for the measure and conclude, equal to timeout-minutes", () => {
    const job = jobOf(FOLLOW_UPS);

    expect(job.env?.["TIMEOUT_MINUTES"]).toBe(String(job["timeout-minutes"]));
    expect(step("Measure how the job ended")?.env?.["TIMEOUT_MINUTES"]).toBeUndefined();
    expect(step("Conclude the run")?.env?.["TIMEOUT_MINUTES"]).toBeUndefined();
  });

  it("uploads exactly the write logs the two commands declare, always(), last", () => {
    const keep = step("Keep the write logs");

    expect(COMMANDS["follow-ups:file"].outputs).toContain("write_log.jsonl");
    expect(COMMANDS["follow-ups:conclude"].outputs).toContain("write_log.jsonl");
    expectHandsOver(keep, declared("follow-ups:file", []), { file: writeLog("follow-ups:file"), conclude: writeLog("follow-ups:conclude") });
    expect(keep?.if).toBe("always()");
    expect(keep?.uses).toBe("actions/upload-artifact@v7");
    expect(stepsOf(FOLLOW_UPS).at(-1)?.name).toBe("Keep the write logs");
  });
});

/**
 * One caller file per side (#225). Every label on a pull request used to start
 * four caller runs and every label on an issue two, most of them only to skip;
 * now one label starts one run per side, and an adopter copies two files.
 *
 * What merging must not change is asserted here: each caller keeps exactly the
 * grant and the secrets it had in a file of its own (the generic checks below
 * hold every caller to its reusable's ceiling and its declared secrets), job
 * ids stay put, and the file adds no grant and no routing of its own.
 */
describe("each caller set holds one caller file per side", () => {
  it("holds exactly the PR-side and issue-side caller files, in both sets", () => {
    const names = Object.keys(CALLER_FILES).sort();

    expect(callerFilesIn(CALLER_DIR).map((f) => path.basename(f)).sort()).toEqual(names);
    expect(callerFilesIn(WORKFLOW_DIR, "agent-").map((f) => path.basename(f)).sort()).toEqual(
      names.map((name) => `agent-${name}`),
    );
  });

  /**
   * The trigger is the file's, so it is exact per file: `pull_request_target`
   * reaching a job that holds write is a security surface, and a file must not
   * be able to widen its own trigger. Nothing else is listed under `on:`.
   */
  it.each(callerFiles)("%s: triggers on exactly its side's event and types", (file) => {
    const spec = callerFileSpec(file);
    const on = workflowOf(file).on ?? {};

    expect(spec, file).toBeDefined();
    expect(Object.keys(on)).toEqual([spec?.event]);
    // Less, in the local copy, the types only a caller it waits for answers.
    const waiting = file.startsWith(WORKFLOW_DIR) ? awaitingJobs().flatMap((id) => TYPES_OF_JOB[id] ?? []) : [];
    expect(on[spec?.event ?? "issues"]?.types).toEqual(spec?.types.filter((type) => !waiting.includes(type)));
  });

  /**
   * `synchronize` is `merge`'s alone (#589): a push re-starts the merge gate
   * on a pull request carrying `agent:merge`, and every other job a PR-side
   * caller starts has to skip it, or every push to every pull request would
   * start a review, a fix or a refresh. Ruled per job of each called
   * workflow, by its condition: one that requires a label or a `closed` or
   * `labeled` action skips it; one that needs a job that skips it skips it
   * too, unless a status function in its condition overrides that without
   * asking whether that need ran.
   */
  it("skips `synchronize` in every job a PR-side caller starts but the merge gate's", () => {
    const pushed = (condition: string): boolean => {
      const pieces = condition.replace(/\s+/g, " ").split(" || ");
      return !pieces.every((piece) => /github\.event\.label\.name == '|github\.event\.action == '(closed|labeled)'/.test(piece));
    };
    const answers = (file: string): readonly string[] => {
      const jobs = workflowOf(file).jobs;
      const runs = (id: string): boolean => {
        const job = jobs[id] as Job;
        const condition = unskipped(job.if) ?? "";
        if (!pushed(condition)) return false;
        const needs = typeof job.needs === "string" ? [job.needs] : (job.needs ?? []);
        const overrides = /\b(always|failure|cancelled)\(\)/.test(condition);
        return needs.every((need) => runs(need) || (overrides && !condition.includes(`needs.${need}.result != 'skipped'`) && !condition.includes(`needs.${need}.outputs.`)));
      };
      return Object.keys(jobs).filter(runs);
    };
    const pr = path.join(CALLER_DIR, "pr.yml");
    for (const caller of callersOf(pr)) {
      expect(answers(targetOf(caller)), caller.id).toEqual(caller.id === "merge" ? ["merge"] : []);
    }
  });

  /**
   * Nothing at the top level, so every grant is on the job that spends it and
   * a job added later starts with nothing. A top-level grant would be every
   * caller's ceiling at once: the review's `contents: write` handed to
   * `follow-ups`, and `follow-ups`' `issues: write` to the review.
   */
  it.each(callerFiles)("%s: grants nothing at the top level, and every caller its own", (file) => {
    const text = parseFile(file) as { readonly permissions?: unknown };

    expect(text).toHaveProperty("permissions");
    expect(text.permissions).toEqual({});
    for (const caller of callersOf(file)) {
      expect(Object.keys(caller.job.permissions ?? {}), callerName(caller)).not.toHaveLength(0);
    }
  });

  /**
   * No caller routes. Each reusable's own guard decides whether the event is
   * its label, as it did when each caller had a file to itself; a label `if:`
   * here would be a second copy of the routing, and one an adopter can drift.
   */
  it.each(callerFiles)("%s: carries no caller-level `if:`", (file) => {
    for (const caller of callersOf(file)) expect(caller.job.if, callerName(caller)).toBeUndefined();
  });

  /**
   * Job ids are the first half of every check-run name the loop produces, so
   * they are what they were when each caller had a file of its own, in order.
   */
  it.each(callerFiles)("%s: holds its side's callers under their job ids", (file) => {
    const waiting = file.startsWith(WORKFLOW_DIR) ? awaitingJobs() : [];
    expect(callersOf(file).map((caller) => caller.id)).toEqual(callerFileSpec(file)?.jobs.filter((id) => !waiting.includes(id)));
    for (const caller of callersOf(file)) {
      expect(targetOf(caller)).toBe(path.join(WORKFLOW_DIR, `${caller.id}.yml`));
    }
  });

  it("keeps `self-check` at `review / review`, in both sets", () => {
    const reviews = callersOfWorkflow(REVIEW);

    expect(reviews).toHaveLength(2);
    for (const caller of reviews) expect(caller.job.with?.["self-check"]).toBe("review / review");
  });

  /**
   * `follow-ups` runs no model and files with the workflow token, so it is
   * handed none of the loop's secrets. In a file beside three callers that are
   * handed the PAT, that is the line a tidy-up would add.
   */
  it("hands follow-ups none of the loop's secrets", () => {
    const filing = callersOfWorkflow(FOLLOW_UPS);

    expect(filing).toHaveLength(2);
    for (const caller of filing) expect(caller.job.secrets, callerName(caller)).toBeUndefined();
  });

  /**
   * The two sets are one design, checked against each other rather than each
   * against a copy of it: what this repository runs is what an adopter copies,
   * pin and comments included. Less, in the local copy, any caller of a
   * reusable its release does not have yet (`awaitingRelease`).
   */
  it.each(Object.keys(CALLER_FILES))("%s: the local and the reference copy are the same file", (name) => {
    expect(fs.readFileSync(path.join(WORKFLOW_DIR, `agent-${name}`), "utf8")).toBe(
      withoutJobs(fs.readFileSync(path.join(CALLER_DIR, name), "utf8"), awaitingJobs()),
    );
  });

  /**
   * What the local set may wait for is a reusable its release lacks, and
   * only while it lacks it: one it has, left out, fails the checks above by
   * name. Never one the reference set does not call either.
   */
  it("waits, in the local set, only for a reusable the reference set calls", () => {
    for (const file of awaitingRelease()) {
      expect(callers.filter((caller) => caller.file.startsWith(CALLER_DIR)).map(targetOf), file).toContain(file);
    }
  });
});

/**
 * The whole loop is now callable (jeffwlawson/winget-manifest-lint#98, slice 4
 * of jeffwlawson/winget-manifest-lint#88; jeffwlawson/winget-manifest-lint#97
 * proved the pattern on review). The loop is the deliverable and it is
 * installed in other repos, so what an adopter writes per workflow has to be a
 * trigger and two wires — every control stays on this side, in a file they
 * reference rather than copy.
 *
 * A reusable workflow rather than a composite action for one reason: an action
 * cannot declare `on:`, `permissions:`, `concurrency:` or a job-level `if:`,
 * and **the fork guard is a job-level `if:`**. An action could have absorbed
 * checkout → node → install and left every control to be copy-pasted per repo,
 * which is how they drift.
 *
 * The checks here are about the seam itself. Everything about what each job
 * *does* is checked by the describes around them, which read the reusable files
 * because `PR_WORKFLOWS`, `REVIEW`, `IMPLEMENT` and `PRD` name them — that
 * redirection is the point, and a check still aimed at a caller would be green
 * over an empty file.
 */
describe("every workflow in the loop is called rather than copied", () => {
  const callOf = (file: string) => workflowOf(file).on?.workflow_call;

  /**
   * Every workflow is half of a pair, and *only* those: a workflow that is
   * neither half of one is a workflow an adopter would have to copy. Derived
   * from `uses:` rather than from the file names, so a half-done conversion — a
   * reusable with no caller, or a caller left doing the work itself — lands
   * here rather than being silently bucketed.
   *
   * The list is written out because a release is what keeps it honest: a new
   * workflow is three files carrying a version pin, and `scripts/sync-version.ts`
   * refuses the release until all three exist. Adding an entry here is the same
   * moment you add the third file.
   */
  it("splits every agent workflow into a caller and a runner", () => {
    expect(callerFiles.map((f) => path.basename(f)).sort()).toEqual([
      "agent-issue.yml",
      "agent-pr.yml",
      "issue.yml",
      "pr.yml",
    ]);
    // Each caller set calls every reusable exactly once: a reusable called
    // twice is every run of it happening twice, and one not called is a
    // workflow that set's adopters cannot run.
    for (const dir of [CALLER_DIR, WORKFLOW_DIR]) {
      const waiting = dir === WORKFLOW_DIR ? awaitingRelease() : [];
      expect(
        callers.filter((caller) => path.dirname(caller.file) === dir).map(targetOf).sort(),
        dir,
      ).toEqual(runnerWorkflows.filter((file) => !waiting.includes(file)).sort());
    }
  });

  /**
   * Whatever a caller hands over to has to be a file this suite reads. The
   * empty-expression guard is the one that bites: a `${{ }}` in the extracted
   * YAML rejects the whole file at *startup*, with no log and no failed job —
   * exactly the two-day failure this suite was written for — and the caller it
   * was extracted from would still parse clean.
   */
  it.each(eachCaller(callers))("%s: calls a workflow this suite already checks", (_name, caller) => {
    expect(runnerWorkflows).toContain(targetOf(caller));
    expect(workflowFiles).toContain(targetOf(caller));
  });

  /**
   * The trigger is the one thing `workflow_call` cannot carry, so it stays with
   * the caller — and nothing else does. A caller with `steps:` is a caller that
   * has started keeping a copy.
   */
  it.each(eachCaller(callers))("%s: is a call and nothing else", (_name, caller) => {
    expect(caller.job.steps).toBeUndefined();
    expect(caller.job.uses).toBe(`jeffwlawson/agent-workflows/${targetOf(caller)}@${PIN}`);
  });

  /**
   * The pin is a security control, not versioning hygiene, and it is the one
   * property here with no runtime symptom when it is wrong.
   *
   * `pull_request_target` takes its YAML from the base branch, so a pull request
   * cannot edit a caller to change what runs. While the `uses:` was local that
   * protection extended to the called workflow for free — same commit, same
   * base. Remote, it does not: the reference decides. `@main` would hand a job
   * holding `contents: write` and every secret to whatever currently sits on
   * another repository's default branch, and nothing anywhere would report it.
   *
   * A tag is accepted alongside a SHA because both repositories are the same
   * owner's, which makes an unmoved tag a self-trust decision rather than
   * third-party trust. A branch is never accepted.
   */
  it.each(eachCaller(callers))("%s: pins the called workflow to a tag or a SHA", (_name, caller) => {
    const ref = (caller.job.uses ?? "").split("@")[1] ?? "";

    expect(ref).toMatch(/^(v\d+\.\d+\.\d+|[0-9a-f]{40})$/);
  });

  /**
   * The run keeps the caller's name, and that is load-bearing rather than
   * cosmetic: review's failure-log tail skips workflow runs named `Agent …`
   * (`case "$rname" in "Agent "*`), and a called workflow contributes no run of
   * its own — there is one run, named here. Rename these and every agent run's
   * failure log starts arriving in review's prompt as evidence about the diff.
   */
  it.each(callerFiles)("%s: keeps the name the failure-log filter matches on", (file) => {
    expect(workflowOf(file).name ?? "").toMatch(/^Agent /);
  });

  /**
   * The label guard is on the **called** side, in every pair. A caller's `if:`
   * can only skip the job, never loosen it, so a guard put there is a guard an
   * adopter can leave behind.
   */
  it.each(runnerWorkflows)("%s: guards its trigger label on this side of the seam", (file) => {
    expect(guardJobOf(file).if ?? "").toMatch(/github\.event\.label\.name == 'agent:[a-z-]+'/);
  });

  /**
   * …and so is the fork guard, on the three `pull_request_target` workflows. A
   * fork PR reaching the checkout+install steps runs untrusted code with secrets
   * in scope, which is the one failure in this file that is not recoverable by
   * re-labelling.
   *
   * The two `implement` workflows are excluded because they trigger on `issues`,
   * where there is no head repo to compare: nothing is checked out from a
   * contributor at all.
   */
  it.each(PR_WORKFLOWS)("%s: guards the fork on this side of the seam", (file) => {
    expect(guardJobOf(file).if ?? "").toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
  });

  /**
   * …and `actions/checkout` enforces that same guard a second time inside the
   * action: it refuses to check a **fork** PR head out under
   * `pull_request_target` or `workflow_run` unless the step sets
   * `allow-unsafe-pr-checkout: true` — a total opt-out, the first branch of the
   * helper, not a narrowing of it.
   *
   * Not something the `@v7` bump bought. The refusal was backported as a
   * breaking change into `v6.1.0`, `v5.1.0`, `v4.4.0` and the two lines older
   * than those, and the moving `@v4` tag this repo sat on resolves to `v4.4.0`
   * — so the pin before the bump enforced it too. This check is therefore no
   * more tied to `@v7` than the pin is: it is about the input, which every
   * version reachable from here has.
   *
   * Nothing sets it and the job-level guard above means nothing needs to: only
   * a same-repo head reaches a checkout here, which the action lets through
   * untouched. What this asserts is that it stays that way. The input sits in
   * the **reusable** half, where an adopter cannot see it and their caller
   * cannot countermand it, so one line added here would hand fork code a job
   * holding `contents: write` and every secret — with the caller's `if:` still
   * reading exactly as it does today.
   *
   * Over every workflow rather than the three `pull_request_target` ones,
   * because the cost is one line and the file it would be added to next is the
   * one that is not in the list.
   */
  it.each(workflowFiles)("%s: never opts out of checkout's own fork guard", (file) => {
    for (const step of stepsOf(file).filter((s) => (s.uses ?? "").startsWith("actions/checkout@"))) {
      expect(step.with?.["allow-unsafe-pr-checkout"]).toBeUndefined();
    }
  });

  /**
   * …and the action's half of that guard is contingent on this `ref:`, which is
   * why it is asserted rather than assumed. From `v7.0.1` — and from the same
   * backports — `src/input-helper.ts` reads
   *
   *     const isDefaultCheckout = isWorkflowRepository && !core.getInput('ref')
   *     if (!isDefaultCheckout) { assertSafePrCheckout({ … }) }
   *
   * so the action skips its own check entirely for a default self-checkout, on
   * the reasoning that GitHub already resolved that ref for the event. The
   * second guard is thus a property of the *step* as much as of the version:
   * drop the `ref:` here and the count silently goes back to one, with the
   * job-level `if:` above reading exactly as it does today.
   *
   * The `ref:` is load-bearing before any of that — `pull_request_target`
   * checks the base branch out without it, and every run would then act on the
   * wrong tree. Two reasons, one line, and the weaker of them was the one with
   * no check.
   *
   * Review's ref is the commit its pre-flight settled on rather than the
   * payload's (#229), which is still an explicit ref and still the PR head.
   */
  it.each(PR_WORKFLOWS)("%s: checks the PR head out by explicit ref", (file) => {
    const checkout = stepsOf(file).filter((s) => (s.uses ?? "").startsWith("actions/checkout@"));
    const ref = file.endsWith("review.yml")
      ? "${{ steps.state.outputs.sha }}"
      : "${{ github.event.pull_request.head.sha }}";

    expect(checkout).not.toHaveLength(0);
    for (const step of checkout) {
      expect(step.with?.["ref"]).toBe(ref);
    }
  });

  /**
   * Permissions are declared **twice** — for opposite reasons, which is why this
   * is not the duplication it looks like.
   *
   * A called workflow can only *downgrade* the token it is handed. So the
   * callee's block is the bound: it cannot be widened from the caller, which is
   * what keeps `contents: read` on review an invariant (docs/parity.md §10). And
   * the caller's block is the grant: a permission declared only in the callee
   * grants nothing, and GitHub refuses the elevation rather than trimming the
   * job to fit — the run is a `startup_failure` before any job starts, whichever
   * scope is short (#146). What each scope *buys* is accounted for in one place,
   * `setup/doctor.ts`'s `REQUIRED_PERMISSIONS`, which is also where an adopter is
   * told what the shortfall costs.
   *
   * Asserted as equality between the halves rather than against a table, so the
   * property held is the one that matters: neither half can drift from the
   * other, whatever the job ends up needing.
   *
   * Equal to the **widest** of the called jobs, scope by scope, since the
   * caller's grant is the ceiling for all of them. That is one job everywhere
   * except `review.yml`, where `resolve` holds `contents: write` and the review
   * job narrows it back to `read` (#133). A grant wider than every job is a
   * scope nothing spends; a narrower one is a run GitHub refuses outright.
   */
  it.each(eachCaller(callers))("%s: grants exactly what the called jobs bound", (_name, caller) => {
    const granted = caller.job.permissions;
    const RANK: Readonly<Record<string, number>> = { none: 0, read: 1, write: 2 };
    const widest: Record<string, string> = {};
    for (const job of jobsOf(targetOf(caller))) {
      for (const [scope, level] of Object.entries(job.permissions ?? {})) {
        const held = widest[scope];
        if (held === undefined || (RANK[level] ?? 0) > (RANK[held] ?? 0)) widest[scope] = level;
      }
    }

    expect(granted).toEqual(widest);
    expect(Object.keys(granted ?? {})).not.toHaveLength(0);
  });

  /**
   * Fix's probe is `fix:gate`'s (#470), whose tests hold that a short token
   * fails it, before the agent's job starts: the gate job, which the agent's
   * job needs, holds the probe and no checkout.
   */
  it("fix.yml: the probe is fix:gate's, in the job the agent's job needs", () => {
    expect(jobNamed(FIX, "fix").needs).toBe("gate");
    expect(jobNamed(FIX, "fix").if ?? "").toContain("needs.gate.outputs.refused == 'false'");
    expect((jobNamed(FIX, "gate").steps ?? []).some((s) => (s.run ?? "").trim().endsWith(" agent-workflows fix:gate"))).toBe(true);
  });

  /**
   * Update-branch's is `update-branch:gate`'s (#481), whose tests hold that a
   * short token fails it: the gate job holds the probe ahead of its
   * checkout, and a step that fails there skips the checkout and the merge.
   */
  it("update-branch.yml: the probe is update-branch:gate's, ahead of the checkout", () => {
    const steps = jobNamed(path.join(WORKFLOW_DIR, "update-branch.yml"), "gate").steps ?? [];
    const gate = steps.findIndex((s) => (s.run ?? "").trim().endsWith(" agent-workflows update-branch:gate"));
    const checkout = steps.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@"));

    expect(gate).toBeGreaterThanOrEqual(0);
    expect(checkout).toBeGreaterThan(gate);
    expect(steps[checkout]?.if).not.toContain("always()");
  });

  /**
   * Except review, since #257: its agent pass runs in a job that holds no write
   * scope at all, so there is no write to probe with before the pass is spent,
   * and its labels move in the posting job afterwards. A caller short of a
   * scope is still refused before any job starts (#146); what is lost is only
   * the early failure for a token short for some other reason, which the
   * posting job now meets after the pass. The review job writes no label, and
   * the block an earlier run left comes off in `review:conclude`, on a posted
   * review (#419).
   */
  it("review.yml: probes nothing, because the job that runs the model writes nothing", () => {
    for (const step of stepsOf(REVIEW)) expect(step.run ?? "").not.toMatch(/gh pr (edit|comment|ready)|--method POST/);
    expect([...stepsOf(REVIEW), ...writerStepsOf(REVIEW)].map((s) => s.name)).not.toContain("Transition labels");
  });

  /**
   * And the sentence that describes the bound. Review is the one workflow whose
   * `permissions:` block spells the grant/bound split out at length, so it is
   * the one that can get the cost wrong; the claim also reached #45's issue
   * body and from there `REQUIRED_PERMISSIONS`, which is why the correction is
   * asserted rather than just made.
   */
  it("review.yml's permissions comment describes that failure, not a silent one", () => {
    // The review job's block, by the heading it opens with: the red check's
    // (#231) comes before it in the file.
    const comment = permissionComments(REVIEW).find((c) => c.startsWith("**Read-only, every scope**"));

    expect(comment).toBeDefined();
    expect(comment).toContain("grants nothing");
    expect(comment).not.toMatch(/silently transitions no label/i);
    expect(comment).toMatch(/before any job starts/i);
  });

  /**
   * The two scopes whose own comment makes a claim about what a caller short of
   * it pays, and so the two #146's correction had to reach: `statuses: write`,
   * whose comment survived the sweep saying the review posts and no verdict
   * appears, and `checks: read`, which a public repository's poll is served
   * without and which reads as optional for that reason.
   *
   * These two rather than every scope, because the property is "says the right
   * thing" and not "avoids a phrase". A blanket ban on the retired construction
   * was tried and rejected: `resolveReviewThread` really is refused to a token
   * *without it*, and no wording distinguishes that from a claim about a
   * caller's grant (docs/friction.md, 2026-09-27). A scope whose comment starts
   * making the claim is a scope to add here.
   */
  const CLAIMS_THE_COST: readonly (readonly [string, string])[] = [
    ["statuses", "write"],
    ["checks", "read"],
  ];

  const costComments = CLAIMS_THE_COST.flatMap(([permission, value]) =>
    agentWorkflows().flatMap((file) =>
      permissionComments(file, `${permission}: ${value}`).map(
        (comment) => [file, `${permission}: ${value}`, comment] as const,
      ),
    ),
  );

  /**
   * And what a caller short of one of them pays, which #146 corrected from the
   * step to the run — asserted on the **per-scope** comments and not just the
   * paragraph above them, because that is the distinction the correction's own
   * sweep fell down: the docblock was rewritten and `statuses: write`'s two
   * lines below it, saying "the caller has to grant it too. Without it the
   * review posts and no verdict appears", were not. The grep that carried the
   * sweep looked for `403` and "a caller missing", and a sentence naming no
   * status code contains neither.
   *
   * Written per scope rather than over the block joined, since a block read
   * whole passes on the docblock's copy while any number of scopes below it
   * still cost the step — a reusable contradicting its own caller on one scope,
   * which is the shape a file-at-a-time sweep leaves.
   */
  it.each(costComments)(
    "%s: says a caller short of %s costs the run",
    (_file: string, _scope: string, comment: string) => {
      expect(comment).toMatch(/before any job starts/);
      expect(comment).not.toMatch(/the review posts and no verdict appears/i);
    },
  );

  /**
   * …and that it read anything at all, which the guard above cannot say about
   * itself. `it.each` over an **empty** array registers no test and passes the
   * file, so a scope `permissionComments` stops matching — a quoted value, a
   * trailing inline comment on the scope's own line, a reindented block — takes
   * every case above with it and leaves `verify` green on precisely the sweep
   * they exist to catch.
   *
   * One entry per **block** that grants the scope rather than per file, because
   * a reusable has a block per job: `review.yml`'s `resolve` granting
   * `statuses: write` later would be a second comment to read rather than a
   * second copy of the first, and equality of the two lists says so either way.
   * Derived from the parsed YAML rather than listed, so a seventh half granting
   * one of these arrives as a case above rather than as a gap.
   */
  it.each(CLAIMS_THE_COST)(
    "reads a %s: %s comment on every block that grants the scope",
    (permission: string, value: string) => {
      const granting = agentWorkflows().flatMap((file) =>
        jobsOf(file)
          .filter((job) => job.permissions?.[permission] === value)
          .map(() => file),
      );

      expect(
        costComments.filter(([, scope]) => scope === `${permission}: ${value}`).map(([file]) => file),
      ).toEqual(granting);
    },
  );

  /**
   * Named, not inherited. `secrets: inherit` hands the called workflow every
   * secret the repository holds, including the ones this loop has no use for —
   * and it is the form that reads as tidier, so the list is worth pinning.
   */
  it.each(eachCaller(wiredCallers()))("%s: passes every secret by name", (_name, caller) => {
    const declared = callOf(targetOf(caller))?.secrets ?? {};
    // The App's two beside the PAT where the workflow resolves its token
    // through the loop's resolver (#319, #320): every workflow but follow-ups.
    const expected = [
      "AGENT_PAT",
      "CLAUDE_CODE_OAUTH_TOKEN",
      ...(RESOLVING.includes(targetOf(caller)) ? APP_SECRETS : []),
    ].sort();

    expect(Object.keys(declared).sort()).toEqual(expected);
    // The agent cannot run without its token. The PAT and the App are optional
    // everywhere (every use of them falls back to `GITHUB_TOKEN` under a
    // warning, §1), and an unset optional secret arrives as the empty string,
    // which is what those fallbacks test.
    expect(declared["CLAUDE_CODE_OAUTH_TOKEN"]?.required).toBe(true);
    for (const name of expected.filter((n) => n !== "CLAUDE_CODE_OAUTH_TOKEN")) {
      expect(declared[name]?.required, name).toBe(false);
    }

    expect(caller.job.secrets).not.toBe("inherit");
    // A reference caller ships beside this reusable, so it passes exactly what
    // this one declares. A local caller runs against the *released* reusable
    // its pin names, which may not declare a secret added since: it is held to
    // that release instead, by the describe below.
    if (caller.file.startsWith(CALLER_DIR)) {
      expect(caller.job.secrets ?? {}).toEqual(Object.fromEntries(expected.map((n) => [n, `\${{ secrets.${n} }}`])));
    }
  });

  /**
   * Every input is typed and says what it is for — an adopter reads only this.
   * `self-check` is review's alone and is checked with the rest of the CI wait
   * below; these three are the couplings docs/ADOPTING.md §5 used to ask every
   * adopter to hand-edit in every file.
   */
  const SHARED_INPUTS = [
    ["default-branch", "main"],
    ["node-version-file", ".nvmrc"],
    ["setup", "npm ci"],
  ] as const;

  it.each(wiredWorkflows())("%s: declares the three shared inputs, typed and described", (file) => {
    for (const [name, value] of SHARED_INPUTS) {
      const input = callOf(file)?.inputs?.[name];

      expect(input?.type).toBe("string");
      expect(input?.description ?? "").not.toBe("");
      // The defaults are this repo's own values, which is what lets every
      // caller here pass none of them — so the conversion changed no behaviour.
      expect(input?.default).toBe(value);
    }
  });

  /**
   * Both toolchain steps are skippable, and that is the whole of the non-Node
   * story: a repo with no `.nvmrc` and no `npm ci` passes empty strings and
   * still gets the loop, on the Node the auth step names in that case (#335).
   *
   * `npm install -g @anthropic-ai/claude-code` is deliberately not skippable —
   * that is the agent's own runtime rather than the adopter's toolchain, and
   * every runner image already has the Node it needs for it.
   */
  it.each(wiredWorkflows())("%s: takes the toolchain from the caller", (file) => {
    // The first that names a version file: review's gate runs on a Node of
    // its own before the checkout, with no file to read one from (#420).
    const node = stepsOf(file).find((s) => (s.uses ?? "").startsWith("actions/setup-node@") && s.with?.["node-version"] === undefined);
    const install = stepsOf(file).find((s) => (s.run ?? "").includes("${{ inputs.setup }}"));

    expect(node?.with?.["node-version-file"]).toBe("${{ inputs.node-version-file }}");
    expect(node?.if ?? "").toContain("inputs.node-version-file != ''");
    expect(install?.if ?? "").toContain("inputs.setup != ''");
  });
});

/**
 * **The toolchain layer on Actions** (ADR 0012, layer 2; #836): every job that
 * sets up the adopter's Node from `node-version-file` installs the toolchain
 * from a `mise.toml` instead, where the checkout has one at its root, with the
 * same mise the box runs (#822). A step of its own looks for the file, and its
 * output gates both the mise step and *Setup Node.js*, so a repository without
 * the file runs the steps it ran before.
 */
describe("the toolchain from mise.toml", () => {
  const MISE_FILES = ["review", "fix", "update-branch", "implement", "implement-prd"].map((name) => path.join(WORKFLOW_DIR, `${name}.yml`));
  const LOOK = "Look for a mise.toml";
  const INSTALL = "Install the toolchain from mise.toml";
  const FOUND = "steps.mise.outputs.found == 'true'";
  const NOT_FOUND = "steps.mise.outputs.found != 'true'";

  /** Each job of these files whose *Setup Node.js* is the adopter's, by `<file> <job>`. */
  const toolchainJobs: readonly (readonly [string, Job])[] = MISE_FILES.flatMap((file) =>
    Object.entries(workflowOf(file).jobs)
      .filter(([, job]) => (job.steps ?? []).some((s) => s.name === "Setup Node.js"))
      .map(([id, job]) => [`${path.basename(file)} ${id}`, job] as const),
  );
  const named = (job: Job, name: string): Step | undefined => (job.steps ?? []).find((s) => s.name === name);
  const at = (job: Job, name: string): number => {
    const i = (job.steps ?? []).findIndex((s) => s.name === name);
    expect(i, `no \`${name}\` step`).toBeGreaterThan(-1);
    return i;
  };

  it("is in every job with an adopter's Setup Node.js: review's two, and one in each of the other four", () => {
    expect(toolchainJobs.map(([name]) => name)).toEqual([
      "review.yml red-check",
      "review.yml review",
      "fix.yml fix",
      "update-branch.yml update-branch",
      "implement.yml implement",
      "implement-prd.yml implement-prd",
    ]);
  });

  it.each(toolchainJobs)("%s: looks for mise.toml or .mise.toml at the checkout's root, and trusts the checkout alone", (_name, job) => {
    const look = named(job, LOOK);
    const checkout = (job.steps ?? []).findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@"));

    expect(look?.id).toBe("mise");
    expect(look?.["working-directory"]).toBeUndefined();
    expect(look?.run ?? "").toContain("[ -f mise.toml ] || [ -f .mise.toml ]");
    expect(look?.run ?? "").toContain('echo "found=true" >> "$GITHUB_OUTPUT"');
    expect(look?.run ?? "").toContain('echo "MISE_TRUSTED_CONFIG_PATHS=$GITHUB_WORKSPACE" >> "$GITHUB_ENV"');
    // Nothing global: no `mise trust`, which writes the runner's own config.
    expect(look?.run ?? "").not.toMatch(/mise trust|~\/|\$HOME/);
    expect(at(job, LOOK)).toBeGreaterThan(checkout);
  });

  it.each(toolchainJobs)("%s: gates the mise step and Setup Node.js on what it found, in that order, before setup:", (_name, job) => {
    const look = named(job, LOOK);
    const gate = look?.if;
    const and = gate === undefined ? "" : `${gate} && `;

    expect(named(job, INSTALL)?.uses).toBe("jdx/mise-action@v5");
    expect(named(job, INSTALL)?.if).toBe(`${and}${FOUND}`);
    expect(named(job, "Setup Node.js")?.if).toBe(`${and}inputs.node-version-file != '' && ${NOT_FOUND}`);
    expect(named(job, "Install dependencies")?.if ?? "").not.toContain("steps.mise");
    expect(at(job, INSTALL)).toBe(at(job, LOOK) + 1);
    expect(at(job, "Setup Node.js")).toBe(at(job, INSTALL) + 1);
    expect(at(job, "Install dependencies")).toBe(at(job, "Setup Node.js") + 1);
  });

  /**
   * The `mise.toml` is the pull request's code, as `setup:` is, so the mise
   * steps hold nothing `setup:` does not: no `env:` beyond its own, and the
   * action's `github_token` input, which defaults to the job's token and hands
   * it to `mise install`, emptied. And no cache, which a later run could
   * restore what this one's code wrote from.
   */
  it.each(toolchainJobs)("%s: hands the mise steps no secret or token that setup: is not handed", (_name, job) => {
    const setup = named(job, "Install dependencies");
    const install = named(job, INSTALL);

    for (const step of [named(job, LOOK), install]) {
      expect(Object.keys(step?.env ?? {}).filter((key) => !(key in (setup?.env ?? {})))).toEqual([]);
    }
    expect(install?.with).toEqual({ version: install?.with?.["version"], github_token: "", persist_github_token: false, cache: false });
    expect(JSON.stringify(install)).not.toMatch(/secrets\.|github\.token|GITHUB_TOKEN/);
    expect(setup?.env).toBeUndefined();
  });

  it.each(toolchainJobs)("%s: pins mise to the box's MISE_VERSION", (_name, job) => {
    const box = /^MISE_VERSION=\$\{MISE_VERSION:-([^}]+)\}$/m.exec(fs.readFileSync("deploy/box/install-box.sh", "utf8"))?.[1];

    expect(box, "install-box.sh's default").toMatch(/^\d+\.\d+\.\d+$/);
    expect(String(named(job, INSTALL)?.with?.["version"])).toBe(box);
  });

  it.each(MISE_FILES)("%s: says in node-version-file's description that the mise step comes first", (file) => {
    const description = (workflowOf(file).on?.workflow_call?.inputs?.["node-version-file"]?.description ?? "").replace(/\s+/g, " ");

    expect(description).toContain("The mise step comes first");
    expect(description).toContain("`mise.toml` or `.mise.toml`");
    expect(description).toContain("Empty skips the setup step");
  });
});

/**
 * This repository's own callers run on `main`, but the reusable each one calls
 * is the one at its pinned tag — the last release (ADR 0010, *This repo runs
 * its own loop*). So a local caller can name a secret or an input its own
 * branch declares and the release does not, and GitHub refuses the whole caller
 * file before a job starts: `startup_failure`, no log, every job in the file.
 * #330 did that by passing the App's two secrets ahead of v0.7.9, and every
 * agent run here failed to start until the release shipped.
 *
 * So the local callers are held to the release they pin, read out of git at
 * that tag rather than off the working tree: everything they pass is declared
 * there, and everything declared there as required is passed. A change to a
 * caller's interface therefore lands in two steps — the reusable, released,
 * then the local caller — while the reference callers, which ship with the
 * reusable they sit beside, move in the first.
 *
 * Needs the tag in the checkout. A clone with history has it; `ci.yml` checks
 * out with `fetch-depth: 0` for this. A missing tag fails here by name rather
 * than passing, since the check that cannot run is the one that would have
 * caught it.
 */
describe("a local caller passes only what the release it pins declares", () => {
  const localCallers = callers.filter((caller) => caller.file.startsWith(WORKFLOW_DIR));

  const released = new Map<string, Workflow>();
  const releasedOf = (caller: Caller): Workflow => {
    const ref = (caller.job.uses ?? "").replace(/^.*@/, "");
    const key = `${ref}:${targetOf(caller)}`;
    const cached = released.get(key);
    if (cached !== undefined) return cached;

    let text: string;
    try {
      text = execFileSync("git", ["show", key], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: SUBPROCESS_TIMEOUT,
      });
    } catch (error) {
      const { stderr } = error as { readonly stderr?: string };
      throw new Error(
        `${callerName(caller)} pins ${ref}, but \`git show ${key}\` failed: ${String(stderr ?? error).trim()}. ` +
          `Fetch the tags (\`git fetch --tags\`); a shallow checkout has none.`,
      );
    }
    const workflow = parse(text) as Workflow;
    released.set(key, workflow);
    return workflow;
  };

  it("reads both caller files", () => {
    expect(new Set(localCallers.map((caller) => path.basename(caller.file)))).toEqual(
      new Set(Object.keys(CALLER_FILES).map((file) => `agent-${file}`)),
    );
  });

  it.each(eachCaller(localCallers))("%s: passes no secret the release does not declare", (_name, caller) => {
    const declared = releasedOf(caller).on?.workflow_call?.secrets ?? {};
    const passed = caller.job.secrets === "inherit" ? {} : (caller.job.secrets ?? {});

    expect(Object.keys(passed).filter((name) => !(name in declared))).toEqual([]);
    expect(
      Object.entries(declared)
        .filter(([name, secret]) => secret.required === true && !(name in passed))
        .map(([name]) => name),
    ).toEqual([]);
  });

  it.each(eachCaller(localCallers))("%s: passes no input the release does not declare", (_name, caller) => {
    const declared = releasedOf(caller).on?.workflow_call?.inputs ?? {};
    const passed = caller.job.with ?? {};

    expect(Object.keys(passed).filter((name) => !(name in declared))).toEqual([]);
    expect(
      Object.entries(declared)
        .filter(([name, input]) => input.required === true && input.default === undefined && !(name in passed))
        .map(([name]) => name),
    ).toEqual([]);
  });
});

/**
 * The one input that is a fact about the *caller* rather than about the repo,
 * and the one control the extraction itself put at risk
 * (jeffwlawson/winget-manifest-lint#97).
 */
describe("agent-review tells its caller what it cannot know", () => {
  const caller = (): Job => jobNamed(REVIEW_CALLER, "review");
  const call = () => workflowOf(REVIEW).on?.workflow_call;

  /**
   * `contents: read` on the review job is the invariant that bounds what a
   * wrong review can do (docs/parity.md §10), and since #257 the job that runs
   * the model holds no write scope of any kind. The generic check above holds
   * the caller equal to the widest called job; this is the one set where the
   * *values* are the point. The caller grants the writes the posting job
   * spends, and the review job narrows each of them back to `read`.
   */
  it.each([
    ["the caller grants", REVIEW_CALLER, "write"],
    ["the called job bounds", REVIEW, "read"],
  ])("%s exactly the permissions the job uses", (_half: string, file: string, level: string) => {
    expect((file === REVIEW ? jobOf(file) : caller()).permissions).toEqual({
      // The CI wait reads the commit's workflow runs (#221): a run queued or
      // waiting for approval has no check run yet, so it shows nowhere else.
      actions: "read",
      // The CI wait polls the check-runs API. A public repository serves it
      // without this scope, so every repo in the pilot passed without it and
      // the first private adopter got a 403 that spent the whole wait budget.
      checks: "read",
      // Resolving a thread wants `contents: write` (#133), and only the
      // posting job spends it.
      contents: level,
      // The linked issue, its comments and a PRD's sub-issues (#348). A public
      // repository serves them without this scope, so on a private one every
      // review ran with no criteria and the PRD progress table went stale.
      // Read only, in both halves: nothing in the loop's PR side writes an
      // issue with this token (docs/parity.md §10).
      issues: "read",
      // Installing the runner package, not reading the PR — the one scope here
      // that is about the toolchain rather than about the review.
      packages: "read",
      // The posting job's review, replies, comments and labels; the review
      // job's reads of the same.
      "pull-requests": level,
      // The verdict (#96). A commit status is not a pull-request write, so
      // nothing else covers it. A caller short of it gets no run rather than a
      // review with no verdict on it (#146); what looks like the feature simply
      // being off is a token short for some other reason, since the step that
      // posts the status warns rather than failing. The review job reads the
      // verdicts already posted, to count the fix rounds spent.
      statuses: level,
    });
  });

  /**
   * **The model runs only in a job without write scopes** (#257). Whatever the
   * caller grants, the job whose steps run the review agent declares nothing
   * above `read`, and every job that can write runs no agent.
   */
  it("runs the model only in a job that can write nothing", () => {
    const jobs = Object.entries(workflowOf(REVIEW).jobs);
    // The runner, not a command of its workflow: `review:publish` runs no model.
    const runsModel = (job: Job): boolean =>
      (job.steps ?? []).some((step) => /agent-workflows review(?!:)/.test(step.run ?? ""));
    const writes = (job: Job): boolean => Object.values(job.permissions ?? {}).includes("write");

    expect(jobs.filter(([, job]) => runsModel(job)).map(([id]) => id)).toEqual(["review"]);
    for (const [id, job] of jobs) {
      if (runsModel(job)) expect(writes(job), id).toBe(false);
    }
  });

  /**
   * **And the caller `docs/ADOPTING.md` §4 prints grants the same set**, which
   * is the copy nothing else here can see (#133). `PIN` reads the two caller
   * *sets*; a fenced block in a document is read by no test, and this one sat on
   * `contents: read` through the commit that moved every other copy in the same
   * file. An adopter pastes it, and what a short grant now costs is the whole
   * run rather than the step — so it is held to the reference caller by value,
   * the way the two halves above are held to each other.
   *
   * Scoped to the subsection, and asserted as equality rather than against a
   * table, so the release that adds a scope cannot leave the paste-able copy
   * one behind.
   */
  it("prints that same grant in the caller docs/ADOPTING.md §4 shows", () => {
    const section = fs
      .readFileSync(path.join("docs", "ADOPTING.md"), "utf8")
      .split(/^(?=### )/m)
      .find((part) => part.startsWith("### `agent-review` needs one input more"));
    const snippet = (section ?? "").match(/```yaml\n([\s\S]*?)```/)?.[1];

    expect(snippet, "docs/ADOPTING.md §4 prints no review caller").toBeDefined();
    expect((parse(snippet as string) as Workflow).jobs["review"]?.permissions).toEqual(
      caller().permissions,
    );
  });

  /**
   * The other caller §4 prints, the `fix` sketch under *What a caller looks
   * like*, and the same failure the test above exists for: #348 added
   * `issues: read` to the review snippet and the reference callers, and this
   * one stayed short, so an adopter pasting it got a `startup_failure` on every
   * fix run. Held to the reference `fix` caller by value, for the same reason.
   */
  it("prints the reference fix caller's grant in the sketch docs/ADOPTING.md §4 shows", () => {
    const section = fs
      .readFileSync(path.join("docs", "ADOPTING.md"), "utf8")
      .split(/^(?=### )/m)
      .find((part) => part.startsWith("### What a caller looks like"));
    const snippet = (section ?? "").match(/```yaml\n([\s\S]*?)```/)?.[1];

    expect(snippet, "docs/ADOPTING.md §4 prints no fix caller").toBeDefined();
    expect((parse(snippet as string) as Workflow).jobs["fix"]?.permissions).toEqual(
      jobNamed(REVIEW_CALLER, "fix").permissions,
    );
  });

  it("declares the self-check input, typed and described", () => {
    const input = call()?.inputs?.["self-check"];

    expect(input?.type).toBe("string");
    expect(input?.description ?? "").not.toBe("");
  });

  /**
   * The CI wait polls every check on the head commit and excludes its own, or
   * it waits for itself: 15 of this job's 20 minutes, then a review with
   * degraded evidence — the failure mode jeffwlawson/winget-manifest-lint#48
   * exists to prevent, reintroduced by the extraction.
   *
   * The name changes as a *result* of the extraction. A called workflow's job
   * appears as `<caller job id> / <called job id>`, and nothing inside a called
   * workflow can read its caller's job id. Hence an input — compared as a
   * literal rather than folded into the regex, because a job id is not a regex
   * and `.` in one would quietly match a neighbour.
   *
   * `AGENT_CHECKS` now covers the same name, and the overlap is deliberate
   * rather than dead: that pattern is a heuristic over names nobody declares,
   * and this is the exact answer the caller was made to state. Self-exclusion
   * is the one case with no error to read when it is wrong, so it does not get
   * to depend on a heuristic.
   */
  it("excludes its own check run from the wait, by the name the caller states", () => {
    // Handed to `review:collect-checks` (#421), which compares it as a literal
    // in the one filter every read of the check runs goes through
    // (`tests/review/collect-checks.test.ts`).
    expect(waitStep().env?.["SELF_CHECK"]).toBe("${{ inputs.self-check }}");
    expect(COMMANDS["review:collect-checks"].inputs.SELF_CHECK).toEqual({ required: true });
  });

  /**
   * …and the input is required, because the value is a fact about the *caller*
   * that only the caller knows. A default would be right for a caller that
   * copied this repo's job id and silently wrong — 15 minutes of waiting, no
   * error — for one that did not.
   */
  it("makes the caller state the check-run name it produces", () => {
    expect(call()?.inputs?.["self-check"]?.required).toBe(true);
    expect(call()?.inputs?.["self-check"]?.default).toBeUndefined();
  });

  /**
   * The coupling itself: the name is `<caller job id> / <called job id>`, and
   * both halves are right here to be read. Renaming either job without editing
   * the input is the deadlock above, and nothing at runtime would say so.
   */
  it("passes the name the two job ids actually produce", () => {
    const callerJob = callersOf(REVIEW_CALLER).find((held) => targetOf(held) === REVIEW)?.id;
    const [calledJob] = Object.keys(workflowOf(REVIEW).jobs).filter(
      (id) => !(EXTRA_JOBS[REVIEW] ?? []).includes(id),
    );

    expect(caller().with?.["self-check"]).toBe(`${callerJob} / ${calledJob}`);
  });

  /**
   * …and the second half is knowable from outside this repository, which is a
   * property rather than a coincidence: every reusable half declares one job
   * whose id is its own filename, so `review.yml@v…` is enough to say that the
   * check run ends in `/ review`.
   *
   * `setup/callers.ts` reads it exactly that way — an adopter's caller names
   * the file it calls and nothing else — so `doctor` can rule on *both* halves
   * of their `self-check` and name the whole of the fix. Rename a job here
   * without renaming its file and that advice becomes confidently wrong in
   * somebody else's repository, where no test of theirs could see it.
   */
  it.each(RUNNER_COMMANDS)("%s.yml declares a job of its own name", (command: string) => {
    const file = path.join(WORKFLOW_DIR, `${command}.yml`);
    const jobs = workflowOf(file).jobs;

    // Its declared extras aside: `review / resolve` is a second check run, not
    // a second answer to which one is the review (#133).
    expect(Object.keys(jobs).filter((id) => !(EXTRA_JOBS[file] ?? []).includes(id))).toEqual([
      command,
    ]);
    // And no `name:` on it, which is the other half of the same property:
    // GitHub writes a job's display name into the check run and falls back to
    // the id only where there is none. One added here would rename the second
    // half of every adopter's `self-check` at once, and `doctor` — which
    // composes it from the `uses:` filename, because that is all a caller
    // states — would go on telling them the old one was right.
    expect(jobs[command]?.name).toBeUndefined();
  });
});

/**
 * Implement's gate is `implement:gate` (#490): the partition, the refusals of
 * a closed issue (jeffwlawson/winget-manifest-lint#102), of the shapes it
 * cannot handle (jeffwlawson/winget-manifest-lint#90), of open blockers and
 * of an existing PR, the permission probe, the start comment, the branch's
 * name, the base and the branch's tip. Each refusal's sentence, its order,
 * its labels, and the failed shape query that fails where a failed blocker
 * read goes ahead are executed in `tests/implement/gate.test.ts`. What is
 * held here is the wiring, which no call of the command can see.
 */
describe("agent-implement's gate is `implement:gate`, before any checkout", () => {
  const FILE = IMPLEMENT;
  const gateStep = (): Step | undefined => jobNamed(FILE, "gate").steps?.find((s) => s.id === "gate");
  const copyStep = (): Step | undefined => jobNamed(FILE, "gate").steps?.find((s) => s.id === "state");

  /**
   * The gate job's steps, in order: the Node the command runs on, the
   * command, ungated, the glue handing its decision on as `state`, and the
   * clock. *Preflight*, *Transition labels*, *Compute branch name* and
   * *Record the base* are gone into the command.
   */
  it("is the Node, the command, its glue and the clock, and nothing else", () => {
    const steps = jobNamed(FILE, "gate").steps ?? [];

    expect(steps.map((s) => [s.name, s.id, s.if])).toEqual([
      ["Set up Node for the gate", undefined, undefined],
      // The loop's token, read with and never written with (#903).
      ["Resolve the loop's token", "token", undefined],
      ["Refuse or claim the issue", "gate", undefined],
      ["Hand the gate's decision to the job", "state", "always()"],
      ["Start the agent's clock", "clock", "steps.state.outputs.proceed == 'true'"],
    ]);
    expect(steps[2]?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${PIN.slice(1)} -- agent-workflows implement:gate`,
    );
    expect(stepsOf(FILE).map((s) => s.name)).not.toContain("Transition labels");
  });

  /**
   * Only the command holds a token: the workflow token it reads and writes
   * with, and the same token for the install. No other step of the job names
   * a secret, `gh` or `git`, and the job names no PAT and no App.
   */
  it("hands a token to the command step alone", () => {
    const gate = jobNamed(FILE, "gate");
    const steps = gate.steps ?? [];

    expect(gate.env).toBeUndefined();
    expect(gateStep()?.env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(gateStep()?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    for (const step of steps.filter((s) => s.id !== "gate" && s.id !== "token")) {
      expect(step.run ?? "", step.name).not.toMatch(/\bgh |\bgit |GH_TOKEN|secrets\./);
      expect(JSON.stringify(step.env ?? {}), step.name).not.toMatch(/secrets\./);
      expect(JSON.stringify(step.with ?? {}), step.name).not.toMatch(/secrets\./);
    }
    for (const step of steps.filter((s) => s.id !== "token")) {
      expect(JSON.stringify(step), step.name).not.toMatch(/AGENT_PAT|AGENT_APP|loop-token/);
    }
    // Nothing the gate writes has to start a run, but it reads who approved a
    // staged change with the loop's token (#903), as `merge:gate` reads its
    // labeller's: minted in a step of its own, and a mint that fails leaves
    // the input empty rather than failing the run.
    expect(COMMANDS["implement:gate"].inputs.LOOP_TOKEN).toEqual({ required: false, default: "" });
    expect(gateStep()?.env?.["LOOP_TOKEN"]).toBe("${{ steps.token.outputs.token }}");
    expect(gateStep()?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ steps.token.outputs.source }}");
    expect(steps.find((s) => s.id === "token")?.["continue-on-error"]).toBe(true);
  });

  it("hands the command the issue as the label's event saw it, the base and the run's link", () => {
    expect(gateStep()?.env).toMatchObject({
      ISSUE_NUMBER: "${{ github.event.issue.number }}",
      ISSUE_TITLE: "${{ github.event.issue.title }}",
      ISSUE_STATE: "${{ github.event.issue.state }}",
      BASE_REF: "${{ inputs.default-branch }}",
      GH_REPO: "${{ github.repository }}",
      RUN_URL: "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
      OUTPUT_DIR: "${{ runner.temp }}",
    });
  });

  /**
   * The gate job has no checkout, so Node and the registry are set up for
   * the command alone, as fix's gate job does, and the job is bounded at
   * `packages: read` for the install.
   */
  it("sets up Node for the gate, and installs the package with `packages: read`", () => {
    const steps = jobNamed(FILE, "gate").steps ?? [];
    const node = steps.find((s) => s.name === "Set up Node for the gate");

    expect(node?.uses).toMatch(/^actions\/setup-node@/);
    expect(node?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(jobNamed(FILE, "gate").permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "read",
      packages: "read",
    });
    expect(steps.some((s) => (s.uses ?? "").startsWith("actions/checkout@"))).toBe(false);
  });

  /**
   * The job's outputs keep their names and meanings, so the agent's and the
   * publish jobs read them unchanged: `refused` with its three values,
   * `branch` and `base` from `gate.json`, the new `tip` beside them, and the
   * reason the gate failed with as `failure-reason`.
   */
  it("copies `gate.json` into the job's outputs, with `refused`'s three values", () => {
    expect(COMMANDS["implement:gate"].outputs).toContain("gate.json");
    const run = copyStep()?.run ?? "";
    expect(run).toContain('file="${RUNNER_TEMP}/gate.json"');
    expect(run).toContain('[ -f "$file" ] ||');
    expect(run).toContain(`jq -r 'to_entries[] | "\\(.key)=\\(.value)"' "$file" >> "$GITHUB_OUTPUT"`);
    expect(jobNamed(FILE, "gate").outputs).toEqual({
      refused: "${{ steps.state.outputs.proceed == 'true' && 'false' || steps.state.outputs.proceed == 'false' && 'true' || '' }}",
      branch: "${{ steps.state.outputs.branch }}",
      base: "${{ steps.state.outputs.base }}",
      tip: "${{ steps.state.outputs.tip }}",
      "allow-protected": "${{ steps.state.outputs.allowProtected }}",
      approved: "${{ steps.state.outputs.approved }}",
      started: "${{ steps.clock.outputs.started }}",
      "failure-reason": "${{ steps.state.outputs.failure-reason }}",
    });
  });

  /**
   * A gate that claimed the run and then failed, at the probe or a read after
   * it, wrote its sentence on its own runner: the glue hands it on whole,
   * under a delimiter of its own, and `implement:conclude` posts it where no
   * reason file reached the publish job (`tests/implement/conclude.test.ts`),
   * rather than "It stopped without giving a reason."
   */
  it("hands the gate's reason on to implement:conclude", () => {
    const run = copyStep()?.run ?? "";

    expect(run).toContain('reason="${RUNNER_TEMP}/failure_reason.txt"');
    expect(run).toContain('echo "failure-reason<<${delimiter}"');
    expect(run.indexOf("failure-reason<<")).toBeLessThan(run.indexOf("gate.json"));
    const conclude = stepsOf(FILE).find((s) => s.name === "Conclude the run");
    expect(conclude?.env?.["GATE_REASON"]).toBe("${{ needs.gate.outputs.failure-reason }}");
  });

  /**
   * The same go-ahead across the split: the agent's job runs only where the
   * gate did not refuse, and the publish job's checkout only after the agent's
   * job succeeded, which it cannot have where it never ran.
   */
  const NOT_REFUSED_SPLIT = ["needs.gate.outputs.refused == 'false'", "needs.implement.result == 'success'"];
  const gatedOnGoAhead = (step: Step): void => {
    const condition = conditionOf(FILE, step);
    expect(NOT_REFUSED_SPLIT.some((c) => condition.includes(c)), `${step.name}: ${condition}`).toBe(true);
  };

  it("checks nothing out when it refuses", () => {
    const checkout = stepsOf(FILE).filter((s) => (s.uses ?? "").startsWith("actions/checkout@"));

    expect(checkout).not.toHaveLength(0);
    for (const step of checkout) gatedOnGoAhead(step);
  });

  /**
   * The job-level `if:` saves a runner for the wrong *label*; this saves the
   * expensive half of the run for the wrong *issue*.
   */
  it("installs nothing when it refuses", () => {
    // The gate's own Node is the command's, set up from a version with no
    // cache, and installs nothing of the adopter's, and so is the publish
    // job's, for `implement:publish` (#492).
    const publishNode = (jobNamed(FILE, "publish").steps ?? []).find((s) => s.name === "Set up Node for the package");
    expect(publishNode?.with?.["node-version"]).toBe("24");
    const install = stepsOf(FILE).filter((s) => isInstallStep(s) && s.name !== "Set up Node for the gate" && JSON.stringify(s) !== JSON.stringify(publishNode));

    expect(install).not.toHaveLength(0);
    // In the agent's job, which runs only where the gate did not refuse.
    for (const step of install) expect(conditionOf(FILE, step)).toContain("needs.gate.outputs.refused == 'false'");
  });

  /**
   * Refusing to swallow a failed shape query only helps if the failure reaches
   * the issue. A gate that dies before deciding writes no `proceed`, so
   * `refused` is empty, and `''` is not `'false'`: the publish job, and the
   * conclude step in it, have to run on `!= 'true'`, or the one step that
   * comments the reason is skipped exactly when the reason is a red run
   * nobody is watching. What it then says is `tests/implement/conclude.test.ts`'s.
   */
  it("comments on a gate that fails rather than refuses", () => {
    const conclude = stepsOf(FILE).find((s) => s.name === "Conclude the run");
    const condition = conditionOf(FILE, conclude as Step);

    expect(condition).toContain("needs.gate.outputs.refused != 'true'");
    expect(conclude?.if).toBe("always()");
    expect(conclude?.env?.["REFUSED"]).toBe("${{ needs.gate.outputs.refused }}");
    expect(conclude?.env?.["GATE_RESULT"]).toBe("${{ needs.gate.result }}");
  });
});

/**
 * Implement-prd's gate is `implement-prd:gate` (#498, #499): the partition,
 * the refusals in their order and wording, the PRD branch, the slice choice,
 * the decision table, the links, the probe, the start comments, the note on
 * the approved slice and the slice building in the progress list, executed in
 * `tests/implement-prd/gate.test.ts` and `tests/implement-prd/chain.test.ts`.
 * What is held here is the wiring: the job's steps, which hold a token, the
 * grant the install spends, the hand-over, and the glue that keeps the job's
 * outputs under the names the catch-up, agent and publish jobs read.
 */
describe("agent-implement-prd's gate is `implement-prd:gate`, before any checkout", () => {
  const gateJob = (): Job => jobNamed(PRD, "gate");
  const gateStep = (): Step | undefined => gateJob().steps?.find((s) => s.id === "gate");
  const copyStep = (): Step | undefined => gateJob().steps?.find((s) => s.id === "state");

  /**
   * The Node the command runs on, the command, ungated, the glue, the
   * hand-over and the clock. *Preflight*, *Transition labels*, *Note the
   * approved slice* and *Show the slice building in the progress list* are
   * gone into the command.
   */
  it("is the Node, the command, its glue, the hand-over and the clock", () => {
    const steps = gateJob().steps ?? [];

    expect(steps.map((s) => [s.name, s.id, s.if])).toEqual([
      ["Set up Node for the gate", undefined, undefined],
      // The loop's token, read with and never written with (#928).
      ["Resolve the loop's token", "token", undefined],
      ["Refuse or claim the PRD", "gate", undefined],
      ["Hand the gate's decision to the job", "state", "always()"],
      ["Hand the PRD's snapshot on", undefined, "always() && steps.state.outputs.proceed != 'false'"],
      ["Start the agent's clock", "clock", "steps.state.outputs.proceed == 'true'"],
    ]);
    expect(steps[2]?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${PIN.slice(1)} -- agent-workflows implement-prd:gate`,
    );
    expect(stepsOf(PRD).map((s) => s.name)).not.toContain("Transition labels");
    expect(stepsOf(PRD).map((s) => s.id)).not.toContain("preflight");
    expect(stepsOf(PRD).map((s) => s.id)).not.toContain("approved_note");
    expect(stepsOf(PRD).map((s) => s.name)).not.toContain("Show the slice building in the progress list");
  });

  /**
   * A token only where something writes: the command, with the workflow
   * token it reads and writes with and the same token for the install, and
   * the loop's token, minted in a step of its own, which it reads who
   * approved a staged slice with (#928) and writes nothing with. The job sets
   * none for every step, and names no PAT and no App but in that mint.
   */
  it("hands a token to the command step alone, and the loop's to read an approval with", () => {
    const gate = gateJob();

    expect(gate.env).toBeUndefined();
    expect(gateStep()?.env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(gateStep()?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    for (const step of gate.steps ?? []) {
      if (step.id === "gate" || step.id === "token") continue;
      expect(step.run ?? "", step.name).not.toMatch(/\bgh |\bgit |GH_TOKEN|secrets\./);
      expect(JSON.stringify(step.env ?? {}), step.name).not.toMatch(/secrets\./);
      expect(JSON.stringify(step.with ?? {}), step.name).not.toMatch(/secrets\./);
    }
    for (const step of (gate.steps ?? []).filter((s) => s.id !== "token")) {
      expect(JSON.stringify(step), step.name).not.toMatch(/AGENT_PAT|AGENT_APP|loop-token/);
    }
    expect(COMMANDS["implement-prd:gate"].inputs.LOOP_TOKEN).toEqual({ required: false, default: "" });
    expect(gateStep()?.env?.["LOOP_TOKEN"]).toBe("${{ steps.token.outputs.token }}");
    expect(gateStep()?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ steps.token.outputs.source }}");
    expect((gate.steps ?? []).find((s) => s.id === "token")?.["continue-on-error"]).toBe(true);
  });

  it("hands the command the parent as the label's event saw it, the base and the run's link", () => {
    expect(gateStep()?.env).toMatchObject({
      ISSUE_NUMBER: "${{ github.event.issue.number }}",
      ISSUE_TITLE: "${{ github.event.issue.title }}",
      ISSUE_STATE: "${{ github.event.issue.state }}",
      BASE_REF: "${{ inputs.default-branch }}",
      GH_REPO: "${{ github.repository }}",
      RUN_URL: "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
      OUTPUT_DIR: "${{ runner.temp }}",
    });
  });

  /** No checkout, so Node and the registry are set up for the command alone, and the job is bounded at `packages: read`. */
  it("sets up Node for the gate, and installs the package with `packages: read`", () => {
    const node = (gateJob().steps ?? []).find((s) => s.name === "Set up Node for the gate");

    expect(node?.uses).toMatch(/^actions\/setup-node@/);
    expect(node?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(gateJob().permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "write",
      statuses: "read",
      packages: "read",
    });
    expect((gateJob().steps ?? []).some((s) => (s.uses ?? "").startsWith("actions/checkout@"))).toBe(false);
  });

  /**
   * The snapshot, the one file of the gate's the publish job's two commands
   * read; its reason goes on as an output (#505), and the lists the building
   * row replaced are retired, since conclude renders the row from the branch.
   */
  it("hands the publish job the files the gate writes that the publish job reads", () => {
    const upload = (gateJob().steps ?? []).find((s) => s.name === "Hand the PRD's snapshot on");

    expect(upload?.with?.["name"]).toBe("agent-implement-prd-gate");
    expect(upload?.with?.["if-no-files-found"]).toBe("ignore");
    expectHandsOver(upload, COMMANDS["implement-prd:conclude"].inputs.GATE_DIR);
    expect(Object.keys(COMMANDS["implement-prd:publish"].inputs.GATE_DIR.files)).toEqual(Object.keys(COMMANDS["implement-prd:conclude"].inputs.GATE_DIR.files));
    expect(COMMANDS["implement-prd:gate"].outputs).not.toContain("progress_unbuilt.md");
    expect(stepsOf(PRD).find((s) => s.name === "Fetch what the gate handed over")?.with?.["name"]).toBe("agent-implement-prd-gate");
  });

  /** The job's outputs keep their names and meanings, `refused` with its three values, beside the new `prd_tip`. */
  it("keeps the job's outputs under the names the later jobs read", () => {
    const state = (name: string): string => `\${{ steps.state.outputs.${name} }}`;

    expect(gateJob().outputs).toEqual({
      refused: "${{ steps.state.outputs.proceed == 'true' && 'false' || steps.state.outputs.proceed == 'false' && 'true' || '' }}",
      prd_branch: state("prd_branch"),
      prd_branch_exists: state("prd_branch_exists"),
      prd_tip: state("prd_tip"),
      prd_pr: state("prd_pr"),
      landed: state("landed"),
      sub: state("sub"),
      sub_k: state("sub_k"),
      sub_title: state("sub_title"),
      subs: state("subs"),
      build: state("build"),
      finishing: state("finishing"),
      "allow-protected": state("allow_protected"),
      approved: state("approved"),
      started: "${{ steps.clock.outputs.started }}",
      "failure-reason": state("failure-reason"),
    });
  });

  /** The glue, executed over what the gate writes: each fact under its old name, and nothing where it decided nothing. */
  describe.skipIf(!["bash", "jq"].every((command) => {
    try {
      execFileSync("sh", ["-c", `command -v ${command}`], { timeout: SUBPROCESS_TIMEOUT });
      return true;
    } catch {
      return false;
    }
  }))("the glue, executed", () => {
    const glue = (files: Readonly<Record<string, string>>): string => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "prd-gate-glue-"));
      const output = path.join(temp, "output");
      fs.writeFileSync(output, "");
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(temp, name), text);
      execFileSync("bash", ["-e", "-c", copyStep()?.run ?? ""], {
        timeout: SUBPROCESS_TIMEOUT,
        env: { PATH: process.env["PATH"] ?? "", RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
      });
      return fs.readFileSync(output, "utf8");
    };

    it("copies a build's facts and the slice's title, and not the approved slice, which the gate notes itself", () => {
      const out = glue({
        "gate.json": JSON.stringify({
          proceed: "true",
          allowProtected: "true",
          decision: "build",
          prdBranch: "agent/prd-171-a",
          prdBranchExists: true,
          prdTip: "abc",
          prdPr: 201,
          landed: 1,
          total: 3,
          slice: { number: 173, position: 2, title: "Slice $(two) `x`" },
          approved: { number: 172, sha: "def", review: "https://r" },
        }),
      });

      expect(out).toMatch(/^proceed=true\nallow_protected=true\nbuild=true\nfinishing=false\nprd_branch=agent\/prd-171-a\nprd_branch_exists=true\nprd_tip=abc\nprd_pr=201\nlanded=1\nsubs=3\nsub=173\nsub_k=2\nsub_title<<TITLE_\S+\nSlice \$\(two\) `x`\nTITLE_\S+\n$/);
    });

    /** #928: the staged slice a person approved, under the name the later jobs read. */
    it("copies the approved staged slice", () => {
      const out = glue({ "gate.json": JSON.stringify({ proceed: "true", allowProtected: "true", decision: "build", approvedChange: "f".repeat(40) }) });

      expect(out).toBe(`proceed=true\nallow_protected=true\napproved=${"f".repeat(40)}\nbuild=true\nfinishing=false\n`);
    });

    it("copies a finishing run's, with no slice and an empty tip kept", () => {
      const out = glue({
        "gate.json": JSON.stringify({ proceed: "true", decision: "finishing", prdBranch: "b", prdBranchExists: false, prdTip: "", landed: 3, total: 3 }),
      });

      expect(out).toBe("proceed=true\nbuild=false\nfinishing=true\nprd_branch=b\nprd_branch_exists=false\nprd_tip=\nlanded=3\nsubs=3\n");
    });

    it("copies a refusal's `proceed` alone, and nothing where the gate decided nothing", () => {
      expect(glue({ "gate.json": JSON.stringify({ proceed: "false" }) })).toBe("proceed=false\n");
      expect(glue({ "gate.json": "{}" })).toBe("");
      expect(glue({})).toBe("");
    });

    /** A gate that failed after claiming the run names its reason, for the failure comment. */
    it("hands on the reason the gate failed with, whole", () => {
      const out = glue({ "failure_reason.txt": "Couldn't add it.\nSecond line.\n", "gate.json": JSON.stringify({ proceed: "true" }) });

      expect(out).toMatch(/^failure-reason<<(REASON_\S+)\nCouldn't add it\.\nSecond line\.\n\1\nproceed=true\n$/);
    });
  });
});

/**
 * Implement-prd's catch-up is `implement-prd:catch-up` (#500): the PRD branch
 * prepared, the default branch merged in with the `Agent-Catch-Up` trailer,
 * the park on a conflict and the leased push, executed against a real
 * repository in `tests/implement-prd/catch-up.test.ts`. What is held here is
 * the wiring, and the job graph that stands every later job down on a park,
 * carried over from the retired `tests/default-branch-merge-step.test.ts`.
 */
describe("agent-implement-prd's catch-up is `implement-prd:catch-up`, after the mint and the checkout", () => {
  const job = (): Job => jobNamed(PRD, "catch_up");
  const steps = (): readonly Step[] => job().steps ?? [];
  const commandStep = (): Step | undefined => steps().find((s) => s.id === "catch_up");
  const copyStep = (): Step | undefined => steps().find((s) => s.id === "state");

  /** *Prepare the PRD branch*, *Merge the default branch into the PRD branch* and *Record the PRD branch's tip* are gone into the command. */
  it("is the mint, the checkout, the Node, the command, its glue and the reason's hand-over", () => {
    expect(steps().map((s) => [s.name, s.id, s.if])).toEqual([
      ["Resolve the loop's token", "token", undefined],
      ["Checkout the base branch", undefined, undefined],
      ["Set up Node for the package", undefined, undefined],
      ["Catch the PRD branch up", "catch_up", undefined],
      ["Hand the catch-up's result to the job", "state", undefined],
      ["Hand the reason on", undefined, "failure()"],
    ]);
    expect(commandStep()?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${PIN.slice(1)} -- agent-workflows implement-prd:catch-up`,
    );
    expect(commandStep()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(steps().map((s) => s.name)).not.toContain("Merge the default branch into the PRD branch");
    expect(steps().map((s) => s.name)).not.toContain("Record the PRD branch's tip");
    expect(steps().map((s) => s.id)).not.toContain("prepare");
  });

  /**
   * The push token reaches the command step and no other, and so does the
   * workflow token: the job sets neither for every step, and no step but
   * the command runs `git` or `gh`.
   */
  it("hands the push token, and every other, to the command step alone", () => {
    const LOOP = "${{ steps.token.outputs.token }}";

    expect(JSON.stringify(job().env ?? {})).not.toMatch(/secrets\.|steps\./);
    expect(commandStep()?.env).toMatchObject({
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      LOOP_TOKEN: LOOP,
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
    });
    for (const step of steps()) {
      if (step.id === "catch_up" || step.id === "token") continue;
      expect(step.run ?? "", step.name).not.toMatch(/\bgh |\bgit |GH_TOKEN|secrets\./);
      expect(JSON.stringify(step.env ?? {}), step.name).not.toMatch(/secrets\.|steps\.token/);
      expect(JSON.stringify(step.with ?? {}), step.name).not.toMatch(/secrets\.|steps\.token/);
    }
    expect(COMMANDS["implement-prd:catch-up"].inputs).toHaveProperty("LOOP_TOKEN");
  });

  /** The gate's facts, never a file: the branch, the tip the push is leased on, the PRD PR a park names, and the slice. */
  it("hands the command the gate's branch, tip, PRD PR and slice, and the checkout", () => {
    expect(job().env).toEqual({
      ISSUE_NUMBER: "${{ github.event.issue.number }}",
      BASE_REF: "${{ inputs.default-branch }}",
      GH_REPO: "${{ github.repository }}",
    });
    expect(commandStep()?.env).toMatchObject({
      PRD_BRANCH: "${{ needs.gate.outputs.prd_branch }}",
      PRD_TIP: "${{ needs.gate.outputs.prd_tip }}",
      PRD_PR: "${{ needs.gate.outputs.prd_pr }}",
      SUB: "${{ needs.gate.outputs.sub }}",
      CHECKOUT: "${{ github.workspace }}",
      OUTPUT_DIR: "${{ runner.temp }}",
    });
  });

  it("checks the base out with no credential, sets up Node, and installs the package with `packages: read`", () => {
    const checkout = steps().find((s) => (s.uses ?? "").startsWith("actions/checkout@"));
    const node = steps().find((s) => s.name === "Set up Node for the package");

    expect(checkout?.with).toEqual({ ref: "${{ inputs.default-branch }}", "fetch-depth": 0, "persist-credentials": false });
    expect(node?.uses).toMatch(/^actions\/setup-node@/);
    expect(node?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(job().permissions).toEqual({ contents: "write", issues: "write", packages: "read" });
  });

  /** The reason file, declared by the command, and nothing else, handed to the publish job. */
  it("hands the publish job only the reason the command writes", () => {
    const upload = steps().find((s) => s.name === "Hand the reason on");

    expect(upload?.with?.["name"]).toBe("agent-implement-prd-catch-up");
    expectHandsOver(upload, { required: true, producer: "implement-prd:catch-up", files: { "failure_reason.txt": "sometimes" } });
    expect(COMMANDS["implement-prd:catch-up"].outputs).toContain("failure_reason.txt");
    expect(stepsOf(PRD).find((s) => s.name === "Fetch what the catch-up handed over")?.with?.["name"]).toBe("agent-implement-prd-catch-up");
  });

  /** `parked`, `merged` and `head` keep their names and meanings: conclude's `MERGED`, and the agent's and publish jobs' `BASE_SHA`. */
  it("keeps the job's outputs under the names the later jobs read", () => {
    expect(job().outputs).toEqual({
      parked: "${{ steps.state.outputs.parked }}",
      merged: "${{ steps.state.outputs.merged }}",
      head: "${{ steps.state.outputs.head }}",
    });
    expect(jobNamed(PRD, "publish").steps?.find((s) => s.name === "Conclude the run")?.env?.["MERGED"]).toBe("${{ needs.catch_up.outputs.merged }}");
  });

  /**
   * Every job that builds, pushes or asks for a review stands down on a park:
   * the agent's job runs only where the catch-up did not park, and the
   * publish job's steps that act on a build need the agent's job to have
   * succeeded, which a job that never ran did not.
   */
  it("stands the agent's job, and every publish step that acts on a build, down on a park", () => {
    const agent = jobNamed(PRD, "implement-prd");
    const publish = jobNamed(PRD, "publish").steps ?? [];

    expect(job().needs).toBe("gate");
    expect(agent.needs).toEqual(["gate", "catch_up"]);
    expect(agent.if).toContain("needs.catch_up.outputs.parked != 'true'");
    // The one publish step that acts on a build: `implement-prd:publish`,
    // which opens the PRD PR and asks for its review too.
    expect(publish.find((s) => s.id === "publish")?.if).toContain("needs.implement-prd.result == 'success'");
  });

  /** The glue, executed over what the command writes: each fact under its old name, and nothing where it wrote nothing. */
  describe.skipIf(!["bash", "jq"].every((command) => {
    try {
      execFileSync("sh", ["-c", `command -v ${command}`], { timeout: SUBPROCESS_TIMEOUT });
      return true;
    } catch {
      return false;
    }
  }))("the glue, executed", () => {
    const glue = (files: Readonly<Record<string, string>>): string => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "prd-catch-up-glue-"));
      const output = path.join(temp, "output");
      fs.writeFileSync(output, "");
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(temp, name), text);
      execFileSync("bash", ["-e", "-c", copyStep()?.run ?? ""], {
        timeout: SUBPROCESS_TIMEOUT,
        env: { PATH: process.env["PATH"] ?? "", RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
      });
      return fs.readFileSync(output, "utf8");
    };

    it("copies a pushed merge, a branch merging nothing, and a park", () => {
      expect(glue({ "catch-up.json": JSON.stringify({ parked: false, merged: "abc", head: "abc" }) })).toBe("parked=false\nmerged=abc\nhead=abc\n");
      expect(glue({ "catch-up.json": JSON.stringify({ parked: false, head: "def" }) })).toBe("parked=false\nhead=def\n");
      expect(glue({ "catch-up.json": JSON.stringify({ parked: true }) })).toBe("parked=true\n");
      expect(glue({})).toBe("");
    });
  });
});

/**
 * Implement's agent job (#491): one early install, before *Install
 * dependencies*, and its two shell steps around the agent become
 * `implement:prepare`, run from it with the job's read token (#270), and
 * `implement:bundle`, run from it with no token, and
 * the runner runs the install's binary by its path. What each command does
 * is held in `tests/implement/prepare.test.ts` and
 * `tests/implement/bundle.test.ts`; what is held here is what the YAML owns:
 * the job's steps, where the token is, what each command is handed, and the
 * hand-over.
 */
describe("implement's agent job runs implement:prepare and implement:bundle from one early install", () => {
  const job = (): Job => jobNamed(IMPLEMENT, "implement");
  const steps = (): readonly Step[] => job().steps ?? [];
  const index = (name: string): number => {
    const at = steps().findIndex((s) => s.name === name);
    expect(at, `implement's agent job has no \`${name}\` step`).toBeGreaterThan(-1);
    return at;
  };
  const step = (name: string): Step | undefined => steps()[index(name)];
  const VERSION = PIN.slice(1);
  const COMMAND = (name: string): string =>
    `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows ${name}`;

  /** Each step, by name, and what its `run:` is, where it has one. */
  it("is exactly these steps, each a command, the install, the runner, glue or Actions' own", () => {
    const want: readonly (readonly [string, string | undefined])[] = [
      ["Checkout the base branch", undefined],
      ["Set up Node for the package", undefined],
      ["Keep the package's registry to the package's steps", "glue"],
      ["Install the package", `npm install --prefix "$RUNNER_TEMP" --no-save @jeffwlawson/agent-workflows@${VERSION}`],
      ["Create branch", COMMAND("implement:prepare")],
      ["Look for a mise.toml", "glue"],
      ["Install the toolchain from mise.toml", undefined],
      ["Setup Node.js", undefined],
      ["Install dependencies", "adopter"],
      ["Install Claude Code", "adopter"],
      ["Authenticate to GitHub Packages", undefined],
      ["Drop sudo", "glue"],
      ["Run implementation agent", '"$RUNNER_TEMP/node_modules/.bin/agent-workflows" implement'],
      ["Redact the session transcript", "glue"],
      ["Upload the session transcript", undefined],
      ["Summarise the agent's usage", "glue"],
      ["Bundle the branch", COMMAND("implement:bundle")],
      ["Hand the branch to the publish job", undefined],
      ["Measure how the agent's job ended", "glue"],
    ];

    expect(steps().map((s) => s.name)).toEqual(want.map(([name]) => name));
    for (const [i, [name, run]] of want.entries()) {
      const got = steps()[i]?.run;
      if (run === undefined) expect(got, name).toBeUndefined();
      else if (run === "glue" || run === "adopter") expect(got, name).toBeDefined();
      else expect(got, name).toBe(run);
    }
    const shell = steps().map((s) => s.run ?? "").join("\n");
    expect(shell).not.toMatch(/\bgit (checkout|config|bundle)/);
  });

  /**
   * **No step after *Install dependencies* holds a registry token**: the
   * install is the job's one step handed it, the runner included, which runs
   * the install's binary by its path.
   */
  it("hands the registry token to the install alone, before Install dependencies", () => {
    const install = index("Install the package");

    expect(step("Install the package")?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(step("Install the package")?.env).toEqual({
      NPM_CONFIG_USERCONFIG: "${{ steps.npmrc.outputs.userconfig }}",
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
    });
    expect(index("Keep the package's registry to the package's steps")).toBe(install - 1);
    expect(index("Set up Node for the package")).toBe(install - 2);
    expect(step("Set up Node for the package")?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(install).toBeLessThan(index("Install dependencies"));
    expect(job().env ?? {}).not.toHaveProperty("NODE_AUTH_TOKEN");
    expect(steps().filter((s) => s.env?.["NODE_AUTH_TOKEN"] !== undefined).map((s) => s.name)).toEqual(["Install the package"]);
    expect(JSON.stringify(job())).not.toMatch(/AGENT_PAT|AGENT_APP_|loop-token/);
  });

  /**
   * After the base checkout, from the install, before anything of the
   * adopter's runs, and handed the gate's base commit, never the base
   * branch's tip: the agent builds on the base the publish job checks
   * against. With the job's read token, which it fetches the rescue with
   * (#270), and which meets nothing of the adopter's this early.
   */
  it("creates the branch with implement:prepare at the gate's base commit, before the adopter's code, with the job's read token", () => {
    const prepare = step("Create branch");
    const env = { ...job().env, ...prepare?.env };

    expect(index("Create branch")).toBe(index("Install the package") + 1);
    expect(index("Create branch")).toBeLessThan(index("Setup Node.js"));
    expect(prepare?.if).toBeUndefined();
    expect(prepare?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(prepare?.env).toEqual({
      NPM_CONFIG_USERCONFIG: "${{ steps.npmrc.outputs.userconfig }}",
      OUTPUT_DIR: "${{ runner.temp }}/prepare",
      CHECKOUT: "${{ github.workspace }}",
      BRANCH: "${{ needs.gate.outputs.branch }}",
      BASE_SHA: "${{ needs.gate.outputs.base }}",
    });
    expect(env["BASE_REF"]).toBe("${{ inputs.default-branch }}");
    expect(env["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(job().permissions).toEqual({ contents: "read", issues: "read", packages: "read" });
    for (const name of Object.keys(COMMANDS["implement:prepare"].inputs)) expect(env, name).toHaveProperty(name);
    const set = Object.keys(prepare?.env ?? {}).filter((name) => name !== "NPM_CONFIG_USERCONFIG");
    for (const name of set) expect(COMMANDS["implement:prepare"].inputs, name).toHaveProperty(name);
    expect(COMMANDS["implement:prepare"].inputs).toHaveProperty("RESCUE_REF");
    expect(JSON.stringify(prepare)).not.toMatch(/NODE_AUTH_TOKEN|LOOP_TOKEN/);
  });

  /**
   * However the runner ended (#270), so a stopped run hands its commits over
   * for the rescue: after it and the transcript, with the gate's base commit
   * its prerequisite, and no token.
   */
  it("bundles the branch with implement:bundle however the agent ended, ahead of the gate's base commit, with no token", () => {
    const bundle = step("Bundle the branch");
    const env = { ...job().env, ...bundle?.env };
    const runner = steps().findIndex((s) => subcommandRun(s) === "implement");

    expect(bundle?.if).toBe("always()");
    expect(index("Bundle the branch")).toBeGreaterThan(runner);
    expect(index("Bundle the branch")).toBeGreaterThan(index("Upload the session transcript"));
    expect(index("Bundle the branch")).toBe(index("Hand the branch to the publish job") - 1);
    expect(index("Measure how the agent's job ended")).toBe(steps().length - 1);
    // How the bundle step ended, set by Actions rather than the agent, so a
    // bundle stopped before it wrote anything is not read as no commits (#270).
    expect(bundle?.id).toBe("bundle");
    expect(job().outputs).toEqual({ "timed-out": "${{ steps.outcome.outputs.timed-out }}", bundled: "${{ steps.bundle.outcome }}" });
    expect(bundle?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(bundle?.env).toMatchObject({
      NPM_CONFIG_USERCONFIG: "${{ steps.npmrc.outputs.userconfig }}",
      GH_TOKEN: "",
      OUTPUT_DIR: "${{ runner.temp }}/bundle",
      CHECKOUT: "${{ github.workspace }}",
      BRANCH: "${{ needs.gate.outputs.branch }}",
      BASE_SHA: "${{ needs.gate.outputs.base }}",
    });
    for (const name of Object.keys(COMMANDS["implement:bundle"].inputs)) expect(env, name).toHaveProperty(name);
    const set = Object.keys(bundle?.env ?? {}).filter((name) => name !== "NPM_CONFIG_USERCONFIG" && name !== "GH_TOKEN");
    for (const name of set) expect(COMMANDS["implement:bundle"].inputs, name).toHaveProperty(name);
    expect(COMMANDS["implement:bundle"].inputs).not.toHaveProperty("GH_TOKEN");
    expect(JSON.stringify(bundle)).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|LOOP_TOKEN/);
  });

  /**
   * The artifact carries the runner's declared files at `runner.temp`,
   * `implement:prepare`'s under `prepare/` and `implement:bundle`'s under
   * `bundle/`, each set read off its declaration.
   */
  it("hands over exactly the runner's, implement:prepare's and implement:bundle's declared files", () => {
    const declared = (producer: string, outputs: readonly string[]): DirectoryInput => ({
      required: true,
      producer,
      files: Object.fromEntries(outputs.map((file) => [file, "sometimes" as const])),
    });

    expectHandsOver(step("Hand the branch to the publish job"), declared("implement", handedOver("implement")), {
      prepare: declared("implement:prepare", COMMANDS["implement:prepare"].outputs),
      bundle: declared("implement:bundle", COMMANDS["implement:bundle"].outputs),
    });
    expect(step("Hand the branch to the publish job")?.if).toBe("always()");
  });

  /** The publish job reads the bundle where the download puts it. */
  it("has the publish job push the bundle from where the download puts it", () => {
    const publish = jobNamed(IMPLEMENT, "publish").steps ?? [];

    expect(publish.find((s) => s.name === "Fetch what the agent handed over")?.with?.["path"]).toBe("${{ runner.temp }}/agent-implement");
    expect(publish.find((s) => s.id === "publish")?.env?.["BUNDLE_DIR"]).toBe("${{ runner.temp }}/agent-implement/bundle");
  });

  /**
   * Its last step measures whether the job ran out of time, as fix's and
   * update-branch's do, for `implement:conclude`.
   */
  it("measures how the job ended in its last step, however it ended", () => {
    const outcome = steps().at(-1);

    expect(outcome?.id).toBe("outcome");
    expect(outcome?.if).toBe("always()");
    expect(outcome?.env).toEqual({
      GH_TOKEN: "",
      JOB_STATUS: "${{ job.status }}",
      JOB_STARTED: "${{ needs.gate.outputs.started }}",
      TIMEOUT_MINUTES: "${{ vars.AGENT_TIMEOUT_MINUTES || '30' }}",
    });
    expect(outcome?.run).toBe(jobNamed(path.join(WORKFLOW_DIR, "fix.yml"), "fix").steps?.at(-1)?.run);
    // Beside how the bundle step ended (#270), which the bundle's test holds.
    expect(job().outputs).toMatchObject({ "timed-out": "${{ steps.outcome.outputs.timed-out }}" });
  });
});

/**
 * Implement-prd's agent job (#501): one early install, before *Install
 * dependencies*, as implement's agent job has, and its two shell steps around
 * the agent become `implement-prd:prepare` and `implement-prd:bundle`, run
 * from it by its path, as the runner is. *Mark the slice's commits* is gone
 * from it: `implement-prd:publish` marks the slice's commits (#502). What
 * each command does is held in `tests/implement-prd/prepare.test.ts` and
 * `tests/implement-prd/bundle.test.ts`; what is held here is what the YAML
 * owns: the job's steps, where the tokens are, what each command is handed,
 * and the hand-over.
 */
describe("implement-prd's agent job runs implement-prd:prepare and implement-prd:bundle from one early install", () => {
  const job = (): Job => jobNamed(PRD, "implement-prd");
  const steps = (): readonly Step[] => job().steps ?? [];
  const index = (name: string): number => {
    const at = steps().findIndex((s) => s.name === name);
    expect(at, `implement-prd's agent job has no \`${name}\` step`).toBeGreaterThan(-1);
    return at;
  };
  const step = (name: string): Step | undefined => steps()[index(name)];
  const VERSION = PIN.slice(1);
  const BY_PATH = (name: string): string => `"$RUNNER_TEMP/node_modules/.bin/agent-workflows" ${name}`;

  /** Each step, by name, and what its `run:` is, where it has one. */
  it("is exactly these steps, each a command, the install, the runner, glue or Actions' own", () => {
    const want: readonly (readonly [string, string | undefined])[] = [
      ["Checkout the base branch", undefined],
      ["Set up Node for the package", undefined],
      ["Keep the package's registry to the package's steps", "glue"],
      ["Install the package", `npm install --prefix "$RUNNER_TEMP" --no-save @jeffwlawson/agent-workflows@${VERSION}`],
      ["Prepare the PRD branch", BY_PATH("implement-prd:prepare")],
      ["Look for a mise.toml", "glue"],
      ["Install the toolchain from mise.toml", undefined],
      ["Setup Node.js", undefined],
      ["Install dependencies", "adopter"],
      ["Install Claude Code", "adopter"],
      ["Authenticate to GitHub Packages", undefined],
      ["Drop sudo", "glue"],
      ["Run implementation agent", BY_PATH("implement-prd")],
      ["Redact the session transcript", "glue"],
      ["Upload the session transcript", undefined],
      ["Summarise the agent's usage", "glue"],
      ["Bundle the branch", BY_PATH("implement-prd:bundle")],
      ["Hand the branch to the publish job", undefined],
      ["Measure how the agent's job ended", "glue"],
    ];

    expect(steps().map((s) => s.name)).toEqual(want.map(([name]) => name));
    for (const [i, [name, run]] of want.entries()) {
      const got = steps()[i]?.run;
      if (run === undefined) expect(got, name).toBeUndefined();
      else if (run === "glue" || run === "adopter") expect(got, name).toBeDefined();
      else expect(got, name).toBe(run);
    }
    const shell = steps().map((s) => s.run ?? "").join("\n");
    expect(shell).not.toMatch(/\bgit (checkout|config|bundle|fetch|ls-remote)/);
    expect(shell).not.toContain("npm exec");
  });

  /**
   * **No step after *Install dependencies* holds a registry token**: the
   * install is the job's one step handed it, and the runner and both
   * commands run the install's binary by its path.
   */
  it("hands the registry token to the install alone, before Install dependencies", () => {
    const install = index("Install the package");

    expect(step("Install the package")?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(step("Install the package")?.env).toEqual({
      NPM_CONFIG_USERCONFIG: "${{ steps.npmrc.outputs.userconfig }}",
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
    });
    expect(index("Keep the package's registry to the package's steps")).toBe(install - 1);
    expect(index("Set up Node for the package")).toBe(install - 2);
    expect(step("Set up Node for the package")?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(install).toBeLessThan(index("Install dependencies"));
    expect(job().env ?? {}).not.toHaveProperty("NODE_AUTH_TOKEN");
    expect(steps().filter((s) => s.env?.["NODE_AUTH_TOKEN"] !== undefined).map((s) => s.name)).toEqual(["Install the package"]);
    for (const later of steps().slice(index("Install dependencies") + 1)) {
      expect(JSON.stringify(later), later.name).not.toMatch(/NODE_AUTH_TOKEN|NPM_CONFIG_USERCONFIG/);
    }
    expect(JSON.stringify(job())).not.toMatch(/AGENT_PAT|AGENT_APP_|loop-token/);
  });

  /**
   * After the install, before anything of the adopter's runs, with the job's
   * read-only `GH_TOKEN`, and handed the gate's and the catch-up's facts,
   * never this job's: the PRD branch is checked out at the tip the catch-up
   * left.
   */
  it("prepares the PRD branch with implement-prd:prepare at the catch-up's tip, before the adopter's code", () => {
    const prepare = step("Prepare the PRD branch");
    const env = { ...job().env, ...prepare?.env };

    expect(index("Prepare the PRD branch")).toBe(index("Install the package") + 1);
    expect(index("Prepare the PRD branch")).toBeLessThan(index("Setup Node.js"));
    expect(prepare?.if).toBeUndefined();
    expect(prepare?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(prepare?.env).toEqual({
      OUTPUT_DIR: "${{ runner.temp }}/prepare",
      CHECKOUT: "${{ github.workspace }}",
      PRD_BRANCH: "${{ needs.gate.outputs.prd_branch }}",
      PRD_TIP: "${{ needs.gate.outputs.prd_tip }}",
      BASE_SHA: "${{ needs.catch_up.outputs.head }}",
      SUB: "${{ needs.gate.outputs.sub }}",
    });
    expect(env["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(env["RESCUE_REF"]).toBe("refs/agent-rescue/prd-${{ github.event.issue.number }}");
    for (const name of Object.keys(COMMANDS["implement-prd:prepare"].inputs)) expect(env, name).toHaveProperty(name);
    for (const name of Object.keys(prepare?.env ?? {})) expect(COMMANDS["implement-prd:prepare"].inputs, name).toHaveProperty(name);
    expect(JSON.stringify(prepare)).not.toMatch(/needs\.implement-prd|steps\./);
  });

  /** However the agent ended, after the transcript, with the catch-up's tip its prerequisite, and no token. */
  it("bundles the branch with implement-prd:bundle however the job ended, ahead of the catch-up's tip, with no token", () => {
    const bundle = step("Bundle the branch");
    const env = { ...job().env, ...bundle?.env };
    const runner = steps().findIndex((s) => subcommandRun(s) === "implement-prd");

    expect(bundle?.if).toBe("always()");
    expect(index("Bundle the branch")).toBeGreaterThan(runner);
    expect(index("Bundle the branch")).toBe(index("Summarise the agent's usage") + 1);
    expect(index("Bundle the branch")).toBe(index("Hand the branch to the publish job") - 1);
    expect(bundle?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(bundle?.env).toEqual({
      GH_TOKEN: "",
      OUTPUT_DIR: "${{ runner.temp }}/bundle",
      CHECKOUT: "${{ github.workspace }}",
      PRD_BRANCH: "${{ needs.gate.outputs.prd_branch }}",
      BASE_SHA: "${{ needs.catch_up.outputs.head }}",
    });
    for (const name of Object.keys(COMMANDS["implement-prd:bundle"].inputs)) expect(env, name).toHaveProperty(name);
    expect(COMMANDS["implement-prd:bundle"].inputs).not.toHaveProperty("GH_TOKEN");
    expect(JSON.stringify(bundle)).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|LOOP_TOKEN/);
  });

  /**
   * The artifact carries the runner's declared files at `runner.temp`,
   * `implement-prd:prepare`'s under `prepare/` and `implement-prd:bundle`'s
   * under `bundle/`, each set read off its declaration.
   */
  it("hands over exactly the runner's, implement-prd:prepare's and implement-prd:bundle's declared files", () => {
    const declared = (producer: string, outputs: readonly string[]): DirectoryInput => ({
      required: true,
      producer,
      files: Object.fromEntries(outputs.map((file) => [file, "sometimes" as const])),
    });

    expectHandsOver(step("Hand the branch to the publish job"), declared("implement-prd", handedOver("implement-prd")), {
      prepare: declared("implement-prd:prepare", COMMANDS["implement-prd:prepare"].outputs),
      bundle: declared("implement-prd:bundle", COMMANDS["implement-prd:bundle"].outputs),
    });
    expect(step("Hand the branch to the publish job")?.if).toBe("always()");
  });

  /**
   * The publish job reads each producer's files where the download puts
   * them: the agent's artifact in a directory of its own, the runner's at its
   * top and the two commands' under `prepare/` and `bundle/`, so the mint's
   * reason file, at `runner.temp`, is never read as one of theirs.
   */
  it("has the publish job read the bundle and every reason file from where the download puts them", () => {
    const publish = jobNamed(PRD, "publish").steps ?? [];
    const at = "${{ runner.temp }}/agent-implement-prd";

    expect(publish.find((s) => s.name === "Fetch what the agent handed over")?.with?.["path"]).toBe(at);
    expect(publish.find((s) => s.id === "publish")?.env?.["BUNDLE_DIR"]).toBe(`${at}/bundle`);
    expect(publish.find((s) => s.name === "Conclude the run")?.env).toMatchObject({
      IMPLEMENT_PRD_DIR: at,
      PREPARE_DIR: `${at}/prepare`,
      BUNDLE_DIR: `${at}/bundle`,
    });
  });
});

/**
 * Implement-prd's push is `implement-prd:publish` (#502): the bundle checked,
 * the slice's commits marked with the `Agent-Slice` trailer, the marked head
 * pushed leased on the catch-up's tip, and the rescue ref deleted, which
 * `tests/implement-prd/publish.test.ts` holds against a real repository. The
 * mark moves out of the agent's job with it (#410). Every ending after it is
 * `implement-prd:conclude` (#505), which `tests/implement-prd/conclude.test.ts`
 * holds. What is held here is what the YAML owns: the job's steps, where each
 * command sits, what each is handed, and the write logs.
 */
describe("implement-prd's publish job marks and pushes the slice, and asks for its review, with implement-prd:publish", () => {
  const job = (): Job => jobNamed(PRD, "publish");
  const steps = (): readonly Step[] => job().steps ?? [];
  const index = (name: string): number => {
    const at = steps().findIndex((s) => s.name === name);
    expect(at, `implement-prd's publish job has no \`${name}\` step`).toBeGreaterThan(-1);
    return at;
  };
  const step = (name: string): Step | undefined => steps()[index(name)];

  /**
   * Only Actions-only steps, and the two commands (#505): the downloads, the
   * mint, the checkout and the Node setup, wherever the gate claimed the run
   * (the Node setup on every ending, since conclude reports a gate that never
   * decided too), publish, conclude `always()`, and the write logs' upload.
   * No inline shell at all.
   */
  it("is exactly these steps: the downloads, the mint, the checkout and Node, the two commands and the write logs", () => {
    expect(steps().map((s) => [s.name, s.id, s.if])).toEqual([
      ["Fetch what the agent handed over", "fetch", "always() && needs.gate.outputs.build == 'true' && needs.gate.outputs.approved == ''"],
      ["Fetch what the catch-up handed over", undefined, "always() && needs.catch_up.result == 'failure'"],
      ["Fetch what the gate handed over", undefined, "always()"],
      ["Resolve the loop's token", "token", "always()"],
      ["Checkout the base branch", undefined, "always() && needs.gate.outputs.refused == 'false'"],
      ["Set up Node for the package", undefined, "always()"],
      [
        "Publish the slice",
        "publish",
        "needs.gate.result == 'success' && (needs.gate.outputs.finishing == 'true' || needs.gate.outputs.build == 'false' || needs.implement-prd.result == 'success' || (needs.implement-prd.result == 'skipped' && needs.gate.outputs.approved != '')) && success()",
      ],
      ["Conclude the run", undefined, "always()"],
      ["Keep the write logs", undefined, "always()"],
    ]);
    for (const s of steps()) {
      if (s.run !== undefined) expect(s.run, s.name).toMatch(/^npm exec .* -- agent-workflows implement-prd:(publish|conclude)$/);
    }
    for (const name of ["Fetch what the agent handed over", "Fetch what the catch-up handed over", "Fetch what the gate handed over"]) {
      expect(step(name)?.["continue-on-error"], name).toBe(true);
    }
    expect(step("Checkout the base branch")?.with).toEqual({ ref: "${{ inputs.default-branch }}", "fetch-depth": 0, "persist-credentials": false });
    expect(step("Set up Node for the package")?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(job().permissions?.["packages"]).toBe("read");
  });

  it("hands the command both tokens, the gate's and the catch-up's facts, the gate's snapshot, the bundle and the checkout, and nothing of the agent's job", () => {
    const publish = step("Publish the slice");
    const env = { ...job().env, ...publish?.env };

    expect(publish?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${PIN.slice(1)} -- agent-workflows implement-prd:publish`,
    );
    expect(publish?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(publish?.env).toEqual({
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
      OUTPUT_DIR: "${{ runner.temp }}/publish",
      BUNDLE_DIR: "${{ runner.temp }}/agent-implement-prd/bundle",
      GATE_DIR: "${{ runner.temp }}/agent-implement-prd-gate",
      CHECKOUT: "${{ github.workspace }}",
      PRD_BRANCH: "${{ needs.gate.outputs.prd_branch }}",
      PRD_TIP: "${{ needs.gate.outputs.prd_tip }}",
      BUILD: "${{ needs.gate.outputs.build }}",
      FINISHING: "${{ needs.gate.outputs.finishing }}",
      PRD_PR: "${{ needs.gate.outputs.prd_pr }}",
      LANDED: "${{ needs.gate.outputs.landed }}",
      BASE_SHA: "${{ needs.catch_up.outputs.head }}",
      SUB: "${{ needs.gate.outputs.sub }}",
      ALLOW_PROTECTED: "${{ needs.gate.outputs.allow-protected }}",
      APPROVED: "${{ needs.gate.outputs.approved }}",
    });
    // Every required input is set; the optional ones the job leaves unset take
    // their defaults, and Actions sets `GITHUB_SERVER_URL` and
    // `GITHUB_REPOSITORY` on every step.
    for (const [name, input] of Object.entries(COMMANDS["implement-prd:publish"].inputs)) {
      if (input.required) expect(env, name).toHaveProperty(name);
    }
    for (const name of Object.keys(publish?.env ?? {})) {
      if (name !== "NODE_AUTH_TOKEN") expect(COMMANDS["implement-prd:publish"].inputs, name).toHaveProperty(name);
    }
    expect(JSON.stringify(publish)).not.toMatch(/needs\.implement-prd\.outputs/);
  });

  /** The trailer the next gate reads is the publish job's to write: nothing in the agent's job spells it. */
  it("leaves nothing in the agent's job that writes the Agent-Slice trailer", () => {
    const agent = JSON.stringify(jobNamed(PRD, "implement-prd").steps ?? []);

    expect(agent).not.toMatch(/Agent-Slice|interpret-trailers|commit-tree|update-ref/);
  });

  /**
   * Conclude is told the facts, not the conclusions: how each job ended, the
   * gate's and the catch-up's outputs, the agent's job's own measure of its
   * time limit and nothing else of it, and each step's outcome; and reads
   * each producer's files from the directory its artifact is downloaded to.
   */
  it("hands implement-prd:conclude both tokens, every job's result, the gate's and the catch-up's facts and each producer's directory", () => {
    const conclude = step("Conclude the run");
    const env = { ...job().env, ...conclude?.env };

    expect(conclude?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${PIN.slice(1)} -- agent-workflows implement-prd:conclude`,
    );
    expect(conclude?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(conclude?.env).toEqual({
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
      OUTPUT_DIR: "${{ runner.temp }}/conclude",
      CHECKOUT: "${{ github.workspace }}",
      GATE_DIR: "${{ runner.temp }}/agent-implement-prd-gate",
      CATCH_UP_DIR: "${{ runner.temp }}/agent-implement-prd-catch-up",
      PREPARE_DIR: "${{ runner.temp }}/agent-implement-prd/prepare",
      IMPLEMENT_PRD_DIR: "${{ runner.temp }}/agent-implement-prd",
      BUNDLE_DIR: "${{ runner.temp }}/agent-implement-prd/bundle",
      PUBLISH_DIR: "${{ runner.temp }}/publish",
      REFUSED: "${{ needs.gate.outputs.refused }}",
      BUILD: "${{ needs.gate.outputs.build }}",
      FINISHING: "${{ needs.gate.outputs.finishing }}",
      PRD_BRANCH: "${{ needs.gate.outputs.prd_branch }}",
      PRD_PR: "${{ needs.gate.outputs.prd_pr }}",
      SUB: "${{ needs.gate.outputs.sub }}",
      BASE_SHA: "${{ needs.catch_up.outputs.head }}",
      MERGED: "${{ needs.catch_up.outputs.merged }}",
      GATE_RESULT: "${{ needs.gate.result }}",
      GATE_REASON: "${{ needs.gate.outputs.failure-reason }}",
      CATCH_UP_RESULT: "${{ needs.catch_up.result }}",
      AGENT_RESULT: "${{ needs.implement-prd.result }}",
      TIMED_OUT: "${{ needs.implement-prd.outputs.timed-out }}",
      TIMEOUT_MINUTES: "${{ vars.AGENT_TIMEOUT_MINUTES || '30' }}",
      MINT_OUTCOME: "${{ steps.token.outcome }}",
      DOWNLOAD_OUTCOME: "${{ steps.fetch.outcome }}",
      PUBLISH_OUTCOME: "${{ steps.publish.outcome }}",
      APPROVED: "${{ needs.gate.outputs.approved }}",
    });
    for (const [name, input] of Object.entries(COMMANDS["implement-prd:conclude"].inputs)) {
      if (input.required) expect(env, name).toHaveProperty(name);
    }
    for (const name of Object.keys(conclude?.env ?? {})) {
      if (name !== "NODE_AUTH_TOKEN") expect(COMMANDS["implement-prd:conclude"].inputs, name).toHaveProperty(name);
    }
    // The agent's job's measure of its limit, and nothing else of its outputs.
    expect(JSON.stringify(conclude).match(/needs\.implement-prd\.outputs\.[\w-]+/g)).toEqual(["needs.implement-prd.outputs.timed-out"]);
    expect(step("Fetch what the catch-up handed over")?.with?.["path"]).toBe("${{ runner.temp }}/agent-implement-prd-catch-up");
    expect(step("Fetch what the gate handed over")?.with?.["path"]).toBe("${{ runner.temp }}/agent-implement-prd-gate");
  });

  it("keeps both commands' write logs", () => {
    expect(step("Keep the write logs")?.with).toMatchObject({
      name: "agent-implement-prd-write-log",
      path: "${{ runner.temp }}/publish/write_log.jsonl\n${{ runner.temp }}/conclude/write_log.jsonl\n",
      "if-no-files-found": "ignore",
    });
    expect(COMMANDS["implement-prd:publish"].outputs).toContain("write_log.jsonl");
    expect(COMMANDS["implement-prd:conclude"].outputs).toContain("write_log.jsonl");
  });
});

/**
 * `gh pr list` returns 30 PRs unless told otherwise, and says nothing when it
 * stops there (#275). implement's duplicate-PR guard read only those 30, so in a
 * repo with more open PRs it could miss the one already closing the issue and
 * open a second. A guard that reads a page reads a sample: every call names its
 * limit, so a new one cannot quietly inherit the default.
 */
describe("every gh pr list names its limit", () => {
  // Each call with its `\` continuation lines joined, so a `--limit` wrapped
  // onto the next line still counts. Comment lines are prose, not calls.
  const callsIn = (text: string): string[] => {
    const lines = text.split("\n");
    const calls: string[] = [];
    lines.forEach((line, i) => {
      if (line.trim().startsWith("#") || !line.includes("gh pr list")) return;
      let call = line.slice(line.indexOf("gh pr list"));
      for (let n = i; (lines[n] ?? "").trimEnd().endsWith("\\") && n + 1 < lines.length; n++) {
        call += ` ${(lines[n + 1] ?? "").trim()}`;
      }
      calls.push(call);
    });
    return calls;
  };

  it.each([
    "gh pr list --state open --json number \\\n  --limit 1000",
    'x=$(gh pr list --head "$b" --limit 100 --json number)',
  ])("passes %s", (call: string) => {
    expect(callsIn(call).every((c) => /\s--limit\s+\d+/.test(c))).toBe(true);
  });

  it("catches a call relying on the default", () => {
    expect(callsIn("gh pr list --state open --json number \\\n  --jq '.[0]'")[0]).not.toMatch(/\s--limit\s+\d+/);
  });

  it.each(workflowFiles)("%s: every gh pr list passes --limit", (file: string) => {
    const unbounded = callsIn(fs.readFileSync(file, "utf8")).filter((c) => !/\s--limit\s+\d+/.test(c));
    expect(unbounded).toEqual([]);
  });

  // No workflow calls it any more, and the rule stands for the next one that
  // does. Implement's duplicate-PR guard is `implement:gate`'s since #490, and
  // implement-prd's look for its PRD PR `implement-prd:publish`'s since #503;
  // the reader both read through reads every page of open PRs
  // (`tests/engine/writes.test.ts`).
});

/**
 * `agent-implement-prd` (jeffwlawson/winget-manifest-lint#92) is triggered by
 * the **same label on the same event** as `agent-implement`, so both jobs start
 * on every `agent:implement` label event and the pair has to partition the work
 * between them. The key is the sub-issue count: an issue that has sub-issues
 * belongs to the PRD path, every other shape to `agent-implement`.
 *
 * The property worth encoding is not which one runs — it is that **exactly one
 * of them speaks**. Whichever does not own the shape has to step aside touching
 * nothing at all:
 *
 * - no comment, or a human sees two bot comments about one event, saying
 *   opposite things ("refused, the PRD path is not built" beside a run that is
 *   building it);
 * - no label edit, and this is the load-bearing half — the chain re-adds
 *   `agent:implement` to the parent to start the next slice, and a second job
 *   racing to *remove* it eats the chain silently.
 *
 * Both halves are commands: `agent-implement`'s is `implement:gate`'s since
 * #490, and `agent-implement-prd`'s `implement-prd:gate`'s since #498. Each
 * one's tests execute its deferral, with no write at all.
 */
describe("the two implement workflows partition issue shapes", () => {
  /**
   * The trigger is on the caller and the label guard on the called job
   * (jeffwlawson/winget-manifest-lint#98) — so the pair is read across both
   * halves, which is what the partition actually depends on: two workflows
   * woken by one event, each deciding for itself whether the shape is theirs.
   */
  it.each(eachCaller(callers.filter((caller) => [IMPLEMENT, PRD].includes(targetOf(caller)))))(
    "%s: is triggered by agent:implement on an issue",
    (_name, caller) => {
      expect(workflowOf(caller.file).on?.issues?.types).toEqual(["labeled"]);
      expect(unskipped(guardJobOf(targetOf(caller)).if) ?? "").toBe("github.event.label.name == 'agent:implement'");
    },
  );

  /**
   * Both callers of the pair sit in one caller file (#225), so one label event
   * starts one run holding both, and neither can be taken without the other.
   */
  it("holds both callers of the pair in one caller file, in each caller set", () => {
    for (const dir of [CALLER_DIR, WORKFLOW_DIR]) {
      const files = callers
        .filter((caller) => path.dirname(caller.file) === dir && [IMPLEMENT, PRD].includes(targetOf(caller)))
        .map((caller) => caller.file);

      expect(files, dir).toHaveLength(2);
      expect(new Set(files).size, dir).toBe(1);
    }
  });

  /**
   * A deferral that comments is a second voice; a deferral that edits a label
   * is a race with the other job. Both halves are commands now, and each
   * executes its own deferral, with no write at all, ahead of its state
   * check: `implement-prd:gate` in `tests/implement-prd/gate.test.ts` (#498),
   * `implement:gate` in `tests/implement/gate.test.ts`. A nested PRD, with
   * sub-issues and a parent, goes to the PRD path, the one that can explain
   * what is wrong with it. What is held here is that each gate job's first
   * work is its command.
   */
  it.each([
    [IMPLEMENT, "implement:gate"],
    [PRD, "implement-prd:gate"],
  ])("%s: partitions in its gate's command, before anything else is done", (file, command) => {
    const steps = jobNamed(file, "gate").steps ?? [];
    // The first step that runs anything; before it, only actions: the Node,
    // and the loop's token the gate reads with (#903, #928).
    const at = steps.findIndex((s) => s.run !== undefined);

    expect(steps[0]?.name).toBe("Set up Node for the gate");
    expect(steps.slice(1, at).map((s) => s.id)).toEqual(["token"]);
    expect(steps[at]?.run ?? "").toMatch(new RegExp(` -- agent-workflows ${command}$`));
    expect(steps[at]?.if).toBeUndefined();
  });
});

/**
 * The PRD chain itself (PRD #222). One sub-issue per run, in sub-issues API
 * order, each built as commits straight onto one PRD branch and reviewed as a
 * round on one PRD PR into the base branch. There are no slice branches and no
 * slice PRs. The next slice starts only when the PRD PR's head carries an
 * approval, read live by `implement-prd:gate`; the label that started the run
 * is never the gate.
 *
 * The gate's state table, the approval gate and the link check are executed
 * in `tests/implement-prd/`; this pins what they stand on.
 */
describe("agent-implement-prd works one sub-issue per run", () => {
  const NOT_REFUSED = "steps.state.outputs.proceed == 'true'";
  /**
   * The same go-ahead across the split (#308): the jobs past the gate run only
   * where it did not refuse, and the publish job's steps that touch the
   * agent's commits only after the agent's job succeeded, which it cannot
   * have where it never ran.
   */
  const GATE_WENT_AHEAD = "needs.gate.outputs.refused == 'false'";
  const AGENT_SUCCEEDED = "needs.implement-prd.result == 'success'";
  const BUILDING = "needs.gate.outputs.build == 'true'";
  const PRD_GROUP = `agent-implement-prd-issue-\${{ github.event.issue.number }}\${{ github.event.label.name != 'agent:implement' && format('-other-{0}', github.run_id) || '' }}`;
  /** Every line of the workflow that is not a comment, for a "nowhere" assertion. */
  const code = (): string[] =>
    fs
      .readFileSync(PRD, "utf8")
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"));

  /**
   * Per *parent issue*, first-come. Not the per-PR group the three PR workflows
   * share: an `issues` event carries no PR number, so the two cannot compute a
   * common key. That residual is recorded in docs/parity.md §10 rather than
   * papered over here.
   */
  it("serialises the chain on the parent issue", () => {
    const { concurrency } = workflowOf(PRD);

    expect(concurrency?.group).toBe(PRD_GROUP);
    expect(concurrency?.["cancel-in-progress"]).toBe(false);
  });

  it("declares exactly one group", () => {
    const groups = [...fs.readFileSync(PRD, "utf8").matchAll(/^\s*group:\s*(.+)$/gm)].map((m) =>
      (m[1] ?? "").trim(),
    );

    expect(groups).toEqual([PRD_GROUP]);
  });

  /**
   * The guard is `implement-prd:gate` (#498), first in its job after the Node
   * it runs on and the loop's token it reads an approval with (#928), and
   * ungated. Its partition, its refusals in their order and
   * wording, which are blocked, the slice choice, the approval gate and the
   * link checks are executed in `tests/implement-prd/gate.test.ts`, and the
   * decision table row by row in `tests/implement-prd/chain.test.ts`.
   */
  it("guards first, and the guard is itself ungated", () => {
    const first = firstWorkStep(PRD);

    expect(first?.name).toBe("Set up Node for the gate");
    expect(stepsOf(PRD)[1]?.id).toBe("token");
    expect(stepsOf(PRD)[2]?.id).toBe("gate");
    expect(stepsOf(PRD)[2]?.if).toBeUndefined();
  });

  /**
   * The approval gate is read live off the PRD PR's head, the one verdict
   * posted as `success`, so the label cannot skip it: the `statuses: read`
   * the gate job holds.
   */
  it("gates the next slice on the one verdict posted as `success`", () => {
    expect(VERDICTS["approval recommended"].state).toBe("success");
    for (const row of Object.values(VERDICTS).filter((r) => r.verdict !== "approval recommended")) {
      expect(row.state).not.toBe("success");
    }
    expect(jobNamed(PRD, "gate").permissions?.["statuses"]).toBe("read");
  });

  it.each([
    ["checks nothing out", (s: Step) => (s.uses ?? "").startsWith("actions/checkout@")],
    // The gate's own Node, which it decides on, is set up before it decides.
    ["installs nothing", (s: Step) => isInstallStep(s) && s.name !== "Set up Node for the gate"],
  ])("%s when it refuses or defers", (_case: string, match: (s: Step) => boolean) => {
    const steps = stepsOf(PRD).filter(match);

    expect(steps).not.toHaveLength(0);
    for (const step of steps) {
      const condition = conditionOf(PRD, step);
      // The publish job's own `if:` stands it down on a refusal or a
      // deferral, and lets a gate that never decided through, for which its
      // Node setup runs, since conclude reports that too (#505).
      expect(
        [NOT_REFUSED, GATE_WENT_AHEAD, AGENT_SUCCEEDED, "needs.gate.outputs.refused != 'true'"].some((c) => condition.includes(c)),
        `${step.name}: ${condition}`,
      ).toBe(true);
    }
  });

  /**
   * The lookup is keyed on the **issue number**, not on the whole computed
   * name. The slug comes from the parent's *title*, which a human may edit at
   * any point; recomputing the whole name every run means a retitle mid-chain
   * misses the branch carrying slices 1..N-1 and forks slice N off the base.
   * So the slug may only ever *name* a branch, never find one: the gate finds
   * it by `prdBranchStem` (#498), and the catch-up reuses what it found.
   */
  it("finds the PRD branch by the half of its name a human cannot edit, and reuses it", () => {
    const prepare = stepsOf(PRD).find((s) => subcommandRun(s) === "implement-prd:prepare");

    expect(prdBranch(171, "Any title")).toMatch(/^agent\/prd-171-/);
    expect(fs.readFileSync("implement-prd/gate.ts", "utf8")).toContain("github.branchesStarting(prdBranchStem(parent))");
    // `implement-prd:prepare` (#501) checks out the branch the gate found, by
    // the name it found, and fetches it where the gate read a tip.
    expect(prepare?.env).toMatchObject({
      PRD_BRANCH: "${{ needs.gate.outputs.prd_branch }}",
      PRD_TIP: "${{ needs.gate.outputs.prd_tip }}",
    });
  });

  /**
   * **No slice branches.** The agent builds on the PRD branch itself, and is
   * handed it as the branch it is on. Nothing in this workflow names a slice
   * branch any more, in code or in comment, but the pre-upgrade refusal of a
   * slice PR an older release left open (#248): every line that does sits in
   * the paragraph its "Pre-upgrade compatibility" mark opens, with no blank
   * line between, which is how #224 finds what to remove.
   */
  it("builds every slice on the PRD branch, and names no agent/slice- branch outside the pre-upgrade rules", () => {
    const agent = stepsOf(PRD).find((s) => subcommandRun(s) === "implement-prd");
    expect(agent?.env?.["BRANCH"]).toBe("${{ needs.gate.outputs.prd_branch }}");
    // The refusal is `implement-prd:gate`'s since #498, and held to the same rule there.
    let named = 0;
    for (const file of [PRD, "implement-prd/gate.ts"]) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      const naming = lines.flatMap((line, i) => (line.includes("agent/slice-") ? [i] : []));
      named += naming.length;
      for (const at of naming) {
        const mark = lines.findLastIndex((line, i) => i <= at && line.includes("Pre-upgrade compatibility, removable under #224"));
        expect(mark, lines[at]).toBeGreaterThanOrEqual(0);
        expect(lines.slice(mark, at + 1).some((line) => line.trim() === ""), lines[at]).toBe(false);
      }
    }
    expect(named).toBeGreaterThan(0);
  });

  /**
   * **Plain `git push` of the PRD branch, and nothing forced.** It carries every
   * earlier slice, and verdicts and threads are pinned to its commits, so a
   * force push is a chain that eats its own history and orphans its reviews.
   * Two pushes: the slice's, and before it the merge of the default branch
   * (#245), which is a **merge**, never a rebase, for the same reason. The
   * third is the rescue (#303), to a side branch and never the PRD branch.
   */
  it("pushes the PRD branch without force, and never rebases it", () => {
    const pushes = code().filter((l) => /^\s*(if ! )?git (-c "[^"]*" )?push\b/.test(l));

    // The slice's push is `implement-prd:publish`'s since #502: a `pushRef`
    // of the marked commits, leased on the tip the catch-up left, which
    // `tests/implement-prd/publish.test.ts` holds. The rescue's is
    // `implement-prd:conclude`'s since #505, to the rescue ref alone,
    // leased on its tip, which `tests/implement-prd/conclude.test.ts` holds.
    expect(runOf(PRD, "publish")).toContain("agent-workflows implement-prd:publish");
    expect(stepsOf(PRD).find((s) => s.name === "Conclude the run")?.run).toContain("agent-workflows implement-prd:conclude");
    expect(pushes).toEqual([]);
    expect(code().filter((l) => /--force|\bpush -f\b|\+refs\/heads\/[^:]*:refs\/heads/.test(l))).toEqual([]);
    expect(code().filter((l) => /\brebase\b|\breset --hard\b|\bpull --rebase\b/.test(l))).toEqual([]);
    // The catch-up's merge and its push are `implement-prd:catch-up`'s since
    // #500: the engine's merge, never a rebase, and a `pushRef` leased on the
    // tip the gate read, which `tests/implement-prd/catch-up.test.ts` holds.
    expect(runOf(PRD, "catch_up")).toContain("agent-workflows implement-prd:catch-up");
  });

  /**
   * Gone with the slice PRs: the step that merged one, the mark it left on the
   * slice PR's body for `advance-merged`, and the trap that took the mark back
   * out. Nothing merges into the PRD branch through a PR any more.
   */
  it("has no merge-slice step and no chain-merge mark", () => {
    const text = fs.readFileSync(PRD, "utf8");

    expect(stepsOf(PRD).map((s) => s.id)).not.toContain("merge");
    expect(stepsOf(PRD).map((s) => s.name ?? "")).not.toContainEqual(expect.stringMatching(/^Merge slice/));
    expect(text).not.toContain("agent-chain-merge");
    expect(text).not.toMatch(/\btrap\b/);
    expect(code().filter((l) => /\bgh pr merge\b/.test(l))).toEqual([]);
  });

  /**
   * **No step closes an issue.** A sub-issue stays open until the PRD PR merges,
   * and its `Closes` line closes it then; "closed" keeps meaning "merged to the
   * default branch" (#217).
   */
  it("closes no issue", () => {
    expect(code().filter((l) => /\bgh issue close\b|state_reason|-f state=closed/.test(l))).toEqual([]);
  });

  /**
   * Gone with the slices table: the resume and backfill of a slice merged
   * without its row, the "more than one open slice PR" refusal, and the
   * per-slice verdict reads that filled the table.
   */
  it("keeps no slices table, no backfill and no slice-PR refusal", () => {
    const text = fs.readFileSync(PRD, "utf8");
    const runner = fs.readFileSync("implement-prd/implement-prd.ts", "utf8");

    expect(text).not.toMatch(/agent:slices|slices-table|backfill|rowless|slice PRs are open/);
    expect(stepsOf(PRD).map((s) => s.id)).not.toContain("slice_row");
    expect(stepsOf(PRD).map((s) => s.id)).not.toContain("slice_pr");
    expect(runner).not.toMatch(/slices-table|FINISHING/);
    expect(fs.existsSync(path.join("shared", "slices-table.ts"))).toBe(false);
  });

  /**
   * The PRD PR, opened as a draft by the run that builds the first slice and
   * found by its head after, the slice's round, `agent:review` on it, and the
   * finishing run's hand-over are `implement-prd:publish`'s (#503, #504),
   * held in `tests/implement-prd/publish.test.ts`: no step of the job opens,
   * finds, labels, marks ready or merges the PRD PR, and none re-labels the
   * parent: the next slice waits for the gate.
   */
  it("leaves the PRD PR, its review request and its hand-over to implement-prd:publish, and re-labels nothing else", () => {
    const steps = stepsOf(PRD);

    for (const step of steps) expect(step.run ?? "", step.name).not.toMatch(/gh pr (create|list|ready|merge|review)/);
    expect(steps.filter((s) => /--add-label "agent:(implement|review)"/.test(s.run ?? ""))).toEqual([]);
    expect(steps.map((s) => s.id)).not.toContain("handover");
    const publish = steps.find((s) => s.id === "publish");
    expect(publish?.if ?? "").toContain("needs.gate.outputs.finishing == 'true'");
    expect(publish?.env?.["LOOP_TOKEN"]).toBe("${{ steps.token.outputs.token }}");
    expect(publish?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ steps.token.outputs.source }}");
  });

  /**
   * Once the slice is pushed, re-applying `agent:implement` builds nothing,
   * and its gate refuses while the slice has no review. So the failure
   * comment says where to ask for the review instead, whenever the push
   * happened: `implement-prd:conclude`'s since #505, read off publish's
   * `published.json` and the gate's PRD PR, which
   * `tests/implement-prd/conclude.test.ts` holds word for word.
   */
  it("names the PRD PR as the way out when the chain dies after its push", () => {
    const conclude = stepsOf(PRD).find((s) => s.name === "Conclude the run");

    expect(conclude?.env?.["PUBLISH_DIR"]).toBe(stepsOf(PRD).find((s) => s.id === "publish")?.env?.["OUTPUT_DIR"]);
    expect(conclude?.env?.["PRD_PR"]).toBe("${{ needs.gate.outputs.prd_pr }}");
    expect(conclude?.env?.["SUB"]).toBe("${{ needs.gate.outputs.sub }}");
  });

  /**
   * The finishing run, and the run that only opens a missing PRD PR, **run no
   * model**: they check nothing out, install no toolchain and no Claude Code,
   * and start no runner. Every step a build does is gated on the gate saying
   * this run builds. The gate's own Node is set up before it decides.
   */
  it("runs no model unless the run builds a slice", () => {
    const steps = stepsOf(PRD);
    const building = steps.filter(
      (s) =>
        (s.uses ?? "").startsWith("actions/checkout@") ||
        ((s.uses ?? "").startsWith("actions/setup-node@") && s.name !== "Set up Node for the gate") ||
        (s.run ?? "").includes("${{ inputs.setup }}") ||
        (s.run ?? "").includes("@anthropic-ai/claude-code") ||
        ["implement-prd", "implement-prd:prepare"].includes(subcommandRun(s) ?? ""),
    );
    const publishJob = jobNamed(PRD, "publish").steps ?? [];
    const publishSetup = publishJob.filter((s) => (s.uses ?? "").startsWith("actions/checkout@") || (s.uses ?? "").startsWith("actions/setup-node@"));
    const inPublishSetup = (step: Step): boolean => publishSetup.some((s) => JSON.stringify(s) === JSON.stringify(step));

    // Two checkouts (the catch-up's and the agent's), the catch-up's Node
    // (#500), the agent's package Node and `implement-prd:prepare` (#501), and
    // the agent's toolchain and runner. The publish job's checkout and Node
    // are not among them: they run wherever the gate claimed the run, a run
    // that builds nothing included, so the steps after a stopped agent never
    // check a bundle in an empty workspace, and no model runs in that job.
    // Nor is `implement-prd:publish`, which runs no model and opens a missing
    // PRD PR on a run that builds nothing (#503).
    expect(building.filter((s) => !inPublishSetup(s))).toHaveLength(10);
    for (const step of building.filter((s) => !inPublishSetup(s))) {
      const condition = conditionOf(PRD, step);
      expect(condition.includes(`${GATE_WENT_AHEAD} && ${BUILDING}`) || condition.includes(AGENT_SUCCEEDED), `${step.name}: ${condition}`).toBe(true);
    }
    // The Node setup runs on every ending, for conclude, a gate that never
    // decided included; the checkout only wherever the gate claimed the run.
    expect(publishSetup.map((s) => s.if)).toEqual([`always() && ${GATE_WENT_AHEAD}`, "always()"]);
  });

  /**
   * The grant the gate's verdict read spends, in all three places it has to
   * be (#199). The combined-status endpoint needs `statuses: read`, and a
   * scope a `permissions:` block leaves out is `none`. No new grant comes with
   * the gate: the job's scopes are what they were.
   */
  it("holds the statuses grant the gate spends, in the ceiling and in every caller, and adds none", () => {
    // In the reusable half, the gate's, which is where the verdict is read
    // since the split (#308).
    const halves = [jobNamed(PRD, "gate"), ...callersOfWorkflow(PRD).map((caller) => caller.job)];

    expect(halves).toHaveLength(3);
    for (const job of halves) expect(job.permissions?.["statuses"]).toBe("read");
    // Across the split's jobs, each scope at the widest any of them holds it:
    // what the caller has to grant, which the split left as it was.
    const LEVEL = ["none", "read", "write"];
    const widest: Record<string, string> = {};
    for (const job of jobsOf(PRD)) {
      for (const [scope, level] of Object.entries(job.permissions ?? {})) {
        if (LEVEL.indexOf(level) > LEVEL.indexOf(widest[scope] ?? "none")) widest[scope] = level;
      }
    }
    expect(widest).toEqual({
      contents: "write",
      issues: "write",
      packages: "read",
      "pull-requests": "write",
      statuses: "read",
    });
  });

  /**
   * Same `!= 'true'` gate as jeffwlawson/winget-manifest-lint#90: a preflight
   * that *dies* writes no output.
   */
  it("comments on a preflight that fails rather than refuses", () => {
    const conclude = stepsOf(PRD).find((s) => s.name === "Conclude the run");

    // On the publish job's `if:`, which a failed gate passes; what it says
    // is `implement-prd:conclude`'s, held in its tests.
    expect(conditionOf(PRD, conclude as Step)).toContain("needs.gate.outputs.refused != 'true'");
    expect(conclude?.if).toBe("always()");
    expect(conclude?.env?.["GATE_RESULT"]).toBe("${{ needs.gate.result }}");
    expect(conclude?.env?.["REFUSED"]).toBe("${{ needs.gate.outputs.refused }}");
  });

  /** However the run ends, `implement-prd:conclude` runs, and takes the label off wherever the gate decided (#236, #494). */
  it("removes agent:implement from the parent however the run ends", () => {
    const steps = stepsOf(PRD);
    const at = steps.findIndex((s) => s.name === "Conclude the run");

    expect(steps[at]?.if).toBe("always()");
    expect(steps.slice(at + 1).map((s) => s.name)).toEqual(["Keep the write logs"]);
  });
});
/**
 * Off a terminal, `gh issue view <n> --comments` prints the comment thread and
 * nothing else: no title, no body (#607, seen on #567). Every agent shell has
 * no terminal, so a skill reading an issue that way writes its brief without
 * the issue's own criteria, and nothing reports it. And `gh issue close
 * --comment` on an issue already closed drops the comment and still exits 0.
 * Both fail silently, so the recipes in `docs/agents/` are held here.
 */
describe("docs/agents reads an issue whole and comments before closing", () => {
  const DIR = path.join("docs", "agents");
  const lines = fs
    .readdirSync(DIR)
    .filter((f) => f.endsWith(".md"))
    .flatMap((f) =>
      fs
        .readFileSync(path.join(DIR, f), "utf8")
        .split("\n")
        .map((line, i) => ({ at: `${f}:${i + 1}`, line })),
    );

  it("reads no issue or PR with --comments and no --json", () => {
    const bare = lines.filter(
      ({ line }) => /gh (issue|pr) view/.test(line) && line.includes("--comments") && !line.includes("--json"),
    );
    expect(bare.map(({ at }) => at)).toEqual([]);
  });

  it("closes no issue with --comment", () => {
    const closing = lines.filter(({ line }) => /gh issue close/.test(line) && line.includes("--comment"));
    expect(closing.map(({ at }) => at)).toEqual([]);
  });
});
/**
 * The two blocker refusals in this file — and the third place that
 * deliberately has none — partition on a rule that, until #19, lived only in a
 * comment thread on an issue being closed, and #5's own author predicted the
 * idea would come back: left as "Same argument applies.", the natural reading
 * is *check blockers everywhere*, which is the sub-issue loop the two tests
 * above exist to keep out.
 *
 * So the rule is asserted where it is written rather than only where it is
 * obeyed. **Containment transfers authorisation; sequencing does not.** A PRD
 * parent contains its sub-issues, so one label on the parent authorises every
 * slice; `blocked_by` sequences separate deliverables, and chaining through it
 * would authorise work nobody asked for, transitively.
 *
 * Two failures with no symptom, which is why this is a test and not a comment.
 * A section deleted or reworded away leaves `implement-prd.yml`'s preflight
 * citing `docs/parity.md §2a` for a rule that is no longer there — the citation
 * is a string, and nothing dereferences it. And the links between this section
 * and `docs/agents/ticket-shape.md`, which states the ordering contract this
 * explains, are anchors in both directions: renaming either heading breaks one
 * silently, since no Markdown here is ever rendered by a build that could
 * complain.
 */
describe("why blocker edges do not chain is written down, not re-derived", () => {
  const PARITY = path.join("docs", "parity.md");
  const TICKET_SHAPE = path.join("docs", "agents", "ticket-shape.md");

  const parity = fs.readFileSync(PARITY, "utf8");
  const ticketShape = fs.readFileSync(TICKET_SHAPE, "utf8");

  /**
   * GitHub's heading slug, close enough for the anchors this repo writes:
   * lowercased, punctuation dropped, spaces hyphenated. Computed from the
   * headings rather than hardcoded, so the check is "the link resolves" rather
   * than "the link matches a second copy of the heading".
   */
  const slugOf = (heading: string): string =>
    heading
      .replace(/^#+\s+/, "")
      .toLowerCase()
      .replace(/[^\w\- ]/g, "")
      .trim()
      .replace(/\s+/g, "-");

  const headingsOf = (doc: string): string[] => doc.match(/^#{2,6} .+$/gm) ?? [];

  const anchors = new Set(headingsOf(parity).map(slugOf));
  const ticketShapeAnchors = new Set(headingsOf(ticketShape).map(slugOf));

  /** The section itself: from its heading to the next one at any level. */
  const sectionNamed = (match: RegExp): string => {
    const headings = parity.split(/^(?=#{2,6} )/m);
    return headings.find((s) => match.test(s.split("\n")[0] ?? "")) ?? "";
  };

  /**
   * Which top-level section it has to sit in, and the one thing here written
   * out rather than derived. Both citations name it by **number**, not by
   * anchor — `implement-prd.yml`'s preflight and `ticket-shape.md`'s link text
   * each say `docs/parity.md §2a` — and a number is what no link checker and no
   * anchor test can follow. Move the section to §2b or §10 (§10 already
   * restates the rule) and every other assertion below still passes, the
   * anchor still resolves, and both citations quietly point at a section that
   * no longer holds the rule.
   */
  const SECTION = "## 2a.";

  /** Where §10 restates the rule and delegates the table back to §2a. */
  const INVARIANTS = "## 10.";

  const topLevel = (prefix: string): string =>
    parity.split(/^(?=## )/m).find((s) => s.startsWith(prefix)) ?? "";

  const doctrine = sectionNamed(/containment transfers authorisation/i);

  it("states the rule in full where the PRD chain's reader already is", () => {
    expect(doctrine).not.toBe("");
    expect(doctrine).toMatch(/sequencing does not/i);
    expect(doctrine).toMatch(/transitively/i);
    expect(topLevel(SECTION)).toContain(doctrine);
  });

  /**
   * The verdicts alone are the version that gets re-litigated. The sub-issue
   * row is the load-bearing one and the only one whose reasoning is not
   * self-evident, so it carries both halves: the contract it contradicts (the
   * walk is API order and reads no edge) and the design reason underneath —
   * slices are pieces of one feature on one branch, so a slice needing outside
   * work blocks the whole PRD.
   *
   * The row's own cell is asserted, not just the paragraph it points at: a row
   * gutted to `| PRD **sub-issue** | ❌ | no |` is the verdicts-only table this
   * section exists to prevent, and the paragraph below would still satisfy
   * every section-scoped assertion here while it sat there unreferenced.
   */
  it("keeps the three-row table, and the sub-issue row's reasoning with it", () => {
    const rows = (doctrine.match(/^\|.*\|$/gm) ?? []).filter((r) => /✅|❌/.test(r));

    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.includes("❌"))).toHaveLength(1);
    expect(rows.find((r) => r.includes("❌"))).toMatch(/sub-issue/i);
    expect(rows.find((r) => r.includes("❌"))).toMatch(/ordering contract/i);
    expect(doctrine).toContain("docs/agents/ticket-shape.md");
    expect(doctrine).toMatch(/whole PRD/i);
  });

  /**
   * Reachable from the contract it explains. `ticket-shape.md` is where the
   * topological sort is placed on whoever publishes the batch; a reader who
   * asks *why the chain does not just read the edges* is reading that file.
   *
   * Every direction is checked against the headings that exist: inbound from
   * `ticket-shape.md`, internal from §10, and outbound — the sub-issue row cites
   * the ordering contract by anchor, and that heading lives in a file this one
   * does not otherwise constrain. An anchor renamed out from under any of them
   * still renders as a link and still goes nowhere.
   *
   * Each direction gets both halves, existence and resolution, because the
   * half-done edit is the silent one. §10 states the rule and then delegates
   * the table and the sub-issue row's reasoning here; degrading that pointer to
   * plain italics leaves §10 delegating to a section it no longer names, which
   * no resolution check can see. It is asserted against §10's own text rather
   * than against every internal link, since the ordering note earlier in §2a
   * now carries the same anchor and would satisfy a bare search on its own.
   *
   * Existence is deliberately "a citation exists" rather than the slug spelled
   * out a second time: renaming a heading and moving its links with it is a
   * legitimate edit, and only the half-done version fails here.
   */
  it("is reachable from the ordering contract, by links that resolve both ways", () => {
    const inbound = [...ticketShape.matchAll(/\]\(\.\.\/parity\.md#([^)]+)\)/g)].map((m) => m[1] ?? "");
    const internal = [...parity.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1] ?? "");
    const outbound = [...parity.matchAll(/\]\(\.\/agents\/ticket-shape\.md#([^)]+)\)/g)].map((m) => m[1] ?? "");

    const slug = slugOf(doctrine.split("\n")[0] ?? "");

    expect(inbound).toContain(slug);
    expect(topLevel(INVARIANTS)).toContain(`](#${slug})`);
    expect(doctrine).toMatch(/\]\(\.\/agents\/ticket-shape\.md#[^)]+\)/);
    for (const anchor of [...inbound, ...internal]) expect(anchors).toContain(anchor);
    for (const anchor of outbound) expect(ticketShapeAnchors).toContain(anchor);
  });
});

/**
 * The other half of `ISSUES_WRITE_EXEMPT`'s newest entry (#51).
 *
 * That list argues the parity invariant in a comment, because the pair it lets
 * through is the first in the loop that genuinely **creates** issues. The
 * invariant itself lives in `docs/parity.md` §10 — and until this slice it read
 * "an agent that raises work never files it. Filing is a separate,
 * human-labelled step", whose second clause the filing workflow overturns
 * outright: nothing labels a merged pull request by hand.
 *
 * An invariant amended only where it is *obeyed* is one the next reader finds
 * contradicted by the code citing it, and the citation is a string nothing
 * dereferences — the same failure the blocker-edge describe above exists for.
 * So the amendment is asserted where it is written: the two halves that survive
 * intact, and the reason the change is a move of the gate rather than the
 * removal of one.
 */
describe("the filing invariant is amended where it is written, not only where it is obeyed", () => {
  const parity = fs.readFileSync(path.join("docs", "parity.md"), "utf8");

  /** The bullet, from its bolded lede to the start of the next one. */
  const invariant = (): string =>
    parity
      .split(/^(?=- \*\*)/m)
      .find((bullet) => bullet.startsWith("- **An agent that raises work never files it.")) ?? "";

  /**
   * The headline survives the amendment and is not weakened to fit: the review
   * agent emits its findings into its own review body under `contents: read`
   * and `issues: read`, which files nothing, and the workflow that spends the permission runs no
   * model at all. Those two are what the invariant was protecting; the
   * human-labelled step was how it was protected, not what it was for.
   */
  it("restates the two halves that still hold", () => {
    expect(invariant()).not.toBe("");
    expect(invariant()).toMatch(/runs no model/);
    expect(invariant()).toMatch(/contents: read/);
    for (const file of MERGE_GATED) expect(invariant()).toContain(path.basename(file, ".yml"));
  });

  /**
   * And says what stopped being true, in the words it used to be true in. A
   * silently dropped clause reads as an oversight to whoever finds the
   * workflow; named, it reads as a decision with a reason under it — the
   * concern was an unattended cycle, and the gate has moved from before filing
   * to before building, which is `needs-triage` rather than `agent:implement`
   * on every stub.
   */
  it("names the clause it overturns, and the gate that replaced it", () => {
    expect(invariant()).toMatch(/human-labelled/);
    expect(invariant()).toMatch(/before building/);
    expect(invariant()).toMatch(/needs-triage/);
  });

  /**
   * And the comparison this file is *for* has a row for the workflow the
   * amendment is about. `docs/parity.md` states its own rule in a blockquote —
   * update the row in the same pull request that changes the behaviour, because
   * it drifted once already and a parity doc that contradicts itself is worse
   * than none — and nothing enforced it. This does, for the one table where the
   * set is knowable from here.
   */
  it("gives every workflow in the loop a row in the comparison", () => {
    const table = parity.split(/^(?=## )/m).find((s) => s.startsWith("## 1.")) ?? "";

    expect(table).not.toBe("");
    for (const command of RUNNER_COMMANDS) expect(table).toContain(`\`agent-${command}\``);
  });
});

/**
 * PRD #171 changed what a PRD chain's pull requests are — a **slice PR** per
 * sub-issue, each with its own review round, and one **PRD PR** a human decides
 * to merge — and four docs stated the old shape as a rule: `docs/parity.md` §2a
 * and §10 ("review is once per PR, never once per slice"), `GLOSSARY.md` ("review adds a
 * trigger label in exactly one case"), `docs/agents/ticket-shape.md` ("one PR
 * per PRD"), and `docs/ADOPTING.md`, which had no word on what a verdict does
 * to a chain.
 *
 * The same failure the filing invariant's describe above exists for: a rule
 * amended only where it is obeyed is one the next reader finds contradicted by
 * the code citing it. So each amendment is asserted where the old rule was
 * written — the old wording gone as a rule, the new one present, and the half
 * that survived (no per-slice review *workflow*, the once-per-PR automatic fix)
 * restated rather than dropped.
 */
describe("the one-PR-per-PRD rule is amended where it is written, not only where it is obeyed", () => {
  const parity = fs.readFileSync(path.join("docs", "parity.md"), "utf8");
  const context = fs.readFileSync("GLOSSARY.md", "utf8");
  const adopting = fs.readFileSync(path.join("docs", "ADOPTING.md"), "utf8");
  const ticketShape = fs.readFileSync(path.join("docs", "agents", "ticket-shape.md"), "utf8");

  const topLevel = (doc: string, prefix: string): string =>
    doc.split(/^(?=## )/m).find((s) => s.startsWith(prefix)) ?? "";

  const subsection = (doc: string, heading: RegExp): string =>
    doc.split(/^(?=#{2,6} )/m).find((s) => heading.test(s.split("\n")[0] ?? "")) ?? "";

  const bullet = (doc: string, lede: string): string =>
    doc.split(/^(?=- \*\*)/m).find((b) => b.startsWith(`- **${lede}`)) ?? "";

  /**
   * Rewritten, not patched: the trade's heading is the new rule, and the old
   * one survives only as what the section *used* to say. The table loses the
   * row that requested review once, on the last slice, and gains the rows the
   * chain now runs by.
   */
  it("rewrites parity §2a: the slice round is the unit of review, the PRD PR the unit of merge", () => {
    const section = topLevel(parity, "## 2a.");
    const trade = subsection(section, /^### The trade/);

    expect(section).not.toMatch(/^### The trade: review is once per PR, not once per slice$/m);
    expect(section).not.toContain("Adds `agent:review` to the PR only when no sub-issues remain");
    expect(section).not.toMatch(/asks for `agent:review`\s+on it by hand/);
    expect(trade).toMatch(/^### The trade: the slice round is the unit of review, the PRD PR the unit of merge$/m);
    expect(trade).toMatch(/no per-slice review\s+workflow/);
    expect(trade).toMatch(/final review/);
    // Per round since #331: every slice of a PRD is a round of one PRD PR,
    // so a per-PR budget was one every slice shared.
    expect(trade).toMatch(/automatic-fix bound is per round/);
    expect(trade).toMatch(/every slice round has its own, and so does the final review/);
    expect(section).toContain("Adds `agent:review` to the PRD PR **after every slice**");
    // PRD #222 retired the slice PR: §2a describes the one PRD PR, not the
    // slice PRs and their merges.
    expect(section).not.toContain("**Merges the waiting slice PR first**");
    expect(section).not.toContain("A **draft slice PR** per sub-issue");
    expect(section).toMatch(/resumes the handover/);
  });

  /**
   * §10 names the clause it overturns in the words it used to be true in, and
   * describes the chain as it is (#293, #479): slice rounds on the one PRD PR
   * since PRD #222, with no slice PR left, and the automatic fix bounded per
   * round there since #331 and per pull request elsewhere.
   */
  it("amends parity §10's review bullet, with the automatic-fix bound per round on a PRD PR", () => {
    const invariants = topLevel(parity, "## 10.");
    const amended = bullet(invariants, "Review is requested once per slice round, plus one final review.");

    expect(bullet(invariants, "Review is requested once per PR, never once per slice.")).toBe("");
    expect(bullet(invariants, "Review is requested once per slice PR, plus one integration review.")).toBe("");
    expect(amended).not.toBe("");
    expect(amended).toContain('"once per PR, never once per slice"');
    expect(amended).toMatch(/no per-slice\s+review workflow/);
    expect(amended).not.toMatch(/integration review/);
    expect(amended).toMatch(/bounded per round on a PRD PR/);
    expect(amended).toMatch(/per pull request\s+elsewhere/);
    expect(amended).toContain("](#the-trade-the-slice-round-is-the-unit-of-review-the-prd-pr-the-unit-of-merge)");
  });

  /**
   * The advance job is a second arrow, and what makes it one rather than a
   * cycle is said where the first arrow's reasoning is: it lands on the parent,
   * never on a pull request, and is bounded by the number of sub-issues.
   */
  it("amends GLOSSARY.md: review adds a trigger label in two cases, and the table has implement-prd's row", () => {
    expect(context).not.toContain("Review adds a trigger label in exactly one case");
    expect(context).toContain("Review adds a trigger label in two cases.");

    const second = context.split(/\n\n/).find((p) => p.includes("**advance**")) ?? "";
    expect(second).toMatch(/second arrow/);
    expect(second).toMatch(/\*\*parent\*\*/);
    expect(second).toMatch(/\*\*bounded by the number of sub-issues\*\*/);

    const rows = context.match(/^\| `agent:implement` on .*\|$/gm) ?? [];
    expect(rows.find((r) => r.includes("**issue**"))).toContain("| `implement` |");
    const prd = rows.find((r) => r.includes("**PRD parent**")) ?? "";
    expect(prd).toContain("| `implement-prd` |");
    expect(prd).toMatch(/approval/);
    expect(prd).toMatch(/hand the PRD PR over/);
  });

  /**
   * What an adopter sees per verdict on a slice round (#249): every heading
   * the verdict table names, since each one moves the chain differently, and
   * the three ways on from a park. Nothing about CI on the PRD branches: the
   * PRD PR's base is the default branch, so there is nothing to configure.
   */
  it("gives ADOPTING.md the slice-round experience per verdict", () => {
    const section = subsection(adopting, /^### The verdict on a slice round$/);

    expect(topLevel(adopting, "## 3b.")).toContain(section);
    expect(section).not.toBe("");
    for (const row of Object.values(VERDICTS)) expect(section).toContain(row.heading);
    expect(section).toMatch(/\*\*parks\*\*/);
    expect(section).toMatch(/\*\*waits\*\*/);
    expect(section).toContain("`agent:fix` for another fix round");
    expect(section).toContain("declining a finding by replying to it, then `agent:review`");
    expect(section).toContain("pushing your own commit, then `agent:review`");
    expect(adopting).not.toMatch(/reviews once at the end/);
  });

  /**
   * The chain without slice PRs (#249), in the two documents an adopter and
   * a contributor read: none of the retired terms is left describing the chain
   * as it is, and the CI requirement on PRD branches is gone with them.
   */
  it("retires the slice-PR vocabulary from GLOSSARY.md and ADOPTING.md", () => {
    for (const doc of [context, adopting]) {
      expect(doc).not.toMatch(/slice PRs?\b/i);
      expect(doc).not.toMatch(/slice branch/i);
      expect(doc).not.toMatch(/integration review/i);
      expect(doc).not.toMatch(/slices table/i);
      expect(doc).not.toMatch(/chain-merge/);
      expect(doc).not.toContain("advance-merged");
    }
    expect(adopting).not.toContain("'agent/prd-**'");
    for (const term of ["**slice range**", "**slice round**", "**final review**", "**progress list**", "**finishing run**"]) {
      expect(context).toContain(term);
    }
  });

  it("amends ticket-shape.md: every slice on one PRD branch, one PRD PR per parent", () => {
    expect(ticketShape).not.toMatch(/one PR per PRD/);
    expect(ticketShape).not.toMatch(/slice PR/);
    expect(ticketShape).toMatch(/one PRD PR per parent/);
  });
});

/**
 * The runner contract, held to by every workflow in the set: fetch the context
 * before the agent starts, scrub the token, and leave every tracker mutation to
 * the workflow. `implement-prd` is the first runner handed *two* issues — the
 * PRD for context and the sub-issue for the task — so both go through the same
 * author gate.
 */
describe("the implement-prd runner keeps the agent off the tracker", () => {
  const RUNNER = "implement-prd/implement-prd.ts";
  const PROMPT = "implement-prd/prompt.md";

  it("author-gates both issues and scrubs the token before running", () => {
    const text = fs.readFileSync(RUNNER, "utf8");

    // Every issue this runner reads goes through the trusted helpers — nothing
    // shells out to `gh` for text. An ungated *PRD* body steers the agent just
    // as effectively as an ungated sub-issue body, so both are named here.
    expect(text).toContain("fetchTrustedIssue(");
    expect(text).toContain("fetchTrustedComments(");
    expect(text).not.toMatch(/safeSh\(|\bsh\(`gh /);
    for (const source of ["ISSUE_NUMBER", "SUB_NUMBER"]) {
      expect(text).toMatch(new RegExp(`issueSection\\(${source}`));
    }
    expect(text.indexOf("scrubGitHubTokens()")).toBeLessThan(text.indexOf("sandcastle.run"));
  });

  /**
   * Counting commits against `main` would count every earlier slice, so a run
   * where the agent did nothing at all would still look productive from the
   * second slice on. The tip at entry is the only honest baseline.
   */
  it("measures this run's commits from the branch tip, not from main", () => {
    const text = fs.readFileSync(RUNNER, "utf8");

    expect(text).not.toContain("main..HEAD");
    expect(text).toContain("rev-list");
  });

  it("tells the agent to implement one sub-issue and touch no tracker state", () => {
    const prompt = fs.readFileSync(PROMPT, "utf8");

    expect(prompt).toContain("{{SUB_NUMBER}}");
    expect(prompt).toContain("{{BRANCH}}");
    expect(prompt).toMatch(/Do not push\./);
    expect(prompt).toMatch(/Do not close/);
  });
});

/**
 * The runners are invoked as a **version-pinned npm package**, never as a script
 * addressed by path (jeffwlawson/winget-manifest-lint#96).
 *
 * That is what retires the stale-runner trap. `pull_request_target` takes the
 * workflow YAML from the *base* branch and checks out the **PR head**, so
 * `npx tsx .sandcastle/…/review.ts` ran whatever version of the runner the PR
 * happened to carry — silently, with no error, which is how
 * jeffwlawson/winget-manifest-lint#46 reviewed a diff with the pre-suggestion
 * `review.ts`. A version in the YAML is on the base side of that split, so the
 * runner is base-controlled like every other security control in these files.
 *
 * The pin has to live *here*. Depending on the package from the caller's
 * `package.json` would put the version back under the PR head's control and
 * change nothing at all.
 */
describe("every workflow invokes the runners at a pinned version", () => {
  const PACKAGE_DIR = ".";
  const manifest = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf8")) as {
    readonly name: string;
    readonly version: string;
    readonly bin?: Record<string, string>;
    readonly files?: readonly string[];
  };

  /**
   * `agent-<name>.yml` runs the `<name>` subcommand — derived, not tabulated,
   * and `-reusable` is dropped because the two halves of a converted workflow
   * are one workflow with one runner between them
   * (jeffwlawson/winget-manifest-lint#97).
   */
  const subcommandOf = (file: string): string =>
    path.basename(file, path.extname(file))
      .replace(/^agent-/, "")
      .replace(/-reusable$/, "");

  const escaped = manifest.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /**
   * An **exact** version, spelled out: `\d+\.\d+\.\d+` matches no `^`, no `~`,
   * no `latest` and no dist-tag. Same reasoning as `.nvmrc` — a floating pin is
   * a runner that changes under a PR nobody touched, which is the trap above
   * with a longer fuse.
   *
   * The subcommand is captured up to any `:<step>`: a command (ADR 0004) is
   * its workflow's by the part before the colon, as a runner is by its name.
   */
  const PIN = new RegExp(
    `^npm exec --prefix "\\$RUNNER_TEMP" --yes --package=${escaped}@(\\d+\\.\\d+\\.\\d+) -- agent-workflows ([a-z-]+)(?::[a-z-]+)?$`,
  );

  /**
   * The one hand-over line in a workflow: the step that runs the published
   * runner.
   *
   * `npm exec --prefix` and not a bare `npx`, because `npx pkg@version` reuses a
   * package already in the working directory when it satisfies the spec — and in
   * this repository the checkout *is* that package, with no `dist/` built, so the
   * bin resolves to nothing (#8). The prefix moves the install, not the `cwd`.
   */
  const invocationsIn = (file: string): readonly string[] =>
    stepsOf(file)
      .map((step) => (step.run ?? "").trim())
      .filter((run) => run.startsWith("npm exec") || run.startsWith("npx ") || INSTALLED_BIN.test(run));

  /** The early installs a file makes, whose version a binary run by path is. */
  const installsIn = (file: string): readonly string[] =>
    stepsOf(file)
      .map((step) => (step.run ?? "").trim())
      .filter((run) => run.startsWith("npm install") && run.includes(manifest.name));

  /**
   * The runner's, where the job runs commands beside it, as review's runs
   * `review:gate` ahead of it (#420); else the job's first command, as
   * follow-ups' runs `follow-ups:file` and then `follow-ups:conclude` (#511),
   * and merge's `merge:gate`, then `merge:publish` and `merge:conclude`
   * (#588).
   */
  const invocation = (file: string): string => {
    const invocations = invocationsIn(file);
    const runners = invocations.filter((run) => !(subcommandRun({ run }) ?? "").includes(":"));
    const chosen = runners.length > 0 ? runners : invocations.slice(0, 1);

    expect(chosen).toHaveLength(1);
    return chosen[0] as string;
  };

  /**
   * One runner workflow per subcommand, still, after a conversion moved one of
   * them into a second file. A caller has no `npx` line of its own — it is the
   * file it calls that hands over — so this is the check that says the pin
   * moved *with* the steps rather than being left behind or lost.
   */
  it("finds the agent workflows", () => {
    expect(runnerWorkflows.map(subcommandOf).sort()).toEqual([
      "fix",
      "follow-ups",
      "implement",
      "implement-prd",
      "merge",
      "review",
      "update-branch",
    ]);
  });

  it.each(runnerWorkflows)("%s: runs its own subcommand, at an exact version", (file) => {
    const run = invocation(file);
    const match = run.match(PIN);
    const installed = run.match(INSTALLED_BIN);

    expect(match ?? installed).not.toBeNull();
    expect(match?.[2] ?? installed?.[1]).toBe(subcommandOf(file));
    // A binary run by path is at the version its job's install names.
    if (installed !== null) expect(installsIn(file)).not.toHaveLength(0);
  });

  /**
   * The pin and the package are edited in different files, and neither edit
   * fails on its own: publishing 0.2.0 without repinning leaves every workflow
   * on the old runner, and repinning without publishing takes the whole loop
   * down at `npx`. Both read as "done" to the person who did half of it.
   */
  it.each(runnerWorkflows)("%s: pins the version this repo publishes", (file) => {
    const runner = invocation(file);
    if (!INSTALLED_BIN.test(runner)) expect(runner.match(PIN)?.[1]).toBe(manifest.version);
    for (const run of invocationsIn(file).filter((line) => !INSTALLED_BIN.test(line))) {
      expect(run.match(PIN)?.[1], run).toBe(manifest.version);
    }
    for (const run of installsIn(file)) expect(run.match(EARLY_INSTALL)?.[1], run).toBe(manifest.version);
  });

  /**
   * The other half of the same property: nothing may execute a runner *source*
   * out of the checkout. A single surviving `npx tsx .sandcastle/…​.ts` line
   * would be one workflow still on the PR-head side of the split, and it would
   * look identical to the four that are not.
   *
   * Keyed on running a `.ts` file from that tree rather than on naming the tree
   * at all: `npm --prefix .sandcastle/agent-workflows run build` names it and
   * executes nothing the pull request wrote.
   */
  const RUNNER_BY_PATH = /\.sandcastle\/\S*\.ts\b/;

  it.each(workflowFiles)("%s: runs no runner source out of the checkout", (file) => {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const inRun = runBlockLines(lines);

    const offenders = lines
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line, n }) => inRun.has(n) && !/^\s*#/.test(line) && RUNNER_BY_PATH.test(line))
      .map(({ line, n }) => `${file}:${n} ${line.trim()}`);

    expect(offenders).toEqual([]);
  });

  /**
   * One binary for the whole set. The per-workflow runners and the operator
   * commands `init` / `doctor` (jeffwlawson/winget-manifest-lint#112) share an
   * entry point and therefore a version, so "which runner version is this repo
   * on?" has one answer rather than five.
   *
   * **The leading `./` is forbidden, not incidental.** `npm publish` normalises
   * the manifest before upload and *silently drops* a `bin` entry whose path
   * starts with `./`, reporting it as one warning among several and then
   * exiting 0. The tarball is unaffected — `dist/cli.js` is in it and the
   * packaged manifest names it — so only the registry manifest loses the entry,
   * and the sole symptom is `npx <pkg> <cmd>` resolving the package and finding
   * no command to run. Version 0.1.0 shipped exactly that.
   *
   * This assertion previously required `"./dist/cli.js"`, so the test encoded
   * the defect and would have blocked its fix. `.github/workflows/ci.yml` runs
   * `npm publish --dry-run` and fails on the one log line that reveals it; this
   * is the cheap check beside it.
   */
  it("publishes one binary, built from source", () => {
    expect(Object.values(manifest.bin ?? {})).toEqual(["dist/cli.js"]);
    expect(manifest.files).toContain("dist");
  });

  /**
   * **And the documentation writes no version down at all.**
   *
   * Every pin in YAML is checked against `package.json` by the tests above, so
   * the two that matter cannot drift. Prose was the third copy, read by nothing:
   * `CLAUDE.md` and `docs/ADOPTING.md` still said `@v0.1.1` two releases later,
   * and `ADOPTING.md` additionally showed the bare `npx` form that #8 replaced —
   * a reader following it would install the pattern the loop stopped using, at a
   * version it stopped publishing. Neither was noticed by a release that
   * otherwise renames the version in seventeen places.
   *
   * The rule is *no literal*, not *the right literal*: a correct copy is still a
   * copy, and the next release makes it wrong again. Docs say `@v<tag>` and
   * point at the callers, which carry the live one.
   *
   * `docs/friction.md` is exempt because it is a dated narrative log — its
   * `0.1.1` lines are records of what was true that day, and AGENTS.md forbids
   * editing history into it. So is an eval case's `controls/` (#718): each is
   * real text a grader is checked against, a diff that shipped among them, kept
   * as it was written.
   *
   * Walked rather than listed, for the reason `copy-assets.ts` walks: a doc
   * added next release is the one file nobody adds to a list.
   */
  it("names no version in prose, only in the pins under test", () => {
    const PIN_IN_PROSE = /agent-workflows\S*@v?\d+\.\d+\.\d+/g;
    const EXEMPT = new Set(["docs/friction.md"]);
    const SKIPPED = new Set(["node_modules", "dist", "output", ".git"]);

    const docsUnder = (dir: string): readonly string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const rel = dir === "." ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : docsUnder(rel);
        const control = rel.startsWith("evals/") && rel.split("/").includes("controls");
        return entry.name.endsWith(".md") && !EXEMPT.has(rel) && !control ? [rel] : [];
      });

    const offenders = docsUnder(".").flatMap((doc) =>
      (fs.readFileSync(doc, "utf8").match(PIN_IN_PROSE) ?? []).map((hit) => `${doc}: ${hit}`),
    );

    expect(offenders).toEqual([]);
  });
});

/**
 * …and nothing here can see the pin in a repository that adopted the loop.
 *
 * Both copies of the `@ref` in *this* tree are derived from `package.json` and
 * checked by name, so a release cannot leave either behind. An adopter's five
 * callers are outside that: a release moves nothing in their repository and
 * tells nobody, so the pin sits where it was put. Measured in September 2026,
 * one of the three repositories running this loop was four releases behind —
 * the one it was piloted on. That is the failure `cc997af` fixed for prose
 * ("it sat two releases behind before anyone noticed") one layer out, where a
 * test of ours cannot reach.
 *
 * Dependabot can: `package-ecosystem: github-actions` reads a `uses:` ref the
 * same way it reads a dependency, compares it against the latest tag and opens
 * a pull request. `docs/ADOPTING.md` §4 documents the config as an adoption
 * step, and this repository runs the same file — for the *ordinary* action
 * pins, which nothing here tracks. Its `agent-loop` group is inert here, since
 * the release moves both caller sets and `PIN` above holds them to
 * `package.json`; it is an adopter, with no such test, who needs that group.
 *
 * What is asserted here is the half with no symptom. A config that updates
 * nothing is noticed the first time a release lands; a config whose *grouping*
 * is wrong works — it just opens five pull requests per release instead of one,
 * and a partially merged set is a repository running two releases at once.
 */
describe("Dependabot watches the caller pins no test here can reach", () => {
  const DEPENDABOT = path.join(".github", "dependabot.yml");
  const ADOPTING = path.join("docs", "ADOPTING.md");

  interface Group {
    readonly patterns?: readonly string[];
    readonly "exclude-patterns"?: readonly string[];
  }

  interface Update {
    readonly "package-ecosystem"?: string;
    readonly directory?: string;
    readonly schedule?: { readonly interval?: string };
    readonly groups?: Record<string, Group>;
  }

  interface Dependabot {
    readonly version?: number;
    readonly updates?: readonly Update[];
  }

  const configOf = (file: string): Dependabot => parseFile(file) as Dependabot;

  /** The one `github-actions` block. Every grouping check below reads it. */
  const actions = (): Update => {
    const found = (configOf(DEPENDABOT).updates ?? []).filter(
      (u) => u["package-ecosystem"] === "github-actions",
    );

    expect(found).toHaveLength(1);
    return found[0] as Update;
  };

  /**
   * A `patterns` entry is a glob over the dependency *name* — for a `uses:` ref,
   * everything left of the `@` — and `*` is its only metacharacter.
   */
  const matches = (pattern: string, dependency: string): boolean =>
    new RegExp(
      `^${pattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
    ).test(dependency);

  /**
   * The groups a dependency actually lands in. Zero means a pull request of its
   * own; two would be ambiguous, and both are the failure this describe exists
   * for, since neither says anything until a release.
   */
  const groupsFor = (dependency: string): readonly string[] =>
    Object.entries(actions().groups ?? {})
      .filter(
        ([, group]) =>
          (group.patterns ?? []).some((p) => matches(p, dependency)) &&
          !(group["exclude-patterns"] ?? []).some((p) => matches(p, dependency)),
      )
      .map(([name]) => name);

  /**
   * Every `uses:` in a set of workflow files, named the way Dependabot names it:
   * the ref stripped off. Read from the files rather than listed, so the loop's
   * own callers and the actions beside them are both whatever is really there.
   */
  const dependenciesIn = (files: readonly string[]): readonly string[] => [
    ...new Set(
      files.flatMap((file) =>
        (fs.readFileSync(file, "utf8").match(/^\s*(?:- )?uses: \S+/gm) ?? []).map(
          (line) => ((line.split("uses:")[1] ?? "").trim().split("@")[0] ?? ""),
        ),
      ),
    ),
  ];

  const LOOP = "jeffwlawson/agent-workflows";

  it("watches the directory the callers live in, on a schedule", () => {
    expect(configOf(DEPENDABOT).version).toBe(2);
    // `/` is the repository root for this ecosystem; Dependabot reads
    // `.github/workflows` under it. Naming the workflow directory finds nothing.
    expect(actions().directory).toBe("/");
    expect(actions().schedule?.interval).toMatch(/^(daily|weekly|monthly)$/);
  });

  /**
   * One pull request per release, not five. Ungrouped, each caller is its own
   * dependency and gets its own PR — and five PRs is five chances to merge
   * three, which leaves the repository calling two releases at once. The
   * reusable half is base-controlled and the runner version is baked into it,
   * so a half-merged set is two *runner* versions too.
   *
   * Both forms are asserted because the name Dependabot reports for a reusable
   * workflow is the path, while the same repository's actions would be the
   * `owner/repo`; a pattern that covers only one of them is a pattern that
   * stops covering on the day that changes.
   */
  it("moves every caller pin in one pull request", () => {
    const pinned = dependenciesIn(callerFiles).filter((d) => d.startsWith(LOOP));

    expect(pinned.length).toBeGreaterThan(0);
    for (const dependency of [...pinned, LOOP]) {
      expect(groupsFor(dependency)).toEqual([groupsFor(pinned[0] as string)[0]]);
    }
  });

  /**
   * …and the ordinary pins are grouped too, rather than filtered out. The
   * ecosystem is repository-wide: `actions/checkout` and `actions/setup-node`
   * are in scope whether or not anything is said about them, so the choice is
   * between a second group and a stray PR each. They are kept out of the loop
   * group by `exclude-patterns`, because "the pins moved" and "the loop moved"
   * are different reviews.
   */
  it("groups the ordinary action pins separately", () => {
    const actionsUsed = dependenciesIn(workflowFiles).filter((d) => !d.startsWith(LOOP));
    const loopGroup = groupsFor(LOOP)[0];

    expect(actionsUsed.length).toBeGreaterThan(0);
    for (const dependency of actionsUsed) {
      expect(groupsFor(dependency)).toHaveLength(1);
      expect(groupsFor(dependency)).not.toContain(loopGroup);
    }
  });

  /**
   * The documented config and the installed one are the same text, which is the
   * point of documenting it at all: an adopter-side issue asking for Dependabot
   * links §4 rather than restating the YAML, and a second copy is what makes
   * that link worth less than the copy beside it.
   */
  it("runs the config docs/ADOPTING.md tells an adopter to write", () => {
    const blocks = [...fs.readFileSync(ADOPTING, "utf8").matchAll(/```yaml\n([\s\S]*?)```/g)]
      .map((m) => m[1] as string)
      .filter((block) => block.includes("package-ecosystem"));

    expect(blocks).toHaveLength(1);
    expect(parse(blocks[0] as string)).toEqual(configOf(DEPENDABOT));
  });
});

/**
 * #932: what a fix round works on, said where a maintainer decides whether to
 * add `agent:fix`, and a narrowed minor finding said where the body is read.
 */
describe("the adoption doc on a fix round's scope and narrowed findings", () => {
  const ADOPTING = fs.readFileSync(path.join("docs", "ADOPTING.md"), "utf8");
  const plain = (text: string): string => text.replace(/\s+/g, " ");

  it("states in the agent:fix row of the label table what a round works on, and when minor findings are the work", () => {
    const row = ADOPTING.split("\n").find((line) => line.startsWith("| `agent:fix`")) ?? "";

    expect(row).toContain("**on while its run works**");
    expect(row).toMatch(/works on every open finding and maintainer comment, and on the minor findings as its work when nothing bigger is open/);
    expect(row).toMatch(/not at all outside a scope a maintainer's comment limits it to/);
  });

  it("says a later review narrows a partly fixed minor finding, and the merge files the narrowed text", () => {
    expect(plain(ADOPTING)).toMatch(/\*\*narrows\*\* one a commit partly fixed, keeping its id but replacing its location and text with what is still there/);
    expect(plain(ADOPTING)).toMatch(/one a commit partly fixed it narrows, listing it with the location and text of what is left, marked \*narrowed\*, and the merge files that text/);
  });
});

/**
 * §3 of `docs/ADOPTING.md` is the only place a label's **lifecycle** is written
 * down, and until #51 it was written as a rule with an exception after it. Two
 * exceptions is not a rule with exceptions any more — it is a property with a
 * value per label, and prose reading "the rule is X, except here, and also
 * except here" is read as "the rule is X" by everyone who is not currently
 * editing it.
 *
 * So the lifecycle is a column, and this is what makes it one: a row that names
 * a label and leaves the column blank — or fills it with a lifecycle
 * `LIFECYCLES` does not list, one nobody has written the rules for — fails
 * here rather than in whichever repo copied the loop and waited for the label to be cleared by something.
 *
 * The second check is the other direction. A label the workflows *write* and
 * §3 never names is a label an adopter never creates, and a label that does not
 * exist makes its transition a silent no-op — the failure §3 opens by naming.
 */
describe("the adoption doc gives every label a lifecycle, in a column", () => {
  const ADOPTING = path.join("docs", "ADOPTING.md");
  const TRIAGE = path.join("docs", "agents", "triage-labels.md");

  /** §3, from its heading to the next top-level one. */
  const labelSection = (): string =>
    fs
      .readFileSync(ADOPTING, "utf8")
      .split(/^(?=## )/m)
      .find((section) => section.startsWith("## 3.")) ?? "";

  /**
   * The lifecycles that exist, spelled as the column spells them. Written out
   * rather than derived, because the point of the list is that adding a fourth
   * is a decision — a new lifecycle is new behaviour somewhere in the loop, and
   * it arrives here as a failing test rather than as a sentence in a table.
   */
  const LIFECYCLES = [
    "on while its run works",
    "cursor",
    "marker, removed on success",
    // `agent:merge` (#588, ADR 0009): a standing authorisation, not a run's label.
    "armed until merged or disarmed",
    // `agent:allow-protected` (#891): a maintainer's permission, read by the
    // gate, and used up by the push it allowed (#903).
    "permission for one push",
    // `agent:tracking` (#1030): a person's or a skill's mark on a tracking
    // issue, which no run answers, adds or removes.
    "marker, left on",
  ];

  const cellsOf = (row: string): readonly string[] =>
    row
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.replace(/\*/g, "").trim());

  /** Every row of the lifecycle table: the ones naming a label. */
  const rows = (): readonly string[] =>
    (labelSection().match(/^\|.*\|$/gm) ?? []).filter((row) => row.includes("`agent:"));

  it("fills the column in on every row, from the lifecycles that exist", () => {
    expect(rows().length).toBeGreaterThan(0);
    expect([...new Set(rows().map((row) => cellsOf(row)[1]))].sort()).toEqual(
      [...LIFECYCLES].sort(),
    );
  });

  /**
   * Comments count. A label named only in a `#` line is still a label somebody
   * reading the file will reach for, and a label named only in comments, as
   * the retired `agent:queued` once was in two, is exactly that case. An HTML comment
   * marker such as the slices table's `<!-- agent:slices -->` is body text a
   * step reads, never a label, and is not counted.
   */
  it("names every agent label the workflow files name", () => {
    const used = [
      ...new Set(
        workflowFiles.flatMap((file) => fs.readFileSync(file, "utf8").match(/(?<!<!-- \/?)agent:[a-z-]+/g) ?? []),
      ),
    ].sort();

    expect(used.length).toBeGreaterThan(0);
    for (const label of used) expect(labelSection()).toContain(`\`${label}\``);
  });

  /**
   * **`agent:tracking` starts nothing on Actions** (#1030): it is a marker,
   * and no workflow or caller filters on it, so adding it runs no job. Its
   * refusal is the gates', read off the issue's labels by the package.
   */
  it("gives agent:tracking a row and a create command, and no workflow answers it", () => {
    const label = "agent:tracking";
    expect(rows().some((row) => row.includes(`\`${label}\``))).toBe(true);
    expect(labelSection()).toMatch(new RegExp(`gh label create +"${label}"`));
    const callers = fs.readdirSync(path.join("examples", "callers")).map((f) => path.join("examples", "callers", f));
    for (const file of [...workflowFiles, ...callers]) expect(fs.readFileSync(file, "utf8"), file).not.toContain(label);
  });

  /**
   * **The retired labels are nobody's to create** (#204). `agent:auto-fixed`
   * went with #201, when the rounds spent began to be counted from the pull
   * request's verdicts, and `agent:queued` because native "blocked by" links do
   * its job. Named as history where a doc explains the change, and never in
   * §3's list of labels to create nor in a `gh label create` line anywhere.
   */
  it("offers no retired label as a live one", () => {
    const docs = [
      "GLOSSARY.md",
      ADOPTING,
      TRIAGE,
      path.join("docs", "parity.md"),
      path.join("docs", "agents", "ticket-shape.md"),
      path.join("setup", "SETUP.md"),
    ];
    for (const label of ["agent:auto-fixed", "agent:queued"]) {
      expect(labelSection(), label).not.toContain(label);
      for (const doc of docs) {
        expect(fs.readFileSync(doc, "utf8"), `${doc}: ${label}`).not.toMatch(
          new RegExp(`gh label create +"${label}"`),
        );
      }
    }
  });

  /**
   * **`agent:in-progress` retired with #236**, when the trigger labels began
   * staying on while their run works. §3 names it once, where it says `init`
   * deletes it, so it is in no row of the table and no `gh label create` line,
   * and no workflow names it at all.
   */
  it("offers agent:in-progress as nothing but retired", () => {
    const label = "agent:in-progress";
    for (const doc of ["GLOSSARY.md", ADOPTING, TRIAGE, path.join("docs", "parity.md"), path.join("setup", "SETUP.md")]) {
      expect(fs.readFileSync(doc, "utf8"), doc).not.toMatch(new RegExp(`gh label create +"${label}"`));
    }
    for (const row of rows()) expect(row).not.toContain(label);
    for (const file of workflowFiles) expect(fs.readFileSync(file, "utf8"), file).not.toContain(label);
  });

  /**
   * And the labels this repo's own tracker defines are defined once. `init`'s
   * table is held to §3 by `tests/agent-cli.test.ts`; `docs/agents/triage-labels.md`
   * is the third copy, and the first two labels the loop files a stub with come
   * from *its* vocabulary rather than from the `agent:*` one. A colour is
   * harmless to get wrong twice; the **name** is not, and it is the same line
   * that carries both.
   */
  /**
   * **A triaged issue carries one category and one state role** (#609), as
   * upstream's `/triage` has it. `issues-to-prd`'s triage reference tells a
   * reader to apply "a category label (`triage-labels.md`)", so the file it
   * points at lists them, in a table row each.
   */
  it("lists the category roles beside the state roles", () => {
    const triage = fs.readFileSync(TRIAGE, "utf8");
    for (const category of ["bug", "enhancement"]) {
      expect(triage, category).toMatch(new RegExp(`^\\| \`${category}\` \\| \`${category}\` \\|`, "m"));
    }
    expect(triage).toMatch(/one category role and one state role/);
  });

  it("defines a label the same way wherever it is defined twice", () => {
    const LABEL_COMMAND = /^gh label create +"([^"]+)" +--color +(\S+) +--description +"([^"]+)"$/gm;
    const definitionsIn = (file: string): ReadonlyMap<string, string> =>
      new Map(
        [...fs.readFileSync(file, "utf8").matchAll(LABEL_COMMAND)].map(
          ([, name, color, description]) => [name ?? "", `${color} — ${description}`],
        ),
      );

    const adopting = definitionsIn(ADOPTING);
    const triage = definitionsIn(TRIAGE);
    const shared = [...adopting.keys()].filter((name) => triage.has(name));

    expect(shared.length).toBeGreaterThan(0);
    for (const name of shared) expect(triage.get(name)).toBe(adopting.get(name));
  });
});

/**
 * The verdict is machine-readable so a maintainer does not have to read the
 * review — which leaves exactly one thing that has to be written in prose:
 * **what they do about it.** That is the adoption doc's, and it is the copy
 * with no mechanism behind it. A `state` that changed, a description reworded,
 * a fourth state added: the derivation is unit-tested and the doc is not, so
 * the doc is where the loop and what an adopter was told it does come apart.
 *
 * Nothing here checks that the section reads well. What it checks is that the
 * section is about the verdicts the code actually posts — the names, the lines
 * GitHub shows and the states those lines arrive under — so a reader acting on
 * it is acting on this release rather than on the one it was written against.
 *
 * And that the section stays *documentation*. Making `agent-review` a required
 * check is a decision with a repository-wide cost — a verdict that is ever
 * wrong blocks every merge, including the pull requests this loop never
 * reviewed — so it is described for an adopter to take when they trust the
 * verdicts, and nothing here takes it for them.
 */
describe("the adoption doc says what to do with each verdict", () => {
  const ADOPTING = path.join("docs", "ADOPTING.md");

  /** The section, by what its heading is about rather than by its number. */
  const section = (): string =>
    fs
      .readFileSync(ADOPTING, "utf8")
      .split(/^(?=## )/m)
      .find((s) => /^## .*verdict/i.test(s.split("\n")[0] ?? "")) ?? "";

  it("names every verdict, with the line it posts and the state it posts under", () => {
    expect(section(), "docs/ADOPTING.md needs a section whose heading names the verdict").not.toBe(
      "",
    );
    expect(section()).toContain(`\`${VERDICT_CONTEXT}\``);

    const causes = Object.values(CLOSER_LOOK).map((lines) => ({ ...VERDICTS["needs a closer look"], ...lines }));
    for (const row of [...Object.values(VERDICTS), ...causes]) {
      // The heading rather than the key: the heading is what an adopter sees on
      // their own pull requests, and the key is the machine-readable half only
      // `verdict.json` carries. *Needs a closer look*'s three causes share a
      // heading, and the descriptions below are what tell them apart here.
      expect(section()).toContain(row.heading);
      // The description verbatim, because it is what GitHub shows beside the
      // status: a paraphrase here is an adopter told to do something other
      // than what their own pull requests will tell them.
      expect(section()).toContain(row.description);
      expect(section()).toContain(`\`${row.state}\``);
    }
  });

  /**
   * The inbox pair, derived from the states rather than listed. `status:` is a
   * search over the head commit's combined state, so one search per state a
   * verdict can post is what makes the pair exhaustive — a fourth state, or a
   * verdict moved from `failure` to `pending`, leaves open pull requests in
   * neither search and fails here instead.
   */
  it("gives a search per state a verdict posts, so no open pull request is in neither", () => {
    for (const state of new Set(Object.values(VERDICTS).map((row) => row.state))) {
      expect(section()).toContain(`is:pr is:open status:${state}`);
    }
  });

  /**
   * Written where the adopter decides, and nowhere else. Branch protection is
   * repository configuration a caller could reach — `init` runs in their
   * checkout and the loop holds a token — and the point of documenting it is
   * that it is theirs to switch on after the verdicts have earned it.
   */
  it("documents the required check without anything here enabling one", () => {
    expect(section()).toMatch(/required status check/i);

    const SKIPPED = new Set(["node_modules", "dist", "output", ".git", "tests"]);
    const PROTECTION =
      /required_status_checks|required_conversation_resolution|branches\/[^\s"'`]*\/protection|\/rulesets\b/i;

    const sourceUnder = (dir: string): readonly string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const rel = dir === "." ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : sourceUnder(rel);
        return /\.(ts|yml|yaml)$/.test(entry.name) ? [rel] : [];
      });

    const offenders = sourceUnder(".").filter((file) =>
      PROTECTION.test(fs.readFileSync(file, "utf8")),
    );

    expect(offenders).toEqual([]);
  });

  /**
   * The body an adopter reads is now a **record** (#109, decision 8), and the
   * section that tells them what to do with a verdict is where they meet it.
   *
   * Derived from a rendered body rather than transcribed, for the reason the
   * verdict rows above are: the group headings, the badges and the *new* mark
   * are what a maintainer sees on their own pull requests, and a doc that names
   * three groups the renderer no longer writes is a reader looking for
   * something that is not there. Renaming a group is then a failure here rather
   * than a discovery on somebody else's repository.
   */
  it("names the groups, the badges and the *new* mark the body actually renders", () => {
    const labelled = (id: string, label: string, over: Partial<Finding> = {}): PlacedFinding => ({
      id,
      placement: "line",
      finding: {
        title: "the guard runs after the return",
        path: "src/queue.ts",
        line: 206,
        body: `**${label}.** the guard runs after the return`,
        severity: "high",
        ...over,
      },
    });

    // One entry in every group, so every heading a reader can meet is rendered.
    const body = renderDecided({
      verdict: VERDICTS["changes recommended"],
      output: {
        findings: [],
        followUps: [],
        verified: [],
        howChecked: "Ran the suite.",
      },
      placed: [
        labelled("f-open", FIX_BEFORE_MERGE_LABEL),
        labelled("f-missed", PREVIOUSLY_MISSED_LABEL, { severity: "low" }),
      ],
      movedToFollowUps: 0,
      stillOpen: [],
      resolved: [
        { id: "f-done", threadId: "PRRT_one", text: "the cache key omits the tenant", title: "the cache key omits the tenant", anchor: "src/a.ts:1" },
      ],
      followUps: [
        {
          title: "Leak in parse()",
          location: "src/other.ts:88",
          body: "evidence",
          severity: "medium",
        },
      ],
      droppedFollowUps: 0,
    });

    // `<b>` names a group; `Follow-ups` carries a trailing clause in its own
    // summary line, so the name is taken from the bold element rather than
    // from the line.
    const groups = [...body.matchAll(/<summary><b>(.*?)<\/b>/g)].map(([, title]) => title ?? "");
    expect(groups).toEqual([
      "Open",
      "Previously missed",
      "Resolved since last review",
      "Follow-ups",
      "How this was checked",
    ]);
    for (const group of groups) {
      expect(group).not.toBe("");
      expect(section()).toContain(`**${group}**`);
    }

    // The badge as a reader *sees* it, which since #135 is a chip with the word
    // drawn in it: the doc names the word, never the `<img>` tag that carries
    // it, and the alt text is what makes those the same thing.
    for (const severity of SEVERITIES) {
      expect(section()).toContain(severityWord(severity));
      expect(section()).not.toContain(severityBadge(severity));
    }
    expect(section()).toContain("*new*");

    // And the cost of the chip being an image, which is the one thing about the
    // body an adopter is taking on rather than reading: their review comments
    // load it from this repository, and a rename leaves the alt text behind
    // (#135).
    expect(section()).toMatch(/alt text/i);
    expect(section()).toContain("jeffwlawson/agent-workflows");
    expect(section()).toContain(severityAssetPath("high").replace("high", "<rating>"));
  });

  /**
   * Who closes a thread, which #111 moved. An adopter reading a review sees
   * threads open and close without either half naming itself, and the two
   * wrong conclusions are symmetrical: that the fix run's `addressed` reply
   * settled something, or that an open thread means no fix run has been near
   * it. Both are corrected by one sentence, and this is where it has to be.
   */
  it("says the review closes threads and the fix run does not", () => {
    expect(section()).toMatch(/the review[^.]{0,60}resolves\b/i);
    expect(section()).toMatch(/`agent:fix`[^.]{0,80}resolves none/i);
    // And the consequence a reader draws the wrong conclusion from without
    // it: a thread the fix run declined is nobody's to close but yours.
    expect(section()).toMatch(/declined[^.]{0,120}stays open/i);
  });

  /**
   * The second optional gate (#109, decision 11), written under the same rule
   * as the first: described for an adopter to switch on once the resolutions
   * have earned it, and switched on by nothing here. The file scan in the test
   * above is the half that holds the second clause — its pattern covers the
   * setting this one is about.
   */
  it("documents conversation resolution as an optional gate, beside the required check", () => {
    expect(section()).toMatch(/conversation resolution/i);
    // What it costs is the part an adopter cannot infer from GitHub's own
    // wording: the reviewer's resolutions become the merge gate, so a finding
    // the fix run declined holds the merge until a human rules on it.
    expect(section()).toMatch(/declined[^.]{0,200}stay open/i);
  });
});

/**
 * **A count no test reads is a count that goes stale.** The rule this repo
 * already applies to the version tag — prose is the one copy nothing checks,
 * and it sat two releases behind before anyone noticed — applied to the other
 * thing `docs/ADOPTING.md` used to write down nine times: how many workflows
 * there are. Adding the sixth (#50) made all nine wrong in one commit.
 *
 * One survives, and it is the one that is an **argument** rather than a fact:
 * ungrouped, Dependabot opens a pull request per caller, and the point of the
 * paragraph is that this is enough of them to merge some and leave the rest —
 * a repository then calling two releases at once. That sentence needs the
 * arithmetic, so the number stays and is derived here instead, from the
 * callers themselves.
 */
describe("the adoption doc counts nothing a release can falsify", () => {
  const ADOPTING = path.join("docs", "ADOPTING.md");
  const DEPENDABOT = path.join(".github", "dependabot.yml");

  const NUMBERS: Record<string, number> = {
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    eleven: 11,
    twelve: 12,
  };

  it("derives the one count it keeps from the callers it is counting", () => {
    const written = /a\s+release opens \*\*(\w+)\*\* pull requests/.exec(
      fs.readFileSync(ADOPTING, "utf8"),
    );

    expect(
      written?.[1],
      "the grouping paragraph must keep its `a release opens **N** pull requests` sentence",
    ).toBeDefined();
    // Counted in callers, not caller files: Dependabot reads one dependency
    // per `uses:`, and the reference set's two caller files hold six (#225).
    expect(NUMBERS[(written?.[1] ?? "").toLowerCase()]).toBe(
      callers.filter((caller) => path.dirname(caller.file) === CALLER_DIR).length,
    );
  });

  /**
   * Everywhere else is uncounted prose, in the adoption doc and in the
   * Dependabot config's header beside it — that header is written for the same
   * reader and goes stale in the same silence, and it is the file this repo
   * actually runs.
   *
   * One phrase is exempt, and it is exempt for the reason the kept count is
   * kept: *the two `implement` workflows* is a closed pair produced by one
   * design decision (they partition every label event by issue shape), so the
   * number is part of what is being said rather than a tally of a set that
   * grows.
   *
   * The emphasis markers between the number and the noun are skipped, which is
   * not cosmetic: *these six are \*workflow state\** is exactly the count this
   * check was written for and exactly the one it let through (#54), because
   * `\s+(workflows?)` wants the noun adjacent and Markdown had put an asterisk
   * in front of it. A guard that reads as though it covers a site it cannot see
   * is worse than one that never claimed to.
   */
  it("counts callers, workflows and files nowhere else", () => {
    const EXEMPT = ["two `implement` workflows", "two implement workflows"];
    const COUNTED = new RegExp(
      `\\b(${Object.keys(NUMBERS).join("|")})\\b(?:\\s+[\\w\`*-]+){0,2}\\s+[*_\`]*(callers?|workflows?|reusables?|files|pins?)\\b`,
      "gi",
    );

    const offenders = [ADOPTING, DEPENDABOT]
      .flatMap((file) =>
        [...fs.readFileSync(file, "utf8").matchAll(COUNTED)].map((hit) => `${file}: ${hit[0]}`),
      )
      .filter((hit) => !EXEMPT.some((phrase) => hit.includes(phrase)));

    expect(offenders).toEqual([]);
  });
});

/**
 * …and neither can it see the one `actions/*` pin this repository does not run.
 *
 * `README.md` shows the install snippet an adopter copies into a workflow of
 * their own, and Dependabot reads `.github/workflows` only — so that pin is
 * outside everything above. It sat on `@v4` while the workflows moved to `@v7`,
 * two majors, with `npm run verify` green throughout: the same shape as the
 * prose pin `cc997af` fixed, and the reason both are checked rather than
 * remembered.
 *
 * The snippet is also *the auth step*. It declares a registry and no toolchain,
 * which is exactly the step the `package-manager-cache: false` guard exists
 * for — a reader copying it onto `@v5` or later gets the implicit npm cache the
 * reusable half spends thirty lines turning off. So the check is equality with
 * the real step rather than a version match: a documented snippet that differs
 * from what the loop runs is worth less than no snippet.
 */
describe("the README's action pins are the ones this repository runs", () => {
  const README = "README.md";

  /** Every fenced `yaml` block, parsed as the step list it is written as. */
  const stepBlocks = (): readonly Step[] =>
    [...fs.readFileSync(README, "utf8").matchAll(/```yaml\n([\s\S]*?)```/g)]
      .flatMap((m) => {
        const parsed: unknown = parse(m[1] as string);
        return Array.isArray(parsed) ? (parsed as readonly Step[]) : [];
      })
      .filter((step) => (step.uses ?? "").startsWith("actions/"));

  it("pins every documented action at the major the workflows use", () => {
    const documented = stepBlocks().map((step) => step.uses as string);
    const run = new Set(
      workflowFiles.flatMap((file) =>
        stepsOf(file)
          .map((step) => step.uses ?? "")
          .filter((uses) => uses.startsWith("actions/")),
      ),
    );

    expect(documented.length).toBeGreaterThan(0);
    for (const uses of documented) expect([...run]).toContain(uses);
  });

  /** The registry half of `setup-node`, in either place: it names a registry. */
  const authStepsIn = (steps: readonly Step[]): readonly Step[] =>
    steps.filter((step) => step.with?.["registry-url"] !== undefined);

  /**
   * Everything but `node-version` (#335). The reusable names one only when
   * `node-version-file` is `''`, an input a step run by hand has no copy of, so
   * the README names the version itself; the Node half is held to
   * `engines.node` where the workflows are read, not here.
   */
  const registryHalf = (step: Step | undefined): Record<string, unknown> => {
    const { ["node-version"]: _node, ...rest } = step?.with ?? {};
    return rest;
  };

  it("documents the auth step the reusable half actually runs", () => {
    const documented = authStepsIn(stepBlocks());
    const real = authStepsIn(stepsOf(REVIEW));

    expect(documented).toHaveLength(1);
    // Two in review's job, the gate's and the runner's (#420), alike but for
    // the Node.
    expect(real).toHaveLength(2);
    for (const step of real) expect(registryHalf(documented[0])).toEqual(registryHalf(step));
  });
});

/**
 * …and the registry it is pinned *on* is GitHub Packages, not npmjs.
 *
 * That choice adds one thing to every workflow and one thing to every caller,
 * and neither fails in a way that names itself. GitHub Packages has **no
 * anonymous install** — even for a public package — so the install needs a
 * scoped `.npmrc` and a token, and a package the token may not read surfaces as
 * a 401 at `npx` time, which reads like a bad token rather than like the
 * package's access settings (docs/ADOPTING.md §4's cross-repo caveat). A
 * caller's missing `packages: read` is the other half of the same seam and never
 * gets that far: the run is refused before any job starts.
 *
 * Every check here is about that seam. The runner *version* is checked above;
 * this is about whether the pin can be resolved at all.
 */
describe("the runner package is installed from GitHub Packages", () => {
  const PACKAGE_DIR = ".";
  const REGISTRY = "https://npm.pkg.github.com";
  const manifest = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf8")) as {
    readonly name: string;
    readonly publishConfig?: Record<string, string>;
    readonly engines: { readonly node: string };
  };
  /** `@jeffwlawson`, derived — the scope the `.npmrc` entry must be limited to. */
  const SCOPE = manifest.name.split("/")[0] as string;

  /**
   * `access: public` is an npmjs concept and carries no meaning here — package
   * visibility on GitHub Packages follows the repository. Leaving it beside the
   * registry would read as a setting that does something.
   */
  it("publishes to the registry it installs from, and says nothing else", () => {
    expect(manifest.publishConfig).toEqual({ registry: REGISTRY });
  });

  // Indices, not the steps themselves: `stepsOf` re-parses the file on every
  // call, so two lookups never return the same object and `indexOf` finds
  // nothing.
  //
  // The last of each before the runner: review's job runs `review:gate` on a
  // registry and a Node of its own before the checkout (#420), and the
  // runner's are after; fix's publish job sets up its own for `fix:publish`
  // after the runner, on a runner of its own (#468).
  const authIndex = (file: string): number => {
    const runner = runnerStepIndex(file);
    return stepsOf(file).findLastIndex((s, i) => (runner < 0 || i < runner) && (s.with ?? {})["registry-url"] !== undefined);
  };

  const authStep = (file: string): Step | undefined => stepsOf(file)[authIndex(file)];

  /**
   * The hand-over step. Matches `npm exec` as well as `npx`, because the
   * invocation moved to `npm exec --prefix` to stop npx reusing this
   * repository's own checkout as the package (#8). The runner's, by the
   * subcommand it names, where the workflow has one: a command its job runs
   * after it from an early install, as fix's `fix:bundle` does (#472), is not
   * the runner. `follow-ups` has none, and its first command step runs the
   * filing, which `follow-ups:conclude` follows `always()` (#511). And the
   * installed binary run by its path, as fix's runner is, from the install
   * its job holds.
   */
  const runnerStepIndex = (file: string): number => {
    const workflow = path.basename(file, ".yml");
    return stepsOf(file).findIndex((s) => {
      const run = (s.run ?? "").trim();
      const runs = run.startsWith("npm exec") || run.startsWith("npx ") || INSTALLED_BIN.test(run);
      return runs && (!(workflow in RUNNERS) || subcommandRun(s) === workflow);
    });
  };

  /**
   * Scoped, so a caller's own `npm ci` still resolves everything else from
   * npmjs. An unscoped `registry-url` would point *every* install at GitHub
   * Packages, which is a working loop sitting on top of a broken repo.
   */
  it.each(runnerWorkflows)("%s: writes a scoped registry entry, not a global one", (file) => {
    const step = authStep(file);

    expect(step?.uses ?? "").toMatch(/^actions\/setup-node@/);
    expect(step?.with?.["registry-url"]).toBe(REGISTRY);
    expect(step?.with?.["scope"]).toBe(SCOPE);
  });

  /**
   * After the toolchain `setup-node` and before the runner. Both write the same
   * `.npmrc` and the last one wins, so an auth step placed first is one a repo
   * with a Node toolchain silently overwrites — and the toolchain step is the
   * one an adopter may skip entirely, which is why the auth step declares no
   * `node-version-file` of its own.
   */
  it.each(wiredWorkflows())("%s: authenticates after the toolchain, before the run", (file) => {
    const auth = authIndex(file);
    const toolchain = stepsOf(file).findIndex(
      (s) => s.with?.["node-version-file"] !== undefined,
    );

    expect(toolchain).toBeGreaterThanOrEqual(0);
    expect(auth).toBeGreaterThan(toolchain);
    expect(auth).toBeLessThan(runnerStepIndex(file));
    expect(authStep(file)?.with?.["node-version-file"]).toBeUndefined();
  });

  /**
   * And it says so in the one place `setup-node` would otherwise infer it.
   * From v5 the action caches automatically when the repository's
   * `package.json` carries a `packageManager` field, and
   * `package-manager-cache` has defaulted to `true` since that same release
   * (v6 and v7 only widen detection to `devEngines.packageManager`) — so the
   * registry half of `setup-node` starts doing toolchain work the step above
   * was written to own.
   *
   * For an adopter whose manifest names npm with **no root lockfile**, the
   * restore throws `Dependencies lock file is not found` and the step fails
   * before the runner starts, which means no `failure_reason.txt` and a run
   * reporting `(no reason file written)` — a signature `CODING_STANDARDS.md` already has
   * two unrelated causes for. It would also add a cache save to a
   * `pull_request_target` job. This repository cannot reproduce it: it declares
   * only `engines`, never `packageManager`, so the caching never fires here and
   * the setting changes no behaviour in this repo's own runs. It was written at
   * the `@v4` pin, which had no such input; from `@v7` the input exists and is
   * honoured, so the guard is live for an adopter and still silent here.
   *
   * Both halves in one test on purpose. The input alone would stay green if
   * someone later gave the auth step a toolchain, at which point it is
   * redundant and describes nothing. The pair is the invariant: *this step does
   * no toolchain work, and says so.*
   */
  it.each(runnerWorkflows)("%s: opts out of the implicit toolchain cache", (file) => {
    const step = authStep(file);

    expect(step?.with?.["package-manager-cache"]).toBe(false);
    expect(step?.with?.["node-version-file"]).toBeUndefined();
  });

  /**
   * The runner runs on a Node its own manifest accepts (#335). The package
   * declares `engines.node`, and a step that names no Node at all runs it on
   * whatever the image ships, which drifts by itself: follow-ups ran v22 under
   * a `>=24` floor, logging `EBADENGINE` and working only because nothing it
   * imported needed 24 yet. The day something did, it would die loading, before
   * it could write `failure_reason.txt`.
   *
   * The floor's major is what a step is held to: one naming a bare major
   * gets that line's latest release, above a minor the floor names (#460).
   *
   * So the last `setup-node` before the run that names a Node decides it, and
   * there has to be one, **for each value of `node-version-file`, with and
   * without a `mise.toml`** (#836): a step gated on that input naming a file
   * only names a Node when it is set and mise did not run, so otherwise the
   * toolchain step is skipped and something else must name one. The mise
   * step names the adopter's file, as `node-version-file` does, only where the
   * `mise.toml` has a Node in it; where it has none, mise adds nothing to `PATH`
   * for Node and an earlier step's Node is still the one the run gets. Where it
   * has one, that file decides: a step after it naming a version would put its
   * Node first on `PATH`, under the adopter's `setup:` Node, and the agent and
   * its verify command would run on a Node `setup:` never saw (#847).
   * Read with each input and each finding, by evaluating the expression
   * shapes these files use and refusing any other, so a third shape is a
   * failure here rather than a guess. A `node-version` is held to the floor; a
   * `node-version-file` is the adopter's toolchain input, which this file
   * cannot read the far end of.
   */
  const NODE_VERSION_FILE_SET = "inputs.node-version-file != ''";
  const MISE_NOT_FOUND = "steps.mise.outputs.found != 'true'";
  const NODE_VERSION_FALLBACK =
    /^\$\{\{ inputs\.node-version-file == '' && steps\.mise\.outputs\.found != 'true' && '([^']*)' \|\| '' \}\}$/;

  /** A `mise.toml` or none, and whether the one there names a Node. */
  type Mise = "none" | "names node" | "names no node";

  /** What a step names for the Node with the input at `input` and `mise`: a version, a file, or nothing. */
  const nodeNamedBy = (
    step: Step,
    input: string,
    mise: Mise,
  ): { readonly version: string } | { readonly file: string } | undefined => {
    if ((step.uses ?? "").startsWith("jdx/mise-action@")) return mise === "names node" ? { file: "mise.toml" } : undefined;
    if (!(step.uses ?? "").startsWith("actions/setup-node@")) return undefined;
    if (input === "" && (step.if ?? "").includes(NODE_VERSION_FILE_SET)) return undefined;
    if (mise !== "none" && (step.if ?? "").includes(MISE_NOT_FOUND)) return undefined;
    const file = step.with?.["node-version-file"];
    const raw = step.with?.["node-version"];
    let version: string | undefined;
    if (raw !== undefined) {
      const text = String(raw);
      if (text.includes("${{")) {
        const fallback = NODE_VERSION_FALLBACK.exec(text);
        expect(fallback, `an expression this test cannot evaluate: ${text}`).not.toBeNull();
        version = input === "" && mise === "none" ? fallback?.[1] : "";
      } else {
        version = text;
      }
    }
    if (version !== undefined && version !== "") return { version };
    if (file !== undefined && String(file) !== "") return { file: String(file) };
    return undefined;
  };

  it.each(
    runnerWorkflows.flatMap((file) =>
      ["", ".nvmrc"].flatMap((input) =>
        (stepsOf(file).some((s) => (s.uses ?? "").startsWith("jdx/mise-action@"))
          ? (["none", "names node", "names no node"] as const)
          : (["none"] as const)
        ).map((mise) => [file, input, mise] as const),
      ),
    ),
  )(
    "%s: runs the runner on a Node the package's engines accept, with node-version-file %j and a mise.toml that %s",
    (file, input, mise) => {
      const floor = Number(/^>=(\d+)(?:\.\d+){0,2}$/.exec(manifest.engines.node)?.[1]);
      const naming = stepsOf(file)
        .slice(0, runnerStepIndex(file))
        .map((s) => nodeNamedBy(s, input, mise))
        .filter((n) => n !== undefined);
      const decides = naming[naming.length - 1];

      expect(floor).toBeGreaterThan(0);
      expect(decides, `${file} runs the runner on the image's Node`).toBeDefined();
      if (mise === "names node") {
        expect(decides, `${file} runs the runner on a Node over the one mise.toml names`).toEqual({ file: "mise.toml" });
      }
      if (decides !== undefined && "version" in decides) {
        expect(Number(/^(\d+)/.exec(decides.version)?.[1])).toBeGreaterThanOrEqual(floor);
      }
    },
  );

  /**
   * Gated exactly as the run it exists for. An ungated auth step would run on
   * every refusal — cheap, but it is the same `setup-node` the refusal checks
   * elsewhere in this file assert a refused run never reaches.
   */
  it.each(runnerWorkflows)("%s: is gated the same as the run it serves", (file) => {
    expect(authStep(file)?.if).toBe(stepsOf(file)[runnerStepIndex(file)]?.if);
  });

  /**
   * `review:gate` runs before the checkout (#420), so before the adopter's
   * toolchain and the runner's auth step: its own `setup-node` comes first,
   * naming the registry and a Node the package's engines accept, and the gate
   * is handed the token the install reads. Ungated, as the gate is: it is the
   * guard. Between them only the step that keeps that registry to the
   * package's steps (#429).
   */
  it("review.yml: sets up Node and the registry for the gate, before it", () => {
    const steps = stepsOf(REVIEW);
    const gate = steps.findIndex((s) => s.id === "gate");
    const node = steps[gate - 2];

    expect(steps[gate - 1]?.id).toBe("npmrc");
    const floor = Number(/^>=(\d+)(?:\.\d+){0,2}$/.exec(manifest.engines.node)?.[1]);

    expect(node?.uses ?? "").toMatch(/^actions\/setup-node@/);
    expect(node?.if).toBeUndefined();
    expect(node?.with?.["registry-url"]).toBe(REGISTRY);
    expect(node?.with?.["scope"]).toBe(SCOPE);
    expect(node?.with?.["package-manager-cache"]).toBe(false);
    expect(Number(node?.with?.["node-version"])).toBeGreaterThanOrEqual(floor);
    expect(steps[gate]?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(gate).toBeLessThan(steps.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@")));
  });

  /**
   * **The package's registry reaches the package's steps alone** (#429). In
   * the two jobs that set it up ahead of the adopter's toolchain, `setup-node`
   * exports `NPM_CONFIG_USERCONFIG`, pointing at the `.npmrc` it wrote, to
   * every later step, so the adopter's *Install dependencies* would read that
   * file instead of `~/.npmrc`, and a login it keeps there would go unread.
   * So the step straight after takes it back out of the job's env, to npm's
   * default, and hands the path on as an output; each step that installs or
   * runs the package, until a later registry step sets it up again, is handed
   * that path and nothing written by hand.
   */
  it.each([
    ["review", "Set up Node for the gate"],
    ["red-check", "Set up Node for the package"],
  ] as const)("review.yml: %s keeps the package's registry from the adopter's install", (id, setup) => {
    const steps = jobNamed(REVIEW, id).steps ?? [];
    const names = steps.map((s) => s.name ?? "");
    const node = names.indexOf(setup);
    const keep = steps[node + 1];
    const install = names.indexOf("Install dependencies");
    const reauth = steps.findIndex((s, i) => i > node && s.with?.["registry-url"] !== undefined);
    const until = reauth === -1 ? steps.length : reauth;

    expect(steps[node]?.with?.["registry-url"]).toBe(REGISTRY);
    expect(keep?.id).toBe("npmrc");
    expect(keep?.if).toBeUndefined();
    expect(keep?.run ?? "").toContain('echo "userconfig=${NPM_CONFIG_USERCONFIG}" >> "$GITHUB_OUTPUT"');
    expect(keep?.run ?? "").toContain('echo "NPM_CONFIG_USERCONFIG=${HOME}/.npmrc" >> "$GITHUB_ENV"');

    expect(install).toBeGreaterThan(node + 1);
    expect(install).toBeLessThan(until);
    expect(steps[install]?.env ?? {}).not.toHaveProperty("NPM_CONFIG_USERCONFIG");
    expect(jobNamed(REVIEW, id).env ?? {}).not.toHaveProperty("NPM_CONFIG_USERCONFIG");

    const runsPackage = steps
      .slice(node + 2, until)
      .filter((s) => /^npm (exec|install) .*@jeffwlawson\/agent-workflows@/.test((s.run ?? "").trim()));
    expect(runsPackage.length).toBeGreaterThan(0);
    for (const step of runsPackage) {
      expect(step.env?.["NPM_CONFIG_USERCONFIG"], step.name).toBe("${{ steps.npmrc.outputs.userconfig }}");
    }
    // The red check hands the token to its install alone, and runs both
    // commands from that install, after which the PR's code has run.
    const asking = id === "red-check" ? runsPackage.filter((s) => (s.run ?? "").startsWith("npm install")) : runsPackage;
    expect(asking.length).toBeGreaterThan(0);
    for (const step of asking) {
      expect(step.env?.["NODE_AUTH_TOKEN"], step.name).toBe("${{ secrets.GITHUB_TOKEN }}");
    }
  });

  /**
   * `setup-node` writes `_authToken=${NODE_AUTH_TOKEN}` into the `.npmrc`
   * literally, so the variable is not optional — without it npm leaves the
   * `${NODE_AUTH_TOKEN}` unexpanded (only `${NAME?}` falls back to empty) and
   * sends that literal to GitHub Packages, which has no anonymous read.
   *
   * v7 removed the dummy `NODE_AUTH_TOKEN` export v4 emitted
   * (`XXXXX-XXXXX-XXXXX-XXXXX`), so the symptom moved: it used to be a token
   * that was never a token, and is now an unresolved `${NODE_AUTH_TOKEN}` and a
   * plain 401. Neither reads as "nobody set the env".
   *
   * Except a runner that runs its job's early install by path, as fix's does:
   * it asks the registry for nothing, and the install is its job's one step
   * holding the token.
   */
  it.each(runnerWorkflows)("%s: hands the runner step a token where it installs", (file) => {
    const step = stepsOf(file)[runnerStepIndex(file)];

    if (INSTALLED_BIN.test((step?.run ?? "").trim())) expect(step?.env ?? {}).not.toHaveProperty("NODE_AUTH_TOKEN");
    else expect(step?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  /**
   * And the scope that makes that token able to read. Asserted on both halves
   * for the reason the generic permissions check is: the callee's is the bound
   * and the caller's is the grant, and a permission declared only in the callee
   * grants nothing at all.
   */
  it.each(runnerWorkflows)("%s: bounds packages: read", (file) => {
    expect(jobOf(file).permissions?.["packages"]).toBe("read");
  });

  it.each(eachCaller(callers))("%s: grants packages: read", (_name, caller) => {
    expect(caller.job.permissions?.["packages"]).toBe("read");
  });
});

/**
 * The publish side of the same registry (jeffwlawson/winget-manifest-lint#113
 * review). One workflow, one tag shape, two guards.
 *
 * **The trigger is the load-bearing part.** `workflow_dispatch` only registers
 * for workflows present on the *default branch*, so a dispatch-triggered publish
 * could not be run until the pull request adding it had merged — and a pull
 * request that pins a version cannot merge until that version resolves, or it
 * takes every agent run down at `npx`. A tag push runs the workflow from the
 * **tagged commit**, which is the only thing that makes the first publish
 * possible from a branch.
 */
describe("the runner package is published from a tag push", () => {
  const FILE = path.join(WORKFLOW_DIR, "publish.yml");
  const doc = (): Workflow => workflowOf(FILE);

  it("triggers on the prefixed tag, and on nothing that needs a merge first", () => {
    expect(doc().on?.push?.tags).toEqual(["v*"]);
    // The prefix, not a bare `v*`: this repo's headline artifact is the linter,
    // and one tag namespace for two version lines conflates them.
    expect(doc().on?.workflow_dispatch).toBeUndefined();
  });

  /**
   * Two tags pushed close together must not race the registry, and a
   * half-cancelled publish is worse than a queued one — hence first-come rather
   * than the `cancel-in-progress: true` that reads as tidier.
   */
  it("serialises publishes without cancelling one", () => {
    expect(doc().concurrency?.group).toBe("publish");
    expect(doc().concurrency?.["cancel-in-progress"]).toBe(false);
  });

  /**
   * `contents: write` is for the Release (#561): creating it and uploading the
   * tarball are both writes to the repository's contents. Nothing else in the
   * job writes there.
   */
  it("takes packages: write and contents: write for the Release, and nothing more", () => {
    expect(jobOf(FILE).permissions).toEqual({ contents: "write", packages: "write" });
  });

  /**
   * One tarball (#561): the check, the publish and the Release all read the file
   * the pack step made, so what the registry serves, what the Release offers and
   * what was held to the lockfile are the same bytes. Before, the check packed
   * with `--ignore-scripts` and `npm publish` packed again with the build.
   */
  it("packs once, and checks, publishes and attaches that one file", () => {
    const steps = stepsOf(FILE);
    const packs = steps.filter((s) => (s.run ?? "").includes("npm pack"));
    const pack = steps.findIndex((s) => s.id === "pack");
    const tarball = "${{ steps.pack.outputs.tarball }}";
    const reader = (pattern: RegExp): number => steps.findIndex((s) => pattern.test(s.run ?? ""));
    const check = reader(/bundled-tree\.ts "\$unpacked\//);
    const publish = reader(/npm publish/);
    const release = reader(/gh release upload/);

    expect(packs).toHaveLength(1);
    expect(packs[0]?.id).toBe("pack");
    expect(packs[0]?.run ?? "").not.toContain("--ignore-scripts");
    expect(packs[0]?.run ?? "").toContain('"tarball=');
    for (const at of [check, publish, release]) {
      expect(at).toBeGreaterThan(pack);
      expect(steps[at]?.env?.["TARBALL"]).toBe(tarball);
    }
    expect(steps[publish]?.run ?? "").toContain('npm publish "$TARBALL"');
    expect(steps[release]?.run ?? "").toContain('"$TARBALL"');
    expect(steps[release]?.run ?? "").toContain('"${TARBALL}.sha256"');
  });

  /**
   * A tag the registry already has still gets its Release: a run whose publish
   * succeeded and whose Release step failed is re-run, and the re-run has to
   * finish the job. So the pack, the check and the Release are not behind the
   * preflight, and on that path the pack fetches the published file rather than
   * building a second one. The Release step adds only what is missing.
   */
  it("attaches to the Release whether or not the version was already published", () => {
    const steps = stepsOf(FILE);
    const pack = steps.find((s) => s.id === "pack");
    const release = steps.find((s) => (s.run ?? "").includes("gh release upload"));

    expect(pack?.if).toBeUndefined();
    expect(pack?.env?.["ALREADY_PUBLISHED"]).toBe("${{ steps.preflight.outputs.already-published }}");
    expect(release?.if).toBeUndefined();
    expect(release?.run ?? "").toContain("gh release view");
    expect(release?.run ?? "").toContain("gh release create");
  });

  /**
   * The Release's body (#621): the install sentence and the *Adopter action*
   * section `scripts/release-notes.ts` builds from the tag's history, passed to
   * `gh release create` by file, and built only where the Release is absent,
   * so a re-run that finds it present leaves its body alone.
   */
  it("builds the Release body with the release-notes script, only on creation, and passes it by file", () => {
    const release = stepsOf(FILE).find((s) => (s.run ?? "").includes("gh release create"));
    const run = release?.run ?? "";
    const created = /if ! gh release view "\$TAG" >\/dev\/null 2>&1; then\n([\s\S]*?)\n\s*fi\n/.exec(run)?.[1] ?? "";

    expect(created).toMatch(/node scripts\/release-notes\.ts "\$TAG" > "\$notes"/);
    expect(created).toMatch(/gh release create "\$TAG" --verify-tag --title "\$TAG" --notes-file "\$notes"/);
    expect(run).not.toMatch(/--notes /);
    expect(run.match(/release-notes\.ts/g)).toHaveLength(1);
    expect(run.match(/gh release create/g)).toHaveLength(1);
    expect(stepsOf(FILE).find((s) => (s.uses ?? "").startsWith("actions/checkout@"))?.with?.["fetch-depth"]).toBe(0);
  });

  /**
   * The service host's assets (#856, ADR 0013): the deploy bundle and its
   * digest, packed by the script `ci.yml` runs on every change, and the
   * cumulative `release-manifest.json` the release-notes script writes in
   * manifest mode. Packed before the publish, so a failure ships nothing, and
   * ungated, so a re-run on a published tag still attaches them; the Release
   * step uploads each only where it is missing, beside the npm tarball's two.
   */
  it("packs the deploy bundle and the release manifest, and attaches them beside the tarball", () => {
    const steps = stepsOf(FILE);
    const service = steps.findIndex((s) => s.id === "service");
    const publish = steps.findIndex((s) => /npm publish/.test(s.run ?? ""));
    const release = steps.findIndex((s) => /gh release upload/.test(s.run ?? ""));
    const run = steps[service]?.run ?? "";
    const upload = steps[release]?.run ?? "";

    expect(service).toBeGreaterThan(steps.findIndex((s) => s.id === "version"));
    expect(service).toBeLessThan(publish);
    expect(steps[service]?.if).toBeUndefined();
    expect(steps[service]?.env?.["VERSION"]).toBe("${{ steps.version.outputs.version }}");
    expect(steps[service]?.env?.["TAG"]).toBe("${{ github.ref_name }}");
    expect(run).toContain('bundle=$(node scripts/deploy-bundle.ts "$VERSION" "$assets")');
    expect(run).toContain('node scripts/release-notes.ts --manifest "$TAG" > "${assets}/release-manifest.json"');
    expect(run).toContain('"bundle=${bundle}"');
    expect(run).toContain('"manifest=${assets}/release-manifest.json"');

    expect(steps[release]?.env?.["BUNDLE"]).toBe("${{ steps.service.outputs.bundle }}");
    expect(steps[release]?.env?.["MANIFEST"]).toBe("${{ steps.service.outputs.manifest }}");
    expect(upload).toContain('for file in "$TARBALL" "${TARBALL}.sha256" "$BUNDLE" "${BUNDLE}.sha256" "$MANIFEST"; do');
    expect(upload).toContain('if grep -qxF "$name" <<< "$attached"; then');
    expect(upload.match(/gh release upload/g)).toHaveLength(1);
  });

  /**
   * A re-run whose first run attached the deploy bundle but not its digest
   * (fu-096c2947): the bundle packed again need not be the same bytes (a
   * later Node's `gzipSync`, a runner's `git archive`), so the digest is
   * written from the attached bundle, downloaded, before anything is uploaded.
   */
  it("writes the bundle's digest from an attached bundle on a re-run", () => {
    const upload = stepsOf(FILE).find((s) => /gh release upload/.test(s.run ?? ""))?.run ?? "";
    const download = upload.indexOf('gh release download "$TAG" --pattern "$bundle_name" --dir "$bundle_dir" --clobber');

    expect(upload).toContain('bundle_name=$(basename "$BUNDLE")');
    expect(download).toBeGreaterThan(upload.indexOf('if grep -qxF "$bundle_name" <<< "$attached"; then'));
    expect(upload.indexOf('sha256sum "$bundle_name" > "${bundle_name}.sha256"')).toBeGreaterThan(download);
    expect(upload.indexOf("for file in")).toBeGreaterThan(download);
  });

  /**
   * The Release steps name no repository or owner: the repository and the tag
   * come from the run's own context, so the workflow reads the same in a fork.
   */
  it("names the Release's repository and tag from the run's context", () => {
    const release = stepsOf(FILE).find((s) => (s.run ?? "").includes("gh release upload"));

    expect(release?.env?.["GH_REPO"]).toBe("${{ github.repository }}");
    expect(release?.env?.["TAG"]).toBe("${{ github.ref_name }}");
    expect(release?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
    expect(JSON.stringify(release)).not.toContain("jeffwlawson");
  });

  /**
   * The tokenless install, checked as an adopter would run it: the asset's URL,
   * with no registry credentials, held to the lockfile like the registry
   * install, and the attached digest checked against the attached file.
   */
  it("installs the attached tarball with no registry credentials and checks its digest", () => {
    const step = stepsOf(FILE).find((s) => (s.run ?? "").includes("releases/download"));

    expect(step?.env?.["NODE_AUTH_TOKEN"]).toBe("");
    expect(step?.env?.["NPM_CONFIG_USERCONFIG"]).toBeDefined();
    expect(step?.run ?? "").toContain("sha256sum -c");
    expect(step?.run ?? "").toContain("bundled-tree.ts");
    expect(step?.run ?? "").toContain("${GITHUB_REPOSITORY}");
  });

  /**
   * The job can write contents (#561), so the checkout leaves no token in
   * `.git/config` for a later step, `npm ci`'s install scripts among them, to
   * push with. The ancestor check's fetch is the one git call after it, and
   * carries the token in its own environment only.
   */
  it("persists no checkout token, and hands the fetch its own", () => {
    const steps = stepsOf(FILE);
    const checkout = steps.find((s) => (s.uses ?? "").startsWith("actions/checkout@"));
    const fetch = steps.find((s) => (s.run ?? "").includes("git fetch"));

    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(fetch?.env?.["GITHUB_TOKEN"]).toBe("${{ github.token }}");
    expect(fetch?.run ?? "").toContain("GIT_CONFIG_VALUE_0=");
    expect(fetch?.run ?? "").toContain("::add-mask::");
  });

  /**
   * The registry install check only reads, so it is not behind the preflight: a
   * run whose Release step failed after the publish is re-run with the version
   * already published, and a gated check would then never run for it.
   */
  it("checks the registry install whether or not this run published", () => {
    const check = stepsOf(FILE).find((s) => (s.run ?? "").includes("npm exec"));

    expect(check).toBeDefined();
    expect(check?.if).toBeUndefined();
  });

  /**
   * The two guards, in order and both present. They catch different mistakes: a
   * tag that names a version the package does not claim (unfindable once
   * published), and a tag that names a version the registry already has
   * (re-pushing a moved tag, which should be a no-op rather than a 409 surfacing
   * as a red run). Neither substitutes for the other.
   */
  it("checks the tag against the manifest before it checks the registry", () => {
    const steps = stepsOf(FILE);
    const version = steps.findIndex((s) => s.id === "version");
    const preflight = steps.findIndex((s) => s.id === "preflight");

    expect(version).toBeGreaterThanOrEqual(0);
    expect(steps[version]?.run ?? "").toContain("::error::");
    expect(steps[version]?.run ?? "").toContain("exit 1");
    expect(preflight).toBeGreaterThan(version);
    expect(steps[preflight]?.run ?? "").toContain("npm view");
  });

  it("publishes only when the preflight says the version is new", () => {
    const publish = stepsOf(FILE).find((s) => (s.run ?? "").includes("npm publish"));

    expect(publish?.if).toBe("steps.preflight.outputs.already-published == 'false'");
    expect(publish?.["working-directory"]).toBeUndefined();
    expect(publish?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  /**
   * The guard that is deliberately *not* here: requiring the tagged commit to be
   * reachable from the default branch. It would have blocked the bootstrap tag,
   * which had to be pushed on a pull request's head — the whole reason the
   * trigger is a tag push. A `TODO` naming it and its reason is the difference
   * between a deferred guard and a forgotten one, so the note is held in place
   * rather than left to be tidied away by the next reader.
   */
  /**
   * The guard is now present rather than owed. It was absent for exactly one
   * release: while this package lived inside the linter repo, the first publish
   * had to be tagged on a pull request head — the single commit an ancestor
   * check would reject — so the workflow carried a `TODO` instead. The
   * migration removed the bootstrap, and the guard landed with it.
   *
   * Asserted as a real step rather than as prose, because the failure it
   * prevents is publishing from a commit that never reached the default branch,
   * which leaves no trace on the registry afterwards.
   */
  it("refuses a tag on a commit that never reached the default branch", () => {
    const text = fs.readFileSync(FILE, "utf8");

    expect(text).toContain("merge-base --is-ancestor");
    expect(text).not.toMatch(/#\s*TODO/);

    // A shallow clone has no merge-base to compute against, and `--is-ancestor`
    // on a truncated history answers confidently and wrongly.
    const checkout = stepsOf(FILE).find((s) => (s.uses ?? "").startsWith("actions/checkout"));
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
  });
});

/**
 * `ci.yml`'s packaging guards (#856): the npm tarball still carries no test
 * and no deploy script, and the deploy tree ships as the Release's deploy
 * bundle instead, packed here by the script `publish.yml` packs it with, so a
 * change that breaks the bundle is red before a tag.
 */
describe("CI guards both packages", () => {
  const FILE = path.join(WORKFLOW_DIR, "ci.yml");

  it("keeps tests and deploy scripts out of the npm tarball", () => {
    const guard = stepsOf(FILE).find((s) => (s.run ?? "").includes("npm pack --dry-run"));
    const run = guard?.run ?? "";

    expect(run).toContain("/^deploy\\//.test(p)");
    expect(run).toContain("/(^|\\/)tests?\\//.test(p)");
    expect(run).toContain("exit 1");
  });

  it("packs the deploy bundle with publish.yml's script and checks its digest", () => {
    const steps = stepsOf(FILE);
    const bundle = steps.find((s) => (s.run ?? "").includes("scripts/deploy-bundle.ts"));
    const run = bundle?.run ?? "";

    expect(bundle?.if).toBeUndefined();
    expect(run).toContain("set -euo pipefail");
    expect(run).toContain('bundle=$(node scripts/deploy-bundle.ts "$version" "${RUNNER_TEMP}/service")');
    expect(run).toContain("sha256sum -c");
    expect(steps.findIndex((s) => s === bundle)).toBeGreaterThan(steps.findIndex((s) => s.run === "npm ci"));
  });

  /**
   * The shellcheck step (#858), run with a `shellcheck` that records what it
   * is handed: every shell script of the deploy tree at any depth, the front
   * door, `lib.sh`, the host adapters and their scripts, the box's scripts and
   * the compatibility shims, and one with no `.sh` whose first line names
   * bash, such as the box's root-run control helper; nothing else.
   */
  describe("runs shellcheck over every script of the deploy tree", () => {
    const shellcheck = (cwd: string): string[] => {
      const step = stepsOf(FILE).find((s) => s.name === "The deploy scripts pass shellcheck");
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ci-shellcheck-"));
      try {
        const handed = path.join(bin, "handed");
        fs.writeFileSync(path.join(bin, "shellcheck"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >"${handed}"\n`, { mode: 0o755 });
        execFileSync("bash", ["-c", step?.run ?? "exit 1"], {
          cwd,
          stdio: "ignore",
          timeout: SUBPROCESS_TIMEOUT,
          env: { PATH: `${bin}:${process.env["PATH"] ?? ""}` },
        });
        return fs.readFileSync(handed, "utf8").split("\n").filter(Boolean);
      } finally {
        fs.rmSync(bin, { recursive: true, force: true });
      }
    };

    it("hands it every .sh file under deploy/, as the tree holds them, and the box's control helper, which has no .sh (#860)", () => {
      const handed = shellcheck(process.cwd());
      const tree = [
        ...(fs.readdirSync("deploy", { recursive: true, withFileTypes: true }) as fs.Dirent[])
          .filter((entry) => entry.isFile() && entry.name.endsWith(".sh"))
          .map((entry) => path.join(entry.parentPath, entry.name)),
        "deploy/box/agent-box-ctl",
      ].sort();

      expect(handed[0]).toBe("-S");
      expect(handed.slice(2)).toEqual(tree);
      for (const file of ["deploy/agent-service.sh", "deploy/lib.sh", "deploy/host/unraid.sh", "deploy/host/unraid/upgrade.sh", "deploy/box/install-box.sh", "deploy/box/agent-box-ctl", "deploy/unraid/upgrade.sh"]) {
        expect(handed).toContain(file);
      }
    });

    it("hands it a script with no .sh whose first line names bash, and leaves other files out", () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ci-shellcheck-tree-"));
      try {
        const files: Record<string, string> = {
          "deploy/agent-service.sh": "#!/usr/bin/env bash\n",
          "deploy/box/agent-box-ctl": "#!/usr/bin/env bash\n",
          "deploy/box/sbin-helper": "#!/bin/bash\n",
          "deploy/unraid/README.md": "# Deploying\n",
          "deploy/agent-service.conf.example": "#BOX_IP=\n",
          "deploy/box/notes": "bash is mentioned here, not on a first line\n",
        };
        for (const [file, text] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true });
          fs.writeFileSync(path.join(scratch, file), text);
        }

        expect(shellcheck(scratch).slice(2)).toEqual(["deploy/agent-service.sh", "deploy/box/agent-box-ctl", "deploy/box/sbin-helper"]);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });
  });
});

/**
 * Every `gh` in the shipped **runner** surface arrives as argv, never as text a
 * shell re-parses: `gh()` or `safeGh()`, both of which pass an argv array and
 * never spawn a shell. Same rule as `git` (issue
 * jeffwlawson/winget-manifest-lint#75), and the same reason: a value that
 * reaches a subprocess as syntax is a value someone else can write. The
 * workflow half ships too and reaches `gh` from bash; there the boundary is a
 * quoted env var (`gh pr edit "$PR_NUMBER"`), not argv, and this test says
 * nothing about it.
 *
 * This test is the record, and the record is the point. Three sites once
 * interpolated into a shell string, and the only thing keeping a crafted issue
 * reference out of `/bin/sh` was a `\d+` capture in review-context.ts — a
 * control three files from the interpolation it protected (#2). #9 fixed two of
 * them and deleted the comment in `shared/common.ts` that had described the
 * whole class — correctly, since the sites it named were gone, except that the
 * third one (`update-branch.ts`'s `gh pr view`) went from documented to
 * invisible in the same change (#10). A prose note only covers the sites its
 * author knew about on the day; a grep goes on reading the file after everyone
 * has stopped.
 *
 * Comment lines are excluded on purpose, so that this class can go on being
 * described in prose. It was described on `safeSh` — the helper a reader
 * reaching for a swallowing shell command arrived at, and by then the only
 * caller of it was a `gh` call. #12 deleted the helper rather than leave a
 * documented, blessed-looking invitation to write the fourth site, and this
 * comment is where its note landed — with a short one on `sh`, which is where a
 * reader reaching for a shell arrives now that the swallowing wrapper is gone.
 */
describe("every gh call reaches argv, never a shell", () => {
  // `sh(`, `safeSh(` or `execSync(` opening a string that names `gh` before it
  // closes. Deliberately not anchored to a command name after `gh`: the defect
  // is the shell, whatever is being run through it. `safeSh` names nothing that
  // exists since #12 and stays here anyway — a re-introduction under the old
  // name is the exact shape this is for, and dropping it would exempt it.
  //
  // A grep, and priced as one. Matching is per line and `[^`'"]*` stops at the
  // first quote, so at least three shapes pass: the call hand-wrapped so the
  // string starts on the next line; the command built into a variable first
  // (`const cmd = `gh …`; sh(cmd)`); and an env prefix that closes a quote on
  // the way (`sh(`GH_TOKEN="x" gh …`)`). Catching those means parsing TypeScript,
  // at which point this stops being a grep and starts being a thing to maintain.
  // What it does catch is the shape that actually regressed, on arrival rather
  // than at review — which is the whole of the claim.
  const SHELLED_GH = /\b(?:safeSh|sh|execSync)\(\s*[`'"][^`'"]*\bgh\b/;
  const sources = sandcastleFiles.filter((file) => file.endsWith(".ts"));

  // The whole scan, not just the pattern — trim, then drop comment lines, then
  // match. The controls below go through this rather than calling the regex, so
  // that the exclusion is under the same guard the pattern is: widening it to
  // `line.includes("//")` exempts every offender carrying a trailing comment,
  // and a regex-only control would stay green while it did.
  const offendersIn = (text: string): { line: string; n: number }[] =>
    text
      .split("\n")
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      .filter(({ line }) => !line.startsWith("*") && !line.startsWith("//"))
      .filter(({ line }) => SHELLED_GH.test(line));

  it("finds sources to check", () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  /**
   * "Matched nothing" is only a result if the pattern can match something, and
   * after #12 nothing in the tree exercises it any more — the three sites are
   * fixed and the helper that carried two of them is deleted. Without a control
   * the grep could be narrowed to nothing at all, by an edit as small as pruning
   * a name that no longer resolves, and every file would still report clean.
   */
  it.each([
    "return safeSh(`gh api repos/${ghRepo}/issues/${n}`);",
    "const body = sh(`gh pr view ${prNumber} --json body`);",
    'execSync("gh issue comment 1 --body-file -")',
    "    const body = sh(`gh pr view ${prNumber} --json body`); // trusted, honest",
  ])("catches %s", (offender: string) => {
    expect(offendersIn(offender)).toHaveLength(1);
  });

  // The forms that are the point of the rule, plus a literal `git` through `sh`
  // — live across the runner surface and deliberately untouched (#12), so a
  // pattern that started failing them would be reported as a defect here rather
  // than once per call site.
  it.each([
    'safeGh(["pr", "view", prNumber, "--json", "title,body"])',
    "gh([`api`, `repos/${ghRepo}/issues/${n}`])",
    'sh("git rev-parse HEAD")',
  ])("passes %s, which reaches argv", (allowed: string) => {
    expect(offendersIn(allowed)).toEqual([]);
  });

  // The exclusion is the other half, and it is deliberate: this class has to be
  // describable in prose, including in the doc comment on `sh` that now carries
  // the note. Indented, because that is how a doc comment arrives — dropping the
  // trim would report every file that explains the rule as breaking it.
  it.each([
    " * or `safeSh(`gh api …`)`, which is the shape this forbids",
    "    // was `const body = sh(`gh pr view …`)` before #9",
  ])("exempts %s, which only describes it", (prose: string) => {
    expect(offendersIn(prose)).toEqual([]);
  });

  it.each(sources)("%s: reaches gh through argv", (file: string) => {
    const offenders = offendersIn(fs.readFileSync(file, "utf8")).map(
      ({ line, n }) => `${file}:${n} ${line}`,
    );

    expect(offenders).toEqual([]);
  });
});

/**
 * `.sandcastle/` is the agent loop, and the loop is the deliverable
 * (jeffwlawson/winget-manifest-lint#88) — it ships to other repos rather than
 * living in this one. So nothing in it may name this repo's domain, and nothing
 * in it may name this repo's toolchain.
 *
 * The seam that replaces both already exists and is load-bearing: every prompt
 * reads `GLOSSARY.md` first and already has the project instructions in its context (#638),
 * so what is specific to a repo lives with the adopter rather than with the
 * template. The prompts point at those two files; the files answer.
 *
 * These are deliberately mechanical. De-domaining is a one-off edit anyone can
 * do; *staying* de-domained is a habit, and the next prompt written under
 * deadline will be written by someone who has this repo's vocabulary in their
 * head and no reason to suspect it. A grep is what catches that; a review is
 * what misses it.
 */
describe(".sandcastle names no repo of its own", () => {
  it("finds files to check", () => {
    expect(sandcastleFiles.length).toBeGreaterThan(0);
  });

  /**
   * The surface is named rather than derived, for the reason given where it is
   * defined — so a runner added later and left off the list is one both checks
   * below skip, silently and green. That is the same omission the checks exist
   * to catch, one level up, so it is a named failure here rather than a gap.
   */
  it("covers every runner directory", () => {
    expect(runnerDirs.filter((dir) => !RUNNER_SURFACE.includes(dir))).toEqual([]);
  });

  /**
   * The four terms are this repo's domain vocabulary as it actually leaked
   * (jeffwlawson/winget-manifest-lint#95): the product name, the field that is
   * the whole role-vs-`ManifestType` distinction, the directory rules are
   * registered in, and the constructor a rule is defined with.
   *
   * `microsoft` is the fifth, and the reason the match is case-insensitive
   * (#151): `review/review.ts` described CI evidence as "manifests Microsoft
   * actually accepted" — the same domain in words none of the four spelled. The
   * vendor is specific enough to ban outright; `corpus` and `manifest` are not,
   * since this package has an npm manifest of its own.
   *
   * `.ts` files are in scope too, not only prompts — `shared/common.ts` carried
   * the repo name as a Standard Schema `vendor`, which is exactly the kind of
   * site a prompt-focused pass reads straight past.
   */
  const DOMAIN = /winget|ManifestType|src\/rules|defineRule|microsoft/i;

  it.each(sandcastleFiles)("%s: names nothing specific to this project", (file: string) => {
    const offenders = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => DOMAIN.test(line))
      .map(({ line, n }) => `${file}:${n} ${line.trim()}`);

    expect(offenders).toEqual([]);
  });

  /**
   * The gate command is the other half. It cannot become a `{{…}}` argument:
   * `runWithExtraction` drops `promptArgs` before the extraction run, so
   * `update-branch/extraction.md` — whose output *is* the comment posted to the
   * PR — would receive one literal, the same trap the base-ref checks above
   * record. The placeholder is therefore the pointer the prompts already carry:
   * the project instructions name the command and the prompt points at them, which is what
   * `docs/ADOPTING.md` §6 asks an adopter to write down anyway.
   */
  it.each(sandcastleFiles)("%s: points at the gate rather than naming it", (file: string) => {
    expect(fs.readFileSync(file, "utf8")).not.toContain("npm run verify");
  });
});

/**
 * Nothing the loop posts carries an em dash (#136). The agents write most of
 * what a review, a reply or a comment says, and they write in the style of the
 * prompt they were handed, so the prompts are held to it as well as the
 * strings the workflows post themselves.
 *
 * The prompts are found by name under the runner surface, so a prompt added
 * later is held on arrival. The workflow half reads only the lines that post:
 * a YAML comment or an input's `description:` reaches no pull request, and
 * those keep their dashes along with every other comment in this repo.
 */
describe("what the loop posts carries no em dash", () => {
  const prompts = sandcastleFiles.filter((file) => /(^|[\\/])(prompt|extraction|skeptic|skeptic-extraction)\.md$/.test(file));

  it("finds the prompts", () => {
    expect(prompts.length).toBeGreaterThan(0);
  });

  it.each(prompts)("%s: is written without one", (file: string) => {
    const offenders = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => line.includes("—"))
      .map(({ line, n }) => `${file}:${n} ${line.trim()}`);

    expect(offenders).toEqual([]);
  });

  /**
   * A line that posts: a message command, or an assignment to one of the
   * variables a message is built in before it is posted.
   */
  const POSTS =
    /(^|[\s|&(])(echo|printf|refuse|refuse_shape|block|fail)\s|\b(body|headline|no_ci|pr_note|reason|retry|what)=/;

  it.each(workflowFiles)("%s: posts nothing with one", (file: string) => {
    const offenders = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => !line.trimStart().startsWith("#") && POSTS.test(line) && line.includes("—"))
      .map(({ line, n }) => `${file}:${n} ${line.trim()}`);

    expect(offenders).toEqual([]);
  });
});

/**
 * A job that reaches its `timeout-minutes` is **cancelled**, not failed (#220).
 * Every failure step here was gated on `failure()` alone, so a run that timed
 * out posted nothing and added no `agent:blocked`, while the `always()`
 * cleanup still took `agent:in-progress` off: the issue looked as if nothing
 * had run. Observed on #152, whose implement run hit 30 minutes and vanished.
 *
 * So each failure step also runs on `cancelled()`, and is told which it was by
 * `job.status` and the clock. Each is a conclude command now, the last
 * follow-ups' (#511), and what its comment says is held in that command's
 * tests; the clock's half is executed in `tests/failure-step.test.ts`. This is
 * the wiring they depend on.
 */
describe("a run that times out or is cancelled says so, as a failure does", () => {
  /** The failure step of each workflow, and the guard it carried before #220. */
  const FAILURE_STEPS: Readonly<Record<string, { readonly name: string; readonly guard: string }>> = {
    // `implement:conclude` since #493, which tells the endings apart itself.
    implement: { name: "Conclude the run", guard: "" },
    // `implement-prd:conclude` since #505, likewise.
    "implement-prd": { name: "Conclude the run", guard: "" },
    // `fix:conclude` since #469, which tells the endings apart itself.
    fix: { name: "Conclude the run", guard: "" },
    // `update-branch:conclude` since #485, likewise.
    "update-branch": { name: "Conclude the run", guard: "" },
    // In the posting job (#257), which also posts for a review job that
    // failed: that is a result of the job it needs, not a status of its own.
    // `review:conclude` since #419, which tells the endings apart itself.
    review: { name: "Conclude the run", guard: "" },
    // `follow-ups:conclude` since #511, likewise.
    "follow-ups": { name: "Conclude the run", guard: "" },
    // `merge:conclude` since its first release (#588), likewise.
    merge: { name: "Conclude the run", guard: "" },
  };

  /**
   * The four agent jobs share one variable. `vars` is in the contexts
   * `jobs.<id>.timeout-minutes` may read, and in a called workflow it resolves
   * against the caller's repository; `fromJSON` because a variable is a string
   * and the key wants a number.
   */
  const AGENT_LIMIT = "${{ fromJSON(vars.AGENT_TIMEOUT_MINUTES || '30') }}";
  const AGENT_MINUTES = "${{ vars.AGENT_TIMEOUT_MINUTES || '30' }}";

  /** Each job's limit, and the same figure as its failure step reads it. */
  const LIMITS: Readonly<Record<string, { readonly job: number | string; readonly step: string }>> = {
    implement: { job: AGENT_LIMIT, step: AGENT_MINUTES },
    "implement-prd": { job: AGENT_LIMIT, step: AGENT_MINUTES },
    fix: { job: AGENT_LIMIT, step: AGENT_MINUTES },
    "update-branch": { job: AGENT_LIMIT, step: AGENT_MINUTES },
    review: { job: "${{ fromJSON(needs.time-limit.outputs.minutes) }}", step: "${{ needs.time-limit.outputs.minutes }}" },
    // Set on the job (#511), which its measure and conclude both read.
    "follow-ups": { job: 10, step: "10" },
    // The same (#588): above the gate's bound, the review's CI wait.
    merge: { job: 20, step: "20" },
  };

  const fileOf = (command: string): string => path.join(WORKFLOW_DIR, `${command}.yml`);
  const failureStep = (command: string): Step => {
    const want = FAILURE_STEPS[command];
    const step = writerStepsOf(fileOf(command)).find((s) => s.name === want?.name);

    expect(step, `${command} has no \`${want?.name}\` step`).toBeDefined();
    return step as Step;
  };

  it("covers every runner workflow", () => {
    expect(Object.keys(FAILURE_STEPS).sort()).toEqual([...RUNNER_COMMANDS].sort());
  });

  it.each(RUNNER_COMMANDS)("%s: runs its failure step on a cancelled job too", (command: string) => {
    const { guard } = FAILURE_STEPS[command] ?? { guard: "" };
    const step = failureStep(command);

    // Review's is a command run on every ending, told how the review job and
    // each step before it ended (#419): which of them was a cancel is its to
    // read (`tests/review/conclude.test.ts`).
    if (command === "review") {
      expect(step.if).toBe("always()");
      expect(step.env?.["REVIEW_RESULT"]).toBe("${{ needs.review.result }}");
      expect(step.env?.["PUBLISH_OUTCOME"]).toBe("${{ steps.publish.outcome }}");
      return;
    }
    // So is fix's (#469), update-branch's (#485), implement's (#493) and
    // implement-prd's (#505), told how the gate and the agent's job ended.
    if (command === "fix" || command === "update-branch" || command === "implement" || command === "implement-prd") {
      expect(step.if).toBe("always()");
      expect(step.env?.["GATE_RESULT"]).toBe("${{ needs.gate.result }}");
      expect(step.env?.["AGENT_RESULT"]).toBe(`\${{ needs.${command}.result }}`);
      expect(step.env?.["PUBLISH_OUTCOME"]).toBe("${{ steps.publish.outcome }}");
      return;
    }
    // And follow-ups' (#511) and merge's (#588), each told how its one job
    // ended and whether that job's own last measure found it ran out of time.
    if (command === "follow-ups" || command === "merge") {
      expect(step.if).toBe("always()");
      expect(step.env?.["JOB_STATUS"]).toBe("${{ job.status }}");
      expect(step.env?.["TIMED_OUT"]).toBe("${{ steps.outcome.outputs.timed-out }}");
      return;
    }

    expect(step.if).toBe(guard === "" ? "failure() || cancelled()" : `${guard} && (failure() || cancelled())`);
    expect(step.env?.["JOB_STATUS"]).toBe("${{ job.status }}");
    expect(step.run ?? "").toContain('if [ "$JOB_STATUS" = "cancelled" ]; then');
  });

  /**
   * The review's clock is the review job's, so that job decides whether a
   * cancel was its limit, in an `always()` step, and hands the answer over
   * with the reasons its steps wrote (#257).
   */
  it("review: measures its own limit and hands the outcome over, however it ended", () => {
    const outcome = stepsOf(fileOf("review")).find((s) => s.id === "outcome");
    const names = stepsOf(fileOf("review")).map((s) => s.name);

    expect(outcome?.if).toBe("always()");
    expect(names.indexOf(outcome?.name)).toBe(names.length - 1);
    expect(outcome?.env?.["JOB_STATUS"]).toBe("${{ job.status }}");
    expect(outcome?.env?.["TIMEOUT_MINUTES"]).toBe("${{ needs.time-limit.outputs.minutes }}");
    expect(outcome?.run ?? "").toContain('[ "$JOB_STATUS" = "cancelled" ] && [ -n "${JOB_STARTED:-}" ]');
    expect(outcome?.run ?? "").toContain("TIMEOUT_MINUTES * 60 - 60");
    for (const output of ["timed-out", "failure-reason", "refusal-reason"]) {
      expect(jobOf(fileOf("review")).outputs?.[output]).toBe(`\${{ steps.outcome.outputs.${output} }}`);
    }
    const failed = failureStep("review");
    expect(failed.env?.["TIMED_OUT"]).toBe("${{ needs.review.outputs.timed-out }}");
    expect(failed.env?.["FAILURE_REASON"]).toBe("${{ needs.review.outputs.failure-reason }}");
    expect(failed.env?.["REFUSAL_REASON"]).toBe("${{ needs.review.outputs.refusal-reason }}");
  });

  /**
   * Fix's clock is the gate's, read by the agent's job's last step, which
   * decides whether that job ran out of time and hands the answer to
   * `fix:conclude` (#469), as review's job does; and update-branch's to
   * `update-branch:conclude` (#485), implement's to `implement:conclude`
   * (#493), and implement-prd's to `implement-prd:conclude` (#505), the same
   * way.
   */
  it.each(["fix", "update-branch", "implement", "implement-prd"])("%s: measures the agent's job against its limit and hands the answer to its conclude, however it ended", (command) => {
    const steps = jobNamed(fileOf(command), command).steps ?? [];
    const outcome = steps.at(-1);

    expect(outcome?.id).toBe("outcome");
    expect(outcome?.if).toBe("always()");
    expect(outcome?.env).toEqual({
      GH_TOKEN: "",
      JOB_STATUS: "${{ job.status }}",
      JOB_STARTED: "${{ needs.gate.outputs.started }}",
      TIMEOUT_MINUTES: AGENT_MINUTES,
    });
    expect(outcome?.run ?? "").toContain("TIMEOUT_MINUTES * 60 - 60");
    expect(jobNamed(fileOf(command), command).outputs).toMatchObject({ "timed-out": "${{ steps.outcome.outputs.timed-out }}" });
    expect(failureStep(command).env?.["TIMED_OUT"]).toBe(`\${{ needs.${command}.outputs.timed-out }}`);
  });

  it.each(RUNNER_COMMANDS)("%s: starts the clock before anything else", (command: string) => {
    const split = SPLIT_RUNS[fileOf(command)];
    if (split !== undefined) {
      const gate = jobNamed(fileOf(command), split[0] as string);
      const clock = (gate.steps ?? []).at(-1);

      expect(clock?.id).toBe("clock");
      expect(clock?.run).toBe(SPLIT_CLOCK);
      expect(gate.outputs?.["started"]).toBe("${{ steps.clock.outputs.started }}");
      // Fix's is read in its agent's job, which measures itself (#469), and
      // update-branch's (#485), implement's (#493) and implement-prd's (#505)
      // likewise.
      const reader =
        command === "fix" || command === "update-branch" || command === "implement" || command === "implement-prd"
          ? (jobNamed(fileOf(command), command).steps ?? []).at(-1)
          : failureStep(command);
      expect(reader?.env?.["JOB_STARTED"]).toBe(`\${{ needs.${split[0]}.outputs.started }}`);
      return;
    }
    const [first] = stepsOf(fileOf(command));

    expect(first?.if).toBeUndefined();
    expect(first?.run).toBe(CLOCK);
  });

  it.each(RUNNER_COMMANDS)("%s: names the limit it runs under, as the job states it", (command: string) => {
    expect(jobOf(fileOf(command))["timeout-minutes"]).toBe(LIMITS[command]?.job);
    const env = command === "follow-ups" || command === "merge" ? jobOf(fileOf(command)).env : failureStep(command).env;
    expect(env?.["TIMEOUT_MINUTES"]).toBe(LIMITS[command]?.step);
  });

  /**
   * A time limit is not a reason to stop a run: nothing in the loop cancels a
   * job but its limit and a person, and a queued label waits its turn.
   */
  it.each(RUNNER_COMMANDS)("%s: cancels no run in progress", (command: string) => {
    for (const job of jobsOf(fileOf(command))) expect(job.concurrency?.["cancel-in-progress"] ?? false).toBe(false);
  });

  /**
   * **The review's limit is its CI wait plus its own time**, so a slow CI no
   * longer eats the review. An expression cannot add, so a job ahead of it
   * does the sum and the review reads it through `needs`, which
   * `timeout-minutes` may also read.
   */
  describe("the review's limit", () => {
    const limits = (): Job => jobNamed(REVIEW, "time-limit");
    const sum = (): Step => {
      const step = limits().steps?.find((s) => s.id === "limits");

      expect(step).toBeDefined();
      return step as Step;
    };

    it("is summed by a job that runs where the review does, and holds nothing", () => {
      expect(jobOf(REVIEW).needs).toEqual(["time-limit", "red-check"]);
      // The review's two guards, which its own `if:` now follows with the
      // checks on its needs (#231).
      expect(unskipped(limits().if)).toBe(
        "github.event.label.name == 'agent:review' && github.event.pull_request.head.repo.full_name == github.repository",
      );
      expect(jobOf(REVIEW).if ?? "").toContain(unskipped(limits().if) ?? "");
      expect(limits().permissions).toEqual({});
      expect(limits().outputs?.["minutes"]).toBe("${{ steps.limits.outputs.minutes }}");
    });

    it("adds the CI wait the review actually waits", () => {
      const wait = Number(sum().env?.["CI_WAIT_MINUTES"]);

      expect(wait * 60).toBe(CI_WAIT_SECONDS);
      expect(sum().run ?? "").toContain('minutes=$((CI_WAIT_MINUTES + own + skeptic))');
    });

    /** The limit the step writes, run as Actions runs it, with the two variables as given. */
    const summed = (vars: { REVIEW_MINUTES?: string; SKEPTIC?: string }): number => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "time-limit-"));
      const out = path.join(dir, "output");
      execFileSync("bash", ["-e", "-c", sum().run ?? "exit 1"], {
        timeout: SUBPROCESS_TIMEOUT,
        env: { PATH: process.env["PATH"] ?? "", CI_WAIT_MINUTES: sum().env?.["CI_WAIT_MINUTES"] ?? "", GITHUB_OUTPUT: out, REVIEW_MINUTES: "", SKEPTIC: "", ...vars },
        stdio: "ignore",
      });
      return Number(/^minutes=(\d+)$/m.exec(fs.readFileSync(out, "utf8"))?.[1]);
    };

    /**
     * The skeptic pass (#863) is a second agent call in the same job: where
     * `AGENT_REVIEW_SKEPTIC` is `true`, the limit adds a second allowance of
     * the review's own time, so turning it on never pushes a review past it.
     */
    it("adds a second allowance of the review's own time where the skeptic pass is on, and nothing where it is off", () => {
      expect(sum().env?.["SKEPTIC"]).toBe("${{ vars.AGENT_REVIEW_SKEPTIC }}");
      const wait = Number(sum().env?.["CI_WAIT_MINUTES"]);
      expect(summed({ SKEPTIC: "true", REVIEW_MINUTES: "12" })).toBe(wait + 2 * 12);
      expect(summed({ SKEPTIC: "true" })).toBe(wait + 2 * 5);
      for (const off of ["", "false", "TRUE"]) {
        expect(summed({ SKEPTIC: off, REVIEW_MINUTES: "12" }), off).toBe(wait + 12);
      }
      expect(summed({})).toBe(20);
    });

    /**
     * The skeptic pass ends its call inside the job's limit (#863), so the
     * runner is handed that limit and the clock it is counted from, the job's
     * own, which the CI wait and the setup before the runner have already
     * spent from: not the runner's start.
     */
    it("is handed to the runner with the job's clock, for the skeptic pass to end inside it", () => {
      const agent = stepsOf(REVIEW).find((s) => s.name === "Run review agent");
      const names = stepsOf(REVIEW).map((s) => s.name ?? "");

      expect(agent?.env?.["JOB_TIMEOUT_MINUTES"]).toBe("${{ needs.time-limit.outputs.minutes }}");
      expect(String(jobOf(REVIEW)["timeout-minutes"])).toBe("${{ fromJSON(needs.time-limit.outputs.minutes) }}");
      expect(agent?.env?.["JOB_STARTED"]).toBe("${{ env.JOB_STARTED }}");
      expect(names.indexOf("Start the clock")).toBe(0);
      expect(stepsOf(REVIEW)[0]?.run).toBe('echo "JOB_STARTED=$(date +%s)" >> "$GITHUB_ENV"');
    });

    it("is 20 minutes, today's, where the variable is unset", () => {
      expect(sum().env?.["REVIEW_MINUTES"]).toBe("${{ vars.AGENT_REVIEW_TIMEOUT_MINUTES }}");
      expect(sum().run ?? "").toContain('own="${REVIEW_MINUTES:-5}"');
      expect(Number(sum().env?.["CI_WAIT_MINUTES"]) + 5).toBe(20);
    });

    /**
     * A value that is not a positive integer is refused by the review, naming
     * it, the way the fix-round budget is: summed, it would be a limit nobody
     * wrote down, and failed in `limits` it would skip the review silently.
     * `review:gate` refuses it, reading the same variable this sums
     * (`tests/review/gate.test.ts`), into the refusal file the outcome step
     * hands on, so the comment says it didn't run (#253).
     */
    it("refuses a variable that is not a positive integer in the review, where it is said", () => {
      const gate = stepsOf(REVIEW).find((s) => s.id === "gate");

      expect(sum().run ?? "").toContain("^[1-9][0-9]*$");
      expect(limits().outputs?.["refused"]).toBeUndefined();
      expect(gate?.env?.["REVIEW_TIMEOUT_MINUTES"]).toBe(sum().env?.["REVIEW_MINUTES"]);
      expect(gate?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}");
      expect(COMMANDS["review:gate"].outputs).toContain("refusal_reason.txt");
      expect(stepsOf(REVIEW).find((s) => s.id === "outcome")?.run ?? "").toContain('file="${RUNNER_TEMP}/${name}.txt"');
    });
  });
});

/**
 * A run links itself on the issue it was triggered from as soon as it starts
 * (#205). Before, the only comment carrying the run link was the failure
 * comment, so a run in progress, or one that succeeded, was found by opening
 * Actions and matching timestamps; harder still on a PRD, whose chain starts
 * one run per slice on the same parent.
 *
 * The comment is posted in the step that takes the issue, before the checkout
 * and so before any agent work, and it is a warning where it fails: it is a
 * courtesy, and must never stop a run that has not done anything yet.
 */
describe("an implement run links itself on the issue when it starts", () => {
  const RUN_URL = "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}";
  /**
   * Implement's start comment is `implement:gate`'s since #490, whose tests
   * hold that it links `RUN_URL` and is a warning where it cannot be posted.
   * The link is defined once in each job that posts: on the gate's command
   * step, the job's one step holding a token, and on the publish job.
   */
  it("implement.yml: defines the run link once in each job that posts, and hands it to implement:gate", () => {
    const gate = jobNamed(IMPLEMENT, "gate");
    expect((gate.steps ?? []).find((s) => s.id === "gate")?.env?.["RUN_URL"]).toBe(RUN_URL);
    expect(jobNamed(IMPLEMENT, "publish").env?.["RUN_URL"]).toBe(RUN_URL);
    expect(jobNamed(IMPLEMENT, "implement").env?.["RUN_URL"]).toBeUndefined();
    const elsewhere = stepsOf(IMPLEMENT).filter((s) => s.env?.["RUN_URL"] !== undefined).map((s) => s.name);
    expect(elsewhere).toEqual(["Refuse or claim the issue"]);
    expect(COMMANDS["implement:gate"].inputs).toHaveProperty("RUN_URL");
  });

  /**
   * Implement-prd's start comments are `implement-prd:gate`'s since #498: the
   * note on the parent on the chain's first run, the sub-issue's with the run
   * link, and the PRD PR's chapter marker, each a warning where it cannot be
   * posted, before the checkout. Its tests hold their text, order and
   * tolerance. The link is defined on the gate's command step, and on the
   * publish job, which posts the failure comment.
   */
  it("implement-prd.yml: defines the run link once in each job that posts, and hands it to implement-prd:gate", () => {
    const gate = jobNamed(PRD, "gate");
    expect((gate.steps ?? []).find((s) => s.id === "gate")?.env?.["RUN_URL"]).toBe(RUN_URL);
    expect(gate.env?.["RUN_URL"]).toBeUndefined();
    expect(jobNamed(PRD, "publish").env?.["RUN_URL"]).toBe(RUN_URL);
    expect(jobNamed(PRD, "implement-prd").env?.["RUN_URL"]).toBeUndefined();
    const elsewhere = stepsOf(PRD).filter((s) => s.env?.["RUN_URL"] !== undefined).map((s) => s.name);
    expect(elsewhere).toEqual(["Refuse or claim the PRD"]);
    expect(COMMANDS["implement-prd:gate"].inputs).toHaveProperty("RUN_URL");
    const steps = stepsOf(PRD);
    expect(steps.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@"))).toBeGreaterThan(steps.findIndex((s) => s.id === "gate"));
  });

  /**
   * `implement.yml`'s success outcome is the PR it opens, so that is the
   * comment that carries the link on success: `implement:publish`'s since
   * #492, whose tests hold its text and that it is tolerated. What is held
   * here is that the command is handed the link.
   */
  it("implement.yml: hands implement:publish the run link it says the PR it opened with", () => {
    const step = (jobNamed(IMPLEMENT, "publish").steps ?? []).find((s) => s.id === "publish");

    expect(COMMANDS["implement:publish"].inputs.RUN_URL).toEqual({ required: true });
    expect(step?.env?.["RUN_URL"] ?? jobNamed(IMPLEMENT, "publish").env?.["RUN_URL"]).toBe(RUN_URL);
  });
});

/**
 * **A trigger label is on while its run works** (#236), and comes off when the
 * run ends, however it ends. That retired `agent:in-progress`, which every run
 * wrote and three places read: a review → fix → re-review cycle wrote about
 * thirteen label events, and with the PAT acting as the maintainer several of
 * them read as the maintainer's.
 */
describe("a trigger label is on while its run works, and off when it ends", () => {
  const TRIGGERED: readonly (readonly [string, string, string])[] = [
    ["implement.yml", "agent:implement", "always() && needs.gate.outputs.refused == 'false'"],
    ["implement-prd.yml", "agent:implement", "always() && needs.gate.outputs.refused == 'false'"],
    ["review.yml", "agent:review", "always()"],
    ["fix.yml", "agent:fix", "always()"],
    ["update-branch.yml", "agent:update-branch", "always()"],
  ];
  const TRIGGER_LABELS = ["agent:implement", "agent:review", "agent:fix", "agent:update-branch"];
  /**
   * Review's label moves in `review:conclude` (#419), whose tests hold the
   * order; what is a step here is every other workflow's.
   */
  const STEPPED = TRIGGERED.filter(([name]) => name !== "review.yml");
  const fileOf = (name: string): string => path.join(WORKFLOW_DIR, name);
  const removal = (label: string): RegExp =>
    new RegExp(`gh (?:pr|issue) edit "\\$[A-Z_a-z]+" --remove-label "${label}"`);

  /**
   * Not `merge.yml` (#588): `agent:merge` is a standing authorisation, armed
   * until merged or disarmed, never a run's label, so a run that merely ends
   * leaves it on. Its describe holds where each ending takes it off.
   */
  it("covers every workflow a trigger label starts", () => {
    const started = runnerWorkflows
      .filter((file) => !MERGE_GATED.includes(file) && file !== MERGE)
      .map((file) => path.basename(file))
      .sort();

    expect(TRIGGERED.map(([file]) => file).sort()).toEqual(started);
  });

  /**
   * Review's is the last step that writes, `review:conclude`, run `always()`
   * after publish (#419): the glue and the logs' upload after it write
   * nothing on the record.
   */
  it("review.yml: takes agent:review off in its last command, however the run ends", () => {
    const steps = writerStepsOf(REVIEW);
    const writing = steps.filter((s) => /TOKEN/.test(Object.keys(s.env ?? {}).join(" ")));

    expect(writing.at(-1)?.name).toBe("Conclude the run");
    expect(writing.at(-1)?.if).toBe("always()");
    expect(steps.slice(steps.findIndex((s) => s.name === "Conclude the run") + 1).map((s) => s.name)).toEqual([
      "Hand the ending to the advance job",
      "Keep the write logs",
    ]);
  });

  /**
   * Fix's moves in `fix:conclude` (#469), the last step that writes, run
   * `always()` after publish, whose tests hold the order: only the logs'
   * upload comes after it. Update-branch's in `update-branch:conclude`
   * (#485), implement's in `implement:conclude` (#493), and implement-prd's in
   * `implement-prd:conclude` (#505), the same way: every workflow a trigger
   * label starts takes it off in a command now.
   */
  it.each([
    ["fix.yml", "fix", "agent:fix"],
    ["update-branch.yml", "update-branch", "agent:update-branch"],
    ["implement.yml", "implement", "agent:implement"],
    ["implement-prd.yml", "implement-prd", "agent:implement"],
  ])("%s: takes its label off in its last command, however the run ends", (name, workflow, label) => {
    const steps = jobNamed(fileOf(name), "publish").steps ?? [];
    const conclude = steps.findIndex((s) => (s.run ?? "").trim().endsWith(` agent-workflows ${workflow}:conclude`));

    expect(conclude).toBeGreaterThan(-1);
    expect(steps[conclude]?.if).toBe("always()");
    expect(steps.slice(conclude + 1).map((s) => s.name)).toEqual(["Keep the write logs"]);
    expect(JSON.stringify(steps)).not.toMatch(removal(label));
  });

  // Fix's probe and `agent:blocked` off are `fix:gate`'s (#470),
  // update-branch's `update-branch:gate`'s (#481), implement's
  // `implement:gate`'s (#490), and implement-prd's `implement-prd:gate`'s
  // (#498), and their tests hold them.
  it.each(STEPPED.filter(([name]) => !["fix.yml", "update-branch.yml", "implement.yml", "implement-prd.yml"].includes(name)))("%s: leaves %s on as the run starts", (name, label) => {
    const transition = writerStepsOf(fileOf(name)).find((s) => s.name === "Transition labels");

    expect(transition).toBeDefined();
    // The probe: the label the run holds, added again, bare, before anything.
    expect((transition?.run ?? "").trim().split("\n")[0]).toMatch(
      new RegExp(`^gh (?:pr|issue) edit "\\$[A-Z_]+" --add-label "${label}"$`),
    );
    expect(transition?.run ?? "").not.toMatch(removal(label));
    expect(transition?.run ?? "").toMatch(removal("agent:blocked"));
  });

  /**
   * Adding a label that is already there fires nothing (`docs/ADOPTING.md`
   * §1), and removing one that is not leaves nothing on the timeline. So a
   * stale label can never swallow a request the loop makes: each add is
   * preceded, in the same script and on the same issue or pull request, by a
   * removal of the same label.
   *
   * Except the permission probe opening `Transition labels`, which requests
   * nothing: it adds the label the run already holds, so that a short token
   * fails there, before the checkout, and a removal before it would fire the
   * run all over again.
   */
  it.each(workflowFiles)("%s: adds every trigger label by removing it first", (file: string) => {
    for (const job of jobsOf(file)) {
      for (const step of job.steps ?? []) {
        const lines = (step.run ?? "").split("\n");
        lines.forEach((line, i) => {
          if (step.name === "Transition labels" && i === 0) return;
          const add = line.match(/gh (pr|issue) edit ("\$[A-Za-z_]+") --add-label "(agent:[a-z-]+)"/);
          if (add === null || !TRIGGER_LABELS.includes(add[3] ?? "")) return;
          const remove = `gh ${add[1]} edit ${add[2]} --remove-label "${add[3]}"`;
          expect(
            lines.slice(0, i).some((before) => before.includes(remove)),
            `${file}: ${step.name}: ${line.trim()}`,
          ).toBe(true);
        });
      }
    }
  });

  /**
   * **A request made while a run works is not lost.** Adding the trigger label
   * then fires nothing, since it is on. So a refresh that finished to find
   * the head moved on from what it left asks for itself again. Review's is
   * `review:conclude`'s (#419), and update-branch's `update-branch:conclude`'s
   * (#485): their tests hold when, and with which token. What is held here is
   * that update-branch's is handed both tokens and what publish did.
   */
  it("update-branch.yml: hands update-branch:conclude what it asks again with", () => {
    const steps = jobNamed(fileOf("update-branch.yml"), "publish").steps ?? [];
    const conclude = steps.find((s) => (s.run ?? "").trim().endsWith(" agent-workflows update-branch:conclude"));

    expect(conclude?.env?.["LOOP_TOKEN"]).toBe("${{ steps.token.outputs.token }}");
    expect(conclude?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ steps.token.outputs.source }}");
    expect(conclude?.env?.["HEAD_SHA"]).toBe("${{ github.event.pull_request.head.sha }}");
    expect(conclude?.env?.["PUBLISH_DIR"]).toBe("${{ runner.temp }}/publish");
    expect(COMMANDS["update-branch:conclude"].inputs.PUBLISH_DIR.files).toHaveProperty("published.json");
  });

  /**
   * Not `fix`: a second fix run would answer the threads this one answered,
   * which stay open until a review verifies them (#111).
   */
  it("fix.yml: does not ask for itself again", () => {
    // The probe opening `Transition labels` adds the label the run holds,
    // which requests nothing; asserted above.
    for (const job of jobsOf(fileOf("fix.yml"))) {
      for (const step of job.steps ?? []) {
        if (step.name === "Transition labels") continue;
        expect(step.run ?? "").not.toContain('--add-label "agent:fix"');
      }
    }
  });

  // **The loop's one order** (#236) for a refusal, its comment first, then
  // its own label off, then `agent:blocked` where it applies, is a command's
  // in every workflow now: fix's `fix:gate`'s (#470), implement's
  // `implement:gate`'s (#490) and implement-prd's `implement-prd:gate`'s
  // (#498), whose tests hold the order.

  /**
   * The review's gate decides a refusal and cannot say it (#257): the job
   * that runs the model writes nothing, and `review:gate` holds no writer
   * (#420). It hands the sentence and the block over, and `review:conclude`
   * says it in the same order (#419; its tests hold the order).
   */
  it("review.yml: a refusal is handed to the command that says it", () => {
    const conclude = writerStepsOf(REVIEW).find((s) => s.name === "Conclude the run");

    expect(stepsOf(REVIEW).find((s) => s.id === "gate")?.env ?? {}).not.toHaveProperty("LOOP_TOKEN");
    expect(COMMANDS["review:gate"].inputs).not.toHaveProperty("LOOP_TOKEN");
    expect(jobOf(REVIEW).outputs?.["refusal"]).toBe("${{ steps.state.outputs.refusal }}");
    expect(jobOf(REVIEW).outputs?.["blocked"]).toBe("${{ steps.state.outputs.blocked }}");
    expect(conclude?.env?.["PROCEED"]).toBe("${{ needs.review.outputs.proceed }}");
    expect(conclude?.env?.["REFUSAL"]).toBe("${{ needs.review.outputs.refusal }}");
    expect(conclude?.env?.["BLOCKED"]).toBe("${{ needs.review.outputs.blocked }}");
  });

  // Update-branch's is `update-branch:gate`'s (#481), whose tests hold the
  // order.

  // A hand-off takes the run's own label off before it adds the next
  // step's, so the issue or pull request never carries both. Fix's is
  // `fix:publish`'s (#468), update-branch's `update-branch:publish`'s (#484),
  // implement's `implement:publish`'s (#492), and implement-prd's review
  // request and hand-over `implement-prd:publish`'s (#503, #504), whose tests
  // hold the order of their writes.

  /**
   * A review whose pull request moved while it worked says so, and what acts
   * on its verdict stands down: the verdict is about a commit the pull request
   * has left (#236). The fix round comes after the trigger label is off and the
   * moved check made (#257), in the posting job; the PRD chain's advance job
   * follows that job and reads the same answer.
   */
  it("review.yml: the fix round and the advance stand down where the head moved", () => {
    // The fix round is conclude's, which starts none where it found the head
    // moved (its tests hold that), and says so in `ended.json`.
    expect(jobNamed(REVIEW, "post-review").outputs?.["moved"]).toBe("${{ steps.ended.outputs.moved }}");
    expect(jobNamed(REVIEW, "advance").if ?? "").toContain("needs.post-review.outputs.moved != 'true'");
  });

  /**
   * The PRD chain's busy check reads the trigger labels alone, now that those
   * are on while their run works: the gate's, on the PRD PR.
   */
  it("reads the trigger labels where it asks whether a round is busy", () => {
    const chain = fs.readFileSync("implement-prd/chain.ts", "utf8");

    expect(chain).toContain("const BUSY_LABELS: readonly string[] = [REVIEW_LABEL, FIX_LABEL, UPDATE_BRANCH_LABEL];");
  });
});

/**
 * One plain pattern for every failure and refusal (#253). Before, a message
 * opened three ways ("`agent:X` run failed.", "Refused to run `agent:fix`:",
 * "Refused to run:"), and `agent:blocked` went on in some workflows and not in
 * others for the same situation. Now there are two:
 *
 * - **Stopped**, the run started and then failed:
 *   `**`agent:X` stopped:** <Reason>.` then `[Workflow run](<url>) · <what to do>`.
 * - **Didn't run**, refused before doing anything:
 *   `**`agent:X` didn't run:** <Reason>. <What to do>.`
 *
 * and `agent:blocked` goes on only where the maintainer has to act. Each is a
 * command's sentence now, held in that command's tests; what is pinned here
 * is where each workflow hands it over.
 */
describe("every failure and refusal says so in one of two patterns", () => {
  const FIX = path.join(WORKFLOW_DIR, "fix.yml");
  const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
  // Every stopped run's comment is a command's now, each held in its tests:
  // fix's `fix:conclude`'s since #469, in `tests/fix/conclude.test.ts`,
  // update-branch's `update-branch:conclude`'s since #485, in
  // `tests/update-branch/conclude.test.ts`, implement's
  // `implement:conclude`'s since #493, in `tests/implement/conclude.test.ts`,
  // implement-prd's `implement-prd:conclude`'s since #505, in
  // `tests/implement-prd/conclude.test.ts`, and follow-ups'
  // `follow-ups:conclude`'s since #511, in `tests/follow-ups/conclude.test.ts`.
  // Every refusal is a command's sentence now, each held word for word in
  // its tests: fix's `fix:gate`'s since #470, implement's `implement:gate`'s
  // since #490 and implement-prd's `implement-prd:gate`'s since #498.

  /**
   * Review's refusals are `review:gate`'s sentences (#420), each held word
   * for word in `tests/review/gate.test.ts`, and said by the posting job, from
   * the sentence handed over (#257), in `review:conclude` (#419), whose tests
   * hold the pattern.
   */
  it("review: hands the gate's refusal to the command that says it", () => {
    expect(writerStepsOf(REVIEW).find((s) => s.name === "Conclude the run")?.env?.["REFUSAL"]).toBe(
      "${{ needs.review.outputs.refusal }}",
    );
  });

  // Update-branch's is `update-branch:gate`'s (#481), held word for word in
  // `tests/update-branch/gate.test.ts`.

  // `agent:blocked` only where the maintainer has to act. A closed issue or
  // PR, a finished PRD, a deleted branch and a fix with nothing to do get a
  // note and no label: there is nothing for anyone to unblock. Each is a
  // command's refusal, held by its tests: `tests/implement-prd/gate.test.ts`,
  // `tests/implement/gate.test.ts`, `tests/review/gate.test.ts` and
  // `tests/fix/gate.test.ts`.

  /**
   * A fix with nothing to act on used to fail through the runner and add
   * `agent:blocked`. Now the runner exits 0 with a file saying so, and
   * `fix:publish` posts a note, pushes nothing, hands nothing back and asks
   * for nothing (#468; `tests/fix/publish.test.ts`). What the YAML owns is
   * handing the file over and reading the runner's success as one.
   */
  it("fix: a run with nothing to act on is fix:publish's to say, and blocks nothing", () => {
    expect(RUNNERS.fix.outputs).toContain("nothing_to_do.txt");
    expect(COMMANDS["fix:publish"].inputs.FIX_DIR.files).toHaveProperty("nothing_to_do.txt");
    expect(fs.readFileSync(FIX, "utf8")).not.toContain("had nothing to do");
    // And `fix:conclude` blocks only a run that stopped, which its tests hold.
    expect(COMMANDS["fix:conclude"].inputs).toHaveProperty("AGENT_RESULT");
  });

  /**
   * A reason a PRD run's `block` writes is posted inside the stopped pattern,
   * whose footer already says how to try again. So none of them opens the old
   * way or gives the retry a second time.
   */
  it("implement-prd: no reason it blocks with opens the old way or repeats the retry", () => {
    const offenders = fs
      .readFileSync(PRD, "utf8")
      .split("\n")
      .filter((line) => /\bblock "/.test(line) && !line.trimStart().startsWith("#"))
      .filter((line) => /Refused|re-add/i.test(line));

    expect(offenders).toEqual([]);
  });

  /**
   * The start and success comments #205 added, in the same pattern. The start
   * comment is `implement:gate`'s since #490, held word for word in
   * `tests/implement/gate.test.ts`, and the success comment
   * `implement:publish`'s since #492, held in `tests/implement/publish.test.ts`.
   */
  it("implement: says what it opened in the same pattern", () => {
    expect(fs.readFileSync("implement/publish.ts", "utf8")).toContain("opened PR #${pr}:** [Workflow run](${inputs.RUN_URL})");
    for (const file of [IMPLEMENT, PRD]) expect(fs.readFileSync(file, "utf8")).not.toContain("[workflow run]");
  });
});

/**
 * And what those comments say is written for whoever reads the issue or the
 * pull request (#253): plain words, what happened and then what to do, with
 * no internal file name, variable or mechanism term. Held over the workflow
 * lines that post, and over the TypeScript that writes a reason, a reply, a
 * record or an issue body, as string literals so the code around them may
 * still use the words.
 */
describe("what the loop posts names no internal mechanism", () => {
  const INTERNAL =
    /\b(arms?|cursors?|anchor\w*|round 2|markers?|selections?|author gate|trust boundary|reason file|should not have been invoked|finished with status)\b|\.ts\b|failure_reason/i;

  /** A line that posts, as the em-dash check reads them, less the API calls. */
  const POSTS =
    /(^|[\s|&(])(printf|refuse|refuse_shape|block)\s|gh (?:issue|pr) comment|\b(body|headline|no_ci|pr_note|reason|retry|what)=/;

  it.each(workflowFiles)("%s: posts nothing naming one", (file: string) => {
    const offenders = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => !line.trimStart().startsWith("#") && !line.includes("gh api"))
      .filter(({ line }) => POSTS.test(line))
      // What a line writes, not where: the reason file's path is not a message.
      .map(({ line, n }) => ({ line: line.replace(/"\$\{RUNNER_TEMP\}\/[\w./-]+"/g, ""), n }))
      .filter(({ line }) => INTERNAL.test(line))
      .map(({ line, n }) => `${file}:${n} ${line.trim()}`);

    expect(offenders).toEqual([]);
  });

  /** Each source and the stretch of it that writes something a human reads. */
  const SOURCES: readonly (readonly [string, string, string])[] = [
    ["shared/pr-feedback.ts", "export const refusalReason", "export const nothingToActOn"],
    ["shared/pr-feedback.ts", "const threeDotRange", "return `${base}...HEAD`"],
    ["shared/fix-output.ts", "export const renderConversationOutcomes", "CONVERSATION_OUTCOME_MARKER}`;"],
    ["shared/review-output.ts", "const movedSentence", "._`;"],
    ["shared/review-output.ts", "const MOVED_NOTE", '._";'],
    ["shared/review-verification.ts", "export const declineReply", '].join("\\n");'],
    ["shared/follow-up-plan.ts", "const stubBody", "stubMarker("],
    // Up to the run log's lines, which a human reads in the log and not on the pull request.
    ["follow-ups/file.ts", "export const file", "console.log(`Filed"],
    ["follow-ups/file.ts", "const createStub", "\n};"],
    ["follow-ups/file.ts", "const stopping", "\n};"],
    ["implement/implement.ts", "fail(", "\n"],
    ["implement-prd/implement-prd.ts", "fail(", "\n"],
    ["update-branch/update-branch.ts", "fail(", "\n"],
  ];

  /** The string literals on a line, with any `${…}` taken out of a template. */
  const literals = (line: string): string[] =>
    [...line.matchAll(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*'/g)].map((m) =>
      m[0].replace(/\$\{[^}]*\}/g, ""),
    );

  it.each(SOURCES)("%s, from `%s`: writes nothing naming one", (file, start, end) => {
    const source = fs.readFileSync(file, "utf8");
    const offenders: string[] = [];
    let from = source.indexOf(start);

    expect(from, `${file} has no \`${start}\``).toBeGreaterThanOrEqual(0);
    // Every occurrence, so each `fail(` in a runner is read.
    while (from >= 0) {
      const to = source.indexOf(end, from + start.length);
      const region = source.slice(from, to < 0 ? undefined : to + end.length);
      for (const line of region.split("\n")) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        for (const text of literals(line)) if (INTERNAL.test(text)) offenders.push(`${file}: ${text}`);
      }
      from = source.indexOf(start, from + start.length);
    }

    expect(offenders).toEqual([]);
  });
});

/**
 * Progress without labels (PRD #222, #246). The chain's state is the progress
 * list in the PRD PR's body and the comments a run posts, never a state label
 * and never a closed sub-issue.
 */
describe("the PRD chain's progress", () => {
  /**
   * The list's markers and the final review's mark are spelled by the
   * renderer and `shared/record.ts` alone: every writer of the list is a
   * command since #505, and no workflow spells one.
   */
  it("spells the list's markers in no workflow", () => {
    for (const marker of [PROGRESS_START, PROGRESS_END, STATUS_START, STATUS_END]) {
      expect(fs.readFileSync(PRD, "utf8"), marker).not.toContain(marker);
    }
  });

  /**
   * A regular pull request's note opens with the status line its review
   * rewrites: `shared/pr-frame.ts`'s since #492, held to today's text in
   * `tests/pr-frame.test.ts`.
   */
  it("opens a regular pull request's note with the status line the renderer names", () => {
    expect(renderPullRequestFrame({ issue: 1, runUrl: "u" })).toContain(`> ${statusBlock(OPENING_STATUS)}\n`);
    expect(statusBlock("x")).toBe("<!-- agent:status -->\n> x\n> <!-- /agent:status -->");
  });

  // The frames' rules (#353) are `shared/pr-frame.ts`'s, a regular pull
  // request's since #492 and a PRD PR's since #503, and `tests/pr-frame.test.ts`
  // holds them.

  /**
   * The regular pull request's status line is `review:publish`'s, which tells
   * a PRD PR by the head the event names (its tests hold that it writes none
   * there); a PRD PR's is the advance job's. No shell step in the posting job
   * writes one, and the runner hands over no finished line.
   */
  it("writes a regular pull request's status line from publish, and never a PRD PR's", () => {
    const posting = jobNamed(REVIEW, "post-review").steps ?? [];

    expect(posting.find((s) => s.name === "Publish the review")?.env?.["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
    expect(posting.filter((s) => (s.run ?? "").includes("STATUS_START"))).toEqual([]);
    expect(RUNNERS.review.outputs).not.toContain("pr_status.md");
  });

  /**
   * The list at every ending of a review's round is `review:advance`'s
   * (#423), rendered from the data the review hands over, never from a table
   * it rendered: so no shell step in the advance job spells a marker, and
   * the runner writes no finished list.
   */
  it("writes a review round's list from review:advance, from the data the review hands over", () => {
    const advance = jobNamed(REVIEW, "advance").steps ?? [];

    expect(Object.keys(COMMANDS["review:advance"].inputs.PARK_DIR.files)).toContain("progress.json");
    expect(advance.filter((s) => /PROGRESS_START|STATUS_START/.test(JSON.stringify(s)))).toEqual([]);
    expect(RUNNERS.review.outputs.filter((name) => /^(progress|status)_/.test(name))).toEqual([]);
  });

  /**
   * Review's runner reads what its list is rendered from while the token is
   * still in hand. implement-prd's renders none since #505: the list of a run
   * that stops is `implement-prd:conclude`'s, read through the reader.
   */
  it("reads the list in the review runner while the token is still in hand, and in implement-prd's runner not at all", () => {
    const review = fs.readFileSync("review/review.ts", "utf8");
    const implement = fs.readFileSync("implement-prd/implement-prd.ts", "utf8");

    expect(review.indexOf("writeProgress(carriedFindings.length);")).toBeGreaterThan(-1);
    expect(review.indexOf("writeProgress(carriedFindings.length);")).toBeLessThan(review.indexOf("scrubGitHubTokens();"));
    expect(implement).not.toMatch(/writeProgress|renderProgressList|roundCounts/);
    expect(stepsOf(PRD).find((s) => s.name === "Run implementation agent")?.env).not.toHaveProperty("PRD_PR");
  });

  /**
   * The gate shows the slice building (#312), as `implement-prd:gate` since
   * #499, in a job that runs no agent and already holds the write scope. It
   * keeps no copy of what it replaced: a run that stops renders the row from
   * the branch (#325). The runner writes nothing to the PRD PR's body.
   */
  it("shows the slice building from the gate, never from the agent's job", () => {
    const gate = jobNamed(PRD, "gate");
    const implement = fs.readFileSync("implement-prd/implement-prd.ts", "utf8");
    const outputs: readonly string[] = COMMANDS["implement-prd:gate"].outputs;

    expect(gate.permissions?.["pull-requests"]).toBe("write");
    expect(outputs.filter((file) => file.endsWith(".md"))).toEqual([]);
    expect(implement).not.toContain('"PATCH"');
    expect(implement).not.toContain("could not be written");
    expect(implement).not.toMatch(/kind: "build"/);
  });

  /**
   * A build run that stops after its gate showed the slice building has the
   * list written back by `implement-prd:conclude` (#505), since it starts no
   * round and no advance job would, rendered from the PRD branch's trailers
   * as the run left it (#325), which `tests/implement-prd/conclude.test.ts`
   * holds. What the YAML owns is that conclude is told what it needs: the
   * gate's decision and PRD PR, the catch-up's merge, and the gate's snapshot.
   */
  it("writes the list back where a build run stops", () => {
    const conclude = stepsOf(PRD).find((s) => s.name === "Conclude the run");

    expect(conclude?.env).toMatchObject({
      BUILD: "${{ needs.gate.outputs.build }}",
      PRD_PR: "${{ needs.gate.outputs.prd_pr }}",
      MERGED: "${{ needs.catch_up.outputs.merged }}",
      GATE_DIR: "${{ runner.temp }}/agent-implement-prd-gate",
    });
    expect(Object.keys(COMMANDS["implement-prd:conclude"].inputs.GATE_DIR.files)).toEqual(["prd-issue.json"]);
    expect(stepsOf(PRD).map((s) => s.name)).not.toContain("Show the stopped slice in the progress list");
    expect(RUNNERS["implement-prd"].outputs.filter((name) => /^(progress|status)/.test(name))).toEqual([]);
  });

  /**
   * Labels stay triggers: every label the chain adds is one that starts a
   * run, or `agent:blocked` on a failure, and no step closes a sub-issue.
   */
  it("adds no state label for progress, and closes no issue", () => {
    const added = (text: string): string[] => [...text.matchAll(/--add-label "([^"]+)"/g)].map((m) => m[1] ?? "");
    const prd = fs.readFileSync(PRD, "utf8");
    const gate = fs.readFileSync(path.join("implement-prd", "gate.ts"), "utf8");
    const advance = fs.readFileSync(path.join("review", "advance.ts"), "utf8");
    const constants = (text: string): string[] => [...text.matchAll(/\.addLabel\([^,]+, ([A-Z_]+)\)/g)].map(([, name]) => name ?? "");

    const conclude = fs.readFileSync(path.join("implement-prd", "conclude.ts"), "utf8");

    expect(added(prd)).toEqual([]);
    // The gate's probe re-adds the label the run holds, and a refusal blocks (#498).
    expect(constants(gate)).toEqual(["IMPLEMENT_LABEL", "BLOCKED_LABEL"]);
    // A run that stopped blocks (#505).
    expect(constants(conclude)).toEqual(["BLOCKED_LABEL"]);
    expect(constants(advance)).toEqual(["IMPLEMENT_LABEL"]);
    for (const text of [prd, gate, advance, conclude]) expect(text).not.toMatch(/gh issue close|state=closed|closeIssue/);
  });
});

/**
 * **A job that installs the package early runs it from that install** (#422,
 * #473), and nothing in the loop runs the package in a form this cannot
 * classify. #473 put fix's runner, still `npm exec`, in a job that had just
 * installed the package under `RUNNER_TEMP`: with the package already under
 * its `--prefix`, `npm exec` installs nothing and puts no install directory on
 * `PATH`, only `node_modules/.bin` of the directory it runs in and each one
 * above it, so from the checkout it found no command, exit 127 and no reason
 * file, on every repository on that release. No test ran the YAML.
 *
 * So the rule, over every job of every reusable and every composite action:
 * the package is run in one of the three forms `PACKAGE_EXEC`,
 * `EARLY_INSTALL` and `INSTALLED_BIN` name and in no other, so a fourth is a
 * failure here rather than a job this skips; in a job holding the install, a
 * command runs by `npm exec` from `RUNNER_TEMP`, where npm finds it, and the
 * runner runs the install's binary by path from the checkout, where it works;
 * the install is that job's one step handed the registry token; and outside
 * such a job nothing runs a binary no step installed. A runner never moves
 * out of the checkout, which is where it does its git work.
 */
describe("a job that installs the package early runs it from that install", () => {
  const actionFiles = fs
    .readdirSync(path.join(".github", "actions"))
    .map((d) => path.join(".github", "actions", d, "action.yml"))
    .filter((f) => fs.existsSync(f));
  /** Every job of every reusable, and each composite action's steps, by a label naming it. */
  const jobs: readonly (readonly [string, Job])[] = [
    ...runnerWorkflows.flatMap((file) =>
      Object.entries(workflowOf(file).jobs).map(([id, job]) => [`${path.basename(file)} ${id}`, job] as const),
    ),
    ...actionFiles.map((file) => {
      const action = parseFile(file) as { readonly runs?: { readonly steps?: readonly Step[] } };
      return [file, { steps: action.runs?.steps ?? [] }] as const;
    }),
  ];
  const FORMS = [PACKAGE_EXEC, EARLY_INSTALL, INSTALLED_BIN];
  const runOf = (step: Step): string => (step.run ?? "").trim();
  /**
   * A step whose script names the package or runs its binary, outside a shell
   * comment: the npm spec, the binary by path, or the binary as a word. Not
   * the repository's slug, `jeffwlawson/agent-workflows`, which a message may
   * cite.
   */
  const PACKAGE_NAMED = /@jeffwlawson\/agent-workflows\b|\.bin\/agent-workflows\b|(?<![\w/.-])agent-workflows\b(?![\w/-])/;
  const namesPackage = (step: Step): boolean =>
    runOf(step)
      .split("\n")
      .some((line) => !/^\s*#/.test(line) && PACKAGE_NAMED.test(line));
  const installs = (step: Step): boolean => EARLY_INSTALL.test(runOf(step));
  const isRunner = (step: Step): boolean => (subcommandRun(step) ?? "") in RUNNERS;
  const withInstall = jobs.filter(([, job]) => (job.steps ?? []).some(installs));

  it("reads every reusable's jobs and at least one composite action", () => {
    expect(actionFiles).not.toHaveLength(0);
    expect(new Set(jobs.map(([label]) => label.split(" ")[0]))).toEqual(
      new Set([...runnerWorkflows.map((file) => path.basename(file)), ...actionFiles]),
    );
  });

  it("runs the package in one of three forms, alone on its step, and in no other", () => {
    const offenders = jobs.flatMap(([label, job]) =>
      (job.steps ?? [])
        .filter((step) => namesPackage(step) && !FORMS.some((form) => form.test(runOf(step))))
        .map((step) => `${label}: ${step.name ?? "(unnamed)"}: ${runOf(step)}`),
    );

    expect(offenders).toEqual([]);
  });

  /**
   * By name, so the checks below are known to read each: a job that starts
   * installing early is added here in the same change, which is the point.
   */
  it("finds the jobs that install the package early", () => {
    expect(withInstall.map(([label]) => label).sort()).toEqual([
      "fix.yml fix",
      "implement-prd.yml implement-prd",
      "implement.yml implement",
      "review.yml red-check",
      "update-branch.yml gate",
      "update-branch.yml update-branch",
    ]);
  });

  it.each(withInstall)("%s: installs once, from RUNNER_TEMP, before the PR's code, the one step handed the token", (_, job) => {
    const steps = job.steps ?? [];
    const install = steps.findIndex(installs);
    // A job with no dependency install checks the PR's code out after it instead (update-branch's gate).
    const installed = steps.findIndex((s) => s.name === "Install dependencies");
    const dependencies = installed === -1 ? steps.findIndex((s) => s.name === "Checkout PR head") : installed;

    expect(steps.filter(installs)).toHaveLength(1);
    expect(steps[install]?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(steps[install]?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(dependencies).toBeGreaterThan(install);
    expect(job.env ?? {}).not.toHaveProperty("NODE_AUTH_TOKEN");
    for (const step of steps.filter((_, i) => i !== install)) {
      expect(step.env ?? {}, step.name).not.toHaveProperty("NODE_AUTH_TOKEN");
    }
  });

  it.each(withInstall)("%s: runs every step of the package from that install", (_, job) => {
    const steps = job.steps ?? [];
    const install = steps.findIndex(installs);
    const running = steps.filter((s) => namesPackage(s) && !installs(s));

    for (const step of running) {
      expect(steps.indexOf(step), `${step.name} runs before the install`).toBeGreaterThan(install);
      if (isRunner(step)) {
        expect(runOf(step), step.name).toMatch(INSTALLED_BIN);
      } else {
        // A command runs from `RUNNER_TEMP`, by `npm exec`, which finds the
        // install under its `--prefix` from there, or by the install's path,
        // as implement-prd's agent job runs its two (#501).
        expect([PACKAGE_EXEC, INSTALLED_BIN].some((form) => form.test(runOf(step))), step.name).toBe(true);
        expect(step["working-directory"], step.name).toBe("${{ runner.temp }}");
      }
    }
    expect(running.length).toBeGreaterThan(0);
  });

  it("runs an installed binary only where its job installs it, and every runner from the checkout", () => {
    const loose = jobs
      .filter(([, job]) => !(job.steps ?? []).some(installs))
      .flatMap(([label, job]) => (job.steps ?? []).filter((s) => INSTALLED_BIN.test(runOf(s))).map((s) => `${label}: ${s.name}`));
    const moved = jobs.flatMap(([label, job]) =>
      (job.steps ?? []).filter((s) => isRunner(s) && s["working-directory"] !== undefined).map((s) => `${label}: ${s.name}`),
    );

    expect(loose).toEqual([]);
    expect(moved).toEqual([]);
  });
});

/**
 * The red check (#231, PRD #212): a job that runs the tests a pull request adds
 * or changes against the merge-base, and reports each as red, broken or passed.
 * What its steps do to a tree and to a JUnit report is run in
 * `tests/red-check.test.ts`; this is what the job holds, where it sits, and that
 * it never stands between a pull request and its review.
 */
describe("the red check runs a PR's tests against the merge-base, holding nothing", () => {
  const redCheck = (): Job => jobNamed(REVIEW, "red-check");
  const INPUTS = ["red-check-command", "red-check-report", "red-check-test-globs"];

  /** Off unless configured: every input defaults to empty, and nothing requires one. */
  it("declares three optional inputs, all empty by default", () => {
    const inputs = workflowOf(REVIEW).on?.workflow_call?.inputs ?? {};

    for (const name of INPUTS) {
      expect(inputs[name], name).toMatchObject({ type: "string", default: "" });
      expect(inputs[name]?.required, name).toBeUndefined();
    }
    expect(inputs["red-check-command"]?.description).toMatch(/JUnit XML/);
  });

  /**
   * Skipped unless the command is set, so an adopter who sets nothing gets no
   * job. And the review's own two guards: it runs the PR's code, so a fork's
   * PR must never reach it.
   */
  it("runs only where it is configured, and carries the review's fork and label guards", () => {
    expect(unskipped(redCheck().if)).toBe(
      "github.event.label.name == 'agent:review' && " +
        "github.event.pull_request.head.repo.full_name == github.repository && " +
        "inputs.red-check-command != ''",
    );
  });

  /**
   * Installing the package needs `packages: read`, since GitHub Packages has
   * no anonymous install, and that is all the job adds (#422). It holds no
   * secret of the caller's, and the one token it names, the job's own, is the
   * install's, handed to that step alone: nothing that runs the PR's code, and
   * not `review:red-check-classify`, which runs after it.
   */
  it("holds only contents: read and packages: read, and hands the token to the install alone", () => {
    expect(redCheck().permissions).toEqual({ contents: "read", packages: "read" });
    expect(redCheck().env ?? {}).not.toHaveProperty("NODE_AUTH_TOKEN");
    expect(redCheck().env ?? {}).not.toHaveProperty("GH_TOKEN");
    const steps = redCheck().steps ?? [];
    const naming = steps.filter((s) => /secrets\.|github\.token|GITHUB_TOKEN|GH_TOKEN|LOOP_TOKEN/.test(JSON.stringify(s)));

    expect(naming.map((s) => s.name)).toEqual(["Install the package"]);
    expect(naming[0]?.env).toEqual({
      NPM_CONFIG_USERCONFIG: "${{ steps.npmrc.outputs.userconfig }}",
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
    });
    expect(JSON.stringify(redCheck())).not.toMatch(/secrets\.(?!GITHUB_TOKEN\b)/);
  });

  /**
   * Install before, no token after (#422). The package is installed while
   * nothing of the PR's has run, and both commands run that install from
   * `RUNNER_TEMP`, where `npm exec` takes it without asking the registry; so
   * `review:red-check-classify`, after the PR's code, has no token to lose,
   * and an install that code removed fails it, which leaves no report, read as
   * unreadable.
   */
  it("installs the package before the PR's code runs, and runs both commands from that install", () => {
    const steps = redCheck().steps ?? [];
    const names = steps.map((s) => s.name ?? "");

    expect(names).toEqual([
      "Checkout PR head",
      "Set up Node for the package",
      "Keep the package's registry to the package's steps",
      "Install the package",
      "Put the PR's test files over the merge-base",
      "Hand the placement to the job",
      "Look for a mise.toml",
      "Install the toolchain from mise.toml",
      "Setup Node.js",
      "Install dependencies",
      "Drop sudo",
      "Run the tests against the merge-base",
      "Classify each test as red, broken or passed",
      "Hand the report to the review",
    ]);
    const install = steps[names.indexOf("Install the package")];
    expect(install?.run).toBe(`npm install --prefix "$RUNNER_TEMP" --no-save @jeffwlawson/agent-workflows@${PIN.slice(1)}`);
    expect(install?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(install?.if).toBeUndefined();

    for (const [name, command] of [
      ["Put the PR's test files over the merge-base", "review:red-check-place"],
      ["Classify each test as red, broken or passed", "review:red-check-classify"],
    ] as const) {
      const step = steps[names.indexOf(name)];
      expect(step?.run, name).toBe(
        `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${PIN.slice(1)} -- agent-workflows ${command}`,
      );
      expect(step?.["working-directory"], name).toBe("${{ runner.temp }}");
      expect(step?.env?.["CHECKOUT"], name).toBe("${{ github.workspace }}");
      // Each input it declares, from its step or its job, and nothing else
      // from its step but the package's registry (#429). Actions sets
      // `GITHUB_SERVER_URL` on every step itself (#391).
      const declared = [...Object.keys(COMMANDS[command].inputs), "NPM_CONFIG_USERCONFIG"];
      expect(declared.filter((input) => input !== "GITHUB_SERVER_URL" && !(input in { ...redCheck().env, ...step?.env })), name).toEqual([]);
      expect(Object.keys(step?.env ?? {}).filter((input) => !declared.includes(input)), name).toEqual([]);
    }
    // However the steps before it ended, so a run that placed or ran nothing
    // still says so.
    expect(steps[names.indexOf("Classify each test as red, broken or passed")]?.if).toBe("always()");
  });

  /**
   * What `place` decided reaches the adopter's steps as one step output, and
   * the placement directory `classify` reads is the one `place` writes.
   */
  it("gates the adopter's steps on the placement, and hands classify place's directory", () => {
    const steps = redCheck().steps ?? [];
    const place = steps.find((s) => s.id === "place");
    const glue = steps.find((s) => s.id === "placed");
    const classify = steps.find((s) => s.name === "Classify each test as red, broken or passed");

    expect(glue?.run ?? "").toContain(`"\${RUNNER_TEMP}/red-check-place/place.json"`);
    expect(place?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}/red-check-place");
    expect(classify?.env?.["PLACE_DIR"]).toBe(place?.env?.["OUTPUT_DIR"]);
    expect(classify?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}");
    expect(classify?.env?.["SETUP_OUTCOME"]).toBe("${{ steps.setup.outcome }}");
    expect(classify?.env?.["EXIT_CODE"]).toBe("${{ steps.run.outputs.exit-code }}");
    for (const name of ["Look for a mise.toml", "Install the toolchain from mise.toml", "Setup Node.js", "Install dependencies", "Run the tests against the merge-base"]) {
      expect(steps.find((s) => s.name === name)?.if ?? "", name).toMatch(/^steps\.placed\.outputs\.status == 'ready'/);
    }
  });

  /**
   * The token the checkout used is not left in `.git/config` for the PR's
   * tests to read, and the toolchain saves no cache the PR's code could have
   * written into: one saved here would be restored on the base branch.
   */
  it("leaves no credential behind and saves no cache", () => {
    const steps = redCheck().steps ?? [];
    const checkout = steps.find((s) => (s.uses ?? "").startsWith("actions/checkout@"));
    const nodes = steps.filter((s) => (s.uses ?? "").startsWith("actions/setup-node@"));

    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.["ref"]).toBe("${{ github.event.pull_request.head.sha }}");
    expect(nodes).toHaveLength(2);
    for (const node of nodes) {
      expect(node.with?.["cache"], node.name).toBeUndefined();
      expect(node.with?.["package-manager-cache"], node.name).toBe(false);
    }
  });

  /**
   * On a slice round its base is the PRD branch before the slice (#235), and
   * on the final review it runs nothing, told apart by the mark the finishing
   * run writes, which the command names from `shared/record.ts`. The body and
   * the branch reach it through `env:`, never inline: they are the pull
   * request's to write.
   */
  it("hands the command the pull request's body and branch as data", () => {
    const place = (redCheck().steps ?? []).find((s) => s.id === "place");

    expect(place?.env?.["PR_BODY"]).toBe("${{ github.event.pull_request.body }}");
    expect(place?.env?.["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
    expect(place?.run ?? "").not.toContain("github.event");
  });

  /**
   * Nothing it produces is trusted beyond its report: no job output, and
   * nothing in the file reads one. The report is an artifact, written whatever
   * happened.
   */
  it("hands over its report as an artifact and nothing else", () => {
    expect(redCheck().outputs).toBeUndefined();
    expect(fs.readFileSync(REVIEW, "utf8")).not.toContain("needs.red-check.outputs");

    const upload = (redCheck().steps ?? []).find((s) => (s.uses ?? "").startsWith("actions/upload-artifact@"));
    expect(upload?.if).toBe("always()");
    expect(upload?.with?.["name"]).toBe("agent-red-check");
    expect(upload?.with?.["path"]).toBe("${{ runner.temp }}/red_check.json");
  });

  /**
   * The review `needs:` it so the report exists first, and runs however it
   * ended. `!cancelled()` drops the implicit "every need succeeded" that would
   * otherwise skip the review behind a skipped or failed red check, and
   * nothing in the condition reads the red check's result.
   */
  it("never stops the review, whether it was skipped or failed", () => {
    const review = jobOf(REVIEW);

    expect(review.needs).toContain("red-check");
    expect(unskipped(review.if) ?? "").toMatch(/^!cancelled\(\) && needs\.time-limit\.result == 'success' && /);
    expect(review.if ?? "").not.toContain("red-check");
    expect(review.if ?? "").not.toMatch(/\balways\(\)/);
  });

  /** Its check run reads red when it finds a red test, which is not CI. */
  it("never feeds ci_result", () => {
    expect("review / red-check").toMatch(AGENT_CHECKS);
    expect("agent-review / red-check").toMatch(AGENT_CHECKS);
  });

  /**
   * Both caller sets show the inputs commented out, the way an adopter turns
   * the check on, and neither sets them: this repository's caller pins a
   * release that may not declare them, and GitHub fails a caller passing an
   * input its reusable does not declare.
   */
  it.each(eachCaller(callersOfWorkflow(REVIEW)))(
    "%s: shows the inputs commented out",
    (_name, caller) => {
      const text = fs.readFileSync(caller.file, "utf8");

      for (const name of INPUTS) {
        expect(text).toMatch(new RegExp(`^\\s*# ${name}: \\S`, "m"));
        expect(caller.job.with?.[name]).toBeUndefined();
      }
    },
  );

  /**
   * The review reads the report (#232): fetched only where the check is on,
   * and never a step that can fail the review, since a report that did not
   * arrive is a fact the runner reads as unknown. Whether it is on goes to the
   * runner beside the file, since "off" and "lost" both leave no file.
   */
  it("hands the review its report, and whether the check is on", () => {
    const steps = stepsOf(REVIEW);
    const fetch = steps.find((s) => s.name === "Fetch the red check's report");
    const agent = steps.find((s) => s.name === "Run review agent");
    const names = steps.map((s) => s.name ?? "");

    expect(fetch?.uses).toMatch(/^actions\/download-artifact@/);
    expect(fetch?.with?.["name"]).toBe("agent-red-check");
    expect(fetch?.with?.["path"]).toBe("${{ runner.temp }}/red-check");
    expect(fetch?.if).toBe("steps.state.outputs.proceed == 'true' && inputs.red-check-command != ''");
    expect(fetch?.["continue-on-error"]).toBe(true);
    expect(names.indexOf("Fetch the red check's report")).toBeLessThan(names.indexOf("Run review agent"));
    expect(agent?.env?.["RED_CHECK_CONFIGURED"]).toBe("${{ inputs.red-check-command != '' }}");
    expect(agent?.env?.["RED_CHECK_FILE"]).toBe("${{ runner.temp }}/red-check/red_check.json");
  });
});

/**
 * **The job that runs the agent can write nothing, and the jobs that write run
 * no agent.** The agent ran with the runner's passwordless `sudo` until a
 * *Drop sudo* step (#891) took it away, and with it could read the runner
 * process's memory, which holds every secret its job names from the job's
 * start — in a step that never runs, too (probed 2026-10-02). It still runs
 * as the user every step of its job runs as, so it can read what that user
 * can and leave something behind for a later step on the same runner. So
 * the split, not the scrubbing, is the boundary: the agent's job names no PAT
 * and holds a read-only token, and everything that writes runs on a runner the
 * agent never touched, taking from it only an artifact it checks.
 *
 * Every assertion here reads the file, not a list of steps, where a PAT named
 * anywhere would put it on the agent's runner.
 */
describe("a split run keeps every write off the agent's runner", () => {
  const splits = Object.keys(SPLIT_RUNS).map((file) => [path.basename(file), file] as const);
  const PAT_REFERENCE = /secrets\.AGENT_PAT/;
  const otherLabel = (label: string): string =>
    `\${{ github.event.label.name != '${label}' && format('-other-{0}', github.run_id) || '' }}`;

  /**
   * What differs between the four, each for a reason the workflow states: the
   * agent's job's `if:` (update-branch's runs only on a conflicted merge, and
   * implement-prd's only on a run that builds a slice and did not park), the
   * read scopes its runner needs, what its gate writes to, the group it holds,
   * how it bundles, and what the publish job checks the bundle against.
   */
  const SPEC: Readonly<
    Record<
      string,
      {
        readonly agentIf: string;
        readonly agentPermissions: Readonly<Record<string, string>>;
        readonly gateWrites: readonly string[];
        readonly group: string;
        /**
         * The agent's job's `git bundle create`, where a shell step bundles:
         * fix's is `fix:bundle` (#472), update-branch's
         * `update-branch:bundle` (#483), implement's `implement:bundle`
         * (#491), and implement-prd's `implement-prd:bundle` (#501).
         */
        readonly bundle?: string;
        readonly bundleIf: string;
        readonly branch: string;
        readonly patJobs: readonly string[];
      }
    >
  > = {
    "implement.yml": {
      // Not on an approval (#903), which pushes the staged commit with no agent.
      agentIf: "needs.gate.outputs.refused == 'false' && needs.gate.outputs.approved == ''",
      agentPermissions: { contents: "read", issues: "read", packages: "read" },
      gateWrites: ["issues"],
      group: `agent-implement-issue-\${{ github.event.issue.number }}${otherLabel("agent:implement")}`,
      bundleIf: "success()",
      branch: "BRANCH",
      // The push is `implement:publish`'s (#492), whose tests hold its checks;
      // the gate mints the loop's token to read an approval with (#903).
      patJobs: ["gate", "publish"],
    },
    "fix.yml": {
      agentIf: "needs.gate.outputs.refused == 'false' && needs.gate.outputs.approved == ''",
      // `issues: read` for a PRD's sub-issues, which place the fix round (#348).
      agentPermissions: { contents: "read", issues: "read", packages: "read", "pull-requests": "read" },
      gateWrites: ["pull-requests"],
      group: `agent-pr-\${{ github.event.pull_request.number }}${otherLabel("agent:fix")}`,
      // However the job ended (#303): a stopped run's commits are rescued.
      bundleIf: "always()",
      branch: "BRANCH",
      patJobs: ["gate", "publish"],
    },
    "update-branch.yml": {
      // Not on an approval (#928), which pushes the staged resolution with no agent.
      agentIf: "needs.gate.outputs.refused == 'false' && needs.gate.outputs.status == 'conflicts' && needs.gate.outputs.approved == ''",
      agentPermissions: { contents: "read", packages: "read", "pull-requests": "read" },
      gateWrites: ["pull-requests"],
      group: `agent-pr-\${{ github.event.pull_request.number }}${otherLabel("agent:update-branch")}`,
      bundleIf: "success()",
      branch: "BRANCH",
      // The gate mints the loop's token to read an approval with (#928).
      patJobs: ["gate", "publish"],
    },
    "implement-prd.yml": {
      // Not on an approval (#928), which pushes the staged slice with no agent.
      agentIf: "needs.gate.outputs.refused == 'false' && needs.gate.outputs.build == 'true' && needs.gate.outputs.approved == '' && needs.catch_up.outputs.parked != 'true'",
      // No `pull-requests: read` since #505: the runner no longer reads the
      // PRD PR's rounds, `implement-prd:conclude` does.
      agentPermissions: { contents: "read", issues: "read", packages: "read" },
      gateWrites: ["issues", "pull-requests"],
      group: `agent-implement-prd-issue-\${{ github.event.issue.number }}${otherLabel("agent:implement")}`,
      // However the job ended (#303): a stopped run's commits are rescued.
      bundleIf: "always()",
      branch: "PRD_BRANCH",
      // The push is `implement-prd:publish`'s (#502), whose tests hold its checks.
      // The catch-up pushes the default branch's merge before the agent runs,
      // on a runner of its own; the gate mints the loop's token to read an
      // approval with (#928).
      patJobs: ["gate", "catch_up", "publish"],
    },
  };
  const specOf = (name: string): (typeof SPEC)[string] => {
    const spec = SPEC[name];
    expect(spec, name).toBeDefined();
    return spec as (typeof SPEC)[string];
  };

  it("is every workflow that runs an agent to write code", () => {
    expect(splits.map(([name]) => name).sort()).toEqual(["fix.yml", "implement-prd.yml", "implement.yml", "update-branch.yml"]);
  });

  it.each(splits)("%s: runs gate, agent and publish in that order", (name, file) => {
    const jobs = workflowOf(file).jobs;
    const ids = SPLIT_RUNS[file] ?? [];
    const { gate, agent, publish } = rolesOf(file);
    const before = ids.slice(0, ids.indexOf(agent));

    expect(Object.keys(jobs)).toEqual(ids);
    expect(ids[0]).toBe(gate);
    expect(ids.at(-1)).toBe(publish);
    expect(jobs[agent]?.needs).toEqual(before.length === 1 ? gate : before);
    expect(unskipped(jobs[agent]?.if)).toBe(specOf(name).agentIf);
    expect(jobs[publish]?.needs).toEqual(ids.slice(0, -1));
    // However the agent's job ended, but never for another label's event or
    // a run the gate refused or deferred.
    expect(unskipped(jobs[publish]?.if)).toBe(
      `always() && needs.${gate}.result != 'skipped' && needs.${gate}.outputs.refused != 'true'`,
    );
  });

  it.each(splits)("%s: runs the agent in its own job and nowhere else", (_, file) => {
    const { agent } = rolesOf(file);
    // The runner, by its name: a command such as `fix:publish` runs in the
    // publish job, and starts no agent.
    const runs = (id: string): boolean =>
      (jobNamed(file, id).steps ?? []).some((s) => subcommandRun(s) === agent);

    for (const id of SPLIT_RUNS[file] ?? []) expect(runs(id), id).toBe(id === agent);
  });

  it.each(splits)("%s: names no PAT anywhere in the agent's job, nor in the gate but in its loop token's mint", (_, file) => {
    const { gate, agent } = rolesOf(file);
    expect(JSON.stringify(jobNamed(file, agent)), agent).not.toMatch(PAT_REFERENCE);
    // `implement` and `fix` mint the loop's token in the gate, which reads who
    // approved a staged change with it (#903), in that step alone.
    for (const step of (jobNamed(file, gate).steps ?? []).filter((s) => s.id !== "token")) {
      expect(JSON.stringify(step), `${gate} ${step.name}`).not.toMatch(PAT_REFERENCE);
    }
  });

  it.each(splits)("%s: gives the agent's job a token that writes nothing", (name, file) => {
    const permissions = jobNamed(file, rolesOf(file).agent).permissions ?? {};

    expect(permissions).toEqual(specOf(name).agentPermissions);
    expect(Object.values(permissions)).not.toContain("write");
  });

  it.each(splits)("%s: writes from the gate only to the issue or the pull request", (name, file) => {
    const permissions = jobNamed(file, rolesOf(file).gate).permissions ?? {};

    expect(Object.entries(permissions).filter(([, level]) => level === "write").map(([scope]) => scope)).toEqual(
      specOf(name).gateWrites,
    );
  });

  /**
   * The agent's job's outputs are the agent's to write, so the publish job
   * reads none of them, and the agent's job declares none to read. What the
   * publish job pushes is the artifact; where it pushes it and what it checks
   * it against come from the jobs no agent ran in.
   */
  it.each(splits)("%s: takes nothing from the agent's job but its artifact", (_, file) => {
    const { agent } = rolesOf(file);
    const text = fs.readFileSync(file, "utf8");
    // Fix's one exception (#469), update-branch's (#485), implement's (#493)
    // and implement-prd's (#505): whether its job ran out of time, which only
    // that job can measure, as review's job does, and which picks between two
    // sentences of a stopped run's comment and decides nothing else.
    // Implement's second (#270): how its bundle step ended, which picks
    // between "no commits" and "not saved" where there is no bundle, and
    // rescues nothing either way.
    if (file.endsWith("implement.yml")) {
      expect(jobNamed(file, agent).outputs).toEqual({ "timed-out": "${{ steps.outcome.outputs.timed-out }}", bundled: "${{ steps.bundle.outcome }}" });
      expect(text.match(new RegExp(`needs\\.${agent}\\.outputs\\.[\\w-]+`, "g"))).toEqual([`needs.${agent}.outputs.timed-out`, `needs.${agent}.outputs.bundled`]);
      return;
    }
    if (file.endsWith("fix.yml") || file.endsWith("update-branch.yml") || file.endsWith("implement-prd.yml")) {
      expect(jobNamed(file, agent).outputs).toEqual({ "timed-out": "${{ steps.outcome.outputs.timed-out }}" });
      expect(text.match(new RegExp(`needs\\.${agent}\\.outputs\\.[\\w-]+`, "g"))).toEqual([`needs.${agent}.outputs.timed-out`]);
      return;
    }
    expect(jobNamed(file, agent).outputs).toBeUndefined();
    expect(text).not.toContain(`needs.${agent}.outputs`);
  });

  /**
   * One group for the whole run, at workflow level, or a second run for the
   * same issue or pull request could start between this run's agent and its
   * push: a job-level group is released when the job ends. And keyed on the
   * label, because a workflow-level group is entered before any job's `if:`
   * is evaluated (#309), and admits one pending run, cancelling the one it
   * replaces: another label's event would cancel a queued run of this one.
   */
  it.each(splits)("%s: holds the whole run in one group, which another label's event cannot take", (name, file) => {
    const workflow = workflowOf(file);

    expect(workflow.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(workflow.concurrency?.group).toBe(specOf(name).group);
    for (const job of jobsOf(file)) expect(job.concurrency).toBeUndefined();
  });

  it.each(splits.filter(([name]) => specOf(name).bundle !== undefined))(
    "%s: hands the agent's commits over as a bundle of the one branch, however the job ended",
    (name, file) => {
      const steps = jobNamed(file, rolesOf(file).agent).steps ?? [];
      const names = steps.map((s) => s.name);
      const bundle = steps.find((s) => s.name === "Bundle the branch");
      const upload = steps.find((s) => s.name === "Hand the branch to the publish job");

      expect(bundle?.run ?? "").toContain(specOf(name).bundle);
      expect(bundle?.if).toBe(specOf(name).bundleIf);
      // Last, so it carries a reason file however the agent's run ended.
      expect(names.slice(-2)).toEqual(["Bundle the branch", "Hand the branch to the publish job"]);
      expect(upload?.if).toBe("always()");
      expect(upload?.with?.["path"]).toContain("${{ runner.temp }}/branch.bundle");
      expect(upload?.with?.["path"]).toContain("${{ runner.temp }}/failure_reason.txt");
    },
  );

  /** What the bundle is checked against comes from a job no agent ran in. */
  it("checks each bundle against a job that ran no agent", () => {

    // implement's are the gate's base commit and the branch's tip as the gate
    // read it, handed to `implement:publish` (#492).
    const opened = (jobNamed(IMPLEMENT, "publish").steps ?? []).find((s) => s.id === "publish");
    expect(opened?.env?.["BASE_SHA"]).toBe("${{ needs.gate.outputs.base }}");
    expect(opened?.env?.["BRANCH_TIP"]).toBe("${{ needs.gate.outputs.tip }}");
    expect(jobNamed(IMPLEMENT, "gate").outputs?.["base"]).toBe("${{ steps.state.outputs.base }}");
    expect(jobNamed(IMPLEMENT, "gate").outputs?.["tip"]).toBe("${{ steps.state.outputs.tip }}");
    // update-branch's are the event's head and the gate's base commit,
    // handed to `update-branch:publish` (#484).
    const refresh = (jobNamed(path.join(WORKFLOW_DIR, "update-branch.yml"), "publish").steps ?? []).find((s) => s.id === "publish");
    expect(refresh?.env?.["BASE_SHA"]).toBe("${{ needs.gate.outputs.base }}");
    expect(refresh?.env?.["HEAD_SHA"]).toBe("${{ github.event.pull_request.head.sha }}");
    expect(jobNamed(path.join(WORKFLOW_DIR, "update-branch.yml"), "gate").outputs?.["base"]).toBe("${{ steps.merged.outputs.base }}");
    // implement-prd's is the tip the catch-up left, handed to
    // `implement-prd:publish` (#502).
    const marked = (jobNamed(PRD, "publish").steps ?? []).find((s) => s.id === "publish");
    expect(marked?.env?.["BASE_SHA"]).toBe("${{ needs.catch_up.outputs.head }}");
    expect(jobNamed(path.join(WORKFLOW_DIR, "implement-prd.yml"), "catch_up").outputs?.["head"]).toBe("${{ steps.state.outputs.head }}");
    // fix's is the event's head, which the gate confirmed is the branch's,
    // handed to `fix:publish` and `fix:conclude` as `HEAD_SHA` (#468, #469).
    for (const step of (jobNamed(path.join(WORKFLOW_DIR, "fix.yml"), "publish").steps ?? []).filter((s) => /agent-workflows fix:/.test(s.run ?? ""))) {
      expect(step.env?.["HEAD_SHA"], step.name).toBe("${{ github.event.pull_request.head.sha }}");
    }
  });

  it.each(splits)("%s: spends the PAT only in the jobs that write and run no agent", (name, file) => {
    const allowed = specOf(name).patJobs;
    for (const [id, job] of Object.entries(workflowOf(file).jobs)) {
      if (allowed.includes(id)) expect(JSON.stringify(job), id).toMatch(PAT_REFERENCE);
      else expect(JSON.stringify(job), id).not.toMatch(PAT_REFERENCE);
    }
  });
});

/**
 * **The loop writes with the loop's token** (#319, #320, PRD #314). One
 * composite action, `.github/actions/loop-token`, chooses it: an installation
 * token minted for the loop's App where its ID and key are both set, else
 * `AGENT_PAT`, else the workflow token, and says which it chose. Every write
 * `AGENT_PAT` made, on either side, is now made with what it returns, and a
 * step deciding whether a label it adds fires anything reads its source.
 *
 * It mints only in a job that writes and runs no agent, at that job's start,
 * and no token passes between jobs. That is what keeps the App's key and
 * every token minted from it off the agent's runner, which holds every secret
 * its job names (#307). The one other job naming it is review's `time-limit`,
 * which asks it for the source alone, so that the review job can tell whether
 * a fix round would start without naming a secret.
 *
 * Executed in `tests/loop-token-step.test.ts`; what is asserted here is where
 * it runs, what it is handed and what reads its outputs.
 */
describe("the loop resolves its token in the jobs that write", () => {
  interface Action {
    readonly inputs?: Record<string, { readonly required?: boolean; readonly default?: string }>;
    readonly outputs?: Record<string, { readonly value?: string }>;
    readonly runs?: { readonly using?: string; readonly steps?: readonly Step[] };
  }
  const action = (): Action => parseFile(TOKEN_ACTION) as Action;
  const actionStep = (id: string): Step | undefined => (action().runs?.steps ?? []).find((s) => s.id === id);

  const RESOLVER = `jeffwlawson/agent-workflows/.github/actions/loop-token@${PIN}`;
  const TOKEN = "${{ steps.token.outputs.token }}";
  const SOURCE = "${{ steps.token.outputs.source }}";
  /** Every expression naming a secret but the agent's token or the job token, as `forbidden` reads it below. */
  const writingSecrets = (node: unknown): string[] =>
    [...JSON.stringify(node).matchAll(/\$\{\{.*?\}\}/g)]
      .map((m) => m[0])
      .filter((e) => /(?<![\w.-])secrets(?![\w-])(?!\.(?:CLAUDE_CODE_OAUTH_TOKEN|GITHUB_TOKEN)(?![\w-]))/i.test(e));
  const resolves = (s: Step): boolean => (s.uses ?? "").includes("/actions/loop-token@");
  /**
   * Each workflow's jobs that mint: the ones that write what the workflow
   * token cannot. A gate-side job, a publish job, or one of review's two
   * posting jobs, and never the agent's.
   */
  const MINTING: Readonly<Record<string, readonly string[]>> = {
    // The gate reads who approved a staged change with it (#903).
    [IMPLEMENT]: ["gate", "publish"],
    // The catch-up pushes the default branch's merge before the agent runs;
    // the gate reads who approved a staged slice with it (#928).
    [PRD]: ["gate", "catch_up", "publish"],
    [REVIEW]: ["post-review", "advance"],
    [path.join(WORKFLOW_DIR, "fix.yml")]: ["gate", "publish"],
    // The gate reads who approved a staged resolution with it (#928).
    [path.join(WORKFLOW_DIR, "update-branch.yml")]: ["gate", "publish"],
    // The one job of a workflow that runs no agent at all (#588), which arms
    // and merges with it.
    [MERGE]: ["merge"],
  };
  /** …and the one job that asks it only which token that would be. */
  const CHOOSING: Readonly<Record<string, readonly string[]>> = { [REVIEW]: ["time-limit"] };
  const MINTING_ROLES = ["gate", "catch_up", "publish", "post-review", "advance"];
  const mintingJobs = (file: string): readonly (readonly [string, Job])[] =>
    (MINTING[file] ?? []).map((id) => [id, jobNamed(file, id)] as const);
  const namingJobs = (file: string): readonly (readonly [string, Job])[] =>
    [...(MINTING[file] ?? []), ...(CHOOSING[file] ?? [])].map((id) => [id, jobNamed(file, id)] as const);
  /** Every line of a step's script that is not a shell comment. */
  const codeOf = (s: Step): string => (s.run ?? "").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");

  it("covers every workflow that writes with more than the workflow token", () => {
    expect([...RESOLVING].sort()).toEqual(Object.keys(MINTING).sort());
    // follow-ups files its issues with the workflow token, and names no other.
    expect(runnerWorkflows.filter((f) => !RESOLVING.includes(f)).map((f) => path.basename(f))).toEqual(["follow-ups.yml"]);
  });

  it("is named only in the jobs that write and run no agent, and review's time limit, once in each", () => {
    const naming = runnerWorkflows.flatMap((file) =>
      Object.entries(workflowOf(file).jobs).flatMap(([id, job]) =>
        (job.steps ?? []).filter(resolves).map(() => `${path.basename(file)} ${id}`),
      ),
    );

    expect(naming.sort()).toEqual(
      RESOLVING.flatMap((file) => namingJobs(file).map(([id]) => `${path.basename(file)} ${id}`)).sort(),
    );
  });

  /**
   * App tokens are minted in a gate, publish, `post-review` or `advance` job
   * alone, and in merge's one job, the only job of a workflow with no agent
   * in it anywhere: it checks nothing out and starts no model (#588).
   */
  it("mints only in a gate, publish, post-review or advance job, never the agent's", () => {
    for (const file of RESOLVING) {
      for (const [id, job] of mintingJobs(file)) {
        if (file === MERGE) {
          expect(Object.keys(workflowOf(file).jobs)).toEqual([id]);
          expect(JSON.stringify(job)).not.toMatch(/actions\/checkout@|claude-code|CLAUDE_CODE_OAUTH_TOKEN/);
          continue;
        }
        expect(MINTING_ROLES, `${path.basename(file)} ${id}`).toContain(id);
        expect(id).not.toBe(path.basename(file, ".yml"));
      }
    }
  });

  it.each(RESOLVING)("%s: hands the resolver the App's secrets, the PAT and the job token, at a pin", (file) => {
    for (const [id, job] of namingJobs(file)) {
      const step = (job.steps ?? []).find(resolves);
      const choosing = (CHOOSING[file] ?? []).includes(id);

      expect(step?.uses, id).toBe(RESOLVER);
      expect(step?.id, id).toBe("token");
      expect(step?.with, id).toEqual({
        "app-id": "${{ secrets.AGENT_APP_ID }}",
        "private-key": "${{ secrets.AGENT_APP_PRIVATE_KEY }}",
        "agent-pat": "${{ secrets.AGENT_PAT }}",
        "github-token": "${{ secrets.GITHUB_TOKEN }}",
        ...(choosing ? { "choose-only": "true" } : {}),
        ...(file === MERGE || (file === path.join(WORKFLOW_DIR, "update-branch.yml") && id === "publish") ? { account: "true" } : {}),
      });
    }
  });

  /**
   * `time-limit` hands the source across, and the review job reads it where
   * the budget decides whether a round can start: `review:budget` (#331),
   * whose tests hold that a label the workflow token adds starts none.
   */
  it("tells the review job which token the loop writes with, and nothing else", () => {
    const count = (jobNamed(REVIEW, "review").steps ?? []).find((s) => /-- agent-workflows review:budget$/.test(s.run ?? ""));

    expect(jobNamed(REVIEW, "time-limit").outputs?.["token-source"]).toBe(SOURCE);
    expect(count?.env?.["LOOP_TOKEN_SOURCE"]).toBe("${{ needs.time-limit.outputs.token-source }}");
    expect(JSON.stringify(jobNamed(REVIEW, "time-limit"))).not.toContain("steps.token.outputs.token");
  });

  /**
   * Before the job's first use of it. A gate-side or publish job resolves it
   * at its start, where nothing runs before it but the fetches of what the
   * jobs ahead handed over, and fix's one checkout (#468), and a publish job
   * `always()`, since it also
   * reports a failed agent and takes the trigger label off after one.
   *
   * Review's advance job resolves it right after Node, ahead of the
   * download and `review:advance` (#423), which is handed it and is told
   * its outcome: a mint that fails no longer costs the progress list, which
   * advance writes with the workflow token, so it need not wait (#330
   * review).
   *
   * Review's posting job resolves it **at its start** again (ADR 0005, #417),
   * since `review:publish` and `review:conclude` are handed it: its first
   * step, with nothing ahead of it (#419).
   */
  it.each(RESOLVING)("%s: resolves the token before the job's first use of it", (file) => {
    for (const [id, job] of mintingJobs(file)) {
      const steps = job.steps ?? [];
      const at = steps.findIndex(resolves);
      const first = steps.findIndex((s) => JSON.stringify(s).includes("steps.token.outputs"));

      expect(first, id).toBeGreaterThan(at);
      if (id === "post-review") {
        expect(at).toBe(0);
        expect(steps[at]?.if).toBe("needs.review.outputs.proceed == 'true' && needs.review.result == 'success'");
        continue;
      }
      // Every gate resolves it after the gate's Node, and `update-branch`'s
      // after the install beside it, ahead of the gate's command, which reads
      // with it (#903, #928).
      if (id === "advance" || id === "gate") {
        expect(steps.slice(0, at).map((s) => s.uses ?? s.name), id).toEqual(
          file.endsWith("update-branch.yml") ? ["actions/setup-node@v7", "Install the package"] : ["actions/setup-node@v7"],
        );
        expect(steps[at]?.if).toBeUndefined();
        continue;
      }
      // Merge's one job resolves it after the clock and the registry's Node,
      // ahead of the gate, its first command (#588).
      if (file === MERGE) {
        expect(steps.slice(0, at).map((s) => s.name), id).toEqual(["Start the clock", "Authenticate to GitHub Packages"]);
        expect(steps[at]?.if, id).toBeUndefined();
        continue;
      }
      // Fix's publish job resolves it at its start, as review's posting job
      // does, since both its commands are handed it (#469).
      if (file.endsWith("fix.yml")) {
        expect(at, id).toBe(0);
        expect(steps[at]?.if, id).toBe("always()");
        continue;
      }
      for (const before of steps.slice(0, at)) expect(before.uses ?? "", `${id}: ${before.name}`).toMatch(/^actions\/download-artifact@/);
      expect(steps[at]?.if, id).toBe(id === "publish" ? "always()" : undefined);
    }
  });

  /**
   * Only the resolver is handed a secret that writes; every other step takes
   * the token it returns, and decides on the source it reports. No step asks
   * whether the PAT is set any more.
   */
  it.each(RESOLVING)("%s: names a writing secret only to hand it to the resolver", (file) => {
    for (const [id, job] of Object.entries(workflowOf(file).jobs)) {
      expect(writingSecrets(job.env ?? {}), id).toEqual([]);
      expect(writingSecrets(job.outputs ?? {}), id).toEqual([]);
      for (const step of job.steps ?? []) {
        if (resolves(step)) continue;
        expect(writingSecrets(step), `${id}: ${step.name}`).toEqual([]);
        expect(step.env?.["HAS_PAT"], `${id}: ${step.name}`).toBeUndefined();
        for (const name of ["PUSH_TOKEN", "REQUEST_TOKEN", "LOOP_TOKEN"]) {
          if (step.env?.[name] !== undefined) expect(step.env[name], `${id}: ${step.name}`).toBe(TOKEN);
        }
        if (step.env?.["TOKEN_SOURCE"] !== undefined && id !== "review") {
          expect(step.env["TOKEN_SOURCE"], `${id}: ${step.name}`).toBe(SOURCE);
        }
        // Or none at all, `""`, for a command after the agent (#472).
        const token = step.env?.["GH_TOKEN"];
        if (token !== undefined) expect([TOKEN, "${{ secrets.GITHUB_TOKEN }}", ""], `${id}: ${step.name}`).toContain(token);
      }
    }
  });

  /**
   * The writes `AGENT_PAT` made: every push, `gh pr create`, `gh pr ready`,
   * every trigger label added for another run to fire on, and whatever a step
   * writes under a token it names on the command itself. A gate's claim
   * re-adds the run's own label with the workflow token, on purpose, so that
   * it fires nothing; a re-request of it is made under a token named on the
   * command. Each is made with the resolved token, and
   * each `agent:review` or `agent:update-branch` added reads the source, to warn or comment instead where it
   * is the workflow token and the write would fire nothing or be refused.
   * `agent:fix` is added only where the budget, which read the source, said a
   * round starts.
   */
  it.each(RESOLVING)("%s: makes every write the workflow token cannot with the resolved token", (file) => {
    const INLINE = /\bGH_TOKEN="\$([A-Z_]+)" gh /;
    const own = `agent:${path.basename(file, ".yml").replace(/-prd$/, "")}`;
    const handOff = new RegExp(
      `--add-label "(?!${own}")agent:(review|fix|implement|update-branch)"`,
    );
    const writes = Object.values(workflowOf(file).jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((s) => /\bpush (--force |--force-with-lease=\S+ )?origin\b|\bgh pr create\b|\bgh pr ready\b/.test(codeOf(s)) || handOff.test(codeOf(s)) || INLINE.test(codeOf(s)));

    // Review's writes are all its commands' (#417, #419, #423), each handed
    // the resolved token as `LOOP_TOKEN`, which the test above holds, and so
    // are fix's (#468, #469), update-branch's (#484, #485), implement's
    // (#492) and implement-prd's (#500, #502, #505), and every one merge's
    // (#588) makes.
    if (file === REVIEW || file.endsWith("fix.yml") || file.endsWith("update-branch.yml") || file === IMPLEMENT || file === PRD || file === MERGE) {
      expect(writes).toEqual([]);
      return;
    }
    expect(writes.length).toBeGreaterThan(0);
    for (const step of writes) {
      const code = codeOf(step);
      // A command naming its own token is held line by line. The workflow
      // token is allowed there only for a read (#345): the fix round reads
      // the statuses with it: the step's job grants the workflow token the
      // read, and an App made before #588 holds no `statuses` scope, which
      // only the merge arm spends.
      for (const line of code.split("\n")) {
        const inline = INLINE.exec(line)?.[1];
        if (inline === undefined) continue;
        if (step.env?.[inline] === "${{ secrets.GITHUB_TOKEN }}") {
          expect(line, `${step.name}: ${inline}`).toMatch(/GH_TOKEN="\$[A-Z_]+" gh api (?!.*--method)/);
        } else {
          expect(step.env?.[inline], `${step.name}: ${inline}`).toBe(TOKEN);
        }
      }
      const bare = code
        .split("\n")
        .filter((l) => !INLINE.test(l))
        .join("\n");
      if (/\bpush (--force |--force-with-lease=\S+ )?origin\b|\bgh pr create\b|\bgh pr ready\b/.test(bare) || handOff.test(bare)) {
        const variable = /\bpush\b/.test(bare) ? "PUSH_TOKEN" : "GH_TOKEN";
        expect(step.env?.[variable], `${step.name}: ${variable}`).toBe(TOKEN);
      }
      if (/--add-label "agent:(review|update-branch)"|GH_TOKEN="\$[A-Z_]+" gh issue comment\b/.test(code)) {
        expect(step.env?.["TOKEN_SOURCE"], step.name).toBe(SOURCE);
        expect(code, step.name).toContain('[ "$TOKEN_SOURCE" != "app" ] && [ "$TOKEN_SOURCE" != "pat" ]');
      }
    }
  });

  /**
   * The PRD chain's advance chooses nothing either: `review:advance` is handed
   * the token and its source, and the mint's outcome, and picks per write.
   */
  it("hands the PRD chain's advance the resolved token, its source and the mint's outcome", () => {
    const advance = (jobNamed(REVIEW, "advance").steps ?? []).find((s) => s.name === "Advance the PRD chain");

    expect(advance?.env?.["LOOP_TOKEN"]).toBe(TOKEN);
    expect(advance?.env?.["LOOP_TOKEN_SOURCE"]).toBe(SOURCE);
    expect(advance?.env?.["MINT_OUTCOME"]).toBe("${{ steps.token.outcome }}");
  });

  it.each(RESOLVING)("%s: declares the App's two secrets, optional", (file) => {
    const declared = workflowOf(file).on?.workflow_call?.secrets ?? {};

    for (const name of APP_SECRETS) expect(declared[name]?.required, name).toBe(false);
  });

  /**
   * **Only the resolver chooses** (#320). Everywhere else a loop secret is
   * passed on as it is, `${{ secrets.<name> }}`: never compared, never ORed
   * with another, and never weighed against the workflow token. Over every
   * workflow, the callers included, and every composite action but the
   * resolver.
   */
  it("leaves the choice between App, PAT and workflow token to the resolver alone", () => {
    const actions = fs
      .readdirSync(path.join(".github", "actions"))
      .map((name) => path.join(".github", "actions", name, "action.yml"))
      .filter((file) => file !== TOKEN_ACTION);
    const files = [...workflowFiles, ...actions];

    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const expressions = [...text.matchAll(/\$\{\{[\s\S]*?\}\}/g)].map((m) => m[0]);
      const choosing = expressions.filter(
        (e) =>
          /AGENT_PAT|AGENT_APP_ID|AGENT_APP_PRIVATE_KEY/.test(e) &&
          !/^\$\{\{ secrets\.(AGENT_PAT|AGENT_APP_ID|AGENT_APP_PRIVATE_KEY) \}\}$/.test(e),
      );

      expect(choosing, file).toEqual([]);
      expect(expressions.filter((e) => /secrets\.GITHUB_TOKEN\s*\|\||\|\|\s*secrets\.GITHUB_TOKEN/.test(e)), file).toEqual([]);
      expect(text, file).not.toContain("HAS_PAT");
    }
  });

  /** Every input but the job token is optional, since an unset secret arrives empty. */
  it("is a composite taking the three optional secrets, the job token, a choose-only switch and an account switch", () => {
    expect(action().runs?.using).toBe("composite");
    expect(action().inputs).toEqual({
      "app-id": expect.objectContaining({ required: false, default: "" }),
      "private-key": expect.objectContaining({ required: false, default: "" }),
      "agent-pat": expect.objectContaining({ required: false, default: "" }),
      "github-token": expect.objectContaining({ required: true }),
      "choose-only": expect.objectContaining({ required: false, default: "false" }),
      account: expect.objectContaining({ required: false, default: "false" }),
    });
  });

  /**
   * **The account the token writes as** (#588), asked for by the merge gate
   * alone, which reads an arm back only where that account posted it: the
   * App's bot by the mint's slug, the PAT's owner asked of GitHub with the
   * PAT, only where `account` asks, and the workflow token's own. Never
   * under `choose-only`, and empty unasked.
   */
  it("names the account it writes as, only where asked", () => {
    const named = actionStep("pat-account");

    expect(named?.if).toBe("steps.choose.outputs.source == 'pat' && inputs.account == 'true' && inputs.choose-only != 'true'");
    expect(named?.env).toEqual({ GH_TOKEN: "${{ inputs.agent-pat }}" });
    expect(named?.run).toContain('login="$(gh api user --jq .login)"');
    expect(named?.run).toContain('echo "login=${login}" >> "$GITHUB_OUTPUT"');
    const login = action().outputs?.["login"]?.value ?? "";
    expect(login.startsWith("${{ inputs.account == 'true' && inputs.choose-only != 'true' && (")).toBe(true);
    expect(login).toContain("steps.choose.outputs.source == 'app' && format('{0}[bot]', steps.mint.outputs.app-slug)");
    expect(login).toContain("steps.choose.outputs.source == 'pat' && steps.pat-account.outputs.login");
    expect(login).toContain(`steps.choose.outputs.source == 'workflow' && '${DEFAULT_LOOP_ACCOUNT}'`);
    // Asked for in the merge gate's job, and in update-branch's publish job,
    // which carries the arm on to a clean refresh only where that account
    // posted it (#589).
    const asking = runnerWorkflows.flatMap((file) =>
      Object.entries(workflowOf(file).jobs).flatMap(([id, job]) =>
        (job.steps ?? []).filter((step) => step.with?.["account"] !== undefined).map(() => `${path.basename(file)} ${id}`),
      ),
    );
    expect(asking.sort()).toEqual(["merge.yml merge", "update-branch.yml publish"]);
  });

  /** The choice needs no secret: its step is told only whether each is set. */
  it("chooses from whether each is set, never from a value", () => {
    expect(actionStep("choose")?.env).toEqual({
      HAS_APP_ID: "${{ inputs.app-id != '' }}",
      HAS_APP_KEY: "${{ inputs.private-key != '' }}",
      HAS_PAT: "${{ inputs.agent-pat != '' }}",
    });
  });

  /**
   * GitHub's own action mints, only for the App, for this repository alone,
   * and never under `choose-only`. Its token is returned in front of the PAT,
   * and the PAT in front of the job token: the mint runs only where the
   * source is `app`, and the PAT is set wherever the source is `pat`, so the
   * order follows the choice. Under `choose-only` nothing is returned.
   */
  it("mints only for the App, for this repository, and returns what it chose", () => {
    const mint = actionStep("mint");

    expect(mint?.uses).toMatch(/^actions\/create-github-app-token@v\d+$/);
    expect(mint?.if).toBe("steps.choose.outputs.source == 'app' && inputs.choose-only != 'true'");
    expect(mint?.with).toEqual({
      "client-id": "${{ inputs.app-id }}",
      "private-key": "${{ inputs.private-key }}",
      owner: "${{ github.repository_owner }}",
      repositories: "${{ github.event.repository.name }}",
    });
    expect(action().outputs?.["token"]?.value).toBe(
      "${{ inputs.choose-only != 'true' && (steps.mint.outputs.token || inputs.agent-pat || inputs.github-token) || '' }}",
    );
    expect(action().outputs?.["source"]?.value).toBe("${{ steps.choose.outputs.source }}");
  });

  /**
   * A mint that fails fails the job, with a reason the failure comment can
   * read, and never falls back: an App set up and not used is worth stopping
   * on. An earlier reason, the agent's, is the one left.
   */
  it("says why a mint failed, keeping a reason already there", () => {
    const said = (action().runs?.steps ?? []).find((s) => (s.run ?? "").includes("failure_reason.txt"));

    expect(said?.if).toBe("failure() && steps.mint.outcome == 'failure'");
    expect(said?.run).toContain('[ -f "${RUNNER_TEMP}/failure_reason.txt" ] || printf');
    expect(said?.run).toContain("AGENT_APP_ID");
    expect(actionStep("mint")?.["continue-on-error"]).toBeUndefined();
  });
});

/**
 * **A status-check function is allowed only in an `if:`.** GitHub rejects
 * `success()`, `failure()`, `cancelled()` and `always()` anywhere else, in a
 * step's `env` or `with` or a job's `outputs`, and rejects the whole file with
 * it: every run of that workflow fails before any job starts. Nothing in this
 * suite parses an expression the way GitHub does, so a test that asserts the
 * text it was written with passes over a file GitHub will not load (#307).
 * Read over every workflow and composite action, at every key but `if`.
 */
describe("a status-check function appears only in an `if:`", () => {
  const STATUS_CALL = /\$\{\{[^}]*\b(?:success|failure|cancelled|always)\s*\(\s*\)[^}]*\}\}/;
  const actionFiles = fs
    .readdirSync(path.join(".github", "actions"))
    .map((d) => path.join(".github", "actions", d, "action.yml"))
    .filter((f) => fs.existsSync(f));

  const misplaced = (node: unknown, at: string): string[] => {
    if (typeof node === "string") return STATUS_CALL.test(node) ? [at] : [];
    if (Array.isArray(node)) return node.flatMap((n, i) => misplaced(n, `${at}[${i}]`));
    if (node !== null && typeof node === "object") {
      return Object.entries(node).flatMap(([k, v]) => (k === "if" ? [] : misplaced(v, `${at}.${k}`)));
    }
    return [];
  };

  it("reads at least one composite action", () => {
    expect(actionFiles).not.toHaveLength(0);
  });

  it.each([...workflowFiles, ...actionFiles])("%s", (file) => {
    expect(misplaced(parseFile(file), "")).toEqual([]);
  });

  it("would catch one in a step's env", () => {
    expect(misplaced({ steps: [{ if: "cancelled()", env: { X: "${{ cancelled() }}" } }] }, "")).toEqual([".steps[0].env.X"]);
  });
});

/**
 * **No checkout an agent runs in leaves a credential behind.** The agent runs
 * unsandboxed in the checkout, and `scrubGitHubTokens` empties only its
 * environment. A checkout that persisted its token — from checkout v6 in a
 * `$RUNNER_TEMP` file `.git/config` includes — handed the agent's own `git`,
 * and anything that could read the file, `AGENT_PAT`, which carries
 * Workflows: write.
 *
 * So every checkout in every runner workflow sets `persist-credentials: false`
 * and is handed no token of its own choosing, and every fetch and push in a job
 * that checks out carries its token on its own command, as a masked header
 * computed in the same step. A push takes the push token from its step's `env:`
 * and a fetch the job's read token, so no fetch holds the PAT, and neither
 * does the job's `env:` or the agent's step.
 *
 * Over every checkout rather than the code-writing ones, since the rule costs
 * nothing where nothing is pushed and the review job's token is worth keeping
 * from its agent too. The job list is pinned so a new checkout arrives here
 * with a decision, not past a filter that has gone empty.
 */
describe("no checkout an agent runs in leaves a credential behind", () => {
  /** The loop's token, which every workflow that pushes resolves (#319, #320). */
  const PUSH_TOKEN = "${{ steps.token.outputs.token }}";
  const isCheckout = (s: Step): boolean => (s.uses ?? "").startsWith("actions/checkout@");
  const NETWORK = /\bgit\s+(?:-c\s+"[^"]*"\s+)*(push|fetch|pull|ls-remote|clone)\b/;
  const HEADER = /\bgit -c "http\.extraHeader=AUTHORIZATION: basic \$\{([a-z_]+)\}" (push|fetch|ls-remote) /;

  const checkingOut = runnerWorkflows.flatMap((file) =>
    Object.entries(workflowOf(file).jobs)
      .filter(([, job]) => (job.steps ?? []).some(isCheckout))
      .map(([id, job]) => ({ file, id, job })),
  );
  const label = ({ file, id }: { file: string; id: string }): string => `${path.basename(file)} / ${id}`;
  /** Every line of a step's script that is not a shell comment. */
  const codeOf = (s: Step): string[] => (s.run ?? "").split("\n").filter((l) => !l.trimStart().startsWith("#"));

  it("is every job that checks something out", () => {
    expect(checkingOut.map(label).sort()).toEqual([
      "fix.yml / fix",
      "fix.yml / publish",
      "implement-prd.yml / catch_up",
      "implement-prd.yml / implement-prd",
      "implement-prd.yml / publish",
      "implement.yml / implement",
      "implement.yml / publish",
      "review.yml / red-check",
      "review.yml / review",
      "update-branch.yml / gate",
      "update-branch.yml / publish",
      "update-branch.yml / update-branch",
    ]);
  });

  it.each(checkingOut.map((j) => [label(j), j] as const))("%s: persists no credential and hands checkout no token", (_, { job }) => {
    const checkouts = (job.steps ?? []).filter(isCheckout);

    expect(checkouts).not.toHaveLength(0);
    for (const step of checkouts) {
      expect(step.with?.["persist-credentials"]).toBe(false);
      expect(step.with?.["token"]).toBeUndefined();
    }
  });

  it.each(checkingOut.map((j) => [label(j), j] as const))("%s: authenticates each fetch and push on its own command", (_, { file, job }) => {
    for (const step of job.steps ?? []) {
      const run = step.run ?? "";
      for (const line of codeOf(step).filter((l) => NETWORK.test(l))) {
        const [, auth, verb] = HEADER.exec(line) ?? [];
        expect(auth, `${step.name}: ${line.trim()}`).toBeDefined();

        // A push spends the push token from its own step's env; a fetch the
        // job's read token, which is never the PAT, from the job's env or,
        // where the job sets no token (fix's publish job, #468), its step's.
        const source = verb === "push" ? "PUSH_TOKEN" : "GH_TOKEN";
        expect(run).toContain(`${auth}=$(printf 'x-access-token:%s' "$${source}" | base64 | tr -d '\\n')`);
        expect(run).toContain(`echo "::add-mask::\${${auth}}"`);
        if (verb === "push") expect(step.env?.["PUSH_TOKEN"], step.name).toBe(PUSH_TOKEN);
        else expect(step.env?.["GH_TOKEN"] ?? job.env?.["GH_TOKEN"], step.name).toBe("${{ secrets.GITHUB_TOKEN }}");
      }
    }
  });

  /**
   * The PAT is never in the job's own `env:`, and above all not in the step
   * that runs the agent. That step's `NODE_AUTH_TOKEN` is the job token, for
   * the install, and the runner removes it before the agent starts
   * (`scrubGitHubTokens`). A step whose env names `PUSH_TOKEN` must push with
   * it.
   *
   * That is all this asserts. Since the split (#307, #308) no job that runs an
   * agent names the PAT at all, which *a split run keeps every write off the
   * agent's runner* asserts; the steps that hold it are in the publish jobs,
   * and in implement-prd's catch-up, whose `implement-prd:catch-up` pushes
   * before the agent's job starts, on a runner of its own (#500).
   */
  it.each(checkingOut.map((j) => [label(j), j] as const))("%s: keeps the PAT out of the job's env and the agent's step", (_, { job }) => {
    expect(JSON.stringify(job.env ?? {})).not.toContain("AGENT_PAT");
    for (const step of job.steps ?? []) {
      if (step.env?.["PUSH_TOKEN"] !== undefined) {
        expect(codeOf(step).some((l) => HEADER.exec(l)?.[2] === "push"), step.name).toBe(true);
      }
      if ((step.run ?? "").includes("agent-workflows ")) {
        expect(JSON.stringify(step.env ?? {}), step.name).not.toMatch(/AGENT_PAT|PUSH_TOKEN/);
      }
    }
  });

  /**
   * Moving the token changed how each push authenticates and nothing about what
   * it pushes: fix's and update-branch's
   * pushes keep the lease on the head the run started from, and the PRD
   * branch's stay plain (asserted with the chain, above). Fix's push to the
   * pull request is `fix:publish`'s since #468, a `pushRef` leased on
   * `HEAD_SHA`, and its rescue `fix:conclude`'s since #469, a `pushRef`
   * leased on the rescue as it reads it, which `tests/fix/` and the engine's
   * git tests hold: no push is left in its YAML. Update-branch's is
   * `update-branch:publish`'s since #484, a `pushRef` leased on `HEAD_SHA`,
   * which `tests/update-branch/publish.test.ts` holds. Implement's is
   * `implement:publish`'s since #492, a `pushRef` leased on the tip the gate
   * read, or on there being none, where it was a `--force`: a retry still
   * replaces what an earlier run left, and a push made during the run is
   * refused. `tests/implement/publish.test.ts` holds it.
   */
  it.each(["fix.yml", "update-branch.yml", "implement.yml"])("%s: pushes nothing from its YAML", (name) => {
    expect(stepsOf(path.join(WORKFLOW_DIR, name)).flatMap((s) => codeOf(s).filter((l) => HEADER.exec(l)?.[2] === "push"))).toEqual([]);
  });
});

/**
 * **No job that runs an agent names a secret that writes** (#307, #316). The
 * agent's job ran with `sudo` until *Drop sudo* (#891), when the agent could
 * read its runner's memory, which holds every secret the job names from its
 * first step, a step whose `if:` is false included; its user can still read
 * what its job's processes expose. So the only secrets such a job may name are the agent's own token
 * and the job token, whose reach its `permissions:` decide. Whatever else a run
 * needs to know about a secret, such as whether it is set, it learns from a
 * job no agent runs in.
 *
 * Every reusable workflow, and every job in it that runs a runner which starts
 * an agent, read off the runner's source: a new workflow is covered the
 * moment its job runs one.
 */
describe("no job that runs an agent names a secret that writes", () => {
  const AGENT_COMMANDS = Object.keys(RUNNERS).filter((c) =>
    fs.readFileSync(path.join(c, `${c}.ts`), "utf8").includes('from "@ai-hero/sandcastle"'),
  );
  const reusables = fs
    .readdirSync(WORKFLOW_DIR)
    .filter((f) => f.endsWith(".yml") && workflowOf(path.join(WORKFLOW_DIR, f)).on?.workflow_call !== undefined)
    .sort();
  const agentJobs = reusables.flatMap((f) => {
    const file = path.join(WORKFLOW_DIR, f);
    return Object.entries(workflowOf(file).jobs)
      .filter(([, job]) =>
        (job.steps ?? []).some((s) => AGENT_COMMANDS.some((c) => subcommandRun(s) === c)),
      )
      .map(([id, job]) => [`${f} ${id}`, job] as const);
  });

  it("finds the job of every runner that starts an agent", () => {
    expect(agentJobs.map(([label]) => label).sort()).toEqual(
      ["fix.yml fix", "implement-prd.yml implement-prd", "implement.yml implement", "review.yml review", "update-branch.yml update-branch"],
    );
  });

  /**
   * Every reference to the `secrets` context in an expression that is not one
   * of the two allowed names, read fail-closed: a name outside the list, an
   * index, and the whole context (`toJSON(secrets)`, which delivers every
   * secret at once) are all refused, rather than each spelling being looked
   * for. Case-blind, as GitHub's expressions are.
   */
  const forbidden = (job: unknown): string[] =>
    [...JSON.stringify(job).matchAll(/\$\{\{.*?\}\}/g)]
      .map((m) => m[0])
      .filter((e) => /(?<![\w.-])secrets(?![\w-])(?!\.(?:CLAUDE_CODE_OAUTH_TOKEN|GITHUB_TOKEN)(?![\w-]))/i.test(e));

  it.each([
    ["a name outside the list", "${{ secrets.AGENT_PAT }}"],
    ["a comparison against one", "${{ secrets.AGENT_PAT != '' }}"],
    ["the whole context", "${{ toJSON(secrets) }}"],
    ["an index", "${{ secrets['AGENT_PAT'] }}"],
    ["an index by an allowed name", "${{ secrets['GITHUB_TOKEN'] }}"],
    ["another case", "${{ SECRETS.agent_pat }}"],
    ["a name an allowed one prefixes", "${{ secrets.GITHUB_TOKEN_2 }}"],
    ["a second reference beside an allowed one", "${{ secrets.GITHUB_TOKEN || secrets.AGENT_PAT }}"],
  ])("refuses %s", (_, expression) => {
    expect(forbidden({ env: { X: expression } })).toEqual([expression]);
  });

  it.each([
    ["the agent's token", "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}"],
    ["the job token, in another case", "${{ Secrets.github_token }}"],
    ["a property merely named for it", "${{ needs.time-limit.outputs.secrets }}"],
  ])("allows %s", (_, expression) => {
    expect(forbidden({ env: { X: expression } })).toEqual([]);
  });

  it.each(agentJobs)("%s: names no secret but the agent's token and the job token", (_, job) => {
    expect(forbidden(job)).toEqual([]);
  });

  /**
   * Named outright, beside the rule above that already refuses them: the
   * App's two secrets, the PAT, and the resolver that would be handed them
   * (#320). Not even in a step that never runs.
   */
  it.each(agentJobs)("%s: names neither the App's secrets nor the PAT, nor resolves a token", (_, job) => {
    const expressions = [...JSON.stringify(job).matchAll(/\$\{\{.*?\}\}/g)].map((m) => m[0]);

    expect(expressions.filter((e) => /AGENT_PAT|AGENT_APP_ID|AGENT_APP_PRIVATE_KEY/i.test(e))).toEqual([]);
    expect(JSON.stringify(job)).not.toContain("/actions/loop-token@");
  });
});

describe("every agent run keeps its session transcript, redacted, for a few days", () => {
  /**
   * The runners that start an agent, read off their source rather than listed:
   * a sixth that calls sandcastle is in the set the moment it imports it. The
   * list below it is what the derivation must find, so an empty one cannot
   * pass by asserting over nothing.
   */
  const AGENT_COMMANDS = Object.keys(RUNNERS).filter((c) =>
    fs.readFileSync(path.join(c, `${c}.ts`), "utf8").includes('from "@ai-hero/sandcastle"'),
  );
  /** Each workflow's step that runs the agent. */
  const AGENT_STEPS: Readonly<Record<string, string>> = {
    fix: "Run fix agent",
    implement: "Run implementation agent",
    "implement-prd": "Run implementation agent",
    review: "Run review agent",
    "update-branch": "Resolve conflicts",
  };
  const REDACT = "Redact the session transcript";
  const UPLOAD = "Upload the session transcript";
  const fileOf = (command: string): string => path.join(WORKFLOW_DIR, `${command}.yml`);
  const stepNamed = (command: string, name: string): Step => {
    const step = stepsOf(fileOf(command)).find((s) => s.name === name);

    expect(step, `${command} has no \`${name}\` step`).toBeDefined();
    return step as Step;
  };

  it("covers every runner that starts an agent", () => {
    expect([...AGENT_COMMANDS].sort()).toEqual(Object.keys(AGENT_STEPS).sort());
  });

  it.each(Object.keys(AGENT_STEPS))("%s: declares the retention input, a few days by default", (command) => {
    const input = workflowOf(fileOf(command)).on?.workflow_call?.inputs?.["transcript-retention-days"];

    expect(input?.type).toBe("number");
    expect(input?.default).toBe(3);
    expect(input?.required).toBeUndefined();
    expect(input?.description).toMatch(/0 turns the upload off/);
  });

  it.each(Object.keys(AGENT_STEPS))("%s: redacts the transcript right after the agent, however it ended", (command) => {
    const names = stepsOf(fileOf(command)).map((s) => s.name);
    const redact = stepNamed(command, REDACT);

    expect(names.indexOf(REDACT)).toBe(names.indexOf(AGENT_STEPS[command]) + 1);
    expect(redact.id).toBe("transcript");
    expect(redact.if).toBe("always() && inputs.transcript-retention-days > 0");
    // The record never fails the run it records.
    expect(redact["continue-on-error"]).toBe(true);
    // Every secret the job holds, so the step can take each one out, and not
    // the PAT, which no agent's job holds (#307, #316): naming it here to
    // redact it would deliver it to the job that must not have it.
    expect(redact.env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
      GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
    });
    expect(JSON.stringify(redact)).not.toContain("AGENT_PAT");
    // Found under the home directory, never under a path the checkout decides.
    expect(redact.run ?? "").toContain('".claude" / "projects"');
    expect(redact.run ?? "").not.toMatch(/GITHUB_WORKSPACE|\/home\/runner/);
    // One step, word for word, in every workflow that runs an agent.
    expect(redact.run).toBe(stepNamed("implement", REDACT).run);
  });

  it.each(Object.keys(AGENT_STEPS))("%s: uploads only what the redaction wrote, kept as long as the input says", (command) => {
    const names = stepsOf(fileOf(command)).map((s) => s.name);
    const upload = stepNamed(command, UPLOAD);

    expect(names.indexOf(UPLOAD)).toBe(names.indexOf(REDACT) + 1);
    // `always()`, so a failed, cancelled or timed-out run uploads too; and only
    // after a redaction that finished, so a half-written copy is never sent.
    expect(upload.if).toBe("always() && steps.transcript.outcome == 'success'");
    expect(upload["continue-on-error"]).toBe(true);
    expect(upload.uses).toBe("actions/upload-artifact@v7");
    expect(upload.with).toEqual({
      name: "agent-transcript",
      path: "${{ runner.temp }}/agent-transcript",
      "if-no-files-found": "ignore",
      "retention-days": "${{ inputs.transcript-retention-days }}",
      overwrite: true,
    });
  });

  /**
   * What the agent spent (#637), in the job's summary, from the line the
   * runner wrote into `usage.json`, or that it is unavailable. After the
   * transcript, however the run ended, never failing it, and with no token.
   */
  it.each(Object.keys(AGENT_STEPS))("%s: puts the agent's usage in the job's summary, however it ended", (command) => {
    const names = stepsOf(fileOf(command)).map((s) => s.name);
    const summarise = stepNamed(command, "Summarise the agent's usage");

    expect(RUNNERS[command as Runner].outputs).toContain("usage.json");
    expect(names.indexOf("Summarise the agent's usage")).toBe(names.indexOf(UPLOAD) + 1);
    expect(summarise.if).toBe("always()");
    expect(summarise["continue-on-error"]).toBe(true);
    expect(summarise.env).toEqual({ GH_TOKEN: "", USAGE: "${{ runner.temp }}/usage.json" });
    expect(stepNamed(command, AGENT_STEPS[command] ?? "").env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}");
    expect(summarise.run ?? "").toContain('jq -er .summary "$USAGE"');
    expect(summarise.run ?? "").toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(summarise.run ?? "").toContain("Agent usage unavailable");
    // One step, word for word, in every workflow that runs an agent.
    expect(summarise.run).toBe(stepNamed("implement", "Summarise the agent's usage").run);
  });

  it("starts no upload where no agent runs", () => {
    const follow = workflowOf(FOLLOW_UPS);

    expect(follow.on?.workflow_call?.inputs?.["transcript-retention-days"]).toBeUndefined();
    expect(stepsOf(FOLLOW_UPS).map((s) => s.name)).not.toContain(UPLOAD);
  });

  it("says in the adoption doc what is kept, who can read it and how to turn it off", () => {
    const doc = fs.readFileSync(path.join("docs", "ADOPTING.md"), "utf8");

    expect(doc).toContain("`agent-transcript`");
    expect(doc).toContain("transcript-retention-days: 0");
    expect(doc).toMatch(/\[REDACTED\]/);
    expect(doc).toMatch(/public repository/);
  });
});

/**
 * Rescue and resume (#303). A fix, implement-prd or implement (#270) run that
 * stops before it finishes keeps the commits it made on a side branch with a
 * fixed name, the failure comment names it, and the next run of the label
 * resumes from it. Every workflow's rescue is a command now, `fix:conclude`
 * (#469), `implement-prd:conclude` (#505) and `implement:conclude` (#270),
 * whose tests hold when each runs, its lease and that it writes nothing else.
 * What is asserted here is what the YAML owns: one rescue ref named in the
 * job that resumes and the job that rescues, the hand-over, and what each
 * command is handed.
 */
describe("rescue and resume for fix, implement-prd and implement", () => {
  const CASES = [
    {
      file: path.join(WORKFLOW_DIR, "fix.yml"),
      agent: "fix",
      rescue: "refs/agent-rescue/fix-${{ github.event.pull_request.number }}",
      // `fix:prepare` (#471): `tests/fix/prepare.test.ts` holds the fetch.
      prepare: "Fetch the rescue ref",
      fetchedBy: "fix:prepare",
      // `fix:bundle` (#472).
      bundle: "Bundle the agent's commits",
      // `fix:conclude`'s (#469): `tests/fix/conclude.test.ts` holds when.
      condition: "",
      // As data, for `fix:publish` to say (#468).
      ignored: "rescue_ignored.json",
      // `fix:publish` deletes the rescue and says it was set aside (#468):
      // `tests/fix/publish.test.ts` holds both.
      deleteIf: "",
      label: "agent:fix",
    },
    {
      file: PRD,
      agent: "implement-prd",
      rescue: "refs/agent-rescue/prd-${{ github.event.issue.number }}",
      // `implement-prd:prepare` (#501): `tests/implement-prd/prepare.test.ts` holds the fetch.
      prepare: "Prepare the PRD branch",
      fetchedBy: "implement-prd:prepare",
      bundle: "Bundle the branch",
      // `implement-prd:conclude`'s (#505): `tests/implement-prd/conclude.test.ts` holds when.
      condition: "",
      // As data, for `implement-prd:conclude` to say (#505).
      ignored: "rescue_ignored.json",
      // `implement-prd:publish` deletes the rescue (#502):
      // `tests/implement-prd/publish.test.ts` holds it.
      deleteIf: "",
      label: "agent:implement",
    },
    {
      file: IMPLEMENT,
      agent: "implement",
      rescue: "refs/agent-rescue/issue-${{ github.event.issue.number }}",
      // `implement:prepare` (#270): `tests/implement/prepare.test.ts` holds the fetch.
      prepare: "Create branch",
      fetchedBy: "implement:prepare",
      bundle: "Bundle the branch",
      // `implement:conclude`'s (#270): `tests/implement/conclude.test.ts` holds when.
      condition: "",
      // As data, for `implement:conclude` to say (#270).
      ignored: "rescue_ignored.json",
      // `implement:publish` deletes the rescue (#270):
      // `tests/implement/publish.test.ts` holds it.
      deleteIf: "",
      label: "agent:implement",
    },
  ] as const;
  const named = (steps: readonly Step[], name: string): number => {
    const at = steps.findIndex((s) => s.name === name);
    expect(at, name).toBeGreaterThan(-1);
    return at;
  };
  /** Every line of a step's script that is not a shell comment. */
  const code = (step: Step | undefined): string =>
    (step?.run ?? "").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");

  it.each(CASES)("$agent: names one rescue ref in the job that resumes and the job that rescues", (c) => {
    expect(jobNamed(c.file, c.agent).env?.["RESCUE_REF"]).toBe(c.rescue);
    expect(jobNamed(c.file, "publish").env?.["RESCUE_REF"]).toBe(c.rescue);
  });

  /**
   * #924: a rescue is a ref outside `refs/heads/` and `refs/tags/`, so saving
   * one fires no workflow, where a branch push would run the rescued commits'
   * workflow files in any repository with an unfiltered `on: push`.
   */
  it.each(CASES)("$agent: names a rescue under refs/agent-rescue/, never a branch", (c) => {
    expect(c.rescue.startsWith(RESCUE_REF_PREFIX)).toBe(true);
    expect(c.rescue).not.toMatch(/^refs\/(heads|tags)\//);
  });

  it.each(CASES)("$agent: hands a stopped run's commits over, and fetches the rescue where the runner looks", (c) => {
    const steps = jobNamed(c.file, c.agent).steps ?? [];
    const upload = steps.find((s) => s.name === "Hand the branch to the publish job");

    expect(steps.find((s) => s.name === c.bundle)?.if).toBe("always()");
    expect(upload?.with?.["path"]).toContain(`\${{ runner.temp }}/${c.ignored}`);
    const prepare = steps[named(steps, c.prepare)];
    expect(subcommandRun(prepare ?? {}), c.prepare).toBe(c.fetchedBy);
  });

  /**
   * Implement-prd's deletion is `implement-prd:publish`'s (#502), after its
   * push and only where it pushed, told the rescue ref by the job.
   */
  it("implement-prd: hands implement-prd:publish the rescue ref, where the agent's job succeeded", () => {
    const steps = jobNamed(PRD, "publish").steps ?? [];
    const publish = steps.find((s) => s.id === "publish");

    expect(COMMANDS["implement-prd:publish"].inputs).toHaveProperty("RESCUE_REF");
    expect(jobNamed(PRD, "publish").env?.["RESCUE_REF"]).toBe("refs/agent-rescue/prd-${{ github.event.issue.number }}");
    expect(publish?.if).toContain("(needs.gate.outputs.finishing == 'true' || needs.gate.outputs.build == 'false' || needs.implement-prd.result == 'success' || (needs.implement-prd.result == 'skipped' && needs.gate.outputs.approved != '')) && success()");
    expect(steps.find((s) => s.name === "Delete the rescue ref")).toBeUndefined();
  });

  /**
   * Implement's deletion is `implement:publish`'s (#270), after its push,
   * told the rescue ref by the job, and only where the agent's job
   * succeeded: a stopped run's commits are rescued, never pushed.
   */
  it("implement: hands implement:publish the rescue ref, where the agent's job succeeded", () => {
    const publish = (jobNamed(IMPLEMENT, "publish").steps ?? []).find((s) => s.id === "publish");

    expect(COMMANDS["implement:publish"].inputs).toHaveProperty("RESCUE_REF");
    expect(publish?.if).toBe("(needs.implement.result == 'success' || (needs.implement.result == 'skipped' && needs.gate.outputs.approved != '')) && success()");
  });

  /**
   * And the rescue and its set-aside note are `implement:conclude`'s (#270),
   * run `always()`, told the rescue ref, handed the bundle and the
   * runner's note through their directories and the loop's token to push
   * with, and checking the bundle in the one checkout, which runs wherever
   * the gate claimed the run. No step of the job opens a pull request or
   * asks for a review but publish's, and conclude adds no label but
   * `agent:blocked`, which `tests/implement/conclude.test.ts` holds.
   */
  it("implement: hands implement:conclude the rescue ref, the bundle, the note and the loop's token, however the run ended", () => {
    const steps = jobNamed(IMPLEMENT, "publish").steps ?? [];
    const conclude = steps.find((s) => (s.run ?? "").trim().endsWith(" agent-workflows implement:conclude"));
    const at = steps.indexOf(conclude ?? {});

    expect(conclude?.if).toBe("always()");
    expect(at).toBe(steps.findIndex((s) => s.id === "publish") + 1);
    expect(COMMANDS["implement:conclude"].inputs).toHaveProperty("RESCUE_REF");
    expect(COMMANDS["implement:conclude"].inputs.BUNDLE_DIR.files).toHaveProperty("branch.bundle");
    expect(COMMANDS["implement:conclude"].inputs.IMPLEMENT_DIR.files).toHaveProperty("rescue_ignored.json");
    expect(conclude?.env).toMatchObject({
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      BUNDLE_DIR: "${{ runner.temp }}/agent-implement/bundle",
      IMPLEMENT_DIR: "${{ runner.temp }}/agent-implement",
      CHECKOUT: "${{ github.workspace }}",
    });
    const checkout = steps.find((s) => (s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout?.if).toBe("always() && needs.gate.outputs.refused == 'false'");
    const shell = steps.map((s) => s.run ?? "").join("\n");
    expect(shell).not.toMatch(/gh pr create|agent:review|--add-label/);
  });

  /**
   * Fix's two are `fix:publish`'s (#468): it is told the rescue ref and
   * reads the runner's note as data, and it runs on every ending of the
   * agent's job, so the note is said however the run ends.
   */
  it("fix: hands fix:publish the rescue ref and the note, however the agent's job ended", () => {
    const publish = (jobNamed(path.join(WORKFLOW_DIR, "fix.yml"), "publish").steps ?? []).find((s) => s.id === "publish");

    expect(COMMANDS["fix:publish"].inputs).toHaveProperty("RESCUE_REF");
    expect(COMMANDS["fix:publish"].inputs.FIX_DIR.files).toHaveProperty("rescue_ignored.json");
    expect(publish?.env?.["AGENT_RESULT"]).toBe("${{ needs.fix.result }}");
    expect(publish?.if ?? "").toMatch(/^always\(\) /);
    expect(publish?.if ?? "").not.toContain("needs.fix.result == 'success'");
  });

  /**
   * And the rescue is `fix:conclude`'s (#469), run `always()`, told the
   * rescue ref, handed the bundle through its directory and the loop's
   * token to push it with, and checking it in the one checkout.
   */
  it("fix: hands fix:conclude the rescue ref, the bundle and the loop's token, however the run ended", () => {
    const steps = jobNamed(path.join(WORKFLOW_DIR, "fix.yml"), "publish").steps ?? [];
    const conclude = steps.find((s) => (s.run ?? "").trim().endsWith(" agent-workflows fix:conclude"));

    expect(conclude?.if).toBe("always()");
    expect(COMMANDS["fix:conclude"].inputs).toHaveProperty("RESCUE_REF");
    expect(COMMANDS["fix:conclude"].inputs.BUNDLE_DIR.files).toHaveProperty("branch.bundle");
    expect(conclude?.env).toMatchObject({
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      BUNDLE_DIR: "${{ runner.temp }}/agent-fix/bundle",
      CHECKOUT: "${{ github.workspace }}",
    });
    expect(steps.find((s) => s.name === "Rescue the agent's commits")).toBeUndefined();
  });

  /**
   * Implement-prd's rescue and its set-aside note are
   * `implement-prd:conclude`'s (#505), run `always()`, told the rescue
   * branch, handed the bundle and the runner's note through their
   * directories and the loop's token to push with, and checking the bundle
   * in the one checkout, which runs wherever the gate claimed the run.
   */
  it("implement-prd: hands implement-prd:conclude the rescue ref, the bundle, the note and the loop's token, however the run ended", () => {
    const steps = jobNamed(PRD, "publish").steps ?? [];
    const conclude = steps.find((s) => (s.run ?? "").trim().endsWith(" agent-workflows implement-prd:conclude"));

    expect(conclude?.if).toBe("always()");
    expect(COMMANDS["implement-prd:conclude"].inputs).toHaveProperty("RESCUE_REF");
    expect(COMMANDS["implement-prd:conclude"].inputs.BUNDLE_DIR.files).toHaveProperty("branch.bundle");
    expect(COMMANDS["implement-prd:conclude"].inputs.IMPLEMENT_PRD_DIR.files).toHaveProperty("rescue_ignored.json");
    expect(conclude?.env).toMatchObject({
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      BUNDLE_DIR: "${{ runner.temp }}/agent-implement-prd/bundle",
      IMPLEMENT_PRD_DIR: "${{ runner.temp }}/agent-implement-prd",
      CHECKOUT: "${{ github.workspace }}",
    });
    for (const gone of ["Rescue the agent's commits", "Say the rescue was set aside"]) {
      expect(steps.map((s) => s.name)).not.toContain(gone);
    }
  });
});

/**
 * **Every status, check and run read is made with a token that holds the
 * scope** (#345, and #199 before it). A scope a step needs and its token lacks
 * is refused at run time as `Resource not accessible by integration`, and
 * nothing before that sees it: the App's permissions are registered by `init`,
 * and `GITHUB_TOKEN`'s are the job's `permissions:` block, so neither is read
 * by the step that spends them.
 *
 * So each line naming one of these endpoints is matched against the token that
 * line actually runs under: a `GH_TOKEN="$VAR"` prefix, else the step's
 * `GH_TOKEN`, else the job's. `GITHUB_TOKEN` holds the job's `permissions:`;
 * the loop's token holds at most `APP_PERMISSIONS`, which is what the App was
 * registered with. A token this table does not know fails, rather than
 * passing a call nothing checked.
 */
describe("each status read and write is made with a token holding its scope", () => {
  const ENDPOINTS: readonly (readonly [RegExp, string])[] = [
    [/repos\/\S+\/commits\/\S+\/statuses\b/, "statuses"],
    [/repos\/\S+\/commits\/\S+\/status\b/, "statuses"],
    [/repos\/\S+\/statuses\//, "statuses"],
    [/repos\/\S+\/commits\/\S+\/check-runs\b/, "checks"],
    [/repos\/\S+\/actions\/runs\b/, "actions"],
  ];
  const LEVEL = ["none", "read", "write"];
  const WORKFLOW_TOKENS = ["${{ secrets.GITHUB_TOKEN }}", "${{ github.token }}"];
  const LOOP_TOKEN = "${{ steps.token.outputs.token }}";
  const appScopes: Record<string, string> = Object.fromEntries(
    Object.entries(APP_PERMISSIONS).map(([scope, level]) => [scope.replace(/_/g, "-"), level]),
  );

  interface Call {
    readonly where: string;
    readonly line: string;
    readonly token: string;
    readonly scope: string;
    readonly level: string;
    readonly held: Record<string, string>;
  }

  const calls: Call[] = workflowFiles.flatMap((file) =>
    Object.entries(workflowOf(file).jobs).flatMap(([id, job]) =>
      (job.steps ?? []).flatMap((step) =>
        (step.run ?? "").split("\n").flatMap((line): Call[] => {
          if (line.trim().startsWith("#")) return [];
          const hit = ENDPOINTS.find(([pattern]) => pattern.test(line));
          if (hit === undefined) return [];
          const prefix = /GH_TOKEN="\$([A-Z_]+)"/.exec(line)?.[1];
          const token = (prefix === undefined ? undefined : step.env?.[prefix]) ?? step.env?.["GH_TOKEN"] ?? job.env?.["GH_TOKEN"] ?? "";
          const held = WORKFLOW_TOKENS.includes(token) ? (job.permissions ?? {}) : token === LOOP_TOKEN ? appScopes : {};
          return [
            {
              where: `${path.basename(file)} ${id} / ${step.name ?? step.id ?? "?"}`,
              line: line.trim(),
              token,
              scope: hit[1],
              level: /--method (POST|PATCH|PUT|DELETE)/.test(line) ? "write" : "read",
              held,
            },
          ];
        }),
      ),
    ),
  );

  it("finds the calls it rules on", () => {
    // No shell step reads or writes a status any more: the last, the PRD
    // gate's verdict read, is `implement-prd:gate`'s (#498), made by the
    // engine's reader with the job's `GH_TOKEN`, which its `statuses: read`
    // covers.
    expect(calls.filter((c) => c.scope === "statuses")).toEqual([]);
    expect(jobNamed(PRD, "gate").permissions?.["statuses"]).toBe("read");
    expect((jobNamed(PRD, "gate").steps ?? []).find((s) => s.id === "gate")?.env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    // The verdict update-branch carries over is `update-branch:publish`'s now
    // (#484): read by the engine's reader and written by the workflow writer,
    // both with the job's `GH_TOKEN`, which its `statuses: write` covers.
    const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
    expect(jobNamed(UPDATE, "publish").permissions?.["statuses"]).toBe("write");
    expect((jobNamed(UPDATE, "publish").steps ?? []).find((s) => s.id === "publish")?.env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    // The CI wait's reads of check runs, statuses and workflow runs are
    // `review:collect-checks`'s now (#421), made by the engine's reader with
    // the job's `GH_TOKEN`, which its read scopes cover.
    for (const scope of ["checks", "statuses", "actions"]) {
      expect(jobNamed(REVIEW, "review").permissions?.[scope], scope).toBe("read");
    }
    expect(waitStep().env ?? {}).not.toHaveProperty("GH_TOKEN");
    // The review job's count of the rounds spent is `review:gate`'s now
    // (#420), made by the engine's reader with the job's `GH_TOKEN`, which
    // its `statuses: read` covers.
    expect(jobNamed(REVIEW, "review").permissions?.["statuses"]).toBe("read");
    expect(jobNamed(REVIEW, "review").env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(stepsOf(REVIEW).find((s) => s.id === "gate")?.env ?? {}).not.toHaveProperty("GH_TOKEN");
    // The posting job's reads are `review:conclude`'s now (#419), made by the
    // engine's reader with `GH_TOKEN`, the workflow's, which this job's
    // `statuses: write` covers. The App holds `statuses: write` since #588,
    // for the merge arm alone: an App made before it does not, so no read
    // or write but the arm leans on it.
    expect(APP_PERMISSIONS["statuses"]).toBe("write");
    // The merge arm (#588) is the one status the loop token posts, from
    // `merge:gate`, whose job reads the rest, the verdict included, with its
    // `GH_TOKEN` under `statuses: read`.
    expect(jobOf(MERGE).permissions?.["statuses"]).toBe("read");
    expect(jobOf(MERGE).env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(jobNamed(REVIEW, "post-review").permissions?.["statuses"]).toBe("write");
    expect((jobNamed(REVIEW, "post-review").steps ?? []).find((s) => s.name === "Conclude the run")?.env?.["GH_TOKEN"]).toBe(
      "${{ secrets.GITHUB_TOKEN }}",
    );
  });

  it("knows every token such a call is made with", () => {
    expect(
      calls.filter((c) => !WORKFLOW_TOKENS.includes(c.token) && c.token !== LOOP_TOKEN).map((c) => `${c.where}: ${c.line}`),
    ).toEqual([]);
  });

  it("makes every such call with a token holding the scope it needs", () => {
    const short = calls.filter((c) => LEVEL.indexOf(c.held[c.scope] ?? "none") < LEVEL.indexOf(c.level));

    expect(short.map((c) => `${c.where} needs ${c.scope}: ${c.level} for ${c.line}`)).toEqual([]);
  });
});

describe("an artifact step hands over exactly the files a command declares", () => {
  const upload = (name: string): Step | undefined => stepsOf(REVIEW).find((s) => s.name === name);

  /**
   * `review:publish`'s declared files (#417, #418), and no others: every file
   * the posting job reads from the review is publish's to read, so a file
   * handed over for no reader, or one publish wants and nothing hands over,
   * fails by name either way.
   */
  it("holds the review job's hand-over to the files review:publish declares", () => {
    const declared = COMMANDS["review:publish"].inputs.REVIEW_DIR;

    expect(declared.producer).toBe("review");
    expect(Object.keys(declared.files).sort()).toEqual([
      "findings.json",
      "pr_summary.json",
      "review_body.json",
      "thread_resolutions.json",
      "verdict.json",
    ]);
    expectHandsOver(upload("Hand the review to the posting job"), declared);
  });

  it("names a file declared and not handed over, and one handed over and not declared", () => {
    const step = upload("Hand the review to the posting job");
    const files = artifactFiles(step);

    expect(files).toContain("findings.json");
    expect(() => expectHandsOver(step, readsFrom("review", { "findings.json": "always", "park.json": "always" }))).toThrow(
      /park\.json/,
    );
    expect(() => expectHandsOver(step, readsFrom("review", { "findings.json": "always" }))).toThrow(/review_body\.json/);
  });

  it("reads a path that is not one file in runner.temp whole", () => {
    expect(artifactFiles({ with: { path: "${{ runner.temp }}/a.json\n${{ runner.temp }}/sub/b.json\nc.json\n" } })).toEqual([
      "a.json",
      "${{ runner.temp }}/sub/b.json",
      "c.json",
    ]);
  });
});

/**
 * `fix:bundle` (#472): the agent's commits, bundled by a command in the
 * agent's job however the agent ended, from the package installed early in
 * that job, with no token, into a directory of its own the job's upload
 * carries beside the runner's files.
 */
describe("fix's agent job bundles its commits with fix:bundle", () => {
  const FIX = path.join(WORKFLOW_DIR, "fix.yml");
  const steps = (): readonly Step[] => jobNamed(FIX, "fix").steps ?? [];
  const index = (name: string): number => {
    const at = steps().findIndex((s) => s.name === name);
    expect(at, `fix's agent job has no \`${name}\` step`).toBeGreaterThan(-1);
    return at;
  };
  const BUNDLE = "Bundle the agent's commits";
  /** The npm spec's version: `PIN` without its `v`. */
  const VERSION = PIN.slice(1);
  const bundle = (): Step | undefined => steps()[index(BUNDLE)];
  const runsPackage = (s: Step): boolean => /^npm (exec|install) .*@jeffwlawson\/agent-workflows@/.test((s.run ?? "").trim());

  it("runs fix:bundle in place of the shell step", () => {
    expect(bundle()?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows fix:bundle`,
    );
    expect(COMMANDS["fix:bundle"].outputs).toContain("branch.bundle");
    expect(steps().some((s) => (s.run ?? "").includes("git bundle"))).toBe(false);
  });

  it("runs always(), after the runner and the transcript, and before the hand-over", () => {
    const runner = steps().findIndex((s) => subcommandRun(s) === "fix");

    expect(bundle()?.if).toBe("always()");
    expect(runner).toBeGreaterThan(-1);
    expect(index(BUNDLE)).toBeGreaterThan(runner);
    expect(index(BUNDLE)).toBeGreaterThan(index("Redact the session transcript"));
    expect(index(BUNDLE)).toBeGreaterThan(index("Upload the session transcript"));
    expect(index(BUNDLE)).toBe(index("Hand the branch to the publish job") - 1);
  });

  /**
   * Its inputs, each set by the step, the start head from the label's event
   * and never from a file the agent's job wrote (ADR 0006), and nothing else
   * but the registry's `.npmrc` and the empty token.
   */
  it("sets exactly its declared inputs, the start head from the event", () => {
    const env = bundle()?.env ?? {};

    expect(env).toMatchObject({
      OUTPUT_DIR: "${{ runner.temp }}/bundle",
      CHECKOUT: "${{ github.workspace }}",
      BRANCH: "${{ github.event.pull_request.head.ref }}",
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
    });
    const set = Object.keys(env).filter((name) => name !== "NPM_CONFIG_USERCONFIG" && name !== "GH_TOKEN");
    expect(set.sort()).toEqual(Object.keys(COMMANDS["fix:bundle"].inputs).sort());
    expect(bundle()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(env["NPM_CONFIG_USERCONFIG"]).toBe("${{ steps.npmrc.outputs.userconfig }}");
  });

  it("is handed no token and no writer", () => {
    const step = bundle();
    const text = JSON.stringify(step);

    expect(step?.env?.["GH_TOKEN"]).toBe("");
    for (const name of ["LOOP_TOKEN", "NODE_AUTH_TOKEN", "AGENT_PAT", "secrets.", "steps.token"]) {
      expect(text, name).not.toContain(name);
    }
    expect(COMMANDS["fix:bundle"].inputs).not.toHaveProperty("GH_TOKEN");
    expect(COMMANDS["fix:bundle"].inputs).not.toHaveProperty("GH_REPO");
  });

  /**
   * **The install, once and early** (#422's shape): after the checkout and
   * before the adopter's *Install dependencies*, the one step of the job
   * handed the registry token, so nothing after the agent and the PR's own
   * code asks the registry with one, the runner included: it runs that
   * install's binary by its path.
   */
  it("installs the package early, and hands no other step the registry token", () => {
    const all = steps();
    const install = index("Install the package");
    const runner = all.findIndex((s) => subcommandRun(s) === "fix");

    expect(all[install]?.run).toBe(`npm install --prefix "$RUNNER_TEMP" --no-save @jeffwlawson/agent-workflows@${VERSION}`);
    expect(all[install]?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(all[install]?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(all[install]?.env?.["NPM_CONFIG_USERCONFIG"]).toBe("${{ steps.npmrc.outputs.userconfig }}");
    expect(index("Keep the package's registry to the package's steps")).toBe(install - 1);
    expect(index("Set up Node for the package")).toBe(install - 2);
    expect(all[install - 2]?.with).toMatchObject({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(install).toBeGreaterThan(all.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@")));
    expect(install).toBeLessThan(index("Install dependencies"));
    expect(all[runner]?.run).toBe(`"$RUNNER_TEMP/node_modules/.bin/agent-workflows" fix`);
    expect(install).toBeLessThan(runner);
    for (const step of all.filter((_, i) => i !== install)) expect(step.env ?? {}, step.name).not.toHaveProperty("NODE_AUTH_TOKEN");
    for (const step of all.slice(runner + 1).filter(runsPackage)) expect((step.run ?? "").startsWith("npm exec"), step.name).toBe(true);
  });

  /**
   * Exactly the files `fix:publish` and `fix:conclude` declare they read
   * (#468, #469), from each of the three directories the artifact carries:
   * the runner's at `runner.temp`, `fix:prepare`'s under `prepare/` (#471)
   * and `fix:bundle`'s under `bundle/`.
   */
  it("hands over exactly the files fix:publish and fix:conclude declare, from every directory", () => {
    const publish = COMMANDS["fix:publish"].inputs;
    const conclude = COMMANDS["fix:conclude"].inputs;
    const both = (a: DirectoryInput, b: DirectoryInput): DirectoryInput => {
      expect(a.producer).toBe(b.producer);
      return { ...a, files: { ...a.files, ...b.files } };
    };

    expect(publish.FIX_DIR.producer).toBe("fix");
    expect(publish.BUNDLE_DIR.producer).toBe("fix:bundle");
    expect(conclude.PREPARE_DIR.producer).toBe("fix:prepare");
    expectHandsOver(steps()[index("Hand the branch to the publish job")], both(publish.FIX_DIR, conclude.FIX_DIR), {
      prepare: conclude.PREPARE_DIR,
      bundle: both(publish.BUNDLE_DIR, conclude.BUNDLE_DIR),
    });
  });

  /**
   * The download puts the artifact in a directory of its own, so both
   * commands read the runner's files there and the bundle where `fix:bundle`
   * wrote it, under `bundle/`, and nothing another step writes at
   * `runner.temp`, such as the mint's reason, reads as the runner's.
   */
  it("has fix:publish and fix:conclude read the hand-over where the download puts it", () => {
    const publish = jobNamed(FIX, "publish").steps ?? [];
    const download = publish.find((s) => s.name === "Fetch what the agent handed over");
    const commands = publish.filter((s) => /agent-workflows fix:(publish|conclude)$/.test((s.run ?? "").trim()));

    expect(download?.with?.["path"]).toBe("${{ runner.temp }}/agent-fix");
    expect(commands).toHaveLength(2);
    for (const command of commands) {
      expect(command.env?.["FIX_DIR"], command.name).toBe("${{ runner.temp }}/agent-fix");
      expect(command.env?.["BUNDLE_DIR"], command.name).toBe("${{ runner.temp }}/agent-fix/bundle");
    }
    expect(publish.find((s) => s.name === "Conclude the run")?.env?.["PREPARE_DIR"]).toBe("${{ runner.temp }}/agent-fix/prepare");
  });
});

/**
 * `fix:prepare` (#471): the rescue lookup, the last shell in the agent's job
 * that decided. What it fetches and when it stops is held in
 * `tests/fix/prepare.test.ts`; what is held here is what the YAML owns: where
 * it runs, what it runs from, and what it is handed.
 */
describe("fix's agent job fetches the rescue ref with fix:prepare", () => {
  const FIX = path.join(WORKFLOW_DIR, "fix.yml");
  const job = (): Job => jobNamed(FIX, "fix");
  const steps = (): readonly Step[] => job().steps ?? [];
  const index = (name: string): number => {
    const at = steps().findIndex((s) => s.name === name);
    expect(at, `fix's agent job has no \`${name}\` step`).toBeGreaterThan(-1);
    return at;
  };
  const PREPARE = "Fetch the rescue ref";
  const VERSION = PIN.slice(1);
  const prepare = (): Step | undefined => steps()[index(PREPARE)];

  it("runs fix:prepare in place of the shell lookup, and the base fetch stays checkout plumbing", () => {
    expect(prepare()?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows fix:prepare`,
    );
    const shell = steps().map((s) => s.run ?? "").join("\n");
    expect(shell).not.toContain("ls-remote");
    expect(shell).not.toContain("refs/rescue/");
    expect(shell).not.toContain("failure_reason.txt");
    const plumbing = steps()[index("Prepare branch and make the PR base available for diffing")]?.run ?? "";
    expect(plumbing).toContain('fetch origin "+refs/heads/${BASE_REF}:refs/heads/${BASE_REF}"');
    expect(plumbing).toContain('git checkout -B "$BRANCH"');
  });

  /**
   * After the checkout and the base fetch, from the early install, and before
   * anything of the PR's runs: the adopter's toolchain and *Install
   * dependencies* can leave a git config entry or a hook behind for a later
   * step, and this one holds the token.
   */
  it("runs after the checkout and the base fetch, from the early install, before Install dependencies", () => {
    const all = steps();
    const at = index(PREPARE);

    expect(at).toBeGreaterThan(all.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@")));
    expect(at).toBeGreaterThan(index("Prepare branch and make the PR base available for diffing"));
    expect(at).toBe(index("Install the package") + 1);
    expect(at).toBeLessThan(index("Setup Node.js"));
    expect(at).toBeLessThan(index("Install dependencies"));
    expect(prepare()?.if).toBeUndefined();
    expect(prepare()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(prepare()?.env?.["NPM_CONFIG_USERCONFIG"]).toBe("${{ steps.npmrc.outputs.userconfig }}");
  });

  /** Its inputs, each set by the step or its job, and its reason file in a directory of its own. */
  it("sets exactly its declared inputs, its output in a directory of its own", () => {
    const env = { ...job().env, ...prepare()?.env };

    expect(prepare()?.env).toMatchObject({ OUTPUT_DIR: "${{ runner.temp }}/prepare", CHECKOUT: "${{ github.workspace }}" });
    expect(env["RESCUE_REF"]).toBe("refs/agent-rescue/fix-${{ github.event.pull_request.number }}");
    expect(env["GH_REPO"]).toBe("${{ github.repository }}");
    for (const name of Object.keys(COMMANDS["fix:prepare"].inputs)) expect(env, name).toHaveProperty(name);
    const set = Object.keys(prepare()?.env ?? {}).filter((name) => name !== "NPM_CONFIG_USERCONFIG");
    for (const name of set) expect(COMMANDS["fix:prepare"].inputs, name).toHaveProperty(name);
  });

  /**
   * The workflow token alone, read-only in this job, and no writer: it
   * declares no loop token and keeps no write log, so the CLI can hand it
   * none. And the job still names no PAT and no App (#307).
   */
  it("is handed the workflow token alone and no writer, in a job that names no PAT", () => {
    const step = prepare();
    const text = JSON.stringify(step);

    expect(step?.env?.["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    for (const name of ["LOOP_TOKEN", "NODE_AUTH_TOKEN", "AGENT_PAT", "AGENT_APP", "steps.token"]) expect(text, name).not.toContain(name);
    expect(COMMANDS["fix:prepare"].inputs).not.toHaveProperty("LOOP_TOKEN");
    expect(COMMANDS["fix:prepare"].outputs).not.toContain("write_log.jsonl");
    expect(job().permissions?.["contents"]).toBe("read");
    expect(Object.values(job().permissions ?? {})).not.toContain("write");
    expect(JSON.stringify(job())).not.toMatch(/AGENT_PAT|AGENT_APP_|loop-token/);
  });
});

/**
 * **No inline shell decides anything in `update-branch.yml`** (#485, the last
 * slice of PRD #480). Every step of each job is named here, in order, and each
 * `run:` is one of four things: a command of the package, at the pin; the
 * install a command runs from; the runner, by its install's path; or a step
 * only Actions can be, glue copying a command's file into an output, the
 * clock and the measure of the agent's job against it, the registry's
 * `userconfig` handling, and the adopter's own steps. A step that decides
 * something has to be a command, which has tests a step does not.
 */
describe("update-branch.yml decides nothing in inline shell", () => {
  const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
  const VERSION = PIN.slice(1);
  const COMMAND = (name: string): string =>
    `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows ${name}`;
  const INSTALL = `npm install --prefix "$RUNNER_TEMP" --no-save @jeffwlawson/agent-workflows@${VERSION}`;

  /** Each job's steps, by name, and what each `run:` is, where it has one. */
  const JOBS: Readonly<Record<string, readonly (readonly [string, string | undefined])[]>> = {
    gate: [
      ["Set up Node for the gate", undefined],
      ["Install the package", INSTALL],
      ["Resolve the loop's token", undefined],
      ["Refuse or claim the pull request", COMMAND("update-branch:gate")],
      ["Hand the gate's decision to the job", "glue"],
      ["Checkout PR head", undefined],
      ["Attempt the merge", COMMAND("update-branch:merge")],
      ["Hand the merge to the job", "glue"],
      ["Start the agent's clock", "glue"],
    ],
    "update-branch": [
      ["Checkout PR head", undefined],
      ["Set up Node for the package", undefined],
      ["Keep the package's registry to the package's steps", "glue"],
      ["Install the package", INSTALL],
      ["Repeat the conflicted merge", COMMAND("update-branch:prepare")],
      ["Look for a mise.toml", "glue"],
      ["Install the toolchain from mise.toml", undefined],
      ["Setup Node.js", undefined],
      ["Install dependencies", "adopter"],
      ["Install Claude Code", "adopter"],
      ["Authenticate to GitHub Packages", undefined],
      ["Drop sudo", "glue"],
      ["Resolve conflicts", '"$RUNNER_TEMP/node_modules/.bin/agent-workflows" update-branch'],
      ["Redact the session transcript", "glue"],
      ["Upload the session transcript", undefined],
      ["Summarise the agent's usage", "glue"],
      ["Bundle the branch", COMMAND("update-branch:bundle")],
      ["Hand the branch to the publish job", undefined],
      ["Measure how the agent's job ended", "glue"],
    ],
    publish: [
      ["Resolve the loop's token", undefined],
      ["Checkout PR head", undefined],
      ["Authenticate to GitHub Packages", undefined],
      ["Fetch what the agent handed over", undefined],
      ["Publish the refresh", COMMAND("update-branch:publish")],
      ["Conclude the run", COMMAND("update-branch:conclude")],
      ["Keep the write logs", undefined],
    ],
  };

  it.each(Object.entries(JOBS))("%s: is exactly these steps, each a command, an install, the runner, glue or Actions' own", (name, want) => {
    const steps = jobNamed(UPDATE, name).steps ?? [];

    expect(steps.map((s) => s.name)).toEqual(want.map(([step]) => step));
    for (const [i, [step, run]] of want.entries()) {
      const got = steps[i]?.run;
      if (run === undefined) expect(got, step).toBeUndefined();
      else if (run === "glue" || run === "adopter") expect(got, step).toBeDefined();
      else expect(got, step).toBe(run);
    }
  });

  /** Glue writes outputs and reads nothing of the record: no `gh`, no `git`, and no token. */
  it("has glue that touches nothing of the record", () => {
    for (const [name, want] of Object.entries(JOBS)) {
      const steps = jobNamed(UPDATE, name).steps ?? [];
      for (const [i, [step, run]] of want.entries()) {
        if (run !== "glue") continue;
        expect(steps[i]?.run ?? "", step).not.toMatch(/\bgh |\bgit |curl /);
        expect(Object.values(steps[i]?.env ?? {}).filter((value) => /secrets\.(?!CLAUDE_CODE_OAUTH_TOKEN|GITHUB_TOKEN)/.test(value)), step).toEqual([]);
      }
    }
  });
});

/**
 * `update-branch:prepare` (#482): the gate's merge, made again in the agent's
 * job, which was its last shell that decided. What it merges and when it
 * refuses is held in `tests/update-branch/prepare.test.ts`; what is held here
 * is what the YAML owns: the early install it runs from, where it runs, what
 * it is handed, and the hand-over that carries its reason file.
 */
describe("update-branch's agent job repeats the conflicted merge with update-branch:prepare", () => {
  const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
  const job = (): Job => jobNamed(UPDATE, "update-branch");
  const steps = (): readonly Step[] => job().steps ?? [];
  const index = (name: string): number => {
    const at = steps().findIndex((s) => s.name === name);
    expect(at, `update-branch's agent job has no \`${name}\` step`).toBeGreaterThan(-1);
    return at;
  };
  const PREPARE = "Repeat the conflicted merge";
  const VERSION = PIN.slice(1);
  const prepare = (): Step | undefined => steps()[index(PREPARE)];

  it("runs update-branch:prepare in place of the shell merge", () => {
    expect(prepare()?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows update-branch:prepare`,
    );
    const shell = steps().map((s) => s.run ?? "").join("\n");
    expect(shell).not.toContain("git merge");
    expect(shell).not.toContain("http.extraHeader");
    expect(shell).not.toContain("failure_reason.txt");
  });

  /**
   * **The install, once and early**, as fix's agent job's: after the
   * checkout and before the adopter's *Install dependencies*, the one step of
   * the job handed the registry token, so nothing after the PR's own code
   * asks the registry with one, the runner included: it runs that install's
   * binary by its path.
   */
  it("installs the package before Install dependencies, and hands no other step the registry token", () => {
    const all = steps();
    const install = index("Install the package");
    const runner = all.findIndex((s) => subcommandRun(s) === "update-branch");

    expect(all[install]?.run).toBe(`npm install --prefix "$RUNNER_TEMP" --no-save @jeffwlawson/agent-workflows@${VERSION}`);
    expect(all[install]?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(all[install]?.env).toEqual({
      NPM_CONFIG_USERCONFIG: "${{ steps.npmrc.outputs.userconfig }}",
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
    });
    expect(index("Keep the package's registry to the package's steps")).toBe(install - 1);
    expect(index("Set up Node for the package")).toBe(install - 2);
    expect(all[install - 2]?.with).toEqual({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(install).toBeGreaterThan(all.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@")));
    expect(install).toBeLessThan(index("Install dependencies"));
    expect(all[runner]?.run).toBe(`"$RUNNER_TEMP/node_modules/.bin/agent-workflows" update-branch`);
    expect(install).toBeLessThan(runner);
    expect(job().env ?? {}).not.toHaveProperty("NODE_AUTH_TOKEN");
    expect(all.filter((s) => s.env?.["NODE_AUTH_TOKEN"] !== undefined).map((s) => s.name)).toEqual(["Install the package"]);
  });

  /**
   * After the checkout, from the early install, and before anything of the
   * PR's runs: the adopter's toolchain and *Install dependencies* can leave a
   * git config entry or a hook behind for a later step, and this one holds
   * the token.
   */
  it("runs after the checkout, from the early install, before Install dependencies", () => {
    const all = steps();
    const at = index(PREPARE);

    expect(at).toBeGreaterThan(all.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@")));
    expect(at).toBe(index("Install the package") + 1);
    expect(at).toBeLessThan(index("Setup Node.js"));
    expect(at).toBeLessThan(index("Install dependencies"));
    expect(prepare()?.if).toBeUndefined();
    expect(prepare()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(prepare()?.env?.["NPM_CONFIG_USERCONFIG"]).toBe("${{ steps.npmrc.outputs.userconfig }}");
  });

  /** Its inputs, each set by the step or its job, `BASE_SHA` the gate's, and its reason file in a directory of its own. */
  it("sets exactly its declared inputs, the base commit the gate's", () => {
    const env = { ...job().env, ...prepare()?.env };

    expect(prepare()?.env).toMatchObject({ OUTPUT_DIR: "${{ runner.temp }}/prepare", CHECKOUT: "${{ github.workspace }}" });
    expect(env["BASE_SHA"]).toBe("${{ needs.gate.outputs.base }}");
    expect(env["BASE_REF"]).toBe("${{ github.event.pull_request.base.ref || inputs.default-branch }}");
    expect(env["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
    expect(env["GH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
    for (const name of Object.keys(COMMANDS["update-branch:prepare"].inputs)) expect(env, name).toHaveProperty(name);
    const set = Object.keys(prepare()?.env ?? {}).filter((name) => name !== "NPM_CONFIG_USERCONFIG");
    for (const name of set) expect(COMMANDS["update-branch:prepare"].inputs, name).toHaveProperty(name);
  });

  /**
   * The workflow token alone, read-only in this job, and no writer: it
   * declares no loop token and keeps no write log. And the job names no PAT
   * and no App anywhere (#307).
   */
  it("is handed the workflow token alone and no writer, in a job that names no PAT", () => {
    const text = JSON.stringify(prepare());

    for (const name of ["LOOP_TOKEN", "NODE_AUTH_TOKEN", "AGENT_PAT", "AGENT_APP", "steps.token"]) expect(text, name).not.toContain(name);
    expect(COMMANDS["update-branch:prepare"].inputs).not.toHaveProperty("LOOP_TOKEN");
    expect(COMMANDS["update-branch:prepare"].outputs).not.toContain("write_log.jsonl");
    expect(job().permissions).toEqual({ contents: "read", packages: "read", "pull-requests": "read" });
    expect(JSON.stringify(job())).not.toMatch(/AGENT_PAT|AGENT_APP_|loop-token/);
  });

  /**
   * The artifact carries the runner's declared files at `runner.temp`,
   * `update-branch:prepare`'s under `prepare/` and `update-branch:bundle`'s
   * under `bundle/` (#483), each set read off its declaration.
   */
  it("hands over exactly the runner's, update-branch:prepare's and update-branch:bundle's declared files", () => {
    const upload = steps()[index("Hand the branch to the publish job")];
    const declared = (producer: string, outputs: readonly string[]): DirectoryInput => ({
      required: true,
      producer,
      files: Object.fromEntries(outputs.map((file) => [file, "sometimes" as const])),
    });

    expectHandsOver(upload, declared("update-branch", handedOver("update-branch")), {
      prepare: declared("update-branch:prepare", COMMANDS["update-branch:prepare"].outputs),
      bundle: declared("update-branch:bundle", COMMANDS["update-branch:bundle"].outputs),
    });
  });

  /**
   * `update-branch:conclude` (#485) reads prepare's reason as a directory
   * input of its own, where the download puts it.
   */
  it("has update-branch:conclude read prepare's reason where the download puts it", () => {
    const publish = jobNamed(UPDATE, "publish").steps ?? [];
    const download = publish.find((s) => s.name === "Fetch what the agent handed over");
    const conclude = publish.find((s) => s.name === "Conclude the run");

    expect(download?.with?.["path"]).toBe("${{ runner.temp }}/agent-update-branch");
    expect(conclude?.env?.["PREPARE_DIR"]).toBe("${{ runner.temp }}/agent-update-branch/prepare");
    expect(COMMANDS["update-branch:conclude"].inputs.PREPARE_DIR.producer).toBe("update-branch:prepare");
    expect(COMMANDS["update-branch:conclude"].inputs.PREPARE_DIR.files).toEqual({ "failure_reason.txt": "sometimes" });
  });
});

/**
 * `update-branch:bundle` (#483): the agent's resolution, bundled by a command
 * in the agent's job where the runner succeeded, from the package installed
 * early in that job, with no token, into a directory of its own the job's
 * upload carries beside the runner's files. What it bundles and when it
 * refuses is held in `tests/update-branch/bundle.test.ts`.
 */
describe("update-branch's agent job bundles its resolution with update-branch:bundle", () => {
  const UPDATE = path.join(WORKFLOW_DIR, "update-branch.yml");
  const job = (): Job => jobNamed(UPDATE, "update-branch");
  const steps = (): readonly Step[] => job().steps ?? [];
  const index = (name: string): number => {
    const at = steps().findIndex((s) => s.name === name);
    expect(at, `update-branch's agent job has no \`${name}\` step`).toBeGreaterThan(-1);
    return at;
  };
  const BUNDLE = "Bundle the branch";
  const VERSION = PIN.slice(1);
  const bundle = (): Step | undefined => steps()[index(BUNDLE)];

  it("runs update-branch:bundle in place of the shell step", () => {
    expect(bundle()?.run).toBe(
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows update-branch:bundle`,
    );
    expect(COMMANDS["update-branch:bundle"].outputs).toContain("branch.bundle");
    expect(steps().some((s) => (s.run ?? "").includes("git bundle"))).toBe(false);
  });

  /** Where the runner succeeded, after it and the transcript, and last before the hand-over. */
  it("runs on success, after the runner and the transcript, and before the hand-over", () => {
    const runner = steps().findIndex((s) => subcommandRun(s) === "update-branch");

    expect(bundle()?.if).toBe("success()");
    expect(runner).toBeGreaterThan(-1);
    expect(index(BUNDLE)).toBeGreaterThan(runner);
    expect(index(BUNDLE)).toBeGreaterThan(index("Upload the session transcript"));
    expect(index(BUNDLE)).toBe(index("Hand the branch to the publish job") - 1);
    expect(bundle()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(bundle()?.env?.["NPM_CONFIG_USERCONFIG"]).toBe("${{ steps.npmrc.outputs.userconfig }}");
  });

  /**
   * Its inputs, each set by the step or its job, the start head from the
   * label's event and the base commit the gate's, never a file the agent's
   * job wrote (ADR 0006).
   */
  it("sets exactly its declared inputs, the start head from the event and the base commit the gate's", () => {
    const env = { ...job().env, ...bundle()?.env };

    expect(bundle()?.env).toMatchObject({
      OUTPUT_DIR: "${{ runner.temp }}/bundle",
      CHECKOUT: "${{ github.workspace }}",
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
    });
    expect(env["BASE_SHA"]).toBe("${{ needs.gate.outputs.base }}");
    expect(env["BRANCH"]).toBe("${{ github.event.pull_request.head.ref }}");
    for (const name of Object.keys(COMMANDS["update-branch:bundle"].inputs)) expect(env, name).toHaveProperty(name);
    const set = Object.keys(bundle()?.env ?? {}).filter((name) => name !== "NPM_CONFIG_USERCONFIG" && name !== "GH_TOKEN");
    for (const name of set) expect(COMMANDS["update-branch:bundle"].inputs, name).toHaveProperty(name);
  });

  it("is handed no token and no writer", () => {
    const step = bundle();
    const text = JSON.stringify(step);

    expect(step?.env?.["GH_TOKEN"]).toBe("");
    for (const name of ["LOOP_TOKEN", "NODE_AUTH_TOKEN", "AGENT_PAT", "secrets.", "steps.token"]) {
      expect(text, name).not.toContain(name);
    }
    expect(COMMANDS["update-branch:bundle"].inputs).not.toHaveProperty("GH_TOKEN");
    expect(COMMANDS["update-branch:bundle"].inputs).not.toHaveProperty("GH_REPO");
  });

  /**
   * `update-branch:publish` reads the bundle as a directory input of its own
   * (#484), where the download puts it, and `update-branch:conclude` its
   * reason (#485), from the same directory.
   */
  it("has update-branch:publish read the bundle, and update-branch:conclude its reason, where the download puts them", () => {
    const publish = jobNamed(UPDATE, "publish").steps ?? [];
    const command = publish.find((s) => s.id === "publish");
    const conclude = publish.find((s) => s.name === "Conclude the run");

    expect(command?.env?.["BUNDLE_DIR"]).toBe("${{ runner.temp }}/agent-update-branch/bundle");
    expect(conclude?.env?.["BUNDLE_DIR"]).toBe("${{ runner.temp }}/agent-update-branch/bundle");
    expect(COMMANDS["update-branch:publish"].inputs.BUNDLE_DIR.producer).toBe("update-branch:bundle");
    expect(COMMANDS["update-branch:conclude"].inputs.BUNDLE_DIR.producer).toBe("update-branch:bundle");
    expect(COMMANDS["update-branch:conclude"].inputs.BUNDLE_DIR.files).toEqual({ "failure_reason.txt": "sometimes" });
  });
});

/**
 * `fix:publish` (#468) and `fix:conclude` (#469): the publish job's two
 * commands, its success arm and every ending. What their writes are and in
 * what order is held in `tests/fix/publish.test.ts` and
 * `tests/fix/conclude.test.ts`; what is held here is what the YAML owns: the
 * job's steps, its one checkout, its grant, which step is handed which token,
 * and what each command is told.
 */
describe("fix's publish job posts the round with fix:publish and ends it with fix:conclude", () => {
  const FIX = path.join(WORKFLOW_DIR, "fix.yml");
  const job = (): Job => jobNamed(FIX, "publish");
  const steps = (): readonly Step[] => job().steps ?? [];
  const command = (): Step | undefined => steps().find((s) => s.id === "publish");
  const conclude = (): Step | undefined => steps().find((s) => s.name === "Conclude the run");
  const VERSION = PIN.slice(1);

  /** The mint, the checkout, Node, the download, the two commands and the log: nothing else. */
  it("is the mint, the checkout, Node, the download, the two commands and the write logs, in that order", () => {
    expect(steps().map((s) => s.uses?.replace(/@.*$/, "") ?? (s.run ?? "").trim().replace(/^.* agent-workflows /, ""))).toEqual([
      "jeffwlawson/agent-workflows/.github/actions/loop-token",
      "actions/checkout",
      "actions/setup-node",
      "actions/download-artifact",
      "fix:publish",
      "fix:conclude",
      "actions/upload-artifact",
    ]);
  });

  it.each(["fix:publish", "fix:conclude"])("runs %s, from RUNNER_TEMP, at the pin, in the checkout", (name) => {
    const step = steps().find((s) => (s.run ?? "").trim().endsWith(` agent-workflows ${name}`));

    expect(step?.run).toBe(`npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows ${name}`);
    expect(step?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(step?.env?.["CHECKOUT"]).toBe("${{ github.workspace }}");
    expect(step?.env?.["NODE_AUTH_TOKEN"]).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  /**
   * One checkout, of the head the run started from, with no credential left
   * in it, wherever the gate claimed the run: the rescue's own mid-job
   * checkout is gone. `always()`, so a failed mint, the step before it, does
   * not skip it: `fix:conclude` checks the bundle in it on every ending.
   */
  it("checks out once, without credentials, whatever the mint did", () => {
    const checkouts = steps().filter((s) => (s.uses ?? "").startsWith("actions/checkout@"));

    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.if).toBe("always() && needs.gate.outputs.refused == 'false'");
    expect(checkouts[0]?.with).toMatchObject({
      ref: "${{ github.event.pull_request.head.sha }}",
      "fetch-depth": 0,
      "persist-credentials": false,
    });
  });

  /** As review's posting job (*Authenticate to GitHub Packages*): a Node and the registry before the commands. */
  it("sets up Node and the package's registry before the commands, and may read the package", () => {
    const node = steps().findIndex((s) => (s.uses ?? "").startsWith("actions/setup-node@"));

    expect(job().permissions).toEqual({ contents: "write", "pull-requests": "write", packages: "read" });
    expect(steps()[node]?.if).toBe("always()");
    expect(steps()[node]?.with).toMatchObject({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(node).toBeLessThan(steps().findIndex((s) => s.id === "publish"));
  });

  /** No job-level `GH_TOKEN`, and a token to the two commands alone. */
  it("sets no job-level token, and hands the tokens to the two commands alone", () => {
    expect(job().env ?? {}).not.toHaveProperty("GH_TOKEN");
    for (const step of steps()) {
      const tokens = Object.keys(step.env ?? {}).filter((name) => /TOKEN/.test(name));
      if (step.name === command()?.name || step.name === conclude()?.name) {
        expect(step.env, step.name).toMatchObject({
          GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
          LOOP_TOKEN: "${{ steps.token.outputs.token }}",
          LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
        });
        continue;
      }
      expect(tokens, step.name).toEqual([]);
    }
  });

  /**
   * Each command's inputs, each set by the step or its job, and the head the
   * bundle has to build on from the label's event, never from a file the
   * agent's job wrote (ADR 0006).
   */
  it.each([
    ["fix:publish", command] as const,
    ["fix:conclude", conclude] as const,
  ])("sets exactly %s's declared inputs, the head from the event", (name, step) => {
    const env = { ...(job().env ?? {}), ...(step()?.env ?? {}) };
    const set = Object.keys(env).filter((input) => input !== "NODE_AUTH_TOKEN");
    const optional = Object.entries(COMMANDS[name].inputs)
      .filter(([, input]) => !input.required)
      .map(([input]) => input);

    expect(step()?.env?.["HEAD_SHA"]).toBe("${{ github.event.pull_request.head.sha }}");
    expect(step()?.env?.["AGENT_RESULT"]).toBe("${{ needs.fix.result }}");
    expect([...new Set([...set, ...optional])].sort()).toEqual(Object.keys(COMMANDS[name].inputs).sort());
    for (const input of set) expect(COMMANDS[name].inputs, input).toHaveProperty(input);
  });

  /**
   * `fix:publish` on a mint that succeeded, wherever the agent's job ran;
   * and never on a finished agent's run that is being cancelled, which would
   * push. Its directory is the one `fix:conclude` reads its results from.
   */
  it("runs fix:publish wherever the agent's job ran and the token was minted", () => {
    const flat = (command()?.if ?? "").replace(/\s+/g, " ").trim();

    expect(flat).toBe(
      "always() && steps.token.outcome == 'success' && (needs.fix.result != 'skipped' || needs.gate.outputs.approved != '') && (needs.fix.result != 'success' || !cancelled())",
    );
    expect(command()?.env?.["OUTPUT_DIR"]).toBe("${{ runner.temp }}/publish");
    expect(conclude()?.env?.["PUBLISH_DIR"]).toBe("${{ runner.temp }}/publish");
  });

  /**
   * `fix:conclude` on every ending, told the facts: how the gate and the
   * agent's job ended, whether the agent's job ran out of time and its limit,
   * and each step's outcome before it.
   */
  it("runs fix:conclude always(), told how each job and step ended", () => {
    expect(conclude()?.if).toBe("always()");
    expect(conclude()?.env).toMatchObject({
      OUTPUT_DIR: "${{ runner.temp }}/conclude",
      REFUSED: "${{ needs.gate.outputs.refused }}",
      GATE_RESULT: "${{ needs.gate.result }}",
      AGENT_RESULT: "${{ needs.fix.result }}",
      TIMED_OUT: "${{ needs.fix.outputs.timed-out }}",
      TIMEOUT_MINUTES: "${{ vars.AGENT_TIMEOUT_MINUTES || '30' }}",
      MINT_OUTCOME: "${{ steps.token.outcome }}",
      DOWNLOAD_OUTCOME: "${{ steps.fetch.outcome }}",
      PUBLISH_OUTCOME: "${{ steps.publish.outcome }}",
    });
    // Each outcome it is told is a step's that exists, by its id.
    for (const id of ["token", "fetch", "publish"]) expect(steps().some((s) => s.id === id), id).toBe(true);
    expect(steps().find((s) => s.id === "fetch")?.["continue-on-error"]).toBe(true);
  });

  /** Every write both commands made, kept for whoever audits the run, by the paths they declare. */
  it("keeps both write logs", () => {
    const keep = steps().find((s) => s.name === "Keep the write logs");

    expect(keep?.if).toBe("always()");
    expect(artifactFiles(keep)).toEqual(["${{ runner.temp }}/publish/write_log.jsonl", "${{ runner.temp }}/conclude/write_log.jsonl"]);
    expect(COMMANDS["fix:publish"].outputs).toContain("write_log.jsonl");
    expect(COMMANDS["fix:conclude"].outputs).toContain("write_log.jsonl");
  });
});

/**
 * The Actions orchestrator runs every agent with no sandbox but its runner VM
 * (`docs/platform-spec.md` §3), so no workflow file names an input that
 * selects one (#454): unset is `none`, and that is the choice.
 */
describe("no workflow selects a sandbox", () => {
  it.each(workflowFiles)("%s: names none of the sandbox inputs", (file) => {
    const text = fs.readFileSync(file, "utf8");

    expect(Object.keys(SANDBOX).filter((name) => text.includes(name))).toEqual([]);
  });
});

/**
 * `implement:publish` (#492): the publish job's success path, the bundle
 * check, the push, the draft PR, the link on the issue and the review
 * request, as one command; and `implement:conclude` (#493), every ending
 * after it. What each does is held in `tests/implement/publish.test.ts` and
 * `tests/implement/conclude.test.ts`; what is held here is what the YAML
 * owns: the job's steps, where the tokens are, what each command is handed,
 * and the write logs.
 */
describe("implement's publish job publishes the PR with implement:publish and ends the run with implement:conclude", () => {
  const job = (): Job => jobNamed(IMPLEMENT, "publish");
  const steps = (): readonly Step[] => job().steps ?? [];
  const command = (): Step | undefined => steps().find((s) => s.id === "publish");
  const conclude = (): Step | undefined => steps().find((s) => s.name === "Conclude the run");
  const VERSION = PIN.slice(1);

  it("is the mint, the checkout, Node, the download, the two commands and the write logs, in that order", () => {
    expect(steps().map((s) => s.uses?.replace(/@.*$/, "") ?? s.name)).toEqual([
      "jeffwlawson/agent-workflows/.github/actions/loop-token",
      "actions/checkout",
      "actions/setup-node",
      "actions/download-artifact",
      "Publish the PR",
      "Conclude the run",
      "actions/upload-artifact",
    ]);
  });

  /** No inline shell that decides: every `run:` in the job is one of the two commands. */
  it("runs no shell but its two commands", () => {
    const runs = steps()
      .map((s) => s.run)
      .filter((run) => run !== undefined);

    expect(runs).toEqual([
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows implement:publish`,
      `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows implement:conclude`,
    ]);
  });

  it("runs implement:publish, from RUNNER_TEMP, at the pin, in the checkout, where the agent's job succeeded", () => {
    expect(command()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(command()?.if).toBe("(needs.implement.result == 'success' || (needs.implement.result == 'skipped' && needs.gate.outputs.approved != '')) && success()");
    expect(command()?.env).toMatchObject({
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
      CHECKOUT: "${{ github.workspace }}",
    });
  });

  /**
   * A token is handed to the two commands and to nothing else: no job-level
   * `GH_TOKEN`, so the checkout, the Node setup, the download and the upload
   * hold none. Conclude is handed the loop's token for the rescue alone
   * (#270), optional, since the mint may have failed.
   */
  it("hands a token to the two commands alone, and conclude the loop's where it was minted", () => {
    expect(job().env?.["GH_TOKEN"]).toBeUndefined();
    for (const step of steps().filter((s) => s.run === undefined)) {
      expect(JSON.stringify(step.env ?? {}), step.uses).not.toMatch(/secrets\./);
    }
    expect(conclude()?.env?.["LOOP_TOKEN"]).toBe("${{ steps.token.outputs.token }}");
    expect(COMMANDS["implement:conclude"].inputs.LOOP_TOKEN.required).toBe(false);
  });

  /**
   * One checkout, of the base branch, with no credential left in it,
   * `always()` wherever the gate claimed the run, so no ending checks an
   * empty workspace (#473's last bug).
   */
  it("checks the base out once, without credentials, wherever the gate claimed the run", () => {
    const checkouts = steps().filter((s) => (s.uses ?? "").startsWith("actions/checkout@"));

    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.if).toBe("always() && needs.gate.outputs.refused == 'false'");
    expect(checkouts[0]?.with).toMatchObject({ ref: "${{ inputs.default-branch }}", "fetch-depth": 0, "persist-credentials": false });
  });

  it("sets up Node and the package's registry before the commands, however the run ended, and may read the package", () => {
    const node = steps().findIndex((s) => (s.uses ?? "").startsWith("actions/setup-node@"));

    expect(job().permissions).toEqual({ contents: "write", issues: "write", "pull-requests": "write", packages: "read" });
    expect(steps()[node]?.if).toBe("always()");
    expect(steps()[node]?.with).toMatchObject({
      "node-version": "24",
      "registry-url": "https://npm.pkg.github.com",
      scope: "@jeffwlawson",
      "package-manager-cache": false,
    });
    expect(node).toBeLessThan(steps().findIndex((s) => s.id === "publish"));
  });

  /** Into a directory of its own, `always()` where the gate claimed the run, and tolerated. */
  it("fetches the hand-over into a directory of its own, so the mint's reason file is never the runner's", () => {
    const fetch = steps().find((s) => s.id === "fetch");

    expect(fetch?.if).toBe("always() && needs.gate.outputs.refused == 'false' && needs.gate.outputs.approved == ''");
    expect(fetch?.["continue-on-error"]).toBe(true);
    expect(fetch?.with?.["path"]).toBe("${{ runner.temp }}/agent-implement");
  });

  /** Every input set by the step or its job, and the gate's facts from the gate's outputs, never the agent's job's (ADR 0006). */
  it.each([
    ["implement:publish", "publish"],
    ["implement:conclude", "conclude"],
  ] as const)("sets exactly %s's declared inputs, the gate's facts from the gate", (name, which) => {
    const step = which === "publish" ? command() : conclude();
    const env = { ...(job().env ?? {}), ...(step?.env ?? {}) };
    const set = Object.keys(env).filter((input) => input !== "NODE_AUTH_TOKEN");
    const declared = COMMANDS[name].inputs;
    const optional = Object.entries(declared)
      .filter(([, input]) => !input.required)
      .map(([input]) => input);

    expect([...new Set([...set, ...optional])].sort()).toEqual(Object.keys(declared).sort());
    for (const input of set) expect(declared, input).toHaveProperty(input);
    // Only whether it timed out and how its bundle step ended (#270) come
    // from the agent's job, and only to conclude.
    const agentOutputs = JSON.stringify(step?.env ?? {}).match(/needs\.implement\.outputs\.[\w-]+/g) ?? [];
    expect(agentOutputs).toEqual(which === "conclude" ? ["needs.implement.outputs.timed-out", "needs.implement.outputs.bundled"] : []);
  });

  it("hands implement:publish the gate's facts and its directories", () => {
    expect(command()?.env).toMatchObject({
      BRANCH: "${{ needs.gate.outputs.branch }}",
      BASE_SHA: "${{ needs.gate.outputs.base }}",
      BRANCH_TIP: "${{ needs.gate.outputs.tip }}",
      BUNDLE_DIR: "${{ runner.temp }}/agent-implement/bundle",
      OUTPUT_DIR: "${{ runner.temp }}/publish",
    });
  });

  /**
   * Conclude runs `always()`, after publish, from `RUNNER_TEMP`, told the
   * facts: how each job and each step before it ended, the gate's decision
   * and reason, and whether the agent's job ran out of time, with each
   * producer's directory as the download and publish leave it.
   */
  it("runs implement:conclude always, after publish, told how every job and step ended", () => {
    const at = steps().findIndex((s) => s.name === "Conclude the run");

    expect(at).toBe(steps().findIndex((s) => s.id === "publish") + 1);
    expect(conclude()?.if).toBe("always()");
    expect(conclude()?.["working-directory"]).toBe("${{ runner.temp }}");
    expect(conclude()?.env).toEqual({
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
      BASE_REF: "${{ inputs.default-branch }}",
      CHECKOUT: "${{ github.workspace }}",
      BRANCH: "${{ needs.gate.outputs.branch }}",
      BASE_SHA: "${{ needs.gate.outputs.base }}",
      OUTPUT_DIR: "${{ runner.temp }}/conclude",
      PUBLISH_DIR: "${{ runner.temp }}/publish",
      PREPARE_DIR: "${{ runner.temp }}/agent-implement/prepare",
      IMPLEMENT_DIR: "${{ runner.temp }}/agent-implement",
      BUNDLE_DIR: "${{ runner.temp }}/agent-implement/bundle",
      REFUSED: "${{ needs.gate.outputs.refused }}",
      GATE_RESULT: "${{ needs.gate.result }}",
      GATE_REASON: "${{ needs.gate.outputs.failure-reason }}",
      AGENT_RESULT: "${{ needs.implement.result }}",
      TIMED_OUT: "${{ needs.implement.outputs.timed-out }}",
      TIMEOUT_MINUTES: "${{ vars.AGENT_TIMEOUT_MINUTES || '30' }}",
      MINT_OUTCOME: "${{ steps.token.outcome }}",
      DOWNLOAD_OUTCOME: "${{ steps.fetch.outcome }}",
      PUBLISH_OUTCOME: "${{ steps.publish.outcome }}",
      BUNDLE_OUTCOME: "${{ needs.implement.outputs.bundled }}",
      APPROVED: "${{ needs.gate.outputs.approved }}",
    });
    // Each prerequisite of conclude runs `always()` too, so it never reads an empty workspace.
    for (const step of steps().slice(0, at)) {
      if (step.id === "publish") continue;
      expect(step.if ?? "", step.uses).toMatch(/^always\(\)/);
    }
  });

  it("keeps both commands' write logs, by the paths they declare, however the job ended", () => {
    const upload = steps().at(-1);

    expect(COMMANDS["implement:publish"].outputs).toContain("write_log.jsonl");
    expect(COMMANDS["implement:conclude"].outputs).toContain("write_log.jsonl");
    expect(upload?.if).toBe("always()");
    expect(upload?.with?.["path"]).toBe("${{ runner.temp }}/publish/write_log.jsonl\n${{ runner.temp }}/conclude/write_log.jsonl\n");
    expect(upload?.with?.["name"]).toBe("agent-implement-write-log");
  });
});

/**
 * **The merge workflow** (#588, ADR 0009): `agent:merge` on a ready pull
 * request is the maintainer's merge decision, and this workflow only carries
 * it out. One job, which mints the loop's token and runs three commands, and
 * which checks nothing out and runs no agent: so the token that can merge,
 * and push `.github/workflows/` through the merge, is never where the pull
 * request's code or a model runs (ADR 0003). What each command decides is in
 * `tests/merge/`; what is held here is the job around them.
 */
describe("the merge workflow arms, merges and disarms in one job that runs nothing of the pull request's", () => {
  const VERSION = PIN.slice(1);
  const job = (): Job => jobOf(MERGE);
  const step = (name: string): Step | undefined => (job().steps ?? []).find((s) => s.name === name);
  const exec = (command: string): string =>
    `npm exec --prefix "$RUNNER_TEMP" --yes --package=@jeffwlawson/agent-workflows@${VERSION} -- agent-workflows ${command}`;

  /** A push re-starts it too (#589), where the payload's pull request carries `agent:merge`. */
  it("is one job, behind the skip, the fork guard, and `agent:merge` added or a push to a pull request carrying it", () => {
    expect(Object.keys(workflowOf(MERGE).jobs)).toEqual(["merge"]);
    expect((job().if ?? "").replace(/\s+/g, " ").trim()).toBe(
      `${SKIP} && github.event.pull_request.head.repo.full_name == github.repository && ( ( github.event.action == 'labeled' && github.event.label.name == 'agent:merge' ) || ( github.event.action == 'synchronize' && contains(github.event.pull_request.labels.*.name, 'agent:merge') ) )`,
    );
  });

  it("checks nothing out, installs no agent and names no model credential", () => {
    const text = JSON.stringify(job());

    expect(text).not.toContain("actions/checkout@");
    expect(text).not.toContain("claude-code");
    expect(text).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(Object.keys(workflowOf(MERGE).on?.workflow_call?.secrets ?? {}).sort()).toEqual(["AGENT_APP_ID", "AGENT_APP_PRIVATE_KEY", "AGENT_PAT"]);
    expect(workflowOf(MERGE).on?.workflow_call?.inputs).toBeUndefined();
  });

  /**
   * In the loop's order: the gate, then publish on `merge` alone, then the
   * ending `always()`, and the write logs kept `always()`.
   */
  it("runs the gate, publish on `merge` alone, and conclude and the write logs always()", () => {
    expect((job().steps ?? []).map((s) => s.name)).toEqual([
      "Start the clock",
      "Authenticate to GitHub Packages",
      "Resolve the loop's token",
      "Decide",
      "Hand the gate's decision on",
      "Merge",
      "Measure how the job ended",
      "Conclude the run",
      "Keep the write logs",
    ]);
    expect(step("Decide")?.run).toBe(exec("merge:gate"));
    expect(step("Merge")?.run).toBe(exec("merge:publish"));
    expect(step("Merge")?.if).toBe("steps.decision.outputs.decision == 'merge'");
    expect(step("Conclude the run")?.run).toBe(exec("merge:conclude"));
    for (const name of ["Measure how the job ended", "Conclude the run", "Keep the write logs"]) expect(step(name)?.if, name).toBe("always()");
    expect(step("Keep the write logs")?.with?.["path"]?.trim().split("\n").map((p) => p.trim())).toEqual(
      ["gate", "publish", "conclude"].map((dir) => `\${{ runner.temp }}/${dir}/write_log.jsonl`),
    );
  });

  /** The event's facts, as the gate takes them, and the loop's token and its account beside them. */
  it("hands the gate the event's facts and the loop token, its source and its account", () => {
    expect(step("Decide")?.env).toEqual({
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      OUTPUT_DIR: "${{ runner.temp }}/gate",
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
      LOOP_LOGIN: "${{ steps.token.outputs.login }}",
      BASE_REF: "${{ github.event.pull_request.base.ref }}",
      ACTION: "${{ github.event.action }}",
      SENDER: "${{ github.event.sender.login }}",
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      HEAD_REPO: "${{ github.event.pull_request.head.repo.full_name }}",
      PR_STATE: "${{ github.event.pull_request.state }}",
      PR_MERGED: "${{ github.event.pull_request.merged }}",
      PR_DRAFT: "${{ github.event.pull_request.draft }}",
    });
    expect(step("Merge")?.env).toEqual({
      NODE_AUTH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      OUTPUT_DIR: "${{ runner.temp }}/publish",
      LOOP_TOKEN: "${{ steps.token.outputs.token }}",
      LOOP_TOKEN_SOURCE: "${{ steps.token.outputs.source }}",
      // The next armed pull request's refresh (#590): its base, and the
      // account whose arm alone is read.
      LOOP_LOGIN: "${{ steps.token.outputs.login }}",
      BASE_REF: "${{ github.event.pull_request.base.ref }}",
      GATE_DIR: "${{ runner.temp }}/gate",
    });
    expect(step("Conclude the run")?.env).toMatchObject({
      GATE_DIR: "${{ runner.temp }}/gate",
      PUBLISH_DIR: "${{ runner.temp }}/publish",
      JOB_STATUS: "${{ job.status }}",
      MINT_OUTCOME: "${{ steps.token.outcome }}",
    });
    // The ending writes with the workflow token alone.
    expect(step("Conclude the run")?.env ?? {}).not.toHaveProperty("LOOP_TOKEN");
    // Every input the gate requires, it is handed, here or on the job.
    const handed = { ...job().env, ...step("Decide")?.env };
    for (const [name, input] of Object.entries(COMMANDS["merge:gate"].inputs)) {
      if (input.required && name !== "GH_TOKEN") expect(handed, name).toHaveProperty(name);
    }
    const publishing = { ...job().env, ...step("Merge")?.env };
    for (const [name, input] of Object.entries(COMMANDS["merge:publish"].inputs)) {
      if (input.required && name !== "GH_TOKEN") expect(publishing, name).toHaveProperty(name);
    }
  });

  /**
   * A group of its own per pull request, not the one review, fix and
   * update-branch share: the gate waits for the verdict a review posts, and
   * holding the review's group would hold that review behind it. Both events
   * the job answers share it (#589); every other takes one of its own.
   */
  it("holds a workflow-level group of its own per pull request, first-come", () => {
    expect(workflowOf(MERGE).concurrency).toEqual({
      group:
        "agent-merge-${{ github.event.pull_request.number }}${{ !(github.event.label.name == 'agent:merge' || (github.event.action == 'synchronize' && contains(github.event.pull_request.labels.*.name, 'agent:merge'))) && format('-other-{0}', github.run_id) || '' }}",
      "cancel-in-progress": false,
    });
    expect(job().concurrency).toBeUndefined();
  });

  it("gives the job a limit above the gate's bound, the review's CI wait", () => {
    expect(Number(job()["timeout-minutes"]) * 60).toBeGreaterThan(CI_WAIT_SECONDS);
    expect(job().env?.["TIMEOUT_MINUTES"]).toBe(String(job()["timeout-minutes"]));
  });

  /**
   * The job holds no write to the code or to a status: the arm and the merge
   * are the loop token's, and the reference caller grants exactly what the
   * job bounds.
   */
  it("grants the reference caller's job exactly what the called job bounds, and no write to the code", () => {
    const bounds = {
      checks: "read",
      contents: "read",
      packages: "read",
      "pull-requests": "write",
      statuses: "read",
    };
    const [reference, ...others] = callersOfWorkflow(MERGE);

    expect(job().permissions).toEqual(bounds);
    expect(reference?.file).toBe(path.join(CALLER_DIR, "pr.yml"));
    expect(reference?.job.permissions).toEqual(bounds);
    expect(reference?.job.with).toBeUndefined();
    expect(reference?.job.secrets).toEqual({
      AGENT_PAT: "${{ secrets.AGENT_PAT }}",
      AGENT_APP_ID: "${{ secrets.AGENT_APP_ID }}",
      AGENT_APP_PRIVATE_KEY: "${{ secrets.AGENT_APP_PRIVATE_KEY }}",
    });
    // The local caller waits for the release that ships `merge.yml`
    // (`awaitingRelease`), and then is the reference's copy.
    expect(others.map((caller) => caller.file)).toEqual(awaitingRelease().includes(MERGE) ? [] : [path.join(WORKFLOW_DIR, "agent-pr.yml")]);
  });
});

/**
 * **Drop sudo** (#891): the hosted runner's passwordless `sudo` and its docker
 * socket would let an agent, or a pull request's tests, read the runner
 * process's memory and leave something root-owned behind for a later step. So
 * every agent's job, and review's red check, drops both last before the step
 * that runs untrusted code, once everything that may need root is installed.
 */
describe("every agent's job, and the red check, drops sudo last before what it runs", () => {
  const UPDATE_BRANCH = path.join(WORKFLOW_DIR, "update-branch.yml");
  const JOBS: readonly (readonly [file: string, job: string, runs: string, after: readonly string[]])[] = [
    [IMPLEMENT, "implement", "Run implementation agent", ["Install dependencies", "Install Claude Code", "Authenticate to GitHub Packages"]],
    [PRD, "implement-prd", "Run implementation agent", ["Install dependencies", "Install Claude Code", "Authenticate to GitHub Packages"]],
    [FIX, "fix", "Run fix agent", ["Install dependencies", "Install Claude Code", "Authenticate to GitHub Packages"]],
    [UPDATE_BRANCH, "update-branch", "Resolve conflicts", ["Install dependencies", "Install Claude Code", "Authenticate to GitHub Packages"]],
    [REVIEW, "review", "Run review agent", ["Install dependencies", "Install Claude Code", "Authenticate to GitHub Packages"]],
    [REVIEW, "red-check", "Run the tests against the merge-base", ["Install dependencies"]],
  ];
  const TOOLCHAIN = ["Install the toolchain from mise.toml", "Setup Node.js"];

  it.each(JOBS)("%s's %s job: immediately before %s, after the toolchain, the setup and Claude Code", (file, job, runs, after) => {
    const names = (jobNamed(file, job).steps ?? []).map((s) => s.name ?? "");
    const at = names.indexOf("Drop sudo");

    expect(names.filter((name) => name === "Drop sudo")).toHaveLength(1);
    expect(names[at + 1]).toBe(runs);
    for (const name of [...TOOLCHAIN, ...after]) {
      expect(names.indexOf(name), name).toBeGreaterThanOrEqual(0);
      expect(names.indexOf(name), name).toBeLessThan(at);
    }
  });

  it.each(JOBS)("%s's %s job: revokes passwordless sudo, locks the docker socket down, and checks", (file, job) => {
    const steps = jobNamed(file, job).steps ?? [];
    const drop = steps.find((s) => s.name === "Drop sudo");
    const run = drop?.run ?? "";

    expect(drop?.if).toContain("runner.os == 'Linux'");
    expect(run).toContain("set -euo pipefail");
    expect(run).toContain("sudo chown root:root /var/run/docker.sock");
    expect(run).toContain("sudo chmod 0600 /var/run/docker.sock");
    expect(run).toMatch(/find \/etc\/sudoers\.d -type f -exec grep -l NOPASSWD/);
    expect(run).toContain('sed -i "/NOPASSWD/d" /etc/sudoers');
    expect(run.indexOf("sudo -k")).toBeGreaterThan(run.indexOf("NOPASSWD"));
    expect(run.indexOf("if sudo -n true")).toBeGreaterThan(run.indexOf("sudo -k"));
    // Nothing after it in the job asks for root back.
    const later = steps.slice(steps.indexOf(drop ?? {}) + 1);
    expect(later.map((s) => s.run ?? "").join("\n")).not.toMatch(/\bsudo\b/);
  });

  /** The step's own shell, over a `sudo` that records what it is asked and answers `-n true` as told. */
  describe.skipIf(!["bash"].every((command) => {
    try {
      execFileSync("sh", ["-c", `command -v ${command}`], { timeout: SUBPROCESS_TIMEOUT });
      return true;
    } catch {
      return false;
    }
  }))("the step, executed", () => {
    const drop = (still: boolean): { readonly ok: boolean; readonly calls: readonly string[] } => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "drop-sudo-"));
      const bin = path.join(temp, "bin");
      fs.mkdirSync(bin);
      const calls = path.join(temp, "calls");
      fs.writeFileSync(
        path.join(bin, "sudo"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nif [ "$*" = "-n true" ]; then exit ${still ? 0 : 1}; fi\nexit 0\n`,
        { mode: 0o755 },
      );
      const run = (jobNamed(IMPLEMENT, "implement").steps ?? []).find((s) => s.name === "Drop sudo")?.run ?? "";
      let ok = true;
      try {
        execFileSync("bash", ["-c", run], { timeout: SUBPROCESS_TIMEOUT, stdio: "pipe", env: { PATH: `${bin}:${process.env["PATH"] ?? ""}` } });
      } catch {
        ok = false;
      }
      const said = fs.readFileSync(calls, "utf8").split("\n").filter((line) => line !== "");
      fs.rmSync(temp, { recursive: true, force: true });
      return { ok, calls: said };
    };

    it("passes once sudo -n true fails, having revoked the sudoers entries and dropped the cached credential first", () => {
      const { ok, calls } = drop(false);

      expect(ok).toBe(true);
      const at = (prefix: string): number => calls.findIndex((call) => call.startsWith(prefix));
      expect(at("sh -c find /etc/sudoers.d")).toBeGreaterThanOrEqual(0);
      expect(at("-k")).toBeGreaterThan(at("sh -c find /etc/sudoers.d"));
      expect(calls.at(-1)).toBe("-n true");
    });

    it("fails the job where sudo still runs without a password", () => {
      expect(drop(true).ok).toBe(false);
    });
  });
});
