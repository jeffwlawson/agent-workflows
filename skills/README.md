# Skills for driving the loop

Claude Code skills for the maintainer's side of the loop, in any repository that runs it. They are not part of the package: `npm pack` ships `dist/` only, and nothing in the loop reads this folder.

| Skill | Invoked | What it does |
|---|---|---|
| [`ask-loop`](ask-loop/SKILL.md) | `/ask-loop <where you are>` | The front door: say where you are ("an idea", "a pile of issues", "a PR came back") and it answers with the next command to type and what follows it. It reads Matt Pocock's installed `ask-matt` for the route and replaces the steps the loop does differently, such as `agent:implement` for `/implement`. It recommends and stops: it reads no issue, writes nothing and runs nothing. |
| [`conduct`](conduct/SKILL.md) | `/conduct`, `/conduct #A #B`, `/conduct #P` or `/conduct #T` | Drives the loop from an editor session, with the maintainer at four checkpoints only (delegate a batch, decide a hand-back, cut a release, restart the service): picks and orders the ready work around conflicts, queues one task at a time, or works a tracking issue's queue row by row, watches the record with its `scripts/snapshot` and `scripts/wait-until` (conditional REST requests, so a quiet poll costs none of the token's limit), sends each hand-back to `merge-check` on a model chosen by what it touches, and carries out only what the maintainer delegated. It keeps a dated ledger and a lock outside the repository, and ends with the digest, an escape retro and a handoff. |
| [`to-queue`](to-queue/SKILL.md) | `/to-queue`, `/to-queue #N`, `/to-queue #A #B`, `/to-queue <area>` or `/to-queue #T` | Turns issues into an ordered queue. Checks one issue and says what it needs; or takes a named set or a whole area, briefs the issues where only small questions remain, groups what must merge together into PRDs, and orders the rest on a tracking issue that names the next command for each row. With nothing named, it ranks the areas of the open issues and lets the maintainer pick. Run on a tracking issue, it refreshes the rows and says what to do next. It settles no design, slices nothing, and adds no `agent:implement`. |
| [`merge-check`](merge-check/SKILL.md) | `/merge-check <PR>`, or by Claude when asked to check a PR before merging | The review the loop cannot give a PR it handed back: verify on the exact head, grade against the briefs, sweep for stale text, run what CI skipped or only a real host can check, and report merge-ready, with the two ways on (the maintainer's own guarded merge, or `agent:merge` at the checked head), or the findings. As a digest (`/merge-check --digest`, or "digest the open loop PRs"), the same check on every open loop PR approved at its head, writing nothing, so it can run on a schedule under a read-only token (read access to contents, pull requests, issues, commit statuses, checks and actions); it ends in one brief, *Needs you* first, that `conduct` reads. |
| [`sweep-follow-ups`](sweep-follow-ups/SKILL.md) | `/sweep-follow-ups` | Checks every finding in the open follow-up issues (`pr-follow-up`, or *Minor findings from #…*) against the fetched tip of `main`, read with `git grep` and `git show` at that SHA, and gives each a verdict: fixed, obsolete, still real, needs a person, or not worth fixing. It opens a sweep-record issue holding the proposal and the numbered summary, its only write before the maintainer's yes; then files the batchable findings as `ready-for-agent` briefs (protected paths in a batch of their own, naming `agent:allow-protected`), closes what is fixed, obsolete, batched or won't-fix with its evidence, and comments on what stays open. It adds no `agent:*` label. |

All but `ask-loop`, which reads `ask-matt`, read their rules at run time rather than carrying them: the repository's own `CLAUDE.md` or `AGENTS.md` and `docs/agents/`, and this repository's `GLOSSARY.md` and `docs/agents/` at the release the repository's callers pin.

## Where they fit

[Matt Pocock's skills](https://github.com/mattpocock/skills) plan the work and these run it. Not sure where to start? `/ask-loop` names the step.

1. `/wayfinder` maps work too big for one session; `/to-spec` writes a PRD; `/to-tickets` slices it into issues. `/triage` briefs a single issue.
2. `to-queue` turns the issues into an ordered queue: which are ready, which merge together as a PRD, and which need `/grill-with-docs` or `/to-tickets` first.
3. `conduct` works the queue, watches the loop, and brings each hand-back, release and restart to the maintainer.
4. `merge-check` checks a pull request the loop handed back before it merges.
5. `sweep-follow-ups` clears the follow-up issues the loop files at merge, when they pile up: closes what is done and batches the rest into ready briefs.

## Install

With the `skills` CLI, user-level, beside Matt Pocock's, which they use:

```bash
npx skills add jeffwlawson/agent-workflows -g -s ask-loop -s conduct -s to-queue -s merge-check -s sweep-follow-ups
npx skills add mattpocock/skills -g -s ask-matt -s triage -s grill-with-docs -s to-spec -s to-tickets -s retro -s writing-for-agents
```

`to-queue` replaces `issues-to-prd`, which is no longer updated. Where that is installed, remove it: `npx skills remove -g issues-to-prd`.

What each needs installed beside it:

- `ask-loop`: `ask-matt`, whose routes it translates. A route can name any of Matt Pocock's skills (`diagnosing-bugs`, `prototype`, `wayfinder`), which install the same way.
- `to-queue`: `triage`, whose `AGENT-BRIEF.md` is the shape of every brief it writes. The rows it hands back name `grill-with-docs` and `to-tickets`.
- `conduct`: `to-queue` and `merge-check`, which it routes to, and `retro`, which runs its end-of-session retrospective (and reads `writing-for-agents`).
- `merge-check`: nothing beyond `gh` and the repository.
- `sweep-follow-ups`: `triage`, whose `AGENT-BRIEF.md` is the shape of every batch brief it files, and `to-queue`, whose `references/github.md` holds the REST routes it uses where GraphQL is refused; it suggests `retro` for the candidate rules it finds.

`to-spec` and `to-tickets` are for planning a PRD before any of these run. `ask-loop` checks for what it needs before it answers, `conduct` before its first action, and `to-queue` before it triages; each stops with the lines above.

### Install at a release

The lines above follow the default branch, so a skill's text can be ahead of the rules it reads. To install the loop's skills as of a release, name its tag after the repository, with `<version>` the release's version (for example `0.9.29`):

```bash
npx skills add jeffwlawson/agent-workflows@v<version> -g -s ask-loop -s conduct -s to-queue -s merge-check -s sweep-follow-ups
```

- **Which release.** Pin the release your repositories' callers pin. All the skills but `ask-loop` read this repository's `GLOSSARY.md` and `docs/agents/` at that release, so skills from the same tag match the rules they read.
- **What `npx skills update -g -y` does.** It leaves a pinned skill at its tag. An unpinned skill, installed with the lines above, moves to the default branch.
- **Moving a pin.** Run the same command at the new tag. Only the skills that command names with `-s` move; the others stay at their old tag.
- **What a tag holds.** A tag holds the skills that release had, so a skill added later is not in it. `to-queue` and `ask-loop` first ship in the release after v0.9.29. At an earlier tag, name the skills that tag's own `skills/README.md` installs instead: at v0.9.29, `-s conduct -s issues-to-prd -s merge-check -s sweep-follow-ups`, since `conduct` there routes to `issues-to-prd`.

## Tests

`evals/<skill>/<case>/` holds each skill's test cases in the layout `claude plugin eval` reads (a prompt, a simulated `world.md`, and one grader per assertion). They are rehearsals: GitHub is simulated, so a run makes no call. `tests/skills.test.ts` holds each case to that layout.
