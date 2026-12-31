import { parseArgs } from 'node:util';

import { compact, countBy, uniq } from 'lodash-es';
import * as z from 'zod';

import {
  ageFrom,
  type Brief,
  credibilityFrom,
  genderFrom,
  isPlatform,
  isSort,
  locationFrom,
  PLATFORMS,
  type Platform,
  SORTS,
  type SortBy,
} from './audience.js';
import { creditBudgetSchema, DEFAULT_CREDIT_BUDGET, DEFAULT_RETENTION_DAYS, loadBudget, loadToken } from './config.js';
import { type FollowerRange, followersFrom } from './coverage.js';
import { reason } from './error-message.js';
import { type Fixtures, loadFixtures } from './modash/mock.js';
import { MAX_SEARCH_PAGES, REPORT_COST, SEARCH_PAGE_HOLD, SEARCH_PAGE_SIZE } from './modash/reads.js';
import { isDecimal, round2 } from './numbers.js';

const DEFAULT_PAGES = 1;
/** estimate prices this many reports when --reports is not given: the cost of one. */
const DEFAULT_ESTIMATE_REPORTS = 1;

/** The count makes two searches, each a page that can hold 15 results. */
export const COVERAGE_HOLD = round2(2 * SEARCH_PAGE_HOLD);

export const USAGE = `Usage:
  npm run help                              show this help, also available with -h or --help on every command
  npm run dev                               alias for find-example
  npm run estimate -- [options]             free, and sends nothing: the most each paid command can cost, and what the budget covers
  npm run locations -- <platform> <text>    free: lists the locations that match the text, with the title --location takes
  npm run coverage -- <platform> [options]  counts the creators in a market with audience data and without, with two searches.
                                            A count that stopped after its first search resumes: a rerun makes only the second
  npm run find -- <platform> [options]      searches creators by their audience, and writes them to a results file
  npm run reports -- <results file> <n>     buys a full report for each of the top n creators in a results file that find wrote
  npm run find-example                      no token, no credits: estimate, coverage, find and reports on the invented creators, with each API call and what it costs
  npm run delete-expired                    no token, nothing sent: deletes results and reports past OUTPUT_RETENTION_DAYS (default: ${DEFAULT_RETENTION_DAYS}).
                                            find and reports do this too before they start
Platforms: ${PLATFORMS.join(', ')}
Options for estimate:
  --pages <n>                    the pages of results find would read (default: ${DEFAULT_PAGES})
  --reports <n>                  the reports the reports command would buy (default: ${DEFAULT_ESTIMATE_REPORTS})
Options for find. Give at least one of --location, --gender and --age. A share is a percentage: 60 means at least 60% of the audience.
  --location <title>=<share>     the audience share in a location, by its title in the locations dictionary, such as "United States=25".
                                 Give it again for a second location: a creator then needs one of them, not both
  --gender <female|male>=<share> the audience share of one gender, such as female=60
  --age <group>=<share>          the audience share of one age group (13-17, 18-24, 25-34, 35-44, 45-64, 65+) or of a range
                                 of them, such as 18-34=30
  --credibility <share>          instagram only: the least audience credibility, such as 75
  --sort <${SORTS.join('|')}>   the share the results are ranked by, largest first (default: location, then gender, then age, regardless of flag order)
  --pages <n>                    pages of ${SEARCH_PAGE_SIZE} results to read (default: ${DEFAULT_PAGES})
Options for coverage. Give at least one of the first two.
  --creator-location <title>     where the creators are, by its title in the locations dictionary, such as "United States"
  --followers <range>            the creators' follower range, such as 10000-100000, or 10000+
Options for estimate, coverage, find and reports:
  --max-credits <n>              budget per run (default: MODASH_CREDIT_BUDGET, or ${DEFAULT_CREDIT_BUDGET})
                                 minimum ${SEARCH_PAGE_HOLD} for estimate and find, ${COVERAGE_HOLD} for coverage, ${REPORT_COST} to buy a report
                                 saved reports are free and need no token or budget
Options for locations, coverage, find and reports:
  --mock                         answer from the invented fixtures, with no network (default: on when no token is set)
Mock example with a sample budget of 2 credits. Nothing is sent or spent.
  npm run find -- instagram --gender female=60 --mock --max-credits 2
Exit codes: 0 done, nothing left that a rerun can get, 1 stopped early or a report a rerun can get failed: run it again, 2 the run did not start, 70 a bug in the tool, 130 Ctrl-C.`;

const COMMANDS = ['find-example', 'estimate', 'locations', 'coverage', 'find', 'reports', 'delete-expired'] as const;
export type Command = (typeof COMMANDS)[number];

const COVERAGE_OPTIONS = ['creator-location', 'followers'];
const AUDIENCE_OPTIONS = ['location', 'gender', 'age'];

/** The options each command reads. Any other one given to it is a mistake, and the run says so. */
export const takesOption: Record<Command, (name: string) => boolean> = {
  'find-example': () => false,
  estimate: (name) => ['pages', 'reports', 'max-credits'].includes(name),
  locations: (name) => name === 'mock',
  coverage: (name) => [...COVERAGE_OPTIONS, 'max-credits', 'mock'].includes(name),
  find: (name) => [...AUDIENCE_OPTIONS, 'credibility', 'sort', 'pages', 'max-credits', 'mock'].includes(name),
  reports: (name) => ['max-credits', 'mock'].includes(name),
  'delete-expired': () => false,
};

export class UsageError extends Error {}

/**
 * The last line of a mock run that did not start. It makes no claim that a run with a token stops on the same
 * problems: some, such as a results file of real creators, are mock mode's own.
 */
export const MOCK_REFUSED =
  'Mock mode: nothing was sent and nothing was spent. A run with a token checks its input too before its first paid call, so a run it refuses spends nothing either.';

/** Where the answers come from: the API with a token, else the fixtures (mock mode). */
export type Source = { kind: 'mock'; fixtures: Fixtures; byDefault: boolean } | { kind: 'live'; apiToken: string };

/** The market `coverage` counts, as typed. */
export interface MarketAsk {
  location: string | undefined;
  followers: FollowerRange | undefined;
}

/** A command that sends requests, to the API or to the fixtures. */
interface Sends {
  source: Source;
  /** True for a run find-example makes: mock mode, with each API call printed. */
  example: boolean;
}

export interface EstimateInput {
  command: 'estimate';
  pages: number;
  reports: number;
  budget: number;
}

export interface LocationsInput extends Sends {
  command: 'locations';
  platform: Platform;
  /** The text to look up. */
  text: string;
}

export interface CoverageInput extends Sends {
  command: 'coverage';
  platform: Platform;
  market: MarketAsk;
  budget: number;
}

export interface FindInput extends Sends {
  command: 'find';
  brief: Brief;
  pages: number;
  budget: number;
}

export interface ReportsInput extends Sends {
  command: 'reports';
  /** The results file find wrote, as typed. */
  resultsFile: string;
  /** How many of the top creators get a report. */
  count: number;
  budget: number;
}

export type SendingInput = LocationsInput | CoverageInput | FindInput | ReportsInput;
/** What one command runs with, after every check of the arguments and the environment passed. */
export type Input = EstimateInput | SendingInput;

export function problemsMessage(problems: string[]): string {
  const lines = problems.slice(0, 20).map((problem) => problem.replace(/[\r\n]+/g, ' '));
  const message = lines.length === 1 ? lines[0] : ['The run did not start:', ...lines.map((line) => `  - ${line}`)].join('\n');
  return `${message}\nFix or remove these lines, then run the command again.`;
}

/** The checked input, or undefined when nothing more can be checked, and every problem found. `mock` is true for a mock run. */
export interface Parsed {
  input: Input | undefined;
  problems: string[];
  showUsage: boolean;
  mock: boolean;
}

/**
 * Nothing is written and no call is made before the arguments and the environment pass. Their problems are listed
 * together before any location lookup. `input` is undefined when there is no source of
 * answers, or no platform or results file, so nothing more can be checked.
 */
export function parseInput(args: Args, env: NodeJS.ProcessEnv, example: boolean): Parsed {
  const problems: string[] = [...args.problems];
  const { command, given } = args;
  problems.push(...uniq(given).filter((name) => !takesOption[command](name)).map((name) => refusedOption(command, name)));
  const option = optionReader(problems);
  if (command === 'find-example' || command === 'delete-expired') {
    throw new UsageError(`${command} runs on its own.`);
  }
  if (command === 'estimate') {
    return { ...checkEstimate(args, budgetOf(args, env, option, problems), option, problems), mock: false };
  }
  const source = sourceFor(args, env, example, problems);
  const mock = source?.kind === 'mock';
  if (command === 'reports') {
    const budget = budgetOf(args, env, option, problems);
    const { resultsFile, count, showUsage } = readReportsPositionals(args.values, problems);
    if (budget + 1e-9 < REPORT_COST) {
      problems.push(`reports buys reports of ${REPORT_COST} credit each, so --max-credits must be ${REPORT_COST} or more, got ${budget}.`);
    }
    const input = showUsage || source === undefined || resultsFile === undefined ? undefined : { command, source, example, resultsFile, count, budget };
    return { input, problems, showUsage, mock };
  }
  const { platform, text, showUsage } = readPositionals(command, args.values, problems);
  if (command === 'locations') {
    const input = source === undefined || platform === undefined ? undefined : { command, source, example, platform, text };
    return { input, problems, showUsage, mock };
  }
  const budget = budgetOf(args, env, option, problems);
  if (command === 'coverage') {
    const market = checkCoverage(args, budget, option, problems);
    const input = source === undefined || platform === undefined ? undefined : { command, source, example, platform, market, budget };
    return { input, problems, showUsage, mock };
  }
  const { filters, sortBy, pages } = checkFind(args, platform, option, problems);
  const input = source === undefined || platform === undefined ? undefined : { command, source, example, brief: { ...filters, platform, sortBy }, pages, budget };
  return { input, problems, showUsage, mock };
}

/** Says what is wrong with an option the command does not read. --reports on find gets the command that does it. */
function refusedOption(command: Command, name: string): string {
  if (command === 'find' && name === 'reports') {
    return 'find does not take --reports. find writes the results file, then "npm run reports -- <results file> <n>" buys the reports.';
  }
  return `${command} does not take --${name}.`;
}

/** A setting from the environment, or `fallback` with the problem listed, so the other checks still run. */
function readEnv<T>(load: () => T, fallback: T, problems: string[]): T {
  try {
    return load();
  } catch (error) {
    problems.push(`${reason(error)}.`);
    return fallback;
  }
}

type OptionReader = <T>(raw: string | undefined, read: (text: string) => T, fallback: T) => T;

/** The option's value read by `read`, or `fallback` when it was not given. A value `read` refuses becomes a problem. */
const optionReader =
  (problems: string[]): OptionReader =>
  (raw, read, fallback) => {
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

/** The options that take one value each. `--location` takes several, and `--mock` and `-h` none. */
const ONE_VALUE_OPTIONS = ['creator-location', 'followers', 'gender', 'age', 'credibility', 'sort', 'pages', 'reports', 'max-credits'] as const;
type OneValueOption = (typeof ONE_VALUE_OPTIONS)[number];
const takesOneValue = (name: string): name is OneValueOption => ONE_VALUE_OPTIONS.some((option) => option === name);

interface Options extends Partial<Record<OneValueOption, string>> {
  location?: string[];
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
  location: { type: 'string', multiple: true },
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
export function readArgs(argv: string[]): Args | 'help' {
  // parseArgs can consume the terminator or a help flag as the missing value of a preceding option.
  const end = argv.indexOf('--');
  const prefix = end < 0 ? argv : argv.slice(0, end);
  if (prefix.includes('--help') || prefix.includes('-h')) {
    return 'help';
  }
  // A missing value must not swallow the next option and hide its own validation errors.
  const missing = new Set<number>();
  const args = prefix.map((arg, i) => {
    const name = arg.slice(2);
    if (arg.startsWith('--') && (takesOneValue(name) || name === 'location') && /^--|^-[a-z]/i.test(prefix[i + 1] ?? '')) {
      missing.add(i);
      return `${arg}=`;
    }
    return arg;
  });
  const { tokens } = parseArgs({ args, allowPositionals: true, options: OPTION_TYPES, tokens: true, strict: false });
  // Node reads an unknown option as one with no value, so the word after it would count as an argument. It is taken
  // as that option's value instead, so `--reprots 2` is one problem, not two.
  const isUnknownOptionsValue = (i: number): boolean => {
    const before = tokens[i - 1];
    return before?.kind === 'option' && !Object.hasOwn(OPTION_TYPES, before.name) && before.value === undefined;
  };
  const positionals = tokens.flatMap((token, i) => (token.kind === 'positional' && !isUnknownOptionsValue(i) ? [token.value] : []));
  if (end >= 0) {
    positionals.push(...argv.slice(end + 1));
  }
  const optionTokens = tokens.flatMap((token) => (token.kind === 'option' ? [token] : []));
  if (optionTokens.some(({ name }) => name === 'help')) {
    return 'help';
  }
  const options: Options = {};
  const problems: string[] = [];
  const unknown: string[] = [];
  for (const token of optionTokens) {
    readOption(missing.has(token.index) ? { ...token, value: undefined } : token, options, problems, unknown);
  }
  if (unknown.length > 0) {
    problems.push(`Unknown option${unknown.length === 1 ? '' : 's'} ${uniq(unknown).join(', ')}. Add -h to list the options.`);
  }
  const given = optionTokens.flatMap(({ name }) => (Object.hasOwn(OPTION_TYPES, name) ? [name] : []));
  const [command, ...rest] = positionals;
  if (!isCommand(command)) {
    const problem = command === undefined ? 'Give a command.' : `Unknown command "${command}".`;
    // A --mock run that did not start ends with the line that says it cost nothing, after the usage.
    throw new UsageError(`${problem} Use ${COMMANDS.join(', ')}.\n\n${USAGE}${options.mock === true ? `\n${MOCK_REFUSED}` : ''}`);
  }
  if (command === 'delete-expired' && (rest.length > 0 || optionTokens.length > 0)) {
    throw new UsageError('delete-expired takes no arguments and no options. It deletes from output/.');
  }
  if (command === 'find-example' && (rest.length > 0 || optionTokens.length > 0)) {
    throw new UsageError(`find-example takes no arguments and no options: it runs one fixed count and one fixed search. Use coverage and find for your own.\n\n${USAGE}\n${MOCK_REFUSED}`);
  }
  problems.push(...repeatedOptions(given).map((name) => `--${name} is given more than once. It takes one value.`));
  return { command, values: rest, options, given, problems };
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
  if (name !== 'location' && !takesOneValue(name)) {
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
  if (name === 'location') {
    options.location = [...(options.location ?? []), value];
  } else {
    options[name] = value;
  }
}

const takesSeveral = (name: string): boolean => name === 'location';

function repeatedOptions(given: string[]): string[] {
  const times = countBy(given.filter((name) => !takesSeveral(name)));
  return Object.entries(times).flatMap(([name, n]) => (n > 1 ? [name] : []));
}

const isCommand = (value: string | undefined): value is Command => COMMANDS.some((command) => command === value);

/**
 * Mock mode reads no token. Without --mock, a token that is set but cannot be used is a problem, not mock mode. With
 * no token, mock mode is the only run that can work, so it is the default. --mock is the only switch. Mock data the
 * tool cannot read is a bug in the tool, so it throws.
 */
function sourceFor({ options }: Args, env: NodeJS.ProcessEnv, example: boolean, problems: string[]): Source | undefined {
  const asked = options.mock === true || example;
  if (asked) {
    return { kind: 'mock', fixtures: loadFixtures(), byDefault: false };
  }
  const token = readEnv(() => loadToken(env), null, problems);
  if (token === null) {
    return undefined;
  }
  return token === undefined ? { kind: 'mock', fixtures: loadFixtures(), byDefault: true } : { kind: 'live', apiToken: token };
}

/** The audience filters of a search, before the platform and the sort are known to be usable. */
type Filters = Omit<Brief, 'sortBy' | 'platform'>;

/** Plain digits only: Number() alone would read "0x10" as 16 and "" as 0. */
const digits = z.string().refine(isDecimal).transform(Number);
const pagesSchema = digits.pipe(z.number().int().min(1).max(MAX_SEARCH_PAGES));
const countSchema = digits.pipe(z.number().int().min(1));

const pagesOf = ({ options }: Args, option: OptionReader): number =>
  option(options.pages, numberOption('pages', pagesSchema, `a whole number from 1 to ${MAX_SEARCH_PAGES}`), DEFAULT_PAGES);

/** --max-credits when it is given, so MODASH_CREDIT_BUDGET is read only when the run needs it. */
function budgetOf({ options }: Args, env: NodeJS.ProcessEnv, option: OptionReader, problems: string[]): number {
  const raw = options['max-credits'];
  const fallback = raw === undefined ? readEnv(() => loadBudget(env), DEFAULT_CREDIT_BUDGET, problems) : DEFAULT_CREDIT_BUDGET;
  return option(raw, numberOption('max-credits', creditBudgetSchema, `a number of ${SEARCH_PAGE_HOLD} or more, the hold of one page of results`), fallback);
}

function checkEstimate(args: Args, budget: number, option: OptionReader, problems: string[]): { input: EstimateInput; problems: string[]; showUsage: boolean } {
  if (args.values.length > 0) {
    problems.push(`estimate takes no arguments, only options, got ${args.values.map((v) => `"${v}"`).join(' ')}.`);
  }
  const pages = pagesOf(args, option);
  const reports = option(args.options.reports, numberOption('reports', countSchema, 'a whole number, 1 or more'), DEFAULT_ESTIMATE_REPORTS);
  return { input: { command: 'estimate', pages, reports, budget }, problems, showUsage: args.values.length > 0 };
}

function checkCoverage({ options, given }: Args, budget: number, option: OptionReader, problems: string[]): MarketAsk {
  const creatorLocation = options['creator-location']?.trim();
  const market: MarketAsk = {
    location: creatorLocation === '' ? undefined : creatorLocation,
    followers: option(options.followers, followersFrom, undefined),
  };
  const blankLocation = creatorLocation === '';
  const marketGiven = market.location !== undefined || given.includes('followers');
  problems.push(
    ...compact([
      blankLocation && '--creator-location takes the title of a location, got nothing.',
      !blankLocation && !marketGiven && 'Give at least one of --creator-location and --followers.',
      budget + 1e-9 < COVERAGE_HOLD && `coverage makes 2 searches, so --max-credits must be ${COVERAGE_HOLD} or more, got ${budget}.`,
    ]),
  );
  return market;
}

function checkFind(args: Args, platform: Platform | undefined, option: OptionReader, problems: string[]): { filters: Filters; sortBy: SortBy; pages: number } {
  const { options, given } = args;
  const filters: Filters = {
    locations: (options.location ?? []).flatMap((raw) => option<Brief['locations']>(raw, (typed) => [locationFrom(typed)], [])),
    gender: option(options.gender, genderFrom, undefined),
    age: option(options.age, ageFrom, undefined),
    credibility: option(options.credibility, credibilityFrom, undefined),
  };
  const sortBy = sortOf(options.sort, filters, problems);
  const titles = filters.locations.map(({ title }) => title.toLowerCase());
  problems.push(
    ...compact([
      !AUDIENCE_OPTIONS.some((name) => given.includes(name)) && 'Give at least one of --location, --gender and --age.',
      options.credibility !== undefined && platform !== undefined && platform !== 'instagram' && `--credibility works on instagram only: the ${platform} search has no credibility filter.`,
      new Set(titles).size < titles.length && 'The same --location is given twice.',
    ]),
  );
  return { filters, sortBy, pages: pagesOf(args, option) };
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

const gotText = (values: string[]): string => (values.length === 0 ? 'nothing' : values.map((v) => `"${v}"`).join(' '));

/** The first argument is the platform. `locations` takes the text to look up after it. */
function readPositionals(command: 'locations' | 'coverage' | 'find', values: string[], problems: string[]): { platform: Platform | undefined; text: string; showUsage: boolean } {
  const takes = command === 'locations' ? 'a platform and the text to look up' : 'a platform';
  const [first = '', text = ''] = values;
  if (values.length !== (command === 'locations' ? 2 : 1)) {
    problems.push(`${command} takes ${takes}, got ${gotText(values)}.`);
    return { platform: undefined, text, showUsage: problems.length === 1 };
  }
  const platform = first.trim().toLowerCase();
  if (!isPlatform(platform)) {
    problems.push(`"${first}" is not a platform. Use ${PLATFORMS.join(', ')}.`);
    return { platform: undefined, text, showUsage: false };
  }
  if (command === 'locations' && text.trim() === '') {
    problems.push('locations takes the text to look up, such as "united".');
  }
  return { platform, text: text.trim(), showUsage: false };
}

/** `reports` takes the results file find wrote, then how many of its top creators get a report. */
export function readReportsPositionals(values: string[], problems: string[]): { resultsFile: string | undefined; count: number; showUsage: boolean } {
  const [file = '', n = ''] = values;
  if (values.length !== 2) {
    problems.push(`reports takes a results file and a number of reports, got ${gotText(values)}.`);
    return { resultsFile: file.trim() || undefined, count: 0, showUsage: true };
  }
  const parsed = countSchema.safeParse(n);
  if (!parsed.success) {
    problems.push(`reports takes a whole number of reports, 1 or more, after the results file, got "${n}".`);
  }
  if (file.trim() === '') {
    problems.push('reports takes the results file find wrote, such as output/results-instagram-1a2b3c4d.jsonl, got nothing.');
    return { resultsFile: undefined, count: 0, showUsage: false };
  }
  return { resultsFile: file.trim(), count: parsed.data ?? 0, showUsage: false };
}

const filterGiven: Record<SortBy, (filters: Filters) => boolean> = {
  location: ({ locations }) => locations.length > 0,
  gender: ({ gender }) => gender !== undefined,
  age: ({ age }) => age !== undefined,
};

/** The API sorts by an audience share only when the search has that filter, so --sort must name a filter that was given. */
function sortOf(raw: string | undefined, filters: Filters, problems: string[]): SortBy {
  const fallback = SORTS.find((sort) => filterGiven[sort](filters)) ?? 'location';
  if (raw === undefined) {
    return fallback;
  }
  if (!isSort(raw)) {
    problems.push(`--sort takes ${SORTS.join(', ')}, got "${raw}".`);
    return fallback;
  }
  if (!filterGiven[raw](filters)) {
    problems.push(`--sort ${raw} needs --${raw}: the API ranks by a share only when the search filters on it.`);
    return fallback;
  }
  return raw;
}
