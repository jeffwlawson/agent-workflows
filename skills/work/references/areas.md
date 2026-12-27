# Gather: the scan, and an area

An **area** is a set of open issues worth ordering together: they change one part of the system, or serve one aim, usually one top-level folder or a part the repo's `CLAUDE.md`, `AGENTS.md` or `GLOSSARY.md` names.

## Nothing given: the scan

1. **Read every open issue**: title, body, labels, native links. Leave out `parked` issues, `wayfinder:*` tickets and sub-issues of a PRD. Read what is in flight (any `agent:*` trigger label on, any loop run in progress) and the open pull requests.
2. **Count three things**: the tasks the readiness check would call Ready with no open native blocker; the open tracking issues (`agent:tracking`) with a row not yet merged; the follow-up issues (`pr-follow-up`, or *Minor findings from #…*) with no comment carrying a check marker (verify.md) since they were filed, or since the last commit to the files they name. Counting is not checking: read no finding against the code yet.
3. **Cluster the rest by what each issue would change**, reading the body, not the title. Name each area in the words of the repo's glossary. Count a tracking issue as an area already ordered: name it, and offer to work it.
4. **Order the areas by these signals**, the first that separates two deciding it:
   1. open bugs in it;
   2. issues in it that block others;
   3. escapes logged against it in the ledger, where there is one (ledger.md);
   4. the tier an open `wayfinder:map` gives it.
5. **Open with one verdict line**, then the top three to five areas, each with its issues and the evidence under each signal, linked:

   > 3 tasks ready to build, 1 tracking issue in progress (#940, 2 of 4 rows merged), 8 follow-up issues not yet checked. Which do I take: the ready work, #940, the follow-ups, or one of the areas below?

   Give no score: the maintainer picks, and the evidence is what they pick on. Say how many open issues fell in no area shown.

Done when the verdict line and the areas are sent. Write nothing, and wait for the pick; the pick is the seed.

## An area named: gather its members

Search all three ways, since each finds what the others miss:

- **By concept**: list the glossary terms, the old names and the plain words for what the area does, and search titles, bodies and comments for each. An issue that names no file is found only here.
- **By file**: the files the members name, then every open issue and open PR naming one of them.
- **By link**: each member's blockers, what it blocks, its parent, the issues its body and comments mention, and any open map that lists it.

Repeat with each new member until a round adds none. Show the maintainer the list before checking it: each issue in one line, with how it was found, and the near misses left out with the reason. Done when their changes to the list settle the set.
