# Ten prompts for investigating overlap

Use only the prompts that fit the application. Verify the sequence against real entry points and the dependency contract. Start with a healthy case. Then vary delivery or inject a realistic fault. Give requests distinct values. A suspected failure needs evidence in the actual application.

- **Autosave.** Type A then B. Switch documents only after editing the first. If saves can overlap, vary write and reply order. Read persisted text for **both** documents. Check whether the server rejects stale versions. A single edit persists on reopen.
- **Search.** Enter the short query then extend it. Wait for the first request to start if testing a late response. Deliver results in either order if the old request can still finish. Match rows to the current input. Respect debounce and abort. One query shows its matches.
- **Pagination and tabs.** Open A. Start page 2 while A is selected, then select B. Vary page and tab replies. Inspect the selected tab, visible rows and page together, including the next page request. Staying on A still loads page 2.
- **Chat and Stop.** Start a reply. Signal an actual chunk before Stop for a partial answer. Send again only when enabled. Allow buffered chunks or delayed cleanup only as the transport permits. Inspect both messages and the ability to continue. Establish the partial text policy. An uninterrupted answer completes.
- **Tool cancellation.** Start a job and let the relevant tool enter before cancellation. Vary tool completion and cleanup. Check actual workspace effects and job state. Cancellation may be cooperative. All parallel tools finish and their outputs survive.
- **Checkout.** Initiate payment before its success webhook. Model prior purchases explicitly. A committed charge can lose its reply. Retry under the provider's actual idempotency rules. Count durable charges and inspect the order. An ordinary purchase charges once and completes.
- **File upload.** Start an upload before cancelling. Consider cancellation during retry preparation and an immediate resume. Distinguish failure before a write from a lost acknowledgement. Inspect bytes, duplicate requests and displayed outcome after each step. Respect resumable offsets and the product's cleanup policy. A recoverable failure retries and leaves one complete file.
- **Token refresh.** Send two requests with the original session. Trigger refresh only on an eligible response. Vary replies under actual token rotation rules. Inspect both callers and the next authenticated request. A single expired request recovers.
- **Optimistic updates.** Apply A then B to the same item while A is pending, if the UI permits. Fail A before commit and let B succeed. Check B survives rollback in the UI and after reload. An isolated failed edit rolls back.
- **Jobs and leases.** Acquire the first lease, pause past its actual expiry, then let worker 2 acquire. Resume the old worker before or after the new write. Check durable output and the real fencing or ownership rules. A fast owner completes once within its lease.

Use `sim.fn` or `sim.service` for mock calls, `sim.fetch` for a fetch handler, `sim.stream` for async iterators and `sim.clock` for virtual time. A simulated store only implements the guarantees you give it. For evidence about an external system, use an independent local fixture or document the assumption.

## Let Stop move between waits

Suppose a notification can be stopped until delivery begins. The app loads a template and then looks up a recipient. Use the real notification function and adapt the fixture names. A signal keeps Stop after work starts. The scheduler decides which wait, if any, it interrupts.

<!-- prettier-ignore -->
```js
import assert from 'node:assert/strict';
import { verifyTest } from 'reachgate/node-test';
import { notify } from './notifications.mjs';

verifyTest('Stopping a pending notification prevents delivery', async sim => {
  const controller = new AbortController();
  const sent = [];
  let started, phase, stoppedAt;
  const ready = new Promise(resolve => { started = resolve; });
  const load = sim.fn(value => value, { name: 'load', twoPhase: false });

  await sim.concurrent({
    notify: () => notify({
      signal: controller.signal,
      template() { phase = 'template'; started(); return load('Hello'); },
      recipient() { phase = 'recipient'; return load('Sam'); },
      deliver(text) { phase = 'sent'; sent.push(text); },
    }),
    async stop() {
      await ready;
      stoppedAt = phase;
      if (phase !== 'sent') controller.abort();
    },
  });
  if (stoppedAt === 'sent') {
    assert.deepEqual(sent, ['Hello Sam'], 'An uninterrupted notification should arrive once.');
  } else {
    assert.deepEqual(sent, [], 'A notification was delivered after Stop.');
  }
  sim.expectOutcome(stoppedAt, ['template', 'recipient', 'sent']);
});
```

The last line requires the check to reach both waits and an uninterrupted delivery across runs. Removing a wait from the fixture can otherwise hide a bug. If the application has different guarantees, change the expected outcomes to match them.
