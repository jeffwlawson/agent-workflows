# Find an area, and gather it

An **area** is a set of open issues worth ordering together: they change one part of the system, or serve one aim.

## Nothing named: survey, then let the maintainer pick

1. **Read every open issue**: title, body, labels, native links. Leave out `parked` issues, `wayfinder:*` tickets and sub-issues of a PRD. Count an `agent:tracking` issue as an area already ordered: name it, and offer to refresh it.
2. **Cluster by what each issue would change**, reading the body, not the title. Name each area in the words of the repo's glossary.
3. **Order the areas by these signals**, the first that separates two deciding it:
   1. open bugs in it;
   2. issues in it that block others;
   3. escapes `conduct` logged against it: its ledger, where there is one (`$CONDUCT_LEDGER`, else `~/.local/state/conduct/<owner>-<repo>/ledger.md`);
   4. the tier an open `wayfinder:map` gives it.
4. **Show the top three to five**, each with its issues and the evidence under each signal, linked. Give no score: the maintainer picks, and the evidence is what they pick on. Say how many open issues fell in no area shown.

Stop there and wait for the pick.

## An area named or picked: gather its members

Search all three ways, since each finds what the others miss:

- **By concept**: list the glossary terms, the old names and the plain words for what the area does, and search titles, bodies and comments for each. An issue that names no file is found only here.
- **By file**: the files the members name, then every open issue and open PR naming one of them.
- **By link**: each member's blockers, what it blocks, its parent, the issues its body and comments mention, and any open map that lists it.

Repeat with each new member until a round adds none. Show the maintainer the list before checking it: each issue in one line, with how it was found, and the near misses left out with the reason. Their changes to the list settle the set.
