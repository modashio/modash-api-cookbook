import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { compact, countBy, groupBy, sumBy } from 'lodash-es';
import * as z from 'zod';

import { type CampaignPost, campaignPosts, type Term, termOf } from './campaign.js';
import { type Config, DEFAULT_RETENTION_DAYS, loadConfig, requestBudgetSchema } from './config.js';
import { type BadRow, type Creator, creatorKey, creatorLabel, type CreatorList, creatorList, RATE_COLUMN, REQUIRED_COLUMNS } from './creators.js';
import { readRows } from './csv.js';
import { estimate } from './estimate.js';
import { ATTEMPTS, liveTransport, ModashClient, type ModashRequest, requestUrl } from './modash/client.js';
import { ModashApiError } from './modash/errors.js';
import { modashFeeds, REQUESTS_PER_PAGE } from './modash/feeds.js';
import { type Fixtures, loadFixtures, mockTransport } from './modash/mock.js';
import { takeLock } from './lock.js';
import { deleteExpired, isExpired } from './retention.js';
import { openStore, readStore } from './store.js';
import {
  checkCreators,
  type CheckOptions,
  type CreatorReport,
  type CreatorState,
  dueCreators,
  mostRequestsPerCheck,
  type HistoryOptions,
  type Post,
  postIn,
  postKey,
  pullHistory,
  stateIn,
  type Tracker,
  type TrackOutcome,
  withHistoryLeft,
} from './track.js';

export interface RunOptions {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  print?: (line: string) => void;
  /** The moment the run starts. Tests set it. */
  now?: Date;
}

const HISTORY_MAX_PAGES = 10;
const CHECK_MAX_PAGES = 3;
/** The --max-pages default. An estimate counts the history pull. track-example takes it for its check step. */
const MAX_PAGES_OF: Record<Command, number> = {
  'track-example': CHECK_MAX_PAGES,
  estimate: HISTORY_MAX_PAGES,
  'pull-history': HISTORY_MAX_PAGES,
  check: CHECK_MAX_PAGES,
  find: HISTORY_MAX_PAGES,
  'delete-expired': HISTORY_MAX_PAGES,
};
const EVERY_HOURS = 24;
const UPDATE_DAYS = 7;

const USAGE = `Usage:
  npm run track-example               no token, nothing sent: the invented list, with each API request a real run makes
  npm run estimate -- <file>          no token, nothing sent: the requests the history pull and a month of checks take
  npm run pull-history -- <file>      stores each creator's older posts, once; run it again to carry on
  npm run check -- <file>             stores new posts and reads recent posts' numbers again, for each creator who is due
  npm run find -- <term> [<term>...]  lists the stored posts with a "#hashtag", an @mention or a keyword; sends nothing
  npm run delete-expired              no token, nothing sent: deletes stored posts past OUTPUT_RETENTION_DAYS. pull-history and check do this too
Options:
  --max-pages <n>        pull-history: the most pages per creator (default: ${HISTORY_MAX_PAGES}). check: the most pages per creator per check (default: ${CHECK_MAX_PAGES})
  --since <yyyy-mm-dd>   pull-history: stop once a page holds nothing newer than this date
  --every <hours>        check, estimate: hours between checks for a creator whose row has no ${RATE_COLUMN} (default: ${EVERY_HOURS})
  --update-days <n>      check: read a post's numbers again until it is this many days old (default: ${UPDATE_DAYS})
  --all                  check: check every creator now, due or not
  --pages-per-check <n>  estimate: pages one check reads (default: 1)
  --max-requests <n>     stop before this run sends more than n requests (default: MODASH_REQUEST_BUDGET, or 100)
  --mock                 answer from the invented fixtures, with no token and no network (default: on when no token is set)
  -h, --help             print this text
Settings in .env:
  OUTPUT_RETENTION_DAYS  days a stored post is kept after its numbers were last read, 1 to 365 (default: ${DEFAULT_RETENTION_DAYS})`;

const COMMANDS = ['track-example', 'estimate', 'pull-history', 'check', 'find', 'delete-expired'] as const;
type Command = (typeof COMMANDS)[number];

/** The options each command reads. One given to another command is a mistake, and the run says so. */
const OPTIONS_OF: Record<Command, readonly string[]> = {
  'track-example': [],
  estimate: ['max-pages', 'every', 'pages-per-check'],
  'pull-history': ['max-pages', 'since', 'max-requests', 'mock'],
  check: ['max-pages', 'every', 'update-days', 'all', 'max-requests', 'mock'],
  find: ['mock'],
  'delete-expired': ['mock'],
};

const EXAMPLE_FILE = fileURLToPath(new URL('../creators.example.csv', import.meta.url));
const EXAMPLE_NAME = 'creators.example.csv';
const EXAMPLE_TERMS = ['#examplebrand', '@examplebrand'];
const EXAMPLE_HISTORY_PAGES = 2;
/** Fixed, so the example runs the same whatever MODASH_REQUEST_BUDGET says. */
const EXAMPLE_BUDGET = 100;

export class UsageError extends Error {}

const MOCK_NOTE = 'the answers come from the invented creators in fixtures/, and nothing is sent.';
const NO_TOKEN_NOTE = `MODASH_API_TOKEN is not set, so this is mock mode: ${MOCK_NOTE} To read real feeds, set a token from https://marketer.modash.io/developer.`;

/**
 * Where the answers come from: nothing for an estimate or a search of stored posts, the API with a token, else the
 * fixtures (mock mode). A search sends nothing, so --mock alone picks the file it reads, never the token.
 */
type Source = { kind: 'none'; mockFiles: boolean } | { kind: 'mock'; fixtures: Fixtures; byDefault: boolean } | { kind: 'live'; apiToken: string };

interface Settings {
  /** --max-pages, or the default of the command. */
  maxPages: number;
  since: Date | undefined;
  everyHours: number;
  updateDays: number;
  pagesPerCheck: number;
  all: boolean;
  budget: number;
  retentionDays: number;
}

interface Input {
  source: Source;
  command: Command;
  /** The list file as the user named it. Empty for find. */
  file: string;
  list: CreatorList;
  terms: Term[];
  settings: Settings;
}

type Print = (line: string) => void;

export async function run({ argv, env = process.env, cwd = process.cwd(), print = console.log, now = new Date() }: RunOptions): Promise<number> {
  const input = parseInput(argv, env, cwd);
  if (input === 'help') {
    print(USAGE);
    return 0;
  }
  const { source, command, file, list, settings } = input;
  if (source.kind === 'none') {
    if (command === 'find') {
      return runFind(input.terms, source, settings.retentionDays, cwd, print, now);
    }
    if (command === 'delete-expired') {
      const files = filesIn(cwd, source.mockFiles);
      return whileLocked(files.lock, cwd, now, print, async () => {
        const deleted = deleteOld(files, openStores(files, 'resume'), settings.retentionDays, now);
        print(deletedLine(deleted, settings.retentionDays));
        return 0;
      });
    }
    print(listSummary(file, list));
    print(estimateSummary(list.creators, settings));
    return 0;
  }
  return whileLocked(filesIn(cwd, source.kind === 'mock').lock, cwd, now, print, () => {
    if (source.kind === 'mock' && command === 'track-example') {
      return runExample(input, source.fixtures, cwd, print);
    }
    if (source.kind === 'mock') {
      print(source.byDefault ? NO_TOKEN_NOTE : `Mock mode: ${MOCK_NOTE}`);
    }
    print(listSummary(file, list));
    return runTracking(input, source, cwd, print, now);
  });
}

/** Runs `work` while this run holds the lock file, so two runs never write the same files at once. Mock runs have their own. */
async function whileLocked(path: string, cwd: string, now: Date, print: Print, work: () => Promise<number>): Promise<number> {
  const lock = takeLock(path, now);
  const shown = relative(cwd, path);
  if ('heldBy' in lock) {
    const { heldBy } = lock;
    const who = heldBy === undefined ? 'Another run may be using the output files' : `Another run (process ${heldBy.pid}, started ${heldBy.startedAt}) is using the output files`;
    throw new UsageError(`${who}: ${shown} is there. Wait for it to end. If no run is going, delete ${shown} and run the same command again.`);
  }
  if (lock.tookOverFrom !== undefined) {
    print(`Took over ${shown} from process ${lock.tookOverFrom.pid}, started ${lock.tookOverFrom.startedAt}, which is no longer running.`);
  }
  try {
    return await work();
  } finally {
    lock.release();
  }
}

interface Files {
  posts: string;
  states: string;
  campaign: string;
  /** Held by a pull-history, check or track-example run for its whole length. */
  lock: string;
}

const filesIn = (cwd: string, mock: boolean): Files => ({
  lock: join(cwd, 'output', mock ? 'mock-run.lock' : 'run.lock'),
  posts: join(cwd, 'output', mock ? 'mock-posts.jsonl' : 'posts.jsonl'),
  states: join(cwd, 'output', mock ? 'mock-creators.jsonl' : 'creators.jsonl'),
  campaign: join(cwd, 'output', mock ? 'mock-campaign-posts.jsonl' : 'campaign-posts.jsonl'),
});

/** Mock mode starts its files over, the last search's results included. A run with a token carries on from them. */
function openStores(files: Files, mode: 'fresh' | 'resume'): Pick<Tracker, 'posts' | 'states'> {
  if (mode === 'fresh') {
    rmSync(files.campaign, { force: true });
  }
  return {
    posts: openStore<Post>(files.posts, { keyOf: postKey, rowIn: postIn, mode }),
    states: openStore<CreatorState>(files.states, { keyOf: creatorKey, rowIn: stateIn, mode }),
  };
}

/** Deletes what is past the retention period. The last search's results are a copy, so they go when a post does. */
function deleteOld(files: Files, stores: Pick<Tracker, 'posts' | 'states'>, retentionDays: number, now: Date): number {
  const deleted = deleteExpired(stores, retentionDays, now);
  if (deleted > 0) {
    rmSync(files.campaign, { force: true });
  }
  return deleted;
}

const deletedLine = (deleted: number, days: number): string => `Deleted ${count(deleted, 'stored post')} last read ${count(days, 'day')} ago or more.`;

async function runTracking(input: Input, source: Exclude<Source, { kind: 'none' }>, cwd: string, print: Print, now: Date): Promise<number> {
  const { command, list, settings } = input;
  const mock = source.kind === 'mock';
  const files = filesIn(cwd, mock);
  const stores = openStores(files, mock ? 'fresh' : 'resume');
  const deleted = deleteOld(files, stores, settings.retentionDays, now);
  if (deleted > 0) {
    print(deletedLine(deleted, settings.retentionDays));
  }
  const client = mock
    ? new ModashClient(mockTransport(source.fixtures, () => now), { spacingMs: 0, budget: settings.budget })
    : new ModashClient(liveTransport(source.apiToken), { budget: settings.budget });
  const shown = relative(cwd, files.posts);
  const rerun = 'Handle failed rows separately. Continue with only the unfinished rows that did not fail.';
  const limit = `With --max-requests ${settings.budget}, each run can send at most ${count(settings.budget, 'request')}.`;
  // A bad token, no credits or a plan without the endpoint fails every request until the user fixes it.
  const ending = (next = rerun) =>
    mock
      ? `Mock mode: nothing was sent. A run with a token sends ${count(client.sent, 'request')} up to this point. A mock run starts over each time, so a rerun does not carry on from ${shown}.`
      : `${requestsLine(client)} Every page answered so far is in ${shown}. ${limit} ${next}`;

  // Read before the first request, so a request with no answer can be checked against the account's count at the end.
  const countBefore = mock ? undefined : await client.requestCount();
  const printCount = async () => {
    if (countBefore !== undefined && client.unanswered > 0) {
      print(countLine(client, countBefore, await client.requestCount()));
    }
  };
  const step = command === 'pull-history' ? historyStep(settings) : checkStep(settings);
  const waitsFor = command === 'pull-history' ? 'the request in progress' : 'the creator in progress';
  const outcome = await untilInterrupted(
    (shouldStop) =>
      step({ ...stores, feeds: modashFeeds(client), now, requests: client, shouldStop, onCreator: (report) => print(reportLines(report)) }, list.creators, print),
    {
      onFirst: () => print(`\nStopping after ${waitsFor}. Press Ctrl-C again to stop now.`),
      onSecond: () => print(`\nStopped by Ctrl-C. ${ending()}`),
    },
  );

  if (outcome.reports.some(({ removed }) => removed > 0)) {
    // The last search's results may still list a post that is gone.
    rmSync(files.campaign, { force: true });
  }
  if (outcome.interrupted) {
    print(`Stopped by Ctrl-C. ${ending()}`);
    await printCount();
    return 130;
  }
  if (outcome.stoppedBy) {
    print(stopReason(outcome));
    const fix = stopsUntilFixed(outcome) ? 'Fix the problem above first. ' : '';
    print(ending(fix + rerun));
    await printCount();
    return 1;
  }
  const stored = `${count(stores.posts.all().length, 'post')} in ${shown}.`;
  if (!mock) {
    print(`${stored} ${requestsLine(client)}`);
    if (outcome.errors.some(({ recovery }) => recovery === 'retry' || recovery === 'restart')) {
      print(limit);
    }
    await printCount();
  } else {
    const why = source.byDefault ? ', because no token is set' : '';
    print(`${stored} This was mock mode${why}: nothing was sent. A run with a token sends ${count(client.sent, 'request')} for this.`);
  }
  return outcome.errors.length > 0 ? 1 : 0;
}

type Step = (tracker: Tracker, creators: Creator[], print: Print) => Promise<TrackOutcome>;

const RETRIES_NOTE = 'A request sent again after a 429 or a server error counts on top.';

function historyStep({ maxPages, since }: Pick<Settings, 'maxPages' | 'since'>): Step {
  const options: HistoryOptions = { maxPages, since };
  return async (tracker, creators, print) => {
    const todo = withHistoryLeft(tracker, creators, options).length;
    print(`History for ${count(todo, 'creator')}, up to ${count(maxPages, 'page')} each: at most ${count(todo * maxPages * REQUESTS_PER_PAGE, 'request')}. ${RETRIES_NOTE}${budgetNote(tracker)}`);
    const outcome = await pullHistory(tracker, creators, options);
    print(outcomeSummary(outcome, 'Pulled history for', 'already pulled, not asked again'));
    return outcome;
  };
}

function checkStep({ maxPages, everyHours, updateDays, all }: Pick<Settings, 'maxPages' | 'everyHours' | 'updateDays' | 'all'>): Step {
  const options: CheckOptions = { maxPages, everyHours, updateDays, all };
  return async (tracker, creators, print) => {
    const todo = dueCreators(tracker, creators, options).length;
    const most = count(todo * maxPages * REQUESTS_PER_PAGE, 'request');
    const range = maxPages === 1 ? `1 page each: ${most}` : `1 to ${number(maxPages)} pages each: ${number(todo * REQUESTS_PER_PAGE)} to ${most}`;
    print(todo === 0 ? '0 creators due: no requests to send.' : `${count(todo, 'creator')} due, ${range}. ${RETRIES_NOTE}${budgetNote(tracker)}`);
    const outcome = await checkCreators(tracker, creators, options);
    print(outcomeSummary(outcome, 'Checked', 'not due yet'));
    return outcome;
  };
}

const budgetNote = ({ requests }: Tracker): string => ` This run may send ${number(requests.budget)}.`;

/** The whole method on the invented list at two fixed moments: a history pull, a check two days later, then a search of what was stored. */
async function runExample({ list, settings }: Input, fixtures: Fixtures, cwd: string, print: Print): Promise<number> {
  const files = filesIn(cwd, true);
  const stores = openStores(files, 'fresh');
  const clock = { now: new Date(fixtures.example.historyPulledAt) };
  const client = new ModashClient(mockTransport(fixtures, () => clock.now), {
    spacingMs: 0,
    budget: EXAMPLE_BUDGET,
    onRequest: (request) => print(requestLine(request)),
  });
  const tracker = (): Tracker => ({ ...stores, feeds: modashFeeds(client), now: clock.now, requests: client, onCreator: (report) => print(reportLines(report)) });

  print('track-example: mock mode. The creators and posts are invented, no token is read and nothing is sent.');
  print(listSummary(EXAMPLE_NAME, list));

  const ending = () => `This was mock mode: nothing was sent. A run with a token sends ${count(client.sent, 'request')} for this, one per "call" line.`;

  print(`\n$ npm run pull-history -- ${EXAMPLE_NAME} --max-pages ${EXAMPLE_HISTORY_PAGES}        (as if run on ${minute(clock.now)})`);
  const history = await historyStep({ maxPages: EXAMPLE_HISTORY_PAGES, since: undefined })(tracker(), list.creators, print);
  if (history.stoppedBy) {
    print(stopReason(history));
    print(ending());
    return 1;
  }

  clock.now = new Date(fixtures.example.checkedAt);
  print(`\n$ npm run check -- ${EXAMPLE_NAME}        (as if run on ${minute(clock.now)})`);
  const check = await checkStep(settings)(tracker(), list.creators, print);
  if (check.stoppedBy) {
    print(stopReason(check));
    print(ending());
    return 1;
  }

  print(`\n$ npm run find -- ${EXAMPLE_TERMS.map((term) => (term.startsWith('#') ? `"${term}"` : term)).join(' ')}`);
  printCampaignPosts(stores.posts.all(), compact(EXAMPLE_TERMS.map(termOf)), files.campaign, cwd, print);

  print(`\n${ending()}`);
  return history.errors.length + check.errors.length > 0 ? 1 : 0;
}

function runFind(terms: Term[], { mockFiles }: Extract<Source, { kind: 'none' }>, retentionDays: number, cwd: string, print: Print, now: Date): number {
  const files = filesIn(cwd, mockFiles);
  const shown = relative(cwd, files.posts);
  const posts = readStore<Post>(files.posts, { keyOf: postKey, rowIn: postIn }).filter((post) => !isExpired(post, retentionDays, now));
  if (posts.length === 0) {
    const mockHint = mockFiles ? ' with --mock' : ', or add --mock to search what a mock run stored';
    print(`${shown} holds no posts yet, so nothing matches. Run pull-history or check first${mockHint}.`);
    return 0;
  }
  printCampaignPosts(posts, terms, files.campaign, cwd, print);
  return 0;
}

function printCampaignPosts(stored: Post[], terms: Term[], file: string, cwd: string, print: Print): void {
  const found = campaignPosts(stored, terms);
  for (const post of found) {
    print(campaignLines(post));
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, found.map((post) => `${JSON.stringify(post)}\n`).join(''));
  print(`${number(found.length)} of ${count(stored.length, 'stored post')} ${found.length === 1 ? 'matches' : 'match'} ${terms.map((term) => term.text).join(' or ')}. Written to ${relative(cwd, file)}.`);
}

/** A stop that every rerun meets again until the user fixes it: the API refused the token, the balance or the plan. */
const stopsUntilFixed = ({ stoppedBy, failedInARow }: TrackOutcome): boolean => failedInARow === undefined && stoppedBy instanceof ModashApiError;

function stopReason({ stoppedBy, failedInARow }: TrackOutcome): string {
  return failedInARow === undefined ? `Stopped: ${stoppedBy?.message}` : `Stopped: ${failedInARow} creators in a row failed. Try again later.`;
}

/** npm passes Ctrl-C on to the tool as well as the terminal does, so two signals this close together are one press. */
const SAME_PRESS_MS = 1000;

interface InterruptLines {
  onFirst: () => void;
  onSecond: () => void;
}

/**
 * Runs `work`. The first Ctrl-C asks it to stop after the request in progress, so that page is stored and not asked
 * for twice. A second Ctrl-C ends the run at once.
 */
export async function untilInterrupted<T>(work: (shouldStop: () => boolean) => Promise<T>, { onFirst, onSecond }: InterruptLines): Promise<T> {
  let firstAt: number | undefined;
  const onSignal = () => {
    if (firstAt === undefined) {
      firstAt = Date.now();
      onFirst();
    } else if (Date.now() - firstAt > SAME_PRESS_MS) {
      onSecond();
      process.exit(130);
    }
  };
  process.on('SIGINT', onSignal);
  try {
    return await work(() => firstAt !== undefined);
  } finally {
    process.off('SIGINT', onSignal);
  }
}

/** What the run sent. The tool cannot tell whether a request with no answer was counted by the API, so those are shown apart. */
function requestsLine(client: ModashClient): string {
  return client.unanswered > 0
    ? `Requests sent this run: ${number(client.sent)}, of which ${number(client.unanswered)} got no answer. Check your request balance.`
    : `Requests sent this run: ${number(client.sent)}.`;
}

/**
 * Which requests with no answer the API counted, from the account's `billing.rawRequests` read before and after the
 * run. The tool shows the change and does not guess its direction or other use of the same token.
 */
export function countLine(client: Pick<ModashClient, 'sent' | 'unanswered'>, before: number, after: number | undefined): string {
  if (after === undefined) {
    return 'Could not read billing.rawRequests from GET /v1/user/info after the run. Check your request balance before you run again.';
  }
  const change = Math.abs(after - before);
  return `billing.rawRequests went from ${number(before)} to ${number(after)} during this run: a change of ${number(change)} for ${count(client.sent, 'request')} sent, of which ${number(client.unanswered)} got no answer. Requests sent with the same token by anything else in that time count too.`;
}

/** Nothing is written and no request is made before the arguments, the environment and the list all pass. Their problems are listed together. */
function parseInput(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Input | 'help' {
  const args = readArgs(argv);
  if (args === 'help') {
    return 'help';
  }
  const problems: string[] = [];
  // track-example reads no token and runs on its own budget, so the environment does not change it.
  const config = args.command === 'track-example' ? DEFAULT_CONFIG : readConfig(env, problems);
  const source = sourceFor(args, config, problems);
  const checked = checkCommand(args, config, source, cwd, problems);
  if (problems.length > 0 || source === undefined) {
    const message = problems.length === 1 ? problems[0]! : `The run did not start:\n${problems.map((p) => `  - ${p}`).join('\n')}`;
    throw new UsageError(checked.showUsage ? `${message}\n\n${USAGE}` : message);
  }
  return { source, command: args.command, file: checked.file, list: checked.list, terms: checked.terms, settings: checked.settings };
}

const DEFAULT_CONFIG: Config = { apiToken: undefined, requestBudget: 100, retentionDays: DEFAULT_RETENTION_DAYS };

function readConfig(env: NodeJS.ProcessEnv, problems: string[]): Config {
  const read = loadConfig(env);
  if ('problems' in read) {
    problems.push(...read.problems);
    return DEFAULT_CONFIG;
  }
  return read.config;
}

interface Args {
  command: Command;
  values: string[];
  /** The options as typed. One the user did not give is absent. */
  options: Record<string, string | boolean | undefined>;
}

function readArgs(argv: string[]): Args | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'max-pages': { type: 'string' },
        since: { type: 'string' },
        every: { type: 'string' },
        'update-days': { type: 'string' },
        'pages-per-check': { type: 'string' },
        'max-requests': { type: 'string' },
        all: { type: 'boolean' },
        mock: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new UsageError(`${(error as Error).message}\n\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    return 'help';
  }
  const [command, ...rest] = positionals;
  if (!isCommand(command)) {
    const problem = command === undefined ? 'Give a command.' : `Unknown command "${command}".`;
    throw new UsageError(`${problem} Use ${COMMANDS.join(', ')}.\n\n${USAGE}`);
  }
  return { command, values: rest, options: values };
}

const isCommand = (value: string | undefined): value is Command => (COMMANDS as readonly (string | undefined)[]).includes(value);

/** An estimate and a search of stored posts need no answers. The other commands take them from the fixtures with --mock, track-example or no token, else from the API. */
function sourceFor({ command, options }: Args, config: Config, problems: string[]): Source | undefined {
  const mock = options.mock === true;
  if (command === 'estimate' || command === 'find' || command === 'delete-expired') {
    return { kind: 'none', mockFiles: mock };
  }
  if (config.apiToken && !mock && command !== 'track-example') {
    return { kind: 'live', apiToken: config.apiToken };
  }
  try {
    // With no token, mock mode is the only run that can work, so it is the default.
    return { kind: 'mock', fixtures: loadFixtures(), byDefault: !mock && command !== 'track-example' };
  } catch (error) {
    problems.push(`could not read the mock data: ${(error as Error).message}`);
    return undefined;
  }
}

const pagesSchema = z.coerce.number().int().min(1);
const hoursSchema = z.coerce.number().positive().finite();
const daysSchema = z.coerce.number().min(0).finite();
const sinceSchema = z.iso.date().transform((day) => new Date(`${day}T00:00:00.000Z`));

function checkCommand({ command, values: args, options }: Args, config: Config, source: Source | undefined, cwd: string, problems: string[]): Positionals & { settings: Settings } {
  for (const name of Object.keys(options).filter((name) => options[name] !== undefined && !OPTIONS_OF[command].includes(name))) {
    problems.push(`${command} does not take --${name}.`);
  }
  const option = <T>(name: string, schema: z.ZodType<T>, fallback: T, rule: string): T => {
    const raw = options[name];
    if (typeof raw !== 'string') {
      return fallback;
    }
    const parsed = schema.safeParse(raw);
    if (parsed.success) {
      return parsed.data;
    }
    problems.push(`--${name} must be ${rule}, got "${raw}".`);
    return fallback;
  };
  const settings: Settings = {
    maxPages: option('max-pages', pagesSchema, MAX_PAGES_OF[command], 'a whole number above 0'),
    since: option<Date | undefined>('since', sinceSchema, undefined, 'a date like 2026-01-31'),
    everyHours: option('every', hoursSchema, EVERY_HOURS, 'a number of hours above 0'),
    updateDays: option('update-days', daysSchema, UPDATE_DAYS, 'a number of days, 0 or more'),
    pagesPerCheck: option('pages-per-check', pagesSchema, 1, 'a whole number above 0'),
    all: options.all === true,
    budget: option('max-requests', requestBudgetSchema, config.requestBudget, 'a whole number above 0'),
    retentionDays: config.retentionDays,
  };

  const needs = mostRequestsPerCheck(settings.maxPages);
  if (command === 'check' && settings.budget < needs) {
    problems.push(`check needs --max-requests of ${needs} or more: one creator can take ${settings.maxPages} pages (--max-pages), each sent up to ${ATTEMPTS} times. Got ${settings.budget}.`);
  }
  if (command === 'delete-expired') {
    if (args.length > 0) {
      problems.push('delete-expired takes no file.');
    }
    return { file: '', list: NO_CREATORS, terms: [], showUsage: false, settings };
  }
  return { ...(command === 'find' ? readTerms(args, problems) : readList(command, args, source, cwd, problems)), settings };
}

const NO_CREATORS: CreatorList = { creators: [], rowCount: 0, duplicateCount: 0 };

type Positionals = Pick<Input, 'file' | 'list' | 'terms'> & { showUsage: boolean };

/** find takes its terms as arguments. One that is empty, or a bare # or @, becomes a problem. */
function readTerms(args: string[], problems: string[]): Positionals {
  if (args.length === 0) {
    problems.push('find takes at least one term: a "#hashtag" in quotes, an @mention or a keyword.');
    return { file: '', list: NO_CREATORS, terms: [], showUsage: true };
  }
  const terms = args.flatMap((arg) => {
    const term = termOf(arg);
    if (term === undefined) {
      problems.push(`"${arg}" is not a term: give a "#hashtag", an @mention or a keyword.`);
    }
    return term ?? [];
  });
  return { file: '', list: NO_CREATORS, terms, showUsage: false };
}

/** Mock mode has answers only for the invented creators, so any other handle is refused before a request is counted. */
function onlyInvented(fixtures: Fixtures): (creator: Creator) => string | undefined {
  const known = fixtures.creators.map((creator) => creatorLabel(creator));
  return (creator) =>
    known.includes(creatorLabel(creator))
      ? undefined
      : `mock mode knows only the invented creators in fixtures/demo-feeds.json: ${known.join(', ')}. A real creator needs a token, from https://marketer.modash.io/developer`;
}

function readList(command: Command, args: string[], source: Source | undefined, cwd: string, problems: string[]): Positionals {
  const example = command === 'track-example';
  const file = example ? EXAMPLE_NAME : (args[0] ?? '');
  if (args.length !== (example ? 0 : 1)) {
    const got = args.length === 0 ? 'nothing' : args.map((a) => `"${a}"`).join(' ');
    problems.push(`${command} takes ${example ? `no file: it uses ${EXAMPLE_NAME}` : 'one file'}, got ${got}.`);
    return { file, list: NO_CREATORS, terms: [], showUsage: true };
  }
  try {
    const rows = readRows(example ? EXAMPLE_FILE : resolve(cwd, file), REQUIRED_COLUMNS, file);
    const list = source?.kind === 'mock' ? creatorList(rows, onlyInvented(source.fixtures)) : creatorList(rows);
    if ('badRows' in list) {
      problems.push(badRowsProblem(file, list.badRows));
      return { file, list: NO_CREATORS, terms: [], showUsage: false };
    }
    return { file, list, terms: [], showUsage: false };
  } catch (error) {
    problems.push((error as Error).message);
    return { file, list: NO_CREATORS, terms: [], showUsage: false };
  }
}

const number = (n: number) => n.toLocaleString('en-US');
const count = (n: number, noun: string) => `${number(n)} ${noun}${n === 1 ? '' : 's'}`;
const minute = (date: Date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

const BAD_ROWS_SHOWN = 20;

/** A row the tool cannot use blocks the whole run, so the user fixes the file once, before anything is sent. */
function badRowsProblem(file: string, badRows: BadRow[]): string {
  const listed = badRows.slice(0, BAD_ROWS_SHOWN).map(({ line, value, reason }) => `    line ${line} ${JSON.stringify(value)}: ${reason}`);
  if (badRows.length > BAD_ROWS_SHOWN) {
    listed.push(`    and ${number(badRows.length - BAD_ROWS_SHOWN)} more`);
  }
  const rows = badRows.length === 1 ? '1 row' : `${number(badRows.length)} rows`;
  return `${file} has ${rows} the tool cannot use:\n${listed.join('\n')}\n    Fix or remove these lines, then run the same command again.`;
}

function listSummary(file: string, { creators, rowCount, duplicateCount }: CreatorList): string {
  const perPlatform = Object.entries(countBy(creators, 'platform'))
    .map(([platform, n]) => `${number(n)} ${platform}`)
    .join(', ');
  const duplicates = duplicateCount > 0 ? ` (${count(duplicateCount, 'duplicate')})` : '';
  return `${file}: ${count(rowCount, 'row')}, ${count(creators.length, 'creator')} to track: ${perPlatform}${duplicates}`;
}

function estimateSummary(creators: Creator[], { maxPages, everyHours, pagesPerCheck }: Settings): string {
  const { historyRequests, checksPerDay, requestsPerDay, requestsPerMonth } = estimate(creators, { everyHours, pagesPerCheck, historyPages: maxPages });
  const ownRate = creators.filter((creator) => creator.everyHours !== undefined).length;
  const rates = ownRate === 0 ? `every ${number(everyHours)} hours` : `at the rate in ${RATE_COLUMN}, or every ${number(everyHours)} hours where a row has none`;
  return [
    'Every page of a feed is 1 request.',
    `History pull, once: up to ${count(maxPages, 'page')} per creator, so at most ${count(historyRequests, 'request')}.`,
    `Checks, ${rates}: ${count(checksPerDay, 'check')} a day.`,
    `At ${count(pagesPerCheck, 'page')} per check that is ${count(requestsPerDay, 'request')} a day, about ${number(requestsPerMonth)} in a 30-day month.`,
    'A check reads at least 1 page, also when nothing new was posted. It reads more when a creator posted more than a page since the last check, or has posts inside the update window past the first page.',
  ].join('\n');
}

function outcomeSummary({ reports, skipped, errors, notReached }: TrackOutcome, did: string, skippedBecause: string): string {
  const lines: string[] = [];
  if (skipped > 0) {
    lines.push(`${count(skipped, 'creator')} ${skippedBecause}.`);
  }
  if (reports.length > 0) {
    lines.push(`${did} ${count(reports.length, 'creator')}: ${count(sumBy(reports, 'newPosts'), 'new post')}, ${number(sumBy(reports, 'refreshed'))} read again.`);
  } else if (errors.length === 0 && notReached === 0) {
    lines.push('Nothing to do.');
  }
  const { retry = [], 'fix-account': refused = [], restart = [], pause = [] } = groupBy(errors, 'recovery');
  if (restart.length > 0) {
    lines.push(`${count(restart.length, 'creator')} failed. The API refused a request with a cursor. Try once more with just the affected rows in a separate CSV. Each page read again from the top costs another request.`);
    lines.push(...restart.map(({ message }) => `  error: ${message}`));
  }
  if (pause.length > 0) {
    lines.push(`${count(pause.length, 'creator')} failed. The API refused a request with a cursor again. Remove the affected rows from scheduled runs and investigate before spending more requests.`);
    lines.push(...pause.map(({ message }) => `  error: ${message}`));
  }
  if (retry.length > 0) {
    lines.push(`${count(retry.length, 'creator')} failed. Run the command again with just ${retry.length === 1 ? 'this row' : 'these rows'}.`);
    lines.push(...retry.map(({ message }) => `  error: ${message}`));
  }
  if (refused.length > 0) {
    const which = refused.length === 1 ? 'this account, so a rerun fails the same way. Fix the handle or remove that row' : 'these accounts, so a rerun fails the same way. Fix the handles or remove those rows';
    lines.push(`${count(refused.length, 'creator')} failed: the API refused ${which} in your list.`);
    lines.push(...refused.map(({ message }) => `  error: ${message}`));
  }
  if (notReached > 0) {
    lines.push(`${count(notReached, 'creator')} not finished.`);
  }
  return lines.join('\n');
}

function reportLines({ creator, pages, newPosts, refreshed, notes }: CreatorReport): string {
  const head = `${creator.platform.padEnd(10)} ${`@${creator.handle}`.padEnd(24)} ${count(pages, 'page').padStart(8)}   ${number(newPosts)} new, ${number(refreshed)} read again`;
  return [head, ...notes.map((note) => `    ${note}`)].join('\n');
}

const shown = (n: number | null) => (n === null ? '-' : number(n));

function campaignLines({ platform, handle, postedAt, likes, comments, views, url, matched }: CampaignPost): string {
  const head = `${postedAt?.slice(0, 10) ?? 'no date   '}  ${platform.padEnd(10)} ${`@${handle}`.padEnd(24)} likes ${shown(likes)}, comments ${shown(comments)}, views ${shown(views)}   ${matched.join(' ')}`;
  return url === null ? head : `${head}\n    ${url}`;
}

/** One API request as track-example prints it: what a run with a token sends, and what it costs. */
function requestLine(request: ModashRequest): string {
  const url = requestUrl(request);
  return `call  GET ${url.pathname}${decodeURIComponent(url.search)}  (${count(REQUESTS_PER_PAGE, 'request')})`;
}
