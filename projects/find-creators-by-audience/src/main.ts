import { UsageError } from './args.js';
import { run } from './run.js';

export const USAGE_EXIT = 2;
export const BUG_EXIT = 70;
export const BUG_REPORT = 'This is a bug in the tool, not in your input or the API. Report it, with the lines above, at https://github.com/modashio/modash-api-cookbook/issues';

interface MainOptions {
  argv: readonly string[];
  runCommand?: (options: { argv: string[] }) => Promise<number>;
  printError?: (line: string) => void;
}

/** Runs the command and gives the exit code. An input problem exits 2. Any other thrown error is a bug in the tool and exits 70. */
export async function main({ argv, runCommand = run, printError = console.error }: MainOptions): Promise<number> {
  try {
    return await runCommand({ argv: [...argv] });
  } catch (error) {
    if (error instanceof UsageError) {
      printError(error.message);
      return USAGE_EXIT;
    }
    printError(error instanceof Error && error.stack !== undefined ? error.stack : String(error));
    printError(BUG_REPORT);
    return BUG_EXIT;
  }
}
