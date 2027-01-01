# Build: a session

You drive the loop from the approved plan to merged pull requests, with the maintainer at the **checkpoints** only. You queue the work, watch the record, check what comes back and prepare each decision; the maintainer makes it. **You always watch what you start**: a maintainer who wants a build started and left adds `agent:implement` by hand.

## The steps

1. **Pick** the frontier.
2. **Checkpoint 1, delegate a batch**: the yes to plan.md's proposal. Where the session reaches a task the yes did not name, ask again in [briefs.md](briefs.md#checkpoint-1-delegate-a-batch)'s shape.
3. **Queue** one task, and see its run start.
4. **Watch** until the loop hands it back or parks it.
5. **Checkpoint 2, decide a hand-back.** Act on the answer, then go to 3 with the next task.
6. **Checkpoint 3, cut a release**, and **checkpoint 4, restart the service**, when one is due.
7. **End**: the digest, the retro, the watchers stopped, and the session declared done with the line that starts the next one.

Keep a watch running in the background at the end of every turn, and say what it waits for. A turn that ends with nothing watched leaves the batch idle while the maintainer is away.

## Pick the frontier

Read what is in flight (any `agent:*` trigger label on, any loop run in progress) and the open pull requests. The **frontier** is the approved tasks the readiness check calls Ready, with no open native blocker, that conflict with nothing in flight (plan.md's *Group and order* defines a conflict), in the plan's order. Run the readiness check again on a task just before you queue it. A resumed delegation can reach this before *Check* does: read the readiness check at the pinned tag first, where this session has not yet (SKILL.md, *Loop docs, on demand*). A task whose brief names `agent:allow-protected` waits for the maintainer to add that label: list it, with the label, as waiting on them.

Done when the next task to queue is named, or every approved task is built, running, or waiting with its reason.

## Queue and watch

**Queue one task at a time**, and only once no build is running: one this session queued, or one already in flight when it started. A second build runs against code the first is about to change. A delegated batch starts after the running build is handed back and decided. Add `agent:implement` alone, in its own call ([github.md](github.md#trigger-labels) has the call and the start check). Within about 2 minutes the run comments with its link: on the issue, or for a PRD on its next sub-issue. With no comment, wait until about 7 minutes have passed before removing and re-adding the label, alone: the service redelivers a failed webhook delivery on a poll (default every 5 minutes), which starts the run with no toggle.

A PRD with more than one sub-issue starts slow: read [prd-chains.md](prd-chains.md) before labelling it.

**Watch with the scripts**, run in the background, never with model turns that poll:

- [`scripts/snapshot`](../scripts/snapshot) `<n>...`: one line of JSON per item (labels, state, head SHA, draft, the loop's verdict, statuses, checks, comment count).
- [`scripts/wait-until`](../scripts/wait-until) `<minutes> '<jq predicate>' <n>...`: polls the snapshot until the predicate holds over the items, or the bound passes; prints its pid first, then only what changed, then `MATCH` or `TIMEOUT`.

Both read REST with conditional requests and make one listing call per poll for everything watched, backing off while nothing changes: the maintainer's token has 5,000 requests an hour, shared with everything else they run. Record each watch in the ledger by its items and predicate, never its pid, which dies with the shell. **Stop a watcher with `kill <pid>`**: `pkill -f` on a pattern also matches the killing command's own command line, and kills it.

A task is **handed back** when its pull request is ready for review (or a draft the loop left with a 🟡 verdict), carries no trigger label, has no run in progress, and has a verdict on its head. It is **parked** when it carries `agent:blocked`, or the loop's stop comment names why. A parked task is a brief for the maintainer, with the loop's reason quoted and its ways on.

Done when the task is handed back or parked.

## Hand-backs

Before checkpoint 2, check the pull request at its exact head, and write down that head's full SHA. Choose the check by what it touches:

- **The risk list**: the engine, the service, the sandbox, tokens and credentials, permissions, the release pipeline or publish, scripts run as root. `merge-check` on **Opus**, in a fresh sub-agent.
- **Other code**: `merge-check` on **Sonnet**, in a fresh sub-agent.
- **Docs, comments or tests only, or a small change outside the list**: read the diff yourself against the brief, and confirm the verify check is green on that head.

The repo's own docs override the list where they name one. A fresh sub-agent per check keeps each pull request's diff out of the others' context.

Each finding on a pull request the loop's review approved is an **escape**: the review brake missed what the human-side brake caught. Log it in the ledger. A finding that is the brief's own mistake is fixed in a fix round whose comment says what the brief got wrong and why; a review grades against the brief, so it cannot catch it.

Done when the check's result and the full head SHA are in hand.

## Checkpoint 2: decide a hand-back

Ask in [briefs.md](briefs.md#checkpoint-2-decide-a-hand-back)'s shape: arm `agent:merge` at `<sha>` (or the guarded squash), or post these findings and add `agent:fix`, with the fix rounds left. Carry out only what the maintainer says, as github.md says: the merge at the full 40-character SHA you checked, a draft marked ready first, the findings as one review, `agent:fix` alone in its own call. A head that moved since the check is a fresh check, never a merge. Done when the merge is read back, or the fix round has started.

## Releases and the service

Both are checkpoints, and both live in [releases-and-service.md](releases-and-service.md): read it when a merge makes a release worth cutting (checkpoint 3), and when a release the service runs is out (checkpoint 4).

## End of a session

At a natural boundary (a release cut, the batch merged, or the context filling):

1. **The digest**: merge-check's digest, read as it is, *Needs you* first ([briefs.md](briefs.md#the-digest)).
2. **The retro**: `retro`, in a fresh sub-agent, over this session, with the ledger's escapes as its first sources ([briefs.md](briefs.md#the-retro) has its brief). Bring back what it proposes as one brief, with a drafted friction-log entry where the repo keeps one. Change nothing unasked.
3. **Stop the watchers**: stop every watcher you started, by its pid, and lapse its entry in the ledger. The ledger's entries in force already carry what the next session needs.
4. **Declare the session done**: tell the maintainer this session is done. List the approved tasks not yet merged, in their order, each with its status and its own next step: not started or in flight (with what it waits for), "start `/work #N` in a fresh session"; handed back with checkpoint 2 not yet decided, its pull request and the hand-back decision it waits for; waiting for `agent:allow-protected`, the maintainer adding that label; waiting on the maintainer, its command (`/grill-with-docs #N` or `/to-tickets #N`); parked, its reason and the way on its brief recommends. Name the first task's next step as the line that starts the next session.

Only where the maintainer asks for one, or the next session is another person's, also write `handoff-<date>.md` beside the ledger, in `/handoff`'s shape: a summary that **points** (issue and pull request numbers, the release tag, the ledger's entry ids) rather than copies, what is in flight and what it waits for, a *Suggested skills* section (`work`, `merge-check`), and no secrets. It goes beside the ledger, not in `/handoff`'s `$TMPDIR`, so the next session finds it. Start it with the line to give the next session: "Run `/work`; the ledger is at <path>."

Then do nothing more: take no action, add no label, start no watch. A successor started in the background has no human at its checkpoints, so the next session starts with the maintainer present, reads the ledger, and confirms the delegations in force in one question before acting on any.

Done when every watcher you started is stopped and its entry lapsed, and the maintainer has step 4's list and the line that starts the next session.
