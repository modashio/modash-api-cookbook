import * as z from 'zod';

import { EMAIL_MATCH_COST } from './modash/reads.js';

/** One rule for the budget, from MODASH_CREDIT_BUDGET or from --max-credits: it must cover the hold of one email. */
export const creditBudgetSchema = z.coerce.number().min(EMAIL_MATCH_COST).finite();

/** Covers one full call of 1,000 emails. */
export const DEFAULT_CREDIT_BUDGET = 20;
export const DEFAULT_RETENTION_DAYS = 30;

const environmentSchema = z.object({
  // Trimmed, so a pasted line break at the end does no harm. A space or line break inside is refused here,
  // because fetch would put the whole header, token included, in its error text.
  MODASH_API_TOKEN: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]+$/, 'must be one line with no spaces: check for a line break inside the value')
    .optional(),
  MODASH_CREDIT_BUDGET: creditBudgetSchema.default(DEFAULT_CREDIT_BUDGET),
  OUTPUT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(DEFAULT_RETENTION_DAYS),
});

export interface Config {
  apiToken: string | undefined;
  creditBudget: number;
  /** Days a result is kept after its email was checked. */
  retentionDays: number;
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
  const { MODASH_API_TOKEN, MODASH_CREDIT_BUDGET, OUTPUT_RETENTION_DAYS } = parsed.data;
  return {
    apiToken: MODASH_API_TOKEN,
    creditBudget: MODASH_CREDIT_BUDGET,
    retentionDays: OUTPUT_RETENTION_DAYS,
  };
}
