# Triage labels

The skills speak in terms of five canonical triage state roles and two category roles. This file maps those roles to the actual
label strings used in this repo's tracker — and, because this repo also runs an agent loop, records
the **second** vocabulary those roles sit beside and how the two are joined.

> **Scope.** The same boundary as [`issue-tracker.md`](./issue-tracker.md): this file configures the
> **local, human-driven** skills. `/triage` reads it. No workflow reads it — the workflows read
> labels, and the `agent:*` half of the table below is described here only so the seam between the
> two vocabularies is written down in one place.

## The five canonical roles

Defaults, unchanged: each label string equal to its role name. These are the **state** roles.

| Label in mattpocock/skills | Label in our tracker | Meaning |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | Maintainer needs to evaluate this issue |
| `needs-info` | `needs-info` | Waiting on reporter for more information |
| `ready-for-agent` | `ready-for-agent` | Fully specified, ready for an AFK agent |
| `ready-for-human` | `ready-for-human` | Requires human implementation |
| `wontfix` | `wontfix` | Will not be actioned |

Beside them, upstream's `/triage` gives an issue a **category** role, also at its default string:

| Label in mattpocock/skills | Label in our tracker | Meaning |
| --- | --- | --- |
| `bug` | `bug` | Something is broken |
| `enhancement` | `enhancement` | New feature or improvement |

A triaged issue carries exactly one category role and one state role. `wontfix`, `bug` and
`enhancement` are GitHub's stock labels. The category goes on when the issue is filed, beside
`needs-triage` ([*Create an issue*](./issue-tracker.md#conventions)), and `/triage` corrects one that
was wrong at filing. It describes the issue, and does not pick the skill that comes first:

- **An issue that exists** goes by what it still needs: [the readiness check](./readiness-check.md)
  names its next step.
- **Unsure where to start**: the maintainer types `/ask-loop`.
- **A grilling ends with its issue agent-ready, in the same session**, while its decisions are still
  in context: `/triage #N` for an issue that exists, `/to-tickets` for a new one, `/to-spec` then
  `/to-tickets` for a build too big for one pull request. A grilled issue is never left
  `needs-triage`.

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label
string from these tables. Every label in them exists in this repo's tracker.

## Two vocabularies, not one

`docs/ADOPTING.md` §3 names this as a decision that has to be made explicitly rather than drifted
into. This is the answer.

| | What it says | Who writes it | Who reads it |
| --- | --- | --- | --- |
| **triage roles** (above) | *how well specified is this, and who should do it* | a human, `/triage`, or the `follow-ups` workflow on a stub it files (below) | humans, and the local skills |
| **`agent:*`** | *workflow state — what is running, or refused, right now* | the workflows, and a human at the two hands below: `agent:implement` and `agent:merge` | the loop's workflows |

They are **not merged, and neither is derived from the other.** A triage role is a judgement about
an issue; an `agent:*` label is a position in a state machine. An issue can sit at
`ready-for-agent` indefinitely and carry no `agent:*` label at all — that is the normal resting
state, not an unfinished transition.

The workflow-state labels are listed in `docs/ADOPTING.md` §3 and their transitions in
`GLOSSARY.md`; this file does not restate them, because a second copy is a second thing to keep in
step.

## The one join: `ready-for-agent` → `agent:implement`, by hand

This is the only place the two vocabularies touch **in that direction** — a triage judgement
authorising a workflow — and it stays a **human hand**. (They touch once in the other direction
too, where a workflow writes a triage label onto an issue it just created; that is the last of
the two sections after this one.) Not because automating it is hard, but because the two labels
authorise different things:

- `ready-for-agent` says *this issue is specified well enough that an agent could build it.*
  That includes acceptance criteria the loop can read: under a heading (or a bold label on its
  own line) containing "Acceptance criteria", or as `- [ ]` items in the issue body. The review
  checks each one it finds, and criteria anywhere else, under `## Done when` say, are never
  checked: the review only says it found none (#435).
  A brief writes those criteria as behaviour, keeps file names in a dated *Where things are* part
  outside that heading, and says what overlap it checked for. It blocks only on a real conflict
  or a staled brief, never a ready issue on an unscheduled one, and otherwise puts the dependency,
  then the more valuable, then the smaller issue first
  ([`issue-tracker.md`](./issue-tracker.md#before-a-brief-overlap-with-other-work)).
- `agent:implement` says *build it, now, on this repo, and open a PR.*

The gap between those is a decision about when and whether, which the triage judgement does not
contain. A promoter watching for `ready-for-agent` would collapse the two and turn every
well-written ticket into a running agent, which is not what triage was asserting.

Two mechanical reasons reinforce it:

- **A trigger label is on while its run works** (`ADOPTING.md` §3) and comes off when the run
  ends, however it ends, which is what makes a retry idempotent: a human re-adds the label
  deliberately. The one exception is a run the plan's usage limit stopped on the service, which
  keeps its label and resumes by itself after the reset, once per request (#635); that is the
  service finishing the request it was given, not a new one. An automatic promoter would re-add it automatically, and the idempotence is gone.
- **On a PRD parent the label is a cursor, not a one-shot.** The chain re-adds `agent:implement` to
  the parent after each slice closes, and stops by *not* re-adding it. A promoter writing the same
  label from a different rule would be writing into a live cursor.

`/to-tickets` applies `ready-for-agent` to every ticket in a batch and no `agent:*` label to any of
them — see [`ticket-shape.md`](./ticket-shape.md#labels), which is the instruction that makes that
so. Exactly one issue per batch is ever promoted, the parent, by a person.

## The second human hand: `agent:merge`, the merge decision

`agent:implement` is where a person authorises the loop's first transition. **`agent:merge` is where
a person authorises its last one**, and it is a human hand into the `agent:*` vocabulary in the same
sense: no triage label and no loop rule ever adds it to arm a pull request
([ADR 0009](../adr/0009-agent-merge-executes-the-human-decision.md)). It is not a join between the
two vocabularies, since no triage role sits on a pull request, but it belongs beside the one above
because it is the other place the loop waits for a person.

Adding it is the maintainer's **merge decision**, for the head it was added at, normally after
`/merge-check` reported that head merge-ready. The decision stays human and the execution moves:
the loop merges that commit, or clean merges of the base onto it, once it is current, green and
approved, and drops the label and asks the maintainer by name for a fresh check the moment the head
gains anything else. The loop re-adds the label only to re-start its own gate, on a head that is
already armed, and never to arm one: an automatic promoter here would be the loop deciding its own
merges, which is exactly the decision this label keeps with a person.

## The other join: a filed stub arrives `needs-triage`

The `follow-ups` workflow files the out-of-scope findings a review recorded, once the pull request
merges, and every stub it opens carries `needs-triage` and `pr-follow-up`. That is a **workflow
writing a triage label**, and it is the only place in the loop that happens.

It is a join rather than a merge of the two vocabularies, and it goes in the harmless direction:
the stub arrives as *work to judge*, never as work to do. Nothing files an `agent:*` label onto it,
so the gate *The one join* above describes is untouched — a stub becomes buildable exactly when a
person promotes it, like anything else on the tracker. Read the other way round, this is where the
loop's own gate now sits: the review agent raises the finding and cannot file it, the filing
workflow files it and cannot authorise it (`docs/parity.md` §10).

`pr-follow-up` is the provenance half: *this came from a reviewer rather than from a person*, and
it is also the candidate filter the duplicate check lists on, so a stub that loses it is a stub the
next merge cannot see. Both labels exist in this repo. A repository without them gets the stub
filed unlabelled, with a warning from the runner saying so; these are the lines that create them,
the same as `docs/ADOPTING.md` §3 gives:

```bash
gh label create "pr-follow-up"    --color D4C5F9 --description "Filed from a merged PR's review by the follow-ups workflow"
gh label create "needs-triage"    --color D93F0B --description "Maintainer needs to evaluate this issue"
```

The strings are fixed in the runner rather than configurable, which is the cost of the join: a
tracker that spells its triage label differently gets `needs-triage` beside its own vocabulary
rather than inside it. `docs/ADOPTING.md` §3 says the same thing to an adopter, and the two files
are held to the same colour and description by a test.

## `agent:queued`, retired

Retired in #204. It was declared here for one job: marking a top-level issue that is specified and
authorised but waits on another. It was written by a human, read by nothing, and removed by nothing,
because the workflow that would have consumed it, `promote-queued`, was never built.

Native "blocked by" links do that job, and something reads them. `implement` and `implement-prd`
refuse an issue whose blocker is still open, naming the blocker, and a human re-adds
`agent:implement` once it closes. Inside a PRD the chain already holds the ordering in the parent's
sub-issue list. So a label saying the same thing is only one more thing that can go stale against
the link. Do not create it. It is still present in this repo, its description saying it is read by
nothing, until the maintainer deletes it; where any repository has it, it can be deleted.

## `parked`

A judgement, like the five roles, and nothing in the loop reads it. It marks an issue that only an
outside adopter needs while the loop is its maintainer's own tool
([ADR 0001](../adr/0001-personal-tooling-before-productising.md)). It sits **beside** an issue's
triage role rather than replacing it: an issue keeps `ready-for-agent` if it had it, and `parked`
says nobody promotes it until the ADR's revisit conditions are met. Removing the label is how an
issue gets unparked.

```bash
gh label create "parked"          --color BFBFBF --description "Adopter-facing; paused while the loop is personal tooling (docs/adr/0001)"
```

## `agent:tracking`, the tracking-issue marker

One label of the loop's own, documented here because a person or a skill adds it, as with the
triage roles, rather than a run. It marks a **tracking issue**: one issue listing several
separately merged issues and PRDs, in order, so a person or `conduct` can work through them. Its
rows are links in its body or its native sub-issues: the label keeps the loop from reading it as a
PRD ([issue shape](../../GLOSSARY.md#the-prd-chain)). A tracking issue is never built itself.

| Label | On | Added by | Means |
| --- | --- | --- | --- |
| `agent:tracking` | a tracking issue | a person, or the skill that writes the tracking issue | A list of other issues, worked through in order. Never built itself. |

No run answers it, adds it or takes it off, and adding it starts nothing. **Both implement
workflows refuse an issue carrying it**, blocked, after the closed-issue check and beside the
`wayfinder:*` refusal below: the refusal says to add `agent:implement` to the issues it lists
instead. `init` creates it ([ADOPTING §3](../ADOPTING.md#3-labels)), and `doctor` does not demand it.

## The `wayfinder:*` planning labels

A third, small vocabulary, written by `/wayfinder` and by hand. These mark **planning artifacts**:
work that decides what to build, as opposed to work that builds it.

| Label | On | Means |
| --- | --- | --- |
| `wayfinder:map` | the map issue | The map itself: Destination, Notes, Decisions so far, Not yet specified, Out of scope. Holds the child tickets as sub-issues. |
| `wayfinder:research` | a child ticket | An open question to be answered from sources, not code. |
| `wayfinder:prototype` | a child ticket | A throwaway build to answer a design question. |
| `wayfinder:grilling` | a child ticket | A decision to be stress-tested before it is committed to. |
| `wayfinder:task` | a child ticket | A concrete step within the map that is not itself the feature. |

All five exist in this repo, each with the description "Planning artifact; never implementable".

**No `wayfinder:*` issue is ever implementable, and both implement workflows refuse one on sight.**
The refusal matches on the **prefix** — `select(startswith("wayfinder:"))` — not on the list above,
so it already holds for any label added to this table later, and held before any of them existed.
A refused run applies `agent:blocked` rather than leaving the trigger label to be re-added, since
re-labelling would only reproduce the same refusal.

The refusal says: *"Label the issues they produce instead."* That path is:

1. `/wayfinder` resolves the map's tickets and records the answers in Decisions so far.
2. `/to-spec` runs off the resolved map and produces a PRD. **File the PRD as a top-level issue**
   and link the map from its body — a PRD that is itself a sub-issue of the map is refused by
   `agent-implement-prd` and deferred away by `agent-implement`, so `agent:implement` would do
   nothing at all ([`ticket-shape.md`](./ticket-shape.md#verify-natively-before-labelling-anything),
   item 5).
3. `/to-tickets` publishes the slices under that PRD, in dependency order, each `ready-for-agent`
   ([`ticket-shape.md`](./ticket-shape.md)).
4. A human adds `agent:implement` to the PRD.
5. Once the slices are published and verified natively **and every child ticket is closed**,
   **close the map**: `gh issue comment <map> --body "Sliced into PRD #<prd>"`, then
   `gh issue close <map> --reason completed`, comment first as in
   [*Close*](./issue-tracker.md#conventions). After `/to-tickets`, not before: slicing is the
   map's last consumer and the step most likely to surface a decision the PRD under-specifies, and the map is where that ticket would go.
   An open child under a closed map is not a state this path produces — the frontier query reads
   children regardless of the map's own state, so a later `/wayfinder` session would be handed a
   frontier on a route that has left planning. Close the child, or reopen the map.

**A map that ends in standalone issues takes no PRD.** Some maps find a *set* of independent
changes rather than one feature. Profiling the loop (#267) is the first: each of its decisions
produced its own fix. These are filed as they surface: top-level issues, never sub-issues of the
map, each linking it, and each triaged on its own. Steps 2 and 3 do not apply, because a PRD over
unrelated changes would chain them into one sequence for no reason, and step 4 becomes promoting
each issue as its turn comes. Step 5 still holds, with its precondition unchanged: close the map
once every child ticket is closed, and say what it produced instead of naming a PRD, in the
comment posted before closing (`--body "Produced top-level issues; no PRD"`).

Closing is bookkeeping, not disposal. **A map and its tickets are never implementable at any point
in their lives** — that is what the refusal above is about, and it holds whether they are open or
closed. They remain the record of why the PRD, or each standalone issue, says what it says,
reachable from that issue's body link and from GitHub's own back-reference on the map. They are not a queue that eventually drains into
the loop.

Child tickets close earlier and one at a time, as they are answered:
[`issue-tracker.md`](./issue-tracker.md#wayfinding-operations)'s *Resolve* operation closes each one
and appends a pointer to Decisions so far, and the **frontier query reads the map's open children**
to find the next one. So issue state carries information here — an open child is an unanswered
question, and an open map is a route still planning: not yet sliced into a PRD, or, for a map that
ends in standalone issues, with a child ticket still open. Neither reads on promotion: step 4 is a
scheduling decision, and a map whose slices or issues are waiting for one has already finished its
own job.
