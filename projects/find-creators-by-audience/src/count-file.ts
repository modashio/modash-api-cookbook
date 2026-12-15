import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import * as z from 'zod';

import { recoverJson, saveJson } from './staged.js';

import { describeMarket, type Market } from './coverage.js';

/**
 * `coverage` pays for two searches. It writes the first total to a count file as soon as it is answered, so a count
 * that stops before the second search carries on from there and does not pay for the first one again. The file is
 * deleted when the count is done, so the next count of the market asks both totals afresh.
 */
const storedCountSchema = z.object({
  /** The market as the count line prints it, with the location id, so a file is used only for the market it counted. */
  market: z.string(),
  /** The total with `hasAudienceData: true`. */
  withAudienceData: z.number().int().nonnegative(),
  /** When the first search was answered. */
  countedAt: z.string(),
});
export type StoredCount = z.infer<typeof storedCountSchema>;

/** The market as the count file names it: the line `coverage` prints, and the location id behind its title. */
export const marketKey = (market: Market): string => `${describeMarket(market)}${market.location === undefined ? '' : ` [${market.location.id}]`}`;

/** The count file of one market. The name holds a hash of the market, so two markets in one folder do not mix. */
export function countFileFor(folder: string, market: Market): string {
  const hash = createHash('sha256').update(marketKey(market)).digest('hex').slice(0, 8);
  return join(folder, `count-${market.platform}-${hash}.json`);
}

/** The lock that keeps two counts of the same market apart. */
export const countLockOf = (countFile: string): string => countFile.replace(/\.json$/, '.lock');

/** The file `writeCount` writes first and then renames, so a crash never leaves half a count file. */
export const countTmpOf = (path: string): string => `${path}.tmp`;

/**
 * Writes the count in one step, so a crash leaves the old file or the new one, never half of one. The file it writes
 * first is created new: a file, a folder or a link already at that name is never written to or through.
 */
export function writeCount(path: string, count: StoredCount): void {
  saveJson(path, count);
}

/**
 * Creates and removes the file `writeCount` starts with, so anything in the way is found before the first search is
 * paid for, not after. Throws the error the create gave: EEXIST when a file, a folder or a link is already there.
 */
export function checkCountWritable(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(countTmpOf(path), '', { flag: 'wx' });
  rmSync(countTmpOf(path));
}

/** The first total an earlier count of `market` stored, or undefined. Throws an Error that says what is wrong with the file. */
export function readCount(path: string, market: Market): StoredCount | undefined {
  if (!existsSync(path)) {
    recoverJson(path, (value) => {
      const parsed = storedCountSchema.safeParse(value);
      return parsed.success && parsed.data.market === marketKey(market);
    });
  }
  if (!existsSync(path)) {
    return undefined;
  }
  let parsed;
  try {
    parsed = storedCountSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed.success || parsed.data.market !== marketKey(market)) {
    throw new Error(`${path} is not a count this tool wrote for this market`);
  }
  return parsed.data;
}

export const clearCount = (path: string): void => rmSync(path, { force: true });
