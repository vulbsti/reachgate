import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

async function setup(t, pkg) {
  const cwd = mkdtempSync(join(tmpdir(), 'reachgate-app-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (pkg) writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
  let log = '';
  assert.equal(await main(['setup'], { cwd, out: s => { log += s; }, err: assert.fail }), 0);
  return { cwd, log, instructions: readFileSync(join(cwd, 'AGENTS.md'), 'utf8') };
}

test('setup prefers the active runner, handles Jest and leaves unknowns open', async t => {
  const jest = await setup(t, { devDependencies: { jest: '30', vitest: '3' },
    packageManager: 'pnpm@10', scripts: { test: 'cross-env CI=1 jest --runInBand' } });
  assert.match(jest.log, /Detected: jest .*pnpm test/);
  assert.match(jest.instructions, /createVerifyTest\(test\).*reachgate\/vitest/);
  assert.doesNotMatch(jest.instructions, /node:test|node-test/);
  assert.match((await setup(t, { scripts: { test: 'react-scripts test --env=jsdom' } })).log, /Detected: jest/);
  assert.match((await setup(t, { devDependencies: { jest: '30' } })).log, /Detected: jest .*check project/);
  assert.match((await setup(t, { scripts: { test: 'node --import=tsx --test' } })).instructions, /reachgate\/node-test/);
  for (const pkg of [undefined, { devDependencies: { jest: '30', vitest: '3' } },
    { scripts: { test: 'mocha' }, devDependencies: { vitest: '3' } },
    { scripts: { test: 'vitest run && node --test' } }]) {
    const { log, instructions } = await setup(t, pkg);
    assert.match(log, /runner unknown/);
    assert.doesNotMatch(instructions, /node-test|reachgate\/vitest/);
    if (!pkg?.scripts) assert.doesNotMatch(instructions, /npm test/);
  }
});

async function installedExample(t, file) {
  const { cwd } = await setup(t, { type: 'module', scripts: { test: 'node --test' } });
  const md = readFileSync(join(cwd, '.agents/skills/reachgate', file), 'utf8');
  const code = md.split('```js\n')[1].split('\n```')[0];
  mkdirSync(join(cwd, 'node_modules'));
  symlinkSync(root, join(cwd, 'node_modules/reachgate'), 'junction');
  writeFileSync(join(cwd, 'example.test.mjs'), code);
  return cwd;
}

function exercise(cwd, mode, expected) {
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], {
    cwd, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, MODE: mode },
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, expected, output);
  if (expected === 1) assert.match(output, /ReachgateFailureError/);
  return output;
}

test('installed autosave example detects lost order before and during saving', async t => {
  const cwd = await installedExample(t, 'SKILL.md');
  writeFileSync(join(cwd, 'editor.mjs'), `
    export function createMemoryApi() {
      let text = '', newest = 0;
      return {
        async prepare(text) { return text; },
        async save(next, version) {
          if (process.env.MODE === 'disabled') return;
          if (process.env.MODE === 'stale' || version > newest) {
            text = next;
            newest = version;
          }
        },
        read: async () => text,
      };
    }
    export function createEditor(api) {
      let version = 0;
      return {
        async edit(text) {
          if (process.env.MODE === 'late-version') return api.save(await api.prepare(text), ++version);
          const revision = ++version;
          return api.save(await api.prepare(text), revision);
        },
        reopen: () => api.read(),
      };
    }
  `);
  for (const mode of ['versioned', 'late-version', 'stale', 'disabled']) {
    const output = exercise(cwd, mode, mode === 'versioned' ? 0 : 1);
    assert.match(output, /Reopening shows the latest edit/);
    assert.match(output, /A single edit survives/);
    if (mode === 'stale' || mode === 'late-version') {
      assert.match(output, /# fail 1/);
      assert.match(output, /The latest edit was missing after reopening/);
    }
    if (mode === 'disabled') assert.match(output, /# fail 2/);
  }
});

test('installed Stop example explores the later wait and requires normal delivery', async t => {
  const cwd = await installedExample(t, 'PATTERNS.md');
  writeFileSync(join(cwd, 'notifications.mjs'), `
    export async function notify({ signal, template, recipient, deliver }) {
      const text = await template();
      if (signal.aborted) return;
      const name = await recipient();
      if (process.env.MODE === 'disabled') return;
      if (process.env.MODE !== 'early-only' && signal.aborted) return;
      deliver(text + ' ' + name);
    }
  `);
  assert.match(exercise(cwd, 'protected', 0), /Stopping a pending notification/);
  assert.match(exercise(cwd, 'early-only', 1), /A notification was delivered after Stop/);
  assert.match(exercise(cwd, 'disabled', 1), /never happened: sent/);
});
