import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SUBPROCESS_TIMEOUT } from "../../vitest.config.js";

/**
 * `deploy/box/install-box.sh` and the operator's settings for every
 * repository on the box (#820): BOX_EXTRA_PACKAGES, EGRESS_PRESETS and
 * EGRESS_EXTRA_HOSTS.
 *
 * The script writes under /etc and /usr/local, so it cannot run whole here. A
 * refusal ends it before it changes anything, so the refusals run the script
 * as it stands. What it installs and writes is read from the script with the
 * sections between its checks and its packages (the terminal it asks secrets
 * at) and between its packages and tinyproxy taken out, and with tinyproxy's
 * folder moved into a scratch directory. `id`, `apt-get`, `chown` and
 * `systemctl` are stubs that log their argv to one calls file.
 */

const DEPLOY = path.join(import.meta.dirname, "..", "..", "deploy", "box");
const SCRIPT = fs.readFileSync(path.join(DEPLOY, "install-box.sh"), "utf8");

const STUBS: Record<string, string> = { id: "echo 0", "apt-get": "", chown: "", systemctl: "" };

/** The list install-box.sh writes, with HOST_IP at its default: v0.9.18's, and mise's version list (#822). */
const BASE_ALLOWLIST = [
  "^api\\.anthropic\\.com$",
  "^github\\.com$",
  "^api\\.github\\.com$",
  "^codeload\\.github\\.com$",
  "^objects\\.githubusercontent\\.com$",
  "^raw\\.githubusercontent\\.com$",
  "^release-assets\\.githubusercontent\\.com$",
  "^registry\\.npmjs\\.org$",
  "^mise-versions\\.jdx\\.dev$",
  "^192\\.168\\.250\\.1$",
];
const BASE_INSTALL = "apt-get install -y -qq bubblewrap tinyproxy nftables git curl ca-certificates xz-utils python3-venv";

const between = (text: string, from: string, to: string): [number, number] => {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  expect(start, from).toBeGreaterThan(-1);
  expect(end, to).toBeGreaterThan(start);
  return [start, end];
};

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const setUp = (conf: readonly string[]): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-install-box-"));
  scratches.push(root);
  for (const dir of ["box", "bin", "state"]) fs.mkdirSync(path.join(root, dir));
  for (const file of ["check-box.sh", "upgrade-box.sh", "runs.sh", "agent-box-ctl"]) fs.writeFileSync(path.join(root, "box", file), "exit 0\n");
  fs.writeFileSync(path.join(root, "box", "agent-service.conf"), ["PACKAGE_SOURCE=owner/repo", ...conf, ""].join("\n"));
  for (const [name, body] of Object.entries(STUBS)) {
    const stub = path.join(root, "bin", name);
    fs.writeFileSync(stub, `#!/usr/bin/env bash\necho "${name} $*" >>"$FAKE/state/calls"\n${body}\n`);
    fs.chmodSync(stub, 0o755);
  }
  return root;
};

const run = (root: string, script: string) => {
  const file = path.join(root, "box", "install-box.sh");
  fs.writeFileSync(file, script);
  const result = spawnSync("bash", [file, "1.2.3"], {
    encoding: "utf8",
    input: "",
    timeout: SUBPROCESS_TIMEOUT,
    env: { PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`, FAKE: root },
  });
  if (result.error !== undefined) throw result.error;
  const callsFile = path.join(root, "state", "calls");
  const calls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split("\n") : [];
  return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
};

/** The script's checks, its packages and its tinyproxy, writing tinyproxy's files into `root`. */
const install = (conf: readonly string[] = []) => {
  const root = setUp(conf);
  const [ttyStart, ttyEnd] = between(SCRIPT, "# A secret already in the worker's settings", "stamp=$(date");
  const [nodeStart, nodeEnd] = between(SCRIPT, 'echo "== Node', 'echo "== tinyproxy"');
  const [packageStart] = between(SCRIPT, 'echo "== The package"', "exit ");
  const script = [SCRIPT.slice(0, ttyStart), SCRIPT.slice(ttyEnd, nodeStart), SCRIPT.slice(nodeEnd, packageStart)]
    .join("")
    .replaceAll("/etc/tinyproxy/", `${root}/etc/tinyproxy/`);
  const result = run(root, script);
  const allowlist = path.join(root, "etc", "tinyproxy", "allowlist");
  return { ...result, allowlist: fs.existsSync(allowlist) ? fs.readFileSync(allowlist, "utf8").split("\n").slice(0, -1) : [] };
};

/** The script whole, which a refusal ends before it changes anything. */
const refuse = (conf: readonly string[]) => {
  const root = setUp(conf);
  return run(root, SCRIPT);
};

const installs = (calls: readonly string[]): string[] => calls.filter((call) => call.startsWith("apt-get install"));

describe("install-box.sh, with none of the operator's settings for every repository", () => {
  it("installs the base packages and writes the base allowlist, as before #820", () => {
    const { status, output, calls, allowlist } = install();

    expect(output).not.toContain("Nothing was changed");
    expect(status).toBe(0);
    expect(installs(calls)).toEqual([BASE_INSTALL]);
    expect(allowlist).toEqual(BASE_ALLOWLIST);
  });

  it("does the same where all three are set empty", () => {
    const { status, calls, allowlist } = install(['BOX_EXTRA_PACKAGES=""', 'EGRESS_PRESETS=""', 'EGRESS_EXTRA_HOSTS=""']);

    expect(status).toBe(0);
    expect(installs(calls)).toEqual([BASE_INSTALL]);
    expect(allowlist).toEqual(BASE_ALLOWLIST);
  });
});

describe("install-box.sh's BOX_EXTRA_PACKAGES", () => {
  it("installs the packages it names after the base", () => {
    const { status, output, calls } = install(['BOX_EXTRA_PACKAGES="libpq-dev  libssl-dev"']);

    expect(status).toBe(0);
    expect(installs(calls)).toEqual([BASE_INSTALL, "apt-get install -y -qq libpq-dev libssl-dev"]);
    expect(output).toContain("ensured    libpq-dev libssl-dev are installed (BOX_EXTRA_PACKAGES)");
  });

  it.each(["-y", "lib pq;", "LibPQ"])("refuses %j before changing anything, naming it", (name) => {
    const { status, output, calls } = refuse([`BOX_EXTRA_PACKAGES='${name}'`]);

    expect(status).toBe(2);
    expect(output).toContain("Nothing was changed.");
    expect(output).toMatch(/BOX_EXTRA_PACKAGES names '[^']*', which is not an apt package name/);
    expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
  });
});

describe("install-box.sh's AGENT_LANES (#627)", () => {
  it.each(["0", "-1", "1.5", "two", "02"])("refuses %j before changing anything, naming it", (value) => {
    const { status, output, calls } = refuse([`AGENT_LANES='${value}'`]);

    expect(status).toBe(2);
    expect(output).toContain("Nothing was changed.");
    expect(output).toContain(`AGENT_LANES is '${value}', which is not a whole number of at least 1.`);
    expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
  });

  it("runs on with 2, and with none set", () => {
    for (const conf of [["AGENT_LANES=2"], []]) {
      const { status, output } = install(conf);
      expect(output).not.toContain("Nothing was changed");
      expect(status).toBe(0);
    }
  });

  it("writes it into the worker's settings, 1 where unset, and keeps it in box.conf for a run with no conf beside it", () => {
    const [start, end] = between(SCRIPT, 'put "$ENV_FILE" 600', "unset secret oauth_token");
    expect(SCRIPT.slice(start, end)).toMatch(/^AGENT_LANES=\$AGENT_LANES$/m);
    expect(SCRIPT).toMatch(/^AGENT_LANES=\$\{AGENT_LANES:-1\}$/m);
    const [listStart, listEnd] = between(SCRIPT, "BOX_SETTINGS=(", ")");
    expect(SCRIPT.slice(listStart, listEnd).split(/\s+/)).toContain("AGENT_LANES");
  });
});

describe("install-box.sh's KEEP_RUN_CHECKOUTS (#948)", () => {
  it.each(["yes", "TRUE", "1"])("refuses %j before changing anything, naming it", (value) => {
    const { status, output, calls } = refuse([`KEEP_RUN_CHECKOUTS='${value}'`]);

    expect(status).toBe(2);
    expect(output).toContain(`KEEP_RUN_CHECKOUTS is '${value}', which is not true or false. Nothing was changed.`);
    expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
  });

  it("runs on with true, and with none set", () => {
    for (const conf of [["KEEP_RUN_CHECKOUTS=true"], []]) {
      const { status, output } = install(conf);
      expect(output).not.toContain("Nothing was changed");
      expect(status).toBe(0);
    }
  });

  it("writes it into the worker's settings, false where unset, and keeps it in box.conf for a run with no conf beside it", () => {
    const [start, end] = between(SCRIPT, 'put "$ENV_FILE" 600', "unset secret oauth_token");
    expect(SCRIPT.slice(start, end)).toMatch(/^KEEP_RUN_CHECKOUTS=\$KEEP_RUN_CHECKOUTS$/m);
    expect(SCRIPT).toMatch(/^KEEP_RUN_CHECKOUTS=\$\{KEEP_RUN_CHECKOUTS:-false\}$/m);
    const [listStart, listEnd] = between(SCRIPT, "BOX_SETTINGS=(", ")");
    expect(SCRIPT.slice(listStart, listEnd).split(/\s+/)).toContain("KEEP_RUN_CHECKOUTS");
  });
});

describe("install-box.sh's EGRESS_PRESETS and EGRESS_EXTRA_HOSTS", () => {
  it("adds the python preset's hosts beside the base, anchored and escaped", () => {
    const { status, allowlist } = install(['EGRESS_PRESETS="python"']);

    expect(status).toBe(0);
    expect(allowlist).toEqual([...BASE_ALLOWLIST, "^pypi\\.org$", "^files\\.pythonhosted\\.org$"]);
  });

  it("adds the node preset's host, nodejs.org, and leaves the python preset as it was (#822)", () => {
    expect(install(['EGRESS_PRESETS="node"']).allowlist).toEqual([...BASE_ALLOWLIST, "^nodejs\\.org$"]);
    expect(install(['EGRESS_PRESETS="python node"']).allowlist).toEqual([...BASE_ALLOWLIST, "^pypi\\.org$", "^files\\.pythonhosted\\.org$", "^nodejs\\.org$"]);
  });

  it("lets mise's version list through on every box, with no preset (#822)", () => {
    expect(install().allowlist).toContain("^mise-versions\\.jdx\\.dev$");
  });

  it("adds an extra host as an exact match", () => {
    const { status, allowlist } = install(['EGRESS_EXTRA_HOSTS="example.org"']);

    expect(status).toBe(0);
    expect(allowlist).toEqual([...BASE_ALLOWLIST, "^example\\.org$"]);
  });

  it("writes each host once, however many times the settings and the base name it", () => {
    const { status, allowlist } = install(['EGRESS_PRESETS="python python"', 'EGRESS_EXTRA_HOSTS="pypi.org github.com example.org example.org"']);

    expect(status).toBe(0);
    expect(allowlist).toEqual([...BASE_ALLOWLIST, "^pypi\\.org$", "^example\\.org$", "^files\\.pythonhosted\\.org$"]);
  });

  it("refuses an unknown preset before changing anything, naming it and the known presets", () => {
    const { status, output, calls } = refuse(['EGRESS_PRESETS="python pyhton"']);

    expect(status).toBe(2);
    expect(output).toContain("EGRESS_PRESETS names 'pyhton', which is no preset; the presets are: node python. Nothing was changed.");
    expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
  });

  it.each(["https://example.org", "*.example.org", "example.org/simple", "example.org:443", "^example\\.org$"])(
    "refuses the extra host %j before changing anything, naming it",
    (host) => {
      const { status, output, calls } = refuse([`EGRESS_EXTRA_HOSTS='${host}'`]);

      expect(status).toBe(2);
      expect(output).toContain(`EGRESS_EXTRA_HOSTS names '${host}', which is not a plain host name`);
      expect(output).toContain("Nothing was changed.");
      expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
    },
  );

  it("are defined in install-box.sh and repeated, the same, in check-box.sh, which is copied alone", () => {
    const presets = (text: string) => /^declare -A EGRESS_PRESET_HOSTS=\(\n[\s\S]*?^\)$/m.exec(text)?.[0];
    const install = presets(SCRIPT);
    expect(install).toContain('[python]="pypi.org files.pythonhosted.org"');
    expect(install).toContain('[node]="nodejs.org"');
    expect(presets(fs.readFileSync(path.join(DEPLOY, "check-box.sh"), "utf8"))).toBe(install);
  });
});

describe("install-box.sh's mise (#822)", () => {
  const VERSION = /^MISE_VERSION=\$\{MISE_VERSION:-([^}]+)\}$/m.exec(SCRIPT)?.[1] ?? "";
  const ASSET = `mise-v${VERSION}-linux-x64`;
  const BINARY = "#!/usr/bin/env bash\necho 'the release binary'\n";

  /**
   * The script's mise section alone, with /usr/local/bin/mise moved into
   * `root`, and `curl` and `install` stubbed: `curl` answers from
   * `root/release`, which holds what the release would, and logs each URL.
   */
  const installMise = (release: Readonly<Record<string, string>>, have?: string) => {
    const root = setUp([]);
    fs.mkdirSync(path.join(root, "release"));
    for (const [name, content] of Object.entries(release)) fs.writeFileSync(path.join(root, "release", name), content);
    const stub = (name: string, body: string): void => {
      fs.writeFileSync(path.join(root, "bin", name), `#!/usr/bin/env bash\n${body}\n`);
      fs.chmodSync(path.join(root, "bin", name), 0o755);
    };
    stub(
      "curl",
      'out=; for a in "$@"; do if [ "$prev" = -o ]; then out=$a; fi; prev=$a; url=$a; done\n' +
        'echo "curl $url" >>"$FAKE/state/calls"\ncp "$FAKE/release/${url##*/}" "$out" 2>/dev/null',
    );
    stub("install", 'echo "install $*" >>"$FAKE/state/calls"\ncp "${@: -2:1}" "${@: -1}" && chmod 755 "${@: -1}"');
    const target = path.join(root, "mise");
    if (have !== undefined) {
      fs.writeFileSync(target, `#!/usr/bin/env bash\necho '${have} linux-x64 (2026-10-23)'\n`);
      fs.chmodSync(target, 0o755);
    }
    const [start, end] = between(SCRIPT, 'echo "== mise', 'echo "== The $WORKER_USER user"');
    const script = `set -euo pipefail\nMISE_VERSION=${VERSION}\n${SCRIPT.slice(start, end).replaceAll("/usr/local/bin/mise", target)}`;
    return { ...run(root, script), target };
  };
  const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

  it("pins a version", () => {
    expect(VERSION).toMatch(/^\d{4}\.\d+\.\d+$/);
  });

  it("installs the release's binary to /usr/local/bin/mise where it matches the release's checksums", () => {
    const { status, output, calls, target } = installMise({ [ASSET]: BINARY, "SHASUMS256.txt": `${sha("other")}  ./mise-v${VERSION}-macos-arm64\n${sha(BINARY)}  ./${ASSET}\n` });

    expect(output).toContain(`installed  mise ${VERSION} (was none), checked against the release's SHASUMS256.txt`);
    expect(status).toBe(0);
    expect(fs.readFileSync(target, "utf8")).toBe(BINARY);
    expect(calls).toContain(`curl https://github.com/jdx/mise/releases/download/v${VERSION}/${ASSET}`);
    expect(calls).toContain(`curl https://github.com/jdx/mise/releases/download/v${VERSION}/SHASUMS256.txt`);
  });

  it.each([
    ["does not match", (binary: string) => `${sha(`${binary}tampered`)}  ${ASSET}\n`],
    ["names no line for the binary", () => `${sha("other")}  mise-v${VERSION}-linux-arm64\n`],
  ])("refuses a download whose checksum file %s, and changes nothing", (_, sums) => {
    const { status, output, calls, target } = installMise({ [ASSET]: BINARY, "SHASUMS256.txt": sums(BINARY) }, "2024.1.0");

    expect(status).toBe(1);
    expect(output).toContain("does not match the release's SHASUMS256.txt. mise was not changed.");
    expect(calls.filter((call) => call.startsWith("install "))).toEqual([]);
    expect(fs.readFileSync(target, "utf8")).toContain("2024.1.0");
  });

  it("skips the install where that version is already there", () => {
    const { status, output, calls } = installMise({}, VERSION);

    expect(status).toBe(0);
    expect(output).toContain(`unchanged  mise ${VERSION}`);
    expect(calls.filter((call) => call.startsWith("curl ") || call.startsWith("install "))).toEqual([]);
  });

  it("is repeated, at the same version, in check-box.sh, which checks for it", () => {
    const check = fs.readFileSync(path.join(DEPLOY, "check-box.sh"), "utf8");
    expect(/^MISE_VERSION=\$\{MISE_VERSION:-([^}]+)\}$/m.exec(check)?.[1]).toBe(VERSION);
  });
});

describe("the operator's settings for every repository, in the operator's docs", () => {
  it("are listed in agent-service.conf.example and the guide's What a host needs, with how a change is applied", () => {
    const example = fs.readFileSync(path.join(DEPLOY, "..", "agent-service.conf.example"), "utf8");
    const guide = fs.readFileSync(path.join(DEPLOY, "..", "..", "docs", "deploying-the-service.md"), "utf8");
    const [start, end] = between(guide, "## What a host needs", "### Installing the package");
    const hostNeeds = guide.slice(start, end);
    for (const text of [example, hostNeeds]) {
      for (const name of ["BOX_EXTRA_PACKAGES", "EGRESS_PRESETS", "EGRESS_EXTRA_HOSTS"]) expect(text).toContain(name);
      expect(text).toMatch(/re-run[\s#]+`?install-box\.sh/);
      expect(text).toMatch(/every[\s#]+repository/);
    }
    expect(example).toMatch(/^#BOX_EXTRA_PACKAGES="libpq-dev"$/m);
    expect(example).toMatch(/^#EGRESS_PRESETS="python"$/m);
    expect(example).toMatch(/^#EGRESS_EXTRA_HOSTS="example\.org"$/m);
    expect(hostNeeds).toContain('EGRESS_PRESETS="python"');
    expect(hostNeeds).not.toContain("Until #820");
  });
});

describe("install-box.sh with no terminal (#860)", () => {
  const SECRET = "a".repeat(64);
  const TOKEN = "the-model-token-0123";
  /**
   * The script's settings and checks, as it stands, up to its packages, with
   * /dev/tty a path that is not there, as over ssh with no -t, and the worker's
   * settings file in `root`.
   */
  const prelude = (settings: readonly string[] | undefined) => {
    const root = setUp([]);
    const envFile = path.join(root, "worker.env");
    fs.appendFileSync(path.join(root, "box", "agent-service.conf"), `ENV_FILE=${envFile}\n`);
    if (settings !== undefined) fs.writeFileSync(envFile, [...settings, ""].join("\n"));
    const [end] = between(SCRIPT, 'echo "== Packages"', "apt-get update");
    const script = `${SCRIPT.slice(0, end).replaceAll("/dev/tty", path.join(root, "no-tty")).replaceAll("/etc/agent-service/", `${root}/etc/agent-service/`)}echo "reached the packages"\n`;
    return run(root, script);
  };

  it("runs on where both secrets are in the worker's settings already, printing neither", () => {
    const { status, output } = prelude(["DISPATCHER_TOKEN_URL=http://192.168.250.1:8791/token", `WORKER_SECRET=${SECRET}`, `CLAUDE_CODE_OAUTH_TOKEN="${TOKEN}"`]);

    expect(output).toContain("reached the packages");
    expect(status).toBe(0);
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain(TOKEN);
  });

  it.each([
    ["no worker settings at all", undefined],
    ["no WORKER_SECRET", [`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`]],
    ["no CLAUDE_CODE_OAUTH_TOKEN", [`WORKER_SECRET=${SECRET}`]],
    ["an empty CLAUDE_CODE_OAUTH_TOKEN", [`WORKER_SECRET=${SECRET}`, "CLAUDE_CODE_OAUTH_TOKEN="]],
  ])("still refuses, changing nothing, with %s", (_, settings) => {
    const { status, output, calls } = prelude(settings);

    expect(status).toBe(2);
    expect(output).toContain("is not in");
    expect(output).toContain("so it needs a terminal (over ssh, use ssh -t). Nothing was changed.");
    expect(output).not.toContain("reached the packages");
    expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
  });
});

describe("install-box.sh's control helper and its sudo rule (#860)", () => {
  /**
   * The script's settings and checks, its put(), and its helper section, as
   * they stand, with the helper's places (/usr/local/sbin, /usr/local/lib/
   * agent-service, /etc/agent-service, /etc/sudoers.d) moved into `root`.
   * `visudo` is a stub that logs its argv, notes whether the drop-in is in
   * place yet, and exits with FAKE_VISUDO_STATUS.
   */
  const helperSection = (conf: readonly string[], env: Record<string, string> = {}) => {
    const root = setUp(conf);
    for (const file of ["agent-box-ctl", "upgrade-box.sh", "check-box.sh", "runs.sh"]) fs.writeFileSync(path.join(root, "box", file), `# the release's ${file}\n`);
    fs.mkdirSync(path.join(root, "sudoers.d"));
    fs.writeFileSync(
      path.join(root, "bin", "visudo"),
      `#!/usr/bin/env bash\necho "visudo $*" >>"$FAKE/state/calls"\nif [ -e "$FAKE/sudoers.d/agent-workflows-upgrade" ]; then echo "in place before visudo" >>"$FAKE/state/calls"; fi\nexit "\${FAKE_VISUDO_STATUS:-0}"\n`,
      { mode: 0o755 },
    );
    const [ttyStart] = between(SCRIPT, "# A secret already in the worker's settings", "stamp=$(date");
    const [putStart, putEnd] = between(SCRIPT, "stamp=$(date", 'echo "== Packages"');
    const [start, end] = between(SCRIPT, `echo "== The box's control helper"`, '\necho\nbash "$check_script"');
    const script = [SCRIPT.slice(0, ttyStart), SCRIPT.slice(putStart, putEnd), "package=@jeffwlawson/agent-workflows\n", SCRIPT.slice(start, end), "\n"]
      .join("")
      .replaceAll("/usr/local/sbin/", `${root}/sbin/`)
      .replaceAll("/usr/local/lib/agent-service", `${root}/lib/agent-service`)
      .replaceAll("/etc/agent-service/", `${root}/etc/agent-service/`)
      .replaceAll("/etc/sudoers.d/", `${root}/sudoers.d/`);
    const result = spawnSync("bash", ["-c", script, path.join(root, "box", "install-box.sh"), "1.2.3"], {
      encoding: "utf8",
      input: "",
      timeout: SUBPROCESS_TIMEOUT,
      env: { PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`, FAKE: root, ...env },
    });
    if (result.error !== undefined) throw result.error;
    const callsFile = path.join(root, "state", "calls");
    const calls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split("\n") : [];
    return { root, status: result.status, output: `${result.stdout}${result.stderr}`, calls };
  };
  const mode = (file: string): number => fs.statSync(file).mode & 0o777;
  const RULE_FILE = "sudoers.d/agent-workflows-upgrade";

  it("installs agent-box-ctl and the box's scripts root's, mode 755, and box.conf root's, mode 644, holding the box's settings", () => {
    const { root, status, output, calls } = helperSection(["BOX_SSH_USER=admin", 'EGRESS_PRESETS="python node"', "APPDATA=/mnt/user/appdata/agent-dispatcher"]);

    expect(status).toBe(0);
    const ctl = path.join(root, "sbin", "agent-box-ctl");
    expect(fs.readFileSync(ctl, "utf8")).toBe("# the release's agent-box-ctl\n");
    expect(mode(ctl)).toBe(0o755);
    expect(calls).toContain(`chown root:root ${ctl}.new`);
    for (const file of ["upgrade-box.sh", "check-box.sh", "runs.sh"]) {
      const placed = path.join(root, "lib", "agent-service", file);
      expect(fs.readFileSync(placed, "utf8")).toBe(`# the release's ${file}\n`);
      expect(mode(placed)).toBe(0o755);
    }
    const conf = path.join(root, "etc", "agent-service", "box.conf");
    expect(mode(conf)).toBe(0o644);
    expect(calls).toContain(`chown root:root ${conf}`);
    const settings = fs.readFileSync(conf, "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    // The box's settings, read as shell, and none of Unraid's.
    expect(settings).toEqual(["PACKAGE_SOURCE=owner/repo", "PACKAGE_NAME=@jeffwlawson/agent-workflows", "BOX_SSH_USER=admin", "EGRESS_PRESETS=python\\ node"]);
    expect(fs.readlinkSync(path.join(root, "lib", "agent-service", "agent-service.conf"))).toBe(conf);
    expect(output).toContain(`created    ${ctl}`);
  });

  it("gives BOX_SSH_USER agent-box-ctl alone with no password, by a drop-in visudo -c checked before it was put in place", () => {
    const { root, status, output, calls } = helperSection(["BOX_SSH_USER=admin"]);

    expect(status).toBe(0);
    const rule = path.join(root, RULE_FILE);
    const lines = fs.readFileSync(rule, "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    expect(lines).toEqual([`admin ALL=(root) NOPASSWD: ${root}/sbin/agent-box-ctl`]);
    expect(mode(rule)).toBe(0o440);
    const checks = calls.filter((call) => call.startsWith("visudo "));
    expect(checks).toEqual([`visudo -c -q -f ${root}/sudoers.d/.agent-workflows-upgrade.new`]);
    expect(calls).not.toContain("in place before visudo");
    expect(fs.readdirSync(path.join(root, "sudoers.d"))).toEqual(["agent-workflows-upgrade"]);
    expect(output).toContain(`ensured    admin may run ${root}/sbin/agent-box-ctl, and only it, with no password`);
  });

  it("aborts without writing the drop-in where visudo -c refuses it", () => {
    const { root, status, output } = helperSection(["BOX_SSH_USER=admin"], { FAKE_VISUDO_STATUS: "1" });

    expect(status).toBe(1);
    expect(output).toContain(`visudo -c refused the sudo rule for admin, so ${root}/${RULE_FILE} was not written`);
    expect(fs.readdirSync(path.join(root, "sudoers.d"))).toEqual([]);
  });

  it("writes no drop-in where BOX_SSH_USER is not set", () => {
    const { root, status, output, calls } = helperSection([]);

    expect(status).toBe(0);
    expect(output).toContain("skipped");
    expect(fs.readdirSync(path.join(root, "sudoers.d"))).toEqual([]);
    expect(calls.filter((call) => call.startsWith("visudo "))).toEqual([]);
    expect(fs.existsSync(path.join(root, "sbin", "agent-box-ctl"))).toBe(true);
  });

  it.each([
    ["the worker's user", "BOX_SSH_USER=worker", "never root or the worker's user (worker)"],
    ["the worker's user, renamed", "BOX_SSH_USER=agent\nWORKER_USER=agent", "never root or the worker's user (agent)"],
    ["root", "BOX_SSH_USER=root", "never root"],
    ["a rule of its own", "BOX_SSH_USER='admin ALL=(ALL) ALL'", "which is not a user name"],
  ])("refuses a BOX_SSH_USER that is %s before changing anything", (_, setting, message) => {
    const { status, output, calls } = refuse([setting]);

    expect(status).toBe(2);
    expect(output).toContain(message);
    expect(output).toContain("Nothing was changed.");
    expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
  });

  it("reads the settings box.conf kept where no agent-service.conf is beside it, as agent-box-ctl sync-box runs it", () => {
    const root = setUp([]);
    fs.rmSync(path.join(root, "box", "agent-service.conf"));
    fs.mkdirSync(path.join(root, "etc", "agent-service"), { recursive: true });
    fs.writeFileSync(path.join(root, "etc", "agent-service", "box.conf"), "PACKAGE_SOURCE=owner/repo\nEGRESS_PRESETS=node\n");
    const [ttyStart, ttyEnd] = between(SCRIPT, "# A secret already in the worker's settings", "stamp=$(date");
    const [nodeStart, nodeEnd] = between(SCRIPT, 'echo "== Node', 'echo "== tinyproxy"');
    const [packageStart] = between(SCRIPT, 'echo "== The package"', "exit ");
    const script = [SCRIPT.slice(0, ttyStart), SCRIPT.slice(ttyEnd, nodeStart), SCRIPT.slice(nodeEnd, packageStart)]
      .join("")
      .replaceAll("/etc/tinyproxy/", `${root}/etc/tinyproxy/`)
      .replaceAll("/etc/agent-service/", `${root}/etc/agent-service/`);
    const { status } = run(root, script);

    expect(status).toBe(0);
    expect(fs.readFileSync(path.join(root, "etc", "tinyproxy", "allowlist"), "utf8").split("\n").slice(0, -1)).toEqual([...BASE_ALLOWLIST, "^nodejs\\.org$"]);
  });
});

describe("install-box.sh's folder per version (#901)", () => {
  const PACKAGE = path.join("node_modules", "@jeffwlawson", "agent-workflows");
  const pkgJson = (version: string): string => `{\n  "name": "@jeffwlawson/agent-workflows",\n  "version": "${version}"\n}\n`;
  const LEGACY_EXEC = "ExecStart=/usr/local/bin/node /opt/agent-workflows/node_modules/@jeffwlawson/agent-workflows/dist/cli.js worker";

  /**
   * A box from before the folder per version, at `version`: the package in
   * PREFIX itself, the unit starting it from there, and the worker running
   * it. `systemctl restart` records what current names and starts the worker
   * from it; `journalctl` says the running worker listens.
   */
  const legacyBox = (version: string): string => {
    const root = setUp([]);
    fs.appendFileSync(path.join(root, "box", "agent-service.conf"), `PREFIX=${root}/opt\nWAIT_SECONDS=1\n`);
    fs.mkdirSync(path.join(root, "opt", PACKAGE), { recursive: true });
    fs.writeFileSync(path.join(root, "opt", PACKAGE, "package.json"), pkgJson(version));
    fs.writeFileSync(path.join(root, "opt", "package.json"), `{ "dependencies": { "@jeffwlawson/agent-workflows": "${version}" } }\n`);
    fs.mkdirSync(path.join(root, "systemd"));
    fs.writeFileSync(path.join(root, "systemd", "agent-worker.service"), `[Service]\n${LEGACY_EXEC}\n`);
    fs.writeFileSync(path.join(root, "state", "worker-running"), `${version}\n`);
    fs.writeFileSync(
      path.join(root, "bin", "systemctl"),
      `#!/usr/bin/env bash
echo "systemctl $*" >>"$FAKE/state/calls"
case "$1" in
  is-active|is-enabled) exit 1 ;;
  show) echo invocation ;;
  restart)
    readlink "$FAKE/opt/current" >>"$FAKE/state/current-at-restart"
    sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "$FAKE/opt/current/${PACKAGE}/package.json" >"$FAKE/state/worker-running" ;;
esac
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(root, "bin", "journalctl"), `#!/usr/bin/env bash\necho "worker $(cat "$FAKE/state/worker-running") listening"\n`, { mode: 0o755 });
    return root;
  };
  /** The script's settings, its put(), its package and its worker's service, with the unit's folder moved into `root`. */
  const migrate = (root: string) => {
    const [ttyStart] = between(SCRIPT, "# A secret already in the worker's settings", "stamp=$(date");
    const [putStart, putEnd] = between(SCRIPT, "stamp=$(date", 'echo "== Packages"');
    const [packageStart, packageEnd] = between(SCRIPT, 'echo "== The package"', `echo "== The worker's settings"`);
    const [serviceStart, serviceEnd] = between(SCRIPT, `echo "== The worker's service"`, `echo "== The box's control helper"`);
    const script = [SCRIPT.slice(0, ttyStart), SCRIPT.slice(putStart, putEnd), SCRIPT.slice(packageStart, packageEnd), "env_changed= proxy_changed= egress_changed=\n", SCRIPT.slice(serviceStart, serviceEnd), 'exit "${status:-0}"\n']
      .join("")
      .replaceAll("/etc/systemd/system/", `${root}/systemd/`);
    return run(root, script);
  };
  const tree = (dir: string): string[] =>
    (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name))).sort();
  const restarts = (root: string): string[] => {
    const file = path.join(root, "state", "current-at-restart");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
  };

  it("moves a single-prefix box to a folder per version, the unit through current, keeping the install it had and restarting once", () => {
    const root = legacyBox("1.2.3");
    const { status, output, calls } = migrate(root);

    expect(status).toBe(0);
    expect(output).toContain(`copied     @jeffwlawson/agent-workflows 1.2.3 from ${root}/opt, the single-prefix install, into ${root}/opt/versions/1.2.3`);
    expect(calls.filter((call) => call.startsWith("npm ") || call.startsWith("curl "))).toEqual([]);
    expect(fs.readlinkSync(path.join(root, "opt", "current"))).toBe("versions/1.2.3");
    expect(fs.readFileSync(path.join(root, "opt", "versions", "1.2.3", PACKAGE, "package.json"), "utf8")).toBe(pkgJson("1.2.3"));
    const unit = fs.readFileSync(path.join(root, "systemd", "agent-worker.service"), "utf8");
    expect(unit).toContain(`ExecStart=/usr/local/bin/node ${root}/opt/current/${PACKAGE}/dist/cli.js worker\n`);
    expect(unit).not.toContain(LEGACY_EXEC);
    expect(restarts(root)).toEqual(["versions/1.2.3"]);
    // The single-prefix install is removed only once the worker listens from current.
    expect(output.indexOf("removed    the single-prefix install")).toBeGreaterThan(output.indexOf("listening  worker 1.2.3"));
    expect(fs.readdirSync(path.join(root, "opt")).sort()).toEqual(["current", "versions"]);
  });

  it("changes nothing more when it is run again", () => {
    const root = legacyBox("1.2.3");
    expect(migrate(root).status).toBe(0);
    const before = tree(path.join(root, "opt"));
    const unit = fs.readFileSync(path.join(root, "systemd", "agent-worker.service"), "utf8");
    fs.rmSync(path.join(root, "state", "calls"));

    const { status, output, calls } = migrate(root);

    expect(status).toBe(0);
    expect(output).toContain(`unchanged  @jeffwlawson/agent-workflows 1.2.3 in ${root}/opt/versions/1.2.3`);
    expect(output).toContain(`unchanged  ${root}/systemd/agent-worker.service`);
    expect(output).toContain("unchanged  agent-worker, already running 1.2.3");
    expect(calls.filter((call) => call.startsWith("systemctl restart") || call.startsWith("npm ") || call.startsWith("curl "))).toEqual([]);
    expect(restarts(root)).toEqual(["versions/1.2.3"]);
    expect(tree(path.join(root, "opt"))).toEqual(before);
    expect(fs.readFileSync(path.join(root, "systemd", "agent-worker.service"), "utf8")).toBe(unit);
  });

  it("keeps the single-prefix install where the worker does not say it listens from current", () => {
    const root = legacyBox("1.2.3");
    fs.writeFileSync(path.join(root, "bin", "journalctl"), "#!/usr/bin/env bash\necho 'worker starting'\n", { mode: 0o755 });
    const { status, output } = migrate(root);

    expect(status).toBe(1);
    expect(output).toContain("The worker did not say it was listening at 1.2.3");
    expect(output).not.toContain("removed    the single-prefix install");
    expect(fs.existsSync(path.join(root, "opt", PACKAGE, "package.json"))).toBe(true);
  });
});
