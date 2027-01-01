# Verify: the findings in follow-up issues

The loop files a follow-up issue for each merged pull request's minor and out-of-scope findings, and nothing schedules them. Whenever the set holds one, check every finding in it against `main` here, during *Check*; its verdicts go into the one proposal (plan.md), and its writes wait for the yes.

Words:

- **Follow-up issue:** an open issue labelled `pr-follow-up`, or titled *Minor findings from #…*. A *Minor findings* issue holds several findings; an out-of-scope stub holds one.
- **Finding:** one problem a follow-up issue records (the loop's `GLOSSARY.md`: *Minor finding*, *Follow-up*). Say "finding", never "item".
- **Verdict:** what the check rules on one finding: fixed, obsolete, still real, needs a person, or not worth fixing.
- **Batch:** batchable findings of one kind and one area, filed as one `ready-for-agent` brief.
- **Marker:** `<!-- work-verify: <sha> -->`, carried by every write this file makes, with the SHA the check read at. A comment from before the merge into `work` carries `<!-- sweep-follow-ups: <sha> -->`; read it the same way.

Also read `PROTECTED_ROOTS` in the loop's `shared/protected-paths.ts`, at the release the callers pin: the paths whose change needs `agent:allow-protected`. Read with it, where this session has not yet (SKILL.md, *Loop docs, on demand*): the loop's `GLOSSARY.md` (`## Glossary`, for the words above), and `triage-labels.md`, for the labels a batch brief and a `wontfix` close carry (*Writes*). `issue-tracker.md` waits for *Writes*, whose step 1 names it.

## Check

Everything here reads; nothing writes. `git fetch origin main` once, and write down the fetched SHA, `<sha>` below.

1. **Collect.** Read each follow-up issue's body and comments. Split each into its findings, numbered within the issue (`#954 (1)`, `#954 (2)`), and keep that numbering through the proposal and the writes. **Read the last comment carrying a marker** on each issue: a past ruling is the starting point; re-check from it at `<sha>`, and note whether the verdict changed. An issue whose verdicts did not change gets no new comment.
2. **Read only at the fetched SHA**, never in the maintainer's checkout (their branch and uncommitted work are not the code being ruled on):

   ```bash
   git grep -n '<text or symbol>' <sha> -- <path or pathspec>
   git show <sha>:<path>                        # the file as it is there
   git log --oneline <old-sha>..<sha> -- <path> # what changed it since the finding
   ```

3. **Find the cited thing by its text or symbol, never by its line number**: a finding's `file:line` is from the reviewed head, and lines move. Where the text is gone, search by the concept before ruling: the domain word, the function's callers, the error message, the test's name. Code that moved is not code that was fixed. Read enough around a hit to rule on it.
4. **Rule on each finding** with one verdict and its evidence:

   | Verdict | It needs, as evidence |
   |---|---|
   | **fixed** | The current text, or `file:line` at `<sha>`, that shows the problem gone, and where you looked. Name the commit that fixed it where `git log` shows one. |
   | **obsolete** | What replaced the thing the finding was about, with its `file:line`. |
   | **still real** | The current location (`file:line` at `<sha>`), the kind (**text**: docs and comments; **code**: code and tests), and whether it is **batchable**. A still-real code finding cites its code path; the batch brief's test does the reproducing. |
   | **needs a person** | What for: a design call, a paid run, a question another issue owns (name it). |
   | **not worth fixing** | One line saying why. Closed `wontfix`. |

   **Batchable** only when you can write the exact fix: the text to change, word for word, or the bounded code change and the test that shows it. Anything needing a decision is still real, not batchable, and its issue stays open. **Fixed is never claimed without the current code read at `<sha>`.**

Read-only subagents may check findings in parallel: give each the SHA, the findings with their issue numbers, the commands and the table above, and ask for one verdict per finding with its evidence. A subagent's "fixed" is a lead: before the proposal, re-read with `git show <sha>:<path>` the evidence of every verdict that would close an issue, and correct any you cannot see yourself.

**Candidate rules.** Findings from follow-ups of **different** pull requests that break the same rule, going by the basis each review finding names: two or more is a candidate rule. List it in the proposal with its source issues, and suggest `/retro` on them. Edit no standards file.

Done when every finding has one verdict with its evidence, and every closing verdict is re-read by you.

## Batches

- **One kind and one area** per batch: text or code; the files a reviewer would read together, derived from the batchable findings' paths. There is no count cap.
- **No file in two batches**, so two briefs never collide in one file. Where two areas share a file, merge them or move the finding.
- **Protected findings stand apart.** A finding whose file is under a root in `PROTECTED_ROOTS` goes in a batch of its own, whose brief names `agent:allow-protected` in its text: its implement run touches a protected path, and the maintainer adds that label with the trigger. A text fix held behind a workflow-file comment waits on that label for nothing (#943: 24 text fixes held behind six workflow-file comments).

Done when every batchable finding is in exactly one batch.

## The proposal

Inside plan.md's proposal, numbered 1 to N straight through, one line per entry, under headings written out in full; leave out a heading with nothing under it. The proof goes beside each closing line, as `file:line` at `<sha>`.

```
Follow-ups · main at 71751b3 · 8 issues, 14 findings

Close: already fixed or obsolete
  1  #899  fixed: filePath fields are scanned (shared/handover.ts:88)
  2  #513  obsolete: drift now guarded by tests/review-history.test.ts
File as batch briefs (closes the source issues)
  3  Docs and comments, 6 findings, from #954 (1–3), #656 (4)
  4  Workflow files, 2 findings, from #954 (4); needs agent:allow-protected
Close as won't fix
  5  #580  <one-line reason>
Keep open, with a comment
  6  #852  non-trivial: the hold's read failure needs a design call
  7  #723  needs a person: one paid eval run
No change since the last check: #79, #342
Candidate rules: <rule>, from #954 and #656; run /retro with them as sources
```

An issue whose findings go different ways appears under each heading its findings reach, and under *Keep open* for itself. The maintainer may answer "yes", "yes except 2, 5", or change a line by its number. Done when the proposal carries every finding's line.

## Writes

Only what the maintainer approved, as changed by their reply. Every write starts with `> *This was generated by AI while checking follow-up issues.*` and carries the marker. Post a comment before its close, never `gh issue close --comment`. In this order, so no issue is ever closed pointing at a brief that does not exist yet:

1. **Each batch brief.** Run `issue-tracker.md`'s overlap check (*Before a brief*) first, reading it at the pinned tag where this session has not yet, and record its one line in the brief. Write it in the brief shape (`triage`'s `AGENT-BRIEF.md`), with acceptance criteria as behaviour, the exact fix for each finding, its source issues, and a *Where things are* part read at `<sha>`. A protected batch says in its text that it needs `agent:allow-protected`. File it with `ready-for-agent` and its category label, and nothing else.
2. **Each source issue that closes**, only when **every** finding in it is fixed, obsolete, batched or not worth fixing. A comment, then the close: batched, a link to its brief; fixed or obsolete, its proof (`file:line` at `<sha>` and the text); not worth fixing, its reason, and the `wontfix` label.
3. **Each issue that stays open**: one comment, in the shape below; on an issue a past check already commented on, only where a verdict changed. Issue bodies are never edited, and nothing goes to `.out-of-scope/`: a finding is not a rejected request.

```markdown
> *This was generated by AI while checking follow-up issues.*

**What the check established** (at `main` <sha>)
- (1) <title>: batched into #<brief>.
- (2) <title>: still real at `<file:line>`; non-trivial: <why>.

**What it needs**
- (2) <the decision, the paid run, or the issue it waits on>.

<!-- work-verify: <sha> -->
```

Done when every approved write is read back, and the session lists each one with its link.
