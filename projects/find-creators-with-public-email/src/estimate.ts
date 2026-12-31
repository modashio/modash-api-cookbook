import { relative } from 'node:path';

import { sumBy } from 'lodash-es';

import { type EstimateInput, UsageError } from './args.js';
import { type Creator, creatorKey, currentCreator } from './creators.js';
import { filesFor, type Mode, pagesFile, reportsDir } from './files.js';
import { resolveLocation } from './locations.js';
import { ModashClient } from './modash/client.js';
import { loadFixtures, mockTransport } from './modash/mock.js';
import { modashReads, REPORT_COST, type SearchPage } from './modash/reads.js';
import { round2 } from './numbers.js';
import type { Platform } from './platforms.js';
import { leastBudget, openPageLog, progressCost, progressOf, savedPages, type SearchProgress } from './progress.js';
import { reportCache } from './report-cache.js';
import type { Retention } from './retention.js';
import { command, count, credits, missingLines, withBudget } from './run-lines.js';
import { type Brief, describeBrief, type Search } from './search.js';
import { readStore } from './store.js';

/** What a search still has to buy, read from the saved files with no request and no write. */
export interface SavedProgress {
  progress: SearchProgress[];
  /** Saved page files that do not match the search, as the run prints them. `find` buys those pages again. */
  unusable: string[];
  /** The location id the saved pages of each platform are for. Only the locations lookup can say it is still the id of the title. */
  locationIds: { platform: Platform; id: number }[];
}

/**
 * Reads what earlier runs saved for this search, read only. With `searches`, the location ids come from the lookup and
 * the saved pages must be for the same query. Without, as in `estimate` and the check before anything is sent, every
 * part of the saved query is checked but the location id. An answer past the retention period counts as not saved.
 */
export function readProgress({ brief, creators, picks }: Pick<EstimateInput, 'brief' | 'creators' | 'picks'>, mode: Mode, cwd: string, retention: Retention, searches?: Search[]): SavedProgress {
  const store = readStore<Creator>(filesFor(brief, mode, cwd).results, { keyOf: creatorKey, rowIn: currentCreator(retention) });
  const cache = mode === 'live' ? reportCache(reportsDir(cwd), retention, () => {}) : undefined;
  const unusable: string[] = [];
  const locationIds: SavedProgress['locationIds'] = [];
  const progress = brief.platforms.map((platform, i) => {
    const filters = { platform, location: brief.location, followers: brief.followers, lastPosted: brief.lastPosted };
    const path = pagesFile(cwd, mode, filters);
    let pages: readonly SearchPage[] = [];
    const search = searches?.[i];
    if (search !== undefined) {
      pages = [...openPageLog(path, search, { retention, now: retention.now, warn: () => unusable.push(relative(cwd, path)) }).pages];
    } else {
      const saved = savedPages(path, filters, retention);
      pages = saved.pages;
      if (saved.unreadable) {
        unusable.push(relative(cwd, path));
      }
      if (saved.locationId !== undefined && saved.pages.length > 0) {
        locationIds.push({ platform, id: saved.locationId });
      }
    }
    return progressOf(platform, creators, picks, pages, (key) => store.get(key), (userId) => cache?.has(platform, userId) ?? false);
  });
  return { progress, unusable, locationIds };
}

/** The line that says a budget is too small for the next piece of work. */
export const tooSmallLine = (budget: number, least: number): string =>
  `A budget of ${credits(budget)} cannot pay for ${least > REPORT_COST ? 'the next search page and one report' : 'one report'}`;

/** True when the only work left is reports the API refused for a reason that is not about the account: a rerun gets the same answer. */
export const onlyNeedFix = (progress: SearchProgress[]): boolean => {
  const toBuy = sumBy(progress, 'toBuy');
  return sumBy(progress, 'newPages') === 0 && toBuy > 0 && toBuy === sumBy(progress, 'needFix');
};

export const needFixLine = (progress: SearchProgress[]): string => {
  const needFix = sumBy(progress, 'needFix');
  return `The ${count(needFix, 'report')} still to buy ${needFix === 1 ? 'was' : 'were'} refused for a reason that is not about the account. A rerun gets the same answer until the cause is fixed.`;
};

/**
 * What the same `find` command still costs, from what earlier runs saved. It sends nothing, reads no token and writes
 * no file, so it is free with any budget. Its counts come from the same walk over the saved pages as the plan of `find`.
 * With --mock, it checks the location against the invented places, as find --mock would, with no network.
 */
export async function runEstimate({ mock, brief, creators, picks, budget, retentionDays, budgetFrom, notes, again }: EstimateInput, cwd: string, now: () => Date, print: (line: string) => void): Promise<number> {
  // In mock mode the invented places give the location ids, so saved pages are matched to the exact query, as find does.
  const searches = mock && brief.location !== undefined ? await mockSearches(brief) : undefined;
  const mode: Mode = mock ? 'mock' : 'live';
  print(`Estimate: nothing is sent, no token is read and no file is written. It reads what ${mock ? 'mock runs' : 'runs with a token'} saved in output/.${mock ? '' : ' Add --mock for what mock runs saved.'}`);
  print(`Search: ${describeBrief(brief)}.`);
  const { progress, unusable, locationIds } = readProgress({ brief, creators, picks }, mode, cwd, { days: retentionDays, now }, searches);
  for (const p of progress) {
    print(platformLine(p));
  }
  const unusableNotes = unusable.map((path) => `${path} cannot be read, or holds pages of another search, so find buys those pages again and writes over it.`);
  const locationNote =
    locationIds.length > 0 && !mock
      ? [`The saved pages are for ${locationIds.map(({ platform, id }) => `location id ${id} on ${platform}`).join(', ')}. find looks "${brief.location}" up again, for free. If the dictionary now gives another id, find buys that search again.`]
      : [];
  for (const line of [...unusableNotes, ...locationNote, ...missingLines(progress), ...notes]) {
    print(`Note: ${line}`);
  }
  const rest = round2(sumBy(progress, progressCost));
  const least = leastBudget(progress);
  const mockFlag = mock ? ['--mock'] : [];
  const capTyped = budgetFrom === '--max-credits';
  const findCommand = (cap = budget) => `  ${command(['npm', 'run', 'find', '--', ...withBudget(again, cap), ...mockFlag])}`;
  print(`In all: ${credits(rest)} still to spend, if no page comes back short. Budget: ${credits(budget)}, from ${budgetFrom}.`);
  if (notes.length > 0) {
    print('find does not start with that MODASH_CREDIT_BUDGET. Fix it, or give --max-credits, then run the estimate again for the command to run.');
  } else if (onlyNeedFix(progress)) {
    print(`${needFixLine(progress)} Fix the cause first: no find command is given until then.`);
  } else if (rest === 0 && locationNote.length > 0) {
    // The pages are only as good as the location id: if it changed, find buys the search again, so the command carries a cap.
    const fresh = round2(sumBy(brief.platforms, (platform) => progressCost(progressOf(platform, creators, picks, [], () => undefined, () => false))));
    const cap = capTyped ? budget : Math.min(budget, fresh);
    print(`Everything this search asks for is saved. find sends no paid call while the location id is the same. To write the contact list again, for at most ${credits(cap)} if the id changed:`);
    print(findCommand(cap));
  } else if (rest === 0) {
    print('Everything this search asks for is saved, so find reads it for free and sends no paid call. To write the contact list again:');
    print(findCommand());
  } else if (budget < least) {
    print(`${tooSmallLine(budget, least)}, so find would not start. It needs ${least} credits or more.`);
  } else if (rest <= budget) {
    print(`The budget covers the rest if no page comes back short. A short page means one more page, and find never spends more than its budget. To buy it, for at most ${credits(budget)}:`);
    print(findCommand());
  } else {
    print(`The budget covers part of the rest: find stops before the call that would go over, and a rerun carries on from there. To buy what fits, for at most ${credits(budget)}:`);
    print(findCommand());
  }
  return 0;
}

/** The searches find --mock would send. The location must be one of the invented places on each platform, or find --mock would not start. */
async function mockSearches({ platforms, location, followers, lastPosted }: Brief): Promise<Search[]> {
  const fixtures = loadFixtures();
  const reads = modashReads(new ModashClient(mockTransport(fixtures), { spacingMs: 0, budget: 0 }));
  const problems: string[] = [];
  const searches: Search[] = [];
  for (const platform of platforms) {
    const found = location === undefined ? undefined : await resolveLocation(reads, platform, location, problems, true);
    searches.push({ platform, location: found, followers, lastPosted });
  }
  if (problems.length > 0) {
    const known = [...new Set(fixtures.locations.map(({ title }) => title))].join(', ');
    const listed = [...problems, `Mock mode knows only the invented places: ${known}.`];
    throw new UsageError(`The estimate did not run:\n${listed.map((p) => `  - ${p}`).join('\n')}\nNothing was sent. Fix the location, then run the estimate again.`);
  }
  return searches;
}

function platformLine({ platform, savedPages, newPages, kept, refused, toBuy, needFix, failed }: SearchProgress): string {
  const skipped = refused > 0 ? `, and ${count(refused, 'refusal')} because of the account, which find skips` : '';
  const why = [
    failed > 0 && `${count(failed, 'report')} that failed last time`,
    needFix > 0 && `${count(needFix, 'report')} the API refused for a reason that is not about the account, which gets the same answer until the cause is fixed`,
  ].filter(Boolean);
  const among = why.length > 0 ? `, among them ${why.join(' and ')}` : '';
  return (
    `${platform}: saved ${count(savedPages, 'page')} and ${count(kept, 'report')}${skipped}. ` +
    `Still to buy: ${count(newPages, 'page')} and ${count(toBuy, 'report')}${among}: ${credits(progressCost({ newPages, toBuy }))}.`
  );
}
