# Parity with `mattpocock/course-video-manager`

A feature-by-feature comparison between this repo's agent loop and CVM's, the repo it was
modelled on. The point is to make every gap **a visible decision** rather than an accident.

**Baseline:** CVM clone dated **2026-07-21** (`mattpocock/course-video-manager`), cross-checked
against `mattpocock/sandcastle` @ `0.12.0` (last pushed 2026-06-29). CVM may have moved since;
re-pull before trusting a row marked ❌. sandcastle is compared twice over: as the workflow set
§1 measures against, and — for its `init` templates, which are a different thing entirely — as the
third execution model in §2b.

| | Meaning |
|---|---|
| ✅ | Present |
| 🟡 | Present in reduced form ("lite") |
| ❌ | Absent — **deliberate**, see the note |
| 📋 | Absent — **would take**, a plausible future addition |
| ➕ | We have it, CVM does not |

---

## 1. Workflows

| Workflow | CVM | Ours | Note |
|---|:--:|:--:|---|
| `agent-implement` — issue → branch → PR | ✅ | ✅ | |
| `agent-review` — review a PR | ✅ | 🟡 | review-only; see §3 |
| `agent-implement-pr` — act on PR feedback | ✅ | 🟡 | ours is `agent-fix`, label `agent:fix`; see §4 |
| `agent-update-branch` — refresh a stale PR branch | ✅ | ✅ | ours merges mechanically and only calls the agent on conflicts |
| `agent-explore` — read-only triage pass on an issue | — | ❌ | **upstream only**, not in CVM. Superseded by local planning skills *in this repo's usage* — see below, and the scope note |
| `agent-to-issues-prd` — PRD issue → sub-issues | ✅ | ❌ | **the planning half of the PRD tier**, superseded locally by `/wayfinder` → `/to-spec` → `/to-tickets`. The **ordering contract** it owes the chain below — sub-issues *created* blockers-first (§2a) — is no longer owed but written down: `docs/agents/ticket-shape.md` (jeffwlawson/winget-manifest-lint#93) is where a batch's shape and publish order are settled |
| `agent-implement-prd` — work sub-issues in sequence | ✅ | ✅ | **the execution half, shipped** (jeffwlawson/winget-manifest-lint#92). Shares the `agent:implement` label with `agent-implement`; the two partition by issue shape. See §2a |
| `agent-promote-queued` — auto-promote when blockers close | ✅ | ❌ | **deferred: nothing to sequence between PRDs yet.** jeffwlawson/winget-manifest-lint#91, detached from jeffwlawson/winget-manifest-lint#87 so the chain would not build a slice nobody wanted. Not blocked on missing edges — `/wayfinder` records blockers as native dependencies, and on a `/to-tickets` batch `docs/agents/ticket-shape.md` requires them (upstream's skill writes a prose line, so they are added and verified by hand) — the point is that this tier sequences **top-level** issues, and ordering *within* a PRD is already carried by creation order (§2a). Its label is retired (§8): native "blocked by" links carry the dependency, and `implement` refuses while one is open |
| `architecture-review` — scheduled survey that files its own issues | ✅ | 📋 | the autonomy tier; revisit once the rest are boring. The only *scheduled agent* in either upstream repo |
| `agent-follow-ups` — file a merged PR's recorded findings | — | ➕ | #44. The review agent records what it cannot fix in the PR in front of it; this files each out-of-scope finding as a `needs-triage` stub once that PR merges (each finding is one of four outcomes: *Filed*; *Already filed by this pull request*, a retry; *Matched*, since #606, written as a comment onto an open stub from another PR whose file and title it shares; or filed with a *Possibly related* link where only the path matched, since #82), and since #625 a PR's minor findings (#616) as one *Minor findings from #N* issue beside them. Since #544 it also posts, on every merge, one checklist of the linked briefs' *After merge, by a human* items; `agent:follow-ups` gates the filing alone. The only workflow here that turns an agent's output into **new issues** — `token-expiry` files a fixed one about the loop itself, and the `implement` pair only label and close — and, with `agent-merge`, one of the two in the loop that run **no model**, which is what makes holding `issues: write` while reading issue bodies safe. Optional per adopter: its caller is the off switch, a job in the pull-request side's caller file since #225, deleted to decline it. See §10 |
| `agent-merge` — carry out the maintainer's merge decision | — | ➕ | #588, ADR 0009. `agent:merge` on a ready pull request **is** the maintainer's merge decision, for the head they labelled; the loop squash-merges that head once it is current with its base, its required checks are green and its verdict is an approval, guarded on that head and with the loop's token. A head that moved is disarmed, never merged. Runs **no model** and checks nothing out. Optional per adopter: its caller job is the opt-in, and with neither the loop's App nor `AGENT_PAT` it refuses. Neither upstream merges |
| `ci` — typecheck + test | ✅ | ✅ | |
| `corpus` — lint a pinned winget-pkgs snapshot | — | ➕ | see §7 |
| `token-expiry` — warn before `AGENT_PAT` lapses | — | ➕ | weekly; jeffwlawson/winget-manifest-lint#70. Checks nothing where the loop's App is set up (#321), since the PAT is then the fallback nothing reaches; kept for the installs still on it |

**5 of CVM's 8 agent workflows** since jeffwlawson/winget-manifest-lint#92 — but measured against
`mattpocock/sandcastle`, which ships five and has no PRD tier at all, it is still **4 of 5**:
`agent-implement-prd` is not one of the five, and the one missing there is `agent-explore`. CVM and
upstream diverge here on purpose, and the divergence is the useful part: upstream has `explore` and
no PRD tier, CVM has the PRD tier and no `explore`. They are two answers to the same question — *how
does a well-specified issue come to exist?* Upstream assesses a spec that already exists and that
you may not have written; CVM generates the spec itself, top-down.

**Both are superseded by local skills — as standing practice, not as a current accident.** Issues
here are authored by the owner and planned with `/wayfinder` → `/to-spec` → `/to-tickets` (charts a
large effort into decision tickets, then a spec, then sliced tickets on the tracker — the same job
as `to-issues-prd`, better specified) and `grilling` / `grill-with-docs` (relentless interview on
one plan, and it looks facts up in the environment rather than asking). That is the intended way in
to every applicable issue going forward, which is what makes these ❌ rather than 📋: the need does
not return as the backlog grows.

**The seam that pipeline inherits.** `to-issues-prd` was not only a decomposer; it also *published*
the result in the shape its own chain reads back. Handing decomposition to a skill hands that
obligation over with it, and a skill run by a human on a laptop is not held to it by anything. So
the contract is written down instead — `docs/agents/ticket-shape.md`
(jeffwlawson/winget-manifest-lint#93): a parent PRD with native sub-issues, published blockers-first
— and §10 carries the invariants. The failure it guards is silent in both directions: a batch of
flat peers is a PRD the chain cannot walk at all, and a batch in the wrong order is one it walks
confidently through the wrong slice first.

There is a third answer upstream, which discharges the same obligation by not having it: sandcastle's
planner templates infer the ordering from issue text every round and read no tracker relation at all.
§2b records it, and records why it stays recorded rather than adopted.

**Scope of that decision.** It is about *how issues reach this repo*, not about the workflow set
being complete. If these workflows are ever packaged for another repo (see `docs/ADOPTING.md`), the
calculus is per-adopter: a repo that takes community issues has no owner-authored guarantee and no
local planning skill in the loop, and `agent-explore` is the upstream answer to exactly that. Do not
read these rows as "the template does not need explore."

The residual, and the qualifier that matters: `wayfinder` applies to a large effort, so **a small
issue written quickly and confidently** falls beneath the threshold at which anyone invokes it. All
six of the pilot's spec errors came from exactly there. `agent-explore` only half-addresses it — its
prompt verifies an issue's claims *against the code*, and three of the six were wrong about
**winget**, not about this repo. So the gap is real but a fifth workflow is not the fix; `explore`
is advisory too, and nothing would force reading it before labelling `agent:implement`. Grounding
claims in primary sources at authoring time is what actually closed it before
(jeffwlawson/winget-manifest-lint#36/jeffwlawson/winget-manifest-lint#37).

> **Keeping this file honest.** It drifted once already — §4 still marked thread replies ❌ after
> jeffwlawson/winget-manifest-lint#50 shipped them, while §9 listed the same feature as done. A
> parity doc that contradicts itself is worse than none, because it is consulted precisely when
> nobody remembers the answer. Update the relevant row in the same PR that changes behaviour, not
> afterwards.

---

## 2. `agent-implement`

| Feature | CVM | Ours | Note |
|---|:--:|:--:|---|
| Triggered by label on an issue | ✅ | ✅ | |
| Job-level `if` (skip before provisioning a runner) | ✅ | ✅ | |
| Trigger label / `blocked` transitions | ✅ | ✅ | CVM consumes the trigger label on entry and holds `in-progress`; ours holds the trigger label while the run works and takes it off when it ends, so `in-progress` is retired (#236); a run the plan's usage limit stopped on the service keeps it and resumes by itself (#635) |
| Deterministic branch name `agent/issue-<n>-<slug>` | ✅ | ✅ | |
| Refuses when a PR already targets the issue | ✅ | ✅ | |
| Refuses a **closed** issue | ✅ | ✅ | added jeffwlawson/winget-manifest-lint#102. Must precede the PR check, which lists *open* PRs only — so a merged-and-closed issue otherwise looks untouched |
| Refuses a **sub-issue** / PRD-shaped issue | ✅ | ✅ | added jeffwlawson/winget-manifest-lint#90, narrowed in jeffwlawson/winget-manifest-lint#92. One GraphQL query settles the shape; a sub-issue is refused outright — its parent drives it — unless the parent is a tracking issue (`agent:tracking`, #1068), while a PRD-shaped parent is now **deferred** to `agent-implement-prd` rather than refused. §2a says why a deferral has to touch nothing at all |
| Refuses a `wayfinder:*` **planning artifact** | ❌ | ➕ | maps and decision tickets describe work rather than being it. CVM has no equivalent because its PRDs *are* issues on the tracker; ours are planned in a skill (§1) and land labelled |
| Issue body passed in by the runner (agent never calls `gh`) | ✅ | ✅ | |
| **Agent-authored PR title + body** (`write-pr.ts`) | ✅ | ✅ | since #218, and by the **review** rather than by `implement`: the opening run writes a fixed frame (`Closes #N`, a note on what the loop does, the run link) around a summary block, and every review that meets a push rewrites the block and the title, so a fix round that changes the approach changes the description too. The workflow writes both from the review's validated output; the agent writes neither. See §9.2 |
| **Auto-cascade: adds `agent:review` to the new PR** | ✅ | ✅ | needs the loop's App or `AGENT_PAT` (PRD #314); warns loudly if neither is set, since a `GITHUB_TOKEN` label add is a silent no-op |
| `failure_reason.txt` → issue comment on failure | ✅ | ✅ | |
| Opens the PR as a draft | ✅ | ✅ | |

---

## 2a. `agent-implement-prd`

Lettered rather than numbered so the cross-references in the rest of this file keep working.
jeffwlawson/winget-manifest-lint#92.

Labelling a **parent** issue `agent:implement` implements its sub-issues one at a time — one per
run — each as commits straight onto a single **PRD branch**, reviewed on the one **PRD PR** from
the PRD branch into the base branch, which is the one a human decides to merge. Every slice gets a **slice
round** on the PRD PR, and the chain builds the next slice only once that round ends on an
approval. No slice has a branch or a pull request of its own (PRD #222). Rewritten twice: until
PRD #171 every slice accumulated onto one branch and one PR, and review was requested once, at the
end; PRD #171 gave each slice its own slice PR into the PRD branch; and PRD #222 kept the review per
slice and dropped the slice PR — the trade below records why.

| Feature | CVM | Ours | Note |
|---|:--:|:--:|---|
| Triggered by `agent:implement` on a parent issue | ✅ | ✅ | |
| Refuses a **nested** PRD (a PRD that is itself a sub-issue) | ✅ | ✅ | two owners of one ordering, neither able to see the other's chain. Except under a parent labelled `agent:tracking` (#1068, ADR 0017): a tracking issue owns no chain, so a PRD can be one of its rows; `implement` makes the same exception for a plain issue |
| Refuses a PRD whose sub-issue has **sub-issues of its own** | ❌ | ➕ | #1068. A tracking issue that lost its label reads as a PRD, and each row would be built as one flat slice, held to the wrong criteria. Names the sub-issue, and says to restore the label or flatten the hierarchy |
| Refuses a **finished** PRD | ✅ | ✅ | and *without* `agent:blocked` — a finished PRD is a success state, and the label would be the stale one §10 warns about. CVM's test is "every sub-issue closed"; ours never reads which sub-issues are closed, since they stay open until the PRD PR merges. Finished is every sub-issue built and the PRD PR handed over: with more than one slice, the final review's request marked in its progress table; with one, marked ready. A PRD whose last slice is built and approved but not handed over is waiting on the finishing run rather than finished |
| Refuses a `wayfinder:*` planning artifact | ❌ | ➕ | the same refusal `agent-implement` carries, for the map that has sub-issues and so reaches this workflow instead |
| Refuses a parent with open `blocked_by` edges | ❌ | ➕ | #14, and the one place this workflow reads an edge — see the ordering note below. Being a coordinator exempts nothing, and the cost of running anyway is larger than the flat case's one wasted run: a single label lands every slice on one PRD branch, built on work that does not exist yet. **Last** of the refusals, after the finished one: a finished PRD can still carry an open edge, and read first it would collect the `agent:blocked` the row above withholds, on an issue no later run can clear it from |
| Checks the sub-issue order against their `blocked_by` links, **once**, before the first slice | ❌ | ➕ | PRD #222. Refuses a list where a sub-issue comes before one it is blocked by, or one blocked from outside the PRD, before anything is built. Never as later slices are reached — see the ordering note below |
| Targets the **first sub-issue not yet built**, in sub-issues API order | ✅ | ✅ | CVM's is the first still-open one. Ours is the first open sub-issue no commit on the PRD branch names in an `Agent-Slice: #<sub>` trailer (#242), never read off which are closed, so closing or reopening one by hand neither skips nor repeats work. See the ordering note below |
| One PRD branch `agent/prd-<n>-<slug>`, reused across the chain | ✅ | ✅ | found on the remote by `agent/prd-<n>-*`, never by the whole recomputed name — the slug comes from the parent's *title* and a title is editable, so a retitle mid-chain would otherwise fork a slice off `main` and open a second PRD PR. Two matches is ambiguous and fails the run rather than guessing |
| Each slice is **commits on the PRD branch**, with no branch or PR of its own | ✅ | ✅ | PRD #222, which retired the slice branch and slice PR of PRD #171. Every commit a build run makes carries an `Agent-Slice: #<sub>` trailer, so a sub-issue's commits are its **slice range** (`shared/slice-ranges.ts`); a chain an older release started with slice PRs is refused by name while one is still open into the PRD branch (pre-upgrade compatibility, #224) |
| Plain `git push`, never force | ✅ | ✅ | the PRD branch carries every earlier slice, and verdicts and review threads are pinned to its commits; a force push is a chain eating its own history and orphaning its reviews |
| Closes each finished sub-issue with a comment naming the commit SHA | ✅ | ❌ | no step closes a sub-issue: the PRD PR's `Closes` line names the parent and every open sub-issue, so merging it closes exactly the work it contains, and a PRD PR closed unmerged closes nothing. The record tying a sub-issue to its code is its slice range. A build run comments on the sub-issue it starts with the run's link, and the run past an approval notes the approved slice there |
| Adds `agent:review` to the PRD PR **after every slice** | ❌ | ➕ | the slice's round. CVM adds it once, when no sub-issues remain — the trade below |
| Advances by re-labelling the **parent** with `AGENT_PAT` | ✅ | ✅ | CVM's run re-labels itself after each slice. Ours re-labels nothing: the **advance** does, `review`'s `advance` job running `review:advance` (#423), when a slice round on the PRD PR ends on 🟢 (§10). `fix` carries no copy: on a PRD PR every fix run asks for a review, pushed or not (PRD #222), and that review's advance ends the round. It parks, with a comment on the parent, on every other ending but a fix round starting. A human's re-label of a parked parent does not move it on: the next run's preflight reads the verdict on the PRD PR's head, never the label (row below). Without the App or the PAT it warns, and says on the PRD PR what it would have written on the parent |
| **The next slice waits for an approval**, read live off the PRD PR's head | ❌ | ➕ | PRD #222. The preflight reads the `agent-review` verdict on the PRD PR's head and builds the next slice only on an approval; anything else refuses and names the ways on, and a round still in flight (`agent:review`, `agent:fix` or `agent:update-branch` on the PRD PR) is never cut short. The label is never the gate: anyone with triage rights can add it |
| **Merges the default branch into the PRD branch** before building | ❌ | ➕ | #245, wherever the default branch has moved, as a commit carrying an `Agent-Catch-Up` trailer that falls outside every slice range. Never a rebase: a conflict parks the chain, builds nothing and names `agent:update-branch` on the PRD PR |
| A **draft PRD PR**, opened by the run that builds the first slice | ✅ | ✅ | CVM's one PR, drafted until the chain finishes. Ours carries `Closes` for the parent and every open sub-issue, and the **progress table** and status line (#246, #298), rendered from live state by the gate as a slice starts, the runner as its round is asked for, review's advance at every ending of a round, and a build run that stops. Opened with the loop's App token or `AGENT_PAT`, since the Actions bot may not create a PR, and pushed with the same token, so the PRD PR's CI, the default branch's, runs on every slice |
| A **finishing run** hands the PRD PR over | ❌ | ➕ | no model, builds nothing: with one slice landed it marks the PRD PR ready, since that slice's round already read the same diff; with more than one it marks the **final review** requested in the progress table and adds `agent:review` to the PRD PR |
| Label adds run under `set -e` | — | ➕ | without `-e` a failed add exits the step green, `failure()` never fires, and the slice asks nobody for review; with it, the failure comment names the PRD PR to label by hand |
| `failure_reason.txt` → issue comment, `agent:blocked`, and the trigger label taken off | ✅ | ✅ | on the **parent**; the failure comment names which sub-issue stopped the chain and the retry that fits where it stopped: a slice already pushed is pointed at its review, and commits the PRD branch never got are kept on a **rescue ref** (#303), named, which the retry resumes from |
| Agent-authored PR title + body | ✅ | ❌ | same gap as §2, same fixed heredoc |

**Ordering comes from creation order, checked once against the edges.** The chain walks sub-issues
API order. That is safe only because sub-issues are *created* in dependency order, blockers first —
the topological sort happens once, at publish time. Since jeffwlawson/winget-manifest-lint#93 that
is a written contract rather than an assumption about whoever publishes: `docs/agents/ticket-shape.md`
holds the publish order, the verification steps, and the repair. Since PRD #222 the preflight also
reads every sub-issue's `blocked_by` links **once, before the first slice is built**, and refuses a
list whose order contradicts them, or a sub-issue blocked from outside the PRD — when the fix costs
a reorder rather than several slices. It never reads them again as later slices are reached:
sub-issues stay open until the PRD PR merges, so a link between two slices never clears while the
chain runs, and a per-slice check would refuse every slice after the first. Do not add per-slice
edge-reading here; fix the publish order instead. The edges are the record of why the order is
what it is (§10).

**The preflight's edge reads are not the walk.** Since #14 it asks whether the **parent** is
`blocked_by` anything still open, and refuses the whole run if so: one question, asked every run,
about whether the chain runs at all — about a deliverable whose blocker sits outside the PRD
entirely — and it decides nothing about *order*. The sub-issue check above is asked once, before
the first slice, and only checks the order the walk will take; sequencing within the walk is still
creation order. The distinction is also why an outside blocker belongs on the parent: slices are
pieces of one feature landing on one branch, so a slice that needs outside work blocks the whole
PRD rather than itself (you cannot merge four of five and wait). `docs/agents/ticket-shape.md` has
each slice `blocked-by` its predecessor by construction, and those links stay open for the whole
chain, which is why the check runs before the first slice and never after. What a reorder made
mid-chain does to that, and why it is still not an argument for reading edges per slice, is below
under [*Containment transfers authorisation*](#containment-transfers-authorisation-sequencing-does-not).

**Two workflows, one label, and exactly one of them speaks.** `agent-implement` and
`agent-implement-prd` share `agent:implement` on `issues: [labeled]`, so both jobs start on every
label event and partition the work by issue *shape*: sub-issues present → the PRD path, anything
else → `agent-implement`. Whichever does not own the shape calls `defer` and exits having touched
nothing:

- **no comment**, or a human sees two bot comments about one event saying opposite things;
- **no label edit**, and this is the load-bearing half: the advance re-adds `agent:implement`
  to the parent to start the next slice, and a second job racing to remove it eats the chain
  silently.

The partition is therefore settled *before* either preflight says anything, which is why the shape
query moved above the state check in `agent-implement`: a closed PRD parent would otherwise collect
the same "this issue is not open" comment twice, seconds apart, from two runs that cannot see each
other. A nested PRD routes to the PRD path deliberately — it is the one shape both could claim, and
the PRD path is the one that can explain what is wrong with it.

**On the service the label is one job, and the gates still decide** (#902). Two jobs on one issue
run one behind the other there, so the one that only defers waited out the other's build in the
agent lane, and showed on the status board as a second `agent:implement`. The service starts one
implement job, whose `implement:gate` defers a PRD and hands it, in the same job, to
`implement-prd:gate` and its build; ADR 0008's note of 2026-12-01 records why. **The gap left on
Actions:** both workflows read the shape at their own gate, seconds apart, so a sub-issue added in
those seconds can make both build, the issue as a single issue and as a PRD. Accepted: closing it
would need a routing workflow in front of both, one more job and one more caller on every
`agent:implement`, for a window of seconds that a person has to hit by hand.

**Every preflight state is safe to re-run.** The run decides what it is from two readings — which
sub-issues the PRD branch has built, and what the PRD PR says — and each combination is a row a
retried or interrupted run can land on without doing anything twice:

| Built | PRD PR | The run |
|---|---|---|
| nothing | — | checks the links, builds the first slice |
| some | none open | opens it and asks for its review — a run died after its push |
| some | head not approved | refuses, naming the ways on |
| some | approved, some left | builds the next slice |
| some | approved, none left, not handed over | **finishing run**: hands the PRD PR over, or **resumes the handover** a run died in |
| some | handed over, none left | refuses: the PRD is finished |

The finishing row is what retired a manual step this section once described. A chain whose last run
died after its last slice once landed on the finished-PRD refusal, and both that refusal and the
failure comment asked a human to add `agent:review` to the PR by hand — a second owner of the one
handoff. Finished is now read off what the handover leaves, never off the draft state alone, so the
same re-label that retries everything else resumes the handover, and nothing in the chain is left
for a human to finish except the merge decision.

### The trade: the slice round is the unit of review, the PRD PR the unit of merge

**What this section used to say**, verified against CVM on 2026-08-07: review is once per PR, not
once per slice. CVM's handoff is gated on the remaining count being zero, so `agent:review` is
applied only when no open sub-issues remain, and this chain adopted that deliberately. The PR was
the unit of review because it was the unit of merge, and a per-slice review would have critiqued
code the next slice was about to rewrite, from inline comments going outdated as the branch
advanced — the stale-anchor problem #102/#105 spent two rounds fixing. The cost was stated and
accepted: a design error in slice 1 is not caught until slice N is written on top of it.

**PRD #171 separated the two units, because the cost came due.** A four-slice PRD reached the
reviewer as 2,000+ lines in one pass, one automatic fix round covered the whole PRD, and
its findings anchored across work built at different times. So:

- **The slice is the unit of review.** PRD #171 made each slice a slice PR into the PRD branch;
  PRD #222 kept the review per slice and dropped the slice PR, so each slice is now a **slice round**
  on the PRD PR, with its own automatic fix rounds. There is still **no per-slice review
  workflow** — the same `review` workflow runs, told "slice *k* of *n*", handed the slice range's
  commits and the sub-issue's acceptance criteria, and allowed to raise only what those commits
  cause. The stale-anchor objection does not return, because nothing moves under an open round: the
  next slice is not built until the round ends on an approval.
- **The PRD PR is the unit of merge.** One per PRD, the one a human decides to merge, and never
  approved by the loop. The loop never decides the merge; it carries out a maintainer's decision
  only where they armed the PRD PR for it
  ([ADR 0009](./adr/0009-agent-merge-executes-the-human-decision.md)). It ends with the **final
  review**, asked for once by the finishing run and only when more than one slice landed: a review of the whole PRD PR with no slice range, which rules on
  every finding still open, honours every decline, looks for what spans slices — contracts between
  them, duplication, scaffolding one slice left dead for a later one — and marks the PRD PR ready on
  approval. A one-slice PRD skips it, because its slice round already read the same diff.
- **The automatic-fix bound is per round.** It was once per pull request (§10), which made it once
  per slice PR plus once on the PRD PR, while slice PRs existed. Since PRD #200 it is the fix-round
  budget, with the early stop under it (#201, #202): more rounds per slice are the lever for fewer
  leftover 🟡 findings, and the early stop is what keeps them from being spent on a round that changes nothing. Since
  PRD #222 every slice is a round of one PRD PR, so a budget counted per pull request was shared by
  every slice, and a PRD whose slices needed more fixes than the budget parked a healthy slice with
  none of its own spent (PRD PRs #330 and #424). Since #331 the budget is each **round's** on a PRD
  PR: every slice round has its own, and so does the final review, each round's statuses told
  apart by the round header of the review they link to. Off a PRD PR it is the pull request's.

**The cost now is wall-clock**: each slice's review and fix time adds up, plus a no-model finishing
run per PRD. The CI gap the slice PRs left is closed: the PRD PR's base is the default branch, so
the default branch's CI runs on every slice as it is pushed, against the slices before it and the
default branch merged in.

**The self-review line stays.** `implement-prd/prompt.md` still asks the implement agent to review
its own slice before committing ("BEFORE YOU COMMIT"), which is what a human's local `/implement` …
`/code-review` loop does anyway. It no longer stands in for a review that comes too late; it saves
the slice's own round a finding it could have avoided.

### Containment transfers authorisation. Sequencing does not.

Two blocker checks exist, one per implement workflow, and a third place that deliberately has none.
The rule sorting them is not "check blockers wherever you can" — it is which *relationship* the
check would sit on.
Written down here (#19) because it had been derived twice without ever being recorded — once when
`36cdc47` shipped the flat check, again when #14 argued the parent one — and the clearest statement
of it lived in a comment thread on an issue being closed. A rule that has to be re-derived each
time it is questioned is not written down yet.

A PRD parent **contains** its sub-issues: the body is the spec, the slices are pieces of it, so
authorising the parent authorises them. That is what makes one label safe to drive five runs onto
one PRD branch, merged once — the whole of §2a rests on it, and so does §10's "the parent is the
control point".

`blocked_by` is **sequencing**. The blocker is a separate deliverable with its own PR and its own
reviewer. Chaining through it would authorise work nobody asked for, transitively — A→B→C means
labelling C implements three things — and some blockers are decision tickets that are not
implementable at all, which is the same reason the `wayfinder:` refusal exists.

So a blocker check belongs wherever the thing being labelled is the thing being authorised, and
nowhere else:

| | check blockers? | |
|---|:--:|---|
| flat issue | ✅ | shipped, `36cdc47` |
| PRD **parent** | ✅ | #14, and the cost of running anyway is a whole chain, not one wasted run |
| PRD **sub-issue** | ❌ | contradicts the ordering contract — see below |

**The sub-issue row is the load-bearing one, and it is a decision rather than an omission.** The
chain walks sub-issues in API order and reads `blocked_by` **nowhere**:
[`docs/agents/ticket-shape.md`](./agents/ticket-shape.md#creation-order-is-execution-order) puts
the topological sort on whoever publishes the batch, the preflight checks that order against the
links once, before the first slice, and the ordering note above records reading edges mid-walk as
a deliberate non-goal (§10 too, and `implement-prd.yml`'s own header). Underneath
the contract is the design reason it exists: slices are pieces of one feature landing on one branch,
so a slice that needs outside work means the *whole PRD* is blocked — you cannot merge four of five
and wait. That dependency belongs as an edge on the parent, which is the one the preflight reads.
And a mid-walk read is in any case the wrong place to catch it. Every slice after the first is
`blocked-by` its predecessor by construction, and sub-issues stay open until the PRD PR merges, so
a per-slice read refusing on open blockers would refuse every slice after the first on the edges a
correct publish gives. **The disagreement it would be looking for has two faces** — the walk order
and the edges disagree — and this file names both: a batch published out of dependency order, and a
batch published correctly and *then* reordered by a drag in the parent's UI, which §10 names as the
hazard the ordering rule buys. The first is what the one check before the first slice catches, when
nothing has been built yet (PRD #222). The second, a reorder mid-chain, is still caught by nothing,
and a per-slice read is still the wrong shape of answer: the refusal lands mid-walk, after however
many slices are already committed to the branch — the hazard arriving late rather than a repair for
it, and the repair is the order itself, fixed where it is set: the sub-issue moved back through the
parent's ordering (§10). That is where `ticket-shape.md` and `implement-prd.yml`'s header both put it. Every *other*
edge such a read could refuse on points outside the PRD, and that is precisely the edge that belongs
on the parent: read every run, before anything lands, rather than discovered four slices in with
the branch already carrying them and the PR left in draft.

**The distinction is easy to lose while holding it**, which is the argument for a section rather
than an aside. `36cdc47` states it in full and then defers the second check with "same argument
applies" — true of the parent, and at three words the natural reading is *check blockers
everywhere*, which walks straight into the sub-issue row above. The author who drew the line wrote
that sentence, and #5's thread is where it was caught; this section is what was caught.

---

## 2b. A third execution model: `sandcastle`'s parallel planner

Lettered for the same reason §2a is. **Recorded, not adopted** — nothing below proposes a change.

`mattpocock/sandcastle` ships five `sandcastle init` templates — `blank`, `simple-loop`,
`sequential-reviewer`, `parallel-planner`, `parallel-planner-with-review`. The last two build a
dependency graph, and they build it in a way neither model compared elsewhere in this file uses.
Verified against `@ai-hero/sandcastle@0.12.0` on 2026-08-08, reading the published templates
directly.

**The graph is inferred by an LLM from issue text, not read from native relations.**
`plan-prompt.md` hands an opus agent the open-issue list and asks it to decide, per pair, whether B
is blocked by A:

> - B requires code or infrastructure that A introduces
> - B and A modify overlapping files or modules, making concurrent work likely to produce merge conflicts
> - B's requirements depend on a decision or API shape that A will establish

There is no tracker relation behind any of that. Grepping the package for `sub_issue`, `subIssues`,
`blocked_by`, `blockedBy`, `--parent`, `parent_issue` and `dependencies/` across every `.ts`,
`.mts`, `.md` and `.json` returns **zero matches** — no parent/child concept exists in sandcastle at
all. (Grepping the bundled `dist/*.js` too returns only an HTTP status constant from a vendored
dependency.) The issue list itself arrives through a configurable `{{LIST_TASKS_COMMAND}}`, so the
planner does not know what a GitHub issue *is*, let alone that one can have a parent.

**It also inverts the execution model.** `main.mts` runs three phases in a loop of up to ten
iterations: plan → N implementers **in parallel**, one branch each → one merge agent. Each
implementer gets `sandcastle/issue-{id}`, deterministic *by design* so that re-planning the same
issue lands on the same branch and accumulated progress survives. `Promise.allSettled` keeps one
failing agent from cancelling the others, and only branches that actually produced commits reach
the merge phase, where a single agent merges each in turn, resolves conflicts by reading both
sides, runs typecheck and tests, and closes the issues. Newly-unblocked work is picked up next
round.

| | dependency source | execution | collision handling | runs where |
|---|---|---|---|---|
| sandcastle planner | LLM infers from issue text | parallel, N branches | dedicated merge agent | local, docker |
| CVM PRD tier (ours, §2a) | sub-issue creation order | sequential, one branch | avoided by serialising | GitHub Actions |
| `/to-tickets` flat (upstream skill) | native `blocked_by` | *(no executor)* | — | — |

**Why it is worth recording.** It needs no native relations, so it would have sidestepped the
`/to-tickets` prose-vs-native defect (mattpocock/skills#513, mattpocock/skills#262) entirely: the
defect that cost jeffwlawson/winget-manifest-lint#109 three review rounds. Upstream fixed that
defect on 2026-10-06 (mattpocock/skills `cffab50`) and the issues are closed; the *Verify natively*
section of `docs/agents/ticket-shape.md` still checks by hand for prose edges from a batch created
some other way. If publishing real batches ever hits it again, this is the escape hatch, and
reaching for a model that already exists upstream beats inventing one.

**Why it is not adopted.** The PRD tier is built, proven end to end
(jeffwlawson/winget-manifest-lint#87), and matches CVM, which is the actively-maintained reference.
sandcastle is local-only and tracker-agnostic, its templates still pin `claude-opus-4-8` /
`claude-sonnet-4-6`, and the repo was last pushed 2026-06-29. Two of its properties are also live
costs rather than free wins here: an inferred graph can be wrong with no edge to check it against,
and a merge agent resolving conflicts is a second writer on work no human has reviewed — which is
the shape §10's "never auto-cascade review → fix" invariant exists to keep out. What it buys is
parallelism this repo has never needed; every ordering that has actually come up was *inside* one
PRD.

---

## 3. `agent-review`

| Feature | CVM | Ours | Note |
|---|:--:|:--:|---|
| Triggered by `agent:review` on a PR | ✅ | ✅ | |
| Refuses when the PR is closed/merged | ✅ | ✅ | added jeffwlawson/winget-manifest-lint#102. Without it, labelling a merged PR ran a full agent pass and then failed at `gh pr ready`, which cannot convert a merged PR — under a warning that blames a missing `AGENT_PAT` |
| Structured output (schema-validated JSON from the agent) | ✅ | ✅ | |
| Findings placed against the diff rather than where the model said | ✅ | ➕ | GitHub rejects the **whole** review if one line anchor is off-hunk, so the anchor has to be checked either way. CVM filters; since #110 we reroute — an off-hunk anchor in a changed file becomes a **file-level** thread. Since #127 a finding in a file the PR never touched is neither threaded nor dropped: it is **moved to the follow-ups** and the body says so, because a fix-before-merge finding nothing in the change causes is not one (§10) |
| Posts a review summary | ✅ | ✅ | |
| Posts inline comments | ✅ | ✅ | as GraphQL `addPullRequestReview` threads since #110 — REST review-create cannot open a file-level thread (422) and its `comments` field is deprecated in favour of `threads` |
| **Every finding carries an id the workflow wrote** | ❌ | ➕ | #110. A hidden marker in each thread, so a later round recognises a finding it has seen without matching its text. The model is told to write none: one it invented would be matched against a thread it never opened |
| Reads review summaries + unresolved threads + conversation | ✅ | ✅ | one GraphQL query. Resolved threads are out of the rendered feedback, but no longer simply dropped: since #112 the query reads `resolvedBy`, and the ones a human closed come back as the *settled* list (below) |
| **Verifies the findings an earlier review left open, and resolves the ones that landed** | ❌ | ➕ | #111. Every review, after a fix round or not, is handed the open threads this loop opened (a v0.4.0 body entry was carried too, until #224), each with its id, and rules `landed` / `open` on each. Landed closes the thread with `resolutionReason: ADDRESSED` and a reply saying why; still open counts toward this review's verdict. A finding a review says nothing about stays open |
| **A maintainer's decisions stick** | ❌ | ➕ | #112 (#109, decision 10). A thread a *human* resolved is handed to every later review as **settled — never raise again**, in any wording; a thread a maintainer replied to declining the finding is closed as `WONT_FIX` quoting them, and stops counting toward the verdict. The review never overrules a maintainer: a reply it cannot read as a decline leaves the thread open, only a reply the **author gate** passed can close one at all, and only a maintainer's **latest** reply on the thread — the one the closing reply quotes — may be ruled on |
| **Agent self-improves: commits fixes and pushes** | ✅ | ❌ | biggest single gap. Would need `contents: write`; `agent:fix` covers it with a human deciding |
| **Replies in review threads** | ✅ | ➕ | the review replies where it **closes** a thread, and only there (#111): `resolutionReason` is recorded by GitHub and readable nowhere afterwards, so the reply is the only record of why a finding closed. `agent:fix` replies in every thread it is asked about and closes none (§4) |
| **Marks the PR ready for review** when done | ✅ | ✅ | `success()` only, so a failed review leaves the PR in draft — see the invariant in §10. Since #102 it also skips the pull requests whose automatic fix is about to run: it is not the human's turn yet, and the end of that round marks it ready — the re-review where the fix pushed, and the fix run itself where it did not (#159). **Requires `AGENT_PAT`**: `GITHUB_TOKEN` cannot convert a draft at all |
| **Starts fix rounds by itself, on the verdict that says no reading is needed** | ❌ | ➕ | #102 (PRD #101), and the fix-round budget since #201 (PRD #200). Up to `AGENT_MAX_FIX_ROUNDS` automatic rounds per pull request, or on a PRD PR per slice round and for the final review (#331), default 3, counted from the `agent-fix-round` statuses posted beside the verdicts that asked for a round (#297); the `auto-fix` input it replaced was a deprecated alias from v0.7.5 and has been removed (#366). The last step of the review's posting job (#257), which has no checkout, no toolchain and no agent; one of the `AGENT_PAT` uses in the workflow, beside the advance below. Bounded twice: the budget stops it past N rounds on the same PR, and the early stop (#202) ends it after a fix round that closed none of the findings it was given, matched by id (§10). The round rule that bounded it before is retired. Since #616 a review whose open findings are all below `AGENT_FIX_MIN_SEVERITY` (`medium` where unset) records them as minor findings and approves, so it starts no round at all; a review with any finding at or above it threads its lows too, and the round fixes them beside it |
| **Advances the PRD chain when a slice round ends** | ❌ | ➕ | #176 (PRD #171). The **advance**, `review`'s `advance` job after the posting job, running the command `review:advance` (#423): re-adds `agent:implement` to the PRD PR's **parent** when a slice round ends on 🟢, and parks on the parent on every other ending but a fix round starting. `fix` has no advance of its own: on a PRD PR every fix run asks for a review, whether or not it pushed (PRD #222), and that review's advance ends the round. The same shape as the fix round: no checkout, no model, the loop's App token, `AGENT_PAT` or nothing. Bounded by the number of sub-issues (§10) |
| Emits a verdict (`improved` / `clean`) | ✅ | ❌ | only meaningful with self-improvement |
| Approve / request-changes | ❌ | ❌ | both always post `COMMENT` |
| Installs an external `code-review` skill at run time | ✅ | ❌ | CVM pulls `mattpocock/skills`; ours inlines the checklist in the prompt |
| `contents: read` on the review **job** (structurally cannot mutate the branch) | ❌ | ➕ | CVM needs `write` because it self-commits. The workflow's posting job holds `contents: write` (closing a verified thread needs it, #133), and checks nothing out and runs no agent; since #257 the review job holds no write scope at all (§10) |
| **Records out-of-scope findings for filing** | ❌ | ➕ | #44. A third output channel beside the summary and the findings, serialised into the review body as a collapsed block with a versioned payload, and capped at three. A run that recorded none posts the payload alone, invisibly: the filing half reads the latest list, so recording nothing has to be sayable or a fixed finding files anyway. The review still cannot file: it marks the PR `agent:follow-ups` and stops (§8), and a separate workflow reads the body on merge (§1) |

---

## 4. `agent-implement-pr` (ours: `agent-fix`, label `agent:fix`)

| Feature | CVM | Ours | Note |
|---|:--:|:--:|---|
| Triggered by a label on a PR | ✅ | ✅ | CVM overloads `agent:implement`; ours uses a distinct `agent:fix` |
| Reads review summaries | ✅ | ✅ | |
| Reads inline review-thread comments **and replies** | ✅ | ✅ | |
| Reads top-level PR conversation comments | ✅ | ✅ | |
| Skips **resolved** threads | ✅ | ✅ | |
| Refuses when there is nothing to act on | ✅ | ✅ | ours also refuses when nothing is *trusted* |
| Refuses when the PR is closed/merged | ✅ | ✅ | |
| Agent may **decline** feedback with a reason | ✅ | ✅ | explicit in both prompts |
| Pushes with `--force-with-lease` pinned to the run's head SHA | ✅ | ✅ | |
| **Posts thread replies back** | ✅ | ✅ | one reply per thread, `addressed` or `declined`, with the reason |
| **Resolves the threads it addressed** | ❌ | ❌ | it did until #111 and now resolves **nothing**: the author of a fix marked its own work done, and a resolved thread is dropped from what the next review is shown, so the pass that checks it could not see it. The reviewer closes threads now (§3), and `addressed` / `declined` is a claim recorded in the reply |
| **Posts new inline comments** | ✅ | ❌ | **decision, not omission** — see below |
| **Posts top-level comments** | ✅ | ✅ | ours states in the prompt what the channel is *for*; CVM has the field and no guidance anywhere |
| **Out-of-scope notes end as an issue or a stated decision** | ❌ | ➕ | #213. The fix agent reports what it noticed outside the pull request as structured notes, posted under their own marker; the next review rules on each, promoting it into its follow-ups (filed on merge) or dropping it with a reason in its body. Selected by marker and bot author together |
| **Marks the PR ready where the round ends on it** | ❌ | ➕ | #159. A run that pushed asks for the re-review that marks it, and since #213 so does one that posted an out-of-scope note; a run that did neither asks for nothing, so this arm is what hands the pull request back. Needed once review stopped marking one whose automatic fix was about to start (#102) — otherwise that pull request stays a draft with nothing left to change it. **Requires `AGENT_PAT`**, and warns without one, exactly as review's does (§10) |
| **Reports an outcome on a conversation comment** | ❌ | ✅ | #104. Both read that surface and act on it; ours says what it did with each comment — addressed or declined, with the reason — in one comment on the same conversation, because there is no thread to reply into. A declined one is otherwise invisible, and since #103 a maintainer's steering arrives as exactly such a comment. On a **person's** comment: the loop's own notes on the same surface are shown for their evidence and owed nothing (§10) |

**On the name.** CVM calls this `agent-implement-pr` and triggers it with `agent:implement`,
disambiguated only by event type. Ours is `agent-fix.yml`, triggered by `agent:fix`. Two reasons:
labelling a *PR* `agent:implement` here would silently do nothing, since `agent-implement.yml`
listens on `issues:` only; and every other workflow in this repo holds **file name == display name
== trigger label**, so `agent-implement-pr` + `agent:fix` was the one pair you had to remember. The
`-pr` suffix is redundant besides — it triggers on `pull_request_target` and refuses on a closed or
merged PR, so it cannot run on anything else.

Ours converses in-thread; CVM replies too, and neither closes a thread. The difference is what
happens next: ours are closed by the **review** that verifies them (§3, #111), so they neither
accumulate until a human clears them nor close on the word of the run that wrote the fix. Since
jeffwlawson/winget-manifest-lint#78 it can also *raise* something that belongs to no thread, as a
top-level comment on the PR conversation — the channel that was missing when
jeffwlawson/winget-manifest-lint#63's documented bug ended up buried in a test-file comment, and
when jeffwlawson/winget-manifest-lint#77 offered an option (`open a follow-up and reference it`) the
agent had no way to take. Since #213 an out-of-scope finding is not a top-level comment but a
**note** of its own, because nothing read those comments and the one on
jeffwlawson/mealie-mcp-server#82 was filed only by a human reading the thread after the merge.

**Why we post top-level but not inline comments.** Inline comments need the diff-line allow-list,
and that machinery produced two silent-failure bugs in three days:
jeffwlawson/winget-manifest-lint#65 (a phantom line past the end of the last file) and
jeffwlawson/winget-manifest-lint#71 (the wrong diff base on a stacked PR). Both fail identically —
the review posts nothing and looks clean. A second producer doubles the exposure to a failure class
whose whole signature is invisibility, for marginal value: a top-level comment can name
`shared/pr-feedback.ts:206` in prose. Secondarily, `agent:fix` is the *author* of the diff by then,
and an author annotating their own lines inverts the review-raises / fix-answers split.

**And why the channel has a stated purpose.** CVM has `topLevelComments` and — verified by grepping
`implement-pr/prompt.md` — no guidance for when to use it. A channel with no stated purpose either
goes unused or gets used arbitrarily, and "arbitrarily" on a PR conversation is noise. Ours says
what it is for, what it is not (a summary of what changed), and that silence is the default.

---

## 5. Shared machinery

| Feature | CVM | Ours | Note |
|---|:--:|:--:|---|
| `run-with-extraction` (resume session → emit structured output) | ✅ | ✅ | |
| Extraction retry on schema-validation failure | ✅ | ✅ | ours via `Output`'s `maxRetries: 2` |
| `run-with-retry` + `retry-feedback` (retry a whole run with the error fed back) | ✅ | ❌ | a different pattern from extraction retry; ours has only the latter |
| Shared `common.ts` helpers (`readInputs` / `fail` / `sh` / `gh`) | ✅ | ✅ | |
| `failure_reason.txt` convention | ✅ | ✅ | |
| Diff-line parser for inline-comment validation | ✅ | ✅ | |
| Shared **feedback fetch** used by more than one workflow | ❌ | ➕ | CVM duplicates fetch logic per workflow |
| Composite action for the repeated setup steps | ❌ | 📋 | both currently duplicate checkout→node→ci→install |
| `Dockerfile` + local-loop `main.ts` | ✅ | ❌ | N/A by design: `noSandbox()` on the runner (Decision 2) |
| Project skills (`.claude/skills/`) | ✅ | ❌ | CVM has 7, checked into the repo so its CI agents can load them. Ours relies on `AGENTS.md` + `GLOSSARY.md`, plus **user-level** skills (`wayfinder`, `grilling`) that are available to a human driving Claude Code locally but *not* to a CI agent. That split is deliberate: planning happens with a human in the loop, execution happens in CI |
| Platform spec | ✅ | ✅ | ours is [`docs/platform-spec.md`](./platform-spec.md) (PRD #375), outside `docs/agents/`: the runner ⇄ orchestrator contract, with each runner's inputs and outputs tables held to its declaration by `tests/platform-spec.test.ts`, and written for two orchestrators, the Actions one and the service prototyped on #364 |
| `docs/agents/` backlog + label docs | ✅ | 🟡 | ours has `docs/agents/` since jeffwlawson/winget-manifest-lint#89 and four files in it — `triage-labels.md`, `issue-tracker.md`, `domain.md` (a pointer to `GLOSSARY.md`, not a second copy) and `ticket-shape.md` (jeffwlawson/winget-manifest-lint#93). All of it is per-repo config for the **local** skills; no workflow loads any of it, and the one file a workflow depends on the *output* of is `ticket-shape.md` (§2a). Still no backlog: `GLOSSARY.md`, `AGENTS.md`, this file and `friction.md` cover that ground |
| `CODING_STANDARDS.md` referenced from prompts | ✅ | ✅ | the review reads the root `CODING_STANDARDS.md` from the base branch and may rest a finding on it (#941); implement and fix read it only through the repository's project instructions (`CLAUDE.md` or `AGENTS.md`) pointing at it, as this repository's `AGENTS.md` does (#961, #960) |

---

## 6. Security controls

Where we deliberately diverge **upward**. CVM's posture is "ephemeral runner + label requires
write access + trust collaborators"; ours adds structural gates because this repo is public.

What binds is [the platform spec's §3](./platform-spec.md#3-safety): four outcomes every
orchestrator guarantees, and the rows below are how the Actions orchestrator meets them. The token
scrub and the loop's own identity meet outcome 1, no write credential reaching the agent, and the
model token row is the one credential that outcome allows; the scrub is also as far as outcome 2,
the allowlist, goes under `noSandbox`. The fork guard and the identity's App key, named only in
jobs that run no agent, meet outcome 3, the agent reaching none of the orchestrator's secrets. The
review job's `contents: read` and the agent never handling labels or pull requests meet outcome 4,
nothing published but by the workflow after the agent has ended. The author-association gates and
the explicit trust for our own bot are none of the four: they are reached through the loop's
identity, [§4.1](./platform-spec.md#41-the-loops-identity), which says whose text a runner trusts.
Network egress is not an outcome the spec asks for.

| Control | CVM | Ours | Note |
|---|:--:|:--:|---|
| Fork guard on `pull_request_target` (`head.repo.full_name == github.repository`) | ❌ | ➕ | without it, a fork PR runs with secrets in scope |
| Author-association gate on issue text | ❌ | ➕ | anyone can *open* an issue on a public repo |
| Author-association gate on PR comments / reviews / threads | ❌ | ➕ | all world-writable; `agent:fix` pushes code |
| Explicit trust for our own bot identity | ❌ | ➕ | `github-actions[bot]` **and** `github-actions` — REST and GraphQL spell it differently. Unchanged by the loop's App (PRD #314): reviews, comments and statuses are still posted as `github-actions[bot]`, so this is still the login the loop's own earlier posts carry. Moving them is #305 |
| The loop writes under an identity of its own, not a person's | ❌ | ➕ | PRD #314. A GitHub App each owner creates with `init`, minting an hour-long token scoped to one repository per job; CVM writes with a PAT, as ours did. The App's key, the token and `AGENT_PAT` are named only in jobs that run no agent, which is what makes its Workflows: write acceptable. `AGENT_PAT` stays the supported fallback |
| GitHub token scrubbed from the agent's environment | ❌ | ➕ | `noSandbox` merges `process.env`; agent has no legitimate `gh` use |
| `contents: read` on the review **job** | ❌ | ➕ | the job, not the workflow, since #133: the posting job beside it holds `contents: write`, because GitHub refuses `resolveReviewThread` without it. That job runs no agent, checks nothing out and spends the grant on two fixed mutations; since #257 the review job holds no write scope at all, §10 |
| Agent never handles the trigger label / PR creation | ✅ | ✅ | workflow owns all state transitions |
| Model token present in an unsandboxed agent | ⚠️ | ⚠️ | unavoidable under `noSandbox`; see the residual entry in `friction.md` |
| Network egress restriction | ❌ | ❌ | not available on GitHub-hosted runners |

---

## 7. This repo only

| Feature | Note |
|---|---|
| `corpus.yml` + `scripts/lint-corpus.ts` | Lints a pinned `microsoft/winget-pkgs` snapshot. Every manifest there is known-good, so any **error** is by definition a false positive — a free pre-labelled regression suite. Caught 417 false positives, then a bug in its own gate |
| Severity-aware corpus gate | Errors fail the build; warnings are reported but do not. Without this, warning-severity rules are structurally impossible |
| `docs/friction.md` | The actual deliverable of the pilot — every time a human reached into the loop |
| `init` and `doctor` | The install path, as subcommands of the runner binary (#6). Neither upstream mechanism covers the Actions half: `sandcastle init` sets up the local loop and refuses a re-run, `/setup-matt-pocock-skills` sets up the skills' config, and **neither sets up GitHub Actions** — nor the labels, the two secrets, the repository setting or the version pin. `doctor` has no upstream counterpart at all; it exists because every failure in `docs/ADOPTING.md` §1 is a condition with no runtime symptom |
| `GLOSSARY.md` domain model | CVM has one too; ours is load-bearing for rule-class reasoning |

---

## 8. Labels

| Label | CVM | Ours |
|---|:--:|:--:|
| `agent:implement` | ✅ issues **and** PRs | ✅ issues only — two workflows, partitioned by shape (§2a) |
| `agent:fix` | ❌ | ➕ PRs — CVM overloads `agent:implement` instead |
| `agent:review` | ✅ | ✅ |
| `agent:in-progress` | ✅ | ❌ **retired** (#236). Every trigger label is on while its run works and comes off when it ends, which says the same thing in one write rather than two: a review, fix and re-review cycle wrote about thirteen label events before. `init` deletes it where nothing open carries it, and `doctor` reports it |
| `agent:blocked` | ✅ | ✅ |
| `agent:queued` | ✅ | ❌ **retired** (#204). Declared once in `docs/agents/triage-labels.md`, written by a human and read by nothing, since `promote-queued` is deferred (§1). Native "blocked by" links do its job, and `implement` already refuses an issue whose blocker is open (§10) |
| `agent:to-issues` | ✅ | ❌ PRD tier — and the string is double-booked on the tracker: jeffwlawson/winget-manifest-lint#79 (harvest agent comments into issues, §10) proposes the same label for an unrelated job. Neither exists here yet, so it costs nothing to settle, but jeffwlawson/winget-manifest-lint#79 is the one that has to move — this row is upstream's name for upstream's workflow |
| `agent:follow-ups` | ❌ | ➕ PRs — the marker *and* the manual trigger in one string, disambiguated by event type rather than by a second label a human could choose wrong. Added by review, and taken off by a later review that records none (#888); removed by any filing run that reached a verdict — including one that found every finding already filed by an earlier attempt, one that wrote a finding onto an open stub that already recorded it (#606), and one that read a retraction; removing it by hand is the opt-out (`docs/ADOPTING.md` §3) |
| `agent:update-branch` | ✅ | ✅ |
| `Sandcastle` (triage: "ready for an AFK agent") | ✅ | 🟡 ours is `ready-for-agent`, written by the local `/triage` and `/to-tickets` skills; no workflow reads it |

**Why `agent:fix` rather than overloading `agent:implement`:** CVM disambiguates by event type,
so the same label means two things depending on where you put it. Here that would be a footgun —
`agent-implement.yml` triggers on `issues:` only, so labelling a PR `agent:implement` would
silently do nothing.

**And why overloading it by issue *shape* is not the same footgun.** Since
jeffwlawson/winget-manifest-lint#92, `agent:implement` on an issue does start two workflows — but
they disambiguate on something the labeller can see on the issue in front of them (does it have
sub-issues?), not on where they put the label, and the one that does not own the shape leaves
nothing behind. The event-type version fails silently in the labeller's face; this one cannot,
because whichever workflow owns the shape always acts and always says so.

**Two further vocabularies sit alongside this table**, neither of which any workflow triggers on:
the five canonical triage roles (`ready-for-agent`, …) and `wayfinder:*`.
`docs/agents/triage-labels.md` (jeffwlawson/winget-manifest-lint#89) maps all three and records why
`ready-for-agent` → `agent:implement` stays a human hand, and why `agent:merge` is a second one.

**No ticket a skill publishes carries a label from this table.** `/to-tickets` gives every ticket in
a batch `ready-for-agent` and nothing else, parent and slices alike (`docs/agents/ticket-shape.md`,
jeffwlawson/winget-manifest-lint#93). The promotion to `agent:implement` is one deliberate human
action on **one** issue — the parent — and §10 records why the sub-issues stay out of it.

---

## 9. If we closed the gaps, in order

Done since first written: **conversational replies + resolution**
(jeffwlawson/winget-manifest-lint#49/jeffwlawson/winget-manifest-lint#50 — and ours also *resolves*
threads, which CVM does not; since #111 it is the review that closes them, not the fix),
**`agent-update-branch`** (jeffwlawson/winget-manifest-lint#52, motivated by a real trap, not theory
— see `friction.md`), **implement → review auto-cascade**, **review marks the PR ready** (it had
become a manual step on every agent PR), **`agent-implement-prd`**
(jeffwlawson/winget-manifest-lint#92 — the execution half of the PRD tier, which had been off this
list entirely), and **the publish contract it reads back** (jeffwlawson/winget-manifest-lint#93,
`docs/agents/ticket-shape.md` — not a workflow, and the reason the item below is one line rather
than three).

What remains is ranked by value per unit of risk, not by size. Anything that widens an agent's
write access sits below everything that does not, regardless of how useful it looks.

1. **Composite action for setup** (📋) — pure cleanup, now that five workflows duplicate
   checkout → node → ci → claude. jeffwlawson/winget-manifest-lint#92 added the fifth copy without
   changing a line of it, which is the argument.
2. **Agent-authored PR body** (✅ since #218, `write-pr`). Promoted from "cosmetic" on 2026-08-01,
   when the body was a hardcoded heredoc and the one thing an agent **could not** write (issue
   jeffwlawson/winget-manifest-lint#63 had nowhere to report a bug it was told not to fix but a
   comment inside a test file). Closed by the review rather than by `implement`: the opening run
   writes a fixed frame around a **summary block**, and the review writes the block and the title,
   rewriting both whenever anything was pushed since the block was last written. That is where an
   approach change happens, in a fix round as often as in the first build, and a description only
   the implementing agent wrote would be the first build's. Widens no write access: the review's
   posting job already held `pull-requests: write`, and the agent holds no token.
3. **Auto-cascade fix → review** (📋) — deliberately still manual. implement → review is safe to
   automate because it fires *once per PR*; fix → review fires *every iteration*, and keeping a
   human on that leg is what makes "should we act on this feedback?" a decision rather than a
   reflex.
4. **GitHub App identity** (✅ **for writes** since PRD #314; the rest is #305): retires the
   untracked `AGENT_PAT` expiry via per-run tokens, and may occupy the Reviewers sidebar the way
   Copilot's App does. **Closed for writes:** the loop's pushes, the pull requests it opens, marking
   them ready, its trigger labels and the PRD chain's comment on the parent are made as an App each
   owner creates with `init` (manifest flow, no form, no key file to handle), with a token minted per
   job for one repository and lasting an hour, in jobs that never run the agent. One composite
   action, `loop-token`, chooses App, then `AGENT_PAT`, then `GITHUB_TOKEN`, so the PAT stays a
   supported fallback and no install had to move. **Still open, as #305:** reviews, top-level
   comments, thread replies and commit statuses are posted as `github-actions[bot]`, which the
   author gate and every check that recognises the loop's own posts read by that login. Moving them
   means deriving the loop's login from the App's slug, and that half is also the one the Reviewers
   sidebar would need.
5. **Review self-improvement** (❌) — biggest capability gain, but flips review to
   `contents: write`. Deliberately declined: a reviewer that can commit on the strength of a
   confidently-wrong claim is worse than one that can only say it (see
   jeffwlawson/winget-manifest-lint#46).
6. **`agent-promote-queued`** (❌, **deferred** — jeffwlawson/winget-manifest-lint#91) — all that is left of what this list once
   carried as "PRD tier, ❌ ×3". Written off originally because nothing here needed sequencing;
   jeffwlawson/winget-manifest-lint#87 then needed it, and the answer was `agent-implement-prd`
   (jeffwlawson/winget-manifest-lint#92) plus a publish contract
   (jeffwlawson/winget-manifest-lint#93), neither of which is this workflow. This one sequences
   **top-level** issues, and every ordering that has actually come up was *inside* one PRD, where
   creation order already carries it. Ranked here rather than higher because the numerator is
   currently zero: what would raise it is a second PRD that cannot start until a first one merges.
   jeffwlawson/winget-manifest-lint#91 is open, unscheduled, and was detached from
   jeffwlawson/winget-manifest-lint#87 precisely so this chain would not build it. The label is
   already declared (§8), so the remaining cost is the workflow alone.

   Its former companion, `to-issues-prd`, has **left this list**: superseded rather than deferred
   (§1). What kept it here as a gap was the ordering obligation it used to discharge by publishing
   the sub-issues itself; that is now written down and verified by hand
   (jeffwlawson/winget-manifest-lint#93), so nothing is outstanding.
7. **`architecture-review`** (📋) — self-directed work generation. The autonomy tier, and the only
   *scheduled agent* in either upstream repo. Upstream publishes via `/to-prd-project`; here the
   equivalent is filing a PRD and stopping, with a human running `/to-tickets` on it to get the
   sub-issue shape the chain reads — which §10 requires anyway ("an agent that raises work never
   files it" applies at the *decomposition* step just as much). So what it now waits on is project
   skills, not the missing planning workflows: jeffwlawson/winget-manifest-lint#92 and
   jeffwlawson/winget-manifest-lint#93 between them removed the piece that would have had nothing to
   run the result.

## 10. Invariants

Rules that must hold as features are added, each recording a decision that is cheap now and
expensive to rediscover.

- **Auto-cascade review → fix only within a fix-round budget per pull request (per round on a PRD
  PR, #331), and never after a
  fix round that made no progress** (once, and only where an adopter asked for it, until #201 made
  it a budget; the early stop is #202's). This bullet read **never** until #102, and the amendment is below rather than in place
  of it, because the reasoning is what makes the new rule safe: `agent:fix` → `agent:review` was
  safe *only* because review added no trigger label, so every round still needed a human
  `agent:fix`. Automating the return leg with nothing bounding it closes a true cycle with no gate.

  **Since #98 that safe leg is walked by the loop rather than by a human.** A `fix` run that
  pushed adds `agent:review` itself, so a round closes itself out instead of leaving a fixed
  branch whose verdict still reads "add agent:fix" — the state nothing re-checked, which is the
  problem #96 exists to remove. Nothing above changed at the time: review added no trigger label, so
  the arrow stopped at review, and `agent:fix` was a human's to add. #102 below is where that half
  moved, and it moved under two bounds rather than by relaxing this one.

  **And since #111 the leg is load-bearing rather than tidying.** A fix run resolves nothing, so
  the review it asks for is the pass that *ends* the round's findings: it reads the code the fix
  wrote, closes what landed and counts what did not. "A round closes itself out" used to mean the
  verdict got refreshed, with the threads already closed by the run that wrote the fix; it now
  means the findings themselves are ruled on by something other than their fixer. What this costs
  is that the leg is no longer optional in practice — a round nobody reviews again is a round whose
  threads all stay open — and that is the right cost, because the alternative is the fixer
  closing them.

  **Until #202** a second bound sat under the first, and it is what made the leg safe to automate
  rather than merely acyclic. The review a fix asks for was by construction a **round 2** (an earlier
  verdict stands, every commit since is the loop's own, and at least one of them is a non-merge
  commit — `review/review-round.ts`), and a round-2 review could never produce the **round-1**
  *Changes recommended*: findings that survived a fix round got the round-2 row instead, whose line
  drops the promise of an automatic re-review and asks the maintainer to read the review, adding
  guidance where it helps, before labelling again (#96 decision 5, enforced in `deriveVerdict`, not in the prompt). The two rows share a heading and
  differ in the next step and in the key `verdict.json` carries, which is what an automatic fix
  would have to match on. So the leg could not be walked twice off one human label — the second
  round's only outcomes were *Approval recommended* and a human.

  **#202 retired that round rule** (PRD #200 decision 6), with the round-2 row and the commit walk
  that decided a round from commit authorship and merge parents. In 40 pull requests its stop asked
  for guidance 9 times and got it 0 times: the human simply re-added the label. What bounds the leg
  now is the budget and the **early stop** (#201 and #202, below). A later review may recommend
  changes and, with budget left, start another round; and after a fix round that closed none of the
  findings it was given, matched by id, none starts, whatever budget is left. Whether a review
  follows a fix round is read from the **verdict history** (`review/review-round.ts`): the latest
  verdict asked for a round (its `agent-fix-round` status, #297), and commits have landed since, or the fix run posted an out-of-scope
  note since without pushing (#213). The review still verifies every earlier
  finding, as it did in every round before.

  And a fix run that pushed *nothing* requests nothing. The threads it replied to already say why
  it declined, and the verdict standing on the head commit is still the right one: nothing has
  happened for a review to be about. Those threads stay **open**, which is the same answer #111
  gives everywhere else and lands here as a statement about who decides: a finding the loop
  declined is not a finding the loop may retire, so the round ends on a maintainer reading the
  decline and resolving the thread or pushing back. That is also what makes the optional
  "require conversation resolution" gate mean something (`docs/ADOPTING.md` §3b) — under it, the
  merge waits on exactly that reading.

  **Since #99 `update-branch` walks the same leg**, on the half of its work an agent wrote: a
  conflict resolution adds `agent:review` and a clean merge does not, because a clean merge carries
  the last verdict forward instead (#96, decision 6). The first bound is what holds it — one hop to
  a review whose own return leg is bounded separately (#102, below). The early stop does not judge
  it: a resolution posts no verdict, so the review it asks for follows no fix round unless the
  verdict before the conflict asked for one. That is the reading rather than a gap in it (#105,
  and #202 since the round rule went). The findings of the verdict a conflict interrupted have
  never been attempted, so judging the merge as a fix round would stop the loop on them, spending a
  human on a base branch moving and on findings no fix round ever saw, which is the one thing on
  this leg nobody chose.

  **And since #102 the return leg is walked too — once per pull request, and only where an adopter
  asked for it** (PRD #101, decisions 1–3). `auto-fix` was an input on the review workflow, default
  **off** (replaced by the fix-round budget in #201 and removed in #366); with it on, a `review.yml` job of its own adds `agent:fix` when the verdict is the
  *Changes recommended* that promises an automatic re-review, which
  until now promised it after a label the loop was not allowed to add.

  **This is the invariant amended, not an exception carved out of it.** The rule it replaces said
  *never*, and the reason was that automating the return closes a true cycle with no gate. There
  are now two gates and each closes it alone, which is what makes this a bounded arrow rather than
  a cycle:

  - **The early stop** (#202, which replaced the round rule above). After a fix round that closed
    none of the findings it was given, matched by the ids the workflow wrote into them, no further
    automatic round starts, whatever budget is left. New findings the re-review raised neither
    count as progress nor reset anything. The automatic fix selects on `startsFixRound`, which such
    a derivation cannot set; the verdict's line is the plain 🟡 one (#297), and on a PRD PR the park
    comment says the loop stopped for no progress. A pull request with one review round so far
    never stops here.
  - **The fix threshold** (#616). A round starts only where a finding at or above
    `AGENT_FIX_MIN_SEVERITY` is open; a review whose open findings are all below it approves over
    them as minor findings, so a round is never spent on lows alone, and the budget and the early
    stop bound only the rounds a real defect asks for.
  - **The fix-round budget** (#201, which replaced the `agent:auto-fixed` marker that held it to
    one). `AGENT_MAX_FIX_ROUNDS` automatic rounds per pull request, default 3, counted from the
    `agent-fix-round` statuses posted beside the verdicts that asked for a round (#297), so nothing
    but the pull request records them. On a PRD PR the budget is each round's (#331): a slice round
    counts only the statuses linking its own slice's reviews, and the final review only those
    linking final reviews, so slices do not share one budget. Until #201 this was one automatic fix per pull request, recorded by a marker label on the
    pull request itself. A human's own commits start no count again, so a later review that
    recommends changes once the budget is spent asks the maintainer for the label. Without this, a
    pull request a human kept pushing to could be fixed automatically over and over, each round
    making enough progress to pass the early stop.

  The budget is the gate that carries the decision. The early stop alone bounds a loop that changes
  nothing and not a *pull request*, and "the loop will fix this for you, as many times as you push" is a different
  product from the one PRD #101 asked for.

  What holds the two halves together is that the record and the job are one decision.
  `startsFixRound` is derived where the fix round's progress is known (`deriveVerdict`), from the
  budget step's answer the workflow passes in; the posting step writes the `agent-fix-round` status
  from it, and the job's `if:` selects on it. Since #297 no verdict line promises a round at all
  (#201's *Verdict lines*), so the one claim left to keep true is the count, and the job starts no
  round whose status is missing.

  The job it runs in is where decision 2 lands: no checkout, no toolchain, no agent, so the PAT is
  nowhere near the job that reads untrusted pull-request content and runs a model over it. That
  was a job of its own, `auto-fix`, holding `pull-requests: write` alone, until #257 folded it into
  the review's **posting job** as its last step, after `agent:review` comes off. The posting job is
  in the same shape and holds the writes the posting spends (below).
  Without the PAT no round is asked for at all since #201: the budget step starts none, and the
  verdict asks for the label. And since #201 the step decides from live state: it adds nothing where
  `agent:fix` is already on the pull request or a newer verdict stands, and a round it fails to
  start is said on the pull request.

  What is still worth saying twice is which arrow this is *not*: no workflow in the loop adds
  `agent:fix` on its own initiative, and the one that adds it at all does so within a budget an
  adopter sets (and may set to 0), on the one verdict that says no reading is needed.

  **And since #176 review adds a second trigger label, on an issue rather than a pull request**
  (PRD #171). The **advance**, `review`'s `advance` job, which runs after the posting job and
  runs the command `review:advance` (#423), re-adds `agent:implement` to a **PRD PR's parent** when
  a slice round ends on the one verdict the chain moves on from: 🟢. `fix` carries no copy: on a PRD
  PR every fix run asks for a review, whether or not it pushed (PRD #222), so every round ends in a
  review and its advance. It is an arrow for the same reasons the return leg is one. It lands on the
  parent, never on a pull request, so no review round can be started by it. The run it starts either
  builds the next slice on the PRD branch, hands the PRD PR over, or refuses into `agent:blocked`.
  And it is bounded by the number of sub-issues, since a finished PRD refuses the label. It is in the
  fix round's shape (no checkout, no model, and the loop's App token, `AGENT_PAT` or nothing), and on
  by default, because it only ever fires on a PRD PR, which only the PRD chain opens.
- **A trigger label is on while its run works, and never outlives it** (#236). It used to be
  consumed on entry and swapped for `agent:in-progress`; now every run leaves its trigger label on
  and takes it off in its last step, on success, failure, refusal, timeout and cancel alike, which
  is why that step is `always()` and why it depends on #220's failure step firing on a cancel too.
  Every trigger label the loop adds is **removed first**, since an add on a label already there
  fires nothing. And a review or a branch refresh whose pull request moved while it worked asks
  for itself again at the end, the one request a label that was already on could have swallowed.
  That is a third trigger label review adds, on its own pull request, and not an arrow of the
  loop's: nothing in the loop pushes to a pull request while its review runs, since every run that
  pushes shares the review job's concurrency group, so only a human push sets it off. `fix` does
  not ask for itself again, because a second fix run answers the same open threads twice.
- **Review stays `contents: read`.** It is the one agent that cannot mutate the branch, and that
  is what bounds the damage a wrong review can do. Adding self-improvement (§9.5) forfeits this.

  This used to read "…and also requires moving review into the `agent-mutate-pr-*` group", which had
  the concurrency argument backwards and cost a live race to notice
  (jeffwlawson/winget-manifest-lint#102). Review's exclusion from that group was never a consequence
  of it being `contents: read`: the hazard is not review *writing*, it is review *reading during
  another job's write*, and `contents: read` does nothing about that. See the next invariant.

  **Since #133 the invariant is about the review *job*, not the review workflow.** Closing a
  verified thread needs `contents: write`: `resolveReviewThread` is refused to an installation
  token without it, while the reply beside it is not. That was confirmed on a scratch pull request
  on 2026-09-24. So the resolve runs in a sibling job, which holds `contents: write`. It checks
  nothing out, installs nothing and runs no agent. Its input is the list the review runner wrote,
  in which every thread id is one the runner handed the agent. The job that reads untrusted content
  and runs a model still holds `contents: read`. The job holding the write has nothing to write
  with. `AGENT_PAT` was the alternative, and was declined because it would have made resolving
  depend on a secret an adopter may not have set.

  **Since #257 that sibling is the review's one posting job, and the review job holds no write at
  all.** The `resolve` job resolved the threads after the review job had already posted the
  overview, so the overview's *Resolved since last review* claimed closures before they happened,
  and claimed them for good wherever the resolve failed. Now the review job runs the model and
  posts nothing, and the posting job, which runs no model, resolves first and posts after: the
  overview lists what actually resolved. It holds `contents: write`, `pull-requests: write` and
  `statuses: write`, the union the `resolve`, `auto-fix` and `advance` jobs and the review job's
  own posting held, so no caller's grant moved. The model never runs in a job with a write scope.

  The caller's grant has to move with the pin, and there is no degraded mode to fall back on: a
  called job cannot hold more than its caller granted, and GitHub refuses the elevation by failing
  the whole run before any job starts. `doctor` reports a review caller still on `contents: read`
  as an error for that reason.

  The posting job is also the one exception to the next invariant: it sits in **no** concurrency group.
  Joining would give it the waiter slot, and it could then evict a fix a human queued while the
  review ran. Overlap costs little instead. A fix run shown a thread that already carries its
  closing reply is told the close is the only thing outstanding on it and is not asked to answer
  it, and a review that races the resolve re-verifies that thread and closes it without replying
  again.

  What overlap would cost since #257 is the order. The group is released when the review job ends,
  before anything is posted, so a fix or a refresh queued behind the review starts while the
  posting job is still writing, and would read the previous round's feedback or copy a verdict that
  is about to be replaced. So both wait, past their pre-flight, while `agent:review` is on the pull
  request, which the posting job takes off only after every result is posted. The wait is bounded
  by the posting job's ten minutes and then goes on with a warning, so a label nobody will take off
  costs time and not the run.
- **One concurrency group per PR, one per issue.** Every workflow that touches PR *n* — review,
  fix, update-branch — sits in `agent-pr-${{ github.event.pull_request.number }}` with
  `cancel-in-progress: false`; `agent-implement` sits in a per-issue group. Not one group per
  *mutation*: until jeffwlawson/winget-manifest-lint#102, review had its own group on the theory
  that a `contents: read` job is harmless to run alongside a push, and so `agent:fix` could push
  while `agent:review` was diffing the same branch. The review that comes out of that describes a
  tree state that never existed — plausible, confident, and about nothing. There is no case where
  concurrent review + mutate on one PR is wanted.

  **The group displaces one race rather than closing it, and review has to refuse the remainder.** A
  first draft of this said "the cost of serialising is a review that waits", which is the one cost
  it does not have. Review pins everything to the head SHA in its `labeled` payload — the checkout,
  and `commitOID` on the posted review — and that payload is snapshotted at *label* time while the
  group decides *start* time. So: a fix is running, a human labels `agent:review`, the run snapshots
  A and waits, the fix pushes B and frees the group, and review then reads A cleanly and reviews it.
  Reading-during-a-write became reading-after-one: no torn tree, but every inline comment lands on
  an ancestor commit and GitHub renders it outdated. The mutates already catch their version of this
  at push time — `--force-with-lease` pinned to the same payload SHA — so review, which publishes
  rather than fails, is the only one that needed a check, and it makes it in its own preflight
  (jeffwlawson/winget-manifest-lint#105). It refuses rather than re-targeting the live tip: a review
  is a statement about the commit a human pointed at, re-pointing it would drag `commitOID` and the
  CI wait to a SHA nobody labelled, and re-adding the label is one action.

  **What `cancel-in-progress: false` actually buys**, since it is not a queue and the difference
  bites: GitHub holds **at most two runs per group — one running, one waiting** — and the waiting
  slot has depth 1 and always holds the *newest* arrival. A third arrival cancels the current
  waiter. So the flag protects the run already going, **not** the work behind it, and repeatedly
  re-labelling cannot stack runs (found by re-labelling jeffwlawson/winget-manifest-lint#100 three
  times). There is no "reject the newcomer, keep what is running" mode — only cancel-active or
  cancel-waiter — and a job-level `if:` cannot supply one, since it reads context data only and is
  evaluated after the group frees.

  **The collapse extends that rule across workflows, and the loss is silent.** The waiter slot is
  per *group*, not per workflow, so a queued review is now evictable by a mutate label — which it
  was not in `agent-review-pr-*`, where nothing else could reach it. Concretely: `agent:fix` is
  running on PR *n*, a human adds `agent:review` (takes the waiter slot), then adds
  `agent:update-branch` — a third arrival, so by the rule above the queued review is cancelled
  before its first step. Having run nothing it never reached `Transition labels`, so `agent:review`
  is still on the PR with no comment and no `agent:blocked`: it reads as pending and will never
  run, and re-adding a label already present fires no `labeled` event, so recovery is
  remove-then-re-add. Accepted rather than fixed, because a cancelled run executes no step —
  nothing inside these workflows can observe or report it — and the alternative is the separate
  group whose race this invariant exists to close.

  **Residual, live since jeffwlawson/winget-manifest-lint#92 (PRD tier).** `agent-implement-prd`
  pushes to a PR's branch under `agent-implement-prd-issue-<parent>` while review and fix use
  `agent-pr-<prNumber>` — different groups, so the same read-during-write race exists one level up.
  Group keys cannot close it: an `issues` event carries no PR number, so the two cannot compute a
  shared key. The happy path does not overlap — the review a run requests is a **slice round**
  on the PRD PR, and the chain pushes nothing more to that branch until the round ends on an
  approval and the review's advance re-adds `agent:implement`; and the next run's merge step refuses while
  `agent:review`, `agent:fix` or `agent:update-branch` is on it; but a human labelling `agent:review`
  on the draft PRD PR mid-chain would hit it. Accepted knowingly rather than fixed; if it ever
  bites, the fix is a preflight refusal in review when the linked issue has an active PRD chain —
  not a concurrency change.
- **Review is requested once per slice round, plus one final review.** Until PRD #171 this read
  "once per PR, never once per slice", and the PR was the unit of review because it was the unit of
  merge. The two are now different things. Since PRD #222 there are no slice PRs: the **slice
  round** is the unit of review, a round on the PRD PR that `agent-implement-prd` requests for each
  slice it builds, and the chain builds nothing further until that round ends on an approval. The
  **PRD PR** is the unit of merge: the finishing run asks for its one **final review** when more
  than one slice landed, and that review looks for what spans slices. What still holds is the half
  that was the point: there is **no per-slice review workflow**, and nothing reviews a slice while
  code is still being added under it, so the stale-anchor problem #102/#105 spent two rounds fixing
  does not return. The automatic fix is bounded per round on a PRD PR (since #331: every slice
  round, and the final review, has its own budget) and per pull request elsewhere (above). The
  reasoning, and the cost this replaced, are in
  [§2a's trade](#the-trade-the-slice-round-is-the-unit-of-review-the-prd-pr-the-unit-of-merge).
- **Two workflows may share a trigger label only if exactly one of them speaks.** `agent-implement`
  and `agent-implement-prd` both fire on `agent:implement`, and partition by issue shape. Whichever
  does not own the shape defers: no comment, no label edit, `exit 0`. A comment there is a second
  voice contradicting the run that *is* handling the event; a label edit is a race — and the one
  label at stake is `agent:implement` itself, which the PRD chain's advance re-adds to start its
  next slice.
  So the partition is settled before either preflight says anything at all, ahead of even the
  closed-issue refusal. See §2a; `tests/workflows.test.ts` holds both `defer` bodies to it.
- **The parent is the control point; a sub-issue is never labelled directly.** A batch carries
  `ready-for-agent` on every ticket and `agent:*` on none of them; one human adds `agent:implement`
  to the parent and that starts the whole chain (`docs/agents/ticket-shape.md`, §8). The chain is
  the only thing that schedules a slice, so hand-labelling one is a second scheduler with no view of
  the first — it would branch that slice off `main` while the chain accumulates onto
  `agent/prd-<n>-*`, giving one PRD two PRD PRs. `agent-implement` refuses any issue with a parent
  (jeffwlawson/winget-manifest-lint#90) other than a tracking issue (`agent:tracking`, #1068),
  whose sub-issues are its rows and no PRD's slices, so today that attempt is caught rather than obeyed, but the
  refusal is a backstop and not the rule: the rule is that nothing labels a sub-issue in the first
  place.
- **Creation order is execution order, and the edges are the record rather than the schedule.**
  `agent-implement-prd` walks sub-issues in API order and never reads `blocked-by`; the topological
  sort happens once, at publish time (§2a, `docs/agents/ticket-shape.md`). Two consequences that
  only look like details. **Publish sequentially, blockers first** — a parallel publish has no
  defined order, which is the same bug arriving by accident. And **a wrong order is repaired by
  moving the sub-issue**, through the parent's ordering, not by teaching the chain to read edges: an
  edge-reading chain has to decide what to do with a cycle, a missing edge and an edge pointing out
  of the PRD, and each of those answers is a scheduler nobody asked for. The hazard the rule buys is
  worth naming: dragging a sub-issue in the parent's UI silently rewrites the execution order of a
  chain that has not run yet, with no other visible effect anywhere.
- **Containment transfers authorisation; sequencing does not.** One `agent:implement` on a PRD
  parent authorises every slice, because the parent *contains* them — the body is the spec and the
  slices are pieces of it. `blocked_by` is the other relationship: it orders separate deliverables,
  each with its own PR and its own reviewer, so chaining through it would authorise work nobody
  asked for, transitively (A→B→C: labelling C implements three things), and some blockers are
  decision tickets `wayfinder:` already refuses. That is why a blocker check belongs on a flat issue
  and on a PRD parent (#14) but never on a sub-issue, where it would contradict the ordering
  contract and discover mid-chain what belongs on the parent. The table and the sub-issue row's
  reasoning are in §2a, under
  [*Containment transfers authorisation*](#containment-transfers-authorisation-sequencing-does-not);
  it is there rather than only here because the rule keeps being re-derived when it is questioned.
- **No label marks a waiting issue; the "blocked by" link does.** `agent:queued` was declared for
  it, written by a human and touched by no workflow, and it is retired (#204, §8). A native
  `blocked_by` edge says the same thing and is read: `implement` and `implement-prd` refuse an issue
  whose blocker is still open, naming it. A label beside the edge was one more thing that could go
  stale against it, and inside a PRD against an ordering the chain already holds. If
  `promote-queued` ever ships (§1, §9.6), it reads the edge.
- **Every workflow refuses a terminal target before it does any work.** A closed or merged PR, a
  closed issue: the guard is the first step, it is itself ungated, and it runs before checkout,
  before `npm ci`, and before the label transitions, so a refused run never transitions a label
  and never has a working tree to be wrong about. The failure it prevents is not
  a crash but a *plausible* result: review had no guard until jeffwlawson/winget-manifest-lint#102
  and would review merged work in full, then fail at `gh pr ready` under a warning blaming a missing
  `AGENT_PAT`, which is a wrong diagnosis of a real problem. Each refusal says which state it
  refused; two refusals that read alike are two states a human cannot tell apart from the comment.
  `tests/workflows.test.ts` holds all five workflows to all three properties — guard first, guard
  ungated, no label transition on a refused run. In `agent-implement-prd` the third covers a
  *deferral* as well as a refusal, which is the same property for a stronger reason: a run that
  stepped aside for its sibling must not have claimed the issue on the way past.

  One difference is not yet reconciled: review adds `agent:blocked` when it refuses
  (jeffwlawson/winget-manifest-lint#102 asked for it), while fix, update-branch and implement leave
  only a comment. That is a difference in what a refused label leaves behind, not in what gets
  refused. Unify it in either direction when someone next touches these — the argument for the label
  is that a comment scrolls away; against, that a merged PR keeps a stale `agent:blocked` nobody
  will ever clear.

  Re-examined in jeffwlawson/winget-manifest-lint#105 for the moved-head refusal specifically, where
  the PR being refused is healthy and green, and kept, on two grounds. The label is defined as "a
  run failed **or was refused**; needs human attention" (docs/ADOPTING.md §3), and attention is
  precisely what is owed: `refuse()` also takes `agent:review` off, so without the label a PR that
  silently never got reviewed carries no signal at all. And this refusal is self-clearing where the
  closed/merged one is not — the remedy the comment gives is re-adding `agent:review`, and
  `Transition labels` removes `agent:blocked` on the way in. So the objection above (a stale label
  nobody clears) applies to the terminal-state refusal only.
- **The reviewer closes a thread; the fixer never does.** Since #111 (#109, decision 1) an
  `agent:fix` run replies in every thread it was **asked about** — `addressed` or `declined`, with
  the reason — and resolves none of them. A thread closes when a **review** has read the current
  code and ruled the finding landed, with `resolutionReason: ADDRESSED` and a reply saying why, or
  when a human closes it.

  *Asked about* is every unresolved thread it was shown bar one shape, and #133 is where the two
  came apart: a thread whose resolve failed already carries the reply that settles it, so it is
  rendered for its evidence and kept out of the list a reply can land in (`threadIds`). Shown and
  answerable had to stop being the same list, because the fix half owes an outcome on everything it
  is asked about and posts each one as the same bot the next review reads — so the round after it
  saw a thread nobody had settled and settled it again.

  This used to read "*only `addressed` resolves a thread*", which bounded the right hazard on the
  wrong side. Auto-resolving a *decline* would let an agent bury a disagreement; auto-resolving an
  *addressed* one let it mark its own work done — and because a resolved thread is dropped from the
  feedback the next review is handed, the one pass whose job is "did it land?" could not see what
  it was checking. #105 patched that with a checklist in the review body; moving the close to the
  reviewer is the cause rather than the symptom.

  Every review does it, after a fix round or not: a human may have pushed the fix, and "is this still true
  of the code in front of me" has the same answer whoever wrote the commit. A finding the review
  says nothing about **stays open**, which is the direction this has to fail in — a finding nobody
  checked is not a finding anybody settled.
- **A maintainer's decision on a finding is final, and the loop may not revisit it.** Since #112
  (#109, decision 10) a thread a *human* resolved is passed to every later review as settled, with
  the instruction not to raise it again **including by rephrasing** — the record matches findings by
  id and never by text, so a re-derived finding gets a new id and nothing downstream could tell it
  was the settled one coming back. And a thread where a maintainer replied declining the finding is
  closed by the reviewer as `WONT_FIX`, quoting their reply, and stops counting toward the verdict.

  The review reports the decline; it never takes one. It has no `declined` to reach for on its own
  authority, a reply it cannot read as a refusal leaves the thread **open**, and — the half that is
  structural rather than asked for — a decline closes a thread only where a reply that passed
  `isTrustedAuthor` is on the thread. Every feedback surface on a public pull request is
  world-writable, so a gate the *agent* applied would be one a comment could argue its way past.

  The asymmetry is deliberate: an open finding that should have closed costs a round, and a closed
  finding that should have stayed open costs the decision — silently, since `resolutionReason` is
  readable nowhere afterwards. That is why the quote is the reply's whole content: a maintainer
  whose words were misread can see it in one glance and reopen the thread.

  **The quote is evidence, not an attribution.** A `VerificationEntry` is `id`, `status` and `note`
  — no field names *which* comment the review read as a refusal — so the closing reply says "this
  review read a refusal here; the latest maintainer reply on the thread is this", and the brief
  rules the decline on that same latest reply. Written the other way round it asserted "@x declined
  this", which on a thread where two people spoke lands on whoever wrote last: a maintainer named
  as having taken a decision they did not take, and — where the last word reversed an earlier
  refusal — a finding retired on a reply asking for it to be fixed.
- **A finding an earlier review missed counts against the merge, in every round.** A real problem a
  later review finds in code an earlier review already read is labelled *previously missed*, and is a
  fix-before-merge finding like any other (#109, decision 4; `shared/review-findings.ts`).

  **This changes #96's round-2 rule**, which sent everything a verification pass newly noticed to
  `followUps` — filed as an issue *after* the merge it should have stopped. The reasoning then was
  that round 2 is a verification pass and not a fresh review, which is right about its *job* and
  wrong about this case: a finding in code the record already covered says the record was wrong
  about this pull request, which is a stronger reason to stop the merge than an ordinary finding
  rather than a weaker one. Until #202 the bound around it was the round rule, so a
  previously-missed finding asked a maintainer to read and reply; since the round rule went it
  derives the row any other finding would, and the budget and the early stop bound the round it may
  start. Genuinely out-of-scope findings still go to
  `followUps`, on the bar stated with that list.
- **A label on a finding is presentation, and one predicate decides what counts.** Every entry in
  `findings` is fix-before-merge by definition — #96's decision 1 leaves a finding two kinds and
  `followUps` is the other — so `countFixBeforeMerge` and `reviewRecord` both take *every* finding,
  whatever its placement and whatever its body opens with, plus the carried findings ruled still
  open. `**Findings:** N` is therefore the record's own size, entry for entry, and a test asserts
  that equality over every shape of review rather than over an example.

  A predicate over the label was a **second definition of "a finding counts"**, and the two
  disagreed in the unsafe direction twice. In a file the pull request never touched there was no
  thread, so the record was the only surface: an unlabelled finding was recorded and counted
  nowhere, and the review posted *Approval recommended* and a `success` status over a populated
  *Open* group. On a diff line it got a thread and an id and still reached no group and no count in
  the round that raised it — then counted through `stillOpen` in every round after, so the same
  finding was non-blocking when found and blocking for ever after with no code change between.

  The label is still asked for in both halves of the brief, and since #135 it is no longer what a
  human reads on the thread: `threadBody` strips it and opens with the severity badge instead —
  *fix before merge* being what every finding in the list is, it told a reader nothing while
  displacing the one thing that does. What the label may never be again is a thing the machinery
  reads: the one survivor is *previously missed*, which selects a **group** and not a count, is
  read off the body the model wrote, and is kept beside the badge on the thread for that reason.
- **Severity orders the record, and decides one thing, through the repository's threshold.** Since
  #113 (#109, decision 9) every finding and every follow-up carries `high` / `medium` / `low`. The
  review body sorts each group worst first and badges each entry; `deriveVerdict` never sees it,
  and the follow-up cap never sees it. Since #616 it decides **one** thing, once per review, through
  `AGENT_FIX_MIN_SEVERITY` (`medium` where unset): whether the open findings are threads that block
  the merge, where any one is at or above it, or **minor findings**, recorded and filed at merge
  as one issue per pull request (#625), where none is (`placeByThreshold`). It never reorders the record, never drops a finding, and decides
  nothing finer; `high` meets every threshold, and a finding with no rating, or an unmet criterion,
  meets it whatever it says. With the threshold at `low` nothing is ever below it, and a test permutes
  the ratings across a review and holds the outcome, the count and the kept follow-ups identical;
  at every threshold it holds every finding in the record, as a thread or a minor entry, in the
  reviewer's order.

  That is the bargain, amended, and it is the one #96 struck when it retired *judgement call*: a
  dial the model turns that changes the outcome means every review has to be read to find out which
  way it was turned. The threshold is the maintainer's dial, not the model's, and the model is told
  what a rating costs: an inflated one holds up an approval and buys a round, and an understated one
  sends a real problem to a follow-up. `low` is a **real but small defect** — nameable, with a stateable
  consequence — and not a place to put the preferences that are still posted nowhere at any
  rating.

  The rating is written into the finding's own marker by the workflow, beside the id, because it
  has nowhere else to survive a round: a carried finding reaches a later review as an id and one
  line of text, and a record that badged what this round found and nothing it carried would be
  sorting half a list.

  Since #135 the badge is a **tinted pill image this repository hosts**, at a URL built from the
  manifest and pinned to the release that posted it — #109 decision 9 ruled out *hotlinking*
  GitHub's own chips, which is a dead image the day their URL moves, and a tag-pinned asset of our
  own is immutable. The same badge opens the thread, so the two surfaces cannot label one finding
  two ways. Two things keep the picture from being the only copy: its alt text is the word, and
  every reader that turns a body or a thread into prompt text reduces the tag to that word
  (`withSeverityBadgesAsText`). One surface renders no image at all — the `**Severity:**` line of
  an issue the follow-ups workflow files, which is an agent's task description and outlives the
  pull request the URL is pinned beside.
- **The review body is a record, and its newest copy is the current statement.** Since #113 (#109,
  decision 8) it is Copilot's overview in order — `## Agent review`, the assessment, one sentence
  naming what is unresolved, the step in italics, `**Findings:** N` with its severities, then
  the collapsible groups, *Open* (this round's entries marked *new*) first, then *Minor findings*
  (#616) directly after it, in its place when nothing is open, *Follow-ups* where it always was,
  then *How this was checked*, then a rule and the run. *What changed in this PR* was the last section until #218
  moved the description into the pull request's body. The groups and their order are listed in
  `GLOSSARY.md` (the review body paragraph) and in `docs/ADOPTING.md` (*Reading the review body*);
  `renderBody` in `shared/review-output.ts` is what renders them, and where the prose disagrees
  with it, the code is right.

  The heading is there because **every agent in the loop posts as `github-actions[bot]`**, so in a
  timeline the overview and a fix run's thread replies are one author saying more things. The rule
  above the run link is the body's **only** divider: between the groups it would read as a section
  break in a list that is one record.

  Two rules make it a record rather than a rendering, and both are about which entries carry a
  finding id. An entry with **no thread** carries its id, because the newest body naming it is the
  only thing keeping it alive; an entry **with** one does not, because the thread is its record and
  a second copy is one a maintainer cannot close. Since #127 the first rule reaches only the body
  entries v0.4.0 left behind — every finding a review raises now has a thread — and it is kept for
  exactly those, until they close. And a **resolved** entry carries none in either
  case — an id written back would hand a closed finding to the next round as something still to
  rule on. A threaded entry carries a **link** instead, read off the thread's own comment; a fresh
  finding carries neither, because its thread is opened by the same `addPullRequestReview` call
  that posts the body and so has no URL while the body is being composed.
- **The prose beside the record restates no finding, and is capped where it is read rather than
  where it is asked for.** One 250-word `summary` mixed what the change is with what the reviewer
  verified, and a prompt-only limit is one a model can talk its way past — #122's body was a
  checklist and then every finding again as a paragraph. It is now `assessment` (one sentence
  naming what is unresolved, under the heading, with a code-built fallback) and `howChecked`
  (capped in the schema, on every review).

  What the change *is* left the review body altogether in #218. It is the **summary block** in the
  pull request's body, beside the title, both capped in the schema (`summary` by words, `title` by
  characters) and written by the posting job, never by the agent. The update rule is read from the
  block rather than from the verdict history: the block carries the head it was written at, and a
  review rewrites block and title where anything was pushed since, a fix round included, and leaves
  both where nothing was. The review owns the text between the markers and nothing outside them,
  and the splice is made against the body as it stands when the review is posted, so a
  maintainer's notes survive byte for byte. A maintainer's edit **inside** the block is input to
  the next rewrite, not a lock on it.
- **Every fix-before-merge finding is anchored at something the pull request changed, and there is
  no body placement.** Since #127 (superseding #109, decision 3) `placeFindings` returns two
  placements, both of them threads: a line the diff covers, or the changed file the anchor has
  drifted past. A finding in a file the pull request never touches is **not posted as a finding at
  all** — it is recorded in `followUps`, filed on merge like any other, and the body says under the
  count how many were moved and why.

  Decision 3 recorded such a finding as an entry in the review body, and three defects followed
  because GitHub will not attach a thread to a file outside the diff — not even a file-level one.
  The maintainer could not settle it (#124): with no thread there is no reply, so `verifyCarried`
  could close it only by ruling it *fixed*, and one such finding could hold a pull request at
  *Changes recommended* for ever. It lost its evidence when carried (#126), since a carried entry
  keeps one line. And it blocked PRD #101, because an automatic fix running unattended must not be
  built on findings a human cannot retire.

  **Removing them rather than managing them** is the decision, and the reason is that the third
  case does not exist: a problem in a file the pull request never touched is *caused* by something
  the pull request changed, or it is out of scope. So there is always a changed place to anchor it
  at — the change that makes the other file wrong — which is an ordinary thread the existing
  machinery already verifies, resolves and lets a maintainer decline. The brief asks for that
  anchor and for the untouched `path:line` in the text; the workflow decides the other arm
  deterministically, because *is this anchor in the diff* is a question about the diff and not a
  judgement to delegate. Copilot code review has no equivalent problem for the same reason: across
  915 public overviews none of its findings sat in a file the pull request did not change, and its
  body-only *Previously missed* entries never block.

  That deterministic arm has to be able to fail for **one reason only** — the file is not in the
  diff — or the inference under it is unsound. Three other reasons were found, and each costs a real
  blocker its place in the count rather than only its thread.

  The **spelling**: the model's `path` is stored verbatim, so `./src/api.ts`, `b/src/api.ts` or a
  trailing space missed a key of `src/api.ts`. `placeFindings` retries a miss against those
  spellings and accepts only a candidate the diff actually holds, anchoring the finding under the
  diff's own spelling because that is what GitHub matches a thread against too.

  The **key that was never written**: the keys were sliced off `+++ b/`, and four kinds of change
  name no new side — a deletion writes `+++ /dev/null`, and a pure rename, a binary change and a
  mode change write no `+++` line at all. So "you deleted `src/gone.ts`, which `src/index.ts` still
  imports" — a finding anchored at exactly what the change did, which is what the brief asks for —
  was demoted for having been anchored well. `parseDiffLines` now keys **every file the diff
  touches**, and one with no new side is an empty set, which `placeFindings` reads as a file-level
  thread. That is the only anchor GitHub has for any of them either. Its `diff --git` header is read
  rather than guessed at: an unquoted `a/x y b/x y` is ambiguous until the halves are known to be
  equal — which is every header but a rename's, and a rename names its destination on a `rename to`
  line of its own.

  The **key written wrong**: git decorates a path it prints. One it has to escape is quoted and
  octal-escaped by byte — every non-ASCII name under the default `core.quotePath`, and a `"`, `\` or
  control character under any setting — and one with a space gets a trailing tab on its `+++` line.
  Sliced off verbatim, both keyed a path no file has, so a finding on a non-ASCII file was demoted
  and one on a spaced file lost its line. `parseDiffLines` undoes both wherever a path appears, the
  review's diff is made with `core.quotePath=false` so the model copies real paths, and
  `placeFindings` unquotes a path the model copied quoted anyway. The same parser now consumes each
  hunk by its `@@` counts: an added line whose text starts `++` arrives as `+++…`, and read by
  prefix it was a header — skipped, numbering the rest of the file one short.

  Each of those was one more decoration the patch parser had not learned yet, found one review
  round at a time. So **the patch no longer decides which files are in the diff**: git's file list
  does (`git diff --name-status -z`, NUL-separated and never quoted), and the patch only numbers the
  lines. And the inference is narrowed to the case it is true of — a *real file* the change did not
  touch. A path that is no file at the reviewed head is a slip in the review, and the finding behind
  it may be a blocker in a file the change did touch; it is still recorded as a follow-up, but the
  review says a human has to look, so the verdict is *needs a closer look* rather than green.

  Three things ride along. The count and the record stay one set — `countFixBeforeMerge` subtracts
  exactly the findings `placeFindings` did not place, so `**Findings:** N` is still the record's own
  size. The **cap on the follow-ups does not reach a moved finding**: the cap is a survivable,
  announced loss for a list the model wrote knowing it was out of scope and was told where it would
  be cut, and for a moved finding it is a deletion, since that finding is already off the count and
  out of the record and the follow-ups are the last surface it has. So `recordFollowUps` caps the
  model's half and puts the moved ones in front of the result, the list can run past
  `MAX_FOLLOW_UPS` by exactly the number of unanchored findings, and the payload carries the length
  of that exempt prefix so the cap the filing end re-applies bites on the same half. And the **body
  entries v0.4.0 already wrote** are carried and verified as before until they close (decision 5),
  because the entry is the only record that such a finding exists: a version that stopped reading
  them would drop a fix-before-merge finding off every pull request open at the upgrade, silently.
- **The latest agent review is read from the end of the connection, never the front of the first
  page.** GitHub returns a pull request's reviews oldest-first, so `reviews(first:50)` and a `.pop()`
  is "the newest of the fifty oldest" — correct until the fifty-first review and wrong for ever
  after (#125; #127, decision 4). The findings record is always read out of the latest review body,
  so past that point every later round is handed a record from long ago: findings the rounds since
  closed come back by id as still open, with nothing on the pull request saying why. `reviews(last:50)`
  is the same one page taken from the end, and the fixture that holds it honours the pagination
  argument — one that returned every node whatever was asked would pass on the broken query too.
- **A label name renders as code in the body and as plain text in the status, from one sentence.**
  `VERDICTS` holds the plain wording because a commit status description renders no Markdown —
  a backtick shows up in it literally — and the body decorates it on the way out. Two spellings in
  the table would be two lines that can disagree, which is the failure the derived verdict exists
  to remove.
- **Every world-writable input is author-gated.** Issue and PR text reaches agents only from
  collaborators or our own bot. `agent:fix` pushes code, so an ungated input there steers commits.
  See [platform spec §4.1](./platform-spec.md#41-the-loops-identity).
- **In the Actions orchestrator, the agent never holds the GitHub token.** The binding rule is
  [platform spec §3](./platform-spec.md#3-safety), outcome 1: no write credential reaches the
  agent, whatever invokes the runner. This is how Actions meets it, and why.

  Context is fetched before the agent starts and the token is scrubbed, so the
  no-push/no-label/no-comment boundary is technical rather than conventional.
  Top-level comments (§4) do not weaken this: the agent *reports* them in its structured output and
  the workflow posts them, which is the same shape as thread replies.
- **An agent that raises work never files it.** `agent:fix` may say a follow-up is needed; it
  cannot create the issue. `architecture-review` upstream has the same shape — it files a PRD and
  stops, and a human labels it `agent:implement`. Collapsing the two closes a cycle with no gate,
  the same failure "never auto-cascade review → fix" above already guards against. Concretely: no
  workflow gets `issues: write` unless filing is its job — `tests/workflows.test.ts` holds every
  workflow to that, exempting only the two `implement` workflows — both halves of each pair since
  jeffwlawson/winget-manifest-lint#98 — `token-expiry.yml` by name, and the `follow-ups` pair for
  the reason immediately below, so a new one is covered on arrival (`agent-review` had been granted
  it unused, jeffwlawson/winget-manifest-lint#101). Harvesting top-level comments into issues
  (jeffwlawson/winget-manifest-lint#79) was never built. Since #213 the fix agent's out-of-scope
  notes reach an issue through the **review**, which rules on each and records the ones it
  promotes in its own follow-ups; the fix agent still files nothing and writes no record.

  **Amended by `follow-ups` (#44), in its second half only.** This used to continue "*filing is a
  separate, human-labelled step*", and that clause is now false: a merged pull request's recorded
  out-of-scope findings become issues with nobody labelling anything. The clause is written out
  here rather than deleted, because an invariant that quietly loses a sentence reads to the next
  person as an oversight in whichever workflow contradicts it.

  What was being protected survives intact, and is the whole of what this bullet now asserts:

  - **The agent that raises the finding still never files it.** It is the review agent, and review
    holds `contents: read` and `issues: read`, which files nothing (#348). It emits the findings into its own review
    body; a separate workflow, started by the merge, reads that body.
  - **The workflow that holds the permission runs no model.** `follow-ups` installs no agent and
    declares no secrets — what would be the agent's judgement is a pure function over plain objects
    (`shared/follow-up-plan.ts`). That is also what keeps reading arbitrary issue bodies while
    holding `issues: write` from being a prompt-injection surface, which is a property the
    human-labelled step never gave us.

  **Why the change is a move of the gate rather than the removal of one.** The concern behind the
  invariant is an *unattended cycle* — work raised, filed and built with no human in it. The gate
  is still there and has moved from **before filing** to **before building**: stubs arrive
  `needs-triage`, never `agent:implement`, so nothing a review raises is ever built until a person
  decides it should be. What the old position actually bought was a maintainer reading every review
  before merging and opening the issues by hand, which is the labour this loop exists to remove —
  and the failure it produced was silent, since an unfiled finding leaves no trace at all. Opt-in
  is what had already failed.
- **No agent reads its own output back as input.** The invariant above closes by a different door
  if it does. See [platform spec §4.1](./platform-spec.md#41-the-loops-identity).
  `gh pr comment` posts as `github-actions[bot]`, which `isTrustedAuthor` trusts on
  purpose — so without a filter the agent's own "worth a follow-up issue" note returns next run as
  `# CONVERSATION`, under a prompt heading that says to address or decline it. The agent raises the
  follow-up and the agent, one label later, does it, with no human in between; the quieter variant
  is worse, where it simply addresses the note and expands scope in exactly the way the note existed
  to avoid. So every top-level comment carries `<!-- agent-fix:top-level -->` and
  `pr-feedback.ts` drops marked comments from the `conversation` surface. Narrowing that surface
  costs nothing: the review → fix handoff runs through `reviews`/`reviewThreads`, not `comments`.
  It also keeps `hasFeedback` honest — a PR with every thread resolved and no human input still
  refuses, rather than finding "feedback" the agent wrote itself. That took a second step (#160):
  `hasFeedback` reads the **answerable** set — a review summary, a thread in `threadIds`, a comment
  in `conversationComments` — rather than the rendered one, because the loop's own unmarked status
  notes and a thread awaiting its close are rendered as evidence and owed nothing. Read off the
  render, a PR whose only conversation was an `agent:fix run failed` note did not refuse.

  **Two markers since #104**, and since #159 an author bound under them. The marked kinds are the
  two a fix run writes *to be read* — a top-level comment and, added by #104, the record of what it
  did with the conversation comments, under `<!-- agent-fix:conversation-outcomes -->`. Marked for
  the reason above — unmarked it returns next round as a comment to act on, and now also as one an
  outcome is owed on, the agent answering its own post. Marked *separately* because the two are
  different things to their readers: `filterTopLevelComments` dedupes that channel on its marker
  while a record is correct to repeat, each round's being about that round. A third, since #213,
  is the out-of-scope note, under `<!-- agent-fix:out-of-scope ... -->`: kept from the fix run's
  surface like the other two, and the one marked kind a **review** is handed, to rule on. The list
  of ids an outcome may name is drawn from the comments that survive both filters, so the split is
  what bounds the answer as well as the input.

  **The unmarked ones are the bound #159 added**, and they are not a third marker. Every workflow
  here posts a refusal note, a failure comment or a "this label fired nothing" warning as the same
  trusted bot, and none of them carries a marker. They are wanted in the render — a fix run
  reading what has already happened on the pull request is reading evidence — and none of them is
  anybody *asking* for anything, so no outcome is owed: unmarked, they were reaching
  `conversationComments` and the next fix run was publishing *Addressed — @github-actions's
  comment* about the loop's own status note. The bound is `isWorkflowBot` on the answerable half
  only, which is rendered-and-unanswerable, the pair `threadIds` already holds for a thread
  awaiting its close. Marking the nine would have been the other route and is worse twice over: it
  takes the evidence out of the render, and it covers only the workflows in this repository, while
  an adopter's own job posting under the same login arrives unmarked either way.

  **Narrowed by #111, knowingly.** A fix run's thread replies used to leave the `inline` surface by
  being *resolved*; now nothing resolves them until a review does, so a second `agent:fix` run on
  the same round reads its own replies back. Accepted rather than filtered, on two grounds. The
  reply is not an instruction — it is this agent's answer to somebody else's finding, and the
  finding above it is still what the prompt asks it to decide about — and the thread is the surface
  the *review* has to read to verify the claim, so a marker that hid it from one workflow would
  have to be read by the other. What it costs is a second fix run answering a thread twice, which
  is visible on the pull request; the failure the invariant is about is a workflow silently
  building what it asked for, and nothing here does that.
- **Before the Actions orchestrator publishes it, a channel the prompt bounds is also bounded
  mechanically.** The binding rule is [platform spec §3](./platform-spec.md#3-safety), outcome 4:
  the agent's output is checked before anything is published, whatever invokes the runner. This
  is how it is checked here, and why.

  Prompt guidance sets intent; it is not a control. `filterOutcomes` drops invented thread ids
  because a model invents them, and
  `filterTopLevelComments` caps a run at two comments and drops verbatim repeats of ones already
  posted, because "silence is the default" is otherwise aspirational — three `agent:fix` rounds
  would leave three copies of the same comment. `filterOutOfScopeNotes` holds the notes (#213) to
  the same two bounds, where a repeat would be ruled on, and filed, twice.

  **And the bound is on the channel, not on a field of it.** The brief tells the model to write no
  finding id of any kind; the half that enforces it is `withoutFindingMarkers`, run over the
  **whole output** at each schema boundary — `reviewOutputSchema` and `fixOutputSchema` — rather
  than called per field. The per-field version stripped `body` and left `title`, `assessment`,
  `howChecked`, `whatChanged` and a follow-up's three strings, so the sentence above was true of
  one field of five and the marker the prompt forbids reached the posted body through the other
  four. Walking the value is what makes a field added later bounded without anyone remembering to,
  which is the property the enumeration could not have.

  The reading side is one function for the same reason. `parseFindingMarkers` and the reader in
  `shared/pr-feedback.ts` disagreed about a line holding two markers — first against last — and a
  line holding two is the only line the question is about. There is one now
  (`lastFindingMarker`), it takes the **last**, because the workflow writes its own last, and it
  shares its regex with the stripper: what is removed and what is recognised are the same set by
  construction, so there is no marker that survives the strip and is still read as an id.

  **Since #133 there is a second marker, and the thing that can forge it is this loop's own bot.**
  A closing reply carries `agent-resolution`, and that marker — never the words above it — is what
  says a thread already holds its closing reply, so a later review retries the resolve instead of
  replying twice. The words were the first version of that reader, and the fix agent can write
  them: it is shown the real reply verbatim in the `inline` surface, it owes an outcome on every
  thread it was shown, and its replies are posted by the same bot the reader trusts. Matched on
  prose, one of those outcomes says "the record exists" — and the review then closes the thread
  under the fixer's claim having posted no record of its own, which is the one thing the
  reply-before-resolve ordering exists to prevent. So this marker joins the strip, matched there by
  **name** with whatever payload follows it: deliberately wider than its reader, which takes the two
  reasons and nothing else. A strip narrower than some reader of the same family is a marker a model
  can write.
- **An optional channel never has veto power over the mandatory one.** A malformed top-level
  comment is dropped with a warning, not thrown on: throwing would burn both extraction retries and
  take every thread reply down with it. A malformed *thread outcome* still throws — that
  is the payload the run exists to produce, and since #104 a malformed **conversation outcome**
  does too, for the same reason and not by analogy to the channel it shares a surface with: an
  unreported conversation comment is the invisibility that issue exists to remove, so a parser that
  dropped a decline with a warning would rebuild it one layer down.
- **Draft means the pipeline has not finished, not that the agent is still typing.** The loop marks
  the PR ready when it hands it back to a human — review on `success()`, and since #159 a fix run
  that ended the round on itself. So a PR left in draft after a run is a PR whose automated
  pipeline did not complete — a second signal that agrees with `agent:blocked` instead of
  presenting an unreviewed PR as finished. Moving the mark-ready step earlier (into implement)
  forfeits that, and fires "your turn" during a window when the review has not posted and there is
  nothing yet to decide.

  **Since #102 that reads "until it is the human's turn", which is not the same as "until the
  review posts"** (PRD #101, decision 4). A review that is about to start the automatic fix leaves
  the PR in draft: the pipeline has not finished, another agent run is next, and the re-review at
  the end of it marks the PR ready itself. The three verdicts that *are* the human's turn — both
  the ones asking them to read, and the one saying nothing is left to fix — mark it ready as
  before, and so does *Changes recommended* wherever no automatic round is starting. The condition
  the step reads is the automatic fix's own verdict key, not a second reading of the three facts
  behind it, so the draft state and the job cannot disagree about whether a fix round is coming.

  **And #159 is the end of the round that sentence assumed.** "The re-review marks it ready" holds
  only for a fix run that **pushed**: one that declines every finding pushes nothing and asks for
  nothing (§4), so no re-review comes and the pull request stayed a draft with no state label,
  under a verdict saying a fix round had started and a re-review would follow. Before #102 review
  had already marked that same pull request ready. So the fix half now marks it ready on its
  no-push arm, which is the arm that *is* the human's turn — the mirror of the push arm asking for
  the review, and the second half of "the loop marks it ready when it hands it back". **Amended by
  #213**: a run that pushed nothing but posted an out-of-scope note asks for the re-review too,
  since that review is what rules on the note, so it is the review that marks it ready and the
  advance waits for its verdict. Bounded as the push leg is, by the fix-round budget. Unconditional
  on that arm rather than conditional on how the round started: a fix run cannot see whether a
  human or a review added its label, and where review has already marked it ready the call is a
  no-op.

  **This invariant depends on `AGENT_PAT`, or since PRD #314 the loop's App.** `GITHUB_TOKEN`
  cannot convert a draft PR at all —
  `Resource not accessible by integration (markPullRequestReadyForReview)` — so without either
  every reviewed PR stays in draft and "still draft" stops meaning anything. It was silently false
  for the first three PRs after it was written, because the step swallowed the error with
  `|| true`. An invariant that depends on a secret being set is only as true as the setup, which is
  why the step now warns loudly rather than failing quietly.
