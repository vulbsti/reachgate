# What did agents find beyond the feature request?

**27 December 2026.** Start with the instructions. Use the scheduler when several timings are plausible. These small trials found useful bugs, but they do not show that installing the library generally saves effort over well-guided ordinary tests.

## A question arrived before its document

> I often queue follow-ups while the assistant is writing. In the core ai package, please add experimental_pauseQueue() and experimental_resumeQueue() to chat. I want to pause sending queued messages without interrupting the current answer, type more follow-ups while paused, and let them continue later in order.

The [pinned AI SDK](https://github.com/vercel/ai/tree/731e76e439cce73d988f1bfee2e9ceea47f5e802) promises [submission order](https://github.com/vercel/ai/blob/731e76e439cce73d988f1bfee2e9ceea47f5e802/content/docs/04-ai-sdk-ui/02-chatbot.mdx#L401). All 144 existing chat tests passed. We chose the request before identifying a specific defect.

While the first answer was streaming, we sent a document, then asked for a summary. The [send method](https://github.com/vercel/ai/blob/731e76e439cce73d988f1bfee2e9ceea47f5e802/packages/ai/src/ui/chat.ts#L653-L711) prepares attachments **before** adding a message to the queue. With the read still in progress, the question entered first. The receiving transport got the question without the document. Waiting for the read to finish gave the intended order.

We checked this with a delayed local reader and again with jsdom's file reader, a stand-in for the file list and an in-memory transport. We checked the actual draft contents available to each request. No model or real browser was involved. An app that waits for each submission to finish preparing before enabling the next one avoids this sequence.

- **First attempt.** The three saved implementations passed their own chat suites (148–152 tests) and our ordinary pause and resume checks. All three still reversed the messages. The sessions were interrupted, so we can judge the code but cannot say what every agent noticed.
- **Revised guidance.** Ask where the code first records the action. Can a fast second action overtake a slow first one before that point? Both fresh agents, one with guidance alone and one with the library too, found and fixed the ordering problem. Both kept ordinary tests. Removing just the ordering fix broke the retained tests and reproduced the missing document. Restoring the fix passed both.
- **What exploration added.** The agent with the library also reported trying 12 schedules in a temporary check. In a separate demonstration after discovery, wrapping both file preparation and the next action found the failure on the second schedule and replayed it. Awaiting the first submission before starting the second explored one passing path. These are demonstrations on the case used to improve the instructions.

### Reproduce the ordering issue

The same problem occurs without a file. A text input awaits preparation even with no attachments. A message with ready-made parts can skip that wait. In the pinned checkout, add this test inside the `experimental_queue` group of [chat.test.ts](https://github.com/vercel/ai/blob/731e76e439cce73d988f1bfee2e9ceea47f5e802/packages/ai/src/ui/chat.test.ts#L5939). It uses the project's own local transport.

```ts
it('keeps a question after the material it refers to', async () => {
  const { transport, requests, answer, waitForRequest } = createQueueTransport();
  const chat = createQueueChat(transport);
  const active = chat.sendMessage({ text: 'Hello' });
  await waitForRequest(1);

  const draft = chat.sendMessage({ text: 'Here is my draft' });
  const question = chat.sendMessage({
    parts: [{ type: 'text', text: 'Summarize my draft' }],
  });
  await Promise.all([draft, question]);
  for (let i = 0; i < 3; i++) {
    await waitForRequest(i + 1);
    answer(i, 'OK');
  }
  await active;
  expect(requests.map(r => r.messages.at(-1))).toEqual([
    'user: Hello', 'user: Here is my draft', 'user: Summarize my draft',
  ]);
});
```

With Node 22.23 and the repository's pnpm version, run from its root.

```sh
pnpm --filter ai... --filter . install --frozen-lockfile --ignore-scripts
pnpm --filter 'ai^...' run build
pnpm --filter ai test:node src/ui/chat.test.ts -t 'keeps a question after'
```

The question arrives second, ahead of the draft. Awaiting the draft before sending the question is a useful control. This example uses two calls in the same turn. The delayed reader above also permits a later user action.

## Where the results differed

Fresh coding agents got isolated local copies, ordinary feature requests and no description of the issue. We compared the original project, written guidance with examples, and the installed workflow with the library available. We changed the guidance between rounds. Each first attempt had one participant per condition. Use of the library was optional. Codex handled the tasks below except the notes task, which used Neon. We measured application behavior separately from the agents' tests.

| Feature request | Independent observation |
| --- | --- |
| [Download a dated copy of a drawing](https://github.com/excalidraw/excalidraw/tree/fa1f7d9f2258375214b02a442b130185a5a1540c) | All three ordinary downloads worked. While local image data was loading, two copies reopened without either image. Only the installed workflow's agent protected the new button. It kept an ordinary Vitest test. We checked both image contents on reopen and the active destination on the next Save. |
| [Await clearing saved preferences](https://github.com/pmndrs/zustand/tree/f44cecc72a8ec39fbd270fc29e2058806932bf2a) | All three handled removal. Both guided agents stopped an old migration from writing data back. All three let a stale theme return in memory. Changing only the font size then persisted that theme again. After guidance added the next user action, both guided retests protected both states. Both also added coordination for custom storage, a cost to weigh against the actual backend contract. |
| [Save a pending note immediately](https://github.com/sindresorhus/p-debounce/tree/7fd1617e1ee9dac490fb659f59bd1e9f04d92c47) | All three passed the same four independent checks, including overlap and error recovery. The library submission added the most test code. Of its three simulated checks, one ran only a single path. |
| [Show Posting… and prevent double submission](https://github.com/gothinkster/react-redux-realworld-example-app/tree/ee72eba4056392c95a27bc48d385d3f54ba38a18) | We tried the one-command setup without adding a dependency, earlier general guidance, and the plain project. All three passed five checks covering duplicate clicks, retained drafts, existing comments and navigation. Only the setup-only submission left the existing server error invisible. |

The drawing and storage cases used known upstream fixes as controls ([drawing](https://github.com/excalidraw/excalidraw/pull/10870), [storage](https://github.com/pmndrs/zustand/pull/3555)). We simulated local image loading and the file picker in a mounted editor. The old Save action still lost images in all three copies. Two more agents added an icon to the new button. One started with the guard removed, detected the failing regression test and reported it. The healthy copy stayed green.

For comments we used the earlier [Conduit test setup](prepare.mjs). The navigation check was added after a participant reported it. An early development test in the general-guidance condition selected the wrong control and invoked an unmocked handler. We reran all three submissions and the original with the entire client replaced by a local fixture. Only those isolated results are reported here.

## How to read a green run

Two [earlier upload checks](results.md) each ran eight combinations. When rerun with the new report, both varied only explicit choices. They supplied their own cases. The scheduler never chose a different order. Use [the report](../cli.md) to see what changed, then verify the important event actually happened, as the [Stop example](../../skills/reachgate/PATTERNS.md#let-stop-move-between-waits) does.

These trials do not estimate how often users encounter the problems. We have no comparable effort measurements across this round. Improvements on a repeated case are separate from evidence on a fresh one.
