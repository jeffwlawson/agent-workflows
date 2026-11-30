#!/usr/bin/env bash
# install-unraid.sh <version>: set up the Unraid half of the agent-workflows
# service orchestrator, then run check-unraid.sh. Safe to run again on a
# server already set up: what is already as it should be is left alone, a
# file that differs is backed up beside itself (<file>.bak.<time>) and
# replaced, and a secret already set is kept.
#
# What it sets up:
#   - agentnet, the private network the agent box lives on, with the box's
#     address reserved for its network card;
#   - the agentnet-firewall User Script, which keeps the box off the LAN;
#   - the dispatcher: its settings (making the shared secret), the package in
#     appdata, the writable state/ folder its STATE_FILE is in, its container;
#   - the Tailscale Funnel that publishes the dispatcher's webhook door;
#   - the status door (#886): STATUS_PORT in its settings, and Tailscale Serve
#     publishing it to the tailnet alone on SERVE_PORT, unless agent-service.conf
#     sets STATUS_PORT="".
#
# It does not create the VM: make it in the VM form (docs/deploying-the-service.md's
# worked example lists the settings), with its network card on agentnet. Run this before the VM
# exists to get the card address to give it; run it again after, and it
# reserves the address for whatever card the VM has.
#
# Needs, before it starts: the GitHub App's private key saved as app.pem in
# the dispatcher's appdata folder, and, where the package is not at <version>,
# PACKAGE_SOURCE in agent-service.conf: the package is installed from that
# repository's release tarball, downloaded over https and checked against its
# .sha256, with no token. Asks, at a prompt that does not show what is typed,
# for the App's webhook secret; the App ID is shown as typed.
#
# Run as root on Unraid:  bash /boot/config/agent-service/agent-service.sh install 0.8.5
set -euo pipefail

# Settings that differ from the defaults below go in agent-service.conf, at the
# top of the deploy tree (agent-service.conf.example lists them), read by
# lib.sh as shell.
# shellcheck source=../../lib.sh
. "$(dirname "$0")/../../lib.sh"
load_conf
conf=$AGENT_SERVICE_CONF

# The container's settings (APPDATA, ENV_FILE, CONTAINER, IMAGE, CONTAINER_USER,
# STATE_DIR, TZ_NAME, WEBHOOK_PORT, STATUS_PORT, SERVE_PORT), its drift check,
# its create step and the status door's Serve step, shared with upgrade-unraid.sh.
shared="$(dirname "$0")/dispatcher-container.sh"
if [ ! -f "$shared" ]; then
  echo "dispatcher-container.sh is not beside this script ($shared): copy it here first. Nothing was changed." >&2
  exit 2
fi
# shellcheck source=dispatcher-container.sh
. "$shared"
package=@jeffwlawson/agent-workflows
PKG_JSON=${PKG_JSON:-$APPDATA/pkg/node_modules/$package/package.json}
# The repository the release's tarball is downloaded from, as <owner>/<repo>,
# and where it is put meanwhile (/root is in memory on Unraid).
PACKAGE_SOURCE=${PACKAGE_SOURCE:-}
STAGE_DIR=${STAGE_DIR:-/root}
PROTOTYPE_CONTAINER=${PROTOTYPE_CONTAINER:-agent-dispatcher-prototype}
CHAIN=${CHAIN:-AGENT-EGRESS}
WAIT_SECONDS=${WAIT_SECONDS:-60}
NET=${NET:-agentnet}
BRIDGE=${BRIDGE:-virbr-agent}
VM=${VM:-agent-box}
HOST_IP=${HOST_IP:-192.168.250.1}
BOX_IP=${BOX_IP:-192.168.250.11}
# The card address reserved for the box when there is no VM yet to read one
# from: give the VM this MAC in the VM form. Set, it replaces any card agentnet
# already reserves BOX_IP for. Unset, that card is kept, or where there is none
# one is made up at random and printed; the REMEMBER line names the one reserved.
BOX_MAC=${BOX_MAC:-}
WEBHOOK_PORT=${WEBHOOK_PORT:-8790}
TOKEN_PORT=${TOKEN_PORT:-8791}
JOBS_PORT=${JOBS_PORT:-8787}
FUNNEL_PORT=${FUNNEL_PORT:-10000}
FIREWALL_DIR=${FIREWALL_DIR:-/boot/config/plugins/user.scripts/scripts/agentnet-firewall}

version=${1:-}
if ! [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Usage: bash $0 <version>, for example: bash $0 0.8.5" >&2
  exit 2
fi
if [ "$(id -u)" -ne 0 ]; then
  echo "Run this as root on Unraid." >&2
  exit 2
fi
check_script="$(dirname "$0")/check-unraid.sh"
if [ ! -f "$check_script" ]; then
  echo "check-unraid.sh is not beside this script ($check_script): copy it here first. Nothing was changed." >&2
  exit 2
fi
# A setting's value, without quotes around it: Docker would keep them as part of it.
value() {
  grep -m1 "^$1=" "$ENV_FILE" 2>/dev/null | cut -d= -f2- | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/" || true
}
installed() { grep -m1 '"version"' "$PKG_JSON" 2>/dev/null | sed 's/.*"version": *"\([^"]*\)".*/\1/' || true; }
if [ "$(installed)" != "$version" ] && ! [[ $PACKAGE_SOURCE =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "The package is not at $version, and its release is downloaded from the repository PACKAGE_SOURCE names: set PACKAGE_SOURCE=<owner>/<repo> in $conf. Nothing was changed." >&2
  exit 2
fi
# Only what is missing is asked for: the App's ID and webhook secret. A run
# that asks nothing needs no terminal.
if [ -z "$(value GITHUB_APP_ID)" ] || [ -z "$(value GITHUB_WEBHOOK_SECRET)" ]; then
  if ! : </dev/tty 2>/dev/null; then
    echo "This asks for secrets at a prompt, so it needs a terminal (over ssh, use ssh -t). Nothing was changed." >&2
    exit 2
  fi
fi
for tool in virsh docker iptables tailscale openssl; do
  command -v "$tool" >/dev/null || { echo "$tool is missing: is the VM service, Docker or the Tailscale plugin off? Nothing was changed." >&2; exit 2; }
done
if [ ! -f "$APPDATA/app.pem" ]; then
  echo "No App key at $APPDATA/app.pem. Generate a private key on the GitHub App's settings page, save it there, then run this again. Nothing was changed." >&2
  exit 2
fi

stamp=$(date +%Y%m%d-%H%M%S)
# Write $3 to $1 with mode $2. Prints what it did; returns 0 when it changed
# the file, 1 when the file was already so.
put() {
  local dest=$1 mode=$2 content=$3
  if [ -f "$dest" ] && [ "$(cat "$dest")" = "$content" ]; then
    chmod "$mode" "$dest"
    echo "  unchanged  $dest"
    return 1
  fi
  if [ -f "$dest" ]; then
    cp -p "$dest" "$dest.bak.$stamp"
    echo "  updated    $dest (the old one is $dest.bak.$stamp)"
  else
    echo "  created    $dest"
  fi
  mkdir -p "$(dirname "$dest")"
  (umask 077 && printf '%s\n' "$content" >"$dest")
  chmod "$mode" "$dest"
  return 0
}
# A secret typed at a prompt that does not echo it.
ask_secret() {
  local answer
  read -rsp "$1: " answer </dev/tty
  echo >/dev/tty
  printf '%s' "$answer"
}

echo "== The $NET network"
if virsh dominfo "$VM" >/dev/null 2>&1; then
  mac=$(virsh domiflist "$VM" | awk -v net="$NET" '$3 == net {print $5; exit}')
  if [ -z "$mac" ]; then
    echo "The VM $VM has no network card on $NET: set its Network Source to $NET in the VM form first. Nothing more was changed." >&2
    exit 1
  fi
  vm_card=1
  echo "  found      $VM's card on $NET: $mac"
else
  vm_card=
  echo "  no VM yet  reserving $BOX_IP for the card the VM will have"
  # The card an earlier run already reserved $BOX_IP for, so a second run names
  # that one rather than making up another.
  held=
  if virsh net-info "$NET" >/dev/null 2>&1; then
    held=$(virsh net-dumpxml "$NET" | grep "<host " | grep "ip='$BOX_IP'" | sed -n "s/.*mac='\([^']*\)'.*/\1/p" | head -n1 || true)
  fi
  if [ -n "$BOX_MAC" ]; then
    mac=$BOX_MAC
    if [ -n "$held" ] && [ "$held" != "$mac" ]; then
      echo "  replacing  $NET's reservation of $BOX_IP for $held with BOX_MAC, $mac"
    fi
  elif [ -n "$held" ]; then
    mac=$held
    echo "  found      $NET already reserves $BOX_IP for $mac"
  else
    mac=$(printf '52:54:00:%02x:%02x:%02x' $((RANDOM % 256)) $((RANDOM % 256)) $((RANDOM % 256)))
    echo "  made up    MAC $mac: set BOX_MAC=$mac in agent-service.conf to keep it"
  fi
fi
if ! virsh net-info "$NET" >/dev/null 2>&1; then
  xml=$(mktemp)
  cat >"$xml" <<EOF
<network>
  <name>$NET</name>
  <forward mode='nat'/>
  <bridge name='$BRIDGE' stp='on' delay='0'/>
  <ip address='$HOST_IP' netmask='255.255.255.0'>
    <dhcp>
      <range start='${HOST_IP%.*}.10' end='${HOST_IP%.*}.50'/>
      <host mac='$mac' name='$VM' ip='$BOX_IP'/>
    </dhcp>
  </ip>
</network>
EOF
  virsh net-define "$xml" >/dev/null
  rm -f "$xml"
  echo "  created    $NET ($HOST_IP/24 on $BRIDGE), with $BOX_IP reserved for $mac"
fi
# Active before any update: libvirt refuses --live on a network that is not.
virsh net-autostart "$NET" >/dev/null
virsh net-info "$NET" | grep -q '^Active: *yes' || virsh net-start "$NET" >/dev/null
echo "  ensured    $NET is active and starts with the VM service"
hosts=$(virsh net-dumpxml "$NET" | grep "<host " | sed 's/^[[:space:]]*//' || true)
if grep -q "mac='$mac'.*ip='$BOX_IP'" <<<"$hosts"; then
  echo "  unchanged  $NET reserves $BOX_IP for $mac"
else
  # The card chosen above wins (the VM's, BOX_MAC, or a made-up one where
  # nothing held $BOX_IP): drop whatever holds $BOX_IP or holds this card elsewhere.
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    virsh net-update "$NET" delete ip-dhcp-host "$line" --live --config >/dev/null
    echo "  removed    $NET's $line"
  done < <(grep -e "ip='$BOX_IP'" -e "mac='$mac'" <<<"$hosts" || true)
  virsh net-update "$NET" add ip-dhcp-host "<host mac='$mac' name='$VM' ip='$BOX_IP'/>" --live --config >/dev/null
  echo "  added      $NET reserves $BOX_IP for $mac"
fi
[ -n "$vm_card" ] || echo "  REMEMBER   give the VM the MAC $mac in the VM form, so it gets $BOX_IP"

echo "== The agentnet-firewall User Script"
firewall_changed=
put "$FIREWALL_DIR/script" 644 "$(cat <<EOF
#!/bin/bash
# agentnet-firewall: keep the $VM VM (network $NET, bridge $BRIDGE) off the
# LAN, the VPNs and Unraid itself. Internet only, plus DNS/DHCP from libvirt on
# $HOST_IP and the agent-workflows dispatcher's token door, $HOST_IP:$TOKEN_PORT.
# Safe to run repeatedly. Starts the VM only after the rules are in, so leave
# the VM's own Autostart OFF. Written by agent-workflows' deploy/unraid/install-unraid.sh.
IF=$BRIDGE
CH=$CHAIN

# Wait (up to 5 min) for the VM service and the $NET network.
for i in \$(seq 1 60); do virsh net-info $NET >/dev/null 2>&1 && break; sleep 5; done

iptables -t mangle -N \$CH 2>/dev/null || iptables -t mangle -F \$CH
iptables -t mangle -A \$CH -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -t mangle -A \$CH -d $HOST_IP -p udp --dport 53 -j RETURN
iptables -t mangle -A \$CH -d $HOST_IP -p tcp --dport 53 -j RETURN
iptables -t mangle -A \$CH -p udp --dport 67 -j RETURN
iptables -t mangle -A \$CH -d $HOST_IP -p tcp --dport $TOKEN_PORT -j RETURN
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 240.0.0.0/4; do
  iptables -t mangle -A \$CH -d \$net -j DROP
done
iptables -t mangle -C PREROUTING -i \$IF -j \$CH 2>/dev/null || iptables -t mangle -I PREROUTING 1 -i \$IF -j \$CH

# No IPv6 at all from the agent network.
ip6tables -t mangle -C PREROUTING -i \$IF -j DROP 2>/dev/null || ip6tables -t mangle -I PREROUTING 1 -i \$IF -j DROP

# Start the VM only now that the rules are in.
if virsh dominfo $VM >/dev/null 2>&1; then
  virsh domstate $VM 2>/dev/null | grep -q running || virsh start $VM
fi
echo "agentnet firewall applied"
EOF
)" && firewall_changed=1
put "$FIREWALL_DIR/description" 644 "Keeps the agent box VM off the LAN, then starts it. Schedule: At Startup of Array." || true
if ! iptables -t mangle -S "$CHAIN" >/dev/null 2>&1; then
  bash "$FIREWALL_DIR/script"
  echo "  applied    the rules (none were in)"
elif [ -n "$firewall_changed" ]; then
  # Rebuilding the chain empties it for a moment, and while it is empty the
  # box can reach the LAN: so not while the box runs, unasked.
  echo "  NOT YET    the script changed, but the running rules are the old ones. Apply it at a quiet"
  echo "             moment with: bash $FIREWALL_DIR/script   (or reboot Unraid)"
fi
echo "  REMEMBER   in Settings → User Scripts, schedule agentnet-firewall 'At Startup of Array', or a reboot loses the rules"

echo "== The dispatcher's settings"
mkdir -p "$APPDATA"
chown "$CONTAINER_USER" "$APPDATA/app.pem"
chmod 600 "$APPDATA/app.pem"
dispatcher_state_dir
app_id=$(value GITHUB_APP_ID)
webhook=$(value GITHUB_WEBHOOK_SECRET)
secret=$(value WORKER_SECRET)
if [ -n "$app_id" ]; then
  echo "  kept       GITHUB_APP_ID ($app_id)"
else
  read -rp "The GitHub App's ID (its settings page, under About): " app_id </dev/tty
  [[ $app_id =~ ^[0-9]+$ ]] || { echo "An App ID is a number. Nothing more was changed." >&2; exit 1; }
fi
if [ -n "$webhook" ]; then
  echo "  kept       GITHUB_WEBHOOK_SECRET"
else
  webhook=$(ask_secret "The App's webhook secret, as set on its settings page (not shown)")
  [ -n "$webhook" ] || { echo "The webhook secret is required. Nothing more was changed." >&2; exit 1; }
fi
if [ -n "$secret" ]; then
  echo "  kept       WORKER_SECRET"
else
  secret=$(openssl rand -hex 32)
  echo "  made       WORKER_SECRET (install-box.sh asks for it)"
fi
# The status door's line follows the state file's, where STATUS_PORT is set.
nl=$'\n'
# put returns 1 for "unchanged", which set -e would otherwise stop on; the
# container step below compares the settings itself.
put "$ENV_FILE" 600 "$(cat <<EOF
GITHUB_APP_ID=$app_id
GITHUB_WEBHOOK_SECRET=$webhook
GITHUB_APP_PRIVATE_KEY_FILE=/app/app.pem
WORKER_URL=http://$BOX_IP:$JOBS_PORT/jobs
WEBHOOK_HOST=127.0.0.1
WEBHOOK_PORT=$WEBHOOK_PORT
TOKEN_HOST=$HOST_IP
TOKEN_PORT=$TOKEN_PORT
WORKER_SECRET=$secret
$DISPATCHER_STATE_LINE${DISPATCHER_STATUS_LINE:+$nl$DISPATCHER_STATUS_LINE}
EOF
)" || true
unset webhook secret
chmod 600 "$ENV_FILE".bak.* 2>/dev/null || true

echo "== The package"
package_changed=
if [ "$(installed)" = "$version" ]; then
  echo "  unchanged  $package $version in $APPDATA/pkg"
else
  # The release's tarball, as upgrade.sh downloads it: the package name with
  # its @ dropped and / made -, over https only, redirects too, and checked
  # against its .sha256 before the installed package is touched.
  tarball=${package#@}
  tarball="${tarball//\//-}-$version.tgz"
  url="https://github.com/$PACKAGE_SOURCE/releases/download/v$version/$tarball"
  stage=$(mktemp -d "$STAGE_DIR/agent-workflows-install.XXXXXX")
  trap 'rm -rf "$stage"' EXIT
  for suffix in "" .sha256; do
    if ! curl -fsSL --proto '=https' --proto-redir '=https' -o "$stage/$tarball$suffix" "$url$suffix"; then
      echo "Could not download $url$suffix: is v$version released, with its tarball attached? The package was not changed." >&2
      exit 1
    fi
  done
  # The digest must name this tarball: sha256sum -c checks whatever file it names.
  read -r _ named <"$stage/$tarball.sha256" || true
  if [ "${named#\*}" != "$tarball" ] || ! (cd "$stage" && sha256sum -c --quiet "$tarball.sha256"); then
    echo "The tarball downloaded from $url does not match its .sha256. The package was not changed." >&2
    exit 1
  fi
  echo "  downloaded $url; it matches its .sha256"
  docker run --rm -v "$APPDATA/pkg:/pkg" -v "$stage:/release:ro" "$IMAGE" \
    npm install --prefix /pkg --no-fund --no-audit --no-update-notifier "/release/$tarball"
  rm -rf "$stage"
  if [ "$(installed)" != "$version" ]; then
    echo "The install finished but $PKG_JSON says $(installed), not $version." >&2
    exit 1
  fi
  package_changed=1
  echo "  installed  $package $version in $APPDATA/pkg"
fi

echo "== The dispatcher's container"
# The prototype holds the same ports: stopped, and kept from restarting at boot.
if docker inspect "$PROTOTYPE_CONTAINER" >/dev/null 2>&1; then
  if [ "$(docker inspect -f '{{.State.Running}}' "$PROTOTYPE_CONTAINER")" = "true" ]; then
    docker stop "$PROTOTYPE_CONTAINER" >/dev/null
    echo "  stopped    the prototype's $PROTOTYPE_CONTAINER"
  fi
  if [ "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$PROTOTYPE_CONTAINER")" != "no" ]; then
    docker update --restart=no "$PROTOTYPE_CONTAINER" >/dev/null
    echo "  ensured    $PROTOTYPE_CONTAINER does not restart at boot"
  fi
fi
wrong=$(dispatcher_drift | paste -sd, -)
# The version the container last said it was listening at.
running_version() {
  local started
  started=$(docker inspect -f '{{.State.StartedAt}}' "$CONTAINER" 2>/dev/null) || return 0
  docker logs --since "$started" "$CONTAINER" 2>&1 | sed -n 's/.*dispatcher \([0-9][0-9.]*\) listening.*/\1/p' | tail -n1
}
if [ -z "$wrong" ]; then
  if [ -n "$package_changed" ] || [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" != "true" ] ||
    [ "$(running_version)" != "$version" ]; then
    docker restart "$CONTAINER" >/dev/null
    echo "  restarted  $CONTAINER, to run $version"
  else
    echo "  unchanged  $CONTAINER"
  fi
else
  dispatcher_create "$wrong"
fi
ready=
for _ in $(seq 1 "$WAIT_SECONDS"); do
  if [ "$(running_version)" = "$version" ]; then ready=1; break; fi
  sleep 1
done
if [ -n "$ready" ]; then
  echo "  listening  dispatcher $version"
else
  echo "The dispatcher did not say it was listening at $version within $WAIT_SECONDS seconds. Its log: docker logs --tail 20 $CONTAINER" >&2
  status=1
fi

echo "== The Funnel"
funnel=$(tailscale funnel status 2>/dev/null || true)
if grep -q ":$FUNNEL_PORT (Funnel on)" <<<"$funnel" && grep -q "proxy http://127.0.0.1:$WEBHOOK_PORT" <<<"$funnel"; then
  echo "  unchanged  :$FUNNEL_PORT is public, to the webhook door"
else
  tailscale funnel --bg --https="$FUNNEL_PORT" "http://127.0.0.1:$WEBHOOK_PORT" >/dev/null
  echo "  published  https://<this server's Tailscale name>:$FUNNEL_PORT → the webhook door"
fi
echo "  REMEMBER   Settings → Tailscale → Allow Tailscale Funnel must stay Yes; the App's webhook URL"
echo "             is https://$(tailscale status --json 2>/dev/null | sed -n 's/.*"DNSName": *"\([^"]*\)\.".*/\1/p' | head -n1):$FUNNEL_PORT/github"

echo "== The status door"
dispatcher_serve || status=1
[ -z "$STATUS_PORT" ] || echo "  REMEMBER   it has no login: keep :$SERVE_PORT off the Funnel, which is the webhook door's alone"

echo
bash "$check_script" || status=${status:-$?}
echo
echo "Next: if the box is not set up yet, set it up with install-box.sh, which asks for"
echo "WORKER_SECRET. Print it here, once, to copy it across:"
echo "  grep '^WORKER_SECRET=' $ENV_FILE | cut -d= -f2"
echo "Before the VM exists, the checks on it fail: that it runs, its Autostart, its card on $NET, and"
echo "its job door. Once it exists the first three pass; the job door passes once install-box.sh has run."
exit "${status:-0}"
