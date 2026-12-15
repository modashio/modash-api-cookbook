import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Action, classify, stopsTheRun } from '../src/error-kind.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from '../src/modash/errors.js';
import { StoreWriteError } from '../src/store.js';

const api = (status: number, code?: string) => new ModashApiError('instagram/search', status, code, '');

describe('what the run does after an error', () => {
  it('gives one action for each error the run can meet, and says when a rerun helps and when it counts as an outage', () => {
    const cases: [unknown, Action, { rerunHelps: boolean; outage: boolean }][] = [
      [new CreditBudgetExceededError(1, 1), 'stop', { rerunHelps: false, outage: false }],
      [api(200, 'unexpected_response'), 'stop', { rerunHelps: false, outage: false }],
      [new StoreWriteError('results.jsonl', new Error('disk full')), 'stop', { rerunHelps: true, outage: false }],
      [api(401), 'fix-first', { rerunHelps: false, outage: false }],
      [api(403), 'fix-first', { rerunHelps: false, outage: false }],
      [api(400, 'api_token_invalid'), 'fix-first', { rerunHelps: false, outage: false }],
      [api(400, 'not_enough_credits'), 'fix-first', { rerunHelps: false, outage: false }],
      [api(400, 'feature_not_available'), 'fix-first', { rerunHelps: false, outage: false }],
      [new NoAnswerError('instagram/search', new Error('timed out')), 'item-retry', { rerunHelps: true, outage: true }],
      [api(429), 'item-retry', { rerunHelps: true, outage: true }],
      [api(500), 'item-retry', { rerunHelps: true, outage: true }],
      [api(503, 'retry_later'), 'item-retry', { rerunHelps: true, outage: false }],
      [api(404, 'not_found'), 'item-final', { rerunHelps: false, outage: false }],
    ];
    for (const [error, action, flags] of cases) {
      assert.deepEqual(classify(error), { action, ...flags }, String(error));
    }
  });

  it('gives no verdict to an error that is not from the API or the results file, so a bug is not read as a failed call', () => {
    assert.equal(classify(new TypeError('a bug')), undefined);
    assert.equal(classify(undefined), undefined);
  });

  it('stops the run only on stop and fix-first', () => {
    const actions: Action[] = ['stop', 'fix-first', 'item-retry', 'item-final'];
    const stopping = actions.filter((action) => stopsTheRun({ action, rerunHelps: false, outage: false }));
    assert.deepEqual(stopping, ['stop', 'fix-first']);
  });
});
