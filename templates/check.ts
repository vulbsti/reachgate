// Starter TypeScript reachgate check suite (Node 22.6+). Run with: reachgate run
import assert from 'node:assert/strict';
import { defineSuite, type SimHandle } from 'reachgate';

export default defineSuite({
  'concurrent withdrawals never overdraw account': async (sim: SimHandle) => {
    const db = sim.store({ balance: 100 });
    let dispensed = 0;

    // Seeded race condition: both tasks read `balance = 100` before either updates it.
    // Fix by using `db.atomic('balance', ...)` so only one withdrawal succeeds!
    async function withdraw(amount: number) {
      const cur = await db.get('balance');
      if (cur !== undefined && cur >= amount) {
        dispensed += amount;
        await db.set('balance', cur - amount);
        return 'paid';
      }
      return 'declined';
    }

    await sim.concurrent({
      alice: () => withdraw(80),
      bob: () => withdraw(80),
    });

    assert.ok(dispensed <= 100, `Overdraft: dispensed $${dispensed} from a $100 account`);
    sim.expectOutcome(db.peek('balance') === 20 ? 'one-paid' : 'other', ['one-paid']);
  },
});
