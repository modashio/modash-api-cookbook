import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { partition, uniqBy } from 'lodash-es';

import { type EmailResult, isMatch } from './lookup.js';

/** How long a result is kept, and the clock that dates it. */
export interface Retention {
  days: number;
  now: () => Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ResultsFile {
  /** The emails with a result in the file; a run does not send them again. */
  checked: ReadonlySet<string>;
  /** The checked emails the API matched. */
  matched: ReadonlySet<string>;
  record(results: EmailResult[]): void;
}

/** `fresh` starts the file over (mock mode); `resume` deletes what is past the retention period, keeps the rest and appends. */
export function openResults(path: string, mode: 'fresh' | 'resume', retention: Retention): ResultsFile {
  if (mode === 'fresh' && existsSync(path)) {
    unlinkSync(path);
  }
  deleteExpired(path, retention);
  const kept = existsSync(path) ? oneLinePerEmail(path) : [];
  const checked = new Set(kept.map((result) => result.email));
  const matched = new Set(kept.filter(isMatch).map((result) => result.email));
  return {
    checked,
    matched,
    record(results) {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, results.map((result) => `${JSON.stringify(result)}\n`).join(''));
      for (const result of results) {
        checked.add(result.email);
        if (isMatch(result)) {
          matched.add(result.email);
        }
      }
    },
  };
}

/** Deletes the results past the retention period, and the file when nothing is left in it. Returns how many went. */
export function deleteExpired(path: string, { days, now }: Retention): number {
  if (!existsSync(path)) {
    return 0;
  }
  const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '');
  // A result with no date was saved by an earlier version of this tool. Its age is unknown, so it goes too.
  const isPast = (result: EmailResult | undefined) => result !== undefined && !(Date.parse(result.checkedAt) + days * DAY_MS > now().getTime());
  const kept = lines.filter((line) => !isPast(resultIn(line)));
  if (kept.length === 0) {
    rmSync(path);
  } else if (kept.length < lines.length) {
    writeAtomic(path, kept.map((line) => `${line}\n`).join(''));
  }
  return lines.length - kept.length;
}

/**
 * Rewrites the file to whole lines, one per email, and returns the results in it. A line it cannot read stays,
 * so nothing the user wrote is lost, and it ends in a line break, so the next result does not run into it.
 */
function oneLinePerEmail(path: string): EmailResult[] {
  const text = readFileSync(path, 'utf8');
  const lines = text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => ({ line, result: resultIn(line) }));
  const [readable, unreadable] = partition(lines, (l) => l.result !== undefined);
  const kept = uniqBy(readable, (l) => l.result?.email);
  const rewritten = [...unreadable, ...kept].map((l) => `${l.line}\n`).join('');
  if (rewritten !== text) {
    writeAtomic(path, rewritten);
  }
  return kept.flatMap((l) => l.result ?? []);
}

/** The result on one line, or undefined when it is not one: a line cut off by a crash, or one a person edited. */
function resultIn(line: string): EmailResult | undefined {
  try {
    const { email, checkedAt, accounts, review } = JSON.parse(line) as Partial<EmailResult>;
    return typeof email === 'string' && Array.isArray(accounts) ? { email, checkedAt: checkedAt ?? '', accounts, review: review ?? null } : undefined;
  } catch {
    return undefined;
  }
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}
