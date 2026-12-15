import type { Platform, SearchBody } from '../audience.js';
import type { MarketBody } from '../coverage.js';
import { round2 } from '../numbers.js';
import type { ModashClient } from './client.js';
import { ModashApiError } from './errors.js';
import { locationSchema, locationsResponseSchema, type ReportProfile, reportResponseSchema, searchResponseSchema, type SearchRow, searchRowSchema } from './responses.js';

export interface Location {
  id: number;
  /** The place's own name, such as "London". The title adds the region and country: "London, United Kingdom". */
  name: string;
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
  searchPage(platform: Platform, body: SearchBody | MarketBody): Promise<SearchPage>;
  report(platform: Platform, userId: string): Promise<ReportProfile>;
}

export const SEARCH_PAGE_SIZE = 15;
/** The page parameter runs from 0 to 665. */
export const MAX_SEARCH_PAGES = 666;
const SEARCH_RESULT_COST = 0.01;
export const SEARCH_PAGE_HOLD = round2(SEARCH_PAGE_SIZE * SEARCH_RESULT_COST);
export const REPORT_COST = 1;
/** The most locations one lookup asks for. The lookup is free, so it asks for many: the title you typed may not be first. */
export const LOCATIONS_LIMIT = 1000;

/**
 * The text the lookup is asked for. It finds "Georgia" but returns nothing for the full title "Georgia, United States",
 * so only the part before the first comma is sent.
 */
const lookupText = (title: string): string => title.split(',')[0]?.trim() || title;

/** Free. Searches the list of locations for a title, or for a part of one. */
const findLocations = (client: ModashClient, platform: Platform, title: string) =>
  client.call({ method: 'GET', path: `${platform}/locations`, query: { query: lookupText(title), limit: String(LOCATIONS_LIMIT) } }, locationsResponseSchema);

/** 0.01 credits per search result, up to 15 results a page. */
const searchCreators = (client: ModashClient, platform: Platform, body: SearchBody | MarketBody) =>
  client.call({ method: 'POST', path: `${platform}/search`, body }, searchResponseSchema, {
    max: SEARCH_PAGE_HOLD,
    actual: (data) => SEARCH_RESULT_COST * (data.directs.length + data.lookalikes.length),
  });

/** 1 credit. */
const getReport = (client: ModashClient, platform: Platform, userId: string) =>
  client.call({ method: 'GET', path: `${platform}/profile/${encodeURIComponent(userId)}/report` }, reportResponseSchema, {
    max: REPORT_COST,
    actual: () => REPORT_COST,
  });

export function modashReads(client: ModashClient): ModashReads {
  return {
    async findLocations(platform, query) {
      const entries = (await findLocations(client, platform, query)).locations;
      const locations = entries.flatMap((entry) => {
        const location = locationSchema.safeParse(entry).data;
        return location === undefined ? [] : [{ id: location.id, name: location.name ?? location.title, title: location.title }];
      });
      return { locations, cutOff: entries.length >= LOCATIONS_LIMIT, unreadable: entries.length - locations.length };
    },

    async searchPage(platform, body) {
      const data = await searchCreators(client, platform, body);
      const entries = [...data.directs, ...data.lookalikes];
      if (entries.length > SEARCH_PAGE_SIZE) {
        // The page is charged by its results, so it is counted in full. The tool's cost plan no longer holds, so it stops.
        throw new ModashApiError(`${platform}/search`, 200, 'unexpected_response', `${entries.length} results on one page, more than the ${SEARCH_PAGE_SIZE} a page holds`);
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
