/**
 * The protected paths at the publish seam (#891): what an agent's commits may
 * change only where a maintainer added `agent:allow-protected` where the run
 * reads it. A workflow under `.github/workflows/` or an action under
 * `.github/actions/` runs with the repository's secrets on its next event, and
 * `.claude/` holds the hooks Claude Code runs in the next `review` or `fix`, so
 * a change to any of them is code that runs outside the agent's sandbox. Pure:
 * the bundle check (`shared/bundle.ts`) hands it the paths a push would change.
 *
 * A path is protected where it is one of the roots, is under one, or is the
 * `.github` above two of them: a commit that turns `.github` or `.claude`
 * into a file or a link changes what is read there as surely as one that
 * edits a file under it.
 */
export const PROTECTED_ROOTS: readonly string[] = [".github/workflows", ".github/actions", ".claude"];

/** Whether a change to `file`, as git names it from the repository's root, is a change to a protected path. */
export const isProtected = (file: string): boolean =>
  PROTECTED_ROOTS.some((root) => file === root || file.startsWith(`${root}/`) || root.startsWith(`${file}/`));

/** Those of `files` that are protected, in their order. */
export const protectedIn = (files: readonly string[]): readonly string[] => files.filter(isProtected);
