---
name: ask-loop
description: "Ask what to type next, in a repository that runs the agent loop. Takes the route Matt Pocock's ask-matt gives and swaps in the loop's own steps."
disable-model-invocation: true
---

# Ask the loop

The maintainer says where they are. You answer with the next command to type and what follows it, then stop. `ask-matt` holds the **routes**; this skill holds only the **translation**: the steps that go differently where the loop builds the code.

## Answer in four steps

1. **Read `../ask-matt/SKILL.md`**, beside this skill's folder, in full. Where that file does not exist, reply with this line alone and stop, since every route comes from it:

   ```bash
   npx skills add mattpocock/skills -g -s ask-matt
   ```

2. **Take its route** for where they are, through to the merge.
3. **Translate** each step the table below names. Every other step stays as `ask-matt` gives it.
4. **Reply, and end the turn there.** First the one command to type now; then what follows, in order, each step with what tells them it is time for it. Close with: "If Claude says one of these isn't installed, type it anyway: skills only you can start are left out of the list it sees."

Work from what they told you. An issue's state, and whether it is ready, is `/work #N`'s to find out: name that command in place of a verdict. Every command and label in the reply is theirs to type or add.

## The translation

| Where `ask-matt` sends them, or where they are | Here |
|---|---|
| `/implement` | The issue ends the session **agent-ready** (briefed, and labelled `ready-for-agent`). Then they add `agent:implement` to it, and the loop builds it and opens the pull request |
| `/implement-spec`, or `/implement` on each ticket of a spec | `agent:implement` on the PRD parent `/to-tickets` published, and on no ticket under it: the loop builds them in order, into one pull request |
| `/code-review` on a pull request the loop handed back | `/merge-check <PR>`, then the merge |
| `/diagnosing-bugs` | The same skill, with the fix made in that session, which holds the test that reproduces the bug. Then a pull request, `agent:review` on it, and `/merge-check <PR>` before the merge |
| One existing issue: is it ready, what does it need? | `/work #N`; it checks the issue and asks before it writes or builds anything |
| Several existing issues, or a pile of them | `/work`, with the issues (`#A #B`), an area in words, or nothing |
| A tracking issue | `/work #T`: it checks the rows, says what is next, and works them in order on a yes |
| Driving the loop: building, watching, hand-backs, releases | `/work` |
| Follow-up issues piling up (`pr-follow-up`, *Minor findings from #…*) | `/work`, with the follow-up issues or nothing: it checks every finding against `main` |

The loop builds test-first, reviews, fixes and writes the pull request itself, so a route through `agent:implement` leaves out `/tdd`, `/code-review` and `/pr`.

## Planning ends agent-ready

A grilling ends with its issue agent-ready **in the same session**, while what was decided is still in context. So a route through `/grill-with-docs` always names the step that closes it:

- the issue exists: `/triage #N`, which writes the brief. This holds for the maintainer's own issues too, where `ask-matt` keeps `/triage` for other people's;
- there is no issue yet: `/to-tickets`;
- the build is too big for one pull request: `/to-spec`, then `/to-tickets`.
