import * as z from 'zod';

import { EMAIL_MATCH_COST } from './modash/reads.js';

/** One rule for the budget, from MODASH_CREDIT_BUDGET or from --max-credits: it must cover the hold of one email. */
export const creditBudgetSchema = z.coerce.number().min(EMAIL_MATCH_COST).finite();

const environmentSchema = z.object({
  MODASH_API_TOKEN: z.string().optional(),
  MODASH_CREDIT_BUDGET: creditBudgetSchema.default(50),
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
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const { MODASH_API_TOKEN, MODASH_CREDIT_BUDGET } = parsed.data;
  return {
    apiToken: MODASH_API_TOKEN,
    creditBudget: MODASH_CREDIT_BUDGET,
  };
}
