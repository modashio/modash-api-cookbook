import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { takeLock, takeoverFileOf } from '../src/lock.js';

const PROJECT = fileURLToPath(new URL('..', import.meta.url));
const LOCK_MODULE = fileURLToPath(new URL('../src/lock.ts', import.meta.url));

/** A process id that no running process has: one of a process that has ended. */
const endedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid ?? 0;
const holderText = (pid: number) => JSON.stringify({ pid, startedAt: '2026-01-10T09:00:00.000Z' });

/**
 * One racer: waits for `startAt`, takes the lock, and when it wins, holds it for 3 seconds while the other racers try,
 * so a racer that starts late still finds it held. It prints "won" when the lock file still holds its own text at the
 * end, "lost" when another racer removed or replaced it, and "held" when it was refused.
 */
const RACER = `
import { readFileSync } from 'node:fs';
import { takeLock } from ${JSON.stringify(LOCK_MODULE)};
const [path, startAt] = process.argv.slice(-2);
while (Date.now() < Number(startAt)) {}
const lock = takeLock(path, new Date());
if ('heldBy' in lock) {
  console.log('held');
} else {
  const mine = readFileSync(path, 'utf8');
  const until = Number(startAt) + 3000;
  while (Date.now() < until) {}
  let now = '';
  try { now = readFileSync(path, 'utf8'); } catch {}
  console.log(now === mine ? 'won' : 'lost');
  lock.release();
}
`;

function race(path: string, startAt: number): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', RACER, path, String(startAt)], { cwd: PROJECT });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? done(out.trim()) : fail(new Error(`racer exited ${code}: ${err}`))));
  });
}

describe('the lock file', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-lockfile-'));
    path = join(dir, 'run.lock');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('takes a free lock, refuses a held one, and removes only its own lock on release', () => {
    const lock = takeLock(path, new Date());
    assert.ok(!('heldBy' in lock));
    const held = takeLock(path, new Date());
    assert.ok('heldBy' in held && held.heldBy?.pid === process.pid && held.file === path);
    writeFileSync(path, holderText(process.pid));
    lock.release();
    assert.ok(existsSync(path));
  });

  it('takes over a lock whose run ended, and says from which run', () => {
    const ended = endedPid();
    writeFileSync(path, holderText(ended));
    const lock = takeLock(path, new Date());
    assert.ok(!('heldBy' in lock));
    assert.equal(lock.tookOverFrom?.pid, ended);
    assert.ok(!existsSync(takeoverFileOf(path)));
    lock.release();
    assert.ok(!existsSync(path));
  });

  it('leaves a stale lock alone while another run is taking it over, and names the takeover file', () => {
    const stale = holderText(endedPid());
    writeFileSync(path, stale);
    writeFileSync(takeoverFileOf(path), holderText(process.pid));
    const held = takeLock(path, new Date());
    assert.deepEqual(held, { heldBy: { pid: process.pid, startedAt: '2026-01-10T09:00:00.000Z' }, file: takeoverFileOf(path) });
    assert.equal(readFileSync(path, 'utf8'), stale);
  });

  it('lets exactly one of many runs take over the same stale lock at once, and no run removes the lock another took', { timeout: 120_000 }, async () => {
    for (let round = 0; round < 3; round += 1) {
      writeFileSync(path, holderText(endedPid()));
      const startAt = Date.now() + 3000;
      const outcomes = await Promise.all(Array.from({ length: 8 }, () => race(path, startAt)));
      assert.equal(outcomes.filter((outcome) => outcome === 'won').length, 1, `round ${round}: ${outcomes.join(', ')}`);
      assert.deepEqual(outcomes.filter((outcome) => outcome !== 'won' && outcome !== 'held'), [], `round ${round}: ${outcomes.join(', ')}`);
      assert.ok(!existsSync(path) && !existsSync(takeoverFileOf(path)));
    }
  });
});
