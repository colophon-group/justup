---
summary: How jobs reach Justup from Jobseek's public search, when they are shown, and how descriptions are read.
read_when: Changing the ingest, the source fields, freshness rules or the job store.
---

# Job data

Justup has no crawler. `server/ingest.mjs` copies the metadata of Jobseek's public job postings into the application SQLite
database. Descriptions are not copied: the AI filter reads one when it checks a posting ([descriptions](#descriptions)). A systemd timer runs it every hour ([units](../deploy/ingest/README.md)). Nobody approves, reviews or
carries files between runs. No real job content belongs in Git, issues, pull requests, test fixtures or logs.

## One run

Each run is one process:

1. **Key.** It reads the public key endpoint (`JUSTUP_INGEST_KEY_URL`, default
   `https://jseek.co/api/typesense-key`). The endpoint returns a short-lived, search-only key and names its
   search host. The run refuses a key for any host, scheme or port other than `JUSTUP_INGEST_SEARCH_ORIGIN`
   (default `https://typesense.colophon-group.org`). The key is renewed after five minutes or on a 401/403 and
   never written anywhere.
2. **Sweep.** Each page is staged as it arrives ([staging](#staging-and-commit)). It pages through collection `job_posting` with `POST /multi_search`, query `*`, 250 per page,
   sorted `first_seen_at:desc`, filtered to `is_active:=true && has_content:=true && tdm_reserved:!=true` and
   `first_seen_at` from 14 days before the run start through the run start. The upper bound is fixed at the start,
   so postings that arrive during the run do not shift later pages. The run stops at the first page with fewer
   than 250 hits (malformed hits count) and fails with `sweep_too_large` if the source reports more than 600,000
   postings (the run still records the reported count), or with `sweep_incomplete` if it received fewer distinct postings than the reported
   total by more than 2.5% (at least 25). Malformed hits count as received; a posting returned twice counts once. Each
   posting that closes during a sweep can hide one other at a page border.
3. **Lookups.** Open jobs in the store (active, unreserved, inside the window) that the sweep did not return are
   looked up by ID, 100 per request, without the active filter. An inactive result records a closure at the time
   it was observed. A reserved result records a reservation. A result that is still open and eligible counts as
   seen: a posting that closed during the sweep can shift a page, and this catches what the shift skipped. A
   posting the source no longer returns at all is not closed; it simply loses visibility (see below).
4. **Companies.** Companies without a recorded official host are read from the `company` collection
   (`id,website`, 250 IDs per request). The website is recorded as the host if it is HTTPS on a public hostname
   that is not an applicant-tracking-system domain. An ID the index returns more than once counts as unknown. The
   host is optional: after a failed read the run commits without the rest, counts them in its record, and the next run
   asks again. Every swept posting is kept whatever its
   company or host ([Sources](#sources)).
5. **Commit.** The staged sweep is compared with the store and the differences are written in one SQLite
   transaction. Either the whole run is committed or nothing is.

Every request has a 20-second timeout and no redirects. A JSON response is limited to 8 MiB.

## Incomplete answers

A run must not hide the feed because the source answered with a fraction of its postings. It fails with
`sweep_incomplete`, keeps the stored window and lets coverage go stale ([Freshness](#freshness)) when, after the last
page, either of these is at least 25 and more than 20%:

- the listed postings of the window that the sweep did not return, or returned with another first observation (such a
  posting is withheld, see [Store](#store)), out of all listed ones;
- the hits that are malformed, for example without a company name, out of all hits received.

The log line of a refused run has `refused`: the listed postings `stored`, the hits `received`, the `distinct` usable postings among them, how many hits were
`malformed`, and the listed postings that were `missing` or `redated` (returned with another first observation). The unit fails. The next run with a normal answer
is accepted without an operator; `ingest.lastSuccess.finishedAt` in `GET /api/v1/health` shows how old the stored window is.

This is checked before the lookups, so postings that really closed count as missing there; the commit checks the first
rule again without them. An operator accepts a genuine drop for one run with `node server/ingest.mjs --accept-drop`
([units](../deploy/ingest/README.md#accept-a-genuine-drop)). The flag does not lift the rule for malformed hits.
It does not relist redated postings either: each stays hidden until its stored row is deleted, up to 16 days later.

## Staging and commit

`store.beginSweep` stages a sweep in SQLite temporary tables: postings page by page, and closures. Memory therefore
holds one page of postings and the IDs and hosts of companies to look up, whatever the size of the window. The temporary tables live in a file outside the
application database that SQLite deletes when the process ends (in `SQLITE_TMPDIR`, or `/var/tmp`). Staging takes no
lock on the application database and writes nothing to it.

`commit` finds the differences before it opens the write transaction, then writes only:

- new postings and postings whose listing fields changed;
- postings that became listed or stopped being listed;
- closures and reservations;
- companies that are new, renamed or have a newer posting;
- the [search rows](#search-tables) of the postings above;
- the run record, and the deletions described under [Store](#store).

A posting that did not change is not written, so observation times are not stored per posting: the run record holds
when the sweep started and ended and the newest source time it saw. A run that started before another run committed is
refused with `stale_import`.

`store.importSnapshot` takes one complete sweep as a value through the same path; the local seed and tests use it.

## Request rate

Requests to each host are paced (`server/source-rate.mjs`): request starts are spaced evenly, shared by concurrent
requests, at no more than `JUSTUP_INGEST_SEARCH_REQUESTS_PER_MINUTE` (default 120) to the key endpoint and the
search host each. The runner paces the description host the same way ([descriptions](#descriptions)).

- **Advertised limits.** Every response is read for `RateLimit` and `RateLimit-Policy` (IETF drafts),
  `RateLimit-Limit`/`-Remaining`/`-Reset` and `X-RateLimit-Limit`/`-Remaining`/`-Reset`. A limit with a window
  lowers the host's rate to that limit. When the remaining allowance is 0, the next request waits for the reset.
- **429.** The request is retried after `Retry-After` (seconds or an HTTP date), or after 1, 2, 4, 8 and 16 seconds
  when the response has none, at most six attempts in all. Every 429 halves the host's rate for the rest of the run,
  down to an eighth of the configured rate.
- **Pause bound.** A request that would have to wait more than 60 seconds, for `Retry-After` or for a reset, is not
  sent; it fails with `source_rate_limited`. The host stays held for that wait, at most an hour after a 429.
- **Other failures.** A 5xx response or a network error is retried twice, after `Retry-After` or after 1 and 2
  seconds.

## Deadline

A run has 65 minutes (`JUSTUP_INGEST_DEADLINE_MS`; the unit stops it at 70). No request starts in the last 5
minutes, which are kept for the commit. At that cutoff:

- if the sweep or the lookups are unfinished, the run fails with `timeout` and records the
  failure, so `/api/v1/health` shows it as the last run;
- otherwise the remaining company reads are left to the next run, and the sweep commits.

The default follows from the largest accepted window: 600,000 postings are 2,400 pages, each with 1.5 seconds. Pages are
read one after another, and the source needs about 1.2 seconds for one. The rest of that time is for the lookups. A
slower source or repeated 429s can still push a large sweep past the cutoff; it then fails with `timeout` instead of
committing a partial window.

| Postings | Pages | Sweep at 1.2 s a page | Age of the listings just before the next commit |
| --- | --- | --- | --- |
| 367,092 | 1,469 | 29 minutes | 1.5 hours |
| 600,000 | 2,400 | 48 minutes | 1.8 hours |
| 600,000, at the deadline | 2,400 | 65 minutes | 2.2 hours |

The timer starts a run every hour, counted from the start of the last one, and never two at once. A run that takes
longer than an hour is followed directly by the next one. At 1.2 seconds a page that happens from about 750,000
postings, above the accepted maximum; at 600,000 it happens when a page takes more than 1.5 seconds.

## Run log

The run prints one JSON line. On success:

```json
{"event":"ingest","status":"succeeded","found":48211,"seen":48190,"new":312,"updated":95,"closed":280,"withdrawn":4,"failed":3,"companiesUnread":0,"companyLookupError":null,"compacted":false,"durationMs":61234,
 "hosts":{"key":{"requests":1,"rateLimited":0,"retries":0,"pausedMs":0,"advertised":null},
          "search":{"requests":196,"rateLimited":0,"retries":0,"pausedMs":97500,"advertised":{"limit":600,"remaining":412,"resetSeconds":31,"windowSeconds":60}}}}
```

(Printed on one line.)

`found` is the source's count for the window, `seen` the postings stored as listed, `new` those not stored before,
`updated` those whose listing fields changed or that reopened, `closed` the closures and reservations recorded, `withdrawn` the postings of the window that
lost their listing without either,
`failed` the malformed hits and the records withheld as invalid, `companiesUnread` the companies without a
host that could not be read, and `companyLookupError` the error class that ended those reads, or `null`. `compacted` says
whether this run merged the title index: `true`, `false`, or `"failed"` when it tried and could not, which only slows title
searches. `hosts` gives, per host, the requests started (retries included), the 429 responses, the
retries, the time spent waiting for pacing, and the last rate limit the host advertised (`null` if it sent none).
On failure the line is `{"event":"ingest","status":"failed","error":"<class>","found":…,"durationMs":…,"hosts":{…}}`
(plus `refused` after [an incomplete answer](#incomplete-answers)),
the process exits with status 1, and the failure is recorded in `justup_ingest_runs`. `found` is the source's count
for the window once the first page has reported it, and `null` before that; the run row stores it too. Error classes include `key_unavailable`,
`key_host_mismatch`, `source_unreachable`, `source_rate_limited`, `source_unavailable`, `search_unavailable`,
`search_invalid`, `sweep_too_large`, `sweep_incomplete`, `timeout`, `stale_import`, `storage_full` and `internal_error`.
`storage_full` means that SQLite could not write: the disk with the database or with `/var/tmp` is full, or the database
reached its page ceiling. The old window stays.

`GET /api/v1/health` reports the last run and the last successful run under `ingest`.

## Sources

The crawler's registry decides which boards are sources. Justup does not check where a posting comes from. Every posting the sweep returns is admitted when it is active,
has content, is not `tdm_reserved` and was first seen inside the window.

## Source fields

The run reads exactly these fields; anything else in a document is dropped:

```text
id company_id company_name company_slug title source_url is_active has_content
tdm_reserved first_seen_at last_seen_at locales location_direct_ids location_names
location_types location_geo_types employment_type seniority_id seniority_name
salary_min salary_max salary_currency salary_period occupation_id occupation_name
experience_min_years experience_max_years
```

`firstObserved` is the source `first_seen_at`, never the run time; `lastObserved` is `last_seen_at`. Location
arrays are paired by position. Positive int32 GeoNames IDs become decimal strings; other numbers stay unknown;
older opaque string IDs are kept. Only `onsite`, `remote` and `hybrid` are workplace values. Positive int32
`occupation_id` with a name becomes the occupation label. Control characters are removed from text fields. A
syntactically valid company slug links to the public Jobseek company page; the official website comes only from
the company lookup above, never from a posting URL.

`descriptionLocale` is the first well-formed locale string the source gives for the posting, spelled as the source
spells it, or `en`. It addresses the description and is not part of any API response.

## Descriptions

The runner's AI filter ([matching](matching.md)) is the only reader of descriptions (`server/descriptions.mjs`). It
reads one when it checks a posting, from `JUSTUP_DESCRIPTION_ORIGIN` (default
`https://jobseek-assets.colophon-group.org`) at `/job/{id}/{locale}/latest.html`. Opening a posting reads nothing, no
API response contains a description, and none is written to disk.

The HTML is reduced to visible text: scripts, styles, `hidden`, `aria-hidden="true"` and
`display:none`/`visibility:hidden` elements are removed, block elements become lines, and whitespace collapses.
The runner reuses a text for an hour, for every reader. It keeps at most 8 Mi characters, drops the least recently used
first, and drops older texts when it stores the next one. A posting whose title or company changed is read again.

- **Rate.** At most `JUSTUP_DESCRIPTION_REQUESTS_PER_MINUTE` (default 480), paced as [above](#request-rate). A rate
  lowered by a 429 returns to the configured one after ten minutes without another.
- **Time.** A request has 5 seconds and one retry, and all reads of one check have 15 seconds.
- **Failures.** A description that is unavailable, missing (404 or 410) or empty leaves its posting unchecked for an
  hour; one that is over 512 KiB, not UTF-8, malformed or under 200 characters, for seven days. The other postings
  are checked meanwhile. When a whole group of reads finds the host unavailable, the scan also pauses for 5 seconds.
- **Not asked.** A posting that the rate, a 429 or the 15 seconds left unread stays undecided. The scan goes on when the
  host can be asked again.

## Freshness

The age of the listings counts from the source's last change, the coverage's `verifiedAt`: the newest `first_seen_at` or
`last_seen_at` among the postings of the last successful run, and never later than the end of that run. The source moves
`last_seen_at` only when a field of the posting changes, so that is its newest discovery or change of a posting that is
still open. A failed or refused run leaves the age running, and so does a run that succeeds while the source stands
still. `sweepCoverage` in `server/feed.mjs` is the only place that judges it:

| Age | `current` | `stale` | Reader |
| --- | --- | --- | --- |
| under 3 hours (`JUSTUP_CURRENT_TTL_MS`) | true | false | Results as usual |
| 3 to 24 hours | false | false | Results as usual. The page says when the listings were updated and calls nothing live or new. |
| from 24 hours (`JUSTUP_SWEEP_TTL_MS`), or no successful run | false | true | The feed, searches and company reports pause with state `import_unavailable`. |

`changesAt` is when the next of these states begins unless a run reads a newer change first. That run makes the listings
current again; nothing else has to be done.

`GET /health` has the same coverage. `current:false` there means that sweeps fail or the source stands still;
`ingest.lastSuccess` tells which: `finishedAt` is old in the first case, only `newestSourceAt` in the second.

Coverage that is not stale has state `limited_coverage` when the run stored fewer postings than the source found, or
did not record the source count ([API](api.md)).

A job is eligible while it is listed and was first observed within 14 days. It is listed when it is active,
unreserved and returned by the last successful run. A job missing from that run loses visibility without a closure date; it returns when a later run
sees it again. Visitors see jobs 48 hours to 14 days old; full-access accounts see all eligible jobs.

## Store

`justup_jobs` holds one row per posting first observed since UTC midnight 16 days ago, so the last 14 whole UTC days
can be counted, closed postings included. The feed shows only the last 14 days. A row holds the posting's lifecycle
(`active`, `reserved`, `closed_observed_at`), whether it is `listed`, and its listing fields. A `CHECK` keeps a
listed row active and unreserved, so readers filter on `listed=1` alone. A partial index covers the listed rows by
first observation, and a full one covers every row by company. Feed pages, company pages, company reports and checks
of single postings read through these indexes and the primary key.

A record whose first observation differs from the stored one is withheld, loses visibility and is counted as failed; a
changed source company is applied. A `last_seen_at` later than the run's observation counts as the observation time.

`justup_companies` holds each source company's ID, name, slug and the first observation of its newest posting. The
company catalogue and pages read it. A company is never deleted, so it outlives its postings.

### Search tables

`server/job-search.mjs` keeps a compact copy of the listed postings for search and holds the queries on it.

| Table | Holds |
| --- | --- |
| `justup_job_feed` | One narrow row per listed posting, stored newest first: source company, folded title and one value set for each of location, language, workplace, employment type and seniority. `evidence_key` identifies the version of the posting that a verdict of the AI filter belongs to: a hash of its ID, title and company name. It is null when the filter cannot judge the posting. |
| `justup_value_sets` | Each distinct list of values some listed posting carries. |
| `justup_value_set_members` | Every filter value that matches a set. `Bern, Switzerland` also matches `Switzerland`, and `de-CH` also matches `de`; such wider values have `observed=0`. |
| `justup_job_titles` | A three-character index of the folded titles. Terms of one or two characters are looked up in the feed row instead. Titles are folded when a sweep writes them and each term once per query; a term over 100 characters or with more than 30 combining marks in a row matches no title. |

The commit replaces the rows of changed postings and removes sets that no posting uses. Merged companies need no change
here: the queries resolve them. After the first successful run of each UTC day the ingest merges the title index, in its
own transaction, because replaced titles slow title searches.

Each successful run deletes postings first observed before that midnight and run records older than 30 days.

Every connection limits the database to 2 GiB (524,288 pages of 4 KiB); a write past that fails.

Each successful run gets a new generation ID. Feed cursors (`GET /jobs`, company positions) are keyset cursors on
`(first observed, id)`, so a run does not invalidate them; they still expire after 10 minutes and are bound to the
access mode and company scope. Search result cursors and live snapshots follow the generation.

## Tests

`node --test server/ingest.test.mjs server/descriptions.test.mjs server/store.test.mjs server/feed.test.mjs server/job-search.test.mjs`
covers paging, closures, lookups, description reads, retries, pacing, 429 back-off and rate-limit headers, transaction
rollback, freshness, cursor stability and the search tables. The tests use a
fake source (`server/fixtures/job-source.mjs`) behind an injected `fetch`; none reaches a real host.
