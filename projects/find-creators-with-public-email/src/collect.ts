import { uniqBy } from 'lodash-es';

import { type Creator, creatorKey, handleOf } from './creators.js';
import { emailsIn } from './emails.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError, stopsTheRun } from './modash/errors.js';
import { MAX_SEARCH_PAGES, type ModashReads, REPORT_COST, SEARCH_PAGE_HOLD, SEARCH_PAGE_SIZE } from './modash/reads.js';
import type { ReportProfile, SearchRow } from './modash/responses.js';
import type { ReportCache } from './report-cache.js';
import { describeFilters, type Search, searchBody } from './search.js';
import { type Store, StoreWriteError } from './store.js';

interface CollectOptions {
  search: Search;
  /** How many creators get a report, from the top of the results. */
  creators: number;
  reads: ModashReads;
  store: Store<Creator>;
  /** Left out in mock mode, which keeps no reports. */
  cache?: ReportCache;
  /** Asked before each call. True ends the run there, with everything answered so far stored. */
  shouldStop: () => boolean;
  /** Whether the budget still covers this many more credits. Asked before a page beyond the ones planned. */
  canAfford: (credits: number) => boolean;
  onPage: (page: PageOutcome) => void;
  onReport: (creator: Creator, source: 'bought' | 'kept') => void;
}

export interface PageOutcome {
  /** The page number sent to the API. The first page is 0. */
  page: number;
  total: number;
  creators: Creator[];
}

export interface CollectOutcome {
  /** The creators the pages returned, in the API's order. Only the first `creators` of them get a report. */
  creators: Creator[];
  pagesRead: number;
  /** Results left out because they had no userId a report can be asked for: none, or one that is only dots. */
  withoutUserId: number;
  /** Results left out because the tool could not read them, such as a follower count that is not a number. */
  unreadable: number;
  /** Results left out because the creator was already returned, on the same page or an earlier one. */
  repeated: number;
  reportsBought: number;
  /** Reports read from the output folder, bought by an earlier run. */
  reportsKept: number;
  /** One entry per report that failed. A rerun asks for each again, and `rerunHelps` says whether that can work. */
  reportErrors: ReportFailure[];
  stoppedBy?: CreditBudgetExceededError | ModashApiError | NoAnswerError | StoreWriteError;
  /** The run stopped because this many reports in a row got no usable answer. */
  failedInARow?: number;
  /** The user asked the run to stop. */
  interrupted?: boolean;
  /**
   * Why the paging ended before the creators asked for: the API's count says no more results remain, a page added no
   * new creator, the last page the API pages to was read, or the budget would not cover another page and the reports.
   */
  pagingStop?: 'no-more-results' | 'no-new-creator' | 'page-limit' | 'budget';
}

export interface ReportFailure {
  /** The creator and the error, as the summary prints them. */
  line: string;
  /** False when the API refused the call for this account, so a rerun fails the same way. */
  rerunHelps: boolean;
  /** The API said the report is not ready and to try again in a few hours. */
  retryLater: boolean;
}

/** The pages one search needs for this many creators, 15 results a page, when no page comes back short. */
export const pagesFor = (creators: number): number => Math.ceil(creators / SEARCH_PAGE_SIZE);

/**
 * One platform: search for creators who list an email, then buy the report of each of the top ones and read its
 * addresses. Every page and every report is stored as its answer comes back.
 */
export async function collectEmails(options: CollectOptions): Promise<CollectOutcome> {
  const outcome: CollectOutcome = { creators: [], pagesRead: 0, withoutUserId: 0, unreadable: 0, repeated: 0, reportsBought: 0, reportsKept: 0, reportErrors: [] };
  try {
    await searchPages(options, outcome);
    // A budget that stops the paging still leaves the creators found, so their reports are bought until it runs out.
    const pagingStop = outcome.stoppedBy;
    if (pagingStop instanceof CreditBudgetExceededError) {
      outcome.stoppedBy = undefined;
    }
    if (!outcome.stoppedBy && !outcome.interrupted) {
      await readReports(options, outcome);
    }
    outcome.stoppedBy ??= pagingStop;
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
 * Reads the result pages in order until there are enough creators, the API's total is reached or the last page the
 * API pages to. A short page, an empty one, or one that repeats creators, means one more page, while the budget also
 * covers the reports still to buy. An empty page says nothing about the pages after it, so it never ends the paging. A
 * page of results that adds no new creator ends it, and so does a page that fails.
 */
async function searchPages({ search, creators: wanted, reads, store, cache, shouldStop, canAfford, onPage }: CollectOptions, outcome: CollectOutcome): Promise<void> {
  const seen = new Set<string>();
  for (let page = 0; outcome.creators.length < wanted && page < MAX_SEARCH_PAGES; page += 1) {
    if (shouldStop()) {
      outcome.interrupted = true;
      return;
    }
    if (page >= pagesFor(wanted) && !canAfford(SEARCH_PAGE_HOLD + Math.max(reportsToBuy(outcome.creators, wanted), 1) * REPORT_COST)) {
      outcome.pagingStop = 'budget';
      return;
    }
    let answer;
    try {
      answer = await reads.searchPage(search.platform, searchBody(search, page));
    } catch (error) {
      // Ctrl-C during the wait before a retry leaves the last 429 or server error: the run stopped because it was asked to.
      if (error instanceof ModashApiError && error.mayPass && shouldStop()) {
        outcome.interrupted = true;
        return;
      }
      if (error instanceof CreditBudgetExceededError || error instanceof ModashApiError || error instanceof NoAnswerError) {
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
    const creators = fresh.map((row, i) => creatorFrom(row, outcome.creators.length + i + 1, search, cache?.get(search.platform, row.userId), store));
    store.put(creators);
    outcome.creators.push(...creators);
    outcome.pagesRead += 1;
    outcome.withoutUserId += answer.rows.length - withUserId.length;
    outcome.unreadable += answer.unreadable;
    outcome.repeated += withUserId.length - fresh.length;
    onPage({ page, total: answer.total, creators });
    const returned = answer.rows.length + answer.unreadable;
    // A page can come back short, or empty, with more results to come, so the end is where the total says.
    if ((returned === 0 ? (page + 1) * SEARCH_PAGE_SIZE : page * SEARCH_PAGE_SIZE + returned) >= answer.total) {
      if (outcome.creators.length < wanted) {
        outcome.pagingStop = 'no-more-results';
      }
      return;
    }
    if (page > 0 && returned > 0 && creators.length === 0) {
      outcome.pagingStop = 'no-new-creator';
      return;
    }
  }
  if (outcome.creators.length < wanted) {
    outcome.pagingStop = 'page-limit';
  }
}

/** The reports still to buy for the creators already found. The report loop stops at the budget for the rest. */
const reportsToBuy = (creators: Creator[], wanted: number): number => creators.slice(0, wanted).filter((creator) => creator.emails === null).length;

/** An id of only dots would name another path: a URL folds "." and ".." away. */
const hasUserId = (row: SearchRow): row is SearchRow & { userId: string } => typeof row.userId === 'string' && !/^\.*$/.test(row.userId);

/**
 * The creator on a result row, with the addresses of a report bought before: from the kept report, or else from the
 * results file, so a rerun never writes a row with no addresses over one that has them.
 */
function creatorFrom(row: SearchRow & { userId: string }, rank: number, search: Search, kept: ReportProfile | undefined, store: Store<Creator>): Creator {
  const creator: Creator = {
    platform: search.platform,
    userId: row.userId,
    // On YouTube, `handle` is the channel's short name people type after "@".
    // An empty one is no handle.
    username: row.profile?.handle || row.profile?.username || null,
    url: row.profile?.url ?? null,
    followers: row.profile?.followers ?? null,
    search: `${search.platform}: ${describeFilters({ ...search, location: search.location?.title })}`,
    rank,
    emails: null,
    notAnEmail: 0,
    unreadableContacts: 0,
    reportError: null,
  };
  if (kept !== undefined) {
    return withReport(creator, kept);
  }
  const stored = store.get(creatorKey(creator));
  if (stored === undefined || stored.emails === null) {
    return creator;
  }
  return { ...creator, emails: stored.emails, notAnEmail: stored.notAnEmail, unreadableContacts: stored.unreadableContacts };
}

const withReport = (creator: Creator, report: ReportProfile): Creator => ({ ...creator, ...emailsIn(report), reportError: null });

/** This many reports in a row with no answer, a 429 or a server error is an outage, so the run stops and leaves the rest for a rerun. */
const MAX_FAILED_IN_A_ROW = 3;

// A 503 `retry_later` is the API saying one creator's report is not ready. It says nothing about the next creator, so
// it neither adds to the count of failures in a row nor starts it again. Any other answer from the API starts it again.
const isOutage = (error: ModashApiError | NoAnswerError): boolean => error instanceof NoAnswerError || (error.mayPass && error.code !== 'retry_later');

/** Buys a report for each of the top creators that has none yet, in rank order, and reads the addresses it lists. */
async function readReports({ search, creators: wanted, reads, store, cache, shouldStop, onReport }: CollectOptions, outcome: CollectOutcome): Promise<void> {
  let failedInARow = 0;
  for (const [i, creator] of outcome.creators.slice(0, wanted).entries()) {
    // A report bought before was put on the creator when the search returned them.
    if (creator.emails !== null) {
      outcome.reportsKept += 1;
      onReport(creator, 'kept');
      continue;
    }
    if (shouldStop()) {
      outcome.interrupted = true;
      return;
    }
    let report;
    try {
      report = await reads.report(search.platform, creator.userId);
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
      outcome.reportErrors.push({
        line: `${search.platform} ${handleOf(creator)}: ${error.message}`,
        rerunHelps: error instanceof NoAnswerError || error.rerunHelps,
        retryLater: error instanceof ModashApiError && error.code === 'retry_later',
      });
      // Ctrl-C during the wait before a retry leaves the last 429 or server error: the run stopped because it was asked to.
      if (error instanceof ModashApiError && error.mayPass && shouldStop()) {
        outcome.interrupted = true;
        return;
      }
      failedInARow = isOutage(error) ? failedInARow + 1 : error instanceof ModashApiError && error.code === 'retry_later' ? failedInARow : 0;
      if (failedInARow === MAX_FAILED_IN_A_ROW) {
        outcome.stoppedBy = error;
        outcome.failedInARow = failedInARow;
        return;
      }
      continue;
    }
    failedInARow = 0;
    const reported = withReport(creator, report);
    // The reports folder first: it never throws, so a report that is paid for is on disk even if the results file fails.
    cache?.set(search.platform, creator.userId, report);
    store.put([reported]);
    outcome.creators[i] = reported;
    outcome.reportsBought += 1;
    onReport(reported, 'bought');
  }
}
