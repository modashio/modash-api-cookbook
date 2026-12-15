/** The message of anything thrown, which need not be an Error. */
export const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
