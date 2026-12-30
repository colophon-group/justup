---
summary: Public company hiring activity, sampled roles and reported salaries, without inventing coverage.
read_when: Changing company reports or the public reporting boundary.
---

# Company hiring reports

## Read the report page

`web/src/features/companies/CompanyPage.tsx` lays the report out in this order:
the masthead, the market block with the "Hiring over time." chart, four
metrics, the role mix beside pay per role, the hiring footprint beside "From the
listings", the company's Positions, and "On the record". A `pending` report
replaces everything between the masthead and Positions with "First report
incoming.". Each section renders only from fields the report carries; a
section whose sample holds no listing reads "No recent data", one of paused
listings "Updates delayed", a [withheld breakdown](#leave-out-thin-breakdowns) says why, and a missing figure is a dash.

- Masthead: the company's name, mark, and its `industry` and `description`
  when the company record has them. "Company file / 007" comes from
  `fileNumber` and "On record since" from `listingActivity.coveredFrom`.
  "See positions ↗" opens the Positions section.
- Positions (`CompanyPositions.tsx`): the company's eligible listings, 12 at a
  time, as the feed's own rows without the employer.
- Market block (`HiringOverTime.tsx`, geometry in `hiringChart.ts`): new
  listings in the last 7 days, the change against the 7 days before ("Comparison
  paused" for paused listings or an uncovered day, "No previous-week baseline"
  without a nonzero previous week), and the chart: a line of 7-day totals over
  daily bars. Only the ranges the history is long enough for are offered, 3M by
  default; a history under four weeks has no range and is drawn over four weeks,
  with "Before we started watching" over the days before the series starts when
  there are more than four of them. Arrow keys, Home and End
  inspect days and announce them; a visually hidden table lists the weekly
  totals of the range. Below 720px the chart is drawn 560 units wide.
- Metrics: the last 14 days are the two 7-day totals added, and a dash while
  listings are paused; salary disclosure is
  `reportedSalaries.reportedSampleSize` over the sample; remote roles are the
  remote workplace count over the listings that state a workplace, with the count
  of those that do not, and a dash when none does; hiring in counts the footprint's
  countries.
- Role mix: the role families in `hiringRoles` ranked by count, seven rows shown
  and the rest kept for screen readers, with the unlabelled count, and the experience mix in years
  as shares of the listings that state it, with the count of those that do not. Shares and the 7-day change read as a locale number
  with a closed-up "%".
- Pay per role: `roleSalaries`, one currency at a time, most-sampled currency
  first, at most seven roles, each range with its currency. Whole amounts read in
  thousands ("135k") and whole thousands from a million in millions ("10.5m"),
  never rounded. With listings in the role sample but no annual range it reads
  "No reported salary ranges yet."; with an empty sample, "No
  recent data", and with paused listings "Updates delayed"; without `roleSalaries` the panel is absent.
- From the listings: the workplace mix as shares of the listings that state one (a listing can
  report more than one mode), with the count of those that do not, and the five most frequent `skills`.
- On the record: the latest check, the approved career-page links, the delay
  notice for paused listings and the request link.

## Read the globe

The footprint globe appears once a report has loaded, never while it loads or
after a failed read. It sits beside the five countries with the most listings; the
rest of the list stays readable to screen readers, and the list and its sample
count are readable in public HTML with JavaScript disabled. An empty or
unmapped sample keeps the globe neutral and labels the hiring countries
unknown; for paused listings the neutral globe stands beside "Updates delayed".

Countries with listings are ink, other land cream, on a coral dotted ocean.
The view opens centred on the hiring countries, weighted by listings; when they
are spread so widely that their mean lies deep inside the globe, it centres on
the country with the most listings. Pointer dragging, wheel input and 8-degree
arrow-key steps rotate the view, each arrow moving the surface its way; Home and "Reset view" return to the opening
view. Horizontal touch dragging rotates; vertical touch gestures and wheel input
preserve native page scrolling. Browser zoom remains available. There is no
automatic movement, inertia, zoom or reduced-motion animation. See
[motion controls](motion-design.md#company-globe) and the local
[geography provenance](../web/src/features/companies/geography.md).

The company interface owns `tests/browser/company-globe.spec.mjs` for native
pointer/touch/wheel/keyboard controls, observed and unknown public HTML, reduced
motion and page scroll/zoom preservation, and `tests/browser/company-report.spec.mjs`
for the report layout in each state at 1411px and 390px. Both run in the browser
CI lane against compiled assets with local API fixtures and no provider calls.
`globe.test.ts` owns pure projection, centring, geography and input-bound
contracts and `hiringChart.test.ts` the chart geometry, in the web lane.

## Read the public projection

`GET /api/v1/companies/:id/report` is a public, keyless, read-only projection.
It requires an existing public catalogue identity and returns its canonical
`companyId`. Unknown identities return 404. The route accepts no query parameters;
private scope selectors return `400 invalid_query`. It creates no visitor session,
task or source read. The standard API no-store/noindex headers still apply.

The report has `companyId`, `asOf`, `provenance`, `scope`, `freshness`,
`monitoringSince`, `sourceChecks`, `hiringHistory`, `hiringRoles`, `reportedSalaries`, `experienceMix`,
`workplaceMix`, `hiringFootprint` and `methodology`. The browser decoder also accepts the optional
[report layout fields](#read-the-report-layout-fields). `asOf` is when the report was computed: once per company after each ingest run or published Hiring Wire edition, and when that edition turns a week old, on the first request,
and again only when that result was dropped from memory. The sample's window ends 48 hours before `asOf`, so a kept
report never includes a listing that guests may not see. Missing or stale import evidence is judged on every request. Listing verification,
historical observation, source generation and publication have their own explicit
timestamps; none are replaced with the request time.

`freshness.listings` is `fresh` until 24 hours after the source's last change that a successful ingest run read, and
`unavailable` from then on or without such a run ([freshness](job-data.md#freshness)). `fresh` therefore means
usable, not live.

`provenance.importVerifiedAt` and `importGeneration` identify the last successful
ingest run. `importVerifiedAt` is the source's last change that it read. `sampleObservedFrom`/`sampleObservedThrough` are the start and end of that
run, which observed every eligible sample row (null for an empty sample).

## Read current structured samples

`scope.kind` is `eligible_public_listing_sample`. Its `firstObservedFrom` and
`firstObservedThrough` describe the rolling 14-day to 48-hour source discovery
window. This is the same active, unreserved public eligibility boundary
used by the guest feed. Follows, private requests and saved search criteria do
not change it, and one report is computed for all readers. Only the
[thin breakdowns](#leave-out-thin-breakdowns) depend on the reader's access. `completeCompanyCoverage:false`
always applies: the source crawls the company's career pages, which need not list
every position the company has. Missing or stale import evidence produces unavailable sample
sections, not a zero-hiring claim.

`hiringRoles` contains `state`, `sampleSize`, `labelledSampleSize`,
`unknownSampleSize` and `items:[{id,name,count}]`, at most nine. Each item is a
role family: one of Jobseek's occupation domains, with its slug as `id` and its
English label as `name`. `server/occupation-domains.mjs` maps Jobseek's
occupation IDs to the domains. A listing without an occupation, or with an ID
that is not in the table, counts as unlabelled; nothing is guessed from titles.
The browser shows its own label for the slug
(`web/src/features/companies/occupationDomains.ts`) in the interface language.

Both `experienceMix` and `workplaceMix` are
`{state,sampleSize,labelledSampleSize,unknownSampleSize,items}`, with items
`{min,max,count}` in years for experience and `{mode,count}` (`onsite`, `remote`,
`hybrid`) for workplace, and only `{state}` when the listings are stale.

`hiringFootprint` contains `state`, `source`, `sampleSize`, `knownSampleSize`,
`unknownSampleSize` and `countries:[{code,count}]`. The source
`geonames_place_countries_v1` takes the country of each place from its GeoNames
ID and the [table of places](places.md), as an ISO 3166-1 alpha-2 code: a city
or region counts for its country. Each mapped listing contributes at most one
count per country, also with two cities there, and may contribute to more than
one country. A group such as EMEA, an unknown ID, and Kosovo, which has no code,
give no country; a listing with nothing else stays in the denominator as
unmapped. A headquarters, language, career-board locale or location label supplies no country evidence.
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
structured samples, laid out as in [the report page](#read-the-report-page).
Workplace and experience shares count the listings that state one, and the number
of those that do not stands beside them. Pay disclosure is a share of the whole sample. Pay is shown only as annual ranges per role in their own
currency, never converted. Unavailable or empty samples show no figure, while
company identity and independent approved career-page links remain usable.

## Leave out thin breakdowns

Without full access, a breakdown needs at least five listings: over fewer it
would nearly describe the listings themselves. `SMALLEST_BREAKDOWN` in
`server/company-reports.mjs` holds the number, and the server applies it to each
answer; the kept report stays complete.

- In a sample of one to four listings, `hiringRoles`, `experienceMix`,
  `workplaceMix` and `hiringFootprint` each become
  `{state:"too_few",sampleSize,minimum}` if they know something about a listing.
  A section that knows nothing stays as it is: full access shows no more.
  `reportedSalaries` with a group becomes the same with `reportedSampleSize`, the
  number of listings with pay.
- In a larger sample, a `reportedSalaries` group of one to four listings has null
  `min` and `max`. Currency, period and count remain.

In the place of a breakdown the page says "Fewer than 5 recent listings." and,
once the session shows that the reader has no full access, "Full access shows
this breakdown."; the number comes from `minimum`. Public HTML carries the answer
for a reader without full access. The browser reads the report again when full
access is known or changes; a report with nothing withheld stays on the page
meanwhile. The decoder judges each section by itself. It refuses `roleSalaries` beside withheld roles or pay, and
`skills` beside withheld roles.

## Read career-page tracking

`server/company-reports.mjs` reads the latest **published** frozen
`hiring_wire_editions` snapshot from the existing SQLite store. It accepts explicit
`jobseek-coverage-v1` and `jobseek-coverage-v2`, verifies the canonical stored hash, the edition period,
publication ordering and the shared fact compiler's schema. Source generation
must precede publication and publication must not be in the future. Revalidation
uses the frozen generation time: a valid historical edition does not disappear
merely because its ingestion was more than 24 hours ago. The API receives no
source directory, provider configuration or queue constructor.

`monitoringSince` is null without source coverage evidence. When supplied, it is
the earliest `trackedSince` among the current recorded scopes for that canonical
company. It does not mean all company career pages were tracked from that date,
or that coverage was continuous. It is never derived from a current listing,
account request, import timestamp or catalogue publication. The browser decoder
does not read it.

`sourceChecks` is `{state,items:[{publicLink,trackedSince,lastVerifiedAt}]}` from
those same frozen scopes. The [v2 source contract](source-coverage.md) supplies
`publicLink:null|{url,status:"approved",provenance,approvedAt}`; v1 scopes retain
null links. State describes link evidence only: `available` for all linked scopes,
`partial` for some, `unavailable` for none or no history. It makes no live-health or
coverage-completeness claim. Missing verification remains null, unsafe metadata
closes historical evidence, and no scope identity/revision is public.

The server's response also carries `provenance.history`, `freshness.history` and a
two-week `hiringHistory` from the same snapshot. The browser decoder drops them;
the report reads its hiring history only from `listingActivity`.

## Read the report layout fields

The browser report decoder (`web/src/api/decode.ts`) accepts five optional fields
for the report layout. The API does not compute them, so its responses omit
them, and a report without them decodes as before.

- `reportState` is `current` or `pending`, as the server decides. It is
  required whenever any of the other four is present. A `pending` report carries
  no numeric field: none of `hiringRoles`, `reportedSalaries`, `experienceMix`,
  `workplaceMix`, `hiringFootprint`, `listingActivity`, `roleSalaries` or `skills`.
- `fileNumber` ("Company file / 007") is assigned once when the company enters
  the catalogue. It is stable, never reused and not a list position. The decoder
  accepts an integer from 1 to 999999.
- `listingActivity` is `{coveredFrom,through,daily}`, the only source of the
  "Hiring over time." history. `coveredFrom` is the UTC midnight that starts the
  first covered day of the company's history, and `through` the UTC midnight
  that starts the report day. `daily` holds new listings per UTC day, oldest
  first, ending the day before `through`: one entry for each of the last
  min(371, days from `coveredFrom` to `through`) days, each a count or null for a
  day without coverage. Any entry may be null, including the first.
- `roleSalaries` is `{state:"unavailable"}` or
  `{state:"available",period:"year",currencies:[{currency,sampleSize,roles:[{id,sampleSize,min,max}]}]}`.
  It follows `hiringRoles.state` and needs `hiringRoles` and `reportedSalaries`.
  Amounts are annual listing ranges in their own ISO 4217 currency, never
  converted; `min` and `max` are both present and ordered. Each currency has a
  `reportedSalaries` group for that currency and `year`. The currency's
  `sampleSize` is at most the group's, and every role range lies within the
  group's bounds. Role ids are `hiringRoles` item ids; a role's samples across all
  currencies stay within its role count, and a currency's role samples within
  the currency's `sampleSize`.
- `skills` is `{state:"unavailable"}` or
  `{state:"available",sampleSize,items:[{id,name,count}]}` with at most 20 items,
  keyed by `id` like `hiringRoles`. Ids and names are Jobseek's `technology_ids`
  and `technology_names`, which the ingest does not import. It follows
  `hiringRoles.state`, and `sampleSize` equals the role sample size. Each count is
  between 1 and the sample size.

`web/src/features/companies/listingActivity.ts` works out the rest from `daily`:

- the chart ranges, `4W` from 28 days, `3M` from 90 and `1Y` from 365, with no
  range below 28 days;
- the new listings in the last 7 days and the 7 before them, each null if a day
  is uncovered or missing;
- the change between the two in whole percent, null without a nonzero
  previous week;
- whole weekly totals.

The "LAST 14 DAYS" metric is the sum of the two 7-day totals. Without `listingActivity` it is left out.

`tests/browser/company-report-fixture.mjs` has synthetic full, pending, paused,
short-history and source-only reports, an available sample with no listing,
pay reported only by the hour and month, and nine roles across seven countries;
`web/src/api/companyReport.test.ts` decodes them and rejects malformed
values.

## Display approved career pages

Public company HTML and client navigation read the report’s `sourceChecks` through a bounded, validated projection. Only approved public HTTPS career links appear. Above the links, "Last checked" shows one date: the latest `lastVerifiedAt` among the report's `sourceChecks`, with no per-link date. Without any `lastVerifiedAt` the line is absent; a pending report without links reads "Not checked yet". A missing report leaves company identity readable, and a failed browser report read says "Report unavailable." with its own retry. While the browser reads the report the page says "Opening the company report…". Legacy identity-source URLs never substitute for approved report links.

The browser and public HTML render "On record since" and the "Hiring over
time." chart from the same report's `listingActivity`. In the chart's weekly
table, a week with an uncovered day says “Incomplete coverage”. Without
`listingActivity` both the market block and "On record since" are omitted.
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
or binds an imported company to an accepted request. Only a monitoring approval
that names the source company joins the two; until then requested and imported
companies on one domain have separate reports, follows and priority. Missing,
invalid or duplicate rows omit host metadata. A failed lookup leaves the
remaining hosts unread, and the next run asks for them again. A recorded host is not replaced. No new credential, network host,
source write or crawler setup is involved. Raw source posting IDs/company IDs
remain unchanged. Existing stored aliases are preserved.

Stored `justup_company_aliases` rows where `source_company_id <> company_id` are kept as they are. A matching `official_domain` does not establish an identity link, and imports neither approve nor repair existing aliases.

`server/company-reports.test.mjs` owns real SQLite/publication/import/HTTP
contracts with synthetic source facts and fake editorial transport. It also
runs the real ingest against a fake public source. `server/ingest.test.mjs`
owns allowlisted occupation/domain evidence, lookup batches and missing or
failed lookup behavior.
