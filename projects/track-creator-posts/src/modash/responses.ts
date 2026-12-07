import * as z from 'zod';

// Only the fields this project reads are declared. The list of posts must be there and be a list: a body without it
// is not a feed page, so the call fails with `unexpected_response` and the creator is not counted as read. Inside a
// post, every field may be missing, and a field of an unexpected type reads as missing. The request is spent by the
// time its answer is read, so one odd value must not throw the whole page away.

const optional = <T extends z.ZodType>(schema: T) => schema.nullish().catch(null);

/** The page's list of posts, read one by one: an entry that is not an object reads as null, and the rest still count. */
const postsOf = <T extends z.ZodType>(entry: T) => z.array(optional(entry));

/** A list inside a post, such as its tags. Missing or of the wrong type, it reads as missing. */
const listOf = <T extends z.ZodType>(entry: T) => optional(z.array(optional(entry)));

const id = z.union([z.string(), z.number()]).transform(String);

const instagramPostSchema = z.looseObject({
  pk: optional(id),
  code: optional(z.string()),
  taken_at: optional(z.number()),
  caption: optional(z.looseObject({ text: optional(z.string()) })),
  like_count: optional(z.number()),
  comment_count: optional(z.number()),
  play_count: optional(z.number()),
  view_count: optional(z.number()),
  user: optional(z.looseObject({ pk: optional(id), username: optional(z.string()) })),
  usertags: optional(z.looseObject({ in: listOf(z.looseObject({ user: optional(z.looseObject({ username: optional(z.string()) })) })) })),
});

export const instagramFeedSchema = z.looseObject({
  items: postsOf(instagramPostSchema),
  more_available: optional(z.boolean()),
  end_cursor: optional(id),
});

const tiktokPostSchema = z.looseObject({
  id: optional(id),
  desc: optional(z.string()),
  createTime: optional(z.number()),
  author: optional(z.looseObject({ id: optional(id), uniqueId: optional(z.string()) })),
  stats: optional(z.looseObject({ diggCount: optional(z.number()), commentCount: optional(z.number()), playCount: optional(z.number()) })),
});

export const tiktokFeedSchema = z.looseObject({
  user_feed: z.looseObject({ items: postsOf(tiktokPostSchema) }),
  hasMore: optional(z.boolean()),
  maxCursor: optional(id),
});

const youtubeVideoSchema = z.looseObject({
  video_id: optional(id),
  title: optional(z.string()),
  views: optional(z.number()),
});

export const youtubeFeedSchema = z.looseObject({
  videos_list: z.looseObject({ videos: postsOf(youtubeVideoSchema), cursor: optional(id) }),
});

/** `GET /user/info`: only the RAW API request count is read. */
export const accountInfoSchema = z.object({ billing: z.object({ rawRequests: z.number() }) });
