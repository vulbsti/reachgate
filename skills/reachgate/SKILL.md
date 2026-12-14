---
name: reachgate
description: Verify async, concurrent, streaming, retry, and cancellation workflows in real JS/TS code using reachgate. Use when building or fixing features where requests, timers, saves, uploads, tabs, streams, or tool calls can overlap—so bugs are caught before users hit them and protected permanently in the project's test suite.
---

# reachgate: async & behavioral verification workflow

The user describes what they want to build. **You** determine what could go wrong from the user's perspective. **reachgate** deterministically explores real async timings and faults to prove what actually happens. **The repository's normal test suite** retains what was protected so future changes cannot break it.

## 1. Decide whether reachgate fits

- **Use reachgate** when an operation waits (`await`, timer, stream chunk, retry) while another action can overlap: edits during autosave, switching tabs/docs, clicking Stop/Cancel, concurrent retries after a timeout, token refresh, or lease expiry.
- **Keep it simple when it doesn't:** Do not force reachgate onto synchronous functions or cases where a 10-line deterministic unit test already covers the entire risk.

## 2. Investigate before writing a check (6 questions)

Before writing a check, read the changed flow, the closest existing test, and [`PATTERNS.md`](PATTERNS.md) if the feature matches a common failure class. Answer:

1. **What is the user trying to accomplish?** (e.g. keep their latest document edits)
2. **Which two actions can actually overlap?** (including retries, cancellation, tab/doc switch, or reconnect)
3. **What can arrive late, twice, or out of order?** (API replies, stream chunks, timeout retries, cleanup)
4. **What is the real user-visible harm?** (overwritten edits, wrong feed items, duplicate charge, zombie write after cancel)
5. **Where is that harm actually observable?** Check what the user sees or retains (e.g. document contents after reopening, displayed tab + articles together) — **not** just a boolean status flag.
6. **What normal action must still work after the fix?** Always keep a check that ordinary behavior still works (e.g. normal save, normal pagination, normal retry) so a fix cannot pass by breaking the feature.

> **When to ask the user:** Only ask genuine **product** questions when the desired behavior is ambiguous (e.g. *"When a user clicks Stop mid-answer, should the partial response stay in chat history or disappear?"*). Never ask the user about preemption bounds, schedules, or simulation internals.

## 3. Reuse existing tests and fixtures

- **Put checks inside the project's existing test suite** (`reachgate/vitest` or `reachgate/node-test`) right next to the tests whose fixtures you reuse, so `npm test` protects the behavior automatically on every future change.
- **Run the real code:** Exercise the actual handler, reducer, controller, or service. Wrap only the mocked external boundary with `sim.fn`, `sim.fetch`, `sim.service`, `sim.store`, or `sim.clock`. Never hit live payment/DB providers and never rebuild a toy copy of the app.
- **Give overlapping requests distinguishable data:** Make concurrent responses visibly different (e.g. `'personal-page-2'` vs `'global-page-1'`, `'Hello'` vs `'Hello world'`) so stale overwrites cannot hide behind identical mock values.
- **After fixing a bug:** Re-run fresh exploration (not just a single saved replay — a fix can shift a race to a different interleaving) **and** confirm the normal action still works.

```js
// Inside an existing Vitest or node:test file:
import { verifyTest } from 'reachgate/node-test'; // or: import { createVerifyTest } from 'reachgate/vitest'; const verifyTest = createVerifyTest(test);

verifyTest('Editor: older autosave cannot overwrite newer edits', async (sim) => {
  // Reuse the project's real editor + existing mock API, wrapped in 1 line:
  const saveApi = sim.fn(mockSave, { name: 'save', faults: ['timeout'] });
  const editor = createEditor({ api: { save: saveApi } });

  await sim.concurrent({
    edit1: () => editor.edit('Hello'),
    edit2: () => editor.edit('Hello world'),
  });

  // Assert the user-visible consequence (what reopening shows), not just a flag:
  assert.equal(await editor.reopen(), 'Hello world');
  // Confirm normal saving still works (not fixed by disabling saves):
  sim.expectOutcome(editor.status(), ['saved', 'error']);
});
```

## 4. Interpret verdicts honestly (do NOT blindly chase exit 0 on `diff`)

| Command / Result | Meaning & what to do |
| --- | --- |
| `npm test` / `reachgate run` → exit `0` | **PASS** within stated bounds. Required before finishing. |
| `npm test` / `reachgate run` → exit `1` | **FAIL** — confirmed bug, unhandled background rejection, or unreachable expected outcome. Investigate and fix. |
| Any command → exit `3` (`INCOMPLETE`) | **Unmeasured** (schedule budget hit, unsettled async call, unwrapped async wait, 0 controlled boundaries, non-deterministic code, or diverged replay). **Never treat exit `3` as a pass** — fix the check boundary or disclose the gap explicitly. |
| `reachgate diff --base main` → exit `1` | **Behavior changed since `main`.** On a *refactor*, treat as an unintended regression and fix it. On a *bug fix or new feature*, inspect each listed change: confirm intentional changes and investigate unexpected ones — **never revert your fix just to make `diff` exit `0`.** |

## 5. Report to the user in plain English

Lead with what matters to the user, not scheduler terminology. Link the test file or replay below for anyone who wants technical details:

1. **What could have gone wrong** (the user-visible consequence, e.g. *"An older autosave could overwrite newer typing"*).
2. **How it happened** (short 3–6 step story in user terms).
3. **What changed** (1–2 sentences on the fix).
4. **What was verified** (overlapping cases + the normal action that still works + that a permanent test now runs in `npm test`).
5. **Honest limits** (e.g. *"Network replies were simulated; no live database or browser was run"*).

## Quick API reference

- `sim.concurrent({ a: () => ..., b: () => ... })` — explore `await` interleavings between overlapping actions (including synchronous actions like `stop()`, `cancel()`, or `edit()`, and fire-and-forget background calls). Start all overlapping actions *inside* `sim.concurrent`, not before it.
- `sim.fn(fn, { name, faults, key })` / `sim.fetch(fn, { faults, key })` / `sim.service(obj, { faults })` — 2-phase async boundaries (`faults: ['timeout', 'error']`). Note: `'error'` fails *before* calling `fn` (pre-commit), while `'timeout'` calls `fn` first and then rejects (post-commit) — put client-attempt counters outside `sim.fn` and server-effect counters inside it.
- `sim.stream(iterable, { name, faults })` — wrap any `AsyncIterable` (such as an AI SSE token stream) so each chunk pull is a controlled boundary with distinct per-chunk keys.
- `sim.store(initial)` — deterministic in-memory KV/state table (`get`, `set`, `delete`, `atomic`, `peek`).
- `sim.clock.sleep(ms)` / `sim.clock.now()` — instant virtual time (pass `{ captureGlobals: true }` only if production code calls bare `Date.now()` / `setTimeout()`).
- `sim.choice(label, options)` — exhaustively branch over finite inputs or events.
- `sim.observe(value)` — record externally visible state (string or plain object/array) for `reachgate diff --base main`.
- `sim.expectOutcome(actual, allowed)` — require every listed outcome to happen in at least one schedule (prevents fixes that cheat by disabling a path).
- `reachgate export-test .reachgate/replays/<check>.json` — export a standalone replay regression test (`--format vitest` or `--standalone`).
