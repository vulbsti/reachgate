// Real-world async service: AI Coding Agent Tool-Call Orchestrator.
// Multiple tool calls can run in parallel inside a workspace while a user clicks Cancel.

export function createToolRunner() {
  const log = [];
  let workspaceCleaned = false;
  let dirtyWriteAfterCleanup = false;
  let cleanupCount = 0;

  return {
    async exec(jobId, command) {
      log.push(`exec:${jobId}:${command}`);
      if (workspaceCleaned) dirtyWriteAfterCleanup = true;
      return { output: `ok:${command}` };
    },
    async cleanupWorkspace(jobId) {
      log.push(`cleanup:${jobId}`);
      workspaceCleaned = true;
      cleanupCount++;
      return { cleaned: true };
    },
    hadWriteAfterCleanup() {
      return dirtyWriteAfterCleanup;
    },
    cleanupCount() {
      return cleanupCount;
    },
  };
}

/**
 * BUGGY version:
 *   runTool() reads job.status === 'running', then awaits tools.exec().
 *   cancelJob() cleans up the workspace while tools.exec() is in flight, causing a write into
 *   a cleaned workspace AND resurrecting the cancelled job back to 'completed'.
 */
export class BuggyAgentOrchestrator {
  constructor(db, tools) {
    this.db = db;
    this.tools = tools;
  }

  async runTool(jobId, command) {
    const job = await this.db.get(jobId);
    if (!job || job.status !== 'running') return 'skipped';
    await this.tools.exec(jobId, command);
    await this.db.set(jobId, { ...job, status: 'completed' });
    return 'completed';
  }

  async cancelJob(jobId) {
    const job = await this.db.get(jobId);
    if (!job || job.status !== 'running') return job?.status ?? 'missing';
    await this.tools.cleanupWorkspace(jobId);
    await this.db.set(jobId, { ...job, status: 'cancelled', workspace: 'cleaned' });
    return 'cancelled';
  }
}

/**
 * SUBTLY BUGGY version (boolean lease):
 *   Passes with 1 tool + cancel, FAILS with 2 parallel tools + cancel!
 *   Both tools set `inFlight = true`; the first tool to finish clears `inFlight = false`
 *   and triggers cleanup while the second tool is STILL writing!
 */
export class BooleanLeaseOrchestrator {
  constructor(db, tools) {
    this.db = db;
    this.tools = tools;
  }

  async runTool(jobId, command) {
    const acquired = await this.db.atomic(jobId, (cur) => {
      if (!cur || cur.status !== 'running' || cur.cancelRequested || cur.workspace === 'cleaned') {
        return { result: false };
      }
      return { next: { ...cur, inFlight: true }, result: true };
    });
    if (!acquired) return 'skipped';

    await this.tools.exec(jobId, command);

    const outcome = await this.db.atomic(jobId, (cur) => {
      if (!cur) return { result: 'missing' };
      if (cur.cancelRequested) {
        return { next: { ...cur, inFlight: false, status: 'cancelled' }, result: 'cleanup-now' };
      }
      return { next: { ...cur, inFlight: false, status: 'completed' }, result: 'completed' };
    });

    if (outcome === 'cleanup-now') {
      await this.tools.cleanupWorkspace(jobId);
      await this.db.atomic(jobId, (cur) => ({ next: cur ? { ...cur, workspace: 'cleaned' } : cur, result: 'cancelled' }));
      return 'cancelled';
    }
    return outcome;
  }

  async cancelJob(jobId) {
    const action = await this.db.atomic(jobId, (cur) => {
      if (!cur || cur.status !== 'running' || cur.cancelRequested) return { result: 'noop' };
      if (cur.inFlight) return { next: { ...cur, cancelRequested: true }, result: 'deferred' };
      return { next: { ...cur, status: 'cancelled', cancelRequested: true }, result: 'cleanup-now' };
    });
    if (action === 'cleanup-now') {
      await this.tools.cleanupWorkspace(jobId);
      await this.db.atomic(jobId, (cur) => ({ next: cur ? { ...cur, workspace: 'cleaned' } : cur, result: 'cancelled' }));
      return 'cancelled';
    }
    return action === 'deferred' ? 'cancelling' : 'noop';
  }
}

/**
 * FIXED version (ref-counted lease):
 *   Tracks `inFlightCount: number` atomically so workspace cleanup waits for the LAST active tool,
 *   runs exactly once, and never allows writes after cleanup.
 */
export class FixedAgentOrchestrator {
  constructor(db, tools) {
    this.db = db;
    this.tools = tools;
  }

  async runTool(jobId, command) {
    const acquired = await this.db.atomic(jobId, (cur) => {
      if (!cur || cur.status !== 'running' || cur.cancelRequested || cur.workspace === 'cleaned') {
        return { result: false };
      }
      return { next: { ...cur, inFlightCount: (cur.inFlightCount ?? 0) + 1 }, result: true };
    });
    if (!acquired) return 'skipped';

    let execErr = null;
    try {
      await this.tools.exec(jobId, command);
    } catch (err) {
      execErr = err;
    }

    const outcome = await this.db.atomic(jobId, (cur) => {
      if (!cur) return { result: 'missing' };
      const remaining = Math.max(0, (cur.inFlightCount ?? 1) - 1);
      const anyFailed = Boolean(cur.anyFailed || execErr);
      if (cur.cancelRequested) {
        if (remaining === 0) {
          return { next: { ...cur, inFlightCount: 0, anyFailed, status: 'cancelled' }, result: 'cleanup-now' };
        }
        return { next: { ...cur, inFlightCount: remaining, anyFailed }, result: 'waiting-others' };
      }
      if (remaining === 0) {
        const finalStatus = anyFailed ? 'failed' : 'completed';
        return { next: { ...cur, inFlightCount: 0, anyFailed, status: finalStatus }, result: finalStatus };
      }
      return { next: { ...cur, inFlightCount: remaining, anyFailed }, result: execErr ? 'failed' : 'running' };
    });

    if (outcome === 'cleanup-now') {
      await this.tools.cleanupWorkspace(jobId);
      await this.db.atomic(jobId, (cur) => ({ next: cur ? { ...cur, workspace: 'cleaned' } : cur, result: 'cancelled' }));
      return 'cancelled';
    }
    return outcome;
  }

  async cancelJob(jobId) {
    const action = await this.db.atomic(jobId, (cur) => {
      if (!cur || cur.status !== 'running' || cur.cancelRequested) return { result: 'noop' };
      if ((cur.inFlightCount ?? 0) > 0) {
        return { next: { ...cur, cancelRequested: true }, result: 'deferred' };
      }
      return { next: { ...cur, status: 'cancelled', cancelRequested: true }, result: 'cleanup-now' };
    });

    if (action === 'cleanup-now') {
      await this.tools.cleanupWorkspace(jobId);
      await this.db.atomic(jobId, (cur) => ({ next: cur ? { ...cur, workspace: 'cleaned' } : cur, result: 'cancelled' }));
      return 'cancelled';
    }
    return action === 'deferred' ? 'cancelling' : 'noop';
  }
}
