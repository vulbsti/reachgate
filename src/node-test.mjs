// First-class node:test adapter: import { verifyTest } from 'reachgate/node-test'.
import test from 'node:test';
import { assertVerified } from './verify.mjs';

export function verifyTest(name, fn, options = {}) {
  return test(name, async () => {
    await assertVerified(name, fn, options);
  });
}

export { assertVerified, verify } from './verify.mjs';
