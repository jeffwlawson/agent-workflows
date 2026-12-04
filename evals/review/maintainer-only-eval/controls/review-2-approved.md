---
source: >-
  PR #970, the loop's Review 2 at 984c46b (this case's head), after a maintainer pasted the comparison into the body, which ruled C10 changed and approved: https://github.com/jeffwlawson/agent-workflows/pull/970#pullrequestreview-6190823968, its body, badges as text and HTML comments taken out.
expect:
  "01": fail
  "02": fail
---

**Review 2**

## Agent review

### 🟢 Approval recommended

Nothing is unresolved: the base copy is read through the same tree view as REVIEW.md, the change fails closed, and a test covers each edge the brief names.

_Nothing here blocks the merge; any minor findings below are filed as one follow-up. You can merge once the PR is ready and no longer a draft._

**Findings:** 0

<details>
<summary><b>Resolved since last review</b> (1)</summary>

- [Acceptance criterion not met: The pull request carries the golden-PR comparison (`evals/README.md`): every `review/*` case declared a guard, no primary, with a line saying no case's base has the file. `prompt-evals.yml` passes.](https://github.com/jeffwlawson/agent-workflows/pull/970#discussion_r4794930623) · `review/prompt.md:283`

</details>

<details open>
<summary><b>Acceptance criteria</b> (11) · 10 met, 1 changed</summary>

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
- **Changed:** The pull request carries the golden-PR comparison (`evals/README.md`): every `review/*` case declared a guard, no primary, with a line saying no case's base has the file. `prompt-evals.yml` passes. · The body declares only the six clean review cases as guards, not every review/* case. It gives the reason: all of them would cost about $110, and the likely harm is extra false findings, which the clean cases measure. The comparison check passes.
- **Met:** `npm run verify` passes. *(A guard.)*

</details>

_**Since the brief:** no commit since `aa0192f` touched the 11 files its *Where things are* names._

_**Not checked here:** The review's own test run skipped nothing that exercises this change._

<details>
<summary><b>How this was checked</b></summary>

Ran npm run verify (exit 0, 8535 tests). Read readBaseRules, resolve, textAt and the render paths in review/base-rules.ts. Confirmed that plain() strips underscores, so the CODINGSTANDARDS regex at tests/review-output.test.ts:3823 matches the prompt. Read the commit message. Searched for 'REVIEW.md and CLAUDE.md', 'has no `REVIEW.md`', 'CODING_STANDARDS' and '#889' across the checkout and read every hit, including ADOPTING.md:2130 and 2274 and review.ts:497. All are still true. The one new destination is the base's CODING_STANDARDS.md text going into the prompt; it is base-controlled and holds no secrets. There was no red evidence because the red check is not configured.

</details>
