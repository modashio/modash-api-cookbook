import { max, uniqBy } from 'lodash-es';
import * as z from 'zod';

import { type Creator, creatorKey, creatorLabel } from './creators.js';
import { ATTEMPTS } from './modash/client.js';
import { ModashApiError, NoAnswerError, RequestBudgetExceededError, stopsTheRun } from './modash/errors.js';
import { type FeedPage, type FeedPost, type ModashFeeds, PLATFORMS } from './modash/feeds.js';
import type { Store } from './store.js';

const time = z.iso.datetime({ offset: true });

const SOURCE = 'Modash RAW API feed';

const postSchema = z.object({
  platform: z.enum(PLATFORMS),
  /** The creator's handle as the list has it, to join the post back to the list. */
  handle: z.string(),
  postId: z.string(),
  url: z.string().nullable(),
  postedAt: time.nullable(),
  caption: z.string(),
  tagged: z.array(z.string()),
  likes: z.number().nullable(),
  comments: z.number().nullable(),
  views: z.number().nullable(),
  source: z.string().default(SOURCE),
  /** When the tool first stored the post, and when it last read its numbers. */
  firstSeenAt: time,
  /** The capture date: the post is deleted once this is past the retention period. */
  updatedAt: time,
});

/** One stored post. A post that two creators on the list share has a record under each. */
export type Post = z.infer<typeof postSchema>;

export const postKey = ({ platform, handle, postId }: Pick<Post, 'platform' | 'handle' | 'postId'>): string => `${platform}:${handle}:${postId}`;

/** The post on a line of the posts file, or undefined when the line does not hold a whole one. */
export const postIn = (value: unknown): Post | undefined => postSchema.safeParse(value).data;

const creatorStateSchema = z.object({
  platform: z.enum(PLATFORMS),
  handle: z.string(),
  /** The account's id on its platform, once a post under the handle has shown it. Later requests use it, so a renamed creator stays tracked. */
  userId: z.string().nullable(),
  /** The username the feed last showed for `userId`. */
  username: z.string().nullable(),
  history: z.object({
    refusedCursor: z.string().optional(),
    pages: z.number().int().min(0),
    /** Where the next page starts, and the account value that cursor was issued for. Null before the first page and after the last. */
    cursor: z.string().nullable(),
    account: z.string().nullable(),
    /** The feed gave no further page. */
    ended: z.boolean(),
    /** The newest post on the last page read: everything newer is stored. */
    through: time.nullable(),
  }),
  /** Posts first seen during an unfinished check cannot tell us where to stop on a rerun. */
  pendingCheck: z.object({ startedAt: time, cursorRefused: z.boolean(), cappedAt: z.number().int().positive().optional() }).optional(),
  /** When the last finished check started. */
  checkedAt: time.nullable(),
});

/** What the tool remembers about one creator between runs. */
export type CreatorState = z.infer<typeof creatorStateSchema>;

export const stateIn = (value: unknown): CreatorState | undefined => creatorStateSchema.safeParse(value).data;

const newState = ({ platform, handle }: Creator): CreatorState => ({
  platform,
  handle,
  userId: null,
  username: null,
  history: { pages: 0, cursor: null, account: null, ended: false, through: null },
  checkedAt: null,
});

export interface Tracker {
  feeds: ModashFeeds;
  posts: Store<Post>;
  states: Store<CreatorState>;
  /** The moment this run started. Every post and creator it touches is stamped with it. */
  now: Date;
  /** The run's request budget and what is left of it. */
  requests: { readonly budget: number; readonly left: number };
  /** Asked before each creator, and before each page of a history pull. True ends the run there, with every page answered so far stored. */
  shouldStop?: () => boolean;
  onCreator?: (report: CreatorReport) => void;
}

export interface CreatorReport {
  creator: Creator;
  pages: number;
  newPosts: number;
  /** Stored posts that came back, so their numbers were read again. */
  refreshed: number;
  /** Stored posts deleted because the feed no longer lists them. */
  removed: number;
  notes: string[];
}

export interface CreatorError {
  /** The creator and what went wrong. */
  message: string;
  recovery: 'retry' | 'fix-account' | 'restart' | 'pause';
}

export interface TrackOutcome {
  /** One per creator the run read at least one page for, finished or not. */
  reports: CreatorReport[];
  /** Creators with nothing to do: not due yet, or their history is already pulled. */
  skipped: number;
  /** Creators whose request failed. */
  errors: CreatorError[];
  /** Creators the run stopped before finishing. */
  notReached: number;
  stoppedBy?: RequestBudgetExceededError | ModashApiError | NoAnswerError;
  /** The run stopped because this many creators in a row got no usable answer. */
  failedInARow?: number;
  /** The user asked the run to stop. */
  interrupted?: boolean;
}

const NO_POSTS_NOTE = 'the feed came back with no posts.';
const pagesText = (pages: number) => (pages === 1 ? '1 page' : `${pages} pages`);

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A scheduler never starts two runs exactly an interval apart, so a creator is due this long before its interval is up. */
const DUE_TOLERANCE_MS = 5 * 60_000;

/** This many creators in a row with no answer, a 429 or a server error is an outage, so the run stops and leaves the rest for a rerun. */
const MAX_FAILED_IN_A_ROW = 3;

const isOutage = (error: ModashApiError | NoAnswerError): boolean =>
  error instanceof NoAnswerError || error.status === 429 || error.status >= 500;

export interface HistoryOptions {
  /** The most pages to read per creator, over every run. */
  maxPages: number;
  /** Stop once a page holds nothing newer than this. */
  since?: Date;
}

/** Pulls each creator's older posts, newest page first, until the feed ends, `since` is reached or `maxPages` are read. A rerun carries on where the last one stopped. */
export function pullHistory(tracker: Tracker, creators: Creator[], options: HistoryOptions): Promise<TrackOutcome> {
  const todo = withHistoryLeft(tracker, creators, options);
  // A history pull saves its place after every page, so it can start a creator with one request left.
  return eachCreator(tracker, todo, creators.length - todo.length, 'pull-history', 1, (creator, state, report) => pullCreatorHistory(tracker, creator, state, report, options));
}

/** The creators the history pull still has pages to read for. */
export const withHistoryLeft = (tracker: Pick<Tracker, 'states'>, creators: Creator[], options: HistoryOptions): Creator[] =>
  creators.filter((creator) => historyLeft(stateOf(tracker, creator), options));

function historyLeft({ history }: CreatorState, { maxPages, since }: HistoryOptions): boolean {
  const reachedSince = since !== undefined && history.through !== null && Date.parse(history.through) < since.getTime();
  return !history.ended && !reachedSince && history.pages < maxPages;
}

async function pullCreatorHistory(tracker: Tracker, creator: Creator, state: CreatorState, report: CreatorReport, options: HistoryOptions): Promise<'done' | 'stopped'> {
  const { history } = state;
  // A saved cursor goes back with the account value it came from.
  const account = history.cursor !== null && history.account !== null ? history.account : accountOf(creator, state);
  const seen = new Set<string>();

  while (historyLeft(state, options)) {
    if (tracker.shouldStop?.()) {
      return 'stopped';
    }
    const sent = history.cursor ?? undefined;
    const page = await tracker.feeds.readPage(creator.platform, account, sent);
    if (account.startsWith('@') && handleChangedOwner(creator, state, page)) {
      // The saved cursor was issued for the handle. The page is not stored, and the next run starts again by id.
      state.history = { ...history, pages: 0, cursor: null, account: null };
      tracker.states.put([state]);
      report.pages += 1;
      report.notes.push(`@${creator.handle} now belongs to another account, so this page was not stored. The next pull-history reads this creator again by its id.`);
      return 'done';
    }
    const stored = storePage(tracker, creator, state, page, report);
    if (history.pages === 0 && page.posts.length === 0 && page.nextCursor === null) {
      // An empty first page is not proof the creator has no history, so nothing is saved and the next run asks again.
      report.notes.push(`${NO_POSTS_NOTE} The next pull-history asks again.`);
      return 'done';
    }
    history.pages += 1;
    history.through = stored.newest ?? history.through;
    history.account = account;
    history.ended = page.nextCursor === null || page.nextCursor === sent || repeats(page, seen);
    if (history.ended || sent === history.refusedCursor) {
      delete history.refusedCursor;
    }
    history.cursor = history.ended ? null : page.nextCursor;
    tracker.states.put([state]);
  }
  if (!history.ended) {
    report.notes.push(
      history.pages >= options.maxPages
        ? `stopped at ${pagesText(history.pages)}, with older posts left to read. Raise --max-pages to carry on from there.`
        : `reached --since, back to ${history.through?.slice(0, 10)}.`,
    );
  }
  return 'done';
}

/** True when the page shows a post under the creator's handle from an account other than the one already known for it. */
const handleChangedOwner = (creator: Creator, state: CreatorState, page: FeedPage): boolean =>
  state.userId !== null && page.posts.some((post) => post.owner?.username?.toLowerCase() === creator.handle && !!post.owner.userId && post.owner.userId !== state.userId);

export interface CheckOptions {
  /** The most pages to read per creator in one check. */
  maxPages: number;
  /** Hours between checks for a creator whose row gives none. */
  everyHours: number;
  /** A post this many days old or younger is read again on every check. */
  updateDays: number;
  /** Check every creator now, due or not. */
  all: boolean;
}

/**
 * Checks each creator who is due. A check reads the feed from the top and stops at the first page that ends on a post
 * already stored and older than the update window: everything past it is older still.
 */
export function checkCreators(tracker: Tracker, creators: Creator[], options: CheckOptions): Promise<TrackOutcome> {
  const todo = dueCreators(tracker, creators, options);
  return eachCreator(tracker, todo, creators.length - todo.length, 'check', mostRequestsPerCheck(options.maxPages), (creator, state, report) => checkCreator(tracker, creator, state, report, options));
}

/** A check has no place to carry on from, so it starts a creator only when the budget covers every page it may read, each sent as often as the client may send it. */
export const mostRequestsPerCheck = (maxPages: number): number => maxPages * ATTEMPTS;

/** The creators a check run reads now: everyone with --all, else those whose interval is up. */
export const dueCreators = (tracker: Pick<Tracker, 'states' | 'now'>, creators: Creator[], options: Pick<CheckOptions, 'all' | 'everyHours' | 'maxPages'>): Creator[] =>
  creators.filter((creator) => options.all || isDue(tracker, creator, options));

function isDue(tracker: Pick<Tracker, 'states' | 'now'>, creator: Creator, { everyHours, maxPages }: Pick<CheckOptions, 'everyHours' | 'maxPages'>): boolean {
  const { checkedAt, pendingCheck } = stateOf(tracker, creator);
  const interval = (creator.everyHours ?? everyHours) * HOUR_MS;
  if (checkedAt === null || (pendingCheck && maxPages > (pendingCheck.cappedAt ?? 0))) {
    return true;
  }
  const since = tracker.now.getTime() - Date.parse(checkedAt);
  // A check at a time later than now means the clock moved back: due.
  return since < 0 || since >= interval - DUE_TOLERANCE_MS;
}

async function checkCreator(tracker: Tracker, creator: Creator, state: CreatorState, report: CreatorReport, { maxPages, updateDays }: CheckOptions): Promise<'done'> {
  const account = accountOf(creator, state);
  const seen = new Set<string>();
  let cursor: string | undefined;
  let last: Post | undefined;
  if (state.pendingCheck && tracker.now.getTime() < Date.parse(state.pendingCheck.startedAt)) {
    state.pendingCheck.startedAt = tracker.now.toISOString();
  }

  for (;;) {
    const page = await tracker.feeds.readPage(creator.platform, account, cursor);
    const stored = storePage(tracker, creator, state, page, report);
    last = stored.last ?? last;
    const next = page.nextCursor;
    if (next === null || next === cursor || repeats(page, seen) || stored.endsOnOldPost(updateDays)) {
      delete state.pendingCheck;
      break;
    }
    if (report.pages === maxPages) {
      if (state.pendingCheck) {
        state.pendingCheck.cappedAt = maxPages;
      }
      report.notes.push(`read ${pagesText(maxPages)} and the last one still held new or recent posts, so older ones may be missing. Raise --max-pages, check more often, or run pull-history.`);
      break;
    }
    cursor = next;
  }
  if (report.newPosts + report.refreshed === 0) {
    report.notes.push(NO_POSTS_NOTE);
  }
  report.removed = removeGone(tracker, creator, last);
  if (report.removed > 0) {
    report.notes.push(`deleted ${report.removed} stored ${report.removed === 1 ? 'post' : 'posts'} the feed no longer lists.`);
  }
  state.checkedAt = tracker.now.toISOString();
  tracker.states.put([state]);
  return 'done';
}

/**
 * Deletes the creator's stored posts that are newer than the last post the check read, and were not on its pages: the
 * post was removed, or is no longer public. A post with no time cannot be placed, so it goes at the end of the retention period.
 */
function removeGone({ posts, now }: Tracker, creator: Creator, last: Post | undefined): number {
  const oldest = last?.postedAt ?? null;
  if (oldest === null) {
    return 0;
  }
  const stamp = now.toISOString();
  return posts.remove(
    (post) => creatorKey(post) === creatorKey(creator) && post.updatedAt !== stamp && post.postedAt !== null && Date.parse(post.postedAt) > Date.parse(oldest),
  );
}

/** True when every post on the page was already on an earlier page of this run: the feed is going round in a circle. */
function repeats(page: FeedPage, seen: Set<string>): boolean {
  const repeated = page.posts.length > 0 && page.posts.every((post) => seen.has(post.postId));
  for (const post of page.posts) {
    seen.add(post.postId);
  }
  return repeated;
}

interface StoredPage {
  /** The time of the newest post on the page, or null when none has a time. */
  newest: string | null;
  /** The last post on the page. */
  last: Post | undefined;
  /**
   * Whether the page's last post was already stored and is older than the update window, or has no time. Everything
   * past it is older still. An empty page says nothing about what comes after it, so it does not end on an old post.
   */
  endsOnOldPost(updateDays: number): boolean;
}

/** Stores a page: a new post gets a row, a stored post gets its numbers read again. Also learns the account's id and username from it. */
function storePage(tracker: Tracker, creator: Creator, state: CreatorState, page: FeedPage, report: CreatorReport): StoredPage {
  const stamp = tracker.now.toISOString();
  const posts = uniqBy(page.posts, 'postId');
  const before = posts.map((post) => tracker.posts.get(postKey({ ...creator, postId: post.postId })));
  const rows = posts.map((post, i) => rowOf(creator, post, before[i], stamp));
  tracker.posts.put(rows);

  report.pages += 1;
  report.newPosts += before.filter((row) => row === undefined).length;
  report.refreshed += before.filter((row) => row !== undefined).length;
  if (page.unreadable > 0) {
    report.notes.push(`${page.unreadable} ${page.unreadable === 1 ? 'entry' : 'entries'} on a page had no post id the tool could read, and ${page.unreadable === 1 ? 'was' : 'were'} skipped.`);
  }
  const renamed = learnAccount(state, creator, posts);
  if (renamed) {
    report.notes.push(renamed);
  }

  const last = rows.at(-1);
  const previous = before.at(-1);
  const lastWasStored = previous !== undefined && (!state.pendingCheck || Date.parse(previous.firstSeenAt) < Date.parse(state.pendingCheck.startedAt));
  return {
    newest: max(rows.map((row) => row.postedAt)) ?? null,
    last,
    endsOnOldPost: (updateDays) =>
      last !== undefined && lastWasStored && (last.postedAt === null || tracker.now.getTime() - Date.parse(last.postedAt) > updateDays * DAY_MS),
  };
}

/** A number, a caption or tags the feed no longer shows keep their last stored value. */
const rowOf = (creator: Creator, post: FeedPost, stored: Post | undefined, stamp: string): Post => ({
  platform: creator.platform,
  handle: creator.handle,
  postId: post.postId,
  url: post.url ?? stored?.url ?? null,
  postedAt: post.postedAt ?? stored?.postedAt ?? null,
  caption: post.caption || (stored?.caption ?? ''),
  tagged: post.tagged.length > 0 ? post.tagged : (stored?.tagged ?? []),
  likes: post.likes ?? stored?.likes ?? null,
  comments: post.comments ?? stored?.comments ?? null,
  views: post.views ?? stored?.views ?? null,
  source: SOURCE,
  firstSeenAt: stored?.firstSeenAt ?? stamp,
  updatedAt: stamp,
});

/**
 * Takes the account's id from a post the feed shows under the handle that was asked for, never from another author's
 * post in the same feed. Once the id is known, a different username on it means the creator renamed the account.
 */
function learnAccount(state: CreatorState, creator: Creator, posts: FeedPost[]): string | undefined {
  if (state.userId === null) {
    const own = posts.find((post) => post.owner?.userId && post.owner.username?.toLowerCase() === creator.handle)?.owner;
    state.userId = own?.userId ?? null;
    state.username = own?.username ?? null;
    return undefined;
  }
  const current = posts.find((post) => post.owner?.userId === state.userId && post.owner.username)?.owner?.username;
  if (!current || current === state.username) {
    return undefined;
  }
  state.username = current;
  return current.toLowerCase() === creator.handle
    ? undefined
    : `this account is now @${current}. It is still tracked by its id, under the handle in your list, so leave the row as it is.`;
}

/** What goes in the request's `url`: the id once it is known, since an id outlives a handle. YouTube's list is asked by handle. */
function accountOf(creator: Creator, state: CreatorState): string {
  return creator.platform === 'youtube' ? creator.handle : (state.userId ?? `@${creator.handle}`);
}

const stateOf = (tracker: Pick<Tracker, 'states'>, creator: Creator): CreatorState => tracker.states.get(creatorKey(creator)) ?? newState(creator);

function recordFailure(tracker: Tracker, command: 'check' | 'pull-history', state: CreatorState, pages: number, refusal: boolean): CreatorError['recovery'] {
  if (command === 'check' && pages > 0) {
    const refusedBefore = state.pendingCheck?.cursorRefused ?? false;
    state.pendingCheck = { startedAt: state.pendingCheck?.startedAt ?? tracker.now.toISOString(), cursorRefused: refusedBefore || refusal };
    tracker.states.put([state]);
    if (refusal) {
      return refusedBefore ? 'pause' : 'restart';
    }
  }
  if (command === 'pull-history' && refusal && state.history.cursor !== null) {
    const { history } = state;
    state.history = { ...history, pages: 0, cursor: null, account: null, refusedCursor: state.history.cursor };
    tracker.states.put([state]);
    return history.refusedCursor !== undefined ? 'pause' : 'restart';
  }
  return refusal ? 'fix-account' : 'retry';
}

/**
 * Runs `work` for one creator after another, starting a creator only when `needs` requests are left. A failed creator
 * is listed and the run goes on, unless the failure would repeat for everyone. A creator the run read pages for is
 * reported even when it did not finish, since those pages are stored.
 */
async function eachCreator(
  tracker: Tracker,
  todo: Creator[],
  skipped: number,
  command: 'check' | 'pull-history',
  needs: number,
  work: (creator: Creator, state: CreatorState, report: CreatorReport) => Promise<'done' | 'stopped'>,
): Promise<TrackOutcome> {
  const outcome: TrackOutcome = { reports: [], skipped, errors: [], notReached: 0 };
  let failedInARow = 0;

  for (const [index, creator] of todo.entries()) {
    const left = todo.length - index;
    if (tracker.shouldStop?.()) {
      return { ...outcome, notReached: left, interrupted: true };
    }
    if (tracker.requests.left < needs) {
      return { ...outcome, notReached: left, stoppedBy: new RequestBudgetExceededError(tracker.requests.budget, needs) };
    }
    const report: CreatorReport = { creator, pages: 0, newPosts: 0, refreshed: 0, removed: 0, notes: [] };
    const unfinished = (why: string) => {
      if (report.pages > 0) {
        report.notes.push(`${why} after ${pagesText(report.pages)}. What it read is stored.`);
        outcome.reports.push(report);
        tracker.onCreator?.(report);
      }
    };
    const state = structuredClone(stateOf(tracker, creator));
    let result: 'done' | 'stopped';
    try {
      result = await work(creator, state, report);
    } catch (error) {
      if (stopsTheRun(error)) {
        recordFailure(tracker, command, state, report.pages, false);
        unfinished('stopped');
        return { ...outcome, notReached: left, stoppedBy: error };
      }
      if (!(error instanceof ModashApiError) && !(error instanceof NoAnswerError)) {
        throw error;
      }
      const recovery = recordFailure(tracker, command, state, report.pages, error instanceof ModashApiError && error.isRefusal);
      unfinished('failed');
      outcome.errors.push({ message: `${creatorLabel(creator)}: ${error.message}`, recovery });
      failedInARow = isOutage(error) ? failedInARow + 1 : 0;
      if (failedInARow === MAX_FAILED_IN_A_ROW) {
        return { ...outcome, notReached: left - 1, stoppedBy: error, failedInARow };
      }
      continue;
    }
    failedInARow = 0;
    if (result === 'stopped') {
      unfinished('stopped');
      return { ...outcome, notReached: left, interrupted: true };
    }
    outcome.reports.push(report);
    tracker.onCreator?.(report);
  }
  return outcome;
}
