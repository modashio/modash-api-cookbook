import { compact } from 'lodash-es';

import type { Platform } from './audience.js';
import type { ModashReads } from './modash/reads.js';
import { number } from './numbers.js';

export interface FollowerRange {
  min?: number;
  max?: number;
}

/** A market: the creators on one platform, in one location, inside one follower range. */
export interface Market {
  platform: Platform;
  /** Where the creators are, not where their audience is. */
  location: { id: number; title: string } | undefined;
  followers: FollowerRange | undefined;
}

/** The body of a search that counts a market. `hasAudienceData` is always written out: left out, the API takes it as true. */
export interface MarketBody {
  page: 0;
  sort: { field: 'followers'; direction: 'desc' };
  filter: {
    influencer: {
      location?: number[];
      followers?: FollowerRange;
      hasAudienceData: boolean;
    };
  };
}

const FOLLOWERS_HELP = '--followers takes a range such as 10000-100000, or a floor such as 10000+';

/**
 * The API rounds a follower value in the filter: to the nearest 1,000 up to 5,000, and to the nearest 5,000 above.
 * A value off those steps would count a range the user did not type, so it is refused.
 */
const onTheGrid = (followers: number): boolean => followers % (followers <= 5000 ? 1000 : 5000) === 0;

/** Reads "10000-100000" or "10000+". */
export function followersFrom(text: string): FollowerRange {
  const match = /^(\d+)(?:\+|-(\d+))$/.exec(text.trim().replaceAll(',', ''));
  if (!match) {
    throw new Error(`${FOLLOWERS_HELP}, got "${text}"`);
  }
  const min = Number(match[1]);
  const max = match[2] === undefined ? undefined : Number(match[2]);
  if (max !== undefined && max <= min) {
    throw new Error(`--followers takes a range that ends above its start, got "${text}"`);
  }
  const offGrid = compact([min, max]).filter((followers) => !onTheGrid(followers));
  if (offGrid.length > 0) {
    throw new Error(
      `--followers takes whole thousands up to 5,000 and steps of 5,000 above, because the API rounds any other value, got "${text}"`,
    );
  }
  return { ...(min > 0 ? { min } : {}), ...(max === undefined ? {} : { max }) };
}

export const marketBody = ({ location, followers }: Market, hasAudienceData: boolean): MarketBody => ({
  page: 0,
  sort: { field: 'followers', direction: 'desc' },
  filter: {
    influencer: {
      ...(location ? { location: [location.id] } : {}),
      ...(followers ? { followers } : {}),
      hasAudienceData,
    },
  },
});

const followersText = ({ min, max }: FollowerRange): string => {
  if (max === undefined) {
    return `${number(min ?? 0)} followers or more`;
  }
  return min === undefined ? `up to ${number(max)} followers` : `${number(min)} to ${number(max)} followers`;
};

export const describeMarket = ({ platform, location, followers }: Market): string =>
  compact([platform, location && `creators in ${location.title}`, followers && followersText(followers)]).join(', ');

export interface Coverage {
  /** The search's total with `hasAudienceData: true`. */
  withAudienceData: number;
  /** The search's total with `hasAudienceData: false`, which returns every creator, with audience data or without. */
  all: number;
}

/** How `countCoverage` picks up a count an earlier run stopped halfway, and keeps the first total once it is paid for. */
export interface CountSteps {
  /** The first total, from an earlier run that stopped before the second search. */
  saved?: number;
  /** Keeps the first total as soon as it is answered. */
  save?: (withAudienceData: number) => void;
  shouldStop?: () => boolean;
}

/**
 * Two searches of the same market, one page each. Only the totals are read; each page is paid for by its results. A
 * saved first total is used instead of its search. Returns undefined when `shouldStop` says to stop before the second
 * search.
 */
export async function countCoverage(reads: ModashReads, market: Market, { saved, save = () => {}, shouldStop = () => false }: CountSteps = {}): Promise<Coverage | undefined> {
  let withAudienceData = saved;
  if (withAudienceData === undefined) {
    withAudienceData = (await reads.searchPage(market.platform, marketBody(market, true))).total;
    save(withAudienceData);
  }
  if (shouldStop()) {
    return undefined;
  }
  const all = (await reads.searchPage(market.platform, marketBody(market, false))).total;
  return { withAudienceData, all };
}
