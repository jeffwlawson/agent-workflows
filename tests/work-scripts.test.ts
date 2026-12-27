import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";

/**
 * The `work` skill's watch scripts (#592, moved from `conduct` in #1069), against a fake `gh` that serves
 * canned REST responses with ETags and answers a matching `If-None-Match` with
 * a 304, as GitHub does. What is pinned is the rate budget: one listing call
 * per poll for everything watched, and a poll where nothing changed costing
 * nothing against the token's limit.
 */

const SCRIPTS = path.resolve("skills/work/scripts");
const HEAD = "a".repeat(40);
const LISTING = "issues?state=all&sort=updated&direction=desc&per_page=100";

/** Serves `$FAKE_DIR/<path>` (or `<path>.<gen>` once `gen` says so), logging each path it is asked for. */
const FAKE_GH = `#!/usr/bin/env bash
cond="" target=""
while [ $# -gt 0 ]; do case $1 in -H) cond=\${2#If-None-Match: }; shift 2 ;; api|-i) shift ;; *) target=$1; shift ;; esac; done
target=\${target#repos/o/r/}
echo "$target" >>"$FAKE_DIR/calls"
[ -x "$FAKE_DIR/hook" ] && "$FAKE_DIR/hook" "$target"
case $target in issues\\?*) echo x >>"$FAKE_DIR/listings" ;; esac
gen=1
[ -f "$FAKE_DIR/flip-after" ] && [ "$(wc -l <"$FAKE_DIR/listings")" -gt "$(cat "$FAKE_DIR/flip-after")" ] && gen=2
name=$(printf %s "$target" | tr '/?&=' '____')
file="$FAKE_DIR/$name"; [ -f "$file.$gen" ] && file="$file.$gen"
[ -f "$file" ] || { printf 'HTTP/2.0 404 Not Found\\r\\n\\r\\n{}'; exit 1; }
etag="\\"$(cksum <"$file" | cut -d' ' -f1)\\""
[ "$cond" = "$etag" ] && { printf 'HTTP/2.0 304 Not Modified\\r\\n\\r\\n'; exit 1; }
printf 'HTTP/2.0 200 OK\\r\\nEtag: %s\\r\\n\\r\\n' "$etag"; cat "$file"
`;

let dir: string;
const serve = (target: string, body: unknown, gen?: number): void => {
  const name = target.replace(/[/?&=]/g, "_") + (gen === undefined ? "" : `.${gen}`);
  fs.writeFileSync(path.join(dir, "fake", name), JSON.stringify(body));
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "work-scripts-"));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.mkdirSync(path.join(dir, "fake"));
  fs.writeFileSync(path.join(dir, "bin", "gh"), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "fake", "listings"), "");
  const pr = { number: 801, state: "open", pull_request: { merged_at: null }, comments: 2, updated_at: "2026-11-07T10:00:00Z" };
  const issue = { number: 790, state: "open", labels: [{ name: "agent:blocked" }], comments: 1, updated_at: "2026-11-07T09:00:00Z" };
  serve(LISTING, [{ ...pr, labels: [{ name: "agent:review" }] }, issue]);
  serve(LISTING, [{ ...pr, labels: [], comments: 3, updated_at: "2026-11-07T10:20:00Z" }, issue], 2);
  serve("pulls/801", { draft: false, head: { sha: HEAD }, mergeable_state: "clean" });
  const review = { context: "agent-review", target_url: "https://example.com/review" };
  serve(`commits/${HEAD}/status`, { statuses: [{ ...review, state: "pending", description: "Reviewing" }] });
  serve(`commits/${HEAD}/status`, { statuses: [{ ...review, state: "success", description: "Approval recommended" }] }, 2);
  serve(`commits/${HEAD}/check-runs?per_page=100`, {
    check_runs: [
      { status: "completed", conclusion: "success" },
      { status: "completed", conclusion: "failure" },
      { status: "in_progress", conclusion: null },
    ],
  });
  serve("issues/700", { number: 700, state: "closed", labels: [], comments: 5, updated_at: "2026-10-01T00:00:00Z" });
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const run = (script: string, args: string[], env: Record<string, string> = {}) => {
  fs.writeFileSync(path.join(dir, "fake", "calls"), "");
  const result = spawnSync(path.join(SCRIPTS, script), args, {
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT,
    env: {
      ...process.env,
      PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
      REPO: "o/r",
      WORK_CACHE: path.join(dir, "cache"),
      FAKE_DIR: path.join(dir, "fake"),
      ...env,
    },
  });
  const calls = fs.readFileSync(path.join(dir, "fake", "calls"), "utf8").split("\n").filter(Boolean);
  return { ...result, calls, lines: result.stdout.split("\n").filter(Boolean) };
};

describe("snapshot", () => {
  it("reads a watched pull request and issue from one listing call, plus the pull request's head", () => {
    const { status, lines, calls, stderr } = run("snapshot", ["801", "790"]);
    expect(status).toBe(0);
    expect(calls).toEqual([LISTING, "pulls/801", `commits/${HEAD}/status`, `commits/${HEAD}/check-runs?per_page=100`]);
    expect(stderr).toContain("snapshot: 4 calls, 4 counted against the limit");
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      n: 801,
      pr: true,
      state: "open",
      merged: false,
      labels: ["agent:review"],
      comments: 2,
      updated: "2026-11-07T10:00:00Z",
      draft: false,
      head: HEAD,
      mergeable: "clean",
      verdict: { state: "pending", description: "Reviewing", url: "https://example.com/review" },
      statuses: { "agent-review": "pending" },
      checks: { ok: 1, failed: 1, pending: 1 },
    });
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ n: 790, pr: false, labels: ["agent:blocked"] });
  });

  it("costs nothing against the limit on a poll where nothing changed", () => {
    run("snapshot", ["801", "790"]);
    const second = run("snapshot", ["801", "790"]);
    expect(second.calls).toHaveLength(4);
    expect(second.stderr).toContain("snapshot: 4 calls, 0 counted against the limit");
    expect(second.lines).toHaveLength(2);
  });

  it("reads an item the listing does not hold on its own", () => {
    const { lines, calls } = run("snapshot", ["700"]);
    expect(calls).toEqual([LISTING, "issues/700"]);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ n: 700, state: "closed", comments: 5 });
  });

  it("refuses an argument that is not a number", () => {
    const { status, stderr, calls } = run("snapshot", ["#801"]);
    expect(status).toBe(2);
    expect(stderr).toContain("'#801' is not an issue or pull request number");
    expect(calls).toEqual([]);
  });
});

describe("wait-until", () => {
  const approved = '.[0].verdict.state == "success" and (.[0].labels | any(startswith("agent:")) | not)';

  it("prints its pid, then only the item that changed, then MATCH", () => {
    fs.writeFileSync(path.join(dir, "fake", "flip-after"), "1");
    const { status, lines } = run("wait-until", ["5", approved, "801", "790"], { EVERY: "1" });
    expect(status).toBe(0);
    expect(lines[0]).toMatch(/^wait-until pid=\d+ started /);
    const changed = lines.filter((line) => line.includes(" changed: "));
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain('"n":801');
    expect(lines.at(-3)).toMatch(/^MATCH \d\d:\d\d:\d\dZ$/);
    expect(JSON.parse(lines.at(-2) ?? "")).toMatchObject({ n: 801, verdict: { state: "success" } });
  });

  it("prints nothing between its start and TIMEOUT when nothing changes", () => {
    const { status, lines } = run("wait-until", ["0", approved, "801"], { EVERY: "1" });
    expect(status).toBe(1);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^TIMEOUT /);
    expect(JSON.parse(lines[2] ?? "")).toMatchObject({ n: 801, verdict: { state: "pending" } });
  });

  it("refuses a predicate that does not compile, before any call", () => {
    const { status, stderr, calls } = run("wait-until", ["5", ".[0].state ==", "801"]);
    expect(status).toBe(2);
    expect(stderr).toContain("the predicate does not compile");
    expect(calls).toEqual([]);
  });

  it("reads a predicate that yields nothing as no match yet", () => {
    const { status, lines } = run("wait-until", ["0", '.[] | select(.verdict.state == "success")', "801"], { EVERY: "1" });
    expect(status).toBe(1);
    expect(lines[1]).toMatch(/^TIMEOUT /);
  });

  it("stops on the first poll where the predicate errors, rather than waiting out the bound", () => {
    const { status, stderr, lines } = run("wait-until", ["5", '.[0].labels | startswith("agent:")', "801"], { EVERY: "1" });
    expect(status).toBe(2);
    expect(stderr).toContain("the predicate failed on this snapshot");
    expect(stderr).toContain('"n":801');
    expect(lines).toHaveLength(1);
  });
});

describe("snapshot, on a large or malformed body", () => {
  /** A JSON body over 150 KB: more than Linux allows in one command-line argument. */
  const filler = "x".repeat(160 * 1024);

  it("prints the full line when the check-runs body is over 150 KB", () => {
    const runs = Array.from({ length: 900 }, (_, i) => ({ status: "completed", conclusion: i % 3 === 0 ? "failure" : "success", output: { text: "y".repeat(200) } }));
    serve(`commits/${HEAD}/check-runs?per_page=100`, { check_runs: [...runs, { status: "queued", conclusion: null }] });
    expect(fs.statSync(path.join(dir, "fake", `commits_${HEAD}_check-runs_per_page_100`)).size).toBeGreaterThan(150 * 1024);
    const { status, lines } = run("snapshot", ["801"]);
    expect(status).toBe(0);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ n: 801, head: HEAD, checks: { ok: 600, failed: 300, pending: 1 } });
  });

  it("prints the full line when the pull body is over 150 KB", () => {
    serve("pulls/801", { draft: false, head: { sha: HEAD }, mergeable_state: "clean", body: filler });
    const { status, lines } = run("snapshot", ["801"]);
    expect(status).toBe(0);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ n: 801, head: HEAD, mergeable: "clean", checks: { ok: 1, failed: 1, pending: 1 } });
  });

  it("prints the full line when the combined-status body is over 150 KB", () => {
    const review = { context: "agent-review", target_url: "https://example.com/review", state: "success", description: "Approval recommended" };
    serve(`commits/${HEAD}/status`, { statuses: [review], filler });
    const { status, lines } = run("snapshot", ["801"]);
    expect(status).toBe(0);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ n: 801, verdict: { state: "success" }, checks: { ok: 1, failed: 1, pending: 1 } });
  });

  it("names an item whose line it cannot build, exits non-zero, and still prints the others", () => {
    serve(`commits/${HEAD}/check-runs?per_page=100`, { total_count: 0 });
    const { status, stderr, lines, calls } = run("snapshot", ["801", "790"]);
    expect(status).not.toBe(0);
    expect(stderr).toContain("801");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ n: 790 });
    expect(calls).toEqual([LISTING, "pulls/801", `commits/${HEAD}/status`, `commits/${HEAD}/check-runs?per_page=100`]);
  });

  it("names an item whose issues/<n> body is empty, rather than printing a blank line", () => {
    fs.writeFileSync(path.join(dir, "fake", "issues_700"), "");
    const { status, stderr, lines } = run("snapshot", ["700", "790"]);
    expect(status).not.toBe(0);
    expect(stderr).toContain("#700");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ n: 790 });
  });

  it.each(["pulls/801", `commits/${HEAD}/status`, `commits/${HEAD}/check-runs?per_page=100`])(
    "names a pull request whose %s body is empty, and still prints the others",
    (target) => {
      fs.writeFileSync(path.join(dir, "fake", target.replace(/[/?&=]/g, "_")), "");
      const { status, stderr, lines } = run("snapshot", ["801", "790"]);
      expect(status).not.toBe(0);
      expect(stderr).toContain("#801");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({ n: 790 });
    },
  );

  it("reads the pull body once, so a concurrent rewrite of its cache cannot pair a new head with the old checks", () => {
    // Another snapshot rewriting the cached pulls/801 after a push, while this one fetches the old head's status.
    const other = "b".repeat(40);
    fs.writeFileSync(
      path.join(dir, "fake", "hook"),
      `#!/usr/bin/env bash
[ "$1" = "commits/${HEAD}/status" ] || exit 0
key=$(printf %s pulls/801 | cksum | tr ' ' '-')
printf '%s' '{"draft":true,"head":{"sha":"${other}"},"mergeable_state":"dirty"}' >"$WORK_CACHE/$key.json"
`,
      { mode: 0o755 },
    );
    const { status, lines } = run("snapshot", ["801"]);
    expect(status).toBe(0);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ n: 801, head: HEAD, draft: false, mergeable: "clean" });
  });

  it("makes wait-until count a poll with an item missing as failed, not a match on the next item", () => {
    serve(`commits/${HEAD}/check-runs?per_page=100`, { total_count: 0 });
    const { status, lines } = run("wait-until", ["0", ".[0].n == 790", "801", "790"], { EVERY: "1" });
    expect(status).toBe(1);
    expect(lines.some((line) => line.startsWith("MATCH"))).toBe(false);
    expect(lines).toContainEqual(expect.stringMatching(/poll failed \(1 in a row\)$/));
    expect(lines.at(-1)).toMatch(/^TIMEOUT /);
  });
});
