/**
 * The longest run of backticks a fenced text keeps. Its fence is one longer,
 * and GitHub's renderer mishandles a fence of 256 or more, so a longer run in
 * the text would otherwise close the block and let the rest render.
 */
export const MAX_BACKTICK_RUN = 200;

/**
 * `text` in a fenced block no line of it can close (#835): every run of
 * backticks capped at `MAX_BACKTICK_RUN`, with what was removed said after it,
 * and the fence one backtick longer than the longest run left, and never
 * shorter than three. `info` follows the opening fence: `diff`, `text`.
 */
export const fenced = (text: string, info = ""): string => {
  const capped = text.replace(/`+/g, (run) =>
    run.length <= MAX_BACKTICK_RUN ? run : `${"`".repeat(MAX_BACKTICK_RUN)} (${run.length - MAX_BACKTICK_RUN} more backticks removed)`,
  );
  const longest = Math.max(2, ...[...capped.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${info}\n${capped}\n${fence}`;
};
