import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { isEqual } from 'lodash-es';
import * as z from 'zod';

import { recoverJson, saveJson, stagedJson } from './staged.js';

import { AGE_GROUPS, describeBrief, PLATFORMS, type ResolvedBrief, SORTS } from './audience.js';
import { belongsToSearch, type Creator, creatorSchema } from './shortlist.js';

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
  modeRequired: z.literal(true).optional(),
  locationIdsRequired: z.literal(true).optional(),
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
  modeRequired?: true;
  locationIdsRequired?: true;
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
  saveJson(searchFileOf(resultsFile), search);
}

/** Use a separate destination when the normal search file or its temporary file is blocked. */
export function writeRecovery(resultsFile: string, search: StoredSearch): void {
  const path = recoveryFileOf(resultsFile);
  saveJson(path, search, `${path}.${randomUUID()}.tmp`);
}

/** Look for the next save of this search, including the uniquely named fallback when the usual path was blocked. */
function stagedSearch(resultsFile: string, current: StoredSearch | undefined, brief: ResolvedBrief, mock: boolean) {
  const path = searchFileOf(resultsFile);
  const recovery = recoveryFileOf(resultsFile);
  const folder = dirname(resultsFile);
  const candidates = [{ path, tmp: `${path}.tmp` }];
  for (const name of readdirSync(folder)) {
    if (name.startsWith(`${basename(recovery)}.`) && /\.[a-f0-9-]{36}\.tmp$/.test(name)) {
      candidates.push({ path: recovery, tmp: join(folder, name) });
    }
  }
  for (const candidate of candidates) {
    const parsed = storedSearchSchema.safeParse(stagedJson(candidate.path, candidate.tmp));
    if (parsed.success) {
      const search = storedSearch(parsed.data);
      if (search.saves === (current?.saves ?? 0) + 1 && search.mock === mock && isEqual(search.brief, brief)) {
        return { ...candidate, search, data: parsed.data };
      }
    }
  }
  return undefined;
}

export function recoverSearch(resultsFile: string, brief: ResolvedBrief, mock: boolean): void {
  const current = hasSearch(resultsFile) ? readSearch(resultsFile) : undefined;
  const staged = stagedSearch(resultsFile, current, brief, mock);
  const selected = staged?.search ?? current;
  if (selected?.pending?.some((row) => !belongsToSearch(row, brief, selected))) {
    throw new Error('The saved page contains a creator from a different search. Restore the matching search file');
  }
  if (staged) {
    recoverJson(staged.path, (value) => isEqual(storedSearchSchema.safeParse(value).data, staged.data), staged.tmp);
  }
}

/** Validate reports against the page that would be recovered under the lock, without writing during preflight. */
export function previewSearch(resultsFile: string): StoredSearch {
  const current = readSearch(resultsFile);
  return stagedSearch(resultsFile, current, current.brief, current.mock)?.search ?? current;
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
  return storedSearch(parsed.data);
}

function storedSearch(data: z.infer<typeof storedSearchSchema>): StoredSearch {
  const { brief, ...rest } = data;
  return { ...rest, brief: { ...brief, gender: brief.gender, age: brief.age, credibility: brief.credibility } };
}
