# Plan: expand, brief, group, order, propose, write

After *Check* (SKILL.md): every issue in the set has one readiness verdict and one next step, and every follow-up finding has its verdict (verify.md). You plan; you settle no design and slice nothing. An issue that needs either stays in the plan as a row naming the session that will do it: `/grill-with-docs #N` or `/to-tickets #N`. A grilling run in a child session before the proposal ([session.md](session.md#grillings-visible-child-sessions)) brings its decisions back; brief the issue from them here, as a triaged one.

## Expand

The seed is where you start, not the edge of the work. From each issue in the set, look outward three ways:

- **By link**: its native blockers, what it blocks, and its parent. A slice brings its PRD; a member of a tracking issue brings that tracking issue.
- **By file**: the files its brief's *Where things are* names (or, with no brief yet, its words checked against the code), then every open issue, open PR and PRD touching one of them.
- **By area**: the open issues in its top-level folder or domain area (areas.md); for a follow-up issue, the other follow-up issues whose findings land in the same area, and any tracking issue they fit.

Run the readiness check, and verify.md for a follow-up, on each issue found. Done when every issue found is listed with how it was found and its verdict. What expansion found is a recommendation in the proposal, never part of the plan until the maintainer says so.

## Resolve the mix

- **Containers flatten.** A tracking issue contributes its rows; a PRD stays one task holding its slices.
- **Redundant**: two issues asking for one change, or an issue `main` or an open PR already does. Propose closing one with the evidence, or folding it into the other's brief.
- **Conflicting**: two issues whose changes cannot both stand, or one issue in two containers (an issue has one parent). Give the options and recommend one.

Done when every overlap is resolved in the proposal or asked as a question.

## Brief, relate, group and order

1. **Brief the small ones.** An issue whose next step is `/triage` is briefed by [triage.md](triage.md), all of them in one parallel dispatch, posting nothing. One that turns out to hold an open design question, or to be too big for one pull request, takes that verdict instead. Choose each sub-agent's model and effort by risk (Opus for the risk list in session.md's *Hand-backs*, Sonnet otherwise; more effort where the brief decides a design), and say which you chose and why. Done when each has a draft brief or a changed verdict.
2. **Batch the follow-ups** that verify.md calls batchable, as it says. Done when every batchable finding is in one batch.
3. **Relate.** For each pair, record what ties them: a native link; a real dependency; a shared paid check; shared files, from the briefs' *Where things are*. Add the open PRs and PRDs touching those files. Done when every pair is classed independent, ordered (and which way), or must merge together.
4. **Group and order**, by `ticket-shape.md`'s *When a set is a PRD* and `issue-tracker.md`'s *When to block, and which issue goes first*. Read each at the pinned tag now, where this session has not yet (SKILL.md, *Loop docs, on demand*); *Write* below uses both. Where a set is a PRD, read the loop's `GLOSSARY.md` (`## Glossary`, then *The PRD chain*) the same way.
   - A PRD holds every open blocker of its members, since the chain refuses a sub-issue blocked from outside. It is created once every member is briefed; until then each member keeps its own row, naming the PRD it will join.
   - Order the items so that every edge points backwards, with what can go to the loop soonest first where nothing else decides it.
   - Two tasks **conflict** when they touch the same files (their briefs' *Where things are*, and open pull requests' files) or one would stale the other's brief: the later one waits until the first merges.

   Done when every issue is in one PRD or stands alone, and no edge points forward.

## Propose, then wait

One message, in [briefs.md](briefs.md#the-proposal)'s shape:

- the plan as the tracking issue it will be (or the single task), each row with its stage, what it waits on and its next step, in build order;
- each PRD: its title, its members in order, and why they must merge together; each new edge and label change, with its reason;
- with follow-ups in the set, their verdicts, numbered, as verify.md's *The proposal* gives them, and the batches;
- what expansion found, as recommendations, and "just what I gave you" as an option;
- each doc change a grilling child session proposed (session.md's *Grillings*), as it came back, with the issue it came from;
- the questions triage brought back, and any order no rule settles, each in the asking shape;
- each issue left out, and why; what waits on the maintainer, each with its command (`/grill-with-docs #F`, `/to-tickets #G`), and which can run in parallel sessions;
- where the plan is or becomes a tracking issue, **both ways to build its rows**: a standing delegation over them (implement, fix rounds and merge each row as it comes back, stopping only where the maintainer must provide something), or a checkpoint per row, with your recommendation and its one reason, leaning to the delegation ([tracking.md](tracking.md#a-standing-delegation-over-the-rows));
- **where to build**: in this session, or plan only here and build in a fresh one. Where this session has consumed significant context before the proposal (extensive grilling, triage, brief-writing), recommend plan only, with the handoff line "start `/work #T` in a fresh session"; where it is light (the seed was a tracking issue, its rows already briefed), recommend building here. A fresh session picks up the standing delegation from the ledger, confirms it, and builds with a full context window.

It ends on one question, asking for what you recommend: write this plan and build it, one task at a time, in this order (for a tracking issue, under the standing delegation or with a checkpoint per row, as you recommend)? Where you recommend plan only, the question asks for that instead: write this plan, build nothing here, and (for a tracking issue) grant the standing delegation or a checkpoint per row for the fresh session to build under. The other answers follow as options: "plan only" (write, build nothing) or building here, and "just check it" (write nothing). The delegation or the checkpoints are part of the question, never a second ask. A bare "yes" grants what the question asks: where it asks for the delegation, the yes covers it. A reply of "plan only" to a question that asked to build here grants no delegation: the fresh session offers the two ways again in its own proposal. **Write nothing to GitHub before the yes.** Record the yes in the ledger as a delegation, with the tasks and the order, and, where the maintainer granted the standing delegation, the tracking-issue delegation entry (ledger.md), also on "plan only", so the fresh session finds it. Done when the maintainer has answered.

## Write

On the yes, log the session entry (ledger.md), and read `triage-labels.md` at the pinned tag where this session has not yet (SKILL.md, *Loop docs, on demand*): every label below and the PRDs' `ready-for-agent` follow it. Then write in this order:

1. **The briefs and their labels**: each as an *Agent Brief* comment, by [triage.md](triage.md)'s step 4; each follow-up batch as a new issue, by verify.md.
2. **The PRDs.** Create the parent, top-level and `ready-for-agent`, with a body that tells one slice's implementer what the set is, why these issues go together in this order, and a link to each. Attach the existing issues as its sub-issues one at a time, in execution order: each attach appends, and the list is the order the chain builds in. They are attached, never recreated, so their briefs and history stay.
3. **The edges.**
4. **The tracking issue**, when the plan holds two or more tasks: created as `ticket-shape.md`'s *What a tracking issue holds* says. Hold its rows as native sub-issues where the pinned release's `ticket-shape.md` says *A row may be a sub-issue* and no row already has a parent; otherwise as links in its body. A plan of one task needs none.
5. **The follow-up closes and comments**, in verify.md's order, so no issue closes pointing at a brief that does not exist yet.
6. **The doc changes** a grilling proposed and the yes approved, each as the proposal showed it.

The labels you add are triage ones, on what they approved, and `agent:tracking`. Ask first, each time, before closing an issue the proposal did not name, detaching a sub-issue, or removing an edge someone else set.

**Verify natively.** Run `ticket-shape.md`'s *Verify natively before labelling anything* on every PRD (github.md has the endpoints), and read back every edge and every row. Repair a PRD's order with the priority endpoint, never by recreating.

Done when every approved write is read back from GitHub, and every check passes. On "plan only" or "just check it", end with the hand-over: the tracking issue or the single task, what the loop can build now, and what waits on the maintainer with its command. Otherwise go on to session.md.
