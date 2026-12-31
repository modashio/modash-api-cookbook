import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { type Creator, creatorKey } from '../src/creators.js';
import { ModashApiError, NoAnswerError, RequestBudgetExceededError } from '../src/modash/errors.js';
import { ModashClient } from '../src/modash/client.js';
import { type FeedPage, type FeedPost, modashFeeds, type ModashFeeds } from '../src/modash/feeds.js';
import { deleteExpired } from '../src/retention.js';
import { openStore } from '../src/store.js';
import { checkCreators, type CheckOptions, type CreatorState, type Post, postIn, postKey, pullHistory, stateIn, type Tracker } from '../src/track.js';

const DAY = 24 * 3_600_000;
const NOW = new Date('2026-03-10T09:00:00.000Z');
const daysAgo = (days: number, from = NOW) => new Date(from.getTime() - days * DAY).toISOString();

const BAKER: Creator = { platform: 'instagram', handle: 'example_baker', everyHours: undefined };
const RUNNER: Creator = { platform: 'tiktok', handle: 'example_runner', everyHours: undefined };
const TECH: Creator = { platform: 'youtube', handle: 'example_techreviews', everyHours: undefined };
const OWNER = { userId: '1000000001', username: 'example_baker' };

const feedPost = (postId: string, postedAt: string | null, more: Partial<FeedPost> = {}): FeedPost => ({
  postId,
  url: null,
  postedAt,
  caption: '',
  tagged: [],
  likes: 10,
  comments: 1,
  views: null,
  owner: OWNER,
  ...more,
});

interface Call {
  account: string;
  cursor: string | undefined;
}

type Answer = Omit<FeedPage, 'unreadable'> | FeedPage | Error;

/** Feeds that answer from a function and remember what they were asked. */
function fakeFeeds(answer: (call: Call, n: number) => Answer): { feeds: ModashFeeds; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    feeds: {
      async readPage(_platform, account, cursor) {
        calls.push({ account, cursor });
        const result = answer({ account, cursor }, calls.length);
        if (result instanceof Error) {
          throw result;
        }
        return { unreadable: 0, ...result };
      },
    },
  };
}

/** A feed of `posts`, newest first, `size` to a page, with the offset as the cursor. */
const paged =
  (posts: FeedPost[], size: number) =>
  ({ cursor }: Call): Omit<FeedPage, 'unreadable'> => {
    const start = Number(cursor ?? 0);
    return { posts: posts.slice(start, start + size), nextCursor: start + size < posts.length ? String(start + size) : null };
  };

function trackerFor(feeds: ModashFeeds, dir = mkdtempSync(join(tmpdir(), 'track-test-')), now = NOW): Tracker {
  return {
    feeds,
    now,
    posts: openStore<Post>(join(dir, 'posts.jsonl'), { keyOf: postKey, rowIn: postIn, mode: 'resume' }),
    states: openStore<CreatorState>(join(dir, 'creators.jsonl'), { keyOf: creatorKey, rowIn: stateIn, mode: 'resume' }),
    requests: NO_LIMIT,
  };
}

/** A budget no test reaches. The tests of the budget pass their own. */
const NO_LIMIT = { budget: Number.MAX_SAFE_INTEGER, left: Number.MAX_SAFE_INTEGER };

const CHECK: CheckOptions = { maxPages: 3, everyHours: 24, updateDays: 7, all: false };
const ids = (tracker: Tracker) => tracker.posts.all().map((post) => post.postId);
const state = (tracker: Tracker, creator: Creator) => tracker.states.get(creatorKey(creator))!;

describe('pulling history', () => {
  const posts = Array.from({ length: 7 }, (_, i) => feedPost(`p${7 - i}`, daysAgo(i * 10)));

  it('reads pages until the feed ends and stores each post once', async () => {
    const { feeds, calls } = fakeFeeds(paged(posts, 3));
    const tracker = trackerFor(feeds);
    const outcome = await pullHistory(tracker, [BAKER], { maxPages: 10 });
    assert.equal(calls.length, 3);
    assert.deepEqual(ids(tracker), ['p7', 'p6', 'p5', 'p4', 'p3', 'p2', 'p1']);
    assert.deepEqual(outcome.reports.map((r) => [r.pages, r.newPosts]), [[3, 7]]);
    assert.equal(state(tracker, BAKER).history.ended, true);
  });

  it('stops at --max-pages and a rerun with more carries on from the saved cursor', async () => {
    const { feeds, calls } = fakeFeeds(paged(posts, 3));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const first = await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 1 });
    assert.match(first.reports[0]!.notes[0]!, /stopped at 1 page, with older posts left/);

    const same = await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 1 });
    assert.equal(same.skipped, 1);
    assert.equal(calls.length, 1);

    const tracker = trackerFor(feeds, dir);
    await pullHistory(tracker, [BAKER], { maxPages: 5 });
    assert.deepEqual(calls.map((c) => c.cursor), [undefined, '3', '6']);
    assert.equal(ids(tracker).length, 7);
  });

  it('sends a saved cursor back with the account value it came from', async () => {
    const { feeds, calls } = fakeFeeds(paged(posts, 3));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 1 });
    await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 2 });
    assert.deepEqual(calls.map((c) => c.account), ['@example_baker', '@example_baker']);
  });

  it('stops once a page holds nothing newer than --since', async () => {
    const { feeds, calls } = fakeFeeds(paged(posts, 3));
    const tracker = trackerFor(feeds);
    const since = new Date(daysAgo(25));
    const outcome = await pullHistory(tracker, [BAKER], { maxPages: 10, since });
    assert.equal(calls.length, 2);
    assert.match(outcome.reports[0]!.notes[0]!, /reached --since/);
    assert.equal((await pullHistory(tracker, [BAKER], { maxPages: 10, since })).skipped, 1);
  });

  it('is not stopped early by an old pinned post at the top of the first page', async () => {
    const pinnedFirst = [feedPost('pinned', daysAgo(400)), ...posts];
    const { feeds, calls } = fakeFeeds(paged(pinnedFirst, 3));
    const tracker = trackerFor(feeds);
    await pullHistory(tracker, [BAKER], { maxPages: 10, since: new Date(daysAgo(25)) });
    // Page one is the pinned post, p7 and p6; page two starts 20 days back; page three is past --since.
    assert.equal(calls.length, 3);
    assert.ok(ids(tracker).includes('p5'));
  });

  it('ends a feed whose cursor comes back unchanged', async () => {
    const { feeds, calls } = fakeFeeds(({ cursor }) => ({ posts: [feedPost(`p${cursor ?? 0}`, daysAgo(1))], nextCursor: 'same' }));
    const tracker = trackerFor(feeds);
    await pullHistory(tracker, [BAKER], { maxPages: 50 });
    assert.equal(calls.length, 2);
    assert.equal(state(tracker, BAKER).history.ended, true);
  });

  it('ends a feed that keeps returning the same posts under new cursors', async () => {
    const { feeds, calls } = fakeFeeds((_call, n) => ({ posts: [feedPost('p1', daysAgo(1)), feedPost('p2', daysAgo(2))], nextCursor: `c${n}` }));
    await pullHistory(trackerFor(feeds), [BAKER], { maxPages: 50 });
    assert.equal(calls.length, 2);
  });

  it('does not take an empty first page as the end of a creator\'s history, and asks again next run', async () => {
    const { feeds, calls } = fakeFeeds((call, n) => (n === 1 ? { posts: [], nextCursor: null } : paged(posts, 3)(call)));
    const tracker = trackerFor(feeds);
    const outcome = await pullHistory(tracker, [BAKER], { maxPages: 10 });
    assert.deepEqual(outcome.reports[0]!.notes, ['the feed came back with no posts. The next pull-history asks again.']);
    assert.equal(tracker.states.get(creatorKey(BAKER)), undefined);
    await pullHistory(tracker, [BAKER], { maxPages: 10 });
    assert.equal(calls.length, 4);
    assert.equal(ids(tracker).length, 7);
  });

  it('follows the cursor of a first page that holds no posts', async () => {
    const { feeds, calls } = fakeFeeds(({ cursor }) => (cursor === undefined ? { posts: [], nextCursor: 'next' } : { posts: [feedPost('p1', daysAgo(1))], nextCursor: null }));
    const tracker = trackerFor(feeds);
    await pullHistory(tracker, [BAKER], { maxPages: 10 });
    assert.deepEqual(calls.map((c) => c.cursor), [undefined, 'next']);
    assert.deepEqual(ids(tracker), ['p1']);
  });

  it('does not store a resumed page once the handle belongs to another account, and starts again by id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await pullHistory(trackerFor(fakeFeeds(paged(posts, 3)).feeds, dir), [BAKER], { maxPages: 1 });
    const stranger = feedPost('x1', daysAgo(1), { owner: { userId: '9000000009', username: 'example_baker' } });
    const taken = fakeFeeds(({ account }) => (account === '@example_baker' ? { posts: [stranger], nextCursor: null } : paged(posts, 3)({ account, cursor: undefined })));
    const outcome = await pullHistory(trackerFor(taken.feeds, dir), [BAKER], { maxPages: 2 });
    assert.match(outcome.reports[0]!.notes[0]!, /@example_baker now belongs to another account, so this page was not stored/);
    const tracker = trackerFor(taken.feeds, dir);
    assert.ok(!ids(tracker).includes('x1'));
    await pullHistory(tracker, [BAKER], { maxPages: 1 });
    assert.equal(taken.calls.at(-1)!.account, '1000000001');
  });

  it('reads a stored time written with an offset', () => {
    assert.ok(stateIn({ platform: 'instagram', handle: 'example_baker', userId: null, username: null, history: { pages: 1, cursor: null, account: null, ended: true, through: '2026-01-01T00:00:00+00:00' }, checkedAt: null }));
    assert.equal(stateIn({ platform: 'instagram', handle: 'example_baker', history: { pages: 1 } }), undefined);
  });

  it('reports the pages a creator stored before the budget stopped it', async () => {
    const { feeds } = fakeFeeds((call, n) => (n === 3 ? new RequestBudgetExceededError(2) : paged(posts, 3)(call)));
    const outcome = await pullHistory(trackerFor(feeds), [BAKER], { maxPages: 10 });
    assert.deepEqual(outcome.reports.map((r) => [r.pages, r.newPosts]), [[2, 6]]);
    assert.match(outcome.reports[0]!.notes.at(-1)!, /stopped after 2 pages\. What it read is stored\./);
    assert.equal(outcome.notReached, 1);
  });

  it('counts a post that comes twice on one page once', async () => {
    const { feeds } = fakeFeeds(() => ({ posts: [feedPost('p1', daysAgo(1)), feedPost('p1', daysAgo(1))], nextCursor: null }));
    const tracker = trackerFor(feeds);
    const outcome = await pullHistory(tracker, [BAKER], { maxPages: 10 });
    assert.equal(outcome.reports[0]!.newPosts, 1);
    assert.deepEqual(ids(tracker), ['p1']);
  });

  it('says how many entries on a page it could not read', async () => {
    const { feeds } = fakeFeeds(() => ({ posts: [feedPost('p1', daysAgo(1))], nextCursor: null, unreadable: 2 }));
    const outcome = await pullHistory(trackerFor(feeds), [BAKER], { maxPages: 10 });
    assert.match(outcome.reports[0]!.notes[0]!, /2 entries on a page had no post id the tool could read, and were skipped/);
  });

  it('keeps every page stored when the budget stops it, and carries on from there', async () => {
    const { feeds, calls } = fakeFeeds((call, n) => (n === 2 ? new RequestBudgetExceededError(1) : paged(posts, 3)(call)));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const stopped = await pullHistory(trackerFor(feeds, dir), [BAKER, RUNNER], { maxPages: 10 });
    assert.ok(stopped.stoppedBy instanceof RequestBudgetExceededError);
    assert.equal(stopped.notReached, 2);
    const tracker = trackerFor(feeds, dir);
    assert.equal(ids(tracker).length, 3);
    await pullHistory(tracker, [BAKER], { maxPages: 10 });
    assert.deepEqual(calls.map((c) => c.cursor), [undefined, '3', '3', '6']);
  });

  it('drops a saved cursor the API refuses, so the next run starts from the newest post', async () => {
    const refused = new ModashApiError('raw/ig/user-feed', 400, 'example_code', 'bad cursor');
    const { feeds, calls } = fakeFeeds((call, n) => (n === 2 ? refused : paged(posts, 3)(call)));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 1 });
    const failed = await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 5 });
    assert.deepEqual(failed.errors.map((e) => e.recovery), ['restart']);
    await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 5 });
    assert.deepEqual(calls.map((c) => c.cursor), [undefined, '3', undefined, '3', '6']);
  });

  it('keeps the saved cursor when the run stops on a token or plan problem', async () => {
    const noCredits = new ModashApiError('raw/ig/user-feed', 403, 'not_enough_credits', 'top up');
    const { feeds, calls } = fakeFeeds((call, n) => (n === 2 ? noCredits : paged(posts, 3)(call)));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 1 });
    const stopped = await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 5 });
    assert.equal(stopped.stoppedBy, noCredits);
    await pullHistory(trackerFor(feeds, dir), [BAKER], { maxPages: 5 });
    assert.deepEqual(calls.map((c) => c.cursor), [undefined, '3', '3', '6']);
  });
});

describe('checking for new posts', () => {
  /** Stored history: p1..p6, the newest 20 days old. Then `fresh` posts appear on top. */
  const old = Array.from({ length: 6 }, (_, i) => feedPost(`p${6 - i}`, daysAgo(20 + i * 5)));

  async function withHistory(answer: (call: Call, n: number) => Answer, creator = BAKER, history = old) {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await pullHistory(trackerFor(fakeFeeds(paged(history, 3)).feeds, dir, new Date(NOW.getTime() - 2 * DAY)), [creator], { maxPages: 10 });
    const fake = fakeFeeds(answer);
    return { ...fake, tracker: trackerFor(fake.feeds, dir), dir };
  }

  it('reads one page when nothing new was posted, and still counts as checked', async () => {
    const { tracker, calls } = await withHistory(paged(old, 3));
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(calls.length, 1);
    assert.deepEqual(outcome.reports.map((r) => [r.newPosts, r.refreshed]), [[0, 3]]);
    assert.equal(state(tracker, BAKER).checkedAt, NOW.toISOString());
  });

  it('stores a new post once and reads stored numbers again', async () => {
    const feed = [feedPost('p7', daysAgo(1), { likes: 500 }), ...old.map((p) => ({ ...p, likes: 99 }))];
    const { tracker, calls } = await withHistory(paged(feed, 3));
    await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(calls.length, 1);
    assert.equal(ids(tracker).filter((id) => id === 'p7').length, 1);
    const p6 = tracker.posts.get('instagram:example_baker:p6')!;
    assert.equal(p6.likes, 99);
    assert.equal(p6.updatedAt, NOW.toISOString());
    assert.notEqual(p6.firstSeenAt, NOW.toISOString());
  });

  it('keeps reading while a page ends on a new post', async () => {
    const fresh = ['p11', 'p10', 'p9', 'p8', 'p7'].map((id, i) => feedPost(id, daysAgo(10 + i)));
    const { tracker, calls } = await withHistory(paged([...fresh, ...old], 3));
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(calls.length, 2);
    assert.equal(outcome.reports[0]!.newPosts, 5);
  });

  it('stops recovery at an old post saved before the interrupted check', async () => {
    const feed = paged([feedPost('fresh', daysAgo(10)), ...old], 1);
    const { tracker, dir, feeds, calls } = await withHistory((call, n) =>
      n === 2 ? new ModashApiError('feed', 400, 'example_code', 'bad cursor') : feed(call),
    );
    await checkCreators(tracker, [BAKER], CHECK);
    const resumed = trackerFor(feeds, dir, new Date(NOW.getTime() + DAY));
    await checkCreators(resumed, [BAKER], CHECK);
    assert.deepEqual(calls.map((c) => c.cursor), [undefined, '1', undefined, '1']);
    assert.deepEqual(state(resumed, BAKER).history, state(tracker, BAKER).history);
  });

  it('keeps reading while a page ends on a stored post inside the update window', async () => {
    const recent = [feedPost('r4', daysAgo(1)), feedPost('r3', daysAgo(3)), feedPost('r2', daysAgo(4)), feedPost('r1', daysAgo(6))];
    const { tracker, calls } = await withHistory(paged([...recent, ...old], 3), BAKER, [...recent, ...old]);
    await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(calls.length, 2);
  });

  it('reads on past an empty page that has a next cursor, as a history pull does', async () => {
    const feed = [feedPost('p7', daysAgo(1)), ...old];
    const { tracker, calls } = await withHistory((call, n) => (n === 1 ? { posts: [], nextCursor: '0' } : paged(feed, 3)({ ...call, cursor: undefined })));
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.deepEqual(calls.map((c) => c.cursor), [undefined, '0']);
    assert.equal(outcome.reports[0]!.newPosts, 1);
  });

  it('reads empty pages with a next cursor only up to --max-pages', async () => {
    const { tracker, calls } = await withHistory((_call, n) => ({ posts: [], nextCursor: String(n) }));
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(calls.length, CHECK.maxPages);
    assert.equal(state(tracker, BAKER).checkedAt, NOW.toISOString());
    assert.match(outcome.reports[0]!.notes.join(' '), /Raise --max-pages/);
  });

  it('with --update-days 0, stops at the first page that ends on a stored post', async () => {
    const recent = [feedPost('r3', daysAgo(1)), feedPost('r2', daysAgo(2)), feedPost('r1', daysAgo(3))];
    const { tracker, calls } = await withHistory(paged([...recent, ...old], 3), BAKER, [...recent, ...old]);
    await checkCreators(tracker, [BAKER], { ...CHECK, updateDays: 0 });
    assert.equal(calls.length, 1);
  });

  it('is not stopped by an old pinned post at the top of the page', async () => {
    const feed = [old[5]!, feedPost('p9', daysAgo(1)), feedPost('p8', daysAgo(2)), feedPost('p7', daysAgo(3)), ...old.slice(0, 5)];
    const { tracker, calls } = await withHistory(paged(feed, 3));
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(calls.length, 2);
    assert.equal(outcome.reports[0]!.newPosts, 3);
  });

  it('warns when the page cap is reached with new posts still coming', async () => {
    const fresh = Array.from({ length: 12 }, (_, i) => feedPost(`n${12 - i}`, daysAgo(i + 1)));
    const { tracker, calls } = await withHistory(paged([...fresh, ...old], 3));
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(calls.length, 3);
    assert.match(outcome.reports[0]!.notes[0]!, /read 3 pages and the last one still held new or recent posts/);
  });

  it('does not warn when the feed ends on the last allowed page', async () => {
    const { feeds } = fakeFeeds(paged(old, 2));
    const outcome = await checkCreators(trackerFor(feeds), [BAKER], CHECK);
    assert.deepEqual(outcome.reports[0]!.notes, []);
    assert.equal(outcome.reports[0]!.newPosts, 6);
  });

  it('notes a creator whose feed comes back empty, and marks them checked', async () => {
    const { feeds, calls } = fakeFeeds(() => ({ posts: [], nextCursor: null }));
    const tracker = trackerFor(feeds);
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(calls.length, 1);
    assert.deepEqual(outcome.reports[0]!.notes, ['the feed came back with no posts.']);
    assert.equal(state(tracker, BAKER).checkedAt, NOW.toISOString());
  });

  it('stops paging a YouTube list at a stored video, which has no post time', async () => {
    const videos = Array.from({ length: 6 }, (_, i) => feedPost(`v${6 - i}`, null, { owner: null, likes: null, comments: null, views: 100 }));
    const { tracker, calls } = await withHistory(paged(videos, 3), TECH, videos);
    await checkCreators(tracker, [TECH], CHECK);
    assert.deepEqual(calls, [{ account: 'example_techreviews', cursor: undefined }]);
  });

  it('keeps a stored number, caption and tags when the feed stops showing them', async () => {
    const history = old.map((p) => ({ ...p, caption: 'Thanks #examplebrand', tagged: ['examplebrand'] }));
    const { tracker } = await withHistory(paged(old.map((p) => ({ ...p, likes: null })), 3), BAKER, history);
    await checkCreators(tracker, [BAKER], CHECK);
    const p6 = tracker.posts.get('instagram:example_baker:p6')!;
    assert.deepEqual([p6.likes, p6.caption, p6.tagged], [10, 'Thanks #examplebrand', ['examplebrand']]);
  });

  it('stores a post two creators share under each of them', async () => {
    const shared = feedPost('shared', daysAgo(1), { owner: null });
    const { feeds } = fakeFeeds(() => ({ posts: [shared], nextCursor: null }));
    const tracker = trackerFor(feeds);
    const partner: Creator = { platform: 'instagram', handle: 'example_partner', everyHours: undefined };
    await checkCreators(tracker, [BAKER, partner], CHECK);
    assert.deepEqual(tracker.posts.all().map((post) => post.handle), ['example_baker', 'example_partner']);
  });
});

describe('the check schedule', () => {
  const feed = () => fakeFeeds(() => ({ posts: [feedPost('p1', daysAgo(30))], nextCursor: null }));
  const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);

  it('skips a creator checked less than its interval ago, and checks one whose interval is up', async () => {
    const { feeds, calls } = feed();
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const fast: Creator = { ...RUNNER, everyHours: 6 };
    await checkCreators(trackerFor(feeds, dir), [BAKER, fast], CHECK);
    const later = await checkCreators(trackerFor(feeds, dir, at(6)), [BAKER, fast], CHECK);
    assert.equal(later.skipped, 1);
    assert.deepEqual(later.reports.map((r) => r.creator.handle), ['example_runner']);
    assert.equal(calls.length, 3);
  });

  it('treats a run that starts a few minutes early as due', async () => {
    const { feeds, calls } = feed();
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await checkCreators(trackerFor(feeds, dir), [BAKER], CHECK);
    await checkCreators(trackerFor(feeds, dir, at(24 - 4 / 60)), [BAKER], CHECK);
    assert.equal(calls.length, 2);
    await checkCreators(trackerFor(feeds, dir, at(24 + 23)), [BAKER], CHECK);
    assert.equal(calls.length, 2);
  });

  it('treats a creator whose last check is later than now as due', async () => {
    const { feeds, calls } = feed();
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await checkCreators(trackerFor(feeds, dir), [BAKER], CHECK);
    await checkCreators(trackerFor(feeds, dir, at(-48)), [BAKER], CHECK);
    assert.equal(calls.length, 2);
  });

  it('checks everyone with --all', async () => {
    const { feeds, calls } = feed();
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await checkCreators(trackerFor(feeds, dir), [BAKER], CHECK);
    await checkCreators(trackerFor(feeds, dir, at(1)), [BAKER], { ...CHECK, all: true });
    assert.equal(calls.length, 2);
  });
});

describe('a creator who changes handle', () => {
  const ownPost = (id: string, username = 'example_baker') => feedPost(id, daysAgo(30), { owner: { userId: '1000000001', username } });

  it('asks by handle first, then by the id a post under that handle showed', async () => {
    const { feeds, calls } = fakeFeeds(() => ({ posts: [ownPost('p1')], nextCursor: null }));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await checkCreators(trackerFor(feeds, dir), [BAKER], { ...CHECK, all: true });
    await checkCreators(trackerFor(feeds, dir), [BAKER], { ...CHECK, all: true });
    assert.deepEqual(calls.map((c) => c.account), ['@example_baker', '1000000001']);
  });

  it('keeps tracking by id after a rename and says the handle changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await checkCreators(trackerFor(fakeFeeds(() => ({ posts: [ownPost('p1')], nextCursor: null })).feeds, dir), [BAKER], { ...CHECK, all: true });
    const renamed = fakeFeeds(() => ({ posts: [ownPost('p2', 'example_baker_new'), ownPost('p1', 'example_baker_new')], nextCursor: null }));
    const tracker = trackerFor(renamed.feeds, dir);
    const outcome = await checkCreators(tracker, [BAKER], { ...CHECK, all: true });
    assert.equal(renamed.calls[0]!.account, '1000000001');
    assert.match(outcome.reports[0]!.notes[0]!, /this account is now @example_baker_new\. It is still tracked by its id, under the handle in your list/);
    assert.equal(tracker.posts.get('instagram:example_baker:p2')!.handle, 'example_baker');
    const again = await checkCreators(trackerFor(renamed.feeds, dir), [BAKER], { ...CHECK, all: true });
    assert.deepEqual(again.reports[0]!.notes, []);
  });

  it('does not take the id from another author\'s post in the feed', async () => {
    const collab = feedPost('c1', daysAgo(1), { owner: { userId: '2000000002', username: 'example_partner' } });
    const { feeds, calls } = fakeFeeds(() => ({ posts: [collab], nextCursor: null }));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const tracker = trackerFor(feeds, dir);
    await checkCreators(tracker, [BAKER], { ...CHECK, all: true });
    assert.equal(state(tracker, BAKER).userId, null);
    assert.deepEqual(ids(tracker), ['c1']);
    await checkCreators(trackerFor(feeds, dir), [BAKER], { ...CHECK, all: true });
    assert.equal(calls[1]!.account, '@example_baker');
  });

  it('lists a handle the API does not find and goes on to the next creator', async () => {
    const notFound = new ModashApiError('raw/ig/user-feed', 404, 'example_code', 'not found');
    const { feeds } = fakeFeeds(({ account }) => (account === '@example_baker' ? notFound : { posts: [feedPost('t1', daysAgo(1), { owner: null })], nextCursor: null }));
    const tracker = trackerFor(feeds);
    const outcome = await checkCreators(tracker, [BAKER, RUNNER], CHECK);
    assert.match(outcome.errors[0]!.message, /^instagram @example_baker: .*HTTP 404/);
    assert.equal(outcome.errors[0]!.recovery, 'fix-account');
    assert.equal(outcome.reports.length, 1);
    assert.equal(tracker.states.get(creatorKey(BAKER)), undefined);
  });
});

describe('failures during a run', () => {
  const many = (n: number): Creator[] => Array.from({ length: n }, (_, i) => ({ platform: 'instagram', handle: `example_${i}`, everyHours: undefined }));

  for (const [creator, postedAt] of [[BAKER, daysAgo(10)], [TECH, null]] as const) {
    it(`reaches the missing ${creator.platform} page after two interrupted checks and a new post`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
      const posts = [feedPost('first', postedAt), feedPost('missing', postedAt)];
      const refused = new ModashApiError('feed', 400, 'example_code', 'bad cursor');
      const { feeds, calls } = fakeFeeds((call, n) => n === 2 || n === 4 ? refused : paged(posts, 1)(call));
      for (let attempt = 0; attempt < 2; attempt++) {
        const failed = await checkCreators(trackerFor(feeds, dir), [creator], CHECK);
        assert.equal(failed.errors.length, 1);
        assert.equal(state(trackerFor(feeds, dir), creator).checkedAt, null);
      }

      posts.unshift(feedPost('new', postedAt));
      const resumed = trackerFor(feeds, dir);
      const outcome = await checkCreators(resumed, [creator], CHECK);
      assert.deepEqual(calls.map((c) => c.cursor), [undefined, '1', undefined, '1', undefined, '1', '2']);
      assert.deepEqual(outcome.reports.map((r) => [r.newPosts, r.refreshed]), [[2, 1]]);
      assert.ok(ids(resumed).includes('missing'));
      assert.equal(state(resumed, creator).checkedAt, NOW.toISOString());

      const next = await checkCreators(trackerFor(feeds, dir), [creator], { ...CHECK, all: true });
      assert.equal(next.reports[0]!.pages, 1);
    });
  }

  for (const command of ['pull-history', 'check']) {
    it(`${command} can retry when the API refuses a cursor from the same run`, async () => {
      const posts = [feedPost('p2', daysAgo(1)), feedPost('p1', daysAgo(2))];
      const refused = new ModashApiError('raw/ig/user-feed', 400, 'example_code', 'bad cursor');
      const { feeds, calls } = fakeFeeds((call, n) => (n === 2 ? refused : paged(posts, 1)(call)));
      const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
      const run = (tracker: Tracker) => command === 'check' ? checkCreators(tracker, [BAKER], CHECK) : pullHistory(tracker, [BAKER], { maxPages: 3 });

      const failed = await run(trackerFor(feeds, dir));
      assert.deepEqual(failed.errors.map((e) => e.recovery), ['restart']);

      const resumed = trackerFor(feeds, dir);
      await run(resumed);
      assert.deepEqual(calls.map((c) => c.cursor), [undefined, '1', undefined, '1']);
      assert.deepEqual(ids(resumed), ['p2', 'p1']);
    });
  }

  it('keeps the unfinished check across a page cap and resumes immediately with a higher cap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const posts = [feedPost('first', null), feedPost('missing', null)];
    const refused = new ModashApiError('feed', 400, 'example_code', 'bad cursor');
    const { feeds, calls } = fakeFeeds((call, n) => n === 2 ? refused : paged(posts, 1)(call));
    const check = (maxPages: number) => checkCreators(trackerFor(feeds, dir), [TECH], { ...CHECK, maxPages });
    await check(2);
    posts.unshift(feedPost('new', null));
    const capped = await check(2);
    assert.match(capped.reports[0]!.notes.join(' '), /Raise --max-pages/);
    assert.equal((await check(2)).skipped, 1);
    await check(3);
    assert.ok(ids(trackerFor(feeds, dir)).includes('missing'));
    assert.equal((await check(4)).skipped, 1);
    assert.deepEqual(calls.map((c) => c.cursor), [undefined, '1', undefined, '1', undefined, '1', '2']);
  });

  it('keeps the earliest unfinished check when the clock moves back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const posts = [feedPost('first', null), feedPost('missing', null)];
    const refused = new ModashApiError('feed', 400, 'example_code', 'bad cursor');
    const { feeds } = fakeFeeds((call, n) => n === 2 || n === 4 ? refused : paged(posts, 1)(call));
    await checkCreators(trackerFor(feeds, dir), [TECH], CHECK);
    posts.unshift(feedPost('new', null));
    await checkCreators(trackerFor(feeds, dir, new Date(daysAgo(1))), [TECH], CHECK);
    const resumed = trackerFor(feeds, dir, new Date(daysAgo(-1)));
    await checkCreators(resumed, [TECH], CHECK);
    assert.ok(ids(resumed).includes('missing'));
  });

  it('keeps reading when pages overlap during a retry after the clock moved back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const refused = new ModashApiError('feed', 400, 'example_code', 'bad cursor');
    const { feeds } = fakeFeeds(({ cursor }, n) => {
      if (n === 1) return { posts: [feedPost('first', null)], nextCursor: 'next' };
      if (n === 2) return refused;
      if (!cursor) return { posts: [feedPost('a', null)], nextCursor: 'overlap' };
      if (cursor === 'overlap') return { posts: [feedPost('b', null), feedPost('a', null)], nextCursor: 'last' };
      return { posts: [feedPost('missing', null)], nextCursor: null };
    });
    await checkCreators(trackerFor(feeds, dir), [TECH], CHECK);
    const resumed = trackerFor(feeds, dir, new Date(daysAgo(1)));
    await checkCreators(resumed, [TECH], CHECK);
    assert.ok(ids(resumed).includes('missing'));
  });

  it('recognizes a refused history cursor after another page appears before it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const refused = new ModashApiError('feed', 400, 'example_code', 'bad cursor');
    const { feeds } = fakeFeeds(({ cursor }, n) => {
      if (cursor === 'missing') return refused;
      if (n === 3) return { posts: [feedPost('new', null)], nextCursor: 'first' };
      return { posts: [feedPost('first', null)], nextCursor: 'missing' };
    });
    const run = () => pullHistory(trackerFor(feeds, dir), [TECH], { maxPages: 3 });
    assert.equal((await run()).errors[0]!.recovery, 'restart');
    assert.equal((await run()).errors[0]!.recovery, 'pause');
  });

  it('does not mark a creator checked when a request got no answer', async () => {
    const { feeds } = fakeFeeds(() => new NoAnswerError('raw/ig/user-feed', new Error('timeout')));
    const tracker = trackerFor(feeds);
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.deepEqual(outcome.errors.map((e) => e.recovery), ['retry']);
    assert.equal(tracker.states.get(creatorKey(BAKER)), undefined);
  });

  it('does not mark a creator checked when the answer is not a feed page', async () => {
    const client = new ModashClient(async () => ({ status: 200, body: {} }), { budget: 10, spacingMs: 0 });
    const tracker = trackerFor(modashFeeds(client));
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.match(outcome.errors[0]?.message ?? '', /unexpected_response/);
    assert.equal(tracker.states.get(creatorKey(BAKER)), undefined);
  });

  it('keeps the first page when the second gets no answer, and asks again next run', async () => {
    const fresh = Array.from({ length: 6 }, (_, i) => feedPost(`n${6 - i}`, daysAgo(i + 1)));
    const { feeds } = fakeFeeds((call, n) => (n === 2 ? new NoAnswerError('raw/ig/user-feed', new Error('socket hang up')) : paged(fresh, 3)(call)));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const tracker = trackerFor(feeds, dir);
    await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(ids(tracker).length, 3);
    const again = await checkCreators(trackerFor(feeds, dir), [BAKER], CHECK);
    assert.equal(again.reports[0]!.newPosts, 3);
  });

  it('stops after three creators in a row with no answer or a server error', async () => {
    const { feeds, calls } = fakeFeeds((_call, n) => (n === 2 ? new ModashApiError('p', 503, undefined, '') : new NoAnswerError('p', new Error('timeout'))));
    const outcome = await checkCreators(trackerFor(feeds), many(6), CHECK);
    assert.equal(calls.length, 3);
    assert.equal(outcome.failedInARow, 3);
    assert.equal(outcome.notReached, 3);
  });

  it('does not count refusals toward an outage', async () => {
    const { feeds, calls } = fakeFeeds(() => new ModashApiError('p', 404, 'example_code', ''));
    const outcome = await checkCreators(trackerFor(feeds), many(5), CHECK);
    assert.equal(calls.length, 5);
    assert.equal(outcome.errors.length, 5);
  });

  it('stops at once on a bad token', async () => {
    const { feeds, calls } = fakeFeeds(() => new ModashApiError('p', 401, 'api_token_invalid', ''));
    const outcome = await checkCreators(trackerFor(feeds), many(5), CHECK);
    assert.equal(calls.length, 1);
    assert.equal(outcome.notReached, 5);
  });

  it('finishes the creator in progress when asked to stop, so its pages are not read again', async () => {
    let stop = false;
    const fresh = Array.from({ length: 6 }, (_, i) => feedPost(`n${6 - i}`, daysAgo(i + 1)));
    const { feeds, calls } = fakeFeeds((call) => {
      stop = true;
      return paged(fresh, 3)(call);
    });
    const tracker = { ...trackerFor(feeds), shouldStop: () => stop };
    const outcome = await checkCreators(tracker, [BAKER, RUNNER], CHECK);
    assert.equal(calls.length, 2);
    assert.equal(outcome.interrupted, true);
    assert.equal(outcome.notReached, 1);
    assert.equal(ids(tracker).length, 6);
    assert.equal(state(tracker, BAKER).checkedAt, NOW.toISOString());
  });

  it('stops a history pull before the next page when asked to, and reports what it stored', async () => {
    let stop = false;
    const posts = Array.from({ length: 6 }, (_, i) => feedPost(`n${6 - i}`, daysAgo(i + 1)));
    const { feeds, calls } = fakeFeeds((call) => {
      stop = true;
      return paged(posts, 3)(call);
    });
    const outcome = await pullHistory({ ...trackerFor(feeds), shouldStop: () => stop }, [BAKER], { maxPages: 10 });
    assert.equal(calls.length, 1);
    assert.equal(outcome.interrupted, true);
    assert.deepEqual(outcome.reports.map((r) => r.newPosts), [3]);
  });

  it('starts a check only when the budget covers every page it may read, so no page is paid for twice', async () => {
    const fresh = Array.from({ length: 9 }, (_, i) => feedPost(`n${9 - i}`, daysAgo(i + 1)));
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const all: Call[] = [];
    for (let run = 0; run < 3; run += 1) {
      const { feeds, calls } = fakeFeeds(paged(fresh, 3));
      const requests = { budget: 14, get left() { return 14 - calls.length; } };
      const outcome = await checkCreators({ ...trackerFor(feeds, dir), requests }, [BAKER, RUNNER, { ...RUNNER, handle: 'example_third' }], CHECK);
      all.push(...calls);
      assert.equal(outcome.reports.length, 1);
      assert.match(outcome.stoppedBy?.message ?? '', run < 2 ? /who can take up to 12 requests/ : /^$/);
    }
    assert.deepEqual(all.map((c) => c.account), ['@example_baker', '@example_baker', '@example_baker', '@example_runner', '@example_runner', '@example_runner', '@example_third', '@example_third', '@example_third']);
  });

  it('lets an error that is not from the API through', async () => {
    const { feeds } = fakeFeeds(() => new TypeError('a bug'));
    await assert.rejects(checkCreators(trackerFor(feeds), [BAKER], CHECK), TypeError);
  });
});

describe('posts that leave the feed', () => {
  const at = (dir: string, posts: FeedPost[], now: Date, size = 3) => trackerFor(fakeFeeds(paged(posts, size)).feeds, dir, now);
  const p = (n: number) => feedPost(`p${n}`, daysAgo(10 - n));
  const later = new Date(NOW.getTime() + 2 * DAY);

  it('deletes a stored post the check should have seen and did not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await checkCreators(at(dir, [p(3), p(2), p(1)], NOW), [BAKER], CHECK);
    const tracker = at(dir, [p(3), p(1)], later);
    const outcome = await checkCreators(tracker, [BAKER], CHECK);
    assert.deepEqual(ids(tracker).sort(), ['p1', 'p3']);
    assert.deepEqual(outcome.reports[0]?.notes, ['deleted 1 stored post the feed no longer lists.']);
    assert.deepEqual(ids(at(dir, [], later)).sort(), ['p1', 'p3']);
  });

  it('keeps a stored post older than the last one read, and every post when the feed comes back empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await checkCreators(at(dir, [p(3), p(2), p(1)], NOW), [BAKER], CHECK);
    const short = at(dir, [p(5), p(4), p(3), p(2), p(1)], later, 2);
    await checkCreators(short, [BAKER], { ...CHECK, maxPages: 1 });
    assert.deepEqual(ids(short).sort(), ['p1', 'p2', 'p3', 'p4', 'p5']);
    const empty = at(dir, [], later);
    await checkCreators(empty, [BAKER], { ...CHECK, all: true });
    assert.equal(ids(empty).length, 5);
  });

  it("leaves another creator's posts alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    await checkCreators(at(dir, [p(3), p(2), p(1)], NOW), [BAKER, RUNNER], CHECK);
    const tracker = at(dir, [p(3), p(1)], later);
    await checkCreators(tracker, [BAKER], CHECK);
    assert.equal(tracker.posts.all().filter((post) => post.platform === 'tiktok').length, 3);
  });
});

describe('the retention period', () => {
  it('deletes a post by the day it was last read, and a creator with nothing left', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'track-test-'));
    const posts = [feedPost('p1', daysAgo(1))];
    await pullHistory(trackerFor(fakeFeeds(paged(posts, 3)).feeds, dir), [BAKER, RUNNER], { maxPages: 1 });
    const day = (n: number) => new Date(NOW.getTime() + n * DAY);
    await checkCreators(trackerFor(fakeFeeds(paged(posts, 3)).feeds, dir, day(5)), [BAKER], CHECK);

    const tracker = trackerFor(fakeFeeds(paged(posts, 3)).feeds, dir, day(10));
    assert.equal(deleteExpired(tracker, 10, day(9)), 0);
    assert.equal(deleteExpired(tracker, 10, day(10)), 1);
    assert.deepEqual(tracker.posts.all().map((post) => post.platform), ['instagram']);
    assert.equal(tracker.states.get(creatorKey(RUNNER)), undefined);
    assert.notEqual(tracker.states.get(creatorKey(BAKER)), undefined);
  });
});
