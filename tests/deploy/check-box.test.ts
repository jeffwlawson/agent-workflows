import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SUBPROCESS_TIMEOUT } from "../../vitest.config.js";

/**
 * `deploy/box/check-box.sh` run with the box stubbed. The script is copied
 * into a scratch directory beside an `agent-service.conf` pointing its paths
 * into it, and every command that would read the real machine or the network
 * (`id`, `runuser`, `find`, `nft`, `systemctl`, `journalctl`, `curl`) answers
 * from a stub. `python3` is a stub too: it answers the ensurepip probe from
 * `FAKE_ENSUREPIP`, standing for a box with or without python3-venv (#818).
 * `dpkg-query` answers that a package is installed where it is named in
 * `FAKE_INSTALLED`, for the operator's BOX_EXTRA_PACKAGES (#820). `df` answers
 * `FAKE_DF_SIZE` and `FAKE_DF_FREE`, in KB, for WORK_DIR's filesystem (#948).
 */

const DEPLOY = path.join(import.meta.dirname, "..", "..", "deploy", "box");

const STUBS: Record<string, string> = {
  id: `echo 0`,
  runuser: `exit 1`,
  find: `exit 0`,
  nft: `exit 1`,
  // The worker's unit is FAKE/unit, which cat prints as systemctl cat prints a
  // unit file, under a comment naming it; anything else fails.
  systemctl: `
if [ "$1" = cat ] && [ -f "$FAKE/unit" ]; then echo "# /etc/systemd/system/$2.service"; cat "$FAKE/unit"; exit 0; fi
exit 1`,
  journalctl: `exit 0`,
  // WORK_DIR's filesystem (#948), in KB as df -Pk prints it: 59 GB, 40 GB free, unless the test says.
  df: `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda1 %s 0 %s 0%% /\\n' "\${FAKE_DF_SIZE:-61865984}" "\${FAKE_DF_FREE:-41943040}"`,
  curl: `printf 000`,
  python3: `
if [ "$1" = -c ] && [ "$2" = "import ensurepip" ]; then
  if [ "\${FAKE_ENSUREPIP:-}" = yes ]; then exit 0; fi
  echo "ModuleNotFoundError: No module named 'ensurepip'" >&2; exit 1
fi
echo "python3: unexpected $*" >&2; exit 2`,
  "dpkg-query": `
package=\${*: -1}
case " \${FAKE_INSTALLED:-} " in *" $package "*) printf 'install ok installed' ;; *) echo "dpkg-query: no packages found matching $package" >&2; exit 1 ;; esac`,
};

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const setUp = (conf: readonly string[] = []): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-check-box-"));
  scratches.push(root);
  for (const dir of ["box", "bin", "work"]) fs.mkdirSync(path.join(root, dir));
  fs.copyFileSync(path.join(DEPLOY, "check-box.sh"), path.join(root, "box", "check-box.sh"));
  fs.writeFileSync(
    path.join(root, "box", "agent-service.conf"),
    [`NODE=${process.execPath}`, `ENV_FILE=${root}/worker.env`, `WORK_DIR=${root}/work`, `PREFIX=${root}/opt`, `TINYPROXY_CONF=${root}/tinyproxy.conf`, ...conf, ""].join("\n"),
  );
  for (const [name, body] of Object.entries(STUBS)) {
    const stub = path.join(root, "bin", name);
    fs.writeFileSync(stub, `#!/usr/bin/env bash\n${body}\n`);
    fs.chmodSync(stub, 0o755);
  }
  return root;
};

const checkBox = (root: string, env: Record<string, string> = {}) => {
  const result = spawnSync("bash", [path.join(root, "box", "check-box.sh")], {
    encoding: "utf8",
    input: "",
    timeout: SUBPROCESS_TIMEOUT,
    env: { PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`, FAKE: root, ...env },
  });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

describe("check-box.sh, whether the box can build a Python repository's virtualenv (#818)", () => {
  it("fails without ensurepip, naming python3-venv and the install that fixes it", () => {
    const { status, output } = checkBox(setUp());

    expect(status).toBe(1);
    expect(output).toContain("  FAIL  python3 cannot build a virtualenv, so a Python repository's setup fails: install python3-venv with: sudo apt-get install -y python3-venv\n");
    expect(output).not.toContain("PASS  python3");
  });

  it("passes where python3 -m venv would work", () => {
    const { output } = checkBox(setUp(), { FAKE_ENSUREPIP: "yes" });

    expect(output).toContain("  PASS  python3 can build a virtualenv (ensurepip is installed)\n");
    expect(output).not.toContain("python3-venv");
  });
});

describe("the box's packages", () => {
  it("are installed by install-box.sh, python3-venv among them, and by no upgrade", () => {
    const install = fs.readFileSync(path.join(DEPLOY, "install-box.sh"), "utf8");
    const upgrade = fs.readFileSync(path.join(DEPLOY, "upgrade-box.sh"), "utf8");

    expect(install).toMatch(/^apt-get install -y -qq [^\n]*\bpython3-venv\b/m);
    expect(upgrade).not.toMatch(/\bapt(-get)?\b|\bdpkg\b/);
  });
});

describe("check-box.sh, against the operator's settings for every repository (#820)", () => {
  const BASE = ["api.anthropic.com", "github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "raw.githubusercontent.com", "release-assets.githubusercontent.com", "registry.npmjs.org", "mise-versions.jdx.dev", "192.168.250.1"];
  const line = (host: string) => `^${host.replaceAll(".", "\\.")}$`;
  /** A box whose tinyproxy filters through a list holding `hosts`. */
  const withAllowlist = (conf: readonly string[], hosts: readonly string[]): string => {
    const root = setUp(conf);
    fs.writeFileSync(path.join(root, "tinyproxy.conf"), `Filter "${root}/allowlist"\n`);
    fs.writeFileSync(path.join(root, "allowlist"), `${hosts.map(line).join("\n")}\n`);
    return root;
  };

  it("fails for a package BOX_EXTRA_PACKAGES names that is not installed, naming it, and passes for one that is", () => {
    const { status, output } = checkBox(setUp(['BOX_EXTRA_PACKAGES="libpq-dev libssl-dev"']), { FAKE_INSTALLED: "libssl-dev" });

    expect(status).toBe(1);
    expect(output).toContain("  FAIL  libpq-dev, which BOX_EXTRA_PACKAGES names, is not installed: re-run install-box.sh\n");
    expect(output).toContain("  PASS  libssl-dev is installed (BOX_EXTRA_PACKAGES)\n");
  });

  it("passes where every package BOX_EXTRA_PACKAGES names is installed", () => {
    const { output } = checkBox(setUp(['BOX_EXTRA_PACKAGES="libpq-dev"']), { FAKE_INSTALLED: "libpq-dev" });

    expect(output).toContain("  PASS  libpq-dev is installed (BOX_EXTRA_PACKAGES)\n");
    expect(output).not.toMatch(/FAIL .*BOX_EXTRA_PACKAGES/);
  });

  it("fails for each host EGRESS_PRESETS and EGRESS_EXTRA_HOSTS ask for that the live list lacks, naming it", () => {
    const root = withAllowlist(['EGRESS_PRESETS="python"', 'EGRESS_EXTRA_HOSTS="example.org"'], [...BASE, "pypi.org"]);
    const { status, output } = checkBox(root);

    expect(status).toBe(1);
    expect(output).toContain(`  PASS  it allows ^pypi\\.org$\n`);
    expect(output).toContain(`  FAIL  its list in ${root}/allowlist lacks ^files\\.pythonhosted\\.org$: re-run install-box.sh\n`);
    expect(output).toContain(`  FAIL  its list in ${root}/allowlist lacks ^example\\.org$: re-run install-box.sh\n`);
  });

  it("passes where the live list holds every host they ask for", () => {
    const root = withAllowlist(['EGRESS_PRESETS="python"', 'EGRESS_EXTRA_HOSTS="example.org"'], [...BASE, "pypi.org", "files.pythonhosted.org", "example.org"]);
    const { output } = checkBox(root);

    for (const host of [...BASE, "pypi.org", "files.pythonhosted.org", "example.org"]) expect(output).toContain(`  PASS  it allows ${line(host)}\n`);
    expect(output).not.toContain("lacks");
  });

  it("fails for an unknown preset, naming it", () => {
    const { output } = checkBox(withAllowlist(['EGRESS_PRESETS="pyhton"'], BASE));

    expect(output).toContain("  FAIL  EGRESS_PRESETS names 'pyhton', which is no preset (the presets are: node python): install-box.sh refuses it\n");
  });
});

describe("check-box.sh's mise (#822)", () => {
  const VERSION = /^MISE_VERSION=\$\{MISE_VERSION:-([^}]+)\}$/m.exec(fs.readFileSync(path.join(DEPLOY, "check-box.sh"), "utf8"))?.[1] ?? "";
  /** A box whose mise answers `version`, or that has none. */
  const withMise = (version?: string): string => {
    const root = setUp([`MISE=${path.join(os.tmpdir(), "no-such-dir", "mise")}`]);
    if (version === undefined) return root;
    const mise = path.join(root, "mise");
    fs.writeFileSync(mise, `#!/usr/bin/env bash\necho '${version} linux-x64 (2026-10-23)'\n`);
    fs.chmodSync(mise, 0o755);
    fs.appendFileSync(path.join(root, "box", "agent-service.conf"), `MISE=${mise}\n`);
    return root;
  };

  it("fails where mise is missing, saying to re-run install-box.sh", () => {
    const { status, output } = checkBox(withMise());

    expect(status).toBe(1);
    expect(output).toMatch(/ {2}FAIL {2}mise at \S+ is missing, not [\d.]+, so a repository's mise\.toml cannot be installed: re-run install-box\.sh\n/);
  });

  it("fails where mise is not at the pinned version, naming both", () => {
    const { status, output } = checkBox(withMise("2024.1.0"));

    expect(status).toBe(1);
    expect(output).toContain(`is 2024.1.0, not ${VERSION}, so a repository's mise.toml cannot be installed: re-run install-box.sh`);
  });

  it("passes where mise is at the pinned version", () => {
    const { output } = checkBox(withMise(VERSION));

    expect(output).toContain(`  PASS  mise is ${VERSION}\n`);
    expect(output).not.toMatch(/FAIL .*mise/);
  });
});

describe("check-box.sh, the version current points at (#901)", () => {
  const PACKAGE = path.join("node_modules", "@jeffwlawson", "agent-workflows");
  /** The worker's unit, starting it through current or from the prefix itself, as install-box.sh writes it before #901. */
  const writeUnit = (root: string, from: "current" | "prefix"): void => {
    const pkg = path.join(root, "opt", ...(from === "current" ? ["current"] : []), PACKAGE);
    fs.writeFileSync(path.join(root, "unit"), `[Service]\nUser=worker\nExecStart=/usr/local/bin/node ${pkg}/dist/cli.js worker\nRestart=always\n`);
  };
  /**
   * A box whose current names `pointed`'s folder, where it is given, and whose
   * worker last said it listens at `running`. Its unit starts the worker
   * through current where there is one, unless `unitFrom` says otherwise.
   */
  const withWorker = (pointed: string | undefined, running: string, unitFrom: "current" | "prefix" = pointed === undefined ? "prefix" : "current"): string => {
    const root = setUp();
    if (pointed !== undefined) {
      fs.mkdirSync(path.join(root, "opt", "versions", pointed, PACKAGE), { recursive: true });
      fs.writeFileSync(path.join(root, "opt", "versions", pointed, PACKAGE, "package.json"), `{\n  "version": "${pointed}"\n}\n`);
      fs.symlinkSync(path.join("versions", pointed), path.join(root, "opt", "current"));
    }
    if (pointed === undefined || unitFrom === "prefix") {
      fs.mkdirSync(path.join(root, "opt", PACKAGE), { recursive: true });
      fs.writeFileSync(path.join(root, "opt", PACKAGE, "package.json"), `{\n  "version": "${running}"\n}\n`);
    }
    writeUnit(root, unitFrom);
    fs.writeFileSync(path.join(root, "bin", "journalctl"), `#!/usr/bin/env bash\necho "worker ${running} listening: jobs at http://box:8787/jobs"\n`, { mode: 0o755 });
    return root;
  };

  it("passes where the worker runs the version current points at, and prints it for the host to compare", () => {
    const { output } = checkBox(withWorker("1.2.3", "1.2.3"));

    expect(output).toContain("  PASS  current points at, and the worker runs: 1.2.3\n");
    expect(output).toContain("  INFO  worker version: 1.2.3 (check-unraid.sh prints the dispatcher's: they must match)\n");
  });

  it("fails where the worker runs another version than current points at, saying to restart it", () => {
    const { status, output } = checkBox(withWorker("1.2.3", "1.2.2"));

    expect(status).toBe(1);
    expect(output).toContain("  FAIL  current points at 1.2.3, but the worker last started 1.2.2 worker: restart it\n");
    expect(output).toContain("  INFO  worker version: 1.2.2 ");
  });

  it("fails on a box moved back across the layout, whose unit starts the prefix though current is still there", () => {
    // Moved back to a release from before #901: its install-box.sh put the
    // unit back to start the prefix, and left current naming 1.2.4's folder.
    const { status, output } = checkBox(withWorker("1.2.4", "1.2.3", "prefix"));

    expect(status).toBe(1);
    expect(output).toMatch(/ {2}FAIL {2}the worker's unit does not start it through \S+\/opt\/current: the box has the single-prefix layout, or was moved back to a release from before the folder per version, and an upgrade's restart refuses it; re-run install-box\.sh \(or agent-box-ctl sync-box <version>\)/);
    expect(output).not.toContain("PASS  current points at");
  });

  it("fails on a box still on the single-prefix layout, naming what moves it", () => {
    const { status, output } = checkBox(withWorker(undefined, "1.2.3"));

    expect(status).toBe(1);
    expect(output).toMatch(/ {2}FAIL {2}the worker's unit does not start it through \S+\/opt\/current: the box has the single-prefix layout, or was moved back to a release from before the folder per version, and an upgrade's restart refuses it; re-run install-box\.sh \(or agent-box-ctl sync-box <version>\)/);
  });
});

describe("check-box.sh, on the free space of WORK_DIR's filesystem (#948)", () => {
  const GB = 1024 * 1024;
  const free = (size: number, available: number) => {
    const root = setUp();
    return { root, ...checkBox(root, { FAKE_DF_SIZE: String(size), FAKE_DF_FREE: String(available) }) };
  };
  const cleanUp = (root: string) => `sudo find ${root}/work/runs -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +`;

  it("passes with 10 GB and 15% free or more, saying how much", () => {
    const { root, output } = free(58 * GB, 12 * GB);

    expect(output).toContain(`  PASS  ${root}/work's filesystem has 12 GB free (20%)\n`);
  });

  it("warns below 10 GB free, naming the run folders and the clean-up command", () => {
    const { root, output } = free(58 * GB, 9 * GB);

    expect(output).toContain(`  WARN  ${root}/work's filesystem has 9 GB free (15%), below 10 GB or 15%, whichever is larger.`);
    expect(output).toContain(`The run folders in ${root}/work/runs fill it; delete old ones with: ${cleanUp(root)}\n`);
  });

  it("warns below 15% free on a disk where that is more than 10 GB", () => {
    const { root, output } = free(200 * GB, 20 * GB);

    expect(output).toContain(`  WARN  ${root}/work's filesystem has 20 GB free (10%), below 10 GB or 15%`);
    expect(output).toContain(`${root}/work/runs`);
  });

  it("fails below 2 GB free, naming the run folders and the clean-up command", () => {
    const { root, status, output } = free(58 * GB, GB);

    expect(status).toBe(1);
    expect(output).toContain(`  FAIL  ${root}/work's filesystem has 1 GB free (1%), below 2 GB: jobs fail at their first mkdir.`);
    expect(output).toContain(`The run folders in ${root}/work/runs fill it; delete old ones with: ${cleanUp(root)}\n`);
  });
});
