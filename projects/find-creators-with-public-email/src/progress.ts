import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { uniqBy } from 'lodash-es';
import * as z from 'zod';

import { type Creator, creatorKey } from './creators.js';
import { MAX_SEARCH_PAGES, REPORT_COST, SEARCH_PAGE_HOLD, SEARCH_PAGE_SIZE, type SearchPage } from './modash/reads.js';
import { searchRowSchema, type SearchRow } from './modash/responses.js';
import { round2 } from './numbers.js';
import type { Platform } from './platforms.js';
import { type Picks, pickKey, picksOn } from './picks.js';
import { isExpired, type Retention } from './retention.js';
import { type Search, searchBody } from './search.js';
import { StoreWriteError } from './store.js';

/**
 * The search pages one search has paid for, saved after each page, so a rerun reads them for free and buys only the
 * pages after them. One file per platform and filters. The file name comes from the filters as typed, with the location
 * by its title, so `estimate` finds the file with no request. The file also holds the query that was sent, location id
 * included, and `find` uses the pages only when that query is the one it sends now.
 */
export interface PageLog {
  /** The saved answers, page 0 first, with no gap. */
  readonly pages: readonly SearchPage[];
  /** When the first page was captured. The file is deleted once that is past the retention period. */
  readonly capturedAt: string | undefined;
  /** Saves the answer to the next page. Throws a StoreWriteError. */
  save(page: number, answer: SearchPage): void;
}

const VERSION = 2;

const savedPageSchema = z.object({ total: z.number().int().nonnegative(), rows: z.array(searchRowSchema), unreadable: z.number().int().nonnegative() });
const checkpointSchema = z.object({ version: z.literal(VERSION), capturedAt: z.iso.datetime(), query: z.unknown(), pages: z.array(savedPageSchema) });

/** What names one search's checkpoint file: the platform and the filters, with the location by its title in lower case. */
export interface SearchFilters {
  platform: Platform;
  location: string | undefined;
  followers: Search['followers'];
  lastPosted: number | undefined;
}

export const filtersOf = ({ platform, location, followers, lastPosted }: Search): SearchFilters => ({ platform, location: location?.title, followers, lastPosted });

/** The checkpoint file of one search. `prefix` keeps mock files apart from live ones. */
export function checkpointPath(outputDir: string, prefix: string, { platform, location, followers, lastPosted }: SearchFilters): string {
  const key = JSON.stringify({
    platform,
    location: location?.trim().toLowerCase() ?? null,
    followers: followers === undefined ? null : { min: followers.min ?? null, max: followers.max ?? null },
    lastPosted: lastPosted ?? null,
  });
  return join(outputDir, `${prefix}pages-${platform}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}.json`);
}

/** The query of every page of the search, without the page number. */
const queryOf = (search: Search): unknown => {
  const { page: _page, ...rest } = searchBody(search, 0);
  return { platform: search.platform, ...rest };
};

/**
 * What a checkpoint file holds for this search: its pages, or why they cannot be used. `expected` gives the query the
 * pages must be for, from the query saved in the file: `find` knows the whole query, `estimate` all but the location id.
 */
function readCheckpoint(path: string, expected: (saved: unknown) => unknown, retention: Retention): { pages: SearchPage[]; capturedAt?: string; query?: unknown; problem?: 'unreadable' | 'other-query' } {
  if (!existsSync(path)) {
    return { pages: [] };
  }
  let parsed;
  try {
    parsed = checkpointSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return { pages: [], problem: 'unreadable' };
  }
  if (!parsed.success) {
    return { pages: [], problem: 'unreadable' };
  }
  if (isExpired(parsed.data.capturedAt, retention)) {
    return { pages: [] };
  }
  if (JSON.stringify(parsed.data.query) !== JSON.stringify(expected(parsed.data.query))) {
    return { pages: [], problem: 'other-query' };
  }
  return { pages: parsed.data.pages, capturedAt: parsed.data.capturedAt, query: parsed.data.query };
}

interface PageLogOptions {
  /** Needed with a path: pages past the retention period are not read. */
  retention?: Retention;
  now: () => Date;
  warn?: (line: string) => void;
  /** The path as the run prints it. */
  shown?: string;
}

/**
 * Opens the checkpoint of one search for `find`. A file this version cannot read, or one saved for another query, is
 * not used: its pages are bought again and the file is written over. With no path, the pages
 * are kept in memory only.
 */
export function openPageLog(path: string | undefined, search: Search, { retention, now, warn = () => {}, shown = path }: PageLogOptions): PageLog {
  const query = queryOf(search);
  const saved = path === undefined || retention === undefined ? { pages: [] } : readCheckpoint(path, () => query, retention);
  const { pages, problem } = saved;
  let { capturedAt } = saved;
  if (problem === 'unreadable') {
    warn(`${shown} is not a saved search this tool can read, so its pages are bought again and the file is written over.`);
  }
  if (problem === 'other-query') {
    warn(`${shown} holds pages of another query for the same filters, such as another location id, so they are not used and the file is written over.`);
  }
  return {
    pages,
    get capturedAt() {
      return capturedAt;
    },
    save(page, answer) {
      if (page !== pages.length) {
        throw new Error(`page ${page} saved after ${pages.length} pages: the pages of a search are saved in order`);
      }
      const firstCapture = capturedAt ?? now().toISOString();
      // Kept in memory only once it is in the file, so a page that could not be saved is never counted as saved.
      if (path !== undefined) {
        try {
          mkdirSync(dirname(path), { recursive: true });
          const tmp = `${path}.tmp`;
          writeFileSync(tmp, `${JSON.stringify({ version: VERSION, capturedAt: firstCapture, query, pages: [...pages, answer] })}\n`);
          renameSync(tmp, path);
        } catch (error) {
          throw new StoreWriteError(path, error);
        }
      }
      capturedAt = firstCapture;
      pages.push(answer);
    },
  };
}

/**
 * The saved pages for `estimate` and the check before a run sends anything, read only. Every part of the saved query
 * must match the filters, and a location must be there exactly when one is asked for. Only the location id cannot be
 * checked without the locations lookup, so `locationId` says which one the pages are for. A file that does not match
 * counts as no pages: `find` buys them again.
 */
export function savedPages(path: string, filters: SearchFilters, retention: Retention): { pages: SearchPage[]; unreadable: boolean; locationId: number | undefined } {
  let locationId: number | undefined;
  const { pages, problem } = readCheckpoint(path, (saved) => {
    locationId = savedLocationId(saved);
    const location = filters.location === undefined || locationId === undefined ? undefined : { id: locationId, title: filters.location };
    return queryOf({ platform: filters.platform, location, followers: filters.followers, lastPosted: filters.lastPosted });
  }, retention);
  return { pages, unreadable: problem !== undefined, locationId: problem === undefined ? locationId : undefined };
}

const savedLocationSchema = z.object({ filter: z.object({ influencer: z.object({ location: z.tuple([z.number().int()]) }) }) });

const savedLocationId = (saved: unknown): number | undefined => savedLocationSchema.safeParse(saved).data?.filter.influencer.location[0];

/** An id of only dots would name another path: a URL folds "." and ".." away. */
export const hasUserId = (row: SearchRow): row is SearchRow & { userId: string } => typeof row.userId === 'string' && !/^\.*$/.test(row.userId);

/** The rows of one page with a userId, and the ones among them that name a creator not seen yet. Adds those to `seen`. */
export function freshRows(answer: SearchPage, seen: Set<string>): { withUserId: (SearchRow & { userId: string })[]; fresh: (SearchRow & { userId: string })[] } {
  const withUserId = answer.rows.filter(hasUserId);
  const fresh = uniqBy(withUserId, 'userId').filter((row) => !seen.has(row.userId));
  for (const { userId } of fresh) {
    seen.add(userId);
  }
  return { withUserId, fresh };
}

/** A page can come back short, or empty, with more results to come, so the end is where the total says. */
export function isLastPage(page: number, answer: SearchPage): boolean {
  const returned = answer.rows.length + answer.unreadable;
  return (returned === 0 ? (page + 1) * SEARCH_PAGE_SIZE : page * SEARCH_PAGE_SIZE + returned) >= answer.total;
}

/** The pages one search needs for this many creators, 15 results a page, when no page comes back short. */
export const pagesFor = (creators: number): number => Math.ceil(creators / SEARCH_PAGE_SIZE);

/** What is done and what is left of one search, from its saved pages and the saved results. */
export interface SearchProgress {
  platform: Platform;
  /** Saved pages a rerun reads for free. */
  savedPages: number;
  /** Pages still to buy, when no page comes back short. */
  newPages: number;
  /** Picked creators whose report an earlier run bought. */
  kept: number;
  /** Picked creators the API refused because of the account. They are never asked for again. */
  refused: number;
  /** Reports still to buy: picked creators with no report yet, also ones the search has not reached yet. */
  toBuy: number;
  /** Of `toBuy`, the reports the API last refused for a reason that is not about the account. */
  needFix: number;
  /** Of `toBuy`, the reports whose last try failed in a way a rerun can get past. */
  failed: number;
  /** Picked creators who are not on the pages, when no page is left to read. No report can be bought for them. */
  missing: string[];
}

/** What the rest of one search costs at most, when no page comes back short. */
export const progressCost = ({ newPages, toBuy }: Pick<SearchProgress, 'newPages' | 'toBuy'>): number => round2(newPages * SEARCH_PAGE_HOLD + toBuy * REPORT_COST);

/**
 * Walks the saved pages the way `collectEmails` reads them, and counts what a rerun still has to buy. The plan, the
 * last line of a run, the least budget and `estimate` all come from here, so they agree.
 */
export function progressOf(platform: Platform, wanted: number, picks: Picks, pages: readonly SearchPage[], stored: (key: string) => Creator | undefined, hasReport: (userId: string) => boolean): SearchProgress {
  const seen = new Set<string>();
  const found: (SearchRow & { userId: string })[] = [];
  let used = 0;
  let complete = false;
  for (let page = 0; found.length < wanted && page < MAX_SEARCH_PAGES; page += 1) {
    const answer = pages[page];
    if (answer === undefined) {
      break;
    }
    used += 1;
    found.push(...freshRows(answer, seen).fresh);
    if (isLastPage(page, answer)) {
      complete = true;
      break;
    }
  }
  complete ||= used >= MAX_SEARCH_PAGES;
  const progress: SearchProgress = { platform, savedPages: used, newPages: 0, kept: 0, refused: 0, toBuy: 0, needFix: 0, failed: 0, missing: [] };
  const toFind = new Set(picksOn(picks, platform));
  for (const { userId, profile } of found) {
    // The name the candidate list shows.
    if (!toFind.delete(pickKey({ platform, userId, username: profile?.handle || profile?.username || null }))) {
      continue;
    }
    const creator = stored(creatorKey({ platform, userId }));
    if ((creator !== undefined && creator.emails !== null) || hasReport(userId)) {
      progress.kept += 1;
    } else if (creator?.reportRefused) {
      progress.refused += 1;
    } else {
      progress.toBuy += 1;
      progress.needFix += creator?.reportFix ? 1 : 0;
      progress.failed += creator?.reportError && !creator.reportFix ? 1 : 0;
    }
  }
  const unknown = complete ? 0 : Math.max(0, wanted - found.length);
  progress.newPages = Math.ceil(unknown / SEARCH_PAGE_SIZE);
  if (unknown > 0) {
    progress.toBuy += Math.min(unknown, toFind.size);
  } else {
    progress.missing = [...toFind];
  }
  return progress;
}

/**
 * The least budget that lets a run do the next piece of work: a page, with one report when a picked creator still needs
 * one, or one report when no page is left, else nothing.
 */
export function leastBudget(progress: SearchProgress[]): number {
  const next = progress.find(({ newPages, toBuy }) => newPages > 0 || toBuy > 0);
  if (next === undefined) {
    return 0;
  }
  return round2((next.newPages > 0 ? SEARCH_PAGE_HOLD : 0) + (next.toBuy > 0 ? REPORT_COST : 0));
}
