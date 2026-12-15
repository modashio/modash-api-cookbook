import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { UsageError } from '../src/args.js';
import { BUG_EXIT, BUG_REPORT, main, USAGE_EXIT } from '../src/main.js';

describe('the exit code of the command line', () => {
  const failWith = (error: unknown) => async () => {
    throw error;
  };

  it('gives the run its exit code', async () => {
    assert.equal(await main({ argv: ['find'], runCommand: async () => 1, printError: () => {} }), 1);
  });

  it('exits 2 and prints only the message for an input problem', async () => {
    const lines: string[] = [];
    assert.equal(await main({ argv: [], runCommand: failWith(new UsageError('Give a command.')), printError: (line) => lines.push(line) }), USAGE_EXIT);
    assert.deepEqual(lines, ['Give a command.']);
  });

  it('exits 70 with the stack and where to report it for any other error, as that is a bug in the tool', async () => {
    const lines: string[] = [];
    assert.equal(await main({ argv: [], runCommand: failWith(new TypeError('x is undefined')), printError: (line) => lines.push(line) }), BUG_EXIT);
    assert.match(lines[0] ?? '', /^TypeError: x is undefined\n\s+at /);
    assert.equal(lines[1], BUG_REPORT);
  });
});
