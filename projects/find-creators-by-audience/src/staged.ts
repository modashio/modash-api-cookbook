import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

/** Bind a complete write to this destination and the exact version it was replacing. */
function digest(path: string, value: object): string {
  const hash = createHash('sha256').update(JSON.stringify([basename(path), value]));
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    hash.update('previous:').update(readFileSync(path));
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
  if (!lstatSync(tmp, { throwIfNoEntry: false })?.isFile()) {
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(tmp, 'utf8'));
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
