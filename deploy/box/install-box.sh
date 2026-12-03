#!/usr/bin/env bash
# install-box.sh <version>: set up the agent box, the VM that runs the
# agent-workflows service worker, on a fresh Ubuntu 24.04 server, then run
# check-box.sh. Safe to run again on a box already set up: a file already as
# it should be is left alone, one that differs is backed up beside itself
# (<file>.bak.<time>) and replaced, and a secret already set is kept.
#
# What it sets up: the packages (bubblewrap, tinyproxy, nftables, git, curl),
# Node from nodejs.org with root owning every file, mise from its GitHub
# release (which installs a repository's mise.toml toolchain in each job's
# sandbox, #822), the `worker` user (no
# sudo), the AppArmor profile that lets bwrap make user namespaces, the egress
# rule limiting `worker` to loopback (and so to tinyproxy), tinyproxy and its
# list, the package in /opt (a folder per version, and current naming the one
# the worker runs), the worker's settings and its systemd unit. To
# those agent-service.conf may add, for every repository on the box, apt
# packages (BOX_EXTRA_PACKAGES) and hosts on tinyproxy's list (EGRESS_PRESETS,
# EGRESS_EXTRA_HOSTS); a change to them is applied by running this again.
#
# And the box's control helper (ADR 0013): agent-box-ctl in /usr/local/sbin,
# root:root, mode 755, with the box's scripts it runs in
# /usr/local/lib/agent-service, its settings in /etc/agent-service/box.conf,
# root:root, mode 644, and, where BOX_SSH_USER is set, the one sudo rule that
# lets that account run agent-box-ctl, and nothing else, with no password:
# /etc/sudoers.d/agent-workflows-upgrade, checked with visudo -c before it is
# put in place. The worker's user is never given it.
#
# Asks, at prompts that do not show what is typed, for what it cannot make:
#   - the shared secret, WORKER_SECRET, from Unraid's service.env (install-unraid.sh makes it);
#   - the agent's model token, from `claude setup-token`.
# Where both are in the worker's settings already, it asks nothing and needs
# no terminal, so agent-box-ctl sync-box runs it over ssh.
# A box from before the folder per version (#901), with the package in
# /opt/agent-workflows itself, is moved to it: the version is put in its
# folder (copied from there where it is that version already), current made,
# the unit's ExecStart pointed through current, the worker restarted, and only
# then the old install removed. A second run finds nothing more to do.
# Where the package is not at <version>, it needs PACKAGE_SOURCE in
# agent-service.conf beside it: the package is installed from that repository's
# release tarball, downloaded over https and checked against its .sha256, with
# no token.
#
# Run on the box, as root:  sudo bash ~/install-box.sh 0.8.5
set -euo pipefail

# Where the box's control helper, its scripts and its settings go: fixed, as
# agent-box-ctl names them.
BOX_CONF=/etc/agent-service/box.conf
BOX_CTL=/usr/local/sbin/agent-box-ctl
BOX_LIB=/usr/local/lib/agent-service
SUDOERS_FILE=/etc/sudoers.d/agent-workflows-upgrade

# Settings that differ from the defaults below go in agent-service.conf, beside
# this script (agent-service.conf.example lists them). It is read as shell,
# after the settings an earlier run kept in box.conf, so a run with no conf
# beside it, as agent-box-ctl sync-box runs it, keeps them.
conf="$(dirname "$0")/agent-service.conf"
# shellcheck source=/dev/null
if [ -f "$BOX_CONF" ]; then . "$BOX_CONF"; fi
# shellcheck source=/dev/null
if [ -f "$conf" ]; then . "$conf"; fi
# The settings box.conf keeps, where one is set: the box's own, which
# agent-box-ctl and the box's scripts read. PACKAGE_SOURCE and PACKAGE_NAME are
# always written.
BOX_SETTINGS=(BOX_SSH_USER BOX_EXTRA_PACKAGES EGRESS_PRESETS EGRESS_EXTRA_HOSTS NODE_VERSION MISE_VERSION
  CLAUDE_CODE_VERSION WORKER_USER PREFIX ENV_FILE WORK_DIR HOST_IP BOX_IP TOKEN_PORT JOBS_PORT PROXY_PORT UNIT WAIT_SECONDS
  AGENT_LANES KEEP_RUN_CHECKOUTS)
kept_settings=()
for name in "${BOX_SETTINGS[@]}"; do
  if [ -n "${!name+set}" ]; then kept_settings+=("$name"); fi
done

NODE_VERSION=${NODE_VERSION:-24.21.0}
# mise, installed to /usr/local/bin/mise, where the worker runs it from in the
# sandbox. check-box.sh repeats this default, which tests/deploy/check-box.test.ts
# holds equal.
MISE_VERSION=${MISE_VERSION:-2026.10.18}
CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION:-2.1.316}
WORKER_USER=${WORKER_USER:-worker}
PREFIX=${PREFIX:-/opt/agent-workflows}
# The package's layout under PREFIX (#901): each version an npm prefix of its
# own, versions/<version>, and current a symlink naming the one the worker's
# unit starts. An upgrade installs beside the running one and moves current
# only at the restart (upgrade-box.sh), so a running worker's steps stay its own.
package=@jeffwlawson/agent-workflows
VERSIONS=$PREFIX/versions
CURRENT=$PREFIX/current
PACKAGE_DIR=node_modules/$package
# The repository the release's tarball is downloaded from, as <owner>/<repo>.
PACKAGE_SOURCE=${PACKAGE_SOURCE:-}
ENV_FILE=${ENV_FILE:-/etc/agent-worker/worker.env}
WORK_DIR=${WORK_DIR:-/var/lib/agent-worker}
HOST_IP=${HOST_IP:-192.168.250.1}
BOX_IP=${BOX_IP:-192.168.250.11}
TOKEN_PORT=${TOKEN_PORT:-8791}
JOBS_PORT=${JOBS_PORT:-8787}
PROXY_PORT=${PROXY_PORT:-3128}
PROXY=http://127.0.0.1:$PROXY_PORT
# How many jobs the worker's agent lane runs at once (#627), written into its
# settings. The worker refuses anything but a whole number of at least 1.
AGENT_LANES=${AGENT_LANES:-1}
# Whether a run keeps its checkouts under WORK_DIR/runs once it has ended
# (#948), written into the worker's settings: false removes them, keeping the
# run's output directories, logs and summary. true keeps them, for debugging.
KEEP_RUN_CHECKOUTS=${KEEP_RUN_CHECKOUTS:-false}
UNIT=${UNIT:-agent-worker}
# The box's admin account, which the Unraid side's upgrade logs in as: given
# agent-box-ctl with no password where it is set.
BOX_SSH_USER=${BOX_SSH_USER:-}
# The worker installs the agent's CLI at each start, so give it a while.
WAIT_SECONDS=${WAIT_SECONDS:-180}

version=${1:-}
if ! [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Usage: sudo bash $0 <version>, for example: sudo bash $0 0.8.5" >&2
  exit 2
fi
if [ "$(id -u)" -ne 0 ]; then
  echo "Run this as root: sudo bash $0 $version" >&2
  exit 2
fi
check_script="$(dirname "$0")/check-box.sh"
for script in check-box.sh upgrade-box.sh runs.sh agent-box-ctl; do
  if [ ! -f "$(dirname "$0")/$script" ]; then
    echo "$script is not beside this script ($(dirname "$0")/$script): copy it here first. Nothing was changed." >&2
    exit 2
  fi
done
# The account given agent-box-ctl: a plain user name, and never root or the
# worker's user, which keeps no sudo at all.
if [ -n "$BOX_SSH_USER" ]; then
  if ! [[ $BOX_SSH_USER =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
    echo "BOX_SSH_USER is '$BOX_SSH_USER', which is not a user name. Nothing was changed." >&2
    exit 2
  fi
  if [ "$BOX_SSH_USER" = root ] || [ "$BOX_SSH_USER" = "$WORKER_USER" ]; then
    echo "BOX_SSH_USER is $BOX_SSH_USER: set it to the box's admin account, never root or the worker's user ($WORKER_USER), which may not sudo. Nothing was changed." >&2
    exit 2
  fi
fi
# The operator's settings for every repository on the box (ADR 0012), checked
# before anything is changed. Each is a space-separated list; unset or empty,
# the box is the base alone.
#   BOX_EXTRA_PACKAGES  apt packages installed after the base
#   EGRESS_PRESETS      presets below, each letting a fixed set of hosts through the proxy
#   EGRESS_EXTRA_HOSTS  host names let through the proxy as exact matches
# The presets, by name: the hosts each adds to tinyproxy's list. check-box.sh
# repeats this list, which tests/deploy/install-box.test.ts holds equal.
declare -A EGRESS_PRESET_HOSTS=(
  [python]="pypi.org files.pythonhosted.org"
  [node]="nodejs.org"
)
read -ra extra_packages <<<"${BOX_EXTRA_PACKAGES:-}"
read -ra presets <<<"${EGRESS_PRESETS:-}"
read -ra extra_hosts <<<"${EGRESS_EXTRA_HOSTS:-}"
for name in "${extra_packages[@]}"; do
  if ! [[ $name =~ ^[a-z0-9][a-z0-9+.-]+$ ]]; then
    echo "BOX_EXTRA_PACKAGES names '$name', which is not an apt package name. Nothing was changed." >&2
    exit 2
  fi
done
for name in "${presets[@]}"; do
  if [ -z "${EGRESS_PRESET_HOSTS[$name]+set}" ]; then
    echo "EGRESS_PRESETS names '$name', which is no preset; the presets are: $(printf '%s\n' "${!EGRESS_PRESET_HOSTS[@]}" | sort | tr '\n' ' ' | sed 's/ $//'). Nothing was changed." >&2
    exit 2
  fi
done
if ! [[ $AGENT_LANES =~ ^[1-9][0-9]*$ ]]; then
  echo "AGENT_LANES is '$AGENT_LANES', which is not a whole number of at least 1. Nothing was changed." >&2
  exit 2
fi
if [ "$KEEP_RUN_CHECKOUTS" != true ] && [ "$KEEP_RUN_CHECKOUTS" != false ]; then
  echo "KEEP_RUN_CHECKOUTS is '$KEEP_RUN_CHECKOUTS', which is not true or false. Nothing was changed." >&2
  exit 2
fi
host_name='[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?'
for host in "${extra_hosts[@]}"; do
  if ! [[ $host =~ ^$host_name(\.$host_name)*$ ]]; then
    echo "EGRESS_EXTRA_HOSTS names '$host', which is not a plain host name (no scheme, port, path or wildcard). Nothing was changed." >&2
    exit 2
  fi
done
# tinyproxy's list: the model's API, GitHub, the npm registry, mise's version
# list and the token door, then the presets' hosts and the extra hosts, once
# each, every one a regex anchored at both ends.
allowed=(api.anthropic.com github.com api.github.com codeload.github.com objects.githubusercontent.com
  raw.githubusercontent.com release-assets.githubusercontent.com registry.npmjs.org mise-versions.jdx.dev "$HOST_IP")
for name in "${presets[@]}"; do
  read -ra hosts <<<"${EGRESS_PRESET_HOSTS[$name]}"
  extra_hosts+=("${hosts[@]}")
done
for host in "${extra_hosts[@]}"; do
  case " ${allowed[*]} " in *" $host "*) ;; *) allowed+=("$host") ;; esac
done
allowlist=$(for host in "${allowed[@]}"; do printf '^%s$\n' "${host//./\\.}"; done)
# The version the npm prefix $1 holds, or nothing: a version's folder, or
# PREFIX itself on a box from before the folder per version.
version_in() { grep -m1 '"version"' "$1/$PACKAGE_DIR/package.json" 2>/dev/null | sed 's/.*"version": *"\([^"]*\)".*/\1/' || true; }
if [ "$(version_in "$VERSIONS/$version")" != "$version" ] && [ "$(version_in "$PREFIX")" != "$version" ] &&
  ! [[ $PACKAGE_SOURCE =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "The package is not at $version, and its release is downloaded from the repository PACKAGE_SOURCE names: set PACKAGE_SOURCE=<owner>/<repo> in $conf. Nothing was changed." >&2
  exit 2
fi
# A setting of the worker's, without quotes around it.
value() {
  grep -m1 "^$1=" "$ENV_FILE" 2>/dev/null | cut -d= -f2- | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/" || true
}
# A secret already in the worker's settings is kept, not asked for: only a
# missing one needs a terminal to be typed at.
if [ -z "$(value WORKER_SECRET)" ] || [ -z "$(value CLAUDE_CODE_OAUTH_TOKEN)" ]; then
  if ! : </dev/tty 2>/dev/null; then
    echo "WORKER_SECRET or CLAUDE_CODE_OAUTH_TOKEN is not in $ENV_FILE yet, and this asks for it at a prompt, so it needs a terminal (over ssh, use ssh -t). Nothing was changed." >&2
    exit 2
  fi
fi
if ! grep -q '^VERSION_ID="24.04"' /etc/os-release; then
  echo "This box is not Ubuntu 24.04; the script was written for it. Continuing, but check what it says." >&2
fi

stamp=$(date +%Y%m%d-%H%M%S)
# Write $3 to $1 with mode $2, owned by root. Prints what it did; returns 0
# when it changed the file, 1 when the file was already so.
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
  chown root:root "$dest"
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

echo "== Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq bubblewrap tinyproxy nftables git curl ca-certificates xz-utils python3-venv >/dev/null
echo "  ensured    bubblewrap tinyproxy nftables git curl ca-certificates xz-utils python3-venv are installed"
if [ "${#extra_packages[@]}" -gt 0 ]; then
  apt-get install -y -qq "${extra_packages[@]}" >/dev/null
  echo "  ensured    ${extra_packages[*]} are installed (BOX_EXTRA_PACKAGES)"
fi

echo "== Node $NODE_VERSION"
node_have=$(/usr/local/bin/node --version 2>/dev/null | sed 's/^v//' || true)
if [ "$node_have" = "$NODE_VERSION" ]; then
  echo "  unchanged  Node $node_have"
else
  tarball="node-v$NODE_VERSION-linux-x64.tar.xz"
  dir=$(mktemp -d)
  curl -fsSL -o "$dir/$tarball" "https://nodejs.org/dist/v$NODE_VERSION/$tarball"
  curl -fsSL -o "$dir/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  (cd "$dir" && grep " $tarball\$" SHASUMS256.txt | sha256sum -c --quiet)
  # --no-same-owner: the archive's files belong to a build account's uid, 1000
  # or 1001 depending on the release, which on a box whose admin came first is
  # the admin or `worker`. Unpacked as is, one of them would own /usr/local/bin,
  # which comes before /usr/bin on root's PATH.
  tar -xJf "$dir/$tarball" -C /usr/local --strip-components=1 --no-same-owner \
    --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE'
  rm -rf "$dir"
  echo "  installed  Node $NODE_VERSION (was ${node_have:-none}), checked against nodejs.org's SHASUMS256.txt"
fi
# And put right a box where an earlier unpacking left them to uid 1000 or 1001: on
# Ubuntu everything under /usr/local is root's, so anything that is not, is.
fixed=$(find /usr/local -xdev ! -user root -print -exec chown -h root:root {} + 2>/dev/null | wc -l)
echo "  ensured    root owns everything under /usr/local (handed $fixed back)"

echo "== mise $MISE_VERSION"
# The worker runs it in each job's sandbox to install what a repository's
# mise.toml asks for (#822). The release's bare linux-x64 binary, checked
# against the release's SHASUMS256.txt before /usr/local/bin/mise is touched.
mise_have=$(/usr/local/bin/mise --version 2>/dev/null | awk '{print $1}' || true)
if [ "$mise_have" = "$MISE_VERSION" ]; then
  echo "  unchanged  mise $mise_have"
else
  asset="mise-v$MISE_VERSION-linux-x64"
  release="https://github.com/jdx/mise/releases/download/v$MISE_VERSION"
  dir=$(mktemp -d)
  for file in "$asset" SHASUMS256.txt; do
    if ! curl -fsSL --proto '=https' --proto-redir '=https' -o "$dir/$file" "$release/$file"; then
      rm -rf "$dir"
      echo "Could not download $release/$file: is mise v$MISE_VERSION released? mise was not changed." >&2
      exit 1
    fi
  done
  # The line naming this asset, written bare, as ./<asset> or as *<asset>.
  want=$(awk -v a="$asset" '$2 == a || $2 == "./" a || $2 == "*" a { print $1; exit }' "$dir/SHASUMS256.txt")
  got=$(sha256sum "$dir/$asset" | awk '{print $1}')
  if [ -z "$want" ] || [ "$want" != "$got" ]; then
    rm -rf "$dir"
    echo "The mise binary downloaded from $release does not match the release's SHASUMS256.txt. mise was not changed." >&2
    exit 1
  fi
  install -o root -g root -m 755 "$dir/$asset" /usr/local/bin/mise
  rm -rf "$dir"
  echo "  installed  mise $MISE_VERSION (was ${mise_have:-none}), checked against the release's SHASUMS256.txt"
fi

echo "== The $WORKER_USER user"
if id "$WORKER_USER" >/dev/null 2>&1; then
  echo "  unchanged  $WORKER_USER exists ($(id "$WORKER_USER"))"
else
  useradd --create-home --shell /bin/bash "$WORKER_USER"
  echo "  created    $WORKER_USER ($(id "$WORKER_USER")), with no sudo"
fi
if sudo -l -U "$WORKER_USER" 2>/dev/null | grep -q 'may run'; then
  echo "  WARNING    $WORKER_USER may run sudo here: remove that, it defeats the egress rule" >&2
fi

echo "== The sandbox's AppArmor profile"
if put /etc/apparmor.d/bwrap 644 "$(cat <<'EOF'
abi <abi/4.0>,
include <tunables/global>

# Ubuntu 24.04 restricts unprivileged user namespaces; this lets bubblewrap,
# and only bubblewrap, make them, which the agent's sandbox needs.
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
EOF
)"; then apparmor_parser -r /etc/apparmor.d/bwrap; fi

echo "== The egress rule"
egress_changed=
put /etc/agent-egress.nft 644 "$(cat <<EOF
#!/usr/sbin/nft -f
# The $WORKER_USER user (the worker and the agent it runs) may only use the local
# proxy, tinyproxy on 127.0.0.1:$PROXY_PORT. Direct DNS is refused too: tinyproxy resolves.
table inet agent_egress
delete table inet agent_egress
table inet agent_egress {
  chain output {
    type filter hook output priority filter; policy accept;
    meta skuid "$WORKER_USER" ct state established,related accept
    meta skuid "$WORKER_USER" oif "lo" meta l4proto { tcp, udp } th dport 53 reject
    meta skuid "$WORKER_USER" oif "lo" accept
    meta skuid "$WORKER_USER" counter reject
  }
}
EOF
)" && egress_changed=1
put /etc/systemd/system/agent-egress.service 644 "$(cat <<'EOF'
[Unit]
Description=Agent-job egress rules (worker may only use the local proxy)
Before=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/agent-egress.nft
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
)" && egress_changed=1
systemctl daemon-reload
systemctl enable -q agent-egress
if [ -n "$egress_changed" ]; then systemctl restart agent-egress; else systemctl start agent-egress; fi

echo "== tinyproxy"
proxy_changed=
put /etc/tinyproxy/tinyproxy.conf 644 "$(cat <<EOF
# tinyproxy for the agent box: the one way out for the $WORKER_USER user.
User tinyproxy
Group tinyproxy
Port $PROXY_PORT
Listen 127.0.0.1
Timeout 600
Syslog On
LogLevel Info
PidFile "/run/tinyproxy/tinyproxy.pid"
MaxClients 50
Allow 127.0.0.1
DisableViaHeader Yes
# 443 for HTTPS; $TOKEN_PORT for the dispatcher's token door, since Node tunnels a
# plain http: request through CONNECT too.
ConnectPort 443
ConnectPort $TOKEN_PORT
Filter "/etc/tinyproxy/allowlist"
FilterDefaultDeny Yes
EOF
)" && proxy_changed=1
put /etc/tinyproxy/allowlist 644 "$allowlist" && proxy_changed=1
systemctl enable -q tinyproxy
if [ -n "$proxy_changed" ]; then systemctl restart tinyproxy; else systemctl start tinyproxy; fi

echo "== The package"
dest=$VERSIONS/$version
# A version is put in its folder through a staging folder beside it, renamed
# once whole, so no folder under a version's name is ever half there.
staging=$VERSIONS/.$version.new
if [ "$(version_in "$dest")" = "$version" ]; then
  echo "  unchanged  $package $version in $dest"
elif [ ! -L "$CURRENT" ] && [ "$(version_in "$PREFIX")" = "$version" ]; then
  # A box from before the folder per version, at the version already: its
  # install is copied, and left where it is for the worker running from it.
  rm -rf "$staging"
  mkdir -p "$staging"
  cp -a "$PREFIX/node_modules" "$staging/"
  for file in package.json package-lock.json; do
    if [ -f "$PREFIX/$file" ]; then cp -a "$PREFIX/$file" "$staging/"; fi
  done
  rm -rf "$dest"
  mv "$staging" "$dest"
  echo "  copied     $package $version from $PREFIX, the single-prefix install, into $dest"
else
  # The release's tarball, as upgrade.sh downloads it: the package name with
  # its @ dropped and / made -, over https only, redirects too, and checked
  # against its .sha256 before anything is installed.
  tarball=${package#@}
  tarball="${tarball//\//-}-$version.tgz"
  url="https://github.com/$PACKAGE_SOURCE/releases/download/v$version/$tarball"
  stage=$(mktemp -d)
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
  rm -rf "$staging"
  mkdir -p "$staging"
  npm install --prefix "$staging" --no-fund --no-audit --no-update-notifier "$stage/$tarball"
  rm -rf "$stage"
  rm -rf "$dest"
  mv "$staging" "$dest"
  if [ "$(version_in "$dest")" != "$version" ]; then
    echo "The install finished but $dest/$PACKAGE_DIR/package.json says $(version_in "$dest"), not $version." >&2
    exit 1
  fi
  echo "  installed  $package $version in $dest"
fi

echo "== The worker's settings"
install -d -o root -g root -m 700 "$(dirname "$ENV_FILE")"
secret=$(value WORKER_SECRET)
oauth_token=$(value CLAUDE_CODE_OAUTH_TOKEN)
if [ -n "$secret" ]; then
  echo "  kept       WORKER_SECRET"
else
  secret=$(ask_secret "WORKER_SECRET, from Unraid's service.env (not shown)")
  if ! [[ $secret =~ ^[0-9a-f]{64}$ ]]; then
    echo "That is not the 64 hex characters install-unraid.sh makes. Nothing more was changed." >&2
    exit 1
  fi
fi
if [ -n "$oauth_token" ]; then
  echo "  kept       CLAUDE_CODE_OAUTH_TOKEN"
else
  oauth_token=$(ask_secret 'CLAUDE_CODE_OAUTH_TOKEN, from `claude setup-token` (not shown)')
  [ -n "$oauth_token" ] || { echo "The model token is required. Nothing more was changed." >&2; exit 1; }
fi
env_changed=
put "$ENV_FILE" 600 "$(cat <<EOF
DISPATCHER_TOKEN_URL=http://$HOST_IP:$TOKEN_PORT/token
CLAUDE_CODE_VERSION=$CLAUDE_CODE_VERSION
WORK_DIR=$WORK_DIR
JOBS_HOST=$BOX_IP
JOBS_PORT=$JOBS_PORT
AGENT_SANDBOX=bwrap
AGENT_SANDBOX_PROXY=$PROXY
WORKER_PROXY=$PROXY
AGENT_LANES=$AGENT_LANES
KEEP_RUN_CHECKOUTS=$KEEP_RUN_CHECKOUTS
WORKER_SECRET=$secret
CLAUDE_CODE_OAUTH_TOKEN=$oauth_token
EOF
)" && env_changed=1
unset secret oauth_token
# The backup of a settings file holds the same secrets: root's alone too.
chmod 600 "$ENV_FILE".bak.* 2>/dev/null || true
install -d -o "$WORKER_USER" -g "$WORKER_USER" -m 700 "$WORK_DIR"
echo "  ensured    $WORK_DIR is $WORKER_USER's alone"

echo "== The worker's service"
if systemctl is-active --quiet agent-orchestrator 2>/dev/null || systemctl is-enabled --quiet agent-orchestrator 2>/dev/null; then
  systemctl disable --now -q agent-orchestrator
  echo "  stopped    the prototype's agent-orchestrator, which holds port $JOBS_PORT"
fi
# current: made here where there is none, which only a box from before the
# folder per version (whose worker does not start through it) or a new box
# lacks; otherwise moved to the version only for the restart below.
pointer_changed=
if [ ! -L "$CURRENT" ]; then
  ln -sfn "versions/$version" "$CURRENT"
  echo "  created    $CURRENT, naming versions/$version"
elif [ "$(basename "$(readlink -f "$CURRENT")")" != "$version" ]; then
  pointer_changed=1
fi
unit_changed=
put /etc/systemd/system/$UNIT.service 644 "$(cat <<EOF
[Unit]
Description=agent-workflows service worker: review jobs from the dispatcher, agent in bwrap
After=network-online.target tinyproxy.service agent-egress.service
Wants=network-online.target
Requires=tinyproxy.service agent-egress.service

[Service]
User=$WORKER_USER
Group=$WORKER_USER
EnvironmentFile=$ENV_FILE
WorkingDirectory=$WORK_DIR
ExecStart=/usr/local/bin/node $CURRENT/$PACKAGE_DIR/dist/cli.js worker
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
)" && unit_changed=1
systemctl daemon-reload
systemctl enable -q "$UNIT"
running=$(systemctl show -p InvocationID --value "$UNIT")
if [ -n "$unit_changed$env_changed$proxy_changed$egress_changed$pointer_changed" ] || [ -z "$running" ] ||
  ! journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$running" 2>/dev/null | grep -qF "worker $version listening"; then
  # Moved by a rename, straight before the restart, as upgrade-box.sh moves it.
  if [ -n "$pointer_changed" ]; then
    ln -sfn "versions/$version" "$CURRENT.new"
    mv -Tf "$CURRENT.new" "$CURRENT"
    echo "  pointed    $CURRENT at versions/$version"
  fi
  systemctl restart "$UNIT"
  echo "  restarted  $UNIT"
  ready=
  for _ in $(seq 1 "$WAIT_SECONDS"); do
    log=$(journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value "$UNIT")" 2>/dev/null || true)
    if grep -qF "worker $version listening" <<<"$log"; then ready=1; break; fi
    sleep 1
  done
  if [ -n "$ready" ]; then
    echo "  listening  worker $version"
  else
    echo "The worker did not say it was listening at $version within $WAIT_SECONDS seconds. Its log: journalctl -u $UNIT -n 30" >&2
    status=1
  fi
else
  echo "  unchanged  $UNIT, already running $version"
fi
# The single-prefix install, once the worker said it runs from its version's
# folder: nothing starts from it now. Kept where the worker did not start.
if [ -z "${status:-}" ] && [ -e "$PREFIX/node_modules" ]; then
  rm -rf "$PREFIX/node_modules" "$PREFIX/package.json" "$PREFIX/package-lock.json"
  echo "  removed    the single-prefix install in $PREFIX, which nothing starts now"
fi

echo "== The box's control helper"
# Copies $1 to $2 with mode $3, owned by root: through a new file renamed onto
# it, so a run of the old one keeps reading what it started with.
place() {
  local src=$1 dest=$2 mode=$3
  if cmp -s "$src" "$dest"; then
    chown root:root "$dest"
    chmod "$mode" "$dest"
    echo "  unchanged  $dest"
    return
  fi
  if [ -f "$dest" ]; then echo "  updated    $dest"; else echo "  created    $dest"; fi
  cp "$src" "$dest.new"
  chown root:root "$dest.new"
  chmod "$mode" "$dest.new"
  mv -f "$dest.new" "$dest"
}
for dir in "$(dirname "$BOX_CONF")" "$(dirname "$BOX_CTL")" "$BOX_LIB"; do
  mkdir -p "$dir"
  chown root:root "$dir"
  chmod 755 "$dir"
done
place "$(dirname "$0")/agent-box-ctl" "$BOX_CTL" 755
for script in upgrade-box.sh check-box.sh runs.sh; do place "$(dirname "$0")/$script" "$BOX_LIB/$script" 755; done
# The scripts read the conf beside them: there, it is box.conf.
ln -sfn "$BOX_CONF" "$BOX_LIB/agent-service.conf"
# Where the release is downloaded from: PACKAGE_SOURCE, or else the installed
# package's repository, as github:<owner>/<repo>.
source=$PACKAGE_SOURCE
if [ -z "$source" ]; then
  source=$(sed -n 's/.*"repository": *"github:\([^"]*\)".*/\1/p' "$VERSIONS/$version/$PACKAGE_DIR/package.json" 2>/dev/null | head -n1 || true)
fi
box_conf="# box.conf: the box's settings, root's alone to change, written by install-box.sh
# from agent-service.conf (ADR 0013). agent-box-ctl reads it, and so do the
# box's scripts in $BOX_LIB. Change it with sudo, or by running install-box.sh
# again with the setting in the agent-service.conf beside it.
$(printf 'PACKAGE_SOURCE=%q\n' "$source")
$(printf 'PACKAGE_NAME=%q\n' "$package")"
for name in "${kept_settings[@]}"; do box_conf+=$'\n'"$(printf '%s=%q' "$name" "${!name}")"; done
put "$BOX_CONF" 644 "$box_conf" || true
if [ -z "$BOX_SSH_USER" ]; then
  echo "  skipped    $SUDOERS_FILE: BOX_SSH_USER is not set, so no account is given agent-box-ctl"
else
  rule="# agent-workflows (ADR 0013): $BOX_SSH_USER may run the box's control helper
# as root with no password. Nothing else: agent-box-ctl takes only its own
# subcommands and a version, and downloads what it installs itself.
$BOX_SSH_USER ALL=(root) NOPASSWD: $BOX_CTL"
  if [ -f "$SUDOERS_FILE" ] && [ "$(cat "$SUDOERS_FILE")" = "$rule" ]; then
    chmod 440 "$SUDOERS_FILE"
    echo "  unchanged  $SUDOERS_FILE"
  else
    # Staged beside it under a name sudo does not read (one with a .), and
    # checked there, so a rule visudo refuses never reaches sudo.
    staged="$(dirname "$SUDOERS_FILE")/.agent-workflows-upgrade.new"
    (umask 077 && printf '%s\n' "$rule" >"$staged")
    chown root:root "$staged"
    chmod 440 "$staged"
    if ! visudo -c -q -f "$staged"; then
      rm -f "$staged"
      echo "visudo -c refused the sudo rule for $BOX_SSH_USER, so $SUDOERS_FILE was not written: upgrades still ask for the box's sudo password." >&2
      exit 1
    fi
    if [ -f "$SUDOERS_FILE" ]; then echo "  updated    $SUDOERS_FILE"; else echo "  created    $SUDOERS_FILE"; fi
    mv -f "$staged" "$SUDOERS_FILE"
  fi
  echo "  ensured    $BOX_SSH_USER may run $BOX_CTL, and only it, with no password"
fi

echo
bash "$check_script" || status=${status:-$?}
echo
echo "The dispatcher's checks are on Unraid:"
echo "bash /boot/config/agent-service/agent-service.sh check"
exit "${status:-0}"
