// Behavioral diffing across revisions:
//   1. compareBehavioralDiff(name, baseResult, headFn, opts) — replays base's saved semantic schedules
//      before blaming any lost outcome, and compares sequence->observation pairs (catching subtle
//      regressions even when no bug-specific assertion was written).
//   2. diffGit({ baseRef, file, cwd, options }) — runs the suite at <baseRef> in a clean temporary
//      git worktree (with workspace-safe node_modules isolation) and compares against the working tree.
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  existsSync,
  symlinkSync,
  unlinkSync,
  readdirSync,
  lstatSync,
  realpathSync,
  copyFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative, dirname, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { exploreSchedules, replaySchedule } from './explore.mjs';
import { formatDiff } from './report.mjs';

export const SNAPSHOT_FORMAT = 2;

function isInsideDir(child, parent) {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep);
}

async function withCwd(targetDir, fn) {
  const prev = process.cwd();
  if (prev === targetDir) return fn();
  process.chdir(targetDir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

/**
 * Link `repoRoot/node_modules` into `tmpDir/node_modules` without leaking workspace packages
 * from the working tree into the base worktree.
 * - Non-workspace repos: single fast symlink to `repoRoot/node_modules`.
 * - Workspace monorepos (npm/pnpm/yarn/bun): builds a lightweight `tmpDir/node_modules` dir where
 *   external deps link to `repoRoot/node_modules/<pkg>` and workspace symlinks pointing inside
 *   `repoRoot` are rewritten to `tmpDir/<relPath>` (or omitted if absent at `baseRef`).
 */
function linkBaseNodeModules(repoRoot, tmpDir, warnings) {
  const repoNM = join(repoRoot, 'node_modules');
  const tmpNM = join(tmpDir, 'node_modules');
  if (!existsSync(repoNM) || existsSync(tmpNM)) return false;

  const realRoot = realpathSync(repoRoot);
  const realNM = realpathSync(repoNM);

  const classifyEntry = (fullPath) => {
    let st;
    try { st = lstatSync(fullPath); } catch { return { isWorkspace: false, relTarget: null }; }
    if (!st.isSymbolicLink()) return { isWorkspace: false, relTarget: null };
    let target;
    try { target = realpathSync(fullPath); } catch { return { isWorkspace: false, relTarget: null }; }
    if (isInsideDir(target, realRoot) && !isInsideDir(target, realNM) && target !== realNM) {
      return { isWorkspace: true, relTarget: relative(realRoot, target) };
    }
    return { isWorkspace: false, relTarget: null };
  };

  const entries = readdirSync(repoNM);
  const scopedWorkspace = new Map(); // '@scope' -> Array<{ pkg, fullPath, isWorkspace, relTarget }>
  let hasWorkspaceLink = false;

  for (const entry of entries) {
    const full = join(repoNM, entry);
    if (entry.startsWith('@')) {
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        const pkgs = readdirSync(full).map((pkg) => {
          const pkgPath = join(full, pkg);
          return { pkg, fullPath: pkgPath, ...classifyEntry(pkgPath) };
        });
        if (pkgs.some((p) => p.isWorkspace)) {
          hasWorkspaceLink = true;
          scopedWorkspace.set(entry, pkgs);
        }
      }
      continue;
    }
    if (classifyEntry(full).isWorkspace) hasWorkspaceLink = true;
  }

  // Fast path: ordinary repo with no workspace symlinks into repoRoot
  if (!hasWorkspaceLink) {
    symlinkSync(repoNM, tmpNM, 'junction');
    return true;
  }

  // Monorepo path: isolate workspace packages to tmpDir
  mkdirSync(tmpNM, { recursive: true });
  for (const entry of entries) {
    const full = join(repoNM, entry);
    const dest = join(tmpNM, entry);
    if (scopedWorkspace.has(entry)) {
      mkdirSync(dest, { recursive: true });
      for (const p of scopedWorkspace.get(entry)) {
        const pkgDest = join(dest, p.pkg);
        if (p.isWorkspace) {
          const baseTarget = join(tmpDir, p.relTarget);
          if (existsSync(baseTarget)) {
            symlinkSync(baseTarget, pkgDest, 'junction');
          } else {
            warnings.push(`workspace package "${entry}/${p.pkg}" (${p.relTarget}) does not exist at base ref`);
          }
        } else {
          symlinkSync(p.fullPath, pkgDest, 'junction');
        }
      }
      continue;
    }
    const info = classifyEntry(full);
    if (info.isWorkspace) {
      const baseTarget = join(tmpDir, info.relTarget);
      if (existsSync(baseTarget)) {
        symlinkSync(baseTarget, dest, 'junction');
      } else {
        warnings.push(`workspace package "${entry}" (${info.relTarget}) does not exist at base ref`);
      }
    } else {
      symlinkSync(full, dest, 'junction');
    }
  }
  return true;
}

function unlinkBaseNodeModules(tmpDir) {
  const tmpNM = join(tmpDir, 'node_modules');
  try {
    const st = lstatSync(tmpNM);
    if (st.isSymbolicLink()) unlinkSync(tmpNM);
    else rmSync(tmpNM, { recursive: true, force: true });
  } catch { /* ignore */ }
}

/**
 * Compare a `base` verification result (e.g. from `main`) against `headFn` (e.g. from a PR).
 */
export async function compareBehavioralDiff(name, baseResult, headFn, options = {}) {
  const head = await exploreSchedules(headFn, { ...options, checkMissingOutcomes: false });
  const headResult = { name, replayed: false, diverged: false, ...head };

  const lostOutcomes = [];
  const unverifiedOutcomes = [];
  const recoveredOutcomes = [];
  const addedOutcomes = [];
  const behaviorChanges = [];
  const unmatchedSequences = [];

  // 1. Outcome reachability (replay base's winning schedule before blaming!)
  for (const [outcome, baseSchedule] of Object.entries(baseResult.outcomes ?? {})) {
    if (outcome in headResult.outcomes) continue;
    const r = await replaySchedule(headFn, baseSchedule, options);
    if (r.ok && !r.diverged && r.outcomes.includes(outcome)) {
      recoveredOutcomes.push(outcome);
      continue;
    }
    // If head hit a budget cap AND base's witness diverged, we did not prove the outcome is lost
    if (headResult.verdict === 'incomplete' && r.diverged) {
      unverifiedOutcomes.push({
        outcome,
        replayError: String(r.error?.message ?? r.error),
      });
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
    if (!headValues) {
      unmatchedSequences.push({
        sequence: seqKey || '(initial)',
        before: baseEntry.values.join(' | '),
      });
      continue;
    }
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

  const stillMissingExpected = headResult.verdict === 'incomplete'
    ? []
    : (headResult.expectedOutcomes ?? []).filter(
        (o) => !(o in headResult.outcomes) && !recoveredOutcomes.includes(o),
      );

  const incompleteReasons = [];
  if (baseResult?.verdict === 'incomplete') {
    const baseDetail = (baseResult.incompleteReasons ?? []).join('; ') || 'base exploration did not finish';
    incompleteReasons.push(`base check was incomplete (${baseDetail})`);
  }
  for (const reason of headResult.incompleteReasons ?? []) {
    incompleteReasons.push(reason);
  }
  if (unverifiedOutcomes.length > 0) {
    incompleteReasons.push(
      `could not verify outcome(s) [${unverifiedOutcomes.map((u) => u.outcome).join(', ')}] because head search was incomplete and base's schedule diverged`,
    );
  }
  if (unmatchedSequences.length > 0) {
    const sample = unmatchedSequences.slice(0, 3).map((u) => u.sequence).join(', ');
    const more = unmatchedSequences.length > 3 ? ` (+${unmatchedSequences.length - 3} more)` : '';
    incompleteReasons.push(
      `${unmatchedSequences.length} base event sequence(s) could not be matched on head (operation names or control flow changed): ${sample}${more}`,
    );
  }

  const confirmedHeadFailure = Boolean(headResult.failure && headResult.failure.reproducible !== false);
  const hasFailure = confirmedHeadFailure || lostOutcomes.length > 0 || behaviorChanges.length > 0 || stillMissingExpected.length > 0;
  // Confirmed violation -> FAIL; any base/head/matching gap -> INCOMPLETE; clean completion -> PASS.
  const verdict = hasFailure ? 'fail' : incompleteReasons.length > 0 ? 'incomplete' : 'pass';

  const diff = {
    name,
    ok: verdict === 'pass',
    verdict,
    head: headResult,
    incompleteReasons,
    lostOutcomes,
    unverifiedOutcomes,
    recoveredOutcomes,
    addedOutcomes,
    behaviorChanges,
    unmatchedSequences,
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
  const [filePathPart, exportName] = file.split('#');
  const absDiskFile = resolve(cwd, filePathPart);
  const absFile = exportName ? `${absDiskFile}#${exportName}` : absDiskFile;
  const relDiskFile = relative(repoRoot, absDiskFile);
  const relFile = exportName ? `${relDiskFile}#${exportName}` : relDiskFile;
  if (relDiskFile.startsWith('..')) {
    throw new Error(`target file ${file} is outside the git repository ${repoRoot}`);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'reachgate-base-'));
  const addRes = spawnSync('git', ['worktree', 'add', '--detach', tmpDir, baseRef], { cwd: repoRoot, encoding: 'utf8' });
  if (addRes.status !== 0) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`could not create git worktree for "${baseRef}": ${(addRes.stderr ?? '').trim()}`);
  }

  const warnings = [];
  const linkedNodeModules = linkBaseNodeModules(repoRoot, tmpDir, warnings);
  if (linkedNodeModules) {
    const depDiff = spawnSync('git', ['diff', '--name-only', baseRef, '--', 'package.json', 'package-lock.json'], { cwd: repoRoot, encoding: 'utf8' });
    if (depDiff.status === 0 && depDiff.stdout.trim()) {
      warnings.push(`dependencies may differ from ${baseRef} (${depDiff.stdout.trim().split('\n').join(', ')} changed); using working tree node_modules`);
    }
  }

  try {
    const baseDiskFile = join(tmpDir, relDiskFile);
    if (!existsSync(baseDiskFile) && existsSync(absDiskFile)) {
      // Day-1 adoption: allow diffing with a brand-new uncommitted check file against baseRef code
      mkdirSync(dirname(baseDiskFile), { recursive: true });
      copyFileSync(absDiskFile, baseDiskFile);
      warnings.push(`check file "${relDiskFile}" does not exist at ${baseRef}; running working tree check file against ${baseRef} code`);
    }
    const relCwd = relative(repoRoot, cwd);
    const candidateBaseCwd = relCwd && !relCwd.startsWith('..') ? join(tmpDir, relCwd) : tmpDir;
    const baseWorkCwd = existsSync(candidateBaseCwd) ? candidateBaseCwd : tmpDir;

    const baseFile = exportName ? `${baseDiskFile}#${exportName}` : baseDiskFile;
    const baseChecks = await withCwd(baseWorkCwd, () => loadChecks(baseFile, baseWorkCwd));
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
          incompleteReasons: r.incompleteReasons ?? [],
          lostOutcomes: [],
          unverifiedOutcomes: [],
          recoveredOutcomes: [],
          addedOutcomes: Object.keys(r.outcomes),
          behaviorChanges: [],
          unmatchedSequences: [],
          stillMissingExpected: r.missingOutcomes,
        });
        continue;
      }
      const baseResult = await withCwd(baseWorkCwd, () => exploreSchedules(baseCheck.fn, { ...options, ...baseCheck.options, coverage: false }));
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
    if (linkedNodeModules) unlinkBaseNodeModules(tmpDir);
    spawnSync('git', ['worktree', 'remove', '--force', tmpDir], { cwd: repoRoot, encoding: 'utf8' });
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
