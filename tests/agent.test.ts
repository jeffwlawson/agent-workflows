import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { bwrap, CARRY_HOOKS } from "../engine/bwrap.js";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { agentModel, agentSandbox, checkCopyOut, checkResumedRescue, claudeAgent, concludingMerge, usageLedger, type AgentSandbox, type SandboxInputs } from "../shared/agent.js";
import { SANDBOX } from "../shared/contract.js";
import type { RunUsage } from "../shared/usage.js";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";

/**
 * The agent a runner starts, built from what `readInputs` hands `claudeAgent`
 * (#638): the effort is read off the command it runs, and the TTL off the
 * environment it is given, so each is what `claude` would start with.
 */
describe("claudeAgent: the effort and the prompt cache's TTL a runner's inputs choose", () => {
  const unset = { CLAUDE_CODE_OAUTH_TOKEN: "a-model-token", AGENT_MODEL: "", AGENT_EFFORT: "", AGENT_PROMPT_CACHE_TTL: "" };
  const command = (agent: sandcastle.AgentProvider): string =>
    agent.buildPrintCommand({ prompt: "", dangerouslySkipPermissions: true }).command;
  let logged: MockInstance<typeof console.log>;

  beforeEach(() => {
    logged = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logged.mockRestore();
  });

  it("passes no effort when none is given, and logs the default", () => {
    const agent = claudeAgent("fix", { ...unset, AGENT_EFFORT_FIX: "" });
    expect(command(agent)).not.toContain("--effort");
    expect(logged).toHaveBeenCalledWith("Agent effort: default");
  });

  it("starts claude with the runner's own effort, over AGENT_EFFORT, and logs which input chose it", () => {
    expect(command(claudeAgent("fix", { ...unset, AGENT_EFFORT_FIX: "low" }))).toMatch(/\s--effort\s+low\b/);
    expect(logged).toHaveBeenCalledWith("Agent effort: low (AGENT_EFFORT_FIX)");

    expect(command(claudeAgent("fix", { ...unset, AGENT_EFFORT: "high", AGENT_EFFORT_FIX: "low" }))).toMatch(/\s--effort\s+low\b/);
    expect(command(claudeAgent("review", { ...unset, AGENT_EFFORT: "high", AGENT_EFFORT_FIX: "low" }))).toMatch(/\s--effort\s+high\b/);
    expect(logged).toHaveBeenCalledWith("Agent effort: high (AGENT_EFFORT)");
  });

  it("maps a hyphenated runner onto its underscored effort input", () => {
    expect(command(claudeAgent("update-branch", { ...unset, AGENT_EFFORT_UPDATE_BRANCH: "max" }))).toMatch(/\s--effort\s+max\b/);
  });

  /**
   * The skeptic pass (#863) is a call within the review: its own setting wins,
   * then the review's chain, whole, and the log names the setting that won.
   */
  describe("a pass within another workflow: the review's skeptic", () => {
    const model = (agent: sandcastle.AgentProvider): string | undefined => /\s--model\s+'?([^'\s]+)/.exec(command(agent))?.[1];
    const skeptic = (over: Record<string, string>) =>
      claudeAgent("review-skeptic", { ...unset, AGENT_MODEL_REVIEW_SKEPTIC: "", AGENT_MODEL_REVIEW: "", AGENT_EFFORT_REVIEW_SKEPTIC: "", AGENT_EFFORT_REVIEW: "", ...over }, "review");

    it("takes AGENT_MODEL_REVIEW_SKEPTIC over AGENT_MODEL_REVIEW, and logs it", () => {
      expect(model(skeptic({ AGENT_MODEL_REVIEW_SKEPTIC: "skeptic-model", AGENT_MODEL_REVIEW: "review-model", AGENT_MODEL: "global-model" }))).toBe("skeptic-model");
      expect(logged).toHaveBeenCalledWith("Agent model: skeptic-model (AGENT_MODEL_REVIEW_SKEPTIC)");
    });

    it("takes AGENT_MODEL_REVIEW where its own is unset, then AGENT_MODEL, then the default, and logs each", () => {
      expect(model(skeptic({ AGENT_MODEL_REVIEW: "review-model", AGENT_MODEL: "global-model" }))).toBe("review-model");
      expect(logged).toHaveBeenCalledWith("Agent model: review-model (AGENT_MODEL_REVIEW)");
      expect(model(skeptic({ AGENT_MODEL: "global-model" }))).toBe("global-model");
      expect(logged).toHaveBeenCalledWith("Agent model: global-model (AGENT_MODEL)");
      expect(model(skeptic({}))).toBe(agentModel("review", unset));
      expect(logged).toHaveBeenCalledWith(`Agent model: ${agentModel("review", unset)} (default)`);
    });

    it("takes AGENT_EFFORT_REVIEW_SKEPTIC over AGENT_EFFORT_REVIEW, which wins where the first is unset, and logs the winner", () => {
      expect(command(skeptic({ AGENT_EFFORT_REVIEW_SKEPTIC: "low", AGENT_EFFORT_REVIEW: "high", AGENT_EFFORT: "max" }))).toMatch(/\s--effort\s+low\b/);
      expect(logged).toHaveBeenCalledWith("Agent effort: low (AGENT_EFFORT_REVIEW_SKEPTIC)");
      expect(command(skeptic({ AGENT_EFFORT_REVIEW: "high", AGENT_EFFORT: "max" }))).toMatch(/\s--effort\s+high\b/);
      expect(logged).toHaveBeenCalledWith("Agent effort: high (AGENT_EFFORT_REVIEW)");
      expect(command(skeptic({ AGENT_EFFORT: "max" }))).toMatch(/\s--effort\s+max\b/);
      expect(logged).toHaveBeenCalledWith("Agent effort: max (AGENT_EFFORT)");
    });

    it("leaves the review's own chain as it was", () => {
      expect(model(claudeAgent("review", { ...unset, AGENT_MODEL_REVIEW_SKEPTIC: "skeptic-model", AGENT_MODEL_REVIEW: "" }))).toBe(agentModel("review", unset));
    });
  });

  it("hands the agent CLAUDE_CODE_PROMPT_CACHE_TTL only where AGENT_PROMPT_CACHE_TTL is set", () => {
    expect(claudeAgent("review", unset).env).not.toHaveProperty("CLAUDE_CODE_PROMPT_CACHE_TTL");
    expect(claudeAgent("review", { ...unset, AGENT_PROMPT_CACHE_TTL: "1h" }).env).toHaveProperty("CLAUDE_CODE_PROMPT_CACHE_TTL", "1h");
  });
});

/**
 * The sandbox selector, fed what `readInputs` hands it. An unknown
 * `AGENT_SANDBOX` never reaches it: `readInputs` fails the run first, naming
 * the value, which `tests/common.test.ts` holds for every runner.
 */
describe("agentSandbox: the provider a runner's inputs select", () => {
  /** The declared defaults, which is what an orchestrator that sets none of them gives. */
  const unset: SandboxInputs = {
    AGENT_SANDBOX: SANDBOX.AGENT_SANDBOX.default,
    AGENT_SANDBOX_RO_BINDS: SANDBOX.AGENT_SANDBOX_RO_BINDS.default,
    AGENT_SANDBOX_PATH: SANDBOX.AGENT_SANDBOX_PATH.default,
    AGENT_SANDBOX_PROXY: SANDBOX.AGENT_SANDBOX_PROXY.default,
  };

  it("keeps today's behaviour when unset", () => {
    expect(agentSandbox(unset).sandbox.name).toBe("no-sandbox");
    expect(agentSandbox(unset)).not.toHaveProperty("hooks");
  });

  it("selects bwrap, with the hooks that carry the checkout's untracked files into its worktree", () => {
    const selected = agentSandbox({ ...unset, AGENT_SANDBOX: "bwrap", AGENT_SANDBOX_PROXY: "http://127.0.0.1:3128" });
    expect(selected.sandbox.name).toBe("bwrap");
    expect(selected).toHaveProperty("hooks", CARRY_HOOKS);
  });

  /**
   * `bwrap`'s network is its own, the proxy its only way out (#461), so with
   * none the agent would reach nothing: the run ends before the agent starts,
   * through `fail()`, so `failure_reason.txt` names the input.
   */
  describe("refusing bwrap without a proxy it can reach", () => {
    class Exited extends Error {}
    let scratch: string;
    let exit: MockInstance<typeof process.exit>;
    let logged: MockInstance<typeof console.error>;

    beforeEach(() => {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sandbox-"));
      vi.stubEnv("OUTPUT_DIR", scratch);
      exit = vi.spyOn(process, "exit").mockImplementation((() => {
        throw new Exited();
      }) as never);
      logged = vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
      exit.mockRestore();
      logged.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(scratch, { recursive: true, force: true });
    });

    const reason = (): string => fs.readFileSync(path.join(scratch, "failure_reason.txt"), "utf8");

    it("ends the run on an empty AGENT_SANDBOX_PROXY, naming it", () => {
      expect(() => agentSandbox({ ...unset, AGENT_SANDBOX: "bwrap" })).toThrow(Exited);
      expect(exit).toHaveBeenCalledWith(1);
      expect(reason()).toContain("`AGENT_SANDBOX_PROXY`");
    });

    it.each(["127.0.0.1:3128", "socks5://127.0.0.1:1080"])("ends the run on an AGENT_SANDBOX_PROXY of %s, naming it", (proxy) => {
      expect(() => agentSandbox({ ...unset, AGENT_SANDBOX: "bwrap", AGENT_SANDBOX_PROXY: proxy })).toThrow(Exited);
      expect(reason()).toBe(`\`AGENT_SANDBOX_PROXY\` is \`${proxy}\`, which is not an \`http:\` URL with a host.`);
    });

    // #535: the sandbox names the proxy by a loopback address, which an
    // `https:` proxy's certificate does not name, so TLS to it would fail.
    it("ends the run on an https: AGENT_SANDBOX_PROXY, naming it and asking for the http: URL", () => {
      const proxy = "https://proxy.example:3128";
      expect(() => agentSandbox({ ...unset, AGENT_SANDBOX: "bwrap", AGENT_SANDBOX_PROXY: proxy })).toThrow(Exited);
      expect(exit).toHaveBeenCalledWith(1);
      expect(reason()).toContain(`\`AGENT_SANDBOX_PROXY\` is \`${proxy}\`, an \`https:\` URL`);
      expect(reason()).toContain("loopback address");
      expect(reason()).toContain("Set `AGENT_SANDBOX_PROXY` to the proxy's `http:` URL.");
      expect(reason()).not.toContain("not an `http:` URL with a host");
    });

    it("asks no proxy of none", () => {
      expect(agentSandbox(unset).sandbox.name).toBe("no-sandbox");
      expect(exit).not.toHaveBeenCalled();
    });
  });
});

/**
 * The merge `update-branch:prepare` leaves in progress, carried to the agent
 * and its commit carried back (#463's run). With no sandbox there is nothing
 * to carry. An isolated sandbox starts from the checkout's history and hands
 * commits back as patches, so it carries neither `MERGE_HEAD` nor a merge
 * commit, and Sandcastle's own merge back into the checkout is refused
 * mid-merge, which is how the run on #463 stopped.
 */
describe("concludingMerge: the merge in progress, through the agent's sandbox", () => {
  let scratch: string;
  let repo: string;
  let head: string;
  let base: string;

  const git = (dir: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT }).trim();
  const SUBJECT = "Merge remote-tracking branch 'origin/main' into feat";
  const BRANCH = "sandcastle/update-branch-pr-1/merge";

  /** A checkout as `update-branch:prepare` leaves one: `feat` mid-merge with `origin/main`, `f` conflicted, `g` added. */
  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "concluding-merge-")));
    repo = path.join(scratch, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "--quiet", "--initial-branch=main");
    git(repo, "config", "user.name", "loop");
    git(repo, "config", "user.email", "loop@example.com");
    fs.writeFileSync(path.join(repo, "f"), "a\n");
    git(repo, "add", "f");
    git(repo, "commit", "--quiet", "-m", "base");
    git(repo, "checkout", "--quiet", "-b", "feat");
    fs.writeFileSync(path.join(repo, "f"), "feat\n");
    git(repo, "commit", "--quiet", "-am", "feat");
    git(repo, "checkout", "--quiet", "main");
    fs.writeFileSync(path.join(repo, "f"), "main\n");
    fs.writeFileSync(path.join(repo, "g"), "g\n");
    git(repo, "add", "f", "g");
    git(repo, "commit", "--quiet", "-m", "main");
    git(repo, "update-ref", "refs/remotes/origin/main", "main");
    git(repo, "checkout", "--quiet", "feat");
    spawnSync("git", ["merge", "--no-edit", "origin/main"], { cwd: repo, timeout: SUBPROCESS_TIMEOUT });
    // What the setup leaves outside git, which the carry hook brings in.
    fs.mkdirSync(path.join(repo, "node_modules"));
    fs.writeFileSync(path.join(repo, "node_modules", "dep.js"), "");
    head = git(repo, "rev-parse", "HEAD");
    base = git(repo, "rev-parse", "MERGE_HEAD");
    expect(git(repo, "diff", "--name-only", "--diff-filter=U")).toBe("f");
  });
  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const isolated = (): AgentSandbox => ({
    sandbox: bwrap({ roBinds: [], path: "/usr/bin:/bin", proxy: "http://127.0.0.1:9", repoDir: repo, homeDir: scratch }),
    hooks: CARRY_HOOKS,
  });

  /** The merge `conclude` should leave: on `feat`, the head and the base its parents, committed, nothing in progress. */
  const expectMerged = (resolved: string, body: string): void => {
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat");
    expect(git(repo, "log", "-1", "--format=%P").split(" ")).toEqual([head, base]);
    expect(git(repo, "show", "HEAD:f")).toBe(resolved);
    expect(git(repo, "show", "HEAD:g")).toBe("g");
    expect(git(repo, "log", "-1", "--format=%B")).toBe(`${SUBJECT}\n\n${body}`);
    expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(false);
    expect(git(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(git(repo, "branch", "--list", BRANCH)).toBe("");
    expect(fs.existsSync(path.join(repo, "node_modules", "dep.js"))).toBe(true);
  };

  it("is the sandbox's own options with no sandbox, where the agent concludes the merge in the checkout", () => {
    const chosen = agentSandbox({
      AGENT_SANDBOX: "none",
      AGENT_SANDBOX_RO_BINDS: "",
      AGENT_SANDBOX_PATH: SANDBOX.AGENT_SANDBOX_PATH.default,
      AGENT_SANDBOX_PROXY: "",
    });
    const merge = concludingMerge(chosen, repo, "update-branch-pr-1");
    expect(merge.options).toBe(chosen);
    merge.conclude();
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(true);
  });

  it("gives an isolated sandbox's agent a branch of its own at the head, so nothing is merged into the checkout mid-merge", () => {
    const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
    expect(merge.options.branchStrategy).toEqual({ type: "branch", branch: BRANCH });
    expect(git(repo, "rev-parse", BRANCH)).toBe(head);
    expect(merge.options.hooks?.sandbox?.onSandboxReady).toHaveLength(1);
  });

  describe("its hook, in a copy cloned as Sandcastle clones one", () => {
    /** Sandcastle's sync-in: a worktree on the branch, bundled with every ref and cloned, the branch checked out. */
    const copy = (branch: string): { readonly dir: string; readonly carry: string } => {
      const worktree = path.join(scratch, "worktree");
      git(repo, "worktree", "add", "--quiet", worktree, branch);
      git(worktree, "bundle", "create", "--quiet", path.join(scratch, "repo.bundle"), "--all");
      const dir = path.join(scratch, "copy");
      git(scratch, "clone", "--quiet", path.join(scratch, "repo.bundle"), dir);
      git(dir, "checkout", "--quiet", branch);
      // Sandcastle copies the host's identity in before the hooks run, and the squash needs one.
      git(dir, "config", "user.name", "loop");
      git(dir, "config", "user.email", "loop@example.com");
      git(repo, "worktree", "remove", worktree);
      const carry = path.join(scratch, "carry");
      fs.mkdirSync(path.join(carry, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(carry, "node_modules", "dep.js"), "");
      return { dir, carry };
    };
    const runHook = (merge: ReturnType<typeof concludingMerge>, at: { readonly dir: string; readonly carry: string }) => {
      const [hook] = merge.options.hooks?.sandbox?.onSandboxReady ?? [];
      return spawnSync("sh", ["-c", hook!.command.split("/home/agent/.carry").join(at.carry)], {
        cwd: at.dir,
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT,
      });
    };

    it("puts the copy mid-merge as a squash: the same conflicts staged, the carried paths beside them, and no MERGE_HEAD", () => {
      const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
      const at = copy(BRANCH);
      expect(git(at.dir, "status", "--porcelain")).toBe("");
      expect(runHook(merge, at).status).toBe(0);
      expect(git(at.dir, "diff", "--name-only", "--diff-filter=U")).toBe("f");
      expect(git(at.dir, "diff", "--cached", "--name-only", "--diff-filter=A")).toBe("g");
      expect(fs.existsSync(path.join(at.dir, ".git", "MERGE_HEAD"))).toBe(false);
      expect(fs.existsSync(path.join(at.dir, "node_modules", "dep.js"))).toBe(true);
    });

    it("leaves a copy that is not at the head as it is: the extraction pass's, at the agent's commit", () => {
      const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
      const worktree = path.join(scratch, "agent");
      git(repo, "worktree", "add", "--quiet", worktree, BRANCH);
      fs.writeFileSync(path.join(worktree, "f"), "resolved\n");
      git(worktree, "commit", "--quiet", "-am", "resolved");
      git(repo, "worktree", "remove", worktree);
      const at = copy(BRANCH);
      expect(runHook(merge, at).status).toBe(0);
      expect(git(at.dir, "status", "--porcelain", "--untracked-files=no")).toBe("");
    });
  });

  describe("concluding, once Sandcastle has left the agent's commits on its branch", () => {
    /** Sandcastle's copy-out: the agent's commit applied on its branch in a worktree it then removes. */
    const agentCommits = (resolved: string, message: readonly string[]): void => {
      const worktree = path.join(scratch, "agent");
      git(repo, "worktree", "add", "--quiet", worktree, BRANCH);
      fs.writeFileSync(path.join(worktree, "f"), resolved);
      fs.writeFileSync(path.join(worktree, "g"), "g\n");
      git(worktree, "add", "f", "g");
      git(worktree, "commit", "--quiet", ...message.flatMap((m) => ["-m", m]));
      git(repo, "worktree", "remove", worktree);
    };

    it("makes the merge in the checkout: the head and the base its parents, the agent's tree, git's subject and the agent's body", () => {
      const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
      agentCommits("resolved\n", ["Squashed commit of the following:", "Kept both: feat's wording, main's line."]);
      merge.conclude();
      expectMerged("resolved", "Kept both: feat's wording, main's line.");
    });

    it("refuses where the agent committed nothing, leaving the checkout mid-merge", () => {
      const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
      expect(() => merge.conclude()).toThrow("The agent finished without committing its resolution, so nothing was pushed.");
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
      expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(true);
    });

    it("refuses where Sandcastle kept its worktree, a copy-out that did not finish", () => {
      const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
      const kept = path.join(scratch, "kept");
      git(repo, "worktree", "add", "--quiet", kept, BRANCH);
      fs.writeFileSync(path.join(kept, "f"), "half\n");
      git(kept, "commit", "--quiet", "-am", "half");
      expect(() => merge.conclude()).toThrow(
        `The agent's work didn't come out of its sandbox whole (its copy is kept at \`${kept}\`), so nothing was pushed.`,
      );
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    });
  });

  /** Whether bubblewrap runs here with a network of its own, as `tests/engine/bwrap.test.ts` asks. */
  const bwrapRuns = (): boolean =>
    spawnSync("bwrap", ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "true"], { timeout: SUBPROCESS_TIMEOUT }).status === 0;

  describe.skipIf(!bwrapRuns())("through Sandcastle and a real bwrap sandbox (skipped where bwrap cannot run)", () => {
    /** An agent that is a shell command, run where the agent would be. */
    const agent = (command: string): sandcastle.AgentProvider => ({
      name: "shell",
      env: {},
      captureSessions: false,
      buildPrintCommand: () => ({ command }),
      parseStreamLine: (line) => [{ type: "text", text: line }],
    });
    const pass = (options: ReturnType<typeof concludingMerge>["options"], command: string) =>
      sandcastle.run({
        ...options,
        agent: agent(command),
        cwd: repo,
        prompt: "Resolve the conflicts and commit the merge.",
        maxIterations: 1,
        name: "update-branch-pr-1",
        logging: { type: "file", path: path.join(scratch, "sandcastle.log") },
      });
    /** The agent: finds the conflict and the carried install, with no `MERGE_HEAD`, resolves it and commits. */
    const RESOLVE = [
      `test "$(git diff --name-only --diff-filter=U)" = f`,
      `test ! -e "$(git rev-parse --git-path MERGE_HEAD)"`,
      "test -e node_modules/dep.js",
      "printf 'resolved\\n' > f",
      "git add f",
      "git commit --quiet -m 'Merge it' -m 'Took both sides.'",
    ].join(" && ");

    it("used to stop where #463's run did: Sandcastle's merge back into the checkout, refused mid-merge and aborted", async () => {
      await expect(pass({ ...isolated() }, "printf 'resolved\\n' > f && git commit --quiet -am resolve")).rejects.toThrow(
        /^Merge of 'sandcastle\/update-branch-pr-1\/[^']+' onto 'feat' failed and was aborted, so 'feat' is unchanged\./,
      );
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    });

    it("refuses an agent's commit of a symlink leading out of the worktree (Sandcastle's SyncOutPathError), in a sentence a runner can post, leaving its branch at the head", async () => {
      const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
      await expect(pass(merge.options, `${RESOLVE} && ln -s /etc/passwd leak && git add leak && git commit --quiet -m leak`)).rejects.toThrow(
        'Refusing to sync "leak" out of the sandbox: it is a symlink to /etc/passwd',
      );
      expect(git(repo, "rev-parse", BRANCH)).toBe(head);
      expect(fs.existsSync(path.join(repo, "leak"))).toBe(false);
    });

    it("runs none of the checkout's own git hooks on the host as Sandcastle brings the agent's commits back", async () => {
      const ran = path.join(scratch, "hook-ran");
      for (const hook of ["post-checkout", "applypatch-msg", "pre-applypatch", "post-applypatch", "post-commit"]) {
        const file = path.join(repo, ".git", "hooks", hook);
        fs.writeFileSync(file, `#!/bin/sh\necho ${hook} >> '${ran}'\n`);
        fs.chmodSync(file, 0o755);
      }
      const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
      await pass(merge.options, RESOLVE);
      expect(git(repo, "rev-parse", BRANCH)).not.toBe(head);
      expect(fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "").toBe("");
    });

    it("hands the agent the conflicts and leaves the checkout on the merge, across both of a runner's passes", async () => {
      const merge = concludingMerge(isolated(), repo, "update-branch-pr-1");
      await pass(merge.options, RESOLVE);
      // The extraction pass: a copy at the agent's commit, with nothing to resolve.
      await pass(merge.options, `test -z "$(git status --porcelain --untracked-files=no)" && test "$(cat f)" = resolved`);
      merge.conclude();
      expectMerged("resolved", "Took both sides.");
    });
  });
});

describe("checkCopyOut: whether the agent's commits came out of an isolated sandbox whole (#1003)", () => {
  let scratch: string;
  let repo: string;
  let since: string;
  /** The ref a refused run's conclude saves its commits on, as the runners pass `RESCUE_REF`. */
  const RESCUE = "refs/agent-rescue/fix-1";

  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT }).trim();
  const commit = (file: string, text: string, message: string): void => {
    fs.writeFileSync(path.join(repo, file), text);
    git("add", file);
    git("commit", "--quiet", "-m", message);
  };
  const isolated = (): AgentSandbox => ({
    sandbox: bwrap({ roBinds: [], path: "/usr/bin:/bin", proxy: "http://127.0.0.1:9", repoDir: repo, homeDir: scratch }),
    hooks: CARRY_HOOKS,
  });
  const none = (): AgentSandbox =>
    agentSandbox({ AGENT_SANDBOX: "none", AGENT_SANDBOX_RO_BINDS: "", AGENT_SANDBOX_PATH: SANDBOX.AGENT_SANDBOX_PATH.default, AGENT_SANDBOX_PROXY: "" });

  /** `feat` cut from `main`, with a commit of its own; `main` moved on since, conflicting in `f` and adding `g`. */
  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "copy-out-")));
    repo = path.join(scratch, "repo");
    fs.mkdirSync(repo);
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.name", "loop");
    git("config", "user.email", "loop@example.com");
    commit("f", "a\n", "base");
    git("checkout", "--quiet", "-b", "feat");
    commit("f", "feat\n", "feat");
    git("checkout", "--quiet", "main");
    commit("f", "main\n", "main changes f");
    commit("g", "g\n", "main adds g");
    git("checkout", "--quiet", "feat");
    since = git("rev-parse", "HEAD");
  });
  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /**
   * What Sandcastle's copy-out does with an agent that merged the base: the
   * merge left out of `git format-patch`, the base's commits written in its
   * place, and `git am --3way` on the checkout.
   */
  const copyOut = (agent: (copy: string) => void): number => {
    const copy = path.join(scratch, "copy");
    execFileSync("git", ["clone", "--quiet", repo, copy], { timeout: SUBPROCESS_TIMEOUT });
    execFileSync("git", ["checkout", "--quiet", "feat"], { cwd: copy, timeout: SUBPROCESS_TIMEOUT });
    execFileSync("git", ["config", "user.name", "agent"], { cwd: copy });
    execFileSync("git", ["config", "user.email", "agent@example.com"], { cwd: copy });
    agent(copy);
    const patches = path.join(repo, ".sandcastle", "patches", "20261213-170500");
    fs.mkdirSync(patches, { recursive: true });
    execFileSync("git", ["format-patch", `${since}..HEAD`, "-o", patches], { cwd: copy, timeout: SUBPROCESS_TIMEOUT });
    const files = fs.readdirSync(patches).map((name) => path.join(patches, name));
    const am = spawnSync("git", ["am", "--3way", ...files], { cwd: repo, timeout: SUBPROCESS_TIMEOUT });
    if (am.status === 0) fs.rmSync(path.join(repo, ".sandcastle"), { recursive: true, force: true });
    return am.status ?? -1;
  };
  const inCopy = (copy: string, ...args: string[]): void => {
    spawnSync("git", args, { cwd: copy, timeout: SUBPROCESS_TIMEOUT });
  };

  it("throws where the copy-out stopped mid-`am`, its patches left behind: nothing came out, so nothing was pushed or posted", () => {
    const status = copyOut((copy) => {
      inCopy(copy, "merge", "--no-edit", "origin/main");
      fs.writeFileSync(path.join(copy, "f"), "feat and main\n");
      inCopy(copy, "commit", "--quiet", "-am", "Merge main");
      fs.writeFileSync(path.join(copy, "h"), "fix\n");
      inCopy(copy, "add", "h");
      inCopy(copy, "commit", "--quiet", "-m", "fix");
    });
    expect(status).not.toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(since);
    expect(() => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true })).toThrow(
      "The agent's commits didn't come out of its sandbox, so nothing was pushed or posted as done,",
    );
  });

  it("throws where only Sandcastle's patch directory is left, with no `am` in progress", () => {
    fs.mkdirSync(path.join(repo, ".sandcastle", "patches", "20261213-170500"), { recursive: true });
    expect(() => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true })).toThrow("didn't come out of its sandbox");
  });

  it("throws, naming agent:update-branch, where a new commit repeats one the base already has: a merge replayed as copies", () => {
    commit("g", "g\n", "main adds g");
    commit("h", "fix\n", "fix");
    expect(() => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true })).toThrow(
      "A merge with `main` didn't survive the agent's sandbox: commit `",
    );
    expect(() => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true })).toThrow("`agent:update-branch`");
  });

  it("passes ordinary new commits, and none", () => {
    checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true });
    commit("h", "fix\n", "fix");
    commit("i", "test\n", "test");
    checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true });
  });

  it("passes with no sandbox, where there is no copy-out: the agent's own merge of the base is a merge", () => {
    spawnSync("git", ["merge", "--no-edit", "main"], { cwd: repo, timeout: SUBPROCESS_TIMEOUT });
    fs.writeFileSync(path.join(repo, "f"), "feat and main\n");
    git("commit", "--quiet", "-am", "Merge main");
    fs.mkdirSync(path.join(repo, ".sandcastle", "patches", "x"), { recursive: true });
    checkCopyOut(none(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true });
  });

  /**
   * What `fix:conclude` saves of a run `checkCopyOut` refused over copies,
   * fetched back by the next run and fast-forwarded onto (#303): the run's own
   * commit, then a copy of the base's that applied, as `git am` leaves one.
   */
  const rescueOfCopies = (): string => {
    commit("h", "fix\n", "fix");
    git("cherry-pick", "main");
    expect(() => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true })).toThrow("repeats a change `main` already has");
    git("update-ref", "refs/rescue/fix-1", "HEAD");
    git("reset", "--quiet", "--hard", since);
    git("merge", "--ff-only", "--quiet", "refs/rescue/fix-1");
    return "refs/agent-rescue/fix-1";
  };

  it("checkResumedRescue throws, before the agent runs, where a resumed rescue holds the copies an earlier run was refused over", () => {
    const rescue = rescueOfCopies();
    expect(() => checkResumedRescue(repo, { since, base: "main", rescue, pullRequest: true })).toThrow(
      "The commits an earlier run saved on `refs/agent-rescue/fix-1` hold a merge with `main` that didn't survive its sandbox: commit `",
    );
    expect(() => checkResumedRescue(repo, { since, base: "main", rescue, pullRequest: true })).toThrow("`agent:update-branch`");
    expect(() => checkResumedRescue(repo, { since, base: "main", rescue, pullRequest: true })).toThrow("`git push origin :refs/agent-rescue/fix-1`");
  });

  it("checkResumedRescue passes a rescue of ordinary commits, a rescue with a real merge of the base, and none", () => {
    const rescue = "refs/agent-rescue/fix-1";
    checkResumedRescue(repo, { since, base: "main", rescue, pullRequest: true });
    commit("h", "fix\n", "fix");
    checkResumedRescue(repo, { since, base: "main", rescue, pullRequest: true });
    spawnSync("git", ["merge", "--no-edit", "main"], { cwd: repo, timeout: SUBPROCESS_TIMEOUT });
    fs.writeFileSync(path.join(repo, "f"), "feat and main\n");
    git("commit", "--quiet", "-am", "Merge main");
    checkResumedRescue(repo, { since, base: "main", rescue, pullRequest: true });
  });

  it("names agent:update-branch as the next step where the copy-out did not finish, and no path in the runner's checkout", () => {
    fs.mkdirSync(path.join(repo, ".sandcastle", "patches", "20261213-170500"), { recursive: true });
    expect(() => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true })).toThrow(
      "that conflict is `agent:update-branch`'s to resolve, so run it on the pull request, then add this label again.",
    );
    expect(() => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true })).not.toThrow(".sandcastle");
  });

  /**
   * `implement` has no pull request for `agent:update-branch` to run on, and
   * `implement-prd`'s run merges the base in itself before its agent starts:
   * each of the three refusals names a step that exists there instead.
   */
  describe("with no pull request to run agent:update-branch on", () => {
    const noUpdateBranch = (run: () => void, next: string): void => {
      expect(run).toThrow(next);
      expect(run).not.toThrow("agent:update-branch");
      expect(run).not.toThrow("pull request");
    };

    it("an unfinished copy-out names adding the label again, and no merge as its cause", () => {
      fs.mkdirSync(path.join(repo, ".sandcastle", "patches", "20261213-170500"), { recursive: true });
      const run = (): void => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: false });
      noUpdateBranch(run, "The agent's commits didn't come out of its sandbox, so nothing was pushed or posted as done, and they are lost with the runner. Add this label again to run it afresh.");
      expect(run).not.toThrow("merge");
    });

    it("copies of the base's commits name deleting the rescue, then adding the label again (#1017)", () => {
      commit("g", "g\n", "main adds g");
      noUpdateBranch(
        () => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: false }),
        "Delete the rescue with `git push origin :refs/agent-rescue/fix-1`, then add this label again to run it afresh, without merging `main` in.",
      );
    });

    it("a resumed rescue of copies names deleting the rescue", () => {
      const rescue = rescueOfCopies();
      noUpdateBranch(
        () => checkResumedRescue(repo, { since, base: "main", rescue, pullRequest: false }),
        "Delete the rescue with `git push origin :refs/agent-rescue/fix-1`, then add this label again.",
      );
    });
  });

  /** Whether bubblewrap runs here with a network of its own, as `tests/engine/bwrap.test.ts` asks. */
  const bwrapRuns = (): boolean =>
    spawnSync("bwrap", ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "true"], { timeout: SUBPROCESS_TIMEOUT }).status === 0;

  /**
   * Sandcastle's default strategy, as the runners take it: the copy-out runs
   * in a working copy of its own under `.sandcastle/worktrees/`, so a failed
   * `am` leaves its state there, in that working copy's git directory and
   * patch directory, and not in the checkout's.
   */
  describe.skipIf(!bwrapRuns())("through Sandcastle's default strategy and a real bwrap sandbox (skipped where bwrap cannot run)", () => {
    const agent = (command: string): sandcastle.AgentProvider => ({
      name: "shell",
      env: {},
      captureSessions: false,
      buildPrintCommand: () => ({ command }),
      parseStreamLine: (line) => [{ type: "text", text: line }],
    });

    it("throws where the agent's conflicting merge of origin/main, resolved and followed by a fix, did not come out", async () => {
      git("update-ref", "refs/remotes/origin/main", "main");
      const work = [
        "git config user.name agent",
        "git config user.email agent@example.com",
        "{ git merge --no-edit origin/main || true; }",
        `test "$(git diff --name-only --diff-filter=U)" = f`,
        "printf 'feat and main\\n' > f",
        "git add f",
        "git commit --quiet --no-edit",
        "printf 'fix\\n' > h",
        "git add h",
        "git commit --quiet -m fix",
      ].join(" && ");
      await sandcastle
        .run({
          ...isolated(),
          agent: agent(work),
          cwd: repo,
          prompt: "Merge origin/main and fix.",
          maxIterations: 1,
          name: "fix-pr-1",
          logging: { type: "file", path: path.join(scratch, "sandcastle.log") },
        })
        .catch(() => undefined);
      expect(git("rev-list", "--count", `${since}..HEAD`)).toBe("0");
      const check = (): void => checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true });
      expect(check).toThrow("The agent's commits didn't come out of its sandbox, so nothing was pushed or posted as done,");

      // Each of what Sandcastle left there is refused on its own.
      const [copy = ""] = git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ") && line.includes(`${path.sep}.sandcastle${path.sep}worktrees${path.sep}`))
        .map((line) => line.slice("worktree ".length));
      const kept = path.join(copy, ".sandcastle", "patches");
      const saved = path.join(scratch, "patches");
      fs.renameSync(kept, saved);
      expect(check).toThrow("didn't come out of its sandbox");
      spawnSync("git", ["am", "--abort"], { cwd: copy, timeout: SUBPROCESS_TIMEOUT });
      check();
      fs.renameSync(saved, kept);
      expect(check).toThrow("didn't come out of its sandbox");
    });

    it("passes where the agent's commits came out and Sandcastle kept its working copy only for a file left uncommitted", async () => {
      const work = [
        "git config user.name agent",
        "git config user.email agent@example.com",
        "printf 'fix\\n' > h",
        "git add h",
        "git commit --quiet -m fix",
        "echo scratch > notes",
      ].join(" && ");
      await sandcastle.run({
        ...isolated(),
        agent: agent(work),
        cwd: repo,
        prompt: "Fix.",
        maxIterations: 1,
        name: "fix-pr-1",
        logging: { type: "file", path: path.join(scratch, "sandcastle.log") },
      });
      expect(git("log", "-1", "--format=%s")).toBe("fix");
      expect(git("worktree", "list", "--porcelain")).toContain(`${path.sep}.sandcastle${path.sep}worktrees${path.sep}`);
      checkCopyOut(isolated(), repo, { since, base: "main", rescue: RESCUE, pullRequest: true });
    });
  });
});

/**
 * Each runner that takes Sandcastle's default copy-out runs the check after
 * the agent's last pass and before any hand-over file that reports work,
 * asserted over the source: importing a runner starts a run. The check throws
 * inside the runner's `try`, whose `catch` is `fail()`, so what follows it is
 * never written.
 */
describe("the runners with Sandcastle's default copy-out run checkCopyOut before reporting work (#1003)", () => {
  const order = (file: string, ...marks: string[]): number[] => {
    const source = fs.readFileSync(file, "utf8");
    return marks.map((mark) => {
      expect(source, `${file}: ${mark}`).toContain(mark);
      return source.indexOf(mark);
    });
  };
  const sorted = (positions: number[]): void => expect([...positions].sort((a, b) => a - b)).toEqual(positions);

  it("fix: after its passes, before the thread and conversation outcomes are written", () => {
    sorted(
      order(
        "fix/fix.ts",
        "try {",
        "const before = ",
        "await runWithExtraction(",
        "checkCopyOut(SANDBOX, process.cwd(), { since: before, base: INPUTS.BASE_REF, rescue: RESCUE_REF, pullRequest: true });",
        'writeJson("thread_outcomes.json"',
        'writeJson("conversation_outcomes.json"',
        "} catch (error) {\n  fail(",
      ),
    );
  });

  for (const [file, pass, base, pullRequest] of [
    ["fix/fix.ts", "await runWithExtraction(", "INPUTS.BASE_REF", true],
    ["implement/implement.ts", "sandcastle.run(", "BASE_REF", false],
    ["implement-prd/implement-prd.ts", "sandcastle.run(", "BASE_REF", false],
  ] as const) {
    it(`${file}: refuses a resumed rescue of copies after resuming, before the agent's first pass`, () => {
      sorted(
        order(
          file,
          "try {",
          "const before = ",
          "resumeFromRescue(RESCUE_REF)",
          `checkResumedRescue(process.cwd(), { since: before, base: ${base}, rescue: RESCUE_REF, pullRequest: ${pullRequest} });`,
          pass,
          "} catch (error) {\n  fail(",
        ),
      );
    });
  }

  for (const file of ["implement/implement.ts", "implement-prd/implement-prd.ts"]) {
    it(`${file}: after its pass, before the commits are read`, () => {
      sorted(
        order(
          file,
          "try {",
          "const before = ",
          "sandcastle.run(",
          "checkCopyOut(SANDBOX, process.cwd(), { since: before, base: BASE_REF, rescue: RESCUE_REF, pullRequest: false });",
          "staleReason(result.stdout)",
          "rev-list",
          "} catch (error) {\n  fail(",
        ),
      );
    });
  }
});

/**
 * The usage ledger (#637), through Sandcastle with no sandbox and Claude
 * Code's own provider, whose command prints a recorded stream rather than
 * starting the agent. The transcript is where Claude Code keeps it, under a
 * home directory of the test's own.
 */
describe("usageLedger: what each pass of the agent spent, however it ended", () => {
  const FIXTURES = path.resolve("tests", "fixtures", "usage");
  const SESSION = "5f1c2a9e-3b7d-4c11-9a0e-2d6f8b4e7a10";
  let scratch: string;
  let repo: string;
  let transcript: string;
  let written: RunUsage[];
  let logged: MockInstance<typeof console.log>;

  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT });

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usage-ledger-")));
    repo = path.join(scratch, "repo");
    fs.mkdirSync(repo);
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.name", "loop");
    git("config", "user.email", "loop@example.com");
    git("commit", "--quiet", "--allow-empty", "-m", "base");
    vi.stubEnv("HOME", path.join(scratch, "home"));
    transcript = path.join(scratch, "home", ".claude", "projects", "-work-repo", `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    written = [];
    logged = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logged.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /** Claude Code's provider, printing the recorded `stream` where it would start the agent. */
  const agent = (stream: string): sandcastle.AgentProvider => ({
    ...sandcastle.claudeCode("claude-opus-5-5"),
    buildPrintCommand: () => ({ command: `cat '${path.join(FIXTURES, stream)}'` }),
  });
  const start = (watched: sandcastle.AgentProvider) =>
    sandcastle.run({
      agent: watched,
      sandbox: noSandbox(),
      cwd: repo,
      prompt: "Implement the issue.",
      maxIterations: 1,
      logging: { type: "file", path: path.join(scratch, "sandcastle.log") },
    });
  /** The recorded session as it stood when the work pass ended: everything before the extraction's prompt. */
  const workTranscript = (): string => {
    const all = fs.readFileSync(path.join(FIXTURES, "session.jsonl"), "utf8").split("\n");
    return all.slice(0, all.findIndex((line) => line.includes("Emit the output block."))).join("\n");
  };

  it("records each pass from its transcript and its result event, and the run's result is Sandcastle's", async () => {
    const ledger = usageLedger((usage) => written.push(usage));
    fs.writeFileSync(transcript, workTranscript());
    // A subagent's transcript, beside the session's: the result event's haiku figures are its.
    const subagents = path.join(path.dirname(transcript), SESSION, "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, "subagents", "agent-a1b2c3.jsonl"), path.join(subagents, "agent-a1b2c3.jsonl"));

    const result = await ledger.pass("work", agent("work-stream.jsonl"), start);
    expect(result.iterations[0]?.sessionId).toBe(SESSION);
    expect(written.at(-1)?.passes).toEqual([
      {
        pass: "work",
        available: true,
        turns: 3,
        models: ["claude-opus-5-5", "claude-haiku-4-5-20251001"],
        // The subagent's 50 with the session's 4, as the result event's output counts both.
        inputTokens: 4 + 50,
        cacheReadTokens: 5000,
        cacheWrite5mTokens: 300,
        cacheWrite1hTokens: 5000,
        // The result event's, not the transcripts' placeholders (2, 1 and 1).
        outputTokens: 987,
        costUsd: 0.4321,
      },
    ]);

    fs.copyFileSync(path.join(FIXTURES, "session.jsonl"), transcript);
    await ledger.pass("extract", agent("extract-stream.jsonl"), start);
    const usage = written.at(-1);
    expect(usage?.effort).toBe("default");
    expect(usage?.passes[1]).toEqual({
      pass: "extract",
      available: true,
      turns: 1,
      models: ["claude-opus-5-5"],
      inputTokens: 2,
      cacheReadTokens: 5300,
      cacheWrite5mTokens: 120,
      cacheWrite1hTokens: 0,
      outputTokens: 55,
      costUsd: null,
    });
    expect(usage?.summary).toMatch(/^Agent usage \(effort default\): work: 3 turns .*output 987, about \$0\.43; extract: 1 turn .*output 55, cost unavailable\.$/);
    expect(logged).toHaveBeenCalledWith(usage?.summary);
  });

  it("reads the effort off the command the agent is started with", async () => {
    const ledger = usageLedger((usage) => written.push(usage));
    fs.writeFileSync(transcript, workTranscript());
    // Claude Code's command with an effort set, behind the recording's.
    const real = sandcastle.claudeCode("claude-opus-5-5", { effort: "high" });
    const effortful: sandcastle.AgentProvider = {
      ...agent("work-stream.jsonl"),
      buildPrintCommand: (options) => ({ command: `cat '${path.join(FIXTURES, "work-stream.jsonl")}' # ${real.buildPrintCommand(options).command}` }),
    };

    await ledger.pass("work", effortful, start);
    expect(written.at(-1)?.effort).toBe("high");
  });

  it("writes usage unavailable where the transcript cannot be read, and the run ends as it would have", async () => {
    const ledger = usageLedger((usage) => written.push(usage));

    const result = await ledger.pass("work", agent("work-stream.jsonl"), start);
    expect(result.iterations[0]?.sessionId).toBe(SESSION);
    expect(written.at(-1)?.passes).toEqual([{ pass: "work", available: false, reason: `no transcript of session ${SESSION} was found` }]);
    expect(written.at(-1)?.summary).toMatch(/^Agent usage unavailable: work: usage unavailable \(/);

    // The pass resuming that session cannot be told apart from it, so it is not counted as its own.
    fs.copyFileSync(path.join(FIXTURES, "session.jsonl"), transcript);
    await ledger.pass("extract", agent("extract-stream.jsonl"), start);
    expect(written.at(-1)?.passes[1]).toEqual({ pass: "extract", available: false, reason: `an earlier pass in session ${SESSION} could not be read` });
  });

  it("writes usage unavailable where the transcript holds nothing to count", async () => {
    const ledger = usageLedger((usage) => written.push(usage));
    fs.writeFileSync(transcript, "not json\n");

    await ledger.pass("work", agent("work-stream.jsonl"), start);
    expect(written.at(-1)?.passes).toEqual([{ pass: "work", available: false, reason: "the transcript holds no assistant message for this pass" }]);
  });

  it("records a pass that threw, and throws what it threw; a write that fails fails nothing", async () => {
    const ledger = usageLedger(() => {
      throw new Error("disk full");
    });
    fs.writeFileSync(transcript, workTranscript());
    const failing = (watched: sandcastle.AgentProvider) =>
      start(watched).then(() => {
        throw new Error("The agent finished without making any changes.");
      });

    await expect(ledger.pass("work", agent("work-stream.jsonl"), failing)).rejects.toThrow("The agent finished without making any changes.");
    expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^Agent usage \(effort default\): work: 2 turns/));
    expect(logged).toHaveBeenCalledWith("::warning::The agent's usage was not written: disk full");
  });
});
