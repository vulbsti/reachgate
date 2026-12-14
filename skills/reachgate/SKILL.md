---
name: reachgate
description: Catch async race conditions, post-effect timeout bugs, deadlocks, and behavioral regressions in real JS/TS code. Use when writing or changing async workflows (payments, webhooks, retries, locks, leases, reconnects, agent orchestrators, state handlers), running `reachgate run`, comparing PR behavior with `reachgate diff --base main`, or turning a confirmed race into a standalone regression test.
---

# reachgate: compiler-style async & behavioral verifier

`reachgate` runs directly on real JavaScript and TypeScript code (inside Vitest, `node:test`, or its CLI), systematically explores concurrent `await` orderings, virtual clock expirations, and post-effect network faults, and diffs behavior across git revisions.

## Before calling a change done

1. Run `reachgate run` (or your test suite containing `verifyTest` / `assertVerified`).
2. For refactors or bug fixes, also run `reachgate diff --base main` to verify no previously reachable outcomes or event-sequence observations silently regressed.
3. Check the exit code and verdict honestly:
   - `0` (`PASS`): all checks passed within stated bounds.
   - `1` (`FAIL`): a real bug, unreachable expected outcome (`expectOutcome`), or behavioral regression in `diff`. Read the plain-English play-by-play, replay only that failure with `reachgate replay`, fix the code (do **not** weaken the assertion or delete expected outcomes to make it pass), and re-run.
   - `2` (`USAGE`): invalid CLI flags or missing config.
   - `3` (`INCOMPLETE`): budget hit (`maxSchedules`), permanently unsettled async call, non-deterministic code, or diverged semantic replay. **Never report exit 3 as a pass.**
4. For any confirmed race condition you fixed, optionally export a standalone zero-dependency regression test:
   ```bash
   reachgate export-test .reachgate/replays/<check>.json --format vitest --out tests/regression.test.ts
   ```

## Writing a check (15 lines, zero formal-methods boilerplate)

Use `reachgate/node-test`, `reachgate/vitest`, or `defineSuite` in `reachgate.checks.{mjs,ts}`:

```js
import assert from 'node:assert/strict';
import { verifyTest } from 'reachgate/node-test';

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

### Primitives quick reference

- `sim.concurrent({ a: () => ..., b: () => ... })`: runs real async workflows concurrently under deterministic scheduling.
- `sim.store(initial)`: keyed async store (`get`, `set`, `has`, `keys`, `delete`, `atomic`, `peek`).
- `sim.fn(fn, { name, faults })` / `sim.service(obj, { name, faults })` / `sim.fetch(handler, { faults })`: wraps existing mocks with 2-phase yields (before call + after remote effect/before reply) and optional `timeout` / `error` faults.
- `sim.clock.sleep(ms)` / `sim.clock.now()` / `sim.random()` / `sim.uuid()`: deterministic virtual time & randomness without mutating globals (pass `{ captureGlobals: true }` if code calls bare `Date.now` / `Math.random` / `setTimeout`).
- `sim.choice(label, options)`: checks every option in a finite list.
- `sim.observe(label)`: records externally observable state at the current ordered event sequence (used by `reachgate diff`).
- `sim.expectOutcome(actual, allowed)`: asserts `actual` is allowed AND requires every listed outcome to occur in at least one run (anti-vacuity).
