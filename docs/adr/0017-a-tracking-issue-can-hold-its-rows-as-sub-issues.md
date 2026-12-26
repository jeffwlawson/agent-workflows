---
status: accepted
date: 2026-12-26
---

# A tracking issue can hold its rows as sub-issues

The loop read one invariant off issue shape: **sub-issues mean a PRD**. `implement` and
`implement-prd` partition on it, and both refuse an issue that is itself a sub-issue, since its
parent owns its order: `implement` says to label the parent instead, and `implement-prd` refuses a
nested PRD, whose two owners of one ordering cannot see each other's chain.

So a tracking issue (`agent:tracking`, #1030) had to list its rows as links in its body (#1068). That
list was a copy of state held elsewhere: it drifted, had to be refreshed, and GitHub showed no
progress for it. GitHub itself allows up to 100 sub-issues per parent and eight levels of nesting;
the limit was the loop's own.

## Decision

**A parent labelled `agent:tracking` does not count as a parent**, in both gates. Issue shape stays
"sub-issues mean a PRD", unless the parent carries `agent:tracking`. Each gate reads the parent's
labels with a second shape query, after its own `wayfinder:*` and `agent:tracking` refusals and
before the blocked-by read; a failed read fails the run, as the issue's own shape query does. No new
label: the marker stays `agent:tracking`. `GLOSSARY.md` (*The PRD chain*) states the rule.

**A PRD can be a row**: tracking issue, then PRD, then slices. The PRD's gate passes its tracking
parent as it would no parent, and builds its own sub-issues as its chain.

**Order**: the rows' blocked-by links decide what waits, as before; the sub-issue list's order
decides the rest. Reordering by drag is safe, since no chain reads a tracking issue's list.

**`implement-prd` refuses a PRD whose sub-issue has sub-issues of its own**, blocked, naming the
sub-issue. It reads each sub-issue's shape once the list is read and held to its count. A tracking
issue that loses its label reads as a PRD again; without this check, a row that is itself a PRD would
be built as one flat slice, held to the wrong criteria.

**Detaching is by hand.** An issue has one parent, so a row moving into a PRD is removed from the
tracking issue first. The gate does not do it: the gate refuses a sub-issue of a PRD, as before, and
the skill that works through a tracking issue sequences the move.

## Why it is safe

Both gates already refuse an issue labelled `agent:tracking` (#1030), so a tracking issue can never
be built as one PRD, whatever it holds. Everything else reads down from a PRD to its slices (the
review, `follow-ups`, the PRD PR's progress list), never up from a row, and a row's pull request
links the row, not the tracking issue. The one way the label's protection lapses, taking it off, is
the nested-PRD check above.

## Alternatives

- **A new PRD label**, so sub-issues alone mean nothing: every PRD would need it, and an unlabelled
  one would be built flat. The exception touches only the issues already marked.
- **Keep rows as links**: the drift and the refresh the decision removes.

## Consequences

- Rows held as links keep working, so nothing an adopter has is broken, and no `Adopter-Action` is
  owed.
- A tracking issue whose rows are sub-issues needs no progress list: GitHub shows their progress.
- `implement-prd` reads one more shape per sub-issue, up to 100, on every run.
