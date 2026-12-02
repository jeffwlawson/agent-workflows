/**
 * Records `rendered.json`: each case in `cases.ts`, raw and cleaned, as
 * GitHub's renderer answers it (`POST /markdown`, mode `gfm`, with the loop's
 * repository as context). Run by hand, after a change to a prose rule:
 *
 *     npx vite-node tests/fixtures/github-markdown/record.ts
 *
 * Without a login the endpoint answers sixty requests an hour, shared by every
 * run from the same address. With one it answers 5,000, so a maintainer
 * records with:
 *
 *     GITHUB_TOKEN=$(gh auth token) npx vite-node tests/fixtures/github-markdown/record.ts
 *
 * The token is read from `GITHUB_TOKEN` alone, sent as a bearer token, and
 * written nowhere. Either way it renders only what changed:
 * a text the recording already holds byte for byte, raw or cleaned, keeps its
 * recorded HTML, and each new or changed text costs one request. It says how
 * many it will make before it makes them. `tests/clean.test.ts` still holds
 * each recorded `cleaned` to what `clean` makes today, so a kept entry that is
 * stale fails there.
 *
 * Behind a proxy, set `NODE_USE_ENV_PROXY=1` so `fetch` uses it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { clean } from "../../../shared/clean.js";
import { CASES, CONTEXT } from "./cases.js";

interface Rendered {
  readonly name: string;
  readonly raw: string;
  readonly cleaned: string;
  readonly rawHtml: string;
  readonly cleanedHtml: string;
}

const file = path.join(import.meta.dirname, "rendered.json");
const recorded: readonly Rendered[] = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Rendered[]) : [];

/** Every text the recording holds, raw or cleaned, to the HTML GitHub answered for it. */
const known = new Map<string, string>(recorded.flatMap(({ raw, cleaned, rawHtml, cleanedHtml }) => [[raw, rawHtml], [cleaned, cleanedHtml]] as const));

const texts = CASES.map(({ name, fields }) => ({ name, raw: fields.join("\n\n"), cleaned: fields.map((field) => clean(field, { hosts: [] })).join("\n\n") }));
const toRender = [...new Set(texts.flatMap(({ raw, cleaned }) => [raw, cleaned]))].filter((text) => !known.has(text));
console.log(`${toRender.length} text(s) to render, of ${texts.length * 2}.`);

const token = process.env["GITHUB_TOKEN"] ?? "";

const render = async (text: string): Promise<string> => {
  const response = await fetch("https://api.github.com/markdown", {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      ...(token === "" ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ text, mode: "gfm", context: CONTEXT }),
  });
  if (response.status === 403 || response.status === 429) {
    const reset = Number(response.headers.get("x-ratelimit-reset") ?? "");
    const when = Number.isFinite(reset) && reset > 0 ? ` at ${new Date(reset * 1000).toISOString()}` : "";
    throw new Error(
      `POST /markdown answered ${response.status}: GitHub's rate limit on rendering is spent. Set GITHUB_TOKEN (GITHUB_TOKEN=$(gh auth token)) for 5,000 requests an hour, or wait for the limit to reset${when}.`,
    );
  }
  if (!response.ok) throw new Error(`POST /markdown answered ${response.status}: ${await response.text()}`);
  return response.text();
};

// What was rendered before a refusal (a 403 or a 429 at the hourly limit) is kept, not lost with it.
let refused: unknown;
try {
  for (const text of toRender) known.set(text, await render(text));
} catch (error) {
  refused = error;
}

const rendered: Rendered[] = texts.flatMap(({ name, raw, cleaned }) => {
  const rawHtml = known.get(raw);
  const cleanedHtml = known.get(cleaned);
  return rawHtml === undefined || cleanedHtml === undefined ? [] : [{ name, raw, cleaned, rawHtml, cleanedHtml }];
});
fs.writeFileSync(file, `${JSON.stringify(rendered, null, 2)}\n`);
if (refused !== undefined) {
  const missing = texts.filter(({ name }) => !rendered.some((entry) => entry.name === name)).map(({ name }) => name);
  console.error(`Not recorded, so run this again within the hour's allowance: ${missing.join("; ")}.`);
  throw refused;
}
