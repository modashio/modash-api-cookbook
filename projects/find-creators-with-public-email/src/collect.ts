import { type Creator, creatorKey, handleOf } from './creators.js';
import { emailsIn } from './emails.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError, stopsTheRun } from './modash/errors.js';
import { MAX_SEARCH_PAGES, type ModashReads, REPORT_COST, SEARCH_PAGE_HOLD, type SearchPage } from './modash/reads.js';
import type { ReportProfile, SearchRow } from './modash/responses.js';
import { freshRows, isLastPage, openPageLog, type PageLog } from './progress.js';
import type { ReportCache } from './report-cache.js';
import { describeFilters, type Search, searchBody } from './search.js';
import { type Store, StoreWriteError } from './store.js';

interface CollectOptions {
  search: Search;
  /** How many creators get a report, from the top of the results. */
  creators: number;
  reads: ModashReads;
  store: Store<Creator>;
  /** The pages earlier runs saved for this search. A saved page is read for free, and each page bought is saved at once. Left out, the pages are kept in memory only. */
  pages?: PageLog;
  /** Left out in mock mode, which keeps no reports. */
  cache?: ReportCache;
  /** Asked before each call. True ends the run there, with everything answered so far stored. */
  shouldStop: () => boolean;
  /** Whether the budget still covers this many more credits. Asked before each page that is bought. */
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
  /** Pages bought by this run. */
  pagesRead: number;
  /** Pages an earlier run saved, read again for free. */
  pagesSaved: number;
  /** Results left out because they had no userId a report can be asked for: none, or one that is only dots. */
  withoutUserId: number;
  /** Results left out because the tool could not read them, such as a follower count that is not a number. */
  unreadable: number;
  /** Results left out because the creator was already returned, on the same page or an earlier one. */
  repeated: number;
  reportsBought: number;
  /** Reports read from the output folder, bought by an earlier run. */
  reportsKept: number;
  /** One entry per failed report, including refusals saved on an earlier run. */
  reportErrors: ReportFailure[];
  stoppedBy?: CreditBudgetExceededError | ModashApiError | NoAnswerError | StoreWriteError;
  /** The run stopped because this many reports in a row got no usable answer. */
  failedInARow?: number;
  /** The user asked the run to stop. */
  interrupted?: boolean;
  pagingStop?: 'no-more-results' | 'page-limit' | 'budget';
}

export interface ReportFailure {
  /** The creator and the error, as the summary prints them. */
  line: string;
  /** A 429, a server error or no answer: the same call may work on a rerun. */
  rerunHelps: boolean;
  /** The API refused the report for that one account. The refusal is saved, and later runs skip the creator. */
  refused: boolean;
  /** The refusal was saved by an earlier run, and this run sent nothing for it. */
  earlier: boolean;
  /** The API said the report is not ready and to try again in a few hours. */
  retryLater: boolean;
}

/**
 * One platform: search for creators who list an email, then buy the report of each of the top ones and read its
 * addresses. Every page and every report is stored as its answer comes back.
 */
export async function collectEmails(options: CollectOptions): Promise<CollectOutcome> {
  const outcome: CollectOutcome = { creators: [], pagesRead: 0, withoutUserId: 0, unreadable: 0, repeated: 0, reportsBought: 0, reportsKept: 0, reportErrors: [], pagesSaved: 0 };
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

async function searchPages({ search, creators: wanted, reads, store, pages = openPageLog(undefined, search, () => {}), cache, shouldStop, canAfford, onPage }: CollectOptions, outcome: CollectOutcome): Promise<void> {
  const seen = new Set<string>();
  for (let page = 0; outcome.creators.length < wanted && page < MAX_SEARCH_PAGES; page += 1) {
    let answer: SearchPage | undefined = pages.pages[page];
    if (answer === undefined) {
      if (shouldStop()) {
        outcome.interrupted = true;
        return;
      }
      // A page is bought only with one report after it, so every run that buys a page also gets a report. The reports of
      // the creators found so far come first: the results are in follower order, so a later page never changes them.
      if (!canAfford(SEARCH_PAGE_HOLD + Math.max(reportsToBuy(outcome.creators, wanted), 1) * REPORT_COST)) {
        outcome.pagingStop = 'budget';
        return;
      }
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
      // Saved before anything else, so a page that is paid for is never bought again, even if the run stops here.
      pages.save(page, answer);
      outcome.pagesRead += 1;
    } else {
      outcome.pagesSaved += 1;
    }
    const { withUserId, fresh } = freshRows(answer, seen);
    const creators = fresh.map((row, i) => creatorFrom(row, outcome.creators.length + i + 1, search, cache?.get(search.platform, row.userId), store));
    store.put(creators);
    outcome.creators.push(...creators);
    outcome.withoutUserId += answer.rows.length - withUserId.length;
    outcome.unreadable += answer.unreadable;
    outcome.repeated += withUserId.length - fresh.length;
    onPage({ page, total: answer.total, creators });
    if (isLastPage(page, answer)) {
      if (outcome.creators.length < wanted) {
        outcome.pagingStop = 'no-more-results';
      }
      return;
    }
  }
  if (outcome.creators.length < wanted) {
    outcome.pagingStop = 'page-limit';
  }
}

/**
 * The reports still to buy for the creators already found. The report loop stops at the budget for the rest. A report
 * the API refused for a reason that is not about the account is asked for again, but it does not hold the next page
 * back: it gets the same answer, which costs nothing, until the cause is fixed.
 */
export const reportsToBuy = (creators: Creator[], wanted: number): number =>
  creators.slice(0, wanted).filter((creator) => creator.emails === null && !creator.reportRefused && !creator.reportFix).length;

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
  if (stored === undefined) {
    return creator;
  }
  // The last error stays with a creator the run does not ask for again, such as one past the budget.
  if (stored.emails === null) {
    return { ...creator, reportError: stored.reportError, ...flags(stored) };
  }
  return { ...creator, emails: stored.emails, notAnEmail: stored.notAnEmail, unreadableContacts: stored.unreadableContacts };
}

const flags = ({ reportRefused, reportFix }: Pick<Creator, 'reportRefused' | 'reportFix'>): Pick<Creator, 'reportRefused' | 'reportFix'> => ({
  ...(reportRefused ? { reportRefused } : {}),
  ...(reportFix ? { reportFix } : {}),
});

/** The creator with the addresses its report lists. Any earlier error is gone. */
function withReport({ reportRefused: _refused, reportFix: _fix, ...creator }: Creator, report: ReportProfile): Creator {
  return { ...creator, ...emailsIn(report), reportError: null };
}

/** This many reports in a row with no answer, a 429 or a server error is an outage, so the run stops and leaves the rest for a rerun. */
const MAX_FAILED_IN_A_ROW = 3;

// A 503 `retry_later` is the API saying one creator's report is not ready. It says nothing about the next creator, so
// it neither adds to the count of failures in a row nor starts it again. Any other answer from the API starts it again.
const isOutage = (error: ModashApiError | NoAnswerError): boolean => error instanceof NoAnswerError || (error.mayPass && error.code !== 'retry_later');

/** Buys a report for each of the top creators that has none yet, in rank order, and reads the addresses it lists. */
async function readReports({ search, creators: wanted, reads, store, cache, shouldStop, onReport }: CollectOptions, outcome: CollectOutcome): Promise<void> {
  let failedInARow = 0;
  for (const [i, creator] of outcome.creators.slice(0, wanted).entries()) {
    if (creator.reportRefused) {
      outcome.reportErrors.push({ line: `${search.platform} ${handleOf(creator)}: ${creator.reportError}`, rerunHelps: false, refused: true, earlier: true, retryLater: false });
      continue;
    }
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
      const rerunHelps = error instanceof NoAnswerError || error.rerunHelps;
      const refused = error instanceof ModashApiError && error.refusesTheAccount;
      const { reportRefused: _refused, reportFix: _fix, ...rest } = creator;
      const failed: Creator = { ...rest, reportError: error.message, ...flags({ reportRefused: refused || undefined, reportFix: (!rerunHelps && !refused) || undefined }) };
      store.put([failed]);
      outcome.creators[i] = failed;
      outcome.reportErrors.push({
        line: `${search.platform} ${handleOf(creator)}: ${error.message}`,
        rerunHelps,
        refused,
        earlier: false,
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
