# shellcheck shell=bash
# host/unraid.sh: the Unraid host adapter (ADR 0011, ADR 0013). Not run on its
# own: agent-service.sh reads it with `.`, after lib.sh and agent-service.conf,
# and calls the host_<subcommand> it names.
#
# What is Unraid's is here and in host/unraid/: the dispatcher in a Docker
# container (its drift check and recreation), agentnet and its firewall User
# Script, the VM, the Tailscale Funnel, and /boot, which is FAT, so the box's
# key is used from a mode 600 copy in memory and known_hosts is kept beside
# the conf. The box's scripts are the portable ones in box/.

unraid_dir="$AGENT_SERVICE_DIR/host/unraid"

host_upgrade() { exec bash "$unraid_dir/upgrade.sh" "$@"; }
host_check() { exec bash "$unraid_dir/check-unraid.sh" "$@"; }
host_status() { exec bash "$unraid_dir/status.sh" "$@"; }
host_fleet_check() { exec bash "$unraid_dir/fleet-check.sh" "$@"; }
host_install() { exec bash "$unraid_dir/install-unraid.sh" "$@"; }

# The package's check-update, run where the package is, since Unraid has no
# Node of its own: in the dispatcher's container while it runs, or else in a
# throwaway container of the dispatcher's image with the installed package
# mounted read-only and no settings at all, so no secret is in it to print.
# Its arguments (--json) go to the subcommand, which refuses any other, and its
# exit code is the subcommand's: 0 checked, 1 could not check, 2 refused.
host_check_update() {
  # shellcheck source=host/unraid/dispatcher-container.sh
  . "$unraid_dir/dispatcher-container.sh"
  # The CLI the container runs, as dispatcher-container.sh starts it.
  # shellcheck disable=SC2154 # set by dispatcher-container.sh
  local cli=${dispatcher_cmd#node }
  cli=${cli% dispatcher}
  # A fork names its repository in the conf; the container's settings do not.
  local source=()
  if [ -n "${PACKAGE_SOURCE:-}" ]; then source=(-e "PACKAGE_SOURCE=$PACKAGE_SOURCE"); fi
  if [ "$(id -u)" -ne 0 ]; then
    echo "Run this as root on Unraid: it asks docker to run the check. Nothing was changed." >&2
    exit 2
  fi
  local state
  state=$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)
  if [ "$state" = running ]; then
    exec docker exec "${source[@]}" "$CONTAINER" node "$cli" check-update "$@"
  fi
  # The container mounts APPDATA at /app, so the package is at the same path in both.
  local installed="$APPDATA/pkg/${cli#/app/pkg/}"
  if [ ! -f "$installed" ]; then
    echo "Cannot check: $CONTAINER is ${state:-not there}, and no package is installed at $installed to run the check from." >&2
    exit 1
  fi
  # On stderr, so --json's stdout is the answer alone.
  echo "$CONTAINER is ${state:-not there}: checking in a throwaway $IMAGE container instead." >&2
  exec docker run --rm --user "$CONTAINER_USER" -w /tmp -e HOME=/tmp "${source[@]}" \
    -v "$APPDATA/pkg:/app/pkg:ro" "$IMAGE" node "$cli" check-update "$@"
}
