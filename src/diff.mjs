// Behavioral diffing across revisions:
//   1. compareBehavioralDiff(name, baseResult, headFn, opts) — replays base's saved semantic schedules
//      before blaming any lost outcome, and compares sequence->observation pairs (catching subtle
//      regressions even when no bug-specific assertion was written).
//   2. diffGit({ baseRef, file, cwd, options }) — runs the suite at <baseRef> in a clean temporary
//      git worktree and compares against the current working tree (no committed baseline file needed).
import { mkdtempSync, rmSync, existsSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { exploreSchedules, replaySchedule } from './explore.mjs';
import { formatDiff } from './report.mjs';

export const SNAPSHOT_FORMAT = 2;

/**
 * Compare a `base` verification result (e.g. from `main`) against `headFn` (e.g. from a PR).
 */
export async function compareBehavioralDiff(name, baseResult, headFn, options = {}) {
  const head = await exploreSchedules(headFn, { ...options, checkMissingOutcomes: false });
  const headResult = { name, replayed: false, diverged: false, ...head };

  const lostOutcomes = [];
  const recoveredOutcomes = [];
  const addedOutcomes = [];
  const behaviorChanges = [];

  // 1. Outcome reachability (replay base's winning schedule before blaming!)
  for (const [outcome, baseSchedule] of Object.entries(baseResult.outcomes ?? {})) {
    if (outcome in headResult.outcomes) continue;
    const r = await replaySchedule(headFn, baseSchedule, options);
    if (r.ok && !r.diverged && r.outcomes.includes(outcome)) {
      recoveredOutcomes.push(outcome);
      continue;
    }
    lostOutcomes.push({
      outcome,
      baseSchedule,
      diverged: r.diverged,
      replayError: r.ok ? null : String(r.error?.message ?? r.error),
      replayOutcomes: r.outcomes,
      replayTrace: r.trace,
    });
  }

  for (const outcome of Object.keys(headResult.outcomes)) {
    if (!(outcome in (baseResult.outcomes ?? {}))) addedOutcomes.push(outcome);
  }

  // 2. Sequence -> observation equivalence (catches subtle behavioral regressions without invariants!)
  const baseSeqObs = baseResult.sequenceObservations ?? {};
  const headSeqObs = headResult.sequenceObservations ?? {};
  for (const [seqKey, baseEntry] of Object.entries(baseSeqObs)) {
    let headValues = headSeqObs[seqKey]?.values ?? null;
    if (!headValues) {
      const r = await replaySchedule(headFn, baseEntry.schedule, options);
      if (r.ok && !r.diverged && r.observations.has(seqKey)) {
        headValues = [r.observations.get(seqKey)];
      }
    }
    if (!headValues) continue;
    const beforeStr = baseEntry.values.join(' | ');
    const afterStr = headValues.join(' | ');
    if (beforeStr !== afterStr) {
      behaviorChanges.push({
        sequence: seqKey || '(initial)',
        before: beforeStr,
        after: afterStr,
        schedule: baseEntry.schedule,
      });
    }
  }

  const stillMissingExpected = (headResult.expectedOutcomes ?? []).filter(
    (o) => !(o in headResult.outcomes) && !recoveredOutcomes.includes(o),
  );

  const hasFailure = Boolean(headResult.failure) || lostOutcomes.length > 0 || behaviorChanges.length > 0 || stillMissingExpected.length > 0;
  // Never erase an incomplete search verdict just because a saved witness recovered:
  // confirmed violation -> FAIL; incomplete head search -> INCOMPLETE; clean completion -> PASS.
  const verdict = hasFailure ? 'fail' : headResult.verdict === 'incomplete' ? 'incomplete' : 'pass';

  const diff = {
    name,
    ok: verdict === 'pass',
    verdict,
    head: headResult,
    lostOutcomes,
    recoveredOutcomes,
    addedOutcomes,
    behaviorChanges,
    stillMissingExpected,
  };
  return { ...diff, text: formatDiff(name, diff) };
}

/**
 * Git-native PR behavioral diff: checks out `baseRef` into a clean temporary worktree,
 * runs `loadChecks` on `baseRef` to capture base outcomes & sequence observations,
 * then compares against the current working tree's checks.
 */
export async function diffGit({ baseRef = 'HEAD', file, cwd = process.cwd(), loadChecks, options = {} }) {
  const rootRes = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  if (rootRes.status !== 0) {
    throw new Error(`git rev-parse failed (not inside a git repository?): ${(rootRes.stderr ?? '').trim()}`);
  }
  const repoRoot = rootRes.stdout.trim();
  const absFile = resolve(cwd, file);
  const relFile = relative(repoRoot, absFile);
  if (relFile.startsWith('..')) {
    throw new Error(`target file ${file} is outside the git repository ${repoRoot}`);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'reachgate-base-'));
  const addRes = spawnSync('git', ['worktree', 'add', '--detach', tmpDir, baseRef], { cwd: repoRoot, encoding: 'utf8' });
  if (addRes.status !== 0) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`could not create git worktree for "${baseRef}": ${(addRes.stderr ?? '').trim()}`);
  }

  // Link the repository's node_modules into the temporary worktree so bare package imports
  // (including `import ... from 'reachgate'` and project dependencies) resolve cleanly.
  const repoNodeModules = join(repoRoot, 'node_modules');
  const tmpNodeModules = join(tmpDir, 'node_modules');
  let linkedNodeModules = false;
  const warnings = [];
  if (existsSync(repoNodeModules) && !existsSync(tmpNodeModules)) {
    symlinkSync(repoNodeModules, tmpNodeModules, 'junction');
    linkedNodeModules = true;
    const depDiff = spawnSync('git', ['diff', '--name-only', baseRef, '--', 'package.json', 'package-lock.json'], { cwd: repoRoot, encoding: 'utf8' });
    if (depDiff.status === 0 && depDiff.stdout.trim()) {
      warnings.push(`dependencies may differ from ${baseRef} (${depDiff.stdout.trim().split('\n').join(', ')} changed); using working tree node_modules`);
    }
  }

  try {
    const baseFile = join(tmpDir, relFile);
    const baseChecks = await loadChecks(baseFile, tmpDir);
    const headChecks = await loadChecks(absFile, cwd);

    const baseByName = new Map(baseChecks.map((c) => [c.name, c]));
    const diffs = [];

    for (const headCheck of headChecks) {
      const baseCheck = baseByName.get(headCheck.name);
      if (!baseCheck) {
        const r = await exploreSchedules(headCheck.fn, { ...options, ...headCheck.options });
        diffs.push({
          name: headCheck.name,
          isNew: true,
          ok: r.ok,
          verdict: r.verdict,
          head: { name: headCheck.name, ...r },
          lostOutcomes: [],
          recoveredOutcomes: [],
          addedOutcomes: Object.keys(r.outcomes),
          behaviorChanges: [],
          stillMissingExpected: r.missingOutcomes,
        });
        continue;
      }
      const baseResult = await exploreSchedules(baseCheck.fn, { ...options, ...baseCheck.options, coverage: false });
      const d = await compareBehavioralDiff(headCheck.name, baseResult, headCheck.fn, { ...options, ...headCheck.options });
      diffs.push({ ...d, isNew: false });
    }

    const removedChecks = baseChecks.filter((b) => !headChecks.some((h) => h.name === b.name)).map((b) => b.name);
    const anyFail = diffs.some((d) => d.verdict === 'fail');
    const anyIncomplete = diffs.some((d) => d.verdict === 'incomplete');
    const verdict = anyFail ? 'fail' : anyIncomplete ? 'incomplete' : 'pass';

    return {
      reachgate: SNAPSHOT_FORMAT,
      baseRef,
      file: relFile,
      verdict,
      ok: verdict === 'pass',
      diffs,
      removedChecks,
      warnings,
    };
  } finally {
    if (linkedNodeModules && existsSync(tmpNodeModules)) {
      try { unlinkSync(tmpNodeModules); } catch { /* ignore */ }
    }
    spawnSync('git', ['worktree', 'remove', '--force', tmpDir], { cwd: repoRoot, encoding: 'utf8' });
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
