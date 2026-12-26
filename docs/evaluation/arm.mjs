// Give each participant an independent copy and an identical baseline within each task.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const [source, dest, arm, tgz] = process.argv.slice(2);
const install = arm === 'C' || arm === 'setup';
if (!source || !dest || !['A', 'B', 'C', 'setup'].includes(arm) || (install && !tgz)) {
  throw Error('Expected prepared project, new directory, A|B|C|setup and (for C or setup) a Reachgate package tarball');
}
const cwd = resolve(dest);
if (existsSync(cwd)) throw Error('Choose a fresh destination');
cpSync(resolve(source), cwd, { recursive: true, verbatimSymlinks: true,
  filter: path => !['.git', '.vite', '.vite-temp'].includes(basename(path)) });
const run = (program, ...args) => execFileSync(program, args, { cwd, stdio: 'inherit' });
if (arm === 'B' || arm === 'C') {
  const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
  const patterns = read('../../skills/reachgate/PATTERNS.md').split('\nUse `sim.fn`')[0];
  writeFileSync(join(cwd, 'AGENTS.md'), read('guidance.md') + '\n' + patterns);
}
if (install) {
  cpSync(resolve(tgz), join(cwd, 'reachgate.tgz'));
  run('npm', 'install', '--save-dev', './reachgate.tgz', '--legacy-peer-deps', '--ignore-scripts', '--no-fund', '--no-audit');
  run('node', 'node_modules/reachgate/bin/reachgate.mjs', 'setup');
}
run('git', 'init', '-q');
run('git', 'add', '.');
run('git', '-c', 'user.name=Trial', '-c', 'user.email=trial@example.invalid', 'commit', '-qm', 'Starting snapshot');
