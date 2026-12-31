# Find creators by audience age, gender and country

Start with the audience you want to reach, such as "at least 60% women, at least 30% aged 18 to 34,
at least 25% in the United States". Get a ranked list of the Instagram, TikTok or YouTube creators
whose audience fits, using search in the [Modash Discovery API](https://docs.modash.io).

A small command-line tool. It turns each country into the id the API uses for that location, sends
one search with a minimum share for each filter, and ranks the results by one of those shares. A
second command buys a full report for the top of the list and compares it with what you asked for. It also counts how many creators in
your market have audience data. Audience data means aggregated and estimated audience insights: a
creator's audience by age, gender and country. Results and reports carry the date they were read, and
are deleted after a retention period.

The API is paid for in credits: a search result costs 0.01 credits and a report costs 1. What a
credit costs depends on your plan, on the [pricing page](https://www.modash.io/influencer-marketing-api/pricing).

## Run it on your own audience

You need Node.js 24 or later (check with `node --version`) and npm. Clone
[modashio/modash-api-cookbook](https://github.com/modashio/modash-api-cookbook), then from its root:

```bash
cd projects/find-creators-by-audience
npm install
```

You need a Modash account with Discovery API access, which is a separate product from the Modash
platform: see [Get access](../../README.md#get-access) in the repo's root README. Your token is at
[marketer.modash.io/developer](https://marketer.modash.io/developer).

```bash
cp .env.example .env                                # then uncomment MODASH_API_TOKEN in .env and set it
npm run estimate -- --pages 2 --reports 5              # sends nothing: what each command can cost
npm run locations -- instagram "united"                # free: the titles --location takes
npm run coverage -- instagram --creator-location "United States" --followers 10000-100000
npm run find -- instagram --location "United States=25" --gender female=60 --age 18-34=30 --pages 2
# Use the reports command printed by find. It quotes the saved path and keeps your budget.
```

Setting `MODASH_API_TOKEN` in your shell works too. With no token set, `locations`, `coverage`,
`find` and `reports` run in mock mode and say so on their first line: nothing is sent, and the answers
come from the invented creators. Their last line says so again. Mock mode changes only where the
answers come from: the results file, the kept reports, the lock and the rerun work as in a live run,
in `output/mock/`. Run `npm run help` or add `-- -h` or `-- --help` to any script for the same help.
For a mock search with a sample budget, even with a token set, run
`npm run find -- instagram --gender female=60 --mock --max-credits 2`. Every mock run ends by saying that nothing was spent and what the same run costs with a
token: also a run that stops early, on an error or on Ctrl-C, and a run whose answers an earlier run
already paid for. A call that got no clear answer is shown apart from the cost that is certain. A
mock run that cannot start or an example that cannot save its files ends with one line that says
nothing was sent or spent. This line comes after any usage help. A run with a token also checks
its input before its first paid call, so a run it refuses spends nothing either. A `locations` lookup is free in both modes.

`estimate` sends nothing and reads no token. It takes `--pages`, `--reports` and `--max-credits`, and
prints the most that `coverage`, `find` and `reports` can cost with them, and whether each fits the
budget.

`find` takes a platform (`instagram`, `tiktok` or `youtube`) and at least one of `--location`,
`--gender` and `--age`. A share is typed as a percentage: `60` means at least 60% of the audience.
A location is named by its title in the locations dictionary, the API's free list of places, each
with the id search takes. `npm run locations` prints the titles, and step 3 explains it.

| Option | What it does |
| --- | --- |
| `--location <title>=<share>` | The least audience share in a location, by its title in the locations dictionary, such as `"United States=25"`. Give it again for a second location: a creator then needs one of them, not both. |
| `--gender <female\|male>=<share>` | The least audience share of one gender, such as `female=60`. |
| `--age <group>=<share>` | The least audience share of one age group (`13-17`, `18-24`, `25-34`, `35-44`, `45-64`, `65+`), or of a range that starts and ends on those groups, such as `18-34=30`. A range cannot end on `65+`. |
| `--credibility <share>` | Instagram only. The least audience credibility, such as `75`. The API reference describes credibility as the inverse of fake followers: see step 6. |
| `--sort <location\|gender\|age>` | Ask for the largest shares first. See the [ranking limits](#ranking-limits). By default, `find` uses location if present, then gender, then age, regardless of flag order. With two locations, it uses the first for location ranking. |
| `--pages <n>` | Pages of 15 results to read for this search, 1 to 666, counted over every run of it. 1 by default. A rerun reads on from the page after the last one stored, up to this number. |
| `--max-credits <n>` | Most credits this run may spend. `MODASH_CREDIT_BUDGET` by default, or 10. Must be 0.15 or more. |
| `--mock` | Answer from the invented creators, with no token and no network. On by default when no token is set; pass it to keep a run with a token off the network. The only switch for mock mode: there is no environment variable for it. |

`coverage` takes a platform and at least one of its two options. It makes two searches. It keeps its
first total in a count file until the count is done, so a count that stopped after its first search
resumes: a rerun makes only the second search, and does not pay for the first again. See **Resume**
below.

| Option | What it does |
| --- | --- |
| `--creator-location <title>` | Where the creators are, by its title in the locations dictionary, such as `"United States"`. This is the creator's location, not the audience's. |
| `--followers <range>` | The creators' follower range, such as `10000-100000`, or a floor such as `10000+`. Whole thousands up to 5,000 and steps of 5,000 above. |
| `--max-credits <n>` | Most credits this run may spend. Must be 0.3 or more. |
| `--mock` | As for `find`. |

`reports` takes the results file that `find` wrote and a count. It compares reports for that many
creators, starting at rank 1, with the original search. Each new report costs 1 credit.
The count cannot exceed the number of creators in the file. The next step that `find` prints
uses one creator. If a purchase would exceed your budget, it offers a free estimate instead.
If every requested report or permanent refusal is saved, `reports` reads the saved results
without checking your token, budget or account balance. The free command uses `--max-credits 0`
so it cannot buy anything if the saved report disappears. A saved report can be displayed
from the reports folder without updating the results file. If an earlier run left a pending
page or a recovery file, the tool finishes that save under the lock.

| Option | What it does |
| --- | --- |
| `--max-credits <n>` | Most credits this run may spend. Must be 1 or more to buy a new report. |
| `--mock` | As for `find`. Use `--mock` for invented creators. A new report for a real creator needs a token. |

- **Checks first.** The tool checks local input before looking up locations or writing files. It lists up to 20 problems at a time. A bad results row stops the whole report run. Mock reports accept only creator IDs for that platform in the fixtures.
- **Budget.** Before each page, the tool sets aside 0.15 credits of your budget, the most a page can cost, and frees what the page did not cost when its answer comes back. Before each report it sets aside 1 credit. The run stops before any call that could take it over the budget, and says before the first paid call what it can cost at most.
- **Output folder.** The tool checks that it can write to its output folder before it pays for anything. If it cannot, the run does not start. A live run writes to `output/`, a mock run to `output/mock/`, and `find-example` to `output/example/`.
- **Example files.** `find-example` runs in a new temporary folder. It copies only the files it generated to `output/example/`, replacing files with those exact names. It leaves all other files and folders alone. It holds `output/example/run.lock` for the whole run. A second example or a `reports` run on its results exits with code 2 while the lock is held.
  The example refuses a link at `output/`, `output/example/` or `output/example/reports/`, and a folder where it needs to write a file. It replaces a link at an exact file name without writing through it. It prints the example only after it saves the files. If it cannot save them, it exits with code 2 and says what to fix.
- **Results** go to one file per search, such as `output/results-instagram-1a2b3c4d.jsonl`: JSONL, one JSON record per line, one line per creator, written as each page and each report is answered. The run prints the planned file name before the first paid call and the saved file name at the end. An empty search saves its progress without creating a results file. The name ends in a short hash of the search, so the same search finds its file again and two searches never mix. Beside it, `find` writes the search itself, such as `output/results-instagram-1a2b3c4d.search.json`, which `reports` reads to compare each report with what you asked for. It also holds how far the search was read, so a rerun of `find` reads on from there. Each page is saved there with that progress, in one step, until its creators are in the results file. If that file cannot be written after a paid call, the same record goes to a recovery file, such as `output/results-instagram-1a2b3c4d.recovery.json`. The next `find` or `reports` on that search carries on from it, writes it back to the `.search.json` file and deletes it before it sends anything.
- **Reports** are kept in a `reports/` folder beside the results file, one file per creator, with only the fields the tool reads. A search reuses a report on its results line or in the shared folder. To buy a fresh one, move the creator’s file out of `reports/` and start a search without that saved row. For the same search, move its results, search and recovery files together first. Running it again also pays for the search pages.
- **Plan and summary.** Before spending, the tool names the mode, budget and maximum cost. A partial run says what it saved, prints the next command when you can continue, then gives the cost. Mock runs end with the estimated live cost.
- **Resume.** After a budget stop, interruption or temporary failure, paste the command the tool prints. It includes the same filters and budget, and adds `--mock` even if you started without a token. Each new run has its own budget. Check any unconfirmed charge before you continue. A rerun of `find` reads on from the page after the last one it stored, and pays for no page twice. When the search was read to the end of its results, or as far as `--pages` asks, the rerun sends no new search. It still checks location titles for free and stops if their IDs have changed. Increase `--pages` to read on when there are more pages. A rerun of `reports` does not buy again the reports already bought. When a page was paid for but could not be written to the results file, the next `find` or `reports` on that search writes its creators there from the saved page, at no cost. A creator already in the file gets the newer search values and keeps its rank and its report. Ctrl-C lets the call in progress finish and records it, then stops and prints what the run spent. A call waiting to be sent again after a 429 (rate limit) or a server error is not sent again. Press Ctrl-C again, more than a second later, to stop at once: a second signal within one second counts as the same press, because `npm run` passes one Ctrl-C on twice.

  `coverage` writes the first total to a count file, such as `output/count-instagram-1a2b3c4d.json`, in one step as soon as its search is answered. When the count stops before the second search, on Ctrl-C or on a failed call, a rerun of the same command uses that total, makes only the second search and says when the first one was counted. The file is deleted when the count is done, so the next count of the market makes both searches again. The two totals then come from two moments: to count both afresh, delete the file before the rerun. A count file the tool cannot read stops the run before anything is sent, and names the file to delete. Before the first search, the tool also checks that it can write the count file, through a file beside it such as `output/count-instagram-1a2b3c4d.json.tmp`. If it cannot, for example because a file, folder or link of that name is in the way, the run does not start and names what to fix, so a rerun never pays for the first search again and again. If the total still cannot be saved after the first search, the run stops with exit 1, prints the total, and says to fix the folder before a rerun, because a rerun pays for that search again.
- **One run at a time.** `find` and `reports` hold `run.lock` in their output folder for the whole run, such as `output/run.lock`, so two runs never write the same results file or buy the same report. `coverage` holds a lock for its market beside the count file, such as `output/count-instagram-1a2b3c4d.lock`, so two counts of one market never pay for the same search, while a count of another market or a `find` can run beside it. Each lock file holds the run's process id and start time, and is removed when the run ends, also after an error or Ctrl-C. A competing writer stops and names the lock file. Reading reports already in the results file needs no lock outside the example folder. When the system can confirm a process started after the lock was written, the tool recognizes a reused process id. Without that evidence it leaves a live process’s lock alone. If the run named in the file is no longer alive, the next run takes the lock over and says so. Only one run can take a lock over: it first creates a takeover file beside the lock, such as `output/run.lock.takeover`, and removes it straight after. While it holds that file, it reads the lock again and removes it only when it still names a run that is no longer alive. A lock that is empty or that the tool cannot read is never removed: the run stops with exit 2 and names it. A run that finds a takeover file stops with exit 2 and names it, also when there is no lock beside it. When the run that created the takeover file is no longer alive, the message says so: delete that file, then run the same command again. `estimate` and `locations` write nothing and take no lock.
- **Exit code.**

  | Code | Meaning |
  | --- | --- |
  | 0 | The run finished, and a rerun has nothing more to do. Also when the API refused a report or a report had no audience: a rerun gets the same answer. |
  | 1 | A live location lookup failed or could not resolve a filter, the run stopped early, or a report can be retried. |
  | 2 | The tool rejected local input before sending a request or the mock example could not save its files. Fix the problem shown. |
  | 70 | A bug in the tool, not in your input or the API. The message gives the stack and where to report it. |
  | 130 | Stopped by Ctrl-C. |

  After an outage, Ctrl-C or a failed write, the tool prints the command to continue before the cost summary. When the progress went to the recovery file, it says so, and to fix the folder first. When the tool could not save that a page was read in either file, or could not save a report anywhere, it says that a rerun pays for it again and to fix the folder first. After a refused token, no credits or a plan without the endpoint, it says the same command carries on once that is fixed. After an answer the tool cannot read, the stop line gives the API's message. When the run reaches the budget, rerun with the same limit to continue from saved progress. When reports fail, the summary says to run again for the ones a rerun can get, and to leave the others out of the shortlist or check them by hand.
- **Errors.** Error responses carry a `code` field. The tool branches on it, as the [root README](../../README.md#branch-on-error-codes-not-messages) describes. `api_token_invalid`, `not_enough_credits`, `feature_not_available`, an HTTP 401 or 403, or an answer the tool cannot read stops the run with the API's message, because every later call would fail the same way. A search page that fails also stops the run, because the pages after it would be out of order. A report that fails is listed at the end, and the run goes on to the next creator. Three reports in a row with no answer, a 429 or a server error stop the run.

`npm test` runs the tests offline, with no token and no network.

## Try it with no token

`npm run find-example` needs no token and spends nothing. `npm run dev` runs the same example. It prints
what each command can cost, counts a market of invented creators (`fixtures/demo-creators.json`),
searches them by audience, then buys reports for the top two. The answers come in the shape the API
returns, and each `call` line shows an API call a live run makes and what it costs. Only
`find-example` prints these `call` lines; the other commands in mock mode print their results without
them. This is mock mode: the answers come from the invented creators and nothing is sent. In the
output, `hasAudienceData` is a search switch that step 2 explains, and credibility is an audience
figure that step 6 explains. To repeat the steps separately, copy the commands after each `$`.
They use `output/mock/`. The example keeps its own copy in `output/example/`. The transcript follows.

```
find-example: mock mode. The creators are invented, no token is read and nothing is sent.
The example saves its files in output/example/. Paste the commands below to repeat it in output/mock/ with a sample budget of 10 credits per step.
$ npm run estimate -- --pages 1 --reports 2 --max-credits 10
Nothing is sent: these are the most each command can cost. The budget is 10 credits.
  coverage                 2 searches                  at most 0.3 credits, fits the budget
  find --pages 1           1 page of 15 results        at most 0.15 credits, fits the budget
  reports <file> 2         2 reports                   at most 2 credits, fits the budget
A search page costs 0.01 credits a result, so a short last page costs less. A report bought by an earlier run is free.
With a budget of 10 credits, find can read up to 66 pages and reports can buy up to 10 reports.
$ npm run coverage -- instagram --creator-location "United States" --followers 10000-500000 --mock --max-credits 10
call  GET /v1/instagram/locations?query=United+States&limit=1000  (free)
Market: instagram, creators in United States, 10,000 to 500,000 followers.
This run makes 2 searches and reads their totals (up to 0.15 credits each): at most 0.3 credits. Its budget is 10 credits.
call  GET /v1/user/info  (free)
call  POST /v1/instagram/search {"page":0,"sort":{"field":"followers","direction":"desc"},"filter":{"influencer":{"location":[1001],"followers":{"min":10000,"max":500000},"hasAudienceData":true}}}  (0.05 credits)
call  POST /v1/instagram/search {"page":0,"sort":{"field":"followers","direction":"desc"},"filter":{"influencer":{"location":[1001],"followers":{"min":10000,"max":500000},"hasAudienceData":false}}}  (0.07 credits)
Creators with audience data:             5
All creators:                            7
Without audience data:                   2   (28.57% of all creators)
A search on instagram that leaves hasAudienceData out, as find does, returns only the 5 with audience data.
This was mock mode: the answers came from the invented creators, and nothing was spent. A run with a token costs 0.12 credits for this.
$ npm run find -- instagram --location "United States=25" --gender female=60 --age 18-34=30 --credibility 75 --mock --max-credits 10
call  GET /v1/instagram/locations?query=United+States&limit=1000  (free)
Search: instagram, audience at least 25% in United States, 60% female, 30% aged 18-34, 75% credibility; sorted by the share in United States.
This run reads up to 1 page of 15 results (0.15 credits a full page): at most 0.15 credits. Its budget is 10 credits.
Results go to output/example/results-instagram-d880abea.jsonl.
call  GET /v1/user/info  (free)
call  POST /v1/instagram/search {"page":0,"sort":{"field":"audienceGeo","value":1001,"direction":"desc"},"filter":{"audience":{"location":[{"id":1001,"weight":0.25}],"gender":{"id":"FEMALE","weight":0.6},"ageRange":{"min":"18","max":"34","weight":0.3},"credibility":0.75}}}  (0.03 credits)
The API counts 3 results for this search.
   1  @example_runner                300,000   United States 60%, female 70%, aged 18-34 65%, credibility 90%
   2  @example_baker                 100,000   United States 45%, female 60%, aged 18-34 50%, credibility 85%
   3  @example_chef                   40,000   United States 30%, female 65%, aged 18-34 40%, credibility 80%
Read 1 page: 3 creators.
Results in output/example/results-instagram-d880abea.jsonl. This was mock mode: the answers came from the invented creators, and nothing was spent. A run with a token costs 0.03 credits for this.
$ npm run reports -- "output/mock/results-instagram-d880abea.jsonl" 2 --mock --max-credits 10
Search: instagram, audience at least 25% in United States, 60% female, 30% aged 18-34, 75% credibility; sorted by the share in United States.
Reports for the top 2 creators in output/example/results-instagram-d880abea.jsonl.
This run buys up to 2 reports (1 credit each): at most 2 credits. Its budget is 10 credits.
call  GET /v1/user/info  (free)
call  GET /v1/instagram/profile/1000000001/report  (1 credit)
report @example_runner
    United States 60%, female 70%, aged 18-34 65%, credibility 90%
call  GET /v1/instagram/profile/1000000002/report  (1 credit)
report @example_baker
    United States 45%, female 55%, aged 18-34 50%, credibility 85%
    check by hand: the report puts the female share at 55%, under the 60% asked
Reports: 2 bought. 1 creator to check by hand.
Results in output/example/results-instagram-d880abea.jsonl. This was mock mode: the answers came from the invented creators, and nothing was spent. A run with a token costs 2 credits for this.
```

The invented creators are built to show every case, and the location ids are invented too. The same
output is saved in `sample-output/find-example.txt`, with the results file beside it as
`sample-output/results.jsonl` (the run itself writes `output/example/results-instagram-d880abea.jsonl`),
so you can read it without installing anything.

No API access yet? [Request an intro to the Modash API](https://www.modash.io/influencer-marketing-api?utm_source=github&utm_campaign=api_cookbook).

## Keep the output private, and for a set time

`output/` holds real creators' accounts, which are personal data, next to the audience figures for
each, and a live run prints the same in the terminal. `output/` is gitignored. Do not commit, share
or screen-record `output/` or the terminal output of a live run.

Each record has `capturedAt`, the date of the oldest data in it. The tool deletes results and reports
that are `OUTPUT_RETENTION_DAYS` old: 30 days by default, 1 to 365. Set the period your purpose and
your terms allow. `find` and `reports` delete such files before they start. So does this command, which
needs no token. The tool deletes only when one of these runs, so put it on a daily schedule:

```bash
npm run delete-expired
```

It covers `output/`. For a results file you moved elsewhere, `reports` cleans up that file's folder.
Apply the same period to every copy you make of the records.

## What you get

One record per creator. Shares are numbers from 0 to 1.

```json
{
  "platform": "instagram",
  "userId": "1000000002",
  "username": "example_baker",
  "url": "https://www.instagram.com/example_baker/",
  "followers": 100000,
  "search": "instagram, audience at least 25% in United States, 60% female, 30% aged 18-34, 75% credibility; sorted by the share in United States",
  "mock": true,
  "locationIds": [1001],
  "rank": 2,
  "matched": { "locations": [{ "title": "United States", "share": 0.45, "code": "US", "kind": "countries" }], "gender": 0.6, "age": 0.5, "credibility": 0.85 },
  "report": { "locations": [{ "title": "United States", "share": 0.45 }], "gender": 0.55, "age": 0.5, "credibility": 0.85 },
  "review": ["the report puts the female share at 55%, under the 60% asked"],
  "reportError": null,
  "capturedAt": "2026-01-10T09:00:00.000Z"
}
```

| Record | What it means | Suggested rule |
| --- | --- | --- |
| `report` is `null`, `reportError` is `null` | The search returned the creator and `reports` did not buy its report. `matched` holds the shares the search result carried | Use it to pick a shortlist. Buy reports before you spend money on a creator |
| `report` has shares, `review` is empty | The report agrees with every filter you gave | Keep the creator on the shortlist |
| `review` has entries | The report puts a share under what you asked, or gives no figure for it | Show the creator to a person |
| `matched` is `null` | The search result carried no shares. The API reference lists none on YouTube results | Rank by the report, not the search |
| `reportError` is `the report has no audience data` | The report was bought and has no audience. A rerun does not buy it again | Leave the creator out, or check the audience by hand |
| `reportRefused` is `true` | The tool saved a permanent refusal in this file and skips the creator on a rerun | Check the creator by hand |
| `reportError` is set to anything else | The report could not be bought. Nothing in the record says the creator is a poor fit | Do what the end of the `reports` run says: run it again, or leave the creator out |

`userId` is the account's id on its platform. Pass it to the other Discovery endpoints when you want
more than the audience.

## The endpoints

| Call | What it returns | Cost |
| --- | --- | --- |
| `GET /v1/{platform}/locations?query=&limit=` | The locations that match the text, each with the `id` search takes | Free |
| `POST /v1/{platform}/search` | Up to 15 creators a page who pass every filter in the body, with the total count | 0.01 credits per result |
| `GET /v1/{platform}/profile/{userId}/report` | The creator's full report. The tool reads `profile.audience` | 1 credit |
| `GET /v1/user/info` | Your account. The tool reads `billing.credits`, your credit balance, before the first paid call of `coverage`, `find` and `reports`, and again at the end after a call with no clear answer | Free |

`{platform}` is `instagram`, `tiktok` or `youtube`. Each call takes the header
`Authorization: Bearer <your token>`.

The calls and their costs live in [`src/modash/reads.ts`](./src/modash/reads.ts). Every request goes
through [`src/modash/client.ts`](./src/modash/client.ts), which holds the budget, retries, spacing,
error handling and the balance read.

## Step 1: pick the platform

Each platform has its own search endpoint and its own list of filters. In the
[API reference](https://docs.modash.io), all three take audience `location`, `gender`, `age` and
`ageRange`. For the filters and fields this tool uses, two things differ:

| | Instagram | TikTok | YouTube |
| --- | --- | --- | --- |
| Audience `credibility` filter | Yes | No | No |
| Audience shares on each search result (`match`) | Yes | Yes | Not listed |

So `--credibility` on TikTok or YouTube stops the run before it starts, and the tool does not send
a filter the reference does not list for that platform. On YouTube the tool still
searches and ranks, and prints `no shares on the search result`: buy reports to see the figures.

The reference lists more audience filters than this tool sends: `language` on all three platforms,
and `interests` on Instagram.

## Step 2: check which creators in your market carry audience data

Search has a switch among the creator filters, `hasAudienceData`. The API reference says: true shows
only accounts with audience data, false shows all accounts including those without, and left out it
is true. `find` leaves it out, so it returns only creators with audience data. Two searches of the
same market, one with each value, give you both counts:

```bash
curl -X POST "https://api.modash.io/v1/instagram/search" \
  -H "Authorization: Bearer $MODASH_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "page": 0,
    "sort": { "field": "followers", "direction": "desc" },
    "filter": {
      "influencer": {
        "location": [1001],
        "followers": { "min": 10000, "max": 500000 },
        "hasAudienceData": false
      }
    }
  }'
```

```json
{ "error": false, "total": 7, "lookalikes": [], "directs": [] }
```

The location id `1001` in the request is invented: look up your own in step 3 before you send it,
because a real call costs credits. The response is invented too, with its results left out. A search
returns its results in two lists, `lookalikes` and `directs`. The API reference describes them by
those names only. The tool reads them as one list, `directs` first, and counts 0.01 credits for each
result in either.
`countCoverage()` in
[`src/coverage.ts`](./src/coverage.ts) reads `total` from each search and takes one from the other:

```
Creators with audience data:             5
All creators:                            7
Without audience data:                   2   (28.57% of all creators)
```

Three things to know before you read the numbers:

- **`false` is not "without".** It returns every creator. The count without audience data is the difference between the two totals, so the tool always writes the switch out and never leaves it to the default.
- **`total` is the search's "number of results".** The reference does not say more about it than that. The two totals come from two calls a moment apart, so read the difference as a size, not as an exact count. If the total with audience data is the larger one, the tool gives no share and exits with code 1. A new count pays for both searches again.
- **Each search is paid for by the results on its page**, up to 15, though only the total is read. A count costs 0.3 credits at most.

The follower filter rounds what you send: to the nearest 1,000 up to 5,000, and to the nearest 5,000
above. `followersFrom()` refuses a value off those steps, so the market counted is the market you
typed. On each platform, `location` among the creator filters takes ids from the same locations
dictionary as step 3.

**A list of handles you already hold.** The reference lists no call that says whether one creator
has audience data for less than a report. The report, at 1 credit, is the documented way: when a report
holds no `audience`, the tool marks the record `the report has no audience data`. This project does not add a cheaper check, because the reference
does not document one.

## Step 3: turn each country into a location id

Search takes a location as a number, not a name. The locations dictionary is free. The call below
needs a token; without one, `npm run locations -- instagram united --mock` shows the same in mock mode:

```bash
curl "https://api.modash.io/v1/instagram/locations?query=united&limit=1000" \
  -H "Authorization: Bearer $MODASH_API_TOKEN"
```

```json
{
  "error": false,
  "locations": [
    { "id": 1001, "name": "United States", "title": "United States" },
    { "id": 1002, "name": "United Kingdom", "title": "United Kingdom" },
    { "id": 2001, "name": "Example City", "title": "Example City, United States" }
  ],
  "total": 3
}
```

The ids above are invented. The dictionary holds cities as well as countries, so one
word can return several places. `resolveLocations()` in [`src/locations.ts`](./src/locations.ts) takes a
location only when its title equals what you typed, upper and lower case aside. Anything else stops
the run and lists the titles the dictionary returned. The tool never picks one for you, because a
wrong id is a search of the wrong place with no error. Each platform has its own dictionary, so look
a title up on the platform you search. The lookup is free, so the tool asks for up to 1,000 places:
the title you typed may not come first.

Give `--location` and `--creator-location` the full title. For example, with
`--location "Georgia, United States=10"`, the tool looks up `Georgia` and matches the full title
`Georgia, United States`. The standalone `locations` command sends the entire query, including commas.
If a full title gives no results, try just the place name, then copy the full title from the list.

## Step 4: set a minimum share for each filter

Each audience filter takes a `weight` from 0 to 1: the least share of the audience that must match.
`{"id": "FEMALE", "weight": 0.6}` reads "at least 60% women". When you leave a weight out, the API
uses its own default: 0.2 for location, 0.5 for gender and 0.3 for age. The tool always sends the
weight you typed, so the search in your results file is the search that ran.

`shareFrom()` in [`src/audience.ts`](./src/audience.ts) reads `60` or `60%` and refuses `0.6`, so a
share typed as a fraction is not sent as "at least 0.6%".

Age has two filters, and a search can hold only one of them:

| You type | The tool sends |
| --- | --- |
| `--age 18-24=30` | `"age": [{"id": "18-24", "weight": 0.3}]` |
| `--age 18-34=30` | `"ageRange": {"min": "18", "max": "34", "weight": 0.3}` |
| `--age 65+=10` | `"age": [{"id": "65-", "weight": 0.1}]` |

A range has to start and end on the API's groups. `18-30` is refused, because the API has no figure
for it.

## Step 5: combine the filters in one search

The call below needs a token. Without one, `npm run find -- instagram --location "United States=25" --gender female=60 --age 18-34=30 --mock --max-credits 2`
shows the same in mock mode.

```bash
curl -X POST "https://api.modash.io/v1/instagram/search" \
  -H "Authorization: Bearer $MODASH_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "page": 0,
    "sort": { "field": "audienceGeo", "value": 1001, "direction": "desc" },
    "filter": {
      "audience": {
        "location": [{ "id": 1001, "weight": 0.25 }],
        "gender": { "id": "FEMALE", "weight": 0.6 },
        "ageRange": { "min": "18", "max": "34", "weight": 0.3 }
      }
    }
  }'
```

```json
{
  "error": false,
  "total": 3,
  "lookalikes": [
    {
      "userId": "1000000001",
      "profile": { "username": "example_runner", "url": "https://www.instagram.com/example_runner/", "followers": 300000 },
      "match": {
        "audience": {
          "geo": { "countries": [{ "id": 1001, "name": "United States", "code": "US", "weight": 0.6 }] },
          "genders": [{ "code": "FEMALE", "weight": 0.7 }],
          "ageRange": { "code": "18-34", "weight": 0.65 }
        }
      }
    }
  ],
  "directs": []
}
```

The request uses the invented location id `1001`: put your own from step 3 in its place. The
response is one invented creator, with fewer fields than a real one. Separate filters must
all match: this creator passes the location, the gender and the age filter. Several entries inside
one filter are alternatives: two locations mean "one or the other". That is why `--location` twice
widens the search, and the tool says so in the search line (`United States or United Kingdom`).

`searchBody()` in [`src/audience.ts`](./src/audience.ts) builds the body, and `matchedShares()` in
[`src/shares.ts`](./src/shares.ts) reads the shares back from `match.audience`. It finds your
location among the `geo` entries by `id`. When no entry carries that id, the share shows as `-` and
the creator is kept.

## Step 6: add a credibility floor on Instagram

Instagram search also takes `credibility` as an audience filter, a number from 0 to 1. The API
reference describes it as the inverse of fake followers. `--credibility 75` adds
`"credibility": 0.75` to the audience filters, so every share you rank on comes from a creator at or
above that floor. It is one number in the body, not an object with a weight.

## Step 7: rank by one share, then buy reports for the shortlist

#### Ranking limits

The API sorts by one field per search. For audience shares the fields are `audienceGeo`,
`audienceGender` and `audienceAge`. The reference says each is available only when the
corresponding filter is applied, and that `audienceGeo` needs a `value`: the tool sends the id of
your first location. There is no sort on all of the shares together. The tool keeps pages in the order received.
Within each page it ranks new creators from both lists together by the chosen share, largest first.
Ties keep their original order, with `directs` before `lookalikes`. If a share is missing, the whole
page keeps that original order. Saved ranks stay fixed, so the top ranks need not be the largest
shares across pages. Check the results before buying reports.

For `--sort age` with a range such as `18-34`, the tool sends `audienceAge` beside the `ageRange`
filter. The reference does not say whether a range counts as the corresponding filter for that
sort, so check the order of the age shares in your first results.

A search result is the cheap answer, at 0.01 credits. A report is the full one, at 1 credit. `find`
buys no reports. For a mock report, run `npm run find-example`, then
`npm run reports -- "output/example/results-instagram-d880abea.jsonl" 1 --mock --max-credits 0`.
The API call below needs a token.

```bash
curl "https://api.modash.io/v1/instagram/profile/1000000002/report" \
  -H "Authorization: Bearer $MODASH_API_TOKEN"
```

```json
{
  "error": false,
  "profile": {
    "audience": {
      "genders": [{ "code": "FEMALE", "weight": 0.55 }, { "code": "MALE", "weight": 0.45 }],
      "ages": [{ "code": "18-24", "weight": 0.2 }, { "code": "25-34", "weight": 0.3 }],
      "geoCountries": [{ "name": "United States", "code": "US", "weight": 0.45 }],
      "credibility": 0.85
    }
  }
}
```

The response above is invented and holds only the fields the tool reads.
Giving `reports` a count of 5 buys a report for the top five results, in rank order. `reportShares()` reads the same shares from the report, and
`reviewOf()` compares each with what you asked for. A share under its floor, or one the report gives
no figure for, goes in `review` for a person to look at. The tool does not drop the creator, because
you paid for the report and the decision is yours.

## What it costs

| Run | Calls | Credits |
| --- | --- | --- |
| The example count: 5 and 7 results | 1 lookup, 1 balance read, 2 searches | 0.12 |
| The example search: 3 results | 1 lookup, 1 balance read, 1 search | 0.03 |
| The example reports: 2 | 1 balance read, 2 reports | 2 |
| A count of any market | 2 searches | 0.3 at most |
| One full page, no reports | 1 search | 0.15 |
| 10 full pages, no reports | 10 searches | 1.5 |
| One full page, reports for the top 5 | 1 search, 5 reports | 5.15 |
| 10 full pages, reports for the top 20 | 10 searches, 20 reports | 21.5 |

Search first, then buy reports only for the creators you shortlist: a report costs 100 times what a
search result does. One search can return up to 9,990 results across pages 0 to 665, with 15 results per
page. Use `--pages` to read more pages of one search. Only `coverage` accepts `--followers`.

Location lookups and the balance read are free. A search that returns nothing costs nothing. Reports
are where the credits go, which is why `find` buys none and `reports` buys only the number you give. Requests run one after
another, and each starts at least 1.1 seconds after the one before started, to stay under a limit of
1 request a second. `GET /v1/user/info` returns your rate limits.

## What can go wrong

The common ones first:

- **No token, or a wrong one.** With no token the commands run in mock mode. A wrong or expired token stops the run with `api_token_invalid` (HTTP 401): copy it again from [marketer.modash.io/developer](https://marketer.modash.io/developer).
- **`MODASH_API_TOKEN must be one line with no spaces`.** The token was pasted with a space or a line break inside it. The run does not start. Set it again as one line. A line break at the end is trimmed. The tool never prints the value.
- **Two runs at once.** A second writer to the same results folder stops and names `output/run.lock`. A second count of the same market names its `count-….lock` file. A `find-example` while another `find-example`, or a `reports` run on its results, is going names `output/example/run.lock`. Wait for the first to end. If no run is going, delete the file the message names. A lock left by a run that is no longer alive is taken over by the next run.
- **No credits left.** The run stops with `not_enough_credits` and prints what it spent. Top up, then run the same command again.
- **A location not found.** The tool prints a free lookup command on its own line. Paste it, adjust the search text if needed, and copy a title in full. A mock run includes `--mock` in the command.

The rest:

- **A lookup that returns 1,000 places.** The list may be cut off before the title you typed, so the tool says so rather than that the place is missing. Type more of the name.
- **A place in the lookup with no `id` or no `title`.** It is left out, because search needs the id and the tool matches on the title. `npm run locations` says how many were left out.
- **A location the dictionary lists twice under one title.** The tool cannot tell them apart by title, so the run does not start and it lists both ids.
- **An age range off the API's groups**, such as `18-30`, is refused before the run starts. So is a range that ends on `65+`, such as `45-65+`: the reference's `ageRange` ends at 64.
- **An option given twice,** such as two `--gender`, is refused. Only `--location` takes several.
- **An unknown option, an option with no value, or a value that starts with a dash,** such as `--pages -3`, is refused, with every other problem in the same list. Write `--pages=-3` if a value really starts with a dash.
- **An empty `--creator-location`** is refused, so `coverage` does not count the whole platform by mistake.
- **A number not in plain digits,** such as `0x10` or `1e3`, is refused.
- **`--credibility` on TikTok or YouTube** is refused before the run starts. See step 1.
- **A follower value the API would round**, such as `12000`, is refused before the count starts. See step 2.
- **A count is two totals, not a list.** `coverage` cannot say which creators lack audience data, and its two totals can differ by a little between calls. When the total with audience data is larger than the total of all creators, the tool prints both and gives no share. When both are 0, it says the search returned no creators. A count that stops after its first search keeps that total: run the same command again, and it makes only the second search.
- **A result with no `userId`.** It is left out, because no report can be asked for it, and the summary counts it. It is still charged as a result.
- **A result the tool cannot read,** such as a follower count that is not a number. It is left out, the summary counts it, and the rest of the page is kept. It is still charged as a result.
- **A page with fewer than 15 results, or none.** The tool reads on while the search's `total` says more results remain, up to `--pages`. An empty page costs nothing, at 0.01 credits a result, so the tool reads past it too, and the summary counts it. `--pages` caps how many pages are asked for, so a `total` that never fills cannot keep the run going.
- **A creator returned twice,** on one page or on two. The second copy is left out and the summary counts it. It is still charged as a result.
- **A page where every result repeats a creator already returned.** The tool stops reading pages there and says so, so a search that repeats a page is not paid for again and again.
- **More than 15 results on one page.** The tool counts all of them against the budget and stops, because its cost plan rests on 15 a page.
- **An answer that is not a page of results,** such as one with no `total`, a negative or fractional total, or more results on the page than the total. The tool stops with `unexpected_response` and does not read it as an empty page. The call's hold stays counted, because the tool cannot tell what it cost.
- **A stop just before a rename.** Run the same command again. Under the lock, it checks the temporary file’s checksum, destination, previous contents and search, market or creator before completing the save. An incomplete temporary file cannot recover a paid answer. Keep a copy of it before moving it aside.
- **An output folder the tool cannot write to.** The run does not start, and nothing is spent. If a file cannot be written after a paid call, the run stops and prints what it spent. A page is saved in the `.search.json` file before it goes to the results file, and a report in the `reports/` folder, so when only the results file fails, a rerun uses the saved copy and pays for nothing twice. If the `.search.json` file fails, the tool saves the page and the progress in the `.recovery.json` file, stops, and a rerun pays for nothing twice. If the `.recovery.json` file fails too, the tool still tries to write the page's creators to the results file, and says that a rerun pays for that page again. If the `reports/` folder and the results file both fail, it says that a rerun buys that report again. If only the `reports/` folder fails, the report is in the results file and the run goes on. The tool warns that another search that finds the creator would buy the report again.
- **No shares on a search result.** `matched` is `null`, or one share in it is. The creator is kept. Buy the report to see the figures.
- **A report share under your floor.** The search result and the report each carry their own estimated figure. The record keeps both for you to compare, and `review` says where the report is under your floor.
- **A place in a report.** A report lists places by name and code, not by location id. The search result says which list your location is in (`countries`, `states`, `subdivisions` or `cities`), and the record keeps it as `kind`. The tool looks in the report's list of the same kind: a country in `geoCountries` by its code, such as `US`, or its name when there is no code. In the API reference, Instagram reports also list states, subdivisions and cities, by name only (`geoStates`, `geoSubdivisions`, `geoCities`). A code is only compared within one kind, so California (`CA` among states) is never read as Canada (`CA` among countries). `geoSubdivisions` groups places by country, and two countries can have a region of the same name. The tool reads a region only from the country at the end of your location's title, so `Limburg, Netherlands` is never read from Belgium's group. When the report spells that country in another way than the title, there is no figure. A group with no country name or code is read only when the region in it carries your location's whole title. A region title with no country at its end, such as `Limburg`, gives no figure, because it does not say which country is meant. A name that matches more than one place gives no figure either. When the search result gives no kind, as on YouTube, a country is matched only by its full title, and a place with a country in its title by name in the other lists. TikTok and YouTube reports list countries only, so a city there gets `review: ["the report gives no figure for ..."]`.
- **An audience figure the tool cannot read,** such as a share over 1 or under 0, or a slice or place with a field of the wrong type. That one entry, or that one credibility figure, is left out, and the rest of the search result or report is kept. A share left out this way shows as no figure, and `review` says so when it is one you filtered on.
- **Two cities or states with the same name.** When two requested places share a short name, a report entry with only that name cannot identify either one. The tool uses a full title if present and otherwise marks the figure as missing. For older rows without location IDs, it rechecks the saved raw report. Without a complete copy, it marks ambiguous shares as missing and does not buy the report again.
- **Age ranges near a floor.** The tool adds the decimal shares of the age groups before comparing them. When the numeric `report.age` field would round that sum, `report.ageExact` holds the decimal string used for the comparison and display.
- **An age group missing from a report.** A range is the sum of its groups. When the report lacks one of them, the tool gives no figure for the range, and `review` says so.
- **A report with no audience.** The record gets `reportError: "the report has no audience data"`, and the run goes on to the next creator. The report was charged and is kept, so no run buys it again, and the exit code is 0 when nothing else failed.
- **HTTP 503 `retry_later` on a report.** The API reference says the report is not charged and to try again in a few hours. The tool notes it on the creator and goes on. It does not count toward the three failures in a row.
- **A rate limit or a server error (HTTP 429, 500 or 503).** The tool waits as long as the answer's `Retry-After` header asks, at most 60 seconds, or 3, 6, 9 then 12 seconds when there is none, and sends the call again. The API's [error handling guide](https://help.modash.io/en/articles/14035652-api-error-handling) says failed requests are not billed, and the [root README](../../README.md#budget-for-credits-before-you-write-a-loop) says the same of server errors (5xx), so if the call still fails the tool counts nothing against the budget for it.
- **HTTP 502 or 504, or a page that is not JSON.** These come from a gateway in front of the API, which may have run the call and lost its answer. A free lookup is sent again. A paid call is treated like a timeout, below.
- **A timeout or a dropped connection.** The tool cannot tell a request that failed from a call that ran and lost its answer on the way back. A free lookup is sent again. A paid call is not sent again in that run, and its highest possible cost stays counted against the budget. This is stricter than the root README, which calls a timeout free to retry.
- **An answer that is `null`, an array or a string.** The tool stops with `unexpected_response` and says what came back.
- **`up to Y more for calls that got no clear answer`.** The run ends with this after a timeout or a dropped connection on a paid call. The tool then reads `billing.credits` from `GET /v1/user/info` again and prints how far it moved since before the first paid call: that is what the run used. Calls made with the same token by anything else in that time count too. If the balance cannot be read, check it before you run again. An explicit `api_token_invalid` on the initial balance check stops the run before a purchase. Other balance failures leave the estimate in place.
- **An incomplete report save.** If the only copy is a partial or unrecognized `.json.tmp` file, the tool stops before buying the report again. Check your balance and restore a complete copy if you have one. Move the temporary file aside only if you accept another charge.
- **A file in a `reports/` folder that is not a report the tool kept for that creator.** The tool warns you and tries to delete the file. It leaves directories alone. It buys the report again if the run asks for it.
- **A results line the tool cannot read.** A last line a crash cut short is moved to `<results file>.rejected`, so every line of the results file is a record. Any other malformed line stops `reports` before it buys anything. Fix the lines it names and try again.
- **A search file that is not there, or cannot be read.** With no `.search.json` beside the results, `find` reads from the first page and keeps the creators and reports already in the results file. It checks any location IDs still present and leaves older reports without IDs eligible for a fresh check of their saved figures. One it cannot read stops the run before any paid request: delete it and the results file to search again. When there is a `.recovery.json` file, the run carries on from the newer of the two. If it cannot read one of them, the message says which file to move and what that costs.
- **A locations answer with no `locations` list.** The run stops with `unexpected_response`. It does not say the location was not found, because the location you typed may be correct.
- **Rows from another search.** Keep each results file with its own search and recovery files. Both commands check the search description on each creator, including a pending page. New rows record the run mode in `mock`. New location searches also record the resolved `locationIds` in filter order. For older files, the tool checks the description and any IDs or mode recorded on each row. Mixing rows between searches stops the run before a purchase.
- **A results file `reports` cannot use.** A file that is not there, one with no `.search.json` beside it, a mock file on a live run or a live file on a mock run, or an n larger than the creators in the file: the run does not start, and it lists the problems it found together.
- **`find --reports`.** `find` does not buy reports, and refuses the option with the `reports` command to run instead.
- **Old results.** A search goes as a whole when the oldest record in it is past the retention period: its results file, its `.search.json` and any `.recovery.json`. The next `find` then searches again from the first page and pays for it. A saved report goes by its own date. Records saved by an earlier version have no date, so the first live `find` or `reports` deletes them. A `coverage` count file holds a total and no creators, and is not deleted by date. Until a search is deleted, a rerun of `find` does not read the pages it stored again. Delete its files to search again from the first page, or `output/` to start again.

## Files

| Path | What it is |
| --- | --- |
| `src/rerun.ts` | Prints shell arguments for the same command with the current mode and budget |
| `src/shortlist.ts` | The method: read the pages in order, and buy a report for each of the top results |
| `src/audience.ts` | The options as typed, and the search body they become |
| `src/coverage.ts` | Counting a market: two searches that differ only in `hasAudienceData` |
| `src/locations.ts` | Turning each location title into the API's id |
| `src/shares.ts` | Reading the shares from a search result and from a report, and comparing a report with what was asked |
| `src/modash/reads.ts` | The three Modash calls the method makes, with their costs |
| `src/modash/` | The HTTP layer: client with budget and retries, response schemas, errors, mock transport |
| `src/run.ts`, `src/cli.ts` | The command line: each command's steps, the lock, Ctrl-C |
| `src/args.ts` | Reading and checking the arguments and the environment, and the usage text |
| `src/print.ts` | The lines the commands print |
| `src/lock.ts` | The lock file that keeps two `find` or `reports` runs, or two counts of one market, apart, and the takeover of a lock whose run ended |
| `src/error-message.ts` | Reading the message and the code of anything thrown |
| `src/error-kind.ts` | The one place that decides what an error means: stop the run, try again later, or go on |
| `src/store.ts` | The results file: one line per creator, resume |
| `src/staged.ts` | Checks a temporary save against its destination and the previous file before finishing an interrupted rename |
| `src/count-file.ts` | The count file of a `coverage` run: the first total, kept until the count is done |
| `src/search-file.ts` | The `.search.json` beside each results file: the search `find` ran, how far it read, and a page not yet in the results file. Also the `.recovery.json` that takes its place when it cannot be written |
| `src/report-cache.ts` | The kept reports in the `reports/` folder beside the results, each with the id of its creator and the date it was bought |
| `src/retention.ts` | Which files are past the retention period, and their deletion |
| `src/config.ts` | The environment variables: token, credit budget and retention period |
| `src/numbers.ts` | Rounding credits and shares, printing counts, and telling plain digits from other number forms |
| `fixtures/demo-creators.json` | What `find-example` and `--mock` answer from: invented creators and locations |
| `sample-output/` | What `find-example` prints, and the results file its search and reports write |
| `test/` | Offline tests: `npm test` |
