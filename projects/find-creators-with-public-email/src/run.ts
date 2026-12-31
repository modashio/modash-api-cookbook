import { existsSync, rmSync } from 'node:fs';
import { basename, dirname, relative } from 'node:path';

import { sumBy, uniq } from 'lodash-es';

import { type Args, asksForHelp, type FindInput, type Input, type LocationsInput, parseInput, readArgs, type Source, UsageError, USAGE } from './args.js';
import { type CollectOutcome, collectEmails } from './collect.js';
import { buildContactList, type Contact } from './contact-list.js';
import { type Creator, creatorKey, currentCreator } from './creators.js';
import { writeContactsCsv } from './csv.js';
import { needFixLine, onlyNeedFix, readProgress, runEstimate, tooSmallLine } from './estimate.js';
import { filesFor, lockFile, type Mode, outputDir, pagesFile, PREFIX, reportsDir } from './files.js';
import { untilInterrupted } from './interrupt.js';
import { resolveLocation } from './locations.js';
import { LockRecoveryError, takeLock } from './lock.js';
import { type ClientOptions, liveTransport, ModashClient, type ModashRequest } from './modash/client.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from './modash/errors.js';
import { mockTransport } from './modash/mock.js';
import { LOCATIONS_LIMIT, modashReads, type ModashReads, REPORT_COST } from './modash/reads.js';
import { number, round2 } from './numbers.js';
import { filtersOf, freshRows, leastBudget, openPageLog, type PageLog, progressCost, progressOf, type SearchProgress } from './progress.js';
import { reason } from './reason.js';
import { type ReportCache, reportCache } from './report-cache.js';
import { deleteExpired, type Retention } from './retention.js';
import {
  balanceLine,
  callLine,
  command,
  contactLines,
  count,
  credits,
  creditsLine,
  deletedLine,
  missingLines,
  outcomeSummary,
  pageLines,
  planLine,
  plannedCredits,
  reportLine,
  totalsLine,
  withBudget,
} from './run-lines.js';
import { type Brief, describeBrief, type Search } from './search.js';
import { openStore, type Store, StoreWriteError } from './store.js';

type Waits = Pick<ClientOptions, 'spacingMs' | 'retryDelayMs'>;

interface RunOptions {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  print?: (line: string) => void;
  /** Dates each answer and decides what is past the retention period. Tests set it. */
  now?: () => Date;
  /** The waits of a run with a token: between requests, and before a retry. Tests set them to 0. */
  waits?: Waits;
}

/** What find-example gives `find`, written as a user types it: the search, then the same search with creators picked from it. */
const EXAMPLE_SEARCH = ['instagram', 'tiktok', 'youtube', '--location', 'United States', '--followers', '10000-500000', '--last-posted', '30'];
const EXAMPLE_PICKS = ['instagram:example_baker', 'instagram:example_runner', 'instagram:example_chef', 'instagram:example_painter', 'tiktok:example_baker', 'youtube:example_techreviews'];
const EXAMPLE_RUNS: [search: string[], reports: string[]] = [
  [...EXAMPLE_SEARCH, '--max-credits', '10', '--mock'],
  [...EXAMPLE_SEARCH, '--pick', EXAMPLE_PICKS.join(','), '--max-credits', '10', '--mock'],
];
/** The example runs on a fixed date, so its files are the same on every run. */
const EXAMPLE_DATE = new Date('2026-01-10T09:00:00.000Z');

const MOCK_NOTE = 'the answers come from the invented creators in fixtures/, and nothing is sent.';
const MOCK_END = 'the answers came from the invented creators, and nothing was spent.';
const NOTHING_SENT = 'Mock mode: nothing was sent and nothing was spent.';
const NO_TOKEN_NOTE = `MODASH_API_TOKEN is not set, so this is mock mode: ${MOCK_NOTE} To search real creators, set a token from https://marketer.modash.io/developer.`;

const TOKEN_REFUSED =
  'The API refused MODASH_API_TOKEN (HTTP 401). Copy your token again from https://marketer.modash.io/developer into .env, or comment the line out to run in mock mode.';

const isTokenRefused = (error: unknown): boolean => error instanceof ModashApiError && error.status === 401;

type Print = (line: string) => void;

const mockNotice = (source: Extract<Source, { kind: 'mock' }>): string => (source.byDefault ? NO_TOKEN_NOTE : `Mock mode: ${MOCK_NOTE}`);

export async function run({ argv, env = process.env, cwd = process.cwd(), print = console.log, now = () => new Date(), waits = {} }: RunOptions): Promise<number> {
  if (asksForHelp(argv)) {
    print(USAGE);
    return 0;
  }
  const args = readArgs(argv);
  if (args.command !== 'find-example') {
    return startCommand(args, env, false, cwd, print, now, waits);
  }
  print('find-example: mock mode. The creators are invented, no token is read and nothing is sent.');
  const [search, reports] = EXAMPLE_RUNS;
  // The example runs on fixed settings: nothing in the environment or in .env changes what it prints.
  const step = (example: string[]) => {
    print(`$ npm run find -- ${example.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg)).join(' ')}`);
    return startCommand(readArgs(['find', ...example]), {}, true, cwd, print, () => EXAMPLE_DATE, waits);
  };
  const searched = await step(search);
  if (searched !== 0) {
    return searched;
  }
  print('');
  return step(reports);
}

function startCommand(args: Args, env: NodeJS.ProcessEnv, example: boolean, cwd: string, print: Print, now: () => Date, waits: Waits): Promise<number> {
  const { input, source, problems, showUsage } = parseInput(args, env, example);
  if (input === undefined) {
    const mock = source?.kind === 'mock' || (args.command === 'estimate' && args.options.mock === true);
    const message = source?.kind === 'mock' ? `${mockNotice(source)}\n${problemsMessage(problems, mock)}` : problemsMessage(problems, mock);
    throw new UsageError(showUsage ? `${message}\n\n${USAGE}` : message);
  }
  if (input.command === 'estimate') {
    return runEstimate(input, cwd, now, print);
  }
  if (input.command === 'delete-expired') {
    return runDeleteExpired({ days: input.retentionDays, now }, cwd, print);
  }
  return runCommand(input, cwd, print, now, waits);
}

/** Deletes what is past the retention period from the files of every mode, each under its own lock. */
async function runDeleteExpired(retention: Retention, cwd: string, print: Print): Promise<number> {
  if (!existsSync(outputDir(cwd))) {
    print('Nothing is saved in output/.');
    return 0;
  }
  for (const mode of ['live', 'mock'] as const) {
    await whileLocked(lockFile(cwd, mode), cwd, print, async () => {
      const deleted = deleteExpired(outputDir(cwd), PREFIX[mode], mode === 'live' ? reportsDir(cwd) : undefined, retention);
      print(`${mode === 'live' ? 'Runs with a token' : 'Mock runs'}: ${deletedLine(deleted, retention.days)}`);
      return 0;
    });
  }
  return 0;
}

async function runCommand(input: LocationsInput | FindInput, cwd: string, print: Print, now: () => Date, waits: Waits): Promise<number> {
  const { source } = input;
  const mock = source.kind === 'mock';
  const example = input.command === 'find' && input.example;
  // A locations lookup is free, so its client may spend nothing.
  const budget = input.command === 'find' ? input.budget : 0;
  if (!example && mock) {
    print(mockNotice(source));
  }
  const onCall = example ? (request: ModashRequest, credits: number) => print(callLine(request, credits)) : undefined;
  // Aborted by the first Ctrl-C: the call in progress then gets no more retries.
  const stop = new AbortController();
  const client =
    source.kind === 'mock'
      ? new ModashClient(mockTransport(source.fixtures), { spacingMs: 0, budget, onCall, stop: stop.signal })
      : new ModashClient(liveTransport(source.apiToken), { ...waits, budget, stop: stop.signal });
  const reads = modashReads(client);

  const problems: string[] = [];
  try {
    if (input.command === 'locations') {
      return await runLocations(input, reads, print);
    }
    // Read only, before anything is sent or written: a budget too small for the next piece of work stops the run here.
    // The saved pages are checked again once the lookup gives the location ids, and again under the lock.
    const retention: Retention = { days: input.retentionDays, now };
    refuseSmallBudget(input.budget, readProgress(input, modeOf(input), cwd, retention).progress);
    const searches = await searchesFor(input.brief, reads, problems, mock);
    if (mock && problems.length > 0) {
      problems.push(`Mock mode knows only the invented places: ${uniq(source.fixtures.locations.map(({ title }) => title)).join(', ')}.`);
    }
    if (problems.length > 0) {
      throw new UsageError(problemsMessage(problems, mock));
    }
    refuseSmallBudget(input.budget, readProgress(input, modeOf(input), cwd, retention, searches).progress);
    // One free call before the run plans, prints or writes anything: it refuses a bad token, and its number lets a
    // paid call with no clear answer be checked against the account at the end. Mock mode makes it too, so the example
    // shows every call a run with a token sends.
    const balance = await reads.creditBalance();
    const balanceBefore = mock ? undefined : balance;
    return await whileLocked(lockFile(cwd, modeOf(input)), cwd, print, () => runFind(input, balanceBefore, searches, client, reads, stop, retention, cwd, print));
  } catch (error) {
    if (isTokenRefused(error)) {
      throw new UsageError(problemsMessage([...problems, TOKEN_REFUSED], mock));
    }
    if (error instanceof ModashApiError || error instanceof NoAnswerError) {
      // A rerun cannot get past a problem in the command, so the failed lookup is listed with it and the run did not start.
      if (problems.length > 0) {
        throw new UsageError(problemsMessage([...problems, `A free lookup also failed: ${error.message}`], mock));
      }
      print(`Stopped: ${error.message}`);
      const again = error instanceof NoAnswerError || error.rerunHelps ? ' Run the same command again.' : '';
      print(mock ? `Mock mode: ${MOCK_END}` : `${creditsLine(client)}${again}`);
      return 1;
    }
    if (error instanceof UsageError && mock && !error.message.includes(NOTHING_SENT)) {
      throw new UsageError(`${error.message}\n${NOTHING_SENT}`);
    }
    throw error;
  }
}

async function runLocations({ platform, text, source }: LocationsInput, reads: ModashReads, print: Print): Promise<number> {
  const { locations: found, cutOff, unreadable } = await reads.findLocations(platform, text);
  for (const { id, title } of found) {
    print(`${String(id).padStart(10)}  ${title}`);
  }
  const more = cutOff ? ` Only the first ${number(LOCATIONS_LIMIT)} are listed: type more of the name to narrow it.` : '';
  const dropped = unreadable > 0 ? ` ${count(unreadable, 'entry', 'entries')} had no id or no title and ${unreadable === 1 ? 'is' : 'are'} not listed.` : '';
  const mock = source.kind === 'mock' ? ' This was mock mode: the list is invented, and so are its ids.' : '';
  print(
    found.length === 0
      ? `The ${platform} locations dictionary returned nothing for "${text}".${mock}`
      : `${count(found.length, 'location')} for "${text}". Give --location a title from this list, in full. The lookup is free.${more}${dropped}${mock}`,
  );
  return 0;
}

/**
 * One search per platform. Each platform has its own locations dictionary, so the location is looked up on each,
 * for free, before a paid call is made. A title a dictionary does not settle joins the list of problems.
 */
async function searchesFor(brief: Brief, reads: ModashReads, problems: string[], mock: boolean): Promise<Search[]> {
  const searches: Search[] = [];
  for (const platform of brief.platforms) {
    const location = brief.location === undefined ? undefined : await resolveLocation(reads, platform, brief.location, problems, mock);
    searches.push({ platform, location, followers: brief.followers, lastPosted: brief.lastPosted });
  }
  return searches;
}

/** Runs `work` while this run holds the lock file, so two runs never write the same files or buy the same report at once. */
async function whileLocked(path: string, cwd: string, print: Print, work: () => Promise<number>): Promise<number> {
  const shown = relative(cwd, path);
  const lock = lockOrRefuse(path, shown);
  if ('heldBy' in lock) {
    const { heldBy } = lock;
    const who = heldBy === undefined ? 'Another run may be using the output files' : `Another run (process ${heldBy.pid}, started ${heldBy.startedAt}) may be using the output files`;
    throw new UsageError(`${who}: ${shown} is there. Wait for it to end. If no run of this tool is going, delete ${shown} and run the same command again.`);
  }
  const from = lock.tookOver?.from;
  if (lock.tookOver !== undefined) {
    print(
      from === undefined
        ? `Took over ${shown}: it named no run and was written over a minute ago, so the run that made it stopped before it could.`
        : `Took over ${shown} from the run started ${from.startedAt} (process ${from.pid}), which ended without removing it.`,
    );
  }
  try {
    return await work();
  } finally {
    lock.release();
  }
}

function lockOrRefuse(path: string, shown: string): ReturnType<typeof takeLock> {
  try {
    return takeLock(path, new Date());
  } catch (error) {
    if (error instanceof LockRecoveryError) {
      const file = `${dirname(shown)}/${basename(error.file)}`;
      throw new UsageError(`The run did not start: lock recovery was interrupted. If no run is active, delete ${file} and run the same command again. Nothing was spent.`);
    }
    throw new UsageError(`The run did not start: the tool cannot write to ${dirname(shown)}/. Nothing was spent. ${reason(error)}`);
  }
}

/** What the steps after the search need to know about the run: where it writes, what it spent, how it prints. */
interface FindRun {
  input: FindInput;
  mode: Mode;
  client: ModashClient;
  reads: ModashReads;
  store: Store<Creator>;
  cache: ReportCache | undefined;
  /** One per search, in the order of the searches. */
  pages: PageLog[];
  searches: Search[];
  /** The results file, as the run prints it. */
  results: string;
  balanceBefore: number | undefined;
  retention: Retention;
  stop: AbortController;
  print: Print;
}

const modeOf = (input: FindInput): Mode => (input.example ? 'example' : input.source.kind);

/** What is left of each search now, from the saved pages and results. The plan and the last lines both come from here. */
const progressNow = ({ input, searches, pages, store, cache }: Pick<FindRun, 'input' | 'searches' | 'pages' | 'store' | 'cache'>): SearchProgress[] =>
  searches.map((search, i) =>
    progressOf(search.platform, input.creators, input.picks, pages[i]?.pages ?? [], (key) => store.get(key), (userId) => cache?.has(search.platform, userId) ?? false),
  );

/** Stops the run, before it sends or writes anything more, when the budget cannot pay for the next piece of work. */
function refuseSmallBudget(budget: number, progress: SearchProgress[]): void {
  const least = leastBudget(progress);
  if (budget < least) {
    throw new UsageError(
      `${tooSmallLine(budget, least)}. Give --max-credits or MODASH_CREDIT_BUDGET ${least} or more. Nothing was spent.`,
    );
  }
}

async function runFind(input: FindInput, balanceBefore: number | undefined, searches: Search[], client: ModashClient, reads: ModashReads, stop: AbortController, retention: Retention, cwd: string, print: Print): Promise<number> {
  const { brief, creators, picks, budget } = input;
  const mode = modeOf(input);
  // Another run may have saved more, or less, since the check before the lock. Checked before this run writes anything.
  refuseSmallBudget(budget, readProgress(input, mode, cwd, retention, searches).progress);
  const files = filesFor(brief, mode, cwd);
  if (mode === 'example' && picks.size === 0) {
    // The first step of find-example starts over, so it prints the same lines on every run.
    for (const path of [files.results, files.contacts, ...brief.platforms.map((platform) => pagesFile(cwd, mode, { ...brief, platform }))]) {
      rmSync(path, { force: true });
    }
  }
  const deleted = mode === 'example' ? undefined : deleteExpired(outputDir(cwd), PREFIX[mode], mode === 'live' ? reportsDir(cwd) : undefined, retention);
  const shown = { results: relative(cwd, files.results), contacts: relative(cwd, files.contacts) };
  const cache = mode === 'live' ? reportCache(reportsDir(cwd), retention, print) : undefined;
  const store = writableStore(files.results, shown.results, retention, cache);
  const warnings: string[] = [];
  const pages = searches.map((search) => {
    // By the location as typed, as `estimate` has no dictionary to look it up in.
    const path = pagesFile(cwd, mode, { ...filtersOf(search), location: brief.location });
    return openPageLog(path, search, { retention, now: retention.now, warn: (line) => warnings.push(`Warning: ${line}`), shown: relative(cwd, path) });
  });
  const run: FindRun = { input, mode, client, reads, store, cache, pages, searches, results: shown.results, balanceBefore, retention, stop, print };
  const before = progressNow(run);
  print(`Search: ${describeBrief(brief)}.`);
  printIfAny(print, warnings.join('\n'));
  print(planLine(brief.platforms, creators, picks.size, budget, before, (credits) => client.canAfford(credits)));
  if (mode === 'live') {
    print(`Output files hold personal data: do not commit, share or screen-record them. Each record is deleted ${count(retention.days, 'day')} after it was captured, by the first run after that or by npm run delete-expired.`);
  }
  if (deleted !== undefined && deleted.records + deleted.files > 0) {
    print(deletedLine(deleted, retention.days));
  }

  // A second Ctrl-C can come after the searches end, such as during the last balance read. Its lines then say how they ended.
  let outcomes: CollectOutcome[] = [];
  const { value, pressed } = await untilInterrupted(
    stop,
    async (shouldStop) => {
      outcomes = await collectAll(run, shouldStop);
      if (store.rows().length > 0) {
        print(`Creators in ${shown.results}.`);
      }
      const written = writeOutputs(run, currentRows(run), files.contacts, shown.contacts);
      return finishFind(run, outcomes, written);
    },
    {
      onFirst: () => print('\nStopping after the call in progress. Press Ctrl-C again to stop now.'),
      onSecond: () => {
        print(`\nStopped by Ctrl-C. ${endingLine(run, outcomes, progressNow(run))}${client.unconfirmed > 0 ? ' No balance was read: check your credit balance first.' : ''}`);
        printIfAny(print, nextLines(run, progressNow(run), outcomes.find(hasStopped)?.stoppedBy).join('\n'));
      },
    },
  );
  // Ctrl-C after the last paid call, such as during the last balance read. The lines above already said what was saved.
  if (pressed && value !== 130) {
    print('Stopped by Ctrl-C after the last call.');
    return 130;
  }
  return value;
}

/**
 * The creators of this search as it is now: the ones on its pages, saved or bought. The results file may also hold
 * creators of an earlier query for the same filters, such as another location id, and they stay out of the contact list.
 */
function currentRows({ searches, pages, store }: Pick<FindRun, 'searches' | 'pages' | 'store'>): Creator[] {
  const keys = new Set<string>();
  for (const [i, search] of searches.entries()) {
    const seen = new Set<string>();
    for (const answer of pages[i]?.pages ?? []) {
      for (const { userId } of freshRows(answer, seen).fresh) {
        keys.add(creatorKey({ platform: search.platform, userId }));
      }
    }
  }
  return store.rows().filter((row) => keys.has(creatorKey(row)));
}

type Stopped = CollectOutcome & { stoppedBy: NonNullable<CollectOutcome['stoppedBy']> };
const hasStopped = (outcome: CollectOutcome): outcome is Stopped => outcome.stoppedBy !== undefined;

/**
 * The last lines and the exit code: 130 after Ctrl-C, 2 when the token was refused before anything was bought, 1 when
 * work is left that a rerun or a fix can do, else 0. A refused report counts as done: no rerun can get it.
 */
async function finishFind(run: FindRun, outcomes: CollectOutcome[], written: boolean): Promise<number> {
  const { input, mode, client, store, stop, print } = run;
  const after = progressNow(run);
  const stoppedBy = outcomes.find(hasStopped)?.stoppedBy;
  const failedInARow = outcomes.find(hasStopped)?.failedInARow;
  if (stoppedBy !== undefined) {
    print(stopReason(stoppedBy, failedInARow));
  }
  const pressed = stop.signal.aborted;
  if (pressed) {
    print(`Stopped by Ctrl-C. ${endingLine(run, outcomes, after)}${client.unconfirmed > 0 && mode === 'live' ? ' Reading your balance: a second Ctrl-C skips it.' : ''}`);
    printIfAny(print, nextLines(run, after, stoppedBy).join('\n'));
    await printBalance(run);
    return 130;
  }
  if (isTokenRefused(stoppedBy)) {
    // A refused token changes nothing a rerun can do, so the last line is only the spend.
    print(creditsLine(client));
    await printBalance(run);
    // Nothing was bought before a refused token, so the run did not start; the token has to change first.
    return client.spent === 0 ? 2 : 1;
  }
  const left = sumBy(after, progressCost) > 0;
  const missing = missingLines(after);
  printIfAny(print, missing.join('\n'));
  if (!left && input.picks.size === 0 && store.rows().length > 0) {
    print(pickLines(input, mode));
  }
  print(endingLine(run, outcomes, after));
  printIfAny(print, nextLines(run, after, stoppedBy).join('\n'));
  await printBalance(run);
  return left || !written || missing.length > 0 ? 1 : 0;
}

/** What to do with the candidate list: a person picks from it, and only then is a report bought. */
function pickLines({ again, budget }: FindInput, mode: Mode): string {
  const words = ['npm', 'run', 'find', '--', ...withBudget(again, budget), '--pick', '<platform>:<handle>,<platform>:<handle>', ...(mode === 'live' ? [] : ['--mock'])];
  return [
    `No report was bought. Pick the creators a defined purpose needs from the list above. Their reports cost ${credits(REPORT_COST)} each:`,
    `  ${command(words)}`,
  ].join('\n');
}

/** The first of the last lines: what the run spent, what is stored, and why it ended where it did. */
function endingLine({ input, mode, client, store, results }: FindRun, outcomes: CollectOutcome[], after: SearchProgress[]): string {
  const stoppedBy = outcomes.find(hasStopped)?.stoppedBy;
  const left = sumBy(after, progressCost) > 0;
  if (!left && stoppedBy === undefined) {
    return mode === 'live' ? finishedLine(outcomes, client) : mockFinishedLine(input, client);
  }
  const why = left ? whyLeft(stoppedBy, outcomes) : '';
  if (mode !== 'live') {
    const kept = mode === 'mock' ? ` The answers are in ${results}, and a rerun with --mock carries on from them.` : '';
    return `Mock mode: ${MOCK_END} With a token, the calls so far would cost ${credits(client.spent)}.${kept}${why}`;
  }
  const stored =
    store.rows().length === 0 ? 'No answer was stored.' : stoppedBy instanceof StoreWriteError ? `Not every answer could be written to ${results}.` : `Every answer so far is in ${results}.`;
  return `${creditsLine(client)} ${stored}${why}`;
}

/** Why the run left work, when the lines before do not already say. */
function whyLeft(stoppedBy: CollectOutcome['stoppedBy'], outcomes: CollectOutcome[]): string {
  if (stoppedBy === undefined) {
    return outcomes.some((outcome) => outcome.pagingStop === 'budget') ? ' The budget ended the search before the candidates asked for.' : '';
  }
  if (stoppedBy instanceof CreditBudgetExceededError) {
    return ' The budget ended the run before every report was bought.';
  }
  if (stoppedBy instanceof StoreWriteError) {
    return ' Make the output folder writable again before the next run.';
  }
  // A refused balance or plan, or an answer the tool cannot read, meets every rerun until it is fixed.
  if (stoppedBy instanceof ModashApiError && stoppedBy.code === 'unexpected_response') {
    return ' The tool could not read that answer, and the same command may stop at the same place.';
  }
  if (stoppedBy instanceof ModashApiError && stoppedBy.isFatal) {
    return ' Fix the problem above first.';
  }
  if (stoppedBy instanceof ModashApiError && stoppedBy.code === 'retry_later') {
    return ' For retry_later, the API says to try again in a few hours.';
  }
  if (stoppedBy instanceof ModashApiError && !stoppedBy.rerunHelps) {
    return ' The API refused that call, so the same command stops at the same place.';
  }
  return '';
}

/**
 * The commands to paste after a run that left work: the same find, with the budget of this run written out so it never
 * spends more, and the free estimate when that budget covers only part of the rest. None when only a fix
 * can help, such as a report the API refused for a reason that is not about the account.
 */
function nextLines({ input, mode }: FindRun, after: SearchProgress[], stoppedBy: CollectOutcome['stoppedBy']): string[] {
  const rest = round2(sumBy(after, progressCost));
  if (rest === 0 || isTokenRefused(stoppedBy)) {
    return [];
  }
  if (stoppedBy instanceof ModashApiError && !stoppedBy.rerunHelps && !stoppedBy.isFatal && stoppedBy.code !== 'unexpected_response') {
    return [];
  }
  if (onlyNeedFix(after)) {
    return [needFixLine(after)];
  }
  const newPages = sumBy(after, 'newPages');
  const toBuy = sumBy(after, 'toBuy');
  const { budget, again } = input;
  const mock = mode === 'mock' ? ['--mock'] : [];
  const least = leastBudget(after);
  const lines: string[] = [];
  if (budget >= least) {
    // The rest is what it costs when no page comes back short. Only the budget is a limit the run keeps to.
    lines.push(`A rerun reads the saved pages and reports for free. The rest costs ${credits(rest)} if no page comes back short. To carry on, for at most ${credits(budget)}, the budget:`);
    lines.push(`  ${command(['npm', 'run', 'find', '--', ...withBudget(again, budget), ...mock])}`);
  }
  if (rest > budget) {
    const part =
      budget < least
        ? `${tooSmallLine(budget, least)}, so the same command cannot carry on.`
        : newPages === 0
          ? `With that budget, a rerun can buy up to ${count(Math.floor(budget / REPORT_COST), 'report')} of the ${number(toBuy)} still to buy.`
          : `With that budget, a rerun buys what fits and stops before the call that would go over.`;
    lines.push(`${part} To see what the rest costs, with no request and no credits:`);
    lines.push(`  ${command(['npm', 'run', 'estimate', '--', ...withBudget(again, budget), ...mock])}`);
  }
  return lines;
}

/** The last line of a live run that finished: what it spent, and what became of the failed reports. */
function finishedLine(outcomes: CollectOutcome[], client: ModashClient): string {
  const failures = outcomes.flatMap((outcome) => outcome.reportErrors).filter((failure) => !failure.earlier);
  const advice = failures.some((failure) => failure.refused) ? ' The API refused some reports because of the account. This search skips them on later runs.' : '';
  return `${creditsLine(client)}${advice}`;
}

function mockFinishedLine({ source, brief, creators, picks, budget }: FindInput, client: ModashClient): string {
  const why = source.kind === 'mock' && source.byDefault ? ', because no token is set' : '';
  return (
    `This was mock mode${why}: ${MOCK_END} With a token, these calls would cost ${round2(client.spent)} credits on the invented creators. ` +
    `On real creators, this run plans ${number(round2(plannedCredits(brief.platforms.length, creators, picks.size)))} credits, and never more than its budget of ${number(budget)}.`
  );
}

/** Read again only when a paid call got no clear answer: the change says whether the API charged it. */
async function printBalance({ mode, client, reads, balanceBefore, print }: FindRun): Promise<void> {
  if (mode === 'live' && client.unconfirmed > 0) {
    // A token refused only now changes nothing the run can still do: the line says the balance could not be read.
    print(balanceLine(client, balanceBefore, await reads.creditBalance().catch(() => undefined)));
  }
}

/** Tidies the results file, rebuilds the contact list from it and prints the totals. Says whether the list was written. */
function writeOutputs({ input, store, retention, print }: FindRun, rows: Creator[], contactsFile: string, shown: string): boolean {
  tidyResults(store, print);
  if (input.picks.size === 0 && rows.every(({ emails }) => emails === null)) {
    return true;
  }
  const contacts = buildContactList(rows);
  const written = writeContacts(contactsFile, shown, contacts, retention.days, print);
  printIfAny(print, contactLines(contacts));
  printIfAny(print, totalsLine(rows, contacts, written ? shown : undefined));
  return written;
}

/** Runs the search on each platform in turn. A platform that stops early ends the run, and the platforms after it are not searched. */
async function collectAll(run: FindRun, shouldStop: () => boolean): Promise<CollectOutcome[]> {
  const { input, searches, pages, reads, store, cache, client, mode, retention, print } = run;
  const outcomes: CollectOutcome[] = [];
  for (const [i, search] of searches.entries()) {
    if (shouldStop()) {
      break;
    }
    print(`\n${search.platform}`);
    const outcome = await collectEmails({
      search,
      creators: input.creators,
      picks: input.picks,
      now: retention.now,
      reads,
      store,
      pages: pages[i],
      cache,
      shouldStop,
      canAfford: (credits) => client.canAfford(credits),
      onPage: (page) => printIfAny(print, pageLines(page)),
      onReport: (creator, from) => print(reportLine(creator, from)),
    });
    outcomes.push(outcome);
    printIfAny(print, outcomeSummary(outcome, input.creators, input.picks, mode !== 'live'));
    if (outcome.stoppedBy || outcome.interrupted) {
      break;
    }
  }
  return outcomes;
}

const printIfAny = (print: Print, text: string): void => {
  if (text !== '') {
    print(text);
  }
};

/** A results file that cannot be tidied still holds every answer, with a creator perhaps on two lines. */
function tidyResults(store: Store<Creator>, print: Print): void {
  try {
    store.tidy();
  } catch (error) {
    if (!(error instanceof StoreWriteError)) {
      throw error;
    }
    print(`Warning: ${error.message}. A creator may be on two lines: the later line is the newer one.`);
  }
}

/** The contact list is rebuilt from the results file at the end of every run, so it also holds what earlier runs bought. */
function writeContacts(path: string, shown: string, contacts: Contact[], retentionDays: number, print: Print): boolean {
  try {
    writeContactsCsv(path, contacts, retentionDays);
    return true;
  } catch (error) {
    print(`Warning: could not write the contact list to ${shown}: ${reason(error)}. The addresses are still in the results file.`);
    return false;
  }
}

/** Opens the results file, and the reports folder on a live run. A folder the tool cannot write to stops the run before it pays for anything. */
function writableStore(resultsFile: string, shown: string, retention: Retention, cache: ReportCache | undefined): Store<Creator> {
  try {
    cache?.ready();
    return openStore<Creator>(resultsFile, { keyOf: creatorKey, rowIn: currentCreator(retention) });
  } catch (error) {
    throw new UsageError(`The run did not start: the tool cannot write its results to ${dirname(shown)}/. Nothing was spent. ${reason(error)}`);
  }
}

/** Problems listed in full before the rest is counted: a longer list scrolls the first ones away. */
const MAX_PROBLEMS = 20;

/** One problem as it is. More, as a list of at most 20 lines, then what to do. Nothing was spent either way. */
export function problemsMessage(problems: string[], mock: boolean): string {
  const [only, ...rest] = problems;
  if (only !== undefined && rest.length === 0) {
    return mock ? `${only}\n${NOTHING_SENT}` : only;
  }
  const shown = problems.slice(0, MAX_PROBLEMS).map((p) => `  - ${p}`);
  const more = problems.length > MAX_PROBLEMS ? [`  - and ${number(problems.length - MAX_PROBLEMS)} more`] : [];
  const footer = `${mock ? NOTHING_SENT : 'Nothing was spent.'} Fix these, then run the command again.`;
  return ['The run did not start:', ...shown, ...more, footer].join('\n');
}

function stopReason(stoppedBy: Stopped['stoppedBy'], failedInARow: number | undefined): string {
  if (isTokenRefused(stoppedBy)) {
    return `Stopped: ${TOKEN_REFUSED}`;
  }
  return failedInARow === undefined ? `Stopped: ${stoppedBy.message}` : `Stopped: ${failedInARow} reports failed with none answered in between. Try again later.`;
}
