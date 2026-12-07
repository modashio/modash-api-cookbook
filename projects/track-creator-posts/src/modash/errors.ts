/** Codes after which every later call fails too, so a run should stop rather than log each one. */
const FATAL_CODES = new Set(['api_token_invalid', 'not_enough_credits', 'feature_not_available']);

export class ModashApiError extends Error {
  constructor(
    path: string,
    readonly status: number,
    /** Branch on this, not on `message`: Modash changes messages without notice. */
    readonly code: string | undefined,
    detail: string,
  ) {
    super(`${path}: HTTP ${status}${code ? ` ${code}` : ''}${detail ? ` ${detail}` : ''}`);
    this.name = 'ModashApiError';
  }

  get isFatal(): boolean {
    return this.status === 401 || this.status === 403 || (this.code !== undefined && FATAL_CODES.has(this.code));
  }

  /** The API refused this request for what it asked, so the same request would be refused again. */
  get isRefusal(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 429;
  }
}

/** The request was sent and no answer came back: a timeout or a dropped connection. The API may still have run it. */
export class NoAnswerError extends Error {
  constructor(path: string, cause: unknown) {
    super(`${path}: no answer (${cause instanceof Error ? cause.message : String(cause)})`, { cause });
    this.name = 'NoAnswerError';
  }
}

export class RequestBudgetExceededError extends Error {
  /** `needs` is what the next step can take when that is more than one request. */
  constructor(budget: number, needs = 1) {
    const step = needs === 1 ? 'the next request' : `the next creator, who can take up to ${needs} requests`;
    super(`this run's budget of ${budget} ${budget === 1 ? 'request' : 'requests'} does not cover ${step}. Raise --max-requests or MODASH_REQUEST_BUDGET to go on.`);
    this.name = 'RequestBudgetExceededError';
  }
}

/** Mock mode was asked for a call this project does not make. This is a bug, not an API answer, so nothing catches it. */
export class MockDataMissingError extends Error {
  constructor(call: string) {
    super(`the mock data has no answer for "${call}"`);
    this.name = 'MockDataMissingError';
  }
}

export function stopsTheRun(error: unknown): error is RequestBudgetExceededError | ModashApiError {
  return error instanceof RequestBudgetExceededError || (error instanceof ModashApiError && error.isFatal);
}
