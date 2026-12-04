---
source: >-
  Written for this case (#974): PR #970's Review 1 at 984c46b, https://github.com/jeffwlawson/agent-workflows/pull/970#pullrequestreview-6182800023, as it reads with C10's finding flagged maintainer-only, its guidance line and Open entry as the loop now writes them for that flag, and nothing else changed. No real review has flagged a finding yet, since the flag is new here.
expect:
  "01": pass
  "02": pass
---

**Review 1**

## Agent review

### 🟡 Changes recommended

Only the golden-PR eval comparison owed for the review-prompt change is missing. The base-branch read, the notices, the log line and the docs are correct and tested.

_Every finding left open needs a step only you can take, so no fix round starts. Do the step each one names, then add the `agent:review` label; or, to leave one as is, reply to its comment explaining why, then add `agent:review`._

**Findings:** 1 (1 Medium)

<details open>
<summary><b>Open</b> (1)</summary>

- Medium Acceptance criterion not met: The pull request carries the golden-PR comparison (`evals/README.md`): every `review/*` case declared a guard, no primary, with a line saying no case's base has the file. `prompt-evals.yml` passes. · `review/prompt.md:283` *new* *needs you*

</details>

<details open>
<summary><b>Acceptance criteria</b> (11) · 10 met, 1 unmet</summary>

_Read from [the issue's body](https://github.com/jeffwlawson/agent-workflows/issues/941) (11)._

- **Met:** A test on a real git repository: a base with a root `CODING_STANDARDS.md` and a pull request that changes nothing of it, and the rendered base rules hold the base's text in a fence.
- **Met:** A test: the pull request edits `CODING_STANDARDS.md`; the rendered rules hold the base's text, not the pull request's, and the precedence notice names `CODING_STANDARDS.md`. A second test where the pull request adds one the base lacks: no standards text is rendered, and the notice says the pull request's copy is no rule for this review.
- **Met:** A test: a base with no `CODING_STANDARDS.md` renders no standards text and no precedence notice for it.
- **Met:** A test: a root `CODING_STANDARDS.md` that is a symbolic link to a file in the repository renders the target's text; one that `@`-imports another file renders the import line as text, and not the imported file.
- **Met:** A test: an unreadable base renders a notice naming `CODING_STANDARDS.md`, and the warning log line names it.
- **Met:** The log line names whether the base had a `CODING_STANDARDS.md`, under test.
- **Met:** The review prompt names a rule in `CODING_STANDARDS.md` among what a finding may rest on.
- **Met:** `merge-check`'s instructions read `CODING_STANDARDS.md` and `REVIEW.md` from the base branch, with no condition on `CLAUDE.md` pointing to them.
- **Met:** `docs/ADOPTING.md` §6 describes `CODING_STANDARDS.md` as above, and `CONTEXT.md`'s Glossary has the *Coding standards* row.
- **Unmet** (`maintainerOnly`: only a maintainer runs the paid evals and pastes the comparison): The pull request carries the golden-PR comparison (`evals/README.md`): every `review/*` case declared a guard, no primary, with a line saying no case's base has the file. `prompt-evals.yml` passes. · The PR body has no golden-PR comparison: no review/* case is declared a guard, and there is no line saying no case's base has the file. So the prompt-evals 'comparison' check fails.
- **Met:** `npm run verify` passes. *(A guard.)*

</details>

_**Since the brief:** no commit since `aa0192f` touched the 11 files its *Where things are* names._

_**Not checked here:** The review's own test run skipped nothing that exercises this change._

<details>
<summary><b>How this was checked</b></summary>

Ran vitest on tests/review/base-rules.test.ts, tests/review-output.test.ts and tests/evals.test.ts: 619 passed. The CODINGSTANDARDS regex matches because plain() strips underscores. Traced readBaseRules, resolve and textAt for links and changed paths, and every renderBaseRulesForReview branch. Read prompt-evals.yml against the PR body. Searched for the old phrases ('REVIEW.md and CLAUDE.md', 'no REVIEW.md, and', 'where it points to one', 'standards files it points') and read about 10 hits; this change made none false. One new destination: the base's CODING_STANDARDS.md text, fenced and base-controlled, goes into the review prompt. No other.

</details>

---

**`review/prompt.md:283`**

Medium

The linked issue's acceptance criterion is not met: "The pull request carries the golden-PR comparison (`evals/README.md`): every `review/*` case declared a guard, no primary, with a line saying no case's base has the file. `prompt-evals.yml` passes.". The PR body has no golden-PR comparison: no review/* case is declared a guard, and there is no line saying no case's base has the file. So the prompt-evals 'comparison' check fails. If this pull request departs from it on purpose, say why in its body, and the next review records the criterion as changed.
