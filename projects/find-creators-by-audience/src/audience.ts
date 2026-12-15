import { reason } from './error-message.js';
import { percent } from './numbers.js';

export const PLATFORMS = ['instagram', 'tiktok', 'youtube'] as const;
export type Platform = (typeof PLATFORMS)[number];
export const isPlatform = (value: string): value is Platform => PLATFORMS.some((platform) => platform === value);

/** The audience age groups the search filter takes, youngest first. */
export const AGE_GROUPS = ['13-17', '18-24', '25-34', '35-44', '45-64', '65-'] as const;
type AgeGroup = (typeof AGE_GROUPS)[number];

const GENDERS = { female: 'FEMALE', male: 'MALE' } as const;
type Gender = (typeof GENDERS)[keyof typeof GENDERS];

export interface LocationAsk {
  /** The location's title in the locations dictionary, as the user typed it. */
  title: string;
  /** The least share of the audience, from 0 to 1. */
  share: number;
}

/** A location as the dictionary has it. `title` is the dictionary's, which can differ from the typed one in upper and lower case. */
export interface ResolvedLocation extends LocationAsk {
  /** The dictionary's id for the location. The search filter takes this, not a name or a country code. */
  id: number;
  /** The place's own name, without its region or country. A report lists places by name. */
  name: string;
}

interface GenderAsk {
  id: Gender;
  share: number;
}

interface AgeAsk {
  /** One group, or neighbouring groups that make a range. */
  groups: AgeGroup[];
  /** The groups as one range: "18-34", or "65+". */
  label: string;
  share: number;
}

export const SORTS = ['location', 'gender', 'age'] as const;
export type SortBy = (typeof SORTS)[number];
export const isSort = (value: string): value is SortBy => SORTS.some((sort) => sort === value);

/** What the user asked for. Each filter is a floor on one share of the audience. */
export interface Brief<L extends LocationAsk = LocationAsk> {
  platform: Platform;
  locations: L[];
  gender: GenderAsk | undefined;
  age: AgeAsk | undefined;
  /** Instagram only: the least audience credibility, from 0 to 1. */
  credibility: number | undefined;
  sortBy: SortBy;
}
export type ResolvedBrief = Brief<ResolvedLocation>;

/** Reads a share typed as a percentage, "60" or "60%", into a number from 0 to 1. */
export function shareFrom(text: string): number {
  const match = /^(\d+(?:\.\d+)?)%?$/.exec(text.trim());
  const typed = match ? Number(match[1]) : Number.NaN;
  if (!match || !(typed >= 1 && typed <= 100)) {
    throw new Error(`takes a share as a percentage from 1 to 100, such as 60 for 60%, got "${text}"`);
  }
  return Number(`${match[1]}e-2`);
}

/** Splits "value=share" at the last "=", so a value may hold one. */
function valueAndShare(text: string, option: string, example: string): { value: string; share: number } {
  const at = text.lastIndexOf('=');
  const value = at < 0 ? '' : text.slice(0, at).trim();
  if (value === '') {
    throw new Error(`--${option} takes a value and a share, such as ${example}, got "${text}"`);
  }
  try {
    return { value, share: shareFrom(text.slice(at + 1)) };
  } catch (error) {
    throw new Error(`--${option} ${reason(error)}`);
  }
}

export function locationFrom(text: string): LocationAsk {
  const { value, share } = valueAndShare(text, 'location', '"United States=25"');
  return { title: value, share };
}

export function genderFrom(text: string): GenderAsk {
  const { value, share } = valueAndShare(text, 'gender', 'female=60');
  const id = Object.entries(GENDERS).find(([name]) => name === value.toLowerCase())?.[1];
  if (id === undefined) {
    throw new Error(`--gender takes female or male, got "${value}"`);
  }
  return { id, share };
}

const AGE_HELP = `--age takes one of ${AGE_GROUPS.slice(0, -1).join(', ')}, 65+, or a range that starts and ends on those groups, such as 18-34`;

/** Reads "18-24=30", "18-34=30" or "65+=10". A range must start where one group starts and end where another ends. */
export function ageFrom(text: string): AgeAsk {
  const { value, share } = valueAndShare(text, 'age', '18-34=30');
  if (value === '65+' || value === '65-') {
    return { groups: ['65-'], label: '65+', share };
  }
  const [from, to, ...more] = value.split('-');
  const first = AGE_GROUPS.findIndex((group) => group.split('-')[0] === from);
  const last = AGE_GROUPS.findIndex((group) => group.split('-')[1] === to);
  if (more.length > 0 || !to || first < 0 || last < first) {
    throw new Error(`${AGE_HELP}, got "${value}"`);
  }
  return { groups: AGE_GROUPS.slice(first, last + 1), label: value, share };
}

export function credibilityFrom(text: string): number {
  try {
    return shareFrom(text);
  } catch (error) {
    throw new Error(`--credibility ${reason(error)}`);
  }
}

interface Weighted<T> {
  id: T;
  weight: number;
}

/** The body of a search request, as far as this project fills it. */
export interface SearchBody {
  page: number;
  sort: { field: 'audienceGeo' | 'audienceGender' | 'audienceAge'; value?: number; direction: 'desc' };
  filter: {
    audience: {
      location?: Weighted<number>[];
      gender?: Weighted<Gender>;
      age?: Weighted<AgeGroup>[];
      ageRange?: { min: string; max: string; weight: number };
      credibility?: number;
    };
  };
}

/** The audience filters of the search. Separate filters must all match; several locations are "this one or that one". */
export function audienceFilter({ locations, gender, age, credibility }: ResolvedBrief): SearchBody['filter']['audience'] {
  return {
    ...(locations.length > 0 ? { location: locations.map(({ id, share }) => ({ id, weight: share })) } : {}),
    ...(gender ? { gender: { id: gender.id, weight: gender.share } } : {}),
    ...(age ? ageFilter(age) : {}),
    ...(credibility === undefined ? {} : { credibility }),
  };
}

/** One group goes in `age`. A range of groups goes in `ageRange`, which takes one share for the whole range. */
function ageFilter({ groups, share }: AgeAsk): Pick<SearchBody['filter']['audience'], 'age' | 'ageRange'> {
  const [first, ...rest] = groups;
  const last = rest.at(-1);
  if (first === undefined) {
    return {};
  }
  if (last === undefined) {
    return { age: [{ id: first, weight: share }] };
  }
  return { ageRange: { min: first.split('-')[0] ?? '', max: last.split('-')[1] ?? '', weight: share } };
}

/** The share the results are ranked by, largest first. Sorting by location needs the id of one location: the first one asked for. */
export function sortFor({ sortBy, locations }: ResolvedBrief): SearchBody['sort'] {
  if (sortBy === 'gender') {
    return { field: 'audienceGender', direction: 'desc' };
  }
  if (sortBy === 'age') {
    return { field: 'audienceAge', direction: 'desc' };
  }
  return { field: 'audienceGeo', value: locations[0]?.id, direction: 'desc' };
}

export const searchBody = (brief: ResolvedBrief, page: number): SearchBody => ({
  page,
  sort: sortFor(brief),
  filter: { audience: audienceFilter(brief) },
});

const GENDER_NAMES: Record<Gender, string> = { FEMALE: 'female', MALE: 'male' };
export const genderName = (id: Gender): string => GENDER_NAMES[id];

/** The search in one line, as it is printed and as it is stored on each result. */
export function describeBrief({ platform, locations, gender, age, credibility, sortBy }: Brief): string {
  const inLocations = locations.map(({ title, share }) => `${percent(share)} in ${title}`).join(' or ');
  const floors = [
    ...(inLocations === '' ? [] : [inLocations]),
    ...(gender ? [`${percent(gender.share)} ${genderName(gender.id)}`] : []),
    ...(age ? [`${percent(age.share)} aged ${age.label}`] : []),
    ...(credibility === undefined ? [] : [`${percent(credibility)} credibility`]),
  ];
  const sortedBy = { location: `the share in ${locations[0]?.title}`, gender: `the ${gender ? genderName(gender.id) : ''} share`, age: `the share aged ${age?.label}` }[sortBy];
  return `${platform}, audience at least ${floors.join(', ')}; sorted by ${sortedBy}`;
}
