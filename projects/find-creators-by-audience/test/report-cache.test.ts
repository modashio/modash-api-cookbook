import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { reportCache } from '../src/report-cache.js';
import { reportOf } from './fakes.js';

describe('the kept reports', () => {
  let dir: string;
  let warnings: string[];
  const cache = () => reportCache(dir, (line) => warnings.push(line));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-reports-'));
    warnings = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** The file a kept report for creator 1 on Instagram lives in. */
  const fileOfOne = () => {
    cache().set('instagram', '1', reportOf('1'));
    const [name = ''] = readdirSync(dir);
    return join(dir, name);
  };

  it('deletes a report file it cannot read and says so, so the report can be bought again', () => {
    const file = fileOfOne();
    writeFileSync(file, '{"userId": "1", "rep');
    assert.equal(cache().get('instagram', '1'), undefined);
    assert.match(warnings[0] ?? '', /is not a report this tool kept for 1, so it is deleted/);
    assert.equal(existsSync(file), false);
  });

  it('keeps a creator whose id holds a "/" in a file of its own', () => {
    cache().set('youtube', 'UC/a', reportOf('UC/a', 0.8));
    assert.equal(cache().get('youtube', 'UC/a')?.audience?.genders[0]?.weight, 0.8);
    assert.equal(readdirSync(dir).length, 1);
    assert.deepEqual(warnings, []);
  });

  it('keeps two YouTube ids that differ only in upper and lower case in two files, also where file names ignore case', () => {
    cache().set('youtube', 'UCabcDEF', reportOf('UCabcDEF', 0.9));
    cache().set('youtube', 'UCABCdef', reportOf('UCABCdef', 0.6));
    const names = readdirSync(dir).map((name) => name.toLowerCase());
    assert.equal(new Set(names).size, 2);
    assert.equal(cache().get('youtube', 'UCabcDEF')?.audience?.genders[0]?.weight, 0.9);
    assert.equal(cache().get('youtube', 'UCABCdef')?.audience?.genders[0]?.weight, 0.6);
    assert.deepEqual(warnings, []);
  });

  it('does not take a file that names another creator, or any other JSON, as a kept report', () => {
    const file = fileOfOne();
    writeFileSync(file, '{"hello":"world"}');
    assert.equal(cache().get('instagram', '1'), undefined);
    writeFileSync(file, JSON.stringify({ userId: '2', report: reportOf('2') }));
    assert.equal(cache().get('instagram', '1'), undefined);
    assert.equal(warnings.length, 2);
  });

  it('warns and goes on when a kept report\'s path is a folder', () => {
    const file = fileOfOne();
    rmSync(file);
    mkdirSync(file);
    writeFileSync(join(file, 'notes.txt'), 'kept');
    assert.equal(cache().get('instagram', '1'), undefined);
    assert.equal(warnings.length, 1);
    // A folder is never deleted with what is in it.
    assert.ok(existsSync(join(file, 'notes.txt')));
  });

  it('says before a run pays that the folder cannot be written to', () => {
    writeFileSync(join(dir, 'a-file'), '');
    assert.throws(() => reportCache(join(dir, 'a-file', 'reports'), () => {}).ready());
    assert.doesNotThrow(() => reportCache(join(dir, 'new', 'reports'), () => {}).ready());
  });
});

