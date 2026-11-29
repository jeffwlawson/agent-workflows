#!/usr/bin/env bash
# upgrade-unraid.sh [--install | --restart] <version> [<tarball>]: a
# compatibility shim (ADR 0013). It forwards to `host/unraid/upgrade-unraid.sh`,
# the Unraid adapter's dispatcher half of an upgrade, which no front-door
# subcommand runs alone, so a command or User Script that names this path keeps
# working while the deployment moves to agent-service.sh. Its arguments, output
# and exit code are the target's. Retired once Unraid deployments are on
# agent-service.sh.
#
# It finds the deploy tree's top beside it (the shims copied up beside
# agent-service.sh) or above it (the tree as the release's bundle holds it).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
for top in "$here" "$here/.."; do
  if [ -f "$top/host/unraid/upgrade-unraid.sh" ]; then exec bash "$top/host/unraid/upgrade-unraid.sh" "$@"; fi
done
echo "upgrade-unraid.sh is a shim for host/unraid/upgrade-unraid.sh, which is neither beside it nor above it ($here): copy the release's deploy tree there first. Nothing was changed." >&2
exit 2
