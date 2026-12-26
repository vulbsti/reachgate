# CLI reference

```text
reachgate <command> [options]
```

## Commands

### `reachgate setup`

Run `npx github:vulbsti/reachgate setup` from the project root to install just the instructions. If the project already has Reachgate, use `npx reachgate setup` to match the installed version. Setup copies the skill and patterns to `.claude/skills/reachgate/` when `.claude/` exists, otherwise to `.agents/skills/reachgate/`. It updates a managed section in existing `AGENTS.md` and `CLAUDE.md` files, creating `AGENTS.md` if neither exists. Rerun to refresh the copies. It does not change dependencies, add tests or run the suite.

Ordinary tests need no Reachgate dependency. For tests that import the scheduler, install it in the package that runs those tests with `npm install -D github:vulbsti/reachgate` or your package manager's equivalent.

Setup looks at the local test script for Vitest, Jest (including react-scripts) or `node --test`. A single recognized dependency is a hint when the script is absent. Unknown or mixed runners require checking the local instructions. Jest must be able to load ESM for `createVerifyTest(test)` from `reachgate/vitest`. An asynchronous test can also call `await assertVerified(...)` from `reachgate`.

The [installed workflow](../skills/reachgate/SKILL.md) asks the agent to follow one user-visible effect through the application, interrupt pending work where the real code allows it, and check the next ordinary action. The [Stop example](../skills/reachgate/PATTERNS.md#let-stop-move-between-waits) checks both early and late interruption as well as successful delivery. Setup itself performs no source analysis.

A test runner uses **its own** exit codes. Both `ReachgateFailureError` and `ReachgateIncompleteError` may give exit 1. Inspect the named test and confirm it ran. The CLI codes below apply to standalone commands.

### `reachgate report [--quiet] [--json] [-- command ...]`

**Runs code in the current project.** The default is the local package's test script using the detected package manager. For a detected Vitest or Jest script, the default sets `CI=true` when unset to avoid automatic watch mode. Use a trusted project and a command that exits after one run. If there is no test script, specify a command after `--`. An explicit command inherits your existing CI setting and receives its arguments without shell expansion by Reachgate.

```sh
npx reachgate report
npx reachgate report --quiet -- node --test
npx reachgate report --json -- npm run test:unit
npx reachgate report -- npx reachgate run checks.mjs
```

Only `verifyTest`, `createVerifyTest(test)`, `assertVerified` and standalone `reachgate run` emit check records. Unasserted `verify()` calls, ordinary tests and files the runner never loads are outside the list. A registered adapter check that never executes is incomplete. Use descriptive names. Pass optional notes in the usual check options.

```js
verifyTest('Reopening keeps the latest edit', checkEditor, {
  assumptions: ['Storage rejects writes with an older revision.'],
  gaps: ['No test yet for editing while offline.'],
});
```

Each invocation collects fresh records from its test processes in a temporary directory and removes it on normal exit. It never reads old `.reachgate/report.json` files. Rows include the test location when available, combinations tried, bounds and any declared assumptions or gaps. A failed check includes a short problem description. Test output goes to stderr. `--quiet` hides child output, including diagnostic logs. `--json` emits `verdict`, `runnerExitCode` and `checks` on stdout.

`varied` lists the kinds of alternative actually tried in a search. Find it on the `verify()` result, each `run --json` result and each completed `report --json` check.

- `choice` means the check selected an alternative from `sim.choice`. These can be inputs or explicitly scripted orders.
- `schedule` means the scheduler tried another execution order among ready tasks, operations or timers.
- `fault` means a simulated failure was injected.

Limits, alternatives still waiting in the queue and single replays do not count. A single path can be useful. To establish that an action actually ran during a specific wait, record the phase and require it with `sim.expectOutcome` as in the [Stop example](../skills/reachgate/PATTERNS.md#let-stop-move-between-waits).

- A failed check yields exit 1 even if the runner swallows it.
- No checks, a skipped registration, an unfinished check, a successful single replay or an explicit gap yields exit 3 in the absence of a failed check. Gaps leave the original assertion and the project's normal test exit code unchanged.
- Otherwise, a nonzero test command yields exit 1. Exit 0 requires at least one observed pass and a successful command. This says nothing about missing files or undeclared requirements.

### `reachgate run [file]`

Runs every check exported by `[file]` (or `checks` in `reachgate.config.json`). Supports `.mjs`, `.js`, `.cjs`, and `.ts`/`.mts` (Node 22.6+). Append `#exportName` to run a specific named export (`examples/checkout-race/checks.mjs#fixed`).

Use strings or plain JSON data for observations. A boolean `false` appears as `value:false` and the text `"false"` appears as `false`. Labels starting with `value:` or `string:` gain a `string:` prefix. Supply the original values to `sim.expectOutcome` and the `expectOutcomes` option.

Writes:
- `.reachgate/report.json` — machine-readable verdicts, schedules run, coverage, and failure traces.
- `.reachgate/report.md` — human/agent-readable Markdown report.
- `.reachgate/replays/<check>.json` — saved semantic replay schedule for each failing check.
- `.reachgate/trace.html` — self-contained interactive swimlane trace viewer (written whenever at least one check fails).

### `reachgate diff --base <git-ref> [file]`

Compares behavior between `<git-ref>` (default `HEAD`) and your current working tree using a temporary `git worktree` (always cleaned up on exit), isolating workspace monorepo symlinks (`npm`/`pnpm`/`yarn`/`bun`) so working-tree packages never leak into the base run. If `[file]` does not exist at `<git-ref>` yet, the working-tree check file is run against `<git-ref>`'s code with a warning. No committed baseline file is needed.

Checks two things:
1. **Outcome reachability:** If an outcome reached on `<git-ref>` wasn't hit in the fresh search on the working tree, `reachgate` replays `<git-ref>`'s saved semantic schedule first before declaring it lost.
2. **Sequence → observation equivalence:** Compares `sim.observe()` values at identical ordered event sequences, catching subtle behavioral regressions even when no bug-specific assertion was written.

Writes `.reachgate/diff.json` and `.reachgate/diff.md`.

> **Interpreting exit `1` in `diff`:** Exit `1` means observable behavior changed compared to `<git-ref>`. On a refactor where behavior shouldn't change, that is a regression. On a bug fix or new feature where behavior *should* change (e.g. an old buggy state is no longer reachable), review each reported difference to confirm it is intentional rather than reverting your fix to force exit `0`.

### `reachgate replay [file] <token|replay.json>`

Replays one failing schedule deterministically (either a `REACHGATE_REPLAY` base64url token or a saved `.reachgate/replays/<check>.json` file).

Semantic replay checks that the named check exists, every recorded decision step is still offered by the code, and the reproduced error matches the recorded failure:
- Exit `0`: exact failure reproduced cleanly (preserves recorded `seed` and `captureGlobals`).
- Exit `1`: schedule replayed cleanly and no longer fails (bug fixed).
- Exit `3`: replay diverged, check name not found, different failure error occurred, or run was incomplete.

### `reachgate export-test <replay.json> [--format node|vitest] [--standalone] [--out FILE]`

Generates a regression test from a saved replay file:
- **Default (`replay` mode):** emits an executable `node:test` or Vitest test that replays the exact saved semantic schedule against the check (fails while the bug is present; passes once fixed).
- **`--standalone`:** emits a zero-`reachgate`-dependency Promise-gate scaffold that intentionally calls `assert.fail` / `expect.fail` until wired to your service calls (never silently passes green on broken code).

### `reachgate init [--ts] [--force]`

Scaffolds `reachgate.checks.mjs` (or `reachgate.checks.ts` with `--ts`) and `reachgate.config.json`.

## Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--max-preemptions N` | `2` | Maximum task switches per schedule |
| `--max-schedules N` | `2000` | Maximum schedules per check before reporting `INCOMPLETE` |
| `--max-faults N` | `2` | Maximum injected faults (`timeout` / `error`) per schedule |
| `--seed N` | `1` | Seed for deterministic PRNG |
| `--capture-globals` | off | Override global `Date.now`, `Math.random`, `crypto.randomUUID`, `setTimeout` during each run |
| `--shrink-tasks` | off | Allow shrinker to drop concurrent tasks (opt-in; off by default so `count === N` assertions aren't falsely broken) |
| `--no-coverage` | off | Disable V8 line/branch coverage collection |
| `--base <git-ref>` | `HEAD` | Base revision for `reachgate diff` |
| `--format node\|vitest` | `node` | Test runner format for `reachgate export-test` |
| `--out DIR\|FILE` | `.reachgate` | Output directory for `run`/`diff`, or output file for `export-test` |
| `--config FILE` | `reachgate.config.json` | Config file path |
| `--filter TEXT` | none | Only run checks whose name contains `TEXT` (case-insensitive) |
| `--json` | off | Print JSON report to stdout |
| `--quiet` | off | Omit report path footer, or suppress test output for `report` |
| `--force` | off | Overwrite existing files in `init` |

## Exit codes

| Code | Verdict | Meaning |
| --- | --- | --- |
| `0` | `PASS` | All checks passed within stated bounds (or `replay` reproduced the failure) |
| `1` | `FAIL` | Failed check, failed test command in `report`, unreachable outcome, behavior change in `diff` or clean replay without the failure |
| `2` | `USAGE` | Invalid flag, unknown command, or missing config/file |
| `3` | `INCOMPLETE` | Budget hit (`maxSchedules`), abandoned unsettled async call, non-deterministic code, replay diverged, load error, or missing evidence in `report` as described above |
