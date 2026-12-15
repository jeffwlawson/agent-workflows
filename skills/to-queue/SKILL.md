---
name: to-queue
description: "Turn issues into an ordered queue for the agent loop: check whether one issue is ready, or take a named set or a whole area, group what must merge together into PRDs, order the rest on a tracking issue, and name the next command for each."
disable-model-invocation: true
---

# To queue

You turn issues into a **queue**: what to build, in what order, and what each item still needs before the loop can build it. Then you stop. `conduct`, or the maintainer by hand, works the queue; you touch no pull request and watch no run.

You plan; you settle no design and slice nothing. An issue that needs either is a row naming the session that will do it.

`agent:implement` is the maintainer's to add, or `conduct`'s on their word. A Ready verdict names it as the next step; asked to add it yourself, hand back the command or `/conduct #N`.

## Before the first action

1. **Two sources of rules.** They own everything this skill applies, and where they differ from it, they win. Read both now.
   - **The repo** (`<owner>/<repo>` from `git remote -v`): its `CLAUDE.md` or `AGENTS.md` and its `docs/agents/`, for its own conventions, labels and how to ask the maintainer. A repo may have neither; the loop's copies below then stand in.
   - **The loop**, at the release this repo runs: the `@v<tag>` on the `uses: jeffwlawson/agent-workflows/…` lines of its `.github/workflows/` callers on the freshly fetched default branch (`git fetch origin`, then `git show origin/<default>:.github/workflows/<caller>`), since a working copy can be a release behind. Read these files at that tag (`gh api 'repos/jeffwlawson/agent-workflows/contents/<path>?ref=v<tag>' -H 'Accept: application/vnd.github.raw'`), because the running loop behaves as that release does, even in agent-workflows itself, whose `main` is ahead of its pin:
     - `docs/agents/readiness-check.md`: the **readiness check**, each verdict with its next step.
     - `docs/agents/ticket-shape.md`: when a set is a PRD, the PRD shape, what a tracking issue holds, and *Verify natively*.
     - `docs/agents/issue-tracker.md`: native relations and the database-id trap, *Before a brief*, *When to block, and which issue goes first*.
     - `docs/agents/triage-labels.md`: the label vocabularies.
     - `GLOSSARY.md`: its `## Glossary`, then only *The PRD chain*.

   Where the repo's own `docs/agents/` file and the loop's differ, the repo's wins for its labels and conventions, and the loop's wins for what the loop does. Where the tag has no `readiness-check.md`, the pinned release is older than this skill: say so, and stop.
2. **GitHub access.** Read [references/github.md](references/github.md) before the first call.

## What you were given

| Given | Do |
|---|---|
| One issue, or a PRD parent | Run the readiness check on it, report the verdict with its reason and next step, and stop. Write nothing. |
| A tracking issue | [*Refresh*](#refresh-a-tracking-issue). |
| Two or more issues | [*Build a queue*](#build-a-queue). |
| An area, in words, or nothing | [references/areas.md](references/areas.md) gathers the set, then *Build a queue*. |

## Build a queue

1. **Check.** Run the readiness check on every issue. One that is not implementable, already running, or the wrong level leaves the set, and the proposal says why. Done when every issue has one verdict and one next step.
2. **Brief the small ones.** An issue whose next step is `/triage` is triaged here, by [references/triage.md](references/triage.md), all of them in one parallel dispatch. One that turns out to hold an open design question, or to be too big for one pull request, takes that verdict instead. Done when each has a draft brief or a changed verdict.
3. **Relate.** For each pair, record what ties them: a native link; a real dependency; a shared paid check; shared files, from the briefs' *Where things are*, or, where there is no brief yet, from the issue's words checked against the code. Add the open PRs and PRDs touching those files. Done when every pair is classed independent, ordered (and which way), or must merge together.
4. **Group and order**, by `ticket-shape.md`'s *When a set is a PRD* and `issue-tracker.md`'s *When to block, and which issue goes first*.
   - A PRD holds every open blocker of its members, since the chain refuses a sub-issue blocked from outside. It is created once every member is briefed; until then each member keeps its own row, naming the PRD it will join.
   - Order the items so that every edge points backwards, with what can go to the loop soonest first where nothing else decides it.

   Done when every issue is in one PRD or stands alone, and no edge points forward.
5. **Propose, then wait.** One message:
   - the queue as the progress list it will be, each row with its stage, what it waits on and its next step;
   - each PRD: its title, its members in order, and why they must merge together;
   - each new edge and label change, with its reason;
   - the questions [references/triage.md](references/triage.md) brought back, and any order no rule settles, each in the asking shape below;
   - each issue left out, and why.

   **Write nothing to GitHub before their yes.**
6. **Write**, on their yes, in this order: the briefs and their labels; the PRDs; the edges; the tracking issue.
   - **A PRD:** create the parent, top-level and `ready-for-agent`, with a body that tells one slice's implementer what the set is, why these issues go together in this order, and a link to each. Attach the existing issues as its sub-issues one at a time, in execution order: each attach appends, and the list is the order the chain builds in. They are attached, never recreated, so their briefs and history stay.
   - **A tracking issue**, when the queue holds two or more items: created as `ticket-shape.md`'s *What a tracking issue holds* says. A queue of one item needs none.
   - **The labels you add** are triage ones, on what they approved, and `agent:tracking`.
   - **Ask first**, each time, before closing an issue, detaching a sub-issue, or removing an edge someone else set.
7. **Verify natively.** Run `ticket-shape.md`'s *Verify natively before labelling anything* on every PRD (github.md has the endpoints), and read back every edge and every row's link. Repair a PRD's order with the priority endpoint, never by recreating. Done when every check passes.
8. **Hand over**, then stop. One message: the tracking issue or the single item; what the loop can build now; what is waiting on the maintainer, each with its command, and which of those can run in parallel sessions; `/conduct #T` to work the queue; and `/merge-check <PR>` before the merge of each PR the loop hands back, where they work it by hand.

## Refresh a tracking issue

Rebuild its progress list from live state, as `ticket-shape.md`'s *What a tracking issue holds* says: run the readiness check on each open row, and read its labels, links and pull request. This is the one write that needs no yes, since it records what is already so.

- Replace only the progress list and its refreshed time. Read the body again just before writing, and keep everything else in it.
- An issue that `/to-tickets` made a PRD of is replaced by that PRD, in the same place.
- A row whose verdict is no stage (stopped, parked, waiting on its reporter, or a person's to build) keeps the stage it had, and its next step says what gets it moving.
- A row whose order, membership or label should change is a proposal (*Build a queue*, step 5), not part of the refresh.
- When every row has merged, say so and offer to close it.

Then answer **what to do next**: the first command the maintainer should run, the others that can run in parallel with it, and what `conduct` can build now.

## Stop and ask the maintainer

- A brief is wrong or contradicts itself, or the code makes an issue's claim false.
- An issue belongs with an open PRD or a chain already running: an issue has one parent, and a running chain's list is a queue being consumed.
- An overlap or order that the rules leave undecided, or a member blocked by an issue outside the set: add it, or the member waits.

Ask in this shape (the *Asking me to decide* section of the repo's `CLAUDE.md` or `AGENTS.md`, where it has one): the stake in one sentence, the question, one recommendation with one reason. When they ask for it plainer, give what each side gains and loses and what common practice is, then the recommendation again.
