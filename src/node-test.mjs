// First-class node:test adapter: import { verifyTest } from 'reachgate/node-test'.
import test from 'node:test';
import { registerCheck } from './behavior-report.mjs';
import { assertVerified } from './verify.mjs';

export function verifyTest(name, fn, options = {}) {
  const finish = registerCheck(name, options, verifyTest);
  return test(name, async () => {
    await assertVerified(name, fn, options, finish);
  });
}

export { assertVerified, verify } from './verify.mjs';
