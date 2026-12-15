import { randomUUID } from "node:crypto";
import { loopAccounts } from "../shared/loop-accounts.js";
import { isLoopStatus } from "../shared/loop-checks.js";
import {
  FIX_LABEL,
  FIX_ROUND_STATUS,
  FOLLOW_UPS_LABEL,
  IMPLEMENT_LABEL,
  MERGE_LABEL,
  ORCHESTRATOR_VARIABLE,
  REVIEW_LABEL,
  SERVICE_ORCHESTRATOR,
  SETUP_CHECK_LABEL,
  UPDATE_BRANCH_LABEL,
} from "../shared/record.js";
import { ADVISORY_LABELS, labelWrites, STATE_LABELS, TRIGGER_LABELS, type LabelSpec } from "../shared/loop-labels.js";
import { newestResumeNote } from "../shared/usage-limit.js";
import type { DispatcherState, StateStore } from "./dispatcher-state.js";
import type { FleetDefault } from "./settings.js";
import {
  parseEndedNotice,
  parseHeld,
  parseHeldReply,
  parseTokenRequest,
  REPOSITORY_VARIABLES,
  SIGNATURE_HEADER,
  sign,
  TIME_LIMITS,
  verifySignature,
  type EndedNotice,
  type HeldJob,
  type HeldJobDetail,
  type HeldReply,
  type Job,
  type LaneSummary,
  type JobKind,
  type RepositoryVariable,
  type TokenGrant,
  type TokenKind,
} from "./job.js";

/**
 * The service orchestrator's dispatcher (#456): the only holder of the GitHub
 * App's key. It has two doors, plus a third, read-only status door
 * (`status-door.ts`) where `STATUS_PORT` names one. GitHub's webhook deliveries come in at one, and
 * a trigger label's delivery on a repository that opted in becomes a job of
 * the kind its label maps to, posted to the worker with no token in it. The
 * worker's token requests come in at the other, and each is answered with a
 * token scoped to the job's repository, for the one phase it asks for, while
 * the job is live and the repository still opts in.
 *
 * Its decisions are here, over edges it is handed: the App's view of GitHub,
 * the worker, the clock and the job ids. `serve.ts` puts them behind HTTP.
 */

/** What the App's own record says of it. */
export interface AppRecord {
  /** The App's slug, which its login is made from. */
  readonly slug: string;
  /** The login of the account that owns the App. */
  readonly owner: string;
  /** The repository permissions the App is granted, by the names GitHub gives them, each to its access. */
  readonly permissions: Readonly<Record<string, string>>;
  /** The webhook events the App is subscribed to. */
  readonly events: readonly string[];
}

/**
 * An open issue or pull request carrying a label, as the scan lists it
 * (#581): what a label's delivery would have carried of it, read now. `type`
 * is the event its labels are answered on.
 */
export type Labelled =
  | {
      readonly type: "issues";
      readonly number: number;
      readonly title: string;
      readonly state: string;
    }
  | {
      readonly type: "pull_request";
      readonly number: number;
      /** Its title, as its record carries it, for the status door (#882); absent where it carries none. */
      readonly title?: string;
      readonly state: string;
      readonly merged: boolean;
      /** Whether it is a draft, which a merge job tells `merge:gate`. */
      readonly draft: boolean;
      readonly branch: string;
      readonly headSha: string;
      /** The head's repository, `owner/name`, or `undefined` where it was deleted. */
      readonly headRepo: string | undefined;
      readonly baseRef: string;
    };

/**
 * A pull request whose head is a commit a check suite's or a status's
 * delivery names (#591), as it reads now: what a `pull_request` delivery
 * would have carried of it, its labels among them.
 */
export type HeadPull = Omit<Extract<Labelled, { readonly type: "pull_request" }>, "type"> & { readonly labels: readonly string[] };

/**
 * A merged pull request carrying a label, as the scan lists it (#603): what a
 * pull request's record says of it, read now, and when it was merged.
 */
export type MergedPull = Extract<Labelled, { readonly type: "pull_request" }> & { readonly mergedAt: Date };

/**
 * One of the App's recent webhook deliveries, as GitHub's list of them gives
 * it (#774): enough to tell one that failed and was never sent again. The
 * list carries no payload, so a redelivery is asked for by `id` alone, and
 * the dispatcher's own route decides it when it arrives.
 */
export interface WebhookDelivery {
  /** The id a redelivery is asked for by. */
  readonly id: number;
  /** The event's id, which every attempt at it shares, and which arrives as `X-GitHub-Delivery`. */
  readonly guid: string;
  readonly deliveredAt: Date;
  /** Whether this attempt is a redelivery of an earlier one. */
  readonly redelivery: boolean;
  /** The HTTP status the dispatcher's door answered with, `0` where none came in time. */
  readonly statusCode: number;
  readonly event: string;
  readonly action: string | undefined;
}

/** What the dispatcher asks of GitHub, as its App. */
export interface AppGitHub {
  /** The App's own record. */
  app(): Promise<AppRecord>;
  /**
   * The login of the account the App's installation on `repo` is on, or
   * `undefined` where the App is not installed on `repo`.
   */
  installation(repo: string): Promise<string | undefined>;
  /**
   * A variable's value as `vars` resolves it for `repo`: the repository's own,
   * else its organization's shared with it, or `undefined` where neither is
   * set. Throws where it could not be read.
   */
  variable(repo: string, name: string): Promise<string | undefined>;
  /** `login`'s permission on `repo`, `admin`, `maintain`, `write`, `triage` or `read`, or `undefined` for none. */
  permission(repo: string, login: string): Promise<string | undefined>;
  /** A token for `repo` alone, with `permissions`. */
  mint(repo: string, permissions: Readonly<Record<string, string>>): Promise<TokenGrant>;
  /** The login of each account the App is installed on. */
  installations(): Promise<readonly string[]>;
  /** The repositories the App's installation on `account` reaches, each `owner/name`. */
  repositories(account: string): Promise<readonly string[]>;
  /** The open issues and pull requests on `repo` carrying `label`, each as it reads now. */
  labelled(repo: string, label: string): Promise<readonly Labelled[]>;
  /**
   * The pull requests on `repo` merged at `since` or later and carrying
   * `label`, each as it reads now (#603). One closed without a merge is not
   * listed.
   */
  mergedLabelled(repo: string, label: string, since: Date): Promise<readonly MergedPull[]>;
  /**
   * The login of the actor of the latest `labeled` event for `label` on
   * `repo`'s issue or pull request `number`, or `undefined` where there is none.
   */
  labeller(repo: string, number: number, label: string): Promise<string | undefined>;
  /**
   * Every comment on `repo`'s issue or pull request `number`, oldest first,
   * each with the login that posted it: where the scan reads the newest
   * resume note (#635).
   */
  comments(repo: string, number: number): Promise<readonly { readonly body: string; readonly author: string }[]>;
  /** `repo`'s default branch. */
  defaultBranch(repo: string): Promise<string>;
  /**
   * The pull requests on `repo` the commit `sha` belongs to, open or not, each
   * as it reads now, read with the dispatcher's reader (#591).
   */
  pullsAt(repo: string, sha: string): Promise<readonly HeadPull[]>;
  /** Posts `body` as a comment on `repo`'s issue or pull request `number`, with `token`. */
  comment(repo: string, number: number, body: string, token: string): Promise<void>;
  /** Every label `repo` holds, read with the scan's reader (#823). */
  repoLabels(repo: string): Promise<readonly LabelSpec[]>;
  /** Creates `label` on `repo`, with `token`. */
  createLabel(repo: string, label: LabelSpec, token: string): Promise<void>;
  /** Sets the colour and description of `repo`'s label `label.name` to `label`'s, with `token`. */
  editLabel(repo: string, label: LabelSpec, token: string): Promise<void>;
  /** The labels on `repo`'s issue or pull request `number` now, read with the scan's reader (#774). */
  labels(repo: string, number: number): Promise<readonly string[]>;
  /**
   * The App's most recent webhook deliveries, newest first, one page of
   * GitHub's list (#774), read with the App's own JWT.
   */
  deliveries(): Promise<readonly WebhookDelivery[]>;
  /** Asks GitHub to send delivery `id` again, with the App's own JWT (#774). */
  redeliver(id: number): Promise<void>;
}

/** Where a job goes: posts the signed body, and answers with the HTTP status the worker gave. */
export type WorkerPost = (body: string, headers: Readonly<Record<string, string>>) => Promise<number>;

/** The worker's held door: posts the signed body, and answers with the worker's status and body. */
export type WorkerQuery = (body: string, headers: Readonly<Record<string, string>>) => Promise<{ readonly status: number; readonly body: string }>;

/**
 * The dispatcher's fleet defaults (#824): a value for each repository variable
 * a job takes where the repository has no variable of that name. An empty one
 * is none.
 */
export type FleetDefaults = Readonly<Partial<Record<FleetDefault, string>>>;

export interface DispatcherEdges {
  readonly github: AppGitHub;
  readonly postJob: WorkerPost;
  /** Asks the worker which jobs it holds, queued or running. */
  readonly askHeld: WorkerQuery;
  /** Where the scan's lines go, one per item it decided on. */
  readonly log: (line: string) => void;
  /** The App's webhook secret. */
  readonly webhookSecret: string;
  /** The secret shared with the worker. */
  readonly workerSecret: string;
  /**
   * The accounts whose installations the dispatcher serves: the App's owner,
   * read off the App's own record at start, and the extra owners its settings
   * list. Any other account's is refused, even where the App is installed
   * there and the repository opts in.
   */
  readonly owners: readonly string[];
  /** Added to a job's own time limit, its kind's, for its deadline. */
  readonly deadlineMarginMinutes: number;
  /** The release this dispatcher is, which each job carries. */
  readonly version: string;
  /**
   * How many times a scan's job for an item's label that stays on across
   * scans may start, at its first token request (#600), or at its ended notice where it asked for none (#948), before the scan
   * leaves the item for a person (#596). At least `1`.
   */
  readonly scanLimit: number;
  /**
   * How many days back the scan lists merged pull requests still carrying
   * `agent:follow-ups` (#603). At least `1`.
   */
  readonly mergedWindowDays: number;
  /**
   * How many minutes back a failed delivery is redelivered (#774): one older
   * is left lost. At least `1`.
   */
  readonly redeliveryWindowMinutes: number;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /**
   * This dispatcher instance's id, which each job it posts carries and its
   * held-door question names (#597): fresh at each start, a UUID unless given.
   */
  readonly instance?: string;
  /**
   * Where the dispatcher keeps its jobs and the scan's counts across a
   * restart (#618), opened at start by `openState`; `undefined` keeps them in
   * memory only. What it held is read here, once, before the first scan.
   */
  readonly state?: StateStore;
  /** The fleet defaults its settings hold (#824); `undefined` is none. */
  readonly fleetDefaults?: FleetDefaults;
}

/** A request as either door received it: its headers, lower-cased, and its raw body. */
export interface DoorRequest {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Buffer;
}

/** A door's answer. */
export interface DoorResponse {
  readonly status: number;
  readonly body: string;
}

/**
 * The webhook door's answer, which is sent at once, and the work it goes on
 * to do, which ends in the line the dispatcher logs: GitHub gives up on a
 * delivery after ten seconds, and reading the repository takes several calls.
 */
export interface Delivery {
  readonly response: DoorResponse;
  readonly outcome: Promise<string>;
}

/**
 * The token permissions of each kind. `read` is what every phase reads with:
 * the code, the pull request or the issue and its conversation, checks and
 * statuses.
 * `ci` adds Actions: read to `read` and nothing else: the failed workflow
 * runs' logs, which `review:collect-checks` hands the review (#632). It is
 * that phase's alone, so the runner's `read` token, which the agent holds,
 * does not read Actions.
 * `write` adds what review's posting commands write: the review and the ready
 * mark, comments and labels, and the verdict's statuses. `resolve` adds
 * Contents: write to `write` and nothing else: GitHub lets a review thread be
 * resolved by the pull request's author or by a holder of repository write
 * access, so without it the App resolves threads on its own pull requests
 * only (#571). It is `review:publish`'s, the one phase that resolves threads,
 * and `review:conclude`'s, which reuses publish's token: GitHub refuses to
 * mark a draft pull request ready without Contents: write (#904). It is kept
 * from `write` so no other posting phase holds Contents: write.
 * `push` adds a push to `write`: the branch's contents, and `workflows`,
 * without which GitHub refuses a push touching `.github/workflows/**`. It is
 * for the phases that push and run no agent; the runner only ever gets `read`.
 */
export const TOKEN_PERMISSIONS: Readonly<Record<TokenKind, Readonly<Record<string, string>>>> = {
  read: { contents: "read", pull_requests: "read", issues: "read", checks: "read", statuses: "read" },
  ci: { contents: "read", pull_requests: "read", issues: "read", checks: "read", statuses: "read", actions: "read" },
  write: { contents: "read", pull_requests: "write", issues: "write", checks: "read", statuses: "write" },
  resolve: { contents: "write", pull_requests: "write", issues: "write", checks: "read", statuses: "write" },
  push: { contents: "write", pull_requests: "write", issues: "write", checks: "read", statuses: "write", workflows: "write" },
};

/**
 * The permissions the dispatcher's own reads mint with, a repository's
 * variables, a sender's permission, and the pull requests a check suite's or
 * a status's commit is the head of, with their labels (#591).
 * `actions_variables` is GitHub's name for the App's "Variables" permission; a
 * token asking for `variables` is refused, 422.
 */
export const READER_PERMISSIONS: Readonly<Record<string, string>> = { metadata: "read", actions_variables: "read", pull_requests: "read" };

/**
 * The permissions the scan's reads mint with (#581): the dispatcher's own
 * reads, and the open issues and pull requests, their labels and events.
 */
export const SCAN_PERMISSIONS: Readonly<Record<string, string>> = { ...READER_PERMISSIONS, issues: "read", pull_requests: "read" };

/**
 * The permissions the comment a scan leaves on an item it stops dispatching
 * mints with (#596), as does the one on a job's item where the job threw on
 * the box (#948): an issue's or a pull request's conversation written, and
 * nothing else, minted for the one comment, so the scan's reads stay read-only.
 */
export const COMMENT_PERMISSIONS: Readonly<Record<string, string>> = { issues: "write", pull_requests: "write" };

/**
 * The permissions the scan's label writes mint with (#823): a repository's
 * labels created and edited, which GitHub grants with Issues: write, minted
 * for the one repository's writes, so the scan's reads stay read-only.
 */
export const LABEL_PERMISSIONS: Readonly<Record<string, string>> = { issues: "write" };

/** Access levels, lowest first: a grant at a later one covers a need at an earlier one. */
const ACCESS = ["read", "write", "admin"];

const covers = (held: string | undefined, needed: string): boolean => held !== undefined && ACCESS.indexOf(held) >= ACCESS.indexOf(needed);

/** Each token the dispatcher mints, by what it is called in a gap's line, to the permissions it asks for. */
const MINTS: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
  ["the dispatcher's reads", READER_PERMISSIONS],
  ["the scan's reads", SCAN_PERMISSIONS],
  ["the scan's comment", COMMENT_PERMISSIONS],
  ["the scan's label writes", LABEL_PERMISSIONS],
  ...Object.entries(TOKEN_PERMISSIONS).map(([kind, permissions]) => [`\`${kind}\` tokens`, permissions] as const),
];

/**
 * What the service needs of the App, and the one declaration of it: each
 * permission at the highest access a token it mints asks for it at, which the
 * deployment guide's Permissions table is held equal to.
 */
export const SERVICE_APP_PERMISSIONS: Readonly<Record<string, string>> = MINTS.reduce<Record<string, string>>((needed, [, permissions]) => {
  for (const [name, access] of Object.entries(permissions)) if (!covers(needed[name], access)) needed[name] = access;
  return needed;
}, {});

/**
 * The kinds a label on an issue starts: each carries the issue, and the
 * repository's default branch as its base. `implement-prd` carries the same,
 * but no label starts it any more (#902).
 */
type IssueKind = "implement" | "setup-check";

/**
 * The job kind each trigger label the service answers starts (ADR 0008), by
 * the event it is answered on: a label is answered on the event type it
 * belongs to, and on no other. `agent:implement` on a pull request starts
 * nothing, and neither does `agent:review` on an issue. Every trigger label
 * the loop has is here: `agent:follow-ups` (#519), answered on a closed pull
 * request, where every other pull request label is answered on an open one,
 * and as the label a merge is filtered on; and `agent:merge` (#591), the
 * maintainer's merge decision, whose `merge` job is started besides by a
 * push, a check suite's completion and a status on the head of a pull
 * request carrying it.
 *
 * An issue's label starts one kind, as a pull request's does. `agent:implement`
 * starts one `implement` job, where Actions starts both `implement.yml` and
 * `implement-prd.yml` (#902): two jobs on one item would run one behind the
 * other, so the one that only defers would wait out the other's build in the
 * agent lane, show on the board as a second `agent:implement`, and give a
 * sub-issue added during that build the chance to make both gates go ahead.
 * The gates still decide: the implement job's gate defers an issue with
 * sub-issues, and the same job then runs `implement-prd`'s gate and build, so
 * the dispatcher reads nothing of the shape itself.
 * `agent:setup-check` (#821) starts a `setup-check` job, on an open issue
 * alone, and has no workflow on Actions behind it.
 */
export const LABEL_KINDS: {
  readonly pull_request: Readonly<Record<string, Exclude<JobKind, IssueKind | "implement-prd">>>;
  readonly issues: Readonly<Record<string, IssueKind>>;
} = {
  pull_request: {
    [REVIEW_LABEL]: "review",
    [FIX_LABEL]: "fix",
    [UPDATE_BRANCH_LABEL]: "update-branch",
    [FOLLOW_UPS_LABEL]: "follow-ups",
    [MERGE_LABEL]: "merge",
  },
  issues: {
    [IMPLEMENT_LABEL]: "implement",
    [SETUP_CHECK_LABEL]: "setup-check",
  },
};

/**
 * The trigger labels the service orchestrator answers on a repository that
 * opts in, and the one list of them: `LABEL_KINDS`' keys, on either event, so
 * no label is answered that starts no job. `doctor` reads it to name the
 * labels nothing answers there.
 */
export const SERVICE_LABELS: readonly string[] = Object.values(LABEL_KINDS).flatMap((kinds) => Object.keys(kinds));

/**
 * The labels `doctor` demands of a repository on the service (#823): every
 * trigger label the service answers, and the state labels, from the one list
 * `init` converges too.
 */
export const SERVICE_LABEL_SPECS: readonly LabelSpec[] = [
  ...TRIGGER_LABELS.filter((label) => SERVICE_LABELS.includes(label.name)),
  ...STATE_LABELS,
];

/**
 * The labels the dispatcher converges on every repository it serves (#823):
 * `SERVICE_LABEL_SPECS`, and the follow-ups labels `init` advises
 * (`agent:follow-ups`, `pr-follow-up` and `needs-triage`), since the service
 * answers follow-ups everywhere, and without them `follow-ups:file` files
 * its stubs unlabelled, where the next merge's duplicate check cannot see
 * them; `agent:allow-protected` (#891), which every agent that pushes
 * reads, so a maintainer finds it in the label list to add; and
 * `agent:tracking` (#1030), the marker both implement gates refuse, for the
 * same reason. `doctor` still only advises the second half.
 */
export const CONVERGED_LABEL_SPECS: readonly LabelSpec[] = [
  ...SERVICE_LABEL_SPECS,
  ...(ADVISORY_LABELS["implement"] ?? []),
  ...(ADVISORY_LABELS["follow-ups"] ?? []),
];

/**
 * The trigger labels a scan lists on open items (#581): every one but
 * `agent:follow-ups`, which on an open pull request is a marker that stays on
 * until the merge, not a label that says a run is working. The scan lists it
 * on merged pull requests instead (#603, `rescanMerged`), where it does say
 * something is owed. `agent:merge` is listed, but is not a run's label
 * either, so the scan's limit is not applied to it (`rescan`).
 */
const SCAN_LABELS: readonly string[] = SERVICE_LABELS.filter((label) => label !== FOLLOW_UPS_LABEL);

/**
 * The kinds a held job of which answers `kind`'s label on its item already:
 * its own, and for `implement` an `implement-prd` job a worker holds from a
 * release before #902, which answered the same `agent:implement`.
 */
const heldAs = (kind: JobKind): readonly JobKind[] => (kind === "implement" ? ["implement", "implement-prd"] : [kind]);

/** What `label` starts in one event's map, or `undefined` where it starts nothing there, an inherited property's name included. */
const kindOf = <K>(kinds: Readonly<Record<string, K>>, label: string): K | undefined =>
  Object.hasOwn(kinds, label) ? kinds[label] : undefined;

/**
 * The webhook events the App must be subscribed to, which the deployment
 * guide's event list is held equal to: the ones a trigger label is answered
 * on, and the two that start a merge job on an armed head (#591), a check
 * suite's completion and a status.
 */
export const SERVICE_APP_EVENTS: readonly string[] = ["pull_request", "issues", "check_suite", "status"];

/**
 * The states a `status` delivery starts a merge job on: a final one. A
 * `pending` status changes nothing the gate could decide on.
 */
const FINAL_STATUSES = ["success", "failure", "error"];

/**
 * Whether a status is one of the loop's own, which starts no job whoever sent
 * it (#591): the verdict and the arm (`isLoopStatus`), and the fix-round
 * record. Each lands beside an event that already starts the gate: the arm
 * and its carry beside a push, and an approval with `review:conclude`'s
 * re-add of `agent:merge`.
 */
const loopStatus = (context: string): boolean => isLoopStatus(context) || context === FIX_ROUND_STATUS.context;

/**
 * Each way the App's own record falls short of what the service needs, one
 * line each: a permission not granted or granted below the access needed,
 * with the tokens whose mint it fails, and an event the App is not subscribed
 * to. Empty where the record meets the whole set. A gap is the operator's to
 * close, and the dispatcher starts regardless: review alone needs less.
 */
export const appGaps = (record: Pick<AppRecord, "permissions" | "events">): string[] => [
  ...Object.entries(SERVICE_APP_PERMISSIONS).flatMap(([name, needed]) => {
    const held = Object.hasOwn(record.permissions, name) ? record.permissions[name] : undefined;
    if (covers(held, needed)) return [];
    const failing = MINTS.filter(([, permissions]) => {
      const asked = permissions[name];
      return asked !== undefined && !covers(held, asked);
    }).map(([what]) => what);
    return [
      `the App's \`${name}\` permission needs ${needed}, ${held === undefined ? "not granted" : `holds ${held}`}: ${failing.join(", ")} will be refused, 422`,
    ];
  }),
  ...SERVICE_APP_EVENTS.filter((event) => !record.events.includes(event)).map(
    (event) => `the App is not subscribed to the \`${event}\` event: no delivery of it reaches the dispatcher`,
  ),
];

/** The permissions a label's sender needs on the repository: the loop's author gate. */
const WRITERS = ["admin", "maintain", "write"];

/** The login an App posts as, in the REST spelling: `<slug>[bot]`. */
export const appLogin = (slug: string): string => `${slug}[bot]`;

/** The parts of a `pull_request` delivery the dispatcher reads. */
interface LabelEvent {
  readonly action?: unknown;
  readonly label?: { readonly name?: unknown };
  readonly sender?: { readonly login?: unknown };
  readonly repository?: { readonly full_name?: unknown };
  readonly pull_request?: {
    readonly number?: unknown;
    readonly title?: unknown;
    readonly state?: unknown;
    readonly merged?: unknown;
    readonly draft?: unknown;
    readonly labels?: readonly ({ readonly name?: unknown } | null)[];
    readonly head?: { readonly ref?: unknown; readonly sha?: unknown; readonly repo?: { readonly full_name?: unknown } | null };
    readonly base?: { readonly ref?: unknown };
  };
}

/** The parts of a `check_suite` or a `status` delivery the dispatcher reads. */
interface HeadEvent {
  readonly action?: unknown;
  readonly sender?: { readonly login?: unknown };
  readonly repository?: { readonly full_name?: unknown };
  /** A check suite's: the commit it ran on. */
  readonly check_suite?: { readonly head_sha?: unknown };
  /** A status's: the commit it was posted on, its context and its state. */
  readonly sha?: unknown;
  readonly context?: unknown;
  readonly state?: unknown;
}

/** The parts of an `issues` delivery the dispatcher reads. */
interface IssueLabelEvent {
  readonly action?: unknown;
  readonly label?: { readonly name?: unknown };
  readonly sender?: { readonly login?: unknown };
  readonly repository?: { readonly full_name?: unknown; readonly default_branch?: unknown };
  readonly issue?: {
    readonly number?: unknown;
    readonly title?: unknown;
    readonly state?: unknown;
    /** Present where the issue is a pull request's. */
    readonly pull_request?: unknown;
  };
}

/** A job's own fields, without those every job carries, which the dispatcher fills in. */
type OwnFields<J> = J extends Job ? Omit<J, "id" | "version" | "instance" | "deadline" | "appLogin" | "variables"> : never;
type Dispatchable = OwnFields<Job>;

const text = (headers: DoorRequest["headers"], name: string): string | undefined => headers[name];

/** A JSON body, or `undefined` where it is not JSON. */
const json = (body: Buffer): unknown => {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
};

const answer = (status: number, body: unknown): DoorResponse => ({ status, body: JSON.stringify(body) });

/** A held-door question the worker answered with a refusal, which asking again meets too. */
class Refused extends Error {}

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * What the dispatcher remembers of a job it dispatched: enough to mint for
 * it, to tell a scan what it is on, whether the worker has answered its
 * post yet, whether a scan dispatched it, and what its start is counted toward.
 */
interface Dispatched {
  readonly repo: string;
  readonly deadline: Date;
  readonly workflow: JobKind;
  readonly number: number;
  readonly posted: boolean;
  readonly scanned: boolean;
  /** Its place among every job the dispatcher has reserved, first `1`. */
  readonly order: number;
  /**
   * The label a scan dispatched it for, whose count (`asks`) it adds to at
   * its first token request, when it has started running (#600), or at its ended notice where it asked for none (#948), and which
   * it no longer carries once counted. Absent on a delivery's job, a job the
   * scan's limit is not applied to, and one already counted.
   */
  readonly label?: string;
  /** The scan's dispatch it is one job of, while it is uncounted, held in memory only. */
  readonly scan?: ScanOrigin;
}

/**
 * A scan's dispatch for one item: the label its jobs are counted toward once
 * one of them starts, or none where the limit is not applied to it, and
 * whether one has. Shared by every kind the label starts, so a kind reserved
 * after another of the same dispatch has started, as `dispatchIssue`'s second
 * is, carries no label to be counted again (#600).
 */
interface ScanOrigin {
  readonly counts: string | undefined;
  counted: boolean;
}

/**
 * Who a dispatch is for: a scan, or a delivery, with the reservations made
 * before it arrived, and whether it is one the dispatcher asked GitHub to
 * send again (#774).
 */
type Origin = ScanOrigin | { readonly arrived: number; readonly redelivered?: true };

/** Whether `origin` is a delivery the dispatcher asked GitHub to send again. */
const isRedelivery = (origin: Origin): boolean => "arrived" in origin && origin.redelivered === true;

/** A scan's origin, counting toward `label` where there is one. */
const scanOf = (label: string | undefined): ScanOrigin => ({ counts: label, counted: false });

/**
 * What the dispatcher counts of one item's label a scan lists (#596): how many
 * times a scan's job for it has started, at its first token request (#600), or at its ended notice where it asked for none (#948), and whether the comment saying the scan has
 * stopped was posted.
 */
interface Asked {
  readonly repo: string;
  readonly number: number;
  readonly label: string;
  dispatches: number;
  told: boolean;
  /** When a scan's dispatch was last counted, in milliseconds. */
  at?: number;
}

const times = (limit: number): string => (limit === 1 ? "once" : `${limit} times`);

/**
 * The comment a scan leaves on an item it stops dispatching for `label`
 * (#596). On a merged pull request's `agent:follow-ups` (#603) it says
 * something else: a filing leaves the marker on wherever it refuses or fails,
 * by design, so the job need not have ended before its run did.
 */
const stoppedComment = (label: string, limit: number): string =>
  label === FOLLOW_UPS_LABEL
    ? `**The service has stopped dispatching \`${label}\` here.** Its scan, which runs at each restart and on a timer, has started this merged pull request's ` +
      `follow-ups job ${times(limit)}, and each time \`${label}\` was still on at the next scan: the filing refused or failed, which leaves the label on ` +
      `by design and says why in the run's own comment where it got that far, or the job ended before its run did. The scan will not dispatch it again. ` +
      `To try once more, remove \`${label}\` and add it again by hand.`
    : `**The service has stopped dispatching \`${label}\` here.** Its scan, which runs at each restart and on a timer, has started this item's job for ` +
      `\`${label}\` ${times(limit)}, and each time the label was still on at the next scan: the job ended before its run did, ` +
      `most likely by ending the worker's process, or by throwing on the box, as a full disk makes it, where an earlier comment here quotes the error. The scan will not dispatch it again. To try once more, remove \`${label}\` and add it again by hand.`;

/**
 * The comment the dispatcher leaves on a job's item where the job threw on the
 * box (#948): no run of it got as far as saying anything, and the trigger
 * label stays on, so the scan dispatches it again, up to `SCAN_DISPATCH_LIMIT`,
 * or, for `agent:merge`, which the scan does not count, with no limit. It is
 * posted once until a job on the item ends without throwing (`tellThrown`).
 */
const thrownComment = (workflow: JobKind, error: string): string =>
  `**The service's \`${workflow}\` job stopped on the box before its run could say how it ended.** It failed with:\n\n` +
  `> ${error}\n\n` +
  (workflow === "merge"
    ? "Its label is still on, so the service will start it again on the next scan or event on this pull request. "
    : "Its label is still on, so the service's scan will start it again, up to its limit. ") +
  "This is not said again here until a job on it ends without stopping this way. Where the error is on the box, such as a full disk, a person needs to fix it there first.";

/** How many ended jobs the dispatcher keeps for the status door (#882), newest first, in memory only. */
export const RECENT_RUNS = 50;

/**
 * An item the scan has left for a person (#596), as the status door shows it:
 * its scan's job for `label` has started `SCAN_DISPATCH_LIMIT` times.
 */
export interface AttentionItem {
  readonly repo: string;
  readonly number: number;
  readonly label: string;
  readonly dispatches: number;
  /** Whether the comment saying so was posted on it. */
  readonly told: boolean;
}

/**
 * The worker as the status door sees it (#882): reachable, with what its held
 * door answered, or not, with why.
 */
export type WorkerStatus =
  | {
      readonly reachable: true;
      readonly version: string;
      readonly startedAt: string;
      readonly heldUntil: string | null;
      readonly lanes: readonly LaneSummary[];
    }
  | { readonly reachable: false; readonly error: string; readonly heldUntil: null; readonly lanes: readonly LaneSummary[] };

/**
 * **The status snapshot** (#882): what the dispatcher knows and the worker's
 * held door answers, with no read of GitHub. `active` and `queued` are the
 * worker's live jobs, empty where it cannot be reached, rather than the
 * dispatcher's own record of what it posted, which cannot say what runs.
 */
export interface StatusSnapshot {
  readonly asOf: string;
  readonly dispatcher: { readonly version: string; readonly instance: string; readonly startedAt: string };
  readonly worker: WorkerStatus;
  /** Every job whose work has started: in a lane, or a hand-off waiting for the agent lane, in the order they arrived. */
  readonly active: readonly HeldJobDetail[];
  /** Every job waiting its turn, in the order they arrived. */
  readonly queued: readonly HeldJobDetail[];
  /** The items at `SCAN_DISPATCH_LIMIT`. */
  readonly attention: readonly AttentionItem[];
  /** The last `RECENT_RUNS` jobs that ended, newest first. */
  readonly recent: readonly EndedNotice[];
}

/** A scan's door's answer, sent at once, and the scan it starts. */
export interface Announcement {
  readonly response: DoorResponse;
  readonly scanned: Promise<void>;
}

/**
 * The extra owners a setting lists, comma-separated, each trimmed, an empty
 * entry dropped: `""` is none.
 */
export const parseOwners = (setting: string): readonly string[] =>
  setting
    .split(",")
    .map((owner) => owner.trim())
    .filter((owner) => owner !== "");

/**
 * **Which accounts the service serves**: given the accounts it serves (the
 * App's owner and the ones `EXTRA_OWNERS` lists), why an installation on
 * `account` is not served, or `undefined` where it is. The dispatcher's rule,
 * and the fleet check's (#825), so the fleet check checks the repositories
 * the dispatcher serves and no other. GitHub's logins are case-insensitive,
 * so the comparison is too.
 */
export const foreignAccount = (owners: readonly string[]): ((account: string) => string | undefined) => {
  const served = new Set(owners.map((owner) => owner.toLowerCase()));
  return (account) =>
    served.has(account.toLowerCase())
      ? undefined
      : `the App's installation is on ${account}, which is neither the App's owner nor an account EXTRA_OWNERS lists`;
};

export const createDispatcher = (edges: DispatcherEdges) => {
  const now = edges.now ?? (() => new Date());
  /** Why an installation on an account is not served, or `undefined` where it is. */
  const foreign = foreignAccount(edges.owners);
  const newId = edges.newId ?? randomUUID;
  const instance = edges.instance ?? randomUUID();
  const startedAt = now().toISOString();
  const jobs = new Map<string, Dispatched>();
  /** The jobs the worker said have ended (#882), newest first, at most `RECENT_RUNS`: in memory only, never in the state file. */
  const recent: EndedNotice[] = [];
  /** How many jobs have been reserved so far, which a delivery notes at its arrival. */
  let reservations = 0;
  /**
   * Each item's label whose scan's job has started, at its first token request (#600), or at its ended notice where it asked for none (#948), by `askedKey` (#596). Kept in
   * memory, and in the state file where there is one (#618); dropped when a
   * scan no longer lists the item with the label, and reset by a delivery for it.
   */
  const asks = new Map<string, Asked>();
  const askedKey = (repo: string, number: number, label: string): string => `${repo}#${number} ${label}`;

  /**
   * What the state file held at start (#618). Each job is taken as posted,
   * whether or not its post had been answered when the last instance stopped:
   * the first scan's question to the worker (`askWorker`) then keeps only the
   * ones it still holds, which, with every job queued by another instance
   * dropped before it answers (#597), are the ones that have started. Each of
   * those is answered at its next token request and ends normally. A job past
   * its deadline is not taken at all.
   */
  for (const { id, ...job } of edges.state?.initial.jobs ?? []) {
    if (job.deadline.getTime() > now().getTime()) jobs.set(id, { ...job, posted: true });
    reservations = Math.max(reservations, job.order);
  }
  for (const ask of edges.state?.initial.asks ?? []) asks.set(askedKey(ask.repo, ask.number, ask.label), { ...ask });

  /** Whether a scan's pass is running, during which every change is written once, at its end. */
  let scanning = false;
  /** Whether a change has not been written yet: one that came during a pass, or whose write failed. */
  let unwritten = false;
  const snapshot = (): DispatcherState => ({
    jobs: [...jobs].map(([id, { scan: _, ...job }]) => ({ id, ...job })),
    asks: [...asks.values()].map(({ repo, number, label, dispatches, told, at }) => ({ repo, number, label, dispatches, told, ...(at === undefined ? {} : { at }) })),
  });
  const write = (): void => {
    if (edges.state === undefined) return;
    unwritten = false;
    try {
      edges.state.save(snapshot());
    } catch (error) {
      unwritten = true;
      edges.log(`state: ${message(error)}. The dispatcher goes on, and the next change tries again`);
    }
  };
  /** Who is told at each change the status door shows (#883), each by `watch`. */
  const watchers = new Set<() => void>();
  /**
   * Tells each watcher that what the status snapshot holds may have changed:
   * a job dispatched or forgotten, a scan's count, a job's end, or the
   * worker's start. A watcher that throws is logged and stops nothing.
   */
  const notify = (): void => {
    for (const watcher of watchers) {
      try {
        watcher();
      } catch (error) {
        edges.log(`status: a watcher failed: ${message(error)}`);
      }
    }
  };
  /**
   * Called at each change to `jobs` or `asks`: tells the watchers, and writes the state file at once,
   * or, during a scan's pass, once at its end, so a scan over many items is
   * one write.
   */
  const changed = (): void => {
    notify();
    if (edges.state === undefined) return;
    if (scanning) unwritten = true;
    else write();
  };

  /**
   * Forget every job past its deadline, which no request can be granted for
   * again, so a dispatcher that runs for months holds only live ones. Done at
   * each dispatch; a token request for a forgotten job is refused as unknown.
   */
  const prune = (): void => {
    let pruned = false;
    for (const [id, job] of jobs) {
      if (job.deadline.getTime() <= now().getTime()) {
        jobs.delete(id);
        pruned = true;
      }
    }
    if (pruned) changed();
  };

  /**
   * Why the delivery's repository is not served, or `undefined` where it is:
   * the App is installed, on an account it serves, and the repository opts in.
   */
  const unserved = async (repo: string): Promise<string | undefined> => {
    const account = await edges.github.installation(repo);
    if (account === undefined) return `the App is not installed on ${repo}`;
    // Ahead of the opt-in, so a stranger's repository is never read further.
    const stranger = foreign(account);
    if (stranger !== undefined) return stranger;
    const orchestrator = await edges.github.variable(repo, ORCHESTRATOR_VARIABLE);
    if (orchestrator !== SERVICE_ORCHESTRATOR) {
      return `${ORCHESTRATOR_VARIABLE} is ${orchestrator === undefined ? "unset" : `\`${orchestrator}\``}, not \`${SERVICE_ORCHESTRATOR}\``;
    }
    return undefined;
  };

  /**
   * Why the label's sender is not answered, or `undefined` where it is. The
   * App's own label is the loop's: it adds one only where a command decided
   * to, under the repository's budget, so its login is trusted without a
   * lookup (ADR 0008). Every other sender is a person's, who must be able to
   * write.
   */
  const untrusted = async (repo: string, sender: string, login: string): Promise<string | undefined> => {
    if (sender.toLowerCase() === login.toLowerCase()) return undefined;
    const permission = await edges.github.permission(repo, sender);
    return permission === undefined || !WRITERS.includes(permission) ? `${sender} cannot write to ${repo}` : undefined;
  };

  /**
   * Posts a job of `fields`' kind to the worker: the repository's variables
   * read, each falling back to the fleet default where the repository has
   * none (#824), and its deadline from its kind's own time limit on them.
   *
   * A scan's job and a delivery's for the same item and kind are one job, not
   * two, where both answer the same label: one a delivery in flight carries
   * is the one a scan lists. So the dispatch a scan makes skips where the
   * dispatcher remembers any job of its kind on its item, and a delivery's
   * skips where it remembers one a scan made that answers its label too: one
   * reserved after the delivery arrived, or whose post the worker has not
   * answered yet, so whose run cannot have ended and had the label added
   * again. A scan's job the worker took before the delivery arrived does not
   * skip it: that label may be the one a later run's ending added again, as
   * fix's does `agent:review` (#581's second review). That check and the
   * reservation are one synchronous step, after the last await, so whichever
   * of the two reaches it first is the one dispatched (#581's review). A
   * delivery is never deduplicated against another delivery: a label added
   * again is asked for again.
   */
  const dispatch = async (fields: Dispatchable, login: string, where: string, at: string, origin: Origin): Promise<string> => {
    const number = "issue" in fields ? fields.issue : fields.pr;
    // A redelivery (#774) carries an event that may be old, and whose first
    // delivery may have arrived after all: skipped, as a scan's dispatch is,
    // where anything holds a job of its kind for the item.
    const redelivered = isRedelivery(origin);
    let holding: readonly HeldJob[] = [];
    if (redelivered) {
      try {
        holding = await askWorker();
      } catch (error) {
        return `failed on ${where}: a redelivery, and the worker could not say which jobs it holds: ${message(error)}`;
      }
    }
    // Each variable is the repository's own where it has one, whatever its
    // value, else the fleet default, else empty (#824). Only the names that
    // came from fleet defaults are logged, never their values.
    const fleet: Readonly<Partial<Record<string, string>>> = edges.fleetDefaults ?? {};
    const fromFleet: string[] = [];
    const variables = Object.fromEntries(
      await Promise.all(
        REPOSITORY_VARIABLES.map(async (name) => {
          const own = await edges.github.variable(fields.repo, name);
          if (own !== undefined) return [name, own] as const;
          const fallback = fleet[name];
          if (fallback === undefined || fallback === "") return [name, ""] as const;
          fromFleet.push(name);
          return [name, fallback] as const;
        }),
      ),
    ) as Record<RepositoryVariable, string>;
    const fleetNote = fromFleet.length === 0 ? "" : `, with fleet defaults for ${REPOSITORY_VARIABLES.filter((name) => fromFleet.includes(name)).join(", ")}`;
    const minutes = TIME_LIMITS[fields.workflow](variables) + edges.deadlineMarginMinutes;
    const deadline = new Date(now().getTime() + minutes * 60_000);
    const job = { ...fields, id: newId(), version: edges.version, instance, deadline: deadline.toISOString(), appLogin: login, variables } as Job;

    if (redelivered) {
      const skip = heldFor(fields.repo, number, heldAs(fields.workflow), holding);
      if (skip !== undefined) return `skipped on ${where}${at}: a redelivery, and ${skip}`;
    }
    prune();
    const scanned = "counts" in origin;
    const answers = (held: Dispatched): boolean => scanned || redelivered || (held.scanned && (!held.posted || held.order > origin.arrived));
    const same = [...jobs.values()].find(
      (held) => held.repo === job.repo && held.number === ("issue" in job ? job.issue : job.pr) && held.workflow === job.workflow && answers(held),
    );
    if (same !== undefined) return `skipped on ${where}${at}: ${same.scanned ? "a scan" : "the dispatcher"} has dispatched a job for it`;
    // Known before the worker hears of it, so its first token request cannot
    // arrive ahead of the job it names.
    reservations += 1;
    const counts = "counts" in origin && !origin.counted ? origin.counts : undefined;
    const entry = {
      repo: job.repo,
      deadline,
      workflow: job.workflow,
      number: "issue" in job ? job.issue : job.pr,
      scanned,
      order: reservations,
      ...(counts === undefined || !("counts" in origin) ? {} : { label: counts, scan: origin }),
    };
    jobs.set(job.id, { ...entry, posted: false });
    changed();
    const body = JSON.stringify(job);
    let status: number;
    try {
      status = await edges.postJob(body, { "content-type": "application/json", [SIGNATURE_HEADER]: sign(edges.workerSecret, body) });
    } catch (error) {
      jobs.delete(job.id);
      changed();
      return `failed on ${where}: the worker could not be reached: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (status < 200 || status >= 300) {
      jobs.delete(job.id);
      changed();
      return `failed on ${where}: the worker answered ${status}`;
    }
    // Read again rather than rebuilt from `entry`: a job the worker started
    // at once may have asked for its first token, and been counted, already.
    const held = jobs.get(job.id);
    if (held !== undefined) jobs.set(job.id, { ...held, posted: true });
    changed();
    return `dispatched ${where}${at} as job ${job.id}, deadline ${job.deadline}${fleetNote}`;
  };

  /**
   * Why a pull request is not answered for `kind`, past the opt-in, or
   * `undefined` where it is: its head is in the repository, and it is open,
   * but for `agent:follow-ups`, which is answered on a closed one.
   */
  const pullRefusal = (repo: string, kind: JobKind, state: string, headRepo: unknown): string | undefined => {
    if (headRepo !== repo) return "the head is on a fork";
    if (kind === "follow-ups") {
      if (state !== "closed") return `the pull request is ${state}, and \`${FOLLOW_UPS_LABEL}\` is answered on a closed one`;
    } else if (state !== "open") return `the pull request is ${state}, not open`;
    return undefined;
  };

  /**
   * Why a redelivered label is not answered (#774), or `undefined` where it
   * is, or the delivery is a fresh one: the label has since been taken off,
   * read now, since the event a redelivery carries says what was true when
   * it was first sent.
   */
  const removed = async (origin: Origin, repo: string, number: number, label: string, where: string): Promise<string | undefined> => {
    if (!isRedelivery(origin)) return undefined;
    if ((await edges.github.labels(repo, number)).includes(label)) return undefined;
    return `skipped on ${where}: a redelivery, and \`${label}\` has since been removed`;
  };

  /** Dispatches the job of the kind an issue's label starts; the line is the dispatch's. */
  const dispatchIssue = (
    kind: IssueKind,
    fields: { readonly repo: string; readonly issue: number; readonly title: string; readonly state: string; readonly baseRef: string },
    login: string,
    where: string,
    origin: Origin,
  ): Promise<string> => dispatch({ workflow: kind, ...fields }, login, where, ` to ${kind}`, origin);

  /**
   * **A merge's route** (#519), `follow-ups.yml`'s other entry point: a
   * follow-ups job for every pull request merged, whatever its labels, as
   * Actions starts its job on every merge. The run posts the post-merge
   * checklist on every merge (#544), and `follow-ups:file` reads the
   * `agent:follow-ups` marker itself, live, to decide whether to file; a merge
   * with neither ends silently. A close without a merge is ignored, as Actions
   * never starts its job for one.
   *
   * **No author gate.** Whoever merged could write, and a merge queue or
   * auto-merge can send the event as a bot the gate would refuse, which would
   * drop the follow-ups without a word. Actions' job checks no sender either.
   */
  const merge = async (p: LabelEvent, origin: Origin): Promise<string> => {
    const repo = p.repository?.full_name;
    const pr = p.pull_request?.number;
    if (typeof repo !== "string" || typeof pr !== "number") return "refused: the delivery is missing a field a job needs";
    const where = `${repo}#${pr}`;
    // Literally `true`, as `follow-ups.yml`'s condition reads it.
    if (p.pull_request?.merged !== true) return `ignored on ${where}: closed without being merged`;
    const why = await unserved(repo);
    if (why !== undefined) return `refused on ${where}: ${why}`;
    if (p.pull_request.head?.repo?.full_name !== repo) return `refused on ${where}: the head is on a fork`;
    const login = appLogin((await edges.github.app()).slug);
    return dispatch({ workflow: "follow-ups", repo, pr, ...shown(p) }, login, where, " on its merge", origin);
  };

  /**
   * What a pull request delivery carries for the status door to show (#882):
   * its title and its head branch, each where it is a non-empty string, read
   * off the payload with no call to GitHub.
   */
  const shown = (p: LabelEvent): { readonly title?: string; readonly branch?: string } => {
    const title = p.pull_request?.title;
    const branch = p.pull_request?.head?.ref;
    return {
      ...(typeof title === "string" && title !== "" ? { title } : {}),
      ...(typeof branch === "string" && branch !== "" ? { branch } : {}),
    };
  };

  /** A pull request delivery's head and base, as the event carried them, and its title where it carried one, or `undefined` where one is missing. */
  const pullOf = (p: LabelEvent) => {
    const repo = p.repository?.full_name;
    const pr = p.pull_request?.number;
    const branch = p.pull_request?.head?.ref;
    const headSha = p.pull_request?.head?.sha;
    const baseRef = p.pull_request?.base?.ref;
    const state = p.pull_request?.state;
    const sender = p.sender?.login;
    if (
      typeof repo !== "string" ||
      typeof pr !== "number" ||
      typeof branch !== "string" ||
      typeof headSha !== "string" ||
      typeof baseRef !== "string" ||
      typeof state !== "string" ||
      typeof sender !== "string"
    ) {
      return undefined;
    }
    const { title } = shown(p);
    return {
      repo,
      pr,
      ...(title === undefined ? {} : { title }),
      branch,
      headSha,
      baseRef,
      state,
      sender,
      merged: p.pull_request?.merged === true,
      draft: p.pull_request?.draft === true,
    };
  };

  /**
   * **A push's route** (#591): a `synchronize` delivery on a pull request
   * carrying `agent:merge`, by the labels its payload carries, starts a merge
   * job, as `merge.yml`'s condition starts its job, so a disarm is said when
   * the head moves rather than at the next event. A push to a pull request
   * without it is ignored before anything of the repository is read. **No
   * author gate**: a push is not a request, Actions' job checks no pusher
   * either, and the gate arms nothing on one.
   */
  const pushed = async (p: LabelEvent, origin: Origin): Promise<string> => {
    const pull = pullOf(p);
    if (pull === undefined) return "refused: the delivery is missing a field a job needs";
    const where = `${pull.repo}#${pull.pr}`;
    const labels = (p.pull_request?.labels ?? []).map((label) => label?.name);
    if (!labels.includes(MERGE_LABEL)) return `ignored on ${where}: a push to a pull request not carrying \`${MERGE_LABEL}\``;
    const why = await unserved(pull.repo);
    if (why !== undefined) return `refused on ${where}: ${why}`;
    const refusal = pullRefusal(pull.repo, "merge", pull.state, p.pull_request?.head?.repo?.full_name);
    if (refusal !== undefined) return `refused on ${where}: ${refusal}`;
    const login = appLogin((await edges.github.app()).slug);
    const { sender, ...fields } = pull;
    return dispatch({ workflow: "merge", ...fields, action: "synchronize", sender }, login, where, ` at ${pull.headSha} on its push`, origin);
  };

  /**
   * **A pull request's route**: whether a `pull_request` delivery is a job,
   * and the job where it is; otherwise the reason it is not, which is logged.
   * What there is nothing to answer, a label no job starts on, a close
   * without a merge or a push to a pull request not carrying `agent:merge`,
   * is ignored first, before anything of the repository is read. The cheap
   * refusals, the fork and the state, are left until after the opt-in, so a
   * repository that has not opted in is logged as that rather than as one of
   * them.
   * A label is answered on an open pull request, but for `agent:follow-ups`,
   * which is answered on a closed one, merged or not, as `follow-ups.yml`'s
   * condition answers it, author gate and all; a close is a merge's route,
   * and a push a merge job's.
   */
  const pullRequest = async (payload: unknown, origin: Origin): Promise<string> => {
    const p = (payload ?? {}) as LabelEvent;
    if (p.action === "closed") return merge(p, origin);
    if (p.action === "synchronize") return pushed(p, origin);
    if (p.action !== "labeled") return `ignored: a pull request \`${String(p.action)}\`, not labelled, pushed to or closed`;
    const label = p.label?.name;
    const pull = pullOf(p);
    if (typeof label !== "string" || pull === undefined) return "refused: the delivery is missing a field a job needs";
    const { repo, pr, title, branch, headSha, baseRef, state, sender, merged, draft } = pull;
    const where = `${repo}#${pr}`;
    const kind = kindOf(LABEL_KINDS.pull_request, label);
    if (kind === undefined) return `ignored on ${where}: \`${label}\` is not a label this release's service answers on a pull request`;
    const why = await unserved(repo);
    if (why !== undefined) return `refused on ${where}: ${why}`;
    const refusal = pullRefusal(repo, kind, state, p.pull_request?.head?.repo?.full_name);
    if (refusal !== undefined) return `refused on ${where}: ${refusal}`;
    const login = appLogin((await edges.github.app()).slug);
    const distrust = await untrusted(repo, sender, login);
    if (distrust !== undefined) return `refused on ${where}: ${distrust}`;
    const gone = await removed(origin, repo, pr, label, where);
    if (gone !== undefined) return gone;
    // A fresh ask, so the scan answers the label again up to its limit (#596).
    if (asks.delete(askedKey(repo, pr, label))) changed();
    if (kind === "follow-ups") return dispatch({ workflow: kind, repo, pr, ...shown(p) }, login, where, " on its label", origin);
    const fields = { repo, pr, ...(title === undefined ? {} : { title }), branch, headSha, baseRef, state, merged };
    // The one delivery that may arm: the gate reads whether the sender can write, and arms the head this names.
    if (kind === "merge") return dispatch({ workflow: kind, ...fields, draft, action: "labeled", sender }, login, where, ` at ${headSha}`, origin);
    return dispatch({ workflow: kind, ...fields }, login, where, ` at ${headSha}`, origin);
  };

  /**
   * **A head's route** (#591): a check suite's completion, or a final status,
   * on the head of an open pull request carrying `agent:merge` starts a merge
   * job there, so the wait for CI holds no worker slot: the gate on the
   * service waits for nothing, and each of these starts it again.
   *
   * What changes nothing the gate decides on is ignored first, before
   * anything of the repository is read: a check suite not `completed`, a
   * `pending` status, and a status of the loop's own (`loopStatus`), whoever
   * sent it, since each lands beside an event that starts the gate already.
   *
   * Neither payload carries a pull request's labels, and a status's carries no
   * pull request at all, so both are routed the one way: the pull requests
   * the commit belongs to, read with the dispatcher's reader, each with its
   * labels, draft and head. A check suite's own list of pull requests would
   * still need each one read for its labels. A commit that is no open pull
   * request's head starts nothing; nor does one on a pull request not
   * carrying the label, or from a fork. No author gate, as for a push: the
   * gate arms nothing on one.
   */
  const head = async (event: "check_suite" | "status", payload: unknown, origin: Origin): Promise<string> => {
    const p = (payload ?? {}) as HeadEvent;
    let sha: unknown;
    if (event === "check_suite") {
      if (p.action !== "completed") return `ignored: a check suite \`${String(p.action)}\`, not completed`;
      sha = p.check_suite?.head_sha;
    } else {
      if (typeof p.context === "string" && loopStatus(p.context)) return `ignored: a status for \`${p.context}\`, one of the loop's own`;
      if (typeof p.state !== "string" || !FINAL_STATUSES.includes(p.state)) return `ignored: a \`${String(p.state)}\` status, not a final one`;
      sha = p.sha;
    }
    const repo = p.repository?.full_name;
    const sender = p.sender?.login;
    if (typeof repo !== "string" || typeof sha !== "string" || typeof sender !== "string") return "refused: the delivery is missing a field a job needs";
    const what = event === "check_suite" ? "a check suite's completion" : "a status";
    const where = `${repo}@${sha}`;
    const why = await unserved(repo);
    if (why !== undefined) return `refused on ${where}: ${why}`;
    const pulls = (await edges.github.pullsAt(repo, sha)).filter((pull) => pull.state === "open" && pull.headSha === sha);
    if (pulls.length === 0) return `ignored on ${where}: ${what} on a commit that is no open pull request's head`;
    const login = appLogin((await edges.github.app()).slug);
    const outcomes: string[] = [];
    for (const { labels, headRepo, number: pr, ...pull } of pulls) {
      const at = `${repo}#${pr}`;
      if (!labels.includes(MERGE_LABEL)) outcomes.push(`ignored on ${at}: ${what} on a pull request not carrying \`${MERGE_LABEL}\``);
      else if (headRepo !== repo) outcomes.push(`refused on ${at}: the head is on a fork`);
      else outcomes.push(await dispatch({ workflow: "merge", repo, pr, ...pull, action: "synchronize", sender }, login, at, ` at ${sha} on ${what}`, origin));
    }
    return outcomes.join("; ");
  };

  /**
   * **An issue's route**, as a pull request's, in the same order, and with
   * no head to check: an issue has none. Nor is its state checked: a closed
   * issue goes to the gates carrying its state, and the one whose issue it is
   * says so on the issue and takes the label off, as on Actions. Nor is its
   * shape: the one job the label starts is dispatched, and its gates decide
   * which workflow's run it is (#902). Its base is
   * the repository's default branch, the nearest the event has to the
   * `default-branch` a caller hands `implement.yml` and `implement-prd.yml`.
   * An `issues` delivery about a pull request is ignored: a pull request's
   * labels are answered on its own route. The line logged is the dispatch's.
   */
  const issue = async (payload: unknown, origin: Origin): Promise<string> => {
    const p = (payload ?? {}) as IssueLabelEvent;
    if (p.action !== "labeled") return `ignored: an issue \`${String(p.action)}\`, not labelled`;
    const label = p.label?.name;
    const repo = p.repository?.full_name;
    const baseRef = p.repository?.default_branch;
    const number = p.issue?.number;
    const title = p.issue?.title;
    const state = p.issue?.state;
    const sender = p.sender?.login;
    if (
      typeof label !== "string" ||
      typeof repo !== "string" ||
      typeof baseRef !== "string" ||
      typeof number !== "number" ||
      typeof title !== "string" ||
      typeof state !== "string" ||
      typeof sender !== "string"
    ) {
      return "refused: the delivery is missing a field a job needs";
    }
    const where = `${repo}#${number}`;
    if (p.issue?.pull_request !== undefined && p.issue.pull_request !== null) {
      return `ignored on ${where}: the issue is a pull request, whose labels are answered on its \`pull_request\` event`;
    }
    const kind = kindOf(LABEL_KINDS.issues, label);
    if (kind === undefined) return `ignored on ${where}: \`${label}\` is not a label this release's service answers on an issue`;
    const why = await unserved(repo);
    if (why !== undefined) return `refused on ${where}: ${why}`;
    const login = appLogin((await edges.github.app()).slug);
    const distrust = await untrusted(repo, sender, login);
    if (distrust !== undefined) return `refused on ${where}: ${distrust}`;
    // The one issue kind with no gate to say so (#821): a check of a closed
    // issue's repository reports on nothing anyone is reading.
    if (kind === "setup-check" && state !== "open") return `ignored on ${where}: the issue is ${state}, and \`${label}\` is answered on an open one`;
    const gone = await removed(origin, repo, number, label, where);
    if (gone !== undefined) return gone;
    if (asks.delete(askedKey(repo, number, label))) changed();
    return dispatchIssue(kind, { repo, issue: number, title, state, baseRef }, login, where, origin);
  };

  /**
   * **An installation that adds repositories** (#823): the App installed, or
   * repositories added to an installation. A scan follows at once, rather
   * than at the interval, so each repository it serves has its labels
   * converged, and any labelled item in it dispatched, before anyone adds a
   * label there. GitHub sends both events to every App, subscribed or not.
   */
  const installed = async (event: string, payload: unknown): Promise<string> => {
    const action = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)["action"] : undefined;
    const adds = event === "installation" ? action === "created" : action === "added";
    if (!adds) return `ignored: \`${event}\` \`${typeof action === "string" ? action : "unnamed"}\` adds no repository`;
    await scan();
    return `scanned: \`${event}\` \`${String(action)}\` added repositories`;
  };

  /** Whether a delivery is a job, routed by its event type; otherwise the reason it is not, which is logged. */
  const decide = async (event: string | undefined, payload: unknown, origin: Origin): Promise<string> => {
    if (event === "ping") return "ping: answered";
    if (event === "pull_request") return pullRequest(payload, origin);
    if (event === "issues") return issue(payload, origin);
    if (event === "check_suite" || event === "status") return head(event, payload, origin);
    if (event === "installation" || event === "installation_repositories") return installed(event, payload);
    return `ignored: \`${event ?? "unnamed"}\` is not an event this release's service answers`;
  };

  /**
   * **The webhook door.** A delivery whose signature does not verify is
   * refused, `401`; every other is answered `202` at once, and the outcome
   * follows, a job or the reason it is not one.
   */
  const delivery = (request: DoorRequest): Delivery => {
    if (!verifySignature(edges.webhookSecret, request.body, text(request.headers, "x-hub-signature-256"))) {
      return { response: answer(401, { refusal: "bad signature" }), outcome: Promise.resolve("refused: bad signature") };
    }
    const event = text(request.headers, "x-github-event");
    const payload = json(request.body);
    const guid = text(request.headers, "x-github-delivery");
    const redelivered = guid !== undefined && redelivering.has(guid);
    const origin: Origin = redelivered ? { arrived: reservations, redelivered: true } : { arrived: reservations };
    const decided = (): Promise<string> =>
      decide(event, payload, origin).catch((error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`);
    let outcome: Promise<string>;
    if (payload === undefined) outcome = Promise.resolve("refused: the body is not JSON");
    else if (redelivered) {
      // One at a time, in the order they arrive, so a poll after an outage
      // that redelivers many starts no storm of jobs (#774).
      outcome = redeliveries.then(decided);
      redeliveries = outcome.then(() => undefined);
    } else outcome = decided();
    return { response: answer(202, { accepted: true }), outcome };
  };

  /**
   * The guid of each delivery the dispatcher has asked GitHub to send again
   * (#774), to when it asked, in milliseconds: how its arrival is told from a
   * fresh delivery, and, with GitHub's own list, what keeps it to one ask.
   * Held in memory only; one is forgotten once it is older than the window.
   */
  const redelivering = new Map<string, number>();
  /** The last redelivery's decision, which the next one waits on. */
  let redeliveries: Promise<unknown> = Promise.resolve();
  let polling = false;

  /**
   * **The redelivery poll** (#774). GitHub tries a delivery once, and one
   * the dispatcher's door did not answer in time, or answered with an error,
   * is otherwise lost until a person sends it again. So the App's recent
   * deliveries are listed, one call, and each that failed inside the window,
   * of an event the service answers, and was never sent again, by the
   * dispatcher or by a person (an attempt shares its guid), is asked for
   * again, oldest first. Its arrival is decided as a fresh delivery is, but
   * skipped where its label has since been removed or anything holds a job
   * of its kind for the item. Quiet where nothing failed: a line only where
   * it asks for one, or the list could not be read. Nothing here throws.
   */
  const redeliver = async (): Promise<void> => {
    if (polling) return;
    polling = true;
    try {
      await pollOnce();
    } finally {
      polling = false;
    }
  };

  const pollOnce = async (): Promise<void> => {
    const since = now().getTime() - edges.redeliveryWindowMinutes * MINUTE_MS;
    for (const [guid, at] of redelivering) if (at < since) redelivering.delete(guid);
    let listed: readonly WebhookDelivery[];
    try {
      listed = await edges.github.deliveries();
    } catch (error) {
      return edges.log(`redelivery: skipped: the App's recent deliveries could not be listed: ${message(error)}. The next poll tries again`);
    }
    const attempts = new Map<string, number>();
    for (const { guid } of listed) attempts.set(guid, (attempts.get(guid) ?? 0) + 1);
    const failed = listed
      .filter(
        (d) =>
          !d.redelivery &&
          (d.statusCode < 200 || d.statusCode >= 300) &&
          d.deliveredAt.getTime() >= since &&
          SERVICE_APP_EVENTS.includes(d.event) &&
          attempts.get(d.guid) === 1 &&
          !redelivering.has(d.guid),
      )
      .sort((a, b) => a.deliveredAt.getTime() - b.deliveredAt.getTime());
    if (failed.length === 0) return;
    const asked: string[] = [];
    const refused: string[] = [];
    for (const d of failed) {
      const what = `${d.id} (${d.event}${d.action === undefined ? "" : `.${d.action}`}, delivered at ${d.deliveredAt.toISOString()})`;
      // Marked first, so neither its arrival nor a failed ask is asked for again.
      redelivering.set(d.guid, now().getTime());
      try {
        await edges.github.redeliver(d.id);
        asked.push(what);
      } catch (error) {
        refused.push(`${what}: ${message(error)}`);
      }
    }
    const lines = [
      ...(asked.length === 0 ? [] : [`asked GitHub to redeliver ${asked.length} failed ${asked.length === 1 ? "delivery" : "deliveries"}: ${asked.join(", ")}`]),
      ...(refused.length === 0 ? [] : [`could not ask GitHub to redeliver, and does not ask again: ${refused.join(", ")}`]),
    ];
    edges.log(`redelivery: ${lines.join("; ")}`);
  };

  /**
   * Counts a scan's dispatch of `job` toward its item's label (#596) at the
   * job's first token request, the dispatcher's evidence that it started
   * running (#600), or at its ended notice where it asked for none, as a job
   * that threw before its first request does (#948): a job lost from the
   * worker's queue before it started does neither, and is never counted. Counted once, however many kinds the
   * label starts: each job of the dispatch stops carrying the label, and one
   * not reserved yet is reserved without it.
   */
  const countStart = (job: Dispatched): void => {
    const { repo, number, label } = job;
    if (label === undefined) return;
    for (const [id, held] of jobs) {
      if (held.repo === repo && held.number === number && held.label === label) {
        if (held.scan !== undefined) held.scan.counted = true;
        const { label: _, scan: __, ...uncounted } = held;
        jobs.set(id, uncounted);
      }
    }
    const key = askedKey(repo, number, label);
    const asked = asks.get(key) ?? { repo, number, label, dispatches: 0, told: false };
    asked.dispatches += 1;
    asked.at = now().getTime();
    asks.set(key, asked);
    changed();
  };

  /**
   * **The token door.** A request whose signature does not verify is refused.
   * One that does gets a token only for a job this dispatcher dispatched,
   * before that job's deadline, for that job's repository alone, with the
   * permissions of the kind it asks for, and only while the repository still
   * opts in, read again for each request: a repository switched back to Actions
   * stops a job in flight at its next phase.
   */
  const token = async (request: DoorRequest): Promise<DoorResponse> => {
    if (!verifySignature(edges.workerSecret, request.body, text(request.headers, SIGNATURE_HEADER))) {
      return answer(401, { refusal: "bad signature" });
    }
    const asked = parseTokenRequest(json(request.body));
    if (typeof asked === "string") return answer(400, { refusal: asked });
    const job = jobs.get(asked.jobId);
    if (job === undefined) return answer(404, { refusal: `job ${asked.jobId} is not one this dispatcher dispatched` });
    if (job.deadline.getTime() <= now().getTime()) {
      jobs.delete(asked.jobId);
      changed();
      return answer(403, { refusal: `job ${asked.jobId} is past its deadline, ${job.deadline.toISOString()}` });
    }
    countStart(job);
    // A GitHub that cannot be read is refused like a repository that has
    // opted out: the dispatcher mints for nothing it cannot confirm.
    try {
      const account = await edges.github.installation(job.repo);
      if (account === undefined) return answer(403, { refusal: `the App is no longer installed on ${job.repo}` });
      const stranger = foreign(account);
      if (stranger !== undefined) return answer(403, { refusal: stranger });
      if ((await edges.github.variable(job.repo, ORCHESTRATOR_VARIABLE)) !== SERVICE_ORCHESTRATOR) {
        return answer(403, { refusal: `${job.repo} no longer has ${ORCHESTRATOR_VARIABLE} set to \`${SERVICE_ORCHESTRATOR}\`` });
      }
      return answer(200, await edges.github.mint(job.repo, TOKEN_PERMISSIONS[asked.kind]));
    } catch (error) {
      return answer(502, { refusal: `GitHub could not be read or could not mint: ${error instanceof Error ? error.message : String(error)}` });
    }
  };

  /**
   * The jobs the worker holds, queued or running, read off its held door, and
   * the dispatcher's own remembered ones it can forget for it: every job whose
   * post the worker had answered before it was asked and which it no longer
   * holds has ended, or was dropped by a restart, and asks for no token again.
   * One whose post is still in flight is kept. The question names this
   * instance (#597), and the worker drops every job it holds queued from
   * another before it answers, so a scan after a dispatcher's restart
   * dispatches their items again rather than skipping them for jobs no
   * dispatcher would mint for. A question the worker refuses throws
   * `Refused`, naming the refusal its answer carries (#601): asking again,
   * at the worker's start, meets the same refusal, so its reason is the only
   * place a person can learn why the scan stopped.
   */
  const askWorker = async (): Promise<readonly HeldJob[]> => {
    const answered = [...jobs].filter(([, job]) => job.posted).map(([id]) => id);
    const body = JSON.stringify({ asked: now().toISOString(), instance });
    const reply = await edges.askHeld(body, { "content-type": "application/json", [SIGNATURE_HEADER]: sign(edges.workerSecret, body) });
    if (reply.status !== 200) {
      const said = json(Buffer.from(reply.body));
      const refusal = typeof said === "object" && said !== null ? (said as Readonly<Record<string, unknown>>).refusal : undefined;
      throw new Refused(`the worker answered ${reply.status}${typeof refusal === "string" && refusal !== "" ? `: ${refusal}` : ""}`);
    }
    const held = parseHeld(json(Buffer.from(reply.body)));
    if (typeof held === "string") throw new Error(`the worker's answer is not a list of jobs: ${held}`);
    const ids = new Set(held.map((job) => job.id));
    for (const id of answered) if (!ids.has(id) && jobs.delete(id)) changed();
    return held;
  };

  /**
   * Why `repo`'s item `number` is skipped for `kinds`, or `undefined` where it
   * is not: the worker holds a job of one of the kinds for it, or the
   * dispatcher has dispatched one whose post it has not forgotten.
   */
  const heldFor = (repo: string, number: number, kinds: readonly JobKind[], held: readonly HeldJob[]): string | undefined => {
    prune();
    const holding = (job: { readonly workflow: JobKind; readonly repo: string; readonly number: number }): boolean =>
      job.repo === repo && job.number === number && kinds.includes(job.workflow);
    if (held.some(holding)) return "the worker holds a job for it";
    if ([...jobs.values()].some(holding)) return "the dispatcher has dispatched a job for it";
    return undefined;
  };

  /**
   * Why a scanned item's label is not answered, or who added it where it is.
   * The actor of the item's latest `labeled` event for it stands in for a
   * delivery's sender, held to `untrusted` as a sender is, and refused as one
   * is; with no such event the item is skipped, since a scan never dispatches
   * on a guess. A refusal's line is the whole outcome, `where` and all.
   */
  const unasked = async (
    repo: string,
    number: number,
    label: string,
    login: string,
    where: string,
  ): Promise<{ readonly refusal: string } | { readonly sender: string }> => {
    const sender = await edges.github.labeller(repo, number, label);
    if (sender === undefined) return { refusal: `skipped on ${where}: no \`labeled\` event for \`${label}\` was found, so there is no one it was asked by to check` };
    const distrust = await untrusted(repo, sender, login);
    return distrust === undefined ? { sender } : { refusal: `refused on ${where}: ${distrust}, and added \`${label}\` last` };
  };

  /**
   * Why a scan leaves `repo`'s item `number` for a person, or `undefined`
   * where it does not (#596): its scan's job for `label` has started the
   * limit's number of times (#600), and the label is still on, so its job keeps ending before
   * its run does. The first time, the item is told so, with a token minted for
   * the comment alone. A comment that cannot be posted is logged, never
   * thrown, and tried again at the next scan.
   */
  const countedOut = async (repo: string, number: number, label: string, where: string): Promise<string | undefined> => {
    const asked = asks.get(askedKey(repo, number, label));
    if (asked === undefined || asked.dispatches < edges.scanLimit) return undefined;
    const skip = `skipped on ${where}: its job for \`${label}\` has started ${asked.dispatches} times, SCAN_DISPATCH_LIMIT's ${edges.scanLimit}, so it is left for a person to add \`${label}\` again`;
    if (asked.told) return skip;
    try {
      const { token } = await edges.github.mint(repo, COMMENT_PERMISSIONS);
      await edges.github.comment(repo, number, stoppedComment(label, edges.scanLimit), token);
    } catch (error) {
      return `${skip}; the comment saying so could not be posted, and is tried again at the next scan: ${message(error)}`;
    }
    asked.told = true;
    changed();
    return `${skip}; commented on it`;
  };

  /**
   * **An item waiting on the plan's usage limit** (#635): why a scan skips
   * `repo`'s item `number`, or `undefined` where it does not. Read off the
   * newest resume note the App posted there, never one anyone else did.
   *
   * - **Its reset is still ahead**: skipped, and not counted, so a scan at a
   *   restart does not dispatch it into the limit again. The worker asks for
   *   the scan that dispatches it, at the reset.
   * - **Its reset has passed**, and the run that posted it stopped after the
   *   scan's last counted dispatch for `label`: that job ended its run, so it
   *   is not one that "ended before its run did", and the count starts again.
   *   The resume is a scan's dispatch like any, counted toward
   *   `SCAN_DISPATCH_LIMIT`, and the comment saying the scan stopped is never
   *   the one an item waiting on a reset gets.
   */
  const waitsOnReset = async (repo: string, number: number, label: string, login: string, where: string): Promise<string | undefined> => {
    const note = newestResumeNote(await edges.github.comments(repo, number), loopAccounts(login));
    if (note === undefined) return undefined;
    if (note.until.getTime() > now().getTime()) {
      return `skipped on ${where}: it waits on the plan's usage limit, which resets at ${note.until.toISOString()}, and the worker asks for a scan then`;
    }
    const asked = asks.get(askedKey(repo, number, label));
    if (asked?.at !== undefined && note.stopped.getTime() >= asked.at) {
      asked.dispatches = 0;
      asked.told = false;
      changed();
    }
    return undefined;
  };

  /**
   * One item a scan lists, decided as its label's delivery would be past the
   * opt-in, which its repository passed, and built into the same job. An item
   * the system already holds a job for, of a kind its label starts, is skipped,
   * and so is one whose scan's job for its label has started the limit's number of times,
   * and one waiting on the plan's usage limit (`waitsOnReset`).
   *
   * **`agent:merge` is the exception** (#591). It is a standing authorisation,
   * not a label that says a run is working, so a gate that ends with it on is
   * the normal case, not a job that ended before its run: the scan's limit is
   * not applied to it, its dispatches are never counted, and no comment says
   * it was left for a person. The scan still dispatches a merge job for an
   * armed pull request nothing holds one for, so a restart that dropped a
   * queued gate, or missed a check's completion while down, does not strand
   * it. That job arms nothing (`synchronize`): the head now may not be the one
   * the label was added at, and a label whose arm never landed is disarmed by
   * the gate, which asks for it again.
   */
  const rescan = async (repo: string, label: string, item: Labelled, held: readonly HeldJob[], login: string, baseRef: () => Promise<string>): Promise<string> => {
    const where = `${repo}#${item.number}`;
    if (item.type === "issues") {
      const kind = kindOf(LABEL_KINDS.issues, label);
      if (kind === undefined) return `ignored on ${where}: \`${label}\` is not a label a scan answers on an issue`;
      const skip = heldFor(repo, item.number, heldAs(kind), held);
      if (skip !== undefined) return `skipped on ${where}: ${skip}`;
      const waits = await waitsOnReset(repo, item.number, label, login, where);
      if (waits !== undefined) return waits;
      const stopped = await countedOut(repo, item.number, label, where);
      if (stopped !== undefined) return stopped;
      const asker = await unasked(repo, item.number, label, login, where);
      if ("refusal" in asker) return asker.refusal;
      const fields = { repo, issue: item.number, title: item.title, state: item.state, baseRef: await baseRef() };
      return dispatchIssue(kind, fields, login, where, scanOf(label));
    }
    const kind = kindOf(LABEL_KINDS.pull_request, label);
    if (kind === undefined || kind === "follow-ups") return `ignored on ${where}: \`${label}\` is not a label a scan answers on a pull request`;
    const skip = heldFor(repo, item.number, [kind], held);
    if (skip !== undefined) return `skipped on ${where}: ${skip}`;
    const standing = kind === "merge";
    const waits = standing ? undefined : await waitsOnReset(repo, item.number, label, login, where);
    if (waits !== undefined) return waits;
    const stopped = standing ? undefined : await countedOut(repo, item.number, label, where);
    if (stopped !== undefined) return stopped;
    const refusal = pullRefusal(repo, kind, item.state, item.headRepo);
    if (refusal !== undefined) return `refused on ${where}: ${refusal}`;
    const asker = await unasked(repo, item.number, label, login, where);
    if ("refusal" in asker) return asker.refusal;
    const { number: pr, title, branch, headSha, baseRef: base, state, merged, draft } = item;
    const fields = { repo, pr, ...(title === undefined ? {} : { title }), branch, headSha, baseRef: base, state, merged };
    // A scan's origin that counts nothing, for the label the limit is not applied to.
    if (standing) return dispatch({ workflow: kind, ...fields, draft, action: "synchronize", sender: asker.sender }, login, where, ` at ${headSha}`, scanOf(undefined));
    return dispatch({ workflow: kind, ...fields }, login, where, ` at ${headSha}`, scanOf(label));
  };

  /**
   * **A merged pull request still carrying `agent:follow-ups`** (#603), which
   * a scan lists within `mergedWindowDays` of its merge: `follow-ups:file`
   * takes the marker off last, after it has filed and reported, so one still
   * on is a filing that never ran, or stopped partway, most likely a merge
   * whose delivery was lost while the dispatcher was down. Decided as the
   * merge's route decides it, past the opt-in its repository passed: the head
   * in the repository, and the same job, carrying the pull request alone. The
   * merge's route runs no author gate, so none is run on who merged; the
   * label's is the scan's, as for every other label (`unasked`).
   *
   * Skipped where something holds a follow-ups job for it, and counted toward
   * the scan's limit: a filing that refuses leaves the marker on by design,
   * and nothing on the record tells that from a run that never happened, so
   * the limit is what stops a refused filing being dispatched at every
   * restart. Not `waitsOnReset`: the filing runs no agent, so never meets the
   * plan's usage limit.
   */
  const rescanMerged = async (repo: string, item: MergedPull, held: readonly HeldJob[], login: string): Promise<string> => {
    const where = `${repo}#${item.number}`;
    const skip = heldFor(repo, item.number, ["follow-ups"], held);
    if (skip !== undefined) return `skipped on ${where}: ${skip}`;
    const stopped = await countedOut(repo, item.number, FOLLOW_UPS_LABEL, where);
    if (stopped !== undefined) return stopped;
    if (item.headRepo !== repo) return `refused on ${where}: the head is on a fork`;
    const asker = await unasked(repo, item.number, FOLLOW_UPS_LABEL, login, where);
    if ("refusal" in asker) return asker.refusal;
    const at = ` merged at ${item.mergedAt.toISOString()}, still carrying \`${FOLLOW_UPS_LABEL}\``;
    const shownFields = { ...(item.title === undefined ? {} : { title: item.title }), branch: item.branch };
    return dispatch({ workflow: "follow-ups", repo, pr: item.number, ...shownFields }, login, where, at, scanOf(FOLLOW_UPS_LABEL));
  };

  /**
   * Drops the count of each of `repo`'s items a scan no longer lists with
   * `label`: its job ended and its label was taken off, so a label added later
   * counts from zero.
   */
  const forgetUnlisted = (repo: string, label: string, items: readonly { readonly number: number }[]): void => {
    const listed = new Set(items.map((item) => item.number));
    for (const [key, asked] of asks) {
      if (asked.repo === repo && asked.label === label && !listed.has(asked.number)) {
        asks.delete(key);
        changed();
      }
    }
  };

  /**
   * **The loop's labels on `repo`** (#823), converged as `init` converges
   * them: listed once, each of `CONVERGED_LABEL_SPECS` missing created and each
   * whose colour or description differs edited, with a token minted for the
   * writes alone, and only where there is one to make. A label of any other
   * name, a retired one included, is never touched: deleting one strips it off
   * everything carrying it, which stays `init`'s and `doctor`'s. A list or a
   * write that fails is logged, with the repository and the label, and the
   * next pass tries again; nothing here throws, and nothing is posted.
   */
  const convergeLabels = async (repo: string): Promise<void> => {
    let present: readonly LabelSpec[];
    try {
      present = await edges.github.repoLabels(repo);
    } catch (error) {
      return edges.log(`scan: labels on ${repo}: could not be listed, so none was created or edited, and the next scan tries again: ${message(error)}`);
    }
    let writer: Promise<string> | undefined;
    const token = (): Promise<string> => (writer ??= edges.github.mint(repo, LABEL_PERMISSIONS).then((grant) => grant.token));
    for (const { label, write } of labelWrites(CONVERGED_LABEL_SPECS, present)) {
      if (write === "unchanged") continue;
      const verb = write === "create" ? "created" : "edited";
      try {
        await (write === "create" ? edges.github.createLabel(repo, label, await token()) : edges.github.editLabel(repo, label, await token()));
        edges.log(`scan: labels on ${repo}: ${verb} \`${label.name}\``);
      } catch (error) {
        edges.log(`scan: labels on ${repo}: \`${label.name}\` could not be ${verb}, and the next scan tries again: ${message(error)}`);
      }
    }
  };

  /**
   * One repository's part of a scan: refused where it is not served, and
   * otherwise its labels converged, each open labelled item decided, then
   * each merged pull request still carrying `agent:follow-ups`.
   */
  const scanRepository = async (repo: string, held: readonly HeldJob[], login: string): Promise<void> => {
    const why = await unserved(repo);
    if (why !== undefined) return edges.log(`scan: refused on ${repo}: ${why}`);
    await convergeLabels(repo);
    let branch: Promise<string> | undefined;
    const baseRef = (): Promise<string> => (branch ??= edges.github.defaultBranch(repo));
    for (const label of SCAN_LABELS) {
      let items: readonly Labelled[];
      try {
        items = await edges.github.labelled(repo, label);
      } catch (error) {
        edges.log(`scan: failed on ${repo}: its \`${label}\` items could not be listed: ${message(error)}`);
        continue;
      }
      forgetUnlisted(repo, label, items);
      for (const item of items) {
        const line = await rescan(repo, label, item, held, login, baseRef).catch((error: unknown) => `failed on ${repo}#${item.number}: ${message(error)}`);
        edges.log(`scan: ${line}`);
      }
    }
    let merged: readonly MergedPull[];
    try {
      merged = await edges.github.mergedLabelled(repo, FOLLOW_UPS_LABEL, new Date(now().getTime() - edges.mergedWindowDays * DAY_MS));
    } catch (error) {
      return edges.log(`scan: failed on ${repo}: its merged pull requests carrying \`${FOLLOW_UPS_LABEL}\` could not be listed: ${message(error)}`);
    }
    // One merged before the window is no longer listed either, and its count goes with it.
    forgetUnlisted(repo, FOLLOW_UPS_LABEL, merged);
    for (const item of merged) {
      const line = await rescanMerged(repo, item, held, login).catch((error: unknown) => `failed on ${repo}#${item.number}: ${message(error)}`);
      edges.log(`scan: ${line}`);
    }
  };

  /**
   * One pass of the scan: the worker asked what it holds, then each
   * repository of each installation served. A worker that cannot be reached
   * skips the pass, since nothing could say what it holds, and the next scan
   * retries: its own start announcement, or the timed scan (#790). One that
   * refuses the question skips it too, naming the refusal, and each later
   * scan, the timed one every interval included, meets and logs the same
   * refusal until a person mends the cause (#601), and then recovers on its
   * own: a skewed clock or a wrong secret refuses every question alike.
   * Nothing here throws: each failure is logged,
   * and the rest of the pass goes on.
   */
  const pass = async (): Promise<void> => {
    scanning = true;
    try {
      await passOnce();
    } finally {
      scanning = false;
      if (unwritten) write();
    }
  };

  /** One pass's work, whose changes `pass` writes once, at its end. */
  const passOnce = async (): Promise<void> => {
    let held: readonly HeldJob[];
    try {
      held = await askWorker();
    } catch (error) {
      if (error instanceof Refused) return edges.log(`scan: skipped: the worker refused to say which jobs it holds: ${error.message}`);
      return edges.log(`scan: skipped: the worker could not say which jobs it holds: ${message(error)}. The next scan retries`);
    }
    let accounts: readonly string[];
    let login: string;
    try {
      accounts = await edges.github.installations();
      login = appLogin((await edges.github.app()).slug);
    } catch (error) {
      return edges.log(`scan: skipped: the App's installations could not be read: ${message(error)}`);
    }
    for (const account of accounts) {
      const stranger = foreign(account);
      if (stranger !== undefined) {
        edges.log(`scan: refused the installation on ${account}: ${stranger}`);
        continue;
      }
      let repos: readonly string[];
      try {
        repos = await edges.github.repositories(account);
      } catch (error) {
        edges.log(`scan: failed on the installation on ${account}: its repositories could not be listed: ${message(error)}`);
        continue;
      }
      for (const repo of repos) {
        await scanRepository(repo, held, login).catch((error: unknown) => edges.log(`scan: failed on ${repo}: ${message(error)}`));
      }
    }
    edges.log("scan: done");
  };

  let tail: Promise<void> = Promise.resolve();
  let waiting: Promise<void> | undefined;

  /**
   * **The scan** (#581): every open item carrying a trigger label a scan
   * answers, and every recently merged pull request still carrying
   * `agent:follow-ups` (#603), in every repository served, dispatched where
   * nothing holds a job for it, so a restart does not strand labelled work. One pass at a time: a
   * request while one runs queues a pass behind it, and a request while that
   * one waits is folded into it.
   */
  const scan = (): Promise<void> => {
    if (waiting !== undefined) return waiting;
    const queued = tail.then(() => {
      waiting = undefined;
      return pass();
    });
    waiting = queued;
    tail = queued;
    return queued;
  };

  /**
   * **The start door** (#581), beside the token door: the worker announces
   * its start here, signed with the shared secret. One whose signature does
   * not verify is refused, `401`; every other is answered `202` at once, and
   * a scan follows, whose ask of the worker forgets the jobs the restart
   * dropped.
   */
  const started = (request: DoorRequest): Announcement => {
    if (!verifySignature(edges.workerSecret, request.body, text(request.headers, SIGNATURE_HEADER))) {
      return { response: answer(401, { refusal: "bad signature" }), scanned: Promise.resolve() };
    }
    // The worker's queue is new, so what it holds is too (#883).
    notify();
    return { response: answer(202, { accepted: true }), scanned: scan() };
  };

  /**
   * **The end door** (#882), beside the start door: the worker's notice that
   * a job has ended, signed with the shared secret. One whose signature does
   * not verify is refused, `401`, and one that is not a notice, `400`. Every
   * other is kept, newest first, among the last `RECENT_RUNS`, and its job
   * forgotten at once, as a scan's question would forget it later: it asks
   * for no token again. A scan's job that asked for no token is counted
   * towards `SCAN_DISPATCH_LIMIT` here (`countStart`). One for a job that
   * threw (#948), with an `error`, is also said on its item (`tellThrown`), not waited on. Answered `202`.
   */
  const ended = (request: DoorRequest): DoorResponse => {
    if (!verifySignature(edges.workerSecret, request.body, text(request.headers, SIGNATURE_HEADER))) {
      return answer(401, { refusal: "bad signature" });
    }
    const notice = parseEndedNotice(json(request.body));
    if (typeof notice === "string") return answer(400, { refusal: notice });
    recent.unshift(notice);
    recent.splice(RECENT_RUNS);
    // A job that ended had started, whether or not it asked for a token: one
    // that threw before its first request, as a full disk's `mkdir` does,
    // is counted here, or the scan would dispatch it without limit (#948).
    const held = jobs.get(notice.id);
    if (held !== undefined) countStart(held);
    // The recent runs changed whether or not the job was still remembered (#883).
    if (jobs.delete(notice.id)) changed();
    else notify();
    if (notice.error !== undefined) void tellThrown(notice, notice.error);
    else told.delete(itemKey(notice));
    return answer(202, { accepted: notice.id });
  };

  /**
   * The items already told a job on them threw (#948), until a job on one
   * ends without throwing. `agent:merge` is not counted towards
   * `SCAN_DISPATCH_LIMIT` and is started by events as well as scans, and any
   * kind can be started by an event, so without this a box that throws on
   * every job comments on every one. In memory only: a restart may say it once more.
   */
  const told = new Set<string>();
  const itemKey = (notice: EndedNotice): string => `${notice.repo}#${notice.number}`;

  /**
   * Comments on the item of a job that threw (#948), with a token minted for
   * the comment alone, as the scan's is, once until a job on the item ends
   * without throwing. One that cannot be posted is logged, never thrown, and
   * left to the next throw to post. The trigger label is left on.
   */
  const tellThrown = async (notice: EndedNotice, error: string): Promise<void> => {
    const where = itemKey(notice);
    if (told.has(where)) {
      edges.log(`job ${notice.id}: it threw on the box; ${where} was already told, so no comment is posted again`);
      return;
    }
    told.add(where);
    try {
      const { token } = await edges.github.mint(notice.repo, COMMENT_PERMISSIONS);
      await edges.github.comment(notice.repo, notice.number, thrownComment(notice.workflow, error), token);
      edges.log(`job ${notice.id}: it threw on the box; commented on ${where}`);
    } catch (failure) {
      told.delete(where);
      edges.log(`job ${notice.id}: it threw on the box, and the comment saying so on ${where} could not be posted: ${message(failure)}`);
    }
  };

  /**
   * The worker's held door, asked a question naming **no instance** (#601),
   * so it only reads: nothing queued is dropped, and nothing the dispatcher
   * remembers is forgotten, whatever it answers. The status door's alone.
   */
  const readHeld = async (): Promise<{ readonly reply: HeldReply } | { readonly error: string }> => {
    const body = JSON.stringify({ asked: now().toISOString() });
    let reply: { readonly status: number; readonly body: string };
    try {
      reply = await edges.askHeld(body, { "content-type": "application/json", [SIGNATURE_HEADER]: sign(edges.workerSecret, body) });
    } catch (error) {
      return { error: `the worker could not be reached: ${message(error)}` };
    }
    if (reply.status !== 200) return { error: `the worker answered ${reply.status}` };
    const read = parseHeldReply(json(Buffer.from(reply.body)));
    if (typeof read === "string") return { error: `the worker's answer is not one this release reads: ${read}` };
    return { reply: read };
  };

  /**
   * **The status snapshot** (#882), read-only: the worker's held door asked
   * by `readHeld`, which drops nothing, and the dispatcher's own counts and
   * recent runs. Never throws: a worker that cannot be reached, or answers
   * with something else, is `reachable: false`, with why, and no live jobs.
   */
  const status = async (): Promise<StatusSnapshot> => {
    const held = await readHeld();
    const attention = [...asks.values()]
      .filter((asked) => asked.dispatches >= edges.scanLimit)
      .map(({ repo, number, label, dispatches, told }) => ({ repo, number, label, dispatches, told }));
    const base = { asOf: now().toISOString(), dispatcher: { version: edges.version, instance, startedAt }, attention, recent: [...recent] };
    if ("error" in held) return { ...base, worker: { reachable: false, error: held.error, heldUntil: null, lanes: [] }, active: [], queued: [] };
    const { version, startedAt: workerStarted, heldUntil, lanes, jobs: live } = held.reply;
    return {
      ...base,
      worker: { reachable: true, version, startedAt: workerStarted, heldUntil, lanes },
      active: live.filter((job) => job.state !== "queued"),
      queued: live.filter((job) => job.state === "queued"),
    };
  };

  /**
   * Calls `watcher` at each change the status door shows (#883): a dispatch,
   * a job forgotten, a scan's count, a job's end and the worker's start. Its
   * answer stops the calls.
   */
  const watch = (watcher: () => void): (() => void) => {
    watchers.add(watcher);
    return () => {
      watchers.delete(watcher);
    };
  };

  return { delivery, token, scan, started, ended, status, watch, redeliver, instance };
};

export type Dispatcher = ReturnType<typeof createDispatcher>;
