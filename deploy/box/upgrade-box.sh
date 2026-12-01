#!/usr/bin/env bash
# upgrade-box.sh [--install | --restart] <version> [<tarball>]: move the
# agent-workflows worker on the agent box to <version>, from a release's
# tarball. Installs the tarball into a folder of its own,
# /opt/agent-workflows/versions/<version>, then points
# /opt/agent-workflows/current at it and restarts the agent-worker service,
# whose unit starts the worker through current; its settings, tinyproxy and
# the egress rule are left as they are. Also moves it back: name the earlier
# version (and its tarball, where its folder has been pruned), and current is
# pointed back at its folder, which is installed only where it is missing.
#
# Each version has its own folder so that an install changes nothing the
# running worker uses (#901): the worker starts every step from the folder of
# the version it started as, so a job runs wholly on one version. After a
# restart the worker said it is listening from, every version folder but
# current's and the one current named before is removed.
#
# The half of upgrade.sh that runs on the box, which copies the tarball here
# and calls the two phases apart so both machines restart back to back. Run
# alone it does both, then runs check-box.sh:
#   (no flag)  <version> <tarball>  install, restart, check
#   --install  <version> <tarball>  install only, beside the others: current and
#                                   the running worker are not touched
#   --restart  <version>            point current at the installed <version>,
#                                   restart onto it, and wait for it
#
# <tarball> is the release's asset, with its <tarball>.sha256 beside it (see
# "Installing the package" in docs/deploying-the-service.md); the digest is
# checked before anything is installed. No registry and no token are used, and
# the worker itself never fetches the package. A version already in its folder
# is not installed again, so <tarball> is read only where it is missing.
#
# A box whose unit does not start the worker through current (still on the
# single-prefix layout, the package in /opt/agent-workflows itself, or moved
# back to a release from before this one, whose install-box.sh puts that unit
# back and leaves current behind) is moved to this one by install-box.sh, or
# agent-box-ctl sync-box: a restart there is refused, changing nothing, and
# an --install puts the version in its folder and touches nothing else.
#
# Run on the box:  sudo bash ~/upgrade-box.sh 0.8.6 ~/<tarball>
set -euo pipefail

# Settings that differ from the defaults below go in agent-service.conf, beside
# this script (agent-service.conf.example lists them). It is read as shell.
conf="$(dirname "$0")/agent-service.conf"
# shellcheck source=/dev/null
if [ -f "$conf" ]; then . "$conf"; fi

PREFIX=${PREFIX:-/opt/agent-workflows}
UNIT=${UNIT:-agent-worker}
# The layout install-box.sh makes (#901): each version an npm prefix of its
# own under versions/, and current a symlink naming the one the unit starts.
#   upgrade.sh reads the CURRENT line below, as written, to tell a release's
#   box scripts that know this layout from those before it: keep it.
VERSIONS=$PREFIX/versions
CURRENT=$PREFIX/current
PACKAGE_DIR=node_modules/@jeffwlawson/agent-workflows
# The worker installs the agent's CLI at each start, so give it a while.
WAIT_SECONDS=${WAIT_SECONDS:-180}

phase=all
case "${1:-}" in
  --install) phase=install; shift ;;
  --restart) phase=restart; shift ;;
esac
version=${1:-}
tarball=${2:-}
usage() {
  echo "Usage: sudo bash $0 [--install] <version> <tarball>, or sudo bash $0 --restart <version>" >&2
  echo "For example: sudo bash $0 0.8.6 ~/<tarball>" >&2
  exit 2
}
if ! [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then usage; fi
if [ "$phase" = restart ] && [ -n "$tarball" ]; then usage; fi
if [ "$phase" != restart ] && [ -z "$tarball" ]; then usage; fi
if [ "$(id -u)" -ne 0 ]; then
  echo "Run this as root: sudo bash $0 $*" >&2
  exit 2
fi
# Refuse before changing anything: the check script must be beside this one,
# and the tarball must match the digest beside it. It is checked again here
# because it travelled from Unraid to a root install.
check_script="$(dirname "$0")/check-box.sh"
if [ "$phase" = all ] && [ ! -f "$check_script" ]; then
  echo "check-box.sh is not beside this script ($check_script): copy it here first. Nothing was changed." >&2
  exit 2
fi
# The version the npm prefix $1 holds, or nothing.
version_in() { grep -m1 '"version"' "$1/$PACKAGE_DIR/package.json" 2>/dev/null | sed 's/.*"version": *"\([^"]*\)".*/\1/' || true; }
# The layout is the one the worker's unit starts, read from its ExecStart (the
# last one, as a drop-in overrides it), never from whether current exists: a
# box rolled back to a release from before the folder per version has its
# unit put back to start the prefix by that release's install-box.sh, which
# leaves current and versions/ as they were. Through current, or not at all.
cli=$CURRENT/$PACKAGE_DIR/dist/cli.js
exec_start=$(systemctl cat "$UNIT" 2>/dev/null | sed -n 's/^[[:space:]]*ExecStart=//p' | tail -n1 || true)
starts_current=
case " $exec_start " in *" $cli "*) starts_current=1 ;; esac
# Where <version> is installed, and what the unit starts now: the version
# current points at, or on the single-prefix layout the one in the prefix.
dest=$VERSIONS/$version
if [ -n "$starts_current" ]; then
  now=$(version_in "$CURRENT") now_from="what $CURRENT names"
else
  now=$(version_in "$PREFIX") now_from="the single-prefix install in $PREFIX"
fi
# A restart where the unit does not start through current would start what it
# does start, not <version>: install-box.sh moves the box to this layout, unit
# and all.
if [ "$phase" != install ] && [ -z "$starts_current" ]; then
  echo "The worker's unit, $UNIT, starts it with ExecStart=${exec_start:-(none)}, not through $CURRENT: the box has the single-prefix layout, or was moved back to a release from before the folder per version. A restart here would not start $version." >&2
  echo "Run sudo agent-box-ctl sync-box $version (or sudo bash install-box.sh $version) once: it moves the box to the per-version layout and restarts the worker. Nothing was changed." >&2
  exit 2
fi

if [ "$phase" != restart ] && [ "$(version_in "$dest")" = "$version" ]; then
  echo "Installed now: ${now:-none} ($now_from). Moving to $version."
  echo "$version is installed already, in $dest: nothing is installed over it."
elif [ "$phase" != restart ]; then
  tarball_dir=$(cd "$(dirname "$tarball")" && pwd)
  tarball_name=$(basename "$tarball")
  digest="$tarball_dir/$tarball_name.sha256"
  if [ ! -f "$tarball_dir/$tarball_name" ] || [ ! -f "$digest" ]; then
    echo "$tarball and its .sha256 must both be there. Nothing was changed." >&2
    exit 2
  fi
  # The digest must name this tarball: sha256sum -c checks whatever file it names.
  read -r _ named <"$digest" || true
  if [ "${named#\*}" != "$tarball_name" ] || ! (cd "$tarball_dir" && sha256sum -c --quiet "$tarball_name.sha256"); then
    echo "$tarball does not match its .sha256. Nothing was changed." >&2
    exit 1
  fi

  echo "Installed now: ${now:-none} ($now_from). Moving to $version."
  # Into a staging folder beside the others, renamed to the version's once
  # whole: nothing the running worker uses is written, and a failed install
  # leaves no half folder under the version's name. A folder there that does
  # not hold the version is no install anyone runs, since current is moved
  # only onto a whole one.
  if [ "$(readlink -f "$CURRENT" 2>/dev/null)" = "$(readlink -f "$dest" 2>/dev/null)" ] && [ -e "$dest" ]; then
    echo "$CURRENT names $dest, which does not hold $version: it is not installed over. Nothing was changed." >&2
    exit 1
  fi
  staging=$VERSIONS/.$version.new
  rm -rf "$staging"
  mkdir -p "$staging"
  echo "Installing $tarball_name into $dest ..."
  npm install --prefix "$staging" --no-fund --no-audit --no-update-notifier "$tarball_dir/$tarball_name"
  rm -rf "$dest"
  mv "$staging" "$dest"
fi

got=$(version_in "$dest")
if [ -z "$got" ]; then
  echo "Nothing is installed at $dest/$PACKAGE_DIR, where $version should be. Stopping before the restart." >&2
  exit 1
elif [ "$got" != "$version" ]; then
  echo "$dest/$PACKAGE_DIR/package.json says $got, not $version. Stopping before the restart." >&2
  exit 1
fi
if [ "$phase" = install ]; then
  if [ -n "$starts_current" ]; then
    echo "Installed $version in $dest; $CURRENT still names ${now:-nothing}, and the worker runs what it started with until it is restarted."
  else
    echo "Installed $version in $dest; the worker still runs the single-prefix install, and its restart onto $version needs sudo agent-box-ctl sync-box $version (or sudo bash install-box.sh $version), which moves the box to the per-version layout."
  fi
  exit 0
fi

# current, moved by a rename so it always names a whole folder, and only now,
# straight before the restart: a worker started before it keeps its own.
before=$(basename "$(readlink -f "$CURRENT")")
if [ "$before" != "$version" ]; then
  echo "Pointing $CURRENT at versions/$version (it named versions/$before) ..."
  ln -sfn "versions/$version" "$CURRENT.new"
  mv -Tf "$CURRENT.new" "$CURRENT"
fi
echo "Restarting $UNIT: any job queued in it is dropped, since its queue is in memory ..."
systemctl restart "$UNIT"
# Read whole, then searched: grep -q on a pipe can end it early, and under
# pipefail that reads as no match. -F: the version's dots are not wildcards.
# The invocation is read again each pass: a start that crashes and is
# restarted (Restart=always) logs under a new one.
ready=
for _ in $(seq 1 "$WAIT_SECONDS"); do
  invocation=$(systemctl show -p InvocationID --value "$UNIT")
  log=$(journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$invocation" 2>/dev/null || true)
  if grep -qF "worker $version listening" <<<"$log"; then
    ready=1
    echo "The worker $version is listening."
    break
  fi
  sleep 1
done
if [ -z "$ready" ]; then
  echo "The worker did not say it was listening at $version within $WAIT_SECONDS seconds. Its log: journalctl -u $UNIT -n 30" >&2
  echo "No version folder was removed." >&2
  status=1
elif [ "$before" != "$version" ]; then
  # The worker runs $version now, from its folder: every other folder but the
  # one current named before, the way back, is removed. Only after a restart
  # it said it is listening from, and never where current did not move.
  for folder in "$VERSIONS"/*/; do
    folder=${folder%/}
    name=$(basename "$folder")
    if [ "$name" = "$version" ] || [ "$name" = "$before" ] || [ ! -d "$folder" ]; then continue; fi
    rm -rf "$folder"
    echo "Removed $folder: neither current nor the version before it."
  done
fi
if [ "$phase" = restart ]; then exit "${status:-0}"; fi

echo
bash "$check_script" || status=${status:-$?}
echo
echo "Now make sure Unraid's dispatcher is on $version too (upgrade-unraid.sh $version <tarball>, or"
echo "upgrade.sh for both): until both match, the worker refuses the dispatcher's jobs."
exit "${status:-0}"
