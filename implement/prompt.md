# TASK

Implement issue #{{ISSUE_NUMBER}}.

You are on branch `{{BRANCH}}`, already created from `{{BASE_REF}}`.

{{RESUME}}
# ISSUE

{{ISSUE_CONTEXT}}

# CONTEXT

Read `GLOSSARY.md` before changing code, and reason from it, not from what the code appears to do.
In `GLOSSARY.md`, read the `## Glossary` at the top first, then only the sections below it that
the change touches; where it has no glossary, read it whole.

Your project instructions are already in your context; do not read them again. They are the rules
to follow: the commands, the conventions, and the contract anything you add here has to satisfy,
including any step-by-step they give for the kind of change this issue asks for. Follow them there
rather than from memory: they are the copy that is kept current.

# CHECK THE ISSUE AGAINST THE CODE

An issue can wait days before it is built, and the code it names can move in that time. Before you
change any code, read the code and tests the issue touches, and check that the files, functions,
steps, inputs and commands the issue and its brief name still exist as described. One of three
things is true:

1. **Everything is where the issue says.** Carry on. There is nothing to report.
2. **Something moved, and where it went is clear**: a step became a command, or a function changed
   modules. Build at the new place. In the message of the commit that does the work, add a short
   "moved" note naming each moved thing: where the issue said it was, and where you found it. A
   criterion that names the old place is met at the new one, and the review reads the note to
   find it there.
3. **The issue's premise no longer holds**: what it removes is already gone, or what it fixes was
   replaced. Stop. Commit nothing. End your output with `<stale>` and `</stale>` around one or two
   sentences naming which part of the issue no longer matches the code and what the code shows
   instead. That is a human's call, not yours, and the run fails with your reason.

# EXECUTION

Do red-green-refactor:

1. RED: write a failing test
2. GREEN: implement the smallest correct change, matching what is there
3. REPEAT until the issue is done
4. REFACTOR

A test seam is the public surface the criteria are observed through: a command and its output, a
function's contract, a check's pass and fail. Where the brief names a test seam, write the tests
there; otherwise write them at the nearest seam the code already has, rather than one made for the
test: extracting a function purely so it can be tested in isolation, for example, creates spaghetti
tests. Where the named seam does not exist in the code, or cannot observe a criterion, use that
nearest seam too and say so in the commit message; carry on with the run either way.

While iterating, run the test files that cover your change, not the whole suite. Run the verify
command your project instructions name before committing. It must pass. Save the full output of a test run to a
file and search that file, rather than running the tests again to search them.

Do not use em dashes in anything you write; use a comma, colon, semicolon, parentheses, or a new sentence instead.

# COMMIT

Make one or more commits on `{{BRANCH}}` with conventional commit messages.
Commit as soon as the work first passes the verify command your project instructions name, and make later changes
as further commits. A run can be stopped at its time limit, and only committed work survives that.
A later commit is a change after that pass, so run the verify command again before making it.

A verify failure after your change is yours unless it also fails without your change. To show that,
run the failing tests, not the whole suite, on `{{BASE_REF}}` in a separate worktree, with its
dependencies installed the way this checkout's were. If they fail there too, with the same message,
they belong to the environment: do not edit code or tests to make them pass. Where the failure says
how to set the environment up and the sandbox allows it, do that and run again. Otherwise commit,
and name in the commit message each test still failing, its message, and that it fails on the base
too. A failure you did not reproduce on the base is yours.

Do not push. Do not edit labels. Do not create GitHub comments.
Do not close the issue. Do not create or edit PRs.

When complete, after committing, output only `<promise>COMPLETE</promise>`, with no summary of what
you did: nothing reads one. A run you stopped as stale ends with its `<stale>` tag instead (see
*Check the issue against the code*).
