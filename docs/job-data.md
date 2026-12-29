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
   ([staging](#staging-and-writing)). The first page reports the size of the window, and with it the number of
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
- how far the sweep stays below what the last day leads to expect: 25%. That is the most postings any accepted run listed in the 24 hours
  up to the last accepted one, or the run before it if that is longer ago, without those of them that have grown too old since. What a run that ended early has closed counts as lost. Losses that each stay under 20% add up here. The limit
  leaves room for one such loss and for the closures of a day. New postings make up for lost ones, so a loss of about 1% an hour, or
  a little more while postings arrive, is not noticed;
- the hits that are malformed, out of all hits received: 20%. That is, against the [contract](#source-contract), or without a usable title, company name, address or
  date.

A changed source has codes of its own, because only a changed contract helps ([what to do](../deploy/ingest/README.md#when-the-source-changes-a-field)):

- `source_field_changed`: more than 20%, and at least 25, of the hits that carry a field have a wrong type or length in it. Most postings have no
  seniority or pay, so a changed type there would stay under the rule for malformed hits.
- `source_field_missing`: more than 20%, and at least 25, of the hits lack an always-sent field, or none of at least 1,000 hits has a value for one of the others.

The log line of a refused run has `refused`: the listed postings `stored`, the number `expected` from the last day (less what `closedBefore` counts), the hits `received`, the `distinct` usable postings among them, how many postings were
`malformed`, each counted once, and the listed postings that were `missing` or `redated` (returned with another first observation), and `closedBefore`: how many postings of the last day runs that ended early have already closed since the last accepted one. The unit fails. The next run with a normal answer
is accepted without an operator, unless what runs that ended early have closed is itself above the second limit; `ingest.lastSuccess.finishedAt` in `GET /api/v1/health` shows how old the stored window is.

The first two rules are checked before the lookups, so postings that really closed count as missing there; they are checked
again before the first write. An operator accepts a genuine drop for one run with a [request to the host](../deploy/ingest/README.md#accept-a-genuine-drop),
which starts the ingest with `--accept-drop <postings>`. The run may lose so many postings by either count, and both rules hold for the rest. The number is measured from the last accepted run: it includes what a run that ended early has closed since, so repeating such a run lets no more go. The flag lifts neither the two codes for a changed source nor a `sweep_incomplete` that comes from malformed hits or from an answer shorter than the source's own count, whatever the number. A run that needed the flag is marked in the run
record (`drop_accepted`), and later runs count the loss of a day from that run on. That includes a loss whose closures an earlier run wrote before it ended early.
It does not relist redated postings either: each stays hidden until its stored row is deleted, up to 16 days later.

## Staging and writing

`store.beginSweep` stages a sweep in SQLite temporary tables: postings page by page, and closures. Memory therefore
holds one page of postings and the IDs and hosts of companies to look up, whatever the size of the window. The temporary tables live in a file outside the
application database that SQLite deletes when the process ends (in `SQLITE_TMPDIR`, or `/var/tmp`). Staging takes no
lock on the application database and writes nothing to it.

`write` first checks for [incomplete answers](#incomplete-answers), then finds the differences to the stored window without holding the write lock, and writes
only those, in this order:

1. the deletion of postings past their [age](#store);
2. postings that stopped being listed, with closures and reservations;
3. companies that are new, renamed or have a newer posting, and new official hosts;
4. new postings, those whose listing fields changed and those that became listed;
5. the deletion of value sets that no posting uses;
6. the run record, which also changes the time of the last update.

Each step is a short transaction. It treats its postings completely, [search rows](#search-tables) included, so a reader between two steps
sees every posting whole, some already as in this run and some still as in the last one. A step takes as many records as
fit in about 100 ms, at most 5,000, and the run pauses after it for as long as it took, at least 100 ms, so that the API and the runner get the write lock.

A run that ends in the middle leaves its finished steps. The next run compares again and writes what is still different; its `new` and `closed` then
count only what was left to write. A run that started before another run ended, or that is overtaken by a later one while it
writes, stops with `stale_import`. A company report computed during the steps can count postings of both runs; it is replaced after the next successful run.

A posting that did not change is not written, so observation times are not stored per posting: the run record holds
when the sweep started and ended and the newest source time it saw.

`store.importSnapshot` takes one complete sweep as a value through the same path; the local seed and tests use it.

## Removal on request

A company or a person can ask us to take a posting down. An operator does it [on the
host](../deploy/host/README.md#removing-a-posting-on-request), as the API's user and with the API's `JUSTUP_DB_PATH`,
`JUSTUP_DELETION_JOURNAL_PATH` and `JUSTUP_SHARED_STATE`. There is no page and no API for it. **A removal cannot be undone.**

1. Look it up by the posting's ID or address, or by the company's ID or name. It goes to standard input, so that it stays
   out of shell histories and logs:

   ```sh
   node server/remove-posting.mjs --find
   ```

   Paste it and press Enter and Ctrl-D. A posting is shown with its ID, title, company, address and dates, whether it is listed, and
   how many readers opened it. `postingsAtAddress` is the number of postings with exactly the same address. A company
   is shown with its ID, the IDs it has at the source (`sourceCompanyIds`), name, website, the number of its postings and the newest 20. An address is found also with
   `http://`, a `#…` part, `utm_…` parameters or a slash at the end. **An empty answer proves nothing:** the employer may
   have changed the address, or we may show the job from another one. Then look the company up by name, or by a part of
   it. Accents count: `Zurich` does not find `Zürich`.
2. Check that this is what the request means. Then choose one form. The ID given twice is the confirmation, and the
   number is the one from `--find`:

   ```sh
   # The address names this one job. Keeps the ID and the address out, so the job stays away also under a new ID.
   node server/remove-posting.mjs --remove posting-and-address <ID> <ID> <postingsAtAddress>
   # The address does not name this one job, for example a page with all jobs of the employer. Keeps only the ID out:
   # the same job can come back under a new ID.
   node server/remove-posting.mjs --remove posting-only <ID> <ID>
   # Everything of a company.
   node server/remove-posting.mjs --remove company <ID> <ID> <postings>
   ```

   Use `posting-and-address` whenever the address names the one job. With an address that several jobs share, it would
   also keep out every later job there, for good and without a sign, even when only one is stored today.

   With another number than the database has now, the command ends with `confirmation_mismatch` and removes nothing.
   Otherwise the answer is `done` with the number of postings and viewed marks erased, and `staysOut` says what is kept
   out for good; or it is `already_removed`. An unknown ID ends with `not_found`. `database is locked` means that an import was
   writing. After that, and after a command that was cut off, repeat it with the same ID. When a company was removed in
   part, `--find` gives the number that is left.

The answers go to standard output only. The posting leaves the feed, searches, company pages and reports at once,
and an open search within seconds. An open company page shows it until it is reloaded. A posting that has closed
can be removed for as long as the store holds it.

Removing a company takes all postings of every source it has, its known host and its catalogue entry, also one that
was published for a [request](api.md#companies-and-identity-requests) and has no postings yet. Follows of it end.
Its ID cannot be published again: `record-monitoring` ends with `company_removed`. Whoever requested it reads the state
of a company without a usable source, and nothing about a removal. For later requests the operator sets that state:
`blocked` with `source_evidence_unavailable`.

`justup_removals` keeps the kind, an ID and the time, for good: the source's ID of the posting or company, or the
SHA-256 hash of the address, never the address itself. The IDs of all postings erased with a company or an address
are kept too, so a posting that moves to another company or address stays out. Each step of an import leaves out a
posting whose ID, company or address was removed. The log line and the run record count it as `removed`, and
the [drop guard](#incomplete-answers) does not take it for a loss. The [deletion
journal](../server/README.md#private-deletion-and-recovery) has the removal too, so a restored backup repeats it.

Published [Hiring Wire](hiring-wire.md) editions name companies and numbers, never postings. New editions leave a
removed company out. There is no command to withdraw a published edition or to take a company out of one. An edition leaves the start page after at most 14 days and stays
readable at its own address while it is among the newest 52.

### Repeat removals after a loss

After a lost host or a lost deletion journal, removals newer than the last copy of the journal are gone. Go through
the requests in the mailbox and repeat them **before the first import**. The database may not hold the posting then, so `--remove`
ends with `not_found`. This form keeps out what is not stored:

```sh
node server/remove-posting.mjs --keep-out posting <ID> <ID>
node server/remove-posting.mjs --keep-out company <ID> <ID>
# Reads the address from standard input. It has to be exactly the one that the source sends: paste `address` from the
# saved answer.
node server/remove-posting.mjs --keep-out address
```

Do not paste the address from the person's mail. A slash at the end, `http`, `www.`, a `#…` part or a parameter makes it
another address, and the command still answers `done`.

One command keeps out one thing. To repeat `posting-and-address`, use both `--keep-out address` and `--keep-out posting`,
the second for every posting ID in the saved answer. The answer lists at most 20 of them; `postings` is their number.
To repeat `company`, use `--keep-out company` for every ID in `sourceCompanyIds`. So keep the answers of `--find` and
`--remove` with the request.

When the database does hold it, also under a slightly different address, the answer is `stored` with what it holds, and
nothing is recorded. If it is the same job, use `--remove`; otherwise use `--keep-out posting`.

### What to tell the person who asked

This is true after `posting-and-address`:

- "Justup no longer shows the posting. Our next imports keep it out as long as our source lists it under the same number
  or the same address. If both change, it can reappear. Write to us then."
- "Copies remain in our backups for up to 7 days. If we have to use one, the removal is repeated."
- "In Justup's database and its deletion record we keep the ID of the posting and a hash of its address, only to keep
  it out. We also keep your request and our record of what we removed, so that we can repeat the removal if data is
  lost."
- "The employer's own site and Jobseek may still show it."

After `posting-only`, the first and the third sentence are:

- "Justup no longer shows the posting. If the employer's site or our source lists the job again under a new number, it
  can reappear. Write to us then."
- "In Justup's database and its deletion record we keep the ID of the posting, only to keep it out. We also keep your
  request and our record of what we removed, so that we can repeat the removal if data is lost."

After `company`, they are:

- "Justup no longer shows the company or its postings, and new Hiring Wire editions leave it out. Editions already
  published may still name it. Requests that readers sent us about the company stay in their accounts until they delete
  them. If our source lists the company under a new number, it can reappear. Write to us then."
- "In Justup's database and its deletion record we keep the IDs of the company and of its postings, only to keep them
  out. We also keep your request and our record of what we removed, so that we can repeat the removal if data is lost."

## Request rate

Requests to each host are paced (`server/source-rate.mjs`): request starts are spaced evenly, shared by concurrent
requests, at no more than `JUSTUP_INGEST_SEARCH_REQUESTS_PER_MINUTE` (default 120) to the key endpoint and the
search host each. The runner paces the description host the same way ([descriptions](#descriptions)).

- **Advertised limits.** Every response is read for `RateLimit` and `RateLimit-Policy` (IETF drafts),
  `RateLimit-Limit`/`-Remaining`/`-Reset` and `X-RateLimit-Limit`/`-Remaining`/`-Reset`. A limit with a window
  lowers the host's rate to that limit. When the remaining allowance is 0, the next request waits for the reset.
- **Slow answers.** An answer that takes longer than 2.5 seconds, against the usual 1.75, is followed by a pause as long as the answer took.
  The source then works for the ingest at most half the time, until its answers are quick again. The same pause follows a failed attempt that took
  that long, such as a timeout.
- **Refusals.** A 429 or a 403 ends the run at once, with `source_rate_limited` or `source_refused`. The next run is the next
  hourly one.
- **Pause bound.** A request that would have to wait more than 60 seconds, for `Retry-After` or for a reset, is not
  sent; it fails with `source_rate_limited`.
- **Other failures.** A 5xx response, a failed search with a 5xx code, a network error, a connection that breaks inside the
  answer and an answer that is not JSON are retried twice, after `Retry-After` or after 1 and 2 seconds.

The description host may answer 429 once per request: it is asked again after `Retry-After` or half a second, at half the rate, down to
an eighth of the configured one.

## Deadline

A run sends requests for at most 50 minutes: until 5 minutes before `JUSTUP_INGEST_DEADLINE_MS` (default 55 minutes). At that cutoff:

- if the sweep or the lookups are unfinished, the run fails with `timeout` and records the
  failure, so `/api/v1/health` shows it as the last run;
- otherwise the remaining company reads are left to the next run, and the sweep is written.

The 5 minutes are room for the [writes](#staging-and-writing). Nothing in the run interrupts them. The unit stops the process after 60 minutes; the
finished steps stay, the run leaves no record of itself, and the next one writes the rest.

| Postings | Pages | Sweep at 1.75 s a page | Slowest page that still fits |
| --- | --- | --- | --- |
| 309,234 | 1,237 | 36 minutes | 2.4 s |
| 367,092 | 1,469 | 43 minutes | 2.0 s |
| 600,000 | 2,400 | 70 minutes: does not fit | 1.25 s |

1.75 seconds is the average over a window of 309,000 postings, worked out from ten requests for five pages between the
first and the last. Later pages take longer, up to 2 seconds. At the average pace a run reads at most about 428,000
postings; a larger window fails with `timeout`, although the store accepts 600,000.

The lookups take one request per 100 closed postings from the same time.

The timer starts a run at minute 30 of every hour and never two at once: a start that finds a run still going is skipped.

## Run log

The run prints one JSON line. On success:

```json
{"event":"ingest","status":"succeeded","found":48211,"seen":48190,"new":312,"updated":95,"closed":280,"withdrawn":4,"failed":3,"unknownPlaces":{"count":1,"ids":["13580120"]},"companiesUnread":0,"companyLookupError":null,"rebuilt":false,"compacted":false,"answerMs":{"median":1180,"max":2210},"durationMs":1561234,
 "hosts":{"key":{"requests":1,"rateLimited":0,"retries":0,"pausedMs":0,"advertised":null},
          "search":{"requests":196,"rateLimited":0,"retries":0,"pausedMs":0,"advertised":{"limit":600,"remaining":412,"resetSeconds":31,"windowSeconds":60}}}}
```

(Printed on one line.)

`found` is the source's count for the window, `seen` the postings stored as listed, `new` those not stored before,
`updated` those whose listing fields changed or that reopened, `closed` the closures and reservations recorded, `withdrawn` the postings of the window that
lost their listing without either,
`failed` the malformed hits and the records withheld as invalid, `unknownPlaces` how many place IDs the
[table of places](places.md) does not have and up to 20 of them (the run row stores the count), `companiesUnread` the companies without a
host that could not be read, and `companyLookupError` the error class that ended those reads, or `null`. `rebuilt` says
whether this run wrote the search tables anew. `compacted` says
whether this run merged the title index: `true`, `false`, or `"failed"` when it tried and could not, which only slows title
searches. `answerMs` is how
long the search host took to answer, from sending a request to the end of the answer; the run row stores both numbers. `fields` counts, per field, the hits that broke the
[contract](#source-contract), such as `{"seniority_id":{"type":41800}}` (`missing`, `type` or `length`), and `unusedValues` counts, per field, the stored postings
with a value the ingest could not use and left unknown: a word outside its lists (`employment_type`, `location_types`, `salary_period`), pay with crossed bounds or an unclear
unit (`salary_min`), or an unknown place without a name (`location_names`); each is there only when it has an entry. No value is logged. `hosts` gives, per host, the requests started (retries included), the 429 responses, the
retries, the time spent waiting for pacing, and the last rate limit the host advertised (`null` if it sent none).
On failure the line is `{"event":"ingest","status":"failed","error":"<class>","found":…,"answerMs":…,"durationMs":…,"hosts":{…}}`
(plus `refused` after [an incomplete answer](#incomplete-answers)),
the process exits with status 1, and the failure is recorded in `justup_ingest_runs`. `found` is the source's count
for the window once the first page has reported it, and `null` before that; the run row stores it too. Error classes include `key_unavailable`,
`key_host_mismatch`, `source_unreachable`, `source_rate_limited`, `source_refused`, `source_unavailable`, `source_invalid_json`,
`search_unavailable`, `search_invalid`, `source_field_missing`, `source_field_changed`, `sweep_too_large`, `sweep_incomplete`, `lookup_incomplete`, `timeout`, `stale_import`, `storage_full` and `internal_error`.
`storage_full` means that SQLite could not write: the disk with the database or with `/var/tmp` is full, or the database
reached its page ceiling. `storage_reserved` means that the run stopped itself because 1.75 of the 2 GiB are in use: the rest is kept for
readers, who could not sign in with a full database. Both leave the steps finished before. Every run deletes old postings first, so a run succeeds
again without help once enough postings have grown too old.

`GET /api/v1/health` reports the last run and the last successful run under `ingest`, each with its count of `unknownPlaces`, which never makes the answer unhealthy, and `storage:{ok}`, which is false
from 1.5 GiB in use. Pages that deletions freed do not count: they are filled again. `sweep:{ok}` is false when `failed` of the last
successful run is at least 25 and above 2.5% of `found`: the run was accepted, but those postings are missing from the listings.

## Sources

The crawler's registry decides which boards are sources. Justup does not check where a posting comes from. Every posting the sweep returns is admitted when it is active,
has content, is not `tdm_reserved` and was first seen inside the window.

## Source contract

`server/source-contract.mjs` lists the fields the run reads, each with its type and whether the source always sends it.
The run requests exactly these; anything else in a document is dropped. `server/fixtures/source-documents.json` holds invented documents in the
real shape, and the fake source and the local seed are built from the same shape.

Every hit is checked. One that lacks an always-sent field, has a field of another type or has location lists of different
lengths is malformed, and many of them [refuse the sweep](#incomplete-answers). The source leaves out the other fields when it does
not know them; `null` there means the same. A single hit therefore cannot show that the source dropped one, but a sweep of at least 1,000 hits
without a single value for it does.

| Field | Stored as |
| --- | --- |
| `first_seen_at`, `last_seen_at` | `firstObserved`, never the run time, and `lastObserved`. The source updates `last_seen_at` when a posting changes, not each time it sees it again. |
| `location_*` | Paired by position. Positive int32 IDs become decimal strings. A place that the [table of places](places.md) has is stored by its ID alone; another one also keeps the name the source sent, and becomes a known one in the first run after the table has it. Workplaces are `onsite`, `remote` and `hybrid`. |
| `seniority_id`, `occupation_id` | A positive int32 with its name becomes a label with a decimal string as ID; one without the other is unknown. |
| `salary_period` | `yearly`, `monthly` and `hourly` become `year`, `month` and `hour`. Pay in any other period, or in none, is unknown. |
| `salary_min`, `salary_max` | Whole units a year or month. Hourly amounts are sent in cents and divided by 100. From 15,000 on the source may mean whole units instead, so such hourly pay is unknown. Zero is no amount. Pay with a lower bound above the upper one is unknown. A lone `salary_min` can mean "from", "up to" or the exact pay, so the site shows it as a plain amount. |
| `experience_min_years`, `experience_max_years` | `-1` is unknown; a maximum of `99` is open-ended. |

An unknown place whose name is empty keeps its ID and workplace, and the site leaves it out of the list of places. A posting for `full_or_part` time matches
a search for full time and one for part time.

A value the ingest cannot use is stored as unknown and counted in the [log](#run-log). Whatever the ingest stores, the browser's decoder reads
(`server/source-contract.test.mjs`); should it meet a posting it cannot read, it leaves that one out and shows the rest. Control characters are removed from text fields. A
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
  hour; one that is over 512 KiB, not UTF-8, malformed or under 200 characters, for 14 days. The other postings
  are checked meanwhile. When a whole group of reads finds the host unavailable, the search also pauses for 5 seconds.
- **Not asked.** A posting that the rate, a 429 or the 15 seconds left unread stays undecided. Checking goes on when the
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

A job is eligible while it is listed and was first observed within 14 days. It is listed when it is active,
unreserved and returned by the last successful run. A job missing from that run is [closed](#closed-postings) or, if the source still has it without
content, only hidden; either returns when a later run sees it again. Visitors see jobs 48 hours to 14 days old; full-access accounts see all eligible jobs.

## Store

`justup_jobs` holds one row per posting first observed since UTC midnight 16 days ago, so the last 14 whole UTC days
can be counted, closed postings included. The feed shows only the last 14 days. A row holds the posting's lifecycle
(`active`, `reserved`, `closed_observed_at`), whether it is `listed`, [when it was first listed](schema.md#when-a-posting-was-first-listed), and its listing fields. A `CHECK` keeps a
listed row active and unreserved, so readers filter on `listed=1` alone. A partial index covers the listed rows by
first observation, and a full one covers every row by company. Feed pages, company pages, company reports and checks
of single postings read through these indexes and the primary key.

A record whose first observation differs from the stored one is withheld, loses visibility and is counted as failed; a
changed source company is applied. A `last_seen_at` later than the run's observation counts as the observation time.

`justup_companies` holds each source company's ID, name, slug and the first observation of its newest posting. A company
is deleted only on an operator's removal request, so it otherwise outlives its postings. `justup_catalogue` holds every
public company once in English name and ID order, with its folded name and official hosts (`server/catalogue.mjs`). Each
sweep commit, publication, unpublication and company removal brings it up to date in the same transaction and writes only
when something changed. Public catalogue pages read a range of it after the cursor's place in that order.

### Search tables

`server/job-search.mjs` keeps a compact copy of the listed postings for search and holds the queries on it.

| Table | Holds |
| --- | --- |
| `justup_job_feed` | One narrow row per listed posting, stored newest first: source company, folded title and one value set for each of location, language, workplace, employment type and seniority. `evidence_key` identifies the version of the posting that a verdict of the AI filter belongs to: a hash of its ID, title and company name. |
| `justup_value_sets` | Each distinct list of values some listed posting carries. The filter values on offer are read here; a seniority set also holds its name. |
| `justup_value_set_members` | Every filter value that matches a set. A place is its ID, or `sent:` and the folded name of an unknown one; Zurich also matches its canton and Switzerland. `de-CH` also matches `de`. Such wider values have `observed=0`. |
| `justup_job_titles` | A three-character index of the folded titles. Terms of one or two characters are looked up in the feed row instead. Titles are folded when a sweep writes them and each term once per query; a term over 100 characters or with more than 30 combining marks in a row matches no title. |

A search for a group, a metro area or a city with districts looks for its members too (`expand`).

Each run replaces the rows of changed postings and removes sets that no posting uses. Merged companies need no change
here: the queries resolve them. Once each UTC day the ingest merges the title index after its run, because replaced
titles slow title searches. It does so in short writes with pauses, and a merge that stops halfway goes on after the next
run.

`justup_search_rules` records the version of the rules that wrote these rows: `SEARCH_RULES` in `server/job-search.mjs`.
The number in it is raised when `fold`, `languageRanges`, `widerEmploymentTypes`, `fingerprint` or the filter values of a
posting give another result; a test fails until it is. The rest is the Unicode and locale data version of Node. A run that
finds another version writes a second set of the tables from its whole window, in batches of 10,000 postings with pauses,
and its commit puts that set in place. Readers see the earlier set until then and never a mix. Between a release with new
rules and that commit, a search folds its terms by the new rules and the stored titles are folded by the earlier ones. A
run that stops halfway changes nothing in the search tables, and the next one starts the second set again.

Each run deletes postings first observed before that midnight, and a successful one also run records older than 30 days.

Every connection limits the database to 2 GiB (524,288 pages of 4 KiB); a write past that fails.

Each successful run gets a new generation ID. The cursors of company positions and search results are keyset cursors on
`(first observed, id)`: a run does not invalidate them and they have no age limit. They are bound to the access mode and
to the company or the search, revision and owner. Cursors of a search with an AI condition and live snapshots follow the
generation.

## Tests

`npm run test:node -- server/ingest.test.mjs server/source-contract.test.mjs server/descriptions.test.mjs server/store.test.mjs server/feed.test.mjs server/catalogue.test.mjs server/job-search.test.mjs server/sweep-steps.test.mjs`
covers paging, closures, lookups, description reads, retries, pacing, 429 back-off and rate-limit headers, runs
that end after any step, freshness, cursor stability and the search tables. The tests use a
fake source (`server/fixtures/job-source.mjs`) behind an injected `fetch`; none reaches a real host.
