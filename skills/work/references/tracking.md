# A tracking issue: check its rows, then work them in order

A **tracking issue** (`agent:tracking`) follows separately merged issues and PRDs, its **rows**, in **the order** its blocked-by links give. `ticket-shape.md`'s *What a tracking issue holds* owns its shape; this file is how you work one. Read it at the pinned tag before the rows, where this session has not yet (SKILL.md, *Loop docs, on demand*); a row's readiness verdict reads the readiness check the same way, a row that is a PRD reads `GLOSSARY.md` (`## Glossary`, then *The PRD chain*) the same way, and the close below reads `issue-tracker.md`.

## Read its rows

- **Rows as native sub-issues** (#1068): `issues/<t>/sub_issues`, in list order. GitHub shows their progress; the body holds the goal and any rule the rows share, and no list to keep.
- **Rows as links in its body**: the issues and PRDs its list links, in order. The list is only a view of the rows' live state (ticket-shape.md calls it the progress list).

Derive each row's state from live data, never from the list: its labels, its blockers and what it blocks, its pull request (open, merged), and its readiness verdict. Where the list and the links disagree, the links are right. Done when every row has a state and a next step.

## Check, then refresh

Run *Check* (SKILL.md) over the rows, and expand from them as plan.md says. Then, for rows held as links, **refresh the list**: the one write that needs no yes, since it records what is already so. Log the session entry first (ledger.md).

- Replace only the list and its refreshed time. Read the body again just before writing, and keep everything else in it.
- An issue that `/to-tickets` made a PRD of is replaced by that PRD, in the same place.
- A row whose verdict is no stage (stopped, parked, waiting on its reporter, or a person's to build) keeps the stage it had, and its next step says what gets it moving.
- A wait no link records (a release, say) is kept until it is met.
- A row whose order, membership or label should change is a proposal (plan.md), not part of the refresh.

Rows held as sub-issues need no refresh. Done when the list, where there is one, matches live state.

## Propose, then work the rows

The proposal (plan.md) names the frontier from the rows: the first rows whose verdict is Ready, with no open blocker, that conflict with nothing in flight. One ready row is enough to start. It lists what waits on the maintainer: each such row with its command (`/grill-with-docs #N`, `/to-tickets #N`), and which can run in parallel sessions. With no ready row, say so, name the first command the maintainer should run, and stop.

**Rows that need grilling are dispatched to child sessions** before the proposal, as session.md's *Grillings: visible child sessions* says, on the maintainer's word:

- **Independent rows in parallel**: rows with no blocked-by link between them, whose decisions do not turn on each other's, each in its own visible child session at once.
- **Dependent rows in sequence**: a row blocked by another needing grilling, or whose design turns on its decisions, is opened only once that row's child session has reported back, with those decisions handed to it.

Each settled row is briefed by you into the proposal and joins the frontier once its readiness check says Ready; a row the grilling finds too big for one pull request waits on the maintainer with `/to-tickets #N`.

On the yes, build as session.md says, with these rules:

- **Pass over a row that is not ready**, and go on to the next row it does not block. Pick it up once its readiness check says Ready: look again after every merge and at every checkpoint.
- **At every checkpoint, list what waits on the maintainer**: each such row, with its command. A row that needs grilling can be dispatched to a child session there, as above.
- **Update a row as it moves**: building, pull request open, merged. With links, refresh the list; with sub-issues, GitHub does it. Adding, dropping or reordering rows is a question for the maintainer.
- **Each row keeps its own pull request and its own merge**, at its own checked head. Who decides each merge depends on the answer to the proposal: under a **standing delegation** over the rows (below), the agent does, on a clean check; otherwise the maintainer does, at checkpoint 2 for each row. The rows are never merged as one thing.

## A standing delegation over the rows

Where the plan is, or becomes, a tracking issue, the proposal offers two ways to build its rows, inside its one question ([briefs.md](briefs.md#the-proposal)): a **standing delegation** over the rows, or a **checkpoint per row**. Recommend one with one reason, leaning to the standing delegation: the maintainer said yes to the rows at the proposal, and a checkpoint per row asks it again with nothing new. Recommend a checkpoint per row only where a reason says so (a row on the risk list in session.md's *Hand-backs*, say). A bare "yes" grants what the question asks; where the recommendation is the delegation, the question says so, and the yes covers it. On the yes, record it in the ledger (ledger.md), with the maintainer's words.

**What it covers**, for each row in the order: run the readiness check again and queue it; watch it; check the hand-back at its exact head (session.md's *Hand-backs*); then act on the check without asking. Findings are posted as one review and a fix round is run (github.md's *Findings and fix rounds*, within its cap of 3); a clean check arms `agent:merge` at the checked head (github.md's *Merging*). Once the merge is read back, go on to the next row, with no checkpoint.

**A PRD row** is started as any PRD is (prd-chains.md): the loop chains its slices, and you go on to the next row when the PRD PR merges. The delegation covers the hold after slice 1 and the PRD PR's merge: a clean check of slice 1 releases the hold, and a clean check of the finished PRD PR arms its merge. Findings at the hold stop that row, as a design-level finding does.

**What stops it and asks**, only where the maintainer must provide something:

- a row that needs grilling or triage;
- a readiness failure you cannot resolve;
- a **design-level finding**: one whose fix needs a decision the brief does not settle, a wrong or self-contradicting brief included;
- a fix cycle that is not converging (github.md's *Findings and fix rounds*): the same finding back, a new finding each round, or a "no progress" park;
- findings, and no round you may add without asking (github.md's *Rounds this skill adds*: `AGENT_MAX_FIX_ROUNDS` is 0 or unreadable): ask at checkpoint 2 whether to run one.

Everything else SKILL.md reserves to the maintainer stays theirs under the delegation: releases, service restarts, writes outside the maintainer's own repositories, spend on paid evals, *Before merge, by a human* items, and `agent:allow-protected`. A row whose check lists a *Before merge, by a human* item, or whose brief names `agent:allow-protected`, waits for the maintainer.

**A stop halts only that row.** Brief it to the maintainer as checkpoint 2 or a parked task would be, then carry on with the rows it does not block or conflict with (plan.md's *Group and order*). Pick the stopped row up once the maintainer answers, still under the delegation.

**Withdrawal.** The maintainer can withdraw the delegation at any point: log the withdrawal in the ledger, naming the delegation entry, and work the remaining rows with a checkpoint each. It does not stop the work: "stop the delegation" and "stop the work" are different requests, and where the words leave it open, ask which.

Done when every row has merged: say so, and offer to close the tracking issue, comment first as `issue-tracker.md`'s *Close* says.
