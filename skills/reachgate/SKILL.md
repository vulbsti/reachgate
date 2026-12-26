---
name: reachgate
description: Investigate user-visible failures when JavaScript or TypeScript work overlaps. Use for changes that depend on pending reads, saves, retries, streams or cancellation, even if the edited handler is synchronous.
---

# Protect a user action

## Follow one consequence through the application

Read the changed path and the nearest test. Pick one plausible loss a user would care about. Prefer the standard application path over an unusual adapter. See [PATTERNS.md](PATTERNS.md) for examples.

Before exercising the app, replace the external client with a local fixture that fails on unexpected calls. Scope UI actions to the intended form and accessible control. Never use live providers for these checks.

1. **Find the actual effect.** Where does the app finally write, send or display the result? What would prove it wrong from the receiving side? Use distinct data and read the result independently of the writer's cache.
2. **Work backwards.** Which inputs must be ready? Where does the code first record the action or reserve its place? Look inside helpers for waits **before** that point and **after** the last guard. A queue can preserve arrival order while losing the user's order.
3. **Exercise the risky interval.** Compare ordinary use with a slow first action and a quick second one. Use two supported inputs that take different preparation paths. Start the first, hold its preparation or reply, take the next allowed action, then release it. Respect what the UI and dependency permit. For cancellation also try a replacement if allowed.
4. **Follow through.** Let old work settle. Check both visible and durable results, then take one ordinary next action. Can that carry a stale result forward? Check uninterrupted use too. A fix that silently drops work must fail.

Reproduce suspected harm through real entry points. Compare against the starting behavior. Reuse the mechanism that decides which work is current. If a second issue requires a different storage or ordering contract, report its evidence and tradeoff separately before adding a queue or changing that contract.

Leave the smallest test that catches the failure in the normal suite. Name the user-visible consequence in the assertion message. Confirm the named test fails on broken behavior and passes on the fix. Tell the user what could happen, when, which test protects it and what remains unverified. Distinguish one-off experiments from lasting checks.

## When several timings are plausible

Setup installs these instructions independently of the library. Use the project's own tests and fixtures. Only use the imports and commands below if the test package has Reachgate installed.

Use Reachgate to vary **when** an action happens. Wrap the dependency the app actually awaits and reset fixtures per run. Keep ordered steps in one task. For a moving interruption use separate tasks with a signal from the first real event, as in the [Stop example](PATTERNS.md#let-stop-move-between-waits). `sim.concurrent` can start any task first.

Example for an editor that prepares text before saving. Each edit returns a promise. Reopening reads stored text. Adapt the fixtures and waits to the real app.

<!-- prettier-ignore -->
```js
import assert from 'node:assert/strict';
import test from 'node:test';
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
  assert.equal(await editor.reopen(), 'Hello world', 'The latest edit was missing after reopening.');
}, { assumptions: ['Edits can prepare independently. Reopening reads persisted text.'] });

test('A single edit survives reopening', async () => {
  const editor = createEditor(createMemoryApi());
  await editor.edit('Good morning');
  assert.equal(await editor.reopen(), 'Good morning', 'The only edit was missing after reopening.');
});
```

The edits start in order. Preparation and saving can finish in either order. Wrapping only `save` misses an editor that assigns version numbers **after** preparation. Preserve the app's real queue. For a stream or UI, look between updates too. A later render can hide a lost message.

For Vitest or ESM-capable Jest use `import { createVerifyTest } from 'reachgate/vitest'` and `const verifyTest = createVerifyTest(test)` with the runner's own `test`. Or use `await assertVerified(name, fn)` from `reachgate` in an async test. If the runner cannot load ESM, keep an ordinary regression test and disclose the limit. Avoid changing production architecture just to load a test.

A replay only checks repeatability under the same assumptions. Confirm the sequence without the simulator. Correct impossible orders in the test. After a fix, rerun fresh exploration.

## Read the result

Check what varied. Eight combinations can be eight explicit inputs with no change in execution order. Even when order varied, confirm the action reached the intended wait (see `sim.expectOutcome` below). If one ordinary test catches the same failure, keep just that test.

- **Project test runner** uses its own exit codes. Inspect the named test and error. Both `ReachgateFailureError` and `ReachgateIncompleteError` can make it exit 1. A green runner with a skipped or undiscovered test provides no evidence for that case.
- **Standalone CLI** uses `reachgate run` for exported checks only. Exit 0 means pass within the tested bounds. Exit 1 calls for investigation, including the possibility of a bad check. Exit 2 means usage error. Exit 3 means incomplete. Repair or disclose gaps such as budget caps, uncontrolled waits or diverged replay.
- **`reachgate diff --base main`** exit 1 means behavior changed. Inspect the changes, especially on refactors. Preserve intentional fixes. **`reachgate replay`** exit 0 means the failure reproduced.

For an overview, `npx reachgate report --quiet` runs the test script again. Use `npx reachgate report -- npm run test:unit` for a non-default command. This can replace a duplicate suite run. The report includes named adapter assertions and standalone `run` checks. It cannot see ordinary tests or files the runner never loads. Add short `assumptions: ['...']` for important mock guarantees and `gaps: ['...']` for known untested behavior in the third argument to `verifyTest`. A declared gap makes the report incomplete while leaving the project's assertion unchanged.

## API reminders

- `sim.fn(fn, { name, faults, key })`, `sim.fetch(handler)`, `sim.service(mock)` control requests and replies inside `sim.concurrent`. Fault `error` rejects before the effect. Fault `timeout` runs the mock first, then rejects. Count attempts outside and durable effects inside. Model the consequences of each fault separately.
- `sim.stream(asyncIterable, { name })` controls chunk pulls. `sim.store(initial)` supplies a simulated store. `sim.clock.sleep(ms)` advances virtual time. Global capture is opt-in.
- `sim.choice(label, options)` explores finite alternatives. `sim.observe(value)` records state for a CLI diff. `sim.expectOutcome(actual, allowed)` requires **every** listed outcome to occur somewhere. Use a normal assertion for membership alone.
- `reachgate export-test .reachgate/replays/<check>.json` exports a saved CLI failure. Run the full check again after a fix.
