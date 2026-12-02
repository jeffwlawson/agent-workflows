/**
 * Records `rendered.json`: each case in `cases.ts`, raw and cleaned, as
 * GitHub's renderer answers it (`POST /markdown`, mode `gfm`, with the loop's
 * repository as context). Run by hand, after a change to a prose rule:
 *
 *     npx vite-node tests/fixtures/github-markdown/record.ts
 *
 * It needs no token: the endpoint answers anonymously, sixty requests an hour.
 * Behind a proxy, set `NODE_USE_ENV_PROXY=1` so `fetch` uses it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { clean } from "../../../shared/clean.js";
import { CASES, CONTEXT } from "./cases.js";

const render = async (text: string): Promise<string> => {
  const response = await fetch("https://api.github.com/markdown", {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "content-type": "application/json" },
    body: JSON.stringify({ text, mode: "gfm", context: CONTEXT }),
  });
  if (!response.ok) throw new Error(`POST /markdown answered ${response.status}: ${await response.text()}`);
  return response.text();
};

const rendered = [];
for (const { name, fields } of CASES) {
  const raw = fields.join("\n\n");
  const cleaned = fields.map((field) => clean(field)).join("\n\n");
  rendered.push({ name, raw, cleaned, rawHtml: await render(raw), cleanedHtml: await render(cleaned) });
}
fs.writeFileSync(path.join(import.meta.dirname, "rendered.json"), `${JSON.stringify(rendered, null, 2)}\n`);
