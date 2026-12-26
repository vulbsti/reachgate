// Test runners may fork workers. Each assertion gets a temporary file only
// when explicitly launched by "reachgate report". Never read a previous run.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatVariations } from './report.mjs';

function checkLocation(registration) {
  const caller = {};
  Error.captureStackTrace(caller, registration);
  const match = caller.stack?.split('\n')[1]?.match(/(file:\/\/.*?|[A-Za-z]:[\\/].*?|\/.*?):(\d+):\d+\)?$/);
  if (!match) return;
  const path = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1];
  return path + ':' + match[2];
}

// Register before the runner executes the test. A filter, skipped suite or crashed
// worker leaves a visible gap, even when another check completes successfully.
export function registerCheck(name, options, origin) {
  const dir = process.env.REACHGATE_REPORT_DIR;
  if (!dir) return null;
  const source = typeof origin === 'string' ? origin : checkLocation(origin);
  const pending = { name, source, assumptions: options.assumptions ?? [], gaps: options.gaps ?? [] };
  const file = join(dir, randomUUID() + '.json');
  writeFileSync(file, JSON.stringify({
    ...pending, verdict: 'incomplete', schedulesRun: 0, reasons: ['Registered but did not finish. Check skips and filters.'],
  }), { flag: 'wx' });
  let completed = false;
  return result => {
    const { verdict, schedulesRun, maxPreemptions, maxFaultsPerRun, incompleteReasons, replayed, failure } = result;
    const replayOnly = replayed && verdict === 'pass';
    const problem = verdict === 'fail' && (failure
      ? String(failure.error?.message ?? failure.error).trim().split('\n')[0]
      : 'Expected outcome never reached — ' + result.missingOutcomes.join(', '));
    // A runner retry should not erase an earlier failure.
    writeFileSync(completed ? join(dir, randomUUID() + '.json') : file, JSON.stringify({
      ...pending, schedulesRun, varied: result.varied, maxPreemptions, maxFaultsPerRun,
      verdict: replayOnly ? 'incomplete' : verdict, problem: problem || undefined,
      reasons: replayOnly ? ['Single replay only. Run the full check.'] : incompleteReasons,
    }));
    completed = true;
  };
}

export function runBehaviorReport(command, cwd, quiet, singleRun) {
  const dir = mkdtempSync(join(tmpdir(), 'reachgate-report-'));
  try {
    const env = { ...process.env, REACHGATE_REPORT_DIR: dir };
    // Vitest and react-scripts can otherwise stay in watch mode in a terminal.
    if (singleRun) env.CI ??= 'true';
    const runner = spawnSync(command[0], command.slice(1), {
      cwd, env,
      stdio: quiet ? 'ignore' : ['inherit', 2, 2],
    });
    if (runner.error) throw runner.error;
    const checks = readdirSync(dir).map(file => {
      const row = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (row.source) row.source = relative(cwd, row.source);
      return row;
    }).sort((a, b) => a.name.localeCompare(b.name));
    const incomplete = !checks.length || checks.some(c => c.verdict === 'incomplete' || c.gaps.length);
    const verdict = checks.some(c => c.verdict === 'fail') ? 'fail'
      : incomplete ? 'incomplete' : runner.status !== 0 ? 'fail' : 'pass';
    return { verdict, runnerExitCode: runner.status, checks };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function formatBehaviorReport({ verdict, checks, runnerExitCode }) {
  const lines = [`${verdict.toUpperCase()}  Reachgate checks in this run`];
  if (!checks.length) {
    lines.push('  No checks observed. Only checks run through Reachgate appear here.');
    if (runnerExitCode === 0) lines.push('  The test command succeeded. Ordinary tests may have run.');
  }
  for (const c of checks) {
    lines.push('', `  ${c.verdict.toUpperCase()}  ${c.name}`);
    if (c.source) lines.push(`    ${c.source}`);
    if (c.problem) lines.push('    ' + c.problem);
    if (c.schedulesRun) lines.push(`    Combinations tried ${c.schedulesRun} · task switch limit ${c.maxPreemptions} · fault limit ${c.maxFaultsPerRun}`);
    if (c.varied) lines.push('    ' + formatVariations(c.varied));
    for (const reason of c.reasons) lines.push('    Incomplete — ' + reason);
    for (const assumption of c.assumptions) lines.push('    Assumes — ' + assumption);
    for (const gap of c.gaps) lines.push('    Unverified — ' + gap);
  }
  if (runnerExitCode !== 0) lines.push('', `Test command ${runnerExitCode === null ? 'was interrupted' : 'exited with ' + runnerExitCode}. Run without --quiet for details.`);
  lines.push('', 'Scope is limited to the checks above. Unloaded files and ordinary tests are outside this report.');
  return lines.join('\n');
}
