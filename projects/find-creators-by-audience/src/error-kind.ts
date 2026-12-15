import { CreditBudgetExceededError, ModashApiError, NoAnswerError, RequestCancelledError } from './modash/errors.js';
import { StoreWriteError } from './store.js';

/**
 * What the run does after a failed call or write:
 * - `stop`: end the run. Later calls cannot help, or the plan no longer holds.
 * - `fix-first`: end the run. Every later call fails the same way until the user fixes the cause.
 * - `item-retry`: fail this one report and go on. A later run can get it.
 * - `item-final`: fail this one report and go on. A later run gets the same answer.
 */
export type Action = 'stop' | 'fix-first' | 'item-retry' | 'item-final';

export interface Verdict {
  readonly action: Action;
  /** The same command, run again later, can get what this call did not. */
  readonly rerunHelps: boolean;
  /** No answer, a 429 or a server error. Only these count toward the failures in a row that stop a run. */
  readonly outage: boolean;
}

export type KnownError = CreditBudgetExceededError | ModashApiError | NoAnswerError | RequestCancelledError | StoreWriteError;

/** The next call could go over --max-credits, or an answer the tool cannot read broke the cost plan. */
const STOP: Verdict = { action: 'stop', rerunHelps: false, outage: false };
/** A paid answer, or how far the run got, could not be saved. The command's rerun line says when a rerun pays for it again. */
const STORE: Verdict = { action: 'stop', rerunHelps: true, outage: false };
/** A refused token, no credits left, or a plan without the endpoint. */
const FIX_FIRST: Verdict = { action: 'fix-first', rerunHelps: false, outage: false };
const OUTAGE: Verdict = { action: 'item-retry', rerunHelps: true, outage: true };
/** A report whose audience is not ready yet. It says nothing about the next creator. */
const RETRY_LATER: Verdict = { action: 'item-retry', rerunHelps: true, outage: false };
/** The API refused this one call. */
const REFUSED: Verdict = { action: 'item-final', rerunHelps: false, outage: false };

/** Codes after which every later call fails too. */
const FIX_FIRST_CODES = new Set(['api_token_invalid', 'not_enough_credits', 'feature_not_available']);

/**
 * The one place that decides what an error means for the run. Any error that is not a KnownError gets undefined:
 * that one is a bug, and the run lets it throw.
 */
export function classify(error: KnownError): Verdict;
export function classify(error: unknown): Verdict | undefined;
export function classify(error: unknown): Verdict | undefined {
  if (error instanceof CreditBudgetExceededError || error instanceof RequestCancelledError) {
    return STOP;
  }
  if (error instanceof StoreWriteError) {
    return STORE;
  }
  if (error instanceof NoAnswerError) {
    return OUTAGE;
  }
  if (!(error instanceof ModashApiError)) {
    return undefined;
  }
  if (error.code === 'unexpected_response') {
    return STOP;
  }
  if (error.status === 401 || error.status === 403 || (error.code !== undefined && FIX_FIRST_CODES.has(error.code))) {
    return FIX_FIRST;
  }
  if (error.code === 'retry_later') {
    return RETRY_LATER;
  }
  return error.status === 429 || error.status >= 500 ? OUTAGE : REFUSED;
}

export const isKnown = (error: unknown): error is KnownError => classify(error) !== undefined;

/** True when the error ends the whole run. The other actions fail one report, and the run goes on to the next. */
export const stopsTheRun = ({ action }: Verdict): boolean => action === 'stop' || action === 'fix-first';
