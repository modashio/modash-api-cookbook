import type { Args, SendingInput } from './args.js';

/** One shell argument, even when a name contains an apostrophe or shell metacharacters. */
function quote(text: string): string {
  if (/[\x00-\x1f\x7f]/.test(text)) {
    const bytes = [...Buffer.from(text)].map((byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('');
    return `"$(printf '${bytes}')"`;
  }
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** Keep the original filters, but freeze the mode and budget that were in effect for this run. */
export function rerunCommand(input: SendingInput, { options, values }: Args): string {
  const flags: string[] = [];
  for (const [name, raw] of Object.entries(options)) {
    if (name === 'mock' || name === 'max-credits' || typeof raw === 'boolean') {
      continue;
    }
    for (const value of [raw].flat()) {
      const arg = value.trim();
      flags.push(`--${name}${arg.startsWith('-') ? '=' : ' '}${quote(arg)}`);
    }
  }
  if (input.source.kind === 'mock') {
    flags.push('--mock');
  }
  if (input.command !== 'locations') {
    flags.push(`--max-credits ${Math.min(input.budget, Number.MAX_SAFE_INTEGER)}`);
  }
  const positionals = values.map((value) => value.trim());
  const quoted = positionals.map(quote);
  const args = positionals.some((text) => text.startsWith('-')) ? [...flags, '--', ...quoted] : [...quoted, ...flags];
  return `npm run ${input.command} -- ${args.join(' ')}`;
}
