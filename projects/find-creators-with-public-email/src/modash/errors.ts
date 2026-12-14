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

  /** A 401 or 402 meets every later call. So does a 403, unless its code says it is about one account. */
  get isFatal(): boolean {
    const refusesTheAccount = this.status === 403 && !(this.code !== undefined && ACCOUNT_CODES.has(this.code));
    return this.status === 401 || this.status === 402 || refusesTheAccount || (this.code !== undefined && FATAL_CODES.has(this.code));
  }

  /** A rate limit or a server error, by its status or by its code: it can pass. */
  get mayPass(): boolean {
    return this.status === 429 || this.status >= 500 || (this.code !== undefined && SERVER_CODES.has(this.code));
  }

  /**
   * A rate limit or a server error can pass, so the same call may work on a rerun. Any other error is the API
   * refusing the call for what it asked, and it would refuse it again.
   */
  get rerunHelps(): boolean {
    return !this.isFatal && this.mayPass;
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
      `the next call could take this run over its budget of ${budget} credits (spent or set aside ${round2(spent)}). ` +
        'Raise --max-credits or MODASH_CREDIT_BUDGET to go on.',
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
