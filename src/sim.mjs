// Deterministic async simulation runtime for reachgate.
// Controls task scheduling, virtual timers, seeded randomness, keyed async stores,
// 1-line mock wrappers (sim.fn / sim.fetch), 2-phase async service boundaries with fault
// injection, semantic decision descriptors, and sequence-tagged observations.
// Zero runtime dependencies.
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { rng } from './rng.mjs';
import { canonicalSafe, keyOfSafe } from './canonical.mjs';

const realSetImmediate = globalThis.setImmediate;
const als = new AsyncLocalStorage();
let nextRunId = 1;
const activeRuns = new Map(); // runId -> Map<Promise, unknown>
let savedUnhandledListeners = null;

function dispatchUnhandledRejection(reason, promise) {
  const store = als.getStore();
  if (store?.runId && activeRuns.has(store.runId)) {
    activeRuns.get(store.runId).set(promise, reason);
    return;
  }
  if (savedUnhandledListeners && savedUnhandledListeners.length > 0) {
    for (const fn of savedUnhandledListeners) fn.call(process, reason, promise);
  } else {
    throw reason;
  }
}

function dispatchRejectionHandled(promise) {
  for (const map of activeRuns.values()) map.delete(promise);
}

function registerRunRejectionTrap(runId) {
  const map = new Map();
  if (activeRuns.size === 0) {
    savedUnhandledListeners = process.rawListeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', dispatchUnhandledRejection);
    process.on('rejectionHandled', dispatchRejectionHandled);
  }
  activeRuns.set(runId, map);
  return {
    map,
    release() {
      activeRuns.delete(runId);
      if (activeRuns.size === 0) {
        process.off('unhandledRejection', dispatchUnhandledRejection);
        process.off('rejectionHandled', dispatchRejectionHandled);
        for (const fn of savedUnhandledListeners ?? []) {
          process.on('unhandledRejection', fn);
        }
        savedUnhandledListeners = null;
      }
    },
  };
}

// Preserve ordinary labels while keeping e.g. false, 'false' and 'value:false'
// distinct across assertions, observed values and expected-outcome accounting.
export function outcomeKey(value) {
  if (typeof value !== 'string') return 'value:' + canonicalSafe(value);
  return /^(?:value|string):/.test(value) ? 'string:' + value : value;
}

/** Short, readable formatting for values inside failure play-by-plays. */
export function brief(val) {
  if (val === undefined) return 'undefined';
  if (val === null) return 'null';
  if (typeof val === 'string') return JSON.stringify(val.length > 44 ? val.slice(0, 41) + '...' : val);
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    const s = JSON.stringify(val);
    return s.length > 76 ? s.slice(0, 73) + '...' : s;
  } catch {
    return String(val);
  }
}

export class TimeoutError extends Error {
  constructor(message = 'service call timed out') {
    super(message);
    this.name = 'TimeoutError';
    this.code = 'ETIMEDOUT';
  }
}

export class DeadlockError extends Error {
  constructor(message, waiting) {
    super(message);
    this.name = 'DeadlockError';
    this.waiting = waiting;
  }
}

export class UncontrolledWaitError extends Error {
  constructor(message, waiting) {
    super(message);
    this.name = 'UncontrolledWaitError';
    this.waiting = waiting;
  }
}

export class ReplayDivergedError extends Error {
  constructor(message, { step, expected, offered }) {
    super(message);
    this.name = 'ReplayDivergedError';
    this.step = step;
    this.expected = expected;
    this.offered = offered;
  }
}

/** Flush the entire V8 microtask queue cleanly using native setImmediate. */
function flushMicrotasks() {
  return new Promise((resolve) => realSetImmediate(resolve));
}

/**
 * Opt-in ambient globals capture (Date.now, performance.now, Math.random, crypto.randomUUID, setTimeout).
 * Disabled by default so parallel test runners in the same process never collide.
 */
function installAmbientHooks(engine) {
  const origDateNow = Date.now;
  const origPerfNow = performance.now.bind(performance);
  const origRandom = Math.random;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origRandomUUID = crypto.randomUUID?.bind(crypto);
  const origGlobalUUID = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);

  Date.now = () => engine.now;
  performance.now = () => engine.now;
  Math.random = () => engine.rand();
  if (origRandomUUID) crypto.randomUUID = () => engine.nextUUID();
  if (origGlobalUUID) {
    try {
      globalThis.crypto.randomUUID = () => engine.nextUUID();
    } catch {
      /* read-only in some environments */
    }
  }
  globalThis.setTimeout = (fn, delay = 0, ...args) => engine._scheduleTimer(() => fn(...args), delay);
  globalThis.clearTimeout = (id) => engine._clearTimer(id);

  return () => {
    Date.now = origDateNow;
    performance.now = origPerfNow;
    Math.random = origRandom;
    if (origRandomUUID) crypto.randomUUID = origRandomUUID;
    if (origGlobalUUID) {
      try {
        globalThis.crypto.randomUUID = origGlobalUUID;
      } catch {
        /* ignore */
      }
    }
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  };
}

/**
 * A single deterministic execution of a `verify(async (sim) => ...)` check.
 * Driven by a `policy` object that chooses which pending task/fault/choice executes next.
 */
export class SimEngine {
  constructor(policy, { seed = 1, startTime = 1_700_000_000_000, maxYields = 500 } = {}) {
    this.runId = nextRunId++;
    this.policy = policy;
    this.rand = rng(seed);
    this.now = startTime;
    this.maxYields = maxYields;

    this.ready = [];
    this.timers = [];
    this.nextTimerId = 1;
    this.nextYieldId = 1;
    this.nextCallId = 1;

    this.tasks = new Map();
    this.opSeq = new Map(); // `${taskId}|${scope}` -> per-resource occurrence counter for semantic identity
    this.lastTaskId = null;
    this.preemptions = 0;
    this.yieldCount = 0;
    this.boundaryYieldCount = 0;
    this.concurrentTaskCount = 0;
    this.concurrentBlockSeq = 0;
    this.concurrentBlocks = [];
    this.nextStreamId = 1;

    this.trace = [];
    this.eventHistory = [];
    this.observations = new Map();
    this.outcomes = new Set();
    this.expectedOutcomes = null;
    this.startedCalls = new Map();
    this.activeConcurrent = false;
  }

  nextUUID() {
    const hex = (n) => {
      let s = '';
      for (let i = 0; i < n; i++) s += Math.floor(this.rand() * 16).toString(16);
      return s;
    };
    return `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
  }

  _currentTask() {
    const ctx = als.getStore();
    return ctx ?? { runId: this.runId, taskId: 'main', name: 'main' };
  }

  _scheduleTimer(fn, delay = 0) {
    const id = this.nextTimerId++;
    const ctx = this._currentTask();
    const at = this.now + Math.max(0, Number(delay) || 0);
    this.timers.push({ id, at, taskId: ctx.taskId, task: ctx.name, label: `timer(${delay}ms)`, fn, cancelled: false });
    return id;
  }

  _clearTimer(id) {
    const t = this.timers.find((x) => x.id === id);
    if (t) t.cancelled = true;
  }

  _eventKey() {
    return this.eventHistory.join(' -> ');
  }

  _pushEvent(tag) {
    this.eventHistory.push(tag);
  }

  _nextOpSeq(taskId, scope) {
    const k = `${taskId}|${scope}`;
    const n = (this.opSeq.get(k) ?? 0) + 1;
    this.opSeq.set(k, n);
    return n;
  }

  _resourceFor(name, key, args) {
    if (key) return `${name}:${String(key(...args))}`;
    if (args.length === 1 && (typeof args[0] === 'string' || typeof args[0] === 'number' || typeof args[0] === 'boolean')) {
      return `${name}:${keyOfSafe(args[0])}`;
    }
    if (args.length > 0) return `${name}:${keyOfSafe(args)}`;
    return name;
  }

  _yield({ op, resource, label, seq = null }) {
    if (!this.activeConcurrent) return Promise.resolve({ fault: null });
    const ctx = this._currentTask();
    const opSeq = seq ?? this._nextOpSeq(ctx.taskId, `${op}:${resource}`);
    return new Promise((resolve) => {
      this.ready.push({
        id: this.nextYieldId++,
        taskId: ctx.taskId,
        task: ctx.name,
        op,
        resource,
        label,
        seq: opSeq,
        resolve,
      });
    });
  }

  _log(entry) {
    this.trace.push({ ...entry, time: this.now, eventSeq: this._eventKey() });
  }

  /** Wrap a single async/sync function with 2-phase yields, fault injection, and unsettled tracking. */
  _wrapFunction(fn, { name = fn.name || 'fn', faults = [], key = null, twoPhase = true, formatArgs = null } = {}) {
    const engine = this;
    return async (...args) => {
      const resource = engine._resourceFor(name, key, args);
      const argsKey = canonicalSafe(args);
      const argSummary = formatArgs ? formatArgs(...args) : args.map((a) => brief(a)).join(', ');
      const ctx = engine._currentTask();
      const callTag = `${name}(${argSummary})`;
      const callId = engine.nextCallId++;
      const opSeq = engine._nextOpSeq(ctx.taskId, resource);
      const callKey = `${ctx.name}:${resource}#${opSeq}`;
      engine.startedCalls.set(callId, { key: callKey, label: callTag, name, settled: false });

      try {
        // Phase 1: yield before request reaches the remote boundary
        await engine._yield({ op: 'write', resource, label: `${name}(request)`, seq: opSeq });

        if (faults.includes('error')) {
          const fIdx = engine.policy.choose({
            kind: 'fault',
            faultType: 'error',
            task: ctx.name,
            resource,
            label: `${name}:error`,
            seq: opSeq,
            options: ['ok', 'error'],
            count: 2,
            preemptions: engine.preemptions,
            lastTaskId: engine.lastTaskId,
          });
          if (fIdx === 1) {
            engine._pushEvent(`${ctx.name}:${resource}#${opSeq}:error`);
            engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'fault', resource, text: `${callTag} failed (network error before reaching ${name})` });
            throw new Error(`${name} network error`);
          }
        }

        const result = await fn(...args);
        engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'service', resource, serviceCall: name, argsKey, argsSummary: argSummary, text: `${callTag} → ${brief(result)}` });

        // Phase 2: yield AFTER remote side effect happened, BEFORE caller receives the reply
        if (twoPhase) {
          await engine._yield({ op: 'write', resource, label: `${name}(reply)`, seq: opSeq });
        }

        if (faults.includes('timeout')) {
          const fIdx = engine.policy.choose({
            kind: 'fault',
            faultType: 'timeout',
            task: ctx.name,
            resource,
            label: `${name}:timeout`,
            seq: opSeq,
            options: ['ok', 'timeout'],
            count: 2,
            preemptions: engine.preemptions,
            lastTaskId: engine.lastTaskId,
          });
          if (fIdx === 1) {
            engine._pushEvent(`${ctx.name}:${resource}#${opSeq}:timeout`);
            engine._log({
              task: ctx.name,
              taskId: ctx.taskId,
              op: 'fault',
              resource,
              postEffectTimeout: true,
              serviceCall: name,
              argsKey,
              argsSummary: argSummary,
              text: `${name} TIMED OUT on caller (after ${name} already processed it!)`,
            });
            throw new TimeoutError(`${name} timed out`);
          }
        }

        engine._pushEvent(`${ctx.name}:${resource}#${opSeq}:ok`);
        return result;
      } finally {
        const rec = engine.startedCalls.get(callId);
        if (rec) rec.settled = true;
      }
    };
  }

  /** Public `sim` handle passed to the user's `verify(async (sim) => ...)` callback. */
  handle() {
    const engine = this;
    return {
      clock: {
        now: () => engine.now,
        sleep: (ms) => new Promise((resolve) => { engine._scheduleTimer(resolve, ms); }),
        advance: (ms) => { engine.now += Math.max(0, Number(ms) || 0); },
      },

      random: () => engine.rand(),
      uuid: () => engine.nextUUID(),

      /** 1-line wrapper for any existing mock or async function. */
      fn(func, opts = {}) {
        return engine._wrapFunction(func, opts);
      },

      /** 1-line wrapper for fetch-style HTTP handlers with readable method + URL logging. */
      fetch(handler, { name = 'fetch', faults = [], key = null, twoPhase = true } = {}) {
        return engine._wrapFunction(handler, {
          name,
          faults,
          key,
          twoPhase,
          formatArgs: (input, init) => {
            if (typeof Request !== 'undefined' && input instanceof Request) {
              return `${(init?.method ?? input.method ?? 'GET').toUpperCase()} ${input.url}`;
            }
            return `${(init?.method ?? 'GET').toUpperCase()} ${String(input)}`;
          },
        });
      },

      /**
       * Wrap an AsyncIterable (e.g. AI SSE token stream, paginated async iterator) so each
       * `.next()` pull is a controlled 2-phase async boundary with distinct per-chunk keys.
       */
      stream(iterable, { name = 'stream', faults = [], twoPhase = true } = {}) {
        const streamId = engine.nextStreamId++;
        return {
          [Symbol.asyncIterator]() {
            const rawIter = iterable[Symbol.asyncIterator]();
            let chunkIdx = 0;
            const pull = engine._wrapFunction(async () => rawIter.next(), {
              name,
              faults,
              twoPhase,
              key: (_sid, idx) => `${_sid}:${idx}`,
              formatArgs: (_sid, idx) => `#${_sid}[${idx}]`,
            });
            return {
              next: () => pull(streamId, chunkIdx++),
              return: rawIter.return ? (v) => rawIter.return(v) : undefined,
              throw: rawIter.throw ? (e) => rawIter.throw(e) : undefined,
            };
          },
        };
      },

      /** Pick a value from a finite list; the explorer checks every option. */
      choice(label, options) {
        if (!Array.isArray(options) || options.length === 0) throw new Error(`sim.choice("${label}") needs a non-empty array`);
        if (options.length === 1) return options[0];
        const optKeys = options.map((o) => keyOfSafe(o));
        const optLabels = options.map((o) => brief(o));
        const ctx = engine._currentTask();
        const choiceSeq = engine._nextOpSeq(ctx.taskId, `choice:${label}`);
        const idx = engine.policy.choose({
          kind: 'choice',
          task: ctx.name,
          label,
          seq: choiceSeq,
          options: optKeys,
          count: options.length,
          preemptions: engine.preemptions,
          lastTaskId: engine.lastTaskId,
        });
        const picked = options[idx];
        engine._pushEvent(`choice:${label}=${optKeys[idx]}`);
        engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'choice', resource: `choice:${label}`, text: `chose ${label} = ${optLabels[idx]}` });
        return picked;
      },

      /**
       * Record an externally observable state at the current point in the event sequence.
       * Used by sequence-to-observation behavioral diffing. Accepts strings or plain objects/arrays.
       */
      observe(label) {
        const val = outcomeKey(label);
        engine.outcomes.add(val);
        engine.observations.set(engine._eventKey(), val);
        return val;
      },

      /** Record that this run reached a meaningful outcome (for anti-vacuity). */
      outcome(label) {
        engine.outcomes.add(outcomeKey(label));
      },

      /** Assert a value is one of `allowed`, AND require every listed outcome to occur in at least one run. */
      expectOutcome(actual, allowed) {
        const key = outcomeKey(actual);
        const allowedKeys = allowed.map(outcomeKey);
        if (!allowedKeys.includes(key)) {
          throw new Error(`Expected outcome to be one of [${allowed.map((x) => brief(x)).join(', ')}], got ${brief(actual)}`);
        }
        engine.outcomes.add(key);
        engine.observations.set(engine._eventKey(), key);
        if (!engine.expectedOutcomes) engine.expectedOutcomes = new Set(allowedKeys);
        else for (const a of allowedKeys) engine.expectedOutcomes.add(a);
      },

      /** Keyed deterministic async store (like an in-memory DB / KV / state table). */
      store(initial = {}, { name = 'db' } = {}) {
        const data = structuredClone(initial);
        return {
          async get(key) {
            const k = String(key);
            await engine._yield({ op: 'read', resource: `${name}:${k}`, label: `read ${k}` });
            const val = data[k] === undefined ? undefined : structuredClone(data[k]);
            const ctx = engine._currentTask();
            engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'read', resource: `${name}:${k}`, key: k, text: `read ${k} → ${brief(val)}` });
            return val;
          },
          async has(key) {
            const k = String(key);
            await engine._yield({ op: 'read', resource: `${name}:${k}`, label: `has ${k}` });
            const exists = k in data;
            const ctx = engine._currentTask();
            engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'read', resource: `${name}:${k}`, key: k, text: `has ${k} → ${exists}` });
            return exists;
          },
          async keys() {
            await engine._yield({ op: 'read', resource: `${name}:*`, label: `keys ${name}` });
            const list = Object.keys(data);
            const ctx = engine._currentTask();
            engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'read', resource: `${name}:*`, text: `keys ${name} → ${brief(list)}` });
            return list;
          },
          async set(key, value) {
            const k = String(key);
            const copy = structuredClone(value);
            await engine._yield({ op: 'write', resource: `${name}:${k}`, label: `write ${k}` });
            data[k] = copy;
            const ctx = engine._currentTask();
            engine._pushEvent(`${ctx.name}:write:${k}`);
            engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'write', resource: `${name}:${k}`, key: k, text: `wrote ${k} = ${brief(copy)}` });
            return structuredClone(copy);
          },
          async delete(key) {
            const k = String(key);
            await engine._yield({ op: 'write', resource: `${name}:${k}`, label: `delete ${k}` });
            const existed = k in data;
            delete data[k];
            const ctx = engine._currentTask();
            engine._pushEvent(`${ctx.name}:delete:${k}`);
            engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'write', resource: `${name}:${k}`, key: k, text: `deleted ${k}` });
            return existed;
          },
          /** Atomic compare-and-set / transaction helper. */
          async atomic(key, updater) {
            const k = String(key);
            await engine._yield({ op: 'write', resource: `${name}:${k}`, label: `atomic ${k}` });
            const cur = data[k] === undefined ? undefined : structuredClone(data[k]);
            const res = updater(cur);
            if (res && typeof res === 'object' && ('next' in res || 'result' in res)) {
              if ('next' in res && res.next !== undefined) data[k] = structuredClone(res.next);
              const ctx = engine._currentTask();
              engine._pushEvent(`${ctx.name}:atomic:${k}`);
              engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'write', resource: `${name}:${k}`, key: k, text: `atomic ${k} → ${brief(res.result ?? res.next)}` });
              return res.result;
            }
            data[k] = structuredClone(res);
            const ctx = engine._currentTask();
            engine._pushEvent(`${ctx.name}:atomic:${k}`);
            engine._log({ task: ctx.name, taskId: ctx.taskId, op: 'write', resource: `${name}:${k}`, key: k, text: `atomic ${k} = ${brief(res)}` });
            return structuredClone(res);
          },
          /** Synchronous peek for end-of-test assertions (does not yield). */
          peek(key) {
            return data[String(key)] === undefined ? undefined : structuredClone(data[String(key)]);
          },
          snapshot() {
            return structuredClone(data);
          },
        };
      },

      /**
       * Wrap an async/sync external service boundary (e.g. Stripe, tool runner, API)
       * with 2-phase yields (before request + after side-effect/before reply) and optional fault injection.
       */
      service(impl, { name = 'service', faults = {}, key = null, twoPhase = true } = {}) {
        const wrapped = {};
        for (const prop of Object.keys(impl)) {
          const val = impl[prop];
          if (typeof val !== 'function' || prop === 'snapshot') {
            wrapped[prop] = val;
            continue;
          }
          const methodFaults = Array.isArray(faults) ? faults : (faults[prop] ?? []);
          wrapped[prop] = engine._wrapFunction((...args) => val.apply(impl, args), {
            name: `${name}.${prop}`,
            faults: methodFaults,
            key,
            twoPhase,
          });
        }
        return wrapped;
      },

      /**
       * Run multiple async workflows concurrently under deterministic scheduling.
       * Accepts either `{ pay: () => ..., webhook: () => ... }` or `[fn1, fn2]`.
       */
      async concurrent(tasksInput) {
        const entries = Array.isArray(tasksInput)
          ? tasksInput.map((fn, i) => [fn.name || `task${i + 1}`, fn])
          : Object.entries(tasksInput);

        const activeEntries = entries.filter(([name]) => !engine.policy.excludedTasks?.has(name));
        if (activeEntries.length === 0) return [];
        engine.concurrentTaskCount = Math.max(engine.concurrentTaskCount, activeEntries.length);
        const blockIdx = ++engine.concurrentBlockSeq;
        const boundaryYieldsBefore = engine.boundaryYieldCount;

        engine.activeConcurrent = true;
        const results = new Array(activeEntries.length);
        let uncaught = null;
        const blockTasks = [];

        const promises = activeEntries.map(([name, fn], idx) => {
          const taskId = `t${blockIdx}_${idx}:${name}`;
          const meta = { id: taskId, name, done: false, steps: 0, error: null };
          engine.tasks.set(taskId, meta);
          blockTasks.push(meta);
          return als.run({ runId: engine.runId, taskId, name }, async () => {
            try {
              // Yield once before running synchronous task preambles so sync actions
              // (stop(), cancel(), edit(), dispatch()) naturally interleave at every async boundary.
              if (activeEntries.length > 1) {
                await engine._yield({ op: 'start', resource: `task:${name}`, label: 'start' });
              }
              results[idx] = await fn();
            } catch (err) {
              meta.error = err;
              if (!uncaught) uncaught = { task: name, error: err };
            } finally {
              meta.done = true;
            }
          });
        });

        try {
          await flushMicrotasks();

          while (blockTasks.some((t) => !t.done) || engine.ready.length > 0) {
            if (engine.yieldCount >= engine.maxYields) {
              throw new Error(`Exceeded maxYields (${engine.maxYields}) — possible infinite loop or livelock`);
            }

            const anyTaskPending = blockTasks.some((t) => !t.done);
            const activeTimers = anyTaskPending ? engine.timers.filter((t) => !t.cancelled) : [];
            const hasReady = engine.ready.length > 0;
            const earliestTimerAt = activeTimers.length ? Math.min(...activeTimers.map((t) => t.at)) : Infinity;
            const dueTimers = activeTimers.filter((t) => t.at === earliestTimerAt);

            if (!hasReady && activeTimers.length === 0) {
              const stuck = blockTasks.filter((t) => !t.done).map((t) => t.name);
              throw new UncontrolledWaitError(
                `Task(s) [${stuck.join(', ')}] are waiting on an operation reachgate does not control (an unwrapped timer, network call, or unresolved Promise). Wrap external boundaries with sim.fn(), sim.service(), sim.clock, or pass --capture-globals.`,
                stuck,
              );
            }

            const candidates = [
              ...engine.ready.map((item, i) => ({ kind: 'yield', index: i, item })),
              ...(dueTimers.length ? [{ kind: 'timer', timer: dueTimers[0] }] : []),
            ];

            let chosenIdx = 0;
            if (candidates.length > 1) {
              const lastStillReady = engine.lastTaskId != null && candidates.some((c) => c.kind === 'yield' && c.item.taskId === engine.lastTaskId);
              chosenIdx = engine.policy.choose({
                kind: 'schedule',
                candidates: candidates.map((c) =>
                  c.kind === 'yield'
                    ? { taskId: c.item.taskId, task: c.item.task, op: c.item.op, resource: c.item.resource, label: c.item.label, seq: c.item.seq }
                    : { taskId: `timer:${c.timer.id}`, task: 'clock', op: 'timer', resource: 'clock', label: c.timer.label, seq: c.timer.id },
                ),
                count: candidates.length,
                lastTaskId: engine.lastTaskId,
                lastStillReady,
                preemptions: engine.preemptions,
              });
            }

            const chosen = candidates[chosenIdx];
            engine.yieldCount++;

            if (chosen.kind === 'timer') {
              engine.boundaryYieldCount++;
              const timer = chosen.timer;
              timer.cancelled = true;
              const jumped = timer.at - engine.now;
              engine.now = timer.at;
              engine._pushEvent(`clock:${timer.label}`);
              engine._log({ task: 'clock', taskId: 'clock', op: 'timer', resource: 'clock', text: `clock advanced +${jumped}ms → fired ${timer.label}` });
              if (engine.lastTaskId != null && engine.ready.some((r) => r.taskId === engine.lastTaskId)) {
                engine.preemptions++;
              }
              engine.lastTaskId = 'clock';
              als.run({ runId: engine.runId, taskId: timer.taskId, name: timer.task }, () => timer.fn());
              await flushMicrotasks();
            } else {
              const [item] = engine.ready.splice(chosen.index, 1);
              if (item.op === 'start') engine._pushEvent(`${item.task}:start`);
              else engine.boundaryYieldCount++;
              const lastStillReady = engine.lastTaskId != null && engine.lastTaskId !== item.taskId && engine.ready.some((r) => r.taskId === engine.lastTaskId);
              if (lastStillReady) engine.preemptions++;
              engine.lastTaskId = item.taskId;
              const meta = engine.tasks.get(item.taskId);
              if (meta) meta.steps++;
              item.resolve({ fault: null });
              await flushMicrotasks();
            }
          }

          await Promise.all(promises);
        } finally {
          engine.activeConcurrent = false;
        }

        if (activeEntries.length >= 2) {
          engine.concurrentBlocks.push({
            id: `${blockIdx}:${activeEntries.map(([n]) => n).join(',')}`,
            tasks: activeEntries.map(([n]) => n),
            yields: engine.boundaryYieldCount - boundaryYieldsBefore,
          });
        }

        if (uncaught) throw uncaught.error;
        return results;
      },
    };
  }
}

/** Run `fn(sim)` once under a given policy. Global hooks are opt-in (`captureGlobals: true`). */
export async function runOnce(fn, policy, options = {}) {
  const engine = new SimEngine(policy, options);
  const restore = options.captureGlobals ? installAmbientHooks(engine) : null;
  const trap = registerRunRejectionTrap(engine.runId);

  let error = null;
  try {
    await als.run({ runId: engine.runId, taskId: 'main', name: 'main' }, () => fn(engine.handle()));
  } catch (err) {
    error = err;
  } finally {
    // Give Node one immediate turn so fire-and-forget promise rejections surface before finalizing.
    try {
      await flushMicrotasks();
    } finally {
      trap.release();
      if (restore) restore();
    }
  }
  if (!error && trap.map.size > 0) {
    const first = trap.map.values().next().value;
    error = first instanceof Error ? first : new Error(`Unhandled promise rejection: ${String(first)}`);
  }
  const settledCalls = [...engine.startedCalls.values()].filter((c) => c.settled).map((c) => ({ key: c.key, label: c.label }));
  const unsettledCalls = [...engine.startedCalls.values()].filter((c) => !c.settled).map((c) => ({ key: c.key, label: c.label }));
  return {
    ok: !error,
    error,
    trace: engine.trace,
    outcomes: [...engine.outcomes],
    expectedOutcomes: engine.expectedOutcomes ? [...engine.expectedOutcomes] : [],
    observations: engine.observations,
    settledCalls,
    unsettledCalls,
    concurrentBlocks: engine.concurrentBlocks,
    preemptions: engine.preemptions,
    yields: engine.yieldCount,
    concurrentTaskCount: engine.concurrentTaskCount,
    tasks: [...engine.tasks.values()].map((t) => t.name),
  };
}

/**
 * Inspect a failing trace and return a crisp, strictly evidence-based 1-line summary
 * of the observed pattern (never invents causes beyond what was actually recorded).
 */
export function diagnoseFailure(run) {
  if (run.error instanceof UncontrolledWaitError) {
    return `Task(s) [${run.error.waiting.join(', ')}] waited on an async operation outside reachgate's control (unwrapped timer/I/O or an unresolved Promise).`;
  }
  if (run.error instanceof DeadlockError) {
    return `Tasks [${run.error.waiting.join(', ')}] got stuck waiting with nothing left to resume them.`;
  }
  if (run.error instanceof ReplayDivergedError) {
    return 'The code changed so the recorded replay step is no longer offered at this point.';
  }
  const trace = run.trace;

  const timeoutIdx = trace.findIndex((e) => e.postEffectTimeout);
  if (timeoutIdx !== -1) {
    const t = trace[timeoutIdx];
    const laterSameService = trace.slice(timeoutIdx + 1).find((e) => e.op === 'service' && e.serviceCall === t.serviceCall);
    if (laterSameService) {
      const sameArgs = t.argsKey != null && laterSameService.argsKey === t.argsKey;
      return sameArgs
        ? `Observed: ${t.serviceCall} timed out after running remotely, and ${laterSameService.task}() called ${t.serviceCall} again with the same arguments.`
        : `Observed: ${t.serviceCall} timed out after running remotely, and ${laterSameService.task}() called ${t.serviceCall} again with different arguments.`;
    }
    const laterWrite = trace.slice(timeoutIdx + 1).find((e) => e.op === 'write' && e.taskId !== t.taskId);
    if (laterWrite) {
      return `Observed: ${t.serviceCall} timed out after running remotely, then ${laterWrite.task}() wrote "${laterWrite.key}".`;
    }
  }

  const lastReadByTaskKey = new Map();
  const wroteAfterRead = new Map();
  for (const e of trace) {
    if (e.op === 'read' && e.key) {
      lastReadByTaskKey.set(`${e.taskId}|${e.key}`, e);
    } else if (e.op === 'write' && e.key) {
      for (const [tk, readEvent] of lastReadByTaskKey.entries()) {
        const [otherTaskId, k] = tk.split('|');
        if (k === e.key && otherTaskId !== e.taskId) {
          wroteAfterRead.set(tk, { readEvent, writer: e });
        }
      }
      const hit = wroteAfterRead.get(`${e.taskId}|${e.key}`);
      if (hit) {
        return `Observed stale-read overlap: ${hit.readEvent.task}() read "${e.key}", ${hit.writer.task}() wrote "${e.key}", then ${e.task}() wrote "${e.key}".`;
      }
    }
  }

  const concurrentReads = new Map();
  for (const e of trace) {
    if (e.op === 'read' && e.key) {
      const prev = concurrentReads.get(e.key);
      if (prev && prev.taskId !== e.taskId) {
        return `Observed overlapping reads: ${prev.task}() and ${e.task}() both read "${e.key}" before either wrote to it.`;
      }
      concurrentReads.set(e.key, e);
    }
  }

  return null;
}
