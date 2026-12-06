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
2. **Sweep.** It pages through collection `job_posting` with `POST /multi_search`, query `*`, 250 per page,
   sorted `first_seen_at:desc`, filtered to `is_active:=true && has_content:=true && tdm_reserved:!=true` and
   `first_seen_at` from 14 days before the run start through the run start. The upper bound is fixed at the start,
   so postings that arrive during the run do not shift later pages. The run stops at the first page with fewer
   than 250 hits (malformed hits count) and fails with `sweep_too_large` if the source reports more than 200,000
   postings, or with `sweep_incomplete` if it received fewer hits than the reported total by more than 5% (at
   least 25).
3. **Lookups.** Open jobs in the store (active, unreserved, inside the window) that the sweep did not return are
   looked up by ID, 100 per request, without the active filter. An inactive result records a closure at the time
   it was observed. A reserved result records a reservation. A result that is still open and eligible counts as
   seen: a posting that closed during the sweep can shift a page, and this catches what the shift skipped. A
   posting the source no longer returns at all is not closed; it simply loses visibility (see below).
4. **Companies.** Every swept company is read from the `company` collection (`id,slug,website`, 250 IDs per
   request). A failed lookup fails the run. An ID the index returns more than once counts as unknown.
5. **Origin.** The [posting-origin rule](#posting-origin) runs on every swept posting; only admitted postings are
   described and committed. For companies without a recorded official host, the company's website is then
   recorded if it is HTTPS on a public hostname that is not an applicant-tracking-system domain.
6. **Descriptions.** Only postings without a stored description are fetched, from `JUSTUP_INGEST_ASSET_ORIGIN`
   (default `https://jobseek-assets.colophon-group.org`) at `/job/{id}/{locale}/latest.html`, using the first
   valid posting locale or `en`. Four requests run at a time. A run makes at most 10,000 description requests
   (`JUSTUP_INGEST_MAX_BODY_REQUESTS`) and stops once it has stored 64 MiB of description text
   (`JUSTUP_INGEST_BODY_BUDGET_BYTES`); the rest are fetched by later runs. Fetching also stops after 20
   consecutive failed descriptions and at the run cutoff (see [Deadline](#deadline)). An unavailable description
   is retried by the next run, a missing one (404 or 410) after a day; an oversized, non-UTF-8 or malformed one is
   final. A posting without a description is still listed but cannot be used for model matching. A stored
   description is not fetched again: the search document carries no description version or update time.
7. **Commit.** Everything is written in one SQLite transaction (`store.importSnapshot`). Either the whole run is
   committed or nothing is.

Every request has a 20-second timeout and no redirects. A JSON response is limited to 8 MiB and a description to
512 KiB.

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
{"event":"ingest","status":"succeeded","found":48211,"seen":48190,"new":312,"updated":95,"closed":280,"failed":3,"rejected":{"unknown_company":4,"repost":17,"intermediary":52,"unclassified":0},"deferred":0,"durationMs":61234,
 "hosts":{"key":{"requests":1,"rateLimited":0,"retries":0,"pausedMs":0,"advertised":null},
          "search":{"requests":196,"rateLimited":0,"retries":0,"pausedMs":97500,"advertised":{"limit":600,"remaining":412,"resetSeconds":31,"windowSeconds":60}},
          "asset":{"requests":312,"rateLimited":0,"retries":1,"pausedMs":38875,"advertised":null}}}
```

(Printed on one line.)

`found` is the source's count for the window, `seen` the postings stored as listed, `new` those not stored before,
`updated` those whose listing fields changed or that reopened, `closed` the closures and reservations recorded,
`failed` the descriptions that could not be read plus records withheld as invalid, `rejected` the postings the
origin rule did not admit, per reason, and `deferred` the descriptions
left for a later run. `hosts` gives, per host, the requests started (retries included), the 429 responses, the
retries, the time spent waiting for pacing, and the last rate limit the host advertised (`null` if it sent none).
On failure the line is `{"event":"ingest","status":"failed","error":"<class>","durationMs":…,"hosts":{…}}`, the process
exits with status 1, and the failure is recorded in `justup_ingest_runs`. Error classes include `key_unavailable`,
`key_host_mismatch`, `source_unreachable`, `source_rate_limited`, `source_unavailable`, `search_unavailable`,
`search_invalid`, `sweep_too_large`, `sweep_incomplete`, `timeout`, `stale_import` and `internal_error`.

`GET /api/v1/health` reports the last run and the last successful run under `ingest`.

## Posting origin

Only the employer's own postings are admitted. `admitOrigin` in `server/posting-origin.mjs` rejects a swept
posting, with the first matching reason:

- `unknown_company`: the company index has no single row for the posting's company, or its slug differs from
  the posting's.
- `unclassified`: the posting's `source_url` has no parseable host.
- `repost`: the `source_url` host, or a parent domain of it, is on `server/origin/repost-hosts.txt` (job
  boards and marketplaces that republish other employers' postings).
- `intermediary`: the `source_url` host is on `server/origin/intermediary-hosts.txt` (agency and contractor
  portals), or the company slug is on `server/origin/intermediary-companies.txt` (reviewed recruitment and
  staffing agencies).

The lists are plain text, one entry per line, `#` starting a comment. The rule version is `origin-` plus the
first 12 hex digits of a SHA-256 over the three lists, so it changes with every list edit. A successful run
records the version and the per-reason counts in `justup_ingest_runs`. Coverage claims `postingOrigin:
"direct_only"` only when the last successful run used the current version, and the claim expires with the run
(`postingOriginExpiresAt`: the earlier of the run's `verifiedAt` plus the sweep limit and its newest source
observation plus the source limit, when results pause). `unknown_company` and `unclassified` rejections count as
missing postings, so coverage shows `limited_coverage`.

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
stored, or rejected as `repost` or `intermediary`, fewer postings than the source found, and claims
`postingOrigin:"direct_only"` when the run applied the current [origin rule](#posting-origin) ([API](api.md)).

A job is eligible while it is active, unreserved, first observed within 14 days, and returned by the last
successful run. A job missing from that run loses visibility without a closure date; it returns when a later run
sees it again. Visitors see jobs 48 hours to 14 days old; full-access accounts see all eligible jobs.

## Store

`justup_jobs` holds each job's listing fields, evidence and description text. `job_source_identities` keeps each
posting's source company, first observation and latest lifecycle (active, reserved) even after the job row is
pruned, so a closure cannot be undone by an older observation. A record whose first observation differs from
what was recorded earlier is withheld and counted as failed; a changed source company is applied. A
`last_seen_at` later than the run's observation is recorded as the observation time. Job rows first observed more
than 30 days ago and run records older than 30 days are deleted at the end of each successful run.

Each successful run gets a new generation ID. Feed cursors (`GET /jobs`, company positions) are keyset cursors on
`(first observed, id)`, so a run does not invalidate them; they still expire after 10 minutes and are bound to the
access mode and company scope. Search result cursors and live snapshots follow the generation.

## Tests

`node --test server/ingest.test.mjs server/store.test.mjs server/feed.test.mjs` covers paging, closures,
lookups, description budget, retries, pacing, 429 back-off and rate-limit headers, transaction rollback, freshness
and cursor stability. The tests use a
fake source (`server/fixtures/job-source.mjs`) behind an injected `fetch`; none reaches a real host.
