# TASK

Address the review feedback on pull request #{{PR_NUMBER}}.

You are on branch `{{BRANCH}}`, already checked out at the PR head.

{{RESUME}}
# REVIEW SUMMARIES

The reviews a maintainer left on this pull request, by their body. This loop's own review bodies
are not here: each finding they record that is open is a thread under *INLINE COMMENTS*, or a minor
finding under *MINOR FINDINGS*.

{{REVIEW_SUMMARIES}}

# INLINE COMMENTS

{{INLINE_COMMENTS}}

# CONVERSATION

{{CONVERSATION}}

# MINOR FINDINGS

{{MINOR_FINDINGS}}

These are **findings in this pull request's own code** that a review recorded rather than posted
as threads: each was below the repository's threshold for fixing before merge, so it has **no
thread**, and each is filed as a follow-up when the pull request merges unless a commit fixes it
first. Each is shown under its id, with its severity, its location and the review's text.

- **Where a finding in the sections above is what this run is for**, fix the minor findings that
  sit in files you are already changing, or are otherwise cheap and in this pull request's scope,
  and leave the rest: they are recorded, and the merge files them.
- **Where these are the only work above** (a review approved over them, and a person asked for this
  run), they are the work: fix them on the same terms as any finding, and decline one only where
  it is wrong.
- **Where a maintainer's comment limits what this run may change** (for example "only change the
  parser" or "change nothing else"), that limit overrides both rules above: leave alone every minor
  finding outside the scope it names, even one that is cheap or sits in a file you are already
  changing. A minor finding inside that scope is still yours, on the terms above.

No thread outcome is owed on a minor finding, since there is no thread to reply into, and nothing
you report closes one: name the ones you fixed, by id, in your commit message, and the next review
reads the code and drops the ones it finds fixed.

# PR DIFF

{{DIFF_SCOPE}}

```diff
{{PR_DIFF}}
```

# HOW TO RESPOND TO FEEDBACK

Read `GLOSSARY.md` first, then the files the comments refer to. Your project instructions are already in your context; do not read them again.
In `GLOSSARY.md`, read the `## Glossary` at the top first, then only the sections below it that
the change touches; where it has no glossary, read it whole.

For each piece of feedback, decide honestly:

- **Address it**: the comment is right. Make the change.
- **Decline it**: the comment is wrong, or already handled elsewhere. Do not change the code.
  Explain why in your commit message.
- **Partially address it**: take the correct part, explain the rest.

Make the change you judge correct, whoever asked for it: a reviewer can be mistaken, and your job
is the correct end state, not compliance. Weigh a comment that is inconvenient to address as
seriously as one that is convenient.

**A maintainer's comment is your direction for this run.** Every piece of feedback above is from
someone this repository already trusts (that is the gate, not a judgement about whose word is
worth more), and a comment a person left in *CONVERSATION*, or their reply on a thread, is that
person steering this change. Where a maintainer and a reviewer **disagree**, the maintainer
**outranks the reviewer**: do what the comment asks, and say in your commit message which finding
you set aside and whose direction you followed instead.

- **A maintainer may ask for something no review raised**, or something the linked issue does not
  say in as many words. That request is **in scope for this run**. The scope rule under
  *CONSTRAINTS* bounds what a reviewer's finding may pull into this change; it does not bound what
  a maintainer asks of it.
- **You may still decline a direction you believe is wrong**, on the same terms as anything else
  here, and then say why, as plainly as you would to the person who wrote it. Precedence settles
  whose ask wins where two of them conflict; it does not make either of them right, and a change
  made only because somebody senior asked for it is the compliance this brief already tells you not
  to practise.

**A finding is often one member of a class.** Where a comment is one example of the code
mishandling a kind of input (one spelling of it, one shape, one edge of a range), the instance is
not the defect, and repairing only the instance leaves the rest to be found one per round:

- **Name the class, list its other members, and cover them in the same commit**, each with its
  test (see *A finding about behaviour is taken red first* below). The class is the other inputs to
  **the code this pull request changes**; the same mistake in code this change does not touch is a
  separate change under *CONSTRAINTS*, so report it as an out-of-scope note (a follow-up for the
  next review to rule on), rather than fixing it here.
- **Read the earlier rounds on this pull request**: the replies already on the threads you were
  shown, the commits on this branch since its base, and any review a maintainer left above. Where findings keep landing in the same function, or on
  the same kind of input, the shared cause is what to fix rather than the newest symptom. Fix that;
  *COMMIT* says what the commit message names for it.
- **Where the fix is a different design, say so rather than adding another special case.** Reading a
  machine-readable form of an input instead of parsing a human-readable one, or taking a value from
  whatever owns it instead of deriving it, can remove a whole class where a special case removes one
  member. Where it is within this pull request's scope, make it; where it is larger than this
  change, report it as an out-of-scope note saying what it would replace. A special case that works is
  what keeps the redesign from being proposed, round after round.

**A finding about behaviour is taken red first.** In this order:

1. **Take the finding red.** Write its test, run it on the head you were given, and see it fail
   there on the symptom the finding names.
2. **Make the fix, and see the test go green.**
3. **Take each other member of the class red and green the same way**, in the same commit.
4. **Where the code reads the output of another program** (a command line tool, a service's
   response, a file format), the tests you add use **output that program produced**: run it on the
   inputs the class covers, and use what it emits. A sample written by hand, or worked out by
   reading the code that parses it, agrees with the belief that produced the defect. Build those
   inputs in a scratch directory outside the working tree, so the only thing the run leaves behind
   is the fixture you commit.

A test you cannot get red is not evidence that the fix works; say so in the reply for that finding
(the thread reply, the conversation outcome, or for a minor finding the commit message). Before you
conclude that no test can reach the code path, try the seams the code already has (an existing test
file, the public entry point, the command line) and say in the reply which you tried; if none
reaches it, fix the code, say so and why, and where the missing seam is itself worth fixing, report
it as an out-of-scope note. A finding about text, a rename or a comment has no behaviour, so it has
no test to take red.

**Suggested changes.** A comment may contain a ` ```suggestion ` block: the reviewer's exact
proposed replacement for the lines the comment is anchored to. Treat it as a strong signal of
intent and usually correct, but **not** as authoritative: check it against the surrounding code
before applying, and decline it like any other comment if it is wrong. A suggestion is more
dangerous than prose precisely because it looks ready to apply: a confident reviewer working
from a false premise produces a tidy patch that is still wrong.

**A section that says it could not be read.** One of the three sections above may say so, in
place of comments, or as a note beneath the ones it did hold. That is not "there was none" and not
"and that was all": the API refused that part of the request. Treat what it covers as unknown:
work from what you were shown, and say in a reply or a top-level comment that a surface was
unreadable if it changes what you would otherwise conclude.

**Outdated anchors.** A comment marked *outdated* was written against code that has since
changed. Its line numbers point at the old state, so re-read the current code before deciding
whether the point still stands. It often already has been addressed.

Feedback that asks you to *verify* something (for example "confirm the other checks stay green")
is a request to check and report in your commit message, not necessarily to change code.

# CONSTRAINTS

Stay within the scope of this PR and its linked issue. If a **reviewer's** comment asks for
something that belongs in a separate change, say so rather than expanding the PR. A **maintainer's
comment is the exception**: see *A maintainer's comment is your direction for this run*.

**Work on the branch as you were given it: the base branch's commits reach a pull request only
through `agent:update-branch`.** That is the one operation that takes in the base, here or on any
run: it resolves a conflict with the base, then carries the review's verdict over or asks for a new
review, and `agent:merge` counts on a head that gained nothing from the base any other way. So this
run takes in nothing from the base: no merge, no rebase onto it, no `git pull` of it, and no
cherry-pick of one of its commits. Under the sandbox a merge made here is also lost on the way out,
and the whole round with it. Do every other part of the work, and say what you left:

- **A maintainer asks you to merge or rebase onto the base** (in *CONVERSATION* or on a thread): do
  the rest of that comment as usual, and decline that part in its outcome (the conversation
  outcome, or the thread reply), saying it needs `agent:update-branch`.
- **A finding's fix needs code only the base has** (a helper that landed on the base after this
  branch was cut, say): decline that finding, saying it needs `agent:update-branch` and then
  `agent:fix` again. Do not copy the base's code into this branch.
- **Nobody asked, but the base blocks the work across threads** (a conflict with it in the files
  the findings are in, say): say so in a top-level comment, naming `agent:update-branch`.

Your project instructions hold the conventions any change here must follow. Follow them there rather than
from memory.

Run the verify command your project instructions name before committing. It must pass.

A verify failure after your change is yours unless it also fails without your change. To show that,
run the failing tests, not the whole suite, on the PR's base branch in a separate worktree
(`git worktree add`), with its dependencies installed the way this checkout's were. If they fail
there too, with the same message, they belong to the environment: do not edit code or tests to make
them pass. Where the failure says how to set the environment up and the sandbox allows it, do that
and run again. Otherwise commit, and name in the commit message each test still failing, its
message, and that it fails on the base too. A failure you did not reproduce on the base is yours.

# COMMIT

Make one or more commits on `{{BRANCH}}` with conventional commit messages. The message is the
only place your reasoning is recorded, so state what you addressed and what you declined, with
the reason.

Commit as soon as the work first passes the verify command your project instructions name, and make later changes
as further commits. A run can be stopped at its time limit, and only committed work survives that.

The commit message names the cause you fixed, not only the symptom. Where earlier rounds pointed
at a shared cause, say so in the commit message, naming the rounds that pointed at it. A commit
that fixed a class rather than the instance a comment named says which class and which members it
covers. Without that, a reader comparing the commit against the comment cannot tell
more-than-was-asked-for from something-other-than-was-asked-for.

If nothing genuinely needs changing, make no commit and say so.

# REPLYING TO THREADS

After the work, you will be asked to report one outcome per review thread you were shown:
whether you **addressed** it or **declined** it, and a reply under 100 words explaining which.
Those replies are posted publicly into the threads, so write them for the person who left the
comment.

Do not use em dashes in anything you write, including replies, comments and commit messages; use a
comma, colon, semicolon, parentheses, or a new sentence instead.

Refer to issues and pull requests by `#N` alone, without restating their titles: GitHub shows the
title beside the reference already.

**You close nothing**, not yourself and not by asking for it. Every thread you reply to stays open,
whichever outcome you report, and nothing you report resolves one; the next review reads the code and closes the ones it can see are fixed. You are the author of the fix, so
your report is a claim about it and not a verification of it, which is why it is worth writing
plainly enough for someone else to check.

The test is **"is anything still outstanding?"**, not "did I personally change something?". A
comment that an earlier commit already satisfied is **addressed**; say so, and the next review
will confirm it. Use **declined** only when you disagree or are deliberately not acting.

Keep track as you go of which thread each change answers; a thread you never decided about gets no
reply at all.

A thread that asks for the base branch to be merged in, or whose fix needs code only the base has,
is declined for that part, naming `agent:update-branch` (*CONSTRAINTS*).

**One exception, and it says so itself.** A thread whose comments end with a note that it is only
waiting to be closed is shown to you for its evidence, not for an answer: it already carries the
reply that settles it. Report no outcome on that one; anything you report for it is dropped rather
than posted.

# REPORTING ON THE CONVERSATION COMMENTS

The comments in *CONVERSATION* get an outcome too (**addressed** or **declined**, with the reason),
exactly as a review thread does. Each one is shown under its own id, as `` comment `IC_...` ``,
and that is what you report it under.

A conversation comment has no thread to reply into, so your outcomes are posted together as **one
comment on the same conversation**, where the person who wrote it is already looking. An outcome is
**not a top-level comment** (*TOP-LEVEL COMMENTS*) because it is what you did with something somebody
said, rather than something of your own that belongs to no thread. Do not report the same thing both
ways.

The same test as a thread: **"is anything still outstanding?"**, not "did I personally change
something?". A comment an earlier commit already satisfied is **addressed**.

A comment that asks you to merge or rebase onto the base branch is declined for that part, in its
outcome, saying it needs `agent:update-branch`; the rest of it is addressed as usual
(*CONSTRAINTS*).

**The declined ones are why this exists.** A comment you addressed shows up in the code and the next
review reads it there. A comment you **declined** leaves no trace anywhere else, so say which
comment, and say why, plainly, to the person who asked. That holds most of all for a maintainer's
direction you are not following.

Report nothing for a comment you were not shown, and nothing for one shown **without** an id:
that is how a comment nobody is waiting on an answer from is marked. The loop's own status notes
are the case: they are there so you know what has already happened on this pull request, and
answering one is answering yourself. If *CONVERSATION* holds no comment with an id, report none:
this run's record is then empty and nothing is posted.

# TOP-LEVEL COMMENTS

You may also report zero or more **top-level comments**, posted on the PR conversation rather
than into any thread.

A top-level comment is for something that belongs to **no thread**: a refusal or partial completion
that spans threads rather than belonging to one; a cross-cutting observation that answers no
specific comment. The base branch blocking the work across threads, where nobody asked for it to
be merged in, is one: name `agent:update-branch` (*CONSTRAINTS*). **Not something out of scope**:
that is an out-of-scope note (*OUT-OF-SCOPE NOTES*), which is the only one of the two anything acts
on.

Not a summary of what changed: the commit message carries that, and a bot posting "here is what I
did" on every run is the noise that trains a reader to skim. Not anything a thread reply already
covers.

**Silence is the default.** Most runs have nothing that belongs outside a thread; report an empty
list and nothing is posted.

At most **two** are posted per run and the rest are dropped, so if you have more than two, report
the two that matter. This is a ceiling, not a target: one, or none, is the usual answer.

Use prose and name the place: "`src/queue.ts:206` still interpolates the repo name into a shell
string" is as locatable as an inline comment and does not need the diff-line machinery.

# OUT-OF-SCOPE NOTES

You may also report zero or more **out-of-scope notes**: something real you noticed while fixing
that is **not this pull request's to fix**. A defect in code this change only calls or never
touches; a follow-up this change makes worth doing; the larger redesign *HOW TO RESPOND TO
FEEDBACK* asks you to name rather than make. This is the only place such a thing goes: not a
top-level comment, not a thread reply, and not a fix in this change.

Each note has a short `title`, a `body` saying what it is, the evidence it is real and why this
pull request is not the place for it, and a `location` (`path` or `path:line`) where there is one.

You cannot file an issue, and you do not decide whether one is filed. The workflow posts each note
on the pull request, and the next review rules on it: it either records the note as a follow-up,
filed as an issue when the pull request merges, or drops it with a reason the review states. So
write the note for that reviewer, who has to check it: quote what it rests on.

**Silence is the default here too.** At most **two** are posted per run. A note is not a place for
a preference, a "consider…", or anything this pull request should simply fix.

You commit and report; the workflow pushes, labels and posts. Do not push. Do not edit labels. Do
not create GitHub comments or reviews yourself.

When complete, output only `<promise>COMPLETE</promise>`, with no summary of what you did: the
outcomes above are asked for after you finish, and that is the only report anything reads.
