import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { exitOf, FIX_FIRST } from '../src/exit.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from '../src/modash/errors.js';
import { StoreWriteError } from '../src/store.js';

const RERUN = 'Run the same command again.';
const api = (status: number, code?: string) => new ModashApiError('instagram/search', status, code, '');

describe('the exit code and the next step of a run', () => {
  it('gives one exit code and one next step for each way a run ends', () => {
    const cases: [Parameters<typeof exitOf>[0], ReturnType<typeof exitOf>][] = [
      [{}, { code: 0, next: undefined }],
      [{ itemsLeft: true }, { code: 1, next: undefined }],
      [{ interrupted: true }, { code: 130, next: RERUN }],
      [{ interrupted: true, stoppedBy: api(200, 'unexpected_response') }, { code: 130, next: undefined }],
      [{ interrupted: true, stoppedBy: api(401) }, { code: 130, next: RERUN }],
      [{ stoppedBy: api(401) }, { code: 1, next: FIX_FIRST }],
      [{ stoppedBy: new NoAnswerError('instagram/search', new Error('timed out')) }, { code: 1, next: RERUN }],
      [{ stoppedBy: new StoreWriteError('results.jsonl', new Error('disk full')) }, { code: 1, next: RERUN }],
      [{ stoppedBy: api(503, 'retry_later'), failedInARow: 3 }, { code: 1, next: RERUN }],
      [{ stoppedBy: new CreditBudgetExceededError(1, 1) }, { code: 1, next: undefined }],
      [{ stoppedBy: api(200, 'unexpected_response') }, { code: 1, next: undefined }],
    ];
    for (const [end, exit] of cases) {
      assert.deepEqual(exitOf(end, RERUN), exit, JSON.stringify(end));
    }
  });

  it('gives no next step when the command has no rerun line', () => {
    assert.deepEqual(exitOf({ stoppedBy: api(500) }, undefined), { code: 1, next: undefined });
  });
});
