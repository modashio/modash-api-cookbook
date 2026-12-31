// A child process for run.test.ts: a second Ctrl-C ends the process, so the test cannot run it in its own.
// One page cannot be saved, then Ctrl-C comes twice, more than a second apart, during the last balance read.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { checkpointPath } from '../src/progress.js';
import { run } from '../src/run.js';

const cwd = process.argv[2] as string;
mkdirSync(`${checkpointPath(join(cwd, 'output'), '', { platform: 'tiktok', location: undefined, followers: undefined, lastPosted: undefined })}.tmp`, { recursive: true });
let balances = 0;
globalThis.fetch = async (target) => {
  const url = String(target);
  if (url.endsWith('/user/info')) {
    if (++balances === 2) {
      process.emit('SIGINT');
      await new Promise((done) => setTimeout(done, 1100));
      process.emit('SIGINT');
    }
    return Response.json({ error: false, billing: { credits: 500 } });
  }
  if (url.endsWith('/search')) {
    const platform = url.includes('/tiktok/') ? 'tiktok' : 'instagram';
    return Response.json({ error: false, total: 1, lookalikes: [{ userId: `${platform}-1`, profile: { username: 'example_1', followers: 1000 } }], directs: [] });
  }
  if (url.endsWith('/report')) {
    return Response.json({ error: true }, { status: 504 });
  }
  throw new Error(`Unexpected request in the test: ${url}`);
};
process.exitCode = await run({ argv: ['find', 'instagram', 'tiktok', '--creators', '1', '--pick', 'instagram:example_1,tiktok:example_1'], env: { MODASH_API_TOKEN: 'test-token' }, cwd, print: console.log, waits: { spacingMs: 0, retryDelayMs: 0 } });
