// reachgate checks for orchestrator.mjs:
//   node bin/reachgate.mjs run examples/agent-orchestrator/checks.mjs              # buggy (FAIL, exit 1)
//   node bin/reachgate.mjs run examples/agent-orchestrator/checks.mjs#booleanBug   # boolean lease fails on 2 tools (FAIL, exit 1)
//   node bin/reachgate.mjs run examples/agent-orchestrator/checks.mjs#fixed        # ref-counted lease (PASS, exit 0)
import assert from 'node:assert/strict';
import { defineCheck } from '../../src/index.mjs';
import {
  BuggyAgentOrchestrator,
  BooleanLeaseOrchestrator,
  FixedAgentOrchestrator,
  createToolRunner,
} from './orchestrator.mjs';

export function makeOrchestratorCheck(OrchClass) {
  return async (sim) => {
    const db = sim.store({
      'job-1': { id: 'job-1', status: 'running', workspace: 'active' },
    });
    const rawTools = createToolRunner();
    const tools = sim.service(rawTools, { name: 'tools', key: (jobId) => jobId });
    const orch = new OrchClass(db, tools);

    await sim.concurrent({
      tool1: () => orch.runTool('job-1', 'git apply patch-1'),
      tool2: () => orch.runTool('job-1', 'git apply patch-2'),
      cancelJob: () => orch.cancelJob('job-1'),
    });

    const job = db.peek('job-1');
    assert.equal(rawTools.hadWriteAfterCleanup(), false, 'Tool executed into an already-cleaned workspace!');
    if (job.workspace === 'cleaned') {
      assert.equal(job.status, 'cancelled', `Workspace was cleaned, yet job status became "${job.status}"!`);
      assert.equal(rawTools.cleanupCount(), 1, `Workspace cleaned ${rawTools.cleanupCount()} times instead of once!`);
    }
    sim.expectOutcome(job.status, ['completed', 'cancelled']);
  };
}

export default defineCheck(
  'agent orchestrator handles cancel while 2 tools run in parallel (buggy)',
  makeOrchestratorCheck(BuggyAgentOrchestrator),
  { maxPreemptions: 2 },
);

export const booleanBug = defineCheck(
  'agent orchestrator boolean lease fails with 2 parallel tools',
  makeOrchestratorCheck(BooleanLeaseOrchestrator),
  { maxPreemptions: 2 },
);

export const fixed = defineCheck(
  'agent orchestrator ref-counted lease handles 2 parallel tools + cancel',
  makeOrchestratorCheck(FixedAgentOrchestrator),
  { maxPreemptions: 1, maxSchedules: 3000 },
);
