// The reachgate command line. See `reachgate help` and docs/cli.md.
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import { resolve, join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadChecks, readConfig, LoadError } from './load.mjs';
import { runBehaviorReport, formatBehaviorReport, registerCheck } from './behavior-report.mjs';
import { verify } from './verify.mjs';
import { diffGit } from './diff.mjs';
import { exportTest } from './export-test.mjs';
import { renderTraceHtml } from './trace-html.mjs';
import {
  EXIT,
  exitCodeOf,
  formatResult,
  formatDiff,
  suiteMarkdown,
  gitDiffMarkdown,
  replayArtifact,
  decodeSchedule,
} from './report.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

const HELP = `reachgate ${VERSION}: compiler-style async race & behavioral verifier for JS/TS.

Usage:
  reachgate setup                               integrate reachgate into an existing repo & coding-agent workflow
  reachgate report      [-- command ...]        run project tests and summarize observed behavior checks
  reachgate run         [file]                  run async verification checks, write .reachgate/ reports & trace.html
  reachgate diff        --base <ref> [file]     compare behavior between git <ref> and working tree
  reachgate replay      [file] <token|file>     replay one recorded failure deterministically
  reachgate export-test <replay.json>           generate an executable node:test or Vitest regression test
  reachgate init        [--ts]                  scaffold a standalone starter check file and reachgate.config.json

Options:
  --max-preemptions N     max task switches per schedule (default 2)
  --max-schedules N       max schedules per check before reporting INCOMPLETE (default 2000)
  --max-faults N          max injected faults per schedule (default 2)
  --seed N                PRNG seed (default 1)
  --capture-globals       override Date.now, Math.random, setTimeout globally during runs
  --shrink-tasks          allow shrinker to drop concurrent tasks (opt-in; off by default)
  --no-coverage           skip V8 line/branch coverage collection
  --base <git-ref>        git ref for \`diff\` (default HEAD)
  --format node|vitest    output format for \`export-test\` (default node)
  --standalone            emit a zero-reachgate scaffold instead of an executable replay test
  --out DIR|FILE          report dir for run/diff (default .reachgate), or output file for export-test
  --config FILE           config file (default reachgate.config.json)
  --filter TEXT           only run checks whose name contains TEXT
  --json                  print machine-readable JSON to stdout
  --quiet                 suppress extra paths, or hide test command output for report
  --force                 overwrite existing files in \`init\`

Exit codes:
  0  PASS        all checks passed within stated bounds
  1  FAIL        check or test command failed, outcome unreachable, or behavior changed
  2  USAGE       invalid CLI arguments or missing config
  3  INCOMPLETE  budget hit, abandoned async call, non-deterministic code, or replay diverged`;

const NUM = { 'max-preemptions': 'maxPreemptions', 'max-schedules': 'maxSchedules', 'max-faults': 'maxFaultsPerRun', seed: 'seed' };
const STR = new Set(['base', 'format', 'out', 'config', 'filter']);
const BOOL = new Set(['json', 'quiet', 'no-coverage', 'capture-globals', 'shrink-tasks', 'standalone', 'ts', 'force', 'help', 'version']);

class UsageError extends Error {}

export function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { flags.help = true; continue; }
    if (a === '-v') { flags.version = true; continue; }
    if (!a.startsWith('--')) { pos.push(a); continue; }
    let [k, v] = a.slice(2).split(/=(.*)/s);
    if (BOOL.has(k)) { flags[k] = true; continue; }
    if (!(k in NUM) && !STR.has(k)) throw new UsageError(`unknown option --${k} (see reachgate help)`);
    if (v === undefined) {
      v = argv[++i];
      if (v === undefined) throw new UsageError(`--${k} needs a value`);
    }
    if (k in NUM) {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${k} must be a non-negative number, got "${v}"`);
      flags[k] = n;
    } else flags[k] = v;
  }
  return { pos, flags };
}

function configOptions(config) {
  const opts = {};
  for (const k of ['maxPreemptions', 'maxSchedules', 'maxFaultsPerRun', 'seed', 'captureGlobals', 'shrinkTasks', 'coverage']) {
    if (config[k] !== undefined) opts[k] = config[k];
  }
  return opts;
}

function flagOptions(flags) {
  const opts = {};
  for (const [flag, key] of Object.entries(NUM)) {
    if (flags[flag] !== undefined) opts[key] = flags[flag];
  }
  if (flags['no-coverage']) opts.coverage = false;
  if (flags['capture-globals']) opts.captureGlobals = true;
  if (flags['shrink-tasks']) opts.shrinkTasks = true;
  return opts;
}

function slug(s) {
  return String(s).replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'check';
}

/** Redirect process.stdout to stderr while user code runs under --json so app logs never corrupt JSON output. */
async function withIsolatedStdout(isolate, fn) {
  if (!isolate) return fn();
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, encoding, cb) => process.stderr.write(chunk, encoding, cb);
  try {
    return await fn();
  } finally {
    process.stdout.write = origWrite;
  }
}

export async function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), cwd: process.cwd() }) {
  const say = (s = '') => io.out(s + '\n');
  const warn = (s) => io.err(s + '\n');

  try {
    const separator = argv[0] === 'report' ? argv.indexOf('--') : -1;
    const { pos, flags } = parseArgs(separator < 0 ? argv : argv.slice(0, separator));
    if (flags.version) return say(VERSION), EXIT.PASS;
    const cmd = pos.shift();
    if (!cmd || flags.help || cmd === 'help') return say(HELP), cmd || flags.help ? EXIT.PASS : EXIT.USAGE;
    if (cmd === 'report') {
      if (process.env.REACHGATE_REPORT_DIR) throw new UsageError('nested report command, specify the underlying test command');
      if (pos.length || Object.keys(flags).some(k => !['json', 'quiet'].includes(k))) {
        throw new UsageError('use reachgate report [--quiet] [--json] [-- command ...]');
      }
      const project = separator < 0 ? detectProject(io.cwd) : null;
      const command = project ? project.testCommand?.split(' ') : argv.slice(separator + 1);
      if (!command?.length) throw new UsageError('specify a test command, e.g. reachgate report -- node --test');
      const report = runBehaviorReport(command, io.cwd, flags.quiet, ['vitest', 'jest'].includes(project?.runner));
      say(flags.json ? JSON.stringify(report, null, 2) : formatBehaviorReport(report));
      return exitCodeOf(report.verdict);
    }
    if (cmd === 'setup') return runSetup(io.cwd, say);
    if (cmd === 'init') return runInit(flags, io.cwd, say);
    if (cmd === 'export-test') return runExportTest(pos, flags, io.cwd, say);
    if (!['run', 'diff', 'replay'].includes(cmd)) throw new UsageError(`unknown command "${cmd}" (see reachgate help)`);

    const { config, dir } = readConfig(io.cwd, flags.config);
    const cfgOpts = configOptions(config);
    const cliOpts = flagOptions(flags);
    const outDir = resolve(io.cwd, flags.out ?? config.out ?? '.reachgate');
    const rel = (p) => { const r = relative(io.cwd, p) || '.'; return r.startsWith('..') ? p : r; };

    if (cmd === 'replay') {
      const targetArg = pos.length >= 2 ? pos[0] : (config.checks ?? null);
      const tokenOrFile = pos.length >= 2 ? pos[1] : pos[0];
      if (!tokenOrFile) throw new UsageError('replay needs a replay token or .json file: reachgate replay [file] <token|replay.json>');
      return await runReplay({ targetArg, tokenOrFile, configDir: dir, cwd: io.cwd, cfgOpts, cliOpts, flags, say });
    }

    const fileSpec = pos[0] ?? config.checks;
    const baseCwd = pos[0] ? io.cwd : dir;
    if (!fileSpec) throw new UsageError('no check file specified: pass a file path or set "checks" in reachgate.config.json');

    if (cmd === 'diff') {
      const baseRef = flags.base ?? 'HEAD';
      const gitDiff = await withIsolatedStdout(flags.json, () => diffGit({
        baseRef,
        file: fileSpec,
        cwd: baseCwd,
        loadChecks,
        options: { ...cfgOpts, ...cliOpts, cwd: io.cwd },
      }));
      mkdirSync(outDir, { recursive: true });
      const md = gitDiffMarkdown(gitDiff);
      writeFileSync(join(outDir, 'diff.md'), md);
      writeFileSync(join(outDir, 'diff.json'), JSON.stringify(sanitizeForJson(gitDiff), null, 2) + '\n');
      if (flags.json) say(JSON.stringify(sanitizeForJson(gitDiff), null, 2));
      else {
        for (const d of gitDiff.diffs) {
          say(formatDiff(d.name, d));
          say('');
        }
        if (gitDiff.removedChecks.length) say(`Removed checks since ${baseRef}: ${gitDiff.removedChecks.join(', ')}`);
        for (const w of gitDiff.warnings ?? []) warn(`warning: ${w}`);
        if (!flags.quiet) say(`diff: ${rel(join(outDir, 'diff.md'))}`);
      }
      return exitCodeOf(gitDiff.verdict);
    }

    // cmd === 'run'
    const results = await withIsolatedStdout(flags.json, async () => {
      let checks = await loadChecks(fileSpec, baseCwd);
      if (flags.filter) checks = checks.filter((c) => c.name.toLowerCase().includes(flags.filter.toLowerCase()));
      if (!checks.length) throw new UsageError(`no checks matched${flags.filter ? ` --filter "${flags.filter}"` : ''}`);

      const out = [];
      mkdirSync(join(outDir, 'replays'), { recursive: true });

      for (const c of checks) {
        // Precedence: defaults < config < check options < CLI flags
        const merged = { ...cfgOpts, ...c.options, ...cliOpts, cwd: io.cwd, ignoreCoverage: [resolve(baseCwd, fileSpec.split('#')[0])] };
        const finish = registerCheck(c.name, merged, resolve(baseCwd, fileSpec.split('#')[0]));
        const r = await verify(c.name, c.fn, merged);
        finish?.(r);
        if (r.failure) {
          const rf = join(outDir, 'replays', `${slug(c.name)}.json`);
          writeFileSync(rf, JSON.stringify(replayArtifact(c.name, fileSpec, r), null, 2) + '\n');
          r.replayFile = rel(rf);
          r.text = formatResult(c.name, r);
        }
        out.push(r);
      }
      return out;
    });

    const anyFail = results.some((r) => r.verdict === 'fail');
    const anyIncomplete = results.some((r) => r.verdict === 'incomplete');
    const overall = anyFail ? 'fail' : anyIncomplete ? 'incomplete' : 'pass';

    let traceHtmlPath = null;
    if (results.some((r) => r.failure)) {
      const htmlFile = join(outDir, 'trace.html');
      writeFileSync(htmlFile, renderTraceHtml(results, { title: `reachgate: ${fileSpec}` }));
      traceHtmlPath = rel(htmlFile);
    }

    const reportObj = {
      reachgate: 2,
      tool: VERSION,
      source: fileSpec,
      verdict: overall,
      exitCode: exitCodeOf(overall),
      traceHtml: traceHtmlPath,
      results: results.map(sanitizeResult),
    };
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(reportObj, null, 2) + '\n');
    writeFileSync(join(outDir, 'report.md'), suiteMarkdown(fileSpec, results, { traceHtmlPath }));

    if (flags.json) {
      say(JSON.stringify(reportObj, null, 2));
    } else {
      for (const r of results) {
        say(r.text);
        say('');
      }
      if (!flags.quiet) {
        say(`report: ${rel(join(outDir, 'report.md'))}${traceHtmlPath ? ` · trace viewer: ${traceHtmlPath}` : ''}`);
      }
    }
    return reportObj.exitCode;
  } catch (e) {
    if (e instanceof UsageError || e?.usage) {
      warn(`reachgate: ${e.message}`);
      return EXIT.USAGE;
    }
    if (e instanceof LoadError) {
      warn(`reachgate: could not load checks: ${e.message}`);
      return EXIT.INCOMPLETE;
    }
    warn(`reachgate: could not measure: ${e?.message ?? e}`);
    if (process.env.REACHGATE_DEBUG) warn(e?.stack ?? '');
    return EXIT.INCOMPLETE;
  }
}

async function runReplay({ targetArg, tokenOrFile, configDir, cwd, cfgOpts, cliOpts, flags, say }) {
  let schedule, checkName = null, fileSpec = targetArg;
  const maybePath = resolve(cwd, tokenOrFile);
  if (existsSync(maybePath)) {
    const data = JSON.parse(readFileSync(maybePath, 'utf8'));
    schedule = data.schedule ?? data;
    if (schedule && data.error != null && schedule.expectedError == null) {
      schedule = { ...schedule, expectedError: String(data.error) };
    }
    checkName = data.check ?? schedule?.check ?? null;
    if (!fileSpec && data.source) fileSpec = data.source;
  } else {
    schedule = decodeSchedule(tokenOrFile);
    checkName = schedule?.check ?? null;
  }
  if (!fileSpec) throw new UsageError('replay needs a check file: reachgate replay <file> <token>');

  const r = await withIsolatedStdout(flags.json, async () => {
    const checks = await loadChecks(fileSpec, existsSync(resolve(cwd, fileSpec.split('#')[0])) ? cwd : configDir);
    const explicitSingleExport = fileSpec.includes('#') && checks.length === 1;
    let target;
    if (checkName) {
      target = checks.find((c) => c.name === checkName) ?? (explicitSingleExport ? checks[0] : null);
      if (!target) {
        throw new LoadError(`check "${checkName}" not found in ${fileSpec} (available: ${checks.map((c) => c.name).join(', ')})`);
      }
    } else if (checks.length > 1) {
      throw new UsageError(`replay token does not specify a check name and ${fileSpec} has multiple checks (${checks.map((c) => c.name).join(', ')}); pass ${fileSpec}#<export> or a saved replay JSON file`);
    } else {
      target = checks[0];
    }
    return verify(target.name, target.fn, { ...cfgOpts, ...target.options, ...cliOpts, replay: schedule, coverage: false });
  });
  if (flags.json) {
    say(JSON.stringify(sanitizeResult(r), null, 2));
  } else if (r.errorMismatch) {
    say(`DIFFERENT FAILURE (did not reproduce original bug): ${r.name}`);
    say(`  Expected error: ${r.errorMismatch.expected}`);
    say(`  Actual error:   ${r.errorMismatch.actual}`);
    say('');
    say(r.text);
  } else if (r.diverged || r.verdict === 'incomplete') {
    say(r.text);
  } else if (r.failure) {
    say(`REPRODUCED: ${r.name}`);
    say('');
    say(r.text);
  } else {
    say(`NOT REPRODUCED (fixed?): ${r.name} — the recorded schedule replayed cleanly without failing.`);
  }
  // Replay exit codes: 0 = reproduced exact bug, 1 = no longer fails (fixed), 3 = diverged / mismatched / incomplete
  if (r.diverged || r.verdict === 'incomplete' || r.errorMismatch) return EXIT.INCOMPLETE;
  return r.failure ? EXIT.PASS : EXIT.FAIL;
}

function runExportTest(pos, flags, cwd, say) {
  const replayFile = pos[0];
  if (!replayFile) throw new UsageError('export-test needs a saved replay file: reachgate export-test .reachgate/replays/<check>.json');
  const abs = resolve(cwd, replayFile);
  if (!existsSync(abs)) throw new UsageError(`replay file not found: ${abs}`);
  const data = JSON.parse(readFileSync(abs, 'utf8'));
  const format = flags.format ?? 'node';
  const mode = flags.standalone ? 'standalone' : 'auto';
  const code = exportTest(data.check ?? 'regression', data, { format, mode });
  if (flags.out) {
    const dest = resolve(cwd, flags.out);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, code);
    say(`wrote ${relative(cwd, dest) || dest} (${format})`);
  } else {
    say(code.trimEnd());
  }
  return EXIT.PASS;
}

function detectProject(cwd) {
  let pkg = {};
  try { pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) ?? {}; } catch { /* manual setup */ }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const script = String(pkg.scripts?.test ?? '').trim();
  const runners = [
    ['vitest', /(?:^|[\s/])vitest(?=\s|$)/],
    ['jest', /(?:^|[\s/])(?:jest|react-scripts\s+test)(?=\s|$)/],
    ['node:test', /(?:^|\s)node\s+(?:-\S+\s+)*--test(?=\s|$)/],
  ];
  // Respect the active test command over a leftover dependency. Don't guess for custom scripts.
  const matches = runners.filter(([name, re]) => script ? re.test(script) : Boolean(deps[name]));
  const runner = matches.length === 1 ? matches[0][0] : null;
  const manager = pkg.packageManager?.split?.('@')[0] ||
    (['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].find(file => existsSync(join(cwd, file)))?.split(/[.-]/)[0]);
  const pm = ['yarn', 'pnpm', 'bun'].includes(manager) ? manager : 'npm';
  return {
    runner,
    testCommand: script && !/no test specified/i.test(script) ? (pm === 'bun' ? 'bun run test' : `${pm} test`) : null,
    usesTs: existsSync(join(cwd, 'tsconfig.json')) || Boolean(deps.typescript),
  };
}

function upsertManagedSection(filePath, section) {
  const start = '<!-- reachgate:start -->';
  const end = '<!-- reachgate:end -->';
  const block = `${start}\n${section.trim()}\n${end}`;
  if (!existsSync(filePath)) {
    writeFileSync(filePath, `${block}\n`);
    return 'created';
  }
  const existing = readFileSync(filePath, 'utf8');
  const sIdx = existing.indexOf(start);
  const eIdx = existing.indexOf(end);
  if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
    const updated = existing.slice(0, sIdx) + block + existing.slice(eIdx + end.length);
    writeFileSync(filePath, updated);
    return 'updated';
  }
  const sep = existing.endsWith('\n') ? '\n' : '\n\n';
  writeFileSync(filePath, `${existing}${sep}${block}\n`);
  return 'updated';
}

function runSetup(cwd, say) {
  const info = detectProject(cwd);
  const skillRelDir = existsSync(join(cwd, '.claude'))
    ? join('.claude', 'skills', 'reachgate')
    : join('.agents', 'skills', 'reachgate');
  const skillDest = join(cwd, skillRelDir);
  mkdirSync(skillDest, { recursive: true });
  for (const name of ['SKILL.md', 'PATTERNS.md']) {
    copyFileSync(join(ROOT, 'skills', 'reachgate', name), join(skillDest, name));
  }

  const adapter = info.runner === 'node:test'
    ? 'use `verifyTest` from `reachgate/node-test`.'
    : info.runner
      ? `use \`createVerifyTest(test)\` from \`reachgate/vitest\` with the project's ${info.runner} test function if it supports ESM.`
      : 'identify the local runner first. Use `await assertVerified(...)` from `reachgate` inside an async test if supported.';
  const section = [
    '## Async verification (reachgate)',
    '',
    `For changes where requests, edits, retries, cancellation or streams can overlap, read \`${skillRelDir}/SKILL.md\` and \`${skillRelDir}/PATTERNS.md\`.`,
    '- Identify what the user must see or keep. Test ordinary use too. For cancellation, distinguish work still queued from work already started. Wait for evidence it started, cancel, then let it finish late. If the user can start again, check that case too.',
    '- A focused ordinary test is enough for a single known case. Use Reachgate when combinations of timing and failures would be easy to miss.',
    `- Reuse existing fixtures. For Reachgate checks, ${adapter}`,
    `- Keep user actions in their real order. Confirm suspected harm independently when practical. Leave the regression in ${info.testCommand ? `\`${info.testCommand}\`` : 'the project test suite'} and confirm it runs. Preserve important cases from temporary experiments.`,
    '- A runner can fail for a broken check or incomplete verification. Explain the consequence, which test protects it, any one-off checks and remaining gaps in plain language.',
  ].join('\n');

  const agentFiles = [];
  const agentsMd = join(cwd, 'AGENTS.md');
  const claudeMd = join(cwd, 'CLAUDE.md');
  if (existsSync(agentsMd)) agentFiles.push(['AGENTS.md', upsertManagedSection(agentsMd, section)]);
  if (existsSync(claudeMd)) agentFiles.push(['CLAUDE.md', upsertManagedSection(claudeMd, section)]);
  if (agentFiles.length === 0) agentFiles.push(['AGENTS.md', upsertManagedSection(agentsMd, section)]);

  say(`Detected: ${info.runner ?? 'runner unknown'}${info.usesTs ? ' (TypeScript)' : ''} · test command: ${info.testCommand ?? 'check project instructions'}`);
  say(`Installed skill: ${skillRelDir}/SKILL.md, ${skillRelDir}/PATTERNS.md`);
  say(`Instructions: ${agentFiles.map(([f, st]) => `${f} (${st})`).join(', ')}`);
  say('Guidance installed. Ask your agent for a feature and check which tests actually ran.');
  return EXIT.PASS;
}

function runInit(flags, cwd, say) {
  const isTs = !!flags.ts;
  const checkFile = isTs ? 'reachgate.checks.ts' : 'reachgate.checks.mjs';
  const tplFile = join(ROOT, 'templates', isTs ? 'check.ts' : 'check.mjs');
  const destCheck = join(cwd, checkFile);
  const destCfg = join(cwd, 'reachgate.config.json');
  const written = [];

  if (existsSync(destCheck) && !flags.force) {
    throw new UsageError(`${checkFile} already exists (use --force to overwrite)`);
  }
  copyFileSync(tplFile, destCheck);
  written.push(checkFile);

  if (!existsSync(destCfg) || flags.force) {
    writeFileSync(
      destCfg,
      JSON.stringify({ checks: `./${checkFile}`, maxPreemptions: 2, maxSchedules: 2000, maxFaultsPerRun: 2, out: '.reachgate' }, null, 2) + '\n',
    );
    written.push('reachgate.config.json');
  }

  say(`wrote ${written.join(', ')}`);
  say('next:');
  say(`  1. edit ${checkFile}: wire your real async code with sim.store / sim.service / sim.fn`);
  say('  2. reachgate run                 find race conditions & check outcomes');
  say('  3. reachgate diff --base main    compare PR behavior against main');
  say('  tip: for existing repos + coding agents, run `reachgate setup` instead to integrate into your existing test suite.');
  return EXIT.PASS;
}

function sanitizeResult(r) {
  return {
    name: r.name,
    verdict: r.verdict,
    ok: r.ok,
    schedulesRun: r.schedulesRun,
    exhaustive: r.exhaustive,
    stoppedBy: r.stoppedBy,
    incompleteReasons: r.incompleteReasons,
    errorMismatch: r.errorMismatch ?? null,
    ms: r.ms,
    outcomes: Object.keys(r.outcomes ?? {}),
    expectedOutcomes: r.expectedOutcomes ?? [],
    missingOutcomes: r.missingOutcomes ?? [],
    coverage: r.coverage ?? null,
    replayToken: r.replayToken ?? null,
    replayFile: r.replayFile ?? null,
    failure: r.failure ? {
      error: String(r.failure.error?.message ?? r.failure.error),
      reproducible: r.failure.reproducible,
      shrunk: r.failure.shrunk,
      steps: r.failure.schedule?.steps ?? [],
      trace: (r.failure.run?.trace ?? []).map((e) => ({ task: e.task, op: e.op, text: e.text })),
    } : null,
  };
}

function sanitizeForJson(obj) {
  return JSON.parse(JSON.stringify(obj, (k, v) => (v instanceof Error ? v.message : v)));
}
