---
summary: HTTP rules, routes and response shapes of the Justup API.
read_when: Connecting the browser or another client, or adding a backend route.
---

# API

The API serves Jobseek imports, [accounts](auth.md), search interpretation, optional residual matching, reading preferences, live result delivery, company requests, public company reports and Hiring Wire editions under `/api/v1`. [Stripe test billing](account-billing.md) defaults off. The API does not write to the crawler.

## Runtime boundary

The authenticated `/account/billing` routes expose approved test offers, private hosted operations and current reconciliation. Only the exact raw signed `POST /billing/stripe/webhook` bypasses browser Origin/CSRF; the edge must preserve `Stripe-Signature` and raw body there. Account deletion with a provider binding returns a pending/unavailable error until provider termination is confirmed, then erases every owned row atomically. [Billing contracts](account-billing.md) define the exact DTOs, role-specific keys, foreign-key compatibility guard and retention. No live key or payment is accepted.

The API uses Node.js 24 ES modules, built-in HTTP/crypto/SQLite and one bounded runner. SQLite stores accounts, searches, requests and task state. No additional database service or auth vendor is used.

## HTTP rules

A protected API origin requires private frontend authentication before every route, including health, body reading and application dispatch. The frontend sends `X-Justup-Ingress` with the shared 32-byte base64url secret (43 canonical ASCII characters) and exactly one plain IPv4 or IPv6 address in `X-Justup-Client-IP`. Missing, wrong or repeated credentials and missing, malformed or repeated addresses return generic HTTP 403. Hostnames, ports, brackets, address lists and IPv6 zone identifiers are rejected. The API ignores other forwarding headers. This credential belongs only to the private frontend runtime and API; it never goes to browsers. The frontend drops every `X-Justup-` header of a request from outside except a valid `X-Justup-Locale` and `X-Justup-Check`.

After ingress authentication, [`server/rate-limit.mjs`](../server/rate-limit.mjs) counts requests by the minute and new visitors by the hour:

| Counted for | Reads a minute | Result pages a minute | Mutations a minute | New visitors an hour |
| --- | --- | --- | --- | --- |
| One reader: a live account session or a live visitor, at any address | 120 | 30 | 30 | |
| All accounts of one site | 6,000 | 120 | 600 | |
| All visitors of one site | 6,000 | 120 | 600 | 200 |
| Requests that name no reader, one network | 3,000 | none | 300 | 20 for an IPv6 /64 |
| Requests that name no reader, one site | 6,000 | none | 600 | |

A network is an IPv4 address (IPv4-mapped spellings included) or the /64 of an IPv6 address. A site is an IPv4 address or an IPv6 /48. Accounts, visitors and requests without a reader are counted apart, so none of the three can use up another's part. Sign-in requests are mutations like any other.

The numbers follow from what the page sends: loading it takes about 8 reads. So 120 reads serve one reader with several tabs. 6,000 are 50 readers at that ceiling, or 750 page loads a minute; 3,000 are 375 page loads. The API answers at least 25,000 session reads a minute from one process on a laptop, so 6,000 of them are about a quarter. A page of search results costs 5 to 195 ms of processor time with 309,000 postings, and opening a live stream computes one too, so both count as result pages and not as other reads; `JUSTUP_RESULTS_PER_MINUTE` and `JUSTUP_RESULTS_SITE_PER_MINUTE` change its limits. An open AI search that is still being checked asks for up to 20 a minute, which leaves its reader about 10 for scrolling. Over the limit the page keeps its rows, waits as long as `Retry-After` says and asks for the same results again. Asking which shown rows still match counts as another read. 200 new visitors an hour are 4,800 in the visitor lifetime of 24 hours, below the table's 5,000.

A network gets 10 new accounts an hour. A refused request does not count against the site.

What one person can still do to others at the same site: use up the part of requests without a reader, so that signed-out people who have no visitor yet can neither read nor sign in for as long as the flood lasts, and up to a minute longer; use up the hour's 200 new visitors, so that new people there can read and sign in, but not save a draft or search, for up to an hour; fill the part of visitors with 50 visitors, or of accounts with 50 accounts, at full speed; and use up the result pages of either part with 4, so that the others there wait up to a minute for theirs.

[Code limits](auth.md#limits) apply on top. Over a limit the API answers 429 `rate_limit` with `Retry-After`. Each category keeps hashed readers, networks or sites in its own table of at most 10,000; a full table forgets its oldest entry and never refuses a new one. The Stripe webhook has [limits of its own](account-billing.md), which none of these touch. At most 32 request bodies are read at once for one account or visitor, or for one site when the request names neither; the next gets 429. An answer sent before the whole body arrived also ends the connection, and a request must arrive within 15 seconds, checked every 5. Request identity never changes the shared socket, and application ownership still comes only from the session. With no ingress secret, generic local development/test composition uses the direct socket and ignores every supplied forwarding header.

All browser calls use same-origin `/api/v1` routes. Bodies and responses are JSON except the workspace event streams, which use `text/event-stream`. Times are ISO 8601 UTC; job discovery timestamps always retain their source value. IDs come from the server. Private records derive ownership from the session, never a supplied account ID.

API responses use `Cache-Control: private, no-store` and `X-Robots-Tag: noindex` in every frontend mode. `X-Justup-Release` names the API source commit on every answer; an open page [compares it with its own](../web/README.md#open-pages-and-releases) when something fails. Do not send hidden job IDs, titles, bodies or URLs and rely on browser blur for access control. Mutation requests require the session cookie, an allowed `Origin` and `X-CSRF-Token`. The token of a signed-out reader is bound to a cookie that lasts an hour; without it a mutation answers 403 `forbidden` before its body is read. The browser then reads `/session` for a new token and repeats the request once, unless the session now belongs to another reader. Authentication uses a host-only, HttpOnly, Secure, SameSite=Lax opaque session cookie. Local test HTTP is a separately explicit configuration.

Errors use the following shape, with safe messages and no provider output or secrets:

```json
{"error":{"code":"revision_conflict","message":"This search changed. Reload it and try again.","requestId":"request-id"}}
```

Use 400 for malformed input, 401 for a missing/expired session, 403 for denied access, 409 for stale revisions/previews, 422 for unsupported requirements, 429 for a usage limit and 503 for an unavailable dependency. A 429 or 503 carries `Retry-After` in seconds: the known wait up to a month, or 60 when the length is unknown. It is omitted when no wait helps or its length is unknown to the server: the monthly model budget, a used-up monthly mail quota at the provider and the caps on saved searches, visitor searches, drafts and company requests.

## Accounts, admission and sessions

People sign in with an email address and a one-time code. The first sign-in creates the account and starts its [free week](account-billing.md#the-free-week). Accounts have no age limit; sessions expire 30 days after the sign-in. See [accounts](auth.md).

Sign-in and private processing stay disabled until the Privacy and Usage pages for the effective language are configured as reviewed. The [processing admission guide](processing-admission.md) defines fixed-locale approval, explicit fallback, session metadata and the shared account/visitor queue proof. The pages are frontend-owned; there is no policy JSON endpoint.

| Route | Input or result |
| --- | --- |
| `GET /session` | Viewer or null, server time, access rules, CSRF token, authentication availability, capabilities and policy URLs/version. |
| `POST /auth/code` | `{email,acceptance:{usageVersion,locale,adultAndCapable:true}}` → `202 {requested:true}`, the same for every address. Mails a one-time code. The current admitted version and the resolved request locale are required; the action accepts the Terms and attests 18+ and legal capacity. |
| `POST /auth/session` | `{code}` → `201` with a new account or `200` with an existing one: session body and `visitorHandoff`. |
| `POST /session/logout` | Revoke the current session, clear its cookie and establish fresh stateless guest authority before tab revalidation. A competing or repeated revoked-session request returns 401 without cookies. |
| `POST /account/deletion-code` | `{}` → `202 {requested:true}`. Mails a deletion code to the account's address. |
| `DELETE /account` | `{code}` → confirmed deletion only after any required provider termination; pending/unavailable termination retains the account and the code. Successful deletion erases sessions, outstanding codes, registration acceptance, private searches, requests, tasks, billing and free-period records. The keyed [record of a used free week](account-billing.md#the-free-week) stays. |
| `GET /follows` | `{accountId,revision,items:[{companyId,followedAt}],invalidatedSearchIds:[]}`. |
| `PATCH /follows/:companyId` | `{followed,expectedRevision}` → current owner-bound follow snapshot; canonical catalogue ID required. |
| `GET /preferences?languages=de-CH,fr,en` | Saved interface override, supported locales and resolution against the ordered browser list. |
| `PATCH /preferences` | `{expectedRevision,interfaceLocale}` → saved owner-bound preference snapshot. |

Session example:

```json
{
  "serverTime":"2026-10-31T16:00:00Z",
  "user":{"id":"account-id","email":"tester@example.test"},
  "expiresAt":"2026-11-30T16:00:00Z",
  "access":{"kind":"free","fullAccess":true,"legacy":false,"billingEnabled":false,"until":null},
  "authentication":{"method":"email_code","loginEnabled":true,"codesEnabled":true,"codesResumeAt":null,"reason":null,"pendingCode":null},
  "csrfToken":"opaque-token",
  "capabilities":{"search":true,"aiMatching":true,"companyRequests":true,"sse":false,"follows":true,"viewed":true,"preferences":true,"hiddenMatchCounts":true},
  "plusOnSale":false,
  "policies":{"privacyUrl":"https://site.example.test/privacy.html","usageUrl":"https://site.example.test/usage.html","version":"reviewed-version","reviewed":true,"locale":"en","reviewedLocale":"en","fallback":false}
}
```

The URLs and enabled flags above are illustrative; the response reports the actual configuration and provider availability. A visitor has `user:null`, `access.kind:"guest"` and `fullAccess:false`. With reviewed policies and the composed visitor service, signed-out visitors can submit and refine cookie-owned searches through `/visitor/searches`, read only eligible older matches and confirmed hidden counts, and persist unsent drafts through `/visitor/workspace`. See the [visitor-search contract](visitor-search.md) for temporary retention, Origin/CSRF checks, exact workspace compare-and-set, viewed actions, durable draft recovery and atomic sign-in handoff. Account routes retain their existing account requirement.

`plusOnSale` says whether Plus can be bought ([sale](account-billing.md#open-and-close-the-sale)); `capabilities.billing` says whether a Stripe action can run now.

An account's `access.kind` is `paid`, `cancelled` or `past_due` while a subscription's paid period runs (`until` is its end), `access.plan` is then `weekly` or `monthly`, and `access.renewalStopped` is true when no renewal follows. `access.cancelling` is true while a cancellation the reader asked for has not reached Stripe; the server keeps trying. A renewal that is still being billed stays `paid` for at most three hours past that end, and `until` is then this limit; `billedUntil` is the end of the period being billed, or null until it is known. `past_due` with `fullAccess:false` means that a renewal payment failed and the paid period is over: the subscription exists and waits for a payment on its invoice's own page. It is `free` with `fullAccess:true` before Plus first went on sale (`until` is then null), during a free week or, with `legacy:true`, a welcome month; `paymentDue:true` then says that a subscription exists too and waits for a payment (`cancelling` can accompany it). Once every grant has ended it is `expired`, with `ended` naming the grant that ended last: `free_period` or `paid`, by end time, where a subscription that never settled a payment does not count. `description` follows `ended` ("Your free period has ended." or "Paid access has ended."). It is `pending` while a payment or the account's deletion is being settled and nothing else gives access. `renewalStopped:true` and `cancelling` also accompany `pending` and `free` while a subscription exists. `capabilities.cancelRenewal` says that a cancellation is accepted, also while `capabilities.billing` is false. `subscribed:true` is present while a subscription exists that deleting the account would end, also when its payment is late or being checked.

Choose signed-out workspace scope from `user:null` plus `capabilities.visitorSearch:true`, even while `visitor:null`. Session and fresh workspace/search hydration remain stateless. A valid current ownership hint reads the empty revision-zero workspace and `{items:[]}` without allocating. The first meaningful `PATCH /visitor/workspace` atomically saves a `drafts.new` string and temporary owner, without a model or task. Empty bootstrap writes allocate nothing; ordinary compare-and-set recovery handles a lost save response. Storage admission is independent of `capabilities.search`. `visitor` names a live visitor also while the policies are not reviewed or `authentication.reason` is `dependency_unavailable`: the cookie keeps its fixed deadline, `capabilities.visitorSearch` is false, and visitor routes other than deletions return 503. An expired or deleted visitor is `null`. See the visitor contract for exact bootstrap, clearing and cookie-revocation behavior.

`authentication.reason` is null or `policy_unavailable`, `dependency_unavailable`. Sign-in requires reviewed configured policies and a working cleanup of expired sessions. A deletion whose record cannot be written returns 503 `deletion_unavailable` and changes nothing; its code stays valid. `codesEnabled` additionally requires a runner that can send mail; without it a code already received still works. Stable cookies are `__Host-justup_session`, `__Host-justup_csrf` and `__Host-justup_code`, with explicit localhost-only variants. The server default policy version `product-draft-5` is unreviewed. Model availability is separate from sign-in and account deletion. A wrong code returns `code_invalid` and a missing, used or expired one `code_expired`, both while preserving a valid session; an expired session returns `unauthenticated`.

Accounts with `access.fullAccess:true` can read eligible imported jobs first observed within 14 days. Visitors can read only jobs first observed 48 hours to 14 days ago. A signed-in account without full access receives the same withheld-job protection as a visitor. Access is rechecked on every result page.

[Reading state and language preferences](reading-preferences.md) defines the full follow, option and locale contract. Follows and explicit unfollows survive sessions and are removed with the account. A follow change invalidates affected followed-only search revisions; reload the returned `invalidatedSearchIds`. The interface preference DTO is `{accountId,revision,interfaceLocale,supportedInterfaceLocales:["en","de","fr","it","es"],defaultInterfaceLocale:"en",resolvedInterfaceLocale}`. Null means ordered browser matching with regional-to-base normalization and English fallback; an explicit supported locale wins. Browser lists are not stored. Posting languages are independent of this interface choice.

## Searches, tasks and results

| Route | Input or result |
| --- | --- |
| `GET /searches` | Account-owned saved searches. |
| `GET /search-options` | Available imported posting-language `{id,name}` values, one per distinct canonical tag, and explicit any/OR/intersection semantics. |
| `POST /searches` | `{query,requestKey,options?,presentationLocale?}` → new search and bounded interpretation task. |
| `PATCH /searches/:id` | `{query,expectedRevision,requestKey,presentationLocale?}` → interpretation task; preserve the last accepted revision until validation succeeds. |
| `PATCH /searches/:id/options` | `{expectedRevision,followedOnly,postingLanguages}` → updated `{search}` without inference. |
| `POST /searches/:id/confirm` | `{proposalId,expectedRevision}` → explicitly accept a warned partial configuration; never apply one silently. |
| `DELETE /searches/:id` | Delete that search and invalidate its tasks/cursors. |
| `GET /tasks/:id` | Owner-only pending/running/succeeded/warning/failed task result. |
| `GET /searches/:id/results?revision=…&cursor=…&limit=12` | Confirmed eligible matches and how far the AI filter has checked. |
| `POST /searches/:id/results/shown` | `{revision,ids}` → `{searchId,revision,matching}`: which of at most 200 shown rows are still results. Changes nothing. |
| `GET /workspace/events?searchId=…&revision=…` | Cookie-authorized active-search SSE snapshots with opaque resume identity. Visitors use `/visitor/workspace/events` with the same required parameters. |

The [live-results contract](live-results.md) defines how a snapshot and the answer about shown rows change a displayed list. A partial or pending snapshot erases nothing. Close and reopen on active-tab changes: inactive tabs cannot queue classification work through a stream. The transport rechecks current cookie authority and protection gates throughout the connection, reconciles access/closure/expiry, and refreshes authoritatively on reconnect. It does not advance ordinary result cursors or delivery offsets. Events are limited to 1 MiB.

Long work returns `202` with `{search,task:{id,status:"pending"}}` or `{request,task:{id,status:"pending"}}`. Poll the owner-only task with bounded backoff. Its completed result contains the accepted search/request or a warning/clarification. `requestKey` makes retried submissions idempotent. The runner stores leases, uses execution/time/output limits and recovers interrupted work without duplicating acceptance.

The full public task shape is `{id,kind,status,createdAt,updatedAt,result,error}`. Pending/running tasks have null result/error. A succeeded task returns `result:{search}` or `result:{request}`. A warned search returns `result:{proposal:{proposalId,searchId,expectedRevision,query,title,description,configuration,requirements,warnings}}`; company clarification returns `result:{request}` with its clarification state. A failed task has null result and safe `error:{code,message,retryable}`. Internal payload, output, lease and raw provider diagnostics never serialize.

`POST`/`PATCH` search submissions return the full public task alongside the search. A first pending search has revision zero and an empty title until its interpretation is accepted; an edit preserves its last accepted revision plus its draft. Confirmation returns `200 {search}`. `GET /searches` and `GET /company-requests` return `{items:[...]}`; deleting one returns `200 {deleted:true}`.

New-search creation atomically associates a matching saved new-tab draft with the exact new search ID while enqueuing its task. Comparison trims only leading/trailing whitespace and moves the raw saved text unchanged. With no saved new draft and no other active tab, it associates raw direct-submission text instead. It preserves newer text and another active tab. Search deletion removes only its associated workspace key and selection inside the deletion transaction. The response stays `{search,task}`: re-read workspace after creation, and recover a lost response through workspace/search hydration and the same request key. An idempotent retry never associates another draft. No additional pending-create table or token is used.

An accepted search has `{id,revision,query,title,description,configuration,requirements,warnings,options,status:"ready"}`. `options` defaults to `{followedOnly:false,postingLanguages:[]}`. An empty language set means any; a selected set uses OR and excludes unknown posting language. Each selected tag matches by RFC 4647 basic filtering: `de` matches `de`, `de-CH` and `de-AT`, while `de-CH` does not match `de`; `no` also matches `nb` and `nn`. Its intersection with query-derived requirements and follows runs before residual AI and hidden-match evaluation. Query and selected languages intersect to the narrower tag where one matches the other (`de` with `de-CH` gives `de-CH`, either way round); conflicting language requirements produce zero matches without loosening either side. A selection holds at most 64 BCP 47 tags, stored in canonical form; extensions, private use and `qaa`–`qtz` are rejected, and tags need not appear in the imported catalogue. Visitor language options use `/visitor/search-options` and `/visitor/searches/:id/options`; followed-only requires an account. The browser shows the user's query, generated tab title and warnings; the collapsed description is accepted metadata, not a separate visible criteria summary. Keep drafts/proposals distinct from this accepted state. A timeout, failed normalization, unresolved hard requirement or stale response cannot overwrite it. A warned proposal has a server-issued `proposalId`, expected revision and explicit unmet-requirement reasons.

Options persist per search through text edits and sign-in transfer. Actual changes increment the search revision, cancel incompatible pending work and invalidate old proposals and cursors, preserving accepted query and draft text. A cancelled submitted draft reports `taskId:null,status:"interrupted"`. Explicit settings changes do not invoke the model. Optional `presentationLocale` is limited to the supported interface set and must match the resolved request locale. One `X-Justup-Locale` header selects an explicit route language before saved or browser preferences, without persisting it or bypassing policy approval. Native EventSource uses the equivalent optional `locale` query field on the two workspace event routes. The selected context governs generated title/reason wording only. Neither queries nor source content are translated or rewritten.

A compiler-generated `company_not_found` warning may include `companyRequestPrefill:{input,scope}`. `input` is a plain company name of at most 200 characters; non-null `scope` has the same limit. Strings must be nonempty after trimming and contain no controls. Offer this only for a stated positive company requirement that the full imported catalogue cannot resolve; known aliases, ambiguity, exclusions and unrelated mentions must not generate a hint. Strip the model's internal company-reference fields from public requirements. Ignore malformed optional prefill metadata while retaining the ordinary warning. An explicit warning action can prefill the existing company form; only the user's form submission creates a request.

Search configuration version 1 supports only evidence-backed primary filters: company inclusion/exclusion, title terms, location labels, workplace type, employment type, posting language and available seniority. Define exact operators and canonical values in the compiler's capabilities response. Missing evidence is unknown. Location labels alone do not prove cross-border remote eligibility. Do not invent salary or visa normalization from unavailable fields.

The model ([model tasks](models.md)) receives the request, prior accepted query/configuration when edited, current capabilities and AI availability. A condition on the posting description is a residual AI condition, never a filter. The compiler returns field-level normalization and conflict diagnostics for one bounded repair. Every requirement is accounted for as primary, residual AI, nonbinding preference or unsatisfied with a reason. The final collapsed description describes the applied configuration. A valid zero-result search is distinct from failed compilation.

Results example:

```json
{
  "searchId":"search-id",
  "revision":2,
  "asOf":"2026-10-31T16:00:00Z",
  "items":[{
    "id":"source-posting-id",
    "title":"Backend engineer",
    "company":{"id":"source-company-id","name":"Example","logoUrl":null},
    "sourceUrl":"https://employer.example/careers/role",
    "firstObserved":"2026-10-29T10:00:00Z",
    "locations":[{"name":"Zurich, Switzerland","workplace":"onsite"}],
    "employmentTypes":["full_time"],
    "postingLanguages":["en"],
    "seniority":null,
    "salary":null,
    "skills":["Go","Terraform"]
  }],
  "continuation":{"cursor":"opaque","state":"open","retryAfterMs":null},
  "ai":{"status":"not_required"},
  "coverage":{"kind":"imported_snapshot","verifiedAt":"2026-10-31T15:00:00Z","current":true,"stale":false,"changesAt":"2026-10-31T18:00:00Z"}
}
```

A location's `name` is `null` when the source sends a place without a name; its `workplace` still counts.

`skills` holds up to three technology names from the source, in its order, and is empty when the source names none.

Use continuation states `open`, `pending`, `paused`, `exhausted`, `failed`. Empty pending/open batches are not exhaustion. A cursor continues after the last row served, across ingest runs and without an age limit. It is bound to the owner, search, revision and access mode (full or limited): another one gives `409 stale_cursor`, a changed cursor `400 invalid_cursor`. Ordering is descending source first-observed time with stable posting ID as tie-breaker.

With an AI condition, `ai` is `{status,newerUnchecked}`:

- A page shows every posting already accepted after its cursor, also below unchecked ones. An unchecked posting is never shown.
- `newerUnchecked:true` means that postings above the end of this page are not checked yet. Say that these are the matches so far. The number of rows is not a total while it is true.
- The state is `open` when more accepted rows follow, `pending` or `paused` while anything is unchecked, and `exhausted` only when everything in the window was checked. Show "no matches" only then.
- `status` is `matching` while checks go on, `waiting` while they rest until somebody reads on, or the reason of a pause while anything is unchecked, then `complete`, or `insufficient_evidence` when some positions within the user's current results scope lacked enough evidence to confirm a match. That status can accompany confirmed results and supplies no count or identity of uncertain positions.

Coverage with `stale:false` is `{kind:"imported_snapshot",verifiedAt,current,stale,changesAt}`, where `verifiedAt` is the source's last change that the last successful ingest run read. `current` is true for 3 hours after it. While `current` is false, results, searches and reports work as usual, but the interface shows `verifiedAt` in the reader's local time and calls nothing live or new. `changesAt` is when `current` or `stale` changes next unless a run reads a newer change first; a page without a live stream reads again then, and once a minute while `current` is false. Clients use these fields and hold no age limits of their own ([freshness](job-data.md#freshness)). Coverage carries no source counts or claims about employer hiring activity.

Hidden match evidence uses the separate `hiddenMatches` contract. The same rules hold for live snapshots. [Matching](matching.md#reading-checking-and-retention) describes which postings are checked and when.

Missing or stale imported evidence returns an empty `paused` page with `retryAfterMs:5000`, never a completed zero-result search. Coverage has `current:false`, `stale:true`, `changesAt:null`, an `import_unavailable` state and a short description saying that listings are out of date and return with the next update; `verifiedAt` can be null. The cursor is checked before the pause and returned with it; it is null for a first page without an AI condition. Do not run matching against unavailable evidence. Residual AI reports `dependency_unavailable`; a search without residual AI retains `not_required`. Show the source reason with the existing manual retry action. Fresh data with no eligible matches can return `exhausted`.

Residual matching runs only after freshness and primary filters. JEV returns accept/reject/insufficient-evidence; provider failure is separate. Stored decisions bind the condition, the posting's ID, title and company name, and the classifier version, are shared by searches with the same condition, and are deleted when no search links them. Batch enough candidates for low acceptance rates within bounded concurrency/work budgets. Never substitute unevaluated candidates. Known matches stay available during pauses and outages.

## Companies and identity requests

| Route | Input or result |
| --- | --- |
| `GET /companies?q=…&limit=20&cursor=…` | Public catalogue page `{items,coverage,nextCursor}` of imported identities and requested companies with recorded monitoring. |
| `GET /companies/:id` | Public canonical identity/source evidence; absent history remains unavailable. An earlier ID of the company answers with the current `id` and `movedFrom`, the requested one. A company being added answers its signed-in requesters and is `404 not_found` for everyone else. |
| `GET /companies/:id/report` | Public deterministic report with career-page tracking, guest-eligible role labels and reported salary samples. Without full access, [breakdowns of fewer than five listings](company-hiring-reports.md#leave-out-thin-breakdowns) are left out. No query parameters or generation side effects. |
| `GET /account/companies?view=followed\|requested&q=…&limit=20&cursor=…` | Private bounded catalogue `{accountId,view,items,coverage,nextCursor}` using the same canonical company rows. |
| `POST /account/companies/:id/priority` | `{requestKey}` → `200 {request}` for a company the account can see; a new action requires active free or paid access. Reuses or creates a confirmed private request without research. |
| `GET /company-requests` | Account-owned requests and current state. |
| `POST /company-requests` | `{input,domain?,careerUrl?,scope?,requestKey}` → known candidate or bounded identity-resolution task. |
| `POST /company-requests/:id/accept` | `{candidateId,previewRevision}` and `Idempotency-Key` → atomically create or join the company's request and follow once, preserving explicit unfollow. |
| `DELETE /company-requests/:id` | Remove the account's request, preview and associated task data. |

A request contains `{id,input,inputWebsite?,scope,status,candidate,companyId,setup,previewRevision,clarification,taskId,createdAt}`, and `reason` when research ended unresolved without a model answer: `research_limit_own` (the reader's own part of the day), `research_limit_free` (the daily share of readers without paid access), `research_limit_free_month` (their share of the rolling 32 days), `research_limit_day` (any other daily spend limit; these three reset at 00:00 UTC), `research_limit_month` (the rolling 32-day limit), `research_interrupted` (the lookup was stopped, for example by a release, and can be sent again at once) or `research_unavailable` (any other failure). `reasonAt` is when that research ended. With status clarification, `reason` is the server's own question about the submitted links and `clarification` is null: `official_website_needed` (an applicant system, a private address or no HTTPS) or `websites_conflict`; a question worded by the model is in `clarification`, in the reader's language. The research task then fails with `company_research_limit` or its own code. Status is pending/candidate/clarification/unresolved/accepted. A request whose research task fails for good, however it fails, becomes unresolved, and the same input can be requested again. A candidate contains `{id,companyId,name,domain,websiteUrl,evidenceUrls,coverage}`. When the catalogue already has the company, an unconfirmed candidate carries its `companyId` and public `coverage` and `setup`. That is an exact name match, or a researched company that equals a published requested one; a researched company that is still being added for someone is answered as new. Its exact-preview ID differs from the canonical catalogue `companyId`, which is null until known or accepted. A confirmed known catalogue ID is reused directly; imported IDs remain unchanged. Newly researched requests receive a separate identity with `coverage.state:"requested"`. A host or name cannot bind it to an imported source company. Requests for one company share an identity on the server, whoever made them: the same official domain (with or without `www.`) and an equal normalized name or website address.

A requested company is private until monitoring is recorded for it. Its requesters see it as they confirmed it, with `coverage.state:"being_added"` and no `setup`, in `GET /account/companies`, `GET /companies/:id` and their requests, where `setup` is always `queued` with the time of that request. Each account has its own random `companyId` for the company: its requests share one when they equal each other in domain and in name or website address, and it gets a new one after it deleted them and asks again; nothing tells one requester about another. Every other read answers as if the company did not exist: the catalogue and its search, `GET /companies/:id` for anyone else, positions and reports for everyone, and the company values of search interpretation. The first current monitoring receipt publishes the company, under the ID of the monitored source company, with the name and website the operator reviewed and no evidence links from a request. It has `coverage.state:"requested"` until the import has the source company, and is the same catalogue row afterwards. Only an operator who recorded a wrong source takes it back; it is then private again as before. It carries no requester ID and survives request and account deletion. From then on requests, follows and links with an account's earlier ID lead to the catalogue ID, and `setup.updatedAt` in a request is never earlier than the request. While an identity is unpublished, it takes the wording of the oldest request that remains and is deleted with the last one; an account that deletes its own requests loses the follow with them.

An answer to a clarification is a new `POST` whose `input` is the previous one, ` — ` and the answer. An answer to the server's own question about links is sent alone. `inputWebsite` is the address the lookup starts from by itself, present when the whole `input` or its latest answer is a URL or a hostname.

Company input and scope reject control, line-separator and text-direction characters.

Material ambiguity returns a short clarification with candidate null. Known identities resolve without a model. Unknown ones go to Google Gemini with Google Search grounding only; official pages are fetched by the runner, treated as untrusted evidence, and output URLs and sizes are validated ([models](models.md#resolve-a-company)).

Every catalogue row has safe shared `setup:{state,reason,nextAction,updatedAt}`. Accepted private requests additionally expose `setup:{companyId,revision,state,reason,nextAction,updatedAt,priority}`; other requests have `setup:null`. Private priority stores `premium` when that requester's server access has `fullAccess:true` at acceptance: ordinary free weeks, former-Jobseek welcome months and paid periods qualify equally. Otherwise it stores `standard`. Free or paid access expiry does not downgrade an accepted grant, and later activation does not automatically upgrade an ordinary request. This priority grants no paid entitlement. Older request rows without acceptance-time evidence default to `standard`; current access cannot establish their past qualification. Shared progress is `queued`, `in_progress`, `blocked` or `monitoring`. Current monitoring includes `verifiedAt` and `expiresAt` from the protected Jobseek receipt path. A public company with active monitoring has at least one current board. A private request requires current proof for every board in its reviewed scope and retains `monitoringStartedAt` as its private first-confirmation milestone. Initial accepted setup is `queued/operator_handoff_pending/await_setup`; operator work uses `in_progress/source_validation_pending/await_validation`; blocked work uses `source_validation_pending/await_validation` or `source_evidence_unavailable/retry_later`. Companies without a shared setup record report `blocked/source_evidence_unavailable/await_validation` with `updatedAt:null`. Other update times are ISO timestamps. Publication and imported listings remain separate from working monitoring. Public setup never includes priority, requester identity or private requested scopes.

In search interpretation, a requested company never takes a name that another listed company answers to.

Known-company priority uses the exact row's canonical ID and the existing acceptance/follow transaction. An exact key retry returns the same relationship and grant even after free or paid access expires. A new key requires current server `fullAccess:true` and reuses an existing accepted request for that company and owner, explicitly upgrading a standard grant to premium. Ordinary acceptance retries never change the grant. Explicit unfollow survives, and priority changes do not restart setup already in progress. Keys reused for a different company or operation return `409 idempotency_conflict`; malformed bodies return 400, unknown company IDs return 404, and a new action without active access returns `403 access_denied`. Origin, CSRF, current locale policy and account admission apply to every retry. Ordinary preview acceptance remains available without priority access, including after expiry; priority does not change job-result order. Request and key limits remain 32 and 128 per owner by default, with no automatic request expiry before request/account deletion. Deletion removes only that requester's contribution and preserves shared progress. The [operator handoff](../scripts/company-requests/README.md) defines bounded pending reads, current ordering, operational limits, safe progress updates and protected monitoring receipt intake.

The public catalogue accepts only `q`, `limit` and `cursor`, once each. `q` is at most 100 characters; matching trims it and ignores letter case. `limit` defaults to 20 and accepts integers 1–50. Public catalogue reads never depend on cookies or a viewer. Ordering is company name in English collation, then canonical company ID. Preserve `q` on continuation links. `nextCursor:null` means the filtered catalogue is exhausted. Signed cursors bind public scope, normalized filter, imported generation and published catalogue content. Malformed, tampered or wrong-scope cursors return `400 invalid_cursor`; a changed catalogue or filter returns `409 stale_cursor` and requires restarting without a cursor. Invalid limits return `400 invalid_limit`; unknown, repeated or private-scope parameters return `400 invalid_query`. Coverage remains the current import freshness projection even when stale; a catalogue identity alone does not establish monitored hiring activity.

The private catalogue requires exactly one `view=followed` or `view=requested`, with the same optional `q`, `limit` and `cursor` bounds and ordering. Its owner comes only from the current authenticated session. Requested membership means an accepted request with a canonical company ID; pending resolution, ambiguous previews and unconfirmed candidates do not create rows. Followed membership respects explicit unfollows and verified source aliases. Private cursors additionally bind the owner, view and canonical membership set. A different owner/view or a public/private cursor crossover returns `400 invalid_cursor`; a changed filter, membership, catalogue or import generation returns `409 stale_cursor`. Stored private catalogue reads remain available during a policy pause through the validated session. Clients bind responses to `accountId`, preserve view/filter on continuations and restart after stale cursors; they need no global catalogue traversal or per-ID requests.

A known immediate identity returns `201 {request}`; queued resolution returns `202 {request,task}`. Acceptance returns `200 {request}` with status accepted and references the exact server-held candidate and preview revision. Requirements use `{id,text,handling,reason}` and warnings use `{code,message,requirementIds}`; `handling` is primary/ai/preference/unsatisfied.

The [ingest](job-data.md) obtains validated official-host metadata through bounded exact-ID reads of Jobseek's public `company.website`. This metadata stays with the exact source company ID; a shared host never aliases distinct source companies or an earlier requested identity. Only a recorded monitoring approval joins a requested company to its source company; reports, follows, priority and search filters of any other two companies remain separate. Existing persisted aliases are retained without new host-based inference, and older cross-ID rows require review before activation. Stored source posting IDs and discovery times remain unchanged; a source company change is applied. See [source identity integration](reading-preferences.md).

The [company report contract](company-hiring-reports.md) defines `{companyId,asOf,provenance,scope,freshness,monitoringSince,sourceChecks,hiringRoles,reportedSalaries,methodology}`. Current facts use only the fresh active unreserved 48-hour–14-day public listing sample, with explicit label/salary sample coverage and `completeCompanyCoverage:false`. Career-page tracking (`monitoringSince`, `sourceChecks`) uses the latest published frozen `jobseek-coverage-v1` or `jobseek-coverage-v2` snapshot. `sourceChecks:{state,items:[{publicLink,trackedSince,lastVerifiedAt}]}` exposes only approved v2 career links; v1 or missing approvals remain null. Its state describes link availability, not live health or complete history. Currency and salary period remain separate. Public projections contain no raw source scope or posting identities, bodies, private request/follow/search state or provider configuration. The browser decoder also accepts the optional report-layout fields `reportState`, `fileNumber`, `listingActivity`, `roleSalaries` and `skills` ([report layout fields](company-hiring-reports.md#read-the-report-layout-fields)); the API does not compute them, so its responses omit them.

`GET /companies/:id/positions` lists eligible imported jobs for the company. Its order is that of search results, with 12 items per page. Its optional `cursor` is bound to the canonical company and the access mode and continues across ingest runs. An expired or unavailable feed returns a paused continuation. Scoped absence only describes the current imported sample. The browser reads positions after confirming session authority and uses the server-relative clock for monitoring expiry.

Imported companies have `coverage:{state:"imported_snapshot",verifiedAt}`, where `verifiedAt` is the time of the job coverage, shown to readers as the time the listings were updated. It is null when the company had no posting in the 14 days before it; an accepted new identity has `coverage.state:"requested"`. Neither claims that a board has been configured or that Justup currently monitors it. Do not fabricate a company website from an applicant-tracking-system job URL, or expose private crawler board configuration. Request acceptance does not write to Jobseek or start crawler onboarding.

## Health and fixed build identity

`GET /health` reports process readiness (`ready`, also the status: 200 or 503), `deletionJournal:{ok}`, with `setAsideUntil` and `unreadableLines` while a damaged journal waits for its deletion ([private deletion](../server/README.md#private-deletion-and-recovery)), `maintenance:{ok}`, false while a cleanup fails ([maintenance](../server/README.md#maintenance)), `spend:{ok}`, false while a model provider that the runner uses stays off until an operator clears it ([model tasks](models.md#the-gemini-adapter)), `storage:{ok}` ([page ceiling](job-data.md#run-log)), `sweep:{ok}`, false when the last accepted ingest run could not use many postings ([run log](job-data.md#run-log)), `watchers:{since,outside,host}`, when the API started and the last time since then, or `null`, that the [outside check](../deploy/outside-check/README.md) and the [operator mail](../deploy/host/README.md#operator-mail) of the host named themselves with `X-Justup-Check: outside` or `host`, coverage and `ingest:{lastRun,lastSuccess}` without secrets; each run has its status, start and end, error class and counts ([job data](job-data.md)). `GET /version` returns the API source commit, application database [schema epoch](schema.md), build identity, runner identity and readiness, import generation, `origin`: the site's address the API was configured for, and `open`: whether search and sign-in are open in any language. The [schema guide](schema.md) defines migration and forward recovery. A missing dependency is an explicit capability or readiness state, never a fake successful result.

## Data flow and retention

| Data | Purpose and recipients | Product retention/deletion contract |
| --- | --- | --- |
| Email address, session-token hash | Account sign-in in the application database. | Sessions last 30 days; the account and its address persist until deletion. |
| Code requests: address, language, accepted policy scope, keyed code hash | One-time codes for sign-in and deletion; the address and message go to Resend. | Until the code is used, or cleanup after ten minutes. |
| Search text, accepted configurations and revisions | Local saved searches; request/prior query/configuration and selected posting-language context sent to Google's Gemini API for interpretation. Identical model input and its answer are cached for ten minutes, owned by the first asker and deleted with that owner. No account IDs, email addresses or billing data in model prompts. | Account lifetime; account/search deletion purges associated private task/decision data. Ordinary terminal queue receipts expire after 30 days; the separate bounded account-termination receipts remain until an internal billing-proof release. Matching verdicts and work rows expire after 14 days. |
| Residual AI condition and public job evidence | JEV provider for matching after ordinary filters. The runner reads the description from Jobseek's public asset host for the check. | Descriptions stay in the runner's memory for at most an hour and are never stored. Local decisions keyed by exact versions, with no owner, at most 14 days; an account's links to them are removed with account data. |
| Company name/domain/link/scope and public evidence | Local request tracking and bounded identity research through Google Gemini with Google Search grounding; official pages are fetched by Justup, not the model. | Account lifetime; removable request and account paths. |
| Company host counts (`justup_company_host_asks`): account, host, keyed hash of the client network | Limits how often research reads one official host per reader and per network. The network is a keyed hash, never the address. | One hour, then removed by the next maintenance cleanup or restore preparation. |
| Imported public listing fields | Read-only Jobseek public search import. No user records, credentials, private crawler configuration or internal traces. | Rolling 14-day eligibility while the last successful hourly ingest still returns the posting; postings are deleted by the first run that starts more than 16 whole UTC days after they were first observed. Company names and slugs are kept; ingest run records are kept 30 days. |
| Operational diagnostics | Route category, status, request ID, duration, token/cost counts and redacted diagnostic codes; no raw query/body, email address, code, token or IP in application logs. | Bounded local retention of seven days. |
| Removals on request (`justup_removals`) | The source's ID of a removed posting or company, or the SHA-256 hash of a posting's address, and the time; keeps it out of later imports. Host only; no response contains it. | Kept for good, also when an account is deleted: it holds nothing about who asked. [Procedure](job-data.md#removal-on-request). |

Company research may use public web evidence. Model tools cannot reach runtime secrets, private host paths or production services. No model request or raw trace appears in browser errors.

The [product records](product-records.md) collection adds only fixed metadata and explicitly reviewed evaluation cases. New records require current processing admission for the request language. A policy pause preserves stored reads, owner transfer and deletion while suppressing new records.
