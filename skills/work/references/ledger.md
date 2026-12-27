# The ledger, the lock and the handoff

## Where it lives

`$WORK_LEDGER` where the maintainer set it, else `~/.local/state/work/<owner>-<repo>/ledger.md`: outside the repository, so nothing commits it, and outside `$TMPDIR`, which differs between a sandboxed and an unsandboxed shell and is cleared. Say the path in your first message. Write it with the file tools, or an unsandboxed shell where the sandbox refuses the path. Where no ledger is there yet but `conduct`, this skill's old name, left one at `$CONDUCT_LEDGER` or `~/.local/state/conduct/<owner>-<repo>/ledger.md`, read that one, and start the new one with the entries still in force.

## Shape

A dated claim per line, **appended, never rewritten**. A later entry supersedes an earlier one by naming it; an entry is **in force** until one lapses it.

```markdown
# Work ledger: <owner>/<repo>

- L1 2026-11-07 14:02Z lock: taken by work-20261107T1402Z-7f3a.
- L2 2026-11-07 14:10Z delegation: build #A, then #B, one at a time; the maintainer, "yes, in that order".
- L3 2026-11-07 14:11Z watching: #A, until a run starts ('.[0].comments > 2').
- L4 2026-11-07 14:40Z lapses L3: a run started on #A.
- L5 2026-11-07 15:31Z lapses L2 for #A: merged as #812.
- L6 2026-11-07 15:40Z escape: #812, review/prompt.md:40, judgement; the review approved a criterion the diff left unmet. Proposal: a standards line on criteria a docs file carries.
- L7 2026-11-07 18:40Z lock: released by work-20261107T1402Z-7f3a at handoff.
```

- **Delegation**: the task or tasks, the step (build, fix, merge, a release, a restart), the scope (the order, a SHA, "standing: merge each on a clean check"), when, and the maintainer's words. A standing delegation is in force until the maintainer withdraws it, and a new session confirms it before acting on it.
- **Watching**: the items and the predicate. Never the pid; it dies with the shell. Lapse it when the watch ends.
- **Escape**: the pull request, the finding and its file, its class (**mechanical**: a check could have caught it; **judgement**: a reader had to notice), and the proposal (a test or a check; a line in the repo's `CODING_STANDARDS.md`, or in the review's prompt where it is domain-free).
- **Lock**: taken or released, and by which session.

What the maintainer decides within a session lives in the conversation until it reaches its record (a brief, a comment, a merge); one that must outlast the session is a delegation.

When the ledger passes about 200 entries, start a new one with only the entries in force, each naming the old entry it carries, and keep the old file beside it.

## The lock

Take it at your first write to GitHub or the ledger, never before: a `lock: taken by work-<UTC start time>-<4 random hex>` entry, the id written into the message that reports that write so the maintainer can tell sessions apart. A ledger whose last lock entry is a take by another id means another session is working this repo, or died without releasing. Where no delegation is in force, no watch is in force, and the lock was taken more than two hours ago (by its entry's time), the old session had nothing approved to carry out and is presumed dead: clear it without asking, by appending a release of the old id (`stale, nothing in force`) and a take of yours, and say so in your first message. Otherwise the old session may still be working (part-way through a delegation, winding down, or refreshing a tracking issue's rows): ask before taking over (briefs.md), and on a yes append the same release and take. A check that writes nothing reads the ledger and takes no lock, so it never waits on a session already working.

## Handoff

At a natural boundary (a release, the batch merged, the context near full), or when the maintainer says so:

1. Append to the ledger what is still in force.
2. Only when the next session is another person's, or the maintainer asks for one, write `handoff-<date>.md` beside it, in `/handoff`'s shape: a summary that **points** (issue and pull request numbers, the release tag, the ledger's entry ids) rather than copies, what is in flight and what it waits for, a *Suggested skills* section (`work`, `merge-check`), and no secrets. It goes beside the ledger, not in `/handoff`'s `$TMPDIR`, so the next session finds it. Start it with the line to give the next session: "Run `/work`; the ledger is at <path>." Otherwise skip it: the ledger's entries in force already carry what the next session needs.
3. Stop every watcher you started, by its pid, and lapse its entry.
4. Release the lock.

Then do nothing more: take no action, add no label, start no watch. A successor started in the background has no human at its checkpoints, so the next session starts with the maintainer present, reads the ledger, and confirms the delegations in force in one question before acting on any.
