import { type Dirent, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import * as z from 'zod';

const DAY_MS = 24 * 3_600_000;

/** How long results and reports are kept, counted from the day they were read from the API. */
export interface Retention {
  days: number;
  now: Date;
}

const SEARCH_FILES = /^(.+)\.(?:jsonl(?:\.rejected|\.tmp)?|search\.json(?:\.tmp)?|recovery\.json(?:\.[a-f0-9-]{36})?(?:\.tmp)?)$/;
const FIND_RESULTS = /^results-[a-z]+-[0-9a-f]{8}$/;
const REPORT_FILE = /^[a-z]+_[0-9a-f]{32}\.json(?:\.tmp)?$/;

const datedSchema = z.object({ capturedAt: z.iso.datetime().optional().catch(undefined) });
const pendingSchema = z.object({ pending: z.array(z.unknown()) });

/**
 * The files in a results folder past the retention period. All files of one search go together, when the oldest record
 * in them is past it. A record with no date is from an earlier version, so its age is unknown and it is past it too.
 * The files of other programs are never listed.
 */
export function expiredFiles(folder: string, retention: Retention): string[] {
  const searches = new Map<string, string[]>();
  for (const name of filesIn(folder)) {
    const base = SEARCH_FILES.exec(name)?.[1];
    if (base !== undefined) {
      searches.set(base, [...(searches.get(base) ?? []), name]);
    }
  }
  const results = [...searches]
    .filter(([base, names]) => FIND_RESULTS.test(base) || names.includes(`${base}.search.json`) || names.includes(`${base}.recovery.json`))
    .map(([, names]) => names.map((name) => join(folder, name)))
    .filter((paths) => isExpired(paths, retention));
  const reports = join(folder, 'reports');
  const kept = filesIn(reports)
    .filter((name) => REPORT_FILE.test(name))
    .map((name) => join(reports, name))
    .filter((path) => isExpired([path], retention));
  return [...results.flat(), ...kept];
}

/** Deletes the expired files and returns how many went. The caller holds the folder's lock. */
export function deleteExpired(folder: string, retention: Retention): number {
  const files = expiredFiles(folder, retention);
  for (const path of files) {
    rmSync(path);
  }
  return files.length;
}

const filesIn = (folder: string): string[] =>
  statSync(folder, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(folder, { withFileTypes: true }).filter((entry: Dirent) => entry.isFile()).map(({ name }) => name) : [];

/** Files with no record in them, such as an empty search or a damaged report, count from their last write. */
function isExpired(paths: string[], { days, now }: Retention): boolean {
  const past = (time: number) => time + days * DAY_MS <= now.getTime();
  const records = paths.flatMap(recordsIn);
  return records.length === 0
    ? paths.every((path) => past(statSync(path).mtimeMs))
    : records.some(({ capturedAt }) => capturedAt === undefined || past(Date.parse(capturedAt)));
}

function recordsIn(path: string): z.infer<typeof datedSchema>[] {
  const text = readFileSync(path, 'utf8');
  const values = basename(path).includes('.jsonl') ? text.split('\n').map(parsed) : [parsed(text)];
  return values.flatMap((value) => {
    const search = /\.(?:search|recovery)\.json/.test(basename(path));
    const rows = search ? (pendingSchema.safeParse(value).data?.pending ?? []) : [value];
    return rows.flatMap((row) => datedSchema.safeParse(row).data ?? []);
  });
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
