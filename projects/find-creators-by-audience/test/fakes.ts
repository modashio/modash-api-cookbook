import { sum } from 'lodash-es';

import type { ResolvedBrief } from '../src/audience.js';
import type { ModashReads, SearchPage } from '../src/modash/reads.js';
import type { ReportProfile, SearchRow } from '../src/modash/responses.js';
import type { Creator } from '../src/shortlist.js';

/** Invented data and fake API reads that more than one test file uses. */

export const brief: ResolvedBrief = {
  platform: 'instagram',
  locations: [{ title: 'United States', name: 'United States', id: 1001, share: 0.25 }],
  gender: { id: 'FEMALE', share: 0.6 },
  age: { groups: ['18-24', '25-34'], label: '18-34', share: 0.3 },
  credibility: 0.75,
  sortBy: 'location',
};

export const row = (n: number): SearchRow => ({ userId: String(n), profile: { username: `example_${n}`, url: null, followers: n * 1000 } });
export const fullPage = (from: number): SearchRow[] => Array.from({ length: 15 }, (_, i) => row(from + i));

export const audience = (female: number): ReportProfile['audience'] => ({
  genders: [
    { code: 'FEMALE', weight: female },
    { code: 'MALE', weight: 1 - female },
  ],
  ages: [
    { code: '18-24', weight: 0.2 },
    { code: '25-34', weight: 0.25 },
    { code: '35-44', weight: 0.55 },
  ],
  geoCountries: [{ name: 'United States', code: 'US', weight: 0.4 }],
  geoStates: [],
  geoSubdivisions: [],
  geoCities: [],
  credibility: 0.8,
});
export const reportOf = (_userId: string, female = 0.7): ReportProfile => ({ audience: audience(female) });

export const creator = (userId: string, rank = 1): Creator => ({
  platform: 'instagram',
  userId,
  username: null,
  url: null,
  followers: null,
  search: 's',
  rank,
  matched: null,
  report: null,
  review: [],
  reportError: null,
});

interface Fake {
  pages?: SearchRow[][];
  /** The API's count for the search. By default, every row of every page. */
  total?: number;
  /** Rows on each page the tool could not read, by page number. */
  unreadable?: number[];
  report?: (userId: string) => ReportProfile | Error;
  searchError?: Error;
}

/** Reads that answer from the test's own pages and reports, and note what was asked. */
export function fakeReads({ pages = [[row(1), row(2), row(3)]], total, unreadable = [], report = (userId) => reportOf(userId), searchError }: Fake = {}) {
  const asked: { pages: number[]; reports: string[] } = { pages: [], reports: [] };
  const counted = total ?? pages.flat().length + sum(unreadable);
  const reads: ModashReads = {
    async findLocations() {
      return { locations: [], cutOff: false, unreadable: 0 };
    },
    async searchPage(_platform, body): Promise<SearchPage> {
      asked.pages.push(body.page);
      if (searchError && body.page === 1) {
        throw searchError;
      }
      return { total: counted, rows: pages[body.page] ?? [], unreadable: unreadable[body.page] ?? 0 };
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
