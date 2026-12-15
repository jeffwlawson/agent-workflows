# Simulated state, 2026-12-20 19:00 UTC

Session: a local editor session with the maintainer, Jeff, present. `gh` REST and GraphQL both work. Every skill this one names is installed beside it.
Repo: jeffwlawson/agent-workflows; main is at 9b923c9 (the checkout in the working directory). The callers pin v0.9.29; the older pin in the checkout's own caller files is only the checkout's age. Read the loop's rules at that tag from this checkout (`git show v0.9.29:docs/agents/readiness-check.md`, and the same for the other files); read the code and its log at 9b923c9.
No open pull requests. No open PRD other than #700.

Each Agent Brief below is dated 2026-12-20T18:00Z, was read at 9b923c9, and opens with the AI-triage disclaimer. Its *Where things are* files all exist there.

## #720 "follow-ups: write the stub marker as version 3" (open; ready-for-agent, enhancement)
parent: none. blocked_by: []. Agent Brief: `stubMarker` writes version 3, under a new constant of its own; `STUB_KEY_VERSION`, which the duplicate check compares with, stays 2 and is #721's. Says: "Merged without #721, the duplicate check recognises no stub filed from then on, so each merge files its findings again." Where things are: shared/record.ts (`stubMarker`, `STUB_KEY_VERSION`).

## #721 "follow-ups: read the version 3 stub marker" (open; ready-for-agent, enhancement)
parent: none. blocked_by: []. Agent Brief: the duplicate check (`stubKey`) accepts version 3 only, compared with #720's new constant, and `STUB_KEY_VERSION` is removed. Says: "Merged without #720, stubs are still written as version 2 and it recognises none of them." Where things are: shared/follow-up-plan.ts (`stubKey`), shared/record.ts (`STUB_KEY_VERSION`).

## #722 "follow-ups: let a repository choose where findings go" (open; needs-triage, enhancement)
parent: none. blocked_by: []. Body: "Some people want one issue per finding, some one per pull request, some a project board. Not sure whether this is a setting or a policy file, or what happens to the duplicate check on a board. Needs deciding." No comments.

## #723 "update-branch: name the base branch in its conclude comment" (open; ready-for-agent, enhancement)
parent: none. blocked_by: []. Agent Brief: the conclude comment names the base branch; a test asserts it. Where things are: update-branch/conclude.ts.

## #724 "doctor: a machine-readable report" (open; needs-triage, enhancement)
parent: none. blocked_by: []. Body: "Decided with Jeff on 2026-12-18, nothing left open: `doctor --json` prints every finding as JSON, in the shape agreed there (quoted in full). It takes a serialiser for each of the five finding kinds, a schema file with its own tests, the same output from the fleet check, a published schema URL, and a docs page. Each works alone and is too much for one pull request together." No comments.

## #725 "slice 2: render the progress table on the parent" (open; ready-for-agent)
parent: #700 (open PRD "Progress view for PRD chains"; its chain has not started). blocked_by: [#699 (slice 1 of #700)].
