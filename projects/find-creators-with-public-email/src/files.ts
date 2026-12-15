import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { PLATFORMS } from './platforms.js';
import { checkpointPath, type SearchFilters } from './progress.js';
import { type Brief, describeBrief } from './search.js';

/**
 * Which files a run reads and writes. A live run and a mock run each keep their own, so a mock rerun carries on for
 * free and never mixes invented creators into real results. find-example keeps its own too, and starts over each time,
 * so it prints the same lines on every run.
 */
export type Mode = 'live' | 'mock' | 'example';

const PREFIX: Record<Mode, string> = { live: '', mock: 'mock-', example: 'example-' };

export const outputDir = (cwd: string): string => join(cwd, 'output');

/** The reports a live run bought, one file each. Mock runs keep none. */
export const reportsDir = (cwd: string): string => join(outputDir(cwd), 'reports');

/** Held by a find run for its whole length. Each mode has its own, as it has its own files. */
export const lockFile = (cwd: string, mode: Mode): string => join(outputDir(cwd), `${PREFIX[mode]}run.lock`);

export interface Files {
  results: string;
  contacts: string;
}

/**
 * One results file and one contact list per search, so two searches run in one folder do not mix. The names hold a
 * hash of the search, with its platforms in a fixed order and its location in lower case, so one search typed two ways
 * is one set of files.
 */
export function filesFor(brief: Brief, mode: Mode, cwd: string): Files {
  const same = { ...brief, platforms: PLATFORMS.filter((platform) => brief.platforms.includes(platform)), location: brief.location?.toLowerCase() };
  const hash = createHash('sha256').update(describeBrief(same)).digest('hex').slice(0, 8);
  const prefix = PREFIX[mode];
  return { results: join(outputDir(cwd), `${prefix}creators-${hash}.jsonl`), contacts: join(outputDir(cwd), `${prefix}contacts-${hash}.csv`) };
}

/** The saved pages of one search. find-example keeps its pages in memory only, so it has no file. */
export const pagesFile = (cwd: string, mode: Mode, filters: SearchFilters): string | undefined => (mode === 'example' ? undefined : checkpointPath(outputDir(cwd), PREFIX[mode], filters));
