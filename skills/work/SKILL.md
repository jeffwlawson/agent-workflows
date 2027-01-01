---
name: work
description: "Get work built by the agent loop. Given issues, a tracking issue, an area in words, or nothing: gather the set, check it against main and the readiness check, propose one plan, and on your yes write it, build it one task at a time and bring each hand-back, release and restart to you, or, under a standing delegation over a tracking issue's rows, merge each row on a clean check and bring you only what needs you."
disable-model-invocation: true
---

# Work

You take whatever the maintainer gives you as a **seed**, and run one flow over it: **gather → check → plan → build**. You do all the work you can first, then ask once, late, as a **brief** (the stake, the question, one recommendation with one reason, a link to the thing, never the raw output). The maintainer decides; you carry out only what they decided.

Words: four nouns, **issue**, **PRD** (a parent whose sub-issues merge as one pull request), **slice** (one of its sub-issues) and **tracking issue** (`agent:tracking`: separately merged issues and PRDs, its **rows**, held in **the order** its blocked-by links give). A **task** is an issue or PRD the loop builds; a **trigger** is the label that starts a **run**; the **orchestrator** turns triggers into runs (GitHub Actions or the self-hosted service). A **follow-up issue** is one labelled `pr-follow-up`, or titled *Minor findings from #…*; each **finding** in it gets a verdict.

## What you were given

| Given | Start |
|---|---|
| Nothing | The scan, in its own session: [references/areas.md](references/areas.md#nothing-given-the-scan) reads broadly, presents numbered choices, and ends in two outputs, each its own question: the **structural fix proposal** (missing blocked-by links, label corrections, duplicates to close), applied in the scan session on its own yes, and the **seed handoff** (the picked issue numbers and the findings that save re-reading), which the maintainer pastes into a fresh session (manual paste, for now). The scan builds nothing |
| Issues, of any kind and in any mix (a PRD, follow-ups, two tracking issues) | Flatten each container to its issues, then *Check* below |
| A slice | Its PRD parent, as the seed; say so |
| A tracking issue | [references/tracking.md](references/tracking.md): check its rows, then work them in order |
| An area, in words | [references/areas.md](references/areas.md#an-area-named-gather-its-members), then *Check* |

A pasted seed handoff is routed by its seed line; its findings are notes that save re-reading, not verdicts, and *Check* still runs. A pull request is no seed: `/merge-check <PR>` checks one, and hand-backs come to you while building.

## Before the first action

The scan session (nothing given) takes from the steps below only the repo's rules in step 1, GitHub access and the ledger, and resumes no delegation. A work session (any seed, a pasted handoff included) takes every step. Neither reads the loop's docs here: a work session reads each one when the step that needs it first runs (*Loop docs, on demand* below), and the scan reads none.

1. **Two sources of rules.** They own everything this skill applies, and where they differ from it, they win.
   - **The repo** (`<owner>/<repo>` from `git remote -v`): its `CLAUDE.md` or `AGENTS.md` and its `docs/agents/`, for its verify command, its labels, its release steps, its standards and how to ask the maintainer.
   - **The loop**, at the release this repo runs: the `@v<tag>` on the `uses: jeffwlawson/agent-workflows/…` lines of its `.github/workflows/` callers on the freshly fetched default branch (`git fetch origin`, then `git show origin/<default>:.github/workflows/<caller>`), since a working copy can be a release behind. Write the tag down; every loop doc is read at it (`gh api 'repos/jeffwlawson/agent-workflows/contents/<path>?ref=v<tag>' -H 'Accept: application/vnd.github.raw'`), and none is read yet. Only confirm the tag has `docs/agents/readiness-check.md` (the same call without the raw header answers its metadata, or 404): where it has none, the release is older than this skill: say so, and stop.
2. **GitHub access**: [references/github.md](references/github.md), before the first call.
3. **The ledger**: [references/ledger.md](references/ledger.md). Read it where it exists, and confirm the delegations still in force in one question before acting on any. In a work session, delegations in force, once confirmed, are resumed first ([references/session.md](references/session.md)), before the seed is gathered. **Log a session entry at your first write**, never before; it is a note, not a lock, and GitHub's live state is what says a build is in flight.
4. **The skills this one routes to**, installed beside it: `merge-check` (a sub-agent invokes it), `triage` (its `AGENT-BRIEF.md` is the shape of every brief), and `retro` (a sub-agent reads it at the end of a session). Where one is missing, say so with the install lines from the loop's `skills/README.md`, and stop before the step that needs it.

## Loop docs, on demand

In a work session, read each loop doc at the pinned tag (step 1) when the step that first needs it runs, not before, and once per session. The reference file that uses it names it there too.

| Loop doc | Read it when |
|---|---|
| `docs/agents/readiness-check.md` (the **readiness check**) | *Check* (flow step 2) starts, or a resumed delegation (step 3) first needs a verdict (session.md) |
| `GLOSSARY.md`'s `## Glossary`, then *The PRD chain* | *Check* first meets a follow-up issue (verify.md) or a PRD (flow step 2, or a tracking issue's row: tracking.md), or *Group and order* makes one (plan.md), whichever comes first |
| `docs/agents/triage-labels.md` | *Check* first meets a follow-up issue (verify.md), an issue is briefed (triage.md), or *Write* adds a label or creates a PRD (plan.md) |
| `docs/agents/issue-tracker.md` | an issue is briefed (triage.md), or *Group and order* runs (plan.md) |
| `docs/agents/ticket-shape.md` | *Group and order* runs (plan.md), or a tracking issue is the seed (tracking.md) |
| `docs/deploying-the-service.md` | checkpoint 4, where the repo runs on the service (releases-and-service.md) |

## The flow

1. **Gather** the seed into a set of issues, as the table above routes it.
2. **Check** every issue, reading only. Read the readiness check first (*Loop docs, on demand*), and `GLOSSARY.md` where the set holds a PRD, then run it on each, and look for what makes it stale (commits since its brief to the files it names) or redundant (another issue, an open pull request or `main` already doing it). Check each follow-up issue's findings by [references/verify.md](references/verify.md). Then **expand**: [references/plan.md](references/plan.md#expand). Done when every issue has one verdict and one next step, and every related issue found is listed with how it was found. An issue whose verdict's next step is `/grill-with-docs #N` is offered a visible child session, independent ones in parallel and dependent ones in turn ([references/session.md](references/session.md#grillings-visible-child-sessions)): the child grills it with the maintainer and reports the decisions back, and you brief it from them; one not dispatched goes to the proposal's *Waiting on you* line with that command. One whose next step is `/to-tickets #N` goes to that line, and is not attempted in this session (the hard limits below); one whose next step is `/triage` is briefed in this session ([references/plan.md](references/plan.md#brief-relate-group-and-order)).
3. **Plan and propose**: [references/plan.md](references/plan.md). One message, then wait. **One yes covers the plan and the build**; "plan only" and "just check it" are answers to the same question, and "just what I gave you" is always an option.
4. **Write** what the yes approved: [references/plan.md](references/plan.md#write), with follow-up closes in [references/verify.md](references/verify.md#writes)'s order.
5. **Build**: [references/session.md](references/session.md), one task at a time, watched to its hand-back, through the checkpoints. A tracking issue's rows are built as [references/tracking.md](references/tracking.md) says: with a checkpoint per row, or under the standing delegation its proposal offers, which stops only where the maintainer must provide something.

Done when every approved task has merged, is parked with its reason briefed, or waits on the maintainer with its command; then the end of the session (session.md).

## Stop and ask the maintainer

At the proposal, and at the checkpoints in session.md. Beyond them, only where the work cannot go on without a decision: a brief that is wrong or contradicts itself; a design question triage did not settle; an issue that belongs with an open PRD or a running chain; an order the rules leave undecided; anything that weakens a sandbox; the loop looks broken rather than the task; any spend on paid evals (say roughly how many runs, on which model); anything on the maintainer's own machines or accounts; any write outside the maintainer's own repositories (an issue filed on another repository, a comment on another repository's issue or pull request), asked as its own question; the project's direction. Ask in the *Asking me to decide* shape of the repo's `CLAUDE.md` or `AGENTS.md`, where it has one ([references/briefs.md](references/briefs.md)). Ask about nothing you have not first prepared.

## Hard limits

- Write nothing to GitHub before the yes to the proposal, except a refresh of a tracking issue's rows (tracking.md), which records what is already so. In the scan session, the one proposal is the structural fix proposal, and its yes covers only the fixes it listed.
- After that yes too, every write rests on a delegation in force in the ledger or on the maintainer's words in this turn. A write the yes did not cover (a brief, a comment, a review, an edge, a merge, a release, a restart), such as one for an issue found while building, waits for the maintainer to ask for it or delegate it; the refresh of a tracking issue's rows is the one exception.
- Add `agent:implement`, `agent:fix` and `agent:merge` only where a delegation in force covers that task and that step. Add no other `agent:*` label but `agent:tracking`: `agent:allow-protected` is the maintainer's, named in a brief's text.
- Settle no design and slice nothing: an issue that needs design goes to the maintainer as `/grill-with-docs #N`, in a child session you open or their own, and one to slice as `/to-tickets #N`, in its own session. A grilling child session does no GitHub writes and changes no files; you write what it settled, and apply the doc changes it proposed, on the yes.
- Ask before closing an issue the proposal did not name, detaching a sub-issue, or removing an edge someone else set.
- Any write outside the maintainer's own repositories (an issue filed on another repository, a comment on another repository's issue or pull request) gets its own confirmation question, never bundled with another approval; a yes to a bundle that held it is no yes to it.
