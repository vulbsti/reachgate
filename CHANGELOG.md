# Changelog

All notable changes to reachgate are documented here.

## Unreleased

- `reachgate setup` installs agent guidance for tracing a user-visible result through pending operations and checking what survives the next action.
- `reachgate report` runs the current suite and lists named checks, their sources and optional assumptions and gaps. No saved results are reused.
- `verify`, `run` and `report` distinguish alternatives actually tried (`varied`) from the configured limits. A single replay no longer describes a full search.
- Outcome comparisons distinguish JSON values from similarly formatted strings, including `false` and `"false"`. Reports use `value:` for non-string values and escape string labels starting with `value:` or `string:` with a leading `string:`. Pass raw values to `expectOutcomes`.
- Concurrent tasks can start in either order. Synchronous actions and queued work from background calls participate in exploration. `sim.stream` controls pulls from an async iterable. Recheck any existing test that assumes object key order.

## [0.2.0] - 2026-12-14

Complete architectural rewrite from synchronous JSON state-machine exploration to a **compiler-style async race, fault, and behavioral diff verifier** for JavaScript & TypeScript:

- **Deterministic async runtime (`src/sim.mjs`):** `sim.concurrent`, `sim.store` (with `atomic`, `get`, `set`, `has`, `keys`, `delete`, `peek`), 1-line `sim.fn` / `sim.fetch` / `sim.service` wrappers with 2-phase yields (before request and after side effect / before reply) and `timeout` / `error` fault injection, scoped `sim.clock` / `sim.random` / `sim.uuid` (opt-in `captureGlobals`), `AsyncLocalStorage` auto-attribution, deadlock detection, and root-cause failure diagnosis.
- **Exact bounded schedule explorer (`src/explore.mjs`):** Iterative preemption-bounded exploration with zero speculative pruning, honest 3-state verdicts (`PASS` / `FAIL` / `INCOMPLETE` on budget caps or permanently unsettled calls), semantic replay steps (`ReplayDivergedError`), sound fault+preemption shrinking (opt-in task dropping), and mandatory double-replay determinism verification.
- **Sequence → observation behavioral diff (`src/diff.mjs`):** `compareBehavioralDiff` and git-native `reachgate diff --base <ref>` (temporary worktree, no committed baseline file) comparing both outcome reachability (with witness-replay recovery) and observations at identical event sequences.
- **Developer experience:** First-class `reachgate/node-test` and `reachgate/vitest` adapters, native `.ts` loading on Node 22.6+, zero-dependency V8 coverage reporting (`src/coverage.mjs`), self-contained interactive swimlane trace viewer `.reachgate/trace.html` (`src/trace-html.mjs`), and standalone zero-dependency regression test export (`reachgate export-test`).
- **Real-world examples:** Replaced toy demos with `checkout-race`, `agent-orchestrator` (2 parallel tools + cancel), `history-loader` (T3 Code PR #48541 pattern), and `lease-expiry` (virtual clock TTL).

## [0.1.0] - 2026-11-06

Initial release (synchronous BFS / Go-Explore explicit-state verifier with JSON baseline diff and Python stdio adapter).
