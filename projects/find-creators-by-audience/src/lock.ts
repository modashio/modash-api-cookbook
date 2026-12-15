import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import * as z from 'zod';

import { systemCode } from './error-message.js';

const holderSchema = z.object({ pid: z.number().int().positive(), startedAt: z.string() });

/** The run a lock file names. */
export type Holder = z.infer<typeof holderSchema>;

export interface Lock {
  /** Removes the lock file, once. A run that ends by process.exit removes it too. */
  release(): void;
  /** The run that held the lock and is no longer running, when this run took the lock over from it. */
  tookOverFrom: Holder | undefined;
}

/** The lock was not taken. `file` is the file that keeps this run out: the lock, or the takeover file beside it. */
export interface Held {
  /** The run the file names, or undefined when the file is empty or the tool cannot read it. */
  heldBy: Holder | undefined;
  file: string;
  /** False when the file names a run that is no longer running: only a person can tell that it is safe to delete. */
  running: boolean;
}

/** The points where a test can let another run act, to check every order of two runs. */
export type LockStep = 'stale-seen' | 'guard-taken';

/**
 * Takes the lock file at `path` for this process, so two runs never write the same files or buy the same report at
 * once. A lock whose run is no longer alive is taken over. Every other lock is respected: one held by a live run, one
 * whose run the file does not name, and a takeover file beside it.
 */
export function takeLock(path: string, startedAt: Date, pause: (step: LockStep) => void = () => {}): Lock | Held {
  mkdirSync(dirname(path), { recursive: true });
  const mine = `${JSON.stringify({ pid: process.pid, startedAt: startedAt.toISOString() })}\n`;
  const guard = takeoverFileOf(path);
  // A lock released between the create and the read is free again, so the create is tried once more.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const guarded = heldIn(guard);
    if (guarded !== undefined) {
      return guarded;
    }
    if (create(path, mine)) {
      return lockOn(path, mine, undefined);
    }
    const holder = heldIn(path);
    if (holder?.running === true) {
      return holder;
    }
    if (holder !== undefined) {
      pause('stale-seen');
      return takeOver(path, guard, mine, pause);
    }
  }
  return { heldBy: undefined, file: path, running: true };
}

export function blockingLock(path: string): Held | undefined {
  const guard = heldIn(takeoverFileOf(path));
  if (guard) {
    return guard;
  }
  const holder = heldIn(path);
  return holder?.running ? holder : undefined;
}

/** The file a run creates before it removes a stale lock. Only the run that creates it may remove the lock. */
export const takeoverFileOf = (path: string): string => `${path}.takeover`;

/**
 * Removes a lock whose run is no longer alive, and takes the lock. Two runs can find the same stale lock at once, and
 * a check of the file followed by its removal would let the slower run remove the lock the faster one just took. So
 * the takeover file decides first: one run creates it, the other is refused as if the lock were held. While it is
 * there, no other run removes the lock, so the lock read here is the one removed. Under it, the lock is read again:
 * only a lock that names a run that is no longer alive is removed. A lock that is gone is created without removing
 * anything, and an empty one, which a run may have just created, or one the tool cannot read, is left alone.
 */
function takeOver(path: string, guard: string, mine: string, pause: (step: LockStep) => void): Lock | Held {
  if (!create(guard, mine)) {
    return heldIn(guard) ?? { heldBy: undefined, file: guard, running: true };
  }
  try {
    pause('guard-taken');
    const holder = heldIn(path);
    if (holder?.running === true) {
      return holder;
    }
    if (holder !== undefined) {
      rmSync(path, { force: true });
    }
    return create(path, mine) ? lockOn(path, mine, holder?.heldBy) : (heldIn(path) ?? { heldBy: undefined, file: path, running: true });
  } finally {
    rmSync(guard, { force: true });
  }
}

/** The run that `file` names, or undefined when there is no file. An empty file or one the tool cannot read counts as running. */
function heldIn(file: string): Held | undefined {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    // ENOENT also occurs for a dangling link. Only a vacant name lets the contender retry.
    if (systemCode(error) === 'ENOENT') {
      try {
        if (lstatSync(file, { throwIfNoEntry: false }) === undefined) {
          return undefined;
        }
      } catch {
        // If the directory became unreadable, treat the lock as held.
      }
    }
    return { heldBy: undefined, file, running: true };
  }
  const heldBy = holderIn(text);
  return { heldBy, file, running: heldBy === undefined || isAlive(heldBy) };
}

function create(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { flag: 'wx' });
    return true;
  } catch (error) {
    if (systemCode(error) === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

function lockOn(path: string, mine: string, tookOverFrom: Holder | undefined): Lock {
  const release = () => {
    process.off('exit', release);
    // Only this run's own lock. While this process is alive, no other run takes the lock over, so it is still this run's.
    if (readOrEmpty(path) === mine) {
      try {
        rmSync(path, { force: true });
      } catch {
        // A folder that can no longer be written to keeps the file. Its process is gone, so the next run takes it over.
      }
    }
  };
  process.on('exit', release);
  return { release, tookOverFrom };
}

function readOrEmpty(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function holderIn(text: string): Holder | undefined {
  try {
    return holderSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** Signal 0 detects a dead process. A newer process with the same id cannot own an older lock. */
function isAlive({ pid, startedAt }: Holder): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return systemCode(error) !== 'ESRCH';
  }
  const locked = Date.parse(startedAt);
  if (!Number.isFinite(locked) || new Date(locked).toISOString() !== startedAt) {
    return true;
  }
  try {
    // ps gives whole seconds. A start in the same second is inconclusive, so leave that lock alone.
    const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      env: { LC_ALL: 'C', TZ: 'UTC0' }, encoding: 'utf8', stdio: 'pipe', timeout: 1000,
    });
    const born = Date.parse(`${start.trim()} UTC`);
    return !Number.isFinite(born) || born <= locked || born > Date.now();
  } catch {
    // No reliable process start time on this system.
    return true;
  }
}
