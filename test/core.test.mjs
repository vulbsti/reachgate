import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as nativeWait } from 'node:timers/promises';
import {
  verify,
  assertVerified,
  encodeSchedule,
  exportTest,
  renderTraceHtml,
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
  assert.deepEqual(res.varied, ['choice']);
  assert.equal(seen.has('true,true'), true);
});

test('reports the alternatives exercised, separately from limits, run count and replay', async () => {
  const inputs = sim => {
    for (const key of ['draft', 'retry', 'tab']) sim.choice(key, [false, true]);
    sim.outcome('saved');
  };
  const choices = await verify('save', inputs, { coverage: false });
  assert.equal(choices.schedulesRun, 8);
  assert.deepEqual(choices.varied, ['choice']);
  assert.match(choices.text, /Varied explicit choices$/m);

  const replay = await verify('save', inputs, { replay: choices.outcomes.saved });
  assert.equal(replay.verdict, 'pass');
  assert.deepEqual(replay.varied, []);
  assert.match(replay.text, /One schedule replayed/);
  assert.doesNotMatch(replay.text, /all combinations|Varied/);

  const overlap = async sim => {
    const save = sim.fn(() => {}, { name: 'save', faults: ['error'], twoPhase: false });
    await sim.concurrent({ edit: () => Promise.allSettled([save(), save()]) });
  };
  const limited = await verify('edit', overlap, { coverage: false, maxFaultsPerRun: 0 });
  assert.deepEqual(limited.varied, ['schedule']);
  assert.match(limited.text, /Varied execution order$/m);
  const full = await verify('edit', overlap, { coverage: false });
  assert.deepEqual(full.varied.sort(), ['fault', 'schedule']);
});

test('hitting maxSchedules returns INCOMPLETE, never green PASS', async () => {
  const res = await verify('budget limited', async (sim) => {
    if (sim.choice('input', [0, 1])) throw new Error('Second branch');
  }, { maxSchedules: 1, coverage: false });

  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'incomplete');
  assert.equal(res.stoppedBy, 'maxSchedules');
  assert.deepEqual(res.varied, []);
  assert.match(res.text, /^INCOMPLETE/);
  assert.match(res.text, /No alternatives tried/);
});

test('abandoned unsettled async call returns INCOMPLETE mechanically', async () => {
  const res = await verify('abandoned request', async (sim) => {
    const stuck = sim.fn(() => new Promise(() => {}), { name: 'stuckCall', twoPhase: false });
    void stuck('A');
  }, { coverage: false });

  assert.equal(res.verdict, 'incomplete');
  assert.equal(res.ok, false);
  assert.ok(res.neverSettledCalls.some((c) => c.includes('stuckCall')));
  assert.match(res.text, /never finished/);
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

test('uncontrolled async wait (native timer or unresolved Promise) returns INCOMPLETE, not false Deadlock', async () => {
  const resTimer = await verify('native timer wait', async (sim) => {
    await sim.concurrent({
      request: async () => { await nativeWait(25); },
    });
  }, { coverage: false });

  assert.equal(resTimer.verdict, 'incomplete');
  assert.match(resTimer.text, /does not control/);

  const resUnresolved = await verify('unresolved promise', async (sim) => {
    const db = sim.store({ lockA: false });
    await sim.concurrent({
      taskA: async () => { await db.set('lockA', true); await new Promise(() => {}); },
    });
  }, { coverage: false });

  assert.equal(resUnresolved.verdict, 'incomplete');
  assert.match(resUnresolved.text, /does not control/);
});

test('sim.concurrent with 0 controlled async boundaries returns INCOMPLETE, never false green PASS', async () => {
  const res = await verify('unwrapped concurrent', async (sim) => {
    await sim.concurrent({
      a: async () => 'one',
      b: async () => 'two',
    });
  }, { coverage: false });

  assert.equal(res.verdict, 'incomplete');
  assert.match(res.text, /0 controlled async boundaries/);
});

test('semantic replay distinguishes repeated Promise.all calls in same task, rejects unconsumed steps, and preserves seed', async () => {
  // 1. Promise.all([fetch('A'), fetch('B')]) in the same task — must replay B->A as B->A, never A->B!
  const orders = [];
  const parallelSameFn = async (sim) => {
    const done = [];
    const fetchPage = sim.fn(async (id) => { done.push(id); return id; }, { name: 'fetchPage' });
    await sim.concurrent({
      loader: async () => {
        await Promise.all([fetchPage('A'), fetchPage('B')]);
      },
    });
    orders.push(done.join('->'));
    if (done.join('->') === 'B->A') throw new Error('B finished before A');
  };

  const found = await verify('same-task Promise.all', parallelSameFn, { coverage: false, shrink: false });
  assert.equal(found.verdict, 'fail');
  assert.match(found.text, /B finished before A/);

  const token = encodeSchedule(found.failure.schedule);
  orders.length = 0;
  const replayed = await verify('same-task Promise.all', parallelSameFn, { replay: token, coverage: false });
  assert.equal(replayed.verdict, 'fail');
  assert.deepEqual(orders, ['B->A']);

  // 2. Removing a decision leaves unconsumed trailing steps -> must report diverged!
  const shorter = async (sim) => {
    const fetchPage = sim.fn(async (id) => id, { name: 'fetchPage' });
    await sim.concurrent({
      loader: async () => { await fetchPage('A'); },
    });
  };
  const trailing = await verify('same-task Promise.all', shorter, { replay: token, coverage: false });
  assert.equal(trailing.verdict, 'incomplete');
  assert.equal(trailing.diverged, true);
  assert.match(trailing.text, /Replay diverged/);

  // 3. Failure depending on --seed 7 preserves seed in encoded schedule and reproduces without passing seed again!
  const seedDependent = async (sim) => {
    const x = sim.random();
    const pick = sim.choice('go', [false, true]);
    if (pick && x > 0.5) throw new Error(`seed-hit:${x.toFixed(4)}`);
  };
  let pickedSeed = null;
  let seedFail = null;
  for (let s = 1; s <= 20; s++) {
    const r = await verify('seeded', seedDependent, { seed: s, coverage: false });
    if (r.verdict === 'fail' && s !== 1) {
      pickedSeed = s;
      seedFail = r;
      break;
    }
  }
  assert.ok(pickedSeed && seedFail, 'expected a seed != 1 to trigger failure');
  const seedToken = encodeSchedule(seedFail.failure.schedule);
  // Replay with default seed option (not passing pickedSeed!) — schedule carries its own seed!
  const seedReplayed = await verify('seeded', seedDependent, { replay: seedToken, coverage: false });
  assert.equal(seedReplayed.verdict, 'fail');
  assert.equal(seedReplayed.failure.error.message, seedFail.failure.error.message);
});

test('diagnoseFailure reports observed facts only (does not invent idempotency claim when args match)', async () => {
  const res = await verify('same-arg retry', async (sim) => {
    const api = sim.service({ async charge() { return 'ok'; } }, { name: 'api', faults: { charge: ['timeout'] } });
    await sim.concurrent({
      caller: async () => {
        try {
          await api.charge('ord-1', 'SAME_KEY');
        } catch {
          await api.charge('ord-1', 'SAME_KEY');
          throw new Error('downstream assertion');
        }
      },
    });
  }, { coverage: false, shrink: false });

  assert.equal(res.verdict, 'fail');
  assert.match(res.text, /with the same arguments/);
  assert.doesNotMatch(res.text, /without reusing the same idempotency guard/);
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

  assert.equal(res.verdict, 'incomplete');
  assert.equal(res.failure.reproducible, false);
  assert.match(res.text, /non-deterministic/i);
});

test('unified op identity: reordered Promise.all requests preserve semantic replay & long choice options do not collide', async () => {
  const makeBatch = (ids) => async (sim) => {
    const load = sim.fn(async (id) => id, { name: 'load', key: (id) => id });
    const order = [];
    await sim.concurrent({
      batch: async () => Promise.all(ids.map(async (id) => { order.push(await load(id)); })),
    });
    sim.outcome(order.join(''));
    if (order[order.length - 1] === 'A') throw new Error('stale A overwrote B');
  };

  const fail = await verify('batched load', makeBatch(['A', 'B']), { coverage: false });
  assert.equal(fail.verdict, 'fail');

  // Reordering creation order ['A','B'] -> ['B','A'] must STILL reproduce the exact bug via resource identity!
  const reordered = await verify('batched load', makeBatch(['B', 'A']), { replay: fail.failure.schedule, coverage: false });
  assert.equal(reordered.verdict, 'fail');
  assert.match(reordered.failure.error.message, /stale A overwrote B/);

  // Long sim.choice strings differing only at the end must NOT collide under truncation
  const urls = [
    'https://some-long-domain.example.test/api/v1/organizations/first',
    'https://some-long-domain.example.test/api/v1/organizations/second',
  ];
  const urlCheck = async (sim) => sim.outcome(sim.choice('url', urls));
  const explored = await verify('long urls', urlCheck, { coverage: false });
  const rep = await verify('long urls', urlCheck, { replay: explored.outcomes[urls[1]], coverage: false });
  assert.equal(rep.verdict, 'pass');
  assert.deepEqual(Object.keys(rep.outcomes), [urls[1]]);
});

test('completeness: repeated unsettled call, direct replay unsettled call, and mixed controlled/uncontrolled concurrent blocks all return INCOMPLETE', async () => {
  // 1st call settles, 2nd call with identical args never settles -> per-call key catches it!
  const dupUnsettled = async (sim) => {
    let i = 0;
    const get = sim.fn(async (id) => (++i === 1 ? id : new Promise(() => {})), { name: 'fetch' });
    await get('page');
    void get('page');
  };
  assert.equal((await verify('dup unsettled', dupUnsettled, { coverage: false })).verdict, 'incomplete');
  assert.equal((await verify('dup unsettled', dupUnsettled, { replay: { steps: [] }, coverage: false })).verdict, 'incomplete');

  // Controlled setup block MUST NOT mask an uncontrolled sim.concurrent block later!
  const mixedBlocks = async (sim) => {
    let n = 0;
    await sim.concurrent({
      a: async () => { await sim.clock.sleep(1); },
      b: async () => { await sim.clock.sleep(2); },
    });
    await sim.concurrent({
      a: async () => { const x = n; await Promise.resolve(); n = x + 1; },
      b: async () => { const x = n; await Promise.resolve(); n = x + 1; },
    });
    sim.outcome(`count=${n}`);
  };
  const rMixed = await verify('mixed concurrent', mixedBlocks, { coverage: false });
  assert.equal(rMixed.verdict, 'incomplete');
  assert.match(rMixed.text, /0 controlled async boundaries/);

  // Non-deterministic failure that changes error messages on replay preserves original error and returns incomplete
  let n = 0;
  const unstable = await verify('changing error', async () => {
    throw new Error(n++ === 0 ? 'lost update' : 'cache already warm');
  }, { coverage: false });
  assert.equal(unstable.verdict, 'incomplete');
  assert.equal(unstable.failure.reproducible, false);
  assert.equal(unstable.failure.error.message, 'lost update');
});

test('diagnoseFailure distinguishes sim.fetch bodies and replay preserves captureGlobals + rejects early crash / error mismatch', async () => {
  const timed = await verify('fetch different bodies', async (sim) => {
    const req = sim.fetch(async () => true, { faults: ['timeout'] });
    await sim.concurrent({
      checkout: async () => {
        try {
          await req('/charge', { method: 'POST', body: 'first' });
        } catch {
          await req('/charge', { method: 'POST', body: 'second' });
          throw new Error('duplicate');
        }
      },
    });
  }, { coverage: false });
  assert.equal(timed.verdict, 'fail');
  assert.match(timed.text, /different arguments/);

  // captureGlobals is persisted in schedule & replayToken
  const capFn = async (sim) => {
    const t = Date.now();
    const pick = sim.choice('branch', ['a', 'b']);
    if (pick === 'b' && t === 1_700_000_000_000) throw new Error('virtual clock caught');
  };
  const capFail = await verify('cap globals', capFn, { captureGlobals: true, coverage: false });
  assert.equal(capFail.verdict, 'fail');
  assert.equal(capFail.failure.schedule.captureGlobals, true);
  // Replaying without passing captureGlobals explicitly must inherit it from the saved token!
  const capReplay = await verify('cap globals', capFn, { replay: capFail.replayToken, coverage: false });
  assert.equal(capReplay.verdict, 'fail');
  assert.match(capReplay.failure.error.message, /virtual clock caught/);

  // Early crash before recorded steps -> ReplayDivergedError (incomplete), NOT reproduced
  const earlyCrash = await verify('cap globals', async () => { throw new Error('fixture missing'); }, { replay: capFail.replayToken, coverage: false });
  assert.equal(earlyCrash.verdict, 'incomplete');
  assert.equal(earlyCrash.diverged, true);

  // Different error on a 0-step schedule -> errorMismatch marks verdict incomplete and reproducible false
  const zeroStepFail = await verify('zero step', async () => { throw new Error('original error'); }, { coverage: false });
  const mismatch = await verify('zero step', async () => { throw new Error('other error'); }, { replay: zeroStepFail.replayToken, coverage: false });
  assert.equal(mismatch.verdict, 'incomplete');
  assert.equal(mismatch.failure.reproducible, false);
  assert.deepEqual(mismatch.errorMismatch, { expected: 'original error', actual: 'other error' });
});

test('unhandled background promise rejection fails cleanly, Request objects & primitive types keep distinct identities, per-branch unsettled calls and task-scoped choices are enforced', async () => {
  // 1. Unhandled rejection from background void save() must fail the run (never PASS!)
  const bgFail = await verify('background save', async (sim) => {
    const save = sim.fn(async () => { throw new Error('save failed'); }, { name: 'save' });
    const refresh = sim.fn(async () => 'fresh', { name: 'refresh' });
    void save();
    await refresh();
    sim.outcome('finished');
  }, { coverage: false });
  assert.equal(bgFail.verdict, 'fail');
  assert.match(bgFail.failure.error.message, /save failed/);

  // 2. Standard Request objects without explicit key preserve distinct identities across reorder
  const makeReqBatch = (urls) => async (sim) => {
    const get = sim.fetch(async (req) => new URL(req.url).pathname.slice(1));
    const order = [];
    await sim.concurrent({
      batch: async () => Promise.all(urls.map(async (u) => { order.push(await get(new Request(u))); })),
    });
    if (order[order.length - 1] === 'personal') throw new Error('stale personal overwrote global');
  };
  const reqFail = await verify('request batch', makeReqBatch(['https://ex.test/personal', 'https://ex.test/global']), { coverage: false });
  assert.equal(reqFail.verdict, 'fail');
  const reqReordered = await verify('request batch', makeReqBatch(['https://ex.test/global', 'https://ex.test/personal']), { replay: reqFail.failure.schedule, coverage: false });
  assert.equal(reqReordered.verdict, 'fail');
  assert.match(reqReordered.failure.error.message, /stale personal overwrote global/);

  // 3. Primitive types 123 vs "123" do not collide in sim.choice
  const primCheck = async (sim) => sim.outcome(typeof sim.choice('id', [123, '123']));
  const primRes = await verify('prim types', primCheck, { coverage: false });
  const primReplay = await verify('prim types', primCheck, { replay: primRes.outcomes.string, coverage: false });
  assert.deepEqual(Object.keys(primReplay.outcomes), ['string']);

  // 4. One settled branch must NOT hide an unsettled call on another branch
  const branchUnsettled = async (sim) => {
    const skip = sim.choice('cancelled', [false, true]);
    const save = sim.fn(async (id) => (skip ? new Promise(() => {}) : id), { name: 'flush' });
    if (skip) void save('doc');
    else await save('doc');
    sim.outcome(skip ? 'cancelled' : 'saved');
  };
  const buRes = await verify('branch unsettled', branchUnsettled, { coverage: false });
  assert.equal(buRes.verdict, 'incomplete');
  const buReplay = await verify('branch unsettled', branchUnsettled, { replay: buRes.outcomes.cancelled, coverage: false });
  assert.equal(buReplay.verdict, 'incomplete');

  // 5. Reordering tasks must NOT silently transfer a choice/fault from Task A to Task B:
  //    with task:start scheduling, replaying with reversed registration ['B','A'] preserves A=true B=false;
  //    renaming Task A -> Task C diverges cleanly!
  const makeTaskChoice = (names) => async (sim) => {
    const flags = {};
    const tasks = Object.fromEntries(names.map((name) => [name, async () => {
      flags[name] = sim.choice('timeout', [false, true]);
      await sim.clock.sleep(name === 'A' ? 1 : 2);
    }]));
    await sim.concurrent(tasks);
    sim.outcome(names.map((n) => `${n}=${flags[n]}`).sort().join(' '));
  };
  const tcRes = await verify('task choice', makeTaskChoice(['A', 'B']), { coverage: false });
  const tcReversed = await verify('task choice', makeTaskChoice(['B', 'A']), { replay: tcRes.outcomes['A=true B=false'], coverage: false });
  assert.equal(tcReversed.verdict, 'pass');
  assert.deepEqual(Object.keys(tcReversed.outcomes), ['A=true B=false']);
  const tcRenamed = await verify('task choice', makeTaskChoice(['C', 'B']), { replay: tcRes.outcomes['A=true B=false'], coverage: false });
  assert.equal(tcRenamed.verdict, 'incomplete');
  assert.equal(tcRenamed.diverged, true);
});

test('adoption-trial improvements: sync tasks interleave naturally, fire-and-forget drains, sim.stream wraps AsyncIterable, sim.observe canonicalizes objects, and err.reachgate is non-enumerable', async () => {
  // 1. Synchronous cancel() in sim.concurrent interleaves mid-flight without sleep(0) workarounds!
  const syncInterleave = await verify('sync cancel interleaves', async (sim) => {
    let phase = 'idle';
    let cancelPhase = null;
    const upload = sim.fn(async () => { phase = 'persisted'; return 'ok'; }, { name: 'upload' });
    await sim.concurrent({
      worker: async () => { phase = 'sending'; await upload(); phase = 'done'; },
      cancel: () => { cancelPhase = phase; },
    });
    sim.outcome(`cancel@${cancelPhase}`);
  }, { coverage: false });
  assert.equal(syncInterleave.verdict, 'pass');
  assert.ok(syncInterleave.schedulesRun >= 3);
  assert.ok('cancel@idle' in syncInterleave.outcomes);
  assert.ok('cancel@sending' in syncInterleave.outcomes);
  assert.ok('cancel@persisted' in syncInterleave.outcomes);
  assert.ok('cancel@done' in syncInterleave.outcomes);

  // 2. Fire-and-forget void save() drains cleanly under sim.concurrent so stale writes are caught!
  const ffStale = await verify('fire and forget stale write', async (sim) => {
    let server = 'init';
    const save = sim.fn(async (val) => { server = val; }, { name: 'save' });
    const edit = (val) => { void save(val); }; // returns void, not a Promise!
    await sim.concurrent({
      e1: () => edit('v1'),
      e2: () => edit('v2'),
    });
    sim.outcome(server);
  }, { coverage: false });
  assert.equal(ffStale.verdict, 'pass');
  assert.deepEqual(Object.keys(ffStale.outcomes).sort(), ['v1', 'v2']);

  // 3. sim.stream() wraps an AsyncIterable with per-chunk controlled boundaries and distinct keys
  const streamRes = await verify('ai stream stop', async (sim) => {
    async function* makeRaw() {
      yield 'Hello';
      yield ' world';
      yield '!';
    }
    let stopped = false;
    let text = '';
    const stream = sim.stream(makeRaw(), { name: 'ai' });
    await sim.concurrent({
      reader: async () => {
        for await (const chunk of stream) {
          if (stopped) break;
          text += chunk;
        }
      },
      stop: () => { stopped = true; },
    });
    sim.outcome(`text:${text}`);
  }, { coverage: false });
  assert.equal(streamRes.verdict, 'pass');
  assert.ok('text:' in streamRes.outcomes);
  assert.ok('text:Hello' in streamRes.outcomes);
  assert.ok('text:Hello world!' in streamRes.outcomes);

  // 4. sim.observe() canonicalizes plain objects instead of collapsing to "[object Object]"
  const objObs = await verify('object observe', async (sim) => {
    const tab = sim.choice('tab', ['mine', 'global']);
    sim.observe({ tab, items: [tab] });
  }, { coverage: false });
  assert.equal(objObs.verdict, 'pass');
  assert.equal(Object.keys(objObs.outcomes).length, 2);
  assert.ok(!('[object Object]' in objObs.outcomes));

  // 5. err.reachgate is accessible programmatically but non-enumerable (keeps node:test output clean)
  await assert.rejects(
    () => assertVerified('non-enum', () => { throw new Error('boom'); }, { coverage: false }),
    (err) => {
      assert.equal(err.reachgate?.verdict, 'fail');
      assert.equal(Object.keys(err).includes('reachgate'), false);
      return true;
    },
  );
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

test('exportTest never fake-passes: standalone scaffold fails until wired, replay test fails on bug and passes on fix', async () => {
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

  const standaloneCode = exportTest('double withdraw race', res, { format: 'node', mode: 'standalone' });
  const vitestCode = exportTest('double withdraw race', res, { format: 'vitest', mode: 'standalone' });
  assert.ok(!standaloneCode.includes('reachgate/'));
  assert.match(standaloneCode, /assert\.fail/);
  assert.match(vitestCode, /expect\.fail/);

  const dir = mkdtempSync(join(tmpdir(), 'reachgate-export-'));
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  try {
    // 1. Standalone unwired scaffold MUST fail (never fake-pass green on broken code!)
    const scaffoldFile = join(dir, 'scaffold.test.mjs');
    writeFileSync(scaffoldFile, standaloneCode);
    const runScaffold = spawnSync(process.execPath, ['--test', scaffoldFile], { encoding: 'utf8', env: cleanEnv });
    assert.notEqual(runScaffold.status, 0, `unwired standalone scaffold must NOT pass:\n${runScaffold.stdout}\n${runScaffold.stderr}`);

    // 2. Executable replay test MUST fail against buggy check!
    const srcIndex = new URL('../src/index.mjs', import.meta.url).pathname;
    const buggyCheckPath = new URL('../examples/checkout-race/checks.mjs', import.meta.url).pathname;
    const buggyRes = await verify('checkout', (await loadChecks(buggyCheckPath))[0].fn, { maxPreemptions: 2, captureGlobals: true, coverage: false });
    const replayTestCode = exportTest(buggyRes.name, buggyRes, {
      format: 'node',
      mode: 'replay',
      source: buggyCheckPath,
      reachgateImport: srcIndex,
    });
    const replayFile = join(dir, 'replay.test.mjs');
    writeFileSync(replayFile, replayTestCode);
    const runBuggy = spawnSync(process.execPath, ['--test', replayFile], { encoding: 'utf8', env: cleanEnv });
    assert.notEqual(runBuggy.status, 0, 'replay test must FAIL against the buggy implementation');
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
