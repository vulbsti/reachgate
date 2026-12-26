import test from 'node:test';
import assert from 'node:assert/strict';
import { verify, compareBehavioralDiff } from '../src/index.mjs';
import buggyCheckout, { fixed as fixedCheckout, sneaky as sneakyCheckout } from '../examples/checkout-race/checks.mjs';
import buggyOrch, { booleanBug as booleanOrch, fixed as fixedOrch } from '../examples/agent-orchestrator/checks.mjs';
import { FixedAgentOrchestrator, createToolRunner } from '../examples/agent-orchestrator/orchestrator.mjs';
import buggyHistory, { fixed as fixedHistory } from '../examples/history-loader/checks.mjs';
import buggyLease, { fixed as fixedLease } from '../examples/lease-expiry/checks.mjs';

test('example: checkout-race catches timeout double-charge, fixed passes, sneaky fails anti-vacuity', async () => {
  const rBug = await verify(buggyCheckout.name, buggyCheckout.fn, { ...buggyCheckout.options, coverage: false });
  assert.equal(rBug.verdict, 'fail');
  assert.match(rBug.text, /double charge/);
  assert.match(rBug.text, /timed out after running remotely/);

  const rFix = await verify(fixedCheckout.name, fixedCheckout.fn, { ...fixedCheckout.options, coverage: true });
  assert.equal(rFix.verdict, 'pass');
  assert.deepEqual(Object.keys(rFix.outcomes).sort(), ['cancelled', 'paid']);
  // V8 coverage should catch the deliberately untested convertCurrency() method!
  const cov = rFix.coverage?.find((c) => c.file.endsWith('checkout.mjs'));
  assert.ok(cov, 'expected coverage entry for checkout.mjs');
  assert.ok(cov.uncalledFunctions.some((f) => f.name === 'convertCurrency'));

  const rSneaky = await verify(sneakyCheckout.name, sneakyCheckout.fn, { ...sneakyCheckout.options, coverage: false });
  assert.equal(rSneaky.verdict, 'fail');
  assert.deepEqual(rSneaky.missingOutcomes, ['paid']);

  const diff = await compareBehavioralDiff('checkout', rFix, sneakyCheckout.fn, { ...sneakyCheckout.options, coverage: false });
  assert.equal(diff.ok, false);
  assert.equal(diff.lostOutcomes.length, 1);
  assert.equal(diff.lostOutcomes[0].outcome, 'paid');
});

test('example: agent-orchestrator catches both naive TOCTOU and subtle 2-tool boolean lease bug, ref-counted passes', async () => {
  const rBug = await verify(buggyOrch.name, buggyOrch.fn, { ...buggyOrch.options, coverage: false });
  assert.equal(rBug.verdict, 'fail');
  assert.match(rBug.text, /already-cleaned workspace/);

  const rBool = await verify(booleanOrch.name, booleanOrch.fn, { ...booleanOrch.options, coverage: false });
  assert.equal(rBool.verdict, 'fail');
  assert.match(rBool.text, /already-cleaned workspace/);

  const rFix = await verify(fixedOrch.name, fixedOrch.fn, { ...fixedOrch.options, coverage: false });
  assert.equal(rFix.verdict, 'pass');
  assert.deepEqual(Object.keys(rFix.outcomes).sort(), ['cancelled', 'completed']);

  // Also prove FixedAgentOrchestrator releases inFlightCount and completes cleanup when a tool throws!
  const rThrow = await verify('fixed orchestrator handles throwing tool during cancel', async (sim) => {
    const db = sim.store({ 'job-1': { id: 'job-1', status: 'running', workspace: 'active' } });
    const raw = createToolRunner();
    const tools = sim.service(raw, { name: 'tools', faults: { exec: ['error'] }, key: (id) => id });
    const orch = new FixedAgentOrchestrator(db, tools);

    await sim.concurrent({
      tool1: () => orch.runTool('job-1', 'cmd-1'),
      tool2: () => orch.runTool('job-1', 'cmd-2'),
      cancel: () => orch.cancelJob('job-1'),
    });

    const job = db.peek('job-1');
    assert.equal(raw.hadWriteAfterCleanup(), false);
    assert.equal(job.inFlightCount ?? 0, 0, `leaked inFlightCount = ${job.inFlightCount}`);
    if (job.cancelRequested) {
      assert.equal(job.status, 'cancelled');
      assert.equal(job.workspace, 'cleaned');
    }
    sim.expectOutcome(job.status, ['completed', 'failed', 'cancelled']);
  }, { maxPreemptions: 1, maxFaultsPerRun: 1, maxSchedules: 3000, coverage: false });
  assert.equal(rThrow.verdict, 'pass');

  // When one required tool fails and another succeeds (without cancel), job MUST finish 'failed', never 'completed'!
  const rMixedFail = await verify('fixed orchestrator marks job failed when one of two tools throws', async (sim) => {
    const db = sim.store({ 'job-1': { id: 'job-1', status: 'running', workspace: 'active' } });
    let buildRan = false;
    const tools = sim.service({
      async exec(_id, cmd) {
        if (cmd === 'build') { buildRan = true; throw new Error('build failed'); }
        return { ok: true };
      },
    }, { name: 'tools', key: (id, cmd) => `${id}:${cmd}` });
    const orch = new FixedAgentOrchestrator(db, tools);

    await sim.concurrent({
      build: () => orch.runTool('job-1', 'build'),
      test: () => orch.runTool('job-1', 'test'),
    });
    if (buildRan) assert.equal(db.peek('job-1').status, 'failed');
  }, { coverage: false });
  assert.equal(rMixedFail.verdict, 'pass');
});

test('example: history-loader sequence diff catches both reconnect bugs without invariants', async () => {
  const rFix = await verify(fixedHistory.name, fixedHistory.fn, { coverage: false });
  assert.equal(rFix.verdict, 'pass');

  const diff = await compareBehavioralDiff('history', rFix, buggyHistory.fn, { coverage: false });
  assert.equal(diff.ok, false);
  assert.ok(diff.behaviorChanges.some((c) => c.before === 'busy' && c.after === 'idle'));
  assert.ok(diff.behaviorChanges.some((c) => c.before === 'error' && c.after === 'idle'));
});

test('example: lease-expiry catches write after virtual 5s lease timeout in <500ms, fencing token passes', async () => {
  const t0 = performance.now();
  const rBug = await verify(buggyLease.name, buggyLease.fn, { ...buggyLease.options, coverage: false });
  assert.equal(rBug.verdict, 'fail');
  assert.match(rBug.text, /expired token/);
  assert.ok(performance.now() - t0 < 500);

  const rFix = await verify(fixedLease.name, fixedLease.fn, { ...fixedLease.options, coverage: false });
  assert.equal(rFix.verdict, 'pass');
  assert.deepEqual(Object.keys(rFix.outcomes).sort(), ['committed', 'fenced-out', 'no-lease']);
});
