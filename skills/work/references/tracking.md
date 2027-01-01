# A tracking issue: check its rows, then work them in order

A **tracking issue** (`agent:tracking`) follows separately merged issues and PRDs, its **rows**, in **the order** its blocked-by links give. `ticket-shape.md`'s *What a tracking issue holds* owns its shape; this file is how you work one. Read it at the pinned tag before the rows, where this session has not yet (SKILL.md, *Loop docs, on demand*); a row's readiness verdict reads the readiness check the same way, a row that is a PRD reads `GLOSSARY.md` (`## Glossary`, then *The PRD chain*) the same way, and the close below reads `issue-tracker.md`.

## Read its rows

- **Rows as native sub-issues** (#1068): `issues/<t>/sub_issues`, in list order. GitHub shows their progress; the body holds the goal and any rule the rows share, and no list to keep.
- **Rows as links in its body**: the issues and PRDs its list links, in order. The list is only a view of the rows' live state (ticket-shape.md calls it the progress list).

Derive each row's state from live data, never from the list: its labels, its blockers and what it blocks, its pull request (open, merged), and its readiness verdict. Where the list and the links disagree, the links are right. Done when every row has a state and a next step.

## Check, then refresh

Run *Check* (SKILL.md) over the rows, and expand from them as plan.md says. Then, for rows held as links, **refresh the list**: the one write that needs no yes, since it records what is already so. Log the session entry first (ledger.md).

- Replace only the list and its refreshed time. Read the body again just before writing, and keep everything else in it.
- An issue that `/to-tickets` made a PRD of is replaced by that PRD, in the same place.
- A row whose verdict is no stage (stopped, parked, waiting on its reporter, or a person's to build) keeps the stage it had, and its next step says what gets it moving.
- A wait no link records (a release, say) is kept until it is met.
- A row whose order, membership or label should change is a proposal (plan.md), not part of the refresh.

Rows held as sub-issues need no refresh. Done when the list, where there is one, matches live state.

## Propose, then work the rows

The proposal (plan.md) names the frontier from the rows: the first rows whose verdict is Ready, with no open blocker, that conflict with nothing in flight. One ready row is enough to start. It lists what waits on the maintainer: each such row with its command (`/grill-with-docs #N`, `/to-tickets #N`), and which can run in parallel sessions. With no ready row, say so, name the first command the maintainer should run, and stop.

On the yes, build as session.md says, with these rules:

- **Pass over a row that is not ready**, and go on to the next row it does not block. Pick it up once its readiness check says Ready: look again after every merge and at every checkpoint.
- **At every checkpoint, list what waits on the maintainer**: each such row, with its command.
- **Update a row as it moves**: building, pull request open, merged. With links, refresh the list; with sub-issues, GitHub does it. Adding, dropping or reordering rows is a question for the maintainer.
- **Each row keeps its own merge decision.** The rows are never merged, or delegated for merging, as one thing unless the maintainer says so in those words.

Done when every row has merged: say so, and offer to close the tracking issue, comment first as `issue-tracker.md`'s *Close* says.
