import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import * as path from "node:path";
import type { StatusSnapshot } from "./dispatcher.js";

/**
 * **The status door** (#883, ADR 0014): the dispatcher's third HTTP listener,
 * strictly read-only, apart from the webhook door and the token door. It
 * answers `GET /health`, `GET /api/status` with the status snapshot, and
 * `GET /api/events` with the same snapshot as Server-Sent Events, pushed at
 * each change the dispatcher sees and polled from the worker's held door,
 * through `status()`, which names no instance there, only while a browser
 * listens.
 *
 * `GET /` serves the Priority Board (#884), static files from `ui/` beside
 * this module, which `scripts/copy-assets.ts` copies into `dist/`.
 *
 * Every route answers `GET` and `HEAD` alone. Every `/api/` route sits behind
 * one guard, `readOnly`: a write route added there one day needs an operator's
 * authentication and a CSRF check first, never loopback's trust alone.
 */

/** What the door reads: the dispatcher's snapshot, and its changes. */
export interface StatusSource {
  status(): Promise<StatusSnapshot>;
  /** Calls the watcher at each change the snapshot may show; its answer stops the calls. */
  watch(watcher: () => void): () => void;
}

export interface StatusDoorEdges {
  readonly source: StatusSource;
  /** `STATUS_HOST`: a name the `Host` check accepts, beside loopback's and a `*.ts.net` one. */
  readonly host: string;
  readonly log: (line: string) => void;
}

/** How often the worker's held door is asked while a browser listens, and never while none does. */
export const STATUS_POLL_MS = 3000;
/** How often an idle event stream is sent a comment, so a proxy keeps it open. */
export const KEEPALIVE_MS = 20_000;
/** How many event streams may be open at once; one more is answered `503`. */
export const MAX_EVENT_CLIENTS = 20;

export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";

/** Sent on every answer. No `Access-Control-Allow-Origin`: no other origin reads this door. */
const SECURITY_HEADERS = {
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

/** Sent on every `/api/` answer, beside the security headers. */
const API_HEADERS = { ...SECURITY_HEADERS, "cache-control": "no-store" } as const;

/**
 * The board's files, by the path each is served at, and its type: a fixed
 * list, so no request names a file the door reads, and `view.d.ts`, the
 * view-model's contract for the tests, is never served.
 */
const UI_FILES: Readonly<Record<string, { readonly file: string; readonly type: string }>> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/board.css": { file: "board.css", type: "text/css; charset=utf-8" },
  "/board.js": { file: "board.js", type: "text/javascript; charset=utf-8" },
  "/view.js": { file: "view.js", type: "text/javascript; charset=utf-8" },
  "/theme.js": { file: "theme.js", type: "text/javascript; charset=utf-8" },
};

const UI_DIR = path.join(import.meta.dirname, "ui");

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

/** A host name without its port, its IPv6 brackets or its case. */
const bare = (host: string): string => {
  const lower = host.trim().toLowerCase();
  const bracketed = /^\[([^\]]*)\](?::[0-9]*)?$/.exec(lower);
  if (bracketed !== null) return bracketed[1] ?? "";
  // An IPv6 address unbracketed, as `STATUS_HOST` may be: it has no port.
  if (lower.indexOf(":") !== lower.lastIndexOf(":")) return lower;
  return lower.replace(/:[0-9]*$/, "");
};

/**
 * Whether `header`, a request's `Host`, names this door as a browser of the
 * maintainer's would: loopback, a `*.ts.net` name, or `STATUS_HOST`. Any
 * other is a page elsewhere whose name was pointed here (DNS rebinding).
 */
const trustedHost = (header: string | undefined, configured: string): boolean => {
  if (header === undefined || header === "") return false;
  const name = bare(header);
  if (name === "") return false;
  const tailnet = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(name);
  return LOOPBACK.has(name) || tailnet || name === bare(configured);
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const send = (response: ServerResponse, status: number, headers: Readonly<Record<string, string>>, body: string): void => {
  response.writeHead(status, { ...headers, "content-type": "application/json" }).end(`${body}\n`);
};

/** One event of the stream: a named event with the snapshot as its data. */
const statusEvent = (snapshot: StatusSnapshot): string => `event: status\ndata: ${JSON.stringify(snapshot)}\n\n`;

export const statusDoor = (edges: StatusDoorEdges): Server => {
  const clients = new Set<ServerResponse>();
  let poll: ReturnType<typeof setInterval> | undefined;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  /** Whether a snapshot is being read for the streams, and whether another is owed when it ends. */
  let reading = false;
  let owed = false;

  /**
   * One event or comment to one stream. A stream whose last write has not
   * drained is skipped: each event is a whole snapshot, so the next one sent
   * once it drains says all a skipped one would have, and a client that stops
   * reading (a laptop asleep behind Tailscale Serve) holds one snapshot in the
   * dispatcher's memory rather than one per change.
   */
  const write = (client: ServerResponse, text: string): void => {
    if (client.destroyed || client.writableEnded || client.writableNeedDrain) return;
    client.write(text);
  };

  /**
   * One snapshot, read and sent to every stream open when it is read. One
   * read at a time: a change while one runs owes one more, and any number
   * more fold into it, so a scan's many changes cost one read of the worker.
   */
  const refresh = (): void => {
    if (clients.size === 0) return;
    if (reading) {
      owed = true;
      return;
    }
    reading = true;
    edges.source
      .status()
      .then((snapshot) => {
        const event = statusEvent(snapshot);
        for (const client of clients) write(client, event);
      })
      .catch((error: unknown) => edges.log(`status door: a snapshot failed: ${message(error)}`))
      .finally(() => {
        reading = false;
        if (owed) {
          owed = false;
          refresh();
        }
      });
  };

  // Watched from the start, but a change reads nothing while no stream is open.
  const unwatch = edges.source.watch(refresh);

  const open = (client: ServerResponse): void => {
    clients.add(client);
    if (poll === undefined) poll = setInterval(refresh, STATUS_POLL_MS);
    if (keepalive === undefined) {
      keepalive = setInterval(() => {
        for (const each of clients) write(each, ": keepalive\n\n");
      }, KEEPALIVE_MS);
    }
  };

  const shut = (client: ServerResponse): void => {
    clients.delete(client);
    if (clients.size > 0) return;
    clearInterval(poll);
    clearInterval(keepalive);
    poll = undefined;
    keepalive = undefined;
  };

  const events = (request: IncomingMessage, response: ServerResponse): void => {
    if (clients.size >= MAX_EVENT_CLIENTS) {
      return send(response, 503, API_HEADERS, JSON.stringify(`too many event streams open: at most ${MAX_EVENT_CLIENTS}`));
    }
    response.writeHead(200, {
      ...API_HEADERS,
      "content-type": "text/event-stream",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    });
    // At once, so a proxy that buffers until the first byte (Tailscale Serve) passes the stream on.
    response.flushHeaders();
    if (request.method === "HEAD") return void response.end();
    response.on("close", () => shut(response));
    response.on("error", () => shut(response));
    open(response);
    refresh();
  };

  /**
   * **The read-only guard** for every `/api/` route: a request a page on
   * another site sent is refused. A browser says so in `Sec-Fetch-Site`; a
   * client that sends none, `curl` say, is not a browser's page.
   */
  const readOnly = (request: IncomingMessage, response: ServerResponse, pathname: string): void => {
    if (request.headers["sec-fetch-site"] === "cross-site") return send(response, 403, API_HEADERS, '"cross-site requests are refused"');
    if (pathname === "/api/status") {
      edges.source
        .status()
        .then((snapshot) => send(response, 200, API_HEADERS, JSON.stringify(snapshot)))
        .catch((error: unknown) => {
          edges.log(`status door: ${pathname} failed: ${message(error)}`);
          if (!response.headersSent) send(response, 500, API_HEADERS, '"failed"');
        });
      return;
    }
    if (pathname === "/api/events") return events(request, response);
    return send(response, 404, API_HEADERS, '"not found"');
  };

  /** One of the board's files. `no-cache`, so a tab reloaded after an upgrade asks again rather than run the last release's. */
  const asset = (request: IncomingMessage, response: ServerResponse, served: { readonly file: string; readonly type: string }): void => {
    readFile(path.join(UI_DIR, served.file))
      .then((body) => {
        response.writeHead(200, { ...SECURITY_HEADERS, "content-type": served.type, "content-length": String(body.length), "cache-control": "no-cache" });
        response.end(request.method === "HEAD" ? undefined : body);
      })
      .catch((error: unknown) => {
        edges.log(`status door: ${served.file} could not be read: ${message(error)}`);
        if (!response.headersSent) send(response, 500, SECURITY_HEADERS, '"failed"');
      });
  };

  const route = (request: IncomingMessage, response: ServerResponse): void => {
    if (!trustedHost(request.headers.host, edges.host)) return send(response, 403, SECURITY_HEADERS, '"this host is not one this door answers to"');
    if (request.method !== "GET" && request.method !== "HEAD") {
      return send(response, 405, { ...SECURITY_HEADERS, allow: "GET, HEAD" }, '"read-only: GET and HEAD only"');
    }
    const pathname = URL.parse(request.url ?? "/", "http://status.invalid")?.pathname ?? "/";
    if (pathname === "/health") return send(response, 200, SECURITY_HEADERS, '"ok"');
    if (pathname === "/api" || pathname.startsWith("/api/")) return readOnly(request, response, pathname);
    const served = Object.hasOwn(UI_FILES, pathname) ? UI_FILES[pathname] : undefined;
    if (served !== undefined) return asset(request, response, served);
    return send(response, 404, SECURITY_HEADERS, '"not found"');
  };

  const server = createServer((request, response) => {
    // Each request in a boundary of its own: nothing here may end the
    // dispatcher, which holds the App's key and every job in flight.
    try {
      route(request, response);
    } catch (error) {
      edges.log(`status door: ${request.method ?? "-"} ${request.url ?? "-"} failed: ${message(error)}`);
      if (!response.headersSent) send(response, 500, SECURITY_HEADERS, '"failed"');
      else response.destroy();
    }
  });
  server.on("close", () => {
    unwatch();
    for (const client of clients) client.destroy();
    clients.clear();
    clearInterval(poll);
    clearInterval(keepalive);
  });
  return server;
};
