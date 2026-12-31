import { countBy, groupBy, mapValues, partition, uniqBy } from 'lodash-es';

import { type CreditBudgetExceededError, ModashApiError, NoAnswerError, stopsTheRun } from './modash/errors.js';
import type { Account, MatchedEmail, ModashReads } from './modash/reads.js';
import type { ResultsFile } from './results.js';

export type { Account };

/** What the lookup knows about one email. */
export interface EmailResult {
  email: string;
  /** The day and time the API answered. The result is deleted once it is older than the retention period. */
  checkedAt: string;
  /** Candidate accounts: they list the email, which does not prove who owns them. Empty when no creator account lists it. */
  accounts: Account[];
  /** What a person must check before a match is stored. Null only when no account lists the email. */
  review: string | null;
}

interface LookupOptions {
  emails: string[];
  reads: ModashReads;
  /** How many emails the next call can hold. Asked before each call, so the calls can shrink as the budget runs down. */
  callSize: () => number;
  results: ResultsFile;
  onBatch?: (results: EmailResult[]) => void;
  /** Asked before each call. True ends the run there, with everything answered so far recorded. */
  shouldStop?: () => boolean;
  /** Dates each result. */
  now?: () => Date;
}

export interface LookupOutcome {
  /** Emails already in the results file, so not sent again. */
  skipped: number;
  checked: number;
  matched: number;
  /** Matches with several accounts on one platform, or with no account the tool can show. */
  unclear: number;
  /** Emails that were not sent, or whose call failed. A rerun sends them. */
  notChecked: number;
  /** Matches the API returned that are not an email in the call, a match with no email included. They are charged, and no result can be written for them. */
  notInCall: number;
  errors: string[];
  stoppedBy?: CreditBudgetExceededError | ModashApiError | NoAnswerError;
  /** The run stopped because this many calls in a row got no usable answer. */
  failedInARow?: number;
  /** The user asked the run to stop. */
  interrupted?: boolean;
}

/** This many calls in a row with no answer, a 429 or a server error is an outage, so the run stops and leaves the rest for a rerun. */
const MAX_FAILED_IN_A_ROW = 3;

const isOutage = (error: ModashApiError | NoAnswerError): boolean =>
  error instanceof NoAnswerError || error.status === 429 || error.status >= 500;

/** Checks the emails in list order, one call per batch, and records each batch as its answer comes back. */
export async function lookUp({ emails, reads, callSize, results, onBatch, shouldStop, now = () => new Date() }: LookupOptions): Promise<LookupOutcome> {
  const todo = emails.filter((email) => !results.checked.has(email));
  const outcome: LookupOutcome = { skipped: emails.length - todo.length, checked: 0, matched: 0, unclear: 0, notChecked: 0, notInCall: 0, errors: [] };

  const rest = () => todo.length - outcome.checked;
  let failedInARow = 0;

  for (let next = 0; next < todo.length; ) {
    if (shouldStop?.()) {
      return { ...outcome, notChecked: rest(), interrupted: true };
    }
    // At least one email, so a budget that cannot cover it stops the run at the client's budget check.
    const batch = todo.slice(next, next + Math.max(1, callSize()));
    next += batch.length;
    let matches: MatchedEmail[];
    try {
      matches = await reads.searchEmails(batch);
    } catch (error) {
      if (stopsTheRun(error)) {
        return { ...outcome, notChecked: rest(), stoppedBy: error };
      }
      if (!(error instanceof ModashApiError) && !(error instanceof NoAnswerError)) {
        throw error;
      }
      outcome.errors.push(error.message);
      failedInARow = isOutage(error) ? failedInARow + 1 : 0;
      if (failedInARow === MAX_FAILED_IN_A_ROW) {
        return { ...outcome, notChecked: rest(), stoppedBy: error, failedInARow };
      }
      continue;
    }
    failedInARow = 0;
    const found = accountsByEmail(matches);
    const batchResults = batch.map((email) => resultOf(email, found[email], now().toISOString()));
    results.record(batchResults);
    onBatch?.(batchResults);
    outcome.checked += batchResults.length;
    outcome.matched += batchResults.filter(isMatch).length;
    outcome.unclear += batchResults.filter(isUnclear).length;
    outcome.notInCall += matches.filter(({ email }) => email === null || !batch.includes(email)).length;
  }
  return { ...outcome, notChecked: rest() };
}

/** The API matched the email. Its accounts can still be empty: see `reviewOf`. */
export const isMatch = (result: EmailResult): boolean => result.accounts.length > 0 || result.review !== null;

export const isUnclear = (result: EmailResult): boolean => isMatch(result) && result.review !== VERIFY;

/** The accounts email search returned, by email. The schema already put each email in lower case and dropped other platforms. */
export const accountsByEmail = (matches: MatchedEmail[]): Record<string, Account[]> =>
  mapValues(groupBy(matches.filter(({ email }) => email !== null), 'email'), (group) => {
    // Two accounts with nothing to tell them apart stay two, so a shared address still shows as shared.
    const [known, unknown] = partition(
      group.flatMap((match) => match.accounts),
      (account) => identityOf(account) !== null,
    );
    return [...uniqBy(known, (account) => `${account.platform}:${identityOf(account)}`), ...unknown];
  });

const identityOf = (account: Account): string | null => account.userId ?? account.username ?? account.url;

/** `accounts` is undefined when the API did not match the email. */
const resultOf = (email: string, accounts: Account[] | undefined, checkedAt: string): EmailResult => ({
  email,
  checkedAt,
  accounts: accounts ?? [],
  review: accounts === undefined ? null : reviewOf(accounts),
});

const VERIFY = 'verify the association before storing: the accounts list this email, which does not prove who owns them';

/** What a person must check before a matched email's accounts are stored. */
export function reviewOf(accounts: Account[]): string {
  if (accounts.length === 0) {
    return 'the API matched this email, but returned no Instagram, TikTok or YouTube account for it';
  }
  // When two accounts on one platform list the email, the email alone cannot say which account is the contact's.
  const shared = Object.entries(countBy(accounts, 'platform'))
    .filter(([, count]) => count > 1)
    .map(([platform, count]) => `${count} ${platform} accounts`);
  return shared.length > 0 ? `${shared.join(' and ')} list this email` : VERIFY;
}
