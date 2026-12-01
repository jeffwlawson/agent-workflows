---
status: accepted
date: 2026-10-21
---

# The service runs one job kind per workflow, and its dispatcher trusts its own App as a sender

The service orchestrator (PRD #453) answered `agent:review` alone: the dispatcher built one job
shape, `ReviewJob`, and the worker ran `review.yml`'s subcommands in order. Serving `agent:fix`
(PRD #515), and after it update-branch, implement, implement-prd and follow-ups (#516 to #519),
needs two things that shape did not have: more than one kind of job, and a label the loop adds
itself. This records both.

## One job kind per workflow, each coded as its own run function

**The job is a union with one member per workflow the service serves**, discriminated by its
`workflow` field (`service/job.ts`). The dispatcher maps each trigger label to a kind
(`LABEL_KINDS` in `service/dispatcher.ts`), and `SERVICE_LABELS`, the labels the service answers,
is that map's keys, so a label the service answers always starts a job. The worker's job door
parses the union and refuses a kind it does not know, as the token door refuses a token kind it
does not know.

**Each kind has its own run function**, which follows its workflow's `Actions orchestrator:`
blocks in `docs/platform-spec.md` step by step. The steps they share are primitives in
`service/worker.ts`: ask the dispatcher for a token, run a subcommand in a fresh output directory
with the environment its declaration builds, run the sandboxed runner, hold a phase to a time
limit, and write the run's summary.

### Considered options

- **One declarative phase table, read by one interpreter.** Rejected. Phases wire each other
  differently: which token each is handed, which output directory feeds which `readsFrom` input,
  what still runs after a failure or a timeout, and what a later phase is told of an earlier one's
  ending. A table that can say all of that is a small Actions interpreter, and its mistakes fail
  at run time on a live pull request. A run function's mistakes mostly fail at typecheck, and the
  orchestrator blocks it follows are already written as steps.
- **One job shape with optional fields per workflow.** Rejected: every reader would have to ask
  which fields are set, and a field one workflow needs would be accepted, empty, on another's job.

## The dispatcher trusts its own App as a label's sender

The dispatcher's author gate looks up the label sender's permission on the repository and refuses
anything below write. When `review:conclude` adds `agent:fix` on the service, the sender is the
App's own login, `<slug>[bot]`, which that lookup is not built to answer for. **A sender equal to
the dispatcher's own App login is accepted without a lookup**; every other sender is checked as
before. The login is worked out of the App's own record (`appLogin` of its slug), the same one
each job carries as the loop's account, and compared without regard to case, as GitHub compares
logins.

Trusting the App's login is trusting the loop's own commands. The App adds a trigger label only
where a command decided to, such as `review:conclude` under the repository's fix-round budget, so
the budget remains the limit on what the loop starts by itself, as it is on Actions.

### Considered options

- **Look the App's permission up like anyone else's.** Rejected: the lookup asks for a
  collaborator's role on the repository, which it is not designed to answer for an App, whose
  grants are its installation's permissions. A refusal there would stop every round the loop
  starts by itself.
- **Trust any `[bot]` sender.** Rejected: another App installed on the repository could then
  start the loop's work by adding a label, which no person with write access asked for.

## Consequences

- A new workflow on the service is a new kind in `JOB_KINDS`, a new member of the union with its
  parser, an entry in `LABEL_KINDS`, the dispatcher's job for it, and a run function. A kind added
  without its parser or its run function fails typechecking.
- Review on the service runs exactly as before; only the job's `workflow` field is new.
- The only sender the dispatcher trusts without a lookup is its own App. A command that adds a
  trigger label when it should not now starts work on the service by itself, as it already does
  on Actions.

## Note, 2026-11-06: a kind with no workflow behind it (#821)

"One job kind per workflow" assumed every kind follows an Actions workflow's orchestrator blocks.
`setup-check` is the first that does not. Started by `agent:setup-check` on an open issue, it
checks the default branch out, runs the repository's setup (`AGENT_SETUP`) and its verify command
(`AGENT_VERIFY`) in the sandbox, starts no agent, and reports on the issue through
`setup-check:report`, a command in a `setup-check/` workflow folder with no reusable and no caller.

It is a kind of its own, in `JOB_KINDS` with its parser, its entry in `LABEL_KINDS` and its run
function, as the consequences above require, because it is the service's answer to a gap Actions
does not have: there a caller's `setup:` runs in every agent's job, so a missing tool fails a run
that was going to happen anyway, where on the service it fails the first run on a box nobody has
checked against the repository (ADR 0012: the box is the version a repository holds). Its run
function follows `implement.yml`'s agent's job up to its runner and stops there, and the spec's
§13 says so in place of an `Actions orchestrator:` block. Its label is a trigger label the service
alone answers, so the dispatcher converges it, `doctor` demands it of a service repository, and
`init`, which derives its labels from the callers, writes it nowhere.

## Note, 2026-12-01: `agent:implement` is one request, and one job, on the service (#902)

"One job kind per workflow" left `agent:implement` starting two jobs on the service, an `implement`
job and an `implement-prd` job, as Actions starts both `implement.yml` and `implement-prd.yml` on
the label. Each gate partitions on the issue's shape and defers the other's without a word. On
Actions that costs nothing: the two workflows run side by side, and the one that defers ends within
seconds. On the service the two jobs are on one item, so the worker runs them one behind the other,
and that cost three things (jeffwlawson/bpc-watch#111, 2026-12-01):

- **A build-length wait.** The job that only defers took a turn in the agent lane after the other's
  whole build, delaying every job queued behind it.
- **A duplicate on the board.** The status door showed a second, queued `agent:implement` on the
  item, which read as a double dispatch.
- **A build-length window for both gates to go ahead.** The second gate read the shape only after
  the first job's build, so a sub-issue added during that build built the issue as a single issue
  *and* started a PRD chain on it. On Actions that window is the seconds between the two gates.

**So the service answers `agent:implement` with one job, of kind `implement`, whose run is
whichever of the two workflows' run functions the gates choose.** Its first step is
`implement:gate`. Where that gate defers because the issue has sub-issues (it says so in its
`gate.json`, `deferred`), the same job, holding the same item and lane, goes on to
`implement-prd`'s run, its gate first. Anything else `implement:gate` decides, the job does what an
implement job always did. The gates stay the one place the shape is decided, and keep their
partition as it was, since Actions still starts both workflows and relies on it: the dispatcher
reads nothing of the shape. Where `implement-prd:gate`, handed the issue, in turn defers because
the sub-issues are gone, the job ends failed and says so, rather than silent with the label on.
The job's time limit is the longer path's, `implement-prd`'s.

`implement-prd` stays a kind, with its parser and run function, so a job a worker held across the
upgrade still runs; no label starts one any more. The exception to "one job kind per workflow" is
this one: two workflows behind one kind, because on the service they are one request.

### Considered options

- **Name the kind on the board** (`agent:implement (PRD)`). Rejected as the whole answer: it
  explains the second row but keeps the wait and the window.
- **The dispatcher reads the issue's shape and dispatches the kind that will proceed.** Rejected:
  it puts a second reader of the shape in front of the gates, which would still have to keep their
  partition as the check that decides, and the dispatcher deliberately reads nothing of an issue.
