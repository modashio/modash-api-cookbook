import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { reportCache } from '../src/report-cache.js';
import { deleteExpired } from '../src/retention.js';
import { UsageError } from '../src/args.js';
import { run } from '../src/run.js';
import { reportOf } from './fakes.js';

const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-01-05T00:00:00.000Z';
const on = (day: string, days = 10) => ({ days, now: new Date(`2026-01-${day}T00:00:00.000Z`) });

describe('the retention period', () => {
  let dir: string;
  let output: string;
  const base = 'results-instagram-1a2b3c4d';
  const write = (name: string, ...rows: object[]) => writeFileSync(join(output, name), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  const left = () => readdirSync(output).sort();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-retention-'));
    output = join(dir, 'output');
    mkdirSync(output);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('deletes all files of a search on the day its oldest record is past the period, and no other file', () => {
    write(`${base}.jsonl`, { capturedAt: NEW }, { capturedAt: OLD });
    write(`${base}.search.json`, { progress: {} });
    write(`${base}.jsonl.rejected`, { capturedAt: NEW });
    write('results-instagram-ffffffff.jsonl', { capturedAt: NEW });
    write('notes.jsonl', { hello: 'world' });
    assert.equal(deleteExpired(output, on('10')), 0);
    assert.equal(deleteExpired(output, on('11')), 3);
    assert.deepEqual(left(), ['notes.jsonl', 'results-instagram-ffffffff.jsonl']);
  });

  it('counts a saved page that is not in the results file yet', () => {
    write(`${base}.recovery.json`, { pending: [{ capturedAt: OLD }] });
    assert.equal(deleteExpired(output, on('10')), 0);
    assert.equal(deleteExpired(output, on('11')), 1);
  });

  it('deletes a record with no date', () => {
    write(`${base}.jsonl`, { capturedAt: NEW }, { userId: '1' });
    assert.equal(deleteExpired(output, on('06')), 1);
  });

  it('counts a search with no creators from its last write', () => {
    write(`${base}.search.json`, { progress: {} });
    utimesSync(join(output, `${base}.search.json`), new Date(OLD), new Date(OLD));
    assert.equal(deleteExpired(output, on('10')), 0);
    assert.equal(deleteExpired(output, on('11')), 1);
  });

  it('deletes a saved report by its own date, and leaves other files in the folder', () => {
    const reports = join(output, 'reports');
    const cache = reportCache(reports, () => {});
    cache.set('instagram', '1', { ...reportOf('1'), capturedAt: OLD });
    cache.set('instagram', '2', { ...reportOf('2'), capturedAt: NEW });
    writeFileSync(join(reports, 'notes.json'), '{}');
    assert.equal(deleteExpired(output, on('11')), 1);
    assert.equal(cache.get('instagram', '1'), undefined);
    assert.equal(cache.get('instagram', '2')?.capturedAt, NEW);
    assert.ok(existsSync(join(reports, 'notes.json')));
  });

  it('delete-expired needs no token, says what it deleted, and leaves no lock', async () => {
    write(`${base}.jsonl`, { capturedAt: OLD });
    const lines: string[] = [];
    const go = (day: string, env = {}, argv = ['delete-expired']) => run({ argv, env, cwd: dir, print: (line) => lines.push(line), now: on(day).now });
    const env = { OUTPUT_RETENTION_DAYS: '10' };
    assert.equal(await go('10', env), 0);
    assert.equal(await go('11', env), 0);
    assert.deepEqual(lines, ['Deleted 0 files in output/ with data read 10 days ago or more.', 'Deleted 1 file in output/ with data read 10 days ago or more.']);
    assert.deepEqual(left(), []);
    for (const days of ['0', '1.5', '366', 'forever']) {
      await assert.rejects(go('11', { OUTPUT_RETENTION_DAYS: days }), (error) => error instanceof UsageError && /from 1 to 365/.test(error.message));
    }
    await assert.rejects(go('11', env, ['delete-expired', 'x']), UsageError);
  });
});
