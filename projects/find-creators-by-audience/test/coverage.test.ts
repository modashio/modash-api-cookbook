import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { countCoverage, describeMarket, followersFrom, type Market, marketBody } from '../src/coverage.js';
import { ModashClient } from '../src/modash/client.js';
import { loadFixtures, mockTransport } from '../src/modash/mock.js';
import { modashReads } from '../src/modash/reads.js';

const market: Market = { platform: 'instagram', location: { id: 1001, title: 'United States' }, followers: { min: 10_000, max: 500_000 } };

describe('follower range', () => {
  it('reads a range and a floor', () => {
    assert.deepEqual(followersFrom('10000-100000'), { min: 10_000, max: 100_000 });
    assert.deepEqual(followersFrom('10,000-100,000'), { min: 10_000, max: 100_000 });
    assert.deepEqual(followersFrom('5000+'), { min: 5000 });
    assert.deepEqual(followersFrom('0-5000'), { max: 5000 });
  });

  it('refuses a value the API would round to another one', () => {
    assert.throws(() => followersFrom('1500-5000'), /whole thousands up to 5,000 and steps of 5,000 above/);
    assert.throws(() => followersFrom('10000-12000'), /whole thousands up to 5,000 and steps of 5,000 above/);
  });

  it('refuses text that is not a range, and a range that ends at or under its start', () => {
    for (const text of ['', 'big', '10k-50k', '-5000', '10000']) {
      assert.throws(() => followersFrom(text), /--followers takes a range such as 10000-100000, or a floor such as 10000\+/);
    }
    assert.throws(() => followersFrom('50000-10000'), /ends above its start/);
  });
});

describe('market count', () => {
  it('writes hasAudienceData out in both searches, and sends no audience filter', () => {
    assert.deepEqual(marketBody(market, false), {
      page: 0,
      sort: { field: 'followers', direction: 'desc' },
      filter: { influencer: { location: [1001], followers: { min: 10_000, max: 500_000 }, hasAudienceData: false } },
    });
    assert.deepEqual(marketBody({ platform: 'tiktok', location: undefined, followers: undefined }, true).filter, { influencer: { hasAudienceData: true } });
  });

  it('says the market in words', () => {
    assert.equal(describeMarket(market), 'instagram, creators in United States, 10,000 to 500,000 followers');
    assert.equal(describeMarket({ platform: 'youtube', location: undefined, followers: { min: 100_000 } }), 'youtube, 100,000 followers or more');
  });

  it('counts the invented market with two searches, and pays for the results of each', async () => {
    const calls: number[] = [];
    const client = new ModashClient(mockTransport(loadFixtures()), { spacingMs: 0, budget: 0.3, onCall: (_request, credits) => calls.push(credits) });
    assert.deepEqual(await countCoverage(modashReads(client), market), { withAudienceData: 5, all: 7 });
    assert.deepEqual(calls, [0.05, 0.07]);
    assert.equal(Math.round(client.spent * 100), 12);
  });

  it('stops before the second search when the budget cannot hold it', async () => {
    const client = new ModashClient(mockTransport(loadFixtures()), { spacingMs: 0, budget: 0.15 });
    await assert.rejects(countCoverage(modashReads(client), market), /over its budget of 0\.15 credits/);
  });

  it('does not pay for the second search when the first answer has no total', async () => {
    let searches = 0;
    const client = new ModashClient(
      async () => {
        searches += 1;
        return { status: 200, body: { error: false, total: null, lookalikes: [], directs: [] } };
      },
      { spacingMs: 0, budget: 1 },
    );
    await assert.rejects(countCoverage(modashReads(client), market), /unexpected_response/);
    assert.equal(searches, 1);
  });

  it('stops between the two searches when asked to, and gives no count, with the first total kept', async () => {
    const calls: number[] = [];
    const saved: number[] = [];
    const client = new ModashClient(mockTransport(loadFixtures()), { spacingMs: 0, budget: 0.3, onCall: (_request, credits) => calls.push(credits) });
    assert.equal(await countCoverage(modashReads(client), market, { save: (total) => saved.push(total), shouldStop: () => true }), undefined);
    assert.deepEqual(calls, [0.05]);
    assert.deepEqual(saved, [5]);
  });

  it('uses a saved first total, and makes only the second search', async () => {
    const calls: number[] = [];
    const saved: number[] = [];
    const client = new ModashClient(mockTransport(loadFixtures()), { spacingMs: 0, budget: 0.15, onCall: (_request, credits) => calls.push(credits) });
    assert.deepEqual(await countCoverage(modashReads(client), market, { saved: 4, save: (total) => saved.push(total) }), { withAudienceData: 4, all: 7 });
    assert.deepEqual(calls, [0.07]);
    assert.deepEqual(saved, []);
  });
});
