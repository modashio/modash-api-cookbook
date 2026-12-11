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
import { type Config, creditBudgetSchema, DEFAULT_CREDIT_BUDGET, loadConfig } from './config.js';
import { type FollowerRange, followersFrom } from './coverage.js';
import { reason } from './error-message.js';
import { type Fixtures, loadFixtures } from './modash/mock.js';
import { MAX_SEARCH_PAGES, REPORT_COST, SEARCH_PAGE_HOLD, SEARCH_PAGE_SIZE } from './modash/reads.js';
import { isDecimal, round2 } from './numbers.js';

const DEFAULT_PAGES = 1;
const DEFAULT_REPORTS = 0;

/** The count makes two searches, each a page that can hold 15 results. */
export const COVERAGE_HOLD = round2(2 * SEARCH_PAGE_HOLD);

export const USAGE = `Usage:
  npm run find-example                     no token, no credits: a count and a search of the invented creators, with each API call and what it costs
  npm run locations -- <platform> <text>   free: lists the locations that match the text, with the title --location takes
  npm run coverage -- <platform> [options] counts the creators in a market with audience data and without, with two searches
  npm run find -- <platform> [options]     searches creators by their audience, and buys reports for the top results
Platforms: ${PLATFORMS.join(', ')}
Options for find. Give at least one of --location, --gender and --age. A share is a percentage: 60 means at least 60% of the audience.
  --location <title>=<share>     the audience share in a location, by its title in the locations dictionary, such as "United States=25".
                                 Give it again for a second location: a creator then needs one of them, not both
  --gender <female|male>=<share> the audience share of one gender, such as female=60
  --age <group>=<share>          the audience share of one age group (13-17, 18-24, 25-34, 35-44, 45-64, 65+) or of a range
                                 of them, such as 18-34=30
  --credibility <share>          instagram only: the least audience credibility, such as 75
  --sort <${SORTS.join('|')}>   the share the results are ranked by, largest first (default: the first of these three you gave)
  --pages <n>                    pages of ${SEARCH_PAGE_SIZE} results to read (default: ${DEFAULT_PAGES})
  --reports <n>                  buy a full report for each of the top n results, ${REPORT_COST} credit each (default: ${DEFAULT_REPORTS})
  --max-credits <n>              stop before this run could spend more than n credits (default: MODASH_CREDIT_BUDGET, or 10)
Options for coverage. Give at least one of the first two.
  --creator-location <title>     where the creators are, by its title in the locations dictionary, such as "United States"
  --followers <range>            the creators' follower range, such as 10000-100000, or 10000+
  --max-credits <n>              as for find. Must be ${COVERAGE_HOLD} or more
Options for every command but find-example:
  --mock                         answer from the invented fixtures, with no network (default: on when no token is set)
  -h, --help                     print this text
Exit codes: 0 done, 1 stopped early or a report failed (the last lines say whether to run it again), 2 the run did not start, 130 Ctrl-C.`;

const COMMANDS = ['find-example', 'locations', 'coverage', 'find'] as const;
export type Command = (typeof COMMANDS)[number];

const COVERAGE_OPTIONS = ['creator-location', 'followers'];
const AUDIENCE_OPTIONS = ['location', 'gender', 'age'];

/** The options each command reads. Any other one given to it is a mistake, and the run says so. */
const takesOption: Record<Command, (name: string) => boolean> = {
  'find-example': () => false,
  locations: (name) => name === 'mock',
  coverage: (name) => [...COVERAGE_OPTIONS, 'max-credits', 'mock'].includes(name),
  find: (name) => !COVERAGE_OPTIONS.includes(name),
};

export class UsageError extends Error {}

/** Where the answers come from: the API with a token, else the fixtures (mock mode). */
export type Source = { kind: 'mock'; fixtures: Fixtures; byDefault: boolean } | { kind: 'live'; apiToken: string };

export interface Search {
  brief: Brief;
  pages: number;
  reports: number;
}

/** The market `coverage` counts, as typed. */
export interface MarketAsk {
  location: string | undefined;
  followers: FollowerRange | undefined;
}

export interface Input {
  source: Source;
  command: Command;
  /** True for a run find-example makes: mock mode, with each API call printed. */
  example: boolean;
  platform: Platform;
  /** The text `locations` looks up. Empty for the other commands. */
  text: string;
  search: Search;
  market: MarketAsk;
  budget: number;
}

export const problemsMessage = (problems: string[]): string =>
  problems.length === 1 ? (problems[0] ?? '') : `The run did not start:\n${problems.map((p) => `  - ${p}`).join('\n')}`;

/**
 * Nothing is written and no call is made before the arguments and the environment pass. Their problems are listed
 * together, and the free location lookups add theirs to the same list. `input` is undefined when there is no source of
 * answers or no platform, so nothing more can be checked.
 */
export function parseInput(args: Args, env: NodeJS.ProcessEnv, example: boolean): { input: Input | undefined; problems: string[]; showUsage: boolean } {
  const problems: string[] = [...args.problems];
  const config = readConfig(env, problems);
  const source = sourceFor(args, config, example, problems);
  const { platform, text, filters, market, sortBy, pages, reports, budget, showUsage } = checkCommand(args, config, problems);
  if (source === undefined || platform === undefined) {
    return { input: undefined, problems, showUsage };
  }
  const input = { source, command: args.command, example, platform, text, search: { brief: { ...filters, platform, sortBy }, pages, reports }, market, budget };
  return { input, problems, showUsage };
}

const DEFAULT_CONFIG: Config = { apiToken: undefined, creditBudget: DEFAULT_CREDIT_BUDGET };

function readConfig(env: NodeJS.ProcessEnv, problems: string[]): Config {
  try {
    return loadConfig(env);
  } catch (error) {
    problems.push(reason(error));
    return DEFAULT_CONFIG;
  }
}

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
  const { tokens } = parseArgs({ args: argv, allowPositionals: true, options: OPTION_TYPES, tokens: true, strict: false });
  // Node reads an unknown option as one with no value, so the word after it would count as an argument. It is taken
  // as that option's value instead, so `--reprots 2` is one problem, not two.
  const isUnknownOptionsValue = (i: number): boolean => {
    const before = tokens[i - 1];
    return before?.kind === 'option' && !Object.hasOwn(OPTION_TYPES, before.name) && before.value === undefined;
  };
  const positionals = tokens.flatMap((token, i) => (token.kind === 'positional' && !isUnknownOptionsValue(i) ? [token.value] : []));
  const optionTokens = tokens.flatMap((token) => (token.kind === 'option' ? [token] : []));
  if (optionTokens.some(({ name }) => name === 'help')) {
    return 'help';
  }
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
    throw new UsageError(`find-example takes no arguments and no options: it runs one fixed count and one fixed search. Use coverage and find for your own.\n\n${USAGE}`);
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

function sourceFor({ options }: Args, config: Config, example: boolean, problems: string[]): Source | undefined {
  const asked = options.mock === true || example;
  if (!asked && config.apiToken) {
    return { kind: 'live', apiToken: config.apiToken };
  }
  // With no token, mock mode is the only run that can work, so it is the default. --mock is the only switch.
  try {
    return { kind: 'mock', fixtures: loadFixtures(), byDefault: !asked };
  } catch (error) {
    problems.push(`could not read the mock data: ${reason(error)}`);
    return undefined;
  }
}

/** The audience filters of a search, before the platform and the sort are known to be usable. */
type Filters = Omit<Brief, 'sortBy' | 'platform'>;

interface Checked {
  /** Undefined when the platform was missing or not one of the three. */
  platform: Platform | undefined;
  text: string;
  filters: Filters;
  market: MarketAsk;
  sortBy: SortBy;
  pages: number;
  reports: number;
  budget: number;
  showUsage: boolean;
}

/** Plain digits only: Number() alone would read "0x10" as 16 and "" as 0. */
const digits = z.string().refine(isDecimal).transform(Number);
const pagesSchema = digits.pipe(z.number().int().min(1).max(MAX_SEARCH_PAGES));
const reportsSchema = digits.pipe(z.number().int().min(0));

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
  const { platform, text, showUsage } = readPositionals(command, values, problems);
  const filters: Filters = {
    locations: (options.location ?? []).flatMap((raw) => option<Brief['locations']>(raw, (typed) => [locationFrom(typed)], [])),
    gender: option(options.gender, genderFrom, undefined),
    age: option(options.age, ageFrom, undefined),
    credibility: option(options.credibility, credibilityFrom, undefined),
  };
  const pages = option(options.pages, numberOption('pages', pagesSchema, `a whole number from 1 to ${MAX_SEARCH_PAGES}`), DEFAULT_PAGES);
  const reports = option(options.reports, numberOption('reports', reportsSchema, 'a whole number, 0 or more'), DEFAULT_REPORTS);
  const budget = option(
    options['max-credits'],
    numberOption('max-credits', creditBudgetSchema, `a number of ${SEARCH_PAGE_HOLD} or more, the hold of one page of results`),
    config.creditBudget,
  );
  const creatorLocation = options['creator-location']?.trim();
  const market: MarketAsk = {
    location: creatorLocation === '' ? undefined : creatorLocation,
    followers: option(options.followers, followersFrom, undefined),
  };
  const refused = uniq(given).filter((name) => !takesOption[command](name));
  problems.push(...refused.map((name) => `${command} does not take --${name}.`));
  if (command !== 'find') {
    if (command === 'coverage') {
      problems.push(...coverageProblems(creatorLocation === '', market.location !== undefined || given.includes('followers'), budget));
    }
    return { platform, text, filters, market, sortBy: 'location', pages, reports, budget, showUsage };
  }
  const sortBy = sortOf(options.sort, filters, problems);
  const audienceGiven = AUDIENCE_OPTIONS.some((name) => given.includes(name));
  problems.push(...searchProblems(platform, filters, options.credibility !== undefined, audienceGiven, pages, reports));
  return { platform, text, filters, market, sortBy, pages, reports, budget, showUsage };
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

/** The first argument is the platform. `locations` takes the text to look up after it. */
function readPositionals(command: Command, values: string[], problems: string[]): Pick<Checked, 'platform' | 'text' | 'showUsage'> {
  const takes = command === 'locations' ? 'a platform and the text to look up' : 'a platform';
  const [first = '', text = ''] = values;
  if (values.length !== (command === 'locations' ? 2 : 1)) {
    const got = values.length === 0 ? 'nothing' : values.map((v) => `"${v}"`).join(' ');
    problems.push(`${command} takes ${takes}, got ${got}.`);
    return { platform: undefined, text, showUsage: true };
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

function coverageProblems(blankLocation: boolean, marketGiven: boolean, budget: number): string[] {
  return compact([
    blankLocation && '--creator-location takes the title of a location, got nothing.',
    !blankLocation && !marketGiven && 'Give at least one of --creator-location and --followers.',
    budget + 1e-9 < COVERAGE_HOLD && `coverage makes 2 searches, so --max-credits must be ${COVERAGE_HOLD} or more, got ${budget}.`,
  ]);
}

function searchProblems(platform: Platform | undefined, filters: Filters, credibilityGiven: boolean, audienceGiven: boolean, pages: number, reports: number): string[] {
  const titles = filters.locations.map(({ title }) => title.toLowerCase());
  return compact([
    !audienceGiven && 'Give at least one of --location, --gender and --age.',
    credibilityGiven && platform !== undefined && platform !== 'instagram' && `--credibility works on instagram only: the ${platform} search has no credibility filter.`,
    new Set(titles).size < titles.length && 'The same --location is given twice.',
    reports > pages * SEARCH_PAGE_SIZE && `--reports ${reports} is more than the ${pages * SEARCH_PAGE_SIZE} results --pages ${pages} can return.`,
  ]);
}
