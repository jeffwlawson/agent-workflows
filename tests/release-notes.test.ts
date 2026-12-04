import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adopterActions,
  adopterActionSection,
  NO_ACTION,
  NO_EARLIER_RELEASE,
  releaseManifest,
  releaseNotes,
} from "../scripts/release-notes.js";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";

/**
 * The Release's *Adopter action* section (#621), read from `Adopter-Action:`
 * trailers in the commits between the previous `v*` tag and this one. The log
 * is the text `git log --format=LOG_FORMAT` prints: each commit a record that
 * starts with the record separator, its short SHA on the first line and its
 * whole message after.
 */
const commit = (sha: string, message: string): string => `\x1e${sha}\n${message}\n`;
const log = (...commits: readonly string[]): string => commits.join("");

describe("the adopter action section", () => {
  it("says there is no adopter action when no commit carries a trailer", () => {
    const section = adopterActionSection(log(commit("abc1234", "fix(review): a thing (#10)\n\nBody.")));

    expect(section).toBe(`## Adopter action\n\n${NO_ACTION}\n`);
    expect(NO_ACTION).toBe("No adopter action.");
  });

  it("says so for a range with no commits at all", () => {
    expect(adopterActionSection("")).toBe(`## Adopter action\n\n${NO_ACTION}\n`);
  });

  it("lists one trailer with its short SHA and pull request", () => {
    const section = adopterActionSection(
      log(commit("abc1234", "feat(merge): a thing (#585)\n\nBody.\n\nAdopter-Action: Subscribe the App to the `pull_request_review` event in its settings.")),
    );

    expect(section).toBe(
      "## Adopter action\n\n- Subscribe the App to the `pull_request_review` event in its settings. (abc1234, #585)\n",
    );
  });

  it("lists several, from one commit and from several, in log order", () => {
    const section = adopterActionSection(
      log(
        commit("1111111", "feat: one (#2)\n\nAdopter-Action: First.\nAdopter-Action: Second."),
        commit("2222222", "feat: two (#1)\n\nAdopter-Action: Third."),
      ),
    );

    expect(section).toBe("## Adopter action\n\n- First. (1111111, #2)\n- Second. (1111111, #2)\n- Third. (2222222, #1)\n");
  });

  // A squash merge puts each commit's message end to end, so a trailer of an
  // early commit sits in the middle of the body, not in its last paragraph.
  it("takes a trailer from the middle of a squash body", () => {
    const body = [
      "feat(doctor): a change (#611) (#678)",
      "",
      "* feat(doctor): first commit (#611)",
      "",
      "Its body.",
      "",
      "Adopter-Action: Re-copy the caller from examples/callers/review.yml.",
      "Co-Authored-By: Claude <noreply@anthropic.com>",
      "",
      "* docs: second commit (#611)",
      "",
      "More.",
      "",
      "---------",
      "",
      "Co-authored-by: someone <someone@users.noreply.github.com>",
    ].join("\n");

    expect(adopterActionSection(log(commit("ba0c0d6", body)))).toBe(
      "## Adopter action\n\n- Re-copy the caller from examples/callers/review.yml. (ba0c0d6, #678)\n",
    );
  });

  it("does not take the key mentioned mid-sentence, or indented", () => {
    const section = adopterActionSection(
      log(commit("abc1234", "docs: the convention (#621)\n\nA change carries an Adopter-Action: trailer when it must.\n  Adopter-Action: indented, quoted.")),
    );

    expect(section).toBe(`## Adopter action\n\n${NO_ACTION}\n`);
  });

  it("matches the key at the start of a line in any case", () => {
    const section = adopterActionSection(
      log(commit("abc1234", "feat: x (#3)\n\nadopter-action: Lower.\nADOPTER-ACTION:Upper, no space.")),
    );

    expect(section).toBe("## Adopter action\n\n- Lower. (abc1234, #3)\n- Upper, no space. (abc1234, #3)\n");
  });

  it("names only the SHA where the subject ends in no pull request number", () => {
    const section = adopterActionSection(
      log(commit("abc1234", "chore: pushed directly (#3 is mentioned)\n\nAdopter-Action: Do it.")),
    );

    expect(section).toBe("## Adopter action\n\n- Do it. (abc1234)\n");
  });

  it("skips a trailer with no sentence, and reads a CRLF message", () => {
    const section = adopterActionSection(log(commit("abc1234", "feat: x (#4)\r\n\r\nAdopter-Action:   \r\nAdopter-Action: Real.\r\n")));

    expect(section).toBe("## Adopter action\n\n- Real. (abc1234, #4)\n");
  });

  // A trailer's text goes into the Release body, where a mention notifies (#682).
  it("neutralises a mention in a trailer's text, and leaves one in a code span as written", () => {
    const section = adopterActionSection(
      log(commit("abc1234", "feat: x (#5)\n\nAdopter-Action: Ask @someone or @org/team, then run `npm i @scope/pkg`; mail a@b.com.")),
    );

    expect(section).toBe(
      "## Adopter action\n\n- Ask @\u200Dsomeone or @\u200Dorg/team, then run `npm i @scope/pkg`; mail a@b.com. (abc1234, #5)\n",
    );
  });

  it("says there is no earlier release to compare with when there is no earlier tag", () => {
    expect(adopterActionSection(undefined)).toBe(`## Adopter action\n\n${NO_EARLIER_RELEASE}\n`);
    expect(NO_EARLIER_RELEASE).toBe("No earlier release to compare with.");
  });
});

describe("the Release body", () => {
  it("keeps the install sentence and carries the section after it", () => {
    const body = releaseNotes(log(commit("abc1234", "feat: x (#4)\n\nAdopter-Action: Real.")));

    expect(body).toMatch(/^Install without a registry token: npm install the tarball attached below, by its URL\. /);
    expect(body).toContain(".sha256");
    expect(body.endsWith("\n\n## Adopter action\n\n- Real. (abc1234, #4)\n")).toBe(true);
  });
});

/**
 * `release-manifest.json` (#856): the same trailers, scoped, for every release
 * the tag's history holds, so a version check reads every action across the
 * releases it skips from one asset.
 */
describe("a release's adopter actions, as the manifest records them", () => {
  it("parses each scope off the sentence, and keeps the commit and pull request", () => {
    const actions = adopterActions(
      log(
        commit(
          "1111111",
          "feat: x (#7)\n\nAdopter-Action: Per box: Run `sudo bash ~/install-box.sh` on the agent box.\nAdopter-Action: per app:Subscribe the App to `push`.",
        ),
        commit("2222222", "feat: y\n\nAdopter-Action: PER REPOSITORY: Re-copy the callers.\nAdopter-Action: Unscoped, as old ones are."),
      ),
    );

    expect(actions).toEqual([
      { scope: "per-box", text: "Run `sudo bash ~/install-box.sh` on the agent box.", commit: "1111111", pullRequest: 7 },
      { scope: "per-app", text: "Subscribe the App to `push`.", commit: "1111111", pullRequest: 7 },
      { scope: "per-repository", text: "Re-copy the callers.", commit: "2222222" },
      { scope: "unscoped", text: "Unscoped, as old ones are.", commit: "2222222" },
    ]);
  });

  it("reads a squash body and CRLF, and ignores the key mid-sentence or indented, and empty sentences", () => {
    const actions = adopterActions(
      log(
        commit(
          "abc1234",
          "feat: x (#1) (#9)\r\n\r\n* first (#1)\r\n\r\nAdopter-Action: Per box: Real.\r\nCo-Authored-By: a <a@b>\r\n\r\n* second\r\n\r\nA change carries an Adopter-Action: trailer.\r\n  Adopter-Action: indented.\r\nAdopter-Action:   \r\nAdopter-Action: Per App:  \r\n",
        ),
      ),
    );

    expect(actions).toEqual([{ scope: "per-box", text: "Real.", commit: "abc1234", pullRequest: 9 }]);
  });

  it("has none for a first release, which has no range", () => {
    expect(adopterActions(undefined)).toEqual([]);
  });

  it("leaves the Release body's sentence whole, scope prefix and all", () => {
    expect(adopterActionSection(log(commit("abc1234", "feat: x (#4)\n\nAdopter-Action: Per box: Do it.")))).toBe(
      "## Adopter action\n\n- Per box: Do it. (abc1234, #4)\n",
    );
  });
});

describe("the release manifest", () => {
  it("keys every v<semver> release by its version in semver order, and leaves other tags out", () => {
    const manifest = releaseManifest("0.10.0", [
      { tag: "v0.10.0", previous: "v0.9.2", log: log(commit("ccccccc", "feat: c (#3)\n\nAdopter-Action: Per App: C.")) },
      { tag: "v0.9.2", previous: "v0.9.1", log: "" },
      { tag: "v0.9.1", previous: undefined, log: undefined },
      { tag: "v1.0.0-rc.1", previous: "v0.10.0", log: "" },
    ]);

    expect(manifest).toEqual({
      schema: 1,
      version: "0.10.0",
      releases: {
        "0.9.1": { tag: "v0.9.1", previous: null, adopterActions: [] },
        "0.9.2": { tag: "v0.9.2", previous: "v0.9.1", adopterActions: [] },
        "0.10.0": {
          tag: "v0.10.0",
          previous: "v0.9.2",
          adopterActions: [{ scope: "per-app", text: "C.", commit: "ccccccc", pullRequest: 3 }],
        },
      },
    });
    expect(Object.keys(manifest.releases)).toEqual(["0.9.1", "0.9.2", "0.10.0"]);
  });
});

/**
 * The script on a history with pre-releases and several trailers in a range
 * (#682): a range is read from the last release, never a pre-release, and its
 * items are listed oldest first.
 */
describe("release-notes.ts on a history with pre-releases", () => {
  const SCRIPT = path.resolve("scripts", "release-notes.ts");
  let repo = "";

  const run = (cwd: string, command: string, args: readonly string[]): string =>
    execFileSync(command, [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: SUBPROCESS_TIMEOUT,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  const git = (...args: readonly string[]): string => run(repo, "git", args);
  const commitOn = (message: string): void => {
    git("commit", "--quiet", "--allow-empty", "-m", message);
  };
  const sha = (rev: string): string => git("rev-parse", "--short", rev).trim();

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-"));
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.email", "scratch@example.invalid");
    git("config", "user.name", "scratch");
    git("config", "commit.gpgsign", "false");
    commitOn("feat: zero (#1)");
    git("tag", "v0.1.0");
    commitOn("feat: one (#2)\n\nAdopter-Action: First.");
    commitOn("feat: two (#3)\n\nAdopter-Action: Second.");
    git("tag", "v0.2.0");
    commitOn("feat: three (#4)\n\nAdopter-Action: Third.");
    git("tag", "v0.3.0-rc.1");
    commitOn("feat: four (#5)\n\nAdopter-Action: Fourth.");
    git("tag", "v0.3.0");
  }, 16 * SUBPROCESS_TIMEOUT);

  afterAll(() => {
    if (repo !== "") fs.rmSync(repo, { recursive: true, force: true });
  });

  it("lists a release's items oldest first", () => {
    expect(run(repo, process.execPath, [SCRIPT, "v0.2.0"])).toBe(
      releaseNotes(log(commit(sha("v0.2.0~1"), "feat: one (#2)\n\nAdopter-Action: First."), commit(sha("v0.2.0"), "feat: two (#3)\n\nAdopter-Action: Second."))),
    );
  }, 2 * SUBPROCESS_TIMEOUT);

  it("reads a release's range from the last release, skipping a pre-release between", () => {
    const manifest = JSON.parse(run(repo, process.execPath, [SCRIPT, "--manifest", "v0.3.0"])) as ReturnType<typeof releaseManifest>;

    expect(manifest.releases["0.3.0"]?.previous).toBe("v0.2.0");
    expect(manifest.releases["0.3.0"]?.adopterActions.map((action) => action.text)).toEqual(["Third.", "Fourth."]);
  }, 5 * SUBPROCESS_TIMEOUT);
});

/**
 * A history git cannot describe (#682): only git's own "no names" is no
 * earlier release. Anything else, here a commit object gone from the store,
 * stops the run rather than publishing a Release that says there is none.
 */
describe("release-notes.ts on a history git cannot read", () => {
  const SCRIPT = path.resolve("scripts", "release-notes.ts");
  let repo = "";

  const run = (cwd: string, command: string, args: readonly string[]): string =>
    execFileSync(command, [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: SUBPROCESS_TIMEOUT,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  const git = (...args: readonly string[]): string => run(repo, "git", args);
  const commitOn = (message: string): void => {
    git("commit", "--quiet", "--allow-empty", "-m", message);
  };

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-"));
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.email", "scratch@example.invalid");
    git("config", "user.name", "scratch");
    git("config", "commit.gpgsign", "false");
    commitOn("feat: zero (#1)");
    git("tag", "v0.1.0");
    commitOn("feat: one (#2)");
    commitOn("feat: two (#3)");
    git("tag", "v0.2.0");
  }, 16 * SUBPROCESS_TIMEOUT);

  afterAll(() => {
    if (repo !== "") fs.rmSync(repo, { recursive: true, force: true });
  });

  it("says there is no earlier release for the first release, on a root commit", () => {
    expect(run(repo, process.execPath, [SCRIPT, "v0.1.0"])).toBe(releaseNotes(undefined));
  }, 2 * SUBPROCESS_TIMEOUT);

  it("stops, rather than saying there is no earlier release, where git fails for another reason", () => {
    const parent = git("rev-parse", "v0.2.0^").trim();
    fs.rmSync(path.join(repo, ".git", "objects", parent.slice(0, 2), parent.slice(2)));

    expect(() => run(repo, process.execPath, [SCRIPT, "v0.2.0"])).toThrow(/could not be read/);
  }, 2 * SUBPROCESS_TIMEOUT);
});

/**
 * The script itself, in manifest mode, on a real history: three releases, a
 * tag that is not a release, and a later tag the manifest's tag does not hold.
 */
describe("release-notes.ts --manifest on a git history", () => {
  const SCRIPT = path.resolve("scripts", "release-notes.ts");
  let repo = "";

  const run = (cwd: string, command: string, args: readonly string[]): string =>
    execFileSync(command, [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: SUBPROCESS_TIMEOUT,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  const git = (...args: readonly string[]): string => run(repo, "git", args);
  const commitOn = (message: string): void => {
    git("commit", "--quiet", "--allow-empty", "-m", message);
  };

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "release-manifest-"));
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.email", "scratch@example.invalid");
    git("config", "user.name", "scratch");
    git("config", "commit.gpgsign", "false");
    commitOn("feat: first (#1)\n\nAdopter-Action: Per box: Before any release, so read by none.");
    git("tag", "v0.1.0");
    commitOn("feat: second (#2)\n\nAdopter-Action: Per box: Run install-box.sh.");
    git("tag", "not-a-release");
    commitOn("fix: third (#3)");
    git("tag", "v0.2.0");
    commitOn("feat: fourth (#4)\r\n\r\nadopter-action: per repository: Re-copy the callers.\r\nAdopter-Action: Unscoped.");
    git("tag", "v0.10.0");
    commitOn("feat: after (#5)\n\nAdopter-Action: Per App: Later.");
    git("tag", "v0.11.0");
  }, 16 * SUBPROCESS_TIMEOUT);

  afterAll(() => {
    if (repo !== "") fs.rmSync(repo, { recursive: true, force: true });
  });

  it("writes every release up to the tag, each with its own range's actions", () => {
    const manifest = JSON.parse(run(repo, process.execPath, [SCRIPT, "--manifest", "v0.10.0"])) as ReturnType<typeof releaseManifest>;
    const sha = (rev: string): string => git("rev-parse", "--short", rev).trim();

    expect(manifest).toEqual({
      schema: 1,
      version: "0.10.0",
      releases: {
        "0.1.0": { tag: "v0.1.0", previous: null, adopterActions: [] },
        "0.2.0": {
          tag: "v0.2.0",
          previous: "v0.1.0",
          adopterActions: [{ scope: "per-box", text: "Run install-box.sh.", commit: sha("v0.2.0~1"), pullRequest: 2 }],
        },
        "0.10.0": {
          tag: "v0.10.0",
          previous: "v0.2.0",
          adopterActions: [
            { scope: "per-repository", text: "Re-copy the callers.", commit: sha("v0.10.0"), pullRequest: 4 },
            { scope: "unscoped", text: "Unscoped.", commit: sha("v0.10.0"), pullRequest: 4 },
          ],
        },
      },
    });
  }, 5 * SUBPROCESS_TIMEOUT);

  it("writes the same bytes on a second run", () => {
    expect(run(repo, process.execPath, [SCRIPT, "--manifest", "v0.11.0"])).toBe(
      run(repo, process.execPath, [SCRIPT, "--manifest", "v0.11.0"]),
    );
  }, 2 * SUBPROCESS_TIMEOUT);

  it("still writes the Release body, unchanged, without the flag", () => {
    expect(run(repo, process.execPath, [SCRIPT, "v0.2.0"])).toBe(
      releaseNotes(log(commit(git("rev-parse", "--short", "v0.2.0~1").trim(), "feat: second (#2)\n\nAdopter-Action: Per box: Run install-box.sh."))),
    );
  }, 2 * SUBPROCESS_TIMEOUT);

  it("refuses a tag that is not a release, or that names no commit", () => {
    expect(() => run(repo, process.execPath, [SCRIPT, "--manifest", "not-a-release"])).toThrow(/not a v<major>/);
    expect(() => run(repo, process.execPath, [SCRIPT, "--manifest", "v9.9.9"])).toThrow(/names no commit/);
    expect(() => run(repo, process.execPath, [SCRIPT, "--manifest"])).toThrow(/Usage/);
  }, 3 * SUBPROCESS_TIMEOUT);
});
