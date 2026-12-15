import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeBrief, followersFrom, lastPostedFrom, searchBody } from '../src/search.js';
import { search } from './fakes.js';

describe('the search request', () => {
  it('always asks for creators who list an email, with the location id, followers and last post', () => {
    assert.deepEqual(searchBody(search, 2), {
      page: 2,
      sort: { field: 'followers', direction: 'desc' },
      filter: {
        influencer: {
          location: [1001],
          followers: { min: 10000 },
          lastposted: 30,
          hasContactDetails: [{ contactType: 'email', filterAction: 'must' }],
        },
      },
    });
  });

  it('leaves out a filter that was not asked for, and keeps the email filter', () => {
    const body = searchBody({ platform: 'tiktok', location: undefined, followers: undefined, lastPosted: undefined }, 0);
    assert.deepEqual(body.filter, { influencer: { hasContactDetails: [{ contactType: 'email', filterAction: 'must' }] } });
  });

  it('sends no follower filter for a floor of 0, and leaves hasAudienceData to the API default', () => {
    assert.equal(followersFrom('0+'), undefined);
    assert.ok(!('hasAudienceData' in searchBody(search, 0).filter.influencer));
  });

  it('describes the search in one line', () => {
    assert.equal(
      describeBrief({ platforms: ['instagram', 'youtube'], location: 'United States', followers: { min: 10000, max: 50000 }, lastPosted: 60 }),
      'instagram, youtube: creators who list an email, in United States, 10,000 to 50,000 followers, last post within 60 days',
    );
  });
});

describe('options', () => {
  it('reads a follower range and a floor, and refuses a value the API would round', () => {
    assert.deepEqual(followersFrom('10000-100000'), { min: 10000, max: 100000 });
    assert.deepEqual(followersFrom('10,000+'), { min: 10000 });
    assert.throws(() => followersFrom('12000-20000'), /12000 is not a value the API keeps: use 10000 or 15000/);
    assert.throws(() => followersFrom('1500+'), /use 1000 or 2000/);
    assert.throws(() => followersFrom('20000-10000'), /ends above its start/);
    assert.throws(() => followersFrom('lots'), /takes a range/);
  });

  it('refuses a follower value too large to send as a whole number', () => {
    assert.throws(() => followersFrom('99999999999999999999+'), /--followers takes values up to 9,007,199,254,740,991/);
    assert.throws(() => followersFrom('10000-99999999999999999999'), /up to 9,007,199,254,740,991/);
  });

  it('takes a last post of 30 days or more, in whole days', () => {
    assert.equal(lastPostedFrom('30'), 30);
    assert.equal(lastPostedFrom(' 90 '), 90);
    for (const text of ['29', '0', '45.5', '1e3', '']) {
      assert.throws(() => lastPostedFrom(text), /30 or more/);
    }
  });
});
