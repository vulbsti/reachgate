# Conversation History Loader — Sequence-to-Observation Diff (Zero Invariants!)

Models the classic async reconnect race (inspired by T3 Code PR #48541): a user requests history for cursor `A`, reconnects to cursor `B`, requests history for `B`, and stale request `A` fails out of order.

Both the buggy and fixed handlers can still reach all three UI states (`idle`, `busy`, `error`) somewhere — so a naive outcome-set check misses the bug. Comparing `sim.observe()` **at identical event sequences** via `compareBehavioralDiff()` catches **both** regressions automatically without writing a single bug-specific assertion:

- After `[originalReq:fetchPage:ok]`: `before = busy → after = idle` (button re-enabled while B is still loading)
- After `[currentReq:fetchPage:ok -> originalReq:fetchPage:ok]`: `before = error → after = idle` (stale A erased B's error)
