---
status: accepted
date: 2026-11-29
---

# Service status door and read-only web UI

The **service orchestrator** (`docs/deploying-the-service.md`) runs every workflow outside GitHub
Actions, so GitHub's Actions tab shows only skipped caller runs. Today, checking what is running,
what is queued, what phase a job is in, whether the Claude usage limit holds the agent lane, or
which items hit `SCAN_DISPATCH_LIMIT` requires running `agent-service.sh status` as root on Unraid
or `agent-box-ctl runs` on the agent box (`docs/run-visibility.md`). This ADR records the
architecture for a live, read-only web UI and JSON/SSE API serving that state.

## Decision

**A third HTTP listener—the status door—inside the dispatcher process.** The dispatcher opens an
optional, host-agnostic status door on `STATUS_HOST:STATUS_PORT` (default `127.0.0.1`, disabled when
`STATUS_PORT` is unset in `service/settings.ts`). It is strictly separate from the public **webhook
door** (published on Tailscale Funnel) and the internal **token door** (reachable from the agent
box on `agentnet`). Running it inside the dispatcher avoids a second container, a second secret, and
separate upgrade machinery, while per-request error boundaries and a strict cap on concurrent SSE
clients protect webhook intake and token minting.

**Strictly read-only by architecture (`GET`/`HEAD` only), with an explicit precondition for future
actions.** All API routes live under `/api/` (`GET /api/status`, `GET /api/events`) behind a single
read-only guard. The door binds loopback-only by default, emits no `Access-Control-Allow-Origin`
header, validates the `Host` header against loopback / `*.ts.net` (DNS-rebinding protection),
rejects `Sec-Fetch-Site: cross-site` on `/api/*`, and serves the UI with strict `Content-Security-Policy`
(`default-src 'self'; frame-ancestors 'none'`). All mutations remain on GitHub trigger labels and
`agent-service.sh`. If operator actions (pause, cancel, manual scan) are ever added later, they
**must** sit behind an explicit operator-identity authentication check (such as a verified
`Tailscale-User-Login` allowlist or bearer token) plus origin/CSRF validation—never loopback trust
alone.

**Host-agnostic package; Unraid turns it on by default via Tailscale Serve.** Following
[ADR 0011](./0011-the-service-install-is-for-others-too.md) and
[ADR 0013](./0013-coordinated-self-updating-service-upgrades.md), the package itself carries no
Tailscale or TLS coupling—it serves plain HTTP on loopback for whatever reverse proxy or tunnel the
host provides. Following the `STATE_FILE` precedent in `deploy/host/unraid/upgrade-unraid.sh`, the
Unraid host adapter enables `STATUS_PORT=8792` and `tailscale serve --bg --https=8792
http://127.0.0.1:8792` by default (opt-out via `STATUS_PORT=""` in `agent-service.conf`), keeping
it completely off Funnel (`:10000`) and Unraid's WebGUI (`:443` / `:8443`), and adds a Docker
`--health-cmd` to `dispatcher-container.sh`.

**Service live state only; item-centric UI with nested jobs and phase-level progress.**

1. **Zero extra GitHub API reads.** The status door reports strictly what the dispatcher and worker
   know—active lanes, worker queue, usage-limit hold, items at `SCAN_DISPATCH_LIMIT`, and recent
   finished runs—leaving `agent:blocked`, armed `agent:merge` PRs waiting on CI, and PRs waiting on
   a human on GitHub (the record).
2. **Item as the primary UI object.** Jobs are grouped into **items** using `branchIssue()`
   (`shared/record.ts`), matching the worker's `itemsOf()` grouping: an issue and its loop-opened
   PR (`agent/issue-<n>-…` or `agent/prd-<parent>-…`) form one item (`#15 → PR #42`), while a
   standalone PR created without a loop issue (e.g. a human- or agent-opened PR on another branch
   entering `agent:review`) is its own first-class item (`PR #88`). A compact two-slot **Active
   Lanes** strip sits above the item list so the worker's physical agent/light slots and hand-off
   waits stay visible at a glance. Issue and PR **titles** are included for multi-repo readability
   (already present in webhook and scan payloads, costing zero extra GitHub API calls); bodies,
   comments, diffs, and raw logs remain strictly excluded.
3. **Hybrid worker-to-dispatcher telemetry.** The worker's `POST /held` answer is extended
   additively (keeping `status.sh` and `upgrade.sh` compatible) with `version`, `startedAt`,
   `heldUntil`, a dynamic `lanes` array (`{ name, capacity, active, paused }`, so future
   multi-session concurrency works without UI changes), and per-job `lane`, `state`, `queuedAt`,
   `startedAt`, `deadline`, `blockedByItem`, active `phase: { name, startedAt }`, and
   `completedPhases`. The dispatcher's status reader polls
   `/held` **without `instance`**, guaranteeing it never drops queued jobs. When a job finishes, the
   worker sends a best-effort signed `POST /ended` to the dispatcher's token door (beside `/started`)
   carrying the job's outcome (`ok`, `failed`, or `skipped` for silent issue-shape defers and
   `merge:gate` waits) and brief redacted phases. The dispatcher keeps a bounded in-memory ring
   buffer (50 recent runs, leaving `STATE_FILE` at `version: 1`) and prunes the finished job from its
   `jobs` map immediately. `skipped` jobs are hidden behind a toggle by default.
4. **Live browser transport & zero-dependency frontend.** The UI is static HTML, CSS, and vanilla
   ESM JS in `service/ui/` (copied into `dist/service/ui/` by `scripts/copy-assets.ts`), adding zero
   npm runtime dependencies and zero extra build toolchains. Browsers subscribe to `GET /api/events`
   (SSE, with immediate header flush for Tailscale Serve and 20s keepalives); the dispatcher runs
   one shared 3-second `/held` poll only while at least one SSE client is connected, pushes
   immediately on dispatch/`/started`/`/ended`, and falls back to `GET /api/status`. When the worker
   is unreachable, the UI states so plainly instead of showing stale `STATE_FILE` entries as live;
   when the dispatcher stops, open tabs detect the dropped SSE stream and flag the data as stale.
5. **Extensible seam for Level 2/3 telemetry.** Keeping `job.id` as the stable identifier across
   active, queued, and recent views (including `#job-<id>` URL anchors matching `serviceRunUrl`) and
   keeping `phase` structured allows future live runner activity (Level 2) or redacted log viewing
   (Level 3) under `GET /api/jobs/:id/...` without breaking existing contracts.

## Cost

- **Shared process with the GitHub App key:** A bug or resource leak in the status door shares the
  dispatcher's Node process, mitigated by read-only handlers, loopback binding, SSE client caps, and
  `try/catch` isolation.
- **In-memory recent history:** Restarting or upgrading the dispatcher clears the 50-run history and
  therefore shortens an item's visible job trail to runs seen since the last start.
- **Dies with the dispatcher:** A status page hosted in the dispatcher cannot alert you when the
  dispatcher or Unraid host is down; off-box outage alarms remain a separate heartbeat concern.
- **Lockstep wire fields:** Additive fields on `/held` and the new `/ended` route assume dispatcher
  and worker run the same release (already enforced by `jobDoor`'s `409` check, ADR 0012).

## Revisit when

- **Restart-surviving history is needed:** Persist recent runs in a separate `/state/recent-runs.json`
  file (keeping `STATE_FILE` v1 compatible with `status.sh`) or seed from `WORK_DIR/runs/` summaries.
- **Operator actions (pause, cancel, manual scan) are added:** Introduce explicit operator
  authentication (e.g. `Tailscale-User-Login` allowlist or bearer token) and CSRF checks before
  adding any mutating route.
- **Live runner activity or log viewing is needed:** Add live token redaction on runner logs and a
  signed on-demand worker endpoint wired behind `GET /api/jobs/:id/...`.
- **The UI outgrows vanilla JS:** Swap the frontend behind `/api/status` and `/api/events` without
  changing the backend contract.
- **Multi-worker or multi-session execution lands:** Generalise the two-slot Active Lanes strip to
  dynamic worker/lane slots from the same `/api/status` shape.

## Considered options

- **Separate companion UI container.** Rejected for now: isolates SSE connections from the App key,
  but adds a second container, a second shared secret, and extra deploy/upgrade coordination for a
  tailnet-only read-only view.
- **Fleet-wide GitHub board (polling `agent:blocked` and armed PRs).** Rejected for now: adds GitHub
  API rate-limit coupling and caching complexity for state GitHub already displays; the urgent gap
  is live service state GitHub cannot see.
- **Pure worker push (`POST /event` on every phase change) instead of enriched `/held`.** Rejected:
  if the dispatcher restarts mid-job or drops a push, its shadow state drifts from the worker until
  `/held` reconciles it anyway.
- **Flat job-only UI without item grouping.** Rejected: scatters a single issue→PR→review→fix→merge
  journey across many unrelated rows and amplifies deferred-gate and `merge:gate` wait noise.
- **Compiled SPA framework (React/Preact + Vite) in the package.** Rejected for now: adds build
  pipeline and dependency maintenance for a focused single-page status view; the clean `/api/*` seam
  preserves the option to adopt one later.
- **Exposing status routes on the webhook door or coupling to Tailscale in Node.** Rejected: the
  webhook door is public via Tailscale Funnel, and Tailscale coupling in the package would violate
  ADR 0011's host-agnostic contract.
