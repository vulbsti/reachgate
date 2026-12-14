# reachgate

**Compiler-style async race, fault, and behavioral diff verifier for JavaScript & TypeScript.**

Drop a 15-line `verify()` check straight into **Vitest** or **`node:test`** (or run the CLI). `reachgate` systematically explores concurrent `await` orderings, virtual clock expirations, and post-effect network timeouts on your real async code—giving you a plain-English play-by-play when something breaks, an honest coverage receipt when it passes, a git-native PR behavioral diff, and a 1-click standalone regression test.

- **Zero formal-verification jargon.** Write normal async tests with `sim.concurrent`, `sim.store`, `sim.service`, `sim.fn`, and `sim.clock`. No separate DSL, no `affordances`, no state-abstraction boilerplate.
- **Catches real async & distributed bugs.** Two-phase service yields pause both *before* a remote call runs and *after* its side effect happens (before the reply reaches the caller), exposing TOCTOU races, retry-after-timeout double charges, stale reconnect replies, deadlocks, and lease-expiry bugs.
- **Honest 3-state verdicts (`PASS` / `FAIL` / `INCOMPLETE`).** Zero speculative pruning that could silently skip bugs. If a schedule budget cuts exploration short or an async call is left permanently unsettled, `reachgate` reports `INCOMPLETE` (exit 3)—never a false green `PASS`.
- **Behavioral PR diff without baseline merge conflicts.** `reachgate diff --base main` checks out `main` in a temporary worktree, compares both reachable outcomes (replaying `main`'s winning schedules before blaming) and **sequence → observation** equivalence—catching subtle regressions even when no bug-specific assertion was written.
- **Executable regression tests & visual trace viewer.** Every confirmed failure writes a self-contained `.reachgate/trace.html` swimlane timeline and exports to a runnable `node:test` or Vitest regression test via `reachgate export-test` (or a zero-`reachgate` Promise-gate scaffold with `--standalone`).
- **Zero runtime dependencies.** Plain Node.js ESM (`>=20`, native `.ts` on Node `22.6+`), complete TypeScript definitions in [`index.d.ts`](index.d.ts).

## Install & 1-command setup

```bash
npm install -D github:vulbsti/reachgate
npx reachgate setup
```

`reachgate setup` detects your test runner (`vitest` or `node:test`), installs the verification skill and common async failure patterns (`SKILL.md` + `PATTERNS.md`), and adds concise verification guidance to `AGENTS.md` / `CLAUDE.md` — without cluttering your repo with toy demo files.

After setup, you prompt your coding agent normally (e.g. *"Add autosave to the editor"*). The agent identifies what could go wrong from the user's perspective, reuses your existing test fixtures with `reachgate`, confirms both the fix and normal behavior, and leaves a permanent regression check inside `npm test`.

## Quickstart (15 lines inside Vitest or `node:test`)

```ts
import assert from 'node:assert/strict';
import { verifyTest } from 'reachgate/node-test'; // or createVerifyTest(test) from 'reachgate/vitest'
import { CheckoutService, createStripeGateway } from './checkout.ts';

verifyTest('checkout handles concurrent pay, webhook, and cancel', async (sim) => {
  const db = sim.store({ 'ord-1': { id: 'ord-1', total: 100, status: 'pending' } });
  const rawStripe = createStripeGateway();
  const stripe = sim.service(rawStripe, { name: 'stripe', faults: { charge: ['timeout'] } });
  const checkout = new CheckoutService(db, stripe);

  await sim.concurrent({
    pay: () => checkout.pay('ord-1'),
    onStripeWebhook: () => checkout.onStripeWebhook('ord-1', 'succeeded'),
    cancel: () => checkout.cancel('ord-1'),
  });

  assert.ok(rawStripe.totalCharged('ord-1') <= 100, 'Customer double-charged!');
  sim.expectOutcome(db.peek('ord-1').status, ['paid', 'cancelled']);
});
```

### When a bug exists

```text
FAIL  checkout handles concurrent pay, webhook, and cancel (6ms)

  Rule broken:
    Customer charged $200 for a $100 order (double charge!)

  Exact sequence that broke it (replayed cleanly twice on fresh runs):
     1. pay()              read ord-1 → {"id":"ord-1","total":100,"currency":"USD","status":"pending"}
     2. pay()              stripe.charge("ord-1", 100, "key_0.6270739405881613") → {"chargeId":"ch_1"}
     3. pay()              stripe.charge TIMED OUT on caller (after stripe.charge already processed it!)
     4. pay()              stripe.charge("ord-1", 100, "key_0.002735721180215478") → {"chargeId":"ch_2"}
     5. pay()              wrote ord-1 = {"id":"ord-1","total":100,"currency":"USD","status":"paid"...}

  Why it happened: Observed: stripe.charge timed out after running remotely, and pay() called stripe.charge again with different arguments.

  Replay only this failure:  REACHGATE_REPLAY=<semantic-token>
  Saved replay file:         .reachgate/replays/checkout_handles_concurrent_pay_webhook_and_cancel.json
```

### When it passes

```text
PASS  checkout handles concurrent pay, webhook, and cancel (15ms)
  ✓ 127 timing & failure combinations tested (0 bugs · all combinations up to 1 task switch(es) & 2 fault(s) checked)
  ✓ All 2 expected outcomes reached: paid, cancelled
  ✓ 62% of examples/checkout-race/checkout.mjs executed (never called: convertCurrency() · untested lines: ...)
```

### When a PR changes behavior silently (`reachgate diff --base main`)

Even without writing a bug-specific invariant, recording UI/system states with `sim.observe()` catches behavioral regressions at identical event sequences (for example, a stale async reply clearing a loading spinner or overwriting a newer error):

```text
FAIL  PR behavioral diff: history loading across reconnect

  Behavioral differences on identical event sequences (2):
    • After [originalReq:fetchPage:A#1:ok]:  before = busy  →  after = idle
    • After [currentReq:fetchPage:B#1:ok -> originalReq:fetchPage:A#1:ok]:  before = error  →  after = idle
```

### When exploration couldn't finish

```text
INCOMPLETE  agent orchestrator ref-counted lease handles 2 parallel tools + cancel (2ms)

  Could not finish checking: hit schedule budget (1 schedules) before finishing all combinations within 1 task switch(es).
  Checked 1 combination(s) so far with 0 bugs found, but more remain unchecked.
```

## CLI

```bash
reachgate setup                             # integrate skill + AGENTS.md into an existing repo (no toy files)
reachgate run [file]                        # run checks, write .reachgate/report.{json,md} & trace.html
reachgate diff --base main [file]           # git-native PR behavioral diff (temporary worktree)
reachgate replay [file] <token|replay.json> # replay one failure deterministically
reachgate export-test <replay.json>         # generate an executable node:test or Vitest regression test (--standalone for zero-reachgate scaffold)
reachgate init [--ts]                       # scaffold a standalone starter check file + reachgate.config.json
```

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `PASS`: all checks passed within stated bounds (for `replay`: failure reproduced) |
| `1` | `FAIL`: bug found, expected outcome never reached, or behavioral regression in `diff` (for `replay`: no longer fails) |
| `2` | `USAGE`: invalid arguments or missing config |
| `3` | `INCOMPLETE`: budget hit, unsettled async call, non-deterministic code, or semantic replay diverged |

Full reference in [docs/cli.md](docs/cli.md).

## Examples

Each example is real async application code with a seeded bug, a fixed variant, a README, and automated tests in `test/examples.test.mjs`:

| Example | Scenario | What `reachgate` catches | Engine time |
| --- | --- | --- | ---: |
| [checkout-race](examples/checkout-race/) | Checkout + concurrent Stripe webhook + cancel + timeout faults | Timeout double-charge, stale-read race, and a sneaky agent "fix" that cancels everything | 6–15 ms |
| [agent-orchestrator](examples/agent-orchestrator/) | AI coding agent running **2 parallel tools** while user clicks Cancel | Naive TOCTOU write-after-cleanup **and** a subtle boolean-lease bug that passes with 1 tool but fails with 2 | 7–10 ms |
| [history-loader](examples/history-loader/) | Conversation history reload across reconnect (T3 Code PR #48541 pattern) | Both stale-reply regressions (`busy → idle` and `error → idle`) via sequence diffing with **zero invariants** | 4 ms |
| [lease-expiry](examples/lease-expiry/) | Distributed worker lease with virtual 5s TTL | Slow worker committing after lease expiry (virtual 10s sleep runs in <10ms wall time) | 4–6 ms |

Full benchmark table and machine details: [docs/benchmarks.md](docs/benchmarks.md).

## For coding agents

`reachgate` ships a verification judgment skill and 10-pattern async failure playbook in [`skills/reachgate/SKILL.md`](skills/reachgate/SKILL.md) and [`skills/reachgate/PATTERNS.md`](skills/reachgate/PATTERNS.md).

Run `npx reachgate setup` once to install them into your repo and wire `AGENTS.md` / `CLAUDE.md`, or add manually:

```markdown
## Async & Behavioral Verification (reachgate)
Before finishing async/state/streaming/retry/cancel changes, reuse existing test fixtures via `reachgate/vitest` or `reachgate/node-test` to verify user-visible consequences and confirm normal paths still work. `npm test` / `reachgate run` must pass (exit 3 `INCOMPLETE` is never a pass). On `reachgate diff --base main`, exit 1 means behavior changed — confirm intentional changes on fixes/features instead of reverting them.
```

## Honest limits

- **Simulated boundaries, not an OS hypervisor.** `reachgate` controls async ordering at boundaries you wrap (`sim.store`, `sim.service`, `sim.fn`, `sim.fetch`, `sim.clock`). It cannot intercept TCP sockets inside a live Postgres or Redis process; inject an in-memory store or mock boundary just as you would in a Vitest integration test.
- **Bounded, not unbounded proof.** Iterative preemption bounding checks *all* schedules within `(maxPreemptions, maxFaultsPerRun)` up to `maxSchedules` with zero unsafe pruning. A bug requiring more preemptions or more concurrent tasks than declared in the test won't be seen — and the PASS line explicitly states the exact bound checked.
- **No global patching by default.** `sim.clock`, `sim.random`, and `sim.uuid` are scoped to `sim` so parallel Vitest tests never collide. Pass `{ captureGlobals: true }` (or `--capture-globals`) when testing code that calls bare `Date.now()`, `Math.random()`, or `setTimeout()`.
- **Worktree isolation in `reachgate diff`.** `diff --base <ref>` isolates base imports, npm/pnpm/yarn workspace symlinks, and relative `process.cwd()` file reads inside a temporary git worktree, but runs in the same Node process (not a separate container), so hardcoded absolute paths or external databases are not sandboxed.

## Docs

[Architecture](docs/architecture.md) · [CLI reference](docs/cli.md) · [Benchmarks](docs/benchmarks.md) · [Alternatives](docs/alternatives.md) · [Roadmap](docs/ROADMAP.md) · [AGENTS.md](AGENTS.md)

Licensed under [Apache-2.0](LICENSE).
