import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from './modash/errors.js';
import { StoreWriteError } from './store.js';

/**
 * What a failed call or write means for the run. `classify` is the one place that decides it:
 * - `budget`: the next call could go over --max-credits.
 * - `fix-first`: every later call fails too, such as a refused token or no credits left.
 * - `unreadable`: an answer the tool cannot read, so its cost plan no longer holds.
 * - `store`: a paid answer could not be written to the results file.
 * - `outage`: no answer, a 429 or a server error. A later run can get it.
 * - `retry-later`: a report whose audience is not ready yet. A later run can get it.
 * - `refused`: the API refused this one call. A later run gets the same answer.
 */
export type ErrorKind = 'budget' | 'fix-first' | 'unreadable' | 'store' | 'outage' | 'retry-later' | 'refused';

export type KnownError = CreditBudgetExceededError | ModashApiError | NoAnswerError | StoreWriteError;

/** Codes after which every later call fails too. */
const FIX_FIRST_CODES = new Set(['api_token_invalid', 'not_enough_credits', 'feature_not_available']);

/** The kind of a known error, or undefined for any other error: that one is a bug, and the run lets it throw. */
export function classify(error: unknown): ErrorKind | undefined {
  if (error instanceof CreditBudgetExceededError) {
    return 'budget';
  }
  if (error instanceof StoreWriteError) {
    return 'store';
  }
  if (error instanceof NoAnswerError) {
    return 'outage';
  }
  if (!(error instanceof ModashApiError)) {
    return undefined;
  }
  if (error.code === 'unexpected_response') {
    return 'unreadable';
  }
  if (error.status === 401 || error.status === 403 || (error.code !== undefined && FIX_FIRST_CODES.has(error.code))) {
    return 'fix-first';
  }
  // A 503 `retry_later` is the API saying one creator's audience is not ready. It says nothing about the next creator.
  if (error.code === 'retry_later') {
    return 'retry-later';
  }
  return error.status === 429 || error.status >= 500 ? 'outage' : 'refused';
}

export const isKnown = (error: unknown): error is KnownError => classify(error) !== undefined;

/** True when the error ends the whole run. The other kinds fail one report, and the run goes on to the next. */
export const stopsTheRun = (kind: ErrorKind): boolean => kind === 'budget' || kind === 'fix-first' || kind === 'unreadable' || kind === 'store';

/** True when the same command, run again later, can get what this call did not. */
export const rerunHelps = (kind: ErrorKind): boolean => kind === 'outage' || kind === 'retry-later' || kind === 'store';
