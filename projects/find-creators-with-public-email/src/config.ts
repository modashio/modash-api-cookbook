import * as z from 'zod';

import { SEARCH_PAGE_HOLD } from './modash/reads.js';
import { isDecimal } from './numbers.js';

/** One rule for the budget, from MODASH_CREDIT_BUDGET or from --max-credits: it must cover the most one page of results can cost. */
export const creditBudgetSchema = z.string().refine(isDecimal, 'must be a number in plain digits, such as 10 or 0.5').transform(Number).pipe(z.number().min(SEARCH_PAGE_HOLD));

/** Covers a default run on all three platforms: 15 reports and one page of results on each. */
export const DEFAULT_CREDIT_BUDGET = 50;

/** The token line of .env.example, uncommented but not filled in. */
const PLACEHOLDER_TOKEN = 'your-token-here';

// Trimmed, so a pasted line break at the end does no harm. A space or line break inside is refused here, because
// fetch would put the whole header, token included, in its error text.
const tokenSchema = z.string().trim().regex(/^[\x21-\x7e]+$/);

export interface Config {
  apiToken: string | undefined;
  /** False when MODASH_API_TOKEN is set but not usable. The run is then neither live nor mock, and does not start. */
  tokenUsable: boolean;
  creditBudget: number;
  /** True when the budget comes from a usable MODASH_CREDIT_BUDGET, not the default. */
  budgetSet: boolean;
  /** One line for each variable that is not usable. The value is never in it: it can be a secret. */
  problems: string[];
}

/** An empty string, or a `${VAR}` an editor passed through unexpanded, means "not set". */
const meaningful = (value: string | undefined): string | undefined => (value === undefined || value.trim() === '' || /^\$\{[^}]*\}$/.test(value.trim()) ? undefined : value);

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];
  const rawToken = meaningful(env.MODASH_API_TOKEN);
  const token = rawToken === undefined ? undefined : tokenSchema.safeParse(rawToken);
  let apiToken: string | undefined;
  if (token !== undefined && !token.success) {
    problems.push('MODASH_API_TOKEN must be one line with no spaces: check for a space or a line break inside the value.');
  } else if (token?.data === PLACEHOLDER_TOKEN) {
    problems.push(
      `MODASH_API_TOKEN is still "${PLACEHOLDER_TOKEN}", the placeholder from .env.example. Put your own token from https://marketer.modash.io/developer in .env, or comment the line out to run in mock mode.`,
    );
  } else {
    apiToken = token?.data;
  }
  const rawBudget = meaningful(env.MODASH_CREDIT_BUDGET);
  const budget = rawBudget === undefined ? undefined : creditBudgetSchema.safeParse(rawBudget);
  if (budget !== undefined && !budget.success) {
    problems.push(`MODASH_CREDIT_BUDGET must be a number of ${SEARCH_PAGE_HOLD} or more, in plain digits such as 10 or 0.5, got "${rawBudget}".`);
  }
  return { apiToken, tokenUsable: rawToken === undefined || apiToken !== undefined, creditBudget: budget?.data ?? DEFAULT_CREDIT_BUDGET, budgetSet: budget?.success === true, problems };
}
