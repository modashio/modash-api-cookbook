import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import * as z from 'zod';

import { MAX_RETRY_AFTER_MS, ModashClient, type ModashResponse, requestUrl, retryAfterMs, type Transport } from '../src/modash/client.js';
import { ModashApiError, NoAnswerError, RequestBudgetExceededError, stopsTheRun } from '../src/modash/errors.js';
import { feedRequest, modashFeeds, type Platform, PLATFORMS } from '../src/modash/feeds.js';

const REQUEST = feedRequest('instagram', '@example_baker');
const anything = z.looseObject({});

/** A transport that answers from a script, one entry per request, and counts what it was sent. */
function scripted(answers: (ModashResponse | Error)[]): { transport: Transport; sent: () => number } {
  let sent = 0;
  return {
    sent: () => sent,
    transport: async () => {
      const answer = answers[sent];
      sent += 1;
      if (answer === undefined) {
        throw new Error('the script ran out');
      }
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
  };
}

const client = (transport: Transport, budget = 10) => new ModashClient(transport, { budget, spacingMs: 0, retryDelayMs: 0 });
const ok: ModashResponse = { status: 200, body: { items: [] } };
const status = (code: number): ModashResponse => ({ status: code, body: { error: true, code: 'example_code', message: 'example message' } });

describe('the request a run sends', () => {
  it('puts the handle in url and the cursor in after', () => {
    assert.equal(requestUrl(feedRequest('tiktok', '@example_runner', '30')).toString(), 'https://api.modash.io/v1/raw/tiktok/user-feed?url=%40example_runner&after=30');
  });

  it('sends YouTube the channel page URL', () => {
    assert.equal(
      requestUrl(feedRequest('youtube', 'example_techreviews')).toString(),
      'https://api.modash.io/v1/raw/youtube/uploaded-videos?url=https%3A%2F%2Fwww.youtube.com%2F%40example_techreviews',
    );
  });
});

describe('counting requests', () => {
  it('counts one request per answered call', async () => {
    const { transport } = scripted([ok, ok]);
    const c = client(transport);
    await c.call(REQUEST, anything);
    await c.call(REQUEST, anything);
    assert.equal(c.sent, 2);
    assert.equal(c.unanswered, 0);
  });

  it('counts a request that fails', async () => {
    const { transport } = scripted([status(404)]);
    const c = client(transport);
    await assert.rejects(c.call(REQUEST, anything), ModashApiError);
    assert.equal(c.sent, 1);
  });

  it('stops before the request that would go over the budget', async () => {
    const script = scripted([ok, ok]);
    const c = client(script.transport, 1);
    await c.call(REQUEST, anything);
    await assert.rejects(c.call(REQUEST, anything), RequestBudgetExceededError);
    assert.equal(script.sent(), 1);
    assert.equal(c.sent, 1);
  });
});

describe('retries', () => {
  for (const code of [429, 500, 502, 503, 504]) {
    it(`sends a ${code} again and counts every attempt`, async () => {
      const script = scripted([status(code), status(code), ok]);
      const c = client(script.transport);
      await c.call(REQUEST, anything);
      assert.equal(script.sent(), 3);
      assert.equal(c.sent, 3);
    });
  }

  it('gives up after four attempts', async () => {
    const script = scripted([status(503), status(503), status(503), status(503), ok]);
    const c = client(script.transport);
    await assert.rejects(c.call(REQUEST, anything), (error: ModashApiError) => error.status === 503);
    assert.equal(script.sent(), 4);
  });

  it('stops retrying when the next attempt would go over the budget', async () => {
    const script = scripted([status(503), status(503), ok]);
    const c = client(script.transport, 2);
    await assert.rejects(c.call(REQUEST, anything), RequestBudgetExceededError);
    assert.equal(script.sent(), 2);
  });

  it('never sends a request again after no answer, and counts it', async () => {
    const script = scripted([new NoAnswerError(REQUEST.path, new Error('socket hang up')), ok]);
    const c = client(script.transport);
    await assert.rejects(c.call(REQUEST, anything), NoAnswerError);
    assert.equal(script.sent(), 1);
    assert.equal(c.sent, 1);
    assert.equal(c.unanswered, 1);
  });

  it('treats anything else a transport throws as no answer', async () => {
    const script = scripted([new TypeError('fetch failed'), ok]);
    const c = client(script.transport);
    await assert.rejects(c.call(REQUEST, anything), NoAnswerError);
    assert.equal(script.sent(), 1);
    assert.equal(c.unanswered, 1);
  });

  it('waits as long as Retry-After asks, and 3, 6, 9 seconds without it', async () => {
    const waits: number[] = [];
    const script = scripted([{ ...status(429), retryAfterMs: 1_000 }, status(503), status(429), ok]);
    const c = new ModashClient(script.transport, { budget: 10, spacingMs: 0, sleep: async (ms) => void waits.push(ms) });
    await c.call(REQUEST, anything);
    assert.deepEqual(waits, [1_000, 6_000, 9_000]);
  });

  it('starts each request at least the spacing after the one before', async () => {
    const waits: number[] = [];
    const took = [300, 1_500];
    let clock = 0;
    const transport: Transport = async () => {
      clock += took.shift()!;
      return ok;
    };
    const c = new ModashClient(transport, { budget: 10, spacingMs: 1_100, now: () => clock, sleep: async (ms) => void waits.push(ms) });
    await c.call(REQUEST, anything);
    await c.call(REQUEST, anything);
    assert.deepEqual(waits, [800]);
  });

  it('does not send a refused request again', async () => {
    const script = scripted([status(400), ok]);
    await assert.rejects(client(script.transport).call(REQUEST, anything), (error: ModashApiError) => error.isRefusal);
    assert.equal(script.sent(), 1);
  });
});

describe('answers that are errors', () => {
  it('reads the code and the message', async () => {
    const { transport } = scripted([status(404)]);
    await assert.rejects(client(transport).call(REQUEST, anything), (error: ModashApiError) => {
      assert.equal(error.code, 'example_code');
      assert.match(error.message, /HTTP 404 example_code example message/);
      return true;
    });
  });

  it('treats a 200 that says error: true as an error', async () => {
    const { transport } = scripted([{ status: 200, body: { error: true, code: 'example_code', message: 'no' } }]);
    await assert.rejects(client(transport).call(REQUEST, anything), ModashApiError);
  });

  it('treats a 200 that is not an object as an error', async () => {
    const { transport } = scripted([{ status: 200, body: null }]);
    await assert.rejects(client(transport).call(REQUEST, anything), ModashApiError);
  });

  it('reports an answer of the wrong shape, not a crash', async () => {
    const { transport } = scripted([{ status: 200, body: { items: [] } }]);
    await assert.rejects(client(transport).call(REQUEST, z.object({ needed: z.string() })), (error: ModashApiError) => error.code === 'unexpected_response');
  });

  it('stops the run on a bad token, a refused token and a plan without the endpoint', () => {
    assert.ok(stopsTheRun(new ModashApiError('p', 401, undefined, '')));
    assert.ok(stopsTheRun(new ModashApiError('p', 403, undefined, '')));
    assert.ok(stopsTheRun(new ModashApiError('p', 400, 'api_token_invalid', '')));
    assert.ok(stopsTheRun(new ModashApiError('p', 400, 'feature_not_available', '')));
    assert.ok(!stopsTheRun(new ModashApiError('p', 404, 'example_code', '')));
    assert.ok(!stopsTheRun(new NoAnswerError('p', new Error('timeout'))));
  });
});

describe('reading a feed page', () => {
  const pageOf = (body: unknown) => modashFeeds(client(scripted([{ status: 200, body }]).transport)).readPage('instagram', '@example_baker');

  it('skips an entry that is not an object or has no id, and counts it', async () => {
    const page = await pageOf({ items: [{ pk: '1', taken_at: 1768154400 }, 'text', null, { code: 'EXAMPLE' }], more_available: false });
    assert.deepEqual(page.posts.map((post) => post.postId), ['1']);
    assert.equal(page.unreadable, 3);
  });

  it('reads a count of the wrong type as missing, and keeps the post', async () => {
    const page = await pageOf({ items: [{ pk: 1, like_count: '12', comment_count: 3 }] });
    assert.deepEqual([page.posts[0]!.postId, page.posts[0]!.likes, page.posts[0]!.comments], ['1', null, 3]);
  });

  it('reads a time of 0, or one in milliseconds, as no time', async () => {
    const page = await pageOf({ items: [{ pk: '1', taken_at: 0 }, { pk: '2', taken_at: 1768154400000 }, { pk: '3', taken_at: 1768154400 }] });
    assert.deepEqual(page.posts.map((post) => post.postedAt), [null, null, '2026-01-11T18:00:00.000Z']);
  });

  it('ends the feed when more is promised with no cursor', async () => {
    assert.equal((await pageOf({ items: [{ pk: '1' }], more_available: true, end_cursor: '' })).nextCursor, null);
  });

  const notAFeed: Record<Platform, unknown[]> = {
    instagram: [{}, { items: 'oops' }, { items: null }, { more_available: false }],
    tiktok: [{}, { user_feed: null }, { user_feed: {} }, { user_feed: { items: 'oops' } }],
    youtube: [{}, { videos_list: null }, { videos_list: {} }, { videos_list: { videos: 'oops' } }],
  };
  for (const platform of PLATFORMS) {
    it(`refuses a ${platform} answer with no list of posts, so it is not read as an empty page`, async () => {
      for (const body of notAFeed[platform]) {
        const feeds = modashFeeds(client(scripted([{ status: 200, body }]).transport));
        await assert.rejects(feeds.readPage(platform, 'example_account'), (error: ModashApiError) => error.code === 'unexpected_response', JSON.stringify(body));
      }
    });
  }

  it('reads a TikTok cursor that is a number', async () => {
    const feeds = modashFeeds(client(scripted([{ status: 200, body: { user_feed: { items: [{ id: 7 }] }, hasMore: true, maxCursor: 30 } }]).transport));
    assert.equal((await feeds.readPage('tiktok', '@example_runner')).nextCursor, '30');
  });
});

describe('requestCount', () => {
  const clientAnswering = (answer: Transport) => new ModashClient(answer, { budget: 1, spacingMs: 0 });

  it('reads billing.rawRequests from GET /user/info, outside the request budget', async () => {
    const paths: string[] = [];
    const client = clientAnswering(async ({ path }) => {
      paths.push(path);
      return { status: 200, body: { error: false, billing: { rawRequests: 4500 } } };
    });
    assert.equal(await client.requestCount(), 4500);
    assert.deepEqual(paths, ['user/info']);
    assert.equal(client.sent, 0);
    assert.equal(client.left, 1);
  });

  it('is undefined for an error answer, an answer without the count, or no answer', async () => {
    const answers: Transport[] = [
      async () => ({ status: 401, body: { error: true, code: 'api_token_invalid' } }),
      async () => ({ status: 200, body: { error: false, billing: {} } }),
      async () => {
        throw new Error('socket hang up');
      },
    ];
    for (const answer of answers) {
      const client = clientAnswering(answer);
      assert.equal(await client.requestCount(), undefined);
      assert.equal(client.unanswered, 0);
    }
  });
});

describe('retryAfterMs', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');

  it('reads seconds', () => {
    assert.equal(retryAfterMs('2', now), 2_000);
  });

  it('reads an HTTP date', () => {
    assert.equal(retryAfterMs('Mon, 07 Dec 2026 10:00:05 GMT', now), 5_000);
  });

  it('waits no time for a date already past', () => {
    assert.equal(retryAfterMs('Mon, 07 Dec 2026 09:59:00 GMT', now), 0);
  });

  it('cuts a long wait to the most it allows', () => {
    assert.equal(retryAfterMs('3600', now), MAX_RETRY_AFTER_MS);
  });

  it('gives undefined for no header or one it cannot read', () => {
    assert.equal(retryAfterMs(null, now), undefined);
    assert.equal(retryAfterMs('', now), undefined);
    assert.equal(retryAfterMs('soon', now), undefined);
  });
});
