import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { StatusSnapshot } from "../../service/dispatcher.js";
import type { EndedNotice, HeldJobDetail, LaneName, LaneSummary } from "../../service/job.js";
import { branchIssue as recordBranchIssue } from "../../shared/record.js";
import {
  ALL_REPOSITORIES,
  banners,
  branchIssue,
  buildBoard,
  BOARD_TITLE,
  connectionPill,
  DISCONNECTED_TEXT,
  DISPATCHER_HINT,
  failedOutcome,
  findJob,
  formatDuration,
  githubUrl,
  jobFromHash,
  jobLabel,
  HANDED_OFF_PHASE,
  LANE_ABOUT,
  laneLabel,
  laneSummaries,
  listen,
  ordinal,
  pageTitle,
  RETRY_MS,
  stepName,
  UNREACHABLE_TEXT,
  visibleJobs,
  WORKER_HINT,
} from "../../service/ui/view.js";
import { LABEL_KINDS, RECENT_RUNS } from "../../service/dispatcher.js";
import { AGENT_LANE_PHASE, LANES as WORKER_LANES, serviceRunUrl } from "../../service/worker.js";

/**
 * The Priority Board's view-model (#884), the pure ESM module the browser
 * runs: a status snapshot in, the board's items, sections, lanes and links
 * out.
 */

const REPO = "owner/repo";
const LANES: readonly LaneSummary[] = [
  { name: "agent", label: "Agent", capacity: 1, active: 1, paused: false },
  { name: "light", label: "Light", capacity: 1, active: 0, paused: false },
];

const held = (fields: Partial<HeldJobDetail> & Pick<HeldJobDetail, "id" | "workflow" | "number">): HeldJobDetail => ({
  repo: REPO,
  lane: "agent",
  state: "queued",
  queuedAt: "2026-11-30T10:00:00.000Z",
  deadline: "2026-11-30T14:00:00.000Z",
  ...fields,
});

const ended = (fields: Partial<EndedNotice> & Pick<EndedNotice, "id" | "workflow" | "number">): EndedNotice => ({
  repo: REPO,
  lane: "agent",
  startedAt: "2026-11-30T09:00:00.000Z",
  endedAt: "2026-11-30T09:10:00.000Z",
  outcome: "ok",
  phases: [],
  ...fields,
});

const endedJob = (workflow: EndedNotice["workflow"], phases: EndedNotice["phases"]): EndedNotice => ended({ id: "r1", workflow, number: 5, outcome: "failed", phases });

const snapshot = (fields: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
  asOf: "2026-11-30T10:05:00.000Z",
  dispatcher: { version: "9.9.9", instance: "dispatcher-1", startedAt: "2026-11-30T08:00:00.000Z" },
  worker: { reachable: true, version: "9.9.9", startedAt: "2026-11-30T08:00:00.000Z", heldUntil: null, lanes: LANES },
  active: [],
  queued: [],
  attention: [],
  recent: [],
  ...fields,
});

describe("branchIssue", () => {
  it("reads a branch as shared/record.ts does", () => {
    for (const branch of ["agent/issue-15-a-slug", "agent/prd-880-the-prd", "agent/issue-0-x", "agent/issue-15", "feature/x", "agent/prd-12x-y", ""]) {
      expect(branchIssue(branch), branch).toBe(recordBranchIssue(branch));
    }
  });
});

describe("items", () => {
  it("groups an issue's job and its loop pull request's jobs into one item, `Issue #15 → PR #42`", () => {
    const board = buildBoard(
      snapshot({
        recent: [
          ended({ id: "r2", workflow: "review", number: 42, branch: "agent/issue-15-thing", title: "feat: the thing", endedAt: "2026-11-30T09:30:00.000Z", startedAt: "2026-11-30T09:20:00.000Z" }),
          ended({ id: "r1", workflow: "implement", number: 15, title: "The thing" }),
        ],
      }),
    );

    expect(board.sections.finished).toHaveLength(1);
    expect(board.sections.finished[0]).toMatchObject({
      key: `${REPO}#issue:15`,
      issue: 15,
      pr: 42,
      ref: "Issue #15 → PR #42",
      title: "The thing",
      links: [
        { text: "Issue #15", url: "https://github.com/owner/repo/issues/15" },
        { text: "PR #42", url: "https://github.com/owner/repo/pull/42" },
      ],
    });
  });

  it("groups a PRD chain's pull request, and a follow-ups job on it, with the parent issue", () => {
    const board = buildBoard(
      snapshot({
        active: [held({ id: "a1", workflow: "follow-ups", number: 887, branch: "agent/prd-880-status-door", state: "light", lane: "light", startedAt: "2026-11-30T10:01:00.000Z" })],
        recent: [ended({ id: "r1", workflow: "implement-prd", number: 880, title: "Service status door" })],
      }),
    );

    expect(board.sections.working.map((item) => [item.key, item.ref, item.title])).toEqual([[`${REPO}#issue:880`, "Issue #880 → PR #887", "Service status door"]]);
    expect(board.sections.finished).toEqual([]);
  });

  it("makes a pull request on any other branch an item of its own, `PR #88`, its jobs together", () => {
    const board = buildBoard(
      snapshot({
        queued: [held({ id: "q1", workflow: "fix", number: 88, branch: "feature/by-hand", title: "A human's PR" })],
        recent: [ended({ id: "r1", workflow: "review", number: 88, branch: "feature/by-hand", title: "A human's PR", outcome: "failed" })],
      }),
    );

    expect(board.sections["up-next"]).toHaveLength(1);
    expect(board.sections["up-next"][0]).toMatchObject({ key: `${REPO}#pr:88`, ref: "PR #88", links: [{ text: "PR #88", url: "https://github.com/owner/repo/pull/88" }] });
    expect(board.sections["up-next"][0]?.jobs.map((job) => job.id)).toEqual(["q1", "r1"]);
  });

  it("keeps items of the same numbers in different repositories apart", () => {
    const board = buildBoard(snapshot({ recent: [ended({ id: "r1", workflow: "implement", number: 15 }), ended({ id: "r2", workflow: "implement", number: 15, repo: "owner/other" })] }));

    expect(board.sections.finished.map((item) => item.key).sort()).toEqual(["owner/other#issue:15", "owner/repo#issue:15"]);
  });

  it("ties an ask on a pull request to its issue's item where a job's branch says which", () => {
    const board = buildBoard(
      snapshot({
        attention: [{ repo: REPO, number: 42, label: "agent:fix", dispatches: 2, told: true }],
        recent: [ended({ id: "r1", workflow: "review", number: 42, branch: "agent/issue-15-x" })],
      }),
    );

    expect(board.sections["needs-you"].map((item) => [item.key, item.status, item.attention])).toEqual([[`${REPO}#issue:15`, "needs-you", { label: "agent:fix", dispatches: 2 }]]);
    expect(board.sections.finished).toEqual([]);
  });

  it("counts a job the worker has said has ended once, as ended", () => {
    const board = buildBoard(
      snapshot({
        active: [held({ id: "j1", workflow: "implement", number: 15, state: "agent", startedAt: "2026-11-30T09:00:00.000Z" })],
        recent: [ended({ id: "j1", workflow: "implement", number: 15 })],
      }),
    );

    expect(board.sections.working).toEqual([]);
    expect(board.sections.finished[0]?.jobs.map((job) => [job.id, job.status])).toEqual([["j1", "passed"]]);
  });
});

describe("sections", () => {
  it("puts each item in the one section of highest priority: Needs you, Working now, Up next, Recently finished", () => {
    const board = buildBoard(
      snapshot({
        attention: [{ repo: REPO, number: 1, label: "agent:implement", dispatches: 2, told: true }],
        active: [
          held({ id: "a1", workflow: "implement", number: 1, state: "agent", startedAt: "2026-11-30T10:00:00.000Z" }),
          held({ id: "a2", workflow: "implement", number: 2, state: "agent", startedAt: "2026-11-30T10:00:00.000Z" }),
        ],
        queued: [held({ id: "q1", workflow: "review", number: 20, branch: "agent/issue-2-x" }), held({ id: "q2", workflow: "implement", number: 3 })],
        recent: [ended({ id: "r1", workflow: "implement", number: 3 }), ended({ id: "r2", workflow: "implement", number: 4 })],
      }),
    );

    expect(Object.fromEntries(Object.entries(board.sections).map(([section, items]) => [section, items.map((item) => item.key)]))).toEqual({
      "needs-you": [`${REPO}#issue:1`],
      working: [`${REPO}#issue:2`],
      "up-next": [`${REPO}#issue:3`],
      finished: [`${REPO}#issue:4`],
    });
  });

  it("lists Up next in the worker's arrival order, numbered, with why each waits", () => {
    const paused = LANES.map((lane) => (lane.name === "agent" ? { ...lane, paused: true } : lane));
    const board = buildBoard(
      snapshot({
        worker: { reachable: true, version: "9.9.9", startedAt: "2026-11-30T08:00:00.000Z", heldUntil: "2026-11-30T12:00:00.000Z", lanes: paused },
        queued: [
          held({ id: "q1", workflow: "follow-ups", number: 7, lane: "light", queuedAt: "2026-11-30T10:03:00.000Z" }),
          held({ id: "q2", workflow: "implement", number: 8, lane: "agent", queuedAt: "2026-11-30T10:01:00.000Z" }),
          held({ id: "q3", workflow: "implement", number: 9, lane: "agent", blockedByItem: true }),
        ],
      }),
    );

    expect(board.sections["up-next"].map((item) => [item.ref, item.status, item.headline?.position, item.headline?.waitReason, item.headline?.laneText])).toEqual([
      ["PR #7", "queued", 1, undefined, "Light lane"],
      ["Issue #8", "paused", 2, "paused by the usage limit", "Agent lane"],
      ["Issue #9", "paused", 3, "behind an earlier job on this item", "Agent lane"],
    ]);
  });

  it("lists Recently finished newest first, each with its outcome as a status", () => {
    const board = buildBoard(
      snapshot({
        recent: [
          ended({ id: "r1", workflow: "implement", number: 1, outcome: "skipped", endedAt: "2026-11-30T09:50:00.000Z" }),
          ended({ id: "r2", workflow: "implement", number: 2, outcome: "failed", endedAt: "2026-11-30T09:55:00.000Z" }),
          ended({ id: "r3", workflow: "implement", number: 3, outcome: "ok", endedAt: "2026-11-30T09:40:00.000Z" }),
        ],
      }),
    );

    expect(board.sections.finished.map((item) => [item.ref, item.status])).toEqual([
      ["Issue #2", "failed"],
      ["Issue #1", "skipped"],
      ["Issue #3", "passed"],
    ]);
  });

  it("names a queued hand-off's lane the light lane, where the worker starts it, and pauses it only where that lane is", () => {
    const handOff = held({ id: "q1", workflow: "update-branch", number: 42, lane: "hand-off" });
    const idle = buildBoard(snapshot({ queued: [handOff] }));
    expect(idle.sections["up-next"][0]?.headline).toMatchObject({ status: "queued", lane: "light", laneText: "Light lane" });
    expect(idle.sections["up-next"][0]?.headline?.waitReason).toBeUndefined();

    const light = LANES.map((lane) => (lane.name === "light" ? { ...lane, paused: true } : lane));
    const lightHeld = buildBoard(snapshot({ worker: { reachable: true, version: "9.9.9", startedAt: "2026-11-30T08:00:00.000Z", heldUntil: null, lanes: light }, queued: [handOff] }));
    expect(lightHeld.sections["up-next"][0]).toMatchObject({ status: "paused", headline: { waitReason: "paused by the usage limit" } });
  });

  it("shows a hand-off waiting for the agent lane as working, in the agent lane, and says what it waits for", () => {
    const board = buildBoard(snapshot({ active: [held({ id: "a1", workflow: "update-branch", number: 42, lane: "hand-off", state: "waiting", startedAt: "2026-11-30T10:00:00.000Z" })] }));

    expect(board.sections.working[0]).toMatchObject({ status: "running", headline: { laneText: "Agent lane", waitReason: "merge checked, waiting for the agent lane" } });
  });

  it("names a hand-off's lane by where it is, or was: light until it is handed off, agent after", () => {
    const at = (state: HeldJobDetail["state"]) =>
      buildBoard(snapshot({ active: [held({ id: "a1", workflow: "update-branch", number: 42, lane: "hand-off", state, startedAt: "2026-11-30T10:00:00.000Z" })] })).sections.working[0]?.headline?.laneText;
    expect([at("light"), at("waiting"), at("agent")]).toEqual(["Light lane", "Agent lane", "Agent lane"]);

    const endedIn = (phases: EndedNotice["phases"]) =>
      buildBoard(snapshot({ recent: [ended({ id: "r1", workflow: "update-branch", number: 42, lane: "hand-off", phases })] })).sections.finished[0]?.headline?.laneText;
    expect(endedIn([{ name: "update-branch:merge", outcome: "ok" }])).toBe("Light lane");
    expect(endedIn([{ name: "update-branch:merge", outcome: "ok" }, { name: AGENT_LANE_PHASE, outcome: "ok" }, { name: "update-branch", outcome: "ok" }])).toBe("Agent lane");
    expect(HANDED_OFF_PHASE).toBe(AGENT_LANE_PHASE);
  });
});

describe("jobs and phases", () => {
  it("orders an item's jobs newest first, and each job's phases in execution order with the running one last", () => {
    const board = buildBoard(
      snapshot({
        active: [
          held({
            id: "fix",
            workflow: "fix",
            number: 42,
            branch: "agent/issue-15-x",
            state: "agent",
            startedAt: "2026-11-30T10:00:00.000Z",
            completedPhases: [
              { name: "gate", outcome: "ok" },
              { name: "checkout", outcome: "ok" },
            ],
            phase: { name: "toolchain", startedAt: "2026-11-30T10:02:00.000Z" },
          }),
        ],
        recent: [
          ended({ id: "review", workflow: "review", number: 42, branch: "agent/issue-15-x", startedAt: "2026-11-30T09:30:00.000Z" }),
          ended({
            id: "implement",
            workflow: "implement",
            number: 15,
            startedAt: "2026-11-30T09:00:00.000Z",
            phases: [
              { name: "gate", outcome: "ok" },
              { name: "implement", outcome: "ok" },
              { name: "conclude", outcome: "ok" },
            ],
          }),
        ],
      }),
    );
    const item = board.sections.working[0];

    expect(item?.jobs.map((job) => job.id)).toEqual(["fix", "review", "implement"]);
    expect(item?.jobs[0]?.phases).toEqual([
      { name: "gate", outcome: "ok", running: false },
      { name: "checkout", outcome: "ok", running: false },
      { name: "toolchain", startedAt: "2026-11-30T10:02:00.000Z", running: true },
    ]);
    expect(item?.headline).toMatchObject({ id: "fix", completedCount: 2, current: { name: "toolchain" }, startedAt: "2026-11-30T10:00:00.000Z" });
    expect(item?.jobs[2]?.phases.map((phase) => phase.name)).toEqual(["gate", "implement", "conclude"]);
  });
});

describe("an open card's order and its failures", () => {
  it("lists an item's jobs as a timeline, newest on top by when each entered, between its first and last points", () => {
    const board = buildBoard(
      snapshot({
        active: [held({ id: "run", workflow: "fix", number: 42, branch: "agent/issue-15-x", state: "agent", queuedAt: "2026-11-30T09:00:00.000Z", startedAt: "2026-11-30T10:10:00.000Z" })],
        queued: [held({ id: "next", workflow: "update-branch", number: 42, branch: "agent/issue-15-x", lane: "light", queuedAt: "2026-11-30T10:05:00.000Z", blockedByItem: true })],
        recent: [
          ended({ id: "old", workflow: "implement", number: 15, startedAt: "2026-11-30T08:00:00.000Z", endedAt: "2026-11-30T08:30:00.000Z" }),
          ended({ id: "mid", workflow: "review", number: 42, branch: "agent/issue-15-x", startedAt: "2026-11-30T08:40:00.000Z", endedAt: "2026-11-30T08:45:00.000Z" }),
        ],
      }),
    );
    const item = board.sections.working[0];

    // The running fix was queued before the update-branch queued behind it, so it sits below it.
    expect(item?.jobs.map((job) => job.id)).toEqual(["next", "run", "mid", "old"]);
    expect(item?.headline?.id).toBe("run");
    expect(item?.earliest).toEqual({ at: "2026-11-30T08:00:00.000Z", started: true });
    // Something on it is live, so it has no last point yet.
    expect(item?.lastEnded).toBeUndefined();
  });

  it("ends a finished item's timeline when its last job ended, and starts a queued-only one when it was queued", () => {
    const board = buildBoard(
      snapshot({
        queued: [held({ id: "q", workflow: "review", number: 7, queuedAt: "2026-11-30T10:05:00.000Z" })],
        recent: [
          ended({ id: "a", workflow: "implement", number: 15, startedAt: "2026-11-30T08:00:00.000Z", endedAt: "2026-11-30T08:30:00.000Z" }),
          ended({ id: "b", workflow: "review", number: 42, branch: "agent/issue-15-x", startedAt: "2026-11-30T08:20:00.000Z", endedAt: "2026-11-30T09:10:00.000Z" }),
        ],
      }),
    );

    expect(board.sections.finished[0]).toMatchObject({ earliest: { at: "2026-11-30T08:00:00.000Z", started: true }, lastEnded: "2026-11-30T09:10:00.000Z" });
    expect(board.sections["up-next"][0]?.earliest).toEqual({ at: "2026-11-30T10:05:00.000Z", started: false });
  });

  it("reads a queue position as a person does", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "101st", "111th"]);
  });

  it("marks a phase that failed as the worker decides it, and names an ended job's first failed phase as its cause", () => {
    const board = buildBoard(
      snapshot({
        recent: [
          ended({
            id: "r1",
            workflow: "implement",
            number: 88,
            outcome: "failed",
            phases: [
              { name: "prepare", outcome: "ok" },
              { name: "verify", outcome: "failure: npm run verify exited 1" },
              { name: "conclude", outcome: "not run: the run had ended" },
            ],
          }),
        ],
      }),
    );
    const job = board.sections.finished[0]?.headline;

    expect(job?.phases.map((phase) => phase.failed ?? false)).toEqual([false, true, true]);
    expect(job?.failure).toEqual({ name: "verify", outcome: "failure: npm run verify exited 1" });
  });

  it("reads a failed outcome as `service/worker.ts` does: a failure, a timeout, or a phase not run", () => {
    for (const outcome of ["failure: exit 1", "timed out", "not run: no token"]) expect(failedOutcome(outcome), outcome).toBe(true);
    for (const outcome of ["ok", "skipped", "refused: the run ends here", "", undefined]) expect(failedOutcome(outcome), String(outcome)).toBe(false);
  });

  it("gives a job that ended well no cause", () => {
    const board = buildBoard(snapshot({ recent: [ended({ id: "r1", workflow: "implement", number: 3 })] }));

    expect(board.sections.finished[0]?.headline?.failure).toBeUndefined();
  });
});

describe("lanes", () => {
  it("reads every lane the worker reports, however many, and never assumes two", () => {
    const three: LaneSummary[] = [...LANES, { name: "agent-2", label: "Agent 2", capacity: 2, active: 1, paused: true }];

    expect(laneSummaries(three)).toEqual([
      { name: "agent", text: "Agent lane 1/1", paused: false, label: "Agent lane", about: LANE_ABOUT.agent },
      { name: "light", text: "Light lane 0/1", paused: false, label: "Light lane", about: LANE_ABOUT.light },
      { name: "agent-2", text: "Agent 2 lane 1/2 · paused", paused: true, label: "Agent 2 lane" },
    ]);
    expect(laneSummaries([])).toEqual([]);
    expect(buildBoard(snapshot({ worker: { reachable: true, version: "9", startedAt: "2026-11-30T08:00:00.000Z", heldUntil: null, lanes: three } })).lanes).toHaveLength(3);
  });

  it("labels a lane's pill from the worker's own labels", () => {
    expect(laneLabel("agent", LANES)).toBe("Agent lane");
    expect(laneLabel("light", LANES)).toBe("Light lane");
    expect(laneLabel("hand-off", LANES)).toBe("Hand-off");
    expect(laneLabel("light", [])).toBe("Light lane");
  });

  it("says what every lane a job is shown in is, and nothing for a lane it does not know", () => {
    for (const lane of new Set(Object.values(WORKER_LANES).map((lane) => (lane === "hand-off" ? "light" : lane)))) expect(LANE_ABOUT[lane], lane).toMatch(/\S/);
    const board = buildBoard(snapshot({ queued: [held({ id: "q1", workflow: "fix", number: 8 }), held({ id: "q2", workflow: "fix", number: 9, lane: "other" as LaneName })] }));
    expect(board.sections["up-next"].map((item) => item.headline?.help)).toEqual([`Agent lane: ${LANE_ABOUT.agent}`, undefined]);
  });
});

describe("a step's name", () => {
  it("drops its job's own prefix and nothing else, on a live job, an ended one and its failure", () => {
    expect(stepName("implement", "implement:prepare")).toBe("prepare");
    expect(stepName("implement", "implement")).toBe("implement");
    expect(stepName("implement-prd", "implement-prd:catch-up")).toBe("catch-up");
    expect(stepName("implement", "implement-prd:catch-up")).toBe("implement-prd:catch-up");
    expect(stepName("fix", "checkout")).toBe("checkout");

    const live = buildBoard(
      snapshot({
        active: [
          held({ id: "a1", workflow: "implement", number: 5, state: "agent", startedAt: "2026-11-30T10:00:00.000Z", phase: { name: "implement", startedAt: "2026-11-30T10:05:00.000Z" }, completedPhases: [{ name: "implement:gate", outcome: "ok" }] }),
        ],
      }),
    ).sections.working[0]?.headline;
    expect([live?.current?.name, live?.phases.map((phase) => phase.name)]).toEqual(["implement", ["gate", "implement"]]);

    const ended = buildBoard(snapshot({ recent: [endedJob("fix", [{ name: "fix:gate", outcome: "ok" }, { name: "verify", outcome: "failure: exited 1" }])] })).sections.finished[0]?.headline;
    expect([ended?.phases.map((phase) => phase.name), ended?.failure?.name]).toEqual([["gate", "verify"], "verify"]);
  });
});

describe("a job's name", () => {
  it("is the GitHub label that starts its workflow, from the dispatcher's own table", () => {
    const tables = [...Object.entries(LABEL_KINDS.pull_request).map(([label, kind]) => [label, [kind]] as const), ...Object.entries(LABEL_KINDS.issues).map(([label, kind]) => [label, [kind]] as const)];
    for (const [label, kinds] of tables) for (const kind of kinds) expect(jobLabel(kind), kind).toBe(label);
    for (const kind of Object.keys(WORKER_LANES)) expect(tables.some(([label]) => label === jobLabel(kind)), kind).toBe(true);
    expect(buildBoard(snapshot({ recent: [ended({ id: "r1", workflow: "implement-prd", number: 880 })] })).sections.finished[0]?.headline?.label).toBe("agent:implement");
  });
});

describe("links", () => {
  it("builds GitHub's issue and pull request URLs", () => {
    expect(githubUrl("owner/repo", "issue", 15)).toBe("https://github.com/owner/repo/issues/15");
    expect(githubUrl("my-org/my.repo_x", "pr", 42)).toBe("https://github.com/my-org/my.repo_x/pull/42");
  });

  it("builds none from a repository or a number that is not one", () => {
    for (const repo of ["owner", "owner/repo/extra", "../x", "owner/..", "javascript:alert(1)//x", "owner/re po", "https://evil.example/x"]) {
      expect(githubUrl(repo, "issue", 1), repo).toBeUndefined();
    }
    for (const number of [0, -1, 1.5, Number.NaN]) expect(githubUrl("owner/repo", "pr", number), String(number)).toBeUndefined();
  });

  it("keeps an item's ref without a link where its repository is not owner/name", () => {
    const board = buildBoard(snapshot({ recent: [ended({ id: "r1", workflow: "implement", number: 3, repo: "not a repo" })] }));

    expect(board.sections.finished[0]?.links).toEqual([{ text: "Issue #3" }]);
  });
});

describe("the top bar's pill", () => {
  it("says Disconnected, Worker unreachable, Agent lane paused or Online, in that order", () => {
    const paused = snapshot({ worker: { reachable: true, version: "9", startedAt: "2026-11-30T08:00:00.000Z", heldUntil: "2026-11-30T12:00:00.000Z", lanes: [{ ...LANES[0]!, paused: true }] } });

    expect(connectionPill(snapshot(), false).text).toBe("Disconnected");
    expect(connectionPill(snapshot({ worker: { reachable: false, error: "ECONNREFUSED", heldUntil: null, lanes: [] } }), true).text).toBe("Worker unreachable");
    expect(connectionPill(paused, true)).toEqual({ state: "paused", text: "Agent lane paused" });
    expect(connectionPill(snapshot(), true)).toEqual({ state: "online", text: "Online" });
  });
});

const PAUSED_LANES: readonly LaneSummary[] = LANES.map((lane) => (lane.name === "agent" ? { ...lane, paused: true } : lane));
const pausedWorker = { reachable: true, version: "9.9.9", startedAt: "2026-11-30T08:00:00.000Z", heldUntil: "2026-11-30T12:00:00.000Z", lanes: PAUSED_LANES } as const;
const unreachableWorker = { reachable: false, error: "the worker could not be reached: connect ECONNREFUSED", heldUntil: null, lanes: [] } as const;

describe("the repository filter", () => {
  const several = () =>
    snapshot({
      attention: [{ repo: "owner/c", number: 5, label: "agent:implement", dispatches: 2, told: true }],
      active: [held({ id: "a1", workflow: "implement", number: 1, repo: "owner/b", state: "agent", startedAt: "2026-11-30T10:00:00.000Z" })],
      queued: [held({ id: "q1", workflow: "implement", number: 2, repo: "owner/b" })],
      recent: [ended({ id: "r1", workflow: "implement", number: 3, repo: "owner/a" }), ended({ id: "r2", workflow: "review", number: 9, repo: "owner/b", branch: "agent/issue-1-x" })],
    });

  it("offers All repositories, with no count, then only each repository with an item in the snapshot, with its count", () => {
    const board = buildBoard(several());

    expect(board.filter).toEqual({
      selected: ALL_REPOSITORIES,
      options: [
        { value: ALL_REPOSITORIES, text: "All repositories" },
        { value: "owner/a", text: "owner/a (1)", count: 1 },
        { value: "owner/b", text: "owner/b (2)", count: 2 },
        { value: "owner/c", text: "owner/c (1)", count: 1 },
      ],
    });
    expect(buildBoard(snapshot()).filter.options).toEqual([{ value: ALL_REPOSITORIES, text: "All repositories" }]);
  });

  it("filters all four sections to the selected repository's items", () => {
    const sections = (repo: string) => Object.fromEntries(Object.entries(buildBoard(several(), { repo }).sections).map(([section, items]) => [section, items.map((item) => item.key)]));

    expect(sections("owner/b")).toEqual({ "needs-you": [], working: ["owner/b#issue:1"], "up-next": ["owner/b#issue:2"], finished: [] });
    expect(sections("owner/c")).toEqual({ "needs-you": ["owner/c#issue:5"], working: [], "up-next": [], finished: [] });
    expect(sections("owner/a")).toEqual({ "needs-you": [], working: [], "up-next": [], finished: ["owner/a#issue:3"] });
    expect(buildBoard(several(), { repo: "owner/b" }).filter.selected).toBe("owner/b");
    // The options stay every repository's, whichever is selected.
    expect(buildBoard(several(), { repo: "owner/b" }).filter.options).toHaveLength(4);
  });

  it("falls back to All repositories where the selected one has no item left", () => {
    const board = buildBoard(several(), { repo: "owner/gone" });

    expect(board.filter.selected).toBe(ALL_REPOSITORIES);
    expect(Object.values(board.sections).flat()).toHaveLength(4);
  });
});

describe("skipped jobs", () => {
  it("counts each item's skipped jobs, hides them from its open card by default, and shows them when asked", () => {
    const board = buildBoard(
      snapshot({
        recent: [
          ended({ id: "r3", workflow: "merge", number: 42, branch: "agent/issue-15-x", outcome: "skipped", startedAt: "2026-11-30T09:40:00.000Z" }),
          ended({ id: "r2", workflow: "review", number: 42, branch: "agent/issue-15-x", outcome: "ok", startedAt: "2026-11-30T09:30:00.000Z" }),
          ended({ id: "r1", workflow: "implement", number: 15, outcome: "skipped", startedAt: "2026-11-30T09:00:00.000Z" }),
          ended({ id: "r4", workflow: "implement", number: 16, outcome: "ok" }),
        ],
      }),
    );
    const item = board.sections.finished.find((each) => each.key === `${REPO}#issue:15`)!;

    expect(item.skipped).toBe(2);
    expect(visibleJobs(item, false).map((job) => job.id)).toEqual(["r2"]);
    expect(visibleJobs(item, true).map((job) => job.id)).toEqual(["r3", "r2", "r1"]);
    expect(board.sections.finished.find((each) => each.key === `${REPO}#issue:16`)?.skipped).toBe(0);
  });

  it("heads a finished item with its newest job that was not skipped, and with a skipped one only where all were", () => {
    const board = buildBoard(
      snapshot({
        recent: [
          ended({ id: "gate", workflow: "merge", number: 42, branch: "agent/issue-15-x", outcome: "skipped", startedAt: "2026-11-30T09:40:00.000Z" }),
          ended({ id: "review", workflow: "review", number: 42, branch: "agent/issue-15-x", outcome: "ok", startedAt: "2026-11-30T09:30:00.000Z" }),
          ended({ id: "only", workflow: "implement", number: 16, outcome: "skipped" }),
        ],
      }),
    );

    expect(board.sections.finished.find((each) => each.key === `${REPO}#issue:15`)).toMatchObject({ status: "passed", headline: { id: "review" } });
    expect(board.sections.finished.find((each) => each.key === `${REPO}#issue:16`)).toMatchObject({ status: "skipped", headline: { id: "only" } });
  });
});

describe("a usage-limit pause", () => {
  it("gives the paused lane its own card in Working now, beside a Light lane job still running", () => {
    const board = buildBoard(
      snapshot({
        worker: pausedWorker,
        active: [held({ id: "a1", workflow: "follow-ups", number: 7, lane: "light", state: "light", startedAt: "2026-11-30T10:00:00.000Z" })],
        queued: [held({ id: "q1", workflow: "merge", number: 8, lane: "light" }), held({ id: "q2", workflow: "fix", number: 9, lane: "agent" })],
      }),
    );

    expect(board.paused).toEqual([{ name: "agent", text: "Agent lane", help: `Agent lane: ${LANE_ABOUT.agent}`, until: "2026-11-30T12:00:00.000Z" }]);
    expect(board.sections.working.map((item) => [item.ref, item.status])).toEqual([["PR #7", "running"]]);
    expect(board.sections["up-next"].map((item) => [item.ref, item.status])).toEqual([
      ["PR #8", "queued"],
      ["PR #9", "paused"],
    ]);
  });

  it("reads a hold on no lane by name as the agent lane's", () => {
    const board = buildBoard(snapshot({ worker: { ...pausedWorker, lanes: LANES }, queued: [held({ id: "q1", workflow: "fix", number: 9, lane: "agent" })] }));

    expect(board.paused.map((lane) => lane.name)).toEqual(["agent"]);
    expect(board.sections["up-next"][0]?.status).toBe("paused");
    expect(buildBoard(snapshot()).paused).toEqual([]);
  });

  it("shows a red banner counting down to the reset, and a red pill", () => {
    expect(banners(snapshot({ worker: pausedWorker }), { connected: true })).toEqual([
      { kind: "paused", text: "Claude usage limit: the Agent lane is paused.", until: "2026-11-30T12:00:00.000Z" },
    ]);
    expect(connectionPill(snapshot({ worker: pausedWorker }), true)).toEqual({ state: "paused", text: "Agent lane paused" });
    expect(banners(snapshot(), { connected: true })).toEqual([]);
  });
});

describe("an unreachable worker", () => {
  it("shows a red banner with its error", () => {
    expect(banners(snapshot({ worker: unreachableWorker }), { connected: true })).toEqual([
      { kind: "unreachable", text: UNREACHABLE_TEXT, error: "the worker could not be reached: connect ECONNREFUSED", hint: WORKER_HINT },
    ]);
  });

  it("makes Working now and Up next unavailable, never drawing a job as live, and keeps Needs you and Recently finished", () => {
    const board = buildBoard(
      snapshot({
        worker: unreachableWorker,
        // A snapshot the door never sends, holding jobs anyway: still none is drawn as live.
        active: [held({ id: "a1", workflow: "implement", number: 1, state: "agent", startedAt: "2026-11-30T10:00:00.000Z" })],
        queued: [held({ id: "q1", workflow: "implement", number: 2 })],
        attention: [{ repo: REPO, number: 5, label: "agent:implement", dispatches: 2, told: true }],
        recent: [ended({ id: "r1", workflow: "implement", number: 3 })],
      }),
    );

    expect(board.unreachable).toBe("the worker could not be reached: connect ECONNREFUSED");
    expect(board.sections.working).toEqual([]);
    expect(board.sections["up-next"]).toEqual([]);
    expect(board.sections["needs-you"].map((item) => item.key)).toEqual([`${REPO}#issue:5`]);
    expect(board.sections.finished.map((item) => item.key)).toEqual([`${REPO}#issue:3`]);
    expect(board.paused).toEqual([]);
    expect(buildBoard(snapshot()).unreachable).toBeUndefined();
  });
});

describe("what a banner says to do", () => {
  it("names the command that shows the loop's state, on whatever host runs the service, for both outages", () => {
    expect(WORKER_HINT).toMatch(/: agent-service\.sh status$/);
    expect(DISPATCHER_HINT).toMatch(/: agent-service\.sh status$/);
    // The service is host-agnostic (ADR 0011): no hint names one host.
    for (const hint of [WORKER_HINT, DISPATCHER_HINT]) expect(hint).not.toMatch(/Unraid/);
  });

  it("leads an unreachable worker with words, not the socket's error", () => {
    expect(UNREACHABLE_TEXT).not.toMatch(/ECONN|:\d+/);
  });
});

describe("a dropped stream", () => {
  it("shows only a red Disconnected banner, ticking from the last update", () => {
    expect(banners(snapshot({ worker: unreachableWorker }), { connected: false, lastUpdate: "2026-11-30T10:05:00.000Z" })).toEqual([
      { kind: "disconnected", text: DISCONNECTED_TEXT, hint: DISPATCHER_HINT, since: "2026-11-30T10:05:00.000Z" },
    ]);
    expect(banners(undefined, { connected: false })).toEqual([{ kind: "disconnected", text: DISCONNECTED_TEXT, hint: DISPATCHER_HINT }]);
    expect(connectionPill(snapshot(), false)).toEqual({ state: "disconnected", text: "Disconnected" });
    expect(connectionPill(undefined, false)).toEqual({ state: "disconnected", text: "Disconnected" });
  });

  it("says the board below it is the last update, not live", () => {
    expect(DISCONNECTED_TEXT).toMatch(/^Disconnected from the dispatcher; reconnecting\. .*not live\.$/);
  });

  // fu-6117b381: the door's first event can wait HELD_TIMEOUT_MS for a worker that never answers.
  it("says Connecting, with no banner, while the stream is open but has sent no snapshot yet", () => {
    expect(banners(undefined, { connected: true })).toEqual([]);
    expect(connectionPill(undefined, true)).toEqual({ state: "connecting", text: "Connecting" });
  });
});

describe("Recently finished's reach", () => {
  it("says the dispatcher keeps as many ended jobs as it does", () => {
    const board = readFileSync(new URL("../../service/ui/board.js", import.meta.url), "utf8");
    expect(/^const RECENT_RUNS = (\d+);$/m.exec(board)?.[1]).toBe(String(RECENT_RUNS));
  });
});

describe("the browser tab's title", () => {
  const ask = (number: number, repo = REPO) => ({ repo, number, label: "agent:implement", dispatches: 3, told: true });

  it("is the board's name while nothing needs saying, or before the first snapshot", () => {
    expect(pageTitle(snapshot(), true)).toBe(BOARD_TITLE);
    expect(pageTitle(undefined, true)).toBe(BOARD_TITLE);
  });

  it("counts what needs the reader, over every repository", () => {
    expect(pageTitle(snapshot({ attention: [ask(5), ask(9, "other/repo")] }), true)).toBe(`(2) Needs you · ${BOARD_TITLE}`);
  });

  it("says the worker is unreachable after the count, and only Disconnected when the stream is lost", () => {
    const worker = { reachable: false as const, error: "connect ECONNREFUSED", heldUntil: null, lanes: [] };
    expect(pageTitle(snapshot({ worker, attention: [ask(5)] }), true)).toBe(`(1) Needs you · Worker unreachable · ${BOARD_TITLE}`);
    expect(pageTitle(snapshot({ attention: [ask(5)] }), false)).toBe(`Disconnected · ${BOARD_TITLE}`);
  });
});

describe("#job-<id>", () => {
  it("reads the job id off the fragment serviceRunUrl writes, and nothing off any other", () => {
    const id = "bb9f4664-5950-49ae-8432-4c30e15659c9";
    expect(jobFromHash(new URL(serviceRunUrl("loop[bot]", id)).hash)).toBe(id);
    expect(jobFromHash(new URL(serviceRunUrl("loop", "a b/c")).hash)).toBe("a b/c");
    for (const hash of ["", "#", "#job-", "#jobs-1", "#item-1", "#job-%E0%A4%A"]) expect(jobFromHash(hash), hash).toBeUndefined();
  });

  it("finds the item holding a job that is running, queued or ended, in any repository", () => {
    const found = snapshot({
      active: [held({ id: "a1", workflow: "fix", number: 42, branch: "agent/issue-15-x", state: "agent", startedAt: "2026-11-30T10:00:00.000Z" })],
      queued: [held({ id: "q1", workflow: "implement", number: 2, repo: "owner/other" })],
      recent: [ended({ id: "r1", workflow: "implement", number: 15, outcome: "skipped" }), ended({ id: "r2", workflow: "implement", number: 3, repo: "owner/third" })],
    });

    expect(findJob(found, "a1")).toEqual({ key: `${REPO}#issue:15`, repo: REPO, section: "working", status: "running" });
    expect(findJob(found, "r1")).toEqual({ key: `${REPO}#issue:15`, repo: REPO, section: "working", status: "skipped" });
    expect(findJob(found, "q1")).toEqual({ key: "owner/other#issue:2", repo: "owner/other", section: "up-next", status: "queued" });
    expect(findJob(found, "r2")).toEqual({ key: "owner/third#issue:3", repo: "owner/third", section: "finished", status: "passed" });
    expect(findJob(found, "nope")).toBeUndefined();
  });
});

describe("formatDuration", () => {
  it("reads seconds, minutes and hours at a glance", () => {
    expect([0, 42_000, 185_000, 3_725_000, -5].map(formatDuration)).toEqual(["0s", "42s", "3m 05s", "1h 02m", "0s"]);
  });
});

/** An `EventSource` as the board sees one: its listeners, its `readyState`, and whether it was closed. */
class FakeSource {
  readyState = 0;
  closed = false;
  readonly listeners = new Map<string, ((event: { data?: string }) => void)[]>();
  addEventListener(type: string, listener: (event: { data?: string }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, event: { data?: string } = {}): void {
    if (type === "open") this.readyState = 1;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

/** The board's connection over fake sources: each opened, every `connected` heard, every read, and every wait asked for. */
const listening = () => {
  const sources: FakeSource[] = [];
  const heard: boolean[] = [];
  const shown: StatusSnapshot[] = [];
  const waits: { then: () => void; ms: number }[] = [];
  let reads = 0;
  listen({
    source: () => {
      const made = new FakeSource();
      sources.push(made);
      return made;
    },
    show: (seen: StatusSnapshot) => void shown.push(seen),
    connected: (open: boolean) => void heard.push(open),
    read: () => void (reads += 1),
    later: (then: () => void, ms: number) => void waits.push({ then, ms }),
  });
  return { sources, heard, shown, waits, reads: () => reads };
};

describe("listen, the board's live connection", () => {
  it("shows each status event and says the stream is open", () => {
    const live = listening();
    live.sources[0]?.emit("open");
    live.sources[0]?.emit("status", { data: JSON.stringify(snapshot()) });
    expect(live.heard).toEqual([true, true]);
    expect(live.shown).toEqual([snapshot()]);
  });

  it("leaves a stream the browser is reopening to the browser, and reads once meanwhile", () => {
    const live = listening();
    live.sources[0]?.emit("open");
    // A dropped connection: the browser sets CONNECTING and retries by itself.
    live.sources[0]!.readyState = 0;
    live.sources[0]?.emit("error");
    expect(live.heard).toEqual([true, false]);
    expect(live.reads()).toBe(1);
    expect(live.sources).toHaveLength(1);
    expect(live.waits).toEqual([]);
  });

  it("opens the stream again itself, backing off, where an answer that is not 200 closed it for good", () => {
    const live = listening();
    // A 503 past MAX_EVENT_CLIENTS, or a proxy's 502: the browser fails the stream, CLOSED, and never retries.
    for (const [attempt, ms] of RETRY_MS.entries()) {
      const failed = live.sources[attempt]!;
      failed.readyState = 2;
      failed.emit("error");
      expect(failed.closed).toBe(true);
      expect(live.waits.map((wait) => wait.ms)).toEqual(RETRY_MS.slice(0, attempt + 1));
      live.waits[attempt]?.then();
      expect(live.sources).toHaveLength(attempt + 2);
    }
    // Past the last step it waits the longest, and an open stream starts the steps again.
    const last = live.sources.at(-1)!;
    last.readyState = 2;
    last.emit("error");
    expect(live.waits.at(-1)?.ms).toBe(RETRY_MS.at(-1));
    live.waits.at(-1)?.then();
    live.sources.at(-1)?.emit("open");
    const reopened = live.sources.at(-1)!;
    reopened.readyState = 2;
    reopened.emit("error");
    expect(live.waits.at(-1)?.ms).toBe(RETRY_MS[0]);
    expect(live.reads()).toBe(RETRY_MS.length + 2);
  });
});
