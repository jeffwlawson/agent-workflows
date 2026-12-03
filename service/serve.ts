import * as fs from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import * as path from "node:path";
import { hostEnvironment, type InputValues } from "../shared/env.js";
import { VERSION } from "../shared/manifest.js";
import { sandboxRefusal } from "../shared/sandbox.js";
import { liveStateFiles, openState } from "./dispatcher-state.js";
import { appGaps, createDispatcher, parseOwners, type AppRecord, type DoorRequest, type DoorResponse } from "./dispatcher.js";
import { liveAppGitHub } from "./github-app.js";
import type { Job } from "./job.js";
import { FLEET_DEFAULTS, REPOSITORY_ONLY, type DISPATCHER, type WORKER } from "./settings.js";
import { statusDoor } from "./status-door.js";
import { admit, heldDoor, jobDoor, lanes, SUMMARY_FILE, workJob, type JobEdges, type Progress } from "./worker.js";
import { announceEnded, announceStart, installCli, liveGit, liveLauncher, liveSandbox, liveTokens, routeThroughProxy } from "./worker-live.js";

/**
 * The service's two processes behind HTTP. The dispatcher's two doors, and
 * its read-only status door where `STATUS_PORT` names one, each on its own
 * address, over the live GitHub and the worker's address; and the worker's
 * job door, over the live edges in `worker-live.ts`. Each resolves
 * once it listens; the process then lives as long as its doors do.
 */

/** A body larger than this is refused: GitHub's deliveries and the worker's requests are far smaller. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** An `http:` or `https:` URL from a setting, or a throw naming it. Empty is none, and passes. */
const proxyUrl = (name: string, value: string): string => {
  if (value === "") return value;
  const url = URL.parse(value);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new Error(`\`${name}\` is \`${value}\`, which is not an \`http:\` or \`https:\` URL.`);
  }
  return value;
};

/** A whole number from a setting, or a throw naming it. */
const wholeNumber = (name: string, value: string): number => {
  if (!/^[0-9]+$/.test(value)) throw new Error(`\`${name}\` is \`${value}\`, which is not a whole number.`);
  return Number(value);
};

/** A number of slots from a setting: a whole number of at least one, or a throw naming it (#627). */
const slots = (name: string, value: string): number => {
  if (!/^[0-9]+$/.test(value) || Number(value) < 1) throw new Error(`\`${name}\` is \`${value}\`, which is not a whole number of at least 1.`);
  return Number(value);
};

/**
 * How long the worker's held door is given to answer (#887): a read past it
 * throws, so the status snapshot says the worker is unreachable, and a scan
 * fails, rather than either waiting out undici's five-minute header timeout on
 * a worker that took the connection and never answered.
 */
export const HELD_TIMEOUT_MS = 5000;

/** `true` or `false` from a setting, or a throw naming it (#948). */
const trueOrFalse = (name: string, value: string): boolean => {
  if (value !== "true" && value !== "false") throw new Error(`\`${name}\` is \`${value}\`, which is not \`true\` or \`false\`.`);
  return value === "true";
};

/** A port from a setting, empty for none, or a throw naming it (#883). */
const optionalPort = (name: string, value: string): number | undefined => {
  if (value === "") return undefined;
  const port = wholeNumber(name, value);
  if (port > 65535) throw new Error(`\`${name}\` is \`${value}\`, which is not a port: it must be at most 65535, or empty for none.`);
  return port;
};

const read = (request: IncomingMessage): Promise<Buffer | undefined> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    request.on("end", () => resolve(size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks)));
    request.on("error", reject);
  });

const headersOf = (request: IncomingMessage): DoorRequest["headers"] =>
  Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, Array.isArray(value) ? value[0] : value]));

/** A door: `POST <path>` to its handler, for each path `routes` names, `GET /health` to `ok`, anything else `404`. */
const door = (routes: Readonly<Record<string, (request: DoorRequest) => Promise<DoorResponse>>>, log: (line: string) => void): Server =>
  createServer((request, response) => {
    const reply = ({ status, body }: DoorResponse): void => {
      response.writeHead(status, { "content-type": "application/json" }).end(`${body}\n`);
    };
    if (request.method === "GET" && request.url === "/health") return reply({ status: 200, body: '"ok"' });
    const path = request.url ?? "";
    const handle = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (request.method !== "POST" || handle === undefined) return reply({ status: 404, body: '"not found"' });
    read(request)
      .then(async (body) => reply(body === undefined ? { status: 413, body: '"too large"' } : await handle({ headers: headersOf(request), body })))
      .catch((error: unknown) => {
        // Never left to reject: an unhandled rejection ends the process, and
        // with it every job in flight.
        log(`${path}: the request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!response.headersSent) reply({ status: 500, body: '"failed"' });
      });
  });

const listen = (server: Server, host: string, port: number): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

export const serveDispatcher = async (
  settings: InputValues<typeof DISPATCHER>,
  stdout: (text: string) => void,
): Promise<void> => {
  const log = (line: string): void => stdout(`${new Date().toISOString()} ${line}\n`);
  const webhookPort = wholeNumber("WEBHOOK_PORT", settings.WEBHOOK_PORT);
  const tokenPort = wholeNumber("TOKEN_PORT", settings.TOKEN_PORT);
  const statusPort = optionalPort("STATUS_PORT", settings.STATUS_PORT);
  const margin = wholeNumber("JOB_DEADLINE_MARGIN_MINUTES", settings.JOB_DEADLINE_MARGIN_MINUTES);
  const scanLimit = wholeNumber("SCAN_DISPATCH_LIMIT", settings.SCAN_DISPATCH_LIMIT);
  if (scanLimit === 0) {
    throw new Error("`SCAN_DISPATCH_LIMIT` is `0`, which would not turn the scan off, only stop it dispatching anything. It must be at least 1.");
  }
  const mergedWindowDays = wholeNumber("SCAN_MERGED_WINDOW_DAYS", settings.SCAN_MERGED_WINDOW_DAYS);
  if (mergedWindowDays === 0) {
    throw new Error("`SCAN_MERGED_WINDOW_DAYS` is `0`, a window no merge is inside. It must be at least 1.");
  }
  const redeliveryInterval = wholeNumber("REDELIVERY_INTERVAL_MINUTES", settings.REDELIVERY_INTERVAL_MINUTES);
  // A day at most: past setInterval's 2^31-1 ms (35792 minutes) the timer
  // fires every millisecond, listing deliveries non-stop with the App's token.
  if (redeliveryInterval > 1440) {
    throw new Error(`\`REDELIVERY_INTERVAL_MINUTES\` is \`${redeliveryInterval}\`, more than a day. It must be at most 1440; \`0\` turns the poll off.`);
  }
  const scanInterval = wholeNumber("SCAN_INTERVAL_MINUTES", settings.SCAN_INTERVAL_MINUTES);
  // A day at most, for the same reason as the redelivery poll's bound.
  if (scanInterval > 1440) {
    throw new Error(`\`SCAN_INTERVAL_MINUTES\` is \`${scanInterval}\`, more than a day. It must be at most 1440; \`0\` turns the timed scan off.`);
  }
  const redeliveryWindow = wholeNumber("REDELIVERY_WINDOW_MINUTES", settings.REDELIVERY_WINDOW_MINUTES);
  if (redeliveryWindow === 0) {
    throw new Error("`REDELIVERY_WINDOW_MINUTES` is `0`, a window no failed delivery is inside. It must be at least 1; `REDELIVERY_INTERVAL_MINUTES=0` turns the poll off.");
  }
  // A repository's own variable is never a fleet default (#824): refused by
  // name, as any bad setting is. An empty one is unset, so not refused.
  for (const [name, why] of Object.entries(REPOSITORY_ONLY)) {
    if (settings[name as keyof typeof REPOSITORY_ONLY] !== "") {
      throw new Error(`\`${name}\` is set, and cannot be a fleet default: ${why}. Set it as the repository's own variable instead.`);
    }
  }
  const fleetDefaults = Object.fromEntries(FLEET_DEFAULTS.flatMap((name) => (settings[name] === "" ? [] : [[name, settings[name]] as const])));
  // Opened before anything else is read, so a file that cannot be written for
  // now (a full disk, a read-only mount, no permission) is warned of and kept
  // in memory until it can (#806), and any other error is refused at once
  // (#618); unset, the dispatcher keeps its state in memory.
  const state = settings.STATE_FILE === "" ? undefined : openState("STATE_FILE", settings.STATE_FILE, liveStateFiles, log);
  let privateKey: string;
  try {
    privateKey = fs.readFileSync(settings.GITHUB_APP_PRIVATE_KEY_FILE, "utf8");
  } catch (error) {
    throw new Error(
      `\`GITHUB_APP_PRIVATE_KEY_FILE\` names ${settings.GITHUB_APP_PRIVATE_KEY_FILE}, which could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const github = liveAppGitHub(settings.GITHUB_APP_ID, privateKey);
  // The App's owner, read once, here: the account whose installations are
  // served, beside the ones `EXTRA_OWNERS` lists. A dispatcher that cannot
  // read it does not start, rather than serving every account or none.
  let record: AppRecord;
  try {
    record = await github.app();
  } catch (error) {
    throw new Error(`The App's owner could not be read off the App's own record: ${error instanceof Error ? error.message : String(error)}`);
  }
  const owner = record.owner;
  // What the App is granted and subscribed to, off the same record: a gap
  // warns, by name, and the dispatcher starts regardless (#560).
  for (const gap of appGaps(record)) log(`warning: ${gap}`);
  const owners = [owner, ...parseOwners(settings.EXTRA_OWNERS)];

  const dispatcher = createDispatcher({
    github,
    owners,
    postJob: async (body, headers) => (await fetch(settings.WORKER_URL, { method: "POST", headers, body })).status,
    // The worker's held door, beside its job door: `/held` where `WORKER_URL` ends `/jobs`.
    askHeld: async (body, headers) => {
      // Bounded, the body's read with it: an answer that never comes is a throw, not a hang (#887).
      const signal = AbortSignal.timeout(HELD_TIMEOUT_MS);
      try {
        const response = await fetch(new URL("held", settings.WORKER_URL), { method: "POST", headers, body, signal });
        return { status: response.status, body: await response.text() };
      } catch (error) {
        if (signal.aborted) throw new Error(`its held door did not answer within ${HELD_TIMEOUT_MS / 1000} s`);
        throw error;
      }
    },
    log,
    webhookSecret: settings.GITHUB_WEBHOOK_SECRET,
    workerSecret: settings.WORKER_SECRET,
    deadlineMarginMinutes: margin,
    scanLimit,
    mergedWindowDays,
    redeliveryWindowMinutes: redeliveryWindow,
    version: VERSION,
    fleetDefaults,
    ...(state === undefined ? {} : { state }),
  });

  const webhook = door(
    {
      "/github": async (request) => {
        const { response, outcome } = dispatcher.delivery(request);
        const name = `${request.headers["x-github-delivery"] ?? "-"} ${request.headers["x-github-event"] ?? "-"}`;
        void outcome.then((line) => log(`delivery ${name}: ${line}`));
        return response;
      },
    },
    log,
  );
  const tokens = door(
    {
      "/token": async (request) => {
        const response = await dispatcher.token(request);
        // The body is a token where it was granted, and never logged.
        log(`token request: ${response.status}${response.status === 200 ? "" : ` ${response.body}`}`);
        return response;
      },
      // The worker's start (#581), on the door only the worker reaches.
      "/started": async (request) => {
        const { response } = dispatcher.started(request);
        log(`the worker's start: ${response.status}${response.status === 202 ? ", scanning" : ` ${response.body}`}`);
        return response;
      },
      // A job's end (#882), beside its start: kept for the status door, and the job forgotten.
      "/ended": async (request) => {
        const response = dispatcher.ended(request);
        if (response.status !== 202) log(`an ended notice: ${response.status} ${response.body}`);
        return response;
      },
    },
    log,
  );

  await listen(webhook, settings.WEBHOOK_HOST, webhookPort);
  await listen(tokens, settings.TOKEN_HOST, tokenPort);
  // The status door (#883), a third listener only where STATUS_PORT names its port.
  if (statusPort !== undefined) await listen(statusDoor({ source: dispatcher, host: settings.STATUS_HOST, log }), settings.STATUS_HOST, statusPort);
  log(
    `dispatcher ${VERSION} listening: webhooks at http://${settings.WEBHOOK_HOST}:${webhookPort}/github, ` +
      `tokens at http://${settings.TOKEN_HOST}:${tokenPort}/token; ` +
      `${statusPort === undefined ? "no status door, STATUS_PORT is empty" : `status at http://${settings.STATUS_HOST}:${statusPort}/api/status`}; jobs to ${settings.WORKER_URL}; ` +
      `serving installations on ${owners.join(", ")}; instance ${dispatcher.instance}`,
  );
  // The names only: a fleet default's value is not logged (#824).
  const held = Object.keys(fleetDefaults);
  log(held.length === 0 ? "fleet defaults: none" : `fleet defaults: ${held.join(", ")}, for a repository without its own variable of the name`);
  // A restart strands no labelled work (#581): what nothing holds a job for is dispatched again.
  log("scanning for labelled work nothing holds a job for");
  const scan = (): Promise<void> =>
    dispatcher.scan().catch((error: unknown) => log(`scan: failed: ${error instanceof Error ? error.message : String(error)}`));
  void scan();
  // The same scan on a timer (#790), so an item a reset's announcement did not
  // reach (#660), or found still held (#659), is dispatched without a restart.
  // A tick while the timer's last scan has not ended starts nothing; one while
  // another scan runs is queued behind it by `scan` itself, never beside it.
  if (scanInterval === 0) {
    log("timed scan: off, SCAN_INTERVAL_MINUTES is 0: labelled work nothing holds a job for waits for a start or a reset's announcement");
  } else {
    log(`timed scan: every ${scanInterval} minutes, labelled work nothing holds a job for is dispatched again`);
    let timed: Promise<void> | undefined;
    setInterval(() => {
      if (timed !== undefined) return;
      timed = scan().finally(() => {
        timed = undefined;
      });
    }, scanInterval * 60_000);
  }
  // A delivery GitHub tried once and the door did not answer in time is sent
  // again (#774): at start, then every interval, unless the interval is 0.
  if (redeliveryInterval === 0) {
    log("redelivery: off, REDELIVERY_INTERVAL_MINUTES is 0: a delivery that fails is lost until a person sends it again");
    return;
  }
  log(`redelivery: every ${redeliveryInterval} minutes, each failed delivery of the last ${redeliveryWindow} minutes is asked for again`);
  void dispatcher.redeliver();
  setInterval(() => void dispatcher.redeliver(), redeliveryInterval * 60_000);
};

/**
 * The worker: the agent's CLI installed at the version its settings require,
 * then the job door, whose jobs run in two lanes (`lanes`), the agent lane's
 * up to `AGENT_LANES` at once (#627), each in a directory of its
 * own under `WORK_DIR/runs`, kept afterwards with each subcommand's output
 * directory and log and the run's summary, its checkouts removed unless
 * `KEEP_RUN_CHECKOUTS` is `true` (#948). Each phase's outcome is logged as the job ends.
 * Where `WORKER_PROXY` names a proxy, everything the worker asks of the
 * network, and everything it starts, goes through it. A `bwrap` sandbox with
 * no `AGENT_SANDBOX_PROXY` is refused before anything is installed (#461).
 */
export const serveWorker = async (settings: InputValues<typeof WORKER>, stdout: (text: string) => void): Promise<void> => {
  const log = (line: string): void => stdout(`${new Date().toISOString()} ${line}\n`);
  const port = wholeNumber("JOBS_PORT", settings.JOBS_PORT);
  const agentLanes = slots("AGENT_LANES", settings.AGENT_LANES);
  const keepCheckouts = trueOrFalse("KEEP_RUN_CHECKOUTS", settings.KEEP_RUN_CHECKOUTS);
  const host = hostEnvironment(proxyUrl("WORKER_PROXY", settings.WORKER_PROXY));
  // Refused here as a runner would refuse it, but at start: `AGENT_SANDBOX` is
  // `bwrap` where unset, and every job would otherwise fail the same way.
  const refusal = sandboxRefusal(settings.AGENT_SANDBOX, settings.AGENT_SANDBOX_PROXY);
  if (refusal !== undefined) throw new Error(refusal);
  routeThroughProxy(host);
  const prefix = path.join(settings.WORK_DIR, "claude-code", settings.CLAUDE_CODE_VERSION);
  log(`installing the agent's CLI, @anthropic-ai/claude-code@${settings.CLAUDE_CODE_VERSION}, into ${prefix}`);
  const cliBin = await installCli(prefix, settings.CLAUDE_CODE_VERSION, host);

  // What the runner is handed from these settings. The CLI's prefix is bound
  // read-only into the sandbox and put first on its `PATH`, so the agent runs
  // the `claude` installed here.
  const agent = {
    CLAUDE_CODE_OAUTH_TOKEN: settings.CLAUDE_CODE_OAUTH_TOKEN,
    AGENT_SANDBOX: settings.AGENT_SANDBOX,
    AGENT_SANDBOX_RO_BINDS: [settings.AGENT_SANDBOX_RO_BINDS, prefix].filter((part) => part !== "").join(":"),
    AGENT_SANDBOX_PATH: `${cliBin}:${settings.AGENT_SANDBOX_PATH}`,
    AGENT_SANDBOX_PROXY: settings.AGENT_SANDBOX_PROXY,
  };

  const startedAt = new Date();
  const work = async (job: Job, agentLane: () => Promise<void>, progress: Progress): Promise<void> => {
    const runDir = path.join(settings.WORK_DIR, "runs", `${new Date().toISOString().replace(/[:.]/g, "-")}-${job.id}`);
    log(`job ${job.id}: ${job.workflow} on ${job.repo}#${"issue" in job ? job.issue : "headSha" in job ? `${job.pr} at ${job.headSha}` : job.pr}, in ${runDir}`);
    const edges: JobEdges = {
      token: liveTokens(settings.DISPATCHER_TOKEN_URL, settings.WORKER_SECRET, job.id),
      launch: liveLauncher,
      git: liveGit(host),
      sandbox: liveSandbox(host),
      host,
      agent,
      cliBin,
      runDir,
      agentLane: async () => {
        log(`job ${job.id}: waiting for the agent lane, to start its agent`);
        await agentLane();
        log(`job ${job.id}: in the agent lane`);
      },
      // The plan's usage limit (#635): no agent job starts until it resets.
      limited: (until) => {
        queue.limit(until);
        log(`job ${job.id}: the plan's usage limit stopped its agent; no agent job starts until ${queue.heldUntil()?.toISOString() ?? until.toISOString()}`);
      },
      // What the held door reports of it as it runs (#882).
      onPhase: progress.phase,
      onPhaseEnded: progress.ended,
    };
    // Never throws (#948): a job that throws ends with a failed notice, and its checkouts go however it ended.
    const { phases, notice } = await workJob(job, edges, {
      startedAt: progress.startedAt,
      keepCheckouts,
      log: (line) => log(`job ${job.id}: ${line}`),
    });
    log(`job ${job.id}: ended. ${phases.map(({ name, outcome }) => `${name}: ${outcome}`).join("; ")}. Its summary: ${path.join(runDir, SUMMARY_FILE)}`);
    // Best effort, and not waited on: the next job need not wait for the dispatcher's answer.
    void announceEnded(settings.DISPATCHER_TOKEN_URL, settings.WORKER_SECRET, notice).then((said) => log(`job ${job.id}: ${notice.outcome}, told: ${said}`));
  };
  log(`the agent lane runs up to ${agentLanes} ${agentLanes === 1 ? "job" : "jobs"} at once (AGENT_LANES)`);
  const queue = lanes(work, (error) => log(`a job failed: ${error instanceof Error ? error.message : String(error)}`), {
    agentLanes,
    // At the reset the dispatcher is asked to scan, as at the worker's start,
    // so the item the limit stopped, its label still on, is dispatched again.
    // A job queued past its deadline is dropped first, so the scan dispatches
    // its item again rather than finding it held.
    reset: (late) => {
      for (const job of late) log(`job ${job.id}: dropped before it ran: the plan's usage limit held it past its deadline, ${job.deadline}`);
      void announceStart(settings.DISPATCHER_TOKEN_URL, settings.WORKER_SECRET, VERSION).then((said) =>
        log(`the plan's usage limit has reset, so the agent lane is open again, announced: ${said}`),
      );
    },
  });
  const accept = jobDoor({
    secret: settings.WORKER_SECRET,
    version: VERSION,
    // A merge job is coalesced per pull request (#591), and the line says so.
    accept: (job) => {
      const coalesced = admit(queue, job);
      if (coalesced !== undefined) log(coalesced);
    },
  });
  const held = heldDoor({
    secret: settings.WORKER_SECRET,
    held: queue.held,
    reply: () => ({ version: VERSION, startedAt: startedAt.toISOString(), heldUntil: queue.heldUntil()?.toISOString() ?? null, ...queue.report() }),
    drop: (dropped) => {
      const gone = queue.drop(dropped);
      // A dispatcher restarted since it queued them knows none of their ids (#597).
      for (const job of gone) log(`job ${job.id}: dropped before it ran: queued by dispatcher instance ${job.instance}, which has since restarted`);
      return gone;
    },
  });

  const jobs = door(
    {
      "/jobs": async (request) => {
        const response = accept(request);
        log(`job request: ${response.status} ${response.body}`);
        return response;
      },
      "/held": async (request) => {
        const response = held(request);
        // A refusal's reason is logged, since the dispatcher's scan stops on it (#601); a list of jobs is not.
        log(`held request: ${response.status}${response.status === 200 ? "" : ` ${response.body}`}`);
        return response;
      },
    },
    log,
  );
  await listen(jobs, settings.JOBS_HOST, port);
  log(`worker ${VERSION} listening: jobs at http://${settings.JOBS_HOST}:${port}/jobs; tokens from ${settings.DISPATCHER_TOKEN_URL}`);
  // Listening first, so the scan the dispatcher answers with can ask what is held here.
  log(`the worker's start, announced: ${await announceStart(settings.DISPATCHER_TOKEN_URL, settings.WORKER_SECRET, VERSION)}`);
};
