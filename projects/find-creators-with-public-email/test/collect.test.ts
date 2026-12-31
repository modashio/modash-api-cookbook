import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { collectEmails } from '../src/collect.js';
import { pagesFor } from '../src/progress.js';
import { type Creator, creatorIn, creatorKey } from '../src/creators.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from '../src/modash/errors.js';
import { reportCache } from '../src/report-cache.js';
import type { Search, SearchBody } from '../src/search.js';
import { openStore, type Store, StoreWriteError } from '../src/store.js';
import { fakeReads, fullPage, reportOf, row, search, unwatched, keptOf, retention, topPicks } from './fakes.js';

describe('collecting addresses on one platform', () => {
  let dir: string;
  let store: Store<Creator>;
  const collect = (reads: ReturnType<typeof fakeReads>['reads'], creators = 15, more: object = {}) => collectEmails({ ...unwatched, search, creators, picks: topPicks(creators), reads, store, ...more });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-collect-'));
    store = openStore<Creator>(join(dir, 'creators.jsonl'), { keyOf: creatorKey, rowIn: creatorIn });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads as many pages as the creators asked for need, 15 results a page', () => {
    assert.deepEqual([1, 15, 16, 30, 31].map(pagesFor), [1, 1, 2, 2, 3]);
  });

  it('buys the reports of the top creators only, in rank order, and reads their addresses', async () => {
    const { reads, asked } = fakeReads();
    const outcome = await collect(reads, 2);
    assert.deepEqual(asked.reports, ['1', '2']);
    assert.deepEqual(outcome.creators.map((c) => c.emails), [['creator1@example.com'], ['creator2@example.com'], null]);
    assert.equal(outcome.reportsBought, 2);
    assert.deepEqual(store.rows().map((c) => [c.userId, c.emails]), [['1', ['creator1@example.com']], ['2', ['creator2@example.com']], ['3', null]]);
  });

  it('reads a second page only when more creators are asked for than one page holds, and stops at the total', async () => {
    const two = fakeReads({ pages: [fullPage(1), fullPage(16)], total: 40 });
    await collect(two.reads, 20);
    assert.deepEqual(two.asked.pages, [0, 1]);
    const short = fakeReads({ pages: [fullPage(1), fullPage(16)], total: 15 });
    await collect(short.reads, 20);
    assert.deepEqual(short.asked.pages, [0]);
  });

  it('keeps a creator whose report lists no email, with an empty list, so the contact list leaves them out', async () => {
    const { reads } = fakeReads({ report: () => ({ contacts: [], unreadableContacts: 0 }) });
    const outcome = await collect(reads, 1);
    assert.deepEqual(outcome.creators[0]?.emails, []);
  });

  it('leaves out a result with no userId, and a creator returned twice, and asks for one report each', async () => {
    const { reads, asked } = fakeReads({ pages: [[row(1), { profile: { username: 'example_no_id' } }, row(1), row(2)]] });
    const outcome = await collect(reads, 15);
    assert.equal(outcome.withoutUserId, 1);
    assert.equal(outcome.repeated, 1);
    assert.deepEqual(asked.reports, ['1', '2']);
  });

  it('does not buy a report an earlier run kept, and still reads its addresses', async () => {
    const cache = reportCache(join(dir, 'reports'), retention, () => {});
    cache.set('instagram', '1', keptOf('1'));
    const { reads, asked } = fakeReads();
    const outcome = await collect(reads, 2, { cache });
    assert.deepEqual(asked.reports, ['2']);
    assert.equal(outcome.reportsKept, 1);
    assert.deepEqual(outcome.creators[0]?.emails, ['creator1@example.com']);
  });

  it('keeps going after a report the API refuses, and notes the error on that creator', async () => {
    const { reads } = fakeReads({ report: (id) => (id === '1' ? new ModashApiError('instagram/profile/1/report', 404, 'account_not_found', 'not found') : reportOf(id)) });
    const outcome = await collect(reads, 2);
    assert.match(outcome.creators[0]?.reportError ?? '', /account_not_found/);
    assert.deepEqual(outcome.creators[1]?.emails, ['creator2@example.com']);
    assert.equal(outcome.reportErrors.length, 1);
    assert.equal(outcome.stoppedBy, undefined);
  });

  it('says a rerun helps for a server error or no answer, and not for a report the API refuses for the account', async () => {
    const errors: Record<string, Error> = {
      '1': new ModashApiError('instagram/profile/1/report', 404, 'account_not_found', 'Account not found'),
      '2': new ModashApiError('instagram/profile/2/report', 500, undefined, ''),
      '3': new ModashApiError('instagram/profile/3/report', 503, 'retry_later', 'Retry later'),
    };
    const { reads } = fakeReads({ pages: [[row(1), row(2), row(3), row(4)]], report: (userId) => errors[userId] ?? new NoAnswerError('instagram/profile/4/report', new Error('timed out')) });
    const outcome = await collect(reads, 4);
    assert.deepEqual(outcome.reportErrors.map(({ rerunHelps, retryLater }) => [rerunHelps, retryLater]), [[false, false], [true, false], [true, true], [true, false]]);
  });

  it('does not read three reports that are not ready as an outage', async () => {
    const { reads } = fakeReads({ report: (id) => new ModashApiError(`instagram/profile/${id}/report`, 503, 'retry_later', 'later') });
    const outcome = await collect(reads, 3);
    assert.equal(outcome.reportErrors.length, 3);
    assert.equal(outcome.stoppedBy, undefined);
  });

  it('counts three reports with no answer as an outage when reports that are not ready come between them', async () => {
    const { reads, asked } = fakeReads({
      pages: [fullPage(1)],
      report: (id) => (Number(id) % 2 === 0 ? new ModashApiError(`instagram/profile/${id}/report`, 503, 'retry_later', 'later') : new NoAnswerError('report', 'timed out')),
    });
    const outcome = await collect(reads, 8);
    assert.equal(outcome.failedInARow, 3);
    assert.equal(asked.reports.length, 5);
  });

  it('stops after three reports in a row get no answer or a server error', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1)], report: () => new NoAnswerError('report', 'timed out') });
    const outcome = await collect(reads, 15);
    assert.deepEqual(asked.reports, ['1', '2', '3']);
    assert.equal(outcome.failedInARow, 3);
  });

  it('starts the count of failures again when the API refuses a report in between', async () => {
    const { reads, asked } = fakeReads({
      pages: [fullPage(1)],
      report: (id) => (Number(id) % 2 === 1 ? new ModashApiError('report', 500, undefined, '') : new ModashApiError('report', 404, undefined, '')),
    });
    const outcome = await collect(reads, 15);
    assert.equal(asked.reports.length, 15);
    assert.equal(outcome.failedInARow, undefined);
  });

  it('stops at once when the budget is spent, and keeps what was answered', async () => {
    const { reads } = fakeReads({ report: (id) => (id === '2' ? new CreditBudgetExceededError(1, 1) : reportOf(id)) });
    const outcome = await collect(reads, 3);
    assert.ok(outcome.stoppedBy instanceof CreditBudgetExceededError);
    assert.deepEqual(store.rows().map((c) => c.emails), [['creator1@example.com'], null, null]);
  });

  it('buys no report when the search fails', async () => {
    const { reads, asked } = fakeReads({ searchError: new ModashApiError('instagram/search', 500, undefined, '') });
    const outcome = await collect(reads, 3);
    assert.ok(outcome.stoppedBy instanceof ModashApiError);
    assert.deepEqual(asked.reports, []);
  });

  it('stops before the next call when asked to', async () => {
    const { reads, asked } = fakeReads();
    let calls = 0;
    const outcome = await collect(reads, 3, { shouldStop: () => ++calls > 2 });
    assert.equal(outcome.interrupted, true);
    assert.deepEqual(asked.reports, ['1']);
  });

  it('reads more pages when a page comes back short, until the creators asked for are in', async () => {
    const short = fakeReads({ pages: [fullPage(1).slice(0, 10), fullPage(11).slice(0, 10)], total: 100 });
    const outcome = await collect(short.reads, 15);
    assert.deepEqual(short.asked.pages, [0, 1]);
    assert.equal(short.asked.reports.length, 15);
    assert.equal(outcome.creators.length, 20);
  });

  it('reads another page when results repeat a creator, so the reports asked for are all bought', async () => {
    const repeats = fakeReads({ pages: [fullPage(1), [...fullPage(1).slice(0, 6), ...fullPage(16).slice(0, 9)], fullPage(25)], total: 100 });
    await collect(repeats.reads, 30);
    assert.deepEqual(repeats.asked.pages, [0, 1, 2]);
    assert.equal(repeats.asked.reports.length, 30);
  });

  it('keeps a bought report in the reports folder when the results file cannot be written', async () => {
    const cache = reportCache(join(dir, 'reports'), retention, () => {});
    let puts = 0;
    const failing: Store<Creator> = {
      ...store,
      put: (rows) => {
        puts += 1;
        if (puts > 1) {
          throw new StoreWriteError('creators.jsonl', new Error('disk full'));
        }
        store.put(rows);
      },
    };
    const { reads } = fakeReads();
    const outcome = await collectEmails({ ...unwatched, search, creators: 1, picks: topPicks(1), reads, store: failing, cache });
    assert.ok(outcome.stoppedBy instanceof StoreWriteError);
    assert.deepEqual(cache.get('instagram', '1'), keptOf('1'));
  });
});

describe('paging when pages add few creators', () => {
  let dir: string;
  let store: Store<Creator>;
  const collect = (reads: ReturnType<typeof fakeReads>['reads'], creators: number) => collectEmails({ ...unwatched, search, creators, picks: topPicks(creators), reads, store });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-paging-'));
    store = openStore<Creator>(join(dir, 'creators.jsonl'), { keyOf: creatorKey, rowIn: creatorIn });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads past pages with only repeated or unusable creators', async () => {
    const { reads, asked } = fakeReads({ pages: [[row(1)], [row(1)], [{}], [row(2)]], total: 46 });
    const outcome = await collect(reads, 2);
    assert.deepEqual(asked.pages, [0, 1, 2, 3]);
    assert.deepEqual(asked.reports, ['1', '2']);
    assert.equal(outcome.repeated, 1);
    assert.equal(outcome.withoutUserId, 1);
  });

  it('reads past an empty page while the total says more results remain', async () => {
    const { reads, asked } = fakeReads({ pages: [[], [row(1), row(2)], [], [row(3)]], total: 60 });
    const outcome = await collect(reads, 3);
    assert.deepEqual(asked.pages, [0, 1, 2, 3]);
    assert.deepEqual(asked.reports, ['1', '2', '3']);
    assert.equal(outcome.pagingStop, undefined);
  });

  it('reads on past empty pages, however many come in a row, until the total says no results remain', async () => {
    const { reads, asked } = fakeReads({ pages: [[row(1)]], total: 90 });
    const outcome = await collect(reads, 15);
    assert.deepEqual(asked.pages, [0, 1, 2, 3, 4, 5]);
    assert.equal(outcome.pagingStop, 'no-more-results');
    assert.deepEqual(asked.reports, ['1']);
  });

  it('reads past empty pages up to the last page the API pages to, and says so', async () => {
    const { reads, asked } = fakeReads({ pages: [[row(1)]], total: 1_000_000 });
    const outcome = await collect(reads, 15);
    assert.equal(asked.pages.length, 666);
    assert.equal(asked.pages.at(-1), 665);
    assert.equal(outcome.pagingStop, 'page-limit');
  });

  it('ends at an empty page when the total says nothing remains, and says the search has fewer creators than asked for', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1)], total: 30 });
    const outcome = await collect(reads, 40);
    assert.deepEqual(asked.pages, [0, 1]);
    assert.equal(outcome.pagingStop, 'no-more-results');
  });

  it('sets no paging stop when the search has the creators asked for', async () => {
    const { reads } = fakeReads({ pages: [fullPage(1)], total: 15 });
    assert.equal((await collect(reads, 15)).pagingStop, undefined);
  });

  it('reads no extra page the budget cannot cover together with the reports still to buy', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1).slice(0, 10), fullPage(11)], total: 100 });
    // Enough for the first page and one report, not for a second page and the 10 reports the first page found.
    const outcome = await collectEmails({ ...unwatched, search, creators: 15, picks: topPicks(15), reads, store, canAfford: (credits) => credits <= 1.15 });
    assert.deepEqual(asked.pages, [0]);
    assert.equal(asked.reports.length, 10);
    assert.equal(outcome.creators.length, 10);
  });

  it('sets aside budget only for the reports of creators already found, so a tight budget still reads another page', async () => {
    const { reads, asked } = fakeReads({ pages: [fullPage(1).slice(0, 2), fullPage(3)], total: 100 });
    await collectEmails({ ...unwatched, search, creators: 15, picks: topPicks(15), reads, store, canAfford: (credits) => credits <= 10 });
    assert.deepEqual(asked.pages, [0, 1]);
  });

  it('still buys the reports of the creators found when the budget stops the paging', async () => {
    const fake = fakeReads({ pages: [fullPage(1).slice(0, 10)], total: 100 });
    const reads = {
      ...fake.reads,
      searchPage: async (platform: Search['platform'], body: SearchBody) => {
        if (body.page > 0) {
          throw new CreditBudgetExceededError(10, 9.9);
        }
        return fake.reads.searchPage(platform, body);
      },
    };
    const outcome = await collectEmails({ ...unwatched, search, creators: 15, picks: topPicks(15), reads, store });
    assert.equal(fake.asked.reports.length, 10);
    assert.ok(outcome.stoppedBy instanceof CreditBudgetExceededError);
  });
});

describe('a rerun of the same search', () => {
  let dir: string;
  const path = () => join(dir, 'creators.jsonl');
  const reopened = () => openStore<Creator>(path(), { keyOf: creatorKey, rowIn: creatorIn });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-rerun-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps a refused report on rerun but asks again after a temporary failure', async () => {
    const first = fakeReads({ report: (id) => id === '1'
      ? new ModashApiError('report', 403, 'private_account', 'Private account')
      : new ModashApiError('report', 503, 'retry_later', 'Retry later') });
    await collectEmails({ ...unwatched, search, creators: 2, picks: topPicks(2), reads: first.reads, store: reopened() });
    const second = fakeReads();
    const outcome = await collectEmails({ ...unwatched, search, creators: 2, picks: topPicks(2), reads: second.reads, store: reopened() });
    assert.deepEqual(second.asked.reports, ['2']);
    assert.equal(outcome.reportsBought, 1);
    assert.equal(outcome.reportsKept, 0);
    assert.equal(outcome.reportErrors.length, 1);
    assert.equal(outcome.reportErrors[0]?.rerunHelps, false);
    assert.match(outcome.reportErrors[0]?.line ?? '', /private_account/);
    assert.equal(outcome.creators[1]?.reportError, null);
  });

  it('keeps the addresses in the results file when the kept reports are gone, and buys no report again', async () => {
    const reports = join(dir, 'reports');
    await collectEmails({ ...unwatched, search, creators: 2, picks: topPicks(2), reads: fakeReads().reads, store: reopened(), cache: reportCache(reports, retention, () => {}) });
    rmSync(reports, { recursive: true });
    const notReady = fakeReads({ report: (id) => new ModashApiError(`instagram/profile/${id}/report`, 503, 'retry_later', 'later') });
    const store = reopened();
    const outcome = await collectEmails({ ...unwatched, search, creators: 1, picks: topPicks(1), reads: notReady.reads, store, cache: reportCache(reports, retention, () => {}) });
    assert.deepEqual(notReady.asked.reports, []);
    assert.equal(outcome.reportsKept, 1);
    assert.deepEqual(store.rows().map((c) => c.emails), [['creator1@example.com'], ['creator2@example.com'], null]);
  });
});

describe('results with an id no report URL can carry', () => {
  let dir: string;
  let store: Store<Creator>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-ids-'));
    store = openStore<Creator>(join(dir, 'creators.jsonl'), { keyOf: creatorKey, rowIn: creatorIn });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('leaves out a result whose userId is only dots, and asks for no report for it', async () => {
    const { reads, asked } = fakeReads({ pages: [[row(1), { userId: '.', profile: {} }, { userId: '..', profile: {} }, { userId: '', profile: {} }]] });
    const outcome = await collectEmails({ ...unwatched, search, creators: 15, picks: topPicks(15), reads, store });
    assert.equal(outcome.withoutUserId, 3);
    assert.deepEqual(asked.reports, ['1']);
  });

  it('takes the username of a YouTube channel whose handle is empty', async () => {
    const { reads } = fakeReads({ pages: [[{ userId: 'UCexample1', profile: { handle: '', username: 'example_channel' } }, { userId: 'UCexample2', profile: { handle: '', username: '' } }]] });
    const outcome = await collectEmails({ ...unwatched, search: { ...search, platform: 'youtube' }, creators: 2, picks: topPicks(2, 'youtube'), reads, store });
    assert.deepEqual(outcome.creators.map((c) => c.username), ['example_channel', null]);
  });
});

describe('Ctrl-C while a search page waits to be sent again', () => {
  let dir: string;
  let store: Store<Creator>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-stop-'));
    store = openStore<Creator>(join(dir, 'creators.jsonl'), { keyOf: creatorKey, rowIn: creatorIn });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('ends the search as stopped by the user, not by the 429 or server error it was waiting on', async () => {
    for (const status of [429, 500, 503]) {
      let pressed = false;
      const { reads } = fakeReads({ searchError: new ModashApiError('instagram/search', status, undefined, '') });
      const searchPage = async (...args: Parameters<typeof reads.searchPage>) => {
        pressed = true;
        return reads.searchPage(...args);
      };
      const outcome = await collectEmails({ ...unwatched, search, creators: 3, picks: topPicks(3), reads: { ...reads, searchPage }, store, shouldStop: () => pressed });
      assert.equal(outcome.interrupted, true, String(status));
      assert.equal(outcome.stoppedBy, undefined);
    }
  });

  it('still stops on a search error the API refused, when Ctrl-C was pressed during it', async () => {
    let pressed = false;
    const { reads } = fakeReads({ searchError: new ModashApiError('instagram/search', 400, 'bad_request', '') });
    const searchPage = async (...args: Parameters<typeof reads.searchPage>) => {
      pressed = true;
      return reads.searchPage(...args);
    };
    const outcome = await collectEmails({ ...unwatched, search, creators: 3, picks: topPicks(3), reads: { ...reads, searchPage }, store, shouldStop: () => pressed });
    assert.ok(outcome.stoppedBy instanceof ModashApiError);
    assert.equal(outcome.interrupted, undefined);
  });
});

describe('Ctrl-C while a report waits to be sent again', () => {
  let dir: string;
  let store: Store<Creator>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-stop-report-'));
    store = openStore<Creator>(join(dir, 'creators.jsonl'), { keyOf: creatorKey, rowIn: creatorIn });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('ends the run as stopped by the user, not by the third failure in a row it was waiting on', async () => {
    for (const status of [429, 500, 503]) {
      let reports = 0;
      const { reads } = fakeReads({
        pages: [fullPage(1)],
        report: (id) => {
          reports += 1;
          return new ModashApiError(`instagram/profile/${id}/report`, status, undefined, '');
        },
      });
      const outcome = await collectEmails({ ...unwatched, search, creators: 15, picks: topPicks(15), reads, store, shouldStop: () => reports === 3 });
      assert.equal(outcome.interrupted, true, String(status));
      assert.equal(outcome.stoppedBy, undefined, String(status));
      assert.equal(outcome.failedInARow, undefined, String(status));
      assert.deepEqual(outcome.reportErrors.map((failure) => failure.rerunHelps), [true, true, true], String(status));
    }
  });

  it('goes on to the next creator after a report the API refused, when Ctrl-C was not pressed', async () => {
    const { reads, asked } = fakeReads({ report: (id) => (id === '1' ? new ModashApiError('instagram/profile/1/report', 404, 'account_not_found', '') : reportOf(id)) });
    const outcome = await collectEmails({ ...unwatched, search, creators: 3, picks: topPicks(3), reads, store });
    assert.deepEqual(asked.reports, ['1', '2', '3']);
    assert.equal(outcome.interrupted, undefined);
  });
});

describe('a server error the API names by its code', () => {
  let dir: string;
  let store: Store<Creator>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-codes-'));
    store = openStore<Creator>(join(dir, 'creators.jsonl'), { keyOf: creatorKey, rowIn: creatorIn });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads a 200 with internal_server_error or request_timeout as an outage a rerun can get past', async () => {
    for (const code of ['internal_server_error', 'request_timeout']) {
      const { reads, asked } = fakeReads({ pages: [fullPage(1)], report: (id) => new ModashApiError(`instagram/profile/${id}/report`, 200, code, '') });
      const outcome = await collectEmails({ ...unwatched, search, creators: 15, picks: topPicks(15), reads, store });
      assert.equal(asked.reports.length, 3, code);
      assert.equal(outcome.failedInARow, 3);
      assert.ok(outcome.reportErrors.every((failure) => failure.rerunHelps));
    }
  });
});

describe('a 403 on one report', () => {
  let dir: string;
  let store: Store<Creator>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-403-'));
    store = openStore<Creator>(join(dir, 'creators.jsonl'), { keyOf: creatorKey, rowIn: creatorIn });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lists the report as refused and goes on when the code is about that one account', async () => {
    const { reads, asked } = fakeReads({ report: (id) => (id === '1' ? new ModashApiError('instagram/profile/1/report', 403, 'private_account', '') : reportOf(id)) });
    const outcome = await collectEmails({ ...unwatched, search, creators: 3, picks: topPicks(3), reads, store });
    assert.deepEqual(asked.reports, ['1', '2', '3']);
    assert.equal(outcome.stoppedBy, undefined);
    assert.deepEqual(outcome.reportErrors.map((failure) => failure.rerunHelps), [false]);
  });

  it('stops the run on a 403 with no code, or a code that is not about one account', async () => {
    for (const code of [undefined, 'feature_not_available', 'example_code']) {
      const { reads, asked } = fakeReads({ report: () => new ModashApiError('instagram/profile/1/report', 403, code, '') });
      const outcome = await collectEmails({ ...unwatched, search, creators: 3, picks: topPicks(3), reads, store });
      assert.deepEqual(asked.reports, ['1'], String(code));
      assert.ok(outcome.stoppedBy instanceof ModashApiError);
    }
  });
});
