# Deploying the service orchestrator

The loop has two orchestrators. The **Actions orchestrator** is the callers and reusables
[ADOPTING.md](./ADOPTING.md) installs. The **service orchestrator** is two processes you run on a
machine of your own, so the agent spends none of your Actions minutes:

- the **dispatcher**, which holds the GitHub App's key, receives GitHub's webhooks, decides which
  delivery is a job, and mints a short-lived token, scoped to one repository, each time the worker
  asks for one;
- the **worker**, which receives jobs from the dispatcher and runs review, fix, update-branch,
  implement, implement-prd, follow-ups and merge the way `review.yml`, `fix.yml`,
  `update-branch.yml`, `implement.yml`, `implement-prd.yml`, `follow-ups.yml` and `merge.yml` do,
  with the runner in a sandbox where there is one.

Each is a subcommand of the published package, so deploying the service is configuration rather
than a build. A
repository opts in with the repository variable `AGENT_ORCHESTRATOR=service`
([ADOPTING §2e](./ADOPTING.md#2e-choosing-the-orchestrator)); the service refuses every other
repository, and answers every trigger label the loop has: `agent:review`, `agent:fix`,
`agent:update-branch`, `agent:follow-ups` and `agent:merge` on a pull request, `agent:implement` on
an issue, a regular one or a PRD, `agent:setup-check` on an open issue
([*The setup check*](#the-setup-check)), and every merge, which posts the post-merge checklist and, where
`agent:follow-ups` is on, files the follow-ups its review recorded. `agent:merge`, the maintainer's
merge decision, is carried out by a merge job, which a push, a check suite's completion and a status
on the armed head start again, so the wait for CI holds no worker slot
([platform-spec §12](./platform-spec.md#12-merge)). A repository on the service loses nothing it
had on Actions. A PRD labelled
`agent:implement` is built one slice at a time, as on Actions, with no Actions involved.

## What a host needs

Whatever the machine, the service needs:

- **Linux** for the worker, since the sandbox is Linux's: bubblewrap runs on user namespaces.
  Where the distribution restricts unprivileged user namespaces (Ubuntu 24.04's AppArmor does),
  allow them for `bwrap`. The dispatcher runs anywhere Node does.
- **bubblewrap** (`bwrap`) on the worker's host, for `AGENT_SANDBOX=bwrap`, the default.
- **A webhook endpoint GitHub can reach**: the dispatcher's webhook door, published through a
  reverse proxy or a tunnel. Nothing else of either process is published.
- **A proxy** the agent's traffic leaves through (`AGENT_SANDBOX_PROXY`), allowing what a review
  needs (GitHub, the model's API, the package registries) and nothing else. Required with
  `AGENT_SANDBOX=bwrap`, the default: the worker refuses to start without one. **The sandbox
  enforces it itself** (spec §3): the agent's network is its own loopback and nothing else, and its
  one way out is a socket the worker's process holds, which forwards to the proxy alone. A direct
  connection from the agent to any address, the worker's host included, fails whatever the host's
  firewall allows, so the proxy's allowlist is the agent's egress policy. The repository's setup
  gets the same network wherever a proxy is set, under `AGENT_SANDBOX=none` too (below), so a
  firewall around the worker's host is defence in depth for both. Under `none` with no proxy, the
  agent and setup both have the host's network, and the host's firewall is what limits them.
  Where the host's firewall lets the worker out only through a proxy, the worker's own traffic
  needs it too: its install of the agent's CLI, its token requests, and every step it runs, which
  `WORKER_PROXY` sends through it.
- **Node 24.14 or later** for both processes, with `git` and `npm` beside the worker, and the
  package, installed one of the two ways below. Read access to the registry the package is
  published to is needed only for the registry route, or for `npm exec`.
- **The GitHub App**, below.

**The box's packages serve every repository on it.** One box runs every repository's setup and
agent, so what is installed on it is one set, installed once, not one per repository. The base
`deploy/box/install-box.sh` installs includes `python3-venv`, so a Python repository's setup can
build a virtualenv in the checkout (`python3 -m venv .venv`; the system Python refuses installs, and
has no `pip`); `check-box.sh` fails on a box without it. The base includes **mise** too, at
`/usr/local/bin/mise`, pinned by `MISE_VERSION` in `agent-service.conf` (default in
`install-box.sh`), downloaded from mise's GitHub release and checked against that release's
`SHASUMS256.txt` before it is installed, and skipped where that version is already there;
`check-box.sh` fails where it is missing or at another version. It installs a repository's own
Node or Python in each job ([*The toolchain*](#the-toolchain-misetoml)). A repository's runtime versions, extra
system packages and registry hosts are not the base: [`docs/multi-repo.md`](./multi-repo.md) and
[ADR 0012](./adr/0012-the-box-is-the-version-a-repository-holds-configuration.md) say where they go,
and three settings in `agent-service.conf`, the operator's, hold what the box adds for them, each
serving every repository on the box:

- **`BOX_EXTRA_PACKAGES`**: apt packages installed after the base, such as `libpq-dev` for a
  repository whose packages build against it.
- **`EGRESS_PRESETS`**: named sets of hosts let through the proxy, so a language is turned on and
  not a list of hosts. `EGRESS_PRESETS="python"` lets a Python repository's packages through
  (`pypi.org` and `files.pythonhosted.org`); `EGRESS_PRESETS="node"` lets `nodejs.org` through,
  where mise downloads a Node a repository's `mise.toml` asks for. An unknown name is refused.
  The base list already holds `mise-versions.jdx.dev`, mise's version list, since mise is part of
  every box, and GitHub's release hosts, where Python's prebuilt builds come from.
- **`EGRESS_EXTRA_HOSTS`**: host names let through as exact matches, for what no preset covers. A
  value that is not a plain host name (a scheme, a port, a path, a wildcard) is refused.

To apply a change, edit `agent-service.conf` and re-run `install-box.sh`, through
`agent-service.sh upgrade --sync-box <version>` on Unraid, which runs the release's own copy (on a
box with the control helper the upgrade copies nothing to the box's home, so `~/install-box.sh`
there may be stale): it refuses a bad value
before it changes anything, writes the proxy's allowlist (`/etc/tinyproxy/allowlist`) whole as
the base plus what the settings ask for, and restarts `tinyproxy` only when the list changed.
`upgrade-box.sh` touches neither packages nor the proxy. `check-box.sh` fails for a package or
host the settings ask for that the box lacks. A line added to the allowlist by hand is dropped by
the next `install-box.sh`: set it in `agent-service.conf` instead. `install-box.sh` keeps the box's
settings in `/etc/agent-service/box.conf`, root's, which its control helper reads (#860, below)
and which it reads itself before the conf beside it: on a box with the helper, which an upgrade
copies no conf to, edit them there, with `sudo`, and re-run `install-box.sh` through
`agent-service.sh upgrade --sync-box <version>`.

### Installing the package

Each release's GitHub Release carries the packed tarball, the same file the registry serves, with
its dependency tree bundled inside it, and a `<tarball>.sha256` beside it. On a public repository a
Release asset needs no token, so this is the **tokenless install**: download the tarball, check it,
and install that file:

```bash
url=https://github.com/<owner>/<repo>/releases/download/v<version>/<tarball>
curl -fsSLO "$url" && curl -fsSLO "$url.sha256"
sha256sum -c <tarball>.sha256
npm install --prefix /opt/agent-workflows ./<tarball>
```

`<owner>/<repo>` is the repository the package is released from, and `<tarball>` the asset's name
on its Release, `<scope>-<name>-<version>.tgz` (the package name with its `@` dropped and `/` made
`-`). `npm install --prefix /opt/agent-workflows "$url"` installs the same file in one step, without
the check. On the agent box the prefix is the version's own folder,
`/opt/agent-workflows/versions/<version>`, never `/opt/agent-workflows` itself: the box's worker
starts through `/opt/agent-workflows/current`, so a package installed in the prefix itself is one
nothing starts (*The box's folder per version*, below). An **upgrade** there is the same commands
at the new version, into its folder, then `current` pointed at that folder and a restart, which
`upgrade-box.sh` does; on a host with one prefix it is the same commands, then a restart. This route
works only where the repository is public: a private repository's Release assets need a token too.

**The registry route** is the other one: `npm install --prefix /opt/agent-workflows
@<scope>/agent-workflows@<version>`, or `npm exec` of the same spec. GitHub Packages' npm registry
needs a token with `read:packages` for it, even for a public package, set up in an `.npmrc` the
install reads. The scripts in the worked example below do not use it.

The two processes may share a machine. Keeping the App's key off the machine that runs agents is
the point of the split, so put the worker on a machine, or a VM, of its own where you can.

## The GitHub App

The service acts as a GitHub App you own, which may be the loop's own App (ADOPTING §2) or one of
its own. Its login, `<slug>[bot]`, is what the service's reviews are posted as, and the dispatcher
reads it off the App's own record rather than from a setting, so a typo cannot make every round
the first.

### Registering it with `init`

`init --service` registers a service-ready App through the same manifest flow `init` uses for the
loop's App (ADOPTING §2), run from a checkout of a repository the App's owner owns. It asks, at a
terminal, for:

- the **webhook URL**, whose path must end `/github`, with no query or fragment, and which is never
  defaulted;
- the **dispatcher settings file** to write, which must not exist yet;
- the **private key file** to write, `app.pem` beside the settings file unless you name another,
  which must not exist yet either.

An answer it refuses (a URL whose path does not end `/github`, a file that exists, a path inside the checkout)
stops it before anything is registered, and an existing file is never written over. Without a
terminal it asks nothing and registers nothing. The manifest is the loop's App's with the
permissions below added, the webhook, **Active**, at the URL as given, the events under *The
webhook*, and the App private (**Only on this account**), so the table and the event list here are
what GitHub's page shows you before you click Create.

From GitHub's answer it writes the key to the key file and `GITHUB_APP_ID`,
`GITHUB_APP_PRIVATE_KEY_FILE` (the key file's path) and `GITHUB_WEBHOOK_SECRET` to the settings
file, as `NAME=value` lines, each file mode 600. Neither the key nor the secret is printed, and
neither goes in the repository's Actions secrets. An answer carrying no webhook secret writes
nothing and says so; the App exists by then, so set a secret and generate a key on its settings
page. Everything else the dispatcher reads (`WORKER_URL`, `WORKER_SECRET`, the doors' hosts and
ports) is yours to add to the settings file, as its closing output says. A `NAME=value` file is
what both systemd's `EnvironmentFile=` and Docker's `--env-file` read; how the file reaches the
dispatcher's environment is your host's to decide. Install the App afterwards, at the page it
opens.

### Permissions

Repository permissions:

| Permission | In the API | Access | Why |
|---|---|---|---|
| Metadata | `metadata` | read | every API call, a label's sender's permission, and the repositories each installation reaches, which a scan lists |
| Variables | `actions_variables` | read | `AGENT_ORCHESTRATOR`, re-read at every token, and the variables the service reads, `AGENT_SETUP` among them: the repository's own, else its organization's shared with it, as `vars` resolves them |
| Contents | `contents` | write | the checkout and the pull request's history, read by every phase; resolving a review thread on a pull request the App did not open, and marking a draft pull request ready, by a `resolve` token; a push, and `agent:merge`'s merge, by a `push` token only |
| Pull requests | `pull_requests` | write | the review, its threads, the title and summary, the ready mark, and `agent:merge`'s merge; a scan reads an open pull request's head and base, and those of a merged one carrying `agent:follow-ups`, and the dispatcher's reads the pull requests a check suite's or a status's commit belongs to, with their labels |
| Issues | `issues` | write | comments and labels, the issue an implement job builds, and a PRD's parent; a scan reads the open items carrying a trigger label, and the merged pull requests carrying `agent:follow-ups`, and their `labeled` events, and comments on one it stops dispatching; it lists a served repository's labels, and creates and edits the loop's there (*The loop's labels*, below) |
| Checks | `checks` | read | CI's result, which the review's verdict reads |
| Commit statuses | `statuses` | write | the verdict and the fix-round statuses, and `agent:merge`'s arm, `agent-merge` |
| Actions | `actions` | read | the commit's workflow runs and a failed run's log, which `review:collect-checks` hands the review, by a `ci` token only |
| Workflows | `workflows` | write | a push touching `.github/workflows/**` is refused without it, *after* the agent has done all its work |

The worker asks for one of five kinds of token at each phase: `read`, which every phase reads
with and the only one the runner is ever handed; `ci`, which adds Actions: read and nothing else
to `read`, for `review:collect-checks` alone, so the review sees why a CI run failed while the
agent's token reads no Actions; `write`, which adds the pull request, issue and
status writes of the phases that post; `resolve`, which adds Contents: write and nothing else to
`write`, for `review:publish` and the `review:conclude` that reuses its token, since GitHub also
refuses to mark a draft pull request ready without it (#904); and `push`, which adds Contents: write and Workflows: write
to `write`, for the phases that push or merge and run no agent. GitHub lets a review thread be resolved by
the pull request's author or by a holder of repository write access, so with `write` the App
resolves threads only on the pull requests it opened (#571): with `resolve`, the one phase that
resolves threads is given what that takes, rather than every posting phase given Contents: write
through a wider `write`, or Workflows: write through `push`. Like the posting job on Actions, it
runs no agent, checks nothing out, and reads the agent's output only through the checked
hand-over readers. Contents: write together with Workflows: write
is the pair that lets a holder push a workflow into a repository whose runs carry secrets, which is
why it is a kind of its own rather than a wider `write`, and why it is acceptable at all: as on
Actions (ADOPTING §2), neither the App's key nor a `push` token is ever where the agent runs. The
key stays with the dispatcher, and a token reaches a subcommand only where its phase was handed it.

The dispatcher reads what the App is granted and subscribed to off the App's own record at start,
and logs a `warning:` line for each gap: a permission not granted, or granted below the access
this table needs, naming the access it holds and the tokens whose mint it fails, and an event
under *The webhook* the App is not subscribed to. A gap warns and the dispatcher starts regardless,
since review alone needs less than the whole table; a token the gap fails is refused when a phase
asks for it, `422`, with `the App lacks a permission it asks for` in the log.

**An App registered before Actions: read was in this table** (#632) must be given it before you
upgrade to the release that asks for it. In the App's settings, under *Permissions*, set
*Repository permissions → Actions* to **Read-only** and save; then, on each installation (the
account's *Settings → Applications → Installed GitHub Apps*, the App, *Configure*), accept the
new permission. Do both before the upgrade: GitHub refuses, `422`, a token asking for a permission
the installation has not accepted, so until then every `ci` token is refused. The review still
runs on its `read` token then, and its evidence says the failed runs' logs were refused for want
of Actions: read, rather than showing them.

Under *Where can this GitHub App be installed?*, choose **Only on this account**. A public App
can be installed by anyone, on their own repositories, and every one of those would otherwise be a
repository the dispatcher might run agents for on your machine. The dispatcher's own check is the
second line of defence: it serves an installation only on the App's owner's account, which it reads
off the App's own record at start, or on an account its `EXTRA_OWNERS` setting lists, and refuses
every other, with the reason in its log.

Install the App on each repository the service is to serve. Installing it on all your
repositories enrols none of them: the dispatcher acts only where `AGENT_ORCHESTRATOR` is `service`.

### The webhook

In the App's settings, under *Webhook*:

- **Active**, with the **Webhook URL** the address your dispatcher's webhook door is reached at
  from the internet, ending `/github`;
- a **Webhook secret**, which is the dispatcher's `GITHUB_WEBHOOK_SECRET`;
- under *Subscribe to events*, **Pull request** (`pull_request`), **Issues** (`issues`), **Check
  suite** (`check_suite`) and **Status** (`status`). An issue's label reaches the dispatcher only on
  an `issues` delivery, so without **Issues** nothing answers `agent:implement`. A check suite's
  completion and a status are what start an armed pull request's merge job again once CI lands, so
  without them `agent:merge` waits for the next push or label.

GitHub's *Recent Deliveries* page shows each delivery and the dispatcher's answer: `202` for every
delivery whose signature verified, whatever became of it, and `401` for one that did not. What
became of it is in the dispatcher's log. One that failed, a timeout above all, the dispatcher
reads off the same list and asks for again itself (*What it does not keep*, below). That takes the
App's own JWT, so no permission beyond those in *Permissions*, above.

## The dispatcher

The one process that holds the App's key. It needs:

- Node 24.14 or later, and the package (`npm exec @jeffwlawson/agent-workflows@<version> dispatcher`,
  or an install of it);
- the App's private key in a file it can read;
- its **webhook door** reachable from the internet, through whatever you use to publish a port
  (a reverse proxy, a tunnel);
- its **token door** reachable from the worker, and from nothing else. The two are separate
  listeners so the one you publish mints nothing;
- the worker's job door reachable from it.

It answers each delivery at once and does its work afterwards, and a delivery becomes a job only
when all of these hold:

- it is a pull request, or an issue, labelled with a label the service answers on that
  event (`SERVICE_LABELS` in `service/dispatcher.ts`, the labels its `LABEL_KINDS` maps to a job
  kind, per event: on a `pull_request` delivery `agent:review` to a review job, `agent:fix` to a
  fix job, `agent:update-branch` to an update-branch job, `agent:follow-ups` to a follow-ups
  job and `agent:merge` to a merge job, and on an `issues` delivery
  `agent:implement` to one implement job, where Actions starts both `implement.yml` and
  `implement-prd.yml` (#902; below), and `agent:setup-check` to a setup-check job, the one kind no Actions workflow
  runs ([*The setup check*](#the-setup-check))). A label is answered on its own event only, and an `issues` delivery about a
  pull request is ignored. The dispatcher reads nothing of an issue's shape: the job's gates do,
  and the one whose shape it is not stands down without a word. Or it is a merge: a `pull_request`
  `closed` delivery with `merged` `true`, whatever its labels, which becomes a follow-ups job, as
  Actions starts its job on every merge: the run posts the post-merge checklist, and files only
  where `agent:follow-ups` is on the pull request. A close without a merge is ignored before the
  repository is read. Or it is an event that can change an armed pull request's merge gate, each a
  merge job only for an open pull request carrying `agent:merge`, with no sender check, since none
  of them arms: a push to it (`synchronize`), by the labels its payload carries; a check suite's
  completion (`check_suite` `completed`); or a status in a final state, `success`, `failure` or
  `error`, from a context that is not the loop's own (`agent-merge`, `agent-review`,
  `agent-fix-round`). For the last two the dispatcher reads the pull requests the commit belongs
  to, with its reader, and starts nothing where the commit is no open pull request's head. Any other
  check suite action, a `pending` status, and a status of the loop's own are ignored before anything
  is read;
- the App is installed on the repository;
- the installation is on the App's owner's account, or on one `EXTRA_OWNERS` lists;
- the repository's `AGENT_ORCHESTRATOR` is `service`;
- on a pull request, the head is in the same repository, not a fork; an issue has no head;
- a pull request is open, but for `agent:follow-ups`, which is answered on a closed one, merged or
  not, as `follow-ups.yml` answers it. An issue's state is not checked here: a closed issue becomes
  a job, and `implement:gate` refuses it on the issue and takes the label off, as on Actions. The
  one exception is `agent:setup-check`, answered on an open issue alone, since nothing gates it;
- the label's sender can write to the repository, or is the App itself (`<slug>[bot]`), whose
  labels the loop's own commands add (ADR 0008). A merge has no such check: whoever merged could
  write, and a merge queue or auto-merge can send it as a bot that would be refused, which would
  drop the follow-ups without a word.

Every other delivery is logged with its reason. A job carries what the label's event carried, the
repository variables the service reads (`AGENT_MODEL`, `AGENT_MODEL_REVIEW`, `AGENT_MODEL_FIX`,
`AGENT_MODEL_UPDATE_BRANCH`, `AGENT_MODEL_IMPLEMENT`, `AGENT_MODEL_IMPLEMENT_PRD`, `AGENT_EFFORT`,
`AGENT_EFFORT_REVIEW`, `AGENT_EFFORT_FIX`, `AGENT_EFFORT_UPDATE_BRANCH`, `AGENT_EFFORT_IMPLEMENT`,
`AGENT_EFFORT_IMPLEMENT_PRD`, `AGENT_PROMPT_CACHE_TTL`, `AGENT_REVIEW_SKEPTIC`, `AGENT_MODEL_REVIEW_SKEPTIC`,
`AGENT_EFFORT_REVIEW_SKEPTIC`, `AGENT_REVIEW_TIMEOUT_MINUTES`, `AGENT_TIMEOUT_MINUTES`, `AGENT_MAX_FIX_ROUNDS`, `AGENT_FIX_MIN_SEVERITY`, `AGENT_SETUP` and `AGENT_VERIFY`,
each the repository's own, else the dispatcher's fleet default, else empty: [*Fleet
defaults*](#fleet-defaults), below), the App's login, a job id, a deadline and the package's version. An
implement job carries the issue's number, title and state, and the repository's default branch as
its base, which stands in for the `default-branch` a caller hands
`implement.yml` and `implement-prd.yml`; a setup-check job carries the same. A follow-ups job carries the pull request's number alone,
since nothing is checked out. A merge job carries what a review job does, and whether the pull
request is a draft, whether it was started by `agent:merge`'s own delivery, the one that may arm,
and its sender. The deadline is the job's own time limit, review's, or
fix's and update-branch's, or implement's, implement-prd's, the sum of that workflow's jobs'
limits, since an implement job may take the PRD path, or
follow-ups', 10 minutes, or merge's, 20, or a setup check's, the agent's job's limit and the
report's 5 minutes (below), plus `JOB_DEADLINE_MARGIN_MINUTES`.
It carries no token: the worker asks for one per phase, `read`, `ci`, `write`, `resolve` or `push`, and the dispatcher mints
one only for a job it dispatched, before that job's deadline, for that job's repository alone, while
the installation is still on an account it serves, and after reading `AGENT_ORCHESTRATOR` again. Deleting the variable stops a job in flight at its next
phase.

### Settings

Read from the environment. A missing required one stops the dispatcher at start, naming each, and
so does an App whose own record cannot be read, since that is where the App's owner comes from.
`tests/service/settings.test.ts` holds this table equal to `DISPATCHER` in `service/settings.ts`.

| Setting | Kind | Default | Meaning |
|---|---|---|---|
| `GITHUB_APP_ID` | required | | the App's ID |
| `GITHUB_APP_PRIVATE_KEY_FILE` | required | | a path to the App's private key, in PEM |
| `GITHUB_WEBHOOK_SECRET` | required | | the App's webhook secret |
| `WORKER_URL` | required | | the worker's job door, where a job is posted, ending `/jobs`; a scan asks what the worker holds at `/held` beside it |
| `WORKER_SECRET` | required | | the secret the dispatcher and the worker share, which signs a job and a token request |
| `WEBHOOK_HOST` | optional | `127.0.0.1` | the address the webhook door listens on |
| `WEBHOOK_PORT` | optional | `8790` | the webhook door's port; GitHub's deliveries arrive at `POST /github` |
| `TOKEN_HOST` | optional | `127.0.0.1` | the address the token door listens on: one the worker reaches |
| `TOKEN_PORT` | optional | `8791` | the token door's port; the worker asks at `POST /token`, announces its start at `POST /started`, and tells each job's end at `POST /ended`, which the dispatcher keeps the last 50 of, in memory only, for the status door |
| `JOB_DEADLINE_MARGIN_MINUTES` | optional | `60` | added to a job's own time limit for its deadline, review's (its CI wait and `AGENT_REVIEW_TIMEOUT_MINUTES`, twice where `AGENT_REVIEW_SKEPTIC` is `true`) or fix's, update-branch's and implement's (`AGENT_TIMEOUT_MINUTES`), or implement-prd's (35 minutes and `AGENT_TIMEOUT_MINUTES`), or follow-ups' (10 minutes), or merge's (20 minutes), covering the phases around the runner's and the time a job waits in the worker's queue: in its lane, behind an earlier job for its item, and, for an update-branch whose merge conflicted, for the agent lane, a hold on the plan's usage limit included (*The worker*, below) |
| `EXTRA_OWNERS` | optional | `""` | accounts, comma-separated, whose installations the dispatcher serves besides the App owner's; empty is none. An installation on any other account is refused |
| `SCAN_DISPATCH_LIMIT` | optional | `2` | how many times a scan's job for an item's label that stays on across scans may start (ask for its first token, or end without asking for one, #948) before the scan leaves the item for a person, and comments once to say so (*The scan's limit*, below), never applied to `agent:merge`. At least `1`: `0` is refused at start, since it would not turn the scan off |
| `SCAN_MERGED_WINDOW_DAYS` | optional | `7` | how many days back the scan lists merged pull requests still carrying `agent:follow-ups` (*What a restart recovers*, below), so one someone left the label on for months is not dispatched at every scan. A positive whole number: `0` is refused at start |
| `SCAN_INTERVAL_MINUTES` | optional | `60` | how many minutes apart the dispatcher scans for labelled work nothing holds a job for (*What a restart recovers*, below), after the scan at its start, so an item a reset's announcement did not reach, or found still held, is dispatched without a restart. A tick while the timer's last scan still runs starts nothing; one while another scan runs waits behind it. Each scan costs about four calls per repository served that has not opted in, and a few more per one that has; a scan that finds nothing to do logs only what any scan logs. At most `1440`, a day: more is refused at start, naming the setting. `0` turns the timer off |
| `REDELIVERY_INTERVAL_MINUTES` | optional | `5` | how many minutes apart the dispatcher lists the App's recent webhook deliveries and asks GitHub to send again each that failed (*What it does not keep*, below); it also does so at start. One list call each time, and a line only when it asks for a redelivery or the list cannot be read. At most `1440`, a day: more is refused at start, naming the setting. `0` turns the poll off |
| `REDELIVERY_WINDOW_MINUTES` | optional | `30` | how many minutes back a failed delivery is redelivered; one older is left lost, so an event long past is never sent again. A positive whole number: `0` is refused at start |
| `STATE_FILE` | optional | `""` | the path of the file the dispatcher keeps its dispatched jobs and the scan's counts in, so a restart keeps them (*What it does not keep*, below). Empty is none: both are held in memory only. A full disk, read-only mount or no permission at start warns once and runs from memory until a write succeeds (*What it does not keep*, below); any other error is refused at start, naming the setting. One dispatcher per file |
| `STATUS_HOST` | optional | `127.0.0.1` | the address the status door listens on (*The status door*, below), and a name its `Host` check accepts beside loopback's and a `*.ts.net` one |
| `STATUS_PORT` | optional | `""` | the status door's port: read-only, the Priority Board at `GET /`, `GET /health`, `GET /api/status` and `GET /api/events` (*The status door*, below). Empty is none: no third door opens. A whole number at most `65535`; anything else is refused at start, naming the setting |
| `AGENT_MODEL` | optional | `""` | a fleet default: the value a job's `AGENT_MODEL` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_MODEL_REVIEW` | optional | `""` | a fleet default: the value a job's `AGENT_MODEL_REVIEW` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_MODEL_FIX` | optional | `""` | a fleet default: the value a job's `AGENT_MODEL_FIX` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_MODEL_UPDATE_BRANCH` | optional | `""` | a fleet default: the value a job's `AGENT_MODEL_UPDATE_BRANCH` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_MODEL_IMPLEMENT` | optional | `""` | a fleet default: the value a job's `AGENT_MODEL_IMPLEMENT` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_MODEL_IMPLEMENT_PRD` | optional | `""` | a fleet default: the value a job's `AGENT_MODEL_IMPLEMENT_PRD` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_EFFORT` | optional | `""` | a fleet default: the value a job's `AGENT_EFFORT` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_EFFORT_REVIEW` | optional | `""` | a fleet default: the value a job's `AGENT_EFFORT_REVIEW` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_EFFORT_FIX` | optional | `""` | a fleet default: the value a job's `AGENT_EFFORT_FIX` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_EFFORT_UPDATE_BRANCH` | optional | `""` | a fleet default: the value a job's `AGENT_EFFORT_UPDATE_BRANCH` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_EFFORT_IMPLEMENT` | optional | `""` | a fleet default: the value a job's `AGENT_EFFORT_IMPLEMENT` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_EFFORT_IMPLEMENT_PRD` | optional | `""` | a fleet default: the value a job's `AGENT_EFFORT_IMPLEMENT_PRD` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_PROMPT_CACHE_TTL` | optional | `""` | a fleet default: the value a job's `AGENT_PROMPT_CACHE_TTL` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_REVIEW_SKEPTIC` | optional | `""` | a fleet default: the value a job's `AGENT_REVIEW_SKEPTIC` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none. `true` turns the review's skeptic pass on (#863): a second agent call in each review round that has a candidate, which also adds the review's own time to its time limit once more |
| `AGENT_MODEL_REVIEW_SKEPTIC` | optional | `""` | a fleet default: the value a job's `AGENT_MODEL_REVIEW_SKEPTIC` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none. The skeptic pass's model, over the review's |
| `AGENT_EFFORT_REVIEW_SKEPTIC` | optional | `""` | a fleet default: the value a job's `AGENT_EFFORT_REVIEW_SKEPTIC` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none. The skeptic pass's effort, over the review's |
| `AGENT_REVIEW_TIMEOUT_MINUTES` | optional | `""` | a fleet default: the value a job's `AGENT_REVIEW_TIMEOUT_MINUTES` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_TIMEOUT_MINUTES` | optional | `""` | a fleet default: the value a job's `AGENT_TIMEOUT_MINUTES` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_MAX_FIX_ROUNDS` | optional | `""` | a fleet default: the value a job's `AGENT_MAX_FIX_ROUNDS` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_FIX_MIN_SEVERITY` | optional | `""` | a fleet default: the value a job's `AGENT_FIX_MIN_SEVERITY` takes where the repository has no such variable ([*Fleet defaults*](#fleet-defaults), below). Empty is none |
| `AGENT_ORCHESTRATOR` | optional | `""` | never a fleet default: the repository's opt-in. Set, the dispatcher refuses to start, naming it |
| `AGENT_SETUP` | optional | `""` | never a fleet default: the repository's own setup script, which only its admin sets. Set, the dispatcher refuses to start, naming it |
| `AGENT_VERIFY` | optional | `""` | never a fleet default: the repository's own verify command, which only its admin sets. Set, the dispatcher refuses to start, naming it |

Each door also answers `GET /health` with `200`.

### Fleet defaults

A fleet-wide choice, the model, effort, the time limits, the fix-round budget or the fix
threshold, need not be one variable per repository (#824). The dispatcher's settings may hold a
**fleet default** under a repository variable's own name, and for each job each variable resolves
in this order:

1. the repository's variable, where it exists, whatever its value, empty included;
2. the dispatcher's fleet default, where it has one; one set but empty is none;
3. the built-in default, as the job's runner applies it to an empty value.

So a repository variable is an override, not a requirement. Set them where the dispatcher's other
settings are set, in its environment: on Unraid, its `service.env` (*A worked example*, below).
Nothing goes in `agent-service.conf`. A change takes effect when the dispatcher next starts with it in
its environment; on Unraid, Docker reads `service.env` only when it creates the container, so a
change there means a new container (*A worked example*, below).

A fleet default is passed on exactly as the repository's own variable would have been: the job
carries the resolved value in `variables`, its deadline is worked out from the resolved time
limits, and the checks that run on a repository's value (a time limit, a severity, a budget) run
on it unchanged. Nothing new validates it.

The names a fleet default may take, `FLEET_DEFAULTS` in `service/settings.ts`, are every
repository variable the service reads but the repository's own scripts:

- `AGENT_MODEL`, `AGENT_MODEL_REVIEW`, `AGENT_MODEL_FIX`, `AGENT_MODEL_UPDATE_BRANCH`,
  `AGENT_MODEL_IMPLEMENT`, `AGENT_MODEL_IMPLEMENT_PRD`;
- `AGENT_EFFORT`, `AGENT_EFFORT_REVIEW`, `AGENT_EFFORT_FIX`, `AGENT_EFFORT_UPDATE_BRANCH`,
  `AGENT_EFFORT_IMPLEMENT`, `AGENT_EFFORT_IMPLEMENT_PRD`;
- `AGENT_PROMPT_CACHE_TTL`;
- `AGENT_REVIEW_SKEPTIC`, `AGENT_MODEL_REVIEW_SKEPTIC`, `AGENT_EFFORT_REVIEW_SKEPTIC`;
- `AGENT_REVIEW_TIMEOUT_MINUTES`, `AGENT_TIMEOUT_MINUTES`;
- `AGENT_MAX_FIX_ROUNDS`, `AGENT_FIX_MIN_SEVERITY`.

A release that adds a repository variable adds it to this list. A name outside it is not a fleet
default and is not read. Three names are the repository's alone, and the dispatcher **refuses to
start** with any of them set, naming the setting and why:

- `AGENT_ORCHESTRATOR`: the repository's opt-in to the service;
- `AGENT_SETUP` and `AGENT_VERIFY`: the repository's own scripts, which only its admin sets.

Where a setting came from is in the dispatcher's log, by name, never by value. At start it logs
`fleet defaults:` and the names it holds, or `none`. Each dispatch's line ends `, with fleet
defaults for` and the names a job took from them, where it took any.

### What it does not keep

- **A delivery GitHub could not deliver is redelivered by the dispatcher, within a window.** GitHub
  tries a delivery once: one the door did not answer within GitHub's ten seconds (a slow path in
  front of it, a dispatcher down or restarting), or answered with an error, is marked failed and
  not sent again. So every `REDELIVERY_INTERVAL_MINUTES` (default `5`), and at its start, the
  dispatcher lists the App's recent deliveries, one call with the App's own JWT, and asks GitHub
  to send again each one that failed within `REDELIVERY_WINDOW_MINUTES` (default `30`), of an
  event the service answers, and never sent again before, oldest first. It asks once: a
  redelivery that fails too is an attempt of the same delivery, which the next poll sees and
  leaves alone, and so is one a person sent from *Recent Deliveries*. The redeliveries it asked
  for are decided one at a time as they arrive, as a fresh delivery is, except that a label since
  taken off starts nothing, and an item the worker holds a job of its kind for, or the dispatcher
  has dispatched one for, is skipped, each with a line saying so. Which redeliveries it asked for
  is held in memory only: GitHub's list is what keeps a restart from asking twice, so only a
  redelivery GitHub refused to start can be asked for once more after a restart.
- **What it does not redeliver is lost**: a delivery older than the window (an outage longer than
  it, above all), every failed delivery with `REDELIVERY_INTERVAL_MINUTES=0`, and one past the
  newest hundred, the one page the poll reads. Redeliver it from the App's *Recent Deliveries*,
  or remove the label and add it again. The scan below recovers what a label still says is owed: a trigger label on an open item, and
  `agent:follow-ups` on a pull request merged within `SCAN_MERGED_WINDOW_DAYS`. A merge whose pull
  request carried no label says nothing is owed, so its post-merge checklist stays lost.
- **The jobs it dispatched, and only the started ones are lost to a restart without
  `STATE_FILE`.** Each job carries the id of the dispatcher instance that sent it, fresh at each
  start, and the scan at a restarted dispatcher's start names its own at the worker's held door.
  The worker drops every job it holds *queued* from another instance before it answers, so none of
  them runs, and the scan dispatches their items again, in the order it lists them, behind the
  running jobs. That holds with `STATE_FILE` set or not. A running job, one in each lane at most,
  is not dropped, since the held door cannot stop it, nor is an update-branch job waiting for the
  agent lane after its merge: the scan skips its item while the worker still holds it.
  - **With `STATE_FILE` unset**, the dispatcher holds its jobs in memory only, so each started job
    ends at its next token request, which the new dispatcher refuses as unknown. Remove that item's
    label and add it again.
  - **With it set**, the restarted dispatcher reads its jobs back from the file, and its start
    scan's question to the worker keeps the record of each job the worker still holds, which,
    with the queued ones dropped, is each one that has started. Those jobs' next token requests
    are answered, and they end normally. Every other record is dropped. Where the worker cannot be
    reached at that start, the records are kept, and the scan its announcement starts decides.
- **The scan's counts.** With `STATE_FILE` unset they are held in memory, and a restarted
  dispatcher forgets how many times each item's scan job has started (*The scan's limit*,
  below), so each item's count starts from zero again, and the comment saying the scan stopped may
  be posted once more. With it set they are kept: an item at the limit is not dispatched again
  after a restart, and its comment is not posted a second time. A count is still dropped for an
  item a scan no longer lists with its label, and reset by a delivery for it.

**The state file**, where `STATE_FILE` names one, is one small JSON file: a `version`, the scan's
counts (`asks`: the repository, item, label, dispatches, whether the comment was posted, and when
the last was counted) and the dispatched jobs (`jobs`: each one's id, repository, item, kind,
deadline, whether the worker had answered its post, whether a scan dispatched it, its order, and,
for a scan's job that has not asked for a token yet, the label its start is counted toward). A job
stored without that label, as an older file's are, is read as one already counted.
It holds no token, key, secret or signature, and no instance id, which is fresh at each start. It
is written on each change, a scan's pass writing once at its end however many items it decided, to
a temporary file beside it (`<file>.tmp`), flushed, then renamed over it, so a crash leaves the old
file or the new one and never half of one; its directory must be writable by the dispatcher. A
write that fails is logged (`state: …`) and the dispatcher goes on; the next change tries again.
It is read once, at start. A file that cannot be read, is not valid, or has a `version` this
release does not read is logged, naming the file and the reason, and the dispatcher starts empty,
as without the setting, and replaces it. **A full disk**, a read-only mount, or no permission to
write the file at start does not stop the dispatcher, so it does not loop in a restart: one
`warning:` line names the setting and the cause, the dispatcher starts with what the file held (or
empty) in memory only, as without the setting, and each change tries the file again. Until one
succeeds, a restart forgets what the file has not been given, as with `STATE_FILE` unset; the
first write that succeeds is logged once (`state: wrote …`), and the file is kept from there. Any
other error at start (no such directory, a directory itself, a single file bind-mounted over the
path, an I/O error) is refused, naming the setting. One dispatcher per file: two sharing one are not supported, and nothing locks it.
- **An item waiting on the plan's usage limit is kept by its note, not by the dispatcher.** Its
  label stays on and its resume note names the reset time (*The worker*, below), so a scan at any
  restart lists it. A scan before the reset reads the newest resume note and skips the item, so a
  restart does not dispatch it into the limit again; a scan after the reset dispatches it. What
  asks for that scan is the worker's announcement at the reset, which a restarted worker no longer
  makes (*Restarts and outages*, below), and, failing that, the timed scan every
  `SCAN_INTERVAL_MINUTES` (default `60`).

**What a restart recovers: the scan.** At its start, again whenever the worker announces its
own start or a usage limit's reset, and every `SCAN_INTERVAL_MINUTES` (default `60`; `0` turns the
timer off, with one line at start), the dispatcher scans for labelled work nothing holds a job
for, one pass at a time (a request while one waits is folded into it, and a timer tick while the
timer's last scan has not ended starts nothing). The timed scan is the same scan: it skips an item
the worker holds a job for or the dispatcher has dispatched, and counts toward `SCAN_DISPATCH_LIMIT`
only a job that starts. It recovers what no announcement asks for: an item whose reset
announcement was lost, the dispatcher unreachable at the reset (#660), and one the reset's scan
skipped because its stopped job was still concluding in the worker (#659), each dispatched by the
next timed scan once nothing holds a job for it. A timed scan that fails is logged, and the timer
goes on. For each installation it serves, each repository that
opts in, it lists the open issues and pull requests carrying `agent:implement`, `agent:review`,
`agent:fix`, `agent:update-branch` or `agent:merge`, and decides each one as that label's delivery would be
decided: the same installation, owner and opt-in checks, a head in the same repository, an open
pull request, and the same job. A scan has no sender, so the actor of the item's latest `labeled`
event for that label stands in for one, held to the same rule: the App's own login, or someone who
can write to the repository *now*. An item with no such event is skipped and logged, never
dispatched on a guess.

`agent:follow-ups` is not listed among the open items: on an open pull request it is a marker that
stays on until the merge, not a label that says a run is working. On a **merged** pull request it
says the filing is owed, since `follow-ups:file` takes it off last, after it has filed and
reported. So the scan also lists the pull requests merged within `SCAN_MERGED_WINDOW_DAYS` (default
`7`) that still carry it, closed without a merge left alone, and decides each as the merge's
delivery is decided: the same opt-in, a head in the same repository (a fork's is refused and
logged), and the same follow-ups job, carrying the pull request's number alone. No author gate runs
on who merged, as none runs on a merge's delivery, but the label is held to the scan's rule above:
the actor of its latest `labeled` event is the App or someone who can write now, or the item is
skipped and logged. A filing that refuses leaves the label on by design, an edited review being the
standing case, and nothing on the record tells that from a run that never happened, so a refused
filing is dispatched again at each scan within the window, a restart's or the timed one's, up to the scan's limit below, and
then left for a person. Each of those runs posts its refusal comment again. With `STATE_FILE`
unset, the scan's count starts again at each dispatcher restart (*What it does not keep*, above),
so the limit bounds one dispatcher's lifetime, not the total: each restart within the window can
dispatch the filing up to the limit again and post the stop comment once more. A merge whose pull request carried no label is not listed, so its
post-merge checklist, lost with its delivery, is not recovered.
`agent:merge` is not a run's label either, but the maintainer's standing decision, so a gate that
ends with it on is the normal case: the scan dispatches a merge job for an armed pull request
nothing holds one for, so a dropped gate, or a check that completed while the service was down, is
not stranded, but that job arms nothing, and the scan's limit below is not applied to it.

Before deciding, the scan asks the worker at its held door which jobs it has queued or is running,
and skips any item a job is held for there or that the dispatcher itself has dispatched and is
still posting. That second check is made again at the moment each job is dispatched, so a label's
delivery landing while the scan decides the same item makes one job, not two: whichever of the
two gets there first is dispatched, and the other is skipped and logged. A delivery is skipped for a
scan's job only where that job cannot have ended yet: the scan dispatched it after the delivery
arrived, or the worker has not taken it yet. One the worker took before the delivery arrived may
have run and ended, and the label may be one a later run added again, as a fix round adds
`agent:review`, so that delivery is dispatched. A delivery is never skipped for another delivery's
job, since a label added again is asked for again, but for a merge job, which the worker coalesces
(*The worker*, below). A worker that cannot be reached skips the whole scan, logged; its own start
announcement scans again. The question names the dispatcher's instance, and the worker drops
every job it holds queued from another before answering, so after a dispatcher's restart the scan
dispatches those items again rather than skipping them. A question that names no instance only
reads: the worker answers what it holds and drops nothing, so a script of your own can ask it,
signed with `WORKER_SECRET` as a job is, without emptying its queue. Either way the question
carries the time it was `asked`, and the worker refuses one more than 5 minutes old or more than
a minute ahead of its own clock, so a captured question cannot be replayed later to drop jobs;
keep both hosts' clocks synchronised. A refused question skips the scan, and both logs name the
refusal (`scan: skipped: the worker refused to say which jobs it holds: …` in the dispatcher's).
Asking again meets the same refusal, so every scan, the worker's start and the timed scan every
`SCAN_INTERVAL_MINUTES` included, is skipped and logs the refusal again until the clock or the
secret is mended; the next scan after that recovers on its own. The same answer lets the dispatcher forget
every job it dispatched that the worker no longer holds, which after a worker's restart is every
job it held before.

A label still on an item with nothing held for it is a run that never reached its ending, since
the loop's commands take the trigger label off however a decided run ends. Two limits follow:

- a run that ended because the dispatcher **granted no token** leaves its label on by design
  (adding it again is the retry), so a scan after it dispatches it once more, once per scan, up
  to the scan's limit;
- a job **running in the worker when only the dispatcher restarted** is skipped, since the worker
  still holds it, and, without `STATE_FILE`, dies at its next token request, as above; with it,
  it is answered and ends normally. The jobs queued behind it are not skipped: the worker drops
  them at the scan's question, and the scan dispatches their items again.

**The scan's limit.** A job that ends the worker's *process*, rather than a phase that fails
cleanly, leaves its label on; the worker is restarted, its start makes the dispatcher scan, and the
scan dispatches the item again, which ends the process again. So the dispatcher counts the
dispatches its scans make, whatever started the scan, per item and label: another item, and
another label on the same item, count apart. A dispatch is counted when its job **starts**, at the
job's first token request, which every kind makes before it does any work, or, where the worker's
run of it threw before making one (#948), at the worker's notice that it ended, and once however
many kinds the label starts. A job lost from the worker's queue before it started, such as one queued
behind a job that crashed the worker, asks for no token and is not counted, however many restarts
it sits through. A job that started and was then lost is counted, whatever ended it: a long job
cut by two unrelated restarts counts twice, as a crash does. A scan's job dispatched before a
dispatcher's restart and started after it is still counted, where `STATE_FILE` is set. Past `SCAN_DISPATCH_LIMIT` (default `2`) a crashing
job is tried no more: once its job has started that many times, each later scan skips the item with a line naming it, the label and the
limit, and the first one comments once on the item, naming the label to remove and add again by
hand. On a merged pull request's `agent:follow-ups` the comment says instead that the filing refused
or failed, which leaves the label on by design, or ended before its run did. A comment that cannot be posted is logged, the scan goes on, and the next scan tries it
again. The comment is posted with a token minted for it alone; the scan's reads stay read-only.
That label's delivery, from a person adding it again or from the App, passes the same checks as
any, is dispatched, and resets the count, so the scan answers the item again up to the limit. A
delivery's own dispatch is never counted, and neither is a scan's for `agent:merge`. An item a scan no longer lists with the label had its
job end and the label taken off, so its count is forgotten, and a label added to it later is
counted from zero; so is a merged pull request that has left the window.

Every line a scan logs starts `scan:`, with the item and the reason it was dispatched, skipped or
refused; a repository or a listing that cannot be read is logged and the scan goes on.

### The loop's labels

The dispatcher keeps the loop's labels present and current on every repository it serves (#823),
so a release that adds or recolours one needs nothing done in any repository: no `init`, and no
`gh label` command. **When:** in every scan's pass (at its start, the worker's, a reset's, and every
`SCAN_INTERVAL_MINUTES`), for each repository the pass serves, before its labelled items are read;
and at once when an `installation` event (the App installed) or an `installation_repositories`
event (repositories added to an installation) arrives, which starts a scan. GitHub sends both
events to every App, so there is nothing to subscribe to. A repository the dispatcher refuses (the
App on an account it does not serve, or `AGENT_ORCHESTRATOR` not `service`) has none of its labels
read or written.

**What:** the labels `doctor` demands of a service repository, every trigger label the service
answers and `agent:blocked`, and the three the follow-ups workflow files with, `agent:follow-ups`,
`pr-follow-up` and `needs-triage`, which `doctor` only advises: the service answers follow-ups on
every repository it serves, and without them a filed stub arrives unlabelled, where the next merge's
duplicate check cannot see it. Each has the colour and description [`ADOPTING.md`](./ADOPTING.md#3-labels)
§3 gives it, read from the one list `init` and `doctor` read. It lists the repository's labels
once with the scan's reader, creates each that is missing, and edits each whose colour or
description differs, the colour compared without regard to case, as `init` does. A label is matched
by name without regard to case too, as GitHub matches it, so your `Agent:Fix` counts as `agent:fix`:
it is never created again, at most recoloured, and keeps its name. The writes go
through a token minted for them alone, Issues: write on that one repository, and only where there
is a write to make: a pass over a repository whose labels are current mints nothing and logs
nothing about them. Each write it makes is logged, `scan: labels on <repo>: created \`<label>\``.

**It never deletes or renames a label**, a retired one (§3's `agent:queued`, say) and one of your
own included: deleting a label takes it off everything carrying it, so that stays `init`'s and
`doctor`'s, which check what still carries one first. A list or a write GitHub refuses is logged,
naming the repository and the label, and the pass goes on and dispatches that repository's labelled
items as it would have; the next pass tries again. Nothing is posted to an issue or a pull request
about it.

### The status door

With `STATUS_PORT` set, the dispatcher opens a third door (#883,
[ADR 0014](./adr/0014-service-status-door-and-web-ui.md)) on `STATUS_HOST:STATUS_PORT`, apart from
the webhook door and the token door, neither of which answers any of its routes. It is read-only and
reads no GitHub:

- `GET /` is the **Priority Board** (#884): a page of static HTML, CSS and JavaScript, served from
  `service/ui/` beside the door with nothing fetched from anywhere else, which listens on
  `GET /api/events` and draws each item in the first of four sections it belongs in: **Needs you**
  (at `SCAN_DISPATCH_LIMIT`), **Working now**, **Up next** and **Recently finished**. An item is an
  issue and the pull request a loop opened for it, read off the branch, or a pull request on any
  other branch on its own. Its card shows the job it is on, and its "Show full timeline" control
  opens the rest: its jobs, newest first, each with its steps, newest first, except its `skipped`
  jobs, which stay hidden until its "Show skipped jobs (N)" switch is on.
- `GET /health` answers `200` `"ok"`.
- `GET /api/status` answers the status snapshot as JSON: the dispatcher's release, instance and
  start; the worker's reachability, release, start, lanes and usage-limit hold, read off its held
  door with a question naming no instance, so it drops nothing queued; its running and queued
  jobs; the items at `SCAN_DISPATCH_LIMIT`; and the last 50 jobs that ended. A worker that cannot be
  reached is `worker.reachable: false`, with why, and no running or queued job, rather than the jobs
  the dispatcher remembers posting.
- `GET /api/events` is the same snapshot as Server-Sent Events: a `status` event at once, another
  at each dispatch, a job's end, the worker's start and each change a scan makes, and one every 3
  seconds from one poll of the worker shared by every open stream, which runs only while one is
  open. A `: keepalive` comment every 20 seconds keeps a quiet stream open through a proxy. At most
  20 streams are open at once; one more is answered `503`.

Any method but `GET` and `HEAD` is answered `405`. A `Host` header that is not loopback's
(`127.0.0.1`, `localhost`, `[::1]`), a `*.ts.net` name or `STATUS_HOST` is answered `403`, so a
page elsewhere whose name was pointed at the door reads nothing; so is an `/api/` request a browser
marks `Sec-Fetch-Site: cross-site`. No answer carries `Access-Control-Allow-Origin`; each carries a
strict `Content-Security-Policy`, `X-Content-Type-Options: nosniff` and `Referrer-Policy:
no-referrer`, and each `/api/` answer `Cache-Control: no-store`. The door has no login: publish it
privately (Tailscale Serve, say), never on the webhook door's public address.

## The worker

The process that runs review, fix, update-branch, implement, implement-prd, follow-ups, merge and
the setup check. It holds no key: it asks the dispatcher for a token at the
start of each phase. For review: `read` for the gate, the checkout and the budget, `ci` for the CI
wait, which reads failed runs' logs (the gate's `read` instead where `ci` is refused, so the
evidence says the logs were refused), a fresh `read` for the runner, so the token's hour starts as the agent does, `resolve` for
`review:publish`, and the same token for `review:conclude`, which marks the pull request ready (a fresh `write` where
publish did not run). Where the `resolve` token is refused, publish
asks for `write` instead and conclude reuses it: the review posts, the threads it found fixed stay
open and are listed under *Still open*, the ready mark is refused and conclude warns so, and the worker's log says the `resolve` token was refused. For fix: `write` for `fix:gate`, which posts its refusal or its start comment and
probes the label; `read` for the checkout and `fix:prepare`, and a fresh `read` for the runner;
none for `fix:bundle`; and `push` for the publish checkout, `fix:publish` and `fix:conclude`, the only phases that push. Where the `push`
token is refused, nothing is published, and `fix:conclude` asks for `write` instead, which the publish
checkout is made with, to post the round's ending without a rescue. For update-branch: `write` for `update-branch:gate` and
`update-branch:merge`, which runs in the worker's checkout, outside the sandbox, and pushes nothing;
`read` for the agent's checkout and `update-branch:prepare`, and a fresh `read` for the runner; none
for `update-branch:bundle`; and `push` for `update-branch:publish` and `update-branch:conclude`, with
`write` for conclude where `push` is refused, as fix's. For implement: `write` for
`implement:gate`, which posts its refusals and the start comment and probes the label; `read` for
the checkout of the base and `implement:prepare`, which fetches a stopped run's rescue ref, and
a fresh `read` for the runner; none for `implement:bundle`; and `push` for the publish checkout,
`implement:publish` and `implement:conclude`, with `write` for the checkout and conclude where
`push` is refused, to post the run's ending without a rescue. For implement-prd: `write` for `implement-prd:gate`; `push` for
the catch-up's checkout and `implement-prd:catch-up`, which pushes the merge of the default branch
into the PRD branch, before any agent runs; `read` for the agent's checkout and
`implement-prd:prepare`, and a fresh `read` for the runner; none for `implement-prd:bundle`; and
`push` for the publish checkout, `implement-prd:publish` and `implement-prd:conclude`, with `write`
for the checkout and conclude where `push` is refused. For follow-ups: one `write` token, for
`follow-ups:file`, which files the stubs with it as the App, and `follow-ups:conclude`. For merge:
`write` for `merge:gate`, `push` for `merge:publish` alone, asked for only where the gate decided
`merge`, and a fresh `write` for `merge:conclude`, the gate's where that is refused. For a setup
check: `read` for the checkout of the default branch, none for its setup and verify command, which
run in the sandbox, and `write` for `setup-check:report`; it starts no runner, so it mints no token
for one. A gate that refuses ends any of these jobs
there, as it skips the jobs after it on Actions, and so does each deferral, implement's of a PRD
and implement-prd's of a regular issue: no token is asked for after it, and nothing after the gate
runs. A gate that failed before it decided is not a
refusal, and conclude still runs.
The runner never holds a token that writes. It needs:

- Linux, Node 24.14 or later, `git`, `npm`, and the package (`npm exec
  @jeffwlawson/agent-workflows@<version> worker`, or an install of it) at the **same version as the
  dispatcher**: a job from a dispatcher of another release is refused, `409`, and the dispatcher
  logs that the worker answered it;
- `bwrap` (bubblewrap), unless `AGENT_SANDBOX` says `none`, and a proxy for the agent's traffic
  (`AGENT_SANDBOX_PROXY`), the sandbox's only way out, without which a `bwrap` worker refuses to
  start;
- its **job door** reachable from the dispatcher, and from nothing else;
- the dispatcher's token door reachable from it.

At start it installs the agent's CLI, `@anthropic-ai/claude-code` at `CLAUDE_CODE_VERSION`, into
`WORK_DIR/claude-code/<version>`, and refuses to start where the install fails. The box's install
script defaults it to the version the reusables install, which a test holds equal, so a box freshly
installed at a release runs the Claude Code that release's reusables do. It lands in the worker's
settings, `/etc/agent-worker/worker.env`, which `install-box.sh` rewrites on each run from
`agent-service.conf` or else its default. `upgrade-box.sh` leaves that file alone, so an upgraded
box keeps the version it was installed with. To move it, set `CLAUDE_CODE_VERSION` in
`agent-service.conf` and re-run `install-box.sh`, or edit `worker.env` and restart `agent-worker`;
a hand edit of `worker.env` is put back the next time `install-box.sh` runs. The host's own
`claude` is never used: the worker's goes first on the runner's `PATH`, first on
`AGENT_SANDBOX_PATH`, and into `AGENT_SANDBOX_RO_BINDS`. Bind the Node the agent's CLI runs on
read-only too, through `AGENT_SANDBOX_RO_BINDS`, and put it on `AGENT_SANDBOX_PATH`.

Jobs run in two lanes beneath a chain per pull request or issue (#582). The light lane runs one job
at a time; the agent lane runs up to `AGENT_LANES` at once (#627), one where unset:

- **The agent lane** runs every job that can start an agent: review, fix, implement and
  implement-prd, and an update-branch job's agent part, and a gate that refuses ends its job in
  this lane. A free slot goes to the earliest-arrived job that can take it: one whose item is free,
  or an update-branch job that has asked for the lane. A job whose item waits only on a light job,
  and an update-branch job that has not asked yet, keeps a slot, holding its place; a job whose
  item waits on an earlier agent-lane job keeps none, so a later job for another item may start
  meanwhile. With one slot that is strict arrival order, as before: two agent jobs never run at
  once, and none waits behind one that arrived after it.
  A setup check (#821) runs here too, for its whole run, though it starts no agent: its setup and
  verify command run for as long as an agent's job may, so it waits its turn as an implement job
  does, and the plan's usage limit holds it with the rest ([*The setup check*](#the-setup-check)).
- **The light lane** runs, beside it, what starts no agent and takes minutes: follow-ups, merge,
  and an update-branch job up to its merge. A clean merge's job ends there, publish and conclude
  included, so a refresh, a merge or a filing that takes seconds never waits behind a build, a
  setup check's included, that takes up to an hour. It takes the
  first job that arrived whose item is free.
- **An update-branch job whose merge conflicts is handed off** at the point it would start its
  agent: it leaves the light lane, and its agent's job, publish and conclude run in the agent lane,
  in a slot of their own. It holds its place, a slot, in the agent lane from its arrival until it
  ends, or asks for the lane, so with one slot an agent job that arrived after it waits for the whole of it: its
  gate and merge, then its agent if it conflicted, or its publish and conclude
  (`UPDATE_BRANCH_POSTING_MINUTES`) if it was clean. None that arrived before it waits behind it.
  One wait is added to strict arrival order: where its item is still busy when the light lane comes
  free, the light lane starts a later light job, and the hand-off, with the agent jobs after it,
  waits for that one job to end. Its phases still run in their one
  order; the hand-off only waits between the merge and the agent's job, whose time limit starts once
  it has the lane.
- **Per item**, a job starts only once every job for the same pull request or issue that arrived
  before it has ended, whatever the lanes and however many agent slots are free: a merge's follow-ups waits for an earlier run on the pull
  request, and a refresh and a review on one head never overlap. A pull request whose head is a
  loop branch is in its issue's chain too, since both push to that branch: a PRD PR's jobs run in
  line with its parent's implement jobs (`agent/prd-<parent>-…`), and an issue branch's PR's
  with its issue's (`agent/issue-<n>-…`).

**The plan's usage limit holds the agent lane** (#635). The agent's CLI stops a run that hits the
plan's usage limit with `You've hit your session limit · resets 5:50am (UTC)`, or the same with
another kind of limit or time, the weekly limit's with a date: `You've hit your weekly limit ·
resets Nov 8, 6am (UTC)`, which holds the lane for days. That run is not a failure: its conclude command says on the item
that it hit the plan's usage limit and will resume after the reset time in UTC, leaves the trigger
label on, and adds no `agent:blocked`. The worker reads the reset instant off the runner's reason
as it ends, the next such time after the run ended, a time up to an hour past read as today's
(`RESET_GRACE_MINUTES`, so the worker and a conclude that reads the message a few minutes later, or
on a clock ahead, answer the same instant; a message that names a date gives that date's instant),
and holds the agent lane until it and two
minutes more (`RESET_MARGIN_MINUTES`, a margin for the two hosts' clocks): no agent slot starts
anything, no agent job and no update-branch job's agent part, though a job already running ends as
it would, so the jobs behind the stop do not hit the same limit one by one.
The light lane runs on meanwhile: a filing, a clean refresh, a gate that refuses. A later reset
extends the hold. When it ends, the worker drops every queued job already past its deadline (a
job's deadline is its kind's time limit and `JOB_DEADLINE_MARGIN_MINUTES`, often less than a hold),
logging each, since such a job would end at its first token request with nothing posted and its
label still on. The agent lane fills its slots with the rest, by the rule above, and the worker announces
to the dispatcher as it does at its start, so the dispatcher's scan lists the stopped item and each
dropped job's, their labels still on, finds nothing held for them, and dispatches them with fresh
deadlines, decided as any label's delivery is. Where that announcement is lost, the dispatcher
unreachable at the reset (#660), or its scan finds the stopped job still held, its conclude still
running (#659), the next timed scan (`SCAN_INTERVAL_MINUTES`, *What a restart recovers*, above)
dispatches the item instead. The margin should cover a hold, a few hours for a
session limit, so the jobs behind a stop keep their place in the queue rather than being dropped and
dispatched again behind newer ones; a job that was not dropped but runs past its deadline still ends
at its first token request, as any late job does. Only the CLI's message in that shape counts: an API rate limit, a billing stop, or a zone other
than UTC is an ordinary stop.

**One automatic resume per request.** A second usage-limit stop on an item whose newest resume
note from the App is newer than the latest time its trigger label was added ends as any stopped run
does: the failure comment, the label off, `agent:blocked` on. The resume adds no label, since the
label stayed on, so that is the same request stopping twice. Any add after the note is a new
request and allows one more: a person's, or the App's own as the chain moves on (an `agent:review`
or `agent:fix` it asks for, a PRD parent's `agent:implement` after a slice). The note is on the record, so the bound survives either process's
restart. A resume is a scan's dispatch, counted toward `SCAN_DISPATCH_LIMIT` as any is, but a
resume note the stopped run posted after the scan's last counted dispatch says that job reached its
ending, so the count starts again there, and the scan's "ended before its run did" comment is never
what an item waiting on a reset gets.

Whether a job starts an agent is often known only once its gate or merge has run, so the lane is
the kind's, by what it *can* do. The lanes run no more agents at a time than `AGENT_LANES`, since
the light lane starts none. A job that fails or throws stops nothing behind it, in its lane or its
item's chain.

**Sizing `AGENT_LANES`.** Every agent slot runs an agent, the repository's setup (`npm ci`, say)
and its verify suite, and every slot shares the one `CLAUDE_CODE_OAUTH_TOKEN`, a subscription: more
slots spend the plan's limits faster and add no capacity to it, and a usage-limit stop holds every
slot. On the reference box, 4 vCPU and 8 GB (*A worked example*, below), `2` is the practical ceiling; more
needs a bigger host and a plan with headroom. Two runs at once share nothing they could break: each
has its own run directory, checkout and sandbox (home, `/tmp` and proxy relay socket), the setup's
sandbox has a fresh home and so its own npm cache, the agent's CLI is installed once at start and
bound read-only, the proxy takes many connections, and a token is asked for by job id. Raise it
only when the queue's wait costs you; the status board shows it.

Each runs the subcommands its reusable runs, in
its order and under its conditions (spec §6 for `implement.yml`, §7 for `implement-prd.yml`, §8 for `review.yml`, §9 for
`fix.yml`, §10 for `update-branch.yml`, §11 for `follow-ups.yml`), each a child process of the worker's own
install, with an environment built from its declaration in the contract and the host's `PATH`,
`HOME` and `LANG`, and nothing else of the worker's. Not run, at this release: the red check. The
repository's setup is run by a review job, a fix job, an implement job, on either path where it builds, and an update-branch job whose merge
conflicted, before its runner, as on Actions.

The fix-round budget is the repository's `AGENT_MAX_FIX_ROUNDS`, read as on Actions: a review
asking for changes under a budget with a round left adds `agent:fix`, which the dispatcher answers
as the App's own label, and a spent budget leaves the round to a human, with the comment Actions
posts. A review and the fix round it asks for are both agent jobs for one pull request, so the fix
round starts only once the review has finished, through the agent lane and the item's chain alike, and the `agent-fix-round` status the budget counts stops the cycle.

The fix threshold is the repository's `AGENT_FIX_MIN_SEVERITY` (#616), read as on Actions: the worker
hands it to `review:gate`, which refuses a value that is not `low`, `medium` or `high`, and the
threshold the gate settled to the review runner. A review whose open findings are all below it
records them as minor findings, approves and asks for no round, so the worker spends no agent
run and re-review on lows alone. Like every other variable, an organization one shared with the
repository is read where the repository sets none.

A fix job runs `fix:gate`, then the agent's job: the checkout of the head the label's event named,
with the base, `fix:prepare`, which fetches a stopped round's rescue ref into it, the setup, the
runner, and `fix:bundle`, however those ended. Then, in a checkout of the head of its own, as
`fix.yml`'s publish job makes, `fix:publish` pushes the agent's commits and asks for the re-review, and `fix:conclude` ends the round, pushing a stopped round's commits to
`refs/agent-rescue/fix-<n>` for the next round to resume from. The checkout keeps no token in its
configuration: each command is handed its token in its environment. Every checkout the worker
makes fetches the head, the base and every tag the repository has, the tags `fetch-depth: 0` gives
on Actions, so a verify command that reads a release by its tag (a version check, `git describe`)
passes here as it does there; it fetches no other branch. It does keep a committer, the
App's login and its no-reply address, as `fix.yml`'s checkout sets one, since the agent commits.

An update-branch job runs `update-branch:gate`, and ends there where it refused; where it claimed the run, it checks the head out
with the base and runs `update-branch:merge` there. A clean merge, or a branch already up to date,
goes straight to `update-branch:publish`, which makes the merge again in a checkout of its own,
pushes it and carries the verdict over; no setup and no runner run. A merge that conflicts runs the
agent's job first, in a third checkout: `update-branch:prepare`, which makes the same merge again,
the setup, the runner, and `update-branch:bundle` where those succeeded. In the `bwrap` sandbox the
agent resolves the conflicts as a squash, on a branch of its own, and the runner makes the merge
commit in the checkout from what it committed, since the sandbox can carry neither a merge in
progress in nor a merge commit out (`docs/platform-spec.md` §10). Publish then pushes the
resolution and adds `agent:review` as the App, which the dispatcher answers as the App's own label.
`update-branch:conclude` ends every run, and asks for `agent:update-branch` again, as the App, where
the head moved on while the job ran and no other trigger label is on.

An implement job runs `implement:gate`, and ends there where it refused the issue. Where the gate
deferred because the issue has sub-issues, the same job runs implement-prd's run, below, from its
gate on (#902): one `agent:implement` is one job on the service, holding its item and its lane
turn, so the board shows it once and no second job waits out its build to stand down. Where
`implement-prd:gate` then defers too, because the sub-issues were removed between the two reads,
the job ends failed, saying the sub-issues changed and to remove `agent:implement` and add it
again; nothing was written. Where it claimed the run, the agent's job checks out the commit the gate read the
default branch at, and runs `implement:prepare`, which creates the agent's branch there and fetches
a stopped run's rescue ref, the setup, the runner, and `implement:bundle`, however those ended.
Where they succeeded, `implement:publish`, in a checkout of the base of its own, pushes the branch,
opens the draft pull request as the App, deletes the rescue ref, links it on the issue and adds
`agent:review` as the App, which the dispatcher answers as the App's own label: the pull request
then flows into review. `implement:conclude` ends every run, in the same checkout, pushing a stopped
run's commits to `refs/agent-rescue/issue-<n>` for the next run to resume from. The service
has no run page, so the link the implement commands give where Actions links its workflow run (the
start comment, the pull request's frame, the link on the issue and the failure comment) is the
App's own page with the job's id in its fragment, `https://github.com/apps/<slug>#job-<id>`
(below). Review's, fix's and update-branch's failure
comments, which build their link from the Actions run, give none on the service.

Implement-prd's run starts with `implement-prd:gate`, and ends there where it refused the PRD. No
label starts an implement-prd job any more; one a worker held from an earlier release runs this run
on its own, and ends silently where its gate defers a regular issue to implement. Where it claimed the run, the gate decided one of three things. **A
build** runs the catch-up first, in a checkout of the default branch of its own:
`implement-prd:catch-up` merges the default branch into the PRD branch where it has moved and
pushes it, or parks the chain on a conflict, naming `agent:update-branch`. Unless it parked or
failed, the agent's job checks out the default branch, as `implement-prd.yml`'s does, and runs
`implement-prd:prepare`, which checks the PRD branch out at the tip the catch-up left and fetches a
stopped run's rescue ref, the setup, the runner, and
`implement-prd:bundle`, however those ended. Where they succeeded, `implement-prd:publish` marks the
slice's commits, pushes them to the PRD branch, opens or reuses the PRD PR and adds `agent:review`
as the App. **A run that only opens a missing PRD PR**, and **the finishing run**, which hands the
PRD PR over, run neither the catch-up nor the agent's job: publish does their work alone.
`implement-prd:conclude` ends every run the gate did not refuse, pushing a stopped build's commits
to `refs/agent-rescue/prd-<parent>` for the next run to resume from.

A follow-ups job runs `follow-ups:file`, then `follow-ups:conclude` however it ended, told whether
it failed or timed out, and nothing else: no checkout, no setup and no agent. `follow-ups:file`
posts the post-merge checklist of the linked briefs' *After merge, by a human* items, then, only
where `agent:follow-ups` is on the pull request, files the stubs the newest review recorded, posts
its report and takes the label off, as on Actions; `follow-ups:conclude` posts the one failure comment on a run
that stopped. A stub is filed as the App, carrying `needs-triage` and `pr-follow-up`, which no
route answers, so it starts nothing. Actions holds this job in the pull request's concurrency group
so that a label added while a merge's run files cannot file twice; the service relies on its one
worker's chain per item instead, which runs a second run for the pull request only once the first
has ended, whatever `AGENT_LANES` is, and that run finds the label already off and ends silently.
Run one worker: `AGENT_LANES` is slots in one worker, not more workers, and the chain per item is in
that worker's memory, so a second worker would share no lock with it.

A merge job runs `merge:gate`, then `merge:publish` where the gate decided `merge`, then
`merge:conclude` however the run went, and nothing else: no checkout, no setup, no sandbox and no
runner, so the `push` token that makes the merge, with Workflows: write for a pull request that
changes `.github/workflows/`, is never where an agent runs. The gate is told the App's login as the
loop's account, the one an arm is read back by, and **waits for nothing**: on Actions it polls for up
to the review's CI wait, but a merge job runs in the **light lane**, beside follow-ups and
update-branch's gate and clean merge, and a polling gate would hold that lane, so it decides once
and ends, `wait` included, and the next push, check suite's completion or status starts it again.
Merge jobs are **coalesced** per pull request, so they cannot pile up in the light lane: at most
one runs and one waits. Every merge job's deadline is its arrival plus `MERGE_MINUTES` plus a
margin, so in practice a later delivery **replaces** the one waiting, logged `replaced merge job …`,
and the replacing job joins the back of the queue; the rest of this paragraph is the rule that
decides it. A merge job for a pull request with one waiting whose deadline is no
earlier than its own is absorbed by it, and the worker's log says `absorbed by merge job …`; the
one waiting reads the record when it starts, so what the absorbed delivery reported is read too.
Where the one waiting has the earlier deadline, the new one replaces it instead, logged `replaced
merge job …`: a waiting job can reach its deadline behind the jobs before it for its pull request,
and end at its first token request with nothing written, which would lose the fresher delivery it
had absorbed until the next push, check, status or restart. A person adding `agent:merge`, the one
start that arms, at the head its delivery named, also replaces the one waiting, whatever its
deadline, and one waiting that arms is never replaced by one that does not. Nothing is absorbed into the running job, since a gate that read a
check just before it completed would end `wait` with nothing left to start it again.

On a PRD pull request (head `agent/prd-…`), where the review went ahead and the head did not move
while it ran, the worker asks for one more `write` token and runs `review:advance` after
`review:conclude`, as the reusable's advance job does. Advance may put `agent:implement` back on
the PRD's parent. The service answers that label with an implement job again: its gate defers the
PRD without a word, and the same job's implement-prd run builds the next slice. So the whole chain runs on the service, a job per slice, with other jobs between them.
The service keeps nothing of the chain between slices: each gate reads where it stands from the
record, so a worker restarted between two slices picks the chain up at the next
`agent:implement`.

`review:conclude` runs however the phases before it ended, and is told each one's real outcome: a
runner that failed, with the reason it wrote; a token the dispatcher would not grant; a publish
that failed; a phase ended at its time limit. A run that ends before anything can write to the
pull request, because no token to write with was granted, says why in the worker's log instead.

Each run leaves a directory under `WORK_DIR/runs`, named for when it started and its job: the
checkout (a fix job's `checkout` and `publish-checkout`, an update-branch job's `gate-checkout`,
`checkout` and `publish-checkout`, an implement job's `checkout` and `publish-checkout`, and on the PRD path its `catch-up-checkout`
as well, one per job of its reusable that checks out), each subcommand's output directory under `out/` and its log under `logs/`, and
`summary.json`, the job, each phase's outcome, and each subcommand's environment, with every token
redacted. The worker's own log says how each phase ended, redacted the same way.

**The checkouts go when the run ends** (#948), however it ended: finished, failed, timed out, or
thrown. An implement or fix run's checkout holds the repository's installed dependencies, and
kept, a box's disk filled within weeks. What stays is `out/`, `logs/` and `summary.json`, a few
hundred kilobytes, so `agent-box-ctl runs` and a run's logs still work. A checkout the worker could
not remove is named in its log, and the job ends as it would have. To keep them for debugging, set
`KEEP_RUN_CHECKOUTS=true` (the worker's settings, below). Nothing removes the run folders
themselves: delete old ones by hand, such as those older than two weeks, with
`sudo find /var/lib/agent-worker/runs -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +`
(your `WORK_DIR` in place of `/var/lib/agent-worker`). On a box upgraded from a release before this,
the old runs still hold their checkouts; that command removes them with their runs.
`check-box.sh` (`sudo agent-box-ctl check`) reports the free space on `WORK_DIR`'s filesystem: a
warning below 10 GB or 15% free, whichever is larger, and a failure below 2 GB, each naming the run
folders and that command.

**A job that throws ends like any other** (#948). Where the worker's run of a job throws rather
than ending, such as a full disk failing a `mkdir`, the worker still tells the dispatcher the job
ended, `failed`, with the error's message, redacted as a phase's outcome is: the status door lists
it among the finished jobs. The dispatcher posts one comment on the job's issue or pull request,
quoting the error, since no run of the job got as far as saying anything there; where it cannot,
its log says why. The trigger label stays on, so the scan dispatches the item again, and
`SCAN_DISPATCH_LIMIT` keeps a failure that repeats from looping: a scan's job that threw before
its first token request is counted at that notice instead. The exception is `agent:merge`, which
the scan does not count and events start as well. So the comment is posted once per item until a
job on it ends without throwing; a later throw on it is only logged. That memory is the
dispatcher's process's: a restart may post it once more.

The "Workflow run" link in each comment the service posts for an implement, implement-prd or
follow-ups job, and in a fix job's start comment (#932), is the App's own page with the job's id in its fragment,
`https://github.com/apps/<slug>#job-<id>`. GitHub ignores the fragment, so the link still opens the
App's page; the id is the one the run's directory is named for and its `summary.json` holds.
Review and update-branch post no run link on the service, and fix none beyond its start comment. The id is no credential: a token is
minted only for a request signed with the shared secret.

The run index, `deploy/box/runs.sh`, lists the runs on the worker's machine from their
summaries. Run it there as root, as `check-box.sh` is, since `WORK_DIR` is the worker user's alone.
On a box with the control helper (#860) that is `sudo agent-box-ctl runs`, which runs the copy the
last install put in `/usr/local/lib/agent-service`; an upgrade copies nothing to such a box's
home, so a `~/runs.sh` there is whatever the box last had. On a box from before the helper it is
`sudo bash runs.sh`, the copy the upgrade puts in the box's home. Either prints the 20 most recent
runs, newest first, one line each: when it started, its job id, its workflow, the repository and
number, `ok` or `FAILED` and how each phase ended, and how long it took (to when its summary was
written). Given `50` it lists 50, and given a run's `<id>` it prints that run's directory and its
phases in full, or says no run has the id. A run with no `summary.json`, or one that does not parse, is listed as such: a run that
died before it wrote its summary is the one you are most likely looking for. It reads only the
summaries, so it prints no log text and no token, and nothing outside `WORK_DIR/runs`.

What the loop is running now is `agent-service.sh status` (`deploy/host/unraid/status.sh`), run on
Unraid as root, beside the check: `bash /boot/config/agent-service/agent-service.sh status` prints the dispatcher container's
state, whether the worker answers and the jobs it holds in the order they arrived, each with its
state (queued, running in a lane, or waiting for the agent lane) and the phase it is in, and the
plan's usage limit where it holds the agent lane, and the jobs and
the items at `SCAN_DISPATCH_LIMIT` that the dispatcher's state file records. `agent-service.sh status 50` lists
50 of each rather than 20. The worker is asked at its held door from inside the dispatcher's
container, as `upgrade.sh` asks it: the question names no dispatcher instance, so the worker drops
nothing for it, and the shared secret stays in the container. Each part it cannot reach (the
container stopped, the worker down, no state file) is a line saying so, and the rest still
answers. It changes nothing and prints no secret. `runs.sh` on the box says how the runs ended;
`status.sh` says what is held now; and `fleet-check.sh`, beside them, says what `doctor` would of
every repository the service serves (*The upgrade routine*, below).

Every phase has a time limit, as every job on Actions does, so a hung agent cannot hold the queue.
The gate, the checkout, the budget, the setup, the CI wait and the runner share the review's: 15 minutes of CI
wait plus `AGENT_REVIEW_TIMEOUT_MINUTES` (5 where unset), twice where `AGENT_REVIEW_SKEPTIC` is `true`. `review:publish` and `review:conclude`
get 10 minutes each, and `review:advance` 5. A phase still running at its limit is ended, with every process it started,
and the pull request's ending says the review timed out. A fix job's gate gets 15 minutes; the
checkout, `fix:prepare`, the setup and the runner share `AGENT_TIMEOUT_MINUTES` (30 where unset);
`fix:bundle` gets 5 minutes of its own, so a round stopped at its limit still hands its commits
over; publish's checkout and `fix:publish` share 15 minutes, and `fix:conclude` gets 15. A round ended at its limit still bundles,
publishes and concludes: its ending says it timed out, and any commits it made are rescued. An
update-branch job's gate, checkout and merge share 15 minutes; the agent's job's steps share
`AGENT_TIMEOUT_MINUTES` (30 where unset), and a refresh ended at it pushes nothing and says it timed
out; publish's checkout and `update-branch:publish` share 15 minutes, and `update-branch:conclude`
gets 15. An implement job's gate gets 10 minutes; the agent's job's steps share
`AGENT_TIMEOUT_MINUTES` (30 where unset), and a build ended at it publishes nothing and says it
timed out; `implement:bundle` gets 5 of its own, so a build stopped at its limit still hands its
commits over for the rescue; publish's checkout and `implement:publish` share 15 minutes, and
`implement:conclude` gets 15. An implement job's deadline is set from implement-prd's limits, the
longer path's. Implement-prd's gate gets 10 minutes, and the catch-up's checkout and
`implement-prd:catch-up` 10 together; the agent's job's steps share `AGENT_TIMEOUT_MINUTES` (30 where
unset); `implement-prd:bundle` gets 5 of its own, so a build stopped at its limit still hands its
commits over for the rescue; publish's checkout and `implement-prd:publish` share 15 minutes, and
`implement-prd:conclude` gets 15. A follow-ups job's `follow-ups:file` gets 10 minutes, the job's
`timeout-minutes` in `follow-ups.yml`, and `follow-ups:conclude` 10 of its own. A merge job's gate
and publish share 20 minutes, the job's `timeout-minutes` in `merge.yml`, and `merge:conclude` gets
20 of its own. A job's deadline is
set at dispatch and the worker never moves it, whichever lane the job waits in: a hand-off to the
agent lane neither restarts nor extends it. A job that waits in the queue for longer than the
dispatcher's `JOB_DEADLINE_MARGIN_MINUTES` is past its deadline by the time it asks for its next
token, and ends with nothing posted, so set the margin above the longest wait you expect: for an
agent job, the agent jobs ahead of it; for a light one, the light jobs ahead of it and any earlier
job for its item. More agent slots never make a job wait longer than one would, so a margin set
for `AGENT_LANES=1` still covers a larger value: it covers the phases around the runner's, the
agent jobs ahead of a job that fill every slot, any earlier job for its item, and a usage-limit
hold.

### The repository's setup

A repository's setup is its repository variable `AGENT_SETUP`: a script, the install and anything
else its verify command needs, the same text a caller's `setup:` input holds on Actions. Only an
admin can set it. It is never a fleet default ([*Fleet defaults*](#fleet-defaults)). The dispatcher reads it with the other variables and the job carries it; the
worker hands it to the sandbox's shell through the environment, as written, and never splices it
into a command line. Unset or empty, the setup is skipped. A fix job runs it after `fix:prepare`
and before its runner, an implement job after `implement:prepare`, or after
`implement-prd:prepare` on the PRD path, and an update-branch job after `update-branch:prepare`, only where its merge
conflicted; a review after `review:budget` and before the CI wait, as `review.yml`'s *Install
dependencies* step does (#940); a setup check runs it after its
checkout, and the verify command after it ([*The setup check*](#the-setup-check)). A setup that fails starts no
runner, and the round's failure comment quotes the end of its output.

It runs **in the bwrap sandbox, never on the worker's host**, whatever `AGENT_SANDBOX` says of the
agent's, since the host holds what can ask for tokens and setup runs the pull request's code. So
`bwrap` is needed on the worker's host even with `AGENT_SANDBOX=none`. The sandbox is the agent's
shape: the checkout bound read-write at the path the agent will work at (below), its `.git` read-only, so nothing setup runs can
plant a hook or a configuration that host-side git would later run; `AGENT_SANDBOX_RO_BINDS` and
`AGENT_SANDBOX_PATH` for the toolchain; a fresh home and `/tmp`, removed after; no token in its
environment; and the agent's network (#537): wherever `AGENT_SANDBOX_PROXY` is set, under `none`
too, setup's network is its own loopback, and **the proxy is its only way out**, so the proxy must
**let the package registry through** for setup's install. A tool that ignores the proxy variables,
or resolves names itself, fails there: nothing inside resolves a name or reaches an address but
through the proxy. A proxy the sandbox cannot use, an `https:` one or one that is not a URL, fails
setup's phase under `none` with the reason the worker refuses it for under `bwrap`, and starts no
sandbox. Under `none` with no proxy, setup has the host's network, with no proxy variables, as the
agent has there, and the host's firewall is what limits its egress. It is run as Actions runs a `run:` step, by `bash` stopping
at the first failing command, under the job's time limit, and ended with everything it started at
that limit. A setup that exits non-zero fails its phase with the exit status and the end of its
output, kept in full in the run's `logs/setup.log`.

What it leaves in the checkout reaches the agent under either `AGENT_SANDBOX`, and setup sees the
checkout at the path the agent will work at, so a path setup records still holds for the agent. With
`none` the agent works in the checkout itself, and setup sees the checkout at its own path. With
`bwrap` the agent works in a copy at `/home/agent/workspace`, cloned from the checkout's history,
and everything the checkout holds outside git, ignored or not, is copied in beside it, and excluded
there, so none of it comes back as the agent's work; setup sees the checkout at
`/home/agent/workspace` too (#526). So a Python virtual environment, whose scripts name its path,
works for the agent as `node_modules` does.

### The toolchain (`mise.toml`)

`node-version-file` is not read on the service: without a `mise.toml`, the sandbox runs the agent
box's own Node and Python, the ones `/usr`, `AGENT_SANDBOX_RO_BINDS` and `AGENT_SANDBOX_PATH` give
it, one set for every repository on the box. **A repository that needs another Node or Python asks
for it in a `mise.toml` at its root** (`.mise.toml` works too), and the worker installs it in each
job (#822):

```toml
[tools]
python = "3.12"
node = "22"
```

Every job that runs the setup (review, fix, update-branch on a conflict, implement, implement-prd
and the setup check) runs a **`toolchain`** phase right before it: `mise install`, with the box's mise, in
the sandbox the setup gets, in the checkout at the agent's path, with no token and the proxy its
only way out, under the setup's own time limit. It is logged to the run's `logs/toolchain.log`
and named in the run's summary. mise's data directory is `.agent-toolchain` in the checkout,
which the worker first makes git ignore (the checkout's `.git/info/exclude`), so nothing the agent
commits or the worker pushes carries it, and it goes with the checkout: **nothing is kept between
jobs**, each downloads what it asks for again (ADR 0012). The checkout is trusted for that one run
through mise's environment, with no prompt, and no trust is written anywhere.

Once it passed, the installed tools' `bin` directories, as `mise bin-paths` reports them and only
those inside `.agent-toolchain`, come first on the `PATH` of the setup and the verify command, and
on the agent's right after the worker's own `claude`, so a `claude` the repository installs never
shadows the one pinned at `CLAUDE_CODE_VERSION`. **The agent sees the toolchain only under
`AGENT_SANDBOX=bwrap`**: under `none` the runner is a host process holding the job's tokens and
runs `git` by its bare name, so the toolchain stays off its `PATH`, and the run notes that it
reached the setup and the verify command only. **Only the tools reach them**: not the file's `[env]`, its tasks or its hooks, though
`mise install` itself runs any install hooks the file has, in the sandbox, as a pull request's
setup already runs that pull request's code. mise reads whatever else it reads once triggered,
`.tool-versions` included, but a `mise.toml` is what to write. Python is a prebuilt build, so it
needs no compiler.

Without a `mise.toml` the phase is noted as skipped, no sandbox is started, and the job runs as it
did. A failed or timed-out install ends the job as a failed setup does, with the setup not run: the
failure names `mise.toml` and quotes the end of mise's output. A repository whose tree already
has `.agent-toolchain` (a file, a folder, anything in one) is refused the same way before mise
runs, since what is tracked there would not be ignored, and so is one whose `.gitignore`
un-ignores the folder (`!/.agent-toolchain/`, or `!.*`), which the exclude does not win against. A box with no `/usr/local/bin/mise`
says so and to re-run `install-box.sh`.

**The proxy** must let mise's downloads through: `mise-versions.jdx.dev` is on the base list, and
Python's builds come from GitHub's release hosts, also on it; Node needs `EGRESS_PRESETS="node"`.
Another host mise is refused shows in tinyproxy's log; add it with `EGRESS_EXTRA_HOSTS`.

### The setup check

A **setup check** (#821) runs a repository's setup and its verify command on its default branch,
in the sandbox a real job gets, with no agent, so a box missing what a repository needs is found
before the first labelled issue rather than by its run. It is the service's alone: on Actions a
caller's `setup:` already runs in every agent's job. It costs no usage.

**Ask for one** by adding `agent:setup-check` to an open issue of the repository, as someone who
can write to it. The dispatcher creates the label on every repository it serves
([*The loop's labels*](#the-loops-labels)); `init` writes it nowhere. On a pull request, or added by
someone who cannot write, it starts nothing. The scan answers it as it answers every trigger label,
so one left on through a restart runs again.

**The verify command** is the repository variable `AGENT_VERIFY`, beside `AGENT_SETUP`: a script,
the command the repository's `CLAUDE.md` or `AGENTS.md` names as its gate, say `npm run verify`, set by an admin
(`gh variable set AGENT_VERIFY --body "npm run verify"`) and handed to the sandbox's shell
through the environment as written, exactly as `AGENT_SETUP` is. Only the setup check reads it.

**What it does:** checks the default branch out at its head with a `read` token; runs the
toolchain phase, `mise install` where the repository has a `mise.toml`
([*The toolchain*](#the-toolchain-misetoml)), skipped where it has none; where that passed or was
skipped, runs `AGENT_SETUP`, skipped where unset; where that passed or was skipped, runs `AGENT_VERIFY` the same way, as a phase
of its own, logged to the run's `logs/verify.log`; then posts **one comment on the issue** saying
how each step ended: passed; failed, with its exit code and the end of its output; skipped,
and why (no `mise.toml`, `AGENT_SETUP` unset, or `AGENT_VERIFY` unset, which names the variable and how to set it,
and stops the check after the setup); not run, since a step before it did not pass; or timed out.
The comment names the commit checked, and the label then comes off, so it is on exactly while the
check runs. A comment GitHub refuses still takes the label off. The steps share the agent's
job's time limit, `AGENT_TIMEOUT_MINUTES`, since they are what that job runs before its agent; the
report gets 5 minutes of its own. It runs in the worker's agent lane for its whole run, as an
implement job does, though it starts no agent: a setup and a verify command can take as long as an
agent's job, and in the light lane they would hold a merge, a filing or a refresh queued behind
them ([*The worker*](#the-worker)). So it waits for an agent job that arrived before
it, and while the plan's usage limit holds the agent lane.

**On a new repository**, set `AGENT_SETUP` and `AGENT_VERIFY`, then label any open issue
`agent:setup-check` and read the report before labelling the first real one. After an upgrade of
the box, the same label is the smoke test.

### Settings

Read from the environment. A missing required one stops the worker at start, naming each.
`tests/service/settings.test.ts` holds this table equal to `WORKER` in `service/settings.ts`.

| Setting | Kind | Default | Meaning |
|---|---|---|---|
| `WORKER_SECRET` | required | | the secret the dispatcher and the worker share, the dispatcher's own `WORKER_SECRET` |
| `DISPATCHER_TOKEN_URL` | required | | the dispatcher's token door, ending `/token`; the worker announces its start at `/started` beside it, once its own door listens, and each job's end at `/ended`, best effort: a dispatcher it cannot tell forgets the job at its next scan |
| `CLAUDE_CODE_VERSION` | required | | the version of `@anthropic-ai/claude-code` the worker installs at start, so "latest" is never chosen by accident |
| `CLAUDE_CODE_OAUTH_TOKEN` | required | | the agent's model token, handed to the runner alone |
| `WORK_DIR` | required | | where the agent's CLI is installed and each run's directory is kept |
| `JOBS_HOST` | optional | `127.0.0.1` | the address the job door listens on: one the dispatcher reaches |
| `JOBS_PORT` | optional | `8787` | the job door's port; jobs arrive at `POST /jobs`, which the dispatcher's `WORKER_URL` names, and a scan asks what the worker holds at `POST /held` |
| `AGENT_LANES` | optional | `1` | how many jobs the agent lane runs at once (#627): a whole number, at least `1`; the worker refuses to start on anything else, naming it. The light lane stays at one, and two jobs for one item never overlap whatever it is. More slots spend the plan's limits faster and add no capacity: see *Sizing `AGENT_LANES`* above. On the box, set it in `agent-service.conf` and re-run `install-box.sh`, which writes it into `worker.env` |
| `KEEP_RUN_CHECKOUTS` | optional | `false` | whether a run keeps its checkouts in its directory under `WORK_DIR/runs` once it has ended (#948): `false` removes them, keeping `out/`, `logs/` and `summary.json`; `true` keeps them, for debugging. The worker refuses to start on anything but `true` or `false`, naming it. On the box, set it in `agent-service.conf` and re-run `install-box.sh`, which writes it into `worker.env` |
| `WORKER_PROXY` | optional | `""` | an `http:` or `https:` URL: the proxy the worker's own requests (the CLI's install, its token requests) and every subcommand it starts leave through, by `HTTP_PROXY`, `HTTPS_PROXY`, their lower-case forms and `NODE_USE_ENV_PROXY=1`, never with a `NO_PROXY`; empty connects directly, and the worker refuses to start on anything else. It does not reach the sandbox, whose proxy is `AGENT_SANDBOX_PROXY`. Unlike that one it may be `https:`, since the worker names the proxy by its own host, which its certificate names |
| `AGENT_SANDBOX` | optional | `bwrap` | the sandbox the agent runs in, `bwrap` or `none` (spec §3); `none` runs the agent with the worker's own filesystem |
| `AGENT_SANDBOX_RO_BINDS` | optional | `""` | host directories, `:`-separated, bound read-only into the sandbox for the toolchain; the CLI's prefix is added |
| `AGENT_SANDBOX_PATH` | optional | `/usr/local/bin:/usr/bin:/bin` | `PATH` inside the sandbox; the CLI's directory is put first |
| `AGENT_SANDBOX_PROXY` | optional | `""` | an `http:` URL with a host: the proxy every request from the sandbox leaves through, the only way out of the agent's sandbox, and, wherever it is set, of the repository's setup's (spec §3). **Required when `AGENT_SANDBOX` is `bwrap`**, the default: the worker refuses to start with it empty or not such a URL, and refuses an `https:` one, since the sandbox reaches the proxy by a loopback address its TLS certificate does not name. Inside, the proxy variables name a relay on the sandbox's loopback, as an `http:` URL keeping this one's user-info |

The job door also answers `GET /health` with `200`.

## The fleet check

One box upgrade upgrades every repository the service serves at once (ADR 0012), so after one,
check them as a set: the **fleet check** (#825) is `doctor` for every repository, from the
service's side. Run it where the dispatcher runs, with the dispatcher's own settings, and no
argument:

```bash
agent-workflows fleet-check
```

On the worked example's Unraid server that is `agent-service.sh fleet-check`
(`deploy/host/unraid/fleet-check.sh`), which runs it in the dispatcher's container (*A worked example*, below).

**What it checks:** every repository of every installation the dispatcher serves, the App owner's
and the ones `EXTRA_OWNERS` lists. One whose `AGENT_ORCHESTRATOR` is `service` gets `doctor`'s own
rules for a repository on the service, read through the App's API instead of a checkout and `gh`:
a caller pinned before `v0.8.3`, the guard that has the reusables skip, or a caller left installed;
a caller's `setup:` where `AGENT_SETUP` is unset; a missing or retired label; and the domain model's
file. To those it adds three of the service's own: `AGENT_SETUP` unset is a note, `AGENT_VERIFY`
unset is a note naming the setup check (`agent:setup-check`) as what reads it, and a missing label
is an error whose fix says the dispatcher's next scan creates it ([*The loop's labels*](#the-loops-labels)).
Every one of those checks is answered with what the App's token reads, so none is skipped. `doctor`'s
note that it cannot tell whether the App is installed is answered, and left out: the repository was
reached through the App. The checks that are Actions' alone are not run, as `doctor` itself says of
a repository on the service. Any other repository gets one line saying it is not on the service,
and an installation on an account the dispatcher does not serve gets one line saying it is not
checked.

**What it prints:** one line per repository, its name and `ok` or its counts of errors and
warnings, with each finding indented below it, errors first, in `doctor`'s words. A repository or
an installation it cannot read is a line naming it and the reason, and the rest are still checked.
It **exits** `0` where every repository was read and none has an error, `1` otherwise, and `2`
given an argument.

**Read-only.** Each repository is read with a token of its own, minted for it alone with Metadata,
Variables, Issues and Contents, each read, all of which the App already holds
([*Permissions*](#permissions)); it makes no write of any kind. It is not run on a schedule and
opens no issue: a person runs it, and reads it.

### Settings

The dispatcher's own, those it needs, read from the environment, so in the dispatcher's container
they are already set. A missing required one stops it, naming each. `tests/service/settings.test.ts`
holds this table equal to `FLEET_CHECK` in `service/settings.ts`.

| Setting | Kind | Default | Meaning |
|---|---|---|---|
| `GITHUB_APP_ID` | required | | the App's ID, as the dispatcher's |
| `GITHUB_APP_PRIVATE_KEY_FILE` | required | | a path to the App's private key, in PEM, as the dispatcher's |
| `EXTRA_OWNERS` | optional | `""` | the accounts, comma-separated, whose installations are checked besides the App owner's, as the dispatcher serves them |

## The update check

Before an upgrade, ask what it involves: the **update check** (#857, ADR 0013) compares the
installed package's version with the latest GitHub Release of the repository it is released from,
and lists every `Adopter-Action` of every release after the installed one up to and including the
latest, so a jump over several releases misses none. Run it wherever the package is installed (on
a host with no Node of its own, in the dispatcher's container), with no token:

```bash
agent-workflows check-update          # for a person
agent-workflows check-update --json   # for a script
```

On the worked example's Unraid server that is `agent-service.sh check-update [--json]`, which runs
it in the dispatcher's container while it runs, and otherwise in a throwaway container of the
dispatcher's image with the installed package mounted read-only and no settings in it; either way
no secret is printed or put on a command line, and its output and exit code are the subcommand's.

**How it asks.** Two tokenless HTTPS requests, neither to the REST API, whose unauthenticated limit
is 60 requests an hour per address: a `HEAD` of `https://github.com/<owner>/<repo>/releases/latest`,
whose redirect's `Location` names the latest tag, and, only where that is newer than the installed
version, a download of that release's `release-manifest.json` (#856), which holds every release's
actions, each with its scope. It reads and writes nothing else.

**What it prints:** the installed and latest versions, the latest release's URL, and one status:

- `up-to-date`: no release is newer than the installed version.
- `clean-update`: a newer release, and no release after the installed one up to it carries an
  `Adopter-Action`; upgrading is all there is to do.
- `action-required`: a newer release, and one or more actions to read first, each under its
  release's version and URL, with its scope (`Per box`, `Per App`, `Per repository`, or none) and
  the commit and pull request it came from.

With `--json` it prints one JSON object instead, and nothing else on stdout: `installedVersion`,
`latestVersion`, `status`, `releaseUrl`, and `adopterActions`, oldest release first, each with its
`version`, `scope` (`per-box`, `per-app`, `per-repository` or `unscoped`), `text`, `commit` and,
where there is one, `pullRequest`.

It **exits** `0` whenever the check was made, whatever the status, `1` where it could not be (the
redirect named no `v<major>.<minor>.<patch>` release, the manifest is missing or not one, or GitHub
could not be reached), so a failed check is never read as up to date, and `2` given any argument but
`--json`.

### Settings

Read from the environment. `tests/service/settings.test.ts` holds this table equal to
`CHECK_UPDATE` in `service/settings.ts`.

| Setting | Kind | Default | Meaning |
|---|---|---|---|
| `PACKAGE_SOURCE` | optional | `""` | the `<owner>/<repo>` whose Releases are checked, as the deploy scripts' own; empty is the installed package's `repository` field (`github:jeffwlawson/agent-workflows` in this package, so a fork that publishes its own release sets it), and where that names no github.com repository the check is refused |

## Restarts and outages

- **A delivery that arrives while the dispatcher is down is redelivered by it** once it is back,
  where it failed within `REDELIVERY_WINDOW_MINUTES` (default `30`) and the poll is on (*What it
  does not keep*, above): its first poll is at its start. After a longer outage, or with
  `REDELIVERY_INTERVAL_MINUTES=0`, it is lost: redeliver from the App's *Recent Deliveries*, or
  remove the label and add it again. A label a lost delivery added
  to an open item is picked up by the scan at the dispatcher's start (*What it does not keep*,
  above), and so is `agent:follow-ups` on a pull request merged within `SCAN_MERGED_WINDOW_DAYS`,
  whose filing the lost merge never started. What a scan does not list stays lost: the post-merge
  checklist of a merge whose pull request carried no label, above all.
- **A dispatcher restarted alone** recovers the jobs the worker holds queued from it: its start
  scan has the worker drop them and dispatches their items again. With `STATE_FILE` set it keeps
  the rest too: each job that had started (the one running in each lane, and every update-branch
  job waiting for the agent lane after its merge conflicted) is answered at its next token
  request and ends normally, and the scan's counts carry over. With it unset those started jobs
  are lost, each keeping its label until a person adds it again, and the scan's counts start
  from zero (*What it does not keep*, above).
- **The worker's queue is in memory too**: a worker restarted mid-job loses the jobs running and the ones
  waiting behind them. Its start announcement makes the dispatcher scan, which dispatches each of
  them again, the running ones and the queued ones alike, since each item keeps its label. Where
  the dispatcher is down when the worker starts, its own start scans instead. A job that itself
  ends the worker's process is dispatched again by the scan until it has started
  `SCAN_DISPATCH_LIMIT`'s number of times, and then left for a person, with a comment on its item
  saying so (*The scan's limit*, above). A queued job lost before it started is not counted, so it
  is dispatched again at every restart until it runs.
- **A worker restarted while the plan's usage limit holds** forgets the hold and the announcement
  it would have made at the reset: both are in its memory only. Its start announcement makes the
  dispatcher scan, which still skips an item whose resume note names a reset still ahead, so
  nothing is dispatched into the limit. But nothing then asks for a scan at the reset, so a
  waiting item waits for the next scan after it: the next timed scan, within
  `SCAN_INTERVAL_MINUTES`, or with the timer off, either process's next start. And a labelled item
  a job is not held for that has no note, such as one queued behind the stop, is dispatched at
  that start, before the reset, hits the limit, and takes the usage-limit ending itself.
- **A dispatcher restarted while an item waits** reads the item's resume note at its start scan
  and skips it until the reset, so the item is not dispatched early. The worker's announcement at
  the reset makes the new dispatcher scan as it would have the old one.
- **Each piece restarts itself, in order.** Run both processes under something that restarts them
  at boot and after a crash (a container's restart policy, a systemd unit), with the worker
  started after its proxy, and the firewall around the worker's host in place before the worker's
  host starts. The worker installs the agent's CLI again at each start, so give it a moment, and
  the network, before its door answers.

## A worked example: the maintainer's Unraid server

One deployment, recorded so it can be rebuilt; nothing in it is in the package's code. The
dispatcher runs on an Unraid server; the worker runs in a VM on it, the *agent box*, which is the
wall between the agents and the NAS (#364). GitHub reaches the dispatcher through Tailscale Funnel.
The scripts that build, upgrade and check it are the deploy tree, [`deploy/`](../deploy/unraid/README.md)
(ADR 0011, ADR 0013): the front door `agent-service.sh`, run as `agent-service.sh <subcommand>`, with
`lib.sh` beside it, the Unraid adapter in `host/`, the box's scripts in `box/`, and, in `unraid/`,
compatibility shims at the old script names that forward to it. This deployment's own values are in
an `agent-service.conf` beside `agent-service.sh`; none of it is part of the package.

```text
GitHub ─► Funnel :10000 ─► Unraid 127.0.0.1:8790/github   dispatcher (container, host network)
                           Unraid 192.168.250.1:8791/token ◄─ worker asks for tokens
                           ─► 192.168.250.11:8787/jobs      worker (agent-box VM, on agentnet)
                                                            └─ bwrap ─► tinyproxy ─► the internet
```

**The agent box** is an Ubuntu 24.04 VM: Host Passthrough CPU (the agent's CLI hangs on an
emulated one), 4 vCPU, 8 GB, a raw disk, no Unraid shares and no passed-through devices, its own
Autostart off, and a VNC password, since Unraid's console otherwise listens on the LAN without one.
It sits on **`agentnet`**, a libvirt NAT network of its own, `192.168.250.0/24` on bridge
`virbr-agent`, at `192.168.250.11`; the host is `192.168.250.1` on it. That address is a DHCP
**reservation** for the VM's network card (`<host mac='…' ip='192.168.250.11'/>` in the network's
`<dhcp>`), not the first lease the range happened to give: `WORKER_URL` names it, and a rebuilt VM
or a second one on `agentnet` would otherwise take another, and every job would go unanswered.
Inside it:

- bubblewrap, with Ubuntu's AppArmor restriction on user namespaces lifted for `bwrap`;
- Node 24.14 or later, owned by root, and git. Node's tarball stores its files under a build
  account's uid, 1000 or 1001 depending on the release, which on a box whose first user is the
  admin is the admin or the worker's user. Unpacking it as is (`tar` as root keeps owners) hands
  `/usr/local/bin`, ahead of `/usr/bin` on root's `PATH`, to one of them; a release that happens to
  give the admin's uid is no reason to skip the flag, since the next may give the worker's.
  Unpack with `--no-same-owner`;
- tinyproxy, allowing GitHub, the model's API and the npm registry (`registry.npmjs.org`) by hostname, and the
  dispatcher's token door, `192.168.250.1`, which the worker reaches through it. Node tunnels a
  plain `http:` request through `CONNECT` too, so `ConnectPort 8791` sits beside `ConnectPort 443`;
- an nft rule (`meta skuid`) letting the worker's user open connections on loopback alone,
  that is to tinyproxy, so nothing on the box leaves except through the proxy, the worker included.
  For the agent it is now defence in depth: the sandbox has a network of its own, which reaches
  tinyproxy only through the worker's socket, and loopback in there is the sandbox's own, so the
  box's services on `lo`, the job door among them, are out of the agent's reach whatever this rule
  says. The repository's setup has the same network (#537), so for setup too it is defence in
  depth. What it still limits on its own is the worker's own traffic;
- the package installed, as root, under `/opt/agent-workflows`, each version in a folder of its
  own, `versions/<version>`, and `current` a symlink naming the one the worker runs (*The box's
  folder per version*, below), so the worker never fetches it itself. Both take the tokenless install (*Installing the package*, above), with no token: the
  first install, by `install-box.sh`, downloads the release's tarball and its `.sha256` from the
  repository `PACKAGE_SOURCE` names in the `agent-service.conf` beside it, checks the digest and
  installs the tarball, stopping with the URL named and the package untouched where a download
  fails or the digest does not match; an upgrade installs a tarball Unraid downloads and copies
  here (*Upgrading both*, below);
- the worker as a systemd unit running that install through `current` (`node
  /opt/agent-workflows/current/node_modules/@jeffwlawson/agent-workflows/dist/cli.js worker`) as the
  worker's user, after tinyproxy, its settings in an `EnvironmentFile` only root can read,
  `WORKER_PROXY` sending its own traffic and every step it runs through tinyproxy, on
  `127.0.0.1:3128`:

```text
WORKER_SECRET=<shared with the dispatcher>
DISPATCHER_TOKEN_URL=http://192.168.250.1:8791/token
CLAUDE_CODE_VERSION=<a pinned version>
CLAUDE_CODE_OAUTH_TOKEN=<from `claude setup-token`>
WORK_DIR=/var/lib/agent-worker
JOBS_HOST=192.168.250.11
JOBS_PORT=8787
WORKER_PROXY=http://127.0.0.1:3128
AGENT_LANES=1
AGENT_SANDBOX=bwrap
AGENT_SANDBOX_PROXY=http://127.0.0.1:3128
```

`AGENT_LANES` is `agent-service.conf`'s, `1` where unset (*Sizing `AGENT_LANES`*, above).
`AGENT_SANDBOX_RO_BINDS` and `AGENT_SANDBOX_PATH` keep their defaults: Node is under `/usr/local`,
which the sandbox's read-only `/usr` already holds, and `/usr/local/bin` is on the default path.

**The `agentnet` firewall** is the User Script `agentnet-firewall`, run *At Startup of Array*.
It puts an `AGENT-EGRESS` chain in the `mangle` table's `PREROUTING`, which libvirt, Docker and
Tailscale do not reorder, matching traffic from `virbr-agent`: established connections return; DNS
to `192.168.250.1:53`, DHCP, and the dispatcher's token door at `192.168.250.1:8791` are allowed;
everything to `0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, `224/4`
and `240/4` is dropped, and all of the bridge's IPv6. Only then does the script start the VM, so
the VM's own Autostart stays off. This firewall is a control in its own right, not made redundant
by the sandbox's network: it is what holds the whole VM, not only the agent, off the LAN and the
NAS, and what holds tinyproxy itself to the token door among `agentnet`'s addresses. The token door
is reachable from inside the agent box, the sandbox included through tinyproxy, which is why it
mints only for a request signed with `WORKER_SECRET`, a file the sandbox cannot see; that signature,
too, stays a control of its own.

**The dispatcher** lives in `/mnt/user/appdata/agent-dispatcher/`: the App's key, `app.pem`, its
settings, `service.env`, and the package, installed into `pkg/` by a throwaway container
(`docker run --rm … node:24-alpine npm install --prefix /pkg /release/<tarball>`) from the
release's tarball, which `install-unraid.sh` downloads and checks as `install-box.sh` does, so the
server never holds a token for the package either. `service.env` is root's alone; `app.pem` belongs to the user the container runs as,
uid 99, mode 600:

```text
GITHUB_APP_ID=<the App's ID>
GITHUB_APP_PRIVATE_KEY_FILE=/app/app.pem
GITHUB_WEBHOOK_SECRET=<the App's webhook secret>
WORKER_URL=http://192.168.250.11:8787/jobs
WORKER_SECRET=<shared with the worker>
WEBHOOK_HOST=127.0.0.1
WEBHOOK_PORT=8790
TOKEN_HOST=192.168.250.1
TOKEN_PORT=8791
STATE_FILE=/state/dispatcher.json
STATUS_PORT=8792
```

It runs as a container with host networking, since libvirt's NAT network admits new connections
from the host and not from a container on Docker's own bridge, and restarts unless stopped. It runs
as `99:100` (Unraid's nobody:users), not root: it is the process the internet reaches, through the
Funnel, and it holds the App's key. That user has no home in the image and `/app` is read-only, so
it starts in `/tmp` with `HOME` there. Its one writable place is `state/` in the appdata folder,
owned by uid 99 and mounted read-write at `/state`, where `STATE_FILE` keeps its jobs and the
scan's counts across a restart (*What it does not keep*, above):

```bash
docker run -d --name agent-dispatcher --restart unless-stopped --network host \
  --user 99:100 -w /tmp -e HOME=/tmp \
  --health-cmd 'wget -q -T 5 -O /dev/null http://127.0.0.1:8790/health || exit 1' \
  --health-interval 30s --health-timeout 10s --health-retries 3 \
  --env-file /mnt/user/appdata/agent-dispatcher/service.env \
  -v /mnt/user/appdata/agent-dispatcher:/app:ro \
  -v /mnt/user/appdata/agent-dispatcher/state:/state node:24-alpine \
  node /app/pkg/node_modules/@jeffwlawson/agent-workflows/dist/cli.js dispatcher
```

`install-unraid.sh` makes `state/`, sets `STATE_FILE` in `service.env` and creates the container
with the mount, replacing one created before it without. The health check asks the webhook door's
`/health` with the image's `wget`, so Unraid's Docker tab shows the container healthy or not
rather than only running.

Docker reads `--env-file` when it creates a container, not when it restarts one, so a change to
`service.env` means a new container. An upgrade is an install at the new version into `pkg/` and a
`docker restart`, or, where the container differs from what `install-unraid.sh` would make, a new
container made as the install makes it: both use the one drift check and create step in
`dispatcher-container.sh` (#691). So an upgrade gives a container made before the state file its
`/state` mount by itself, adding the install's `STATE_FILE` line to a `service.env` without one
and making `state/`, and a container made before the health check gets one the same way; it
changes no other line but the status door's, below, and asks for nothing. The worker is moved to the same version alongside, since a worker refuses jobs
from a dispatcher of another release (*Upgrading both*, below). **Tailscale Funnel** publishes the webhook door, on port 10000 (the server's `serve` already
holds 8443):

```bash
tailscale funnel --bg --https=10000 http://127.0.0.1:8790
```

The App's webhook URL is then the server's Funnel name, `https://<node>.<tailnet>.ts.net:10000/github`.
Leave *Settings → Tailscale → Allow Tailscale Funnel* at **Yes**, or the plugin's watcher removes
the Funnel.

**The status door** ([*The status door*](#the-status-door), above) is on here, though the package
leaves `STATUS_PORT` empty: `install-unraid.sh` writes `STATUS_PORT=8792` into `service.env`, an
upgrade adds that line to a `service.env` without one, or replaces one naming another port, and
recreates the container for it, and both publish the door to the tailnet alone with **Tailscale
Serve**, never the Funnel, where it is not already so:

```bash
tailscale serve --bg --https=8792 http://127.0.0.1:8792
```

The Priority Board is then at `https://<node>.<tailnet>.ts.net:8792`, from a laptop or phone on the
tailnet; the door has no login, so the Funnel stays the webhook door's alone, and a `SERVE_PORT`
equal to `FUNNEL_PORT` is refused. `agent-service.sh check` asks the door's
`http://127.0.0.1:8792/health` for `200` and reads `tailscale serve status` for `:8792` proxied to
it and not on the Funnel, failing on either. `STATUS_PORT` and `SERVE_PORT` in `agent-service.conf`
move it; `STATUS_PORT=""` there turns it off, so the install writes no line, neither script runs
`tailscale serve`, and the check skips the door.

**Upgrading both** is one command, run as root on Unraid, and needs no token:

```bash
bash /boot/config/agent-service/agent-service.sh upgrade [--now] [--sync-box] [--no-fleet-check] latest|<version>
bash /boot/config/agent-service/agent-service.sh upgrade --auto [--no-fleet-check]
```

(`upgrade.sh`, the compatibility shim, takes the same and runs the same. `--auto`, for a schedule,
is under *Upgrading on a schedule*, below.)

`latest` is the version the update check names ([*The update check*](#the-update-check)), asked
in the dispatcher's container as `agent-service.sh check-update` asks it; where a release since the
installed one asks for an adopter action, it says so and goes on, so read them first. Where the
dispatcher has the latest installed already, it installs and restarts nothing: it runs both checks
and says both machines already run it, or fails naming the `upgrade <version>` that installs it on
both.

First it brings the host's deploy tree to the release's: it downloads `agent-service-<version>.tgz`
and its `.sha256` (#856), checks the digest, and, where any script in it differs from the one
here, writes each such file in place (a new file renamed onto the old) and starts again on the new
scripts, once: the run it starts is given `--reexec`, which updates nothing again, and the version
this run resolved, so a `latest` is not asked again and a release published in between is not
installed with the scripts of the one before it. A refusal after that says the deploy scripts were
updated, not that nothing changed. Only the files
the bundle holds are written, never `agent-service.conf`, `known_hosts` or `BOX_SSH_KEY`'s key. A
bundle that does not match its digest, or holds anything outside `deploy/`, stops the run before a
script or a service is touched. A release published before the bundle (its download answers `404`)
keeps the scripts the host has, which then install that release's package, so a rollback across
that line still runs.

Then it downloads the release's tarball and its `.sha256` on Unraid (the tokenless install,
above, from the repository `PACKAGE_SOURCE` names in `agent-service.conf`) and checks it. Where the
box has its **control helper** (#860, ADR 0013), the box downloads and checks the release itself
and nothing is copied to it: `install-box.sh` installs `/usr/local/sbin/agent-box-ctl`, root's and
mode 755, the box's scripts it runs in `/usr/local/lib/agent-service`, and its settings in
`/etc/agent-service/box.conf`, root's and mode 644, and, where `BOX_SSH_USER` is set, gives that
account the helper alone with no `sudo` password, by `/etc/sudoers.d/agent-workflows-upgrade`,
which `visudo -c` checks before it is put in place (where `visudo` refuses it, the run stops with
no rule written). The upgrade asks `sudo -n -l` on the box whether it may run it, and where it
may, every box step is the helper's subcommand: `install <version>`, `restart <version>`, `check`,
and with `--sync-box`, `sync-box <version>`. The helper refuses any other argument, an option or a
path character with exit 2 before it does anything; reads the repository and the package's name
from `box.conf`, never from the caller, whose environment it drops; downloads the tarball and the
deploy bundle over https only and checks both against their `.sha256` before it writes anything;
then updates itself and the box's scripts from the bundle (a release from before the bundle keeps
them) and installs the package. So a box admin account that is taken over can run only the
helper, and the helper installs nothing that account can write. The `worker` user gets no `sudo`
at all: `install-box.sh` refuses a `BOX_SSH_USER` that is it, or root.

On a box from before the helper, the upgrade says so in one line, naming `--sync-box`, and goes
on as before: it copies the tarball to the box over ssh as `BOX_SSH_USER`, with the box's `upgrade-box.sh`, `check-box.sh`, the run
index `runs.sh` and `install-box.sh`, each where it is in `box/`, and the conf, where the digest is
checked again. `install-box.sh` is run only with `--sync-box`, below: without it the upgrade
installs no packages and leaves the proxy alone. The helper is copied beside it, since it installs
it. A step a release asks for on the box is `agent-service.sh upgrade --sync-box <version>`, not a
`sudo bash ~/install-box.sh` of its own: on a box with the helper nothing is copied to its home,
so that copy is whatever the box last had.

With `--sync-box`, the worker's restart is the box's whole install instead: `install-box.sh` at
the version (the helper's `sync-box`, which runs the verified bundle's copy, or the copied one
under `sudo` on a box without the helper), which brings the box's packages, mise, proxy and helper
to the release, the step a `Per box:` adopter action asks for, and restarts the worker, after the
wait and before the dispatcher, as the restart would. `install-box.sh` asks for a secret only where
the worker's settings lack it, and needs a terminal only then, so over ssh it runs as it is. One
run with `--sync-box` on a box from before the helper installs it. Then it
installs on both with neither service touched, waits for the worker to hold no job, restarts the
worker and straight after it the dispatcher, and runs both check scripts, failing where their versions or the shared secret's fingerprints differ.
Where they match, it runs the fleet check, read-only, as `agent-service.sh fleet-check` runs it
([*The fleet check*](#the-fleet-check)), and ends with its exit code: a repository's finding is
reported and the upgrade is kept. `--no-fleet-check` skips it.

A run asks for the box's ssh password once (not at all with a key) and, on a box without the
helper, for its `sudo` password once, so run it from a terminal. It opens one ssh connection that every later ssh and scp of the
run shares, its socket in a private directory under the system temp directory (`/boot` is FAT and
cannot hold one), and hands the `sudo` password to each `sudo` on the box on its stdin, never on a
command line, in output or in a file. A key `BOX_SSH_KEY` names is used through a mode 600 copy in
the same directory, removed at the end. With no terminal to read the password from, a `sudo` that
wants one fails, saying so; where the shared connection cannot be opened, each step connects on its
own, and ssh may ask again.

The wait is there because the worker's queue is in memory (*The worker's queue is in memory too*,
above): a restart drops every job it holds, and a running one, which may have run for most of its
time limit, starts again from the beginning. So the script asks the worker's held door which jobs
it holds, from inside the dispatcher's container with the `WORKER_SECRET` already set there, so
the secret is never printed, written or put on a command line. The question names no dispatcher
instance, so it is a read only and the worker drops nothing for it. Nothing held, it goes on;
anything held, it waits, printing the jobs (workflow, repository and number), a line when they
change and a line every five minutes, for up to `IDLE_WAIT_MINUTES` in `agent-service.conf`, 90 by
default: one job reaching the longest default time limit, implement-prd's 65 minutes, with room to
spare. Past the bound it restarts nothing, says both machines have the version installed, names
what is still held, and names the two ways on: run it again later, or run it with `--now`, which
restarts without asking and drops what the worker holds. A worker it cannot ask (unreachable, a
refused signature, an answer that is not a list of jobs) is not read as idle: it stops the same
way, naming `--now`. The one exception is a `404`, from a worker of a release before the held door,
where it says it cannot tell and goes on. One window stays open: a webhook that lands between the
worker's empty answer and its restart queues a job the restart drops, and the dispatcher's scan
dispatches it again.

Between the two restarts the dispatcher gets 409 from the worker, its scan's dispatches included;
the script says for how many seconds. The
restarted dispatcher's own scan dispatches the dropped jobs again. Where the worker's restart fails, it
stops before restarting the dispatcher, and where any step stops it prints the commands that
finish the job, or the way back: `agent-service.sh upgrade` at the earlier version, which on the
box points `current` back at its folder, installing it first only where it has been pruned. Its halves, `upgrade-unraid.sh` and
`upgrade-box.sh`, each install a tarball they are handed and can still be run alone, to recover or
roll back one machine. A release published before its tarball was attached to it cannot be rolled
back to by script: none of these scripts installs a release without its tarball.

**The box's folder per version** (#901). The worker starts every step of a job as `node <its
package's cli.js> <subcommand>`, so an install over the package it runs would hand a job that is
running the new release's steps halfway through: on 2026-12-01 two jobs a v0.9.20 worker held
during the install of v0.9.21 ran v0.9.21's publish, which needed an input that worker never
passed. So on the box:

- **Each version has its own folder**, `/opt/agent-workflows/versions/<version>`, an npm prefix of
  its own. An install (`upgrade-box.sh --install`, the helper's `install`) puts the version in its
  folder, through a staging folder renamed once whole, and changes nothing the running worker
  uses. A version whose folder is there already is not installed again.
- **`current`**, `/opt/agent-workflows/current`, is a symlink naming the folder the worker's unit
  starts. Only the restart (`upgrade-box.sh --restart`, the helper's `restart`, or
  `install-box.sh`) moves it, by a rename, straight before it restarts the unit. So the install
  phase's promise holds: the running worker is not touched.
- **The worker runs steps from its own version.** At its start it resolves its own `cli.js` by
  its real path, through `current`, and keeps that: a worker started as one version starts every
  step from that version's folder after `current` names another. A job runs wholly on the version
  it started on.
- **Rolling back** is moving `current` back. `agent-service.sh upgrade <earlier version>`, or
  `--auto`'s rollback, points it at the earlier version's folder, installing that version first
  only where its folder has been pruned. Nothing is ever installed over a folder a running worker
  uses. Before a restart, `--auto`'s put-back installs nothing on the box at all: `current` never
  moved. **Back across this layout**, to a release from before it, that release's box scripts
  install in `/opt/agent-workflows` itself and restart a unit that starts through `current`,
  which they never move, so their restart would leave the worker where it was. The way back there
  is the box's whole install at that release, `agent-service.sh upgrade --sync-box <earlier
  version>`, whose `install-box.sh` puts the unit back as that release had it. `upgrade` adds
  `--sync-box` itself where the release's deploy bundle holds box scripts from before this layout,
  saying so; on a run given `--reexec`, which reads no bundle, give it yourself. That install
  leaves `current` and the later version's folder where they were, so the box's scripts never
  read the layout from `current` being there: they read it from the unit's `ExecStart`. The way
  forward again is `--sync-box` too; a plain upgrade's restart is refused, changing nothing.
- **Old versions are pruned** after a restart the worker said it is listening from: every folder
  but `current`'s and the one `current` named before (the way back) is removed. Where the worker
  does not say it listens at the version, nothing is removed.
- **Version checks read `current`.** `check-box.sh` reports the version `current` points at and
  fails where the worker last started another, or where the unit does not start the worker
  through `current` (or there is no `current`); the host's upgrade
  still fails where the worker runs another version than the dispatcher. `upgrade-box.sh` says
  "Installed now:" of what `current` names.

`PREFIX` in `agent-service.conf` (or `box.conf`) still moves the whole of it: the folders are
`$PREFIX/versions/<version>` and the pointer `$PREFIX/current`. The box's scripts no longer read a
`PKG_JSON`. The Unraid dispatcher keeps its one install prefix: it starts no steps from disk.

A box installed before this layout, with the package in `/opt/agent-workflows` itself, is moved to
it by the next `install-box.sh`, through `agent-service.sh upgrade --sync-box <version>` or
`sudo agent-box-ctl sync-box <version>`: it puts the version in its folder (copying the install
the box has where it is that version), makes `current`, rewrites the unit's `ExecStart` to go
through `current`, restarts the worker, and only once it listens removes the old install. The
worker's settings, its `WORK_DIR` and the agent's CLI installed there are left as they are, and a
second run changes nothing. Until then an upgrade's restart on that box is refused, changing
nothing and naming the command that moves it; its install puts the version in its folder and
touches nothing else.

**The upgrade routine** turns "every repository at once" into "every repository checked at once".
After every upgrade of both:

1. Upgrade: `bash /boot/config/agent-service/agent-service.sh upgrade latest` (or `<version>`), as above.
2. Read the fleet check the upgrade ends with, or, after `--no-fleet-check`, run it:
   `bash /boot/config/agent-service/agent-service.sh fleet-check`, as root on Unraid. It
   runs `fleet-check` in the dispatcher's container with the settings already set there, so no
   secret is printed, written or put on a command line, and takes no argument
   ([*The fleet check*](#the-fleet-check)). Read each repository's line; a missing label is one
   the dispatcher's next scan creates, so a restart of the dispatcher, or the next timed scan,
   mends it.
3. Add `agent:setup-check` to an open issue in each repository on the service, and read each
   report ([*The setup check*](#the-setup-check)): it runs the repository's setup and its verify
   command on the box, as a real job would.
4. On a failure, roll back, `bash /boot/config/agent-service/agent-service.sh upgrade <earlier version>`, and
   file an issue naming the release, the repository and what broke.

The routine starts no setup check by itself; each is a label a person adds.

**Moving an existing box onto the control helper**, once, so no upgrade asks for a password
again: on Unraid, copy the release's deploy tree to `/boot/config/agent-service/` (keeping
`agent-service.conf` and `known_hosts`), set `BOX_SSH_KEY` in `agent-service.conf` to a key the
box's `BOX_SSH_USER` accepts, and run, from a terminal,

```bash
bash /boot/config/agent-service/agent-service.sh upgrade --sync-box <version>
```

naming the release, not `latest`: `latest` is asked of the dispatcher's installed package, and a
package from before the update check (v0.9.20 or older) has no `check-update`, so the run refuses.
It asks for the box's `sudo` password one last time, and its `install-box.sh` installs
`/usr/local/sbin/agent-box-ctl`, `/etc/agent-service/box.conf` and
`/etc/sudoers.d/agent-workflows-upgrade`. Check with `agent-service.sh check-update`, then an
`agent-service.sh upgrade latest` that asks for nothing.

**Upgrading on a schedule** is `agent-service.sh upgrade --auto` (#862, ADR 0013): the same
upgrade to the latest release, for an Unraid User Script, a `systemd.timer` or `cron`, with
nobody at it. Schedule it only once a manual `upgrade latest` asks for nothing. On Unraid, a User
Script on a schedule of your choosing (daily, say) holding

```bash
bash /boot/config/agent-service/agent-service.sh upgrade --auto
```

It asks for nothing: ssh runs in batch mode, and a box without the control helper is refused with
an alert, never a password prompt. Each run, in order:

- **Up to date**: it exits `0` and prints nothing.
- **Any `Adopter-Action`** between the installed version and the latest, of any scope (`Per box:`,
  `Per App:`, `Per repository:` or none): it changes nothing on either machine, tells a `warning`
  listing the version and each action as `check-update` prints them, and exits `0`. A person
  does each action and upgrades by hand (`--sync-box` for a `Per box:` one); a box's base is never
  changed unattended.
- **The worker holds a job** on its held door: it changes nothing and exits `0`, without waiting
  `IDLE_WAIT_MINUTES`; the next run tries again. An interactive upgrade still waits. It asks
  again once both machines have the release installed, before restarting either; where the
  worker took a job meanwhile, it installs the version the dispatcher had again on both, which
  both still run (on the box that installs nothing: `current` never moved), restarts neither and exits `0`, telling nothing and leaving the release for the
  next run. Where it cannot ask then, it does the same and refuses, as below.
- **A step fails once a package is installed** (an install, a restart, either check, the
  versions or the shared secret's fingerprints): it rolls both machines back to the version the
  dispatcher had. Before either service is restarted, that is installing it again on both,
  restarting neither, so it waits for nothing. After a restart, it is the same upgrade at that
  version, keeping this tree's scripts and restarting without waiting. Then it tells an `alert` naming the
  failure and whether the rollback worked, and exits `1`. Later runs do not try that version
  again; upgrade to it by hand, or wait for the next release. On the box a rollback moves
  `current` back to the earlier version's folder; it needs the earlier release's tarball only
  where that folder has been pruned, and on Unraid always, as any rollback there does.
- **Both match**: it runs the fleet check. Where it passes, it tells `normal` and exits `0`; where
  it finds a problem or cannot read a repository, it keeps the upgrade, tells a `warning` with the
  repositories that are not `ok`, and exits with the fleet check's code.
- **A refusal** (a setting missing, the dispatcher's container not answering, `check-update`
  failing) changes nothing, tells an `alert` and exits `2`.

**Its notifications** go to `NOTIFY_CMD` in `agent-service.conf`: a command run with the
severity (`normal`, `warning` or `alert`), a subject and a body as its three arguments. Unset, on
Unraid it is Unraid's own `/usr/local/emhttp/webGui/scripts/notify`, where that is executable,
so they reach the agents in *Settings > Notification Settings*; elsewhere they are printed. Each
event is told once a version: what was told is kept in `agent-service-notified` in the
dispatcher's state folder (`STATE_DIR`), so a held release warns once, not on every run. A
notification that could not be sent is not recorded, so the next run sends it. None carries a
secret: each is versions, the actions' text, the checks' findings and the fleet check's lines.

**After a reboot the chain comes back on its own**, as #374 showed with the prototype, the same
chain of units and scripts: the array
starts, `agentnet-firewall` puts the rules in and starts the VM, the VM's units start in order
(its egress rules, tinyproxy, the worker), the dispatcher's container comes back, and the Funnel
stays public. About 11 minutes from *Reboot* to a review. Restarting the VM service alone does
**not** bring it back (Unraid cannot remount `libvirt.img` until a reboot), so reboot the server
instead of turning VM Manager off and on. Deliveries made while it was down or restarting are
redelivered by the dispatcher within `REDELIVERY_WINDOW_MINUTES`, as above, and lost only past the
window or with the poll off. A label a lost one added to an open item is dispatched by the
dispatcher's start scan, and so is a recent merge's filing where `agent:follow-ups` is still on;
only what a scan does not list, the post-merge checklist of a merge carrying no label above all,
needs a hand.
