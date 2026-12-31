# Track every post from a creator list

Start with a CSV of creators you already work with: a platform and a handle per row. Get one record
per post, with its likes, comments and views kept up to date, using the feed endpoints of the
[Modash RAW API](https://www.modash.io/influencer-marketing-api/raw).

A small command-line tool. It pulls each creator's older posts once, checks each creator for new
posts at the rate you set, reads recent posts' numbers again for a week, and picks out the posts
that carry your campaign's hashtag, mention or keyword. It keeps links and metadata, never the images
or videos, and deletes each post after a retention period. Every page of a feed is 1 request.

Retain only necessary, permitted content metadata and metrics, with source, capture date, authorized
purpose, retention deadline and deletion/refresh rules.

## Try it with no token

Node.js 24 or later.

```bash
cd projects/track-creator-posts
npm install
npm run track-example
```

`track-example` needs no token and sends nothing. It runs the whole method on the invented list in
`creators.example.csv`, answered from invented creators (`fixtures/demo-feeds.json`) in the shape
the API returns. It pulls history, checks again as if two days had passed, then searches what it
stored. Each `call` line is a request a run with a token makes. It reads no environment variable,
and runs on a fixed budget of 100 requests. It prints:

```
track-example: mock mode. The creators and posts are invented, no token is read and nothing is sent.
creators.example.csv: 5 rows, 4 creators to track: 2 instagram, 1 tiktok, 1 youtube (1 duplicate)

$ npm run pull-history -- creators.example.csv --max-pages 2        (as if run on 2026-01-10 09:00 UTC)
History for 4 creators, up to 2 pages each: at most 8 requests. A request sent again after a 429 or a server error counts on top. This run may send 100.
call  GET /v1/raw/ig/user-feed?url=@example_baker  (1 request)
call  GET /v1/raw/ig/user-feed?url=@example_baker&after=3  (1 request)
instagram  @example_baker            2 pages   6 new, 0 read again
    stopped at 2 pages, with older posts left to read. Raise --max-pages to carry on from there.
call  GET /v1/raw/tiktok/user-feed?url=@example_runner  (1 request)
tiktok     @example_runner            1 page   3 new, 0 read again
call  GET /v1/raw/youtube/uploaded-videos?url=https://www.youtube.com/@example_techreviews  (1 request)
youtube    @example_techreviews       1 page   2 new, 0 read again
call  GET /v1/raw/ig/user-feed?url=@example_newcomer  (1 request)
instagram  @example_newcomer          1 page   0 new, 0 read again
    the feed came back with no posts. The next pull-history asks again.
Pulled history for 4 creators: 11 new posts, 0 read again.

$ npm run check -- creators.example.csv        (as if run on 2026-01-12 09:00 UTC)
4 creators due, 1 to 3 pages each: 4 to 12 requests. A request sent again after a 429 or a server error counts on top. This run may send 100.
call  GET /v1/raw/ig/user-feed?url=1000000001  (1 request)
call  GET /v1/raw/ig/user-feed?url=1000000001&after=3  (1 request)
instagram  @example_baker            2 pages   1 new, 5 read again
call  GET /v1/raw/tiktok/user-feed?url=7000000000000000001  (1 request)
tiktok     @example_runner            1 page   1 new, 2 read again
call  GET /v1/raw/youtube/uploaded-videos?url=https://www.youtube.com/@example_techreviews  (1 request)
youtube    @example_techreviews       1 page   0 new, 2 read again
call  GET /v1/raw/ig/user-feed?url=@example_newcomer  (1 request)
instagram  @example_newcomer          1 page   0 new, 0 read again
    the feed came back with no posts.
Checked 4 creators: 2 new posts, 9 read again.

$ npm run find -- "#examplebrand" @examplebrand
2026-01-11  instagram  @example_baker           likes 1,000, comments 10, views -   #examplebrand @examplebrand
    https://www.instagram.com/p/EXAMPLE008/
2026-01-08  tiktok     @example_runner          likes 10,000, comments 100, views 150,000   @examplebrand
    https://www.tiktok.com/@example_runner/video/7300000000000000003
2026-01-06  instagram  @example_baker           likes 12,000, comments 120, views 60,000   #examplebrand
    https://www.instagram.com/p/EXAMPLE006/
2025-12-20  instagram  @example_baker           likes 9,000, comments 90, views -   @examplebrand
    https://www.instagram.com/p/EXAMPLE004/
4 of 13 stored posts match #examplebrand or @examplebrand. Written to output/mock-campaign-posts.jsonl.

This was mock mode: nothing was sent. A run with a token sends 10 requests for this, one per "call" line.
```

The mock pages hold 3 posts so the example shows paging. The API's page sizes are in
[the endpoints table](#the-endpoints). The same output is saved in `sample-output/track-example.txt`,
with the posts and the campaign posts it stored beside it, so you can read it without installing anything.

No API access yet? [Request an intro to the Modash API](https://www.modash.io/influencer-marketing-api?utm_source=github&utm_campaign=api_cookbook).

## Run it on your list

Your file is a comma-separated CSV with a header row and the columns `platform` and `handle`. A third
column, `check_every_hours`, is optional. Other columns are ignored. `platform` is `instagram`,
`tiktok` or `youtube`. `creators.example.csv` shows the format: copy it to `creators.csv` and put
your own creators in.

A token comes from [marketer.modash.io/developer](https://marketer.modash.io/developer),
and the feed endpoints need the RAW API on your plan.

```bash
npm run estimate -- creators.csv                       # no token: the requests your list takes
cp .env.example .env                                   # then uncomment MODASH_API_TOKEN in .env and set it
npm run pull-history -- creators.csv --max-pages 5     # once: each creator's older posts
npm run check -- creators.csv                          # on a schedule: new posts, and recent numbers again
npm run find -- "#yourcampaign" @yourbrand             # any time: the campaign posts in what is stored
npm run delete-expired                                 # daily: deletes stored posts past the retention period
```

Setting `MODASH_API_TOKEN` in your shell works too. With no token set, `pull-history` and `check` run in
mock mode and say so on their first and last line: nothing is sent, and the answers come from the
invented creators. A mock run starts over each time and prints no `call` lines. Resume, the check
schedule and numbers read again show only in `track-example`, or with a token.

| Option | Command | What it does |
| --- | --- | --- |
| `--max-pages <n>` | `pull-history` | The most pages to read per creator, over every run. 10 by default. |
| `--max-pages <n>` | `check` | The most pages to read per creator in one check. 3 by default. |
| `--max-pages <n>` | `estimate` | The pages per creator the history line counts. 10 by default. |
| `--since <yyyy-mm-dd>` | `pull-history` | Stop once a page holds nothing newer than this date. |
| `--every <hours>` | `check`, `estimate` | Hours between checks for a creator whose row has no `check_every_hours`. 24 by default. |
| `--update-days <n>` | `check` | Read a post's numbers again until it is this many days old. 7 by default. |
| `--all` | `check` | Check every creator now, due or not. |
| `--pages-per-check <n>` | `estimate` | Pages one check reads. 1 by default. |
| `--max-requests <n>` | `pull-history`, `check` | Most requests this run may send. `MODASH_REQUEST_BUDGET` by default, or 100. For `check`, at least 4 times `--max-pages`. |
| `--mock` | `pull-history`, `check`, `find`, `delete-expired` | Answer from the invented creators, with no token and no network. On by default for `pull-history` and `check` when no token is set. For `find`, search the mock run's posts file in place of `output/posts.jsonl`; a token does not change which file `find` reads. The only switch for mock mode: there is no environment variable for it. |

- **Validation first.** Before anything is sent, the tool reads the whole file, every option and the environment variables. If one is wrong, the run does not start, and it lists the problems it found together. Spaces around `MODASH_API_TOKEN` are trimmed. A token with a space or a line break inside stops the run, and the message names the variable, never its value.
- **What is sent.** Each handle is trimmed and put in lower case; a leading `@` in the file is optional. Blank rows are skipped. A creator listed twice is tracked once, at the first row's `check_every_hours`. A row the tool cannot use stops the whole run before anything is sent: up to 20 such rows are listed with their line number and what to fix. Fix or remove them, then run the command again.
- **Budget.** Every request the tool sends counts against `--max-requests`, a retry included. Before it starts, the run prints the most requests it can send. It stops before the request that would go over. `check` starts a creator only when the budget left covers `--max-pages` pages sent four times each, so the budget never cuts a check off partway, which would mean paying for its pages again. For the default 3 pages, `--max-requests` must be 12 or more.
- **Results** go to `output/posts.jsonl`, one record per post, and `output/creators.jsonl`, one record per creator with what the tool remembers about it. During a run the tool adds a line each time it reads a post or a creator; the next `pull-history` or `check` starts by rewriting both files to the latest line each. `find` only reads them.
- **Retention.** A post is deleted when its numbers were last read `OUTPUT_RETENTION_DAYS` days ago or more, by its `updatedAt`: 30 days by default, 1 to 365. `pull-history` and `check` delete such posts before they send anything, and so does `npm run delete-expired`, which needs no token. `find` never lists one. The tool deletes only when one of these runs, so put `delete-expired` on a daily schedule. The last search's results go with the first deleted post: run `find` again. A creator with no stored post and no check in that time is forgotten too.
- **Set the period** to what your purpose, your terms and the source allow. Keep historical measurements only while the applicable source-specific retention, purpose and access requirements allow. Some sources set a short limit: YouTube API data, for example, is subject to applicable 30-day refresh/deletion rules.
- **Mock files.** Every mock run writes `output/mock-posts.jsonl` and `output/mock-creators.jsonl` and starts them over each time. Its last line says how many requests a run with a token sends for the same work, also when it stops early.
- **Resume.** After a budget stop or Ctrl-C, handle failed rows separately and resume with the remaining unfinished rows. `pull-history` continues from its saved cursor. `check` skips creators it finished in this interval.
- **Ctrl-C.** `pull-history` lets the request in progress finish, retries included, and stores its page. `check` finishes the creator in progress, so no page is read twice. Then the run stops and prints what it sent. Press Ctrl-C again, a second or more later, to stop at once.
- **One run at a time.** `pull-history`, `check` and `track-example` hold `output/run.lock` for the whole run, or `output/mock-run.lock` in mock mode, so two runs never write the same files. The file holds the run's process id and start time, and is removed when the run ends, also after an error or Ctrl-C. A second run while the first is going stops with exit 2 and names the file. If the run named in the file is no longer alive, the next run takes the lock over and says so.
- **Keep the output private.** `output/` holds creators' posts, captions and numbers next to your list, and a run prints handles in the terminal. `output/` is gitignored. Do not commit, share or screen-record either.
- **Errors.** An invalid token (`api_token_invalid`), a refused token (HTTP 401 or 403), a low balance (`not_enough_credits`) or a plan without the endpoint (`feature_not_available`) stops the run. Fix that problem first. Follow the advice for each failed row separately before you resume with the remaining unfinished rows. If the API refuses the account itself, fix the handle or remove the row.
- **Outages.** Three creators in a row with no answer, a 429 or a server error stop the run.
- **Exit codes.** 0 when every creator finished, 1 when one failed or the run stopped early, 2 when the run did not start, 130 after Ctrl-C. `find` exits 0 when no posts are stored yet, and says so.

`npm test` runs the tests offline, with no token and no network.

## What you get

One record per post in `output/posts.jsonl`. `platform`, `handle` and `postId` together are its key,
so a post that two creators on your list share has a record under each.

```json
{
  "platform": "instagram",
  "handle": "example_baker",
  "postId": "3000000000000000008",
  "url": "https://www.instagram.com/p/EXAMPLE008/",
  "postedAt": "2026-01-11T18:00:00.000Z",
  "caption": "New sourdough tin from @examplebrand. #examplebrand #ad",
  "tagged": [],
  "likes": 1000,
  "comments": 10,
  "views": null,
  "source": "Modash RAW API feed",
  "firstSeenAt": "2026-01-12T09:00:00.000Z",
  "updatedAt": "2026-01-12T09:00:00.000Z"
}
```

| Field | What it means | Suggested rule |
| --- | --- | --- |
| `handle` | The creator's handle as your list has it, in lower case | Join posts back to your list on `platform` and `handle` |
| `likes`, `comments`, `views` | The number the feed last returned. `null` when it has never returned one | Treat `null` as unknown, not as 0 |
| `postedAt` | When the post went up. `null` on YouTube, where the tool reads no post time | For YouTube, use `firstSeenAt` as the earliest time you knew of the video |
| `firstSeenAt`, `updatedAt` | When the tool first stored the post, and when it last read its numbers | `updatedAt` is the capture date. Delete every copy of the post, in your own tables too, once it is past your retention period |
| `source` | Where the record was read | Keep it with every copy |
| `tagged` | Accounts tagged on an Instagram post | `find` matches an `@mention` against these as well as the caption |

A text file keeps the example small. In your own product this is a table with a unique key on
`platform`, `handle` and `postId`, written with an insert-or-update. Add the purpose you keep each post
for and its deletion date, and apply refresh and deletion the same way in every table that holds a copy.

## The endpoints

| Call | What it returns | Cost |
| --- | --- | --- |
| `GET /v1/raw/ig/user-feed?url=<handle or user id>` | An Instagram account's posts. 12 posts on the page. Next page: `after=<end_cursor>` while `more_available` is true | 1 request per page |
| `GET /v1/raw/tiktok/user-feed?url=<handle or user id>` | A TikTok account's posts. The number per page is not fixed and may vary per user. Next page: `after=<maxCursor>` while `hasMore` is true | 1 request per page |
| `GET /v1/raw/youtube/uploaded-videos?url=<channel page URL>` | A list of 30 uploaded videos with a limited list of details, by date in descending order by default. Next page: `after=<cursor>` | 1 request per page |

Each call takes the header `Authorization: Bearer <your token>`. The RAW API is billed per request,
not per credit: your allowance is tracked as RAW API requests, separate from Discovery credits
([pricing](https://www.modash.io/influencer-marketing-api/pricing)). `GET /v1/user/info` returns
your RAW API request count as `billing.rawRequests`.

The three calls are in [`src/modash/feeds.ts`](./src/modash/feeds.ts), which also turns the three
response shapes into one post shape. Every request goes through
[`src/modash/client.ts`](./src/modash/client.ts), which holds the budget, retries and error handling.

## Step 1: read a creator's posts by handle

A feed request needs your API token and the creator's handle, nothing else.

```bash
curl -G "https://api.modash.io/v1/raw/ig/user-feed" \
  -H "Authorization: Bearer $MODASH_API_TOKEN" \
  --data-urlencode "url=@example_baker"
```

```json
{
  "items": [
    {
      "pk": "3000000000000000008",
      "code": "EXAMPLE008",
      "taken_at": 1768154400,
      "caption": { "text": "New sourdough tin from @examplebrand. #examplebrand #ad" },
      "like_count": 1000,
      "comment_count": 10,
      "user": { "pk": "1000000001", "username": "example_baker" },
      "usertags": { "in": [] }
    }
  ],
  "more_available": true,
  "end_cursor": "3"
}
```

The response above is one invented post, with fewer fields than a real one. TikTok's feed returns
`user_feed.items` with `id`, `desc`, `createTime`, `author` and `stats`. YouTube's returns
`videos_list.videos` with `video_id`, `title` and `views`.

`url` takes a handle or a user id on Instagram and TikTok. The first read of a creator goes by
handle. Once a post under that handle has shown the account's id (`user.pk`, or `author.id` on
TikTok), `accountOf()` in [`src/track.ts`](./src/track.ts) sends the id, so a creator who changes
handle stays tracked.

The tool then tells you the new handle, and keeps the posts under the handle in your list.

## Step 2: pull each creator's older posts once

`npm run pull-history -- creators.csv` reads each feed from the top, page after page, and stores
every post. It stops for a creator when the feed ends, when `--max-pages` are read, or when a page
holds nothing newer than `--since`. A feed counts as ended when it gives no cursor for a next page,
gives back the cursor it was sent, or returns only posts the run has already read.

```bash
curl -G "https://api.modash.io/v1/raw/ig/user-feed" \
  -H "Authorization: Bearer $MODASH_API_TOKEN" \
  --data-urlencode "url=@example_baker" \
  --data-urlencode "after=3"
```

History is the part of the job whose size you choose. Each page is 1 request, so 10 pages for each
of 100 creators is 1,000 requests at most. `pullHistory()` saves the cursor after every page. A
run stopped by the budget or by Ctrl-C carries on from that page, and a rerun with a higher
`--max-pages` reads further back without reading the first pages again.

## Step 3: set how often to check each creator

`npm run check -- creators.csv` reads the feeds of the creators who are due. Put the hours between
checks in `check_every_hours`, per row, or leave it blank to use `--every`:

```csv
platform,handle,check_every_hours
instagram,example_baker,6
tiktok,example_runner,24
youtube,example_techreviews,
```

Run `check` from a scheduler as often as your fastest row, such as once an hour from cron:

```
0 * * * * cd /path/to/track-creator-posts && npm run --silent check -- creators.csv >> output/check.log 2>&1
```

Each run skips the creators whose interval is not up yet, so it sends requests only for the rest. A
creator counts as due 5 minutes before the interval is up, because a scheduler does not start two
runs exactly an interval apart. A check costs at least 1 request per creator, also when nothing new
was posted.

A run stops at `--max-requests`, 100 by default. Scheduled runs retry failed rows unless you remove
them from the CSV. Fix any problem that stopped the whole run first. Handle failed rows separately
before you continue with the remaining unfinished rows.
The log goes in `output/` because it lists handles, and `output/` is gitignored.

## Step 4: store each post once and update its numbers for a week

A check reads a feed from the top. `storePage()` gives a post it has not seen a new record, and
writes the numbers of a post it has seen over the stored ones. A number, a caption or tags the feed
no longer returns keep their stored value; an empty caption or tag list counts as not returned.

The check stops when the last post on a page was already stored and is older than `--update-days`
or has no date. It follows an empty page's next cursor up to `--max-pages`.

If a later request fails, the next check starts at the top to catch new posts. Posts first seen
during the unfinished check do not stop it. If recovery reaches `--max-pages`, the next check waits
for the usual interval. A higher `--max-pages` lets you continue immediately if it fits your budget.
`--max-requests` must cover four attempts per page, so the default of 100 allows up to 25 pages.
Each page you read again costs another request.

So a post's likes, comments and views are read again on every check for its first 7 days, and after
that only while it is still on a page the check reads. Set `--update-days 0` to read numbers only
on the pages that hold new posts.

When a post becomes private or is removed, the feed stops listing it. If a check reads past the time of
a stored post and the feed did not list it, `removeGone()` deletes the record.

`sample-output/posts.jsonl` is the example's posts file after the rewrite a run starts with (see
Results above): 13 posts, one line each.

## Step 5: find campaign posts in each creator's own feed

`npm run find -- "#examplebrand" @examplebrand "sourdough tin"` sends nothing and needs no token. It reads
`output/posts.jsonl`, or `output/mock-posts.jsonl` with `--mock`, and lists the posts that match at least one term, newest first, and writes them
to `output/campaign-posts.jsonl` (`output/mock-campaign-posts.jsonl` with `--mock`) with a `matched` field. Put a hashtag in quotes: a shell reads a
bare `#` as the start of a comment.

| Term | Matches |
| --- | --- |
| `"#examplebrand"` | The hashtag in the caption, as a whole tag: not `#examplebrandsale` |
| `@examplebrand` | The mention in the caption, as a whole handle, or the account tagged on an Instagram post |
| `"sourdough tin"` | The words anywhere in the caption |

Upper and lower case are the same. On YouTube the caption is the video's title, the one text field
the tool reads from the list. A post that two listed creators share is listed once under each. `termOf()` in [`src/campaign.ts`](./src/campaign.ts) holds the three rules.

## Step 6: work out the monthly cost from list size and check rate

`npm run estimate -- creators.csv` makes no API call. For the example list it prints:

```
creators.example.csv: 5 rows, 4 creators to track: 2 instagram, 1 tiktok, 1 youtube (1 duplicate)
Every page of a feed is 1 request.
History pull, once: up to 10 pages per creator, so at most 40 requests.
Checks, at the rate in check_every_hours, or every 24 hours where a row has none: 7 checks a day.
At 1 page per check that is 7 requests a day, about 210 in a 30-day month.
A check reads at least 1 page, also when nothing new was posted. It reads more when a creator posted more than a page since the last check, or has posts inside the update window past the first page.
```

The monthly number is creators, times checks a day, times pages per check, times 30. List size and
check rate set it; how much the creators post only matters when one check needs a second page.

## What it costs

| Job | Requests |
| --- | --- |
| The example: history for 4 creators, then one check | 10 |
| History for 100 creators, 10 pages each at most | 1,000 at most, once |
| 100 creators checked every 24 hours, 1 page per check | 100 a day, about 3,000 a month |
| 100 creators checked every 6 hours, 1 page per check | 400 a day, about 12,000 a month |

Requests run one after another, and each starts at least 1.1 seconds after the one before, to stay
under a limit of 1 request a second. `GET /v1/user/info` returns your rate limits. What a request
costs in money depends on your plan: see the
[pricing page](https://www.modash.io/influencer-marketing-api/pricing).

## What can go wrong

- **A row the tool cannot use.** A platform other than the three, a profile link or a name with spaces in `handle`, a YouTube channel id in place of the handle, or a `check_every_hours` that is not a number above 0. The run does not start and lists each such row with its line number. Fix or remove those lines, then run the command again.
- **`MODASH_API_TOKEN must be one line with no spaces`.** The token was pasted with a line break or a space inside it. Set it again as one line. The tool never prints the value.
- **A handle the API does not find.** The creator is listed as failed, with a line that says to fix the handle or remove the row: a rerun fails the same way, and each try is a request.
- **A creator who changes handle.** On Instagram and TikTok the tool tracks by account id once it knows it, and tells you the new handle. Leave the row as it is: a row with a new handle is a new creator to the tool, with its history pulled again. This tool asks YouTube by the channel's handle, so a renamed channel fails until you update the row.
- **An account id the API refuses.** The creator is listed as failed on every run. The tool does not go back to the handle by itself, because a handle can pass to another account. To start that creator again from its handle, delete its line in `output/creators.jsonl`.
- **A handle that passes to another account during a history pull.** `pull-history` does not store the page, says so, and reads that creator again by its id on the next run.
- **Feed order.** The tool assumes each feed is ordered newest first. The reference states that order for YouTube and does not state one for Instagram or TikTok.
- **YouTube dates.** The tool does not use the list's `time` and `published_ago` strings as a post time, so `postedAt` is `null` and `--since` does not stop a YouTube pull. A stored video is read again only while it is on a page the check reads.
- **YouTube numbers.** `likes` and `comments` are `null`. Shorts and live streams have their own endpoints, which this project does not call.
- **The note `read 3 pages and the last one still held new or recent posts`.** The check reached `--max-pages` before it reached a stored post. Raise `--max-pages`, check that creator more often, or run `pull-history`. A creator checked for the first time with no history pulled reads up to `--max-pages` pages.
- **HTTP 429, 500, 502, 503 or 504.** The tool waits as long as the answer's `Retry-After` header asks, at most 60 seconds, or 3, 6, then 9 seconds when there is no such header. Then it tries again, four attempts in all. Each attempt counts against `--max-requests`, on top of the pages the run said it would read. If the last one fails, the creator is listed as failed.
- **A timeout or a dropped connection.** A request waits up to 90 seconds. The tool cannot tell a request that failed from one that ran and lost its answer on the way back, so it does not send it again in that run. The creator is listed as failed, and the next run asks again.
- **The last line says `of which N got no answer`.** The run ends with this after a timeout or a dropped connection. A run with a token reads `billing.rawRequests` from `GET /v1/user/info` before its first request, and again at the end when a request got no answer, then prints both numbers. That call is free and does not count against `--max-requests`. Compare the change with the requests sent to see whether the API counted the ones with no answer. Anything else that uses the same token during the run changes the count too.
- **The note `the feed came back with no posts`.** The API answered with an empty feed. `check` counts the creator as checked and asks again when next due. When the empty page is the whole feed, `pull-history` saves nothing for the creator and asks again on its next run.
- **An entry the tool cannot read.** A feed entry that has no post id is skipped, and the creator's line says how many were. A number of an unexpected type, or a post time that is 0 or not in seconds, reads as missing: a stored post keeps its last value, and a new post gets `null`.
- **A post that is deleted or made private.** A check deletes its record when the post is newer than the last post the check read and the feed did not list it. A post further back, or one with no time, such as a YouTube video, is not looked for: its record is not read again, and goes at the end of the retention period. If the feed leaves out a post by mistake, a later check stores it again as new. If the whole account is gone, the API refuses it: remove the row, and `delete-expired` deletes the posts in time. To delete them at once, take the creator's lines out of `output/posts.jsonl` and `output/creators.jsonl`.
- **History that has expired.** While a creator is still checked, `pull-history` does not read old pages again. To pull that history again, delete the creator's line in `output/creators.jsonl`.
- **A post from another account in a creator's feed.** Every post a feed returns is stored under the creator whose feed returned it. A post in two listed creators' feeds is stored twice, once under each.
- **A campaign post `find` misses.** `find` reads captions, Instagram tags and YouTube titles. A post with no hashtag, mention or keyword in them is not found.
- **A request with a cursor the API refuses.** Both `pull-history` and `check` start that creator from the newest page on the next run. Each page read again costs another request. Try once with just that row in a separate CSV. If it fails again, leave the row out of scheduled runs while you investigate. The tool does not pause it for you.
- **A line the tool cannot read.** A line cut off by a crash, or edited by hand, stays in the file and is ignored. A post on it is stored again when a feed next returns it. A creator on it goes back to its last whole line, so the page read since then is read again. With no whole line, the creator starts over: history from the newest page, and checked as new.
- **`Another run ... is using the output files`.** A run already holds the lock: wait for it to end. If no run is going, for example after the machine restarted, delete the lock file the message names and run the command again. A scheduler that starts `check` while the last one is still going gets this message and exit 2, and the next scheduled run goes on as usual.
- **A run stopped partway.** Every answered page is already stored. Follow the advice for each failure before you restart. Each run starts with the full budget.
- **A handle mock mode does not know.** Mock mode answers only for the invented creators in `fixtures/demo-feeds.json`. A row with any other handle stops a mock `pull-history` or `check` before it starts, and is listed with the creators mock mode knows.

## Files

| Path | What it is |
| --- | --- |
| `src/track.ts` | The method: pull history, check who is due, store each page, learn each account's id |
| `src/campaign.ts` | Matching a hashtag, a mention or a keyword against stored posts |
| `src/estimate.ts` | The arithmetic: requests for the history pull and for a month of checks |
| `src/creators.ts`, `src/csv.ts` | Reading the creator list from a CSV |
| `src/store.ts` | The two output files: one line per key, safe to append to after a crash |
| `src/retention.ts` | What is past the retention period, and its deletion |
| `src/lock.ts` | The lock file that keeps a second run off the output files |
| `src/modash/feeds.ts` | The three Modash calls the method makes, and their one post shape |
| `src/modash/` | The HTTP layer: client with budget and retries, response schemas, errors, mock transport |
| `src/run.ts`, `src/cli.ts` | The command line: arguments, checks, output |
| `src/config.ts` | The environment variables: token, request budget and retention period |
| `fixtures/demo-feeds.json` | What `track-example` and mock mode answer from: invented creators and posts |
| `creators.example.csv` | The invented list `track-example` uses, and the CSV format |
| `sample-output/` | What `track-example` prints, and the files it writes |
| `test/` | Offline tests: `npm test` |
