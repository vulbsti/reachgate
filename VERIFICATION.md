# Verification

## Release checks

- Run `npm test` and `npm run lint`. On 2026-12-27 all 45 tests passed on Node 22.23.2 and 26.9.0. Node 20.20.2 passed 44 with the expected native TypeScript skip.
- Run `npm run bench` for the [nine CLI cases](docs/benchmarks.md). These timings describe small examples.
- [Agent trials](docs/evaluation/results.md) measure application behavior and effort separately. The [follow-up study](docs/evaluation/discovery.md) checks discovery and whether retained tests catch regressions. The evaluation projects have their own dependencies and are outside this suite.

## Claims → Evidence

| Claim | Evidence |
| --- | --- |
| Setup leaves dependencies alone. Its examples catch late version assignment, lost writes, missed cancellation and disabled delivery | [Workflow tests](test/workflow.test.mjs), [CLI setup test](test/cli.test.mjs) |
| Explicit inputs, changes to execution order and injected faults count only when tried | [Search and replay](test/core.test.mjs), [report](test/behavior-report.test.mjs), [CLI JSON](test/cli.test.mjs) |
| Behavior reports use fresh records and expose observed skips, failures, retries, replays, explicit gaps and incomplete runs | [Report tests](test/behavior-report.test.mjs) |
| A boolean, number, null or object cannot meet an expectation for its text representation | [Outcome and diff regressions](test/diff.test.mjs) |
| Exact bounded exploration with zero unsafe pruning | `test/core.test.mjs`: *exact exploration checks all 4 of 4 independent sim.choice combinations* |
| Unmeasured execution (budget cap, unsettled calls, uncontrolled waits, 0-yield `sim.concurrent` blocks, non-determinism) returns `INCOMPLETE` (exit 3), never `PASS` | `test/core.test.mjs`: *hitting maxSchedules returns INCOMPLETE*, *abandoned unsettled async call returns INCOMPLETE*, *completeness: repeated unsettled call, direct replay unsettled call, and mixed controlled/uncontrolled concurrent blocks all return INCOMPLETE*, *double-replay determinism check catches hidden external state honestly*; `test/cli.test.mjs`: `--max-schedules 1` exits 3 |
| Unified operation identity keeps semantic replay intact across reordered `Promise.all` requests, distinct long choices, and strict check lookup / error matching | `test/core.test.mjs`: *unified op identity: reordered Promise.all requests preserve semantic replay & long choice options do not collide*, *diagnoseFailure distinguishes sim.fetch bodies and replay preserves captureGlobals + rejects early crash / error mismatch*; `test/cli.test.mjs`: *CLI replay rejects renamed checks and flags different failure errors* |
| Sequence → observation diff catches subtle regressions without invariants and never masks incomplete base/head or renamed ops | `test/diff.test.mjs`: *sequence->observation diff catches BOTH history-loader race bugs with zero invariants*, *compareBehavioralDiff catches inverted batch order and refuses PASS on incomplete base, renamed ops, or budget-capped diverged head* |
| Git-native `reachgate diff --base main` isolates npm workspace symlinks, supports Day-1 uncommitted check files, and cleans up its worktree | `test/diff.test.mjs`: *git-native `reachgate diff --base main` resolves bare `reachgate` package imports*, *isolates workspace symlinks and supports Day-1 uncommitted check files* |
| Witness recovery avoids false `FAIL` while preserving `INCOMPLETE` when `maxSchedules` cuts search short | `test/diff.test.mjs`: *compareBehavioralDiff never erases INCOMPLETE when maxSchedules cuts search short (even if witnesses recover)* |
| Virtual clock races multi-second TTLs in milliseconds without mutating globals by default | `test/core.test.mjs`: *virtual clock races 30s timeouts in <500ms without mutating globals by default*; `test/examples.test.mjs`: `lease-expiry` |
| `exportTest` emits runnable replay regression tests (fails on bug, passes on fix) and explicit failing scaffolds; `trace.html` has zero CDNs | `test/core.test.mjs`: *exportTest never fake-passes: standalone scaffold fails until wired, replay test fails on bug and passes on fix* |
| `--json` stdout stays valid JSON even with synchronous or delayed application `console.log` output | `test/cli.test.mjs`: *CLI --json isolates stdout from application console.log so output stays valid JSON* |
| All 4 real-world examples verified (buggy fails, fixed passes, sneaky fails anti-vacuity) | `test/examples.test.mjs` (`checkout-race`, `agent-orchestrator`, `history-loader`, `lease-expiry`) |
| Native `.ts` check files load cleanly on Node 22.6+ | `test/core.test.mjs`: *native TypeScript check file loads cleanly on Node 22.6+* |
| Zero runtime dependencies | `package.json` has no `dependencies` field |
