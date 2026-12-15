---
name: sweep-follow-ups
description: "Sweep the open follow-up issues for the maintainer: check every finding they hold against the fetched tip of main, open a sweep-record issue holding the proposal, and on the maintainer's word close what is fixed, obsolete or not worth fixing, file the batchable findings as ready briefs, and comment on what stays open."
disable-model-invocation: true
---

# Sweep follow-ups

The loop files a follow-up issue for each merged pull request's minor and out-of-scope findings, and nothing schedules them. A sweep checks every finding against `main`, proposes where each one goes, and carries out only what the maintainer approves. The maintainer starts it with `/sweep-follow-ups`; nothing else does.

Words, used throughout:

- **Follow-up issue:** an open issue labelled `pr-follow-up`, or titled *Minor findings from #…*. A *Minor findings* issue holds several findings; an out-of-scope stub holds one.
- **Finding:** one problem a follow-up issue records (the loop's `GLOSSARY.md`: *Minor finding*, *Follow-up*). Say "finding", never "item".
- **Verdict:** what the check rules on one finding: fixed, obsolete, still real, needs a person, or not worth fixing.
- **Batch:** batchable findings of one kind and one area, filed as one `ready-for-agent` brief.
- **Area:** the files a reviewer would read together, usually one top-level folder or a part the repository's `CLAUDE.md`, `AGENTS.md` or `GLOSSARY.md` names. Derive areas from the paths of the findings you batch; name none in advance.
- **Sweep record:** a new issue this sweep opens, titled *Follow-up sweep, <date>, at <sha>*: its body is the proposal, its comments the decisions.
- **Marker:** `<!-- sweep-follow-ups: <sha> -->`, carried by every write, with the SHA the sweep checked at.

## Rules it reads, not carries

Read these at run time; where they differ from this skill, they win.

- `<owner>/<repo>` from `git remote -v`, and the repository's `CLAUDE.md` or `AGENTS.md` for how to ask the maintainer.
- `docs/agents/issue-tracker.md`: the brief shape, the *Where things are* format, the overlap check (*Before a brief*), and how to read, comment and close.
- `docs/agents/triage-labels.md`: the labels.
- `PROTECTED_ROOTS` in the loop's `shared/protected-paths.ts`: the paths whose change needs `agent:allow-protected`. In another repository, read it at the release its callers pin on the fetched default branch (`gh api 'repos/jeffwlawson/agent-workflows/contents/shared/protected-paths.ts?ref=v<tag>' -H 'Accept: application/vnd.github.raw'`).
- The brief shape is upstream `triage`'s `AGENT-BRIEF.md`, installed beside this skill. Where GraphQL is refused, use the REST routes in [to-queue's github.md](../to-queue/references/github.md).

## Steps

1. **Opening line.** List the follow-up issues, titles and labels only, and `git fetch origin main`; write down the fetched SHA. Ask one question with the counts, and nothing else:

   > 8 open follow-up issues (about 14 findings) to check against `main` at 71751b3. When the check is done I'll open a new issue, the sweep record, holding the proposal, and change nothing else until you reply. Go?

   Check nothing and write nothing before that yes.
2. **Check every finding** at the fetched SHA, by [references/checking.md](references/checking.md): read-only, through `git grep` and `git show` at that SHA (no worktree, nothing in the maintainer's checkout), the concept search before "fixed", the last marked comment first, and one verdict each with its evidence. Read-only subagents may check; you re-read the evidence of every verdict that closes an issue.
3. **Group** the batchable findings into batches: one kind and one area each, no file in two batches, and findings under a protected root in a batch of their own that names `agent:allow-protected`. There is no count cap.
4. **Open the sweep record** by [references/proposal.md](references/proposal.md): one heading per finding with its verdict, proof and exact fix, how the previous sweep's batches went, and the candidate rules. It is the only write before the maintainer's second yes, and it touches no other issue. An earlier sweep record still open is named in it as to be closed as superseded.
5. **The summary in the session**, numbered 1 to N straight through, in the shape [references/proposal.md](references/proposal.md) gives, ending in *Reply "yes", "yes except 2, 5", or change a line by its number.* Then stop and wait.
6. **On the maintainer's yes**, write in the order [references/writes.md](references/writes.md) gives, so no issue is ever closed pointing at a brief that does not exist yet: the batch briefs, then the closes, then the keep-open comments.
7. **Close the sweep record** with a decisions comment: what was approved, what the maintainer changed, and a link to every write. On a "no", close it as *not planned* with one line.

## What it never does

- Writes anything before the first yes, or anything but the sweep record before the second.
- Adds an `agent:*` label. `agent:implement` and every other trigger stay the maintainer's; `agent:allow-protected` is named in a brief's text, not added.
- Edits an issue body, `CODING_STANDARDS.md` or `REVIEW.md`. A rule broken across follow-ups from different pull requests is a **candidate rule** in the summary, with a suggestion to run `/retro` on those sources.
- Claims fixed without having read the current code at the fetched SHA.
- Writes to `.out-of-scope/`: a finding is not a rejected request.

## Stop and ask the maintainer

A finding whose fix needs a decision is a verdict (*still real*, non-trivial, or *needs a person*), not a question mid-sweep: the summary carries it. Ask mid-sweep only when the sweep cannot go on (the fetch fails, a write is refused), in the shape the repository's `CLAUDE.md` or `AGENTS.md` gives (*Asking me to decide*): the stake, the question, one recommendation with one reason.
