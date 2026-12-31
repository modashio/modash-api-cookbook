import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { UsageError, USAGE } from '../src/args.js';
import { untilInterrupted } from '../src/interrupt.js';
import { recoveryFile } from '../src/lock.js';
import { checkpointPath } from '../src/progress.js';
import { problemsMessage, run } from '../src/run.js';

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

/** The first n creators of these platforms, as a person would pick them. */
const top = (n: number, ...platforms: string[]) => platforms.flatMap((platform) => Array.from({ length: n }, (_, i) => `${platform}:example_${i + 1}`)).join(',');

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
  return { status: 200, body: { error: false, profile: { userId: url.split('/').at(-2), contacts: [{ type: 'email', value: own }, { type: 'youtube', value: 'https://www.youtube.com/@example_1' }] } } };
};


/** A search that returns these result rows, by their number, with this total. Each report lists one address. */
/** With a list of lists, each list is one page, by the page number asked for. With one list, every page returns it. */
const budgetApi = (rows: number[] | number[][], total: number, report: (url: string) => { status: number; body: unknown } | undefined = () => undefined) => ({ url, body }: Sent) => {
  if (url.endsWith('/user/info')) return { status: 200, body: { error: false, billing: { credits: 500 } } };
  if (url.endsWith('/search')) {
    const page = (body as { page?: number } | undefined)?.page ?? 0;
    const onPage = rows.every((row) => Array.isArray(row)) ? (rows[page] ?? []) : (rows as number[]);
    return { status: 200, body: { error: false, total, lookalikes: onPage.map((n) => result('instagram', n)), directs: [] } };
  }
  const userId = url.split('/').at(-2);
  return report(url) ?? { status: 200, body: { error: false, profile: { userId, contacts: [{ type: 'email', value: `${userId}@example.com` }] } } };
};

/** The first answer for this report is a 504, so the call may have run. Later answers are normal. */
const firstReportLost = (userId: string) => {
  let lost = false;
  return (url: string) => (url.includes(`${userId}/report`) && !lost ? ((lost = true), { status: 504, body: { error: true } }) : undefined);
};

const transcript_a = [
  { exit: 1, output: `Search: instagram: creators who list an email.
On instagram, this run reads 1 page of 15 results (0.15 credits a full page), more if a page comes back short, and buys up to 2 reports (1 credit each): 2.15 credits if no page comes back short. Its budget is 1.15 credits, the most it can spend. The run stops before the call that would go over.
Output files hold personal data: do not commit, share or screen-record them. Each record is deleted 30 days after it was captured, by the first run after that or by npm run delete-expired.

instagram
The API counts 30 results for this search.
   1  @example_1                       1,000
Read 1 page: 1 creator.
The budget would not cover another page and the reports still to buy, so the search stopped with 1 creator, fewer than the 2 asked for.
1 report failed. A rerun asks for it again.
  error: instagram @example_1: instagram/profile/instagram-1/report: no answer (HTTP 504 with no answer from the API, so the call may have run)
Creators in output/creators-7efeb638.jsonl.
No report came back, so the contact list is empty. Contact list in output/contacts-7efeb638.csv.
Credits this run: 0.01, and up to 1 more for calls that got no clear answer. Every answer so far is in output/creators-7efeb638.jsonl. The budget ended the search before the candidates asked for.
A rerun reads the saved pages and reports for free. The rest costs 2.15 credits if no page comes back short. To carry on, for at most 1.15 credits, the budget:
  npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1.15
With that budget, a rerun buys what fits and stops before the call that would go over. To see what the rest costs, with no request and no credits:
  npm run estimate -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1.15
billing.credits was 500 before this run and 500 after it: no change, for 0.01 credits of answered calls and up to 1 more for calls that got no clear answer. Anything else that uses the same token in that time changes it too.` },
  { exit: 1, output: `Search: instagram: creators who list an email.
Saved by earlier runs and free now: 1 page and 0 reports. Still to buy: 1 page of 15 results (0.15 credits a full page), more if a page comes back short, and up to 2 reports (1 credit each): 2.15 credits if no page comes back short. Its budget is 1.15 credits, the most it can spend. The run stops before the call that would go over.
Output files hold personal data: do not commit, share or screen-record them. Each record is deleted 30 days after it was captured, by the first run after that or by npm run delete-expired.

instagram
The API counts 30 results for this search.
   1  @example_1                       1,000
report @example_1: instagram-1@example.com
Read 2 pages, 1 of them saved by an earlier run and free now: 1 creator.
1 result repeated a creator already returned and was left out. Each is still charged.
The budget would not cover another page and the reports still to buy, so the search stopped with 1 creator, fewer than the 2 asked for.
Reports: 1 bought. 1 of 1 lists an email.
Creators in output/creators-7efeb638.jsonl.

Contact list
  instagram-1@example.com    instagram @example_1
1 address from 1 report. Contact list in output/contacts-7efeb638.csv.
Credits this run: 1.01. Every answer so far is in output/creators-7efeb638.jsonl. The budget ended the search before the candidates asked for.
A rerun reads the saved pages and reports for free. The rest costs 1.15 credits if no page comes back short. To carry on, for at most 1.15 credits, the budget:
  npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1.15` },
];

const transcript_b = [
  { exit: 1, output: `Search: instagram: creators who list an email.
On instagram, this run reads 1 page of 15 results (0.15 credits a full page), more if a page comes back short, and buys up to 2 reports (1 credit each): 2.15 credits if no page comes back short. Its budget is 1.15 credits, the most it can spend. The run stops before the call that would go over.
Output files hold personal data: do not commit, share or screen-record them. Each record is deleted 30 days after it was captured, by the first run after that or by npm run delete-expired.

instagram
The API counts 15 results for this search.
   1  @example_1                       1,000
   2  @example_2                       2,000
   3  @example_3                       3,000
   4  @example_4                       4,000
   5  @example_5                       5,000
   6  @example_6                       6,000
   7  @example_7                       7,000
   8  @example_8                       8,000
   9  @example_9                       9,000
  10  @example_10                     10,000
  11  @example_11                     11,000
  12  @example_12                     12,000
  13  @example_13                     13,000
  14  @example_14                     14,000
  15  @example_15                     15,000
Read 1 page: 15 creators.
1 report failed. A rerun asks for it again.
  error: instagram @example_1: instagram/profile/instagram-1/report: no answer (HTTP 504 with no answer from the API, so the call may have run)
Creators in output/creators-7efeb638.jsonl.
No report came back, so the contact list is empty. Contact list in output/contacts-7efeb638.csv.
Stopped: the next call could take this run over its budget of 1.15 credits (spent or set aside 1.15).
Credits this run: 0.15, and up to 1 more for calls that got no clear answer. Every answer so far is in output/creators-7efeb638.jsonl. The budget ended the run before every report was bought.
A rerun reads the saved pages and reports for free. The rest costs 2 credits if no page comes back short. To carry on, for at most 1.15 credits, the budget:
  npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1.15
With that budget, a rerun can buy up to 1 report of the 2 still to buy. To see what the rest costs, with no request and no credits:
  npm run estimate -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1.15
billing.credits was 500 before this run and 500 after it: no change, for 0.15 credits of answered calls and up to 1 more for calls that got no clear answer. Anything else that uses the same token in that time changes it too.` },
  { exit: 1, output: `Search: instagram: creators who list an email.
Saved by earlier runs and free now: 1 page and 0 reports. Still to buy: up to 2 reports (1 credit each): 2 credits. Its budget is 1.15 credits, the most it can spend. The run stops before the call that would go over.
Output files hold personal data: do not commit, share or screen-record them. Each record is deleted 30 days after it was captured, by the first run after that or by npm run delete-expired.

instagram
The API counts 15 results for this search.
   1  @example_1                       1,000
   2  @example_2                       2,000
   3  @example_3                       3,000
   4  @example_4                       4,000
   5  @example_5                       5,000
   6  @example_6                       6,000
   7  @example_7                       7,000
   8  @example_8                       8,000
   9  @example_9                       9,000
  10  @example_10                     10,000
  11  @example_11                     11,000
  12  @example_12                     12,000
  13  @example_13                     13,000
  14  @example_14                     14,000
  15  @example_15                     15,000
report @example_1: instagram-1@example.com
Read 1 page saved by an earlier run, free now: 15 creators.
Reports: 1 bought. 1 of 1 lists an email.
Creators in output/creators-7efeb638.jsonl.

Contact list
  instagram-1@example.com    instagram @example_1
1 address from 1 report. Contact list in output/contacts-7efeb638.csv.
Stopped: the next call could take this run over its budget of 1.15 credits (spent or set aside 1).
Credits this run: 1. Every answer so far is in output/creators-7efeb638.jsonl. The budget ended the run before every report was bought.
A rerun reads the saved pages and reports for free. The rest costs 1 credit if no page comes back short. To carry on, for at most 1.15 credits, the budget:
  npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1.15` },
];

const transcript_c = [
  { exit: 1, output: `Search: instagram: creators who list an email.
On instagram, this run reads 1 page of 15 results (0.15 credits a full page), more if a page comes back short, and buys up to 3 reports (1 credit each): 3.15 credits if no page comes back short. Its budget is 1.45 credits, the most it can spend. The run stops before the call that would go over.
Output files hold personal data: do not commit, share or screen-record them. Each record is deleted 30 days after it was captured, by the first run after that or by npm run delete-expired.

instagram
The API counts 30 results for this search.
   1  @example_1                       1,000
   2  @example_2                       2,000
Read 1 page: 2 creators.
The budget would not cover another page and the reports still to buy, so the search stopped with 2 creators, fewer than the 3 asked for.
The API refused the request for 2 reports for a reason that is not about the account. A rerun asks for them again, and gets the same answer until the cause is fixed.
  error: instagram @example_1: instagram/profile/instagram-1/report: HTTP 400 bad_request Bad request
  error: instagram @example_2: instagram/profile/instagram-2/report: HTTP 400 bad_request Bad request
Creators in output/creators-7efeb638.jsonl.
No report came back, so the contact list is empty. Contact list in output/contacts-7efeb638.csv.
Credits this run: 0.02. Every answer so far is in output/creators-7efeb638.jsonl. The budget ended the search before the candidates asked for.
A rerun reads the saved pages and reports for free. The rest costs 3.15 credits if no page comes back short. To carry on, for at most 1.45 credits, the budget:
  npm run find -- instagram --creators 3 --pick instagram:example_1,instagram:example_2,instagram:example_3 --max-credits 1.45
With that budget, a rerun buys what fits and stops before the call that would go over. To see what the rest costs, with no request and no credits:
  npm run estimate -- instagram --creators 3 --pick instagram:example_1,instagram:example_2,instagram:example_3 --max-credits 1.45` },
  { exit: 1, output: `Search: instagram: creators who list an email.
Saved by earlier runs and free now: 1 page and 0 reports. Still to buy: 1 page of 15 results (0.15 credits a full page), more if a page comes back short, and up to 3 reports (1 credit each): 3.15 credits if no page comes back short. Its budget is 1.45 credits, the most it can spend. The run stops before the call that would go over.
Output files hold personal data: do not commit, share or screen-record them. Each record is deleted 30 days after it was captured, by the first run after that or by npm run delete-expired.

instagram
The API counts 30 results for this search.
   1  @example_1                       1,000
   2  @example_2                       2,000
   3  @example_3                       3,000
   4  @example_4                       4,000
   5  @example_5                       5,000
   6  @example_6                       6,000
   7  @example_7                       7,000
   8  @example_8                       8,000
   9  @example_9                       9,000
  10  @example_10                     10,000
  11  @example_11                     11,000
  12  @example_12                     12,000
  13  @example_13                     13,000
  14  @example_14                     14,000
  15  @example_15                     15,000
  16  @example_16                     16,000
  17  @example_17                     17,000
Read 2 pages, 1 of them saved by an earlier run and free now: 17 creators.
The API refused the request for 3 reports for a reason that is not about the account. A rerun asks for them again, and gets the same answer until the cause is fixed.
  error: instagram @example_1: instagram/profile/instagram-1/report: HTTP 400 bad_request Bad request
  error: instagram @example_2: instagram/profile/instagram-2/report: HTTP 400 bad_request Bad request
  error: instagram @example_3: instagram/profile/instagram-3/report: HTTP 400 bad_request Bad request
Creators in output/creators-7efeb638.jsonl.
No report came back, so the contact list is empty. Contact list in output/contacts-7efeb638.csv.
Credits this run: 0.15. Every answer so far is in output/creators-7efeb638.jsonl.
The 3 reports still to buy were refused for a reason that is not about the account. A rerun gets the same answer until the cause is fixed.` },
];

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
    assert.equal(read(/^example-creators-[0-9a-f]{8}\.jsonl$/), sample('creators.jsonl'));
    assert.equal(read(/^example-contacts-[0-9a-f]{8}\.csv$/), sample('contacts.csv'));
  });

  it('prints a mock command that stays offline with a token configured', async () => {
    await go('find-example');
    const printed = lines[1] ?? '';
    assert.match(printed, /^\$ npm run find -- .* --mock$/);
    const args = printed.slice('$ npm run find -- '.length).matchAll(/"([^"]+)"|(\S+)/g);
    const argv = ['find', ...Array.from(args, ([word, quoted]) => quoted ?? word)];
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 0);
    });
    assert.deepEqual(requests, []);
  });

  it('shows the same help even after an incomplete option, ignoring bad configuration', async () => {
    for (const command of ['find', 'find-example', 'locations']) {
      for (const flag of ['-h', '--help']) {
        assert.equal(await run({ argv: [command, '--location', flag], env: { MODASH_CREDIT_BUDGET: 'bad' }, cwd: dir, print }), 0);
      }
    }
    assert.equal(new Set(lines).size, 1);
    assert.match(out(), /npm run find -- instagram --pick instagram:example_baker --max-credits 1.15 --mock/);
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('ignores a bad default budget for a free lookup or an explicit limit', async () => {
    const env = { MODASH_CREDIT_BUDGET: 'bad' };
    assert.equal(await run({ argv: ['locations', 'instagram', 'united', '--mock'], env, cwd: dir, print }), 0);
    assert.equal(await run({ argv: ['find', 'instagram', '--max-credits', '5', '--creators', '1'], env, cwd: dir, print }), 0);
    assert.match(out(), /Its budget is 5 credits/);
  });

  it('names the saved empty CSV and no missing results file', async () => {
    assert.equal(await go('find', 'tiktok', '--location', 'United Kingdom', '--pick', 'tiktok:example_baker'), 1);
    const csv = fileNamed(/\.csv$/);
    assert.ok(out().includes(`Contact list in output/${csv}.`));
    assert.doesNotMatch(out(), /\.jsonl/);
    assert.equal(read(/\.csv$/).trim().split('\n').length, 1);
  });

  it('find-example prints one call line per API call, each with its cost', async () => {
    await go('find-example');
    const calls = lines.filter((line) => line.startsWith('call  ')).map((line) => line.replace(/ \{.*\}/, ''));
    assert.equal(calls.filter((line) => line.includes('/locations?')).length, 6);
    assert.equal(calls.filter((line) => line.includes('/search')).length, 3);
    assert.equal(calls.filter((line) => line.endsWith('/report  (1 credit)')).length, 6);
    assert.match(lines.at(-1) ?? '', /With a token, these calls would cost 6 credits on the invented creators\. On real creators, this run plans 6\.45 credits, and never more than its budget of 10\.$/);
  });

  it('find-example runs on its fixed settings, whatever the environment sets, and takes no arguments', async () => {
    assert.equal(await run({ argv: ['find-example'], env: { MODASH_CREDIT_BUDGET: '0.15', MODASH_API_TOKEN: 'test-token' }, cwd: dir, print }), 0);
    await assert.rejects(go('find-example', 'instagram'), problems(/find-example takes no arguments and no options/));
  });

  it('runs in mock mode when no token is set, and says so on the first line and the last', async () => {
    assert.equal(await go('find', 'tiktok', '--creators', '1', '--pick', 'tiktok:example_baker'), 0);
    assert.match(lines[0] ?? '', /^MODASH_API_TOKEN is not set, so this is mock mode: the answers come from the invented creators in fixtures\/, and nothing is sent\./);
    assert.equal(lines.at(-1), 'This was mock mode, because no token is set: the answers came from the invented creators, and nothing was spent. With a token, these calls would cost 1.02 credits on the invented creators. On real creators, this run plans 1.15 credits, and never more than its budget of 10.');
    assert.doesNotMatch(out(), /^call /m);
    assert.equal(existsSync(join(dir, 'output', 'reports')), false);
  });

  it('--mock keeps a run with a token off the network', async () => {
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'tiktok', '--mock', '--creators', '1', '--pick', 'tiktok:example_baker'), 0);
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
    const withToken = run({ argv: ['find', 'youtube'], env: { MODASH_API_TOKEN: 'secret-part\nrest' }, cwd: dir, print });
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
          /--creators must be a whole number from 1 to 500, got "0"\./,
          /Unknown option --creatros\./,
          /--location takes the title of a location, got nothing\./,
        ),
      );
    });
    assert.equal(requests.length, 0);
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('refuses a platform given twice, an option given twice, a number not in plain digits, and a budget under one page', async () => {
    await assert.rejects(go('find', 'tiktok', 'TikTok'), problems(/tiktok is given more than once\. Give each platform once\./));
    await assert.rejects(go('find', 'tiktok', '--creators', '2', '--creators', '3'), problems(/--creators is given more than once/));
    await assert.rejects(go('find', 'tiktok', '--creators', '0x10'), problems(/--creators must be a whole number/));
    await assert.rejects(go('find', 'tiktok', '--max-credits', '0.1'), problems(/--max-credits must be a number of 0\.15 or more/));
    await assert.rejects(go('find', 'tiktok', 'youtube', '--pick', 'tiktok:example_baker', '--max-credits', '1.1'), problems(/A budget of 1\.1 credits cannot pay for the next search page and one report\. Give --max-credits or MODASH_CREDIT_BUDGET 1\.15 or more\. Nothing was spent\./));
    await assert.rejects(run({ argv: ['find', 'tiktok'], env: { MODASH_CREDIT_BUDGET: '0.1' }, cwd: dir, print }), problems(/MODASH_CREDIT_BUDGET/));
  });

  it('says "1 credit", not "1 credits", when a budget of one credit is too small', async () => {
    await assert.rejects(go('find', 'tiktok', '--pick', 'tiktok:example_baker', '--max-credits', '1'), problems(/A budget of 1 credit cannot pay for the next search page and one report.*Give --max-credits or MODASH_CREDIT_BUDGET 1\.15 or more/));
  });

  it('needs a platform, and prints the usage for -h and an unknown command', async () => {
    await assert.rejects(go('find'), problems(/find takes one or more platforms, got nothing\./, /Usage:/));
    assert.equal(await go('-h'), 0);
    assert.match(out(), /^Usage:/);
    assert.match(out(), /MODASH_API_TOKEN/);
    assert.match(out(), /at most 500/);
    assert.match(out(), /use 10000 or 15000, not 12000/);
    await assert.rejects(go('search'), problems(/Unknown command "search"\. Use find-example, locations, estimate, find, delete-expired\./));
    await assert.rejects(go('locations', 'instagram', 'united', '--creators', '2', '--pick', 'instagram:example_baker,instagram:example_runner'), problems(/locations does not take --creators\./));
  });

  it('with a token: looks up the location on each platform, searches for creators who list an email, buys reports and writes one row per address', async () => {
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', 'tiktok', '--location', 'united states', '--last-posted', '30', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2,tiktok:example_1,tiktok:example_2'), 0);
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
    assert.match(out(), /Output files hold personal data: do not commit, share or screen-record them\./);
    assert.match(out(), /3 addresses from 4 reports\. 1 address is listed by more than one account, and is still one row\./);
    assert.equal(lines.at(-1), 'Credits this run: 4.04.');
    const csv = read(/^contacts-[0-9a-f]{8}\.csv$/).trimEnd().split('\n');
    assert.equal(csv.length, 4);
    assert.match(csv[1] ?? '', /^one@example\.com,example\.com,instagram tiktok,instagram @example_1; tiktok @example_1,/);
    assert.equal(read(/^creators-[0-9a-f]{8}\.jsonl$/).trimEnd().split('\n').length, 4);
    assert.equal(readdirSync(join(dir, 'output', 'reports')).length, 4);
  });

  it('a rerun reads the saved page and reports, sends no paid call, and writes the same contact list', async () => {
    await withApi(exampleApi, async () => {
      await live('find', 'youtube', '--creators', '2', '--pick', 'youtube:example_1,youtube:example_2');
    });
    const before = read(/^contacts-/);
    lines = [];
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'youtube', '--creators', '2', '--pick', 'youtube:example_1,youtube:example_2'), 0);
    });
    assert.deepEqual(requests.map((r) => r.url.replace('https://api.modash.io/v1/', '')), ['user/info']);
    assert.match(out(), /Saved by earlier runs and free now: 1 page and 2 reports\. That is everything this search asks for, so this run sends no paid call\./);
    assert.match(out(), /report @example_1 \(saved by an earlier run\): one@example\.com/);
    assert.equal(lines.at(-1), 'Credits this run: 0.');
    assert.equal(read(/^contacts-/), before);
  });

  it('stops before the report the budget cannot cover, writes the contact list so far, and exits 1', async () => {
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await run({ argv: ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '1.5'], env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.equal(requests.length, 3);
    assert.match(out(), /2\.15 credits if no page comes back short\. Its budget is 1\.5 credits, the most it can spend\. The run stops before the call that would go over\./);
    assert.match(out(), /Stopped: the next call could take this run over its budget of 1\.5 credits \(spent or set aside 1\.02\)/);
    assert.match(out(), /Credits this run: 1\.02\. Every answer so far is in output\/creators-[0-9a-f]{8}\.jsonl\. The budget ended the run before every report was bought\.\nA rerun reads the saved pages and reports for free\. The rest costs 1 credit if no page comes back short\. To carry on, for at most 1\.5 credits, the budget:\n {2}npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1\.5$/);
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
        assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 1);
      },
    );
    assert.match(out(), /1 report failed\. A rerun asks for it again\. For retry_later, the API says to try again in a few hours\.\n {2}error: instagram @example_1: instagram\/profile\/instagram-1\/report: HTTP 503 retry_later/);
    assert.doesNotMatch(read(/^contacts-/), /one@example\.com/);
    assert.match(out(), /\n {2}npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 5$/);
  });

  it('skips a refused report on a rerun, and exits 0 because a saved refusal leaves nothing to buy', async () => {
    await withApi(
      (sent) => (sent.url.includes('instagram-1/report') ? { status: 404, body: { error: true, code: 'account_not_found', message: 'Account not found' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 0);
      },
    );
    assert.match(out(), /The API refused the request for 1 report because of the account, so this search skips it on later runs\. That creator is not in the contact list\.\n {2}error: instagram @example_1:/);
    assert.doesNotMatch(out(), /npm run find/);
    lines = [];
    const retried = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 0);
    });
    assert.deepEqual(retried.map(({ url }) => url.replace('https://api.modash.io/v1/', '')), ['user/info']);
    assert.match(out(), /An earlier run saved the API's refusal of 1 report because of the account, so nothing was sent for it/);
    assert.doesNotMatch(out(), /npm run find/);
  });

  it('does not say to run again when the balance is empty: it says to fix that first', async () => {
    await withApi(
      (sent) => (sent.url.includes('/report') ? { status: 402, body: { error: true, code: 'not_enough_credits', message: 'Not enough credits' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 1);
      },
    );
    assert.match(out(), /Credits this run: 0\.02\. Every answer so far is in output\/creators-[0-9a-f]{8}\.jsonl\. Fix the problem above first\.\nA rerun reads the saved pages and reports for free\. The rest costs 2 credits if no page comes back short\. To carry on, for at most 5 credits, the budget:\n {2}npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 5$/);
  });

  it('reads the credit balance once before the first paid call, and again only when a paid call got no clear answer', async () => {
    const clean = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--location', 'United States', '--creators', '1', '--pick', 'instagram:example_1'), 0);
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
        assert.equal(await live('find', 'tiktok', '--creators', '1', '--pick', 'tiktok:example_1'), 1);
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

  function leaveLock(pid: number) {
    const lock = join(dir, 'output', 'run.lock');
    mkdirSync(join(dir, 'output'));
    writeFileSync(lock, JSON.stringify({ pid, startedAt: '2026-01-01T00:00:00.000Z' }), { flag: 'wx' });
    return lock;
  }

  it('refuses another run while a live process holds the lock', async () => {
    leaveLock(process.ppid);
    const blocked = await withApi(exampleApi, async () => {
      await assert.rejects(live('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_1'), problems(/Another run \(process \d+, started 2026-01-01T00:00:00\.000Z\) may be using the output files: output\/run\.lock is there\./));
    });
    assert.deepEqual(blocked.map((r) => r.url.replace('https://api.modash.io/v1/', '')), ['user/info']);
  });

  it('takes over the lock of a process that is gone', async () => {
    const lock = leaveLock(2 ** 30);
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_1'), 0);
    });
    assert.match(out(), /Took over output\/run\.lock from the run started 2026-01-01T00:00:00\.000Z \(process 1073741824\)/);
    assert.equal(existsSync(lock), false);
  });

  it('takes over a lock left by a previous run with the same process id', async () => {
    const lock = leaveLock(process.pid);
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_1'), 0);
    });
    assert.equal(existsSync(lock), false);
  });

  it('names the recovery file when an earlier takeover of a stale lock was cut off and the file does not say by which run', async () => {
    const lock = leaveLock(2 ** 30);
    const recovery = recoveryFile(lock, readFileSync(lock, 'utf8'), 0);
    writeFileSync(recovery, '');
    utimesSync(recovery, 1, 1);
    const requests = await withApi(exampleApi, async () => {
      await assert.rejects(
        live('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_1'),
        problems(new RegExp(`lock recovery was interrupted\\. If no run is active, delete output/${basename(recovery).replaceAll('.', '\\.')} and run the same command again\\. Nothing was spent\\.`)),
      );
    });
    assert.ok(!requests.some(({ url }) => url.endsWith('/search') || url.endsWith('/report')));
  });

  it('uses a separate mock lock while a run with a token holds the live lock', async () => {
    leaveLock(process.ppid);
    assert.equal(await go('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_baker'), 0);
    assert.equal(existsSync(join(dir, 'output', 'mock-run.lock')), false);
  });

  it('keeps two searches in two sets of files, so their creators do not mix', async () => {
    await go('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_baker');
    await go('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_baker', '--last-posted', '30');
    assert.equal(readdirSync(join(dir, 'output')).filter((name) => name.endsWith('.csv')).length, 2);
  });

  it('writes one set of files for one search, however its platforms and location are typed', async () => {
    await go('find', 'instagram', 'tiktok', '--location', 'United States', '--creators', '1', '--pick', 'instagram:example_baker,tiktok:example_baker');
    await go('find', 'tiktok', 'instagram', '--location', 'united states', '--creators', '1', '--pick', 'instagram:example_baker,tiktok:example_baker');
    assert.equal(readdirSync(join(dir, 'output')).filter((name) => name.endsWith('.csv')).length, 1);
  });

  it('rejects invalid options before even a free location lookup', async () => {
    const requests = await withApi(exampleApi, async () => {
      await assert.rejects(live('find', 'instagram', '--location', 'United States', '--creators', '0'), problems(/--creators must be a whole number/));
      await assert.rejects(live('find', 'instagram', '--location', 'United States', '--last-posted', '9'.repeat(310)), problems(/--last-posted/));
    });
    assert.deepEqual(requests, []);
    assert.equal(existsSync(join(dir, 'output')), false);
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
        assert.equal(await live('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_1'), 0);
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

  it('ends on the command to carry on when a report a rerun can get failed, and on no command when the API refused it', async () => {
    await withApi(
      (sent) => (sent.url.includes('instagram-1/report') ? { status: 500, body: { error: true, message: 'Server error' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 1);
      },
    );
    assert.equal(lines.at(-1), 'A rerun reads the saved pages and reports for free. The rest costs 1 credit if no page comes back short. To carry on, for at most 5 credits, the budget:\n  npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 5');
    lines = [];
    await withApi(
      (sent) => (sent.url.includes('/report') ? { status: 404, body: { error: true, message: 'Not found' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'tiktok', '--creators', '2', '--pick', 'tiktok:example_1,tiktok:example_2'), 1);
      },
    );
    assert.equal(lines.at(-1), 'The 2 reports still to buy were refused for a reason that is not about the account. A rerun gets the same answer until the cause is fixed.');
    lines = [];
    await withApi(
      (sent) => (sent.url.includes('/report') ? { status: 403, body: { error: true, code: 'private_account', message: 'Private account' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'youtube', '--creators', '2', '--pick', 'youtube:example_1,youtube:example_2'), 0);
      },
    );
    assert.equal(lines.at(-1), 'Credits this run: 0.02. The API refused some reports because of the account. This search skips them on later runs.');
  });

  it('does not save a 400 bad_request as a refusal, so a rerun after the cause is fixed buys the report', async () => {
    await withApi(
      (sent) => (sent.url.includes('instagram-1/report') ? { status: 400, body: { error: true, code: 'bad_request', message: 'Bad request' } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 1);
      },
    );
    assert.match(out(), /The API refused the request for 1 report for a reason that is not about the account\. A rerun asks for it again/);
    assert.doesNotMatch(out(), /skips it on later runs/);
    assert.doesNotMatch(read(/^creators-/), /reportRefused/);
    lines = [];
    const retried = await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 0);
    });
    assert.deepEqual(retried.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2)), ['instagram-1']);
    assert.match(out(), /report @example_1: one@example\.com/);
  });

  it('says what the calls so far would cost with a token when a mock run stops at its budget', async () => {
    assert.equal(await go('find', 'instagram', '--creators', '4', '--pick', 'instagram:example_baker,instagram:example_runner,instagram:example_chef,instagram:example_painter', '--max-credits', '2.5'), 1);
    assert.match(out(), /\nMock mode: the answers came from the invented creators, and nothing was spent\. With a token, the calls so far would cost 2\.06 credits\. The answers are in output\/mock-creators-[0-9a-f]{8}\.jsonl, and a rerun with --mock carries on from them\./);
    assert.equal(lines.at(-1), 'A rerun reads the saved pages and reports for free. The rest costs 2 credits if no page comes back short. To carry on, for at most 2.5 credits, the budget:\n  npm run find -- instagram --creators 4 --pick instagram:example_baker,instagram:example_runner,instagram:example_chef,instagram:example_painter --max-credits 2.5 --mock');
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

  it('explains how to replace a token refused on a free location lookup', async () => {
    await withApi(
      () => ({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'Please visit the [developer section](https://example.com)' } }),
      async () => {
        await assert.rejects(live('find', 'instagram', '--location', 'United States'), (error: unknown) => {
          assert.ok(error instanceof UsageError);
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
    assert.match(out(), /Its budget is 10 credits, the most it can spend\./);
    assert.doesNotMatch(out(), /The run stops before the call that would go over/);
  });

  it('in mock mode: buys nothing, says the cost is for the invented creators, names the invented places, and says mock even when an option is wrong', async () => {
    assert.equal(await go('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_baker'), 0);
    assert.doesNotMatch(out(), /bought/);
    assert.match(lines.at(-1) ?? '', /on the invented creators/);
    assert.match(lines.at(-1) ?? '', /this run plans 1\.15 credits/);
    await assert.rejects(go('find', 'instagram', '--location', 'Germany'), problems(/npm run locations -- instagram --mock 'united'/, /Mock mode knows only the invented places: United States, United Kingdom, Example City, United States\./));
    await assert.rejects(go('find', 'instagrm'), problems(/mock mode/i));
  });

  it('says "On instagram" for one platform, and "1 of 2 lists"', async () => {
    assert.equal(await go('find', 'instagram', '--location', 'United States', '--followers', '50000-100000', '--last-posted', '30', '--pick', 'instagram:example_chef,instagram:example_painter'), 0);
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
    assert.match(out(), /\nCredits this run: 0\.16\. No answer was stored\. The tool could not read that answer, and the same command may stop at the same place\.\n/);
  });

  it('counts a report contact it cannot read, and says one shared address is one row', async () => {
    await withApi(
      (sent) =>
        sent.url.includes('/report')
          ? { status: 200, body: { error: false, profile: { userId: sent.url.split('/').at(-2), contacts: [{ type: 'email', value: 'one@example.com' }, { type: 'email', value: 42 }] } } }
          : exampleApi(sent),
      async () => {
        assert.equal(await live('find', 'instagram', 'tiktok', '--creators', '1', '--pick', 'instagram:example_1,tiktok:example_1'), 0);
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
        assert.equal(await live('find', 'tiktok', '--creators', '1', '--pick', 'tiktok:example_1'), 1);
      },
    );
    assert.equal(reads, 2);
    assert.match(lines.at(-1) ?? '', /billing\.credits/);
  });

  it('exits 130 when Ctrl-C comes during the last report, and still saves that report and the contact list', async () => {
    await withApi(
      (sent) => {
        if (sent.url.endsWith('/report')) {
          process.emit('SIGINT');
        }
        return exampleApi(sent);
      },
      async () => {
        assert.equal(await live('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_1'), 130);
      },
    );
    assert.equal(lines.at(-1), 'Stopped by Ctrl-C. Credits this run: 1.02.');
    assert.match(read(/^creators-/), /one@example\.com/);
    assert.match(read(/^contacts-/), /one@example\.com/);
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
    assert.match(out(), /\nStopped by Ctrl-C\. Credits this run: 0\.02\. Every answer so far is in output\/creators-[0-9a-f]{8}\.jsonl\.\nA rerun reads the saved pages and reports for free\. The rest costs 0\.15 credits if no page comes back short\. To carry on, for at most 5 credits, the budget:\n {2}npm run find -- instagram tiktok --max-credits 5$/);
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
    assert.match(out(), /\nStopped by Ctrl-C\. Credits this run: 0\. No answer was stored\.\n/);
    assert.doesNotMatch(out(), /Stopped: instagram\/search/);
  });

  it('exits 1 with the command to carry on when the budget ends the search early, and the rerun starts at the next page', async () => {
    const argv = ['find', 'instagram', '--creators', '15', '--pick', top(15, 'instagram'), '--max-credits', '10.2'];
    const tenAPage = (sent: Sent) => {
      if (!sent.url.endsWith('/search')) return exampleApi(sent);
      const page = (sent.body as { page: number }).page;
      return { status: 200, body: { error: false, total: 100, lookalikes: Array.from({ length: 10 }, (_, i) => result('instagram', page * 10 + i + 1)), directs: [] } };
    };
    await withApi(tenAPage, async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.match(out(), /The budget would not cover another page and the reports still to buy, so the search stopped with 10 creators, fewer than the 15 asked for\./);
    assert.match(out(), /\nCredits this run: 10\.1\. Every answer so far is in output\/creators-[0-9a-f]{8}\.jsonl\. The budget ended the search before the candidates asked for\.\nA rerun reads the saved pages and reports for free\. The rest costs 5\.15 credits if no page comes back short\. To carry on, for at most 10\.2 credits, the budget:\n {2}npm run find -- instagram --creators 15 --pick \S+ --max-credits 10\.2$/);
    lines = [];
    const rerun = await withApi(tenAPage, async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 0);
    });
    assert.deepEqual(rerun.filter(({ url }) => url.endsWith('/search')).map(({ body }) => (body as { page: number }).page), [1]);
    assert.equal(rerun.filter(({ url }) => url.endsWith('/report')).length, 5);
    assert.match(out(), /Saved by earlier runs and free now: 1 page and 10 reports\./);
  });

  it('carries a small budget across platforms run by run, and never buys a page or a report twice', async () => {
    const argv = ['find', 'instagram', 'tiktok', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2,tiktok:example_1,tiktok:example_2', '--max-credits', '1.15'];
    const sent: Sent[] = [];
    const exits: number[] = [];
    await withApi(exampleApi, async () => {
      for (let i = 0; i < 6 && exits.at(-1) !== 0; i++) {
        lines = [];
        exits.push(await run({ argv, env: token, cwd: dir, print, waits: quick }));
      }
    }).then((requests) => sent.push(...requests));
    assert.deepEqual(exits, [1, 1, 1, 0]);
    const paid = sent.filter(({ url }) => !url.endsWith('/user/info')).map(({ url }) => url.replace('https://api.modash.io/v1/', ''));
    assert.deepEqual(paid, [
      'instagram/search',
      'instagram/profile/instagram-1/report',
      'instagram/profile/instagram-2/report',
      'tiktok/search',
      'tiktok/profile/tiktok-1/report',
      'tiktok/profile/tiktok-2/report',
    ]);
  });

  it('resumes from the saved page at the least budget of 1.15, so a short page does not stall the run', async () => {
    const argv = ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '1.15'];
    const onePerPage = (sent: Sent) =>
      sent.url.endsWith('/search')
        ? { status: 200, body: { error: false, total: 30, lookalikes: [result('instagram', (sent.body as { page: number }).page + 1)], directs: [] } }
        : exampleApi(sent);
    const requests = await withApi(onePerPage, async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
      assert.ok(lines.at(-1)?.endsWith('  npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1.15'));
      lines = [];
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 0);
    });
    assert.deepEqual(requests.filter(({ url }) => url.endsWith('/search')).map(({ body }) => (body as { page: number }).page), [0, 1]);
    assert.deepEqual(requests.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2)), ['instagram-1', 'instagram-2']);
  });

  it('pages on after saved refusals, because a saved refusal no longer holds budget for its report', async () => {
    const argv = ['find', 'instagram', 'tiktok', '--creators', '3', '--pick', top(3, 'instagram', 'tiktok'), '--max-credits', '1.45'];
    const api = (failTikTok: boolean) => (sent: Sent) => {
      const platform = platformOf(sent.url);
      if (sent.url.endsWith('/search')) {
        if (platform === 'tiktok') {
          return { status: 200, body: { error: false, total: 15, lookalikes: Array.from({ length: 15 }, (_, i) => result('tiktok', i + 1)), directs: [] } };
        }
        const page = (sent.body as { page: number }).page;
        return { status: 200, body: { error: false, total: 16, lookalikes: page === 0 ? [result('instagram', 1), result('instagram', 2)] : [result('instagram', 3)], directs: [] } };
      }
      if (/instagram-[12]\/report/.test(sent.url)) {
        return { status: 403, body: { error: true, code: 'private_account', message: 'Private account' } };
      }
      return failTikTok && sent.url.includes('tiktok-1/report') ? { status: 504, body: { error: true } } : exampleApi(sent);
    };
    const first = await withApi(api(true), async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.deepEqual(first.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2)), ['instagram-1', 'instagram-2', 'tiktok-1']);
    assert.match(out(), /\nCredits this run: 0\.17, and up to 1 more for calls that got no clear answer\./);
    assert.match(out(), /\n {2}npm run find -- instagram tiktok --creators 3 --pick instagram:example_1,instagram:example_2,instagram:example_3,tiktok:example_1,tiktok:example_2,tiktok:example_3 --max-credits 1\.45\n/);
    lines = [];
    const second = await withApi(api(false), async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.deepEqual(second.filter(({ url }) => url.endsWith('/search')).map(({ url, body }) => `${platformOf(url)} ${(body as { page: number }).page}`), ['instagram 1']);
    assert.deepEqual(second.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2)), ['instagram-3']);
    assert.match(out(), /report @example_3: two\.instagram@example\.com/);
  });

  it('asks again for a report that got no clear answer, from the saved page and with no new search', async () => {
    const argv = ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '1.15'];
    const fullPage = (sent: Sent) =>
      sent.url.endsWith('/search') ? { status: 200, body: { error: false, total: 15, lookalikes: Array.from({ length: 15 }, (_, i) => result('instagram', i + 1)), directs: [] } } : exampleApi(sent);
    await withApi(
      (sent) => (sent.url.includes('instagram-1/report') ? { status: 504, body: { error: true } } : fullPage(sent)),
      async () => {
        assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
      },
    );
    assert.match(out(), /\nCredits this run: 0\.15, and up to 1 more for calls that got no clear answer\./);
    assert.match(out(), /With that budget, a rerun can buy up to 1 report of the 2 still to buy\./);
    const rerun = await withApi(fullPage, async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.ok(!rerun.some(({ url }) => url.endsWith('/search')));
    assert.deepEqual(rerun.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2)), ['instagram-1']);
  });

  it('counts a report with no clear answer once in what the rest costs, and the rerun reads the next page', async () => {
    const argv = ['find', 'instagram', '--creators', '3', '--pick', 'instagram:example_1,instagram:example_2,instagram:example_3', '--max-credits', '2.1'];
    const twoAPage = (sent: Sent) => {
      if (!sent.url.endsWith('/search')) return exampleApi(sent);
      const page = (sent.body as { page: number }).page;
      return { status: 200, body: { error: false, total: 30, lookalikes: [result('instagram', page * 2 + 1), result('instagram', page * 2 + 2)], directs: [] } };
    };
    await withApi(
      (sent) => (sent.url.includes('instagram-1/report') ? { status: 504, body: { error: true } } : twoAPage(sent)),
      async () => {
        assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
      },
    );
    assert.match(lines.at(-1) ?? '', /billing\.credits/);
    assert.match(out(), /The budget ended the search before the candidates asked for\.\nA rerun reads the saved pages and reports for free\. The rest costs 2\.15 credits if no page comes back short\. To carry on, for at most 2\.1 credits, the budget:\n {2}npm run find -- instagram --creators 3 --pick instagram:example_1,instagram:example_2,instagram:example_3 --max-credits 2\.1\n/);
    lines = [];
    const rerun = await withApi(twoAPage, async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 0);
    });
    assert.deepEqual(rerun.filter(({ url }) => url.endsWith('/search')).map(({ body }) => (body as { page: number }).page), [1]);
    assert.deepEqual(rerun.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2)), ['instagram-1', 'instagram-3']);
  });

  it('--mock does not read a placeholder or malformed token, and still checks the budget', async () => {
    for (const value of ['your-token-here', 'secret-part\nrest', 'two words']) {
      lines = [];
      const requests = await withApi(exampleApi, async () => {
        assert.equal(await run({ argv: ['find', 'tiktok', '--creators', '1', '--pick', 'tiktok:example_baker', '--mock'], env: { MODASH_API_TOKEN: value }, cwd: dir, print }), 0);
        assert.equal(await run({ argv: ['locations', 'tiktok', 'united', '--mock'], env: { MODASH_API_TOKEN: value }, cwd: dir, print }), 0);
      });
      assert.deepEqual(requests, []);
      assert.ok(lines[0]?.startsWith('Mock mode: '));
      assert.doesNotMatch(out(), /secret-part|your-token-here/);
    }
    await assert.rejects(
      run({ argv: ['find', 'tiktok', '--mock'], env: { MODASH_API_TOKEN: 'your-token-here', MODASH_CREDIT_BUDGET: 'bad' }, cwd: dir, print }),
      problems(/MODASH_CREDIT_BUDGET/),
    );
    await assert.rejects(
      run({ argv: ['find', 'youtube', '--mock', '--pick', 'youtube:example_techreviews', '--max-credits', '1'], env: { MODASH_API_TOKEN: 'secret-part\nrest' }, cwd: dir, print }),
      problems(/A budget of 1 credit cannot pay for the next search page and one report/),
    );
    await assert.rejects(run({ argv: ['find', 'tiktok'], env: { MODASH_API_TOKEN: 'your-token-here' }, cwd: dir, print }), problems(/MODASH_API_TOKEN is still "your-token-here"/));
  });

  it('wires npm run dev straight to find-example, as the help says', () => {
    const scripts = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }).scripts;
    assert.equal(scripts.dev, 'tsx src/cli.ts find-example');
    assert.equal(scripts.dev, scripts['find-example']);
    assert.match(USAGE, /npm run find-example \(or npm run dev\)/);
  });

  /** Runs the same command twice on one API, and returns what each run printed and its exit code. */
  async function twoRuns(argv: string[], api: (sent: Sent) => { status: number; body: unknown }) {
    const runs: { exit: number; output: string }[] = [];
    await withApi(api, async () => {
      for (let i = 0; i < 2; i += 1) {
        lines = [];
        const exit = await run({ argv, env: token, cwd: dir, print, waits: quick });
        runs.push({ exit, output: out() });
      }
    });
    return runs;
  }

  it('after a short page and a report with no clear answer, gives the command to carry on, and the rerun reads the saved page and buys the next one', async () => {
    assert.deepEqual(await twoRuns(['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '1.15'], budgetApi([1], 30, firstReportLost('instagram-1'))), transcript_a);
  });

  it('after a full page and a report with no clear answer at 1.15 credits, promises only the one report that fits, and the rerun buys it', async () => {
    assert.deepEqual(await twoRuns(['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '1.15'], budgetApi(Array.from({ length: 15 }, (_, i) => i + 1), 15, firstReportLost('instagram-1'))), transcript_b);
  });

  it('does not let reports refused with bad_request hold the next page back, and gives no command once only they are left', async () => {
    const badRequest = (url: string) => (url.includes('/report') ? { status: 400, body: { error: true, code: 'bad_request', message: 'Bad request' } } : undefined);
    assert.deepEqual(await twoRuns(['find', 'instagram', '--creators', '3', '--pick', 'instagram:example_1,instagram:example_2,instagram:example_3', '--max-credits', '1.45'], budgetApi([[1, 2], Array.from({ length: 15 }, (_, i) => i + 3)], 30, badRequest)), transcript_c);
  });

  it('prints the plan with thousands separators in the credits and the budget', async () => {
    assert.equal(await go('find', 'instagram', '--creators', '500', '--max-credits', '2000'), 0);
    assert.match(out(), /5\.1 credits if no page comes back short\. Its budget is 2,000 credits, the most it can spend\./);
    assert.match(lines.at(-1) ?? '', /this run plans 5\.1 credits, and never more than its budget of 2,000\.$/);
  });

  it('takes over a lock file that names no run and was written over a minute ago, and says so', async () => {
    mkdirSync(join(dir, 'output'), { recursive: true });
    const lock = join(dir, 'output', 'mock-run.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    assert.equal(await go('find', 'tiktok', '--creators', '1', '--pick', 'tiktok:example_baker'), 0);
    assert.match(out(), /Took over output\/mock-run\.lock: it named no run and was written over a minute ago/);
  });

  it('refuses a lock file that names no run when it was written within the last minute', async () => {
    mkdirSync(join(dir, 'output'), { recursive: true });
    writeFileSync(join(dir, 'output', 'mock-run.lock'), '');
    await assert.rejects(go('find', 'tiktok', '--creators', '1', '--pick', 'tiktok:example_baker'), problems(/Another run may be using the output files: output\/mock-run\.lock is there/));
  });

  describe('saved progress', () => {
    /** Ten creators a page, numbered on from the page asked for, out of 100. */
    const tenAPage = (sent: Sent) => {
      if (!sent.url.endsWith('/search')) return exampleApi(sent);
      const page = (sent.body as { page: number }).page;
      return { status: 200, body: { error: false, total: 100, lookalikes: Array.from({ length: 10 }, (_, i) => result('instagram', page * 10 + i + 1)), directs: [] } };
    };
    const pagesAsked = (requests: Sent[]) => requests.filter(({ url }) => url.endsWith('/search')).map(({ body }) => (body as { page: number }).page);
    const reportsAsked = (requests: Sent[]) => requests.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2));
    const pageFiles = () => readdirSync(join(dir, 'output')).filter((name) => /pages-/.test(name)).sort();

    it('saves each page as it is bought, so a rerun after Ctrl-C during the second page buys no page again', async () => {
      const argv = ['find', 'instagram', '--creators', '20', '--pick', top(20, 'instagram'), '--max-credits', '50'];
      const first = await withApi(
        (sent) => {
          if (sent.url.endsWith('/search') && (sent.body as { page: number }).page === 1) {
            process.emit('SIGINT');
          }
          return tenAPage(sent);
        },
        async () => {
          assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 130);
        },
      );
      assert.deepEqual(pagesAsked(first), [0, 1]);
      lines = [];
      const rerun = await withApi(tenAPage, async () => {
        assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 0);
      });
      assert.deepEqual(pagesAsked(rerun), []);
      const bought = [...reportsAsked(first), ...reportsAsked(rerun)];
      assert.equal(bought.length, 20);
      assert.equal(new Set(bought).size, 20);
      assert.match(out(), /Saved by earlier runs and free now: 2 pages and /);
    });

    it('reads on from the saved pages when --creators grows, and keeps the pages of other filters apart', async () => {
      const find = (...argv: string[]) => run({ argv: ['find', 'instagram', ...argv, '--max-credits', '20'], env: token, cwd: dir, print, waits: quick });
      await withApi(tenAPage, async () => {
        assert.equal(await find('--creators', '5'), 0);
      });
      const more = await withApi(tenAPage, async () => {
        assert.equal(await find('--creators', '15'), 0);
      });
      assert.deepEqual(pagesAsked(more), [1]);
      assert.ok(!reportsAsked(more).some((userId) => ['instagram-1', 'instagram-2', 'instagram-3', 'instagram-4', 'instagram-5'].includes(userId ?? '')));
      assert.equal(pageFiles().length, 1);
      lines = [];
      const otherFilter = await withApi(tenAPage, async () => {
        assert.equal(await find('--creators', '5', '--last-posted', '30'), 0);
      });
      assert.deepEqual(pagesAsked(otherFilter), [0]);
      assert.equal((otherFilter.find(({ url }) => url.endsWith('/search'))?.body as { filter: { influencer: { lastposted?: number } } }).filter.influencer.lastposted, 30);
      assert.deepEqual(reportsAsked(otherFilter), []);
      assert.equal(pageFiles().length, 2);
    });

    it('saves a search that matches nobody, so a rerun sends no paid call', async () => {
      const nobody = (sent: Sent) => (sent.url.endsWith('/search') ? { status: 200, body: { error: false, total: 0, lookalikes: [], directs: [] } } : exampleApi(sent));
      await withApi(nobody, async () => {
        assert.equal(await live('find', 'instagram'), 0);
      });
      lines = [];
      const rerun = await withApi(nobody, async () => {
        assert.equal(await live('find', 'instagram'), 0);
      });
      assert.deepEqual(rerun.map(({ url }) => url.replace('https://api.modash.io/v1/', '')), ['user/info']);
      assert.equal(lines.at(-1), 'Credits this run: 0.');
    });

    it('buys the pages again, with a note, when the saved pages cannot be read or are for another query', async () => {
      await withApi(exampleApi, async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 0);
      });
      const [file] = pageFiles();
      assert.ok(file);
      const path = join(dir, 'output', file);
      const saved = JSON.parse(readFileSync(path, 'utf8')) as { query: unknown };
      writeFileSync(path, '{');
      lines = [];
      const unreadable = await withApi(exampleApi, async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 0);
      });
      assert.match(out(), new RegExp(`output/${file.replaceAll('.', '\\.')} is not a saved search this tool can read, so its pages are bought again and the file is written over\\.`));
      assert.deepEqual(pagesAsked(unreadable), [0]);
      assert.deepEqual(reportsAsked(unreadable), []);
      assert.deepEqual((JSON.parse(readFileSync(path, 'utf8')) as { query: unknown }).query, saved.query);
      writeFileSync(path, JSON.stringify({ version: 2, capturedAt: new Date().toISOString(), query: { other: true }, pages: [] }));
      lines = [];
      const other = await withApi(exampleApi, async () => {
        assert.equal(await live('find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'), 0);
      });
      assert.match(out(), /holds pages of another query for the same filters, such as another location id, so they are not used and the file is written over\./);
      assert.deepEqual(pagesAsked(other), [0]);
    });

    it('keeps mock runs apart from find-example, which always starts fresh and prints the same lines', async () => {
      assert.equal(await go('find-example'), 0);
      const fresh = [...lines];
      lines = [];
      assert.equal(await go('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_baker'), 0);
      lines = [];
      assert.equal(await go('find', 'instagram', '--creators', '1', '--pick', 'instagram:example_baker'), 0);
      assert.match(out(), /Saved by earlier runs and free now: 1 page and 1 report\. That is everything this search asks for/);
      lines = [];
      assert.equal(await go('find-example'), 0);
      assert.deepEqual(lines, fresh);
      lines = [];
      assert.equal(await go('find-example'), 0);
      assert.deepEqual(lines, fresh);
      const names = readdirSync(join(dir, 'output')).filter((name) => name !== 'reports');
      assert.ok(names.every((name) => /^(mock|example)-/.test(name)), names.join(' '));
      assert.ok(names.some((name) => /^mock-pages-instagram-/.test(name)));
      assert.ok(!existsSync(join(dir, 'output', 'reports')));
    });

    it('carries a 1.15 budget from one platform to the next, one report at a run, and the estimate agrees each time', async () => {
      const argv = ['instagram', 'tiktok', '--creators', '1', '--pick', 'instagram:example_baker,tiktok:example_baker', '--max-credits', '1.15'];
      for (const expected of [1, 0]) {
        lines = [];
        assert.equal(await go('estimate', ...argv, '--mock'), 0);
        const estimate = /In all: ([\d.]+) credits? still to spend/.exec(out())?.[1];
        lines = [];
        assert.equal(await go('find', ...argv, '--mock'), expected);
        const plan = /Still to buy: .*: ([\d.]+) credits? if no page/.exec(out())?.[1] ?? /reads 1 page .*: ([\d.]+) credits? if no page comes back short\. Its budget/.exec(out())?.[1];
        assert.ok(estimate !== undefined && plan !== undefined, out());
        assert.equal(plan, estimate);
      }
      lines = [];
      assert.equal(await go('estimate', ...argv, '--mock'), 0);
      assert.match(out(), /In all: 0 credits still to spend/);
      assert.match(out(), /Everything this search asks for is saved, so find reads it for free and sends no paid call/);
    });
  });

  describe('picking creators', () => {
    const reportsAsked = (requests: Sent[]) => requests.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2));

    it('buys no report and writes no contact list until a person picks creators, and says how to pick', async () => {
      const requests = await withApi(exampleApi, async () => {
        assert.equal(await live('find', 'instagram'), 0);
      });
      assert.deepEqual(reportsAsked(requests), []);
      assert.match(out(), /\nNo report was bought\. Pick the creators a defined purpose needs from the list above\. Their reports cost 1 credit each:\n {2}npm run find -- instagram --max-credits 5 --pick '<platform>:<handle>,<platform>:<handle>'\n/);
      assert.deepEqual(readdirSync(join(dir, 'output')).filter((name) => name.endsWith('.csv')), []);
    });

    it('buys the report of a picked creator only, wherever it is on the list', async () => {
      const requests = await withApi(exampleApi, async () => {
        assert.equal(await live('find', 'instagram', 'tiktok', '--pick', 'TikTok:@Example_2'), 0);
      });
      assert.deepEqual(reportsAsked(requests), ['tiktok-2']);
    });

    it('names a picked creator the search did not return, and exits 1', async () => {
      const requests = await withApi(exampleApi, async () => {
        assert.equal(await live('find', 'instagram', '--pick', 'instagram:example_1,instagram:example_9'), 1);
      });
      assert.deepEqual(reportsAsked(requests), ['instagram-1']);
      assert.match(out(), /Not among the candidates this search lists, so no report is bought: instagram:example_9\. Check the handle, or raise --creators\./);
    });

    it('refuses a pick that is not platform:handle, or is on a platform the command does not search', async () => {
      await assert.rejects(go('find', 'instagram', '--pick', 'example_1'), problems(/--pick takes creators from the candidate list as platform:handle.*Got "example_1"/));
      await assert.rejects(go('find', 'instagram', '--pick', 'instagram:'), problems(/Got "instagram:"/));
      await assert.rejects(go('find', 'instagram', '--pick', 'tiktok:example_1'), problems(/--pick names a creator on tiktok, which this command does not search/));
    });

    it('does not read a report kept for another search until the creator is picked in this one', async () => {
      await withApi(exampleApi, async () => {
        assert.equal(await live('find', 'instagram', '--pick', 'instagram:example_1'), 0);
        assert.equal(await live('find', 'instagram', '--last-posted', '30'), 0);
      });
      const other = readdirSync(join(dir, 'output')).filter((name) => name.startsWith('creators-')).map((name) => readFileSync(join(dir, 'output', name), 'utf8'));
      assert.equal(other.filter((text) => text.includes('one@example.com')).length, 1);
    });

    it('keeps no copy of a report with no address', async () => {
      const empty = (sent: Sent) => (sent.url.endsWith('/report') ? { status: 200, body: { error: false, profile: { userId: sent.url.split('/').at(-2), contacts: [] } } } : exampleApi(sent));
      await withApi(empty, async () => {
        assert.equal(await live('find', 'instagram', '--pick', 'instagram:example_1'), 0);
      });
      assert.match(out(), /report @example_1: no address available/);
      assert.deepEqual(readdirSync(join(dir, 'output', 'reports')), []);
    });
  });

  describe('the retention period', () => {
    const day = (n: number) => () => new Date(Date.UTC(2026, 0, n, 9));
    const find = (now: () => Date, env: NodeJS.ProcessEnv = {}, ...argv: string[]) =>
      run({ argv: ['find', 'instagram', '--pick', 'instagram:example_1', ...argv], env: { ...token, ...env }, cwd: dir, print, now, waits: quick });
    const paid = (requests: Sent[]) => requests.filter(({ url }) => !url.endsWith('/user/info')).map(({ url }) => url.replace('https://api.modash.io/v1/', ''));
    const everything = ['instagram/search', 'instagram/profile/instagram-1/report'];

    it('dates each record, and gives each address its source, capture date and deletion date', async () => {
      await withApi(exampleApi, async () => {
        assert.equal(await find(day(1), { OUTPUT_RETENTION_DAYS: '10' }), 0);
      });
      assert.match(read(/^creators-/), /"source":"report","capturedAt":"2026-01-01T09:00:00\.000Z","emails":\["one@example\.com"\]/);
      assert.match(read(/^contacts-/), /,Modash API profile report,2026-01-01,2026-01-11\n$/);
      assert.match(out(), /Each record is deleted 10 days after it was captured/);
    });

    it('reads saved answers inside the period, and past it deletes them and asks the API again', async () => {
      await withApi(exampleApi, async () => {
        assert.equal(await find(day(1)), 0);
      });
      const inside = await withApi(exampleApi, async () => {
        assert.equal(await find(day(30)), 0);
      });
      assert.deepEqual(paid(inside), []);
      lines = [];
      assert.equal(await run({ argv: ['estimate', 'instagram', '--pick', 'instagram:example_1'], env: {}, cwd: dir, print, now: day(31) }), 0);
      assert.match(out(), /instagram: saved 0 pages and 0 reports\. Still to buy: 1 page and 1 report: 1\.15 credits\./);
      const past = await withApi(exampleApi, async () => {
        assert.equal(await find(day(31)), 0);
      });
      assert.deepEqual(paid(past), everything);
      assert.match(out(), /Deleted 2 records and 3 saved files older than 30 days\./);
      assert.doesNotMatch(read(/^creators-/), /2026-01-01/);
      assert.match(read(/^contacts-/), /,2026-01-31,2026-03-02\n$/);
    });

    it('does not keep an older address when the new report no longer lists it', async () => {
      await withApi(exampleApi, async () => {
        assert.equal(await find(day(1)), 0);
      });
      const removed = (sent: Sent) => (sent.url.endsWith('/report') ? { status: 200, body: { error: false, profile: { userId: 'instagram-1', contacts: [] } } } : exampleApi(sent));
      await withApi(removed, async () => {
        assert.equal(await find(day(31)), 0);
      });
      assert.doesNotMatch(read(/^creators-/) + read(/^contacts-/), /one@example\.com/);
    });

    it('delete-expired deletes the files of every search past the period, with no token and no request', async () => {
      await withApi(exampleApi, async () => {
        assert.equal(await find(day(1)), 0);
        assert.equal(await find(day(20), {}, '--last-posted', '30'), 0);
      });
      lines = [];
      const requests = await withApi(exampleApi, async () => {
        assert.equal(await run({ argv: ['delete-expired'], env: {}, cwd: dir, print, now: day(31) }), 0);
      });
      assert.deepEqual(requests, []);
      assert.match(out(), /^Runs with a token: Deleted \d+ records and \d+ saved files older than 30 days\.\nMock runs: nothing saved is older than 30 days\.$/);
      const left = readdirSync(join(dir, 'output')).filter((name) => name !== 'reports');
      assert.equal(left.filter((name) => name.startsWith('pages-')).length, 1);
      assert.deepEqual(readdirSync(join(dir, 'output', 'reports')), []);
      assert.ok(left.every((name) => !readFileSync(join(dir, 'output', name), 'utf8').includes('2026-01-01')));
    });

    it('deletes a record with no capture date, because its age is unknown', async () => {
      await withApi(exampleApi, async () => {
        assert.equal(await find(day(1)), 0);
      });
      const path = join(dir, 'output', fileNamed(/^creators-/));
      writeFileSync(path, `${readFileSync(path, 'utf8')}{"platform":"instagram","userId":"old","emails":["old@example.com"]}\n`);
      assert.equal(await run({ argv: ['delete-expired'], env: {}, cwd: dir, print, now: day(2) }), 0);
      assert.doesNotMatch(read(/^creators-/), /old@example\.com/);
      assert.match(read(/^creators-/), /one@example\.com/);
    });

    it('refuses a retention period that is not 1 to 365 whole days, before anything is sent or deleted', async () => {
      for (const value of ['0', 'forever', '366']) {
        for (const command of [['find', 'instagram'], ['estimate', 'instagram'], ['delete-expired']]) {
          await assert.rejects(run({ argv: command, env: { OUTPUT_RETENTION_DAYS: value }, cwd: dir, print }), problems(/OUTPUT_RETENTION_DAYS must be a whole number of days from 1 to 365/));
        }
      }
      assert.equal(existsSync(join(dir, 'output')), false);
    });
  });

  describe('estimate', () => {
    it('reads no token, sends nothing and writes nothing, even with a token that is not usable', async () => {
      const requests = await withApi(exampleApi, async () => {
        assert.equal(await run({ argv: ['estimate', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: { MODASH_API_TOKEN: 'two words' }, cwd: dir, print }), 0);
      });
      assert.deepEqual(requests, []);
      assert.equal(existsSync(join(dir, 'output')), false);
      assert.match(lines[0] ?? '', /^Estimate: nothing is sent, no token is read and no file is written\./);
      assert.match(out(), /instagram: saved 0 pages and 0 reports\. Still to buy: 1 page and 2 reports: 2\.15 credits\./);
      assert.match(out(), /\n {2}npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 10$/);
      assert.doesNotMatch(out(), /two words/);
    });

    it('agrees with what find has left after a run stopped by its budget, and writes no file', async () => {
      const argv = ['instagram', '--creators', '15', '--pick', top(15, 'instagram'), '--max-credits', '10.2'];
      const tenAPage = (sent: Sent) => {
        if (!sent.url.endsWith('/search')) return exampleApi(sent);
        const page = (sent.body as { page: number }).page;
        return { status: 200, body: { error: false, total: 100, lookalikes: Array.from({ length: 10 }, (_, i) => result('instagram', page * 10 + i + 1)), directs: [] } };
      };
      await withApi(tenAPage, async () => {
        assert.equal(await run({ argv: ['find', ...argv], env: token, cwd: dir, print, waits: quick }), 1);
      });
      const rest = /The rest costs ([\d.]+) credits? if no page comes back short/.exec(out())?.[1];
      assert.equal(rest, '5.15');
      const before = readdirSync(join(dir, 'output'), { recursive: true }).sort();
      lines = [];
      const requests = await withApi(tenAPage, async () => {
        assert.equal(await run({ argv: ['estimate', ...argv], env: token, cwd: dir, print }), 0);
      });
      assert.deepEqual(requests, []);
      assert.deepEqual(readdirSync(join(dir, 'output'), { recursive: true }).sort(), before);
      assert.match(out(), /instagram: saved 1 page and 10 reports\. Still to buy: 1 page and 5 reports: 5\.15 credits\./);
      assert.match(out(), /In all: 5\.15 credits still to spend, if no page comes back short\. Budget: 10\.2 credits, from --max-credits\./);
      assert.match(out(), /The budget covers the rest if no page comes back short\. A short page means one more page, and find never spends more than its budget\. To buy it, for at most 10\.2 credits:\n {2}npm run find -- instagram --creators 15 --pick \S+ --max-credits 10\.2$/);
    });

    it('notes a bad MODASH_CREDIT_BUDGET and gives no find command, which would not start with it', async () => {
      assert.equal(await run({ argv: ['estimate', 'tiktok'], env: { MODASH_CREDIT_BUDGET: 'bad' }, cwd: dir, print }), 0);
      assert.match(out(), /Note: MODASH_CREDIT_BUDGET must be a number of 0\.15 or more.*The estimate uses the default of 10, and find refuses to start until it is fixed\./);
      assert.doesNotMatch(out(), /npm run find/);
    });

    it('says find would not start when the budget cannot pay for the next page and one report', async () => {
      assert.equal(await go('estimate', 'tiktok', '--pick', 'tiktok:example_baker', '--max-credits', '1', '--mock'), 0);
      assert.match(out(), /A budget of 1 credit cannot pay for the next search page and one report, so find would not start\. It needs 1\.15 credits or more\./);
      assert.doesNotMatch(out(), /npm run find/);
    });
  });

  it('quotes a location with a space or an apostrophe in the commands it prints', async () => {
    const api = (sent: Sent) =>
      sent.url.includes('/locations?')
        ? { status: 200, body: { error: false, locations: [{ id: 1001, title: "Example's City" }], total: 1 } }
        : sent.url.endsWith('/search')
          ? { status: 200, body: { error: false, total: 30, lookalikes: Array.from({ length: 15 }, (_, i) => result('instagram', i + 1)), directs: [] } }
          : exampleApi(sent);
    await withApi(api, async () => {
      assert.equal(await run({ argv: ['find', 'instagram', '--location', " Example's City ", '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '1.15'], env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.match(out(), /\n {2}npm run find -- instagram --location 'Example'\\''s City' --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1\.15$/);
  });

  it('promises only the one report 1.15 credits can buy after two retry_later answers, and keeps the error of the report not tried', async () => {
    const argv = ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '1.15'];
    const retryLater = (url: string) => (url.includes('/report') ? { status: 503, body: { error: true, code: 'retry_later', message: 'Retry later' } } : undefined);
    await withApi(budgetApi(Array.from({ length: 15 }, (_, i) => i + 1), 15, retryLater), async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.match(out(), /2 reports failed\. A rerun asks for them again\. For retry_later, the API says to try again in a few hours\./);
    assert.match(out(), /The rest costs 2 credits if no page comes back short\. To carry on, for at most 1\.15 credits, the budget:\n {2}npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 1\.15\nWith that budget, a rerun can buy up to 1 report of the 2 still to buy\./);
    lines = [];
    const second = await withApi(budgetApi(Array.from({ length: 15 }, (_, i) => i + 1), 15), async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 1);
    });
    assert.deepEqual(second.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2)), ['instagram-1']);
    const stored = read(/^creators-/).trimEnd().split('\n').map((line) => JSON.parse(line) as { userId: string; reportError: string | null });
    assert.match(stored.find(({ userId }) => userId === 'instagram-2')?.reportError ?? '', /HTTP 503 retry_later Retry later/);
    lines = [];
    assert.equal(await run({ argv: ['estimate', ...argv.slice(1)], env: token, cwd: dir, print }), 0);
    assert.match(out(), /instagram: saved 1 page and 1 report\. Still to buy: 0 pages and 1 report, among them 1 report that failed last time: 1 credit\./);
    lines = [];
    await withApi(budgetApi(Array.from({ length: 15 }, (_, i) => i + 1), 15), async () => {
      assert.equal(await run({ argv, env: token, cwd: dir, print, waits: quick }), 0);
    });
    assert.doesNotMatch(out(), /retry_later/);
  });

  it('lists a platform given twice next to an unknown one, and a malformed token next to a bad budget, under one footer', async () => {
    await assert.rejects(
      go('find', 'tiktok', 'tiktok', 'tiktak'),
      (error: unknown) => error instanceof UsageError && /tiktok is given more than once\. Give each platform once\./.test(error.message) && /"tiktak" is not a platform/.test(error.message) && /Mock mode: nothing was sent and nothing was spent\. Fix these, then run the command again\./.test(error.message),
    );
    await assert.rejects(
      run({ argv: ['find', 'tiktok'], env: { MODASH_API_TOKEN: 'two words', MODASH_CREDIT_BUDGET: 'bad' }, cwd: dir, print }),
      (error: unknown) =>
        error instanceof UsageError &&
        error.message.startsWith('The run did not start:\n  - MODASH_API_TOKEN must be one line with no spaces') &&
        /\n {2}- MODASH_CREDIT_BUDGET must be a number of 0\.15 or more/.test(error.message) &&
        error.message.endsWith('\nNothing was spent. Fix these, then run the command again.') &&
        !error.message.includes('two words'),
    );
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('shows at most 20 problems, then how many more, then the footer', () => {
    const many = Array.from({ length: 23 }, (_, i) => `problem ${i + 1}`);
    const message = problemsMessage(many, false).split('\n');
    assert.equal(message[0], 'The run did not start:');
    assert.equal(message[20], '  - problem 20');
    assert.equal(message[21], '  - and 3 more');
    assert.equal(message[22], 'Nothing was spent. Fix these, then run the command again.');
    assert.equal(message.length, 23);
  });

  describe('after the review of saved progress', () => {
    const reportsAsked = (requests: Sent[]) => requests.filter(({ url }) => url.endsWith('/report')).map(({ url }) => url.split('/').at(-2));

    it('gives the budget as the most the next command can spend, as a short page can cost more than the estimate', async () => {
      // Page 0 comes back with 1 result of 30, so the run buys a second page the estimate did not count.
      const short = (sent: Sent) => {
        if (!sent.url.endsWith('/search')) return exampleApi(sent);
        const page = (sent.body as { page: number }).page;
        const rows = page === 0 ? [result('instagram', 1)] : Array.from({ length: 15 }, (_, i) => result('instagram', i + 2));
        return { status: 200, body: { error: false, total: 30, lookalikes: rows, directs: [] } };
      };
      const argv = ['instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '5'];
      assert.equal(await run({ argv: ['estimate', ...argv], env: token, cwd: dir, print }), 0);
      assert.match(out(), /In all: 2\.15 credits still to spend, if no page comes back short\./);
      assert.match(out(), /To buy it, for at most 5 credits:\n {2}npm run find -- instagram --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 5$/);
      assert.doesNotMatch(out(), /at most 2\.15/);
      lines = [];
      const requests = await withApi(short, async () => {
        assert.equal(await run({ argv: ['find', ...argv], env: token, cwd: dir, print, waits: quick }), 0);
      });
      assert.equal(requests.filter(({ url }) => url.endsWith('/search')).length, 2);
    });

    it('does not count saved pages of another search in the estimate, and says which location id the saved pages are for', async () => {
      await withApi(exampleApi, async () => {
        assert.equal(await run({ argv: ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: dir, print, waits: quick }), 0);
      });
      const name = fileNamed(/^pages-instagram-/);
      const saved = JSON.parse(readFileSync(join(dir, 'output', name), 'utf8')) as { query: unknown };
      // Valid pages, but saved for a query with a follower filter this search does not have.
      saved.query = { ...(saved.query as object), filter: { influencer: { followers: { min: 1000 } } } };
      writeFileSync(join(dir, 'output', name), JSON.stringify(saved));
      lines = [];
      assert.equal(await run({ argv: ['estimate', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: dir, print }), 0);
      assert.match(out(), /instagram: saved 0 pages and 0 reports\./);
      assert.match(out(), new RegExp(`Note: output/${name} cannot be read, or holds pages of another search, so find buys those pages again`));

      const located = mkdtempSync(join(tmpdir(), 'email-cli-'));
      try {
        await withApi(exampleApi, async () => {
          assert.equal(await run({ argv: ['find', 'instagram', '--location', 'United States', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: located, print, waits: quick }), 0);
        });
        lines = [];
        assert.equal(await run({ argv: ['estimate', 'instagram', '--location', 'United States', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: located, print }), 0);
        assert.match(out(), /Note: The saved pages are for location id 1001 on instagram\. find looks "United States" up again, for free\. If the dictionary now gives another id, find buys that search again\./);
        assert.match(out(), /find sends no paid call while the location id is the same\. To write the contact list again, for at most 2\.15 credits if the id changed:\n {2}npm run find -- instagram --location 'United States' --creators 2 --pick instagram:example_1,instagram:example_2 --max-credits 2\.15$/);
      } finally {
        rmSync(located, { recursive: true, force: true });
      }
    });

    it('keeps the creators of an earlier location id out of the contact list, and keeps their reports', async () => {
      let id = 1001;
      const api = (sent: Sent) => {
        if (sent.url.includes('/locations?')) return { status: 200, body: { error: false, locations: [{ id, title: 'United States' }], total: 1 } };
        if (sent.url.endsWith('/search')) {
          const first = id === 1001 ? 1 : 3;
          return { status: 200, body: { error: false, total: 2, lookalikes: [result('instagram', first), result('instagram', first + 1)], directs: [] } };
        }
        return exampleApi(sent);
      };
      const argv = (picks: string) => ['find', 'instagram', '--location', 'United States', '--creators', '2', '--pick', picks];
      await withApi(api, async () => {
        assert.equal(await run({ argv: argv('instagram:example_1,instagram:example_2'), env: token, cwd: dir, print, waits: quick }), 0);
      });
      id = 1002;
      lines = [];
      const second = await withApi(api, async () => {
        assert.equal(await run({ argv: argv('instagram:example_3,instagram:example_4'), env: token, cwd: dir, print, waits: quick }), 0);
      });
      assert.deepEqual(reportsAsked(second), ['instagram-3', 'instagram-4']);
      const csv = read(/^contacts-/);
      assert.match(csv, /instagram @example_3/);
      assert.match(csv, /instagram @example_4/);
      assert.doesNotMatch(csv, /@example_1\b|@example_2\b/);
      assert.equal(readdirSync(join(dir, 'output', 'reports')).length, 4);
    });

    it('refuses a budget too small for the next page and one report before it sends or writes anything', async () => {
      const fresh = await withApi(exampleApi, async () => {
        await assert.rejects(run({ argv: ['find', 'instagram', '--pick', 'instagram:example_1', '--max-credits', '1'], env: token, cwd: dir, print, waits: quick }), problems(/A budget of 1 credit cannot pay for the next search page and one report/));
      });
      assert.deepEqual(fresh, []);
      assert.equal(existsSync(join(dir, 'output')), false);
      await withApi(exampleApi, async () => {
        assert.equal(await run({ argv: ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: dir, print, waits: quick }), 0);
      });
      const results = join(dir, 'output', fileNamed(/^creators-/));
      const cut = `${readFileSync(results, 'utf8')}{ "cut short`;
      writeFileSync(results, cut);
      writeFileSync(join(dir, 'output', fileNamed(/^pages-/)), '{broken');
      const refused = await withApi(exampleApi, async () => {
        await assert.rejects(run({ argv: ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2', '--max-credits', '1'], env: token, cwd: dir, print, waits: quick }), problems(/cannot pay for the next search page and one report/));
      });
      assert.deepEqual(refused, []);
      assert.equal(readFileSync(results, 'utf8'), cut);
      assert.equal(existsSync(`${results}.rejected`), false);
    });

    it('refuses a second run in the same process while the first holds the lock, so nothing is bought twice', async () => {
      const argv = ['find', 'instagram', '--creators', '1', '--pick', 'instagram:example_1'];
      let searchSent = () => {};
      let answer = () => {};
      const sent = new Promise<void>((done) => (searchSent = done));
      const go = new Promise<void>((done) => (answer = done));
      let searches = 0;
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const sentNow = { url: String(url), method: init?.method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
        if (sentNow.url.endsWith('/search')) {
          searches += 1;
          searchSent();
          await go;
        }
        const { status, body } = exampleApi(sentNow);
        return new Response(JSON.stringify(body), { status });
      };
      try {
        const first = run({ argv, env: token, cwd: dir, print, waits: quick });
        await sent;
        await assert.rejects(run({ argv, env: token, cwd: dir, print, waits: quick }), problems(new RegExp(`Another run \\(process ${process.pid}, started .*\\) may be using the output files: output/run\\.lock is there`)));
        answer();
        assert.equal(await first, 0);
      } finally {
        globalThis.fetch = realFetch;
      }
      assert.equal(searches, 1);
    });

    it('exits 130 when Ctrl-C comes during the last balance read, after every answer is saved', async () => {
      let balances = 0;
      const api = (sent: Sent) => {
        if (sent.url.endsWith('/user/info') && ++balances === 2) {
          process.emit('SIGINT');
        }
        return sent.url.endsWith('/report') ? { status: 504, body: { error: true } } : exampleApi(sent);
      };
      await withApi(api, async () => {
        assert.equal(await run({ argv: ['find', 'instagram', '--creators', '1', '--pick', 'instagram:example_1'], env: token, cwd: dir, print, waits: quick }), 130);
      });
      assert.equal(balances, 2);
      assert.equal(lines.at(-1), 'Stopped by Ctrl-C after the last call.');
      assert.equal(existsSync(join(dir, 'output', 'run.lock')), false);
      assert.equal(process.listenerCount('SIGINT'), 0);
    });

    it('gives no find command in the estimate when only reports refused with bad_request are left', async () => {
      const refused = (sent: Sent) => (sent.url.endsWith('/report') ? { status: 400, body: { error: true, code: 'bad_request', message: 'Bad request' } } : exampleApi(sent));
      await withApi(refused, async () => {
        assert.equal(await run({ argv: ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: dir, print, waits: quick }), 1);
      });
      lines = [];
      assert.equal(await run({ argv: ['estimate', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: dir, print }), 0);
      assert.match(out(), /The 2 reports still to buy were refused for a reason that is not about the account\. A rerun gets the same answer until the cause is fixed\. Fix the cause first: no find command is given until then\./);
      assert.doesNotMatch(out(), /npm run find/);
    });

    it('says to try again in a few hours when a search page gets retry_later, and does not ask again in the run', async () => {
      const later = (sent: Sent) => (sent.url.endsWith('/search') ? { status: 503, body: { error: true, code: 'retry_later', message: 'Retry later' } } : exampleApi(sent));
      const requests = await withApi(later, async () => {
        assert.equal(await run({ argv: ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: dir, print, waits: quick }), 1);
      });
      assert.equal(requests.filter(({ url }) => url.endsWith('/search')).length, 1);
      assert.match(out(), /For retry_later, the API says to try again in a few hours\./);
    });

    it('does not count a page as saved when its file could not be written', async () => {
      const path = checkpointPath(join(dir, 'output'), '', { platform: 'instagram', location: undefined, followers: undefined, lastPosted: undefined });
      mkdirSync(`${path}.tmp`, { recursive: true });
      await withApi(exampleApi, async () => {
        assert.equal(await run({ argv: ['find', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: dir, print, waits: quick }), 1);
      });
      assert.match(out(), /Stopped: could not write to .*pages-instagram-[0-9a-f]{8}\.json/);
      assert.match(out(), /The rest costs 2\.15 credits if no page comes back short\./);
      lines = [];
      assert.equal(await run({ argv: ['estimate', 'instagram', '--creators', '2', '--pick', 'instagram:example_1,instagram:example_2'], env: token, cwd: dir, print }), 0);
      assert.match(out(), /instagram: saved 0 pages and 0 reports\. Still to buy: 1 page and 2 reports: 2\.15 credits\./);
    });

    it('checks the location of a mock estimate against the invented places, and prints no command for one find would refuse', async () => {
      await assert.rejects(go('estimate', 'instagram', '--location', 'Atlantis', '--mock'), problems(/The instagram locations dictionary has no location titled "Atlantis"/, /Mock mode knows only the invented places: /, /Nothing was sent\. Fix the location, then run the estimate again\./));
      assert.deepEqual(lines, []);
      assert.equal(await go('estimate', 'instagram', '--location', 'United States', '--mock'), 0);
      assert.match(out(), /npm run find -- instagram --location 'United States' --max-credits 10 --mock$/);
    });
  });

  describe('after the second recheck', () => {
    it('writes the budget from MODASH_CREDIT_BUDGET into every find command it prints, and never a second --max-credits', async () => {
      const env = { MODASH_CREDIT_BUDGET: '1.15' };
      assert.equal(await run({ argv: ['estimate', 'instagram', '--mock', '--creators', '4', '--pick', 'instagram:example_baker,instagram:example_runner,instagram:example_chef,instagram:example_painter'], env, cwd: dir, print }), 0);
      assert.match(out(), /\n {2}npm run find -- instagram --creators 4 --pick \S+ --max-credits 1\.15 --mock$/);
      lines = [];
      // The command as printed, with no MODASH_CREDIT_BUDGET: it must not fall back to the default of 10.
      assert.equal(await run({ argv: ['find', 'instagram', '--creators', '4', '--pick', 'instagram:example_baker,instagram:example_runner,instagram:example_chef,instagram:example_painter', '--max-credits', '1.15', '--mock'], env: {}, cwd: dir, print, waits: quick }), 1);
      const spent = Number(/With a token, the calls so far would cost ([\d.]+) credits/.exec(out())?.[1]);
      assert.ok(spent <= 1.15, `spent ${spent}`);
      lines = [];
      assert.equal(await run({ argv: ['find', 'instagram', '--creators', '4', '--pick', 'instagram:example_baker,instagram:example_runner,instagram:example_chef,instagram:example_painter', '--mock'], env, cwd: dir, print, waits: quick }), 1);
      assert.match(out(), /\n {2}npm run find -- instagram --creators 4 --pick \S+ --max-credits 1\.15 --mock\n/);
      lines = [];
      assert.equal(await run({ argv: ['estimate', 'instagram', '--creators', '4', '--pick', 'instagram:example_baker,instagram:example_runner,instagram:example_chef,instagram:example_painter', '--max-credits', '1.15', '--mock'], env: {}, cwd: dir, print }), 0);
      const pasted = out().split('\n').at(-1) ?? '';
      assert.equal(pasted.match(/--max-credits/g)?.length, 1);
    });

    it('does not count saved mock pages for another location id in the estimate', async () => {
      const argv = ['instagram', '--location', 'United States', '--creators', '2', '--pick', 'instagram:example_baker,instagram:example_runner', '--mock'];
      assert.equal(await go('find', ...argv), 0);
      const name = fileNamed(/^mock-pages-instagram-/);
      const path = join(dir, 'output', name);
      const text = readFileSync(path, 'utf8');
      const moved = text.replace(/("location":\s*\[)\d+/, '$19999');
      assert.notEqual(moved, text);
      writeFileSync(path, moved);
      lines = [];
      assert.equal(await go('estimate', ...argv), 0);
      assert.match(out(), /instagram: saved 0 pages/);
      assert.match(out(), new RegExp(`Note: output/${name} cannot be read, or holds pages of another search`));
    });

    it('does not say every answer is saved when Ctrl-C comes during the last balance read after a page could not be saved', async () => {
      const path = checkpointPath(join(dir, 'output'), '', { platform: 'tiktok', location: undefined, followers: undefined, lastPosted: undefined });
      mkdirSync(`${path}.tmp`, { recursive: true });
      let balances = 0;
      const api = (sent: Sent) => {
        if (sent.url.endsWith('/user/info') && ++balances === 2) {
          process.emit('SIGINT');
        }
        return sent.url.endsWith('/report') ? { status: 504, body: { error: true } } : exampleApi(sent);
      };
      await withApi(api, async () => {
        assert.equal(await run({ argv: ['find', 'instagram', 'tiktok', '--creators', '1', '--pick', 'instagram:example_1,tiktok:example_1'], env: token, cwd: dir, print, waits: quick }), 130);
      });
      assert.equal(balances, 2);
      assert.match(out(), /Stopped: could not write to /);
      assert.equal(lines.at(-1), 'Stopped by Ctrl-C after the last call.');
      assert.doesNotMatch(out(), /Every answer is saved/);
    });

    it('keeps the failed-save advice when a second Ctrl-C comes during the last balance read', async () => {
      const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./sigint-twice.ts', import.meta.url)), dir], { stdio: ['ignore', 'pipe', 'pipe'] });
      let printed = '';
      child.stdout.on('data', (chunk: Buffer) => (printed += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (printed += chunk.toString()));
      const [code] = (await once(child, 'exit')) as [number | null];
      assert.equal(code, 130, printed);
      const second = printed.slice(printed.lastIndexOf('Stopped by Ctrl-C.'));
      assert.match(second, /Not every answer could be written to output\/creators-[0-9a-f]{8}\.jsonl\. Make the output folder writable again before the next run\./);
      assert.match(second, /The rest costs 2\.15 credits if no page comes back short/);
      assert.doesNotMatch(printed, /Every answer so far is in|Every answer is saved/);
    });
  });
});
