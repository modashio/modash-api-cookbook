import assert from 'node:assert/strict';

import { takeLock } from '../src/lock.js';

const path = process.argv[2];
assert.ok(path);
let release: (() => void) | undefined;

process.on('message', (command) => {
  if (command === 'take') {
    const lock = takeLock(path, new Date());
    release = 'release' in lock ? lock.release : undefined;
    process.send?.(release !== undefined);
  } else {
    release?.();
    release = undefined;
    process.send?.('released');
  }
});
process.send?.('ready');
