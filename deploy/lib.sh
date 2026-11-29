# shellcheck shell=bash
# lib.sh: the helpers the service host's scripts share (ADR 0011, ADR 0013):
# agent-service.sh, the host adapters in host/, and the scripts of each. Not
# run on its own: each reads it with `.`, from wherever the release's deploy
# tree sits on the host, and it finds the rest of the tree from its own place.
#
# The box's scripts (box/) do not read it: each is copied alone to the box,
# with the conf beside it, so they keep their helpers to themselves.

# The deploy tree's top: where agent-service.sh, this file and the operator's
# agent-service.conf are, with host/ and box/ below it.
AGENT_SERVICE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# Settings that differ from the scripts' defaults (agent-service.conf.example
# lists them), read as shell. Its known_hosts sits beside it.
AGENT_SERVICE_CONF=$AGENT_SERVICE_DIR/agent-service.conf

# Reads agent-service.conf where there is one. Its settings outrank the
# environment's, as they always have.
load_conf() {
  # shellcheck source=/dev/null
  if [ -f "$AGENT_SERVICE_CONF" ]; then . "$AGENT_SERVICE_CONF"; fi
}

# True where $1 is a release's version, <major>.<minor>.<patch> and no more.
is_semver() { [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; }

# download <file> <url>: https only, redirects too, so a .sha256 fetched the
# same way comes over the same kind of connection as what it checks.
download() { curl -fsSL --proto '=https' --proto-redir '=https' -o "$1" "$2"; }

# digest_matches <dir> <file>: true where <dir>/<file>.sha256 names <file> and
# its digest is <file>'s. The name is checked first: sha256sum -c checks
# whatever file the line names.
digest_matches() {
  local dir=$1 file=$2 named
  read -r _ named <"$dir/$file.sha256" || true
  [ "${named#\*}" = "$file" ] && (cd "$dir" && sha256sum -c --quiet "$file.sha256")
}

# fetch <file> <url>: download's https only, but printing the answer's HTTP
# status rather than failing on it, so a caller can tell an asset the release
# does not carry (404) from a download that failed (000 where nothing answered).
fetch() { curl -sSL --proto '=https' --proto-redir '=https' -o "$1" -w '%{http_code}' "$2" || true; }

# update_deploy_tree <dir> <url> <bundle>: brings this deploy tree to a
# release's deploy bundle (ADR 0013), <bundle> at <url> with its .sha256 beside
# it, downloaded, checked and unpacked in <dir> before any script is touched.
# Only the files the bundle holds are written, each to a new file beside its
# place and renamed onto it, so a script running now keeps reading the copy it
# started with. agent-service.conf, known_hosts and BOX_SSH_KEY are never
# written, whatever the bundle holds, and nothing is removed. Returns:
#   0  scripts were updated: the caller runs the new ones
#   1  nothing to update: the release predates the bundle (404), or its
#      scripts are these already
#   2  it could not be downloaded, checked or written; the reason is on stderr
update_deploy_tree() {
  local dir=$1 url=$2 bundle=$3 code listed file rel dest
  local changed=()
  code=$(fetch "$dir/$bundle" "$url")
  if [ "$code" = 404 ]; then
    echo "The release has no $bundle: it predates the deploy bundle, so this host's deploy scripts are kept as they are."
    return 1
  fi
  if [ "$code" != 200 ] || ! download "$dir/$bundle.sha256" "$url.sha256"; then
    echo "Could not download $url and its .sha256 (it answered ${code:-nothing})." >&2
    return 2
  fi
  if ! digest_matches "$dir" "$bundle"; then
    echo "The downloaded $bundle does not match its .sha256." >&2
    return 2
  fi
  # Every entry is under deploy/, and none climbs out of it.
  if ! listed=$(tar -tzf "$dir/$bundle") || grep -qvE '^deploy(/|$)' <<<"$listed" || grep -qE '(^|/)\.\.(/|$)' <<<"$listed"; then
    echo "$bundle holds something other than a deploy/ tree, so none of it was used." >&2
    return 2
  fi
  mkdir "$dir/bundle"
  if ! tar -xzf "$dir/$bundle" -C "$dir/bundle" --no-same-owner || [ ! -f "$dir/bundle/deploy/agent-service.sh" ]; then
    echo "$bundle could not be unpacked, or holds no deploy/agent-service.sh, so none of it was used." >&2
    return 2
  fi
  while IFS= read -r -d '' file; do
    rel=${file#"$dir/bundle/deploy/"}
    dest=$AGENT_SERVICE_DIR/$rel
    case "$dest" in "$AGENT_SERVICE_CONF" | "$AGENT_SERVICE_DIR/known_hosts" | "${BOX_SSH_KEY:-/}") continue ;; esac
    if ! cmp -s "$file" "$dest"; then changed+=("$rel"); fi
  done < <(find "$dir/bundle/deploy" -type f -print0 | sort -z)
  if [ ${#changed[@]} -eq 0 ]; then
    echo "The deploy scripts in $bundle are this host's already."
    return 1
  fi
  for rel in "${changed[@]}"; do
    dest=$AGENT_SERVICE_DIR/$rel
    if ! mkdir -p "$(dirname "$dest")" || ! cp "$dir/bundle/deploy/$rel" "$dest.new" || ! mv -f "$dest.new" "$dest"; then
      rm -f "$dest.new"
      echo "Could not write $dest from $bundle, so the deploy tree may be partly updated: copy the release's deploy tree to $AGENT_SERVICE_DIR by hand." >&2
      return 2
    fi
  done
  echo "Updated ${#changed[@]} deploy script(s) from $bundle: ${changed[*]}."
  return 0
}

# notify <severity> <event> <id> <subject> <body>: tells the operator, once
# (ADR 0013). <severity> is normal, warning or alert. NOTIFY_CMD, where
# agent-service.conf sets it, names the command that is told: it is run with
# <severity>, <subject> and <body> as its three arguments and nothing on its
# stdin. Unset, the host adapter's notify_default is, where the script running
# defines one, and stdout otherwise.
#
# NOTIFY_STATE names the file that remembers what was told, one "<event> <id>"
# line for each kind of event, so a later run telling the same event of the
# same <id> (a version, mostly) tells nothing, and one telling another <id>
# replaces the line. Unset, or where its folder is not there, every run tells.
# A notification that could not be sent is not remembered, so the next run
# tries again. Nothing told may hold a secret: the caller's text is all of it.
notify() {
  local severity=$1 event=$2 id=$3 subject=$4 body=$5 code=0
  if notified "$event" "$id"; then
    echo "Already notified of this, so not again: $subject"
    return 0
  fi
  if [ -n "${NOTIFY_CMD:-}" ]; then
    "$NOTIFY_CMD" "$severity" "$subject" "$body" </dev/null || code=$?
  elif declare -F notify_default >/dev/null; then
    notify_default "$severity" "$subject" "$body" </dev/null || code=$?
  else
    printf '[%s] %s\n%s\n' "$severity" "$subject" "$body"
  fi
  if [ "$code" -ne 0 ]; then
    local by=${NOTIFY_CMD:-"the host's notifier"}
    echo "The notification could not be sent ($by ended with $code), so the next run tries again: $subject" >&2
    return 1
  fi
  notify_forget "$event"
  if [ -n "${NOTIFY_STATE:-}" ]; then
    if [ -d "$(dirname "$NOTIFY_STATE")" ]; then
      echo "$event $id" >>"$NOTIFY_STATE"
    else
      echo "There is no $(dirname "$NOTIFY_STATE") to remember the notification in, so the next run may send it again." >&2
    fi
  fi
}

# notify_forget <event>: forgets what was told of <event>, so the next one is
# told whatever its id.
notify_forget() {
  local kept
  if [ -z "${NOTIFY_STATE:-}" ] || [ ! -f "$NOTIFY_STATE" ]; then return 0; fi
  kept=$(grep -v -- "^$1 " "$NOTIFY_STATE" || true)
  if [ -z "$kept" ]; then rm -f "$NOTIFY_STATE"; else printf '%s\n' "$kept" >"$NOTIFY_STATE.new" && mv -f "$NOTIFY_STATE.new" "$NOTIFY_STATE"; fi
}

# notified <event> <id>: true where notify has told <event> of <id> already.
notified() { [ -n "${NOTIFY_STATE:-}" ] && [ -f "$NOTIFY_STATE" ] && grep -qxF -- "$1 $2" "$NOTIFY_STATE"; }
