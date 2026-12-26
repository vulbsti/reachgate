# What the original three-app pilot established

A plain agent (A), a guided agent (B) and a guided agent with Reachgate (C) implemented features in three small purpose-built JavaScript projects. The initial grading showed six passes for C. Four of the other checks in each of A and B were incomplete. Incomplete means the measurement failed. It cannot be counted as an application defect.

After changes to the scheduler **and** grader, all three passed rapid autosave and both upload checks. All three failed the switch-document check. Only B failed reopening the same document. A and C failed Stop with a follow-up. The [recorded output](results.txt) contains both runs.

These verdicts do not decide which approach shipped better software. The [later grader](grader.mjs) uses Reachgate itself. In `switch-doc` it can switch first, edit the second document, then demand that document stay unchanged. In `stop-and-followup` it can stop before the first message starts. There is no surviving trace proving which order caused each failure. The cancellation assertion also depends on whether cancellation happened at all. Independent confirmation is missing. The trial exposed friction with background work and streams. It did **not** establish a six-for-six win.

## Recovered material

The [two surviving prompts](requests.txt) differ in reporting requirements. The exact B prompt, submitted projects and end of the uploader setup were unavailable. The preparation excerpt ends before the incomplete uploader file. Run the following from the repository root to regenerate the available fixtures in a **new** directory and run their original smoke tests.

```sh
out=$(mktemp -d)
node docs/evaluation/pilot/fixtures.mjs "$out"
node --test "$out"/base/*/test/*.mjs
```

The later grader is preserved for inspection with the import and working directory parameterized. With complete historical submissions it would take the absolute path containing `arm-a`, `arm-b` and `arm-c` as its first argument. The smoke tests alone cannot reproduce the historical results. Use the independently graded application trials for new comparisons.
