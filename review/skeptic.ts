import { asRecord, standardSchema } from "../shared/common.js";
import { meetsThreshold, type Finding, type Severity } from "../shared/review-findings.js";
import { reviewMinutes, type DisprovedFinding, type SkepticRecord } from "../shared/review-output.js";
import { describeSliceDiff, type PromptDiff } from "./review-diff.js";

/**
 * **The skeptic pass** (#863): a second agent call in the review job, with a
 * fresh context, that tries to disprove each new finding at or above the fix
 * threshold before it is posted. It keeps or drops each one, and that is all
 * it can do: it adds no finding, and changes no severity, text or anchor,
 * since its output has no field for any of them.
 *
 * Off unless the repository's `AGENT_REVIEW_SKEPTIC` is `true`, and it fails
 * safe: a finding with no ruling stands, and a call that fails posts every
 * candidate, as if the setting were off, with the body saying it did not run.
 *
 * Everything here but the call is pure. The call is handed in (`run`), and
 * the runner hands in the agent boundary the review's own call goes through.
 */

/**
 * A finding the skeptic is handed, under the id its ruling names it by: its
 * place among this round's findings, so a ruling maps back to exactly one.
 */
export interface SkepticCandidate {
  readonly id: string;
  readonly finding: Finding;
}

/**
 * The **candidates**: the findings new in this round, *Previously missed* ones
 * included, at or above the fix threshold (or meeting every threshold, as an
 * unrated one does), and not flagged maintainer-only. `findings` is the
 * review's extracted `findings` alone, so a carried finding, a criteria
 * ruling and a follow-up are never among them.
 */
export const skepticCandidates = (findings: readonly Finding[], threshold: Severity): SkepticCandidate[] =>
  findings.flatMap((finding, index) =>
    finding.maintainerOnly !== true && (finding.alwaysMeets === true || meetsThreshold(finding.severity, threshold))
      ? [{ id: `c${index + 1}`, finding }]
      : [],
  );

/** One ruling, as the skeptic returns it. */
export interface SkepticRuling {
  readonly id: string;
  readonly ruling: "keep" | "drop";
  /** What it checked to disprove the finding. A drop without one is not applied. */
  readonly reason?: string;
}

export interface SkepticOutput {
  readonly rulings: readonly SkepticRuling[];
}

/**
 * The skeptic's `<output>`: `rulings`, each an `id`, `keep` or `drop`, and a
 * `reason`. Anything else on a ruling is ignored, so no answer can carry a
 * severity, a text or an anchor into the review. A ruling that is not one of
 * the two fails the parse, which costs the pass, never a finding.
 */
export const skepticOutputSchema = standardSchema<SkepticOutput>((raw) => {
  const record = asRecord(raw, "skeptic output");
  const list = record["rulings"];
  if (!Array.isArray(list)) throw new Error("rulings must be an array");
  return {
    rulings: list.map((value, index): SkepticRuling => {
      const entry = asRecord(value, `rulings[${index}]`);
      const id = entry["id"];
      if (typeof id !== "string" || id.trim() === "") throw new Error(`rulings[${index}].id must be a non-empty string`);
      const ruling = entry["ruling"];
      if (ruling !== "keep" && ruling !== "drop") throw new Error(`rulings[${index}].ruling must be "keep" or "drop"`);
      const reason = typeof entry["reason"] === "string" ? entry["reason"].trim() : "";
      return { id: id.trim(), ruling, ...(reason === "" ? {} : { reason }) };
    }),
  };
});

/**
 * The rulings, applied to the review's findings. A `drop` with a reason, on an
 * id that was handed in, removes the finding, which is then listed with that
 * reason; the first ruling on an id is the one read. Everything else (a
 * `keep`, no ruling, a `drop` with no reason, a ruling on an id that was not
 * handed in) leaves the finding exactly as extracted. The order is kept.
 */
export const applySkepticRulings = (
  findings: readonly Finding[],
  candidates: readonly SkepticCandidate[],
  rulings: readonly SkepticRuling[],
): { findings: Finding[]; disproved: DisprovedFinding[] } => {
  const handed = new Map(candidates.map((candidate) => [candidate.finding, candidate.id]));
  const ruled = new Map<string, SkepticRuling>();
  for (const ruling of rulings) if (!ruled.has(ruling.id)) ruled.set(ruling.id, ruling);
  const kept: Finding[] = [];
  const disproved: DisprovedFinding[] = [];
  for (const finding of findings) {
    const id = handed.get(finding);
    const ruling = id === undefined ? undefined : ruled.get(id);
    if (ruling?.ruling === "drop" && ruling.reason !== undefined) {
      disproved.push({
        severity: finding.severity,
        title: finding.title,
        location: `${finding.path}:${finding.line}`,
        reason: ruling.reason,
      });
    } else {
      kept.push(finding);
    }
  }
  return { findings: kept, disproved };
};

/** What the skeptic is handed beside the candidates, each as the review was handed it. */
export interface SkepticContext {
  readonly PR_NUMBER: string;
  readonly BRANCH: string;
  readonly PR_TITLE: string;
  readonly BASE_RULES: string;
  readonly ACCEPTANCE_CRITERIA: string;
  readonly CI_STATUS: string;
  /** What `PR_DIFF` is, the line above it: `skepticDiff`. */
  readonly DIFF_SCOPE: string;
  /**
   * The whole pull request's diff, never a verification pass's scoped one; a
   * slice round's own change where the review read one (#341).
   */
  readonly PR_DIFF: string;
}

/** The skeptic's `DIFF_SCOPE` wherever it is handed the whole pull request's diff. */
export const SKEPTIC_WHOLE_DIFF_SCOPE = "The whole pull request's diff against its base:";

/**
 * The diff the skeptic is handed, and the line that says what it is. A slice
 * round that read its slice's own change (#341) hands the skeptic that change,
 * as the review had it: the candidates were raised on it, and the earlier
 * slices are files in the checkout. Every other review, a verification pass
 * included, hands the whole pull request's diff, `whole`, under the same line
 * as before.
 */
export const skepticDiff = (
  promptDiff: PromptDiff,
  whole: string,
  baseRef: string,
): { readonly DIFF_SCOPE: string; readonly PR_DIFF: string } =>
  promptDiff.kind === "slice"
    ? {
        DIFF_SCOPE: `**${promptDiff.slice}**'s own change, the diff the review was handed: ${describeSliceDiff(promptDiff, baseRef)}. The earlier slices of this PRD PR are context, in the checkout as files to open, and \`git diff ${baseRef}...HEAD\` reads the whole pull request's diff:`,
        PR_DIFF: promptDiff.diff,
      }
    : { DIFF_SCOPE: SKEPTIC_WHOLE_DIFF_SCOPE, PR_DIFF: whole };

/** The candidates as the prompt lists them: id, severity, anchor, then the finding's own words. */
export const renderCandidates = (candidates: readonly SkepticCandidate[]): string =>
  candidates
    .map(({ id, finding }) => {
      const anchor = `${finding.path}:${finding.startLine === undefined ? "" : `${finding.startLine}-`}${finding.line}`;
      return [`## \`${id}\`: ${finding.severity}, at \`${anchor}\``, "", `**${finding.title}**`, "", finding.body.trim()].join("\n");
    })
    .join("\n\n");

/** A placeholder as the skeptic's prompt file spells one: `{{NAME}}`. */
const PLACEHOLDER = /\{\{\s*([A-Z_][A-Z0-9_]*)\s*\}\}/g;

/**
 * The skeptic's prompt, rendered: `template` (`review/skeptic.md`) with each
 * placeholder replaced once, so nothing in a value (a diff that spells
 * `{{CANDIDATES}}`) is substituted again. A placeholder with no value is an
 * error, as Sandcastle makes it one for a prompt file.
 */
export const renderSkepticPrompt = (template: string, candidates: readonly SkepticCandidate[], context: SkepticContext): string => {
  const values: Readonly<Record<string, string>> = { ...context, CANDIDATES: renderCandidates(candidates) };
  return template.replace(PLACEHOLDER, (_, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`The skeptic's prompt names {{${name}}}, which has no value.`);
    return value;
  });
};

/** What the pass did, for the runner to apply and the body to say. */
export interface SkepticResult {
  /** The review's findings after the rulings: every one, where the pass did not run. */
  readonly findings: readonly Finding[];
  readonly candidates: number;
  /** For the body: absent where the setting is off or there was no candidate, since then there is nothing to say. */
  readonly record?: SkepticRecord;
  /** Why the call failed, for the log, where it did. */
  readonly failure?: string;
}

const MINUTE_MS = 60_000;

/**
 * What the skeptic leaves before the job's limit: the runner's own work after
 * the call (placing and recording the findings) and the hand-over steps after
 * the runner on Actions (redacting and uploading the transcript and the
 * hand-over), so a skeptic ended at its limit still has its candidates posted.
 */
export const SKEPTIC_HAND_OVER_MS = 2 * MINUTE_MS;

/** A whole number above nothing, as a clock's value is written, or none. */
const positiveWhole = (value: string): number | undefined => (/^[1-9][0-9]*$/.test(value) ? Number(value) : undefined);

/**
 * The skeptic's time limit, in milliseconds, at `now`: what is left of the
 * job's own limit, less `SKEPTIC_HAND_OVER_MS`. **Counted from the job's
 * start** (`jobStarted`, epoch seconds, as `review.yml`'s clock writes
 * `JOB_STARTED`; `jobMinutes`, its `timeout-minutes`; the worker hands over
 * its review limit's the same way), since the gate, the checkout, the setup
 * and the CI wait come before the runner and are already spent from that
 * limit. So a stalled skeptic is ended by the pass, which posts every
 * candidate, rather than by the job, which would post nothing. Never below
 * nothing: a job with no time left leaves the skeptic none, and it does not run.
 *
 * Where the job's clock is not handed over (an older caller, a local run),
 * it falls back to what is left, since `runnerStarted`, of the two allowances
 * of the review's own time (`AGENT_REVIEW_TIMEOUT_MINUTES`, as `variable`)
 * that the review's limit holds where the pass is on.
 */
export const skepticTimeLimitMs = (clock: {
  readonly now: number;
  readonly runnerStarted: number;
  readonly jobStarted: string;
  readonly jobMinutes: string;
  readonly variable: string;
}): number => {
  const started = positiveWhole(clock.jobStarted);
  const minutes = positiveWhole(clock.jobMinutes);
  const deadline =
    started === undefined || minutes === undefined
      ? clock.runnerStarted + 2 * reviewMinutes(clock.variable) * MINUTE_MS
      : started * 1000 + minutes * MINUTE_MS - SKEPTIC_HAND_OVER_MS;
  return Math.max(0, deadline - clock.now);
};

/** `ms` as the log says it: whole minutes, rounded up, at least one. */
const minutesOf = (ms: number): string => {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE_MS));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
};

/**
 * The pass, from the review's extracted findings: with the setting off, or no
 * candidate, it makes no call and changes nothing. Otherwise it renders the
 * prompt, makes the one call through `run`, and applies what comes back; a
 * call that throws, which is how a failure and output that does not parse
 * reach here, changes nothing either, and is recorded as not run.
 *
 * **A call past `timeLimitMs` is one that failed.** `run` is handed a signal
 * the limit aborts, for the agent's run to end on; and the pass stops waiting
 * at the limit whether or not the call has ended, so a call that does not
 * honour the signal cannot hold the review past it either.
 */
export const skepticPass = async (pass: {
  readonly enabled: boolean;
  readonly findings: readonly Finding[];
  readonly threshold: Severity;
  readonly template: string;
  readonly context: SkepticContext;
  /** How long the call may take (`skepticTimeLimitMs`). */
  readonly timeLimitMs: number;
  readonly run: (prompt: string, signal: AbortSignal) => Promise<SkepticOutput>;
}): Promise<SkepticResult> => {
  if (!pass.enabled) return { findings: pass.findings, candidates: 0 };
  const candidates = skepticCandidates(pass.findings, pass.threshold);
  if (candidates.length === 0) return { findings: pass.findings, candidates: 0 };
  let output: SkepticOutput;
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort(new Error(`The skeptic pass ran past its time limit of ${minutesOf(pass.timeLimitMs)}, and was ended.`)),
    pass.timeLimitMs,
  );
  const ended = new Promise<never>((_resolve, reject) => {
    limit.signal.addEventListener("abort", () => reject(limit.signal.reason), { once: true });
  });
  try {
    output = await Promise.race([pass.run(renderSkepticPrompt(pass.template, candidates, pass.context), limit.signal), ended]);
  } catch (error) {
    return {
      findings: pass.findings,
      candidates: candidates.length,
      record: { kind: "failed" },
      failure: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
  const applied = applySkepticRulings(pass.findings, candidates, output.rulings);
  return {
    findings: applied.findings,
    candidates: candidates.length,
    record: { kind: "ran", disproved: applied.disproved },
  };
};
