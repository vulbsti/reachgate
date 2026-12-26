// Run AFTER the participant finishes. Install no grader files in a participant's baseline.
import { constants, copyFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const [task, dest] = process.argv.slice(2);
if (!['feed', 'editor', 'chat', 'upload', 'queue'].includes(task) || !dest) throw Error('Expected task and submission directory');
const cwd = resolve(dest);
const react = ['feed', 'editor', 'chat'].includes(task);
const name = task + '.test.' + (react ? 'jsx' : 'mjs');
const isolated = 'independent-' + name;
const added = [];
const run = (cmd, ...args) => {
  const result = spawnSync(cmd, args, {cwd, stdio: 'inherit', timeout: 90000});
  if (result.error) throw result.error;
  return result.status ?? 2;
};
try {
  for (const file of [name, ...(['feed', 'editor'].includes(task) ? ['conduit.jsx'] : [])]) {
    const target = resolve(cwd, file === name ? isolated : file);
    copyFileSync(new URL('./checks/' + file, import.meta.url), target, constants.COPYFILE_EXCL);
    added.push(target);
  }
  if (react) process.exitCode = run('npm', 'test', '--', isolated, '--silent', '--reporter=verbose');
  if (task === 'upload') process.exitCode = run('npm', 'run', 'build-transpile-esm') || run('node', '--test', isolated);
  if (task === 'queue') process.exitCode = run('node', '--import=tsx/esm', '--test', isolated);
} finally {
  for (const path of added) rmSync(path, {force: true});
}
