import { ALL_REPOSITORIES, banners, buildBoard, connectionPill, findJob, formatDuration, jobFromHash, listen, ordinal, pageTitle, visibleJobs } from "./view.js";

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
  leads: () => [shape("path", { d: "M2.5 8h10.5M9 4l4 4-4 4" })],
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
const state = { snapshot: undefined, lastUpdate: undefined, connected: true, open: new Set(), showSkipped: new Set(), repo: ALL_REPOSITORIES, skew: 0, seek: undefined, linked: undefined, revealed: new Set(), lanesHelp: false };

/** How long skipped jobs just shown stay marked before their mark fades (`.job`'s transition): about two seconds in all. */
const REVEAL_MS = 1500;

/** Skipped jobs just shown, marked until `REVEAL_MS` has passed; a redraw meanwhile keeps the mark. */
const reveal = (ids) => {
  for (const id of ids) state.revealed.add(id);
  setTimeout(() => {
    for (const id of ids) {
      state.revealed.delete(id);
      document.getElementById(`job-${id}`)?.removeAttribute("data-revealed");
    }
  }, REVEAL_MS);
};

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

/**
 * Each timer's next second. A board that has lost its stream is the last
 * update, frozen: only the banner's `last update … ago` keeps counting, so no
 * card's elapsed time or countdown goes on as if it were live.
 */
const tick = () => {
  const live = state.connected ? "" : "#banners ";
  for (const node of document.querySelectorAll(`${live}[data-since]`)) {
    node.textContent = `${formatDuration(now() - Date.parse(node.dataset.since))}${node.dataset.suffix ?? ""}`;
  }
  for (const node of document.querySelectorAll(`${live}[data-until]`)) node.textContent = formatDuration(Date.parse(node.dataset.until) - now());
};

/** A lane's name, in plain text at a row's right edge, with what the lane is on hover where the board knows. */
const laneTag = (text, help) => {
  const tag = element("span", "lane", text);
  if (help !== undefined) {
    tag.title = help;
    tag.dataset.help = "true";
  }
  return tag;
};

/** A GitHub label, drawn as GitHub draws one: `agent:fix`. */
const githubLabel = (name) => element("span", "gh-label", name);

/**
 * `Issue #15 → PR #42`, the arrow drawn at the weight of the status icons so
 * it reads as the issue leading to the pull request; each number a link to
 * GitHub, opened apart from this page, which a reader of the board expects of
 * an issue number and needs no icon to say.
 */
const reference = (item) => {
  const ref = element("span", "ref");
  item.links.forEach((link, index) => {
    if (index > 0) ref.append(icon("leads", "leads"), element("span", "visually-hidden", " led to "));
    if (link.url === undefined) return void ref.append(element("span", "", link.text));
    const anchor = element("a", "", link.text);
    anchor.href = link.url;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.title = "Open on GitHub";
    anchor.append(element("span", "visually-hidden", " (opens GitHub in a new tab)"));
    ref.append(anchor);
  });
  return ref;
};

/** A failed job's cause, the first phase that failed, on a line of its own. */
const failureLine = (job) => {
  const line = element("div", "line failure");
  line.append(element("span", "failure-phase", `${job.failure.name}:`), ` ${job.failure.outcome}`);
  return line;
};

/** An absolute time as a person reads it, in their own zone: `30 Nov, 08:00`. */
const CLOCK = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const clock = (at) => CLOCK.format(new Date(at));

/**
 * When a usage limit resets, as a clock time a person can plan around: the
 * time alone where it is today, with the day where it is not.
 */
const RESET_TODAY = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const RESET_LATER = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const resetClock = (at) => {
  const when = new Date(at);
  return (when.toDateString() === new Date(now()).toDateString() ? RESET_TODAY : RESET_LATER).format(when);
};

/**
 * A job row's second line, what it is doing and for how long:
 * `on implement · 4 steps done · 47m 53s`, `1st in line · waiting 36m 53s`,
 * `3m 20s · ended 55m ago`. It reads the same on a closed card and an open
 * one. Only an item's current row says how long ago it ended.
 */
const jobMeta = (job, { current }) => {
  const meta = element("div", "line detail job-meta");
  const parts = [];
  if (job.status === "running" && job.waitReason === undefined) {
    if (job.current === undefined) parts.push("starting");
    else meta.append("on ", element("span", "current-step", job.current.name), " · ");
    parts.push(`${job.completedCount} ${job.completedCount === 1 ? "step" : "steps"} done`);
  }
  if (job.position !== undefined) parts.push(`${ordinal(job.position)} in line`);
  if (job.waitReason !== undefined) parts.push(job.waitReason);
  meta.append(parts.join(" · "));
  const sep = () => (meta.textContent === "" ? "" : " · ");
  if (job.endedAt !== undefined && job.startedAt !== undefined) {
    meta.append(sep(), element("span", "timer", formatDuration(Date.parse(job.endedAt) - Date.parse(job.startedAt))));
    if (current) meta.append(" · ended ", timer(job.endedAt, " ago"));
  } else if (job.startedAt !== undefined) {
    meta.append(sep(), timer(job.startedAt));
  } else if (job.queuedAt !== undefined) {
    meta.append(sep(), "waiting ", timer(job.queuedAt));
  }
  return meta;
};

/**
 * A job on a card's timeline: its status icon a point on the rail, then its
 * state in the icon's colour, the label that starts it, and its lane at the
 * right edge; below, what it is doing and for how long, and a failure's
 * cause. That much reads the same on a closed card and an open one; open,
 * the card adds the job's other steps under it, newest on top.
 */
const jobEntry = (job, { open, current }) => {
  const entry = element("li", "job");
  entry.dataset.status = job.status;
  entry.id = `job-${job.id}`;
  if (current) entry.dataset.current = "true";
  if (state.linked?.id === job.id) {
    entry.dataset.linked = state.linked.phase;
    entry.tabIndex = -1;
  }
  if (state.revealed.has(job.id)) entry.dataset.revealed = "true";
  const head = element("div", "line job-head");
  head.append(icon(job.status, "status-icon"), element("span", "state-word", STATE_WORDS[job.status] ?? job.status), githubLabel(job.label));
  if (entry.dataset.linked !== undefined) head.append(element("span", "linked-tag", "Linked"));
  head.append(laneTag(job.laneText, job.help));
  entry.append(head, jobMeta(job, { current }));
  if (job.failure !== undefined) entry.append(failureLine(job));
  // The steps, newest first: the one running heads the list, so the list goes on from the line
  // above; the step that failed is said above already.
  const failed = job.phases.findIndex((phase) => phase.failed);
  const rest = job.phases.filter((phase, index) => !(job.failure !== undefined && index === failed)).reverse();
  if (open && rest.some((phase) => !phase.running)) {
    const phases = element("ol", "phases");
    phases.setAttribute("aria-label", "Steps, newest first");
    for (const phase of rest) {
      const step = element("li", "phase");
      if (phase.failed) step.dataset.failed = "true";
      if (phase.running) step.dataset.running = "true";
      step.append(element("span", "phase-name", phase.name), element("span", "phase-outcome", phase.running ? "in progress" : (phase.outcome ?? "")));
      phases.append(step);
    }
    entry.append(phases);
  }
  return entry;
};

/**
 * A Needs-you item's ask, the top point of its timeline: the loop stopped
 * once its last job ended, so the stop is where the timeline ends, and says
 * when. Then why it stopped, and how to retry.
 */
const askEntry = (ask, lastEnded) => {
  const entry = element("li", "job ask");
  entry.dataset.status = "needs-you";
  entry.dataset.current = "true";
  const head = element("div", "line job-head");
  head.append(icon("needs-you", "status-icon"), element("span", "state-word", "Stopped"), githubLabel(ask.label));
  entry.append(head);
  if (lastEnded !== undefined) entry.append(element("div", "line detail job-meta", `last job ended ${clock(lastEnded)}`));
  const why = element("div", "line ask-detail");
  // The pill above names the label; the sentence names it once more, as inline code (as GitHub writes a
  // label in text), only where the reader acts on it.
  why.append(
    `Started ${ask.dispatches} times without finishing, so the loop stopped retrying. Look at it, then add `,
    element("code", "label-name", ask.label),
    " again to retry.",
  );
  entry.append(why);
  return entry;
};

/** A point on the rail that is not a job: where the timeline starts, or where it ended. */
const marker = (kind, label, at) => {
  const point = element("li", "marker");
  point.dataset.kind = kind;
  point.append(element("span", "marker-label", label), ` · ${clock(at)}`);
  return point;
};

/**
 * The one control that opens or closes a card's timeline. Closed, it sits
 * on a dashed stretch of rail below the row the card shows, for what it
 * hides; open, it sits below the point the timeline started.
 */
const timelineToggle = (open, text, onToggle) => {
  const button = element("button", "timeline-toggle", text);
  button.type = "button";
  button.setAttribute("aria-expanded", String(open));
  button.addEventListener("click", onToggle);
  return button;
};

/**
 * Where the current row sits on the screen, so opening or closing a card
 * keeps it under the reader's eye while the timeline grows or shrinks
 * around it.
 */
const currentTop = (key) => document.querySelector(`.card[data-key="${CSS.escape(key)}"] [data-current="true"]`)?.getBoundingClientRect().top;

const toggleCard = (item, linked) => {
  const before = currentTop(item.key);
  if (state.open.has(item.key)) {
    state.open.delete(item.key);
    // Closing the card a deep link opened lets the link go.
    if (linked) unlink({ clearHash: true });
  } else state.open.add(item.key);
  render();
  const after = currentTop(item.key);
  if (before !== undefined && after !== undefined) window.scrollBy(0, after - before);
  // The control that was pressed is drawn again; focus goes back to it.
  document.querySelector(`.card[data-key="${CSS.escape(item.key)}"] .timeline-toggle`)?.focus({ preventScroll: true });
};

/**
 * A card: the item (its links, its repository, its title), then its
 * timeline. Closed, the timeline shows one row, what the item is doing now
 * (its ask, its running job, its next queued one, or its newest), then a
 * dashed stretch of rail and the one control that opens it. Open, it shows
 * every job, newest on top, between the point it started and, where nothing
 * on it is live, the point it ended (a Needs-you item's stop).
 */
const card = (item) => {
  const node = element("article", "card");
  const open = state.open.has(item.key);
  node.dataset.status = item.status;
  node.dataset.key = item.key;
  node.dataset.open = String(open);
  const linked = state.linked !== undefined && item.jobs.some((job) => job.id === state.linked.id);
  if (linked) node.dataset.linked = "true";

  // An ask the dispatcher holds alone, with no job, has nothing more to show.
  const opens = item.jobs.length > 0;

  const first = element("div", "line head");
  first.append(reference(item), element("span", "repo", item.repo));

  const second = element("div", "line");
  if (item.title !== item.ref) second.append(element("span", "title title-static", item.title));
  // An item whose title nobody has told the board is named by its link alone, not twice.
  node.append(first, ...(second.childElementCount > 0 ? [second] : []));

  const showSkipped = state.showSkipped.has(item.key);
  // The row a closed card shows stays on its open timeline, even a skipped one the switch hides.
  const current = item.section === "needs-you" ? undefined : item.headline;
  const shown = visibleJobs(item, showSkipped).filter((job) => job.id !== current?.id);
  const rows = current === undefined ? shown : [...shown, current].sort((a, b) => item.jobs.indexOf(a) - item.jobs.indexOf(b));

  // The switch counts only the skipped jobs it hides: never the current row, which always shows.
  const hidden = item.skipped - (current?.status === "skipped" ? 1 : 0);
  if (open && hidden > 0) {
    // A native checkbox drawn as a switch: on shows the skipped jobs.
    const label = element("label", "show-skipped");
    const box = element("input", "switch");
    box.type = "checkbox";
    box.setAttribute("role", "switch");
    box.checked = showSkipped;
    box.addEventListener("change", () => {
      if (box.checked) {
        state.showSkipped.add(item.key);
        reveal(item.jobs.filter((job) => job.status === "skipped" && job.id !== current?.id).map((job) => job.id));
      } else state.showSkipped.delete(item.key);
      render();
    });
    label.append(box, element("span", "", `Show skipped jobs (${hidden})`));
    node.append(label);
  }

  const timeline = element("ol", "jobs timeline");
  const toggle = () => toggleCard(item, linked);
  if (open) {
    // The top point is where the timeline ends: a Needs-you item's stop, or the last job's end.
    if (item.section === "needs-you") timeline.append(askEntry(item.attention, item.lastEnded));
    else if (item.lastEnded !== undefined) timeline.append(marker("end", "Last job ended", item.lastEnded));
    for (const job of rows) timeline.append(jobEntry(job, { open: true, current: job.id === current?.id }));
    if (item.earliest !== undefined) timeline.append(marker("start", `Earliest job ${item.earliest.started ? "started" : "queued"}`, item.earliest.at));
    node.append(timeline, timelineToggle(true, "Hide full timeline", toggle));
  } else {
    timeline.append(current === undefined ? askEntry(item.attention, item.lastEnded) : jobEntry(current, { open: false, current: true }));
    if (opens) {
      // Every job the open card would add, above the row or below it.
      const more = rows.length - (current === undefined ? 0 : 1);
      const row = element("li", "more");
      row.append(timelineToggle(false, more === 0 ? "Show full timeline" : `Show full timeline · ${more} more ${more === 1 ? "job" : "jobs"}`, toggle));
      timeline.append(row);
    }
    node.append(timeline);
  }
  return node;
};

/** The calm, grey card **Working now** gives a lane a usage limit holds, counting down to its reset. */
const pausedCard = (lane) => {
  const node = element("article", "card paused-lane");
  node.dataset.status = "paused";
  const first = element("div", "line");
  first.append(icon("paused", "status-icon"), element("span", "state", "Paused"), laneTag(lane.text, lane.help));
  const second = element("div", "line", "Claude usage limit");
  const third = element("div", "line detail");
  if (lane.until === undefined) third.append("until the limit resets");
  else third.append(`resets at ${resetClock(lane.until)} · in `, countdown(lane.until));
  node.append(first, second, third);
  return node;
};

/** A banner across the board: red where something is wrong, grey for the usage limit, which ends by itself. */
const banner = (each) => {
  const node = element("div", "banner");
  node.dataset.kind = each.kind;
  node.append(icon(each.kind === "paused" ? "paused" : "unreachable", "status-icon"), element("span", "", each.text));
  if (each.error !== undefined) node.append(element("span", "detail banner-error", each.error));
  if (each.since !== undefined) node.append(element("span", "detail", "last update"), timer(each.since, " ago"));
  if (each.until !== undefined) node.append(element("span", "detail", `resets at ${resetClock(each.until)} · in`), countdown(each.until));
  if (each.hint !== undefined) {
    // `…: agent-service.sh status`, the command kept whole on one line.
    const at = each.hint.lastIndexOf(": ");
    const hint = element("span", "hint", at < 0 ? each.hint : each.hint.slice(0, at + 2));
    if (at >= 0) hint.append(element("code", "label-name command", each.hint.slice(at + 2)));
    node.append(hint);
  }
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
 * **The deep-linked job**: drawn strong (an outline and a tint) for
 * `LINK_STRONG_MS` of the tab being seen, then as a marker (a thin outline
 * and a `Linked` tag) until another link, its card closing, or the fragment
 * going. Held in `state.linked`, so a redraw draws it as it was.
 */
const LINK_STRONG_MS = 15_000;
const linkClock = { timer: undefined, left: 0, since: undefined };

/** The linked job's look, set in place on what is drawn. */
const paintLinked = () => {
  const entry = state.linked === undefined ? null : document.getElementById(`job-${state.linked.id}`);
  if (entry !== null) entry.dataset.linked = state.linked.phase;
};

const stopLinkClock = () => {
  if (linkClock.timer === undefined) return;
  clearTimeout(linkClock.timer);
  linkClock.timer = undefined;
  linkClock.left -= Date.now() - linkClock.since;
};

/** The strong look's clock runs only while the tab is seen, so a link opened in a background tab still shows it. */
const runLinkClock = () => {
  if (state.linked?.phase !== "strong" || linkClock.timer !== undefined || document.visibilityState !== "visible") return;
  linkClock.since = Date.now();
  linkClock.timer = setTimeout(() => {
    linkClock.timer = undefined;
    if (state.linked !== undefined) state.linked.phase = "marker";
    paintLinked();
  }, Math.max(0, linkClock.left));
};

const link = (id) => {
  stopLinkClock();
  state.linked = { id, phase: "strong" };
  linkClock.left = LINK_STRONG_MS;
};

const unlink = ({ clearHash = false } = {}) => {
  stopLinkClock();
  state.linked = undefined;
  if (clearHash && jobFromHash(location.hash) !== undefined) history.replaceState(null, "", `${location.pathname}${location.search}`);
};

document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? runLinkClock() : stopLinkClock()));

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
  link(id);
  state.open.add(found.key);
  if (found.status === "skipped") state.showSkipped.add(found.key);
  if (state.repo !== ALL_REPOSITORIES && state.repo !== found.repo) state.repo = ALL_REPOSITORIES;
  return id;
};

/** How many ended jobs the dispatcher keeps: `RECENT_RUNS` in `service/dispatcher.ts`, which a test holds this to. */
const RECENT_RUNS = 50;

const EMPTY = {
  "needs-you": "Nothing needs you",
  working: "Nothing is running",
  "up-next": "Nothing is queued",
  finished: "Nothing has finished since the dispatcher started",
};

/** An empty section's line: on one repository, it says the filter is why, so it never reads as the whole loop's. */
const emptyText = (section, repo) => `${EMPTY[section]}${repo === ALL_REPOSITORIES ? "" : ` in ${repo}`}.`;

/**
 * Under **Needs you** on one repository: how many items need the reader in
 * the others, which the filter hides, and the way back to all of them. The
 * section's first question is whether anything needs the reader, anywhere.
 */
const elsewhereNote = (count) => {
  const note = element("p", "section-note elsewhere");
  const show = element("button", "text-button", "Show all repositories");
  show.type = "button";
  show.addEventListener("click", () => {
    state.repo = ALL_REPOSITORIES;
    render();
    document.getElementById("repo").focus();
  });
  note.append(`${count} more ${count === 1 ? "needs" : "need"} you in other repositories. `, show);
  return note;
};

const UNAVAILABLE = "Unavailable while the worker is unreachable.";

/**
 * What a screen reader is told: the connection's state, said once when it
 * changes, apart from the banners, whose timers tick every second and would
 * be read out at each tick; and each item that newly needs the reader. A
 * page that loads says nothing until something changes: not `Connecting`,
 * not `Online`, not the items that already needed them.
 */
let announced;
/** The keys of the items **Needs you** held at the last snapshot, every repository's; undefined before the first. */
let asked;

const announce = (pill, shown) => {
  const said = `${pill.state}|${shown.map((each) => each.kind).join(",")}`;
  if (said === announced) return;
  const quiet = announced === undefined || announced.startsWith("connecting|");
  announced = said;
  if (pill.state === "connecting" || (quiet && pill.state === "online")) return;
  document.getElementById("announce").textContent = shown.length > 0 ? shown.map((each) => each.text).join(" ") : pill.text;
};

/** Says each item that has come to need the reader since the last snapshot, by its links and repository. */
const announceAsks = (items) => {
  const keys = new Set(items.map((item) => item.key));
  const fresh = asked === undefined ? [] : items.filter((item) => !asked.has(item.key));
  asked = keys;
  if (fresh.length === 0) return;
  document.getElementById("announce").textContent = `Needs you: ${fresh.map((item) => `${item.ref} in ${item.repo}`).join("; ")}.`;
};

const render = () => {
  const pill = connectionPill(state.snapshot, state.connected);
  const pillNode = document.getElementById("pill");
  pillNode.dataset.state = pill.state;
  pillNode.textContent = pill.text;
  const shown = banners(state.snapshot, { connected: state.connected, lastUpdate: state.lastUpdate });
  document.getElementById("banners").replaceChildren(...shown.map(banner));
  announce(pill, shown);
  document.title = pageTitle(state.snapshot, state.connected);
  // Lost, the board is the last update: its cards are drawn muted, their timers and spinners stopped.
  document.querySelector("main").dataset.stale = String(!state.connected);
  if (state.snapshot === undefined) return;
  const everyAsk = buildBoard(state.snapshot).sections["needs-you"];
  if (state.connected) announceAsks(everyAsk);
  document.getElementById("version").textContent = `dispatcher ${state.snapshot.dispatcher.version}`;
  // History is partial, and the board says so: the dispatcher keeps its last RECENT_RUNS (50) jobs, in memory only.
  document.getElementById("history").textContent = `Since the dispatcher started, ${clock(state.snapshot.dispatcher.startedAt)}. It keeps the last ${RECENT_RUNS} jobs.`;
  const sought = seek();
  const board = buildBoard(state.snapshot, { repo: state.repo });
  // A repository that left the snapshot leaves the filter on All repositories.
  state.repo = board.filter.selected;
  filter(board);
  // The cards are drawn anew, so a card's toggle that held focus would lose it to <body>: note whose it was.
  const focused = document.activeElement?.closest?.(".card .timeline-toggle") ? document.activeElement.closest(".card").dataset.key : undefined;
  const focusedJob = document.activeElement?.matches?.(".job[id]") ? document.activeElement.id : undefined;
  // Each lane's load beside Working now, a button that shows what each lane is: a hint a phone's
  // finger and a keyboard reach too, which a hover's `title` alone does not.
  const lanes = document.getElementById("lanes");
  const helps = board.lanes.filter((lane) => lane.about !== undefined);
  lanes.hidden = board.lanes.length === 0;
  lanes.disabled = helps.length === 0;
  lanes.setAttribute("aria-expanded", String(state.lanesHelp && helps.length > 0));
  lanes.replaceChildren(
    ...board.lanes.flatMap((lane, index) => {
      const summary = element("span", "lane-summary", lane.text);
      summary.dataset.paused = String(lane.paused);
      return index > 0 ? [" · ", summary] : [summary];
    }),
  );
  const help = document.getElementById("lanes-help");
  help.hidden = !(state.lanesHelp && helps.length > 0);
  // A two-column list, each lane's name beside what it is, so each meaning starts at one edge.
  help.replaceChildren(
    ...helps.flatMap((lane) => [element("dt", "", lane.label), element("dd", "", `${lane.about.charAt(0).toUpperCase()}${lane.about.slice(1)}`)]),
  );
  for (const [section, items] of Object.entries(board.sections)) {
    // Every section stays on the board, empty or filtered to nothing, with its count.
    const container = document.getElementById(section);
    const cards = container.querySelector(".cards");
    const count = container.querySelector(".count");
    const live = section === "working" || section === "up-next";
    if (live && board.unreachable !== undefined) {
      container.dataset.unavailable = "true";
      count.textContent = "";
      cards.replaceChildren(element("p", "empty", UNAVAILABLE));
      continue;
    }
    delete container.dataset.unavailable;
    count.textContent = String(items.length);
    container.dataset.count = String(items.length);
    const shown = [...(section === "working" ? board.paused.map(pausedCard) : []), ...items.map(card)];
    const elsewhere = section === "needs-you" ? everyAsk.length - items.length : 0;
    cards.replaceChildren(...(shown.length === 0 ? [element("p", "empty", emptyText(section, board.filter.selected))] : shown), ...(elsewhere > 0 ? [elsewhereNote(elsewhere)] : []));
  }
  if (focused !== undefined) {
    const again = [...document.querySelectorAll(".card")].find((node) => node.dataset.key === focused);
    again?.querySelector(".timeline-toggle")?.focus({ preventScroll: true });
  }
  if (focusedJob !== undefined) document.getElementById(focusedJob)?.focus({ preventScroll: true });
  if (sought !== undefined) {
    const entry = document.getElementById(`job-${sought}`);
    entry?.scrollIntoView({ block: "center" });
    entry?.focus({ preventScroll: true });
    runLinkClock();
  }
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
  if (state.seek === undefined) unlink();
  render();
};

document.getElementById("lanes").addEventListener("click", () => {
  state.lanesHelp = !state.lanesHelp;
  render();
});
document.getElementById("repo").addEventListener("change", (event) => {
  state.repo = event.target.value;
  render();
});
window.addEventListener("hashchange", follow);
state.seek = jobFromHash(location.hash);
render();
connect();
setInterval(tick, 1000);
