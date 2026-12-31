import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { pick } from 'lodash-es';
import type * as z from 'zod';

import type { Platform } from '../contacts.js';
import { writeAtomic } from '../results.js';
import { isExpired, type Retention } from '../retention.js';
import type { ModashClient } from './client.js';
import {
  emailSearchResponseSchema,
  reportProfileSchema,
  reportResponseSchema,
  type ReportProfile,
  type UserRow,
  usersResponseSchema,
} from './responses.js';

/** A report, and when the API answered with it. */
export type CapturedReport = ReportProfile & { capturedAt: string };

export type MatchedEmail = z.infer<typeof emailSearchResponseSchema>['matchedEmails'][number];

export interface ModashReads {
  readonly spent: number;
  lookupAccounts(platform: Platform, query: string): Promise<UserRow[]>;
  report(platform: Platform, userId: string): Promise<CapturedReport>;
  searchEmails(emails: string[]): Promise<MatchedEmail[]>;
}

interface ReportCache {
  get(platform: Platform, userId: string): CapturedReport | undefined;
  set(platform: Platform, userId: string, report: CapturedReport): void;
}

const REPORT_COST = 1;
const EMAIL_MATCH_COST = 0.02;

/** Free. Searches the list of influencers for the query string. */
const lookupUsers = (client: ModashClient, platform: Platform, query: string) =>
  client.call({ method: 'GET', path: `${platform}/users`, query: { query, limit: '10' } }, usersResponseSchema);

/** 1 credit. */
const getReport = (client: ModashClient, platform: Platform, userId: string) =>
  client.call(
    { method: 'GET', path: `${platform}/profile/${encodeURIComponent(userId)}/report` },
    reportResponseSchema,
    { max: REPORT_COST },
  );

/** 0.02 credits per matched email; the balance must cover 0.02 per email sent. */
const searchEmails = (client: ModashClient, emails: string[]) =>
  client.call({ method: 'POST', path: 'email-search', body: { emails } }, emailSearchResponseSchema, {
    max: EMAIL_MATCH_COST * emails.length,
    actual: (data) => EMAIL_MATCH_COST * Math.min(data.matchedEmails.length, emails.length),
  });

export function modashReads(client: ModashClient, retention: Retention, reportsDir?: string): ModashReads {
  const cache = reportsDir === undefined ? undefined : fileCache(reportsDir, retention);
  return {
    get spent() {
      return client.spent;
    },

    async lookupAccounts(platform, query) {
      const data = await lookupUsers(client, platform, query);
      return data.users ?? [];
    },

    async report(platform, userId) {
      const cached = cache?.get(platform, userId);
      if (cached) return cached;
      const data = await getReport(client, platform, userId);
      const report = { ...data.profile, capturedAt: retention.now().toISOString() };
      cache?.set(platform, userId, report);
      return report;
    },

    async searchEmails(emails) {
      const data = await searchEmails(client, emails);
      return data.matchedEmails;
    },
  };
}

/** The parsed file, or undefined when it is not valid JSON. The schema check after it reports the problem. */
const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
};

/** Deletes the saved reports past the retention period. Returns how many went. */
export function deleteExpiredReports(dir: string, retention: Retention): number {
  if (!existsSync(dir)) return 0;
  const expired = readdirSync(dir).filter((name) => isExpired(captureDate(readJson(join(dir, name))), retention));
  for (const name of expired) unlinkSync(join(dir, name));
  return expired.length;
}

const captureDate = (saved: unknown): unknown => (saved as { capturedAt?: unknown } | null | undefined)?.capturedAt;

function fileCache(dir: string, retention: Retention): ReportCache {
  deleteExpiredReports(dir, retention);
  const file = (platform: Platform, userId: string) => join(dir, `${platform}_${userId.replace(/[^A-Za-z0-9_-]/g, '')}.json`);
  return {
    get(platform, userId) {
      const path = file(platform, userId);
      if (!existsSync(path)) return undefined;
      const saved = readJson(path);
      const parsed = reportProfileSchema.safeParse(saved);
      if (parsed.success) return { ...parsed.data, capturedAt: String(captureDate(saved)) };
      console.warn(`${path} is broken, so the report is bought again for ${REPORT_COST} credit.`);
      unlinkSync(path);
      return undefined;
    },
    set(platform, userId, report) {
      mkdirSync(dir, { recursive: true });
      // Only what a match reads: the names, the follower count and the contacts. The rest of the report is not kept.
      const { profile, contacts, capturedAt } = report;
      const kept = { userId: report.userId, capturedAt, profile: profile && pick(profile, ['userId', 'username', 'handle', 'followers']), contacts };
      writeAtomic(file(platform, userId), JSON.stringify(kept));
    },
  };
}
