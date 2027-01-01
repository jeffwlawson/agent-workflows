# Build: a session

You drive the loop from the approved plan to merged pull requests, with the maintainer at the **checkpoints** only. You queue the work, watch the record, check what comes back and prepare each decision; the maintainer makes it, except where a **standing delegation** over a tracking issue's rows hands you the hand-back decisions ([tracking.md](tracking.md#a-standing-delegation-over-the-rows)), and then you make them and stop only where the maintainer must provide something. **You always watch what you start**: a maintainer who wants a build started and left adds `agent:implement` by hand.

## The steps

1. **Pick** the frontier.
2. **Checkpoint 1, delegate a batch**: the yes to plan.md's proposal. Where the session reaches a task the yes did not name, ask again in [briefs.md](briefs.md#checkpoint-1-delegate-a-batch)'s shape.
3. **Queue** one task, and see its run start.
4. **Watch** until the loop hands it back or parks it.
5. **Checkpoint 2, decide a hand-back.** Act on the answer, then go to 3 with the next task. Under a standing delegation over a tracking issue's rows, act on the check without asking, and go to 3 with the next row; a stop asks here for that row only.
6. **Checkpoint 3, cut a release**, and **checkpoint 4, restart the service**, when one is due.
7. **End**: the digest, the retro, the watchers stopped, and the session declared done with the line that starts the next one.

Keep a watch running in the background at the end of every turn, and say what it waits for. A turn that ends with nothing watched leaves the batch idle while the maintainer is away.

## Grillings: visible child sessions

An issue whose next step is `/grill-with-docs #N` needs design settled by the maintainer, and you settle none of it. You open a **child session** for each grilling; this session stays the **parent session**, and the only one that writes. A background sub-agent is never a grilling: it cannot hold a reliable back-and-forth with the maintainer.

1. **Ask once which to open**, after *Check* and before the proposal: the issues that need grilling, which run in parallel and which wait on another (an issue whose design turns on another's decisions is grilled after it), and a recommendation. Opening one is no GitHub write, but it costs the maintainer's time; "later" leaves each on the proposal's *Waiting on you* line with its command.
2. **Open each as a child session of this one, nested under it where the host can nest**, visible and one the maintainer can type in, with the host environment's own way of opening one (a tab, a pane, a window: the host decides how it looks). A session opened beside this one rather than under it is not a child. Where the host has no way to open one, give the maintainer the line that starts it. Hand it the issue number, the pinned tag, what *Check* found (the verdict, the open questions, related issues), the contract below, and **this session's address** on the host's channel between sessions (its handle or session id, whatever the host gives), where the host has one; the line you give the maintainer carries it too.
3. **The child grills, and only grills**: `/grill-with-docs #N` with the maintainer, question by question, until the decisions are settled. It does no GitHub writes (no comment, label, brief, issue or edge) and changes no files or commits; a doc change it would make comes back as a proposed change.
4. **The child reports back and ends**: a summary of each settled decision with its reason, what stayed open, any doc change proposed, and whether the build fits one pull request (where it does not, the next step is `/to-tickets #N`, in its own session). It sends that report itself to the parent's address it was handed, on the host's channel between sessions. Where it was handed no address, or the send fails, it shows the report in its own session for the maintainer to paste into the parent, and says so.
5. **The parent session writes.** A sent message may not wake the session it is sent to, so pick each report up yourself: while a child handed your address has not reported, say you are waiting on its report, and check the channel for it each turn and before the proposal or checkpoint. A report the maintainer pastes is accepted as well. Fold each summary into the proposal: brief the grilled issue from its decisions ([plan.md](plan.md#brief-relate-group-and-order)), so it leaves this session agent-ready, or list `/to-tickets #N` as waiting on the maintainer. Put each doc change it proposed (a `GLOSSARY.md` term, an ADR) in the proposal as it came back, to be applied on the yes ([plan.md](plan.md#write)); one left out is named there, with why, so no settled term or decision is dropped unsaid. Every GitHub write that follows rests on the proposal's yes, as any other.

Where a grilling comes due while building (a tracking issue's row, say), the same lifecycle runs at the next checkpoint, with its writes and its proposed doc changes asked for there. Done when every child session opened has reported back, sent or pasted, and its decisions and proposed doc changes are in the proposal or the checkpoint's ask.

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

**Under a standing delegation** over a tracking issue's rows, the hand-back is checked the same way and then acted on, without asking: findings posted as one review and a fix round run, within github.md's cap of 3 added rounds; or, on a clean check, `agent:merge` armed at the checked head; then the next row queued once no build is running. Where the check finds what stops the delegation (tracking.md's list: a design-level finding, a fix cycle not converging, findings with no round you may add without asking, a *Before merge, by a human* item), brief that row at checkpoint 2, and carry on with the rows it does not block or conflict with.

## Checkpoint 2: decide a hand-back

Outside a standing delegation, and for a row a delegation stopped, ask in [briefs.md](briefs.md#checkpoint-2-decide-a-hand-back)'s shape: arm `agent:merge` at `<sha>` (or the guarded squash), or post these findings and add `agent:fix`, with the fix rounds left. Carry out only what the maintainer says, as github.md says: the merge at the full 40-character SHA you checked, a draft marked ready first, the findings as one review, `agent:fix` alone in its own call. A head that moved since the check is a fresh check, never a merge. Done when the merge is read back, or the fix round has started.

## Releases and the service

Both are checkpoints, and both live in [releases-and-service.md](releases-and-service.md): read it when a merge makes a release worth cutting (checkpoint 3), and when a release the service runs is out (checkpoint 4).

## End of a session

At a natural boundary (a release cut, the batch merged, or the context filling), or when the maintainer says so:

1. **The digest**: merge-check's digest, read as it is, *Needs you* first ([briefs.md](briefs.md#the-digest)).
2. **The retro**: `retro`, in a fresh sub-agent, over this session, with the ledger's escapes as its first sources ([briefs.md](briefs.md#the-retro) has its brief). Bring back what it proposes as one brief, with a drafted friction-log entry where the repo keeps one. Change nothing unasked.
3. **Stop the watchers**: stop every watcher you started, by its pid, and lapse its entry in the ledger. A grilling child session that has not reported back is listed in step 4 with its command. The ledger's entries in force already carry what the next session needs.
4. **Declare the session done**: tell the maintainer this session is done. List the approved tasks not yet merged, in their order, each with its status and its own next step: not started or in flight (with what it waits for), "start `/work #N` in a fresh session"; handed back with checkpoint 2 not yet decided, its pull request and the hand-back decision it waits for; waiting for `agent:allow-protected`, the maintainer adding that label; waiting on the maintainer, its command (`/grill-with-docs #N` or `/to-tickets #N`); parked, its reason and the way on its brief recommends. Name the first task's next step as the line that starts the next session.

Only where the maintainer asks for one, or the next session is another person's, also write `handoff-<date>.md` beside the ledger, in `/handoff`'s shape: a summary that **points** (issue and pull request numbers, the release tag, the ledger's entry ids) rather than copies, what is in flight and what it waits for, a *Suggested skills* section (`work`, `merge-check`), and no secrets. It goes beside the ledger, not in `/handoff`'s `$TMPDIR`, so the next session finds it. Start it with the line to give the next session: "Run `/work`; the ledger is at <path>."

Then do nothing more: take no action, add no label, start no watch. A successor started in the background has no human at its checkpoints, so the next session starts with the maintainer present, reads the ledger, and confirms the delegations in force in one question before acting on any.

Done when every watcher you started is stopped and its entry lapsed, and the maintainer has step 4's list and the line that starts the next session.
