// reachgate checks for lease.mjs (virtual 30s clock race running in <15ms real time!):
//   node bin/reachgate.mjs run examples/lease-expiry/checks.mjs        # buggy (FAIL, exit 1)
//   node bin/reachgate.mjs run examples/lease-expiry/checks.mjs#fixed  # fixed (PASS, exit 0)
import assert from 'node:assert/strict';
import { defineCheck } from '../../src/index.mjs';
import { BuggyLeaseWorker, FixedLeaseWorker } from './lease.mjs';

export default defineCheck(
  'worker never commits after its lease expires (buggy)',
  async (sim) => {
    const db = sim.store({
      lease: { owner: 'worker-1', token: 1 },
      data: null,
    });
    const worker = new BuggyLeaseWorker(db, sim.clock);
    const workMs = sim.choice('workMs', [2_000, 10_000]);

    await sim.concurrent({
      worker1: () => worker.runJob('worker-1', workMs),
      leaseManager: () => worker.expireAndReassign('worker-2', 5_000),
    });

    const data = db.peek('data');
    const lease = db.peek('lease');
    if (data && data.at >= 1_700_000_005_000) {
      assert.equal(data.token, lease.token, `Stale worker-1 committed with expired token ${data.token} after lease moved to token ${lease.token}!`);
    }
  },
  { maxPreemptions: 2 },
);

export const fixed = defineCheck(
  'worker never commits after its lease expires (fixed with fencing token)',
  async (sim) => {
    const db = sim.store({
      state: {
        owner: 'worker-1',
        token: 1,
        expiresAt: sim.clock.now() + 5_000,
        lastWriter: null,
        lastWriteToken: null,
        at: 0,
      },
    });
    const worker = new FixedLeaseWorker(db, sim.clock);
    const workMs = sim.choice('workMs', [2_000, 10_000]);

    let outcome = 'none';
    await sim.concurrent({
      worker1: async () => { outcome = await worker.runJobAtomic('worker-1', workMs); },
      leaseManager: () => worker.expireAndReassign('worker-2', 5_000),
    });

    const st = db.peek('state');
    if (st.lastWriter === 'worker-1') {
      assert.ok(st.at < 1_700_000_005_000, `Worker-1 committed at ${st.at} after lease expired!`);
    }
    sim.expectOutcome(outcome, ['committed', 'fenced-out', 'no-lease']);
  },
  { maxPreemptions: 2 },
);
