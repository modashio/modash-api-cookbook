import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';

import { sumBy, uniq } from 'lodash-es';

import { type Args, asksForHelp, type FindInput, type Input, type LocationsInput, parseInput, readArgs, type Source, UsageError, USAGE } from './args.js';
import { type CollectOutcome, collectEmails } from './collect.js';
import { buildContactList, type Contact } from './contact-list.js';
import { type Creator, creatorIn, creatorKey } from './creators.js';
import { writeContactsCsv } from './csv.js';
import { untilInterrupted } from './interrupt.js';
import { resolveLocation } from './locations.js';
import { takeLock } from './lock.js';
import { type ClientOptions, liveTransport, ModashClient, type ModashRequest } from './modash/client.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from './modash/errors.js';
import { mockTransport } from './modash/mock.js';
import { LOCATIONS_LIMIT, modashReads, type ModashReads } from './modash/reads.js';
import { number, round2 } from './numbers.js';
import { PLATFORMS } from './platforms.js';
import { reason } from './reason.js';
import { type ReportCache, reportCache } from './report-cache.js';
import { balanceLine, callLine, contactLines, count, creditsLine, outcomeSummary, pageLines, planLine, plannedCredits, reportLine, totalsLine } from './run-lines.js';
import { type Brief, describeBrief, type Search } from './search.js';
import { openStore, type Store, StoreWriteError } from './store.js';

type Waits = Pick<ClientOptions, 'spacingMs' | 'retryDelayMs'>;

interface RunOptions {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  print?: (line: string) => void;
  /** The waits of a run with a token: between requests, and before a retry. Tests set them to 0. */
  waits?: Waits;
}

/** What find-example gives `find`, written as a user types it. */
const EXAMPLE_ARGUMENTS = ['instagram', 'tiktok', 'youtube', '--location', 'United States', '--followers', '10000-500000', '--last-posted', '30', '--creators', '4', '--max-credits', '15'];

const MOCK_NOTE = 'the answers come from the invented creators in fixtures/, and nothing is sent.';
const MOCK_END = 'the answers came from the invented creators, and nothing was spent.';
const NOTHING_SENT = 'Mock mode: nothing was sent and nothing was spent.';
const NO_TOKEN_NOTE = `MODASH_API_TOKEN is not set, so this is mock mode: ${MOCK_NOTE} To search real creators, set a token from https://marketer.modash.io/developer.`;

const TOKEN_REFUSED =
  'The API refused MODASH_API_TOKEN (HTTP 401). Copy your token again from https://marketer.modash.io/developer into .env, or comment the line out to run in mock mode.';

const isTokenRefused = (error: unknown): boolean => error instanceof ModashApiError && error.status === 401;

type Print = (line: string) => void;

const mockNotice = (source: Extract<Source, { kind: 'mock' }>): string => (source.byDefault ? NO_TOKEN_NOTE : `Mock mode: ${MOCK_NOTE}`);

export async function run({ argv, env = process.env, cwd = process.cwd(), print = console.log, waits = {} }: RunOptions): Promise<number> {
  if (asksForHelp(argv)) {
    print(USAGE);
    return 0;
  }
  const args = readArgs(argv);
  if (args.command !== 'find-example') {
    return startCommand(args, env, false, cwd, print, waits);
  }
  print('find-example: mock mode. The creators are invented, no token is read and nothing is sent.');
  print(`$ npm run find -- ${EXAMPLE_ARGUMENTS.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg)).join(' ')}`);
  // The example runs on fixed settings: nothing in the environment or in .env changes what it prints.
  return startCommand(readArgs(['find', ...EXAMPLE_ARGUMENTS]), {}, true, cwd, print, waits);
}

/** Checks the arguments and the environment. Without a source of answers or a platform, nothing else can be checked. */
function startCommand(args: Args, env: NodeJS.ProcessEnv, example: boolean, cwd: string, print: Print, waits: Waits): Promise<number> {
  const { input, source, problems, showUsage } = parseInput(args, env, example);
  if (input === undefined) {
    const message = source?.kind === 'mock' ? `${mockNotice(source)}\n${problemsMessage(problems)}\n${NOTHING_SENT}` : problemsMessage(problems);
    throw new UsageError(showUsage ? `${message}\n\n${USAGE}` : message);
  }
  return runCommand(input, problems, cwd, print, waits);
}

async function runCommand(input: Input, problems: string[], cwd: string, print: Print, waits: Waits): Promise<number> {
  const { source } = input;
  const example = input.command === 'find' && input.example;
  // A locations lookup is free, so its client may spend nothing.
  const budget = input.command === 'find' ? input.budget : 0;
  if (!example && source.kind === 'mock') {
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

  try {
    const before = problems.length;
    const searches = input.command === 'locations' ? [] : await searchesFor(input.brief, reads, problems);
    if (source.kind === 'mock' && problems.length > before) {
      problems.push(`Mock mode knows only the invented places: ${uniq(source.fixtures.locations.map(({ title }) => title)).join(', ')}.`);
    }
    if (problems.length > 0) {
      throw new UsageError(problemsMessage(problems));
    }
    if (input.command === 'locations') {
      return await runLocations(input, reads, print);
    }
    // One free call before the run plans, prints or writes anything: it refuses a bad token, and its number lets a
    // paid call with no clear answer be checked against the account at the end.
    const balanceBefore = source.kind === 'live' ? await reads.creditBalance() : undefined;
    return await whileLocked(lockFile(cwd, source.kind === 'mock'), cwd, print, () => runFind(input, balanceBefore, searches, client, reads, stop, cwd, print));
  } catch (error) {
    if (isTokenRefused(error)) {
      throw new UsageError(problemsMessage([...problems, TOKEN_REFUSED]));
    }
    if (error instanceof ModashApiError || error instanceof NoAnswerError) {
      // A rerun cannot get past a problem in the command, so the failed lookup is listed with it and the run did not start.
      if (problems.length > 0) {
        throw new UsageError(problemsMessage([...problems, `A free lookup also failed: ${error.message}`]));
      }
      print(`Stopped: ${error.message}`);
      const again = error instanceof NoAnswerError || error.rerunHelps ? ' Run the same command again.' : '';
      print(source.kind === 'mock' ? `Mock mode: ${MOCK_END}` : `${creditsLine(client)}${again}`);
      return 1;
    }
    if (error instanceof UsageError && source.kind === 'mock') {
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
async function searchesFor(brief: Brief, reads: ModashReads, problems: string[]): Promise<Search[]> {
  const searches: Search[] = [];
  for (const platform of brief.platforms) {
    const location = brief.location === undefined ? undefined : await resolveLocation(reads, platform, brief.location, problems);
    searches.push({ platform, location, followers: brief.followers, lastPosted: brief.lastPosted });
  }
  return searches;
}

/** Held by a find run for its whole length. Mock runs have their own, as they have their own files. */
const lockFile = (cwd: string, mock: boolean): string => join(cwd, 'output', mock ? 'mock-run.lock' : 'run.lock');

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
    throw new UsageError(`The run did not start: the tool cannot write to ${dirname(shown)}/. Nothing was spent. ${reason(error)}`);
  }
}

interface Files {
  results: string;
  contacts: string;
}

/**
 * One results file and one contact list per search, so two searches run in one folder do not mix. The names hold a
 * hash of the search, with its platforms in a fixed order and its location in lower case, so one search typed two ways
 * is one set of files.
 */
function filesFor(brief: Brief, mock: boolean, cwd: string): Files {
  const same = { ...brief, platforms: PLATFORMS.filter((platform) => brief.platforms.includes(platform)), location: brief.location?.toLowerCase() };
  const hash = createHash('sha256').update(describeBrief(same)).digest('hex').slice(0, 8);
  const prefix = mock ? 'mock-' : '';
  return { results: join(cwd, 'output', `${prefix}creators-${hash}.jsonl`), contacts: join(cwd, 'output', `${prefix}contacts-${hash}.csv`) };
}

/** What the steps after the search need to know about the run: where it writes, what it spent, how it prints. */
interface FindRun {
  mock: boolean;
  client: ModashClient;
  reads: ModashReads;
  store: Store<Creator>;
  /** The results file, as the run prints it. */
  results: string;
  balanceBefore: number | undefined;
  print: Print;
}

async function runFind(input: FindInput, balanceBefore: number | undefined, searches: Search[], client: ModashClient, reads: ModashReads, stop: AbortController, cwd: string, print: Print): Promise<number> {
  const { source, brief, creators, budget } = input;
  const mock = source.kind === 'mock';
  print(`Search: ${describeBrief(brief)}.`);
  print(planLine(brief.platforms, creators, budget, (credits) => client.canAfford(credits)));

  const files = filesFor(brief, mock, cwd);
  const shown = { results: relative(cwd, files.results), contacts: relative(cwd, files.contacts) };
  const cache = mock ? undefined : reportCache(join(cwd, 'output', 'reports'), print);
  const store = writableStore(files.results, shown.results, mock, cache);
  print(`Creators go to ${shown.results}, and the contact list to ${shown.contacts}.`);
  if (!mock) {
    print('Both files hold personal data: do not commit, share or screen-record them.');
  }
  const run: FindRun = { mock, client, reads, store, results: shown.results, balanceBefore, print };

  const { value: outcomes, pressed } = await untilInterrupted(stop, (shouldStop) => collectAll(searches, creators, reads, store, cache, shouldStop, (credits) => client.canAfford(credits), mock, print), {
    onFirst: () => print('\nStopping after the call in progress. Press Ctrl-C again to stop now.'),
    onSecond: () => print(`\nStopped by Ctrl-C. ${endingLine(run, [])}${client.unconfirmed > 0 ? ' No balance was read: check your credit balance first.' : ''}`),
  });

  const written = writeOutputs(store, files.contacts, shown.contacts, print);
  return finishFind(run, input, outcomes, pressed && outcomes.length < searches.length, written);
}

type Stopped = CollectOutcome & { stoppedBy: NonNullable<CollectOutcome['stoppedBy']> };
const hasStopped = (outcome: CollectOutcome): outcome is Stopped => outcome.stoppedBy !== undefined;

/**
 * The last lines and the exit code: 130 after Ctrl-C, 2 when the token was refused before anything was bought, 1 when
 * the run stopped early or a report failed, else 0.
 */
async function finishFind(run: FindRun, input: FindInput, outcomes: CollectOutcome[], pressedBeforeTheEnd: boolean, written: boolean): Promise<number> {
  const { mock, client, print } = run;
  const stopped = outcomes.find(hasStopped);
  if (outcomes.some((outcome) => outcome.interrupted) || (pressedBeforeTheEnd && stopped === undefined)) {
    if (stopped !== undefined) {
      print(stopReason(stopped.stoppedBy, stopped.failedInARow));
    }
    print(`Stopped by Ctrl-C. ${endingLine(run, outcomes)}${client.unconfirmed > 0 && !mock ? ' Reading your balance: a second Ctrl-C skips it.' : ''}`);
    await printBalance(run);
    return 130;
  }
  if (stopped !== undefined) {
    print(stopReason(stopped.stoppedBy, stopped.failedInARow));
    // A refused token changes nothing a rerun can do, so the last line is only the spend.
    print(isTokenRefused(stopped.stoppedBy) ? creditsLine(client) : endingLine(run, outcomes));
    await printBalance(run);
    // Nothing was bought before a refused token, so the run did not start; the token has to change first.
    return isTokenRefused(stopped.stoppedBy) && client.spent === 0 ? 2 : 1;
  }
  if (outcomes.some((outcome) => outcome.pagingStop === 'budget')) {
    print(endingLine(run, outcomes));
    await printBalance(run);
    return 1;
  }
  print(mock ? mockFinishedLine(input, client) : finishedLine(outcomes, client));
  await printBalance(run);
  return outcomes.some((outcome) => outcome.reportErrors.length > 0) || !written ? 1 : 0;
}

/** The last line of a live run that went through: what it spent, and whether a rerun gets the failed reports. */
function finishedLine(outcomes: CollectOutcome[], client: ModashClient): string {
  const failures = outcomes.flatMap((outcome) => outcome.reportErrors);
  const advice = failures.some((failure) => failure.rerunHelps)
    ? ' Run the same command again to ask for the failed reports.'
    : failures.length > 0
      ? ' The API refused the failed reports, so a rerun gets the same answer.'
      : '';
  return `${creditsLine(client)}${advice}`;
}

function mockFinishedLine({ source, brief, creators, budget }: FindInput, client: ModashClient): string {
  const why = source.kind === 'mock' && source.byDefault ? ', because no token is set' : '';
  return (
    `This was mock mode${why}: ${MOCK_END} With a token, these calls would cost ${round2(client.spent)} credits on the invented creators. ` +
    `On real creators, this run plans ${number(round2(plannedCredits(brief.platforms.length, creators)))} credits, and never more than its budget of ${number(budget)}.`
  );
}

/** The last line of a run that stopped: what it spent, what is stored, and what to do next. */
function endingLine({ mock, client, store, results }: FindRun, outcomes: CollectOutcome[]): string {
  if (mock) {
    return `Mock mode: ${MOCK_END} With a token, the calls so far would cost ${round2(client.spent)} credits. A mock run starts over each time, so a rerun does not carry on from ${results}.`;
  }
  const stoppedBy = outcomes.find(hasStopped)?.stoppedBy;
  const stored =
    store.rows().length === 0 ? 'No answer was stored.' : stoppedBy instanceof StoreWriteError ? `Not every answer could be written to ${results}.` : `Every answer so far is in ${results}.`;
  const cutByBudget = outcomes.some((outcome) => outcome.pagingStop === 'budget');
  return `${creditsLine(client)} ${stored} ${nextStep(stoppedBy, sumBy(outcomes, 'reportsBought'), cutByBudget)}`;
}

/** Read again only when a paid call got no clear answer: the change says whether the API charged it. */
async function printBalance({ mock, client, reads, balanceBefore, print }: FindRun): Promise<void> {
  if (!mock && client.unconfirmed > 0) {
    // A token refused only now changes nothing the run can still do: the line says the balance could not be read.
    print(balanceLine(client, balanceBefore, await reads.creditBalance().catch(() => undefined)));
  }
}

/** Tidies the results file, rebuilds the contact list from it and prints the totals. Says whether the list was written. */
function writeOutputs(store: Store<Creator>, contactsFile: string, shown: string, print: Print): boolean {
  tidyResults(store, print);
  const contacts = buildContactList(store.rows());
  const written = writeContacts(contactsFile, shown, contacts, print);
  printIfAny(print, contactLines(contacts));
  printIfAny(print, totalsLine(store.rows(), contacts, written ? shown : undefined));
  return written;
}

/** What to do after a stop. A rerun is suggested only where the same command can get further. */
function nextStep(stoppedBy: CollectOutcome['stoppedBy'], reportsBought: number, cutByBudget: boolean): string {
  const carriesOn = 'pages are read again, and reports already bought are not';
  if (stoppedBy === undefined && cutByBudget) {
    // The reports bought are kept, so the same budget reaches further on a rerun.
    return `The budget ended the search before the creators asked for. Run the same command again, or raise --max-credits: ${carriesOn}.`;
  }
  if (stoppedBy instanceof CreditBudgetExceededError && reportsBought === 0) {
    return `The budget paid for search pages and no report, and the same command would do the same: raise --max-credits first. Then ${carriesOn}.`;
  }
  if (stoppedBy instanceof StoreWriteError) {
    return `Make the output folder writable again, then run the same command: ${carriesOn}.`;
  }
  // A refused balance or plan, or an answer the tool cannot read, meets every rerun until it is fixed.
  if (stoppedBy instanceof ModashApiError && stoppedBy.code === 'unexpected_response') {
    return `The tool could not read that answer, and the same command may stop at the same place: ${carriesOn}.`;
  }
  if (stoppedBy instanceof ModashApiError && stoppedBy.isFatal) {
    return `Once the problem above is fixed, the same command carries on: ${carriesOn}.`;
  }
  if (stoppedBy instanceof ModashApiError && !stoppedBy.rerunHelps) {
    return `The API refused that call, so the same command stops at the same place: ${carriesOn}.`;
  }
  return `Run the same command again to carry on: ${carriesOn}.`;
}

/** Runs the search on each platform in turn. A platform that stops early ends the run, and the platforms after it are not searched. */
async function collectAll(
  searches: Search[],
  creators: number,
  reads: ModashReads,
  store: Store<Creator>,
  cache: ReportCache | undefined,
  shouldStop: () => boolean,
  canAfford: (credits: number) => boolean,
  mock: boolean,
  print: Print,
): Promise<CollectOutcome[]> {
  const outcomes: CollectOutcome[] = [];
  for (const search of searches) {
    if (shouldStop()) {
      break;
    }
    print(`\n${search.platform}`);
    const outcome = await collectEmails({
      search,
      creators,
      reads,
      store,
      cache,
      shouldStop,
      canAfford,
      onPage: (page) => printIfAny(print, pageLines(page)),
      onReport: (creator, from) => print(reportLine(creator, from)),
    });
    outcomes.push(outcome);
    printIfAny(print, outcomeSummary(outcome, creators, mock));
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
function writeContacts(path: string, shown: string, contacts: Contact[], print: Print): boolean {
  try {
    writeContactsCsv(path, contacts);
    return true;
  } catch (error) {
    print(`Warning: could not write the contact list to ${shown}: ${reason(error)}. The addresses are still in the results file.`);
    return false;
  }
}

/** Opens the results file, and the reports folder on a live run. A folder the tool cannot write to stops the run before it pays for anything. */
function writableStore(resultsFile: string, shown: string, mock: boolean, cache: ReportCache | undefined): Store<Creator> {
  try {
    cache?.ready();
    return openStore<Creator>(resultsFile, { keyOf: creatorKey, rowIn: creatorIn, mode: mock ? 'fresh' : 'resume' });
  } catch (error) {
    throw new UsageError(`The run did not start: the tool cannot write its results to ${dirname(shown)}/. Nothing was spent. ${reason(error)}`);
  }
}

function problemsMessage(problems: string[]): string {
  const [only, ...rest] = problems;
  return only !== undefined && rest.length === 0 ? only : `The run did not start:\n${problems.map((p) => `  - ${p}`).join('\n')}`;
}

function stopReason(stoppedBy: Stopped['stoppedBy'], failedInARow: number | undefined): string {
  if (isTokenRefused(stoppedBy)) {
    return `Stopped: ${TOKEN_REFUSED}`;
  }
  return failedInARow === undefined ? `Stopped: ${stoppedBy.message}` : `Stopped: ${failedInARow} reports failed with none answered in between. Try again later.`;
}
