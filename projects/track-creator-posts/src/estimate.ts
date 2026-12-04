import { sumBy } from 'lodash-es';

import type { Creator } from './creators.js';
import { REQUESTS_PER_PAGE } from './modash/feeds.js';

interface EstimateOptions {
  /** Hours between checks for a creator whose row gives none. */
  everyHours: number;
  /** Pages one check reads. At least 1: a check that finds nothing new still reads the first page. */
  pagesPerCheck: number;
  /** The most pages the history pull reads per creator. */
  historyPages: number;
}

interface Estimate {
  /** The most requests the one-off history pull can send. */
  historyRequests: number;
  checksPerDay: number;
  requestsPerDay: number;
  requestsPerMonth: number;
}

const DAYS_PER_MONTH = 30;

export function estimate(creators: Creator[], { everyHours, pagesPerCheck, historyPages }: EstimateOptions): Estimate {
  const checksPerDay = sumBy(creators, (creator) => 24 / (creator.everyHours ?? everyHours));
  const perDay = checksPerDay * pagesPerCheck * REQUESTS_PER_PAGE;
  return {
    historyRequests: creators.length * historyPages * REQUESTS_PER_PAGE,
    checksPerDay: Math.round(checksPerDay * 100) / 100,
    requestsPerDay: Math.ceil(perDay),
    requestsPerMonth: Math.ceil(perDay * DAYS_PER_MONTH),
  };
}
