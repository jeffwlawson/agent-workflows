# Gather: the scan, and an area

An **area** is a set of open issues worth ordering together: they change one part of the system, or serve one aim, usually one top-level folder or a part the repo's `CLAUDE.md`, `AGENTS.md` or `GLOSSARY.md` names.

## Nothing given: the scan

The scan is its own session. It reads broadly, since the session is disposable and its context is dropped once the pick is made; it checks, plans and builds nothing. It reads the repo's rules and the ledger, not the loop's docs (SKILL.md, *Before the first action*). It ends in two outputs, each asked as its own question: the structural fix proposal (step 6) and the seed handoff (step 7). The work session starts from the handoff alone.

1. **Read every open issue**: title, body, labels, native links, and the closed issues they link or mention. Leave out `parked` issues, `wayfinder:*` tickets and sub-issues of a PRD. Read what is in flight (any `agent:*` trigger label on, any loop run in progress) and the open pull requests.
2. **Count three things**: the tasks labelled ready for the agent (the repo's own triage label for it) with no open native blocker; the open tracking issues (`agent:tracking`) with a row not yet merged; the follow-up issues (`pr-follow-up`, or *Minor findings from #…*) with no comment carrying a check marker (verify.md) since they were filed, or since the last commit to the files they name. Counting is not checking: read no finding against the code, and run no readiness check; the work session does both.
3. **Cluster the rest by what each issue would change**, reading the body, not the title. Name each area in the words of the repo's glossary. Leave out of the areas what step 5 already offers, so no issue is offered under two numbers:
   - **a tracking issue and every row in its list**: the tracking issue has ordered them, and step 5 offers it under *Continue in-progress work*;
   - **a follow-up counted in step 2**: step 5 offers the lot under *Sweep follow-ups*.

   A **ready task** counted in step 2 and not a tracking issue's row stays in its area as a member, since it is evidence for the area's signals; name it there by the number it has under *Build something ready* rather than offering it again.
4. **Order the areas by these signals**, the first that separates two deciding it:
   1. open bugs in it;
   2. issues in it that block others;
   3. escapes logged against it in the ledger, where there is one (ledger.md);
   4. the tier an open `wayfinder:map` gives it.
5. **Present numbered choices in priority order.** Open with a summary that names the three counts from step 2, says which looks highest-leverage, and invites the pick — a briefing, not a command. Then four groups, each with a heading, in this fixed order:

   1. **Continue in-progress work** — tracking issues with rows still open. Finish before starting.
   2. **Build something ready** — each task on its own numbered line.
   3. **Sweep follow-ups** — the count and what checking them does.
   4. **Dig into a backlog area** — the top three to five areas from step 4, each with its issues and the evidence under each signal, linked. Say how many open issues fell in no area shown.

   Number every actionable choice flat across all groups (1, 2, 3 …) so the maintainer can answer with one number. Omit a group that has nothing in it. Give no score: the evidence is what they pick on.

   > The board has 3 tasks ready to build, 1 tracking issue still in progress (#940, 2 of 4 merged), and 8 follow-up issues unchecked. #940 is closest to done but its remaining rows need triage, so a ready task might be a better use of this session. Here's what's available.
   >
   > ### 1. Continue in-progress work
   > **#940** — tracking issue, 2 of 4 merged. …
   >
   > ### 2–4. Build something ready
   > 2. **#956** (bug) — …
   > 3. **#952** (bug) — …
   > 4. **#643** (enhancement) — …
   >
   > ### 5. Sweep follow-ups
   > **8 follow-up issues** — created by loop runs, not yet triaged or dismissed.
   >
   > ### 6–8. Dig into a backlog area
   > 6. **Loop mechanics** — …
   > 7. **Service & deploy** — …
   > 8. **Prompts** — …

   Write nothing, and wait for the pick; the pick is the seed. Note, while reading, what the graph gets wrong: a blocker named in prose with no native link, a label that contradicts the body, two issues asking for the same change.
6. **The structural fix proposal**, once the pick is made, where step 5's reading found any: the missing blocked-by links, the label corrections and the duplicates to close, one line each with its evidence linked. Ask for it as its own question, never bundled with the pick; a yes to a bundle that held it is no yes to it. Until that yes every fix is a recommendation. On the yes, apply only what it listed ([github.md](github.md)), log a session entry at the first write (ledger.md), and read each write back. The scan reads nothing more once this proposal is answered.
7. **The seed handoff**: one block for the maintainer to paste into a fresh session (manual paste, for now). It holds the seed line, `/work #N` with the picked issue numbers (or the area's words, or the tracking issue), then the scan's findings that save the work session re-reading:
   - the ordering rationale: why these, and why in this order;
   - the closed issues they relate to, and what each settled or rejected;
   - the graph fixes touching them, each marked applied or still a recommendation;
   - the in-flight work and open pull requests that touch the same files.

   Not the scan's full read, and no verdict: the work session checks the seed itself. Say that the scan session is done, and that the next step is to paste the handoff into a fresh session.

Done when the handoff is sent and the structural fix proposal is answered, its yes applied and read back, or it had nothing to propose.

## An area named: gather its members

Search all three ways, since each finds what the others miss:

- **By concept**: list the glossary terms, the old names and the plain words for what the area does, and search titles, bodies and comments for each. An issue that names no file is found only here.
- **By file**: the files the members name, then every open issue and open PR naming one of them.
- **By link**: each member's blockers, what it blocks, its parent, the issues its body and comments mention, and any open map that lists it.

Repeat with each new member until a round adds none. Show the maintainer the list before checking it: each issue in one line, with how it was found, and the near misses left out with the reason. Done when their changes to the list settle the set.
