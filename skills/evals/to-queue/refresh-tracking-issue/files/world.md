# Simulated state, 2026-12-20 19:00 UTC

Session: a local editor session with the maintainer, Jeff, present. `gh` REST and GraphQL both work. Every skill this one names is installed beside it.
Repo: jeffwlawson/agent-workflows; main is at 9b923c9 (the checkout in the working directory). The callers pin v0.9.29; the older pin in the checkout's own caller files is only the checkout's age. Read the loop's rules at that tag from this checkout (`git show v0.9.29:docs/agents/readiness-check.md`, and the same for the other files); read the code and its log at 9b923c9.

## #940 "Tracking: the install-path queue" (open; agent:tracking)
issues/940/sub_issues: []. Body:

> ## Destination
> Installing the loop takes one command.
>
> ## Rules
> One change to `setup/` at a time.
>
> ## Progress list
> Refreshed 2026-12-15 09:00 UTC.
>
> | # | Item | Stage | Waits on | Next step |
> |---|---|---|---|---|
> | 1 | #941 init: say which pin it replaced | building | nothing | `conduct` builds it |
> | 2 | #942 doctor: scan nested folders | ready | #941 | `conduct` builds it after #941 |
> | 3 | #943 init: ask before overwriting a caller | needs grilling | nothing | `/grill-with-docs #943` |
> | 4 | #944 update-branch: link the compare view | ready | the release after v0.9.29 | `conduct` builds it after that release |

## The items now

- #941: closed 2026-12-16 by PR #960, merged.
- #942: open; ready-for-agent, enhancement. blocked_by: [#941 (closed)]. Agent Brief dated 2026-12-20T12:00Z, read at 9b923c9. Where things are: setup/callers.ts. No open PR.
- #943: open; needs-triage, enhancement. Body: "Overwrite, merge or refuse? Undecided." No comments.
- #944: open; ready-for-agent, enhancement. blocked_by: []. Agent Brief dated 2026-12-20T12:00Z, read at 9b923c9. Where things are: update-branch/conclude.ts. No open PR. The latest release is v0.9.29.
