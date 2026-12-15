import { SANDBOX, type Inputs } from "../shared/contract.js";

/**
 * What each of the service orchestrator's processes reads from its
 * environment, declared in the contract's style and read through `readInputs`
 * (`shared/env.ts`), so a missing setting stops the process at start, naming
 * every one missing. A setting is not a runner's input: no subcommand of the
 * loop reads it, so it has no row in the spec's tables. The deployment guide,
 * `docs/deploying-the-service.md`, lists each process's, and
 * `tests/service/settings.test.ts` holds that list equal to this one.
 *
 * No side effects, like `shared/contract.ts`, so the CLI can name a process's
 * settings without loading the process.
 */

const REQUIRED = { required: true } as const;

/** A setting that is optional, and empty where unset. */
const UNSET = { required: false, default: "" } as const;

/**
 * **The names a fleet default may take** (#824): every repository variable
 * the service reads (`REPOSITORY_VARIABLES` in `job.ts`) but the repository's
 * own scripts, `AGENT_SETUP` and `AGENT_VERIFY`. Held equal to that list, less
 * those two, by `tests/service/settings.test.ts`, so a release that adds a
 * repository variable adds it here, and to the deployment guide's list.
 */
export const FLEET_DEFAULTS = [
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
] as const;

export type FleetDefault = (typeof FLEET_DEFAULTS)[number];

/**
 * The repository variables that are the repository's alone, each with why,
 * which the dispatcher refuses to start holding (#824).
 */
export const REPOSITORY_ONLY = {
  AGENT_ORCHESTRATOR: "it is the repository's opt-in to the service",
  AGENT_SETUP: "it is the repository's own setup script, which only its admin sets",
  AGENT_VERIFY: "it is the repository's own verify command, which only its admin sets",
} as const;

/**
 * **The dispatcher's settings** (#456). It is the only holder of the GitHub
 * App's key, so everything it reads is about the App, the doors it opens
 * and the worker it posts to.
 *
 * - `GITHUB_APP_ID`: the App's ID, which signs as the App.
 * - `GITHUB_APP_PRIVATE_KEY_FILE`: a path to the App's private key, in PEM.
 *   A path rather than the key, so the key never sits in an environment a
 *   process listing can show.
 * - `GITHUB_WEBHOOK_SECRET`: the App's webhook secret, which a delivery is
 *   signed with.
 * - `WORKER_URL`: where a job is posted, the worker's job door.
 * - `WORKER_SECRET`: the secret the dispatcher and the worker share. A job
 *   the dispatcher posts and a token request the worker makes are each signed
 *   with it.
 * - `WEBHOOK_HOST` and `WEBHOOK_PORT`: where the webhook door listens, which
 *   whatever brings GitHub's deliveries in forwards to.
 * - `TOKEN_HOST` and `TOKEN_PORT`: where the token door listens. A door of
 *   its own, so the one exposed to the internet mints nothing.
 * - `JOB_DEADLINE_MARGIN_MINUTES`: added to a job's own time limit, its
 *   kind's (`TIME_LIMITS` in `job.ts`), for its deadline, past which no token is minted for it. It covers the phases
 *   around the runner's, and the time a job waits in the worker's queue, in
 *   its lane or behind an earlier job for its item (`lanes` in `worker.ts`).
 * - `EXTRA_OWNERS`: the accounts, comma-separated, whose installations the
 *   dispatcher serves besides the App owner's own. Empty is none, so an App
 *   installed on a stranger's account serves nothing there, even where the
 *   stranger's repository opts in.
 * - `SCAN_DISPATCH_LIMIT`: how many times a scan's job for an item's label
 *   that stays on across scans may start, at its first token request (#600), or at its ended notice where it asked for none (#948),
 *   before the scan leaves the item for a person and says so on it once (#596): a job that ends the worker's process keeps
 *   its label, and every scan would dispatch it again. At least `1`:
 *   `0` is refused at start, since it would not turn the scan off, only make
 *   it comment on every labelled item it finds. Not applied to `agent:merge`
 *   (#591), a standing decision whose gate ends with the label on.
 * - `SCAN_MERGED_WINDOW_DAYS`: how many days back the scan lists merged pull
 *   requests still carrying `agent:follow-ups`, a filing that never ran or
 *   stopped partway (#603), so one someone left the label on for months is
 *   not dispatched at every scan. At least `1`.
 * - `SCAN_INTERVAL_MINUTES`: how many minutes apart the dispatcher scans
 *   again, after its start scan (#790), so an item a reset's announcement
 *   did not reach, or found still held by its stopped job, is dispatched
 *   without a restart (#659, #660). A tick while the timer's last scan runs
 *   starts nothing. At most `1440`; `0` turns the timer off.
 * - `REDELIVERY_INTERVAL_MINUTES`: how many minutes apart the dispatcher
 *   lists the App's recent webhook deliveries and asks GitHub to send again
 *   each that failed (#774): one the door did not answer in time is
 *   otherwise lost, since GitHub tries once. It polls at start too. `0` turns
 *   the poll off.
 * - `REDELIVERY_WINDOW_MINUTES`: how many minutes back a failed delivery is
 *   redelivered; one older is left lost, so an event long past is never
 *   sent again. At least `1`.
 * - `STATE_FILE`: the path of the file the dispatcher keeps its dispatched
 *   jobs and the scan's counts in across a restart (#618,
 *   `dispatcher-state.ts`). Empty is none: both are held in memory only, and
 *   a restart forgets them. A file that cannot be written for now at start
 *   (a full disk, a read-only mount, no permission) warns, and the state is
 *   held in memory until a write succeeds (#806); any other error is refused
 *   at start. One dispatcher per file.
 * - `STATUS_HOST` and `STATUS_PORT`: where the status door listens (#883,
 *   `status-door.ts`), the dispatcher's third, read-only door, for whatever
 *   publishes it privately. `STATUS_PORT` empty is none: no third door opens.
 *   A `Host` header naming `STATUS_HOST` is one the door answers, beside
 *   loopback's and a `*.ts.net` name.
 * - **Fleet defaults** (#824): each name of `FLEET_DEFAULTS`, which a job's
 *   variable of that name takes where the repository has no such variable.
 *   Empty is none. Passed on as the repository's own would have been, so the
 *   checks that run on a repository's value run on it.
 * - `AGENT_ORCHESTRATOR`, `AGENT_SETUP` and `AGENT_VERIFY`: read only to be
 *   refused at start (`REPOSITORY_ONLY`), since each is the repository's alone.
 */
export const DISPATCHER = {
  GITHUB_APP_ID: REQUIRED,
  GITHUB_APP_PRIVATE_KEY_FILE: REQUIRED,
  GITHUB_WEBHOOK_SECRET: REQUIRED,
  WORKER_URL: REQUIRED,
  WORKER_SECRET: REQUIRED,
  WEBHOOK_HOST: { required: false, default: "127.0.0.1" },
  WEBHOOK_PORT: { required: false, default: "8790" },
  TOKEN_HOST: { required: false, default: "127.0.0.1" },
  TOKEN_PORT: { required: false, default: "8791" },
  JOB_DEADLINE_MARGIN_MINUTES: { required: false, default: "60" },
  EXTRA_OWNERS: { required: false, default: "" },
  SCAN_DISPATCH_LIMIT: { required: false, default: "2" },
  SCAN_MERGED_WINDOW_DAYS: { required: false, default: "7" },
  SCAN_INTERVAL_MINUTES: { required: false, default: "60" },
  REDELIVERY_INTERVAL_MINUTES: { required: false, default: "5" },
  REDELIVERY_WINDOW_MINUTES: { required: false, default: "30" },
  STATE_FILE: { required: false, default: "" },
  STATUS_HOST: { required: false, default: "127.0.0.1" },
  STATUS_PORT: UNSET,
  AGENT_MODEL: UNSET,
  AGENT_MODEL_REVIEW: UNSET,
  AGENT_MODEL_FIX: UNSET,
  AGENT_MODEL_UPDATE_BRANCH: UNSET,
  AGENT_MODEL_IMPLEMENT: UNSET,
  AGENT_MODEL_IMPLEMENT_PRD: UNSET,
  AGENT_EFFORT: UNSET,
  AGENT_EFFORT_REVIEW: UNSET,
  AGENT_EFFORT_FIX: UNSET,
  AGENT_EFFORT_UPDATE_BRANCH: UNSET,
  AGENT_EFFORT_IMPLEMENT: UNSET,
  AGENT_EFFORT_IMPLEMENT_PRD: UNSET,
  AGENT_PROMPT_CACHE_TTL: UNSET,
  AGENT_REVIEW_SKEPTIC: UNSET,
  AGENT_MODEL_REVIEW_SKEPTIC: UNSET,
  AGENT_EFFORT_REVIEW_SKEPTIC: UNSET,
  AGENT_REVIEW_TIMEOUT_MINUTES: UNSET,
  AGENT_TIMEOUT_MINUTES: UNSET,
  AGENT_MAX_FIX_ROUNDS: UNSET,
  AGENT_FIX_MIN_SEVERITY: UNSET,
  AGENT_ORCHESTRATOR: UNSET,
  AGENT_SETUP: UNSET,
  AGENT_VERIFY: UNSET,
} as const satisfies Inputs;

/**
 * **The worker's settings** (#457). It runs review and fix the way
 * `review.yml` and `fix.yml` do, so beside its own door it reads what their
 * agent's jobs are handed from outside the repository: the agent's token, its
 * CLI and the sandbox.
 *
 * - `WORKER_SECRET`: the secret shared with the dispatcher, the same value
 *   as its own.
 * - `DISPATCHER_TOKEN_URL`: the dispatcher's token door, ending `/token`.
 * - `CLAUDE_CODE_VERSION`: the version of the agent's CLI the worker installs
 *   into its own prefix at start. Required, so "latest" is never chosen by
 *   accident, and the host's own `claude` is never used.
 * - `CLAUDE_CODE_OAUTH_TOKEN`: the agent's model token, handed to the runner
 *   alone.
 * - `WORK_DIR`: where the CLI is installed and each run's directory is kept.
 * - `JOBS_HOST` and `JOBS_PORT`: where the job door listens, which the
 *   dispatcher's `WORKER_URL` names.
 * - The four sandbox inputs every runner declares (`SANDBOX`, spec §3),
 *   handed to the runner as they are, except that `AGENT_SANDBOX` is `bwrap`
 *   where unset: a worker runs agents on a box of its own, so running one
 *   unsandboxed is a choice made by name. The CLI's prefix goes on the front
 *   of `AGENT_SANDBOX_PATH` and into `AGENT_SANDBOX_RO_BINDS` besides. With
 *   `bwrap`, `AGENT_SANDBOX_PROXY` is required, and the worker refuses to
 *   start without it (#461).
 * - `WORKER_PROXY`: the proxy the worker's own requests, the CLI's install
 *   and its token requests, leave through, and every subcommand it starts is
 *   told to use (#460). Empty is none: each connects directly. It does not
 *   reach the sandbox, whose proxy is `AGENT_SANDBOX_PROXY`.
 * - `AGENT_LANES`: how many jobs the agent lane runs at once (#627,
 *   `lanes` in `worker.ts`), a whole number of at least `1`; anything else is
 *   refused at start. `1` where unset, one agent job at a time. The light lane
 *   stays at one. Every slot runs an agent, the repository's setup and its
 *   verify, and every slot shares the one model token, so more slots spend
 *   the plan's limits faster and add no capacity: the deployment guide's
 *   sizing note says how far a host goes.
 * - `KEEP_RUN_CHECKOUTS` (#948): `true` keeps a run's checkouts in its
 *   directory under `WORK_DIR/runs` once it has ended, for debugging;
 *   `false`, where unset, removes them, keeping its output directories, logs
 *   and summary (`workJob` in `worker.ts`). Anything else is refused at start.
 */
export const WORKER = {
  WORKER_SECRET: REQUIRED,
  DISPATCHER_TOKEN_URL: REQUIRED,
  CLAUDE_CODE_VERSION: REQUIRED,
  CLAUDE_CODE_OAUTH_TOKEN: REQUIRED,
  WORK_DIR: REQUIRED,
  JOBS_HOST: { required: false, default: "127.0.0.1" },
  JOBS_PORT: { required: false, default: "8787" },
  WORKER_PROXY: { required: false, default: "" },
  AGENT_LANES: { required: false, default: "1" },
  KEEP_RUN_CHECKOUTS: { required: false, default: "false" },
  ...SANDBOX,
  AGENT_SANDBOX: { ...SANDBOX.AGENT_SANDBOX, default: "bwrap" },
} as const satisfies Inputs;

/**
 * **The fleet check's settings** (#825): the dispatcher's own, those it
 * needs, read in the dispatcher's container, where they are already set, so
 * it serves the installations the dispatcher serves and no secret is handed
 * to it any other way.
 *
 * - `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_FILE`: the App, as the
 *   dispatcher signs as it.
 * - `EXTRA_OWNERS`: the accounts whose installations are checked besides the
 *   App owner's own, as the dispatcher serves them.
 */
export const FLEET_CHECK = {
  GITHUB_APP_ID: REQUIRED,
  GITHUB_APP_PRIVATE_KEY_FILE: REQUIRED,
  EXTRA_OWNERS: DISPATCHER.EXTRA_OWNERS,
} as const satisfies Inputs;

/**
 * **The update check's settings** (#857): where the package is released
 * from, on any host, with no token.
 *
 * - `PACKAGE_SOURCE`: the `<owner>/<repo>` whose GitHub Releases are
 *   checked, as the deploy scripts' own. Empty is the installed package's
 *   `repository` field, and where that names no github.com repository the
 *   check is refused.
 */
export const CHECK_UPDATE = {
  PACKAGE_SOURCE: UNSET,
} as const satisfies Inputs;

/**
 * Every subcommand of the service orchestrator, by its name, to its
 * settings: its two processes, the fleet check, which a person runs beside
 * the dispatcher, and the update check, which a person runs on any host,
 * the two of them ending with an exit code.
 */
export const SERVICE = {
  "check-update": { settings: CHECK_UPDATE },
  dispatcher: { settings: DISPATCHER },
  "fleet-check": { settings: FLEET_CHECK },
  worker: { settings: WORKER },
} as const satisfies Readonly<Record<string, { readonly settings: Inputs }>>;

export type ServiceProcess = keyof typeof SERVICE;
