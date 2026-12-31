import { compact, partition, sumBy } from 'lodash-es';

import { type CollectOutcome, type PageOutcome, type ReportFailure } from './collect.js';
import { accountsText, type Contact } from './contact-list.js';
import { type Creator, handleOf } from './creators.js';
import { type ModashClient, type ModashRequest, requestUrl } from './modash/client.js';
import { MAX_SEARCH_PAGES, REPORT_COST, SEARCH_PAGE_HOLD, SEARCH_PAGE_SIZE } from './modash/reads.js';
import { number, round2 } from './numbers.js';
import type { Platform } from './platforms.js';
import { type Picks, pickKey } from './picks.js';
import type { Deleted } from './retention.js';
import { pagesFor, progressCost, type SearchProgress } from './progress.js';

/** What the run cost. The tool cannot tell what a call with no clear answer cost, so its hold is shown apart. */
export function creditsLine(client: ModashClient): string {
  const confirmed = round2(client.spent - client.unconfirmed);
  const held = round2(client.unconfirmed);
  return held > 0
    ? `Credits this run: ${confirmed}, and up to ${held} more for calls that got no clear answer.`
    : `Credits this run: ${confirmed}.`;
}

/**
 * Whether the API charged the calls with no clear answer, from the account's `billing.credits` read before and after
 * the run. The tool shows the change and does not guess at other use of the same token.
 */
export function balanceLine(client: Pick<ModashClient, 'spent' | 'unconfirmed'>, before: number | undefined, after: number | undefined): string {
  if (before === undefined || after === undefined) {
    const which = before === undefined && after === undefined ? 'before or after' : before === undefined ? 'before' : 'after';
    return `Could not read billing.credits from GET /v1/user/info ${which} the run. Check your credit balance before you run again.`;
  }
  const change = round2(after - before);
  const moved = change === 0 ? 'no change' : `${number(Math.abs(change))} ${change < 0 ? 'lower' : 'higher'}`;
  return (
    `billing.credits was ${number(round2(before))} before this run and ${number(round2(after))} after it: ${moved}, ` +
    `for ${credits(client.spent - client.unconfirmed)} of answered calls and up to ${round2(client.unconfirmed)} more for calls that got no clear answer. ` +
    'Anything else that uses the same token in that time changes it too.'
  );
}

export const count = (n: number, noun: string, nouns = `${noun}s`) => `${number(n)} ${n === 1 ? noun : nouns}`;
export const credits = (n: number) => `${number(round2(n))} ${n === 1 ? 'credit' : 'credits'}`;

/** What a run costs on real creators when no page comes back short. */
export const plannedCredits = (platforms: number, creators: number, picked: number): number => platforms * pagesFor(creators) * SEARCH_PAGE_HOLD + picked * REPORT_COST;

/**
 * The plan, said before the first paid call, from what earlier runs saved: saved pages and reports are free, and only
 * the rest is planned. The budget is the ceiling: a short page means one more, only while the budget also covers the reports.
 */
export function planLine(platforms: Platform[], creators: number, picked: number, budget: number, progress: SearchProgress[], canAfford: (credits: number) => boolean): string {
  const saved = sumBy(progress, (p) => p.savedPages + p.kept + p.refused);
  if (saved > 0) {
    return savedPlanLine(progress, budget, canAfford);
  }
  const pages = pagesFor(creators);
  const most = plannedCredits(platforms.length, creators, picked);
  const [only, ...others] = platforms;
  const where = only !== undefined && others.length === 0 ? `On ${only}` : `On each of ${count(platforms.length, 'platform')}`;
  const over = canAfford(most) ? '' : ' The run stops before the call that would go over.';
  const reports = picked === 0 ? 'and buys no report' : `and ${platforms.length > 1 ? 'in all ' : ''}buys up to ${count(picked, 'report')} (${credits(REPORT_COST)} each)`;
  return (
    `${where}, this run reads ${count(pages, 'page')} of ${SEARCH_PAGE_SIZE} results (${SEARCH_PAGE_HOLD} credits a full page), more if a page comes back short, ` +
    `${reports}: ${credits(most)} if no page comes back short. Its budget is ${credits(budget)}, the most it can spend.${over}`
  );
}

function savedPlanLine(progress: SearchProgress[], budget: number, canAfford: (credits: number) => boolean): string {
  const total = (key: keyof Omit<SearchProgress, 'platform' | 'missing'>) => sumBy(progress, key);
  const most = round2(sumBy(progress, progressCost));
  const refused = total('refused') > 0 ? `, and ${count(total('refused'), 'report')} the API refused because of the account, which this search skips` : '';
  const saved = `Saved by earlier runs and free now: ${count(total('savedPages'), 'page')} and ${count(total('kept'), 'report')}${refused}.`;
  if (most === 0) {
    return `${saved} That is everything this search asks for, so this run sends no paid call.`;
  }
  const over = canAfford(most) ? '' : ' The run stops before the call that would go over.';
  const pages = total('newPages') > 0 && `${count(total('newPages'), 'page')} of ${SEARCH_PAGE_SIZE} results (${SEARCH_PAGE_HOLD} credits a full page), more if a page comes back short`;
  const reports = total('toBuy') > 0 && `up to ${count(total('toBuy'), 'report')} (${credits(REPORT_COST)} each)`;
  return (
    `${saved} Still to buy: ${compact([pages, reports]).join(', and ')}: ${credits(most)}${total('newPages') === 0 ? '' : ' if no page comes back short'}. Its budget is ${credits(budget)}, the most it can spend.${over}`
  );
}

export function pageLines({ page, total, creators }: PageOutcome): string {
  const head = page === 0 ? [`The API counts ${count(total, 'result')} for this search.`] : [];
  const rows = creators.map((creator) => `${String(creator.rank).padStart(4)}  ${handleOf(creator).padEnd(26)} ${(creator.followers === null ? '' : number(creator.followers)).padStart(11)}`);
  return [...head, ...rows].join('\n');
}

export function reportLine(creator: Creator, from: 'bought' | 'kept'): string {
  const source = from === 'kept' ? ' (saved by an earlier run)' : '';
  const emails = creator.emails === null || creator.emails.length === 0 ? 'no address available' : creator.emails.join(', ');
  const skipped = creator.notAnEmail > 0 ? `; ${count(creator.notAnEmail, 'email contact')} that ${creator.notAnEmail === 1 ? 'is' : 'are'} not a clear address, left out` : '';
  const unread = creator.unreadableContacts > 0 ? `; ${count(creator.unreadableContacts, 'contact')} the tool cannot read, left out` : '';
  return `report ${handleOf(creator)}${source}: ${emails}${skipped}${unread}`;
}

/** One platform's totals. In mock mode nothing is bought, so its reports are "read". */
export function outcomeSummary(outcome: CollectOutcome, wanted: number, picks: Picks, mock: boolean): string {
  const { creators, pagesRead, pagesSaved, withoutUserId, unreadable, repeated, reportsBought, reportsKept, reportErrors, pagingStop } = outcome;
  const reported = compact(creators.filter((creator) => picks.has(pickKey(creator))).map((creator) => creator.emails));
  const withEmail = reported.filter((emails) => emails.length > 0).length;
  const lines = compact([
    pagesSaved > 0 && pagesRead === 0 && `Read ${count(pagesSaved, 'page')} saved by an earlier run, free now: ${count(creators.length, 'creator')}.`,
    pagesSaved > 0 && pagesRead > 0 && `Read ${count(pagesRead + pagesSaved, 'page')}, ${number(pagesSaved)} of them saved by an earlier run and free now: ${count(creators.length, 'creator')}.`,
    pagesSaved === 0 && pagesRead > 0 && `Read ${count(pagesRead, 'page')}: ${count(creators.length, 'creator')}.`,
    withoutUserId > 0 && `${count(withoutUserId, 'result')} had no usable userId and ${withoutUserId === 1 ? 'was' : 'were'} left out. Each is still charged.`,
    unreadable > 0 && `${count(unreadable, 'result')} could not be read and ${unreadable === 1 ? 'was' : 'were'} left out. Each is still charged.`,
    repeated > 0 && `${count(repeated, 'result')} repeated a creator already returned and ${repeated === 1 ? 'was' : 'were'} left out. Each is still charged.`,
    pagingStop !== undefined && `${PAGING_STOPS[pagingStop]}, so the search stopped with ${count(creators.length, 'creator')}, fewer than the ${number(wanted)} asked for.`,
    reportsBought + reportsKept > 0 &&
      `Reports: ${number(reportsBought)} ${mock ? 'read' : 'bought'}${reportsKept > 0 ? `, ${number(reportsKept)} kept from an earlier run` : ''}. ${withEmail} of ${number(reported.length)} ${withEmail === 1 ? 'lists' : 'list'} an email.`,
  ]);
  return [...lines, ...failureLines(reportErrors)].join('\n');
}

const PAGING_STOPS: Record<NonNullable<CollectOutcome['pagingStop']>, string> = {
  budget: 'The budget would not cover another page and the reports still to buy',
  'no-more-results': "The API's count says no more results remain",
  'page-limit': `The search reached page ${MAX_SEARCH_PAGES - 1}, the last one the API pages to`,
};

/**
 * The failed reports, in four groups: the ones a rerun can get, the ones the API refused for a reason that is not about
 * the account, the ones it refused for the account on this run, and the refusals an earlier run saved.
 */
function failureLines(failures: ReportFailure[]): string[] {
  const [retry, notRetry] = partition(failures, 'rerunHelps');
  const [refusedAll, rejected] = partition(notRetry, 'refused');
  const [earlier, refused] = partition(refusedAll, 'earlier');
  const later = retry.some((failure) => failure.retryLater) ? ' For retry_later, the API says to try again in a few hours.' : '';
  const them = (n: number) => (n === 1 ? 'it' : 'them');
  return [
    ...(retry.length > 0 ? [`${count(retry.length, 'report')} failed. A rerun asks for ${them(retry.length)} again.${later}`] : []),
    ...retry.map(({ line }) => `  error: ${line}`),
    ...(rejected.length > 0
      ? [`The API refused the request for ${count(rejected.length, 'report')} for a reason that is not about the account. A rerun asks for ${them(rejected.length)} again, and gets the same answer until the cause is fixed.`]
      : []),
    ...rejected.map(({ line }) => `  error: ${line}`),
    ...(refused.length > 0
      ? [`The API refused the request for ${count(refused.length, 'report')} because of the account, so this search skips ${them(refused.length)} on later runs. ${refused.length === 1 ? 'That creator is' : 'Those creators are'} not in the contact list.`]
      : []),
    ...refused.map(({ line }) => `  error: ${line}`),
    ...(earlier.length > 0
      ? [`An earlier run saved the API's refusal of ${count(earlier.length, 'report')} because of the account, so nothing was sent for ${them(earlier.length)}. ${earlier.length === 1 ? 'That creator is' : 'Those creators are'} not in the contact list.`]
      : []),
    ...earlier.map(({ line }) => `  error: ${line}`),
  ];
}

/** An argument as a shell reads it back: bare when it is safe, else in single quotes. */
const shellWord = (arg: string): string => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

/** A command the user can paste as it is. */
export const command = (words: string[]): string => words.map(shellWord).join(' ');

/**
 * The arguments of the same search with its budget written out. A budget from MODASH_CREDIT_BUDGET or the default is
 * not in `again`, and a pasted command must not fall back to another one. A --max-credits the user typed stays as typed.
 */
export const withBudget = (again: string[], budget: number): string[] => (again.includes('--max-credits') ? again : [...again, '--max-credits', String(budget)]);

/** What a retention pass took out. */
export const deletedLine = ({ records, files }: Deleted, days: number): string =>
  records + files === 0 ? `nothing saved is older than ${count(days, 'day')}.` : `Deleted ${count(records, 'record')} and ${count(files, 'saved file')} older than ${count(days, 'day')}.`;

/** Picked creators no report can be bought for, because the search did not return them. */
export function missingLines(progress: SearchProgress[]): string[] {
  const missing = progress.flatMap((p) => p.missing);
  return missing.length === 0 ? [] : [`Not among the candidates this search lists, so no report is bought: ${missing.join(', ')}. Check the handle, or raise --creators.`];
}

export function contactLines(contacts: Contact[]): string {
  if (contacts.length === 0) {
    return '';
  }
  const rows = contacts.flatMap((contact) => [
    `  ${contact.email.padEnd(26)} ${accountsText(contact)}`,
    ...contact.check.map((check) => `  ${''.padEnd(26)} check by hand: ${check}`),
  ]);
  return ['\nContact list', ...rows].join('\n');
}

export function totalsLine(creators: Creator[], contacts: Contact[], shown: string | undefined): string {
  const reported = compact(creators.map((creator) => creator.emails));
  if (reported.length === 0) {
    return `No report came back, so the contact list is empty.${shown ? ` Contact list in ${shown}.` : ''}`;
  }
  const shared = contacts.filter((contact) => contact.accounts.length > 1).length;
  const noEmail = reported.filter((emails) => emails.length === 0).length;
  const toCheck = contacts.filter((contact) => contact.check.length > 0).length;
  return compact([
    `${count(contacts.length, 'address', 'addresses')} from ${count(reported.length, 'report')}.`,
    shared > 0 && `${count(shared, 'address', 'addresses')} ${shared === 1 ? 'is listed by more than one account, and is still one row.' : 'are listed by more than one account, and are still one row each.'}`,
    noEmail > 0 && `${count(noEmail, 'report')} had no address available and ${noEmail === 1 ? 'is' : 'are'} not in the contact list.`,
    toCheck > 0 && `${count(toCheck, 'address', 'addresses')} to check by hand.`,
    shown && `Contact list in ${shown}.`,
  ]).join(' ');
}

/** One API call as find-example prints it: the request, then what it costs on a run with a token. */
export function callLine(request: ModashRequest, cost: number): string {
  const url = requestUrl(request);
  const sent = request.body === undefined ? '' : ` ${JSON.stringify(request.body)}`;
  return `call  ${request.method} ${url.pathname}${url.search}${sent}  (${cost === 0 ? 'free' : credits(cost)})`;
}
