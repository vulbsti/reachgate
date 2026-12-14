// Loading check suites from JS/MJS/CJS/TS files and reading reachgate.config.json.
import { pathToFileURL } from 'node:url';
import { resolve, extname, dirname } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { defineSuite } from './verify.mjs';

export const CONFIG_FILE = 'reachgate.config.json';

export class LoadError extends Error {
  constructor(message, { usage = false, cause } = {}) {
    super(message, { cause });
    this.name = 'LoadError';
    this.usage = usage;
  }
}

export function readConfig(cwd = process.cwd(), file = null) {
  const p = resolve(cwd, file ?? CONFIG_FILE);
  if (!existsSync(p)) {
    if (file) throw new LoadError(`config file not found: ${p}`, { usage: true });
    return { config: {}, dir: cwd };
  }
  try {
    return { config: JSON.parse(readFileSync(p, 'utf8')), dir: dirname(p), file: p };
  } catch (e) {
    throw new LoadError(`could not parse ${p}: ${e.message}`, { cause: e });
  }
}

const SUPPORTED = new Set(['.mjs', '.js', '.cjs', '.ts', '.mts']);

/**
 * Load checks from a module path (`file.mjs` or `file.ts#exportName`).
 * Accepts default export as: a single async function, an array of checks, or `{ name: fn }` map.
 */
export async function loadChecks(spec, cwd = process.cwd()) {
  if (!spec) {
    throw new LoadError('no check file specified: pass a file path or set "checks" in reachgate.config.json', { usage: true });
  }
  const [filePart, exportName] = spec.split('#');
  const absPath = resolve(cwd, filePart);
  if (!existsSync(absPath)) {
    throw new LoadError(`check file not found: ${absPath}`, { usage: true });
  }
  const ext = extname(absPath);
  if (!SUPPORTED.has(ext)) {
    throw new LoadError(`unsupported file extension "${ext || '(none)'}" (use .mjs, .js, .cjs, .ts, or .mts)`, { usage: true });
  }

  let mod;
  try {
    // Cache-busting query string ensures fresh module load across git worktrees or repeated runs
    const href = `${pathToFileURL(absPath).href}?rg=${Date.now()}-${Math.random().toString(36).slice(2)}`;
    mod = await import(href);
  } catch (e) {
    if ((ext === '.ts' || ext === '.mts') && /ERR_UNKNOWN_FILE_EXTENSION|SyntaxError/.test(String(e?.code || e?.name || e?.message))) {
      throw new LoadError(
        `could not load TypeScript file ${absPath} on Node ${process.version}: native .ts loading requires Node 22.6+ (or run with a TS loader like tsx)`,
        { cause: e },
      );
    }
    throw new LoadError(`could not import ${absPath}: ${e?.message ?? e}`, { cause: e });
  }

  let target = exportName ? mod[exportName] : (mod.default ?? mod.checks ?? mod.suite);
  if (!target) {
    // Fallback: collect all exported async/sync functions if no default export was used
    const fns = Object.entries(mod).filter(([, v]) => typeof v === 'function');
    if (!exportName && fns.length > 0) {
      return fns.map(([name, fn]) => ({ name, fn, options: {} }));
    }
    throw new LoadError(
      `${absPath} has no ${exportName ? `export "${exportName}"` : 'default export (or exported checks)'}`,
      { usage: true },
    );
  }

  if (typeof target === 'function') {
    return [{ name: exportName || target.name || filePart, fn: target, options: {} }];
  }
  if (typeof target === 'object' && typeof target.fn === 'function') {
    return [{ name: target.name || exportName || filePart, fn: target.fn, options: target.options ?? {} }];
  }
  return defineSuite(target);
}
