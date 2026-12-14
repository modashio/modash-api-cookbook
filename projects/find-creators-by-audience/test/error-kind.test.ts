import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classify, type ErrorKind, rerunHelps, stopsTheRun } from '../src/error-kind.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from '../src/modash/errors.js';
import { StoreWriteError } from '../src/store.js';

const api = (status: number, code?: string) => new ModashApiError('instagram/search', status, code, '');

describe('the kind of an error', () => {
  it('gives one kind for each error the run can meet', () => {
    const cases: [unknown, ErrorKind][] = [
      [new CreditBudgetExceededError(1, 1), 'budget'],
      [new StoreWriteError('results.jsonl', new Error('disk full')), 'store'],
      [new NoAnswerError('instagram/search', new Error('timed out')), 'outage'],
      [api(200, 'unexpected_response'), 'unreadable'],
      [api(401), 'fix-first'],
      [api(403), 'fix-first'],
      [api(400, 'api_token_invalid'), 'fix-first'],
      [api(400, 'not_enough_credits'), 'fix-first'],
      [api(400, 'feature_not_available'), 'fix-first'],
      [api(503, 'retry_later'), 'retry-later'],
      [api(429), 'outage'],
      [api(500), 'outage'],
      [api(404, 'not_found'), 'refused'],
    ];
    for (const [error, kind] of cases) {
      assert.equal(classify(error), kind, String(error));
    }
  });

  it('gives no kind to an error that is not from the API or the results file, so a bug is not read as a failed call', () => {
    assert.equal(classify(new TypeError('a bug')), undefined);
    assert.equal(classify(undefined), undefined);
  });

  it('stops the run only where every later call fails too, or the plan no longer holds', () => {
    const stopping = (['budget', 'fix-first', 'unreadable', 'store', 'outage', 'retry-later', 'refused'] as const).filter(stopsTheRun);
    assert.deepEqual(stopping, ['budget', 'fix-first', 'unreadable', 'store']);
  });

  it('says to run again only where a later run can get what this one did not', () => {
    const helping = (['budget', 'fix-first', 'unreadable', 'store', 'outage', 'retry-later', 'refused'] as const).filter(rerunHelps);
    assert.deepEqual(helping, ['store', 'outage', 'retry-later']);
  });
});
