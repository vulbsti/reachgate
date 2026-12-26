# What earns a place in an existing project?

Can someone who has never heard of the failure ask for a feature, learn what could have gone wrong and keep a test that protects it through the next change?

The [application trials](evaluation/results.md) support keeping the scheduler optional. A strong test prompt solved most of the same tasks for less effort. The clearest difference involved a cancelled upload that could continue alongside its replacement.

## What to do next

1. **Test transfer to another application.** Choose an unfamiliar project where old work can finish after a replacement. Use an ordinary feature request and the installed workflow. Keep the specific failure out of the request, examples and hints. Compare against strong instructions and ordinary tests. Agree on the independent observation before implementation.
2. **Measure what stays useful.** Preserve the actual test and check that the normal suite runs it. Change one guard to bring the bug back. On a later real change, see whether a new agent notices the regression and keeps the protection. Ask a developer to explain the risk and one limitation from the report.
3. **Remove only demonstrated friction.** If setup, fixture wiring or an unreadable result repeatedly prevents a useful check, address that obstacle and rerun the same task.

Keep the exploration engine stable while this is being evaluated. Fix incorrect verdicts and regressions. Defer new search algorithms, framework integrations, languages, bots and hosted reporting until application work shows a concrete need.

If guided ordinary tests keep catching the same problems at lower cost, use them. Revisit a broader recommendation when the installed workflow repeatedly catches consequential bugs or preserves protection that equally well-guided agents miss, at a cost users accept.
