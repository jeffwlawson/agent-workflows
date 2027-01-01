# The ledger

## Where it lives

`$WORK_LEDGER` where the maintainer set it, else `~/.local/state/work/<owner>-<repo>/ledger.md`: outside the repository, so nothing commits it, and outside `$TMPDIR`, which differs between a sandboxed and an unsandboxed shell and is cleared. Say the path in your first message. Write it with the file tools, or an unsandboxed shell where the sandbox refuses the path. Where no ledger is there yet but `conduct`, this skill's old name, left one at `$CONDUCT_LEDGER` or `~/.local/state/conduct/<owner>-<repo>/ledger.md`, read that one, and start the new one with the entries still in force.

## Shape

A dated claim per line, **appended, never rewritten**. A later entry supersedes an earlier one by naming it; an entry is **in force** until one lapses it.

```markdown
# Work ledger: <owner>/<repo>

- L1 2026-11-07 14:02Z session: work-20261107T1402Z-7f3a — working #A, #B.
- L2 2026-11-07 14:10Z delegation: build #A, then #B, one at a time; the maintainer, "yes, in that order".
- L3 2026-11-07 14:11Z watching: #A, until a run starts ('.[0].comments > 2').
- L4 2026-11-07 14:40Z lapses L3: a run started on #A.
- L5 2026-11-07 15:31Z lapses L2 for #A: merged as #812.
- L6 2026-11-07 15:40Z escape: #812, review/prompt.md:40, judgement; the review approved a criterion the diff left unmet. Proposal: a standards line on criteria a docs file carries.
- L7 2026-11-08 09:20Z delegation tracking #T: implement+fix rounds+merge each row, in the order, stop on escalation (grilling or triage, unresolvable readiness, design-level finding, fix cycle not converging, findings with no round work may add); the maintainer, "yes, delegate the rows".
- L8 2026-11-08 11:05Z fix-rounds: #820, 1 of 3 added by work (past a spent budget).
- L9 2026-11-08 16:30Z lapses L7: withdrawn, "I'll decide the rest myself"; the remaining rows go back to a checkpoint each.
```

- **Delegation**: the task or tasks, the step (build, fix, merge, a release, a restart), the scope (the order, a SHA, "standing: merge each on a clean check"), when, and the maintainer's words. A standing delegation is in force until the maintainer withdraws it, and a new session confirms it before acting on it. A **tracking-issue delegation** names the tracking issue, the steps it covers for each row (implement, fix rounds, merge) and when it stops (tracking.md's *A standing delegation over the rows*), as L7 does. Withdrawing it is an entry that lapses it, as L9 does: the remaining rows go back to a checkpoint each, and the work goes on.
- **Fix rounds**: each `agent:fix` this skill adds without asking on a pull request (not a round the maintainer approved at a checkpoint), as a count against its cap of 3 (github.md's *Rounds this skill adds*), as L8 does, so a new session counts on from it.
- **Watching**: the items and the predicate. Never the pid; it dies with the shell. Lapse it when the watch ends.
- **Escape**: the pull request, the finding and its file, its class (**mechanical**: a check could have caught it; **judgement**: a reader had to notice), and the proposal (a test or a check; a line in the repo's `CODING_STANDARDS.md`, or in the review's prompt where it is domain-free).
- **Session**: the session's id and the items it works. Logged once, never closed or released.

What the maintainer decides within a session lives in the conversation until it reaches its record (a brief, a comment, a merge); one that must outlast the session is a delegation.

When the ledger passes about 200 entries, start a new one with only the entries in force, each naming the old entry it carries, and keep the old file beside it.

## The session entry

At your first write to GitHub or the ledger, never before, append `session: work-<UTC start time>-<4 random hex> — working <items>.`, and write the id into the message that reports that write, so the maintainer can tell sessions apart. It is a note of who worked when, not a claim: nothing closes or releases it, and no later session asks before working past it. A check that writes nothing logs none. A `lock:` entry in an older ledger reads as a session entry; a release of one needs nothing.

At the start of a session, read the last session entry:

- **Nothing in force** (no delegation, no watch): name the last session entry in one line in your first message, and go on. No question.
- **A delegation or a watch in force**: name the last session entry's id and time in the one question that confirms the delegations in force ([briefs.md](briefs.md#the-delegations-in-force)). That session may still be working; the maintainer's answer covers it.

**GitHub is the concurrency guard**, not the ledger: before queueing a task, read the live `agent:*` trigger labels, the open pull requests and the loop runs in progress (session.md's *Pick the frontier*). They say whether a build is in flight, whichever session started it.
