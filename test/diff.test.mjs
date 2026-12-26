import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { verify, compareBehavioralDiff } from '../src/index.mjs';
import { main as cliMain } from '../src/cli.mjs';
import { makeHistoryCheck } from '../examples/history-loader/checks.mjs';
import { BuggyHistoryLoader, FixedHistoryLoader } from '../examples/history-loader/loader.mjs';

const REPO_ROOT = resolve(new URL('..', import.meta.url).pathname);

test('outcomes distinguish actual values from text through assertions, coverage and diff', async () => {
  const options = { coverage: false };
  for (const [value, text] of [[false, 'false'], [1, '1'], [null, 'null'], [{ paid: false }, '{"paid":false}']]) {
    const wrong = await verify('wrong type', sim => sim.expectOutcome(value, [text]), options);
    assert.equal(wrong.verdict, 'fail', 'text must not satisfy typed membership or vice versa');
    const partial = await verify('partial', sim => sim.expectOutcome(value, [value, text]), options);
    assert.deepEqual(partial.missingOutcomes, [text]);
    const base = await verify('response', sim => sim.observe(value), options);
    const diff = await compareBehavioralDiff('response', base, sim => sim.observe(text), options);
    assert.equal(diff.verdict, 'fail');
  }
  const labels = ['paid', 'value:false', 'string:value:false'];
  const matched = await verify('mixed', sim => {
    sim.expectOutcome({ amount: 1, paid: false }, [{ paid: false, amount: 1 }]);
    sim.outcome(false);
    for (const label of labels) sim.outcome(label);
  }, { ...options, expectOutcomes: labels });
  assert.equal(matched.verdict, 'pass');
  assert.equal(Object.keys(matched.outcomes).length, 5);
});

test('compareBehavioralDiff never erases INCOMPLETE when maxSchedules cuts search short (even if witnesses recover)', async () => {
  const three = async (sim) => sim.expectOutcome(sim.choice('state', ['a', 'b', 'c']), ['a', 'b', 'c']);
  const base = await verify('identical code', three, { coverage: false });
  assert.equal(base.verdict, 'pass');

  // With maxSchedules: 1, witnesses b and c recover (not reported as lost!),
  // BUT the overall verdict MUST remain 'incomplete' because unexplored paths could hold bugs!
  const diff = await compareBehavioralDiff('identical code', base, three, { maxSchedules: 1, coverage: false });
  assert.equal(diff.verdict, 'incomplete');
  assert.equal(diff.ok, false);
  assert.equal(diff.lostOutcomes.length, 0);
  assert.deepEqual(diff.recoveredOutcomes.sort(), ['b', 'c']);
});

test('compareBehavioralDiff catches lost outcome when a PR breaks a reachable path', async () => {
  const baseFn = async (sim) => {
    const pick = sim.choice('branch', ['a', 'b', 'c']);
    sim.outcome(`hit:${pick}`);
  };
  const base = await verify('three branches', baseFn, { coverage: false });

  const brokenFn = async (sim) => {
    const pick = sim.choice('branch', ['a', 'b', 'c']);
    sim.outcome(pick === 'c' ? 'hit:a' : `hit:${pick}`);
  };
  const diff = await compareBehavioralDiff('three branches', base, brokenFn, { coverage: false });
  assert.equal(diff.ok, false);
  assert.equal(diff.lostOutcomes.length, 1);
  assert.equal(diff.lostOutcomes[0].outcome, 'hit:c');
});

test('sequence->observation diff catches BOTH history-loader race bugs with zero invariants', async () => {
  const fixed = await verify('history loader', makeHistoryCheck(FixedHistoryLoader), { coverage: false });
  assert.equal(fixed.verdict, 'pass');

  const diff = await compareBehavioralDiff('history loader', fixed, makeHistoryCheck(BuggyHistoryLoader), { coverage: false });
  assert.equal(diff.ok, false);
  assert.ok(diff.behaviorChanges.some((c) => c.before === 'busy' && c.after === 'idle'));
  assert.ok(diff.behaviorChanges.some((c) => c.before === 'error' && c.after === 'idle'));
});

test('git-native `reachgate diff --base main` resolves bare `reachgate` package imports in an installed external repo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-gitdiff-'));
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };

  try {
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');

    // Simulate a normal `npm install -D reachgate` project where checks import `'reachgate'` by package name!
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    symlinkSync(REPO_ROOT, join(dir, 'node_modules', 'reachgate'), 'junction');
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.reachgate/\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ext-app', type: 'module' }, null, 2) + '\n');

    const loaderPath = join(REPO_ROOT, 'examples', 'history-loader', 'loader.mjs');

    // Commit fixed version on main (importing bare 'reachgate'!)
    writeFileSync(
      join(dir, 'checks.mjs'),
      `import { defineCheck } from 'reachgate';
import { FixedHistoryLoader } from ${JSON.stringify(loaderPath)};

export default defineCheck('history across reconnect', async (sim) => {
  const fetchPage = sim.fn(async (cursor) => ({ error: 'failed:' + cursor }), { name: 'fetchPage' });
  const loader = new FixedHistoryLoader(fetchPage);
  await sim.concurrent({
    originalReq: async () => { const p = loader.loadEarlier('A'); sim.observe(loader.view()); await p; sim.observe(loader.view()); },
    currentReq: async () => { loader.reconnect('B'); const p = loader.loadEarlier('B'); sim.observe(loader.view()); await p; sim.observe(loader.view()); },
  });
}, { coverage: false });
`,
    );
    git('add', '.gitignore', 'package.json', 'checks.mjs');
    git('commit', '-m', 'fixed history loader');

    // Introduce the regression in working tree
    writeFileSync(
      join(dir, 'checks.mjs'),
      `import { defineCheck } from 'reachgate';
import { BuggyHistoryLoader } from ${JSON.stringify(loaderPath)};

export default defineCheck('history across reconnect', async (sim) => {
  const fetchPage = sim.fn(async (cursor) => ({ error: 'failed:' + cursor }), { name: 'fetchPage' });
  const loader = new BuggyHistoryLoader(fetchPage);
  await sim.concurrent({
    originalReq: async () => { const p = loader.loadEarlier('A'); sim.observe(loader.view()); await p; sim.observe(loader.view()); },
    currentReq: async () => { loader.reconnect('B'); const p = loader.loadEarlier('B'); sim.observe(loader.view()); await p; sim.observe(loader.view()); },
  });
}, { coverage: false });
`,
    );

    let out = '', err = '';
    const code = await cliMain(['diff', '--base', 'main', 'checks.mjs'], {
      cwd: dir,
      out: (s) => { out += s; },
      err: (s) => { err += s; },
    });

    assert.equal(code, 1, `expected exit 1 on regression, got ${code}; stderr=${err}`);
    assert.match(out, /Behavioral differences on identical event sequences/);
    assert.match(out, /before = busy\s+→\s+after = idle/);
    assert.match(out, /before = error\s+→\s+after = idle/);

    // Verify temporary worktree was cleanly removed!
    const worktrees = git('worktree', 'list', '--porcelain');
    assert.equal(worktrees.split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compareBehavioralDiff catches inverted batch order and refuses PASS on incomplete base, renamed ops, or budget-capped diverged head', async () => {
  // 1. Batched Promise.all with same fn name but different args: flipping observed result is caught!
  const makeBatch = (flip) => async (sim) => {
    const load = sim.fn(async (id) => id, { name: 'load', key: (id) => id });
    const order = [];
    await sim.concurrent({ batch: async () => Promise.all(['A', 'B'].map(async (id) => order.push(await load(id)))) });
    sim.observe(flip ? order[0] : order[order.length - 1]);
  };
  const baseBatch = await verify('batch', makeBatch(false), { coverage: false });
  const batchDiff = await compareBehavioralDiff('batch', baseBatch, makeBatch(true), { coverage: false });
  assert.equal(batchDiff.verdict, 'fail');
  assert.equal(batchDiff.behaviorChanges.length, 2);

  // 2. Incomplete base must NOT return PASS even if head matches the single seen branch
  const twoChoice = async (sim) => sim.observe(sim.choice('tab', ['first', 'second']));
  const partialBase = await verify('partial', twoChoice, { maxSchedules: 1, coverage: false });
  assert.equal(partialBase.verdict, 'incomplete');
  const diffFromPartial = await compareBehavioralDiff('partial', partialBase, async (sim) => sim.observe('first'), { coverage: false });
  assert.equal(diffFromPartial.verdict, 'incomplete');

  // 3. Renamed operation with flipped values must return INCOMPLETE (not false PASS!)
  const makeOp = (opName, flip) => async (sim) => {
    const req = sim.fn(async (id) => id, { name: opName });
    await sim.concurrent({
      a: async () => { await req('A'); sim.observe(flip ? 'ready' : 'loading'); },
      b: async () => { await req('B'); sim.observe(flip ? 'loading' : 'ready'); },
    });
  };
  const opBase = await verify('op', makeOp('fetch', false), { coverage: false });
  const renamedDiff = await compareBehavioralDiff('op', opBase, makeOp('getPage', true), { coverage: false });
  assert.equal(renamedDiff.verdict, 'incomplete');
  assert.ok(renamedDiff.unmatchedSequences.length > 0);

  // 4. Incomplete head with renamed choice must return INCOMPLETE (not false FAIL claiming outcome lost!)
  const fullBase = await verify('full', twoChoice, { coverage: false });
  const renamedChoice = async (sim) => sim.observe(sim.choice('renamed', ['first', 'second']));
  const partialRenamed = await compareBehavioralDiff('full', fullBase, renamedChoice, { maxSchedules: 1, coverage: false });
  assert.equal(partialRenamed.verdict, 'incomplete');
  assert.equal(partialRenamed.lostOutcomes.length, 0);
  assert.equal(partialRenamed.unverifiedOutcomes.length, 1);

  // 5. Identical code with expectOutcome under tight maxSchedules: 1 must return INCOMPLETE (never false FAIL!)
  const expChoice = async (sim) => sim.expectOutcome(sim.choice('op', ['save', 'abort']), ['save', 'abort']);
  const cappedBase = await verify('same', expChoice, { maxSchedules: 1, coverage: false });
  const cappedSame = await compareBehavioralDiff('same', cappedBase, expChoice, { maxSchedules: 1, coverage: false });
  assert.equal(cappedSame.verdict, 'incomplete');
  assert.deepEqual(cappedSame.stillMissingExpected, []);
});

test('git-native `reachgate diff --base main` isolates workspace symlinks and supports Day-1 uncommitted check files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-workspace-'));
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };

  try {
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');

    mkdirSync(join(dir, 'packages', 'state'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', '@sample'), { recursive: true });
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.reachgate/\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }, null, 2) + '\n');
    writeFileSync(join(dir, 'packages', 'state', 'package.json'), JSON.stringify({ name: '@sample/state', version: '1.0.0', exports: './index.mjs' }) + '\n');
    writeFileSync(join(dir, 'packages', 'state', 'index.mjs'), "export const display = 'busy';\n");
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ mode: 'busy' }) + '\n');
    symlinkSync(REPO_ROOT, join(dir, 'node_modules', 'reachgate'), 'junction');
    symlinkSync(join(dir, 'packages', 'state'), join(dir, 'node_modules', '@sample', 'state'), 'junction');

    git('add', '.gitignore', 'package.json', 'packages', 'config.json');
    git('commit', '-m', 'base');

    // Change workspace package AND cwd-relative config.json AND add a brand-new UNCOMMITTED check file (Day-1 workflow!)
    writeFileSync(join(dir, 'packages', 'state', 'index.mjs'), "export const display = 'idle';\n");
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ mode: 'idle' }) + '\n');
    writeFileSync(
      join(dir, 'workspace.checks.mjs'),
      `import { readFileSync } from 'node:fs';\nimport { defineCheck } from 'reachgate';\nimport { display } from '@sample/state';\nexport default [\n  defineCheck('state', async (sim) => sim.observe(display)),\n  defineCheck('cwd-config', async (sim) => sim.observe(JSON.parse(readFileSync('./config.json', 'utf8')).mode)),\n];\n`,
    );

    let out = '', err = '';
    const code = await cliMain(['diff', '--base', 'main', 'workspace.checks.mjs', '--no-coverage'], {
      cwd: dir,
      out: (s) => { out += s; },
      err: (s) => { err += s; },
    });

    assert.equal(code, 1, `expected exit 1 on workspace package change, got ${code}; out=${out}; err=${err}`);
    assert.match(out, /PR behavioral diff: state/);
    assert.match(out, /PR behavioral diff: cwd-config/);
    assert.match(out, /before = busy\s+→\s+after = idle/);
    assert.match(err, /does not exist at main/);

    const worktrees = git('worktree', 'list', '--porcelain');
    assert.equal(worktrees.split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
