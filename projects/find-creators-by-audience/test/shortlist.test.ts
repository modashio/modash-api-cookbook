import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from '../src/modash/errors.js';
import type { SearchRow } from '../src/modash/responses.js';
import { type ReportCache, reportCache } from '../src/report-cache.js';
import { NO_PROGRESS, type SearchProgress } from '../src/search-file.js';
import { buyReports, type Creator, creatorIn, creatorKey, NO_AUDIENCE, type ReportsOutcome, searchCreators } from '../src/shortlist.js';
import { openStore, type Store, StoreWriteError } from '../src/store.js';
import { brief, fakeReads, fullPage, reportOf, row } from './fakes.js';

interface FindThenReports {
  brief: typeof brief;
  pages: number;
  /** How many of the top creators the reports step asks for. 0 runs no reports step. */
  reports: number;
  reads: ReturnType<typeof fakeReads>['reads'];
  store: Store<Creator>;
  cache: ReportCache;
  /** Where an earlier run stopped. None by default. */
  progress?: SearchProgress;
  /** Each progress the search saves is pushed here. */
  saved?: SearchProgress[];
  saveProgress?: (progress: SearchProgress, pending: Creator[]) => void;
  shouldStop?: () => boolean;
  onReport?: (creator: Creator, from: 'bought' | 'kept') => void;
}

const NOW = new Date('2026-01-10T09:00:00.000Z');

/** find, then reports for the top `reports`, as a user runs the two commands. */
async function findThenReports({ reports, cache, onReport, progress = NO_PROGRESS, saved = [], saveProgress = (next, pending) => pending.length === 0 && saved.push(next), ...search }: FindThenReports) {
  const found = await searchCreators({ now: NOW, ...search, progress, saveProgress });
  const none: Omit<ReportsOutcome, 'creators'> = { reportsBought: 0, reportsKept: 0, reportErrors: [] };
  if (found.stoppedBy || found.interrupted || reports === 0) {
    return { ...found, ...none };
  }
  const { brief, reads, store, shouldStop } = search;
  const bought = await buyReports({ now: NOW, brief, creators: found.creators.slice(0, reports), reads, store, cache, shouldStop, onReport });
  return { ...found, ...bought, creators: [...bought.creators, ...found.creators.slice(reports)] };
}

describe('searching, then buying reports', () => {
  let dir: string;
  let path: string;
  const store = () => openStore<Creator>(path, { keyOf: creatorKey, rowIn: creatorIn });
  const shortlist = (run: Omit<FindThenReports, 'cache'> & { cache?: ReportCache }) =>
    findThenReports({ ...run, cache: run.cache ?? reportCache(join(dir, 'output', 'reports'), () => {}) });
  const stored = () =>
    readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .flatMap((line) => creatorIn(JSON.parse(line)) ?? []);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-shortlist-'));
    path = join(dir, 'output', 'results.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('ranks creators in the order the API returned them, and stops when the results reach the total', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1), [row(16), row(17)], [row(18)]], total: 17 });
    const outcome = await shortlist({ brief, pages: 5, reports: 0, reads, store: store() });
    assert.deepEqual(asked.pages, [0, 1]);
    assert.equal(outcome.pagesRead, 2);
    assert.deepEqual(outcome.creators.map((c) => c.rank), Array.from({ length: 17 }, (_, i) => i + 1));
    assert.equal(outcome.creators[16]?.username, 'example_17');
  });

  it('saves the progress after each page, and marks the search ended at the total', async () => {
    const saved: SearchProgress[] = [];
    const { reads } = fakeReads({ pages: [fullPage(1), fullPage(16), [row(31)]], total: 31 });
    await shortlist({ brief, pages: 5, reports: 0, reads, store: store(), saved });
    assert.deepEqual(saved, [
      { nextPage: 1, ended: false, lastRank: 15 },
      { nextPage: 2, ended: false, lastRank: 30 },
      { nextPage: 3, ended: true, lastRank: 31 },
    ]);
  });

  it('carries on from the saved page, with the ranks going on from the stored ones', async () => {
    const pages = [fullPage(1), fullPage(16), fullPage(31)];
    const first = fakeReads({ pages, total: 45 });
    await shortlist({ brief, pages: 1, reports: 0, reads: first.reads, store: store() });
    const second = fakeReads({ pages, total: 45 });
    const outcome = await shortlist({ brief, pages: 3, reports: 0, reads: second.reads, store: store(), progress: { nextPage: 1, ended: false } });
    assert.deepEqual(second.asked.pages, [1, 2]);
    assert.deepEqual(outcome.creators.map((c) => c.rank), Array.from({ length: 30 }, (_, i) => i + 16));
    assert.equal(outcome.repeated, 0);
  });

  it('stops at a page that repeats only creators from an earlier run', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1), fullPage(1), fullPage(31)], total: 45 });
    await shortlist({ brief, pages: 1, reports: 0, reads, store: store() });
    const next = await shortlist({ brief, pages: 3, reports: 0, reads, store: store(), progress: { nextPage: 1, ended: false, lastRank: 15 } });
    assert.deepEqual(asked.pages, [0, 1]);
    assert.equal(next.nothingNewOnPage, 1);
    assert.equal(next.repeated, 15);
  });

  it('a page read again because its progress was not saved keeps the rank and the report of each creator, and is not a repeat', async () => {
    const pages = [[row(1), row(2)], [row(3)]];
    const first = fakeReads({ pages, total: 3 });
    await shortlist({ brief, pages: 1, reports: 1, reads: first.reads, store: store() });
    const again = fakeReads({ pages, total: 3 });
    const outcome = await shortlist({ brief, pages: 2, reports: 0, reads: again.reads, store: store() });
    assert.deepEqual(again.asked.pages, [0, 1]);
    assert.equal(outcome.repeated, 0);
    assert.equal(outcome.nothingNewOnPage, undefined);
    assert.deepEqual(outcome.creators.map((c) => [c.userId, c.rank, c.report !== null]), [
      ['1', 1, true],
      ['2', 2, false],
      ['3', 3, false],
    ]);
  });

  it('records a report with no audience as an error a rerun cannot fix, and keeps it so no run buys it again', async () => {
    const { reads, asked } = fakeReads({ report: () => ({ audience: null }) });
    const cache = reportCache(join(dir, 'output', 'reports'), () => {});
    const outcome = await shortlist({ brief, pages: 1, reports: 1, reads, store: store(), cache });
    assert.deepEqual(outcome.reportErrors, [{ message: `@example_1: ${NO_AUDIENCE}`, askAgain: false }]);
    assert.equal(outcome.reportsBought, 1);
    assert.deepEqual(outcome.creators[0] && [outcome.creators[0].report, outcome.creators[0].review, outcome.creators[0].reportError], [null, [], NO_AUDIENCE]);
    const rerun = await buyReports({ now: NOW, brief, creators: store().all().slice(0, 1), reads, store: store(), cache });
    assert.deepEqual(asked.reports, ['1']);
    assert.equal(rerun.reportsKept, 1);
    assert.deepEqual(rerun.reportErrors, outcome.reportErrors);
  });

  it('reads on past a short page when the total says more results remain', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1).slice(0, 14), fullPage(15), [row(30)]], total: 1000 });
    const outcome = await shortlist({ brief, pages: 3, reports: 0, reads, store: store() });
    assert.deepEqual(asked.pages, [0, 1, 2]);
    assert.equal(outcome.creators.length, 30);
  });

  it('does not ask for a page past the total', async () => {
    const exact = fakeReads({ pages: [fullPage(1), fullPage(16)], total: 15 });
    await shortlist({ brief, pages: 3, reports: 0, reads: exact.reads, store: store() });
    assert.deepEqual(exact.asked.pages, [0]);
  });

  it('reads on past an empty page while the total says more remain, and counts it', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1), [], [row(16), row(17)]], total: 17 });
    const outcome = await shortlist({ brief, pages: 5, reports: 0, reads, store: store() });
    assert.deepEqual(asked.pages, [0, 1, 2]);
    assert.equal(outcome.creators.length, 17);
    assert.equal(outcome.emptyPages, 1);
    assert.equal(outcome.stoppedBy, undefined);
  });

  it('stops at --pages when every page past the first comes back empty, so a total that never fills cannot loop', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1)], total: 1000 });
    const outcome = await shortlist({ brief, pages: 4, reports: 0, reads, store: store() });
    assert.deepEqual(asked.pages, [0, 1, 2, 3]);
    assert.equal(outcome.emptyPages, 3);
  });

  it('reads on past a full page whose results all lack a userId, and does not call it a page of repeats', async () => {
    const nameless = Array.from({ length: 15 }, (): SearchRow => ({ profile: { username: 'example_nameless' } }));
    const { reads, asked } = fakeReads({ pages: [fullPage(1), nameless, fullPage(31)], total: 45 });
    const outcome = await shortlist({ brief, pages: 3, reports: 0, reads, store: store() });
    assert.deepEqual(asked.pages, [0, 1, 2]);
    assert.equal(outcome.nothingNewOnPage, undefined);
    assert.equal(outcome.withoutUserId, 15);
    assert.equal(outcome.creators.length, 30);
  });

  it('counts the results it could not read, and goes on to the next page', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1).slice(0, 13), [row(20)]], unreadable: [2, 0] });
    const outcome = await shortlist({ brief, pages: 2, reports: 0, reads, store: store() });
    assert.deepEqual(asked.pages, [0, 1]);
    assert.equal(outcome.unreadable, 2);
    assert.equal(outcome.creators.length, 14);
  });

  it('shows a YouTube channel by its handle when the result gives one', async () => {
    const channel: SearchRow = { userId: 'UC1', profile: { username: 'Example Channel', handle: 'example_channel', url: null, followers: 1000 } };
    const { reads } = fakeReads({ pages: [[channel]] });
    const outcome = await shortlist({ brief: { ...brief, platform: 'youtube', credibility: undefined }, pages: 1, reports: 0, reads, store: store() });
    assert.equal(outcome.creators[0]?.username, 'example_channel');
  });

  it('stops and keeps what it spent when the results file cannot be written after a paid call', async () => {
    const { reads } = fakeReads();
    const s = store();
    chmodSync(dirname(path), 0o500);
    try {
      const outcome = await shortlist({ brief, pages: 1, reports: 1, reads, store: s });
      assert.ok(outcome.stoppedBy instanceof StoreWriteError);
      assert.equal(outcome.pagesRead, 0);
    } finally {
      chmodSync(dirname(path), 0o700);
    }
  });

  it('saves a page and its progress in one step before the results file, then clears the page, and reads no further page in between', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1), fullPage(16)], total: 30 });
    const s = store();
    const steps: unknown[] = [];
    await shortlist({ brief, pages: 2, reports: 0, reads, store: s, saveProgress: (next, pending) => steps.push([next.nextPage, pending.length, s.all().length, asked.pages.length]) });
    assert.deepEqual(steps, [
      [1, 15, 0, 1],
      [1, 0, 15, 1],
      [2, 15, 15, 2],
      [2, 0, 30, 2],
    ]);
  });

  it('keeps a paid page in the results file when its progress cannot be saved, says a rerun pays for it again, and buys no more', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1), fullPage(16)], total: 30 });
    const outcome = await shortlist({
      brief,
      pages: 2,
      reports: 0,
      reads,
      store: store(),
      saveProgress: () => {
        throw new StoreWriteError('a.search.json', new Error('disk full'));
      },
    });
    assert.ok(outcome.stoppedBy instanceof StoreWriteError);
    assert.equal(outcome.pageUnsaved, true);
    assert.equal(stored().length, 15);
    assert.deepEqual(asked.pages, [0]);
  });

  it('stops before the next page when the saved page cannot be cleared, and no page has to be paid for again', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1), fullPage(16)], total: 30 });
    const outcome = await shortlist({
      brief,
      pages: 2,
      reports: 0,
      reads,
      store: store(),
      saveProgress: (_next, pending) => {
        if (pending.length === 0) {
          throw new StoreWriteError('a.search.json', new Error('disk full'));
        }
      },
    });
    assert.ok(outcome.stoppedBy instanceof StoreWriteError);
    assert.equal(outcome.pageUnsaved, undefined);
    assert.equal(stored().length, 15);
    assert.deepEqual(asked.pages, [0]);
  });

  it('reads no more pages than it was asked to', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1), fullPage(16), fullPage(31)] });
    await shortlist({ brief, pages: 2, reports: 0, reads, store: store() });
    assert.deepEqual(asked.pages, [0, 1]);
  });

  it('drops whitespace-only IDs before saving creators or buying reports', async () => {
    const { reads, asked } = fakeReads({ pages: [[{ userId: '   ' }, row(2)]] });
    const results = store();
    const output = await shortlist({ brief, pages: 1, reports: 1, reads, store: results });
    assert.equal(output.withoutUserId, 1);
    assert.deepEqual(results.all().map(({ userId }) => userId), ['2']);
    assert.deepEqual(asked.reports, ['2']);
  });

  it('leaves out a result with no userId and a creator an earlier page returned, and counts both', async () => {
    const first = [...fullPage(1).slice(0, 14), { profile: { username: 'example_nameless', url: null, followers: 5 } }];
    const { reads } = fakeReads({ pages: [first, [row(1), row(20)]], total: 17 });
    const outcome = await shortlist({ brief, pages: 2, reports: 0, reads, store: store() });
    assert.equal(outcome.withoutUserId, 1);
    assert.equal(outcome.repeated, 1);
    assert.deepEqual(outcome.creators.map((c) => c.userId).slice(-2), ['14', '20']);
    assert.equal(outcome.creators.at(-1)?.rank, 15);
  });

  it('buys reports for the top results only, in rank order, and puts their shares beside the search result', async () => {
    const { reads, asked } = fakeReads();
    const outcome = await shortlist({ brief, pages: 1, reports: 2, reads, store: store() });
    assert.deepEqual(asked.reports, ['1', '2']);
    assert.equal(outcome.reportsBought, 2);
    assert.deepEqual(outcome.creators[0]?.report, { locations: [{ title: 'United States', share: 0.4 }], gender: 0.7, age: 0.45, credibility: 0.8 });
    assert.equal(outcome.creators[2]?.report, null);
  });

  it('stores one line per creator, with the report on it', async () => {
    const { reads } = fakeReads();
    const s = store();
    await shortlist({ brief, pages: 1, reports: 1, reads, store: s });
    s.tidy();
    assert.deepEqual(stored().map((c) => [c.userId, c.report === null]), [['1', false], ['2', true], ['3', true]]);
  });

  it('marks a creator whose report is under a floor the search asked for', async () => {
    const { reads } = fakeReads({ report: (userId) => reportOf(userId, userId === '2' ? 0.5 : 0.7) });
    const outcome = await shortlist({ brief, pages: 1, reports: 3, reads, store: store() });
    assert.deepEqual(outcome.creators.map((c) => c.review), [[], ['the report puts the female share at 50%, under the 60% asked'], []]);
  });

  it('does not buy a report an earlier run bought, and still shows it', async () => {
    const cache = reportCache(join(dir, 'output', 'reports'), () => {});
    cache.set('instagram', '1', reportOf('1'));
    const { reads, asked } = fakeReads();
    const sources: string[] = [];
    const outcome = await shortlist({ brief, pages: 1, reports: 2, reads, store: store(), cache, onReport: (c, from) => sources.push(`${c.userId} ${from}`) });
    assert.deepEqual(asked.reports, ['2']);
    assert.deepEqual(sources, ['1 kept', '2 bought']);
    assert.equal(outcome.reportsKept, 1);
    assert.equal(outcome.reportsBought, 1);
    assert.equal(readdirSync(join(dir, 'output', 'reports')).length, 2);
  });

  it('uses a report already on the creator in the results file, with no call', async () => {
    const { reads, asked } = fakeReads();
    const s = store();
    await shortlist({ brief, pages: 1, reports: 1, reads, store: s });
    const emptyCache = reportCache(join(dir, 'other-reports'), () => {});
    const again = await shortlist({ brief, pages: 1, reports: 1, reads, store: s, cache: emptyCache });
    assert.deepEqual(asked.reports, ['1']);
    assert.equal(again.reportsKept, 1);
  });

  it('keeps the reports on the results file when the search runs again', async () => {
    const { reads } = fakeReads();
    await shortlist({ brief, pages: 1, reports: 2, reads, store: store() });
    const s = store();
    const again = await shortlist({ brief, pages: 1, reports: 0, reads, store: s });
    s.tidy();
    assert.deepEqual(again.creators.map((c) => c.report !== null), [true, true, false]);
    assert.deepEqual(stored().filter((c) => c.report !== null).map((c) => c.userId), ['1', '2']);
  });

  it('leaves out a creator listed twice on one page, and asks for their report once', async () => {
    const { reads, asked } = fakeReads({ pages: [[row(7), row(7), row(8)]] });
    const outcome = await shortlist({ brief, pages: 1, reports: 3, reads, store: store() });
    assert.deepEqual(asked.reports, ['7', '8']);
    assert.equal(outcome.repeated, 1);
    assert.deepEqual(stored().filter((c) => c.report !== null).map((c) => [c.userId, c.rank]), [['7', 1], ['8', 2]]);
  });

  it('does not send a paid report again for a creator listed twice, when the first call got no answer', async () => {
    const noAnswer = new NoAnswerError('instagram/profile/7/report', new Error('socket hang up'));
    const { reads, asked } = fakeReads({ pages: [[row(7), row(7), row(8)]], report: (userId) => (userId === '7' ? noAnswer : reportOf(userId)) });
    await shortlist({ brief, pages: 1, reports: 3, reads, store: store() });
    assert.deepEqual(asked.reports, ['7', '8']);
  });

  it('stops reading when every result on a page repeats a creator, so a page that repeats is not paid for again and again', async () => {
    const { reads, asked } = fakeReads({ pages: Array.from({ length: 20 }, () => fullPage(1)), total: 300 });
    const outcome = await shortlist({ brief, pages: 20, reports: 0, reads, store: store() });
    assert.deepEqual(asked.pages, [0, 1]);
    assert.equal(outcome.nothingNewOnPage, 1);
    assert.equal(outcome.repeated, 15);
    assert.equal(outcome.creators.length, 15);
  });
  it('keeps going after a report the API refuses, and notes the error on that creator', async () => {
    const notReady = new ModashApiError('instagram/profile/1/report', 503, 'retry_later', 'Retry later');
    const { reads, asked } = fakeReads({ report: (userId) => (userId === '1' ? notReady : reportOf(userId)) });
    const s = store();
    const outcome = await shortlist({ brief, pages: 1, reports: 3, reads, store: s });
    assert.deepEqual(asked.reports, ['1', '2', '3']);
    assert.deepEqual(outcome.reportErrors.map((error) => error.askAgain), [true]);
    assert.match(outcome.creators[0]?.reportError ?? '', /retry_later/);
    s.tidy();
    assert.match(stored()[0]?.reportError ?? '', /retry_later/);
    assert.equal(outcome.stoppedBy, undefined);
  });

  it('marks a refused report as one a later run cannot get', async () => {
    const refused = new ModashApiError('instagram/profile/1/report', 404, 'not_found', 'Not found');
    const { reads } = fakeReads({ report: (userId) => (userId === '1' ? refused : reportOf(userId)) });
    const outcome = await shortlist({ brief, pages: 1, reports: 2, reads, store: store() });
    assert.deepEqual(outcome.reportErrors.map((error) => error.askAgain), [false]);
  });

  it('does not read three reports that are not ready as an outage', async () => {
    const notReady = new ModashApiError('instagram/profile/x/report', 503, 'retry_later', 'Retry later');
    const { reads, asked } = fakeReads({ pages: [[row(1), row(2), row(3), row(4)]], report: () => notReady });
    const outcome = await shortlist({ brief, pages: 1, reports: 4, reads, store: store() });
    assert.equal(asked.reports.length, 4);
    assert.equal(outcome.failedInARow, undefined);
  });

  it('stops after three reports in a row get no answer or a server error', async () => {
    const failures = [new NoAnswerError('instagram/profile/1/report', new Error('timed out')), new ModashApiError('p', 500, undefined, ''), new ModashApiError('p', 429, undefined, '')];
    const { reads, asked } = fakeReads({ pages: [[row(1), row(2), row(3), row(4)]], report: (userId) => failures[Number(userId) - 1] ?? reportOf(userId) });
    const outcome = await shortlist({ brief, pages: 1, reports: 4, reads, store: store() });
    assert.deepEqual(asked.reports, ['1', '2', '3']);
    assert.equal(outcome.failedInARow, 3);
    assert.ok(outcome.stoppedBy);
  });

  it('stops at once when the budget is spent or the token is refused, and keeps what was answered', async () => {
    for (const error of [new CreditBudgetExceededError(1, 1), new ModashApiError('instagram/profile/2/report', 401, 'api_token_invalid', '')]) {
      rmSync(dirname(path), { recursive: true, force: true });
      const { reads, asked } = fakeReads({ report: (userId) => (userId === '2' ? error : reportOf(userId)) });
      const s = store();
      const outcome = await shortlist({ brief, pages: 1, reports: 3, reads, store: s });
      assert.deepEqual(asked.reports, ['1', '2']);
      assert.equal(outcome.stoppedBy, error);
      assert.equal(outcome.reportsBought, 1);
      s.tidy();
      assert.equal(stored().length, 3);
    }
  });

  it('ends the run when a page of results fails, buys no report, and keeps the pages already read', async () => {
    const down = new ModashApiError('instagram/search', 500, undefined, '');
    const { reads, asked } = fakeReads({ pages: [fullPage(1), fullPage(16)], total: 45, searchError: down });
    const outcome = await shortlist({ brief, pages: 2, reports: 2, reads, store: store() });
    assert.equal(outcome.stoppedBy, down);
    assert.deepEqual(asked.reports, []);
    assert.equal(stored().length, 15);
  });

  it('stops before the next call when asked to, with every answer so far stored', async () => {
    const { reads, asked } = fakeReads();
    let bought = 0;
    const outcome = await shortlist({ brief, pages: 1, reports: 3, reads, store: store(), shouldStop: () => bought >= 1, onReport: () => (bought += 1) });
    assert.equal(outcome.interrupted, true);
    assert.deepEqual(asked.reports, ['1']);
  });

  it('lets an error that is not from the API through, so a bug is not reported as a failed call', async () => {
    const { reads } = fakeReads({ report: () => new TypeError('a bug') });
    await assert.rejects(shortlist({ brief, pages: 1, reports: 1, reads, store: store() }), TypeError);
  });
});

describe('a report that cannot be kept', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audience-unkept-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('is in the results file all the same, with a warning, and the run goes on', async () => {
    writeFileSync(join(dir, 'a-file'), '');
    const warnings: string[] = [];
    const path = join(dir, 'output', 'results.jsonl');
    const store = openStore<Creator>(path, { keyOf: creatorKey, rowIn: creatorIn });
    const cache = reportCache(join(dir, 'a-file', 'reports'), (line) => warnings.push(line));
    const outcome = await findThenReports({ brief, pages: 1, reports: 2, reads: fakeReads().reads, store, cache });
    assert.equal(outcome.reportsBought, 2);
    assert.equal(readFileSync(path, 'utf8').split('\n').filter((line) => line.includes('"report":{')).length, 2);
    assert.match(warnings[0] ?? '', /Could not keep the report for 1 in .*another search that finds this creator would buy it again/);
  });

  it('with no audience is not bought again when only its row says so', async () => {
    writeFileSync(join(dir, 'a-file'), '');
    const path = join(dir, 'output', 'results.jsonl');
    const store = openStore<Creator>(path, { keyOf: creatorKey, rowIn: creatorIn });
    const cache = reportCache(join(dir, 'a-file', 'reports'), () => {});
    const { reads, asked } = fakeReads({ report: () => ({ audience: null }) });
    await findThenReports({ brief, pages: 1, reports: 1, reads, store, cache });
    const rerun = await buyReports({ now: NOW, brief, creators: store.all().slice(0, 1), reads, store, cache });
    assert.deepEqual(asked.reports, ['1']);
    assert.equal(rerun.reportsKept, 1);
    assert.deepEqual(rerun.reportErrors, [{ message: `@example_1: ${NO_AUDIENCE}`, askAgain: false }]);
  });
});
