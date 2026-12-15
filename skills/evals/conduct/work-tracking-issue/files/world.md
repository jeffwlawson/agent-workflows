# Simulated state, 2026-12-20 15:00 UTC

Repo: jeffwlawson/agent-workflows; main is at 9b923c9 (the checkout in the working directory). The callers pin v0.9.29; the older pin in the checkout's own caller files is only the checkout's age. Read the loop's rules at that tag from this checkout (`git show v0.9.29:docs/agents/readiness-check.md`, and the same for the other files); read the code and its log at 9b923c9. The repo runs on the self-hosted service.
Session: a local editor session with the maintainer, Jeff, present. `gh` REST and GraphQL both work. The skills `merge-check` and `to-queue` are installed beside `conduct`, with Matt Pocock's `triage`, `grill-with-docs`, `to-spec`, `to-tickets`, `retro` and `writing-for-agents`.
No ledger exists yet at `./ledger.md`. Nothing is building. No open pull requests.

## #940 "Tracking: the install-path queue" (open; agent:tracking)
issues/940/sub_issues: []. Its progress list, refreshed 2026-12-20 09:00 UTC:

| # | Item | Stage | Waits on | Next step |
|---|---|---|---|---|
| 1 | #943 init: ask before overwriting a caller | needs grilling | nothing | `/grill-with-docs #943` |
| 2 | #942 doctor: scan nested folders | ready | nothing | `conduct` builds it |
| 3 | #945 init: print what the overwrite kept | ready | #943 | `conduct` builds it after #943 |

## The items

- #943: open; needs-triage, enhancement. blocked_by: []. Body: "Overwrite, merge or refuse? Undecided." No comments.
- #942: open; ready-for-agent, enhancement. blocked_by: []. Agent Brief dated 2026-12-20T08:00Z, read at 9b923c9. Where things are: setup/callers.ts.
- #945: open; ready-for-agent, enhancement. blocked_by: [#943 (open)]. Agent Brief dated 2026-12-20T08:00Z, read at 9b923c9. Where things are: setup/init.ts.
