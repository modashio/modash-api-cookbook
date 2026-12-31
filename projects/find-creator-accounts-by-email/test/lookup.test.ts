import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { type Account, accountsByEmail, type EmailResult, lookUp, reviewOf } from '../src/lookup.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from '../src/modash/errors.js';
import type { MatchedEmail, ModashReads } from '../src/modash/reads.js';
import { deleteExpired, openResults } from '../src/results.js';

const account = (platform: Account['platform'], userId: string | null): Account => ({ platform, userId, username: null, url: null, followers: null, isVerified: null });

const checkedAt = '2026-01-10T09:00:00.000Z';
const retention = { days: 30, now: () => new Date('2026-01-20T09:00:00.000Z') };

/** Reads that answer from a table of email to accounts, and remember each call. */
function tableReads(table: Record<string, Account[]>, fail?: (emails: string[]) => Error | undefined) {
  const calls: string[][] = [];
  const reads: ModashReads = {
    async searchEmails(emails) {
      calls.push(emails);
      const error = fail?.(emails);
      if (error) throw error;
      return emails.filter((email) => email in table).map((email): MatchedEmail => ({ email, accounts: table[email] ?? [] }));
    },
  };
  return { reads, calls };
}

describe('matches', () => {
  it('keeps an account once when the API lists it twice', () => {
    const found = accountsByEmail([{ email: 'amy@example.com', accounts: [account('tiktok', '2'), account('tiktok', '2')] }]);
    assert.equal(found['amy@example.com']?.length, 1);
  });

  it('keeps two accounts that carry no id, name or link apart, so a shared address still shows', () => {
    const found = accountsByEmail([{ email: 'team@agency.example', accounts: [account('instagram', null), account('instagram', null)] }]);
    assert.equal(reviewOf(found['team@agency.example'] ?? []), '2 instagram accounts list this email');
  });

  it('asks a person to verify a match with one account per platform too', () => {
    assert.match(reviewOf([account('instagram', '1'), account('youtube', 'UC1')]), /^verify the association before storing/);
  });

  it('sends an email that two accounts on one platform list to a person', () => {
    assert.equal(reviewOf([account('instagram', '1'), account('instagram', '2'), account('tiktok', '3')]), '2 instagram accounts list this email');
  });
});

describe('a run over the list', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'email-lookup-'));
    path = join(dir, 'results.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const recorded = () =>
    readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as EmailResult);

  it('sends the list in calls of the call size and records every email, matched or not', async () => {
    const { reads, calls } = tableReads({ 'b@example.com': [account('instagram', '1')] });
    const outcome = await lookUp({ emails: ['a@example.com', 'b@example.com', 'c@example.com'], reads, callSize: () => 2, results: openResults(path, 'resume', retention) });
    assert.deepEqual(calls, [['a@example.com', 'b@example.com'], ['c@example.com']]);
    assert.deepEqual(outcome, { skipped: 0, checked: 3, matched: 1, unclear: 0, notChecked: 0, notInCall: 0, errors: [] });
    assert.deepEqual(
      recorded().map((result) => [result.email, result.accounts.length]),
      [
        ['a@example.com', 0],
        ['b@example.com', 1],
        ['c@example.com', 0],
      ],
    );
  });

  it('does not send an email that already has a result when a run resumes', async () => {
    writeFileSync(path, `${JSON.stringify({ email: 'a@example.com', checkedAt, accounts: [], review: null })}\n`);
    const { reads, calls } = tableReads({});
    const outcome = await lookUp({ emails: ['a@example.com', 'b@example.com'], reads, callSize: () => 10, results: openResults(path, 'resume', retention) });
    assert.deepEqual(calls, [['b@example.com']]);
    assert.equal(outcome.skipped, 1);
    assert.equal(outcome.checked, 1);
  });

  it('starts a new line after one a crash cut off, so the next results are not lost', () => {
    const line = JSON.stringify({ email: 'a@example.com', checkedAt, accounts: [], review: null });
    writeFileSync(path, `${line}\n{"email":"b@example.com","acc`);
    openResults(path, 'resume', retention).record([{ email: 'c@example.com', checkedAt, accounts: [], review: null }]);
    assert.deepEqual([...openResults(path, 'resume', retention).checked].sort(), ['a@example.com', 'c@example.com']);
  });

  it('remembers which checked emails matched', () => {
    openResults(path, 'resume', retention).record([
      { email: 'a@example.com', checkedAt, accounts: [account('instagram', '1')], review: null },
      { email: 'b@example.com', checkedAt, accounts: [], review: null },
    ]);
    assert.deepEqual([...openResults(path, 'resume', retention).matched], ['a@example.com']);
  });

  it('marks an email the API matched with no account on the three platforms, and counts each match that is not an email in the call', async () => {
    const reads: ModashReads = {
      searchEmails: async () => [
        { email: 'a@example.com', accounts: [] },
        { email: 'stray@example.com', accounts: [account('instagram', '1')] },
        { email: null, accounts: [account('tiktok', '2')] },
      ],
    };
    const outcome = await lookUp({ emails: ['a@example.com'], reads, callSize: () => 5, results: openResults(path, 'resume', retention) });
    assert.equal(outcome.matched, 1);
    assert.equal(outcome.unclear, 1);
    assert.equal(outcome.notInCall, 2);
    assert.equal(recorded().length, 1);
    assert.match(recorded()[0]?.review ?? '', /returned no Instagram, TikTok or YouTube account/);
  });

  it('keeps a line it cannot read and one line per email when it opens the file', () => {
    const line = JSON.stringify({ email: 'a@example.com', checkedAt, accounts: [], review: null });
    writeFileSync(path, `${line}\n${line}\n{"email":"cut off by a cra`);
    const results = openResults(path, 'resume', retention);
    assert.deepEqual([...results.checked], ['a@example.com']);
    assert.equal(readFileSync(path, 'utf8'), `{"email":"cut off by a cra\n${line}\n`);
  });

  it('deletes a result past the retention period, or with no date, and sends its email again', async () => {
    const result = (email: string, at?: string) => `${JSON.stringify({ email, checkedAt: at, accounts: [], review: null })}\n`;
    writeFileSync(path, result('old@example.com', '2025-12-21T09:00:00.000Z') + result('undated@example.com') + result('new@example.com', '2025-12-22T09:00:00.000Z'));
    const { reads, calls } = tableReads({});
    await lookUp({ emails: ['old@example.com', 'undated@example.com', 'new@example.com'], reads, callSize: () => 10, results: openResults(path, 'resume', retention), now: retention.now });
    assert.deepEqual(calls, [['old@example.com', 'undated@example.com']]);
    assert.deepEqual(
      recorded().map((r) => [r.email, r.checkedAt]),
      [
        ['new@example.com', '2025-12-22T09:00:00.000Z'],
        ['old@example.com', '2026-01-20T09:00:00.000Z'],
        ['undated@example.com', '2026-01-20T09:00:00.000Z'],
      ],
    );
  });

  it('deletes the file when no result in it is inside the retention period', () => {
    writeFileSync(path, `${JSON.stringify({ email: 'a@example.com', checkedAt, accounts: [], review: null })}\n`);
    assert.equal(deleteExpired(path, { days: 10, now: retention.now }), 1);
    assert.equal(existsSync(path), false);
    assert.equal(deleteExpired(path, retention), 0);
  });

  it('goes on after a call that failed, and leaves its emails for a rerun', async () => {
    const busy = new ModashApiError('email-search', 500, undefined, 'try later');
    const { reads } = tableReads({}, (emails) => (emails.includes('a@example.com') ? busy : undefined));
    const outcome = await lookUp({ emails: ['a@example.com', 'b@example.com'], reads, callSize: () => 1, results: openResults(path, 'resume', retention) });
    assert.equal(outcome.notChecked, 1);
    assert.equal(outcome.checked, 1);
    assert.deepEqual(outcome.errors, [busy.message]);
    assert.deepEqual(
      recorded().map((result) => result.email),
      ['b@example.com'],
    );
  });

  it('stops at a spent budget, a bad token or an empty balance, and keeps what it recorded', async () => {
    for (const stop of [new CreditBudgetExceededError(1, 1), new ModashApiError('email-search', 401, 'api_token_invalid', ''), new ModashApiError('email-search', 400, 'not_enough_credits', '')]) {
      const { reads, calls } = tableReads({}, (emails) => (emails.includes('b@example.com') ? stop : undefined));
      const outcome = await lookUp({ emails: ['a@example.com', 'b@example.com', 'c@example.com'], reads, callSize: () => 1, results: openResults(path, 'fresh', retention) });
      assert.equal(outcome.stoppedBy, stop);
      assert.equal(calls.length, 2);
      assert.deepEqual(
        recorded().map((result) => result.email),
        ['a@example.com'],
      );
    }
  });

  it('counts the emails of a call that got no answer as not checked', async () => {
    const { reads } = tableReads({}, () => new NoAnswerError('email-search', new Error('timed out')));
    const outcome = await lookUp({ emails: ['a@example.com', 'b@example.com'], reads, callSize: () => 2, results: openResults(path, 'resume', retention) });
    assert.equal(outcome.notChecked, 2);
    assert.equal(outcome.checked, 0);
  });

  it('stops after three failed calls in a row, and leaves the rest for a rerun', async () => {
    const down = new NoAnswerError('email-search', new Error('timed out'));
    const { reads, calls } = tableReads({}, () => down);
    const emails = ['a', 'b', 'c', 'd', 'e'].map((name) => `${name}@example.com`);
    const outcome = await lookUp({ emails, reads, callSize: () => 1, results: openResults(path, 'resume', retention) });
    assert.equal(calls.length, 3);
    assert.equal(outcome.stoppedBy, down);
    assert.equal(outcome.failedInARow, 3);
    assert.equal(outcome.notChecked, 5);
  });

  it('does not count a refused call as an outage', async () => {
    const { reads, calls } = tableReads({}, () => new ModashApiError('email-search', 400, 'bad_request', ''));
    const emails = ['a', 'b', 'c', 'd'].map((name) => `${name}@example.com`);
    const outcome = await lookUp({ emails, reads, callSize: () => 1, results: openResults(path, 'resume', retention) });
    assert.equal(calls.length, 4);
    assert.equal(outcome.stoppedBy, undefined);
    assert.equal(outcome.notChecked, 4);
  });

  it('counts failed calls in a row only, so one that works starts the count again', async () => {
    const { reads, calls } = tableReads({}, (emails) => (emails[0] === 'c@example.com' ? undefined : new ModashApiError('email-search', 500, undefined, '')));
    const emails = ['a', 'b', 'c', 'd', 'e'].map((name) => `${name}@example.com`);
    const outcome = await lookUp({ emails, reads, callSize: () => 1, results: openResults(path, 'resume', retention) });
    assert.equal(calls.length, 5);
    assert.equal(outcome.stoppedBy, undefined);
    assert.equal(outcome.notChecked, 4);
  });

  it('stops before the next call when asked, with every answered call recorded', async () => {
    const { reads, calls } = tableReads({});
    let stop = false;
    const outcome = await lookUp({
      emails: ['a@example.com', 'b@example.com', 'c@example.com'],
      reads,
      callSize: () => 1,
      results: openResults(path, 'resume', retention),
      onBatch: () => {
        stop = true;
      },
      shouldStop: () => stop,
    });
    assert.equal(calls.length, 1);
    assert.equal(outcome.interrupted, true);
    assert.equal(outcome.notChecked, 2);
    assert.deepEqual(
      recorded().map((result) => result.email),
      ['a@example.com'],
    );
  });

  it('does not hide a bug as a failed call', async () => {
    const { reads } = tableReads({}, () => new TypeError('x is not a function'));
    await assert.rejects(lookUp({ emails: ['a@example.com'], reads, callSize: () => 1, results: openResults(path, 'resume', retention) }), /x is not a function/);
  });
});
