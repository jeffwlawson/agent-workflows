---
status: accepted
date: 2026-12-01
---

# Per-repository settings head toward a file in the repository

A repository's settings for the loop are GitHub repository variables today: the models, the
efforts, the time limits, the fix-round budget, `AGENT_SETUP` and `AGENT_VERIFY`
(`REPOSITORY_VARIABLES`, `service/job.ts`). [ADR 0012](./0012-the-box-is-the-version-a-repository-holds-configuration.md)
made them part of the *repository contract*, and #514 was about to move the red check's settings
there too. Map #908 (*going live*) aims at a loop other people can run on the agent they pay for, with
the design open to git hosts other than GitHub, and a repository variable exists on GitHub alone.

## Decision

**Per-repository settings move to a file in the repository, read from the base branch.** It is
never read from the pull request's head, so a pull request never configures its own run: the same
rule `REVIEW.md` follows since #896. A file moves with the repository to any host, is reviewed and
versioned like the code it configures, and reads the same under both orchestrators. The name, the
format, the path and the precedence against the dispatcher's fleet defaults are #910's to settle.

**Not every setting moves.** What only a host should decide stays out of the file, and nothing
in a repository can override it: credentials, model endpoints, the loop's identity, the egress
allowlist, and anything the box installs as root, which ADR 0012 already refuses.

**The commands are an open question.** `AGENT_SETUP`, `AGENT_VERIFY` and the red check's command
run code. ADR 0012 kept `AGENT_SETUP` an admin-only variable because "a file in a repository is
changed by any pull request". Reading from the base branch answers most of that, but it moves the
right to change a command from the repository's admins to anyone who can merge, which is the same
people on a repository with one maintainer and not on a team. Whether the commands move, and with
what guard, is #910's to decide; until then they stay variables.

**Until the file exists, a new per-repository setting may still be a repository variable**, since
there is nowhere else to put it. Whoever adds one adds its name to #910's list of variables to
migrate, in the same change.

**ADR 0012's repository contract carries over to the file**: a new key is optional with a default,
a renamed one is read under both names for a release with a warning, and the move itself is a
per-repository `Adopter-Action`. Where ADR 0012 lists "its repository variables" among what a
repository holds, read "its settings file and, until each is migrated, its repository variables".

## Cost

A migration with a release of both names for each variable, `doctor` and `init` taught the file,
and an Actions reusable and a service that both read a file off the base branch rather than a
variable off the API. A setting changed in the file takes a merged pull request, where a variable
took a click: slower, and reviewed.

## Considered options

- **Keep repository variables.** Rejected: GitHub's alone, invisible in the repository, and changed
  with no review.
- **Both, for good: variables and a file.** Rejected: two homes for one setting, and the question of
  which one wins on every read.
- **A file read from the pull request's head.** Refused: a pull request would choose its own
  settings, its own budget and its own commands.
