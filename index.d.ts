export type Verdict = 'pass' | 'fail' | 'incomplete';
export type FaultKind = 'timeout' | 'error';

export interface SimClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  advance(ms: number): void;
}

export interface SimStore<T = Record<string, any>> {
  get<K extends keyof T & string>(key: K): Promise<T[K] | undefined>;
  get(key: string): Promise<any>;
  has(key: string): Promise<boolean>;
  keys(): Promise<string[]>;
  set<K extends keyof T & string>(key: K, value: T[K]): Promise<T[K]>;
  set(key: string, value: any): Promise<any>;
  delete(key: string): Promise<boolean>;
  atomic<R = any>(key: string, updater: (cur: any) => { next?: any; result: R } | any): Promise<R>;
  peek<K extends keyof T & string>(key: K): T[K] | undefined;
  peek(key: string): any;
  snapshot(): T;
}

export interface WrapFunctionOptions {
  name?: string;
  faults?: FaultKind[];
  key?: (...args: any[]) => string;
  twoPhase?: boolean;
  formatArgs?: (...args: any[]) => string;
}

export interface WrapServiceOptions {
  name?: string;
  faults?: FaultKind[] | Record<string, FaultKind[]>;
  key?: (...args: any[]) => string;
  twoPhase?: boolean;
}

export interface SimHandle {
  clock: SimClock;
  random(): number;
  uuid(): string;
  fn<F extends (...args: any[]) => any>(func: F, opts?: WrapFunctionOptions): (...args: Parameters<F>) => Promise<Awaited<ReturnType<F>>>;
  fetch<F extends (...args: any[]) => any>(handler: F, opts?: Omit<WrapFunctionOptions, 'formatArgs'>): (...args: Parameters<F>) => Promise<Awaited<ReturnType<F>>>;
  stream<T>(iterable: AsyncIterable<T>, opts?: { name?: string; faults?: FaultKind[]; twoPhase?: boolean }): AsyncIterable<T>;
  choice<T>(label: string, options: readonly T[]): T;
  /** Record an observation. Non-string values and lookalike text have different outcome keys. */
  observe(label: unknown): string;
  outcome(label: unknown): void;
  /** Require membership now and every listed outcome across exploration, e.g. both interruption points and ordinary completion. */
  expectOutcome<T>(actual: T, allowed: readonly T[]): void;
  store<T extends Record<string, any> = Record<string, any>>(initial?: T, opts?: { name?: string }): SimStore<T>;
  service<T extends Record<string, any>>(impl: T, opts?: WrapServiceOptions): T;
  concurrent(tasks: Record<string, () => Promise<any> | any> | Array<() => Promise<any> | any>): Promise<any[]>;
}

/** Options for checks that import Reachgate. The setup command only installs agent instructions. */
export interface VerifyOptions {
  /** Dependency or environment assumptions to show with this check in reachgate report. */
  assumptions?: readonly string[];
  /** Explicitly unverified behavior. Marks the report incomplete without changing the assertion. */
  gaps?: readonly string[];
  maxPreemptions?: number;
  maxSchedules?: number;
  maxFaultsPerRun?: number;
  seed?: number;
  captureGlobals?: boolean;
  coverage?: boolean;
  shrink?: boolean;
  shrinkTasks?: boolean;
  verifyDeterminism?: boolean;
  checkMissingOutcomes?: boolean;
  /** Raw expected values, compared using the same keys as sim.outcome(). */
  expectOutcomes?: readonly unknown[];
  replay?: string | SemanticSchedule;
  cwd?: string;
  ignoreCoverage?: string[];
}

export interface SemanticStep {
  kind: 'schedule' | 'fault' | 'choice';
  task?: string;
  op?: string;
  resource?: string;
  label: string;
  seq?: number;
  option?: string;
}

export interface SemanticSchedule {
  seed?: number;
  check?: string;
  captureGlobals?: boolean;
  expectedError?: string;
  steps?: SemanticStep[];
  choices?: number[];
  excludedTasks?: string[];
}

export interface TraceEvent {
  task: string;
  taskId: string;
  op: string;
  resource: string;
  text: string;
  key?: string;
  time: number;
  eventSeq: string;
  postEffectTimeout?: boolean;
  serviceCall?: string;
}

export interface FileCoverage {
  file: string;
  covered: number;
  total: number;
  percent: number;
  uncoveredLines: number[];
  uncalledFunctions: Array<{ name: string; line: number }>;
}

export interface VerifyFailure {
  error: unknown;
  run: {
    ok: boolean;
    error: unknown;
    trace: TraceEvent[];
    outcomes: string[];
    preemptions: number;
    yields: number;
    tasks: string[];
  };
  schedule: SemanticSchedule;
  reproducible: boolean;
  shrunk: boolean;
}

export interface VerifyResult {
  name: string;
  ok: boolean;
  verdict: Verdict;
  replayed: boolean;
  diverged: boolean;
  errorMismatch: { expected: string; actual: string } | null;
  schedulesRun: number;
  /** Kinds of alternative actually tried during search. A single replay tries no alternatives. */
  varied: SemanticStep['kind'][];
  maxPreemptions: number;
  maxFaultsPerRun: number;
  exhaustive: boolean;
  stoppedBy: string;
  incompleteReasons: string[];
  neverSettledCalls: string[];
  ms: number;
  failure: VerifyFailure | null;
  replayToken: string | null;
  replayFile?: string;
  outcomes: Record<string, SemanticSchedule>;
  sequenceObservations: Record<string, { values: string[]; schedule: SemanticSchedule }>;
  expectedOutcomes: string[];
  missingOutcomes: string[];
  coverage: FileCoverage[] | null;
  text: string;
}

export interface BehaviorChange {
  sequence: string;
  before: string;
  after: string;
  schedule: SemanticSchedule;
}

export interface LostOutcome {
  outcome: string;
  baseSchedule: SemanticSchedule;
  diverged: boolean;
  replayError: string | null;
  replayOutcomes: string[];
  replayTrace: TraceEvent[];
}

export interface BehavioralDiff {
  name: string;
  ok: boolean;
  verdict: Verdict;
  head: VerifyResult;
  incompleteReasons: string[];
  lostOutcomes: LostOutcome[];
  unverifiedOutcomes: Array<{ outcome: string; replayError: string }>;
  recoveredOutcomes: string[];
  addedOutcomes: string[];
  behaviorChanges: BehaviorChange[];
  unmatchedSequences: Array<{ sequence: string; before: string }>;
  stillMissingExpected: string[];
  text: string;
}

export interface CheckDescriptor {
  name: string;
  fn: (sim: SimHandle) => Promise<void> | void;
  options?: VerifyOptions;
}

export class TimeoutError extends Error {
  code: string;
}
export class DeadlockError extends Error {
  waiting: string[];
}
export class UncontrolledWaitError extends Error {
  waiting: string[];
}
export class ReplayDivergedError extends Error {
  step: number;
  expected: string;
  offered: string[];
}
export class LoadError extends Error {
  usage: boolean;
}

/** Standalone CLI exit codes. Project test runners interpret thrown errors themselves. */
export const EXIT: { readonly PASS: 0; readonly FAIL: 1; readonly USAGE: 2; readonly INCOMPLETE: 3 };
export const EXPLORE_DEFAULTS: Required<Pick<VerifyOptions, 'maxPreemptions' | 'maxSchedules' | 'maxFaultsPerRun' | 'seed' | 'captureGlobals' | 'coverage' | 'shrink' | 'shrinkTasks' | 'verifyDeterminism' | 'checkMissingOutcomes'>>;
export const SNAPSHOT_FORMAT: 2;

export function verify(name: string, fn: (sim: SimHandle) => Promise<void> | void, options?: VerifyOptions): Promise<VerifyResult>;
/** Throws ReachgateFailureError or ReachgateIncompleteError for non-passing checks. */
export function assertVerified(name: string, fn: (sim: SimHandle) => Promise<void> | void, options?: VerifyOptions): Promise<VerifyResult>;
export function defineCheck(name: string, fn: (sim: SimHandle) => Promise<void> | void, options?: VerifyOptions): CheckDescriptor;
export function defineSuite(checks: CheckDescriptor[] | Record<string, ((sim: SimHandle) => Promise<void> | void) | CheckDescriptor>): CheckDescriptor[];
export function compareBehavioralDiff(name: string, baseResult: VerifyResult, headFn: (sim: SimHandle) => Promise<void> | void, options?: VerifyOptions): Promise<BehavioralDiff>;
export function exportTest(
  name: string,
  resultOrReplay: VerifyResult | Record<string, any>,
  options?: { format?: 'node' | 'vitest'; mode?: 'auto' | 'replay' | 'standalone'; source?: string; reachgateImport?: string },
): string;
export function renderTraceHtml(results: VerifyResult[], options?: { title?: string }): string;
export function encodeSchedule(schedule: SemanticSchedule): string;
export function decodeSchedule(token: string): SemanticSchedule;
export function formatResult(name: string, result: VerifyResult): string;
export function formatDiff(name: string, diff: BehavioralDiff): string;
export function diagnoseFailure(run: VerifyFailure['run']): string | null;
/** Import from reachgate/node-test. */
export function verifyTest(name: string, fn: (sim: SimHandle) => Promise<void> | void, options?: VerifyOptions): any;
/** Import from reachgate/vitest and pass Vitest or ESM-capable Jest test. */
export function createVerifyTest(runnerTest: (name: string, fn: () => Promise<void>) => any): (name: string, fn: (sim: SimHandle) => Promise<void> | void, options?: VerifyOptions) => any;
