# shellcheck shell=bash
# dispatcher-container.sh: the dispatcher's container as install-unraid.sh and
# upgrade-unraid.sh both build it (#691). Not run on its own: each of them reads
# it with `.`, after agent-service.conf, so one drift check and one create step
# serve both, and an upgrade recreates a container that has drifted from what
# an install would make rather than restarting it as it is. The adapter
# (host/unraid.sh) reads it too, for the container check-update runs in.
#
# It stays beside them, in host/unraid/ of the deploy tree.

APPDATA=${APPDATA:-/mnt/user/appdata/agent-dispatcher}
ENV_FILE=${ENV_FILE:-$APPDATA/service.env}
CONTAINER=${CONTAINER:-agent-dispatcher}
IMAGE=${IMAGE:-node:24-alpine}
# Unraid's container conventions: nobody:users (99:100), and the server's time zone. The
# dispatcher is the piece the internet reaches, through the Funnel, and it holds
# the App's key: not root. The key is given to this user, readable by it alone.
# uid 99 has no home in the image, and /app is read-only, so it starts in /tmp
# with HOME there: anything written relative to either lands somewhere writable.
CONTAINER_USER=${CONTAINER_USER:-99:100}
# The one place the dispatcher writes to (#618): its state file, which keeps its
# dispatched jobs and the scan's counts across a restart. Owned by
# CONTAINER_USER, and mounted read-write at /state.
STATE_DIR=${STATE_DIR:-$APPDATA/state}
TZ_NAME=${TZ_NAME:-UTC}
# The webhook door's port, which the container's health check asks (#886), so
# Unraid's Docker tab shows whether the dispatcher answers, not only that it runs.
WEBHOOK_PORT=${WEBHOOK_PORT:-8790}
# The status door (#886, ADR 0014): on by default on Unraid, on loopback at
# STATUS_PORT, and published to the tailnet alone by Tailscale Serve on
# SERVE_PORT, never on the Funnel. STATUS_PORT="" in agent-service.conf turns it
# off, so its default is taken only where it is unset, not where it is empty.
STATUS_PORT=${STATUS_PORT-8792}
SERVE_PORT=${SERVE_PORT:-8792}

# The line of service.env that turns the state file on, at the mount's path.
# shellcheck disable=SC2034 # read by install-unraid.sh and upgrade-unraid.sh
DISPATCHER_STATE_LINE=STATE_FILE=/state/dispatcher.json
# The line of service.env that opens the status door, or none where it is off.
# shellcheck disable=SC2034 # read by install-unraid.sh and upgrade-unraid.sh
DISPATCHER_STATUS_LINE=${STATUS_PORT:+STATUS_PORT=$STATUS_PORT}
# The container's health check: busybox's wget, which the alpine image has,
# asking the webhook door's /health. Exit 1 is unhealthy; Docker reserves 2.
dispatcher_health_cmd="wget -q -T 5 -O /dev/null http://127.0.0.1:$WEBHOOK_PORT/health || exit 1"
dispatcher_health_interval=30s
dispatcher_health_timeout=10s
dispatcher_health_retries=3
dispatcher_cmd="node /app/pkg/node_modules/@jeffwlawson/agent-workflows/dist/cli.js dispatcher"

# Make the state folder, owned by the container's user and private to it.
dispatcher_state_dir() {
  if [ ! -d "$STATE_DIR" ]; then
    mkdir -p "$STATE_DIR"
    echo "  made       $STATE_DIR, for the dispatcher's state file"
  fi
  chown "$CONTAINER_USER" "$STATE_DIR"
  chmod 700 "$STATE_DIR"
}

# What is wrong with the existing container, one thing a line, if anything.
# Docker reads --env-file when it creates a container, not when it restarts one,
# so any of these means a new container.
dispatcher_drift() {
  local mounts env
  docker inspect "$CONTAINER" >/dev/null 2>&1 || { echo "missing"; return; }
  [ "$(docker inspect -f '{{.Config.Image}}' "$CONTAINER")" = "$IMAGE" ] || echo "image"
  [ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$CONTAINER")" = "host" ] || echo "network"
  [ "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$CONTAINER")" = "unless-stopped" ] || echo "restart policy"
  [ "$(docker inspect -f '{{join .Config.Cmd " "}}' "$CONTAINER")" = "$dispatcher_cmd" ] || echo "command"
  [ "$(docker inspect -f '{{.Config.User}}' "$CONTAINER")" = "$CONTAINER_USER" ] || echo "user"
  [ "$(docker inspect -f '{{.Config.WorkingDir}}' "$CONTAINER")" = "/tmp" ] || echo "working directory"
  mounts=$(docker inspect -f '{{range .Mounts}}{{println .Source .Destination .RW}}{{end}}' "$CONTAINER")
  grep -qx "$APPDATA /app false" <<<"$mounts" || echo "mount"
  grep -qx "$STATE_DIR /state true" <<<"$mounts" || echo "state mount"
  env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER")
  [ "$(docker inspect -f '{{with .Config.Healthcheck}}{{join .Test " "}}|{{.Interval}}|{{.Timeout}}|{{.Retries}}{{end}}' "$CONTAINER")" = \
    "CMD-SHELL $dispatcher_health_cmd|$dispatcher_health_interval|$dispatcher_health_timeout|$dispatcher_health_retries" ] || echo "health check"
  grep -qx "TZ=$TZ_NAME" <<<"$env" || echo "time zone"
  grep -qx "HOME=/tmp" <<<"$env" || echo "home"
  [ -z "$(grep -Ev '^[[:space:]]*(#|$)' "$ENV_FILE" | grep -Fxv -f <(printf '%s\n' "$env"))" ] || echo "settings"
}

# Remove the container, unless $1 (dispatcher_drift's list, comma-separated) says
# it is missing, and create it as an install does. The image is checked, or
# pulled, first (#738): where it can be neither, the old container is left
# running and the script stops, rather than leaving no dispatcher at all.
dispatcher_create() {
  local wrong=$1
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1 && ! docker pull "$IMAGE" >/dev/null; then
    echo "$IMAGE is not on this server and could not be pulled: $CONTAINER was left as it is. Stopping before the container is recreated." >&2
    exit 1
  fi
  if [ "$wrong" != "missing" ]; then
    docker rm -f "$CONTAINER" >/dev/null
    echo "  removed    $CONTAINER, whose $wrong differed"
  fi
  # shellcheck disable=SC2086 # the command is words, as Docker takes them
  docker run -d --name "$CONTAINER" --restart unless-stopped --network host \
    --user "$CONTAINER_USER" -w /tmp -e HOME=/tmp -e "TZ=$TZ_NAME" \
    --health-cmd "$dispatcher_health_cmd" --health-interval "$dispatcher_health_interval" \
    --health-timeout "$dispatcher_health_timeout" --health-retries "$dispatcher_health_retries" \
    --env-file "$ENV_FILE" -v "$APPDATA:/app:ro" -v "$STATE_DIR:/state" "$IMAGE" $dispatcher_cmd >/dev/null
  echo "  created    $CONTAINER"
}

# The block of `tailscale serve status` ($1) for https port $2: its header line,
# naming the port and whether the Funnel is on, and the proxy lines under it.
serve_block() {
  awk -v port=":$2 " 'index($0, port) && /^https?:\/\// { on = 1; print; next } /^https?:\/\// { on = 0 } on' <<<"$1"
}

# Publish the status door to the tailnet with Tailscale Serve (#886), where
# STATUS_PORT is set: https on SERVE_PORT, proxied to 127.0.0.1:STATUS_PORT.
# Left alone where it already is so; never the Funnel's port, which stays the
# webhook door's. Returns 1, having said why, where it could not.
dispatcher_serve() {
  local block
  if [ -z "$STATUS_PORT" ]; then
    echo "  off        the status door: STATUS_PORT is empty in agent-service.conf"
    return 0
  fi
  if [ "$SERVE_PORT" = "${FUNNEL_PORT:-10000}" ]; then
    echo "SERVE_PORT is $SERVE_PORT, the Funnel's port, which is public and the webhook door's: set another in agent-service.conf. The status door was not published." >&2
    return 1
  fi
  block=$(serve_block "$(tailscale serve status 2>/dev/null || true)" "$SERVE_PORT")
  if grep -q "proxy http://127.0.0.1:$STATUS_PORT$" <<<"$block" && ! grep -q "(Funnel on)" <<<"$block"; then
    echo "  unchanged  :$SERVE_PORT serves the status door to the tailnet"
    return 0
  fi
  if ! tailscale serve --bg --https="$SERVE_PORT" "http://127.0.0.1:$STATUS_PORT" >/dev/null; then
    echo "tailscale serve could not publish :$SERVE_PORT to the status door, 127.0.0.1:$STATUS_PORT: is Tailscale up? Run it by hand: tailscale serve --bg --https=$SERVE_PORT http://127.0.0.1:$STATUS_PORT" >&2
    return 1
  fi
  echo "  published  https://<this server's Tailscale name>:$SERVE_PORT → the status door, on the tailnet alone"
}
