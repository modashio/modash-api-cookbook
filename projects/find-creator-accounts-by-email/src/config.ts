import * as z from 'zod';

/** One rule for the budget, from MODASH_CREDIT_BUDGET or from --max-credits. */
export const creditBudgetSchema = z.coerce.number().positive().finite();

const environmentSchema = z.object({
  MODASH_API_TOKEN: z.string().optional(),
  MODASH_MOCK: z.preprocess((value) => (typeof value === 'string' ? value.trim().toLowerCase() : value), z.enum(['true', 'false']).optional()),
  MODASH_CREDIT_BUDGET: creditBudgetSchema.default(50),
});

export interface Config {
  apiToken: string | undefined;
  /** MODASH_MOCK as the user set it, or undefined when they did not. */
  mock: boolean | undefined;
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
  const { MODASH_API_TOKEN, MODASH_MOCK, MODASH_CREDIT_BUDGET } = parsed.data;
  return {
    apiToken: MODASH_API_TOKEN,
    mock: MODASH_MOCK === undefined ? undefined : MODASH_MOCK === 'true',
    creditBudget: MODASH_CREDIT_BUDGET,
  };
}
