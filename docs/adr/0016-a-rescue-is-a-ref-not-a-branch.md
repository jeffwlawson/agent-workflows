---
status: accepted
date: 2026-12-02
---

# A rescue is a ref, not a branch

A stopped `fix`, `implement` or `implement-prd` run saves its commits for the next run to resume
from (#303, #270). They were saved on a branch, `agent/rescue/<kind>-<n>`, pushed with the loop's
App token, on the reasoning that "nothing runs from there". That holds only where no workflow runs
on a push to an arbitrary branch. A workflow with `on: push` and no branch filter, or a `create`
trigger, runs **the workflow files in the pushed commit**, with the repository's secrets, and an App
installation token's pushes start runs. So a protected-path change publish refused, such as an
edited `.github/workflows/ci.yml`, ran anyway the moment it was saved, in exactly the repositories
where it mattered (#924).

## Decision

**A rescue is saved on a ref under `refs/agent-rescue/`**: `refs/agent-rescue/fix-<pr>`,
`refs/agent-rescue/issue-<n>` or `refs/agent-rescue/prd-<parent>`, and a set-aside rescue kept
before it is overwritten (#578) beside it, as `<rescue>-set-aside-<sha7>`. The reusables and the
service hand it in as `RESCUE_REF`, a full ref name, which replaces `RESCUE_BRANCH`. A command
handed a `RESCUE_REF` outside that namespace stops rather than push there.

The evidence is the probe recorded on #924, run by hand on a scratch repository whose one workflow
ran on `push` with no filter, `create` and `delete`:

- A branch push started a run within seconds. A push of a commit that edits the workflow file to
  `refs/agent-rescue/<name>`, by git or the git refs API, by a maintainer's login and by the loop's
  App installation token, started none, and neither did deleting it. GitHub documents `push`,
  `create` and `delete` for branches and tags only.
- The ref is fetched by name, and its tip is read with `GET git/ref/agent-rescue/<name>`. The
  branches API, the branch list and a plain clone do not show it; `git ls-remote` and
  `git/matching-refs` do.
- The compare API and the compare web page work for a commit reachable only from it, so a stop
  comment can link the rescued commits' diff by sha.
- It is deleted with `git push origin :<ref>` or `DELETE git/refs/<name>`, and nothing collects it
  otherwise, as with a branch.

**The stop comment says where the work is and how to handle it**: the ref, a compare link from the
commit the rescue builds on where the command knows the server and repository (on Actions; the
service sets neither), and how to fetch, list and delete it, since no branch list shows it.

> **Changed 2026-12-04 (#972):** the service now sets both the server and the repository, so its
> stop comment links the rescued commits' diff too.

## Alternatives

- **A branch in a separate repository with Actions disabled**: fires nothing and stays a normal
  branch, but needs a second repository per adopter, with the App installed on it and Actions kept
  off. A lot of setup for the result a ref gives.
- **An Actions artifact**: fires nothing, but expires within 90 days, shows no diff, and the service
  has no Actions run to attach one to, so it breaks resume there.
- **The service's own storage**: fires nothing, but has no GitHub view and splits the two
  orchestrators.

## Consequences

- Rescues an earlier release saved on `agent/rescue/*` branches are not read again. A stale rescue
  is only lost work, never a run, so the release asks adopters to delete those branches by hand
  rather than migrating them.
- `refs/agent-rescue/` is a namespace of ours in every repository the loop serves. A run that
  succeeds deletes its rescue; one never resumed stays until a person deletes it, as a branch did.
