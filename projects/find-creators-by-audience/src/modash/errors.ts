import { reason } from '../error-message.js';
import { round2 } from '../numbers.js';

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
}

/** The request was sent and no answer came back: a timeout or a dropped connection. The API may still have run it. */
export class NoAnswerError extends Error {
  constructor(path: string, cause: unknown) {
    super(`${path}: no answer (${reason(cause)})`, { cause });
    this.name = 'NoAnswerError';
  }
}

export class RequestCancelledError extends Error {
  constructor() {
    super('Stopped before sending the next request.');
  }
}

export class CreditBudgetExceededError extends Error {
  constructor(budget: number, spent: number) {
    super(
      `the next call could take this run over its budget of ${budget} credits (spent or held ${round2(spent)}). ` +
        'Run the same command again with the same budget to continue from saved progress.',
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
