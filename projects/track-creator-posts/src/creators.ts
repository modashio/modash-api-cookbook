import { partition, uniqBy } from 'lodash-es';

import type { Row } from './csv.js';
import { isPlatform, PLATFORMS, type Platform } from './modash/feeds.js';

export const REQUIRED_COLUMNS = ['platform', 'handle'];
export const RATE_COLUMN = 'check_every_hours';

export interface Creator {
  platform: Platform;
  /** Lower case, with no leading @. */
  handle: string;
  /** Hours between checks from the file, or undefined when the row leaves it to --every. */
  everyHours: number | undefined;
}

/** A row the tool cannot use, with what to fix. */
export interface BadRow {
  line: number;
  value: string;
  reason: string;
}

export interface CreatorList {
  creators: Creator[];
  rowCount: number;
  duplicateCount: number;
}

export const creatorKey = ({ platform, handle }: Pick<Creator, 'platform' | 'handle'>): string => `${platform}:${handle}`;

export const creatorLabel = ({ platform, handle }: Pick<Creator, 'platform' | 'handle'>): string => `${platform} @${handle}`;

// A handle, not a profile link: letters, digits, dot, underscore and hyphen.
const YOUTUBE_CHANNEL_ID = /^uc[\w-]{22}$/;
const HANDLE = /^[\p{L}\p{N}._-]{1,100}$/u;

/** The creators a file names, each once, or every row the tool cannot use: one bad row blocks the whole file. */
export function creatorList(rows: Row[]): CreatorList | { badRows: BadRow[] } {
  const [creators, badRows] = partition(rows.map(creatorIn), (r): r is Creator => 'platform' in r);
  if (badRows.length > 0) {
    return { badRows };
  }
  const unique = uniqBy(creators, creatorKey);
  return { creators: unique, rowCount: rows.length, duplicateCount: creators.length - unique.length };
}

function creatorIn({ line, cells }: Row): Creator | BadRow {
  const platform = (cells.platform ?? '').trim().toLowerCase();
  const handle = (cells.handle ?? '').trim().replace(/^@/, '').toLowerCase();
  const rate = (cells[RATE_COLUMN] ?? '').trim();
  const value = [cells.platform, cells.handle, cells[RATE_COLUMN]].map((cell) => (cell ?? '').trim()).join(', ');
  if (!isPlatform(platform)) {
    return { line, value, reason: `platform must be ${PLATFORMS.slice(0, -1).join(', ')} or ${PLATFORMS.at(-1)}` };
  }
  if (!HANDLE.test(handle)) {
    return { line, value, reason: 'handle must be a handle, such as example_baker, not a link or a name with spaces' };
  }
  if (platform === 'youtube' && YOUTUBE_CHANNEL_ID.test(handle)) {
    return { line, value, reason: "a YouTube row takes the channel's handle, such as example_techreviews, not its channel id" };
  }
  const everyHours = rate === '' ? undefined : Number(rate);
  if (everyHours !== undefined && !(Number.isFinite(everyHours) && everyHours > 0)) {
    return { line, value, reason: `${RATE_COLUMN} must be a number above 0, or blank` };
  }
  return { platform, handle, everyHours };
}
