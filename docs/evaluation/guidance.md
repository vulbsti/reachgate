## Checking the user's request

Read the relevant code, the closest tests and the attached list of common patterns. Identify what users should see or keep. Which actions must happen in order? Which can overlap or finish late, twice or with a failure? Which dependency guarantees or UI guards rule out the suspected problem? Check the real outcome with distinct data, preserve the normal action and keep the test in the existing suite.

Use the real handlers and existing test fixtures. Prefer a small deterministic test when it covers the risk. Control mocked requests, stream delivery or timers when appropriate. Exercise the relevant orders, including failure paths the dependency allows. Avoid live providers. Verify a suspected problem is possible before changing production code. Reproduce it independently when practical. Check the old behavior fails for the right reason and the fix passes. A broken mock or impossible action sequence calls for correcting the test. Confirm the named tests actually ran.

Explain consequences, the trigger, what changed, what you checked, and remaining limits to the user in plain language. Ask only about genuinely ambiguous product behavior.
