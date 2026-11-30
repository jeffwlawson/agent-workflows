import * as fs from "node:fs";
import { request, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDispatcher, type AppGitHub, type StatusSnapshot } from "../../service/dispatcher.js";
import { sign, SIGNATURE_HEADER, type Job } from "../../service/job.js";
import { CONTENT_SECURITY_POLICY, KEEPALIVE_MS, MAX_EVENT_CLIENTS, STATUS_POLL_MS, statusDoor } from "../../service/status-door.js";
import { admit, heldDoor, jobDoor, lanes } from "../../service/worker.js";
import { ORCHESTRATOR_VARIABLE, REVIEW_LABEL, SERVICE_ORCHESTRATOR } from "../../shared/record.js";

/**
 * The status door (#883), observed over real HTTP: the door listening on an
 * ephemeral loopback port, over a real dispatcher whose held-door question
 * reaches the worker's real held door and lanes. What is asserted is each
 * answer and event, and what reached the worker's held door.
 */

const WEBHOOK_SECRET = "the-webhook-secret";
const WORKER_SECRET = "the-worker-secret";
const REPO = "owner/repo";
const HEAD = "a".repeat(40);
const STATUS_HOST = "status.lan";

const servers: Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const github: AppGitHub = {
  app: async () => ({ slug: "loop-app", owner: "owner", permissions: {}, events: [] }),
  installation: async () => "owner",
  variable: async (_, name) => (name === ORCHESTRATOR_VARIABLE ? SERVICE_ORCHESTRATOR : undefined),
  permission: async () => "write",
  mint: async () => ({ token: "a-token", expiresAt: "2026-10-11T13:00:00Z" }),
  installations: async () => [],
  repositories: async () => [],
  labelled: async () => [],
  mergedLabelled: async () => [],
  labeller: async () => undefined,
  comments: async () => [],
  defaultBranch: async () => "main",
  pullsAt: async () => [],
  comment: async () => {},
  repoLabels: async () => [],
  createLabel: async () => {},
  editLabel: async () => {},
  labels: async () => [],
  deliveries: async () => [],
  redeliver: async () => {},
};

/** A dispatcher over the real worker's doors and lanes, and the status door over it, listening. */
const setup = async () => {
  const worker = { down: false, asked: [] as string[], hold: undefined as Promise<void> | undefined };
  const queue = lanes(
    () => new Promise<void>(() => {}),
    () => {},
  );
  const jobs = jobDoor({ secret: WORKER_SECRET, version: "9.9.9", accept: (job) => void admit(queue, job) });
  const held = heldDoor({
    secret: WORKER_SECRET,
    held: queue.held,
    drop: queue.drop,
    reply: () => ({ version: "9.9.9", startedAt: "2026-10-11T12:00:00.000Z", heldUntil: queue.heldUntil()?.toISOString() ?? null, ...queue.report() }),
  });
  let ids = 0;
  const dispatcher = createDispatcher({
    github,
    postJob: async (body, headers) => jobs({ headers, body: Buffer.from(body) }).status,
    askHeld: async (body, headers) => {
      worker.asked.push(body);
      if (worker.hold !== undefined) await worker.hold;
      if (worker.down) throw new Error("connect ECONNREFUSED");
      return held({ headers, body: Buffer.from(body) });
    },
    log: () => {},
    webhookSecret: WEBHOOK_SECRET,
    workerSecret: WORKER_SECRET,
    owners: ["owner"],
    deadlineMarginMinutes: 30,
    scanLimit: 2,
    mergedWindowDays: 7,
    redeliveryWindowMinutes: 30,
    version: "9.9.9",
    instance: "dispatcher-1",
    newId: () => `job-${(ids += 1)}`,
  });
  const server = statusDoor({ source: dispatcher, host: STATUS_HOST, log: () => {} });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { dispatcher, queue, worker, port };
};

type Setup = Awaited<ReturnType<typeof setup>>;

/** One request to the door, and its whole answer. */
const ask = (
  s: Setup,
  path: string,
  { method = "GET", headers = {} }: { method?: string; headers?: Readonly<Record<string, string>> } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> =>
  new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port: s.port, path, method, headers: { host: `127.0.0.1:${s.port}`, ...headers } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    sent.on("error", reject);
    sent.end();
  });

/** An open event stream: its answer's head, the events and comments it has sent, and a way to wait for one and to close it. */
const subscribe = (s: Setup, headers: Readonly<Record<string, string>> = {}) =>
  new Promise<{
    status: number;
    headers: IncomingHttpHeaders;
    blocks: string[];
    statuses: () => StatusSnapshot[];
    until: (count: (blocks: readonly string[]) => boolean) => Promise<void>;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port: s.port, path: "/api/events", headers: { host: `localhost:${s.port}`, ...headers } }, (response) => {
      const blocks: string[] = [];
      let buffer = "";
      const waiters: (() => void)[] = [];
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        buffer += chunk;
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        blocks.push(...parts);
        for (const waiter of waiters.splice(0)) waiter();
      });
      const until = (done: (blocks: readonly string[]) => boolean): Promise<void> =>
        new Promise((settle) => {
          const check = (): void => (done(blocks) ? settle() : void waiters.push(check));
          check();
        });
      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        blocks,
        statuses: () => blocks.filter((block) => block.startsWith("event: status\n")).map((block) => JSON.parse(block.slice(block.indexOf("data: ") + 6)) as StatusSnapshot),
        until,
        close: () =>
          new Promise((done) => {
            response.on("close", () => done());
            sent.destroy();
          }),
      });
    });
    sent.on("error", reject);
    sent.end();
  });

const statusEvents = (count: number) => (blocks: readonly string[]) => blocks.filter((block) => block.startsWith("event: status\n")).length >= count;

/** A signed `agent:review` delivery for pull request 7, as GitHub sends it. */
const deliverReview = async (s: Setup, pr = 7) => {
  const body = Buffer.from(
    JSON.stringify({
      action: "labeled",
      label: { name: REVIEW_LABEL },
      sender: { login: "maintainer" },
      repository: { full_name: REPO },
      pull_request: { number: pr, title: "Fix a thing", state: "open", merged: false, head: { ref: `agent/issue-${pr}-a-thing`, sha: HEAD, repo: { full_name: REPO } }, base: { ref: "main" } },
    }),
  );
  const { outcome } = s.dispatcher.delivery({ headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(WEBHOOK_SECRET, body) }, body });
  return outcome;
};

const signedNotice = (notice: unknown) => {
  const body = JSON.stringify(notice);
  return { headers: { [SIGNATURE_HEADER]: sign(WORKER_SECRET, body) }, body: Buffer.from(body) };
};

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
};

describe("the status door's routes", () => {
  it("answers GET /health with 200 ok, and HEAD with its head alone", async () => {
    const s = await setup();
    expect(await ask(s, "/health")).toMatchObject({ status: 200, body: '"ok"\n' });
    expect(await ask(s, "/health", { method: "HEAD" })).toMatchObject({ status: 200, body: "" });
  });

  it("answers GET /api/status with the live snapshot of the worker's real lanes", async () => {
    const s = await setup();
    expect(await deliverReview(s, 7)).toMatch(/^dispatched /);
    expect(await deliverReview(s, 8)).toMatch(/^dispatched /);

    const answer = await ask(s, "/api/status");

    expect(answer.status).toBe(200);
    expect(answer.headers["content-type"]).toBe("application/json");
    const snapshot = JSON.parse(answer.body) as StatusSnapshot;
    expect(snapshot.worker).toMatchObject({ reachable: true, version: "9.9.9" });
    expect(snapshot.active).toEqual([expect.objectContaining({ id: "job-1", workflow: "review", number: 7, title: "Fix a thing", state: "agent" })]);
    expect(snapshot.queued).toEqual([expect.objectContaining({ id: "job-2", number: 8, state: "queued" })]);
    expect(snapshot.dispatcher).toMatchObject({ version: "9.9.9", instance: "dispatcher-1" });
  });

  it("says the worker is unreachable, and shows no job it remembers posting as live", async () => {
    const s = await setup();
    await deliverReview(s);
    s.worker.down = true;

    const snapshot = JSON.parse((await ask(s, "/api/status")).body) as StatusSnapshot;

    expect(snapshot.worker).toEqual({ reachable: false, error: "the worker could not be reached: connect ECONNREFUSED", heldUntil: null, lanes: [] });
    expect(snapshot.active).toEqual([]);
    expect(snapshot.queued).toEqual([]);
  });

  it("serves the board at /, and its stylesheet and modules beside it, each with its type and the strict headers", async () => {
    const s = await setup();
    const served = {
      "/": ["index.html", "text/html; charset=utf-8"],
      "/board.css": ["board.css", "text/css; charset=utf-8"],
      "/board.js": ["board.js", "text/javascript; charset=utf-8"],
      "/view.js": ["view.js", "text/javascript; charset=utf-8"],
      "/theme.js": ["theme.js", "text/javascript; charset=utf-8"],
    } as const;
    for (const [path, [file, type]] of Object.entries(served)) {
      const answer = await ask(s, path);
      expect(answer.status, path).toBe(200);
      expect(answer.headers["content-type"], path).toBe(type);
      expect(answer.headers["content-security-policy"], path).toBe(CONTENT_SECURITY_POLICY);
      expect(answer.headers["x-content-type-options"], path).toBe("nosniff");
      expect(answer.headers["access-control-allow-origin"], path).toBeUndefined();
      expect(answer.body, path).toBe(fs.readFileSync(new URL(`../../service/ui/${file}`, import.meta.url), "utf8"));
      expect(await ask(s, path, { method: "HEAD" }), path).toMatchObject({ status: 200, body: "" });
    }
    // Every file the board is made of is one the door serves, and the type contract is not.
    const files = fs.readdirSync(new URL("../../service/ui/", import.meta.url)).filter((file) => !file.endsWith(".d.ts"));
    expect(files.sort()).toEqual(Object.values(served).map(([file]) => file).sort());
  });

  it("links only what the door serves, from its own origin", async () => {
    const s = await setup();
    const page = (await ask(s, "/")).body;
    expect([...page.matchAll(/(?:src|href)="([^"]*)"/g)].map((match) => match[1]).sort()).toEqual(["/board.css", "/board.js", "/theme.js"]);
    const board = (await ask(s, "/board.js")).body;
    expect([...board.matchAll(/^import .* from "([^"]*)";$/gm)].map((match) => match[1])).toEqual(["./view.js"]);
    for (const path of ["/", "/board.css", "/board.js", "/view.js", "/theme.js"]) {
      const body = (await ask(s, path)).body;
      expect(body, path).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
      expect(body, path).not.toMatch(/(?:src=|href=|url\(|@import|from )["']?(?:https?:)?\/\//);
    }
  });

  it("serves the top bar's repository filter, on All repositories, and a place for the red banners", async () => {
    const s = await setup();
    const page = (await ask(s, "/")).body;

    expect(page).toMatch(/<select id="repo" data-all="true">\s*<option value="" class="all">All repositories<\/option>\s*<\/select>/);
    expect(page).not.toMatch(/<optgroup/);
    expect(page).toMatch(/<div class="banners" id="banners"><\/div>/);
    const board = (await ask(s, "/board.js")).body;
    // The board follows a #job-<id> fragment, on load and when it changes.
    expect(board).toMatch(/jobFromHash\(location\.hash\)/);
    expect(board).toMatch(/addEventListener\("hashchange", /);
  });

  it("serves the theme switch, System by default, and applies a remembered theme before the stylesheet", async () => {
    const s = await setup();
    const page = (await ask(s, "/")).body;
    expect(page.indexOf('<script src="/theme.js"></script>')).toBeLessThan(page.indexOf('<link rel="stylesheet" href="/board.css" />'));
    expect([...page.matchAll(/<input type="radio" name="theme" value="(\w+)"( checked)? \/>/g)].map((match) => [match[1], match[2] !== undefined])).toEqual([
      ["system", true],
      ["light", false],
      ["dark", false],
    ]);
    const theme = (await ask(s, "/theme.js")).body;
    // A classic script, not a module, so it runs before the page draws; every use of storage is guarded.
    expect(theme).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(theme.match(/localStorage\./g)).toHaveLength(3);
    expect(theme.match(/try \{/g)).toHaveLength(2);
 
    // Dark comes from two blocks, the browser's preference and Dark chosen: they set the same colours.
    const css = (await ask(s, "/board.css")).body;
    const tokens = (block: string | undefined) => [...(block ?? "").matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => `${match[1]}=${match[2]}`);
    const preferred = tokens(/:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/.exec(css)?.[1]);
    const chosen = tokens(/:root\[data-theme="dark"\] \{([^}]*)\}/.exec(css)?.[1]);
    expect(preferred.length).toBeGreaterThan(5);
    expect(chosen).toEqual(preferred);
  });

  it("answers 404 on any other path", async () => {
    const s = await setup();
    for (const path of ["/index.html", "/view.d.ts", "/ui/view.js", "/../status-door.ts", "/github", "/token", "/api", "/api/jobs", "/held"]) expect((await ask(s, path)).status, path).toBe(404);
  });
});

describe("the status door's read-only hardening", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("refuses %s with 405, on every route", async (method) => {
    const s = await setup();
    for (const path of ["/health", "/api/status", "/api/events", "/"]) {
      const answer = await ask(s, path, { method });
      expect(answer.status, path).toBe(405);
      expect(answer.headers.allow).toBe("GET, HEAD");
    }
  });

  it("sends the strict security headers on every answer, no-store on /api/, and never Access-Control-Allow-Origin", async () => {
    const s = await setup();
    const answers = { health: await ask(s, "/health"), status: await ask(s, "/api/status", { headers: { origin: "https://evil.example" } }), missing: await ask(s, "/nope") };
    for (const [name, answer] of Object.entries(answers)) {
      expect(answer.headers["content-security-policy"], name).toBe(CONTENT_SECURITY_POLICY);
      expect(answer.headers["x-content-type-options"], name).toBe("nosniff");
      expect(answer.headers["referrer-policy"], name).toBe("no-referrer");
      expect(answer.headers["access-control-allow-origin"], name).toBeUndefined();
    }
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(answers.status.headers["cache-control"]).toBe("no-store");
  });

  it.each(["evil.example", "evil.example:8792", "127.0.0.1.evil.example", "ts.net", "box.ts.net.evil.example", "evil.example/.ts.net", "evil.example@box.ts.net", ".ts.net", "status.lan.evil.example"])(
    "refuses a Host of %s with 403, on every route",
    async (host) => {
      const s = await setup();
      for (const path of ["/health", "/api/status", "/api/events"]) expect((await ask(s, path, { headers: { host } })).status, path).toBe(403);
    },
  );

  it.each(["127.0.0.1", "localhost", "[::1]", "box.tail1234.ts.net", "BOX.TAIL1234.TS.NET", STATUS_HOST])("answers a Host of %s, with or without a port", async (name) => {
    const s = await setup();
    expect((await ask(s, "/api/status", { headers: { host: name } })).status).toBe(200);
    expect((await ask(s, "/api/status", { headers: { host: `${name}:${s.port}` } })).status).toBe(200);
  });

  it("refuses Sec-Fetch-Site: cross-site on /api/ with 403, and answers same-origin, none and no header", async () => {
    const s = await setup();
    expect((await ask(s, "/api/status", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await ask(s, "/api/events", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    for (const site of ["same-origin", "none"]) expect((await ask(s, "/api/status", { headers: { "sec-fetch-site": site } })).status, site).toBe(200);
    expect((await ask(s, "/api/status")).status).toBe(200);
  });
});

describe("the status door's event stream", () => {
  it("sends its head at once, before any snapshot is read, then a status event", async () => {
    const s = await setup();
    let release = (): void => {};
    s.worker.hold = new Promise<void>((resolve) => (release = resolve));

    const stream = await subscribe(s);

    expect(stream.status).toBe(200);
    expect(stream.headers["content-type"]).toBe("text/event-stream");
    expect(stream.headers["x-accel-buffering"]).toBe("no");
    expect(stream.headers["cache-control"]).toBe("no-store");
    expect(stream.headers["access-control-allow-origin"]).toBeUndefined();
    expect(stream.blocks).toEqual([]);
    release();
    await stream.until(statusEvents(1));
    expect(stream.statuses()[0]?.worker.reachable).toBe(true);
    await stream.close();
  });

  it("pushes a fresh snapshot at once on a dispatch, a job's end and the worker's start", async () => {
    const s = await setup();
    const stream = await subscribe(s);
    await stream.until(statusEvents(1));

    await deliverReview(s);
    await stream.until((blocks) => stream.statuses().some((snapshot) => snapshot.active.some((job) => job.id === "job-1")) && blocks.length > 0);

    s.dispatcher.ended(
      signedNotice({
        id: "job-1",
        workflow: "review",
        repo: REPO,
        number: 7,
        lane: "agent",
        startedAt: "2026-10-11T12:01:00.000Z",
        endedAt: "2026-10-11T12:05:00.000Z",
        outcome: "ok",
        phases: [],
      }),
    );
    await stream.until(() => stream.statuses().some((snapshot) => snapshot.recent.some((run) => run.id === "job-1")));

    const before = stream.statuses().length;
    await s.dispatcher.started(signedNotice({ version: "9.9.9" })).scanned;
    await stream.until(statusEvents(before + 1));
    await stream.close();
  });

  it("asks the worker nothing while no stream is open, whatever changes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const s = await setup();

    await deliverReview(s);
    await vi.advanceTimersByTimeAsync(10 * STATUS_POLL_MS);
    await settle();

    expect(s.worker.asked).toEqual([]);
  });

  it("polls the worker every 3 seconds once for every open stream, and stops when the last closes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const s = await setup();
    const first = await subscribe(s);
    await first.until(statusEvents(1));
    const second = await subscribe(s);
    await second.until(statusEvents(1));
    const asked = s.worker.asked.length;

    expect(STATUS_POLL_MS).toBe(3000);
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    await first.until(statusEvents(3));
    await second.until(statusEvents(2));
    expect(s.worker.asked).toHaveLength(asked + 1);

    await first.close();
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    await second.until(statusEvents(3));
    expect(s.worker.asked).toHaveLength(asked + 2);

    await second.close();
    await settle();
    await vi.advanceTimersByTimeAsync(10 * STATUS_POLL_MS);
    await settle();
    expect(s.worker.asked).toHaveLength(asked + 2);
  });

  it("never names an instance to the worker's held door, so its polling drops nothing queued", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const s = await setup();
    await deliverReview(s, 7);
    await deliverReview(s, 8);
    const stream = await subscribe(s);
    await stream.until(statusEvents(1));
    await vi.advanceTimersByTimeAsync(3 * STATUS_POLL_MS);
    await stream.until(statusEvents(4));
    await stream.close();
    await ask(s, "/api/status");

    expect(s.worker.asked.length).toBeGreaterThanOrEqual(5);
    for (const body of s.worker.asked) expect(Object.keys(JSON.parse(body) as object)).not.toContain("instance");
    expect(s.queue.held().map((job: Job) => job.id)).toEqual(["job-1", "job-2"]);
  });

  it("sends a keepalive comment every 20 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const s = await setup();
    const stream = await subscribe(s);
    await stream.until(statusEvents(1));

    expect(KEEPALIVE_MS).toBe(20_000);
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
    await stream.until((blocks) => blocks.includes(": keepalive"));
    await stream.close();
  });

  it("refuses a stream past 20 open with 503, and takes one again once one closes", async () => {
    const s = await setup();
    expect(MAX_EVENT_CLIENTS).toBe(20);
    const open = await Promise.all(Array.from({ length: MAX_EVENT_CLIENTS }, () => subscribe(s)));
    for (const stream of open) expect(stream.status).toBe(200);

    expect((await ask(s, "/api/events")).status).toBe(503);

    await open[0]?.close();
    await settle();
    const again = await subscribe(s);
    expect(again.status).toBe(200);
    await Promise.all([...open.slice(1), again].map((stream) => stream.close()));
  });

  it("sends a stream that stops reading nothing more until it drains, so it never piles snapshots up in memory", async () => {
    // A snapshot of a megabyte, many times the socket's buffers, sent at each change.
    const big = { asOf: "2026-10-11T12:00:00.000Z", padding: "x".repeat(1024 * 1024) } as unknown as StatusSnapshot;
    let changed = (): void => {};
    const server = statusDoor({
      source: { status: async () => big, watch: (watcher) => ((changed = watcher), () => {}) },
      host: STATUS_HOST,
      log: () => {},
    });
    servers.push(server);
    const streams: ServerResponse[] = [];
    server.on("request", (_, response: ServerResponse) => void streams.push(response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    // A client that asks for the stream and then never reads a byte: a laptop asleep behind a proxy.
    const asleep = connect(port, "127.0.0.1");
    await new Promise<void>((resolve) => asleep.once("connect", resolve));
    asleep.write(`GET /api/events HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`);
    asleep.pause();
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    for (let change = 0; change < 30; change++) {
      changed();
      await settle();
    }
    const stream = streams[0]!;
    expect(stream.writableEnded).toBe(false);
    // At most the one snapshot that filled it is held, not one per change.
    expect(stream.writableLength).toBeLessThan(2 * JSON.stringify(big).length);
    asleep.destroy();
  });
});
