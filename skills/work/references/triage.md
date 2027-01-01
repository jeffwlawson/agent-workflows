# Triage into Agent Briefs

For an issue whose readiness check says `/triage`, from plan.md's *Brief the small ones*. The brief is the loop's contract: the review grades the PR against it. `issue-tracker.md` (*Before a brief*, *Criteria as behaviour*) and `triage-labels.md`, from the repo or the loop's release, own the rules; read each at the pinned tag before dispatching, where this session has not yet (SKILL.md, *Loop docs, on demand*); `/triage`'s `AGENT-BRIEF.md` (`../triage/AGENT-BRIEF.md` from the `work` skill's folder) owns the writing, and each subagent reads it. Find its absolute path before dispatching, and fill it in below as `<agent-brief>`. Where it is missing, `/triage` is not installed: say so with the install line from the loop's `skills/README.md`, and stop.

## 1. One subagent per issue, in parallel

Clean context per issue. Send all of them in one message. Each gets this brief, filled in:

> Triage `<owner>/<repo>#<n>` into a draft Agent Brief. Post nothing to GitHub: no comment, label or edit.
>
> 1. Read the issue and its comments. Read the code at a clean, freshly fetched `origin/main` (a new worktree, not a working copy), the repo's `CLAUDE.md` or `AGENTS.md`, and the rules files the `work` skill's SKILL.md names, from wherever it says to read them.
> 2. Verify the issue's claim against the code: reproduce it, or find the lines that make it true or false.
> 3. Check overlap as `issue-tracker.md`'s *Before a brief* says: open issues, `ready-for-agent` issues, issues being built, open PRs and their diffs, PRDs, and commits since the issue was written.
> 4. Check each acceptance criterion can fail, as `issue-tracker.md`'s *Criteria as behaviour* says: name the observation that would show it false, and confirm that observation holds at the clean, freshly fetched `origin/main` from step 1. List the criteria that grade nothing: already true there, satisfiable only by another ticket, or a restatement of the request. A guard (true there on purpose, such as "the verify command passes") is not one of them; mark it as a guard in the draft instead.
> 5. Write the draft brief to `<path>/brief-<n>.md`, as `<agent-brief>` and the rules files say; the repo's three most recent *Agent Brief* comments show its habits. Mark each undecided point `[OPEN]`. Where a point is a design question no rule or code settles, or the work is too big for one pull request, write no draft: return which of the two it is, and why.
> 6. Return **only** the questions whose answer changes the brief, with each criterion step 4 listed among them: the criterion, which of the three kinds it is, and a rewrite or its removal. Each: the stake in one sentence, the question, the options, your recommendation with its reason, and the evidence (file and line). Add the claims your recommendation rests on, so they can be checked.

## 2. Check the load-bearing claims yourself

For each question, open the code the subagent's recommendation rests on and confirm it. Then form your own recommendation. Disagree where the evidence says so.

## 3. Bring the maintainer the questions

In plan.md's one proposal, per issue: each question in its asking shape, with the subagent's recommendation **and yours**, marked where they differ. Each `[OPEN]` point in a draft is a question, unless the issue's own words settle it: then quote those words and list it as a decision. Questions that change nothing are decided by you and listed as decisions, not asked.

## 4. On their yes

1. Update each draft until no `[OPEN]` is left, recording their decisions as decisions.
2. Post each as an *Agent Brief* comment, opening with `/triage`'s AI disclaimer.
3. Swap `needs-triage` for `ready-for-agent` plus a category label (`triage-labels.md`).

Done when every triaged issue carries a posted brief and its labels, and nothing is `[OPEN]`. The overlap each subagent found is input to plan.md's *Relate* and *Resolve the mix*.
