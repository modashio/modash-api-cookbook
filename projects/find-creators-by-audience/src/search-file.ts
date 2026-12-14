import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as z from 'zod';

import { AGE_GROUPS, describeBrief, PLATFORMS, type ResolvedBrief, SORTS } from './audience.js';

/**
 * `find` writes its results to one file per search, and the search itself to a file beside it. `reports` reads both:
 * it needs the search to compare each report with the floors that were asked for. `find` reads the progress, so a
 * rerun reads on from the next page and pays for no page twice.
 */
const progressSchema = z.object({
  /** The next page to read. The first page is 0. */
  nextPage: z.number().int().nonnegative(),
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
});

export interface StoredSearch {
  mock: boolean;
  brief: ResolvedBrief;
  progress: SearchProgress;
}

/** The results file of one search. The name holds a hash of the search, so two searches in one folder do not mix. */
export function resultsFileFor(folder: string, brief: ResolvedBrief): string {
  const hash = createHash('sha256').update(describeBrief(brief)).digest('hex').slice(0, 8);
  return join(folder, `results-${brief.platform}-${hash}.jsonl`);
}

/** The file that holds the search beside its results file. */
export const searchFileOf = (resultsFile: string): string => resultsFile.replace(/\.jsonl$/, '.search.json');

/** Writes the search beside its results file, in one step, so a crash leaves the old file or the new one. */
export function writeSearch(resultsFile: string, search: StoredSearch): void {
  const path = searchFileOf(resultsFile);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(search, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

/** The search a results file holds the results of. Throws an Error that says what is wrong with the file. */
export function readSearch(resultsFile: string): StoredSearch {
  const path = searchFileOf(resultsFile);
  if (!existsSync(path)) {
    throw new Error(`${path} is not there. reports takes a results file that find wrote, with its .search.json file beside it`);
  }
  let parsed;
  try {
    parsed = storedSearchSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed.success) {
    throw new Error(`${path} is not a search this tool wrote. Run find again to write it`);
  }
  const { mock, brief, progress } = parsed.data;
  return { mock, brief: { ...brief, gender: brief.gender, age: brief.age, credibility: brief.credibility }, progress };
}
