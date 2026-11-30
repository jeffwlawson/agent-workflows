# Deploying the service on Unraid

The scripts behind the worked example in
[docs/deploying-the-service.md](../../docs/deploying-the-service.md#a-worked-example-the-maintainers-unraid-server):
the dispatcher in a container on Unraid, the worker in a VM on it. They support that one setup, an
Unraid host plus a VM, and no other.

They are laid out as ADR 0011's host-adapter seam (ADR 0013), and kept on Unraid as this tree is,
in `/boot/config/agent-service/`:

| Path | Is |
|---|---|
| `agent-service.sh` | the front door: `agent-service.sh <subcommand>`, below. It reads `agent-service.conf` beside it, picks the host adapter `HOST_ADAPTER` names (unraid on an Unraid server, where it is unset) and hands it the subcommand. An unknown subcommand, or none, prints the usage and exits 2 |
| `lib.sh` | the helpers the host's scripts share: the conf, a semver check, the https download and the `.sha256` check, and `notify`, `NOTIFY_CMD` with each event told once. Read with `.`, never run |
| `host/unraid.sh`, `host/unraid/` | the Unraid adapter and its scripts: the dispatcher's container, agentnet and its firewall, the VM, the Funnel, and `/boot`'s key copy and `known_hosts` |
| `box/` | the box's scripts, portable: `install-box.sh` installs `agent-box-ctl`, the box's control helper, and the scripts it runs, root's, with their settings in `/etc/agent-service/box.conf`; on a box from before it, an upgrade copies them to the box's home, each run there alone with the conf beside it |
| `unraid/` | compatibility shims at the old script names, each forwarding its arguments to the new layout, so a command or User Script that names one keeps working. Each finds the tree's top beside it or above it, so they work copied up beside `agent-service.sh` too. Retired once Unraid deployments are on `agent-service.sh` |

To move a deployment kept the old way, every script flat in `/boot/config/agent-service/`, onto
this layout: copy the release's `deploy/` tree (its deploy bundle, `agent-service-<version>.tgz`,
holds it) into `/boot/config/agent-service/`, leaving `agent-service.conf` and `known_hosts` where
they are, and copy `unraid/*.sh` up beside `agent-service.sh`, over the old scripts of the same
names, so a command or User Script that names one keeps working.

| Command | Old name (a shim) | Runs on | Does |
|---|---|---|---|
| `agent-service.sh install <version>` | `install-unraid.sh <version>` | Unraid, as root | agentnet and its reservation, the firewall User Script, the dispatcher's settings, package, writable `state/` folder (its `STATE_FILE`) and container with its Docker health check, the Funnel, and the status door: `STATUS_PORT` in `service.env` and Tailscale Serve publishing it to the tailnet alone (`SERVE_PORT`), unless `agent-service.conf` sets `STATUS_PORT=""` |
| `box/install-box.sh <version>` | | the box, as root | bubblewrap and its AppArmor profile, Node, tinyproxy, the egress rule, the `worker` user, the package and the worker's unit, and the control helper: `/usr/local/sbin/agent-box-ctl` and the scripts it runs in `/usr/local/lib/agent-service`, root's, mode 755, `/etc/agent-service/box.conf`, root's, mode 644, and, where `BOX_SSH_USER` is set, the `sudo` rule giving that account the helper alone with no password, `/etc/sudoers.d/agent-workflows-upgrade`, checked with `visudo -c` first. It asks for a secret only where the worker's settings lack it, so with both there it needs no terminal |
| `agent-box-ctl install\|restart\|sync-box <version>`, `agent-box-ctl check`, `agent-box-ctl runs [<count>\|<job-id>]` | | the box, `sudo` with no password | the control helper an upgrade runs on the box: it refuses any other argument with exit 2 before doing anything, reads the repository from `box.conf`, and downloads and checks the release's tarball and deploy bundle itself, over https. `install` updates the helper and the box's scripts from the bundle (a release from before it keeps them) and installs the package; `restart` restarts the worker onto it; `sync-box` runs the bundle's `install-box.sh`; `check` and `runs` are `check-box.sh` and `runs.sh` |
| `agent-service.sh upgrade [--now] [--sync-box] [--no-fleet-check] latest\|<version>` | `upgrade.sh …`, the same | Unraid, as root | both machines at another version, or at the latest release (`latest`, which `check-update` names; where both run it already, it checks them and restarts nothing): first updates this deploy tree from the release's verified deploy bundle and starts again on it, once, keeping `agent-service.conf`, `known_hosts` and the key (a release from before the bundle keeps the scripts here); then downloads the release's tarball and, where the box has its control helper, has the box download it too (or else copies it to the box), installs on both, waits up to `IDLE_WAIT_MINUTES` (90) for the worker to hold no job, restarts the worker then the dispatcher, runs both checks and compares them, and, where they match, runs `fleet-check` and ends with its exit code. `--now` restarts without waiting, dropping what the worker holds; `--sync-box` restarts the worker by the box's whole install at the version, a `Per box:` action's step; `--no-fleet-check` skips the fleet check |
| `agent-service.sh upgrade --auto [--no-fleet-check]` | `upgrade.sh --auto …`, the same | Unraid, as root, on a schedule | the upgrade to `latest` with nobody at it (#862): asks for no password (ssh in batch mode; a box without `agent-box-ctl` is refused with an alert). Up to date, it exits 0 and prints nothing; where any `Adopter-Action` is pending, of any scope, it changes nothing and warns once; where the worker holds a job, before the install or once it is done, it changes nothing (installing the version before again, restarting neither) and exits 0 without waiting; where a step fails once a package is installed, it rolls both back to the version before (before a restart, by installing it again and restarting neither), alerts and exits 1, and later runs leave that version alone; where both match, it runs `fleet-check`, telling `normal` where it passes, or else a `warning`, keeping the upgrade. It tells `NOTIFY_CMD` (severity, subject, body), or else Unraid's `notify` script, or else stdout, each event once, as remembered in `STATE_DIR/agent-service-notified` |
| `host/unraid/upgrade-unraid.sh [--install \| --restart] <version> [<tarball>]` / `box/upgrade-box.sh …` | `upgrade-unraid.sh …` | each machine | the halves of the upgrade: install a tarball they are handed, restart (on Unraid, recreating a dispatcher container that has drifted), then the check. Run alone, to recover or roll back one machine, they do all three; `--install` and `--restart` do one phase each, as the upgrade calls them |
| `host/unraid/dispatcher-container.sh` | | read by the install, `upgrade-unraid.sh` and the adapter | not run on its own: the dispatcher's container as the install makes it, its drift check and its create step, shared so an upgrade recreates a container that differs (one made before the state file, with no `/state` mount, among them) rather than restarting it. The container carries a Docker health check (`wget` of the webhook door's `/health`, every 30s), so Unraid's Docker tab shows whether it answers, and one without it drifts. Where `service.env` has no `STATE_FILE`, the upgrade adds the install's line and makes `state/`; where the status door is on and it has no `STATUS_PORT`, or another one, it writes `agent-service.conf`'s (`STATUS_PORT=8792` by default); it publishes the door with Tailscale Serve as the install does, leaving the Funnel alone, and asks for nothing |
| `agent-service.sh check` / `box/check-box.sh` | `check-unraid.sh` | each machine | read-only checks; each prints a fingerprint of the shared secret, which must match the other's. On Unraid, with the status door on, it also asks `http://127.0.0.1:$STATUS_PORT/health` for `200` and reads `tailscale serve status` for `:$SERVE_PORT` proxied to it, off the Funnel; with `STATUS_PORT=""` it skips both |
| `agent-service.sh check-update [--json]` | | Unraid, as root | the installed version against the latest GitHub Release, with every `Adopter-Action` since, read-only and tokenless: the package's `check-update` (#857), run in the dispatcher's container while it runs, or else in a throwaway container of its image with the installed package mounted read-only and no settings in it. No secret is printed or put on a command line; its output and exit code are the subcommand's |
| `box/runs.sh [<count>] [<job-id>]` | | the box, as root | the run index, read-only: the most recent runs under `WORK_DIR/runs` (20 by default), newest first, each with its start, job id, workflow, repository and number, how each phase ended, and duration; given a job id, that run's directory and phases in full. The id is the one the service's "Workflow run" link ends with, `https://github.com/apps/<slug>#job-<id>`. It reads only each run's `summary.json`, so it prints no log text and no token. On a box with the control helper it is `sudo agent-box-ctl runs`, and the upgrade copies nothing to the box's home, so a `~/runs.sh` there is stale; on a box from before the helper the upgrade copies it to the box's home where it is in `box/` |
| `agent-service.sh status [<count>]` | `status.sh [<count>]` | Unraid, as root | what the loop is running now, read-only: the dispatcher container's state, whether the worker answers and the jobs it holds in the order they arrived (asked at its held door from inside the container, naming no instance, so it drops nothing), and the jobs and the items at `SCAN_DISPATCH_LIMIT` that the dispatcher's state file records (20 of each by default). It prints a line for each part it cannot reach, so it still answers with the dispatcher stopped. It changes nothing and prints no secret |
| `agent-service.sh fleet-check` | `fleet-check.sh` | Unraid, as root | `doctor` for every repository the service serves, read-only (#825): runs the package's `fleet-check` in the dispatcher's container, with the settings already set there, so no secret is printed or put on a command line, and prints a line per repository, `ok` or its counts of errors and warnings with the findings below, "not on the service", or why it could not be read. Takes no argument. Exits 0 where every repository was read and none has an error, 1 otherwise. An upgrade runs it at its end, unless given `--no-fleet-check` |

Each is safe to run again. Settings that differ from the scripts' defaults go in
`agent-service.conf` beside `agent-service.sh`: copy [`agent-service.conf.example`](../agent-service.conf.example).

No script asks for a token to install the package. An install at a version that is not installed
downloads that release's tarball and its `.sha256` from the repository `PACKAGE_SOURCE` names,
checks the digest and installs the tarball; a download that fails, or a digest that does not
match, stops it with the URL named and the installed package as it was. An upgrade is one command
on Unraid:

```bash
bash /boot/config/agent-service/agent-service.sh upgrade latest
```

or `upgrade <version>`, to name one, a rollback among them. Copy the deploy tree onto the host once:
from then on each upgrade updates it from the release's deploy bundle. The first upgrade after that
copy names its version, as `upgrade --sync-box <version>` (*Moving an existing box onto the control
helper*, in [`docs/deploying-the-service.md`](../../docs/deploying-the-service.md)): `latest` is
asked of the dispatcher's installed package, and one from before the update check (v0.9.20 or
older) cannot answer it. The shim,
`bash /boot/config/agent-service/upgrade.sh latest`, still runs it, where the shims are copied up
beside `agent-service.sh`.

It needs, in `agent-service.conf`:

- **`PACKAGE_SOURCE`**, the `<owner>/<repo>` the package is released from, unless the installed
  package's `repository` field names a github.com one. The repository must be public: its
  Release assets are what is downloaded, with no token. `install-unraid.sh` and `install-box.sh`
  need it set wherever the package is not at the version they are run at, so put a copy of the
  conf beside `install-box.sh` on the box too.
- **`BOX_SSH_USER`**, the box's admin account, which may `sudo`, and **`BOX_IP`**, set even where
  it is the default. `BOX_SSH_KEY` names the key where ssh's default is not it.

On the box's password: where the box has its control helper (`install-box.sh` installs it, and
gives `BOX_SSH_USER` it alone with no password), an upgrade asks for nothing and copies nothing to
the box, which downloads and checks the release itself. On a box from before it, the upgrade says
so in one line and asks for the `sudo` password as below; run
`bash /boot/config/agent-service/agent-service.sh upgrade --sync-box <version>` once, from a
terminal, to install it. With the worker's secrets already on the box, `install-box.sh` asks for
neither, so `--sync-box` needs no terminal of its own. The box's settings (`BOX_EXTRA_PACKAGES`,
`EGRESS_PRESETS`, `EGRESS_EXTRA_HOSTS` and the rest) are then kept in the box's
`/etc/agent-service/box.conf`, root's: change one there, with `sudo`, then run `--sync-box`.

On ssh, on a box without the helper: Unraid's root `~/.ssh` cannot be written, so the upgrade keeps the box's host key in
`known_hosts` beside the conf, recording it at the first connect and refusing a changed one after
(`StrictHostKeyChecking=accept-new`). A run asks for the box's ssh password once (not at all with
a key) and for its `sudo` password once: it opens one ssh connection, in a private directory under
the system temp directory, that every later ssh and scp shares, and hands the `sudo` password to
each `sudo` on the box on its stdin, never on a command line, in output or in a file. Run it from a
terminal, which the password is read from; without one, a `sudo` on the box that wants a password
fails and says so. Where `BOX_SSH_KEY` is set, the run uses a mode 600 copy of the key in that
private directory, since a key on `/boot` may be open to others, and removes it at the end. Where
the shared connection cannot be opened, each step connects on its own and ssh may ask again. The
commands a stopped step prints for you to paste use `ssh -t` and the original key.

On the worker's queue: it is in memory, so restarting the worker drops every job it holds, and a
running one starts again from the beginning. So after both installs, and before either restart,
`upgrade.sh` asks the worker's held door which jobs it holds, from inside the dispatcher's
container, signed with the `WORKER_SECRET` already set there, so the secret is never printed or
put on a command line. The question is a read only: it names no dispatcher instance, so the worker
drops nothing for it. While the worker holds a job the script waits, printing the jobs (workflow,
repository and number), a line when they change, and a line every five minutes. It waits up to
`IDLE_WAIT_MINUTES` (90 by default); past that, or where the worker cannot be asked (unreachable,
a refused signature, an answer that is not a list of jobs), it stops with both machines installed
and neither restarted, and names the ways on: run it again later, or with `--now`, which restarts
without asking. A worker from a release before the held door answers `404`: the script says it
cannot tell, and goes on as it did before. One window stays open: a webhook that lands between the
worker's empty answer and its restart queues a job the restart drops, and the dispatcher's scan
dispatches it again.

To upgrade on a schedule, once a manual `upgrade latest` asks for nothing, add an Unraid User
Script running `bash /boot/config/agent-service/agent-service.sh upgrade --auto` (see *Upgrading on
a schedule* in the deployment guide). Set `NOTIFY_CMD` in `agent-service.conf` to send its
notifications elsewhere than Unraid's own.

What these scripts support, and what they do not yet:

- **Unraid** for the dispatcher, with the User Scripts plugin and Tailscale for the Funnel and
  for the status door's Serve.

**The status door** (ADR 0014) is on by default here, though the package leaves it off: the
install and each upgrade set `STATUS_PORT=8792` and publish it with `tailscale serve --bg
--https=8792 http://127.0.0.1:8792`, to the tailnet alone, so the Priority Board is at
`https://<this server's Tailscale name>:8792` from any machine on the tailnet. The Funnel stays
the webhook door's alone, on `FUNNEL_PORT`. `STATUS_PORT` and `SERVE_PORT` in `agent-service.conf`
move it; `STATUS_PORT=""` turns it off (see [`agent-service.conf.example`](../agent-service.conf.example)
for undoing it on a server where it was on).
- **Ubuntu 24.04 on x64** for the box. The VM itself is made by hand in Unraid's VM form.
- **Releases that carry their tarball**: a release published before its tarball was attached to
  it can be neither installed nor rolled back to by these scripts.
- **One worker.**

These files are not part of the published package.
