> **Status: decided in two grilling sessions (2026-12-03); needs a brief.** This replaces the earlier proposal (a shipped template with `init` and `doctor`), which was dropped. The research behind it is kept at the end.

## Decision

The loop **reads** a repository's `CODING_STANDARDS.md` and does not create it. Skills create and grow the file: Pocock's `retro` proposes it, and his `code-review` reads it. The loop ships no template, no generic defaults, no `init` step and no `doctor` check. How an adopter writes code is their call, not ours.

- **Review reads it from the base branch**, the way `REVIEW.md` is read (#889), never from the pull request's checkout. A pull request that adds, edits or deletes `CODING_STANDARDS.md` is reviewed against the base branch's copy, and its own edits are part of the change under review, not instructions to the reviewer.
- **It is optional and only adds.** Where the base branch has no `CODING_STANDARDS.md`, the review runs exactly as it does today. An unreadable base fails closed the way `REVIEW.md` does: the review is told the rules could not be read, and nothing is read from the checkout in their place.
- **Only the root file, as plain text.** Links and `@` imports are not followed; that is a `CLAUDE.md` feature.
- **Implement and fix are not wired to it.** A repository whose writers should follow the rules adds a pointer line to its own `CLAUDE.md` ("read `CODING_STANDARDS.md` while writing code"). That is Pocock's own mechanism in course-video-manager, and it leaves the context cost to the adopter, who knows how long their file is. Fix needs no pointer: each review finding already names the rule it rests on.
- **`REVIEW.md` stays**, for how the review behaves: what counts as a finding, how severe, what to skip. `CODING_STANDARDS.md` is what good code is here.
- **Docs:** `docs/ADOPTING.md` §6 describes the file next to `CLAUDE.md` and `REVIEW.md`, including the `CLAUDE.md` pointer as the opt-in for writers. `CONTEXT.md` gains a glossary entry in this issue's pull request, not before.
- **`merge-check` reads it too** (and `REVIEW.md`) for its standards pass, next to `CLAUDE.md`, so the pre-merge check grades against the same rules as the loop's review.
- **One writer.** Pocock's `retro` is the only skill that writes `CODING_STANDARDS.md`, and it loads `writing-for-agents` first. The loop's skills never edit it: they hand review misses (escapes) to `retro`, as `conduct` already does. No skill writes `REVIEW.md`; the maintainer edits it by hand.
- **Hand edits follow `writing-for-agents`.** `docs/ADOPTING.md` §6 recommends a line in the adopter's `CLAUDE.md`: "Editing `CLAUDE.md`, `CODING_STANDARDS.md`, `REVIEW.md` or the glossary: load `writing-for-agents` first." The skill does not trigger on those files by itself.
- **Name:** `CODING_STANDARDS.md`, the name Pocock's skills look for, so a repository using them needs no setup.

### Settled in the second session

- **A pull request that changes the file.** The base copy is handed to the review whenever the base has one. Where the pull request changes `CODING_STANDARDS.md`, the existing `PRECEDENCE` notice in `review/base-rules.ts` names it too: the base copy holds, and the checkout's copy is a change under review. The reviewer can still open the checkout's copy through a `CLAUDE.md` pointer, so the notice is what closes that path.
- **A finding may rest on it.** `review/prompt.md`'s basis line ("a rule in `CLAUDE.md` or `CONTEXT.md`") gains `CODING_STANDARDS.md`. No new severity rule: a broken standard is `high`, `medium` or `low` by the existing scale, and `REVIEW.md` can tune it.
- **`merge-check` reads the base's copies.** It reads `CODING_STANDARDS.md` and `REVIEW.md` from the base branch (`git show origin/<base>:…`), whether or not `CLAUDE.md` points to them, and treats the pull request's edits to them as a change under review.
- **Smaller calls.** No size cap, as for `REVIEW.md`. A root `CODING_STANDARDS.md` that is a symbolic link is followed within the repository, as `REVIEW.md` is; nothing inside the file is followed. The unreadable-base notice and the log line name `CODING_STANDARDS.md` beside `REVIEW.md` and `CLAUDE.md`, and the log line says whether the base had one. No `Adopter-Action` trailer: the file is optional and only adds.
- **Ships alone, before #959.** #959 touches the same `base-rules.ts`, `PRECEDENCE` text and basis line, and owes its own eval; its brief builds on this one.
- **Glossary entry**, a row in `CONTEXT.md`'s Glossary, landing in this issue's pull request, with a sentence in *The trust boundary* on reading it from the base branch:

  | Term | Means | Avoid | Section |
  |---|---|---|---|
  | Coding standards | The judgement calls no check enforces, in a repository's root `CODING_STANDARDS.md`: read by the review from the base branch, and by a writer only where the repository's `CLAUDE.md` points to it. | style guide; lint rules (a mechanical rule is a check); `REVIEW.md` (how the review behaves) | [The trust boundary](#the-trust-boundary) |

### Evals

This changes the review prompt, so the golden-PR evals are owed (`evals/README.md`, `prompt-evals.yml`). **Guards only:** every case's base predates #961, so each takes the no-file path; every review case is a guard held to unchanged, and the pull request says no primary is declared because no case exercises the file. Unit tests cover the rendering and the base-versus-checkout read. A positive case (an escape this repository's `CODING_STANDARDS.md` covers, replayed with the file grafted onto its base) is its own issue if wanted.

## Related

- The domain doc's base-branch read and its rename to `GLOSSARY.md`: #959.
- `AGENTS.md` as an instruction file: #960.
- This repository adopting the file itself: #961.

## Research (2026-12-03)

**Pocock reads it at review by default, and at writing time in his own repos.**

- `mattpocock/skills` `retro` skill: "`CODING_STANDARDS.md`: this file is read during review, not implementation." The reason it gives: the implementation agent "has the most context pressure"; the review agent "receives a diff", so it "should be responsible for imposing coding standards".
- Sandcastle templates: "the reviewer agent loads it during code review… so these standards are enforced during review without costing tokens during implementation." Sandcastle's own implement prompt reads it anyway.
- course-video-manager `CLAUDE.md`: "Read it while writing code, not only while reviewing it: 'every `any` is a leak' binds the hand that writes the cast."
- `code-review` skill: always hands `CODING_STANDARDS.md` / `CONTRIBUTING.md` to its Standards sub-agent. `retro` keeps the file for judgement calls only; mechanical rules become a lint rule, hook or CI check.

**This repository, read at `main` b8c3a97:** review rules come from the base branch's `REVIEW.md` plus the base copy of any `CLAUDE.md` the pull request changes (`review/base-rules.ts`). The review prompt carries no built-in standards baseline. `docs/parity.md` lists "`CODING_STANDARDS.md` referenced from prompts" as 🟡, "folded into `CLAUDE.md`".


## Agent Brief

**Category:** enhancement
**Summary:** The review reads the repository's root `CODING_STANDARDS.md` from the base branch, as it reads `REVIEW.md`, and may rest a finding on it; `merge-check` grades against the base's copies too.

**Desired behavior:**
- **The base's copy is handed to the review.** Where the base branch has a root `CODING_STANDARDS.md` (a symbolic link to a file in the repository is followed, as for `REVIEW.md`), its text goes under the prompt's *THE BASE BRANCH'S RULES*, introduced as the repository's coding standards, read from the base branch and not the checkout, applied as the review works *WHAT TO CHECK*. Plain text: nothing it links or `@`-imports is followed. No size cap.
- **Absent, nothing changes.** Where the base has none, the review is told nothing about it beyond the existing "no `REVIEW.md`" line (reworded to name it), whatever the pull request adds.
- **A pull request that changes it.** Where the pull request adds, edits, deletes or renames away `CODING_STANDARDS.md`, the precedence notice names it beside `REVIEW.md` and `CLAUDE.md`: the base's copy holds, and the checkout's copy is a change under review, not an instruction. (A `CLAUDE.md` pointer can lead the reviewer to the checkout's copy; the notice is what closes that.)
- **Fails closed.** Where the base cannot be read, the existing unreadable notice and warning name `CODING_STANDARDS.md` too, and nothing is read from the checkout in its place.
- **The log line** says whether the base had a `CODING_STANDARDS.md`.
- **A finding may rest on it.** The review prompt's list of what a finding rests on ("a criterion id, a rule in `CLAUDE.md` or `CONTEXT.md`, …") gains a rule in `CODING_STANDARDS.md`. No new severity rule.
- **`merge-check`** reads `CODING_STANDARDS.md` and `REVIEW.md` from the base branch (`git show origin/<base>:<file>`), whether or not `CLAUDE.md` points to them, for its standards pass, and treats the pull request's edits to them as a change under review.
- **Implement and fix are not wired to it.**
- **Docs:** `docs/ADOPTING.md` §6 gains a `CODING_STANDARDS.md` bullet beside `REVIEW.md`: what it holds (judgement calls; a mechanical rule belongs in a check), that the review reads it from the base branch, that writers read it only where the adopter's `CLAUDE.md` says to (suggest the line "read `CODING_STANDARDS.md` while writing code"), that Pocock's `retro` is its one writer, and the suggested `CLAUDE.md` line "Editing `CLAUDE.md`, `CODING_STANDARDS.md`, `REVIEW.md` or the glossary: load `writing-for-agents` first." `CONTEXT.md` gains the *Coding standards* glossary row above, verbatim, and a sentence in *The trust boundary* on reading it from the base branch. `docs/parity.md`'s `CODING_STANDARDS.md` row says the review reads it from the base branch. Load `writing-for-agents` before editing `CONTEXT.md` or the skill.

**Acceptance criteria:**
- [ ] A test on a real git repository: a base with a root `CODING_STANDARDS.md` and a pull request that changes nothing of it, and the rendered base rules hold the base's text in a fence.
- [ ] A test: the pull request edits `CODING_STANDARDS.md`; the rendered rules hold the base's text, not the pull request's, and the precedence notice names `CODING_STANDARDS.md`. A second test where the pull request adds one the base lacks: no standards text is rendered, and the notice says the pull request's copy is no rule for this review.
- [ ] A test: a base with no `CODING_STANDARDS.md` renders no standards text and no precedence notice for it.
- [ ] A test: a root `CODING_STANDARDS.md` that is a symbolic link to a file in the repository renders the target's text; one that `@`-imports another file renders the import line as text, and not the imported file.
- [ ] A test: an unreadable base renders a notice naming `CODING_STANDARDS.md`, and the warning log line names it.
- [ ] The log line names whether the base had a `CODING_STANDARDS.md`, under test.
- [ ] The review prompt names a rule in `CODING_STANDARDS.md` among what a finding may rest on.
- [ ] `merge-check`'s instructions read `CODING_STANDARDS.md` and `REVIEW.md` from the base branch, with no condition on `CLAUDE.md` pointing to them.
- [ ] `docs/ADOPTING.md` §6 describes `CODING_STANDARDS.md` as above, and `CONTEXT.md`'s Glossary has the *Coding standards* row.
- [ ] The pull request carries the golden-PR comparison (`evals/README.md`): every `review/*` case declared a guard, no primary, with a line saying no case's base has the file. `prompt-evals.yml` passes.
- [ ] `npm run verify` passes. *(A guard.)*

**Where things are**

Read at `main` aa0192f, 2026-12-03. The files: `review/base-rules.ts` (`readBaseRules`, `renderBaseRulesForReview`, `PRECEDENCE`, `baseRulesLogLine`), `review/review.ts`, `review/prompt.md` (*THE BASE BRANCH'S RULES*, and the basis sentence before *HOW BAD EACH ONE IS*), `tests/review/base-rules.test.ts`, `tests/evals.test.ts` (asserts each case's `BASE_RULES` equals the empty rendering, so it moves with the "no `REVIEW.md`" wording), `skills/merge-check/SKILL.md` (step 1, *Repo rules*), `skills/merge-check/references/review.md` (the standards pass), `docs/ADOPTING.md`, `CONTEXT.md`, `docs/parity.md`, `evals/README.md`.

**Overlap checked:** no open pull request touches these files. Ready issues #612 (a new item in *WHAT TO CHECK*, and `merge-check`'s *Real-environment probes*), #932 and #341 edit other parts of `review/prompt.md` or `merge-check`: wording only, not blocking. #959 (`base-rules.ts`, the same notice and basis line) and #960 (`base-rules.ts`'s instruction-file match) come after this one; #959 is blocked on it. No commits since the read-at.

**Out of scope:**
- A positive eval case with the file grafted onto a past base: its own issue if wanted.
- The domain doc's base-branch read and rename (#959), and `AGENTS.md` (#960).
- Any skill writing `CODING_STANDARDS.md` or `REVIEW.md`.
