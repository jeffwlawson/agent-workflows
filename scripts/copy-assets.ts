import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The half of the build `tsc` will not do.
 *
 * Every runner resolves its prompt relative to `import.meta.dirname` —
 * `implement/prompt.md` sits beside `implement/implement.ts`. Compiled, that
 * path becomes `dist/implement/`, and `tsc` emits `.js` and nothing else. The
 * package publishes `files: ["dist"]`, so a prompt that is not copied resolves
 * fine in a checkout and is simply absent from the tarball — a failure that
 * appears only on a published version, in another repo's CI.
 *
 * `init` (#6) reads the reference callers the same way — `examples/callers/`
 * relative to its own module — so those are assets on the same terms, and the
 * same failure: an `init` that scaffolds correctly from a checkout and finds an
 * empty directory once published.
 *
 * Copies by walking rather than from a list, for the same reason the checks in
 * `tests/workflows.test.ts` do: a prompt added with a new runner is the exact
 * file nobody would remember to add to a list.
 */

/**
 * Build output and scratch: never inputs, and `output/` is gitignored.
 *
 * `docs` is here because the package moved to its own repository root. While it
 * lived at `.sandcastle/agent-workflows/`, the repo's `docs/` was outside the
 * package and could not be reached by this walk; now it is a sibling of the
 * runner directories and looks exactly like one. Without this the tarball ships
 * `friction.md`, `ADOPTING.md` and `parity.md` to every consumer — 30 kB to
 * 102 kB — and the walk that exists so a new prompt is never forgotten quietly
 * becomes a walk that publishes the internal log.
 *
 * `evals` is the same shape (#617): the golden-PR cases for the review and fix
 * prompts are Markdown in folders beside the runners, run by hand from a
 * checkout, and no runner reads them.
 */
const SKIPPED_DIRS = new Set(["dist", "node_modules", "output", "docs", "evals"]);

/**
 * What counts as an asset: a prompt, a reference caller, the `bwrap`
 * sandbox's inside relay, `engine/relay.mjs`, which runs alone inside the
 * sandbox and so is plain JavaScript `tsc` does not emit (#461), or a file of
 * the status door's Priority Board.
 *
 * The `.yml` half is scoped to `examples/` rather than written as an extension
 * rule, and that is not tidiness. `.github/workflows/` is a sibling directory
 * full of `.yml` that no runner reads and that nothing should publish — the
 * reusable halves are referenced over the network, not shipped — so a bare
 * "copy every .yml" would put eleven workflow files into the tarball and make
 * this walk the thing that publishes them.
 *
 * The status door's Priority Board (#884) is the fourth: static HTML, CSS and
 * plain ESM JavaScript in `service/ui/`, which the door serves from beside its
 * own module and the browser runs unbuilt. Scoped to that directory for the
 * `.yml` reason, and by extension, so `view.d.ts`, the view-model's contract
 * for the tests, stays behind.
 */
const isAsset = (rel: string, name: string): boolean =>
  name.endsWith(".md") ||
  (rel.startsWith("examples/") && name.endsWith(".yml")) ||
  (rel.startsWith("engine/") && name.endsWith(".mjs")) ||
  (rel.startsWith("service/ui/") && /\.(?:html|css|js)$/.test(name));

/**
 * Relative paths of every asset under `packageDir` that a runner or the status
 * door may resolve.
 *
 * Root-level `.md` is deliberately excluded: the only one is the package's own
 * README, which npm serves from the tarball root anyway, and which no runner
 * reads. Nothing in `dist/` is an input.
 */
const assetsUnder = (dir: string, prefix = ""): readonly string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) ? [] : assetsUnder(path.join(dir, entry.name), rel);
    }
    // `prefix` is empty only at the package root, which is the one level whose
    // Markdown is documentation rather than an asset.
    return prefix && isAsset(rel, entry.name) ? [rel] : [];
  });

/** Copy every asset into `outDir`, keeping the path a runner will look under. */
export const copyAssets = (packageDir: string, outDir: string): readonly string[] => {
  const assets = assetsUnder(packageDir);
  for (const rel of assets) {
    const destination = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(packageDir, rel), destination);
  }
  return assets;
};

// Run as a build step, not when imported by a test — the same realpath guard
// `src/cli.ts` uses. Invoked from `dist/scripts/`, so the package root is two
// levels up and `dist` is one.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packageDir = path.resolve(import.meta.dirname, "..", "..");
  const copied = copyAssets(packageDir, path.join(packageDir, "dist"));
  console.log(`Copied ${copied.length} asset file(s) into dist.`);
}
