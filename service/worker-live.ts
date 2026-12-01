import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { bwrapArgs } from "../engine/bwrap-args.js";
import { startProxyRelay, type ProxyRelay } from "../engine/proxy-relay.js";
import type { HostEnvironment } from "../shared/env.js";
import { sign, SIGNATURE_HEADER, type EndedNotice, type TokenKind } from "./job.js";
import type { Git, Launcher, Sandbox, SandboxScript, TokenSource } from "./worker.js";

/**
 * The worker's edges, live: the dispatcher's token door over HTTP, each
 * subcommand a child process of the worker's own package, the sandbox the
 * repository's setup runs in, git, and the install of the agent's CLI. `runJob` in `worker.ts` decides; these do.
 */

const run = promisify(execFile);

// Node's own since v24.14.0, which `engines` requires; declared here until the
// `@types/node` this package builds with names it.
declare module "node:http" {
  function setGlobalProxyFromEnv(proxyEnv?: Readonly<Record<string, string | undefined>>): () => void;
}

/**
 * Every request of the worker's own, through `host`'s proxy where it has one
 * (#460): the token requests, and any request added later, since it is set
 * once, for the whole process, through Node's built-in proxy support rather
 * than per request. Read from `host`, never from the worker's environment,
 * and with no `NO_PROXY`, so none bypasses it. Answers what undoes it.
 */
export const routeThroughProxy = (host: HostEnvironment): (() => void) =>
  http.setGlobalProxyFromEnv({
    ...(host.HTTP_PROXY === undefined ? {} : { HTTP_PROXY: host.HTTP_PROXY }),
    ...(host.HTTPS_PROXY === undefined ? {} : { HTTPS_PROXY: host.HTTPS_PROXY }),
    NO_PROXY: "",
    no_proxy: "",
  });

/**
 * The `cli.js` beside the package whose module is at `moduleUrl`, by its real
 * path: every symlink on the way resolved, the box's `current` pointer
 * included (#901). It is read once, at the worker's start, so a worker started
 * as one version keeps starting that version's subcommands after an upgrade
 * installs another beside it and moves `current` to it. Resolved here rather
 * than left to Node, which resolves the main module's symlinks only by default.
 */
export const ownCli = (moduleUrl: string): string => path.join(fs.realpathSync(fileURLToPath(new URL("..", moduleUrl))), "cli.js");

/** The worker's own package's CLI, so every subcommand it starts is its own release (spec §5), fixed at start. */
const CLI = ownCli(import.meta.url);

/** A token for one phase of `jobId`, asked of the dispatcher's token door and signed with the shared secret. */
export const liveTokens =
  (url: string, secret: string, jobId: string): TokenSource =>
  async (kind: TokenKind) => {
    const body = JSON.stringify({ jobId, kind });
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", [SIGNATURE_HEADER]: sign(secret, body) },
      body,
    });
    const reply: unknown = await response.json().catch(() => null);
    const field = (name: string): unknown =>
      typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>)[name] : undefined;
    const token = field("token");
    if (response.status !== 200 || typeof token !== "string") {
      const refusal = field("refusal");
      throw new Error(`the dispatcher answered ${response.status}${typeof refusal === "string" ? `: ${refusal}` : ""}`);
    }
    return token;
  };

/**
 * Announces the worker's start (#581) at the dispatcher's start door, beside
 * its token door: `/started` where `tokenUrl` ends `/token`. The dispatcher
 * answers with a scan, which re-queues what the restart dropped. Answers the
 * line the worker logs, and never throws: a dispatcher that is down scans at
 * its own start instead.
 */
export const announceStart = async (tokenUrl: string, secret: string, version: string): Promise<string> => {
  const body = JSON.stringify({ version, started: new Date().toISOString() });
  try {
    const response = await fetch(new URL("started", tokenUrl), {
      method: "POST",
      headers: { "content-type": "application/json", [SIGNATURE_HEADER]: sign(secret, body) },
      body,
    });
    return response.status === 202 ? "the dispatcher is scanning" : `the dispatcher answered ${response.status}`;
  } catch (error) {
    return `the dispatcher could not be reached: ${error instanceof Error ? error.message : String(error)}; it scans at its own start`;
  }
};

/** How long the worker waits on the dispatcher's answer to an ended notice before it gives up on it, in milliseconds. */
export const ENDED_TIMEOUT_MS = 10_000;

/**
 * Tells the dispatcher's end door (#882), beside its start door: `/ended`
 * where `tokenUrl` ends `/token`, that a job has ended, signed with the
 * shared secret. Best effort: answers the line the worker logs, and never
 * throws, so a dispatcher that is down, slow or refusing costs the job
 * nothing; it forgets the job at its next scan instead.
 */
export const announceEnded = async (tokenUrl: string, secret: string, notice: EndedNotice): Promise<string> => {
  const body = JSON.stringify(notice);
  try {
    const response = await fetch(new URL("ended", tokenUrl), {
      method: "POST",
      headers: { "content-type": "application/json", [SIGNATURE_HEADER]: sign(secret, body) },
      body,
      signal: AbortSignal.timeout(ENDED_TIMEOUT_MS),
    });
    return response.status >= 200 && response.status < 300 ? "the dispatcher has it" : `the dispatcher answered ${response.status}`;
  } catch (error) {
    return `the dispatcher could not be reached: ${error instanceof Error ? error.message : String(error)}; it forgets the job at its next scan`;
  }
};

/** How long a subcommand ended by its time limit is given to exit before it is killed. */
const KILL_GRACE_MS = 10_000;

/**
 * `command` with `args`, in `cwd`, with `env` and nothing else, its output
 * appended to `log`, answering its exit code once it has ended.
 *
 * It is the leader of a process group of its own, so where `signal` aborts
 * the whole group is ended, it and every process it started: `SIGTERM`, then
 * `SIGKILL` for what is still there after `KILL_GRACE_MS`.
 */
const spawnGroup = (
  command: string,
  args: readonly string[],
  { cwd, env, log, signal }: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly log: string; readonly signal: AbortSignal },
): Promise<number> =>
  new Promise((resolve, reject) => {
    const out = fs.openSync(log, "a");
    // A child that fails to start can say so twice, `error` then `close`:
    // the log is closed, and the answer given, once.
    let ended = false;
    const end = (settle: () => void): void => {
      if (ended) return;
      ended = true;
      fs.closeSync(out);
      settle();
    };
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", out, out], detached: true });
    const group = (kill: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, kill);
      } catch {
        // The group has gone already.
      }
    };
    let killer: NodeJS.Timeout | undefined;
    const stop = (): void => {
      group("SIGTERM");
      killer = setTimeout(() => group("SIGKILL"), KILL_GRACE_MS);
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    const settle = (then: () => void): void => {
      signal.removeEventListener("abort", stop);
      if (killer !== undefined) clearTimeout(killer);
      end(then);
    };
    child.once("error", (error) => settle(() => reject(error)));
    child.once("close", (code) => settle(() => resolve(code ?? 1)));
  });

/**
 * Each subcommand as `node <cli> <subcommand>`, in its working directory, with
 * the environment it is handed and nothing else, its output appended to its
 * log, ended with the agent and every process it started where its time limit
 * aborts `signal`.
 */
export const stepLauncher =
  (cli: string): Launcher =>
  ({ subcommand, env, cwd, log, signal }) =>
    spawnGroup(process.execPath, [cli, subcommand], { cwd, env, log, signal });

/** Each subcommand from the worker's own package's `cli.js`, the version it started as. */
export const liveLauncher: Launcher = stepLauncher(CLI);

/**
 * The shell command the sandbox runs a script with: Actions' own for a `run:`
 * step, bash without its startup files, stopping at the first failure,
 * including one inside a pipe. The script is read from the environment, as
 * `variable`, so nothing of it is ever a word of a command line.
 */
export const sandboxShell = (variable: SandboxScript): readonly string[] => ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", `eval "$${variable}"`];

/** The shell the repository's setup runs in. */
export const SETUP_SHELL = sandboxShell("AGENT_SETUP");

/**
 * The repository's setup in a bwrap sandbox of its own, on the worker's host
 * only as the sandbox's parent, never as its shell (#522): the agent's shape
 * (`engine/bwrap-args.ts`), its network included. Where it is handed a proxy
 * its network is its own loopback, with the proxy its only way out (#537): for
 * the life of the setup a host end (`startProxyRelay`) listens on a socket
 * private to it and forwards to the proxy, and the sandbox starts the inside
 * end, on the worker's own Node, before setup's shell. With no proxy, which
 * only `AGENT_SANDBOX=none` allows, its network is the host's, with no proxy
 * variables, as the agent's is there.
 *
 * The checkout is bound read-write at the path the worker gives, where the
 * agent will work (#526), and its `.git` read-only inside it, so a setup that
 * runs the pull request's code cannot plant a hook or a configuration that
 * host-side git, holding a token later, would run. Its home and `/tmp` are
 * fresh and removed after, so whatever the toolchain's mise keeps in its home
 * goes with it. Its environment is the sandbox's own, the script's variable,
 * `AGENT_SETUP`, `AGENT_VERIFY` or `AGENT_TOOLCHAIN`, and the run's `env`
 * where it has one (the toolchain's mise settings, #822), so no token, and
 * nothing else of the worker's, reaches it. `bwrap` is found on `host`'s
 * `PATH`.
 *
 * The host end is closed once `bwrap` has ended, however it ends, so no
 * sandbox is ever left using a socket that has gone, and before the state is
 * removed.
 */
export const liveSandbox =
  (host: HostEnvironment): Sandbox =>
  async ({ script, variable, env, dir, at, roBinds, path: sandboxPath, proxy, log, signal }) => {
    const state = await mkdtemp(path.join(tmpdir(), "agent-setup-"));
    let relay: ProxyRelay | undefined;
    try {
      const home = path.join(state, "home");
      const tmp = path.join(state, "tmp");
      fs.mkdirSync(home);
      fs.mkdirSync(tmp);
      if (proxy !== undefined) relay = await startProxyRelay(proxy);
      const git = path.join(dir, ".git");
      const args = bwrapArgs({
        home,
        tmp,
        binds: [{ host: dir, at }],
        roBinds: [...(fs.existsSync(git) ? [{ host: git, at: path.join(at, ".git") }] : []), ...roBinds],
        cwd: at,
        path: sandboxPath,
        ...(relay === undefined || proxy === undefined ? {} : { relay: { socket: relay.socket, proxy } }),
        env: { ...env, [variable]: script },
      });
      return await spawnGroup("bwrap", [...args, ...sandboxShell(variable)], { cwd: dir, env: { ...host }, log, signal });
    } finally {
      await relay?.close();
      await rm(state, { recursive: true, force: true });
    }
  };

/** A commit's full id, SHA-1 or SHA-256; anything else `checkout` is handed as `sha` is a branch's name. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The checkout, with the token passed to each fetch as a header in the
 * command's own environment (`GIT_CONFIG_*`), so it is neither in the
 * checkout's configuration, where the agent could read it, nor in a process
 * listing's arguments. The committer's name and its no-reply address are the
 * one thing it configures there, as `fix.yml`'s checkout step does: the
 * agent's commits need a name, and the sandbox's home has no git config.
 */
export const liveGit = (host: HostEnvironment): Git => ({
  checkout: async ({ dir, repo, branch, sha, baseRef, token, committer, signal }) => {
    const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
    const env = { ...host, GIT_TERMINAL_PROMPT: "0" };
    const withToken = {
      ...env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
    };
    // An initial branch no pull request's base can be named, so the base's
    // fetch into its own local branch never meets the one checked out.
    await run("git", ["init", "--quiet", "--initial-branch=agent-workflows-unborn", dir], { env, signal });
    await run("git", ["-C", dir, "remote", "add", "origin", `https://github.com/${repo}.git`], { env, signal });
    // Every tag, as Actions' `fetch-depth: 0` brings, so a verify command
    // that reads a release by its tag passes here as it does there (#567).
    // So every ref is named in full, a branch by `refs/heads/` and the head
    // by its remote-tracking ref, where a tag of the same name would
    // otherwise be fetched, or checked out, in the branch's place (#569).
    const source = COMMIT_ID.test(sha) ? sha : `refs/heads/${sha}`;
    const tracking = `refs/remotes/origin/${branch}`;
    await run(
      "git",
      ["-C", dir, "fetch", "--quiet", "--tags", "origin", `+${source}:${tracking}`, `+refs/heads/${baseRef}:refs/heads/${baseRef}`],
      { env: withToken, signal },
    );
    await run("git", ["-C", dir, "checkout", "--quiet", "--no-track", "-B", branch, tracking], { env, signal });
    await run("git", ["-C", dir, "config", "user.name", committer], { env, signal });
    await run("git", ["-C", dir, "config", "user.email", `${committer}@users.noreply.github.com`], { env, signal });
  },
});

/**
 * The agent's CLI, installed at `version` into `prefix`, the worker's own, so
 * the host's `claude` is never the one a review runs. Answers the directory
 * its `claude` is in, once that answers to its version.
 */
export const installCli = async (prefix: string, version: string, host: HostEnvironment): Promise<string> => {
  fs.mkdirSync(prefix, { recursive: true });
  try {
    await run("npm", ["install", "--prefix", prefix, "--no-save", "--no-fund", "--no-audit", `@anthropic-ai/claude-code@${version}`], {
      env: { ...host },
    });
  } catch (error) {
    throw new Error(`Installing \`@anthropic-ai/claude-code@${version}\` failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const bin = path.join(prefix, "node_modules", ".bin");
  const { stdout } = await run(path.join(bin, "claude"), ["--version"], { env: { ...host } });
  if (!stdout.includes(version)) throw new Error(`The installed \`claude\` answers ${stdout.trim()}, not ${version}.`);
  return bin;
};
