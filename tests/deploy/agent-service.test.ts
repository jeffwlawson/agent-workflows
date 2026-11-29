import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SUBPROCESS_TIMEOUT } from "../../vitest.config.js";
import { copyDeployTree } from "./tree.js";

/**
 * `deploy/agent-service.sh`, the service host's front door (ADR 0011, ADR
 * 0013), and the Unraid adapter behind it, run in a scratch copy of the deploy
 * tree. `id` answers root, and `docker` answers `inspect` from
 * `FAKE_CONTAINER` and `exec` and `run` with a check-update's lines and
 * `FAKE_CODE`, as the package's subcommand would. Every stub call is logged to
 * `calls`. The dispatcher's `service.env` holds the App's key path and the
 * shared secret, and nothing the front door prints or runs may carry them.
 */

const SECRET = "the-shared-secret-0123456789";
const CLI = "/app/pkg/node_modules/@jeffwlawson/agent-workflows/dist/cli.js";
const SUBCOMMANDS = ["check-update", "upgrade", "check", "status", "fleet-check", "install"] as const;

const STUBS: Record<string, string> = {
  id: `echo "\${FAKE_UID:-0}"`,
  docker: `
case "$1" in
  inspect)
    case "\${FAKE_CONTAINER:-running}" in
      running) echo "running" ;;
      exited) echo "exited" ;;
      *) echo "Error: No such object: $4" >&2; exit 1 ;;
    esac ;;
  exec | run)
    echo '{"installedVersion":"1.2.2","latestVersion":"1.2.3","status":"clean-update"}'
    echo "agent-workflows 1.2.2: check-update" >&2
    exit "\${FAKE_CODE:-0}" ;;
  *) echo "docker: not expected: $*" >&2; exit 1 ;;
esac`,
};

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Setup {
  readonly conf?: readonly string[];
  /** No package installed in the dispatcher's appdata. */
  readonly fresh?: boolean;
}

const setUp = (setup: Setup = {}): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-agent-service-"));
  scratches.push(root);
  copyDeployTree(path.join(root, "svc"));
  fs.mkdirSync(path.join(root, "bin"));
  fs.writeFileSync(
    path.join(root, "svc", "agent-service.conf"),
    [`APPDATA=${root}/appdata`, "CONTAINER=the-dispatcher", ...(setup.conf ?? ["HOST_ADAPTER=unraid"]), ""].join("\n"),
  );
  fs.mkdirSync(path.join(root, "appdata", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(root, "appdata", "service.env"), `GITHUB_APP_PRIVATE_KEY_FILE=/app/app.pem\nWORKER_SECRET=${SECRET}\n`);
  if (setup.fresh !== true) {
    const cli = path.join(root, "appdata", "pkg", CLI.replace("/app/pkg/", ""));
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, "// the package's CLI\n");
  }
  for (const [name, body] of Object.entries(STUBS)) {
    const stub = path.join(root, "bin", name);
    fs.writeFileSync(stub, `#!/usr/bin/env bash\necho "${name} $*" >>"$FAKE/calls"\n${body}\n`);
    fs.chmodSync(stub, 0o755);
  }
  return root;
};

/** Replaces each of the Unraid adapter's scripts with one that says it ran, and with what. */
const standIn = (root: string): void => {
  for (const script of ["upgrade.sh", "upgrade-unraid.sh", "check-unraid.sh", "status.sh", "fleet-check.sh", "install-unraid.sh"]) {
    fs.writeFileSync(path.join(root, "svc", "host", "unraid", script), `#!/usr/bin/env bash\necho "ran host/unraid/${script} with [$*]"\nexit 3\n`);
  }
};

const run = (root: string, script: string, args: readonly string[] = [], env: Record<string, string> = {}) => {
  const result = spawnSync("bash", [path.join(root, "svc", script), ...args], {
    encoding: "utf8",
    input: "",
    timeout: SUBPROCESS_TIMEOUT,
    env: { PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`, FAKE: root, ...env },
  });
  if (result.error !== undefined) throw result.error;
  const log = path.join(root, "calls");
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}${result.stderr}`, calls };
};

describe("agent-service.sh, the front door", () => {
  it.each([
    ["an unknown subcommand", ["restart"], "has no subcommand 'restart'"],
    ["no subcommand", [], "needs a subcommand"],
  ])("refuses %s with 2 and its usage, running nothing", (_, args, said) => {
    const root = setUp();
    const { status, stdout, stderr, calls } = run(root, "agent-service.sh", args);

    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain(said);
    for (const subcommand of SUBCOMMANDS) expect(stderr).toContain(subcommand);
    expect(calls).toEqual([]);
  });

  it("prints its usage on stdout for --help, and exits 0", () => {
    const root = setUp();
    const { status, stdout } = run(root, "agent-service.sh", ["--help"]);

    expect(status).toBe(0);
    expect(stdout).toContain("agent-service.sh <subcommand>");
    for (const subcommand of SUBCOMMANDS) expect(stdout).toContain(subcommand);
  });

  it.each([
    ["upgrade", ["--now", "1.2.3"], "upgrade.sh"],
    ["check", [], "check-unraid.sh"],
    ["status", ["5"], "status.sh"],
    ["fleet-check", [], "fleet-check.sh"],
    ["install", ["1.2.3"], "install-unraid.sh"],
  ])("hands %s and its arguments to the Unraid adapter's script, with its exit code", (subcommand, args, script) => {
    const root = setUp();
    standIn(root);
    const { status, stdout } = run(root, "agent-service.sh", [subcommand, ...args]);

    expect(stdout).toBe(`ran host/unraid/${script} with [${args.join(" ")}]\n`);
    expect(status).toBe(3);
  });

  it("dispatches every subcommand through the adapter HOST_ADAPTER names", () => {
    const root = setUp({ conf: ["HOST_ADAPTER=other"] });
    fs.writeFileSync(
      path.join(root, "svc", "host", "other.sh"),
      ["# shellcheck shell=bash", ...SUBCOMMANDS.map((s) => `host_${s.replace("-", "_")}() { echo "other ${s} [$*]"; }`), ""].join("\n"),
    );
    for (const subcommand of SUBCOMMANDS) {
      const { status, stdout } = run(root, "agent-service.sh", [subcommand, "an-argument"]);

      expect(status, subcommand).toBe(0);
      expect(stdout).toBe(`other ${subcommand} [an-argument]\n`);
    }
  });

  it("refuses a HOST_ADAPTER with no adapter, naming the ones there are", () => {
    const root = setUp({ conf: ["HOST_ADAPTER=../box/install-box"] });
    const { status, stderr, calls } = run(root, "agent-service.sh", ["status"]);

    expect(status).toBe(2);
    expect(stderr).toContain("there is no host/../box/install-box.sh");
    expect(stderr).toContain("name one of unraid");
    expect(calls).toEqual([]);
  });

  it("refuses a subcommand the adapter does not have", () => {
    const root = setUp({ conf: ["HOST_ADAPTER=other"] });
    fs.writeFileSync(path.join(root, "svc", "host", "other.sh"), "# shellcheck shell=bash\nhost_status() { :; }\n");
    const { status, stderr } = run(root, "agent-service.sh", ["install", "1.2.3"]);

    expect(status).toBe(2);
    expect(stderr).toContain("The other adapter has no install.");
  });

  it.skipIf(fs.existsSync("/etc/unraid-version"))("refuses, changing nothing, on a host that is not Unraid with no HOST_ADAPTER", () => {
    const root = setUp({ conf: [] });
    const { status, stderr, calls } = run(root, "agent-service.sh", ["status"]);

    expect(status).toBe(2);
    expect(stderr).toContain(`set HOST_ADAPTER in ${root}/svc/agent-service.conf`);
    expect(calls).toEqual([]);
  });
});

describe("the Unraid compatibility shims (ADR 0013)", () => {
  it.each([
    ["upgrade.sh", ["1.2.3"], "upgrade.sh"],
    ["check-unraid.sh", [], "check-unraid.sh"],
    ["status.sh", ["7"], "status.sh"],
    ["fleet-check.sh", [], "fleet-check.sh"],
    ["install-unraid.sh", ["1.2.3"], "install-unraid.sh"],
    ["upgrade-unraid.sh", ["--restart", "1.2.3"], "upgrade-unraid.sh"],
  ])("unraid/%s forwards its arguments and exit code to the new layout, on any host", (shim, args, script) => {
    const root = setUp({ conf: [] });
    standIn(root);
    const { status, stdout } = run(root, path.join("unraid", shim), args);

    expect(stdout).toBe(`ran host/unraid/${script} with [${args.join(" ")}]\n`);
    expect(status).toBe(3);
  });

  it("finds agent-service.sh beside it as well, where the shims are copied up to the tree's top", () => {
    const root = setUp({ conf: [] });
    standIn(root);
    fs.copyFileSync(path.join(root, "svc", "unraid", "status.sh"), path.join(root, "svc", "status.sh"));
    fs.rmSync(path.join(root, "svc", "unraid"), { recursive: true });
    const { status, stdout } = run(root, "status.sh", ["7"]);

    expect(stdout).toBe("ran host/unraid/status.sh with [7]\n");
    expect(status).toBe(3);
  });

  it("refuses, naming the front door, where it is neither beside nor above it", () => {
    const root = setUp({ conf: [] });
    fs.rmSync(path.join(root, "svc", "agent-service.sh"));
    const { status, stderr } = run(root, path.join("unraid", "upgrade.sh"), ["1.2.3"]);

    expect(status).toBe(2);
    expect(stderr).toContain("upgrade.sh is a shim for agent-service.sh, which is neither beside it nor above it");
    expect(stderr).toContain("Nothing was changed.");
  });
});

describe("agent-service.sh check-update on Unraid", () => {
  it("runs the package's check-update in the dispatcher's container while it runs, passing --json and its answer through", () => {
    const root = setUp();
    const { status, stdout, stderr, calls } = run(root, "agent-service.sh", ["check-update", "--json"]);

    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ installedVersion: "1.2.2", latestVersion: "1.2.3", status: "clean-update" });
    expect(stderr).toBe("agent-workflows 1.2.2: check-update\n");
    expect(calls).toEqual(["id -u", "docker inspect -f {{.State.Status}} the-dispatcher", `docker exec the-dispatcher node ${CLI} check-update --json`]);
  });

  it.each([
    ["stopped", "exited", "exited"],
    ["not there", "missing", "not there"],
  ])("runs it in a throwaway container, the package mounted read-only and no settings in it, where the dispatcher's is %s", (_, container, said) => {
    const root = setUp();
    const { status, stdout, stderr, calls } = run(root, "agent-service.sh", ["check-update", "--json"], { FAKE_CONTAINER: container });

    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ status: "clean-update" });
    expect(stderr).toContain(`the-dispatcher is ${said}: checking in a throwaway node:24-alpine container instead.`);
    expect(calls.at(-1)).toBe(
      `docker run --rm --user 99:100 -w /tmp -e HOME=/tmp -v ${root}/appdata/pkg:/app/pkg:ro node:24-alpine node ${CLI} check-update --json`,
    );
    expect(calls.at(-1)).not.toContain("--env-file");
  });

  it("names the conf's PACKAGE_SOURCE to the check, in either container", () => {
    for (const container of ["running", "exited"]) {
      const root = setUp({ conf: ["HOST_ADAPTER=unraid", "PACKAGE_SOURCE=someone/fork"] });
      const { status, calls } = run(root, "agent-service.sh", ["check-update"], { FAKE_CONTAINER: container });

      expect(status).toBe(0);
      expect(calls.at(-1)).toMatch(/^docker (exec|run --rm .*) -e PACKAGE_SOURCE=someone\/fork /);
    }
  });

  it.each([1, 2])("exits with the check's own code, %i, so a failed check is not read as up to date", (code) => {
    const root = setUp();
    const { status } = run(root, "agent-service.sh", ["check-update"], { FAKE_CODE: String(code) });

    expect(status).toBe(code);
  });

  it("says it cannot check, with 1, where the dispatcher is stopped and no package is installed", () => {
    const root = setUp({ fresh: true });
    const { status, stderr, calls } = run(root, "agent-service.sh", ["check-update"], { FAKE_CONTAINER: "exited" });

    expect(status).toBe(1);
    expect(stderr).toContain(`Cannot check: the-dispatcher is exited, and no package is installed at ${root}/appdata/pkg/`);
    expect(calls.filter((call) => call.startsWith("docker run"))).toEqual([]);
  });

  it("refuses, with 2, where it is not run as root", () => {
    const root = setUp();
    const { status, stderr, calls } = run(root, "agent-service.sh", ["check-update"], { FAKE_UID: "1000" });

    expect(status).toBe(2);
    expect(stderr).toContain("Run this as root on Unraid");
    expect(calls.filter((call) => call.startsWith("docker"))).toEqual([]);
  });

  it("prints no secret and puts none on a command line", () => {
    for (const container of ["running", "exited"]) {
      const root = setUp();
      const { output, calls } = run(root, "agent-service.sh", ["check-update", "--json"], { FAKE_CONTAINER: container });

      for (const text of [output, ...calls]) {
        expect(text).not.toContain(SECRET);
        expect(text).not.toContain("app.pem");
        expect(text).not.toContain("service.env");
      }
    }
  });
});
