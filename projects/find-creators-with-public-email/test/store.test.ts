import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { type Creator, creatorIn, creatorKey } from '../src/creators.js';
import { openStore, StoreWriteError } from '../src/store.js';
import { creator } from './fakes.js';

describe('the results file', () => {
  let dir: string;
  let path: string;
  const open = (mode: 'fresh' | 'resume' = 'resume') => openStore<Creator>(path, { keyOf: creatorKey, rowIn: creatorIn, mode });
  const fileRows = () =>
    readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .flatMap((line) => creatorIn(JSON.parse(line)) ?? []);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-store-'));
    path = join(dir, 'results.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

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
    store.put([creator('1', null, { rank: 5 })]);
    store.tidy();
    assert.equal(readFileSync(path, 'utf8'), `a note to self\n${JSON.stringify(creator('1', null, { rank: 5 }))}\n`);
  });

  it('keeps one line per creator, the latest, in the place of the first', () => {
    const store = open();
    store.put([creator('1'), creator('2')]);
    store.put([creator('1', null, { rank: 9 })]);
    store.tidy();
    assert.deepEqual(fileRows().map((c) => [c.userId, c.rank]), [['1', 9], ['2', 1]]);
  });

  it('gives every row back, one per creator, in the order each was first written', () => {
    const store = open();
    store.put([creator('1'), creator('2')]);
    store.put([creator('1', ['a@example.com'])]);
    assert.deepEqual(store.rows().map((c) => [c.userId, c.emails]), [['1', ['a@example.com']], ['2', null]]);
  });

  it('keeps creators an earlier search found, and starts over only in fresh mode', () => {
    open().put([creator('1')]);
    open().put([creator('2')]);
    open();
    assert.deepEqual(fileRows().map((c) => c.userId), ['1', '2']);
    open('fresh');
    assert.equal(existsSync(path), false);
  });
});

