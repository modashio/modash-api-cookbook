import * as z from 'zod';

/** One rule for the budget, from MODASH_REQUEST_BUDGET or from --max-requests. */
export const requestBudgetSchema = z.coerce.number().int().positive();

const environmentSchema = z.object({
  MODASH_API_TOKEN: z.string().optional(),
  MODASH_MOCK: z.preprocess((value) => (typeof value === 'string' ? value.trim().toLowerCase() : value), z.enum(['true', 'false']).optional()),
  MODASH_REQUEST_BUDGET: requestBudgetSchema.default(100),
});

export interface Config {
  apiToken: string | undefined;
  /** MODASH_MOCK as the user set it, or undefined when they did not. */
  mock: boolean | undefined;
  requestBudget: number;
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
    throw new Error(`The environment is not usable. MODASH_MOCK must be true or false, and MODASH_REQUEST_BUDGET a whole number above 0.\n${z.prettifyError(parsed.error)}`);
  }
  const { MODASH_API_TOKEN, MODASH_MOCK, MODASH_REQUEST_BUDGET } = parsed.data;
  return {
    apiToken: MODASH_API_TOKEN,
    mock: MODASH_MOCK === undefined ? undefined : MODASH_MOCK === 'true',
    requestBudget: MODASH_REQUEST_BUDGET,
  };
}
