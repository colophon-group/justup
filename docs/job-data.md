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
   `https://jseek.co/api/typesense-key`). The endpoint returns a short-lived, search-only key with its expiry and names its
   search host. The run refuses a key for any host, scheme or port other than `JUSTUP_INGEST_SEARCH_ORIGIN`
   (default `https://typesense.colophon-group.org`). The key is renewed 30 seconds before it expires, or once on a 401, and
   never written anywhere.
2. **Sweep.** It pages through collection `job_posting` with `POST /multi_search`, one page after another, query `*`, 250 per page,
   sorted `first_seen_at:desc`, filtered to `is_active:=true && has_content:=true && tdm_reserved:!=true` and
   `first_seen_at` from 14 days before the run start through the run start. The upper bound is fixed at the start,
   so postings that arrive during the run do not shift later pages. Each page is [checked](#source-contract) and staged as it arrives
   ([staging](#staging-and-commit)). The first page reports the size of the window, and with it the number of
   pages. The run fails with `sweep_too_large` if the source reports more than 600,000
   postings (the run still records the reported count), or with `sweep_incomplete` if it received fewer distinct postings than the reported
   total by more than 2.5% (at least 25). A posting returned twice counts once. Each
   posting that closes during a sweep can hide one other at a page border.
3. **Lookups.** Open jobs in the store (active, unreserved, inside the window) that the sweep did not return are
   looked up by ID, 100 per request, without the active filter ([closed postings](#closed-postings)).
4. **Companies.** Companies without a recorded official host are read from the `company` collection
   (`id,website`, 250 IDs per request). The website is recorded as the host if it is HTTPS on a public hostname
   that is not an applicant-tracking-system domain. An ID the index returns more than once counts as unknown. The
   host is optional: after a failed read the run commits without the rest, counts them in its record, and the next run
   asks again. Every swept posting is kept whatever its
   company or host ([Sources](#sources)).
5. **Commit.** The staged sweep is compared with the store and the differences are written in one SQLite
   transaction. Either the whole run is committed or nothing is.

Every request has a 20-second timeout and no redirects. A JSON response is limited to 8 MiB. An answer the source cut
short (`search_cutoff` is not `false`) fails with `search_invalid`.

## Closed postings

The source deletes a closed posting from its index and keeps no trace of it. A posting is therefore closed when a complete lookup by its
ID does not return it. It is recorded as closed at the time of the lookup and not asked for again; a later sweep that
returns it reopens it.

| Answer to the lookup | Result |
| --- | --- |
| Not returned | Closed |
| Returned, reserved | Reserved |
| Returned, open and eligible | Listed: a page of the sweep had shifted |
| Returned without content | Not listed, stays open, asked for again |
| Returned against the [contract](#source-contract) | Counted as malformed; neither closed nor listed |

An index that answers with nothing looks like one from which everything has closed. Each lookup therefore also asks for three control postings, the
last ones of the sweep. A lookup is complete when the source did not cut it short, `found` equals the number of
hits, every hit was asked for and came once, and at least two of the three controls came back, as one may have closed meanwhile. A
sweep of one or two postings needs all of them back, and after an empty sweep no lookup counts. Anything else fails the run
with `lookup_incomplete`, and none of its closures is committed. `--accept-drop` does not lift these checks.

## Incomplete answers

A run must not hide the feed because the source answered with a fraction of its postings. It fails with
`sweep_incomplete`, keeps the stored window and lets coverage go stale ([Freshness](#freshness)) when, after the last
page, one of these is at least 25 and above its limit:

- the listed postings of the window that the sweep did not return, or returned with another first observation (such a
  posting is withheld, see [Store](#store)), out of all listed ones: 20%;
- how far the sweep stays below the most postings any accepted run listed in the 24 hours up to the last accepted one: 30%. Losses that each
  stay under 20% add up here. The limit leaves room for one such loss and for the tenth that a 14-day window loses in a day without
  new postings;
- the hits that are malformed, out of all hits received: 20%. That is, against the [contract](#source-contract), or without a usable title, company name, address or
  date.

The log line of a refused run has `refused`: the listed postings `stored`, the `peak` of those 24 hours, the hits `received`, the `distinct` usable postings among them, how many hits were
`malformed`, and the listed postings that were `missing` or `redated` (returned with another first observation). The unit fails. The next run with a normal answer
is accepted without an operator; `ingest.lastSuccess.finishedAt` in `GET /api/v1/health` shows how old the stored window is.

The first two rules are checked before the lookups, so postings that really closed count as missing there; the commit checks them
again. An operator accepts a genuine drop for one run with `node server/ingest.mjs --accept-drop`
([units](../deploy/ingest/README.md#accept-a-genuine-drop)). The flag does not lift the rule for malformed hits. A run accepted with a loss above the 30% is marked in the run
record (`drop_accepted`), and later runs count the loss of a day from that run on.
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
- **Slow answers.** An answer that takes longer than 2.5 seconds, about twice the usual 1.2, is followed by a pause as long as the answer took.
  The source then works for the ingest at most half the time, until its answers are quick again.
- **Refusals.** A 429 or a 403 ends the run at once, with `source_rate_limited` or `source_refused`. The next run is the next
  hourly one.
- **Pause bound.** A request that would have to wait more than 60 seconds, for `Retry-After` or for a reset, is not
  sent; it fails with `source_rate_limited`.
- **Other failures.** A 5xx response, a failed search with a 5xx code, a network error, a connection that breaks inside the
  answer and an answer that is not JSON are retried twice, after `Retry-After` or after 1 and 2 seconds.

The description host may answer 429 once per request: it is asked again after `Retry-After` or half a second, at half the rate, down to
an eighth of the configured one.

## Deadline

A run has 55 minutes (`JUSTUP_INGEST_DEADLINE_MS`; the unit stops it at 60). Requests go out in the first 50; the last 5
are kept for the commit. At that cutoff:

- if the sweep or the lookups are unfinished, the run fails with `timeout` and records the
  failure, so `/api/v1/health` shows it as the last run;
- otherwise the remaining company reads are left to the next run, and the sweep commits.

| Postings | Pages | Sweep at 1.2 s a page | Slowest page that still fits |
| --- | --- | --- | --- |
| 309,234 | 1,237 | 25 minutes | 2.4 s |
| 367,092 | 1,469 | 29 minutes | 2.0 s |
| 600,000 | 2,400 | 48 minutes | 1.25 s |

The lookups take one request per 100 closed postings from the same time.

The timer starts a run at minute 30 of every hour and never two at once: a start that finds a run still going is skipped.

## Run log

The run prints one JSON line. On success:

```json
{"event":"ingest","status":"succeeded","found":48211,"seen":48190,"new":312,"updated":95,"closed":280,"withdrawn":4,"failed":3,"companiesUnread":0,"companyLookupError":null,"answerMs":{"median":1180,"max":2210},"durationMs":1561234,
 "hosts":{"key":{"requests":1,"rateLimited":0,"retries":0,"pausedMs":0,"advertised":null},
          "search":{"requests":196,"rateLimited":0,"retries":0,"pausedMs":0,"advertised":{"limit":600,"remaining":412,"resetSeconds":31,"windowSeconds":60}}}}
```

(Printed on one line.)

`found` is the source's count for the window, `seen` the postings stored as listed, `new` those not stored before,
`updated` those whose listing fields changed or that reopened, `closed` the closures and reservations recorded, `withdrawn` the postings of the window that
lost their listing without either,
`failed` the malformed hits and the records withheld as invalid, `companiesUnread` the companies without a
host that could not be read, and `companyLookupError` the error class that ended those reads, or `null`. `answerMs` is how
long the search host took to answer, from sending a request to the end of the answer; the run row stores both numbers. `fields` names the fields that broke the
[contract](#source-contract) (`missing`, `type` or `length`), and `unknownWords` counts the postings with an unknown employment type,
workplace or pay period, per field; each is there only when it has an entry. No value is logged. `hosts` gives, per host, the requests started (retries included), the 429 responses, the
retries, the time spent waiting for pacing, and the last rate limit the host advertised (`null` if it sent none).
On failure the line is `{"event":"ingest","status":"failed","error":"<class>","found":…,"answerMs":…,"durationMs":…,"hosts":{…}}`
(plus `refused` after [an incomplete answer](#incomplete-answers)),
the process exits with status 1, and the failure is recorded in `justup_ingest_runs`. `found` is the source's count
for the window once the first page has reported it, and `null` before that; the run row stores it too. Error classes include `key_unavailable`,
`key_host_mismatch`, `source_unreachable`, `source_rate_limited`, `source_refused`, `source_unavailable`, `source_invalid_json`,
`search_unavailable`, `search_invalid`, `source_field_missing`, `sweep_too_large`, `sweep_incomplete`, `lookup_incomplete`, `timeout`, `stale_import`, `storage_full` and `internal_error`.
`storage_full` means that SQLite could not write: the disk with the database or with `/var/tmp` is full, or the database
reached its page ceiling. The old window stays.

`GET /api/v1/health` reports the last run and the last successful run under `ingest`.

## Sources

The crawler's registry decides which boards are sources. Justup does not check where a posting comes from. Every posting the sweep returns is admitted when it is active,
has content, is not `tdm_reserved` and was first seen inside the window.

## Source contract

`server/source-contract.mjs` lists the fields the run reads, each with its type and whether the source always sends it.
The run requests exactly these; anything else in a document is dropped. `server/fixtures/source-documents.json` holds invented documents in the
real shape, and the fake source and the local seed are built from the same shape.

Every hit is checked. One that lacks an always-sent field, has a field of another type or has location lists of different
lengths is malformed, and many of them [refuse the sweep](#incomplete-answers). The source leaves out the other fields when it does
not know them, so a single hit cannot show that it dropped one: a sweep of at least 1,000 hits in which one of them
never occurs fails with `source_field_missing`.

| Field | Stored as |
| --- | --- |
| `first_seen_at`, `last_seen_at` | `firstObserved`, never the run time, and `lastObserved`. The source updates `last_seen_at` when a posting changes, not each time it sees it again. |
| `location_*` | Paired by position. Positive int32 GeoNames IDs become decimal strings. Workplaces are `onsite`, `remote` and `hybrid`. |
| `seniority_id`, `occupation_id` | A positive int32 with its name becomes a label with a decimal string as ID; one without the other is unknown. |
| `salary_period` | `yearly`, `monthly` and `hourly` become `year`, `month` and `hour`. Pay in any other period, or in none, is unknown. |
| `salary_min`, `salary_max` | Whole units a year or month. Hourly amounts are sent in cents and divided by 100. From 15,000 on the source may mean whole units instead, so such hourly pay is unknown. |
| `experience_min_years`, `experience_max_years` | `-1` is unknown; a maximum of `99` is open-ended. |

An unknown employment type, workplace or pay period is stored as unknown and counted in the [log](#run-log). Control characters are removed from text fields. A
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

Results are shown only while both hold:

- the last successful run finished less than 3 hours ago (`JUSTUP_SWEEP_TTL_MS`), and
- the newest `first_seen_at` or `last_seen_at` among the postings of that run is less than 12 hours old
  (`JUSTUP_SOURCE_TTL_MS`). This catches a source whose synchronisation has stalled while runs still succeed.

Otherwise the feed and searches pause with coverage `stale:true` and state `import_unavailable`. Coverage
`verifiedAt` is the end of the last successful run. Fresh coverage has state `limited_coverage` when the run
stored fewer postings than the source found, or did not record the source count ([API](api.md)).

A job is eligible while it is listed and was first observed within 14 days. It is listed when it is active,
unreserved and returned by the last successful run. A job missing from that run is [closed](#closed-postings) or, if the source still has it without
content, only hidden; either returns when a later run sees it again. Visitors see jobs 48 hours to 14 days old; full-access accounts see all eligible jobs.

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

Each successful run deletes postings first observed before that midnight and run records older than 30 days.

Every connection limits the database to 2 GiB (524,288 pages of 4 KiB); a write past that fails.

Each successful run gets a new generation ID. Feed cursors (`GET /jobs`, company positions) are keyset cursors on
`(first observed, id)`, so a run does not invalidate them; they still expire after 10 minutes and are bound to the
access mode and company scope. Search result cursors and live snapshots follow the generation.

## Tests

`node --test server/ingest.test.mjs server/source-contract.test.mjs server/descriptions.test.mjs server/store.test.mjs server/feed.test.mjs` covers
paging, closures, lookups, description reads, retries, pacing, 429 back-off and rate-limit headers, transaction rollback, freshness
and cursor stability. The tests use a
fake source (`server/fixtures/job-source.mjs`) behind an injected `fetch`; none reaches a real host.
