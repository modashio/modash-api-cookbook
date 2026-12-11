import { uniqBy } from 'lodash-es';
import * as z from 'zod';

import { describeBrief, PLATFORMS, type ResolvedBrief, searchBody } from './audience.js';
import { type CreditBudgetExceededError, ModashApiError, NoAnswerError, stopsTheRun } from './modash/errors.js';
import { type ModashReads, SEARCH_PAGE_SIZE } from './modash/reads.js';
import type { ReportProfile, SearchRow } from './modash/responses.js';
import type { ReportCache } from './report-cache.js';
import { matchedShares, PLACE_KINDS, reportShares, reviewOf } from './shares.js';
import { type Store, StoreWriteError } from './store.js';

const sharesSchema = z.object({
  locations: z.array(z.object({ title: z.string(), share: z.number().nullable(), code: z.string().nullish(), kind: z.enum(PLACE_KINDS).nullish() })),
  gender: z.number().nullable(),
  age: z.number().nullable(),
  credibility: z.number().nullable(),
});

const creatorSchema = z.object({
  platform: z.enum(PLATFORMS),
  userId: z.string(),
  username: z.string().nullable(),
  url: z.string().nullable(),
  followers: z.number().nullable(),
  /** The search that returned the creator, in words. */
  search: z.string(),
  /** The creator's place in that search's results. 1 is the largest share of the audience the search sorted by. */
  rank: z.number(),
  /** The shares the search result carried, or null when it carried none. */
  matched: sharesSchema.nullable(),
  /** The same shares from the creator's full report, or null when no report was bought. */
  report: sharesSchema.nullable(),
  /** Why a person should check the creator by hand. Empty when the report agrees with the search, or there is no report. */
  review: z.array(z.string()),
  /** Why the report could not be bought, or null. A rerun asks again. */
  reportError: z.string().nullable(),
});
/** One line of the results file. */
export type Creator = z.infer<typeof creatorSchema>;

export const creatorKey = ({ platform, userId }: Pick<Creator, 'platform' | 'userId'>): string => `${platform}:${userId}`;

/** The creator on a parsed results line, or undefined when the line does not hold one. */
export const creatorIn = (value: unknown): Creator | undefined => creatorSchema.safeParse(value).data;

interface ShortlistOptions {
  brief: ResolvedBrief;
  /** Pages of results to read. The run reads fewer when the results end sooner. */
  pages: number;
  /** How many of the top results get a full report. */
  reports: number;
  reads: ModashReads;
  store: Store<Creator>;
  /** Left out in mock mode, which keeps no reports. */
  cache?: ReportCache;
  /** Asked before each call. True ends the run there, with everything answered so far stored. */
  shouldStop?: () => boolean;
  onPage?: (page: PageOutcome) => void;
  onReport?: (creator: Creator, source: 'bought' | 'kept') => void;
}

export interface PageOutcome {
  /** The page number sent to the API. The first page is 0. */
  page: number;
  total: number;
  creators: Creator[];
}

export interface ShortlistOutcome {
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
  reportsBought: number;
  /** Reports read from the output folder, bought by an earlier run. */
  reportsKept: number;
  /** One line per report that failed. A rerun asks for them again. */
  /** One line per report that failed; `askAgain` when a later run can get it. */
  reportErrors: { message: string; askAgain: boolean }[];
  stoppedBy?: CreditBudgetExceededError | ModashApiError | NoAnswerError | StoreWriteError;
  /** The run stopped because this many reports in a row got no usable answer. */
  failedInARow?: number;
  /** The user asked the run to stop. */
  interrupted?: boolean;
}

/** Searches by audience, then buys reports for the top of the list. Every page and every report is stored as its answer comes back. */
export async function buildShortlist(options: ShortlistOptions): Promise<ShortlistOutcome> {
  const outcome: ShortlistOutcome = { creators: [], pagesRead: 0, withoutUserId: 0, unreadable: 0, repeated: 0, emptyPages: 0, reportsBought: 0, reportsKept: 0, reportErrors: [] };
  try {
    await searchPages(options, outcome);
    if (!outcome.stoppedBy && !outcome.interrupted) {
      await addReports(options, outcome);
    }
  } catch (error) {
    // A call was paid for and its answer could not be stored. The run stops and says what it spent.
    if (!(error instanceof StoreWriteError)) {
      throw error;
    }
    outcome.stoppedBy = error;
  }
  return outcome;
}

/**
 * Reads the result pages in order until the API's total is reached or `pages` have been read. A page that fails ends
 * the run. An empty page does not: the API can return one while its total says more remain, and it costs nothing.
 */
async function searchPages({ brief, pages, reads, store, cache, shouldStop, onPage }: ShortlistOptions, outcome: ShortlistOutcome): Promise<void> {
  const seen = new Set<string>();
  for (let page = 0; page < pages; page += 1) {
    if (shouldStop?.()) {
      outcome.interrupted = true;
      return;
    }
    let answer;
    try {
      answer = await reads.searchPage(brief.platform, searchBody(brief, page));
    } catch (error) {
      if (stopsTheRun(error) || error instanceof ModashApiError || error instanceof NoAnswerError) {
        outcome.stoppedBy = error;
        return;
      }
      throw error;
    }
    const withUserId = answer.rows.filter(hasUserId);
    const fresh = uniqBy(withUserId, 'userId').filter((row) => !seen.has(row.userId));
    for (const { userId } of fresh) {
      seen.add(userId);
    }
    const creators = fresh.map((row, i) => creatorFrom(row, outcome.creators.length + i + 1, brief, cache?.get(brief.platform, row.userId)));
    store.put(creators);
    outcome.creators.push(...creators);
    outcome.pagesRead += 1;
    outcome.withoutUserId += answer.rows.length - withUserId.length;
    outcome.unreadable += answer.unreadable;
    outcome.repeated += withUserId.length - fresh.length;
    onPage?.({ page, total: answer.total, creators });
    const returned = answer.rows.length + answer.unreadable;
    if (returned === 0 && page * SEARCH_PAGE_SIZE < answer.total) {
      outcome.emptyPages += 1;
    }
    // A page can come back short, or empty, with more results to come, so the end is where the total says.
    if (page * SEARCH_PAGE_SIZE + returned >= answer.total) {
      return;
    }
    if (withUserId.length > 0 && fresh.length === 0) {
      outcome.nothingNewOnPage = page;
      return;
    }
  }
}

const hasUserId = (row: SearchRow): row is SearchRow & { userId: string } => typeof row.userId === 'string' && row.userId !== '';

function creatorFrom(row: SearchRow & { userId: string }, rank: number, brief: ResolvedBrief, kept: ReportProfile | undefined): Creator {
  const creator: Creator = {
    platform: brief.platform,
    userId: row.userId,
    // On YouTube, `handle` is the channel's short name people type after "@".
    username: row.profile?.handle ?? row.profile?.username ?? null,
    url: row.profile?.url ?? null,
    followers: row.profile?.followers ?? null,
    search: describeBrief(brief),
    rank,
    matched: matchedShares(brief, row.match?.audience),
    report: null,
    review: [],
    reportError: null,
  };
  return kept === undefined ? creator : withReport(creator, brief, kept);
}

const withReport = (creator: Creator, brief: ResolvedBrief, report: ReportProfile): Creator => {
  const shares = reportShares(brief, report.audience, creator.matched);
  return { ...creator, report: shares, review: reviewOf(brief, shares), reportError: null };
};

/** This many reports in a row with no answer, a 429 or a server error is an outage, so the run stops and leaves the rest for a rerun. */
const MAX_FAILED_IN_A_ROW = 3;

// A 503 `retry_later` is the API saying one creator's audience is not ready. It says nothing about the next creator.
export const isOutage = (error: ModashApiError | NoAnswerError): boolean =>
  error instanceof NoAnswerError || error.status === 429 || (error.status >= 500 && error.code !== 'retry_later');

/** Buys a report for each of the top results that has none yet, in rank order, and puts its shares beside the search's. */
async function addReports({ brief, reports, reads, store, cache, shouldStop, onReport }: ShortlistOptions, outcome: ShortlistOutcome): Promise<void> {
  let failedInARow = 0;
  for (const [i, creator] of outcome.creators.slice(0, reports).entries()) {
    // A kept report was put on the creator when the search returned them.
    if (cache?.get(brief.platform, creator.userId) !== undefined) {
      outcome.reportsKept += 1;
      onReport?.(creator, 'kept');
      continue;
    }
    if (shouldStop?.()) {
      outcome.interrupted = true;
      return;
    }
    let report;
    try {
      report = await reads.report(brief.platform, creator.userId);
    } catch (error) {
      if (stopsTheRun(error)) {
        outcome.stoppedBy = error;
        return;
      }
      if (!(error instanceof ModashApiError) && !(error instanceof NoAnswerError)) {
        throw error;
      }
      const failed = { ...creator, reportError: error.message };
      store.put([failed]);
      outcome.creators[i] = failed;
      outcome.reportErrors.push({ message: `@${creator.username ?? creator.userId}: ${error.message}`, askAgain: isOutage(error) || (error instanceof ModashApiError && error.code === 'retry_later') });
      failedInARow = isOutage(error) ? failedInARow + 1 : 0;
      if (failedInARow === MAX_FAILED_IN_A_ROW) {
        outcome.stoppedBy = error;
        outcome.failedInARow = failedInARow;
        return;
      }
      continue;
    }
    failedInARow = 0;
    const reported = withReport(creator, brief, report);
    // The results file first: a report that is paid for is on disk before anything else can fail.
    store.put([reported]);
    cache?.set(brief.platform, creator.userId, report);
    outcome.creators[i] = reported;
    outcome.reportsBought += 1;
    onReport?.(reported, 'bought');
  }
}
