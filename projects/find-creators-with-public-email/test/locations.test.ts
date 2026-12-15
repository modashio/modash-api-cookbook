import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveLocation } from '../src/locations.js';
import { ModashClient, type ModashRequest, type Transport } from '../src/modash/client.js';
import { type Location, type ModashReads, modashReads } from '../src/modash/reads.js';
import { fakeReads } from './fakes.js';

describe('locations', () => {
  const readsWith = (found: Location[], cutOff = false): ModashReads => ({ ...fakeReads().reads, findLocations: async () => ({ locations: found, cutOff, unreadable: 0 }) });
  const resolve = async (found: Location[], title = 'united states', cutOff = false) => {
    const problems: string[] = [];
    const location = await resolveLocation(readsWith(found, cutOff), 'instagram', title, problems);
    return { location, problems };
  };
  const place = (id: number, title: string): Location => ({ id, title });

  it('takes the id and the dictionary title of the one location whose title is the text typed, in any case', async () => {
    assert.deepEqual(await resolve([place(2001, 'Example City, United States'), place(1001, 'United States')]), { location: { id: 1001, title: 'United States' }, problems: [] });
  });

  it('does not guess from a partial match: it lists what the dictionary returned', async () => {
    const { location, problems } = await resolve([place(2001, 'Example City, United States')], 'United');
    assert.equal(location, undefined);
    assert.match(problems[0] ?? '', /no location titled "United"\. It returned: "Example City, United States" \(id 2001\)\. Give --location one of these titles in full\./);
  });

  it('does not pick between two locations with the same title', async () => {
    const { problems } = await resolve([place(1, 'Example Town'), place(2, 'Example Town')], 'Example Town');
    assert.match(problems[0] ?? '', /has 2 locations titled "Example Town".*The tool cannot tell which one you mean/);
  });

  it('says so when the dictionary returns nothing, and says the list may be cut off when it returned as many as it asked for', async () => {
    assert.match((await resolve([], 'Atlantis')).problems[0] ?? '', /It returned nothing for that text\. Try a shorter query:\nnpm run locations -- instagram 'Atl'/);
    const cut = (await resolve([place(2001, 'Example City, United States')], 'United', true)).problems[0] ?? '';
    assert.match(cut, /returned the most places it can, and none of them is titled "United"\. The list may be cut off before it/);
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
    assert.deepEqual(list, { locations: [{ id: 1001, title: 'United States' }], cutOff: false, unreadable: 3 });
  });
});
