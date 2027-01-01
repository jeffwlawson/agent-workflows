# GitHub access

`gh` runs unsandboxed: inside the shell sandbox it answers 401. Where GraphQL is refused (a Claude Code cloud session), `gh issue view`, `gh issue edit`, `gh issue create --parent/--blocked-by`, `gh pr view` and `gh pr merge` fail too: use REST through `gh api repos/<owner>/<repo>/…`. Read issues as `gh api issues/<n>` and `issues/<n>/comments`; bare `gh issue view --comments` has dropped comments before. Where GraphQL works, `ticket-shape.md`'s own commands are fine. `merge-check`'s `references/environment.md` holds a check's calls.

## Reads

| Need | REST |
|---|---|
| Issue: state, labels, body, `issue_dependencies_summary` | `issues/<n>` |
| Comments, for the *Agent Brief* and its date, and the last marked comment | `issues/<n>/comments` |
| Parent (a 404 means none) | `issues/<n>/parent` |
| Sub-issues, in list order (a PRD's members, or a tracking issue's rows) | `issues/<n>/sub_issues` |
| Blockers | `issues/<n>/dependencies/blocked_by` |
| Linked or cross-referenced PRs | `issues/<n>/timeline` (`cross-referenced` events), and `pulls?state=open` matched on head branch |
| Every open issue, for a scan or an area (pull requests are in the list too: skip rows with `pull_request`) | `issues?state=open&per_page=100`, every page |
| Issues holding a word or phrase | `-X GET search/issues -f q='repo:<owner>/<repo> is:issue is:open "<words>"'` |
| What is ready | `issues?state=open&labels=ready-for-agent&per_page=100` |
| Tracking issues | `issues?state=open&labels=agent:tracking&per_page=100` |
| Follow-up issues | `issues?state=open&labels=pr-follow-up&per_page=100`, and a title search for *Minor findings from #* (an old one may lack the label) |
| What is in flight | `issues?state=open&labels=agent:implement` (and each other trigger label), `actions/runs?status=in_progress` |
| Open pull requests, their heads, drafts and labels | `pulls?state=open&per_page=100` |
| A pull request's files, for conflicts | `pulls/<n>/files` |
| When a label went on | `issues/<n>/events` |
| The fix rounds spent | the `agent-fix-round` statuses in `commits/<sha>/status` |

Watching goes through `scripts/snapshot` and `scripts/wait-until`, not these: they make conditional requests, which cost nothing while nothing changed.

## Writes for the plan

- **Create an issue:** `POST issues -f title=… -F body=@<file> -f 'labels[]=<label>'`, with `ready-for-agent` only for a PRD parent or a batch brief the maintainer approved, and `agent:tracking` for a tracking issue; anything else is filed `needs-triage` with its category. The new number is `.number` in the response.
- **Attach a sub-issue, add a blocked-by edge, move a sub-issue:** the three commands in `issue-tracker.md`'s *Native relations*. All three take the issue's database id (`.id`), never its number: the trap is described there.
- **Update a tracking issue's rows held as links:** `PATCH issues/<t> -F body=@<file>`, the file made from the body read just before.
- **Comment, then close:** `POST issues/<n>/comments -F body=@<file>`, then `PATCH issues/<n> -f state=closed -f state_reason=<completed|not_planned>`. Post the comment first; never `gh issue close --comment`.
- **Labels:** `POST issues/<n>/labels -f 'labels[]=<l>'` and `DELETE issues/<n>/labels/<l>`.

## Verify natively, in REST

For each check in `ticket-shape.md`'s *Verify natively before labelling anything*, read the answer back from the API, never from what you wrote:

| What it checks | Endpoint |
|---|---|
| The members and their execution order | `issues/<prd>/sub_issues` |
| A member's parent, and that the PRD has none (a 404) | `issues/<n>/parent` |
| A member's edges | `issues/<n>/dependencies/blocked_by` |
| A member's labels | `issues/<n>` |

Where GraphQL works, also run `ticket-shape.md`'s query, the one the chain itself runs.

## Trigger labels

**One trigger label per call, and nothing else in it:**

```bash
gh api -X POST repos/<owner>/<repo>/issues/<n>/labels -f 'labels[]=agent:implement'
```

The same call adds `agent:fix` (on the pull request) or `agent:merge`. A trigger has started no job, with no error and no comment, after an edit that also changed other labels, and again when it was added alone (the loop's #774: the first webhook delivery after a quiet stretch timed out).

**See it start.** Note the item's comment count first, then watch for the run's start comment, which carries the run's link:

```bash
skills/work/scripts/wait-until 10 '.[0].comments > <count>' <n>
```

For a PRD, watch its next sub-issue; the run comments there. A refusal comments too (`**agent:implement didn't run:** …`), and adds `agent:blocked`: read it. With no comment after about 7 minutes, the service's redelivery poll has not recovered the delivery either: remove the label, wait 5 seconds, add it again, alone. On the service, a re-add while the job is held is skipped, so the toggle cannot start it twice.

**After a refusal**, fix its cause, then remove `agent:blocked` and add the trigger again, in two calls.

## Merging

**Arm**, where the maintainer said arm: the head must still be the one checked, then add `agent:merge` alone:

```bash
test "$(gh api repos/<owner>/<repo>/pulls/<n> --jq .head.sha)" = <full-40-character-sha> \
  && gh api -X POST repos/<owner>/<repo>/issues/<n>/labels -f 'labels[]=agent:merge'
```

**Squash**, where the maintainer said merge, with the head guard, so a head that moved after the check refuses:

```bash
gh api -X PUT repos/<owner>/<repo>/pulls/<n>/merge -f merge_method=squash -f sha=<full-40-character-sha>
```

Write the SHA out literally, all 40 characters, from the check's own record: a short or a computed SHA has been refused by the permission classifier and by the guard.

**A draft is marked ready first.** A loop pull request the review left as a draft ("needs a closer look") cannot merge: `gh pr ready <n>`. Ready for review has no REST route; where GraphQL is refused, the 403 names the route to use.

**Behind its base**: `agent:update-branch`, alone. A clean merge of the base carries the verdict and any arm on; a conflict resolution is code no check has seen, so check the new head before deciding.

Then read the pull request back (`pulls/<n>`: `merged`, `merge_commit_sha`) before saying it merged, and give its issues a moment to close before relying on it.

## Findings and fix rounds

Post merge-check's findings as **one review** on the head, then add `agent:fix` alone:

```bash
gh api -X POST repos/<owner>/<repo>/pulls/<n>/reviews -f commit_id=<sha> -f event=COMMENT -F body=@<file>
```

Each finding: the file and line, what is wrong, what done looks like. Where the finding is the brief's own mistake, say so, and give the corrected criterion with its reason: the fix agent reads the review, and the brief alone would send it back to the mistake.

**Rounds this skill adds.** Add `agent:fix` only where a delegation in force covers that step: the maintainer's answer at checkpoint 2, or a standing delegation over a tracking issue's rows. A round the maintainer approves at a checkpoint is added as they said, and the rest of this paragraph does not apply to it. The rest covers the rounds you add **without asking**, which only a standing delegation over a tracking issue's rows allows, including where the loop parks one of its rows' pull requests because its automatic fix rounds are spent; outside one, a park is a parked task for the maintainer. Of those you may add up to **3** on a pull request, judging before each one that the cycle is converging: each round closes findings, and none comes back. The cap of 3 counts every `agent:fix` you add without asking on that pull request, past a spent budget or for merge-check's findings; it is this skill's own number, not `AGENT_MAX_FIX_ROUNDS`, and does not change the loop's budget. Where `AGENT_MAX_FIX_ROUNDS` is 0, or you cannot read the value in force, add none without asking: ask at checkpoint 2. Read it from the repository's variables. Unset, it is the loop's default, 3, only where the repository runs the loop on Actions; on the service an unset variable takes the host's fleet default, which may be 0 and which you cannot read (deploying-the-service.md's *Fleet defaults*), so there, or where you cannot tell which runs it, unset counts as unreadable. Log each one you add without asking in the ledger as a fix-rounds entry (ledger.md), so a new session counts on from it.

A cycle that is **not converging** stops, and goes to the maintainer as a parked task: the same finding back after its round, a new finding each round with none closing, a "no progress" park, or the cap of 3 spent.
