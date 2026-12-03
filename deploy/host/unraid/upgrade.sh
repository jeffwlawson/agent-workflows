#!/usr/bin/env bash
# upgrade.sh [--now] [--sync-box] [--no-fleet-check] latest|<version>, or
# upgrade.sh --auto [--no-fleet-check]: move both machines of
# the Unraid deployment, the dispatcher on Unraid and the worker on the agent
# box, to <version>, or to the latest release, then check both, compare them
# and run the fleet check. Uses no registry and no token: the release's tarball
# is downloaded here and checked against its .sha256. A box with its control
# helper, agent-box-ctl, downloads and checks it again itself, and is copied
# nothing; a box without it is copied the tarball, which it checks again.
#
# The Unraid adapter's upgrade (host/unraid.sh): agent-service.sh upgrade runs
# it, and so does the compatibility shim at unraid/upgrade.sh. upgrade-unraid.sh,
# beside it, and box/upgrade-box.sh are its two halves, and each can still be
# run alone to recover or roll back one machine. This script is the only one
# that knows about ssh. In order:
#   0. latest is the version agent-service.sh check-update names. Where the
#      dispatcher has it installed already, steps 2 to 4 are skipped: the checks
#      of step 5 say whether both machines run it, and nothing is restarted.
#   1. stage: download and check the release's deploy bundle,
#      agent-service-<version>.tgz, against its .sha256. Where its scripts
#      differ from this tree's, they replace them (lib.sh's update_deploy_tree:
#      agent-service.conf, known_hosts and the key are kept) and the run starts
#      again on them, once: the new run is given --reexec, which updates
#      nothing again. A release from before the bundle (404) keeps these
#      scripts. Then download and check the tarball. Where the box has its
#      control helper, agent-box-ctl, with no password (ADR 0013), nothing is
#      copied to it: it downloads and checks the release itself. Otherwise the
#      tarball and the box's scripts are copied to the box, as before, and its
#      sudo password is asked for. No service is touched; a failure leaves
#      both machines as they were.
#   2. install on the box, then on Unraid. Services are still untouched. On
#      the box the version goes in a folder of its own, beside the one the
#      worker runs, and current, the pointer its unit starts through, is not
#      moved (#901): the worker starts every step from the folder of the
#      version it started as, so a job it holds runs wholly on that version.
#   3. wait for the worker to hold nothing: no job running, none queued. Its
#      queue is in memory, so a restart drops what it holds, and a running job
#      starts again from the beginning. The worker's held door is asked from
#      inside the dispatcher's container, signed with the shared secret the
#      dispatcher already has there, so the secret is never printed, written or
#      put on a command line. While it waits it prints what it waits for. The
#      wait is bounded by IDLE_WAIT_MINUTES (agent-service.conf): past it, or
#      where the worker cannot be asked, it stops with both machines installed
#      and neither restarted. A worker with no held door (a release before it)
#      cannot tell, so it goes on. --now skips the wait and drops what is held.
#      One window stays open: a webhook landing between the idle answer and the
#      restart queues a job the restart drops; the dispatcher's scan dispatches
#      it again.
#   4. restart the worker, then straight after it the dispatcher, each waited for.
#      The box's restart points current at the version first. Rolling back is
#      the same run at the earlier version: on the box that moves current back
#      to its folder, installing it only where it has been pruned. Back to a
#      release from before the folder per version, the run is given --sync-box
#      (below), since that release's box scripts never move current.
#      With --sync-box, the worker's restart is the box's whole install
#      instead, install-box.sh at <version> (agent-box-ctl sync-box), which
#      brings its packages, mise, proxy and helper to the release, a Per box:
#      action's step, and restarts the worker.
#      Where the worker's fails, the dispatcher is left alone. A step that
#      stops prints the commands that finish the job, or the way back.
#   5. run both check scripts and compare their versions and fingerprints.
#   6. where both match, run fleet-check.sh, read-only, and end with its exit
#      code. --no-fleet-check skips it.
#
# The box is reached as BOX_SSH_USER@BOX_IP, with the key the operator has set
# up for it (BOX_SSH_KEY, or ssh's default). Host keys are kept beside the
# conf, never under ~/.ssh, which Unraid does not let ssh write. A run opens
# one ssh connection and every later ssh and scp shares it, so ssh asks for the
# box's password once (never with a key). Where sudo -n may run agent-box-ctl
# on the box, every box step is it, and nothing is asked for. Otherwise, on a
# box from before it, the box's sudo password is read once, from the terminal,
# and handed to each sudo on its stdin: never in an argument, a printed line or
# a file. --sync-box once installs the helper there.
#
# Run as root on Unraid:  bash /boot/config/agent-service/agent-service.sh upgrade 0.8.6
# Or, to restart at once: bash /boot/config/agent-service/agent-service.sh upgrade --now 0.8.6
# Or, to the latest:      bash /boot/config/agent-service/agent-service.sh upgrade latest
# Or, with the box's base: bash /boot/config/agent-service/agent-service.sh upgrade --sync-box 0.8.6
#
# --auto is the same upgrade to the latest release, for a schedule (an Unraid
# User Script, a systemd timer, cron) with nobody at it (ADR 0013). It asks for
# nothing: ssh runs in batch mode, and a box without agent-box-ctl is refused.
# It tells the operator through notify (lib.sh: NOTIFY_CMD, or else Unraid's
# notify script where it is executable, or else stdout), each event once, as
# remembered in the dispatcher's state folder (STATE_DIR). In order:
#   - up to date: exits 0 and prints nothing.
#   - a release since asks for any Adopter-Action, of any scope: changes
#     nothing, tells a warning listing them, and exits 0. A person upgrades.
#   - the worker holds a job: changes nothing and exits 0; the next tick tries
#     again. It never waits IDLE_WAIT_MINUTES for it. It is asked again once
#     both machines have the version installed: where it took a job since, the
#     version the dispatcher had is installed again on both, which still run
#     it, neither is restarted, and it exits 0 telling nothing. Where it cannot
#     be asked then, the same, as a refusal.
#   - once a package is installed, a step that fails (an install, a restart,
#     either check, the versions or the fingerprints) rolls both machines back
#     to the version the dispatcher had (before a restart, by installing it
#     again, restarting neither and waiting for nothing), tells an alert naming the failure and
#     whether the rollback worked, and exits 1. Later ticks do not try that
#     version again: a person does, with upgrade <version>.
#   - both match: runs the fleet check and tells normal where it passes, or
#     else a warning with what it found, keeping the upgrade, and ends with
#     its exit code.
#   - a refusal, which changes nothing, tells an alert and exits 2.
# Scheduled on Unraid:    bash /boot/config/agent-service/agent-service.sh upgrade --auto
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
# Settings that differ from the defaults below go in agent-service.conf, at the
# top of the deploy tree (agent-service.conf.example lists them), read by
# lib.sh as shell.
# shellcheck source=../../lib.sh
. "$(dirname "$0")/../../lib.sh"
load_conf
conf=$AGENT_SERVICE_CONF
# The box's scripts, copied to it at each upgrade of a box without agent-box-ctl.
box_dir=$AGENT_SERVICE_DIR/box

APPDATA=${APPDATA:-/mnt/user/appdata/agent-dispatcher}
STAGE_DIR=${STAGE_DIR:-/root}
BOX_SSH_USER=${BOX_SSH_USER:-}
BOX_SSH_KEY=${BOX_SSH_KEY:-}
BOX_IP=${BOX_IP:-}
PACKAGE_SOURCE=${PACKAGE_SOURCE:-}
PACKAGE_NAME=${PACKAGE_NAME:-}
CONTAINER=${CONTAINER:-agent-dispatcher}
# The box's control helper, where install-box.sh puts it.
BOX_CTL=/usr/local/sbin/agent-box-ctl
# The dispatcher's writable folder, where --auto remembers what it has told.
STATE_DIR=${STATE_DIR:-$APPDATA/state}
# Unraid's own notifier, --auto's where NOTIFY_CMD is not set.
UNRAID_NOTIFY=${UNRAID_NOTIFY:-/usr/local/emhttp/webGui/scripts/notify}
# The terminal the box's sudo password is read from.
PROMPT_TTY=${PROMPT_TTY:-/dev/tty}
IDLE_WAIT_MINUTES=${IDLE_WAIT_MINUTES:-90}
# How often the worker is asked while it holds a job, and how often a line says
# the wait goes on where nothing held has changed.
POLL_SECONDS=30
HEARTBEAT_SECONDS=300

# --auto's notifications: what lib.sh's notify remembers, and Unraid's
# notifier as the host's default, its description on one line.
# shellcheck disable=SC2034 # read by lib.sh's notify
NOTIFY_STATE=$STATE_DIR/agent-service-notified
notify_default() {
  if [ -x "$UNRAID_NOTIFY" ]; then
    "$UNRAID_NOTIFY" -e agent-service -s "$2" -d "$(tr '\n' ' ' <<<"$3" | sed 's/  */ /g;s/ $//')" -i "$1"
  else
    printf '[%s] %s\n%s\n' "$1" "$2" "$3"
  fi
}

refuse() {
  echo "$*" >&2
  if [ -n "$auto" ]; then
    local what="$*"
    notify alert refused "$(cksum <<<"$what" | cut -d' ' -f1)" "agent-service: --auto stopped, changing nothing" "$what" || true
  fi
  # The run a bundle's update started again: the scripts here are the
  # release's now, which is a change, though nothing else is.
  if [ -n "$reexec" ]; then
    echo "The deploy scripts here were updated to $version's; no package was installed and no service was touched on either machine." >&2
  else
    echo "Nothing was changed on either machine." >&2
  fi
  exit 2
}

# --reexec is the run's own: the run a deploy bundle's update starts again on
# the new scripts is given it, and it updates nothing again, so it cannot loop.
# It is given the version the first run resolved, never latest, and --current
# where that run found the dispatcher has it already.
now='' version='' reexec='' no_fleet_check='' sync_box='' current='' auto=''
usage() {
  echo "Usage: bash $0 [--now] [--sync-box] [--no-fleet-check] latest|<version>, for example: bash $0 0.8.6, or bash $0 --auto [--no-fleet-check]" >&2
  exit 2
}
for arg in "$@"; do
  case "$arg" in
    --now) now=1 ;;
    --no-fleet-check) no_fleet_check=1 ;;
    --sync-box) sync_box=1 ;;
    --reexec) reexec=1 ;;
    --current) current=1 ;;
    --auto) auto=1 ;;
    -*) usage ;;
    *) if [ -n "$version" ]; then usage; fi; version=$arg ;;
  esac
done
# --auto is the latest release, and a version only in the run it starts again;
# it neither drops what the worker holds nor changes the box's base.
if [ -n "$auto" ]; then
  if [ -n "$now" ] || [ -n "$sync_box" ] || [ -n "$current" ]; then usage; fi
  if [ -z "$version" ]; then version=latest; fi
  if [ "$version" != latest ] && [ -z "$reexec" ]; then usage; fi
fi
if [ "$version" != latest ] && ! is_semver "$version"; then usage; fi
if [ -n "$current" ] && { [ -z "$reexec" ] || [ "$version" = latest ]; }; then usage; fi
if [ "$(id -u)" -ne 0 ]; then refuse "Run this as root on Unraid."; fi
required=("$here/upgrade-unraid.sh" "$here/dispatcher-container.sh" "$here/check-unraid.sh" "$box_dir/upgrade-box.sh" "$box_dir/check-box.sh")
if [ -z "$no_fleet_check" ]; then required+=("$here/fleet-check.sh"); fi
# --sync-box on a box without the helper runs the copied install-box.sh, which
# installs the helper from beside it.
if [ -n "$sync_box" ]; then required+=("$box_dir/install-box.sh" "$box_dir/agent-box-ctl" "$box_dir/runs.sh"); fi
for script in "${required[@]}"; do
  if [ ! -f "$script" ]; then refuse "$(basename "$script") is not in $(dirname "$script"): copy the release's deploy tree to $AGENT_SERVICE_DIR first."; fi
done
if [ -z "$BOX_SSH_USER" ]; then refuse "Set BOX_SSH_USER in $conf: the box's admin account, which ssh logs in as and which may sudo."; fi
if [ -z "$BOX_IP" ]; then refuse "Set BOX_IP in $conf: the box's address on agentnet, which ssh reaches it at."; fi
if [ -n "$BOX_SSH_KEY" ] && [ ! -f "$BOX_SSH_KEY" ]; then refuse "BOX_SSH_KEY names $BOX_SSH_KEY, which is not there."; fi
if ! [[ $IDLE_WAIT_MINUTES =~ ^[0-9]+$ ]]; then refuse "IDLE_WAIT_MINUTES in $conf is $IDLE_WAIT_MINUTES: set it to a whole number of minutes."; fi

# The worker's answer to which jobs it holds, asked at its held door from
# inside the dispatcher's container, where WORKER_URL and WORKER_SECRET already
# are: the secret stays there. The question is a read only: it names no
# dispatcher instance, so the worker drops nothing for it. It prints one line,
# "jobs", "no-door" or "failed <reason>", then each held job on a line.
read -r -d '' ask_script <<'EOF' || true
import { createHmac } from "node:crypto";
const out = (...lines) => { process.stdout.write(lines.join("\n") + "\n"); };
const { WORKER_URL: jobs, WORKER_SECRET: secret } = process.env;
if (!jobs || !secret) {
  out("failed the dispatcher's container has no WORKER_URL or no WORKER_SECRET to ask with");
} else {
  const url = new URL("held", jobs);
  const body = JSON.stringify({ asked: new Date().toISOString() });
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  let reply;
  try {
    reply = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature-256": signature },
      body,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    reply = undefined;
    out(`failed the worker could not be reached at ${url}: ${error?.cause?.message ?? error?.message ?? error}`);
  }
  if (reply !== undefined) {
    const text = await reply.text().catch(() => "");
    let said;
    try { said = JSON.parse(text); } catch { said = undefined; }
    const refusal = typeof said?.refusal === "string" ? `: ${said.refusal}` : "";
    const list = said?.jobs;
    const fine = (job) => typeof job?.workflow === "string" && typeof job?.repo === "string" && Number.isInteger(job?.number);
    if (reply.status === 404) out("no-door");
    else if (reply.status === 401) out(`failed the worker refused the question's signature (401${refusal}): the dispatcher's WORKER_SECRET is not the worker's`);
    else if (reply.status !== 200) out(`failed the worker answered ${reply.status}${refusal}`);
    else if (!Array.isArray(list) || !list.every(fine)) out("failed the worker's answer is not a list of jobs");
    else out("jobs", ...list.map((job) => `${job.workflow} on ${job.repo}#${job.number}`));
  }
}
EOF
# Sets asked to jobs, no-door or failed, and held to the jobs, or the reason.
ask_worker() {
  local answer
  if ! answer=$(docker exec -i "$CONTAINER" node --input-type=module - <<<"$ask_script" 2>&1); then
    asked=failed held="the dispatcher's container, $CONTAINER, could not be asked to ask it: ${answer:-docker exec failed}"
    return
  fi
  case "$answer" in
    jobs*) asked=jobs held=$(tail -n +2 <<<"$answer") ;;
    no-door) asked=no-door held= ;;
    "failed "*) asked=failed held=${answer#failed } ;;
    *) asked=failed held="the answer was not one this script reads: $answer" ;;
  esac
}
count() { if [ -z "$1" ]; then echo 0; else wc -l <<<"$1" | tr -d ' '; fi; }
list() { sed 's/^/  /' <<<"$1"; }

# latest: the version the update check names, asked where the package is (the
# adapter's check-update). current is set where the dispatcher has it already.
if [ "$version" = latest ]; then
  if [ -z "$auto" ]; then
    echo "Asking agent-service.sh check-update for the latest release ..."
    if ! report=$(bash "$AGENT_SERVICE_DIR/agent-service.sh" check-update --json); then
      refuse "Could not tell the latest release: check-update said why, above."
    fi
  else
    # --auto is silent where it is up to date, and check-update --json writes
    # lines on stderr even then (the CLI's version line, and the adapter's line
    # for a throwaway container): they are kept, and shown only where it fails.
    said=$(mktemp)
    if ! report=$(bash "$AGENT_SERVICE_DIR/agent-service.sh" check-update --json 2>"$said"); then
      why=$(cat "$said")
      rm -f "$said"
      refuse "Could not tell the latest release, check-update said: ${why:-nothing}"
    fi
    rm -f "$said"
  fi
  field() { sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" <<<"$report" | head -n1; }
  latest=$(field latestVersion)
  installed_now=$(field installedVersion)
  update_status=$(field status)
  if ! is_semver "$latest" || ! is_semver "$installed_now"; then
    refuse "check-update's answer names no latest and installed version: $report"
  fi
  version=$latest
  if [ -n "$auto" ]; then
    case "$update_status" in
      up-to-date)
        # Silent, and a refusal told before is told again should it come back.
        notify_forget refused
        exit 0
        ;;
      action-required)
        # The actions as check-update prints them for a person, grouped by
        # release and scope; one more ask, made only when it is told.
        if ! notified held "$latest"; then
          actions=$(bash "$AGENT_SERVICE_DIR/agent-service.sh" check-update 2>&1 || true)
          notify warning held "$latest" "agent-service: $latest is held, a release asks for an adopter action" \
            "--auto did not upgrade from $installed_now to $latest, and changed nothing on either machine: a release since asks for an adopter action. Do each where it says, then run bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $latest (with --sync-box for a Per box: one).
$actions" || true
        fi
        exit 0
        ;;
      clean-update)
        if notified failed "$latest"; then
          echo "--auto rolled back from $latest before, so it does not try it again: upgrade to it by hand with bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $latest, or wait for a later release."
          exit 0
        fi
        ;;
    esac
  fi
  case "$update_status" in
    up-to-date)
      if [ "$installed_now" != "$latest" ]; then
        echo "The dispatcher has $installed_now installed, newer than the latest release, $latest: there is nothing to upgrade to. Nothing was changed on either machine."
        exit 0
      fi
      current=1
      ;;
    clean-update) echo "The latest release is $latest; the dispatcher has $installed_now, and no release since asks for an adopter action." ;;
    action-required)
      echo "The latest release is $latest; the dispatcher has $installed_now, and a release since asks for an adopter action."
      echo "Read each with bash $AGENT_SERVICE_DIR/agent-service.sh check-update, and do it where it says."
      ;;
    *) refuse "check-update's answer has a status this script does not read, '$update_status': $report" ;;
  esac
fi

# --auto changes nothing while the worker holds a job, and waits for none: the
# next tick asks again. A worker with no held door cannot tell, as below.
if [ -n "$auto" ]; then
  ask_worker
  if [ "$asked" = failed ]; then refuse "Could not tell which jobs the worker holds: $held."; fi
  if [ -n "$held" ]; then
    echo "The worker holds $(count "$held") job(s), so --auto changes nothing now; the next tick tries again:"
    list "$held"
    exit 0
  fi
fi

# The installed package is the one the dispatcher's install prefix depends on,
# unless PACKAGE_NAME names it.
# Neither file is there before the first install, which is not an error here:
# the refusals below say what to set instead.
if [ -z "$PACKAGE_NAME" ] && [ -f "$APPDATA/pkg/package.json" ]; then
  PACKAGE_NAME=$(tr -d '\n' <"$APPDATA/pkg/package.json" | sed -n 's/.*"dependencies": *{ *"\([^"]*\)".*/\1/p' || true)
fi
PKG_JSON=${PKG_JSON:-$APPDATA/pkg/node_modules/$PACKAGE_NAME/package.json}

# Where the release comes from: PACKAGE_SOURCE, or else the installed package's
# repository field, a string or {"url": ...}, in a github.com form only.
installed_json='' previous=''
if [ -f "$PKG_JSON" ]; then
  installed_json=$(tr -d '\n' <"$PKG_JSON")
  # What the dispatcher has installed now: the way back, if this stops partway.
  # Read as the halves read it.
  previous=$(grep -m1 '"version"' "$PKG_JSON" | sed 's/.*"version": *"\([^"]*\)".*/\1/' || true)
fi
source=$PACKAGE_SOURCE
if [ -z "$source" ]; then
  repository=$(sed -n 's/.*"repository": *"\([^"]*\)".*/\1/p' <<<"$installed_json")
  if [ -z "$repository" ]; then
    repository=$(sed -n 's/.*"repository": *{[^}]*"url": *"\([^"]*\)".*/\1/p' <<<"$installed_json")
  fi
  repository=${repository#git+}
  repository=${repository%.git}
  case "$repository" in
    github:*) source=${repository#github:} ;;
    https://github.com/* | http://github.com/* | git://github.com/* | ssh://git@github.com/*) source=${repository#*github.com/} ;;
    git@github.com:*) source=${repository#git@github.com:} ;;
    */*) case "$repository" in *:*) ;; *) source=$repository ;; esac ;;
  esac
fi
if ! [[ $source =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  refuse "Cannot tell which repository the release is downloaded from: set PACKAGE_SOURCE=<owner>/<repo> in $conf (no package is installed at $PKG_JSON, or it names no github.com repository)."
fi
name=$PACKAGE_NAME
if ! [[ $name =~ ^(@[a-z0-9._~-]+/)?[a-z0-9._~-]+$ ]]; then
  refuse "Cannot tell the package's name: set PACKAGE_NAME in $conf (no package is installed in $APPDATA/pkg to read it from)."
fi
# The asset's name: the package name with its @ dropped and / made -.
tarball=${name#@}
tarball="${tarball//\//-}-$version.tgz"
url="https://github.com/$source/releases/download/v$version/$tarball"

box="$BOX_SSH_USER@$BOX_IP"
# Never under ~/.ssh: host keys go beside the conf, a first connect is
# recorded and a later change of key is refused.
ssh_opts=(-o "UserKnownHostsFile=$AGENT_SERVICE_DIR/known_hosts" -o StrictHostKeyChecking=accept-new)
# With nobody at it, ssh asks for no password or passphrase: it fails instead.
if [ -n "$auto" ]; then ssh_opts+=(-o BatchMode=yes); fi
# The ssh spelt out for an operator to paste when a step stops: it runs after
# this script has ended, so it shares no connection and keeps its terminal.
pasted_opts=("${ssh_opts[@]}")
if [ -n "$BOX_SSH_KEY" ]; then pasted_opts+=(-i "$BOX_SSH_KEY"); fi
box_ssh=$(printf '%q ' ssh "${pasted_opts[@]}" -t "$box")
# The way back, should a step stop partway: this script at the version the
# dispatcher had, which on the box points current back at that version's
# folder, installing it first only where the folder has been pruned; to a
# release from before the folder per version (#901) it adds --sync-box itself,
# where that release's bundle says so (see the update below). It downloads that
# release's tarball, which a release published before its tarball was attached
# to it does not carry, and no script here installs a release without one.
earlier=${previous:-<the version the dispatcher runs>}
way_back() {
  echo "To put the box back instead: bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $earlier. That needs v$earlier's Release to carry its tarball and .sha256, which an older release may not." >&2
  echo "A release published before its tarball was attached to it cannot be rolled back to by script." >&2
}

# --auto, before either service is restarted: the version the dispatcher had,
# installed again on both machines, and neither restarted, so nothing waits for
# the worker. On the box that installs nothing over anything: the version is in
# its folder still, and current, which the install never moved, names it. Both still run that version, so with it installed again neither
# machine is changed. The box's helper downloads and checks it itself (--auto
# runs only where the box has it); Unraid's is downloaded and checked here.
put_back() {
  local back=${name#@}
  back="${back//\//-}-$previous.tgz"
  local back_url="https://github.com/$source/releases/download/v$previous/$back"
  echo
  echo "== --auto: installing $previous again on both machines, restarting neither"
  if ! download "$stage/$back" "$back_url" || ! download "$stage/$back.sha256" "$back_url.sha256" || ! digest_matches "$stage" "$back"; then
    echo "Could not download $back_url and its .sha256, or they do not match." >&2
    return 1
  fi
  box_do install "$previous" && bash "$here/upgrade-unraid.sh" --install "$previous" "$stage/$back"
}

# --auto, once both machines have the version installed and the worker holds a
# job (or cannot be asked whether it does): it waits for nothing. The version
# before is installed again, as it was, and the run ends with 0 where the
# worker holds a job, the next tick trying again, or as a refusal where it
# could not be asked. Where the version before cannot be installed again, it
# tells an alert and ends with 1.
auto_held() {
  local why
  if [ "$asked" = failed ]; then
    why="could not tell which jobs the worker holds once $version was installed: $held"
  else
    why="the worker took $(count "$held") job(s) while $version was being installed"
    echo "The worker holds $(count "$held") job(s), so --auto does not wait for them:"
    list "$held"
  fi
  if ! is_semver "$previous" || ! put_back; then
    notify alert putback "$version" "agent-service: --auto installed $version, and could not install ${previous:-the version before} again" \
      "--auto installed $version on both machines, then stopped before restarting either: $why. It could not install ${previous:-the version before} again, so both still run what they ran, with $version installed, which a restart starts. Run bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $version from a terminal to finish, or upgrade ${previous:-<the version before>} to go back." || true
    exit 1
  fi
  notify_forget putback
  if [ "$asked" = failed ]; then
    refuse "--auto stopped: $why. $previous is installed again on both machines, which still run it."
  fi
  echo "$previous is installed again on both machines, and neither service was restarted; the next tick tries $version again."
  exit 0
}

# --auto's rollback, once a package is installed and a step fails. Before a
# restart (<restarted> unset), it is put_back, which restarts nothing and so
# waits for nothing. After one, it is this script at the version the
# dispatcher had, which installs it on both (on the box, only where its folder
# has been pruned) and restarts both, the box's moving current back, with --now,
# since a worker that fails its checks may not answer its held door. That run
# is given --reexec, so this tree's scripts, the release's now, are kept rather
# than brought back to that version's, which may know no --auto, and
# --no-fleet-check, since what failed is not the repositories. Then it tells an
# alert naming <reason> and how the rollback went, remembered against this
# version so later ticks do not try it again, and ends the run with 1.
auto_rollback() {
  local reason=$1 restarted=${2:-} code=0 subject outcome
  local back=(--reexec --no-fleet-check --now)
  if ! is_semver "$previous"; then
    subject="agent-service: the upgrade to $version failed, with no version to roll back to"
    outcome="No package was installed before, so there is nothing to roll back to: run bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $version from a terminal and read its output."
  elif [ -z "$restarted" ]; then
    if put_back; then
      subject="agent-service: the upgrade to $version failed and was rolled back to $previous"
      outcome="Rolled back before either service was restarted: both machines have $previous installed again and still run it. Later --auto runs do not try $version again; upgrade to it by hand with bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $version, or wait for a later release."
    else
      subject="agent-service: the upgrade to $version failed, and so did the rollback to $previous"
      outcome="Neither service was restarted, so both still run $previous, but installing $previous again failed: a restart may start $version. Run bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $previous from a terminal and read its output."
    fi
    echo "$outcome" >&2
  else
    echo
    echo "== --auto: rolling both machines back to $previous"
    bash "$AGENT_SERVICE_DIR/agent-service.sh" upgrade "${back[@]}" "$previous" || code=$?
    if [ "$code" -eq 0 ]; then
      subject="agent-service: the upgrade to $version failed and was rolled back to $previous"
      outcome="Rolled back: both machines run $previous again and share the secret. Later --auto runs do not try $version again; upgrade to it by hand with bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $version, or wait for a later release."
    else
      subject="agent-service: the upgrade to $version failed, and so did the rollback to $previous"
      outcome="The rollback to $previous failed too (it ended with $code): the two machines may run different versions. Run bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $previous from a terminal and read its output; where $previous is from before the box's folder per version (#901), that is upgrade --sync-box $previous."
    fi
    echo "$outcome" >&2
  fi
  notify alert failed "$version" "$subject" "--auto's upgrade from ${previous:-nothing} to $version failed: $reason
$outcome" || true
  exit 1
}
# stopped <reason> [<restarted>]: where a step fails once a package is
# installed, the run ends with 1; with --auto, by its rollback.
stopped() {
  if [ -n "$auto" ]; then auto_rollback "$@"; fi
  exit 1
}

if [ -n "$current" ]; then
  echo "The dispatcher has $version, the latest release, installed already: checking that both machines run it, restarting neither."
else
  echo "Moving both machines to $version, from $url"
fi

echo
echo "== Staging: no service is touched"
# The cleanup is set before either folder is made, so a run stopped between the
# two leaves neither behind; it removes only what was made.
stage='' private='' master=''
cleanup() {
  if [ -n "$master" ]; then ssh "${ssh_opts[@]}" -O exit "$box" >/dev/null 2>&1 || true; fi
  rm -rf "$stage" "$private"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
stage=$(mktemp -d "$STAGE_DIR/agent-workflows-upgrade.XXXXXX")
# This run's private directory (mode 700), in /tmp: never beside the conf, since
# /boot is FAT and can hold neither a socket nor a key with a private mode, and
# never under TMPDIR, whose length may overflow a socket's path (#693). It holds
# the shared connection's socket and the key's copy.
private=$(mktemp -d /tmp/agent-upgrade.XXXXXX)
# The release's deploy scripts, before anything else is done with this run's.
bundle="agent-service-$version.tgz"
# True where the upgrade-box.sh at $1 moves the box by the folder per version
# (#901): it names current, the line upgrade-box.sh keeps for this.
knows_folder_per_version() { grep -qF 'CURRENT=$PREFIX/current' "$1"; }
if [ -n "$reexec" ]; then
  echo "--reexec: these are the scripts this upgrade updated, so they are not updated again."
else
  updated=0
  update_deploy_tree "$stage" "https://github.com/$source/releases/download/v$version/$bundle" "$bundle" || updated=$?
  case "$updated" in
    0)
      # A release from before the box's folder per version (#901), most often
      # the way back: its upgrade-box.sh installs in the prefix itself and
      # restarts a unit it expects to start from there, while a box moved to
      # this layout starts the worker through current, which it never moves.
      # Its restart would start the version current names and wait for the
      # other. Its install-box.sh puts the unit back as that release had it,
      # so the box's restart is its whole install (--sync-box). Read here,
      # while these scripts still run: the release's own know nothing of it.
      # --auto is never here for one (it moves only to the latest release).
      box_script="$stage/bundle/deploy/box/upgrade-box.sh"
      if [ -z "$sync_box" ] && [ -z "$auto" ] && [ -z "$current" ] && [ -f "$box_script" ] && ! knows_folder_per_version "$box_script"; then
        echo "v$version's box scripts are from before the box's folder per version (#901): their restart would leave the worker on what current names, so the box's whole install restarts it instead (--sync-box), putting its unit back as v$version had it."
        sync_box=1
      fi
      # exec runs no EXIT trap, and the new run stages again.
      cleanup
      trap - EXIT
      # The version this run resolved, never latest again: a release published
      # since would be installed with the scripts of the one before it.
      again=(--reexec)
      if [ -n "$current" ]; then again+=(--current); fi
      if [ -n "$now" ]; then again+=(--now); fi
      if [ -n "$sync_box" ]; then again+=(--sync-box); fi
      if [ -n "$no_fleet_check" ]; then again+=(--no-fleet-check); fi
      if [ -n "$auto" ]; then again+=(--auto); fi
      again+=("$version")
      echo "Starting again on the updated scripts: agent-service.sh upgrade ${again[*]}"
      exec bash "$AGENT_SERVICE_DIR/agent-service.sh" upgrade "${again[@]}"
      ;;
    1) ;;
    *)
      if [ -n "$auto" ]; then
        notify alert refused "bundle-$version" "agent-service: --auto stopped, changing nothing" "Could not bring this host's deploy scripts to $version's from $bundle: run bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $version from a terminal to read why." || true
      fi
      echo "Stopping: no package was installed and no service was touched on either machine." >&2
      exit 2
      ;;
  esac
fi
# OpenSSH refuses a key whose file mode is open to others, which a key on /boot
# may be: each ssh of this run uses a copy with mode 600 instead.
if [ -n "$BOX_SSH_KEY" ]; then
  cp "$BOX_SSH_KEY" "$private/key"
  chmod 600 "$private/key"
  ssh_opts+=(-i "$private/key")
fi
ssh_opts+=(-o "ControlPath=$private/%C")
# The command is run by the box's shell, so its home's ~ is left to it.
on_box() { ssh "${ssh_opts[@]}" "$box" "$1"; }
# Runs sudo on the box with the password read once below on its stdin. With no
# terminal to read it from, sudo is given none: a sudo that wants one fails.
# What sudo runs has its stdin closed, so nothing it runs reads what follows
# the password (#693).
no_terminal=
on_box_sudo() {
  local status=0 remote="sudo -S -p '' bash -c 'exec \"\$@\" </dev/null' _ $1"
  if [ -n "${sudo_password+set}" ]; then
    { printf '%s\n' "$sudo_password" || true; } | ssh "${ssh_opts[@]}" "$box" "$remote" || status=$?
  else
    ssh "${ssh_opts[@]}" "$box" "$remote" </dev/null || status=$?
  fi
  if [ "$status" -ne 0 ] && [ -n "$no_terminal" ]; then
    echo "There was no terminal to read the box's sudo password from, so sudo on the box was given none: run upgrade.sh from a terminal." >&2
  fi
  return "$status"
}
# https only (lib.sh's download): the .sha256 comes over the same kind of
# connection. Where both machines may run the version already, nothing is
# installed, so there is no tarball to fetch.
to_copy=()
if [ -z "$current" ]; then
  if ! download "$stage/$tarball" "$url" || ! download "$stage/$tarball.sha256" "$url.sha256"; then
    refuse "Could not download $url and its .sha256: is v$version released, with its tarball attached?"
  fi
  if ! digest_matches "$stage" "$tarball"; then
    refuse "The downloaded $tarball does not match its .sha256."
  fi
  echo "Downloaded $tarball; it matches its .sha256."
  to_copy+=("$stage/$tarball" "$stage/$tarball.sha256")
fi
to_copy+=("$box_dir/upgrade-box.sh" "$box_dir/check-box.sh")
# The run index (#604), where it is in box/: copied for a person to
# run on the box, and not required, so an upgrade from before it still runs.
if [ -f "$box_dir/runs.sh" ]; then to_copy+=("$box_dir/runs.sh"); fi
# The box's install script, where it is in box/, with the helper it installs:
# copied for --sync-box, which runs it on a box without the helper and so
# installs the helper. A box with the helper is copied nothing, so its
# ~/install-box.sh is not refreshed: a release's per-box step is --sync-box,
# never a sudo bash ~/install-box.sh. Not required either, so an older set of
# scripts on Unraid still upgrades.
if [ -f "$box_dir/install-box.sh" ]; then
  to_copy+=("$box_dir/install-box.sh")
  if [ -f "$box_dir/agent-box-ctl" ]; then to_copy+=("$box_dir/agent-box-ctl"); fi
fi
if [ -f "$conf" ]; then to_copy+=("$conf"); fi
copied=$(for file in "${to_copy[@]}"; do basename "$file"; done | paste -sd ' ')
# The one connection every later ssh and scp shares. Where it cannot be set up,
# each goes on with a connection of its own, as before, asking again. The
# keepalive notices a connection that has dropped, rather than waiting on it.
master=1
if ! ssh "${ssh_opts[@]}" -o ServerAliveInterval=15 -M -N -f "$box"; then
  echo "Could not open one shared connection to $box, so each step connects on its own and ssh may ask again at each." >&2
fi
# The box's control helper: where sudo -n may run it, the box needs no copy
# and no password, and downloads the release itself.
box_ctl=
if on_box "sudo -n -l $BOX_CTL" >/dev/null 2>&1; then
  box_ctl=1
  echo "$box may run agent-box-ctl with no password: the box downloads and checks v$version itself, so nothing is copied to it and no password is asked for."
elif [ -n "$auto" ]; then
  refuse "$box cannot run $BOX_CTL with no password, and --auto asks for none: run bash $AGENT_SERVICE_DIR/agent-service.sh upgrade --sync-box $version once, from a terminal, to install it."
else
  if [ -n "$sync_box" ]; then
    echo "$box cannot run $BOX_CTL with no password (a box from before it): asking for its sudo password instead. This run's --sync-box installs it." >&2
  else
    echo "$box cannot run $BOX_CTL with no password (a box from before it): asking for its sudo password instead. Run agent-service.sh upgrade --sync-box once to install it." >&2
  fi
  if ! scp "${ssh_opts[@]}" "${to_copy[@]}" "$box:"; then
    # scp copies one file at a time, so a failure can come after some of them.
    echo "Could not copy all of $copied to $box's home: read scp's output above." >&2
    echo "Some may already be there, replacing the copies the box had. Nothing was installed and no service was touched on either machine." >&2
    exit 2
  fi
  echo "Copied $copied to $box's home."
  # Read once, with no echo, and kept in this shell only.
  if { exec 3<"$PROMPT_TTY"; } 2>/dev/null; then
    printf "%s's sudo password: " "$box" >&2
    IFS= read -rs sudo_password <&3 || true
    exec 3<&-
    echo >&2
  else
    no_terminal=1
  fi
fi
# box_do <step> [<version>]: one of the box's steps, install, restart,
# sync-box or check: agent-box-ctl's subcommand of that name where the box has
# it, or else the copied script under sudo -S. box_pasted <step> <version> is
# the same step spelt out for an operator to paste on Unraid.
box_do() {
  if [ -n "$box_ctl" ]; then
    on_box "sudo -n $BOX_CTL $1${2:+ $2}"
    return
  fi
  case "$1" in
    install) on_box_sudo "bash ~/upgrade-box.sh --install $2 ~/$tarball" ;;
    restart) on_box_sudo "bash ~/upgrade-box.sh --restart $2" ;;
    sync-box) on_box_sudo "bash ~/install-box.sh $2" ;;
    check) on_box_sudo "bash ~/check-box.sh" ;;
  esac
}
box_pasted() {
  if [ -n "$box_ctl" ]; then
    echo "${box_ssh}'sudo $BOX_CTL $1${2:+ $2}'"
    return
  fi
  case "$1" in
    restart) echo "${box_ssh}'sudo bash ~/upgrade-box.sh --restart $2'" ;;
    sync-box) echo "${box_ssh}'sudo bash ~/install-box.sh $2'" ;;
    check) echo "${box_ssh}'sudo bash ~/check-box.sh'" ;;
  esac
}
# The worker's restart: with --sync-box, the box's whole install, which
# restarts it too.
restart_step=restart
if [ -n "$sync_box" ]; then restart_step=sync-box; fi

# Runs both check scripts, compares their versions and fingerprints, then runs
# the fleet check where they match, and ends the run with its exit code.
check_both() {
  echo
  echo "== Checking both"
  # Each check's output is shown as it runs and kept to be compared.
  unraid_out="$stage/check-unraid.out"
  box_out="$stage/check-box.out"
  bash "$here/check-unraid.sh" | tee "$unraid_out" || status=1
  box_do check | tee "$box_out" || status=1
  info() { sed -n "s/.*INFO  $2: \([^ ]*\).*/\1/p" "$1" | tail -n1; }
  dispatcher_version=$(info "$unraid_out" "dispatcher version")
  worker_version=$(info "$box_out" "worker version")
  unraid_fingerprint=$(info "$unraid_out" "shared secret fingerprint")
  box_fingerprint=$(info "$box_out" "shared secret fingerprint")

  echo
  echo "dispatcher version:        ${dispatcher_version:-unknown}"
  echo "worker version:            ${worker_version:-unknown}"
  echo "Unraid secret fingerprint: ${unraid_fingerprint:-unknown}"
  echo "box secret fingerprint:    ${box_fingerprint:-unknown}"
  problems=()
  if [ "$dispatcher_version" != "$version" ] || [ "$worker_version" != "$version" ]; then
    problems+=("the dispatcher runs ${dispatcher_version:-unknown} and the worker ${worker_version:-unknown}, not both $version")
  fi
  if [ -z "$unraid_fingerprint" ] || [ "$unraid_fingerprint" != "$box_fingerprint" ]; then
    problems+=("the shared secret's fingerprints differ (${unraid_fingerprint:-unknown} on Unraid, ${box_fingerprint:-unknown} on the box)")
  fi
  if [ "$status" -ne 0 ]; then problems+=("a restart or a check failed: read its output above"); fi
  if [ ${#problems[@]} -gt 0 ]; then
    for problem in "${problems[@]}"; do echo "FAILED: $problem." >&2; done
    if [ -n "$current" ]; then echo "To install $version on both and restart them: bash $AGENT_SERVICE_DIR/agent-service.sh upgrade $version" >&2; fi
    stopped "$(printf '%s. ' "${problems[@]}" | sed 's/ $//')" restarted
  fi
  if [ -n "$current" ]; then
    echo "Both machines already run $version and share the secret: nothing to upgrade, and neither service was restarted."
  else
    echo "Both machines run $version and share the secret."
  fi
  local upgraded="Both machines run $version, upgraded from ${previous:-nothing}, and share the secret."
  if [ -n "$no_fleet_check" ]; then
    echo "--no-fleet-check: not running the fleet check. bash $AGENT_SERVICE_DIR/agent-service.sh fleet-check runs it."
    if [ -n "$auto" ]; then notify normal upgraded "$version" "agent-service: upgraded to $version" "$upgraded The fleet check was not run (--no-fleet-check)." || true; fi
    exit 0
  fi
  echo
  echo "== The fleet check: every repository the service serves, read-only"
  local code=0 fleet_out="$stage/fleet-check.out"
  bash "$here/fleet-check.sh" 2>&1 | tee "$fleet_out" || code=$?
  if [ "$code" -ne 0 ]; then
    echo "Both machines run $version, but the fleet check did not pass (it ended with $code): read its output above. The upgrade is kept." >&2
  fi
  if [ -n "$auto" ]; then
    if [ "$code" -eq 0 ]; then
      notify normal upgraded "$version" "agent-service: upgraded to $version" "$upgraded The fleet check passed." || true
    else
      # What it found: each repository's line but the ones that are ok.
      notify warning fleet "$version" "agent-service: upgraded to $version, but the fleet check found problems" "$upgraded The upgrade is kept, but the fleet check ended with $code; run bash $AGENT_SERVICE_DIR/agent-service.sh fleet-check to read it whole:
$(grep -v ' ok$' "$fleet_out" | head -n 40 || true)" || true
    fi
  fi
  exit "$code"
}
status=0
if [ -n "$current" ]; then
  if [ -n "$sync_box" ]; then
    echo "--sync-box: nothing is installed or restarted, so the box's install is not run either. To run it alone: $(box_pasted sync-box "$version")"
  fi
  check_both
fi

echo
echo "== Installing: both machines keep running what they started with"
if ! box_do install "$version"; then
  echo "The install on the box stopped: read its output above (a mistyped sudo password is enough). Unraid was not changed, and neither service was restarted." >&2
  echo "The box's install may have stopped partway. Fix the cause and run upgrade.sh $version again." >&2
  way_back
  stopped "the install on the box stopped, before either service was restarted."
fi
if ! bash "$here/upgrade-unraid.sh" --install "$version" "$stage/$tarball"; then
  echo "The install on Unraid stopped: read its output above. Neither service was restarted, so both still run what they ran." >&2
  echo "The box has $version installed in a folder of its own; its worker still starts what current names, which only the box's restart step moves. Fix the cause and run upgrade.sh $version again." >&2
  way_back
  stopped "the install on Unraid stopped, before either service was restarted."
fi
if [ -z "$box_ctl" ]; then on_box "rm -f ~/$tarball ~/$tarball.sha256" || true; fi

echo
echo "== Waiting for the worker to hold no job"
asked=
if [ -n "$now" ]; then
  echo "--now: not asking the worker, so whatever it holds is dropped by its restart."
else
  ask_worker
  # --auto waits for nothing: a job the worker took since it was asked first
  # puts the version before back, and the next tick tries again.
  if [ -n "$auto" ] && { [ "$asked" = failed ] || [ -n "$held" ]; }; then auto_held; fi
  if [ "$asked" = no-door ]; then
    echo "The worker has no held door (its release is older than the door), so whether it holds a job cannot be told. Going on without waiting."
  elif [ "$asked" = failed ]; then
    echo "Could not tell which jobs the worker holds: $held." >&2
    echo "Both machines have $version installed, and neither service was restarted." >&2
    echo "Fix the cause and run upgrade.sh $version again, or run upgrade.sh --now $version to restart without asking, dropping any job the worker holds." >&2
    stopped "could not tell which jobs the worker holds, before either service was restarted: $held."
  elif [ -n "$held" ]; then
    limit=$((IDLE_WAIT_MINUTES * 60)) waited=0
    echo "The worker holds $(count "$held") job(s); waiting up to $IDLE_WAIT_MINUTES minutes for it to hold none:"
    list "$held"
    while [ -n "$held" ]; do
      if [ "$waited" -ge "$limit" ]; then
        echo "The worker still holds $(count "$held") job(s) after $IDLE_WAIT_MINUTES minutes:" >&2
        list "$held" >&2
        echo "Both machines have $version installed, and neither service was restarted." >&2
        echo "Run upgrade.sh $version again later, or run upgrade.sh --now $version to restart now, dropping those jobs." >&2
        stopped "the worker still held $(count "$held") job(s) after $IDLE_WAIT_MINUTES minutes, before either service was restarted."
      fi
      sleep "$POLL_SECONDS"
      waited=$((waited + POLL_SECONDS))
      before=$held
      ask_worker
      if [ "$asked" != jobs ]; then
        echo "Could not tell which jobs the worker holds, after waiting $((waited / 60)) minutes: $held." >&2
        echo "Both machines have $version installed, and neither service was restarted." >&2
        echo "Fix the cause and run upgrade.sh $version again, or run upgrade.sh --now $version to restart without asking, dropping any job the worker holds." >&2
        stopped "could not tell which jobs the worker holds, after waiting $((waited / 60)) minutes, before either service was restarted."
      fi
      if [ -z "$held" ]; then
        echo "The worker holds no job now, after about $((waited / 60)) minutes."
      elif [ "$held" != "$before" ]; then
        echo "The worker now holds $(count "$held") job(s):"
        list "$held"
      elif [ $((waited % HEARTBEAT_SECONDS)) -eq 0 ]; then
        echo "Still waiting, $((waited / 60)) of $IDLE_WAIT_MINUTES minutes: the worker holds the same $(count "$held") job(s)."
      fi
    done
  else
    echo "The worker holds no job."
  fi
fi

echo
echo "== Restarting: the worker, then the dispatcher"
if [ -n "$now" ] || [ "$asked" = no-door ]; then
  echo "Restarting the worker drops any job queued in it: its queue is in memory."
else
  echo "A job queued on the worker since it held none is dropped by its restart; the dispatcher's scan dispatches it again."
fi
if [ -n "$sync_box" ]; then echo "--sync-box: the worker is restarted by the box's install, install-box.sh $version, which brings the box's base to the release first."; fi
if ! box_do "$restart_step" "$version"; then
  # Restarting the dispatcher now would leave the two on different versions
  # for as long as the worker is not fixed, with every job refused.
  echo "The worker's restart did not finish, so the dispatcher was not restarted: read its output above (a mistyped sudo password is enough)." >&2
  echo "Both machines have $version installed. The dispatcher still runs what it ran; the worker may run either, and if it runs $version it refuses the dispatcher's jobs with 409." >&2
  echo "Fix the cause, then finish on each side, in this order, both run on Unraid:" >&2
  echo "  $(box_pasted "$restart_step" "$version")" >&2
  echo "  bash $here/upgrade-unraid.sh --restart $version" >&2
  echo "Then check both: bash $here/check-unraid.sh, and $(box_pasted check). Or run upgrade.sh $version again, which does all of it." >&2
  stopped "the worker's restart did not finish, so the dispatcher was not restarted." restarted
fi
worker_up=$SECONDS
if bash "$here/upgrade-unraid.sh" --restart "$version"; then
  window=$((SECONDS - worker_up))
  echo "Between the two restarts the dispatcher got 409 from the worker, for about $window seconds: the two ran different versions."
else
  status=1
  echo "The dispatcher's restart did not finish: read its output above. The worker runs $version, so until the dispatcher does too it refuses the dispatcher's jobs with 409." >&2
  echo "Fix the cause, then finish on Unraid: bash $here/upgrade-unraid.sh --restart $version" >&2
fi

check_both
