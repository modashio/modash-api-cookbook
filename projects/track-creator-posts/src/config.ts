import * as z from 'zod';

const WHOLE_ABOVE_0 = 'must be a whole number above 0';

/** One rule for the budget, from MODASH_REQUEST_BUDGET or from --max-requests. */
export const requestBudgetSchema = z.coerce.number({ error: WHOLE_ABOVE_0 }).int({ error: WHOLE_ABOVE_0 }).positive({ error: WHOLE_ABOVE_0 });

const environmentSchema = z.object({
  // Trimmed, so a pasted line break at the end does no harm. A space or line break inside is refused here,
  // because fetch would put the whole header, token included, in its error text.
  MODASH_API_TOKEN: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]+$/, 'must be one line with no spaces: check for a line break inside the value')
    .optional(),
  MODASH_REQUEST_BUDGET: requestBudgetSchema.default(100),
});

export interface Config {
  apiToken: string | undefined;
  requestBudget: number;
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
  const { MODASH_API_TOKEN, MODASH_REQUEST_BUDGET } = parsed.data;
  return { config: { apiToken: MODASH_API_TOKEN, requestBudget: MODASH_REQUEST_BUDGET } };
}
