import * as z from 'zod';

import { SEARCH_PAGE_HOLD } from './modash/reads.js';
import { isDecimal } from './numbers.js';

/** One rule for the budget, from MODASH_CREDIT_BUDGET or from --max-credits: it must cover the hold of one page of results. */
export const creditBudgetSchema = z.string().refine(isDecimal, 'must be a number in plain digits, such as 10 or 0.5').transform(Number).pipe(z.number().min(SEARCH_PAGE_HOLD));

export const DEFAULT_CREDIT_BUDGET = 10;
export const DEFAULT_RETENTION_DAYS = 30;

const retentionSchema = z.string().trim().regex(/^\d+$/).transform(Number).pipe(z.number().min(1).max(365));

// Trimmed, so a pasted line break at the end does no harm. A space or line break inside is refused, because fetch
// would put the whole header, token included, in its error text.
const tokenSchema = z.string().trim().regex(/^[\x21-\x7e]+$/);

// An empty string, or a `${VAR}` an editor passed through unexpanded, means "not set".
const meaningful = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === '' || /^\$\{[^}]*\}$/.test(value.trim()) ? undefined : value;

/** The token, or undefined when it is not set. Throws when it is set but cannot be used. The message never holds the value. */
export function loadToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = meaningful(env.MODASH_API_TOKEN);
  if (value === undefined) {
    return undefined;
  }
  const parsed = tokenSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('MODASH_API_TOKEN must be one line with no spaces: check for a line break or a space inside the value');
  }
  return parsed.data;
}

/** The days a saved creator or report is kept, from OUTPUT_RETENTION_DAYS. Throws when it is set but cannot be used. */
export function loadRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const value = meaningful(env.OUTPUT_RETENTION_DAYS);
  if (value === undefined) {
    return DEFAULT_RETENTION_DAYS;
  }
  const parsed = retentionSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`OUTPUT_RETENTION_DAYS must be a whole number of days from 1 to 365, got "${value}"`);
  }
  return parsed.data;
}

/** The budget from MODASH_CREDIT_BUDGET, or the default when it is not set. Throws when it is set but cannot be used. */
export function loadBudget(env: NodeJS.ProcessEnv = process.env): number {
  const value = meaningful(env.MODASH_CREDIT_BUDGET);
  if (value === undefined) {
    return DEFAULT_CREDIT_BUDGET;
  }
  const parsed = creditBudgetSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`MODASH_CREDIT_BUDGET must be a number of ${SEARCH_PAGE_HOLD} or more, such as 10, got "${value}". Fix it, or give --max-credits`);
  }
  return parsed.data;
}
