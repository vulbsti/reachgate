// Real-world async distributed worker lease with virtual clock expiration (runs in <10ms!).
// Demonstrates sim.clock.sleep() racing a slow job against a 30-second lease TTL.

export class BuggyLeaseWorker {
  constructor(db, clock) {
    this.db = db;
    this.clock = clock;
  }

  async runJob(workerId, workMs) {
    const lease = await this.db.get('lease');
    if (!lease || lease.owner !== workerId) return 'no-lease';

    // Slow async work (e.g. 10s virtual time) — does NOT re-check fencing token before writing!
    await this.clock.sleep(workMs);
    await this.db.set('data', { writtenBy: workerId, token: lease.token, at: this.clock.now() });
    return 'committed';
  }

  async expireAndReassign(nextOwner, ttlMs) {
    await this.clock.sleep(ttlMs);
    const lease = await this.db.get('lease');
    await this.db.set('lease', { owner: nextOwner, token: lease.token + 1 });
    return 'reassigned';
  }
}

export class FixedLeaseWorker {
  constructor(db, clock) {
    this.db = db;
    this.clock = clock;
  }

  async runJobAtomic(workerId, workMs) {
    const state = await this.db.get('state');
    if (!state || state.owner !== workerId) return 'no-lease';
    const myToken = state.token;

    await this.clock.sleep(workMs);

    return this.db.atomic('state', (cur) => {
      if (!cur || cur.token !== myToken || this.clock.now() >= cur.expiresAt) return { result: 'fenced-out' };
      return {
        next: { ...cur, lastWriter: workerId, lastWriteToken: myToken, at: this.clock.now() },
        result: 'committed',
      };
    });
  }

  async expireAndReassign(nextOwner, ttlMs) {
    await this.clock.sleep(ttlMs);
    return this.db.atomic('state', (cur) => ({
      next: { ...cur, owner: nextOwner, token: cur.token + 1 },
      result: 'reassigned',
    }));
  }
}
