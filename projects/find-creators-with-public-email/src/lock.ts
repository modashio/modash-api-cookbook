import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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

/**
 * Takes the lock file at `path` for this process, so two runs never write the same files at once. When another live
 * run holds it, returns that run, or undefined when the file does not say which run it is. A lock whose run is no
 * longer alive is taken over.
 */
export function takeLock(path: string, startedAt: Date): Lock | { heldBy: Holder | undefined } {
  mkdirSync(dirname(path), { recursive: true });
  const mine = `${JSON.stringify({ pid: process.pid, startedAt: startedAt.toISOString() })}\n`;
  if (create(path, mine)) {
    return lockOn(path, mine, undefined);
  }
  const text = readOrEmpty(path);
  const holder = holderIn(text);
  const stale = holder === undefined ? ageMs(path, startedAt) > UNREADABLE_LOCK_STALE_MS : !isAlive(holder.pid);
  if (!stale) {
    return { heldBy: holder };
  }
  // Another run may take the same stale lock over at the same moment. The file is removed only while it still names
  // the dead run, and `create` lets one of the two win.
  if (readOrEmpty(path) === text) {
    rmSync(path, { force: true });
  }
  return create(path, mine) ? lockOn(path, mine, { from: holder }) : { heldBy: holderIn(readOrEmpty(path)) };
}

/** Creates the file only if it is not there. */
function create(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { flag: 'wx' });
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

function lockOn(path: string, mine: string, tookOver: Lock['tookOver']): Lock {
  const release = () => {
    process.off('exit', release);
    // Only this run's own lock: another run may have taken over a lock this run held too long to look alive.
    if (readOrEmpty(path) === mine) {
      rmSync(path, { force: true });
    }
  };
  process.on('exit', release);
  return { release, tookOver };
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
 * This process's own id in the file is a run that ended without removing it: in a container every run can get the same id.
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
