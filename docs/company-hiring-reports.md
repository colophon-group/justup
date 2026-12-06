---
summary: Public company hiring activity, sampled roles and reported salaries, without inventing coverage.
read_when: Changing company reports or the public reporting boundary.
---

# Company hiring reports

## Read the globe

Company pages highlight countries observed in current public listing samples.
The country list and its sample count are also readable in public HTML with
JavaScript disabled. An empty, stale or unmapped sample keeps the globe neutral
and labels the hiring countries unknown. The report's scope and observation
timestamps describe exactly which listings contributed.

Pointer dragging, wheel input, arrow keys and Home rotate or reset a fixed-scale
orthographic view. Horizontal touch dragging rotates; vertical touch gestures
and wheel input preserve native page scrolling. Browser zoom remains available.
There is no automatic movement, inertia, zoom or reduced-motion animation. See
[motion controls](motion-design.md#company-globe) and the local
[geography provenance](../web/src/features/companies/geography.md).

The company interface owns `tests/browser/company-globe.spec.mjs` for native
pointer/touch/wheel/keyboard controls, observed and unknown public HTML, reduced
motion and page scroll/zoom preservation. It runs in the browser CI lane against compiled
assets with local API fixtures and no provider calls (expected under 20 seconds).
`globe.test.ts` owns pure projection, geography and input-bound contracts in the
web lane. Existing web/browser impact rules select both for globe source changes.

## Read the public projection

`GET /api/v1/companies/:id/report` is a public, keyless, read-only projection.
It requires an existing public catalogue identity and returns its canonical
`companyId`. Unknown identities return 404. The route accepts no query parameters;
private scope selectors return `400 invalid_query`. It creates no visitor session,
task or source read. The standard API no-store/noindex headers still apply.

The report has `companyId`, `asOf`, `provenance`, `scope`, `freshness`,
`monitoringSince`, `sourceChecks`, `hiringHistory`, `hiringRoles`, `reportedSalaries`, `hiringFootprint` and
`methodology`. The browser decoder also accepts the optional
[report layout fields](#read-the-report-layout-fields). `asOf` is when the report was computed. Listing verification,
historical observation, source generation and publication have their own explicit
timestamps; none are replaced with the request time.

`provenance.importVerifiedAt` and `importGeneration` identify the last successful
ingest run. `sampleObservedFrom`/`sampleObservedThrough` are the actual minimum and
maximum per-record observation times among eligible sample rows (null for an
empty sample).

## Read current structured samples

`scope.kind` is `eligible_public_listing_sample`. Its `firstObservedFrom` and
`firstObservedThrough` describe the rolling 14-day to 48-hour source discovery
window. This is the same fresh, active, unreserved public eligibility boundary
used by the guest feed. It is independent of cookies, paid access, follows,
private requests and saved search criteria. `completeCompanyCoverage:false`
always applies: the source crawls the company's career pages, which need not list
every position the company has. Missing or stale import evidence produces unavailable sample
sections, not a zero-hiring claim.

`hiringRoles` contains `state`, `sampleSize`, `labelledSampleSize`,
`unknownSampleSize` and `items:[{id,name,count}]`. The labels are Jobseek's
structured leaf occupation ID/name, not a classifier run by this report or a
guess from titles. Older imports without occupation labels remain unlabelled.

`hiringFootprint` contains `state`, `source`, `sampleSize`, `knownSampleSize`,
`unknownSampleSize` and `countries:[{code,count}]`. The source
`jobseek_direct_country_locations_v1` uses only Jobseek's explicit `country`
locations whose GeoNames IDs map to a current ISO 3166-1 alpha-2 code. Both
types of import retain those direct location IDs and geographic types. Each
mapped listing contributes at most one count per country and may contribute to
more than one country. Unmapped listings stay in the denominator. City, region
and macro entries supply no evidence under this contract. A headquarters,
language, career-board locale or location label supplies no country evidence.
The `observed` state means at least one mapped listing in this public sample.
The `unknown` state supplies an empty country list and makes no claim about where
the company hires. The report's shared `scope`, `freshness` and `provenance`
give the observation window, verification times and import generation.

`reportedSalaries` contains `state`, `sampleSize`, `reportedSampleSize`,
`groupedSampleSize`, `incompleteSampleSize`, `unknownSampleSize` and
`groups:[{currency,period,sampleSize,min,max}]`. A group retains the lowest reported
lower bound and highest reported upper bound within that exact currency/period;
either bound can be null. If these aggregate endpoints cross, both are null:
the group's numeric bounds are unavailable, while its currency, period and
sample count remain attributable. For example, separate USD/year statements
`{min:100,max:null}` and `{min:null,max:50}` produce a group with `sampleSize:2`
and `min:null,max:null`, never a reversed or swapped band or zero pay.

`reportedSampleSize` counts listings with at least one numeric endpoint.
`groupedSampleSize` counts those with currency, period and individually ordered
or one-sided bounds, including observations in a group whose aggregate bounds
are unavailable. Missing currency/period and individually reversed ranges are
omitted from groups and counted in `incompleteSampleSize` (reported minus
grouped). `unknownSampleSize` counts listings with no numeric salary endpoint
(sample minus reported). Values are not converted, annualized, averaged or
presented as employee pay. A salary or role that belongs only to a withheld
recent listing never enters these samples.

The browser and public HTML share one validated report read for source links and
structured samples. Fresh, nonempty role and salary sections show the public
listing sample size and its first-observed window, never an overall openings
total. Role counts use the whole sample as their denominator and retain
unlabelled counts. Salary groups keep their exact currency, pay period and group
sample size; reported, unreported and incomplete counts stay explicit. Ordered
and one-sided bounds are displayed without conversion. Unknown aggregate bounds
retain their unit and sample count with no invented numeric range. Stale, empty
or unsupported numerical sections are omitted while company identity and
independent approved career-page links remain usable.

## Read attributable historical activity

`server/company-reports.mjs` reads the latest **published** frozen
`hiring_wire_editions` snapshot from the existing SQLite store. It accepts explicit
`jobseek-coverage-v1` and `jobseek-coverage-v2`, verifies the canonical stored hash, the edition period,
publication ordering and the shared fact compiler's schema. Source generation
must precede publication and publication must not be in the future. Revalidation
uses the frozen generation time: a valid historical edition does not disappear
merely because its ingestion was more than 24 hours ago. The API receives no
source directory, provider configuration, broker or queue constructor.

`provenance.history` is null when evidence is missing, malformed, unsupported,
unpublished, future, mismatched or tampered. Otherwise it contains
`{source,sourceVersion,snapshotId,asOf,generatedAt,publishedAt,sha256}`.
`freshness.history` is fresh before the next seven-day boundary and stale
afterward; an old attributable period remains explicitly historical. No failed
source refresh can replace it with a fabricated newer observation.

`monitoringSince` is null without source coverage evidence. When supplied, it is
the earliest `trackedSince` among the current recorded scopes for that canonical
company. It does not mean all company career pages were tracked from that date,
or that coverage was continuous. It is never derived from a current listing,
account request, import timestamp or catalogue publication.

`sourceChecks` is `{state,items:[{publicLink,trackedSince,lastVerifiedAt}]}` from
those same frozen scopes. The [v2 source contract](source-coverage.md) supplies
`publicLink:null|{url,status:"approved",provenance,approvedAt}`; v1 scopes retain
null links. State describes link evidence only: `available` for all linked scopes,
`partial` for some, `unavailable` for none or no history. It makes no live-health or
coverage-completeness claim. Missing verification remains null, unsafe metadata
closes historical evidence, and no scope identity/revision is public.

`hiringHistory` has `{state,scopeCount,points}`. Without usable historical evidence
it is `{state:"unavailable",scopeCount:0,points:[]}`. A recorded snapshot covers
the two half-open UTC weeks ending at its actual `asOf`; it does not establish
any older history. Every point is:

```text
{start,end,state,newListings,observedListings,completeScopeCount,scopeCount,reasons}
```

`newListings` is a distinct source listing count only when every recorded scope
was tracked before that week's start, verified through its end, and continuously
complete during the week. Then `state:"complete"` can truthfully include zero.
Otherwise `newListings:null` and the point is partial or unknown.
`observedListings` retains the distinct observations actually in the source
snapshot, with no assertion that the incomplete period contained only those
observations. `reasons` uses `new_scope`, `unverified_scope`, `stale_scope`,
`missing_history` and `interrupted_scope`. Duplicate observations on overlapping
career pages count once. Closing a current listing cannot rewrite historical
discovery activity. These measures describe listing activity, not hires or
headcount. No raw source scope IDs/revisions or posting IDs/bodies are public.

## Read the report layout fields

The browser report decoder (`web/src/api/decode.ts`) accepts five optional fields
for the report layout. The API does not compute them, so its responses omit
them, and a report without them decodes as before.

- `reportState` is `current`, `pending` or `stale`. It is required whenever
  `listingActivity`, `roleSalaries` or `skills` is present. A `pending` report
  carries none of those three.
- `fileNumber` is the company's catalogue number, an integer from 1 to 999999.
- `listingActivity` is `{through,daily,ranges,lastSevenDays,previousSevenDays,percentageChange}`.
  `through` is the UTC midnight that starts the report day. `daily` holds new
  listings per UTC day, oldest first, ending the day before `through`: 7 to 371
  entries, each a count or null for a day without coverage. The first entry is
  covered, so the length is the history available. The last entry is null exactly
  when `reportState` is `stale`. `ranges` lists, shortest first, every range of
  `7D` (7 days), `4W` (28), `3M` (90) and `1Y` (365) the series is long enough
  for; a longer range is absent, never padded. `lastSevenDays` and
  `previousSevenDays` sum the last 7 and the 7 before them, and are null if any
  of those days is uncovered or missing. `percentageChange` is
  `round((last − previous) / previous × 1000) / 10`, null without a nonzero
  previous week. The decoder recomputes `ranges` and the three comparisons and
  rejects a mismatch. The field is absent before 7 days of history exist.
- `roleSalaries` is `{state:"unavailable"}` or
  `{state:"available",period:"year",currencies:[{currency,sampleSize,roles:[{id,sampleSize,min,max}]}]}`.
  It follows `hiringRoles.state` and needs `hiringRoles` and `reportedSalaries`.
  Amounts are annual listing ranges in their own ISO 4217 currency, never
  converted; `min` and `max` are both present and ordered. A currency's
  `sampleSize` is at most its `reportedSalaries` group for that currency and
  `year`. Role ids are `hiringRoles` item ids; a role's samples across all
  currencies stay within its role count, and a currency's role samples within
  the currency's `sampleSize`.
- `skills` is `{state:"unavailable"}` or `{state:"available",sampleSize,items:[{name,count}]}`
  with at most 20 items. It follows `hiringRoles.state`, and `sampleSize` equals
  the role sample size. Each count is between 1 and the sample size.

`tests/browser/company-report-fixture.mjs` has synthetic full, pending, stale
and short-history reports; `web/src/api/companyReportElements.test.ts` decodes
them and rejects malformed values.

## Display approved career pages

Public company HTML and client navigation read the report’s `sourceChecks` through a bounded, validated projection. Only approved public HTTPS career links appear. Each link retains its supplied last-check date; an absent date produces no invented check status. A missing report leaves company identity readable, and a failed browser report read offers a separate retry. Legacy identity-source URLs never substitute for approved report links.

The browser and public HTML render the tracking start and the two weeks from the
same report. A fully covered week displays its verified listing count, including
zero. Incomplete weeks say “Incomplete coverage” and omit their count and bar.
Without a recorded snapshot the historical chart and tracking date are omitted.
The globe uses the [country sample](#read-current-structured-samples).

## Source identity

The ingest ([job data](job-data.md)) reads Jobseek's `company` collection in
exact-ID batches of 250 for every company of a swept job. It requests only
`id,website` using the same public search host and transient scoped search
key; the website is used only for companies with no recorded official host. The source repository defines `company.website`
explicitly in `apps/crawler/src/typesense_schema.py`; the public company-detail
reader uses the same field. Successful lookups emit only
`companyIdentities:[{companyId,officialDomain}]`, using the validated HTTPS website
hostname. No name, applicant-tracking-system URL, parent-domain guess or `www`
rewrite supplies identity proof. A shared host never merges distinct source IDs
or binds an imported company to an accepted request. Until a separately reviewed
identity link exists, requested and imported companies can remain separate on
the same domain; their reports, follows and priority stay separate too. Missing,
invalid or duplicate rows omit host metadata, and a failed lookup fails
the run. A recorded host is not replaced. No new credential, network host,
source write or crawler setup is involved. Raw source posting IDs/company IDs
remain unchanged. Existing stored aliases are preserved.

Stored `justup_company_aliases` rows where `source_company_id <> company_id` are kept as they are. A matching `official_domain` does not establish an identity link, and imports neither approve nor repair existing aliases.

`server/company-reports.test.mjs` owns real SQLite/publication/import/HTTP
contracts with synthetic source facts and fake editorial transport. It also
runs the real ingest against a fake public source. `server/ingest.test.mjs`
owns allowlisted occupation/domain evidence, lookup batches and missing or
failed lookup behavior.
