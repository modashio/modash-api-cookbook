import { readFileSync } from 'node:fs';

import { orderBy } from 'lodash-es';
import * as z from 'zod';

import type { ModashResponse, Transport } from './client.js';
import { MockDataMissingError } from './errors.js';
import { PLATFORMS, type Platform } from './feeds.js';

const FIXTURES = new URL('../../fixtures/demo-feeds.json', import.meta.url);

const mockPostSchema = z.object({
  id: z.string(),
  postedAt: z.iso.datetime(),
  caption: z.string(),
  likes: z.number().nullable(),
  comments: z.number().nullable(),
  views: z.number().nullable(),
  tagged: z.array(z.string()).optional(),
});
type MockPost = z.infer<typeof mockPostSchema>;

const mockCreatorSchema = z.object({
  platform: z.enum(PLATFORMS),
  handle: z.string(),
  userId: z.string().nullable(),
  posts: z.array(mockPostSchema),
});
type MockCreator = z.infer<typeof mockCreatorSchema>;

const fixturesSchema = z.object({
  pageSize: z.number().int().positive(),
  /** The two moments track-example runs at, so its output is the same every day. */
  example: z.object({ historyPulledAt: z.iso.datetime(), checkedAt: z.iso.datetime() }),
  creators: z.array(mockCreatorSchema),
});
export type Fixtures = z.infer<typeof fixturesSchema>;

export function loadFixtures(): Fixtures {
  return fixturesSchema.parse(JSON.parse(readFileSync(FIXTURES, 'utf8')));
}

const PLATFORM_OF_PATH: Record<string, Platform> = {
  'raw/ig/user-feed': 'instagram',
  'raw/tiktok/user-feed': 'tiktok',
  'raw/youtube/uploaded-videos': 'youtube',
};

const DAY_MS = 24 * 3_600_000;
const GROWTH_DAYS = 7;

/**
 * Answers the three feed calls from the invented creators, in the shape the API returns. A post shows up once `now`
 * is past its time, and its numbers grow a seventh a day until it is a week old. Any other handle gets an error answer.
 */
export function mockTransport(fixtures: Fixtures, now: () => Date): Transport {
  return async ({ path, query }) => {
    const platform = PLATFORM_OF_PATH[path];
    if (platform === undefined) {
      throw new MockDataMissingError(path);
    }
    // A real call waits on the network. This waits one turn, so Ctrl-C is heard during a long mock run.
    await new Promise((resolve) => setImmediate(resolve));
    const creator = creatorFor(fixtures, platform, query.url ?? '');
    if (creator === undefined) {
      return {
        status: 404,
        body: { error: true, code: 'mock_account_not_found', message: `mock mode only knows the invented creators in fixtures/, not "${query.url}"` },
      };
    }
    const at = now().getTime();
    const visible = orderBy(
      creator.posts.filter((post) => Date.parse(post.postedAt) <= at),
      'postedAt',
      'desc',
    );
    const start = Number(query.after ?? 0);
    const end = start + fixtures.pageSize;
    const grown = visible.slice(start, end).map((post) => grownTo(post, at));
    return { status: 200, body: SHAPES[platform](creator, grown, end < visible.length ? String(end) : '') };
  };
}

/** The creator a `url` value names: a handle with or without @, a user id, or a YouTube channel URL. */
function creatorFor(fixtures: Fixtures, platform: Platform, url: string): MockCreator | undefined {
  const account = url.replace(/^https:\/\/www\.youtube\.com\//, '').replace(/^@/, '').toLowerCase();
  return fixtures.creators.find((creator) => creator.platform === platform && (creator.handle === account || creator.userId === account));
}

function grownTo(post: MockPost, at: number): MockPost {
  const share = Math.min(GROWTH_DAYS, Math.ceil((at - Date.parse(post.postedAt)) / DAY_MS)) / GROWTH_DAYS;
  const grow = (full: number | null) => (full === null ? null : Math.round(full * share));
  return { ...post, likes: grow(post.likes), comments: grow(post.comments), views: grow(post.views) };
}

const unixSeconds = (iso: string) => Date.parse(iso) / 1000;

const SHAPES: Record<Platform, (creator: MockCreator, posts: MockPost[], nextCursor: string) => ModashResponse['body']> = {
  instagram: (creator, posts, nextCursor) => ({
    items: posts.map((post) => ({
      pk: post.id,
      code: `EXAMPLE${post.id.slice(-3)}`,
      taken_at: unixSeconds(post.postedAt),
      caption: { text: post.caption },
      like_count: post.likes,
      comment_count: post.comments,
      ...(post.views === null ? {} : { play_count: post.views }),
      user: { pk: creator.userId, username: creator.handle },
      usertags: { in: (post.tagged ?? []).map((username) => ({ user: { username } })) },
    })),
    more_available: nextCursor !== '',
    end_cursor: nextCursor,
  }),
  tiktok: (creator, posts, nextCursor) => ({
    success: true,
    user_feed: {
      items: posts.map((post) => ({
        id: post.id,
        desc: post.caption,
        createTime: unixSeconds(post.postedAt),
        author: { id: creator.userId, uniqueId: creator.handle },
        stats: { diggCount: post.likes, commentCount: post.comments, playCount: post.views },
      })),
    },
    hasMore: nextCursor !== '',
    maxCursor: nextCursor,
  }),
  youtube: (creator, posts, nextCursor) => ({
    success: true,
    videos_list: {
      total: creator.posts.length,
      videos: posts.map((post) => ({ video_id: post.id, title: post.caption, views: post.views })),
      cursor: nextCursor,
    },
  }),
};
