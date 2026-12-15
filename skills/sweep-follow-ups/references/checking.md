# Checking the findings

Everything here reads; nothing writes. Work at the SHA the opening line fetched, `<sha>` below.

## Collect

- The follow-up issues: open, labelled `pr-follow-up`, or titled *Minor findings from #…* (the label may be missing on an old one). Read each body and its comments (`issue-tracker.md`'s *Read an issue*, or the REST pair where GraphQL is refused).
- Split each issue into its findings: a *Minor findings* issue lists several, each with a title, a location, a severity and a body; a stub holds one. Number them within the issue (`#954 (1)`, `#954 (2)`) and keep that numbering through the record and the summary.
- **Read the last comment carrying the marker** `<!-- sweep-follow-ups: <old-sha> -->` on each issue. A past sweep's ruling is the starting point: re-check from it, at `<sha>`, and note whether the verdict changed. An issue whose verdicts did not change gets no new comment; the summary lists it under *No change since the last sweep*.
- **The previous sweep record:** the newest issue, open or closed, titled *Follow-up sweep, …*
  (`gh issue list --state all --search '"Follow-up sweep" in:title'`). Its batches feed the
  record's *previous sweep's batches*; if it is still open, this sweep closes it as superseded.

## Read only at the fetched SHA

```bash
git fetch origin main                       # once, in the opening line
git grep -n '<text or symbol>' <sha> -- <path or pathspec>
git show <sha>:<path>                        # the file as it is there
git log --oneline <old-sha>..<sha> -- <path> # what changed it since the finding
```

No worktree, no checkout, no edit to the maintainer's working tree: their branch and their uncommitted work are not the code being ruled on.

## Find the cited thing

- **By its text or symbol, never by its line number.** A finding's `file:line` is from the reviewed head, and lines move.
- **Where the text is gone, search by the concept before ruling.** Grep for the domain word, the function's callers, the error message, the test's name. Code that moved is not code that was fixed: a check renamed into another module still has the bug.
- Read enough around a hit to rule on it: the function, the paragraph, the test.

## The five verdicts

| Verdict | It needs, as evidence |
|---|---|
| **fixed** | The current text, or `file:line` at `<sha>`, that shows the problem gone, and where the sweep looked. Name the commit that fixed it where `git log` shows one. |
| **obsolete** | What replaced the thing the finding was about, with its `file:line`. |
| **still real** | The current location (`file:line` at `<sha>`), the kind (**text**: docs and comments; **code**: code and tests), and whether it is **batchable**. A still-real code finding cites its code path; the batch brief's test does the reproducing, not the sweep. |
| **needs a person** | What for: a design call, a paid run, a question another issue owns (name it). |
| **not worth fixing** | One line saying why (the cost outweighs it; the code it is in is going away under #N). Closed `wontfix`. |

**Batchable** only when the sweep can write the exact fix: the text to change, word for word, or the bounded code change and the test that shows it. Anything needing a decision is non-trivial: still real, not batchable, and the issue stays open.

**Fixed is never claimed without the current code having been read** at `<sha>`. A subagent's "fixed" is a lead, not a verdict.

## Subagents

Read-only subagents may check findings in parallel. Give each the SHA, the findings with their issue numbers, the commands above, and the table above; ask for one verdict per finding with its evidence. Before the record, the main session re-reads the evidence of **every verdict that would close an issue** (fixed, obsolete, not worth fixing, and every finding of an issue that would close as batched) with `git show <sha>:<path>`, and corrects any it cannot see itself.

## Candidate rules

While checking, note findings from follow-ups of **different** pull requests that break the same rule, going by the basis each review finding names. Two or more is a candidate rule: list it in the summary with its source issues, and suggest `/retro` on them. The sweep edits no standards file itself.
