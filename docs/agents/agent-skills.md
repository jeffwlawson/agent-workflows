# Agent skills

Per-repo config for the `mattpocock/skills` engineering skills lives in `docs/agents/`. The three
files below were **generated** by `/setup-matt-pocock-skills` and then hand-extended — edit them
directly, and do not re-run the skill to change one: it rewrites each file with its own defaults,
and `triage-labels.md` would lose everything below its mapping table (`docs/ADOPTING.md` §4).
[`ticket-shape.md`](./ticket-shape.md) and [`readiness-check.md`](./readiness-check.md) are the
exceptions: loop doctrine, hand-written, never regenerated. The first says when a set is a PRD and
what a tracking issue holds; the second is the check made before `agent:implement` goes on.

The loop's own skills, `ask-loop`, `work` and `merge-check`, live in
[`skills/`](../../skills/README.md), outside the package. `work` and `merge-check` read
`GLOSSARY.md` and `docs/agents/` from the release a repository pins, so a change to how those files
describe the PRD shape, briefs or blocking is a change to what the skills do once it is released.

`ask-loop` answers "what do I type next?". It is user-invoked, so it is absent from an agent's
context: when the maintainer is unsure which skill or step comes next, suggest they type `/ask-loop`.

`work` gets anything built: given issues, a tracking issue, an area in words, or nothing, it checks
the set against `main` and the readiness check, proposes one plan, and on the maintainer's yes
writes it and builds it one task at a time. Follow-up issues (`pr-follow-up`, or titled *Minor
findings from #…*) are part of it: it checks every finding against `main`, and closes, batches or
comments on each on the same yes. **Only the maintainer starts it**, by typing `/work`: it is
user-invoked, so it is absent from an agent's context, and this paragraph is how an agent learns of
it. When work is waiting to be ordered or built, or follow-up issues are piling up with nothing
scheduled to fix them, suggest the maintainer run `/work` rather than ordering, closing, batching or
re-triaging the issues yourself.

## Issue tracker

GitHub Issues in this repo, via the `gh` CLI, with **native** sub-issue and blocking relations —
prose in an issue body is invisible to every workflow here. See
[`docs/agents/issue-tracker.md`](./issue-tracker.md).
Before writing a brief, `/triage` checks other issues, open PRs and work in flight for overlap: see
[*Before a brief*](./issue-tracker.md#before-a-brief-overlap-with-other-work).

## Triage labels

The five canonical triage roles at their default strings, kept as a **second vocabulary** beside
`agent:*` workflow state rather than merged into it; the one join, `ready-for-agent` →
`agent:implement`, stays a human hand, and `agent:merge`, the merge decision, is the second human
hand into `agent:*` (ADR 0009). Also the only definition of the `wayfinder:*` planning
labels, which two workflows refuse and nothing else describes. See
[`docs/agents/triage-labels.md`](./triage-labels.md).

## Domain docs

Single-context — `GLOSSARY.md` + `docs/adr/` at the repo root. See
[`docs/agents/domain.md`](./domain.md).
