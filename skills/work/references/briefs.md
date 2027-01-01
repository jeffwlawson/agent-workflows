# Briefs

Every question to the maintainer is a **brief**: prepared before it is asked, asked once, and short enough to answer from a phone. The shape is the *Asking me to decide* section of the repo's `CLAUDE.md` or `AGENTS.md`, where it has one:

1. **The stake**, one sentence: what changes depending on the answer.
2. **The question**, sentence two.
3. At most three sentences of body: **one recommendation, one reason**.
4. Then the evidence, where it can be skipped: links to the issues, pull requests and runs, never their pasted text.

Where nothing changes with the answer, decide it, say what you decided, and ask nothing. Where the maintainer says it is over their head, say it again in everyday words with one example. Each template below is a shape, not a script: fill it from the record.

## The proposal

Checkpoint 1, the one question that covers the plan and the build (plan.md):

> **Which work the loop builds next, and in what order.** Write this plan (<k> briefs, 1 PRD, the tracking issue) and build these <m> tasks one at a time, in this order? I recommend yes: <one reason, such as "#A fixes the bug #B's brief assumes is fixed">. Or: plan only (write it, build nothing); just check it (write nothing); just what you gave me (#A, #B).
>
> 1. #A <title>: briefed (current) · touches `<files>`
> 2. #P <PRD title> (3 slices), held after slice 1 for a merge-check (hold issue to create)
> 3. #B <title>: brief drafted at `<path>` · waits for #A (same file `<file>`)
>
> Found around it: #D (same file as #A; its brief is current), #E (blocks #B). Add them?
> Left out: #C (already running as #812), #F (blocked by #650, not in this set).
> Grilled in child sessions: #I (decisions folded into its brief above).
> Waiting on you, each in its own session: `/grill-with-docs #G`, `/to-tickets #H` (these two can run in parallel).
> Triage: #B on Sonnet (a docs change); #E on Opus, more effort (it touches the sandbox's proxy).

Where the plan is or becomes a tracking issue, the same one question names how its rows are built, and where:

> **Which work the loop builds next, and how often it stops for you.** Write this plan (the tracking issue #T, 4 rows) and build its rows one at a time, in this order, under a standing delegation: implement, fix and merge each row as it comes back, stopping only for a row that needs grilling or triage, a readiness failure I cannot resolve, a design-level finding, a fix cycle that is not converging, or findings no fix round may be added for without asking? I recommend the delegation: every row is briefed and Ready, so a checkpoint per row would ask again what this yes answers. Or: a checkpoint per row (I ask before each merge or fix round); plan only; just check it.
>
> Build here: this session has read little beyond the rows.

After a heavy session, the question asks for what it recommends, plan only here, with the delegation granted for the fresh session:

> **Which work the loop builds next, where, and how often it stops for you.** Write this plan (the tracking issue #T, 4 rows), build nothing here, and grant the standing delegation over its rows for a fresh session to build under? I recommend it: this session has spent much of its context on grilling and briefs, and "start `/work #T` in a fresh session" confirms the delegation from the ledger and builds with a full window. Or: the same, with a checkpoint per row instead of the delegation; write and build here; just check it.

Follow-up verdicts, where the set holds any, follow in verify.md's numbered shape. Questions triage left open go after it, each its own stake and recommendation, so one reply settles the set.

## Checkpoint 1: delegate a batch

Mid-session, for tasks the proposal's yes did not name:

> **Which work the loop builds next.** Build #J and #K one at a time, after #B? I recommend yes: both are briefed, and neither touches what #B changes.

## Checkpoint 2: decide a hand-back

Outside a standing delegation, every hand-back is asked in this shape. Under one (tracking.md's *A standing delegation over the rows*), a hand-back is acted on without asking, and this shape is used only for a stop: a design-level finding, a fix cycle that is not converging, findings with no fix round the skill may add without asking, or a row that waits on a *Before merge, by a human* item or `agent:allow-protected`.

Merge-ready:

> **Whether #812 merges now.** Arm `agent:merge` at `3f9c1e2`? I recommend arming: merge-check found nothing on that head and verify passed.
>
> Checked: `merge-check` on Opus (it touches `deploy/`), head `3f9c1e2…` (40 characters in the ledger), verify 0, every criterion met. After merge, by a human: run the deployment's check on the box.

With findings:

> **Whether #812 gets a fix round or a closer look.** Post these 2 findings and add `agent:fix` (2 of 3 rounds left)? I recommend the fix round: both are mechanical, a missing test and a stale doc line.
>
> 1. `setup/doctor.ts:88`: the warning names no value. Done when it prints the value.
> 2. `docs/ADOPTING.md` §2c: says nothing of the warning, which the brief's criterion 3 asks for.

A parked task, when its way on is the maintainer's: the loop's reason quoted, the ways on it names, and one recommended.

## Checkpoint 3: cut a release

> **Whether adopters get #812 and #815 now.** Cut v0.9.20 from the main checkout at `a1b2c3d` (origin's tip)? I recommend cutting it: two fixes adopters asked for, and no chain is mid-run.
>
> Since v0.9.19: #812, #815 (one Adopter action: <its sentence>). After merge, by a human: none open.

## Checkpoint 4: restart the service

> **Whether the service runs v0.9.20 tonight.** Run `upgrade.sh 0.9.20` on the Unraid host? I recommend it without `--now`: the worker holds 1 job (#816's review), and the wait lets it finish.
>
> Both machines: v0.9.19 (from the deployment's check at 18:02Z). `--now` would drop #816's review mid-run; its label stays, so the start scan runs it again from the beginning.

## The delegations in force

> **What I may do without asking.** These delegations are in force from the last session (work-20261107T1402Z-7f3a, since 14:02Z): build #B after #A; merge on a clean check. Still yes to both? I recommend yes: nothing they cover has changed since.

A tracking-issue delegation is confirmed the same way, with the rows still to build and the fix rounds already added:

> **What I may do without asking.** From the last session (work-20261108T0920Z-1c2d, since 09:20Z): tracking #T, implement+fix rounds+merge each row, stop on escalation; 2 rows merged, #C next, #820 at 1 of 3 added fix rounds. Still yes? I recommend yes: #C is still Ready and its brief is current.

## The digest

The digest is `merge-check`'s (its `references/digest.md`): six headings, *Needs you* first. Read it as it is; do not re-derive it. Where the maintainer runs it on a schedule, read the newest one; else run `/merge-check --digest` in one fresh sub-agent on Sonnet. Print it at the end of the session, with *Needs you* at the top of your message.

## The retro

Dispatch one fresh sub-agent:

> Read `../retro/SKILL.md` (beside the `work` skill's folder) and follow it over this session. Its first sources are these escapes from the ledger, each a finding the loop's review approved and a human-side check caught: <the escape entries, verbatim>. The loop's review is the reviewer agent its *Coding standards* names, and the repo's `CODING_STANDARDS.md`, where it has one, is where a judgement-call rule for it goes. Return its candidates, most severe first. Change and post nothing.

Then one brief over what it returns, the escapes first:

> **Whether the review learns from today's 2 escapes.** Add a test for the first and a standards line for the second, and append the friction entry below? I recommend all three: each escape would recur on the next pull request of its kind.
>
> 1. #812, mechanical: <finding>. Proposal: <a test or a check, and where>.
> 2. #815, judgement: <finding>. Proposal: <a line, and in which file>.
>
> Friction entry, drafted for `docs/friction.md` (append-only): <the dated entry>.

A session with no escapes says so in one line and asks nothing.
