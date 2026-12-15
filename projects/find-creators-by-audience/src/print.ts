import { compact } from 'lodash-es';

import { COVERAGE_HOLD, type EstimateInput } from './args.js';
import { genderName, type Platform, type ResolvedBrief } from './audience.js';
import type { Coverage } from './coverage.js';
import { type ModashClient, type ModashRequest, requestUrl } from './modash/client.js';
import { MAX_SEARCH_PAGES, REPORT_COST, SEARCH_PAGE_HOLD, SEARCH_PAGE_SIZE } from './modash/reads.js';
import { number, percent, round2 } from './numbers.js';
import type { Shares } from './shares.js';
import type { Creator, PageOutcome, ReportsOutcome, SearchOutcome } from './shortlist.js';

export type Print = (line: string) => void;

export const printIfAny = (print: Print, text: string): void => {
  if (text !== '') {
    print(text);
  }
};

export const count = (n: number, noun: string, nouns = `${noun}s`) => `${number(n)} ${n === 1 ? noun : nouns}`;
export const credits = (n: number) => `${round2(n)} ${n === 1 ? 'credit' : 'credits'}`;

export function coverageLines({ withAudienceData, all }: Coverage, platform: Platform): string {
  const without = all - withAudienceData;
  const lines = [`Creators with audience data:  ${number(withAudienceData).padStart(12)}`, `All creators:                 ${number(all).padStart(12)}`];
  if (without < 0) {
    lines.push('The two totals disagree, so the tool gives no share. A new count pays for both searches again.');
  } else if (all === 0) {
    lines.push('The search returned no creators for this market.');
  } else {
    lines.push(
      `Without audience data:        ${number(without).padStart(12)}   (${round2(100 * without / all)}% of all creators)`,
      `A search on ${platform} that leaves hasAudienceData out, as find does, returns only the ${number(withAudienceData)} with audience data.`,
    );
  }
  return lines.join('\n');
}

const overBudget = (most: number, budget: number): boolean => most > budget + 1e-9;
const overLine = (most: number, budget: number): string => (overBudget(most, budget) ? ' The run stops before the call that would go over.' : '');

/** The most a find can cost, said before the first paid call. */
export function findPlanLine(pages: number, budget: number): string {
  const most = round2(pages * SEARCH_PAGE_HOLD);
  return `This run reads up to ${count(pages, 'page')} of ${SEARCH_PAGE_SIZE} results (${SEARCH_PAGE_HOLD} credits a full page): at most ${credits(most)}. Its budget is ${credits(budget)}.${overLine(most, budget)}`;
}

/** The most a reports run can cost, said before the first paid call. Reports bought by an earlier run cost nothing. */
export function reportsPlanLine(toBuy: number, kept: number, budget: number): string {
  const most = toBuy * REPORT_COST;
  const free = kept > 0 ? ` ${count(kept, 'report')} ${kept === 1 ? 'was' : 'were'} bought by an earlier run, so ${kept === 1 ? 'it is' : 'they are'} free.` : '';
  return `This run buys up to ${count(toBuy, 'report')} (${credits(REPORT_COST)} each): at most ${credits(most)}. Its budget is ${credits(budget)}.${free}${overLine(most, budget)}`;
}

/** What `estimate` prints: the most each paid command costs, and the most the budget covers. Pure arithmetic. */
export function estimateLines({ pages, reports, budget }: EstimateInput): string {
  // coverage and reports refuse to start on a budget under their least cost. find stops before the page that would go over.
  const fits = (most: number, least: number = most) =>
    !overBudget(most, budget) ? 'fits the budget' : overBudget(least, budget) ? 'over the budget: the command does not start' : 'over the budget: the run stops before the call that would go over';
  const find = round2(pages * SEARCH_PAGE_HOLD);
  const bought = reports * REPORT_COST;
  const pagesCovered = Math.min(MAX_SEARCH_PAGES, Math.floor(budget / SEARCH_PAGE_HOLD + 1e-9));
  const reportsCovered = Math.floor(budget / REPORT_COST + 1e-9);
  return [
    `Nothing is sent: these are the most each command can cost. The budget is ${credits(budget)}.`,
    `  coverage                 2 searches                  at most ${credits(COVERAGE_HOLD)}, ${fits(COVERAGE_HOLD)}`,
    `  find --pages ${String(pages).padEnd(11)} ${`${count(pages, 'page')} of ${SEARCH_PAGE_SIZE} results`.padEnd(27)} at most ${credits(find)}, ${fits(find, SEARCH_PAGE_HOLD)}`,
    `  reports <file> ${String(reports).padEnd(9)} ${count(reports, 'report').padEnd(27)} at most ${credits(bought)}, ${fits(bought, REPORT_COST)}`,
    `A search page costs ${round2(SEARCH_PAGE_HOLD / SEARCH_PAGE_SIZE)} credits a result, so a short last page costs less. A report bought by an earlier run is free.`,
    `With a budget of ${credits(budget)}, find can read up to ${count(pagesCovered, 'page')} and reports can buy up to ${count(reportsCovered, 'report')}.`,
  ].join('\n');
}

const shareText = (share: number | string | null): string => (share === null ? '-' : percent(share));

/** The shares of one creator as one line, in the order the options are listed. Only the filters the search has are shown. */
function sharesText(shares: Shares, { gender, age, credibility }: ResolvedBrief): string {
  return compact([
    ...shares.locations.map(({ title, share }) => `${title} ${shareText(share)}`),
    gender && `${genderName(gender.id)} ${shareText(shares.gender)}`,
    age && `aged ${age.label} ${shareText(shares.ageExact ?? shares.age)}`,
    credibility !== undefined && `credibility ${shareText(shares.credibility)}`,
  ]).join(', ');
}

const handle = ({ username, userId }: Creator): string => `@${username ?? userId}`;

export function pageLines({ page, total, creators }: PageOutcome, brief: ResolvedBrief): string {
  const head = page === 0 ? [`The API counts ${count(total, 'result')} for this search.`] : [];
  const rows = creators.map((creator) => {
    const shares = creator.matched === null ? 'no shares on the search result' : sharesText(creator.matched, brief);
    return `${String(creator.rank).padStart(4)}  ${handle(creator).padEnd(26)} ${(creator.followers === null ? '' : number(creator.followers)).padStart(11)}   ${shares}`;
  });
  return [...head, ...rows].join('\n');
}

export function reportLines(creator: Creator, from: 'bought' | 'kept', brief: ResolvedBrief): string {
  const source = from === 'kept' ? ' (bought by an earlier run, so free now)' : '';
  const shares = creator.report === null ? [] : [`    ${sharesText(creator.report, brief)}`];
  return [`report ${handle(creator)}${source}`, ...shares, ...creator.review.map((reason) => `    check by hand: ${reason}`)].join('\n');
}

export function searchSummary({ creators, pagesRead, withoutUserId, unreadable, repeated, emptyPages, nothingNewOnPage }: SearchOutcome): string {
  const lines: string[] = [];
  if (pagesRead > 0) {
    lines.push(`Read ${count(pagesRead, 'page')}: ${count(creators.length, 'creator')}.`);
  }
  if (withoutUserId > 0) {
    lines.push(`${count(withoutUserId, 'result')} had no userId and ${withoutUserId === 1 ? 'was' : 'were'} left out.`);
  }
  if (unreadable > 0) {
    lines.push(`${count(unreadable, 'result')} could not be read and ${unreadable === 1 ? 'was' : 'were'} left out. ${unreadable === 1 ? 'It is' : 'They are'} still charged.`);
  }
  if (emptyPages > 0) {
    lines.push(`${count(emptyPages, 'page')} came back empty while the API's total said more results remained. The tool read on: an empty page costs nothing.`);
  }
  if (repeated > 0) {
    lines.push(`${count(repeated, 'result')} repeated a creator already returned and ${repeated === 1 ? 'was' : 'were'} left out.`);
  }
  if (nothingNewOnPage !== undefined) {
    lines.push(`Stopped reading pages: every result on page ${nothingNewOnPage + 1} repeated a creator already returned, so the pages after it were not read or paid for.`);
  }
  return lines.join('\n');
}

export function reportsSummary({ creators, reportsBought, reportsKept, reportErrors, stoppedBy }: ReportsOutcome): string {
  const lines: string[] = [];
  if (reportsBought + reportsKept > 0) {
    const kept = reportsKept > 0 ? `, ${number(reportsKept)} kept from an earlier run` : '';
    const toCheck = creators.filter((creator) => creator.review.length > 0).length;
    lines.push(`Reports: ${number(reportsBought)} bought${kept}. ${count(toCheck, 'creator')} to check by hand.`);
  }
  if (reportErrors.length > 0) {
    lines.push(reportFailureLine(reportErrors, stoppedBy === undefined));
    lines.push(...reportErrors.map((error) => `  error: ${error.message}`));
  }
  return lines.join('\n');
}

export function stopReason({ stoppedBy, failedInARow }: Pick<ReportsOutcome, 'stoppedBy' | 'failedInARow'>): string {
  return failedInARow === undefined ? `Stopped: ${stoppedBy?.message}` : `Stopped: ${failedInARow} reports in a row failed. Try again later.`;
}

/** What the run cost. The tool cannot tell what a call with no clear answer cost, so its hold is shown apart. */
export function creditsLine(client: ModashClient): string {
  const confirmed = round2(client.spent - client.unconfirmed);
  const held = round2(client.unconfirmed);
  return held > 0
    ? `Credits this run: ${confirmed}, and up to ${held} more for calls that got no clear answer.`
    : `Credits this run: ${confirmed}.`;
}

/**
 * What the same run costs with a token, the last words of every mock run. A call with no clear answer is shown apart,
 * as `creditsLine` shows it on a live run: the tool cannot say whether it was billed.
 */
export function liveCostLine({ spent, unconfirmed }: Pick<ModashClient, 'spent' | 'unconfirmed'>): string {
  const confirmed = round2(spent - unconfirmed);
  const held = round2(unconfirmed);
  const more = held > 0 ? `, and up to ${credits(held)} more for calls that got no clear answer` : '';
  return `A run with a token costs ${credits(confirmed)} for this${more}.`;
}

/**
 * What the account's balance did during the run, from `billing.credits` in `GET /user/info` read before the first paid
 * call and again at the end. Printed only after a call with no clear answer, to settle what it cost. The tool shows
 * the change and does not guess at other use of the same token.
 */
export function balanceLine(before: number | undefined, after: number | undefined): string {
  if (before === undefined || after === undefined) {
    return `Could not read billing.credits from GET /v1/user/info ${before === undefined ? 'before' : 'after'} the run, so the tool cannot say what those calls cost. Check your balance before you run again.`;
  }
  return `billing.credits went from ${round2(before)} to ${round2(after)} during this run: ${credits(before - after)} used. Calls made with the same token by anything else in that time count too.`;
}

/** One API call as find-example prints it: the request, then what it costs on a run with a token. */
export function callLine(request: ModashRequest, cost: number): string {
  const url = requestUrl(request);
  const sent = request.body === undefined ? '' : ` ${JSON.stringify(request.body)}`;
  return `call  ${request.method} ${url.pathname}${url.search}${sent}  (${cost === 0 ? 'free' : credits(cost)})`;
}

/**
 * Says to run again only for the reports a later run can get. A refused request, or a report with no audience, gives
 * the same answer next time, so for those it says what to do with the creator instead.
 */
function reportFailureLine(reportErrors: ReportsOutcome['reportErrors'], suggestRetry: boolean): string {
  const askAgain = reportErrors.filter((error) => error.askAgain).length;
  const final = reportErrors.length - askAgain;
  const them = (n: number) => (n === 1 ? 'it' : 'them');
  const retry = suggestRetry ? ` Use the command below to ask for ${them(askAgain)}.` : '';
  return compact([
    final > 0 &&
      `${count(final, 'report')} cannot give the shares, and a rerun gets the same answer: leave ${final === 1 ? 'that creator' : 'those creators'} out of the shortlist, or check ${them(final)} by hand on the platform.`,
    askAgain > 0 && `${count(askAgain, 'report')} got no answer, a server error or "retry later".${retry}`,
  ]).join(' ');
}
