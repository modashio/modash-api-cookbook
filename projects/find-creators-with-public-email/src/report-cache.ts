import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as z from 'zod';

import { type ReportProfile, reportProfileSchema } from './modash/responses.js';
import type { Platform } from './platforms.js';
import { reason } from './reason.js';
import { isExpired, type Retention } from './retention.js';

/** What is kept of a report: the email contacts only, and when it was captured. */
export interface KeptReport {
  capturedAt: string;
  report: ReportProfile;
}

/** The reports of picked creators, one file each, kept for the retention period. */
export interface ReportCache {
  /** Throws when the folder cannot be created or written to. Called before the first paid call. */
  ready(): void;
  get(platform: Platform, userId: string): KeptReport | undefined;
  /** Whether a report for the creator is kept and not past the retention period. Reads only: a file that is not a kept report is left where it is. */
  has(platform: Platform, userId: string): boolean;
  set(platform: Platform, userId: string, kept: KeptReport): void;
}

/** A kept report names the creator it is for, so a file under the wrong name is never read as another creator's. */
const keptSchema = z.object({ userId: z.string(), capturedAt: z.iso.datetime(), report: reportProfileSchema });

export function reportCache(dir: string, retention: Retention, warn: (line: string) => void): ReportCache {
  // Named by a hash of the id: an id can hold a "/", and two YouTube ids can differ only in upper and lower case,
  // which macOS and Windows file names do not tell apart.
  const file = (platform: Platform, userId: string) => join(dir, `${platform}_${createHash('sha256').update(userId).digest('hex').slice(0, 32)}.json`);
  return {
    ready() {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
    },
    has(platform, userId) {
      const path = file(platform, userId);
      const kept = existsSync(path) ? keptSchema.safeParse(readJson(path)) : undefined;
      return kept?.success === true && kept.data.userId === userId && !isExpired(kept.data.capturedAt, retention);
    },
    get(platform, userId) {
      const path = file(platform, userId);
      if (!existsSync(path)) {
        return undefined;
      }
      const kept = keptSchema.safeParse(readJson(path));
      if (kept.success && kept.data.userId === userId) {
        return isExpired(kept.data.capturedAt, retention) ? undefined : { capturedAt: kept.data.capturedAt, report: kept.data.report };
      }
      try {
        rmSync(path, { recursive: true });
        warn(`${path} is not a report this tool kept for ${userId}, so it is deleted. The report is bought again only if this run asks for it and the results file holds no addresses for that creator.`);
      } catch (error) {
        warn(`${path} is not a report this tool kept for ${userId}, and it could not be deleted: ${reason(error)}`);
      }
      return undefined;
    },
    set(platform, userId, { capturedAt, report }) {
      const path = file(platform, userId);
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${path}.tmp`, JSON.stringify(keptSchema.parse({ userId, capturedAt, report })));
        renameSync(`${path}.tmp`, path);
      } catch (error) {
        // The results file still gets the addresses, and a rerun reads them there.
        warn(`Could not keep the report for ${userId} in ${dir}: ${reason(error)}. Its addresses go to the results file.`);
      }
    },
  };
}

/** The parsed file, or undefined when it is not a file of valid JSON. The schema check after it reports the problem. */
const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
};
