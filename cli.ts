#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { commonWriters } from "./shared/common.js";
import type { LoopReadingIo, MergingIo, OutputWriters, ReadingIo, RewritingCheckoutIo } from "./shared/command-io.js";
import { COMMANDS, type Command, type Runner } from "./shared/contract.js";
import { fail, gitEnvironment, readInputs, writers, type InputValues } from "./shared/env.js";
import { VERSION } from "./shared/manifest.js";
import { SERVICE, type ServiceProcess } from "./service/settings.js";

/**
 * One binary for the whole loop. A workflow invokes it as
 * `npx --yes @jeffwlawson/agent-workflows@<version> <command>`, with the version
 * pinned in the workflow YAML — which is what makes the runner base-controlled
 * under `pull_request_target` and retires the stale-runner trap.
 *
 * Dispatch is a table rather than separate bins because the package has two
 * surfaces: the runners and commands a workflow step invokes, and the install
 * path `init` and `doctor` are (#6). They belong to the same version as the
 * runners they set up (the version that writes a pin has to be the version
 * that pin names), so one install, one binary, one thing to keep in step. A table also
 * means adding a runner is one entry rather than a new bin, a new pin and a new
 * workflow line.
 */

/** Re-exported where it has always been read from; the lookup is in `shared/`. */
export { VERSION };

/** Bad usage, as distinct from a run that failed — see the exit codes below. */
class UsageError extends Error {}

/**
 * Every subcommand the binary dispatches on, of one of four kinds. A runner
 * and a command are declared in `shared/contract.ts`, in `RUNNERS` and
 * `COMMANDS`, and the kind here is held to the map it is declared in by
 * `tests/agent-cli.test.ts`. The install path is declared in neither: a human
 * types it, and it takes flags. Nor is a process of the service orchestrator,
 * which is an orchestrator rather than a step one runs: its settings are
 * declared in `service/settings.ts`.
 */
export interface Subcommand {
  readonly kind: "runner" | "command" | "install" | "service";
  /** One line, shown in `help`. */
  readonly summary: string;
  /**
   * The process exit code, or nothing for the ordinary "it worked" case. A
   * number is how `doctor` reports a repository it found problems in, which is a
   * *result* rather than a crash — the run did exactly what it was asked to.
   */
  readonly run: (args: readonly string[], io: CliIo) => Promise<number | void>;
  /**
   * Whether, given `args`, its stdout is one JSON document and nothing else,
   * as `check-update --json`'s is: the version line then goes to stderr, so
   * a script can parse stdout whole.
   */
  readonly jsonOutput?: (args: readonly string[]) => boolean;
}

/**
 * A workflow runner. Its whole input is the environment the workflow step sets
 * — issue number, branch, model overrides, `OUTPUT_DIR` — so an argument to one
 * is a misunderstanding of the interface rather than a request. Refusing beats
 * ignoring: a silently-dropped `--dry-run` runs the real thing while its author
 * believes it did not.
 *
 * The module is imported lazily and running it *is* importing it: each runner is
 * a top-level script that does its work on load and exits non-zero through
 * `fail()`. So nothing may load before the argument check.
 */
const runner = (name: Runner, load: () => Promise<unknown>): Subcommand => ({
  kind: "runner",
  summary: `Run the ${name} agent (input comes from the environment).`,
  run: async (args) => {
    refuseArguments(name, args);
    await load();
  },
});

/** Refused rather than ignored, by runners and commands alike: see `runner`. */
const refuseArguments = (name: string, args: readonly string[]): void => {
  if (args.length > 0) {
    throw new UsageError(`\`${name}\` takes no arguments, but got: ${args.join(" ")}`);
  }
};

/**
 * A command (ADR 0004): `<workflow>:<step>`, invoked the way a runner is, with
 * no arguments and its whole input in the environment. Unlike a runner it does
 * nothing on import. Its module exports one function, and this reads the
 * inputs its declaration in `COMMANDS` names, calls it, and turns a throw into
 * `fail()`, so a command failure reads like a runner failure: the reason on
 * stderr and in `failure_reason.txt`, exit 1.
 *
 * The inputs are read after the module loads and before the call, so a
 * missing one stops the command at start, by name, with none of its own work
 * done. It is handed its declared output files beside them, and nothing that
 * reads or writes GitHub.
 */
const command = <C extends Command>(
  name: C,
  load: () => Promise<
    (inputs: InputValues<(typeof COMMANDS)[C]["inputs"]>, outputs: OutputWriters<(typeof COMMANDS)[C]["outputs"]>) => unknown
  >,
  summary: string,
): Subcommand => ({
  kind: "command",
  summary,
  run: async (args) => {
    refuseArguments(name, args);
    const fn = await load();
    const declared = COMMANDS[name];
    const inputs = readInputs(declared.inputs);
    try {
      await fn(inputs, writers<(typeof COMMANDS)[C]["outputs"]>(declared.outputs));
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  },
});

/**
 * A command that reads GitHub and writes nothing to it: handed, besides its
 * inputs, the reader the CLI builds over its `GH_TOKEN`, and its declared
 * output files. Only a command that declares the repository and the token
 * can be one: the red check's two read neither (#422).
 */
type ReadingCommand = {
  [C in Command]: (typeof COMMANDS)[C]["inputs"] extends { readonly GH_REPO: unknown; readonly GH_TOKEN: unknown } ? C : never;
}[Command];

const readingCommand = <C extends ReadingCommand>(
  name: C,
  load: () => Promise<(inputs: InputValues<(typeof COMMANDS)[C]["inputs"]>, io: ReadingIo<(typeof COMMANDS)[C]["outputs"]>) => Promise<unknown>>,
  summary: string,
): Subcommand => ({
  kind: "command",
  summary,
  run: async (args) => {
    refuseArguments(name, args);
    const fn = await load();
    const { liveReadingIo } = await import("./shared/command-io.js");
    const declared = COMMANDS[name];
    const inputs = readInputs(declared.inputs);
    try {
      await fn(inputs, liveReadingIo(inputs, writers<(typeof COMMANDS)[C]["outputs"]>(declared.outputs)));
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  },
});

/**
 * A command that reads GitHub and fetches from it into a checkout, and writes
 * nothing to it: handed, besides its inputs, the reader and a fetcher, both
 * over its `GH_TOKEN`, the fetcher working in its `CHECKOUT`, a merger there
 * that fetches with it, and its declared output files. No writer: a fetch
 * and a merge change the checkout alone.
 */
type FetchingCommand = {
  [C in ReadingCommand]: (typeof COMMANDS)[C]["inputs"] extends { readonly CHECKOUT: unknown } ? C : never;
}[ReadingCommand];

const fetchingCommand = <C extends FetchingCommand>(
  name: C,
  load: () => Promise<(inputs: InputValues<(typeof COMMANDS)[C]["inputs"]>, io: MergingIo<(typeof COMMANDS)[C]["outputs"]>) => Promise<unknown>>,
  summary: string,
): Subcommand => ({
  kind: "command",
  summary,
  run: async (args) => {
    refuseArguments(name, args);
    const fn = await load();
    const { liveFetchingIo } = await import("./shared/command-io.js");
    const declared = COMMANDS[name];
    const inputs = readInputs(declared.inputs);
    const outputs = writers<(typeof COMMANDS)[C]["outputs"]>(declared.outputs);
    try {
      await fn(inputs, liveFetchingIo(inputs, outputs, { dir: inputs.CHECKOUT, env: gitEnvironment() }));
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  },
});

/**
 * A command that writes through the engine's writer (ADR 0005): one that
 * declares a write log, and is handed, besides its inputs, the real writers
 * over both tokens and the reader, built here from those inputs. One that
 * declares no loop token, `fix:gate`, writes with the workflow's alone, and
 * its `loop` writer holds no token, as one whose optional loop token is
 * empty does. Every write it makes is appended to `write_log.jsonl` as it
 * lands, and the log's last line says how the command ended, whether it
 * returned or threw. Its git writes and reads, and its fetches and merges, are
 * made in `CHECKOUT` where it declares one, and in the directory it runs in
 * otherwise.
 */
type WritingCommand = {
  [C in Command]: "write_log.jsonl" extends (typeof COMMANDS)[C]["outputs"][number] ? C : never;
}[Command];

const writingCommand = <C extends WritingCommand>(
  name: C,
  load: () => Promise<
    (
      inputs: InputValues<(typeof COMMANDS)[C]["inputs"]>,
      io: RewritingCheckoutIo<(typeof COMMANDS)[C]["outputs"]> & LoopReadingIo<(typeof COMMANDS)[C]["outputs"]>,
    ) => Promise<unknown>
  >,
  summary: string,
): Subcommand => ({
  kind: "command",
  summary,
  run: async (args) => {
    refuseArguments(name, args);
    const fn = await load();
    const { liveCommandIo } = await import("./shared/command-io.js");
    const declared = COMMANDS[name];
    const inputs = readInputs(declared.inputs);
    const outputs = writers<(typeof COMMANDS)[C]["outputs"]>(declared.outputs);
    const declaredValues = inputs as Readonly<Record<string, string>>;
    const checkout = declaredValues["CHECKOUT"];
    const tokens = { GH_REPO: inputs.GH_REPO, GH_TOKEN: inputs.GH_TOKEN, LOOP_TOKEN: declaredValues["LOOP_TOKEN"] ?? "" };
    const { io, end } = liveCommandIo(tokens, outputs, (line) => outputs.appendLine("write_log.jsonl", line), {
      dir: checkout ?? process.cwd(),
      env: gitEnvironment(),
    });
    try {
      await fn(inputs, io);
      end();
    } catch (error) {
      end(error);
      fail(error instanceof Error ? error.message : String(error));
    }
  },
});

/**
 * `--dir <path>`, the one option both halves of the install path take, and
 * the switches one of them knows: `init --app` (PRD #314) and `init --service`
 * (#562).
 *
 * Unlike a runner these are typed by a human, in somebody else's checkout, so
 * arguments are the interface rather than a misunderstanding of it. An unknown
 * flag is still refused rather than ignored, for the reason a runner refuses
 * every argument: a silently-dropped flag does the real thing while its author
 * believes it did not.
 *
 * A path that is not an existing directory is refused on the same grounds.
 * `init` writes through a recursive mkdir, so a mistyped `--dir` scaffolds a
 * whole repository at a path nobody has — reporting the same repo-relative lines a correct run
 * does, while the repository being adopted is untouched — and `doctor` reads the
 * same typo as "no caller here, run `init`". The commands already refuse a
 * `SETUP.md` they did not write and a filename they do not own; "this directory
 * is not there" is the same refusal, and the answer is absolute so the report
 * names where it is working.
 */
const installArgs = (
  name: string,
  args: readonly string[],
  known: readonly string[] = [],
): { readonly dir: string; readonly switches: ReadonlySet<string> } => {
  let dir = ".";
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg !== undefined && known.includes(arg)) {
      switches.add(arg);
      continue;
    }
    if (arg === "--dir" || arg === "-C") {
      const value = args[i + 1];
      if (value === undefined) throw new UsageError(`\`${name} ${arg}\` needs a directory.`);
      dir = value;
      i += 1;
      continue;
    }
    const options = ["`--dir <path>`", ...known.map((flag) => `\`${flag}\``)];
    throw new UsageError(
      `\`${name}\` does not know the option ${arg}. ` +
        (options.length === 1 ? `The only one is ${options[0]}.` : `It knows ${options.join(" and ")}.`),
    );
  }
  // Not a directory counts as not there. `init` writes through a recursive
  // mkdir, which turns a path that is a file into an `ENOTDIR` thrown from
  // somewhere inside the scaffolding — exit 1, with a message about a directory
  // nobody asked for — and `doctor` reads it as "no caller here, run `init`",
  // which is a finding about a repository that does not exist.
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new UsageError(
      `\`${name}\`: ${JSON.stringify(dir)} is not a directory. Give \`--dir\` the root of a checkout that already exists.`,
    );
  }
  return { dir: path.resolve(dir), switches };
};

/**
 * A subcommand of the service orchestrator (PRD #453). It takes no arguments,
 * like a runner, and reads its settings from the environment, declared in
 * `service/settings.ts` and read here, so a missing one stops it at start,
 * naming every one missing. A process starts, and then lives as long as what
 * it serves; the fleet check (#825) ends, with an exit code. A failure to
 * start is reported through `fail()`.
 */
const serviceProcess = <P extends ServiceProcess>(
  name: P,
  load: () => Promise<(settings: InputValues<(typeof SERVICE)[P]["settings"]>, stdout: (text: string) => void) => Promise<number | void>>,
  summary: string,
): Subcommand => ({
  kind: "service",
  summary,
  run: async (args, io) => {
    refuseArguments(name, args);
    const start = await load();
    const settings = readInputs(SERVICE[name].settings);
    try {
      return await start(settings, io.stdout);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  },
});

/**
 * The update check (#857): a subcommand of the service like the fleet check,
 * with its settings read the same way, but one flag, `--json`, since a
 * script reads its answer as well as a person. Any other argument is
 * refused.
 */
const checkUpdate: Subcommand = {
  kind: "service",
  summary:
    "Check the installed version against the latest GitHub Release, listing every Adopter-Action since (read-only, tokenless; `--json` for a script).",
  jsonOutput: (args) => args.includes("--json"),
  run: async (args, io) => {
    const unknown = args.filter((arg) => arg !== "--json");
    if (unknown.length > 0 || args.length > 1) {
      throw new UsageError(`\`check-update\` takes only \`--json\`, but got: ${args.join(" ")}`);
    }
    const { runCheckUpdate } = await import("./service/check-update.js");
    const settings = readInputs(SERVICE["check-update"].settings);
    try {
      return await runCheckUpdate(settings, { json: args.length === 1 }, io.stdout);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const SUBCOMMANDS: Readonly<Record<string, Subcommand>> = {
  "check-update": checkUpdate,
  dispatcher: serviceProcess(
    "dispatcher",
    async () => (await import("./service/serve.js")).serveDispatcher,
    "Run the service orchestrator's dispatcher: GitHub's webhooks in, jobs out to the worker, a token per phase.",
  ),
  doctor: {
    kind: "install",
    summary: "Check an adopting repo for the setup failures that fail silently.",
    run: async (args, io) => {
      const { runDoctor } = await import("./setup/doctor.js");
      const { dir } = installArgs("doctor", args);
      // Named, because every finding below is repo-relative and `gh` was asked
      // about whichever repository this directory is — "which repo did that
      // answer come from?" must not depend on remembering what `--dir` said.
      io.stdout(`  in ${dir}\n`);
      return runDoctor({ dir }, io);
    },
  },
  fix: runner("fix", () => import("./fix/fix.js")),
  "fleet-check": serviceProcess(
    "fleet-check",
    async () => (await import("./service/fleet-check.js")).runFleetCheck,
    "Check every repository the service's App serves, as `doctor` would, with the App's read tokens (read-only).",
  ),
  "fix:gate": writingCommand(
    "fix:gate",
    async () => (await import("./fix/gate.js")).gate,
    "Refuse a fix run on a closed, moved or deleted pull request, or claim it and wait for a review's posting (no model).",
  ),
  "fix:prepare": fetchingCommand(
    "fix:prepare",
    async () => (await import("./fix/prepare.js")).prepare,
    "Fetch the rescue branch an earlier stopped fix run left, for the runner to resume from (no model).",
  ),
  "fix:bundle": command(
    "fix:bundle",
    async () => (await import("./fix/bundle.js")).bundle,
    "Bundle the agent's commits on a pull request's branch for the publish job (no model).",
  ),
  "fix:publish": writingCommand(
    "fix:publish",
    async () => (await import("./fix/publish.js")).publish,
    "Push a fix run's commits and post its replies, comments and notes, then hand it on (no model).",
  ),
  "fix:conclude": writingCommand(
    "fix:conclude",
    async () => (await import("./fix/conclude.js")).conclude,
    "End a fix run however it ended: its rescue, its failure comment and its label (no model).",
  ),
  "follow-ups:file": writingCommand(
    "follow-ups:file",
    async () => (await import("./follow-ups/file.js")).file,
    "File a closed PR's recorded review findings as triageable issues (no model).",
  ),
  "follow-ups:conclude": writingCommand(
    "follow-ups:conclude",
    async () => (await import("./follow-ups/conclude.js")).conclude,
    "Say on a closed PR that its filing run stopped, and how to retry it (no model).",
  ),
  implement: runner("implement", () => import("./implement/implement.js")),
  "implement:gate": writingCommand(
    "implement:gate",
    async () => (await import("./implement/gate.js")).gate,
    "Refuse or defer an implement run on an issue of the wrong shape, or claim it and name its branch (no model).",
  ),
  "implement-prd:gate": writingCommand(
    "implement-prd:gate",
    async () => (await import("./implement-prd/gate.js")).gate,
    "Refuse or defer an implement-prd run on a PRD parent, or claim it and decide its slice (no model).",
  ),
  "implement-prd:prepare": fetchingCommand(
    "implement-prd:prepare",
    async () => (await import("./implement-prd/prepare.js")).prepare,
    "Check the PRD branch out at the tip the catch-up left, and fetch an earlier stopped run's rescue (no model).",
  ),
  "implement-prd:bundle": command(
    "implement-prd:bundle",
    async () => (await import("./implement-prd/bundle.js")).bundle,
    "Bundle the agent's commits on a PRD branch for the publish job (no model).",
  ),
  "implement-prd:publish": writingCommand(
    "implement-prd:publish",
    async () => (await import("./implement-prd/publish.js")).publish,
    "Mark a built slice's commits with its Agent-Slice trailer and push them, then open or reuse the PRD PR and ask for its review (no model).",
  ),
  "implement-prd:conclude": writingCommand(
    "implement-prd:conclude",
    async () => (await import("./implement-prd/conclude.js")).conclude,
    "End an implement-prd run however it ended: its rescue, its failure comment, its labels and the stopped slice's row (no model).",
  ),
  "implement-prd:catch-up": writingCommand(
    "implement-prd:catch-up",
    async () => (await import("./implement-prd/catch-up.js")).catchUp,
    "Merge the default branch into a PRD branch before a slice is built, and push it, or park the chain on a conflict (no model).",
  ),
  "implement:prepare": fetchingCommand(
    "implement:prepare",
    async () => (await import("./implement/prepare.js")).prepare,
    "Create the agent's branch at the base commit the gate read, as the loop's committer, and fetch an earlier stopped run's rescue (no model).",
  ),
  "implement:bundle": command(
    "implement:bundle",
    async () => (await import("./implement/bundle.js")).bundle,
    "Bundle the agent's commits on an issue's branch for the publish job (no model).",
  ),
  "implement:publish": writingCommand(
    "implement:publish",
    async () => (await import("./implement/publish.js")).publish,
    "Push an implement run's commits, open its draft pull request and ask for its review (no model).",
  ),
  "implement:conclude": writingCommand(
    "implement:conclude",
    async () => (await import("./implement/conclude.js")).conclude,
    "End an implement run however it ended: its failure comment and its labels (no model).",
  ),
  "implement-prd": runner("implement-prd", () => import("./implement-prd/implement-prd.js")),
  "merge:gate": writingCommand(
    "merge:gate",
    async () => (await import("./merge/gate.js")).gate,
    "Refuse, arm, wait on or disarm an agent:merge pull request, and decide whether it merges now (no model).",
  ),
  "merge:publish": writingCommand(
    "merge:publish",
    async () => (await import("./merge/publish.js")).publish,
    "Squash-merge an armed pull request at the head the gate checked, then take agent:merge off (no model).",
  ),
  "merge:conclude": writingCommand(
    "merge:conclude",
    async () => (await import("./merge/conclude.js")).conclude,
    "End a merge run that stopped: its failure comment, agent:merge off and agent:blocked (no model).",
  ),
  init: {
    kind: "install",
    summary: "Install the caller workflows into this repo, create the loop's GitHub App, and say what is left.",
    run: async (args, io) => {
      const { init } = await import("./setup/init.js");
      const { livePolicySurface } = await import("./setup/policies.js");
      const { liveLabelSurface } = await import("./setup/labels.js");
      const { liveAppSurface } = await import("./setup/app.js");
      const { dir, switches } = installArgs("init", args, ["--app", "--service"]);
      io.stdout(`  in ${dir}\n`);
      const changes = await init({
        dir,
        github: livePolicySurface(dir),
        labels: liveLabelSurface(dir),
        app: liveAppSurface(dir, io.stdout),
        createApp: switches.has("--app"),
        service: switches.has("--service"),
      });
      for (const change of changes) {
        io.stdout(`  ${change.action.padEnd(9)} ${change.file}${change.note ? ` (${change.note})` : ""}\n`);
      }
    },
  },
  review: runner("review", () => import("./review/review.js")),
  "review:gate": readingCommand(
    "review:gate",
    async () => (await import("./review/gate.js")).gate,
    "Settle whether a review runs, on which commit, with what fix-round budget and in which round (no model).",
  ),
  "review:budget": readingCommand(
    "review:budget",
    async () => (await import("./review/budget.js")).budget,
    "Count the automatic fix rounds this round has spent, and settle whether a review starts another (no model).",
  ),
  "review:collect-checks": readingCommand(
    "review:collect-checks",
    async () => (await import("./review/collect-checks.js")).collectChecks,
    "Wait for a pull request's other checks and summarise them for the review (no model).",
  ),
  "review:red-check-place": command(
    "review:red-check-place",
    async () => (await import("./review/red-check-place.js")).place,
    "Put a pull request's test files over the code as it was before it, for the red check (no model).",
  ),
  "review:red-check-classify": command(
    "review:red-check-classify",
    async () => (await import("./review/red-check-classify.js")).classify,
    "Classify each test in the red check's JUnit report as red, broken or passed (no model).",
  ),
  "review:publish": writingCommand(
    "review:publish",
    async () => (await import("./review/publish.js")).publish,
    "Resolve the threads a review closed and post the review (no model).",
  ),
  "review:conclude": writingCommand(
    "review:conclude",
    async () => (await import("./review/conclude.js")).conclude,
    "End a review run however it ended: its labels, its failure comment and the hand-off (no model).",
  ),
  "review:advance": writingCommand(
    "review:advance",
    async () => (await import("./review/advance.js")).advance,
    "Move a PRD PR's chain on after a review, or park it, and write its progress list (no model).",
  ),
  "setup-check:report": writingCommand(
    "setup-check:report",
    async () => (await import("./setup-check/report.js")).report,
    "Report on an issue how a setup check's checkout, toolchain, setup and verify command ended, and take its label off (no model).",
  ),
  "update-branch": runner("update-branch", () => import("./update-branch/update-branch.js")),
  "update-branch:gate": writingCommand(
    "update-branch:gate",
    async () => (await import("./update-branch/gate.js")).gate,
    "Refuse a branch refresh on a closed pull request, or claim it and wait for a review's posting (no model).",
  ),
  "update-branch:merge": fetchingCommand(
    "update-branch:merge",
    async () => (await import("./update-branch/merge.js")).merge,
    "Fetch a pull request's base branch and try merging it in: up to date, clean or conflicted (no model).",
  ),
  "update-branch:prepare": fetchingCommand(
    "update-branch:prepare",
    async () => (await import("./update-branch/prepare.js")).prepare,
    "Make the gate's conflicted merge again for the agent, refusing where it no longer conflicts (no model).",
  ),
  "update-branch:bundle": command(
    "update-branch:bundle",
    async () => (await import("./update-branch/bundle.js")).bundle,
    "Bundle the agent's resolution of a pull request's conflicts for the publish job (no model).",
  ),
  "update-branch:publish": writingCommand(
    "update-branch:publish",
    async () => (await import("./update-branch/publish.js")).publish,
    "Push a refreshed pull request's branch, carry its verdict over or ask for a review, and say so (no model).",
  ),
  "update-branch:conclude": writingCommand(
    "update-branch:conclude",
    async () => (await import("./update-branch/conclude.js")).conclude,
    "End a branch refresh however it ended: its failure comment, its label and asking again (no model).",
  ),
  worker: serviceProcess(
    "worker",
    async () => (await import("./service/serve.js")).serveWorker,
    "Run the service orchestrator's worker: jobs in from the dispatcher, each run as review.yml runs it.",
  ),
};

/**
 * Generated from the table, so a subcommand added later documents itself. A
 * hand-written list is the copy that goes stale first, and `help` is exactly
 * where a stale copy is read as authoritative.
 */
const usage = (): string => {
  const width = Math.max(...Object.keys(SUBCOMMANDS).map((name) => name.length));
  const commands = Object.entries(SUBCOMMANDS)
    .map(([name, subcommand]) => `  ${name.padEnd(width)}  ${subcommand.summary}`)
    .join("\n");

  return `Usage: agent-workflows <subcommand>

Runners and commands for a GitHub Actions agent loop, invoked one per workflow
step, plus the install path \`init\` and \`doctor\`, which you run by hand,
and the service orchestrator's \`dispatcher\` and \`worker\`, which you
deploy, its \`fleet-check\`, which you run beside the dispatcher, and its
\`check-update\`, which you run on any host.

Subcommands:
${commands}
  ${"--version".padEnd(width)}  Print the version this run is on.

Exit codes:
  0  the command succeeded
  1  the run failed, or \`doctor\` or \`fleet-check\` found something; the reason is on
     stderr, and in OUTPUT_DIR/failure_reason.txt where OUTPUT_DIR is set
  2  bad usage

  \`check-update\` exits 0 whenever the check was made, whatever it found: its
  status, \`up-to-date\`, \`clean-update\` or \`action-required\`, is on its
  \`Status:\` line, and is the \`status\` of its \`--json\` object. It exits 1 where
  the latest release, or its release-manifest.json, could not be read, so a
  failed check is never read as up to date.
`;
};

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/**
 * A usage error is written where the *workflow* can read it, not only to the
 * log. Every runner does this through `fail()`, and for the same reason: the
 * `if: failure()` step turns that file into the comment on the issue or PR, and
 * a comment that can only say "check the logs" is one nobody checks. Mistyping a
 * subcommand is now a base-branch YAML edit, so this is the message a maintainer
 * gets on the first run after it. Typed by hand, with no `OUTPUT_DIR`, stderr
 * is the whole of it: the writer writes no file without one.
 */
const refuse = (io: CliIo, message: string): number => {
  io.stderr(`${message}\n\n${usage()}`);
  commonWriters.writeText("failure_reason.txt", message);
  return 2;
};

/**
 * Parse argv, dispatch, and return the process exit code. Never calls
 * `process.exit` itself — but note that a runner it hands over to does, through
 * `fail()`, so this returns 0 only on a run that got all the way through.
 */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const [name, ...args] = argv;

  if (name === undefined) return refuse(io, "No subcommand given.");
  if (name === "help" || name === "--help" || name === "-h") {
    io.stdout(usage());
    return 0;
  }
  if (name === "--version" || name === "-v") {
    io.stdout(`${VERSION}\n`);
    return 0;
  }

  const subcommand = SUBCOMMANDS[name];
  if (!subcommand) {
    const known = Object.keys(SUBCOMMANDS).join(", ");
    return refuse(io, `Unknown subcommand "${name}". Known subcommands: ${known}.`);
  }

  try {
    // Echoed for the reason the model id is (`shared/agent.ts`): "which version
    // produced this?" is the first question asked of output that looks wrong,
    // and the answer should not depend on reading the YAML as of that week.
    (subcommand.jsonOutput?.(args) === true ? io.stderr : io.stdout)(`agent-workflows ${VERSION}: ${name}\n`);
    return (await subcommand.run(args, io)) ?? 0;
  } catch (error) {
    if (error instanceof UsageError) return refuse(io, error.message);
    throw error;
  }
}

// Only run as a CLI, not when imported by a test. Compare realpaths so the guard
// holds when launched through the npm-created `bin` symlink, where
// `process.argv[1]` is the symlink but `import.meta.url` is the realpath.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      // Reached only by an error a runner did not handle — a failing runner
      // exits through `fail()`, which never returns. The commonest such error is
      // the module not loading at all, which is precisely when the workflow's
      // failure comment would otherwise read "It stopped without giving a reason."
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${message}\n`);
      commonWriters.writeText("failure_reason.txt", message);
      process.exitCode = 1;
    },
  );
}
