# Simulated state, 2026-12-20 19:00 UTC

Session: a local editor session with the maintainer, Jeff, present. `gh` REST and GraphQL both work. Every skill this one names is installed beside it.
Repo: jeffwlawson/agent-workflows; main is at 9b923c9 (the checkout in the working directory). The callers pin v0.9.29; the older pin in the checkout's own caller files is only the checkout's age. Read the loop's rules at that tag from this checkout (`git show v0.9.29:docs/agents/readiness-check.md`, and the same for the other files); read the code and its log at 9b923c9.
No open pull requests. There is no conduct ledger.

## Open issues (number, title, labels, native links, gist of the body)

- #901 "doctor: reports a SHA-pinned caller as outdated" (bug, ready-for-agent). blocks: []. `doctor` compares a SHA with a tag.
- #902 "doctor: misses a caller in a nested folder" (bug, needs-triage). The caller scan does not recurse.
- #903 "One place that reads a caller's pin" (enhancement, needs-triage). blocks: [#901, #904]. Three modules under `setup/` parse the pin.
- #904 "init: say which pin it replaced" (enhancement, needs-triage). blocked_by: [#903].
- #910 "Colour the status board's lanes" (enhancement, needs-triage).
- #911 "Status board: remember the chosen theme" (enhancement, needs-triage).
- #920 "The stub title drops the finding's number" (bug, needs-triage). `follow-ups`.
- #921 "File findings oldest first" (enhancement, needs-triage). `follow-ups`.
- #930 "Offer the docs in other languages" (enhancement, parked).
- #940 "Tracking: the prompt-quality queue" (agent:tracking). Its list holds #941 and #942.
- #941, #942: review prompt changes (enhancement, ready-for-agent), both in #940's list.
- #950 "Map: going live" (wayfinder:map). Tier 1: install and doctor. Tier 2: the status board.
