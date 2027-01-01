# Skills for driving the loop

Claude Code skills for the maintainer's side of the loop, in any repository that runs it. They are not part of the package: `npm pack` ships `dist/` only, and nothing in the loop reads this folder.

| Skill | Invoked | What it does |
|---|---|---|
| [`ask-loop`](ask-loop/SKILL.md) | `/ask-loop <where you are>` | The front door: say where you are ("an idea", "a pile of issues", "a PR came back") and it answers with the next command to type and what follows it. It reads Matt Pocock's installed `ask-matt` for the route and replaces the steps the loop does differently, such as `agent:implement` for `/implement`. It recommends and stops: it reads no issue, writes nothing and runs nothing. |
| [`work`](work/SKILL.md) | `/work`, `/work #A #B`, `/work #T` or `/work <area>` | Gets anything built, in one flow: gather → check → plan → build. It takes what you give it as a seed, checks every issue against `main` and the readiness check (and every finding in a follow-up issue, read with `git grep` and `git show` at the fetched SHA), looks outward for related work by link, file and area, and proposes one plan: briefs, PRDs, a tracking issue, follow-up closes and batch briefs. One yes covers writing the plan and building it, one task at a time, watched with its `scripts/snapshot` and `scripts/wait-until` (conditional REST requests, so a quiet poll costs none of the token's limit); each hand-back goes to `merge-check` on a model chosen by what it touches, and the maintainer decides each release and restart, and each merge unless they granted the standing delegation a tracking issue's proposal offers, under which it merges each row on a clean check and stops only for a row that needs them. It keeps a dated ledger outside the repository, with a session entry at its first write, and ends with the digest, an escape retro and its watchers stopped. It settles no design and slices nothing. |
| [`merge-check`](merge-check/SKILL.md) | `/merge-check <PR>`, or by Claude when asked to check a PR before merging | The review the loop cannot give a PR it handed back: verify on the exact head, grade against the briefs, sweep for stale text, run what CI skipped or only a real host can check, and report merge-ready, with the two ways on (the maintainer's own guarded merge, or `agent:merge` at the checked head), or the findings. As a digest (`/merge-check --digest`, or "digest the open loop PRs"), the same check on every open loop PR approved at its head, writing nothing, so it can run on a schedule under a read-only token (read access to contents, pull requests, issues, commit statuses, checks and actions); it ends in one brief, *Needs you* first, that `work` reads. |

All but `ask-loop`, which reads `ask-matt`, read their rules at run time rather than carrying them: the repository's own `CLAUDE.md` or `AGENTS.md` and `docs/agents/`, and this repository's `GLOSSARY.md` and `docs/agents/` at the release the repository's callers pin.

## Where they fit

[Matt Pocock's skills](https://github.com/mattpocock/skills) plan the work and these run it. Three to remember: `/ask-loop` when you are lost, `/work` to get anything built, and `/merge-check` before a merge.

1. `/wayfinder` maps work too big for one session; `/to-spec` writes a PRD; `/to-tickets` slices it into issues. `/triage` briefs a single issue.
2. `/work` checks the issues, orders them on a tracking issue, builds them, and brings each hand-back, release and restart to the maintainer (under a standing delegation over a tracking issue's rows, only the hand-backs that need them). It clears the follow-up issues the loop files at merge too.
3. `merge-check` checks a pull request the loop handed back before it merges; `/work` sends each hand-back to it.

### Shapes of work

Four nouns: an **issue**; a **PRD**, a parent whose sub-issues merge as one pull request; a **slice**, one of those sub-issues; and a **tracking issue** (`agent:tracking`), whose **rows** are separately merged issues and PRDs, in **the order** their blocked-by links give.

| Give `/work` | It |
|---|---|
| Nothing | Scans in its own session: opens with a summary (ready work, tracking issues in progress, follow-up issues not yet checked), then numbered choices in four groups (in-progress tracking issues, ready tasks, follow-ups, the top areas), and asks for one number. Then asks, as its own question, to apply the graph fixes it found (missing blocked-by links, label corrections, duplicates), and gives you a seed handoff to paste into a fresh `/work` session |
| Issues, of any kind and in any mix | Checks each, looks outward for related work, and proposes one plan; on your yes, writes it and builds it. An issue that needs `/grill-with-docs #N` is grilled with you in a visible child session it opens, which reports the decisions back for it to write; one that needs `/to-tickets #N` is named, for your own session |
| A slice | Moves up to its PRD |
| A tracking issue | Checks its rows, and works them in order: under a standing delegation it offers (each row built, fixed and merged without a stop, halting only a row that needs you), or with a checkpoint per row |
| Follow-up issues | Checks every finding against `main`, and proposes closing what is fixed, batching what is small, and commenting on what stays open |
| An area, in words | Gathers its issues, then plans them |

A pull request is no seed: `/merge-check <PR>` checks one. "Plan only" and "just check it" are answers to the one question `/work` asks; adding `agent:implement` by hand starts a build and leaves it.

### Who adds each label

| Who | Labels |
|---|---|
| You | `agent:implement`, `agent:fix`, `agent:merge`, `agent:review` on a pull request you opened or after a step only you can take, `agent:setup-check` to check a repository's setup on the service, and rarely `agent:allow-protected` (`/work` adds the first three only on your yes) |
| The skills | The triage labels (`needs-triage`, `ready-for-agent`, the categories, `wontfix`) and `agent:tracking` |
| The loop | The rest: `agent:review` on a pull request it opens, `agent:blocked`, `agent:update-branch` on an armed merge, and the labels its runs add and remove |

## Install

With the `skills` CLI, user-level, beside Matt Pocock's, which they use:

```bash
npx skills add jeffwlawson/agent-workflows -g -s ask-loop -s work -s merge-check
npx skills add mattpocock/skills -g -s ask-matt -s triage -s grill-with-docs -s to-spec -s to-tickets -s retro -s writing-for-agents
```

`work` replaces `conduct`, `to-queue` and `sweep-follow-ups` (and `to-queue` replaced `issues-to-prd`), none of which is updated any more. Where one is installed, remove it, one name per command: `npx skills remove -g conduct`, and the same for `to-queue`, `sweep-follow-ups` and `issues-to-prd`.

What each needs installed beside it:

- `ask-loop`: `ask-matt`, whose routes it translates. A route can name any of Matt Pocock's skills (`diagnosing-bugs`, `prototype`, `wayfinder`), which install the same way.
- `work`: `merge-check`, which checks each hand-back; `triage`, whose `AGENT-BRIEF.md` is the shape of every brief it writes; and `retro`, which runs its end-of-session retrospective (and reads `writing-for-agents`). The plans it proposes name `grill-with-docs` and `to-tickets`.
- `merge-check`: nothing beyond `gh` and the repository.

`to-spec` and `to-tickets` are for planning a PRD before any of these run. `ask-loop` checks for what it needs before it answers, and `work` before its first action; each stops with the lines above.

### Install at a release

The lines above follow the default branch, so a skill's text can be ahead of the rules it reads. To install the loop's skills as of a release, name its tag after the repository, with `<version>` the release's version (for example `0.9.32`):

```bash
npx skills add jeffwlawson/agent-workflows@v<version> -g -s ask-loop -s work -s merge-check
```

- **Which release.** Pin the release your repositories' callers pin. `work` and `merge-check` read this repository's `GLOSSARY.md` and `docs/agents/` at that release, so skills from the same tag match the rules they read.
- **What `npx skills update -g -y` does.** It leaves a pinned skill at its tag. An unpinned skill, installed with the lines above, moves to the default branch.
- **Moving a pin.** Run the same command at the new tag. Only the skills that command names with `-s` move; the others stay at their old tag.
- **What a tag holds.** A tag holds the skills that release had, so a skill added later is not in it. `work` first ships in the release after v0.9.31. At an earlier tag, name the skills that tag's own `skills/README.md` installs instead: at v0.9.30 and v0.9.31, `-s ask-loop -s conduct -s to-queue -s merge-check -s sweep-follow-ups`; at v0.9.29, `-s conduct -s issues-to-prd -s merge-check -s sweep-follow-ups`, since `conduct` there routes to `issues-to-prd`.

## Tests

`evals/<skill>/<case>/` holds each skill's test cases in the layout `claude plugin eval` reads (a prompt, a simulated `world.md`, and one grader per assertion). They are rehearsals: GitHub is simulated, so a run makes no call. `tests/skills.test.ts` holds each case to that layout.
