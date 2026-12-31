import * as z from 'zod';

const WHOLE_ABOVE_0 = 'must be a whole number above 0';

/** One rule for the budget, from MODASH_REQUEST_BUDGET or from --max-requests. */
export const requestBudgetSchema = z.coerce.number({ error: WHOLE_ABOVE_0 }).int({ error: WHOLE_ABOVE_0 }).positive({ error: WHOLE_ABOVE_0 });

export const DEFAULT_RETENTION_DAYS = 30;
const RETENTION_RULE = 'must be a whole number of days from 1 to 365';

const environmentSchema = z.object({
  // Trimmed, so a pasted line break at the end does no harm. A space or line break inside is refused here,
  // because fetch would put the whole header, token included, in its error text.
  MODASH_API_TOKEN: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]+$/, 'must be one line with no spaces: check for a line break inside the value')
    .optional(),
  MODASH_REQUEST_BUDGET: requestBudgetSchema.default(100),
  OUTPUT_RETENTION_DAYS: z.coerce.number({ error: RETENTION_RULE }).int({ error: RETENTION_RULE }).min(1, { error: RETENTION_RULE }).max(365, { error: RETENTION_RULE }).default(DEFAULT_RETENTION_DAYS),
});

export interface Config {
  apiToken: string | undefined;
  requestBudget: number;
  /** Days a stored post is kept after its numbers were last read. */
  retentionDays: number;
}

// An empty string, or a `${VAR}` an editor passed through unexpanded, means "not set".
const meaningfulValuesOnly = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([, value]) => value !== undefined && value.trim() !== '' && !/^\$\{[^}]*\}$/.test(value.trim()),
    ),
  );

/** The settings the environment gives, or one problem per variable that is not usable. A problem names the variable, never its value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): { config: Config } | { problems: string[] } {
  const parsed = environmentSchema.safeParse(meaningfulValuesOnly(env));
  if (!parsed.success) {
    return { problems: parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}.`) };
  }
  const { MODASH_API_TOKEN, MODASH_REQUEST_BUDGET, OUTPUT_RETENTION_DAYS } = parsed.data;
  return { config: { apiToken: MODASH_API_TOKEN, requestBudget: MODASH_REQUEST_BUDGET, retentionDays: OUTPUT_RETENTION_DAYS } };
}
