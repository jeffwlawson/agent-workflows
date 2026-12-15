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

## Dangerous changes

A change in one of these classes does its harm somewhere a revert does not reach: a host, a
registry, another repository. Write each step it adds so that a failure there leaves a state the
recovery it prints can run from, and so that what it holds (a credential, a restart) is bounded.

- **Token and permission scope**: a workflow's or job's `permissions:`, the GitHub App's
  permissions, a secret handed to a reusable. A wider scope reaches every later step in the job,
  dependency install scripts included.
- **A credential written where it persists**: a file, git config (`actions/checkout` keeps its
  token there unless `persist-credentials: false`), an artifact, a cache, a box's config under
  `/etc/agent-service`. It outlives the step that needed it.
- **Scripts run as root on someone else's host**: everything under `deploy/`
  (`agent-service.sh`, `lib.sh` and the scripts in `box/`, `host/` and `unraid/`), and the `sudo`
  rule `install-box.sh` writes. They run on an adopter's machine, where this repository cannot undo
  them.
- **Restart or upgrade sequences across machines**: `agent-service.sh upgrade` installs the
  package on both machines, then restarts the worker on the box, then the dispatcher on the host. A
  failure between the steps leaves them on different versions.
- **Long-running processes and their restart policy**: the dispatcher and the worker. A process
  that fails at start is restarted until something bounds it, and a job that crashes its worker is
  dispatched again until something does.
- **Release and publish**: `publish.yml`, a tag, the npm package, `shared/pins.ts`. A published
  version cannot be taken back, and adopters pin it.
- **Caller workflows** (`agent-issue.yml`, `agent-pr.yml`, `examples/callers/`): read from `main`,
  so live on merge against the last release
  ([ADR 0010](./docs/adr/0010-this-repo-runs-its-own-loop-on-the-last-release.md)). An input or
  secret that release does not declare stops every job in the file, with no log.

## Written rules and tables

- **A rule that is moved or rewritten keeps every case the old one had, or says which it drops and
  why.** Work from the old text: take each of its cases and find its answer in the new one.
- **A first-match table is checked by input, not by row.** One input can match several rows, so for
  each two that can hold at once, check that the earlier row's answer is right for both. Where the
  table predicts what code will do, check it against that code.
- **A new member of a set goes in every list of that set.** Search the checkout for each member the
  set already has, not only the newest: a list that missed the last addition names only the older
  ones.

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
- **Read every row and bullet of a modified command's section in `docs/platform-spec.md`.** When a
  change alters a runner's or command's inputs, reads, writes, or orchestrator wiring, read its
  entire section end to end — every `Inputs` and `Outputs` row, its *What it reads from the record*
  list, and every bullet of its `Actions orchestrator:` and `Service orchestrator:` blocks — and
  verify each claim against the new behaviour. Phrase searches alone miss sibling claims written in
  different words.

## Tests

- **A test that spawns bounds the spawn** at `SUBPROCESS_TIMEOUT`, synchronous or not, imported
  from `vitest.config.ts` and never written out (`tests/vitest-config.test.ts` fails on a copy; the
  config's comment has the reasoning). A slow file that spawns once per test can spawn
  asynchronously (`execFile`) in `{ concurrent: true }` blocks, so its tests do not run one after
  another (`tests/deploy/upgrade.test.ts`, #271).
- **A test that runs a subcommand does it through `tests/cli-inputs.ts`**, and writes `process.env`
  nowhere else.
