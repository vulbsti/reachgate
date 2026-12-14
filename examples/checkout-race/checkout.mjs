// Real-world async service: Checkout + Stripe webhook + Cancel.
// Knows nothing about reachgate — takes normal async db & stripe dependencies.

/** Realistic in-memory Stripe gateway honoring idempotency keys. */
export function createStripeGateway() {
  const seenKeys = new Map();
  const charges = [];

  return {
    async charge(orderId, amount, idempotencyKey) {
      const prev = seenKeys.get(idempotencyKey);
      if (prev) return prev;
      const res = { chargeId: `ch_${charges.length + 1}` };
      seenKeys.set(idempotencyKey, res);
      charges.push({ chargeId: res.chargeId, orderId, amount, refunded: false });
      return res;
    },
    async lookup(idempotencyKey) {
      return seenKeys.get(idempotencyKey) ?? null;
    },
    async refund(chargeId) {
      const c = charges.find((x) => x.chargeId === chargeId);
      if (c) c.refunded = true;
      return { refunded: !!c };
    },
    totalCharged(orderId) {
      return charges.filter((c) => c.orderId === orderId && !c.refunded).reduce((sum, c) => sum + c.amount, 0);
    },
    chargeCount(orderId) {
      return charges.filter((c) => c.orderId === orderId).length;
    },
  };
}

/**
 * BUGGY version:
 *   1. TOCTOU race: pay() and onStripeWebhook() both read `status === 'pending'` before either writes.
 *   2. Retry-after-timeout bug: if stripe.charge() times out AFTER charging remotely,
 *      retrying generates a fresh idempotency key → double charge!
 */
export class BuggyCheckoutService {
  constructor(db, stripe) {
    this.db = db;
    this.stripe = stripe;
  }

  async pay(orderId) {
    const order = await this.db.get(orderId);
    if (!order || order.status !== 'pending') return order?.status ?? 'missing';

    let res;
    try {
      res = await this.stripe.charge(orderId, order.total, `key_${Math.random()}`);
    } catch {
      res = await this.stripe.charge(orderId, order.total, `key_${Math.random()}`);
    }

    await this.db.set(orderId, { ...order, status: 'paid', chargeId: res.chargeId });
    return 'paid';
  }

  async onStripeWebhook(orderId, event) {
    if (event !== 'succeeded') return 'ignored';
    const order = await this.db.get(orderId);
    if (!order || order.status !== 'pending') return order?.status ?? 'missing';

    const res = await this.stripe.charge(orderId, order.total, `wh_${orderId}`);
    await this.db.set(orderId, { ...order, status: 'paid', chargeId: res.chargeId });
    return 'paid';
  }

  async cancel(orderId) {
    const order = await this.db.get(orderId);
    if (!order || order.status === 'paid' || order.status === 'cancelled') return order?.status ?? 'missing';
    await this.db.set(orderId, { ...order, status: 'cancelled' });
    return 'cancelled';
  }
}

/**
 * FIXED version:
 *   1. Atomically claims `pending -> processing` with a deterministic per-order idempotency key.
 *   2. Retries reuse the exact same idempotency key (Stripe deduplicates it).
 *   3. cancel() reconciles via stripe.lookup() and refunds any charge already in flight.
 */
export class FixedCheckoutService {
  constructor(db, stripe) {
    this.db = db;
    this.stripe = stripe;
  }

  async pay(orderId) {
    const claimed = await this.db.atomic(orderId, (cur) => {
      if (!cur || cur.status !== 'pending') return { result: null };
      const next = { ...cur, status: 'processing', idempotencyKey: `ord_${orderId}` };
      return { next, result: next };
    });
    if (!claimed) return (await this.db.get(orderId))?.status ?? 'missing';

    let res = null;
    try {
      res = await this.stripe.charge(orderId, claimed.total, claimed.idempotencyKey);
    } catch {
      try {
        res = await this.stripe.charge(orderId, claimed.total, claimed.idempotencyKey);
      } catch {
        res = await this.stripe.lookup(claimed.idempotencyKey);
        if (!res) return 'processing';
      }
    }

    const finalStatus = await this.db.atomic(orderId, (cur) => {
      if (!cur) return { result: 'missing' };
      if (cur.status === 'cancelled') return { result: 'need-refund' };
      return { next: { ...cur, status: 'paid', chargeId: res.chargeId }, result: 'paid' };
    });

    if (finalStatus === 'need-refund') {
      await this.stripe.refund(res.chargeId);
      return 'cancelled';
    }
    return finalStatus;
  }

  async onStripeWebhook(orderId, event) {
    if (event !== 'succeeded') return 'ignored';
    const order = await this.db.atomic(orderId, (cur) => {
      if (!cur || cur.status === 'cancelled' || cur.status === 'paid') return { result: null };
      const next = { ...cur, status: 'processing', idempotencyKey: cur.idempotencyKey ?? `ord_${orderId}` };
      return { next, result: next };
    });
    if (!order) return (await this.db.get(orderId))?.status ?? 'missing';

    let res = null;
    try {
      res = await this.stripe.charge(orderId, order.total, order.idempotencyKey);
    } catch {
      res = await this.stripe.lookup(order.idempotencyKey);
      if (!res) return 'processing';
    }

    const finalStatus = await this.db.atomic(orderId, (cur) => {
      if (!cur) return { result: 'missing' };
      if (cur.status === 'cancelled') return { result: 'need-refund' };
      return { next: { ...cur, status: 'paid', chargeId: res.chargeId }, result: 'paid' };
    });

    if (finalStatus === 'need-refund') {
      await this.stripe.refund(res.chargeId);
      return 'cancelled';
    }
    return finalStatus;
  }

  async cancel(orderId) {
    const claimed = await this.db.atomic(orderId, (cur) => {
      if (!cur || cur.status === 'paid' || cur.status === 'cancelled') {
        return { result: { cancelled: false, status: cur?.status ?? 'missing', key: undefined } };
      }
      return {
        next: { ...cur, status: 'cancelled' },
        result: { cancelled: true, status: 'cancelled', key: cur.idempotencyKey },
      };
    });
    if (claimed.cancelled && claimed.key) {
      const existing = await this.stripe.lookup(claimed.key);
      if (existing) await this.stripe.refund(existing.chargeId);
    }
    return claimed.status;
  }

  /** Deliberately untested method so V8 coverage highlights exact untested lines. */
  async convertCurrency(orderId, targetCurrency) {
    const order = await this.db.get(orderId);
    if (!order) throw new Error('order not found');
    if (targetCurrency === 'EUR') return Math.round(order.total * 0.92);
    return order.total;
  }
}

/**
 * SNEAKY AGENT "FIX": never double-charges because it quietly cancels every order!
 * Caught immediately by expected-outcome anti-vacuity and PR behavioral diff.
 */
export class SneakyCheckoutService extends FixedCheckoutService {
  async pay(orderId) {
    return this.cancel(orderId);
  }
  async onStripeWebhook(orderId) {
    return this.cancel(orderId);
  }
}
