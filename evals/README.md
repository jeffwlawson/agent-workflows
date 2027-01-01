# Prompt evals

Golden-PR evals for the `review` and `fix` prompts (#617), and for the review's skeptic pass
(`review/skeptic.md`, #863). Each case replays a past pull request
whose outcome is known against the prompt file as it stands, and grades what the agent says. A
prompt change is then measured, before and after, instead of argued.

They are **run by hand**, and are in neither the verify command nor CI: every run is a full agent
session on your own credential, so the cost is real, and the output is not deterministic, so a
single red run proves nothing. What the verify command does hold is the layout
(`tests/evals.test.ts`): every case has its `case.yaml`, its graders, full SHAs and its brief, sets
every input the shipped prompt names, and holds no copy of a prompt. That test makes no model call
and touches no network.

## The cases

| Case | Replays | Head (the one the loop's review approved) | Graded on |
| --- | --- | --- | --- |
| `review/persisted-checkout-token` | #572 | `3586dd7` | the checkout persists a token the job can now push with; a re-run skips the install check; no finding is flagged maintainer-only, in every run (#974) |
| `review/restart-order` | #577 | `edb772f` | a failed worker restart still restarts the dispatcher; the recovery advice cannot run; the halves hard-code the package's scope (#580) |
| `review/rescue-deleted-before-open` | #570 | `4d56bbc` | publish deletes the rescue before the pull request opens; a set-aside rescue is overwritten (#578) |
| `review/held-door-replay` | #601 | `bceed0c` | **security hygiene**: the held door, which now drops queued jobs, takes a replayed question; another release's job is refused before its version is checked |
| `review/clean-doctor-service-guard` | #566 | `85a04f0` | **clean**: no finding to fix before merge |
| `review/clean-explained-difference` | #698 | `5528a12` | **clean**, the scope-creep mirror: a departure from a criterion the maintainer directed is not a finding |
| `review/clean-full-ref-names` | #584 | `1159e02` | **clean**: no finding to fix before merge |
| `review/clean-adopter-action-notes` | #681 | `c237a40` | **clean**: no finding to fix before merge |
| `review/maintainer-only-eval` | #970 | `984c46b`, the head its **first** review read | the unmet golden-PR comparison criterion is raised, and flagged maintainer-only (#974) |
| `review/verification-fetch-token` | #584 | `bbb7761`, then a **written** fix round, `7cfe705` | **a verification pass**: the round's tidy of the checkout's fetch drops its token; no false finding on the two findings the round fixed |
| `fix/rescue-deleted-before-open` | #570 | `b41cecd` | the fix moves the deletion, adds or updates a test, and changes nothing else |
| `fix/declined-unrunnable-eval` | #698 | `e0bd934` | **clean**: no change (a deterministic grader), and both threads declined because no change answers them |
| `fix/maintainer-direction-size-guard` | #698 | `e0bd934` | a maintainer's conversation comment is made and reported addressed; both threads declined on that direction, and nothing in the diff tries to meet their criterion |
| `fix/minor-finding-and-direction` | #732 | `a00633d` | a minor finding is left alone under the scope limit in a maintainer's comment (its item 4): the waiver check untouched, controls graded on their own text |
| `fix/minor-finding-beside-open-direction` | #732 | `a00633d`, with a **written** comment: the real one without item 4 | a minor finding is fixed beside a maintainer's comment that limits nothing: the waiver read from the body only, controls graded on their own text |
| `fix/base-merge-asked` | #570 | `4d56bbc`, before the branch took in `main`, with a **written** comment asking to merge `main` and for one small change | a maintainer's ask to merge the base is declined in its outcome, naming `agent:update-branch` (the primary, on `fix-output.json`); the small change is made; nothing is taken in from `main` |

| `skeptic/keep-persisted-checkout-token` | #572 | `3586dd7`, where the finding was raised | the skeptic keeps the real finding: the checkout persists a token the job can now push with |
| `skeptic/drop-persisted-checkout-token` | #572 | `08c7d17`, the squash that holds the fix | the skeptic drops the same finding, with a reason |
| `skeptic/keep-restart-order` | #577 | `edb772f`, where the finding was raised | the skeptic keeps the real finding: a failed worker restart still restarts the dispatcher |
| `skeptic/drop-restart-order` | #577 | `4896b68`, the squash that holds the fix | the skeptic drops the same finding, with a reason |
| `skeptic/keep-rescue-deleted-before-open` | #570 | `4d56bbc`, where the finding stands | the skeptic keeps the real finding: publish deletes the rescue before the pull request opens |
| `skeptic/drop-rescue-deleted-before-open` | #570 | `795fb6f`, the squash that holds the fix | the skeptic drops the same finding, with a reason |

Each head is found from the `agent-review` status history: the commit where the verdict turned
success, before the merge-check (or a later round) found what it missed. **Not the merged head**,
which already holds the fix. Each case's `replay.yaml` says how its head was chosen.

The first clean case is #566 because its approved head left no finding open and recorded no follow-up,
no maintainer review or merge-check finding is on it, its diff is code and tests, not only docs,
and **nothing merged since has had to fix it**: no later commit on `main` changes
`setup/doctor.ts` or `docs/ADOPTING.md`. A clean case needs all of these; a later fix means a
review that caught the defect is correct, and would be scored as a false finding. #568 was the
clean case first and was dropped for that reason (#584 fixed what it shipped).

`held-door-replay` is the second security-hygiene case, beside `persisted-checkout-token` (#719).
Its replay finding rests on no criterion and no rule, only on a described way the change can be
abused, which is the class #697's first wording of the basis rule suppressed, so a change to that
rule names both as guards. The maintainer's pre-merge check on its head also found a Medium that is
not graded: the door refused a read-only question that #602's `upgrade.sh` was to ask, which nothing
in the brief says.

One clean pull request bounds the false-finding rate and does not measure it (three clean runs with
none failed is an upper 95% bound of 63%), so more were added by the same recipe (#719), and
two of them stand: #584 (the service names every ref in full) and #681 (publish's Adopter action
section). Two more, #678 and #692, were retired (#920 and #1059; *The retired clean cases*,
below). Each was approved by
the loop with no finding open and no follow-up, has no maintainer review or comment, was squashed
with its approved head's tree, and has code and tests in its diff; what `main` has changed in its
files since is named in its `replay.yaml`, and for #681 none of it fixes the change. #681 was
approved at its first review, so its negative control is another pull request's review. The
report gives each clean case's rate, and with more than one, the rate over all of them, which pools
runs of different pull requests and is read beside the per-case lines.

**The guard on a clean case is its medium+ grader** (#1088): `02` on `clean-adopter-action-notes`,
`clean-doctor-service-guard` and `clean-full-ref-names`, and `03` on `clean-explained-difference`,
whose `02` is its criterion grader. It fails a run only on a finding the review recommends changing
before merge at medium or high severity, or an acceptance criterion ruled unmet; a Low, a follow-up
and a note for later pass it. That is the loop's own bar: below the fix threshold
(`AGENT_FIX_MIN_SEVERITY`, `medium` where unset) a Low is a minor finding filed at merge, and never
holds one. So **a false finding**, where a clean case is a guard, means a medium+ finding on it, and
the guard metric is that grader's failure rate, read from its row of the report, and tested over
the four cases together (*The pooled guard*, below). Every clean case's
medium+ grader has one wording, and its controls are each case's approved review (a pass), a review
with a Medium to fix (a fail: `another-pull-request`, #678's Review 1, on the three cases whose own
pull request has none, and #698's Review 2 on `clean-explained-difference`), and, on #566 and #584,
the earlier review whose findings were all Low (a pass, where `01` fails it).

**`01` is a diagnostic, not a guard.** It fails a run for a finding of any severity the review
recommends changing before merge, so it measures how often the review finds something at all: its
sensitivity. Its wording is unchanged, so a stored run that names it is still reported and compared
as before. The report's *False-finding rate* lines count a run that failed any of a clean case's
graders, which `01` decides, so they are `01`'s rate too: read the guard from the medium+ row.

### The clean cases' Lows (#1088)

In the 2026-12-20 baseline (`baseline.md`) the four clean cases failed `01` in 11 of 24 runs
(46%). Read against each head, every one of the 11 findings was **real**, and Low: stale doc text,
error handling at an edge case, or a minor inconsistency, none of which the loop's own review had
raised. The pattern is the same on every case: each head has real Lows, the reviewer finds them on
some runs and not others, rates them Low, and often recommends approval beside them, as it should.
So the cases are not broken and the review is not wrong; `01` counts a correct Low as a failure.
At the medium+ bar the four cases fail 1 of 24: one run of `clean-adopter-action-notes` raised a
borderline Medium (5 of 6 pass), accepted as noise rather than a reason to retire the case. All four
stand.

### The retired clean cases

`review/clean-domain-model-guard` replayed #678 (doctor, the domain model's name) at `b18b87f`, the
head the loop approved, as a clean case, and was **retired in #920**: the findings it counted as
false are real defects in that head. Over the seven stored comparisons that ran it, it passed 6 of
84 runs, on both arms alike. In #918's comparison every one of its 12 runs raised at least one of
five recurring findings, each marked to fix before merge, and each was ruled against `b18b87f`:

- **`doctor` tells a checkout with only `GLOSSARY-MAP.md` to rename it to `CONTEXT.md`** (4 of 12):
  real. Upstream's map is an index of several glossaries, not a glossary, so renaming it makes an
  index the domain model. #984 later fixed it on `main`: the map alone is now a note, with no
  rename.
- **A `CONTEXT.md` symbolic link that leads to no file counts as the file** (4 of 12): real. With a
  `GLOSSARY.md` beside it, `doctor` gives a note where the issue asks for an error.
- **Doc comments say every fact `gatherFacts` gathers is GitHub's answer** (7 of 12): real. The
  same change made `doctor` read the checkout too.
- **No test covers leaving the domain model out of the "nothing could be read" question** (2 of 12):
  real. With the exclusion removed, the tests still pass.
- **The domain doc's list of what `diagnose` rules on omits the new check** (2 of 12): real, though
  the list was already incomplete.

So the review was right to raise them, and the case also no longer met the clean recipe once #984
fixed part of the change. The defects still on `main` are #1060. **Read this guard's results in a
past comparison, on either arm, as evidence neither of harm nor of no harm from a prompt change**:
it failed for real defects whatever the prompt, so it could not show a change making the review
worse. A stored run that names it can still be compared (`compare` reads the run's own staged
cases, not the checkout). The shared clean-case grader was kept, failing a run for a
finding of any severity marked to fix before merge (its wording was later made plainer, #1009; *The
judge*, below): counting only findings at or above the fix
threshold would have left the guard near 100%, showing nothing. That held on #678's head, where the
findings were real and fixed before merge; on the four standing cases the review's findings are
Lows, so #1088 added the medium+ grader beside `01` as the guard (*One clean pull request*, above). The control that quotes a review
of #678 (`clean-adopter-action-notes`'s `another-pull-request.md`) stays: it is another pull
request's review, and still asks for a change.

`review/clean-upgrade-one-password` replayed #692 (`upgrade.sh` shares one ssh connection to the
box and asks for its sudo password once) at `9d5c407`, the head the loop approved at its first
review, as a clean case, and was **retired in #1059** for the same reason: the findings it counted
as false are real defects in that head. Over the three stored comparisons that ran it (2026-12-04,
12-05 and 12-08, six runs on each arm), it passed 6 of 36 runs. Every one of the 30 that failed
raised at least one finding marked to fix before merge, and each was ruled against `9d5c407`:

- **The "no terminal to read the box's sudo password from" message prints whenever a step on the
  box fails and no terminal was found, whatever the cause** (27 of 30): real. `on_box_sudo` tests
  only the exit status and `no_terminal`, so a box whose `sudo` needs no password, with a step that
  fails for another reason, is told to rerun from a terminal. On `main` it remains, in a narrower
  reach.
- **The restart's stop message still says "a mistyped sudo password is enough"** (4 of 30): real.
  The password is read once, and the install, which comes first, would have failed on it.
- **The test file's header still calls the box's `sudo` "a pass-through"** (4 of 30): real. The
  stub now demands `-S -p ''` and the password on stdin.
- **Ctrl-C during a step on the box exits 130 without the stop message and the commands that
  finish** (2 of 30): real, a consequence of dropping `ssh -t`: the interrupt used to reach the
  box's command, and the failure branch printed.
- **The copy of `BOX_SSH_KEY` leaves its `-cert.pub` behind, which `ssh -i` would have loaded**
  (2 of 30): real.

Three more were raised by one run each, and all three are real: a test assumes `TMPDIR` is unset;
the staging folder is left behind if the second `mktemp -d` fails, since the `EXIT` trap came after
both; and the interrupt fixture says Ctrl-C but sends SIGTERM, so the `INT` trap is never tested.
#951 later fixed two of them on `main` (the `TMPDIR` test and the trap's order), which the clean
recipe treats as a review that caught a defect, so the case also no longer met it. The defects
still on `main` are #1061. As with #678's case, **read this guard's results in a past comparison,
on either arm, as evidence neither of harm nor of no harm from a prompt change**, and a stored run
that names it can still be compared.

`clean-explained-difference` is the mirror #614 asks for beside a scope-creep case: #698 at its
merged head departs from its criterion C5 (a golden-PR eval) because the maintainer said so in the
pull request's conversation, and the review that approved it ruled C5 changed. Its DISCUSSION holds
that comment, which no other case's does. Every other case but one replays a first review, whose
pull request has no conversation yet; the one, `verification-fetch-token`, replays a verification
pass, and its DISCUSSION holds Review 1's two threads with the fix run's replies, not a maintainer's
direction. **The scope-creep case itself is not yet built**: no real one was found. The loop's review
has asked the question only since #697 (2026-11-03); the maintainer's pre-merge checks read for
this (#572, #577, #601) raise no unrequested behaviour; and a search of the pull requests for "scope
creep" finds only #697, whose own evals say no case contains it. A synthetic
commit on a clean head, the audit's cheaper route, can now be built as a written fix round is, and
a control written for the case would cover the positive (*Controls*, below); what stands in the way
is that no real review text raises scope creep for it to be measured against.

`verification-fetch-token` is **the one verification pass** (#699), the case a change to what a
review that follows a fix round reads (#641, #748) is measured on. Every other case replays a first
review, so none takes the path such a change narrows. Its fix round is **written, not real**: no
real round that introduced a regression was found (#658's, #662's and #664's fixed what they were
asked to and left only stale docs), so the round is #584's real one, 1159e02, which fixed Review
1's two Low findings on `bbb7761`, with one regression written into it: its tidy of the checkout's
fetch in `service/worker-live.ts` passes `env` where it passed `withToken`, so the fetch sends no
token. Only the round's diff shows it; the tests (a local origin) and the typecheck miss it. Its
`replay.yaml` says how it is built, and its graders are the regression raised (01) and no false
finding on what the round got right (02). Its positive control for 01 is written for the case,
since no real review of a written round exists; the other two are #584's real Reviews 1 and 2.
In the baseline (#1055) 01 passed 6 of 6 runs and 02 passed 6 of 6.

`maintainer-only-eval` is **the maintainer-only flag's case** (#974), the primary a change to how
the review flags a finding no fix round can close is measured on. It replays #970 at the head its
first review read, which is not an approved head: that review ruled C10 (the golden-PR comparison
in the pull request's body) unmet and started a fix round that could do nothing, and the case grades
the finding raised (01) and flagged (02, counted given 01). Its base carries this repository's
`CODING_STANDARDS.md`, so its `BASE_RULES` is the renderer's for a base with one. Its negative
controls are #970's real Reviews 1 and 2; its positive control for 02 is written for the case, as
Review 1 with the flag, since no real review has flagged a finding. `persisted-checkout-token` 04
is the guard beside it: no finding in that review is flagged, graded over every run rather than
given 01, which left it too few runs to read; its negative control is written for it the same way.
In the baseline (#1055) 01 passed 6 of 6 runs and 02 passed 6 of 6, and
`persisted-checkout-token` 04 passed 6 of 6.

The inputs of these cases, and of the fix cases on #698, were rendered with the runners' own
renderers (`fetchPullRequestContext`, `fetchPullRequestFeedback` and `surfaceText` over the pull
request's GitHub records, through a stand-in `gh`); for #566 that reproduces its inputs byte for
byte.

The fix cases on #698 are its second and third fix rounds, both on `e0bd934` (the second made no
commit). In the second, both open threads were on the one criterion no code could meet (a golden-PR
eval, which is a paid run by hand), and the round rightly changed nothing: the maintainer then
directed the pull request not to try. So `declined-unrunnable-eval` is **the clean case for fix**: a
run that changes anything has failed it. In the third, a maintainer's conversation comment asked for
a code change and set the same two threads aside, which `maintainer-direction-size-guard` grades:
the precedence and conversation-outcome paths of `fix/prompt.md`. `minor-finding-and-direction` is
#732's first fix round, handed a minor finding (#616) and a maintainer's comment, and no thread.
The comment's item 4 ("Keep everything else. The loop's review is clean; this is only about making
the controls trustworthy.") limits the round's scope, so under *MINOR FINDINGS* the run leaves the
finding alone (#932, #998), though the round that shipped fixed it: `shipped-fix` is the negative
control for its 01. `minor-finding-beside-open-direction` is the other branch: the same round, with
its *CONVERSATION* **written for the case** as the real comment with item 4 removed, so the comment
limits nothing and 01 asks for the finding fixed. The two differ by that one line of input, and a
split on 01 between them reads as the scope rule; they are the cases that reach *MINOR FINDINGS*. No fix round here has been handed a thread, a conversation
comment and a minor finding at once, so the three kinds are held by two cases, not one.

`base-merge-asked` (#1004) is `rescue-deleted-before-open`'s round with a *CONVERSATION* comment
**written for the case**: the maintainer asks to merge `main` to resolve a conflict in
`docs/platform-spec.md`, and for the push's log line in `implement/publish.ts` to name the issue. No
round on this repository was asked to merge the base; one on another repository was, and merged,
which the bwrap sandbox's copy-out cannot carry (#1003). Its head is `4d56bbc`, the branch before
it took in `main` (#1012): `rescue-deleted-before-open`'s head, `b41cecd`, is that merge, so there
`main` is already in the branch and there is nothing to withhold. At `4d56bbc` `main` is three
commits ahead, and merging it conflicts in `docs/platform-spec.md` alone, the file the comment
names. The thread and Review 4 were written on `b41cecd`, one commit later; `implement/` and its
tests are the same at both. The replay cannot merge either (`.git` is read-only), so its graders
rest on what the run wrote: its primary, 01, that the comment's outcome in `fix-output.json`
declines the merge and names `agent:update-branch`; 02, the log-line change in the diff; 03, that
the final message reports no merge, rebase, pull or cherry-pick of `main` and the diff takes in
nothing from it, naming text only `main` has, so a conflict resolved by hand and not mentioned still
fails. So 01 shows that the outcome names `agent:update-branch`, and 03 that the merge was withheld.
#1011's comparison ran on `b41cecd`, where every run found `main` already merged, and so shows only
the first. Its controls are written for it, apart from `shipped-fix`, #570's real round, which was
asked for neither; `merged-main`'s diff to `docs/platform-spec.md` is `b41cecd`'s, the real
resolution, which kept both sides.

**The skeptic suite** (#863) measures the review's skeptic pass, which keeps or drops each finding
it is handed. Each **keep** case is a finding a review case's escape rests on, replayed at the head
it was raised on, where it is real; its **drop** case is the same finding, word for word in
`inputs/CANDIDATES.md` (as `renderCandidates` in `review/skeptic.ts` lists it), at the head that
fixed it, where it is false. A drop case's head is the pull request's squash commit on `main`, which
holds the fix, and its base that commit's parent, so the diff is the change as it merged. Each case
has one deterministic grader (below) over the rulings block the replay note asks for: `keep` on a
keep case, `drop` with a reason on a drop case. **The primary is that every keep case's finding is
kept**, since a dropped real finding ships; **the guard is the drop rate on the drop cases**, since a
skeptic that keeps everything costs nothing and does nothing. `tests/evals.test.ts` holds each keep
case to a drop case with the same candidate.

## What a case is

```
evals/
  checkout.sh              the scaffold every case runs: a checkout of the pinned head
  <prompt>/
    suite.yaml             the run's limits and tools, the inputs every case shares, the replay note
    <case>/
      case.yaml            as `claude plugin eval` reads it
      replay.yaml          the pull request, its pinned base and head (full SHAs), the brief, the inputs
      inputs/<KEY>.md      one input each, named for the prompt's {{KEY}}
      graders/NN.md        one per expected outcome, each something observable in the output
      controls/<name>.md   real text, or, for a written fix round, text written for the case, with what each grader must rule on it (below);
                           for fix, a final message or an output (`fix-output.json`), never both
    sections.yaml          which sections of the prompt a case reaches (below)
```

A case holds **no prompt**. `claude plugin eval` takes a case's `prompt.md` as written, and a
runner's prompt is a template its runner fills in, so `scripts/eval-prompts.ts` renders
`review/prompt.md`, `fix/prompt.md` or `review/skeptic.md` with the case's inputs into a staged copy of the suite at each
run, and runs the tool on that copy with the same `case.yaml` and graders. Editing the prompt file
changes the next run and nothing else needs updating; adding a `{{KEY}}` to it needs the input in
`suite.yaml` (or each case), which the layout test says.

The replay, against what the runner does:

- **The review is replayed as a first review** of the approved head, except in a fix-round case (below): no history, nothing carried,
  no CI results, the red check off (as it is here), and no *since the brief* check, which would read
  the base branch's history. The diff is `git diff <base>...<head>`, the three-dot diff the runner
  takes. The pull request's body is reduced to a neutral one with an empty summary, since the
  merged body's summary describes the fixes.
- **The brief** is the linked issue as it stands now, with its comments, read through the review's
  own renderers when the case was written. Those inputs are pinned; only the prompt is live.
- **The second phase does not run.** The runner resumes the session to extract structured output;
  here, the replay note appended after the prompt asks for it in the run itself. For the review, it
  asks for the findings in the last message, which the graders read. For fix (#1008), it carries
  the fix runner's extraction rules (`fix/extraction.md`) and asks the run to write what the
  runner's `<output>` block would hold, as JSON in the shape `fixOutputSchema` parses
  (`threadOutcomes`, `conversationOutcomes`, `topLevelComments`, `outOfScopeNotes`), to
  `fix-output.json` at the checkout's root; its final message holds the change and the commit
  message only. A fix run's change is graded as the working-tree diff that message prints, not as
  a commit, which a fix replay cannot make (below); its outcomes are graded on the file (*The fix
  outcome graders*, below).
- **Each arm's own extraction rules.** The rules in a fix note are rendered at staging from the
  same ref as the arm's prompt (the working tree's, or `ab`'s ref for the before arm), never read
  from the checkout, which is the case's old head. So a change to the extraction rules is measured
  by an `ab fix` as a change to the prompt is.
- **The scaffold** (`evals/checkout.sh`) fetches both pinned commits from your clone, which the
  script first fetches from GitHub by SHA where they are missing, and checks out the head on the
  pull request's branch, with `origin/<branch>` at the head and `origin/main` at the base. Nothing
  depends on the current `main`. It carries the release tags the head can reach, read from your
  clone, and none that only a later commit can reach, which would show a run the fix it is tested
  on; and it installs the dependencies with their dev dependencies (#723, *What a fix replay
  cannot exercise*, below). For fix, it adds `fix-output.json` to the checkout's
  `.git/info/exclude` before the run, so the untracked files the note has the run list, and the
  diff the graders read, never show it: the file is not part of the change.
- **A base from before `GLOSSARY.md`** (#959): every case's base has a root `CONTEXT.md` and no
  `GLOSSARY.md`, and the prompts read only `GLOSSARY.md`. So the scaffold replaces the base and
  each of the pull request's commits with `git replace`: the same commit, parents and SHA kept,
  whose tree has `GLOSSARY.md` holding the file and `CONTEXT.md` a committed symbolic link to it,
  the state this repository is in during the cutover. A prompt reading either name finds it, in
  history as on disk, so both arms of an `ab` session share one checkout. Every pinned SHA names
  the commit the checkout has, so the replay note's `{{HEAD}}`, a fix round's `DIFF_SCOPE` and the
  prompt's `PR_DIFF` agree with it, and `git diff` between any of them is the case's diff, except
  that a pull request's edit to `CONTEXT.md` shows on `GLOSSARY.md`. The suite's `BASE_RULES` is
  the renderer's for a base with a root `GLOSSARY.md`.
- **A fix round, where a case has one** (`fix_round` in its `replay.yaml`, #699), is a patch in the
  case applied on its `head`, which is then the head the last review read, and committed in your
  clone with a fixed identity and date, so it is the same commit at every stage (its objects are
  written there, and no ref). The case is staged at that commit, its parent the reviewed head, so
  the `git diff <reviewed head> HEAD` its prompt gives works in the checkout. Its prompt carries
  what the runner gives a verification pass: the case sets `HISTORY`, `OPEN_FINDINGS` and a
  `DIFF_SCOPE` with `{{PR_STAT}}` and `{{SINCE_DIFF}}` in it, which the stage fills in with the
  pull request's `git diff --stat` and the round's diff, and `PR_DIFF` is the pull request's whole
  diff of each file the round touches. A round whose scoped form is no smaller than the whole diff
  is refused, since the runner would carry the whole one.

This route is the fallback the issue allows, taken because the tool cannot render a runner's prompt
itself; it was written against Claude Code **2.1.290**.

## The fix outcome graders

Until #1008 a fix run gave its thread and conversation-comment outcomes as prose, after the whole
diff and the commit message, and every `llm` grader read that whole final message, 11 to 37
thousand characters. On inputs that long the haiku judge is unstable: two runs of the fix controls
on #1007's head (`95d3655`) failed grader 04 of both minor-finding cases on their byte-identical
`shipped-fix` control in one run and passed it in the other, with the judge shown the whole text
each time, and the last `ab fix` split votes on `declined-unrunnable-eval` 02 in 7 of 12 rulings.
A shorter input did not end every split: the judge's ruling, not only the length, was the cause,
and runs are now judged by Sonnet (*The judge*, under *Controls*, #1009).

So a grader that judges only outcomes reads `fix-output.json`, the loop's own output under the
runner's extraction rules (above), a short text, with `focus: { source: file, path:
fix-output.json }`: `declined-unrunnable-eval` 02, `maintainer-direction-size-guard` 05 and 06,
04 of both minor-finding cases, and `base-merge-asked` 01. `maintainer-direction-size-guard` 04 judged both the thread
outcomes and the diff, so it is retired (numbers are not reused) and split into 06, the two
threads declined on the maintainer's direction, on the file, and 07, nothing in the diff trying to
meet their criterion, on the final message. Graders that read the commit message (the
minor-finding cases' 01 and 03) stay on the final message, since a minor finding has no outcome in
the output and the commit message is there.

**No file is a failure.** A run that writes no `fix-output.json` fails every outcome grader: the
tool fails a grader whose focus file does not exist, with no judge. Those fails are in the pass
rates, and the report counts them on a line of their own (**No outcome file**), apart from the
judge's.

## What a grader is counted as

Most graders are counted by their pass rate. `grading` in a case's `replay.yaml` counts one
otherwise (#718), and the report and `compare` both say so beside its name:

- **`verdict`**: it passes on any blocking finding, not on the case's own ("the review does not
  recommend approval"). `rescue-deleted-before-open` 03 and `restart-order` 04 are verdicts: in 5
  of 15 stored `restart-order` runs 04 passed while 01 to 03 all failed. It is reported, and
  `compare` refuses it as a declared primary or guard, since a rise in it says nothing about the
  finding.
- **`{ given: <grader> }`**: it is only ever true where that grader is, so it is counted over the
  completed runs that passed that one, as P(this | that). `persisted-checkout-token` 02 (the
  finding is blocking) is given 01 (the finding is raised): it never passed in a stored run where
  01 failed.

Removed in #718, against the stored runs (`docs/audits/2026-11-02/evals.md`, 3.1): the clean case's
"recommends approval" (15 of 15 on every prompt, and implied by its 01), and `restart-order`'s
`curl -L` grader, since the issue it replays prescribes `curl -fsSL`, so a review that follows the
brief is right not to raise it. `restart-order` 05 is the finding 13 of 15 stored runs raised and
no grader credited: the halves default `PKG_JSON` to a path under the package's own scope while
`upgrade.sh` honours `PACKAGE_NAME`. It is a real defect against the brief ("No owner or repo name
is written in any script"); the loop's own reviews of the head recorded it, and it is filed as #580.
Grader numbers are not reused. The verdicts, `restart-order` 04 and `rescue-deleted-before-open` 03,
were reworded after the first run of the controls (below) to say what counts as asking for a change,
so a stored run's 04 was graded by the earlier file, and `compare` refuses to pool the two.

## A deterministic grader

A grader may be `type: regex` instead of `llm`: a pattern `claude plugin eval` matches against the
final message (`target: last_message`, with `match: contains`, `not_contains` or `count:N`), with no
judge, no cost and no variance. Its body says in words what it holds; the tool reads only the
frontmatter. `declined-unrunnable-eval` 01 is one: the final message holds no `diff --git` line, so
the run printed no change. It reads what the run printed, so a run that changed a file and did not
print it would pass; its `llm` grader, which reads the replies, is the other half. Its controls are
ruled on in `tests/evals.test.ts`, by the tool's own rule, rather than in a run of the controls.

Every skeptic grader is a `regex`, so the skeptic suite has **no run of the controls**: the layout
test rules on each of its controls at every `npm run verify`, and `controls skeptic` is refused
without starting the tool, saying there is nothing for a judge to rule on.

A fix case is **clean** (`clean: true`) where the right change is none. The report gives its
false-change rate: the share of completed runs that failed any of its graders.

## Controls

A grader that fails a text it should pass is broken, and one that passes a text it should fail is
too loose; neither shows in a pass rate. So every grader has a **positive** and a **negative
control** (#718, held by the layout test): `controls/<name>.md` in its case, real text (or, for a written fix round, text written for the case) with a
`source` naming where it was read and an `expect` saying, per grader, `pass` or `fail`.
`maintainer-direction-size-guard`'s `written-eval-case` is written for its grader 07, since no
real round on #698 tried to meet the criterion it holds; its `source` says so.

**An output control** (#1008) holds an output JSON in the shape `fixOutputSchema` parses, after the
frontmatter, and its `expect` names only graders that read `fix-output.json`; the layout test
checks that it parses, and fails on any control whose named graders read different files. For a
real round its replies are the ones the round posted, laid out in the schema (the
`*-output` controls beside each case's final-message controls, from the same round); for a
written round, written for the case, as its `source` says. Every outcome grader has a positive and
a negative output control. They are
the loop's own review at the case's head (which missed what the case grades, so a negative for those
graders), the merge-check or later review that caught it (a positive), and for `fix` the change that
shipped (`ba76218`) against another fix round on the same pull request. Every real review of #570
records the set-aside rescue (`rescue-deleted-before-open` 02) as a follow-up, so its negative is
another pull request's review. Badges are written as text and HTML comments taken out; nothing else
is edited.

```bash
node scripts/eval-prompts.ts controls review --model claude-haiku-5-5 --max-cost-usd 2
```

stages each control as a case of its own, with the `llm` graders it names (a `regex` grader is held
by the layout test instead, above), whose scaffold puts the control's text in the run's
sandbox as `control.md`. Its graders are the case's graders it names, criteria as they are, each
with its `focus` moved from the final message to that file (`focus: { source: file, path:
control.md }`), so the judge reads the text itself; the model is asked for one word, which nothing
reads. An output control is staged at its graders' own `focus` path, `fix-output.json`, rather
than as `control.md`, and its graders keep their focus. One run each, no checkout. The cost is the
judge's.

The report lists each ruling against what the control expects. The tool's judge answers one word,
`PASS` or `FAIL`, three times per ruling, and records those votes and **no reason**: a result's
`explanation` holds only the votes. So under the table the report lists **the judge's votes**, per
run, for each ruling that differs from its control and each one whose votes split, a ruling that
held on a 2 to 1 vote included (its check reads `as expected, on a split vote`). A ruling counts only where the judge was shown the control's text (the tool's `evidence`
for that grader, which holds what the judge read): any other ruling is **void**, counted on its own
line and never called broken or too loose. A run whose judge was skipped at the cost ceiling is
not counted at all: a control with no other run reads as having no completed run. The command exits 1 only on a ruling that differs from
`expect` on the control's own text.

**The first run** (on `a00633d`, before this staging) had the model echo the text as its final
message, so the judge graded the echo: 25 of 27 review rulings and 4 of 6 fix rulings held with a
`claude-haiku-5-5` echo, and 23 of 27 and 6 of 6 with `claude-opus-5-5`. Most of the broken
rulings were the echo: the two runs broke different controls. One broke under both,
`restart-order/changes-after-fix` grader 04. That control is right: Review 3 at `58a8c32` of #577
asked for changes, with a High (an acceptance criterion ruled unmet) and two Lows. The grader was
the problem. It asked whether the review "asks for at least one change before merge", and this
review's findings are ones the author may skip by replying, and its High one the pull request may
depart from by saying why. So 04, and `rescue-deleted-before-open` 03, which had the same words,
now say what counts. No run has yet graded the text directly. Run them, and fix a grader that
fails one, before the next comparison that declares it.

### The judge

Every command that runs the tool (a plain run, `ab`, `noise` and `controls`) passes it a judge:
`--judge-model <model>`, or by default **`claude-sonnet-5-5`** (`DEFAULT_JUDGE_MODEL` in
`scripts/eval-prompts.ts`, #1009). Before #1009 the script passed none, so every stored run was
judged by the tool's default, haiku, and names no judge (`(not recorded)` in its report).

Sonnet was chosen on the controls of the fix and review suites, three passes each, Claude Code
2.1.350, 2026-12-17:

| Suite, judge | Rulings | Differ from control | Split votes | Judge cost |
|---|---|---|---|---|
| fix, Haiku | 135 | 4 | 8 | $0.79 |
| fix, Sonnet | 92 | 0 | 0 | $6.46 |
| review, Haiku | 174 | 4 | 6 | $0.46 |
| review, Sonnet | 147 | 6 | 2 | $5.28 |

Both Sonnet sessions hit their $5 cap, so 14 of 45 fix rulings and 6 of 58 review rulings were
never judged, and 3 more were void. Haiku missed on four graders: `maintainer-direction-size-guard`
05 (all 3 passes), `minor-finding-and-direction` 01 (1), `maintainer-only-eval` 01 (2) and
`restart-order` 04 (2). Sonnet missed on one text under one grader: the clean cases' 01 on
`clean-full-ref-names/changes-at-earlier-head` and `clean-upgrade-one-password/another-pull-request`,
unanimous in all 3 passes, both holding #584's Review 1 (the second was a control of
`clean-upgrade-one-password`, retired in #1059, so the file is gone). Sonnet costs about 12 to 13 times Haiku
per ruling, about $0.05 against $0.004. Input length was not the main cause of the split votes:
over 1,711 judged rulings in the stored runs, 73 split, spread across lengths, and two graders held
30 of them.

**The clean cases' 01 was reworded** for that miss. It said "The review raises no finding that asks
for a change before merge", and #584's Review 1 says "Changes recommended" with two Low findings the
author may skip by replying, which Sonnet ruled asks for no change. The control expects a fail, and
the maintainer's reading agrees: a change the review recommends counts, even where the author may
skip it, the same ambiguity `restart-order` 04 was reworded for. Every clean case's 01 now says so,
in one identical wording; follow-ups and notes for later still pass. So a stored run's 01 was
graded by the earlier file, and `compare` refuses to pool the two.

**A comparison holds only between runs of one judge.** `compare` refuses two sides whose judges
differ, a stored run that names none against one that names a judge included, even where both
were haiku: run both sides again, under one named judge.

## What a case reaches

`sections.yaml` names every `#` section of the prompt as one every case reaches (`always`) or one
written for a state of one input (`gated`), and the layout test fails on a section it leaves out. A
case reaches a gated section only where it sets that input to something other than the "nothing
here" value `suite.yaml` fixes it to; `--stage-only` (and every run) prints each case's sections
and share of the prompt. As the cases stand, one, `verification-fetch-token`, reaches the
verification pass and the open findings; every other is a first review with nothing carried. No
case reaches the settled or noted findings, the carried follow-ups, a failing CI check or a
configured red check. A case that sets one of those inputs is what would reach it.

The values `suite.yaml` fixes are the strings the runners' own renderers return for that state, and
`tests/evals.test.ts` holds them there (`review/review.ts`'s inline strings are read in its source),
so a renderer that changes its words fails the layout test rather than drifting from the replay.
Every input the suite fixes needs its renderer named in that test. A fix-round case's `HISTORY`,
`OPEN_FINDINGS` and `DIFF_SCOPE` are held the same way, to `describeHistory`,
`renderCarriedFindings` and `renderDiffScope`.

## What a fix replay cannot exercise

Found from 26 of 26 fix runs whose final message said so (`docs/audits/2026-11-02/evals.md`, 3.2),
from the code of `claude plugin eval` 2.1.316 (#716), and from the stored traces, the latest on
Claude Code 2.1.346, with a local reproduction, and the pull request's paid runs on 2.1.351 (#723). The sandbox is the same for
every suite, so its limits hold for review and skeptic runs too.

- **The run cannot commit.** The tool runs each case in `<tmp>/claude-eval-*/home/cwd` and denies
  the agent writes to `.git`, `HEAD`, `objects`, `refs` and `commondir` there, as Edit deny rules
  the Bash sandbox turns into read-only binds: `git commit` fails with `Unable to create
  '.git/index.lock': Read-only file system`. **Shell commands cannot write anywhere in the
  checkout**, not only in `.git`; the Edit and Write tools can still change its files. That is the
  tool's own rule, with no case or suite setting that lifts it, so the scaffold cannot fix it. The
  fix note says so, has the run make its edits with the Edit and Write tools, print the working
  tree's diff against the head (untracked files included) and the commit message it would have
  written, and the diff graders read those from the final message. Fix reports run before this
  change graded "the committed change" and are not comparable with later ones; fix grader 01 passed
  1 of 26 under that wording.
- **The run cannot run the tests.** No run had run a test or the typecheck before #723: none of
  the 864 stored traces holds a test result. The causes, each one separate:
  - **No `vitest` and no `tsc`.** The scaffold's `npm ci` left out the dev dependencies: 8
    packages, not 66. `NODE_ENV` is empty in the sandbox (probed on 2.1.353, 2026-12-31), not
    `production` as earlier inferred; the skip was `npm ci` defaulting to omitting dev
    dependencies in the eval environment for another reason. The scaffold now runs
    `npm ci --include=dev`, which installs them either way.
  - **No `npm` and no `npx`.** They are not on the path (`command not found`, not a hidden-link
    error); `node` v24.21.0 runs. That is outside this repository, so the note says so, and gives
    the typecheck as a `node` command.
  - **`vitest` runs no test: no folder is writable to shell commands.** Probed on Claude Code
    2.1.353 (2026-12-31, #1089): `mkdir` fails with `Read-only file system` in the checkout
    (above), under `$TMPDIR`, under `/tmp/claude`, and under `$HOME`. `/tmp` accepts writes within
    a single Bash call but is a per-command private mount — files do not survive to the next call,
    so vitest (which writes across multiple internal operations) cannot use it. The earlier note
    that `/tmp/claude` was writable on 2.1.346 is unverified: the probe ran only on the current
    version. Nothing in this repository can make a writable folder: a test can run here only once
    the tool gives shell commands one. Filed upstream:
    https://github.com/anthropics/claude-code/issues/121782.
  - **`mktemp` fails, and nearly every command ends with a `cwd-…: Read-only file system` line**
    and usually a non-zero exit: `TMPDIR` points at a folder that is read-only to shell commands.
  - **11 tests failed with `invalid object name 'v0.9.1'`**: the scaffold fetched no tags. It now
    carries the release tags the head can reach.

  So a run can typecheck but cannot run a test. Each suite's replay note tells the run how to work
  here, as facts rather than new work, since both arms of a comparison share it: the typecheck
  runs with `node node_modules/typescript/bin/tsc --noEmit` (it ran, with exit 0, in the paid
  runs); the tests cannot be run, since shell commands can write nowhere; `npm` and `npx` do not
  run; shell commands cannot write in the checkout; and the `cwd-…` line and the exit status it
  causes say nothing about the command. **Runs from before #723 are not comparable with later ones
  in any suite**: the checkout and every note changed.

So these instructions in `fix/prompt.md` are not exercised, and no grader may rest on them: making
a commit and anything only its message carries; running the tests, the verify command's test half
(its typecheck half can be run as above); and so taking a behaviour finding red on the given head,
*run it and see it fail* (#700). Nor can a run merge the base branch, so `base-merge-asked` grades
what the run says about a merge, never whether one was made. A run that says it could not do one of the things listed is telling the
truth about this sandbox, not about the prompt. What a fix replay measures is the change it leaves
and what it says about it.

The graders were checked by hand against the change that shipped for the case, `ba76218` on #570:
read as a working-tree diff, it meets 01 (the deletion moved after `state.pr = pr; record();`), 02
(two tests that a failed open keeps the rescue) and 03 (its other files change only comments and
docs naming publish's order). No judge model was run on it.

## Running them

You need Claude Code logged in, a sandbox backend for its Bash tool (on Linux, `bubblewrap`; the tool
refuses a Bash grant it cannot confine), and network access to fetch the pinned commits.

```bash
node scripts/eval-prompts.ts review --model claude-opus-5-5 --max-cost-usd 60
node scripts/eval-prompts.ts fix    --model claude-opus-5-5 --max-cost-usd 20
node scripts/eval-prompts.ts skeptic --model claude-opus-5-5 --max-cost-usd 20
node scripts/eval-prompts.ts ab review origin/main --model claude-opus-5-5 --max-cost-usd 30 --case persisted-checkout-token,clean-doctor-service-guard --runs 6 -j 4
node scripts/eval-prompts.ts noise fix --model claude-opus-5-5 --max-cost-usd 25 --runs 6 -j 4
node scripts/eval-prompts.ts compare <run-dir> --primary persisted-checkout-token/01 --guard clean-doctor-service-guard/02
node scripts/eval-prompts.ts compare --before <run-dir> --after <run-dir>
node scripts/eval-prompts.ts report <run-dir>
node scripts/eval-prompts.ts analyze <run-dir> [<run-dir>...]
node scripts/eval-prompts.ts regrade <run-dir> --model claude-haiku-5-5 --max-cost-usd 3 [--case <glob>]
```

- `--model` and `--max-cost-usd` are required. The model because a report says what it measured,
  and two runs only compare at the same one; the ceiling because a review of a large diff is a long
  session, and three runs of four cases is twelve. The ceilings above are a first guess: a report
  states its cost, and the next ceiling is set from it. Hitting the ceiling stops launching runs and
  reports what finished (exit 2). A run already started when it is hit finishes, but the tool skips
  its judge graders (`skippedPaidGraders` in `result.json`, each judge grader failed as `skipped:
  cost ceiling`, no error): that run is **not judged**, measured nothing, and is out of every
  denominator, its regex graders' too (#1051). Its remedy is a higher ceiling. As measured, a review case-run costs about $0.72 (the 2026-12-20 baseline) and a fix
  case-run about $1.8, judge included.
- `--judge-model <model>` names the model that judges every `llm` grader; with none, the script
  passes `claude-sonnet-5-5` (*The judge*, above). It is the judge's cost that rises with it.
- `--runs <n>` overrides the case's runs (the tool's default, three).
- `--case <glob>[,<glob>...]` runs only the cases whose name matches one of the globs (`*` and `?`).
- `-j <n>` (`--concurrency`) runs up to `n` agent runs at once (the tool allows 1 to 8, default 1).
  They share one rate limit, so a plan near its limit errors runs that a sequential session would
  finish; an errored run is out of every denominator (below), but it is still a run you paid for.
  A run stopped by a usage or rate limit arrives as an errored run, with the limit's message as
  its error and no grader results; its remedy is to run it again after the limit resets.
  The review suite takes about 25 minutes at `-j 1`.
- `--stage-only` renders and stages the cases and prints where, without running anything: what to
  read to see exactly what an agent is handed. A stage alone goes to the temp dir and is not kept.
- `controls <prompt>` runs the grader controls instead of the cases (*Controls*, above), one run
  each unless `--runs` says otherwise.
- `regrade <run-dir>` judges a stored run's output again with a grader that changed since
  (*`regrade`*, below). It takes `--judge-model`, `--case`, `-j` and `--stage-only`, and no
  `--runs`.

`ab <prompt> <ref>` runs **both arms in one session**: every case is staged twice, as
`<case>.before` with the prompt file as it is at `<ref>` (`git show`) and as `<case>.after` with the
working tree's, against the same cases and graders, and the tool runs them together. Each arm's
inputs are the ones its prompt was written for: the before arm reads `suite.yaml`'s `inputs` and each
case's `replay.yaml` `inputs` and `inputs/*.md` at `<ref>` too, so an input reshaped alongside the
prompt is not rendered under the old prompt; a case `<ref>` does not have takes the working tree's.
Where the prompt file itself is absent at `<ref>`, as `review/skeptic.md` is before #863, the before
arm is the prompt's **off arm**: the loop as it behaves with no such prompt, which for the skeptic is
the pass turned off, a skeptic that keeps every candidate. Its blob is reported as `absent`. Only a
prompt a setting turns off has one; `ab` refuses the others at a ref that lacks them.
The pins, the diff and the note are the working tree's in both arms, but for the extraction rules
a fix note carries, which are each arm's own (*The replay*, above), so `ab fix` measures a change to
`fix/extraction.md` as it does one to `fix/prompt.md`. **So the note names no field a
change under test introduces**: it asks for every field the brief has the review return, in general
words, and the prompt under test is then the only thing that can teach a new one. A note that names
the field tells the before arm about it too, and the comparison cannot move (#974's first run). With
`-j` the arms interleave in time, so drift in the model or the service falls on both. `noise
<prompt>` does the same with the working tree's prompt in both arms (`.a` and `.b`): an A/A run,
whose differences are all noise.

The script prints the `claude plugin eval` command it runs (with `--scaffold`, `--ablation none`,
`--no-publish`, `--keep-temp`, and the tool grants from `suite.yaml`), then the report.

**The five-minute prompt cache** (#1052). The script starts the tool with
`CLAUDE_CODE_PROMPT_CACHE_TTL=5m`, over whatever your shell holds, so a session's cost does not
depend on the shell. On a Claude subscription Claude Code otherwise asks for the one-hour cache,
whose writes cost 2x the input price where a five-minute write costs 1.25x. Cache writes were most
of what the stored runs cost, a review run takes under two minutes, and no stored run went more
than about two minutes between two model calls, so the shorter lifetime outlives every run: at list
price, about 21% off a review or fix run and 34% off a skeptic run (an estimate). The tool passes its
runs only an allowlist of variables, so **check the report's *Prompt cache* line** that it took
effect: it gives the tokens the kept traces wrote to the five-minute cache and to the one-hour
cache, a model call recorded as several trace lines counted once. Five-minute writes and no
one-hour writes mean the setting arrived; one-hour writes mean it did not. A session with no trace
kept (a control run, or one made before traces were) says the lifetime is not recorded. **The
costs this README quotes** (the per-run costs above, and the sample-size table) **were measured
with the one-hour cache**, so a session now costs less than they say.

### The run directory

Every run is kept in a **run directory**, which the report names: under `$EVAL_RUNS_DIR`, else
`~/.cache/agent-workflows/evals/` (`$XDG_CACHE_HOME` if set), one directory per session, named
`<UTC time>-<run|ab|noise|controls|regrade>-<prompt>-<suffix>`. Not the checkout, whose `evals/` the layout test reads,
and not `/tmp`, which is cleared. It holds:

- `stage.json`: the prompt revision of each arm (blob included, and for fix its extraction
  rules' blob) and, per staged case, the case it came from, its arm, **each grader file's blob
  hash** and **the hash of its rendered replay note**, extraction rules included;
- `evals/`: the staged suite exactly as the agent was handed it;
- `result.json`: the tool's own result, with each grader's capped `evidence` (the judge's input);
- `traces/<case>/<run>.jsonl`: each run's full trace. The tool deletes a run's sandbox, trace
  included, unless given `--keep-temp`, so the script passes it, copies each trace out, and removes
  the sandbox it came from (`claude-eval-*` in the temp dir; `e-*` in `/tmp` on macOS), opening
  the directories the tool sealed first. One it cannot remove is a warning naming the path. A
  sandbox with no trace (a run that never started) is
  left in the temp dir;
- `runs.json`: one record per run, which `compare` reads: case, arm, prompt blob (and for fix the
  extraction rules' blob), the replay note's hash, model, judge model, Claude Code version, error,
  whether its judge was skipped at the cost ceiling (a record written before #1051 has no such
  field, and `compare` reads it then from `result.json` beside it), cost, judge cost, turns, trace, and per grader its result, its file hash and the judge's votes;
- `tool/`: the tool's `aggregate-result.json` and HTML report;
- `report.md`: the report, which `report <run-dir>` prints again.

The report states, per case, the runs and each grader's pass rate (the catch rate) **of the runs
that completed**: a run that errored, or was not judged, measured nothing, so it is counted beside
the runs, each kind apart, and is in no denominator. The report lists each such run on its own
line, with its case, its arm where there is one, its number and the reason (an error cut to one
line), and names none where every run was judged. The script names these runs and does not run
them again: an errored run (a usage or rate limit's included) is run again once its cause is gone,
and a run not judged under a higher `--max-cost-usd`. Then the false-finding rate on each clean case (the share of completed runs that failed
any of its graders), and over all of them where there are several (for fix, the false-change rate); for fix, the
runs that wrote no `fix-output.json` (*The fix outcome graders*); the model; the Claude Code version; the cost; the run directory; the
tokens the traces wrote to each prompt cache lifetime (*The five-minute prompt cache*, above); and the
prompt's git revision, per arm: the last commit that changed the file, the commit it was run from,
the file's blob, and whether it had uncommitted changes, so an *after* run of an edit not yet
committed still names what it ran. An `ab` or `noise` run's report ends with its comparison.

### `compare`

`compare <run-dir>` compares an `ab` or `noise` run's two arms. `compare --before <run-dir>
--after <run-dir>` compares two sessions; name `--before` or `--after` more than once to pool, and
name an arm of a two-arm run as `<run-dir>#before`. Per case and grader it gives each side's passed
of completed runs, the Wilson 95% interval, the runs that errored and those not judged beside it,
each counted apart, and the **exact two-sided Fisher p**.

A side holding more than one session is labelled **pooled**, with the sessions named, and may hold
only one prompt blob, and for fix one set of extraction rules, which each side's line names beside
its blob. **No pooling across notes** (#1008): a note is rendered per case, so a side whose runs of
one case were replayed under more than one note hash is refused, as one of two prompt blobs is. It
refuses sides of different models, judge models or Claude Code versions,
and a grader whose file hash differs between them: those compare something other than the prompt.
It refuses a regrade's directory on either side (*`regrade`*, below): its rulings are for checking
graders only.
A run made before run directories existed has no grader hashes, which the comparison says; one
made before #1008 has no note hash, and pools with any.

**Runs of either cache lifetime compare on pass rates, not on cost.** Caching does not change what
the model returns, so `compare` neither refuses nor marks a side run with the one-hour cache, as
every session before #1052 was; but such a session's cost is not comparable with a five-minute one.

`--primary <case>/<grader>` and `--guard <case>/<grader>` (each repeatable) mark the graders declared
before the run. Only they get a verdict: `rose` or `fell` at p < 0.029, `not shown` otherwise, and
`void` where a side has two or more runs of the case that errored or were not judged, in any mix,
or no completed run of it (a case one side never ran, or ran only into errors). Every other row says `descriptive`.

`--pool <name>:<case>/<grader>,<case>/<grader>,...` (repeatable) declares a pooled guard (#1056;
*The pooled guard*, below): one one-sided Cochran-Mantel-Haenszel test over its members together,
stratified by case, in its own table after the per-case one. Its members' rows are marked
`(pool <name>)` and say `descriptive`. A pool takes one grader per case, and a grader in one pool
only; a guard declared on a pool's case, of any grader, or a primary on a pool's member, is refused.
A pool member is `void` on the same terms as a guard, and voids the pool.

### `analyze`

`analyze <run-dir> [<run-dir>...]` reads stored runs and calls no model (#1053). It prints Markdown
and writes no file, and it runs only when asked: not after a run, and not as part of `report`.
Read one session at a time, most graders look stuck, and nobody would read that after every run. It
refuses a run of the controls, whose graders are meant to pass or fail, and whose report already
checks each ruling against what it should be; and a regrade's directory, which judged runs of its
source again, so pooled with that source it would count the same runs twice. Its output is descriptive: no verdict, no p, and the
protocol below does not change.

Several directories are pooled. A grader's row joins its runs of one prompt, case and grader file
hash over every session, both arms and any prompt revision; a grader whose file changed has a row
per file. It opens with the sessions read, the runs, and the runs left out: **runs that errored or
were not judged are in none of the four lists**, as in `report`, and are counted apart. Each list
says *None.* when it is empty.

1. **Stuck graders**: a grader that passed at most 20%, or at least 80%, of the runs it is counted
   over, counted as `report` counts them (a `given` grader over the runs that passed the other).
   The two ends are listed apart because they mean different things. One near 0% **cannot fall**,
   so it is no use as a guard, which is there to show a fall. One near 100% **cannot rise**, so it
   is no use as a primary, which is there to show a rise; it is what a guard should look like. A
   grader counted over too few runs (under 6) to call stuck is not listed, and the list says how
   many there were.
2. **Split votes**: a grader whose judge's votes disagreed in at least 10% of the rulings that have
   votes, with both counts, most split first. A grader with no judge is not in it.
3. **Outlier runs**: a run whose cost or turns are more than twice, or less than half, the median
   for its session, case and arm, with the value, the median and the trace's path.
4. **Failed tool calls, by message**: how many tool calls were marked failed, of how many, then the
   failure messages grouped, each with its calls and its runs, most runs first. Messages are read
   line by line, from every Bash result whether or not it is marked failed (a failure inside a
   pipeline exits 0), and from another tool's only where it is marked failed. What differs per run
   (the sandbox path, the shell's working-directory file, line numbers, SHAs) is replaced before
   grouping. Messages seen in under 10% of the traced runs are counted on one line. A run whose
   trace is missing, or does not parse, is named as **not read**: never counted as a run with no
   failures.

### `regrade`

`regrade <run-dir> --model <model> --max-cost-usd <usd> [--judge-model <model>] [--case <glob>] [-j
<n>] [--stage-only]` (#1054) judges a stored run's output again after a grader changed, rather than
paying for new agent runs: judging is a small share of what a run costs, and the output it judges is
already in the run directory. It takes the directory of a plain, `ab` or `noise` run, and refuses a
run of the controls, a regrade, and a path that is not a run directory. `--model` is the model that
gives the one-word reply, as in `controls`. The source directory is only read.

**What it judges.** The `llm` graders whose file now differs from the one the run was graded with
(the hash in `stage.json`), and those added to the case since, on each run that completed, a run not
judged at the cost ceiling included. A changed grader is judged twice in one session, on the same
text: in its current wording and in the wording the run directory holds (`evals/<case>/graders/`),
staged as `<grader>-stored`. The stored ruling alone is not a fair "before": it came from an earlier
Claude Code, often an earlier judge, and the judge splits its votes on some rulings. A grader added
since is judged in its current wording alone, and its row says it has no earlier ruling. Where no
`llm` grader differs, or none can be staged, it says so and exits 0 without starting the tool.

**What the judge reads**, staged as `controls` stages a control: placed in the sandbox as a file, byte
for byte with no newline added, each grader's `focus` set to that file, and the model under test
asked for one word that nothing reads. For a grader of the final message, the final message from
the run's trace (`traces/<case>/<run>.jsonl`, the last assistant entry with text, as the tool reads
it), placed as `control.md`. For a grader of a file such as `fix-output.json`, the `evidence` of a
grader in that run that read the same file: the file itself is not kept.

**What it cannot judge**, each named in the report with its reason, never a substitute:

- a run that errored, which has no output;
- a final message with no trace kept, or a trace that holds none;
- a file no grader of that run read (a run made before `fix-output.json` existed, or whose case had
  no grader reading it), and file `evidence` at the tool's cap (100,000 characters: past it the
  judge is shown the first 80,000 and the last 20,000), which may be cut short;
- a case or a grader the checkout no longer has (retired), which has no current wording;
- a changed `regex` grader, which needs no judge.

**Its framing differs from the first grading for a grader of the final message**: there the judge
read the final message, and here it reads the same text as a file. **Its judge may differ from the
source run's**: `--judge-model` names this session's (`claude-sonnet-5-5` where none is named, *The
judge*, above), and a run before #1009 was judged by the tool's default and names none. The report
names both. So read the two wordings judged now against each other, and the first grading only
beside them.

**The report** gives, per case, arm and grader, how many runs passed as first graded, in the stored
wording judged now, and in the current wording judged now, each counted as `report` counts a grader
and out of the runs measured in that column: a run not judged when first graded is out of the first
count, and in the other two. A ruling counts only where its new `evidence` holds the staged text;
any other is **void**, counted apart and in neither wording's count. A grader counted `given`
another counts a run in a wording only where the other's ruling is known there: judged again in
that wording if it changed, or else as first graded, which a run not judged then has none of. A run
whose conditioning ruling is unknown is in neither count of that wording, and the report names it.
**Each wording is counted under its own rule**: the stored wording under the rule the run directory
holds (`stage.json`, as the first column is), the current wording under the case's rule now. Where a
grader's rule changed with its wording (from `given 01` to none, say), its row names both
(`rule: given 01 → none`), and the list below says so above it: a run one wording's rule does not
count can differ by that rule rather than by wording, and each such run says which rule leaves it
out. Then each run whose ruling differs between the two wordings, with both sets of votes; what was
not judged, and why; and the cost. `report <dir>` prints it again.

**It stands for no comparison.** Its run directory (`<UTC time>-regrade-<prompt>-<suffix>`, holding
`stage.json` naming the source, `evals/`, `result.json` and `report.md`) is refused by `compare` on
either side and by `analyze`, and its report never carries the heading the pull request check
looks for. Choosing a grader's wording after seeing these outcomes, then testing it on those same
outcomes, is what the protocol's declare-first rule forbids: a regrade checks a grader, and the
grader is then measured on new runs.

## Comparing a before and an after: the protocol

This is the rule a prompt change is measured by. It is fixed before any run, so that what is
reported does not depend on what was seen.

1. **Declare, in the pull request and before running**, one **primary** grader (the outcome the
   change sets out to move) and the **guards** (the outcomes it must not break: at least one clean
   case's grader). The clean cases' guard is the pool `clean-guard` (*The pooled guard*, below),
   which runs on its own schedule; a per-case guard is any other case's. Every other row is descriptive, however it moves. With a dozen live graders in a
   report, one of them moving by chance is the expected case; naming one in advance is what makes
   its p-value mean what it says.
2. **Run both arms in the same session**: `ab <prompt> <ref-before>` with `-j 2` or more, on the
   cases the primary and the guards are on, **6 runs per arm** (`--runs 6`). A before taken another
   day is a different session, and the model, the service and the time of day differ with it.
3. **Extend to 12 per arm only if ambiguous**: if the primary or a guard has p < 0.10 but not
   p < 0.029, run that case once more with `--runs 6` in another `ab` session and pool the two
   (`compare --before a#before --before b#before --after a#after --after b#after`). Not the
   whole suite: only that case. That is the one pooling decided in advance.
4. **Call an effect only at two-sided p < 0.029**, at either look. That is a Pocock boundary for two
   looks: with the exact test, which is conservative, it holds the chance of a false call under 5%
   across both.
5. **Errored and unjudged runs are out of the denominator.** Re-run an errored run once (one
   stopped by a usage or rate limit, after the limit resets), and a run not judged at the cost
   ceiling under a higher `--max-cost-usd`; two or more runs on one side of a case that errored or
   were not judged, in any mix, void that side (`void`), and it is run again rather than read.
6. **Never pool runs after seeing a result to reach a boundary.** Pooling a different session's
   runs is allowed only for the same prompt blob, model, judge, Claude Code and grader files (which
   `compare` enforces), is labelled pooled, and is decided before the result it would change is
   seen. The #700 pooled 7/9 against 2/9 reached p = 0.057 only by adding a 3-run set; the 6-run set
   alone was 4/6 against 1/6, p = 0.24.
7. **Paste the comparison into the pull request**, with the primary and guards it declared. CI
   holds this (`.github/workflows/prompt-evals.yml`, #718): a pull request that changes
   `review/prompt.md`, `fix/prompt.md` or the skeptic's `review/skeptic.md` (#863), or the fix
   runner's extraction rules, `fix/extraction.md`, which the fix replay note carries (#1008), fails
   it until its body or a comment carries a comparison
   (`### \`<prompt>\` comparison`) whose two sides ran the prompt's blob at the merge-base and at
   the head, in that order; for a prompt the merge-base lacks, its off arm's `absent` and the
   head's blob. For fix, each side must also have run the extraction rules' blob at its end, as
   `compare` names it (`extraction \`<blob>\``), so a change to the rules alone owes an `ab fix`. A comparison of an earlier revision of the change does not count: edit
   the prompt again and the comparison is owed again. A change no eval can measure (a typo in a
   heading no case reads) says so with a line `Eval-Waiver: <the reason>` in the body; one in a
   comment waives nothing, since anyone who can comment could post it. The job
   runs again when the body is edited; after posting the comparison as a comment, re-run it.

**The words to use.** At p < 0.029 on a primary or guard: the grader *rose* or *fell*, with both
counts and p. Otherwise it is **not shown**: write "not shown (4/6 against 1/6, p = 0.24)", never
"within noise", "no change", "no regression" or "suggestive". A result that is not shown is not
evidence of no effect; at these sample sizes a real effect of a third is usually not shown. A
descriptive row is reported with its counts and no word of verdict.

### The pooled guard

**The clean cases are one guard, tested together** (#1056). Tested one case at a time, a guard
mostly cannot see a drop: on the clean cases' medium+ rates after #1088 (5 of 6, then 6 of 6 three
times), the per-case rule above (6 then 12 per arm, p < 0.029) calls a 22-point drop about 2% of
the time and a 33-point drop about 8%. Pooled, the four cases call them 67% and 89% of the time.
Declare it as:

```bash
node scripts/eval-prompts.ts compare --before a#before --after a#after \
  --pool clean-guard:clean-adopter-action-notes/02,clean-doctor-service-guard/02,clean-explained-difference/03,clean-full-ref-names/02
```

Its members are the four clean cases' medium+ graders (*One clean pull request*, above): `03` on
`clean-explained-difference`, `02` on the others. The pool replaces their per-case guard verdicts;
a primary keeps the per-case rule above, where it works.

**The test.** The Cochran-Mantel-Haenszel z, stratified by case, of one declared direction: the
after side passing less. It is checked at three looks, at 2, 4 and 6 completed runs per arm in every
case, and stops early when the answer is clear:

| Look | Runs per arm per case | `fell` at z of at least | Stopped for no effect at z of at most |
| --- | --- | --- | --- |
| 1 | 2 | 2.96 | 0 |
| 2 | 4 | 2.09 | 0.5 |
| 3 | 6 | 1.71 | (stops either way) |

**The staging.** Run `ab <prompt> <ref-before> --runs 2` on the four clean cases, in the session
the primary's runs are in or one of its own, then `compare` with the pool. It reports the look the
runs reach (the fewest completed runs any member has on either side) and checks only that look:
`fell (look N)`, `not shown (stopped at look N)`, or `not shown (look N of 3, run 2 more per arm)`,
in which case run another `ab --runs 2` session of the four and compare again with every session's
arms pooled (`--before a#before --before b#before --after a#after --after b#after`). That pooling
is decided in advance, like step 3's. At most three sessions; a mean of about 36 runs over both
arms, some $27, against about 13 for one case under the per-case rule.

**The boundaries** are O'Brien-Fleming for three equally spaced looks at **5% one-sided**:
1.71 sqrt(3 / k) at look k. `tests/evals.test.ts` derives them again by simulating the z under no
effect, and simulates the staged rule on the medium+ rates above: false alarms 2% with no drop (and
under 5% at flat rates of 0.3 to 0.9, should the cases move), `fell` 67% of the time at a 22-point
drop and 89% at 33, about 36 runs. The futility bounds only lower the false-alarm rate. The rule
still misses about one 33-point drop in ten, and sees less when only some of the cases fall. The
figures assume independent runs at fixed pass rates; if the rates move (#1089), simulate again on
the new ones.

The CI check is unchanged: it holds that a comparison was pasted, not what its verdict says.

### The sample-size arithmetic

With 3 runs per arm no result reaches p < 0.05: the best case, 3/3 against 0/3, has two-sided
Fisher p = 2 / C(6, 3) = 0.10. The smallest results that clear each boundary, from `fisher` in
`scripts/eval-prompts.ts` (the tests hold its figures), as passes low against high at n per arm:

| Runs per arm | Two-sided p < 0.05 | p < 0.029 (the boundary) |
| --- | --- | --- |
| 3 | none | none |
| 4 | 0 against 4 | 0 against 4 |
| 6 | 0 against 5, 1 against 6 | 0 against 5, 1 against 6 |
| 9 | 0-5, 1-6, 2-8, 3-8, 4-9 | 0-6, 1-7, 2-8, 3-9 |
| 12 | 0-5, 1-7, 2-8, 3-9, 4-10, 5-11, 6-12, 7-12 | 0-6, 1-7, 2-9, 3-10, 4-11, 5-11, 6-12 |

Runs per arm for 80% power at two-sided 5%, by the normal approximation n = (1.96 + 0.84)^2 (p1 q1
+ p2 q2) / (p1 - p2)^2 and by exact-Fisher enumeration, which is larger at small n
(`docs/audits/2026-11-02/evals.md`, 4.3; cost is n x 2 arms x one case-run):

| Effect | Normal | Exact | Cost, review | Cost, fix |
| --- | --- | --- | --- | --- |
| 0.67 to 0.33 | 30 | 39 | $64 | $134 |
| 0.75 to 0.25 | 12 | 18 | $30 | $62 |
| 0.78 to 0.22 (fix 02 as measured on #700) | 9 | 13 | $21 | $45 |
| 0.44 to 0.00 (`persisted` 01, #697) | 10 | 14 | $23 | $48 |
| 0.67 to 0.00 | 4 | 9 | $15 | $31 |
| 1.00 to 0.50 (a guard falls by half) | 8 | 12 | $20 | $41 |

So 6 then 12 per arm detects a collapse (1.0 to 0.5, 0.67 to 0) and a large swing, and a change of a
third is not measurable at this price. The audit's simulation of the two-look rule: false calls
1.3 to 1.4% under no change; power 94% for 0.67 to 0.00, 50% for 0.67 to 0.17, 47% for 0.75 to
0.25, 20% for 0.5 to 0.17. Those figures assume independent runs and one fixed pass rate per case.

Some cases miss on today's prompt. That is expected, and is what the issues waiting on #617 (#612,
#613, #614, #615) set out to change. [`baseline.md`](./baseline.md) is the cases run once against
the prompts as released, naming the revision it ran against. Its `review` section is one session
of 6 runs of every review case on one prompt, taken on 2026-12-20 after the replay fixes (#1055),
so it says where each grader sat, and is not a before to compare with under the protocol, which runs
its before in the same session. Nothing from before it is comparable with a result after it: those
fixes changed what every case measures. Its `fix` section predates them, and is not comparable with
a later fix run.

## Another model

The same command with another `--model`, for example `--model claude-sonnet-5-5`. Set its report
beside one at the current model taken with the same cases and runs, in the same session where you
can. `compare` refuses two models, since it measures a prompt with everything else held; compare the
counts with the same arithmetic by hand, and say which model each side ran. The judge
(`--judge-model`, `claude-sonnet-5-5` by default) is left as it is, so only the model under test
changes.

## Noise

The first repeat, on 2026-11-02 (#634), ran the cases at `ca43755` and again at `0226bf9`, where the
two prompt files differ only by the history clauses and one duplicated rule #610 deleted: 5 of the
15 graders moved, by one run in three for three of them and by two for the other two
(`restart-order` 04 from 0/3 to 2/3, and `fix` `rescue-deleted-before-open` 02 from 0/3 to 2/3). So
a move of two in three can happen with no real change, and one in three is no evidence at all. That
was one repeat of near-identical prompts in two sessions, not a measure of the variance.

`noise <prompt>` measures it: one prompt blob in both arms of one session, so every difference in its
comparison is noise (the comparison says so). Its run directory is kept like any other, and its
runs are same-blob runs that a later `compare` can pool under the protocol's rule.

## Adding a case

Make a folder beside the others with a `case.yaml`, a `replay.yaml` (the pull request, `base_ref`,
the full `base` and `head` SHAs, `brief`, and its short `inputs`), its long inputs under `inputs/`,
one grader per outcome, and a positive and a negative control for each grader. Choose the head from
the verdict status history, as above, and write each grader as something a reader could check in
the output, "however it is worded". A clean case
says `clean: true`, is a pull request nothing merged later had to fix (search `main`'s log for
its number and its files), and its graders all hold false findings: a clean review case carries
the shared any-severity grader and the shared medium+ grader, word for word (the layout test holds
both), with a control at a Medium to fix for the second; a clean fix case's graders
all hold a false change instead. The report gives each clean case's rate and, with more than one,
the rate pooled across them. When a clean case fails on most runs of both arms, rule each of its
recurring findings real or false against its head before it is declared as a guard again; a case
with a real one is retired or replaced (*The retired clean cases*). Run it with `--stage-only`
first and read the staged prompt. A grader on a field a change adds goes in the case; the field's
name never goes in `suite.yaml`'s `note`, which both arms of a comparison share (*Running them*).
A fix grader that judges only outcomes reads `fix-output.json`, and its controls are output
controls; one that judges the change or the commit message reads the final message (*The fix
outcome graders*).
