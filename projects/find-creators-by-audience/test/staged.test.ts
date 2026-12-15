import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { fstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { recoverJson, saveJson, stagedJson } from '../src/staged.js';

it('leaves unrelated, incomplete, stale and linked temporary files alone', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'audience-save-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'answer.json');
  const tmp = `${path}.tmp`;
  writeFileSync(path, 'old');
  saveJson(path, { count: 12 });
  renameSync(path, tmp);
  const staged = readFileSync(tmp, 'utf8');
  writeFileSync(path, 'newer');
  recoverJson(path, () => true);
  assert.equal(readFileSync(path, 'utf8'), 'newer');
  writeFileSync(path, 'old');
  recoverJson(path, () => false);
  assert.equal(readFileSync(path, 'utf8'), 'old');
  for (const data of ['{"count":12}', staged.slice(0, -4), staged.replace('12', '13')]) {
    writeFileSync(tmp, data);
    recoverJson(path, () => true);
    assert.equal(readFileSync(tmp, 'utf8'), data);
  }
  renameSync(tmp, join(dir, 'other'));
  writeFileSync(join(dir, 'other'), staged);
  symlinkSync(join(dir, 'other'), tmp);
  recoverJson(path, () => true);
  assert.equal(readFileSync(path, 'utf8'), 'old');
  assert.throws(() => saveJson(path, { count: 13 }), { code: 'EEXIST' });
  assert.equal(readFileSync(tmp, 'utf8'), staged);
});

it('reads the opened temporary and previous files even if their names are replaced before reading', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'audience-save-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'answer.json');
  const tmp = `${path}.tmp`;
  writeFileSync(path, 'old');
  saveJson(path, { count: 12 });
  renameSync(path, tmp);
  writeFileSync(path, 'old');

  const read = fs.readFileSync;
  const names = [tmp, path];
  const descriptors: number[] = [];
  const mock = t.mock.method(fs, 'readFileSync', (file: string | number) => {
    const name = names.shift();
    assert.ok(name);
    renameSync(name, `${name}.moved`);
    writeFileSync(name, 'replacement');
    if (typeof file === 'number') {
      descriptors.push(file);
    }
    return read(file);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(stagedJson(path), { count: 12 });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(descriptors.length, 2);
  for (const fd of descriptors) {
    assert.throws(() => fstatSync(fd), { code: 'EBADF' });
  }
});

it('ignores a missing or nonregular temporary file and never follows a linked destination', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'audience-save-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'answer.json');
  const tmp = `${path}.tmp`;
  assert.equal(stagedJson(path), undefined);
  mkdirSync(tmp);
  assert.equal(stagedJson(path), undefined);
  rmSync(tmp, { recursive: true });
  saveJson(path, { count: 12 });
  renameSync(path, tmp);
  const other = join(dir, 'other');
  writeFileSync(other, 'untouched');
  symlinkSync(other, path);
  assert.deepEqual(stagedJson(path), { count: 12 });
  assert.throws(() => recoverJson(path, () => true), /not a regular file/);
  assert.equal(readFileSync(other, 'utf8'), 'untouched');
});

it('keeps a staged answer when a Unix socket blocks its destination', { skip: process.platform === 'win32' }, async (t) => {
  // Unix socket names have a short length limit, so avoid a long system temp path.
  const dir = mkdtempSync('/tmp/audience-save-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'answer.json');
  saveJson(path, { count: 12 });
  renameSync(path, `${path}.tmp`);
  const server = createServer().listen(path);
  try {
    await once(server, 'listening');
    assert.deepEqual(stagedJson(path), { count: 12 });
    assert.throws(() => recoverJson(path, () => true), /not a regular file\. Move it away to recover/);
    assert.ok(fs.lstatSync(path).isSocket());
  } finally {
    await server[Symbol.asyncDispose]();
  }
  recoverJson(path, () => true);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).count, 12);
});
