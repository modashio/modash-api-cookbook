import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import * as z from 'zod';

import { recoverJson, saveJson, stagedJson } from './staged.js';

import type { Platform } from './audience.js';
import { reason } from './error-message.js';
import { type ReportProfile, reportProfileSchema } from './modash/responses.js';

/** A report and when it was read from the API. */
export type KeptReport = ReportProfile & { capturedAt?: string | undefined };

/** The reports a run has paid for, one file each, so a later run does not buy them again. */
export interface ReportCache {
  /** Throws when the folder cannot be created or written to. Called before the first paid call. */
  ready(): void;
  readonly staged: boolean;
  get(platform: Platform, userId: string): KeptReport | undefined;
  /** True when the report is kept. A report that cannot be kept gets a warning, and does not stop the run. */
  set(platform: Platform, userId: string, report: KeptReport): boolean;
}

/** A kept report names the creator it is for, so a file under the wrong name is never read as another creator's. */
const keptSchema = z.object({ userId: z.string(), capturedAt: z.string().optional(), report: reportProfileSchema });
const keptReport = ({ report, capturedAt }: z.infer<typeof keptSchema>): KeptReport => ({ ...report, capturedAt });

export function reportCache(dir: string, warn: (line: string) => void, readOnly = false): ReportCache {
  // Named by a hash of the id: an id can hold a "/", and two YouTube ids can differ only in upper and lower case,
  // which macOS and Windows file names do not tell apart.
  const file = (platform: Platform, userId: string) => join(dir, `${platform}_${createHash('sha256').update(userId).digest('hex').slice(0, 32)}.json`);
  let staged = false;
  return {
    get staged() { return staged; },
    ready() {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
    },
    get(platform, userId) {
      const path = file(platform, userId);
      if (existsSync(`${path}.tmp`)) {
        const kept = keptSchema.safeParse(stagedJson(path));
        if (kept.success && kept.data.userId === userId) {
          if (readOnly) {
            staged = true;
          } else {
            recoverJson(path, (value) => keptSchema.safeParse(value).data?.userId === userId);
          }
          return keptReport(kept.data);
        }
      }
      const present = existsSync(path);
      const kept = keptSchema.safeParse(present ? readJson(path) : undefined);
      if (kept.success && kept.data.userId === userId) {
        return keptReport(kept.data);
      }
      if (readOnly) {
        return undefined;
      }
      // A partial save can be the only trace of a purchase. It would also block the next save.
      const tmp = `${path}.tmp`;
      if (existsSync(dir) && lstatSync(tmp, { throwIfNoEntry: false })) {
        throw new Error(`The report for ${userId} may already have been charged. Check your balance and restore a complete saved report if available. Move ${tmp} aside only if you accept paying again.`);
      }
      if (!present) {
        return undefined;
      }
      try {
        rmSync(path);
        warn(`${path} is not a report this tool kept for ${userId}, so it is deleted. The report is bought again only if this run asks for it.`);
      } catch (error) {
        warn(`${path} is not a report this tool kept for ${userId}, and it could not be deleted: ${reason(error)}`);
      }
      return undefined;
    },
    set(platform, userId, { capturedAt, ...report }) {
      const path = file(platform, userId);
      try {
        mkdirSync(dir, { recursive: true });
        saveJson(path, keptSchema.parse({ userId, capturedAt, report }));
        return true;
      } catch (error) {
        warn(`Could not keep the report for ${userId} in ${dir}, so another search that finds this creator would buy it again: ${reason(error)}`);
        return false;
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
