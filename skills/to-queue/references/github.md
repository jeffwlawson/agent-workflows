# GitHub access

`gh` runs unsandboxed (the shell sandbox blocks its network). In a Claude Code cloud session **GraphQL is refused**, so `gh issue view`, `gh issue edit` and `gh issue create --parent/--blocked-by` fail. Use REST through `gh api repos/<owner>/<repo>/…`. Where GraphQL works, `ticket-shape.md`'s own commands are fine.

## Reads

| Need | REST |
|---|---|
| Issue: state, labels, body, `issue_dependencies_summary` | `issues/<n>` |
| Comments, for the *Agent Brief* and its date | `issues/<n>/comments` |
| Parent (a 404 means none) | `issues/<n>/parent` |
| Sub-issues, in list order | `issues/<n>/sub_issues` |
| Blockers | `issues/<n>/dependencies/blocked_by` |
| Linked or cross-referenced PRs | `issues/<n>/timeline` (`cross-referenced` events), and `pulls?state=open` matched on head branch |
| Open PRs touching a file | `pulls?state=open`, then `pulls/<p>/files` |
| Every open issue, for an area (pull requests are in the list too: skip rows with `pull_request`) | `issues?state=open&per_page=100`, every page |
| Issues holding a word or phrase | `-X GET search/issues -f q='repo:<owner>/<repo> is:issue is:open "<words>"'` |

## Writes

- **Create an issue:** `POST issues -f title=… -F body=@<file> -f 'labels[]=<label>'`, with `ready-for-agent` only for a PRD parent the maintainer approved, and `agent:tracking` for a tracking issue; anything else is filed `needs-triage` with its category. The new number is `.number` in the response.
- **Attach a sub-issue, add a blocked-by edge, move a sub-issue:** the three commands in `issue-tracker.md`'s *Native relations*. All three take the issue's database id (`.id`), never its number: the trap is described there.
- **Refresh a tracking issue:** `PATCH issues/<t> -F body=@<file>`, the file made from the body read just before.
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
