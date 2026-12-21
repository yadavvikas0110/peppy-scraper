/// <reference types="node" />
/** Started by lifecycle.test.ts: opens a browser, says which process it is, then exits without closing it, or waits to be killed. */
import { browserSetup } from './helpers';

let pid = 0;
const b = browserSetup({}, { memory: { residentMb: async (pids: number[]) => { [pid] = pids; return 100; } } });
void b.pool.withPage('amazon', undefined, async () => {
  await new Promise<void>(r => { process.stdout.write(`pid=${pid}\n`, () => r()); });
  if (process.env.HOW === 'exit') process.exit(0);
  await new Promise(() => {});
});
