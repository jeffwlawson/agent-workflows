---
status: accepted
date: 2026-11-28
---

# Coordinated, self-updating service upgrades with gated auto-update

[ADR 0011](./0011-the-service-install-is-for-others-too.md) unparked making the self-hosted service
installable by others, and [ADR 0012](./0012-the-box-is-the-version-a-repository-holds-configuration.md)
established that one box upgrade moves every served repository at once. Today an upgrade still asks
the operator to check GitHub by hand for a new version and its `Adopter-Action` trailers, copy
changed `deploy/unraid/*.sh` scripts onto the host, run `upgrade.sh <version>` with a box `sudo`
password prompt, and then run `fleet-check.sh` (and `install-box.sh` on `Per box:` changes) by hand.
This ADR records the target upgrade architecture, designed to work on Unraid today and on any other
Linux/Docker host adapter without rewrites.

## Decision

**Coordinated lockstep upgrades from a portable front door.** Introduce ADR 0011's host-adapter seam
now: a portable `deploy/agent-service.sh` front door, shared `lib.sh`, portable `deploy/box/`
scripts, and `deploy/host/unraid.sh`, keeping temporary compatibility shims in `deploy/unraid/`
until the migration finishes. The host coordinator continues to upgrade both machines in lockstep
around the worker's `/held` queue drain (worker restart first, then dispatcher), and runs
`fleet-check` automatically at the end (with `--no-fleet-check` to skip). `fleet-check` stays
strictly read-only (the dispatcher already converges labels and fleet defaults; everything else
requires human judgment or admin-only permissions), and `agent:setup-check` stays manual.

**Self-updating deploy bundle and cumulative release manifest.** `publish.yml` attaches two new
tokenless assets to every GitHub Release beside the npm tarball:

1. `agent-service-<version>.tgz` and its `.sha256`, carrying `deploy/` (kept out of the npm tarball
   by `ci.yml`'s guard), so upgrades update the host's deploy scripts in place and `--reexec` when
   changed—preserving host configuration, `known_hosts`, and keys.
2. `release-manifest.json`, generated offline from git history alongside `scripts/release-notes.ts`,
   mapping each release version to its scoped `Adopter-Action` entries (`Per box:`, `Per App:`,
   `Per repository:`, or unscoped).

Keep HTTPS + `.sha256` verification for now; track GitHub immutable releases and `actions/attest`
provenance (`docs/installability.md`, D3) as a separate follow-up enhancement.

**Portable version check in the package.** Add a read-only `check-update` subcommand to the
TypeScript CLI beside `fleet-check`, so any deployment (Unraid, Docker Compose, systemd) gets
consistent semver comparison, `--json` output, and multi-version `Adopter-Action` reporting in one
implementation. It discovers the latest tag via the tokenless `releases/latest` redirect (avoiding
GitHub's 60 req/hr unauthenticated REST API limit) and reads every `Adopter-Action` between the
installed version and `latest` from `release-manifest.json` in a single fetch. On hosts without
host-side Node (Unraid), `agent-service.sh check-update` runs it inside the dispatcher container (or
a throwaway `node:24-alpine` container when stopped).

**Passwordless box updates without a tarball-forgery hole.** Eliminate box SSH and `sudo` prompts
with a dedicated `BOX_SSH_KEY` and a root-owned, non-user-writable helper
(`/usr/local/sbin/agent-box-ctl`, `root:root`, mode `755`) granted `NOPASSWD` via a `visudo -c`
checked drop-in at `/etc/sudoers.d/agent-workflows-upgrade`. Rather than accepting tarballs or
scripts `scp`'d into `BOX_SSH_USER`'s writable home directory, `agent-box-ctl` reads
`PACKAGE_SOURCE` from a root-owned `/etc/agent-service/box.conf`, accepts only allowlisted
subcommands plus a strict semver argument (`install`, `restart`, `check`, `sync-box`, `runs`), and
downloads and `.sha256`-verifies the release tarball and `agent-service-<version>.tgz` directly over
HTTPS as root. On normal upgrades it also updates itself and the box scripts (`check-box.sh`,
`runs.sh`) from the verified bundle, keeping the installed copies when rolling back to a pre-bundle
release. New installs get this out of the box from `install-box.sh`; existing boxes get it on one
final `--sync-box` / `install-box.sh` run, with `upgrade` falling back to `sudo -S` on boxes that do
not have the helper yet. `install-box.sh` only requires `/dev/tty` when a secret is actually missing,
so `--sync-box` runs cleanly over SSH.

**Gated unattended auto-upgrade (Level 3), built incrementally.** Deliver in order: (1) release
bundle + manifest, (2) `check-update`, `upgrade latest`, and self-update, (3) `agent-box-ctl`
passwordless path + automatic `fleet-check`, (4) `--auto` mode and pluggable notifications. In
`--auto` mode (run from Unraid User Scripts, `systemd.timer`, or `cron`):

- **Hold and notify on any `Adopter-Action`**, including `Per box:` (never mutating OS packages,
  AppArmor, nftables, or `tinyproxy` unattended; manual runs get `--sync-box`).
- **Skip cleanly when the worker holds jobs** and retry on the next scheduled tick (interactive runs
  keep the `IDLE_WAIT_MINUTES` wait).
- **Auto-roll back and alert** if post-restart version, health, or shared-secret fingerprint checks
  fail; **keep and warn** if health checks pass but `fleet-check` reports repository findings.
- **Deduplicate notifications per version/event** in the dispatcher's state directory, routed
  through a pluggable `NOTIFY_CMD` hook in `agent-service.conf` that defaults to Unraid's
  `/usr/local/emhttp/webGui/scripts/notify` when present and stdout elsewhere.

## Cost

- **Two downloads per upgrade**: the host and box each fetch the ~3 MB tarball directly from GitHub
  rather than `scp`ing it across `agentnet`, trading negligible bandwidth for closing the
  `BOX_SSH_USER` → root privilege-escalation surface.
- **Git history is the manifest's source of truth**: a mistyped or forgotten `Adopter-Action`
  trailer on an already-tagged commit is fixed via a patch release or checked-in errata rather than
  by hand-editing the GitHub Release body.
- **Temporary compatibility shims** in `deploy/unraid/` add small maintenance surface until retired
  after cutover.
- **Automated rollback** assumes the previous release's tarball is still downloadable from GitHub
  Releases (already true for all post-tarball releases).

## Revisit when

- **An outside adopter completes an install and wants stronger supply-chain verification**: enable
  immutable releases and `actions/attest` verification (the deferred D3 enhancement).
- **A host's box cannot reach GitHub directly as root** (e.g., an air-gapped or strictly proxied
  box): add an attested/root-staged relay path rather than re-trusting user-writable `~`.
- **A second host adapter (`host/linux.sh`) lands**: retire the temporary `deploy/unraid/` shims
  once Unraid deployments are on `agent-service.sh`.

## Considered options

- **Independent container/box auto-updaters (Watchtower, Diun, systemd timer on the box alone).**
  Rejected: the worker rejects jobs from a mismatched dispatcher version with `409`, and its
  in-memory queue must drain via `/held` before restart. Independent updaters create version-skew
  outages and drop in-flight jobs.
- **`NOPASSWD` helper installing tarballs `scp`'d into `BOX_SSH_USER`'s home.** Rejected: a
  compromised `BOX_SSH_USER` could forge a `.tgz` and `.sha256` in `~` and escalate to root without
  a password.
- **OpenSSH `authorized_keys` forced-command key right now.** Deferred: tighter still if the key on
  `/boot` leaks, but `agent-box-ctl`'s strict subcommand interface leaves the door open to wrap it
  in `command="..."` later without changing the protocol.
- **Querying GitHub's REST API per tag during `check-update`.** Rejected: hits the 60 req/hr
  unauthenticated IP rate limit and needs multiple calls for multi-version jumps.
- **Auto-running `install-box.sh` unattended on `Per box:` actions.** Rejected: unattended root OS
  package/firewall/proxy changes carry more risk than waiting for a one-command manual `--sync-box`.
- **Adding a `fleet-check --fix` flag.** Rejected: labels and fleet defaults are already converged
  by the dispatcher; everything else `fleet-check` reports requires repo-specific human decisions or
  widening App permissions (`actions_variables: write`) across the admin-only `AGENT_SETUP` boundary.
