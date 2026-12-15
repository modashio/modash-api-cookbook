import { round2 } from '../numbers.js';
import { reason } from '../reason.js';

/** Codes after which every later call fails too, so a run should stop rather than log each one. */
const FATAL_CODES = new Set(['api_token_invalid', 'not_enough_credits', 'feature_not_available', 'unexpected_response']);

/**
 * Codes from the API reference's error list that are about the one account asked for. A 403 with one of them refuses
 * that creator's report, not every later call.
 */
const ACCOUNT_CODES = new Set(['account_not_found', 'account_removed', 'empty_audience', 'handle_not_found', 'private_account']);

/** Codes from the API reference's error list for a server that failed this time. The list gives no status for them, so they are read whatever the status. */
const SERVER_CODES = new Set(['internal_server_error', 'request_timeout']);

/** A 401 or 402 meets every later call. So does a 403, unless its code says it is about one account. */
export const isFatalAnswer = (status: number, code: string | undefined): boolean =>
  status === 401 || status === 402 || (status === 403 && !(code !== undefined && ACCOUNT_CODES.has(code))) || (code !== undefined && FATAL_CODES.has(code));

/** A rate limit or a server error, by its status or by its code: it can pass. */
export const mayPassAnswer = (status: number, code: string | undefined): boolean => status === 429 || status >= 500 || (code !== undefined && SERVER_CODES.has(code));

/**
 * Whether the client sends the same call again in this run. One rule with `rerunHelps`, except `retry_later`: the API
 * asks for that retry in a few hours, so only a later run asks again.
 */
export const retriesNow = (status: number, code: string | undefined): boolean => !isFatalAnswer(status, code) && mayPassAnswer(status, code) && code !== 'retry_later';

export class ModashApiError extends Error {
  constructor(
    path: string,
    readonly status: number,
    /** Branch on this, not on `message`, as the repository README says. */
    readonly code: string | undefined,
    detail: string,
  ) {
    super(`${path}: HTTP ${status}${code ? ` ${code}` : ''}${detail ? ` ${detail}` : ''}`);
    this.name = 'ModashApiError';
  }

  get isFatal(): boolean {
    return isFatalAnswer(this.status, this.code);
  }

  get mayPass(): boolean {
    return mayPassAnswer(this.status, this.code);
  }

  /**
   * A rate limit or a server error can pass, so the same call may work on a rerun. Any other error is the API
   * refusing the call for what it asked, and it would refuse it again.
   */
  get rerunHelps(): boolean {
    return !this.isFatal && this.mayPass;
  }

  /**
   * The API refused the report because of the one account asked for, by a code from that list. Only this answer is
   * saved and skipped on later runs. Any other refusal, such as a 400 `bad_request`, is asked for again.
   */
  get refusesTheAccount(): boolean {
    return !this.isFatal && !this.mayPass && this.code !== undefined && ACCOUNT_CODES.has(this.code);
  }
}

/** The request was sent and no answer came back: a timeout or a dropped connection. The API may still have run it. */
export class NoAnswerError extends Error {
  constructor(path: string, cause: unknown) {
    super(`${path}: no answer (${reason(cause)})`, { cause });
    this.name = 'NoAnswerError';
  }
}

export class CreditBudgetExceededError extends Error {
  constructor(budget: number, spent: number) {
    super(
      `the next call could take this run over its budget of ${budget} credits (spent or set aside ${round2(spent)}).`,
    );
    this.name = 'CreditBudgetExceededError';
  }
}

/** Mock mode was asked for a call this project does not make. This is a bug, not an API answer, so nothing catches it. */
export class MockDataMissingError extends Error {
  constructor(call: string) {
    super(`the mock data has no answer for "${call}"`);
    this.name = 'MockDataMissingError';
  }
}

export function stopsTheRun(error: unknown): error is CreditBudgetExceededError | ModashApiError {
  return error instanceof CreditBudgetExceededError || (error instanceof ModashApiError && error.isFatal);
}
