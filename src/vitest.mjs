// Zero-dependency Vitest / Jest adapter: import { createVerifyTest } from 'reachgate/vitest'.
// Pass your runner's `test` (or `it`) function:
//   import { test } from 'vitest';
//   import { createVerifyTest } from 'reachgate/vitest';
//   const verify = createVerifyTest(test);
//   verify('checkout handles concurrent pay + webhook', async (sim) => { ... });
import { registerCheck } from './behavior-report.mjs';
import { assertVerified } from './verify.mjs';

export function createVerifyTest(runnerTest) {
  if (typeof runnerTest !== 'function') {
    throw new TypeError('createVerifyTest(test) expects your test runner function (e.g. Vitest `test` or `it`)');
  }
  return function verifyTest(name, fn, options = {}) {
    const finish = registerCheck(name, options, verifyTest);
    return runnerTest(name, async () => {
      await assertVerified(name, fn, options, finish);
    });
  };
}

export { assertVerified, verify } from './verify.mjs';
