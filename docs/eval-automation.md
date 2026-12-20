# Automating the evals and the hill climb: the plan

2026-12-16. How to make the prompt evals trustworthy and cheaper, then let an agent propose prompt
edits against them. It merges two research reports, each checked against this repository's code, the
stored runs and the main sources.

**Where each claim comes from.** *Measured* is from the stored runs under
`~/.cache/agent-workflows/evals/` (865 `ab` and `run` records, $633). *Reproduced* was run again for
this document, with no model call. *Simulated* assumes independent runs at the stored pass rates.
**No paid eval was run for this document.**

**Since 2026-12-16.** Section 2 is the state on that date. Since then #723 (#1064), #920 (#1065),
#1051 (#1062), #1052 (#1066), #1053 (#1070), #1009 (#1073), #1059 (#1076) and #1012 (#1077) have
merged: steps 1 and 2 are done but for #1054, the baseline (#1055) and the pooled test (#1056).
Two findings changed the plan. A replayed run can typecheck but cannot run a test, since Claude
Code 2.1.351 gives shell commands no writable folder (`evals/README.md`, *The run cannot run the
tests*). And the judge records its votes and no reason (*The judge*). #1057 tracks what is left.

## 1. The answer

**Repair the replay, then the decision rule, then the cases. Only then automate the climb.** Keep
`scripts/eval-prompts.ts` and add to it; nothing surveyed replaces it without a rewrite.

Both reports agree on that order, on held-out cases, on pooling cases, on mining traces, and on a
person merging. Section 5 says where they disagree and which was followed.

## 2. What is wrong today

### The replayed agent cannot run anything, and the causes are now mostly known (#723)

None of the 743 stored review traces shows a test result. Three separate causes:

| Symptom | Cause | Evidence | Fix |
| --- | --- | --- | --- |
| No `vitest` or `tsc` | The scaffold's `npm ci` leaves out dev dependencies | Reproduced: with `NODE_ENV=production`, one case's lockfile installs 8 packages, not 66, and writes the same 3,773-byte `.package-lock.json` the traces show. That the tool sets this variable is inferred | `npm ci --include=dev` in `evals/checkout.sh` |
| No `npm` or `npx` | With nvm they are links into `lib/node_modules`, which looks hidden with the rest of the home directory; `node` itself works | Traces: the links are listed and do not run | Call the tools through `node`, or put npm where the sandbox can read it |
| `mktemp` fails (381 of 743 traces) | `TMPDIR` points at a folder the sandbox mounts read-only | Traces: the agents' own probes | Give the run a writable scratch folder and name it in the replay note |

Reproduced with the first fix and a writable scratch folder: `tsc` is clean on
`clean-doctor-service-guard`'s head and `tests/agent-cli.test.ts` passes 539 of 540. The one failure
is a copy test confused by a scratch folder **inside** the checkout, so put it outside. Without
`npm` on the path, four more fail. Traces show `mkdir -p /tmp/claude/<name>` working on Claude Code
2.1.346; #723's paid run found `/tmp/claude` read-only on 2.1.351, so a run can typecheck but not
run a test.

The second and third causes are in Claude Code, not here, so each workaround's comment links the
upstream report, as `CODING_STANDARDS.md` asks.

### The decision rule is too weak for guards (simulated)

| Rule, on clean cases | No change | 22 points worse | 33 points worse |
| --- | --- | --- | --- |
| Today: one case, 6 then 12 per arm | under 1%, 12 runs | 4%, 13 runs | 10%, 13 runs |
| Four guards, each tested alone, 6 per arm | 1%, 48 runs | 7%, 48 runs | 16%, 48 runs |
| One case, 18 per arm, p < 0.05 | | 19%, 36 runs | 45%, 36 runs |
| **Four cases pooled, up to three looks** | 4%, 26 runs | 43%, 36 runs | 74%, 37 runs |

Each cell is how often the rule notices, then the mean runs over both arms. So pooling is not only
"more runs": at the same budget it notices far more than one case or four separate guards. It has
two limits. It still misses a quarter of 33-point drops, and if only two of the four cases get worse
it notices 28% of the time.

Today's rule is good enough for a **primary** on a named behaviour (0 of 6 to 6 of 6, as in #982,
#988 and #1011). Keep it there.

### Some cases cannot answer the question asked of them

- `clean-domain-model-guard` passes 7% of the time, so it cannot show harm (#920). $62 spent.
- `verification-fetch-token` is 48 of 48, so it cannot show a gain.
- `base-merge-asked` is pinned where `main` is already merged (#1012).
- Most cases were chosen because the review missed them, and none is held out.

### Cost

57% of review spend is cache writes at the one-hour rate. Two levers were proposed:

- **A five-minute cache: about 21% cheaper, at list price (estimate).** Set
  `FORCE_PROMPT_CACHING_5M=1`. Whether the eval tool passes it on, and whether plan usage falls too,
  are untested. One run answers the first.
- **Sharing one cache between identical runs: not available to us.** The cache depends on the
  working directory ([docs](https://code.claude.com/docs/en/prompt-caching)), the tool makes a new
  one for each run, and it has no option to fix it. Ask upstream. Do not budget for it.

## 3. The plan

Each step is useful if the next never happens. Steps 1 and 2 are filed and followed on #1057; the
rest is not filed until the new baseline is in.

### Step 1. Make the replay real

- The three sandbox fixes above, and the *cannot run the tests* section of `evals/README.md` and the
  replay note corrected to match (#723).
- `clean-domain-model-guard` ruled on, then fixed or retired (#920). `base-merge-asked` re-pinned
  (#1012).
- Judge noise settled on the two rulings #1009 names: try `--judge-model`. The judge's reason
  cannot be stored: the tool records its votes and no reason (#1073).
- Then one `noise review --runs 3`: six runs of each of 12 cases, about $55 or more. It is both the
  new baseline and the A/A check (#1055).

**Done when** a replayed review typechecks and the new baseline is recorded. Running a test, and
`mktemp`, wait on Claude Code giving shell commands a writable folder. **This changes what every case measures:** never compare across it.

### Step 2. Make a decision cheap and sound

- `compare --pool <group>` (#1056): the stratified test, with its looks and boundaries re-derived from the
  new baseline in a test, and the group declared before the run. CI accepts it for guards.
- `analyze <run-dir>` (#1053): no model call. It lists graders stuck at the floor or ceiling, split votes,
  cost and turn outliers, and failed tool calls. It would have shown the sandbox fault a month ago.
- `regrade <run-dir>` (#1054): re-judge stored output after a grader changes. Judging is 0.3% of spend.
- Runs stopped by a plan limit are dropped and run again, never scored 0 (#1051).
- The five-minute cache, if a test run shows it works (#1052). #1051 and #1052 go before the baseline.

**Done when** the A/A run calls no effect and a pooled guard has been used on one real prompt change.

### Step 3. Better cases

- **Mine escaped bugs.** Walk from a fix back to the pull request that introduced the bug, and
  replay its review. Pilot on 20 fixes; a person confirms each link (#869).
- **Also take bugs the review did catch**, so that a regression shows.
- **Hold out about a third**, chosen at random and frozen, in a private repository that
  `EVAL_HOLDOUT_DIR` points to. This repository is public, and its own agents read `evals/`.
- First `implement` cases, now that tests can run (#721).

**Done when** there are 10 or more confirmed review cases not chosen for being missed, plus a
held-out set.

### Step 4. The climb, by hand: `climb <prompt>`

1. **Read.** An agent gets the prompt and the raw training traces made after Step 1. Older traces
   show an agent with no tools. It groups failures by first cause.
2. **Route.** A failure that a lint, a test or a runner change would fix ends there, as an issue.
   Only judgement gaps go on.
3. **Propose** two or three edits, one cause each. Each names its traces, what should improve and
   what might get worse. Deletions count. Growth over 5% needs an equal cut.
4. **Check for free.** Layout, size, and no text quoting a case.
5. **Screen** on a few live training cases, and keep one.
6. **Confirm** on fresh runs, with the Step 2 rule.
7. **Held-out, once**, for the winner only. The proposer gets pass or fail and nothing else.
8. **Open a pull request.** A person merges. One at a time.

About 100 to 125 runs, so $75 to $95 at today's mean cost. The proposer never sees graders, controls
or held-out cases. It cannot change `evals/` or the prompts' safety and permission sections.

**Done when** one climb ends in a pull request or an honest "nothing to gain". Start with
`review/prompt.md`, which has the most cases.

### Step 5. The climb, nightly

The same command as a queued job with a spend cap, after three climbs by hand have gone well. Not
before: nothing yet shows that climbs pay here.

### Beside the plan

| Work | When | Issue |
| --- | --- | --- |
| Sonnet against Opus on the new baseline. Checks that the evals rank models sensibly, and is the evidence for cheaper runs. Start with the skeptic, at $0.26 a run | After Step 1 | #643 |
| Extraction checked against its schema and the diff | After Step 2 | #721, #705 |
| The skills' evals runnable from the repository | Any time | #1043, #720 |
| Findings fixed, declined or ignored, recorded at merge | With Step 3 | #869 |

## 4. What the outside evidence supports

- **Expect few accepted edits.** In the closest published setup, Claude Code on merged pull requests
  at $0.84 a run, GEPA and SkillOpt cost $2,014 over three repositories. GEPA's gain was 4.9 points,
  SkillOpt's was none, and neither was significant
  ([Skill Issue](https://arxiv.org/abs/2609.12742)).
- **Proposing once from all traces is cheap, not proven better.** It costs about $1.60 a prompt
  beyond the runs. With limited data it averaged +16.6 points against GEPA's +10.9. With their
  normal validation data, GEPA or SkillOpt beat it on three of four benchmarks. One small model was
  tested ([paper](https://arxiv.org/abs/2609.26261)).
- **Give the proposer raw traces, not summaries.** Median score 50.0 against 34.9, in one test in
  one domain ([Meta-Harness](https://arxiv.org/abs/2603.28052)).
- **The best edit is often not prompt text.** Memory, tools and middleware each helped alone; the
  system prompt alone made things worse ([paper](https://arxiv.org/abs/2604.25850)).
- **Optimisers add text.** 91 of 97 scored edits lengthened the skill, for 0.1 points on average
  ([paper](https://arxiv.org/abs/2610.37201)).
- **Anthropic's playbook** gives the train and test split and the keep-or-revert rule. Its headline
  gain (78.6% to 90.5%, at a fifth of the cost) is on 14 held-out tickets. Much of the saving came
  from changing model and effort, not from prompt edits
  ([post](https://claude.dev/blog/automating-eval-design-and-hillclimbing/)). It scores the test set
  every round; with a set as small as ours, use it once.

## 5. Where the two reports disagreed

| Proposal | Ruling |
| --- | --- |
| Replay extraction from stored final messages, at $0.01 to $0.03 a case | **No.** Extraction resumes the whole review session (`shared/agent.ts`), so a final message alone tests something production never runs |
| Batch API for 50% off | **Not now.** It needs an API key; these runs use the plan's login |
| GEPA, or a pool of competing prompts | **No.** GEPA's own budgets average 3,936 runs, about $2,900 here. The "35x fewer" is its best case, against 24,000 |
| E-values | **No.** Three planned looks already stop early |
| Judge-error corrections (Rogan-Gladen, PPI) | **Not yet.** Fix the judge first (#1009). Run-to-run variation is the larger error |
| Bug-injected twins of clean pull requests at scale | **Not as main cases.** The maintainer parked the synthetic scope-creep case on 2026-11-05 until a real example turns up (#735) |
| Climb on harness code too | **By issue, not by the climb.** Step 4 routes those findings out |
| Model downsizing | **Yes, beside the plan** (#643) |
| Held-out cases in another repository | **Yes** |
| A trace analyser | **Yes, without a model first** |
| Sharing the cache, for 38% in total | **No.** Only the five-minute cache, at about 21%, is in our hands |

## 6. Not settled

- Whether a reviewer that can run tests catches more, and what it then costs per run.
- Whether the cache saving shows in plan usage.
- How many usable cases escaped-bug mining yields here.
- Whether a climb ever pays for itself. Step 4 is the test, and stopping there is a fair result.
