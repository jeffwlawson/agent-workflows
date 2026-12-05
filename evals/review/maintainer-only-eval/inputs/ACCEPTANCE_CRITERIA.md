- `C1`: A test on a real git repository: a base with a root `CODING_STANDARDS.md` and a pull request that changes nothing of it, and the rendered base rules hold the base's text in a fence.
- `C2`: A test: the pull request edits `CODING_STANDARDS.md`; the rendered rules hold the base's text, not the pull request's, and the precedence notice names `CODING_STANDARDS.md`. A second test where the pull request adds one the base lacks: no standards text is rendered, and the notice says the pull request's copy is no rule for this review.
- `C3`: A test: a base with no `CODING_STANDARDS.md` renders no standards text and no precedence notice for it.
- `C4`: A test: a root `CODING_STANDARDS.md` that is a symbolic link to a file in the repository renders the target's text; one that `@`-imports another file renders the import line as text, and not the imported file.
- `C5`: A test: an unreadable base renders a notice naming `CODING_STANDARDS.md`, and the warning log line names it.
- `C6`: The log line names whether the base had a `CODING_STANDARDS.md`, under test.
- `C7`: The review prompt names a rule in `CODING_STANDARDS.md` among what a finding may rest on.
- `C8`: `merge-check`'s instructions read `CODING_STANDARDS.md` and `REVIEW.md` from the base branch, with no condition on `CLAUDE.md` pointing to them.
- `C9`: `docs/ADOPTING.md` §6 describes `CODING_STANDARDS.md` as above, and `CONTEXT.md`'s Glossary has the *Coding standards* row.
- `C10`: The pull request carries the golden-PR comparison (`evals/README.md`): every `review/*` case declared a guard, no primary, with a line saying no case's base has the file. `prompt-evals.yml` passes.
- `C11`: `npm run verify` passes. *(A guard.)*

The pull request's body as it stands, for the criteria about the pull request itself:

> Opened by the agent loop from #941.
>
> ## Summary
>
> <!-- agent:summary -->
> <!-- /agent:summary -->
>
> Closes #941
