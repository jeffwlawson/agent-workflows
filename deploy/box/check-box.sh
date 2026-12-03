#!/usr/bin/env bash
# check-box.sh: read-only checks of the agent box, the VM that runs the
# agent-workflows service worker (its egress rule, tinyproxy, the sandbox, the
# worker). It changes no file or setting: it only reads them, and makes a few
# harmless probes (a throwaway bwrap sandbox as the worker's user; requests to
# the job and token doors, api.github.com and example.com). It prints no secret
# and no log text: setting names, counts, and a fingerprint of the shared
# secret to compare with check-unraid.sh's.
#
# Self-contained on purpose: it is copied alone to the box, so its helpers and
# shared addresses are repeated in the host's check (host/unraid/check-unraid.sh).
#
# Run on the box, as root:  sudo bash check-box.sh
# Exits 1 when any check fails.
set -uo pipefail

# Settings that differ from the defaults below go in agent-service.conf, beside
# this script (agent-service.conf.example lists them). It is read as shell.
conf="$(dirname "$0")/agent-service.conf"
# shellcheck source=/dev/null
if [ -f "$conf" ]; then . "$conf"; fi

WORKER_USER=${WORKER_USER:-worker}
ENV_FILE=${ENV_FILE:-/etc/agent-worker/worker.env}
WORK_DIR=${WORK_DIR:-/var/lib/agent-worker}
# Derived from the same settings install-box.sh reads, so one changed in
# agent-service.conf moves the check with the install.
PREFIX=${PREFIX:-/opt/agent-workflows}
# current names the version folder the worker's unit starts (#901).
CURRENT=$PREFIX/current
PKG_JSON=$CURRENT/node_modules/@jeffwlawson/agent-workflows/package.json
UNIT=${UNIT:-agent-worker}
NODE=${NODE:-/usr/local/bin/node}
PROXY_PORT=${PROXY_PORT:-3128}
PROXY=${PROXY:-http://127.0.0.1:$PROXY_PORT}
TINYPROXY_CONF=${TINYPROXY_CONF:-/etc/tinyproxy/tinyproxy.conf}
HOST_IP=${HOST_IP:-192.168.250.1}
BOX_IP=${BOX_IP:-192.168.250.11}
TOKEN_PORT=${TOKEN_PORT:-8791}
JOBS_PORT=${JOBS_PORT:-8787}
MIN_NODE=${MIN_NODE:-24.14.0}
# mise, which installs a repository's mise.toml toolchain in each job's sandbox
# (#822), at install-box.sh's pin, repeated here; tests/deploy/check-box.test.ts
# holds the two equal.
MISE=${MISE:-/usr/local/bin/mise}
MISE_VERSION=${MISE_VERSION:-2026.10.18}
REQUIRED_SETTINGS="WORKER_SECRET DISPATCHER_TOKEN_URL CLAUDE_CODE_VERSION CLAUDE_CODE_OAUTH_TOKEN WORK_DIR JOBS_HOST WORKER_PROXY AGENT_SANDBOX_PROXY"
# What tinyproxy must let through: the model's API, GitHub, the npm registry,
# mise's version list, the token door. Each as the line the Filter file holds,
# a regex anchored at both ends.
ALLOWED_HOSTS="^api\\.anthropic\\.com\$ ^github\\.com\$ ^api\\.github\\.com\$ ^codeload\\.github\\.com\$ ^objects\\.githubusercontent\\.com\$ ^raw\\.githubusercontent\\.com\$ ^release-assets\\.githubusercontent\\.com\$ ^registry\\.npmjs\\.org\$ ^mise-versions\\.jdx\\.dev\$ ^${HOST_IP//./\\.}\$"
# And the hosts the operator's settings ask for (agent-service.conf.example):
# EGRESS_PRESETS' and EGRESS_EXTRA_HOSTS'. The presets are install-box.sh's,
# repeated here; tests/deploy/install-box.test.ts holds the two equal.
declare -A EGRESS_PRESET_HOSTS=(
  [python]="pypi.org files.pythonhosted.org"
  [node]="nodejs.org"
)
unknown_presets=()
read -ra requested_hosts <<<"${EGRESS_EXTRA_HOSTS:-}"
read -ra presets <<<"${EGRESS_PRESETS:-}"
for name in "${presets[@]}"; do
  if [ -n "${EGRESS_PRESET_HOSTS[$name]+set}" ]; then
    read -ra hosts <<<"${EGRESS_PRESET_HOSTS[$name]}"
    requested_hosts+=("${hosts[@]}")
  else
    unknown_presets+=("$name")
  fi
done
for host in "${requested_hosts[@]}"; do
  line="^${host//./\\.}\$"
  case " $ALLOWED_HOSTS " in *" $line "*) ;; *) ALLOWED_HOSTS="$ALLOWED_HOSTS $line" ;; esac
done
# The apt packages the operator's BOX_EXTRA_PACKAGES asks for, beside the base.
read -ra extra_packages <<<"${BOX_EXTRA_PACKAGES:-}"

passed=0 warned=0 failed=0
pass() { printf '  PASS  %s\n' "$*"; passed=$((passed + 1)); }
warn() { printf '  WARN  %s\n' "$*"; warned=$((warned + 1)); }
fail() { printf '  FAIL  %s\n' "$*"; failed=$((failed + 1)); }
section() { printf '\n== %s\n' "$*"; }
# The HTTP status of a request, or 000 where none came back.
status() { curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$@" 2>/dev/null || true; }
# A request made as the worker's user, through the proxy, the way the worker
# makes it: "<proxy's answer to CONNECT>/<the request's status>".
as_worker_via_proxy() {
  runuser -u "$WORKER_USER" -- curl -sS -p -x "$PROXY" -o /dev/null -w '%{http_connect}/%{http_code}' --max-time 10 "$1" 2>/dev/null || true
}
# True where version $1 is at least $2.
at_least() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this as root: sudo bash $0" >&2
  exit 2
fi
if ! uid=$(id -u "$WORKER_USER" 2>/dev/null); then
  echo "There is no '$WORKER_USER' user on this machine." >&2
  exit 2
fi

section "The toolchain"
node_version=$("$NODE" --version 2>/dev/null | sed 's/^v//')
if [ -n "$node_version" ] && at_least "$node_version" "$MIN_NODE"; then
  pass "Node is $node_version"
else
  fail "Node at $NODE is ${node_version:-missing}, below $MIN_NODE: the worker will not start"
fi
mise_version=$("$MISE" --version 2>/dev/null | awk '{print $1}')
if [ "$mise_version" = "$MISE_VERSION" ]; then
  pass "mise is $mise_version"
else
  fail "mise at $MISE is ${mise_version:-missing}, not $MISE_VERSION, so a repository's mise.toml cannot be installed: re-run install-box.sh"
fi
for tool in git npm bwrap curl; do
  if command -v "$tool" >/dev/null; then pass "$tool is installed"; else fail "$tool is missing"; fi
done
# A Python repository's setup builds a virtualenv in the checkout, and
# `python3 -m venv` needs ensurepip, which Debian and Ubuntu ship in python3-venv.
if python3 -c 'import ensurepip' >/dev/null 2>&1; then
  pass "python3 can build a virtualenv (ensurepip is installed)"
else
  fail "python3 cannot build a virtualenv, so a Python repository's setup fails: install python3-venv with: sudo apt-get install -y python3-venv"
fi
for package in "${extra_packages[@]}"; do
  if dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed'; then
    pass "$package is installed (BOX_EXTRA_PACKAGES)"
  else
    fail "$package, which BOX_EXTRA_PACKAGES names, is not installed: re-run install-box.sh"
  fi
done
if runuser -u "$WORKER_USER" -- bwrap --unshare-all --share-net --die-with-parent --ro-bind / / --dev /dev --proc /proc /bin/true 2>/dev/null; then
  pass "$WORKER_USER can start a bwrap sandbox"
else
  fail "$WORKER_USER cannot start a bwrap sandbox: is the AppArmor profile for bwrap (/etc/apparmor.d/bwrap) loaded?"
fi

# Nothing outside its own folders may belong to the worker's user: it would
# let a compromised worker change what root runs. The Node tarball's files
# belong to uid 1000 or 1001 depending on the release, and 1001 is `worker` on
# this box: an unpacking that kept them made `worker` the owner of
# /usr/local/bin, ahead of /usr/bin on PATH.
# /tmp and /var/tmp are anyone's; Node's compile cache lives in /tmp.
owned=$(find / -xdev -user "$WORKER_USER" -not -path "/home/$WORKER_USER" -not -path "/home/$WORKER_USER/*" \
  -not -path "$WORK_DIR" -not -path "$WORK_DIR/*" -not -path '/tmp/*' -not -path '/var/tmp/*' -not -path '/proc/*' 2>/dev/null)
if [ -z "$owned" ]; then
  pass "$WORKER_USER owns nothing outside its home, $WORK_DIR and /tmp"
else
  fail "$WORKER_USER owns $(printf '%s\n' "$owned" | wc -l) paths outside its own folders, such as $(printf '%s\n' "$owned" | head -n3 | tr '\n' ' ')(install-box.sh gives Node's to root)"
fi

section "The egress rule"
ruleset=$(nft list table inet agent_egress 2>/dev/null)
if [ -z "$ruleset" ]; then
  fail "no nft table inet agent_egress: $WORKER_USER can reach the internet directly"
else
  owner="skuid ($uid|$WORKER_USER)"
  if printf '%s\n' "$ruleset" | grep -qE "$owner oif \"lo\" accept" &&
    printf '%s\n' "$ruleset" | grep -qE "$owner (counter packets [0-9]+ bytes [0-9]+ )?reject"; then
    pass "$WORKER_USER may open connections on loopback alone"
  else
    fail "the agent_egress table does not limit $WORKER_USER to loopback"
  fi
fi
for unit in agent-egress tinyproxy; do
  if systemctl is-enabled --quiet "$unit" && systemctl is-active --quiet "$unit"; then
    pass "$unit is enabled and active"
  else
    fail "$unit is $(systemctl is-enabled "$unit" 2>/dev/null)/$(systemctl is-active "$unit" 2>/dev/null)"
  fi
done

section "tinyproxy"
setting() { grep -E "^[[:space:]]*$1[[:space:]]" "$TINYPROXY_CONF" 2>/dev/null; }
proxy_port=${PROXY##*:}
if setting Port | grep -qw "$proxy_port" && setting Listen | grep -qw "127.0.0.1"; then
  pass "it listens on 127.0.0.1:$proxy_port"
else
  fail "it does not listen on 127.0.0.1:$proxy_port"
fi
for port in 443 "$TOKEN_PORT"; do
  if setting ConnectPort | grep -qw "$port"; then pass "it tunnels to port $port"; else fail "it has no 'ConnectPort $port'"; fi
done
if setting FilterDefaultDeny | grep -qiw yes; then pass "it refuses any host not on its list"; else fail "FilterDefaultDeny is not Yes: it lets every host through"; fi
filter=$(setting Filter | awk '{print $2}' | tr -d '"')
if [ -z "$filter" ] || [ ! -f "$filter" ]; then
  fail "its Filter file, '${filter:-unset}', is missing"
else
  for host in $ALLOWED_HOSTS; do
    if grep -qxF "$host" "$filter"; then pass "it allows $host"; else fail "its list in $filter lacks $host: re-run install-box.sh"; fi
  done
fi
for name in "${unknown_presets[@]}"; do
  fail "EGRESS_PRESETS names '$name', which is no preset (the presets are: ${!EGRESS_PRESET_HOSTS[*]}): install-box.sh refuses it"
done

section "The worker"
installed=$(grep -m1 '"version"' "$PKG_JSON" 2>/dev/null | sed 's/.*"version": *"\([^"]*\)".*/\1/')
# This run of the worker's log alone: what it said since systemd last started it.
run_log() { journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value "$UNIT")" 2>/dev/null; }
running_version=$(run_log | sed -n 's/.*worker \([0-9][0-9.]*\) listening.*/\1/p' | tail -n1)
# Whether the worker's unit starts it through current, read from its last
# ExecStart (a drop-in overrides it), as upgrade-box.sh decides it: current
# can outlive the layout, where a release from before it put its unit back.
exec_start=$(systemctl cat "$UNIT" 2>/dev/null | sed -n 's/^[[:space:]]*ExecStart=//p' | tail -n1 || true)
starts_current=
case " $exec_start " in *" $CURRENT/node_modules/@jeffwlawson/agent-workflows/dist/cli.js "*) starts_current=1 ;; esac
# What current points at: the version the worker runs after its next restart.
if [ -z "$starts_current" ]; then
  fail "the worker's unit does not start it through $CURRENT: the box has the single-prefix layout, or was moved back to a release from before the folder per version, and an upgrade's restart refuses it; re-run install-box.sh (or agent-box-ctl sync-box <version>) to move it to a folder per version"
elif [ ! -L "$CURRENT" ]; then
  fail "there is no $CURRENT, though the worker's unit starts it through there: re-run install-box.sh (or agent-box-ctl sync-box <version>)"
elif [ -z "$installed" ]; then
  fail "no package installed where $CURRENT points ($(readlink "$CURRENT"))"
elif [ "$installed" != "$running_version" ]; then
  fail "current points at $installed, but the worker last started ${running_version:-no} worker: restart it"
else
  pass "current points at, and the worker runs: $installed"
fi
echo "  INFO  worker version: ${running_version:-unknown} (check-unraid.sh prints the dispatcher's: they must match)"
if systemctl is-enabled --quiet "$UNIT" && systemctl is-active --quiet "$UNIT"; then
  pass "$UNIT is enabled and active"
else
  fail "$UNIT is $(systemctl is-enabled "$UNIT" 2>/dev/null)/$(systemctl is-active "$UNIT" 2>/dev/null)"
fi
if systemctl is-active --quiet agent-orchestrator 2>/dev/null; then
  fail "the prototype's agent-orchestrator is running: it holds the job door's port"
elif systemctl is-enabled --quiet agent-orchestrator 2>/dev/null; then
  warn "the prototype's agent-orchestrator is stopped but would start at boot"
fi
if [ ! -f "$ENV_FILE" ]; then
  fail "no settings file at $ENV_FILE"
else
  perms=$(stat -c '%a %U' "$ENV_FILE")
  if [ "$perms" = "600 root" ]; then pass "$ENV_FILE is root's alone (600)"; else fail "$ENV_FILE is '$perms', not '600 root'"; fi
  for name in $REQUIRED_SETTINGS; do
    if grep -q "^$name=." "$ENV_FILE"; then pass "it sets $name"; else fail "it does not set $name, or sets it empty"; fi
  done
  for name in WORKER_PROXY AGENT_SANDBOX_PROXY; do
    if grep -qx "$name=$PROXY" "$ENV_FILE"; then pass "$name is $PROXY"; else fail "$name is not $PROXY"; fi
  done
  if grep -qx "DISPATCHER_TOKEN_URL=http://$HOST_IP:$TOKEN_PORT/token" "$ENV_FILE"; then
    pass "it asks the token door at $HOST_IP:$TOKEN_PORT for tokens"
  else
    fail "DISPATCHER_TOKEN_URL is not http://$HOST_IP:$TOKEN_PORT/token"
  fi
  fingerprint=$(grep '^WORKER_SECRET=' "$ENV_FILE" | sha256sum | cut -c1-16)
  echo "  INFO  shared secret fingerprint: $fingerprint (check-unraid.sh prints its own: they must match)"
fi
perms=$(stat -c '%a %U' "$WORK_DIR" 2>/dev/null)
if [ "$perms" = "700 $WORKER_USER" ]; then pass "$WORK_DIR is $WORKER_USER's alone"; else fail "$WORK_DIR is '${perms:-missing}', not '700 $WORKER_USER'"; fi
# Free space on WORK_DIR's filesystem (#948): every run leaves a folder under
# WORK_DIR/runs, and a full disk fails each job at its first mkdir. A warning
# below 10 GB or 15% free, whichever is larger, and a failure below 2 GB.
read -r disk_size disk_free < <(df -Pk "$WORK_DIR" 2>/dev/null | awk 'NR == 2 {print $2, $4}')
clean_up="sudo find $WORK_DIR/runs -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +"
if ! [[ ${disk_size:-} =~ ^[0-9]+$ && ${disk_free:-} =~ ^[0-9]+$ ]]; then
  warn "the free space on $WORK_DIR's filesystem could not be read with df"
else
  free_gb=$((disk_free / 1024 / 1024))
  free_pct=$((disk_free * 100 / (disk_size > 0 ? disk_size : 1)))
  warn_kb=$((10 * 1024 * 1024))
  if [ $((disk_size * 15 / 100)) -gt "$warn_kb" ]; then warn_kb=$((disk_size * 15 / 100)); fi
  if [ "$disk_free" -lt $((2 * 1024 * 1024)) ]; then
    fail "$WORK_DIR's filesystem has $free_gb GB free ($free_pct%), below 2 GB: jobs fail at their first mkdir. The run folders in $WORK_DIR/runs fill it; delete old ones with: $clean_up"
  elif [ "$disk_free" -lt "$warn_kb" ]; then
    warn "$WORK_DIR's filesystem has $free_gb GB free ($free_pct%), below 10 GB or 15%, whichever is larger. The run folders in $WORK_DIR/runs fill it; delete old ones with: $clean_up"
  else
    pass "$WORK_DIR's filesystem has $free_gb GB free ($free_pct%)"
  fi
fi

section "The paths it uses"
code=$(status "http://$BOX_IP:$JOBS_PORT/health")
if [ "$code" = "200" ]; then pass "the job door answers 200"; else fail "the job door, $BOX_IP:$JOBS_PORT, answered $code"; fi
answer=$(as_worker_via_proxy "http://$HOST_IP:$TOKEN_PORT/health")
if [ "${answer#*/}" = "200" ]; then
  pass "$WORKER_USER reaches the dispatcher's token door through the proxy"
else
  fail "$WORKER_USER's request to the token door through the proxy came back '$answer' (CONNECT/HTTP): 403 is tinyproxy's list or ConnectPort, 500 is the dispatcher down, 000/000 a firewall dropping it on Unraid"
fi
answer=$(as_worker_via_proxy "https://api.github.com/")
# The tunnel opened and GitHub answered: any status is an answer from GitHub.
if [ "${answer%%/*}" = "200" ] && [ -n "${answer#*/}" ] && [ "${answer#*/}" != "000" ]; then
  pass "$WORKER_USER reaches GitHub through the proxy"
else
  fail "$WORKER_USER could not reach api.github.com through the proxy ('$answer')"
fi
answer=$(as_worker_via_proxy "https://example.com/")
if [ "${answer%%/*}" = "403" ]; then
  pass "the proxy refuses a host not on its list"
else
  fail "the proxy did not refuse example.com ('$answer'): its list is not being applied"
fi
code=$(runuser -u "$WORKER_USER" -- curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' --max-time 5 https://api.github.com/ 2>/dev/null || true)
if [ "$code" = "000" ]; then
  pass "$WORKER_USER cannot reach the internet except through the proxy"
else
  fail "$WORKER_USER reached api.github.com directly ($code): the egress rule is not holding"
fi

section "Jobs since the worker started"
# A count and where to read them, never the lines: log text is not this
# script's to print.
count=$(run_log | grep -ciE 'failed|refused|timed out' || true)
if [ "${count:-0}" -gt 0 ]; then
  warn "$count lines of the worker's log since it started mention a failure, refusal or time-out; read them with: journalctl -u $UNIT -b"
else
  pass "no failure, refusal or time-out in the worker's log since it started"
fi

printf '\n%d passed, %d warnings, %d failed\n' "$passed" "$warned" "$failed"
[ "$failed" -eq 0 ]
