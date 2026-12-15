import { classify } from './error-kind.js';
import { ModashApiError } from './modash/errors.js';
import type { Stop } from './shortlist.js';

export const FIX_FIRST = 'Once the problem above is fixed, use the command below to continue.';

/** How a run that sends requests ended. */
export interface RunEnd extends Stop {
  /** Some items failed in a way that a rerun can get. */
  itemsLeft?: boolean;
}

export interface Exit {
  code: 0 | 1 | 130;
  /** What to do next, or undefined when the lines above already say all there is. */
  next: string | undefined;
}

/**
 * The one place that decides the exit code of a run and what it tells the user to do next. `rerun` is the command's
 * line for a rerun that carries on, or undefined when the command has none.
 * - 130: Ctrl-C. Only suggest continuing if the last answer was readable.
 * - 1: the run stopped early, or some items are left that a rerun can get. A rerun carries on, unless the user must
 *   fix the cause first.
 * - 0: done. Nothing is left that a rerun can get.
 */
export function exitOf({ stoppedBy, failedInARow, interrupted, itemsLeft }: RunEnd, rerun: string | undefined): Exit {
  if (interrupted === true) {
    const unreadable = stoppedBy instanceof ModashApiError && stoppedBy.code === 'unexpected_response';
    return { code: 130, next: unreadable ? undefined : rerun };
  }
  if (stoppedBy === undefined) {
    return { code: itemsLeft === true ? 1 : 0, next: undefined };
  }
  const verdict = classify(stoppedBy);
  if (failedInARow !== undefined || verdict.rerunHelps) {
    return { code: 1, next: rerun };
  }
  return { code: 1, next: verdict.action === 'fix-first' ? FIX_FIRST : undefined };
}
