import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { LockRecoveryError, recoveryFile, takeLock } from '../src/lock.js';

async function askAll(contenders: ChildProcess[], command: string) {
  const replies = contenders.map((child) => once(child, 'message'));
  for (const child of contenders) {
    child.send(command);
  }
  return (await Promise.all(replies)).map(([reply]) => reply);
}

it('only one process can take over a dead run, even when several start together', { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'email-lock-'));
  const path = join(dir, 'run.lock');
  const contenders = Array.from({ length: 6 }, () => fork(new URL('./lock-contender.ts', import.meta.url), [path], { execArgv: ['--import', 'tsx'] }));
  t.after(() => {
    for (const child of contenders) {
      child.kill();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  await Promise.all(contenders.map((child) => once(child, 'message')));
  for (let trial = 0; trial < 30; trial += 1) {
    if (trial % 2 === 0) {
      writeFileSync(path, JSON.stringify({ pid: 2 ** 30, startedAt: '2026-01-01T00:00:00.000Z' }), { flag: 'wx' });
    } else {
      writeFileSync(path, '', { flag: 'wx' });
      utimesSync(path, 1, 1);
    }
    const results = await askAll(contenders, 'take');
    assert.equal(results.filter(Boolean).length, 1);
    await askAll(contenders, 'release');
  }
});

const deadRun = JSON.stringify({ pid: 2 ** 30, startedAt: '2026-01-01T00:00:00.000Z' });

function lockDir(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'email-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'run.lock');
}

it('takes over when the run that was recovering the stale lock is dead too, and leaves no recovery file', (t) => {
  const path = lockDir(t);
  writeFileSync(path, deadRun);
  writeFileSync(recoveryFile(path, deadRun, 0), deadRun);
  const lock = takeLock(path, new Date());
  assert.ok('release' in lock);
  assert.deepEqual(lock.tookOver, { from: { pid: 2 ** 30, startedAt: '2026-01-01T00:00:00.000Z' } });
  assert.deepEqual(readdirSync(dirname(path)), ['run.lock']);
  lock.release();
});

it('does not take over while a live run is recovering the stale lock, and keeps its recovery file', (t) => {
  const path = lockDir(t);
  writeFileSync(path, deadRun);
  const live = JSON.stringify({ pid: process.ppid, startedAt: '2026-01-01T00:00:00.000Z' });
  const recovery = recoveryFile(path, deadRun, 0);
  writeFileSync(recovery, live);
  assert.deepEqual(takeLock(path, new Date()), { heldBy: { pid: process.ppid, startedAt: '2026-01-01T00:00:00.000Z' } });
  assert.equal(readFileSync(recovery, 'utf8'), live);
  assert.equal(readFileSync(path, 'utf8'), deadRun);
});

it('waits on a recovery file that names no run while it may still be being written', (t) => {
  const path = lockDir(t);
  writeFileSync(path, deadRun);
  writeFileSync(recoveryFile(path, deadRun, 0), '');
  assert.deepEqual(takeLock(path, new Date()), { heldBy: undefined });
});

it('names the recovery file when it names no run and is too old to be being written, and deletes nothing', (t) => {
  const path = lockDir(t);
  writeFileSync(path, deadRun);
  const recovery = recoveryFile(path, deadRun, 0);
  writeFileSync(recovery, '');
  utimesSync(recovery, 1, 1);
  assert.throws(
    () => takeLock(path, new Date()),
    (error) => error instanceof LockRecoveryError && error.file === recovery && /If no run is active, delete .*run\.lock\.recovery-[0-9a-f]{8}-0 and run the same command again/.test(error.message),
  );
  assert.ok(existsSync(recovery));
  assert.equal(readFileSync(path, 'utf8'), deadRun);
});

it('only one process takes over when the run that was recovering the stale lock is dead too, even when several start together', { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'email-lock-'));
  const path = join(dir, 'run.lock');
  const contenders = Array.from({ length: 6 }, () => fork(new URL('./lock-contender.ts', import.meta.url), [path], { execArgv: ['--import', 'tsx'] }));
  t.after(() => {
    for (const child of contenders) {
      child.kill();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  await Promise.all(contenders.map((child) => once(child, 'message')));
  for (let trial = 0; trial < 20; trial += 1) {
    writeFileSync(path, deadRun, { flag: 'wx' });
    writeFileSync(recoveryFile(path, deadRun, 0), deadRun, { flag: 'wx' });
    const results = await askAll(contenders, 'take');
    assert.equal(results.filter(Boolean).length, 1);
    await askAll(contenders, 'release');
    assert.deepEqual(readdirSync(dir), []);
  }
});

it('never shows another process a lock file without its text, so a run paused while it writes the lock cannot share it', { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'email-lock-'));
  const path = join(dir, 'run.lock');
  const slow = fork(new URL('./lock-slow-writer.ts', import.meta.url), [path], { execArgv: ['--import', 'tsx'] });
  let mine: ReturnType<typeof takeLock> | undefined;
  t.after(() => {
    if (mine !== undefined && 'release' in mine) {
      mine.release();
    }
    slow.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const [opened] = await once(slow, 'message');
  assert.equal(opened, 'open');
  // The paused run's text is not in place yet, so there is no lock file, not even an empty one to take over as stale.
  assert.equal(existsSync(path), false);
  mine = takeLock(path, new Date());
  assert.ok('release' in mine);
  const answer = once(slow, 'message');
  writeFileSync(`${path}.proceed`, '');
  const [{ took }] = (await answer) as [{ took: boolean }];
  assert.equal(took, false);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, process.pid);
});

it('refuses a second run in the same process while the first holds the lock, and takes a lock this process id left before', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'email-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'run.lock');
  const first = takeLock(path, new Date('2026-01-01T00:00:00.000Z'));
  assert.ok('release' in first);
  const second = takeLock(path, new Date('2026-01-01T00:00:01.000Z'));
  assert.deepEqual(second, { heldBy: { pid: process.pid, startedAt: '2026-01-01T00:00:00.000Z' } });
  first.release();
  assert.deepEqual(readdirSync(dir), []);
  // A lock with this process id that this process does not hold was left by an earlier process that got the same id.
  writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: '2025-01-01T00:00:00.000Z' }));
  const third = takeLock(path, new Date());
  assert.ok('release' in third);
  assert.deepEqual(third.tookOver, { from: { pid: process.pid, startedAt: '2025-01-01T00:00:00.000Z' } });
  third.release();
  assert.deepEqual(readdirSync(dir), []);
});

it('takes the lock when a killed process left its temp file and this process got the same id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'email-lock-'));
  try {
    const path = join(dir, 'run.lock');
    writeFileSync(`${path}.${process.pid}-0.tmp`, '');
    const lock = takeLock(path, new Date());
    assert.ok('release' in lock);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, process.pid);
    lock.release();
    assert.deepEqual(readdirSync(dir), [`run.lock.${process.pid}-0.tmp`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
