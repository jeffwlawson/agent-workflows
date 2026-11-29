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
