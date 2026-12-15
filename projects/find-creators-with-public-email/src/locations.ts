import type { Location, LocationList, ModashReads } from './modash/reads.js';
import type { Platform } from './platforms.js';

const TITLES_SHOWN = 10;

/**
 * Turns the location the user typed into the dictionary's id, with the free locations lookup. A title the
 * dictionary does not settle adds a line to `problems`, and any problem stops the run before a paid call.
 */
export async function resolveLocation(reads: ModashReads, platform: Platform, title: string, problems: string[], mock = false): Promise<Location | undefined> {
  const list = await reads.findLocations(platform, title);
  const exact = list.locations.filter((location) => sameTitle(location.title, title));
  const [only, ...others] = exact;
  if (only !== undefined && others.length === 0) {
    return only;
  }
  problems.push(exact.length > 1 ? severalProblem(platform, title, exact) : noneProblem(platform, title, list, mock));
  return undefined;
}

const sameTitle = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

const listed = (locations: Location[]): string => {
  const shown = locations.slice(0, TITLES_SHOWN).map(({ id, title }) => `"${title}" (id ${id})`);
  return locations.length > TITLES_SHOWN ? `${shown.join(', ')} and ${locations.length - TITLES_SHOWN} more` : shown.join(', ');
};

function noneProblem(platform: Platform, title: string, { locations, cutOff }: LocationList, mock: boolean): string {
  const part = mock ? 'united' : Array.from(title).slice(0, 3).join('').trim();
  const quoted = part.replaceAll("'", "'\\''");
  const lookup = `npm run locations -- ${platform}${mock ? ' --mock' : ''}${part.startsWith('-') ? ' --' : ''} '${quoted}'`;
  if (cutOff) {
    // The lookup returned as many places as it asked for, so the title may be among the ones it did not return.
    return `The ${platform} locations lookup for "${title}" returned the most places it can, and none of them is titled "${title}". The list may be cut off before it. Type more of the name to narrow the lookup.`;
  }
  const start = `The ${platform} locations dictionary has no location titled "${title}".`;
  return locations.length === 0
    ? `${start} It returned nothing for that text. ${mock ? 'Try this mock example:' : 'Try a shorter query:'}\n${lookup}`
    : `${start} It returned: ${listed(locations)}. Give --location one of these titles in full.`;
}

function severalProblem(platform: Platform, title: string, exact: Location[]): string {
  return `The ${platform} locations dictionary has ${exact.length} locations titled "${title}": ${listed(exact)}. The tool cannot tell which one you mean, so it does not search.`;
}
