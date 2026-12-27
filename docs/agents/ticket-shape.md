# Ticket shape: a parent PRD with sub-issues

How `/to-tickets` publishes a batch of slices into this repo's tracker — the question
`docs/agents/issue-tracker.md` deliberately left open until jeffwlawson/winget-manifest-lint#93.

> **Scope.** The same boundary as `docs/agents/issue-tracker.md`: this file configures the
> **local, human-driven** skills. No workflow reads it. What a workflow *does* read is the result —
> the issue hierarchy this file tells you to build. `agent-implement-prd.yml` walks it on every
> `agent:implement` event.

## The shape

```
#100  parent PRD          ← body is the /to-spec output; label: ready-for-agent
 ├── #101  slice 1        ← sub-issue, ready-for-agent
 ├── #102  slice 2        ← sub-issue, ready-for-agent, blocked-by #101
 └── #103  slice 3        ← sub-issue, ready-for-agent, blocked-by #102
```

Two relationships, doing different jobs:

- **parent / child** — containment. Every sub-issue is built as commits on one PRD branch and
  reviewed on its own, as a round of one PRD PR per parent that collects them and that a human
  merges once — and it is the work-list `agent-implement-prd` walks.
- **`blocked-by`** — ordering, and the machine-readable record of *why* the order is what it is.

Both are **native** GitHub relations, not prose in a body. Why that distinction is load-bearing —
what a consumer can and cannot see — is in
[`issue-tracker.md`](./issue-tracker.md#native-relations-sub-issues-and-blocking), with the
mechanics for setting both.

Upstream now carries both relationships natively. That is recent, and this file was written
before it. **History, as of 2026-08:** upstream carried both as body prose, not natively.
jeffwlawson/winget-manifest-lint#93 checked `mattpocock/course-video-manager` on 2026-08-07 — its
newest feature at the time, issues 1514–1518 — and found mattpocock/course-video-manager#1517 with
`## Parent` → `#1514` and `## Blocked by` → `- #1516` written into its body, while the API reports
`parent: null`, `blocked_by: 0` and no sub-issues on mattpocock/course-video-manager#1514
(re-verified 2026-08-08). That was the `/to-tickets` defect mattpocock/skills#513 recorded, seen from
the outside, and it was what this file first existed to correct.

**Upstream moved on 2026-10-06** (mattpocock/skills `cffab50`): `/to-tickets` now uses native
blocking and, when its source is an existing issue, attaches each ticket to it as a sub-issue, and
it publishes in dependency order, blockers first. mattpocock/skills#262, #513 and #554 are all
closed. What this file still adds is what upstream does not promise: that the sub-issue list is the
execution order the chain walks, and that no ticket carries a workflow trigger label. Every ticket
carries `ready-for-agent`, as upstream's do.

## When a set is a PRD

A set of issues is **a PRD when its pieces only make sense merged together**: one branch, one pull
request, one merge. A piece that leaves the code half-done, or that nobody would merge without the
rest, is a slice.

Pieces each worth merging alone stay **top-level issues**, ordered by native blocked-by links
([*When to block*](./issue-tracker.md#when-to-block-and-which-issue-goes-first) decides the
direction), and two or more of them are followed on a tracking issue
([below](#what-a-tracking-issue-holds)). A PRD would chain them onto one branch and one pull
request, so a change owing its own check, such as a review-prompt change and its eval, could no
longer be judged or merged alone.

**A shared area alone never makes a PRD.** Four changes to the same prompt, each worth merging, are
four issues, blocked one on another where they conflict. A tracking issue's row may itself be a
PRD.

## What a tracking issue holds

A **tracking issue** follows a set of separately merged issues and PRDs to the end. It is never
built itself, and both implement gates refuse it
([`triage-labels.md`](./triage-labels.md#agenttracking-the-tracking-issue-marker)). It holds:

- **The label `agent:tracking`.**
- **Where the set is heading**: the outcome once every row has merged.
- **Any rule the rows share**, such as an order they must merge in, or a check each one owes.
- **Its rows**, in order: each issue or PRD it follows, as a native sub-issue or as a link in its
  body. Prefer sub-issues: GitHub shows their progress, and the list cannot drift from the rows.
- **While its rows are links, the progress list**: one row per issue or PRD, in order, each with
  - its stage: *needs grilling*, *needs slicing*, *needs a brief*, *ready*, *building*, *PR open*
    or *merged* (the first four are the [readiness check](./readiness-check.md)'s verdicts);
  - what it waits on: an open blocker, a decision, or something GitHub has no link for, such as a
    release;
  - its next step, as the exact command (`/triage #N`, or "add `agent:implement` to #N").

  The list says when it was last refreshed.

**A row may be a sub-issue**, since the label keeps the loop from reading the tracking issue as a
PRD ([issue shape](../../GLOSSARY.md#the-prd-chain)). An issue has one parent, so a row moving into
a PRD is removed from the tracking issue first.

**The blocked-by links hold the order**, and `implement` reads them. Where rows are sub-issues, the
sub-issue list's order decides the rest; nothing reads that list, so reorder it by dragging. The progress list is only a
view, rebuilt from the rows' labels, links and pull requests whenever it is refreshed; where the two
disagree, the links are right and the list is stale. A refresh keeps a wait no link records until it is
met, since nothing else holds it; the order between issues stays in the links.

**It closes when its last row merges**, comment first as in
[*Close*](./issue-tracker.md#conventions).

## Creation order is execution order

The load-bearing detail, and the one that is easy to get wrong while getting the shape right.

`agent-implement-prd.yml` targets *the first open sub-issue not yet built on the PRD branch, in the
order the sub-issues API returns them*. It **never reorders by `blocked-by`.** That is only safe
because the sub-issues are *created* in dependency order — the topological sort happens once, at
publish time, here.

The edges are read once, as a check rather than a schedule (PRD #222): before the first slice is
built, a list whose order contradicts them, or a sub-issue blocked by an issue outside the PRD, is
refused with the links named, and nothing is built. That catches a wrong order while it costs a
reorder; it does not fix one. Sequence the `gh issue create` calls yourself, blockers first, one at
a time — a parallel publish has no defined order, which is the same bug arriving by accident, and
a refusal at the first label is still a round trip. (The other direction is settled too: the chain
does not sort by the edges; fix the publish order instead.)

**Why the chain does not simply read the edges**, and why the two blocker checks that *do* exist
sit where they do, is
[`docs/parity.md` §2a](../parity.md#containment-transfers-authorisation-sequencing-does-not):
containment transfers authorisation, sequencing does not. Read it before proposing that the chain
check blockers per slice — it has come up before, once from the author of the rule itself. Since
PRD #222 sub-issues stay open until the PRD PR merges, so a link between two slices never clears
while the chain runs, and a per-slice check would refuse every slice after the first.

**What the API returns is a position, not a timestamp.** Each sub-issue holds a place in the
parent's list; creating one appends it, which is why publishing in order is enough. But the place
is editable — by dragging in the parent's UI, or through the sub-issue priority endpoint
([`issue-tracker.md`](./issue-tracker.md#native-relations-sub-issues-and-blocking)). So the order
is also *reorderable after the fact*, which is the repair below, and the hazard: dragging a
sub-issue in the parent
rewrites the execution order of a chain that has not run yet, silently and with no other effect
visible anywhere.

## Labels

| Issue | `/to-tickets` gives it | It never gets |
|---|---|---|
| the parent PRD | `ready-for-agent` | — (a human adds `agent:implement` later, deliberately) |
| each sub-issue | `ready-for-agent` | any `agent:*` label, ever |

`ready-for-agent` is triage's "fully specified", and a slice that isn't fully specified isn't a
slice yet — so every ticket in the batch carries it, which is `/to-tickets`' own default. That
default holds only because `/to-tickets` slices a spec the maintainer already grilled or approved;
an issue filed any other way starts as a stub ([`issue-tracker.md`](./issue-tracker.md#conventions)). Only the
**parent** is ever promoted to `agent:implement`, by a human, and that single label starts the
whole chain. See [`triage-labels.md`](./triage-labels.md) for why that promotion stays a human
hand, and for the two vocabularies it joins.

Labelling a sub-issue `agent:implement` does not fork the chain — `agent-implement.yml` refuses any
issue with a parent other than a tracking issue, and says to label the parent instead — but it is a refusal, not a plan. Don't
rely on it.

No label marks a waiting issue either. Dependencies between top-level issues are native "blocked
by" links, which `implement` reads and refuses on while a blocker is open; the `agent:queued`
label that once stood for them is retired (#204). Within a PRD the ordering is already carried by
creation order, and the chain does not need to be told to wait: it builds the next slice only once
the last one's round on the PRD PR has ended on an approval.

## Publishing

`gh issue create` prints the new issue's URL as its last line; everything below keys off that.
`--parent` and `--blocked-by` need a recent `gh`; on an older one the same two relations are REST
endpoints. Both forms, and the database-id trap that comes with the endpoints, are in
[`issue-tracker.md`](./issue-tracker.md#native-relations-sub-issues-and-blocking).

```bash
new() { basename "$(gh issue create "$@" | tail -n1)"; }

# 1. The parent. Its body is the /to-spec output, unedited. No --parent of its own: a nested
#    PRD is refused by the chain, even when the /to-spec ran off a /wayfinder map.
prd=$(new --title "Adopt the PRD tier" --body-file spec.md --label "ready-for-agent")

# 2. The slices, one command per slice, in dependency order — blockers first.
s1=$(new --parent "$prd" --label "ready-for-agent" \
        --title "Slice 1: …" --body-file slice-1.md)
s2=$(new --parent "$prd" --label "ready-for-agent" --blocked-by "$s1" \
        --title "Slice 2: …" --body-file slice-2.md)
s3=$(new --parent "$prd" --label "ready-for-agent" --blocked-by "$s2" \
        --title "Slice 3: …" --body-file slice-3.md)
```

A slice may take more than one blocker. Edges only ever point *backwards*, at slices already
created — a forward edge means the order is wrong.

**Without those flags**, create each slice plainly and attach it with the two `POST` endpoints in
`issue-tracker.md`, still one slice at a time. Two consequences of that path belong here rather than
there:

- The **sub-issue** attach is the one that matters — it is the relation the chain walks. Miss it
  and the PRD has zero sub-issues: the chain defers, `agent-implement` takes the parent as a
  standalone issue, and one run implements the whole spec.
- Attaching a sub-issue **appends** it to the parent's list exactly as `--parent` does, so calling
  the endpoint slice by slice, blockers first, still gives execution order.

**Only publish slices you intend this chain to run.** The chain implements *every* open sub-issue,
so a slice parked as "maybe later" is a slice the chain will build.
jeffwlawson/winget-manifest-lint#91 had to be detached from jeffwlawson/winget-manifest-lint#87 for
exactly that reason. Park it as a standalone issue and link it from the PRD body instead.

## Verify natively before labelling anything

Not optional, and not a formality, though cheaper to pass than it was. Until 2026-10-06 upstream's
`/to-tickets` did not reliably emit native relations: as of jeffwlawson/winget-manifest-lint#93
(2026-08-08), mattpocock/skills#513 recorded it writing a prose `Blocked by:` line instead, so a
batch could look perfect in the issue bodies and carry no edges at all. Upstream `cffab50` fixed
that, and the issues tracking it are closed. The check stays because it is cheap, because a batch
created some other way, or by an older install of the skill, can still carry prose edges that read
the same as native ones, and because it checks the one thing upstream never promises: that the
sub-issue list is in the order the chain must build it. Only the API tells you which you got.

Re-read all three, and read them the way the workflow does:

```bash
# The work-list, in the order the chain will walk it. This is the whole scheduling policy.
# `parent` on the PRD itself must come back null — see 5 below.
gh issue view "$prd" --json subIssues,parent,labels

# Per slice: the parent link, the edges, and that no agent:* label crept in.
gh issue view "$s2" --json number,parent,blockedBy,labels
```

For the authoritative check, run the query `agent-implement-prd.yml` runs — same connection, same
page size, same order:

```bash
gh api graphql -f owner=jeffwlawson -f name=winget-manifest-lint -F number="$prd" -f query='
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        subIssues(first: 100) { totalCount nodes { number title state } }
      }
    }
  }'
```

What to check, in order of how expensive it is to get wrong:

1. `nodes` lists every slice, **in dependency order**. This is the execution order. Nothing else
   sorts it.
2. Every slice has `parent` set to the PRD. A slice that missed the parent link is invisible to the
   chain — the PRD finishes without it, and nothing reports a gap.
3. Every slice after the first has the `blockedBy` edge the order implies.
4. `labels` is `ready-for-agent` and nothing else.
5. **The PRD's own `parent` is null**, or a tracking issue. The one item on this list that fails loudly rather than
   silently, which is why it is last — and the one that costs the most to fix afterwards. A PRD
   that is itself a sub-issue is refused by `agent-implement-prd` ("this PRD is itself a sub-issue
   of #N … Flatten the hierarchy") and deferred away by `agent-implement`, so `agent:implement`
   does nothing at all. It is an easy shape to reach by accident: a `/wayfinder` map's children are
   sub-issues of the map (`issue-tracker.md`), and `/to-spec` runs off that map — file the PRD as a
   top-level issue and link the map from its body.

If the order is wrong, move the slice rather than recreating it — `gh` has no flag for this, so it
is the sub-issue **priority** endpoint
([`issue-tracker.md`](./issue-tracker.md#native-relations-sub-issues-and-blocking), same database-id
trap): move the misplaced slice to sit after the one it should follow.

Then re-read the list and check it, because that is the only place the change shows up. Do this
before `agent:implement` reaches the parent; afterwards you are reordering a queue that is already
being consumed.

## What is kept, and what is overridden

`/to-tickets`' slicing judgement is the reason to run it, and it is kept in full: tracer bullets,
sizing each slice to one context, surfacing prefactoring first, expand–contract for wide refactors.

Overridden here, and only here. Upstream's default of flat peers with no ordering contract was
overridden too, until upstream `cffab50` (2026-10-06) made it attach sub-issues natively and publish
blockers first, which is what this file asks for; that row is gone because nothing is overridden
there any more.

| Upstream default | Here |
|---|---|
| `ready-for-agent` on every ticket "unless instructed otherwise" | kept — this file is that instruction for the `agent:*` labels only |

That last row is the seam. `/to-tickets` applies triage labels by default and says so; this file
is the "otherwise" it invites, and it spends it on one thing — no ticket in the batch gets a
workflow trigger label.

**Do not edit the upstream skill files to achieve any of this.** They are installed, not vendored,
and they get updated; a local edit is lost on the next update without telling anyone. The bridge
lives in this repo — `AGENTS.md` and this directory — which is the constraint
jeffwlawson/winget-manifest-lint#87 states and the reason `docs/agents/` exists at all.
