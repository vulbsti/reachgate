// reachgate checks for checkout.mjs:
//   node bin/reachgate.mjs run examples/checkout-race/checks.mjs           # buggy (FAIL, exit 1)
//   node bin/reachgate.mjs run examples/checkout-race/checks.mjs#fixed     # fixed (PASS, exit 0)
//   node bin/reachgate.mjs run examples/checkout-race/checks.mjs#sneaky    # unreachable 'paid' (FAIL, exit 1)
import assert from 'node:assert/strict';
import { defineCheck } from '../../src/index.mjs';
import {
  BuggyCheckoutService,
  FixedCheckoutService,
  SneakyCheckoutService,
  createStripeGateway,
} from './checkout.mjs';

export function makeCheckoutCheck(ServiceClass) {
  return async (sim) => {
    const db = sim.store({
      'ord-1': { id: 'ord-1', total: 100, currency: 'USD', status: 'pending' },
    });
    const rawStripe = createStripeGateway();
    const stripe = sim.service(rawStripe, {
      name: 'stripe',
      faults: { charge: ['timeout'] },
      key: (orderId) => orderId,
    });
    const checkout = new ServiceClass(db, stripe);

    await sim.concurrent({
      pay: () => checkout.pay('ord-1'),
      onStripeWebhook: () => checkout.onStripeWebhook('ord-1', 'succeeded'),
      cancel: () => checkout.cancel('ord-1'),
    });

    const finalOrder = db.peek('ord-1');
    const charged = rawStripe.totalCharged('ord-1');
    assert.ok(charged <= 100, `Customer charged $${charged} for a $100 order (double charge!)`);
    if (finalOrder.status === 'cancelled') {
      assert.equal(charged, 0, `Order was cancelled, yet customer is still charged $${charged}!`);
    }
    sim.expectOutcome(finalOrder.status, ['paid', 'cancelled']);
  };
}

export default defineCheck(
  'checkout handles concurrent pay, webhook, and cancel (buggy)',
  makeCheckoutCheck(BuggyCheckoutService),
  { maxPreemptions: 2, captureGlobals: true },
);

export const fixed = defineCheck(
  'checkout handles concurrent pay, webhook, and cancel (fixed)',
  makeCheckoutCheck(FixedCheckoutService),
  { maxPreemptions: 1, maxSchedules: 3000 },
);

export const sneaky = defineCheck(
  'checkout handles concurrent pay, webhook, and cancel (sneaky agent fix)',
  makeCheckoutCheck(SneakyCheckoutService),
  { maxPreemptions: 1 },
);
