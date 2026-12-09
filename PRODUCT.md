# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **The maintainer**, who runs the loop on their own repositories (this one, bpc-watch,
  unraid-stacks) and is its first and, so far, only adopter (ADR 0001). They add trigger labels on
  GitHub and decide merges; the loop does the work in between.
- **Other adopters**: anyone who installs the npm package and its callers, or the self-hosted
  service, on their own repositories (ADR 0011). Nobody outside has adopted it yet; the install
  is built so they can.

The **status board** (the status door's web UI) is looked at three ways, all confirmed:

- at a desk, as a browser tab open while working, checked to see whether anything needs a human;
- on a phone over Tailscale, away from the desk, for a quick look at whether the loop is healthy;
- by other adopters, on their own loop, through whatever proxy their host provides.

## Product Purpose

A GitHub Actions agent loop: a labelled issue becomes a reviewed pull request with no human in the
middle. The human is at the end, where the merge is decided. Success is a loop the maintainer can
leave running: labels in, reviewed pull requests out, and a clear signal only when a human must
act.

The status board exists because the self-hosted service runs the workflows outside GitHub
Actions, so GitHub's Actions tab no longer shows what is running (ADR 0014). It answers, at a
glance: does anything need me, what is running, what is next, and what just finished.

## Positioning

- Runs on a Claude subscription, which GitHub Agentic Workflows (the nearest alternative) refuses,
  and outside Actions on hardware the operator owns (ADR 0001).
- The loop logic is built and tested: the fix-round budget, PRD slices, the red check, review
  against acceptance criteria, and a merge that executes the human's decision (ADR 0009).
- The contract is the product; the adapters (Actions callers, the service, Unraid) are
  conveniences (ADR 0011).

## Operating Context

- **Trigger labels** drive everything: `agent:implement`, `agent:review`, `agent:fix`,
  `agent:update-branch`, `agent:merge`, `agent:follow-ups`, `agent:setup-check`. Adding a label is
  how a human starts or retries a job; the labels are GitHub's, with the colours `init` gives them.
- **The service**: a dispatcher (webhook door, token door, status door) and a worker with two
  lanes, the agent lane (up to `AGENT_LANES` jobs at once, one by default, held by the Claude usage limit) and the light lane.
  Installed and operated with `agent-service.sh`; on Unraid, the status door is published over
  Tailscale Serve.
- **Recovery** happens on GitHub (re-adding a label) or on the host (`agent-service.sh status`),
  never on the board.
- Domain language lives in `GLOSSARY.md`'s glossary: item, job, lane, hand-off, scan limit,
  Needs you, and the rest. Use it.

## Capabilities and Constraints

- **The board is strictly read-only** (`GET`/`HEAD` only). Any future operator action must sit
  behind operator-identity authentication plus origin checks, never loopback trust alone
  (ADR 0014).
- **Locked for the board:** no new npm dependencies; no external CDN; no `innerHTML` with dynamic
  data; strict CSP (`script-src 'self'`, `style-src 'self'`); every file it loads is one the door
  serves from its own origin.
- **The board shows what the worker reports and nothing more.** The dispatcher keeps the last 50
  ended jobs in memory only, so history is partial and resets when the service restarts. Per-step
  durations are not recorded yet (#893).
- Runners and commands take no arguments; a failure always writes a reason a human can act on
  ([`AGENTS.md`](./AGENTS.md)).
- Open decisions: a search on the board (#892); per-step durations (#893).

## Brand Commitments

- Name: **agent-workflows** (`@jeffwlawson/agent-workflows`). The board's title is "Agent
  Workflows".
- The board sits beside GitHub in the maintainer's day and borrows GitHub's conventions (label
  pills, inline code for a label in text, issue and PR links) so it reads as part of that world.
- Decided for the board in 2026-11: no coloured side-stripe borders; colour carries status in
  text, icons and thin full outlines only; surfaces stay neutral; the Claude usage-limit pause
  is calm, never red; red is kept for what is actually wrong.

## Evidence on Hand

- The maintainer's own repositories running the loop; no outside adopters, testimonials or
  metrics exist, and none may be invented.
- The golden-PR prompt evals in `evals/` (#617, #717).
- ADRs 0001 to 0014 in `docs/adr/`, and `docs/landscape.md` (the alternatives survey, #389).

## Product Principles

1. **A human only where a human decides.** The loop runs itself; it stops and says so when it
   needs the maintainer, in words that name the next step.
2. **Quiet until it matters.** Normal operation, an expected wait, and a usage-limit pause stay
   calm; alarm is reserved for what is wrong.
3. **Honest state.** Show what the system knows, say what it does not (partial history,
   unreachable worker), and never present stale data as live.
4. **Read here, act on GitHub.** The board observes; labels and `agent-service.sh` change things.
5. **Works for someone else's install.** Host-agnostic by default; nothing assumes the
   maintainer's own box.

## Accessibility & Inclusion

WCAG 2.2 AA for every user-facing surface, confirmed. On the board that means:
- text contrast of at least 4.5:1 in both themes;
- visible keyboard focus;
- status changes announced to screen readers;
- tap targets sized for a phone;
- type that respects the reader's own browser text size.
