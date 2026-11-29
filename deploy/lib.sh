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
