// Prepare a disposable application. No upstream remote or Reachgate source in the result.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [task, dest] = process.argv.slice(2);
const redux = ['gothinkster/react-redux-realworld-example-app', 'ee72eba4056392c95a27bc48d385d3f54ba38a18'];
const projects = {
  feed: redux, editor: redux,
  chat: ['openai/openai-responses-starter-app', '0fae283f12ca3f71015cd9fa3f9b28df97e9ae21'],
  queue: ['sindresorhus/p-queue', '7f272ab5ff2254c0dc2537b7977e88ede1cd55e8'],
  upload: ['tus/tus-js-client', 'ebce60744e920d511fe208228d91d6f482330b8a'],
};
if (!Object.hasOwn(projects, task) || !dest) throw Error('Expected feed|editor|chat|queue|upload and a new directory');
const [repo, revision] = projects[task];
const cwd = resolve(dest);
mkdirSync(cwd);
const run = (program, ...args) => execFileSync(program, args, { cwd, stdio: 'inherit' });
run('git', 'init', '-q');
run('git', 'fetch', '-q', '--depth=1', 'https://github.com/' + repo, revision);
run('git', 'checkout', '-q', '--detach', revision);
rmSync(join(cwd, '.git'), { recursive: true });
const file = join(cwd, 'package.json');
const pkg = JSON.parse(readFileSync(file, 'utf8'));
if (projects[task] === redux || task === 'chat') {
  // These snapshots have no feature tests. Give all arms the same ESM-compatible test command.
  if (pkg.scripts.test) pkg.scripts['test:legacy'] = pkg.scripts.test;
  pkg.scripts.test = 'NODE_OPTIONS=--no-experimental-webstorage vitest run';
  Object.assign(pkg.devDependencies, { vitest: '3.2.6', jsdom: '26.1.0' });
  writeFileSync(join(cwd, 'vitest.config.mjs'), `import { fileURLToPath } from 'node:url';
export default {
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  test: { environment: 'jsdom' },
  esbuild: ${task === 'chat' ? "{ jsx: 'automatic' }" : "{ loader: 'jsx', exclude: /node_modules/, include: /\\.jsx?$/ }"},
};
`);
}
if (task === 'queue') {
  pkg.scripts['test:full'] = pkg.scripts.test;
  pkg.scripts.test = 'node --import=tsx/esm --test --test-timeout=60000 test/*.ts';
}
if (task === 'upload') {
  // The upstream test-node also sends large files to a live server. Only use the local specs.
  pkg.scripts.test = 'npm run build-transpile-esm && jasmine test/spec/test-common.js';
}
writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
run('npm', 'install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund');
