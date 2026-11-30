/**
 * **The Priority Board's view-model** (#884, ADR 0014): the status snapshot
 * (`GET /api/status`, `GET /api/events`) turned into what the board draws,
 * with no DOM and no clock of its own, so the browser and the tests read it
 * alike. Plain ESM JavaScript, served as is by the status door and copied into
 * `dist/` beside it: the browser runs no build. `view.d.ts` is its contract
 * for the TypeScript that tests it.
 *
 * Jobs are grouped into **items** as the worker groups them: an issue and the
 * pull request a loop opened for it are one item (`#15 → PR #42`), read off
 * the pull request's branch (`branchIssue`), and a pull request on any other
 * branch is an item of its own (`PR #88`).
 */

/** `shared/record.ts`'s branch prefixes, which `branchIssue` reads. */
const PRD_BRANCH_PREFIX = "agent/prd-";
const ISSUE_BRANCH_PREFIX = "agent/issue-";

/**
 * The issue a loop branch is built for, read off its name, as
 * `shared/record.ts`'s `branchIssue` reads it: the parent of
 * `agent/prd-<parent>-<slug>`, or the issue of `agent/issue-<n>-<slug>`.
 * Undefined for any other branch.
 */
export const branchIssue = (branch) => {
  for (const prefix of [PRD_BRANCH_PREFIX, ISSUE_BRANCH_PREFIX]) {
    if (!branch.startsWith(prefix)) continue;
    const digits = /^([1-9][0-9]*)-/.exec(branch.slice(prefix.length))?.[1];
    return digits === undefined ? undefined : Number(digits);
  }
  return undefined;
};

/** The workflows whose `number` is an issue's; every other one's is a pull request's. */
const ISSUE_WORKFLOWS = new Set(["implement", "implement-prd", "setup-check"]);

/** The labels a scan dispatches on an issue; every other one is on a pull request. */
const ISSUE_LABELS = new Set(["agent:implement", "agent:setup-check"]);

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;

/**
 * An item's page on GitHub, `https://github.com/<repo>/issues/<n>` or
 * `/pull/<n>`, or undefined where `repo` is not `owner/name` or `n` is not a
 * positive whole number: a link is built only from what cannot leave GitHub.
 */
export const githubUrl = (repo, kind, number) => {
  if (typeof repo !== "string" || !REPO.test(repo) || repo.endsWith("/.") || repo.endsWith("/..")) return undefined;
  if (!Number.isInteger(number) || number < 1) return undefined;
  return `https://github.com/${repo}/${kind === "issue" ? "issues" : "pull"}/${number}`;
};

/** A duration as a person reads it at a glance: `42s`, `3m 05s`, `1h 02m`. */
export const formatDuration = (ms) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const two = (n) => String(n).padStart(2, "0");
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${two(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${two(minutes % 60)}m`;
};

/** A lane's name as a pill reads it, from the worker's own lanes: `Agent lane`, `Light lane`. */
export const laneLabel = (name, lanes) => {
  const lane = lanes.find((each) => each.name === name);
  if (lane !== undefined) return `${lane.label} lane`;
  if (name === "hand-off") return "Hand-off";
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} lane`;
};

/**
 * The worker's lanes as the board's **Working now** heading reads them, one
 * entry per lane the worker reports, however many: `Agent lane 1/1`, and
 * whether the lane is paused.
 */
export const laneSummaries = (lanes) =>
  lanes.map((lane) => ({
    name: lane.name,
    text: `${lane.label} lane ${lane.active}/${lane.capacity}${lane.paused ? " · paused" : ""}`,
    paused: lane.paused,
  }));

/**
 * The lanes a usage-limit hold has stopped, by name: each lane the worker
 * says is paused, or the agent lane where it reports a hold (`heldUntil`) on
 * no lane by name.
 */
const pausedLanes = (worker) => {
  if (!worker.reachable) return new Set();
  const paused = new Set(worker.lanes.filter((lane) => lane.paused).map((lane) => lane.name));
  if (paused.size === 0 && worker.heldUntil !== null) paused.add("agent");
  return paused;
};

/**
 * The top bar's pill: `Disconnected` where the browser has lost the event
 * stream, `Connecting` where it is open but no snapshot has come yet (the
 * door's first one can wait on a worker that does not answer), `Worker
 * unreachable` where the dispatcher has lost the worker, `Agent lane paused`
 * while a lane is held, `Online` otherwise.
 */
export const connectionPill = (snapshot, connected) => {
  if (!connected) return { state: "disconnected", text: "Disconnected" };
  if (snapshot === undefined) return { state: "connecting", text: "Connecting" };
  if (!snapshot.worker.reachable) return { state: "unreachable", text: "Worker unreachable" };
  const paused = [...pausedLanes(snapshot.worker)];
  if (paused.length > 0) return { state: "paused", text: `${paused.map((name) => laneLabel(name, snapshot.worker.lanes)).join(", ")} paused` };
  return { state: "online", text: "Online" };
};

/**
 * The red banners across the top of the board, most critical first, each
 * shown only while its state holds: the browser has lost the dispatcher's
 * stream (with when the last snapshot arrived, `since`, which the board ticks
 * as `last update 12s ago`), the dispatcher has lost the worker (with its
 * error), or a usage limit holds a lane (with when it resets, `until`, which
 * the board counts down). A disconnected board's snapshot is stale, so it
 * says only that. An open stream with no snapshot yet has lost nothing, so it
 * shows none (the pill says `Connecting`).
 */
export const banners = (snapshot, { connected, lastUpdate }) => {
  if (!connected) {
    return [{ kind: "disconnected", text: "Disconnected from the dispatcher; reconnecting.", ...(lastUpdate === undefined ? {} : { since: lastUpdate }) }];
  }
  if (snapshot === undefined) return [];
  const worker = snapshot.worker;
  if (!worker.reachable) return [{ kind: "unreachable", text: `Worker unreachable: ${worker.error}` }];
  const paused = [...pausedLanes(worker)];
  if (paused.length === 0) return [];
  const names = paused.map((name) => laneLabel(name, worker.lanes)).join(", ");
  return [{ kind: "paused", text: `Claude usage limit: the ${names} ${paused.length > 1 ? "are" : "is"} paused.`, ...(worker.heldUntil === null ? {} : { until: worker.heldUntil }) }];
};

/** A live job's phases in execution order: those that ended, then the one running. */
const livePhases = (job) => [
  ...(job.completedPhases ?? []).map((phase) => ({ name: phase.name, outcome: phase.outcome, running: false })),
  ...(job.phase === undefined ? [] : [{ name: job.phase.name, startedAt: job.phase.startedAt, running: true }]),
];

/**
 * The lane a queued job waits for: its own, except a queued hand-off, which
 * the worker's `pump` (`service/worker.ts`) starts in the light lane. A
 * hand-off only waits on the agent lane once its merge is checked
 * (`state: "waiting"`), which is not queued.
 */
const waitingLane = (job) => (job.lane === "hand-off" ? "light" : job.lane);

/** Why a queued job waits, in words. */
const waitReason = (job, lanes, paused) => {
  if (job.blockedByItem) return "behind an earlier job on this item";
  if (paused.has(waitingLane(job))) return "paused by the usage limit";
  return `waiting for the ${laneLabel(waitingLane(job), lanes)}`;
};

/** A job off the worker's held door, as the board shows it. */
const liveJob = (job, lanes, pausedNames, position) => {
  const queued = job.state === "queued";
  const paused = queued && pausedNames.has(waitingLane(job));
  return {
    id: job.id,
    workflow: job.workflow,
    lane: job.lane,
    laneText: laneLabel(job.lane, lanes),
    status: queued ? (paused ? "paused" : "queued") : "running",
    at: queued ? job.queuedAt : (job.startedAt ?? job.queuedAt),
    queuedAt: job.queuedAt,
    ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
    phases: livePhases(job),
    ...(job.phase === undefined ? {} : { current: job.phase }),
    completedCount: (job.completedPhases ?? []).length,
    ...(queued ? { position, waitReason: waitReason(job, lanes, pausedNames) } : {}),
    ...(job.state === "waiting" ? { waitReason: "merge checked, waiting for the agent lane" } : {}),
  };
};

const OUTCOME_STATUS = { ok: "passed", failed: "failed", skipped: "skipped" };

/** A job the worker said has ended, as the board shows it. */
const endedJob = (job, lanes) => ({
  id: job.id,
  workflow: job.workflow,
  lane: job.lane,
  laneText: laneLabel(job.lane, lanes),
  status: OUTCOME_STATUS[job.outcome] ?? "failed",
  at: job.startedAt,
  startedAt: job.startedAt,
  endedAt: job.endedAt,
  phases: job.phases.map((phase) => ({ name: phase.name, outcome: phase.outcome, running: false })),
  completedCount: job.phases.length,
});

/** The section an item is drawn in, in the board's priority order. */
export const SECTIONS = ["needs-you", "working", "up-next", "finished"];

/** The repository filter's value that filters nothing. */
export const ALL_REPOSITORIES = "";

/**
 * The board: every job in the snapshot grouped into items, and each item put
 * in the one section of highest priority it qualifies for: **Needs you**
 * (an item at `SCAN_DISPATCH_LIMIT`), **Working now** (a job running),
 * **Up next** (a job queued), **Recently finished** (only jobs that ended).
 * Each item's jobs are newest first, each job's phases in execution order,
 * and each item counts its `skipped` ones, which an open card hides until
 * asked (`visibleJobs`).
 *
 * `repo` filters every section to one repository's items. The filter offers
 * `All repositories`, then only each repository with an item in the snapshot,
 * with its count, so a repository with nothing is never offered; one selected
 * that has since left the snapshot falls back to `All repositories`, and
 * `filter.selected` says which applied.
 *
 * Where the worker is unreachable its jobs are not live, so **Working now**
 * and **Up next** are unavailable (`unreachable`) and draw none, while
 * **Needs you** and **Recently finished** stand. A lane a usage limit holds
 * is in `paused`, for its own card in **Working now** beside any job still
 * running in another lane.
 */
export const buildBoard = (snapshot, { repo = ALL_REPOSITORIES } = {}) => {
  const lanes = snapshot.worker.lanes;
  const reachable = snapshot.worker.reachable;
  const pausedNames = pausedLanes(snapshot.worker);
  const active = reachable ? snapshot.active : [];
  const queuedJobs = reachable ? snapshot.queued : [];
  /** Each pull request a job's branch tied to an issue: `repo#pr` to the issue's number. */
  const prIssue = new Map();
  for (const job of [...active, ...queuedJobs, ...snapshot.recent]) {
    if (ISSUE_WORKFLOWS.has(job.workflow) || job.branch === undefined) continue;
    const issue = branchIssue(job.branch);
    if (issue !== undefined) prIssue.set(`${job.repo}#${job.number}`, issue);
  }

  const items = new Map();
  /** The item a job or an ask on `number` belongs to, made where there is none yet. */
  const itemOf = (repo, number, onIssue, title) => {
    const issue = onIssue ? number : prIssue.get(`${repo}#${number}`);
    const pr = onIssue ? undefined : number;
    const key = issue === undefined ? `${repo}#pr:${pr}` : `${repo}#issue:${issue}`;
    let item = items.get(key);
    if (item === undefined) {
      item = { key, repo, jobs: [] };
      if (issue !== undefined) item.issue = issue;
      items.set(key, item);
    }
    if (pr !== undefined) item.pr = pr;
    if (title !== undefined && title !== "" && (item.title === undefined || (onIssue && !item.titleFromIssue))) {
      item.title = title;
      item.titleFromIssue = onIssue;
    }
    return item;
  };

  const ended = new Set(snapshot.recent.map((job) => job.id));
  active.forEach((job) => {
    if (ended.has(job.id)) return;
    itemOf(job.repo, job.number, ISSUE_WORKFLOWS.has(job.workflow), job.title).jobs.push(liveJob(job, lanes, pausedNames));
  });
  queuedJobs.forEach((job, index) => {
    if (ended.has(job.id)) return;
    itemOf(job.repo, job.number, ISSUE_WORKFLOWS.has(job.workflow), job.title).jobs.push(liveJob(job, lanes, pausedNames, index + 1));
  });
  for (const job of snapshot.recent) itemOf(job.repo, job.number, ISSUE_WORKFLOWS.has(job.workflow), job.title).jobs.push(endedJob(job, lanes));
  for (const ask of snapshot.attention) {
    const item = itemOf(ask.repo, ask.number, ISSUE_LABELS.has(ask.label), undefined);
    item.attention = { label: ask.label, dispatches: ask.dispatches };
  }

  const sections = { "needs-you": [], working: [], "up-next": [], finished: [] };
  for (const item of items.values()) {
    // Newest first; a sort is stable, so jobs that started together keep the snapshot's order.
    const jobs = [...item.jobs].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const running = jobs.filter((job) => job.status === "running");
    const queued = jobs.filter((job) => job.position !== undefined).sort((a, b) => a.position - b.position);
    const section = item.attention !== undefined ? "needs-you" : running.length > 0 ? "working" : queued.length > 0 ? "up-next" : "finished";
    const headline = section === "working" ? running[0] : section === "up-next" ? queued[0] : jobs[0];
    const issueUrl = item.issue === undefined ? undefined : githubUrl(item.repo, "issue", item.issue);
    const prUrl = item.pr === undefined ? undefined : githubUrl(item.repo, "pr", item.pr);
    const links = [
      ...(item.issue === undefined ? [] : [{ text: `#${item.issue}`, ...(issueUrl === undefined ? {} : { url: issueUrl }) }]),
      ...(item.pr === undefined ? [] : [{ text: `PR #${item.pr}`, ...(prUrl === undefined ? {} : { url: prUrl }) }]),
    ];
    sections[section].push({
      key: item.key,
      repo: item.repo,
      ...(item.issue === undefined ? {} : { issue: item.issue }),
      ...(item.pr === undefined ? {} : { pr: item.pr }),
      ref: links.map((link) => link.text).join(" → "),
      links,
      title: item.title ?? links.map((link) => link.text).join(" → "),
      section,
      status: section === "needs-you" ? "needs-you" : (headline?.status ?? "queued"),
      ...(headline === undefined ? {} : { headline }),
      ...(item.attention === undefined ? {} : { attention: item.attention }),
      jobs,
      skipped: jobs.filter((job) => job.status === "skipped").length,
    });
  }
  const at = (item) => Date.parse(item.headline?.endedAt ?? item.headline?.at ?? "") || 0;
  sections["up-next"].sort((a, b) => (a.headline?.position ?? 0) - (b.headline?.position ?? 0));
  sections.finished.sort((a, b) => at(b) - at(a));

  const counts = new Map();
  for (const items of Object.values(sections)) for (const item of items) counts.set(item.repo, (counts.get(item.repo) ?? 0) + 1);
  const selected = repo !== ALL_REPOSITORIES && counts.has(repo) ? repo : ALL_REPOSITORIES;
  const options = [
    { value: ALL_REPOSITORIES, text: "All repositories" },
    ...[...counts.keys()].sort().map((name) => ({ value: name, text: `${name} (${counts.get(name)})`, count: counts.get(name) })),
  ];
  if (selected !== ALL_REPOSITORIES) for (const section of SECTIONS) sections[section] = sections[section].filter((item) => item.repo === selected);

  return {
    sections,
    lanes: laneSummaries(lanes),
    filter: { selected, options },
    paused: [...pausedNames].map((name) => ({ name, text: laneLabel(name, lanes), ...(snapshot.worker.heldUntil === null ? {} : { until: snapshot.worker.heldUntil }) })),
    ...(reachable ? {} : { unreachable: snapshot.worker.error }),
  };
};

/** An open card's jobs: its `skipped` ones only where `showSkipped` asks for them. */
export const visibleJobs = (item, showSkipped) => (showSkipped ? item.jobs : item.jobs.filter((job) => job.status !== "skipped"));

/**
 * The job a `#job-<id>` fragment names, as `serviceRunUrl` (`service/worker.ts`)
 * writes it, its id URI-encoded; undefined for any other fragment.
 */
export const jobFromHash = (hash) => {
  const match = /^#job-(.+)$/.exec(hash);
  if (match === null) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
};

/**
 * The item holding job `id`, whether it is running, queued or ended, and in
 * which repository and section, read off the whole board whatever the filter;
 * undefined where no item does.
 */
export const findJob = (snapshot, id) => {
  for (const items of Object.values(buildBoard(snapshot).sections)) {
    for (const item of items) {
      const job = item.jobs.find((each) => each.id === id);
      if (job !== undefined) return { key: item.key, repo: item.repo, section: item.section, status: job.status };
    }
  }
  return undefined;
};

/** How long the board waits before it opens a stream the browser closed for good, at each failure in a row. */
export const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];

/** `EventSource.CLOSED`: the browser failed the stream and will not open it again. */
const CLOSED = 2;

/**
 * The board's live connection, apart from the DOM so it can be tested:
 * `source()` opens `GET /api/events`, `show` takes each snapshot, `connected`
 * hears whether the stream is open, `read` reads `GET /api/status` once, and
 * `later` waits.
 *
 * A dropped connection leaves the stream `CONNECTING`, and the browser opens
 * it again by itself. An answer that is not `200` (the door's `503` past
 * `MAX_EVENT_CLIENTS`, a proxy's `502` while the dispatcher restarts) fails
 * it for good, `CLOSED`, and the browser never retries: then the board opens
 * a new one itself, after `RETRY_MS`, longer at each failure in a row. Either
 * way it reads the snapshot once meanwhile.
 */
export const listen = ({ source, show, connected, read, later }) => {
  let failures = 0;
  const open = () => {
    const events = source();
    events.addEventListener("open", () => {
      failures = 0;
      connected(true);
    });
    events.addEventListener("status", (event) => {
      failures = 0;
      connected(true);
      show(JSON.parse(event.data));
    });
    events.addEventListener("error", () => {
      connected(false);
      read();
      if (events.readyState !== CLOSED) return;
      events.close();
      const ms = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)];
      failures += 1;
      later(open, ms);
    });
  };
  open();
};
