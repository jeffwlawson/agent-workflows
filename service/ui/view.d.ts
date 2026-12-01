/**
 * The contract of `view.js` (#884), the Priority Board's view-model, for the
 * TypeScript that tests it: the browser runs the JavaScript as is, and no
 * build reads this file into `dist/`.
 */
import type { StatusSnapshot } from "../dispatcher.js";
import type { LaneSummary } from "../job.js";

export type JobStatus = "running" | "queued" | "paused" | "passed" | "failed" | "skipped";
export type ItemStatus = JobStatus | "needs-you";
export type Section = "needs-you" | "working" | "up-next" | "finished";

export interface PhaseView {
  readonly name: string;
  readonly outcome?: string;
  /** Since when, for the phase running now. */
  readonly startedAt?: string;
  readonly running: boolean;
  /** Where its outcome is an ending that failed (`failedOutcome`). */
  readonly failed?: true;
}

export interface JobView {
  readonly id: string;
  readonly workflow: string;
  /** The GitHub label that starts it, which names it on the board: `agent:fix` (`jobLabel`). */
  readonly label: string;
  /** The lane it is in, or was: a hand-off's is the light lane until it is handed off to the agent lane. */
  readonly lane: string;
  /** Its lane's name: `Agent lane`, `Light lane`. */
  readonly laneText: string;
  /** What its lane is, for a hint on hover (`LANE_HELP`), where the board knows. */
  readonly help?: string;
  readonly status: JobStatus;
  /** What it is ordered by, newest first: when it started, or was queued where it has not. */
  readonly at: string;
  readonly queuedAt?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  /** In execution order. */
  readonly phases: readonly PhaseView[];
  /** The first phase that failed, its cause, where an ended job has one. */
  readonly failure?: { readonly name: string; readonly outcome: string };
  readonly current?: { readonly name: string; readonly startedAt: string };
  readonly completedCount: number;
  /** Its place in the worker's queue, from 1, where it is queued. */
  readonly position?: number;
  /** Why it waits, where it is not simply its turn in its lane. */
  readonly waitReason?: string;
}

export interface ItemLink {
  readonly text: string;
  readonly url?: string;
}

export interface ItemView {
  /** `${repo}#issue:${n}` or `${repo}#pr:${n}`. */
  readonly key: string;
  readonly repo: string;
  readonly issue?: number;
  readonly pr?: number;
  /** `Issue #15 → PR #42`, `Issue #15` or `PR #88`. */
  readonly ref: string;
  readonly links: readonly ItemLink[];
  readonly title: string;
  readonly section: Section;
  readonly status: ItemStatus;
  /** The job the card reads: the running one, the next queued, or the newest. */
  readonly headline?: JobView;
  readonly attention?: { readonly label: string; readonly dispatches: number };
  /** A timeline, newest on top: by when each entered. */
  readonly jobs: readonly JobView[];
  /** The timeline's first point, where it has a job: when its earliest job started, or was queued where none has started. */
  readonly earliest?: { readonly at: string; readonly started: boolean };
  /** When its last job ended, where every job on it has: the timeline's last point. */
  readonly lastEnded?: string;
  /** How many of its jobs are `skipped`, which an open card hides until asked. */
  readonly skipped: number;
}

export interface LaneSummaryView {
  readonly name: string;
  readonly text: string;
  readonly paused: boolean;
  /** `Agent lane`. */
  readonly label: string;
  /** What the lane is (`LANE_ABOUT`), where the board knows. */
  readonly about?: string;
}

export interface RepositoryOption {
  /** The repository, or `ALL_REPOSITORIES`. */
  readonly value: string;
  /** `All repositories`, or `owner/repo (3)`. */
  readonly text: string;
  /** Its items in the snapshot, never 0; none on `All repositories`. */
  readonly count?: number;
}

export interface PausedLaneView {
  readonly name: string;
  /** `Agent lane`. */
  readonly text: string;
  /** What the lane is, for a hint on hover (`LANE_HELP`), where the board knows. */
  readonly help?: string;
  /** When the usage limit resets, where the worker says. */
  readonly until?: string;
}

export interface Board {
  readonly sections: Readonly<Record<Section, readonly ItemView[]>>;
  readonly lanes: readonly LaneSummaryView[];
  readonly filter: { readonly selected: string; readonly options: readonly RepositoryOption[] };
  /** Each lane a usage limit holds, for its own card in **Working now**. */
  readonly paused: readonly PausedLaneView[];
  /** The worker's error, where it is unreachable: **Working now** and **Up next** are unavailable. */
  readonly unreachable?: string;
}

export interface Banner {
  readonly kind: "disconnected" | "unreachable" | "paused";
  readonly text: string;
  /** What a person can do about it, where there is something. */
  readonly hint?: string;
  /** The worker's own error, in small print after `text`, where it is unreachable. */
  readonly error?: string;
  /** When the last snapshot arrived, ticked as `last update 12s ago`. */
  readonly since?: string;
  /** When the usage limit resets, counted down. */
  readonly until?: string;
}

export const SECTIONS: readonly Section[];
export const BOARD_TITLE: string;
export const DISCONNECTED_TEXT: string;
export const UNREACHABLE_TEXT: string;
export function pageTitle(snapshot: StatusSnapshot | undefined, connected: boolean): string;
export function branchIssue(branch: string): number | undefined;
export function githubUrl(repo: string, kind: "issue" | "pr", number: number): string | undefined;
export function formatDuration(ms: number): string;
export function ordinal(n: number): string;
export const DISPATCHER_HINT: string;
export const WORKER_HINT: string;
export function failedOutcome(outcome: string | undefined): boolean;
export const LANE_ABOUT: Readonly<Record<string, string>>;
export const HANDED_OFF_PHASE: string;
export function jobLabel(workflow: string): string;
export function stepName(workflow: string, name: string): string;
export function laneLabel(name: string, lanes: readonly LaneSummary[]): string;
export function laneSummaries(lanes: readonly LaneSummary[]): readonly LaneSummaryView[];
export function connectionPill(
  snapshot: StatusSnapshot | undefined,
  connected: boolean,
): { readonly state: "online" | "connecting" | "paused" | "unreachable" | "disconnected"; readonly text: string };
export const ALL_REPOSITORIES: "";
export function buildBoard(snapshot: StatusSnapshot, options?: { readonly repo?: string }): Board;
export function banners(snapshot: StatusSnapshot | undefined, state: { readonly connected: boolean; readonly lastUpdate?: string | undefined }): readonly Banner[];
export function visibleJobs(item: ItemView, showSkipped: boolean): readonly JobView[];
export function jobFromHash(hash: string): string | undefined;
export function findJob(
  snapshot: StatusSnapshot,
  id: string,
): { readonly key: string; readonly repo: string; readonly section: Section; readonly status: JobStatus } | undefined;

/** What `listen` needs of an `EventSource`. */
export interface StreamSource {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: { data?: string }) => void): void;
  close(): void;
}

/** How long the board waits before it opens a stream the browser closed for good, at each failure in a row. */
export const RETRY_MS: readonly number[];
export function listen(edges: {
  readonly source: () => StreamSource;
  readonly show: (snapshot: StatusSnapshot) => void;
  readonly connected: (open: boolean) => void;
  readonly read: () => void;
  readonly later: (then: () => void, ms: number) => void;
}): void;
