# AI Coding Agent Orchestrator — Parallel Tool Calls Racing Cancel

An async agent harness where two tool calls (`tool1`, `tool2`) execute in parallel inside a workspace while the user can click `cancelJob()` at any moment.

## Commands

```bash
# 1. Naive implementation: TOCTOU race writes after workspace cleanup (exit 1)
reachgate run examples/agent-orchestrator/checks.mjs

# 2. Subtle boolean-lease bug: passes with 1 tool, fails with 2 parallel tools (exit 1)
reachgate run examples/agent-orchestrator/checks.mjs#booleanBug

# 3. Fixed ref-counted lease: cleanup waits for the last active tool and runs once (exit 0)
reachgate run examples/agent-orchestrator/checks.mjs#fixed
```
