import assert from 'node:assert/strict';
import { chmodSync, closeSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { type Creator, creatorIn, creatorKey } from '../src/shortlist.js';
import { openStore, readRows, StoreWriteError } from '../src/store.js';
import { creator } from './fakes.js';

describe('the results file', () => {
  let dir: string;
  let path: string;
  const open = () => openStore<Creator>(path, { keyOf: creatorKey, rowIn: creatorIn });
  const fileRows = () =>
    readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .flatMap((line) => creatorIn(JSON.parse(line)) ?? []);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-store-'));
    path = join(dir, 'results.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads one row per creator without writing to the file, the later line winning, and skips a line it cannot read', () => {
    const text = [JSON.stringify(creator('1')), 'not json', JSON.stringify(creator('2')), JSON.stringify({ ...creator('1'), rank: 9 }), '{"cut'].join('\n');
    writeFileSync(path, text);
    chmodSync(path, 0o444);
    const fd = openSync(path, 'r');
    try {
      const before = fstatSync(fd);
      const rows = readRows<Creator>(path, { keyOf: creatorKey, rowIn: creatorIn });
      assert.deepEqual(rows.map((c) => [c.userId, c.rank]), [['1', 9], ['2', creator('2').rank]]);
      assert.equal(readFileSync(fd, 'utf8'), text);
      assert.equal(fstatSync(fd).mtimeMs, before.mtimeMs);
      assert.equal(statSync(path).ino, before.ino);
    } finally {
      closeSync(fd);
    }
  });

  it('moves a last line a crash cut short to a file of its own before it appends, so every line is a record', () => {
    writeFileSync(path, `${JSON.stringify(creator('1'))}\n{"platform":"instagram","userId":"2","use`);
    open().put([creator('3')]);
    assert.deepEqual(fileRows().map((c) => c.userId), ['1', '3']);
    assert.equal(readFileSync(path, 'utf8').split('\n').length, 3);
    assert.equal(readFileSync(`${path}.rejected`, 'utf8'), '{"platform":"instagram","userId":"2","use\n');
  });

  it('says which file it could not write to when an append fails', () => {
    const store = open();
    chmodSync(dir, 0o500);
    try {
      assert.throws(() => store.put([creator('1')]), (error: unknown) => error instanceof StoreWriteError && error.message.includes(path));
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('keeps a line a person wrote that is not a result', () => {
    writeFileSync(path, `a note to self\n${JSON.stringify(creator('1'))}\n`);
    const store = open();
    store.put([creator('1', 5)]);
    store.tidy();
    assert.equal(readFileSync(path, 'utf8'), `a note to self\n${JSON.stringify(creator('1', 5))}\n`);
  });

  it('keeps one line per creator, the latest, in the place of the first', () => {
    const store = open();
    store.put([creator('1'), creator('2')]);
    store.put([creator('1', 9)]);
    store.tidy();
    assert.deepEqual(fileRows().map((c) => [c.userId, c.rank]), [['1', 9], ['2', 1]]);
  });

  it('keeps creators an earlier search found, and gives each stored row by its key', () => {
    open().put([creator('1')]);
    open().put([creator('2')]);
    const store = open();
    assert.deepEqual(fileRows().map((c) => c.userId), ['1', '2']);
    assert.deepEqual(store.all().map((c) => c.userId), ['1', '2']);
    assert.equal(store.get(creatorKey(creator('2')))?.userId, '2');
    assert.equal(store.get('instagram:nobody'), undefined);
  });
});

