import * as z from 'zod';

import { SEARCH_PAGE_HOLD } from './modash/reads.js';
import { isDecimal } from './numbers.js';

/** One rule for the budget, from MODASH_CREDIT_BUDGET or from --max-credits: it must cover the most one page of results can cost. */
export const creditBudgetSchema = z.string().refine(isDecimal, 'must be a number in plain digits, such as 10 or 0.5').transform(Number).pipe(z.number().min(SEARCH_PAGE_HOLD));

/** Covers a default run on all three platforms: 15 reports and one page of results on each. */
export const DEFAULT_CREDIT_BUDGET = 50;

/** The token line of .env.example, uncommented but not filled in. */
const PLACEHOLDER_TOKEN = 'your-token-here';

const environmentSchema = z.object({
  // Trimmed, so a pasted line break at the end does no harm. A space or line break inside is refused here,
  // because fetch would put the whole header, token included, in its error text.
  MODASH_API_TOKEN: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]+$/, 'must be one line with no spaces: check for a space or a line break inside the value')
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

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = environmentSchema.safeParse(meaningfulValuesOnly(env));
  if (!parsed.success) {
    throw new Error(
      `The environment is not usable. MODASH_API_TOKEN must be one line, and MODASH_CREDIT_BUDGET a number of ${SEARCH_PAGE_HOLD} or more.\n${z.prettifyError(parsed.error)}`,
    );
  }
  const { MODASH_API_TOKEN, MODASH_CREDIT_BUDGET } = parsed.data;
  if (MODASH_API_TOKEN === PLACEHOLDER_TOKEN) {
    throw new Error(
      `MODASH_API_TOKEN is still "${PLACEHOLDER_TOKEN}", the placeholder from .env.example. Put your own token from https://marketer.modash.io/developer in .env, or comment the line out to run in mock mode.`,
    );
  }
  return { apiToken: MODASH_API_TOKEN, creditBudget: MODASH_CREDIT_BUDGET ?? DEFAULT_CREDIT_BUDGET };
}
