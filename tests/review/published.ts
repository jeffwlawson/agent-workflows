import { handOverParsers, type Findings } from "../../review/hand-over.js";
import type { HandedFinding } from "../../shared/review-findings.js";

/**
 * The runner's hand-over of its findings as `review:publish` reads them back:
 * through the same reader, so a suggestion comes out `Code` and a body cleaned,
 * as they are where the threads are written (#917).
 */
export const published = (handed: readonly HandedFinding[]): Findings =>
  handOverParsers({ pr: 1, threads: new Set() })["findings.json"](JSON.stringify(handed), "", {
    hosts: [],
    changes: [],
    file: "review's findings.json",
  });
