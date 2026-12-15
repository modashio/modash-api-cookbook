import { genderName, type ResolvedBrief, type ResolvedLocation } from './audience.js';
import type { MatchedAudience, ReportAudience, Slice } from './modash/responses.js';
import { compareShares, percent, sumShares } from './numbers.js';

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
  /** Present when the numeric age field alone would lose the exact sum of the age groups. */
  ageExact?: string;
  credibility: number | null;
}

const weightOf = (slices: Slice[], isIt: (slice: Slice) => boolean): number | null => slices.find(isIt)?.weight ?? null;

const sharedShares = (brief: ResolvedBrief, { genders, credibility }: MatchedAudience | ReportAudience) => ({
  gender: brief.gender ? weightOf(genders, (gender) => gender.code === brief.gender?.id) : null,
  credibility: brief.credibility === undefined ? null : (credibility ?? null),
});

/** The shares a search result carries in `match.audience`, or null when the result has none. */
export function matchedShares(brief: ResolvedBrief, matched: MatchedAudience | null | undefined): Shares | null {
  if (!matched) {
    return null;
  }
  const { geo, ages, ageRange } = matched;
  const [group, ...moreGroups] = brief.age?.groups ?? [];
  const { gender, credibility } = sharedShares(brief, matched);
  return {
    locations: brief.locations.map(({ title, id }) => {
      const found = placeById(geo, id);
      return { title, share: found?.place.weight ?? null, code: found?.place.code ?? null, kind: found?.kind ?? null };
    }),
    gender,
    age: moreGroups.length > 0 ? (ageRange?.weight ?? null) : weightOf(ages, (age) => age.code === group),
    credibility,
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

/** A missing dictionary name falls back to the full title. Its first part can still collide with a bare name. */
export function sharesPlaceName(locations: ResolvedLocation[], location: ResolvedLocation): boolean {
  const names = (place: ResolvedLocation) => [place.name, place.title.split(',')[0] ?? place.title].map((name) => name.trim().toLowerCase());
  const own = names(location);
  return locations.some((other) => other.id !== location.id && names(other).some((name) => own.includes(name)));
}

/**
 * The same shares read from a full report. `matched` is what the search result gave, which carries each place's code.
 * A report lists places by name and code, not by location id.
 */
export function reportShares(brief: ResolvedBrief, audience: ReportAudience | null | undefined, matched: Shares | null = null): Shares | null {
  if (!audience) {
    return null;
  }
  const { ages } = audience;
  // A range is the sum of its groups. With one of them missing from the report, the sum is not the range's share.
  const groups = (brief.age?.groups ?? []).map((group) => weightOf(ages, (age) => age.code === group));
  const age = groups.length > 0 && groups.every((weight) => weight !== null) ? sumShares(groups) : null;
  const { gender, credibility } = sharedShares(brief, audience);
  return {
    locations: brief.locations.map((location, i) => {
      const sharedName = sharesPlaceName(brief.locations, location);
      return { title: location.title, share: placeShare(audience, location, matched?.locations[i], sharedName) };
    }),
    gender,
    age: age === null ? null : Number(age),
    ...(typeof age === 'string' ? { ageExact: age } : {}),
    credibility,
  };
}

const sameText = (a: string | null | undefined, b: string): boolean => a !== null && a !== undefined && a.toLowerCase() === b.toLowerCase();

const sameName = (name: string | null | undefined, { name: own, title }: ResolvedLocation): boolean => sameText(name, own) || sameText(name, title);

/** The share of the one place that matches. Two places with one name can be different places, so two matches give no figure. */
const onlyWeight = (places: Slice[]): number | null => (places.length === 1 ? (places[0]?.weight ?? null) : null);

/** A title ends with the country the place is in: "Georgia, United States". A country's own title has no such end. */
const hasParent = ({ title }: ResolvedLocation): boolean => title.includes(', ');

/**
 * The subdivisions with the location's name, in the country at the end of the location's title. A report groups them
 * by country, and two countries can each have one of that name, so a group of another country never matches. A group
 * that names no country matches only a place that carries the whole title, as that title names the country. A title
 * with no country at its end cannot say which country is meant, so it matches nothing.
 */
function subdivisionsNamed(groups: ReportAudience['geoSubdivisions'], location: ResolvedLocation): Slice[] {
  if (!hasParent(location)) {
    return [];
  }
  const title = location.title.toLowerCase();
  return groups.flatMap(({ name: country, code, items }) => {
    if (country) {
      return title.endsWith(`, ${country.toLowerCase()}`) ? items.filter((place) => sameName(place.name, location)) : [];
    }
    return code ? [] : items.filter((place) => sameText(place.name, location.title));
  });
}

/**
 * A location's share in a report. The report has a list for each kind of place, and the tool looks only in the list
 * for the kind the search result found the location in. Only countries carry a code in a report, so a country is
 * found by its code, else by its name; a state or a city by its name; a subdivision by its name and its country. A US
 * state's code, such as "CA" for California, is never compared with a country's, such as "CA" for Canada.
 */
function placeShare(audience: ReportAudience, location: ResolvedLocation, matched: LocationShare | undefined, sharedName: boolean): number | null {
  const { geoCountries, geoStates, geoSubdivisions, geoCities } = audience;
  // An unqualified city or state cannot settle two different titles in the same search.
  const byName = (place: Slice): boolean => sharedName ? hasParent(location) && sameText(place.name, location.title) : sameName(place.name, location);
  const code = matched?.code;
  switch (matched?.kind) {
    case 'countries':
      return weightOf(geoCountries, (place) => (code && place.code ? sameText(place.code, code) : sameName(place.name, location)));
    case 'states':
      return onlyWeight(geoStates.filter(byName));
    case 'subdivisions':
      return onlyWeight(subdivisionsNamed(geoSubdivisions, location));
    case 'cities':
      return onlyWeight(geoCities.filter(byName));
    default: {
      // The search result did not say where the place is, as on YouTube. A country is taken only when its name is the
      // location's whole title, so "Georgia, United States" is not read as the country Georgia. A title with no
      // country at its end is a country, so "Georgia" is not read as the state.
      const country = weightOf(geoCountries, (place) => sameText(place.name, location.title));
      return country ?? (hasParent(location) ? onlyWeight([...geoStates.filter(byName), ...subdivisionsNamed(geoSubdivisions, location), ...geoCities.filter(byName)]) : null);
    }
  }
}

interface Floor {
  what: string;
  asked: number;
  got: number | string | null;
}

/** Each filter of the search beside the share the report gives for it. */
function floors(brief: ResolvedBrief, shares: Shares): Floor[] {
  return [
    ...brief.locations.map(({ title, share }, i) => ({ what: `the share in ${title}`, asked: share, got: shares.locations[i]?.share ?? null })),
    ...(brief.gender ? [{ what: `the ${genderName(brief.gender.id)} share`, asked: brief.gender.share, got: shares.gender }] : []),
    ...(brief.age ? [{ what: `the share aged ${brief.age.label}`, asked: brief.age.share, got: shares.ageExact ?? shares.age }] : []),
    ...(brief.credibility === undefined ? [] : [{ what: 'audience credibility', asked: brief.credibility, got: shares.credibility }]),
  ];
}

/**
 * Why a person should look at a creator before they go on a list: the report lacks a share the search asked for, or
 * gives one under the floor. With several locations, one at its floor is enough.
 */
export function reviewOf(brief: ResolvedBrief, report: Shares): string[] {
  const all = floors(brief, report);
  const locationCount = brief.locations.length;
  const locationMet = all.slice(0, locationCount).some(isMet);
  return all
    .filter((floor, i) => !(i < locationCount && locationMet) && !isMet(floor))
    .map(({ what, asked, got }) =>
      got === null ? `the report gives no figure for ${what}` : `the report puts ${what} at ${percent(got)}, under the ${percent(asked)} asked`,
    );
}

const isMet = ({ asked, got }: Floor): boolean => got !== null && compareShares(got, asked) >= 0;
