#!/usr/bin/env bash
# upgrade.sh [--now] [--no-fleet-check] latest|<version>: a compatibility shim (ADR 0013). It forwards to
# `agent-service.sh upgrade`, which runs the Unraid adapter's upgrade
# (host/unraid.sh), so a command or User Script that names this path keeps
# working while the deployment moves to agent-service.sh. Its arguments, output
# and exit code are the target's. Retired once Unraid deployments are on
# agent-service.sh.
#
# It finds the deploy tree's top beside it (the shims copied up beside
# agent-service.sh) or above it (the tree as the release's bundle holds it).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
for top in "$here" "$here/.."; do
  if [ -f "$top/agent-service.sh" ]; then HOST_ADAPTER=unraid exec bash "$top/agent-service.sh" upgrade "$@"; fi
done
echo "upgrade.sh is a shim for agent-service.sh, which is neither beside it nor above it ($here): copy the release's deploy tree there first. Nothing was changed." >&2
exit 2
