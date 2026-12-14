# Common async & state failure patterns

Use this checklist when building or modifying any of these features. For every feature: test the **overlapping harm** with `reachgate`, verify the **user-visible consequence**, and confirm the **normal action still works**.

| Feature | Overlapping actions to test | User-visible harm to assert against | Normal action that must still work | Boundary to wrap |
| --- | --- | --- | --- | --- |
| **Autosave** | Edit #1 starts saving → Edit #2 saves and finishes first → Save #1 finishes last; or user switches documents mid-save | Reopening shows older text; `"Saved"` badge shown while newer text is unsaved; doc A's save overwrites doc B | Single edit saves and persists on reopen | `sim.fn(api.save, { faults: ['timeout', 'error'] })` |
| **Search / Typeahead** | Query `"re"` fires → user types `"react"` → `"react"` replies first → `"re"` replies last | Results list shows `"re"` matches under input `"react"` | Single query displays matching results | `sim.fetch(searchApi)` |
| **Pagination / Tabs / Infinite scroll** | Page 2 or Tab A request in flight → user switches to Tab B / reconnects → stale response lands last | Tab B displays Tab A's items; loading indicator cleared early; duplicate items appended | Staying on Tab A still loads page 2 cleanly | `sim.fn(fetchPage)` + `sim.observe(view)` |
| **AI chat streaming + Stop** | Stream #1 emitting chunks → user clicks Stop (and optionally sends message #2) → delayed chunk or `done` from stream #1 arrives | Stopped reply keeps appending text; stream #1 overwrites stream #2's status or content | Uninterrupted response streams to completion | `sim.stream(rawStream, { name })` |
| **AI agent tool cancellation** | 2+ parallel tools running → user clicks Cancel → workspace cleanup races with still-running tool | Tool writes into cleaned workspace; cancelled job resurrects to `'completed'`; failed tool still marks job `'completed'` | Normal parallel tools complete and update job | `sim.service(tools, { faults: { exec: ['error'] } })` + `sim.store` |
| **Payments / Checkout** | Pay call times out *after* provider charged → client retries, or Stripe webhook races with cancel | Customer charged twice; paid order overwritten as `'cancelled'` | Normal checkout still reaches `'paid'` (`sim.expectOutcome`) | `sim.service(gateway, { faults: { charge: ['timeout'] } })` |
| **File uploads (retry + cancel)** | Upload succeeds remotely then times out → auto-retry runs; or user cancels while upload/retry is in flight | Duplicate file created; cancelled upload flips back to `'completed'` | Failed upload retries and succeeds when not cancelled | `sim.fn(uploadChunk, { faults: ['timeout', 'error'] })` |
| **Auth token refresh** | Two parallel 401 responses both trigger token refresh → second refresh invalidates first token or logs user out | Valid session unexpectedly logged out; second caller fails despite refresh succeeding | Single expired request refreshes and succeeds | `sim.fn(auth.refresh, { faults: ['error'] })` |
| **Optimistic UI updates** | Action A updates UI optimistically → Action B updates same item and succeeds → Action A fails and rolls back | Rollback of A clobbers B's committed update | Failed single optimistic action still rolls back cleanly | `sim.fn(api.mutate, { faults: ['error'] })` |
| **Background jobs / Leases** | Worker 1 acquires lease → pauses past TTL (`sim.clock.sleep`) → Worker 2 takes lease → Worker 1 wakes up and commits | Stale worker overwrites Worker 2's state after lease expired | Fast worker within TTL still commits normally | `sim.clock` + `sim.store` |

## Practical reminders

- **Distinct mock values:** Give every overlapping call a different payload (`'doc-v1'` vs `'doc-v2'`, `'feed-a'` vs `'feed-b'`) so out-of-order overwrites are unmistakable.
- **Streams & AsyncIterables:** Wrap any async iterable with `sim.stream(rawStreamer.stream(prompt, opts), { name: \`stream:\${prompt}\` })` so `reachgate` automatically assigns distinct per-chunk keys and pauses between chunks to interleave `stop()` and follow-up `send()` calls.
- **Ambiguous product rules:** If two behaviors are both reasonable (e.g. whether Stop keeps or discards partial text), ask the user in plain English before encoding the rule.
