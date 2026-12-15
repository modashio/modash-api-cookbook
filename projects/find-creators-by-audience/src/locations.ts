import type { LocationAsk, Platform, ResolvedLocation } from './audience.js';
import { LOCATIONS_LIMIT, type Location, type LocationList, type ModashReads } from './modash/reads.js';
import { number } from './numbers.js';

const TITLES_SHOWN = 10;

/**
 * Turns each location the user typed into the dictionary's id, with the free locations lookup. A location the
 * dictionary does not settle adds a line to `problems`, and any problem stops the run before a paid call.
 */
export async function resolveLocations(reads: ModashReads, platform: Platform, asks: LocationAsk[], problems: string[], option = '--location', suggestions: string[] = []): Promise<ResolvedLocation[]> {
  const resolved: ResolvedLocation[] = [];
  for (const ask of asks) {
    const query = ask.title.split(',')[0]?.trim() || ask.title;
    const list = await reads.findLocations(platform, query);
    const exact = list.locations.filter((location) => sameTitle(location.title, ask.title));
    const [only, ...others] = exact;
    if (only !== undefined && others.length === 0) {
      resolved.push({ ...ask, title: only.title, id: only.id, name: only.name });
    } else {
      const part = [...query].slice(0, 4).join('').trim();
      suggestions.push(list.cutOff ? ask.title : part || query);
      problems.push(exact.length > 1 ? severalProblem(platform, ask.title, exact) : noneProblem(platform, ask.title, list, option));
    }
  }
  return resolved;
}

const sameTitle = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

const listed = (locations: Location[]): string => {
  const shown = locations.slice(0, TITLES_SHOWN).map(({ id, title }) => `"${title}" (id ${id})`);
  return locations.length > TITLES_SHOWN ? `${shown.join(', ')} and ${locations.length - TITLES_SHOWN} more` : shown.join(', ');
};

function noneProblem(platform: Platform, title: string, { locations, cutOff }: LocationList, option: string): string {
  if (cutOff) {
    // The lookup returned as many places as it asked for, so the title may be among the ones it did not return.
    return `The ${platform} locations lookup for "${title}" returned ${number(LOCATIONS_LIMIT)} places, the most the tool asks for, and none of them is titled "${title}". The list may be cut off before it. Type more of the name to narrow the list.`;
  }
  const start = `The ${platform} locations dictionary has no location titled "${title}".`;
  return locations.length === 0
    ? `${start} It returned nothing for that text. Try part of the name.`
    : `${start} It returned: ${listed(locations)}. Give ${option} one of these titles in full.`;
}

function severalProblem(platform: Platform, title: string, exact: Location[]): string {
  return `The ${platform} locations dictionary has ${exact.length} locations titled "${title}": ${listed(exact)}. The tool cannot tell which one you mean, so it does not search.`;
}
