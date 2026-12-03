import { execFile, execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { SUBPROCESS_TIMEOUT } from "../../vitest.config.js";
import { copyDeployTree, deployFile, deployFiles, relocatedBoxCtl } from "./tree.js";

/**
 * `deploy/host/unraid/upgrade.sh`, the Unraid adapter's upgrade, run end to
 * end with both machines stubbed (#575), through the compatibility shims in
 * `unraid/` (ADR 0013).
 *
 * The deploy tree is copied into a scratch directory, `svc/`, as it would sit
 * in `/boot/config/agent-service/`, with two stand-in check scripts that print
 * the `INFO` lines the real ones end their sections with. `curl` serves the
 * release from a folder, `scp` copies into a folder standing for the box
 * admin's home, `ssh` runs its command there with `sudo` a pass-through, and
 * `docker`, `npm`, `systemctl` and `journalctl` keep the two machines'
 * installed and running versions in files. Every stub logs its argv to one
 * calls file, which is what "neither machine was touched" is read from.
 *
 * `docker exec` runs the script upgrade.sh hands the dispatcher's container
 * with the real `node`, the container's `WORKER_URL` and `WORKER_SECRET` set
 * as `--env-file` sets them, and `fetch` replaced by one that answers the
 * worker's held door (#602): each question in turn takes the next answer in
 * `held-answers.json`, the last one again once they run out, and is recorded,
 * URL, headers and body, in `state/held-requests`.
 */

const NAME = "@jeffwlawson/agent-workflows";
const TARBALL = "jeffwlawson-agent-workflows-1.2.3.tgz";
const INSTALLED_PATH = path.join("node_modules", ...NAME.split("/"), "package.json");

/** The dispatcher container's WORKER_SECRET, which no output or command line may carry. */
const SECRET = "the-shared-secret-0123456789";
/** The box's sudo password, typed at the terminal: on no command line, in no output or file. */
const SUDO_PASSWORD = "the-sudo-password-9876543210";

/**
 * What ssh and scp both record of their options (#690): the mode of the key
 * `-i` names, as it is when they run, in `state/key-modes`.
 */
const SSH_KEY_MODE = `
prev=
for a in "$@"; do
  if [ "$prev" = -i ]; then stat -c '%a %n' "$a" >>"$FAKE/state/key-modes"; fi
  prev=$a
done`;

const STUBS: Record<string, string> = {
  id: `echo 0`,
  // FAKE_INTERRUPT stands for a Ctrl-C while upgrade.sh waits for the worker.
  sleep: `if [ -n "\${FAKE_INTERRUPT:-}" ]; then kill -TERM "$PPID"; fi`,
  // The box's sudo, wanting a password on stdin as `sudo -S -p ''` reads it,
  // unless its command names FAKE_SUDO_NOPASSWD. Each password it reads is
  // counted in state/sudo-reads.
  // sudo -n is the box's NOPASSWD rule for agent-box-ctl (#860), there where
  // FAKE/box-ctl is, the helper as withBoxCtl lays it out, and run as it.
  sudo: `
if [ "$1" = -n ]; then
  if [ ! -f "$FAKE/box-ctl" ]; then echo "sudo: a password is required" >&2; exit 1; fi
  if [ "$2" = -l ]; then [ "$3" = /usr/local/sbin/agent-box-ctl ] && echo "$3"; exit; fi
  [ "$2" = /usr/local/sbin/agent-box-ctl ] || { echo "sudo: a password is required" >&2; exit 1; }
  shift 2
  exec bash "$FAKE/box-ctl" "$@"
fi
if [ "$1" != -S ] || [ "$2" != -p ] || [ "$3" != "" ]; then echo "sudo: not -S -p ''" >&2; exit 1; fi
shift 3
case " $* " in *" \${FAKE_SUDO_NOPASSWD:-@none@} "*) exec "$@" ;; esac
IFS= read -r password || true
if [ "$password" != '${SUDO_PASSWORD}' ]; then echo "sudo: a password is required" >&2; exit 1; fi
echo read >>"$FAKE/state/sudo-reads"
exec "$@"`,
  // With -w, as lib.sh's fetch asks, it prints the status instead of failing.
  curl: `
out= url= status=
while [ $# -gt 0 ]; do
  case "$1" in -o|--proto|--proto-redir) [ "$1" = -o ] && out=$2; shift 2 ;; -w) status=1; shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac
done
src="$FAKE/release/$(basename "$url")"
if [ ! -f "$src" ]; then if [ -n "$status" ]; then printf 404; exit 0; fi; exit 22; fi
cp "$src" "$out"
if [ -n "$status" ]; then printf 200; fi`,
  scp: `${SSH_KEY_MODE}
files=()
while [ $# -gt 1 ]; do
  case "$1" in -o|-i) shift 2 ;; *) files+=("$1"); shift ;; esac
done
for f in "\${files[@]}"; do
  if [ -n "\${FAKE_SCP_FAIL_AT:-}" ] && [ "$(basename "$f")" = "$FAKE_SCP_FAIL_AT" ]; then exit 1; fi
  cp "$f" "$FAKE/box-home/"
  case "$f" in *.tgz) if [ -n "\${FAKE_CORRUPT_SCP:-}" ]; then echo x >>"$FAKE/box-home/$(basename "$f")"; fi ;; esac
done`,
  // The shared connection: -M -N -f opens it, recording its ControlPath
  // directory's mode, and -O exit closes it. Anything else runs its last
  // argument in the box admin's home.
  ssh: `${SSH_KEY_MODE}
for a in "$@"; do
  case "$a" in
    -M)
      control=$(printf '%s\\n' "$@" | sed -n 's/^ControlPath=//p')
      stat -c '%a %n' "$(dirname "$control")" >>"$FAKE/state/control-dirs"
      exit "\${FAKE_MASTER_STATUS:-0}" ;;
    -O) exit 0 ;;
  esac
done
HOME="$FAKE/box-home" bash -c "\${@: -1}"`,
  npm: `
prefix= tgz=
while [ $# -gt 0 ]; do
  case "$1" in --prefix) prefix=$2; shift 2 ;; -*|install) shift ;; *) tgz=$1; shift ;; esac
done
name=$(sed -n 's/.*"name": *"\\([^"]*\\)".*/\\1/p' "$tgz")
mkdir -p "$prefix/node_modules/$name" && cp "$tgz" "$prefix/node_modules/$name/package.json"`,
  docker: `
installed() { sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "$FAKE/appdata/pkg/${INSTALLED_PATH}"; }
c="$FAKE/state/container"
case "$1" in
  run)
    case " $* " in *" --rm "*) ;; *)
      # The dispatcher's container: what it is created with is what inspect answers.
      shift
      rm -rf "$c" && mkdir -p "$c" && : >"$c/env" && : >"$c/mounts"
      while [ $# -gt 0 ]; do
        case "$1" in
          -d) shift ;;
          --name) shift 2 ;;
          --restart) echo "$2" >"$c/restart"; shift 2 ;;
          --network) echo "$2" >"$c/network"; shift 2 ;;
          --user) echo "$2" >"$c/user"; shift 2 ;;
          -w) echo "$2" >"$c/workdir"; shift 2 ;;
          --health-cmd|--health-interval|--health-timeout|--health-retries) echo "$2" >"$c/\${1#--}"; shift 2 ;;
          -e) echo "$2" >>"$c/env"; shift 2 ;;
          --env-file) grep -Ev '^[[:space:]]*(#|$)' "$2" >>"$c/env"; shift 2 ;;
          -v) dst=\${2#*:}; rw=true; case "$dst" in *:ro) rw=false; dst=\${dst%:ro} ;; esac
              echo "\${2%%:*} $dst $rw" >>"$c/mounts"; shift 2 ;;
          *) echo "$1" >"$c/image"; shift; echo "$*" >"$c/cmd"; break ;;
        esac
      done
      installed >"$FAKE/state/dispatcher-running"
      exit 0 ;;
    esac
    pkg= release= tgz=
    while [ $# -gt 0 ]; do
      case "$1" in
        -v) case "$2" in *:/pkg) pkg=\${2%:/pkg} ;; *:/release:ro) release=\${2%:/release:ro} ;; esac; shift 2 ;;
        /release/*) tgz="$release/\${1#/release/}"; shift ;;
        *) shift ;;
      esac
    done
    if [ -n "\${FAKE_UNRAID_INSTALL_FAIL:-}" ]; then exit 1; fi
    # FAKE_UNRAID_INSTALL_FAIL_ON fails the install of the one tarball it names.
    if [ "$(basename "$tgz")" = "\${FAKE_UNRAID_INSTALL_FAIL_ON:-}" ]; then exit 1; fi
    name=$(sed -n 's/.*"name": *"\\([^"]*\\)".*/\\1/p' "$tgz")
    mkdir -p "$pkg/node_modules/$name" && cp "$tgz" "$pkg/node_modules/$name/package.json" ;;
  restart)
    if [ -n "\${FAKE_DISPATCHER_RESTART_FAIL:-}" ]; then exit 1; fi
    installed >"$FAKE/state/dispatcher-running" ;;
  exec)
    # The adapter's check-update answers from check-update.json, with the
    # CLI's version line on stderr as --json writes it, and the fleet check
    # with FAKE_FLEET_STATUS.
    case " $* " in
      *" check-update --json "*) echo "agent-workflows 1.2.3: check-update" >&2; cat "$FAKE/check-update.json"; exit "\${FAKE_CHECK_UPDATE_STATUS:-0}" ;;
      *" check-update "*) cat "$FAKE/check-update.txt"; exit "\${FAKE_CHECK_UPDATE_STATUS:-0}" ;;
      *" fleet-check "*) echo "fleet-check: every repository ok"; exit "\${FAKE_FLEET_STATUS:-0}" ;;
    esac
    shift 3
    WORKER_URL=http://box.example:8787/jobs WORKER_SECRET='${SECRET}' exec "$1" --import "file://$FAKE/fetch.mjs" "\${@:2}" ;;
  rm) rm -rf "$c" ;;
  # The image the dispatcher runs on: here unless FAKE_IMAGE_ABSENT, and pulled
  # unless FAKE_PULL_FAIL.
  image) [ "$2 $3" = "inspect node:24-alpine" ] && [ -z "\${FAKE_IMAGE_ABSENT:-}" ] ;;
  pull)
    if [ -n "\${FAKE_PULL_FAIL:-}" ]; then echo "Error response from daemon: manifest for $2 not found" >&2; exit 1; fi ;;
  inspect)
    if [ "$2" != -f ]; then [ "$2" = agent-dispatcher ] && [ -d "$c" ]; exit; fi
    [ "$4" = agent-dispatcher ] && [ -d "$c" ] || { echo "Error: No such object: $4" >&2; exit 1; }
    case "$3" in
      *StartedAt*) echo 2026-10-31T00:00:00Z ;;
      *State.Status*) echo running ;;
      *State.Running*) echo true ;;
      *Config.Image*) cat "$c/image" ;;
      *NetworkMode*) cat "$c/network" ;;
      *RestartPolicy*) cat "$c/restart" ;;
      *Config.Cmd*) cat "$c/cmd" ;;
      *Config.User*) cat "$c/user" ;;
      *WorkingDir*) cat "$c/workdir" ;;
      *Mounts*) cat "$c/mounts" ;;
      *Config.Env*) cat "$c/env" ;;
      # As {{with .Config.Healthcheck}} answers: nothing for a container made without one.
      *Healthcheck*) if [ -f "$c/health-cmd" ]; then printf 'CMD-SHELL %s|%s|%s|%s\n' "$(cat "$c/health-cmd")" "$(cat "$c/health-interval")" "$(cat "$c/health-timeout")" "$(cat "$c/health-retries")"; else echo; fi ;;
    esac ;;
  logs) echo "dispatcher $(cat "$FAKE/state/dispatcher-running") listening" ;;
esac`,
  // The worker's unit is FAKE/unit: cat prints it as systemctl cat prints a
  // unit file, under a comment naming it, and restart starts the package its
  // last ExecStart names, as systemd would (#901).
  systemctl: `
case "$1" in
  cat)
    if [ ! -f "$FAKE/unit" ]; then echo "No files found for $2.service." >&2; exit 1; fi
    echo "# /etc/systemd/system/$2.service"; cat "$FAKE/unit" ;;
  restart)
    if [ -n "\${FAKE_WORKER_RESTART_FAIL:-}" ]; then exit 1; fi
    # What current names at each restart of the worker (#901), in turn.
    readlink "$FAKE/opt/current" >>"$FAKE/state/current-at-restart"
    cli=$(sed -n 's/^ExecStart=[^ ]* \\([^ ]*\\) worker$/\\1/p' "$FAKE/unit" | tail -n1)
    sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "\${cli%/dist/cli.js}/package.json" >"$FAKE/state/worker-running" ;;
  show) echo invocation ;;
esac`,
  journalctl: `echo "worker $(cat "$FAKE/state/worker-running") listening"`,
  // Logged only: the tests do not run as root, and the call is what is checked.
  chown: ``,
  // What install-unraid.sh reads of the rest of Unraid, all already set up:
  // agentnet reserving the box's address for the VM's card, the firewall's
  // chain in, and the Funnel public. Tailscale Serve answers with the Funnel and
  // whatever state/serve holds, which serve --bg writes (#886), as the real one
  // lists both; FAKE_SERVE_FAIL fails serve --bg.
  virsh: `
case "$1" in
  domiflist) printf ' Interface  Type  Source  Model  MAC\\n vnet0  bridge  agentnet  virtio  52:54:00:aa:bb:cc\\n' ;;
  net-info) echo "Active:         yes" ;;
  net-dumpxml) echo "    <host mac='52:54:00:aa:bb:cc' name='agent-box' ip='box.example'/>" ;;
esac`,
  iptables: ``,
  openssl: `echo made-by-openssl`,
  tailscale: `
funnel() { printf 'https://unraid.example:10000 (Funnel on)\\n|-- / proxy http://127.0.0.1:8790\\n'; }
case "$1 $2" in
  "funnel status") funnel ;;
  "serve status") funnel; if [ -f "$FAKE/state/serve" ]; then printf '\\n'; cat "$FAKE/state/serve"; fi ;;
  "serve --bg")
    if [ -n "\${FAKE_SERVE_FAIL:-}" ]; then echo "serve: not logged in" >&2; exit 1; fi
    printf 'https://unraid.example:%s (tailnet only)\\n|-- / proxy %s\\n' "\${3#--https=}" "$4" >"$FAKE/state/serve" ;;
  "status --json") echo '"DNSName": "unraid.example.",' ;;
esac`,
};

/** The dispatcher's settings as install-unraid.sh writes them for the conf below, without its STATE_FILE line. */
const SERVICE_ENV_BEFORE_STATE = [
  "GITHUB_APP_ID=12345",
  "GITHUB_WEBHOOK_SECRET=the-webhook-secret",
  "GITHUB_APP_PRIVATE_KEY_FILE=/app/app.pem",
  "WORKER_URL=http://box.example:8787/jobs",
  "WEBHOOK_HOST=127.0.0.1",
  "WEBHOOK_PORT=8790",
  "TOKEN_HOST=192.168.250.1",
  "TOKEN_PORT=8791",
  `WORKER_SECRET=${SECRET}`,
  "",
].join("\n");
/** As install-unraid.sh wrote them before the status door (#886): no STATUS_PORT line. */
const SERVICE_ENV_BEFORE_STATUS = `${SERVICE_ENV_BEFORE_STATE}STATE_FILE=/state/dispatcher.json\n`;
const SERVICE_ENV = `${SERVICE_ENV_BEFORE_STATUS}STATUS_PORT=8792\n`;
/** The dispatcher container's health check (#886), as `docker run` is given it. */
const HEALTH = {
  "health-cmd": "wget -q -T 5 -O /dev/null http://127.0.0.1:8790/health || exit 1",
  "health-interval": "30s",
  "health-timeout": "10s",
  "health-retries": "3",
};
const HEALTH_FLAGS = `--health-cmd ${HEALTH["health-cmd"]} --health-interval 30s --health-timeout 10s --health-retries 3`;
const DISPATCHER_CMD = "node /app/pkg/node_modules/@jeffwlawson/agent-workflows/dist/cli.js dispatcher";

/**
 * The dispatcher's container the run starts with (#691): as install-unraid.sh
 * makes it, one made before the state file (#618), with no `/state` mount and
 * no `STATE_FILE`, one made before the status door (#886), with no health
 * check and no `STATUS_PORT`, one with no health check alone, one on another
 * image, or none.
 */
type Container = "clean" | "before-state" | "before-status" | "no-health" | "other-image" | "missing";

// FAKE_BROKEN_VERSION is a release whose dispatcher, once it runs, reports another secret.
const CHECK_UNRAID = `#!/usr/bin/env bash
running=$(cat "$FAKE/state/dispatcher-running")
fp=\${FAKE_FP_UNRAID:-0123456789abcdef}
if [ "$running" = "\${FAKE_BROKEN_VERSION:-}" ]; then fp=ffffffffffffffff; fi
echo "  INFO  dispatcher version: $running (the box's check prints the worker's: they must match)"
echo "  INFO  shared secret fingerprint: $fp (the box's check prints its own: they must match)"
exit "\${FAKE_CHECK_UNRAID_STATUS:-0}"
`;
// With no terminal on the box's end of ssh, its lines arrive as written.
const CHECK_BOX = `#!/usr/bin/env bash
printf '  INFO  worker version: %s (check-unraid.sh prints the other)\\n' "\${FAKE_BOX_VERSION:-$(cat "$FAKE/state/worker-running")}"
printf '  INFO  shared secret fingerprint: %s (check-unraid.sh prints its own: they must match)\\n' "\${FAKE_FP_BOX:-0123456789abcdef}"
`;

const FAKE_FETCH = `import * as fs from "node:fs";
const state = process.env.FAKE + "/state";
const file = process.env.FAKE + "/held-answers.json";
const answers = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [{ status: 200, body: { jobs: [] } }];
globalThis.fetch = async (url, init) => {
  const asked = fs.existsSync(state + "/held-requests") ? fs.readFileSync(state + "/held-requests", "utf8").split("\\n").filter(Boolean).length : 0;
  fs.appendFileSync(state + "/held-requests", JSON.stringify({ url: String(url), method: init.method, headers: init.headers, body: init.body }) + "\\n");
  const answer = answers[Math.min(asked, answers.length - 1)];
  if (answer === "unreachable") throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
  return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), { status: answer.status });
};
`;

type HeldAnswer = { readonly status: number; readonly body: unknown } | "unreachable";

const heldJobs = (...jobs: readonly [string, string, number][]): HeldAnswer => ({
  status: 200,
  body: { jobs: jobs.map(([workflow, repo, number], index) => ({ id: `job-${index}`, workflow, repo, number })) },
});

const pkgJson = (version: string, extra = ""): string =>
  `{\n  "name": "${NAME}",\n  "version": "${version}",${extra}\n  "type": "module"\n}\n`;

interface Setup {
  readonly conf?: string;
  readonly installedExtra?: string;
  readonly digest?: string;
  /** No package installed on either machine yet, as before a first install. */
  readonly fresh?: boolean;
  /** What the worker's held door answers, question by question; unset, it holds nothing. */
  readonly held?: readonly HeldAnswer[];
  /** The dispatcher's container; unset, as install-unraid.sh makes it. */
  readonly container?: Container;
  /** service.env as it is; unset, as install-unraid.sh writes it, or without STATE_FILE for a container made before it. */
  readonly serviceEnv?: string;
  /** The version both machines have installed and run; unset, 1.2.2. */
  readonly installed?: string;
}

/**
 * The worker's unit as install-box.sh writes it, starting the worker through
 * current (#901), or as a release from before it did, from the prefix itself.
 */
const writeUnit = (root: string, from: "current" | "prefix"): void => {
  const pkg = path.join(root, "opt", ...(from === "current" ? ["current"] : []), path.dirname(INSTALLED_PATH));
  fs.writeFileSync(
    path.join(root, "unit"),
    `[Unit]\nDescription=agent-workflows service worker\n\n[Service]\nUser=worker\nExecStart=/usr/local/bin/node ${pkg}/dist/cli.js worker\nRestart=always\n`,
  );
};

/** Writes the container the stubbed docker answers inspect from, as `docker run -d` would leave it. */
const writeContainer = (root: string, container: Container, serviceEnv: string): void => {
  if (container === "missing") return;
  const dir = path.join(root, "state", "container");
  fs.mkdirSync(dir);
  const appdata = path.join(root, "appdata");
  const settings = serviceEnv.split("\n").filter((line) => line !== "");
  const answers: Record<string, string> = {
    image: container === "other-image" ? "node:22-alpine" : "node:24-alpine",
    network: "host",
    restart: "unless-stopped",
    user: "99:100",
    workdir: "/tmp",
    cmd: DISPATCHER_CMD,
    env: ["HOME=/tmp", "TZ=UTC", ...settings].join("\n"),
    mounts: [`${appdata} /app false`, ...(container === "before-state" ? [] : [`${appdata}/state /state true`])].join("\n"),
    ...(container === "clean" || container === "other-image" ? HEALTH : {}),
  };
  for (const [name, answer] of Object.entries(answers)) fs.writeFileSync(path.join(dir, name), `${answer}\n`);
};

// Removed once the file is done rather than after each test: the tests run
// concurrently, and an afterEach would remove the scratch of a test still running.
const scratches: string[] = [];
afterAll(() => {
  for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const setUp = (setup: Setup = {}): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-upgrade-"));
  scratches.push(root);
  for (const dir of ["box-home", "bin", "state", "release", "stage", "opt", "home"]) {
    fs.mkdirSync(path.join(root, dir));
  }
  // The deploy tree as the host keeps it, but for the box's optional scripts,
  // which a test copies in where it wants them.
  copyDeployTree(path.join(root, "svc"), ["box/runs.sh", "box/install-box.sh"]);
  fs.writeFileSync(path.join(root, "svc", "host", "unraid", "check-unraid.sh"), CHECK_UNRAID);
  fs.writeFileSync(path.join(root, "svc", "box", "check-box.sh"), CHECK_BOX);
  fs.writeFileSync(path.join(root, "fetch.mjs"), FAKE_FETCH);
  // The terminal the operator types the box's sudo password at.
  fs.writeFileSync(path.join(root, "tty"), `${SUDO_PASSWORD}\n`);
  if (setup.held !== undefined) fs.writeFileSync(path.join(root, "held-answers.json"), JSON.stringify(setup.held));
  fs.writeFileSync(
    path.join(root, "svc", "agent-service.conf"),
    [
      `APPDATA=${root}/appdata`,
      `PREFIX=${root}/opt`,
      `STAGE_DIR=${root}/stage`,
      `BOX_IP=box.example`,
      `BOX_SSH_USER=admin`,
      `FIREWALL_DIR=${root}/firewall`,
      setup.conf ?? `PACKAGE_SOURCE=owner/repo`,
      "",
    ].join("\n"),
  );
  for (const [name, body] of Object.entries(STUBS)) {
    const stub = path.join(root, "bin", name);
    fs.writeFileSync(stub, `#!/usr/bin/env bash\necho "${name} $*" >>"$FAKE/state/calls"\n${body}\n`);
    fs.chmodSync(stub, 0o755);
  }
  // The dispatcher's one install prefix, and the box's folder per version with
  // current naming the one its worker runs (#901); with nothing installed yet,
  // current names a folder that is not there.
  const box = setup.installed ?? "1.2.2";
  for (const prefix of ["appdata/pkg", `opt/versions/${box}`]) {
    const installed = path.join(root, prefix, INSTALLED_PATH);
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    if (setup.fresh !== true) fs.writeFileSync(installed, pkgJson(box, setup.installedExtra ?? ""));
  }
  if (setup.fresh === true) fs.rmSync(path.join(root, "opt", "versions"), { recursive: true });
  fs.symlinkSync(path.join("versions", box), path.join(root, "opt", "current"));
  writeUnit(root, "current");
  // The dispatcher's install prefix, whose one dependency is the package.
  if (setup.fresh !== true) {
    fs.writeFileSync(path.join(root, "appdata", "pkg", "package.json"), `{\n  "dependencies": {\n    "${NAME}": "${setup.installed ?? "1.2.2"}"\n  }\n}\n`);
  }
  const container = setup.container ?? "clean";
  const serviceEnv =
    setup.serviceEnv ?? (container === "before-state" ? SERVICE_ENV_BEFORE_STATE : container === "before-status" ? SERVICE_ENV_BEFORE_STATUS : SERVICE_ENV);
  fs.mkdirSync(path.join(root, "appdata"), { recursive: true });
  fs.writeFileSync(path.join(root, "appdata", "service.env"), serviceEnv, { mode: 0o600 });
  fs.writeFileSync(path.join(root, "appdata", "app.pem"), "the App's key\n", { mode: 0o600 });
  writeContainer(root, container, serviceEnv);
  fs.writeFileSync(path.join(root, "state", "dispatcher-running"), `${setup.installed ?? "1.2.2"}\n`);
  fs.writeFileSync(path.join(root, "state", "worker-running"), `${setup.installed ?? "1.2.2"}\n`);
  const tarball = pkgJson("1.2.3");
  fs.writeFileSync(path.join(root, "release", TARBALL), tarball);
  const digest = setup.digest ?? createHash("sha256").update(tarball).digest("hex");
  fs.writeFileSync(path.join(root, "release", `${TARBALL}.sha256`), `${digest}  ${TARBALL}\n`);
  return root;
};

const run = (root: string, env: Record<string, string> = {}, args: readonly string[] = ["1.2.3"]) => runScript(root, "unraid/upgrade.sh", args, env);

/**
 * Runs `script` as `spawnSync` did, but without blocking the worker, so the
 * file's tests run concurrently (#271): stdin closed at once, the exit status
 * reported as `status` (`null` where a signal ended it), and the same
 * `SUBPROCESS_TIMEOUT` bound, which throws where it fires.
 */
const runScript = async (root: string, script: string, args: readonly string[], env: Record<string, string> = {}) => {
  const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(
      "bash",
      [path.join(root, "svc", script), ...args],
      {
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT,
        env: {
          PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
          HOME: path.join(root, "home"),
          TMPDIR: os.tmpdir(),
          FAKE: root,
          PROMPT_TTY: path.join(root, "tty"),
          ...env,
        },
      },
      (error, stdout, stderr) => {
        if (error === null) resolve({ status: 0, stdout, stderr });
        else if (typeof error.code === "number") resolve({ status: error.code, stdout, stderr });
        else if (error.signal != null && !error.killed) resolve({ status: null, stdout, stderr });
        else reject(error);
      },
    );
    child.stdin?.end();
  });
  const callsFile = path.join(root, "state", "calls");
  const calls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split("\n") : [];
  return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
};

const running = (root: string, machine: "dispatcher" | "worker"): string =>
  fs.readFileSync(path.join(root, "state", `${machine}-running`), "utf8").trim();
const installed = (root: string, prefix: string): string =>
  fs.readFileSync(path.join(root, prefix, INSTALLED_PATH), "utf8").match(/"version": "([^"]*)"/)?.[1] ?? "";

/** The npm prefix of each install on the box, in turn: the dispatcher's go through docker. */
const boxInstalls = (root: string, calls: readonly string[]): string[] =>
  calls.filter((call) => call.startsWith("npm ")).map((call) => call.match(/--prefix (\S+)/)?.[1] ?? "");
/** What current named at each restart of the worker, in turn (#901). */
const currentAtRestarts = (root: string): string[] => {
  const file = path.join(root, "state", "current-at-restart");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
};

/** What changes a machine: an install or a restart on either. */
const touches = (calls: readonly string[]): string[] =>
  calls.filter((call) => /^(npm|systemctl restart|docker (run|restart))/.test(call));

describe("upgrade.sh", { concurrent: true }, () => {
  it("moves both machines to the version from the release's tarball, with no token", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root);

    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect(output).not.toMatch(/token/i);
    expect(calls.filter((call) => call.startsWith("curl")).map((call) => call.split(" ").at(-1))).toEqual([
      "https://github.com/owner/repo/releases/download/v1.2.3/agent-service-1.2.3.tgz",
      `https://github.com/owner/repo/releases/download/v1.2.3/${TARBALL}`,
      `https://github.com/owner/repo/releases/download/v1.2.3/${TARBALL}.sha256`,
    ]);
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.3", "1.2.3"]);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
    // Both installs, then the worker's restart, then the dispatcher's.
    expect(touches(calls).map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual([
      "npm install",
      "docker run",
      "systemctl restart",
      "docker restart",
    ]);
    // The staging directory under STAGE_DIR is removed however the run ends.
    expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
  });

  it("downloads over https only, redirects included", async () => {
    const { status, calls } = await run(setUp());

    expect(status).toBe(0);
    const downloads = calls.filter((call) => call.startsWith("curl "));
    expect(downloads).toHaveLength(3);
    for (const call of downloads) expect(call).toContain("--proto =https --proto-redir =https");
  });

  it("stops before restarting the dispatcher when the worker's restart fails, and names the commands that finish", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root, { FAKE_WORKER_RESTART_FAIL: "1" });

    expect(status).toBe(1);
    expect(calls.filter((call) => call.startsWith("docker restart"))).toEqual([]);
    expect(running(root, "dispatcher")).toBe("1.2.2");
    expect(output).toContain("the dispatcher was not restarted");
    expect(output).toMatch(/ssh -o UserKnownHostsFile=\S+\/svc\/known_hosts -o StrictHostKeyChecking=accept-new -t admin@box\.example 'sudo bash ~\/upgrade-box\.sh --restart 1\.2\.3'/);
    expect(output).toContain(`bash ${root}/svc/host/unraid/upgrade-unraid.sh --restart 1.2.3`);
    expect(output).not.toContain("got 409 from the worker, for about");
  });

  it("names the command that finishes when the dispatcher's restart fails after the worker's", async () => {
    const root = setUp();
    const { status, output } = await run(root, { FAKE_DISPATCHER_RESTART_FAIL: "1" });

    expect(status).toBe(1);
    expect(running(root, "worker")).toBe("1.2.3");
    expect(output).toContain(`Fix the cause, then finish on Unraid: bash ${root}/svc/host/unraid/upgrade-unraid.sh --restart 1.2.3`);
    expect(output).not.toContain("got 409 from the worker, for about");
  });

  it("names the earlier version as the way back when the install on Unraid fails", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root, { FAKE_UNRAID_INSTALL_FAIL: "1" });

    expect(status).toBe(1);
    expect(calls.filter((call) => /^(systemctl|docker) restart/.test(call))).toEqual([]);
    // In its own folder, beside the one the worker runs, which current still names (#901).
    expect([installed(root, "opt/versions/1.2.3"), installed(root, "opt/current")]).toEqual(["1.2.3", "1.2.2"]);
    expect(output).toContain(`To put the box back instead: bash ${root}/svc/agent-service.sh upgrade 1.2.2.`);
    // An earlier release may carry no tarball, and no script installs one of those.
    expect(output).toContain("older release may not.\nA release published before its tarball was attached to it cannot be rolled back to by script.");
    expect(output).not.toContain("install-box.sh");
  });

  it("names the same way back when the install on the box fails", async () => {
    const root = setUp();
    fs.rmSync(path.join(root, "bin", "npm"));
    fs.writeFileSync(path.join(root, "bin", "npm"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    const { status, output, calls } = await run(root);

    expect(status).toBe(1);
    expect(calls.filter((call) => call.startsWith("docker"))).toEqual([]);
    expect(output).toContain("The install on the box stopped: read its output above (a mistyped sudo password is enough).");
    expect(output).toContain(`To put the box back instead: bash ${root}/svc/agent-service.sh upgrade 1.2.2.`);
    expect(output).toContain("cannot be rolled back to by script.");
    expect(output).not.toContain("install-box.sh");
  });

  it("says which files may already be on the box when the copy fails partway", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root, { FAKE_SCP_FAIL_AT: "check-box.sh" });

    expect(status).toBe(2);
    expect(output).toContain(`Could not copy all of ${TARBALL} ${TARBALL}.sha256 upgrade-box.sh check-box.sh agent-service.conf`);
    expect(output).toContain("Some may already be there");
    expect(output).not.toContain("Nothing was changed");
    expect(touches(calls)).toEqual([]);
  });

  it("copies the run index to the box where it is in box/", async () => {
    const root = setUp();
    fs.copyFileSync(deployFile("box/runs.sh"), path.join(root, "svc", "box", "runs.sh"));
    const { status, output } = await run(root);

    expect(status).toBe(0);
    expect(output).toContain(`Copied ${TARBALL} ${TARBALL}.sha256 upgrade-box.sh check-box.sh runs.sh agent-service.conf to `);
    expect(fs.readFileSync(path.join(root, "box-home", "runs.sh"), "utf8")).toBe(fs.readFileSync(deployFile("box/runs.sh"), "utf8"));
  });

  it("copies install-box.sh and the helper it installs to the box where it is in box/, and runs it nowhere", async () => {
    const root = setUp();
    fs.copyFileSync(deployFile("box/install-box.sh"), path.join(root, "svc", "box", "install-box.sh"));
    const { status, output, calls } = await run(root);

    expect(status).toBe(0);
    expect(output).toContain(`Copied ${TARBALL} ${TARBALL}.sha256 upgrade-box.sh check-box.sh install-box.sh agent-box-ctl agent-service.conf to `);
    expect(fs.readFileSync(path.join(root, "box-home", "install-box.sh"))).toEqual(fs.readFileSync(deployFile("box/install-box.sh")));
    // Copied for a person to run when a release says to: no command sent to the box names it.
    const named = calls.filter((call) => /^(ssh|scp) /.test(call) && call.includes("install-box.sh"));
    expect(named).toHaveLength(1);
    expect(named[0]).toMatch(/^scp /);
  });

  it("upgrades without install-box.sh in box/, copying the rest", async () => {
    const root = setUp();
    fs.rmSync(path.join(root, "svc", "box", "install-box.sh"), { force: true });
    const { status, output } = await run(root);

    expect(status).toBe(0);
    expect(output).toContain(`Copied ${TARBALL} ${TARBALL}.sha256 upgrade-box.sh check-box.sh agent-service.conf to `);
    expect(fs.existsSync(path.join(root, "box-home", "install-box.sh"))).toBe(false);
  });

  it("upgrades onto machines with no package installed yet, printing no stray error", async () => {
    const root = setUp({ fresh: true, conf: `PACKAGE_SOURCE=owner/repo\nPACKAGE_NAME=${NAME}` });
    const { status, output } = await run(root);

    expect(output).not.toMatch(/no such file/i);
    expect(output).toContain("Installed now: none. Moving to 1.2.3.");
    expect(status).toBe(0);
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.3", "1.2.3"]);
  });

  it("refuses with no package installed and no PACKAGE_NAME, printing no stray error", async () => {
    const { status, output } = await run(setUp({ fresh: true }));

    expect(status).toBe(2);
    expect(output).not.toMatch(/no such file/i);
    expect(output).toContain("set PACKAGE_NAME");
  });

  it("says, with --now, that the worker's restart drops its queue, and how long the 409 window lasted", async () => {
    const { output } = await run(setUp(), {}, ["--now", "1.2.3"]);

    expect(output).toContain("Restarting the worker drops any job queued in it: its queue is in memory.");
    expect(output).toMatch(/the dispatcher got 409 from the worker, for about \d+ seconds/);
  });

  describe("waiting for the worker to hold no job (#602)", () => {
    const held = (root: string) => {
      const file = path.join(root, "state", "held-requests");
      return fs.existsSync(file)
        ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { url: string; method: string; headers: Record<string, string>; body: string })
        : [];
    };
    const restarts = (calls: readonly string[]) => calls.filter((call) => /^(systemctl|docker) restart/.test(call));
    const sleeps = (calls: readonly string[]) => calls.filter((call) => call.startsWith("sleep "));

    it("restarts at once where the worker holds no job, having asked once", async () => {
      const root = setUp();
      const { status, output, calls } = await run(root);

      expect(status).toBe(0);
      expect(output).toContain("The worker holds no job.");
      expect(held(root)).toHaveLength(1);
      expect(sleeps(calls)).toEqual([]);
      expect(restarts(calls).map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual(["systemctl restart", "docker restart"]);
      // After the installs, before either restart.
      const asked = calls.findIndex((call) => call.startsWith("docker exec"));
      expect(asked).toBeGreaterThan(calls.findIndex((call) => call.startsWith("docker run")));
      expect(asked).toBeLessThan(calls.findIndex((call) => call.startsWith("systemctl restart")));
      expect(output).toContain("dispatcher's scan dispatches it again");
    });

    it("asks the held door a signed read that names no instance, with the secret on no command line and in no output", async () => {
      const root = setUp();
      const { status, output, calls } = await run(root);

      expect(status).toBe(0);
      const [request] = held(root);
      expect(request?.url).toBe("http://box.example:8787/held");
      expect(request?.method).toBe("POST");
      const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["asked"]);
      expect(Number.isNaN(Date.parse(String(body["asked"])))).toBe(false);
      expect(request?.headers["x-signature-256"]).toBe(`sha256=${createHmac("sha256", SECRET).update(request?.body ?? "").digest("hex")}`);
      expect(calls.find((call) => call.startsWith("docker exec"))).toBe("docker exec -i agent-dispatcher node --input-type=module -");
      expect(calls.join("\n")).not.toContain(SECRET);
      expect(output).not.toContain(SECRET);
    });

    it("waits while the worker holds a job, printing it and each change, and restarts once it holds none", async () => {
      const root = setUp({
        held: [
          heldJobs(["implement", "owner/repo", 12], ["review", "owner/repo", 14]),
          heldJobs(["implement", "owner/repo", 12], ["review", "owner/repo", 14]),
          heldJobs(["review", "owner/repo", 14]),
          heldJobs(),
        ],
      });
      const { status, output, calls } = await run(root);

      expect(status).toBe(0);
      expect(output).toContain("The worker holds 2 job(s); waiting up to 90 minutes for it to hold none:\n  implement on owner/repo#12\n  review on owner/repo#14\n");
      expect(output).toContain("The worker now holds 1 job(s):\n  review on owner/repo#14\n");
      expect(output.match(/implement on owner\/repo#12/g)).toHaveLength(1);
      expect(output).toContain("The worker holds no job now, after about 1 minutes.");
      expect(held(root)).toHaveLength(4);
      expect(sleeps(calls)).toEqual(["sleep 30", "sleep 30", "sleep 30"]);
      const lastAsked = calls.findLastIndex((call) => call.startsWith("docker exec -i"));
      expect(restarts(calls)).toHaveLength(2);
      expect(calls.findIndex((call) => call.startsWith("systemctl restart"))).toBeGreaterThan(lastAsked);
      expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
    });

    it("prints a heartbeat at a fixed interval while nothing held changes", async () => {
      const same = heldJobs(["fix", "owner/repo", 7]);
      const root = setUp({ held: [...Array.from({ length: 11 }, () => same), heldJobs()] });
      const { status, output } = await run(root);

      expect(status).toBe(0);
      expect(output.match(/Still waiting/g)).toHaveLength(1);
      expect(output).toContain("Still waiting, 5 of 90 minutes: the worker holds the same 1 job(s).");
    });

    it("restarts nothing past the bound, naming what is held, re-running and --now", async () => {
      const root = setUp({ conf: "PACKAGE_SOURCE=owner/repo\nIDLE_WAIT_MINUTES=1", held: [heldJobs(["implement-prd", "owner/repo", 3])] });
      const { status, output, calls } = await run(root);

      expect(status).toBe(1);
      expect(restarts(calls)).toEqual([]);
      expect(sleeps(calls)).toHaveLength(2);
      expect(output).toContain("The worker still holds 1 job(s) after 1 minutes:\n  implement-prd on owner/repo#3\n");
      expect(output).toContain("Both machines have 1.2.3 installed, and neither service was restarted.");
      expect(output).toContain("Run upgrade.sh 1.2.3 again later, or run upgrade.sh --now 1.2.3");
      expect([installed(root, "appdata/pkg"), installed(root, "opt/versions/1.2.3"), installed(root, "opt/current")]).toEqual(["1.2.3", "1.2.3", "1.2.2"]);
      expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.2", "1.2.2"]);
    });

    it("with --now, restarts without asking the worker", async () => {
      const root = setUp({ held: [heldJobs(["implement", "owner/repo", 12])] });
      const { status, output, calls } = await run(root, {}, ["--now", "1.2.3"]);

      expect(status).toBe(0);
      expect(calls.filter((call) => call.startsWith("docker exec -i"))).toEqual([]);
      expect(held(root)).toEqual([]);
      expect(output).toContain("--now: not asking the worker");
      expect(restarts(calls)).toHaveLength(2);
    });

    it.each([[[]], [["1.2.3", "--later"]], [["--now"]], [["1.2.3", "1.2.4"]]])("refuses %j with the usage line", async (args) => {
      const root = setUp();
      const { status, output, calls } = await run(root, {}, args);

      expect(status).toBe(2);
      expect(output).toContain("Usage: bash ");
      expect(output).toContain("[--now] [--sync-box] [--no-fleet-check] latest|<version>");
      expect(calls).toEqual([]);
    });

    it.each<[string, HeldAnswer, string]>([
      ["an unreachable worker", "unreachable", "the worker could not be reached at http://box.example:8787/held: connect ECONNREFUSED"],
      ["a refused signature", { status: 401, body: { refusal: "bad signature" } }, "the worker refused the question's signature (401: bad signature): the dispatcher's WORKER_SECRET is not the worker's"],
      ["a refused question", { status: 400, body: { refusal: "`asked` is not a time" } }, "the worker answered 400: `asked` is not a time"],
      ["an answer that is not a list", { status: 200, body: { jobs: "none" } }, "the worker's answer is not a list of jobs"],
      ["an answer that is not JSON", { status: 200, body: "<html>" }, "the worker's answer is not a list of jobs"],
    ])("stops before either restart on %s, naming --now", async (_, answer, reason) => {
      const root = setUp({ held: [answer] });
      const { status, output, calls } = await run(root);

      expect(status).toBe(1);
      expect(output).toContain(`Could not tell which jobs the worker holds: ${reason}.`);
      expect(output).toContain("Both machines have 1.2.3 installed, and neither service was restarted.");
      expect(output).toContain("run upgrade.sh --now 1.2.3");
      expect(restarts(calls)).toEqual([]);
      expect(output).not.toContain(SECRET);
    });

    it("stops on a worker it cannot ask partway through the wait", async () => {
      const root = setUp({ held: [heldJobs(["fix", "owner/repo", 7]), "unreachable"] });
      const { status, output, calls } = await run(root);

      expect(status).toBe(1);
      expect(output).toContain("Could not tell which jobs the worker holds, after waiting 0 minutes: the worker could not be reached");
      expect(output).toContain("--now");
      expect(restarts(calls)).toEqual([]);
    });

    it("stops where the dispatcher's container cannot be asked", async () => {
      const root = setUp();
      fs.writeFileSync(path.join(root, "bin", "docker"), fs.readFileSync(path.join(root, "bin", "docker"), "utf8").replace("  exec)\n", "  exec)\n    echo 'Error: container agent-dispatcher is not running' >&2; exit 1\n"));
      const { status, output, calls } = await run(root);

      expect(status).toBe(1);
      expect(output).toContain("the dispatcher's container, agent-dispatcher, could not be asked to ask it: Error: container agent-dispatcher is not running.");
      expect(output).toContain("--now");
      expect(restarts(calls)).toEqual([]);
    });

    it("says a worker with no held door cannot tell, and goes on once", async () => {
      const root = setUp({ held: [{ status: 404, body: { refusal: "no such door" } }] });
      const { status, output, calls } = await run(root);

      expect(status).toBe(0);
      expect(output).toContain("whether it holds a job cannot be told. Going on without waiting.");
      expect(output).toContain("Restarting the worker drops any job queued in it: its queue is in memory.");
      expect(held(root)).toHaveLength(1);
      expect(sleeps(calls)).toEqual([]);
      expect(restarts(calls)).toHaveLength(2);
    });

    it("refuses an IDLE_WAIT_MINUTES that is not a whole number", async () => {
      const root = setUp({ conf: "PACKAGE_SOURCE=owner/repo\nIDLE_WAIT_MINUTES=an-hour" });
      const { status, output, calls } = await run(root);

      expect(status).toBe(2);
      expect(output).toContain("IDLE_WAIT_MINUTES");
      expect(calls).toEqual(["id -u"]);
    });
  });

  it("reaches the box with host keys beside the conf, accept-new, and nothing under ~/.ssh", async () => {
    const { status, calls } = await run(setUp());
    expect(status).toBe(0);

    const remote = calls.filter((call) => /^(ssh|scp) /.test(call));
    expect(remote.length).toBeGreaterThan(0);
    for (const call of remote) {
      expect(call).toContain(`-o UserKnownHostsFile=`);
      expect(call).toMatch(/UserKnownHostsFile=\S+\/svc\/known_hosts /);
      expect(call).toContain("-o StrictHostKeyChecking=accept-new");
      expect(call).not.toContain(".ssh");
      expect(call).not.toContain("StrictHostKeyChecking=no");
      expect(call).toContain("admin@box.example");
    }
    // No box command has a terminal (#690): its sudo reads the password on stdin.
    expect(remote.filter((call) => call.includes(" -t "))).toEqual([]);
  });

  describe("one connection and one sudo password (#690)", () => {
    const remote = (calls: readonly string[]) => calls.filter((call) => /^(ssh|scp) /.test(call));
    const controlPath = (call: string): string | undefined => call.match(/-o ControlPath=(\S+)/)?.[1];

    it("opens one master connection, which every other ssh and scp shares, and closes it", async () => {
      const { status, calls } = await run(setUp());

      expect(status).toBe(0);
      const masters = calls.filter((call) => call.startsWith("ssh ") && / -M -N -f /.test(call));
      expect(masters).toHaveLength(1);
      const [master] = masters;
      const path_ = controlPath(master ?? "");
      expect(path_).toMatch(/\/%C$/);
      // A keepalive, so a dropped connection is noticed rather than waited on (#693).
      expect(master).toContain("-o ServerAliveInterval=15 ");
      const rest = remote(calls).filter((call) => call !== master);
      expect(rest.length).toBeGreaterThan(0);
      for (const call of rest) expect(controlPath(call)).toBe(path_);
      // Opened before the copy, and asked to exit last.
      expect(remote(calls)[0]).toBe(master);
      expect(remote(calls).at(-1)).toMatch(/^ssh .* -O exit admin@box\.example$/);
    });

    it.each<[string, () => string, Record<string, string>, number]>([
      ["a successful run", () => setUp(), {}, 0],
      ["a failed run", () => setUp(), { FAKE_WORKER_RESTART_FAIL: "1" }, 1],
      ["an interrupted run", () => setUp({ held: [heldJobs(["fix", "owner/repo", 7])] }), { FAKE_INTERRUPT: "1" }, 143],
    ])("keeps the socket in a private directory outside the conf's and /boot, gone after %s", async (_, make, env, expected) => {
      const root = make();
      const { status, calls } = await run(root, env);

      expect(status).toBe(expected);
      const [recorded] = fs.readFileSync(path.join(root, "state", "control-dirs"), "utf8").trim().split("\n");
      const [mode, dir] = (recorded ?? "").split(" ");
      expect(mode).toBe("700");
      expect(dir).toBe(path.dirname(controlPath(calls.find((call) => / -M /.test(call)) ?? "") ?? ""));
      // Under /tmp, whatever TMPDIR is: a long TMPDIR overflows a socket's path (#693).
      expect(path.dirname(dir ?? "")).toBe("/tmp");
      expect(path.basename(dir ?? "")).toMatch(/^agent-upgrade\.\w{6}$/);
      expect(dir?.startsWith(path.join(root, "svc"))).toBe(false);
      expect(dir?.startsWith("/boot")).toBe(false);
      expect(fs.existsSync(dir ?? "")).toBe(false);
      expect(calls.filter((call) => / -O exit /.test(call))).toHaveLength(1);
      expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
    });

    it("keeps the socket under /tmp where TMPDIR is too long for a socket's path", async () => {
      const root = setUp();
      const long = path.join(root, "t".repeat(120));
      fs.mkdirSync(long);
      const { status, calls } = await run(root, { TMPDIR: long });

      expect(status).toBe(0);
      expect(path.dirname(path.dirname(controlPath(calls.find((call) => / -M /.test(call)) ?? "") ?? ""))).toBe("/tmp");
      expect(fs.readdirSync(long)).toEqual([]);
    });

    it("removes the staging folder where the private directory cannot be made, the cleanup set before either", async () => {
      const root = setUp();
      fs.writeFileSync(
        path.join(root, "bin", "mktemp"),
        `#!/usr/bin/env bash\ncase "$*" in *agent-upgrade.*) exit 1 ;; esac\nPATH=\${PATH#*:} exec mktemp "$@"\n`,
        { mode: 0o755 },
      );
      const { status, calls } = await run(root);

      expect(status).not.toBe(0);
      expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
      expect(calls.filter((call) => /^(ssh|scp) /.test(call))).toEqual([]);
    });

    it("goes on, a connection a step, where the master cannot be opened", async () => {
      const root = setUp();
      const { status, output } = await run(root, { FAKE_MASTER_STATUS: "255" });

      expect(status).toBe(0);
      expect(output).toContain("Could not open one shared connection to admin@box.example");
      expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    });

    it("reads the sudo password once and hands it to each box sudo on stdin, never on a command line, in output or in a file", async () => {
      const root = setUp();
      const { status, output, calls } = await run(root);

      expect(status).toBe(0);
      // The install, the restart and the check each ran sudo, which read it.
      const sudos = calls.filter((call) => call.startsWith("sudo -S "));
      expect(sudos.map((call) => call.split(" ").slice(0, 5).join(" "))).toEqual([
        "sudo -S -p  bash",
        "sudo -S -p  bash",
        "sudo -S -p  bash",
      ]);
      expect(fs.readFileSync(path.join(root, "state", "sudo-reads"), "utf8").trim().split("\n")).toHaveLength(3);
      // What sudo runs has its stdin closed once sudo has read the password (#693).
      for (const call of sudos) expect(call).toMatch(/^sudo -S -p {2}bash -c exec "\$@" <\/dev\/null _ bash \//);
      expect(output.match(/admin@box\.example's sudo password: /g)).toHaveLength(1);
      expect(calls.join("\n")).not.toContain(SUDO_PASSWORD);
      expect(output).not.toContain(SUDO_PASSWORD);
      const files = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
          const full = path.join(dir, entry.name);
          return entry.isDirectory() ? files(full) : entry.isFile() ? [full] : [];
        });
      // The terminal and the sudo stub hold it before the run starts; any other file is the run's.
      const leaving = files(root).filter((file) => ![path.join(root, "tty"), path.join(root, "bin", "sudo")].includes(file));
      expect(leaving.filter((file) => fs.readFileSync(file, "utf8").includes(SUDO_PASSWORD))).toEqual([]);
    });

    it("parses the box's check, which comes through no terminal, with no carriage return to strip", async () => {
      const { status, output } = await run(setUp());

      expect(status).toBe(0);
      expect(output).toContain("worker version:            1.2.3\n");
      expect(output).toContain("box secret fingerprint:    0123456789abcdef\n");
    });

    it("with no terminal to read the password from, fails the step whose sudo wants one, naming the terminal and the commands that finish", async () => {
      const root = setUp();
      const { status, output, calls } = await run(root, { PROMPT_TTY: path.join(root, "no-such-terminal"), FAKE_SUDO_NOPASSWD: "--install" });

      expect(status).toBe(1);
      expect([installed(root, "opt/versions/1.2.3"), installed(root, "opt/current")]).toEqual(["1.2.3", "1.2.2"]);
      expect(output).not.toContain("sudo password: ");
      expect(output).toContain("There was no terminal to read the box's sudo password from");
      expect(output).toContain("run upgrade.sh from a terminal");
      expect(output).toContain("the dispatcher was not restarted");
      expect(output).toMatch(/-t admin@box\.example 'sudo bash ~\/upgrade-box\.sh --restart 1\.2\.3'/);
      expect(calls.filter((call) => call.startsWith("docker restart"))).toEqual([]);
    });

    it("uses a mode 600 copy of the key BOX_SSH_KEY names for every ssh and scp, removed at the end, the original untouched", async () => {
      const root = setUp();
      const key = path.join(root, "svc", "box_key");
      fs.writeFileSync(key, "a private key\n", { mode: 0o644 });
      fs.chmodSync(key, 0o644);
      const conf = path.join(root, "svc", "agent-service.conf");
      fs.appendFileSync(conf, `BOX_SSH_KEY=${key}\n`);
      const { status, output, calls } = await run(root);

      expect(status).toBe(0);
      const copy = calls.find((call) => call.startsWith("ssh "))?.match(/ -i (\S+)/)?.[1] ?? "";
      const dir = path.dirname(controlPath(calls.find((call) => call.startsWith("ssh ")) ?? "") ?? "");
      expect(copy).toBe(path.join(dir, "key"));
      for (const call of remote(calls)) {
        expect(call).toContain(` -i ${copy} `);
        expect(call).not.toContain(` -i ${key} `);
      }
      const modes = fs.readFileSync(path.join(root, "state", "key-modes"), "utf8").trim().split("\n");
      expect(modes).toHaveLength(remote(calls).length);
      for (const line of modes) expect(line).toBe(`600 ${copy}`);
      expect(fs.existsSync(copy)).toBe(false);
      expect(fs.statSync(key).mode & 0o777).toBe(0o644);
      expect(fs.readFileSync(key, "utf8")).toBe("a private key\n");
      // The commands for an operator to paste name the original: the copy is gone by then.
      expect(output).not.toContain(copy);
    });

    it("pastes the original key, not the copy, into the commands that finish", async () => {
      const root = setUp();
      const key = path.join(root, "svc", "box_key");
      fs.writeFileSync(key, "a private key\n");
      fs.appendFileSync(path.join(root, "svc", "agent-service.conf"), `BOX_SSH_KEY=${key}\n`);
      const { status, output } = await run(root, { FAKE_WORKER_RESTART_FAIL: "1" });

      expect(status).toBe(1);
      expect(output).toContain(`-i ${key} -t admin@box.example 'sudo bash ~/upgrade-box.sh --restart 1.2.3'`);
      expect(output).not.toContain("ControlPath");
    });
  });

  it("stops before either machine is touched when the tarball does not match its .sha256", async () => {
    const root = setUp({ digest: "0".repeat(64) });
    const { status, output, calls } = await run(root);

    expect(status).not.toBe(0);
    expect(output).toContain("does not match its .sha256");
    expect(output).toContain("Nothing was changed on either machine.");
    expect(calls.filter((call) => /^(ssh|scp) /.test(call))).toEqual([]);
    expect(touches(calls)).toEqual([]);
  });

  it("stops before either machine is touched when the tarball arrives on the box changed", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root, { FAKE_CORRUPT_SCP: "1" });

    expect(status).not.toBe(0);
    expect(output).toContain(`${TARBALL} does not match its .sha256. Nothing was changed.`);
    expect(touches(calls)).toEqual([]);
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.2", "1.2.2"]);
  });

  it("refuses, naming PACKAGE_SOURCE, when neither it nor the installed package names the repository", async () => {
    const root = setUp({ conf: "" });
    const { status, output, calls } = await run(root);

    expect(status).toBe(2);
    expect(output).toContain("set PACKAGE_SOURCE=<owner>/<repo>");
    expect(output).toContain("Nothing was changed on either machine.");
    expect(calls).toEqual(["id -u"]);
  });

  it.each([
    ['"repository": "github:owner/repo",'],
    ['"repository": { "type": "git", "url": "git+https://github.com/owner/repo.git" },'],
  ])("reads the repository from the installed package where PACKAGE_SOURCE is unset: %s", async (field) => {
    const root = setUp({ conf: "", installedExtra: `\n  ${field}` });
    const { status, calls } = await run(root);

    expect(status).toBe(0);
    expect(calls.filter((call) => call.startsWith("curl")).map((call) => call.split(" ").at(-1))).toContain(
      `https://github.com/owner/repo/releases/download/v1.2.3/${TARBALL}`,
    );
  });

  it("refuses a repository that is not on github.com", async () => {
    const root = setUp({ conf: "", installedExtra: `\n  "repository": "https://gitlab.com/owner/repo",` });
    const { status, output, calls } = await run(root);

    expect(status).toBe(2);
    expect(output).toContain("PACKAGE_SOURCE");
    expect(calls).toEqual(["id -u"]);
  });

  it("refuses without BOX_SSH_USER, naming it", async () => {
    const root = setUp();
    const conf = path.join(root, "svc", "agent-service.conf");
    fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace("BOX_SSH_USER=admin\n", ""));
    const { status, output, calls } = await run(root);

    expect(status).toBe(2);
    expect(output).toContain("Set BOX_SSH_USER");
    expect(calls).toEqual(["id -u"]);
  });

  it("exits non-zero, printing both, when the two machines report different versions", async () => {
    const { status, output } = await run(setUp(), { FAKE_BOX_VERSION: "1.2.2" });

    expect(status).toBe(1);
    expect(output).toContain("dispatcher version:        1.2.3");
    expect(output).toContain("worker version:            1.2.2");
    expect(output.trim().split("\n").at(-1)).toMatch(/^FAILED: the dispatcher runs 1\.2\.3 and the worker 1\.2\.2/);
  });

  it("exits non-zero, printing both, when the shared secret's fingerprints differ", async () => {
    const { status, output } = await run(setUp(), { FAKE_FP_BOX: "fedcba9876543210" });

    expect(status).toBe(1);
    expect(output).toContain("FAILED: the shared secret's fingerprints differ (0123456789abcdef on Unraid, fedcba9876543210 on the box).");
  });

  it("fails the run when a check script fails, though versions and fingerprints match", async () => {
    const { status, output } = await run(setUp(), { FAKE_CHECK_UNRAID_STATUS: "1" });

    expect(status).toBe(1);
    expect(output).toContain("FAILED: a restart or a check failed");
  });
});

const BUNDLE = "agent-service-1.2.3.tgz";

/** Every file of the host's deploy tree, `svc/`, by its path, with its bytes. */
const hostTree = (root: string): Record<string, string> => {
  const dir = path.join(root, "svc");
  const files = (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((entry) => entry.isFile());
  return Object.fromEntries(
    files.map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(dir, file), fs.readFileSync(file, "utf8")];
    }).sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")),
  );
};

/**
 * Attaches a deploy bundle to the fake release: the host's tree as it stands
 * (its stand-in checks included, so the run it starts again still runs them),
 * without the operator's files, changed by `edit`, with its `.sha256`, or
 * `digest` in its place.
 */
const attachBundle = (root: string, edit: (deploy: string) => void = () => {}, digest?: string): void => {
  const top = fs.mkdtempSync(path.join(root, "bundle-"));
  const deploy = path.join(top, "deploy");
  fs.cpSync(path.join(root, "svc"), deploy, { recursive: true });
  for (const own of ["agent-service.conf", "known_hosts", "box_key"]) fs.rmSync(path.join(deploy, own), { force: true });
  edit(deploy);
  const archive = path.join(root, "release", BUNDLE);
  execFileSync("tar", ["-czf", archive, "-C", top, "deploy"], { timeout: SUBPROCESS_TIMEOUT });
  const sha = digest ?? createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  fs.writeFileSync(`${archive}.sha256`, `${sha}  ${BUNDLE}\n`);
};

/** The host's own files, which no bundle may overwrite. */
const operatorFiles = (root: string): void => {
  fs.writeFileSync(path.join(root, "svc", "known_hosts"), "box.example ssh-ed25519 the-box's-key\n");
  fs.writeFileSync(path.join(root, "svc", "box_key"), "the operator's private key\n");
  fs.appendFileSync(path.join(root, "svc", "agent-service.conf"), `BOX_SSH_KEY=${root}/svc/box_key\n`);
};

/** A change to a deploy script a release makes: a line that says it ran. */
const markScript = (deploy: string, script: string): void => {
  const file = path.join(deploy, script);
  const [shebang, ...rest] = fs.readFileSync(file, "utf8").split("\n");
  fs.writeFileSync(file, [shebang, `echo "the release's ${script} ran"`, ...rest].join("\n"));
};

const bundleDownloads = (calls: readonly string[]): string[] => calls.filter((call) => call.startsWith("curl ") && call.endsWith(`/${BUNDLE}`));

describe("the box's folder per version on an upgrade (#901)", { concurrent: true }, () => {
  it("installs beside the running version, leaves current alone until the worker's restart, then moves it and restarts", async () => {
    const root = setUp({ held: [heldJobs(["fix", "owner/app", 108]), heldJobs()] });
    const { status, output } = await run(root);

    expect(status).toBe(0);
    // The install phase ran while the worker held a job: current still named
    // 1.2.2 then, so every step that job started was 1.2.2's.
    const install = output.indexOf(`Installed 1.2.3 in ${root}/opt/versions/1.2.3; ${root}/opt/current still names 1.2.2`);
    const waited = output.indexOf("The worker holds no job now");
    const pointed = output.indexOf(`Pointing ${root}/opt/current at versions/1.2.3 (it named versions/1.2.2)`);
    const restarted = output.indexOf("Restarting agent-worker");
    expect(install).toBeGreaterThan(-1);
    expect(waited).toBeGreaterThan(install);
    expect(pointed).toBeGreaterThan(waited);
    expect(restarted).toBeGreaterThan(pointed);
    expect(currentAtRestarts(root)).toEqual(["versions/1.2.3"]);
    expect(running(root, "worker")).toBe("1.2.3");
  });

  it("removes, after the restart, every folder but current's and the one before, never the running worker's", async () => {
    const root = setUp();
    for (const old of ["1.2.0", "1.2.1"]) {
      fs.mkdirSync(path.join(root, "opt", "versions", old, path.dirname(INSTALLED_PATH)), { recursive: true });
      fs.writeFileSync(path.join(root, "opt", "versions", old, INSTALLED_PATH), pkgJson(old));
    }
    const { status, output } = await run(root);

    expect(status).toBe(0);
    expect(fs.readdirSync(path.join(root, "opt", "versions")).sort()).toEqual(["1.2.2", "1.2.3"]);
    expect(fs.readlinkSync(path.join(root, "opt", "current"))).toBe("versions/1.2.3");
    expect(output).toContain(`Removed ${root}/opt/versions/1.2.0: neither current nor the version before it.`);
    expect(output.indexOf("Removed ")).toBeGreaterThan(output.indexOf("The worker 1.2.3 is listening."));
  });

  it("removes no folder where the worker does not say it listens at the version", async () => {
    const root = setUp();
    for (const old of ["1.2.0", "1.2.1"]) {
      fs.mkdirSync(path.join(root, "opt", "versions", old, path.dirname(INSTALLED_PATH)), { recursive: true });
      fs.writeFileSync(path.join(root, "opt", "versions", old, INSTALLED_PATH), pkgJson(old));
    }
    fs.writeFileSync(path.join(root, "bin", "journalctl"), "#!/usr/bin/env bash\necho 'worker starting'\n", { mode: 0o755 });
    const { status, output } = await runScript(root, "box/upgrade-box.sh", ["--restart", "1.2.1"], { PREFIX: path.join(root, "opt"), WAIT_SECONDS: "1" });

    expect(status).toBe(1);
    expect(output).toContain("No version folder was removed.");
    expect(fs.readlinkSync(path.join(root, "opt", "current"))).toBe("versions/1.2.1");
    expect(fs.readdirSync(path.join(root, "opt", "versions")).sort()).toEqual(["1.2.0", "1.2.1", "1.2.2"]);
  });

  it("rolls back by hand by moving current back to the earlier version's folder, installing nothing over it", async () => {
    const root = setUp({ installed: "1.2.3" });
    fs.mkdirSync(path.join(root, "opt", "versions", "1.2.2", path.dirname(INSTALLED_PATH)), { recursive: true });
    fs.writeFileSync(path.join(root, "opt", "versions", "1.2.2", INSTALLED_PATH), pkgJson("1.2.2"));
    attachRelease(root, "1.2.2");
    const { status, output, calls } = await run(root, {}, ["1.2.2"]);

    expect(status).toBe(0);
    expect(boxInstalls(root, calls)).toEqual([]);
    expect(output).toContain(`1.2.2 is installed already, in ${root}/opt/versions/1.2.2: nothing is installed over it.`);
    expect(currentAtRestarts(root)).toEqual(["versions/1.2.2"]);
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.2", "1.2.2"]);
    expect(running(root, "worker")).toBe("1.2.2");
    // 1.2.3's folder is the one before, the way forward again.
    expect(fs.readdirSync(path.join(root, "opt", "versions")).sort()).toEqual(["1.2.2", "1.2.3"]);
  });

  it("installs an earlier version whose folder was removed, then moves current back to it", async () => {
    const root = setUp({ installed: "1.2.3" });
    attachRelease(root, "1.2.2");
    const { status, calls } = await run(root, {}, ["1.2.2"]);

    expect(status).toBe(0);
    expect(boxInstalls(root, calls)).toEqual([`${root}/opt/versions/.1.2.2.new`]);
    expect(currentAtRestarts(root)).toEqual(["versions/1.2.2"]);
  });

  it("refuses a restart on a box still on the single-prefix layout, changing nothing and naming the command that moves it", async () => {
    const root = setUp();
    fs.rmSync(path.join(root, "opt", "current"));
    fs.renameSync(path.join(root, "opt", "versions", "1.2.2", "node_modules"), path.join(root, "opt", "node_modules"));
    fs.rmSync(path.join(root, "opt", "versions"), { recursive: true });
    writeUnit(root, "prefix");
    for (const args of [["--restart", "1.2.3"], ["1.2.3", path.join(root, "release", TARBALL)]]) {
      const { status, output, calls } = await runScript(root, "box/upgrade-box.sh", args, { PREFIX: path.join(root, "opt") });

      expect(status).toBe(2);
      expect(output).toContain(`The worker's unit, agent-worker, starts it with ExecStart=/usr/local/bin/node ${root}/opt/node_modules/@jeffwlawson/agent-workflows/dist/cli.js worker, not through ${root}/opt/current: the box has the single-prefix layout`);
      expect(output).toContain("Run sudo agent-box-ctl sync-box 1.2.3 (or sudo bash install-box.sh 1.2.3) once");
      expect(output).toContain("Nothing was changed.");
      expect(touches(calls)).toEqual([]);
      expect(fs.readdirSync(path.join(root, "opt")).sort()).toEqual(["node_modules"]);
    }
  });

  it("refuses a restart on a box rolled back across the layout, whose unit starts the prefix though current is still there", async () => {
    // Rolled back from 1.2.4 to 1.2.3, a release from before #901: its
    // install-box.sh put the unit back to start the prefix, and left current
    // and 1.2.4's folder as they were. The way forward again is 1.2.4.
    const root = setUp({ installed: "1.2.4" });
    fs.mkdirSync(path.join(root, "opt", path.dirname(INSTALLED_PATH)), { recursive: true });
    fs.writeFileSync(path.join(root, "opt", INSTALLED_PATH), pkgJson("1.2.3"));
    writeUnit(root, "prefix");
    fs.writeFileSync(path.join(root, "state", "worker-running"), "1.2.3\n");
    for (const args of [["--restart", "1.2.4"], ["1.2.4", path.join(root, "release", TARBALL)]]) {
      const { status, output, calls } = await runScript(root, "box/upgrade-box.sh", args, { PREFIX: path.join(root, "opt"), WAIT_SECONDS: "1" });

      expect(output).toContain(`The worker's unit, agent-worker, starts it with ExecStart=/usr/local/bin/node ${root}/opt/node_modules/@jeffwlawson/agent-workflows/dist/cli.js worker, not through ${root}/opt/current:`);
      expect(output).toContain("Run sudo agent-box-ctl sync-box 1.2.4 (or sudo bash install-box.sh 1.2.4) once");
      expect(output).toContain("Nothing was changed.");
      expect(status).toBe(2);
      expect(touches(calls)).toEqual([]);
      expect(running(root, "worker")).toBe("1.2.3");
    }
  });

  it("reports what the unit starts on --install on a box rolled back across the layout, not what current names", async () => {
    const root = setUp({ installed: "1.2.4" });
    fs.mkdirSync(path.join(root, "opt", path.dirname(INSTALLED_PATH)), { recursive: true });
    fs.writeFileSync(path.join(root, "opt", INSTALLED_PATH), pkgJson("1.2.3"));
    writeUnit(root, "prefix");
    fs.copyFileSync(path.join(root, "release", TARBALL), path.join(root, "stage", TARBALL));
    fs.copyFileSync(path.join(root, "release", `${TARBALL}.sha256`), path.join(root, "stage", `${TARBALL}.sha256`));
    const { status, output, calls } = await runScript(root, "box/upgrade-box.sh", ["--install", "1.2.3", path.join(root, "stage", TARBALL)], { PREFIX: path.join(root, "opt") });

    expect(status).toBe(0);
    expect(output).toContain(`Installed now: 1.2.3 (the single-prefix install in ${root}/opt). Moving to 1.2.3.`);
    expect(output).toContain("needs sudo agent-box-ctl sync-box 1.2.3");
    expect(touches(calls).filter((call) => !call.startsWith("npm "))).toEqual([]);
    expect(fs.readlinkSync(path.join(root, "opt", "current"))).toBe("versions/1.2.4");
  });

  it("installs on a box still on the single-prefix layout into the version's folder alone, leaving the rest to install-box.sh", async () => {
    const root = setUp();
    fs.rmSync(path.join(root, "opt", "current"));
    fs.renameSync(path.join(root, "opt", "versions", "1.2.2", "node_modules"), path.join(root, "opt", "node_modules"));
    fs.rmSync(path.join(root, "opt", "versions"), { recursive: true });
    writeUnit(root, "prefix");
    fs.copyFileSync(path.join(root, "release", TARBALL), path.join(root, "stage", TARBALL));
    fs.copyFileSync(path.join(root, "release", `${TARBALL}.sha256`), path.join(root, "stage", `${TARBALL}.sha256`));
    const { status, output, calls } = await runScript(root, "box/upgrade-box.sh", ["--install", "1.2.3", path.join(root, "stage", TARBALL)], { PREFIX: path.join(root, "opt") });

    expect(status).toBe(0);
    expect(output).toContain(`Installed now: 1.2.2 (the single-prefix install in ${root}/opt). Moving to 1.2.3.`);
    expect(output).toContain("needs sudo agent-box-ctl sync-box 1.2.3");
    expect(boxInstalls(root, calls)).toEqual([`${root}/opt/versions/.1.2.3.new`]);
    expect(calls.filter((call) => call.startsWith("systemctl") && !call.startsWith("systemctl cat "))).toEqual([]);
    expect(fs.readdirSync(path.join(root, "opt")).sort()).toEqual(["node_modules", "versions"]);
    expect(installed(root, "opt")).toBe("1.2.2");
    expect(installed(root, "opt/versions/1.2.3")).toBe("1.2.3");
  });

  it("rolls back to a release from before the folder per version by the box's whole install, which puts its unit back", async () => {
    // Both run 1.2.4 from its folder; 1.2.3, the earlier release, carries the
    // box scripts of v0.9.21, from before #901: its upgrade-box.sh installs in
    // the prefix itself, and its install-box.sh writes a unit starting there.
    const root = setUp({ installed: "1.2.4" });
    withBoxCtl(root);
    fs.appendFileSync(path.join(root, "boxroot", "etc", "box.conf"), "WAIT_SECONDS=2\n");
    attachBundle(root, (deploy) => {
      fs.copyFileSync(path.resolve("tests", "fixtures", "box-before-901", "upgrade-box.sh"), path.join(deploy, "box", "upgrade-box.sh"));
      for (const file of ["runs.sh", "agent-box-ctl"]) fs.copyFileSync(deployFile(`box/${file}`), path.join(deploy, "box", file));
      fs.writeFileSync(path.join(deploy, "box", "install-box.sh"), INSTALL_BOX_BEFORE_901);
    });
    const { status, output, calls } = await run(root);

    expect(output).toContain("v1.2.3's box scripts are from before the box's folder per version (#901)");
    expect(output).toContain("Starting again on the updated scripts: agent-service.sh upgrade --reexec --sync-box 1.2.3");
    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect(calls.filter((call) => call.startsWith("sudo -n") && / (restart|sync-box) /.test(call))).toEqual(["sudo -n /usr/local/sbin/agent-box-ctl sync-box 1.2.3"]);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
  });

  it("keeps the box's restart where the release's box scripts know the folder per version", async () => {
    const root = setUp({ installed: "1.2.4" });
    withBoxCtl(root);
    attachBundle(root, (deploy) => markScript(deploy, "box/upgrade-box.sh"));
    const { status, output } = await run(root);

    expect(status).toBe(0);
    expect(output).toContain("Starting again on the updated scripts: agent-service.sh upgrade --reexec 1.2.3");
    expect(output).not.toContain("--sync-box");
    expect(running(root, "worker")).toBe("1.2.3");
  });
});

/**
 * A stand-in for an install-box.sh from before the folder per version (#901),
 * as it moves a box back: it rewrites the unit to start the worker from the
 * prefix itself, where that release's upgrade-box.sh installed it, and knows
 * nothing of current or versions/, which it leaves as they were.
 */
const INSTALL_BOX_BEFORE_901 = `#!/usr/bin/env bash
echo "install-box.sh $* ran, from before #901"
pkg="$FAKE/opt/node_modules/@jeffwlawson/agent-workflows"
sed -i "s|^ExecStart=.*|ExecStart=/usr/local/bin/node $pkg/dist/cli.js worker|" "$FAKE/unit"
systemctl restart agent-worker
`;

describe("the deploy bundle on an upgrade (#859)", { concurrent: true }, () => {
  it("updates the host's scripts from the verified bundle, keeping its conf, known_hosts and key, and starts again on them once", async () => {
    const root = setUp();
    operatorFiles(root);
    const before = hostTree(root);
    attachBundle(root, (deploy) => {
      markScript(deploy, "box/upgrade-box.sh");
      markScript(deploy, "host/unraid/upgrade-unraid.sh");
      fs.writeFileSync(path.join(deploy, "a-new-file.txt"), "new in this release\n");
      // Files the host keeps, which a bundle never replaces.
      fs.writeFileSync(path.join(deploy, "agent-service.conf"), "BOX_IP=elsewhere\n");
      fs.writeFileSync(path.join(deploy, "known_hosts"), "elsewhere ssh-ed25519 another-key\n");
    });
    const { status, output, calls } = await run(root);

    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect(output).toContain(`Updated 3 deploy script(s) from ${BUNDLE}: a-new-file.txt box/upgrade-box.sh host/unraid/upgrade-unraid.sh.`);
    expect(output.match(/Starting again on the updated scripts: agent-service\.sh upgrade --reexec 1\.2\.3/g)).toHaveLength(1);
    expect(output.match(/--reexec: these are the scripts this upgrade updated/g)).toHaveLength(1);
    // The bundle is fetched once: the run started again fetches nothing more of it.
    expect(bundleDownloads(calls)).toHaveLength(1);
    // The run started again ran the release's scripts, on both machines.
    expect(output).toContain("the release's host/unraid/upgrade-unraid.sh ran");
    expect(output).toContain("the release's box/upgrade-box.sh ran");
    const after = hostTree(root);
    for (const own of ["agent-service.conf", "known_hosts", "box_key"]) expect(after[own]).toBe(before[own]);
    expect(after["a-new-file.txt"]).toBe("new in this release\n");
    expect(after["box/upgrade-box.sh"]).toContain("the release's box/upgrade-box.sh ran");
    expect(fs.readdirSync(path.join(root, "svc")).filter((file) => file.endsWith(".new"))).toEqual([]);
    expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
  });

  it("with --reexec, updates nothing and starts nothing again, though the bundle's scripts differ", async () => {
    const root = setUp();
    attachBundle(root, (deploy) => markScript(deploy, "box/upgrade-box.sh"));
    const before = hostTree(root);
    const { status, output, calls } = await run(root, {}, ["--reexec", "1.2.3"]);

    expect(status).toBe(0);
    expect(output).toContain("--reexec: these are the scripts this upgrade updated, so they are not updated again.");
    expect(output).not.toContain("Starting again");
    expect(bundleDownloads(calls)).toEqual([]);
    expect(hostTree(root)).toEqual(before);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
  });

  it("starts again on the resolved version, not on latest, so check-update is asked once (#872)", async () => {
    const root = setUp();
    checkUpdate(root, "1.2.2", "1.2.3", "clean-update");
    attachBundle(root, (deploy) => markScript(deploy, "box/upgrade-box.sh"));
    const { status, output, calls } = await run(root, {}, ["--no-fleet-check", "latest"]);

    expect(status).toBe(0);
    expect(output).toContain("Starting again on the updated scripts: agent-service.sh upgrade --reexec --no-fleet-check 1.2.3");
    expect(calls.filter((call) => call.includes(" check-update --json"))).toHaveLength(1);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
  });

  it("where the dispatcher has the latest already, starts again on it still installing and restarting nothing (#872)", async () => {
    const root = setUp({ installed: "1.2.3" });
    checkUpdate(root, "1.2.3", "1.2.3", "up-to-date");
    attachBundle(root, (deploy) => markScript(deploy, "box/upgrade-box.sh"));
    const { status, output, calls } = await run(root, {}, ["latest"]);

    expect(output).toContain("Starting again on the updated scripts: agent-service.sh upgrade --reexec --current 1.2.3");
    expect(output).toContain("Both machines already run 1.2.3 and share the secret: nothing to upgrade, and neither service was restarted.");
    expect(status).toBe(0);
    expect(calls.filter((call) => call.includes(" check-update --json"))).toHaveLength(1);
    expect(touches(calls)).toEqual([]);
    expect(output).not.toContain("== Installing");
  });

  it("after starting again, a refusal says the deploy scripts were updated rather than that nothing changed (#872)", async () => {
    const root = setUp({ digest: "0".repeat(64) });
    attachBundle(root, (deploy) => markScript(deploy, "box/upgrade-box.sh"));
    const { status, output } = await run(root);

    expect(status).toBe(2);
    expect(output).toContain("does not match its .sha256");
    expect(output).toContain("The deploy scripts here were updated to 1.2.3's; no package was installed and no service was touched on either machine.");
    expect(output).not.toContain("Nothing was changed on either machine.");
  });

  it("goes on with the scripts it has where the bundle's are the same", async () => {
    const root = setUp();
    attachBundle(root);
    const before = hostTree(root);
    const { status, output, calls } = await run(root);

    expect(status).toBe(0);
    expect(output).toContain(`The deploy scripts in ${BUNDLE} are this host's already.`);
    expect(output).not.toContain("Starting again");
    expect(bundleDownloads(calls)).toHaveLength(1);
    expect(hostTree(root)).toEqual(before);
  });

  it("stops before any script or service is touched when the bundle does not match its .sha256", async () => {
    const root = setUp();
    attachBundle(root, (deploy) => markScript(deploy, "box/upgrade-box.sh"), "0".repeat(64));
    const before = hostTree(root);
    const { status, output, calls } = await run(root);

    expect(status).toBe(2);
    expect(output).toContain(`The downloaded ${BUNDLE} does not match its .sha256.`);
    expect(output).toContain("no package was installed and no service was touched on either machine");
    expect(hostTree(root)).toEqual(before);
    expect(touches(calls)).toEqual([]);
    expect(calls.filter((call) => /^(ssh|scp) /.test(call))).toEqual([]);
    expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
  });

  it("refuses a bundle holding anything outside deploy/, writing none of it", async () => {
    const root = setUp();
    const top = fs.mkdtempSync(path.join(root, "bundle-"));
    fs.cpSync(path.join(root, "svc"), path.join(top, "deploy"), { recursive: true });
    fs.writeFileSync(path.join(top, "elsewhere.sh"), "echo planted\n");
    const archive = path.join(root, "release", BUNDLE);
    execFileSync("tar", ["-czf", archive, "-C", top, "deploy", "elsewhere.sh"], { timeout: SUBPROCESS_TIMEOUT });
    fs.writeFileSync(`${archive}.sha256`, `${createHash("sha256").update(fs.readFileSync(archive)).digest("hex")}  ${BUNDLE}\n`);
    const before = hostTree(root);
    const { status, output, calls } = await run(root);

    expect(status).toBe(2);
    expect(output).toContain(`${BUNDLE} holds something other than a deploy/ tree`);
    expect(hostTree(root)).toEqual(before);
    expect(touches(calls)).toEqual([]);
  });

  it("rolls back to a release from before the bundle, keeping the host's scripts, and installs its package", async () => {
    // Both run 1.2.4; 1.2.3, the earlier release, carries its tarball and no bundle.
    const root = setUp({ installed: "1.2.4" });
    const before = hostTree(root);
    const { status, output, calls } = await run(root);

    expect(output).toContain(`The release has no ${BUNDLE}: it predates the deploy bundle, so this host's deploy scripts are kept as they are.`);
    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect(output).not.toContain("Starting again");
    expect(hostTree(root)).toEqual(before);
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.3", "1.2.3"]);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
    expect(bundleDownloads(calls)).toHaveLength(1);
  });
});

/**
 * The box as install-box.sh leaves it with its control helper (#860): the
 * helper `relocatedBoxCtl` makes, which the sudo stub runs for
 * `sudo -n /usr/local/sbin/agent-box-ctl`, its box.conf naming the release's
 * repository and the box's install prefix, and the box's scripts beside the
 * link to it: the real upgrade-box.sh and runs.sh and the stand-in check.
 */
const withBoxCtl = (root: string): void => {
  const box = path.join(root, "boxroot");
  for (const dir of ["etc", "sbin", "lib"]) fs.mkdirSync(path.join(box, dir), { recursive: true });
  fs.writeFileSync(path.join(root, "box-ctl"), relocatedBoxCtl(box, path.join(root, "bin")));
  fs.copyFileSync(deployFile("box/agent-box-ctl"), path.join(box, "sbin", "agent-box-ctl"));
  fs.chmodSync(path.join(box, "etc"), 0o755);
  fs.writeFileSync(path.join(box, "etc", "box.conf"), `PACKAGE_SOURCE=owner/repo\nPACKAGE_NAME=${NAME}\nPREFIX=${root}/opt\n`, { mode: 0o644 });
  fs.chmodSync(path.join(box, "etc", "box.conf"), 0o644);
  fs.copyFileSync(deployFile("box/upgrade-box.sh"), path.join(box, "lib", "upgrade-box.sh"));
  fs.copyFileSync(deployFile("box/runs.sh"), path.join(box, "lib", "runs.sh"));
  fs.writeFileSync(path.join(box, "lib", "check-box.sh"), CHECK_BOX);
  fs.symlinkSync(path.join(box, "etc", "box.conf"), path.join(box, "lib", "agent-service.conf"));
};

/** A stand-in install-box.sh: it says it ran, points current at the version and restarts the worker, as the real one does onto a new version. */
const INSTALL_BOX = `#!/usr/bin/env bash
echo "install-box.sh $* ran"
ln -sfn "versions/$1" "$FAKE/opt/current"
systemctl restart agent-worker
`;

describe("the box's control helper on an upgrade (#860)", { concurrent: true }, () => {
  const boxSteps = (calls: readonly string[]) => calls.filter((call) => call.startsWith("sudo ")).map((call) => call.replace(/^sudo /, ""));

  it("upgrades both with no password, no terminal and nothing copied, the box downloading the release itself", async () => {
    const root = setUp();
    withBoxCtl(root);
    const { status, output, calls } = await run(root, { PROMPT_TTY: path.join(root, "no-such-terminal") });

    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect(output).toContain("admin@box.example may run agent-box-ctl with no password");
    expect(output).not.toContain("sudo password");
    expect(output).not.toContain("--sync-box once");
    expect(boxSteps(calls)).toEqual([
      "-n -l /usr/local/sbin/agent-box-ctl",
      "-n /usr/local/sbin/agent-box-ctl install 1.2.3",
      "-n /usr/local/sbin/agent-box-ctl restart 1.2.3",
      "-n /usr/local/sbin/agent-box-ctl check",
    ]);
    expect(calls.filter((call) => call.startsWith("scp "))).toEqual([]);
    expect(fs.readdirSync(path.join(root, "box-home"))).toEqual([]);
    // The tarball is downloaded twice: on Unraid, and by the box itself.
    expect(calls.filter((call) => call.startsWith("curl ") && call.endsWith(`/${TARBALL}`))).toHaveLength(2);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
    // The worker's restart, then the dispatcher's.
    expect(touches(calls).map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual(["npm install", "docker run", "systemctl restart", "docker restart"]);
  });

  it("with --sync-box, restarts the worker by the box's whole install at the version, after the wait and before the dispatcher", async () => {
    const root = setUp();
    withBoxCtl(root);
    for (const file of ["runs.sh", "agent-box-ctl"]) fs.copyFileSync(deployFile(`box/${file}`), path.join(root, "svc", "box", file));
    fs.writeFileSync(path.join(root, "svc", "box", "install-box.sh"), INSTALL_BOX);
    // The release's bundle is this tree, so the host's scripts stay as they are.
    attachBundle(root);
    const { status, output, calls } = await run(root, {}, ["--sync-box", "1.2.3"]);

    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect(output).toContain("install-box.sh 1.2.3 ran");
    expect(boxSteps(calls)).toEqual([
      "-n -l /usr/local/sbin/agent-box-ctl",
      "-n /usr/local/sbin/agent-box-ctl install 1.2.3",
      "-n /usr/local/sbin/agent-box-ctl sync-box 1.2.3",
      "-n /usr/local/sbin/agent-box-ctl check",
    ]);
    // The held door is asked, then the box's install restarts the worker, then the dispatcher is restarted.
    const at = (pattern: RegExp): number => calls.findIndex((call) => pattern.test(call));
    const asked = at(/^docker exec -i agent-dispatcher node --input-type=module/);
    const synced = at(/^sudo -n \S+ sync-box 1\.2\.3$/);
    expect(asked).toBeGreaterThan(-1);
    expect(synced).toBeGreaterThan(asked);
    expect(at(/^docker restart/)).toBeGreaterThan(synced);
    expect(calls.filter((call) => call.startsWith("sudo -n") && call.includes(" restart "))).toEqual([]);
  });

  it("names agent-box-ctl in the commands that finish where the worker's restart fails", async () => {
    const root = setUp();
    withBoxCtl(root);
    // The helper drops the caller's environment, FAKE_WORKER_RESTART_FAIL with it: the box's systemctl fails instead.
    fs.writeFileSync(path.join(root, "bin", "systemctl"), '#!/usr/bin/env bash\necho "systemctl $*" >>"$FAKE/state/calls"\n[ "$1" != restart ]\n', { mode: 0o755 });
    const { status, output } = await run(root);

    expect(status).toBe(1);
    expect(output).toContain("-t admin@box.example 'sudo /usr/local/sbin/agent-box-ctl restart 1.2.3'");
    expect(output).toContain("and ssh -o");
    expect(output).toContain("'sudo /usr/local/sbin/agent-box-ctl check'");
    expect(running(root, "dispatcher")).toBe("1.2.2");
  });

  it("falls back to the copied scripts and sudo -S on a box without the helper, saying in one line how to install it", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root);

    expect(status).toBe(0);
    const hints = output.split("\n").filter((line) => line.includes("--sync-box"));
    expect(hints).toEqual(["admin@box.example cannot run /usr/local/sbin/agent-box-ctl with no password (a box from before it): asking for its sudo password instead. Run agent-service.sh upgrade --sync-box once to install it."]);
    expect(boxSteps(calls)[0]).toBe("-n -l /usr/local/sbin/agent-box-ctl");
    expect(boxSteps(calls).slice(1).every((call) => call.startsWith("-S -p  bash"))).toBe(true);
    expect(output.match(/admin@box\.example's sudo password: /g)).toHaveLength(1);
  });

  it("with --sync-box on a box without the helper, runs the copied install-box.sh under sudo -S, the helper copied beside it", async () => {
    const root = setUp();
    for (const file of ["runs.sh", "agent-box-ctl"]) fs.copyFileSync(deployFile(`box/${file}`), path.join(root, "svc", "box", file));
    fs.writeFileSync(path.join(root, "svc", "box", "install-box.sh"), INSTALL_BOX);
    const { status, output, calls } = await run(root, {}, ["--sync-box", "1.2.3"]);

    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect(output).toContain("install-box.sh 1.2.3 ran");
    expect(boxSteps(calls).slice(1).map((call) => call.replace(/^-S -p {2}bash -c exec "\$@" <\/dev\/null _ /, ""))).toEqual([
      `bash ${root}/box-home/upgrade-box.sh --install 1.2.3 ${root}/box-home/${TARBALL}`,
      "bash " + root + "/box-home/install-box.sh 1.2.3",
      `bash ${root}/box-home/check-box.sh`,
    ]);
    expect(fs.readFileSync(path.join(root, "box-home", "agent-box-ctl"), "utf8")).toBe(fs.readFileSync(deployFile("box/agent-box-ctl"), "utf8"));
  });

  it("refuses --sync-box, changing nothing, where install-box.sh is not in box/", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root, {}, ["--sync-box", "1.2.3"]);

    expect(status).toBe(2);
    expect(output).toContain("install-box.sh is not in");
    expect(touches(calls)).toEqual([]);
  });
});

/** check-update's --json answer, as the adapter's check-update prints it in the dispatcher's container. */
const checkUpdate = (root: string, installedVersion: string, latestVersion: string, status: string): void => {
  fs.writeFileSync(
    path.join(root, "check-update.json"),
    `${JSON.stringify({ installedVersion, latestVersion, status, releaseUrl: `https://github.com/owner/repo/releases/tag/v${latestVersion}`, adopterActions: [] })}\n`,
  );
};

describe("upgrade latest (#859)", { concurrent: true }, () => {
  it("resolves latest through check-update, in the dispatcher's container, and moves both machines to it", async () => {
    const root = setUp();
    checkUpdate(root, "1.2.2", "1.2.3", "clean-update");
    const { status, output, calls } = await run(root, {}, ["latest"]);

    expect(output).toContain("The latest release is 1.2.3; the dispatcher has 1.2.2, and no release since asks for an adopter action.");
    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect(calls).toContain(`docker exec -e PACKAGE_SOURCE=owner/repo agent-dispatcher node /app/pkg/node_modules/${NAME}/dist/cli.js check-update --json`);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
  });

  it("says where a release since asks for an adopter action, and goes on", async () => {
    const root = setUp();
    checkUpdate(root, "1.2.2", "1.2.3", "action-required");
    const { status, output } = await run(root, {}, ["latest"]);

    expect(status).toBe(0);
    expect(output).toContain("a release since asks for an adopter action.");
    expect(output).toContain(`Read each with bash ${root}/svc/agent-service.sh check-update`);
  });

  it("restarts and installs nothing where both machines run the latest already, saying so", async () => {
    const root = setUp({ installed: "1.2.3" });
    checkUpdate(root, "1.2.3", "1.2.3", "up-to-date");
    const { status, output, calls } = await run(root, {}, ["latest"]);

    expect(output).toContain("Both machines already run 1.2.3 and share the secret: nothing to upgrade, and neither service was restarted.");
    expect(status).toBe(0);
    expect(touches(calls)).toEqual([]);
    expect(calls.filter((call) => call.startsWith("curl ") && call.endsWith(TARBALL))).toEqual([]);
    expect(output).not.toContain("== Installing");
  });

  it("where the dispatcher has the latest but the worker does not run it, fails naming the upgrade that mends it", async () => {
    const root = setUp({ installed: "1.2.3" });
    fs.writeFileSync(path.join(root, "state", "worker-running"), "1.2.2\n");
    checkUpdate(root, "1.2.3", "1.2.3", "up-to-date");
    const { status, output, calls } = await run(root, {}, ["latest"]);

    expect(status).toBe(1);
    expect(output).toContain("FAILED: the dispatcher runs 1.2.3 and the worker 1.2.2, not both 1.2.3.");
    expect(output).toContain(`To install 1.2.3 on both and restart them: bash ${root}/svc/agent-service.sh upgrade 1.2.3`);
    expect(touches(calls)).toEqual([]);
  });

  it("changes nothing where the installed version is newer than the latest release", async () => {
    const root = setUp({ installed: "1.2.4" });
    checkUpdate(root, "1.2.4", "1.2.3", "up-to-date");
    const { status, output, calls } = await run(root, {}, ["latest"]);

    expect(status).toBe(0);
    expect(output).toContain("newer than the latest release, 1.2.3: there is nothing to upgrade to.");
    expect(touches(calls)).toEqual([]);
    expect(calls.filter((call) => /^(curl|ssh|scp) /.test(call))).toEqual([]);
  });

  it("refuses, changing nothing, where check-update cannot tell", async () => {
    const root = setUp();
    checkUpdate(root, "1.2.2", "1.2.3", "clean-update");
    const { status, output, calls } = await run(root, { FAKE_CHECK_UPDATE_STATUS: "1" }, ["latest"]);

    expect(status).toBe(2);
    expect(output).toContain("Could not tell the latest release: check-update said why, above.");
    expect(output).toContain("Nothing was changed on either machine.");
    expect(calls.filter((call) => /^(curl|ssh|scp) /.test(call))).toEqual([]);
  });
});

describe("the fleet check after an upgrade (#859)", { concurrent: true }, () => {
  const fleetChecks = (calls: readonly string[]): string[] => calls.filter((call) => call.startsWith("docker exec") && call.endsWith(" fleet-check"));

  it("runs fleet-check in the dispatcher's container once both machines match, after both checks", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root);

    expect(status).toBe(0);
    expect(fleetChecks(calls)).toEqual([`docker exec agent-dispatcher node /app/pkg/node_modules/${NAME}/dist/cli.js fleet-check`]);
    expect(output.indexOf("fleet-check: every repository ok")).toBeGreaterThan(output.indexOf("Both machines run 1.2.3 and share the secret."));
  });

  it("ends with fleet-check's exit code where it finds a problem, keeping the upgrade", async () => {
    const root = setUp();
    const { status, output } = await run(root, { FAKE_FLEET_STATUS: "1" });

    expect(status).toBe(1);
    expect(output).toContain("Both machines run 1.2.3, but the fleet check did not pass (it ended with 1): read its output above. The upgrade is kept.");
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
  });

  it("is skipped with --no-fleet-check", async () => {
    const root = setUp();
    const { status, output, calls } = await run(root, { FAKE_FLEET_STATUS: "1" }, ["--no-fleet-check", "1.2.3"]);

    expect(status).toBe(0);
    expect(fleetChecks(calls)).toEqual([]);
    expect(output).toContain("--no-fleet-check: not running the fleet check.");
  });

  it("is not run where the two machines do not match", async () => {
    const root = setUp();
    const { status, calls } = await run(root, { FAKE_FP_BOX: "fedcba9876543210" });

    expect(status).toBe(1);
    expect(fleetChecks(calls)).toEqual([]);
  });

  it.each([["unraid/upgrade.sh"], ["agent-service.sh"]])("takes --now, --no-fleet-check and latest through %s", async (script) => {
    const root = setUp();
    checkUpdate(root, "1.2.2", "1.2.3", "clean-update");
    const args = script === "agent-service.sh" ? ["upgrade", "--now", "--no-fleet-check", "latest"] : ["--now", "--no-fleet-check", "latest"];
    const { status, output, calls } = await runScript(root, script, args, { HOST_ADAPTER: "unraid" });

    expect(status).toBe(0);
    expect(output).toContain("--now: not asking the worker");
    expect(fleetChecks(calls)).toEqual([]);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
  });
});

describe("the dispatcher's container on an upgrade (#691)", { concurrent: true }, () => {
  /** The container as the stubbed docker holds it, one file an answer. */
  const container = (root: string): Record<string, string> | undefined => {
    const dir = path.join(root, "state", "container");
    if (!fs.existsSync(dir)) return undefined;
    return Object.fromEntries(fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]));
  };
  /** The calls that remove, create or restart a container, with the scratch directory named <root>. */
  const changes = (root: string, calls: readonly string[]): string[] =>
    calls.filter((call) => /^docker (rm|run -d|restart)/.test(call)).map((call) => call.replaceAll(root, "<root>"));
  const stateDir = (root: string) => path.join(root, "appdata", "state");
  const serviceEnv = (root: string) => fs.readFileSync(path.join(root, "appdata", "service.env"), "utf8");

  it("recreates a container made before the state file with the /state mount and the install's options, adding STATE_FILE", async () => {
    const root = setUp({ container: "before-state" });
    const { status, output, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"]);

    expect(status).toBe(0);
    expect(changes(root, calls)).toEqual([
      "docker rm -f agent-dispatcher",
      `docker run -d --name agent-dispatcher --restart unless-stopped --network host --user 99:100 -w /tmp -e HOME=/tmp -e TZ=UTC ${HEALTH_FLAGS} --env-file <root>/appdata/service.env -v <root>/appdata:/app:ro -v <root>/appdata/state:/state node:24-alpine ${DISPATCHER_CMD}`,
    ]);
    expect(output).toContain("removed    agent-dispatcher, whose state mount,health check,settings differed");
    expect(output).toContain("The dispatcher 1.2.2 is listening.");
    expect(output).not.toContain("Run install-unraid.sh");
    // What it was created with is what the install's container has.
    expect(container(root)?.["mounts"]).toBe(`${root}/appdata /app false\n${root}/appdata/state /state true\n`);
    expect(container(root)?.["env"]).toContain("STATE_FILE=/state/dispatcher.json\n");
  });

  it("adds the one STATE_FILE line where service.env has none, and makes the state folder as the install does", async () => {
    const root = setUp({ container: "before-state" });
    const { status, output, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"]);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(SERVICE_ENV);
    expect(output).toContain(`added      STATE_FILE=/state/dispatcher.json to ${root}/appdata/service.env`);
    expect(output).toContain(`made       ${stateDir(root)}`);
    expect(fs.statSync(stateDir(root)).mode & 0o777).toBe(0o700);
    expect(calls).toContain(`chown 99:100 ${stateDir(root)}`);
  });

  it("adds the line on a line of its own where service.env ends with no newline", async () => {
    const root = setUp({ container: "before-state", serviceEnv: SERVICE_ENV_BEFORE_STATE.trimEnd() });
    const { status } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"]);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(SERVICE_ENV);
  });

  it("restarts a container with no drift, removing and creating nothing, and leaves service.env byte for byte", async () => {
    const root = setUp();
    const before = container(root);
    const { status, output, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"]);

    expect(status).toBe(0);
    expect(changes(root, calls)).toEqual(["docker restart agent-dispatcher"]);
    expect(serviceEnv(root)).toBe(SERVICE_ENV);
    expect(output).not.toContain("added ");
    expect(output).not.toContain("Run install-unraid.sh");
    expect(container(root)).toEqual(before);
    expect(fs.statSync(stateDir(root)).mode & 0o777).toBe(0o700);
  });

  it("recreates a container on another image, with service.env left as it was", async () => {
    const root = setUp({ container: "other-image" });
    const { status, output, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"]);

    expect(status).toBe(0);
    expect(output).toContain("whose image differed");
    expect(changes(root, calls).map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual(["docker rm", "docker run"]);
    expect(serviceEnv(root)).toBe(SERVICE_ENV);
  });

  // #738: the image is checked, or pulled, before the old container goes, so a
  // pull that fails leaves the dispatcher running rather than none at all.
  const imageCalls = (calls: readonly string[]) => calls.filter((call) => /^docker (image|pull|rm|run -d)/.test(call)).map((call) => call.split(" ").slice(0, 2).join(" "));

  it.each(["upgrade-unraid.sh", "install-unraid.sh"])("%s removes nothing, and says why, where the image is neither here nor pulled", async (script) => {
    const root = setUp({ container: "before-state" });
    const before = container(root);
    const { status, output, calls } = await runScript(root, `unraid/${script}`, script === "install-unraid.sh" ? ["1.2.2"] : ["--restart", "1.2.2"], { FAKE_IMAGE_ABSENT: "1", FAKE_PULL_FAIL: "1" });

    expect(status).toBe(1);
    expect(imageCalls(calls)).toEqual(["docker image", "docker pull"]);
    expect(container(root)).toEqual(before);
    expect(output).toContain("manifest for node:24-alpine not found");
    expect(output).toContain("node:24-alpine is not on this server and could not be pulled: agent-dispatcher was left as it is.");
    expect(output).not.toContain("removed ");
  });

  it("pulls an image that is not here, then recreates the container", async () => {
    const root = setUp({ container: "before-state" });
    const { status, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"], { FAKE_IMAGE_ABSENT: "1" });

    expect(status).toBe(0);
    expect(imageCalls(calls)).toEqual(["docker image", "docker pull", "docker rm", "docker run"]);
  });

  it("pulls nothing where the image is here", async () => {
    const root = setUp({ container: "before-state" });
    const { status, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"], { FAKE_PULL_FAIL: "1" });

    expect(status).toBe(0);
    expect(imageCalls(calls)).toEqual(["docker image", "docker rm", "docker run"]);
  });

  it("does it all within upgrade.sh, with the dispatcher's settings asked for nowhere", async () => {
    const root = setUp({ container: "before-state" });
    const { status, output, calls } = await run(root);

    expect(status).toBe(0);
    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(changes(root, calls).map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual(["docker rm", "docker run"]);
    expect(container(root)?.["mounts"]).toContain("/state true");
    expect(output).not.toMatch(/webhook secret|App's ID|GitHub token/i);
  });

  it("reads no terminal on Unraid's side of an upgrade", async () => {
    for (const file of ["upgrade-unraid.sh", "dispatcher-container.sh"]) {
      const code = fs.readFileSync(deployFile(`host/unraid/${file}`), "utf8").split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
      expect(code, file).not.toMatch(/\/dev\/tty|\bread -r?s?p\b/);
    }
  });

  it("stops before the restart, naming install-unraid.sh, where there are no settings to create a container from", async () => {
    const root = setUp();
    fs.rmSync(path.join(root, "appdata", "service.env"));
    const { status, output, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"]);

    expect(status).toBe(1);
    expect(output).toContain(`No settings at ${root}/appdata/service.env: run install-unraid.sh 1.2.2`);
    expect(changes(root, calls)).toEqual([]);
  });

  it("refuses, changing nothing, where dispatcher-container.sh is not beside it", async () => {
    const root = setUp({ container: "before-state" });
    fs.rmSync(path.join(root, "svc", "host", "unraid", "dispatcher-container.sh"));
    const { status, output, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"]);

    expect(status).toBe(2);
    expect(output).toContain("dispatcher-container.sh is not beside this script");
    expect(calls).toEqual([]);
    expect(serviceEnv(root)).toBe(SERVICE_ENV_BEFORE_STATE);
  });

  // The same drift check and create step: install-unraid.sh, run with nothing
  // to ask, changes the container as the upgrade does from the same start.
  it.each<Container>(["before-state", "other-image", "missing"])("changes a %s container as install-unraid.sh does, reading no terminal", async (start) => {
    const upgraded = setUp({ container: start });
    const installedRoot = setUp({ container: start });
    const upgrade = await runScript(upgraded, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"]);
    const install = await runScript(installedRoot, "unraid/install-unraid.sh", ["1.2.2"]);

    expect(install.output).not.toContain("needs a terminal");
    expect(install.status).toBe(0);
    expect(upgrade.status).toBe(0);
    expect(changes(installedRoot, install.calls).length).toBeGreaterThan(0);
    expect(changes(upgraded, upgrade.calls)).toEqual(changes(installedRoot, install.calls));
    expect(serviceEnv(upgraded)).toBe(serviceEnv(installedRoot));
    expect(JSON.stringify(container(upgraded)).replaceAll(upgraded, "<root>")).toBe(JSON.stringify(container(installedRoot)).replaceAll(installedRoot, "<root>"));
    expect(fs.statSync(stateDir(installedRoot)).mode & 0o777).toBe(0o700);
    expect(install.calls).toContain(`chown 99:100 ${stateDir(installedRoot)}`);
  });
});

describe("the status door on Unraid (#886)", { concurrent: true }, () => {
  const serviceEnv = (root: string) => fs.readFileSync(path.join(root, "appdata", "service.env"), "utf8");
  const containerFile = (root: string, name: string) => fs.readFileSync(path.join(root, "state", "container", name), "utf8");
  const SERVE = "tailscale serve --bg --https=8792 http://127.0.0.1:8792";
  /** The calls that change Tailscale: anything but reading a status. */
  const tailscaleChanges = (calls: readonly string[]) => calls.filter((call) => call.startsWith("tailscale ") && !/^tailscale (funnel |serve )?status\b/.test(call));
  const OPT_OUT = 'PACKAGE_SOURCE=owner/repo\nSTATUS_PORT=""';
  const upgrade = (root: string, env: Record<string, string> = {}) => runScript(root, "unraid/upgrade-unraid.sh", ["--restart", "1.2.2"], env);
  const install = (root: string, env: Record<string, string> = {}) => runScript(root, "unraid/install-unraid.sh", ["1.2.2"], env);

  it("adds STATUS_PORT=8792 to a service.env without it, recreates the container with it and its health check, and publishes the door with Serve alone", async () => {
    const root = setUp({ container: "before-status" });
    const { status, output, calls } = await upgrade(root);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(SERVICE_ENV);
    expect(output).toContain(`added      STATUS_PORT=8792 to ${root}/appdata/service.env, so the dispatcher opens its status door`);
    expect(output).toContain("removed    agent-dispatcher, whose health check,settings differed");
    expect(calls.find((call) => call.startsWith("docker run -d"))).toContain(HEALTH_FLAGS);
    expect(containerFile(root, "env")).toContain("STATUS_PORT=8792\n");
    expect(tailscaleChanges(calls)).toEqual([SERVE]);
    expect(output).toContain("published  https://<this server's Tailscale name>:8792 → the status door, on the tailnet alone");
  });

  it("changes nothing a second time: the line, the container and the Serve are already so", async () => {
    const root = setUp({ container: "before-status" });
    expect((await upgrade(root)).status).toBe(0);
    fs.rmSync(path.join(root, "state", "calls"));
    const { status, output, calls } = await upgrade(root);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(SERVICE_ENV);
    expect(calls.filter((call) => /^docker (rm|run -d|restart)/.test(call))).toEqual(["docker restart agent-dispatcher"]);
    expect(tailscaleChanges(calls)).toEqual([]);
    expect(output).toContain("unchanged  :8792 serves the status door to the tailnet");
  });

  it("recreates a container whose only drift is a missing health check", async () => {
    const root = setUp({ container: "no-health" });
    const { status, output } = await upgrade(root);

    expect(status).toBe(0);
    expect(output).toContain("removed    agent-dispatcher, whose health check differed");
    expect(containerFile(root, "health-cmd")).toBe(`${HEALTH["health-cmd"]}\n`);
    expect(serviceEnv(root)).toBe(SERVICE_ENV);
  });

  it('opts out with STATUS_PORT="" in agent-service.conf: no line is added and Serve is neither read nor changed', async () => {
    const root = setUp({ container: "before-status", conf: OPT_OUT });
    const { status, output, calls } = await upgrade(root);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(SERVICE_ENV_BEFORE_STATUS);
    expect(output).not.toContain("STATUS_PORT=8792");
    expect(output).toContain('off        the status door: STATUS_PORT is empty in agent-service.conf');
    expect(calls.filter((call) => call.startsWith("tailscale "))).toEqual([]);
    // The health check is the container's whatever the status door is.
    expect(output).toContain("removed    agent-dispatcher, whose health check differed");
  });

  it("re-points a Serve that names another port, and moves the door's port where SERVE_PORT and STATUS_PORT say", async () => {
    const root = setUp({ conf: "PACKAGE_SOURCE=owner/repo\nSTATUS_PORT=8800\nSERVE_PORT=8443", serviceEnv: `${SERVICE_ENV_BEFORE_STATUS}STATUS_PORT=8800\n` });
    fs.writeFileSync(path.join(root, "state", "serve"), "https://unraid.example:8443 (tailnet only)\n|-- / proxy http://127.0.0.1:9999\n");
    const { status, calls } = await upgrade(root);

    expect(status).toBe(0);
    expect(tailscaleChanges(calls)).toEqual(["tailscale serve --bg --https=8443 http://127.0.0.1:8800"]);
  });

  it("moves the door to agent-service.conf's STATUS_PORT where service.env names another, so the container and Serve agree", async () => {
    const root = setUp({ conf: "PACKAGE_SOURCE=owner/repo\nSTATUS_PORT=8800" });
    const { status, output, calls } = await upgrade(root);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(`${SERVICE_ENV_BEFORE_STATUS}STATUS_PORT=8800\n`);
    expect(output).toContain(`changed    STATUS_PORT=8792 to STATUS_PORT=8800 in ${root}/appdata/service.env, so the dispatcher opens its status door where Serve points`);
    expect(output).toContain("removed    agent-dispatcher, whose settings differed");
    expect(containerFile(root, "env")).toContain("STATUS_PORT=8800\n");
    expect(containerFile(root, "env")).not.toContain("STATUS_PORT=8792");
    expect(tailscaleChanges(calls)).toEqual(["tailscale serve --bg --https=8792 http://127.0.0.1:8800"]);
  });

  it("leaves the line where service.env already names agent-service.conf's STATUS_PORT", async () => {
    const root = setUp({ conf: "PACKAGE_SOURCE=owner/repo\nSTATUS_PORT=8800", serviceEnv: `${SERVICE_ENV_BEFORE_STATUS}STATUS_PORT=8800\n` });
    const { status, output, calls } = await upgrade(root);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(`${SERVICE_ENV_BEFORE_STATUS}STATUS_PORT=8800\n`);
    expect(output).not.toContain("changed    STATUS_PORT");
    expect(calls.filter((call) => /^docker (rm|run -d|restart)/.test(call))).toEqual(["docker restart agent-dispatcher"]);
  });

  // A Serve that fails is said, but leaves --restart's status alone: the
  // dispatcher did restart, and the check after it is what fails, naming the door.
  it("refuses to publish the door on the Funnel's port, leaving the Funnel as it is", async () => {
    const root = setUp({ conf: "PACKAGE_SOURCE=owner/repo\nSERVE_PORT=10000" });
    const { status, output, calls } = await upgrade(root);

    expect(status).toBe(0);
    expect(output).toContain("SERVE_PORT is 10000, the Funnel's port, which is public and the webhook door's");
    expect(tailscaleChanges(calls)).toEqual([]);
  });

  it("says what to run where Tailscale will not serve, the dispatcher's restart still finished", async () => {
    const root = setUp();
    const { status, output, calls } = await upgrade(root, { FAKE_SERVE_FAIL: "1" });

    expect(status).toBe(0);
    expect(output).toContain("The dispatcher 1.2.2 is listening.");
    expect(calls).toContain("docker restart agent-dispatcher");
    expect(output).toContain(`tailscale serve could not publish :8792 to the status door, 127.0.0.1:8792: is Tailscale up? Run it by hand: ${SERVE}`);
  });

  it("touches neither the line nor Serve on --install, which restarts nothing", async () => {
    const root = setUp({ container: "before-status" });
    const { status, calls } = await runScript(root, "unraid/upgrade-unraid.sh", ["--install", "1.2.3", path.join(root, "release", TARBALL)]);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(SERVICE_ENV_BEFORE_STATUS);
    expect(calls.filter((call) => call.startsWith("tailscale "))).toEqual([]);
  });

  it("does it within upgrade.sh, the Funnel left as it is", async () => {
    const root = setUp({ container: "before-status" });
    const { status, calls } = await run(root);

    expect(status).toBe(0);
    expect(serviceEnv(root)).toBe(SERVICE_ENV);
    expect(tailscaleChanges(calls)).toEqual([SERVE]);
  });

  describe("install-unraid.sh", () => {
    it("fails where Tailscale will not serve", async () => {
      const { status, output } = await install(setUp(), { FAKE_SERVE_FAIL: "1" });

      expect(status).toBe(1);
      expect(output).toContain("tailscale serve could not publish :8792 to the status door");
    });

    it("writes STATUS_PORT=8792 after STATE_FILE, creates the container with its health check, and publishes the door with Serve, the Funnel unchanged", async () => {
      const root = setUp({ container: "missing", serviceEnv: SERVICE_ENV_BEFORE_STATUS });
      const { status, output, calls } = await install(root);

      expect(status).toBe(0);
      expect(serviceEnv(root)).toBe(SERVICE_ENV);
      expect(calls.find((call) => call.startsWith("docker run -d"))).toContain(HEALTH_FLAGS);
      expect(tailscaleChanges(calls)).toEqual([SERVE]);
      expect(output).toContain("unchanged  :10000 is public, to the webhook door");
      expect(output).toContain("== The status door");
    });

    it("leaves the Serve that is already so", async () => {
      const root = setUp();
      fs.writeFileSync(path.join(root, "state", "serve"), "https://unraid.example:8792 (tailnet only)\n|-- / proxy http://127.0.0.1:8792\n");
      const { status, output, calls } = await install(root);

      expect(status).toBe(0);
      expect(tailscaleChanges(calls)).toEqual([]);
      expect(output).toContain("unchanged  :8792 serves the status door to the tailnet");
    });

    it("publishes again a :8792 someone put on the Funnel, so it is the tailnet's alone", async () => {
      const root = setUp();
      fs.writeFileSync(path.join(root, "state", "serve"), "https://unraid.example:8792 (Funnel on)\n|-- / proxy http://127.0.0.1:8792\n");
      const { status, calls } = await install(root);

      expect(status).toBe(0);
      expect(tailscaleChanges(calls)).toEqual([SERVE]);
    });

    it('opts out with STATUS_PORT="": no STATUS_PORT line and no Serve', async () => {
      const root = setUp({ conf: OPT_OUT });
      const { status, output, calls } = await install(root);

      expect(status).toBe(0);
      expect(serviceEnv(root)).toBe(SERVICE_ENV_BEFORE_STATUS);
      expect(calls.filter((call) => call.startsWith("tailscale serve"))).toEqual([]);
      expect(output).toContain("off        the status door");
    });
  });
});

describe("the install scripts' package, from the release's tarball (#576)", { concurrent: true }, () => {
  const RELEASE_URL = `https://github.com/owner/repo/releases/download/v1.2.3/${TARBALL}`;
  const downloads = (calls: readonly string[]): string[] =>
    calls.filter((call) => call.startsWith("curl ")).map((call) => call.split(" ").at(-1) ?? "");

  describe("install-unraid.sh", () => {
    const install = (root: string, version = "1.2.3") => runScript(root, "unraid/install-unraid.sh", [version]);

    it("installs a version that is not installed from the downloaded tarball, its digest checked, asking for no token and reading no terminal", async () => {
      const root = setUp();
      const { status, output, calls } = await install(root);

      expect(output).not.toContain("needs a terminal");
      expect(output).not.toMatch(/GitHub token|read:packages/);
      expect(status).toBe(0);
      expect(downloads(calls)).toEqual([RELEASE_URL, `${RELEASE_URL}.sha256`]);
      for (const call of calls.filter((c) => c.startsWith("curl "))) expect(call).toContain("--proto =https --proto-redir =https");
      const npm = calls.filter((call) => call.startsWith("docker run --rm"));
      expect(npm).toHaveLength(1);
      expect(npm[0]).toMatch(new RegExp(`npm install --prefix /pkg .*/release/${TARBALL.replaceAll(".", "\\.")}$`));
      expect(npm[0]).not.toContain("npmrc");
      expect(installed(root, "appdata/pkg")).toBe("1.2.3");
      expect(output).toContain(`installed  ${NAME} 1.2.3`);
      // The downloaded tarball is removed once installed.
      expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
    });

    it("installs onto a server with no package yet", async () => {
      const root = setUp({ fresh: true });
      const { status, output } = await install(root);

      expect(output).not.toMatch(/GitHub token|no such file/i);
      expect(status).toBe(0);
      expect(installed(root, "appdata/pkg")).toBe("1.2.3");
    });

    it.each([
      ["the tarball", TARBALL, RELEASE_URL],
      ["its .sha256", `${TARBALL}.sha256`, `${RELEASE_URL}.sha256`],
    ])("stops, naming the URL and leaving the package as it was, when %s cannot be downloaded", async (_what, file, url) => {
      const root = setUp();
      fs.rmSync(path.join(root, "release", file));
      const { status, output, calls } = await install(root);

      expect(status).toBe(1);
      expect(output).toContain(`Could not download ${url}`);
      expect(calls.filter((call) => call.startsWith("docker run"))).toEqual([]);
      expect(installed(root, "appdata/pkg")).toBe("1.2.2");
      expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
    });

    it("stops, naming the URL and leaving the package as it was, when the tarball does not match its .sha256", async () => {
      const root = setUp({ digest: "0".repeat(64) });
      const { status, output, calls } = await install(root);

      expect(status).toBe(1);
      expect(output).toContain(`${RELEASE_URL} does not match its .sha256`);
      expect(calls.filter((call) => call.startsWith("docker run"))).toEqual([]);
      expect(installed(root, "appdata/pkg")).toBe("1.2.2");
    });

    it("refuses before changing anything, naming PACKAGE_SOURCE, where it is not set and the package is not at the version", async () => {
      const root = setUp({ conf: "" });
      const { status, output, calls } = await install(root);

      expect(status).toBe(2);
      expect(output).toContain("set PACKAGE_SOURCE=<owner>/<repo>");
      expect(output).toContain("Nothing was changed.");
      expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
    });

    it("leaves the package at the version already installed alone, downloading nothing and needing no PACKAGE_SOURCE or terminal", async () => {
      const root = setUp({ conf: "" });
      const { status, output, calls } = await install(root, "1.2.2");

      expect(output).not.toContain("needs a terminal");
      expect(status).toBe(0);
      expect(output).toContain(`unchanged  ${NAME} 1.2.2`);
      expect(downloads(calls)).toEqual([]);
      expect(calls.filter((call) => call.startsWith("docker run --rm"))).toEqual([]);
    });
  });

  describe("install-box.sh", () => {
    // The script writes under /etc and /usr/local, so it cannot run whole here:
    // its "The package" section is run as it stands in the script, with the
    // settings, the layout (#901) and version_in() it is reached with.
    const runSection = (root: string, version: string, env: Record<string, string> = {}) => {
      const text = fs.readFileSync(deployFile("box/install-box.sh"), "utf8");
      const start = text.indexOf('echo "== The package"');
      const end = text.indexOf(`echo "== The worker's settings"`);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const layoutStart = text.indexOf("PREFIX=${PREFIX:-");
      const layoutEnd = text.indexOf("# The repository the release's tarball");
      expect(layoutEnd).toBeGreaterThan(layoutStart);
      const definesVersionIn = /^version_in\(\) .*$/m.exec(text)?.[0];
      expect(definesVersionIn).toBeDefined();
      fs.writeFileSync(
        path.join(root, "svc", "box-package.sh"),
        [
          "set -euo pipefail",
          `. "$(dirname "$0")/agent-service.conf"`,
          `version=${version}`,
          text.slice(layoutStart, layoutEnd),
          definesVersionIn,
          text.slice(start, end),
        ].join("\n"),
      );
      return runScript(root, "box-package.sh", [], { TMPDIR: path.join(root, "stage"), ...env });
    };

    it("installs a version that is not installed from the downloaded tarball, its digest checked, asking for no token", async () => {
      const root = setUp();
      const { status, output, calls } = await runSection(root, "1.2.3");

      expect(output).not.toMatch(/GitHub token|read:packages/);
      expect(status).toBe(0);
      expect(downloads(calls)).toEqual([RELEASE_URL, `${RELEASE_URL}.sha256`]);
      for (const call of calls.filter((c) => c.startsWith("curl "))) expect(call).toContain("--proto =https --proto-redir =https");
      const npm = calls.filter((call) => call.startsWith("npm "));
      expect(npm).toHaveLength(1);
      // In a folder of its own, by a staging folder renamed once whole, and
      // current left naming the version the worker runs (#901).
      expect(npm[0]).toMatch(new RegExp(`^npm install --prefix ${root}/opt/versions/\\.1\\.2\\.3\\.new .*/${TARBALL.replaceAll(".", "\\.")}$`));
      expect(npm[0]).not.toContain("userconfig");
      expect([installed(root, "opt/versions/1.2.3"), installed(root, "opt/current")]).toEqual(["1.2.3", "1.2.2"]);
      expect(fs.readdirSync(path.join(root, "opt", "versions")).sort()).toEqual(["1.2.2", "1.2.3"]);
      expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
    });

    it.each([
      ["the tarball", TARBALL, RELEASE_URL],
      ["its .sha256", `${TARBALL}.sha256`, `${RELEASE_URL}.sha256`],
    ])("stops, naming the URL and leaving the package as it was, when %s cannot be downloaded", async (_what, file, url) => {
      const root = setUp();
      fs.rmSync(path.join(root, "release", file));
      const { status, output, calls } = await runSection(root, "1.2.3");

      expect(status).toBe(1);
      expect(output).toContain(`Could not download ${url}`);
      expect(calls.filter((call) => call.startsWith("npm"))).toEqual([]);
      expect(installed(root, "opt/current")).toBe("1.2.2");
      expect(fs.readdirSync(path.join(root, "stage"))).toEqual([]);
    });

    it("stops, naming the URL and leaving the package as it was, when the tarball does not match its .sha256", async () => {
      const root = setUp({ digest: "0".repeat(64) });
      const { status, output, calls } = await runSection(root, "1.2.3");

      expect(status).toBe(1);
      expect(output).toContain(`${RELEASE_URL} does not match its .sha256`);
      expect(calls.filter((call) => call.startsWith("npm"))).toEqual([]);
      expect(installed(root, "opt/current")).toBe("1.2.2");
    });

    it("leaves the package at the version already installed alone, downloading nothing", async () => {
      const root = setUp();
      const { status, output, calls } = await runSection(root, "1.2.2");

      expect(status).toBe(0);
      expect(output).toContain(`unchanged  ${NAME} 1.2.2`);
      expect(calls).toEqual([]);
    });

    it("refuses before changing anything, naming PACKAGE_SOURCE, where it is not set and the package is not at the version", async () => {
      const root = setUp({ conf: "" });
      for (const file of ["install-box.sh", "runs.sh"]) fs.copyFileSync(deployFile(`box/${file}`), path.join(root, "svc", "box", file));
      const { status, output, calls } = await runScript(root, "box/install-box.sh", ["1.2.3"]);

      expect(status).toBe(2);
      expect(output).toContain("set PACKAGE_SOURCE=<owner>/<repo>");
      expect(output).toContain("Nothing was changed.");
      expect(calls.filter((call) => !call.startsWith("id "))).toEqual([]);
    });
  });
});

describe("the deploy scripts", () => {
  // Every shell script of the tree: the front door, lib.sh, the host adapters
  // and their scripts, the box's scripts and the compatibility shims.
  const scripts = deployFiles().filter((file) => file.endsWith(".sh"));

  it("use no registry token, and no doc of the deployment tells an operator to make one", async () => {
    expect(scripts).toContain("host/unraid/install-unraid.sh");
    expect(scripts).toContain("box/install-box.sh");
    const doc = fs.readFileSync(path.join(import.meta.dirname, "..", "..", "docs", "deploying-the-service.md"), "utf8");
    const workedExample = doc.slice(doc.indexOf("## A worked example: the maintainer's Unraid server"));
    expect(workedExample).not.toBe(doc);
    const texts: [string, string][] = [
      ...deployFiles().map((file): [string, string] => [file, fs.readFileSync(deployFile(file), "utf8")]),
      ["the deployment doc's worked example", workedExample],
    ];
    for (const [file, text] of texts) {
      for (const word of ["read:packages", "_authToken", "npm.pkg.github.com", "GitHub token", "registry route"]) {
        expect(text, `${file} names ${word}`).not.toContain(word);
      }
    }
  });

  it("name a tarball wherever a half's closing advice names the other half", async () => {
    for (const file of ["host/unraid/upgrade-unraid.sh", "box/upgrade-box.sh"]) {
      const text = fs.readFileSync(deployFile(file), "utf8");
      const advice = text.match(/\((upgrade-(?:box|unraid)\.sh [^,]*),/)?.[1];
      expect(advice, file).toBe(`upgrade-${file === "box/upgrade-box.sh" ? "unraid" : "box"}.sh $version <tarball>`);
    }
  });

  // CI's shellcheck runs without -x and knows no shell for a file with neither:
  // a script read with `.` names its shell in a directive instead (#737).
  it("name their shell on the first line, by a shebang or, for one read with ., a shellcheck directive", async () => {
    expect(scripts).toContain("host/unraid/dispatcher-container.sh");
    expect(scripts).toContain("lib.sh");
    expect(scripts).toContain("host/unraid.sh");
    for (const file of scripts) {
      const first = fs.readFileSync(deployFile(file), "utf8").split("\n")[0];
      expect(first, file).toMatch(/^(#!\/usr\/bin\/env bash|# shellcheck shell=bash)$/);
    }
  });

  it("name no owner, address or account in the orchestrator", async () => {
    const text = fs.readFileSync(deployFile("host/unraid/upgrade.sh"), "utf8");
    const code = text.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
    expect(code).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(text).not.toContain("jeffwlawson");
  });
});

/** A release's tarball and its .sha256 in the stubbed release folder, beside 1.2.3's. */
const attachRelease = (root: string, version: string): void => {
  const name = TARBALL.replace("1.2.3", version);
  const tarball = pkgJson(version);
  fs.writeFileSync(path.join(root, "release", name), tarball);
  fs.writeFileSync(path.join(root, "release", `${name}.sha256`), `${createHash("sha256").update(tarball).digest("hex")}  ${name}\n`);
};

describe("upgrade --auto (#862)", { concurrent: true }, () => {
  type Notification = { readonly severity: string; readonly subject: string; readonly body: string };
  /** NOTIFY_CMD, a stub recording each call's three arguments, NUL-separated. */
  const NOTIFY = `printf '%s\\0%s\\0%s\\0' "$1" "$2" "$3" >>"$FAKE/state/notified"`;
  const notifications = (root: string): Notification[] => {
    const file = path.join(root, "state", "notified");
    if (!fs.existsSync(file)) return [];
    const parts = fs.readFileSync(file, "utf8").split("\0").slice(0, -1);
    const out: Notification[] = [];
    for (let i = 0; i < parts.length; i += 3) out.push({ severity: parts[i] ?? "", subject: parts[i + 1] ?? "", body: parts[i + 2] ?? "" });
    return out;
  };
  const dedupFile = (root: string): string => path.join(root, "appdata", "state", "agent-service-notified");
  const dedup = (root: string): string => (fs.existsSync(dedupFile(root)) ? fs.readFileSync(dedupFile(root), "utf8") : "");

  /** Both machines on 1.2.2 with agent-box-ctl on the box, 1.2.3 the latest, and NOTIFY_CMD the stub, unless `conf` says otherwise. */
  const autoSetUp = (setup: Setup & { readonly notifyCmd?: boolean; readonly boxCtl?: boolean } = {}): string => {
    const root = setUp({ ...setup, conf: setup.conf ?? "PACKAGE_SOURCE=owner/repo" });
    if (setup.notifyCmd !== false) {
      fs.writeFileSync(path.join(root, "bin", "notify-cmd"), `#!/usr/bin/env bash\necho "notify-cmd $*" >>"$FAKE/state/calls"\n${NOTIFY}\n`, { mode: 0o755 });
      fs.appendFileSync(path.join(root, "svc", "agent-service.conf"), `NOTIFY_CMD=${root}/bin/notify-cmd\n`);
    }
    fs.mkdirSync(path.join(root, "appdata", "state"), { recursive: true });
    if (setup.boxCtl !== false) withBoxCtl(root);
    attachRelease(root, "1.2.2");
    checkUpdate(root, setup.installed ?? "1.2.2", "1.2.3", setup.installed === "1.2.3" ? "up-to-date" : "clean-update");
    return root;
  };
  const auto = (root: string, env: Record<string, string> = {}, args: readonly string[] = []) =>
    runScript(root, "agent-service.sh", ["upgrade", "--auto", ...args], { HOST_ADAPTER: "unraid", PROMPT_TTY: path.join(root, "no-such-terminal"), ...env });
  const actionRequired = (root: string): void => {
    fs.writeFileSync(
      path.join(root, "check-update.json"),
      `${JSON.stringify({
        installedVersion: "1.2.2",
        latestVersion: "1.2.3",
        status: "action-required",
        releaseUrl: "https://github.com/owner/repo/releases/tag/v1.2.3",
        adopterActions: [{ version: "1.2.3", scope: "per-box", text: "Run install-box.sh again for the new proxy rule.", commit: "abc1234" }],
      })}\n`,
    );
    fs.writeFileSync(
      path.join(root, "check-update.txt"),
      "Installed: 1.2.2\nLatest:    1.2.3\nStatus:    action-required: 1 adopter action(s)\n\n1.2.3 (https://github.com/owner/repo/releases/tag/v1.2.3)\n  - Per box: Run install-box.sh again for the new proxy rule. (abc1234)\n",
    );
  };
  const noSecret = (root: string, output: string, calls: readonly string[]): void => {
    for (const secret of [SECRET, SUDO_PASSWORD]) {
      expect(output).not.toContain(secret);
      expect(calls.join("\n")).not.toContain(secret);
      expect(JSON.stringify(notifications(root))).not.toContain(secret);
      expect(dedup(root)).not.toContain(secret);
    }
  };

  it("exits 0 and prints nothing where the dispatcher is on the latest, telling nothing and touching nothing", async () => {
    const root = autoSetUp({ installed: "1.2.3" });
    const { status, output, calls } = await auto(root);

    expect(output).toBe("");
    expect(status).toBe(0);
    expect(notifications(root)).toEqual([]);
    expect(touches(calls)).toEqual([]);
    expect(calls.filter((call) => /^(curl|ssh|scp|sudo) /.test(call))).toEqual([]);
  });

  it("holds an upgrade a Per box: action asks for, changing nothing and warning once, listing the version and the action", async () => {
    const root = autoSetUp();
    actionRequired(root);
    const first = await auto(root);

    expect(first.status).toBe(0);
    expect(touches(first.calls)).toEqual([]);
    expect(first.calls.filter((call) => /^(curl|ssh|scp|sudo) /.test(call))).toEqual([]);
    const told = notifications(root);
    expect(told).toHaveLength(1);
    expect(told[0]?.severity).toBe("warning");
    expect(told[0]?.subject).toBe("agent-service: 1.2.3 is held, a release asks for an adopter action");
    expect(told[0]?.body).toContain("--auto did not upgrade from 1.2.2 to 1.2.3, and changed nothing on either machine");
    expect(told[0]?.body).toContain("  - Per box: Run install-box.sh again for the new proxy rule. (abc1234)");
    expect(dedup(root)).toBe("held 1.2.3\n");

    const second = await auto(root);
    expect(second.status).toBe(0);
    expect(notifications(root)).toHaveLength(1);
    expect(touches(second.calls.slice(first.calls.length))).toEqual([]);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.2", "1.2.2"]);
  });

  it("skips, changing nothing and waiting for nothing, where the worker holds a job", async () => {
    const root = autoSetUp({ held: [heldJobs(["implement", "owner/app", 7])] });
    const { status, output, calls } = await auto(root);

    expect(status).toBe(0);
    expect(output).toContain("The worker holds 1 job(s), so --auto changes nothing now; the next tick tries again:\n  implement on owner/app#7");
    expect(calls.filter((call) => call.startsWith("sleep"))).toEqual([]);
    expect(touches(calls)).toEqual([]);
    expect(calls.filter((call) => /^(curl|ssh|scp|sudo) /.test(call))).toEqual([]);
    expect(notifications(root)).toEqual([]);
  });

  it("waits for nothing where the worker takes a job while the version is installed, putting the version before back on both and restarting neither (#872)", async () => {
    const root = autoSetUp({ held: [heldJobs(), heldJobs(["review", "owner/app", 9])] });
    const { status, output, calls } = await auto(root);

    expect(status).toBe(0);
    expect(output).toContain("The worker holds 1 job(s), so --auto does not wait for them:\n  review on owner/app#9");
    expect(output).toContain("1.2.2 is installed again on both machines, and neither service was restarted; the next tick tries 1.2.3 again.");
    expect(calls.filter((call) => call.startsWith("sleep"))).toEqual([]);
    expect(calls.filter((call) => /^(systemctl|docker) restart/.test(call))).toEqual([]);
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.2", "1.2.2"]);
    // On the box, 1.2.3 went into its own folder and current never moved, so
    // putting 1.2.2 back installed nothing over the running worker's (#901).
    expect(boxInstalls(root, calls)).toEqual([`${root}/opt/versions/.1.2.3.new`]);
    expect(fs.readlinkSync(path.join(root, "opt", "current"))).toBe("versions/1.2.2");
    expect(output).toContain(`1.2.2 is installed already, in ${root}/opt/versions/1.2.2: nothing is installed over it.`);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.2", "1.2.2"]);
    expect(notifications(root)).toEqual([]);
    // Nothing is remembered against 1.2.3, so the next tick tries it again.
    expect(dedup(root)).toBe("");
  });

  it("refuses with an alert where the worker cannot be asked once the version is installed, putting the version before back and waiting for nothing (#872)", async () => {
    const root = autoSetUp({ held: [heldJobs(), "unreachable"] });
    const { status, output, calls } = await auto(root);

    expect(status).toBe(2);
    expect(output).toContain("Nothing was changed on either machine.");
    expect(calls.filter((call) => call.startsWith("sleep"))).toEqual([]);
    expect(calls.filter((call) => /^(systemctl|docker) restart/.test(call))).toEqual([]);
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.2", "1.2.2"]);
    const told = notifications(root);
    expect(told.map((note) => note.severity)).toEqual(["alert"]);
    expect(told[0]?.body).toContain("could not tell which jobs the worker holds once 1.2.3 was installed: the worker could not be reached");
    expect(dedup(root)).not.toContain("failed 1.2.3");
  });

  it("alerts where the version before cannot be installed again after the worker takes a job (#872)", async () => {
    const root = autoSetUp({ held: [heldJobs(), heldJobs(["review", "owner/app", 9])] });
    for (const file of fs.readdirSync(path.join(root, "release")).filter((name) => name.includes("1.2.2"))) fs.rmSync(path.join(root, "release", file));
    const { status, calls } = await auto(root);

    expect(status).toBe(1);
    expect(calls.filter((call) => /^(systemctl|docker) restart/.test(call))).toEqual([]);
    const told = notifications(root);
    expect(told.map((note) => [note.severity, note.subject])).toEqual([["alert", "agent-service: --auto installed 1.2.3, and could not install 1.2.2 again"]]);
    expect(told[0]?.body).toContain("the worker took 1 job(s) while 1.2.3 was being installed");
  });

  it("rolls back an install that fails before a restart by installing the version before again, waiting for nothing and restarting neither (#872)", async () => {
    const root = autoSetUp({ held: [heldJobs(), heldJobs(["review", "owner/app", 9])] });
    const { status, output, calls } = await auto(root, { FAKE_UNRAID_INSTALL_FAIL_ON: TARBALL });

    expect(status).toBe(1);
    expect(output).not.toContain("== --auto: rolling both machines back");
    expect(calls.filter((call) => call.startsWith("sleep"))).toEqual([]);
    expect(calls.filter((call) => /^(systemctl|docker) restart/.test(call))).toEqual([]);
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.2", "1.2.2"]);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.2", "1.2.2"]);
    const told = notifications(root);
    expect(told.map((note) => [note.severity, note.subject])).toEqual([["alert", "agent-service: the upgrade to 1.2.3 failed and was rolled back to 1.2.2"]]);
    expect(told[0]?.body).toContain("the install on Unraid stopped, before either service was restarted.");
    expect(told[0]?.body).toContain("Rolled back before either service was restarted");
    expect(dedup(root)).toBe("failed 1.2.3\n");
  });

  it("puts what check-update said on stderr into its alert where it cannot tell the latest release (#872)", async () => {
    const root = autoSetUp();
    const { status } = await auto(root, { FAKE_CHECK_UPDATE_STATUS: "1" });

    expect(status).toBe(2);
    const told = notifications(root);
    expect(told.map((note) => note.severity)).toEqual(["alert"]);
    expect(told[0]?.body).toContain("Could not tell the latest release, check-update said: agent-workflows 1.2.3: check-update");
  });

  it("alerts each release whose deploy bundle it refuses, not only the first (#872)", async () => {
    const root = autoSetUp();
    attachBundle(root, () => {}, "0".repeat(64));
    const first = await auto(root);

    expect(first.status).toBe(2);
    expect(dedup(root)).toBe("refused bundle-1.2.3\n");
    // 1.2.4 is refused the same way while the host is still on 1.2.2.
    checkUpdate(root, "1.2.2", "1.2.4", "clean-update");
    const later = "agent-service-1.2.4.tgz";
    fs.writeFileSync(path.join(root, "release", later), "not a bundle\n");
    fs.writeFileSync(path.join(root, "release", `${later}.sha256`), `${"0".repeat(64)}  ${later}\n`);
    const second = await auto(root);

    expect(second.status).toBe(2);
    const told = notifications(root);
    expect(told.map((note) => note.severity)).toEqual(["alert", "alert"]);
    expect(told[0]?.body).toContain("to 1.2.3's from agent-service-1.2.3.tgz");
    expect(told[1]?.body).toContain("to 1.2.4's from agent-service-1.2.4.tgz");
    expect(dedup(root)).toBe("refused bundle-1.2.4\n");
  });

  it("refuses with an alert, asking for no password, on a box without agent-box-ctl", async () => {
    const root = autoSetUp({ boxCtl: false });
    const { status, output, calls } = await auto(root);

    expect(status).toBe(2);
    expect(output).not.toContain("sudo password");
    expect(calls.filter((call) => call.startsWith("scp ") || call.startsWith("sudo -S"))).toEqual([]);
    expect(touches(calls)).toEqual([]);
    // ssh is run in batch mode, so it asks for no password either.
    expect(calls.filter((call) => call.startsWith("ssh ")).every((call) => call.includes("BatchMode=yes"))).toBe(true);
    const told = notifications(root);
    expect(told.map((note) => note.severity)).toEqual(["alert"]);
    expect(told[0]?.body).toContain("cannot run /usr/local/sbin/agent-box-ctl with no password, and --auto asks for none");
    expect(told[0]?.body).toContain("upgrade --sync-box 1.2.3 once, from a terminal");
  });

  it("upgrades both, runs the fleet check and tells normal where it passes", async () => {
    const root = autoSetUp();
    const { status, output, calls } = await auto(root);

    expect(output).toContain("Both machines run 1.2.3 and share the secret.");
    expect(status).toBe(0);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
    expect(calls.filter((call) => call.endsWith(" fleet-check"))).toHaveLength(1);
    expect(notifications(root)).toEqual([
      { severity: "normal", subject: "agent-service: upgraded to 1.2.3", body: "Both machines run 1.2.3, upgraded from 1.2.2, and share the secret. The fleet check passed." },
    ]);
    expect(dedup(root)).toBe("upgraded 1.2.3\n");
    noSecret(root, output, calls);
  });

  it("keeps the upgrade and warns, ending non-zero, where the fleet check finds a problem", async () => {
    const root = autoSetUp();
    const { status, calls } = await auto(root, { FAKE_FLEET_STATUS: "1" });

    expect(status).toBe(1);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.3", "1.2.3"]);
    expect(calls.filter((call) => call.includes("install 1.2.2"))).toEqual([]);
    const told = notifications(root);
    expect(told.map((note) => [note.severity, note.subject])).toEqual([["warning", "agent-service: upgraded to 1.2.3, but the fleet check found problems"]]);
    expect(told[0]?.body).toContain("The upgrade is kept, but the fleet check ended with 1");
  });

  it("rolls both back to the version before and alerts where the fingerprints differ after the restart, and does not try the version again", async () => {
    const root = autoSetUp();
    const { status, output, calls } = await auto(root, { FAKE_BROKEN_VERSION: "1.2.3" });

    expect(status).toBe(1);
    expect(output).toContain("FAILED: the shared secret's fingerprints differ");
    expect(output).toContain("== --auto: rolling both machines back to 1.2.2");
    expect([installed(root, "appdata/pkg"), installed(root, "opt/current")]).toEqual(["1.2.2", "1.2.2"]);
    expect([running(root, "dispatcher"), running(root, "worker")]).toEqual(["1.2.2", "1.2.2"]);
    expect(calls).toContain("sudo -n /usr/local/sbin/agent-box-ctl install 1.2.2");
    // The box's way back is current moved back to 1.2.2's folder, still there,
    // with nothing installed over it, and 1.2.3's kept as the one before (#901).
    expect(boxInstalls(root, calls)).toEqual([`${root}/opt/versions/.1.2.3.new`]);
    expect(currentAtRestarts(root)).toEqual(["versions/1.2.3", "versions/1.2.2"]);
    expect(fs.readdirSync(path.join(root, "opt", "versions")).sort()).toEqual(["1.2.2", "1.2.3"]);
    // The way back restarts at once: a worker that fails its checks may not answer its held door.
    expect(calls.filter((call) => call.startsWith("docker exec -i"))).toHaveLength(2);
    const told = notifications(root);
    expect(told.map((note) => [note.severity, note.subject])).toEqual([["alert", "agent-service: the upgrade to 1.2.3 failed and was rolled back to 1.2.2"]]);
    expect(told[0]?.body).toContain("the shared secret's fingerprints differ (ffffffffffffffff on Unraid, 0123456789abcdef on the box)");
    expect(told[0]?.body).toContain("Rolled back: both machines run 1.2.2 again and share the secret.");
    expect(calls.filter((call) => call.endsWith(" fleet-check"))).toEqual([]);
    noSecret(root, output, calls);

    const again = await auto(root, { FAKE_BROKEN_VERSION: "1.2.3" });
    expect(again.status).toBe(0);
    expect(again.output).toContain("--auto rolled back from 1.2.3 before, so it does not try it again");
    // The calls file is the scratch's, so the second run's are the ones after the first's.
    expect(touches(again.calls.slice(calls.length))).toEqual([]);
    expect(notifications(root)).toHaveLength(1);
  });

  it("alerts that the rollback failed too where the version before cannot be installed", async () => {
    const root = autoSetUp();
    for (const file of fs.readdirSync(path.join(root, "release")).filter((name) => name.includes("1.2.2"))) fs.rmSync(path.join(root, "release", file));
    const { status } = await auto(root, { FAKE_BROKEN_VERSION: "1.2.3" });

    expect(status).toBe(1);
    const told = notifications(root);
    expect(told.map((note) => [note.severity, note.subject])).toEqual([["alert", "agent-service: the upgrade to 1.2.3 failed, and so did the rollback to 1.2.2"]]);
    expect(told[0]?.body).toContain("The rollback to 1.2.2 failed too (it ended with 2)");
  });

  it("tells Unraid's notify script where NOTIFY_CMD is not set, its description on one line", async () => {
    const root = autoSetUp({ notifyCmd: false, conf: "PACKAGE_SOURCE=owner/repo\nUNRAID_NOTIFY=$FAKE/bin/unraid-notify" });
    fs.writeFileSync(path.join(root, "bin", "unraid-notify"), `#!/usr/bin/env bash\necho "unraid-notify $*" >>"$FAKE/state/calls"\n`, { mode: 0o755 });
    actionRequired(root);
    const { status, calls } = await auto(root);

    expect(status).toBe(0);
    const told = calls.filter((call) => call.startsWith("unraid-notify "));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^unraid-notify -e agent-service -s agent-service: 1\.2\.3 is held, a release asks for an adopter action -d --auto did not upgrade .* - Per box: Run install-box\.sh again for the new proxy rule\. \(abc1234\) -i warning$/);
  });

  it("prints the notification where neither NOTIFY_CMD nor Unraid's notify script is there", async () => {
    const root = autoSetUp({ notifyCmd: false, conf: "PACKAGE_SOURCE=owner/repo\nUNRAID_NOTIFY=$FAKE/bin/no-such-notify" });
    actionRequired(root);
    const { status, output } = await auto(root);

    expect(status).toBe(0);
    expect(output).toContain("[warning] agent-service: 1.2.3 is held, a release asks for an adopter action\n--auto did not upgrade");
    expect(dedup(root)).toBe("held 1.2.3\n");
  });

  it.each([[["--now"]], [["--sync-box"]], [["1.2.3"]]])("refuses --auto with %j, changing nothing", async (args) => {
    const root = autoSetUp();
    const { status, output, calls } = await auto(root, {}, args);

    expect(status).toBe(2);
    expect(output).toContain("--auto [--no-fleet-check]");
    expect(touches(calls)).toEqual([]);
    expect(notifications(root)).toEqual([]);
  });
});
