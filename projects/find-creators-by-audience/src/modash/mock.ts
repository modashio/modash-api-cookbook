import { readFileSync } from 'node:fs';

import { orderBy, sumBy } from 'lodash-es';
import * as z from 'zod';

import { AGE_GROUPS, PLATFORMS, type Platform } from '../audience.js';
import { round4 } from '../numbers.js';
import type { ModashRequest, ModashResponse, Transport } from './client.js';
import { MockDataMissingError } from './errors.js';
import { SEARCH_PAGE_SIZE } from './reads.js';

const FIXTURES = new URL('../../fixtures/demo-creators.json', import.meta.url);

const shareByKey = z.record(z.string(), z.number());

const mockAudienceSchema = z.object({
  genders: shareByKey,
  ages: shareByKey,
  /** The audience share in each location, by location id. */
  locations: shareByKey,
  credibility: z.number().optional(),
});
type MockAudience = z.infer<typeof mockAudienceSchema>;

const mockCreatorSchema = z.object({
  platform: z.enum(PLATFORMS),
  userId: z.string(),
  username: z.string(),
  followers: z.number(),
  /** The id of the location the creator is in. */
  location: z.number(),
  /** Left out for a creator with no audience data. */
  audience: mockAudienceSchema.optional(),
  /** What the creator's report says, when it differs from what search matched on. */
  reportAudience: mockAudienceSchema.optional(),
});
type MockCreator = z.infer<typeof mockCreatorSchema>;

const mockLocationSchema = z.object({ id: z.number(), name: z.string(), title: z.string(), code: z.string() });
type MockLocation = z.infer<typeof mockLocationSchema>;

const fixturesSchema = z.object({
  locations: z.array(mockLocationSchema),
  creators: z.array(mockCreatorSchema),
});
export type Fixtures = z.infer<typeof fixturesSchema>;

export function loadFixtures(): Fixtures {
  return fixturesSchema.parse(JSON.parse(readFileSync(FIXTURES, 'utf8')));
}

const weighted = <T extends z.ZodType>(id: T) => z.object({ id, weight: z.number() });

/** The part of a search body mock mode answers: the filters and the sorts this project sends. */
const searchBodySchema = z.object({
  page: z.number(),
  sort: z.object({ field: z.enum(['audienceGeo', 'audienceGender', 'audienceAge', 'followers']), value: z.number().optional() }),
  filter: z.object({
    influencer: z
      .object({
        location: z.array(z.number()).optional(),
        followers: z.object({ min: z.number().optional(), max: z.number().optional() }).optional(),
        hasAudienceData: z.boolean().optional(),
      })
      .optional(),
    audience: z.object({
      location: z.array(weighted(z.number())).optional(),
      gender: weighted(z.string()).optional(),
      age: z.array(weighted(z.string())).optional(),
      ageRange: z.object({ min: z.string(), max: z.string(), weight: z.number() }).optional(),
      credibility: z.number().optional(),
    }).optional(),
  }),
});
type MockSearch = z.infer<typeof searchBodySchema>;
type MockFilter = NonNullable<MockSearch['filter']['audience']>;
type MockInfluencerFilter = NonNullable<MockSearch['filter']['influencer']>;

const ROUTE = new RegExp(`^(${PLATFORMS.join('|')})/(locations|search|profile/([^/]+)/report)$`);

/** An invented account, in the shape `GET /user/info` returns. */
const MOCK_ACCOUNT = { error: false, user: {}, billing: { credits: 1000, rawRequests: 0 }, rateLimits: { discoveryRatelimit: 10, rawRatelimit: 10 } };

/** Answers the four calls this project makes from the invented creators, in the shape the API returns. */
export function mockTransport(fixtures: Fixtures): Transport {
  return async (request) => {
    if (request.path === 'user/info') {
      return { status: 200, body: MOCK_ACCOUNT };
    }
    const [, platform, route, userId] = ROUTE.exec(request.path) ?? [];
    if (platform === undefined || route === undefined) {
      throw new MockDataMissingError(request.path);
    }
    // A real call waits on the network. This waits one turn, so Ctrl-C is heard during a long mock run.
    await new Promise((resolve) => setImmediate(resolve));
    const creators = fixtures.creators.filter((creator) => creator.platform === platform);
    if (route === 'locations') {
      return locationsAnswer(fixtures.locations, request);
    }
    if (route === 'search') {
      return searchAnswer(fixtures.locations, creators, searchBodySchema.parse(request.body));
    }
    return reportAnswer(fixtures.locations, creators, decodeURIComponent(userId ?? ''));
  };
}

function locationsAnswer(locations: MockLocation[], { query }: ModashRequest): ModashResponse {
  const text = (query?.query ?? '').toLowerCase();
  // As in the API, a full title with a comma in it, such as "Example City, United States", finds nothing.
  const found = locations.filter((location) => location.title.toLowerCase().split(',').some((part) => part.includes(text))).slice(0, Number(query?.limit ?? 20));
  return { status: 200, body: { error: false, locations: found.map(({ id, name, title }) => ({ id, name, title })), total: found.length } };
}

function searchAnswer(locations: MockLocation[], creators: MockCreator[], { page, sort, filter }: MockSearch): ModashResponse {
  const audienceFilter = filter.audience ?? {};
  const matching = orderBy(
    creators.filter((creator) => inMarket(creator, filter.influencer ?? {}) && passes(creator.audience, audienceFilter)),
    (creator) => (sort.field === 'followers' ? creator.followers : sortShare(creator.audience, sort, audienceFilter)),
    'desc',
  );
  const rows = matching.slice(page * SEARCH_PAGE_SIZE, (page + 1) * SEARCH_PAGE_SIZE);
  return {
    status: 200,
    body: { error: false, total: matching.length, lookalikes: rows.map((creator) => searchRow(locations, creator, filter.audience)), directs: [], isExactMatch: true },
  };
}

const shareOf = (shares: Record<string, number>, key: string | number): number => shares[String(key)] ?? 0;

const rangeGroups = (min: string, max: string): string[] => {
  const first = AGE_GROUPS.findIndex((group) => group.split('-')[0] === min);
  const last = AGE_GROUPS.findIndex((group) => group.split('-')[1] === max);
  return AGE_GROUPS.slice(first, last + 1);
};

const rangeShare = (audience: MockAudience, { min, max }: { min: string; max: string }): number =>
  round4(sumBy(rangeGroups(min, max), (group) => shareOf(audience.ages, group)));

/** `hasAudienceData` is true when left out. False returns every creator, with audience data or without. */
function inMarket(creator: MockCreator, { location, followers, hasAudienceData = true }: MockInfluencerFilter): boolean {
  return (
    (location === undefined || location.includes(creator.location)) &&
    creator.followers >= (followers?.min ?? 0) &&
    creator.followers <= (followers?.max ?? Infinity) &&
    (!hasAudienceData || creator.audience !== undefined)
  );
}

/** Separate filters must all match. Several locations, or several age groups, are "this one or that one". */
function passes(audience: MockAudience | undefined, filter: MockFilter): boolean {
  if (audience === undefined) {
    // A creator with no audience data passes only a search with no audience filter.
    return Object.keys(filter).length === 0;
  }
  const { location, gender, age, ageRange, credibility } = filter;
  return (
    (location === undefined || location.some(({ id, weight }) => shareOf(audience.locations, id) >= weight)) &&
    (gender === undefined || shareOf(audience.genders, gender.id) >= gender.weight) &&
    (age === undefined || age.some(({ id, weight }) => shareOf(audience.ages, id) >= weight)) &&
    (ageRange === undefined || rangeShare(audience, ageRange) >= ageRange.weight) &&
    (credibility === undefined || (audience.credibility ?? 0) >= credibility)
  );
}

function sortShare(audience: MockAudience | undefined, { field, value }: MockSearch['sort'], { gender, age, ageRange }: MockFilter): number {
  if (audience === undefined) {
    return 0;
  }
  if (field === 'audienceGeo') {
    return shareOf(audience.locations, value ?? '');
  }
  if (field === 'audienceGender') {
    return shareOf(audience.genders, gender?.id ?? '');
  }
  return ageRange ? rangeShare(audience, ageRange) : shareOf(audience.ages, age?.[0]?.id ?? '');
}

const profileOf = ({ platform, userId, username, followers }: MockCreator) => ({
  userId,
  username,
  // YouTube results also carry the channel's handle. The invented channels use one name for both.
  ...(platform === 'youtube' ? { handle: username } : {}),
  url: PROFILE_URL[platform](username),
  followers,
});

const PROFILE_URL: Record<Platform, (username: string) => string> = {
  instagram: (username) => `https://www.instagram.com/${username}/`,
  tiktok: (username) => `https://www.tiktok.com/@${username}`,
  youtube: (username) => `https://www.youtube.com/@${username}`,
};

/** A search result. The API reference lists `match` on Instagram and TikTok results, and not on YouTube results. */
function searchRow(locations: MockLocation[], creator: MockCreator, filter: MockFilter | undefined) {
  const { audience } = creator;
  const row = { userId: creator.userId, profile: profileOf(creator) };
  if (creator.platform === 'youtube' || audience === undefined || filter === undefined) {
    return row;
  }
  const { location, gender, age, ageRange, credibility } = filter;
  const asked = locations.filter(({ id }) => location?.some((l) => l.id === id));
  return {
    ...row,
    match: {
      audience: {
        ...(asked.length > 0 ? { geo: { countries: asked.map(({ id, name, code }) => ({ id, name, code, weight: shareOf(audience.locations, id) })) } } : {}),
        ...(gender ? { genders: [{ code: gender.id, weight: shareOf(audience.genders, gender.id) }] } : {}),
        ...(age ? { ages: age.map(({ id }) => ({ code: id, weight: shareOf(audience.ages, id) })) } : {}),
        ...(ageRange ? { ageRange: { code: `${ageRange.min}-${ageRange.max}`, weight: rangeShare(audience, ageRange) } } : {}),
        ...(credibility === undefined ? {} : { credibility: audience.credibility }),
      },
    },
  };
}

const slices = (shares: Record<string, number>) => Object.entries(shares).map(([code, weight]) => ({ code, weight }));

const reportAudienceOf = (locations: MockLocation[], audience: MockAudience) => ({
  genders: slices(audience.genders),
  ages: slices(audience.ages),
  geoCountries: locations.flatMap(({ id, name, code }) => (Object.hasOwn(audience.locations, String(id)) ? [{ name, code, weight: shareOf(audience.locations, id) }] : [])),
  ...(audience.credibility === undefined ? {} : { credibility: audience.credibility }),
});

function reportAnswer(locations: MockLocation[], creators: MockCreator[], userId: string): ModashResponse {
  const creator = creators.find((c) => c.userId === userId);
  if (creator === undefined) {
    return { status: 404, body: { error: true, code: 'mock_account_not_found', message: `mock mode only knows the invented creators in fixtures/, not "${userId}"` } };
  }
  const audience = creator.reportAudience ?? creator.audience;
  return {
    status: 200,
    body: {
      error: false,
      profile: {
        ...(audience === undefined ? {} : { audience: reportAudienceOf(locations, audience) }),
      },
    },
  };
}
