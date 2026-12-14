// Zero-dependency V8 precise coverage collector using node:inspector.
// Started eagerly at import time so lazily-parsed uncalled methods are cataloged accurately,
// and flushes per-window counts so each verify() run reports only its own coverage.
import inspector from 'node:inspector';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { relative, resolve, sep, dirname } from 'node:path';

const SELF_DIR = resolve(dirname(fileURLToPath(import.meta.url)));

let covSession = null;
const knownFunctions = new Map(); // scriptUrl -> Map<fnKey, { functionName, startOffset, endOffset }>

function ensureCoverageSession() {
  if (covSession !== null) return covSession;
  if (process.env.REACHGATE_NO_COVERAGE) {
    covSession = false;
    return false;
  }
  try {
    const session = new inspector.Session();
    session.connect();
    const post = (method, params = {}) => {
      let out, err;
      session.post(method, params, (e, r) => { err = e; out = r; });
      if (err) throw err;
      return out;
    };
    post('Profiler.enable');
    post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    covSession = { post };
    return covSession;
  } catch {
    covSession = false;
    return false;
  }
}

// Start V8 coverage eagerly at import time so modules imported after reachgate include uncalled methods.
ensureCoverageSession();

function takeAndCatalog() {
  const s = ensureCoverageSession();
  if (!s) return null;
  try {
    const { result } = s.post('Profiler.takePreciseCoverage');
    for (const script of result) {
      if (!script.url?.startsWith('file://')) continue;
      let fns = knownFunctions.get(script.url);
      if (!fns) {
        fns = new Map();
        knownFunctions.set(script.url, fns);
      }
      for (const fn of script.functions) {
        if (!fn.functionName || !fn.ranges[0]) continue;
        const r0 = fn.ranges[0];
        const key = `${fn.functionName}@${r0.startOffset}:${r0.endOffset}`;
        if (!fns.has(key)) fns.set(key, { functionName: fn.functionName, startOffset: r0.startOffset, endOffset: r0.endOffset });
      }
    }
    return result;
  } catch {
    return null;
  }
}

export function startCoverage() {
  if (!takeAndCatalog()) return null;
  return {
    stop(cwd = process.cwd(), ignorePaths = []) {
      const scripts = takeAndCatalog();
      if (!scripts) return null;
      return summarizeCoverageWindow(scripts, cwd, ignorePaths);
    },
  };
}

function summarizeCoverageWindow(scripts, cwd, ignorePaths) {
  const root = resolve(cwd);
  const resolvedIgnore = ignorePaths.map((p) => resolve(p));
  const files = [];

  for (const script of scripts) {
    if (!script.url || !script.url.startsWith('file://')) continue;
    let absPath;
    try {
      absPath = fileURLToPath(script.url);
    } catch {
      continue;
    }
    // Always exclude reachgate's own internal src/ modules
    if (absPath.startsWith(SELF_DIR + sep)) continue;
    const rel = relative(root, absPath);
    if (rel.startsWith('..') || rel.includes(`node_modules${sep}`) || rel.startsWith('node_modules')) continue;
    if (/\.(test|spec|verify)\.[cm]?[jt]sx?$/.test(rel)) continue;
    if (resolvedIgnore.some((p) => absPath === p)) continue;
    if (!existsSync(absPath)) continue;

    const seenKeys = new Set();
    let anyHitInThisRun = false;
    const windowFns = [];

    for (const fn of script.functions) {
      if (!fn.functionName || !fn.ranges[0]) continue;
      const r0 = fn.ranges[0];
      const key = `${fn.functionName}@${r0.startOffset}:${r0.endOffset}`;
      seenKeys.add(key);
      if (fn.ranges.some((r) => r.count > 0)) anyHitInThisRun = true;
      windowFns.push(fn);
    }

    if (!anyHitInThisRun) continue;

    const catalog = knownFunctions.get(script.url);
    if (catalog) {
      for (const [key, meta] of catalog.entries()) {
        if (seenKeys.has(key)) continue;
        windowFns.push({
          functionName: meta.functionName,
          ranges: [{ startOffset: meta.startOffset, endOffset: meta.endOffset, count: 0 }],
        });
      }
    }

    const src = readFileSync(absPath, 'utf8');
    const lines = src.split('\n');
    const lineStarts = [];
    let offset = 0;
    for (const line of lines) {
      lineStarts.push(offset);
      offset += line.length + 1;
    }

    const offsetToLine = (off) => {
      let lo = 0, hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= off) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    };

    const isCodeLine = (lineNum) => {
      const text = (lines[lineNum - 1] ?? '').trim();
      if (!text) return false;
      if (text.startsWith('//') || text.startsWith('/*') || text.startsWith('*') || text.startsWith('*/')) return false;
      if (text.startsWith('import ') || text.startsWith('export type ') || text.startsWith('interface ') || text.startsWith('type ')) return false;
      if (/^[{}()[\];,]+$/.test(text)) return false;
      return true;
    };

    const hitLines = new Set();
    const missedLines = new Set();
    const uncalledFunctions = [];

    for (const fn of windowFns) {
      const rootRange = fn.ranges[0];
      if (!rootRange) continue;
      if (rootRange.count === 0) {
        if (fn.functionName !== '<instance_members_initializer>') {
          uncalledFunctions.push({ name: fn.functionName, line: offsetToLine(rootRange.startOffset) });
        }
        const sLine = offsetToLine(rootRange.startOffset);
        const eLine = offsetToLine(Math.max(rootRange.startOffset, rootRange.endOffset - 1));
        for (let ln = sLine; ln <= eLine; ln++) if (isCodeLine(ln)) missedLines.add(ln);
        continue;
      }
      for (const r of fn.ranges) {
        const sLine = offsetToLine(r.startOffset);
        const eLine = offsetToLine(Math.max(r.startOffset, r.endOffset - 1));
        for (let ln = sLine; ln <= eLine; ln++) {
          if (!isCodeLine(ln)) continue;
          if (r.count > 0) hitLines.add(ln);
          else missedLines.add(ln);
        }
      }
    }

    const uncovered = [...missedLines].sort((a, b) => a - b);
    const total = new Set([...hitLines, ...missedLines]).size;
    if (total === 0) continue;
    const covered = total - uncovered.length;
    files.push({
      file: rel,
      covered,
      total,
      percent: Math.round((covered / total) * 100),
      uncoveredLines: uncovered,
      uncalledFunctions: uncalledFunctions.sort((a, b) => a.line - b.line),
    });
  }
  return files.sort((a, b) => a.file.localeCompare(b.file));
}
