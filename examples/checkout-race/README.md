# Checkout + Concurrent Stripe Webhook + Timeout Race

A real-world async checkout service where a user payment (`pay()`), a Stripe webhook (`onStripeWebhook()`), and a cancellation (`cancel()`) can run concurrently while Stripe calls can time out **after** charging the card.

## Commands

```bash
# 1. Buggy version: catches the timeout double-charge (exit 1)
reachgate run examples/checkout-race/checks.mjs

# 2. Fixed version: passes all combinations within 1 task switch & 2 faults (exit 0)
reachgate run examples/checkout-race/checks.mjs#fixed

# 3. Sneaky agent "fix" that never double-charges by cancelling everything (exit 1)
reachgate run examples/checkout-race/checks.mjs#sneaky
```

## What it demonstrates

- **2-phase service yields:** `sim.service` pauses both before the request hits Stripe *and* after Stripe records the charge (before the reply reaches the caller), exposing post-effect timeout bugs.
- **Anti-vacuity (`sim.expectOutcome`):** The `sneaky` variant never double-charges, yet fails immediately because `paid` is no longer reachable.
- **V8 coverage receipt:** The fixed run reports untested lines and never-called methods (`convertCurrency()`).
