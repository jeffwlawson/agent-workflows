import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SUBPROCESS_TIMEOUT } from "../../vitest.config.js";
import { deployFile, relocatedBoxCtl } from "./tree.js";

/**
 * `deploy/box/agent-box-ctl`, the box's control helper (#860, ADR 0013), run
 * end to end in a scratch directory standing for the box's root.
 *
 * The helper names its places as constants and drops the caller's environment
 * whole, so the copy run here is `relocatedBoxCtl`'s, with those few lines
 * pointed into the scratch directory's `boxroot/`. The rest is the script as
 * it ships. `boxroot/lib`
 * holds the box's real `upgrade-box.sh` and `runs.sh`, a stand-in
 * `check-box.sh`, and the link to `box.conf` install-box.sh makes. `curl`
 * serves the release from a folder, answering 404 for an asset it lacks, and
 * `npm`, `systemctl` and `journalctl` keep the worker's installed and running
 * versions in files. Every stub logs its argv to one calls file.
 */

const NAME = "@jeffwlawson/agent-workflows";
const TARBALL = "jeffwlawson-agent-workflows-1.2.3.tgz";
const BUNDLE = "agent-service-1.2.3.tgz";
const RELEASE = "https://github.com/owner/repo/releases/download/v1.2.3";
const INSTALLED_PATH = path.join("node_modules", ...NAME.split("/"), "package.json");
const SHIPPED = fs.readFileSync(deployFile("box/agent-box-ctl"), "utf8");

const STUBS: Record<string, string> = {
  id: "echo 0",
  chown: "",
  curl: `
out= url= status=
while [ $# -gt 0 ]; do
  case "$1" in -o|--proto|--proto-redir) [ "$1" = -o ] && out=$2; shift 2 ;; -w) status=1; shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac
done
src="$FAKE/release/$(basename "$url")"
if [ ! -f "$src" ]; then if [ -n "$status" ]; then printf 404; exit 0; fi; exit 22; fi
cp "$src" "$out"
if [ -n "$status" ]; then printf 200; fi`,
  npm: `
prefix= tgz=
while [ $# -gt 0 ]; do
  case "$1" in --prefix) prefix=$2; shift 2 ;; -*|install) shift ;; *) tgz=$1; shift ;; esac
done
name=$(sed -n 's/.*"name": *"\\([^"]*\\)".*/\\1/p' "$tgz")
mkdir -p "$prefix/node_modules/$name" && cp "$tgz" "$prefix/node_modules/$name/package.json"`,
  // The worker's unit, as install-box.sh writes it, starting it through current (#901).
  systemctl: `
case "$1" in
  cat) printf '# /etc/systemd/system/%s.service\\n[Service]\\nExecStart=/usr/local/bin/node %s worker\\n' "$2" "$FAKE/opt/current/${path.dirname(INSTALLED_PATH)}/dist/cli.js" ;;
  restart) sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "$FAKE/opt/current/${INSTALLED_PATH}" >"$FAKE/state/worker-running" ;;
  show) echo invocation ;;
esac`,
  journalctl: `echo "worker $(cat "$FAKE/state/worker-running") listening"`,
  sleep: "",
};

/** `version`'s folder on the box, as an install leaves it. */
function installVersion(root: string, version: string): void {
  const file = path.join(root, "opt", "versions", version, INSTALLED_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, pkgJson(version));
}

const pkgJson = (version: string): string => `{\n  "name": "${NAME}",\n  "version": "${version}",\n  "type": "module"\n}\n`;
const sha = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const CHECK_BOX = '#!/usr/bin/env bash\necho "the box\'s checks ran"\n';

interface Setup {
  /** box.conf's lines; unset, the release's repository and the package's name. */
  readonly conf?: readonly string[];
  /** The release carries the deploy bundle; unset, it does. */
  readonly bundle?: boolean;
  /** Changes the bundle's deploy tree before it is packed. */
  readonly editBundle?: (deploy: string) => void;
  readonly tarballDigest?: string;
  readonly bundleDigest?: string;
}

const setUp = (setup: Setup = {}): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-agent-box-ctl-"));
  scratches.push(root);
  for (const dir of ["bin", "state", "release", "stage", "opt", "home", "boxroot/etc", "boxroot/sbin", "boxroot/lib"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  for (const [name, body] of Object.entries(STUBS)) {
    fs.writeFileSync(path.join(root, "bin", name), `#!/usr/bin/env bash\necho "${name} $*" >>"$FAKE/state/calls"\n${body}\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(root, "ctl"), relocatedBoxCtl(path.join(root, "boxroot"), path.join(root, "bin")));
  // The box as install-box.sh left it, at an earlier release.
  fs.writeFileSync(path.join(root, "boxroot", "sbin", "agent-box-ctl"), "# the box's helper before\n", { mode: 0o755 });
  fs.copyFileSync(deployFile("box/upgrade-box.sh"), path.join(root, "boxroot", "lib", "upgrade-box.sh"));
  fs.copyFileSync(deployFile("box/runs.sh"), path.join(root, "boxroot", "lib", "runs.sh"));
  fs.writeFileSync(path.join(root, "boxroot", "lib", "check-box.sh"), CHECK_BOX);
  const conf = path.join(root, "boxroot", "etc", "box.conf");
  fs.chmodSync(path.dirname(conf), 0o755);
  fs.writeFileSync(conf, [...(setup.conf ?? ["PACKAGE_SOURCE=owner/repo", `PACKAGE_NAME=${NAME}`]), `PREFIX=${root}/opt`, `WORK_DIR=${root}/work`, ""].join("\n"), { mode: 0o644 });
  fs.chmodSync(conf, 0o644);
  fs.symlinkSync(conf, path.join(root, "boxroot", "lib", "agent-service.conf"));
  // Its folder per version, with current naming the one the worker runs (#901).
  installVersion(root, "1.2.2");
  fs.symlinkSync(path.join("versions", "1.2.2"), path.join(root, "opt", "current"));
  fs.writeFileSync(path.join(root, "state", "worker-running"), "1.2.2\n");
  // The release.
  const tarball = pkgJson("1.2.3");
  fs.writeFileSync(path.join(root, "release", TARBALL), tarball);
  fs.writeFileSync(path.join(root, "release", `${TARBALL}.sha256`), `${setup.tarballDigest ?? sha(tarball)}  ${TARBALL}\n`);
  if (setup.bundle !== false) {
    const top = path.join(root, "bundle-tree");
    const box = path.join(top, "deploy", "box");
    fs.mkdirSync(box, { recursive: true });
    for (const file of ["agent-box-ctl", "upgrade-box.sh", "check-box.sh", "runs.sh", "install-box.sh"]) {
      fs.copyFileSync(deployFile(`box/${file}`), path.join(box, file));
    }
    setup.editBundle?.(path.join(top, "deploy"));
    const archive = path.join(root, "release", BUNDLE);
    execFileSync("tar", ["-czf", archive, "-C", top, "deploy"], { timeout: SUBPROCESS_TIMEOUT });
    fs.writeFileSync(`${archive}.sha256`, `${setup.bundleDigest ?? sha(fs.readFileSync(archive))}  ${BUNDLE}\n`);
  }
  return root;
};

const run = (root: string, args: readonly string[], env: Record<string, string> = {}) => {
  const result = spawnSync("bash", [path.join(root, "ctl"), ...args], {
    encoding: "utf8",
    input: "",
    timeout: SUBPROCESS_TIMEOUT,
    env: {
      PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
      HOME: path.join(root, "home"),
      TMPDIR: path.join(root, "stage"),
      FAKE: root,
      ...env,
    },
  });
  if (result.error !== undefined) throw result.error;
  const callsFile = path.join(root, "state", "calls");
  const calls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split("\n") : [];
  return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
};

/** The box's root-owned files, path to content. */
const boxTree = (root: string): Record<string, string> => {
  const dir = path.join(root, "boxroot");
  return Object.fromEntries(
    (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return [path.relative(dir, file), fs.readFileSync(file, "utf8")];
      }),
  );
};
/** The version in `opt/<folder>`: current, unless a version's folder is named. */
const installedVersion = (root: string, folder = "current"): string =>
  fs.readFileSync(path.join(root, "opt", folder, INSTALLED_PATH), "utf8").match(/"version": "([^"]*)"/)?.[1] ?? "";
const touches = (calls: readonly string[]): string[] => calls.filter((call) => /^(npm|systemctl restart|chown)/.test(call));

describe("agent-box-ctl's arguments", () => {
  it.each([
    [[]],
    [["bogus"]],
    [["--help"]],
    [["install"]],
    [["install", "1.2"]],
    [["install", "v1.2.3"]],
    [["install", "1.2.3", "extra"]],
    [["install", "../1.2.3"]],
    [["install", "1.2.3/../../etc"]],
    [["install", "1.2.3;id"]],
    [["install", "1.2.3\n"]],
    [["install", "--now"]],
    [["restart", "1.2.3", "--now"]],
    [["sync-box", "latest"]],
    [["check", "now"]],
    [["runs", "1", "2"]],
    [["runs", "-n"]],
    [["runs", "../../etc/shadow"]],
    [["runs", "job-a/b"]],
    [["runs", "0"]],
  ])("refuses %j with exit 2, before doing anything", (args) => {
    const root = setUp();
    const before = boxTree(root);
    const { status, output, calls } = run(root, args);

    expect(status).toBe(2);
    expect(output).toContain("Usage: sudo agent-box-ctl");
    expect(output).toContain("Nothing was changed.");
    expect(calls).toEqual([]);
    expect(boxTree(root)).toEqual(before);
  });

  it.each([
    ["box.conf", "boxroot/etc/box.conf"],
    ["box.conf's folder", "boxroot/etc"],
  ])("refuses a %s owned by an account other than root, though no mode lets others write it, changing nothing", (_, owned) => {
    const root = setUp();
    // The tests cannot chown a file, so stat answers as root would see it: root
    // owns everything but the one named, which BOX_SSH_USER (1000) owns.
    fs.writeFileSync(path.join(root, "ctl"), relocatedBoxCtl(path.join(root, "boxroot"), path.join(root, "bin"), 0));
    fs.writeFileSync(
      path.join(root, "bin", "stat"),
      `#!/usr/bin/env bash\nif [ "\${@: -1}" = "$FAKE/${owned}" ]; then echo 1000; else echo 0; fi\n`,
      { mode: 0o755 },
    );
    const { status, output, calls } = run(root, ["install", "1.2.3"]);

    expect(status).toBe(2);
    expect(output).toContain(`${path.join(root, owned)} may be written by others than root, so`);
    expect(touches(calls)).toEqual([]);
    expect(calls.filter((call) => call.startsWith("curl "))).toEqual([]);
  });

  it("refuses a box.conf others than root may write, changing nothing", () => {
    const root = setUp();
    fs.chmodSync(path.join(root, "boxroot", "etc", "box.conf"), 0o664);
    const { status, output, calls } = run(root, ["install", "1.2.3"]);

    expect(status).toBe(2);
    expect(output).toContain("box.conf may be written by others than root, so");
    expect(touches(calls)).toEqual([]);
    expect(calls.filter((call) => call.startsWith("curl "))).toEqual([]);
  });

  it("refuses a box.conf whose folder others than root may write, changing nothing", () => {
    const root = setUp();
    const folder = path.join(root, "boxroot", "etc");
    fs.chmodSync(folder, 0o775);
    const { status, output, calls } = run(root, ["install", "1.2.3"]);

    expect(status).toBe(2);
    expect(output).toContain(`${folder} may be written by others than root, so`);
    expect(touches(calls)).toEqual([]);
    expect(calls.filter((call) => call.startsWith("curl "))).toEqual([]);
  });
});

describe("agent-box-ctl install", () => {
  it("downloads both over https from box.conf's repository, checks them, updates the box's scripts from the bundle and installs the package", () => {
    const root = setUp({ editBundle: (deploy) => fs.appendFileSync(path.join(deploy, "box", "check-box.sh"), "# this release's\n") });
    // What the caller's environment and home hold is never used.
    fs.writeFileSync(path.join(root, "home", TARBALL), pkgJson("6.6.6"));
    const { status, output, calls } = run(root, ["install", "1.2.3"], { PACKAGE_SOURCE: "evil/repo", PACKAGE_NAME: "evil", PREFIX: path.join(root, "elsewhere") });

    expect(output).toContain(`Downloaded ${TARBALL} from ${RELEASE}; it matches its .sha256.`);
    expect(status).toBe(0);
    const downloads = calls.filter((call) => call.startsWith("curl "));
    expect(downloads.map((call) => call.split(" ").at(-1))).toEqual([
      `${RELEASE}/${BUNDLE}`,
      `${RELEASE}/${BUNDLE}.sha256`,
      `${RELEASE}/${TARBALL}`,
      `${RELEASE}/${TARBALL}.sha256`,
    ]);
    for (const call of downloads) expect(call).toContain("--proto =https --proto-redir =https");
    const npm = calls.filter((call) => call.startsWith("npm "));
    expect(npm).toHaveLength(1);
    expect(npm[0]).toMatch(new RegExp(`^npm install --prefix ${root}/opt/versions/\\.1\\.2\\.3\\.new .*${root}/stage/tmp\\.[^ ]+/${TARBALL.replaceAll(".", "\\.")}$`));
    // Beside the running version, which current still names (#901).
    expect([installedVersion(root, "versions/1.2.3"), installedVersion(root)]).toEqual(["1.2.3", "1.2.2"]);
    // The running worker is left alone.
    expect(calls.filter((call) => call.startsWith("systemctl restart"))).toEqual([]);
    const box = boxTree(root);
    expect(box["sbin/agent-box-ctl"]).toBe(SHIPPED);
    expect(box["lib/check-box.sh"]).toBe(`${fs.readFileSync(deployFile("box/check-box.sh"), "utf8")}# this release's\n`);
    expect(box["lib/runs.sh"]).toBe(fs.readFileSync(deployFile("box/runs.sh"), "utf8"));
    expect(output).toContain(`Updated agent-box-ctl check-box.sh from ${BUNDLE}.`);
    for (const file of ["sbin/agent-box-ctl", "lib/check-box.sh"]) expect(fs.statSync(path.join(root, "boxroot", file)).mode & 0o777).toBe(0o755);
    expect(calls).toContain(`chown root:root ${root}/boxroot/sbin/agent-box-ctl.new`);
    expect(fs.readdirSync(path.join(root, "boxroot", "sbin"))).toEqual(["agent-box-ctl"]);
    // The stage is removed.
    expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
  });

  it.each([
    ["the tarball does not match its .sha256", { tarballDigest: "0".repeat(64) }, `The downloaded ${TARBALL} does not match its .sha256.`],
    ["the bundle does not match its .sha256", { bundleDigest: "0".repeat(64) }, `The downloaded ${BUNDLE} does not match its .sha256.`],
  ])("leaves the box untouched where %s", (_, setup, message) => {
    const root = setUp(setup);
    const before = boxTree(root);
    const { status, output, calls } = run(root, ["install", "1.2.3"]);

    expect(status).toBe(1);
    expect(output).toContain(message);
    expect(output).toContain("Nothing was changed on the box.");
    expect(touches(calls)).toEqual([]);
    expect(boxTree(root)).toEqual(before);
    expect(installedVersion(root)).toBe("1.2.2");
    expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
  });

  it("leaves the box untouched where the tarball cannot be downloaded", () => {
    const root = setUp();
    fs.rmSync(path.join(root, "release", TARBALL));
    const before = boxTree(root);
    const { status, output, calls } = run(root, ["install", "1.2.3"]);

    expect(status).toBe(1);
    expect(output).toContain(`Could not download ${RELEASE}/${TARBALL} and its .sha256`);
    expect(touches(calls)).toEqual([]);
    expect(boxTree(root)).toEqual(before);
  });

  it("refuses a bundle holding anything outside deploy/, writing none of it", () => {
    const root = setUp();
    const top = path.join(root, "bundle-tree");
    fs.writeFileSync(path.join(top, "elsewhere.sh"), "echo planted\n");
    const archive = path.join(root, "release", BUNDLE);
    execFileSync("tar", ["-czf", archive, "-C", top, "deploy", "elsewhere.sh"], { timeout: SUBPROCESS_TIMEOUT });
    fs.writeFileSync(`${archive}.sha256`, `${sha(fs.readFileSync(archive))}  ${BUNDLE}\n`);
    const before = boxTree(root);
    const { status, output, calls } = run(root, ["install", "1.2.3"]);

    expect(status).toBe(1);
    expect(output).toContain(`${BUNDLE} holds something other than a deploy/ tree`);
    expect(touches(calls)).toEqual([]);
    expect(boxTree(root)).toEqual(before);
  });

  it("rolls back to a release from before the bundle (404), keeping the box's scripts, and installs its package", () => {
    const root = setUp({ bundle: false });
    const before = boxTree(root);
    const { status, output } = run(root, ["install", "1.2.3"]);

    expect(output).toContain(`The release has no ${BUNDLE}: it predates the deploy bundle, so the box's scripts are kept as they are.`);
    expect(status).toBe(0);
    expect(boxTree(root)).toEqual(before);
    expect([installedVersion(root, "versions/1.2.3"), installedVersion(root)]).toEqual(["1.2.3", "1.2.2"]);
  });

  it("keeps the box's scripts, and installs the package, where the release's bundle predates the helper", () => {
    const root = setUp({ editBundle: (deploy) => fs.rmSync(path.join(deploy, "box", "agent-box-ctl")) });
    const before = boxTree(root);
    const { status, output } = run(root, ["install", "1.2.3"]);

    expect(output).toContain(`${BUNDLE} holds no box control helper and its scripts: the release predates them, so the box's scripts are kept as they are.`);
    expect(status).toBe(0);
    expect(boxTree(root)).toEqual(before);
    expect([installedVersion(root, "versions/1.2.3"), installedVersion(root)]).toEqual(["1.2.3", "1.2.2"]);
  });

  it("refuses, downloading nothing, where box.conf names no PACKAGE_SOURCE", () => {
    const root = setUp({ conf: [`PACKAGE_NAME=${NAME}`] });
    const { status, output, calls } = run(root, ["install", "1.2.3"], { PACKAGE_SOURCE: "owner/repo" });

    expect(status).toBe(2);
    expect(output).toContain("names no PACKAGE_SOURCE=<owner>/<repo>");
    expect(calls.filter((call) => call.startsWith("curl "))).toEqual([]);
  });
});

describe("agent-box-ctl's other subcommands", () => {
  it("restart points current at the installed version, restarts the worker onto it and waits for it", () => {
    const root = setUp();
    installVersion(root, "1.2.3");
    const { status, output, calls } = run(root, ["restart", "1.2.3"]);

    expect(status).toBe(0);
    expect(output).toContain("The worker 1.2.3 is listening.");
    expect(fs.readlinkSync(path.join(root, "opt", "current"))).toBe("versions/1.2.3");
    expect(calls).toContain("systemctl restart agent-worker");
    expect(calls.filter((call) => call.startsWith("curl ") || call.startsWith("npm "))).toEqual([]);
  });

  it("check runs the box's installed check-box.sh", () => {
    const root = setUp();
    const { status, output } = run(root, ["check"]);

    expect(status).toBe(0);
    expect(output).toContain("the box's checks ran");
  });

  it.each([[[]], [["5"]], [["job-0123abcd-ef"]]])("runs %j runs the box's installed runs.sh with it", (args) => {
    const root = setUp();
    fs.writeFileSync(path.join(root, "boxroot", "lib", "runs.sh"), 'echo "runs.sh given [$*]"\n');
    const { status, output } = run(root, ["runs", ...args]);

    expect(status).toBe(0);
    expect(output).toContain(`runs.sh given [${args.join(" ")}]`);
  });

  it("sync-box runs the verified bundle's install-box.sh at the version, as root, from no home", () => {
    const root = setUp({
      editBundle: (deploy) => fs.writeFileSync(path.join(deploy, "box", "install-box.sh"), 'echo "the bundle\'s install-box.sh $* ran in $(dirname "$0")"\n'),
    });
    fs.writeFileSync(path.join(root, "home", "install-box.sh"), "echo planted\n");
    const { status, output, calls } = run(root, ["sync-box", "1.2.3"]);

    expect(status).toBe(0);
    expect(output).toMatch(new RegExp(`the bundle's install-box.sh 1\\.2\\.3 ran in ${root}/stage/tmp\\.[^/]+/bundle/deploy/box`));
    expect(output).not.toContain("planted");
    expect(calls.filter((call) => call.startsWith("curl ")).map((call) => call.split(" ").at(-1))).toEqual([`${RELEASE}/${BUNDLE}`, `${RELEASE}/${BUNDLE}.sha256`]);
    expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
  });

  it("sync-box stops, running nothing, where the release has no bundle", () => {
    const root = setUp({ bundle: false });
    const { status, output, calls } = run(root, ["sync-box", "1.2.3"]);

    expect(status).toBe(1);
    expect(output).toContain(`release has no ${BUNDLE} holding deploy/box/install-box.sh, so there is no install-box.sh of it to run`);
    expect(touches(calls)).toEqual([]);
  });
});
