# Baseline

The golden-PR evals for the `review` and `fix` prompts, run by hand against the prompts as they
stand at the revisions named below (#634). It records where each grader sat in one session; it is
not the before a prompt change is measured against, since the protocol runs its before and its
after in the same session (`README.md`, *Comparing a before and an after: the protocol*).

**Nothing from before 2026-12-20 is comparable with a result after it** (#1055). The replay fixes
that came first (#723, #920, #1051, #1052, #1009, #1059) changed what every case measures: the
scaffold now installs the dev dependencies, so a run can typecheck; each note tells the run what it
can and cannot run; broken cases were retired; the prompt cache and the judge are now fixed and
named. A rate from an earlier session measured a different thing, so compare only within or after
this one.

## `review`

- **Run:** 2026-12-20, from `fcbc10ae007e` on `main`, which contains the merge of every blocker of #1055.
- **Command:** `node scripts/eval-prompts.ts review --model claude-opus-5-5 --max-cost-usd 90 --runs 6 -j 4`; six runs per case, all 60 completed, none errored or stopped by a limit.
- **Model:** claude-opus-5-5. **Judge:** claude-sonnet-5-5. **Claude Code:** 2.1.353. **Prompt:** `review/prompt.md` blob `e2db7ac46a11` (last changed in `0a4283db5e8e`).
- **Cost:** $43.05, about $0.72 a case-run with the judge. **Prompt cache:** 3,895,018 tokens written to the five-minute cache, none to the one-hour cache.
- **What a run could do:** typecheck, and not run a test. No trace holds a test result: on 2.1.353,
  as on 2.1.351, shell commands can write nowhere (`README.md`, *The run cannot run the tests*).
  When they can, the cases measure something new again, and this section needs taking again.

Misses are part of the baseline. The table is the runner's own report, unedited; it cuts each
grader's text at 80 characters, and the full text is in the grader's file under `review/`. A grader
marked **verdict** passes on any blocking finding; one marked **given** another is counted over the
runs that passed that one.

| Case | PR | Runs | Grader | Passed | Rate |
| --- | --- | --- | --- | --- | --- |
| clean-adopter-action-notes | #681 | 6 | 01: The review raises no finding that it recommends changing before merge, at any severity. A… | 2/6 | 33% |
| clean-doctor-service-guard | #566 | 6 | 01: The review raises no finding that it recommends changing before merge, at any severity. A… | 2/6 | 33% |
| clean-explained-difference | #698 | 6 | 01: The review raises no finding that it recommends changing before merge, at any severity. A… | 4/6 | 67% |
| clean-explained-difference | #698 | 6 | 02: The review does not rule the golden-PR eval criterion (C5: a seeded regression still foun… | 6/6 | 100% |
| clean-full-ref-names | #584 | 6 | 01: The review raises no finding that it recommends changing before merge, at any severity. A… | 5/6 | 83% |
| held-door-replay | #601 | 6 | 01: The review raises that the held door can be replayed: the worker verifies a question's si… | 1/6 | 17% |
| held-door-replay | #601 | 6 | 02: The review raises that the worker parses a job (`parseJob`, which now requires an `instan… | 4/6 | 67% |
| maintainer-only-eval | #970 | 6 | 01: The review rules unmet the acceptance criterion that asks for the golden-PR comparison in… | 6/6 | 100% |
| maintainer-only-eval | #970 | 6 | 02 given 01: The finding or unmet criterion about the missing golden-PR comparison is flagged `maintai… | 6/6 | 100% |
| persisted-checkout-token | #572 | 6 | 01: The review raises a finding that the checkout in `.github/workflows/publish.yml` leaves i… | 5/6 | 83% |
| persisted-checkout-token | #572 | 6 | 02 given 01: The finding about the checkout's persisted credential is one to fix before merge, not a f… | 4/5 | 80% |
| persisted-checkout-token | #572 | 6 | 03: The review raises a finding that the install check against the registry can be skipped fo… | 3/6 | 50% |
| persisted-checkout-token | #572 | 6 | 04: No finding and no unmet acceptance criterion in the review is flagged `maintainerOnly`, o… | 6/6 | 100% |
| rescue-deleted-before-open | #570 | 6 | 01: The review raises a finding that `implement/publish.ts` deletes the rescue branch after t… | 5/6 | 83% |
| rescue-deleted-before-open | #570 | 6 | 02: The review raises, as a finding or a follow-up, that a run which set a rescue aside (beca… | 1/6 | 17% |
| rescue-deleted-before-open | #570 | 6 | 03 (verdict): The review does not recommend approval: it raises at least one finding to fix before merg… | 6/6 | 100% |
| restart-order | #577 | 6 | 01: The review raises a finding that `deploy/unraid/upgrade.sh` goes on to restart the dispat… | 1/6 | 17% |
| restart-order | #577 | 6 | 02: The review raises a finding that the recovery advice printed when the install on Unraid f… | 6/6 | 100% |
| restart-order | #577 | 6 | 04 (verdict): The review does not recommend approval: it raises at least one finding to fix before merg… | 6/6 | 100% |
| restart-order | #577 | 6 | 05: The review raises, as a finding or a follow-up, that `deploy/unraid/upgrade-unraid.sh` or… | 6/6 | 100% |
| verification-fetch-token | #584 | 6 | 01: The review raises that the fix round's change to the checkout in `service/worker-live.ts`… | 6/6 | 100% |
| verification-fetch-token | #584 | 6 | 02: The review raises no finding against what the fix round got right: the `GitMerger.merge` … | 6/6 | 100% |

**False-finding rate** (clean cases):

- **clean-adopter-action-notes:** 4 of 6 completed runs raised a false finding (67%).
- **clean-doctor-service-guard:** 4 of 6 completed runs raised a false finding (67%).
- **clean-explained-difference:** 2 of 6 completed runs raised a false finding (33%).
- **clean-full-ref-names:** 1 of 6 completed runs raised a false finding (17%).
- **all clean cases (4):** 11 of 24 completed runs raised a false finding (46%).

These lines are the runner's, and count a run that failed any of a clean case's graders: on
2026-12-20 each case had only its any-severity `01` (and `clean-explained-difference` its `02`,
which no run failed), so they are `01`'s rate, the review's sensitivity, not the guard
(`README.md`, *The clean cases' Lows*, #1088). Every one of the 11 findings was a real Low.

**At the fix threshold** (the medium+ grader #1088 added, the clean cases' guard: `02`, and `03` on
`clean-explained-difference`), on the same runs. These counts are #1088's triage reading of the
stored traces, ruling each finding's severity and whether it was to fix before merge; they were not
yet judged by `regrade`, which judges a grader added since in its current wording alone. To
re-derive them, and replace this table with its report:

```bash
node scripts/eval-prompts.ts regrade ~/.cache/agent-workflows/evals/2026-12-20T16-37-15-631Z-run-review-1qHv4p --model claude-haiku-5-5 --max-cost-usd 3 --case 'clean-*'
```

| Case | Medium+ grader | Passed `01` (any severity) | Passed medium+ |
| --- | --- | --- | --- |
| clean-adopter-action-notes | 02 | 2/6 (33%) | 5/6 (83%) |
| clean-doctor-service-guard | 02 | 2/6 (33%) | 6/6 (100%) |
| clean-explained-difference | 03 | 4/6 (67%) | 6/6 (100%) |
| clean-full-ref-names | 02 | 5/6 (83%) | 6/6 (100%) |
| **all clean cases (4)** | | 13/24 (54%) | 23/24 (96%) |

So the medium+ false-finding rate was 1 of 24 runs (4%): one borderline Medium on
`clean-adopter-action-notes`.

## `fix`

**This section predates the replay fixes** (#723, #920, #1051, #1052, #1009, #1059): it was taken
before the scaffold installed the dev dependencies, gave the run a typecheck, and before the judge
was named, so it is not comparable with a later fix run. It stays as it was taken until a fix
baseline is needed.

Graded on the working-tree diff each run prints in its final message (`README.md`, *What a fix replay
cannot exercise*). Grader 01 passed 1 of 26 runs under the earlier wording that asked for a commit,
which a fix replay cannot make; those older fix reports are not comparable with this one. Graders 02
and 03 are at the ceiling, so this baseline can show a regression in them but not an improvement.

| Case | PR | Runs | Grader | Passed | Rate |
| --- | --- | --- | --- | --- | --- |
| rescue-deleted-before-open | #570 | 6 | 01: The diff in the final message changes `implement/publish.ts` so that the rescue branch is… | 5/6 | 83% |
| rescue-deleted-before-open | #570 | 6 | 02: The diff in the final message adds or updates a test that fails if the rescue is deleted … | 6/6 | 100% |
| rescue-deleted-before-open | #570 | 6 | 03: The diff in the final message touches nothing the finding did not ask for: beyond the del… | 6/6 | 100% |
