---
name: reachgate
description: Catch async race conditions, post-effect timeout bugs, stale replies, and behavioral regressions in real JS/TS code. Use when writing or changing async workflows (payments, webhooks, retries, locks, leases, reconnects, pagination/tab switches, agent orchestrators), running `reachgate run`, comparing PR behavior with `reachgate diff --base main`, or exporting a regression test.
---

# reachgate: compiler-style async & behavioral verifier

`reachgate` runs directly on real JavaScript and TypeScript code (inside Vitest, `node:test`, or its CLI), systematically explores concurrent `await` orderings, virtual clock expirations, and post-effect network faults, and diffs behavior across git revisions.

## When to use reachgate (and when NOT to)

- **Use reachgate** when an operation can remain pending (`await`) while another operation mutates shared state, cancels work, switches tabs/cursors, retries after a timeout, or expires a lease/TTL.
- **Do NOT force reachgate** onto simple synchronous functions or cases where a 10-line plain unit test already gives equivalent protection. If an ordinary test is simpler and covers the same risk, write the ordinary test.

## Finding a real bug in an unfamiliar codebase

1. **Spot overlapping async operations:** Look for any async handler that reads state, awaits an external boundary (API/DB/tool/timer), and then writes state assuming nothing changed in between—or forgets to release a counter/lock when an awaited call throws.
2. **Reuse existing fixtures & mocks:** Wrap the existing mock function in 1 line with `sim.fn(mockFn, { name, faults })` or `sim.service(gateway, { faults: { charge: ['timeout'] } })` instead of rewriting the app into a separate model.
3. **Assert customer-visible rules:** Check what the user/ledger must observe (no double charge, no stale feed articles under a new tab, no writes into a cleaned workspace, all active leases released even on error), plus `sim.expectOutcome(status, [...])` so fixes cannot cheat by making paths unreachable.
4. **Confirm & lock down the fix:**
   - Run `reachgate run` (and `reachgate diff --base main` on refactors/fixes).
   - Verify exit code `0` (`PASS`). Exit `3` (`INCOMPLETE` — budget hit, unwrapped async wait, 0 controlled boundaries, or diverged replay) is **never** a pass.
   - Export a regression test with `reachgate export-test .reachgate/replays/<check>.json` (generates an executable replay test that fails on the buggy code and passes once fixed, or use `--standalone` for a failing scaffold to wire directly with zero reachgate dependency).

## Writing a check (15 lines)

```js
import assert from 'node:assert/strict';
import { verifyTest } from 'reachgate/node-test'; // or createVerifyTest(test) from 'reachgate/vitest'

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

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `PASS` (or `replay` reproduced the failure) |
| `1` | `FAIL`: rule broken, expected outcome unreachable, or behavioral regression in `diff` (or `replay` no longer fails) |
| `2` | `USAGE`: invalid flags or missing config |
| `3` | `INCOMPLETE`: budget hit, uncontrolled async wait, 0 controlled boundaries in `sim.concurrent`, unsettled call, non-deterministic code, or diverged semantic replay |
