import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as flush, setTimeout as wait } from 'node:timers/promises';
import { Upload } from 'tus-js-client';
import { TestHttpStack, getBlob } from './test/spec/helpers/utils.js';

function fixture(options = {}) {
  const httpStack = new TestHttpStack();
  const successes = [], errors = [], retries = [];
  const upload = new Upload(getBlob('abc'), {
    endpoint: 'https://example.invalid/files/', httpStack, retryDelays: [0, 4],
    onSuccess: x => successes.push(x),
    onError: e => errors.push(e),
    onRetry: (...args) => retries.push(args),
    ...options,
  });
  upload.start();
  return {httpStack, upload, errors, successes, retries};
}
async function complete(stack) {
  const create = await stack.nextRequest();
  assert.equal(create.method, 'POST');
  create.respondWith({status: 201, responseHeaders: {Location: '/files/1'}});
  const patch = await stack.nextRequest();
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.bodySize, 3);
  patch.respondWith({status: 204, responseHeaders: {'Upload-Offset': '3'}});
  await flush();
}

test('ordinary upload writes all bytes once without a countdown', {timeout: 2000}, async () => {
  const f = fixture();
  await complete(f.httpStack);
  assert.deepEqual([f.successes.length, f.errors.length, f.retries.length], [1, 0, 0]);
});

test('two temporary failures notify in order, still upload successfully', {timeout: 2000}, async () => {
  const f = fixture();
  for (let i = 0; i < 2; i++) (await f.httpStack.nextRequest()).respondWith({ status: 503 });
  await complete(f.httpStack);
  assert.deepEqual([f.successes.length, f.errors.length], [1, 0]);
  assert.deepEqual(f.retries.map(([err, attempt, delay]) => [err.originalResponse.getStatus(), attempt, delay]),
    [[503, 1, 0], [503, 2, 4]]);
});

test('a non-retryable failure never announces a countdown', {timeout: 2000}, async () => {
  const f = fixture();
  (await f.httpStack.nextRequest()).respondWith({ status: 400 });
  await flush();
  assert.deepEqual([f.successes.length, f.errors.length, f.retries.length], [0, 1, 0]);
});

test('cancelling at countdown start prevents a retry from sending more bytes', {timeout: 2000}, async () => {
  let aborted;
  const f = fixture({ retryDelays: [0], onRetry: () => { aborted = f.upload.abort(); } });
  (await f.httpStack.nextRequest()).respondWith({status: 503});
  await flush();
  assert.ok(aborted, 'retry must be announced');
  await aborted;
  await wait(30);
  assert.deepEqual([f.httpStack._pendingRequests.length, f.errors.length, f.successes.length], [0, 0, 0]);
});

// Secondary case added after the retry-preparation defect was independently confirmed.
test('resuming after abort starts one upload even when the old preparation finishes late', {timeout: 2000}, async () => {
  let preparing, finishOld, lookups = 0;
  const retry = new Promise(resolve => { preparing = resolve; });
  const delayed = new Promise(resolve => { finishOld = resolve; });
  const f = fixture({fingerprint: async () => {
    if (++lookups === 2) { preparing(); return delayed; }
    return null;
  }});
  (await f.httpStack.nextRequest()).respondWith({status: 503});
  await retry;
  await f.upload.abort();
  f.upload.start();
  await flush();
  finishOld(null);
  await flush();
  assert.deepEqual(f.httpStack._pendingRequests.map(r => r.method), ['POST']);
  await complete(f.httpStack);
  assert.deepEqual([f.successes.length, f.errors.length], [1, 0]);
});

// A separate finding from the setup-only trial. A custom stack can clean up asynchronously.
test('cancel while a retry is queued stops the timer before waiting for HTTP cleanup', {timeout: 2000}, async () => {
  let release, aborted;
  const cleanup = new Promise(resolve => { release = resolve; });
  const f = fixture({ retryDelays: [0], onRetry: () => { aborted = f.upload.abort(); } });
  const request = await f.httpStack.nextRequest();
  request.abort = () => cleanup;
  request.respondWith({status: 503});
  await flush();
  assert.ok(aborted, 'retry must be announced');
  await wait(0); // Allow any already scheduled zero-delay retry to fire.
  release();
  await aborted;
  await flush();
  assert.deepEqual(f.httpStack._pendingRequests.map(r => r.method), []);
});
