import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { verify, compareBehavioralDiff } from '../src/index.mjs';
import { main as cliMain } from '../src/cli.mjs';
import { makeHistoryCheck } from '../examples/history-loader/checks.mjs';
import { BuggyHistoryLoader, FixedHistoryLoader } from '../examples/history-loader/loader.mjs';

const REPO_ROOT = resolve(new URL('..', import.meta.url).pathname);

test('compareBehavioralDiff passes identical code even with expectOutcome + tight maxSchedules: 1', async () => {
  const three = async (sim) => sim.expectOutcome(sim.choice('state', ['a', 'b', 'c']), ['a', 'b', 'c']);
  const base = await verify('identical code', three, { coverage: false });
  assert.equal(base.verdict, 'pass');

  const diff = await compareBehavioralDiff('identical code', base, three, { maxSchedules: 1, coverage: false });
  assert.equal(diff.ok, true);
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

test('git-native `reachgate diff --base main` detects behavioral regressions in a real git repo and cleans up worktree', async () => {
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

    const indexPath = join(REPO_ROOT, 'src', 'index.mjs');
    const loaderPath = join(REPO_ROOT, 'examples', 'history-loader', 'loader.mjs');

    // Commit fixed version on main
    writeFileSync(
      join(dir, 'checks.mjs'),
      `import { defineCheck } from ${JSON.stringify(indexPath)};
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
    git('add', 'checks.mjs');
    git('commit', '-m', 'fixed history loader');

    // Introduce the regression in working tree
    writeFileSync(
      join(dir, 'checks.mjs'),
      `import { defineCheck } from ${JSON.stringify(indexPath)};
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
