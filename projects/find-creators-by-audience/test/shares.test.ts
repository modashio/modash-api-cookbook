import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ResolvedBrief } from '../src/audience.js';
import type { MatchedAudience, ReportAudience } from '../src/modash/responses.js';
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
  it('distinguishes a share just below the floor from an exact decimal sum at the floor', () => {
    const ageOnly = { ...brief, gender: undefined, locations: [], credibility: undefined };
    const single: ResolvedBrief = { ...ageOnly, age: { groups: ['18-24'], label: '18-24', share: 0.3 } };
    const shares = known(reportShares(single, { ...thinAudience, ages: [{ code: '18-24', weight: 0.2999999999999999 }] }));
    assert.equal(shares.age, 0.2999999999999999);
    assert.deepEqual(reviewOf(single, shares), ['the report puts the share aged 18-24 at 29.99999999999999%, under the 30% asked']);
    const range = (weight: number) => known(reportShares(ageOnly, {
      ...thinAudience, ages: [{ code: '18-24', weight: 0.1 }, { code: '25-34', weight }],
    }));
    assert.equal(range(0.2).age, 0.3);
    assert.deepEqual(reviewOf(ageOnly, range(0.2)), []);
    assert.equal(range(0.1999999999999999).age, 0.2999999999999999);
    assert.equal(reviewOf(ageOnly, range(0.1999999999999999)).length, 1);
    assert.equal(range(1e-7).age, 0.1000001);
    const justBelow = range(0.19999999999999998);
    assert.equal(justBelow.age, 0.3);
    assert.deepEqual(reviewOf(ageOnly, justBelow), ['the report puts the share aged 18-34 at 29.999999999999998%, under the 30% asked']);
    assert.equal(justBelow.ageExact, '0.29999999999999998');
    const justAbove = known(reportShares(ageOnly, {
      ...thinAudience, ages: [{ code: '18-24', weight: 0.29 }, { code: '25-34', weight: 0.010000000000000002 }],
    }));
    assert.equal(justAbove.age, 0.3);
    assert.equal(justAbove.ageExact, '0.300000000000000002');
    assert.deepEqual(reviewOf(ageOnly, justAbove), []);
  });

  it('keeps a 29.996% age range below a 30% floor without rounding the comparison', () => {
    const ageOnly = { ...brief, gender: undefined, locations: [], credibility: undefined };
    const shares = known(reportShares(ageOnly, { ...thinAudience, ages: [{ code: '18-24', weight: 0.15998 }, { code: '25-34', weight: 0.13998 }] }));
    assert.equal(shares.age, 0.29996);
    assert.deepEqual(reviewOf(ageOnly, shares), ['the report puts the share aged 18-34 at 29.996%, under the 30% asked']);
  });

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

  const only = (title: string, name: string): ResolvedBrief => ({ ...brief, locations: [{ title, name, id: 3001, share: 0.1 }], gender: undefined, age: undefined, credibility: undefined });
  const foundIn = (kind: 'states' | 'subdivisions' | 'cities', name: string): MatchedAudience => ({
    genders: [],
    ages: [],
    geo: { countries: [], states: [], cities: [], subdivisions: [], [kind]: [{ id: '3001', name, weight: 0.2 }] },
  });
  const shareOf = (asked: ResolvedBrief, report: Partial<ReportAudience>, matched?: MatchedAudience) =>
    reportShares(asked, { ...thinAudience, ...report }, matchedShares(asked, matched))?.locations[0]?.share;
  const limburgs = [
    { name: 'Belgium', code: 'BE', items: [{ name: 'Limburg', weight: 0.02 }] },
    { name: 'Netherlands', code: 'NL', items: [{ name: 'Limburg', weight: 0.15 }] },
  ];

  it('reads a subdivision from its own country when two countries have one of that name', () => {
    for (const matched of [foundIn('subdivisions', 'Limburg'), undefined]) {
      assert.equal(shareOf(only('Limburg, Netherlands', 'Limburg'), { geoSubdivisions: limburgs }, matched), 0.15);
      assert.equal(shareOf(only('Limburg, Belgium', 'Limburg'), { geoSubdivisions: limburgs }, matched), 0.02);
    }
  });

  it('gives no figure for a subdivision the report lists only under another country, or under none', () => {
    const asked = only('Limburg, Netherlands', 'Limburg');
    for (const matched of [foundIn('subdivisions', 'Limburg'), undefined]) {
      assert.equal(shareOf(asked, { geoSubdivisions: limburgs.slice(0, 1) }, matched), null);
      assert.equal(shareOf(asked, { geoSubdivisions: [{ items: [{ name: 'Limburg', weight: 0.15 }] }] }, matched), null);
    }
    assert.deepEqual(reviewOf(asked, known(reportShares(asked, { ...thinAudience, geoSubdivisions: limburgs.slice(0, 1) }))), ['the report gives no figure for the share in Limburg, Netherlands']);
  });

  it('gives no figure for a subdivision when the title names no country, also when the report lists only one', () => {
    const asked = only('Limburg', 'Limburg');
    for (const groups of [limburgs, limburgs.slice(1), [{ items: [{ name: 'Limburg', weight: 0.15 }] }]]) {
      assert.equal(shareOf(asked, { geoSubdivisions: groups }, foundIn('subdivisions', 'Limburg')), null);
    }
  });

  it('reads a subdivision listed by its whole title, but never from a group of another country', () => {
    const asked = only('Limburg, Netherlands', 'Limburg');
    const items = [{ name: 'Limburg, Netherlands', weight: 0.15 }];
    for (const matched of [foundIn('subdivisions', 'Limburg'), undefined]) {
      assert.equal(shareOf(asked, { geoSubdivisions: [{ name: 'Netherlands', code: 'NL', items }] }, matched), 0.15);
      assert.equal(shareOf(asked, { geoSubdivisions: [{ items }] }, matched), 0.15);
      assert.equal(shareOf(asked, { geoSubdivisions: [{ name: 'Belgium', code: 'BE', items }] }, matched), null);
      assert.equal(shareOf(asked, { geoSubdivisions: [{ code: 'BE', items }] }, matched), null);
    }
  });

  it('requires full titles when two qualified places share a short name', () => {
    const locations = ['Northland', 'Southland'].map((country, i) => ({
      name: 'Example Town', title: `Example Town, ${country}`, id: 3001 + i, share: 0.5,
    }));
    const asked = { ...only('', ''), locations };
    const matched = matchedShares(asked, foundIn('cities', 'Example Town'));
    const ambiguous = { name: 'Example Town', weight: 0.8 };
    const report = known(reportShares(asked, { ...thinAudience, geoCities: [ambiguous] }, matched));
    assert.deepEqual(report.locations.map((location) => location.share), [null, null]);
    assert.equal(reviewOf(asked, report).length, 2);
    const qualified = locations.map(({ title }, i) => ({ name: title, weight: i === 0 ? 0.6 : 0.1 }));
    const clear = known(reportShares(asked, { ...thinAudience, geoCities: [ambiguous, ...qualified] }, matched));
    assert.deepEqual(clear.locations.map((location) => location.share), [0.6, 0.1]);
    assert.deepEqual(reviewOf(asked, clear), []);
    const bare = { ...asked, locations: locations.map((where, i) => i ? where : { ...where, title: where.name }) };
    const cities = matchedShares(bare, {
      genders: [], ages: [], geo: { countries: [], states: [], subdivisions: [], cities: locations.map(({ id, name }) => ({ id: String(id), name, weight: 0.5 })) },
    });
    const unclear = known(reportShares(bare, { ...thinAudience, geoCities: [ambiguous] }, cities));
    assert.deepEqual(unclear.locations.map((location) => location.share), [null, null]);
    const noNames = { ...bare, locations: bare.locations.map((where) => ({ ...where, name: where.title })) };
    const fallback = known(reportShares(noNames, { ...thinAudience, geoCities: [ambiguous] }, cities));
    assert.deepEqual(fallback.locations.map((location) => location.share), [null, null]);
    assert.equal(reviewOf(noNames, fallback).length, 2);
  });

  it('gives no figure for a city or a state whose name is in the list twice', () => {
    const twice = [{ name: 'Example Town', weight: 0.3 }, { name: 'Example Town', weight: 0.01 }];
    const asked = only('Example Town, United States', 'Example Town');
    assert.equal(shareOf(asked, { geoCities: twice }, foundIn('cities', 'Example Town')), null);
    assert.equal(shareOf(asked, { geoStates: twice }, foundIn('states', 'Example Town')), null);
    assert.equal(shareOf(asked, { geoCities: twice }), null);
  });

  it('with no kind of place, gives no figure when a state and a city have the name, and never reads a country as a state', () => {
    assert.equal(shareOf(only('New York, United States', 'New York'), { geoStates: [{ name: 'New York', weight: 0.2 }], geoCities: [{ name: 'New York', weight: 0.1 }] }), null);
    assert.equal(shareOf(only('Georgia', 'Georgia'), { geoStates: [{ name: 'Georgia', weight: 0.3 }] }), null);
  });
});
