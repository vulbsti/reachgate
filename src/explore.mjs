// Exact, honest schedule-tree explorer for reachgate:
//   • Iterative preemption-bounded search (0 switches, then 1, then 2, ...) — zero unsafe pruning
//   • Semantic replay steps (rejects incompatible execution histories with ReplayDivergedError)
//   • Honest 3-state verdicts: 'pass' | 'fail' | 'incomplete' (budget hit or abandoned async call)
//   • Sequence-to-observation recording for regression diffing without bug-specific invariants
//   • Sound fault + preemption shrinker (opt-in task dropping) + mandatory double-replay check
import { runOnce, ReplayDivergedError, UncontrolledWaitError } from './sim.mjs';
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
    return { kind: 'schedule', task: c.task, op: c.op, label: c.label, seq: c.seq };
  }
  return { kind: ctx.kind, label: ctx.label, ...(ctx.seq != null ? { seq: ctx.seq } : {}), option: ctx.options[idx] };
}

function formatStepDescriptor(step) {
  if (step.kind === 'schedule') return `${step.task}()${step.seq != null ? `#${step.seq}` : ''} ${step.label}`;
  return `${step.label}${step.seq != null ? `#${step.seq}` : ''}=${step.option}`;
}

function matchSemanticStep(ctx, step, stepNumber) {
  if (step.kind !== ctx.kind) {
    const offered = ctx.kind === 'schedule'
      ? ctx.candidates.map((c) => `${c.task}()#${c.seq} ${c.label}`)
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
      const seqMatch = step.seq == null || c.seq === step.seq;
      if (baseMatch && seqMatch) matches.push(i);
    }
    if (matches.length === 0) {
      const offered = ctx.candidates.map((c) => `${c.task}()#${c.seq} ${c.label}`);
      throw new ReplayDivergedError(
        `Replay diverged at decision ${stepNumber}: "${formatStepDescriptor(step)}" is no longer offered; offered: [${offered.join(', ')}]`,
        { step: stepNumber, expected: formatStepDescriptor(step), offered },
      );
    }
    if (matches.length > 1) {
      const offered = ctx.candidates.map((c) => `${c.task}()#${c.seq} ${c.label}`);
      throw new ReplayDivergedError(
        `Replay diverged at decision ${stepNumber}: "${formatStepDescriptor(step)}" is ambiguous (${matches.length} identical candidates offered)`,
        { step: stepNumber, expected: formatStepDescriptor(step), offered },
      );
    }
    return matches[0];
  }
  if (ctx.label !== step.label || (step.seq != null && ctx.seq != null && ctx.seq !== step.seq)) {
    throw new ReplayDivergedError(
      `Replay diverged at decision ${stepNumber}: expected ${formatStepDescriptor(step)}, got ${ctx.label}${ctx.seq != null ? `#${ctx.seq}` : ''}`,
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
 * Supports semantic `{ steps, excludedTasks }` (strict: throws ReplayDivergedError on mismatch)
 * as well as `{ choices, excludedTasks }` (numeric indices).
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
          ? ctx.candidates.map((c) => `${c.task}() ${c.label}`)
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
  const run = await runOnce(fn, policy, { seed: effectiveSeed, captureGlobals: options.captureGlobals ?? false });

  // Strict semantic replay: reject if the code ended early leaving recorded steps unconsumed
  let error = run.error;
  let ok = run.ok;
  if (strict && semanticSteps && !error && idx < semanticSteps.length) {
    error = new ReplayDivergedError(
      `Replay diverged: code finished after ${idx} decision(s), but recorded schedule had ${semanticSteps.length} step(s) (next expected: ${formatStepDescriptor(semanticSteps[idx])})`,
      { step: idx + 1, expected: formatStepDescriptor(semanticSteps[idx]), offered: [] },
    );
    ok = false;
  }

  return {
    ...run,
    ok,
    error,
    diverged: error instanceof ReplayDivergedError,
    uncontrolledWait: error instanceof UncontrolledWaitError,
    decisions,
    schedule: {
      seed: effectiveSeed,
      steps: recordedSteps,
      choices: decisions.map((d) => d.picked),
      excludedTasks: [...excludedTasks],
    },
  };
}

/**
 * Sound async schedule shrinker:
 *   1. Drop injected faults (fault choice 1 -> 0)
 *   2. Minimize preemptions (switch choices -> keep-same-task choice)
 *   3. (Opt-in `shrinkTasks: true` only) Drop unnecessary concurrent tasks
 */
async function shrinkFailure(fn, failingSchedule, errorMessage, options) {
  let best = {
    seed: failingSchedule.seed ?? options.seed ?? 1,
    steps: failingSchedule.steps ? [...failingSchedule.steps] : null,
    choices: [...(failingSchedule.choices ?? [])],
    excludedTasks: [...(failingSchedule.excludedTasks ?? [])],
  };
  let bestRun = await replaySchedule(fn, best, options);
  if (bestRun.ok) return { schedule: best, run: bestRun, shrunk: false };

  const sameBug = (r) => !r.ok && !r.diverged && String(r.error?.message ?? r.error) === errorMessage;
  const initialLen = bestRun.trace.length;

  // Axis 1: Drop injected faults
  for (let i = 0; i < bestRun.decisions.length; i++) {
    const d = bestRun.decisions[i];
    if (d.kind === 'fault' && d.picked > 0) {
      const candChoices = [...best.choices];
      candChoices[i] = 0;
      const r = await replaySchedule(fn, { choices: candChoices, excludedTasks: best.excludedTasks }, { ...options, strict: false });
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
          const r = await replaySchedule(fn, { choices: candChoices, excludedTasks: best.excludedTasks }, { ...options, strict: false });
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
  let exhaustive = true;
  const boundCutoffs = { preemptions: 0, faults: 0 };
  let stoppedBy = 'exhausted';
  let failure = null;
  let uncontrolledWaitError = null;
  let maxConcurrentTasks = 0;
  let totalControlledYields = 0;

  const outcomeWitnesses = new Map();
  const sequenceObservations = new Map();
  const expectedOutcomes = new Set(opts.expectOutcomes ?? []);
  const excludedTasks = new Set(opts.excludedTasks ?? []);
  const everSettledCalls = new Set();
  const everUnsettledCalls = new Set();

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
    const runSchedule = { seed: opts.seed, steps: semanticSteps, choices: [...chosenPath], excludedTasks: [...excludedTasks] };

    maxConcurrentTasks = Math.max(maxConcurrentTasks, run.concurrentTaskCount ?? 0);
    totalControlledYields += run.yields ?? 0;

    for (const c of run.settledCalls) everSettledCalls.add(c);
    for (const c of run.unsettledCalls) everUnsettledCalls.add(c);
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
      failure.schedule = s.schedule;
      failure.run = s.run;
      failure.shrunk = s.shrunk;
    }
    if (opts.verifyDeterminism) {
      const r1 = await replaySchedule(fn, failure.schedule, opts);
      const r2 = await replaySchedule(fn, failure.schedule, opts);
      const traceEq = JSON.stringify(r1.trace.map((e) => `${e.task}:${e.text}`)) === JSON.stringify(r2.trace.map((e) => `${e.task}:${e.text}`));
      const sameErr = !r1.ok && !r2.ok && !r1.diverged && !r2.diverged && String(r1.error?.message ?? r1.error) === String(r2.error?.message ?? r2.error);
      failure.reproducible = traceEq && sameErr;
      if (!failure.reproducible) {
        failure.nonDeterministicDetail = { trace1: r1.trace, trace2: r2.trace, ok1: r1.ok, ok2: r2.ok };
      }
    }
  }

  const neverSettledCalls = [...everUnsettledCalls].filter((c) => !everSettledCalls.has(c));
  const incompleteReasons = [];
  if (!failure) {
    if (uncontrolledWaitError) {
      incompleteReasons.push(uncontrolledWaitError.message);
    }
    if (stoppedBy === 'maxSchedules') {
      incompleteReasons.push(`hit schedule budget (${opts.maxSchedules} schedules) before finishing all combinations within ${opts.maxPreemptions} task switch(es)`);
    }
    if (neverSettledCalls.length > 0) {
      incompleteReasons.push(`started async call(s) [${neverSettledCalls.join(', ')}] never finished in any explored run`);
    }
    if (maxConcurrentTasks >= 2 && totalControlledYields === 0) {
      incompleteReasons.push(
        `sim.concurrent ran ${maxConcurrentTasks} tasks, but 0 controlled async boundaries were hit — reachgate could not explore alternative execution orders (wrap async calls with sim.fn(), sim.service(), sim.store(), or sim.clock)`,
      );
    }
  }

  const missingOutcomes = [];
  if (!failure && incompleteReasons.length === 0 && opts.checkMissingOutcomes && expectedOutcomes.size > 0) {
    for (const o of expectedOutcomes) {
      if (!outcomeWitnesses.has(o)) missingOutcomes.push(o);
    }
  }

  let verdict = 'pass';
  if (failure || missingOutcomes.length > 0) verdict = 'fail';
  else if (incompleteReasons.length > 0) verdict = 'incomplete';

  return {
    ok: verdict === 'pass',
    verdict,
    schedulesRun,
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
