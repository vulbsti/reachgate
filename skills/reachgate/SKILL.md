---
name: reachgate
description: Check overlapping async work in JavaScript and TypeScript. Use for saves, requests, streams, cancellation, retries and background work that could affect what a user sees or keeps.
---

# Protect a user action

Read the changed code and the closest existing test. Start with the user's request. **Adding a Reachgate test is optional.** One known case, or two fixed inputs with no timing uncertainty, often need only a small ordinary test. Use Reachgate when combinations would be easy to miss. For example, a server may or may not have stored bytes before a reply was lost. In each case the user may retry, cancel during preparation, or cancel and immediately resume. Check the actual bytes, requests and visible result in each case.

## Decide what would count as a bug

1. What is the user trying to do? What should they see or keep afterward?
2. Which actions must happen in order? What can still be in flight? Check disabled buttons, debounce, cancellation, queues and other guards.
3. What can finish late, twice, or fail **in this application**? Check the real dependency contract. See [PATTERNS.md](PATTERNS.md).
4. What would disprove your suspicion? Look at reopened text, visible rows, or durable effects. A status flag alone rarely suffices.
5. What ordinary action must keep working? Check it independently so a fix that simply drops work fails.
6. Is a product decision genuinely ambiguous? Ask only when it matters, e.g. “Should Stop keep the partial answer?” Resolve test mechanics yourself.

## Exercise the real code

Reuse the application's tests and fixtures. Wrap only a mocked external boundary. Give requests distinguishable data. Reset fixtures for each run. Never hit live providers. Keep the check near related tests and confirm the normal test command discovers it.

`sim.concurrent` may start **any** task first. Keep ordered actions in **one** task. For dependent actions such as Stop after the first chunk, use a callback or a promise signalled by that event. For two independent users, separate tasks may be right. Don't assume object key order or use arbitrary sleeps.

**Prove you reached the intended moment.** Cancelling a queued retry tests its timer. To test work already running, wait until the retry enters a real asynchronous step. Hold its reply, cancel, then release it. Repeat with a new start before releasing the old reply if the UI or API allows it. Inspect effects after the old work finishes. A forgotten reply or a test that never started the retry can make a broken app look safe.

Example for an editor whose synchronous `edit` starts a background save. Replace the fixture imports with the project's own. Each run starts with an empty document. Reads on reopen bypass the editor cache.

```js
import assert from 'node:assert/strict';
import { verifyTest } from 'reachgate/node-test';
import { createEditor, createMemoryApi } from './editor.mjs';

verifyTest('Reopening shows the latest edit even when saves overlap', async sim => {
  const api = createMemoryApi();
  api.save = sim.fn(api.save.bind(api), { name: 'save' });
  const editor = createEditor(api);

  await sim.concurrent({
    typing() {
      editor.edit('Hello');
      editor.edit('Hello world');
    },
  });
  assert.equal(await editor.reopen(), 'Hello world');
});

verifyTest('A single edit survives reopening', async sim => {
  const api = createMemoryApi();
  api.save = sim.fn(api.save.bind(api), { name: 'save' });
  const editor = createEditor(api);
  await sim.concurrent({ typing: () => editor.edit('Good morning') });
  assert.equal(await editor.reopen(), 'Good morning');
});
```

If calls return promises, start them in order, then await both together when the UI permits overlap. If the app queues the second operation, preserve its queue. Verify the late delivery really reached the code. A passing check can otherwise miss the intended case. For a stream or UI, look between updates too. A later render can hide a lost message.

For Vitest or ESM-capable Jest use `import { createVerifyTest } from 'reachgate/vitest'` and `const verifyTest = createVerifyTest(test)` with the runner's own `test`. Or use `await assertVerified(name, fn)` from `reachgate` in an async test. If the runner cannot load ESM, keep an ordinary regression test and disclose the limit. Avoid changing production architecture just to load a test.

## Investigate a failure before changing the app

- Walk the sequence through real application entry points. Could each action happen then? Would the dependency really allow that effect? Did a user lose something?
- Try the same sequence without the simulator, e.g. delay two native promises and complete the second first. A replay checks repeatability under the same assumptions. It cannot validate those assumptions.
- If the order is impossible or the mock wrong, fix the check. Describe unresolved suspicions as such. For a confirmed bug, show failure before the fix, rerun fresh exploration afterward and check ordinary use. Keep the test capable of catching the old bug.

## Read the result

- **Project test runner** uses its own exit codes. Inspect the named test and error. Both `ReachgateFailureError` and `ReachgateIncompleteError` can make it exit 1. A green runner with a skipped or undiscovered test provides no evidence for that case.
- **Standalone CLI** uses `reachgate run` for exported checks only. Exit 0 means pass within the tested bounds. Exit 1 calls for investigation, including the possibility of a bad check. Exit 2 means usage error. Exit 3 means incomplete. Repair or disclose gaps such as budget caps, uncontrolled waits or diverged replay.
- **`reachgate diff --base main`** exit 1 means behavior changed. Inspect the changes, especially on refactors. Preserve intentional fixes. **`reachgate replay`** exit 0 means the failure reproduced.

For an overview, `npx reachgate report --quiet` runs the test script again. Use `npx reachgate report -- npm run test:unit` for a non-default command. This can replace a duplicate suite run. The report includes named adapter assertions and standalone `run` checks. It cannot see ordinary tests or files the runner never loads. Add short `assumptions: ['...']` for important mock guarantees and `gaps: ['...']` for known untested behavior in the third argument to `verifyTest`. A declared gap makes the report incomplete while leaving the project's assertion unchanged.

If a failing test predates your change, compare with the starting behavior. Preserve the check. Respect the scope of the request and explain any impact you leave unresolved.

Leave the smallest test that still catches the consequential failure in the ordinary suite. If you replace a temporary Reachgate check with an ordinary test, reintroduce the old bug locally to confirm the replacement catches it. Restore the fix and rerun. Distinguish one-off experiments from lasting checks in your reply. Tell the user the trigger, consequence, fix, test location and remaining limits in ordinary language.

## API reminders

- `sim.fn(fn, { name, faults, key })`, `sim.fetch(handler)`, `sim.service(mock)` control requests and replies inside `sim.concurrent`. Fault `error` rejects before the effect. Fault `timeout` runs the mock first, then rejects. Count attempts outside and durable effects inside. Model the consequences of each fault separately.
- `sim.stream(asyncIterable, { name })` controls chunk pulls. `sim.store(initial)` supplies a simulated store. `sim.clock.sleep(ms)` advances virtual time. Global capture is opt-in.
- `sim.choice(label, options)` explores finite alternatives. `sim.observe(value)` records state for a CLI diff. `sim.expectOutcome(actual, allowed)` requires **every** listed outcome to occur somewhere. Use a normal assertion for membership alone.
- `reachgate export-test .reachgate/replays/<check>.json` exports a saved CLI failure. Run the full check again after a fix.
