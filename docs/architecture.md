# Architecture

`reachgate` is a zero-dependency Node.js ESM library and CLI.

| Module | Job |
| --- | --- |
| `src/sim.mjs` | Deterministic async runtime (`SimEngine`): `AsyncLocalStorage` task attribution, microtask quiescence barrier (`setImmediate`), virtual clock, `sim.store`, 2-phase `sim.fn`/`sim.service`/`sim.fetch` with fault injection and canonical operation identity, `sim.choice`, `sim.observe`, `sim.expectOutcome`, unhandled-rejection capture, uncontrolled-wait detection, and evidence-based failure summaries. |
| `src/coverage.mjs` | Zero-dependency V8 precise coverage (`node:inspector`), started eagerly to catalog lazily-parsed uncalled methods and flushed per run window. |
| `src/explore.mjs` | Iterative preemption-bounded schedule explorer (0 switches → 1 → 2 → …), semantic step replay (`ReplayDivergedError`), sound shrinker (faults → switches, plus opt-in task dropping), mandatory double-replay determinism check, and honest 3-state verdicts (`pass` / `fail` / `incomplete`). |
| `src/diff.mjs` | Cross-revision behavioral diffing (`compareBehavioralDiff` + git-worktree `diffGit`): outcome witness-replay recovery and sequence → observation equivalence. |
| `src/export-test.mjs` | Generates executable `node:test` or Vitest replay regression tests (default) or explicit failing zero-`reachgate` scaffolds (`--standalone`), Node 20+ compatible. |
| `src/trace-html.mjs` | Renders self-contained interactive concurrent-swimlane HTML trace viewers (`.reachgate/trace.html`). |
| `src/report.mjs` | Plain-English formatters, Markdown/JSON reports, semantic replay tokens, and exit codes. |
| `src/behavior-report.mjs` | Runs a project's test command, collects this run's named assertions from test workers and renders the behavior summary. |
| `src/verify.mjs`, `src/node-test.mjs`, `src/vitest.mjs` | Public `verify()`, `assertVerified()`, `defineSuite()`, `node:test` and Vitest adapters. |
| `src/load.mjs`, `src/cli.mjs` | Native JS/TS check loader and CLI (`setup`, `report`, `run`, `diff`, `replay`, `export-test`, `init`). |

The [behavior report](cli.md) gives worker processes a temporary directory for one invocation. Adapters register a pending record at test declaration, then replace it with their result. A skipped adapter test leaves the pending record. Direct calls to `assertVerified` register when invoked. A retry creates another result so it cannot erase the failure. There is no historical database or source scan. If a runner never loads a file, the report cannot know it exists.

## Key engineering choices

### 1. Replay-from-root schedule trees (instead of cloning JS state)
JavaScript cannot `structuredClone()` a suspended `async` function or Promise call stack. Instead of forcing developers to rewrite apps as pure JSON state machines, `reachgate` explores the **decision tree** of async resumptions, fault injections, and `sim.choice()` values—running each schedule cleanly from the top of `verify(async (sim) => ...)`.

### 2. Zero unsafe speculative pruning
Earlier prototypes attempted hash-based state deduplication across async tasks, which silently missed bugs whenever JS closure state lived outside `sim.store` or `sim.choice` ran outside `sim.concurrent`. `reachgate` therefore uses **exact iterative preemption bounding** (0 task switches first, then 1, then 2…) with zero speculative pruning. When `maxSchedules` is hit, the verdict is `INCOMPLETE` (exit 3), never `PASS`.

### 3. Two-phase async service boundaries
A remote call like `await stripe.charge(...)` has two distinct race windows: before the request hits the remote service, and **after** the remote side effect happened while the reply is still in flight. `sim.fn`, `sim.service`, and `sim.fetch` yield at both points by default, exposing post-effect timeouts and concurrent webhook collisions.

### 4. Semantic replay steps
Recorded schedules store canonical semantic step descriptors (`{ kind: 'schedule', task, op, resource, label, seq }`, `{ kind: 'fault' | 'choice', task, resource, label, seq, option }`), runtime options (`seed`, `captureGlobals`), check identity (`check`), and `expectedError` rather than brittle numeric indices. If refactored code stops offering a recorded step, renames the check, crashes early, or throws a different error, replay reports `INCOMPLETE` / diverged (exit 3) instead of silently taking another branch or fake-passing.

### 5. Sound shrinking by default
Shrinking drops injected faults first (Axis 1), then minimizes task switches (Axis 2). Dropping entire concurrent tasks (Axis 3) is **opt-in** (`shrinkTasks: true`) because assertions like `assert.equal(count, 2)` assume every task in `sim.concurrent` ran.

### 6. Scoped virtual time & randomness
`sim.clock`, `sim.random()`, and `sim.uuid()` never touch process globals by default, keeping parallel Vitest / `node:test` workers isolated. `captureGlobals: true` is available when testing code that calls bare `Date.now()`, `Math.random()`, or `setTimeout()`.
