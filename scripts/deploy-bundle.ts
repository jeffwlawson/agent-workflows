import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/**
 * The deploy bundle (#856, ADR 0013): `agent-service-<version>.tgz` and its
 * `.sha256`, the `deploy/` tree of the commit checked out, attached to the
 * tag's GitHub Release beside the npm tarball. A service host fetches it with
 * no token and checks it against the digest before updating its scripts, so a
 * release that changes a deploy script no longer asks for a copy by hand.
 * `deploy/` stays out of the npm tarball (`ci.yml`'s guard): the package is
 * the runner, the bundle is the host's.
 *
 * Read from git, not the working tree, so an untracked file or an unstaged
 * edit cannot ship, and the archive's entries are in the paths and modes the
 * commit holds (no group or other write, whatever `tar.umask` says). Gzipped here rather than by `git archive`, with no name or
 * time in the header, so a re-run on the same commit writes the same bytes and
 * a digest already attached still names a bundle built again.
 *
 * It then holds the archive to the tree: every file under `deploy/` at the
 * commit, and nothing else. `publish.yml` runs it before attaching anything,
 * and `ci.yml` runs it on every change, so a broken bundle is red before a tag.
 *
 * Release policy, run from source like `release-notes.ts` and excluded from
 * the build. Nothing built may import it.
 */

export const TREE = "deploy";

/** The archive's file name for a version. */
export const bundleName = (version: string): string => `agent-service-${version}.tgz`;

/** The `.sha256` file's line, in the form `sha256sum` writes and `sha256sum -c` reads. */
export const digestLine = (bytes: Buffer, name: string): string =>
  `${createHash("sha256").update(bytes).digest("hex")}  ${name}\n`;

/**
 * The difference between the files an archive lists and the tree's: what the
 * tree has and the archive lacks, and what the archive has that the tree does
 * not. Directory entries (ending `/`) are not files and are ignored.
 */
export const treeDifference = (
  listed: readonly string[],
  tree: readonly string[],
): { readonly missing: readonly string[]; readonly extra: readonly string[] } => {
  const files = new Set(listed.filter((entry) => entry !== "" && !entry.endsWith("/")));
  const expected = new Set(tree.filter((entry) => entry !== ""));
  return {
    missing: [...expected].filter((file) => !files.has(file)).sort(),
    extra: [...files].filter((file) => !expected.has(file)).sort(),
  };
};

const SEMVER = /^\d+\.\d+\.\d+$/;

const run = (command: string, args: readonly string[]): Buffer =>
  execFileSync(command, [...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });

const fail = (message: string): never => {
  console.error(`::error::${message}`);
  process.exit(1);
};

// Run by `publish.yml` and `ci.yml`, not when imported by a test. The arguments
// are the version and the directory to write the two files into; the archive's
// path is written to stdout.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const [version, destination] = args;
  if (version === undefined || destination === undefined || args.length !== 2 || !SEMVER.test(version)) {
    fail(`Usage: deploy-bundle.ts <major.minor.patch> <directory>. Refusing: ${args.join(" ")}`);
  }
  const name = bundleName(version as string);
  const archive = path.join(destination as string, name);

  let tree: string[] = [];
  let tar: Buffer = Buffer.alloc(0);
  try {
    tree = run("git", ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", TREE]).toString("utf8").split("\0");
    tar = run("git", ["-c", "tar.umask=022", "archive", "--format=tar", "HEAD", "--", TREE]);
  } catch (error) {
    fail(`git could not read ${TREE}/ at HEAD, so there is no deploy bundle to pack: ${(error as Error).message}`);
  }
  if (tree.every((entry) => entry === "")) fail(`HEAD has no files under ${TREE}/, so the deploy bundle would be empty.`);

  const bytes = gzipSync(tar, { level: 9 });
  fs.mkdirSync(destination as string, { recursive: true });
  fs.writeFileSync(archive, bytes);
  fs.writeFileSync(`${archive}.sha256`, digestLine(bytes, name));

  const listed = run("tar", ["-tzf", archive]).toString("utf8").split("\n");
  const { missing, extra } = treeDifference(listed, tree);
  if (missing.length > 0 || extra.length > 0) {
    fs.rmSync(archive, { force: true });
    fs.rmSync(`${archive}.sha256`, { force: true });
    fail(
      `${name} does not hold the ${TREE}/ tree at HEAD.` +
        (missing.length > 0 ? ` Missing: ${missing.join(", ")}.` : "") +
        (extra.length > 0 ? ` Not in the tree: ${extra.join(", ")}.` : ""),
    );
  }
  process.stdout.write(`${archive}\n`);
}
