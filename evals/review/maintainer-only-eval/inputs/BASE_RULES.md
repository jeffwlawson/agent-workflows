The repository's coding standards, its `CODING_STANDARDS.md` as `main` has it (read from the base branch, not from this checkout): what good code is here. Apply them as you work *WHAT TO CHECK*; a finding may rest on one of them. Where the checkout's `CODING_STANDARDS.md` says otherwise, or there is none, these hold.

```
# Coding standards

Judgement calls for writing and reviewing code here: the rules no compiler, test or check
enforces. A rule a tool can enforce belongs in the tool.

## Fixes

- **Fix the cause, in the layer it lives in.** A change that makes a symptom go away without
  explaining it (a special case, a retry or sleep, a cast, a caught-and-dropped error, a test
  edited until it passes) is a **workaround**: it leaves the bug for the next run to find. If you
  cannot say why the fix works, or name a test that fails without it, keep digging.
- **When the right fix is out of reach, stop and report the blocker** in the surface your prompt
  gives you: what the right fix is, and what stands in its way. A reported blocker is a finished
  outcome; a workaround that hides one is not.
- **A workaround is right only when the cause is outside this repository** (Node, GitHub, a
  dependency). Its comment links the upstream issue and says when to remove it, and the pull
  request lists it. A workaround for a cause inside this repository is a bug, whatever its
  comment says.

## Failures

- **A failure says what went wrong and what to do next**, in a sentence a person can act on
  without reading the code: a thrown error's message is what the run reports.
- **An unknown is never a pass.** A fact that could not be read (a failed request, an unreadable
  file) stays unknown, `undefined`, and is reported as unknown. "Could not check" and "checked, and
  it is fine" lead a person to opposite actions.

## Runners and commands

- **Runners and commands take no arguments.** Input comes from the environment the workflow step
  sets; an argument is refused, not ignored. `init` and `doctor` are the exception and are not
  runners: they are typed by a human, so `--dir <path>` is the interface rather than a
  misunderstanding of it. An option they do not know is still refused.
- **A failure writes `OUTPUT_DIR/failure_reason.txt`** before the process ends (through `fail()`;
  `readInputs` does it for a missing input), so the workflow can post something a human can act
  on. A bare `exit 1` posts "It stopped without giving a reason.", which a stale branch's
  module-resolution failure posts as well. `OUTPUT_DIR` itself cannot report this way: with it
  unset stderr is the whole report.
- **Pass a variable to a subprocess as `execFileSync` argv**, never inside a shell string. A git
  ref may legally contain `` ` ``, `$()`, `;`, `|` and `&`.

## Tests

- **A test that spawns bounds the spawn** at `SUBPROCESS_TIMEOUT`, synchronous or not, imported
  from `vitest.config.ts` and never written out (`tests/vitest-config.test.ts` fails on a copy; the
  config's comment has the reasoning). A slow file that spawns once per test can spawn
  asynchronously (`execFile`) in `{ concurrent: true }` blocks, so its tests do not run one after
  another (`tests/deploy/upgrade.test.ts`, #271).
- **A test that runs a subcommand does it through `tests/cli-inputs.ts`**, and writes `process.env`
  nowhere else.
```

**The domain model** is the repository's `GLOSSARY.md` as `main` has it, not this checkout's copy. Read it with `git show refs/remotes/origin/main:GLOSSARY.md`: its `## Glossary` first, then only the sections below it that the change touches; where it has no glossary, read it whole.
