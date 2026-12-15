import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveLocations } from '../src/locations.js';
import { ModashClient, type ModashRequest, type Transport } from '../src/modash/client.js';
import { loadFixtures, mockTransport } from '../src/modash/mock.js';
import { type Location, type ModashReads, modashReads } from '../src/modash/reads.js';
import { fakeReads } from './fakes.js';

describe('locations', () => {
  const readsWith = (found: Location[], cutOff = false): ModashReads => ({ ...fakeReads().reads, findLocations: async () => ({ locations: found, cutOff, unreadable: 0 }) });
  /** The locations resolved, and the problems found. */
  const resolve = async (found: Location[], title = 'united states', cutOff = false) => {
    const problems: string[] = [];
    const locations = await resolveLocations(readsWith(found, cutOff), 'instagram', [{ title, share: 0.25 }], problems);
    return { locations, problems };
  };
  const place = (id: number, title: string): Location => ({ id, name: title.split(',')[0] ?? title, title });

  it('takes the id and the dictionary title of the one location whose title is the text typed, in any case', async () => {
    const found = [place(2001, 'Example City, United States'), place(1001, 'United States')];
    assert.deepEqual(await resolve(found), { locations: [{ title: 'United States', share: 0.25, id: 1001, name: 'United States' }], problems: [] });
  });

  it('does not guess from a partial match: it lists what the dictionary returned', async () => {
    const { locations, problems } = await resolve([place(2001, 'Example City, United States')], 'United');
    assert.deepEqual(locations, []);
    assert.match(problems[0] ?? '', /no location titled "United"\. It returned: "Example City, United States" \(id 2001\)\. Give --location one of these titles in full\./);
  });

  it('does not pick between two locations with the same title', async () => {
    const twins = [place(1, 'Example Town'), place(2, 'Example Town')];
    const { problems } = await resolve(twins, 'Example Town');
    assert.match(problems[0] ?? '', /has 2 locations titled "Example Town": "Example Town" \(id 1\), "Example Town" \(id 2\)\. The tool cannot tell which one you mean/);
  });

  it('says so when the dictionary returns nothing', async () => {
    const { problems } = await resolve([], 'Atlantis');
    assert.match(problems[0] ?? '', /no location titled "Atlantis"\. It returned nothing for that text\. Try npm run locations -- instagram <part of the name>\./);
  });

  it('says the list may be cut off, not that the place is missing, when the lookup returned as many as it asked for', async () => {
    const { problems } = await resolve([place(2001, 'Example City, United States')], 'United', true);
    assert.match(problems[0] ?? '', /returned 1,000 places, the most the tool asks for, and none of them is titled "United"\. The list may be cut off before it/);
    assert.doesNotMatch(problems[0] ?? '', /has no location titled/);
  });

  it('asks the lookup for 1,000 places, and leaves out and counts an entry with no id or no title', async () => {
    const requests: ModashRequest[] = [];
    const entries = [{ id: 1001, name: 'United States', title: 'United States' }, { name: 'Nowhere' }, { id: 1002, title: '' }, null];
    const transport: Transport = async (request) => {
      requests.push(request);
      return { status: 200, body: { error: false, locations: entries } };
    };
    const list = await modashReads(new ModashClient(transport, { budget: 1, spacingMs: 0 })).findLocations('instagram', 'united');
    assert.equal(requests[0]?.query?.limit, '1000');
    assert.deepEqual(list, { locations: [{ id: 1001, name: 'United States', title: 'United States' }], cutOff: false, unreadable: 3 });
  });

  it('finds a state or a city by its full title: the lookup is sent the part before the first comma', async () => {
    const requests: ModashRequest[] = [];
    const titles = ['Georgia, United States', 'Georgia', 'Georgiana, Alabama, United States'];
    const transport: Transport = async (request) => {
      requests.push(request);
      const found = request.query?.query === 'Georgia' ? titles.map((title, i) => ({ id: i + 1, name: title.split(',')[0], title })) : [];
      return { status: 200, body: { error: false, locations: found } };
    };
    const problems: string[] = [];
    const reads = modashReads(new ModashClient(transport, { budget: 1, spacingMs: 0 }));
    const asks = [{ title: 'Georgia, United States', share: 0.1 }, { title: 'Georgia', share: 0.1 }];
    const resolved = await resolveLocations(reads, 'instagram', asks, problems);
    assert.deepEqual(problems, []);
    assert.deepEqual(resolved.map(({ id, title }) => ({ id, title })), [{ id: 1, title: 'Georgia, United States' }, { id: 2, title: 'Georgia' }]);
    assert.deepEqual(requests.map((request) => request.query?.query), ['Georgia', 'Georgia']);
  });

  it('finds a city by its full title in mock mode, where the lookup returns nothing for the full title, as the API does', async () => {
    const transport = mockTransport(loadFixtures());
    const title = 'Example City, United States';
    const raw = await transport({ method: 'GET', path: 'instagram/locations', query: { query: title, limit: '1000' } });
    assert.deepEqual((raw.body as { locations: unknown[] }).locations, []);
    const problems: string[] = [];
    const resolved = await resolveLocations(modashReads(new ModashClient(transport, { budget: 1, spacingMs: 0 })), 'instagram', [{ title, share: 0.1 }], problems);
    assert.deepEqual(problems, []);
    assert.equal(resolved[0]?.id, 2001);
  });

  it('marks a lookup that returned 1,000 places as cut off', async () => {
    const entries = Array.from({ length: 1000 }, (_, i) => ({ id: i, name: `Example ${i}`, title: `Example ${i}` }));
    const transport: Transport = async () => ({ status: 200, body: { error: false, locations: entries } });
    const list = await modashReads(new ModashClient(transport, { budget: 1, spacingMs: 0 })).findLocations('instagram', 'example');
    assert.equal(list.cutOff, true);
  });
});
