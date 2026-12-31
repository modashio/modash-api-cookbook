import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../src/config.js';
import { countLine, run, untilInterrupted, UsageError } from '../src/run.js';
import { openStore } from '../src/store.js';
import { type Post, postIn, postKey } from '../src/track.js';

const SAMPLE = (name: string) => readFileSync(fileURLToPath(new URL(`../sample-output/${name}`, import.meta.url)), 'utf8');
const LIST = 'platform,handle,check_every_hours\ninstagram,example_baker,6\ntiktok,example_runner,\n';

async function runIn(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, now?: Date): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await run({ argv, env, cwd, print: (line) => lines.push(line), now });
  return { code, out: lines.join('\n') };
}

function folder(list = LIST): string {
  const cwd = mkdtempSync(join(tmpdir(), 'track-run-'));
  writeFileSync(join(cwd, 'creators.csv'), list);
  return cwd;
}

const usage = (cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) => assert.rejects(runIn(cwd, argv, env), UsageError) as Promise<void>;
const usageMessage = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<string> => {
  try {
    await runIn(cwd, argv, env);
  } catch (error) {
    if (error instanceof UsageError) {
      return error.message;
    }
    throw error;
  }
  throw new Error('the run started');
};

describe('track-example', () => {
  it('prints what sample-output/track-example.txt holds, and writes the same files', async () => {
    const cwd = folder();
    const { code, out } = await runIn(cwd, ['track-example']);
    assert.equal(code, 0);
    assert.equal(`${out}\n`, SAMPLE('track-example.txt'));
    assert.equal(readFileSync(join(cwd, 'output', 'mock-campaign-posts.jsonl'), 'utf8'), SAMPLE('campaign-posts.jsonl'));
    // The rewrite the next run starts with leaves one line per post, which is what the saved copy holds.
    openStore<Post>(join(cwd, 'output', 'mock-posts.jsonl'), { keyOf: postKey, rowIn: postIn, mode: 'resume' });
    assert.equal(readFileSync(join(cwd, 'output', 'mock-posts.jsonl'), 'utf8'), SAMPLE('posts.jsonl'));
  });

  it('is the same with a token or a request budget set, since it reads neither', async () => {
    for (const env of [{ MODASH_API_TOKEN: 'not-a-real-token' }, { MODASH_REQUEST_BUDGET: '1' }, { MODASH_REQUEST_BUDGET: 'lots', MODASH_API_TOKEN: 'a b' }]) {
      const { code, out } = await runIn(folder(), ['track-example'], env);
      assert.equal(code, 0);
      assert.equal(`${out}\n`, SAMPLE('track-example.txt'));
    }
  });

  it('shows one call line per request', async () => {
    const { out } = await runIn(folder(), ['track-example']);
    assert.equal(out.split('\n').filter((line) => line.startsWith('call  GET /v1/raw/')).length, 10);
    assert.match(out, /sends 10 requests for this/);
  });
});

describe('with no token', () => {
  it('runs check in mock mode and says so on the first and last line', async () => {
    const { code, out } = await runIn(folder(), ['check', 'creators.csv']);
    const lines = out.split('\n');
    assert.equal(code, 0);
    assert.match(lines[0]!, /MODASH_API_TOKEN is not set, so this is mock mode.*https:\/\/marketer\.modash\.io\/developer/);
    assert.match(lines.at(-1)!, /This was mock mode, because no token is set: nothing was sent\. A run with a token sends 5 requests for this\./);
  });

  it('says so on the first and last line with --mock too', async () => {
    const lines = (await runIn(folder(), ['pull-history', 'creators.csv', '--mock'], { MODASH_API_TOKEN: 'not-a-real-token' })).out.split('\n');
    assert.match(lines[0]!, /^Mock mode: the answers come from the invented creators/);
    assert.match(lines.at(-1)!, /This was mock mode: nothing was sent\./);
  });

  it('starts the last search\'s results over with each mock run', async () => {
    const cwd = folder();
    await runIn(cwd, ['check', 'creators.csv']);
    await runIn(cwd, ['find', '@examplebrand', '--mock']);
    await runIn(cwd, ['check', 'creators.csv']);
    assert.throws(() => readFileSync(join(cwd, 'output', 'mock-campaign-posts.jsonl')));
  });

  it('refuses a handle mock mode has no answer for, before any request', async () => {
    const cwd = folder('platform,handle\ninstagram,example_baker\ninstagram,someone_else\n');
    const message = await usageMessage(cwd, ['check', 'creators.csv']);
    assert.match(message, /line 3 "instagram, someone_else, ": mock mode knows only the invented creators in fixtures\/demo-feeds\.json: instagram @example_baker, /);
    assert.match(message, /A real creator needs a token/);
    assert.throws(() => readFileSync(join(cwd, 'output', 'mock-posts.jsonl')));
  });

  it('does not check the handles for an estimate', async () => {
    assert.equal((await runIn(folder('platform,handle\ninstagram,someone_else\n'), ['estimate', 'creators.csv'])).code, 0);
  });
});

describe('checks before a run', () => {
  it('lists every problem at once and writes nothing', async () => {
    const cwd = folder();
    const message = await usageMessage(cwd, ['check', 'missing.csv', '--max-pages', '0', '--every', 'daily', '--max-requests', '1.5', '--since', '2026-01-01']);
    for (const part of ['check does not take --since', '--max-pages must be a whole number above 0, got "0"', '--every must be a number of hours above 0, got "daily"', '--max-requests must be a whole number above 0, got "1.5"', 'could not read missing.csv']) {
      assert.ok(message.includes(part), part);
    }
    assert.throws(() => readFileSync(join(cwd, 'output', 'mock-posts.jsonl')));
  });

  it('lists a problem in the environment together with a problem in the command', async () => {
    const message = await usageMessage(folder(), ['check', 'creators.csv', '--max-pages', '0'], { MODASH_REQUEST_BUDGET: 'lots' });
    assert.ok(message.includes('MODASH_REQUEST_BUDGET must be a whole number above 0.'));
    assert.ok(message.includes('--max-pages must be a whole number above 0'));
  });

  it('refuses a token with a line break inside, and names the variable, not the value', async () => {
    const message = await usageMessage(folder(), ['check', 'creators.csv'], { MODASH_API_TOKEN: 'abc\ndef' });
    assert.match(message, /MODASH_API_TOKEN must be one line with no spaces/);
    assert.ok(!message.includes('abc') && !message.includes('def'), message);
  });

  it('refuses a token with a space inside', () => usage(folder(), ['find', 'rye'], { MODASH_API_TOKEN: 'abc def' }));

  it('trims a token, so a pasted line break at the end does no harm', () => {
    assert.deepEqual(loadConfig({ MODASH_API_TOKEN: ' abc\n' }), { config: { apiToken: 'abc', requestBudget: 100, retentionDays: 30 } });
  });

  it('refuses a date that is not one', () => usage(folder(), ['pull-history', 'creators.csv', '--since', '2026-02-30']));
  it('refuses an unknown command', () => usage(folder(), ['track', 'creators.csv']));
  it('refuses an unknown option', () => usage(folder(), ['check', 'creators.csv', '--fast']));
  it('refuses two files', () => usage(folder(), ['check', 'creators.csv', 'more.csv']));
  it('refuses a file to track-example', () => usage(folder(), ['track-example', 'creators.csv']));
  it('refuses a budget in the environment that is not a number', () => usage(folder(), ['check', 'creators.csv'], { MODASH_REQUEST_BUDGET: 'lots' }));

  it('refuses the whole list when one row is bad, says how to fix it, and writes nothing', async () => {
    const cwd = folder('platform,handle,check_every_hours\ninstagram,example_baker,\nfacebook,example_page,\ntiktok,example_runner,often\n');
    const message = await usageMessage(cwd, ['check', 'creators.csv']);
    assert.match(message, /^creators\.csv has 2 rows the tool cannot use:/);
    assert.match(message, /line 3 "facebook, example_page, ": platform must be instagram, tiktok or youtube/);
    assert.match(message, /line 4 "tiktok, example_runner, often": check_every_hours must be a number above 0/);
    assert.match(message, /Fix or remove these lines, then run the same command again\.$/);
    assert.throws(() => readFileSync(join(cwd, 'output', 'mock-posts.jsonl')));
  });

  it('lists at most 20 bad rows', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => `facebook,example_${i}\n`).join('');
    const message = await usageMessage(folder(`platform,handle\n${rows}`), ['estimate', 'creators.csv']);
    assert.match(message, /has 25 rows the tool cannot use/);
    assert.equal(message.split('\n').filter((line) => line.startsWith('    line ')).length, 20);
    assert.match(message, /and 5 more\n/);
  });

  it('prints the usage for -h', async () => {
    const { code, out } = await runIn(folder(), ['-h']);
    assert.equal(code, 0);
    assert.match(out, /npm run pull-history -- <file>/);
  });
});

describe('estimate', () => {
  it('needs no token and counts requests from the list and the rates', async () => {
    const { code, out } = await runIn(folder(), ['estimate', 'creators.csv', '--every', '12', '--max-pages', '5']);
    assert.equal(code, 0);
    assert.match(out, /up to 5 pages per creator, so at most 10 requests/);
    assert.match(out, /6 checks a day/);
    assert.match(out, /6 requests a day, about 180 in a 30-day month/);
  });
});

describe('delete-expired', () => {
  const env = { OUTPUT_RETENTION_DAYS: '7' };

  it('needs no token, deletes posts and the last search past the period, and find lists none of them', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'track-run-'));
    const lines: string[] = [];
    const go = (day: string, ...argv: string[]) => run({ argv, env, cwd, print: (line) => lines.push(line), now: new Date(day) });
    const post = { platform: 'instagram', handle: 'example_baker', postId: '1', url: null, postedAt: null, caption: '#examplebrand', tagged: [], likes: 1, comments: 1, views: null, firstSeenAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
    mkdirSync(join(cwd, 'output'));
    writeFileSync(join(cwd, 'output', 'posts.jsonl'), `${JSON.stringify(post)}\n`);

    assert.equal(await go('2026-01-07T00:00:00Z', 'find', '#examplebrand'), 0);
    assert.match(lines.at(-1)!, /^1 of 1 stored post matches/);
    assert.equal(await go('2026-01-08T00:00:00Z', 'find', '#examplebrand'), 0);
    assert.match(lines.at(-1)!, /holds no posts yet/);
    assert.equal(await go('2026-01-07T00:00:00Z', 'delete-expired'), 0);
    assert.equal(lines.at(-1), 'Deleted 0 stored posts last read 7 days ago or more.');
    assert.equal(await go('2026-01-08T00:00:00Z', 'delete-expired'), 0);
    assert.equal(lines.at(-1), 'Deleted 1 stored post last read 7 days ago or more.');
    assert.equal(readFileSync(join(cwd, 'output', 'posts.jsonl'), 'utf8'), '');
    assert.equal(existsSync(join(cwd, 'output', 'campaign-posts.jsonl')), false);
  });

  it('refuses a retention period that is not 1 to 365 whole days', async () => {
    for (const days of ['0', '1.5', '366', 'forever']) {
      await assert.rejects(run({ argv: ['delete-expired'], env: { OUTPUT_RETENTION_DAYS: days }, print: () => {} }), /OUTPUT_RETENTION_DAYS must be a whole number of days from 1 to 365/);
    }
  });
});

describe('the budget', () => {
  it('stops before the request that would go over, keeps what was stored and exits 1', async () => {
    const cwd = folder();
    const { code, out } = await runIn(cwd, ['pull-history', 'creators.csv', '--mock', '--max-requests', '2'], {}, new Date('2026-01-10T09:00:00.000Z'));
    assert.equal(code, 1);
    assert.match(out, /instagram  @example_baker +2 pages   6 new, 0 read again/);
    assert.match(out, /Stopped: this run's budget of 2 requests does not cover the next request/);
    assert.match(out.split('\n').at(-1)!, /^Mock mode: nothing was sent\. A run with a token sends 2 requests up to this point\./);
    assert.equal(readFileSync(join(cwd, 'output', 'mock-posts.jsonl'), 'utf8').trim().split('\n').length, 6);
  });

  it('refuses a check budget that cannot cover one creator, before anything is sent', async () => {
    const message = await usageMessage(folder(), ['check', 'creators.csv', '--mock', '--max-requests', '11']);
    assert.match(message, /check needs --max-requests of 12 or more: one creator can take 3 pages \(--max-pages\), each sent up to 4 times\. Got 11\./);
  });

  it('does not start a creator\'s check the budget left may not finish', async () => {
    const { code, out } = await runIn(folder(), ['check', 'creators.csv', '--mock', '--max-requests', '12']);
    assert.equal(code, 1);
    assert.match(out, /instagram  @example_baker/);
    assert.match(out, /1 creator not finished\./);
    assert.match(out, /does not cover the next creator, who can take up to 12 requests/);
  });
});

describe('find', () => {
  it('says so when nothing is stored yet, and exits 0', async () => {
    const { code, out } = await runIn(folder(), ['find', '#examplebrand']);
    assert.equal(code, 0);
    assert.match(out, /^output\/posts\.jsonl holds no posts yet, so nothing matches\. Run pull-history or check first, or add --mock to search what a mock run stored\.$/);
  });

  it('reads what a mock run stored with --mock, and sends nothing', async () => {
    const cwd = folder();
    await runIn(cwd, ['check', 'creators.csv']);
    const { code, out } = await runIn(cwd, ['find', '@examplebrand', 'rye', '--mock']);
    assert.equal(code, 0);
    assert.match(out, /4 of 12 stored posts match @examplebrand or rye/);
  });

  it('reads output/posts.jsonl without --mock, token or not', async () => {
    const cwd = folder();
    await runIn(cwd, ['check', 'creators.csv']);
    for (const env of [{}, { MODASH_API_TOKEN: 'not-a-real-token' }]) {
      assert.match((await runIn(cwd, ['find', 'rye'], env)).out, /^output\/posts\.jsonl holds no posts yet/);
    }
  });

  it('leaves the posts file as it is, with a line for each time a post was read', async () => {
    const cwd = folder();
    await runIn(cwd, ['track-example']);
    const before = readFileSync(join(cwd, 'output', 'mock-posts.jsonl'), 'utf8');
    await runIn(cwd, ['find', 'rye', '--mock']);
    assert.notEqual(before, SAMPLE('posts.jsonl'));
    assert.equal(readFileSync(join(cwd, 'output', 'mock-posts.jsonl'), 'utf8'), before);
  });

  it('refuses no terms, and a bare #', async () => {
    await usage(folder(), ['find']);
    await usage(folder(), ['find', '#']);
  });
});

describe('the README', () => {
  const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');

  it('shows the example output as sample-output/track-example.txt holds it', () => {
    assert.ok(readme.includes(SAMPLE('track-example.txt')));
  });

  it('shows the estimate the example list gives', async () => {
    const example = readFileSync(fileURLToPath(new URL('../creators.example.csv', import.meta.url)), 'utf8');
    const cwd = folder(example);
    const { out } = await runIn(cwd, ['estimate', 'creators.csv']);
    assert.ok(readme.includes(out.replaceAll('creators.csv', 'creators.example.csv')));
  });
});

describe('a run with a token, answered by a stand-in for fetch', () => {
  const TOKEN = { MODASH_API_TOKEN: 'not-a-real-token' };
  async function withFetch(answer: (url: URL) => { status: number; body: unknown }, work: () => Promise<void>) {
    const real = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const { status, body } = answer(new URL(String(input)));
      return new Response(JSON.stringify(body), { status });
    };
    try {
      await work();
    } finally {
      globalThis.fetch = real;
    }
  }
  const page = { user_feed: { items: [{ id: '1', author: { id: '7', uniqueId: 'example_runner' } }] }, hasMore: false };

  it('says to fix or remove the row of an account the API refused, not to run again', async () => {
    const answer = (url: URL) => (url.pathname.includes('/ig/') ? { status: 404, body: { error: true, code: 'example_code', message: 'not found' } } : { status: 200, body: page });
    await withFetch(answer, async () => {
      const { code, out } = await runIn(folder(), ['check', 'creators.csv'], TOKEN);
      assert.equal(code, 1);
      assert.match(out, /1 creator failed: the API refused this account, so a rerun fails the same way\. Fix the handle or remove that row in your list\.\n  error: instagram @example_baker: /);
      assert.doesNotMatch(out, /Run the same command again/);
    });
  });

  for (const command of ['check', 'pull-history']) {
    it(`${command} warns about repeat costs and advises pausing after a second cursor refusal`, async () => {
      const cwd = folder('platform,handle\ninstagram,example_baker\n');
      const answer = (url: URL) => url.searchParams.has('after')
        ? { status: 400, body: { error: true, code: 'example_code', message: 'bad cursor' } }
        : { status: 200, body: { items: [{ pk: '1' }], more_available: true, end_cursor: 'next' } };
      await withFetch(answer, async () => {
        const first = await runIn(cwd, [command, 'creators.csv'], TOKEN);
        assert.equal(first.code, 1);
        assert.match(first.out, /Try once more .*Each page read again from the top costs another request/);
        assert.match(first.out, /--max-requests 100, each run can send at most 100 requests/);
        const second = await runIn(cwd, [command, 'creators.csv'], TOKEN);
        assert.equal(second.code, 1);
        assert.match(second.out, /Remove the affected rows from scheduled runs/);
        assert.match(second.out, /error: instagram @example_baker:/);
        assert.doesNotMatch(second.out, /Run the same command again|Try once more|Fix the handle/);
      });
    });
  }

  it('keeps a repeatedly refused creator out of the advice after a budget stop', async () => {
    const cwd = folder();
    const answer = (url: URL) => url.searchParams.has('after')
      ? { status: 400, body: { error: true, code: 'example_code', message: 'bad cursor' } }
      : { status: 200, body: { items: [{ pk: '1' }], more_available: true, end_cursor: 'next' } };
    await withFetch(answer, async () => {
      const args = ['check', 'creators.csv', '--max-requests', '12'];
      await runIn(cwd, args, TOKEN);
      const { code, out } = await runIn(cwd, args, TOKEN);
      assert.equal(code, 1);
      assert.match(out, /Remove the affected rows from scheduled runs/);
      assert.match(out, /1 creator not finished/);
      assert.match(out, /--max-requests 12, each run can send at most 12 requests/);
      assert.match(out, /only the unfinished rows/);
      assert.doesNotMatch(out, /same command|Try once more/);
    });
  });

  it('says to fix the problem first when the API refuses the token', async () => {
    await withFetch(() => ({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'invalid' } }), async () => {
      const { code, out } = await runIn(folder(), ['check', 'creators.csv'], TOKEN);
      assert.equal(code, 1);
      assert.match(out, /Fix the problem above first\./);
      assert.doesNotMatch(out, /Run the same command again/);
    });
  });
});

describe('the lock', () => {
  const lockIn = (cwd: string, name: string) => join(cwd, 'output', name);
  const holdLock = (cwd: string, name: string, pid: number) => {
    mkdirSync(join(cwd, 'output'), { recursive: true });
    writeFileSync(lockIn(cwd, name), JSON.stringify({ pid, startedAt: '2026-01-10T09:00:00.000Z' }));
  };

  it('refuses a second run while the first holds the lock, and says which file to delete', async () => {
    const cwd = folder();
    holdLock(cwd, 'mock-run.lock', process.pid);
    const message = await usageMessage(cwd, ['check', 'creators.csv', '--mock']);
    assert.match(message, new RegExp(`Another run \\(process ${process.pid}, started 2026-01-10T09:00:00\\.000Z\\) is using the output files`));
    assert.match(message, /If no run is going, delete output\/mock-run\.lock and run the same command again\./);
    assert.ok(existsSync(lockIn(cwd, 'mock-run.lock')));
    assert.throws(() => readFileSync(join(cwd, 'output', 'mock-posts.jsonl')));
  });

  it('refuses a lock file that does not say which run holds it', async () => {
    const cwd = folder();
    mkdirSync(join(cwd, 'output'));
    writeFileSync(lockIn(cwd, 'mock-run.lock'), '');
    assert.match(await usageMessage(cwd, ['pull-history', 'creators.csv']), /^Another run may be using the output files: output\/mock-run\.lock is there\..*delete output\/mock-run\.lock/);
  });

  it('takes over a lock whose run is no longer alive, says so, and removes it at the end', async () => {
    const cwd = folder();
    const ended = spawnSync(process.execPath, ['-e', '']).pid!;
    holdLock(cwd, 'mock-run.lock', ended);
    const { code, out } = await runIn(cwd, ['pull-history', 'creators.csv']);
    assert.equal(code, 0);
    assert.match(out.split('\n')[0]!, new RegExp(`^Took over output/mock-run\\.lock from process ${ended}, started 2026-01-10T09:00:00\\.000Z, which is no longer running\\.$`));
    assert.ok(!existsSync(lockIn(cwd, 'mock-run.lock')));
  });

  it('locks the mock files and the real files apart', async () => {
    const cwd = folder();
    holdLock(cwd, 'run.lock', process.pid);
    assert.equal((await runIn(cwd, ['check', 'creators.csv'])).code, 0);
    assert.ok(existsSync(lockIn(cwd, 'run.lock')));
  });
});

describe('Ctrl-C', () => {
  const press = () => process.emit('SIGINT');
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it('asks the work to stop on the first press, and takes a second signal within a second as the same press', async () => {
    const said: string[] = [];
    const result = await untilInterrupted(
      async (shouldStop) => {
        assert.equal(shouldStop(), false);
        press();
        press();
        await tick();
        return shouldStop();
      },
      { onFirst: () => said.push('first'), onSecond: () => said.push('second') },
    );
    assert.equal(result, true);
    assert.deepEqual(said, ['first']);
  });

  it('stops listening once the work is done', async () => {
    const before = process.listenerCount('SIGINT');
    await untilInterrupted(async () => undefined, { onFirst: () => undefined, onSecond: () => undefined });
    assert.equal(process.listenerCount('SIGINT'), before);
  });
});

describe('countLine', () => {
  it('shows the change in billing.rawRequests next to what the run sent', () => {
    assert.equal(
      countLine({ sent: 12, unanswered: 2 }, 4500, 4489),
      'billing.rawRequests went from 4,500 to 4,489 during this run: a change of 11 for 12 requests sent, of which 2 got no answer. Requests sent with the same token by anything else in that time count too.',
    );
  });

  it('says to check the balance when the count cannot be read after the run', () => {
    assert.match(countLine({ sent: 3, unanswered: 1 }, 4500, undefined), /Could not read billing\.rawRequests/);
  });
});
