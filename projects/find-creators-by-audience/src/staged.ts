import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

import { systemCode } from './error-message.js';

/** Inspect and read the same open file. Nonblocking mode lets us reject a pipe even when it has no writer. */
function readRegularFile(path: string): Buffer | undefined {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (systemCode(error) === 'ENOENT') {
      return undefined;
    }
    // Opening a socket or link can fail with different system errors across platforms.
    const named = lstatSync(path, { throwIfNoEntry: false });
    if (named && !named.isFile()) {
      return undefined;
    }
    throw error;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      return undefined;
    }
    // Some platforms lack O_NOFOLLOW. Only accept the regular file at the name we opened.
    if (!constants.O_NOFOLLOW) {
      const named = lstatSync(path, { throwIfNoEntry: false });
      if (!named?.isFile() || named.dev !== opened.dev || named.ino !== opened.ino) {
        return undefined;
      }
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Bind a complete write to this destination and the exact version it was replacing. */
function digest(path: string, value: object): string {
  const hash = createHash('sha256').update(JSON.stringify([basename(path), value]));
  const previous = readRegularFile(path);
  if (previous !== undefined) {
    hash.update('previous:').update(previous);
  }
  return hash.digest('hex');
}

export function saveJson(path: string, value: object, tmp = `${path}.tmp`): void {
  const data = { ...value, saveDigest: digest(path, value) };
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
  try {
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Read-only preview for validation. A name alone never identifies a complete save. */
export function stagedJson(path: string, tmp = `${path}.tmp`): unknown {
  let parsed;
  try {
    const staged = readRegularFile(tmp);
    if (staged === undefined) {
      return;
    }
    parsed = JSON.parse(staged.toString('utf8'));
  } catch {
    return;
  }
  if (typeof parsed?.saveDigest !== 'string') {
    return;
  }
  const { saveDigest, ...value } = parsed;
  return saveDigest === digest(path, value) ? value : undefined;
}

/** Only the lock holder may publish a staged write. */
export function recoverJson(path: string, matches: (value: unknown) => boolean, tmp = `${path}.tmp`): void {
  const value = stagedJson(path, tmp);
  if (value === undefined || !matches(value)) {
    return;
  }
  const target = lstatSync(path, { throwIfNoEntry: false });
  if (target && !target.isFile()) {
    throw new Error(`${path} is not a regular file. Move it away to recover ${tmp}.`);
  }
  renameSync(tmp, path);
}
