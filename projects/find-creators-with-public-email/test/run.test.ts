import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { UsageError } from '../src/args.js';
import { untilInterrupted } from '../src/interrupt.js';
import { run } from '../src/run.js';

interface Sent {
  url: string;
  method: string | undefined;
  body: unknown;
}

/** Replaces `fetch` with `answer` for the length of `work`, and returns every request it saw. */
async function withApi(answer: (sent: Sent) => { status: number; body: unknown }, work: () => Promise<void>): Promise<Sent[]> {
  const requests: Sent[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const sent = { url: String(url), method: init?.method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
    requests.push(sent);
    const { status, body } = answer(sent);
    return new Response(JSON.stringify(body), { status });
  };
  try {
    await work();
  } finally {
    globalThis.fetch = realFetch;
  }
  return requests;
}

const platformOf = (url: string) => /\/v1\/(instagram|tiktok|youtube)\//.exec(url)?.[1] ?? '';

const result = (platform: string, n: number) => ({ userId: `${platform}-${n}`, profile: { username: `example_${n}`, url: `https://example.com/${platform}/example_${n}`, followers: n * 1000 } });

/** An API that knows one location, returns two creators on each platform, and gives creator 1 the same address everywhere. */
const exampleApi = ({ url }: Sent) => {
  const platform = platformOf(url);
  if (url.endsWith('/user/info')) {
    return { status: 200, body: { error: false, billing: { credits: 500, rawRequests: 0 } } };
  }
  if (url.includes('/locations?')) {
    return { status: 200, body: { error: false, locations: [{ id: 1001, title: 'United States' }], total: 1 } };
  }
  if (url.endsWith('/search')) {
    return { status: 200, body: { error: false, total: 2, lookalikes: [result(platform, 1), result(platform, 2)], directs: [] } };
  }
  const own = url.includes(`${platform}-1/`) ? 'one@example.com' : `two.${platform}@example.com`;
  return { status: 200, body: { error: false, profile: { userId: 'x', contacts: [{ type: 'email', value: own }, { type: 'youtube', value: 'https://www.youtube.com/@example_1' }] } } };
};

describe('command line', () => {
  let dir: string;
  let lines: string[];
  const print = (line: string) => lines.push(line);
  const go = (...argv: string[]) => run({ argv, env: {}, cwd: dir, print });
  const token = { MODASH_API_TOKEN: 'test-token' };
  const quick = { spacingMs: 0, retryDelayMs: 0 };
  const live = (...argv: string[]) => run({ argv: [...argv, '--max-credits', '5'], env: token, cwd: dir, print, waits: quick });
  const out = () => lines.join('\n');
  /** The one file of this kind the runs so far wrote, by its name in output/. */
  const fileNamed = (pattern: RegExp) => {
    const names = readdirSync(join(dir, 'output')).filter((name) => pattern.test(name));
    assert.equal(names.length, 1);
    return names[0] ?? '';
  };
  const read = (pattern: RegExp) => readFileSync(join(dir, 'output', fileNamed(pattern)), 'utf8');
  const problems = (...expected: RegExp[]) => (error: unknown) => {
    assert.ok(error instanceof UsageError);
    for (const pattern of expected) {
      assert.match(error.message, pattern);
    }
    return true;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-cli-'));
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('find-example reproduces the sample output, the sample creators file and the sample contact list', async () => {
    const sample = (name: string) => readFileSync(new URL(`../sample-output/${name}`, import.meta.url), 'utf8');
    assert.equal(await go('find-example'), 0);
    assert.equal(`${out()}\n`, sample('find-example.txt'));
    assert.equal(read(/^mock-creators-[0-9a-f]{8}\.jsonl$/), sample('creators.jsonl'));
    assert.equal(read(/^mock-contacts-[0-9a-f]{8}\.csv$/), sample('contacts.csv'));
  });

  it('find-example prints one call line per API call, each with its cost', async () => {
    await go('find-example');
    const calls = lines.filter((line) => line.startsWith('call  ')).map((line) => line.replace(/ \{.*\}/, ''));
    assert.equal(calls.filter((line) => line.includes('/locations?')).length, 3);
    assert.equal(calls.filter((line) => line.includes('/search')).length, 3);
    assert.equal(calls.filter((line) => line.endsWith('/report  (1 credit)')).length, 7);
    assert.match(lines.at(-1) ?? '', /With a token, these calls would cost 7\.07 credits on the invented creators\. On real creators, this run plans 12\.45 credits, and never more than its budget of 15\.$/);
  });

  it('find-example runs on its fixed settings, whatever the environment sets, and takes no arguments', async () => {
    assert.equal(await run({ argv: ['find-example'], env: { MODASH_CREDIT_BUDGET: '0.15', MODASH_API_TOKEN: 'test-token' }, cwd: dir, print }), 0);
    await assert.rejects(go('find-example', 'instagram'), problems(/find-example takes no arguments and no options/));
  });

  it('runs in mock mode when no token is set, and says so on the first line and the last', async () => {
    assert.equal(await go('find', 'tiktok', '--creators', '1'), 0);
    assert.match(lines[0] ?? '', /^MODASH_API_TOKEN is not set, so this is mock mode: the answers come from the invented creators in fixtures\/, and nothing is sent\./);
    assert.equal(lines.at(-1), 'This was mock mode, because no token is set: the answers came from the invented creators, and nothing was spent. With a token, these calls would cost 1.02 credits on the invented creators. On real creators, this run plans 1.15 credits, and never more than its budget of 50.');
    assert.doesNotMatch(out(), /^call /m);
    assert.equal(existsSync(join(dir, 'output', 'reports')), false);
  });

  it('--mock keeps a run with a token off the network', async () => {
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'tiktok', '--mock', '--creators', '1'), 0);
    });
    assert.equal(requests.length, 0);
    assert.ok(lines[0]?.startsWith('Mock mode: '));
    assert.match(lines.at(-1) ?? '', /This was mock mode: the answers came from the invented creators, and nothing was spent/);
  });

  it('treats an empty token, or one an editor left unexpanded, as no token, and refuses one with a line break without printing it', async () => {
    for (const token of ['', '  ', '${MODASH_API_TOKEN}']) {
      lines = [];
      assert.equal(await run({ argv: ['find', 'youtube'], env: { MODASH_API_TOKEN: token }, cwd: dir, print }), 0);
      assert.match(lines[0] ?? '', /so this is mock mode/);
    }
    const withToken = run({ argv: ['find', 'youtube', '--mock'], env: { MODASH_API_TOKEN: 'secret-part\nrest' }, cwd: dir, print });
    await assert.rejects(withToken, (error: unknown) => error instanceof UsageError && /MODASH_API_TOKEN/.test(error.message) && !/secret-part/.test(error.message));
  });

  it('lists every problem at once, before anything is sent or written', async () => {
    const requests = await withApi(exampleApi, async () => {
      await assert.rejects(
        live('find', 'instagram', 'facebook', '--followers', '12000-20000', '--last-posted', '7', '--creators', '0', '--creatros', '3', '--location', ''),
        problems(
          /The run did not start:/,
          /"facebook" is not a platform\. Use instagram, tiktok, youtube\./,
          /--followers: 12000 is not a value the API keeps: use 10000 or 15000\./,
          /--last-posted takes a whole number of days, 30 or more, got "7"\./,
          /--creators must be a whole number from 1 to 9,990, got "0"\./,
          /Unknown option --creatros\./,
          /--location takes the title of a location, got nothing\./,
        ),
      );
    });
    assert.equal(requests.length, 0);
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('refuses a platform given twice, an option given twice, a number not in plain digits, and a budget under one page', async () => {
    await assert.rejects(go('find', 'tiktok', 'TikTok'), problems(/A platform is given twice\./));
    await assert.rejects(go('find', 'tiktok', '--creators', '2', '--creators', '3'), problems(/--creators is given more than once/));
    await assert.rejects(go('find', 'tiktok', '--creators', '0x10'), problems(/--creators must be a whole number/));
    await assert.rejects(go('find', 'tiktok', '--max-credits', '0.1'), problems(/--max-credits must be a number of 0\.15 or more/));
    await assert.rejects(go('find', 'tiktok', 'youtube', '--creators', '16', '--max-credits', '1.5'), problems(/A budget of 1\.5 credits cannot pay for this run's search pages and one report\. Give --max-credits or MODASH_CREDIT_BUDGET 1\.6 or more/));
    await assert.rejects(run({ argv: ['find', 'tiktok'], env: { MODASH_CREDIT_BUDGET: '0.1' }, cwd: dir, print }), problems(/MODASH_CREDIT_BUDGET/));
  });

  it('says "1 credit", not "1 credits", when a budget of one credit is too small', async () => {
    await assert.rejects(go('find', 'tiktok', '--max-credits', '1'), problems(/A budget of 1 credit cannot pay for this run's search pages and one report\. Give --max-credits or MODASH_CREDIT_BUDGET 1\.15 or more/));
  });

  it('needs a platform, and prints the usage for -h and an unknown command', async () => {
    await assert.rejects(go('find'), problems(/find takes one or more platforms, got nothing\./, /Usage:/));
    assert.equal(await go('-h'), 0);
    assert.match(out(), /^Usage:/);
    assert.match(out(), /MODASH_API_TOKEN/);
    assert.match(out(), /9,990/);
    assert.match(out(), /use 10000 or 15000, not 12000/);
    await assert.rejects(go('search'), problems(/Unknown command "search"\. Use find-example, locations, find\./));
    await assert.rejects(go('locations', 'instagram', 'united', '--creators', '2'), problems(/locations does not take --creators\./));
  });

  it('with a token: looks up the location on each platform, searches for creators who list an email, buys reports and writes one row per address', async () => {
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', 'tiktok', '--location', 'united states', '--last-posted', '30', '--creators', '2'), 0);
    });
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url.replace('https://api.modash.io/v1/', '')}`),
      [
        'GET instagram/locations?query=united+states&limit=1000',
        'GET tiktok/locations?query=united+states&limit=1000',
        'GET user/info',
        'POST instagram/search',
        'GET instagram/profile/instagram-1/report',
        'GET instagram/profile/instagram-2/report',
        'POST tiktok/search',
        'GET tiktok/profile/tiktok-1/report',
        'GET tiktok/profile/tiktok-2/report',
      ],
    );
    assert.deepEqual(requests[3]?.body, {
      page: 0,
      sort: { field: 'followers', direction: 'desc' },
      filter: { influencer: { location: [1001], lastposted: 30, hasContactDetails: [{ contactType: 'email', filterAction: 'must' }] } },
    });
    assert.doesNotMatch(out(), /mock mode/i);
    assert.match(out(), /Both files hold personal data: do not commit, share or screen-record them\./);
    assert.match(out(), /3 addresses from 4 reports\. 1 address is listed by more than one account, and is still one row\./);
    assert.equal(lines.at(-1), 'Credits this run: 4.04.');
    const csv = read(/^contacts-[0-9a-f]{8}\.csv$/).trimEnd().split('\n');
    assert.equal(csv.length, 4);
    assert.match(csv[1] ?? '', /^one@example\.com,example\.com,instagram tiktok,instagram @example_1; tiktok @example_1,/);
    assert.equal(read(/^creators-[0-9a-f]{8}\.jsonl$/).trimEnd().split('\n').length, 4);
    assert.equal(readdirSync(join(dir, 'output', 'reports')).length, 4);
  });

  it('a rerun reads the page again, does not buy the reports again, and writes the same contact list', async () => {
    await withApi(exampleApi, async () => {
      await live('find', 'youtube', '--creators', '2');
    });
    const before = read(/^contacts-/);
    lines = [];
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'youtube', '--creators', '2'), 0);
    });
    assert.deepEqual(requests.map((r) => r.method), ['GET', 'POST']);
    assert.match(out(), /report @example_1 \(bought by an earlier run, so free now\): one@example\.com/);
    assert.equal(lines.at(-1), 'Credits this run: 0.02.');
    assert.equal(read(/^contacts-/), before);
  });

  it('stops before the report the budget cannot cover, writes the contact list so far, and exits 1', async () => {
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await run({ argv: ['find', 'instagram', '--creators', '2', '--max-credits', '1.5'], env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.equal(requests.length, 3);
    assert.match(out(), /2\.15 credits if no page comes back short\. Its budget is 1\.5 credits, the most it can spend\. The run stops before the call that would go over\./);
    assert.match(out(), /Stopped: the next call could take this run over its budget of 1\.5 credits \(spent or set aside 1\.02\)/);
    assert.match(lines.at(-1) ?? '', /^Credits this run: 1\.02\. Every answer so far is in output\/creators-[0-9a-f]{8}\.jsonl\. Run the same command again to carry on/);
    assert.equal(read(/^contacts-/).trimEnd().split('\n').length, 2);
  });

  it('exits 2 with a plain message when the API takes the token check but refuses the first search, without printing it', async () => {
    await withApi(
      (sent) => (sent.url.endsWith('/user/info') ? exampleApi(sent) : { status: 401, body: { error: true, code: 'api_token_invalid', message: 'Invalid token' } }),
      async () => {
        assert.equal(await live('find', 'instagram'), 2);
      },
    );
    assert.match(out(), /Stopped: The API refused MODASH_API_TOKEN \(HTTP 401\)/);
    assert.doesNotMatch(out(), /test-token/);
  });

  it('makes no paid call when a location is not in a platform\'s dictionary, and writes nothing', async () => {
    const requests = await withApi(
      (sent) => (sent.url.includes('tiktok/locations') ? { status: 200, body: { error: false, locations: [{ id: 2001, title: 'Example City, United States' }] } } : exampleApi(sent)),
      async () => {
        await assert.rejects(live('find', 'instagram', 'tiktok', '--location', 'United States'), problems(/The tiktok locations dictionary has no location titled "United States"/));
      },
    );
    assert.deepEqual(requests.map((r) => r.method), ['GET', 'GET']);
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('exits 1 and says to run again when a report fails, and leaves that creator out of the contact list', async () => {
    await withApi(
      (sent) => (sent.url.includes('instagram-1/report') ? { status: 503, body: { error: true, code: 'retry_later', message: 'Retry later' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2'), 1);
      },
    );
    assert.match(out(), /1 report failed\. Run the same command again to ask for it\. For retry_later, the API says to try again in a few hours\.\n {2}error: instagram @example_1: instagram\/profile\/instagram-1\/report: HTTP 503 retry_later/);
    assert.doesNotMatch(read(/^contacts-/), /one@example\.com/);
  });

  it('says a rerun gets the same answer for a report the API refuses, and still exits 1', async () => {
    await withApi(
      (sent) => (sent.url.includes('instagram-1/report') ? { status: 404, body: { error: true, code: 'account_not_found', message: 'Account not found' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2'), 1);
      },
    );
    assert.match(out(), /The API refused the request for 1 report, so a rerun gets the same answer\. That creator is not in the contact list\.\n {2}error: instagram @example_1:/);
    assert.doesNotMatch(out(), /Run the same command again/);
  });

  it('does not say to run again when the balance is empty: it says to fix that first', async () => {
    await withApi(
      (sent) => (sent.url.includes('/report') ? { status: 402, body: { error: true, code: 'not_enough_credits', message: 'Not enough credits' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2'), 1);
      },
    );
    assert.match(lines.at(-1) ?? '', /^Credits this run: 0\.02\. Every answer so far is in output\/creators-[0-9a-f]{8}\.jsonl\. Once the problem above is fixed, the same command carries on/);
    assert.doesNotMatch(out(), /Run the same command again/);
  });

  it('reads the credit balance once before the first paid call, and again only when a paid call got no clear answer', async () => {
    const clean = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--location', 'United States', '--creators', '1'), 0);
    });
    assert.equal(clean.filter((r) => r.url.endsWith('/user/info')).length, 1);
    assert.doesNotMatch(out(), /billing\.credits/);

    lines = [];
    let balance = 500;
    const lost = await withApi(
      (sent) => {
        if (sent.url.endsWith('/user/info')) {
          balance -= 1;
          return { status: 200, body: { error: false, billing: { credits: balance } } };
        }
        return sent.url.includes('tiktok-1/report') ? { status: 504, body: { error: true } } : exampleApi(sent);
      },
      async () => {
        assert.equal(await live('find', 'tiktok', '--creators', '1'), 1);
      },
    );
    assert.equal(lost.filter((r) => r.url.endsWith('/user/info')).length, 2);
    assert.equal(lost.filter((r) => r.url.includes('/report')).length, 1);
    assert.match(out(), /Credits this run: 0\.02, and up to 1 more for calls that got no clear answer\./);
    assert.equal(
      lines.at(-1),
      'billing.credits was 499 before this run and 498 after it: 1 lower, for 0.02 credits of answered calls and up to 1 more for calls that got no clear answer. Anything else that uses the same token in that time changes it too.',
    );
  });

  it('holds a lock file for the run, refuses a second run while it is held, and takes over one whose run is gone', async () => {
    const lock = join(dir, 'output', 'run.lock');
    mkdirSync(join(dir, 'output'));
    writeFileSync(lock, `${JSON.stringify({ pid: process.ppid, startedAt: '2026-01-01T00:00:00.000Z' })}\n`);
    const blocked = await withApi(exampleApi, async () => {
      await assert.rejects(live('find', 'instagram', '--creators', '1'), problems(/Another run \(process \d+, started 2026-01-01T00:00:00\.000Z\) may be using the output files: output\/run\.lock is there\./));
    });
    assert.deepEqual(blocked.map((r) => r.url.replace('https://api.modash.io/v1/', '')), ['user/info']);

    // No process has this id, so the run it names is gone.
    writeFileSync(lock, `${JSON.stringify({ pid: 2 ** 30, startedAt: '2026-01-01T00:00:00.000Z' })}\n`);
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--creators', '1'), 0);
    });
    assert.match(out(), /Took over output\/run\.lock from the run started 2026-01-01T00:00:00\.000Z \(process 1073741824\)/);
    assert.equal(existsSync(lock), false);

    // This process's own id is a run that ended without removing its lock, as in a container where every run gets the same id.
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, startedAt: '2026-01-01T00:00:00.000Z' })}\n`);
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--creators', '1'), 0);
    });
    assert.equal(existsSync(lock), false);

    // A mock run has its own lock, so it is not held up by a run with a token.
    writeFileSync(lock, `${JSON.stringify({ pid: process.ppid, startedAt: '2026-01-01T00:00:00.000Z' })}\n`);
    assert.equal(await go('find', 'instagram', '--creators', '1'), 0);
    assert.equal(existsSync(join(dir, 'output', 'mock-run.lock')), false);
  });

  it('keeps two searches in two sets of files, so their creators do not mix', async () => {
    await go('find', 'instagram', '--creators', '1');
    await go('find', 'instagram', '--creators', '1', '--last-posted', '30');
    assert.equal(readdirSync(join(dir, 'output')).filter((name) => name.endsWith('.csv')).length, 2);
  });

  it('writes one set of files for one search, however its platforms and location are typed', async () => {
    await go('find', 'instagram', 'tiktok', '--location', 'United States', '--creators', '1');
    await go('find', 'tiktok', 'instagram', '--location', 'united states', '--creators', '1');
    assert.equal(readdirSync(join(dir, 'output')).filter((name) => name.endsWith('.csv')).length, 1);
  });

  it('does not start, and lists the failed lookup with the other problems, when the command has a problem and a free lookup fails', async () => {
    await withApi(
      () => ({ status: 400, body: { error: true, code: 'feature_not_available', message: 'Not available' } }),
      async () => {
        await assert.rejects(
          live('find', 'instagram', '--location', 'United States', '--creators', '0'),
          problems(/--creators must be a whole number from 1 to 9,990, got "0"\./, /A free lookup also failed: instagram\/locations: HTTP 400 feature_not_available/),
        );
      },
    );
  });

  it('says to run again when a free lookup fails with a server error, and not when the API refuses the call', async () => {
    await withApi(
      () => ({ status: 503, body: { error: true, message: 'Unavailable' } }),
      async () => {
        assert.equal(await live('find', 'instagram', '--location', 'United States'), 1);
      },
    );
    assert.equal(lines.at(-1), 'Credits this run: 0. Run the same command again.');
    await withApi(
      () => ({ status: 404, body: { error: true, message: 'Not found' } }),
      async () => {
        assert.equal(await live('find', 'instagram', '--location', 'United States'), 1);
      },
    );
    assert.equal(lines.at(-1), 'Credits this run: 0.');
  });

  it('goes on without a balance when the free account call fails for any reason but a refused token', async () => {
    await withApi(
      (sent) => (sent.url.endsWith('/user/info') ? { status: 500, body: { error: true, message: 'Server error' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '1'), 0);
      },
    );
    assert.equal(lines.at(-1), 'Credits this run: 1.02.');
  });

  it('says the same command stops at the same place when the API refuses a search', async () => {
    await withApi(
      (sent) => (sent.url.endsWith('/search') ? { status: 400, body: { error: true, message: 'Bad request' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram'), 1);
      },
    );
    assert.match(lines.at(-1) ?? '', /The API refused that call, so the same command stops at the same place/);
  });

  it('ends on the advice to run again when a report a rerun can get failed and the run went on', async () => {
    await withApi(
      (sent) => (sent.url.includes('instagram-1/report') ? { status: 500, body: { error: true, message: 'Server error' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2'), 1);
      },
    );
    assert.equal(lines.at(-1), 'Credits this run: 1.02. Run the same command again to ask for the failed reports.');
    await withApi(
      (sent) => (sent.url.includes('/report') ? { status: 404, body: { error: true, message: 'Not found' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'tiktok', '--creators', '2'), 1);
      },
    );
    assert.equal(lines.at(-1), 'Credits this run: 0.02. The API refused the failed reports, so a rerun gets the same answer.');
  });

  it('says what the calls so far would cost with a token when a mock run stops at its budget', async () => {
    assert.equal(await go('find', 'instagram', '--creators', '4', '--max-credits', '2.5'), 1);
    assert.match(lines.at(-1) ?? '', /^Mock mode: the answers came from the invented creators, and nothing was spent\. With a token, the calls so far would cost 2\.06 credits\./);
  });

  it('reads a search that answers no_result as a search that matched nobody', async () => {
    await withApi(
      (sent) => (sent.url.endsWith('/search') ? { status: 200, body: { error: true, code: 'no_result', message: 'No result' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram'), 0);
      },
    );
    assert.equal(lines.at(-1), 'Credits this run: 0.');
  });

  it('refuses a placeholder token before anything is sent, and names MODASH_API_TOKEN and .env, without a mock notice', async () => {
    const requests = await withApi(exampleApi, async () => {
      await assert.rejects(run({ argv: ['find', 'instagram'], env: { MODASH_API_TOKEN: 'your-token-here' }, cwd: dir, print }), (error: unknown) => {
        assert.ok(error instanceof UsageError);
        assert.match(error.message, /MODASH_API_TOKEN is still "your-token-here"/);
        assert.match(error.message, /\.env/);
        assert.doesNotMatch(error.message, /this is mock mode|Mock mode:/);
        return true;
      });
    });
    assert.equal(requests.length, 0);
    assert.equal(out(), '');
  });

  it('checks the token with a free call before it plans, prints or writes anything', async () => {
    const requests = await withApi(
      () => ({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'Invalid token' } }),
      async () => {
        await assert.rejects(live('find', 'instagram', 'tiktok'), problems(/The API refused MODASH_API_TOKEN \(HTTP 401\)/));
      },
    );
    assert.deepEqual(requests.map((r) => `${r.method} ${r.url.replace('https://api.modash.io/v1/', '')}`), ['GET user/info']);
    assert.equal(existsSync(join(dir, 'output')), false);
    assert.doesNotMatch(out(), /this run reads|personal data/);
  });

  it('does not start when the API refuses the token on the free lookup, with a plain message and both problems', async () => {
    await withApi(
      () => ({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'Please visit the [developer section](https://example.com)' } }),
      async () => {
        await assert.rejects(live('find', 'instagram', '--location', 'United States', '--creators', '0'), (error: unknown) => {
          assert.ok(error instanceof UsageError);
          assert.match(error.message, /--creators must be a whole number/);
          assert.match(error.message, /The API refused MODASH_API_TOKEN \(HTTP 401\)/);
          assert.match(error.message, /\.env/);
          assert.doesNotMatch(error.message, /\[|test-token/);
          return true;
        });
      },
    );
  });

  it('fits a default run on three platforms in the default budget', async () => {
    assert.equal(await go('find', 'instagram', 'tiktok', 'youtube'), 0);
    assert.match(out(), /Its budget is 50 credits, the most it can spend\./);
    assert.doesNotMatch(out(), /The run stops before the call that would go over/);
  });

  it('in mock mode: buys nothing, says the cost is for the invented creators, names the invented places, and says mock even when an option is wrong', async () => {
    assert.equal(await go('find', 'instagram', '--creators', '1'), 0);
    assert.doesNotMatch(out(), /bought/);
    assert.match(lines.at(-1) ?? '', /on the invented creators/);
    assert.match(lines.at(-1) ?? '', /this run plans 1\.15 credits/);
    await assert.rejects(go('find', 'instagram', '--location', 'Germany'), problems(/Mock mode knows only the invented places: United States, United Kingdom, Example City, United States\./));
    await assert.rejects(go('find', 'instagrm'), problems(/mock mode/i));
  });

  it('says "On instagram" for one platform, and "1 of 2 lists"', async () => {
    assert.equal(await go('find', 'instagram', '--location', 'United States', '--followers', '50000-100000', '--last-posted', '30'), 0);
    assert.match(out(), /On instagram, this run reads/);
    assert.match(out(), /1 of 2 lists an email\./);
  });

  it('does not say an answer could not be written when no write failed', async () => {
    const page = Array.from({ length: 16 }, (_, i) => result('instagram', i + 1));
    await withApi(
      (sent) => (sent.url.endsWith('/search') ? { status: 200, body: { error: false, total: 16, lookalikes: page, directs: [] } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram'), 1);
      },
    );
    assert.match(out(), /unexpected_response/);
    assert.doesNotMatch(out(), /Not every answer could be written/);
    assert.match(lines.at(-1) ?? '', /No answer was stored\./);
  });

  it('counts a report contact it cannot read, and says one shared address is one row', async () => {
    await withApi(
      (sent) =>
        sent.url.includes('/report')
          ? { status: 200, body: { error: false, profile: { userId: 'x', contacts: [{ type: 'email', value: 'one@example.com' }, { type: 'email', value: 42 }] } } }
          : exampleApi(sent),
      async () => {
        assert.equal(await live('find', 'instagram', 'tiktok', '--creators', '1'), 0);
      },
    );
    assert.match(out(), /report @example_1: one@example\.com; 1 contact the tool cannot read, left out/);
    assert.match(out(), /1 address is listed by more than one account, and is still one row\./);
  });

  it('locations lists ids and titles, and says the list is invented in mock mode', async () => {
    assert.equal(await go('locations', 'tiktok', 'united'), 0);
    assert.match(out(), / {6}1001 {2}United States/);
    assert.match(lines.at(-1) ?? '', /This was mock mode: the list is invented, and so are its ids\.$/);
  });

  it('the first Ctrl-C asks the run to stop after the call in progress, and a second signal from the same press is ignored', async () => {
    const said: string[] = [];
    const stopped = await untilInterrupted(
      new AbortController(),
      async (shouldStop) => {
        assert.equal(shouldStop(), false);
        process.emit('SIGINT');
        process.emit('SIGINT');
        return shouldStop();
      },
      { onFirst: () => said.push('first'), onSecond: () => said.push('second') },
    );
    assert.deepEqual(stopped, { value: true, pressed: true });
    assert.deepEqual(said, ['first']);
    assert.equal(process.listenerCount('SIGINT'), 0);
  });

  it('keeps its exit code when the token is refused only at the balance read that ends the run', async () => {
    let reads = 0;
    await withApi(
      (sent) => {
        if (sent.url.endsWith('/user/info')) {
          reads += 1;
          return reads === 1 ? exampleApi(sent) : { status: 401, body: { error: true, code: 'api_token_invalid', message: 'Invalid token' } };
        }
        return sent.url.includes('tiktok-1/report') ? { status: 504, body: { error: true } } : exampleApi(sent);
      },
      async () => {
        assert.equal(await live('find', 'tiktok', '--creators', '1'), 1);
      },
    );
    assert.equal(reads, 2);
    assert.match(lines.at(-1) ?? '', /billing\.credits/);
  });

  it('ends as a finished run when Ctrl-C comes during the last report', async () => {
    await withApi(
      (sent) => {
        if (sent.url.endsWith('/report')) {
          process.emit('SIGINT');
        }
        return exampleApi(sent);
      },
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '1'), 0);
      },
    );
    assert.equal(lines.at(-1), 'Credits this run: 1.02.');
  });

  it('exits 130 when Ctrl-C comes during a search: it stores the page, buys no report, and searches no other platform', async () => {
    const requests = await withApi(
      (sent) => {
        if (sent.url.endsWith('/search')) {
          process.emit('SIGINT');
        }
        return exampleApi(sent);
      },
      async () => {
        assert.equal(await live('find', 'instagram', 'tiktok'), 130);
      },
    );
    assert.deepEqual(requests.map((r) => r.method), ['GET', 'POST']);
    assert.match(lines.at(-1) ?? '', /^Stopped by Ctrl-C\. Credits this run: 0\.02\./);
    assert.equal(read(/^creators-/).trimEnd().split('\n').length, 2);
  });

  it('exits 130 when Ctrl-C comes while a search page waits to be sent again after a 429', async () => {
    const requests = await withApi(
      (sent) => {
        if (sent.url.endsWith('/search')) {
          process.emit('SIGINT');
          return { status: 429, body: { error: true, message: 'Too many requests' } };
        }
        return exampleApi(sent);
      },
      async () => {
        assert.equal(await live('find', 'instagram', 'tiktok'), 130);
      },
    );
    assert.deepEqual(requests.map((r) => r.method), ['GET', 'POST']);
    assert.match(lines.at(-1) ?? '', /^Stopped by Ctrl-C\. Credits this run: 0\./);
    assert.doesNotMatch(out(), /Stopped: instagram\/search/);
  });

  it('exits 1 and says to run again or raise the budget when the budget ends the search before the creators asked for', async () => {
    const tenOfAHundred = (sent: Sent) =>
      sent.url.endsWith('/search')
        ? { status: 200, body: { error: false, total: 100, lookalikes: Array.from({ length: 10 }, (_, i) => result('instagram', i + 1)), directs: [] } }
        : exampleApi(sent);
    await withApi(tenOfAHundred, async () => {
      assert.equal(await run({ argv: ['find', 'instagram', '--creators', '15', '--max-credits', '10.2'], env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.match(out(), /The budget would not cover another page and the reports still to buy, so the search stopped with 10 creators, fewer than the 15 asked for\./);
    assert.match(lines.at(-1) ?? '', /^Credits this run: 10\.1\. Every answer so far is in output\/creators-[0-9a-f]{8}\.jsonl\. The budget ended the search before the creators asked for\. Run the same command again, or raise --max-credits/);
  });

  it('prints the plan with thousands separators in the credits and the budget', async () => {
    assert.equal(await go('find', 'instagram', '--creators', '1000', '--max-credits', '2000'), 0);
    assert.match(out(), /1,010\.05 credits if no page comes back short\. Its budget is 2,000 credits, the most it can spend\./);
    assert.match(lines.at(-1) ?? '', /this run plans 1,010\.05 credits, and never more than its budget of 2,000\.$/);
  });

  it('takes over a lock file that names no run and was written over a minute ago, and says so', async () => {
    mkdirSync(join(dir, 'output'), { recursive: true });
    const lock = join(dir, 'output', 'mock-run.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    assert.equal(await go('find', 'tiktok', '--creators', '1'), 0);
    assert.match(out(), /Took over output\/mock-run\.lock: it named no run and was written over a minute ago/);
  });

  it('refuses a lock file that names no run when it was written within the last minute', async () => {
    mkdirSync(join(dir, 'output'), { recursive: true });
    writeFileSync(join(dir, 'output', 'mock-run.lock'), '');
    await assert.rejects(go('find', 'tiktok', '--creators', '1'), problems(/Another run may be using the output files: output\/mock-run\.lock is there/));
  });
});

