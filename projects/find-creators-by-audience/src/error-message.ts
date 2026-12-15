/** The message of anything thrown, which need not be an Error. */
export const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The `code` of a Node.js system error, such as `EEXIST`, or undefined for anything else. */
export const systemCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
