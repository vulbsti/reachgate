# Verification

Every core guarantee of reachgate 0.2.0 mapped directly to automated tests and benchmarks.

## Test & lint status

- `npm test` (`node --test test/*.test.mjs`): **22 tests passing**
- `npm run lint` (`eslint .`): **clean**
- `npm run bench` (`node bench/run.mjs`): **9 CLI benchmark rows generated** in [docs/benchmarks.md](docs/benchmarks.md)

## Claims → Evidence

| Claim | Evidence |
| --- | --- |
| Exact bounded exploration with zero unsafe pruning | `test/core.test.mjs`: *exact exploration checks all 4 of 4 independent sim.choice combinations* |
| Budget cap and abandoned async calls return `INCOMPLETE` (exit 3), never `PASS` | `test/core.test.mjs`: *hitting maxSchedules returns INCOMPLETE*, *abandoned unsettled async call returns INCOMPLETE*; `test/cli.test.mjs`: `--max-schedules 1` exits 3 |
| Semantic replay reproduces failures and rejects incompatible refactored code | `test/core.test.mjs`: *semantic replay reproduces exact bug and rejects incompatible changed code*; `test/cli.test.mjs`: `replay` exits 0 on buggy, 3 on diverged |
| Sequence → observation diff catches subtle regressions without invariants | `test/diff.test.mjs`: *sequence->observation diff catches BOTH history-loader race bugs with zero invariants* |
| Git-native `reachgate diff --base main` works on a real git repo and cleans up its worktree | `test/diff.test.mjs`: *git-native `reachgate diff --base main` detects behavioral regressions in a real git repo and cleans up worktree* |
| Witness recovery prevents false failures on tight budgets | `test/diff.test.mjs`: *compareBehavioralDiff passes identical code even with expectOutcome + tight maxSchedules: 1* |
| Virtual clock races multi-second TTLs in milliseconds without mutating globals | `test/core.test.mjs`: *virtual clock races 30s timeouts in <500ms without mutating globals*; `test/examples.test.mjs`: `lease-expiry` |
| Deadlock and hidden-state nondeterminism caught honestly | `test/core.test.mjs`: *deadlock detection catches stuck promises*, *double-replay determinism check catches hidden external state* |
| `exportTest` emits runnable zero-reachgate regression tests; `trace.html` has zero CDNs | `test/core.test.mjs`: *exportTest generates executable zero-reachgate regression tests and renderTraceHtml produces self-contained HTML* |
| All 4 real-world examples verified (buggy fails, fixed passes, sneaky fails anti-vacuity) | `test/examples.test.mjs` (`checkout-race`, `agent-orchestrator`, `history-loader`, `lease-expiry`) |
| Native `.ts` check files load cleanly on Node 22.6+ | `test/core.test.mjs`: *native TypeScript check file loads cleanly on Node 22.6+* |
| Zero runtime dependencies | `package.json` has no `dependencies` field |
