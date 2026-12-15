import * as path from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import {
  fail,
  fetchTrustedComments,
  fetchTrustedIssue,
  git,
  readInputs,
  readLoopAccounts,
  scrubGitHubTokens,
  writers,
} from "../shared/common.js";
import { agentSandbox, checkCopyOut, checkResumedRescue, claudeAgent, usageLedger } from "../shared/agent.js";
import { RUNNERS } from "../shared/contract.js";
import { staleFailure, staleReason } from "../shared/stale.js";
import { rescueRef, resumeFromRescue, resumeSection } from "../shared/rescue.js";

const INPUTS = readInputs(RUNNERS["implement-prd"].inputs);
/** Chosen at start, so a sandbox that cannot run the agent stops the run before any of its work. */
const SANDBOX = agentSandbox(INPUTS);
const LOOP_ACCOUNTS = readLoopAccounts(INPUTS.AGENT_LOOP_LOGINS);
const { writeJson } = writers(RUNNERS["implement-prd"].outputs);
/** What the agent spent, pass by pass (#637). */
const USAGE = usageLedger((usage) => writeJson("usage.json", usage));

/** The parent PRD. Context only — the work is the sub-issue below. */
const ISSUE_NUMBER = INPUTS.ISSUE_NUMBER;
const ISSUE_TITLE = INPUTS.ISSUE_TITLE;

/** The one sub-issue this run implements, chosen by the workflow's preflight. */
const SUB_NUMBER = INPUTS.SUB_NUMBER;
const SUB_TITLE = INPUTS.SUB_TITLE;

/**
 * The PRD branch this run builds on, at its tip: every earlier slice of the
 * PRD is on it, which is what the agent builds on. The workflow pushes it
 * once this exits.
 */
const BRANCH = INPUTS.BRANCH;

/**
 * The branch the chain is based on. The prompt uses it, as what the agent
 * diffs to see the slices already on this branch, and so does the copy-out
 * check (#1003). It is the workflow's `default-branch` input rather than a
 * literal, so it names a ref that exists on a repo whose default branch is
 * not `main`.
 */
const BASE_REF = INPUTS.BASE_REF;

/**
 * Where a run of this PRD that stopped before it finished left its commits
 * (#303), and where this one looks for them to resume from.
 */
const RESCUE_REF = INPUTS.RESCUE_REF;

/**
 * Read an issue and its collaborator comments into one prompt section.
 *
 * SECURITY: title/body and comments are author-gated to repo collaborators —
 * never world-writable. A maintainer can steer the agent with a comment; a
 * non-collaborator's text is dropped. Collaborator comments are included even
 * when the body is withheld, so a maintainer can annotate a community-reported
 * issue.
 */
const issueSection = (number: string, fallbackTitle: string): string => {
  const issue = fetchTrustedIssue(INPUTS.GH_REPO, number, LOOP_ACCOUNTS);
  const comments = fetchTrustedComments(INPUTS.GH_REPO, number, LOOP_ACCOUNTS);
  const parts = [
    issue.trusted
      ? `# ${issue.title || fallbackTitle}\n\n${issue.body || "(no description)"}`
      : `Issue #${number}: ${fallbackTitle}\n\n(Issue body withheld: the issue author is not a repo collaborator.)`,
  ];
  if (comments) parts.push(`## Collaborator comments\n\n${comments}`);
  return parts.join("\n\n");
};

try {
  // Both issues, through the same gate. The PRD is what makes the slice make
  // sense — it holds the ordering, the shared vocabulary and the reason the
  // seams are where they are — and it is exactly the context an agent working
  // one sub-issue in isolation would otherwise be missing.
  const prdContext = issueSection(ISSUE_NUMBER, ISSUE_TITLE);
  const subContext = issueSection(SUB_NUMBER, SUB_TITLE);

  // Context fetched; the agent has no legitimate use for the GitHub token.
  // Pushing, opening the PRD PR and re-labelling all happen in workflow steps,
  // after this process has exited.
  scrubGitHubTokens();

  // The branch tip *before* the agent runs. Counting against `main` — which is
  // what the single-issue runner does — would count every earlier slice too, so
  // from slice 2 on a run where the agent committed nothing at all would still
  // look productive, and the workflow would go on to ask for a review of a
  // slice nobody implemented.
  const before = git(["rev-parse", "HEAD"]).trim();

  // An earlier run's unpushed commits (#303), where they still build on the
  // tip this run starts from. After `before`, so they count as this run's,
  // which they are: none of them was pushed. Set aside, and said so on the
  // PRD by `implement-prd:conclude`, where the PRD branch moved since they
  // were saved: handed over as the branch and its tip, the commit this run
  // moved past.
  const resume = resumeFromRescue(RESCUE_REF);
  if (resume.kind === "resumed") {
    console.log(`Resuming from ${resume.commits} commit(s) an earlier run saved on ${RESCUE_REF}.`);
  } else if (resume.kind === "ignored") {
    console.log(`::warning::${RESCUE_REF} was saved on an older tip of ${BRANCH}, so this run starts fresh.`);
    writeJson("rescue_ignored.json", { branch: RESCUE_REF, movedPast: git(["rev-parse", rescueRef(RESCUE_REF)]).trim() });
  }

  // Before the agent's first pass (#1003): a rescue holding a merge of the
  // base replayed as copies would be refused again after a paid pass, run
  // after run, so it is refused here, naming how to get past it.
  if (resume.kind === "resumed") checkResumedRescue(process.cwd(), { since: before, base: BASE_REF, rescue: RESCUE_REF, pullRequest: false });

  const result = await USAGE.pass("work", claudeAgent("implement-prd", INPUTS), (agent) =>
    sandcastle.run({
      name: `implement-prd-#${ISSUE_NUMBER}-sub-#${SUB_NUMBER}`,
      agent,
      ...SANDBOX,
      logging: { type: "stdout" },
      promptFile: path.join(import.meta.dirname, "prompt.md"),
      promptArgs: {
        ISSUE_NUMBER,
        SUB_NUMBER,
        BRANCH,
        BASE_REF,
        PRD_CONTEXT: prdContext,
        SUB_CONTEXT: subContext,
        RESUME: resumeSection(resume, RESCUE_REF),
      },
      maxIterations: 1,
    }),
  );

  // Before anything reads the commits (#1003); see implement.ts.
  checkCopyOut(SANDBOX, process.cwd(), { since: before, base: BASE_REF, rescue: RESCUE_REF, pullRequest: false });

  // Before the commit count, and whatever it finds; see implement.ts.
  const stale = staleReason(result.stdout);
  if (stale !== undefined) fail(staleFailure(`sub-issue #${SUB_NUMBER}`, stale));

  const commitsAhead = Number(git(["rev-list", "--count", `${before}..HEAD`]).trim());
  if (!Number.isFinite(commitsAhead) || commitsAhead === 0) {
    fail(`The agent finished without making any changes for sub-issue #${SUB_NUMBER}.`);
  }

  console.log(`Sub-issue #${SUB_NUMBER} produced ${commitsAhead} commit(s) on ${BRANCH}.`);
  console.log(`Commits this run: ${result.commits.length}.`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
