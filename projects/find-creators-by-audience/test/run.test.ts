import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MOCK_REFUSED, USAGE, UsageError } from '../src/args.js';
import { describeBrief } from '../src/audience.js';
import { countFileFor, countLockOf } from '../src/count-file.js';
import { followersFrom } from '../src/coverage.js';
import { untilInterrupted } from '../src/interrupt.js';
import { main } from '../src/main.js';
import { run } from '../src/run.js';
import { saveJson } from '../src/staged.js';


interface Sent {
  url: string;
  method: string | undefined;
  body: unknown;
}

/** An invented balance, as `GET /user/info` returns it. */
const accountInfo = (credits: number) => ({ error: false, user: {}, billing: { credits, rawRequests: 0 }, rateLimits: { discoveryRatelimit: 10, rawRatelimit: 10 } });

/**
 * Replaces `fetch` with `answer` for the length of `work`, and returns every request it saw. `GET /user/info` is
 * answered with `balances`, one per read, and is left out of the list: `accountReads` counts it.
 */
async function withApi(answer: (sent: Sent) => { status: number; body: unknown }, work: () => Promise<void>, balances: number[] = [1000]): Promise<Sent[]> {
  const requests: Sent[] = [];
  const realFetch = globalThis.fetch;
  accountReads = 0;
  globalThis.fetch = async (url, init) => {
    const sent = { url: String(url), method: init?.method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
    if (sent.url === 'https://api.modash.io/v1/user/info') {
      accountReads += 1;
      return new Response(JSON.stringify(accountInfo(balances.shift() ?? 1000)), { status: 200 });
    }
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

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** How many times the last `withApi` read the balance. */
let accountReads = 0;

const result = (n: number) => ({
  userId: String(n),
  profile: { username: `example_${n}`, url: `https://www.instagram.com/example_${n}/`, followers: n * 1000 },
  match: { audience: { genders: [{ code: 'FEMALE', weight: 0.7 }] } },
});

/** An API that knows one location, returns two results, and has a report for each. */
const exampleApi = ({ url }: Sent) => {
  if (url.includes('/locations?')) {
    return { status: 200, body: { error: false, locations: [{ id: 1001, name: 'United States', title: 'United States' }], total: 1 } };
  }
  if (url.endsWith('/search')) {
    return { status: 200, body: { error: false, total: 2, lookalikes: [result(1), result(2)], directs: [], isExactMatch: true } };
  }
  return { status: 200, body: { error: false, profile: { userId: '1', audience: { genders: [{ code: 'FEMALE', weight: 0.5 }], ages: [], geoCountries: [] } } } };
};

/**
 * A find for two pages of 15 invented creators, in a process of its own. Every request is answered here, so nothing
 * is sent. It prints the pages it asked for.
 */
const FIND_TWO_PAGES = `
import { run } from ${JSON.stringify(new URL('../src/run.ts', import.meta.url).href)};
const pages = [];
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/user/info')) {
    return new Response(JSON.stringify(${JSON.stringify(accountInfo(1000))}));
  }
  const { page } = JSON.parse(init.body);
  pages.push(page);
  const result = ${String(result)};
  return new Response(JSON.stringify({ error: false, total: 30, lookalikes: Array.from({ length: 15 }, (_, i) => result(page * 15 + i + 1)), directs: [] }));
};
const argv = ['find', 'instagram', '--gender', 'female=60', '--pages', '2', '--max-credits', '5'];
process.exitCode = await run({ argv, env: { MODASH_API_TOKEN: 'test-token' }, cwd: process.argv.at(-1), print: () => {} });
console.log(JSON.stringify(pages));
`;

/** Runs `other` once, just before this process creates the lock file at `lock`: after all a run does without the lock. */
async function justBeforeLock(lock: string, other: () => void, work: () => Promise<void>): Promise<void> {
  const real = fs.writeFileSync;
  let ran = false;
  fs.writeFileSync = (...args: Parameters<typeof real>) => {
    if (!ran && args[0] === lock) {
      ran = true;
      other();
    }
    real(...args);
  };
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    fs.writeFileSync = real;
    syncBuiltinESMExports();
  }
  assert.ok(ran, 'the run never took the lock');
}

/** A second argument fails the test, because console.log would write it to the terminal too. */
function onlyLine([line, ...rest]: string[]): string {
  assert.ok(line !== undefined);
  assert.deepEqual(rest, [], 'print takes one line');
  return line;
}

describe('command line', () => {
  let dir: string;
  let lines: string[];
  const print = (...args: string[]) => lines.push(onlyLine(args));
  const go = (...argv: string[]) => run({ argv, env: {}, cwd: dir, print });
  const live = (...argv: string[]) => run({ argv: [...argv, '--max-credits', '5'], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print });
  const out = () => lines.join('\n');
  /** The one results file the runs so far wrote, by its path from the working folder, such as output/mock/results-….jsonl. */
  const resultsPath = () => {
    const names = readdirSync(join(dir, 'output'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.jsonl'));
    assert.equal(names.length, 1);
    return join('output', names[0] ?? '');
  };
  const resultLines = () => readFileSync(join(dir, resultsPath()), 'utf8').trimEnd().split('\n');
  /** find, then reports for its top `n`, as a user runs the two commands. */
  const findThenReports = async (runner: (...argv: string[]) => Promise<number>, n: number, ...findArgv: string[]): Promise<number> => {
    const found = await runner('find', ...findArgv);
    return found === 0 ? runner('reports', resultsPath(), String(n)) : found;
  };
  const problems = (...expected: RegExp[]) => (error: unknown) => {
    assert.ok(error instanceof UsageError);
    for (const pattern of expected) {
      assert.match(error.message, pattern);
    }
    return true;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-cli-'));
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  for (const command of ['find', 'reports', 'coverage', 'reports after find', 'cached reports after settlement']) {
    it(`resumes ${command} after a complete temporary write without paying twice`, async () => {
      const find = ['find', 'instagram', '--gender', 'female=60'];
      if (command === 'cached reports after settlement') {
        await findThenReports(go, 1, 'instagram', '--gender', 'female=50');
        const seed = join(dir, resultsPath());
        rmSync(seed);
        rmSync(seed.replace('.jsonl', '.search.json'));
      }
      if (command === 'reports') {
        await go(...find);
      }
      const argv = command === 'reports' ? ['reports', resultsPath(), '1'] : command === 'coverage' ? ['coverage', 'instagram', '--followers', '1000-10000'] : find;
      const script = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { run } from ${JSON.stringify(new URL('../src/run.ts', import.meta.url).href)};
        const rename = fs.renameSync;
        fs.renameSync = (src, dest) => {
          if (dest.endsWith('.search.json') && JSON.parse(fs.readFileSync(src)).progress.nextPage === 1 &&
              (${command !== 'cached reports after settlement'} || !JSON.parse(fs.readFileSync(src)).pending) ||
              dest.includes('/reports/') || dest.includes('/count-') && dest.endsWith('.json')) {
            process.exit(99);
          }
          rename(src, dest);
        };
        syncBuiltinESMExports();
        await run({ argv: ${JSON.stringify(argv)}, cwd: ${JSON.stringify(dir)}, env: {}, print: () => {} });
      `;
      const stopped = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' });
      assert.equal(stopped.status, 99, stopped.stderr);
      lines = [];
      if (command === 'reports') {
        const cache = join(dir, 'output', 'mock', 'reports');
        const target = join(cache, (readdirSync(cache)[0] ?? '').replace(/\.tmp$/, ''));
        symlinkSync('absent', target);
        await assert.rejects(go(...argv), problems(/not a regular file/));
        assert.equal(readlinkSync(target), 'absent');
        rmSync(target);
        assert.equal(await go(...argv, '--max-credits', '0'), 0);
        assert.match(out(), /No purchases are needed/);
      } else if (command.includes('reports')) {
        const folder = join(dir, 'output', 'mock');
        const name = readdirSync(folder).find((file) => file.endsWith('.search.json')) ?? '';
        const path = join(folder, name.replace('.search.json', '.jsonl'));
        assert.equal(await go('reports', path, '1'), 0);
        assert.ok(existsSync(path));
        if (command.includes('cached')) {
          assert.match(out(), /No purchases are needed/);
        }
      } else {
        assert.equal(await go(...argv), 0);
        assert.match(out(), command === 'coverage' ? /only the second search/ : /no new search/);
      }
      assert.ok(!readdirSync(join(dir, 'output'), { recursive: true, encoding: 'utf8' }).some((file) => file.endsWith('.tmp')));
    });
  }

  for (const change of ['removed', 'changed']) {
    it(`does not publish a staged report when the results are ${change} before locking`, async () => {
      await go('find', 'instagram', '--gender', 'female=60');
      const path = join(dir, resultsPath());
      const initial = readFileSync(path, 'utf8');
      await go('reports', path, '1');
      writeFileSync(path, initial);
      const folder = join(dirname(path), 'reports');
      const report = join(folder, readdirSync(folder)[0] ?? '');
      renameSync(report, `${report}.tmp`);
      const staged = readFileSync(`${report}.tmp`, 'utf8');
      lines = [];
      const lock = join(dirname(path), 'run.lock');
      await justBeforeLock(lock, () => {
        if (change === 'removed') {
          rmSync(path);
        } else {
          const [first, ...others] = initial.split('\n');
          writeFileSync(path, [JSON.stringify({ ...JSON.parse(first ?? ''), username: 'replacement' }), ...others].join('\n'));
        }
      }, async () => {
        await assert.rejects(go('reports', path, '1', '--max-credits', '0'), problems(/The results changed/));
      });
      assert.equal(readFileSync(`${report}.tmp`, 'utf8'), staged);
      assert.ok(!existsSync(report));
      assert.ok(!existsSync(lock));
      assert.deepEqual(lines, []);
    });
  }

  it('rejects mock rows in live results or pending pages with identical filters before any request', async () => {
    const find = ['find', 'instagram', '--gender', 'female=60'];
    await go(...find);
    const mock = join(dir, resultsPath());
    const file = mock.replace('/mock/', '/');
    const side = file.replace('.jsonl', '.search.json');
    await withApi(exampleApi, async () => assert.equal(await live(...find), 0));
    const real = readFileSync(file, 'utf8');
    const metadata = JSON.parse(readFileSync(side, 'utf8'));
    const sent = await withApi(exampleApi, async () => {
      const reject = async () => {
        await assert.rejects(live('reports', file, '1'), problems(/different search/));
        await assert.rejects(live(...find), problems(/different search/));
      };
      writeFileSync(file, readFileSync(mock));
      await reject();
      await go('reports', mock, '1');
      writeFileSync(file, readFileSync(mock));
      await reject();
      const row = JSON.parse(readFileSync(mock, 'utf8').split('\n')[0] ?? '');
      writeFileSync(file, real);
      writeFileSync(side, JSON.stringify({ ...metadata, pending: [row] }));
      await reject();
      delete row.mock;
      writeFileSync(side, JSON.stringify(metadata));
      writeFileSync(file, JSON.stringify(row) + '\n');
      await reject();
    });
    assert.deepEqual(sent, []);
    assert.equal(accountReads, 0);
  });

  it('rechecks legacy reports with ambiguous place names without buying them again', async () => {
    await findThenReports(go, 1, 'instagram', '--gender', 'female=60');
    const file = join(dir, resultsPath());
    const side = file.replace('.jsonl', '.search.json');
    const search = JSON.parse(readFileSync(side, 'utf8'));
    const locations = ['Northland', 'Southland'].map((country, i) => ({
      name: 'Example Town', title: `Example Town, ${country}`, id: 401 + i, share: 0.5,
    }));
    search.brief = { platform: 'instagram', sortBy: 'location', locations };
    writeFileSync(side, JSON.stringify(search));
    const rows = resultLines().map((line) => {
      const row = JSON.parse(line);
      row.search = describeBrief(search.brief);
      row.matched.locations = locations.map(({ title }) => ({ title, kind: 'cities', share: 0.6 }));
      if (row.report) {
        row.report.locations = locations.map(({ title }) => ({ title, share: 0.8 }));
        row.review = [];
      }
      return row;
    });
    const initial = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
    writeFileSync(file, initial);
    const folder = join(dirname(file), 'reports');
    const raw = join(folder, readdirSync(folder)[0] ?? '');
    const cached = JSON.parse(readFileSync(raw, 'utf8'));
    const display = async () => {
      lines = [];
      assert.equal(await go('reports', file, '1', '--max-credits', '0'), 0);
      assert.equal(readFileSync(file, 'utf8'), initial);
    };
    cached.report.audience.geoCities = [{ name: 'Example Town', weight: 0.8 }];
    writeFileSync(raw, JSON.stringify(cached));
    await display();
    assert.match(out(), /Example Town, Northland -, Example Town, Southland -/);
    assert.match(out(), /1 creator to check by hand/);
    cached.report.audience.geoCities = locations.map(({ title }, i) => ({ name: title, weight: i === 0 ? 0.6 : 0.1 }));
    rmSync(raw);
    saveJson(raw, { userId: cached.userId, report: cached.report });
    renameSync(raw, `${raw}.tmp`);
    const staged = readFileSync(`${raw}.tmp`);
    await justBeforeLock(join(dirname(file), 'run.lock'), () => {
      writeFileSync(`${raw}.tmp`, 'partial');
    }, async () => {
      await assert.rejects(display(), problems(/saved report changed/));
    });
    assert.ok(!existsSync(raw));
    writeFileSync(`${raw}.tmp`, staged);
    await display();
    assert.ok(!existsSync(`${raw}.tmp`));
    assert.deepEqual(readFileSync(raw), staged);
    assert.match(out(), /Example Town, Northland 60%, Example Town, Southland 10%/);
    rmSync(raw);
    writeFileSync(`${raw}.tmp`, 'partial');
    await display();
    assert.match(out(), /1 creator to check by hand/);
    lines = [];
    assert.equal(await go('reports', file, '2', '--max-credits', '1'), 0);
    assert.match(out(), /Example Town, Northland -, Example Town, Southland -/);
    assert.match(out(), /Reports: 1 bought, 1 kept from an earlier run/);
    const pending = [{ ...rows[0], locationIds: [401, 402], report: null, followers: 42 }];
    writeFileSync(side, JSON.stringify({ ...search, pending }));
    lines = [];
    assert.equal(await go('reports', file, '1', '--max-credits', '0'), 0);
    assert.match(out(), /Example Town, Northland -, Example Town, Southland -/);
    const refreshed = JSON.parse(resultLines()[0] ?? '');
    assert.equal(refreshed.followers, 42);
    assert.equal(refreshed.locationIds, undefined);
    assert.equal(readFileSync(`${raw}.tmp`, 'utf8'), 'partial');
  });

  it('uses the inline report when its raw cache is partial and buys only the remaining report', async () => {
    await findThenReports(go, 1, 'instagram', '--gender', 'female=60');
    const file = resultsPath();
    const [first] = resultLines();
    const folder = join(dir, dirname(file), 'reports');
    const report = join(folder, readdirSync(folder)[0] ?? '');
    const partial = readFileSync(report, 'utf8').slice(0, 30);
    rmSync(report);
    writeFileSync(`${report}.tmp`, partial);
    lines = [];
    assert.equal(await go('reports', file, '2', '--max-credits', '1'), 0);
    assert.match(out(), /Reports: 1 bought, 1 kept from an earlier run/);
    assert.equal(resultLines()[0], first);
    assert.equal(readFileSync(`${report}.tmp`, 'utf8'), partial);
    assert.ok(!existsSync(report));
  });

  it('blocks another purchase across searches when a report save is incomplete or foreign', async () => {
    await go('find', 'instagram', '--gender', 'female=60');
    const first = join(dir, resultsPath());
    const initial = readFileSync(first, 'utf8');
    await go('reports', first, '1');
    const folder = join(dirname(first), 'reports');
    const report = join(folder, readdirSync(folder)[0] ?? '');
    const partial = readFileSync(report, 'utf8').slice(0, 30);
    rmSync(report);
    writeFileSync(first, initial);
    const tmp = `${report}.tmp`;
    writeFileSync(tmp, partial);
    await go('find', 'instagram', '--gender', 'female=59');
    const files = readdirSync(dirname(first)).filter((name) => name.endsWith('.jsonl'));
    assert.equal(files.length, 2);
    for (const file of files) {
      const path = join(dirname(first), file);
      const before = readFileSync(path, 'utf8');
      await assert.rejects(go('reports', path, '1'), problems(/may already have been charged/, /Move .*\.tmp aside/));
      assert.equal(readFileSync(path, 'utf8'), before);
      assert.equal(readFileSync(tmp, 'utf8'), partial);
    }
    writeFileSync(tmp, 'unrelated');
    await assert.rejects(go('reports', first, '1'), problems(/may already have been charged/));
    assert.equal(readFileSync(tmp, 'utf8'), 'unrelated');
    rmSync(tmp);
    symlinkSync('absent', tmp);
    await assert.rejects(go('reports', first, '1'), problems(/may already have been charged/));
    assert.equal(readlinkSync(tmp), 'absent');
  });

  it('validates results under the purchase lock before publishing staged progress', async () => {
    await go('find', 'instagram', '--gender', 'female=60');
    const path = join(dir, resultsPath());
    const search = path.replace('.jsonl', '.search.json');
    const initial = readFileSync(search, 'utf8');
    const { saveDigest, ...previous } = JSON.parse(initial);
    saveJson(search, { ...previous, saves: previous.saves + 1 });
    renameSync(search, `${search}.tmp`);
    writeFileSync(search, initial);
    const lock = join(dirname(path), 'run.lock');
    await justBeforeLock(lock, () => rmSync(path), async () => {
      await assert.rejects(go('reports', path, '1'), problems(/is not there/));
    });
    assert.equal(readFileSync(search, 'utf8'), initial);
    assert.ok(existsSync(`${search}.tmp`));
    assert.ok(!existsSync(lock));
  });

  it('shows the precise age range both when buying and when reading a saved report', async () => {
    const ages = [{ code: '18-24', weight: 0.1 }, { code: '25-34', weight: 0.19999999999999998 }];
    const sent = await withApi(
      (request) => request.url.endsWith('/report') ? { status: 200, body: { profile: { audience: { ages } } } } : exampleApi(request),
      async () => {
        assert.equal(await findThenReports(live, 1, 'instagram', '--age', '18-34=30'), 0);
        assert.match(out(), /aged 18-34 29\.999999999999998%/);
        lines = [];
        assert.equal(await go('reports', resultsPath(), '1', '--max-credits', '0'), 0);
        assert.match(out(), /aged 18-34 29\.999999999999998%/);
        assert.match(out(), /at 29\.999999999999998%, under the 30% asked/);
        assert.doesNotMatch(out(), /at 30%, under/);
      },
    );
    assert.equal(sent.filter(({ url }) => url.endsWith('/report')).length, 1);
  });

  it('ranks both result lists together before buying the top report and keeps ties stable', async () => {
    const lower = result(1);
    lower.match.audience.genders = [{ code: 'FEMALE', weight: 0.6 }];
    const sent = await withApi(
      (request) => request.url.endsWith('/search')
        ? { status: 200, body: { total: 3, directs: [lower], lookalikes: [result(2), result(3)] } }
        : exampleApi(request),
      async () => assert.equal(await findThenReports(live, 1, 'instagram', '--gender', 'female=50'), 0),
    );
    assert.deepEqual(resultLines().map((line) => JSON.parse(line).userId), ['2', '3', '1']);
    assert.match(sent.at(-1)?.url ?? '', /profile\/2\/report/);
  });

  it('keeps the original page order if a sort share is missing', async () => {
    const lower = result(1);
    lower.match.audience.genders = [{ code: 'FEMALE', weight: 0.6 }];
    await withApi(
      () => ({ status: 200, body: { total: 3, directs: [lower], lookalikes: [{ userId: '2' }, result(3)] } }),
      async () => assert.equal(await live('find', 'instagram', '--gender', 'female=50'), 0),
    );
    assert.deepEqual(resultLines().map((line) => JSON.parse(line).userId), ['1', '2', '3']);
  });

  it('collects independent missing values, invalid filters, environment and file problems', async () => {
    await assert.rejects(go('find', 'instagram', '--pages', '--gender', 'invalid', '--age', 'invalid'),
      problems(/--pages takes a value/, /--gender takes a value and a share/, /--age takes a value and a share/));
    await assert.rejects(go('reports', 'absent.jsonl', '--mock'),
      problems(/reports takes a results file and a number of reports/, /absent.jsonl is not there/, /Usage:/));
    await assert.rejects(run({ argv: ['reports', 'absent.jsonl', 'oops'], env: { MODASH_API_TOKEN: 'bad token' }, cwd: dir, print }),
      problems(/MODASH_API_TOKEN must/, /whole number of reports/, /absent.jsonl is not there/));
    assert.deepEqual(readdirSync(dir), []);
  });

  it('prints a shell-quoted location lookup on its own line and preserves explicit or default mock mode', async () => {
    const title = "O'X$ Town";
    for (const argv of [['find', 'instagram', '--location', `${title}=25`], ['coverage', 'instagram', '--creator-location', title, '--mock']]) {
      await assert.rejects(go(...argv), (error: unknown) => {
        assert.ok(error instanceof UsageError);
        const command = error.message.split('\n').find((line) => line.startsWith('npm run locations '));
        assert.equal(command, "npm run locations -- instagram --mock -- 'O'\\''X$'");
        return true;
      });
    }
    await withApi(() => ({ status: 200, body: { locations: [] } }), async () => {
      assert.equal(await live('find', 'instagram', '--location', 'Atlantis=25'), 1);
    });
    assert.match(out(), /^npm run locations -- instagram -- 'Atla'$/m);
  });

  it('prints a usable report command for budgets too large to print in plain digits', async () => {
    assert.equal(await go('find', 'instagram', '--gender', 'female=60', '--max-credits', '1000000000000000000000'), 0);
    const file = resultsPath();
    assert.ok(lines.includes(`npm run reports -- "${file}" 1 --mock --max-credits 1`));
    assert.equal(await go('reports', file, '1', '--mock', '--max-credits', '1'), 0);
  });

  it('offers an explicit mock report, a free saved read or an estimate within the original budget', async () => {
    assert.equal(await go('find', 'instagram', '--gender', 'female=60', '--max-credits', '0.15'), 0);
    assert.ok(lines.includes('npm run estimate -- --reports 1 --max-credits 0.15'));
    assert.doesNotMatch(out(), /npm run reports/);
    const file = resultsPath();
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    assert.ok(lines.includes(`npm run reports -- "${file}" 1 --mock --max-credits 10`));
    assert.equal(await go('reports', file, '1'), 0);
    lines = [];
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    assert.ok(lines.includes(`npm run reports -- "${file}" 1 --mock --max-credits 0`));
    assert.equal(await go('reports', file, '1', '--mock', '--max-credits', '0'), 0);
  });

  it('shows the same help for all commands with either help flag', async () => {
    const env = new Proxy({}, { get: () => { throw new Error('read the environment'); } });
    for (const command of ['find-example', 'find', 'reports', 'estimate', 'locations', 'coverage']) {
      for (const flag of ['-h', '--help']) {
        assert.equal(await run({ argv: [command, flag], cwd: dir, env, print }), 0);
        assert.equal(lines.at(-1), USAGE);
        assert.equal(await run({ argv: [command, 'instagram', '--max-credits', flag], cwd: dir, env, print }), 0);
        assert.equal(lines.at(-1), USAGE);
      }
    }
    assert.deepEqual(readdirSync(dir), []);
    assert.match(USAGE, /location, then gender, then age/);
    assert.match(USAGE, /npm run find -- instagram .*--mock --max-credits 2/);
  });

  it('find-example reproduces the sample output and the sample results', async () => {
    const sample = (name: string) => readFileSync(new URL(`../sample-output/${name}`, import.meta.url), 'utf8');
    assert.equal(await go('find-example'), 0);
    assert.equal(`${out()}\n`, sample('find-example.txt'));
    assert.match(resultsPath(), /^output\/example\/results-instagram-[0-9a-f]{8}\.jsonl$/);
    assert.equal(readFileSync(join(dir, resultsPath()), 'utf8'), sample('results.jsonl'));
  });

  it('find-example prints one call line per API call, each with its cost', async () => {
    await go('find-example');
    const calls = lines.filter((line) => line.startsWith('call  '));
    assert.deepEqual(
      calls.map((line) => line.replace(/ \{.*\}/, '')),
      [
        'call  GET /v1/instagram/locations?query=United+States&limit=1000  (free)',
        'call  GET /v1/user/info  (free)',
        'call  POST /v1/instagram/search  (0.05 credits)',
        'call  POST /v1/instagram/search  (0.07 credits)',
        'call  GET /v1/instagram/locations?query=United+States&limit=1000  (free)',
        'call  GET /v1/user/info  (free)',
        'call  POST /v1/instagram/search  (0.03 credits)',
        'call  GET /v1/user/info  (free)',
        'call  GET /v1/instagram/profile/1000000001/report  (1 credit)',
        'call  GET /v1/instagram/profile/1000000002/report  (1 credit)',
      ],
    );
    assert.match(lines.at(-1) ?? '', /A run with a token costs 2 credits for this\.$/);
  });

  it('coverage counts a market in mock mode, and says what the run costs with a token', async () => {
    assert.equal(await go('coverage', 'instagram', '--creator-location', 'United States', '--followers', '10000-500000'), 0);
    assert.match(lines[0] ?? '', /MODASH_API_TOKEN is not set, so this is mock mode/);
    assert.match(out(), /Market: instagram, creators in United States, 10,000 to 500,000 followers\./);
    assert.match(out(), /Creators with audience data: +5\nAll creators: +7\nWithout audience data: +2 {3}\(28\.57% of all creators\)/);
    assert.equal(lines.at(-1), 'This was mock mode, because no token is set: the answers came from the invented creators, and nothing was spent. A run with a token costs 0.12 credits for this.');
    // A done count leaves no count file and no lock behind, so the next count asks both totals afresh.
    assert.deepEqual(readdirSync(join(dir, 'output', 'mock')), []);
  });

  it('coverage sends two searches that differ only in hasAudienceData, and prints the credits', async () => {
    const totals = [900, 1000];
    const requests = await withApi(
      (sent) => (sent.url.includes('/locations?') ? exampleApi(sent) : { status: 200, body: { error: false, total: totals.shift(), lookalikes: [result(1)], directs: [] } }),
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--creator-location', 'United States', '--followers', '10000+'), 0);
      },
    );
    assert.deepEqual(
      requests.slice(1).map(({ body }) => body),
      [true, false].map((hasAudienceData) => ({
        page: 0,
        sort: { field: 'followers', direction: 'desc' },
        filter: { influencer: { location: [1001], followers: { min: 10_000 }, hasAudienceData } },
      })),
    );
    assert.match(out(), /Live mode\. This run makes 2 searches/);
    assert.match(out(), /Without audience data: +100 {3}\(10% of all creators\)/);
    assert.equal(lines.at(-1), 'Credits this run: 0.02.');
  });

  it('coverage gives no share when the two totals disagree, and stops on a failed search', async () => {
    const totals = [1000, 900];
    await withApi(
      () => ({ status: 200, body: { error: false, total: totals.shift(), lookalikes: [], directs: [] } }),
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 1);
      },
    );
    assert.doesNotMatch(out(), /Without audience data:/);
    assert.match(out(), /A new count pays for both searches again/);
    assert.match(out(), /The two totals disagree, so the tool gives no share\./);
    lines = [];
    await withApi(
      () => ({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'bad token' } }),
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 1);
      },
    );
    assert.match(out(), /Stopped: tiktok\/search: HTTP 401 api_token_invalid/);
    assert.match(out(), /Once the problem above is fixed, use the command below to continue/);
    assert.equal(lines.at(-1), 'Credits this run: 0.');
  });

  it('coverage lists every problem with its options before any call', async () => {
    await assert.rejects(
      go('coverage', 'tiktok', '--followers', '12000-90000', '--gender', 'female=60', '--max-credits', '0.2'),
      problems(/--followers takes whole thousands/, /coverage does not take --gender\./, /--max-credits must be 0\.3 or more, got 0\.2\./),
    );
    await assert.rejects(go('coverage', 'tiktok'), problems(/Give at least one of --creator-location and --followers\./));
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60', '--followers', '10000+'), problems(/find does not take --followers\./));
    await assert.rejects(go('coverage', 'instagram', '--creator-location', 'united'), problems(/Give --creator-location one of these titles in full\./));
  });

  it('coverage says the totals disagree when the total of all creators is the smaller one, also when it is 0', async () => {
    const totals = [5, 0];
    await withApi(
      () => ({ status: 200, body: { error: false, total: totals.shift(), lookalikes: [], directs: [] } }),
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 1);
      },
    );
    assert.doesNotMatch(out(), /Without audience data:/);
    assert.match(out(), /A new count pays for both searches again/);
    assert.match(out(), /The two totals disagree/);
    assert.doesNotMatch(out(), /returned no creators/);
    lines = [];
    await withApi(
      () => ({ status: 200, body: { error: false, total: 0, lookalikes: [], directs: [] } }),
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 0);
      },
    );
    assert.match(out(), /The search returned no creators for this market\./);
  });

  it('find-example runs on its fixed settings, whatever budget the environment or .env sets', async () => {
    const sample = readFileSync(new URL('../sample-output/find-example.txt', import.meta.url), 'utf8');
    for (const MODASH_CREDIT_BUDGET of ['0.2', '1', 'abc']) {
      lines = [];
      assert.equal(await run({ argv: ['find-example'], env: { MODASH_CREDIT_BUDGET }, cwd: dir, print }), 0);
      assert.equal(`${out()}\n`, sample);
    }
  });

  it('refuses an option given twice when it takes one value, with every other problem in the same list', async () => {
    await assert.rejects(
      go('find', 'instagram', '--gender', 'female=60', '--gender', 'male=40', '--max-credits', '1', '--max-credits', '100', '--pages', '0'),
      problems(/--gender is given more than once\. It takes one value\./, /--max-credits is given more than once/, /--pages must be a whole number from 1 to 666, got "0"/),
    );
    await assert.rejects(go('find', 'instagram', '--age', '18-24=30', '--age', '25-34=30'), problems(/--age is given more than once/));
    assert.equal(await go('find', 'instagram', '--location', 'United States=25', '--location', 'United Kingdom=25'), 0);
  });

  it('takes numbers typed in plain digits only', async () => {
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60', '--max-credits', '0x10'), problems(/--max-credits must be a number of 0\.15 or more.*got "0x10"/));
    await assert.rejects(go('estimate', '--reports', ''), problems(/--reports must be a whole number, 1 or more, got ""/));
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60', '--pages', '1e1'), problems(/--pages must be a whole number/));
    await assert.rejects(
      run({ argv: ['find', 'instagram', '--gender', 'female=60'], env: { MODASH_CREDIT_BUDGET: '0x10' }, cwd: dir, print }),
      problems(/MODASH_CREDIT_BUDGET must be a number of 0\.15 or more, such as 10, got "[^"]+"\. Fix it, or give --max-credits\./),
    );
  });

  it('does not start, and pays for nothing, when it cannot write to the output folder', async () => {
    writeFileSync(join(dir, 'output'), 'a file where the folder should be');
    const requests = await withApi(exampleApi, async () => {
      await assert.rejects(live('find', 'instagram', '--gender', 'female=60'), problems(/the tool cannot write its results to output\/\. Nothing was spent\./));
    });
    assert.deepEqual(requests, []);
  });

  it('keeps the option terminator when a preceding option has no value', async () => {
    for (const flag of ['--help', '-h', '-xh']) {
      for (const prefix of [['find', 'instagram', '--location', '--'], ['find', '--gender', '--', '--pages']]) {
        const argv = [...prefix, flag];
        const errors: string[] = [];
        const code = await main({ argv, runCommand: () => go(...argv), printError: (message) => errors.push(message) });
        assert.equal(code, 2, argv.join(' '));
        assert.match(errors.join('\n'), /--(location|gender) takes a value/);
        assert.ok(errors[0]?.includes(`"${flag}"`));
        assert.doesNotMatch(errors.join('\n'), /Usage:|Unknown option/);
        assert.deepEqual(lines, []);
      }
    }
    assert.ok(!existsSync(join(dir, 'output')));
    assert.equal(await go('find', 'instagram', '--location', '--help'), 0);
    assert.deepEqual(lines, [USAGE]);
  });

  it('treats help flags after the option terminator as location text', async () => {
    for (const text of ['-h', '--help', '-xh']) {
      assert.equal(await go('locations', 'instagram', '--', text), 0);
      assert.ok(lines.at(-1)?.includes(`returned nothing for "${text}"`));
    }
    assert.equal(await go('find', '-xh'), 0);
    assert.equal(lines.at(-1), USAGE);
  });

  it('refuses dangling output and lock links before any request and leaves them intact', async () => {
    const folder = join(dir, 'output');
    const missing = join(dir, 'missing');
    const requests = await withApi(exampleApi, async () => {
      symlinkSync(missing, folder);
      await assert.rejects(live('find', 'instagram', '--location', 'United States=25'), UsageError);
      await assert.rejects(live('coverage', 'instagram', '--creator-location', 'United States'), UsageError);
      assert.equal(readlinkSync(folder), missing);
      rmSync(folder);
      mkdirSync(folder);
      for (const name of ['run.lock', 'run.lock.takeover']) {
        const lock = join(folder, name);
        symlinkSync(missing, lock);
        await assert.rejects(live('find', 'instagram', '--location', 'United States=25'), problems(/run.lock.*is there/));
        assert.equal(readlinkSync(lock), missing);
        assert.deepEqual(readdirSync(folder), [name]);
        rmSync(lock);
      }
    });
    assert.deepEqual(requests, []);
    assert.equal(accountReads, 0);
    assert.ok(!existsSync(missing));
  });

  it('allows an output link to a writable directory', async () => {
    const target = join(dir, 'saved');
    mkdirSync(target);
    symlinkSync(target, join(dir, 'output'));
    assert.equal(await go('find', 'instagram', '--location', 'United States=25'), 0);
    assert.ok(readdirSync(join(target, 'mock')).some((name) => name.endsWith('.jsonl')));
  });

  it('refuses a competing coverage lock after the free lookup as a usage error', async () => {
    const folder = join(dir, 'output');
    mkdirSync(folder);
    const file = countFileFor(folder, { platform: 'instagram', location: { id: 1001, title: 'United States' }, followers: undefined });
    writeFileSync(countLockOf(file), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const sent = await withApi(exampleApi, async () => {
      await assert.rejects(live('coverage', 'instagram', '--creator-location', 'United States'), problems(/lock is there/));
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.method, 'GET');
    assert.equal(accountReads, 0);
  });

  it('stops at an explicit invalid token on the initial balance check', async () => {
    const real = globalThis.fetch;
    const paths: string[] = [];
    globalThis.fetch = async (url) => {
      paths.push(new URL(String(url)).pathname);
      return Response.json({ error: true, code: 'api_token_invalid' }, { status: 401 });
    };
    try {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 1);
      assert.match(out(), /api_token_invalid/);
      assert.deepEqual(paths, ['/v1/user/info']);
      assert.ok(!existsSync(join(dir, 'output', 'run.lock')));
    } finally {
      globalThis.fetch = real;
    }
  });

  it('refuses a blocked output folder or an existing find lock before a free location lookup', async () => {
    const folder = join(dir, 'output');
    const lock = join(folder, 'run.lock');
    const blocked = async () => {
      await assert.rejects(live('find', 'instagram', '--location', 'United States=25'), UsageError);
      await assert.rejects(live('coverage', 'instagram', '--creator-location', 'United States'), UsageError);
    };
    const requests = await withApi(exampleApi, async () => {
      writeFileSync(folder, 'blocked');
      await blocked();
      assert.equal(readFileSync(folder, 'utf8'), 'blocked');
      rmSync(folder);
      mkdirSync(folder, { mode: 0o500 });
      try {
        await blocked();
        assert.deepEqual(readdirSync(folder), []);
      } finally {
        chmodSync(folder, 0o700);
      }
      for (const text of ['', JSON.stringify({ pid: process.pid, startedAt: '2026-01-01' })]) {
        writeFileSync(lock, text);
        await assert.rejects(live('find', 'instagram', '--location', 'United States=25'), problems(/run.lock is there/));
        assert.equal(readFileSync(lock, 'utf8'), text);
        assert.deepEqual(readdirSync(folder), ['run.lock']);
      }
    });
    assert.deepEqual(requests, []);
    assert.equal(accountReads, 0);
  });

  it('ends a mock run that stops early by saying it was mock mode', async () => {
    await assert.rejects(
      go('find', 'instagram', '--location', 'Atlantis=20'),
      problems(/no location titled "Atlantis"/, new RegExp(`\\n${escape(MOCK_REFUSED)}$`)),
    );
    assert.equal(await findThenReports((...argv) => go(...argv, '--max-credits', '1.5'), 2, 'instagram', '--gender', 'female=60'), 1);
    assert.match(lines.at(-1) ?? '', /^Mock mode: the answers came from the invented creators, and nothing was spent\. A run with a token costs 1 credit for this\./);
    lines = [];
    assert.equal(await go('coverage', 'instagram', '--followers', '10000+', '--max-credits', '0.3'), 0);
  });

  it('ends every mock run that does not start with one line that says it cost nothing, also when the arguments are refused', async () => {
    const refused = [
      ['find', 'nonsense', '--gender', 'female=60', '--mock'],
      ['find', '--mock'],
      ['find', 'instagram'],
      ['coverage', 'Myspace', '--mock'],
      ['reports', '--mock'],
      ['find-example', 'tiktok'],
      ['find-example', '--reports', '3'],
      ['find-exampel', '--mock'],
    ];
    for (const argv of refused) {
      await assert.rejects(go(...argv), (error: unknown) => {
        assert.ok(error instanceof UsageError, argv.join(' '));
        assert.equal(error.message.split(MOCK_REFUSED).length, 2, `${argv.join(' ')}: ${error.message}`);
        // The line comes last, after the usage when the usage is printed.
        assert.ok(error.message.endsWith(`\n${MOCK_REFUSED}`), `${argv.join(' ')}: ${error.message}`);
        assert.doesNotMatch(error.message, /same problem/);
        return true;
      });
    }
    for (const argv of [['find', '--mock'], ['find-example', 'tiktok'], ['find-exampel', '--mock']]) {
      await assert.rejects(go(...argv), (error: unknown) => error instanceof UsageError && error.message.endsWith(`${USAGE}\n${MOCK_REFUSED}`));
    }
    // No mock line on an unknown command without --mock, on a run with a token, or on estimate, which sends nothing in any mode.
    await assert.rejects(go('find-exampel'), (error: unknown) => error instanceof UsageError && error.message.endsWith(USAGE));
    for (const argv of [['find', 'nonsense', '--gender', 'female=60'], ['estimate', '--pages', '0']]) {
      await assert.rejects(run({ argv, env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print }), (error: unknown) => error instanceof UsageError && !error.message.includes('Mock mode'));
    }
  });

  it('refuses the results of a run with a token in mock mode without saying a run with a token would refuse them', async () => {
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0);
    });
    await assert.rejects(go('reports', resultsPath(), '1', '--mock'), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /holds real creators, and this is mock mode/);
      assert.ok(error.message.endsWith(`\n${MOCK_REFUSED}`));
      return true;
    });
  });

  it('says so when it stops reading pages because every result on a page was a repeat', async () => {
    const fullPage = { error: false, total: 9999, lookalikes: Array.from({ length: 15 }, (_, i) => result(i + 1)), directs: [] };
    const requests = await withApi(
      () => ({ status: 200, body: fullPage }),
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60', '--pages', '20'), 0);
      },
    );
    assert.equal(requests.length, 2);
    assert.match(out(), /15 results repeated a creator already returned and were left out\./);
    assert.match(out(), /Stopped reading pages: every result on page 2 repeated a creator already returned, so the pages after it were not read or paid for\./);
  });

  it('find-example takes no arguments and no options, and needs no token', async () => {
    await assert.rejects(go('find-example', 'tiktok'), /find-example takes no arguments and no options/);
    await assert.rejects(go('find-example', '--reports', '3'), /find-example takes no arguments and no options/);
    assert.equal(await run({ argv: ['find-example'], env: {}, cwd: dir, print }), 0);
  });

  it('runs in mock mode when no token is set, and says so on the first line and the last', async () => {
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    assert.equal(
      lines[0],
      'MODASH_API_TOKEN is not set, so this is mock mode: the answers come from the invented creators in fixtures/, and nothing is sent. To search real creators, set a token from https://marketer.modash.io/developer.',
    );
    assert.equal(lines.at(-1), `Results in ${resultsPath()}. This was mock mode, because no token is set: the answers came from the invented creators, and nothing was spent. A run with a token costs 0.05 credits for this.`);
    assert.doesNotMatch(out(), /^call /m);
    assert.match(resultsPath(), /^output\/mock\//);
    assert.equal(existsSync(join(dir, 'output', 'mock', 'reports')), false);
  });

  it('--mock keeps a run with a token off the network', async () => {
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await run({ argv: ['find', 'tiktok', '--mock', '--gender', 'female=60'], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print }), 0);
    });
    assert.equal(requests.length, 0);
    assert.ok(lines[0]?.startsWith('Mock mode: '));
    assert.match(lines.at(-1) ?? '', /This was mock mode: the answers came from the invented creators, and nothing was spent/);
  });

  it('reads no MODASH_MOCK variable: --mock is the only switch', async () => {
    assert.equal(await run({ argv: ['find', 'instagram', '--gender', 'female=60'], env: { MODASH_MOCK: 'false' }, cwd: dir, print }), 0);
    assert.match(lines[0] ?? '', /^MODASH_API_TOKEN is not set, so this is mock mode/);
    lines = [];
    const requests = await withApi(exampleApi, async () => {
      await run({ argv: ['find', 'tiktok', '--gender', 'female=60'], env: { MODASH_API_TOKEN: 'test-token', MODASH_MOCK: 'true' }, cwd: dir, print });
    });
    assert.ok(requests.length > 0);
  });

  it('treats an empty token, or one an editor left unexpanded, as no token', async () => {
    for (const token of ['', '  ', '${MODASH_API_TOKEN}']) {
      lines = [];
      assert.equal(await run({ argv: ['find', 'instagram', '--gender', 'female=60'], env: { MODASH_API_TOKEN: token }, cwd: dir, print }), 0);
      assert.match(lines[0] ?? '', /so this is mock mode/);
    }
  });

  it('refuses a token with a line break inside, without printing it, and does not call it "not set"', async () => {
    for (const MODASH_API_TOKEN of ['secret-part\nrest', 'secret-part rest']) {
      lines = [];
      const withToken = run({ argv: ['find', 'instagram', '--gender', 'female=60'], env: { MODASH_API_TOKEN }, cwd: dir, print });
      await assert.rejects(withToken, (error: unknown) => error instanceof UsageError && /MODASH_API_TOKEN must be one line/.test(error.message) && !/secret-part|mock mode/i.test(error.message));
      assert.doesNotMatch(out(), /not set|mock mode|secret-part/i);
    }
  });

  it('reads only the settings a command uses: --mock reads no token, and --max-credits or locations read no MODASH_CREDIT_BUDGET', async () => {
    const env = { MODASH_API_TOKEN: 'secret-part\nrest', MODASH_CREDIT_BUDGET: 'lots' };
    assert.equal(await run({ argv: ['find', 'instagram', '--mock', '--gender', 'female=60', '--max-credits', '1'], env, cwd: dir, print }), 0);
    assert.equal(await run({ argv: ['locations', 'instagram', 'united', '--mock'], env, cwd: dir, print }), 0);
    await assert.rejects(run({ argv: ['find', 'instagram', '--mock', '--gender', 'female=60'], env, cwd: dir, print }), problems(/MODASH_CREDIT_BUDGET must be a number/));
  });

  it('lists every problem at once, before anything is sent or written', async () => {
    const requests = await withApi(exampleApi, async () => {
      await assert.rejects(
        live('find', 'tiktok', '--location', 'United States', '--gender', 'women=60', '--age', '18-30=20', '--credibility', '0.6', '--sort', 'views', '--pages', '0', '--reports', 'two'),
        problems(
          /The run did not start:/,
          /--location takes a value and a share, such as "United States=25", got "United States"\./,
          /--gender takes female or male, got "women"\./,
          /--age takes one of .*, got "18-30"\./,
          /--credibility takes a share as a percentage from 1 to 100, such as 60 for 60%, got "0\.6"\./,
          /--sort takes location, gender, age, got "views"\./,
          /--pages must be a whole number from 1 to 666, got "0"\./,
          /find does not take --reports\. find writes the results file, then "npm run reports -- <results file> <n>" buys the reports\./,
        ),
      );
    });
    assert.equal(requests.length, 0);
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('refuses credibility off Instagram, where the search has no such filter', async () => {
    for (const platform of ['tiktok', 'youtube']) {
      await assert.rejects(go('find', platform, '--gender', 'female=60', '--credibility', '75'), problems(new RegExp(`--credibility works on instagram only: the ${platform} search has no credibility filter\\.`)));
    }
    assert.equal(await go('find', 'instagram', '--gender', 'female=60', '--credibility', '75'), 0);
  });

  it('refuses a sort with no filter behind it, more reports than results, and the same location twice', async () => {
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60', '--sort', 'age'), problems(/--sort age needs --age/));
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    await assert.rejects(go('reports', resultsPath(), '16'), problems(/output\/mock\/results-instagram-[0-9a-f]{8}\.jsonl holds 5 creators, so reports can buy at most 5, got 16\./));
    await assert.rejects(go('find', 'instagram', '--location', 'Germany=20', '--location', 'germany=30'), problems(/The same --location is given twice\./));
    await assert.rejects(go('find', 'instagram', '--credibility', '75'), problems(/Give at least one of --location, --gender and --age\./));
  });

  it('refuses a budget that cannot cover one page of results, from the option or the environment', async () => {
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60', '--max-credits', '0.1'), problems(/--max-credits must be a number of 0\.15 or more, the hold of one page of results, got "0\.1"\./));
    await assert.rejects(run({ argv: ['find', 'instagram', '--gender', 'female=60'], env: { MODASH_CREDIT_BUDGET: 'lots' }, cwd: dir, print }), problems(/MODASH_CREDIT_BUDGET must be a number of 0\.15 or more, such as 10, got "[^"]+"\. Fix it, or give --max-credits\./));
  });

  it('needs a platform, and names the three', async () => {
    await assert.rejects(go('find', '--gender', 'female=60'), problems(/find takes a platform, got nothing\./, /Usage:/));
    await assert.rejects(go('find', 'twitch', '--gender', 'female=60'), problems(/"twitch" is not a platform\. Use instagram, tiktok, youtube\./));
    await assert.rejects(go('locations', 'instagram'), problems(/locations takes a platform and the text to look up, got "instagram"\./));
    await assert.rejects(go('locations', 'instagram', 'united', '--reports', '2'), problems(/locations does not take --reports\./));
  });

  it('stops before any paid call when a location is not in the dictionary, and names every one that is not', async () => {
    const requests = await withApi(
      ({ url }) => ({ status: 200, body: { error: false, locations: url.includes('query=Germany') ? [{ id: 1003, name: 'Germany', title: 'Germany' }] : [] } }),
      async () => {
        assert.equal(await live('find', 'instagram', '--location', 'Germany=20', '--location', 'Atlantis=20', '--location', 'Mu=20'), 1);
        assert.match(out(), /no location titled "Atlantis"/);
        assert.match(out(), /no location titled "Mu"/);
      },
    );
    assert.deepEqual(requests.map((r) => r.method), ['GET', 'GET', 'GET']);
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('with a token: looks up the location, searches, buys the reports asked for, and says what it spent', async () => {
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await findThenReports(live, 1, 'instagram', '--location', 'united states=25', '--gender', 'female=60', '--sort', 'gender'), 0);
    });
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      ['GET https://api.modash.io/v1/instagram/locations?query=united+states&limit=1000', 'POST https://api.modash.io/v1/instagram/search', 'GET https://api.modash.io/v1/instagram/profile/1/report'],
    );
    assert.deepEqual(requests[1]?.body, {
      page: 0,
      sort: { field: 'audienceGender', direction: 'desc' },
      filter: { audience: { location: [{ id: 1001, weight: 0.25 }], gender: { id: 'FEMALE', weight: 0.6 } } },
    });
    assert.doesNotMatch(out(), /mock mode/i);
    assert.match(out(), /check by hand: the report puts the female share at 50%, under the 60% asked/);
    assert.match(out(), /check by hand: the report gives no figure for the share in United States/);
    assert.ok(lines.includes(`npm run reports -- "${resultsPath()}" 1 --max-credits 5`));
    assert.equal(lines.at(-1), `Results in ${resultsPath()}. Credits this run: 1.`);
    assert.match(resultsPath(), /^output\/results-instagram-[0-9a-f]{8}\.jsonl$/);
    assert.equal(resultLines().length, 2);
  });

  it('a rerun of a search read to its end sends nothing, and a rerun of reports does not buy a report again', async () => {
    await withApi(exampleApi, async () => {
      await findThenReports(live, 1, 'instagram', '--gender', 'female=60');
    });
    lines = [];
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await findThenReports(live, 1, 'instagram', '--gender', 'female=60'), 0);
    });
    assert.deepEqual(requests, []);
    assert.match(out(), /An earlier run read this search to the end of its results, so there is no page left to read and no new search is sent\. To search again from the first page, delete output\/results-instagram-[0-9a-f]{8}\.jsonl and output\/results-instagram-[0-9a-f]{8}\.search\.json\./);
    assert.ok(lines.includes(`npm run reports -- "${resultsPath()}" 1 --max-credits 0`));
    assert.match(out(), /report @example_1 \(bought by an earlier run, so free now\)/);
    assert.match(out(), /No purchases are needed/);
    assert.equal(accountReads, 0);
    assert.equal(lines.at(-1), `Results in ${resultsPath()}. Credits this run: 0.`);
    assert.equal(resultLines().length, 2);
    assert.match(resultLines()[0] ?? '', /"report":\{/);
  });

  it('stops before the report the budget cannot cover, keeps the reports bought, and exits 1', async () => {
    const withBudget = (...argv: string[]) => run({ argv: [...argv, '--max-credits', '1.5'], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print });
    const requests = await withApi(exampleApi, async () => {
      assert.equal(await findThenReports(withBudget, 2, 'instagram', '--gender', 'female=60'), 1);
    });
    assert.equal(requests.length, 2);
    assert.match(out(), /at most 2 credits\. Its budget is 1\.5 credits\. The run stops before the call that would go over\./);
    assert.match(out(), /Stopped: the next call could take this run over its budget of 1\.5 credits \(spent or held 1\)/);
    assert.match(out(), /Live mode\. This run buys up to 2 reports/);
    assert.match(out(), /Every result answered so far is in output\/results-instagram-[0-9a-f]{8}\.jsonl\.\nA new run.*\nnpm run reports .*\nCredits this run: 1\.$/);
    assert.match(out(), /Use the command below with the same budget/);
  });

  it('keeps the original filters, pages and implicit mock mode in an interrupted find command', async () => {
    const argv = ['find', 'instagram', '--gender', 'female=50', '--location', 'United States=25', '--age', '18-34=20', '--sort', 'gender', '--pages', '2'];
    const env = { MODASH_CREDIT_BUDGET: '0.15' };
    const stopAfterPage = (line: string) => {
      print(line);
      if (line.startsWith('The API counts')) {
        process.emit('SIGINT');
      }
    };
    assert.equal(await run({ argv, env, cwd: dir, print: stopAfterPage }), 130);
    assert.ok(lines.includes("npm run find -- 'instagram' --gender 'female=50' --location 'United States=25' --age '18-34=20' --sort 'gender' --pages '2' --mock --max-credits 0.15"));
    const sent = await withApi(exampleApi, async () => {
      assert.equal(await run({ argv: [...argv, '--mock', '--max-credits', '0.15'], env: { MODASH_API_TOKEN: 'offline-stub' }, cwd: dir, print }), 0);
    });
    assert.deepEqual(sent, []);
    assert.equal(accountReads, 0);
  });

  it('quotes an apostrophe in a reports path and keeps the count and implicit mock budget', async () => {
    await go('find', 'instagram', '--gender', 'female=60');
    const original = join(dir, resultsPath());
    const file = "output/mock/creator's file.jsonl";
    const path = join(dir, file);
    renameSync(original, path);
    renameSync(original.replace('.jsonl', '.search.json'), path.replace('.jsonl', '.search.json'));
    assert.equal(await go('reports', file, '2', '--max-credits', '1'), 1);
    assert.ok(lines.includes("npm run reports -- 'output/mock/creator'\\''s file.jsonl' '2' --mock --max-credits 1"));
  });

  it('a mock run the budget stops says nothing was spent, and carries on from its results file as a run with a token does', async () => {
    const withBudget = (...argv: string[]) => go(...argv, '--max-credits', '1.5');
    assert.equal(await findThenReports(withBudget, 2, 'instagram', '--gender', 'female=60'), 1);
    assert.equal(
      lines.at(-1),
      'Mock mode: the answers came from the invented creators, and nothing was spent. A run with a token costs 1 credit for this.',
    );
    assert.ok(lines.includes(`Every result answered so far is in ${resultsPath()}.`));
    assert.doesNotMatch(out(), /Run the same command again/);
    assert.ok(lines.includes('The command below stays in mock mode and spends nothing.'));
    assert.match(lines.at(-2) ?? '', /^npm run reports .*--mock --max-credits 1\.5$/);
    assert.doesNotMatch(out(), /Credits this run/);
    assert.match(out(), /Use the command below with the same budget/);
    lines = [];
    assert.equal(await go('reports', resultsPath(), '2'), 0);
    assert.deepEqual(lines.filter((line) => line.startsWith('report @')).map((line) => line.split('\n')[0]), ['report @example_dancer (bought by an earlier run, so free now)', 'report @example_runner']);
    assert.match(out(), /Reports: 1 bought, 1 kept from an earlier run\./);
    // A report kept from the earlier run is free with a token too, so only the one bought is in the cost.
    assert.match(lines.at(-1) ?? '', /A run with a token costs 1 credit for this\.$/);
    lines = [];
    assert.equal(await go('reports', resultsPath(), '2'), 0);
    assert.match(lines.at(-1) ?? '', /A run with a token costs 0 credits for this\.$/);
  });

  it('stops when the API refuses the token, without printing it', async () => {
    await withApi(
      () => ({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'Invalid token' } }),
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 1);
      },
    );
    assert.match(out(), /Stopped: instagram\/search: HTTP 401 api_token_invalid/);
    assert.match(out(), /Once the problem above is fixed, use the command below to continue\./);
    assert.doesNotMatch(out(), /Run the same command again|test-token/);
  });

  it('checks local problems before location lookups and exits 1 on a refused lookup', async () => {
    const requests = await withApi(
      () => ({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'Invalid token' } }),
      async () => {
        await assert.rejects(live('find', 'instagram', '--location', 'Germany=20', '--pages', '0'), problems(/--pages/));
        await assert.rejects(live('coverage', 'instagram', '--creator-location', 'Germany', '--followers', 'lots'), problems(/--followers/));
        assert.equal(await live('find', 'instagram', '--location', 'Germany=20'), 1);
        assert.equal(await run({ argv: ['locations', 'instagram', 'ger'], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print }), 1);
      },
    );
    assert.equal(requests.length, 2);
    assert.match(out(), /Stopped: instagram\/locations: HTTP 401 api_token_invalid/);
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('says to run again when a free lookup got no answer', async () => {
    await withApi(
      () => ({ status: 503, body: { error: true, code: 'retry_later', message: 'Retry later' } }),
      async () => {
        assert.equal(await live('coverage', 'instagram', '--creator-location', 'Germany'), 1);
        assert.match(out(), /HTTP 503 retry_later/);
        assert.match(out(), /The lookup is free. Use the command below to retry it/);
      },
    );
  });

  for (const interrupted of [false, true]) {
    it(`suppresses an earlier retry suggestion after an unreadable paid report${interrupted ? ' during Ctrl-C' : ''}`, async () => {
      await withApi(exampleApi, async () => assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0));
      lines = [];
      const sent = await withApi(({ url }) => {
        if (url.endsWith('/1/report')) {
          return { status: 503, body: { error: true, code: 'retry_later', message: 'Retry later' } };
        }
        if (interrupted) {
          process.emit('SIGINT');
        }
        return { status: 200, body: { error: false } };
      }, async () => assert.equal(await live('reports', resultsPath(), '2'), interrupted ? 130 : 1));
      assert.equal(sent.length, 2);
      assert.match(out(), /HTTP 503 retry_later/);
      assert.match(out(), /unexpected_response/);
      assert.match(out(), /up to 1 more for calls that got no clear answer/);
      assert.doesNotMatch(out(), /command below|npm run reports|A new run with a token/i);
    });
  }

  it('exits 1 and says to run again when a report fails', async () => {
    await withApi(
      (sent) => (sent.url.endsWith('/report') ? { status: 503, body: { error: true, code: 'retry_later', message: 'Retry later' } } : exampleApi(sent)),
      async () => {
        assert.equal(await findThenReports(live, 1, 'instagram', '--gender', 'female=60'), 1);
      },
    );
    assert.ok(lines.includes(`npm run reports -- '${resultsPath()}' '1' --max-credits 5`));
    assert.match(out(), /1 report got no answer, a server error or "retry later"\. Use the command below to ask for it\.\n {2}error: @example_1: instagram\/profile\/1\/report: HTTP 503 retry_later/);
    assert.ok(lines.includes(`Every result answered so far is in ${resultsPath()}.`));
    assert.equal(lines.at(-1), 'Credits this run: 0.');
  });

  it('exits 0 and says what to do with the creator when the API refused the report, as a rerun gets the same answer', async () => {
    await withApi(
      (sent) => (sent.url.endsWith('/report') ? { status: 404, body: { error: true, code: 'not_found', message: 'Not found' } } : exampleApi(sent)),
      async () => {
        assert.equal(await findThenReports(live, 1, 'instagram', '--gender', 'female=60'), 0);
      },
    );
    assert.match(out(), /1 report cannot give the shares, and a rerun gets the same answer: leave that creator out of the shortlist, or check it by hand on the platform\.\n {2}error: @example_1:/);
    assert.doesNotMatch(out(), /Run the same command again/);
    lines = [];
    await go('-h');
    assert.match(out(), /Exit codes: 0 done, nothing left that a rerun can get, 1 stopped early or a report a rerun can get failed: run it again, 2 the run did not start, 70 a bug in the tool, 130 Ctrl-C\./);
  });

  it('reads a permanent refusal again without a token, a balance check or a second purchase', async () => {
    const requests = await withApi(
      (sent) => sent.url.endsWith('/report') ? { status: 404, body: { error: true, code: 'not_found' } } : exampleApi(sent),
      async () => {
        assert.equal(await findThenReports(live, 1, 'instagram', '--gender', 'female=60'), 0);
        const before = accountReads;
        lines = [];
        assert.equal(await go('reports', resultsPath(), '1'), 0);
        assert.equal(accountReads, before);
      },
    );
    assert.equal(requests.filter(({ url }) => url.endsWith('/report')).length, 1);
    assert.match(out(), /not_found/);
    assert.doesNotMatch(out(), /Run the same command again/);
  });

  it('reads saved reports without the token or budget and leaves the results file alone', async () => {
    await withApi(exampleApi, async () => {
      assert.equal(await findThenReports(live, 1, 'instagram', '--gender', 'female=60'), 0);
    });
    const path = resultsPath();
    const env = new Proxy({}, {
      get: (_, name) => {
        if (name !== 'OUTPUT_RETENTION_DAYS') {
          throw new Error(`read ${String(name)}`);
        }
      },
    });
    const before = readFileSync(join(dir, path), 'utf8');
    chmodSync(join(dir, path), 0o400);
    lines = [];
    assert.equal(await run({ argv: ['reports', path, '1', '--max-credits', '0.15'], cwd: dir, env, print }), 0);
    assert.equal(readFileSync(join(dir, path), 'utf8'), before);
    assert.match(out(), /report @example_1/);
    assert.match(out(), /Credits this run: 0/);
  });

  it('shows a cached report without changing a read-only results file', async () => {
    await go('find', 'instagram', '--gender', 'female=60');
    const file = resultsPath();
    const path = join(dir, file);
    const original = readFileSync(path, 'utf8');
    await go('reports', file, '1');
    writeFileSync(path, original);
    chmodSync(path, 0o400);
    lines = [];
    assert.equal(await go('reports', file, '1', '--mock', '--max-credits', '0'), 0);
    assert.equal(readFileSync(path, 'utf8'), original);
    assert.match(out(), /report @example_dancer.*free now/);
  });

  it('uses the pending creator details when restoring a saved page and a cached report', async () => {
    await go('find', 'instagram', '--gender', 'female=60');
    const file = resultsPath();
    const path = join(dir, file);
    const original = readFileSync(path, 'utf8');
    const first = JSON.parse(resultLines()[0] ?? '');
    await go('reports', file, '1');
    const reported = JSON.parse(resultLines()[0] ?? '');
    writeFileSync(path, original);
    const side = path.replace('.jsonl', '.search.json');
    const pending = [{ ...first, rank: 99, username: 'example_changed', followers: 32100 }];
    writeFileSync(side, JSON.stringify({ ...JSON.parse(readFileSync(side, 'utf8')), pending }));
    lines = [];
    assert.equal(await go('reports', file, '1', '--mock', '--max-credits', '0'), 0);
    assert.match(out(), /report @example_changed/);
    assert.deepEqual(JSON.parse(resultLines()[0] ?? ''), { ...reported, username: 'example_changed', followers: 32100 });
    assert.equal(JSON.parse(readFileSync(side, 'utf8')).pending, undefined);
  });

  it('restarts a legacy location search without metadata and keeps its report free', async () => {
    const find = ['find', 'instagram', '--location', 'United States=25'];
    await go(...find);
    const file = resultsPath();
    const path = join(dir, file);
    const side = path.replace('.jsonl', '.search.json');
    await go('reports', file, '1');
    const before = JSON.parse(resultLines()[0] ?? '');
    const legacy = resultLines().map((line) => {
      const row = JSON.parse(line);
      delete row.locationIds;
      delete row.mock;
      return JSON.stringify(row);
    });
    writeFileSync(path, legacy.join('\n') + '\n');
    await assert.rejects(go(...find), problems(/different search/));
    rmSync(side);
    lines = [];
    assert.equal(await go(...find), 0);
    assert.match(out(), /Read 1 page/);
    const row = JSON.parse(resultLines()[0] ?? '');
    assert.equal(row.locationIds, undefined);
    assert.deepEqual(row.report, before.report);
    assert.equal(JSON.parse(readFileSync(side, 'utf8')).locationIdsRequired, undefined);
    assert.equal(await go('reports', file, '1', '--max-credits', '0'), 0);
    assert.equal(await go('reports', file, '2', '--max-credits', '1'), 0);
    assert.match(out(), /Reports: 1 bought, 1 kept/);
  });

  it('checks resolved location IDs on saved, pending and cached rows even when titles match', async () => {
    const find = ['find', 'instagram', '--location', 'United States=25'];
    await go(...find);
    const path = join(dir, resultsPath());
    const metadata = path.replace('.jsonl', '.search.json');
    const before = readFileSync(metadata, 'utf8');
    const initial = readFileSync(path, 'utf8');
    await go('reports', path, '1');
    const cached = readFileSync(path, 'utf8');
    for (const data of [initial, cached]) {
      const wrong = data.replace('"locationIds":[1001]', '"locationIds":[2001]');
      assert.notEqual(wrong, data);
      writeFileSync(path, wrong);
      await assert.rejects(go('reports', path, '1'), problems(/different search/));
      await assert.rejects(go(...find), problems(/different search/));
      assert.equal(readFileSync(path, 'utf8'), wrong);
      assert.equal(readFileSync(metadata, 'utf8'), before);
    }
    const pending = [JSON.parse(resultLines()[0] ?? '')];
    writeFileSync(path, '');
    writeFileSync(metadata, JSON.stringify({ ...JSON.parse(before), pending }));
    await assert.rejects(go('reports', path, '1'), problems(/different search/));
    await assert.rejects(go(...find), problems(/different search/));
    assert.equal(readFileSync(path, 'utf8'), '');
    const legacy = JSON.parse(before);
    delete legacy.locationIdsRequired;
    writeFileSync(metadata, JSON.stringify(legacy));
    writeFileSync(path, cached.replaceAll('"locationIds":[1001],', ''));
    assert.equal(await go('reports', path, '1', '--max-credits', '0'), 0);
  });

  it('refuses rows and pending pages copied from a different search on the same platform', async () => {
    const find = ['find', 'instagram', '--gender', 'female=70'];
    await go(...find);
    const path = join(dir, resultsPath());
    const metadata = path.replace('.jsonl', '.search.json');
    const before = readFileSync(metadata, 'utf8');
    const original = readFileSync(path, 'utf8');
    await go('find', 'instagram', '--gender', 'male=60');
    const other = readdirSync(dirname(path)).map((file) => join(dirname(path), file)).find((p) => p.endsWith('.jsonl') && p !== path);
    assert.ok(other);
    for (const cached of [false, true]) {
      if (cached) {
        assert.equal(await go('reports', other, '1'), 0);
      }
      const wrong: string = readFileSync(other, 'utf8');
      writeFileSync(path, wrong);
      await assert.rejects(go('reports', path, '1'), problems(/different search/));
      await assert.rejects(go(...find, '--pages', '2'), problems(/different search/));
      assert.equal(readFileSync(path, 'utf8'), wrong);
      assert.equal(readFileSync(metadata, 'utf8'), before);
    }
    writeFileSync(path, original);
    const pending = [JSON.parse(readFileSync(other, 'utf8').split('\n')[0] ?? '')];
    const mixed = JSON.stringify({ ...JSON.parse(before), pending });
    writeFileSync(metadata, mixed);
    await assert.rejects(go('reports', path, '1'), problems(/different search/));
    await assert.rejects(go(...find), problems(/different search/));
    assert.equal(readFileSync(path, 'utf8'), original);
    assert.equal(readFileSync(metadata, 'utf8'), mixed);
  });

  it('rejects directories, malformed rows and unknown fixture IDs before buying a report', async () => {
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    const file = resultsPath();
    const rows = resultLines();
    const badId = JSON.stringify({ ...JSON.parse(rows[0] ?? ''), userId: '1000000999' });
    const bad = [badId, 'not json', ...rows.slice(1), '{}'].join('\n');
    writeFileSync(join(dir, file), bad);
    await assert.rejects(go('reports', file, '1'), problems(/line 1:/, /line 2:/, /line 7:/));
    assert.equal(readFileSync(join(dir, file), 'utf8'), bad);
    assert.ok(!existsSync(join(dir, dirname(file), 'reports')));
    rmSync(join(dir, file));
    mkdirSync(join(dir, file));
    await assert.rejects(go('reports', file, '1'), problems(/not a regular file/));
  });

  it('keeps an incomplete last append separate when reading reports', async () => {
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    const file = resultsPath();
    const cut = '{"platform":"instagram","userId":"1';
    writeFileSync(join(dir, file), resultLines().join('\n') + '\n' + cut);
    assert.equal(await go('reports', file, '1'), 0);
    assert.equal(readFileSync(join(dir, file + '.rejected'), 'utf8'), cut + '\n');
  });

  it('records a report with no audience as an error on the creator, and does not buy it again', async () => {
    const noAudience = (sent: Sent) => (sent.url.endsWith('/report') ? { status: 200, body: { error: false, profile: { userId: '1' } } } : exampleApi(sent));
    await withApi(noAudience, async () => {
      assert.equal(await findThenReports(live, 1, 'instagram', '--gender', 'female=60'), 0);
    });
    assert.match(out(), /Reports: 1 bought\. 0 creators to check by hand\.\n1 report cannot give the shares, and a rerun gets the same answer: .*\n {2}error: @example_1: the report has no audience data/);
    const [top] = resultLines();
    assert.match(top ?? '', /"report":null,"review":\[\],"reportError":"the report has no audience data"/);
    lines = [];
    const requests = await withApi(noAudience, async () => {
      assert.equal(await live('reports', resultsPath(), '1'), 0);
    });
    assert.deepEqual(requests, []);
    assert.match(out(), /error: @example_1: the report has no audience data/);
  });

  it('names the saved search and prices only the remaining page after an empty page and a timeout', async () => {
    const find = () => live('find', 'instagram', '--gender', 'female=60', '--pages', '2');
    await withApi(({ body }) => {
      if ((body as { page: number }).page === 1) {
        throw new TypeError('fetch failed');
      }
      return { status: 200, body: { error: false, total: 30, directs: [], lookalikes: [] } };
    }, async () => assert.equal(await find(), 1));
    assert.match(out(), /Progress through page 1 is in output\/results-instagram-[0-9a-f]{8}\.search\.json/);
    assert.doesNotMatch(out(), /No results were saved/);
    assert.match(out(), /A new run with a token can spend at most 0\.15 credits/);
    const sent = await withApi(exampleApi, async () => assert.equal(await find(), 0));
    assert.deepEqual(sent.map(({ body }) => (body as { page: number }).page), [1]);
  });

  it('a find stopped on a page carries on from that page on a rerun, with the ranks going on', async () => {
    const page = (sent: Sent) => (typeof sent.body === 'object' && sent.body !== null && 'page' in sent.body ? Number(sent.body.page) : -1);
    const paged = (failOn?: number) => (sent: Sent) => {
      if (!sent.url.endsWith('/search')) {
        return exampleApi(sent);
      }
      const n = page(sent);
      if (n === failOn) {
        throw new TypeError('fetch failed');
      }
      return { status: 200, body: { error: false, total: 45, lookalikes: Array.from({ length: 15 }, (_, i) => result(n * 15 + i + 1)), directs: [] } };
    };
    const first = await withApi(paged(1), async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60', '--pages', '3'), 1);
    });
    assert.deepEqual(first.map(page), [0, 1]);
    assert.match(out(), /It reads on from the next page, and pays for no page twice\./);
    lines = [];
    const second = await withApi(paged(), async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60', '--pages', '3'), 0);
    });
    assert.deepEqual(second.map(page), [1, 2]);
    assert.match(out(), /An earlier run read 1 page of this search, so this run reads on from page 2\./);
    assert.match(out(), /This run reads up to 2 pages of 15 results/);
    assert.deepEqual(resultLines().map((line) => (JSON.parse(line) as { rank: number }).rank), Array.from({ length: 45 }, (_, i) => i + 1));
    lines = [];
    const third = await withApi(paged(), async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60', '--pages', '3'), 0);
    });
    assert.deepEqual(third, []);
    assert.match(out(), /An earlier run read this search to the end of its results/);
  });

  it('a find that read as many pages as --pages asks reads on only when --pages is raised', async () => {
    const pages = (sent: Sent) =>
      sent.url.endsWith('/search') ? { status: 200, body: { error: false, total: 9999, lookalikes: Array.from({ length: 15 }, (_, i) => result(Number((sent.body as { page: number }).page) * 15 + i + 1)), directs: [] } } : exampleApi(sent);
    await withApi(pages, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0);
    });
    lines = [];
    const same = await withApi(pages, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0);
    });
    assert.deepEqual(same, []);
    assert.match(out(), /An earlier run read 1 page of this search, as many as --pages 1 asks for, so no new search is sent\. Give --pages 2 or more to read on\./);
    const more = await withApi(pages, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60', '--pages', '2'), 0);
    });
    assert.deepEqual(more.map((r) => (r.body as { page: number }).page), [1]);
  });

  it('stops before anything is sent when the search file beside the results cannot be read', async () => {
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0);
    });
    writeFileSync(join(dir, resultsPath().replace(/\.jsonl$/, '.search.json')), '{"mock": false}');
    const requests = await withApi(exampleApi, async () => {
      await assert.rejects(live('find', 'instagram', '--gender', 'female=60'), problems(/\.search\.json is not a search this tool wrote\. Run find again to write it\. Delete it and output\/results-instagram-[0-9a-f]{8}\.jsonl to search again from the first page\./));
    });
    assert.deepEqual(requests.filter((r) => r.url.endsWith('/search')), []);
  });

  it('lists unexpected_response when the locations answer has no list, and does not call the location missing', async () => {
    await withApi(
      (sent) => (sent.url.includes('/locations?') ? { status: 200, body: { error: false } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--location', 'United States=25'), 1);
        assert.match(out(), /instagram\/locations: .*unexpected_response/);
        assert.doesNotMatch(out(), /not found|no location/i);
      },
    );
  });

  it('shows no shares for a result that carries none, as the reference lists for YouTube', async () => {
    assert.equal(await findThenReports(go, 1, 'youtube', '--location', 'United Kingdom=40'), 0);
    assert.match(out(), / {3}1 {2}@example_gardener +150,000 {3}no shares on the search result/);
    assert.match(out(), /report @example_gardener\n {4}United Kingdom 50%/);
  });

  it('locations sends the whole query including commas', async () => {
    const query = 'Example City, Canada';
    const requests = await withApi(
      () => ({ status: 200, body: { error: false, locations: [] } }),
      async () => {
        assert.equal(await run({ argv: ['locations', 'instagram', query], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print }), 0);
      },
    );
    assert.deepEqual(requests.map(({ url }) => new URL(url).searchParams.get('query')), [query]);
  });

  it('locations lists ids and titles, and says the list is invented in mock mode', async () => {
    assert.equal(await go('locations', 'instagram', 'united'), 0);
    assert.deepEqual(lines.slice(1, 4), ['      1001  United States', '      1002  United Kingdom', '      2001  Example City, United States']);
    assert.equal(
      lines.at(-1),
      '3 locations for "united". Give --location a title from this list, in full. This was mock mode: the list is invented, and so are its ids. A run with a token costs nothing for this: the lookup is free.',
    );
    lines = [];
    assert.equal(await go('locations', 'tiktok', 'atlantis'), 0);
    assert.match(lines.at(-1) ?? '', /^The tiktok locations dictionary returned nothing for "atlantis"\. This was mock mode.*A run with a token costs nothing for this: the lookup is free\.$/);
  });

  it('stops during the final balance check with the uncertain cost and no extra purchase', async () => {
    const original = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async (url) => {
      calls.push(new URL(String(url)).pathname);
      if (String(url).endsWith('/search')) {
        return new Response('[]');
      }
      if (calls.length === 3) {
        process.emit('SIGINT');
      }
      return new Response(JSON.stringify(accountInfo(100)));
    };
    try {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 130);
      assert.deepEqual(calls, ['/v1/user/info', '/v1/instagram/search', '/v1/user/info']);
      assert.match(out(), /up to 0.15 more/);
      assert.match(out(), /Stopped by Ctrl-C/);
      assert.ok(!existsSync(join(dir, 'output/run.lock')));
    } finally {
      globalThis.fetch = original;
    }
  });

  it('stops during the initial balance check and releases the lock before a paid call', async () => {
    const original = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      process.emit('SIGINT');
      return new Response(JSON.stringify(accountInfo(100)));
    };
    try {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 130);
      assert.deepEqual(calls, ['https://api.modash.io/v1/user/info']);
      assert.match(out(), /Stopped by Ctrl-C\. No results were saved\./);
      assert.equal(lines.at(-1), 'Credits this run: 0.');
      assert.equal(existsSync(join(dir, 'output/run.lock')), false);
    } finally {
      globalThis.fetch = original;
    }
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

  it('exits 130 when Ctrl-C comes during the last call, with that call\'s answer stored', async () => {
    await withApi(
      (sent) => {
        if (sent.url.endsWith('/search')) {
          process.emit('SIGINT');
        }
        return exampleApi(sent);
      },
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 130);
      },
    );
    assert.match(out(), /Read 1 page: 2 creators\./);
    assert.match(out(), /Stopped by Ctrl-C\. Every result answered so far is in/);
    assert.equal(lines.at(-1), 'Credits this run: 0.02.');
    assert.equal(resultLines().length, 2);
  });

  it('coverage hears Ctrl-C: it lets the search in progress finish, sends no second one, and prints the credits', async () => {
    const requests = await withApi(
      () => {
        process.emit('SIGINT');
        return { status: 200, body: { error: false, total: 900, lookalikes: [result(1)], directs: [] } };
      },
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 130);
      },
    );
    assert.equal(requests.length, 1);
    assert.ok(lines.includes("npm run coverage -- 'tiktok' --followers '10000+' --max-credits 5"));
    assert.match(out(), /Stopped by Ctrl-C\. The first total is in .*\.json\. .*keeps the first total and makes only the second search/);
    assert.equal(lines.at(-1), 'Credits this run: 0.01.');
    assert.equal(process.listenerCount('SIGINT'), 0);
  });

  it('prints the usage for -h and for an unknown command', async () => {
    assert.equal(await go('-h'), 0);
    assert.match(out(), /npm run find-example/);
    await assert.rejects(go('search'), /Unknown command "search"\. Use find-example, estimate, locations, coverage, find, reports, delete-expired\./);
  });

  it('names an unknown option without the full usage, and reads the word after it as its value', async () => {
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60', '--views', '5'), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.equal(error.message.split('\n')[0], 'Unknown option --views. Add -h to list the options.');
      assert.doesNotMatch(error.message, /Usage:|takes a platform/);
      return true;
    });
    await assert.rejects(go('coverage', 'tiktok', '--followers', '10000+', '--folowers', '10000+'), problems(/^Unknown option --folowers\. Add -h/));
  });

  it('lists every unknown option and every other problem together', async () => {
    await assert.rejects(
      go('find', 'instagram', '--gendr', 'female=60', '--colour', '--pages', '0', '--age', '18-30=30'),
      problems(/Unknown options --gendr, --colour\. Add -h to list the options\./, /--pages must be a whole number from 1 to 666, got "0"\./, /--age takes one of/),
    );
  });

  it('names an option with no value, and a value that starts with a dash, with the other problems', async () => {
    await assert.rejects(
      go('find', 'instagram', '--pages', '-3', '--gender', 'other=60', '--max-credits'),
      problems(/--pages is followed by "-3", which starts with a dash\. If that is its value, write --pages=-3\./, /--gender takes female or male, got "other"/, /--max-credits takes a value\./),
    );
    await assert.rejects(go('estimate', '--reports=-3'), problems(/--reports must be a whole number, 1 or more, got "-3"/));
  });

  it('says --credibility is for Instagram only even when its value is also wrong', async () => {
    await assert.rejects(go('find', 'tiktok', '--gender', 'female=60', '--credibility', '0.5'), problems(/--credibility works on instagram only/, /--credibility takes a share as a percentage/));
  });

  it('bounds local errors and ends with instructions', async () => {
    const bad = Array.from({ length: 25 }, (_, i) => ['--location', 'Bad' + i]).flat();
    await assert.rejects(go('find', 'instagram', ...bad), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.equal(error.message.match(/--location takes/g)?.length, 20);
      assert.match(error.message, /Fix or remove these lines, then run the command again/);
      return true;
    });
  });

  it('refuses to mix changed location IDs with a saved search', async () => {
    let id = 1001;
    const requests = await withApi(
      (sent) => sent.url.includes('/locations?') ? { status: 200, body: { locations: [{ id, title: 'United States' }] } } : exampleApi(sent),
      async () => {
        assert.equal(await live('find', 'instagram', '--location', 'United States=25'), 0);
        const before = resultLines();
        id = 2001;
        assert.equal(await live('find', 'instagram', '--location', 'United States=25', '--pages', '2'), 1);
        assert.deepEqual(resultLines(), before);
      },
    );
    assert.match(out(), /different filters or location IDs/);
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 1);
  });

  it('does not claim a results file after an empty search or its rerun', async () => {
    for (let i = 0; i < 2; i++) {
      assert.equal(await go('find', 'instagram', '--gender', 'female=100'), 0);
    }
    assert.doesNotMatch(out(), /Results in |npm run reports/);
  });

  it('coverage refuses an empty --creator-location instead of counting the whole platform', async () => {
    for (const blank of ['', '   ']) {
      const requests = await withApi(exampleApi, async () => {
        await assert.rejects(live('coverage', 'instagram', '--creator-location', blank), problems(/--creator-location takes the title of a location, got nothing\./));
      });
      assert.deepEqual(requests, []);
    }
  });

  it('keeps two searches in two results files, so their results do not mix', async () => {
    assert.equal(await go('find', 'instagram', '--gender', 'female=60', '--mock'), 0);
    assert.equal(await go('find', 'instagram', '--gender', 'male=30', '--mock'), 0);
    const names = readdirSync(join(dir, 'output', 'mock')).filter((name) => name.endsWith('.jsonl'));
    assert.equal(names.length, 2);
  });

  it('prints where the results go before the first paid call, and the same file at the end', async () => {
    await withApi(exampleApi, async () => {
      await live('find', 'instagram', '--gender', 'female=60');
    });
    assert.match(out(), /Live mode\. This run reads up to/);
    const start = lines.findIndex((line) => line === `Results go to ${resultsPath()}.`);
    assert.ok(start >= 0 && start < lines.findIndex((line) => line.includes('@example_1')));
    assert.match(lines.at(-1) ?? '', new RegExp(`^Results in ${resultsPath()}\\.`));
  });

  it('reads on past a short page when the total says more results remain, and prints no blank line', async () => {
    const requests = await withApi(
      (sent) => {
        if (!sent.url.endsWith('/search')) {
          return exampleApi(sent);
        }
        const page = typeof sent.body === 'object' && sent.body !== null && 'page' in sent.body ? Number(sent.body.page) : 0;
        return { status: 200, body: { error: false, total: 30, lookalikes: page === 0 ? [result(1), result(2)] : [], directs: [] } };
      },
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60', '--pages', '3'), 0);
      },
    );
    assert.deepEqual(requests.map((r) => (typeof r.body === 'object' && r.body !== null && 'page' in r.body ? r.body.page : undefined)), [0, 1, 2]);
    assert.match(out(), /1 page came back empty while the API's total said more results remained\. The tool read on: an empty page costs nothing\./);
    assert.ok(!lines.includes(''));
  });

  it('stops retrying when Ctrl-C is pressed, says why it stopped, and does not claim a results file it never wrote', async () => {
    const requests = await withApi(
      () => {
        process.emit('SIGINT');
        return { status: 429, body: { error: true, code: 'rate_limit', message: 'Too many requests' } };
      },
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 130);
      },
    );
    assert.equal(requests.length, 1);
    assert.match(out(), /Stopped: instagram\/search: HTTP 429 rate_limit/);
    assert.match(out(), /Stopped by Ctrl-C\. No results were saved\./);
    assert.equal(lines.at(-1), 'Credits this run: 0.');
    assert.doesNotMatch(out(), /Every result answered so far is in/);
  });

  it('prints what it spent when the results file cannot be written after a paid call', async () => {
    await withApi(
      (sent) => {
        if (sent.url.endsWith('/search')) {
          chmodSync(join(dir, 'output'), 0o500);
        }
        return exampleApi(sent);
      },
      async () => {
        try {
          assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 1);
        } finally {
          chmodSync(join(dir, 'output'), 0o700);
        }
      },
    );
    assert.match(out(), /Stopped: could not write to .*results-instagram-[0-9a-f]{8}\.jsonl/);
    assert.match(out(), /Not every answer could be written to/);
    assert.equal(lines.at(-1), 'Credits this run: 0.02.');
  });

  describe('a paid answer that cannot be written', () => {
    const FIND = ['find', 'instagram', '--gender', 'female=60'];
    const searchFile = () => join(dir, 'output', readdirSync(join(dir, 'output')).find((name) => name.endsWith('.search.json')) ?? '');
    const resultsFile = () => searchFile().replace(/\.search\.json$/, '.jsonl');
    const paid = (requests: Sent[]) => requests.filter((sent) => sent.url.endsWith('/search') || sent.url.includes('/report')).length;
    const twoPages = (sent: Sent) =>
      sent.url.endsWith('/search')
        ? { status: 200, body: { error: false, total: 30, lookalikes: Array.from({ length: 15 }, (_, i) => result(Number((sent.body as { page: number }).page) * 15 + i + 1)), directs: [] } }
        : exampleApi(sent);
    const ids = () => readFileSync(resultsFile(), 'utf8').trimEnd().split('\n').map((line) => (JSON.parse(line) as { userId: string }).userId);
    const inOrder = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
    /** A find whose first page is answered and then cannot be written to the results file. */
    const findWithNoResultsFile = async () => {
      await withApi(
        (sent) => {
          if (sent.url.endsWith('/search')) {
            mkdirSync(resultsFile());
          }
          return twoPages(sent);
        },
        async () => assert.equal(await live(...FIND), 1),
      );
      rmSync(resultsFile(), { recursive: true });
    };

    it('is put in the results file by the next find, which does not buy the page again', async () => {
      await findWithNoResultsFile();
      assert.match(out(), /Not every answer could be written to .*pays for no page twice\./);
      lines = [];
      const same = await withApi(twoPages, async () => assert.equal(await live(...FIND), 0));
      assert.equal(paid(same), 0);
      assert.deepEqual(ids(), inOrder(15));
      assert.match(out(), /An earlier run paid for 15 creators that it could not write to output\/results-instagram-[0-9a-f]{8}\.jsonl\. This run wrote them there/);
      lines = [];
      const more = await withApi(twoPages, async () => assert.equal(await live(...FIND, '--pages', '2'), 0));
      assert.deepEqual(more.filter((sent) => sent.url.endsWith('/search')).map((sent) => (sent.body as { page: number }).page), [1]);
      assert.deepEqual(ids(), inOrder(30));
      assert.doesNotMatch(out(), /An earlier run paid for/);
    });

    it('is put in the results file by reports, also when find never made that file', async () => {
      await findWithNoResultsFile();
      const requests = await withApi(twoPages, async () => assert.equal(await live('reports', resultsFile(), '1'), 0));
      assert.equal(paid(requests), 1);
      assert.deepEqual(ids(), inOrder(15));
    });

    it('does not bring back a creator deleted from the results file after a find that ended well', async () => {
      await withApi(twoPages, async () => assert.equal(await live(...FIND), 0));
      writeFileSync(resultsFile(), `${resultLines().slice(1).join('\n')}\n`);
      await withApi(twoPages, async () => assert.equal(await live(...FIND), 0));
      assert.deepEqual(ids(), inOrder(15).slice(1));
    });

    it('never replaces a row that is in the results file, such as one with a report', async () => {
      await withApi(twoPages, async () => {
        assert.equal(await live(...FIND), 0);
        assert.equal(await live('reports', resultsFile(), '1'), 0);
      });
      const before = readFileSync(resultsFile(), 'utf8');
      const rows = resultLines().map((line) => ({ ...(JSON.parse(line) as object), report: null }));
      writeFileSync(searchFile(), JSON.stringify({ ...(JSON.parse(readFileSync(searchFile(), 'utf8')) as object), pending: rows }));
      await withApi(twoPages, async () => assert.equal(await live(...FIND), 0));
      assert.equal(readFileSync(resultsFile(), 'utf8'), before);
    });

    it('gives a row already in the results file the newer search values, and keeps its rank, report, review and report error', async () => {
      await withApi(twoPages, async () => {
        assert.equal(await live(...FIND), 0);
        assert.equal(await live('reports', resultsFile(), '1'), 0);
      });
      const rows = resultLines().map((line) => JSON.parse(line) as Record<string, unknown>);
      rows[1] = { ...rows[1], reportError: 'try later' };
      writeFileSync(resultsFile(), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
      assert.ok(rows[0]?.report !== null && (rows[0]?.review as string[]).length > 0);
      const newer = { username: 'example_renamed', followers: 77_000, matched: { locations: [], gender: 0.9, age: null, credibility: null } };
      const pending = rows.slice(0, 2).map((row) => ({ ...row, ...newer, rank: 99, report: null, review: [], reportError: null }));
      writeFileSync(searchFile(), JSON.stringify({ ...(JSON.parse(readFileSync(searchFile(), 'utf8')) as object), pending }));
      const requests = await withApi(twoPages, async () => assert.equal(await live(...FIND), 0));
      assert.equal(paid(requests), 0);
      assert.deepEqual(resultLines().map((line) => JSON.parse(line) as unknown), [{ ...rows[0], ...newer }, { ...rows[1], ...newer }, ...rows.slice(2)]);
    });

    it('is not put back by reports over the pages a find read just before reports took the lock', async () => {
      await findWithNoResultsFile();
      const lock = join(dir, 'output', 'run.lock');
      let afterFind: unknown;
      const findInAnotherProcess = () => {
        const found = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', FIND_TWO_PAGES, dir], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
        assert.equal(found.status, 0, found.stderr);
        assert.equal(found.stdout.trim(), '[1]');
        afterFind = JSON.parse(readFileSync(searchFile(), 'utf8'));
      };
      const reports = await withApi(twoPages, () =>
        justBeforeLock(lock, findInAnotherProcess, async () => assert.equal(await live('reports', resultsFile(), '1'), 0)),
      );
      assert.equal(paid(reports), 1);
      assert.deepEqual(JSON.parse(readFileSync(searchFile(), 'utf8')), afterFind);
      assert.deepEqual(ids(), inOrder(30));
      const rerun = await withApi(twoPages, async () => assert.equal(await live(...FIND, '--pages', '2'), 0));
      assert.equal(paid(rerun), 0);
    });

    it('stops reports before anything is sent when its results are gone by the time it has the lock', async () => {
      await withApi(twoPages, async () => assert.equal(await live(...FIND), 0));
      const lock = join(dir, 'output', 'run.lock');
      const results = resultsFile();
      const requests = await withApi(twoPages, () =>
        justBeforeLock(
          lock,
          () => [results, searchFile()].forEach((file) => rmSync(file)),
          async () => assert.rejects(live('reports', results, '1'), problems(/is not there\. Give the results file find wrote/)),
        ),
      );
      assert.equal(requests.length, 0);
      assert.deepEqual(readdirSync(join(dir, 'output')), []);
    });

    const recoveryFile = () => searchFile().replace(/\.search\.json$/, '.recovery.json');
    const pagesSent = (requests: Sent[]) => requests.filter((sent) => sent.url.endsWith('/search')).map((sent) => (sent.body as { page: number }).page);
    /** A find for two pages. `block` runs while page `at` is being fetched. */
    const blockedFind = (block: () => void, at = 0) =>
      withApi(
        (sent) => {
          if (sent.url.endsWith('/search') && (sent.body as { page: number }).page === at) {
            block();
          }
          return twoPages(sent);
        },
        async () => assert.equal(await live(...FIND, '--pages', '2'), 1),
      );

    it('keeps the page in the recovery file when the search file cannot be written, and a rerun pays only for the next page', async () => {
      assert.deepEqual(pagesSent(await blockedFind(() => mkdirSync(`${searchFile()}.tmp`))), [0]);
      assert.deepEqual(ids(), inOrder(15));
      assert.match(out(), /Every result answered so far is in .*saved in output\/results-instagram-[0-9a-f]{8}\.recovery\.json, so a rerun pays for no page twice\. Fix what keeps the tool from writing to output\/ first/);
      // While the folder is in the way, a rerun sends nothing and keeps the recovery file.
      const blocked = await withApi(twoPages, async () => assert.rejects(live(...FIND, '--pages', '2'), problems(/The run did not start.*Nothing was spent/)));
      assert.equal(paid(blocked), 0);
      assert.ok(existsSync(recoveryFile()));
      rmSync(`${searchFile()}.tmp`, { recursive: true });
      const rerun = await withApi(twoPages, async () => assert.equal(await live(...FIND, '--pages', '2'), 0));
      assert.deepEqual(pagesSent(rerun), [1]);
      assert.deepEqual(ids(), inOrder(30));
      assert.deepEqual(readdirSync(join(dir, 'output')).filter((name) => /recovery|tmp/.test(name)), []);
    });

    it('keeps the recovery page when unrelated files block both fixed temporary names', async () => {
      await blockedFind(() => {
        mkdirSync(`${searchFile()}.tmp`);
        writeFileSync(`${recoveryFile()}.tmp`, 'unrelated');
      });
      assert.ok(existsSync(recoveryFile()));
      rmSync(`${searchFile()}.tmp`, { recursive: true });
      const rerun = await withApi(twoPages, async () => assert.equal(await live(...FIND), 0));
      assert.equal(paid(rerun), 0);
      assert.equal(readFileSync(`${recoveryFile()}.tmp`, 'utf8'), 'unrelated');
    });

    it('loses no page when a later page finds both the search file and the results file blocked', async () => {
      const aside = join(dir, 'aside.jsonl');
      const first = await blockedFind(() => {
        mkdirSync(`${searchFile()}.tmp`);
        renameSync(resultsFile(), aside);
        mkdirSync(resultsFile());
      }, 1);
      assert.deepEqual(pagesSent(first), [0, 1]);
      rmSync(`${searchFile()}.tmp`, { recursive: true });
      rmSync(resultsFile(), { recursive: true });
      renameSync(aside, resultsFile());
      const rerun = await withApi(twoPages, async () => assert.equal(await live(...FIND, '--pages', '2'), 0));
      assert.deepEqual(pagesSent(rerun), []);
      assert.deepEqual(ids(), inOrder(30));
    });

    it('carries on from the recovery file when the search file is gone, in find and in reports', async () => {
      await blockedFind(() => {
        const path = searchFile();
        rmSync(path);
        mkdirSync(path);
      });
      rmSync(searchFile(), { recursive: true });
      const results = join(dir, resultsPath());
      rmSync(results);
      const reports = await withApi(twoPages, async () => assert.equal(await live('reports', results, '1'), 0));
      assert.equal(paid(reports), 1);
      assert.deepEqual(ids(), inOrder(15));
      const rerun = await withApi(twoPages, async () => assert.equal(await live(...FIND, '--pages', '2'), 0));
      assert.deepEqual(pagesSent(rerun), [1]);
    });

    it('does not use a recovery file older than the search file, and deletes it', async () => {
      await blockedFind(() => mkdirSync(`${searchFile()}.tmp`));
      rmSync(`${searchFile()}.tmp`, { recursive: true });
      const stale = readFileSync(recoveryFile(), 'utf8');
      await withApi(twoPages, async () => assert.equal(await live(...FIND, '--pages', '2'), 0));
      const before = `${resultLines().slice(1).join('\n')}\n`;
      writeFileSync(resultsFile(), before);
      writeFileSync(recoveryFile(), stale);
      const rerun = await withApi(twoPages, async () => assert.equal(await live(...FIND, '--pages', '2'), 0));
      assert.equal(paid(rerun), 0);
      assert.equal(readFileSync(resultsFile(), 'utf8'), before);
      assert.ok(!existsSync(recoveryFile()));
    });

    it('stops before anything is sent when it cannot read the recovery file, and names it', async () => {
      await withApi(twoPages, async () => assert.equal(await live(...FIND), 0));
      writeFileSync(recoveryFile(), '{');
      const requests = await withApi(twoPages, async () => assert.rejects(live(...FIND, '--pages', '2'), problems(/\.recovery\.json is not JSON.*It can hold a page that was paid for\./)));
      assert.equal(paid(requests), 0);
      assert.ok(existsSync(recoveryFile()));
    });

    it('says the rerun pays for the page again when neither the search file nor the recovery file took it', async () => {
      const first = await blockedFind(() => {
        mkdirSync(`${searchFile()}.tmp`);
        mkdirSync(recoveryFile());
      });
      assert.deepEqual(pagesSent(first), [0]);
      assert.deepEqual(ids(), inOrder(15));
      assert.match(out(), /also not in a recovery file, so a rerun pays for that page again\. Fix what keeps the tool from writing to output\/ first/);
      assert.doesNotMatch(out(), /pays for no page twice/);
      assert.deepEqual(readdirSync(join(dir, 'output')).filter((name) => /recovery\.json\..*tmp/.test(name)), []);
      rmSync(`${searchFile()}.tmp`, { recursive: true });
      rmSync(recoveryFile(), { recursive: true });
      const rerun = await withApi(twoPages, async () => assert.equal(await live(...FIND, '--pages', '2'), 0));
      assert.deepEqual(pagesSent(rerun), [0, 1]);
      assert.deepEqual(ids(), inOrder(30));
    });

    const reportsWith = async (lock: () => void, unlock: () => void) => {
      await withApi(exampleApi, async () => assert.equal(await live(...FIND), 0));
      lines = [];
      const first = await withApi(
        (sent) => {
          if (sent.url.includes('/report')) {
            lock();
          }
          return exampleApi(sent);
        },
        async () => {
          try {
            assert.equal(await live('reports', resultsFile(), '1'), 1);
          } finally {
            unlock();
          }
        },
      );
      assert.equal(paid(first), 1);
      assert.match(out(), /Reports: 1 bought/);
    };

    it('a report the results file did not take is read from the reports folder by a rerun, with no call', async () => {
      await reportsWith(
        () => chmodSync(resultsFile(), 0o400),
        () => chmodSync(resultsFile(), 0o600),
      );
      assert.match(out(), /Reports already bought are not bought again\./);
      const rerun = await withApi(exampleApi, async () => assert.equal(await live('reports', resultsFile(), '1'), 0));
      assert.equal(paid(rerun), 0);
      assert.equal((JSON.parse(resultLines()[0] ?? '') as { report: { gender: number } }).report.gender, 0.5);
    });

    it('says a rerun buys the report again when neither the reports folder nor the results file took it', async () => {
      const reports = join(dir, 'output', 'reports');
      await reportsWith(
        () => {
          chmodSync(resultsFile(), 0o400);
          chmodSync(reports, 0o500);
        },
        () => {
          chmodSync(resultsFile(), 0o600);
          chmodSync(reports, 0o700);
        },
      );
      assert.match(out(), /a rerun buys that report again\. Fix what keeps the tool from writing to output\/ first/);
      assert.doesNotMatch(out(), /Reports already bought are not bought again/);
    });
  });

  it('asks for --location, --gender or --age only when none of them was given', async () => {
    for (const argv of [
      ['--location', 'Untied States=25'],
      ['--gender', 'female=0.6'],
      ['--age', '18-30=20'],
    ]) {
      await assert.rejects(go('find', 'instagram', ...argv), (error: unknown) => {
        assert.ok(error instanceof UsageError);
        assert.doesNotMatch(error.message, /Give at least one of --location, --gender and --age/);
        return true;
      });
    }
    await assert.rejects(go('find', 'instagram', '--credibility', '75'), problems(/Give at least one of --location, --gender and --age\./));
  });

  it('shows the dictionary title of a location typed in other case, in the search line and the results file', async () => {
    assert.equal(await go('find', 'instagram', '--location', 'united states=25'), 0);
    assert.match(out(), /^Search: instagram, audience at least 25% in United States; sorted by the share in United States\.$/m);
    assert.doesNotMatch(out(), /united states/);
    const results = readFileSync(join(dir, resultsPath()), 'utf8');
    assert.match(results, /"search":"instagram, audience at least 25% in United States; sorted by the share in United States"/);
    assert.doesNotMatch(results, /united states/);
  });

  it('estimate sends nothing, reads no token, and says what each command can cost against the budget', async () => {
    const requests = await withApi(exampleApi, async () => {
      const env = { MODASH_API_TOKEN: 'a token\nwith a line break', MODASH_CREDIT_BUDGET: '1.5' };
      assert.equal(await run({ argv: ['estimate', '--pages', '20', '--reports', '2'], env, cwd: dir, print }), 0);
    });
    assert.deepEqual(requests, []);
    assert.equal(accountReads, 0);
    assert.match(out(), /^Nothing is sent: these are the most each command can cost\. The budget is 1\.5 credits\.$/m);
    assert.match(out(), /coverage +2 searches +at most 0\.3 credits, fits the budget/);
    assert.match(out(), /find --pages 20 +20 pages of 15 results +at most 3 credits, over the budget: the run stops before the call that would go over/);
    assert.match(out(), /reports <file> 2 +2 reports +at most 2 credits, over the budget: the run stops before the call that would go over/);
    assert.match(lines.at(-1) ?? '', /find can read up to 10 pages and reports can buy up to 1 report\.$/);
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('estimate says when a command would not start on the budget, and takes only its own options', async () => {
    assert.equal(await go('estimate', '--max-credits', '0.2'), 0);
    assert.match(out(), /coverage .* over the budget: the command does not start/);
    assert.match(out(), /reports <file> 1 .* over the budget: the command does not start/);
    await assert.rejects(go('estimate', 'instagram', '--mock', '--gender', 'female=60'), problems(/estimate takes no arguments, only options, got "instagram"\./, /estimate does not take --mock\./, /estimate does not take --gender\./));
  });

  it('reports refuses, before anything is sent, a missing file, a count it cannot fill, a budget under one report, and data from the other mode', async () => {
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    const mockFile = resultsPath();
    const requests = await withApi(exampleApi, async () => {
      await assert.rejects(go('reports', 'output/nothing.jsonl', '1'), problems(/output\/nothing\.jsonl is not there\. Give the results file find wrote/));
      await assert.rejects(go('reports', mockFile, 'two', '--max-credits', '0.5'), problems(/reports takes a whole number of reports, 1 or more, after the results file, got "two"\./, /--max-credits must be 1 or more, got 0\.5\./));
      await assert.rejects(go('reports', mockFile), problems(/reports takes a results file and a number of reports, got ".*"\./, /Usage:/));
      await assert.rejects(live('reports', mockFile, '1'), problems(/holds the invented creators of a mock run, and they have no reports to buy\./));
    });
    assert.deepEqual(requests, []);
    assert.equal(accountReads, 0);
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0);
    });
    const liveFile = readdirSync(join(dir, 'output')).find((name) => name.endsWith('.jsonl')) ?? '';
    await assert.rejects(go('reports', join('output', liveFile), '1'), problems(/holds real creators, and this is mock mode\./));
  });

  it('reports refuses a results file with no search file beside it', async () => {
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    rmSync(join(dir, resultsPath().replace(/\.jsonl$/, '.search.json')));
    await assert.rejects(go('reports', resultsPath(), '1'), problems(/\.search\.json is not there\. reports takes a results file that find wrote/));
  });

  it('ends every mock command by saying the data is invented, as its first line does', async () => {
    const runs = [
      ['find', 'instagram', '--gender', 'female=60'],
      ['coverage', 'instagram', '--followers', '10000+'],
      ['locations', 'instagram', 'united'],
      ['find-example'],
    ];
    for (const argv of runs) {
      lines = [];
      assert.equal(await go(...argv), 0);
      assert.match(lines[0] ?? '', /invented/);
      assert.match(lines.at(-1) ?? '', /invented/);
    }
  });
});

describe('one find at a time', () => {
  let dir: string;
  let lines: string[];
  const print = (...args: string[]) => lines.push(onlyLine(args));
  const go = (...argv: string[]) => run({ argv, env: {}, cwd: dir, print });
  const live = (...argv: string[]) => run({ argv: [...argv, '--max-credits', '5'], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print });
  const lockIn = (name: string) => join(dir, 'output', name);
  const holdLock = (name: string, pid: number) => {
    mkdirSync(dirname(lockIn(name)), { recursive: true });
    writeFileSync(lockIn(name), JSON.stringify({ pid, startedAt: pid === process.pid ? new Date().toISOString() : '2026-01-10T09:00:00.000Z' }));
  };
  const jsonlFiles = () => (existsSync(join(dir, 'output')) ? readdirSync(join(dir, 'output'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.jsonl')) : []);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-lock-'));
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses a second run while the first holds the lock, names the file, and writes nothing', async () => {
    holdLock('mock/run.lock', process.pid);
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60'), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, new RegExp(`^Another run \\(process ${process.pid}, started [0-9T:.-]+Z\\) is using the output files: output/mock/run\\.lock is there\\.`));
      assert.match(error.message, /If no run is going, delete output\/mock\/run\.lock and run the same command again\./);
      return true;
    });
    assert.ok(existsSync(lockIn('mock/run.lock')));
    assert.deepEqual(jsonlFiles(), []);
  });

  it('lets only one of two reports runs on the same results go, so a report is bought once', async () => {
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0);
    });
    const [file = ''] = jsonlFiles();
    const requests = await withApi(exampleApi, async () => {
      const [first, second] = await Promise.allSettled([live('reports', join('output', file), '1'), live('reports', join('output', file), '1')]);
      assert.deepEqual(first, { status: 'fulfilled', value: 0 });
      assert.equal(second?.status, 'rejected');
      assert.ok(second?.status === 'rejected' && second.reason instanceof UsageError && /Another run \(process/.test(second.reason.message));
    });
    assert.equal(requests.filter((r) => r.url.endsWith('/report')).length, 1);
    assert.ok(!existsSync(lockIn('run.lock')));
  });

  it('takes over a lock whose run is no longer alive, says so, and removes it at the end', async () => {
    const ended = spawnSync(process.execPath, ['-e', '']).pid ?? 0;
    holdLock('mock/run.lock', ended);
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    assert.ok(lines.includes(`Took over output/mock/run.lock from process ${ended}, started 2026-01-10T09:00:00.000Z, which is no longer running.`));
    assert.ok(!existsSync(lockIn('mock/run.lock')));
  });

  it('refuses a lock file that does not say which run holds it', async () => {
    mkdirSync(join(dir, 'output', 'mock'), { recursive: true });
    writeFileSync(lockIn('mock/run.lock'), '');
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60'), (error: unknown) => error instanceof UsageError && error.message.startsWith('Another run may be using the output files: output/mock/run.lock is there.'));
  });

  it('locks mock runs and runs with a token apart', async () => {
    holdLock('run.lock', process.pid);
    assert.equal(await go('find', 'instagram', '--gender', 'female=60'), 0);
    assert.ok(existsSync(lockIn('run.lock')));
  });

  it('removes the lock after a run that stops on an error or on Ctrl-C', async () => {
    await withApi(
      () => ({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'Invalid token' } }),
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 1);
      },
    );
    assert.ok(!existsSync(lockIn('run.lock')));
    await withApi(
      () => {
        process.emit('SIGINT');
        return { status: 429, body: { error: true, code: 'rate_limit', message: 'Too many requests' } };
      },
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 130);
      },
    );
    assert.ok(!existsSync(lockIn('run.lock')));
  });

  it('lets coverage, which locks only its own market, and locations, which writes nothing, run beside a find', async () => {
    holdLock('mock/run.lock', process.pid);
    assert.equal(await go('coverage', 'instagram', '--followers', '10000+'), 0);
    assert.equal(await go('locations', 'instagram', 'united'), 0);
  });

  it('names the takeover file when a run stopped halfway through taking over a stale lock', async () => {
    const ended = spawnSync(process.execPath, ['-e', '']).pid ?? 0;
    holdLock('mock/run.lock', ended);
    holdLock('mock/run.lock.takeover', ended);
    await assert.rejects(go('find', 'instagram', '--gender', 'female=60'), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, new RegExp(`^Process ${ended}, started 2026-01-10T09:00:00\\.000Z, stopped while it was taking over a lock, and left output/mock/run\\.lock\\.takeover\\.`));
      assert.match(error.message, /It is not running, so delete output\/mock\/run\.lock\.takeover and run the same command again\./);
      return true;
    });
    assert.ok(existsSync(lockIn('mock/run.lock')));
    assert.deepEqual(jsonlFiles(), []);
  });
});

describe('find-example and other runs in its folder', () => {
  let dir: string;
  let lines: string[];
  const print = (...args: string[]) => lines.push(onlyLine(args));
  const go = (...argv: string[]) => run({ argv, env: {}, cwd: dir, print });
  const example = (...name: string[]) => join(dir, 'output', 'example', ...name);
  const sample = () => readFileSync(new URL('../sample-output/find-example.txt', import.meta.url), 'utf8');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-example-'));
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses to start while another run holds its folder, and deletes nothing', async () => {
    assert.equal(await go('find-example'), 0);
    writeFileSync(example('run.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const before = readdirSync(example(), { recursive: true, encoding: 'utf8' }).sort();
    lines = [];
    await assert.rejects(go('find-example'), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /^Another run \(process \d+, started [0-9T:.-]+Z\) is using the output files: output\/example\/run\.lock is there\./);
      assert.ok(error.message.endsWith(`\n${MOCK_REFUSED}`));
      return true;
    });
    assert.deepEqual(lines, []);
    assert.deepEqual(readdirSync(example(), { recursive: true, encoding: 'utf8' }).sort(), before);
  });

  it('respects publication through aliases and displays the saved example in a read-only folder', async () => {
    assert.equal(await go('find-example'), 0);
    const [file = ''] = readdirSync(example()).filter((name) => name.endsWith('.jsonl'));
    const other = join(dir, 'other');
    mkdirSync(other);
    symlinkSync(example(), join(other, 'alias'));
    const show = (path: string) => run({ argv: ['reports', path, '1'], env: {}, cwd: other, print });
    writeFileSync(example('run.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    for (const path of [example(file), join('alias', file)]) {
      await assert.rejects(show(path), /run\.lock is there/);
    }
    rmSync(example('run.lock'));
    chmodSync(example(), 0o500);
    try {
      assert.equal(await go('reports', example(file), '1'), 0);
      assert.equal(await show(join('alias', file)), 0);
      assert.ok(!existsSync(example('run.lock')));
    } finally {
      chmodSync(example(), 0o700);
    }
  });

  it('does not reset its folder under a reports run on its results, or a second find-example', async () => {
    assert.equal(await go('find-example'), 0);
    const [results = ''] = readdirSync(example()).filter((name) => name.endsWith('.jsonl'));
    const kept = readFileSync(example(results), 'utf8');
    const [reportsRun, exampleRun] = await Promise.allSettled([go('reports', join('output', 'example', results), '2', '--mock'), go('find-example')]);
    assert.deepEqual(reportsRun, { status: 'fulfilled', value: 0 });
    assert.ok(exampleRun?.status === 'rejected' && exampleRun.reason instanceof UsageError && /output\/example\/run\.lock is there/.test(exampleRun.reason.message));
    assert.equal(readFileSync(example(results), 'utf8'), kept);
    const [first, second] = await Promise.allSettled([go('find-example'), go('find-example')]);
    assert.deepEqual(first, { status: 'fulfilled', value: 0 });
    assert.ok(second?.status === 'rejected' && second.reason instanceof UsageError && /output\/example\/run\.lock is there/.test(second.reason.message));
    assert.ok(!existsSync(example('run.lock')));
  });

  it('runs in a folder of its own: keeps every other file and folder in output/example/, and prints the sample output', async () => {
    mkdirSync(example('reports'), { recursive: true });
    mkdirSync(example('results-archive'), { recursive: true });
    writeFileSync(example('notes.txt'), 'kept');
    writeFileSync(example('results-notes.txt'), 'kept');
    writeFileSync(example('results-archive', 'keep.txt'), 'kept');
    writeFileSync(example('count-notes.json'), 'kept');
    writeFileSync(example('reports', 'notes.txt'), 'kept');
    writeFileSync(example('reports', `instagram_${'0'.repeat(32)}.json`), 'kept');
    writeFileSync(example('results-instagram-00000000.jsonl'), 'an earlier example\n');
    const others = ['notes.txt', 'results-notes.txt', join('results-archive', 'keep.txt'), 'count-notes.json', join('reports', 'notes.txt'), join('reports', `instagram_${'0'.repeat(32)}.json`)];
    assert.equal(await go('find-example'), 0);
    assert.equal(`${lines.join('\n')}\n`, sample());
    for (const file of others) {
      assert.equal(readFileSync(example(file), 'utf8'), 'kept', file);
    }
    assert.equal(readFileSync(example('results-instagram-00000000.jsonl'), 'utf8'), 'an earlier example\n');
    lines = [];
    assert.equal(await go('find-example'), 0);
    assert.equal(`${lines.join('\n')}\n`, sample());
    for (const file of others) {
      assert.equal(readFileSync(example(file), 'utf8'), 'kept', file);
    }
    // Its results are where it says, with their reports, for a reports run.
    const [results = ''] = readdirSync(example()).filter((name) => /^results-instagram-(?!0{8}).*\.jsonl$/.test(name));
    assert.equal(readFileSync(example(results), 'utf8'), readFileSync(new URL('../sample-output/results.jsonl', import.meta.url), 'utf8'));
    lines = [];
    assert.equal(await go('reports', join('output', 'example', results), '2', '--mock'), 0);
    assert.match(lines.join('\n'), /kept from an earlier run|already/i);
    assert.ok(!readdirSync(example(), { recursive: true, encoding: 'utf8' }).some((name) => name.endsWith('.tmp') || name.endsWith('.lock')));
  });

  it('refuses a link or a file at output/example/ or its reports folder, before anything runs, and changes nothing outside', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'audience-outside-'));
    try {
      writeFileSync(join(outside, 'notes.txt'), 'kept');
      writeFileSync(join(outside, `instagram_${'8'.repeat(32)}.json`), 'kept');
      const before = readdirSync(outside).sort();
      mkdirSync(example(), { recursive: true });
      symlinkSync(outside, example('reports'));
      await assert.rejects(go('find-example'), (error: unknown) => {
        assert.ok(error instanceof UsageError);
        assert.match(error.message, /^output\/example\/reports is a link, and find-example writes its files in a folder of that name\./);
        assert.match(error.message, /Move output\/example\/reports away, then run find-example again\./);
        assert.ok(error.message.endsWith(`\n${MOCK_REFUSED}`));
        return true;
      });
      assert.deepEqual(lines, []);
      assert.deepEqual(readdirSync(outside).sort(), before);
      assert.ok(!existsSync(example('run.lock')));
      rmSync(example('reports'));
      writeFileSync(example('reports'), 'a file');
      await assert.rejects(go('find-example'), { message: /^output\/example\/reports is not a folder/ });
      rmSync(example(), { recursive: true });
      symlinkSync(outside, example());
      await assert.rejects(go('find-example'), { message: /^output\/example is a link/ });
      assert.deepEqual(readdirSync(outside).sort(), before);
      assert.equal(readFileSync(join(outside, 'notes.txt'), 'utf8'), 'kept');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  async function expectRefusal(problem: RegExp): Promise<void> {
    const errors: string[] = [];
    const code = await main({
      argv: ['find-example'],
      runCommand: ({ argv }) => go(...argv),
      printError: (line) => errors.push(line),
    });
    assert.equal(code, 2);
    assert.deepEqual(lines, []);
    const message = errors.join('\n');
    assert.match(message, problem);
    assert.doesNotMatch(message, /Results (go to|in) |\$ npm run/);
    assert.equal(message.split(MOCK_REFUSED).length, 2);
    assert.ok(message.endsWith(`\n${MOCK_REFUSED}`));
    assert.ok(!existsSync(example('run.lock')));
  }

  it('refuses a link at output before creating a folder or lock in its target', async () => {
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(dir, 'output'));
    await expectRefusal(/^output is a link/);
    assert.deepEqual(readdirSync(outside), []);
  });

  it('refuses a directory at the results path before publishing any file or printing the transcript', async () => {
    const name = 'results-instagram-d880abea.jsonl';
    mkdirSync(example(name), { recursive: true });
    writeFileSync(example(name, 'notes'), 'kept');
    await expectRefusal(/Move output\/example\/results-instagram-d880abea\.jsonl away/);
    assert.deepEqual(readdirSync(example()), [name]);
    assert.equal(readFileSync(example(name, 'notes'), 'utf8'), 'kept');
  });

  it('reports a write failure without printing the successful example', { skip: process.getuid?.() === 0 }, async () => {
    mkdirSync(example('reports'), { recursive: true });
    chmodSync(example('reports'), 0o500);
    try {
      await expectRefusal(/Could not save the example: .*run find-example again\./);
    } finally {
      chmodSync(example('reports'), 0o700);
    }
  });

  it('replaces a link at a name it writes, and never writes through it', async () => {
    assert.equal(await go('find-example'), 0);
    const written = readdirSync(example(), { recursive: true, encoding: 'utf8' }).filter((name) => name !== 'reports').sort();
    const outside = mkdtempSync(join(tmpdir(), 'audience-outside-'));
    try {
      for (const [i, name] of written.entries()) {
        writeFileSync(join(outside, `${i}.txt`), 'kept');
        rmSync(example(name));
        symlinkSync(join(outside, `${i}.txt`), example(name));
      }
      lines = [];
      assert.equal(await go('find-example'), 0);
      assert.equal(`${lines.join('\n')}\n`, sample());
      for (const [i, name] of written.entries()) {
        assert.equal(readFileSync(join(outside, `${i}.txt`), 'utf8'), 'kept');
        assert.ok(lstatSync(example(name)).isFile(), name);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('what a run says after it stops', () => {
  let dir: string;
  let lines: string[];
  const print = (...args: string[]) => lines.push(onlyLine(args));
  const live = (...argv: string[]) => run({ argv: [...argv, '--max-credits', '5'], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print });
  const out = () => lines.join('\n');
  const resultsFile = () => join('output', readdirSync(join(dir, 'output')).find((name) => name.endsWith('.jsonl')) ?? '');
  const noAnswerOn = (ending: string) => (sent: Sent) => {
    if (sent.url.endsWith(ending)) {
      throw new TypeError('fetch failed');
    }
    return exampleApi(sent);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-stop-'));
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads the balance once, before the first paid call, when every call is answered', async () => {
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0);
    });
    assert.equal(accountReads, 1);
    await withApi(exampleApi, async () => {
      assert.equal(await live('reports', resultsFile(), '1'), 0);
    });
    assert.equal(accountReads, 1);
    assert.doesNotMatch(out(), /billing\.credits/);
  });

  it('after a paid call with no answer, prints what the balance says the run used', async () => {
    await withApi(exampleApi, async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 0);
    });
    await withApi(
      noAnswerOn('/report'),
      async () => {
        assert.equal(await live('reports', resultsFile(), '1'), 1);
      },
      [1000, 999],
    );
    assert.equal(accountReads, 2);
    assert.match(out(), /Credits this run: 0, and up to 1 more for calls that got no clear answer\./);
    assert.equal(lines.at(-1), 'billing.credits went from 1000 to 999 during this run: 1 credit used. Calls made with the same token by anything else in that time count too.');
  });

  it('says to check the balance when it cannot be read', async () => {
    await withApi(
      noAnswerOn('/search'),
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 1);
      },
      [Number.NaN],
    );
    assert.match(lines.at(-1) ?? '', /^Could not read billing\.credits from GET \/v1\/user\/info before the run, so the tool cannot say what those calls cost\. Check your balance before you run again\.$/);
  });

  it('says to run the same command again after an outage', async () => {
    await withApi(noAnswerOn('/search'), async () => {
      assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 1);
    });
    assert.match(out(), /Use the command below to carry on. It reads on from the next page, and pays for no page twice\./);
  });

  it('does not say to run again after an answer the tool cannot read, or a plan without the endpoint', async () => {
    await withApi(
      (sent) => (sent.url.endsWith('/search') ? { status: 200, body: { error: false } } : exampleApi(sent)),
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 1);
      },
    );
    assert.match(out(), /unexpected_response/);
    assert.doesNotMatch(out(), /Run the same command again|Once the problem above is fixed/);
    lines = [];
    await withApi(
      () => ({ status: 403, body: { error: true, code: 'feature_not_available', message: 'Not on your plan' } }),
      async () => {
        assert.equal(await live('find', 'instagram', '--gender', 'female=60'), 1);
      },
    );
    assert.match(out(), /Once the problem above is fixed, use the command below to continue\./);
    assert.doesNotMatch(out(), /Run the same command again/);
  });
});

describe('a count that stops halfway', () => {
  let dir: string;
  let lines: string[];
  const print = (...args: string[]) => lines.push(onlyLine(args));
  const go = (...argv: string[]) => run({ argv, env: {}, cwd: dir, print });
  const live = (...argv: string[]) => run({ argv: [...argv, '--max-credits', '5'], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print });
  const out = () => lines.join('\n');
  const countFiles = (folder: string) => (existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)).filter((name) => /^count-.*\.json$/.test(name)) : []);
  const stored = (folder: string): unknown => JSON.parse(readFileSync(join(dir, folder, countFiles(folder)[0] ?? ''), 'utf8'));
  const hasAudienceData = ({ body }: Sent) => (body as { filter: { influencer: { hasAudienceData: boolean } } }).filter.influencer.hasAudienceData;
  /** Answers each search with the next total. */
  const totals = (...next: number[]) => () => ({ status: 200, body: { error: false, total: next.shift(), lookalikes: [result(1)], directs: [] } });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-count-'));
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps the first total after Ctrl-C, pays only for the second search on a rerun, then counts afresh', async () => {
    let requests = await withApi(
      () => {
        process.emit('SIGINT');
        return totals(900)();
      },
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 130);
      },
    );
    assert.deepEqual(requests.map(hasAudienceData), [true]);
    assert.deepEqual(countFiles('output').length, 1);
    assert.deepEqual(Object.keys(stored('output') as object), ['market', 'withAudienceData', 'countedAt', 'saveDigest']);
    assert.equal((stored('output') as { withAudienceData: number }).withAudienceData, 900);
    assert.ok(!readdirSync(join(dir, 'output')).some((name) => name.endsWith('.lock') || name.endsWith('.tmp')));

    lines = [];
    requests = await withApi(totals(1000), async () => {
      assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 0);
    });
    assert.deepEqual(requests.map(hasAudienceData), [false]);
    assert.match(out(), /An earlier count of this market stopped after its first search, which found 900 creators with audience data at \S+\. This run makes only the second search\. To count both afresh, delete output\/count-tiktok-[0-9a-f]{8}\.json\./);
    assert.match(out(), /This run makes 1 search and reads its total \(up to 0\.15 credits each\): at most 0\.15 credits\./);
    assert.match(out(), /Creators with audience data: +900\nAll creators: +1,000/);
    assert.equal(lines.at(-1), 'Credits this run: 0.01.');
    assert.deepEqual(countFiles('output'), []);

    requests = await withApi(totals(800, 950), async () => {
      assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 0);
    });
    assert.deepEqual(requests.map(hasAudienceData), [true, false]);
  });

  it('keeps the first total when the second search gets no answer, and says a rerun makes only that search', async () => {
    const answers = [totals(900)];
    const requests = await withApi(
      () => {
        const answer = answers.shift();
        if (answer === undefined) {
          throw new TypeError('fetch failed');
        }
        return answer();
      },
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 1);
      },
      [1000, 999.99],
    );
    assert.deepEqual(requests.map(hasAudienceData), [true, false]);
    assert.match(out(), /Use the command below to carry on. It keeps the first total and makes only the second search\./);
    assert.match(out(), /\nCredits this run: 0\.01, and up to 0\.15 more for calls that got no clear answer\.\n/);
    assert.match(lines.at(-1) ?? '', /^billing\.credits went from 1000 to 999\.99/);
    assert.equal(countFiles('output').length, 1);
  });

  it('says to count again from the start when the first search fails, and keeps no file', async () => {
    await withApi(
      () => {
        throw new TypeError('fetch failed');
      },
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 1);
      },
    );
    assert.match(out(), /Use the command below to count the market\./);
    assert.match(out(), /\nCredits this run: 0, and up to 0\.15 more for calls that got no clear answer\.\n/);
    assert.deepEqual(countFiles('output'), []);
  });

  it('stops before anything is sent when the count file cannot be read', async () => {
    await withApi(
      () => {
        process.emit('SIGINT');
        return totals(900)();
      },
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 130);
      },
    );
    const [name = ''] = countFiles('output');
    writeFileSync(join(dir, 'output', name), '{"market":');
    const requests = await withApi(totals(1000), async () => {
      await assert.rejects(live('coverage', 'tiktok', '--followers', '10000+'), (error: unknown) => {
        assert.ok(error instanceof UsageError);
        assert.match(error.message, new RegExp(`is not JSON: .*Delete output/${name} to count the market from its first search\\.`));
        return true;
      });
    });
    assert.deepEqual(requests, []);
  });

  it('stops before the first search when the count cannot be saved, and says what to fix', async () => {
    const market = ['coverage', 'tiktok', '--followers', '10000+'];
    // The count file's name comes from the market, so a first count that stops on Ctrl-C names it.
    await withApi(
      () => {
        process.emit('SIGINT');
        return totals(900)();
      },
      async () => {
        assert.equal(await live(...market), 130);
      },
    );
    const [name = ''] = countFiles('output');
    rmSync(join(dir, 'output', name));
    mkdirSync(join(dir, 'output', `${name}.tmp`));
    for (const attempt of [1, 2]) {
      const requests = await withApi(totals(1000, 1000), async () => {
        await assert.rejects(live(...market), (error: unknown) => {
          assert.ok(error instanceof UsageError, `attempt ${attempt}`);
          assert.match(error.message, new RegExp(`^The run did not start: output/${escape(name)}\\.tmp is already there\\. .*Nothing was spent\\.`));
          assert.match(error.message, new RegExp(`move output/${escape(name)}\\.tmp away, then run the same command again\\.$`));
          return true;
        });
      });
      assert.deepEqual(requests, []);
    }
    // Mock counts keep their files in output/mock/, under the same name.
    mkdirSync(join(dir, 'output', 'mock', `${name}.tmp`), { recursive: true });
    await assert.rejects(go(...market), (error: unknown) => error instanceof UsageError && error.message.endsWith(`\n${MOCK_REFUSED}`));
  });

  it('never writes through a link or over a file it did not make at the name it saves the count to first', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'audience-outside-'));
    try {
      const kept = join(outside, 'notes.txt');
      writeFileSync(kept, 'kept');
      const countFile = countFileFor(join(dir, 'output', 'mock'), { platform: 'tiktok', location: undefined, followers: followersFrom('10000+') });
      mkdirSync(dirname(countFile), { recursive: true });
      symlinkSync(kept, `${countFile}.tmp`);
      const shown = `output/mock/${countFile.split('/').at(-1) ?? ''}.tmp`;
      await assert.rejects(go('coverage', 'tiktok', '--followers', '10000+'), (error: unknown) => {
        assert.ok(error instanceof UsageError);
        assert.match(error.message, new RegExp(`^The run did not start: ${escape(shown)} is already there\\.`));
        assert.match(error.message, new RegExp(`move ${escape(shown)} away, then run the same command again\\.\\n${escape(MOCK_REFUSED)}$`));
        return true;
      });
      assert.equal(readFileSync(kept, 'utf8'), 'kept');
      assert.equal(readlinkSync(`${countFile}.tmp`), kept);
      // A file of that name the tool did not make is kept as it is too.
      rmSync(`${countFile}.tmp`);
      writeFileSync(`${countFile}.tmp`, 'mine');
      await assert.rejects(go('coverage', 'tiktok', '--followers', '10000+'), /is already there/);
      assert.equal(readFileSync(`${countFile}.tmp`, 'utf8'), 'mine');
      // Once it is moved away, the count runs and leaves no file behind.
      rmSync(`${countFile}.tmp`);
      assert.equal(await go('coverage', 'tiktok', '--followers', '10000+'), 0);
      assert.ok(!existsSync(`${countFile}.tmp`));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('when the first total cannot be saved after its search, prints it and says to fix the folder before a rerun', async () => {
    let tmp = '';
    await withApi(
      () => {
        process.emit('SIGINT');
        return totals(900)();
      },
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 130);
      },
    );
    const [name = ''] = countFiles('output');
    rmSync(join(dir, 'output', name));
    tmp = join(dir, 'output', `${name}.tmp`);
    const requests = await withApi(
      () => {
        // The folder fills up after the check: the first search is answered, and its total cannot be saved.
        mkdirSync(tmp);
        return totals(700)();
      },
      async () => {
        assert.equal(await live('coverage', 'tiktok', '--followers', '10000+'), 1);
      },
    );
    assert.deepEqual(requests.map(hasAudienceData), [true]);
    assert.match(out(), new RegExp(`Stopped: could not write to output/${escape(name)}: `));
    assert.match(
      out(),
      new RegExp(`The first search found 700 creators with audience data, but the tool could not save that total, so a rerun pays for the first search again\\. Fix what keeps the tool from writing output/${escape(name)} first, then use the command below\\.`),
    );
    assert.doesNotMatch(out(), /Use the command below to count the market/);
  });

  it('lets one of two counts of the same market go, and a count of another market beside them', async () => {
    const requests = await withApi(totals(1, 2, 3, 4, 5, 6), async () => {
      const [first, second, other] = await Promise.allSettled([
        live('coverage', 'tiktok', '--followers', '10000+'),
        live('coverage', 'tiktok', '--followers', '10000+'),
        live('coverage', 'tiktok', '--followers', '20000+'),
      ]);
      assert.deepEqual(first, { status: 'fulfilled', value: 0 });
      assert.ok(second?.status === 'rejected' && second.reason instanceof UsageError);
      assert.match(second.status === 'rejected' ? String(second.reason.message) : '', /Another run \(process \d+, started \S+\) is using the output files: output\/count-tiktok-[0-9a-f]{8}\.lock is there\./);
      assert.deepEqual(other, { status: 'fulfilled', value: 0 });
    });
    assert.equal(requests.length, 4);
    assert.deepEqual(readdirSync(join(dir, 'output')), []);
  });

  it('keeps mock counts and counts with a token apart, and a mock count that stops ends with what a token run costs', async () => {
    await withApi(
      () => {
        process.emit('SIGINT');
        return totals(900)();
      },
      async () => {
        assert.equal(await live('coverage', 'instagram', '--followers', '10000+'), 130);
      },
    );
    assert.equal(countFiles('output').length, 1);
    lines = [];
    assert.equal(await go('coverage', 'instagram', '--followers', '10000+'), 0);
    assert.doesNotMatch(out(), /An earlier count/);
    assert.match(out(), /Creators with audience data: +6/);
    assert.deepEqual(countFiles('output/mock'), []);
    assert.equal(countFiles('output').length, 1);
  });
});
