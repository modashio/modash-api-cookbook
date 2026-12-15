import { round2 } from '../numbers.js';
import type { Platform } from '../platforms.js';
import type { SearchBody } from '../search.js';
import type { ModashClient } from './client.js';
import { ModashApiError, NoAnswerError } from './errors.js';
import { accountResponseSchema, locationSchema, locationsResponseSchema, type ReportProfile, reportResponseSchema, searchResponseSchema, type SearchRow, searchRowSchema } from './responses.js';

export interface Location {
  id: number;
  /** The place with its region and country, such as "Example City, United States". */
  title: string;
}

export interface LocationList {
  locations: Location[];
  /** True when the answer holds as many entries as the lookup asked for, so more may match than were returned. */
  cutOff: boolean;
  /** Entries left out because they had no id or no title. */
  unreadable: number;
}

export interface SearchPage {
  /** The number of results the API counts for the whole search. */
  total: number;
  rows: SearchRow[];
  /** Results left out because the tool could not read them. They are still charged. */
  unreadable: number;
}

export interface ModashReads {
  findLocations(platform: Platform, query: string): Promise<LocationList>;
  searchPage(platform: Platform, body: SearchBody): Promise<SearchPage>;
  report(platform: Platform, userId: string): Promise<ReportProfile>;
  /** Free, sent once. The account's `billing.credits`, or undefined when it cannot be read. Only a refused token is an error. */
  creditBalance(): Promise<number | undefined>;
}

export const SEARCH_PAGE_SIZE = 15;
/** The page parameter runs from 0 to 665. */
export const MAX_SEARCH_PAGES = 666;
export const SEARCH_RESULT_COST = 0.01;
export const SEARCH_PAGE_HOLD = round2(SEARCH_PAGE_SIZE * SEARCH_RESULT_COST);
export const REPORT_COST = 1;
/** The most locations one lookup asks for. The lookup is free, so it asks for many: the title you typed may not be first. */
export const LOCATIONS_LIMIT = 1000;

/** Free. */
const findLocations = (client: ModashClient, platform: Platform, query: string) =>
  client.call({ method: 'GET', path: `${platform}/locations`, query: { query, limit: String(LOCATIONS_LIMIT) } }, locationsResponseSchema);

/** 0.01 credits per search result, up to 15 results a page. */
const searchCreators = (client: ModashClient, platform: Platform, body: SearchBody) =>
  client.call({ method: 'POST', path: `${platform}/search`, body }, searchResponseSchema, {
    max: SEARCH_PAGE_HOLD,
    actual: (data) => SEARCH_RESULT_COST * (data.directs.length + data.lookalikes.length),
  });

/** 1 credit. */
const getReport = (client: ModashClient, platform: Platform, userId: string) =>
  client.call({ method: 'GET', path: `${platform}/profile/${encodeURIComponent(userId)}/report` }, reportResponseSchema(userId), {
    max: REPORT_COST,
    actual: () => REPORT_COST,
  });

export function modashReads(client: ModashClient): ModashReads {
  return {
    creditBalance: () => client.creditBalance(),

    async findLocations(platform, query) {
      const entries = (await findLocations(client, platform, query)).locations;
      const locations = entries.flatMap((entry) => {
        const location = locationSchema.safeParse(entry).data;
        return location === undefined ? [] : [{ id: location.id, title: location.title }];
      });
      return { locations, cutOff: entries.length >= LOCATIONS_LIMIT, unreadable: entries.length - locations.length };
    },

    async searchPage(platform, body) {
      const data = await searchCreators(client, platform, body).catch((error: unknown) => {
        // The repository README lists `no_result` as the code for filters that match nobody. That is an empty search, not a failure.
        if (error instanceof ModashApiError && !error.isFatal && error.code === 'no_result') {
          return { total: 0, directs: [], lookalikes: [] };
        }
        throw error;
      });
      const entries = [...data.directs, ...data.lookalikes];
      if (entries.length > SEARCH_PAGE_SIZE) {
        // The page is charged by its results, so it is counted in full. The tool's cost plan no longer holds, so it stops.
        throw new ModashApiError(`${platform}/search`, 200, 'unexpected_response', `${entries.length} results on one page, more than the ${SEARCH_PAGE_SIZE} a page holds`);
      }
      if (entries.length > 0 && body.page * SEARCH_PAGE_SIZE + entries.length > data.total) {
        throw new ModashApiError(`${platform}/search`, 200, 'unexpected_response', `page ${body.page} holds ${entries.length} results, which exceeds the search total of ${data.total} at this offset`);
      }
      const rows = entries.flatMap((entry) => searchRowSchema.safeParse(entry).data ?? []);
      return { total: data.total, rows, unreadable: entries.length - rows.length };
    },

    async report(platform, userId) {
      const data = await getReport(client, platform, userId);
      return data.profile;
    },
  };
}
