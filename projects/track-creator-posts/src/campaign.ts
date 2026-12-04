import { escapeRegExp, orderBy } from 'lodash-es';

import type { Post } from './track.js';

export interface Term {
  /** The term as the user typed it. */
  text: string;
  matches(post: Post): boolean;
}

const WORD = '[\\p{L}\\p{N}_]';

/**
 * A hashtag (#name), a mention (@name) or a keyword. A hashtag or a mention matches the whole tag, so #glow does not
 * match #glowup. A mention also matches an account tagged on the post. A keyword matches anywhere in the caption.
 */
export function termOf(text: string): Term | undefined {
  const name = text.slice(1);
  if (text.trim() === '' || ((text.startsWith('#') || text.startsWith('@')) && name.trim() === '')) {
    return undefined;
  }
  if (text.startsWith('#')) {
    const tag = new RegExp(`(?<!${WORD})#${escapeRegExp(name)}(?!${WORD})`, 'iu');
    return { text, matches: (post) => tag.test(post.caption) };
  }
  if (text.startsWith('@')) {
    // A handle can hold a dot, so @brand does not match @brand.shop, and still matches "@brand." at the end of a sentence.
    const mention = new RegExp(`(?<!${WORD})@${escapeRegExp(name)}(?!${WORD}|\\.${WORD})`, 'iu');
    const username = name.toLowerCase();
    return { text, matches: (post) => mention.test(post.caption) || post.tagged.some((tagged) => tagged.toLowerCase() === username) };
  }
  const keyword = text.toLowerCase();
  return { text, matches: (post) => post.caption.toLowerCase().includes(keyword) };
}

export interface CampaignPost extends Post {
  /** The terms this post matched. */
  matched: string[];
}

/** The stored posts that match at least one term, newest first. Posts with no time come last. */
export function campaignPosts(posts: Post[], terms: Term[]): CampaignPost[] {
  const matched = posts
    .map((post) => ({ ...post, matched: terms.filter((term) => term.matches(post)).map((term) => term.text) }))
    .filter((post) => post.matched.length > 0);
  return orderBy(matched, (post) => post.postedAt ?? '', 'desc');
}
