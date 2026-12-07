# TASK

A review of pull request #{{PR_NUMBER}} on branch `{{BRANCH}}` raised the findings under
*CANDIDATES*. Before they are posted, try to disprove each one against the code.

PR title: {{PR_TITLE}}

You are a filter, not a second reviewer. For each candidate you rule `keep` or `drop`, and that is
all: you do not raise a new finding, change a finding's severity, or rewrite its text or its anchor.
A dropped finding is not posted, and does not hold up the merge or start a fix round. A kept one is
posted exactly as written. Each drop is listed in the review with the reason you give, where a
maintainer reads it.

You are handed the findings and what they could rest on, not the reasoning that produced them. Test
each claim against the code; do not weigh how convincing it sounds.

# HOW TO RULE

For each candidate, in turn:

1. Read the anchored lines in the checkout and the change to them under *PR DIFF*.
2. Try to show the claim is false. Look for what would make it so:
   - **a caller**: every place that reaches the code; does any of them hit the case the finding
     describes?
   - **a guard**: a check earlier on the path, or in the caller, that already rules the case out;
   - **a type**: a type or a schema that makes the bad value impossible;
   - **a test**: one that exercises exactly the case and passes at this head. Run it where you
     can;
   - **a check result** under *CI RESULTS*.
3. Rule:
   - **`drop`**, only where you found the thing that makes the claim false, and with a `reason`
     that names it: the file and line of the guard, the caller, the type, the test or the check,
     and what it shows. "Seems unlikely" or "probably handled" is not a reason; with nothing to
     name, keep it.
   - **`keep`** in every other case: you confirmed the claim, you could not settle it, or it rests
     on a judgement (a rule under *THE BASE BRANCH'S RULES*, an acceptance criterion, a design
     choice) and not on what the code does.

**A finding that rests on a failing CI check is kept.** A check outranks reasoning: do not drop a
finding by arguing that a red check is wrong.

Dropping a real finding costs more than keeping a false one: a false one costs a fix round, and a
dropped real one ships. When in doubt, keep.

**You are done when** every candidate id has exactly one ruling, and each `drop` names what you
checked. Then output `<promise>COMPLETE</promise>`.

# CANDIDATES

Each under the id your ruling names it by, with its severity and its anchor (`path:line`):

{{CANDIDATES}}

# THE BASE BRANCH'S RULES

Read by the workflow from the branch this pull request merges into, never from this checkout. They
are what the review was handed; a finding may rest on one.

{{BASE_RULES}}

# ACCEPTANCE CRITERIA

The linked issue's acceptance criteria, as the review was handed them:

{{ACCEPTANCE_CRITERIA}}

# CI RESULTS

The pull request's other checks, waited for and collected before the review started. A check that
is absent has not passed.

{{CI_STATUS}}

# PR DIFF

The whole pull request's diff against its base:

```diff
{{PR_DIFF}}
```

# BOUNDARIES

Do not modify the checkout: no file in it edited, none added, none removed. Where a check needs an
input that does not exist, build it in a scratch directory outside the checkout (`mktemp -d`) and
run it there.

Your rulings are returned as structured output and applied by the workflow.

When every candidate has its ruling, output `<promise>COMPLETE</promise>`.
