// Plain-English compiler-style formatters, Markdown reports, replay tokens, and exit codes.
import { diagnoseFailure } from './sim.mjs';

export const EXIT = { PASS: 0, FAIL: 1, USAGE: 2, INCOMPLETE: 3 };

export function exitCodeOf(verdict) {
  if (verdict === 'pass') return EXIT.PASS;
  if (verdict === 'fail') return EXIT.FAIL;
  return EXIT.INCOMPLETE;
}

export function encodeSchedule(schedule) {
  const payload = { seed: schedule.seed ?? 1 };
  if (schedule.check) payload.check = schedule.check;
  if (schedule.captureGlobals) payload.captureGlobals = true;
  if (schedule.steps) payload.steps = schedule.steps;
  else payload.choices = schedule.choices ?? [];
  payload.excludedTasks = schedule.excludedTasks ?? [];
  if (schedule.expectedError != null) payload.expectedError = schedule.expectedError;
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export function decodeSchedule(str) {
  return JSON.parse(Buffer.from(str, 'base64url').toString('utf8'));
}

/** Collapse consecutive line numbers [114, 115, 116, 168] -> "114-116, 168". */
export function formatLineRanges(lines, maxRanges = 8) {
  if (!lines.length) return '';
  const out = [];
  let start = lines[0], prev = lines[0];
  for (let i = 1; i <= lines.length; i++) {
    const cur = lines[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      out.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = prev = cur;
    }
  }
  if (out.length > maxRanges) return `${out.slice(0, maxRanges).join(', ')}, +${out.length - maxRanges} more`;
  return out.join(', ');
}

export function formatVariations(varied) {
  const labels = { choice: 'explicit choices', schedule: 'execution order', fault: 'injected faults' };
  return varied.length ? 'Varied ' + varied.map(kind => labels[kind]).join(', ') : 'No alternatives tried';
}

/** Plain-English, zero-FV-jargon terminal formatter for PASS, FAIL, and INCOMPLETE verdicts. */
export function formatResult(name, result) {
  const L = [];

  if (result.verdict === 'incomplete') {
    L.push(`INCOMPLETE  ${name} (${result.ms}ms)`);
    L.push('');
    for (const reason of result.incompleteReasons ?? []) {
      L.push(`  Could not finish checking: ${reason}.`);
    }
    if (result.failure && !result.failure.reproducible) {
      L.push('  Check for module-level shared caches, real network calls, or unmocked I/O.');
    } else if (result.stoppedBy === 'maxSchedules') {
      L.push(`  Combinations tried ${result.schedulesRun} · more remain unchecked`);
      if (result.varied) L.push(`  ${formatVariations(result.varied)}`);
    }
    return L.join('\n');
  }

  if (result.failure) {
    const f = result.failure;
    const errMsg = String(f.error?.message ?? f.error);
    L.push(`FAIL  ${name} (${result.ms}ms)`);
    L.push('');

    if (!f.reproducible) {
      L.push('  Could not reproduce reliably (non-deterministic code detected):');
      L.push('    Replaying the exact same schedule produced two different traces.');
      L.push('    Check for module-level shared caches, real network calls, or unmocked I/O.');
      L.push('');
      return L.join('\n');
    }

    L.push('  Rule broken:');
    for (const line of errMsg.trim().split('\n')) {
      if (line.trim()) L.push(`    ${line}`);
    }
    L.push('');

    const trace = f.run.trace;
    if (trace.length > 0) {
      const taskWidth = Math.min(24, Math.max(...trace.map((e) => e.task.length + 2)));
      L.push('  Recorded sequence:');
      trace.forEach((e, i) => {
        const who = e.task === 'clock' ? '[clock]' : `${e.task}()`;
        L.push(`    ${String(i + 1).padStart(2)}. ${who.padEnd(taskWidth)}  ${e.text}`);
      });
      L.push('');
    }

    const hint = diagnoseFailure(f.run);
    if (hint) {
      L.push(`  Why it happened: ${hint}`);
      L.push('');
    }

    const token = result.replayToken ?? encodeSchedule({ ...f.schedule, check: name });
    L.push(`  Replay only this failure:  REACHGATE_REPLAY=${token}`);
    if (result.replayFile) L.push(`  Saved replay file:         ${result.replayFile}`);
    return L.join('\n');
  }

  if (result.missingOutcomes.length > 0) {
    L.push(`FAIL  ${name} (${result.ms}ms)`);
    L.push('');
    L.push(`  Expected outcome(s) never happened: ${result.missingOutcomes.join(', ')}`);
    const seen = Object.keys(result.outcomes);
    L.push(`  Outcomes that actually occurred:    ${seen.length ? seen.join(', ') : '(none)'}`);
    L.push(`  Tried ${result.schedulesRun} combinations, but none reached [${result.missingOutcomes.join(', ')}].`);
    L.push('  Either the code silently broke that path, or the test setup cannot trigger it.');
    return L.join('\n');
  }

  const timeStr = result.ms >= 1000 ? `${(result.ms / 1000).toFixed(2)}s` : `${result.ms}ms`;
  L.push(`PASS  ${name} (${timeStr})`);
  if (result.replayed) {
    L.push('  One schedule replayed without failure. Run the full check to explore alternatives.');
    return L.join('\n');
  }
  const scopeNote = result.exhaustive
    ? 'all combinations in this test checked'
    : `all combinations up to ${result.maxPreemptions} task switch(es) & ${result.maxFaultsPerRun} fault(s) checked`;
  L.push(`  ✓ Combinations tried ${result.schedulesRun} · ${scopeNote}`);
  if (result.varied) L.push(`  ${formatVariations(result.varied)}`);

  const reached = Object.keys(result.outcomes);
  if (reached.length > 0) {
    L.push(`  ✓ Outcomes observed (${reached.length}) · ${reached.join(', ')}`);
  }

  if (result.coverage && result.coverage.length > 0) {
    for (const c of result.coverage) {
      const parts = [];
      if (c.uncalledFunctions?.length) {
        const names = c.uncalledFunctions.slice(0, 4).map((f) => `${f.name}()`);
        if (c.uncalledFunctions.length > 4) names.push(`+${c.uncalledFunctions.length - 4} more`);
        parts.push(`never called: ${names.join(', ')}`);
      }
      if (c.uncoveredLines.length) {
        parts.push(`untested lines: ${formatLineRanges(c.uncoveredLines)}`);
      }
      const detail = parts.length ? ` (${parts.join(' · ')})` : '';
      L.push(`  ✓ ${c.percent}% of ${c.file} executed${detail}`);
    }
  }

  return L.join('\n');
}

export function formatDiff(name, diff) {
  const L = [];
  if (diff.ok) {
    L.push(`PASS  PR behavioral diff: ${name}`);
    const totalPreserved = new Set([...Object.keys(diff.head.outcomes), ...diff.recoveredOutcomes]).size;
    L.push(`  ✓ All ${totalPreserved} reachable outcomes preserved`);
    if (diff.recoveredOutcomes.length) {
      L.push(`  ✓ ${diff.recoveredOutcomes.length} outcome(s) verified by replaying base's saved schedule (${diff.recoveredOutcomes.join(', ')})`);
    }
    if (diff.addedOutcomes.length) L.push(`  + New outcomes reachable: ${diff.addedOutcomes.join(', ')}`);
    return L.join('\n');
  }

  if (diff.verdict === 'incomplete') {
    L.push(`INCOMPLETE  PR behavioral diff: ${name}`);
    const reasons = diff.incompleteReasons ?? diff.head?.incompleteReasons ?? [];
    for (const reason of reasons) {
      L.push(`  Could not finish checking: ${reason}.`);
    }
    if (diff.recoveredOutcomes.length) {
      L.push(`  Note: ${diff.recoveredOutcomes.length} outcome(s) still reproduced via base's saved schedule (${diff.recoveredOutcomes.join(', ')}), but the remaining space was not checked.`);
    }
    return L.join('\n');
  }

  L.push(`FAIL  PR behavioral diff: ${name}`);
  if (diff.head.failure) {
    L.push('');
    L.push(formatResult(name, diff.head).split('\n').map((x) => '  ' + x).join('\n'));
  }
  if (diff.behaviorChanges.length) {
    L.push('');
    L.push(`  Behavioral differences on identical event sequences (${diff.behaviorChanges.length}):`);
    for (const ch of diff.behaviorChanges) {
      L.push(`    • After [${ch.sequence}]:  before = ${ch.before}  →  after = ${ch.after}`);
    }
  }
  if (diff.lostOutcomes.length) {
    L.push('');
    for (const lost of diff.lostOutcomes) {
      L.push(`  Outcome "${lost.outcome}" is no longer reachable in this PR (used to happen on base).`);
      if (lost.replayError) L.push(`  Replaying base's path now fails: ${lost.replayError}`);
      else L.push(`  Replaying base's path now ends in: ${lost.replayOutcomes.join(', ') || '(no outcome)'}`);
      if (lost.replayTrace.length) {
        const last = lost.replayTrace[lost.replayTrace.length - 1];
        L.push(`  Last step on base's path: ${last.task}() ${last.text}`);
      }
    }
  }
  return L.join('\n');
}

export function suiteMarkdown(source, results, { traceHtmlPath = null } = {}) {
  const passed = results.filter((r) => r.verdict === 'pass').length;
  const failed = results.filter((r) => r.verdict === 'fail').length;
  const incomplete = results.filter((r) => r.verdict === 'incomplete').length;
  const overall = failed ? 'FAIL' : incomplete ? 'INCOMPLETE' : 'PASS';
  const L = [
    `# reachgate report: ${source}`,
    '',
    `**${overall}: ${passed} passed · ${failed} failed · ${incomplete} incomplete**`,
    '',
  ];
  if (traceHtmlPath && failed) {
    L.push(`Interactive trace viewer: \`${traceHtmlPath}\``, '');
  }
  for (const r of results) {
    L.push(`## ${r.verdict.toUpperCase()}: ${r.name}`, '', '```text', formatResult(r.name, r), '```', '');
  }
  return L.join('\n');
}

export function gitDiffMarkdown(gitDiff) {
  const L = [
    `# reachgate diff (${gitDiff.baseRef}..HEAD): ${gitDiff.file}`,
    '',
    `**${gitDiff.verdict.toUpperCase()}**`,
    '',
  ];
  if (gitDiff.removedChecks.length) {
    L.push(`- **Removed checks since ${gitDiff.baseRef}:** ${gitDiff.removedChecks.join(', ')}`, '');
  }
  for (const d of gitDiff.diffs) {
    L.push(`## ${d.verdict.toUpperCase()}: ${d.name}${d.isNew ? ' (new)' : ''}`, '', '```text', formatDiff(d.name, d), '```', '');
  }
  return L.join('\n');
}

/** Build a clean JSON-serializable replay file for `.reachgate/replays/<name>.json`. */
export function replayArtifact(name, source, result) {
  const f = result.failure;
  const errMsg = String(f.error?.message ?? f.error);
  const schedule = {
    seed: f.schedule.seed ?? 1,
    ...(f.schedule.captureGlobals ? { captureGlobals: true } : {}),
    steps: f.schedule.steps,
    excludedTasks: f.schedule.excludedTasks ?? [],
    expectedError: f.schedule.expectedError ?? errMsg,
  };
  return {
    reachgate: 2,
    check: name,
    source,
    error: errMsg,
    hint: diagnoseFailure(f.run),
    reproducible: f.reproducible,
    replayToken: encodeSchedule({ ...schedule, check: name }),
    schedule,
    trace: f.run.trace.map((e) => ({ task: e.task, op: e.op, text: e.text, key: e.key ?? null })),
  };
}
