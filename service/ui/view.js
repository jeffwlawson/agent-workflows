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

/**
 * What each lane is, for the hint a lane's name shows on hover. A lane the
 * worker adds later has none until it is written here.
 */
export const LANE_ABOUT = {
  agent: "implement, fix, review and setup-check jobs, the ones that run an AI agent (or take as long as one).",
  light: "quick jobs that start no AI agent: merge, follow-ups, and a branch update until its merge needs one.",
};

/** A job's or a paused card's lane hint: `Agent lane: implement, fix, …`. */
const laneHelp = (name, text) => (Object.hasOwn(LANE_ABOUT, name) ? { help: `${text}: ${LANE_ABOUT[name]}` } : {});

/**
 * The phase a hand-off is in while it waits for the agent lane, as the
 * worker names it (`AGENT_LANE_PHASE` in `service/worker.ts`).
 */
export const HANDED_OFF_PHASE = "waiting for the agent lane";

/**
 * The lane a job is in, or was: a hand-off (a branch update) is in the light
 * lane until its merge needs an agent, then in the agent lane, so the board
 * names the one it is in, never "hand-off". An ended one was handed off
 * where it waited for the agent lane or ran its agent.
 */
const shownLane = (job) => {
  if (job.lane !== "hand-off") return job.lane;
  if (job.state !== undefined) return job.state === "agent" || job.state === "waiting" ? "agent" : "light";
  return job.phases.some((phase) => phase.name === HANDED_OFF_PHASE || phase.name === job.workflow) ? "agent" : "light";
};

/**
 * The GitHub label that starts a job of this workflow, as the board names
 * the job: `agent:fix`. Both implement workflows start from `agent:implement`
 * (`service/dispatcher.ts`): the dispatcher starts an implement job alone
 * (#902), and an implement-prd job is named so for one held from an earlier
 * release, and in history.
 */
export const jobLabel = (workflow) => `agent:${workflow === "implement-prd" ? "implement" : workflow}`;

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
 * whether the lane is paused; with its name and what it is, for the list the
 * lanes button opens. Its load is in `text` already, so `about` leaves it out.
 */
export const laneSummaries = (lanes) =>
  lanes.map((lane) => ({
    name: lane.name,
    text: `${lane.label} lane ${lane.active}/${lane.capacity}${lane.paused ? " · paused" : ""}`,
    paused: lane.paused,
    label: `${lane.label} lane`,
    ...(Object.hasOwn(LANE_ABOUT, lane.name) ? { about: LANE_ABOUT[lane.name] } : {}),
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

/** The board's name, its browser tab's title where nothing needs saying. */
export const BOARD_TITLE = "Agent Workflows";

/**
 * The browser tab's title, which a person sees with the board in a
 * background tab: what needs them, `(2) Needs you`, counted over every
 * repository whatever the filter, then what is wrong, `Disconnected` or
 * `Worker unreachable`, then the board's name. A disconnected board's count
 * is stale, so it says only that.
 */
export const pageTitle = (snapshot, connected) => {
  if (!connected) return `Disconnected · ${BOARD_TITLE}`;
  if (snapshot === undefined) return BOARD_TITLE;
  const needs = buildBoard(snapshot).sections["needs-you"].length;
  const parts = [...(needs > 0 ? [`(${needs}) Needs you`] : []), ...(snapshot.worker.reachable ? [] : ["Worker unreachable"])];
  return [...parts, BOARD_TITLE].join(" · ");
};

/**
 * The banners across the top of the board, most critical first (red for
 * what is wrong, grey for the usage limit, which ends by itself), each
 * shown only while its state holds: the browser has lost the dispatcher's
 * stream (with when the last snapshot arrived, `since`, which the board ticks
 * as `last update 12s ago`), the dispatcher has lost the worker (with its
 * error), or a usage limit holds a lane (with when it resets, `until`, which
 * the board counts down). A disconnected board's snapshot is stale, so it
 * says only that, and that what is drawn below it is no longer live. An open stream with no snapshot yet has lost nothing, so it
 * shows none (the pill says `Connecting`).
 */
export const banners = (snapshot, { connected, lastUpdate }) => {
  if (!connected) {
    return [{ kind: "disconnected", text: DISCONNECTED_TEXT, hint: DISPATCHER_HINT, ...(lastUpdate === undefined ? {} : { since: lastUpdate }) }];
  }
  if (snapshot === undefined) return [];
  const worker = snapshot.worker;
  if (!worker.reachable) return [{ kind: "unreachable", text: UNREACHABLE_TEXT, error: worker.error, hint: WORKER_HINT }];
  const paused = [...pausedLanes(worker)];
  if (paused.length === 0) return [];
  const names = paused.map((name) => laneLabel(name, worker.lanes)).join(", ");
  return [{ kind: "paused", text: `Claude usage limit: the ${names} ${paused.length > 1 ? "are" : "is"} paused.`, ...(worker.heldUntil === null ? {} : { until: worker.heldUntil }) }];
};

/** What the board says when it loses the dispatcher's stream: everything under it is the last update, frozen. */
export const DISCONNECTED_TEXT = "Disconnected from the dispatcher; reconnecting. The board below is the last update, not live.";

/**
 * What the board says when the dispatcher loses the worker, in words; the
 * worker's own error follows it in small print (`error`), since a socket's
 * error names what failed to a person who can fix it, not to one reading.
 */
export const UNREACHABLE_TEXT = "The dispatcher can't reach the worker, so what is running and queued can't be shown.";

/**
 * What a person can do when the board loses the dispatcher, or the
 * dispatcher loses the worker: the service's own status command, on
 * whatever host runs it (ADR 0011), not one host by name.
 */
export const DISPATCHER_HINT = "If it lasts, check the service on its host: agent-service.sh status";
export const WORKER_HINT = "Check the service on its host: agent-service.sh status";

/**
 * Whether a phase's outcome is an ending that failed, as the worker decides
 * it (`failedOutcome` in `service/worker.ts`): a failure, a timeout, or a
 * phase not run.
 */
export const failedOutcome = (outcome) => typeof outcome === "string" && /^(failure|timed out|not run)/.test(outcome);

/**
 * A step's name as the board reads it, without its job's own prefix: an
 * implement job's `implement:prepare` is `prepare`. Its agent step is
 * already named for the job alone (`implement`), and steps every job shares
 * (`checkout`, `setup`, `verify`) have no prefix.
 */
export const stepName = (workflow, name) => (name.startsWith(`${workflow}:`) ? name.slice(workflow.length + 1) : name);

/** A phase that has ended, marked where it failed. */
const endedPhase = (workflow) => (phase) => ({
  name: stepName(workflow, phase.name),
  outcome: phase.outcome,
  running: false,
  ...(failedOutcome(phase.outcome) ? { failed: true } : {}),
});

/** A live job's phases in execution order: those that ended, then the one running. */
const livePhases = (job) => [
  ...(job.completedPhases ?? []).map(endedPhase(job.workflow)),
  ...(job.phase === undefined ? [] : [{ name: stepName(job.workflow, job.phase.name), startedAt: job.phase.startedAt, running: true }]),
];

/**
 * The lane a queued job waits for: its own, except a queued hand-off, which
 * the worker's `pump` (`service/worker.ts`) starts in the light lane. A
 * hand-off only waits on the agent lane once its merge is checked
 * (`state: "waiting"`), which is not queued.
 */
const waitingLane = (job) => (job.lane === "hand-off" ? "light" : job.lane);

/** Why a queued job waits, in words, where it is not simply its turn in the lane its row names. */
const waitReason = (job, paused) => {
  if (job.blockedByItem) return "behind an earlier job on this item";
  if (paused.has(waitingLane(job))) return "paused by the usage limit";
  return undefined;
};

/** A job off the worker's held door, as the board shows it. */
const liveJob = (job, lanes, pausedNames, position) => {
  const queued = job.state === "queued";
  const paused = queued && pausedNames.has(waitingLane(job));
  const reason = queued ? waitReason(job, pausedNames) : undefined;
  return {
    id: job.id,
    workflow: job.workflow,
    label: jobLabel(job.workflow),
    lane: shownLane(job),
    laneText: laneLabel(shownLane(job), lanes),
    ...laneHelp(shownLane(job), laneLabel(shownLane(job), lanes)),
    status: queued ? (paused ? "paused" : "queued") : "running",
    at: queued ? job.queuedAt : (job.startedAt ?? job.queuedAt),
    queuedAt: job.queuedAt,
    ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
    phases: livePhases(job),
    ...(job.phase === undefined ? {} : { current: { name: stepName(job.workflow, job.phase.name), startedAt: job.phase.startedAt } }),
    completedCount: (job.completedPhases ?? []).length,
    ...(queued ? { position } : {}),
    ...(reason === undefined ? {} : { waitReason: reason }),
    ...(job.state === "waiting" ? { waitReason: "merge checked, waiting for the agent lane" } : {}),
  };
};

const OUTCOME_STATUS = { ok: "passed", failed: "failed", skipped: "skipped" };

/** A job the worker said has ended, as the board shows it, with the first phase that failed, its cause, where one did. */
const endedJob = (job, lanes) => {
  const phases = job.phases.map(endedPhase(job.workflow));
  const failure = phases.find((phase) => phase.failed);
  return {
    id: job.id,
    workflow: job.workflow,
    label: jobLabel(job.workflow),
    lane: shownLane(job),
    laneText: laneLabel(shownLane(job), lanes),
    ...laneHelp(shownLane(job), laneLabel(shownLane(job), lanes)),
    status: OUTCOME_STATUS[job.outcome] ?? "failed",
    at: job.startedAt,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    phases,
    completedCount: job.phases.length,
    ...(failure === undefined ? {} : { failure: { name: failure.name, outcome: failure.outcome } }),
  };
};

/**
 * The timeline's first point: when the earliest job that has started did,
 * or, where none has, when the earliest was queued.
 */
const earliestOf = (jobs) => {
  const started = jobs.filter((job) => job.startedAt !== undefined).map((job) => job.startedAt);
  if (started.length > 0) return { at: started.reduce((first, at) => (Date.parse(at) < Date.parse(first) ? at : first)), started: true };
  const oldest = jobs.at(-1);
  return { at: oldest.queuedAt ?? oldest.at, started: false };
};

/** When the last of `jobs` ended, all of them having. */
const latestEnd = (jobs) => jobs.map((job) => job.endedAt).reduce((latest, at) => (Date.parse(at) > Date.parse(latest) ? at : latest));

/** A queue position as a person reads it: `1st`, `2nd`, `3rd`, `4th`, `11th`, `21st`. */
export const ordinal = (n) => {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th");
  return `${n}${suffix}`;
};

/** The section an item is drawn in, in the board's priority order. */
export const SECTIONS = ["needs-you", "working", "up-next", "finished"];

/** The repository filter's value that filters nothing. */
export const ALL_REPOSITORIES = "";

/**
 * The board: every job in the snapshot grouped into items, and each item put
 * in the one section of highest priority it qualifies for: **Needs you**
 * (an item at `SCAN_DISPATCH_LIMIT`), **Working now** (a job running),
 * **Up next** (a job queued), **Recently finished** (only jobs that ended).
 * Each item's jobs are a timeline, newest on top, each job's phases in
 * execution order,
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
    // A timeline, newest on top: each job by when it entered (queued, or started where the worker
    // did not say). A sort is stable, so jobs that entered together keep the snapshot's order.
    const entered = (job) => Date.parse(job.queuedAt ?? job.startedAt ?? job.at);
    const jobs = [...item.jobs].sort((a, b) => entered(b) - entered(a));
    const running = jobs.filter((job) => job.status === "running");
    const queued = jobs.filter((job) => job.position !== undefined).sort((a, b) => a.position - b.position);
    const section = item.attention !== undefined ? "needs-you" : running.length > 0 ? "working" : queued.length > 0 ? "up-next" : "finished";
    // A finished item is summed up by its newest job that did something: a skipped one (a gate's
    // wait, a deferred issue-shape) only says the loop looked, so it heads the card only where
    // every job on it was skipped.
    const headline = section === "working" ? running[0] : section === "up-next" ? queued[0] : (jobs.find((job) => job.status !== "skipped") ?? jobs[0]);
    const issueUrl = item.issue === undefined ? undefined : githubUrl(item.repo, "issue", item.issue);
    const prUrl = item.pr === undefined ? undefined : githubUrl(item.repo, "pr", item.pr);
    const links = [
      ...(item.issue === undefined ? [] : [{ text: `Issue #${item.issue}`, ...(issueUrl === undefined ? {} : { url: issueUrl }) }]),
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
      // The timeline's ends: when its oldest job entered, and, where nothing on it is live, when its last one ended.
      ...(jobs.length === 0 ? {} : { earliest: earliestOf(jobs) }),
      ...(running.length > 0 || queued.length > 0 || jobs.length === 0 ? {} : { lastEnded: latestEnd(jobs) }),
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
    paused: [...pausedNames].map((name) => ({ name, text: laneLabel(name, lanes), ...laneHelp(name, laneLabel(name, lanes)), ...(snapshot.worker.heldUntil === null ? {} : { until: snapshot.worker.heldUntil }) })),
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
