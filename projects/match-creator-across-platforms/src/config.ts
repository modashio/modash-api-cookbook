import * as z from 'zod';

/** One rule for the budget, from MODASH_CREDIT_BUDGET or from --max-credits. */
export const creditBudgetSchema = z.coerce.number().positive().finite();

export const DEFAULT_CREDIT_BUDGET = 50;
export const DEFAULT_RETENTION_DAYS = 30;

const environmentSchema = z.object({
  MODASH_API_TOKEN: z.string().optional(),
  MODASH_CREDIT_BUDGET: creditBudgetSchema.default(DEFAULT_CREDIT_BUDGET),
  OUTPUT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(DEFAULT_RETENTION_DAYS),
});

export interface Config {
  apiToken: string | undefined;
  creditBudget: number;
  /** Days a saved report or result is kept after it was captured. */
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
