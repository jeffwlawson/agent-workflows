import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bundleName, digestLine, treeDifference } from "../scripts/deploy-bundle.js";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";

/**
 * The deploy bundle (#856): `agent-service-<version>.tgz` and its `.sha256`,
 * the `deploy/` tree of HEAD, which `publish.yml` attaches to the Release and
 * `ci.yml` packs on every change.
 */
const SCRIPT = path.resolve("scripts", "deploy-bundle.ts");
const scratch: string[] = [];
const temp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-bundle-"));
  scratch.push(dir);
  return dir;
};
const run = (cwd: string, command: string, args: readonly string[]): string =>
  execFileSync(command, [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: SUBPROCESS_TIMEOUT,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });

afterAll(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the bundle's pieces", () => {
  it("names the archive by version, and writes the digest sha256sum -c reads", () => {
    expect(bundleName("1.2.3")).toBe("agent-service-1.2.3.tgz");
    expect(digestLine(Buffer.from("x"), "a.tgz")).toBe("2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881  a.tgz\n");
  });

  it("names the files the archive lacks or adds, ignoring directory entries", () => {
    expect(treeDifference(["deploy/", "deploy/a.sh", "deploy/x", ""], ["deploy/a.sh", "deploy/b.sh", ""])).toEqual({
      missing: ["deploy/b.sh"],
      extra: ["deploy/x"],
    });
    expect(treeDifference(["deploy/", "deploy/a.sh"], ["deploy/a.sh"])).toEqual({ missing: [], extra: [] });
  });
});

describe("deploy-bundle.ts on this checkout", () => {
  it("packs HEAD's deploy tree, file for file, with a digest that checks", () => {
    const out = temp();
    const archive = run(".", process.execPath, [SCRIPT, "0.0.1", out]).trim();
    const listed = run(".", "tar", ["-tzf", archive]).split("\n").filter((e) => e !== "" && !e.endsWith("/"));
    const tree = run(".", "git", ["ls-tree", "-r", "--name-only", "HEAD", "--", "deploy"]).split("\n").filter((e) => e !== "");

    expect(archive).toBe(path.join(out, "agent-service-0.0.1.tgz"));
    expect(listed.sort()).toEqual(tree.sort());
    expect(listed).toContain("deploy/unraid/upgrade.sh");
    expect(run(out, "sha256sum", ["-c", "agent-service-0.0.1.tgz.sha256"])).toContain("OK");
    expect(run(".", "tar", ["-tvzf", archive])).not.toMatch(/^.{5}w|^.{8}w/m);
  }, 5 * SUBPROCESS_TIMEOUT);

  it("writes the same bytes on a second run, so an attached digest still names it", () => {
    const [a, b] = [temp(), temp()];
    run(".", process.execPath, [SCRIPT, "0.0.1", a]);
    run(".", process.execPath, [SCRIPT, "0.0.1", b]);

    expect(fs.readFileSync(path.join(a, "agent-service-0.0.1.tgz.sha256"), "utf8")).toBe(
      fs.readFileSync(path.join(b, "agent-service-0.0.1.tgz.sha256"), "utf8"),
    );
  }, 2 * SUBPROCESS_TIMEOUT);

  it("refuses a version that is not major.minor.patch, and extra arguments", () => {
    const out = temp();
    expect(() => run(".", process.execPath, [SCRIPT, "v1.2.3", out])).toThrow(/Usage/);
    expect(() => run(".", process.execPath, [SCRIPT, "1.2.3", out, "more"])).toThrow(/Usage/);
    expect(fs.readdirSync(out)).toEqual([]);
  }, 2 * SUBPROCESS_TIMEOUT);

  it("fails, writing nothing, where HEAD has no deploy tree", () => {
    const repo = temp();
    const out = temp();
    run(repo, "git", ["init", "--quiet"]);
    fs.writeFileSync(path.join(repo, "README.md"), "x\n");
    run(repo, "git", ["add", "README.md"]);
    run(repo, "git", ["-c", "user.email=s@example.invalid", "-c", "user.name=s", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "x"]);

    expect(() => run(repo, process.execPath, [SCRIPT, "1.2.3", out])).toThrow(/deploy/);
    expect(fs.readdirSync(out)).toEqual([]);
  }, 5 * SUBPROCESS_TIMEOUT);
});
