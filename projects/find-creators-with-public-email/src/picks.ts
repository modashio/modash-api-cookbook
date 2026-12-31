import { uniq } from 'lodash-es';

import type { Creator } from './creators.js';
import { isPlatform, type Platform } from './platforms.js';

/** The creators a person picked from the candidate list, each as "platform:handle" in lower case. Only their reports are bought. */
export type Picks = ReadonlySet<string>;

/** A creator the search gave no handle for is picked by its id, as the candidate list prints it. */
export const pickKey = ({ platform, username, userId }: Pick<Creator, 'platform' | 'username' | 'userId'>): string => `${platform}:${username ?? userId}`.toLowerCase();

/** Reads "instagram:example_baker,tiktok:@example_baker". Each creator must be on a platform the command searches. */
export function picksFrom(text: string, platforms: Platform[]): Picks {
  const typed = text.split(',').map((part) => part.trim());
  const picks = typed.map((part) => {
    const [, platform = '', handle = ''] = /^([a-z]+):@?([^\s:@]+)$/i.exec(part) ?? [];
    if (!isPlatform(platform.toLowerCase())) {
      throw new Error(`--pick takes creators from the candidate list as platform:handle, with commas between them, such as instagram:example_baker,tiktok:example_dancer. Got "${part}"`);
    }
    return { platform: platform.toLowerCase(), key: `${platform}:${handle}`.toLowerCase() };
  });
  const elsewhere = uniq(picks.map(({ platform }) => platform)).filter((platform) => !platforms.some((searched) => searched === platform));
  if (platforms.length > 0 && elsewhere.length > 0) {
    throw new Error(`--pick names a creator on ${elsewhere.join(', ')}, which this command does not search`);
  }
  return new Set(picks.map(({ key }) => key));
}

export const picksOn = (picks: Picks, platform: Platform): string[] => [...picks].filter((key) => key.startsWith(`${platform}:`));
