import * as fs from "node:fs";
import * as path from "node:path";

import { commonWriters, safeGh } from "../shared/common.js";
import { PACKAGE_NAME } from "../shared/manifest.js";
import {
  FIX_LABEL,
  FOLLOW_UPS_LABEL,
  MERGE_LABEL,
  ORCHESTRATOR_VARIABLE,
  SERVICE_ORCHESTRATOR,
} from "../shared/record.js";
import { SERVICE_LABEL_SPECS, SERVICE_LABELS } from "../service/dispatcher.js";
import {
  passesSecret,
  readInstalledCallers,
  REFERENCE_CALLER_FILES,
  repoSlug,
  selfCheckFor,
  selfCheckMatches,
  type InstalledCaller,
} from "./callers.js";
import { labelCommand, labelDeleteCommand, labelSpecsFor } from "./init.js";
import { RETIRED_LABELS, sameLabelName, TRIGGER_LABELS, type LabelSpec } from "../shared/loop-labels.js";
import {
  asVisibility,
  policyBody,
  policyCommand,
  POLICY_SETTINGS,
  readPolicies,
  triggeredFiles,
  unallowedFiles,
  unreadable,
  type ActionsPolicy,
} from "./policies.js";
import type { CliIo } from "../cli.js";

/**
 * The preflight: every check here is for a failure that announces itself as
 * something else, and `docs/ADOPTING.md` §0's table is the list of them, check
 * by check. None of them errors on its own, which
 * is the whole reason to look for them on purpose — a missing `packages: read`
 * reads as a bad token, a missing `AGENT_PAT` reads as a working loop, and a
 * `self-check` that names a check run the job does not produce reads as a slow CI.
 *
 * Two halves, deliberately separated:
 *
 * - **`gatherFacts`** asks GitHub the questions a checkout cannot answer — which
 *   secrets are set, whether Actions may open pull requests, what the default
 *   `GITHUB_TOKEN` grants a job that asks for nothing, which labels exist, which Actions policies apply,
 *   what the fix-round budget, time limit, orchestrator and setup variables hold, and what this package's latest release is. Every one of them can come back
 *   unreadable (no `gh`, no auth, no admin), and an unreadable answer is
 *   reported as unknown rather than folded into a pass.
 * - **`diagnose`** rules on the callers and those facts and nothing else. It is
 *   pure for the reason `shared/pins.ts` is: the policy is the part worth
 *   holding still, and a diagnosis that can only be exercised against a live
 *   repository is one whose failures nobody has ever seen.
 */

/**
 * `note` is neither: a thing `doctor` reports because an adopter asked a
 * question it can answer, such as whether an optional check is on. It never
 * changes the exit code and is not counted among the things to know.
 */
export type Severity = "error" | "warning" | "note";

export interface Finding {
  readonly severity: Severity;
  /** Short, stable, and the thing to grep a run's log for. */
  readonly check: string;
  readonly problem: string;
  /** What to do about it. A finding with no fix is a complaint. */
  readonly fix: string;
}

/**
 * What `gh` answered. Every field is optional in the strongest sense — an
 * `undefined` means *not known*, never *not there*, and the two must not
 * collapse: "no secrets are set" and "you are not an admin of this repository"
 * lead to opposite actions.
 */
export interface RepoFacts {
  /**
   * Every Actions secret a workflow here can read: this repository's own, and
   * the organization secrets shared with it. Two endpoints, one answer —
   * `repos/{owner}/{repo}/actions/secrets` is the repository's alone, and an
   * organization that holds one Claude token and one bot PAT centrally answers
   * it with nothing at all.
   *
   * The loop's App's ID and key are read from the same two lists (#321): an
   * organization that sets them once for every repository holds them in the
   * second, and the identity rulings ask this list, never a third read.
   */
  readonly secrets: readonly string[] | undefined;
  /** Settings → Actions → General → Allow GitHub Actions to create … pull requests. */
  readonly canCreatePullRequests: boolean | undefined;
  /**
   * Settings → Actions → General → Workflow permissions: what a job that
   * declares no `permissions:` block anywhere actually runs with. `"write"` is
   * the permissive default — every scope, write — and `"read"` the restricted
   * one, worded on that page as "read repository contents and packages
   * permissions", which is the whole of it.
   */
  readonly defaultWorkflowPermissions: "read" | "write" | undefined;
  readonly labels: readonly string[] | undefined;
  /**
   * Ruled on by no grant since #146: the elevation refusal fires wherever the
   * repository sits, so the one severity that turned on this (a public
   * repository being served the check-runs API without `checks: read`) has no
   * basis. The grant scenarios in `tests/agent-cli.test.ts` set both spellings
   * and insist the verdict is identical.
   *
   * It decides one thing again since #219: GitHub's default rule blocks
   * `pull_request_target` on a **public** repository with no event policy
   * allowing it, and leaves a private or internal one alone.
   */
  readonly visibility: "public" | "private" | undefined;
  /**
   * Every Actions policy that applies here, this repository's own and its
   * parents'. `undefined` where the list could not be read, which is never "no
   * policy": the first is a thing to check and the second an error. An entry is
   * `undefined` where that one policy could not be read, on the same terms.
   */
  readonly actionsPolicies: readonly (ActionsPolicy | undefined)[] | undefined;
  /** This package's tags, newest first — what a pin is measured against. */
  readonly releases: readonly string[] | undefined;
  /**
   * The fix-round budget variable, `AGENT_MAX_FIX_ROUNDS` (#204): its value,
   * `null` where it is set nowhere a workflow here can read it, and `undefined`
   * where that could not be known. Three states, because "unset" is the
   * default budget of 3 and "unreadable" is no budget anybody knows.
   */
  readonly maxFixRounds: string | null | undefined;
  /**
   * The fix threshold variable, `AGENT_FIX_MIN_SEVERITY` (#616), on the same
   * three states: its value, `null` where it is set nowhere (the default of
   * `medium`), and `undefined` where that could not be known.
   */
  readonly fixMinSeverity: string | null | undefined;
  /**
   * The time limit variables (#220), keyed by name: each one's value, or `null`
   * where it is set nowhere. `undefined` as a whole where the variables could
   * not be listed; they are read from the same lists, so they are known or
   * unknown together.
   */
  readonly timeoutMinutes: Readonly<Record<string, string | null | undefined>> | undefined;
  /**
   * The orchestrator variable, `AGENT_ORCHESTRATOR` (#455): its value, `null`
   * where it is set nowhere, which is the Actions orchestrator, and `undefined`
   * where that could not be known, which is neither orchestrator.
   */
  readonly orchestrator: string | null | undefined;
  /**
   * The repository's setup on the service, `AGENT_SETUP` (#525): its value,
   * `null` where it is set nowhere, and `undefined` where that could not be
   * known. Ruled on only where the service orchestrator serves the repository.
   */
  readonly agentSetup: string | null | undefined;
  /**
   * The domain model's files at the checkout's root (#611, #959), read from
   * the checkout rather than asked of `gh`: whether `GLOSSARY.md` is there,
   * and `GLOSSARY-MAP.md`, and what `CONTEXT.md`, the old name, is.
   * `undefined` where the root could not be listed, which is never "neither".
   */
  readonly domainModel: DomainModel | undefined;
}

/** What `gatherFacts` found of the domain model at a checkout's root. */
export interface DomainModel {
  /** Whether {@link GLOSSARY_FILE} is there. */
  readonly glossary: boolean;
  /** Whether {@link GLOSSARY_MAP_FILE} is there. */
  readonly glossaryMap: boolean;
  /**
   * What {@link CONTEXT_FILE} is: not there, a symbolic link that resolves to
   * {@link GLOSSARY_FILE} (the cutover's bridge, which reads as the same file),
   * or anything else there, a separate file.
   */
  readonly context: "none" | "link" | "file";
}

/** The file every runner prompt reads the domain model from, by this name and no other (#959), as upstream's skills do. */
export const GLOSSARY_FILE = "GLOSSARY.md";

/** Upstream's map of several glossaries, which the loop does not read. */
export const GLOSSARY_MAP_FILE = "GLOSSARY-MAP.md";

/** The domain model's old name, which nothing in the loop reads since #959. */
export const CONTEXT_FILE = "CONTEXT.md";

/** The repository variable the service reads the repository's setup from. */
export const SETUP_VARIABLE = "AGENT_SETUP";

/** The repository variable the review reads its fix-round budget from (#201). */
export const FIX_ROUNDS_VARIABLE = "AGENT_MAX_FIX_ROUNDS";

/** The repository variable the review reads its fix threshold from (#616). */
export const FIX_MIN_SEVERITY_VARIABLE = "AGENT_FIX_MIN_SEVERITY";

/**
 * The values `review:gate` takes for it, and the one it reads where it is set
 * nowhere: a second copy of the gate's, held equal to it by a test.
 */
export const FIX_MIN_SEVERITIES = ["low", "medium", "high"] as const;
export const DEFAULT_FIX_MIN_SEVERITY = "medium";

/**
 * The budget the review applies where the variable is set nowhere. A second
 * copy of the review's own `${MAX_FIX_ROUNDS:-3}`, held equal to it by a test.
 */
export const DEFAULT_FIX_ROUNDS = 3;

/** The test the review's budget step applies to the variable, and no looser. */
const COUNT = /^[0-9]+$/;

/**
 * The repository variables a job's time limit is read from (#220), the
 * workflows whose jobs read each, and the default where it is unset: a second
 * copy of each workflow's own, held equal to it by a test.
 */
export const TIMEOUT_VARIABLES = [
  {
    name: "AGENT_TIMEOUT_MINUTES",
    workflows: ["implement", "implement-prd", "fix", "update-branch"],
    defaultMinutes: 30,
    // Read straight into `timeout-minutes`, where a value GitHub cannot read as
    // a number fails the job before its first step.
    consequence:
      "the four jobs that write code read it straight into their `timeout-minutes`, so every one " +
      "of them fails before its first step: no comment, and the label left on",
    meaning: "the minutes an implement, fix or update-branch run may take",
  },
  {
    name: "AGENT_REVIEW_TIMEOUT_MINUTES",
    workflows: ["review"],
    defaultMinutes: 5,
    consequence: "every review refuses to start, naming it",
    meaning: "the minutes a review may take beyond its 15-minute CI wait",
  },
] as const;

/**
 * The test a time limit is held to: a positive integer, and written as JSON
 * writes one, since the agent jobs read it through `fromJSON`, which refuses a
 * leading zero.
 */
const MINUTES = /^[1-9][0-9]*$/;

/**
 * The reusable halves that declare **no secrets at all**, and so have no wire
 * for a caller to get wrong.
 *
 * `diagnose` rules on a fixed list and reads nothing out of `examples/callers/`,
 * so a release that changes the *shape* of a caller is a release that teaches
 * this file about it in the same commit (`CONTEXT.md`). `follow-ups` (#50) is
 * the first such shape: it runs no model, so it takes no
 * `CLAUDE_CODE_OAUTH_TOKEN`, and it creates its issues with the workflow token,
 * so it takes no `AGENT_PAT` either — the loop PAT is optional everywhere, and a
 * filing step that depended on it would file nothing at all on a repository
 * without one.
 *
 * Without this entry the wiring check below would tell an adopter to add a
 * secret the called workflow does not declare, which GitHub refuses outright:
 * a fix that breaks a working loop, which is the one thing a preflight must
 * never produce.
 */
const SECRETLESS_WORKFLOWS: ReadonlySet<string> = new Set(["follow-ups"]);

/**
 * The loop's GitHub App (PRD #314): its ID and its private key, two secrets a
 * caller that writes passes on beside `AGENT_PAT`. The loop's token resolver
 * mints with the App only where both reach it, and otherwise falls back to the
 * PAT, so half of either is no App at all.
 */
export const APP_SECRETS = ["AGENT_APP_ID", "AGENT_APP_PRIVATE_KEY"] as const;

/** An exact release tag, or a full commit SHA. Nothing that can move. */
const TAG = /^v?\d+\.\d+\.\d+$/;
const SHA = /^[0-9a-f]{40}$/;

/**
 * The first release whose reusables skip every job where `AGENT_ORCHESTRATOR`
 * is `service` (#459). A caller pinned before it calls a reusable with no such
 * guard, so it runs on Actions beside the service. Held to the repository's
 * own history by `tests/agent-cli.test.ts`: every reusable carries the guard
 * at this release, and some reusable lacks it at the one before.
 */
export const SERVICE_GUARD_RELEASE = "v0.8.3";

const semver = (tag: string): readonly number[] =>
  (/^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1) ?? ["0", "0", "0"]).map(Number);

const compareVersions = (a: string, b: string): number => {
  const [left, right] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i += 1) {
    const difference = (right[i] ?? 0) - (left[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};

/**
 * Which permission each reusable half needs from its caller, and what that
 * scope buys — which is the part no YAML states.
 *
 * Every row is a cell of a table written twice already, and this is the third
 * copy: the reusable half's own `permissions:` is the **ceiling** — the
 * authoritative statement of what that job spends — and the reference caller's
 * block is the **grant**, held equal to the ceiling in `tests/workflows.test.ts`
 * because a called workflow can only downgrade the token it is handed. A third
 * copy has to exist, because only `dist` ships and a preflight cannot read
 * `examples/callers/` out of a tarball it is not in; what keeps it from drifting
 * is `tests/agent-cli.test.ts`, which derives this table from those ceilings and
 * fails by name when any of the three disagree.
 *
 * So the column worth reading here is `why`, and a row is therefore one `why`
 * rather than one scope. `pull-requests: write` is two rows because
 * `follow-ups` spends it on a pull request that is already closed, where none of
 * the transition-step account the other five get is true; a single row covering
 * both would be an explanation that is wrong wherever it is not the one the
 * reader needs.
 *
 * **There is no severity column, and its absence is a finding rather than a
 * simplification.** Until #146 every row carried one: how its absence presented
 * — a 403 on the call the scope is spent on, softened to a warning where a
 * public repository was served that call anyway, or where no call was known to
 * need the scope at all. Every one of those accounts described the unsplit
 * shape, where the grant and the job were one file and a short grant cost the
 * call. Split, the caller's block is the ceiling for every job it calls and
 * GitHub refuses an elevation by refusing the **workflow file**: the run is a
 * `startup_failure` before any job starts, and the step the scope is spent on is
 * never reached. Probed on a real token across four scopes, both a missing line
 * and an explicit `none`, and a caller with no block at all against a restricted
 * default — every one refused at startup, none of them reaching a step.
 *
 * So every missing grant is an **error**, for a reason that belongs to the call
 * chain rather than to the scope: no row can argue itself down to a warning, and
 * the sentence saying why is written once, in `diagnose`, rather than eleven
 * times here.
 *
 * For four releases this list held two of the nine rows, and the seven it
 * skipped failed the same way the two it caught did: a caller that looked
 * complete, and a failure naming neither the scope nor the file — a 403 reading
 * `Resource not accessible by integration` then, on a step whose own name was
 * about labels or about a push (#45); a run with no job log in it now. The
 * refusal does name both, in an annotation on a run page nobody is watching
 * until they wonder why a label did nothing.
 */
export const REQUIRED_PERMISSIONS: readonly {
  readonly permission: string;
  readonly value: string;
  readonly workflows: readonly string[] | "all";
  readonly why: string;
}[] = [
  {
    permission: "packages",
    value: "read",
    workflows: "all",
    why:
      "the runner is installed from GitHub Packages, which has no anonymous install even for a " +
      "public package, so every job in the loop spends this one before it does anything else. It " +
      "is the only row that is not about what its workflow does",
  },
  {
    permission: "pull-requests",
    value: "write",
    workflows: ["review", "fix", "update-branch", "implement", "implement-prd"],
    why:
      "on `review`, `fix` and `update-branch` it is the label transition, `gh pr edit`, that " +
      "hands the pull request to the next workflow in the loop. The two implement halves " +
      "transition an *issue* and spend this scope on the pull request they open and mark ready, " +
      "and on `implement`'s preflight `gh pr list`. Required whether or not `AGENT_PAT` is set: " +
      "the PAT decides which token some of those calls use, not whether the job is allowed to " +
      "make them (`docs/ADOPTING.md` §4)",
  },
  {
    permission: "pull-requests",
    value: "write",
    workflows: ["follow-ups"],
    why:
      "this job transitions no label and checks nothing out, so the account in the row above is " +
      "not what happens here. It reads the marker and the reviews off a pull request that is " +
      "already merged and closed, and spends the write on the two calls that end the run: the " +
      "report saying what was filed, and the removal of the `agent:follow-ups` marker that " +
      "carries the state, which therefore stays and makes a retry a label removed and added by " +
      "hand. The failure comment this workflow would post to say so is a `gh pr comment` too",
  },
  {
    permission: "contents",
    value: "write",
    workflows: ["implement", "implement-prd", "fix", "update-branch"],
    why:
      "the branch this job produces is committed and pushed, and the whole agent pass is spent " +
      "before the push. Required whether or not `AGENT_PAT` is set: the checkout pushes under " +
      "the PAT where there is one, so the PAT decides which token pushes rather than whether " +
      "the job may (`docs/ADOPTING.md` §4)",
  },
  {
    permission: "issues",
    value: "write",
    workflows: ["implement", "implement-prd"],
    why:
      "the issue's labels are transitioned from this job (`agent:blocked` cleared above the " +
      "checkout, the trigger label taken off when it ends, and the `agent:blocked` and reason it " +
      "leaves when it stops), its outcome is " +
      "commented on the issue, and the PRD chain closes the sub-issue it finished in order to " +
      "advance",
  },
  {
    permission: "issues",
    value: "write",
    workflows: ["follow-ups"],
    why:
      "this is the grant the workflow exists for: it files the review's recorded out-of-scope " +
      "findings as issues, with the workflow token rather than the PAT. It spends the grant on " +
      "creating them, and since #606 on one comment per finding an open stub from another pull " +
      "request already records by file and title, carrying the whole finding rather than filing " +
      "it twice; a match on the file alone still files, linking the other from the new stub, as " +
      "since #82. " +
      "Nothing here is waited on either: the whole run happens after a merge, and what would " +
      "report a problem with it is a comment on a pull request that is already closed",
  },
  {
    permission: "issues",
    value: "read",
    workflows: ["review", "fix"],
    why:
      "the review reads the linked issue, its comments and a PRD's sub-issues: the spec and " +
      "acceptance criteria it rules on, and the PRD branch the progress table and a fix round's " +
      "slice are read off. A **public** repository serves those reads without the scope, so a " +
      "caller installed before #348 looks complete; on a private one every review ran with no " +
      "criteria and the PRD progress table went stale, with nothing worse than a warning. The " +
      "jobs declare it now, so the caller's half is required on a public repository too",
  },
  {
    permission: "checks",
    value: "read",
    workflows: ["review"],
    why:
      "the CI wait polls the check-runs API, which a **public** repository serves without the " +
      "scope. That is why the grant was missing from v0.1.0 through v0.1.4 and why it still reads " +
      "as optional there; the review job declares it, so the caller's half is not optional on a " +
      "public repository either and your repository's visibility decides nothing about this " +
      "finding (#146)",
  },
  {
    permission: "actions",
    value: "read",
    workflows: ["review"],
    why:
      "the CI wait reads the commit's workflow runs, which is the only place a CI run that is " +
      "queued or waiting for approval shows: it has created no check run yet. Newer than every " +
      "other grant on this caller (#221), so a caller installed before that release looks " +
      "complete, and a push made with `GITHUB_TOKEN` starts exactly such a run",
  },
  {
    permission: "statuses",
    value: "write",
    workflows: ["review"],
    why:
      "the review's verdict — what to do about it next — is posted as an `agent-review` commit " +
      "status on the reviewed commit, and a status is its own scope rather than part of " +
      "`pull-requests: write`. The step that posts it warns rather than failing, on the grounds " +
      "that a posted review is worth more than the line summarising it — so where the token is " +
      "short for some other reason the loop looks like one whose verdicts are switched off, and " +
      "nothing on the pull request says otherwise",
  },
  {
    permission: "statuses",
    value: "write",
    workflows: ["update-branch"],
    why:
      "a clean refresh copies the review's verdict from the old head on to the merge commit it " +
      "creates, because a commit status belongs to a commit and the new one carries none until " +
      "something posts it. That copy is what stops every refresh of a reviewed pull request " +
      "quietly costing a review round, and the step makes it a warning rather than a failure " +
      "because the merge is pushed by the time it runs",
  },
  {
    permission: "statuses",
    value: "read",
    workflows: ["implement-prd"],
    why:
      "the approval gate reads the `agent-review` verdict on the PRD PR's head before a run " +
      "builds the next slice, and a status is its own scope rather than part of `contents` or " +
      "`pull-requests`. A job short of it cannot tell an approved slice from a parked one, so " +
      "the chain stops at the first slice it is asked to move on from (#199)",
  },
  {
    permission: "contents",
    value: "write",
    workflows: ["review"],
    why:
      "the review's posting job resolves the threads the review closed before it posts the " +
      "review, and GitHub refuses `resolveReviewThread` to a token without it (#133). Only that " +
      "job spends the write: it checks nothing out and runs no agent, and the review job narrows " +
      "every grant back to `read`, so a review still cannot touch the branch. Newer than every " +
      "other grant on this caller, so a caller installed before that release holds " +
      "`contents: read` and looks complete",
  },
  {
    permission: "pull-requests",
    value: "write",
    workflows: ["merge"],
    why:
      "the gate's comments (a refusal, a disarm naming who armed the pull request, a red or a " +
      "behind head said once) and every removal of `agent:merge` are made with the workflow " +
      "token. The squash-merge is not: it is made with the loop's token, the App's or " +
      "`AGENT_PAT`'s, which is why this caller grants no `contents: write`",
  },
  {
    permission: "checks",
    value: "read",
    workflows: ["merge"],
    why:
      "the gate reads the head's check runs to decide whether every required check is green, " +
      "and waits while one is pending. A **public** repository serves those reads without the " +
      "scope, so a caller without it looks complete; the job declares it, so it is refused " +
      "before any job starts on either visibility",
  },
  {
    permission: "statuses",
    value: "read",
    workflows: ["merge"],
    why:
      "the gate reads the head's commit statuses: the `agent-merge` arm, the newest " +
      "`agent-review` verdict and any required status context. The arm is posted with the " +
      "loop's token and never with this one, so the grant is a read: a status this token could " +
      "post would be one any workflow in the pull request's branch could post too",
  },
  {
    permission: "contents",
    value: "read",
    workflows: ["merge"],
    why:
      "nothing is checked out and nothing is written to the branch: the gate reads whether the " +
      "head is current with its base, and the squash-merge is the loop token's. It is the level " +
      "the job declares, and leaving the line out sets `contents: none`, which is refused like " +
      "any other shortfall",
  },
  {
    permission: "contents",
    value: "read",
    workflows: ["follow-ups"],
    why:
      "nothing in this job reads the repository and nothing is checked out, so this grant buys " +
      "no call — it is the level the job declares, and that is the whole of why it is needed. A " +
      "`permissions:` block replaces the token rather than adding to it, so leaving the line out " +
      "sets `contents: none`, which is less than `read` and is refused like any other shortfall " +
      "(#146, probed)",
  },
];

/**
 * `permissions: write-all` and `read-all` are a *string* where the block is
 * usually a map, and `callersIn` reports them under `*`. Granted is granted —
 * telling someone to add `packages: read` to a job that already holds every
 * read scope is a wrong diagnosis, which is the one thing a preflight cannot
 * afford to produce.
 */
const missingPermission = (
  caller: InstalledCaller,
  permission: string,
  value: string,
): boolean => {
  const all = caller.permissions["*"];
  if (all === "write-all" || (all === "read-all" && value === "read")) return false;

  const held = caller.permissions[permission];
  return held !== value && held !== "write";
};

/**
 * What a shortfall costs, in the words of the thing that does it — and the
 * reason every grant above is an error rather than a judgement per scope.
 *
 * Where an adopter finds it matters as much as what it says. `gh run view`
 * prints only *This run likely failed because of a workflow file issue*, naming
 * neither the scope nor the file; the annotation on the run page names both.
 * Recorded from a real refusal (#146), which is also why this does not quote the
 * message: the annotation names the **called** job, which this table does not
 * know, and a quote with the wrong job id in it is worse than a paraphrase.
 *
 * It is appended to two findings with different subjects, so it names the short
 * scope by description rather than as "this scope". A grant finding has just
 * named one; the no-`permissions:`-block finding has just named the two the
 * restricted default *does* grant, and "this scope" there points an adopter at
 * `contents` or `packages` when the annotation will name whichever one the job
 * declares and they do not hold.
 */
const REFUSED =
  `A called job cannot hold more than its caller granted, and GitHub refuses the elevation rather ` +
  `than trimming it: this fails the whole run before any job starts, as an *Invalid workflow file* ` +
  `annotation on the run page naming the scope that is short — which \`gh run view\` reports only ` +
  `as a workflow file issue, and which no job log records at all.`;

/** A caller with no block of its own, under a top-level `permissions: {}`. */
const inheritsNothing = (caller: InstalledCaller): boolean =>
  caller.permissionsFrom === "workflow" && Object.keys(caller.permissions).length === 0;

/**
 * Rule on the installed callers and the facts. Pure: everything it needs has
 * already been read, and everything it cannot know arrives as `undefined`.
 */
export const diagnose = (
  callers: readonly InstalledCaller[],
  facts: RepoFacts,
  packageName: string = PACKAGE_NAME,
): readonly Finding[] => [
  ...diagnoseOrchestrated(callers, facts, packageName),
  // Ruled the same for either orchestrator: the prompts read the file whoever runs them.
  ...domainModelFindings(facts.domainModel),
];

const diagnoseOrchestrated = (
  callers: readonly InstalledCaller[],
  facts: RepoFacts,
  packageName: string,
): readonly Finding[] => {
  // The service orchestrator (#455) is ruled on by checks of its own, and
  // none of what follows applies to it: every job of every reusable skips.
  if (facts.orchestrator === SERVICE_ORCHESTRATOR) return diagnoseService(callers, facts, packageName);

  const findings: Finding[] = [];
  const add = (finding: Finding): void => {
    findings.push(finding);
  };

  // Any other value is Actions in effect, since the reusables skip only on
  // `service`, and the service refuses the repository: the typo an adopter
  // meant as an opt-in, falling back to the orchestrator they already had.
  if (typeof facts.orchestrator === "string") {
    add({
      severity: "error",
      check: "orchestrator",
      problem:
        `The repository variable \`${ORCHESTRATOR_VARIABLE}\` is \`${facts.orchestrator}\`, which names ` +
        `no orchestrator: unset is GitHub Actions, and \`${SERVICE_ORCHESTRATOR}\` the service ` +
        `orchestrator. The Actions reusables run on any value but \`${SERVICE_ORCHESTRATOR}\` and the ` +
        `service refuses the repository, so Actions serves it, and this report checks it as an ` +
        `Actions one.`,
      fix:
        `Set it to \`${SERVICE_ORCHESTRATOR}\` to have the service orchestrator serve this repository, ` +
        `or delete it for GitHub Actions.`,
    });
  } else if (facts.orchestrator === undefined) {
    add({
      severity: "warning",
      check: "orchestrator",
      problem:
        `Could not read the repository variable \`${ORCHESTRATOR_VARIABLE}\`, so nothing here knows ` +
        `which orchestrator serves this repository. This report checks it as a GitHub Actions one; ` +
        `where the variable is \`${SERVICE_ORCHESTRATOR}\`, every Actions job skips and the service ` +
        `orchestrator's checks are the ones that apply.`,
      fix: `Check the variable by hand, under Settings → Secrets and variables → Actions → Variables; reading it needs admin.`,
    });
  }

  if (callers.length === 0) {
    return [
      ...findings,
      {
        severity: "error",
        check: "callers",
        problem: `No workflow under .github/workflows calls ${repoSlug(packageName)}.`,
        fix:
          `Run \`init\` to copy the reference callers in, then re-run this.` +
          (facts.orchestrator === undefined
            ? ` Where the service orchestrator serves this repository, there is nothing to install.`
            : ``),
      },
    ];
  }

  // The caller layout (#225). Two are supported, the merged one (one caller
  // file per side) and the six-file one (a file per caller), and so is any
  // subset of either: a caller left out, `follow-ups` most of all, is declined
  // rather than missing, and raises nothing here or anywhere below.
  //
  // The one shape that does harm is a reusable workflow called by more than
  // one caller, in one file or across several, which is what copying the
  // merged files in beside the six leaves. Nothing refuses it: every event
  // that starts the workflow starts it once per caller, and each run does the
  // whole job.
  const where = (caller: InstalledCaller): string => `${caller.file}'s \`${caller.jobId}\` job`;
  const byWorkflow = new Map<string, InstalledCaller[]>();
  for (const caller of callers) {
    byWorkflow.set(caller.workflow, [...(byWorkflow.get(caller.workflow) ?? []), caller]);
  }
  for (const [workflow, calling] of byWorkflow) {
    if (calling.length < 2) continue;
    add({
      severity: "error",
      check: "duplicate caller",
      problem:
        `\`${workflow}.yml\` is called by ${calling.length} callers: ` +
        `${calling.map(where).join(" and ")}. Every event that starts it starts it once per ` +
        `caller, so each label it acts on gets ${calling.length} runs of it on the same issue or ` +
        `pull request, each doing the whole job.`,
      fix:
        `Keep one of those jobs and delete the rest, with the file of any that holds nothing else.`,
    });
  }

  // The six-file layout works, so it is a note: one caller file per side is
  // what one label starting one run instead of four (or two) takes. A side
  // with a duplicate is left to that error, whose fix is the one that matters.
  // Ruled per side, by the reference file that holds each caller, so a
  // workflow this was not taught about is no side's.
  const SIDES: Readonly<Record<string, string>> = { "pr.yml": "a pull request", "issue.yml": "an issue" };
  for (const [reference, target] of Object.entries(SIDES)) {
    const side = callers.filter((caller) => REFERENCE_CALLER_FILES[caller.workflow] === reference);
    if (side.some((caller) => (byWorkflow.get(caller.workflow)?.length ?? 0) > 1)) continue;
    const files = [...new Set(side.map((caller) => caller.file))];
    if (files.length < 2) continue;
    add({
      severity: "note",
      check: "caller layout",
      problem:
        `The callers that run on ${target} are spread over ${files.length} files (` +
        `${files.join(", ")}), so every label on ${target} starts ${files.length} caller runs, ` +
        `most of which only skip. Nothing is broken.`,
      fix:
        `It is optional. To have one label start one run, move those jobs into one file, as ` +
        `examples/callers/${reference} holds them, delete the files they came from, and re-run ` +
        `\`init\`` +
        (reference === "pr.yml" ? `, which moves the \`pull_request_target\` policy it wrote to the new file` : ``) +
        `. A caller you declined stays declined: leave its job out of the merged file.`,
    });
  }

  const hasPat = facts.secrets?.includes("AGENT_PAT");
  // Which identity the loop writes as (#321): the App where both its secrets
  // are set, else the PAT. `undefined` wherever the secrets could not be read,
  // never folded into either answer.
  const hasApp =
    facts.secrets === undefined ? undefined : APP_SECRETS.every((name) => facts.secrets?.includes(name));
  const hasWriter = facts.secrets === undefined ? undefined : hasApp === true || hasPat === true;
  const passesApp = (caller: InstalledCaller): boolean =>
    APP_SECRETS.every((name) => passesSecret(caller, name));

  for (const { permission, value, workflows, why } of REQUIRED_PERMISSIONS) {
    for (const caller of callers) {
      if (workflows !== "all" && !workflows.includes(caller.workflow)) continue;
      // A job with no `permissions:` block anywhere holds whatever the
      // repository's default token holds, which is a different question with a
      // different answer and a different fix — ruled on once below rather than
      // per scope. Reading it as "grants nothing" is how a working loop gets
      // told to add a line it does not need: **both** defaults grant
      // `packages: read`, and a job-level block naming only that would replace
      // the inherited token and drop everything else it holds.
      if (caller.permissionsFrom === "none") continue;
      // Nor one that inherits a top-level block granting nothing, which is
      // what a caller file holding several callers declares (#225): told to
      // add each scope up there, an adopter grants it to every caller in the
      // file. Ruled on once below, with the block as the fix.
      if (inheritsNothing(caller)) continue;
      if (!missingPermission(caller, permission, value)) continue;

      // A grant can be short in two ways, and they do not take the same
      // sentence. An **absent** line is added. A line that is present at a
      // weaker value is *changed*: told to add one it already has, an adopter
      // ends up with two `contents:` keys in one block, which GitHub's workflow
      // parser refuses outright — a `startup_failure` with no job log, which is
      // the state this row exists to prevent rather than to cause.
      //
      // Not hypothetical, and the reason the distinction arrived with #133:
      // `contents: write` on a review caller is the first row here whose
      // failure is a wrong value rather than a missing line, and every caller
      // installed before it has `contents: read` written out.
      //
      // A blanket `write-all` / `read-all` is a string rather than a map, so it
      // names no scope and lands on the *absent* arm. That wording is no better
      // there than it was before, and no worse; what such a caller needs is the
      // block rewritten as a map, which is not this row's to say.
      const held = caller.permissions[permission];
      const block =
        caller.permissionsFrom === "workflow"
          ? "the workflow's top-level `permissions:` block"
          : "that job's `permissions:` block";
      // Said on both arms where it applies: a job that inherits and is told to
      // edit "its own" block would be told to create one, replacing the
      // top-level block and losing every grant in it.
      const inherited =
        caller.permissionsFrom === "workflow"
          ? ` The \`${caller.jobId}\` job declares none of its own, and a job-level block replaces the top-level one rather than adding to it.`
          : ``;
      add({
        // Every one of them, wherever the repository sits and whatever else is
        // configured. A called workflow can only *downgrade* the token it is
        // handed, and GitHub does not trim the job to fit what it was handed:
        // it refuses the elevation by refusing the workflow file, so the run is
        // a `startup_failure` and the step the scope is spent on never happens
        // (#146). There is no scope for which that is a warning.
        severity: "error",
        check: `${permission}: ${value}`,
        problem:
          (held === undefined
            ? `${caller.file} grants the \`${caller.jobId}\` job no \`${permission}: ${value}\` — ${why}.`
            : `${caller.file} grants the \`${caller.jobId}\` job \`${permission}: ${held}\` where it needs \`${permission}: ${value}\` — ${why}.`) +
          // Said on every one of them rather than carried per row: it is one
          // statement about the call chain, and eleven copies of it in the
          // table above would be eleven places for it to go stale.
          ` ${REFUSED}`,
        fix:
          held === undefined
            ? `Add \`${permission}: ${value}\` to ${block}.${inherited}`
            : `Change \`${permission}: ${held}\` to \`${permission}: ${value}\` in ${block} — the line is already there, and a second \`${permission}:\` key in one block is a workflow GitHub refuses to parse.${inherited}`,
      });
    }
  }

  // The callers that write no `permissions:` block at all — neither on the job
  // nor above `jobs:` — and so run with the repository's default `GITHUB_TOKEN`.
  //
  // Which of the two defaults is set decides everything here, and it is why the
  // scope rows above skip these callers rather than reporting each grant
  // missing. The permissive default is every scope at write, so it under-grants
  // nothing and there is genuinely nothing to say. The restricted one is
  // `contents` and `packages` read, which is less than every job in this loop
  // declares — and #146's third case settled what that costs: the default token
  // is the ceiling like any other, so the run is refused at startup rather than
  // running on what the default holds.
  //
  // One finding about the block, not a list of scopes, because the fix is the
  // whole block either way: a job-level one replaces the inherited token rather
  // than adding to it, so naming a single scope is how an adopter loses the rest.
  // A job in a caller file whose top-level block grants nothing, and which
  // declares none of its own: the shape a caller file holding several callers
  // takes (#225) once one of its jobs has lost its block. It runs with no scope
  // at all, whatever the repository's default, so it is refused like any other
  // short grant. The fix is the job's own block, never the top-level one, which
  // would hand the scopes to every caller in the file.
  for (const caller of callers) {
    if (!inheritsNothing(caller)) continue;
    add({
      severity: "error",
      check: "permissions block",
      problem:
        `${caller.file} declares no \`permissions:\` block on the \`${caller.jobId}\` job, and the ` +
        `one above \`jobs:\` grants nothing, so the job runs with no scope at all: less than the ` +
        `job this caller calls declares. ${REFUSED}`,
      fix:
        `Give the job its own \`permissions:\` block naming every scope it needs: copy the whole ` +
        `one, the \`${caller.workflow}\` job's in ` +
        `examples/callers/${REFERENCE_CALLER_FILES[caller.workflow] ?? ""}. Not above \`jobs:\`, where ` +
        `a grant is every caller's in the file.`,
    });
  }

  for (const caller of callers) {
    if (caller.permissionsFrom !== "none") continue;
    if (facts.defaultWorkflowPermissions === "write") continue;

    // Unreadable is a warning rather than an error, and it is the one fact
    // here that still changes a severity: erring the other way would exit 1 on
    // a repository whose default is the permissive one and whose loop works,
    // on a fact nobody could read.
    const unknown = facts.defaultWorkflowPermissions === undefined;
    add({
      severity: unknown ? "warning" : "error",
      check: "permissions block",
      problem:
        `${caller.file} declares no \`permissions:\` block — neither on the \`${caller.jobId}\` ` +
        `job nor above \`jobs:\` — so the job runs with this repository's default ` +
        `\`GITHUB_TOKEN\`. The restricted default is \`contents\` and \`packages\` read and ` +
        `nothing else, which is less than the job this caller calls declares. ${REFUSED}` +
        (unknown
          ? ` This repository's default workflow permissions could not be read, so this is ` +
            `reported as something to check rather than as a fault — if the setting is the ` +
            `permissive one, every scope is granted and there is nothing to do.`
          : ``),
      fix:
        `Give the \`${caller.jobId}\` job a \`permissions:\` block naming every scope it needs. ` +
        `A block replaces the inherited token wholesale rather than adding to it, so copy the ` +
        `whole one, the \`${caller.workflow}\` job's in ` +
        `examples/callers/${REFERENCE_CALLER_FILES[caller.workflow] ?? ""}, rather than adding a single line.`,
    });
  }

  for (const caller of callers) {
    if (TAG.test(caller.ref) || SHA.test(caller.ref)) continue;
    add({
      severity: "error",
      check: "pin shape",
      problem:
        `${caller.file} is pinned to \`@${caller.ref}\`, which is not an exact tag or a SHA. ` +
        `\`pull_request_target\` hands the called workflow write access and your secrets, so a ` +
        `ref that moves is a job that changes under a pull request nobody touched.`,
      fix: `Pin an exact tag — \`@v<version>\` — or a full commit SHA.`,
    });
  }

  // Compared literally, and in full: the wait filters with
  // `select(.name != env.SELF_CHECK)`, so every byte of it counts. A
  // `self-check` naming only the caller's job is the shape somebody writes from
  // memory, `review/review` is the same thing with the spaces left out, and one
  // naming the wrong called job is what a renamed reusable leaves behind. All
  // three exclude nothing and none of them errors. `selfCheckFor` is the name
  // the job really produces — the calling job's display name, not its id — so
  // it is also the whole of the fix.
  for (const caller of callers) {
    if (selfCheckMatches(caller)) continue;
    add({
      severity: "error",
      check: "self-check",
      problem:
        `${caller.file} sets \`self-check: ${caller.selfCheck}\` on the \`${caller.jobId}\` job, ` +
        `which calls \`${caller.workflow}.yml\`. The check run that job produces is named ` +
        `\`${selfCheckFor(caller)}\` — \`<calling job's name> / <called job's name>\`, matched ` +
        `byte for byte — so the wait does not ` +
        `recognise its own and waits for itself before reviewing on degraded evidence.`,
      fix: `Set \`self-check: ${selfCheckFor(caller)}\`.`,
    });
  }

  // The wire, as distinct from the secret. A `workflow_call` job receives only
  // what its caller hands it — there is no inheritance without
  // `secrets: inherit` — and `AGENT_PAT` is declared optional by every reusable
  // half, so a caller that does not name it does not fail: the secret arrives
  // as the empty string and the `secrets.AGENT_PAT || secrets.GITHUB_TOKEN`
  // fallback on the other side absorbs it. The loop then runs under the
  // built-in token with the repository secret correctly set: a push whose
  // CI waits for approval, a label that fires no event, a pull request nothing
  // can mark ready. Three of §1's failures, from a line an adopter deleted rather than from
  // anything they failed to set, which is why the secrets row above cannot see
  // it.
  //
  // Only the optional secret is ruled on. `CLAUDE_CODE_OAUTH_TOKEN` is
  // `required: true` on every reusable half, so a caller that omits it is
  // refused by GitHub before the job starts — loud, and out of this command's
  // remit for the reason an absent `self-check` is.
  for (const caller of callers) {
    if (SECRETLESS_WORKFLOWS.has(caller.workflow)) continue;
    if (passesSecret(caller, "AGENT_PAT")) continue;
    // A caller handed a working App writes with it, and the PAT behind it is
    // never reached, so there is nothing for its absence to cost.
    if (hasApp === true && passesApp(caller)) continue;

    const named =
      caller.secrets === undefined || caller.secrets === "inherit" ? [] : caller.secrets;
    // Where the secret is known not to be set, the row above is already the
    // error and this is the next thing to do rather than a second fault. Where
    // it could not be read, a set one is the case that costs something.
    const unset = facts.secrets !== undefined && !facts.secrets.includes("AGENT_PAT");
    add({
      severity: unset ? "warning" : "error",
      check: "secrets wiring",
      problem:
        `${caller.file} does not hand \`AGENT_PAT\` to \`${caller.workflow}.yml\` — the ` +
        `\`${caller.jobId}\` job ` +
        (named.length === 0
          ? `declares no \`secrets:\` block at all`
          : `passes only ${named.map((name) => `\`${name}\``).join(", ")}`) +
        `. A called workflow gets only what it is passed, and this one is optional there, so it ` +
        `arrives as the empty string and the job falls back to \`GITHUB_TOKEN\`: a push whose ` +
        `CI waits for approval, a label that fires no event, and a pull request nothing can mark ` +
        `ready. ` +
        `The secret being set is what makes that invisible.` +
        (unset
          ? ` \`AGENT_PAT\` is not set here either, so this is the wire to add once it is.`
          : ``),
      fix:
        `Add \`AGENT_PAT: \${{ secrets.AGENT_PAT }}\` to that job's \`secrets:\` block — or ` +
        `\`secrets: inherit\`, which hands the called workflow every secret this repository holds.`,
    });
  }

  // The same wire for the App (#321), and the setup it hides is the one an
  // adopter believes they finished: the App's secrets are set, and a caller
  // that does not pass them on hands the resolver two empty strings, so that
  // caller's writes fall back to the PAT, or to `GITHUB_TOKEN`, while every
  // other caller writes as the App. Nothing fails, and the only trace is whose
  // login a push or a label carries. In either layout, since it is ruled per
  // caller, and never on `follow-ups`, which writes with the workflow token and
  // declares none of these.
  //
  // Unreadable secrets are a warning: nobody knows whether there is an App for
  // this caller to miss, and saying nothing would read as a pass.
  for (const caller of callers) {
    if (SECRETLESS_WORKFLOWS.has(caller.workflow)) continue;
    if (hasApp === false) continue;
    const missing = APP_SECRETS.filter((name) => !passesSecret(caller, name));
    if (missing.length === 0) continue;

    const unknown = hasApp === undefined;
    add({
      severity: unknown ? "warning" : "error",
      check: "App secrets wiring",
      problem:
        `${caller.file} does not hand ${missing.map((name) => `\`${name}\``).join(" or ")} to ` +
        `\`${caller.workflow}.yml\` on the \`${caller.jobId}\` job. The App's secrets are optional ` +
        `there, so ${missing.length === 1 ? "it arrives" : "they arrive"} as the empty string and the ` +
        `loop's token resolver passes the App over: this caller's pushes, pull requests and labels ` +
        `are made as \`AGENT_PAT\`'s owner, or with \`GITHUB_TOKEN\` where there is no PAT, while ` +
        `every caller that does pass them writes as the App.` +
        (unknown
          ? ` This repository's secrets could not be read, so this is something to check rather ` +
            `than a fault: without the App's secrets set, there is nothing to pass.`
          : ` The App's secrets being set is what makes that invisible.`),
      fix:
        `Add ${missing.map((name) => `\`${name}: \${{ secrets.${name} }}\``).join(" and ")} to that ` +
        `job's \`secrets:\` block, or \`secrets: inherit\`, which hands the called workflow every ` +
        `secret this repository holds.`,
    });
  }

  // The fix-round budget (#201, #204). A review with budget left starts a fix
  // round itself by adding `agent:fix`, and without `AGENT_PAT` that label
  // fires no event: the review knows, and asks for the label on every verdict
  // instead, so no automatic round ever starts. The default counts, which makes
  // this true of every repository that set nothing and has no PAT.
  //
  // The budget is settled the way the review settles it: the variable, 3 where
  // it is unset. `auto-fix` no longer counts (#366): a caller still passing it
  // is refused outright, below. A value the review would not accept is no
  // budget, and has its own finding below.
  //
  // A warning, because the loop itself is unharmed and the identity row is
  // already the error for the same missing secrets. It rules only where
  // `hasWriter` is `false`: that is `undefined` in exactly the case this must
  // not rule on, and `!hasWriter` would collapse it into the failing one. So is
  // an unreadable variable, which is not an unset one. The loop's App fires
  // events as the PAT does, so either one is a writer (#321).
  const budget = ((): { rounds: number; from: string } | undefined => {
    if (facts.maxFixRounds === undefined) return undefined;
    if (facts.maxFixRounds === null) return { rounds: DEFAULT_FIX_ROUNDS, from: "the default" };
    if (!COUNT.test(facts.maxFixRounds)) return undefined;
    return { rounds: Number(facts.maxFixRounds), from: `\`${FIX_ROUNDS_VARIABLE}\`` };
  })();
  const reviews = callers.filter((caller) => caller.workflow === "review");
  if (hasWriter === false && budget !== undefined && budget.rounds > 0) {
    for (const caller of reviews) {
      add({
        severity: "warning",
        check: "fix rounds without a PAT",
        problem:
          `${caller.file}'s \`${caller.jobId}\` job reviews with a fix-round budget of ` +
          `${budget.rounds} (${budget.from}), so a review that recommends changes starts a fix ` +
          `round itself by adding \`agent:fix\`. Neither the loop's App nor \`AGENT_PAT\` is set, and a label added with ` +
          `\`GITHUB_TOKEN\` fires no event, so no automatic fix round ever starts: every verdict ` +
          `asks for \`agent:fix\` by hand instead.`,
        fix:
          `Set up the loop's App or \`AGENT_PAT\` (above), or set the repository variable \`${FIX_ROUNDS_VARIABLE}\` to ` +
          `\`0\` to say that fix rounds here are started by hand.`,
      });
    }
  }

  // A variable the review refuses (#201): not a non-negative integer, so every
  // review ends red before it starts, naming it. An error wherever a review
  // caller is installed: every one reads it, since `auto-fix` no longer
  // overrides it (#366).
  if (
    reviews.length > 0 &&
    typeof facts.maxFixRounds === "string" &&
    !COUNT.test(facts.maxFixRounds)
  ) {
    add({
      severity: "error",
      check: "fix-round budget",
      problem:
        `The repository variable \`${FIX_ROUNDS_VARIABLE}\` is \`${facts.maxFixRounds}\`, which is ` +
        `not a non-negative integer. The review refuses it rather than guess a number of fix ` +
        `rounds, so every review fails before it starts.`,
      fix:
        `Set it to the number of automatic fix rounds a pull request may have (\`0\` for none), ` +
        `or delete it for the default of ${DEFAULT_FIX_ROUNDS}.`,
    });
  }

  // A threshold the review refuses (#616): not `low`, `medium` or `high`, so
  // every review ends red before it starts, naming it. An error wherever a
  // review caller is installed, as the budget's is.
  if (
    reviews.length > 0 &&
    typeof facts.fixMinSeverity === "string" &&
    !(FIX_MIN_SEVERITIES as readonly string[]).includes(facts.fixMinSeverity)
  ) {
    add({
      severity: "error",
      check: "fix threshold",
      problem:
        `The repository variable \`${FIX_MIN_SEVERITY_VARIABLE}\` is \`${facts.fixMinSeverity}\`, which is ` +
        `not \`low\`, \`medium\` or \`high\`. The review refuses it rather than guess which findings ` +
        `block a merge, so every review fails before it starts.`,
      fix:
        `Set it to \`low\` to have every finding fixed before merge, \`medium\` or \`high\` to have ` +
        `a review whose findings are all below it approve and record them as minor findings, or ` +
        `delete it for the default of \`${DEFAULT_FIX_MIN_SEVERITY}\`.`,
    });
  }

  // A time limit that is not a positive integer (#220). An error wherever a
  // caller whose job reads it is installed, and a warning where none is, since
  // nothing reads it yet. Unset is the default and unreadable is no finding.
  for (const variable of TIMEOUT_VARIABLES) {
    const value = facts.timeoutMinutes?.[variable.name];
    if (typeof value !== "string" || MINUTES.test(value)) continue;
    const read = callers.some((caller) => (variable.workflows as readonly string[]).includes(caller.workflow));
    add({
      severity: read ? "error" : "warning",
      check: "time limit",
      problem:
        `The repository variable \`${variable.name}\` is \`${value}\`, which is not a positive ` +
        `integer, so ` +
        (read ? `${variable.consequence}.` : `once a caller that reads it is installed, ${variable.consequence}.`),
      fix:
        `Set it to ${variable.meaning}, as a whole number with no leading zero, or delete it for the ` +
        `default of ${variable.defaultMinutes}.`,
    });
  }

  // `auto-fix`, removed (#366) after a deprecation that ran from v0.7.5. The
  // review no longer declares it, and GitHub answers a caller that passes an
  // input the called workflow does not declare by failing every job in that
  // file before any starts, with no log. So any value is an error, an
  // expression included: what it comes to at run time does not matter, only
  // that it is passed. `doctor` runs at its own version, not the caller's pin,
  // so the message says "this release and every one after"; an older pin is
  // the pin check's to report.
  for (const caller of reviews) {
    if (caller.autoFix === undefined) continue;
    add({
      severity: "error",
      check: "auto-fix removed",
      problem:
        `${caller.file} passes \`auto-fix: ${caller.autoFix}\` on the \`${caller.jobId}\` job. ` +
        `The review workflow no longer declares that input, and GitHub refuses a caller that ` +
        `passes an input the called workflow does not declare: on this release and every one ` +
        `after, every job in ${caller.file} fails before it starts, with no log.`,
      fix:
        `Remove \`auto-fix\` from that job's \`with:\` block. To change the number of automatic ` +
        `fix rounds from the default of ${DEFAULT_FIX_ROUNDS}, set the repository variable ` +
        `\`${FIX_ROUNDS_VARIABLE}\`: \`1\` is what \`auto-fix: true\` did, and \`0\` what ` +
        `\`auto-fix: false\` did.`,
    });
  }

  // The red check (#231, #233), optional and off unless `red-check-command` is
  // set. So each review caller hears which of three it is: configured, which
  // is a note; not configured, a note too, since off is a choice; and half
  // configured, a warning naming what is missing. Half configured never stops
  // a review: with a command and no report path or no globs the job reports
  // itself misconfigured, and the review reads the red evidence as unknown on
  // every pull request; with no command, the inputs set are read by nothing.
  // A warning rather than an error for the same reason the check is evidence
  // and never a required status.
  const RED_CHECK_DOCS = `docs/ADOPTING.md §4, *The red check*`;
  for (const caller of reviews) {
    const { command, report, testGlobs } = caller.redCheck;
    const where = `${caller.file}'s \`${caller.jobId}\` job`;
    if (command === undefined && report === undefined && testGlobs === undefined) {
      add({
        severity: "note",
        check: "red check",
        problem:
          `${where} does not configure the red check, so its reviews have no evidence that a ` +
          `pull request's new tests fail against the code as it was before the change.`,
        fix:
          `It is optional. To turn it on, set \`red-check-command\`, \`red-check-report\` and ` +
          `\`red-check-test-globs\` in that job's \`with:\` block (${RED_CHECK_DOCS}).`,
      });
      continue;
    }
    if (command === undefined) {
      const set = [
        ...(report === undefined ? [] : ["`red-check-report`"]),
        ...(testGlobs === undefined ? [] : ["`red-check-test-globs`"]),
      ];
      add({
        severity: "warning",
        check: "red check",
        problem:
          `${where} sets ${set.join(" and ")} but not \`red-check-command\`, so the red check is ` +
          `off and ${set.length === 1 ? "that input is" : "those inputs are"} read by nothing.`,
        fix:
          `Set \`red-check-command\` to the command that runs the tests and writes a JUnit XML ` +
          `report, or remove ${set.join(" and ")} (${RED_CHECK_DOCS}).`,
      });
      continue;
    }
    const missing = [
      ...(report === undefined ? ["`red-check-report`"] : []),
      ...(testGlobs === undefined ? ["`red-check-test-globs`"] : []),
    ];
    if (missing.length > 0) {
      add({
        severity: "warning",
        check: "red check",
        problem:
          `${where} sets \`red-check-command\` but not ${missing.join(" or ")}, so the red check ` +
          `is half configured: it runs on every review, reports itself misconfigured, and the ` +
          `review reads what is red as unknown.`,
        fix: `Set ${missing.join(" and ")} in that job's \`with:\` block (${RED_CHECK_DOCS}).`,
      });
      continue;
    }
    add({
      severity: "note",
      check: "red check",
      problem:
        `${where} configures the red check: \`${command}\`, reading its JUnit XML report from ` +
        `\`${report}\`.`,
      fix:
        `Nothing to fix. It is evidence for the review and never a required status ` +
        `(${RED_CHECK_DOCS}).`,
    });
  }

  // GitHub's default rule blocks `pull_request_target` on a public repository
  // with no event policy allowing it, enforced from 2026-11-02 (#219). The
  // blocked run is GitHub's, not ours, so no step of the loop gets to say why:
  // a label lands and nothing happens. Private and internal repositories are
  // outside the rule and hear nothing about it.
  //
  // Read only where it was read. An unreadable policy list is a thing to check,
  // never "no policy"; an unreadable visibility is one too, since the rule only
  // bites if the answer is public.
  const triggered = triggeredFiles(callers);
  if (triggered.length > 0 && facts.visibility !== "private") {
    const unallowed =
      facts.actionsPolicies === undefined ? triggered : unallowedFiles(callers, facts.actionsPolicies);
    const fix =
      `Run \`init\` again, which creates it; or, as a repository admin, ` +
      `\`${policyCommand(policyBody(callers, unallowed))}\`; or add it under ${POLICY_SETTINGS}.`;
    const consequence =
      `GitHub blocks \`pull_request_target\` on a public repository from 2026-11-02 unless an ` +
      `Actions event policy allows it, and these callers run on nothing else: a label is added ` +
      `and no run starts, with nothing in the loop saying why.`;
    // One policy unread is as unknown as the list unread, but only where the
    // ones that were read leave a caller uncovered.
    if (facts.actionsPolicies === undefined || (unallowed.length > 0 && unreadable(facts.actionsPolicies))) {
      add({
        severity: "warning",
        check: "pull_request_target policy",
        problem:
          `Could not read the Actions policies that apply here, so nothing here knows whether ` +
          `${unallowed.join(", ")} may still run. ${consequence}` +
          (facts.visibility === undefined ? ` This repository's visibility could not be read either; a private one is not affected.` : ``),
        fix: `Check ${POLICY_SETTINGS} for a policy allowing \`pull_request_target\` for those files. ${fix}`,
      });
    } else if (unallowed.length > 0) {
      const unknown = facts.visibility === undefined;
      add({
        severity: unknown ? "warning" : "error",
        check: "pull_request_target policy",
        problem:
          `No active Actions policy allows \`pull_request_target\` for ${unallowed.join(", ")}. ` +
          consequence +
          (unknown
            ? ` This repository's visibility could not be read, so this is something to check ` +
              `rather than a fault: a private or internal repository is not affected.`
            : ``),
        fix,
      });
    }
  }

  // The merge caller in a file whose trigger lists no `synchronize` (#589),
  // a caller *body* change `diagnose` has to learn, since nothing diffs an
  // adopter's caller against the reference: a push to an armed pull request
  // then starts no gate, so the disarm is not said when the head moves, only
  // at whatever re-starts the gate next. A warning: nothing merges that
  // should not, since every gate checks the arm on the head it reads.
  // `undefined` is GitHub's defaults, which include `synchronize`.
  for (const caller of callers.filter((installed) => installed.workflow === "merge")) {
    if (caller.pullRequestTypes === undefined || caller.pullRequestTypes.includes("synchronize")) continue;
    add({
      severity: "warning",
      check: "merge without synchronize",
      problem:
        `${caller.file}'s \`${caller.jobId}\` job calls \`merge.yml\`, and the file's ` +
        `\`pull_request_target\` lists no \`synchronize\`. A push to a pull request carrying ` +
        `\`${MERGE_LABEL}\` then starts no gate, so a push the maintainer did not see disarms ` +
        `nothing when it lands: \`${MERGE_LABEL}\` stays on, saying nothing, until something ` +
        `else re-starts the gate.`,
      fix: `Add \`synchronize\` to the \`types:\` under \`pull_request_target\` in ${caller.file}, as \`examples/callers/pr.yml\` lists it.`,
    });
  }

  if (facts.secrets === undefined) {
    add({
      severity: "warning",
      check: "secrets",
      problem:
        `Could not read the Actions secrets available here — neither this repository's own nor ` +
        `the organization secrets shared with it.`,
      fix:
        `Check \`CLAUDE_CODE_OAUTH_TOKEN\`, and \`AGENT_APP_ID\` and \`AGENT_APP_PRIVATE_KEY\` or ` +
        `\`AGENT_PAT\`, by hand; reading them needs admin. Which identity the loop writes as is ` +
        `unknown until then.`,
    });
  } else {
    if (!facts.secrets.includes("CLAUDE_CODE_OAUTH_TOKEN")) {
      add({
        severity: "error",
        check: "secrets",
        problem: `The \`CLAUDE_CODE_OAUTH_TOKEN\` secret is not set; every agent workflow fails immediately.`,
        fix: `Set it under Settings → Secrets and variables → Actions.`,
      });
    }
    // The identity the loop writes as (#321), so that "the label did nothing"
    // has one fewer unexplained cause: a note naming the App or the PAT, and
    // the error it always was where there is neither.
    if (hasApp === true) {
      add({
        severity: "note",
        check: "identity",
        problem:
          `The loop writes as its GitHub App: \`AGENT_APP_ID\` and \`AGENT_APP_PRIVATE_KEY\` are ` +
          `both set, so each run mints a token for this repository alone, and its pushes, pull ` +
          `requests and trigger labels carry the App's bot login.` +
          (hasPat ? ` \`AGENT_PAT\` is set too, and is used only by a caller that does not pass the App's secrets.` : ``),
        fix: `Nothing to fix.`,
      });
    } else if (hasPat === true) {
      add({
        severity: "note",
        check: "identity",
        problem:
          `The loop writes as \`AGENT_PAT\`'s owner: its pushes, pull requests and trigger labels ` +
          `carry that account's login, and they stop the day the token expires.`,
        fix:
          `Nothing to fix. To have the loop write as a bot of its own, with tokens that need no ` +
          `renewal, set up a GitHub App and set \`AGENT_APP_ID\` and \`AGENT_APP_PRIVATE_KEY\`.`,
      });
    } else {
      add({
        severity: "error",
        check: "identity",
        problem:
          `Neither the loop's GitHub App (\`AGENT_APP_ID\` and \`AGENT_APP_PRIVATE_KEY\`) nor the ` +
          `\`AGENT_PAT\` secret is set. The workflows fall back to \`GITHUB_TOKEN\` and go ` +
          `on running, but a push made with it starts CI that waits for approval, a label added ` +
          `with it fires no event, ` +
          `and it cannot mark a pull request ready — so the loop looks alive and transitions nothing. ` +
          `Without it, the PRD chain stops after its first slice.`,
        fix:
          `Set up a GitHub App with Contents, Pull requests, Issues, Workflows and Commit statuses write and set ` +
          `\`AGENT_APP_ID\` and \`AGENT_APP_PRIVATE_KEY\`, or set \`AGENT_PAT\` to a fine-grained ` +
          `PAT with the same.`,
      });
    }

    // The merge caller with no loop token behind it (ADR 0009): the arm is a
    // commit status only the loop token's account may post, and the merge is
    // made with that token too, so with neither the App nor the PAT the gate
    // refuses every run. Ruled only where the secrets were read: unreadable is
    // the `secrets` warning above, never a pass and never this error.
    if (hasWriter === false) {
      for (const caller of callers.filter((installed) => installed.workflow === "merge")) {
        add({
          severity: "error",
          check: "merge without a loop token",
          problem:
            `${caller.file}'s \`${caller.jobId}\` job calls \`merge.yml\`, and neither the loop's ` +
            `App (\`AGENT_APP_ID\` and \`AGENT_APP_PRIVATE_KEY\`) nor \`AGENT_PAT\` is set. The arm ` +
            `is an \`agent-merge\` commit status posted and read back only as the loop token's ` +
            `account, never the workflow token's, which any workflow in a pull request's own branch ` +
            `can post as, and the squash-merge is made with the loop's token too. So with only ` +
            `\`GITHUB_TOKEN\` the gate refuses every \`${MERGE_LABEL}\` it is given: nothing is ` +
            `armed and nothing merges.`,
          fix:
            `Set up the loop's App with Commit statuses: write (\`init --app\`), or set ` +
            `\`AGENT_PAT\` to a fine-grained PAT that can also write commit statuses, in which case ` +
            `someone other than its owner has to add \`${MERGE_LABEL}\`; or delete the ` +
            `\`${caller.jobId}\` job, since the merge caller is opt-in.`,
        });
      }
    }

    // The same caller on the PAT alone: the loop writes as the PAT's owner,
    // so a label that account adds is indistinguishable from one the loop
    // re-added, and a label the loop adds never arms. A note, since nothing is
    // broken: anyone else who can write arms as before.
    if (hasPat === true && hasApp === false) {
      for (const caller of callers.filter((installed) => installed.workflow === "merge")) {
        add({
          severity: "note",
          check: "merge on AGENT_PAT",
          problem:
            `${caller.file}'s \`${caller.jobId}\` job calls \`merge.yml\`, and the loop writes as ` +
            `\`AGENT_PAT\`'s owner. A \`${MERGE_LABEL}\` that account adds cannot be told from one the ` +
            `loop added itself, and the loop never arms, so the PAT's owner cannot arm a pull request: ` +
            `the gate says so on it and merges nothing.`,
          fix:
            `Have someone else who can write add \`${MERGE_LABEL}\`, or set up the loop's App ` +
            `(\`init --app\`), after which the label is yours to add.`,
        });
      }
    }

    // Half an App (#321): one of the two secrets without the other. The
    // resolver cannot mint with it and passes it over with only a warning in a
    // run's log, so the App an adopter set up is quietly never used.
    const [set, ...more] = APP_SECRETS.filter((name) => facts.secrets?.includes(name));
    const unset = APP_SECRETS.find((name) => !facts.secrets?.includes(name));
    if (set !== undefined && more.length === 0 && unset !== undefined) {
      add({
        severity: "error",
        check: "App secrets",
        problem:
          `\`${set}\` is set and \`${unset}\` is not, so the loop's App cannot mint a token and ` +
          `every run passes it over: the loop writes as ` +
          (hasPat ? `\`AGENT_PAT\`'s owner` : `\`GITHUB_TOKEN\``) +
          `, and the App is never used.`,
        fix:
          `Set \`${unset}\` to the App's ${unset === "AGENT_APP_ID" ? "ID" : "private key"}, or delete ` +
          `\`${set}\` if the loop is not meant to use an App.`,
      });
    }
  }

  if (facts.canCreatePullRequests === undefined) {
    add({
      severity: "warning",
      check: "actions can open PRs",
      problem: `Could not read whether GitHub Actions may create pull requests here.`,
      fix: `Check Settings → Actions → General → Allow GitHub Actions to create and approve pull requests.`,
    });
  } else if (!facts.canCreatePullRequests) {
    // A user PAT is not the Actions bot, and nor is the loop's App, so either
    // bypasses the setting outright. Which is why this is only an error when
    // there is neither behind it.
    add({
      severity: hasWriter ? "warning" : "error",
      check: "actions can open PRs",
      problem:
        `GitHub Actions is not permitted to create pull requests in this repository. The agent ` +
        `does its work correctly and the run dies at \`gh pr create\`.` +
        (hasApp ? ` The loop's App is set, which bypasses it.` : hasPat ? ` \`AGENT_PAT\` is set, which bypasses it.` : ``),
      fix: `Enable Settings → Actions → General → Allow GitHub Actions to create and approve pull requests, or set up the loop's App or \`AGENT_PAT\`.`,
    });
  }

  // Specs rather than names, so the command offered here is the one `init`'s
  // `SETUP.md` would have run — `labelCommand` is a single definition of it.
  // Only the name decides anything at run time, but a fix that creates six
  // labels with random colours and no descriptions leaves a repository that
  // followed the advice looking different from one that ran `init`, over a
  // difference nobody chose.
  for (const finding of labelFindings(labelSpecsFor(callers.map((caller) => caller.workflow)), facts.labels)) {
    add(finding);
  }

  // Pin *freshness*, which is the one that has actually rotted: the repository
  // this loop was piloted on sat four releases behind and nothing said so. A
  // report rather than a failure — an old pin is a working loop on an old
  // version, and taking a release is still the adopter's call.
  // Only release-shaped tags: this repository's tags are `v<major.minor.patch>`
  // and anything else — a moving alias, somebody's scratch tag — is not a
  // release a pin can be measured against, and would sort as 0.0.0 if left in.
  const releases = [...(facts.releases ?? [])].filter((tag) => TAG.test(tag)).sort(compareVersions);
  const latest = releases[0];
  if (latest === undefined) {
    add({
      severity: "warning",
      check: "pin freshness",
      problem: `Could not read ${repoSlug(packageName)}'s releases, so nothing here knows whether the pins are current.`,
      fix: `Compare each caller's \`@ref\` against the latest tag by hand.`,
    });
  } else {
    const move = `Move every caller together: a repository whose callers name two tags is calling two runner versions at once.`;
    for (const caller of callers) {
      const behind = releases.indexOf(caller.ref);
      if (behind > 0) {
        add({
          severity: "warning",
          check: "pin freshness",
          problem: `${caller.file} is pinned to \`@${caller.ref}\` — ${behind} ${behind === 1 ? "release" : "releases"} behind \`${latest}\`.`,
          fix: move,
        });
        continue;
      }
      // A tag older than the newest one but absent from the list read back: the
      // tags endpoint answers a page at a time, so a pin left long enough falls
      // off the end of it. Saying "behind, distance unknown" is the honest
      // answer; saying nothing would make the stalest pins the quiet ones.
      if (behind < 0 && TAG.test(caller.ref) && compareVersions(caller.ref, latest) > 0) {
        add({
          severity: "warning",
          check: "pin freshness",
          problem: `${caller.file} is pinned to \`@${caller.ref}\`, which is older than \`${latest}\` and no longer among the tags read back.`,
          fix: move,
        });
      }
    }
  }

  return findings;
};

/**
 * Whether the labels an installation needs exist, and whether any the loop
 * retired is still here: ruled the same way for either orchestrator, each
 * handing in the labels it answers.
 */
const labelFindings = (needed: readonly LabelSpec[], labels: readonly string[] | undefined): readonly Finding[] => {
  const findings: Finding[] = [];
  if (labels === undefined) {
    findings.push({
      severity: "warning",
      check: "labels",
      problem: `Could not list this repository's labels.`,
      fix: `Create them by hand:\n       ${needed.map(labelCommand).join("\n       ")}`,
    });
  } else {
    // GitHub's label names ignore case (#832), so `Agent:Fix` is `agent:fix`.
    const present = (name: string): boolean => labels.some((label) => sameLabelName(label, name));
    const absent = needed.filter((label) => !present(label.name));
    if (absent.length > 0) {
      findings.push({
        severity: "error",
        check: "labels",
        problem:
          `${absent.map((label) => label.name).join(", ")} ${absent.length === 1 ? "does" : "do"} ` +
          `not exist. A missing label makes its transition a no-op, so the state machine drifts ` +
          `without erroring.`,
        fix: absent.map(labelCommand).join("\n       "),
      });
    }

    // A label the loop retired (#236) breaks nothing by being there, so this
    // is a thing to know rather than a failure. `init` deletes one nothing
    // open carries; one still here is either in use or from before `init` ran.
    const retired = RETIRED_LABELS.filter(present);
    if (retired.length > 0) {
      findings.push({
        severity: "warning",
        check: "retired labels",
        problem:
          `${retired.join(", ")} ${retired.length === 1 ? "is" : "are"} no longer written or read by ` +
          `any workflow. Deleting a label takes it off every issue and pull request carrying it.`,
        fix: retired.map(labelDeleteCommand).join("\n       "),
      });
    }
  }
  return findings;
};

/**
 * Whether the runners will find the domain model (#611, #959). Every runner
 * prompt reads `GLOSSARY.md` by name and nothing else, and a missing file
 * reads as an empty one, so a checkout still on `CONTEXT.md` runs every agent
 * on no domain model and nothing says so. A checkout with no domain model at
 * all is left alone: writing one is the adopter's, as `setup/SETUP.md` §4 says.
 */
const domainModelFindings = (domain: DomainModel | undefined): readonly Finding[] => {
  if (domain === undefined) {
    return [
      {
        severity: "warning",
        check: "domain model",
        problem:
          `Could not list the checkout's root, so nothing here knows whether \`${GLOSSARY_FILE}\`, ` +
          `the file every runner prompt reads the domain model from, is there.`,
        fix: `Check by hand that \`${GLOSSARY_FILE}\` is at the repository root, and not still named \`${CONTEXT_FILE}\`.`,
      },
    ];
  }
  const findings: Finding[] = [];
  if (domain.context !== "none" && !domain.glossary) {
    findings.push({
      severity: "error",
      check: "domain model",
      problem:
        `There is \`${CONTEXT_FILE}\` at the repository root and no \`${GLOSSARY_FILE}\`. Every runner prompt ` +
        `reads the domain model from \`${GLOSSARY_FILE}\` by name, and nothing reads \`${CONTEXT_FILE}\`, ` +
        `so every agent runs with no domain model and nothing reports it.`,
      fix: `\`git mv ${CONTEXT_FILE} ${GLOSSARY_FILE}\`, in the pull request that moves your pin to a release that reads it.`,
    });
  }
  if (domain.context === "file" && domain.glossary) {
    findings.push({
      severity: "error",
      check: "domain model",
      problem:
        `There is \`${CONTEXT_FILE}\` at the repository root beside \`${GLOSSARY_FILE}\`, and it is a separate ` +
        `file. The runner prompts read only \`${GLOSSARY_FILE}\`, so whatever is only in \`${CONTEXT_FILE}\` ` +
        `is never read by an agent.`,
      fix: `Move what the agents need into \`${GLOSSARY_FILE}\` and delete \`${CONTEXT_FILE}\`.`,
    });
  }
  if (domain.glossaryMap && !domain.glossary) {
    findings.push({
      severity: "note",
      check: "domain model",
      problem:
        `There is \`${GLOSSARY_MAP_FILE}\` at the repository root and no \`${GLOSSARY_FILE}\`. The loop reads ` +
        `only a root \`${GLOSSARY_FILE}\`, not the map or the glossaries it points to.`,
      fix: `Nothing to fix if the agents need no domain model. Otherwise write what they need into a root \`${GLOSSARY_FILE}\`.`,
    });
  }
  return findings;
};

/**
 * Read the domain model's files off a checkout's root. Listed rather than
 * tested one by one, so the names are compared exactly, as a case-sensitive
 * runner would open them; `undefined` where the root cannot be listed. A
 * `CONTEXT.md` link is the same file as `GLOSSARY.md` where both resolve to
 * one path.
 */
export const readDomainModel = (dir: string): DomainModel | undefined => {
  let entries: ReadonlyMap<string, RootEntry>;
  try {
    entries = new Map(
      fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((entry): [string, RootEntry][] => (entry.isFile() ? [[entry.name, "file"]] : entry.isSymbolicLink() ? [[entry.name, "symlink"]] : [])),
    );
  } catch {
    return undefined;
  }
  const real = (file: string): string | undefined => {
    try {
      return fs.realpathSync(path.join(dir, file));
    } catch {
      return undefined;
    }
  };
  const contextReal = entries.get(CONTEXT_FILE) === "symlink" ? real(CONTEXT_FILE) : undefined;
  return domainModelOf(entries, contextReal !== undefined && contextReal === real(GLOSSARY_FILE));
};

/** How a file sits at a repository's root: a file, or a symbolic link. */
export type RootEntry = "file" | "symlink";

/**
 * The domain model out of the files at a repository's root, however they were
 * listed: off a checkout by `readDomainModel`, or through the App's API by the
 * service's fleet check (#825), so both rule on one fact. `contextLinksToGlossary`
 * is whether a linked `CONTEXT.md` resolves to `GLOSSARY.md`, which the
 * listing alone cannot say.
 */
export const domainModelOf = (entries: ReadonlyMap<string, RootEntry>, contextLinksToGlossary: boolean): DomainModel => {
  const context = entries.get(CONTEXT_FILE);
  return {
    glossary: entries.has(GLOSSARY_FILE),
    glossaryMap: entries.has(GLOSSARY_MAP_FILE),
    context: context === undefined ? "none" : context === "symlink" && contextLinksToGlossary ? "link" : "file",
  };
};

/**
 * Rule on a repository served by the service orchestrator (#455). Every job
 * of every Actions reusable skips there, so the Actions-only checks (secrets,
 * permissions, the `pull_request_target` policy, Actions opening pull
 * requests) would rule on nothing that runs, and a caller is something left
 * over rather than something missing.
 */
const diagnoseService = (
  callers: readonly InstalledCaller[],
  facts: RepoFacts,
  packageName: string,
): readonly Finding[] => {
  const findings: Finding[] = [];
  const add = (finding: Finding): void => {
    findings.push(finding);
  };

  add({
    severity: "note",
    check: "orchestrator",
    problem:
      `The repository variable \`${ORCHESTRATOR_VARIABLE}\` is \`${SERVICE_ORCHESTRATOR}\`, so the service ` +
      `orchestrator serves this repository and every job of every Actions reusable skips. The ` +
      `checks that are Actions' alone are not run: the secrets, the callers' permissions, the ` +
      `\`pull_request_target\` policy, and whether Actions may open pull requests.`,
    fix: `Nothing to fix. To switch back to GitHub Actions, delete the variable (docs/ADOPTING.md §2e).`,
  });

  // Recognised by what it is, never by its install: the App is the service's,
  // and nothing in a repository names it (spec §4.2).
  add({
    severity: "note",
    check: "service App",
    problem:
      `Whether the service orchestrator's GitHub App is installed on this repository: \`doctor\` ` +
      `cannot check this. The App is the service's rather than the loop's, and nothing in this ` +
      `repository names it. Without it, the service never hears a label added here.`,
    fix: `Check by hand that the service's App lists this repository under Settings → Integrations → GitHub Apps.`,
  });

  // A caller pinned before the guard shipped runs beside the service rather
  // than skipping, which is the one thing a caller can still do wrong here.
  // An exact tag is ordered by itself, so no fact is read for it; a SHA or any
  // other ref cannot be ordered and is said to be, rather than passed.
  const unguarded = callers.filter(
    (caller) => TAG.test(caller.ref) && compareVersions(caller.ref, SERVICE_GUARD_RELEASE) > 0,
  );
  for (const caller of unguarded) {
    add({
      severity: "error",
      check: "service guard",
      problem:
        `${caller.file} is pinned to \`@${caller.ref}\`, older than \`${SERVICE_GUARD_RELEASE}\`, the first ` +
        `release whose reusables skip where \`${ORCHESTRATOR_VARIABLE}\` is \`${SERVICE_ORCHESTRATOR}\`. ` +
        `Its \`${caller.jobId}\` job therefore runs on GitHub Actions beside the service orchestrator, ` +
        `and both answer the same label.`,
      fix:
        `Run \`init\` to move the pin to this release (it changes the pin in your own text and ` +
        `nothing else), or move it by hand to \`${SERVICE_GUARD_RELEASE}\` or later.`,
    });
  }
  for (const caller of callers.filter((caller) => !TAG.test(caller.ref))) {
    add({
      severity: "note",
      check: "service guard",
      problem:
        `${caller.file} is pinned to \`@${caller.ref}\`, which is not an exact tag, so it could not be ` +
        `ordered against \`${SERVICE_GUARD_RELEASE}\`, the first release whose reusables skip where ` +
        `\`${ORCHESTRATOR_VARIABLE}\` is \`${SERVICE_ORCHESTRATOR}\`. Before it, the \`${caller.jobId}\` ` +
        `job runs on GitHub Actions beside the service orchestrator.`,
      fix: `Check that the ref is \`${SERVICE_GUARD_RELEASE}\` or later, or pin an exact tag that is.`,
    });
  }

  // Only a caller ordered at or past the guard is known to skip; one that
  // could not be ordered has its note above and is not said to skip here.
  const skipped = callers.filter((caller) => TAG.test(caller.ref) && !unguarded.includes(caller));
  if (skipped.length > 0) {
    add({
      severity: "warning",
      check: "callers",
      problem:
        `${skipped.map((caller) => `${caller.file}'s \`${caller.jobId}\` job`).join(", ")} ` +
        `${skipped.length === 1 ? "calls" : "call"} ${repoSlug(packageName)}: installed, and ` +
        `skipped. Every job of the reusables they call skips while the variable says ` +
        `\`${SERVICE_ORCHESTRATOR}\`, so each event they listen for starts a run that does nothing, ` +
        `and their own checks are not run here.`,
      fix:
        `Delete them, or keep them for switching back to GitHub Actions, which deleting the ` +
        `variable does. Re-run this after switching back to check them.`,
    });
  }

  // The service runs no caller's `setup:` (#525), so one passed where
  // `AGENT_SETUP` is unset is an install that no longer happens. Set to
  // anything, the variable is the admin's answer, and not compared.
  const setups = callers.filter((caller) => caller.setup !== undefined);
  if (setups.length > 0 && (facts.agentSetup === null || facts.agentSetup === "" || facts.agentSetup === undefined)) {
    const passed = setups
      .map((caller) => `${caller.file}'s \`${caller.jobId}\` job passes \`setup: ${caller.setup ?? ""}\``)
      .join(", ");
    add({
      severity: "warning",
      check: "repository setup",
      problem:
        (facts.agentSetup === undefined
          ? `Could not read the repository variable \`${SETUP_VARIABLE}\`, and ${passed}. `
          : `${passed}, and the repository variable \`${SETUP_VARIABLE}\` is ` +
            `${facts.agentSetup === null ? "unset" : "empty"}. `) +
        `The service orchestrator does not run a caller's \`setup:\` input and reads ` +
        `\`${SETUP_VARIABLE}\` instead, so ${facts.agentSetup === undefined ? "unless it is set, " : ""}` +
        `its runs start with nothing installed.`,
      fix:
        `${facts.agentSetup === undefined ? "Where it is unset, set" : "Set"} \`${SETUP_VARIABLE}\` to the install and setup this repository needs ` +
        `(docs/deploying-the-service.md#the-repositorys-setup).`,
    });
  }

  // The one list the dispatcher reads too, so the two cannot disagree. The
  // follow-ups marker is named with the trigger labels, since a review adds
  // it and the service answers it. This release's service answers every
  // trigger label, `agent:merge` included since #591, so the check names
  // none; it stays for any label a release adds before the service answers it.
  const unanswered = [...TRIGGER_LABELS.map((label) => label.name), FOLLOW_UPS_LABEL].filter(
    (name) => !SERVICE_LABELS.includes(name),
  );
  if (unanswered.length > 0) {
    add({
      severity: "warning",
      check: "unanswered labels",
      problem:
        `This release's service orchestrator answers ${SERVICE_LABELS.map((name) => `\`${name}\``).join(", ")} ` +
        `and no other label, so ${unanswered.map((name) => `\`${name}\``).join(", ")} ` +
        `${unanswered.length === 1 ? "is" : "are"} answered by nothing here: added, ` +
        `${unanswered.length === 1 ? "it does" : "they do"} nothing, and nothing on the issue or pull ` +
        `request says so.`,
      fix:
        `Do those steps by hand while the service serves this repository, or delete ` +
        `\`${ORCHESTRATOR_VARIABLE}\` to have GitHub Actions answer every label again.`,
    });
  }

  // The labels the dispatcher converges on every repository it serves (#823):
  // missing here, the next scan's pass creates them.
  for (const finding of labelFindings(SERVICE_LABEL_SPECS, facts.labels)) add(finding);

  return findings;
};

/**
 * A **list** `gh` answered with — which is the one place empty output must not
 * mean "could not read".
 *
 * `--jq '.secrets[].name'` over `{"total_count":0,"secrets":[]}` prints nothing
 * and exits 0, and `safeGh` prints nothing when `gh` is absent, unauthenticated
 * or not an admin here. Read as lines, those two collapse into one answer and
 * lead to opposite actions: a repository `init` has just scaffolded — the exact
 * moment `SETUP.md` §5 says to run this — has no secrets at all, and reporting
 * that as "unknown" passes the run it exists to fail.
 *
 * So the query asks for a shape whose *empty* answer is still output. `@json`
 * renders the array as a string, which `gh` prints raw, so `[]` comes back as
 * two characters and only a failure comes back as none.
 *
 * Exported as the reading half on its own, because the distinction it draws is
 * the whole point and a test of it must not need a `gh` on the path.
 */
export const parseList = (out: string): readonly string[] | undefined => {
  if (out.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(out);
    return Array.isArray(parsed) ? parsed.map(String) : undefined;
  } catch {
    // Output that is not the JSON that was asked for is not an answer either —
    // a `gh` old enough not to know `@json`, or one that printed a warning.
    return undefined;
  }
};

const list = (
  args: readonly string[],
  jq: string,
  cwd: string,
): readonly string[] | undefined => parseList(safeGh([...args, "--jq", `[${jq}] | @json`], { cwd }));

/**
 * The secrets a workflow here can actually read, out of the two lists GitHub
 * keeps apart — the repository's own, and the organization secrets shared with
 * it — and `undefined` where either of them could not be read.
 *
 * The judgement is in the third argument. `safeGh` renders every failure as the
 * same empty string, and the organization endpoint refuses a user-owned
 * repository outright — 422 Validation Failed, observed against this repository
 * with `gh` 2.101.0, and named as the instance rather than the rule because the
 * argument holds for whatever code a later API answers with. Trusting that
 * refusal as "could not read" would make every org-less repository
 * undiagnosable, which is most of them. Knowing there is no organization is
 * what turns that refusal into the fact it is — *there are none* — while
 * leaving a 403 on a repository that has one as unknown, where absence cannot
 * be concluded from a list that was never served.
 */
export const availableSecrets = (
  repository: readonly string[] | undefined,
  organization: readonly string[] | undefined,
  inOrganization: boolean | undefined,
): readonly string[] | undefined => {
  if (repository === undefined) return undefined;
  if (inOrganization === false) return repository;
  if (organization === undefined) return undefined;
  return [...repository, ...organization];
};

/**
 * The budget variable out of the two lists `vars` resolves it from, the
 * repository's own and the organization's shared with it (#204). Each list is
 * the values of variables by that name, so empty or one long; the repository's
 * wins, as it does in a workflow. `null` is "set nowhere", and is concluded
 * only from lists that were read, on `availableSecrets`' terms.
 */
export const availableVariable = (
  repository: readonly string[] | undefined,
  organization: readonly string[] | undefined,
  inOrganization: boolean | undefined,
): string | null | undefined => {
  if (repository === undefined) return undefined;
  const [own] = repository;
  if (own !== undefined) return own;
  if (inOrganization === false) return null;
  if (organization === undefined) return undefined;
  return organization[0] ?? null;
};

/**
 * Moved beside the policy it now also decides (#219), and still exported here
 * for the callers that know it by this module.
 */
export { asVisibility };

/**
 * Ask GitHub the questions a checkout cannot answer. Every call goes
 * through `safeGh`, which returns `""` rather than throwing — an unauthenticated
 * `gh`, a missing one, or a token without admin are all ordinary outcomes here,
 * and the point is to report what could not be read rather than to abort.
 */
export const gatherFacts = (dir: string, packageName: string = PACKAGE_NAME): RepoFacts => {
  // Every call runs *in the repository being diagnosed*. `gh` reads
  // `{owner}/{repo}` and every repo-scoped subcommand off the working
  // directory's git remote, so a `doctor --dir ../other` that did not say so
  // would check one repository's files against another repository's secrets.
  const [visibility] = list(["repo", "view", "--json", "visibility"], ".visibility", dir) ?? [];

  // Whether there is an organization behind this repository at all, which is
  // what makes an empty organization-secrets answer readable below.
  //
  // A second call rather than a second field of the one above, so that a `gh`
  // old enough not to know either field costs only the question it answers:
  // asked together, one unknown field fails the whole query and takes the other
  // answer with it, and this one decides whether the secrets are readable at
  // all. Through `list` for
  // `parseList`'s reason, since the answer is legally `false` and a `false` read
  // as a `gh` that said nothing is the distinction the secrets turn on.
  const [inOrganization] =
    list(["repo", "view", "--json", "isInOrganization"], ".isInOrganization", dir) ?? [];

  // One call, two facts: the default token's permissions and the create-pull-
  // requests setting are two fields of the same response, they need the same
  // admin to read, and so they are readable or unreadable together. Asked for as
  // a two-element array for `parseList`'s reason — a field that is legally
  // `false` must not come back looking like a `gh` that said nothing.
  const [defaultPermissions, canCreate] =
    list(
      ["api", "repos/{owner}/{repo}/actions/permissions/workflow"],
      ".default_workflow_permissions, .can_approve_pull_request_reviews",
      dir,
    ) ?? [];

  // Two endpoints, because GitHub keeps them apart: the first is this
  // repository's own secrets, the second is "all organization secrets shared
  // with a repository". A repository whose tokens are held centrally has none
  // of its own, so reading only the first would fail a working loop with a fix
  // telling them to duplicate an organization secret.
  //
  // The page size is a page size, not the default: both endpoints serve 30 at a
  // time, name-ascending, and a repository with more than that would truncate
  // `CLAUDE_CODE_OAUTH_TOKEN` off the end — where `parseList` cannot tell a
  // short page from a short list. `--paginate` is not the fix: it applies the
  // query per page and prints one array per page, which is not the single JSON
  // document `parseList` reads, so every answer would come back unreadable
  // instead.
  const repositorySecrets = list(
    ["api", "repos/{owner}/{repo}/actions/secrets?per_page=100"],
    ".secrets[].name",
    dir,
  );
  const inOrg = inOrganization === "true" ? true : inOrganization === "false" ? false : undefined;
  // Not asked where there is nothing to ask — an unreadable first list makes
  // the answer unknown whatever the second says, and on a user-owned
  // repository the endpoint refuses the request (422 against this repository's
  // `gh`), which `safeGh` renders as the same empty string a 403 gives.
  const organizationSecrets =
    repositorySecrets === undefined || inOrg === false
      ? undefined
      : list(
          ["api", "repos/{owner}/{repo}/actions/organization-secrets?per_page=100"],
          ".secrets[].name",
          dir,
        );

  // The budget, threshold and time limit variables, from the same two places as the
  // secrets and for the same reason: `vars` resolves an organization variable
  // shared with this repository too, and a repository one of the same name over
  // it. Picked by name out of the list rather than asked for by name, because
  // asking for one that is not set is a 404, which `safeGh` renders as the same
  // empty string a 403 gives, and "unset" must not collapse into "unreadable".
  // The list is served a page at a time, so one longer than its page is refused
  // by `error` rather than read as a list that happens not to hold the name.
  //
  // Each variable comes back as its name and then its value, flat, which is the
  // list `parseList` reads.
  const wanted: readonly string[] = [
    FIX_ROUNDS_VARIABLE,
    FIX_MIN_SEVERITY_VARIABLE,
    ...TIMEOUT_VARIABLES.map((v) => v.name),
    ORCHESTRATOR_VARIABLE,
    SETUP_VARIABLE,
  ];
  const variables = (endpoint: string): readonly string[] | undefined =>
    list(
      ["api", `repos/{owner}/{repo}/actions/${endpoint}?per_page=30`],
      `if .total_count > (.variables | length) then error("more variables than one page") ` +
        `else .variables[] | select(${wanted.map((name) => `.name == "${name}"`).join(" or ")}) ` +
        `| .name, .value end`,
      dir,
    );
  const valuesOf = (flat: readonly string[] | undefined, name: string): readonly string[] | undefined =>
    flat?.filter((_, i) => i % 2 === 1 && flat[i - 1] === name);
  const repositoryVariables = variables("variables");
  const organizationVariables =
    repositoryVariables === undefined ||
    inOrg === false ||
    wanted.every((name) => (valuesOf(repositoryVariables, name) ?? []).length > 0)
      ? undefined
      : variables("organization-variables");
  const variable = (name: string): string | null | undefined =>
    availableVariable(valuesOf(repositoryVariables, name), valuesOf(organizationVariables, name), inOrg);

  return {
    secrets: availableSecrets(repositorySecrets, organizationSecrets, inOrg),
    // Both spellings named, so the third case stays `undefined`: a field a
    // future API drops answers `null`, and reading anything-but-`true` as `false`
    // would turn that into "the setting is off" — a finding about a fact nobody
    // read.
    canCreatePullRequests:
      canCreate === "true" ? true : canCreate === "false" ? false : undefined,
    defaultWorkflowPermissions:
      defaultPermissions === "read" || defaultPermissions === "write"
        ? defaultPermissions
        : undefined,
    labels: list(["label", "list", "--limit", "200", "--json", "name"], ".[].name", dir),
    visibility: asVisibility(visibility),
    actionsPolicies: readPolicies(dir),
    releases: list(["api", `repos/${repoSlug(packageName)}/tags`], ".[].name", dir),
    maxFixRounds: variable(FIX_ROUNDS_VARIABLE),
    fixMinSeverity: variable(FIX_MIN_SEVERITY_VARIABLE),
    timeoutMinutes:
      repositoryVariables === undefined
        ? undefined
        : Object.fromEntries(TIMEOUT_VARIABLES.map(({ name }) => [name, variable(name)])),
    orchestrator: variable(ORCHESTRATOR_VARIABLE),
    agentSetup: variable(SETUP_VARIABLE),
    domainModel: readDomainModel(path.resolve(dir)),
  };
};

export interface DoctorOptions {
  /** The repository to diagnose. */
  readonly dir: string;
  /**
   * The answers `gh` would have given. Supplied by the tests so the diagnosis
   * can be exercised without an authenticated GitHub; read for real otherwise.
   */
  readonly facts?: RepoFacts | undefined;
}

/**
 * Whether `gh` answered nothing at all — no auth, no `gh`, no admin here. Read
 * off the whole record rather than a chosen field, so a fact added later is
 * covered by construction: the question is "was anything about the repository
 * knowable", and every field of it is `undefined` for exactly that reason.
 * The one field read from the checkout instead, the domain model, is not
 * `gh`'s answer, so it is left out of the question.
 */
const nothingRead = (facts: RepoFacts): boolean =>
  Object.entries(facts).every(([name, value]) => name === "domainModel" || value === undefined);

const TAGS: Readonly<Record<Severity, string>> = { error: "FAIL", warning: "warn", note: "note" };

/** One finding as `doctor` prints it, and as the service's fleet check prints it under its repository (#825). */
export const render = (finding: Finding): string =>
  `${TAGS[finding.severity]}  ${finding.check}: ${finding.problem}\n` +
  `      fix: ${finding.fix}\n`;

/**
 * Run every check and return the process exit code: non-zero if any detectable
 * §1 failure is present, zero if the only findings are things that could not be
 * read or pins that have merely gone stale.
 *
 * The reasons are written to `OUTPUT_DIR/failure_reason.txt` as well as to
 * stderr, for the reason every runner's `fail()` does it: a preflight run as a
 * workflow step has to leave something the `if: failure()` step can put in front
 * of a human. Run by hand there is no `OUTPUT_DIR`, and then stderr is the whole
 * report: the writer writes no file without one.
 */
export const runDoctor = async (options: DoctorOptions, io: CliIo): Promise<number> => {
  const callers = readInstalledCallers(options.dir, PACKAGE_NAME);
  const facts = options.facts ?? gatherFacts(options.dir);
  const findings = diagnose(callers, facts);

  const errors = findings.filter((finding) => finding.severity === "error");
  const warnings = findings.filter((finding) => finding.severity === "warning");
  const notes = findings.filter((finding) => finding.severity === "note");

  for (const finding of notes) io.stdout(render(finding));
  for (const finding of warnings) io.stdout(render(finding));
  for (const finding of errors) io.stderr(render(finding));

  if (errors.length === 0) {
    io.stdout(
      // "Nothing broken" is a claim about what was looked at, and with no `gh`,
      // no auth or no admin the only thing looked at was the callers. Saying it
      // anyway is worst at the moment `setup/SETUP.md` §5 sends somebody here —
      // and permanently, for an adopter who is not an admin of the repository.
      // Exit 0 is still right: nothing was found to be wrong.
      nothingRead(facts)
        ? `${callers.length} caller(s) checked and nothing wrong with them. No repository fact ` +
          `could be read, so the secrets, the repository settings and the labels are unchecked.\n`
        : `${callers.length} caller(s) checked; ${warnings.length} thing(s) to know, nothing broken.\n`,
    );
    return 0;
  }

  const reason = errors.map((finding) => `${finding.check}: ${finding.problem} Fix: ${finding.fix}`).join("\n");
  commonWriters.writeText("failure_reason.txt", reason);
  io.stderr(`\n${errors.length} problem(s) that will not announce themselves. See above.\n`);
  return 1;
};
