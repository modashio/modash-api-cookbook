import { isEqual, max, min, uniqBy } from 'lodash-es';
import * as z from 'zod';

import { describeBrief, PLATFORMS, type ResolvedBrief, searchBody } from './audience.js';
import { classify, isKnown, type KnownError, stopsTheRun } from './error-kind.js';
import { type ModashReads, SEARCH_PAGE_SIZE } from './modash/reads.js';
import type { SearchRow } from './modash/responses.js';
import type { KeptReport, ReportCache } from './report-cache.js';
import type { SearchProgress, StoredSearch } from './search-file.js';
import { matchedShares, PLACE_KINDS, reportShares, reviewOf } from './shares.js';
import { type Store, StoreWriteError } from './store.js';

const sharesSchema = z.object({
  locations: z.array(z.object({ title: z.string(), share: z.number().nullable(), code: z.string().nullish(), kind: z.enum(PLACE_KINDS).nullish() })),
  gender: z.number().nullable(),
  age: z.number().nullable(),
  ageExact: z.string().max(326).regex(/^\d+\.\d+$/).optional(),
  credibility: z.number().nullable(),
}).refine(({ age, ageExact }) => ageExact === undefined || Number(ageExact) === age);

export const creatorSchema = z.object({
  platform: z.enum(PLATFORMS),
  userId: z.string().regex(/\S/),
  username: z.string().nullable(),
  url: z.string().nullable(),
  followers: z.number().nullable(),
  /** The search that returned the creator, in words. */
  search: z.string(),
  mock: z.boolean().optional(),
  locationIds: z.array(z.number()).optional(),
  /** The creator's place in that search's results. 1 is the largest share of the audience the search sorted by. */
  rank: z.number().int().positive(),
  /** The shares the search result carried, or null when it carried none. */
  matched: sharesSchema.nullable(),
  /** The same shares from the creator's full report, or null when no report was bought. */
  report: sharesSchema.nullable(),
  /** Why a person should check the creator by hand. Empty when the report agrees with the search, or there is no report. */
  review: z.array(z.string()),
  reportError: z.string().nullable(),
  reportRefused: z.literal(true).optional(),
  /** When the oldest data in the record was read from the API. Rows of an earlier version have none. */
  capturedAt: z.string().optional(),
});
/** One line of the results file. */
export type Creator = z.infer<typeof creatorSchema>;

/** Older results carried only the printed search description. New location searches require the ordered IDs too. */
export function belongsToSearch(creator: Creator, brief: ResolvedBrief, expected: Pick<StoredSearch, 'mock' | 'modeRequired' | 'locationIdsRequired'>): boolean {
  if (creator.platform !== brief.platform || creator.search !== describeBrief(brief)) {
    return false;
  }
  if (creator.mock === undefined ? expected.modeRequired : creator.mock !== expected.mock) {
    return false;
  }
  return creator.locationIds === undefined ? !expected.locationIdsRequired : isEqual(creator.locationIds, brief.locations.map(({ id }) => id));
}

/** True when a report was bought for the creator and its row says so, also a report that had no audience. */
export const hasReport = ({ report, reportError }: Creator): boolean => report !== null || reportError === NO_AUDIENCE;

export const creatorKey = ({ platform, userId }: Pick<Creator, 'platform' | 'userId'>): string => `${platform}:${userId}`;

/** A creator's row with the values of a later search result. The rank and all that came from a report stay as they were. */
export function updatedRow(previous: Creator, found: Creator): Creator {
  const { rank, report, review, reportError, reportRefused, capturedAt } = previous;
  if (!hasReport(previous) && !reportRefused && hasReport(found)) {
    return { ...found, rank };
  }
  const updated = { ...found, rank, report, review, reportError, ...(reportRefused ? { reportRefused } : {}), ...(report ? { capturedAt } : {}) };
  // A new search cannot establish which locations an earlier report used.
  if (report && previous.locationIds === undefined) {
    delete updated.locationIds;
  }
  return updated;
}

/** The creator on a parsed results line, or undefined when the line does not hold one. */
export const creatorIn = (value: unknown): Creator | undefined => creatorSchema.safeParse(value).data;

interface SearchOptions {
  now: Date;
  mock?: boolean;
  brief: ResolvedBrief;
  /** Pages of results the search reads in all, over every run. The run reads fewer when the results end sooner. */
  pages: number;
  reads: ModashReads;
  store: Store<Creator>;
  /** Where an earlier run of the same search stopped. */
  progress: SearchProgress;
  /**
   * Saves the progress and, in the same step, the creators that are not in the results file yet. Called with a page's
   * creators before they go to the results file, and with none after. Throws a StoreWriteError, whose `savedTo` is set
   * when a second file took the save.
   */
  saveProgress: (progress: SearchProgress, pending: Creator[]) => void;
  /** Asked before each call. True ends the run there, with everything answered so far stored. */
  shouldStop?: () => boolean;
  onPage?: (page: PageOutcome) => void;
}

export interface PageOutcome {
  /** The page number sent to the API. The first page is 0. */
  page: number;
  total: number;
  creators: Creator[];
}

/** How a run ended early. Shared by the search and the reports. */
export interface Stop {
  stoppedBy?: KnownError;
  /** The run stopped because this many reports in a row got no usable answer. */
  failedInARow?: number;
  /** The user asked the run to stop. */
  interrupted?: boolean;
}

export interface SearchOutcome extends Stop {
  /** The creators found, in the API's order. */
  creators: Creator[];
  pagesRead: number;
  /** Results left out because they had no userId, so no report could be asked for them. */
  withoutUserId: number;
  /** Results left out because the tool could not read them, such as a follower count that is not a number. */
  unreadable: number;
  /** Results left out because the creator was already returned, on the same page or an earlier one. */
  repeated: number;
  /** Pages that came back with no results while the API's total said more remained. They cost nothing, and the run read on. */
  emptyPages: number;
  /** The page number of a page whose every result repeated a creator already returned. The run stops reading there, so it does not pay for the same page again and again. */
  nothingNewOnPage?: number;
  /** A page was paid for and the progress past it could not be saved, so a rerun pays for that page again. */
  pageUnsaved?: boolean;
}

/**
 * Reads the result pages in order, from the page after the last one an earlier run stored, until the API's total is
 * reached or `pages` have been read. Each page is saved with the progress as it comes back, then goes to the results
 * file, so a rerun pays for no page twice and loses none. A page that fails ends the run. An empty page does not: the
 * API can return one while its total says more remain, and it costs nothing.
 */
export async function searchCreators({ now, mock, brief, pages, reads, store, progress, saveProgress, shouldStop, onPage }: SearchOptions): Promise<SearchOutcome> {
  const outcome: SearchOutcome = { creators: [], pagesRead: 0, withoutUserId: 0, unreadable: 0, repeated: 0, emptyPages: 0 };
  // Ranks go on from the last one an earlier run stored.
  let lastRank = max(store.all().map(({ rank }) => rank)) ?? 0;
  const confirmedRank = progress.lastRank ?? (progress.nextPage === 0 ? 0 : lastRank);
  const seen = new Set(store.all().filter((row) => row.rank <= confirmedRank).map((row) => row.userId));
  try {
    for (let page = progress.nextPage; page < pages; page += 1) {
      if (shouldStop?.()) {
        outcome.interrupted = true;
        return outcome;
      }
      let answer;
      try {
        answer = await reads.searchPage(brief.platform, searchBody(brief, page));
      } catch (error) {
        if (!isKnown(error)) {
          throw error;
        }
        outcome.stoppedBy = error;
        return outcome;
      }
      const withUserId = answer.rows.filter(hasUserId);
      const fresh = uniqBy(withUserId, 'userId').filter((row) => !seen.has(row.userId));
      for (const { userId } of fresh) {
        seen.add(userId);
      }
      // Each page can contain two result lists. Keep their order for ties or when a share is missing.
      const ranked = fresh.map((row) => {
        const matched = matchedShares(brief, row.match?.audience);
        const share = brief.sortBy === 'location' ? matched?.locations[0]?.share : matched?.[brief.sortBy];
        return { row, matched, share };
      });
      if (ranked.every(({ share }) => share != null)) {
        ranked.sort((a, b) => (b.share ?? 0) - (a.share ?? 0));
      }
      const creators = ranked.map(({ row, matched }) => {
        // A page an earlier run stored, read again because its progress could not be saved: each creator keeps its rank and report.
        const before = store.get(creatorKey({ platform: brief.platform, userId: row.userId }));
        if (before === undefined) {
          lastRank += 1;
          return creatorFrom(row, lastRank, brief, matched, now, mock);
        }
        return updatedRow(before, creatorFrom(row, before.rank, brief, matched, now, mock));
      });
      const returned = answer.rows.length + answer.unreadable;
      // A page can come back short, or empty, with more results to come, so the end is where the total says.
      const atEnd = page * SEARCH_PAGE_SIZE + returned >= answer.total;
      const nothingNew = withUserId.length > 0 && fresh.length === 0;
      const next: SearchProgress = { nextPage: page + 1, ended: atEnd || nothingNew, lastRank };
      let unsaved: StoreWriteError | undefined;
      try {
        saveProgress(next, creators);
      } catch (error) {
        if (!(error instanceof StoreWriteError)) {
          throw error;
        }
        // The page still goes to the results file, so what was paid for is not lost. Then the run stops.
        unsaved = error;
        outcome.pageUnsaved = returned > 0 && error.savedTo === undefined;
      }
      store.put(creators);
      outcome.creators.push(...creators);
      outcome.pagesRead += 1;
      outcome.withoutUserId += answer.rows.length - withUserId.length;
      outcome.unreadable += answer.unreadable;
      outcome.repeated += withUserId.length - fresh.length;
      onPage?.({ page, total: answer.total, creators });
      if (unsaved !== undefined) {
        throw unsaved;
      }
      if (returned === 0 && page * SEARCH_PAGE_SIZE < answer.total) {
        outcome.emptyPages += 1;
      }
      if (creators.length > 0) {
        saveProgress(next, []);
      }
      if (nothingNew && !atEnd) {
        outcome.nothingNewOnPage = page;
      }
      if (atEnd || nothingNew) {
        return outcome;
      }
    }
  } catch (error) {
    // A page was paid for and could not be saved in full. The run stops and says what it spent.
    if (!(error instanceof StoreWriteError)) {
      throw error;
    }
    outcome.stoppedBy = error;
  }
  return outcome;
}

const hasUserId = (row: SearchRow): row is SearchRow & { userId: string } => typeof row.userId === 'string' && /\S/.test(row.userId);

function creatorFrom(row: SearchRow & { userId: string }, rank: number, brief: ResolvedBrief, matched: Creator['matched'], now: Date, mock?: boolean): Creator {
  return {
    platform: brief.platform,
    userId: row.userId,
    // On YouTube, `handle` is the channel's short name people type after "@".
    username: row.profile?.handle ?? row.profile?.username ?? null,
    url: row.profile?.url ?? null,
    followers: row.profile?.followers ?? null,
    search: describeBrief(brief),
    ...(mock === undefined ? {} : { mock }),
    ...(brief.locations.length ? { locationIds: brief.locations.map(({ id }) => id) } : {}),
    rank,
    matched,
    report: null,
    review: [],
    reportError: null,
    capturedAt: now.toISOString(),
  };
}

/** What a report on a creator says. A report with no audience was paid for, and can never give a share: it is an error on that creator. */
export const withReport = (creator: Creator, brief: ResolvedBrief, report: KeptReport): Creator => {
  // A row with no date stays without one: its age is unknown.
  const capturedAt = creator.capturedAt && min([creator.capturedAt, report.capturedAt]);
  const dated = capturedAt ? { ...creator, capturedAt } : creator;
  const shares = reportShares(brief, report.audience, creator.matched);
  return shares === null
    ? { ...dated, report: null, review: [], reportError: NO_AUDIENCE }
    : { ...dated, report: shares, review: reviewOf(brief, shares), reportError: null };
};

export const NO_AUDIENCE = 'the report has no audience data';

interface ReportsOptions {
  now: Date;
  brief: ResolvedBrief;
  /** The creators to get a report for, in rank order. */
  creators: Creator[];
  reads: ModashReads;
  store: Store<Creator>;
  cache: ReportCache;
  /** Asked before each call. True ends the run there, with everything answered so far stored. */
  shouldStop?: () => boolean;
  onReport?: (creator: Creator, source: 'bought' | 'kept') => void;
}

export interface ReportsOutcome extends Stop {
  /** The creators asked for, with their reports put on. */
  creators: Creator[];
  reportsBought: number;
  /** Reports on the creator's row or in the reports folder, bought by an earlier run. */
  reportsKept: number;
  /** One line per report that gave no shares; `askAgain` when a later run can get it. */
  reportErrors: { message: string; askAgain: boolean }[];
  /** A report was paid for and could be saved nowhere, so a rerun buys it again. */
  reportUnsaved?: boolean;
  pendingReport?: Creator;
}

/** This many reports in a row with no answer, a 429 or a server error is an outage, so the run stops and leaves the rest for a rerun. */
const MAX_FAILED_IN_A_ROW = 3;

/**
 * Buys a report for each creator that has none yet, in rank order, and puts its shares beside the search's. A report
 * an earlier run bought is used again for free. Each report is kept as it comes back, then goes to the results file.
 */
export async function buyReports({ now, brief, creators, reads, store, cache, shouldStop, onReport }: ReportsOptions): Promise<ReportsOutcome> {
  const outcome: ReportsOutcome = { creators: [...creators], reportsBought: 0, reportsKept: 0, reportErrors: [] };
  let failedInARow = 0;
  try {
    for (const [i, creator] of creators.entries()) {
      if (creator.reportRefused) {
        outcome.reportErrors.push({ message: `@${creator.username ?? creator.userId}: ${creator.reportError}`, askAgain: false });
        continue;
      }
      const kept = hasReport(creator) ? undefined : cache.get(brief.platform, creator.userId);
      if (hasReport(creator) || kept !== undefined) {
        const reported = creator.report === null && kept !== undefined ? withReport(creator, brief, kept) : creator;
        if (!isEqual(reported, creator)) {
          store.put([reported]);
        }
        outcome.creators[i] = reported;
        outcome.reportsKept += 1;
        noteNoAudience(outcome, reported);
        onReport?.(reported, 'kept');
        continue;
      }
      if (shouldStop?.()) {
        outcome.interrupted = true;
        return outcome;
      }
      let report;
      try {
        report = { ...(await reads.report(brief.platform, creator.userId)), capturedAt: now.toISOString() };
      } catch (error) {
        if (!isKnown(error)) {
          throw error;
        }
        const verdict = classify(error);
        if (stopsTheRun(verdict)) {
          outcome.stoppedBy = error;
          return outcome;
        }
        const failed: Creator = { ...creator, reportError: error.message };
        if (verdict.action === 'item-final') {
          failed.reportRefused = true;
        }
        store.put([failed]);
        outcome.creators[i] = failed;
        outcome.reportErrors.push({ message: `@${creator.username ?? creator.userId}: ${error.message}`, askAgain: verdict.rerunHelps });
        failedInARow = verdict.outage ? failedInARow + 1 : 0;
        if (failedInARow === MAX_FAILED_IN_A_ROW) {
          outcome.stoppedBy = error;
          outcome.failedInARow = failedInARow;
          return outcome;
        }
        continue;
      }
      failedInARow = 0;
      const reported = withReport(creator, brief, report);
      outcome.creators[i] = reported;
      outcome.reportsBought += 1;
      // The reports folder first: when the results file then fails, a rerun reads the report from there for free.
      const isKept = cache.set(brief.platform, creator.userId, report);
      try {
        store.put([reported]);
      } catch (error) {
        outcome.reportUnsaved = !isKept;
        if (isKept) {
          outcome.pendingReport = reported;
        }
        throw error;
      }
      noteNoAudience(outcome, reported);
      onReport?.(reported, 'bought');
    }
  } catch (error) {
    // A report was paid for and is not in the results file. The run stops and says what it spent.
    if (!(error instanceof StoreWriteError)) {
      throw error;
    }
    outcome.stoppedBy = error;
  }
  return outcome;
}

/** A report with no audience was paid for and is kept, so no run buys it again. A rerun cannot get its shares. */
function noteNoAudience(outcome: ReportsOutcome, creator: Creator): void {
  if (creator.reportError === NO_AUDIENCE) {
    outcome.reportErrors.push({ message: `@${creator.username ?? creator.userId}: ${NO_AUDIENCE}`, askAgain: false });
  }
}
