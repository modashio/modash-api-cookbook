import { creatorKey } from './creators.js';
import type { Store } from './store.js';
import type { CreatorState, Post } from './track.js';

const DAY_MS = 24 * 3_600_000;

/** True once a post's last read is `days` old. A post read again on a check starts a new period. */
export const isExpired = ({ updatedAt }: Pick<Post, 'updatedAt'>, days: number, now: Date): boolean => Date.parse(updatedAt) + days * DAY_MS <= now.getTime();

/**
 * Deletes the posts past the retention period, then the creators with no stored post and no check inside it. Such a
 * creator starts over if the list still names it. Returns how many posts went.
 */
export function deleteExpired({ posts, states }: { posts: Store<Post>; states: Store<CreatorState> }, days: number, now: Date): number {
  const deleted = posts.remove((post) => isExpired(post, days, now));
  const withPosts = new Set(posts.all().map(creatorKey));
  states.remove(({ checkedAt, pendingCheck, ...state }) => {
    const last = pendingCheck?.startedAt ?? checkedAt;
    return !withPosts.has(creatorKey(state)) && (last === null || isExpired({ updatedAt: last }, days, now));
  });
  return deleted;
}
