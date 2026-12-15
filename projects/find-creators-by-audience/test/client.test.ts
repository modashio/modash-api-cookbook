import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { searchBody } from '../src/audience.js';
import { liveTransport, MAX_RETRY_AFTER_MS, ModashClient, type ModashRequest, type ModashResponse, retryAfterMs, type Transport } from '../src/modash/client.js';
import { classify, stopsTheRun as verdictStopsTheRun } from '../src/error-kind.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from '../src/modash/errors.js';
import { loadFixtures, mockTransport } from '../src/modash/mock.js';
import { modashReads } from '../src/modash/reads.js';
import { reportResponseSchema, searchResponseSchema, searchRowSchema } from '../src/modash/responses.js';
import { round2 } from '../src/numbers.js';

const stopsTheRun = (error: unknown): boolean => {
  const verdict = classify(error);
  return verdict !== undefined && verdictStopsTheRun(verdict);
};

/** The rows of a search answer, each read the way the tool reads it. */
const rowsOf = (body: unknown) => searchResponseSchema.parse(body).lookalikes.map((row) => searchRowSchema.parse(row));

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ userId: String(i + 1), profile: { username: `example_${i + 1}` } }));
const page = (n: number): ModashResponse => ({ status: 200, body: { error: false, total: n, lookalikes: rows(n), directs: [] } });
const report: ModashResponse = { status: 200, body: { error: false, profile: { userId: '1', audience: {} } } };
const locations: ModashResponse = { status: 200, body: { error: false, locations: [{ id: 1001, name: 'United States', title: 'United States' }] } };

/** A transport that gives the queued answers in order; an Error in the queue is thrown as no answer. */
function queued(...answers: (ModashResponse | Error)[]) {
  const requests: ModashRequest[] = [];
  const transport: Transport = async (request) => {
    const answer = answers[requests.length];
    requests.push(request);
    if (answer === undefined) {
      throw new Error('the test queued too few answers');
    }
    if (answer instanceof Error) {
      throw answer instanceof NoAnswerError ? answer : new NoAnswerError(request.path, answer);
    }
    return answer;
  };
  return { transport, sent: () => requests.length, requests };
}

const client = (transport: Transport, budget = 10) => new ModashClient(transport, { budget, spacingMs: 0, retryDelayMs: 0 });
const body = searchBody({ platform: 'instagram', locations: [], gender: { id: 'FEMALE', share: 0.6 }, age: undefined, credibility: undefined, sortBy: 'gender' }, 0);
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

  it('charges 1 credit for a report and nothing for a locations lookup', async () => {
    const c = client(queued(locations, report).transport);
    assert.deepEqual(await modashReads(c).findLocations('instagram', 'united'), { locations: [{ id: 1001, name: 'United States', title: 'United States' }], cutOff: false, unreadable: 0 });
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

  it('lets through an error the transport throws that is not a NoAnswerError, because that one is a bug', async () => {
    const transport: Transport = async () => {
      throw new TypeError('a bug in the transport');
    };
    const c = client(transport);
    await assert.rejects(search(c), TypeError);
    await assert.rejects(c.accountCredits(), TypeError);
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

  it('gives the hold back when the API refuses the call', async () => {
    const c = client(queued({ status: 400, body: { error: true, code: 'not_enough_credits', message: 'Not enough credits' } }).transport);
    await assert.rejects(search(c), (error: unknown) => error instanceof ModashApiError && classify(error).action === 'fix-first');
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
    assert.ok(stopsTheRun(new ModashApiError('instagram/search', 400, 'not_enough_credits', '')));
    assert.ok(stopsTheRun(new ModashApiError('instagram/search', 400, 'feature_not_available', '')));
    assert.ok(stopsTheRun(new ModashApiError('instagram/search', 200, 'unexpected_response', '')));
    assert.ok(stopsTheRun(new CreditBudgetExceededError(1, 1)));
    assert.ok(!stopsTheRun(new ModashApiError('instagram/search', 500, undefined, '')));
    assert.ok(!stopsTheRun(timedOut()));
  });

  it('reads a search result with no match, as the reference lists for YouTube, and one with missing audience lists', () => {
    const body = {
      total: 2,
      lookalikes: [
        { userId: 7, profile: { username: 'example_one', followers: 1000 } },
        { userId: '8', match: { audience: { genders: [{ code: 'FEMALE', weight: 0.7 }], geo: { countries: [{ id: 1001, name: 'United States', weight: 0.4 }] } } } },
      ],
      directs: [],
    };
    const [first, second] = rowsOf(body);
    assert.equal(first?.userId, '7');
    assert.equal(first?.match, undefined);
    assert.deepEqual(second?.match?.audience?.ages, []);
    assert.equal(second?.match?.audience?.geo?.countries[0]?.id, '1001');
    assert.deepEqual(searchResponseSchema.parse(body).directs, []);
  });

  it('keeps only the fields it reads from a report, so the copy on disk holds no contact details', () => {
    const parsed = reportResponseSchema.parse({
      profile: {
        userId: '1',
        contacts: [{ type: 'email', value: 'someone@example.com' }],
        profile: { username: 'example_one', fullname: 'Example One', picture: 'https://example.com/p.png', followers: 1000 },
        audience: { genders: [{ code: 'FEMALE', weight: 0.7 }], notableUsers: [{ username: 'example_two' }] },
      },
    });
    assert.deepEqual(parsed.profile, {
      audience: { genders: [{ code: 'FEMALE', weight: 0.7 }], ages: [], geoCountries: [], geoStates: [], geoSubdivisions: [], geoCities: [] },
    });
  });

  it('refuses a 200 that is not a page of results, so it is not read as a search that matched nobody', async () => {
    const notPages = [
      [],
      { total: 0, directs: rows(1), lookalikes: [] },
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

  it('drops a share that is not between 0 and 1, and keeps the rest of the result and the report', () => {
    const withWeight = (weight: number) => ({ userId: '1', match: { audience: { genders: [{ code: 'FEMALE', weight }, { code: 'MALE', weight: 0.3 }], credibility: weight } } });
    assert.deepEqual(searchRowSchema.parse(withWeight(0.7)).match?.audience?.genders.map((g) => g.code), ['FEMALE', 'MALE']);
    for (const weight of [70, -0.2, 1.01]) {
      const audience = searchRowSchema.parse(withWeight(weight)).match?.audience;
      assert.deepEqual(audience?.genders.map((g) => g.code), ['MALE']);
      assert.equal(audience?.credibility, null);
    }
    const report = reportResponseSchema.parse({ profile: { audience: { ages: [{ code: '18-24', weight: 7 }, { code: '25-34', weight: 0.2 }], geoCountries: [{ name: 'Example', weight: 2 }, 'not a place'], credibility: 85 } } });
    assert.deepEqual(report.profile.audience?.ages, [{ code: '25-34', weight: 0.2 }]);
    assert.deepEqual(report.profile.audience?.geoCountries, []);
    assert.equal(report.profile.audience?.credibility, null);
  });

  it('reads a kept report again the same way, so a report on disk is never read as broken', () => {
    const once = reportResponseSchema.parse({ profile: { audience: { genders: [{ code: 'FEMALE', weight: 0.7 }], geoSubdivisions: [{ name: 'Example Country', code: 'EX', items: [{ name: 'Example Region', weight: 0.1 }] }], credibility: 0.8 } } });
    assert.deepEqual(reportResponseSchema.parse(JSON.parse(JSON.stringify(once))), once);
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
  const women = (weight: number, over: object = {}) => ({ page: 0, sort: { field: 'audienceGender', direction: 'desc' }, filter: { audience: { gender: { id: 'FEMALE', weight }, ...over } } });
  const usernames = async (path: string, searchBody: object) => {
    const response = await mock({ method: 'POST', path, body: searchBody });
    return rowsOf(response.body).map((row) => row.profile?.username);
  };

  it('compares the exact decimal age range with the mock floor before rounding the response', async () => {
    const transport = mockTransport({
      locations: [],
      creators: [0.19999999999999998, 0.2, 0.20000000000000004].map((weight, i) => ({
        platform: 'instagram', userId: String(i), username: `creator_${i}`, followers: 1, location: 1,
        audience: { ages: { '18-24': 0.1, '25-34': weight }, genders: {}, locations: {} },
      })),
    });
    const body = { page: 0, sort: { field: 'audienceAge' }, filter: { audience: { ageRange: { min: '18', max: '34', weight: 0.3 } } } };
    const response = await transport({ method: 'POST', path: 'instagram/search', body });
    assert.deepEqual(rowsOf(response.body).map((row) => row.userId), ['2', '1']);
  });

  it('keeps the creators at or over every floor, largest sorted share first', async () => {
    assert.deepEqual(await usernames('instagram/search', women(0.65)), ['example_dancer', 'example_runner', 'example_chef']);
    assert.deepEqual(await usernames('instagram/search', women(0.65, { credibility: 0.8 })), ['example_runner', 'example_chef']);
    assert.deepEqual(await usernames('instagram/search', women(0.65, { ageRange: { min: '18', max: '34', weight: 0.6 } })), ['example_dancer', 'example_runner']);
  });

  it('reads several locations as one or the other', async () => {
    const either = [
      { id: 1002, weight: 0.5 },
      { id: 1003, weight: 0.4 },
    ];
    const sort = { field: 'audienceGeo', value: 1002, direction: 'desc' };
    assert.deepEqual(await usernames('instagram/search', { page: 0, sort, filter: { audience: { location: either } } }), ['example_traveler', 'example_chef']);
  });

  it('gives Instagram and TikTok results a match, and YouTube results none', async () => {
    const tiktok = await mock({ method: 'POST', path: 'tiktok/search', body: women(0.6) });
    assert.deepEqual(rowsOf(tiktok.body)[0]?.match?.audience?.genders, [{ code: 'FEMALE', weight: 0.7 }]);
    const youtube = await mock({ method: 'POST', path: 'youtube/search', body: women(0.6) });
    assert.equal(rowsOf(youtube.body)[0]?.match, undefined);
  });

  it('answers a report for an invented creator, and a 404 for anyone else', async () => {
    const found = await mock({ method: 'GET', path: 'instagram/profile/1000000002/report' });
    assert.equal(reportResponseSchema.parse(found.body).profile.audience?.genders[0]?.weight, 0.55);
    assert.equal((await mock({ method: 'GET', path: 'instagram/profile/42/report' })).status, 404);
  });

  it('stops on a call this project does not make', async () => {
    await assert.rejects(mock({ method: 'GET', path: 'instagram/interests' }), /no answer for "instagram\/interests"/);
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
  it('waits as long as Retry-After asks, capped at 60 seconds, and 3, 6, 9 seconds without it', async () => {
    const waits: number[] = [];
    const busy = (retryAfter?: number): ModashResponse => ({ status: 429, body: { error: true }, retryAfterMs: retryAfter });
    const { transport, sent } = queued(busy(5_000), { status: 503, body: { error: true } }, busy(MAX_RETRY_AFTER_MS), busy(), page(1));
    const c = new ModashClient(transport, { budget: 10, spacingMs: 0, sleep: async (ms) => void waits.push(ms) });
    await search(c);
    assert.equal(sent(), 5);
    assert.deepEqual(waits, [5_000, 6_000, MAX_RETRY_AFTER_MS, 12_000]);
  });

  it('reads Retry-After as seconds or as a date, and cuts a long one to 60 seconds', () => {
    const now = Date.parse('2026-01-10T09:00:00Z');
    assert.equal(retryAfterMs('7', now), 7_000);
    assert.equal(retryAfterMs('Sat, 10 Jan 2026 09:00:30 GMT', now), 30_000);
    assert.equal(retryAfterMs('3600', now), MAX_RETRY_AFTER_MS);
    assert.equal(retryAfterMs('Sat, 10 Jan 2026 08:00:00 GMT', now), 0);
    assert.equal(retryAfterMs('soon', now), undefined);
    assert.equal(retryAfterMs(null, now), undefined);
  });

  it('passes the Retry-After header of a live answer to the client', async () => {
    await withFetch(
      async () => new Response(JSON.stringify({ error: true, code: 'rate_limit' }), { status: 429, headers: { 'Retry-After': '2' } }),
      async () => {
        const answer = await liveTransport('test-token')({ method: 'GET', path: 'instagram/locations' });
        assert.equal(answer.retryAfterMs, 2_000);
      },
    );
  });

  it('starts each request at least the spacing after the one before started, retries included', async () => {
    let clock = 0;
    const waits: number[] = [];
    const slow = (ms: number, answer: ModashResponse): Transport => async () => {
      clock += ms;
      return answer;
    };
    const answers = [slow(300, page(1)), slow(2_000, page(1)), slow(100, { status: 500, body: {} }), slow(100, page(1))];
    let i = 0;
    const transport: Transport = (request) => (answers[i++] ?? slow(0, page(1)))(request);
    const c = new ModashClient(transport, {
      budget: 10,
      spacingMs: 1_100,
      retryDelayMs: 0,
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    });
    await search(c);
    await search(c);
    await search(c);
    // 1st took 300 ms, so the 2nd waits 800. The 2nd took 2 s, so the 3rd goes at once. Its retry, after a retry wait of 0,
    // waits 1,000 more, since the 3rd took 100 ms.
    assert.deepEqual(waits, [800, 0, 1_000]);
  });

  it('does not wait before the first request', async () => {
    const waits: number[] = [];
    const c = new ModashClient(queued(page(1)).transport, { budget: 10, sleep: async (ms) => void waits.push(ms) });
    await search(c);
    assert.deepEqual(waits, []);
  });
});

describe('the account balance', () => {
  const info = (credits: unknown): ModashResponse => ({ status: 200, body: { error: false, user: {}, billing: { credits, rawRequests: 0 }, rateLimits: { discoveryRatelimit: 10, rawRatelimit: 10 } } });

  it('reads billing.credits from GET /user/info, free and outside the budget', async () => {
    const { transport, requests } = queued(page(15), info(500.5));
    const c = client(transport, 0.15);
    await search(c);
    assert.equal(await c.accountCredits(), 500.5);
    assert.equal(requests[1]?.path, 'user/info');
    assert.equal(requests[1]?.method, 'GET');
    assert.equal(round2(c.spent), 0.15);
  });

  it('gives undefined, and does not stop the run, when the balance cannot be read', async () => {
    assert.equal(await client(queued(info('many')).transport).accountCredits(), undefined);
    assert.equal(await client(queued({ status: 401, body: { error: true, code: 'api_token_invalid' } }).transport).accountCredits(), undefined);
  });

  it('is answered in mock mode', async () => {
    assert.equal(await client(mockTransport(loadFixtures())).accountCredits(), 1000);
  });
});

describe('Ctrl-C during retries', () => {
  it('cancels a retry during request spacing and releases the hold', async () => {
    const stop = new AbortController();
    const { transport, sent } = queued({ status: 429, body: {}, retryAfterMs: 0 }, page(1));
    const c = new ModashClient(transport, {
      budget: 1, stop: stop.signal, now: () => 0,
      sleep: async (ms) => { if (ms > 0) stop.abort(); },
    });
    await assert.rejects(search(c), /before sending/);
    assert.deepEqual([sent(), c.spent, c.unconfirmed], [1, 0, 0]);
  });

  it('retries a free lookup after a non-JSON response', async () => {
    const { transport, sent } = queued({ status: 200, body: { error: true, code: 'not_json' } }, locations);
    const list = await modashReads(client(transport)).findLocations('instagram', 'united');
    assert.equal(list.locations.length, 1);
    assert.equal(sent(), 2);
  });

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
});

describe('a search page with rows the tool cannot read', () => {
  it('leaves out each row it cannot read, counts it, and still reads the rest of the page', async () => {
    const odd = [
      null,
      { userId: {}, profile: { username: 'example_bad_id' } },
      { userId: '9', profile: { username: 'example_bad_followers', followers: '1000' } },
      { userId: '10', profile: { username: 'example_odd_city' }, match: { audience: { geo: { cities: [{ id: 5, weight: 1.0000001 }] } } } },
    ];
    const c = client(queued({ status: 200, body: { error: false, total: 6, lookalikes: [...rows(2), ...odd], directs: [] } }).transport);
    const answer = await search(c);
    assert.deepEqual(answer.rows.map((row) => row.userId), ['1', '2', '10']);
    assert.equal(answer.unreadable, 3);
    assert.equal(round2(c.spent), 0.06);
  });
});
