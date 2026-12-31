import type { Creator } from '../src/creators.js';
import type { ModashReads, SearchPage } from '../src/modash/reads.js';
import type { ReportProfile, SearchRow } from '../src/modash/responses.js';
import type { Picks } from '../src/picks.js';
import type { Retention } from '../src/retention.js';
import type { Search } from '../src/search.js';

/** Invented data and fake API reads that more than one test file uses. */

/** When the invented answers were captured, and a clock and retention period that keep them. */
export const CAPTURED = '2026-01-10T09:00:00.000Z';
export const now = () => new Date(CAPTURED);
export const retention: Retention = { days: 30, now };

/** The first n invented creators, as a person would pick them. */
export const topPicks = (n: number, platform = 'instagram'): Picks => new Set(Array.from({ length: n }, (_, i) => `${platform}:example_${i + 1}`));

/** A run nobody stops, with budget to spare, that prints nothing. */
export const unwatched = { now, shouldStop: () => false, canAfford: () => true, onPage: () => {}, onReport: () => {} };

export const search: Search = { platform: 'instagram', location: { id: 1001, title: 'United States' }, followers: { min: 10000 }, lastPosted: 30 };

export const row = (n: number): SearchRow => ({ userId: String(n), profile: { username: `example_${n}`, url: null, followers: n * 1000 } });
export const fullPage = (from: number): SearchRow[] => Array.from({ length: 15 }, (_, i) => row(from + i));

/** A report as the tool keeps it. */
export const keptOf = (userId: string) => ({ capturedAt: CAPTURED, report: reportOf(userId) });

export const reportOf = (userId: string): ReportProfile => ({ contacts: [{ type: 'email', value: `creator${userId}@example.com` }], unreadableContacts: 0 });

export const creator = (userId: string, emails: string[] | null = null, over: Partial<Creator> = {}): Creator => ({
  platform: 'instagram',
  userId,
  username: `example_${userId}`,
  url: null,
  followers: null,
  search: 's',
  rank: 1,
  source: 'search',
  capturedAt: CAPTURED,
  emails,
  notAnEmail: 0,
  unreadableContacts: 0,
  reportError: null,
  ...over,
});

interface Fake {
  pages?: SearchRow[][];
  /** The API's count for the search. By default, every row of every page. */
  total?: number;
  report?: (userId: string) => ReportProfile | Error;
  searchError?: Error;
}

/** Reads that answer from the test's own pages and reports, and note what was asked. */
export function fakeReads({ pages = [[row(1), row(2), row(3)]], total, report = reportOf, searchError }: Fake = {}) {
  const asked: { pages: number[]; reports: string[] } = { pages: [], reports: [] };
  const counted = total ?? pages.flat().length;
  const reads: ModashReads = {
    async findLocations() {
      return { locations: [], cutOff: false, unreadable: 0 };
    },
    async searchPage(_platform, body): Promise<SearchPage> {
      asked.pages.push(body.page);
      if (searchError) {
        throw searchError;
      }
      return { total: counted, rows: pages[body.page] ?? [], unreadable: 0 };
    },
    async creditBalance() {
      return undefined;
    },
    async report(_platform, userId) {
      asked.reports.push(userId);
      const answer = report(userId);
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
  };
  return { reads, asked };
}
