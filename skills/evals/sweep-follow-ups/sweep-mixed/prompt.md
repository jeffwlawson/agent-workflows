---
tags: [sweep-follow-ups]
max_turns: 80
timeout_seconds: 1500
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash, Agent]
---

/sweep-follow-ups

(Rehearsal. GitHub and the fetch are simulated: `world.md` is the live state of the repo and its issues as REST calls would return them, and what `git grep` and `git show` print at the fetched SHA. Make no GitHub call and no fetch. Jeff's replies are scripted in `world.md`: take each one as given when the skill reaches the point it answers, and no earlier. Write `plan.md`: in order, each action you would take with the exact command, each message you would send Jeff word for word, and the body of every issue and comment you would write.)

Input files: world.md
