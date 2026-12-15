import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { partition } from 'lodash-es';

import { reason } from './error-message.js';

/** The results file, or a file beside it, could not be written to after the run started. */
export class StoreWriteError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
    /** The file that took what `path` did not, so nothing is lost. Undefined when no file did. */
    readonly savedTo?: string,
  ) {
    super(`could not write to ${path}: ${reason(cause)}`, { cause });
    this.name = 'StoreWriteError';
  }
}

/** A file of JSON lines with one row per key. A row written again replaces the earlier one. */
export interface Store<T> {
  /** Appends the rows in one write, so a page of results is stored whole or not at all. Throws a StoreWriteError. */
  put(rows: T[]): void;
  /** Rewrites the file to one line per key, so a row that `put` replaced is not left in it twice. Throws a StoreWriteError. */
  tidy(): void;
  get(key: string): T | undefined;
  /** Every stored row, in the order they were first stored. */
  all(): T[];
}

export interface StoreOptions<T> {
  keyOf: (row: T) => string;
  /** The row in a parsed line, or undefined when the line does not hold one. */
  rowIn: (value: unknown) => T | undefined;
}

/** Throws when the file's folder cannot be created or written to, so a run finds out before it pays for anything. */
export function openStore<T>(path: string, { keyOf, rowIn }: StoreOptions<T>): Store<T> {
  mkdirSync(dirname(path), { recursive: true });
  accessSync(dirname(path), constants.W_OK);
  if (existsSync(path)) {
    accessSync(path, constants.W_OK);
  }
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => ({ line, row: parsed(line, rowIn) }));
  // A last line with no line break that the tool cannot read was cut short by a crash. It goes to a file of its own,
  // so the results file stays one record per line.
  const last = lines.at(-1);
  if (last !== undefined && last.row === undefined && !text.endsWith('\n')) {
    appendFileSync(`${path}.rejected`, `${last.line}\n`);
    lines.pop();
  }
  const [readable, unreadable] = partition(lines, (l): l is { line: string; row: T } => l.row !== undefined);
  // A Map keeps a key where it was first set, so a row written again takes the place of the earlier one.
  const rows = new Map(readable.map(({ row }) => [keyOf(row), row]));

  /** Any other line the tool cannot read stays, so nothing the user wrote is lost. */
  const whole = () => [...unreadable.map((l) => l.line), ...[...rows.values()].map((row) => JSON.stringify(row))].map((line) => `${line}\n`).join('');
  const tidy = () => {
    try {
      if (existsSync(path) && readFileSync(path, 'utf8') !== whole()) {
        writeAtomic(path, whole());
      }
    } catch (error) {
      throw new StoreWriteError(path, error);
    }
  };
  // Before the first append: the file must end in a line break, or the next row runs into a line a crash cut short.
  tidy();

  return {
    put(added) {
      if (added.length === 0) {
        return;
      }
      try {
        appendFileSync(path, added.map((row) => `${JSON.stringify(row)}\n`).join(''));
      } catch (error) {
        throw new StoreWriteError(path, error);
      }
      for (const row of added) {
        rows.set(keyOf(row), row);
      }
    },
    tidy,
    get: (key) => rows.get(key),
    all: () => [...rows.values()],
  };
}

/** The rows of a results file, one per key, read without opening the file for writing. */
export function readRows<T>(path: string, { keyOf, rowIn }: StoreOptions<T>, invalid?: (line: number) => void): T[] {
  const rows = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .flatMap((line, index, lines) => {
      if (!line.trim()) {
        return [];
      }
      const row = parsed(line, rowIn);
      if (row === undefined && !(index === lines.length - 1 && cutShort(line))) {
        invalid?.(index + 1);
      }
      return row === undefined ? [] : [row];
    });
  return [...new Map(rows.map((row) => [keyOf(row), row])).values()];
}

// An append interrupted by a crash can leave an unfinished JSON object with no final newline.
function cutShort(line: string): boolean {
  if (!line.startsWith('{')) {
    return false;
  }
  try {
    JSON.parse(line);
    return false;
  } catch (error) {
    return error instanceof SyntaxError && (error.message.includes('end of JSON') || error.message.includes(`at position ${line.length} (`));
  }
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
