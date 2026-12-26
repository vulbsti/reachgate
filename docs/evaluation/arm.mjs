// Give each participant an independent copy and an identical baseline within each task.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const [source, dest, arm, tgz] = process.argv.slice(2);
if (!source || !dest || !['A', 'B', 'C'].includes(arm) || (arm === 'C' && !tgz)) {
  throw Error('Expected prepared project, new directory, A|B|C and (for C) a Reachgate package tarball');
}
const cwd = resolve(dest);
if (existsSync(cwd)) throw Error('Choose a fresh destination');
cpSync(resolve(source), cwd, { recursive: true, verbatimSymlinks: true,
  filter: path => !['.git', '.vite', '.vite-temp'].includes(basename(path)) });
const run = (program, ...args) => execFileSync(program, args, { cwd, stdio: 'inherit' });
if (arm !== 'A') {
  const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
  const patterns = read('../../skills/reachgate/PATTERNS.md').split('\nUse `sim.fn`')[0];
  writeFileSync(join(cwd, 'AGENTS.md'), read('guidance.md') + '\n' + patterns);
}
if (arm === 'C') {
  cpSync(resolve(tgz), join(cwd, 'reachgate.tgz'));
  run('npm', 'install', '--save-dev', './reachgate.tgz', '--legacy-peer-deps', '--ignore-scripts', '--no-fund', '--no-audit');
  run('node', 'node_modules/reachgate/bin/reachgate.mjs', 'setup');
}
run('git', 'init', '-q');
run('git', 'add', '.');
run('git', '-c', 'user.name=Trial', '-c', 'user.email=trial@example.invalid', 'commit', '-qm', 'Starting snapshot');
