import { describe, expect, it } from "vitest";
import { checkUpdate, type ReleaseHttp, type UpdateEdges } from "../../service/check-update.js";
import { REPOSITORY } from "../../shared/manifest.js";

/**
 * The update check (#857), over a fake GitHub that answers the two tokenless
 * requests the check may make: the `releases/latest` redirect and a release's
 * `release-manifest.json` download. It records each URL asked for, so a call
 * to the REST API, or a manifest fetched when nothing is newer, shows here.
 */

const REPO = "owner/repo";
const LATEST_URL = `https://github.com/${REPO}/releases/latest`;
const manifestUrl = (version: string): string => `https://github.com/${REPO}/releases/download/v${version}/release-manifest.json`;

interface Answers {
  readonly redirect?: { readonly status: number; readonly location: string | undefined };
  /** Each URL's answer to a GET; any other is a 404. */
  readonly files?: Readonly<Record<string, { readonly status: number; readonly body: string }>>;
  /** Where set, the redirect request throws with this. */
  readonly unreachable?: string;
}

const fake = (answers: Answers) => {
  const calls: string[] = [];
  const http: ReleaseHttp = {
    redirect: async (url) => {
      calls.push(`HEAD ${url}`);
      if (answers.unreachable !== undefined) throw new Error(answers.unreachable);
      return answers.redirect ?? { status: 404, location: undefined };
    },
    text: async (url) => {
      calls.push(`GET ${url}`);
      return answers.files?.[url] ?? { status: 404, body: "Not Found" };
    },
  };
  return { http, calls };
};

const toLatest = (version: string) => ({ status: 302, location: `https://github.com/${REPO}/releases/tag/v${version}` });

type Action = { scope: string; text: string; commit: string; pullRequest?: number };

/** A manifest as `release-notes.ts --manifest` writes it, each release to its actions. */
const manifest = (version: string, releases: Readonly<Record<string, readonly Action[]>>): string =>
  JSON.stringify({
    schema: 1,
    version,
    releases: Object.fromEntries(
      Object.entries(releases).map(([v, adopterActions]) => [v, { tag: `v${v}`, previous: null, adopterActions }]),
    ),
  });

const SKIPPED = manifest("0.9.20", {
  "0.9.17": [{ scope: "unscoped", text: "Already done before 0.9.18.", commit: "aaa0001", pullRequest: 700 }],
  "0.9.18": [{ scope: "per-app", text: "Installed already, so not pending.", commit: "aaa0002" }],
  "0.9.19": [
    { scope: "per-box", text: "Run install-box.sh on the box.", commit: "bbb0001", pullRequest: 801 },
    { scope: "per-repository", text: "Set AGENT_VERIFY.", commit: "bbb0002" },
  ],
  "0.9.20": [
    { scope: "per-app", text: "Grant the App Contents: read.", commit: "ccc0001", pullRequest: 856 },
    { scope: "unscoped", text: "Read the new deployment guide.", commit: "ccc0002" },
  ],
});

const check = async (answers: Answers, over: Partial<UpdateEdges> = {}) => {
  const { http, calls } = fake(answers);
  let out = "";
  const code = await checkUpdate({
    http,
    installed: "0.9.18",
    packageSource: REPO,
    packageRepository: undefined,
    json: false,
    stdout: (text) => {
      out += text;
    },
    ...over,
  });
  return { code, out, calls };
};

describe("check-update resolves the latest release from the releases/latest redirect, tokenless (#857)", () => {
  it("is up to date where the redirect names the installed version, and fetches no manifest", async () => {
    const { code, out, calls } = await check({ redirect: toLatest("0.9.18") });

    expect(code).toBe(0);
    expect(calls).toEqual([`HEAD ${LATEST_URL}`]);
    expect(out).toContain("Installed: 0.9.18");
    expect(out).toContain(`Latest:    0.9.18 (https://github.com/${REPO}/releases/tag/v0.9.18)`);
    expect(out).toContain("Status:    up-to-date");
  });

  it("asks nothing of the REST API", async () => {
    const { calls } = await check({ redirect: toLatest("0.9.20"), files: { [manifestUrl("0.9.20")]: { status: 200, body: SKIPPED } } });

    expect(calls).toEqual([`HEAD ${LATEST_URL}`, `GET ${manifestUrl("0.9.20")}`]);
    expect(calls.join("\n")).not.toContain("api.github.com");
  });

  it("reads a relative Location against the request's URL", async () => {
    const { out } = await check({ redirect: { status: 302, location: `/${REPO}/releases/tag/v0.9.18` } });

    expect(out).toContain("Status:    up-to-date");
  });

  it("is up to date where the installed version is newer than the latest release", async () => {
    const { code, out, calls } = await check({ redirect: toLatest("0.9.17") });

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(out).toContain("up-to-date: 0.9.18 is newer than the latest release");
  });

  it.each([
    ["no redirect", { status: 200, location: undefined }],
    ["a 404", { status: 404, location: undefined }],
    ["a redirect to the releases page, as a repository with no release answers", { status: 302, location: `https://github.com/${REPO}/releases` }],
    ["a redirect to a tag that is not v<semver>", { status: 302, location: `https://github.com/${REPO}/releases/tag/nightly` }],
  ])("fails, never reading up to date, on %s", async (_, redirect) => {
    await expect(check({ redirect })).rejects.toThrow(/latest release could not be told/);
  });

  it("fails, naming why, where GitHub cannot be reached", async () => {
    await expect(check({ unreachable: `${LATEST_URL} could not be reached: fetch failed` })).rejects.toThrow("could not be reached");
  });
});

describe("check-update reads every adopter action since the installed version from the latest manifest (#857)", () => {
  it("is a clean update where no release after the installed one carries an action", async () => {
    const body = manifest("0.9.20", { "0.9.18": [{ scope: "per-box", text: "Old.", commit: "aaa0001" }], "0.9.19": [], "0.9.20": [] });
    const { code, out } = await check({ redirect: toLatest("0.9.20"), files: { [manifestUrl("0.9.20")]: { status: 200, body } } });

    expect(code).toBe(0);
    expect(out).toContain("Status:    clean-update");
    expect(out).not.toContain("Old.");
  });

  it("lists, across skipped releases, every action after the installed version up to latest, grouped by release with its scope and URL", async () => {
    const { code, out } = await check({ redirect: toLatest("0.9.20"), files: { [manifestUrl("0.9.20")]: { status: 200, body: SKIPPED } } });

    expect(code).toBe(0);
    expect(out).toContain("Status:    action-required: 4 adopter action(s)");
    expect(out).toContain(
      [
        `0.9.19 (https://github.com/${REPO}/releases/tag/v0.9.19)`,
        "  - Per box: Run install-box.sh on the box. (bbb0001, #801)",
        "  - Per repository: Set AGENT_VERIFY. (bbb0002)",
        "",
        `0.9.20 (https://github.com/${REPO}/releases/tag/v0.9.20)`,
        "  - Per App: Grant the App Contents: read. (ccc0001, #856)",
        "  - Read the new deployment guide. (ccc0002)",
      ].join("\n"),
    );
    expect(out).not.toContain("Already done before 0.9.18.");
    expect(out).not.toContain("Installed already");
  });

  it("orders releases by semver, not as the manifest's keys fall", async () => {
    const body = manifest("0.10.0", {
      "0.10.0": [{ scope: "unscoped", text: "Ten.", commit: "c10" }],
      "0.9.19": [{ scope: "unscoped", text: "Nineteen.", commit: "c19" }],
    });
    const { out } = await check({ redirect: toLatest("0.10.0"), files: { [manifestUrl("0.10.0")]: { status: 200, body } } });

    expect(out.indexOf("Nineteen.")).toBeLessThan(out.indexOf("Ten."));
  });

  it.each([
    ["is missing, as a release from before the manifest", { status: 404, body: "Not Found" }, /answered 404/],
    ["is not JSON", { status: 200, body: "<html>" }, /not JSON/],
    ["is another schema", { status: 200, body: JSON.stringify({ schema: 2, version: "0.9.20", releases: {} }) }, /not schema 1/],
    ["is another release's", { status: 200, body: manifest("0.9.19", { "0.9.19": [] }) }, /not 0\.9\.20's/],
    ["holds no entry for latest", { status: 200, body: manifest("0.9.20", { "0.9.19": [] }) }, /no entry for 0\.9\.20/],
    [
      "holds an action of an unknown scope",
      { status: 200, body: manifest("0.9.20", { "0.9.20": [{ scope: "per-planet", text: "x", commit: "c" }] }) },
      /not a scope, a text and a commit/,
    ],
  ])("fails, never reading up to date, where the manifest %s", async (_, answer, error) => {
    await expect(check({ redirect: toLatest("0.9.20"), files: { [manifestUrl("0.9.20")]: answer } })).rejects.toThrow(error);
  });
});

describe("check-update --json (#857)", () => {
  it("prints one JSON object: both versions, the status, the release URL and the ordered actions", async () => {
    const { code, out } = await check(
      { redirect: toLatest("0.9.20"), files: { [manifestUrl("0.9.20")]: { status: 200, body: SKIPPED } } },
      { json: true },
    );

    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      installedVersion: "0.9.18",
      latestVersion: "0.9.20",
      status: "action-required",
      releaseUrl: `https://github.com/${REPO}/releases/tag/v0.9.20`,
      adopterActions: [
        { version: "0.9.19", scope: "per-box", text: "Run install-box.sh on the box.", commit: "bbb0001", pullRequest: 801 },
        { version: "0.9.19", scope: "per-repository", text: "Set AGENT_VERIFY.", commit: "bbb0002" },
        { version: "0.9.20", scope: "per-app", text: "Grant the App Contents: read.", commit: "ccc0001", pullRequest: 856 },
        { version: "0.9.20", scope: "unscoped", text: "Read the new deployment guide.", commit: "ccc0002" },
      ],
    });
  });

  it.each([
    ["up-to-date", "0.9.18"],
    ["clean-update", "0.9.19"],
  ])("says %s with no actions", async (status, latest) => {
    const files = { [manifestUrl("0.9.19")]: { status: 200, body: manifest("0.9.19", { "0.9.19": [] }) } };
    const { out } = await check({ redirect: toLatest(latest), files }, { json: true });

    expect(JSON.parse(out)).toMatchObject({ status, latestVersion: latest, adopterActions: [] });
  });
});

describe("check-update's repository: PACKAGE_SOURCE, or the installed package's (#857)", () => {
  it.each([
    ["github:owner/repo"],
    ["owner/repo"],
    ["https://github.com/owner/repo"],
    [{ type: "git", url: "git+https://github.com/owner/repo.git" }],
    [{ url: "git@github.com:owner/repo.git" }],
  ])("reads the package's repository field where PACKAGE_SOURCE is unset: %j", async (field) => {
    const { calls } = await check({ redirect: toLatest("0.9.18") }, { packageSource: "", packageRepository: field });

    expect(calls).toEqual([`HEAD ${LATEST_URL}`]);
  });

  // The shipped package's own field, so a container started with no
  // PACKAGE_SOURCE (`dispatcher-container.sh` passes only `service.env`)
  // still finds the repository, as `upgrade.sh` does from the same field.
  it("reads this package's own repository field with PACKAGE_SOURCE unset", async () => {
    const { http, calls } = fake({ redirect: { status: 302, location: "https://github.com/jeffwlawson/agent-workflows/releases/tag/v0.9.18" } });

    await checkUpdate({ http, installed: "0.9.18", packageSource: "", packageRepository: REPOSITORY, json: false, stdout: () => {} });
    expect(calls).toEqual(["HEAD https://github.com/jeffwlawson/agent-workflows/releases/latest"]);
  });

  it("prefers PACKAGE_SOURCE to the package's field", async () => {
    const { calls } = await check({ redirect: toLatest("0.9.18") }, { packageRepository: "github:other/place" });

    expect(calls).toEqual([`HEAD ${LATEST_URL}`]);
  });

  it.each([
    ["no field", undefined],
    ["a repository not on github.com", "https://gitlab.com/owner/repo"],
    ["a field with no url", { type: "git" }],
  ])("refuses, naming PACKAGE_SOURCE and asking nothing, with it unset and %s", async (_, field) => {
    const { http, calls } = fake({ redirect: toLatest("0.9.18") });

    await expect(
      checkUpdate({ http, installed: "0.9.18", packageSource: "", packageRepository: field, json: false, stdout: () => {} }),
    ).rejects.toThrow("set `PACKAGE_SOURCE=<owner>/<repo>`");
    expect(calls).toEqual([]);
  });

  it("refuses a PACKAGE_SOURCE that is not <owner>/<repo>, asking nothing", async () => {
    await expect(check({ redirect: toLatest("0.9.18") }, { packageSource: "owner/repo/../x" })).rejects.toThrow("not `<owner>/<repo>`");
  });

  it("refuses an installed version that is not <major>.<minor>.<patch>", async () => {
    await expect(check({ redirect: toLatest("0.9.18") }, { installed: "unknown" })).rejects.toThrow("cannot be compared");
  });
});
