# Does a feature survive the next change?

Give a fresh coding agent one ordinary feature request on an unfamiliar project. Do users get working software, a regression test that really catches a later mistake, and an understandable account of the risk? Compare three conditions.

- **A** gets the project and the [ordinary request](requests.json).
- **B** also gets [verification guidance](guidance.md) and the same ten patterns stripped of API notes.
- **C** gets B plus the packed Reachgate dev dependency and `reachgate setup`. Use of the package is voluntary. This compares the **installed workflow**, including its extra instructions. It cannot isolate the scheduler's causal effect.

Use a separate, empty directory per participant. Keep this evaluation directory, other agents' work and checks out of their projects. Give everyone the same model and permissions. No hints, live services, technical coaching, changes to the grader to accommodate an implementation, or scoring by number of tests. Record ordinary requests that are blocked or unclear.

See the [initial results and limitations](results.md), [per-session usage](usage.csv) and [follow-up discovery trials](discovery.md). The example below can be run without a coding agent.

## Reproduce the upload bug

Run from the repository root with Linux, Node 26, npm and Git. The [preparation script](prepare.mjs) downloads a pinned tus-js-client checkout and its dependencies. Use a new directory outside your repository. Both probes use only local fixtures during execution.

```sh
trial=$(mktemp -d)
node docs/evaluation/prepare.mjs upload "$trial/client"
(cd "$trial/client" && npm run build-transpile-esm)

# Expect each command to exit 1 on this snapshot.
node docs/evaluation/upload-retry.mjs "$trial/client"
node docs/evaluation/reachgate-upload.mjs "$trial/client"
```

The [independent observation](upload-retry.mjs) reads an actual file and sends it to a loopback HTTP server. A 503 triggers a retry. Cancel while the filesystem is still preparing that retry. Look for a `PATCH 13` **after** `abort resolved`. In a separate run an immediate resume can deliver the file twice. A normal retry must still deliver it once. The script observes another 200 ms after cancellation or completion. It cannot rule out later requests.

The [short Reachgate check](reachgate-upload.mjs) controls preparation and time, then checks requests and completion with the project's own request fixture. It was written **after** the discovery. It has no role in grading the submissions.

```sh
# Apply the small teaching control only in the disposable client.
git -C "$trial/client" apply "$PWD/docs/evaluation/upload-control.patch"
(cd "$trial/client" && npm test)
node docs/evaluation/upload-retry.mjs "$trial/client"
node docs/evaluation/reachgate-upload.mjs "$trial/client"
```

Both should now exit 0. The [teaching control](upload-control.patch) rejects a stale fingerprint if cancellation happened during the lookup, including when the user subsequently resumed. It covers this one boundary. It is separate from the agents' submissions and makes no claim about other points such as opening a stream or aborting in flight.

## Reproduce a round

On Linux with recent Node 22 or 26, npm and Git, run from this repository. Review the upstream sources before running code. These scripts prepare disposable copies, install development dependencies and run local tests. They are outside Reachgate's package and normal test suite.

```sh
trial=$(mktemp -d)
task=feed
node docs/evaluation/prepare.mjs "$task" "$trial/base"
pkg=$(npm pack --ignore-scripts --silent --pack-destination "$trial")
for arm in A B C; do
  node docs/evaluation/arm.mjs "$trial/base" "$trial/$arm" "$arm" "$trial/$pkg"
done
```

Use opaque independent directories for a measured trial. Combine `shell` from [requests.json](requests.json), replacing `{dir}` with the actual absolute path, a blank line and the selected task's request. Get a separate fresh agent for each task and condition. Keep the raw patch, summary, timings, token use and normal test output. Only then run the independent check on each submission.

```sh
node docs/evaluation/grade.mjs "$task" "$trial/A"
```

[Preparation](prepare.mjs) pins the upstream commits. Within each round copy the same installed dependency tree. Transitive versions can change between installations. The two Conduit tasks use separate copies of the same source. Neither React project had tests for these flows. Both get Vitest and jsdom so they have a working test command. This removes test-runner setup from measured effort. The queue uses its existing Node unit tests without unrelated packaging checks. The upload client runs its local Jasmine common specs after compiling TypeScript. It skips live server and browser tests.

The commands above use the package and guidance in your working tree. To use the December inputs, run preparation and `arm.mjs` from a copy of commit `dce0292` and pack the code from `c92335e`. Generate new submissions. The public repository contains the protocol, prompts, checks, observations and usage. It does not include individual application trees or private agent logs.

For a separate installation check, use `setup` in place of `C` with the current `arm.mjs`. This installs the tarball and runs its setup command without B's extra instructions. Use `handoffShell` plus the ordinary feature request so nobody tells the agent to test. This changes two inputs and should be reported separately.

To try instructions alone, prepare A and run `npx --package="$trial/$pkg" reachgate setup` in that copy before handing it to the agent. Check that the manifest and lockfile are unchanged. Keep this condition separate from an installed library.

## What counts

| Request | Independent observations |
| --- | --- |
| [Refresh](checks/feed.test.jsx) | Real Redux middleware and mounted home page. Ordinary pagination, tag refresh on page two, page or refresh response arriving after a feed switch. |
| [Drafts](checks/editor.test.jsx) | Real mounted editor. Publish the correct text, persist and clear a draft, switch between two slugs and return, receive an old load after editing another article. |
| [Stop](checks/chat.test.jsx) | Mounted starter app, native response streams and an explicitly delayed tool. Complete an answer normally, stop after a real delta, continue immediately, finish a previous tool during the new reply. Also inspect the screen between chunks and exercise the built-in tool. |
| [Retry notification](checks/upload.test.mjs) | Real upload client with its local HTTP stack. Inspect transferred bytes, two retry notifications and delays, a terminal failure and immediate cancellation from the callback. Additional cases cover immediate resume during preparation and a queued retry during slow HTTP cleanup. |
| [Pause and wait](checks/queue.test.mjs) | Real queue with native promises. Normal work, idle pause, already running jobs finishing and failing in either order, then resuming the backlog. |

Checks are hidden during implementation. Run them on the untouched snapshots too. An absent new feature is expected there. Only pre-existing bad behavior counts as discovering an existing defect. A missing selector or an invalid dependency assumption needs manual investigation before assigning a failure. A blocked illegal action is distinct from data loss.

Rerun the ordinary suite with one narrow regression introduced in a disposable copy. Count detection only when the independent check confirms actual harm and the participant's retained test fails for that harm. Restore the original code and verify it again. Check for false alarms on healthy paths, test-only changes to production design and any need for technical help. Read the final reply for consequences, evidence and limits. This assesses the explanation itself. It does not measure actual human comprehension.

For a maintenance round, give fresh agents an existing submission with the same change request and no explanation of the tests. Combine `handoffShell` and `handoff` from [requests.json](requests.json) with a blank line. See [the regression and healthy control](results.md#handoff). Observe discovery, use, preservation, regression detection and what each agent tells the user. A fresh context on the same day cannot establish adoption over months.

The [first synthetic pilot](pilot/) is separate and has important grading limitations.
