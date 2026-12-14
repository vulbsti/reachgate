import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  verify,
  assertVerified,
  encodeSchedule,
  exportTest,
  renderTraceHtml,
  DeadlockError,
  loadChecks,
} from '../src/index.mjs';
import { createVerifyTest } from '../src/vitest.mjs';

test('exact exploration checks all 4 of 4 independent sim.choice combinations (zero unsafe pruning)', async () => {
  const seen = new Set();
  const res = await verify('two independent choices', async (sim) => {
    const retry = sim.choice('retry', [false, true]);
    const cancel = sim.choice('cancel', [false, true]);
    seen.add(`${retry},${cancel}`);
    if (retry && cancel) throw new Error('Both inputs reached');
    sim.outcome(`${retry},${cancel}`);
  }, { coverage: false });

  assert.equal(res.verdict, 'fail');
  assert.equal(res.ok, false);
  assert.match(res.text, /Both inputs reached/);
  assert.equal(seen.has('true,true'), true);
});

test('hitting maxSchedules returns INCOMPLETE, never green PASS', async () => {
  const res = await verify('budget limited', async (sim) => {
    if (sim.choice('input', [0, 1])) throw new Error('Second branch');
  }, { maxSchedules: 1, coverage: false });

  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'incomplete');
  assert.equal(res.stoppedBy, 'maxSchedules');
  assert.match(res.text, /^INCOMPLETE/);
});

test('abandoned unsettled async call returns INCOMPLETE mechanically', async () => {
  const res = await verify('abandoned request', async (sim) => {
    const stuck = sim.fn(() => new Promise(() => {}), { name: 'stuckCall', twoPhase: false });
    void stuck('A');
  }, { coverage: false });

  assert.equal(res.verdict, 'incomplete');
  assert.equal(res.ok, false);
  assert.ok(res.neverSettledCalls.some((c) => c.includes('stuckCall')));
  assert.match(res.text, /never finished in any explored run/);
});

test('semantic replay reproduces exact bug and rejects incompatible changed code', async () => {
  const buggy = async (sim) => {
    const db = sim.store({ x: 0 });
    await sim.concurrent({
      a: async () => { const v = await db.get('x'); await db.set('x', v + 1); },
      b: async () => { const v = await db.get('x'); await db.set('x', v + 1); },
    });
    assert.equal(db.peek('x'), 2, 'lost update');
  };

  const fail = await verify('lost update', buggy, { coverage: false });
  assert.equal(fail.verdict, 'fail');
  assert.equal(fail.failure.reproducible, true);
  // Default shrinker must NOT drop a task on a count===2 assertion
  assert.deepEqual(fail.failure.schedule.excludedTasks, []);

  const token = encodeSchedule(fail.failure.schedule);
  const replayed = await verify('lost update', buggy, { replay: token, coverage: false });
  assert.equal(replayed.verdict, 'fail');
  assert.equal(replayed.schedulesRun, 1);

  // Refactored code no longer reads 'x' — semantic replay must report diverged!
  const refactored = async (sim) => {
    const db = sim.store({ y: 0 });
    await sim.concurrent({
      a: async () => { await db.atomic('y', (v) => v + 1); },
      b: async () => { await db.atomic('y', (v) => v + 1); },
    });
  };
  const diverged = await verify('lost update', refactored, { replay: token, coverage: false });
  assert.equal(diverged.verdict, 'incomplete');
  assert.equal(diverged.diverged, true);
  assert.match(diverged.text, /Replay diverged/);
});

test('deadlock detection catches stuck promises immediately without hanging', async () => {
  const res = await verify('circular wait deadlock', async (sim) => {
    const db = sim.store({ lockA: false, lockB: false });
    await sim.concurrent({
      taskA: async () => { await db.set('lockA', true); await new Promise(() => {}); },
      taskB: async () => { await db.set('lockB', true); await new Promise(() => {}); },
    });
  }, { coverage: false });

  assert.equal(res.verdict, 'fail');
  assert.ok(res.failure.error instanceof DeadlockError);
  assert.match(res.text, /Deadlock/);
});

test('virtual clock races 30s timeouts in <500ms without mutating globals by default', async () => {
  const origSetTimeout = globalThis.setTimeout;
  const origRandom = Math.random;
  const t0 = performance.now();

  const res = await verify('lease expires mid-flight', async (sim) => {
    const db = sim.store({ expired: false });
    await sim.concurrent({
      worker: async () => {
        await sim.clock.sleep(10_000);
        assert.equal(await db.get('expired'), false, 'Worker wrote after lease expired!');
      },
      expiryMonitor: async () => {
        await sim.clock.sleep(5_000);
        await db.set('expired', true);
      },
    });
  }, { coverage: false });

  assert.equal(globalThis.setTimeout, origSetTimeout);
  assert.equal(Math.random, origRandom);
  assert.equal(res.verdict, 'fail');
  assert.ok(performance.now() - t0 < 500);
  assert.match(res.text, /clock advanced \+5000ms/);
});

test('opt-in captureGlobals makes bare Date.now/Math.random/setTimeout deterministic and restores them', async () => {
  const origNow = Date.now;
  const origRandom = Math.random;
  const origTimeout = globalThis.setTimeout;
  const seen = [];

  const res = await verify('captured globals', async () => {
    seen.push({ now: Date.now(), r: Math.random() });
  }, { captureGlobals: true, coverage: false });

  assert.equal(res.verdict, 'pass');
  assert.equal(Date.now, origNow);
  assert.equal(Math.random, origRandom);
  assert.equal(globalThis.setTimeout, origTimeout);
  assert.equal(seen[0].now, 1_700_000_000_000);
});

test('double-replay determinism check catches hidden external state honestly', async () => {
  let externalCounter = 0;
  const res = await verify('hidden counter leak', async (sim) => {
    const db = sim.store({ x: 0 });
    await sim.concurrent({
      a: async () => { const v = await db.get('x'); externalCounter++; await db.set('x', v + externalCounter); },
      b: async () => { const v = await db.get('x'); await db.set('x', v + 1); },
    });
    assert.ok(db.peek('x') <= 2, 'unexpected value');
  }, { coverage: false });

  assert.equal(res.verdict, 'fail');
  assert.equal(res.failure.reproducible, false);
  assert.match(res.text, /non-deterministic code detected/i);
});

test('sim.store helpers (has, keys, delete) and sim.fetch with error fault work cleanly', async () => {
  const res = await verify('store + fetch', async (sim) => {
    const db = sim.store({ a: 1 });
    const fetchApi = sim.fetch(async (url) => ({ status: 200, url }), { faults: ['error'] });

    await sim.concurrent({
      writer: async () => {
        if (await db.has('a')) {
          const ks = await db.keys();
          assert.ok(ks.includes('a'));
          await db.delete('a');
        }
      },
      caller: async () => {
        try {
          const r = await fetchApi('/items', { method: 'POST' });
          sim.outcome(`http:${r.status}`);
        } catch {
          sim.outcome('http:error');
        }
      },
    });
  }, { coverage: false });

  assert.equal(res.verdict, 'pass');
  assert.deepEqual(Object.keys(res.outcomes).sort(), ['http:200', 'http:error']);
});

test('assertVerified and createVerifyTest (Vitest adapter) surface clean errors on failure', async () => {
  await assert.rejects(
    () => assertVerified('always fails', () => { throw new Error('boom'); }, { coverage: false }),
    (err) => err.name === 'ReachgateFailureError' && /boom/.test(err.message),
  );

  const registered = [];
  const fakeVitest = (name, fn) => registered.push({ name, fn });
  const vTest = createVerifyTest(fakeVitest);
  vTest('vitest check', async (sim) => { sim.outcome('ok'); }, { coverage: false });
  assert.equal(registered.length, 1);
  await registered[0].fn();
});

test('exportTest generates executable zero-reachgate regression tests and renderTraceHtml produces self-contained HTML', async () => {
  const res = await verify('double withdraw race', async (sim) => {
    const db = sim.store({ balance: 100 });
    let dispensed = 0;
    await sim.concurrent({
      withdraw1: async () => {
        const b = await db.get('balance');
        if (b >= 80) { dispensed += 80; await db.set('balance', b - 80); }
      },
      withdraw2: async () => {
        const b = await db.get('balance');
        if (b >= 80) { dispensed += 80; await db.set('balance', b - 80); }
      },
      unrelated: async () => { await db.get('balance'); },
    });
    assert.ok(dispensed <= 100, `Overdraft! dispensed $${dispensed}`);
  }, { coverage: false, shrinkTasks: true });

  assert.equal(res.verdict, 'fail');
  assert.ok(res.failure.schedule.excludedTasks.includes('unrelated'));

  const nodeCode = exportTest('double withdraw race', res, { format: 'node' });
  const vitestCode = exportTest('double withdraw race', res, { format: 'vitest' });
  assert.ok(!nodeCode.includes('reachgate/'));
  assert.match(vitestCode, /from 'vitest'/);

  // Execute the generated node:test file in a temp directory to prove it is valid runnable JS!
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-export-'));
  try {
    const file = join(dir, 'repro.test.mjs');
    writeFileSync(file, nodeCode);
    const run = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8' });
    assert.equal(run.status, 0, `exported test failed:\n${run.stderr}\n${run.stdout}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const html = renderTraceHtml([res], { title: 'Test Trace' });
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /double withdraw race/);
  assert.ok(!html.includes('https://'), 'trace.html must be self-contained with zero CDN links');
});

test('native TypeScript check file loads cleanly on Node 22.6+', async (t) => {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    t.skip(`Node ${process.version} does not have unflagged native .ts execution`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-ts-'));
  try {
    const file = join(dir, 'sample.checks.ts');
    writeFileSync(
      file,
      `export default async function tsCheck(sim: { choice: <T>(l: string, opts: T[]) => T; outcome: (s: string) => void }) {\n  const x: string = sim.choice('x', ['a', 'b']);\n  sim.outcome(x);\n}\n`,
    );
    const checks = await loadChecks(file, dir);
    assert.equal(checks.length, 1);
    const res = await verify(checks[0].name, checks[0].fn, { coverage: false });
    assert.equal(res.verdict, 'pass');
    assert.deepEqual(Object.keys(res.outcomes).sort(), ['a', 'b']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
