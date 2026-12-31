import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { run, untilInterrupted, UsageError } from '../src/run.js';

describe('command line', () => {
  let dir: string;
  let lines: string[];
  const print = (line: string) => lines.push(line);
  const go = (...argv: string[]) => run({ argv, env: {}, cwd: dir, print });
  const file = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return name;
  };
  const numbered = (n: number) => `email\n${Array.from({ length: n }, (_, i) => `user${i}@example.com`).join('\n')}\n`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-lookup-cli-'));
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lookup-example reproduces the sample output and the sample results', async () => {
    const sample = (name: string) => readFileSync(new URL(`../sample-output/${name}`, import.meta.url), 'utf8');
    assert.equal(await go('lookup-example'), 0);
    assert.equal(`${lines.join('\n')}\n`, sample('lookup-example.txt'));
    assert.equal(readFileSync(join(dir, 'output', 'mock-results.jsonl'), 'utf8'), sample('results.jsonl'));
  });

  it('lookup-example takes no file', async () => {
    await assert.rejects(go('lookup-example', 'list.csv'), /lookup-example takes no file: it uses emails\.example\.csv, got "list\.csv"/);
  });

  it('estimate needs no token and makes no call', async () => {
    assert.equal(await go('estimate', file('list.csv', numbered(2500))), 0);
    assert.deepEqual(lines, [
      'list.csv: 2,500 rows, 2,500 emails to check',
      [
        'Checking 2,500 emails takes 3 calls of up to 1,000 emails.',
        'It costs 0.02 credits per email that matches: 0 if none match, 50 if all do.',
        'Before each call the balance must cover 0.02 credits for every email in it: 20 credits for the largest call here.',
      ].join('\n'),
    ]);
  });

  it('runs in mock mode when no token is set, says so on the first line, and ends like every mock run', async () => {
    assert.equal(await go('lookup', file('list.csv', 'email\nbaker@example.com\n')), 0);
    assert.match(lines[0] ?? '', /^MODASH_API_TOKEN is not set, so this is mock mode: .* https:\/\/marketer\.modash\.io\/developer\.$/);
    assert.equal(lines.at(-1), 'Results in output/mock-results.jsonl. This was mock mode, so nothing was spent; a live run with these matches costs 0.02 credits.');
  });

  it('--mock keeps a run with a token off the network', async () => {
    file('list.csv', 'email\nbaker@example.com\n');
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('mock mode must not use the network');
    };
    try {
      assert.equal(await run({ argv: ['lookup', '--mock', 'list.csv'], env: { MODASH_API_TOKEN: 'test-token' }, cwd: dir, print }), 0);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.doesNotMatch(lines.join('\n'), /MODASH_API_TOKEN is not set/);
    assert.match(lines.at(-1) ?? '', /This was mock mode, so nothing was spent/);
  });

  it('treats an empty token, or one an editor left unexpanded, as no token', async () => {
    file('list.csv', 'email\nbaker@example.com\n');
    for (const token of ['', '  ', '${MODASH_API_TOKEN}']) {
      lines = [];
      assert.equal(await run({ argv: ['lookup', 'list.csv'], env: { MODASH_API_TOKEN: token }, cwd: dir, print }), 0);
      assert.match(lines[0] ?? '', /so this is mock mode/);
    }
  });

  it('refuses a token with a line break inside, without printing it, and trims one at the end', async () => {
    file('list.csv', 'email\nbaker@example.com\n');
    const withToken = (token: string) => run({ argv: ['lookup', '--mock', 'list.csv'], env: { MODASH_API_TOKEN: token }, cwd: dir, print });
    await assert.rejects(withToken('secret-part\nrest'), (error: Error) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /MODASH_API_TOKEN/);
      assert.doesNotMatch(error.message, /secret-part/);
      return true;
    });
    assert.equal(await withToken('test-token\n'), 0);
  });

  it('a mock run the budget stops says nothing was spent and that a rerun starts over', async () => {
    const name = file('list.csv', 'email\nbaker@example.com\ntechreviews@example.com\ntalent@agency.example\n');
    assert.equal(await go('lookup', '--mock', name, '--max-credits', '0.03'), 1);
    assert.equal(lines.at(-1), 'Mock mode: nothing was spent. A mock run starts over each time, so a rerun does not carry on from output/mock-results.jsonl.');
    assert.doesNotMatch(lines.join('\n'), /Credits this run|Run the same command again/);
  });

  it('the first Ctrl-C asks the run to stop after the call in progress, and a second signal from the same press is ignored', async () => {
    const said: string[] = [];
    const result = await untilInterrupted(
      async (shouldStop) => {
        assert.equal(shouldStop(), false);
        process.emit('SIGINT');
        process.emit('SIGINT');
        return shouldStop();
      },
      { onFirst: () => said.push('first'), onSecond: () => said.push('second') },
    );
    assert.equal(result, true);
    assert.deepEqual(said, ['first']);
    assert.equal(process.listenerCount('SIGINT'), 0);
  });

  it('names the columns a file has when the email column is missing, and reads the one --column names', async () => {
    const name = file('crm.csv', 'id,Contact Email\n1,baker@example.com\n');
    await assert.rejects(go('estimate', name), /crm\.csv has no column named "email"\. Its columns: id, contact email/);
    assert.equal(await go('estimate', name, '--column', 'contact email'), 0);
  });

  it('lists every problem at once, before anything is sent', async () => {
    await assert.rejects(
      go('sample', '--mock', 'missing.csv', '0', '--max-credits', 'lots'),
      (error: unknown) =>
        error instanceof UsageError &&
        /The sample size must be a whole number above 0, got "0"/.test(error.message) &&
        /--max-credits must be a number of 0\.02 or more, the hold of one email, got "lots"/.test(error.message) &&
        /could not read missing\.csv/.test(error.message),
    );
  });

  it('refuses a file with a value that is not an email, names each line, and writes nothing', async () => {
    file('list.csv', 'email\nbaker@example.com\nnot an email\n\nno-domain@\n');
    for (const command of ['estimate', 'lookup']) {
      await assert.rejects(
        go(command, 'list.csv'),
        (error: unknown) =>
          error instanceof UsageError &&
          /list\.csv has 2 values in the column "email" that are not an email address/.test(error.message) &&
          /line 3: "not an email"/.test(error.message) &&
          /line 5: "no-domain@"/.test(error.message),
      );
    }
    assert.equal(existsSync(join(dir, 'output')), false);
  });

  it('makes each call fit a budget below one full call, and refuses a budget that cannot cover one email', async () => {
    const name = file('list.csv', numbered(1000));
    assert.equal(await go('estimate', name, '--max-credits', '5'), 0);
    assert.match(lines.join('\n'), /Checking 1,000 emails takes 4 calls of up to 250 emails\./);
    lines = [];
    assert.equal(await go('lookup', '--mock', name, '--max-credits', '5'), 0);
    assert.match(lines.join('\n'), /Checked 1,000 emails/);
    for (const command of ['estimate', 'lookup']) {
      await assert.rejects(go(command, '--mock', name, '--max-credits', '0.01'), /--max-credits must be a number of 0\.02 or more/);
    }
    lines = [];
    // 0.035 covers one email, and the rest of the budget must be rounded down, not up, to stay within it.
    assert.equal(await go('lookup', '--mock', file('three.csv', 'email\nbaker@example.com\ntechreviews@example.com\n'), '--max-credits', '0.035'), 1);
    assert.match(lines.join('\n'), /Checked 1 email/);
  });

  it('sample takes a file and a number', async () => {
    file('list.csv', numbered(10));
    await assert.rejects(go('sample', 'list.csv'), /sample takes a file and a number, got "list\.csv"\./);
    await assert.rejects(go('lookup', 'list.csv', '5'), /lookup takes one file, got "list\.csv" "5"\./);
  });

  it('checks a sample and projects the rest of the file from it', async () => {
    const text = numbered(1000).replace('user500@example.com', 'baker@example.com');
    assert.equal(await go('sample', '--mock', file('list.csv', text), '4'), 0);
    const out = lines.join('\n');
    assert.match(out, /Sample: 4 emails, spread evenly across the file\./);
    assert.match(out, /Checked 4 emails: 1 with candidate accounts, 3 with no match\.\nA match shows that the account lists the email, not who owns it\. Verify each one/);
    assert.match(out, /1 of the 4 sample emails matched\. At that rate the other 996 emails would match about 249 and cost about 4\.98 credits \(19\.92 at most\)\./);
  });

  it('says so when the sample is not smaller than the file', async () => {
    assert.equal(await go('sample', '--mock', file('list.csv', numbered(3)), '10'), 0);
    assert.match(lines[0] ?? '', /\nSample: 10 is not fewer than the 3 emails in the file, so the whole file is used\.$/);
  });

  it('says a sample with no match does not rule the file out', async () => {
    assert.equal(await go('sample', file('list.csv', numbered(100)), '10'), 0);
    assert.match(lines.join('\n'), /None of the 10 sample emails matched\. A sample can miss the few emails that do match/);
  });

  it('prints the API call only for lookup-example', async () => {
    assert.equal(await go('lookup', '--mock', file('list.csv', 'email\nbaker@example.com\n')), 0);
    assert.doesNotMatch(lines.join('\n'), /^call /m);
    assert.ok(lines.every((line) => line !== ''));
    assert.match(lines.join('\n'), /instagram {2}@example_baker/);
  });

  it('prints the usage for -h and for an unknown command', async () => {
    assert.equal(await go('-h'), 0);
    assert.match(lines.join('\n'), /npm run lookup-example/);
    await assert.rejects(go('find'), /Unknown command "find"\. Use lookup-example or estimate or sample or lookup or delete-expired\./);
  });

  it('delete-expired needs no token, and deletes only what is past OUTPUT_RETENTION_DAYS', async () => {
    assert.equal(await run({ argv: ['lookup', file('list.csv', 'email\nbaker@example.com\n')], env: {}, cwd: dir, print, now: () => new Date('2026-01-01T00:00:00Z') }), 0);
    const path = join(dir, 'output', 'mock-results.jsonl');
    const deleteOn = (day: string) => run({ argv: ['delete-expired'], env: { OUTPUT_RETENTION_DAYS: '7' }, cwd: dir, print, now: () => new Date(day) });
    assert.equal(await deleteOn('2026-01-07T00:00:00Z'), 0);
    assert.equal(existsSync(path), true);
    assert.equal(await deleteOn('2026-01-08T00:00:00Z'), 0);
    assert.equal(existsSync(path), false);
    assert.equal(lines.at(-1), 'output/mock-results.jsonl: deleted 1 result older than 7 days.');
  });

  it('refuses a retention period that is not 1 to 365 whole days', async () => {
    for (const days of ['0', '1.5', '366', 'forever']) {
      await assert.rejects(run({ argv: ['delete-expired'], env: { OUTPUT_RETENTION_DAYS: days }, cwd: dir, print }), /OUTPUT_RETENTION_DAYS/);
    }
  });
});
