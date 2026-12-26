# The readiness check

The check made on an issue before `agent:implement` goes on it: is it the loop's to build, at the
right level, briefed, and current. Run it by hand or from a skill; whoever adds the label runs it
first, so a stale brief is caught before a run is spent on it (#612 and #341 were
`ready-for-agent` on stale briefs).

> **Scope.** The same boundary as [`issue-tracker.md`](./issue-tracker.md): this file is for the
> **local, human-driven** work. No workflow reads it. It is not `implement:gate`, a workflow's first
> job, which checks the trigger and the issue's shape and never looks for a brief; do not call this
> check "the gate".

## What to read

The issue, its comments, its labels, its native links (parent, sub-issues, blocked-by) and any
linked pull request, read as [*Read an issue*](./issue-tracker.md#conventions) says.

**Briefed** means an *Agent Brief* comment, or a body that carries an *Acceptance criteria* heading
on an issue labelled `ready-for-agent`. The second is a `/to-tickets` slice: it carries its criteria
in its body and no brief comment, and it is agent-ready as published, so do not send it to
`/triage`. The rows after the unbriefed ones still apply to it, the stale-brief row wherever its
body has a dated *Where things are* part.

**A stale brief** is found with `git log <read-at>..origin/main -- <files>` after
`git fetch origin main`, where `<read-at>` is the commit the brief's *Where things are* says it was
read at and `<files>` the paths it names. A range catches what a date misses: commit dates carry
their author's offset. With no commit named, fall back to `--since=<brief date>`. A deleted file has
no new commits, so check each one still exists (`git cat-file -e origin/main:<file>`). The brief is
stale when a file it names is gone, or commits landed on one since it was read.

## The check

The first row that matches is the verdict. Report it, with its reason and its next step, and stop.

| Finding | Verdict and next step |
|---|---|
| Closed, a `wayfinder:*` ticket, or `agent:tracking` | **Not implementable**, and why. A tracking issue lists work and is never built itself: check its rows instead ([`ticket-shape.md`](./ticket-shape.md#what-a-tracking-issue-holds)). |
| Any other trigger label, or `agent:blocked`, on it, or an open linked PR | **Already running or stopped**: name the run or the PR. A stopped run's comment says the way on. |
| A sub-issue of a PRD, unless the check is going through that PRD's sub-issues | **Wrong level**: "Label the parent #P instead; it builds its sub-issues in order." A sub-issue of a tracking issue is not one: its parent is no parent to the gates ([issue shape](../../GLOSSARY.md#the-prd-chain)), so read on to the row its own shape matches. |
| `parked`, `needs-info` or `ready-for-human` | **Not the loop's now**: unpark it ([`parked`](./triage-labels.md#parked)), wait for the reporter's answer, or a person builds it. |
| A PRD parent | Labelled `needs-triage`: **Needs a brief**, "Run `/triage #N`." Otherwise, where each of its sub-issues passes this check, skipping the row about sub-issues and counting a blocker that is an earlier sub-issue of the same PRD as no wait: **Ready as a PRD**, or, with an open native blocker of its own, **Ready, but waits on #M**: "Add `agent:implement` once #M closes; implement refuses it until then." Otherwise name the sub-issues that do not pass, with each one's verdict. |
| Not briefed, with design questions open | **Needs grilling**: "Run `/grill-with-docs #N`." |
| Not briefed, the design clear, but too big for one pull request | **Needs slicing**: "Run `/to-tickets #N`." |
| Not briefed otherwise, or a bug nobody has reproduced | **Needs a brief**: "Run `/triage #N`." |
| Briefed, but labelled `needs-triage` | **Needs a brief**: it was sent back to triage after its brief was written. "Run `/triage #N`." |
| A stale brief | **Needs a brief**: "The brief predates <commit>, which changed <file>" (or "names <file>, which no longer exists"). "Run `/triage #N`." Add one line on what the newer commit means for the criteria: built already, in conflict, or only moved code. That line decides whether triage narrows the issue, closes it, or only re-points it. |
| An open native blocker | **Ready, but waits on #M**: "Add `agent:implement` once #M closes; implement refuses it until then." |
| Otherwise | **Ready**: "Add `agent:implement` to #N." |

A trigger label is one a run answers ([ADOPTING §3](../ADOPTING.md#3-labels)); `agent:tracking`
and `agent:allow-protected` start nothing, so neither reads as a running job.

**A grilling may find the issue too big for one pull request.** Then the session ends in
`/to-tickets` rather than a brief, and the PRD it publishes takes the issue's place: the issue is
closed into the PRD, or becomes its parent, and the check runs again on the PRD.

**A verdict of Ready is not permission to add `agent:implement`.** That stays the maintainer's
([*The one join*](./triage-labels.md#the-one-join-ready-for-agent--agentimplement-by-hand)).

Which issue goes first, among several that pass, is not this check's: see
[*When to block*](./issue-tracker.md#when-to-block-and-which-issue-goes-first), and
[`ticket-shape.md`](./ticket-shape.md#when-a-set-is-a-prd) for whether a set is one PRD or separate
issues.
