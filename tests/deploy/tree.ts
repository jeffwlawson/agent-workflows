import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The deploy tree (ADR 0011, ADR 0013) as the deploy suites lay it out in a
 * scratch directory: `agent-service.sh` and `lib.sh` at its top, beside the
 * operator's `agent-service.conf`, the Unraid adapter in `host/`, the box's
 * scripts in `box/` and the compatibility shims in `unraid/`, as the release's
 * deploy bundle holds them and a host keeps them.
 */
export const DEPLOY = path.join(import.meta.dirname, "..", "..", "deploy");

/** Where a script of the tree is, by its path below `deploy/`. */
export const deployFile = (relative: string): string => path.join(DEPLOY, relative);

/** Every file of the tree, by its path below `deploy/`, sorted. */
export const deployFiles = (): string[] =>
  (fs.readdirSync(DEPLOY, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(DEPLOY, path.join(entry.parentPath, entry.name)))
    .sort();

/**
 * Copies the tree into `dest`, but for the files `without` names (paths below
 * `deploy/`), so a suite can stand in for a script or leave one out.
 */
export const copyDeployTree = (dest: string, without: readonly string[] = []): void => {
  for (const file of deployFiles()) {
    if (without.includes(file)) continue;
    fs.mkdirSync(path.dirname(path.join(dest, file)), { recursive: true });
    fs.copyFileSync(deployFile(file), path.join(dest, file));
  }
};

/**
 * `box/agent-box-ctl` as it ships, but for the lines naming its places, which
 * it never reads from the environment: its box.conf, its own path and the
 * box's scripts moved under `boxRoot` (`etc/box.conf`, `sbin/agent-box-ctl`,
 * `lib`), its PATH led by `bin`, and FAKE and TMPDIR kept through the env -i
 * that drops the caller's environment (#860). The owner box.conf and its
 * folder must have is the account the tests run as, since they cannot chown a
 * file to root, unless `rootUid` names another.
 */
export const relocatedBoxCtl = (boxRoot: string, bin: string, rootUid: number = process.getuid?.() ?? 0): string => {
  const lines: [string, string][] = [
    ["ROOT_UID=0", `ROOT_UID=${rootUid}`],
    ["BOX_CONF=/etc/agent-service/box.conf", `BOX_CONF=${boxRoot}/etc/box.conf`],
    ["BOX_CTL=/usr/local/sbin/agent-box-ctl", `BOX_CTL=${boxRoot}/sbin/agent-box-ctl`],
    ["BOX_LIB=/usr/local/lib/agent-service", `BOX_LIB=${boxRoot}/lib`],
    ["SAFE_PATH=/usr/local/sbin:", `SAFE_PATH=${bin}:`],
    ["exec env -i AGENT_BOX_CTL_ENV=clean", 'exec env -i FAKE="$FAKE" TMPDIR="$TMPDIR" AGENT_BOX_CTL_ENV=clean'],
  ];
  let text = fs.readFileSync(deployFile("box/agent-box-ctl"), "utf8");
  for (const [from, to] of lines) {
    if (text.split(from).length !== 2) throw new Error(`box/agent-box-ctl names ${from} other than once`);
    text = text.replace(from, to);
  }
  return text;
};
