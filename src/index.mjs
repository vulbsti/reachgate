// Public library entry point for reachgate.
export { verify, assertVerified, defineCheck, defineSuite } from './verify.mjs';
export { compareBehavioralDiff, diffGit, SNAPSHOT_FORMAT } from './diff.mjs';
export { exploreSchedules, replaySchedule, EXPLORE_DEFAULTS } from './explore.mjs';
export { exportTest } from './export-test.mjs';
export { renderTraceHtml } from './trace-html.mjs';
export {
  SimEngine,
  runOnce,
  diagnoseFailure,
  TimeoutError,
  DeadlockError,
  UncontrolledWaitError,
  ReplayDivergedError,
} from './sim.mjs';
export {
  EXIT,
  exitCodeOf,
  encodeSchedule,
  decodeSchedule,
  formatResult,
  formatDiff,
  suiteMarkdown,
  gitDiffMarkdown,
  replayArtifact,
} from './report.mjs';
export { loadChecks, readConfig, LoadError } from './load.mjs';
export { rng } from './rng.mjs';
export { canonical, digest } from './canonical.mjs';
