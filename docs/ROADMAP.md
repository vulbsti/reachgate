# What earns a place in an existing project?

Can an ordinary coding agent use Reachgate on an unfamiliar, existing application and discover a consequential bug with substantially less effort than it would otherwise require?

## What to ship

Start with instructions in the project. Keep the smallest regression test that fails for the observed reason. Install the scheduler when several orders or failures are plausible and exercising them by hand is costly.

The [upload trials](evaluation/results.md) suggested an advantage on immediate resume, at higher overall effort. In the [follow-up trials](evaluation/discovery.md), the most useful change was to look for waits before work reaches a queue and follow stale state through the next user action. Fresh agents found the chat ordering issue with and without the library after that revision. On another feature an unassisted agent also caught every tested issue.

## What would change the recommendation?

1. Freeze the instructions before selecting new tasks. Compare ordinary work, strong test guidance, setup alone and setup with the library. Give the same feature request and local fixtures to each. Count a discovery only when the user-visible consequence is independently reproduced.
2. Measure time to first confirmed issue, total work, unnecessary production changes and whether the retained test catches the issue coming back. Include the cost of setting up the library and correcting unrealistic fixtures.
3. Give the resulting explanation to a developer who did not write the test. Can they describe the failure, what now protects them and one important limit? Check again when another agent changes the feature.

Recommend the library more broadly when it repeatedly finds consequential cases that good ordinary tests miss, or achieves the same protection with less effort. Until then, prioritize correctness, clear evidence and reducing setup work over new search strategies and integrations.
