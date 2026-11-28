import { REPOSITORY, VERSION } from "../shared/manifest.js";
import type { InputValues } from "../shared/env.js";
import type { CHECK_UPDATE } from "./settings.js";

/**
 * **The update check** (#857, ADR 0013): the installed package's version
 * against the latest GitHub Release of the repository it is released from,
 * and every `Adopter-Action` of each release between them, run by a person
 * (or a script) on any host before changing anything. Read-only, and
 * tokenless twice over:
 *
 * - the latest release is the tag `releases/latest` redirects to, read off
 *   the redirect's `Location` header, never the REST API, whose
 *   unauthenticated limit is 60 requests an hour per address;
 * - its actions, and those of every release it skips, come from the latest
 *   release's one cumulative asset, `release-manifest.json` (#856), so a
 *   jump over several releases is still two requests.
 *
 * A check that could not be made is a failure, never "up to date": a
 * redirect that names no `v<semver>` tag, a manifest that is missing or not
 * the schema #856 writes, each throws.
 */

/** What the check concluded: nothing newer, newer with nothing to do, or newer with something to do first. */
export type UpdateStatus = "up-to-date" | "clean-update" | "action-required";

/** Where an action is done, as `release-manifest.json` records it (#856). */
export type ActionScope = "per-box" | "per-app" | "per-repository" | "unscoped";

const SCOPES: readonly ActionScope[] = ["per-box", "per-app", "per-repository", "unscoped"];

/** The prefix the Release body's sentence carried, which the manifest took off into `scope`. */
const SCOPE_LABEL: Readonly<Record<ActionScope, string | undefined>> = {
  "per-box": "Per box",
  "per-app": "Per App",
  "per-repository": "Per repository",
  unscoped: undefined,
};

/** One action a release between the installed version and the latest asks for. */
export interface PendingAction {
  /** The release whose commits carry it. */
  readonly version: string;
  readonly scope: ActionScope;
  readonly text: string;
  readonly commit: string;
  readonly pullRequest?: number;
}

/** The check's result, as `--json` prints it. */
export interface UpdateReport {
  readonly installedVersion: string;
  readonly latestVersion: string;
  readonly status: UpdateStatus;
  /** The latest release's page. */
  readonly releaseUrl: string;
  /** Every pending action, oldest release first, each release's in its manifest order. */
  readonly adopterActions: readonly PendingAction[];
}

/** The two HTTPS requests the check makes, both tokenless. */
export interface ReleaseHttp {
  /** A `HEAD` of `url` that does not follow a redirect: its status and its `Location` header, if any. */
  redirect(url: string): Promise<{ readonly status: number; readonly location: string | undefined }>;
  /** A `GET` of `url`, following redirects: its final status and its body. */
  text(url: string): Promise<{ readonly status: number; readonly body: string }>;
}

export interface UpdateEdges {
  readonly http: ReleaseHttp;
  /** The installed package's version. */
  readonly installed: string;
  /** `PACKAGE_SOURCE`, empty where unset. */
  readonly packageSource: string;
  /** The installed package's `repository` field, as its manifest holds it. */
  readonly packageRepository: unknown;
  /** Print the report as one JSON object rather than as lines for a person. */
  readonly json: boolean;
  readonly stdout: (text: string) => void;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const OWNER_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const compare = (a: string, b: string): number => {
  const [x, y] = [a, b].map((v) => (SEMVER.exec(v) ?? []).slice(1).map(Number));
  for (let i = 0; i < 3; i++) {
    const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};

/**
 * `<owner>/<repo>` from a package's `repository` field, a string or
 * `{ "url": ... }`, in a github.com form only: the forms `upgrade.sh` reads.
 */
const githubRepository = (field: unknown): string | undefined => {
  const raw =
    typeof field === "string"
      ? field
      : typeof field === "object" && field !== null && typeof (field as { url?: unknown }).url === "string"
        ? (field as { url: string }).url
        : undefined;
  if (raw === undefined) return undefined;
  const repository = raw.replace(/^git\+/, "").replace(/\.git$/, "");
  const prefix = ["github:", "https://github.com/", "http://github.com/", "git://github.com/", "ssh://git@github.com/", "git@github.com:"].find(
    (start) => repository.startsWith(start),
  );
  if (prefix !== undefined) return repository.slice(prefix.length);
  return repository.includes(":") ? undefined : repository;
};

/** Where the release comes from: `PACKAGE_SOURCE`, or else the installed package's repository. Throws where neither names one. */
const sourceOf = (packageSource: string, packageRepository: unknown): string => {
  if (packageSource !== "") {
    if (!OWNER_REPO.test(packageSource)) {
      throw new Error(`\`PACKAGE_SOURCE\` is ${JSON.stringify(packageSource)}, which is not \`<owner>/<repo>\`. Set it to the repository the package is released from.`);
    }
    return packageSource;
  }
  const repository = githubRepository(packageRepository);
  if (repository === undefined || !OWNER_REPO.test(repository)) {
    throw new Error(
      "Cannot tell which repository the package is released from: set `PACKAGE_SOURCE=<owner>/<repo>` " +
        "(the installed package's `repository` field names no github.com repository).",
    );
  }
  return repository;
};

const releasePage = (repo: string, version: string): string => `https://github.com/${repo}/releases/tag/v${version}`;

/** The latest release's version, from where `releases/latest` redirects. */
const latestVersion = async (http: ReleaseHttp, repo: string): Promise<string> => {
  const url = `https://github.com/${repo}/releases/latest`;
  const { status, location } = await http.redirect(url);
  if (status < 300 || status > 399 || location === undefined || location === "") {
    throw new Error(`${url} answered ${status} with no redirect to a release, so the latest release could not be told.`);
  }
  let tag: string | undefined;
  try {
    tag = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(new URL(location, url).pathname)?.[1];
  } catch {
    tag = undefined;
  }
  if (tag === undefined) {
    throw new Error(`${url} redirected to ${location}, which is no \`v<major>.<minor>.<patch>\` release, so the latest release could not be told.`);
  }
  return tag;
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The actions of every release in the manifest after `installed`, up to and
 * including `latest`, oldest first. Throws where the manifest is not the
 * schema #856 writes, or is not `latest`'s.
 */
const pendingActions = (body: string, url: string, installed: string, latest: string): readonly PendingAction[] => {
  const bad = (why: string): Error => new Error(`${url} could not be read as a release manifest: ${why}.`);
  let manifest: unknown;
  try {
    manifest = JSON.parse(body);
  } catch (error) {
    throw bad(`it is not JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isRecord(manifest) || manifest["schema"] !== 1) throw bad("it is not schema 1");
  if (manifest["version"] !== latest) throw bad(`it is ${JSON.stringify(manifest["version"])}'s, not ${latest}'s`);
  const releases = manifest["releases"];
  if (!isRecord(releases)) throw bad("it has no `releases`");
  if (!(latest in releases)) throw bad(`it holds no entry for ${latest}`);
  const versions = Object.keys(releases)
    .filter((version) => SEMVER.test(version) && compare(version, installed) > 0 && compare(version, latest) <= 0)
    .sort(compare);
  const pending: PendingAction[] = [];
  for (const version of versions) {
    const release = releases[version];
    const actions = isRecord(release) ? release["adopterActions"] : undefined;
    if (!Array.isArray(actions)) throw bad(`${version}'s entry has no \`adopterActions\` list`);
    for (const action of actions as unknown[]) {
      if (
        !isRecord(action) ||
        !SCOPES.includes(action["scope"] as ActionScope) ||
        typeof action["text"] !== "string" ||
        typeof action["commit"] !== "string" ||
        (action["pullRequest"] !== undefined && typeof action["pullRequest"] !== "number")
      ) {
        throw bad(`an action of ${version} is not a scope, a text and a commit`);
      }
      const pullRequest = action["pullRequest"];
      pending.push({
        version,
        scope: action["scope"] as ActionScope,
        text: action["text"],
        commit: action["commit"],
        ...(typeof pullRequest === "number" ? { pullRequest } : {}),
      });
    }
  }
  return pending;
};

/** The report, for a person: the two versions, the verdict, and each action under its release. */
const render = (report: UpdateReport, repo: string): string => {
  const { installedVersion: installed, latestVersion: latest, status, adopterActions: actions } = report;
  const lines = [`Installed: ${installed}`, `Latest:    ${latest} (${report.releaseUrl})`];
  if (status === "up-to-date") {
    lines.push(
      compare(installed, latest) > 0
        ? `Status:    up-to-date: ${installed} is newer than the latest release, so there is nothing to update to.`
        : "Status:    up-to-date: nothing to do.",
    );
  } else if (status === "clean-update") {
    lines.push(`Status:    clean-update: no release after ${installed} up to ${latest} asks for an adopter action, so the upgrade is all there is to do.`);
  } else {
    lines.push(
      `Status:    action-required: ${actions.length} adopter action(s) from the releases after ${installed} up to ${latest}, ` +
        "below. Read each before upgrading; do each where its scope says.",
    );
    for (const version of [...new Set(actions.map((action) => action.version))]) {
      lines.push("", `${version} (${releasePage(repo, version)})`);
      for (const action of actions.filter((pending) => pending.version === version)) {
        const label = SCOPE_LABEL[action.scope];
        const where = action.pullRequest === undefined ? action.commit : `${action.commit}, #${action.pullRequest}`;
        lines.push(`  - ${label === undefined ? "" : `${label}: `}${action.text} (${where})`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
};

/**
 * Check for an update and print the report, as lines or as one JSON object.
 * Returns `0` whatever the status, since the status is the result and it is
 * printed; throws where the check could not be made, so a failure is never
 * read as "up to date".
 */
export const checkUpdate = async (edges: UpdateEdges): Promise<number> => {
  const { http, installed, stdout } = edges;
  if (!SEMVER.test(installed)) {
    throw new Error(`The installed package's version is ${JSON.stringify(installed)}, not \`<major>.<minor>.<patch>\`, so it cannot be compared with a release.`);
  }
  const repo = sourceOf(edges.packageSource, edges.packageRepository);
  const latest = await latestVersion(http, repo);
  const releaseUrl = releasePage(repo, latest);
  let actions: readonly PendingAction[] = [];
  // Nothing newer needs no manifest, and a release published before #856 has none.
  if (compare(latest, installed) > 0) {
    const url = `https://github.com/${repo}/releases/download/v${latest}/release-manifest.json`;
    const { status, body } = await http.text(url);
    if (status !== 200) throw new Error(`${url} answered ${status}, so the adopter actions since ${installed} could not be read.`);
    actions = pendingActions(body, url, installed, latest);
  }
  const status: UpdateStatus = compare(latest, installed) <= 0 ? "up-to-date" : actions.length === 0 ? "clean-update" : "action-required";
  const report: UpdateReport = { installedVersion: installed, latestVersion: latest, status, releaseUrl, adopterActions: actions };
  stdout(edges.json ? `${JSON.stringify(report)}\n` : render(report, repo));
  return 0;
};

const TIMEOUT_MS = 30_000;

/** `fetch`, with a time limit, and a failure to reach `url` thrown naming it and why. */
const request = async (url: string, init: RequestInit): Promise<Response> => {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    throw new Error(`${url} could not be reached: ${error instanceof Error ? error.message : String(error)}${cause}`);
  }
};

/** The two requests over this process's own `fetch`, with no token. */
export const liveReleaseHttp: ReleaseHttp = {
  redirect: async (url) => {
    const response = await request(url, { method: "HEAD", redirect: "manual" });
    return { status: response.status, location: response.headers.get("location") ?? undefined };
  },
  text: async (url) => {
    const response = await request(url, { redirect: "follow" });
    return { status: response.status, body: await response.text() };
  },
};

/** The `check-update` subcommand: this package's own version and repository, and the live requests behind `checkUpdate`. */
export const runCheckUpdate = (
  settings: InputValues<typeof CHECK_UPDATE>,
  options: { readonly json: boolean },
  stdout: (text: string) => void,
): Promise<number> =>
  checkUpdate({
    http: liveReleaseHttp,
    installed: VERSION,
    packageSource: settings.PACKAGE_SOURCE,
    packageRepository: REPOSITORY,
    json: options.json,
    stdout,
  });
