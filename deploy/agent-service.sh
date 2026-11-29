#!/usr/bin/env bash
# agent-service.sh <subcommand> [<argument>...]: the service host's one front
# door (ADR 0011, ADR 0013). It reads agent-service.conf beside it, picks the
# host adapter (host/<HOST_ADAPTER>.sh) and hands the subcommand and its
# arguments to it:
#
#   check-update [--json]   the installed version against the latest release,
#                           with every Adopter-Action since; read-only
#   upgrade [--now] [--sync-box] [--no-fleet-check] latest|<version>
#                           both machines to <version>, or the latest release,
#                           in lockstep, on the release's own deploy scripts,
#                           then the fleet check
#   upgrade --auto [--no-fleet-check]
#                           the same to the latest release, for a schedule:
#                           asks for nothing, holds on any Adopter-Action,
#                           skips while the worker holds a job, rolls both
#                           back where a check fails, and tells NOTIFY_CMD
#   check                   the host's read-only checks
#   status [<count>]        what the loop is running now; read-only
#   fleet-check             doctor for every repository the service serves
#   install <version>       set up the host's half of the service
#
# HOST_ADAPTER, in agent-service.conf, names the adapter. Unset, it is unraid
# on an Unraid server (one with /etc/unraid-version), and refused elsewhere,
# since what the scripts guarantee is a property of the host they know.
#
# Run as root on Unraid:  bash /boot/config/agent-service/agent-service.sh check-update
# An unknown subcommand, or none, prints this and exits 2.
set -euo pipefail

# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
load_conf

usage() {
  sed -n '2,/^set /{/^set /d;s/^# \{0,1\}//;p}' "$0"
}

subcommand=${1:-}
case "$subcommand" in
  check-update | upgrade | check | status | fleet-check | install) shift ;;
  -h | --help | help)
    usage
    exit 0
    ;;
  *)
    if [ -z "$subcommand" ]; then
      echo "agent-service.sh needs a subcommand." >&2
    else
      echo "agent-service.sh has no subcommand '$subcommand'." >&2
    fi
    usage >&2
    exit 2
    ;;
esac

HOST_ADAPTER=${HOST_ADAPTER:-}
if [ -z "$HOST_ADAPTER" ] && [ -f /etc/unraid-version ]; then HOST_ADAPTER=unraid; fi
if [ -z "$HOST_ADAPTER" ]; then
  echo "This is not an Unraid server, the one host these scripts have an adapter for: set HOST_ADAPTER in $AGENT_SERVICE_CONF where it is one anyway. Nothing was changed." >&2
  exit 2
fi
adapter="$AGENT_SERVICE_DIR/host/$HOST_ADAPTER.sh"
if ! [[ $HOST_ADAPTER =~ ^[a-z0-9][a-z0-9-]*$ ]] || [ ! -f "$adapter" ]; then
  echo "HOST_ADAPTER is '$HOST_ADAPTER', but there is no host/$HOST_ADAPTER.sh in $AGENT_SERVICE_DIR: name one of $(cd "$AGENT_SERVICE_DIR/host" && ls -- *.sh 2>/dev/null | sed 's/\.sh$//' | paste -sd ' ' -). Nothing was changed." >&2
  exit 2
fi
# shellcheck source=host/unraid.sh
. "$adapter"
handler="host_${subcommand//-/_}"
if ! declare -F "$handler" >/dev/null; then
  echo "The $HOST_ADAPTER adapter has no $subcommand. Nothing was changed." >&2
  exit 2
fi
"$handler" "$@"
