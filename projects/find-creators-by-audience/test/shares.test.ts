import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ResolvedBrief } from '../src/audience.js';
import type { ReportAudience } from '../src/modash/responses.js';
import { matchedShares, reportShares, reviewOf, type Shares } from '../src/shares.js';

/** The shares of a report that has an audience. */
function known(shares: Shares | null): Shares {
  assert.ok(shares, 'the report has an audience');
  return shares;
}
import { audience, brief } from './fakes.js';

/** A report audience with every list empty. */
const thinAudience: ReportAudience = { genders: [], ages: [], geoCountries: [], geoStates: [], geoSubdivisions: [], geoCities: [], credibility: null };

describe('shares read from a search result and a report', () => {
  it('reads the shares a search result carries, a location by its id', () => {
    const matched = {
      genders: [{ code: 'FEMALE', weight: 0.7 }],
      ages: [],
      ageRange: { code: '18-34', weight: 0.5 },
      credibility: 0.9,
      geo: { countries: [{ id: '1001', name: 'United States', weight: 0.6 }], states: [], cities: [], subdivisions: [] },
    };
    assert.deepEqual(matchedShares(brief, matched), { locations: [{ title: 'United States', share: 0.6, code: null, kind: 'countries' }], gender: 0.7, age: 0.5, credibility: 0.9 });
  });

  it('reads one age group from ages, and a share the result does not give as null', () => {
    const oneGroup: ResolvedBrief = { ...brief, age: { groups: ['25-34'], label: '25-34', share: 0.3 } };
    const matched = { genders: [], ages: [{ code: '25-34', weight: 0.35 }], geo: null };
    assert.deepEqual(matchedShares(oneGroup, matched), { locations: [{ title: 'United States', share: null, code: null, kind: null }], gender: null, age: 0.35, credibility: null });
    assert.equal(matchedShares(brief, undefined), null);
  });

  it('adds up the age groups of a range in a report, and finds a country by its name', () => {
    assert.deepEqual(reportShares(brief, audience(0.7)), { locations: [{ title: 'United States', share: 0.4 }], gender: 0.7, age: 0.45, credibility: 0.8 });
  });

  it('asks for a check when the report has no audience, or no figure for a filter', () => {
    const thin = reportShares(brief, { genders: [], ages: [], geoCountries: [], geoStates: [], geoSubdivisions: [], geoCities: [], credibility: null });
    assert.deepEqual(reviewOf(brief, known(thin)), [
      'the report gives no figure for the share in United States',
      'the report gives no figure for the female share',
      'the report gives no figure for the share aged 18-34',
      'the report gives no figure for audience credibility',
    ]);
  });

  it('gives no figure for an age range when the report lacks one of its groups, and does not add up the rest', () => {
    const report = reportShares(brief, { ...thinAudience, genders: [{ code: 'FEMALE', weight: 0.7 }], ages: [{ code: '18-24', weight: 0.25 }], geoCountries: [{ name: 'United States', weight: 0.4 }], credibility: 0.8 });
    assert.equal(report?.age, null);
    assert.deepEqual(reviewOf(brief, known(report)), ['the report gives no figure for the share aged 18-34']);
  });

  it('accepts one location at its floor when the search asked for one of several', () => {
    const either: ResolvedBrief = { ...brief, locations: [...brief.locations, { title: 'Germany', name: 'Germany', id: 1003, share: 0.3 }] };
    const report = reportShares(either, audience(0.7));
    assert.deepEqual(reviewOf(either, known(report)), []);
    const neither = reportShares(either, { ...thinAudience, genders: [{ code: 'FEMALE', weight: 0.7 }], ages: [{ code: '18-24', weight: 0.25 }, { code: '25-34', weight: 0.2 }], geoCountries: [{ name: 'United States', weight: 0.1 }], credibility: 0.8 });
    assert.deepEqual(reviewOf(either, known(neither)), ['the report puts the share in United States at 10%, under the 25% asked', 'the report gives no figure for the share in Germany']);
  });

  it('finds a country in a report by the code the search result gave, when the names differ', () => {
    const czech: ResolvedBrief = { ...brief, locations: [{ title: 'Czech Republic', name: 'Czech Republic', id: 1005, share: 0.25 }], gender: undefined, age: undefined, credibility: undefined };
    const matched = matchedShares(czech, { genders: [], ages: [], geo: { countries: [{ id: '1005', code: 'CZ', name: 'Czech Republic', weight: 0.5 }], states: [], cities: [], subdivisions: [] } });
    const report = { ...thinAudience, geoCountries: [{ name: 'Czechia', code: 'CZ', weight: 0.45 }] };
    assert.equal(reportShares(czech, report, matched)?.locations[0]?.share, 0.45);
    assert.equal(reportShares(czech, report)?.locations[0]?.share, null);
  });

  it('does not take a country with the same name but another code', () => {
    const georgia: ResolvedBrief = { ...brief, locations: [{ title: 'Georgia, United States', name: 'Georgia', id: 2002, share: 0.2 }], gender: undefined, age: undefined, credibility: undefined };
    const matched = matchedShares(georgia, { genders: [], ages: [], geo: { countries: [], states: [{ id: '2002', code: 'US-GA', name: 'Georgia', weight: 0.3 }], cities: [], subdivisions: [] } });
    const report = { ...thinAudience, geoCountries: [{ name: 'Georgia', code: 'GE', weight: 0.01 }], geoStates: [{ name: 'Georgia', weight: 0.3 }] };
    assert.equal(reportShares(georgia, report, matched)?.locations[0]?.share, 0.3);
  });

  it('reads a US state from the states list, not the country with the same code: California is not Canada', () => {
    const california: ResolvedBrief = { ...brief, locations: [{ title: 'California, United States', name: 'California', id: 2003, share: 0.2 }], gender: undefined, age: undefined, credibility: undefined };
    const matched = matchedShares(california, { genders: [], ages: [], geo: { countries: [], states: [{ id: '2003', code: 'CA', name: 'California', weight: 0.3 }], cities: [], subdivisions: [] } });
    assert.equal(matched?.locations[0]?.kind, 'states');
    const report = { ...thinAudience, geoCountries: [{ name: 'Canada', code: 'CA', weight: 0.05 }], geoStates: [{ name: 'California', weight: 0.25 }] };
    assert.equal(reportShares(california, report, matched)?.locations[0]?.share, 0.25);
    const noState = { ...thinAudience, geoCountries: [{ name: 'Canada', code: 'CA', weight: 0.05 }] };
    assert.equal(reportShares(california, noState, matched)?.locations[0]?.share, null);
  });

  it('reads a country by its code only from the countries list, not a state with that code', () => {
    const canada: ResolvedBrief = { ...brief, locations: [{ title: 'Canada', name: 'Canada', id: 1006, share: 0.2 }], gender: undefined, age: undefined, credibility: undefined };
    const matched = matchedShares(canada, { genders: [], ages: [], geo: { countries: [{ id: '1006', code: 'CA', name: 'Canada', weight: 0.3 }], states: [], cities: [], subdivisions: [] } });
    const report = { ...thinAudience, geoCountries: [{ name: 'Canada', code: 'CA', weight: 0.3 }], geoStates: [{ name: 'California', weight: 0.25 }] };
    assert.equal(reportShares(canada, report, matched)?.locations[0]?.share, 0.3);
  });

  it('reads a subdivision from the Instagram report\'s geoSubdivisions', () => {
    const region: ResolvedBrief = { ...brief, locations: [{ title: 'Example Region, Example Country', name: 'Example Region', id: 3001, share: 0.1 }], gender: undefined, age: undefined, credibility: undefined };
    const matched = matchedShares(region, { genders: [], ages: [], geo: { countries: [], states: [], cities: [], subdivisions: [{ id: '3001', name: 'Example Region', weight: 0.2 }] } });
    assert.equal(matched?.locations[0]?.kind, 'subdivisions');
    const report = { ...thinAudience, geoSubdivisions: [{ name: 'Example Country', code: 'EX', items: [{ name: 'Example Region', weight: 0.15 }] }] };
    assert.equal(reportShares(region, report, matched)?.locations[0]?.share, 0.15);
    assert.equal(reportShares(region, report)?.locations[0]?.share, 0.15);
  });

  it('with no search result to say what kind of place it is, takes a country only by its whole title', () => {
    const georgia: ResolvedBrief = { ...brief, locations: [{ title: 'Georgia, United States', name: 'Georgia', id: 2002, share: 0.2 }], gender: undefined, age: undefined, credibility: undefined };
    const report = { ...thinAudience, geoCountries: [{ name: 'Georgia', code: 'GE', weight: 0.01 }], geoStates: [{ name: 'Georgia', weight: 0.3 }] };
    assert.equal(reportShares(georgia, report)?.locations[0]?.share, 0.3);
  });

  it('finds a city or a state in an Instagram report by its name, not its full title', () => {
    const city: ResolvedBrief = { ...brief, locations: [{ title: 'Example City, United States', name: 'Example City', id: 2001, share: 0.1 }], gender: undefined, age: undefined, credibility: undefined };
    const report = { ...thinAudience, geoCountries: [{ name: 'United States', code: 'US', weight: 0.6 }], geoCities: [{ name: 'Example City', weight: 0.12 }] };
    assert.equal(reportShares(city, report)?.locations[0]?.share, 0.12);
    assert.deepEqual(reviewOf(city, known(reportShares(city, report))), []);
  });
});

