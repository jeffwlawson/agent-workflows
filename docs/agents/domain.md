# Domain docs

How the engineering skills should consume this repo's domain documentation when exploring the
codebase.

**Layout: single-context.** One `CONTEXT.md` at the repo root, with `docs/adr/` alongside it for
decisions. There is no `CONTEXT-MAP.md` and no per-package context — this is a single npm package.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root. It is the domain model: the three parts, what belongs in each,
  and the vocabulary below. It opens with a `## Glossary`: a table of each term, a one-line meaning,
  the words to *Avoid* for it, and a link to the section below that holds it. Read the glossary
  first, then only the sections your work touches, as the runner prompts do.
- **`docs/adr/`** — read ADRs that touch the area you're about to work in.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest
creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and
`/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

**The domain model is `CONTEXT.md`, whatever an upstream skill calls it.** Upstream renamed the file
to `GLOSSARY.md`, and its skills (`/domain-modeling`, `/grill-with-docs`, `/tdd`,
`/diagnosing-bugs`, and setup) now say that name. Wherever one says `GLOSSARY.md`, read
`CONTEXT.md`. Decline setup's offer to rename it: the loop's runner prompts read `CONTEXT.md` by
name, and a missing file reads as an empty one, so after the rename every agent runs on no domain
model and nothing says so. Never create a `GLOSSARY.md`; add resolved terms to `CONTEXT.md`.
`doctor` fails a checkout that has a `GLOSSARY.md` and no `CONTEXT.md` (#611).

`docs/adr/` starts at
[`0001-personal-tooling-before-productising.md`](../adr/0001-personal-tooling-before-productising.md),
which is why adopter-facing issues carry `parked`.

## Where the decisions currently live

This repo predates `docs/adr/`, and a large amount of settled reasoning is already written down
outside it. Read these before proposing that something is undecided:

- **`CODING_STANDARDS.md`** — the judgement calls for writing and reviewing code, which
  `CLAUDE.md` points to.
- **`CLAUDE.md`** — commands, conventions, and a pointer per kind of change to the file that holds
  its steps: the release mechanics are in [`releasing.md`](./releasing.md), and the *"This repo
  runs its own loop, on the last release"* decision is
  [ADR 0010](../adr/0010-this-repo-runs-its-own-loop-on-the-last-release.md).
- **`docs/parity.md`** — the numbered analysis of what the loop does and does not do. §10
  (*Invariants*) is the closest thing here to a set of ADRs, and several rules record that they
  have been re-derived and re-argued before.
- **`docs/ADOPTING.md`** — decisions expressed as instructions to an adopter.
- **`docs/platform-spec.md`**: the runner ⇄ orchestrator contract. A sentence in bold
  ***must*** or ***must not*** binds every orchestrator; a block naming one orchestrator only
  describes it.
- **`docs/friction.md`** — a dated narrative log of what went wrong. **Append; never rewrite an
  entry to match today.**
- **`docs/agents/ticket-shape.md`** — the one file in `docs/agents/` that is loop doctrine rather
  than generated configuration, and is never regenerated.

A new ADR under `docs/adr/` is the right home for a *new* decision. Don't migrate the existing
prose into one; a decision written in two places is a decision that can disagree with itself.

## File structure

```
/
├── CONTEXT.md
├── CLAUDE.md
├── CODING_STANDARDS.md
├── docs/
│   ├── adr/            ← created lazily by /domain-modeling
│   ├── ADOPTING.md
│   ├── parity.md
│   ├── friction.md
│   ├── platform-spec.md
│   └── agents/         ← this directory
└── <runner>/           ← implement/, review/, fix/, update-branch/, implement-prd/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a
test name), use the term as defined in `CONTEXT.md`. Don't drift to the words in its glossary's
*Avoid* column. A new term goes in the glossary, one row linking to the section that defines it;
`tests/context-md.test.ts` fails on a link to a heading the file does not have, and on a section
no row links to.

In particular, `CONTEXT.md`'s *three parts* distinction — **caller**, **reusable workflow**,
**package** — decides where a change belongs, and the part names are the vocabulary. A **runner**
is the part of the package that does an agent's work, not the whole of it. "The workflow"
is ambiguous between two of them; say which.

If the concept you need isn't in the glossary yet, that's a signal — either you're inventing
language the project doesn't use (reconsider) or there's a real gap (note it for
`/domain-modeling`).

## One vocabulary rule that runs the other way

**Prompts name no domain.** A runner's `prompt.md` must not use any consuming repo's vocabulary,
and must never name the gate command directly — say "the verify command `CLAUDE.md` names". A test
enforces both over the runner surface.

So the glossary rule above applies to *your* output — issues, proposals, tests, commit messages —
and stops at the prompt files, where the constraint is the opposite one.

## Flag ADR conflicts

If your output contradicts an existing ADR — or one of the invariants in `docs/parity.md` §10, or
a ***must*** sentence in `docs/platform-spec.md` — surface it explicitly rather than silently
overriding:

> _Contradicts `docs/parity.md` §10 (creation order is execution order) — but worth reopening
> because…_
