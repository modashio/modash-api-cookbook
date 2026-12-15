import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as z from 'zod';

import { AGE_GROUPS, describeBrief, PLATFORMS, type ResolvedBrief, SORTS } from './audience.js';
import { type Creator, creatorSchema } from './shortlist.js';

/**
 * `find` writes its results to one file per search, and the search itself to a file beside it. `reports` reads both:
 * it needs the search to compare each report with the floors that were asked for. `find` reads the progress, so a
 * rerun reads on from the next page and pays for no page twice.
 */
const progressSchema = z.object({
  /** The next page to read. The first page is 0. */
  nextPage: z.number().int().nonnegative(),
  /** Rows above this rank can belong to a page whose progress could not be saved. */
  lastRank: z.number().int().nonnegative().optional(),
  /** True when the results ended, or a page repeated creators already returned: a rerun has no page left to read. */
  ended: z.boolean(),
});
export type SearchProgress = z.infer<typeof progressSchema>;

export const NO_PROGRESS: SearchProgress = { nextPage: 0, ended: false };

const storedSearchSchema = z.object({
  /** True when the results came from the invented creators. A run with a token never buys reports for them. */
  mock: z.boolean(),
  brief: z.object({
    platform: z.enum(PLATFORMS),
    locations: z.array(z.object({ title: z.string(), share: z.number(), id: z.number(), name: z.string() })),
    gender: z.object({ id: z.enum(['FEMALE', 'MALE']), share: z.number() }).optional(),
    age: z.object({ groups: z.array(z.enum(AGE_GROUPS)), label: z.string(), share: z.number() }).optional(),
    credibility: z.number().optional(),
    sortBy: z.enum(SORTS),
  }),
  progress: progressSchema,
  /**
   * The creators of the last page read, until they are in the results file. They are saved in one step with the
   * progress, so a page that was paid for is never counted as read and lost.
   */
  pending: z.array(creatorSchema).optional(),
  /** Goes up by one on each save, so of the search file and the recovery file the newer one is known. */
  saves: z.number().int().nonnegative().default(0),
});

export interface StoredSearch {
  mock: boolean;
  brief: ResolvedBrief;
  progress: SearchProgress;
  pending?: Creator[] | undefined;
  saves: number;
}

/** The results file of one search. The name holds a hash of the search, so two searches in one folder do not mix. */
export function resultsFileFor(folder: string, brief: ResolvedBrief): string {
  const hash = createHash('sha256').update(describeBrief(brief)).digest('hex').slice(0, 8);
  return join(folder, `results-${brief.platform}-${hash}.jsonl`);
}

/** The file that holds the search beside its results file. */
export const searchFileOf = (resultsFile: string): string => resultsFile.replace(/\.jsonl$/, '.search.json');

/** The file that takes the search when the search file cannot be written after a paid call. The next run reads it first. */
export const recoveryFileOf = (resultsFile: string): string => resultsFile.replace(/\.jsonl$/, '.recovery.json');

/** True when a find left its search, in either file. */
export const hasSearch = (resultsFile: string): boolean => existsSync(searchFileOf(resultsFile)) || existsSync(recoveryFileOf(resultsFile));

/** Writes the search beside its results file, in one step, so a crash leaves the old file or the new one. */
export function writeSearch(resultsFile: string, search: StoredSearch): void {
  const path = searchFileOf(resultsFile);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(search, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

/**
 * Writes the search to the recovery file in one step. The file it writes first has a new name each time, so what keeps
 * the search file from being written, such as a folder at its `.tmp` name, does not stop this write too.
 */
export function writeRecovery(resultsFile: string, search: StoredSearch): void {
  const path = recoveryFileOf(resultsFile);
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(search, null, 2)}\n`, { flag: 'wx' });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export const clearRecovery = (resultsFile: string): void => rmSync(recoveryFileOf(resultsFile), { force: true });

/**
 * The search a results file holds the results of: the newer of the search file and the recovery file. A recovery file
 * that is not newer was left by a run that stopped before it deleted it, and is not used. Throws an Error that says
 * what is wrong with the file and what to do.
 */
export function readSearch(resultsFile: string): StoredSearch {
  const path = searchFileOf(resultsFile);
  const recoveryPath = recoveryFileOf(resultsFile);
  if (!existsSync(recoveryPath)) {
    if (!existsSync(path)) {
      throw new Error(`${path} is not there. reports takes a results file that find wrote, with its .search.json file beside it`);
    }
    return readStored(path);
  }
  const recovery = readStored(recoveryPath, 'It can hold a page that was paid for. Delete it only to go on without that page');
  if (!existsSync(path)) {
    return recovery;
  }
  const search = readStored(path, `Move it away, and the next run carries on from ${recoveryPath}`);
  return recovery.saves > search.saves ? recovery : search;
}

function readStored(path: string, fix?: string): StoredSearch {
  let parsed;
  try {
    parsed = storedSearchSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`${path} is not JSON: ${error instanceof Error ? error.message : String(error)}${fix === undefined ? '' : `. ${fix}`}`);
  }
  if (!parsed.success) {
    throw new Error(`${path} is not a search this tool wrote. ${fix ?? 'Run find again to write it'}`);
  }
  const { brief, ...rest } = parsed.data;
  return { ...rest, brief: { ...brief, gender: brief.gender, age: brief.age, credibility: brief.credibility } };
}
