import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import PQueue from './source/index.ts';

test('ordinary jobs still run in order and can be paused and resumed', {timeout: 2000}, async () => {
  const queue = new PQueue({concurrency: 1});
  queue.pause();
  const result = queue.add(() => 'done');
  assert.equal(queue.size, 1);
  queue.start();
  assert.equal(await result, 'done');
  await queue.onIdle();
});

test('pausing an idle queue resolves and keeps subsequent work queued', {timeout: 2000}, async () => {
  const queue = new PQueue();
  await queue.pauseAndWait();
  const deferred = queue.add(() => 7);
  await flush();
  assert.equal(queue.size, 1);
  queue.start();
  assert.equal(await deferred, 7);
});

for (const order of [[0, 1], [1, 0]]) {
  test('pausing waits for both a failed and a successful running job, order ' + order, {timeout: 2000}, async () => {
    const queue = new PQueue({concurrency: 2});
    const releases = [], ran = [];
    const jobs = [0, 1].map(i => queue.add(() => new Promise((resolve, reject) => {
      releases[i] = () => i ? reject(new Error('expected')) : resolve(42);
    })));
    const settled = Promise.allSettled(jobs);
    const later = queue.add(() => ran.push('later'));
    let returned = false;
    const wait = queue.pauseAndWait().then(() => { returned = true; });
    await flush();
    assert.equal(returned, false);
    releases[order[0]]();
    await flush();
    assert.deepEqual([returned, ran], [false, []]);
    releases[order[1]]();
    await wait;
    assert.deepEqual((await settled).map(x => x.status), ['fulfilled', 'rejected']);
    assert.deepEqual([queue.pending, queue.size, ran], [0, 1, []]);
    queue.start();
    await later;
    assert.deepEqual(ran, ['later']);
  });
}
