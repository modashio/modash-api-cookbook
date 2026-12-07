# Command-line project playbook

How to build a command-line project in this repo. A reader runs it on their own Modash token, so each run can spend their money. The rules below come from the projects that already ship here: `match-creator-across-platforms` and `find-creator-accounts-by-email`. Read [AGENTS.md](../AGENTS.md) first. Where this file and AGENTS.md differ, AGENTS.md wins.

## 1. Design the commands before the code

- **One command does one thing.** A batch is a loop over the single case. When a flag changes what a run does, make it a command. For example, `sample <file> <n>` is a command, not a `--sample` flag on `lookup`.
- **Keep a flag only when it says where the data is or how much to spend.** `--column`, `--max-credits` and `--max-pages` are good flags. A flag that turns on a second behavior is a command in disguise.
- **Do not ask for what the tool can compute.** If the batch size follows from the budget left, compute it. Do not add `--batch-size`.
- **Do the table test.** Write every combination of commands, flags, env vars and token as rows of a table. When two rows behave differently for no reason the user can see, change the interface. Each row needs a clear result.
- **Use this order of commands, and follow it in the README:**
  1. `estimate`: arithmetic only, no request. It says what the input will cost.
  2. A small paid command, such as `sample`, when a full run is expensive.
  3. The full run.
  4. Offline commands that read stored results and send nothing, such as `find`.
  5. `<name>-example`: the whole flow on built-in demo data, with no token. Also wire it to `npm run dev`.

## 2. Check all input before the first request

Nothing is sent, written or charged until every check passes.

- **Check in two layers, cheapest first.**
  1. The source: there is either mock mode with its demo data, or a token.
  2. The command's input: flags, the input file and each row.
- **Fail once, with every problem.** Collect all problems and print them in one message. Each problem names its place, such as `creators.csv line 7` or `--max-pages`, and the action that fixes it. List at most 20 lines, then end with "Fix or remove these lines, then run the command again."
- **Block, do not skip.** If one row is bad, refuse the whole file. The user can fix the file before anything is spent. Do not skip bad rows and continue the run.
- **Normalize once, at the edge.** Trim, lowercase and parse a value where it enters. Later code trusts it. Delete each downstream guard that the edge check makes dead.
- **Carry the proof in the type.** After a check passes, give the value a type that shows it, such as a union whose live branch holds `token: string`. Do not add a non-null assertion or check the same thing again.
- **Refuse a bad secret, and never print it.** Trim the token. Refuse a token with a space or a line break inside. The message names the variable, never the value.
- **Refuse a budget that cannot finish one item.** If one item costs more than `--max-credits`, refuse at the start.

## 3. Modes

- **One switch per mode.** `--mock` turns on mock mode. With no token, mock mode is on by default, as AGENTS.md says. No other env var or flag can choose mock mode. An empty env var, or one that still reads `${VAR}`, counts as not set.
- **Mock mode is a transport.** The client, budget and retries are the same in both modes. Only the function that sends the HTTP request changes. There is no `if (mock)` below the transport.
- **Mock mode reads only the demo data.** Input that the demo data does not have is a usage error before the run, not a "not found" after a counted request.
- **Every mock run ends with the live cost.** For example: "A run with a token sends 7 requests." The `-example` command prints each call it would send, built from the same function that builds the real request.
- **A command that sends nothing does not look at the token.** An offline command reads the live results unless `--mock` is given.

## 4. The client: budget, retries, and paid calls

- **Keep the HTTP layer in its own module.** A reader can see each endpoint and its cost in one place.
- **Meter what the API bills.** Count credits for credit endpoints and requests for per-request endpoints. Every attempt counts, a retry too. Stop before the call that would go over the budget, not after.
- **Hold the cost before you send.** Release the hold only on an error status.
- **Never send again a paid call that got no answer.** A timeout or a dropped connection may still have run, and may have been billed. Mark the item and ask again only on a later run.
- **Retry only what is safe.** Retry 429 and 5xx with a growing wait. Send requests one at a time, with a pause between them.
- **Check the shape of each answer.** The schema declares only the fields the code reads and accepts unknown fields. The top-level list must exist and be a list. Only fields inside one item may be lenient. A body that is not JSON, or is not the expected shape, is an error with a code, never an empty result.
- **Check that the counts agree.** If an answer says `totalMatches: 3`, it must hold 3 matches. If the counts differ, stop with `unexpected_response`.

## 5. Errors and exit codes

- **Three kinds of error, decided by one function.**
  - A bug, such as missing mock data, stops the run.
  - An error after which every later call fails, such as a bad token or no credits, stops the run and says how to continue.
  - Any other error is recorded on its item, and the run goes on.
- **One meaning per exit code.**

  | Code | Meaning |
  | --- | --- |
  | 0 | Done. Nothing is left to do. |
  | 1 | Some items are not done. A rerun continues them. |
  | 2 | Bad input. Nothing was sent. Fix the input. |
  | 130 | Stopped by Ctrl-C. |

- **Each exit prints what happened and what to do next.** Print "Run the same command again" only when a rerun can help. For an item that cannot succeed, such as an account that does not exist, say to fix or remove that row.

## 6. State, reruns, and schedules

- **A rerun continues; it does not start again.** Save progress after each unit of paid work, such as one page. A run that stops halfway resumes from there.
- **Never pay twice for the same work.** If a unit cannot be saved halfway, start it only when the budget left covers all of it.
- **One record per item.** Pick a stable key, and merge new values into the stored record.
- **Lock a run that a scheduler can start.** Take a lock file for the whole run. Refuse a second run with exit 2, and say which file to delete if no run is going. Take over a lock whose process is no longer alive.
- **Offline commands open stored files read-only.**
- **Ctrl-C.** The first press finishes the unit in progress and saves. A second press stops at once.

## 7. Code that reads like the docs

- **Layers in their own words:** transport, client with budget and retries, domain reads, per-item state, steps.
- **When the README has a diagram, its boxes name real functions,** and step comments use the same numbers. A change to the flow changes the diagram in the same commit.
- **Write a comment only when the code cannot say it,** such as an API quirk or a cost trade-off.

## 8. Docs and public safety

- The README says what each command costs, with worked examples, and shows the exit codes.
- The README claims only what the public API reference says.
- Tell readers not to commit or share the output folder, because it holds data about real people.
- Demo data is clearly invented, such as `example_baker` and ids like `1000000001`.
- The committed sample output equals the `-example` command's output, and a test keeps them equal.

## 9. Before you open the pull request

- [ ] `npm run typecheck`, `npm test` and `npm run build` pass with no env vars set.
- [ ] `npm run <name>-example` works with no token and matches the README.
- [ ] The table test has no row without a clear result.
- [ ] A file with one bad row is refused, and nothing is sent.
- [ ] A budget too small for one item is refused at the start.
- [ ] Each exit code has one meaning, and each exit prints the next step.
- [ ] A run that is stopped halfway continues on a rerun, and pays for nothing twice.
- [ ] One live run with a real token, by the author, with the request or credit count in the PR body. Live output stays local.
