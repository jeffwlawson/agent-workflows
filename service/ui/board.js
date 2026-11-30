import { ALL_REPOSITORIES, banners, buildBoard, connectionPill, findJob, formatDuration, jobFromHash, listen, visibleJobs } from "./view.js";

/**
 * **The Priority Board** (#884, ADR 0014): the status door's snapshot, drawn.
 * It listens on `GET /api/events` and reads `GET /api/status` where the
 * stream cannot be opened; `view.js` decides what is drawn, and this module
 * only draws it. Every node is made with `createElement` and every word of the
 * snapshot set with `textContent`: no markup is ever parsed from what the
 * door sends.
 */

const SVG = "http://www.w3.org/2000/svg";

/** A shape of an icon: an SVG element's name and its attributes. */
const shape = (name, attributes) => {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
};

const ring = () => shape("circle", { cx: "8", cy: "8", r: "6.1" });

/**
 * One drawing per state, all on the same 16×16 ring (`r=6.1`, `1.65px`
 * stroke), so shape and colour both tell a state apart. Running is a quarter
 * arc turning round a solid centre.
 */
const GLYPHS = {
  running: () => [
    shape("circle", { cx: "8", cy: "8", r: "6.1", class: "track" }),
    shape("path", { d: "M8 1.9a6.1 6.1 0 0 1 6.1 6.1", class: "spin" }),
    shape("circle", { cx: "8", cy: "8", r: "2.9", class: "solid" }),
  ],
  queued: () => [ring(), shape("path", { d: "M8 4.9V8l2.1 1.3" })],
  "needs-you": () => [ring(), shape("path", { d: "M8 4.7v3.9" }), shape("circle", { cx: "8", cy: "11", r: "0.95", class: "solid" })],
  paused: () => [ring(), shape("path", { d: "M6.6 5.7v4.6M9.4 5.7v4.6" })],
  unreachable: () => [ring(), shape("path", { d: "M3.7 12.3l8.6-8.6" })],
  passed: () => [ring(), shape("path", { d: "M5.4 8.2l1.8 1.8 3.6-3.8" })],
  failed: () => [ring(), shape("path", { d: "M6 6l4 4M10 6l-4 4" })],
  skipped: () => [ring(), shape("path", { d: "M5.5 8h5" })],
  chevron: () => [shape("path", { d: "M6 4l4 4-4 4" })],
  external: () => [shape("path", { d: "M6.5 4H12v5.5M12 4l-7.5 7.5" })],
};

const icon = (name, className) => {
  const svg = shape("svg", { viewBox: "0 0 16 16", width: "16", height: "16", "aria-hidden": "true", class: `icon ${className}` });
  for (const part of (GLYPHS[name] ?? GLYPHS.queued)()) svg.append(part);
  return svg;
};

/** An element with a class and, where given, its text. */
const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const STATE_WORDS = {
  running: "Running",
  queued: "Queued",
  paused: "Paused",
  "needs-you": "Needs you",
  passed: "Passed",
  failed: "Failed",
  skipped: "Skipped",
};

/**
 * What the board knows: the last snapshot and when it arrived (by the
 * server's clock), whether the stream is open, which cards are open, which
 * show their skipped jobs, the repository filtered to, the server's clock,
 * and the `#job-<id>` still to be found.
 */
// `connected` starts true, so a page load says Connecting rather than flashing Disconnected
// before the stream opens; the stream's first error sets it false.
const state = { snapshot: undefined, lastUpdate: undefined, connected: true, open: new Set(), showSkipped: new Set(), repo: ALL_REPOSITORIES, skew: 0, seek: undefined };

const now = () => Date.now() + state.skew;

/**
 * A timer: its text ticks each second in place, from `since`, so a tick
 * never redraws a card, and an open one stays open.
 */
const timer = (since, suffix = "") => {
  const node = element("span", "timer");
  node.dataset.since = since;
  node.dataset.suffix = suffix;
  node.textContent = `${formatDuration(now() - Date.parse(since))}${suffix}`;
  return node;
};

/** A countdown: its text ticks each second in place, down to `until`. */
const countdown = (until) => {
  const node = element("span", "timer");
  node.dataset.until = until;
  node.textContent = formatDuration(Date.parse(until) - now());
  return node;
};

const tick = () => {
  for (const node of document.querySelectorAll("[data-since]")) {
    node.textContent = `${formatDuration(now() - Date.parse(node.dataset.since))}${node.dataset.suffix ?? ""}`;
  }
  for (const node of document.querySelectorAll("[data-until]")) node.textContent = formatDuration(Date.parse(node.dataset.until) - now());
};

const lanePill = (text) => element("span", "lane-pill", text);

/** `repo · #15 → PR #42`, each number a link to GitHub opened apart from this page. */
const reference = (item) => {
  const ref = element("span", "ref", `${item.repo} · `);
  item.links.forEach((link, index) => {
    if (index > 0) ref.append(" → ");
    if (link.url === undefined) return void ref.append(link.text);
    const anchor = element("a", "", link.text);
    anchor.href = link.url;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.append(icon("external", "external"));
    ref.append(anchor);
  });
  return ref;
};

/** A card's third line: where its headline job is, and for how long. */
const detail = (item) => {
  const line = element("div", "line detail");
  const job = item.headline;
  if (item.section === "needs-you") {
    const ask = item.attention;
    line.append(`${ask.label} dispatched ${ask.dispatches} times, at the scan limit`);
    return line;
  }
  if (job === undefined) return line;
  if (item.section === "working") {
    const where = job.waitReason ?? (job.current === undefined ? "starting" : job.current.name);
    line.append(`${job.workflow} · ${where} · ${job.completedCount} done · `, timer(job.startedAt ?? job.at));
  } else if (item.section === "up-next") {
    line.append(`${job.workflow} · ${job.waitReason} · queued `, timer(job.queuedAt ?? job.at));
  } else {
    line.append(`${job.workflow} · ended `, timer(job.endedAt ?? job.at, " ago"));
  }
  return line;
};

/** A job in an open card: its status, lane and time, then its phases in the order they ran. */
const jobEntry = (job) => {
  const entry = element("li", "job");
  entry.dataset.status = job.status;
  entry.id = `job-${job.id}`;
  const head = element("div", "line");
  head.append(icon(job.status, "status-icon"), element("span", "state", job.workflow), lanePill(job.laneText), element("span", "detail", STATE_WORDS[job.status] ?? job.status));
  if (job.endedAt !== undefined && job.startedAt !== undefined) {
    head.append(element("span", "detail timer", formatDuration(Date.parse(job.endedAt) - Date.parse(job.startedAt))));
  } else if (job.startedAt !== undefined) {
    head.append(element("span", "detail", "for"), timer(job.startedAt));
  } else if (job.queuedAt !== undefined) {
    head.append(element("span", "detail", "queued"), timer(job.queuedAt));
  }
  entry.append(head);
  if (job.phases.length > 0) {
    const phases = element("ol", "phases");
    for (const phase of job.phases) {
      const step = element("li", "phase", phase.name);
      step.dataset.running = String(phase.running);
      if (phase.outcome !== undefined && phase.outcome !== "") step.append(` · ${phase.outcome}`);
      if (phase.running && phase.startedAt !== undefined) step.append(" · ", timer(phase.startedAt));
      phases.append(step);
    }
    entry.append(phases);
  }
  return entry;
};

const card = (item) => {
  const node = element("article", "card");
  const open = state.open.has(item.key);
  node.dataset.status = item.status;
  node.dataset.key = item.key;
  node.dataset.open = String(open);

  const first = element("div", "line");
  const word = item.headline?.position === undefined || item.section !== "up-next" ? STATE_WORDS[item.status] : `${STATE_WORDS[item.status]} #${item.headline.position}`;
  first.append(icon(item.status, "status-icon"), element("span", "state", word));
  if (item.headline !== undefined) first.append(lanePill(item.headline.laneText));
  first.append(reference(item));

  const second = element("div", "line");
  const toggle = element("button", "toggle");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", String(open));
  toggle.append(element("span", "title", item.title), icon("chevron", "chevron"));
  second.append(toggle);

  node.append(first, second, detail(item));
  if (open) {
    const jobs = element("ol", "jobs");
    const showSkipped = state.showSkipped.has(item.key);
    if (item.skipped > 0) {
      const label = element("label", "show-skipped");
      const box = element("input");
      box.type = "checkbox";
      box.checked = showSkipped;
      box.addEventListener("change", () => {
        if (box.checked) state.showSkipped.add(item.key);
        else state.showSkipped.delete(item.key);
        render();
      });
      label.append(box, ` Show ${item.skipped} skipped`);
      const row = element("li", "skipped-toggle");
      row.append(label);
      jobs.append(row);
    }
    for (const job of visibleJobs(item, showSkipped)) jobs.append(jobEntry(job));
    node.append(jobs);
  }
  node.addEventListener("click", (event) => {
    // A link opens GitHub, and a click in the open list is reading it: neither closes the card.
    if (event.target.closest("a, .jobs")) return;
    if (state.open.has(item.key)) state.open.delete(item.key);
    else state.open.add(item.key);
    render();
  });
  return node;
};

/** The red card **Working now** gives a lane a usage limit holds, counting down to its reset. */
const pausedCard = (lane) => {
  const node = element("article", "card paused-lane");
  node.dataset.status = "paused";
  const first = element("div", "line");
  first.append(icon("paused", "status-icon"), element("span", "state", "Paused"), lanePill(lane.text));
  const second = element("div", "line", "Claude usage limit");
  const third = element("div", "line detail");
  if (lane.until === undefined) third.append("until the limit resets");
  else third.append("resets in ", countdown(lane.until));
  node.append(first, second, third);
  return node;
};

/** A red banner across the board. */
const banner = (each) => {
  const node = element("div", "banner");
  node.dataset.kind = each.kind;
  node.append(icon(each.kind === "paused" ? "paused" : "unreachable", "status-icon"), element("span", "", each.text));
  if (each.since !== undefined) node.append(element("span", "detail", "last update"), timer(each.since, " ago"));
  if (each.until !== undefined) node.append(element("span", "detail", "resets in"), countdown(each.until));
  return node;
};

/** The repository filter's options, redrawn only when they change, so an open list is not closed by a snapshot. */
let offered;

const filter = (board) => {
  const select = document.getElementById("repo");
  const options = JSON.stringify(board.filter.options);
  if (options !== offered) {
    offered = options;
    select.replaceChildren(
      ...board.filter.options.map((option) => {
        const node = element("option", option.value === ALL_REPOSITORIES ? "all" : "", option.text);
        node.value = option.value;
        return node;
      }),
    );
  }
  select.value = board.filter.selected;
  select.dataset.all = String(board.filter.selected === ALL_REPOSITORIES);
};

/**
 * The job a `#job-<id>` fragment names, once a snapshot holds it: its card
 * opened, its skipped jobs shown where it is one, the filter cleared where
 * it would hide it, and the job scrolled into view.
 */
const seek = () => {
  if (state.seek === undefined || state.snapshot === undefined) return undefined;
  const found = findJob(state.snapshot, state.seek);
  if (found === undefined) return undefined;
  const id = state.seek;
  state.seek = undefined;
  state.open.add(found.key);
  if (found.status === "skipped") state.showSkipped.add(found.key);
  if (state.repo !== ALL_REPOSITORIES && state.repo !== found.repo) state.repo = ALL_REPOSITORIES;
  return id;
};

const EMPTY = {
  "needs-you": "",
  working: "Nothing is running.",
  "up-next": "Nothing is queued.",
  finished: "Nothing has finished since the dispatcher started.",
};

const UNAVAILABLE = "Unavailable while the worker is unreachable.";

const render = () => {
  const pill = connectionPill(state.snapshot, state.connected);
  const pillNode = document.getElementById("pill");
  pillNode.dataset.state = pill.state;
  pillNode.textContent = pill.text;
  document.getElementById("banners").replaceChildren(...banners(state.snapshot, { connected: state.connected, lastUpdate: state.lastUpdate }).map(banner));
  if (state.snapshot === undefined) return;
  document.getElementById("version").textContent = `dispatcher ${state.snapshot.dispatcher.version}`;
  const sought = seek();
  const board = buildBoard(state.snapshot, { repo: state.repo });
  // A repository that left the snapshot leaves the filter on All repositories.
  state.repo = board.filter.selected;
  filter(board);
  // The cards are drawn anew, so a card's toggle that held focus would lose it to <body>: note whose it was.
  const focused = document.activeElement?.closest?.(".card .toggle") ? document.activeElement.closest(".card").dataset.key : undefined;
  const lanes = document.getElementById("lanes");
  lanes.replaceChildren(
    ...board.lanes.map((lane, index) => {
      const summary = element("span", "lane-summary", `${index > 0 ? " · " : ""}${lane.text}`);
      summary.dataset.paused = String(lane.paused);
      return summary;
    }),
  );
  for (const [section, items] of Object.entries(board.sections)) {
    const container = document.getElementById(section);
    if (section === "needs-you") container.hidden = items.length === 0;
    const cards = container.querySelector(".cards");
    const live = section === "working" || section === "up-next";
    if (live && board.unreachable !== undefined) {
      container.dataset.unavailable = "true";
      cards.replaceChildren(element("p", "empty", UNAVAILABLE));
      continue;
    }
    delete container.dataset.unavailable;
    const shown = [...(section === "working" ? board.paused.map(pausedCard) : []), ...items.map(card)];
    cards.replaceChildren(...(shown.length === 0 ? [element("p", "empty", EMPTY[section])] : shown));
  }
  if (focused !== undefined) {
    const again = [...document.querySelectorAll(".card")].find((node) => node.dataset.key === focused);
    again?.querySelector(".toggle")?.focus();
  }
  if (sought !== undefined) document.getElementById(`job-${sought}`)?.scrollIntoView({ block: "center" });
};

/** The last snapshot drawn, without its `asOf`: a poll that changed nothing else redraws nothing. */
let drawn;

const show = (snapshot) => {
  state.snapshot = snapshot;
  state.lastUpdate = snapshot.asOf;
  state.skew = Date.parse(snapshot.asOf) - Date.now();
  // The door sends a snapshot every few seconds whether or not anything changed. Redrawing the
  // cards for one that did not would take a reader's focus and selection for nothing; the
  // timers tick from the new skew in place.
  // A board without its stream redraws anyway, so its banner ticks from this last update.
  const seen = JSON.stringify({ ...snapshot, asOf: undefined });
  if (seen === drawn && state.connected) return;
  drawn = seen;
  render();
};

/** One read of the snapshot, for a browser whose stream is not open. */
const read = () =>
  fetch("/api/status", { cache: "no-store" })
    .then((answer) => (answer.ok ? answer.json() : Promise.reject(new Error(String(answer.status)))))
    .then(show)
    .catch(() => {});

const connect = () => {
  if (typeof EventSource !== "function") {
    state.connected = true;
    read();
    setInterval(read, 5000);
    return;
  }
  listen({
    source: () => new EventSource("/api/events"),
    show,
    connected: (open) => {
      if (state.connected === open) return;
      state.connected = open;
      render();
    },
    read,
    later: (then, ms) => setTimeout(then, ms),
  });
};

const follow = () => {
  state.seek = jobFromHash(location.hash);
  render();
};

document.getElementById("repo").addEventListener("change", (event) => {
  state.repo = event.target.value;
  render();
});
window.addEventListener("hashchange", follow);
state.seek = jobFromHash(location.hash);
render();
connect();
setInterval(tick, 1000);
