# reachgate

**Check what happens when asynchronous work finishes in the wrong order in JavaScript and TypeScript.**

We asked a coding agent to add a retry countdown to an existing upload client. It found that a file could still be sent after Cancel finished. Cancelling and immediately resuming could send the file twice. We reproduced both on the original client with a real file and a local HTTP server. [Run the example](docs/evaluation/README.md#reproduce-the-upload-bug).

Reachgate runs your code repeatedly with different timings and failures. In [three attempts at the upload task](docs/evaluation/results.md), all three agents with strong written guidance and Reachgate left a test that caught a return of the immediate-resume bug. One of three with the guidance alone did too. A separate agent using setup alone missed it. Reachgate took more effort overall. If a short ordinary test covers the risk, keep it.

The agent or developer has to identify what should happen, wrap the relevant boundary and assert the consequence. Reachgate explores the timings and faults you expose. It cannot infer the product rule or verify a live service from a mock.

The package has zero runtime dependencies and runs on Node.js 20+. It works inside existing tests and as a standalone CLI.

## Install in an existing project

```bash
npm install -D github:vulbsti/reachgate
npx reachgate setup
```

Setup installs the [agent instructions](skills/reachgate/SKILL.md) and [ten patterns](skills/reachgate/PATTERNS.md), then updates a managed section in `AGENTS.md` or `CLAUDE.md`. It recognizes common Vitest, Jest and `node:test` commands and leaves ambiguous runners open. No sample app or tests are added.

Now ask for the feature in your own words, e.g. *“Add autosave to the editor.”* The instructions ask the agent to work back from the result you keep. Can an earlier edit finish late? After it finishes, does reopening show the right text? Does your next edit still save? Look for a short explanation and a named test in your normal suite.

When an action can happen at several points, the agent can [let Reachgate vary when it happens](skills/reachgate/PATTERNS.md#let-stop-move-between-waits) and check that the test actually reached the important moments. A simple ordinary test is often enough to keep the protection. Rerun `npx reachgate setup` after upgrading to refresh the installed instructions.

## See what your project actually checks

```bash
npx reachgate report --quiet
```

This runs your test script again. It lists the named Reachgate checks that registered or executed, with test locations and any assumptions or gaps the author recorded. It cannot tell which requirements nobody thought to test. Ordinary tests still matter and their failures affect the command.

For example, we reran a trial project's eight Vitest tests with the report enabled. One used Reachgate.

```text
PASS  Reachgate checks in this run

  PASS  Switching feeds during Refresh keeps the new feed in either reply order
    src/components/Home/refresh.test.jsx:141
    Combinations tried 4 · task switch limit 2 · fault limit 2
    Varied explicit choices, execution order
```

The count alone cannot tell you what changed. Two earlier upload checks ran eight combinations each. They varied only explicit inputs. The scheduler never tried another order. Even when order varies, check that the action reached the wait you care about.

For a custom test command use `npx reachgate report -- npm run test:unit`. See [report scope and exit codes](docs/cli.md).

## Write a check in an existing test

This editor prepares text before saving. If it assigns version numbers when preparation finishes, an older edit can get the newest number. A test that only delays storage calls would miss that. Replace the fixture imports and waits with your app's equivalents.

```js
import assert from 'node:assert/strict';
import { verifyTest } from 'reachgate/node-test';
import { createEditor, createMemoryApi } from './editor.mjs';

verifyTest('Reopening shows the latest edit even when saves overlap', async sim => {
  const api = createMemoryApi();
  api.prepare = sim.fn(api.prepare.bind(api), { name: 'prepare', twoPhase: false });
  api.save = sim.fn(api.save.bind(api), { name: 'save' });
  const editor = createEditor(api);
  await sim.concurrent({
    async typing() {
      const first = editor.edit('Hello');
      const second = editor.edit('Hello world');
      await Promise.all([first, second]);
    },
  });
  assert.equal(await editor.reopen(), 'Hello world');
}, { assumptions: ['Reopening reads persisted text.'] });
```

For Vitest, use `const verifyTest = createVerifyTest(test)` with `createVerifyTest` imported from `reachgate/vitest`. Keep a separate ordinary save test. The [installed skill](skills/reachgate/SKILL.md) shows both checks.

## Reading a standalone CLI result

The following excerpts illustrate the [checkout example](examples/checkout-race/) and other CLI checks.

### When a bug exists

```text
FAIL  checkout handles concurrent pay, webhook, and cancel (buggy) (23ms)

  Rule broken:
    Customer charged $200 for a $100 order (double charge!)

  Recorded sequence:
     1. pay()              read ord-1 → {"id":"ord-1","total":100,"currency":"USD","status":"pending"}
     2. pay()              stripe.charge("ord-1", 100, "key_0.6270739405881613") → {"chargeId":"ch_1"}
     3. pay()              stripe.charge TIMED OUT on caller (after stripe.charge already processed it!)
     4. pay()              stripe.charge("ord-1", 100, "key_0.002735721180215478") → {"chargeId":"ch_2"}
     5. pay()              wrote ord-1 = {"id":"ord-1","total":100,"currency":"USD","status":"paid"...}
     ...

  Why it happened: Observed: stripe.charge timed out after running remotely, and pay() called stripe.charge again with different arguments.

  Replay only this failure:  REACHGATE_REPLAY=<semantic-token>
  Saved replay file:         .reachgate/replays/checkout_handles_concurrent_pay_webhook_and_cancel_buggy.json
```

### When it passes

```text
PASS  checkout handles concurrent pay, webhook, and cancel (fixed) (46ms)
  ✓ Combinations tried 163 · all combinations up to 1 task switch(es) & 2 fault(s) checked
  Varied execution order, injected faults
  ✓ Outcomes observed (2) · paid, cancelled
  ✓ 64% of examples/checkout-race/checkout.mjs executed (never called: chargeCount(), ...)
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
  Combinations tried 1 · more remain unchecked
  No alternatives tried
```

## CLI

```bash
reachgate setup                             # integrate skill + AGENTS.md into an existing repo (no toy files)
reachgate report [-- command ...]           # run tests and summarize observed behavior checks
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
| `1` | `FAIL`: check failed, expected outcome never reached, or behavioral regression in `diff` (for `replay`: no longer fails) |
| `2` | `USAGE`: invalid arguments or missing config |
| `3` | `INCOMPLETE`: budget hit, unsettled async call, non-deterministic code, or semantic replay diverged |

Full reference in [docs/cli.md](docs/cli.md).

## Examples

These small applications have a seeded bug, a fixed variant and [automated checks](test/examples.test.mjs).

| Example | Behavior under test |
| --- | --- |
| [Checkout](examples/checkout-race/) | A charge succeeds but its reply times out. A retry must not charge twice. Cancelling every purchase must also fail. |
| [Agent tools](examples/agent-orchestrator/) | Two tools run while a user cancels. Cleanup must wait for both writes. |
| [History loading](examples/history-loader/) | A reply from before a reconnect can clear a loading state or overwrite a newer error. Compare observations across revisions. |
| [Lease expiry](examples/lease-expiry/) | A slow worker must not commit after a second worker takes over the lease. |

See [CLI timings and schedule counts](docs/benchmarks.md).

## For coding agents

`reachgate` ships a verification judgment skill and 10-pattern async failure playbook in [`skills/reachgate/SKILL.md`](skills/reachgate/SKILL.md) and [`skills/reachgate/PATTERNS.md`](skills/reachgate/PATTERNS.md).

Keep user input in its actual order. Independent tasks in `sim.concurrent` can start in either order. Put successive edits in one task, then let the saves race. Check stored text independently of the editor's success flag. A failing assertion can also mean the mock or check was wrong.

See the [application trials](docs/evaluation/), [measured results](docs/evaluation/results.md) and [limitations of the earlier pilot](docs/evaluation/pilot/).

## Honest limits

- **Simulated dependencies.** `reachgate` controls async ordering at boundaries you wrap (`sim.store`, `sim.service`, `sim.fn`, `sim.fetch`, `sim.clock`). It cannot intercept TCP sockets inside a live Postgres or Redis process; inject an in-memory store or mock boundary just as you would in a Vitest integration test.
- **Bounded exploration.** Iterative preemption bounding checks *all* schedules within `(maxPreemptions, maxFaultsPerRun)` up to `maxSchedules` with zero unsafe pruning. A bug requiring more preemptions or more concurrent tasks than declared in the test won't be seen — and the PASS line explicitly states the exact bound checked.
- **No global patching by default.** `sim.clock`, `sim.random`, and `sim.uuid` are scoped to `sim` so parallel Vitest tests never collide. Pass `{ captureGlobals: true }` (or `--capture-globals`) when testing code that calls bare `Date.now()`, `Math.random()`, or `setTimeout()`.
- **Worktree isolation in `reachgate diff`.** `diff --base <ref>` isolates base imports, npm/pnpm/yarn workspace symlinks, and relative `process.cwd()` file reads inside a temporary git worktree, but runs in the same Node process (not a separate container), so hardcoded absolute paths or external databases are not sandboxed.

## Docs

[Architecture](docs/architecture.md) · [CLI reference](docs/cli.md) · [Benchmarks](docs/benchmarks.md) · [Alternatives](docs/alternatives.md) · [Roadmap](docs/ROADMAP.md) · [AGENTS.md](AGENTS.md)

Licensed under [Apache-2.0](LICENSE).
