import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type Held, type Lock, type LockStep, takeLock, takeoverFileOf } from '../src/lock.js';

const PROJECT = fileURLToPath(new URL('..', import.meta.url));
const LOCK_MODULE = fileURLToPath(new URL('../src/lock.ts', import.meta.url));

/** A process id that no running process has: one of a process that has ended. */
const endedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid ?? 0;
const activeStart = new Date().toISOString();
const holderText = (pid: number) => JSON.stringify({ pid, startedAt: pid === process.pid ? activeStart : '2026-01-10T09:00:00.000Z' });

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

  it('retries when the owner releases the lock just before the contender reads it', () => {
    const owner = takeLock(path, new Date());
    assert.ok(!('heldBy' in owner));
    const read = fs.readFileSync;
    let released = false;
    fs.readFileSync = new Proxy(read, {
      apply(target, receiver, args) {
        if (!released && args[0] === path) {
          released = true;
          owner.release();
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    syncBuiltinESMExports();
    try {
      const contender = takeLock(path, new Date());
      assert.ok(released);
      assert.ok(!('heldBy' in contender), 'the contender should acquire the released lock');
      assert.ok(existsSync(path));
      contender.release();
      assert.ok(!existsSync(path));
    } finally {
      fs.readFileSync = read;
      syncBuiltinESMExports();
      owner.release();
    }
  });

  it('refuses a dangling takeover link at acquisition even without a lock file', () => {
    const guard = takeoverFileOf(path);
    const missing = join(dir, 'missing');
    symlinkSync(missing, guard);
    assert.deepEqual(takeLock(path, new Date()), { heldBy: undefined, file: guard, running: true });
    assert.equal(readlinkSync(guard), missing);
    assert.ok(!existsSync(path));
  });

  it('takes a free lock, refuses a held one, and removes only its own lock on release', () => {
    const lock = takeLock(path, new Date());
    assert.ok(!('heldBy' in lock));
    const held = takeLock(path, new Date());
    assert.ok('heldBy' in held && held.heldBy?.pid === process.pid && held.file === path);
    writeFileSync(path, holderText(process.pid));
    lock.release();
    assert.ok(existsSync(path));
  });

  it('distinguishes an active owner from a reused pid and leaves an uncertain lock in place', { skip: !existsSync('/bin/ps') }, () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    try {
      assert.ok(child.pid);
      for (const startedAt of [new Date().toISOString(), 'bad date']) {
        const owner: string = JSON.stringify({ pid: child.pid, startedAt });
        writeFileSync(path, owner);
        assert.ok('heldBy' in takeLock(path, new Date()));
        assert.equal(readFileSync(path, 'utf8'), owner);
      }
      writeFileSync(path, JSON.stringify({ pid: child.pid, startedAt: '2020-01-01T00:00:00.000Z' }));
      const lock = takeLock(path, new Date());
      assert.ok(!('heldBy' in lock));
      assert.equal(lock.tookOverFrom?.pid, child.pid);
      lock.release();
    } finally {
      child.kill();
    }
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
    assert.deepEqual(held, { heldBy: { pid: process.pid, startedAt: activeStart }, file: takeoverFileOf(path), running: true });
    assert.equal(readFileSync(path, 'utf8'), stale);
  });

  it('refuses a takeover file left by a run that stopped, also when the lock is gone, and creates no lock', () => {
    const ended = endedPid();
    writeFileSync(takeoverFileOf(path), holderText(ended));
    assert.deepEqual(takeLock(path, new Date()), { heldBy: { pid: ended, startedAt: '2026-01-10T09:00:00.000Z' }, file: takeoverFileOf(path), running: false });
    assert.ok(!readdirSync(dir).includes(basename(path)));
    writeFileSync(path, holderText(endedPid()));
    assert.equal((takeLock(path, new Date()) as Held).file, takeoverFileOf(path));
  });

  it('refuses a takeover file that is empty, as a run may have just created it', () => {
    writeFileSync(takeoverFileOf(path), '');
    assert.deepEqual(takeLock(path, new Date()), { heldBy: undefined, file: takeoverFileOf(path), running: true });
    assert.ok(!existsSync(path));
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

/**
 * Two runs in every order: the slow run finds the stale lock, and at `step` it waits while `meanwhile` acts as the
 * other runs. Each run is a call of takeLock, with its own start time, so their lock texts differ.
 */
describe('a run that is slow to take over a stale lock', () => {
  let dir: string;
  let path: string;
  const start = Date.now();
  const at = (second: number) => new Date(start + second * 1000);
  const slowRun = (step: LockStep, meanwhile: () => void): Lock | Held =>
    takeLock(path, at(1), (reached) => {
      if (reached === step) {
        meanwhile();
      }
    });
  const take = (second: number): Lock => {
    const lock = takeLock(path, at(second));
    assert.ok(!('heldBy' in lock), `the run at second ${second} was refused`);
    return lock;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-lockorder-'));
    path = join(dir, 'run.lock');
    writeFileSync(path, holderText(endedPid()));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('leaves the lock of a run that took it after another took over and released it', () => {
    let newOwner = '';
    const slow = slowRun('stale-seen', () => {
      take(2).release();
      take(3);
      newOwner = readFileSync(path, 'utf8');
    });
    assert.ok('heldBy' in slow && slow.running && slow.file === path);
    assert.equal(readFileSync(path, 'utf8'), newOwner);
    assert.ok(!existsSync(takeoverFileOf(path)));
  });

  it('leaves a lock that a run has created and not yet written, and takes nothing', () => {
    const slow = slowRun('stale-seen', () => {
      take(2).release();
      writeFileSync(path, '', { flag: 'wx' });
    });
    assert.deepEqual(slow, { heldBy: undefined, file: path, running: true });
    assert.equal(readFileSync(path, 'utf8'), '');
  });

  it('takes a lock that is gone without removing anything, and the next run is refused', () => {
    const slow = slowRun('stale-seen', () => take(2).release());
    assert.ok(!('heldBy' in slow) && slow.tookOverFrom === undefined);
    const next = takeLock(path, at(3));
    assert.ok('heldBy' in next && next.heldBy?.startedAt === at(1).toISOString());
    slow.release();
    assert.ok(!existsSync(path));
  });

  it('keeps a run that starts while the takeover is going from taking the lock', () => {
    let during: Lock | Held | undefined;
    const slow = slowRun('guard-taken', () => {
      during = takeLock(path, at(2));
    });
    assert.ok(during !== undefined && 'heldBy' in during && during.file === takeoverFileOf(path));
    assert.ok(!('heldBy' in slow) && slow.tookOverFrom !== undefined);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).startedAt, at(1).toISOString());
  });

  it('refuses the stale lock a second slow run found once the first took it over', () => {
    let second: Lock | Held | undefined;
    const first = slowRun('stale-seen', () => {
      second = takeLock(path, at(2));
    });
    assert.ok(second !== undefined && !('heldBy' in second));
    assert.ok('heldBy' in first && first.running);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).startedAt, at(2).toISOString());
  });
});
