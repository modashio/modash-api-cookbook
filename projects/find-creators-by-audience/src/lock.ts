import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  heldBy: Holder | undefined;
  file: string;
}

/**
 * Takes the lock file at `path` for this process, so two runs never write the same files or buy the same report at
 * once. When another live run holds it, returns that run, or undefined when the file does not say which run it is. A
 * lock whose run is no longer alive is taken over.
 */
export function takeLock(path: string, startedAt: Date): Lock | Held {
  mkdirSync(dirname(path), { recursive: true });
  const mine = `${JSON.stringify({ pid: process.pid, startedAt: startedAt.toISOString() })}\n`;
  if (create(path, mine)) {
    return lockOn(path, mine, undefined);
  }
  const holder = holderIn(readOrEmpty(path));
  if (holder === undefined || isAlive(holder.pid)) {
    return { heldBy: holder, file: path };
  }
  return takeOver(path, mine);
}

/** The file a run creates before it removes a stale lock. Only the run that creates it may remove the lock. */
export const takeoverFileOf = (path: string): string => `${path}.takeover`;

/**
 * Removes a lock whose run is no longer alive, and takes the lock. Two runs can find the same stale lock at once, and
 * a check of the file followed by its removal would let the slower run remove the lock the faster one just took. So
 * the takeover file decides first: one run creates it, the other is refused as if the lock were held. While it is
 * there, no other run removes the lock, so the lock read here is the one removed. A takeover file left by a run that
 * ended halfway keeps every run out until it is deleted, and the refusal names it.
 */
function takeOver(path: string, mine: string): Lock | Held {
  const guard = takeoverFileOf(path);
  if (!create(guard, mine)) {
    return { heldBy: holderIn(readOrEmpty(guard)), file: guard };
  }
  try {
    const text = readOrEmpty(path);
    const holder = holderIn(text);
    if (text !== '' && (holder === undefined || isAlive(holder.pid))) {
      return { heldBy: holder, file: path };
    }
    rmSync(path, { force: true });
    return create(path, mine) ? lockOn(path, mine, holder) : { heldBy: holderIn(readOrEmpty(path)), file: path };
  } finally {
    rmSync(guard, { force: true });
  }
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

/** Signal 0 checks that the process exists without touching it. EPERM means it exists and belongs to another user. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return systemCode(error) === 'EPERM';
  }
}
