# Roadmap

1. **Drop-in adapters for popular JS/TS boundaries.** Small zero-overhead wrappers for Drizzle/Prisma-like transaction helpers, Redis/KV stores, and EventEmitter/streams so wiring existing code takes 1–3 lines.
2. **Provably sound DPOR (gated by brute-force differential tests).** Re-introduce partial-order pruning *only* for declared pure `sim.store` boundaries, continuously checked against exact unpruned exploration on a differential test suite.
3. **Coverage-guided exploration for deep schedules.** When a check hits `maxSchedules` (`INCOMPLETE`), offer an opt-in `--guided` mode that uses V8 branch coverage deltas to steer exploration toward unreached branches.
4. **Native Python `pytest` companion package.** Bring the exact same `verify(async (sim) => ...)` compiler-style UX natively to Python `asyncio` + `pytest` (using stdlib `sys.monitoring` for coverage) once the JS/TS API stabilizes.
5. **Executable auto-wired regression tests.** Extend `reachgate export-test` to emit directly runnable tests when given a check file and check name, not just a scaffolded gate template.
6. **GitHub Action PR comment formatter.** Format `reachgate diff --base origin/main` directly as a collapsible PR summary comment.
