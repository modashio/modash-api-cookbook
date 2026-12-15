import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

// Takes the lock, but stops after it has opened the file it writes the lock's text to and before it writes the text,
// until the test makes `<lock>.proceed`. The test takes the lock in that gap.
const path = process.argv[2];
if (path === undefined) {
  throw new Error('give the lock path');
}
const proceed = `${path}.proceed`;
const write = fs.writeFileSync;
fs.writeFileSync = function (...args: Parameters<typeof write>) {
  const [file, text, options] = args;
  if (typeof file !== 'string' || !file.startsWith(`${path}.`) || !file.endsWith('.tmp') || typeof options !== 'object' || options?.flag !== 'wx') {
    return write(...args);
  }
  const fd = fs.openSync(file, 'wx');
  process.send?.('open');
  try {
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(proceed)) {
      if (Date.now() > deadline) {
        throw new Error('the test did not go on');
      }
      Atomics.wait(sleeper, 0, 0, 10);
    }
    write(fd, text);
  } finally {
    fs.closeSync(fd);
  }
};
syncBuiltinESMExports();
const { takeLock } = await import('../src/lock.js');
const lock = takeLock(path, new Date());
process.send?.({ took: 'release' in lock });
process.on('message', () => {
  if ('release' in lock) {
    lock.release();
  }
  process.disconnect();
});
