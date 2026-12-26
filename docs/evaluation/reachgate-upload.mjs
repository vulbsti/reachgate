// Short teaching version of the retry scenario, written after the trials.
// For independent evidence use upload-retry.mjs, which uses no Reachgate code.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertVerified } from '../../src/index.mjs';

const load = file => import(pathToFileURL(resolve(process.argv[2], file)));
const { Upload } = await load('lib.esm/node/index.js');
const { TestRequest, getBlob } = await load('test/spec/helpers/utils.js');

const result = await assertVerified('Cancel during retry stops the file, a later resume uploads it once', async sim => {
  const action = sim.choice('on retry', ['continue', 'cancel', 'resume']);
  const sent = [];
  let successes = 0, preparing;
  const started = new Promise(resolve => { preparing = resolve; });
  const fingerprint = sim.fn(() => null, {name: 'prepare file'});

  const upload = new Upload(getBlob('abc'), {
    endpoint: 'http://example.invalid/files/',
    retryDelays: [100],
    fingerprint() {
      if (sent.length === 1) preparing();
      return fingerprint();
    },
    httpStack: {
      createRequest: (method, url) => new TestRequest(method, url, req => {
        sent.push([method, req.bodySize ?? 0]);
        if (sent.length === 1) req.respondWith({status: 503});
        else if (method === 'POST') req.respondWith({status: 201, responseHeaders: {Location: '/files/1'}});
        else req.respondWith({status: 204, responseHeaders: {'Upload-Offset': '3'}});
      }),
    },
    onSuccess() { successes++; },
  });

  await sim.concurrent({
    async user() {
      upload.start();
      await started; // The retry has actually started preparing the file.
      if (action !== 'continue') await upload.abort();
      if (action === 'resume') upload.start();
    },
  });
  const expected = action === 'cancel' ? [['POST', 0]] : [['POST', 0], ['POST', 0], ['PATCH', 3]];
  assert.deepEqual(sent, expected, 'Unexpected upload requests after ' + action);
  assert.equal(successes, action === 'cancel' ? 0 : 1);
}, {
  captureGlobals: true, coverage: false,
  assumptions: ['First creation fails before any bytes are saved. File preparation can be delayed.'],
});
console.log(result.text);
