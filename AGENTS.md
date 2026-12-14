# AGENTS.md: working on reachgate as a coding agent

reachgate is a compiler-style async race, fault, and behavioral diff verifier for JavaScript and TypeScript.

## Setup

- Node.js 20+ (Node 22.6+ for native `.ts` execution). Run `npm install`, which installs dev dependencies only (`eslint`).
  reachgate has **zero runtime dependencies**; keep it that way.
- `npm test` runs the suite (`node --test test/*.test.mjs`).
- `npm run lint` runs `eslint .`.
- `npm run bench` regenerates `docs/benchmarks.md` and `bench/results.json`.

## Before calling a change done

1. `npm test` and `npm run lint` pass.
2. If you touched `src/sim.mjs`, `src/explore.mjs`, `src/diff.mjs`, or `src/report.mjs`, verify every example in `examples/` (buggy fails with exit 1, fixed passes with exit 0, budget cap reports `INCOMPLETE` with exit 3).
3. If you changed CLI options, output, or exit codes, update `docs/cli.md`, `README.md`, `skills/reachgate/SKILL.md`, and `index.d.ts` together.
4. If you changed performance-relevant code, rerun `npm run bench` and commit the updated `docs/benchmarks.md`.

## Rules that keep the tool honest

- **Zero unsafe speculative pruning.** Never skip schedule branches based on partial state hashes unless proven sound against a brute-force differential test suite.
- **Unmeasured = INCOMPLETE (exit 3), never PASS (exit 0).** Hitting `maxSchedules`, leaving a started async call permanently unsettled, non-deterministic double-replay, or a diverged semantic replay must exit 3, never 0.
- **Keep replay steps semantic.** Replays must verify that each recorded step is still offered by the code and report `ReplayDivergedError` if not.
- **No global mutation by default.** Virtual time and randomness live on `sim`; global patching is strictly opt-in (`captureGlobals: true`).
- **Node 20+ compatible core.** Keep `src/`, `bin/`, and `test/` free of Node-22-only runtime globals (such as `Promise.withResolvers`) so CI stays green on Node 20 and 22+.

## Layout

See `docs/architecture.md`. In short: `src/` holds the library and CLI, `bin/` the CLI executable, `templates/` the `init` starters (`.mjs` and `.ts`), `examples/` four real-world async examples (`checkout-race`, `agent-orchestrator`, `history-loader`, `lease-expiry`), `bench/` the benchmark runner, and `skills/reachgate/` the agent skill.

## Commits

No `Co-Authored-By` lines. Make clean, well-scoped commits explaining what changed and why.
