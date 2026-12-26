// Exact, honest schedule-tree explorer for reachgate:
//   • Iterative preemption-bounded search (0 switches, then 1, then 2, ...) — zero unsafe pruning
//   • Semantic replay steps (rejects incompatible execution histories with ReplayDivergedError)
//   • Honest 3-state verdicts: 'pass' | 'fail' | 'incomplete' (budget hit or abandoned async call)
//   • Sequence-to-observation recording for regression diffing without bug-specific invariants
//   • Sound fault + preemption shrinker (opt-in task dropping) + mandatory double-replay check
import { outcomeKey, runOnce, ReplayDivergedError, UncontrolledWaitError } from './sim.mjs';
import { startCoverage } from './coverage.mjs';

export const EXPLORE_DEFAULTS = {
  maxPreemptions: 2,
  maxSchedules: 2000,
  maxFaultsPerRun: 2,
  seed: 1,
  captureGlobals: false,
  coverage: true,
  shrink: true,
  shrinkTasks: false,
  verifyDeterminism: true,
  checkMissingOutcomes: true,
};

function branchCost(ctx, idx) {
  if (ctx.kind === 'fault') {
    return { dPreemptions: 0, dFaults: idx > 0 ? 1 : 0 };
  }
  if (ctx.kind === 'schedule') {
    const picked = ctx.candidates[idx];
    const switched = ctx.lastStillReady && picked.taskId !== ctx.lastTaskId;
    return { dPreemptions: switched ? 1 : 0, dFaults: 0 };
  }
  return { dPreemptions: 0, dFaults: 0 };
}

function defaultContinuation(ctx) {
  if (ctx.kind === 'schedule' && ctx.lastStillReady) {
    const sameIdx = ctx.candidates.findIndex((c) => c.taskId === ctx.lastTaskId);
    if (sameIdx !== -1) return sameIdx;
  }
  return 0;
}

function describeDecision(ctx, idx) {
  if (ctx.kind === 'schedule') {
    const c = ctx.candidates[idx];
    return {
      kind: 'schedule',
      task: c.task,
      op: c.op,
      ...(c.resource != null ? { resource: c.resource } : {}),
      label: c.label,
      seq: c.seq,
    };
  }
  return {
    kind: ctx.kind,
    ...(ctx.task ? { task: ctx.task } : {}),
    ...(ctx.resource != null ? { resource: ctx.resource } : {}),
    label: ctx.label,
    ...(ctx.seq != null ? { seq: ctx.seq } : {}),
    option: ctx.options[idx],
  };
}

function formatStepDescriptor(step) {
  if (step.kind === 'schedule') {
    const res = step.resource && step.resource !== '*' ? ` [${step.resource}]` : '';
    return `${step.task}()${step.seq != null ? `#${step.seq}` : ''}${res} ${step.label}`;
  }
  const who = step.task ? `${step.task}() ` : '';
  const res = step.resource && step.resource !== '*' ? `[${step.resource}] ` : '';
  return `${who}${res}${step.label}${step.seq != null ? `#${step.seq}` : ''}=${step.option}`;
}

function formatCandidate(c) {
  const res = c.resource && c.resource !== '*' ? ` [${c.resource}]` : '';
  return `${c.task}()#${c.seq}${res} ${c.label}`;
}

export function buildSchedule({ seed = 1, captureGlobals = false, steps = null, choices = null, excludedTasks = [], expectedError = null, check = null }) {
  const out = { seed };
  if (check) out.check = check;
  if (captureGlobals) out.captureGlobals = true;
  if (steps) out.steps = steps;
  if (choices) out.choices = choices;
  out.excludedTasks = [...excludedTasks];
  if (expectedError != null) out.expectedError = expectedError;
  return out;
}

/**
 * Single shared completeness evaluator used by exploreSchedules and direct verify() replay.
 * Any unmeasured gap (diverged replay, mismatched failure error, uncontrolled wait, budget cap,
 * unsettled call in a passing run, 0-yield sim.concurrent block, or non-deterministic failure)
 * yields INCOMPLETE, never PASS.
 */
export function collectCompletenessGaps({
  failure = null,
  divergedError = null,
  errorMismatch = null,
  uncontrolledWaitError = null,
  stoppedBy = null,
  maxSchedules = null,
  maxPreemptions = null,
  neverSettledCalls = [],
  uncontrolledConcurrentBlocks = [],
} = {}) {
  if (errorMismatch) {
    return [`different failure occurred: expected "${errorMismatch.expected}", got "${errorMismatch.actual}"`];
  }
  if (failure && !failure.reproducible) {
    return ['non-deterministic failure: replaying the exact same schedule did not reproduce the same error and trace'];
  }
  if (failure) return [];
  const reasons = [];
  if (divergedError) reasons.push(String(divergedError.message ?? divergedError));
  if (uncontrolledWaitError) reasons.push(String(uncontrolledWaitError.message ?? uncontrolledWaitError));
  if (stoppedBy === 'maxSchedules') {
    reasons.push(`hit schedule budget (${maxSchedules} schedules) before finishing all combinations within ${maxPreemptions} task switch(es)`);
  }
  if (neverSettledCalls.length > 0) {
    reasons.push(`started async call(s) [${neverSettledCalls.join(', ')}] never finished`);
  }
  for (const tasks of uncontrolledConcurrentBlocks) {
    reasons.push(
      `sim.concurrent([${tasks.join(', ')}]) ran ${tasks.length} tasks, but 0 controlled async boundaries were hit — reachgate could not explore alternative execution orders (wrap async calls with sim.fn(), sim.service(), sim.store(), or sim.clock)`,
    );
  }
  return reasons;
}

function matchSemanticStep(ctx, step, stepNumber) {
  if (step.kind !== ctx.kind) {
    const offered = ctx.kind === 'schedule'
      ? ctx.candidates.map(formatCandidate)
      : ctx.options.map((o) => `${ctx.label}=${o}`);
    throw new ReplayDivergedError(
      `Replay diverged at decision ${stepNumber}: expected ${formatStepDescriptor(step)}, got ${ctx.kind} [${offered.join(', ')}]`,
      { step: stepNumber, expected: formatStepDescriptor(step), offered },
    );
  }
  if (ctx.kind === 'schedule') {
    const matches = [];
    for (let i = 0; i < ctx.candidates.length; i++) {
      const c = ctx.candidates[i];
      const baseMatch = c.task === step.task && c.op === step.op && c.label === step.label;
      const resourceMatch = step.resource == null || c.resource === step.resource;
      const seqMatch = step.seq == null || c.seq === step.seq;
      if (baseMatch && resourceMatch && seqMatch) matches.push(i);
    }
    if (matches.length === 0) {
      const offered = ctx.candidates.map(formatCandidate);
      throw new ReplayDivergedError(
        `Replay diverged at decision ${stepNumber}: "${formatStepDescriptor(step)}" is no longer offered; offered: [${offered.join(', ')}]`,
        { step: stepNumber, expected: formatStepDescriptor(step), offered },
      );
    }
    if (matches.length > 1) {
      const offered = ctx.candidates.map(formatCandidate);
      throw new ReplayDivergedError(
        `Replay diverged at decision ${stepNumber}: "${formatStepDescriptor(step)}" is ambiguous (${matches.length} identical candidates offered; pass { key: (...) => ... } to sim.fn/sim.fetch to disambiguate)`,
        { step: stepNumber, expected: formatStepDescriptor(step), offered },
      );
    }
    return matches[0];
  }
  const taskMismatch = step.task != null && ctx.task != null && ctx.task !== step.task;
  const resourceMismatch = step.resource != null && ctx.resource != null && ctx.resource !== step.resource;
  const seqMismatch = step.seq != null && ctx.seq != null && ctx.seq !== step.seq;
  if (ctx.label !== step.label || taskMismatch || resourceMismatch || seqMismatch) {
    const gotWho = ctx.task ? `${ctx.task}() ` : '';
    const gotRes = ctx.resource ? `[${ctx.resource}] ` : '';
    throw new ReplayDivergedError(
      `Replay diverged at decision ${stepNumber}: expected ${formatStepDescriptor(step)}, got ${gotWho}${gotRes}${ctx.label}${ctx.seq != null ? `#${ctx.seq}` : ''}`,
      { step: stepNumber, expected: formatStepDescriptor(step), offered: ctx.options.map((o) => `${ctx.label}=${o}`) },
    );
  }
  const optIdx = ctx.options.indexOf(step.option);
  if (optIdx === -1) {
    throw new ReplayDivergedError(
      `Replay diverged at decision ${stepNumber}: option "${step.option}" is no longer offered for ${ctx.label}; offered: [${ctx.options.join(', ')}]`,
      { step: stepNumber, expected: formatStepDescriptor(step), offered: ctx.options },
    );
  }
  return optIdx;
}

/**
 * Replay a recorded schedule deterministically.
 * Supports semantic `{ steps, excludedTasks, seed, captureGlobals, expectedError }`
 * (strict: throws ReplayDivergedError on mismatch) as well as `{ choices, excludedTasks }`.
 */
export async function replaySchedule(fn, schedule, options = {}) {
  const semanticSteps = Array.isArray(schedule.steps) ? schedule.steps : null;
  const numericChoices = Array.isArray(schedule.choices) ? schedule.choices : null;
  const excludedTasks = new Set(schedule.excludedTasks ?? []);
  const strict = options.strict !== false && semanticSteps !== null;
  let idx = 0;
  const decisions = [];
  const recordedSteps = [];

  const policy = {
    excludedTasks,
    choose(ctx) {
      let picked;
      if (semanticSteps && idx < semanticSteps.length) {
        picked = matchSemanticStep(ctx, semanticSteps[idx], idx + 1);
      } else if (strict && semanticSteps && idx >= semanticSteps.length) {
        const offered = ctx.kind === 'schedule'
          ? ctx.candidates.map(formatCandidate)
          : ctx.options.map((o) => `${ctx.label}=${o}`);
        throw new ReplayDivergedError(
          `Replay diverged at decision ${idx + 1}: recorded schedule ended after ${semanticSteps.length} decisions, but code offered [${offered.join(', ')}]`,
          { step: idx + 1, expected: '(end of schedule)', offered },
        );
      } else if (numericChoices && idx < numericChoices.length) {
        if (numericChoices[idx] >= ctx.count) {
          throw new ReplayDivergedError(
            `Replay diverged at decision ${idx + 1}: index ${numericChoices[idx]} out of range (only ${ctx.count} option(s) offered)`,
            { step: idx + 1, expected: `index ${numericChoices[idx]}`, offered: [] },
          );
        }
        picked = numericChoices[idx];
      } else {
        picked = defaultContinuation(ctx);
      }
      idx++;
      decisions.push({ kind: ctx.kind, picked, count: ctx.count, lastStillReady: ctx.lastStillReady, lastTaskId: ctx.lastTaskId, candidates: ctx.candidates });
      recordedSteps.push(describeDecision(ctx, picked));
      return picked;
    },
  };

  const effectiveSeed = schedule.seed ?? options.seed ?? 1;
  const effectiveCaptureGlobals = schedule.captureGlobals ?? options.captureGlobals ?? false;
  const run = await runOnce(fn, policy, { seed: effectiveSeed, captureGlobals: effectiveCaptureGlobals });

  // Strict semantic replay: reject if the code ended or threw before consuming all recorded steps
  let error = run.error;
  let ok = run.ok;
  if (strict && semanticSteps && idx < semanticSteps.length) {
    if (!error) {
      error = new ReplayDivergedError(
        `Replay diverged: code finished after ${idx} decision(s), but recorded schedule had ${semanticSteps.length} step(s) (next expected: ${formatStepDescriptor(semanticSteps[idx])})`,
        { step: idx + 1, expected: formatStepDescriptor(semanticSteps[idx]), offered: [] },
      );
      ok = false;
    } else if (!(error instanceof ReplayDivergedError) && !(error instanceof UncontrolledWaitError)) {
      const msg = String(error?.message ?? error);
      error = new ReplayDivergedError(
        `Replay diverged: code threw "${msg}" after ${idx} decision(s), before reaching recorded step ${idx + 1} (${formatStepDescriptor(semanticSteps[idx])})`,
        { step: idx + 1, expected: formatStepDescriptor(semanticSteps[idx]), offered: [] },
      );
      ok = false;
    }
  }

  const diverged = error instanceof ReplayDivergedError;
  const uncontrolledWait = error instanceof UncontrolledWaitError;
  let errorMismatch = null;
  if (strict && !ok && !diverged && !uncontrolledWait && schedule.expectedError != null) {
    const actual = String(error?.message ?? error);
    if (actual !== schedule.expectedError) {
      errorMismatch = { expected: schedule.expectedError, actual };
    }
  }

  return {
    ...run,
    ok,
    error,
    diverged,
    uncontrolledWait,
    errorMismatch,
    decisions,
    schedule: buildSchedule({
      seed: effectiveSeed,
      check: schedule.check ?? null,
      captureGlobals: effectiveCaptureGlobals,
      steps: recordedSteps,
      choices: decisions.map((d) => d.picked),
      excludedTasks,
      expectedError: schedule.expectedError ?? null,
    }),
  };
}

/**
 * Sound async schedule shrinker:
 *   1. Drop injected faults (fault choice 1 -> 0)
 *   2. Minimize preemptions (switch choices -> keep-same-task choice)
 *   3. (Opt-in `shrinkTasks: true` only) Drop unnecessary concurrent tasks
 */
async function shrinkFailure(fn, failingSchedule, errorMessage, options) {
  let best = buildSchedule({
    seed: failingSchedule.seed ?? options.seed ?? 1,
    captureGlobals: failingSchedule.captureGlobals ?? options.captureGlobals ?? false,
    steps: failingSchedule.steps ? [...failingSchedule.steps] : null,
    choices: [...(failingSchedule.choices ?? [])],
    excludedTasks: failingSchedule.excludedTasks ?? [],
    expectedError: errorMessage,
  });
  const sameBug = (r) => !r.ok && !r.diverged && String(r.error?.message ?? r.error) === errorMessage;
  let bestRun = await replaySchedule(fn, best, options);
  if (!sameBug(bestRun)) return { schedule: failingSchedule, run: null, shrunk: false };

  const initialLen = bestRun.trace.length;
  const replayBase = { seed: best.seed, captureGlobals: best.captureGlobals, expectedError: errorMessage };

  // Axis 1: Drop injected faults
  for (let i = 0; i < bestRun.decisions.length; i++) {
    const d = bestRun.decisions[i];
    if (d.kind === 'fault' && d.picked > 0) {
      const candChoices = [...best.choices];
      candChoices[i] = 0;
      const r = await replaySchedule(fn, { ...replayBase, choices: candChoices, excludedTasks: best.excludedTasks }, { ...options, strict: false });
      if (sameBug(r)) {
        best = r.schedule;
        bestRun = r;
      }
    }
  }

  // Axis 2: Minimize task switches (preemptions)
  let improved = true;
  for (let pass = 0; pass < 4 && improved; pass++) {
    improved = false;
    for (let i = 0; i < bestRun.decisions.length; i++) {
      const d = bestRun.decisions[i];
      if (d.kind === 'schedule' && d.lastStillReady) {
        const stayIdx = d.candidates.findIndex((c) => c.taskId === d.lastTaskId);
        if (stayIdx !== -1 && stayIdx !== d.picked) {
          const candChoices = [...best.choices];
          candChoices[i] = stayIdx;
          const r = await replaySchedule(fn, { ...replayBase, choices: candChoices, excludedTasks: best.excludedTasks }, { ...options, strict: false });
          if (sameBug(r) && (r.preemptions < bestRun.preemptions || r.trace.length < bestRun.trace.length)) {
            best = r.schedule;
            bestRun = r;
            improved = true;
            break;
          }
        }
      }
    }
  }

  // Axis 3 (opt-in only): Drop unrelated concurrent tasks when post-conditions are monotone
  const allTasks = [...bestRun.tasks];
  if (options.shrinkTasks && allTasks.length > 1) {
    for (const taskName of allTasks) {
      if (best.excludedTasks.includes(taskName)) continue;
      if (allTasks.length - best.excludedTasks.length <= 1) break;
      const candExcluded = [...best.excludedTasks, taskName];
      const probe = await exploreSchedules(fn, {
        ...options,
        maxPreemptions: Math.min(bestRun.preemptions, 2),
        maxSchedules: 60,
        coverage: false,
        shrink: false,
        verifyDeterminism: false,
        checkMissingOutcomes: false,
        excludedTasks: candExcluded,
      });
      if (probe.failure && String(probe.failure.error?.message ?? probe.failure.error) === errorMessage) {
        best = probe.failure.schedule;
        bestRun = probe.failure.run;
      }
    }
  }

  return { schedule: best, run: bestRun, shrunk: bestRun.trace.length < initialLen || best.excludedTasks.length > 0 };
}

/**
 * Explore async schedules & faults systematically using iterative preemption bounding.
 * Exact within the declared (maxPreemptions, maxFaultsPerRun, maxSchedules) bounds — zero unsafe pruning.
 */
export async function exploreSchedules(fn, userOptions = {}) {
  const opts = { ...EXPLORE_DEFAULTS, ...userOptions };
  const t0 = performance.now();
  const cov = opts.coverage ? startCoverage() : null;

  const buckets = Array.from({ length: opts.maxPreemptions + 1 }, () => []);
  buckets[0].push({ prefix: [], preemptions: 0, faults: 0 });

  let schedulesRun = 0;
  const varied = new Set();
  let exhaustive = true;
  const boundCutoffs = { preemptions: 0, faults: 0 };
  let stoppedBy = 'exhausted';
  let failure = null;
  let uncontrolledWaitError = null;

  const outcomeWitnesses = new Map();
  const sequenceObservations = new Map();
  const expectedOutcomes = new Set(Array.from(opts.expectOutcomes ?? [], outcomeKey));
  const excludedTasks = new Set(opts.excludedTasks ?? []);
  const unsettledCallsInPassingRuns = new Set(); // per-run: any passing run leaving a call unsettled is a completeness gap
  const everYieldedBlocks = new Set();
  const everZeroYieldBlocks = new Map(); // blockId -> taskNames[]

  const popNext = () => {
    for (let p = 0; p < buckets.length; p++) {
      if (buckets[p].length > 0) return buckets[p].shift();
    }
    return null;
  };

  let item;
  while ((item = popNext()) !== null) {
    if (schedulesRun >= opts.maxSchedules) {
      exhaustive = false;
      stoppedBy = 'maxSchedules';
      break;
    }

    const { prefix } = item;
    const chosenPath = [];
    const semanticSteps = [];
    let stepIdx = 0;
    let runFaults = 0;

    const policy = {
      excludedTasks,
      choose(ctx) {
        let picked;
        if (stepIdx < prefix.length) {
          picked = prefix[stepIdx];
          if (picked >= ctx.count) picked = defaultContinuation(ctx);
          // A queued alternative only counts once execution actually reaches it.
          if (stepIdx === prefix.length - 1 && picked !== defaultContinuation(ctx)) varied.add(ctx.kind);
        } else {
          picked = defaultContinuation(ctx);
          for (let alt = 0; alt < ctx.count; alt++) {
            if (alt === picked) continue;
            const cost = branchCost(ctx, alt);
            const nextP = ctx.preemptions + cost.dPreemptions;
            const nextF = runFaults + cost.dFaults;
            if (nextP > opts.maxPreemptions) {
              exhaustive = false;
              boundCutoffs.preemptions++;
              continue;
            }
            if (nextF > opts.maxFaultsPerRun) {
              exhaustive = false;
              boundCutoffs.faults++;
              continue;
            }
            buckets[nextP].push({ prefix: [...chosenPath, alt], preemptions: nextP, faults: nextF });
          }
        }

        const takenCost = branchCost(ctx, picked);
        runFaults += takenCost.dFaults;
        chosenPath.push(picked);
        semanticSteps.push(describeDecision(ctx, picked));
        stepIdx++;
        return picked;
      },
    };

    schedulesRun++;
    const run = await runOnce(fn, policy, { seed: opts.seed, captureGlobals: opts.captureGlobals });
    const runSchedule = buildSchedule({
      seed: opts.seed,
      captureGlobals: opts.captureGlobals,
      steps: semanticSteps,
      choices: [...chosenPath],
      excludedTasks,
    });

    if (run.ok) {
      for (const c of run.unsettledCalls) unsettledCallsInPassingRuns.add(c.label);
    }
    for (const b of run.concurrentBlocks ?? []) {
      if (b.yields > 0) everYieldedBlocks.add(b.id);
      else everZeroYieldBlocks.set(b.id, b.tasks);
    }
    for (const eo of run.expectedOutcomes) expectedOutcomes.add(eo);

    for (const o of run.outcomes) {
      const prev = outcomeWitnesses.get(o);
      if (!prev || run.trace.length < prev.traceLength) {
        outcomeWitnesses.set(o, { schedule: runSchedule, traceLength: run.trace.length });
      }
    }

    for (const [seqKey, obsVal] of run.observations.entries()) {
      let rec = sequenceObservations.get(seqKey);
      if (!rec) {
        rec = { values: new Set(), schedule: runSchedule };
        sequenceObservations.set(seqKey, rec);
      }
      rec.values.add(obsVal);
    }

    if (!run.ok) {
      if (run.error instanceof UncontrolledWaitError) {
        uncontrolledWaitError = run.error;
        stoppedBy = 'uncontrolledWait';
        exhaustive = false;
        break;
      }
      const errMsg = String(run.error?.message ?? run.error);
      runSchedule.expectedError = errMsg;
      failure = {
        error: run.error,
        run,
        schedule: runSchedule,
        reproducible: true,
        shrunk: false,
      };
      stoppedBy = 'failure';
      exhaustive = false;
      break;
    }
  }

  const coverage = cov ? cov.stop(opts.cwd ?? process.cwd(), opts.ignoreCoverage ?? []) : null;

  if (failure) {
    const errMsg = String(failure.error?.message ?? failure.error);
    if (opts.shrink) {
      const s = await shrinkFailure(fn, failure.schedule, errMsg, opts);
      if (s.run) {
        failure.schedule = s.schedule;
        failure.run = s.run;
        failure.shrunk = s.shrunk;
      }
    }
    failure.schedule.expectedError = errMsg;
    if (opts.verifyDeterminism) {
      const r1 = await replaySchedule(fn, failure.schedule, opts);
      const r2 = await replaySchedule(fn, failure.schedule, opts);
      const traceEq = JSON.stringify(r1.trace.map((e) => `${e.task}:${e.text}`)) === JSON.stringify(r2.trace.map((e) => `${e.task}:${e.text}`));
      const r1Msg = String(r1.error?.message ?? r1.error);
      const r2Msg = String(r2.error?.message ?? r2.error);
      const sameErr = !r1.ok && !r2.ok && !r1.diverged && !r2.diverged && r1Msg === errMsg && r2Msg === errMsg;
      failure.reproducible = traceEq && sameErr;
      if (!failure.reproducible) {
        stoppedBy = 'nonDeterministic';
        failure.nonDeterministicDetail = { trace1: r1.trace, trace2: r2.trace, ok1: r1.ok, ok2: r2.ok, err1: r1Msg, err2: r2Msg };
      }
    }
  }

  const neverSettledCalls = [...unsettledCallsInPassingRuns];
  const uncontrolledConcurrentBlocks = [...everZeroYieldBlocks.entries()]
    .filter(([id]) => !everYieldedBlocks.has(id))
    .map(([, tasks]) => tasks);

  const incompleteReasons = collectCompletenessGaps({
    failure,
    uncontrolledWaitError,
    stoppedBy,
    maxSchedules: opts.maxSchedules,
    maxPreemptions: opts.maxPreemptions,
    neverSettledCalls,
    uncontrolledConcurrentBlocks,
  });

  const missingOutcomes = [];
  if (!failure && incompleteReasons.length === 0 && opts.checkMissingOutcomes && expectedOutcomes.size > 0) {
    for (const o of expectedOutcomes) {
      if (!outcomeWitnesses.has(o)) missingOutcomes.push(o);
    }
  }

  let verdict = 'pass';
  if (incompleteReasons.length > 0) verdict = 'incomplete';
  else if (failure || missingOutcomes.length > 0) verdict = 'fail';

  return {
    ok: verdict === 'pass',
    verdict,
    schedulesRun,
    varied: [...varied],
    maxPreemptions: opts.maxPreemptions,
    maxFaultsPerRun: opts.maxFaultsPerRun,
    exhaustive,
    boundCutoffs,
    stoppedBy,
    incompleteReasons,
    neverSettledCalls,
    ms: Math.round(performance.now() - t0),
    failure,
    outcomes: Object.fromEntries([...outcomeWitnesses.entries()].map(([k, v]) => [k, v.schedule])),
    sequenceObservations: Object.fromEntries(
      [...sequenceObservations.entries()].map(([k, v]) => [k, { values: [...v.values].sort(), schedule: v.schedule }]),
    ),
    expectedOutcomes: [...expectedOutcomes],
    missingOutcomes,
    coverage,
  };
}
