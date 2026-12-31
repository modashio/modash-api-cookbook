import { parseArgs } from 'node:util';

import { countBy, pickBy, uniq } from 'lodash-es';
import * as z from 'zod';

import { type Config, creditBudgetSchema, DEFAULT_CREDIT_BUDGET, DEFAULT_RETENTION_DAYS, loadConfig } from './config.js';
import { type Fixtures, loadFixtures } from './modash/mock.js';
import { REPORT_COST, SEARCH_PAGE_HOLD, SEARCH_PAGE_SIZE } from './modash/reads.js';
import { isDecimal, number, round2 } from './numbers.js';
import { type Picks, picksFrom } from './picks.js';
import { isPlatform, PLATFORMS, type Platform } from './platforms.js';
import { reason } from './reason.js';
import { type Brief, followersFrom, lastPostedFrom, MIN_LAST_POSTED } from './search.js';

const DEFAULT_CREATORS = 15;
/** A shortlist for one campaign, not every creator in a market. */
const MAX_CREATORS = 500;

export const USAGE = `Usage:
  npm run help                                list all commands and options
  npm run find-example (or npm run dev)       no token, no credits: a search of the invented creators, then the reports of the ones picked, with each API call and what it costs
  npm run locations -- <platform> <text>      free: lists the locations that match the text, with the title --location takes
  npm run estimate -- <platform>... [options] free, offline: what the same find command still costs, after what earlier runs saved
  npm run find -- <platform>... [options]     lists candidates who list an email and buys no report. With --pick, buys the report of
                                              each creator picked and writes their public addresses to a contact list
  npm run delete-expired                      free, offline: deletes every saved answer past OUTPUT_RETENTION_DAYS. find does this too, before it starts
Platforms: ${PLATFORMS.join(', ')}. Give one, two or all three: an address listed on several is one row of the contact list.
Options for find and estimate:
  --location <title>       where the creators are, by its title in the locations dictionary, such as "United States"
  --followers <range>      the creators' follower range, such as 10000-100000, or 10000+. Up to 5000 in whole thousands,
                           above 5000 in multiples of 5000, because the API rounds any other value: use 10000 or 15000, not 12000
  --last-posted <days>     only creators whose last post is at most this many days old, ${MIN_LAST_POSTED} or more
  --creators <n>           on each platform, how many candidates to list, read in pages of ${SEARCH_PAGE_SIZE} (default: ${DEFAULT_CREATORS}, at most ${MAX_CREATORS})
  --pick <list>            the creators whose report to buy, ${REPORT_COST} credit each, as platform:handle with commas between them, such as
                           instagram:example_baker,tiktok:example_dancer. Pick only the ones a defined purpose needs. Left out: no report
  --max-credits <n>        stop before this run could spend more than n credits (default: MODASH_CREDIT_BUDGET, or ${DEFAULT_CREDIT_BUDGET}).
                           The least a run that still needs a page and a report can do is ${round2(SEARCH_PAGE_HOLD + REPORT_COST)} credits
Options for find, estimate and locations:
  --mock                   answer from the invented fixtures, with no network, and leave MODASH_API_TOKEN unread
                           (default for find and locations: on when no token is set). estimate never reads the token,
                           and reads the files of mock runs only with --mock
  -h, --help               print this text
Mock example, a small run of one report, then the cost of a second one:
  npm run find -- instagram --pick instagram:example_baker --max-credits 1.15 --mock
  npm run estimate -- instagram --pick instagram:example_baker,instagram:example_chef --mock
Environment, or a .env file:
  MODASH_API_TOKEN         your token, from https://marketer.modash.io/developer. Not set: mock mode
  MODASH_CREDIT_BUDGET     the default for --max-credits (default: ${DEFAULT_CREDIT_BUDGET})
  OUTPUT_RETENTION_DAYS    days a saved answer is kept after it was captured (default: ${DEFAULT_RETENTION_DAYS})
Exit codes: 0 done, nothing left to buy (refused reports count as done), 1 work is left: the last lines say what and give
            the command to carry on, 2 the run did not start and nothing was spent, 130 stopped by Ctrl-C, with every answer saved.`;

const COMMANDS = ['find-example', 'locations', 'estimate', 'find', 'delete-expired'] as const;
type Command = (typeof COMMANDS)[number];

/** The options each command reads. Any other one given to it is a mistake, and the run says so. */
const takesOption: Record<Command, (name: string) => boolean> = {
  'find-example': () => false,
  locations: (name) => name === 'mock',
  estimate: () => true,
  find: () => true,
  'delete-expired': () => false,
};

export class UsageError extends Error {}

/** Where the answers come from: the API with a token, else the fixtures (mock mode). */
export type Source = { kind: 'mock'; fixtures: Fixtures; byDefault: boolean } | { kind: 'live'; apiToken: string };

/** What `locations` looks up: the text, in one platform's dictionary. */
export interface LocationsInput {
  command: 'locations';
  source: Source;
  platform: Platform;
  text: string;
}

/** What `delete-expired` deletes: every saved answer older than this many days. */
export interface DeleteExpiredInput {
  command: 'delete-expired';
  retentionDays: number;
}

/** The search `find` runs. find-example runs it too, on fixed settings. */
export interface FindInput {
  command: 'find';
  source: Source;
  /** True for the runs find-example makes: mock mode, with each API call printed. */
  example: boolean;
  brief: Brief;
  creators: number;
  picks: Picks;
  budget: number;
  retentionDays: number;
  /** The arguments that run the same search again, as typed, without --mock. The next commands a run prints use them. */
  again: string[];
}

/** What `estimate` reads: the same search as `find`, and the saved files of live runs, or of mock runs with --mock. */
export interface EstimateInput {
  command: 'estimate';
  mock: boolean;
  brief: Brief;
  creators: number;
  picks: Picks;
  budget: number;
  retentionDays: number;
  /** Where the budget comes from, as the estimate says it. */
  budgetFrom: string;
  /** Problems that would stop `find` but not an estimate, such as an unusable MODASH_CREDIT_BUDGET. */
  notes: string[];
  again: string[];
}

export type Input = LocationsInput | FindInput | EstimateInput | DeleteExpiredInput;

/** Collect all local errors before even a free location lookup. */
export function parseInput(args: Args, env: NodeJS.ProcessEnv, example: boolean): { input: Input | undefined; source: Source | undefined; problems: string[]; showUsage: boolean } {
  const problems: string[] = [...args.problems];
  const estimate = args.command === 'estimate';
  const budgetTyped = args.given.includes('max-credits');
  const config = loadConfig({
    // --mock sends nothing, so it does not read the token: a placeholder or a malformed value cannot stop it. Nor does
    // estimate, which sends nothing at all.
    MODASH_API_TOKEN: args.options.mock === true || estimate ? undefined : env.MODASH_API_TOKEN,
    MODASH_CREDIT_BUDGET: (args.command === 'find' || estimate) && !budgetTyped ? env.MODASH_CREDIT_BUDGET : undefined,
    OUTPUT_RETENTION_DAYS: args.command === 'locations' ? undefined : env.OUTPUT_RETENTION_DAYS,
  });
  if (config.retentionProblem !== undefined) {
    problems.push(config.retentionProblem);
  }
  if (args.command === 'delete-expired') {
    if (args.values.length > 0 || args.given.length > 0) {
      problems.push('delete-expired takes no arguments and no options.');
    }
    const input: Input | undefined = problems.length > 0 ? undefined : { command: 'delete-expired', retentionDays: config.retentionDays };
    return { input, source: undefined, problems, showUsage: false };
  }
  const notes = estimate ? config.problems.map((problem) => `${problem} The estimate uses the default of ${DEFAULT_CREDIT_BUDGET}, and find refuses to start until it is fixed.`) : [];
  if (!estimate) {
    problems.push(...config.problems);
  }
  // A token that is set but not usable says nothing about the mode, so the run is neither live nor mock: it does not start.
  const source = estimate || !config.tokenUsable ? undefined : sourceFor(args, config, example, problems);
  const { retentionDays } = config;
  const { platforms, text, filters, creators, picks, budget, again, showUsage } = checkCommand(args, config, problems);
  const [platform] = platforms;
  if (platform === undefined || problems.length > 0) {
    return { input: undefined, source, problems, showUsage };
  }
  if (estimate) {
    const budgetFrom = budgetTyped ? '--max-credits' : config.budgetSet ? 'MODASH_CREDIT_BUDGET' : 'the default';
    return { input: { command: 'estimate', mock: args.options.mock === true, brief: { platforms, ...filters }, creators, picks, budget, retentionDays, budgetFrom, notes, again }, source, problems, showUsage };
  }
  if (source === undefined) {
    return { input: undefined, source, problems, showUsage };
  }
  const input: Input = args.command === 'locations' ? { command: 'locations', source, platform, text } : { command: 'find', source, example, brief: { platforms, ...filters }, creators, picks, budget, retentionDays, again };
  return { input, source, problems, showUsage };
}

const ONE_VALUE_OPTIONS = ['location', 'followers', 'last-posted', 'creators', 'pick', 'max-credits'] as const;
type OneValueOption = (typeof ONE_VALUE_OPTIONS)[number];
const takesOneValue = (name: string): name is OneValueOption => ONE_VALUE_OPTIONS.some((option) => option === name);

interface Options extends Partial<Record<OneValueOption, string>> {
  mock?: boolean;
}

export interface Args {
  command: Command;
  values: string[];
  /** The options as typed. One the user did not give, or gave with no usable value, is absent. */
  options: Options;
  /** The name of every known option typed, once per time it was typed. */
  given: string[];
  /** Unknown options, options with no value, and the like. They join the other problems of the run. */
  problems: string[];
}

const OPTION_TYPES = {
  ...Object.fromEntries(ONE_VALUE_OPTIONS.map((name) => [name, { type: 'string' }])),
  mock: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

interface OptionToken {
  name: string;
  rawName: string;
  value: string | undefined;
  inlineValue: boolean | undefined;
}

/**
 * Reads the command line without stopping at the first mistake, so every problem with it is listed at once. Node's
 * strict mode would throw on the first unknown option, and read a value that starts with a dash as an error.
 */
export function readArgs(argv: string[]): Args {
  const { tokens } = readTokens(argv);
  // Node reads an unknown option as one with no value, so the word after it would count as an argument. It is taken
  // as that option's value instead, so `--creatros 2` is one problem, not two.
  const isUnknownOptionsValue = (i: number): boolean => {
    const before = tokens[i - 1];
    return before?.kind === 'option' && !Object.hasOwn(OPTION_TYPES, before.name) && before.value === undefined;
  };
  const positionals = tokens.flatMap((token, i) => (token.kind === 'positional' && !isUnknownOptionsValue(i) ? [token.value] : []));
  const optionTokens = tokens.flatMap((token) => (token.kind === 'option' ? [token] : []));
  const options: Options = {};
  const problems: string[] = [];
  const unknown: string[] = [];
  for (const token of optionTokens) {
    readOption(token, options, problems, unknown);
  }
  if (unknown.length > 0) {
    problems.push(`Unknown option${unknown.length === 1 ? '' : 's'} ${uniq(unknown).join(', ')}. Add -h to list the options.`);
  }
  const given = optionTokens.flatMap(({ name }) => (Object.hasOwn(OPTION_TYPES, name) ? [name] : []));
  const [command, ...rest] = positionals;
  if (!isCommand(command)) {
    const problem = command === undefined ? 'Give a command.' : `Unknown command "${command}".`;
    throw new UsageError(`${problem} Use ${COMMANDS.join(', ')}.\n\n${USAGE}`);
  }
  if (command === 'find-example' && (rest.length > 0 || optionTokens.length > 0)) {
    throw new UsageError(`find-example takes no arguments and no options: it runs one fixed search and picks from it. Use find for your own.\n\n${USAGE}`);
  }
  const timesGiven = countBy(given.filter((name) => name !== 'mock'));
  problems.push(...Object.keys(pickBy(timesGiven, (times) => times > 1)).map((name) => `--${name} is given more than once. It takes one value.`));
  return { command, values: rest, options, given, problems };
}

const readTokens = (argv: string[]) => parseArgs({ args: argv, allowPositionals: true, options: OPTION_TYPES, tokens: true, strict: false });

/** True when -h or --help is among the arguments, whatever else is. */
export function asksForHelp(argv: string[]): boolean {
  for (const arg of argv) {
    if (arg === '--') return false;
    if (arg === '-h' || arg === '--help') return true;
  }
  return false;
}

/** Puts one typed option into `options`, or says what is wrong with it. */
function readOption({ name, rawName, value, inlineValue }: OptionToken, options: Options, problems: string[], unknown: string[]): void {
  if (name === 'mock') {
    if (value === undefined) {
      options.mock = true;
    } else {
      problems.push(`--mock takes no value, got "${rawName}=${value}".`);
    }
    return;
  }
  if (!takesOneValue(name)) {
    unknown.push(rawName);
    return;
  }
  if (value === undefined) {
    problems.push(`${rawName} takes a value.`);
    return;
  }
  if (!inlineValue && value.startsWith('-')) {
    problems.push(`${rawName} is followed by "${value}", which starts with a dash. If that is its value, write ${rawName}=${value}.`);
    return;
  }
  options[name] = value;
}

const isCommand = (value: string | undefined): value is Command => COMMANDS.some((command) => command === value);

/** --mock, find-example or no token means mock mode. A run with a token and no --mock is live. */
function sourceFor({ options }: Args, config: Config, example: boolean, problems: string[]): Source | undefined {
  const asked = options.mock === true || example;
  if (asked || !config.apiToken) {
    try {
      return { kind: 'mock', fixtures: loadFixtures(), byDefault: !asked };
    } catch (error) {
      problems.push(`could not read the mock data: ${reason(error)}`);
      return undefined;
    }
  }
  return { kind: 'live', apiToken: config.apiToken };
}

type Filters = Omit<Brief, 'platforms'>;

interface Checked {
  /** Empty when no platform could be read. */
  platforms: Platform[];
  text: string;
  filters: Filters;
  creators: number;
  picks: Picks;
  budget: number;
  /** The arguments that give the same search again. */
  again: string[];
  showUsage: boolean;
}

/** Plain digits only: Number() alone would read "0x10" as 16 and "" as 0. */
const creatorsSchema = z.string().refine(isDecimal).transform(Number).pipe(z.number().int().min(1).max(MAX_CREATORS));

function checkCommand({ command, values, options, given }: Args, config: Config, problems: string[]): Checked {
  /** The option's value read by `read`, or `fallback` when it was not given. A value `read` refuses becomes a problem. */
  const option = <T>(raw: string | undefined, read: (text: string) => T, fallback: T): T => {
    if (raw === undefined) {
      return fallback;
    }
    try {
      return read(raw);
    } catch (error) {
      problems.push(`${reason(error)}.`);
      return fallback;
    }
  };
  const { platforms, text, showUsage } = readPositionals(command, values, problems);
  const location = options.location?.trim();
  if (location === '') {
    problems.push('--location takes the title of a location, got nothing.');
  }
  const filters: Filters = {
    location: location === '' ? undefined : location,
    followers: option(options.followers, followersFrom, undefined),
    lastPosted: option(options['last-posted'], lastPostedFrom, undefined),
  };
  const creators = option(options.creators, numberOption('creators', creatorsSchema, `a whole number from 1 to ${number(MAX_CREATORS)}`), DEFAULT_CREATORS);
  const picks = option<Picks>(options.pick, (list) => picksFrom(list, platforms), new Set());
  const budget = option(
    options['max-credits'],
    numberOption('max-credits', creditBudgetSchema, `a number of ${SEARCH_PAGE_HOLD} or more, the most one page of results can cost`),
    config.creditBudget,
  );
  const refused = uniq(given).filter((name) => !takesOption[command](name));
  problems.push(...refused.map((name) => `${command} does not take --${name}.`));
  // As typed, so the next command a run prints is the one the user would write. Only --max-credits the user typed
  // goes in it: the tool never raises, nor fixes, a budget the user did not give.
  const again = [
    ...platforms,
    ...(filters.location === undefined ? [] : ['--location', filters.location]),
    ...ONE_VALUE_OPTIONS.filter((name) => name !== 'location' && options[name] !== undefined).flatMap((name) => [`--${name}`, String(options[name]).trim()]),
  ];
  return { platforms, text, filters, creators, picks, budget, again, showUsage };
}

/** Reads an option that is a number, by the schema that says which numbers it takes. */
const numberOption =
  <T>(name: string, schema: z.ZodType<T>, rule: string) =>
  (raw: string): T => {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`--${name} must be ${rule}, got "${raw}"`);
    }
    return parsed.data;
  };

/** find takes one to three platforms. locations takes one platform and the text to look up. */
function readPositionals(command: Command, values: string[], problems: string[]): Pick<Checked, 'platforms' | 'text' | 'showUsage'> {
  if (command === 'locations') {
    const [first = '', text = ''] = values;
    if (values.length !== 2) {
      problems.push(`locations takes a platform and the text to look up, got ${values.length === 0 ? 'nothing' : values.map((v) => `"${v}"`).join(' ')}.`);
      return { platforms: [], text, showUsage: true };
    }
    if (text.trim() === '') {
      problems.push('locations takes the text to look up, such as "united".');
    }
    return { platforms: platformsFrom([first], problems), text: text.trim(), showUsage: false };
  }
  if (values.length === 0) {
    problems.push(`${command} takes one or more platforms, got nothing.`);
    return { platforms: [], text: '', showUsage: true };
  }
  return { platforms: platformsFrom(values, problems), text: '', showUsage: false };
}

/** Every value must be a platform, and none twice. One that is not stops the run, as a typo there would search the wrong place. */
function platformsFrom(values: string[], problems: string[]): Platform[] {
  const typed = values.map((value) => value.trim().toLowerCase());
  const wrong = values.filter((value) => !isPlatform(value.trim().toLowerCase()));
  if (wrong.length > 0) {
    problems.push(`${wrong.map((value) => `"${value}"`).join(', ')} ${wrong.length === 1 ? 'is not a platform' : 'are not platforms'}. Use ${PLATFORMS.join(', ')}.`);
  }
  const platforms = typed.filter(isPlatform);
  const twice = uniq(platforms.filter((platform, i) => platforms.indexOf(platform) !== i));
  if (twice.length > 0) {
    problems.push(`${twice.join(', ')} ${twice.length === 1 ? 'is' : 'are'} given more than once. Give each platform once.`);
  }
  return wrong.length > 0 ? [] : uniq(platforms);
}
