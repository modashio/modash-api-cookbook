import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { recoverJson, saveJson } from '../src/staged.js';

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
