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

export function saveJson(path: string, value: object): void {
  const data = { ...value, saveDigest: digest(path, value) };
  writeFileSync(`${path}.tmp`, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
  try {
    renameSync(`${path}.tmp`, path);
  } catch (error) {
    rmSync(`${path}.tmp`, { force: true });
    throw error;
  }
}

/** Only the lock holder may publish a staged write. Leave foreign files, links and partial writes alone. */
export function recoverJson(path: string, matches: (value: unknown) => boolean): void {
  const tmp = `${path}.tmp`;
  const target = lstatSync(path, { throwIfNoEntry: false });
  if ((target && !target.isFile()) || !lstatSync(tmp, { throwIfNoEntry: false })?.isFile()) {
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
  if (saveDigest === digest(path, value) && matches(value)) {
    renameSync(tmp, path);
  }
}
