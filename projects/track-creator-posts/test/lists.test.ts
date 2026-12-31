import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { campaignPosts, termOf } from '../src/campaign.js';
import { type BadRow, type CreatorList, creatorList, REQUIRED_COLUMNS } from '../src/creators.js';
import { parseCsv, readRows } from '../src/csv.js';
import { estimate } from '../src/estimate.js';
import { openStore } from '../src/store.js';
import type { Post } from '../src/track.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'track-creator-posts-'));

function read(text: string) {
  const file = join(tmp(), 'creators.csv');
  writeFileSync(file, text);
  return creatorList(readRows(file, REQUIRED_COLUMNS, 'creators.csv'));
}

function listFrom(text: string): CreatorList {
  const list = read(text);
  assert.ok(!('badRows' in list), JSON.stringify(list));
  return list;
}

function badRowsIn(text: string): BadRow[] {
  const list = read(text);
  assert.ok('badRows' in list, 'the list was read');
  return list.badRows;
}

describe('reading the creator list', () => {
  it('lower-cases handles, drops a leading @ and keeps each creator once', () => {
    const list = listFrom('platform,handle\nInstagram,@Example_Baker\ninstagram,example_baker\ntiktok,example_baker\n');
    assert.deepEqual(list.creators, [
      { platform: 'instagram', handle: 'example_baker', everyHours: undefined },
      { platform: 'tiktok', handle: 'example_baker', everyHours: undefined },
    ]);
    assert.equal(list.duplicateCount, 1);
  });

  it('returns every row it cannot use with its line and reason, and no creators', () => {
    const bad = badRowsIn('platform,handle,check_every_hours\nfacebook,example_page,\ninstagram,https://www.instagram.com/example_baker/,\ninstagram,,\ntiktok,example_runner,often\ntiktok,example_runner,0\ninstagram,example_baker,\n');
    assert.deepEqual(bad.map((row) => row.line), [2, 3, 4, 5, 6]);
    assert.match(bad[0]!.reason, /platform must be instagram, tiktok or youtube/);
    assert.match(bad[1]!.reason, /not a link/);
    assert.match(bad[3]!.reason, /check_every_hours must be a number above 0/);
  });

  it('refuses a YouTube channel id in place of a handle', () => {
    const bad = badRowsIn('platform,handle\nyoutube,UC1234567890123456789012\nyoutube,example_techreviews\n');
    assert.deepEqual(bad.map((row) => row.line), [2]);
    assert.match(bad[0]!.reason, /not its channel id/);
  });

  it('uses the first row\'s rate for a creator listed twice', () => {
    const list = listFrom('platform,handle,check_every_hours\ntiktok,example_runner,6\ntiktok,example_runner,24\n');
    assert.deepEqual(list.creators.map((c) => c.everyHours), [6]);
  });

  it('reads the check rate per row, any column order, and a BOM', () => {
    const list = listFrom('﻿check_every_hours,Handle,Platform,notes\n0.5,example_runner,tiktok,"fast, please"\n,example_baker,instagram,\n');
    assert.deepEqual(list.creators.map((c) => c.everyHours), [0.5, undefined]);
  });

  it('says which column is missing', () => {
    assert.throws(() => listFrom('platform;handle\ninstagram;example_baker\n'), /has no column named "platform" or "handle".*comma-separated/);
  });

  it('refuses a quoted field that never closes', () => {
    assert.throws(() => parseCsv('platform,handle\ninstagram,"example_baker\n'), /never closes/);
  });

  it('refuses a file with only a header', () => {
    assert.throws(() => listFrom('platform,handle\n'), /has no rows/);
  });
});

describe('the estimate', () => {
  const creators = [
    { platform: 'instagram' as const, handle: 'a', everyHours: 6 },
    { platform: 'tiktok' as const, handle: 'b', everyHours: undefined },
  ];

  it('adds up checks at each creator\'s own rate', () => {
    assert.deepEqual(estimate(creators, { everyHours: 24, pagesPerCheck: 1, historyPages: 10 }), {
      historyRequests: 20,
      checksPerDay: 5,
      requestsPerDay: 5,
      requestsPerMonth: 150,
    });
  });

  it('multiplies by the pages a check reads', () => {
    assert.equal(estimate(creators, { everyHours: 12, pagesPerCheck: 2, historyPages: 1 }).requestsPerMonth, 360);
  });
});

const post = (caption: string, more: Partial<Post> = {}): Post => ({
  platform: 'instagram',
  handle: 'example_baker',
  postId: caption,
  url: null,
  postedAt: '2026-01-01T00:00:00.000Z',
  caption,
  tagged: [],
  likes: null,
  comments: null,
  views: null,
  source: 'Modash RAW API feed',
  firstSeenAt: '2026-01-02T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...more,
});

describe('finding campaign posts', () => {
  const matches = (term: string, caption: string, more?: Partial<Post>) => termOf(term)!.matches(post(caption, more));

  it('matches a hashtag as a whole tag, in any case', () => {
    assert.ok(matches('#examplebrand', 'New tin #ExampleBrand!'));
    assert.ok(!matches('#examplebrand', 'New tin #examplebrandsale'));
    assert.ok(!matches('#examplebrand', 'New tin examplebrand'));
  });

  it('matches a mention as a whole handle', () => {
    assert.ok(matches('@examplebrand', 'Thanks @examplebrand.'));
    assert.ok(matches('@examplebrand', 'Thanks (@ExampleBrand)'));
    assert.ok(!matches('@examplebrand', 'Thanks @examplebrand.shop'));
    assert.ok(!matches('@examplebrand', 'Thanks @examplebrand_uk'));
    assert.ok(!matches('@examplebrand', 'mail me: baker@examplebrand.example'));
  });

  it('matches a mention against the accounts tagged on the post', () => {
    assert.ok(matches('@examplebrand', 'No caption mention', { tagged: ['ExampleBrand'] }));
  });

  it('matches a keyword anywhere in the caption', () => {
    assert.ok(matches('sourdough tin', 'New Sourdough Tin today'));
    assert.ok(!matches('sourdough tin', 'New sourdough, new tin'));
  });

  it('treats characters with a meaning in a pattern as plain text', () => {
    assert.ok(matches('#c++', 'learning #c++ today'));
    assert.ok(!matches('#a.c', 'tag #abc'));
  });

  it('refuses an empty term and a bare # or @', () => {
    assert.equal(termOf(''), undefined);
    assert.equal(termOf('#'), undefined);
    assert.equal(termOf('@ '), undefined);
  });

  it('returns matches newest first, with the terms each one matched, and undated posts last', () => {
    const found = campaignPosts(
      [post('old #examplebrand', { postedAt: '2025-01-01T00:00:00.000Z' }), post('undated @examplebrand', { postedAt: null }), post('new #examplebrand @examplebrand'), post('unrelated')],
      [termOf('#examplebrand')!, termOf('@examplebrand')!],
    );
    assert.deepEqual(found.map((p) => p.caption), ['new #examplebrand @examplebrand', 'old #examplebrand', 'undated @examplebrand']);
    assert.deepEqual(found[0]!.matched, ['#examplebrand', '@examplebrand']);
  });
});

describe('the stored files', () => {
  interface Row {
    id: string;
    n: number;
  }
  const options = { keyOf: (row: Row) => row.id, rowIn: (value: unknown) => (typeof (value as Row | null)?.id === 'string' ? (value as Row) : undefined) };
  const open = (path: string, mode: 'fresh' | 'resume' = 'resume') => openStore<Row>(path, { ...options, mode });

  it('keeps the latest row per key across runs', () => {
    const path = join(tmp(), 'rows.jsonl');
    open(path).put([{ id: 'a', n: 1 }, { id: 'b', n: 1 }]);
    open(path).put([{ id: 'a', n: 2 }]);
    const store = open(path);
    assert.deepEqual(store.all(), [{ id: 'b', n: 1 }, { id: 'a', n: 2 }]);
    assert.equal(readFileSync(path, 'utf8'), '{"id":"b","n":1}\n{"id":"a","n":2}\n');
  });

  it('does not run a new row into a last line a crash cut short', () => {
    const path = join(tmp(), 'rows.jsonl');
    writeFileSync(path, '{"id":"a","n":1}\n{"id":"b","n"');
    const store = open(path);
    store.put([{ id: 'c', n: 3 }]);
    assert.deepEqual(open(path).all(), [{ id: 'a', n: 1 }, { id: 'c', n: 3 }]);
    assert.equal(readFileSync(path, 'utf8'), '{"id":"b","n"\n{"id":"a","n":1}\n{"id":"c","n":3}\n');
  });

  it('adds the line break a whole last line is missing', () => {
    const path = join(tmp(), 'rows.jsonl');
    writeFileSync(path, '{"id":"a","n":1}');
    open(path).put([{ id: 'b', n: 2 }]);
    assert.deepEqual(open(path).all(), [{ id: 'a', n: 1 }, { id: 'b', n: 2 }]);
  });

  it('keeps a line it cannot read and ignores it', () => {
    const path = join(tmp(), 'rows.jsonl');
    writeFileSync(path, 'a note someone typed\n{"n":5}\n{"id":"a","n":1}\n');
    assert.deepEqual(open(path).all(), [{ id: 'a', n: 1 }]);
    assert.match(readFileSync(path, 'utf8'), /a note someone typed\n\{"n":5\}\n/);
  });

  it('reads a file with Windows line endings', () => {
    const path = join(tmp(), 'rows.jsonl');
    writeFileSync(path, '{"id":"a","n":1}\r\n{"id":"b","n":2}\r\n');
    assert.deepEqual(open(path).all(), [{ id: 'a', n: 1 }, { id: 'b', n: 2 }]);
  });

  it('starts over in fresh mode', () => {
    const path = join(tmp(), 'rows.jsonl');
    open(path).put([{ id: 'a', n: 1 }]);
    assert.deepEqual(open(path, 'fresh').all(), []);
  });
});
