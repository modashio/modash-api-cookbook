import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import * as z from 'zod';

const holderSchema = z.object({ pid: z.number().int().positive(), startedAt: z.string() });

/** The run a lock file names. */
type Holder = z.infer<typeof holderSchema>;

interface Lock {
  /** Removes the lock file, once. A run that ends by process.exit removes it too. */
  release(): void;
  /**
   * Set when this run took the lock over: from a run that is no longer alive, or, with `from` undefined, from a file
   * that names no run and is too old to be one being written.
   */
  tookOver: { from: Holder | undefined } | undefined;
}

/** A lock file that names no run, older than this, was left by a run that stopped before it could write it. */
export const UNREADABLE_LOCK_STALE_MS = 60_000;

/** A run stopped while it took over a stale lock, and its recovery file does not say which run it was. Only a person can tell that no run is active. */
export class LockRecoveryError extends Error {
  constructor(readonly file: string) {
    super(`Lock recovery was interrupted. If no run is active, delete ${file} and run the same command again.`);
  }
}

/**
 * Takes the lock file at `path` for this process, so two runs never write the same files at once. When another live
 * run holds it, returns that run, or undefined when the file does not say which run it is. A lock whose run is no
 * longer alive is taken over.
 */
export function takeLock(path: string, startedAt: Date): Lock | { heldBy: Holder | undefined } {
  path = resolve(path);
  mkdirSync(dirname(path), { recursive: true });
  const mine = `${JSON.stringify({ pid: process.pid, startedAt: startedAt.toISOString() })}\n`;
  if (create(path, mine)) {
    return lockOn(path, mine, undefined);
  }
  const text = readOrEmpty(path);
  const holder = holderIn(text);
  if (!isStale(path, holder, startedAt)) {
    return { heldBy: holder };
  }
  // Only one contender may check and remove a stale lock. Otherwise it could remove the next owner's lock.
  const recovery = takeRecovery(path, text, mine, startedAt);
  if ('heldBy' in recovery) {
    return recovery;
  }
  try {
    const current = readOrEmpty(path);
    if (current !== text || !isStale(path, holder, startedAt)) {
      return { heldBy: holderIn(current) };
    }
    rmSync(path, { force: true });
    return create(path, mine) ? lockOn(path, mine, { from: holder }) : { heldBy: holderIn(readOrEmpty(path)) };
  } finally {
    for (const file of recovery.files) {
      rmSync(file, { force: true });
    }
  }
}

/** A run may hold this many recovery files for one stale lock that died in turn before it ends with LockRecoveryError. */
const RECOVERY_SLOTS = 10;

/**
 * Makes this run the only one that may remove the stale lock that holds `text`. The recovery files are numbered, and
 * each is made once and never replaced, so no run deletes a file another live run owns. A run owns slot n when it made
 * it and every slot before it names a run that is provably dead. A slot that names no run and is too old to be being
 * written stops the takeover: only a person can tell that no run is active. Returns the files to delete when done.
 */
function takeRecovery(path: string, text: string, mine: string, now: Date): { files: string[] } | { heldBy: Holder | undefined } {
  const files: string[] = [];
  for (let slot = 0; slot < RECOVERY_SLOTS; slot += 1) {
    const file = recoveryFile(path, text, slot);
    files.push(file);
    if (create(file, mine)) {
      return { files };
    }
    const recovering = holderIn(readOrEmpty(file));
    if (recovering === undefined) {
      if (ageMs(file, now) > UNREADABLE_LOCK_STALE_MS) {
        throw new LockRecoveryError(file);
      }
      return { heldBy: undefined };
    }
    if (isAlive(recovering.pid)) {
      return { heldBy: recovering };
    }
  }
  throw new LockRecoveryError(recoveryFile(path, text, RECOVERY_SLOTS - 1));
}

/** The recovery file for one slot, named after the stale lock it is for: its text and when it was written. */
export function recoveryFile(path: string, text: string, slot: number): string {
  return `${path}.recovery-${createHash('sha256').update(`${text}\0${mtimeOf(path)}`).digest('hex').slice(0, 8)}-${slot}`;
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Creates the file with all of its text, only if it is not there. The text goes to a temporary file first, and a hard
 * link puts it in place in one step, so no other run ever reads the file empty or half written.
 */
function create(path: string, text: string): boolean {
  // A random name: a process killed here leaves its temp file, and a later process can get the same id.
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, text, { flag: 'wx' });
  try {
    linkSync(temp, path);
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') {
      return false;
    }
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** The lock files this process holds now, so a second run in the same process sees its own process id as alive. */
const held = new Set<string>();

function lockOn(path: string, mine: string, tookOver: Lock['tookOver']): Lock {
  held.add(path);
  const release = () => {
    process.off('exit', release);
    held.delete(path);
    // Only this run's own lock: another run may have taken over a lock this run held too long to look alive.
    if (readOrEmpty(path) === mine) {
      rmSync(path, { force: true });
    }
  };
  process.on('exit', release);
  return { release, tookOver };
}

function isStale(path: string, holder: Holder | undefined, now: Date): boolean {
  if (holder === undefined) {
    return ageMs(path, now) > UNREADABLE_LOCK_STALE_MS;
  }
  // This process's own id: alive while this process holds the lock, else left by an earlier process that got the same id.
  return holder.pid === process.pid ? !held.has(path) : !isAlive(holder.pid);
}

/** How long ago the file was last written. 0 when it cannot be read: it may be being written now. */
function ageMs(path: string, now: Date): number {
  try {
    return now.getTime() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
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

/**
 * Signal 0 checks that the process exists without touching it. EPERM means it exists and belongs to another user.
 * This process's own id in a recovery file is a run that ended without removing it: this process makes and removes its
 * recovery files in one step, and in a container every run can get the same id.
 */
function isAlive(pid: number): boolean {
  if (pid === process.pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === 'EPERM';
  }
}

const codeOf = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined);
