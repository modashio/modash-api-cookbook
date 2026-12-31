import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { partition, uniqBy } from 'lodash-es';

/** A file of JSON lines with one row per key. A row written again replaces the earlier one. */
export interface Store<T> {
  get(key: string): T | undefined;
  all(): T[];
  /** Appends the rows in one write, so a page of posts is stored whole or not at all. */
  put(rows: T[]): void;
  /** Takes the rows that `goes` picks out of the file. Returns how many went. */
  remove(goes: (row: T) => boolean): number;
}

interface StoreOptions<T> {
  keyOf: (row: T) => string;
  /** The row in a parsed line, or undefined when the line does not hold one. */
  rowIn: (value: unknown) => T | undefined;
  /** `fresh` starts the file over (mock mode); `resume` keeps what is there. */
  mode: 'fresh' | 'resume';
}

export function openStore<T>(path: string, { keyOf, rowIn, mode }: StoreOptions<T>): Store<T> {
  if (mode === 'fresh' && existsSync(path)) {
    unlinkSync(path);
  }
  const rows = new Map((existsSync(path) ? oneLinePerKey(path, keyOf, rowIn) : []).map((row) => [keyOf(row), row]));
  return {
    get: (key) => rows.get(key),
    all: () => [...rows.values()],
    put(added) {
      if (added.length === 0) {
        return;
      }
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, added.map((row) => `${JSON.stringify(row)}\n`).join(''));
      for (const row of added) {
        rows.set(keyOf(row), row);
      }
    },
    remove(goes) {
      const gone = [...rows].filter(([, row]) => goes(row));
      if (gone.length === 0) {
        return 0;
      }
      for (const [key] of gone) {
        rows.delete(key);
      }
      const { unreadable } = linesIn(readFileSync(path, 'utf8'), keyOf, rowIn);
      writeAtomic(path, [...unreadable.map((l) => l.line), ...[...rows.values()].map((row) => JSON.stringify(row))].map((line) => `${line}\n`).join(''));
      return gone.length;
    },
  };
}

/** The rows in the file, the latest one per key, for a command that only reads. The file is left as it is. */
export function readStore<T>(path: string, { keyOf, rowIn }: Omit<StoreOptions<T>, 'mode'>): T[] {
  return existsSync(path) ? linesIn(readFileSync(path, 'utf8'), keyOf, rowIn).latest.map((l) => l.row) : [];
}

/**
 * Rewrites the file to whole lines, the latest one per key, and returns the rows in it. A line it cannot read stays,
 * so nothing the user wrote is lost, and the file ends in a line break, so the next row does not run into a line a
 * crash cut short.
 */
function oneLinePerKey<T>(path: string, keyOf: (row: T) => string, rowIn: (value: unknown) => T | undefined): T[] {
  const text = readFileSync(path, 'utf8');
  const { latest, unreadable } = linesIn(text, keyOf, rowIn);
  const rewritten = [...unreadable, ...latest].map((l) => `${l.line}\n`).join('');
  if (rewritten !== text) {
    writeAtomic(path, rewritten);
  }
  return latest.map((l) => l.row);
}

function linesIn<T>(text: string, keyOf: (row: T) => string, rowIn: (value: unknown) => T | undefined) {
  const lines = text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => ({ line, row: parsed(line, rowIn) }));
  const [readable, unreadable] = partition(lines, (l): l is { line: string; row: T } => l.row !== undefined);
  return { latest: uniqBy(readable.toReversed(), (l) => keyOf(l.row)).toReversed(), unreadable };
}

function parsed<T>(line: string, rowIn: (value: unknown) => T | undefined): T | undefined {
  try {
    return rowIn(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}
