---
summary: How jobs reach Justup from Jobseek's public search, and when they are shown.
read_when: Changing the ingest, the source fields, freshness rules or the job store.
---

# Job data

Justup has no crawler. `server/ingest.mjs` copies Jobseek's public job postings into the application SQLite
database. A systemd timer runs it every hour ([units](../deploy/ingest/README.md)). Nobody approves, reviews or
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
   than 250 hits (malformed hits count) and fails with `sweep_too_large` if the source reports more than 200,000
   postings (the run still records the reported count), or with `sweep_incomplete` if it received fewer hits than the reported total by more than 5% (at
   least 25).
3. **Lookups.** Open jobs in the store (active, unreserved, inside the window) that the sweep did not return are
   looked up by ID, 100 per request, without the active filter. An inactive result records a closure at the time
   it was observed. A reserved result records a reservation. A result that is still open and eligible counts as
   seen: a posting that closed during the sweep can shift a page, and this catches what the shift skipped. A
   posting the source no longer returns at all is not closed; it simply loses visibility (see below).
4. **Companies.** Every swept company is read from the `company` collection (`id,website`, 250 IDs per
   request). A failed lookup fails the run. An ID the index returns more than once counts as unknown. For
   companies without a recorded official host, the company's website is recorded if it is HTTPS on a public
   hostname that is not an applicant-tracking-system domain. Every swept posting is kept whatever its company
   or host ([Sources](#sources)).
5. **Descriptions.** Only postings without a stored description are fetched, from `JUSTUP_INGEST_ASSET_ORIGIN`
   (default `https://jobseek-assets.colophon-group.org`) at `/job/{id}/{locale}/latest.html`, using the first
   well-formed locale string the source gives for the posting, spelled as the source spells it, or `en`. Four requests run at a time. A run makes at most 10,000 description requests
   (`JUSTUP_INGEST_MAX_BODY_REQUESTS`) and stops once it has stored 64 MiB of description text
   (`JUSTUP_INGEST_BODY_BUDGET_BYTES`); the rest are fetched by later runs. Fetching also stops after 20
   consecutive failed descriptions and at the run cutoff (see [Deadline](#deadline)). An unavailable description
   is retried by the next run, a missing one (404 or 410) after a day; an oversized, non-UTF-8 or malformed one is
   final. A posting without a description is still listed but cannot be used for model matching. A stored
   description is not fetched again: the search document carries no description version or update time.
6. **Commit.** The staged sweep is compared with the store and the differences are written in one SQLite
   transaction. Either the whole run is committed or nothing is.

Every request has a 20-second timeout and no redirects. A JSON response is limited to 8 MiB and a description to
512 KiB.

## Incomplete answers

A run must not hide the feed because the source answered with a fraction of its postings. It fails with
`sweep_incomplete`, keeps the stored window and lets coverage go stale ([Freshness](#freshness)) when, after the last
page, either of these is at least 25 and more than 20%:

- the listed postings of the window that the sweep did not return, or returned with another first observation (such a
  posting is withheld, see [Store](#store)), out of all listed ones;
- the hits that are malformed, for example without a company name, out of all hits received.

The log line of a refused run has `refused`: the listed postings `stored`, the hits `received`, how many of those were
`malformed`, and the listed postings that were `missing` or `redated` (returned with another first observation). The unit fails. The next run with a normal answer
is accepted without an operator; `ingest.lastSuccess.finishedAt` in `GET /api/v1/health` shows how old the stored window is.

This is checked before the lookups, so postings that really closed count as missing there; the commit checks the first
rule again without them. An operator accepts a genuine drop for one run with `node server/ingest.mjs --accept-drop`
([units](../deploy/ingest/README.md#accept-a-genuine-drop)). The flag does not lift the rule for malformed hits.
It does not relist redated postings either: each stays hidden until its stored row is deleted, up to 16 days later.

## Staging and commit

`store.beginSweep` stages a sweep in SQLite temporary tables: postings page by page, closures, and description text
as it is fetched. Memory therefore holds one page of postings, the descriptions being read, the IDs still to describe
and the swept company IDs, whatever the size of the window. The temporary tables live in a file outside the
application database that SQLite deletes when the process ends (in `SQLITE_TMPDIR`, or `/var/tmp`). Staging takes no
lock on the application database and writes nothing to it.

`commit` finds the differences before it opens the write transaction, then writes only:

- new postings, postings whose listing fields changed, and postings with a new description observation;
- postings that became listed or stopped being listed;
- closures and reservations;
- companies that are new, renamed or have a newer posting;
- the [search rows](#search-tables) of the postings above; a new description alone changes only `evidence_key`;
- the run record, and the deletions described under [Store](#store).

A posting that did not change is not written, so observation times are not stored per posting: the run record holds
when the sweep started and ended and the newest source time it saw. A run that started before another run committed is
refused with `stale_import`.

`store.importSnapshot` takes one complete sweep as a value through the same path; the local seed and tests use it.

## Request rate

Requests to each host are paced (`server/source-rate.mjs`): request starts are spaced evenly, shared by concurrent
requests, at no more than `JUSTUP_INGEST_SEARCH_REQUESTS_PER_MINUTE` (default 120) to the key endpoint and the
search host each, and `JUSTUP_INGEST_ASSET_REQUESTS_PER_MINUTE` (default 480) to the description host.

- **Advertised limits.** Every response is read for `RateLimit` and `RateLimit-Policy` (IETF drafts),
  `RateLimit-Limit`/`-Remaining`/`-Reset` and `X-RateLimit-Limit`/`-Remaining`/`-Reset`. A limit with a window
  lowers the host's rate to that limit. When the remaining allowance is 0, the next request waits for the reset.
- **429.** The request is retried after `Retry-After` (seconds or an HTTP date), or after 1, 2, 4, 8 and 16 seconds
  when the response has none, at most six attempts in all. Every 429 halves the host's rate for the rest of the run,
  down to an eighth of the configured rate.
- **Pause bound.** A request that would have to wait more than 60 seconds, for `Retry-After` or for a reset, is not
  sent; it fails with `source_rate_limited`.
- **Other failures.** A 5xx response or a network error is retried twice, after `Retry-After` or after 1 and 2
  seconds.

## Deadline

A run has 40 minutes (`JUSTUP_INGEST_DEADLINE_MS`; the unit stops it at 45). No request starts in the last 5
minutes, which are kept for the commit. At that cutoff:

- if the sweep, the lookups or the company reads are unfinished, the run fails with `timeout` and records the
  failure, so `/api/v1/health` shows it as the last run;
- otherwise the remaining descriptions are deferred to the next run, and the sweep commits.

At the default rates a sweep of the largest accepted window (200,000 postings, 800 pages) needs about 7 minutes
of search requests, plus one company read per 250 companies, and 10,000 descriptions about 21 minutes. Repeated
429s can slow the search host to an eighth of its rate; a large sweep then does not fit and fails with `timeout` instead of committing a partial window. A
first run on an empty store describes up to 10,000 postings; later hourly runs describe the rest.

## Run log

The run prints one JSON line. On success:

```json
{"event":"ingest","status":"succeeded","found":48211,"seen":48190,"new":312,"updated":95,"closed":280,"withdrawn":4,"failed":3,"deferred":0,"rebuilt":false,"compacted":false,"durationMs":61234,
 "hosts":{"key":{"requests":1,"rateLimited":0,"retries":0,"pausedMs":0,"advertised":null},
          "search":{"requests":196,"rateLimited":0,"retries":0,"pausedMs":97500,"advertised":{"limit":600,"remaining":412,"resetSeconds":31,"windowSeconds":60}},
          "asset":{"requests":312,"rateLimited":0,"retries":1,"pausedMs":38875,"advertised":null}}}
```

(Printed on one line.)

`found` is the source's count for the window, `seen` the postings stored as listed, `new` those not stored before,
`updated` those whose listing fields or description text changed or that reopened, `closed` the closures and reservations recorded, `withdrawn` the postings of the window that
lost their listing without either,
`failed` the descriptions that could not be read plus the malformed hits and records withheld as invalid, and `deferred` the descriptions
left for a later run. `rebuilt` says whether this run wrote the search tables anew. `compacted` says whether it merged the title index: `true`, `false`, or `"failed"` when it tried and
could not, which only slows title searches. `hosts` gives, per host, the requests started (retries included), the 429 responses, the
retries, the time spent waiting for pacing, and the last rate limit the host advertised (`null` if it sent none).
On failure the line is `{"event":"ingest","status":"failed","error":"<class>","found":…,"durationMs":…,"hosts":{…}}`
(plus `refused` after [an incomplete answer](#incomplete-answers)),
the process exits with status 1, and the failure is recorded in `justup_ingest_runs`. `found` is the source's count
for the window once the first page has reported it, and `null` before that; the run row stores it too. Error classes include `key_unavailable`,
`key_host_mismatch`, `source_unreachable`, `source_rate_limited`, `source_unavailable`, `search_unavailable`,
`search_invalid`, `sweep_too_large`, `sweep_incomplete`, `timeout`, `stale_import` and `internal_error`.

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

The description is reduced to visible text: scripts, styles, `hidden`, `aria-hidden="true"` and
`display:none`/`visibility:hidden` elements are removed, block elements become lines, and whitespace collapses.
`evidence` on each job records the metadata and description observation times, the description URL, SHA-256 of
the received bytes and of the text, the byte count, a truncation flag, an error code and whether the text is long
enough (200 characters) for model matching.

## Freshness

Results are shown only while both hold:

- the last successful run finished less than 3 hours ago (`JUSTUP_SWEEP_TTL_MS`), and
- the newest `first_seen_at` or `last_seen_at` among the postings of that run is less than 12 hours old
  (`JUSTUP_SOURCE_TTL_MS`). This catches a source whose synchronisation has stalled while runs still succeed.

Otherwise the feed and searches pause with coverage `stale:true` and state `import_unavailable`. Coverage
`verifiedAt` is the end of the last successful run. Fresh coverage has state `limited_coverage` when the run
stored fewer postings than the source found, or did not record the source count ([API](api.md)).

A job is eligible while it is listed and was first observed within 14 days. It is listed when it is active,
unreserved and returned by the last successful run. A job missing from that run loses visibility without a closure date; it returns when a later run
sees it again. Visitors see jobs 48 hours to 14 days old; full-access accounts see all eligible jobs.

## Store

`justup_jobs` holds one row per posting first observed since UTC midnight 16 days ago, so the last 14 whole UTC days
can be counted, closed postings included. The feed shows only the last 14 days. A row holds the posting's lifecycle
(`active`, `reserved`, `closed_observed_at`), whether it is `listed`, its listing fields, evidence and description
text. A `CHECK` keeps a listed row active and unreserved, so readers filter on `listed=1` alone. A partial index
covers the listed rows by first observation, and a full one covers every row by company. Feed pages, company
pages, company reports and checks of single postings read through these indexes and the primary key.

A record whose first observation differs from the stored one is withheld, loses visibility and is counted as failed; a
changed source company is applied. A `last_seen_at` later than the run's observation counts as the observation time.

`justup_companies` holds each source company's ID, name, slug and the first observation of its newest posting. The
company pages read it. A company is never deleted, so it outlives its postings.

`justup_catalogue` holds each public company once in the order of the catalogue: its position, ID, name and official
hosts. `server/catalogue.mjs` rewrites it when a sweep or a published request changes one of these, in the same
transaction, and holds the queries of the company search and of the known company a request names.

### Search tables

`server/job-search.mjs` keeps a compact copy of the listed postings for search and holds the queries on it.

| Table | Holds |
| --- | --- |
| `justup_job_feed` | One narrow row per listed posting, stored newest first: source company, folded title and one value set for each of location, language, workplace, employment type and seniority. `evidence_key` identifies the text the AI filter would judge; it is null when the filter cannot judge the posting. |
| `justup_value_sets` | Each distinct list of values some listed posting carries. The filter values on offer are read here; a seniority set also holds its name. |
| `justup_value_set_members` | Every filter value that matches a set. `Bern, Switzerland` also matches `Switzerland`, and `de-CH` also matches `de`; such wider values have `observed=0`. |
| `justup_job_titles` | A three-character index of the folded titles. Terms of one or two characters are looked up in the feed row instead. Titles are folded when a sweep writes them and each term once per query; a term over 100 characters or with more than 30 combining marks in a row matches no title. |

The commit replaces the rows of changed postings and removes sets that no posting uses. Merged companies need no change
here: the queries resolve them. Once each UTC day the ingest merges the title index after its run, because replaced
titles slow title searches. It does so in short writes with pauses, and a merge that stops halfway goes on after the next run.

`justup_search_rules` records the version of the rules that wrote these rows: `SEARCH_RULES` in `server/job-search.mjs`.
The number in it is raised when `fold`, `languageRanges`, `evidenceKey` or the filter values of a posting give another
result; a test fails until it is. The rest is the Unicode and locale data version of Node. A run that finds another
version writes a second set of the tables from its whole window, in batches of 10,000 postings with pauses, and its
commit puts that set in place. Readers see the earlier set until then and never a mix. Between a release with new rules
and that commit, a search folds its terms by the new rules and the stored titles are folded by the earlier ones. The
company catalogue has no second set: the commit of every run compares it with its sources and rewrites it when a row
differs, also in how a name is folded. Such a run reads no descriptions and leaves them to later runs. A run that stops
halfway changes nothing, and the next one starts the second set again.

Each successful run deletes postings first observed before that midnight and run records older than 30 days.

Each successful run gets a new generation ID. The cursors of company positions and search results are keyset cursors on
`(first observed, id)`: a run does not invalidate them and they have no age limit. They are bound to the access mode and
to the company or the search, revision and owner. Cursors of a search with an AI condition and live snapshots follow the
generation.

## Tests

`node --test server/ingest.test.mjs server/store.test.mjs server/feed.test.mjs server/job-search.test.mjs` covers paging, closures,
lookups, description budget, retries, pacing, 429 back-off and rate-limit headers, transaction rollback, freshness,
cursor stability and the search tables. The tests use a
fake source (`server/fixtures/job-source.mjs`) behind an injected `fetch`; none reaches a real host.
