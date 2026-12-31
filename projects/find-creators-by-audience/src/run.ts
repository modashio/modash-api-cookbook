import { randomUUID } from 'node:crypto';
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

import { compact, isEqual, sortBy } from 'lodash-es';

import {
  type Args,
  type CoverageInput,
  type FindInput,
  type Input,
  type LocationsInput,
  MOCK_REFUSED,
  parseInput,
  problemsMessage,
  readArgs,
  readReportsPositionals,
  takesOption,
  type ReportsInput,
  type SendingInput,
  USAGE,
  UsageError,
} from './args.js';
import { describeBrief, type ResolvedBrief } from './audience.js';
import { checkCountWritable, clearCount, countFileFor, countLockOf, countTmpOf, marketKey, readCount, type StoredCount, writeCount } from './count-file.js';
import { countCoverage, describeMarket, type Market } from './coverage.js';
import { isKnown, type KnownError } from './error-kind.js';
import { loadRetentionDays } from './config.js';
import { reason, systemCode } from './error-message.js';
import { exitOf, type RunEnd } from './exit.js';
import { untilInterrupted } from './interrupt.js';
import { resolveLocations } from './locations.js';
import { blockingLock, type Held, type Lock, takeLock } from './lock.js';
import { liveTransport, ModashClient, type ModashRequest } from './modash/client.js';
import { CreditBudgetExceededError } from './modash/errors.js';
import { loadFixtures, mockTransport } from './modash/mock.js';
import { LOCATIONS_LIMIT, MAX_SEARCH_PAGES, modashReads, type ModashReads, REPORT_COST, SEARCH_PAGE_HOLD } from './modash/reads.js';
import { number, round2 } from './numbers.js';
import {
  balanceLine,
  callLine,
  count,
  coverageLines,
  credits,
  creditsLine,
  estimateLines,
  findPlanLine,
  liveCostLine,
  pageLines,
  type Print,
  printIfAny,
  reportLines,
  reportsPlanLine,
  reportsSummary,
  searchSummary,
  stopReason,
} from './print.js';
import { reportCache, type ReportCache } from './report-cache.js';
import { deleteExpired, expiredFiles } from './retention.js';
import { rerunCommand } from './rerun.js';
import {
  clearRecovery,
  hasSearch,
  NO_PROGRESS,
  previewSearch,
  readSearch,
  recoverSearch,
  recoveryFileOf,
  resultsFileFor,
  type SearchProgress,
  searchFileOf,
  type StoredSearch,
  writeRecovery,
  writeSearch,
} from './search-file.js';
import { reviewOf, sharesPlaceName } from './shares.js';
import { belongsToSearch, buyReports, type Creator, creatorIn, creatorKey, hasReport, searchCreators, updatedRow, withReport } from './shortlist.js';
import { openStore, readRows, type Store, StoreWriteError } from './store.js';

interface RunOptions {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  print?: Print;
  now?: Date;
}

/** Where a run with a token writes. Mock runs write to `mock/` in it, and find-example to `example/`. */
const OUTPUT = 'output';
const EXAMPLE_FOLDER = join(OUTPUT, 'example');

/** The results file the example's find wrote. Its name holds a hash of the search, so the folder is listed for it. */
const exampleResultsFile = (cwd: string): string => {
  const folder = join(cwd, EXAMPLE_FOLDER);
  const name = existsSync(folder) ? readdirSync(folder).find((file) => /^results-.*\.jsonl$/.test(file)) : undefined;
  return join(EXAMPLE_FOLDER, name ?? 'results.jsonl');
};

/** What find-example runs, each written as the arguments a user types. The reports step takes the file the find step wrote. */
const EXAMPLE_RUNS: ((cwd: string) => string[])[] = [
  () => ['estimate', '--pages', '1', '--reports', '2'],
  () => ['coverage', 'instagram', '--creator-location', 'United States', '--followers', '10000-500000'],
  () => ['find', 'instagram', '--location', 'United States=25', '--gender', 'female=60', '--age', '18-34=30', '--credibility', '75'],
  (cwd) => ['reports', exampleResultsFile(cwd), '2'],
];

/** The example's fixed date, so its files are the same on every run. */
const EXAMPLE_NOW = new Date('2026-01-10T09:00:00.000Z');

const MOCK_NOTE = 'the answers come from the invented creators in fixtures/, and nothing is sent.';
const MOCK_END = 'the answers came from the invented creators, and nothing was spent.';
const NO_TOKEN_NOTE = `MODASH_API_TOKEN is not set, so this is mock mode: ${MOCK_NOTE} To search real creators, set a token from https://marketer.modash.io/developer.`;
const RERUN_FIND = 'Use the command below to carry on. It reads on from the next page, and pays for no page twice.';
const RERUN_REPORTS = 'Use the command below to carry on. Reports already bought are not bought again.';
const rerunAfter = (whatIsSaved: string, shown: string): string =>
  `${whatIsSaved} Fix what keeps the tool from writing to ${dirname(shown)}/ first, then use the command below.`;
const PAGE_UNSAVED = 'The last page was paid for, but the tool could not save that it was read, also not in a recovery file, so a rerun pays for that page again.';
const REPORT_UNSAVED = 'The last report was paid for, but the tool could not save it, so a rerun buys that report again.';
const RERUN_COUNT = 'Use the command below to count the market.';
const RERUN_SECOND_SEARCH = 'Use the command below to carry on. It keeps the first total and makes only the second search.';
/** How the tool reads and writes a results file: one row per creator. */
const CREATOR_ROWS = { keyOf: creatorKey, rowIn: creatorIn };

/** What every step of a command that sends requests uses. */
interface Session {
  retry: string;
  savedSearch?: { path: string; progress: SearchProgress };
  input: SendingInput;
  client: ModashClient;
  reads: ModashReads;
  /** Aborted by the first Ctrl-C: the call in progress then gets no more retries. */
  stop: AbortController;
  /** The account's `billing.credits` before the first paid call, so a call with no clear answer can be settled at the end. */
  balance: { before: number | undefined };
  cwd: string;
  now: Date;
  print: Print;
}

export async function run({ argv, env = process.env, cwd = process.cwd(), print = console.log, now = new Date() }: RunOptions): Promise<number> {
  const args = readArgs(argv);
  if (args === 'help') {
    print(USAGE);
    return 0;
  }
  await deletePastRetention(args, env, cwd, now, print);
  if (args.command === 'delete-expired') {
    return 0;
  }
  if (args.command === 'reports' && await showSavedReports(args, cwd, print)) {
    return 0;
  }
  if (args.command !== 'find-example') {
    return startCommand(args, env, false, cwd, now, print);
  }
  // One lock for the whole example: another find-example, or a reports run on its results, must not see the folder
  // change under it. The commands the example runs hold this lock through it, so they take no lock of their own.
  let lock: Lock | undefined;
  let scratch: string | undefined;
  try {
    checkExampleFolder(cwd);
    lock = exampleLock(cwd);
    scratch = mkdtempSync(join(tmpdir(), 'find-example-'));
    // The transcript names the published results. Show it only once those files are in place.
    const transcript = ['find-example: mock mode. The creators are invented, no token is read and nothing is sent.'];
    const record: Print = (line) => transcript.push(line);
    record('The example saves its files in output/example/. Paste the commands below to repeat it in output/mock/ with a sample budget of 10 credits per step.');
    for (const typedFor of EXAMPLE_RUNS) {
      const [command = '', ...typed] = typedFor(scratch);
      const options = [...(command === 'estimate' ? [] : ['--mock']), '--max-credits', '10'];
      const replay = typed.map((arg) => {
        if (arg.endsWith('.jsonl')) {
          return `"${join(OUTPUT, 'mock', basename(arg))}"`;
        }
        return arg.includes(' ') ? `"${arg}"` : arg;
      });
      record(`$ npm run ${command} -- ${[...replay, ...options].join(' ')}`);
      const exampleArgs = readArgs([command, ...typed, ...options]);
      // The example runs on fixed settings: nothing in the environment or in .env changes what it prints.
      const exitCode = exampleArgs === 'help' ? 0 : await startCommand(exampleArgs, {}, true, scratch, EXAMPLE_NOW, record);
      if (exitCode !== 0) {
        print(`find-example stopped during ${command}. Run find-example again.\n${MOCK_REFUSED}`);
        return exitCode;
      }
    }
    publishExample(join(scratch, EXAMPLE_FOLDER), join(cwd, EXAMPLE_FOLDER), cwd);
    transcript.forEach((line) => print(line));
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      throw error.message.endsWith(MOCK_REFUSED) ? error : new UsageError(`${error.message}\n${MOCK_REFUSED}`);
    }
    if (systemCode(error) === undefined) {
      throw error;
    }
    throw new UsageError(`Could not save the example: ${reason(error)}. Check that the temporary folder and output/example/ are writable, then run find-example again.\n${MOCK_REFUSED}`);
  } finally {
    lock?.release();
    if (scratch !== undefined) {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

/**
 * Deletes the results and reports past the retention period before find or reports starts, and on delete-expired. The
 * invented creators of a mock run are left alone.
 */
async function deletePastRetention({ command, values, options }: Args, env: NodeJS.ProcessEnv, cwd: string, now: Date, print: Print): Promise<void> {
  if (options.mock === true || (command !== 'find' && command !== 'reports' && command !== 'delete-expired')) {
    return;
  }
  let folder = join(cwd, OUTPUT);
  if (command === 'reports') {
    const resultsFile = resolve(cwd, values[0] ?? '');
    if (!holdsRealCreators(resultsFile)) {
      return;
    }
    folder = dirname(resultsFile);
  }
  let days: number;
  try {
    days = loadRetentionDays(env);
  } catch (error) {
    throw new UsageError(`${reason(error)}.`);
  }
  const retention = { days, now };
  let deleted = 0;
  try {
    // The lock file is made only when there is something to delete.
    if (expiredFiles(folder, retention).length > 0) {
      await whileLocked({ input: { example: false }, cwd, print }, join(folder, 'run.lock'), async () => {
        deleted = deleteExpired(folder, retention);
        return 0;
      });
    }
  } catch (error) {
    if (systemCode(error) === undefined) {
      throw error;
    }
    throw new UsageError(`Could not delete the files past the retention period: ${reason(error)}. Fix that, then run the command again.`);
  }
  if (deleted > 0 || command === 'delete-expired') {
    print(`Deleted ${count(deleted, 'file')} in ${relative(cwd, folder)}/ with data read ${count(days, 'day')} ago or more.`);
  }
}

function holdsRealCreators(resultsFile: string): boolean {
  try {
    return resultsFile.endsWith('.jsonl') && !readSearch(resultsFile).mock;
  } catch {
    // reports says what is wrong with the file.
    return false;
  }
}

/** The folder in output/example/ that holds the reports the example buys. */
const EXAMPLE_REPORTS = 'reports';

/** Why `path` cannot take the example's files, or undefined when it is a folder or is not there. Links are refused. */
function notAFolder(path: string, cwd: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isDirectory()) {
    return undefined;
  }
  const shown = relative(cwd, path);
  const what = stat.isSymbolicLink() ? 'a link' : 'not a folder';
  return `${shown} is ${what}, and find-example writes its files in a folder of that name. It does not write through a link, so files outside the project are never changed. Move ${shown} away, then run find-example again.`;
}

/** Check every folder before locking and again before publishing. */
function checkExampleFolder(cwd: string): void {
  const folder = join(cwd, EXAMPLE_FOLDER);
  const problem = notAFolder(join(cwd, OUTPUT), cwd) ?? notAFolder(folder, cwd) ?? notAFolder(join(folder, EXAMPLE_REPORTS), cwd);
  if (problem !== undefined) {
    throw new UsageError(problem);
  }
}

/**
 * Copies each file the example wrote in `from` to the same name in `to`, and nothing else. Each copy is written beside
 * its target under a new name and then renamed onto it, so a link at the target is replaced, not written through. A
 * folder at a target stops the copy before any file is written. Every other file and folder in `to` is left alone.
 */
function publishExample(from: string, to: string, cwd: string): void {
  const files = readdirSync(from, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(from, join(entry.parentPath, entry.name)));
  checkExampleFolder(cwd);
  const blocked = files.find((file) => lstatSync(join(to, file), { throwIfNoEntry: false })?.isDirectory() === true);
  if (blocked !== undefined) {
    const shown = relative(cwd, join(to, blocked));
    throw new UsageError(`${shown} is a folder, and find-example writes a file of that name. Move ${shown} away, then run find-example again.`);
  }
  for (const file of files) {
    const target = join(to, file);
    mkdirSync(dirname(target), { recursive: true });
    const staged = `${target}.${randomUUID()}.tmp`;
    copyFileSync(join(from, file), staged, constants.COPYFILE_EXCL);
    try {
      renameSync(staged, target);
    } finally {
      rmSync(staged, { force: true });
    }
  }
}

function exampleLock(cwd: string): Lock {
  const path = join(cwd, EXAMPLE_FOLDER, 'run.lock');
  const lock = lockOrRefuse(path, relative(cwd, path));
  if ('heldBy' in lock) {
    throw new BusyLockError(heldMessage(lock, cwd));
  }
  return lock;
}

/** Checks the arguments and the environment. Without a source of answers or a platform, nothing else can be checked. */
async function startCommand(args: Args, env: NodeJS.ProcessEnv, example: boolean, cwd: string, now: Date, print: Print): Promise<number> {
  const { input, problems, showUsage, mock } = parseInput(args, env, example);
  // A mock run that does not start says once that it cost nothing, whether the arguments or a later check refused it.
  const footer = mock ? `\n${MOCK_REFUSED}` : '';
  if (input === undefined) {
    if (args.command === 'reports') {
      const { resultsFile, count } = readReportsPositionals(args.values, []);
      if (resultsFile) {
        readResultsFile({ resultsFile, count }, cwd, problems);
      }
    }
    const message = problemsMessage(problems);
    throw new UsageError(`${message}${showUsage ? `\n\n${USAGE}` : ''}${footer}`);
  }
  try {
    return await runCommand(input, args, problems, cwd, now, print);
  } catch (error) {
    throw error instanceof UsageError ? new UsageError(`${error.message}${footer}`) : error;
  }
}

/** The client and the reads for the source of answers: the API with a token, else the invented creators. */
function openSession(input: SendingInput, args: Args, cwd: string, now: Date, print: Print): Session {
  const { source, example } = input;
  // The locations lookup is free, so it needs no budget.
  const budget = input.command === 'locations' ? 0 : input.budget;
  // find-example shows each API call as it is answered; the other commands print the results only.
  const onCall = example ? (request: ModashRequest, cost: number) => print(callLine(request, cost)) : undefined;
  const stop = new AbortController();
  // Mock mode changes only where the answers come from. Everything after the transport is the same code.
  const transport = source.kind === 'mock' ? mockTransport(source.fixtures) : liveTransport(source.apiToken);
  const client = new ModashClient(transport, { spacingMs: source.kind === 'mock' ? 0 : undefined, budget, onCall, stop: stop.signal });
  return { input, retry: rerunCommand(input, args), client, reads: modashReads(client), stop, balance: { before: undefined }, cwd, now, print };
}

/** Throws the problems found so far, before anything is paid for. */
const throwProblems = (problems: string[]): void => {
  if (problems.length > 0) {
    throw new UsageError(problemsMessage(problems));
  }
};

async function runCommand(input: Input, args: Args, problems: string[], cwd: string, now: Date, print: Print): Promise<number> {
  if (input.command !== 'reports') {
    throwProblems(problems);
  }
  if (input.command === 'estimate') {
    print(estimateLines(input));
    return 0;
  }
  const { source, example } = input;
  if (!example && source.kind === 'mock') {
    print(source.byDefault ? NO_TOKEN_NOTE : `Mock mode: ${MOCK_NOTE}`);
  }
  if (input.command === 'find' || input.command === 'coverage') {
    checkDestination(input, cwd);
  }
  const session = openSession(input, args, cwd, now, print);
  const suggestions: string[] = [];
  const lookedUp = input.command === 'find' ? input.brief.locations.length > 0 : input.command === 'coverage' && input.market.location !== undefined;
  try {
    switch (input.command) {
      case 'locations':
        return await runLocations(session, input);
      case 'coverage': {
        const market = await resolveMarket(input, session.reads, problems, suggestions);
        checkLocations(problems, suggestions, input.platform, source.kind === 'mock');
        // Two counts of one market would both pay for the same searches, so each market has its own lock.
        const countFile = countFileFor(outputRoot(input, cwd), market);
        return await whileLocked(session, countLockOf(countFile), () => runCoverage(session, input, market, countFile));
      }
      case 'find': {
        const brief = await resolveBrief(input, session.reads, problems, suggestions);
        checkLocations(problems, suggestions, brief.platform, source.kind === 'mock');
        const root = outputRoot(input, cwd);
        return await whileLocked(session, join(root, 'run.lock'), () => runFind(session, input, root, brief));
      }
      case 'reports': {
        // Checked before the lock too, so a wrong file name is refused without making a folder for the lock.
        checkedResultsFile(input, cwd, problems);
        const lock = join(dirname(resolve(cwd, input.resultsFile)), 'run.lock');
        // Read again under the lock: a find that ended since the first check may have read more pages, and this run
        // must not write the older progress over them.
        return await whileLocked(session, lock, async () => {
          const target = checkedResultsFile(input, cwd, []);
          earlierSearch(target.path, target.shown, target.search.brief, target.search.mock);
          return runReports(session, input, target);
        });
      }
    }
  } catch (error) {
    if (error instanceof UsageError && !(error instanceof BusyLockError) && lookedUp && input.source.kind === 'live') {
      print(error.message);
      print('Only the free location lookup ran. Credits this run: 0.');
      return 1;
    }
    if (isKnown(error)) {
      return stopped(session, error, RERUN_LOOKUP);
    }
    throw error;
  }
}

/** Where a run writes: `output/` with a token, `output/mock/` in mock mode, and `output/example/` for find-example. */
const outputRoot = ({ source, example }: SendingInput, cwd: string): string => join(cwd, OUTPUT, ...(example ? ['example'] : source.kind === 'mock' ? ['mock'] : []));

// Read only. The actual lock is taken after location resolution and still checks for a competing writer.
function checkDestination(input: FindInput | CoverageInput, cwd: string): void {
  const root = outputRoot(input, cwd);
  const lock = join(root, 'run.lock');
  try {
    let parent = root;
    while (lstatSync(parent, { throwIfNoEntry: false }) === undefined && parent !== dirname(parent)) {
      parent = dirname(parent);
    }
    if (!statSync(parent).isDirectory()) {
      throw new Error(`${relative(cwd, parent)} is not a folder.`);
    }
    accessSync(parent, constants.W_OK | constants.X_OK);
  } catch (error) {
    throw notWritable(relative(cwd, lock), error);
  }
  if (input.command === 'find') {
    const held = blockingLock(lock);
    if (held) {
      throw new UsageError(heldMessage(held, cwd));
    }
  }
}

/** What the run spent with a token, or in mock mode what the same run costs with one. */
const spentLine = ({ input, client }: Session): string => (input.source.kind === 'mock' ? `Mock mode: ${MOCK_END} ${liveCostLine(client)}` : creditsLine(client));

function printPlan({ input, print }: Session, plan: string): void {
  print(input.source.kind === 'live' ? `Live mode. ${plan}` : plan);
}

function printRetry({ input, print, retry, client, savedSearch }: Session): void {
  if (input.example) {
    return;
  }
  if (input.source.kind === 'mock') {
    print('The command below stays in mock mode and spends nothing.');
  } else if (input.command !== 'locations') {
    const progress = savedSearch?.progress ?? NO_PROGRESS;
    const remaining = input.command === 'find' && !progress.ended ? Math.max(0, input.pages - progress.nextPage) : 0;
    const full = input.command === 'find' ? round2(remaining * SEARCH_PAGE_HOLD) : input.command === 'reports' ? input.count * REPORT_COST : 2 * SEARCH_PAGE_HOLD;
    const limit = Math.min(input.budget, full);
    const warning = client.unconfirmed > 0 ? ' Check any unconfirmed charge before continuing.' : '';
    print(`A new run with a token can spend at most ${limit} ${limit === 1 ? 'credit' : 'credits'}.${warning}`);
  }
  print(retry);
}

/** Name saved work before the next step. End with the actual cost or the mock estimate. */
function partialSummary(session: Session, interrupted: boolean, saved: string | undefined, next: string | undefined, retry = false): void {
  const summary = compact([interrupted ? 'Stopped by Ctrl-C.' : undefined, saved, next]).join(' ');
  printIfAny(session.print, summary);
  if (next !== undefined || retry) {
    printRetry(session);
  }
  session.print(spentLine(session));
}

async function stopped(session: Session, error: KnownError, rerun: string | undefined, saved?: string): Promise<number> {
  const { print, stop } = session;
  print(`Stopped: ${error.message}`);
  const { code, next } = exitOf({ stoppedBy: error, interrupted: stop.signal.aborted }, rerun);
  partialSummary(session, code === 130, saved, next, error instanceof CreditBudgetExceededError);
  return finishBalance(session, code);
}

async function runLocations({ reads, print }: Session, { platform, text, source }: LocationsInput): Promise<number> {
  const { locations: found, cutOff, unreadable } = await reads.findLocations(platform, text);
  for (const { id, title } of found) {
    print(`${String(id).padStart(10)}  ${title}`);
  }
  const more = cutOff ? ` Only the first ${number(LOCATIONS_LIMIT)} are listed: type more of the name to narrow it.` : '';
  const dropped = unreadable > 0 ? ` ${count(unreadable, 'entry', 'entries')} had no id or no title and ${unreadable === 1 ? 'is' : 'are'} not listed.` : '';
  const cost = source.kind === 'mock' ? ' This was mock mode: the list is invented, and so are its ids. A run with a token costs nothing for this: the lookup is free.' : ' The lookup is free.';
  print(
    found.length === 0
      ? `The ${platform} locations dictionary returned nothing for "${text}".${cost}`
      : `${count(found.length, 'location')} for "${text}". Give --location a title from this list, in full.${more}${dropped}${cost}`,
  );
  return 0;
}

/**
 * Two searches of one market: the creators with audience data, then every creator. The first total is kept in the
 * count file as soon as it is answered, so a count that stops before the second search pays only for that search on
 * a rerun. The file is deleted when the count is done, so the next count asks both totals afresh.
 */
async function runCoverage(session: Session, { platform, budget }: CoverageInput, market: Market, countFile: string): Promise<number> {
  const { reads, stop, cwd, print } = session;
  const shown = relative(cwd, countFile);
  print(`Market: ${describeMarket(market)}.`);
  const saved = earlierCount(countFile, market, shown);
  if (saved !== undefined) {
    print(
      `An earlier count of this market stopped after its first search, which found ${count(saved.withAudienceData, 'creator')} with audience data at ${saved.countedAt}. This run makes only the second search. To count both afresh, delete ${shown}.`,
    );
  }
  const searches = saved === undefined ? 2 : 1;
  printPlan(session,
    `This run makes ${count(searches, 'search', 'searches')} and reads ${searches === 1 ? 'its total' : 'their totals'} (up to ${SEARCH_PAGE_HOLD} credits each): at most ${credits(round2(searches * SEARCH_PAGE_HOLD))}. Its budget is ${credits(budget)}.`,
  );
  if (saved === undefined) {
    countWritableOrRefuse(countFile, cwd);
  }
  let unsaved: number | undefined;
  const save = (withAudienceData: number) => {
    try {
      writeCount(countFile, { market: marketKey(market), withAudienceData, countedAt: new Date().toISOString() });
    } catch (error) {
      unsaved = withAudienceData;
      throw new StoreWriteError(shown, error);
    }
  };
  const rerun = () => {
    if (unsaved !== undefined) {
      // A rerun would pay for the first search again and fail on the same write, so it is not the next step.
      return `The first search found ${count(unsaved, 'creator')} with audience data, but the tool could not save that total, so a rerun pays for the first search again. Fix what keeps the tool from writing ${shown} first, then use the command below.`;
    }
    return existsSync(countFile) ? RERUN_SECOND_SEARCH : RERUN_COUNT;
  };
  const savedTotal = () => existsSync(countFile) ? `The first total is in ${shown}.` : undefined;
  let counted;
  try {
    counted = await untilInterrupted(stop, async (shouldStop) => {
      await readBalanceBefore(session);
      return shouldStop() ? undefined : countCoverage(reads, market, { saved: saved?.withAudienceData, save, shouldStop });
    }, {
      onFirst: () => print('\nStopping after the call in progress. Press Ctrl-C again to stop now.'),
      onSecond: () => partialSummary(session, true, savedTotal(), rerun()),
    });
  } catch (error) {
    if (!isKnown(error)) {
      throw error;
    }
    return stopped(session, error, rerun(), savedTotal());
  }
  const { value: coverage, pressed } = counted;
  const inconsistent = coverage !== undefined && coverage.withAudienceData > coverage.all;
  const { code } = exitOf({ interrupted: pressed, itemsLeft: inconsistent }, undefined);
  if (coverage === undefined) {
    partialSummary(session, true, savedTotal(), rerun());
  } else {
    forgetCount(countFile, shown, print);
    print(coverageLines(coverage, platform));
    if (inconsistent) {
      printRetry(session);
    }
    // When Ctrl-C came during the last call, the count is whole. The exit code still says the run was interrupted.
    print(code === 130 ? `Stopped by Ctrl-C. ${spentLine(session)}` : doneLine(session, undefined));
  }
  return finishBalance(session, code);
}

/** A count file that cannot be saved stops the run before the first search, which it would otherwise pay for on every rerun. */
function countWritableOrRefuse(countFile: string, cwd: string): void {
  try {
    checkCountWritable(countFile);
  } catch (error) {
    const tmp = relative(cwd, countTmpOf(countFile));
    const why =
      systemCode(error) === 'EEXIST'
        ? `${tmp} is already there. The tool writes the count to a new file of that name and does not write over a file, a folder or a link it did not make`
        : `the tool cannot save the count to ${tmp}: ${reason(error)}`;
    throw new UsageError(
      `The run did not start: ${why}. Nothing was spent. A count saves its first total there before its second search, so that a rerun does not pay for the first search again. Make ${dirname(tmp)}/ writable and move ${tmp} away, then run the same command again.`,
    );
  }
}

/** The first total an earlier count stopped after. A count file the tool cannot read stops the run before anything is sent. */
function earlierCount(countFile: string, market: Market, shown: string): StoredCount | undefined {
  try {
    return readCount(countFile, market);
  } catch (error) {
    throw new UsageError(`${reason(error)}. Delete ${shown} to count the market from its first search.`);
  }
}

/** A done count deletes its file. One that cannot be deleted would be read as the first total of the next count. */
function forgetCount(countFile: string, shown: string, print: Print): void {
  try {
    clearCount(countFile);
  } catch (error) {
    print(`Warning: could not delete ${shown}: ${reason(error)}. Delete it by hand, or the next count of this market keeps its first total.`);
  }
}

const RERUN_LOOKUP = 'The lookup is free. Use the command below to retry it.';

/** Keep generated commands separate from user and API text in the problem list. */
function checkLocations(problems: string[], suggestions: string[], platform: string, mock: boolean): void {
  if (problems.length === 0) {
    return;
  }
  const commands = suggestions.slice(0, 20).map((text) => {
    const literal = text.replace(/[\x00-\x1f\x7f]/g, ' ').replaceAll("'", "'\\''");
    return `npm run locations -- ${platform}${mock ? ' --mock' : ''} -- '${literal}'`;
  });
  throw new UsageError([problemsMessage(problems), ...commands].join('\n'));
}

async function resolveBrief({ brief }: FindInput, reads: ModashReads, problems: string[], suggestions: string[]): Promise<ResolvedBrief> {
  return { ...brief, locations: await resolveLocations(reads, brief.platform, brief.locations, problems, '--location', suggestions) };
}

async function resolveMarket({ platform, market }: CoverageInput, reads: ModashReads, problems: string[], suggestions: string[]): Promise<Market> {
  const asked = market.location === undefined ? [] : [{ title: market.location, share: 0 }];
  const [where] = await resolveLocations(reads, platform, asked, problems, '--creator-location', suggestions);
  return { platform, followers: market.followers, location: where && { id: where.id, title: where.title } };
}

/** Reads the balance before the first paid call. The call is free, and the example prints it as a live run sends it. */
async function readBalanceBefore({ client, balance }: Session): Promise<void> {
  balance.before = await client.accountCredits('before');
}

/** After a paid call with no clear answer, reads the balance again and prints what the run used. */
async function finishBalance(session: Session, code: number): Promise<number> {
  const { input, client, balance, print, stop } = session;
  if (input.source.kind !== 'live' || client.unconfirmed <= 0) {
    return code;
  }
  if (balance.before === undefined || stop.signal.aborted) {
    print(balanceLine(balance.before, undefined));
    return code;
  }
  const { value: after, pressed } = await untilInterrupted(stop, () => client.accountCredits(), {
    onFirst: () => print('Stopped by Ctrl-C. Finishing the balance check. Press Ctrl-C again to stop now.'),
    onSecond: () => print(`Stopped by Ctrl-C. ${spentLine(session)}`),
  });
  print(balanceLine(balance.before, after));
  return pressed ? 130 : code;
}

/**
 * Runs `work` while this run holds the lock file at `path`, so two runs never write the same files or pay for the same
 * call at once.
 */
async function whileLocked({ input, cwd, print }: { input: { example: boolean }; cwd: string; print: Print }, path: string, work: () => Promise<number>): Promise<number> {
  if (input.example) {
    return work();
  }
  const shown = relative(cwd, path);
  const lock = lockOrRefuse(path, shown);
  if ('heldBy' in lock) {
    throw new BusyLockError(heldMessage(lock, cwd));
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

class BusyLockError extends UsageError {}

function heldMessage({ heldBy, file, running }: Held, cwd: string): string {
  const shown = relative(cwd, file);
  if (!running && heldBy !== undefined) {
    return `Process ${heldBy.pid}, started ${heldBy.startedAt}, stopped while it was taking over a lock, and left ${shown}. While that file is there, no run starts. It is not running, so delete ${shown} and run the same command again.`;
  }
  const who = heldBy === undefined ? 'Another run may be using the output files' : `Another run (process ${heldBy.pid}, started ${heldBy.startedAt}) is using the output files`;
  return `${who}: ${shown} is there. Wait for it to end. If no run is going, delete ${shown} and run the same command again.`;
}

/** A folder the lock file cannot be written to stops the run before it pays for anything. */
function lockOrRefuse(path: string, shown: string): ReturnType<typeof takeLock> {
  try {
    return takeLock(path, new Date());
  } catch (error) {
    throw notWritable(shown, error);
  }
}

const notWritable = (shown: string, error: unknown): UsageError =>
  new UsageError(`The run did not start: the tool cannot write its results to ${dirname(shown)}/. Nothing was spent. ${reason(error)}`);

async function runFind(session: Session, { source, pages, budget }: FindInput, root: string, brief: ResolvedBrief): Promise<number> {
  const { reads, stop, cwd, now, print } = session;
  print(`Search: ${describeBrief(brief)}.`);
  const resultsFile = resultsFileFor(root, brief);
  const shown = relative(cwd, resultsFile);
  let legacyLocations = false;
  let legacyMode = false;
  if (existsSync(resultsFile)) {
    try {
      const metadata = earlierSearch(resultsFile, shown, brief, source.kind === 'mock', true);
      const expected = { ...metadata, mock: source.kind === 'mock' };
      let mismatch = false;
      readRows(resultsFile, { keyOf: creatorKey, rowIn: (value) => {
        const row = creatorIn(value);
        if (row && row.locationIds === undefined) {
          legacyLocations = true;
        }
        if (row && row.mock === undefined) {
          legacyMode = true;
        }
        if (row && !belongsToSearch(row, brief, expected)) {
          mismatch = true;
        }
        return row;
      } });
      if (mismatch) {
        throw new UsageError(`${shown} contains results from a different search with different filters or location IDs. Restore the matching results and search files together.`);
      }
    } catch (error) {
      throw error instanceof UsageError ? error : notWritable(shown, error);
    }
  }
  const left = earlierSearch(resultsFile, shown, brief, source.kind === 'mock');
  if (left && (!isEqual(left.brief, brief) || left.mock !== (source.kind === 'mock'))) {
    throw new UsageError(`The saved search for ${shown} has different filters or location IDs. Move the results and search files together before starting a new search.`);
  }
  const earlier = left && finishEarlierSave(resultsFile, shown, left, print);
  const progress = earlier?.progress ?? NO_PROGRESS;
  session.savedSearch = { path: relative(cwd, searchFileOf(resultsFile)), progress };
  const nothingLeft = nothingLeftLine(progress, pages, shown, relative(cwd, searchFileOf(resultsFile)));
  if (nothingLeft !== undefined) {
    print(nothingLeft);
    if (existsSync(resultsFile)) {
      reportsNext(session, resultsFile, readRows(resultsFile, CREATOR_ROWS), budget).forEach((line) => print(line));
    } else {
      print('No creators were saved for this search.');
    }
    print(doneLine(session, existsSync(resultsFile) ? shown : undefined));
    return 0;
  }
  if (progress.nextPage > 0) {
    print(`An earlier run read ${count(progress.nextPage, 'page')} of this search, so this run reads on from page ${progress.nextPage + 1}.`);
  }
  printPlan(session, findPlanLine(pages - progress.nextPage, budget));

  let saves = earlier?.saves ?? 0;
  const requireMode = !legacyMode && (earlier === undefined || earlier.modeRequired === true);
  const requireIds = brief.locations.length > 0 && !legacyLocations && (earlier === undefined || earlier.locationIdsRequired === true);
  const search = (next: SearchProgress, pending?: Creator[]): StoredSearch => {
    saves += 1;
    return { mock: source.kind === 'mock', brief, progress: next, pending, saves, ...(requireMode ? { modeRequired: true } : {}), ...(requireIds ? { locationIdsRequired: true } : {}) };
  };
  const store = writableStore(resultsFile, shown, () => writeSearch(resultsFile, search(progress)));
  const saveProgress = (next: SearchProgress, pending: Creator[]) => {
    const toSave = search(next, pending.length > 0 ? pending : undefined);
    try {
      writeSearch(resultsFile, toSave);
      session.savedSearch = { path: relative(cwd, searchFileOf(resultsFile)), progress: next };
    } catch (error) {
      const backup = recovered(resultsFile, toSave);
      if (backup) {
        session.savedSearch = { path: relative(cwd, backup), progress: next };
      }
      throw new StoreWriteError(searchFileOf(resultsFile), error, backup);
    }
  };
  print(`Results go to ${shown}.`);

  const { value: outcome, pressed } = await untilInterrupted(
    stop,
    async (shouldStop) => {
      await readBalanceBefore(session);
      return searchCreators({ now, mock: source.kind === 'mock', brief, pages, reads, store, progress, saveProgress, shouldStop, onPage: (page) => printIfAny(print, pageLines(page, brief)) });
    },
    {
      onFirst: () => print('\nStopping after the call in progress. Press Ctrl-C again to stop now.'),
      onSecond: () => partialSummary(session, true, savedResults(session, resultsFile), RERUN_FIND),
    },
  );

  tidyResults(store, print);
  printIfAny(print, searchSummary(outcome));
  const end = { ...outcome, interrupted: outcome.interrupted === true || pressed };
  const savedTo = outcome.stoppedBy instanceof StoreWriteError ? outcome.stoppedBy.savedTo : undefined;
  const rerun =
    outcome.pageUnsaved === true
      ? rerunAfter(PAGE_UNSAVED, shown)
      : savedTo === undefined
        ? RERUN_FIND
        : rerunAfter(`How far the run got is saved in ${relative(cwd, savedTo)}, so a rerun pays for no page twice.`, shown);
  return endRun(session, resultsFile, end, rerun, reportsNext(session, resultsFile, store.all(), budget));
}

/** Saves to the recovery file what the search file did not take. Gives that file, or undefined when it failed too. */
function recovered(resultsFile: string, search: StoredSearch): string | undefined {
  try {
    writeRecovery(resultsFile, search);
    return recoveryFileOf(resultsFile);
  } catch {
    return undefined;
  }
}

function reportsNext({ input, cwd, print }: Session, path: string, rows: Creator[], budget: number): string[] {
  const [first] = sortBy(rows, 'rank');
  if (input.example || !first || first.reportRefused) {
    return [];
  }
  const cache = reportCache(join(dirname(path), 'reports'), print, true);
  const kept = hasReport(first) ? undefined : cache.get(first.platform, first.userId);
  if ((hasReport(first) && !first.report) || (kept && !kept.audience)) {
    return [];
  }
  const cost = first.report || kept ? 0 : REPORT_COST;
  if (cost > budget) {
    return [
      `One report costs ${credits(cost)}, above this run's budget. Check the estimate for free.`,
      `npm run estimate -- --reports 1 --max-credits ${budget}`,
    ];
  }
  const mock = input.source.kind === 'mock' ? ' --mock' : '';
  const label = cost === 0 ? 'Show the saved report for free.' : `Get the top creator's report for at most ${credits(cost)}.`;
  // Very large numbers print in exponent notation, which the CLI rejects. One purchase needs only its exact cost.
  const limit = cost === 0 || budget > Number.MAX_SAFE_INTEGER ? cost : budget;
  return [label, `npm run reports -- "${relative(cwd, path)}" 1${mock} --max-credits ${limit}`];
}

/**
 * Finishes what an earlier run could not save, before this run sends anything. The creators it paid for and saved only
 * beside the results file go into it, so no call buys them again. One already there gets the newer search values and
 * keeps its rank and its report. A recovery file is written back to the search file, then deleted.
 */
function finishEarlierSave(resultsFile: string, shown: string, { pending = [], ...search }: StoredSearch, print: Print): StoredSearch {
  if (pending.length === 0 && !existsSync(recoveryFileOf(resultsFile))) {
    return search;
  }
  const settled = { ...search, saves: search.saves + 1 };
  const store = writableStore(resultsFile, shown, () => {});
  const changed = pending
    .map((creator) => {
      const row = store.get(creatorKey(creator));
      return row === undefined ? creator : updatedRow(row, creator);
    })
    .filter((creator) => !isEqual(creator, store.get(creatorKey(creator))));
  try {
    store.put(changed);
    store.tidy();
    writeSearch(resultsFile, settled);
    clearRecovery(resultsFile);
  } catch (error) {
    throw notWritable(shown, error);
  }
  if (changed.length > 0) {
    print(`An earlier run paid for ${count(changed.length, 'creator')} that it could not write to ${shown}. This run wrote them there from the saved page, at no cost.`);
  }
  return settled;
}

/** The search an earlier run left. A search file the tool cannot read stops the run before anything is sent. */
function earlierSearch(resultsFile: string, shown: string, brief: ResolvedBrief, mock: boolean, preview = false): StoredSearch | undefined {
  try {
    if (preview) {
      return hasSearch(resultsFile) ? previewSearch(resultsFile) : undefined;
    }
    recoverSearch(resultsFile, brief, mock);
    return hasSearch(resultsFile) ? readSearch(resultsFile) : undefined;
  } catch (error) {
    // With a recovery file beside it, the reason already says which file to move and what that costs.
    const fix = existsSync(recoveryFileOf(resultsFile)) ? '' : ` Delete it and ${shown} to search again from the first page.`;
    throw new UsageError(`${reason(error)}.${fix}`);
  }
}

/** Why this run has no page to read, or undefined when it has one. */
function nothingLeftLine({ nextPage, ended }: SearchProgress, pages: number, shown: string, searchFile: string): string | undefined {
  if (ended || nextPage >= MAX_SEARCH_PAGES) {
    return `An earlier run read this search to the end of its results, so there is no page left to read and no new search is sent. To search again from the first page, delete ${shown} and ${searchFile}.`;
  }
  if (nextPage >= pages) {
    return `An earlier run read ${count(nextPage, 'page')} of this search, as many as --pages ${pages} asks for, so no new search is sent. Give --pages ${nextPage + 1} or more to read on.`;
  }
  return undefined;
}

/** A results file `reports` can buy reports for, checked before anything is sent. */
interface ResultsFile {
  path: string;
  shown: string;
  search: StoredSearch;
  top: Creator[];
}

/** The results file as it is now. Throws `problems` and what is wrong with the file, when there is anything. */
function checkedResultsFile(input: ReportsInput, cwd: string, problems: string[]): ResultsFile {
  const target = readResultsFile(input, cwd, problems);
  if (target === undefined || problems.length > 0) {
    throw new UsageError(problemsMessage(problems));
  }
  return target;
}

/** Checks the results file and its search, and adds what is wrong to `problems`. */
function readResultsFile({ resultsFile, count: asked, source }: Pick<ReportsInput, 'resultsFile' | 'count'> & Partial<Pick<ReportsInput, 'source'>>, cwd: string, problems: string[]): ResultsFile | undefined {
  const path = resolve(cwd, resultsFile);
  const shown = relative(cwd, path);
  const notThere = `${shown} is not there. Give the results file find wrote: find prints its name.`;
  if (existsSync(path) && !lstatSync(path).isFile()) {
    problems.push(`${shown} is not a regular file. Give the .jsonl results file find wrote.`);
    return undefined;
  }
  if (!path.endsWith('.jsonl')) {
    problems.push(`Give the .jsonl results file find wrote, got ${shown}.`);
    return undefined;
  }
  if (!existsSync(path) && !hasSearch(path)) {
    problems.push(notThere);
    return undefined;
  }
  let search;
  try {
    search = previewSearch(path);
  } catch (error) {
    problems.push(`${reason(error)}.`);
    return undefined;
  }
  // A find that could not write its first page leaves the creators beside the results file, and no results file.
  const { pending = [] } = search;
  if (!existsSync(path) && pending.length === 0) {
    problems.push(notThere);
    return undefined;
  }
  if (search.mock && source?.kind === 'live') {
    problems.push(`${shown} holds the invented creators of a mock run, and they have no reports to buy. Run find with a token first.`);
  }
  if (!search.mock && source?.kind === 'mock') {
    problems.push(`${shown} holds real creators, and this is mock mode. Set MODASH_API_TOKEN and leave out --mock to buy their reports.`);
  }
  const fixtures = search.mock ? (source?.kind === 'mock' ? source.fixtures : loadFixtures()) : undefined;
  const ids = fixtures && new Set(fixtures.creators.map(creatorKey));
  const check = (creator: Creator | undefined): Creator | undefined => {
    if (creator && !belongsToSearch(creator, search.brief, search)) {
      problems.push(`${shown} contains a creator from a different search. Restore the matching results and search files together.`);
      return undefined;
    }
    if (creator?.platform !== search.brief.platform || (ids && !ids.has(creatorKey(creator)))) {
      return undefined;
    }
    return creator;
  };
  const invalid = (line: number) => problems.push(`${shown} line ${line}: expected a creator from this ${search.mock ? 'mock ' : ''}search with a valid platform and userId.`);
  let rows: Creator[];
  try {
    rows = existsSync(path) ? readRows(path, { keyOf: creatorKey, rowIn: (value) => check(creatorIn(value)) }, invalid) : [];
  } catch (error) {
    problems.push(`Cannot read ${shown}. Check its permissions. ${reason(error)}`);
    return undefined;
  }
  const merged = new Map(rows.map((creator) => [creatorKey(creator), creator]));
  for (const creator of pending) {
    if (!check(creator)) {
      problems.push(`The saved page for ${shown} contains an unknown creator. Restore its search file.`);
      continue;
    }
    const key = creatorKey(creator);
    const previous = merged.get(key);
    merged.set(key, previous ? updatedRow(previous, creator) : creator);
  }
  const creators = sortBy([...merged.values()], 'rank');
  if (asked > creators.length) {
    problems.push(`${shown} holds ${count(creators.length, 'creator')}, so reports can buy at most ${number(creators.length)}, got ${asked}.`);
  }
  return { path, shown, search, top: creators.slice(0, asked) };
}

/** Older rows could assign one unqualified place to two filters. Recheck the raw report or mark those shares unknown. */
function recheckLegacyReport(creator: Creator, brief: ResolvedBrief, cache: ReportCache, fromCache: Creator[]): Creator {
  if (!creator.report || creator.locationIds || !brief.locations.some((place) => sharesPlaceName(brief.locations, place))) {
    return creator;
  }
  const raw = cache.get(creator.platform, creator.userId);
  if (raw?.audience) {
    const corrected = withReport(creator, brief, raw);
    fromCache.push(corrected);
    return corrected;
  }
  const report = {
    ...creator.report,
    locations: brief.locations.map((place, i) => ({
      title: place.title,
      share: sharesPlaceName(brief.locations, place) ? null : creator.report?.locations[i]?.share ?? null,
    })),
  };
  return { ...creator, report, review: reviewOf(brief, report) };
}

/** Include raw reports used to correct an older inline report, even though its results line needs no write. */
function checkCachedReports(rows: Creator[], brief: ResolvedBrief, cache: ReportCache): void {
  for (const row of rows) {
    const report = cache.get(row.platform, row.userId);
    if (!report || !isEqual(withReport(row, brief, report), row)) {
      throw new UsageError('The saved report changed. Run reports again.');
    }
  }
}

/** A complete selection can be read without looking at the token or the credit budget. */
async function showSavedReports(args: Args, cwd: string, print: Print): Promise<boolean> {
  if (args.problems.length > 0 || args.given.some((name) => !takesOption.reports(name))) {
    return false;
  }
  const problems: string[] = [];
  const { resultsFile, count: asked } = readReportsPositionals(args.values, problems);
  if (!resultsFile || problems.length > 0) {
    return false;
  }
  const target = readResultsFile({ resultsFile, count: asked }, cwd, problems);
  if (!target || problems.length > 0 || (args.options.mock && !target.search.mock)) {
    return false;
  }
  const { path, shown, search, top } = target;
  const cache = reportCache(join(dirname(path), 'reports'), print, true);
  const saved: Creator[] = [];
  const changed: Creator[] = [];
  const fromCache: Creator[] = [];
  for (const creator of top) {
    if (creator.reportRefused || hasReport(creator)) {
      saved.push(recheckLegacyReport(creator, search.brief, cache, fromCache));
      continue;
    }
    const report = cache.get(creator.platform, creator.userId);
    if (!report) {
      return false;
    }
    const row = withReport(creator, search.brief, report);
    changed.push(row);
    fromCache.push(row);
    saved.push(row);
  }
  const lock = join(dirname(path), 'run.lock');
  const repair = search.pending !== undefined || existsSync(recoveryFileOf(path)) || search.saves > readSearch(path).saves;
  const folder = realpathSync(dirname(path));
  const example = basename(folder) === 'example' && basename(dirname(folder)) === OUTPUT;
  const checkLock = () => {
    const held = blockingLock(lock);
    if (held) {
      throw new BusyLockError(heldMessage(held, cwd));
    }
  };
  let lockExample = example;
  if (example && !repair) {
    checkLock();
    try {
      accessSync(folder, constants.W_OK);
    } catch {
      // A read-only copy can still show a complete selection without creating a lock.
      lockExample = false;
    }
  }
  const show = async () => {
    if (repair || example || cache.staged) {
      // Validate the entire selection under the lock before publishing any recovered page or report.
      const current = readResultsFile({ resultsFile, count: asked }, cwd, problems);
      if (problems.length || !isEqual(target, current)) {
        throw new UsageError('The results changed. Run reports again to read the current file.');
      }
      checkCachedReports(fromCache, search.brief, cache);
    }
    if (repair) {
      earlierSearch(path, shown, search.brief, search.mock);
    }
    if (cache.staged) {
      const writable = reportCache(join(dirname(path), 'reports'), print);
      try {
        checkCachedReports(fromCache, search.brief, writable);
      } catch (error) {
        throw new UsageError(`Cannot recover a saved report. ${reason(error)}`);
      }
    }
    if (example && !repair && !lockExample) {
      checkLock();
    }
    if (repair) {
      finishEarlierSave(path, shown, search, print);
      const store = writableStore(path, shown, () => {});
      try {
        store.put(changed);
        store.tidy();
      } catch (error) {
        throw notWritable(shown, error);
      }
    }
    print(search.mock ? `Mock mode: ${MOCK_NOTE}` : 'Reading saved reports. Nothing is sent.');
    print(`Search: ${describeBrief(search.brief)}.`);
    print(`Reports for the top ${count(asked, 'creator')} in ${shown}. No purchases are needed.`);
    const kept = saved.filter(hasReport);
    for (const row of kept) {
      print(reportLines(row, 'kept', search.brief));
    }
    const reportErrors = saved.flatMap((row) => row.reportError === null ? [] : [{ message: `@${row.username ?? row.userId}: ${row.reportError}`, askAgain: false }]);
    print(reportsSummary({ creators: saved, reportsBought: 0, reportsKept: kept.length, reportErrors }));
    print(`Results in ${shown}. ${search.mock ? `This was mock mode: ${MOCK_END} A run with a token costs 0 credits for this.` : 'Credits this run: 0.'}`);
    return 0;
  };
  if (repair || lockExample || cache.staged) {
    await whileLocked({ input: { example: false }, cwd, print }, lock, show);
  } else {
    await show();
  }
  return true;
}

async function runReports(session: Session, { count: asked, budget }: ReportsInput, { path, shown, search }: ResultsFile): Promise<number> {
  const { reads, stop, now, print } = session;
  const { brief } = search;
  print(`Search: ${describeBrief(brief)}.`);
  const cache = reportCache(join(dirname(path), 'reports'), print);
  const settled = finishEarlierSave(path, shown, search, print);
  const store = writableStore(path, shown, () => cache.ready());
  const preview = reportCache(join(dirname(path), 'reports'), print, true);
  const fromCache: Creator[] = [];
  const top = sortBy(store.all(), 'rank').slice(0, asked).map((creator) => recheckLegacyReport(creator, brief, preview, fromCache));
  const available = top.filter((creator) => !creator.reportRefused);
  let kept;
  try {
    if (preview.staged) {
      checkCachedReports(fromCache, brief, cache);
    }
    kept = available.filter((creator) => hasReport(creator) || cache.get(brief.platform, creator.userId) !== undefined).length;
  } catch (error) {
    throw new UsageError(`Cannot recover a saved report. ${reason(error)}`);
  }
  print(`Reports for the top ${count(top.length, 'creator')} in ${shown}.`);
  printPlan(session, reportsPlanLine(available.length - kept, kept, budget));

  const { value: outcome, pressed } = await untilInterrupted(
    stop,
    async (shouldStop) => {
      if (kept < available.length) {
        await readBalanceBefore(session);
      }
      return buyReports({ now, brief, creators: top, reads, store, cache, shouldStop, onReport: (creator, from) => print(reportLines(creator, from, brief)) });
    },
    {
      onFirst: () => print('\nStopping after the call in progress. Press Ctrl-C again to stop now.'),
      onSecond: () => partialSummary(session, true, savedResults(session, path), RERUN_REPORTS),
    },
  );

  if (outcome.pendingReport) {
    // A cached report by itself is a read-only result. Only a failed append needs a repair on the next run.
    recovered(path, { ...settled, saves: settled.saves + 1, pending: [outcome.pendingReport] });
  }
  tidyResults(store, print);
  printIfAny(print, reportsSummary(outcome));
  // A report that a rerun cannot get leaves nothing to do, so only one a rerun can get is an item left.
  const end = { ...outcome, interrupted: outcome.interrupted === true || pressed, itemsLeft: outcome.reportErrors.some((error) => error.askAgain) };
  return endRun(session, path, end, outcome.reportUnsaved === true ? rerunAfter(REPORT_UNSAVED, shown) : RERUN_REPORTS, []);
}

/** Prints how a find or reports run ended and gives its exit code. `done` holds the lines a run that is done prints first. */
async function endRun(session: Session, resultsFile: string, end: RunEnd, rerun: string, done: string[]): Promise<number> {
  const { print, cwd } = session;
  const { code, next } = exitOf(end, rerun);
  if (end.stoppedBy !== undefined) {
    print(stopReason(end));
  }
  if (code !== 0) {
    partialSummary(session, code === 130, savedResults(session, resultsFile, end.stoppedBy), next, end.stoppedBy instanceof CreditBudgetExceededError || (end.stoppedBy === undefined && end.itemsLeft));
  } else {
    done.forEach((line) => print(line));
    print(doneLine(session, existsSync(resultsFile) ? relative(cwd, resultsFile) : undefined));
  }
  return finishBalance(session, code);
}

/** The last line of a run that ended: where the results are, and what it spent. */
function doneLine({ input, client }: Session, shown: string | undefined): string {
  const where = shown === undefined ? '' : `Results in ${shown}. `;
  if (input.source.kind === 'live') {
    return `${where}${creditsLine(client)}`;
  }
  const why = input.source.byDefault ? ', because no token is set' : '';
  return `${where}This was mock mode${why}: ${MOCK_END} ${liveCostLine(client)}`;
}

function savedResults(session: Session, resultsFile: string, stoppedBy?: KnownError): string {
  const shown = relative(session.cwd, resultsFile);
  const saved = existsSync(resultsFile) && !(stoppedBy instanceof StoreWriteError && stoppedBy.path === resultsFile);
  if (saved) {
    return `Every result answered so far is in ${shown}.`;
  }
  if (stoppedBy instanceof StoreWriteError) {
    return `Not every answer could be written to ${shown}.`;
  }
  if (session.savedSearch && session.savedSearch.progress.nextPage > 0) {
    return `Progress through page ${session.savedSearch.progress.nextPage} is in ${session.savedSearch.path}.`;
  }
  return 'No results were saved.';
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

/**
 * Opens the results file, after `prepare` readies what else the run writes. A folder the tool cannot write to stops
 * the run before it pays for anything.
 */
function writableStore(resultsFile: string, shown: string, prepare: () => void): Store<Creator> {
  try {
    prepare();
    return openStore<Creator>(resultsFile, CREATOR_ROWS);
  } catch (error) {
    throw notWritable(shown, error);
  }
}
