import { readFileSync } from 'node:fs';

import { orderBy } from 'lodash-es';
import * as z from 'zod';

import { PLATFORMS, type Platform } from '../platforms.js';
import type { ModashResponse, Transport } from './client.js';
import { MockDataMissingError } from './errors.js';
import { SEARCH_PAGE_SIZE } from './reads.js';

const FIXTURES = new URL('../../fixtures/demo-creators.json', import.meta.url);

const mockCreatorSchema = z.object({
  platform: z.enum(PLATFORMS),
  userId: z.string(),
  username: z.string(),
  followers: z.number(),
  /** The id of the location the creator is in. */
  location: z.number(),
  lastPostedDays: z.number(),
  /** Whether search counts the creator as listing an email. */
  listsEmail: z.boolean(),
  /** What the creator's report lists. It can differ from what search matched on. */
  contacts: z.array(z.object({ type: z.string(), value: z.string() })),
});
type MockCreator = z.infer<typeof mockCreatorSchema>;

const mockLocationSchema = z.object({ id: z.number(), name: z.string(), title: z.string() });
type MockLocation = z.infer<typeof mockLocationSchema>;

const fixturesSchema = z.object({
  locations: z.array(mockLocationSchema),
  creators: z.array(mockCreatorSchema),
});
export type Fixtures = z.infer<typeof fixturesSchema>;

export function loadFixtures(): Fixtures {
  return fixturesSchema.parse(JSON.parse(readFileSync(FIXTURES, 'utf8')));
}

/** The part of a search body mock mode answers: the filters and the sort this project sends. */
const searchBodySchema = z.object({
  page: z.number(),
  sort: z.object({ field: z.literal('followers'), direction: z.literal('desc') }),
  filter: z.object({
    influencer: z.object({
      location: z.array(z.number()).optional(),
      followers: z.object({ min: z.number().optional(), max: z.number().optional() }).optional(),
      lastposted: z.number().optional(),
      hasContactDetails: z.array(z.object({ contactType: z.string(), filterAction: z.string() })).optional(),
    }),
  }),
});
type MockSearch = z.infer<typeof searchBodySchema>;

const PLATFORM = `(${PLATFORMS.join('|')})`;
const LIST_ROUTE = new RegExp(`^${PLATFORM}/(locations|search)$`);
const REPORT_ROUTE = new RegExp(`^${PLATFORM}/profile/([^/]+)/report$`);

/** Answers the four calls this project makes from the invented creators, in the shape the API returns, with fewer fields. */
export function mockTransport(fixtures: Fixtures): Transport {
  return async (request) => {
    // A real call waits on the network. This waits one turn, so Ctrl-C is heard during a long mock run.
    await new Promise((resolve) => setImmediate(resolve));
    const on = (platform: string) => fixtures.creators.filter((creator) => creator.platform === platform);
    if (request.path === 'user/info') {
      return { status: 200, body: { error: false, billing: { credits: 1000 } } };
    }
    const [, reportPlatform, userId] = REPORT_ROUTE.exec(request.path) ?? [];
    if (reportPlatform !== undefined && userId !== undefined) {
      return reportAnswer(reportPlatform, on(reportPlatform), decodeURIComponent(userId));
    }
    const [, platform, route] = LIST_ROUTE.exec(request.path) ?? [];
    if (platform === undefined) {
      throw new MockDataMissingError(request.path);
    }
    return route === 'locations' ? locationsAnswer(fixtures.locations, locationsQuerySchema.parse(request.query)) : searchAnswer(on(platform), searchBodySchema.parse(request.body));
  };
}

/** The query of a locations lookup, as this project sends it. */
const locationsQuerySchema = z.object({ query: z.string(), limit: z.coerce.number() });

function locationsAnswer(locations: MockLocation[], { query, limit }: z.infer<typeof locationsQuerySchema>): ModashResponse {
  const found = locations.filter((location) => location.title.toLowerCase().includes(query.toLowerCase())).slice(0, limit);
  return { status: 200, body: { error: false, locations: found, total: found.length } };
}

/** Separate filters must all match. */
function passes(creator: MockCreator, { location, followers, lastposted, hasContactDetails }: MockSearch['filter']['influencer']): boolean {
  const wantsEmail = hasContactDetails?.some(({ contactType, filterAction }) => contactType === 'email' && filterAction === 'must') ?? false;
  return (
    (location === undefined || location.includes(creator.location)) &&
    creator.followers >= (followers?.min ?? 0) &&
    creator.followers <= (followers?.max ?? Infinity) &&
    (lastposted === undefined || creator.lastPostedDays <= lastposted) &&
    (!wantsEmail || creator.listsEmail)
  );
}

function searchAnswer(creators: MockCreator[], { page, filter }: MockSearch): ModashResponse {
  const matching = orderBy(
    creators.filter((creator) => passes(creator, filter.influencer)),
    'followers',
    'desc',
  );
  const rows = matching.slice(page * SEARCH_PAGE_SIZE, (page + 1) * SEARCH_PAGE_SIZE);
  return { status: 200, body: { error: false, total: matching.length, lookalikes: rows.map(searchRow), directs: [], isExactMatch: true } };
}

const PROFILE_URL: Record<Platform, (username: string) => string> = {
  instagram: (username) => `https://www.instagram.com/${username}/`,
  tiktok: (username) => `https://www.tiktok.com/@${username}`,
  youtube: (username) => `https://www.youtube.com/@${username}`,
};

const profileOf = ({ platform, userId, username, followers }: MockCreator) => ({
  userId,
  username,
  // YouTube results also carry the channel's handle. The invented channels use one name for both.
  ...(platform === 'youtube' ? { handle: username } : {}),
  url: PROFILE_URL[platform](username),
  followers,
});

const searchRow = (creator: MockCreator) => ({ userId: creator.userId, profile: profileOf(creator) });

function reportAnswer(platform: string, creators: MockCreator[], userId: string): ModashResponse {
  const creator = creators.find((c) => c.userId === userId);
  if (creator === undefined) {
    // Mock search returns only the invented creators, so a report for anyone else is a bug in the fixtures.
    throw new MockDataMissingError(`${platform}/profile/${userId}/report`);
  }
  return { status: 200, body: { error: false, profile: { userId, profile: profileOf(creator), contacts: creator.contacts } } };
}
