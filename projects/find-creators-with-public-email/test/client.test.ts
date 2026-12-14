import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { liveTransport, MAX_RETRY_AFTER_MS, ModashClient, type ModashRequest, type ModashResponse, retryAfterMs, type Transport } from '../src/modash/client.js';
import { CreditBudgetExceededError, MockDataMissingError, ModashApiError, NoAnswerError, stopsTheRun } from '../src/modash/errors.js';
import { loadFixtures, mockTransport } from '../src/modash/mock.js';
import { modashReads } from '../src/modash/reads.js';
import { reportResponseSchema, searchResponseSchema, searchRowSchema } from '../src/modash/responses.js';
import { round2 } from '../src/numbers.js';
import { searchBody } from '../src/search.js';
import { search as fakeSearch } from './fakes.js';

/** The rows of a search answer, each read the way the tool reads it. */
const rowsOf = (body: unknown) => searchResponseSchema.parse(body).lookalikes.map((row) => searchRowSchema.parse(row));

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ userId: String(i + 1), profile: { username: `example_${i + 1}` } }));
const page = (n: number): ModashResponse => ({ status: 200, body: { error: false, total: n, lookalikes: rows(n), directs: [] } });
const report: ModashResponse = { status: 200, body: { error: false, profile: { userId: '1', contacts: [] } } };
const locations: ModashResponse = { status: 200, body: { error: false, locations: [{ id: 1001, name: 'United States', title: 'United States' }] } };

/** A transport that gives the queued answers in order; an Error in the queue is thrown. */
function queued(...answers: (ModashResponse | Error)[]) {
  const requests: ModashRequest[] = [];
  const transport: Transport = async (request) => {
    const answer = answers[requests.length];
    requests.push(request);
    if (answer === undefined) {
      throw new Error('the test queued too few answers');
    }
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  return { transport, sent: () => requests.length, requests };
}

const client = (transport: Transport, budget = 10) => new ModashClient(transport, { budget, spacingMs: 0, retryDelayMs: 0 });
const body = searchBody(fakeSearch, 0);
const search = (c: ModashClient) => modashReads(c).searchPage('instagram', body);
const timedOut = () => new NoAnswerError('instagram/search', new Error('timed out'));

/** Runs `work` with `fetch` replaced, and puts the real one back. */
async function withFetch(fake: typeof fetch, work: () => Promise<void>) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    await work();
  } finally {
    globalThis.fetch = realFetch;
  }
}

describe('errors and credits', () => {
  it('charges 0.01 per search result returned, not the 0.15 it held', async () => {
    const c = client(queued(page(4)).transport);
    assert.equal((await search(c)).rows.length, 4);
    assert.equal(round2(c.spent), 0.04);
    assert.equal(round2(c.unconfirmed), 0);
  });

  it('counts results in directs and in lookalikes', async () => {
    const c = client(queued({ status: 200, body: { total: 3, directs: rows(1), lookalikes: rows(2) } }).transport);
    assert.equal((await search(c)).rows.length, 3);
    assert.equal(round2(c.spent), 0.03);
  });

  it('stops on a 403 even if its body says no_result', async () => {
    const c = client(queued({ status: 403, body: { error: true, code: 'no_result' } }).transport);
    await assert.rejects(search(c), (error: unknown) => error instanceof ModashApiError && error.status === 403 && stopsTheRun(error));
  });

  it('refuses results beyond the total, including on later pages', async () => {
    for (const page of [0, 1]) {
      const c = client(queued({ status: 200, body: { total: page * 15, directs: rows(1), lookalikes: [] } }).transport);
      await assert.rejects(modashReads(c).searchPage('instagram', searchBody(fakeSearch, page)),
        (error: unknown) => error instanceof ModashApiError && error.code === 'unexpected_response' && stopsTheRun(error));
      assert.equal(round2(c.spent), 0.01);
    }
  });

  it('rejects a different creator or null contacts before saving a report', async () => {
    for (const profile of [{ userId: '2', contacts: [{ type: 'email', value: 'other@example.com' }] }, { userId: '1', contacts: null }]) {
      const c = client(queued({ status: 200, body: { profile } }).transport);
      await assert.rejects(modashReads(c).report('instagram', '1'),
        (error: unknown) => error instanceof ModashApiError && error.code === 'unexpected_response' && stopsTheRun(error));
      assert.equal(c.unconfirmed, 1);
    }
    const c = client(queued({ status: 200, body: { profile: { userId: 1 } } }).transport);
    assert.deepEqual(await modashReads(c).report('instagram', '1'), { contacts: [], unreadableContacts: 0 });
  });

  it('charges 1 credit for a report and nothing for a locations lookup', async () => {
    const c = client(queued(locations, report).transport);
    assert.deepEqual(await modashReads(c).findLocations('instagram', 'united'), { locations: [{ id: 1001, title: 'United States' }], cutOff: false, unreadable: 0 });
    assert.equal(c.spent, 0);
    await modashReads(c).report('instagram', '1');
    assert.equal(c.spent, 1);
  });

  it('holds a full page before the call, and stops before a call the budget cannot cover', async () => {
    const { transport, sent } = queued(page(15), page(15));
    const c = client(transport, 0.2);
    await search(c);
    await assert.rejects(search(c), CreditBudgetExceededError);
    assert.equal(sent(), 1);
    assert.equal(round2(c.spent), 0.15);
  });

  it('gives the unused part of a hold back, so a short page leaves room for the next call', async () => {
    const { transport, sent } = queued(page(2), page(2));
    const c = client(transport, 0.2);
    await search(c);
    await search(c);
    assert.equal(sent(), 2);
    assert.equal(round2(c.spent), 0.04);
  });

  it('counts the hold as unconfirmed while the call is out', async () => {
    let c: ModashClient;
    const transport: Transport = async () => {
      assert.equal(round2(c.unconfirmed), 0.15);
      return page(1);
    };
    c = client(transport);
    await search(c);
    assert.equal(round2(c.unconfirmed), 0);
  });

  it('sends a call again after a 429 or a server error, then succeeds', async () => {
    const { transport, sent } = queued({ status: 429, body: {} }, { status: 503, body: {} }, page(1));
    const c = client(transport);
    await search(c);
    assert.equal(sent(), 3);
    assert.equal(round2(c.spent), 0.01);
  });

  it('gives the hold back when the API still fails after the last try', async () => {
    for (const status of [429, 500, 503]) {
      const failed = { status, body: {} };
      const { transport, sent } = queued(failed, failed, failed, failed, failed);
      const c = client(transport);
      await assert.rejects(search(c), ModashApiError);
      assert.equal(sent(), 5);
      assert.equal(c.spent, 0);
      assert.equal(c.unconfirmed, 0);
    }
  });

  it('does not ask again for a report whose audience is not ready, and does not charge for it', async () => {
    const { transport, sent } = queued({ status: 503, body: { error: true, code: 'retry_later', message: 'Retry later' } }, report);
    const c = client(transport);
    await assert.rejects(modashReads(c).report('instagram', '1'), (error: unknown) => error instanceof ModashApiError && error.code === 'retry_later' && !stopsTheRun(error));
    assert.equal(sent(), 1);
    assert.equal(c.spent, 0);
  });

  it('does not send a paid call again when no answer came back, and keeps its hold as unconfirmed', async () => {
    const { transport, sent } = queued(timedOut(), report);
    const c = client(transport);
    await assert.rejects(modashReads(c).report('instagram', '1'), NoAnswerError);
    assert.equal(sent(), 1);
    assert.equal(c.spent, 1);
    assert.equal(c.unconfirmed, 1);
  });

  it('sends a free call again when no answer came back', async () => {
    const { transport, sent } = queued(timedOut(), new TypeError('fetch failed'), locations);
    assert.equal((await modashReads(client(transport)).findLocations('instagram', 'united')).locations.length, 1);
    assert.equal(sent(), 3);
  });

  it('gives up on a free call that never gets an answer', async () => {
    const { transport, sent } = queued(timedOut(), timedOut(), timedOut(), timedOut(), timedOut());
    await assert.rejects(modashReads(client(transport)).findLocations('instagram', 'united'), NoAnswerError);
    assert.equal(sent(), 5);
  });

  it('stops the run on an HTTP 402, with or without a code', () => {
    assert.equal(new ModashApiError('instagram/profile/1/report', 402, undefined, 'Payment required').isFatal, true);
  });

  it('gives the hold back when the API refuses the call', async () => {
    const c = client(queued({ status: 400, body: { error: true, code: 'not_enough_credits', message: 'Not enough credits' } }).transport);
    await assert.rejects(search(c), (error: unknown) => error instanceof ModashApiError && error.isFatal);
    assert.equal(c.spent, 0);
    assert.equal(c.unconfirmed, 0);
  });

  it('keeps the hold as unconfirmed for a 200 that carries an error', async () => {
    const c = client(queued({ status: 200, body: { error: true, code: 'example_error' } }).transport);
    await assert.rejects(search(c), ModashApiError);
    assert.equal(round2(c.spent), 0.15);
    assert.equal(round2(c.unconfirmed), 0.15);
  });

  it('stops the run on a refused token, an empty balance, a plan without the endpoint, a spent budget, or an answer it cannot read', () => {
    assert.ok(stopsTheRun(new ModashApiError('instagram/search', 401, undefined, '')));
    assert.ok(stopsTheRun(new ModashApiError('instagram/search', 403, undefined, '')));
    assert.ok(!stopsTheRun(new ModashApiError('instagram/profile/1/report', 403, 'private_account', '')));
    assert.ok(stopsTheRun(new ModashApiError('instagram/search', 400, 'not_enough_credits', '')));
    assert.ok(stopsTheRun(new ModashApiError('instagram/search', 400, 'feature_not_available', '')));
    assert.ok(stopsTheRun(new ModashApiError('instagram/search', 200, 'unexpected_response', '')));
    assert.ok(stopsTheRun(new CreditBudgetExceededError(1, 1)));
    assert.ok(!stopsTheRun(new ModashApiError('instagram/search', 500, undefined, '')));
    assert.ok(!stopsTheRun(timedOut()));
  });

  it('keeps only the email contacts of a report, so the copy on disk holds nothing else, and refuses a report with no userId', () => {
    const parsed = reportResponseSchema('1').parse({
      profile: {
        userId: '1',
        contacts: [{ type: 'email', value: 'someone@example.com' }, { type: 'tiktok', value: 'https://www.tiktok.com/@example_one' }, { type: 'email' }, null],
        profile: { username: 'example_one', fullname: 'Example One', followers: 1000 },
        audience: { genders: [{ code: 'FEMALE', weight: 0.7 }] },
      },
    });
    assert.deepEqual(parsed.profile, { contacts: [{ type: 'email', value: 'someone@example.com' }], unreadableContacts: 2 });
    assert.deepEqual(reportResponseSchema('1').parse({ profile: { userId: '1' } }).profile, { contacts: [], unreadableContacts: 0 });
    assert.equal(reportResponseSchema('1').safeParse({ profile: {} }).success, false);
  });
  it('refuses a locations answer with no list of places, so a place is not reported missing', async () => {
    const c = client(queued({ status: 200, body: { error: false, total: 5 } }).transport);
    await assert.rejects(modashReads(c).findLocations('instagram', 'united'), (error: unknown) => error instanceof ModashApiError && error.code === 'unexpected_response' && stopsTheRun(error));
  });

  it('refuses a 200 that is not a page of results, so it is not read as a search that matched nobody', async () => {
    const notPages = [
      {},
      { code: 'not_enough_credits', message: 'no credits' },
      { error: false, total: null, lookalikes: [], directs: [] },
      { error: false, total: '3', lookalikes: [], directs: [] },
      { error: false, total: -1, lookalikes: [], directs: [] },
      { error: false, total: 2.5, lookalikes: [], directs: [] },
    ];
    for (const body of notPages) {
      const c = client(queued({ status: 200, body }).transport);
      await assert.rejects(search(c), (error: unknown) => error instanceof ModashApiError && error.code === 'unexpected_response' && stopsTheRun(error));
      assert.equal(round2(c.unconfirmed), 0.15);
    }
  });

  it('counts a page of more than 15 results in full, and stops the run on it', async () => {
    const c = client(queued({ status: 200, body: { error: false, total: 25, directs: rows(10), lookalikes: rows(15) } }).transport);
    await assert.rejects(search(c), /25 results on one page, more than the 15 a page holds/);
    assert.equal(round2(c.spent), 0.25);
    assert.equal(c.unconfirmed, 0);
  });

  it('sends the token, the method and the body to the URL of the call', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    await withFetch(
      async (url, init) => {
        seen.push({ url: String(url), init });
        return new Response(JSON.stringify({ error: false, locations: [], lookalikes: [], directs: [], total: 0 }), { status: 200 });
      },
      async () => {
        const reads = modashReads(new ModashClient(liveTransport('test-token'), { budget: 10, spacingMs: 0 }));
        await reads.findLocations('tiktok', 'United States');
        await reads.searchPage('instagram', body);
      },
    );
    assert.equal(seen[0]?.url, 'https://api.modash.io/v1/tiktok/locations?query=United+States&limit=1000');
    assert.equal(seen[0]?.init?.method, 'GET');
    assert.equal(seen[0]?.init?.body, undefined);
    assert.deepEqual(seen[0]?.init?.headers, { Authorization: 'Bearer test-token' });
    assert.equal(seen[1]?.url, 'https://api.modash.io/v1/instagram/search');
    assert.equal(seen[1]?.init?.method, 'POST');
    assert.equal(seen[1]?.init?.body, JSON.stringify(body));
    assert.deepEqual(seen[1]?.init?.headers, { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' });
  });

  it('reports a page that is not JSON as an error on a free call, and as no answer on a paid one', async () => {
    await withFetch(
      async () => new Response('<html>Example gateway page</html>', { status: 200 }),
      async () => {
        const c = new ModashClient(liveTransport('test-token'), { budget: 10, spacingMs: 0, retryDelayMs: 0 });
        await assert.rejects(modashReads(c).findLocations('instagram', 'united'), /not_json/);
        await assert.rejects(search(c), NoAnswerError);
        assert.equal(round2(c.unconfirmed), 0.15);
      },
    );
  });

  it('reports a connection that drops, before or during the answer, as no answer', async () => {
    const dropsMidBody = new Response(new ReadableStream({ start: (controller) => controller.error(new TypeError('terminated')) }));
    for (const fake of [async () => Promise.reject(new TypeError('fetch failed')), async () => dropsMidBody]) {
      await withFetch(fake, async () => {
        await assert.rejects(liveTransport('test-token')({ method: 'GET', path: 'instagram/locations' }), NoAnswerError);
      });
    }
  });
});

describe('mock mode', () => {
  const mock = mockTransport(loadFixtures());
  const usernames = async (path: string, influencer: object) => {
    const response = await mock({ method: 'POST', path, body: { page: 0, sort: { field: 'followers', direction: 'desc' }, filter: { influencer } } });
    return rowsOf(response.body).map((row) => row.profile?.username);
  };
  const email = [{ contactType: 'email', filterAction: 'must' }];

  it('keeps the creators who pass every filter, most followers first', async () => {
    assert.deepEqual(await usernames('instagram/search', { location: [1001], lastposted: 30, hasContactDetails: email }), ['example_baker', 'example_runner', 'example_chef', 'example_painter']);
    assert.deepEqual(await usernames('instagram/search', { followers: { min: 60000, max: 150000 }, hasContactDetails: email }), ['example_chef', 'example_painter', 'example_traveler']);
    assert.ok((await usernames('instagram/search', {})).includes('example_knitter'));
  });

  it('answers a report with the creator\'s contacts, and stops on a report for anyone else as a fixture bug', async () => {
    const found = await mock({ method: 'GET', path: 'tiktok/profile/2000000001/report' });
    assert.deepEqual(reportResponseSchema('2000000001').parse(found.body).profile.contacts, [{ type: 'email', value: ' Baker@Example.com ' }]);
    await assert.rejects(mock({ method: 'GET', path: 'instagram/profile/42/report' }), (error: unknown) => error instanceof MockDataMissingError && /instagram\/profile\/42\/report/.test(error.message));
  });

  it('answers a locations lookup with the id, name and title of each place', async () => {
    const found = await mock({ method: 'GET', path: 'instagram/locations', query: { query: 'united', limit: '1000' } });
    assert.deepEqual(found.body, {
      error: false,
      locations: [
        { id: 1001, name: 'United States', title: 'United States' },
        { id: 1002, name: 'United Kingdom', title: 'United Kingdom' },
        { id: 2001, name: 'Example City', title: 'Example City, United States' },
      ],
      total: 3,
    });
  });

  it('answers the free balance call with an invented balance', async () => {
    const answer = await mock({ method: 'GET', path: 'user/info' });
    assert.deepEqual(answer.body, { error: false, billing: { credits: 1000 } });
  });

  it('stops on a call this project does not make', async () => {
    await assert.rejects(mock({ method: 'GET', path: 'user/limits' }), /no answer for "user\/limits"/);
  });
});

describe('answers from a gateway', () => {
  it('does not send a paid call again after a 502 or a 504, and keeps its hold as unconfirmed', async () => {
    for (const status of [502, 504]) {
      const { transport, sent } = queued({ status, body: { error: true, message: 'Bad gateway' } }, page(3));
      const c = client(transport);
      await assert.rejects(search(c), NoAnswerError);
      assert.equal(sent(), 1);
      assert.equal(round2(c.unconfirmed), 0.15);
    }
  });

  it('stops on a non-JSON 401, 402 or 403 and releases the hold', async () => {
    for (const status of [401, 402, 403]) {
      await withFetch(
        async () => new Response('<html>Refused</html>', { status }),
        async () => {
          const c = client(liveTransport('test-token'));
          await assert.rejects(modashReads(c).report('instagram', '1'),
            (error: unknown) => error instanceof ModashApiError && error.status === status && stopsTheRun(error));
          assert.equal(c.unconfirmed, 0);
          assert.equal(c.spent, 0);
        },
      );
    }
  });

  it('sends a paid call again after a 429 whose body is not JSON, and gives its hold back when it still fails', async () => {
    await withFetch(
      async () => new Response('<html>Too many requests</html>', { status: 429 }),
      async () => {
        let sent = 0;
        const counting: Transport = async (request) => {
          sent += 1;
          return liveTransport('test-token')(request);
        };
        const c = client(counting);
        await assert.rejects(modashReads(c).report('instagram', '1'), (error: unknown) => error instanceof ModashApiError && error.status === 429);
        assert.equal(sent, 5);
        assert.equal(c.spent, 0);
        assert.equal(c.unconfirmed, 0);
      },
    );
  });

  it('treats a paid call answered 500 with a page that is not JSON as one that may have run', async () => {
    await withFetch(
      async () => new Response('<html>Server error</html>', { status: 500 }),
      async () => {
        const c = client(liveTransport('test-token'));
        await assert.rejects(modashReads(c).report('instagram', '1'), NoAnswerError);
        assert.equal(c.unconfirmed, 1);
      },
    );
  });

  it('still sends a paid call again after a 500 or a 503, and a free call after a 502', async () => {
    const paid = queued({ status: 500, body: { error: true } }, { status: 503, body: { error: true } }, page(3));
    assert.equal((await search(client(paid.transport))).rows.length, 3);
    assert.equal(paid.sent(), 3);
    const free = queued({ status: 502, body: { error: true } }, locations);
    assert.equal((await modashReads(client(free.transport)).findLocations('instagram', 'united')).locations.length, 1);
    assert.equal(free.sent(), 2);
  });
});

describe('waits between requests', () => {
  /** A client whose clock the test moves, and whose waits are noted instead of slept. */
  function timed(transport: Transport, tookMs: number) {
    const clock = { now: 0 };
    const waits: number[] = [];
    const slow: Transport = async (request) => {
      clock.now += tookMs;
      return transport(request);
    };
    const c = new ModashClient(slow, { budget: 10, now: () => clock.now, wait: async (ms) => void waits.push(ms) });
    return { c, waits };
  }

  it('starts each request at least 1.1 seconds after the one before, however fast the answer came', async () => {
    const fast = timed(queued(page(1), page(1)).transport, 300);
    await search(fast.c);
    await search(fast.c);
    assert.deepEqual(fast.waits, [800, 800]);
    const slow = timed(queued(page(1)).transport, 1_500);
    await search(slow.c);
    assert.deepEqual(slow.waits, []);
  });

  it('waits as long as Retry-After asks before it sends again, and 3 then 6 seconds when there is none', async () => {
    const limited: ModashResponse = { status: 429, body: { error: true } };
    const asked = timed(queued({ ...limited, retryAfterMs: 20_000 }, page(1)).transport, 2_000);
    await search(asked.c);
    assert.deepEqual(asked.waits, [20_000]);
    const plain = timed(queued(limited, limited, page(1)).transport, 2_000);
    await search(plain.c);
    assert.deepEqual(plain.waits, [3_000, 6_000]);
  });

  it('sends a call answered 501 internal_server_error again after the same growing waits, and keeps a paid call\'s hold until it is answered', async () => {
    const outage: ModashResponse = { status: 501, body: { error: true, code: 'internal_server_error', message: 'Internal server error' } };
    const paid = timed(queued(outage, outage, page(3)).transport, 2_000);
    assert.equal((await search(paid.c)).rows.length, 3);
    assert.deepEqual(paid.waits, [3_000, 6_000]);
    assert.equal(paid.c.spent, 0.03);
    const free = timed(queued(outage, locations).transport, 2_000);
    assert.equal((await modashReads(free.c).findLocations('instagram', 'united')).locations.length, 1);
    assert.deepEqual(free.waits, [3_000]);
  });

  it('keeps the spacing before the next request when Ctrl-C has been pressed', async () => {
    const stop = new AbortController();
    stop.abort();
    const clock = { now: 0 };
    const waits: [number, AbortSignal | undefined][] = [];
    const slow: Transport = async () => {
      clock.now += 300;
      return page(1);
    };
    const c = new ModashClient(slow, { budget: 10, now: () => clock.now, stop: stop.signal, wait: async (ms, signal) => void waits.push([ms, signal]) });
    await search(c);
    assert.deepEqual(waits, [[800, undefined]]);
  });

  it('reads Retry-After as seconds or as a date, cuts it to 60 seconds, and ignores one it cannot read', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    assert.equal(retryAfterMs('7', now), 7_000);
    assert.equal(retryAfterMs('Thu, 01 Jan 2026 00:00:30 GMT', now), 30_000);
    assert.equal(retryAfterMs('3600', now), MAX_RETRY_AFTER_MS);
    assert.equal(retryAfterMs('Wed, 31 Dec 2025 23:00:00 GMT', now), 0);
    assert.equal(retryAfterMs('soon', now), undefined);
    assert.equal(retryAfterMs('1.5', now), 1_500);
    for (const odd of ['-5', '+5', '1,5', 'May 1']) {
      assert.equal(retryAfterMs(odd, now), undefined, odd);
    }
    assert.equal(retryAfterMs(null, now), undefined);
  });

  it('passes the Retry-After header of a live answer on', async () => {
    await withFetch(
      async () => new Response(JSON.stringify({ error: true }), { status: 429, headers: { 'Retry-After': '5' } }),
      async () => {
        assert.equal((await liveTransport('test-token')({ method: 'GET', path: 'user/info' })).retryAfterMs, 5_000);
      },
    );
  });
});

describe('the credit balance', () => {
  const info = (billing: unknown): ModashResponse => ({ status: 200, body: { error: false, billing } });

  it('reads billing.credits from the free account call, without counting anything', async () => {
    const { transport, requests } = queued(info({ credits: 500.5, rawRequests: 0 }));
    const c = client(transport);
    assert.equal(await c.creditBalance(), 500.5);
    assert.deepEqual(requests, [{ method: 'GET', path: 'user/info' }]);
    assert.equal(c.spent, 0);
  });

  it('throws when the free account call says the token is refused', async () => {
    const { transport } = queued({ status: 401, body: { error: true, code: 'api_token_invalid', message: 'Invalid token' } });
    await assert.rejects(client(transport).creditBalance(), (error: unknown) => error instanceof ModashApiError && error.status === 401);
  });

  it('gives undefined, and does not send again, when the call fails or the answer has no credits', async () => {
    for (const answer of [info({ rawRequests: 0 }), info(undefined), { status: 500, body: { error: true } }, new Error('timed out')]) {
      const { transport, sent } = queued(answer);
      assert.equal(await client(transport).creditBalance(), undefined);
      assert.equal(sent(), 1);
    }
  });
});

describe('Ctrl-C during retries', () => {
  it('sends no more retries once Ctrl-C is pressed, and reports the last answer', async () => {
    const stop = new AbortController();
    const requests: ModashRequest[] = [];
    const transport: Transport = async (request) => {
      requests.push(request);
      stop.abort();
      return { status: 429, body: { error: true, code: 'rate_limit', message: 'Too many requests' } };
    };
    const c = new ModashClient(transport, { budget: 10, spacingMs: 0, retryDelayMs: 60_000, stop: stop.signal });
    const started = Date.now();
    await assert.rejects(search(c), (error: unknown) => error instanceof ModashApiError && error.status === 429);
    assert.equal(requests.length, 1);
    assert.ok(Date.now() - started < 5_000);
    assert.equal(c.spent, 0);
  });

  it('cuts a retry wait short when Ctrl-C comes during it', async () => {
    const stop = new AbortController();
    const { transport, sent } = queued({ status: 429, body: { error: true } }, page(3));
    const c = new ModashClient(transport, { budget: 10, spacingMs: 0, retryDelayMs: 60_000, stop: stop.signal });
    setTimeout(() => stop.abort(), 20);
    await assert.rejects(search(c), (error: unknown) => error instanceof ModashApiError && error.status === 429);
    assert.equal(sent(), 1);
  });
});

describe('answers that are not JSON objects', () => {
  it('names the problem when the answer is null or a string, instead of a bare HTTP status', async () => {
    for (const [answer, said] of [
      [null, 'the answer is null, not a JSON object'],
      ['ok', 'the answer is a string, not a JSON object'],
    ] as const) {
      const c = client(queued({ status: 200, body: answer }).transport);
      await assert.rejects(search(c), (error: unknown) => error instanceof ModashApiError && error.code === 'unexpected_response' && error.message.includes(said));
    }
  });

  it('reads a JSON list as an answer it cannot read, on a paid call and on an error status, instead of crashing', async () => {
    const paid = client(queued({ status: 200, body: [] }).transport);
    await assert.rejects(modashReads(paid).report('instagram', '1'), (error: unknown) => error instanceof ModashApiError && error.code === 'unexpected_response' && error.message.includes('the answer is a list'));
    assert.equal(paid.unconfirmed, 1);
    const failed = client(queued({ status: 400, body: ['x'] }).transport);
    await assert.rejects(search(failed), (error: unknown) => error instanceof ModashApiError && error.status === 400);
    assert.equal(failed.spent, 0);
  });
});

describe('a search page with rows the tool cannot read', () => {
  it('leaves out each row it cannot read, counts it, and still reads the rest of the page', async () => {
    const odd = [
      null,
      { userId: {}, profile: { username: 'example_bad_id' } },
      { userId: '9', profile: { username: 'example_bad_followers', followers: '1000' } },
      { userId: '10', profile: { username: 'example_ten', url: 'https://www.instagram.com/example_ten/' } },
    ];
    const c = client(queued({ status: 200, body: { error: false, total: 6, lookalikes: [...rows(2), ...odd], directs: [] } }).transport);
    const answer = await search(c);
    assert.deepEqual(answer.rows.map((row) => row.userId), ['1', '2', '10']);
    assert.equal(answer.unreadable, 3);
    assert.equal(round2(c.spent), 0.06);
  });
});
