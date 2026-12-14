import * as z from 'zod';

import { SEARCH_PAGE_HOLD } from './modash/reads.js';
import { isDecimal } from './numbers.js';

/** One rule for the budget, from MODASH_CREDIT_BUDGET or from --max-credits: it must cover the hold of one page of results. */
export const creditBudgetSchema = z.string().refine(isDecimal, 'must be a number in plain digits, such as 10 or 0.5').transform(Number).pipe(z.number().min(SEARCH_PAGE_HOLD));

export const DEFAULT_CREDIT_BUDGET = 10;

const environmentSchema = z.object({
  // Trimmed, so a pasted line break at the end does no harm. A space or line break inside is refused here,
  // because fetch would put the whole header, token included, in its error text.
  MODASH_API_TOKEN: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]+$/, 'must be one line with no spaces: check for a line break inside the value')
    .optional(),
  MODASH_CREDIT_BUDGET: creditBudgetSchema.optional(),
});

export interface Config {
  apiToken: string | undefined;
  creditBudget: number;
}

// An empty string, or a `${VAR}` an editor passed through unexpanded, means "not set".
const meaningfulValuesOnly = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([, value]) => value !== undefined && value.trim() !== '' && !/^\$\{[^}]*\}$/.test(value.trim()),
    ),
  );

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = environmentSchema.safeParse(meaningfulValuesOnly(env));
  if (!parsed.success) {
    throw new Error(
      `The environment is not usable. MODASH_API_TOKEN must be one line and MODASH_CREDIT_BUDGET a number of ${SEARCH_PAGE_HOLD} or more.\n${z.prettifyError(parsed.error)}`,
    );
  }
  const { MODASH_API_TOKEN, MODASH_CREDIT_BUDGET } = parsed.data;
  return {
    apiToken: MODASH_API_TOKEN,
    creditBudget: MODASH_CREDIT_BUDGET ?? DEFAULT_CREDIT_BUDGET,
  };
}

const budgetSchema = environmentSchema.pick({ MODASH_CREDIT_BUDGET: true });

/** The budget only. `estimate` sends nothing, so it does not read or check the token. */
export function loadBudget(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = budgetSchema.safeParse(meaningfulValuesOnly(env));
  if (!parsed.success) {
    throw new Error(`The environment is not usable. MODASH_CREDIT_BUDGET must be a number of ${SEARCH_PAGE_HOLD} or more.\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data.MODASH_CREDIT_BUDGET ?? DEFAULT_CREDIT_BUDGET;
}
