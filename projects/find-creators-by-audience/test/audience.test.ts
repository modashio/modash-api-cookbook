import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ageFrom, audienceFilter, credibilityFrom, describeBrief, genderFrom, locationFrom, type ResolvedBrief, searchBody, shareFrom, sortFor } from '../src/audience.js';
import { resultsFileFor } from '../src/search-file.js';

const brief = (over: Partial<ResolvedBrief> = {}): ResolvedBrief => ({
  platform: 'instagram',
  locations: [{ title: 'United States', name: 'United States', id: 1001, share: 0.25 }],
  gender: { id: 'FEMALE', share: 0.6 },
  age: { groups: ['18-24', '25-34'], label: '18-34', share: 0.3 },
  credibility: 0.75,
  sortBy: 'location',
  ...over,
});

describe('shares typed as percentages', () => {
  it('reads a percentage, with or without the sign, into a share from 0 to 1', () => {
    assert.equal(shareFrom('60'), 0.6);
    assert.equal(shareFrom('60%'), 0.6);
    assert.equal(shareFrom('12.5'), 0.125);
    assert.equal(shareFrom('33.3'), 0.333);
    assert.equal(shareFrom('100'), 1);
    const precise = brief({ age: ageFrom('18-34=30.004') });
    assert.equal(searchBody(precise, 0).filter.audience.ageRange?.weight, 0.30004);
    assert.match(describeBrief(precise), /30\.004% aged/);
  });

  it('keeps distinct long decimal percentages in requests, descriptions and output names', () => {
    const above = brief({ age: ageFrom('18-34=30.0000000000000017%') });
    assert.equal(searchBody(above, 0).filter.audience.ageRange?.weight, 0.30000000000000004);
    assert.match(describeBrief(above), /30\.000000000000004%/);
    assert.notEqual(resultsFileFor('output', above), resultsFileFor('output', brief()));
  });

  it('refuses a fraction, so 0.6 is not read as 0.6%', () => {
    for (const text of ['0.6', '0', '101', 'half', '', '-5', '6e1']) {
      assert.throws(() => shareFrom(text), /takes a share as a percentage from 1 to 100, such as 60 for 60%/);
    }
  });
});

describe('options', () => {
  it('reads a location title that holds a comma or an equals sign', () => {
    assert.deepEqual(locationFrom('Example City, United States=25'), { title: 'Example City, United States', share: 0.25 });
    assert.deepEqual(locationFrom('a=b=10'), { title: 'a=b', share: 0.1 });
  });

  it('refuses a location with no share or no title', () => {
    assert.throws(() => locationFrom('United States'), /--location takes a value and a share, such as "United States=25", got "United States"/);
    assert.throws(() => locationFrom('=25'), /--location takes a value and a share/);
    assert.throws(() => locationFrom('United States=lots'), /--location takes a share as a percentage/);
  });

  it('reads a gender in any case and refuses any other word', () => {
    assert.deepEqual(genderFrom('Female=60'), { id: 'FEMALE', share: 0.6 });
    assert.deepEqual(genderFrom('male=55%'), { id: 'MALE', share: 0.55 });
    assert.throws(() => genderFrom('women=60'), /--gender takes female or male, got "women"/);
  });

  it('reads one age group, a range of groups, and 65+', () => {
    assert.deepEqual(ageFrom('18-24=30'), { groups: ['18-24'], label: '18-24', share: 0.3 });
    assert.deepEqual(ageFrom('18-44=50'), { groups: ['18-24', '25-34', '35-44'], label: '18-44', share: 0.5 });
    assert.deepEqual(ageFrom('65+=10'), { groups: ['65-'], label: '65+', share: 0.1 });
  });

  it('refuses an age range that does not start and end on a group', () => {
    for (const text of ['18-30=20', '20-34=20', '34-18=20', '18-=20', '45+=20', '18=20', '18-24-34=20']) {
      assert.throws(() => ageFrom(text), /--age takes one of 13-17, 18-24, 25-34, 35-44, 45-64, 65\+, or a range/, text);
    }
  });

  it('reads credibility as a share', () => {
    assert.equal(credibilityFrom('75'), 0.75);
    assert.throws(() => credibilityFrom('0.75'), /--credibility takes a share as a percentage/);
  });
});

describe('the search request', () => {
  it('puts every filter inside filter.audience, each with its share as the weight', () => {
    assert.deepEqual(searchBody(brief(), 2), {
      page: 2,
      sort: { field: 'audienceGeo', value: 1001, direction: 'desc' },
      filter: {
        audience: {
          location: [{ id: 1001, weight: 0.25 }],
          gender: { id: 'FEMALE', weight: 0.6 },
          ageRange: { min: '18', max: '34', weight: 0.3 },
          credibility: 0.75,
        },
      },
    });
  });

  it('sends one age group as age, and a range as ageRange, never both', () => {
    assert.deepEqual(audienceFilter(brief({ age: ageFrom('25-34=40'), locations: [], gender: undefined, credibility: undefined })), {
      age: [{ id: '25-34', weight: 0.4 }],
    });
    assert.deepEqual(audienceFilter(brief({ age: ageFrom('65+=10'), locations: [], gender: undefined, credibility: undefined })), {
      age: [{ id: '65-', weight: 0.1 }],
    });
    assert.deepEqual(Object.keys(audienceFilter(brief({ age: ageFrom('13-64=90') }))).sort(), ['ageRange', 'credibility', 'gender', 'location']);
  });

  it('leaves out a filter that was not asked for', () => {
    assert.deepEqual(audienceFilter(brief({ locations: [], age: undefined, credibility: undefined })), { gender: { id: 'FEMALE', weight: 0.6 } });
  });

  it('sorts by one audience share, and gives the id of the first location when that share is a location', () => {
    const two = [
      { title: 'Germany', name: 'Germany', id: 1003, share: 0.3 },
      { title: 'Brazil', name: 'Brazil', id: 1004, share: 0.2 },
    ];
    assert.deepEqual(sortFor(brief({ locations: two })), { field: 'audienceGeo', value: 1003, direction: 'desc' });
    assert.deepEqual(sortFor(brief({ sortBy: 'gender' })), { field: 'audienceGender', direction: 'desc' });
    assert.deepEqual(sortFor(brief({ sortBy: 'age' })), { field: 'audienceAge', direction: 'desc' });
  });

  it('describes the search in one line, with several locations as a choice', () => {
    const two = [
      { title: 'Germany', name: 'Germany', id: 1003, share: 0.3 },
      { title: 'Brazil', name: 'Brazil', id: 1004, share: 0.2 },
    ];
    assert.equal(
      describeBrief(brief({ locations: two, sortBy: 'age' })),
      'instagram, audience at least 30% in Germany or 20% in Brazil, 60% female, 30% aged 18-34, 75% credibility; sorted by the share aged 18-34',
    );
  });
});
