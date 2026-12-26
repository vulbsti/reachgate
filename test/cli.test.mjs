import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { main as cliMain } from '../src/cli.mjs';

const REPO_ROOT = resolve(new URL('..', import.meta.url).pathname);

async function runCli(argv, cwd = REPO_ROOT) {
  let out = '', err = '';
  const code = await cliMain(argv, {
    cwd,
    out: (s) => { out += s; },
    err: (s) => { err += s; },
  });
  return { code, out, err };
}

test('CLI exit codes: 0 pass, 1 fail, 2 usage, 3 incomplete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-cli-'));
  try {
    const outFlag = ['--out', join(dir, 'out')];

    // 0: pass
    const pass = await runCli(['run', 'examples/agent-orchestrator/checks.mjs#fixed', '--no-coverage', ...outFlag]);
    assert.equal(pass.code, 0);
    assert.match(pass.out, /^PASS/);
    assert.ok(existsSync(join(dir, 'out', 'report.json')));
    assert.ok(existsSync(join(dir, 'out', 'report.md')));

    // 1: fail + replay file + trace.html written
    const fail = await runCli(['run', 'examples/checkout-race/checks.mjs', '--no-coverage', ...outFlag]);
    assert.equal(fail.code, 1);
    assert.match(fail.out, /^FAIL/);
    assert.ok(existsSync(join(dir, 'out', 'trace.html')));
    const report = JSON.parse(readFileSync(join(dir, 'out', 'report.json'), 'utf8'));
    assert.equal(report.exitCode, 1);
    assert.ok(report.results[0].replayFile);

    // replay on buggy exits 0 (reproduced)
    const replayFile = resolve(REPO_ROOT, report.results[0].replayFile);
    const rep = await runCli(['replay', 'examples/checkout-race/checks.mjs', replayFile]);
    assert.equal(rep.code, 0);
    assert.match(rep.out, /REPRODUCED/);

    // replay on refactored fixed code exits 3 (diverged)
    const repDiv = await runCli(['replay', 'examples/checkout-race/checks.mjs#fixed', replayFile]);
    assert.equal(repDiv.code, 3);
    assert.match(repDiv.out, /Replay diverged/);

    // export-test writes an executable replay test by default and a failing scaffold with --standalone
    const exportedPath = join(dir, 'exported.test.mjs');
    const exp = await runCli(['export-test', replayFile, '--format', 'vitest', '--out', exportedPath]);
    assert.equal(exp.code, 0);
    const exportedCode = readFileSync(exportedPath, 'utf8');
    assert.match(exportedCode, /from 'vitest'/);
    assert.match(exportedCode, /assertVerified/);

    const scaffoldPath = join(dir, 'scaffold.test.mjs');
    const expScaffold = await runCli(['export-test', replayFile, '--standalone', '--out', scaffoldPath]);
    assert.equal(expScaffold.code, 0);
    assert.match(readFileSync(scaffoldPath, 'utf8'), /assert\.fail/);

    // 2: usage error
    const usage = await runCli(['--unknown-flag']);
    assert.equal(usage.code, 2);

    // 3: incomplete (hit --max-schedules 1)
    const inc = await runCli(['run', 'examples/agent-orchestrator/checks.mjs#fixed', '--max-schedules', '1', '--no-coverage', ...outFlag]);
    assert.equal(inc.code, 3);
    assert.match(inc.out, /^INCOMPLETE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI init scaffolds starter checks and config (JS and --ts)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-init-'));
  try {
    const r = await runCli(['init'], dir);
    assert.equal(r.code, 0);
    assert.ok(existsSync(join(dir, 'reachgate.checks.mjs')));
    assert.ok(existsSync(join(dir, 'reachgate.config.json')));

    // Patch package import to local src/index.mjs and run the starter check — it should catch the seeded race!
    const starter = readFileSync(join(dir, 'reachgate.checks.mjs'), 'utf8')
      .replace("'reachgate'", JSON.stringify(join(REPO_ROOT, 'src', 'index.mjs')));
    writeFileSync(join(dir, 'reachgate.checks.mjs'), starter);

    const run = await runCli(['run', '--no-coverage'], dir);
    assert.equal(run.code, 1);
    assert.match(run.out, /Overdraft/);

    // --ts scaffolds .ts starter
    const rTs = await runCli(['init', '--ts', '--force'], dir);
    assert.equal(rTs.code, 0);
    assert.ok(existsSync(join(dir, 'reachgate.checks.ts')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI setup integrates skill and idempotent AGENTS.md/CLAUDE.md without dropping toy files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-setup-'));
  try {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'my-app', devDependencies: { vitest: '^2.0.0', typescript: '^5.0.0' }, scripts: { test: 'vitest run' } }, null, 2) + '\n',
    );
    writeFileSync(join(dir, 'CLAUDE.md'), '# Existing instructions\n');
    const manifest = readFileSync(join(dir, 'package.json'), 'utf8');

    const r1 = await runCli(['setup'], dir);
    assert.equal(r1.code, 0);
    assert.match(r1.out, /Detected: vitest \(TypeScript\)/);
    assert.ok(existsSync(join(dir, '.agents', 'skills', 'reachgate', 'SKILL.md')));
    assert.ok(existsSync(join(dir, '.agents', 'skills', 'reachgate', 'PATTERNS.md')));
    assert.equal(existsSync(join(dir, 'reachgate.checks.mjs')), false, 'setup must not create toy demo files');
    const claude1 = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.match(claude1, /Reachgate is installed in the test package/);
    assert.match(claude1, /reachgate\/vitest/);
    assert.match(claude1, /# Existing instructions/);

    // Re-running setup is idempotent (does not duplicate the managed section)
    const r2 = await runCli(['setup'], dir);
    assert.equal(r2.code, 0);
    const claude2 = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.equal(claude2, claude1);
    assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), manifest);
    assert.equal(existsSync(join(dir, 'node_modules')), false);
    assert.equal(existsSync(join(dir, 'package-lock.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --json isolates stdout from application console.log so output stays valid JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-json-'));
  try {
    const file = join(dir, 'noisy.checks.mjs');
    writeFileSync(
      file,
      `export default async function noisy(sim) {\n  console.log('NOISY APP LOG THAT WOULD BREAK JSON');\n  const x = sim.choice('x', ['a', 'b']);\n  sim.outcome(x);\n}\n`,
    );
    const r = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'reachgate.mjs'), 'run', file, '--json', '--no-coverage', '--out', join(dir, 'out')],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(r.status, 0, `stderr=${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.verdict, 'pass');
    assert.deepEqual(parsed.results[0].varied, ['choice']);
    assert.match(r.stderr, /NOISY APP LOG/);

    // Delayed timer console.log must also NOT corrupt stdout JSON after main() completes
    const delayed = join(dir, 'delayed.checks.mjs');
    writeFileSync(delayed, `export default async function delayed(sim) { setTimeout(() => console.log('LATE TELEMETRY'), 30); sim.observe('done'); }\n`);
    const rDelayed = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'reachgate.mjs'), 'run', delayed, '--json', '--no-coverage', '--out', join(dir, 'out2')],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(rDelayed.status, 0, `stderr=${rDelayed.stderr}`);
    assert.equal(JSON.parse(rDelayed.stdout).verdict, 'pass');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI replay rejects renamed checks (no silent checks[0] fallback) and flags different failure errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-replay-strict-'));
  try {
    const suitePath = join(dir, 'suite.mjs');
    writeFileSync(
      suitePath,
      `export default {\n  other: async (sim) => { sim.choice('tab', ['a', 'b']); },\n  failing: async (sim) => { if (sim.choice('tab', ['a', 'b']) === 'b') throw new Error('lost update'); },\n};\n`,
    );
    const run = await runCli(['run', suitePath, '--no-coverage', '--out', join(dir, 'out')], dir);
    assert.equal(run.code, 1);
    const replayFile = join(dir, 'out', 'replays', 'failing.json');
    const replayData = JSON.parse(readFileSync(replayFile, 'utf8'));

    // Portable replay token carries check name and targets the 2nd check ('failing'), NOT checks[0] ('other')!
    const tokenReplay = await runCli(['replay', suitePath, replayData.replayToken], dir);
    assert.equal(tokenReplay.code, 0);
    assert.match(tokenReplay.out, /REPRODUCED: failing/);

    // Rename 'failing' -> 'renamed': replay MUST NOT fall back to 'other' (checks[0])!
    writeFileSync(
      suitePath,
      `export default {\n  other: async (sim) => { sim.choice('tab', ['a', 'b']); },\n  renamed: async (sim) => { if (sim.choice('tab', ['a', 'b']) === 'b') throw new Error('lost update'); },\n};\n`,
    );
    const renamedReplay = await runCli(['replay', replayFile], dir);
    assert.equal(renamedReplay.code, 3);
    assert.match(renamedReplay.err, /not found/);

    // Different error at the exact same decision point must NOT claim REPRODUCED (exit 3 + consistent --json)
    writeFileSync(
      suitePath,
      `export default {\n  failing: async (sim) => { if (sim.choice('tab', ['a', 'b']) === 'b') throw new Error('unrelated crash'); },\n};\n`,
    );
    const mismatchReplay = await runCli(['replay', replayFile], dir);
    assert.equal(mismatchReplay.code, 3);
    assert.match(mismatchReplay.out, /DIFFERENT FAILURE/);

    const mismatchJson = await runCli(['replay', replayFile, '--json'], dir);
    assert.equal(mismatchJson.code, 3);
    const parsedMismatch = JSON.parse(mismatchJson.out);
    assert.equal(parsedMismatch.verdict, 'incomplete');
    assert.equal(parsedMismatch.failure.reproducible, false);
    assert.deepEqual(parsedMismatch.errorMismatch, { expected: 'lost update', actual: 'unrelated crash' });

    // Background unhandled rejection via CLI exits 1 with verdict 'fail' (never hidden as PASS exit 0)
    const bgFile = join(dir, 'bg.checks.mjs');
    writeFileSync(bgFile, `export default async function bg(sim) { const save = sim.fn(async () => { throw new Error('save failed'); }); void save(); sim.outcome('done'); }\n`);
    const bgRun = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'reachgate.mjs'), 'run', bgFile, '--json', '--no-coverage', '--out', join(dir, 'out-bg')],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(bgRun.status, 1, `stderr=${bgRun.stderr}`);
    assert.equal(JSON.parse(bgRun.stdout).verdict, 'fail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
