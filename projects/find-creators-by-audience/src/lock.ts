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

/**
 * Takes the lock file at `path` for this process, so two runs never write the same files or buy the same report at
 * once. When another live run holds it, returns that run, or undefined when the file does not say which run it is. A
 * lock whose run is no longer alive is taken over.
 */
export function takeLock(path: string, startedAt: Date): Lock | { heldBy: Holder | undefined } {
  mkdirSync(dirname(path), { recursive: true });
  const mine = `${JSON.stringify({ pid: process.pid, startedAt: startedAt.toISOString() })}\n`;
  if (create(path, mine)) {
    return lockOn(path, mine, undefined);
  }
  const text = readOrEmpty(path);
  const holder = holderIn(text);
  if (holder === undefined || isAlive(holder.pid)) {
    return { heldBy: holder };
  }
  // Another run may take the same stale lock over at the same moment. The file is removed only while it still names
  // the dead run, and `create` lets one of the two win.
  if (readOrEmpty(path) === text) {
    rmSync(path, { force: true });
  }
  return create(path, mine) ? lockOn(path, mine, holder) : { heldBy: holderIn(readOrEmpty(path)) };
}

/** Creates the file only if it is not there. */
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
    // Only this run's own lock: another run may have taken over a lock this run held too long to look alive.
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
