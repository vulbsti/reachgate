// reachgate checks for loader.mjs (demonstrates sim.fn + sim.observe + sequence diffing):
//   node bin/reachgate.mjs run examples/history-loader/checks.mjs#fixed   # PASS (exit 0)
//   node bin/reachgate.mjs run examples/history-loader/checks.mjs         # PASS on its own, caught by diff!
import { defineCheck } from '../../src/index.mjs';
import { BuggyHistoryLoader, FixedHistoryLoader } from './loader.mjs';

export function makeHistoryCheck(LoaderClass) {
  return async (sim) => {
    const fetchPage = sim.fn(async (cursor) => ({ error: `failed:${cursor}` }), { name: 'fetchPage' });
    const loader = new LoaderClass(fetchPage);

    await sim.concurrent({
      originalReq: async () => {
        const p = loader.loadEarlier('A');
        sim.observe(loader.view());
        await p;
        sim.observe(loader.view());
      },
      currentReq: async () => {
        loader.reconnect('B');
        const p = loader.loadEarlier('B');
        sim.observe(loader.view());
        await p;
        sim.observe(loader.view());
      },
    });
  };
}

export default defineCheck(
  'history loader across reconnect (buggy)',
  makeHistoryCheck(BuggyHistoryLoader),
);

export const fixed = defineCheck(
  'history loader across reconnect (fixed)',
  makeHistoryCheck(FixedHistoryLoader),
);
