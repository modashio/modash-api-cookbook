import { compact } from 'lodash-es';

import { number } from './numbers.js';
import type { Platform } from './platforms.js';

interface FollowerRange {
  min?: number;
  max?: number;
}

/** What the user asked for, before each platform's locations lookup turns the location into an id. */
export interface Brief {
  platforms: Platform[];
  /** Where the creators are, by its title in the locations dictionary. */
  location: string | undefined;
  followers: FollowerRange | undefined;
  /** The most days since the creator's last post. */
  lastPosted: number | undefined;
}

/** One search: the brief on one platform, with the location as that platform's id. */
export interface Search {
  platform: Platform;
  location: { id: number; title: string } | undefined;
  followers: FollowerRange | undefined;
  lastPosted: number | undefined;
}

/** The body of one page of a search. Every search asks for creators who list an email. */
export interface SearchBody {
  page: number;
  sort: { field: 'followers'; direction: 'desc' };
  filter: {
    influencer: {
      location?: number[];
      followers?: FollowerRange;
      lastposted?: number;
      hasContactDetails: [{ contactType: 'email'; filterAction: 'must' }];
    };
  };
}

/** `hasAudienceData` is not sent, so the API keeps its default, `true`: only accounts with audience data. */
export const searchBody = ({ location, followers, lastPosted }: Search, page: number): SearchBody => ({
  page,
  sort: { field: 'followers', direction: 'desc' },
  filter: {
    influencer: {
      ...(location ? { location: [location.id] } : {}),
      ...(followers ? { followers } : {}),
      ...(lastPosted === undefined ? {} : { lastposted: lastPosted }),
      hasContactDetails: [{ contactType: 'email', filterAction: 'must' }],
    },
  },
});

const FOLLOWERS_HELP = '--followers takes a range such as 10000-100000, or a floor such as 10000+';

/**
 * The API rounds a follower value in the filter: to the nearest 1,000 up to 5,000, and to the nearest 5,000 above.
 * A value off those steps would search a range the user did not type, so it is refused.
 */
const stepAt = (followers: number): number => (followers <= 5000 ? 1000 : 5000);
const onTheGrid = (followers: number): boolean => followers % stepAt(followers) === 0;

/** The two values the API keeps on either side of one it would round. */
function nearest(followers: number): string {
  const below = followers - (followers % stepAt(followers));
  return `use ${below} or ${below + stepAt(below + 1)}`;
}

/** Reads "10000-100000" or "10000+". A floor of 0 is no filter, so it gives undefined. */
export function followersFrom(text: string): FollowerRange | undefined {
  const match = /^(\d+)(?:\+|-(\d+))$/.exec(text.trim().replaceAll(',', ''));
  if (!match) {
    throw new Error(`${FOLLOWERS_HELP}, got "${text}"`);
  }
  const min = Number(match[1]);
  const max = match[2] === undefined ? undefined : Number(match[2]);
  const tooLarge = compact([min, max]).filter((followers) => !Number.isSafeInteger(followers));
  if (tooLarge.length > 0) {
    throw new Error(`--followers takes values up to ${number(Number.MAX_SAFE_INTEGER)}, got "${text}"`);
  }
  if (max !== undefined && max <= min) {
    throw new Error(`--followers takes a range that ends above its start, got "${text}"`);
  }
  const offGrid = compact([min, max]).filter((followers) => !onTheGrid(followers));
  if (offGrid.length > 0) {
    const fixes = offGrid.map((followers) => `${followers} is not a value the API keeps: ${nearest(followers)}`).join('; ');
    throw new Error(`--followers: ${fixes}. Up to 5000 it takes whole thousands, and above 5000 multiples of 5000, because it rounds any other value. Got "${text}"`);
  }
  if (min === 0 && max === undefined) {
    return undefined;
  }
  return { ...(min > 0 ? { min } : {}), ...(max === undefined ? {} : { max }) };
}

/** The API reference says the last-post filter is a number of days, 30 or more. */
export const MIN_LAST_POSTED = 30;

export function lastPostedFrom(text: string): number {
  const days = /^\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;
  if (!Number.isSafeInteger(days) || days < MIN_LAST_POSTED) {
    throw new Error(`--last-posted takes a whole number of days, ${MIN_LAST_POSTED} or more, got "${text}"`);
  }
  return days;
}

const followersText = ({ min, max }: FollowerRange): string => {
  if (max === undefined) {
    return `${number(min ?? 0)} followers or more`;
  }
  return min === undefined ? `up to ${number(max)} followers` : `${number(min)} to ${number(max)} followers`;
};

/** The filters in words, the same on every platform. */
export const describeFilters = ({ location, followers, lastPosted }: Omit<Brief, 'platforms'>): string =>
  compact([
    'creators who list an email',
    location && `in ${location}`,
    followers && followersText(followers),
    lastPosted !== undefined && `last post within ${lastPosted} days`,
  ]).join(', ');

export const describeBrief = (brief: Brief): string => `${brief.platforms.join(', ')}: ${describeFilters(brief)}`;
