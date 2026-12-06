import { createHmac, timingSafeEqual } from "node:crypto";
import { CI_WAIT_SECONDS } from "../review/collect-checks.js";

/**
 * What the service orchestrator's two processes say to each other (#456): the
 * job the dispatcher posts to the worker, the token request the worker makes
 * of the dispatcher, and the signature on both. One module, imported by both,
 * so the format only has to hold within one release; the job carries the
 * release that wrote it, for the worker to refuse another's.
 */

/**
 * The repository variables the service reads, which the dispatcher reads off
 * the repository and the job carries, so a repository's settings mean the
 * same thing under both orchestrators. Where the repository leaves one unset,
 * the dispatcher uses the fleet default (#824), else `""`, as an unset
 * `vars.X` is `""` on Actions. `AGENT_SETUP` is the repository's setup, the script the worker
 * runs in the sandbox before a runner that needs the repository's
 * dependencies (PRD #515): an admin's to set, and handed to the sandbox's
 * shell unevaluated. `AGENT_MODEL_FIX` and `AGENT_TIMEOUT_MINUTES` are what
 * `fix.yml` reads: the fix runner's model, and the agent's job's time limit.
 * `AGENT_FIX_MIN_SEVERITY` is the review's fix threshold (#616), read beside its
 * budget, `AGENT_MAX_FIX_ROUNDS`.
 * `AGENT_MODEL_UPDATE_BRANCH` is the update-branch runner's model, which
 * `update-branch.yml` reads beside the same time limit, and
 * `AGENT_MODEL_IMPLEMENT` the implement runner's, which `implement.yml` reads
 * beside it too, and `AGENT_MODEL_IMPLEMENT_PRD` the implement-prd runner's,
 * which `implement-prd.yml` reads beside it.
 * `AGENT_VERIFY` is the repository's verify command (#821), read and carried
 * as `AGENT_SETUP` is: a shell script an admin sets, handed to the sandbox's
 * shell unevaluated, which only a setup check runs, after the setup.
 * `AGENT_EFFORT` and `AGENT_PROMPT_CACHE_TTL`, with each runner's own
 * `AGENT_EFFORT_<WORKFLOW>`, are the effort and the prompt cache's TTL (#638),
 * read beside the model (#651). The worker hands a runner the lot, and the
 * runner's declaration in `shared/contract.ts` keeps the ones it reads, as
 * each reusable hands its runner its own `vars.X`.
 */
export const REPOSITORY_VARIABLES = [
  "AGENT_MODEL",
  "AGENT_MODEL_REVIEW",
  "AGENT_MODEL_FIX",
  "AGENT_MODEL_UPDATE_BRANCH",
  "AGENT_MODEL_IMPLEMENT",
  "AGENT_MODEL_IMPLEMENT_PRD",
  "AGENT_EFFORT",
  "AGENT_EFFORT_REVIEW",
  "AGENT_EFFORT_FIX",
  "AGENT_EFFORT_UPDATE_BRANCH",
  "AGENT_EFFORT_IMPLEMENT",
  "AGENT_EFFORT_IMPLEMENT_PRD",
  "AGENT_PROMPT_CACHE_TTL",
  "AGENT_REVIEW_SKEPTIC",
  "AGENT_MODEL_REVIEW_SKEPTIC",
  "AGENT_EFFORT_REVIEW_SKEPTIC",
  "AGENT_REVIEW_TIMEOUT_MINUTES",
  "AGENT_TIMEOUT_MINUTES",
  "AGENT_MAX_FIX_ROUNDS",
  "AGENT_FIX_MIN_SEVERITY",
  "AGENT_SETUP",
  "AGENT_VERIFY",
] as const;

export type RepositoryVariable = (typeof REPOSITORY_VARIABLES)[number];

/**
 * Review's own time where `AGENT_REVIEW_TIMEOUT_MINUTES` is unset or not a
 * positive integer: the figure `review.yml`'s `time-limit` job uses, which
 * `review:gate` names when it refuses the variable.
 */
export const DEFAULT_REVIEW_MINUTES = 5;

/** Review's own time, in minutes, from the variable as the job carries it. */
export const reviewMinutes = (variable: string): number =>
  /^[1-9][0-9]*$/.test(variable) ? Number(variable) : DEFAULT_REVIEW_MINUTES;

/**
 * Review's time limit, in minutes: its CI wait plus its own time, the sum
 * `review.yml`'s `time-limit` job makes, and, where `AGENT_REVIEW_SKEPTIC` is
 * `true`, its own time again for the skeptic pass (#863). The dispatcher's
 * deadline for a job starts from it, and the worker holds the review's phases
 * to it.
 */
export const reviewTimeLimit = (variable: string, skeptic = ""): number =>
  CI_WAIT_SECONDS / 60 + reviewMinutes(variable) * (skeptic === "true" ? 2 : 1);

/**
 * The fix agent's job's time limit where `AGENT_TIMEOUT_MINUTES` is unset or
 * not a positive integer: the figure `fix.yml`'s agent's job falls back to,
 * and `update-branch.yml`'s too.
 */
export const DEFAULT_FIX_MINUTES = 30;

/**
 * The fix agent's job's time limit, in minutes, from the variable as the job
 * carries it: the agent's job's `timeout-minutes` in `fix.yml`. The
 * dispatcher's deadline for a fix job starts from it, and the worker holds the
 * checkout, `fix:prepare`, the setup and the runner to it. `update-branch.yml`'s
 * and `implement.yml`'s agent's jobs read the same variable with the same
 * fallback, so an update-branch job's limit is this one too, and an
 * implement job's.
 */
export const fixTimeLimit = (variable: string): number =>
  /^[1-9][0-9]*$/.test(variable) ? Number(variable) : DEFAULT_FIX_MINUTES;

/**
 * The minutes of `implement-prd.yml`'s jobs besides the agent's, each its
 * `timeout-minutes`: the gate's 10, the catch-up's 10 and the publish job's 15.
 */
export const IMPLEMENT_PRD_OTHER_MINUTES = 10 + 10 + 15;

/**
 * An implement-prd job's time limit, in minutes: the sum of its jobs' limits,
 * the agent's (`fixTimeLimit`) among them, since unlike the other kinds two of
 * its jobs ask for a token before the agent's starts, the gate's and the
 * catch-up's. The dispatcher's deadline for an implement job starts from it,
 * since the job may take the PRD path (#902), and an implement-prd job's.
 */
export const implementPrdTimeLimit = (variable: string): number => IMPLEMENT_PRD_OTHER_MINUTES + fixTimeLimit(variable);

/**
 * A follow-ups job's time limit, in minutes: the one job's `timeout-minutes`
 * in `follow-ups.yml`, which the worker holds `follow-ups:file` to, and
 * names to `follow-ups:conclude` as the limit a timeout ran out.
 */
export const FOLLOW_UPS_MINUTES = 10;

/**
 * A merge job's time limit, in minutes: the one job's `timeout-minutes` in
 * `merge.yml`, which the worker holds `merge:gate` and `merge:publish` to
 * together, and names to `merge:conclude` as the limit a timeout ran out.
 * Actions sizes it for the gate's bound of the review's CI wait; the
 * service's gate waits for nothing (`MERGE_WAIT_SECONDS` in
 * `service/worker.ts`), so the limit only bounds a hang.
 */
export const MERGE_MINUTES = 20;

/**
 * `setup-check:report`'s own time limit, in minutes (#821), past the check's,
 * which is the agent's job's (`fixTimeLimit`): a check that ran out of time
 * still leaves the report its time to say so.
 */
export const SETUP_CHECK_REPORT_MINUTES = 5;

/**
 * The workflows the service runs, one job kind each (ADR 0008): the field a
 * job names its workflow in, and the worker's run function for it, follow
 * from the kind, but for one: an `implement` job runs `implement-prd`'s run
 * as well where its gate defers to it (#902). The dispatcher routes a trigger
 * label to one; a merge, the one trigger that is not a label, to `follow-ups`; and a push,
 * a check suite's completion or a status on an armed head to `merge`, as
 * `agent:merge` itself is (#591). `setup-check` (#821), from
 * `agent:setup-check` on an issue, is the one kind with no workflow behind it
 * on Actions, where a caller's `setup:` already runs in every agent's job: it
 * runs the repository's setup and verify command in the sandbox, starts no
 * agent, and reports on the issue.
 */
export const JOB_KINDS = ["review", "fix", "update-branch", "implement", "implement-prd", "follow-ups", "merge", "setup-check"] as const;

export type JobKind = (typeof JOB_KINDS)[number];

/** What every job carries, whatever its workflow. */
interface JobBase {
  /** The workflow the job runs, which decides the rest of its shape. */
  readonly workflow: JobKind;
  /** The dispatcher's name for the job, which a token request names. */
  readonly id: string;
  /** The release of the dispatcher that wrote it. */
  readonly version: string;
  /**
   * The dispatcher instance that wrote it: an id fresh at each dispatcher
   * start (#597). The dispatcher names its own at the worker's held door, and
   * the worker drops every job it holds queued that carries another's, since
   * no dispatcher running now knows that job's id.
   */
  readonly instance: string;
  /** When the dispatcher stops minting for it, as an ISO time. */
  readonly deadline: string;
  /** `owner/name`. */
  readonly repo: string;
  /** The login the App posts as, `<slug>[bot]`, read off the App's own record. */
  readonly appLogin: string;
}

/**
 * What a job on a pull request carries past the common fields: what the
 * label's event carried, what the dispatcher read, and nothing that grants
 * anything. **It carries no token**: the worker asks for one per phase,
 * naming `id`.
 */
interface PullRequestJob extends JobBase {
  readonly pr: number;
  /**
   * The pull request's title, as the event or the scan's read carried it,
   * for the status door to show (#882); absent where neither carried one. No
   * GitHub read is made for it.
   */
  readonly title?: string;
  /** The head branch, as the event carried it. */
  readonly branch: string;
  /** The head commit, as the event carried it. */
  readonly headSha: string;
  /** The base branch, as the event carried it, which the worker fetches for the diff. */
  readonly baseRef: string;
  /** The pull request's state, as the event carried it. */
  readonly state: string;
  readonly merged: boolean;
  readonly variables: Readonly<Record<RepositoryVariable, string>>;
}

/** One `agent:review` delivery, as a job for the worker. */
export interface ReviewJob extends PullRequestJob {
  readonly workflow: "review";
}

/** One `agent:fix` delivery, as a job for the worker. */
export interface FixJob extends PullRequestJob {
  readonly workflow: "fix";
}

/** One `agent:update-branch` delivery, as a job for the worker. */
export interface UpdateBranchJob extends PullRequestJob {
  readonly workflow: "update-branch";
}

/**
 * One `agent:implement` delivery on an issue, as a job for `implement`, which
 * builds a regular issue and, where its gate defers a PRD, goes on in the same
 * job to `implement-prd`'s gate and build (#902): what the issue's event
 * carried and what the dispatcher read. An issue has no head and no base of its own, so
 * the job carries none read off a pull request: its base is the repository's default branch, which stands in for
 * the `default-branch` a caller hands `implement.yml`. It carries no token.
 */
export interface ImplementJob extends JobBase {
  readonly workflow: "implement";
  readonly issue: number;
  /** The issue's title, as the event carried it, which the branch's name and the pull request's title are made from. */
  readonly title: string;
  /** The issue's state, as the event carried it. */
  readonly state: string;
  /** The branch the work is cut from and the pull request opened against: the repository's default branch, as the event carried it. */
  readonly baseRef: string;
  readonly variables: Readonly<Record<RepositoryVariable, string>>;
}

/**
 * One `agent:implement` delivery on an issue, as a job for `implement-prd`:
 * what an implement job carries, for the same event. The dispatcher no longer
 * starts one (#902): an implement job takes the PRD path itself. It is still
 * parsed and run, for one a worker holds from an earlier release.
 */
export interface ImplementPrdJob extends Omit<ImplementJob, "workflow"> {
  readonly workflow: "implement-prd";
}

/**
 * One `agent:setup-check` delivery on an issue (#821), as a job for the
 * worker: what an implement job carries, for the same event. Its base is the
 * repository's default branch, the commit the check checks out at its head.
 */
export interface SetupCheckJob extends Omit<ImplementJob, "workflow"> {
  readonly workflow: "setup-check";
}

/**
 * One merge, or one `agent:follow-ups` on a closed pull request, as a job for
 * the worker: the pull request alone, which is all `follow-ups:file` and
 * `follow-ups:conclude` are told of it. Nothing is checked out, so it carries
 * no head and no base, and the commands read the pull request's state, and
 * its marker, for themselves. It carries no token.
 */
export interface FollowUpsJob extends JobBase {
  readonly workflow: "follow-ups";
  readonly pr: number;
  /** The pull request's title, as the merge's event or the scan's read carried it (#882), for the status door alone. */
  readonly title?: string;
  /**
   * The pull request's head branch, as the event or the scan's read carried
   * it (#882), so the status door can tie the job to its issue
   * (`branchIssue`). Nothing is checked out from it.
   */
  readonly branch?: string;
  readonly variables: Readonly<Record<RepositoryVariable, string>>;
}

/**
 * What a merge job hands `merge:gate` as `ACTION`: `labeled` where
 * `agent:merge`'s own delivery started it, the one that may arm, and
 * `synchronize`, which arms nothing, for every other start: a push, a check
 * suite's completion, a status, and a scan.
 */
export const MERGE_ACTIONS = ["labeled", "synchronize"] as const;

export type MergeAction = (typeof MERGE_ACTIONS)[number];

/**
 * One start of `merge:gate` on a pull request carrying `agent:merge` (#591),
 * as a job for the worker: what a pull request job carries, and what the
 * gate is told of the event besides, whether the pull request is a draft,
 * what started it, and who sent it. Nothing is checked out, so the head and
 * base are told to the gate rather than fetched.
 */
export interface MergeJob extends PullRequestJob {
  readonly workflow: "merge";
  readonly draft: boolean;
  readonly action: MergeAction;
  /** The delivery's sender: the labeller, the pusher, or whoever a check's event names; a scan's is the labeller. */
  readonly sender: string;
}

/** A job the dispatcher posts and the worker runs: one member per workflow the service serves. */
export type Job = ReviewJob | FixJob | UpdateBranchJob | ImplementJob | ImplementPrdJob | FollowUpsJob | MergeJob | SetupCheckJob;

/**
 * Each kind's time limit, in minutes, from the repository's variables: the
 * dispatcher's deadline for a job starts from it.
 */
export const TIME_LIMITS: Readonly<Record<JobKind, (variables: Readonly<Record<RepositoryVariable, string>>) => number>> = {
  review: (variables) => reviewTimeLimit(variables.AGENT_REVIEW_TIMEOUT_MINUTES, variables.AGENT_REVIEW_SKEPTIC),
  fix: (variables) => fixTimeLimit(variables.AGENT_TIMEOUT_MINUTES),
  "update-branch": (variables) => fixTimeLimit(variables.AGENT_TIMEOUT_MINUTES),
  // An implement job takes the PRD path where its gate defers for sub-issues
  // (#902), so its limit is the longer of the two paths', the PRD path's.
  implement: (variables) => implementPrdTimeLimit(variables.AGENT_TIMEOUT_MINUTES),
  "implement-prd": (variables) => implementPrdTimeLimit(variables.AGENT_TIMEOUT_MINUTES),
  "follow-ups": () => FOLLOW_UPS_MINUTES,
  merge: () => MERGE_MINUTES,
  // Setup and verify are what an agent's job runs before its agent, so the
  // check gets that job's limit (#821), and the report its own beside it.
  "setup-check": (variables) => fixTimeLimit(variables.AGENT_TIMEOUT_MINUTES) + SETUP_CHECK_REPORT_MINUTES,
};

/**
 * What a token is for: reading only, reading CI's failure logs as well
 * (`review:collect-checks`, #632), the posting phases' writes as well,
 * those and resolving a review thread on a pull request the App did not open,
 * or those and a push.
 */
export const TOKEN_KINDS = ["read", "ci", "write", "resolve", "push"] as const;

export type TokenKind = (typeof TOKEN_KINDS)[number];

/** The worker's request for a token, for one phase of one job. */
export interface TokenRequest {
  readonly jobId: string;
  readonly kind: TokenKind;
}

/** The dispatcher's answer to a token request it granted. */
export interface TokenGrant {
  readonly token: string;
  readonly expiresAt: string;
}

/** The header a signed body's signature travels in, between the two processes. */
export const SIGNATURE_HEADER = "x-signature-256";

/**
 * `body`'s signature under `secret`, in the form GitHub signs its deliveries
 * with: `sha256=` and the HMAC's hex.
 */
export const sign = (secret: string, body: Buffer | string): string =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

/** Whether `signature` is `body`'s under `secret`, compared in constant time. */
export const verifySignature = (secret: string, body: Buffer | string, signature: string | undefined): boolean => {
  if (signature === undefined) return false;
  const expected = Buffer.from(sign(secret, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
};

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const REPO = /^[\w.-]+\/[\w.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
/** A dispatcher instance's id, as `instance` carries it: a UUID, or any short token of the same characters. */
const INSTANCE = /^[\w-]{1,64}$/;
const INSTANCE_REFUSAL = "`instance` is not a dispatcher instance's id, up to 64 letters, digits, `-` and `_`";

type Fields = Readonly<Record<string, unknown>>;

/** The repository's variables a job carries, or the reason they are not. */
const parseVariables = (variables: unknown): Readonly<Record<RepositoryVariable, string>> | string => {
  if (!isObject(variables)) return "`variables` is not an object";
  const read: Partial<Record<RepositoryVariable, string>> = {};
  for (const name of REPOSITORY_VARIABLES) {
    const given = variables[name];
    if (typeof given !== "string") return `\`variables.${name}\` is not a string`;
    read[name] = given;
  }
  return read as Record<RepositoryVariable, string>;
};

/**
 * An optional display field (#882): absent, or a non-empty string; the
 * reason it is not, or the field to spread.
 */
const optionalText = <N extends "title" | "branch">(value: Fields, name: N): Readonly<Partial<Record<N, string>>> | string => {
  const given = value[name];
  if (given === undefined) return {} as Partial<Record<N, string>>;
  if (typeof given !== "string" || given === "") return `\`${name}\` is not a non-empty string`;
  return { [name]: given } as Partial<Record<N, string>>;
};

/** A pull request job's own fields, past the common ones, or the reason they are not. */
const parsePullRequest = <K extends JobKind>(
  workflow: K,
  base: Omit<JobBase, "workflow">,
  value: Fields,
): (Omit<PullRequestJob, "workflow"> & { readonly workflow: K }) | string => {
  const { pr, branch, headSha, baseRef, state, merged } = value;
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) return "`pr` is not a positive integer";
  if (typeof branch !== "string" || branch === "") return "`branch` is not a non-empty string";
  if (typeof headSha !== "string" || !SHA.test(headSha)) return "`headSha` is not a 40-character commit";
  if (typeof baseRef !== "string" || baseRef === "") return "`baseRef` is not a non-empty string";
  if (typeof state !== "string" || state === "") return "`state` is not a non-empty string";
  if (typeof merged !== "boolean") return "`merged` is not a boolean";
  const title = optionalText(value, "title");
  if (typeof title === "string") return title;
  const variables = parseVariables(value["variables"]);
  if (typeof variables === "string") return variables;
  return { workflow, ...base, pr, ...title, branch, headSha, baseRef, state, merged, variables };
};

/** An issue job's own fields, past the common ones, or the reason they are not. */
const parseIssue = <K extends "implement" | "implement-prd" | "setup-check">(
  workflow: K,
  base: Omit<JobBase, "workflow">,
  value: Fields,
): (Omit<ImplementJob, "workflow"> & { readonly workflow: K }) | string => {
  const { issue, title, state, baseRef } = value;
  if (typeof issue !== "number" || !Number.isInteger(issue) || issue <= 0) return "`issue` is not a positive integer";
  if (typeof title !== "string" || title === "") return "`title` is not a non-empty string";
  if (typeof state !== "string" || state === "") return "`state` is not a non-empty string";
  if (typeof baseRef !== "string" || baseRef === "") return "`baseRef` is not a non-empty string";
  const variables = parseVariables(value["variables"]);
  if (typeof variables === "string") return variables;
  return { workflow, ...base, issue, title, state, baseRef, variables };
};

/** A follow-ups job's own fields, past the common ones, or the reason they are not. */
const parseFollowUps = (base: Omit<JobBase, "workflow">, value: Fields): FollowUpsJob | string => {
  const { pr } = value;
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) return "`pr` is not a positive integer";
  const title = optionalText(value, "title");
  if (typeof title === "string") return title;
  const branch = optionalText(value, "branch");
  if (typeof branch === "string") return branch;
  const variables = parseVariables(value["variables"]);
  if (typeof variables === "string") return variables;
  return { workflow: "follow-ups", ...base, pr, ...title, ...branch, variables };
};

/** A merge job's own fields, past the common ones, or the reason they are not. */
const parseMerge = (base: Omit<JobBase, "workflow">, value: Fields): MergeJob | string => {
  const pull = parsePullRequest("merge", base, value);
  if (typeof pull === "string") return pull;
  const { draft, action, sender } = value;
  if (typeof draft !== "boolean") return "`draft` is not a boolean";
  if (!MERGE_ACTIONS.some((known) => known === action)) return `\`action\` is not one of ${MERGE_ACTIONS.map((a) => `\`${a}\``).join(", ")}`;
  if (typeof sender !== "string" || sender === "") return "`sender` is not a non-empty string";
  return { ...pull, draft, action: action as MergeAction, sender };
};

/** Each kind's own fields, read once the common ones are. */
const PARSERS: Readonly<Record<JobKind, (base: Omit<JobBase, "workflow">, value: Fields) => Job | string>> = {
  review: (base, value) => parsePullRequest("review", base, value),
  fix: (base, value) => parsePullRequest("fix", base, value),
  "update-branch": (base, value) => parsePullRequest("update-branch", base, value),
  implement: (base, value) => parseIssue("implement", base, value),
  "implement-prd": (base, value) => parseIssue("implement-prd", base, value),
  "follow-ups": parseFollowUps,
  merge: parseMerge,
  "setup-check": (base, value) => parseIssue("setup-check", base, value),
};

/**
 * A job read off the wire, or the reason it is not one. The body is signed,
 * so this guards against a release's drift rather than an attacker: every
 * field is checked for the shape the worker hands on, and a kind this release
 * does not know is refused, as an unknown token kind is.
 */
export const parseJob = (value: unknown): Job | string => {
  if (!isObject(value)) return "the job is not an object";
  const { workflow, id, version, instance, deadline, repo, appLogin } = value;
  if (!JOB_KINDS.some((known) => known === workflow)) return `\`workflow\` is not one of ${JOB_KINDS.map((k) => `\`${k}\``).join(", ")}`;
  if (typeof id !== "string" || id === "") return "`id` is not a non-empty string";
  if (typeof version !== "string" || version === "") return "`version` is not a non-empty string";
  if (typeof instance !== "string" || !INSTANCE.test(instance)) return INSTANCE_REFUSAL;
  if (typeof deadline !== "string" || Number.isNaN(Date.parse(deadline))) return "`deadline` is not a time";
  if (typeof repo !== "string" || !REPO.test(repo)) return "`repo` is not `owner/name`";
  if (typeof appLogin !== "string" || appLogin === "") return "`appLogin` is not a non-empty string";
  return PARSERS[workflow as JobKind]({ id, version, instance, deadline, repo, appLogin }, value);
};

/** A token request read off the wire, or the reason it is not one. */
export const parseTokenRequest = (value: unknown): TokenRequest | string => {
  if (!isObject(value)) return "the request is not an object";
  const { jobId, kind } = value;
  if (typeof jobId !== "string" || jobId === "") return "`jobId` is not a non-empty string";
  if (!TOKEN_KINDS.some((known) => known === kind)) return `\`kind\` is not one of ${TOKEN_KINDS.map((k) => `\`${k}\``).join(", ")}`;
  return { jobId, kind: kind as TokenKind };
};

/**
 * A job the worker holds, queued or running, as it answers the dispatcher's
 * scan (#581): its id, its kind, and the issue or pull request it is on.
 * Nothing that grants anything, and nothing a scan does not compare.
 */
export interface HeldJob {
  readonly id: string;
  readonly workflow: JobKind;
  readonly repo: string;
  /** The issue's number, or the pull request's. */
  readonly number: number;
}

/**
 * The dispatcher's question at the worker's held door: when it asked, and
 * which dispatcher instance is asking (#597), so the worker can drop every job
 * queued by another, which no dispatcher running now knows. A question
 * naming no instance only reads (#601): it is answered and drops nothing, so
 * a person's script can ask what the worker holds without emptying its queue.
 */
export interface HeldRequest {
  readonly asked: string;
  readonly instance?: string;
}

/**
 * How far a held door's `asked` may lie from the worker's clock, in minutes:
 * older than the first is a replay, since the question drops jobs (#601), and
 * later than the second is more than the two boxes' clocks should disagree.
 */
export const HELD_REQUEST_MAX_AGE_MINUTES = 5;
export const HELD_REQUEST_MAX_SKEW_MINUTES = 1;

/** A held door's request read off the wire, or the reason it is not one. */
export const parseHeldRequest = (value: unknown): HeldRequest | string => {
  if (!isObject(value)) return "the request is not an object";
  const { asked, instance } = value;
  if (typeof asked !== "string" || Number.isNaN(Date.parse(asked))) return "`asked` is not a time";
  if (instance === undefined) return { asked };
  if (typeof instance !== "string" || !INSTANCE.test(instance)) return INSTANCE_REFUSAL;
  return { asked, instance };
};

/** What the worker answers of `job` when asked what it holds. */
export const heldOf = (job: Job): HeldJob => ({ id: job.id, workflow: job.workflow, repo: job.repo, number: "issue" in job ? job.issue : job.pr });

/** The worker's answer to what it holds, read off the wire, or the reason it is not one. */
export const parseHeld = (value: unknown): readonly HeldJob[] | string => {
  const jobs = isObject(value) ? value["jobs"] : undefined;
  if (!Array.isArray(jobs)) return "`jobs` is not a list";
  const held: HeldJob[] = [];
  for (const entry of jobs as unknown[]) {
    if (!isObject(entry)) return "a held job is not an object";
    const { id, workflow, repo, number } = entry;
    if (typeof id !== "string" || id === "") return "a held job's `id` is not a non-empty string";
    if (!JOB_KINDS.some((known) => known === workflow)) return "a held job's `workflow` is not a kind this release runs";
    if (typeof repo !== "string" || !REPO.test(repo)) return "a held job's `repo` is not `owner/name`";
    if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) return "a held job's `number` is not a positive integer";
    held.push({ id, workflow: workflow as JobKind, repo, number });
  }
  return held;
};

/** The lane a kind runs in, as the worker's queue names it (`LANES` in `service/worker.ts`). */
export type LaneName = "light" | "agent" | "hand-off";

/** How far a job the worker holds has got: waiting its turn; in the light lane; handed off and waiting for the agent lane; in the agent lane. */
export type HeldState = "queued" | "light" | "waiting" | "agent";

/** One of the worker's lanes, as the held door reports it (#882): read off the queue, so more of them need no change here. */
export interface LaneSummary {
  /** The queue's name for it: `agent` or `light`. */
  readonly name: string;
  /** How a person reads it: `Agent` or `Light`. */
  readonly label: string;
  /** How many jobs it runs at once. */
  readonly capacity: number;
  /** How many it is running now. */
  readonly active: number;
  /** Whether it starts nothing now: the agent lane, while the plan's usage limit holds it. */
  readonly paused: boolean;
}

/** A phase of a job, and how it ended, in brief (`briefOutcome`). */
export interface PhaseOutcome {
  readonly name: string;
  readonly outcome: string;
}

/**
 * A job the worker holds, as the held door reports it since #882: what
 * `HeldJob` carries, which the scan and the host's scripts read unchanged,
 * and how far it has got. Nothing that grants anything, and no body,
 * comment or log: a title, a branch and phase names, with outcomes in brief.
 */
export interface HeldJobDetail extends HeldJob {
  readonly title?: string;
  readonly branch?: string;
  readonly lane: LaneName;
  readonly state: HeldState;
  /** When the worker queued it. */
  readonly queuedAt: string;
  /** When its work started, where it has. */
  readonly startedAt?: string;
  readonly deadline: string;
  /** Queued behind an earlier job for one of its items, where it is queued. */
  readonly blockedByItem?: boolean;
  /** The phase running now, and since when, where one is. */
  readonly phase?: { readonly name: string; readonly startedAt: string };
  /** Each phase that has ended, in the order they ended. */
  readonly completedPhases?: readonly PhaseOutcome[];
}

/** The held door's answer (#882): the worker's release and start, the agent lane's hold, its lanes, and each job it holds. */
export interface HeldReply {
  readonly version: string;
  readonly startedAt: string;
  /** When the plan's usage limit stops holding the agent lane, or `null` where it does not. */
  readonly heldUntil: string | null;
  readonly lanes: readonly LaneSummary[];
  readonly jobs: readonly HeldJobDetail[];
}

/**
 * How long a phase's outcome may be on the wire, in characters (#882): a
 * failure's first line is enough to read at a glance, and the run summary
 * keeps the rest on the worker's disk.
 */
export const PHASE_OUTCOME_MAX = 200;

/** At most this many phases travel in an ended notice, or are reported of one held job. */
export const PHASES_MAX = 100;

/**
 * A phase's outcome, already redacted, in brief: its first line, held to
 * `PHASE_OUTCOME_MAX` characters. So a reason quoting a sandbox's output, a
 * comment or a body, past its first line, never leaves the worker.
 */
export const briefOutcome = (outcome: string): string => {
  const line = outcome.split("\n", 1)[0] ?? "";
  return line.length > PHASE_OUTCOME_MAX ? `${line.slice(0, PHASE_OUTCOME_MAX - 1)}…` : line;
};

const LANE_NAMES: readonly LaneName[] = ["light", "agent", "hand-off"];
const HELD_STATES: readonly HeldState[] = ["queued", "light", "waiting", "agent"];

const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** A list of phases read off the wire, each briefed again, or the reason it is not one. */
const parsePhases = (value: unknown, what: string): readonly PhaseOutcome[] | string => {
  if (!Array.isArray(value)) return `${what} is not a list`;
  const phases: PhaseOutcome[] = [];
  for (const entry of (value as unknown[]).slice(-PHASES_MAX)) {
    if (!isObject(entry) || typeof entry["name"] !== "string" || typeof entry["outcome"] !== "string") return `a phase of ${what} is not a name and an outcome`;
    phases.push({ name: briefOutcome(entry["name"]), outcome: briefOutcome(entry["outcome"]) });
  }
  return phases;
};

/** The optional display fields both a held job and an ended notice carry, or the reason they are not. */
const parseDisplay = (entry: Fields, what: string): { readonly title?: string; readonly branch?: string } | string => {
  const { title, branch } = entry;
  if (title !== undefined && typeof title !== "string") return `${what}'s \`title\` is not a string`;
  if (branch !== undefined && typeof branch !== "string") return `${what}'s \`branch\` is not a string`;
  return { ...(title === undefined ? {} : { title }), ...(branch === undefined ? {} : { branch }) };
};

/** A held job's details, past what `parseHeld` reads, or the reason they are not. */
const parseHeldDetail = (entry: Fields, held: HeldJob): HeldJobDetail | string => {
  const { lane, state, queuedAt, startedAt, deadline, blockedByItem, phase, completedPhases } = entry;
  const display = parseDisplay(entry, "a held job");
  if (typeof display === "string") return display;
  if (!LANE_NAMES.some((known) => known === lane)) return "a held job's `lane` is not one of the worker's";
  if (!HELD_STATES.some((known) => known === state)) return "a held job's `state` is not one the worker reports";
  if (!isTime(queuedAt)) return "a held job's `queuedAt` is not a time";
  if (startedAt !== undefined && !isTime(startedAt)) return "a held job's `startedAt` is not a time";
  if (!isTime(deadline)) return "a held job's `deadline` is not a time";
  if (blockedByItem !== undefined && typeof blockedByItem !== "boolean") return "a held job's `blockedByItem` is not a boolean";
  let current: HeldJobDetail["phase"];
  if (phase !== undefined) {
    if (!isObject(phase) || typeof phase["name"] !== "string" || !isTime(phase["startedAt"])) return "a held job's `phase` is not a name and a time";
    current = { name: briefOutcome(phase["name"]), startedAt: phase["startedAt"] };
  }
  const completed = completedPhases === undefined ? undefined : parsePhases(completedPhases, "a held job's `completedPhases`");
  if (typeof completed === "string") return completed;
  return {
    ...held,
    ...display,
    lane: lane as LaneName,
    state: state as HeldState,
    queuedAt,
    ...(startedAt === undefined ? {} : { startedAt }),
    deadline,
    ...(blockedByItem === undefined ? {} : { blockedByItem }),
    ...(current === undefined ? {} : { phase: current }),
    ...(completed === undefined ? {} : { completedPhases: completed }),
  };
};

/**
 * The held door's whole answer (#882), read off the wire, or the reason it
 * is not one: what the status door shows of the worker. The two processes
 * are one release, so a field missing is a refusal, not an older worker.
 */
export const parseHeldReply = (value: unknown): HeldReply | string => {
  if (!isObject(value)) return "the answer is not an object";
  const held = parseHeld(value);
  if (typeof held === "string") return held;
  const { version, startedAt, heldUntil, lanes, jobs } = value;
  if (typeof version !== "string" || version === "") return "`version` is not a non-empty string";
  if (!isTime(startedAt)) return "`startedAt` is not a time";
  if (heldUntil !== null && !isTime(heldUntil)) return "`heldUntil` is not a time or `null`";
  if (!Array.isArray(lanes)) return "`lanes` is not a list";
  const summaries: LaneSummary[] = [];
  for (const lane of lanes as unknown[]) {
    if (!isObject(lane)) return "a lane is not an object";
    const { name, label, capacity, active, paused } = lane;
    if (typeof name !== "string" || name === "" || typeof label !== "string") return "a lane's `name` or `label` is not a string";
    if (typeof capacity !== "number" || !Number.isInteger(capacity) || capacity < 0) return "a lane's `capacity` is not a whole number";
    if (typeof active !== "number" || !Number.isInteger(active) || active < 0) return "a lane's `active` is not a whole number";
    if (typeof paused !== "boolean") return "a lane's `paused` is not a boolean";
    summaries.push({ name, label, capacity, active, paused });
  }
  const details: HeldJobDetail[] = [];
  for (const [index, entry] of (jobs as unknown[]).entries()) {
    const detail = parseHeldDetail(entry as Fields, held[index] as HeldJob);
    if (typeof detail === "string") return detail;
    details.push(detail);
  }
  return { version, startedAt, heldUntil: heldUntil as string | null, lanes: summaries, jobs: details };
};

/**
 * How a job ended, as the worker tells the dispatcher (#882): `skipped` for a
 * run that ended silently by design (a gate deferring the other kind's issue
 * shape, `merge:gate` deciding to wait, a follow-ups run with nothing to
 * post), `failed` for one where a phase failed, timed out or was not run,
 * and `ok` for every other.
 */
export const JOB_OUTCOMES = ["ok", "failed", "skipped"] as const;

export type JobOutcome = (typeof JOB_OUTCOMES)[number];

/**
 * The worker's notice that a job has ended (#882), posted to the
 * dispatcher's token door beside its start, signed as a token request is:
 * what the job was, when it ran, how it ended, and its phases in brief.
 */
export interface EndedNotice {
  readonly id: string;
  readonly workflow: JobKind;
  readonly repo: string;
  readonly number: number;
  readonly title?: string;
  readonly branch?: string;
  readonly lane: LaneName;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly outcome: JobOutcome;
  readonly phases: readonly PhaseOutcome[];
  /**
   * Where the job threw rather than ending (#948), the error's message,
   * redacted and in brief as a phase's outcome is: the dispatcher says so on
   * the job's item, since no run of the job got as far as saying anything.
   */
  readonly error?: string;
}

/** An ended notice read off the wire, its phases briefed again, or the reason it is not one. */
export const parseEndedNotice = (value: unknown): EndedNotice | string => {
  if (!isObject(value)) return "the notice is not an object";
  const held = parseHeld({ jobs: [value] });
  if (typeof held === "string") return held.replace("a held job", "the notice");
  const { lane, startedAt, endedAt, outcome, phases, error } = value;
  const display = parseDisplay(value, "the notice");
  if (typeof display === "string") return display;
  if (!LANE_NAMES.some((known) => known === lane)) return "the notice's `lane` is not one of the worker's";
  if (!isTime(startedAt)) return "the notice's `startedAt` is not a time";
  if (!isTime(endedAt)) return "the notice's `endedAt` is not a time";
  if (!JOB_OUTCOMES.some((known) => known === outcome)) return `the notice's \`outcome\` is not one of ${JOB_OUTCOMES.map((o) => `\`${o}\``).join(", ")}`;
  const brief = parsePhases(phases, "the notice's `phases`");
  if (typeof brief === "string") return brief;
  if (error !== undefined && typeof error !== "string") return "the notice's `error` is not a string";
  return {
    ...(held[0] as HeldJob),
    ...display,
    lane: lane as LaneName,
    startedAt,
    endedAt,
    outcome: outcome as JobOutcome,
    phases: brief,
    ...(error === undefined ? {} : { error: briefOutcome(error) }),
  };
};
