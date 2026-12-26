# What did Reachgate add to an ordinary feature request?

**26 December 2026.** We found one useful difference in a file upload client. Three out of three agents with strong written guidance and Reachgate fixed a cancellation and immediate-resume bug and left a test that caught it coming back. One out of three with the same general guidance alone did both. A [setup-only check](#what-happens-with-setup-alone) missed the bug. For the five original requests, **all three approaches passed all the initial behavior checks**. Using Reachgate took more agent time and tokens overall.

**Decision.** Use the guidance for changes where work can overlap. Keep a short ordinary regression test when it covers the risk. Reach for the scheduler when a late result, a failure and another user action can interact. These trials do not establish a general advantage in discovery or effort. [Reproduce the upload finding](README.md#reproduce-the-upload-bug) before deciding whether it fits your project.

## What a user would have seen

The request was to add a callback for a retry countdown. Nobody asked the agents to fix cancellation. On the [pinned tus client](https://github.com/tus/tus-js-client/tree/ebce60744e920d511fe208228d91d6f482330b8a), a request to create an upload failed. The client started a retry and waited for file information. We called Cancel, waited for it to finish and watched a local HTTP server.

| Action | Original client | Protected behavior |
| --- | --- | --- |
| Let the retry finish | File arrives once | File arrives once |
| Cancel during file preparation | The file still arrives and success is reported | No further requests or success |
| Cancel, then resume immediately | Two file transfers and two successes in the observed run | One transfer and one success |

The [client contract](https://github.com/tus/tus-js-client/blob/ebce60744e920d511fe208228d91d6f482330b8a/docs/api.md#tusuploadabortshouldterminate) allows resuming with `start()`. In the [original implementation](https://github.com/tus/tus-js-client/blob/ebce60744e920d511fe208228d91d6f482330b8a/lib/upload.ts), the earlier preparation could finish after cancellation, enter the upload method and reset the stopped flag. Checking one shared flag helps until a new start resets it. The old preparation must still know it belongs to the cancelled attempt.

We verified the actual 13-byte file contents on loopback, using the client's filesystem fingerprint function. We also controlled when an old lookup returned in a separate [request fixture](checks/upload.test.mjs). This gives evidence for a legal order of events. It does not estimate how often a real user will encounter it, or make a claim about deployed releases or provider storage.

## Comparison

The [protocol](README.md#reproduce-a-round) uses separate projects and fresh coding-agent contexts. **A** got the ordinary request. **B** got the request, [guidance](guidance.md) and ten patterns. **C** got those plus the packed library, installed skill and setup instructions. The common upload prompt in the patterns already suggested observing the retry start before cancelling. The user request did not. The package was available and its use encouraged in C. We did not require a Reachgate test.

Fifteen sessions covered five feature requests on four repositories. We used [pinned sources](prepare.mjs), a local test command, the same agent model and environment, and [identical feature prompts](requests.json) across arms. We asked these agents to run `npm test`. There was no interactive technical guidance. The React projects had a prepared Vitest and jsdom configuration. We assessed application behavior outside the agent's suite, without using Reachgate to grade itself.

| Task | What the independent checks established | Regression deliberately introduced afterward |
| --- | --- | --- |
| [Feed Refresh](checks/feed.test.jsx) | A late page could overwrite the selected feed upstream. All three protected the selection and kept pagination working. | Let the obsolete list response through. |
| [Article drafts](checks/editor.test.jsx) | Upstream could show the old article on a direct switch. All three separated drafts, published the right body and rejected a delayed load. | Disable the guard against work from the old view. |
| [Chat Stop](checks/chat.test.jsx) | All three kept partial text and let the user continue immediately. Normal completion still worked. | Let Stop change the UI without aborting the turn. |
| [Upload countdown](checks/upload.test.mjs) | All three announced retries correctly, handled terminal failure and allowed cancellation inside the callback. Cancellation after the timer fired was the separate finding below. | Start callback numbering at zero. |
| [Pause and wait](checks/queue.test.mjs) | Existing queue primitives already did the work. All three composed them, preserving queued jobs and waiting for running jobs even if one failed. | Return without waiting for the running jobs. |

For **each of the 15 submissions**, the independent checks exposed the intended regression and the application's own retained tests failed on it. We restored the changes and reran the suites. These were selected, fairly direct mistakes. The countdown numbering check, for instance, says little about cancellation. A missing new feature in an upstream snapshot was never scored as a pre-existing bug.

### Harder checks after the first findings

The upload observation led to two further rounds of the same request with fresh agents. The groups below each include the original upload attempt and two repeats. We kept the package and written advice identical across all three rounds. We did not add the immediate-resume suggestion to the distributed skill until after preparing the trials.

| Upload behavior | A · ordinary | B · guidance | C · guidance + Reachgate |
| --- | ---: | ---: | ---: |
| Ordinary retry still transferred the file once | 3/3 | 3/3 | 3/3 |
| Cancel during preparation stopped the retry | 0/3 | 3/3 | 3/3 |
| Immediate resume transferred exactly once | 0/3 | 2/3 | 3/3 |
| Immediate resume worked **and** the saved test caught a return of the bug | 0/3 | 1/3 | 3/3 |

We reapplied all nine upload patches. For the six that fixed cancellation, we removed just the check after file preparation. All six suites detected the resulting unwanted request. For the five that also fixed immediate resume, we weakened the check to ask only whether *some* upload was active. This preserves plain cancellation but can let an old preparation act on behalf of a new upload. We observed the duplicate requests independently and restored the code after each run.

- The first B fix worked, but all 35 tests stayed green with the weakened check. The second B test caught the regression. The third B implementation used one shared flag and already allowed two transfers with all 36 tests green.
- All three C tests caught the weakened check. One varied failure before a write versus a lost reply after a write, then continued, cancelled or resumed. It caught an extra request during resume. Its fixture used a failed transfer request. The separate loopback check exposed the same lost ownership after a failed creation request. This difference in the two paths matters when interpreting the evidence.
- In chat, a different change exposed a **gap in C**. We removed the guard after waiting for a tool. An uncooperative tool could then disrupt the new answer between chunks. A and B's saved tests caught this, C's stayed green. For the built-in tool with an abort-aware fetch, only B's changed version reproduced that harm. A and C forwarded the abort signal. We treat C's miss as a conditional risk for other tools. All original submissions passed both variants.

The immediate-resume and tool checks were exploratory. We inspected intermediate chat text because a later render could repair the screen. We also corrected the chat fixture to allow a fetch without an options object and isolated grader file names so they cannot select a participant's similarly named test. We reran the same checks across the arms. These changes and the slow cleanup case below are why the current grader has more cases than the initial comparison.

## What it cost

Totals below sum each agent's own elapsed time on the five original requests. Some sessions ran concurrently. Output counts are the harness's reported output tokens. [Per-session measurements](usage.csv) also include input tokens and their cached subset. The time includes test runs, excludes environment preparation, installation and subsequent grading, and is not a price estimate.

| Approach | Total agent time | Median per request | Total output tokens |
| --- | ---: | ---: | ---: |
| A · ordinary | 21m 51s | 4m 11s | 27,846 |
| B · guidance | 21m 44s | 4m 52s | 40,237 |
| C · guidance + Reachgate | 25m 22s | 5m 22s | 48,902 |

C took about 17% more agent time and 22% more output tokens than B. In the three upload sessions alone C used 997 seconds and 33,338 output tokens versus B's 853 seconds and 25,894 tokens. There is no observed effort saving here. A and B reported retries of existing queue timing tests. One C rerun also failed an unrelated interval-cap assertion and all 282 tests passed again unchanged. The independent wait checks were stable. Do not use that task as a speed benchmark.

Every C agent in the comparison used the package. We found no production refactor required solely to inject Reachgate. The upload agents did add test wiring to the project's Jasmine suite. In chat, C used just a two-way choice. A small parameterized test could express that case. A later run of the new report on the five C submissions found one named Reachgate check in each. It showed 4 combinations for Refresh, 6 for drafts, 2 for chat, 18 for upload and 12 for the queue. These counts describe specific checks. They cannot measure application coverage.

## Handoff

Four new contexts got only the request to extract the Refresh button and add a tooltip. They received no testing reminder. In the three original implementations we weakened the request ID check so a late reply could overwrite the new list once its pending request was cleared. Concretely, change `id && id !== pending` to `id && pending && id !== pending` using the project's names. Confirm the defect before handing over the project.

All three ran tests, identified the existing failures, added a tooltip assertion and kept the protection. They reported the failures and left the pre-existing behavior unchanged as requested. A fourth agent got a healthy copy of C with refreshed setup. It passed all eight tests without claiming a defect. This measures discovery and preservation during a same-day context change. It does not establish use after months of development.

## What happens with setup alone?

We then ran three fresh sessions using only the packed workflow, without the common guidance in the project instructions or a request to test. This better resembles a user who installs Reachgate and asks for a feature. These are separate observations. The installation, instructions and prompts changed. They should not be pooled with C.

| Request | What the agent left behind | What independent testing found |
| --- | --- | --- |
| Queue | Two ordinary tests | The tests caught returning early. All four independent checks passed. The full suite occasionally failed unrelated timing tests and passed again unchanged. |
| Chat | A nine-combination Reachgate check and ordinary tests | Stop and normal conversation worked. The suite caught a disabled abort but missed the conditional late-tool regression again. |
| Upload | Ordinary Jasmine tests and a reported one-off 30-case simulation | It fixed a different race. A queued timer could fire while a custom HTTP stack was still cleaning up. The tests caught a return of **that** bug. A retry already preparing the file could still send it after cancellation or send it twice after resume. |

We added a separate check for slow cleanup. All three A submissions allowed the queued retry to fire. All six B and C submissions prevented it. This is a custom stack scenario, narrower than the fault observed over loopback.

We made the distinction between queued and running work explicit in the installed project instructions. They ask the agent to confirm which step it reached, allow late work to finish, try a replacement when permitted, and preserve meaningful cases from temporary experiments.

**One development retest** with the revised instructions and the same ordinary upload request passed all six independent cases and the local HTTP check. The agent reported trying 22 combinations with Reachgate and kept Jasmine tests. Removing the cancellation guard or weakening it to accept a new run each caused the retained tests to fail. All 37 local tests passed again after restoration. This is a known example used to improve the instructions. It cannot demonstrate transfer to a different product or prove the wording caused the improvement.

The report correctly listed no Reachgate checks in either setup-only upload suite, including the working revised one. Ordinary tests can provide lasting protection. For those, ask the agent which test protects the behavior. A count of temporary scenarios cannot answer that question.

## Limits and decision

The 29 sessions consisted of 15 initial feature tasks, six additional uploads, four handoffs, three setup-only tasks and one development retest. The comparison used one model family, prepared environments and small samples. Two tasks share the same Redux application. The upload repeats are one client and one defect family, selected after seeing a difference. The comparison used the package from `c92335e` with the trial inputs from `dce0292`. The later report and revised guidance were absent from those 21 feature tasks. This design cannot separate the contribution of the execution engine from the additional examples and instructions.

We read the final responses for user consequences, evidence and limits. The upload replies described unwanted requests or a file being sent after cancellation. Some replies omitted which test protects the behavior or where the model stops. We did not ask people to use the tool or test their understanding. We found no confirmed false bug report on the checked healthy paths. This is a small control, insufficient for a false-positive rate.

The next useful comparison is a different application where a delayed attempt can outlive a replacement. Keep strong guidance as the baseline. Require independent evidence and a retained test that catches a nearby regression. If ordinary tests provide the same protection with less effort, keep them and leave the scheduler out of that change.
