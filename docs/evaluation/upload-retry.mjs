// Additional observation prompted by an agent finding. All traffic stays on loopback.
// First compile in the disposable upload project with npm run build-transpile-esm.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const { Upload, defaultOptions } = await import(pathToFileURL(resolve(process.argv[2], 'lib.esm/node/index.js')));
const data = 'example draft';
async function run(action) {
  const dir = mkdtempSync(join(tmpdir(), 'retry-observation-'));
  const file = join(dir, 'fixture.txt');
  writeFileSync(file, data);
  const input = createReadStream(file);
  const events = [];
  let requests = 0, fingerprints = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const content = Buffer.concat(chunks);
    events.push(req.method + ' ' + content.length);
    if (req.method === 'PATCH' && content.toString() !== data) events.push('unexpected file content');
    if (++requests === 1) res.writeHead(503);
    else if (req.method === 'POST') res.writeHead(201, {Location: '/files/' + requests});
    else res.writeHead(204, {'Upload-Offset': String(content.length)});
    res.end();
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let started, prepared, done;
    const retryStarted = new Promise(resolve => { started = resolve; });
    const retryPrepared = new Promise(resolve => { prepared = resolve; });
    const completed = new Promise(resolve => { done = resolve; });
    const upload = new Upload(input, {
      endpoint: 'http://127.0.0.1:' + server.address().port + '/files/',
      retryDelays: [0],
      fingerprint(file, options) {
        // Observe the actual filesystem operation without adding a delay.
        const result = defaultOptions.fingerprint(file, options);
        if (++fingerprints === 2) {
          events.push('retry preparing');
          started();
          result.then(() => { events.push('retry prepared'); prepared(); });
        }
        return result;
      },
      onSuccess() { events.push('success'); done(); },
      onError(err) { events.push(err.message); done(); },
    });
    upload.start();
    const timeout = wait(3000, null, {ref: false}).then(() => { throw Error('unobserved retry or completion'); });
    await Promise.race([retryStarted, timeout]);
    if (action !== 'continue') {
      await upload.abort();
      events.push('abort resolved');
      if (action === 'resume') {
        events.push('resume');
        upload.start();
      }
    }
    await Promise.race([retryPrepared, timeout]);
    if (action !== 'cancel') await Promise.race([completed, timeout]);
    // Include any additional requests immediately after abort or success.
    await wait(200);
    return events;
  } finally {
    input.destroy();
    server.close();
    server.closeAllConnections();
    rmSync(dir, {recursive: true, force: true});
  }
}

const normal = await run('continue');
const cancelled = await run('cancel');
const resumed = await run('resume');
console.log(JSON.stringify({normal, cancelled, resumed}, null, 2));
assert.deepEqual(normal, ['POST 0', 'retry preparing', 'retry prepared', 'POST 0', 'PATCH ' + data.length, 'success']);
assert.deepEqual(cancelled, ['POST 0', 'retry preparing', 'abort resolved', 'retry prepared']);
// The two filesystem reads can finish in either order. Only one transfer is allowed.
assert.deepEqual(resumed.filter(x => x !== 'retry prepared'),
  ['POST 0', 'retry preparing', 'abort resolved', 'resume', 'POST 0', 'PATCH ' + data.length, 'success']);
