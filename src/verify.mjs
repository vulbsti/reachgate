// Primary developer API: verify(), assertVerified(), defineCheck(), defineSuite().
import { exploreSchedules, replaySchedule, collectCompletenessGaps } from './explore.mjs';
import { registerCheck } from './behavior-report.mjs';
import { formatResult, encodeSchedule, decodeSchedule } from './report.mjs';

function callerFilePath() {
  const stack = new Error().stack ?? '';
  for (const line of stack.split('\n').slice(1)) {
    const m = line.match(/file:\/\/([^\s:)]+)/);
    if (!m) continue;
    const p = decodeURIComponent(m[1]);
    if (p.includes('/src/verify.mjs') || p.includes('/src/node-test.mjs') || p.includes('/src/vitest.mjs') || p.includes('/src/explore.mjs') || p.includes('/src/sim.mjs')) continue;
    return p;
  }
  return null;
}

/**
 * Run a Compiler-Style async verification check on `fn(sim)`.
 * Honors `process.env.REACHGATE_REPLAY` automatically for 1-command failure replay.
 */
export async function verify(name, fn, options = {}) {
  if (typeof fn !== 'function') throw new TypeError(`verify("${name}", fn) expects an async function`);
  const caller = callerFilePath();
  const mergedOpts = caller
    ? { ...options, ignoreCoverage: [...(options.ignoreCoverage ?? []), caller] }
    : options;

  const replayToken = mergedOpts.replay ?? process.env.REACHGATE_REPLAY ?? null;
  if (replayToken) {
    const schedule = typeof replayToken === 'string' ? decodeSchedule(replayToken) : replayToken;
    const run = await replaySchedule(fn, schedule, mergedOpts);
    const hasFailure = !run.ok && !run.diverged && !run.uncontrolledWait;
    const reproducible = hasFailure && !run.errorMismatch;
    const failure = hasFailure ? { error: run.error, run, schedule: run.schedule, reproducible, shrunk: false } : null;
    const neverSettledCalls = run.ok ? (run.unsettledCalls ?? []).map((c) => c.label) : [];
    const uncontrolledConcurrentBlocks = run.ok ? (run.concurrentBlocks ?? []).filter((b) => b.yields === 0).map((b) => b.tasks) : [];
    const incompleteReasons = collectCompletenessGaps({
      failure,
      divergedError: run.diverged ? run.error : null,
      errorMismatch: run.errorMismatch ?? null,
      uncontrolledWaitError: run.uncontrolledWait ? run.error : null,
      neverSettledCalls,
      uncontrolledConcurrentBlocks,
    });
    const verdict = incompleteReasons.length > 0 ? 'incomplete' : failure ? 'fail' : 'pass';
    const result = {
      name,
      replayed: true,
      diverged: run.diverged,
      errorMismatch: run.errorMismatch ?? null,
      ok: verdict === 'pass',
      verdict,
      schedulesRun: 1,
      varied: [],
      maxPreemptions: run.preemptions,
      maxFaultsPerRun: mergedOpts.maxFaultsPerRun ?? 2,
      exhaustive: false,
      boundCutoffs: { preemptions: 0, faults: 0 },
      stoppedBy: run.diverged ? 'diverged' : run.errorMismatch ? 'errorMismatch' : run.uncontrolledWait ? 'uncontrolledWait' : failure ? 'failure' : incompleteReasons.length ? 'incomplete' : 'replay-passed',
      incompleteReasons,
      neverSettledCalls,
      ms: 0,
      failure,
      replayToken: failure && reproducible ? encodeSchedule({ ...run.schedule, check: name }) : null,
      outcomes: Object.fromEntries(run.outcomes.map((o) => [o, run.schedule])),
      sequenceObservations: Object.fromEntries(
        [...run.observations.entries()].map(([k, v]) => [k, { values: [v], schedule: run.schedule }]),
      ),
      expectedOutcomes: run.expectedOutcomes,
      missingOutcomes: [],
      coverage: null,
    };
    return { ...result, text: formatResult(name, result) };
  }

  const res = await exploreSchedules(fn, mergedOpts);
  const replayTok = res.failure ? encodeSchedule({ ...res.failure.schedule, check: name }) : null;
  const result = { name, replayed: false, diverged: false, errorMismatch: null, replayToken: replayTok, ...res };
  return { ...result, text: formatResult(name, result) };
}

/**
 * Run `verify(name, fn, options)` and throw a formatted Error if the verdict is not PASS.
 * Drop directly inside Vitest, Jest, or node:test!
 */
export async function assertVerified(name, fn, options = {}, finish = registerCheck(name, options, assertVerified)) {
  const res = await verify(name, fn, options);
  finish?.(res);
  if (res.verdict !== 'pass') {
    const err = new Error('\n' + res.text);
    err.name = res.verdict === 'incomplete' ? 'ReachgateIncompleteError' : 'ReachgateFailureError';
    Object.defineProperty(err, 'reachgate', { value: res, enumerable: false, configurable: true });
    throw err;
  }
  return res;
}

/** Declare a single named check with optional options for CLI suites. */
export function defineCheck(name, fn, options = {}) {
  if (typeof name !== 'string' || !name) throw new TypeError('defineCheck(name, fn) requires a non-empty name');
  if (typeof fn !== 'function') throw new TypeError(`defineCheck("${name}", fn) requires a function`);
  return { name, fn, options };
}

/** Normalize an array or map of checks into a CLI-runnable suite. */
export function defineSuite(checks) {
  if (Array.isArray(checks)) {
    return checks.map((c, i) => {
      if (typeof c === 'function') return { name: c.name || `check-${i + 1}`, fn: c, options: {} };
      if (c && typeof c.fn === 'function') return { name: c.name || `check-${i + 1}`, fn: c.fn, options: c.options ?? {} };
      throw new TypeError(`defineSuite: invalid check at index ${i}`);
    });
  }
  if (checks && typeof checks === 'object') {
    return Object.entries(checks).map(([name, val]) => {
      if (typeof val === 'function') return { name, fn: val, options: {} };
      if (val && typeof val.fn === 'function') return { name: val.name || name, fn: val.fn, options: val.options ?? {} };
      throw new TypeError(`defineSuite: invalid check "${name}"`);
    });
  }
  throw new TypeError('defineSuite expects an array or object of checks');
}
