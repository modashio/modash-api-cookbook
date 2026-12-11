import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { compact } from 'lodash-es';

import { type Args, COVERAGE_HOLD, type Input, parseInput, problemsMessage, readArgs, USAGE, UsageError } from './args.js';
import { describeBrief, type ResolvedBrief } from './audience.js';
import { countCoverage, describeMarket, type Market } from './coverage.js';
import { reason } from './error-message.js';
import { resolveLocations } from './locations.js';
import { takeLock } from './lock.js';
import { liveTransport, ModashClient, type ModashRequest } from './modash/client.js';
import { CreditBudgetExceededError, ModashApiError, NoAnswerError } from './modash/errors.js';
import { mockTransport } from './modash/mock.js';
import { LOCATIONS_LIMIT, modashReads, type ModashReads, SEARCH_PAGE_HOLD } from './modash/reads.js';
import { number, round2 } from './numbers.js';
import { balanceLine, callLine, count, coverageLines, credits, creditsLine, outcomeSummary, pageLines, planLine, type Print, printIfAny, reportLines, stopReason } from './print.js';
import { type ReportCache, reportCache } from './report-cache.js';
import { buildShortlist, type Creator, creatorIn, creatorKey, isOutage, type ShortlistOutcome } from './shortlist.js';
import { openStore, type Store, StoreWriteError } from './store.js';


interface RunOptions {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  print?: Print;
}

/** What find-example runs, each written as the arguments a user types. */
const EXAMPLE_RUNS = [
  ['coverage', 'instagram', '--creator-location', 'United States', '--followers', '10000-500000'],
  ['find', 'instagram', '--location', 'United States=25', '--gender', 'female=60', '--age', '18-34=30', '--credibility', '75', '--reports', '2'],
];

const MOCK_NOTE = 'the answers come from the invented creators in fixtures/, and nothing is sent.';
const MOCK_END = 'the answers came from the invented creators, and nothing was spent.';
const NO_TOKEN_NOTE = `MODASH_API_TOKEN is not set, so this is mock mode: ${MOCK_NOTE} To search real creators, set a token from https://marketer.modash.io/developer.`;
const RERUN = 'Run the same command again to carry on: pages are read again, and reports already bought are not.';
const FIX_FIRST = 'Once the problem above is fixed, the same command carries on from there.';

/** What every step of a command uses. */
interface Session {
  input: Input;
  client: ModashClient;
  reads: ModashReads;
  /** Aborted by the first Ctrl-C: the call in progress then gets no more retries. */
  stop: AbortController;
  /** The account's `billing.credits` before the first paid call, so a call with no clear answer can be settled at the end. */
  balance: { before: number | undefined };
  cwd: string;
  print: Print;
}

export async function run({ argv, env = process.env, cwd = process.cwd(), print = console.log }: RunOptions): Promise<number> {
  const args = readArgs(argv);
  if (args === 'help') {
    print(USAGE);
    return 0;
  }
  if (args.command !== 'find-example') {
    return startCommand(args, env, false, cwd, print);
  }
  print('find-example: mock mode. The creators are invented, no token is read and nothing is sent.');
  let exitCode = 0;
  for (const [command = '', ...typed] of EXAMPLE_RUNS) {
    print(`$ npm run ${command} -- ${typed.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg)).join(' ')}`);
    const exampleArgs = readArgs([command, ...typed]);
    if (exampleArgs !== 'help') {
      // The example runs on fixed settings: nothing in the environment or in .env changes what it prints.
      exitCode = Math.max(exitCode, await startCommand(exampleArgs, {}, true, cwd, print));
    }
  }
  return exitCode;
}

/** Checks the arguments and the environment. Without a source of answers or a platform, nothing else can be checked. */
function startCommand(args: Args, env: NodeJS.ProcessEnv, example: boolean, cwd: string, print: Print): Promise<number> {
  const { input, problems, showUsage } = parseInput(args, env, example);
  if (input === undefined) {
    const message = problemsMessage(problems);
    throw new UsageError(showUsage ? `${message}\n\n${USAGE}` : message);
  }
  return runCommand(input, problems, cwd, print);
}

/** The client and the reads for the source of answers: the API with a token, else the invented creators. */
function openSession(input: Input, cwd: string, print: Print): Session {
  const { source, example, budget } = input;
  // find-example shows each API call as it is answered; the other commands print the results only.
  const onCall = example ? (request: ModashRequest, cost: number) => print(callLine(request, cost)) : undefined;
  const stop = new AbortController();
  const client =
    source.kind === 'mock'
      ? new ModashClient(mockTransport(source.fixtures), { spacingMs: 0, budget, onCall, stop: stop.signal })
      : new ModashClient(liveTransport(source.apiToken), { budget, stop: stop.signal });
  return { input, client, reads: modashReads(client), stop, balance: { before: undefined }, cwd, print };
}

async function runCommand(input: Input, problems: string[], cwd: string, print: Print): Promise<number> {
  const { source, command, example } = input;
  if (!example && source.kind === 'mock') {
    print(source.byDefault ? NO_TOKEN_NOTE : `Mock mode: ${MOCK_NOTE}`);
  }
  const session = openSession(input, cwd, print);
  try {
    const resolved = command === 'locations' ? undefined : await resolveInput(input, session.reads, problems);
    if (problems.length > 0) {
      throw new UsageError(problemsMessage(problems));
    }
    if (resolved === undefined) {
      return await runLocations(session);
    }
    return command === 'coverage' ? await runCoverage(session, resolved.market) : await whileLocked(session, () => runFind(session, resolved.brief));
  } catch (error) {
    // A free lookup failed before anything was bought or written, or a count stopped: it writes nothing.
    if (error instanceof ModashApiError || error instanceof NoAnswerError || error instanceof CreditBudgetExceededError) {
      print(`Stopped: ${error.message}`);
      const spent = source.kind === 'mock' ? `Mock mode: ${MOCK_END}` : creditsLine(session.client);
      print(session.stop.signal.aborted ? `Stopped by Ctrl-C. ${spent}` : spent);
      await printBalanceChange(session);
      return session.stop.signal.aborted ? 130 : 1;
    }
    if (error instanceof UsageError && source.kind === 'mock') {
      throw new UsageError(`${error.message}\nMock mode: nothing was sent and nothing was spent.`);
    }
    throw error;
  }
}

async function runLocations({ input, reads, print }: Session): Promise<number> {
  const { platform, text, source } = input;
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

/** Two searches of one market: the creators with audience data, then every creator. Nothing is written to disk. */
async function runCoverage(session: Session, market: Market): Promise<number> {
  const { input, client, reads, stop, print } = session;
  const { source, platform, budget } = input;
  print(`Market: ${describeMarket(market)}.`);
  print(`This run makes 2 searches and reads their totals (up to ${SEARCH_PAGE_HOLD} credits each): at most ${credits(COVERAGE_HOLD)}. Its budget is ${credits(budget)}.`);
  await readBalanceBefore(session);
  const spent = () => (source.kind === 'mock' ? `Mock mode: ${MOCK_END}` : creditsLine(client));
  const stopLine = () => `Stopped by Ctrl-C. ${spent()} A count writes nothing: run it again.`;
  const { value: coverage, pressed } = await untilInterrupted(stop, (shouldStop) => countCoverage(reads, market, shouldStop), {
    onFirst: () => print('\nStopping after the call in progress. Press Ctrl-C again to stop now.'),
    onSecond: () => print(`\n${stopLine()}`),
  });
  if (coverage === undefined) {
    print(stopLine());
    await printBalanceChange(session);
    return 130;
  }
  print(coverageLines(coverage, platform));
  if (pressed) {
    // Ctrl-C came during the last call, so the count is whole. The exit code still says the run was interrupted.
    print(`Stopped by Ctrl-C. ${spent()}`);
    await printBalanceChange(session);
    return 130;
  }
  if (source.kind === 'live') {
    print(creditsLine(client));
    await printBalanceChange(session);
  } else {
    const why = source.byDefault ? ', because no token is set' : '';
    print(`This was mock mode${why}: ${MOCK_END} A run with a token costs ${round2(client.spent)} credits for this.`);
  }
  return 0;
}

/** What the free lookups turn the typed locations into. */
interface Resolved {
  brief: ResolvedBrief;
  market: Market;
}

/**
 * Every location must be found in the dictionary before a paid call is made. The lookups are free, so they run even
 * when other problems were found, and their problems join the same list.
 */
async function resolveInput({ command, platform, search, market }: Input, reads: ModashReads, problems: string[]): Promise<Resolved> {
  const othersFound = problems.length > 0;
  const unresolved: Resolved = { brief: { ...search.brief, locations: [] }, market: { platform, location: undefined, followers: market.followers } };
  try {
    const locations = command === 'find' ? await resolveLocations(reads, platform, search.brief.locations, problems) : [];
    const asked = command === 'coverage' && market.location !== undefined ? [{ title: market.location, share: 0 }] : [];
    const [where] = await resolveLocations(reads, platform, asked, problems, '--creator-location');
    return { brief: { ...search.brief, locations }, market: { ...unresolved.market, location: where && { id: where.id, title: where.title } } };
  } catch (error) {
    if (!othersFound || !(error instanceof ModashApiError || error instanceof NoAnswerError)) {
      throw error;
    }
    problems.push(`The locations could not be looked up: ${error.message}`);
    return unresolved;
  }
}

/** Reads the balance before the first paid call. The call is free, and the example prints it as a live run sends it. */
async function readBalanceBefore({ client, balance }: Session): Promise<void> {
  balance.before = await client.accountCredits();
}

/** After a paid call with no clear answer, reads the balance again and prints what the run used. */
async function printBalanceChange({ input, client, balance, print }: Session): Promise<void> {
  if (input.source.kind !== 'live' || client.unconfirmed <= 0) {
    return;
  }
  const after = balance.before === undefined ? undefined : await client.accountCredits();
  print(balanceLine(balance.before, after));
}

/**
 * Runs `work` while this run holds the lock file, so two `find` runs never write the same results file or buy the
 * same report at once. Mock runs have their own lock.
 */
async function whileLocked({ input, cwd, print }: Session, work: () => Promise<number>): Promise<number> {
  const path = join(cwd, 'output', input.source.kind === 'mock' ? 'mock-run.lock' : 'run.lock');
  const shown = relative(cwd, path);
  const lock = lockOrRefuse(path, shown);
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

/** Takes the lock. A folder the lock file cannot be written to stops the run before it pays for anything. */
function lockOrRefuse(path: string, shown: string): ReturnType<typeof takeLock> {
  try {
    return takeLock(path, new Date());
  } catch (error) {
    throw new UsageError(`The run did not start: the tool cannot write its results to ${dirname(shown)}/. Nothing was spent. ${reason(error)}`);
  }
}

/** One results file per search, so two searches run in one folder do not mix. The name holds a hash of the search. */
function resultsFileName(brief: ResolvedBrief, mock: boolean): string {
  const hash = createHash('sha256').update(describeBrief(brief)).digest('hex').slice(0, 8);
  return `${mock ? 'mock-' : ''}results-${brief.platform}-${hash}.jsonl`;
}

async function runFind(session: Session, brief: ResolvedBrief): Promise<number> {
  const { input, client, reads, stop, cwd, print } = session;
  const { source, search, budget } = input;
  const mock = source.kind === 'mock';
  print(`Search: ${describeBrief(brief)}.`);
  print(planLine(search, budget));

  const resultsFile = join(cwd, 'output', resultsFileName(brief, mock));
  const shown = relative(cwd, resultsFile);
  const cache = mock ? undefined : reportCache(join(cwd, 'output', 'reports'), print);
  const store = writableStore(resultsFile, shown, mock, search.reports > 0 ? cache : undefined);
  print(`Results go to ${shown}.`);
  await readBalanceBefore(session);

  const { value: outcome, pressed } = await untilInterrupted(
    stop,
    (shouldStop) =>
      buildShortlist({
        brief,
        pages: search.pages,
        reports: search.reports,
        reads,
        store,
        cache,
        shouldStop,
        onPage: (page) => printIfAny(print, pageLines(page, brief)),
        onReport: (creator, from) => print(reportLines(creator, from, brief)),
      }),
    {
      onFirst: () => print('\nStopping after the call in progress. Press Ctrl-C again to stop now.'),
      onSecond: () => print(`\nStopped by Ctrl-C. ${findEnding(session, resultsFile, undefined, RERUN)}`),
    },
  );

  tidyResults(store, print);
  printIfAny(print, outcomeSummary(outcome));
  if (outcome.interrupted || pressed) {
    if (outcome.stoppedBy) {
      print(stopReason(outcome));
    }
    print(`Stopped by Ctrl-C. ${findEnding(session, resultsFile, outcome, RERUN)}`);
    await printBalanceChange(session);
    return 130;
  }
  if (outcome.stoppedBy) {
    print(stopReason(outcome));
    print(findEnding(session, resultsFile, outcome, nextStep(outcome)));
    await printBalanceChange(session);
    return 1;
  }
  if (mock) {
    const why = source.byDefault ? ', because no token is set' : '';
    print(`Results in ${shown}. This was mock mode${why}: ${MOCK_END} A run with a token costs ${round2(client.spent)} credits for this.`);
  } else {
    print(`Results in ${shown}. ${creditsLine(client)}`);
    await printBalanceChange(session);
  }
  return outcome.reportErrors.length > 0 ? 1 : 0;
}

/** The last line of a find that stopped early: what it spent, what is saved, and what to do next, when anything helps. */
function findEnding({ input, client, cwd }: Session, resultsFile: string, outcome: ShortlistOutcome | undefined, next: string | undefined): string {
  const shown = relative(cwd, resultsFile);
  if (input.source.kind === 'mock') {
    return `Mock mode: ${MOCK_END} A mock run starts over each time, so a rerun does not carry on from ${shown}.`;
  }
  const saved = existsSync(resultsFile) && !(outcome?.stoppedBy instanceof StoreWriteError);
  const where = saved ? `Every result answered so far is in ${shown}.` : `Not every answer could be written to ${shown}.`;
  return compact([creditsLine(client), where, next]).join(' ');
}

/**
 * What to do after a stop. A rerun helps after an outage or a file that could not be written. After a refused token,
 * an empty balance or a plan without the endpoint, every rerun stops the same way until that is fixed. After an
 * answer the tool cannot read, or the budget, the stop line already says all there is.
 */
function nextStep({ stoppedBy, failedInARow }: ShortlistOutcome): string | undefined {
  const outage = stoppedBy instanceof NoAnswerError || (stoppedBy instanceof ModashApiError && isOutage(stoppedBy));
  if (failedInARow !== undefined || outage || stoppedBy instanceof StoreWriteError) {
    return RERUN;
  }
  if (stoppedBy instanceof ModashApiError && stoppedBy.isFatal && stoppedBy.code !== 'unexpected_response') {
    return FIX_FIRST;
  }
  return undefined;
}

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

/** Opens the results file, and the reports folder when reports are asked for. A folder the tool cannot write to stops the run before it pays for anything. */
function writableStore(resultsFile: string, shown: string, mock: boolean, cache: ReportCache | undefined): Store<Creator> {
  try {
    cache?.ready();
    // Mock mode starts the file over. A run with a token carries on from it.
    return openStore<Creator>(resultsFile, { keyOf: creatorKey, rowIn: creatorIn, mode: mock ? 'fresh' : 'resume' });
  } catch (error) {
    throw new UsageError(`The run did not start: the tool cannot write its results to ${dirname(shown)}/. Nothing was spent. ${reason(error)}`);
  }
}

/** npm passes Ctrl-C on to the tool as well as the terminal does, so two signals this close together are one press. */
const SAME_PRESS_MS = 1000;

interface InterruptLines {
  onFirst: () => void;
  onSecond: () => void;
}

/**
 * Runs `work`. The first Ctrl-C asks it to stop after the call in progress, so that call is stored and not paid for
 * twice. A second Ctrl-C ends the run at once. `pressed` says whether Ctrl-C came at all, also during the last call.
 */
export async function untilInterrupted<T>(
  stop: AbortController,
  work: (shouldStop: () => boolean) => Promise<T>,
  { onFirst, onSecond }: InterruptLines,
): Promise<{ value: T; pressed: boolean }> {
  let firstAt: number | undefined;
  const onSignal = () => {
    if (firstAt === undefined) {
      firstAt = Date.now();
      stop.abort();
      onFirst();
    } else if (Date.now() - firstAt > SAME_PRESS_MS) {
      onSecond();
      process.exit(130);
    }
  };
  process.on('SIGINT', onSignal);
  try {
    const value = await work(() => stop.signal.aborted);
    return { value, pressed: stop.signal.aborted };
  } finally {
    process.off('SIGINT', onSignal);
  }
}
