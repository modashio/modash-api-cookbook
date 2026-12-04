import * as z from 'zod';

// Deliberately permissive: only the fields this project reads are declared, every one may be missing, and a field
// of an unexpected type reads as missing. The request is spent by the time its answer is read, so one odd value
// must not throw the whole page away.

const optional = <T extends z.ZodType>(schema: T) => schema.nullish().catch(null);

/** A list whose entries are read one by one: an entry that is not an object reads as null, and the rest still count. */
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
  items: listOf(instagramPostSchema),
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
  user_feed: optional(z.looseObject({ items: listOf(tiktokPostSchema) })),
  hasMore: optional(z.boolean()),
  maxCursor: optional(id),
});

const youtubeVideoSchema = z.looseObject({
  video_id: optional(id),
  title: optional(z.string()),
  views: optional(z.number()),
});

export const youtubeFeedSchema = z.looseObject({
  videos_list: optional(z.looseObject({ videos: listOf(youtubeVideoSchema), cursor: optional(id) })),
});
