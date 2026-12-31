# Find creators with a public email for a defined shortlist

Start with a creator partnership campaign, such as one for "creators in the United States with
10,000 to 500,000 followers whose last post is at most 30 days old". List candidates on Instagram,
TikTok and YouTube, pick the ones relevant to the campaign, and get the public email addresses in the
reports of the creators you picked, using the [Modash Discovery API](https://docs.modash.io).

A small command-line tool. It searches each platform for creators who list an email and shows you
the candidates. It buys a report only for a creator you pick, reads the addresses the report lists,
and writes them to a CSV file with their source, capture date and deletion date. Use it for a
defined creator shortlist, rather than collecting addresses indiscriminately.

The API is paid for in credits: a search result costs 0.01 credits and a report costs 1. What a
credit costs depends on your plan, on the [pricing page](https://www.modash.io/influencer-marketing-api/pricing).

Modash's API provides access to publicly available creator business email addresses, which can be
used for relevant business outreach, including potential creator partnerships, provided that
customers comply with applicable data protection, privacy and electronic marketing laws, establish
an appropriate lawful basis for processing personal data, and respect opt-out requests.

## Before you use an address

- A publicly listed address does not constitute consent to receive marketing.
- Collect only what is needed for the specific purpose. Retrieve only the reports necessary for it.
- Verify relevance, applicable lawful basis, source rights and suppression or opt-outs before you contact a creator. Respect objections.
- If an address is unavailable or removed, do not infer it or continue using an obsolete copy.
- Keep only the necessary fields for the permitted purpose and period, with source, refresh and deletion requirements.

## Try it with no token

You need Node.js 24 or later (check with `node --version`) and npm. Clone
[modashio/modash-api-cookbook](https://github.com/modashio/modash-api-cookbook), then from its root:

```bash
cd projects/find-creators-with-public-email
npm install
npm run find-example
```

`find-example` needs no token and spends nothing. `npm run dev` runs the same example. It lists
invented candidates on all three platforms (`fixtures/demo-creators.json`), then buys the reports of
six picked from that list. The answers come in the shape the API returns with fewer fields, on a fixed
date, and each API call a live run makes is shown with what it costs. No other command prints these
`call` lines. It prints:

```
find-example: mock mode. The creators are invented, no token is read and nothing is sent.
$ npm run find -- instagram tiktok youtube --location "United States" --followers 10000-500000 --last-posted 30 --max-credits 10 --mock
call  GET /v1/instagram/locations?query=United+States&limit=1000  (free)
call  GET /v1/tiktok/locations?query=United+States&limit=1000  (free)
call  GET /v1/youtube/locations?query=United+States&limit=1000  (free)
call  GET /v1/user/info  (free)
Search: instagram, tiktok, youtube: creators who list an email, in United States, 10,000 to 500,000 followers, last post within 30 days.
On each of 3 platforms, this run reads 1 page of 15 results (0.15 credits a full page), more if a page comes back short, and buys no report: 0.45 credits if no page comes back short. Its budget is 10 credits, the most it can spend.

instagram
call  POST /v1/instagram/search {"page":0,"sort":{"field":"followers","direction":"desc"},"filter":{"influencer":{"location":[1001],"followers":{"min":10000,"max":500000},"lastposted":30,"hasContactDetails":[{"contactType":"email","filterAction":"must"}]}}}  (0.04 credits)
The API counts 4 results for this search.
   1  @example_baker                 300,000
   2  @example_runner                200,000
   3  @example_chef                  100,000
   4  @example_painter                80,000
Read 1 page: 4 creators.
The API's count says no more results remain, so the search stopped with 4 creators, fewer than the 15 asked for.

tiktok
call  POST /v1/tiktok/search {"page":0,"sort":{"field":"followers","direction":"desc"},"filter":{"influencer":{"location":[1001],"followers":{"min":10000,"max":500000},"lastposted":30,"hasContactDetails":[{"contactType":"email","filterAction":"must"}]}}}  (0.02 credits)
The API counts 2 results for this search.
   1  @example_baker                 250,000
   2  @example_dancer                 90,000
Read 1 page: 2 creators.
The API's count says no more results remain, so the search stopped with 2 creators, fewer than the 15 asked for.

youtube
call  POST /v1/youtube/search {"page":0,"sort":{"field":"followers","direction":"desc"},"filter":{"influencer":{"location":[1001],"followers":{"min":10000,"max":500000},"lastposted":30,"hasContactDetails":[{"contactType":"email","filterAction":"must"}]}}}  (0.01 credits)
The API counts 1 result for this search.
   1  @example_techreviews           150,000
Read 1 page: 1 creator.
The API's count says no more results remain, so the search stopped with 1 creator, fewer than the 15 asked for.
Creators in output/example-creators-b2729c0d.jsonl.
No report was bought. Pick the creators a defined purpose needs from the list above. Their reports cost 1 credit each:
  npm run find -- instagram tiktok youtube --location 'United States' --followers 10000-500000 --last-posted 30 --max-credits 10 --pick '<platform>:<handle>,<platform>:<handle>' --mock
This was mock mode: the answers came from the invented creators, and nothing was spent. With a token, these calls would cost 0.07 credits on the invented creators. On real creators, this run plans 0.45 credits, and never more than its budget of 10.

$ npm run find -- instagram tiktok youtube --location "United States" --followers 10000-500000 --last-posted 30 --pick instagram:example_baker,instagram:example_runner,instagram:example_chef,instagram:example_painter,tiktok:example_baker,youtube:example_techreviews --max-credits 10 --mock
call  GET /v1/instagram/locations?query=United+States&limit=1000  (free)
call  GET /v1/tiktok/locations?query=United+States&limit=1000  (free)
call  GET /v1/youtube/locations?query=United+States&limit=1000  (free)
call  GET /v1/user/info  (free)
Search: instagram, tiktok, youtube: creators who list an email, in United States, 10,000 to 500,000 followers, last post within 30 days.
Saved by earlier runs and free now: 3 pages and 0 reports. Still to buy: up to 6 reports (1 credit each): 6 credits. Its budget is 10 credits, the most it can spend.

instagram
The API counts 4 results for this search.
   1  @example_baker                 300,000
   2  @example_runner                200,000
   3  @example_chef                  100,000
   4  @example_painter                80,000
call  GET /v1/instagram/profile/1000000001/report  (1 credit)
report @example_baker: baker@example.com
call  GET /v1/instagram/profile/1000000002/report  (1 credit)
report @example_runner: talent@example.com
call  GET /v1/instagram/profile/1000000003/report  (1 credit)
report @example_chef: chef@example.com, talent@example.com
call  GET /v1/instagram/profile/1000000004/report  (1 credit)
report @example_painter: no address available
Read 1 page saved by an earlier run, free now: 4 creators.
The API's count says no more results remain, so the search stopped with 4 creators, fewer than the 15 asked for.
Reports: 4 read. 3 of 4 list an email.

tiktok
The API counts 2 results for this search.
   1  @example_baker                 250,000
   2  @example_dancer                 90,000
call  GET /v1/tiktok/profile/2000000001/report  (1 credit)
report @example_baker: baker@example.com
Read 1 page saved by an earlier run, free now: 2 creators.
The API's count says no more results remain, so the search stopped with 2 creators, fewer than the 15 asked for.
Reports: 1 read. 1 of 1 lists an email.

youtube
The API counts 1 result for this search.
   1  @example_techreviews           150,000
call  GET /v1/youtube/profile/UCexample0000000000000001/report  (1 credit)
report @example_techreviews: reviews@example.com; 1 email contact that is not a clear address, left out
Read 1 page saved by an earlier run, free now: 1 creator.
The API's count says no more results remain, so the search stopped with 1 creator, fewer than the 15 asked for.
Reports: 1 read. 1 of 1 lists an email.
Creators in output/example-creators-b2729c0d.jsonl.

Contact list
  baker@example.com          instagram @example_baker; tiktok @example_baker
  talent@example.com         instagram @example_runner; instagram @example_chef
                             check by hand: listed by 2 instagram accounts
  chef@example.com           instagram @example_chef
  reviews@example.com        youtube @example_techreviews
4 addresses from 6 reports. 2 addresses are listed by more than one account, and are still one row each. 1 report had no address available and is not in the contact list. 1 address to check by hand. Contact list in output/example-contacts-b2729c0d.csv.
This was mock mode: the answers came from the invented creators, and nothing was spent. With a token, these calls would cost 6 credits on the invented creators. On real creators, this run plans 6.45 credits, and never more than its budget of 10.
```

The invented creators are built to show every case:

- `@example_baker` lists the same address on Instagram and TikTok, written in two ways. It becomes one row.
- Two Instagram accounts list `talent@example.com`, so that row asks for a check.
- The report of `@example_painter` has no address available, so the account is not in the contact list.
- `@example_dancer` was not picked, so no report is bought for that account.
- The YouTube channel lists one value that is not an address.

The same output is saved in `sample-output/find-example.txt`, with the two files the run writes
beside it: `sample-output/creators.jsonl` and `sample-output/contacts.csv`.

No API access yet? [Request an intro to the Modash API](https://www.modash.io/influencer-marketing-api?utm_source=github&utm_campaign=api_cookbook).

## Run it on your own market

You need a Modash account with Discovery API access, which is a separate product from the Modash
platform: see [Get access](../../README.md#get-access) in the repo's root README. Your token is at
[marketer.modash.io/developer](https://marketer.modash.io/developer).

```bash
cp .env.example .env                                   # then uncomment MODASH_API_TOKEN in .env and set it
npm run locations -- instagram "united"                # free: the titles --location takes
npm run find -- instagram tiktok --location "United States"        # list candidates: at most 0.15 credits a page, no report
npm run estimate -- instagram tiktok --location "United States" --pick instagram:handle_one,tiktok:handle_two   # free and offline
npm run find -- instagram tiktok --location "United States" --pick instagram:handle_one,tiktok:handle_two       # buys those two reports
npm run delete-expired                                 # free and offline: deletes what is past the retention period
```

Use the commands in that order. The first `find` prints the candidates and buys no report. Read the
profiles, decide who fits the campaign, and put only those creators in `--pick`. The second `find`
reads the saved search pages, so it pays only for the reports.

`estimate` takes the same platforms and options as `find`, sends
nothing, reads no token and writes no file. It reads what earlier runs saved in `output/`, prints
what each platform still costs, and ends with the `find` command to run and the most it can spend.
That cost assumes no page comes back short, so the most the command can spend is its budget. A
saved page file that holds another query, or that cannot be read, is not counted. Saved pages are for
one location id: `find` looks the location up again for free, and buys the search again if the id
changed, so the estimate says so and gives a `--max-credits` for that case. With `--mock`, the
estimate checks `--location` against the invented places and uses their ids to match saved pages.
Every `find` command it prints carries `--max-credits`, also when the budget comes from
`MODASH_CREDIT_BUDGET` or the default, so the pasted command keeps the same budget.

Setting `MODASH_API_TOKEN` in your shell works too. With no token set, `locations` and `find` run in
mock mode and say so on their first line, and on their last when the run goes through. Mock mode knows
three invented places: United States, United Kingdom and Example City, United States.

There is no `MODASH_MOCK` variable: with a token set, `--mock` is the only way to run in mock mode.
`npm run help`, `npm run find -- -h` and `npm run find -- --help` print the same options and a mock example.

`find` takes one to three platforms (`instagram`, `tiktok`, `youtube`). Every search asks for
creators who list an email. The options narrow the market:

| Option | What it does |
| --- | --- |
| `--location <title>` | Where the creators are, by its title in the locations dictionary, such as `"United States"`. `npm run locations -- <platform> <text>` prints the titles. |
| `--followers <range>` | The creators' follower range, such as `10000-100000`, or a floor such as `10000+`. Up to 5,000 a value must be whole thousands, and above 5,000 a multiple of 5,000, because the API rounds any other value: for `12000`, use `10000` or `15000`. Commas are read as thousands separators, so `10,000-100,000` works too. |
| `--last-posted <days>` | Only creators whose last post is at most this many days old. 30 or more. |
| `--creators <n>` | How many candidates to list on each platform, read in pages of 15. 15 by default, and at most 500. |
| `--pick <list>` | The creators whose report to buy, 1 credit each, as `platform:handle` with commas between them. A leading `@` is fine. Left out, no report is bought. Pick only the creators a defined purpose needs. |
| `--max-credits <n>` | Most credits this run may spend. `MODASH_CREDIT_BUDGET` by default, or 10, which covers one page of candidates on all three platforms and the reports of 9 picked creators. Must cover the next search page, 0.15, and one report when a picked creator still needs one: 1.15. When the pages are saved, 1 is enough. |
| `--mock` | Answer from the invented creators, with no network. It does not read `MODASH_API_TOKEN`, so a placeholder or malformed token there does not stop it. `--max-credits` and `MODASH_CREDIT_BUDGET` are still checked. On by default when no token is set. With `estimate`, it reads what mock runs saved instead of what runs with a token saved. |

The rules of a run:

- **Checks first.** The tool checks all options before sending a request. Then it looks up the location on each platform for free. The free `locations` command and a `find` with an explicit `--max-credits` ignore `MODASH_CREDIT_BUDGET`. Then a free call to `GET /v1/user/info` reads the balance and checks the token. If anything is wrong, the run does not start, and it lists every problem it found together, at most 20, then how many more. A budget too small for the next search page, or for that page and one picked report, also stops the run here, before any request and before any file is written.
- **Who the search covers.** Only creators Modash holds audience data for: see step 1.
- **Your balance.** A run with a token reads `billing.credits` from the free `GET /v1/user/info` once before its first paid call. It reads it again at the end only when a paid call got no clear answer, and prints both numbers. A balance it cannot read does not stop the run: only a refused token does.
- **Budget.** Before each call, the tool sets aside the most the call can cost: 0.15 credits for a page, 1 for a report. Set aside means counted as spent until the answer comes back, when what the call did not cost is freed. The run stops before any call that could take it over the budget, so the budget is the most a run can spend.
- **The plan.** Before the first paid call the run says what it costs when no page comes back short. It counts only what is still to buy: pages and reports saved within the retention period are listed as free. A short page means one more page, only while the budget also covers the reports of the picked creators.
- **Output folder.** The tool checks that it can write to `output/` before it pays for anything. If it cannot, the run does not start.
- **One run at a time.** `find` holds `output/run.lock` for the whole run, `output/mock-run.lock` in mock mode, or `output/example-run.lock` for `find-example`, so two runs never write the same files or buy the same report. A second run stops with exit 2 and names the file. That is also true for a second run in the same process. The lock file is written in full under a random temporary name, then linked in place, so no other run ever reads it empty or half written.
- **The lock file** holds the run's process id and start time. It is removed when the run ends, also after an error or Ctrl-C.
- **A killed run** leaves the lock file behind, and so does a Ctrl-C after the searches end. The next run sees that the run named in it is no longer alive, takes the lock over and says so. It also takes over a lock file that names no run and was written over a minute ago. Only one process can recover a stale lock at a time: it first makes a recovery file next to the lock, such as `output/run.lock.recovery-1a2b3c4d-0`, that names its process. When the process named in a recovery file is no longer alive, the next run takes over from it too. A recovery file that names no process and was written over a minute ago stops the run, because the tool cannot tell whether a run is active. First confirm no run is active. Then remove the file named in the error and try again.
- **Results.** Output files use a short hash of the search: the platforms, `--location`, `--followers` and `--last-posted`. The same search finds its files again, and two searches never mix. `--creators`, `--pick` and `--max-credits` are not in the hash, so a run with picks carries on in the files of the search it picks from.
- **The files.** `output/creators-<hash>.jsonl` holds one line per account, written as each page and each report is answered. `output/contacts-<hash>.csv` is the contact list, rebuilt from that file at the end of a run with picks. It holds the creators picked for this search on this run or an earlier one. It holds only the creators on the current saved pages, so when a location id changes, creators of the old search stay out of it. Their reports stay in `output/reports/`. A run with no picks writes no contact list.
- **Saved pages.** Each search page is saved in `output/pages-<platform>-<hash>.json` as soon as it is answered, before its reports are bought. A page counts as saved only after its file is written. If the write fails, the run stops and a rerun buys that page again. The hash covers the platform, the location, `--followers` and `--last-posted`, and the file also holds the exact query, such as the location id. A search with other filters has its own file. A file that cannot be read, or that holds another query, is not used: the run says so, buys the pages again and writes over it.
- **Mock and example files.** A mock run writes `mock-` files and holds `mock-run.lock`, so it never touches the files of a run with a token. A rerun with `--mock` carries on from them for free, as a live rerun does. `find-example` writes `example-` files and starts over each time, so it always prints the same lines.
- **Reports** of picked creators are kept in `output/reports/` (mock mode keeps none), one file per creator, with only the email contacts and the capture date. A report with no address is not kept there. A kept report is read again only within the retention period, and in another search only when you pick the creator there too.
- **Retention.** Every record, saved page and report carries the date it was captured. Past `OUTPUT_RETENTION_DAYS`, 30 by default and 365 at most, the tool does not read it any more. `find` deletes it before it does anything else, from every search in the folder, and so does `npm run delete-expired`. The tool deletes only when one of the two runs, so put `delete-expired` on a daily schedule. Set the period to what your purpose, your terms and the source allow: a shorter one is fine.
- **Refresh.** After the deletion, the same command buys a fresh page and report. An address the creator has removed is then gone from the contact list. Copies you made elsewhere, such as in a CRM, need the same deletion.
- **Resume.** Run the same command again within the retention period. Saved pages and reports are read, and the run buys only what is left. When everything the search asks for is saved, the run sends no paid call. A larger `--creators` reads the saved pages, then buys the next ones.
- **Ctrl-C** lets the call in progress finish and records it, then stops, writes the contact list and prints what the run spent and the command to carry on. It exits 130, also when the call in progress was the last report, and also when Ctrl-C comes during the last balance read. Then the lines above it say what was saved. A call waiting to be sent again after a 429 (rate limit) or a server error is not sent again. Press Ctrl-C again, more than a second later, to stop at once: a second signal within one second counts as the same press, because a Ctrl-C can reach the tool twice through `npm run`.
- **Exit code.** 0 when nothing is left to buy: the candidates are listed, and every picked report is saved, or refused because of the account. 1 when work is left: the budget ended the run, a report failed or got no clear answer, a report was refused for a reason that is not about the account, a picked creator is not among the candidates, a stop such as `not_enough_credits`, or the contact list could not be written. 2 when the run did not start because of the command, the token, an output folder it cannot write to or a lock file another run holds. Nothing is spent then. 130 after Ctrl-C.
- **Exit code of a free lookup.** A failed free lookup exits 1. A refused token or invalid command exits 2.
- **Run again, or not.** When work is left, the last lines say what the rest costs if no page comes back short, and give the `find` command to paste, with `--mock` when the run used it and always with `--max-credits`: the one you typed, or the budget from `MODASH_CREDIT_BUDGET` or the default. The most it can spend is the budget, because a short page means one more page. The tool never raises your budget. When the rest costs more than the budget, the next line says what the budget can still buy and gives the free `estimate` command. After `not_enough_credits` or `feature_not_available`, fix that first. After a refused token, no command is given. A report refused for a reason that is not about the account gets the same answer until the cause is fixed, so when only those are left, no command is given, by `find` or by `estimate`.
- **A refused report.** A report the API refuses because of the one account asked for, by a code such as `private_account` or `account_not_found`, is listed apart. The tool saves the refusal for the retention period and skips the request on later runs of the same search, which list it as refused by an earlier run. Nothing more can be bought for it, so it does not keep the exit code at 1. Any other refusal in the 400s, such as `bad_request`, is listed but not saved: a rerun asks for it again, and the run exits 1.
- **Errors.** Error responses carry a `code` field. The tool branches on it, as the [root README](../../README.md#branch-on-error-codes-not-messages) describes. A token the API refuses (HTTP 401) stops the run with a message naming `MODASH_API_TOKEN` and `.env`. The tool also stops on `not_enough_credits`, `feature_not_available`, an HTTP 402, an HTTP 403, or an answer it cannot read, because every later call would fail the same way.
- **Errors about one account, or one attempt.** A 403 whose code is about the one account asked for, such as `private_account` or `account_removed`, is a refused report, not a stop. The codes `internal_server_error` and `request_timeout` are read as a server error, whatever the HTTP status.
- **A failed page or report.** A search page that fails stops the run, and the platforms after it are not searched. A report that fails is listed at the end, and the run goes on to the next creator. Three reports with no answer, a 429 or a server error, with none answered in between, stop the run. A report the API refuses counts as answered.

`npm test` runs the tests offline, with no token and no network.

## Keep the output private

`output/` holds real creators' accounts and email addresses, which are personal data, and a live
run prints the same in the terminal. `output/` is gitignored. Do not commit, share or
screen-record `output/` or the terminal output of a live run.

## What you get

The contact list, `output/contacts-<hash>.csv`, has one row per address:

```csv
email,domain,platforms,accounts,profile_urls,largest_following,check,source,captured_on,delete_by
baker@example.com,example.com,instagram tiktok,instagram @example_baker; tiktok @example_baker,https://www.instagram.com/example_baker/ https://www.tiktok.com/@example_baker,300000,,Modash API profile report,2026-01-10,2026-02-09
talent@example.com,example.com,instagram,instagram @example_runner; instagram @example_chef,https://www.instagram.com/example_runner/ https://www.instagram.com/example_chef/,200000,listed by 2 instagram accounts,Modash API profile report,2026-01-10,2026-02-09
chef@example.com,example.com,instagram,instagram @example_chef,https://www.instagram.com/example_chef/,100000,,Modash API profile report,2026-01-10,2026-02-09
reviews@example.com,example.com,youtube,youtube @example_techreviews,https://www.youtube.com/@example_techreviews,150000,,Modash API profile report,2026-01-10,2026-02-09
```

| Column | What it holds |
| --- | --- |
| `email` | The address, trimmed and in lower case |
| `domain` | The part after the `@` |
| `platforms` | The platforms of the accounts that list it |
| `accounts` | Each account that lists it, by platform and handle |
| `profile_urls` | The profile link of each of those accounts, in the same order, or `none` for an account the search gave no link for |
| `largest_following` | The most followers among those accounts |
| `check` | Why a person should look at the row before using it. Empty when nothing stands out |
| `source` | The API answer the address was read from |
| `captured_on` | The day the report was captured. The oldest one, when several accounts list the address |
| `delete_by` | The day the row must be gone, by `OUTPUT_RETENTION_DAYS` |

| Row | What it means | Suggested rule |
| --- | --- | --- |
| One account, `check` empty | One creator lists the address | Verify relevance, lawful basis and opt-outs before you contact the creator |
| Accounts on two or three platforms with one handle, `check` empty | The same address on each platform. It does not prove the accounts belong to one person | The same checks, and one message at most |
| `check`: `listed by 2 instagram accounts` | Several accounts on one platform list the address. It may be an inbox that more than one creator uses | Read the accounts before you write |
| `check`: `listed by accounts with different handles` | Accounts on different platforms, under different names, list the address | Read the accounts before you write |

Every account the search returned is also in `output/creators-<hash>.jsonl`, one line each. One line, shown here wrapped:

```json
{
  "platform": "instagram",
  "userId": "1000000003",
  "username": "example_chef",
  "url": "https://www.instagram.com/example_chef/",
  "followers": 100000,
  "search": "instagram: creators who list an email, in United States, 10,000 to 500,000 followers, last post within 30 days",
  "rank": 3,
  "source": "report",
  "capturedAt": "2026-01-10T09:00:00.000Z",
  "emails": ["chef@example.com", "talent@example.com"],
  "notAnEmail": 0,
  "unreadableContacts": 0,
  "reportError": null
}
```

| Record | What it means |
| --- | --- |
| `emails` is `null`, `reportError` is `null` | The account is a candidate. No report was bought, because nobody picked it |
| `emails` has addresses | The report lists them. They are in the contact list |
| `emails` is `[]` | No address is available. Do not infer one. The account is not in the contact list, and the record is deleted with the others |
| `notAnEmail` is above 0 | The report lists email contacts whose value is not a clear address. Nothing is taken from them |
| `unreadableContacts` is above 0 | The report lists contacts the tool cannot read, such as one with no `type`, or an email contact with no `value`. They are left out |
| `reportError` is set | The text says why the report could not be bought. The same command tries again unless `reportRefused` is `true` |

## The endpoints

| Call | What it returns | Cost |
| --- | --- | --- |
| `GET /v1/user/info` | Your account. The tool reads `billing.credits`, and the call checks the token | Free |
| `GET /v1/{platform}/locations?query=&limit=` | The locations that match the text, each with the `id` search takes | Free |
| `POST /v1/{platform}/search` | Up to 15 creators a page who pass every filter in the body, with the total count | 0.01 credits per result |
| `GET /v1/{platform}/profile/{userId}/report` | The creator's full report. The tool reads `profile.contacts` | 1 credit |

`{platform}` is `instagram`, `tiktok` or `youtube`. Each call takes the header
`Authorization: Bearer <your token>`.

The calls and their costs live in [`src/modash/reads.ts`](./src/modash/reads.ts). Every request goes
through [`src/modash/client.ts`](./src/modash/client.ts), which holds the budget, the pacing, the
retries and the error handling.

## Step 1: filter for creators who list an email, plus location, follower range and last post

Search takes the creator filters inside `filter.influencer`. Four of them make the candidate list:

| Filter | What the API reference says | The tool sends |
| --- | --- | --- |
| `hasContactDetails` | If the creator has contact details. Each entry has a `contactType`, such as `email`, and a `filterAction`: `must`, `should` or `not` | Always `[{"contactType": "email", "filterAction": "must"}]` |
| `location` | Location ids from the locations endpoint, up to 20 | The id of `--location` |
| `followers` | A `min` and a `max`. The API rounds a value under 5,000 to the nearest 1,000, and above to the nearest 5,000 | `--followers`. A value off those steps is refused, so the range searched is the range typed |
| `lastposted` | When the creator last posted, in days, 30 or more | `--last-posted` |

The tool does not send `hasAudienceData`, so the API keeps its default, `true`: the search returns
only creators Modash holds audience data for. A report whose audience is not ready yet answers 503
`retry_later`, which the API reference says is not charged.

Search takes a location as a number, not a name. The locations dictionary is free:

```bash
curl "https://api.modash.io/v1/instagram/locations?query=united&limit=1000" \
  -H "Authorization: Bearer $MODASH_API_TOKEN"
```

```json
{
  "error": false,
  "locations": [
    { "id": 1001, "name": "United States", "title": "United States" },
    { "id": 1002, "name": "United Kingdom", "title": "United Kingdom" }
  ],
  "total": 2
}
```

The ids above are invented. `resolveLocation()` in [`src/locations.ts`](./src/locations.ts) takes a
location only when its title equals what you typed, upper and lower case aside. Anything else stops
the run and lists the titles the dictionary returned, because a wrong id is a search of the wrong
place with no error.

Each platform has its own dictionary, so the tool looks the title up on each platform it searches.

Then the search. The call below needs a token. With no token, `npm run find-example` prints the body
it sends, on its `call` lines:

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
        "lastposted": 30,
        "hasContactDetails": [{ "contactType": "email", "filterAction": "must" }]
      }
    }
  }'
```

```json
{
  "error": false,
  "total": 4,
  "lookalikes": [
    {
      "userId": "1000000001",
      "profile": { "username": "example_baker", "url": "https://www.instagram.com/example_baker/", "followers": 300000 }
    }
  ],
  "directs": [],
  "isExactMatch": true
}
```

The request uses the invented location id `1001`: put your own in its place. The response is one
invented creator, with fewer fields than a real one. A search result carries no address: the address
is in the report, step 3. `searchBody()` in [`src/search.ts`](./src/search.ts) builds the body.

## Step 2: page through the results

A search returns up to 15 results a page, sorted here by followers, largest first. `page` runs from
0 to 665. `--creators 20` needs two pages. The tool reads pages in order until it has the candidates
asked for.

A page that comes back short, empty, or with creators the tool already has, means one more page,
while the budget also covers that page and the reports of the picked creators. Paging stops
early when the search's `total` says no more results remain or at page 665. An empty page costs nothing and says nothing about the pages after it, so
the tool reads on. Each page still waits its 1.1 seconds, so a long run of empty pages takes time:
Ctrl-C stops it.

A search returns its results in two lists, `directs` and `lookalikes`. The API reference names both,
and prices a search at 0.01 credits per result. The tool counts the results in both lists, and reads
them as one list, `directs` first.

Calls run one after another, and each live call starts at least 1.1 seconds after the one before, so
a run sends less than one request a second. `GET /v1/user/info` returns your rate limits. On a 429
or a server error the tool waits and sends the call again: see "What can go wrong".

`collectEmails()` in [`src/collect.ts`](./src/collect.ts) is the method: the pages, then the
reports of the picked creators, one platform at a time.

## Step 3: pick creators, then read each address from the profile report

The search is a list of candidates, not a mailing list. `picksFrom()` in [`src/picks.ts`](./src/picks.ts)
reads the creators you name in `--pick`, and the tool asks for no other report.

The report holds a list of contacts, `profile.contacts`. Each contact has a `type`, such as
`email`, `instagram` or `youtube`, and a `value`. The call below needs a token. `find` does not
print the report: it prints the addresses it reads from it, on its `report` lines:

```bash
curl "https://api.modash.io/v1/instagram/profile/1000000003/report" \
  -H "Authorization: Bearer $MODASH_API_TOKEN"
```

```json
{
  "error": false,
  "profile": {
    "userId": "1000000003",
    "contacts": [
      { "type": "email", "value": "chef@example.com" },
      { "type": "email", "value": "talent@example.com" },
      { "type": "tiktok", "value": "https://www.tiktok.com/@example_chef" }
    ]
  }
}
```

The response above is invented and holds only the fields the tool reads. `emailsIn()` in
[`src/emails.ts`](./src/emails.ts) keeps the `email` contacts and reads the addresses in each value:

1. It puts the value in NFC form, so an accent typed as a separate mark joins its letter.
2. It drops a label in front. A label ends in a colon, such as `Email:` or `mailto:`, or in an arrow
   or an emoji, such as `Mail→ ` or `✉️`, at the start of the value or before a space.
3. It splits the value at spaces, zero-width spaces, commas, semicolons, slashes and bars.
4. It drops invisible characters at the edges of each part. A part that still holds one, such as an
   invisible joining character inside a name, is not read as an address.
5. It strips `<>`, brackets, a pair of quote marks (straight, curly or `« »`), a closing full stop,
   and anything from a `?` after the domain, as in `mailto:a@example.com?subject=hi`.
6. It puts each address in lower case and drops a repeat.
7. It checks the form of an address only: one `@`; before it, letters in any script, digits and the
   marks addresses use, with no dot at either end and no two dots in a row; after it, a domain of
   parts split by dots, none starting or ending with `-`, and a last part of two or more letters. It
   takes no address that starts with `=`, `+` or `-`, which a spreadsheet would read as a formula,
   and none that changes length in lower case, such as one with `İ`.

So an accent or a vowel sign, as in `मनोज@example.com`, stays part of the address, and
`me♥you@example.com` gives no address rather than `you@example.com`.

When any part of a value is not a whole address, as in `two words@example.com`, the tool takes
nothing from it and counts it in `notAnEmail`: a missing address is better than a wrong one that
looks right.

A contact the tool cannot read, such as one with no `type`, or an email whose `value` is not text,
is counted in `unreadableContacts`. The tool does not check that mail reaches the address.

When a report lists no email, the address is unavailable. The tool does not infer one, keeps no copy of
the report, leaves the account out of the contact list and counts it in the summary.

## Step 4: make one row per address across Instagram, TikTok and YouTube

`buildContactList()` in [`src/contact-list.ts`](./src/contact-list.ts) groups every address the
reports list by the address itself. An address that `@example_baker` lists on Instagram and on
TikTok is one row with both accounts on it. The contact list is built from the whole results file, so it
also holds the creators you picked on an earlier run of the same search, within the retention period.

Grouping by address is the only link the tool makes between accounts. It does not decide that two
accounts are one creator. When the evidence points another way, the row says so in `check`: several
accounts on one platform list the address, or the accounts that list it go by different handles.

`writeContactsCsv()` in [`src/csv.ts`](./src/csv.ts) writes the file. A cell that starts with `=`,
`+`, `-`, `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet does not run it as a formula. No address
in the list starts with one of these, so the email column is never changed.

## What it costs

| Run | Calls | Credits |
| --- | --- | --- |
| The example: 4, 2 and 1 results, then 6 picked reports | 6 lookups, 3 search pages, 6 reports | 6.07 |
| Candidates on one platform, no picks | 1 search page | 0.15 |
| Candidates on three platforms, 5 creators picked | 3 search pages, 5 reports | 5.45 |
| A shortlist of 500 creators on one platform, all picked | 34 search pages, 500 reports | 505.1 |

The last three rows are the most those runs cost when no page comes back short. A short page, or one
that repeats creators, means one more page, at up to 0.15 credits.

The report is where the credits go: a report costs 1 credit, also when no address is
available. Retrieve only the reports necessary for your defined, lawful purpose. Location lookups and `GET /v1/user/info` are free, and a search that returns nothing costs nothing.

## What can go wrong

The common ones first:

- **No token.** The commands run in mock mode. An empty `MODASH_API_TOKEN`, or one still written as `${NAME}`, counts as no token.
- **A wrong token.** The placeholder `your-token-here`, or a token the API refuses (HTTP 401), stops the run before anything is bought, with exit 2. Copy your token again from [marketer.modash.io/developer](https://marketer.modash.io/developer) into `.env`.
- **The placeholder with `--mock`.** `--mock` does not read the token, so the run goes ahead in mock mode. Without `--mock`, the placeholder and a malformed token are refused.
- **`--followers 0+`.** A floor of 0 with no top is no range, so the tool sends no `followers` filter.
- **A budget too small for one report.** The run does not start when picked creators still need a report and `--max-credits` cannot pay for the next search page and one report, 1.15 credits, or one report when the pages are saved. Nothing is spent.
- **A token with a space or a line break inside.** The run does not start, and the message names `MODASH_API_TOKEN` without showing its value. A space or line break at either end is trimmed.
- **No credits left.** The run stops with `not_enough_credits` and prints what it spent. Top up, then run the same command again.
- **A search that matches nobody.** The API may answer `no_result`. The tool reads it as no results: it costs nothing, and the run goes on to the next platform.
- **A location not found.** The run does not start. Run `npm run locations -- <platform> <text>` and copy a title in full. In mock mode only the three invented places exist, and the error lists them.
- **A report with no address.** See step 3. It is still charged.
- **A picked creator who is not among the candidates.** The run says which, buys no report for it and exits 1. Check the handle, or raise `--creators` to list more candidates.
- **A pick that is not `platform:handle`**, or that names a platform the command does not search, is refused before anything is sent.

The rest:

- **A lookup that returns 1,000 places.** The list may be cut off before the title you typed, so the tool says so rather than that the place is missing. Type more of the name.
- **A location the dictionary lists twice under one title.** The tool cannot tell them apart by title, so the run does not start and it lists both ids.
- **A platform given twice, an option given twice, an unknown option, an option with no value, or a value that starts with a dash** is refused before anything is sent. A value that starts with a dash is read as an option, so the tool asks for the `--option=value` form.
- **A number not in plain digits,** such as `0x10` or `1e3`, is refused by `--creators`, `--max-credits` and `--last-posted`. `--followers` also reads commas as thousands separators.
- **A follower value the API would round**, such as `12000`, and a `--last-posted` under 30, are refused before the run starts. The follower error names the two nearest values the API keeps. A follower count or day count too large to send as an exact whole number is refused too.
- **Results left out of a page,** below, or a page that comes back short or empty. The tool reads the next page while the budget covers it and the reports still to buy.
- **Paging that stops early:** the search's `total` says no more results remain, the search reaches page 665, or the budget is short. The tool buys the reports of the picked creators it found, and says the search stopped with fewer creators than `--creators`. When the budget stops it, the run exits 1, and the last lines give the command to carry on. The rerun reads the saved pages for free and starts at the next page, so the same budget gets further each time.
- **A result with no `userId`,** or one that is only dots, which no report URL can carry. It is left out, because no report can be asked for it, and the summary counts it. It is still charged as a result.
- **A result with no profile link.** Its place in `profile_urls` says `none`, so the links still line up with `accounts`.
- **A result the tool cannot read,** such as a follower count that is not a number. It is left out, the summary counts it, and the rest of the page is kept. It is still charged as a result.
- **A creator returned twice** on one search. The second copy is left out and the summary counts it. It is still charged as a result.
- **A page with results beyond the reported total.** The tool counts the returned results and stops with `unexpected_response` before buying reports.
- **More than 15 results on one page.** The tool counts all of them against the budget and stops, because its cost plan rests on 15 a page.
- **An answer that is not a page of results,** such as one with no `total`. The tool stops with `unexpected_response` and does not read it as an empty page. The credits set aside for the call stay counted, because the tool cannot tell what it cost.
- **An email contact that is not a clear address,** such as a sentence, or `two words@example.com`, which could be read as `words@example.com`. Nothing is taken from it, and it is counted in `notAnEmail`.
- **A contact in a report the tool cannot read,** such as one with no `type`, or an email contact with no `value`. It is left out and counted.
- **A missing or mismatched `profile.userId`.** The tool stops with `unexpected_response` before it saves contacts under the wrong account.
- **A malformed contact list.** If the report includes `contacts`, it must be a list. A value of `null` stops the run. An omitted field means there are no contacts.
- **A location entry with no id or no title.** `locations` leaves it out and says how many.
- **One address written two ways,** such as `Baker@Example.com` and `baker@example.com`. Both become `baker@example.com`, one row.
- **An output folder the tool cannot write to.** The run does not start, and nothing is spent.
- **A file that cannot be written mid-run.** If the results file fails after a paid call, the run stops and prints what it spent. If only `output/reports/` fails, the tool warns, and the address is still in the results file. If the contact list fails, the tool warns, exits 1, and the addresses are still in the results file.
- **HTTP 503 `retry_later` on a report.** The API reference says the request is not charged and to try again in a few hours. The tool notes it on the creator, goes on, and says so at the end. It does not count toward the three failures in a row. The note stays on the creator until a rerun asks again, so `estimate` counts it as a report that failed last time.
- **HTTP 503 `retry_later` on a search page.** The API reference says the request is not charged. The tool does not send the page again in this run. The run stops, exits 1, and the last lines say to try again in a few hours.
- **A report the API refuses,** with an error in the 400s other than 401, 402, 403 or 429, or a 403 whose code is about that one account. It is an answer, so the count of failures in a row starts again. The creator is left out of the contact list and listed at the end, apart from the reports a rerun can get. Only a refusal whose code is about the account is saved and skipped on later runs. Any other refusal keeps the exit code at 1.
- **Two runs at once.** The second stops with exit 2 and names `output/run.lock`. If no run is going, delete the file.
- **A rate limit or a server error (HTTP 429, 500 or 503, or any status with the code `internal_server_error` or `request_timeout`).** The tool waits and sends the call again, five attempts in all. It waits as long as a `Retry-After` header asks, if the answer has one, at most 60 seconds, or 3, 6, 9 then 12 seconds when it has none.
- **A call that still fails after the last attempt.** The tool counts nothing against the budget for it. The API's [error handling guide](https://help.modash.io/en/articles/14035652-api-error-handling) says failed requests are not billed, and the [root README](../../README.md#budget-for-credits-before-you-write-a-loop) says the same of server errors (5xx).
- **HTTP 502 or 504, or a page that is not JSON.** In HTTP, 502 and 504 mean a gateway or proxy got no valid answer from the server behind it, so the call may still have run. A free lookup that answers 502 or 504 is sent again; one that is not JSON stops the run, after the retries a 500 or 503 gets. A paid call is treated like a timeout, below. A non-JSON 401, 402 or 403 stops the run and releases the reserved credits. A 429 says the call was not run, so it is sent again whatever its body.
- **A timeout or a dropped connection.** The tool cannot tell a request that failed from a call that ran and lost its answer on the way back. A free lookup is sent again. A paid call is not sent again in that run, and its highest possible cost stays counted against the budget. This is stricter than the root README, which calls a timeout free to retry.
- **`up to Y more for calls that got no clear answer`.** The run ends with this after a timeout or a dropped connection on a paid call. The next line gives `billing.credits` from `GET /v1/user/info` before and after the run. Compare the change with the credits of the answered calls, then run again. Anything else that uses the same token during the run changes the balance too.
- **A file in `output/reports/` that is not a report the tool kept for that creator.** It is deleted with a warning. The report is bought again only if the run asks for it and the results file holds no addresses for that creator.
- **A results line the tool cannot read.** A last line a crash cut short is moved to `<results file>.rejected`, so every line of the results file is a record. Any other line it cannot read, such as one edited by hand, stays in the file and is ignored. A record with no capture date is deleted, because its age is unknown.
- **Old addresses.** A creator can change or remove the address they list. The tool keeps a copy for the retention period only: see Retention above. When a creator objects or asks you to remove them sooner, delete `output/` and every copy you made, and add them to your own suppression list.

## Files

| Path | What it is |
| --- | --- |
| `src/collect.ts` | The method on one platform: read the pages, then buy the report of each picked creator |
| `src/picks.ts` | The creators a person picked with `--pick` |
| `src/retention.ts` | The retention period: what is past it, and its deletion |
| `src/search.ts` | The options as typed, and the search body they become |
| `src/locations.ts` | Turning the location title into each platform's id |
| `src/emails.ts` | Reading the addresses from a report |
| `src/contact-list.ts` | One row per address, with every account that lists it and what to check |
| `src/csv.ts` | Writing the contact list as a CSV file |
| `src/creators.ts` | One line of the results file: one account |
| `src/modash/reads.ts` | The four Modash calls the tool makes, with their costs |
| `src/modash/` | The HTTP layer: client with budget, pacing and retries, response schemas, errors, mock transport |
| `src/run.ts`, `src/cli.ts` | The order of a run: checks, the lock, the search on each platform, the contact list, the last lines |
| `src/progress.ts` | The saved pages of each search, and what each platform still has to buy |
| `src/estimate.ts` | The offline `estimate` command |
| `src/files.ts` | The file names and lock of each mode: with a token, mock and example |
| `src/args.ts` | The command line: what was typed, what is wrong with it, and the input of a run |
| `src/interrupt.ts` | Ctrl-C: stop after the call in progress, or at once on a second press |
| `src/run-lines.ts` | The lines a run prints: its plan, each page and report, the totals and the cost |
| `src/store.ts` | The results file: one line per account, resume |
| `src/lock.ts` | The lock file that keeps a second run off the output files |
| `src/report-cache.ts` | The kept reports in `output/reports/`, each with the id of its creator |
| `src/config.ts` | The environment variables: token, credit budget and retention period |
| `src/platforms.ts` | The three platforms |
| `src/numbers.ts` | Rounding credits, printing counts, and telling plain digits from other number forms |
| `src/reason.ts` | The message of anything thrown, for warnings and errors |
| `fixtures/demo-creators.json` | What `find-example` and `--mock` answer from: invented creators and locations |
| `sample-output/` | What `find-example` prints, and the creators file and contact list it writes |
| `test/` | Offline tests: `npm test` |
