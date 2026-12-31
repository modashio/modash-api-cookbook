import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as z from 'zod';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a saved answer may be kept, and the clock that dates it. */
export interface Retention {
  days: number;
  now: () => Date;
}

const deadline = (capturedAt: string, days: number): Date => new Date(Date.parse(capturedAt) + days * DAY_MS);

export const isExpired = (capturedAt: string, { days, now }: Retention): boolean => deadline(capturedAt, days) <= now();

/** The day a record must be gone, as the contact list prints it. */
export const deleteBy = (capturedAt: string, days: number): string => deadline(capturedAt, days).toISOString().slice(0, 10);

const datedSchema = z.object({ capturedAt: z.iso.datetime() });
const recordSchema = z.object({ userId: z.string() });

export interface Deleted {
  /** Lines taken out of a results file. */
  records: number;
  /** Saved reports, search pages and contact lists. */
  files: number;
}

/**
 * Deletes every saved answer past the retention period, from every search of one mode. `prefix` is the start of that
 * mode's file names. A contact list goes with the first expired record of its search: the next run writes it again.
 */
export function deleteExpired(outputDir: string, prefix: string, reportsDir: string | undefined, retention: Retention): Deleted {
  const deleted: Deleted = { records: 0, files: 0 };
  const remove = (path: string) => {
    rmSync(path, { recursive: true, force: true });
    deleted.files += 1;
  };
  const names = existsSync(outputDir) ? readdirSync(outputDir) : [];
  for (const name of names.filter((name) => name.startsWith(`${prefix}creators-`) && name.endsWith('.jsonl'))) {
    const path = join(outputDir, name);
    const records = deleteExpiredRecords(path, retention);
    deleted.records += records;
    const contacts = join(outputDir, name.replace('creators-', 'contacts-').replace(/\.jsonl$/, '.csv'));
    if (records > 0 && existsSync(contacts)) {
      remove(contacts);
    }
  }
  const datedByFile = names.filter((name) => name.startsWith(`${prefix}pages-`) || name.startsWith(`${prefix}contacts-`) || name.endsWith('.rejected')).map((name) => join(outputDir, name));
  const reports = reportsDir !== undefined && existsSync(reportsDir) ? readdirSync(reportsDir).map((name) => join(reportsDir, name)) : [];
  for (const path of [...datedByFile, ...reports]) {
    if (existsSync(path) && isExpired(captureDate(path), retention)) {
      remove(path);
    }
  }
  return deleted;
}

/** Rewrites a results file without its expired records, or deletes it when no record is left. Returns how many went. */
function deleteExpiredRecords(path: string, retention: Retention): number {
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n');
  // A record with no date was saved by an earlier version of this tool. Its age is unknown, so it goes too.
  const isPast = (line: string): boolean => {
    const value = parsed(line);
    const dated = datedSchema.safeParse(value).data;
    return dated === undefined ? recordSchema.safeParse(value).success : isExpired(dated.capturedAt, retention);
  };
  const kept = lines.filter((line) => !isPast(line));
  if (kept.length === lines.length) {
    return 0;
  }
  if (kept.some((line) => datedSchema.safeParse(parsed(line)).success)) {
    writeFileSync(`${path}.tmp`, kept.join('\n'));
    renameSync(`${path}.tmp`, path);
  } else {
    rmSync(path);
  }
  return lines.length - kept.length;
}

/** The date in the file, or else the day it was last written. */
function captureDate(path: string): string {
  const file = openSync(path, 'r');
  try {
    const stats = fstatSync(file);
    const dated = stats.isFile() ? datedSchema.safeParse(parsed(readFileSync(file, 'utf8'))).data : undefined;
    return dated?.capturedAt ?? stats.mtime.toISOString();
  } finally {
    closeSync(file);
  }
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
