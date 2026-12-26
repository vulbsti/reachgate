import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin/reachgate.mjs');

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'reachgate report '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file, code) => writeFileSync(join(cwd, file), code);
  mkdirSync(join(cwd, 'node_modules'));
  symlinkSync(root, join(cwd, 'node_modules/reachgate'), 'junction');
  const report = (...args) => spawnSync(process.execPath, [cli, 'report', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, CI: undefined, NODE_TEST_CONTEXT: undefined, REACHGATE_REPORT_DIR: undefined },
  });
  return { write, report };
}

test('report runs the test script across workers and never reuses stale evidence', t => {
  const { write, report } = project(t);
  write('package.json', JSON.stringify({scripts: {test: 'node --test'}}));
  write('save.test.mjs', `import { verifyTest } from 'reachgate/node-test';
verifyTest('Newer edit survives', sim => { sim.choice('reply', [1, 2]); }, {
  assumptions: ['A versioned server'], coverage: false,
});`);
  write('load.test.mjs', `import test from 'node:test';
import { createVerifyTest } from 'reachgate/vitest';
console.log('test logs stay out of JSON');
createVerifyTest(test)('Loading still works', sim => { sim.choice('tab', [1, 2]); }, {coverage: false});`);
  const first = report('--json');
  assert.equal(first.status, 0, first.stderr);
  const json = JSON.parse(first.stdout);
  assert.equal(json.verdict, 'pass');
  assert.deepEqual(json.checks.map(c => [c.name, c.source, c.schedulesRun]), [
    ['Loading still works', 'load.test.mjs:4', 2], ['Newer edit survives', 'save.test.mjs:2', 2],
  ]);
  assert.deepEqual(json.checks[1].assumptions, ['A versioned server']);
  assert.deepEqual(json.checks[1].varied, ['choice']);
  write('save.test.mjs', '');
  write('load.test.mjs', '');
  const empty = report('--quiet');
  assert.equal(empty.status, 3);
  assert.match(empty.stdout, /^INCOMPLETE.*\n.*No checks observed/);
  assert.doesNotMatch(empty.stdout, /Newer edit survives/);
});

test('report distinguishes registered skips, known gaps and failed ordinary tests from fresh passes', t => {
  const { write, report } = project(t);
  const run = () => report('--quiet', '--', process.execPath, '--test', 'behavior.test.mjs');
  const common = `import test from 'node:test';
import { createVerifyTest } from 'reachgate/vitest';
import { assertVerified } from 'reachgate';
const body = sim => { sim.choice('order', ['ab', 'ba']); };
test('ordinary', async () => { await assertVerified('Normal save', body, {coverage: false}); });
`;
  write('behavior.test.mjs', common + "createVerifyTest(test.skip)('Switch document', body);");
  const skipped = run();
  assert.equal(skipped.status, 3);
  assert.match(skipped.stdout, /PASS {2}Normal save/);
  assert.match(skipped.stdout, /Varied explicit choices$/m);
  assert.match(skipped.stdout, /INCOMPLETE {2}Switch document/);
  assert.match(skipped.stdout, /Registered but did not finish/);
  write('behavior.test.mjs', common + "createVerifyTest(test)('Switch document', body, {gaps: ['Offline writes']});");
  const gap = run();
  assert.equal(gap.status, 3);
  assert.match(gap.stdout, /Unverified — Offline writes/);
  write('behavior.test.mjs', common + "test('unrelated', () => { throw Error('ordinary failure'); });");
  const other = run();
  assert.equal(other.status, 1);
  assert.match(other.stdout, /Test command exited with 1/);
  assert.match(other.stdout, /PASS {2}Normal save/);
});

test('report preserves failure, incomplete and replay semantics even when runner codes coincide', t => {
  const { write, report } = project(t);
  for (const [code, body, options] of [
    [1, "throw Error('lost edit')", '{}'],
    [3, "sim.choice('reply', [1, 2])", '{maxSchedules: 1}'],
    [3, 'sim.observe(1)', '{replay: {steps: []}}'],
  ]) {
    write('save.test.mjs', `import { verifyTest } from 'reachgate/node-test';
verifyTest('save', sim => { ${body} }, ${options});`);
    const result = report('--json', '--quiet', '--', process.execPath, '--test', 'save.test.mjs');
    assert.equal(result.status, code, result.stdout + result.stderr);
    const json = JSON.parse(result.stdout);
    assert.equal(json.runnerExitCode, options.includes('replay') ? 0 : 1);
    assert.equal(json.checks[0].verdict, code === 1 ? 'fail' : 'incomplete');
    assert.deepEqual(json.checks[0].varied, []);
    if (code === 1) assert.equal(json.checks[0].problem, 'lost edit');
  }
});

test('report avoids automatic watch mode and keeps a failure even when a runner retries successfully', t => {
  const { write, report } = project(t);
  write('vitest', `import { createVerifyTest } from 'reachgate/vitest';
import assert from 'node:assert/strict';
assert.equal(process.env.CI, process.argv[2]);
let run, broken = true;
createVerifyTest((name, fn) => { run = fn; })('draft', () => {
  if (broken) throw Error('missing draft');
}, {coverage: false});
await assert.rejects(run(), {name: 'ReachgateFailureError'});
broken = false;
await run();`);
  write('package.json', JSON.stringify({type: 'module', scripts: {test: 'node ./vitest true'}}));
  for (const args of [[], ['--', process.execPath, './vitest']]) {
    const result = report('--quiet', ...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /missing draft/);
    assert.match(result.stdout, /PASS {2}draft/);
    assert.doesNotMatch(result.stdout, /Test command exited/);
  }
});

test('report supports explicit CLI checks and requires a command when no test script exists', t => {
  const { write, report } = project(t);
  assert.equal(report().status, 2);
  assert.equal(report('--').status, 2);
  assert.equal(report('--filter', 'ignored').status, 2);
  write('save.mjs', "export default function save(sim) { sim.choice('x', ['one', 'two']); }");
  const result = report('--quiet', '--', process.execPath, cli, 'run', 'save.mjs', '--no-coverage');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS {2}save\n\s+save.mjs/);
  assert.match(result.stdout, /Combinations tried 2/);
});
