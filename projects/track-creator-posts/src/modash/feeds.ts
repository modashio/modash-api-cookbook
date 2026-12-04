import { compact } from 'lodash-es';
import type * as z from 'zod';

import type { ModashClient, ModashRequest } from './client.js';
import { instagramFeedSchema, tiktokFeedSchema, youtubeFeedSchema } from './responses.js';

export const PLATFORMS = ['instagram', 'tiktok', 'youtube'] as const;
export type Platform = (typeof PLATFORMS)[number];
export const isPlatform = (value: string): value is Platform => (PLATFORMS as readonly string[]).includes(value);

/** Every page of every feed is one RAW API request. */
export const REQUESTS_PER_PAGE = 1;

/** One post as a feed page returns it, in one shape for the three platforms. A number the feed does not carry is null. */
export interface FeedPost {
  postId: string;
  url: string | null;
  /** ISO time the post went up. Null on YouTube: the tool reads no post time from the uploaded-videos list. */
  postedAt: string | null;
  caption: string;
  /** Usernames tagged on the post, where the feed lists them. */
  tagged: string[];
  likes: number | null;
  comments: number | null;
  views: number | null;
  /** The account the feed says posted it. YouTube's list does not say. */
  owner: { userId: string | null; username: string | null } | null;
}

export interface FeedPage {
  posts: FeedPost[];
  /** What to send as `after` for the next page, or null when the feed says there is none. */
  nextCursor: string | null;
  /** Entries on the page the tool could not use: not an object, or with no post id. */
  unreadable: number;
}

export interface ModashFeeds {
  /** `account` is a handle or, on Instagram and TikTok, a user id. */
  readPage(platform: Platform, account: string, cursor?: string): Promise<FeedPage>;
}

const FEED_PATHS: Record<Platform, string> = {
  instagram: 'raw/ig/user-feed',
  tiktok: 'raw/tiktok/user-feed',
  youtube: 'raw/youtube/uploaded-videos',
};

/** The request for one page of a creator's feed. YouTube takes the channel page's URL; the other two take a handle or a user id. */
export function feedRequest(platform: Platform, account: string, cursor?: string): ModashRequest {
  const url = platform === 'youtube' ? `https://www.youtube.com/@${account}` : account;
  return { path: FEED_PATHS[platform], query: cursor === undefined ? { url } : { url, after: cursor } };
}

const LATEST_SECONDS = 100_000_000_000;

/** Unix seconds, as the two feeds give them. A value that cannot be a time in seconds, such as 0 or a time in milliseconds, reads as no time. */
const isoFromSeconds = (seconds: number | null | undefined): string | null =>
  typeof seconds === 'number' && seconds > 0 && seconds < LATEST_SECONDS ? new Date(seconds * 1000).toISOString() : null;

/** The page's entries turned into posts with `postOf`, and how many it could not turn. */
function postsIn<T>(entries: (T | null | undefined)[] | null | undefined, postOf: (entry: T) => FeedPost | undefined): Pick<FeedPage, 'posts' | 'unreadable'> {
  const all = entries ?? [];
  const posts = compact(all.map((entry) => (entry ? postOf(entry) : undefined)));
  return { posts, unreadable: all.length - posts.length };
}

function instagramPage(data: z.infer<typeof instagramFeedSchema>): FeedPage {
  const page = postsIn(data.items, (item) =>
    item.pk
      ? {
          postId: item.pk,
          url: item.code ? `https://www.instagram.com/p/${item.code}/` : null,
          postedAt: isoFromSeconds(item.taken_at),
          caption: item.caption?.text ?? '',
          tagged: compact((item.usertags?.in ?? []).map((tag) => tag?.user?.username)),
          likes: item.like_count ?? null,
          comments: item.comment_count ?? null,
          views: item.play_count ?? item.view_count ?? null,
          owner: item.user ? { userId: item.user.pk ?? null, username: item.user.username ?? null } : null,
        }
      : undefined,
  );
  return { ...page, nextCursor: data.more_available && data.end_cursor ? data.end_cursor : null };
}

function tiktokPage(data: z.infer<typeof tiktokFeedSchema>): FeedPage {
  const page = postsIn(data.user_feed?.items, (item) => {
    const username = item.author?.uniqueId ?? null;
    return item.id
      ? {
          postId: item.id,
          url: username ? `https://www.tiktok.com/@${username}/video/${item.id}` : null,
          postedAt: isoFromSeconds(item.createTime),
          caption: item.desc ?? '',
          tagged: [],
          likes: item.stats?.diggCount ?? null,
          comments: item.stats?.commentCount ?? null,
          views: item.stats?.playCount ?? null,
          owner: item.author ? { userId: item.author.id ?? null, username } : null,
        }
      : undefined;
  });
  return { ...page, nextCursor: data.hasMore && data.maxCursor ? data.maxCursor : null };
}

function youtubePage(data: z.infer<typeof youtubeFeedSchema>): FeedPage {
  const page = postsIn(data.videos_list?.videos, (video) =>
    video.video_id
      ? {
          postId: video.video_id,
          url: `https://www.youtube.com/watch?v=${video.video_id}`,
          postedAt: null,
          caption: video.title ?? '',
          tagged: [],
          likes: null,
          comments: null,
          views: video.views ?? null,
          owner: null,
        }
      : undefined,
  );
  return { ...page, nextCursor: data.videos_list?.cursor || null };
}

export function modashFeeds(client: ModashClient): ModashFeeds {
  return {
    async readPage(platform, account, cursor) {
      const request = feedRequest(platform, account, cursor);
      switch (platform) {
        case 'instagram':
          return instagramPage(await client.call(request, instagramFeedSchema));
        case 'tiktok':
          return tiktokPage(await client.call(request, tiktokFeedSchema));
        case 'youtube':
          return youtubePage(await client.call(request, youtubeFeedSchema));
      }
    },
  };
}
