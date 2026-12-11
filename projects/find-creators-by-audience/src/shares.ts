import { flatMap, sumBy } from 'lodash-es';

import { genderName, type ResolvedBrief, type ResolvedLocation } from './audience.js';
import type { MatchedAudience, ReportAudience, Slice } from './modash/responses.js';
import { percent, round4 } from './numbers.js';

/** The four lists a search result's `match.audience.geo` holds places in. */
export const PLACE_KINDS = ['countries', 'states', 'subdivisions', 'cities'] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];

/** One location's share. `code` and `kind` come from the search result, and say where to look in a report. */
export interface LocationShare {
  title: string;
  share: number | null;
  /** The place's code as the search result gives it, such as "US" for a country or "CA" for a state. */
  code?: string | null;
  /** The list of the search result the place was found in. A code is compared only within the same kind of place. */
  kind?: PlaceKind | null;
}

/** The audience shares behind one creator, for the filters the search asked for. A share the source does not give is null. */
export interface Shares {
  locations: LocationShare[];
  /** Null when the search had no gender filter, and so on for the others. */
  gender: number | null;
  age: number | null;
  credibility: number | null;
}

const weightOf = (slices: Slice[], isIt: (slice: Slice) => boolean): number | null => slices.find(isIt)?.weight ?? null;

/** The shares a search result carries in `match.audience`, or null when the result has none. */
export function matchedShares(brief: ResolvedBrief, matched: MatchedAudience | null | undefined): Shares | null {
  if (!matched) {
    return null;
  }
  const { geo, genders, ages, ageRange, credibility } = matched;
  const [group, ...moreGroups] = brief.age?.groups ?? [];
  return {
    locations: brief.locations.map(({ title, id }) => {
      const found = placeById(geo, id);
      return { title, share: found?.place.weight ?? null, code: found?.place.code ?? null, kind: found?.kind ?? null };
    }),
    gender: brief.gender ? weightOf(genders, (gender) => gender.code === brief.gender?.id) : null,
    age: moreGroups.length > 0 ? (ageRange?.weight ?? null) : weightOf(ages, (age) => age.code === group),
    credibility: brief.credibility === undefined ? null : (credibility ?? null),
  };
}

/** The place with this location id in a search result, and the list it was in. */
function placeById(geo: MatchedAudience['geo'], id: number): { kind: PlaceKind; place: Slice } | undefined {
  for (const kind of PLACE_KINDS) {
    const place = geo?.[kind].find((entry) => entry.id === String(id));
    if (place !== undefined) {
      return { kind, place };
    }
  }
  return undefined;
}

/**
 * The same shares read from a full report. `matched` is what the search result gave, which carries each place's code.
 * A report lists places by name and code, not by location id.
 */
export function reportShares(brief: ResolvedBrief, audience: ReportAudience | null | undefined, matched: Shares | null = null): Shares | null {
  if (!audience) {
    return null;
  }
  const { genders, ages, credibility } = audience;
  // A range is the sum of its groups. With one of them missing from the report, the sum is not the range's share.
  const groups = (brief.age?.groups ?? []).map((group) => weightOf(ages, (age) => age.code === group));
  return {
    locations: brief.locations.map((location, i) => ({ title: location.title, share: placeShare(audience, location, matched?.locations[i]) })),
    gender: brief.gender ? weightOf(genders, (gender) => gender.code === brief.gender?.id) : null,
    age: groups.length > 0 && groups.every((weight) => weight !== null) ? round4(sumBy(groups, (weight) => weight ?? 0)) : null,
    credibility: brief.credibility === undefined ? null : (credibility ?? null),
  };
}

const sameText = (a: string | null | undefined, b: string): boolean => a !== null && a !== undefined && a.toLowerCase() === b.toLowerCase();

const sameName = (name: string | null | undefined, { name: own, title }: ResolvedLocation): boolean => sameText(name, own) || sameText(name, title);

/**
 * A location's share in a report. The report has a list for each kind of place, and the tool looks only in the list
 * for the kind the search result found the location in. Only countries carry a code in a report, so a country is
 * found by its code, else by its name; a state, a subdivision or a city by its name. A US state's code, such as "CA"
 * for California, is never compared with a country's, such as "CA" for Canada.
 */
function placeShare(audience: ReportAudience, location: ResolvedLocation, matched: LocationShare | undefined): number | null {
  const { geoCountries, geoStates, geoSubdivisions, geoCities } = audience;
  const subdivisions = flatMap(geoSubdivisions, 'items');
  const byName = (place: Slice): boolean => sameName(place.name, location);
  const code = matched?.code;
  switch (matched?.kind) {
    case 'countries':
      return weightOf(geoCountries, (place) => (code && place.code ? sameText(place.code, code) : byName(place)));
    case 'states':
      return weightOf(geoStates, byName);
    case 'subdivisions':
      return weightOf(subdivisions, byName);
    case 'cities':
      return weightOf(geoCities, byName);
    default:
      // The search result did not say where the place is, as on YouTube. A country is taken only when its name is the
      // location's whole title, so "Georgia, United States" is not read as the country Georgia.
      return weightOf(geoCountries, (place) => sameText(place.name, location.title)) ?? weightOf([...geoStates, ...subdivisions, ...geoCities], byName);
  }
}

interface Floor {
  what: string;
  asked: number;
  got: number | null;
}

/** Each filter of the search beside the share the report gives for it. */
function floors(brief: ResolvedBrief, shares: Shares): Floor[] {
  return [
    ...brief.locations.map(({ title, share }, i) => ({ what: `the share in ${title}`, asked: share, got: shares.locations[i]?.share ?? null })),
    ...(brief.gender ? [{ what: `the ${genderName(brief.gender.id)} share`, asked: brief.gender.share, got: shares.gender }] : []),
    ...(brief.age ? [{ what: `the share aged ${brief.age.label}`, asked: brief.age.share, got: shares.age }] : []),
    ...(brief.credibility === undefined ? [] : [{ what: 'audience credibility', asked: brief.credibility, got: shares.credibility }]),
  ];
}

/**
 * Why a person should look at a creator before they go on a list: the report has no audience, lacks a share the
 * search asked for, or gives one under the floor. With several locations, one at its floor is enough.
 */
export function reviewOf(brief: ResolvedBrief, report: Shares | null): string[] {
  if (report === null) {
    return ['the report has no audience data'];
  }
  const all = floors(brief, report);
  const locationCount = brief.locations.length;
  const locationMet = all.slice(0, locationCount).some(isMet);
  return all
    .filter((floor, i) => !(i < locationCount && locationMet) && !isMet(floor))
    .map(({ what, asked, got }) =>
      got === null ? `the report gives no figure for ${what}` : `the report puts ${what} at ${percent(got)}, under the ${percent(asked)} asked`,
    );
}

const isMet = ({ asked, got }: Floor): boolean => got !== null && got >= asked - 1e-9;
