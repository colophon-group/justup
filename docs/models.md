---
summary: The Google Gemini adapter for search, Hiring Wire and company resolution, and its spend limits.
read_when: Composing the runner, changing a model, prompt, price or spend limit, or adding an evaluation case.
---

# Model tasks

| Task | Runs on | Module |
| --- | --- | --- |
| Search interpretation | Google Gemini API (`generateContent`) | `server/gemini.mjs`, called from `server/intent.mjs` |
| Hiring Wire editorial | Google Gemini API (`generateContent`) | `server/gemini.mjs`, called from `server/hiring-wire-editorial.mjs` |
| Company resolution | Google Gemini API with Google Search grounding, behind the harness | `server/harness.mjs`, `server/gemini.mjs`, called from `server/company-resolution.mjs` |

`server/gemini.mjs` is the only module that names the Gemini provider: endpoint, models, prices, key variable and spend
limits. `server/model-output.mjs` holds the output checks both paths share. `server/model-fake.mjs` answers the same
`generateContent` API requests locally for development and tests, behind the real adapter and ledger. `server/harness-fake.mjs`
does the same for company research.

Use Node 24.24.0. These modules use Node built-ins only. Run the provider-free contracts with:

```sh
npm run test:node -- server/gemini.test.mjs server/spend-ledger.test.mjs server/company-resolution.test.mjs
```

The service contracts are `server/intent.test.mjs`, `server/hiring-wire*.test.mjs`, `server/companies.test.mjs` and
`server/runner.test.mjs`. They never read a key or call a provider. Evaluation cases live in `server/evals/`
([evals](../server/evals/README.md)).

## The Gemini adapter

`createModelClient({ledger,apiKey,models})` returns `{available(workload),dailyLimitReached(workload),call(request),modelFor(workload)}`. A call
names its workload, a system prompt, the input and the output JSON schema. It is one request and
returns `{data,usage,costNanodollars,model,durationMs}`, where `model` is the configured workload model. A reply naming
another model in the price catalogue (as opposed to a dated snapshot of the requested model) is settled at its reported
usage and fails as `invalid_output`. A failed call that was billed carries `{model,usage,costNanodollars}` on the error
as `spent`, so execution records keep the cost. Callers cannot choose a model, endpoint or price.

| Workload | Model | Output tokens | Deadline |
| --- | --- | --- | --- |
| `search_intent` | `gemini-2.5-flash-lite` | 2,000 | 30 s |
| `hiring_wire` | `gemini-2.5-flash-lite` | 4,000 | 90 s |
| `company_resolution` | `gemini-2.5-flash-lite` | 2,000 | 30 s |

`JUSTUP_GEMINI_SEARCH_MODEL`, `JUSTUP_GEMINI_WIRE_MODEL` and `JUSTUP_GEMINI_COMPANY_MODEL` may name another priced model.
Prices are Paid Tier rates pinned with each model, in nanodollars per token (plus 35,000,000 nanodollars per grounded
Google Search prompt overage ceiling):

| Model | Input | Output | Cache read |
| --- | --- | --- | --- |
| `gemini-2.5-flash-lite` | 100 | 400 | 10 |
| `gemini-2.5-flash` | 300 | 2,500 | 30 |

All requests set `thinkingConfig: { thinkingBudget: 0 }` so thinking tokens never inflate latency or reservations, and
must use a Paid Tier `GEMINI_API_KEY` (billing enabled). Requests whose input bound exceeds `maxContext` (1,000,000
tokens) are refused before sending. Plain workloads use native `responseMimeType: 'application/json'` with
`responseJsonSchema`; the adapter strips the schema keywords the decoder does not accept and validates the full schema
on the reply. A refusal, a `MAX_TOKENS` or `SAFETY` stop, any other finish reason other than `STOP`, or a schema
failure is `invalid_output`. Validation issues carry paths and rule codes only, never output text; the intent service
uses them for its one repair.

Each request first reserves its upper bound in the spend ledger: (request bytes + 1,024) at the input price, plus the
full output allowance. The reply's usage settles it. A request the provider turned away (a 4xx other than 408, a 503 or
a 529) settles at zero; a request with no usable reply, a 408 or any other 5xx keeps its whole reservation, since the
model may have worked. A settled cost above the reservation halts
the provider. A 429, 408 or 5xx is retried once, after at most five seconds. A 401, 403 or invalid-key 400 halts the
provider (`provider_auth`), and so does a 400 that reports an exhausted credit, billing or usage limit
(`provider_limit`). A halt is durable: it survives restart, restore preparation adds one, and only an operator clears
it, after comparing the provider console with the ledger, with
[`clear-halt`](../deploy/host/README.md#justup-deploy).

## Spend limits

The ledger (`server/spend-ledger.mjs`) is shared with the AI filter. The provider is `gemini`. Limits come from
these variables, in nanodollars; the runner and the API read the same ones. Each unset variable takes the
default below.

| Variable `JUSTUP_GEMINI_…` | Default | Counts |
| --- | --- | --- |
| `MONTHLY_LIMIT_NANODOLLARS` | 40 USD | All workloads over the rolling 32-day window. At most 45 USD, below the key's billing cap. |
| `DAILY_LIMIT_NANODOLLARS` | 1.30 USD | All workloads, per UTC day. |
| `SEARCH_DAILY_LIMIT_NANODOLLARS` | 1.00 USD | Search interpretation, per UTC day. |
| `WIRE_DAILY_LIMIT_NANODOLLARS` | 0.50 USD | Hiring Wire, per UTC day. |
| `WIRE_HELD_BACK_DAILY_LIMIT_NANODOLLARS` | 0.15 USD | The part of each day only the Hiring Wire may use, 4.80 USD of the rolling month. All other workloads together stay within the rest, 1.15 USD a day and 35.20 USD in 32 days. |
| `VISITOR_DAILY_LIMIT_NANODOLLARS` | 0.05 USD | One visitor, per UTC day. |
| `COMPANY_DAILY_LIMIT_NANODOLLARS` | 0.60 USD | Company resolution, per UTC day. |
| `ACCOUNT_DAILY_LIMIT_NANODOLLARS` | 0.25 USD | One account, per UTC day. |

Readers share each limit by their current access (`spendSubject`). This holds for the rolling month and the day, both
without the part held back for the Wire (0.15 USD a day, 4.80 USD in 32 days), for each workload's daily limit, and for
the [AI filter](matching.md)'s month and day:

| Readers | Most they may use together | Month (35.20 USD) | Day (1.15 USD) | Search (1.00 USD) | Company resolution (0.60 USD) | AI filter, month (4.50 USD) | AI filter, day (0.50 USD) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Without full access: visitors and accounts without a free week or paid access | 40 % | 14.08 USD | 0.46 USD | 0.40 USD | 0.24 USD | 1.80 USD | 0.20 USD |
| The above and readers in a free week | 70 % | 24.64 USD | 0.805 USD | 0.70 USD | 0.42 USD | 3.15 USD | 0.35 USD |
| Paid readers | 100 % | 35.20 USD | 1.15 USD | 1.00 USD | 0.60 USD | 4.50 USD | 0.50 USD |

The AI filter's days are the largest possible; [the month sets less on most days](matching.md), 0.129 USD at least, and
the shares are taken from that. One account, paid or not, may use half of such a day at most: 0.065 USD of 0.129 USD, and
0.25 USD, its own limit, of 0.50 USD.

The ledger requires an `openedAt` reader whenever limits are given (`createOpeningReader(db)` in the API and runner) and
asks at every request when Plus first went on sale. Until then nobody can pay for access, so every account may use the
whole limit less the Wire's part, its spend is counted in no share, and visitors keep their 40 %. A quarter of the whole
limit is then one account's part. Refusals are `visitors` and `visitors_month` instead of `share` and `share_month`,
because the texts of those speak of free searches. Shares begin empty at the opening, so use before it does not close
the first free weeks.

One reader without paid access may use a quarter of the daily share of their row, for each kind of work: with a search
or a company resolution, of that workload's limit; with the AI filter, of the day. A request starts while the reader's
spending on that kind of work, open reservations included, is below this part; the last request may pass it. The daily
limits per visitor and account hold as well.

For signed-in accounts, both the reader's quarter of the daily share and the account's daily limit are counted per
mailbox (`mailboxOf`, the same normal form as sign-in code limits and free weeks). Both the API and the runner key that
daily row (`scope = 'mailbox'`) with a day-salted HMAC-SHA256 of the mailbox using `JUSTUP_SIGN_IN_CODE_KEY` (domain
prefix `spend-mailbox:`), storing no email address. Different spellings of one mailbox share one daily part, and
deleting an account does not reset it: `deleteOwner` deletes every `account`-scoped row immediately while the day's
`mailbox` row stays until `00:00 UTC`. Cleanup deletes every `mailbox` row and clears every reservation's `mailbox_key`
as soon as its UTC day has ended (`day < today`), so no mailbox spend record is kept past `00:00 UTC`.

What the Wire spends beyond its part comes off the month or day before the shares are taken, so the shares of readers
without paid access shrink and the 30 % for paid readers stays 30 % of the rest. Once readers without paid access have
used more than the smaller shares would allow, the Wire gets its own part and no more.

A subject without a tier counts as a reader without full access. Every `kind: 'free'` account counts as `'trial'`;
only accounts with active paid access count as `'paid'`. Work for no reader (`subject:null`) counts against the month,
the day and its workload only. The runner and the API refuse to start when some reader could not run one typical search:
when it does not fit the visitor or account limit, or 40 % of the search limit, of the month, or of a day on which the
Wire spends its whole limit. The runner checks the largest company resolution reservation the same way, without the
visitor limit, because company requests need an account.

A reservation is refused at the first limit it would cross, in this order: halt, month, reader share of the month, day,
workload, reader share of the day, the reader's own part, subject. For a reader without paid access, a full day,
workload or daily share is one refusal, `share`; a full share of the month is `share_month`. A reservation for a task
first checks, in the same transaction, that the task is still running, so a deleted reader gets no new rows. For
searches and company research, `available()` stays true when a budget is exhausted (false only for a halt or missing
configuration), so tasks and submissions receive the exact refusal code; the Hiring Wire keeps the ledger's answer so it
knows when to wait for the next day. The runner enforces the limits when it dispatches a request. The API checks the
same limits read-only when a search is submitted, using a typical search reservation, and refuses early:

| Refusal | Code | Message |
| --- | --- | --- |
| Share of readers without paid access | `free_searches_used` (429) | Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work. |
| Share of the month for readers without paid access | `free_searches_used_month` (429) | Free searches have reached their limit for the last 32 days. Try again later. Your saved searches and their results still work. |
| Visitors' share of the day before Plus is on sale | `visitor_searches_used` (429) | Today’s limit for new searches without an account has been reached. New searches are back at 00:00 UTC. Your saved searches and their results still work. |
| Visitors' share of the month before Plus is on sale | `visitor_searches_used_month` (429) | New searches without an account have reached their limit for the last 32 days. Try again later. Your saved searches and their results still work. |
| Day or workload, for a paid reader, or for an account before Plus is on sale | `model_budget_exhausted` (503) | Search is paused: Justup has reached today’s limit for reading new searches. New searches are back at 00:00 UTC. Your saved searches and their results still work. |
| Month | `model_budget_exhausted_month` (503) | Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work. |
| The reader's own part of the day, or the account's or visitor's daily limit | `search_limit` (429) | You have reached today’s limit for new searches. New searches are back at 00:00 UTC. Your saved searches and their results still work. |
| Halted provider | `dependency_unavailable` (503) | This feature is temporarily unavailable. |

A daily refusal carries `Retry-After` until the next UTC day; a monthly refusal carries none. The browser translates these messages in
all five languages, shows 00:00 UTC in the reader's local time, removes such a text when that time comes, and otherwise states a wait of more than an hour in hours.

## Configure the runner

The runner configuration's `gemini` key is absent, which leaves search and Wire unavailable, or exactly
`{client:'live'}`, which reads `GEMINI_API_KEY` from the runner's environment; nothing else reads it. The
configuration cannot select the fake. The local run (`server/local-runtime.mjs`) injects
`server/model-fake.mjs` through `composeRunnerDependencies({modelClient})` and reads no key.

The `harness` key is absent, which leaves company research unavailable, or `{client:'gemini'}`. It reads the same
`GEMINI_API_KEY` and calls the Gemini API directly with Google Search grounding — no child process or external binary
is required. The local run injects `createFakeCompanyResearch` from `server/harness-fake.mjs` through
`composeRunnerDependencies({companyResearch})`. The API process imports the limits and model choices, never the key.

## Search interpretation

Intent receives bounded query/prior-search/capability/repair data without account or billing identifiers or posting
bodies. Every user requirement must be accounted for as an ordinary filter, residual matching condition, nonbinding
preference or unsatisfied requirement. There is no posting-description filter: a condition on the description is a
residual AI condition when the AI filter is available, and unsatisfied otherwise. That condition leaves out words a
filter already covers. The strict schema and compiler
reject unsupported values, conflicts, missing/unrelated primary bindings and unavailable residual matching. At most
one repair is allowed. A model failure or invalid repair preserves the last accepted search and current draft; a
valid zero result remains valid.

The prompt version is a hash of the instructions and the schema. An identical model input (query, prior search,
capabilities and repair) with the same model and prompt version is answered from a ten-minute cache and compiled
again against the current catalogue. A cached answer costs nothing and counts against no limit. Each row belongs to the owner who first asked; a
visitor's rows move to the account at sign-in, and they are deleted with that owner. The runner's cleanup cycle
removes expired rows every minute.

Places reach the model as names only: what the query can name, with what each can mean (`mentioned`), and the places of an
earlier search as English labels. The model writes each place as the query does, and the compiler looks it up in the
[table of places](places.md), whether or not a posting is there. A name with several meanings searches all of them and
needs the reader's confirmation.

The full catalogue compiler remains authoritative even when the prompt carries a partial relevance projection. A
known company with no eligible jobs is still a known identity. An unsatisfied positive company requirement can offer
a bounded company-request prefill, which requires the user's form action and never starts monitoring.

## Hiring Wire

One call a week chooses among computed candidates and writes a phrase for each in every interface language; it never
supplies a figure ([Hiring Wire](hiring-wire.md#the-editorial-call)). The adapter rejects a reply from a model other than the one it requested; the edition's receipt must name the
configured Wire model and is stored with the edition. A provider failure or spend refusal leaves the edition unpublished as `dependency_unavailable`.

## Resolve a company

Known catalogue identities use zero inference calls. Unknown official sites remain unknown. Other requests send exactly `{input,domain,careerUrl,scope}` as bounded task JSON to `resolveCompanyIdentity` in `server/company-resolution.mjs`. Ambiguous names return clarification; no candidate is accepted from a guessed domain or search result alone.

`input` is the reader's first text, then each answer to a question, joined with ` — `. An answer that contains the first text, or a hostname without scheme or path, is taken as the full name and looked up in the catalogue before any research. The found name must appear in `input` or contain the first text, unless the official domain is a website the reader typed.

When the whole text or the latest answer is a public HTTPS URL or a hostname, with or without a path, it is looked up alone: the model sees no other text and the site gives the name. Punctuation after it and a `#` part are dropped. It skips discovery, fetches at most two logical official pages, and makes one grounded decision. The grounded decision has no tools. Conflicting sites ask for clarification; unsafe/private/ATS-only sites cannot bypass validation. Job boards and common two-label public suffixes alone (such as `co.uk`) are never an official site; the list of suffixes is not the full public suffix list. On a short list of encyclopaedias and directories (such as Wikipedia and LinkedIn), some of them employers, only the home page is official: a page below it never is, except where that home page redirects within a lookup that started on it. Such a page is kept as provenance but never offered to the grounded decision as a website or evidence address. Both stages' instructions allow a directory as the official site only when it is the requested company itself. The home page on the `www` and the bare host is one page. A hostname without scheme or path that cannot be read may be a name with a dot in it, such as J.Crew; it is then researched as a name, with the whole text. A website followed by an answer in other words is researched the same way.

Name-only requests use the private `company-discovery.schema.json` stage. The model can search current web evidence and return one `discovered_domain`, one or two official source URLs, or clarification/unresolved. Discovery may make one WebSearch call. The domain is read however the model wrote it: a bare host, an address or a Markdown link, with a leading `www.` ignored. It is accepted only when an address in the search results themselves lies on it or a subdomain of it (a leading `www.` aside, and a `#` part cut off), and two pages are read: addresses on the domain itself (or its `www` host) first, then its home page, then addresses on a subdomain, skipping any page already read in the lookup on either the `www` or the bare host; the model's own `sourceUrls` are not fetched. Result addresses with `http://` or without a scheme are read over HTTPS; nothing else is fetched. These addresses are discovery hints, not verified provenance. The runner then inspects the domain through its existing trusted HTTPS fetcher and asks for a grounded final decision. Discovery failure stops the task; there is no broader tool or guessed-domain fallback.

A page counts as read only when it has visible text besides its title. When a domain, website or career page the reader gave leaves no page to read, as when a home page only picks a country by script, discovery runs once on the same task and is accepted only when it names that same domain (its `www` variant included); its source URLs on that domain are then read, each address at most once per lookup.

Both stages share one 60-second deadline. The grounded decision cannot search, so web results cannot replace fetched-page support. No model-selected URL is fetched after the final decision.

The trusted fetcher permits at most two logical pages, four redirects and 10 seconds per page, and reads at most 384 KiB of each decoded body; a longer body is cut there and its excerpt marked truncated. A redirect may stay on the checked HTTPS hostname or use its exact bare-host or `www` variant. Each hop resolves and pins a checked public IPv4 address with TLS validation for that hostname. It accepts HTML or XHTML with identity, gzip, deflate or br content encoding, whose output is bounded the same way, in the charset the Content-Type or a meta tag declares (UTF-8 otherwise). It keeps the page as UTF-8 text and hashes that text. Other destination hosts, private/link-local/reserved/mixed DNS results, IP literals, non-HTTPS URLs, other statuses, types and encodings, and text that does not decode fail closed; each refusal carries an internal reason (`address`, `redirect`, `redirects`, `status <code>`, `type`, `encoding`, `charset`, `empty`, `connection`, `timeout`) that the live evaluation reports. IPv6-only sites stay unresolved. The final prompt retains at most 12 KiB across statically retained body text and title/H1 markers within the 24,576-byte input cap. Evidence extraction excludes raw-text containers, foreign markup, templates, comments and explicitly hidden elements. Ambiguous tag boundaries fail closed. Excerpt truncation is marked.

A candidate's domain must match the inspected domain. Its website and evidence URLs must be exact fetched URLs. Its name must appear in retained visible content and title/H1 identity text, and correspond to the requested name unless the input is a whole website hint. Unicode numeric entities are bounded and controls/invalid scalars are removed. Mere mentions and page instructions cannot establish identity. Semantic official identity and ambiguity still need held-out model review; these checks do not prove corporate ownership. Only trusted fetched URL/status/byte/hash provenance is stored privately with the request and purged on deletion. Confirmation and later monitoring transitions belong to the company service, not the model.

### The harness

`createHarness({ledger,adapter})` (`server/harness.mjs`) returns `{available(),run(task),modelFor(workload),toolVersion}`.
A task names the workload (`company_resolution`), the stage, a system prompt and JSON input of together at most 24,576 bytes,
the output schema, `webSearch:{maxUses}` (0 to 2), `maxOutputTokens` (at most 4,096), the spend subject, a signal
and a deadline of at most 60 seconds. `run` reserves the adapter's upper bound in the spend ledger, runs the
adapter, prices the per-model usage it reports with the adapter's price table, settles, and then checks the tools
and the output. It returns `{data,usage,webSearches,toolCalls,costNanodollars,model,durationMs}`. Every failure
after the reservation carries `spent` like the plain Gemini adapter's errors.

| Check | Code |
| --- | --- |
| A ledger limit or halt | `budget_exhausted`, `budget_halted`, `budget_unavailable`, before any request starts |
| Any tool other than WebSearch | `tool_not_allowed` |
| Search grounding used when `maxUses` is 0, or more calls than `maxUses` | `tool_limit` |
| Output missing or off the schema | `invalid_output`, with paths and rule codes |
| Abort or deadline | `task_timeout` |
| Settled cost above the reservation | `usage_overrun`, and the provider halts |
| A 401/403, a usage limit, a 429, or no usable reply | `provider_auth`, `provider_limit`, `provider_rate_limited`, `provider_unavailable` |

Settlement follows what the run shows. A run that reports usage settles at its priced usage. A request the API
turned away (4xx other than 408, 503 or 529) with no usage report settles at zero. A run that stops without a usage
report (abort, deadline, connection failure, 408 or another 5xx) settles at the adapter's bound or the whole reservation.
`provider_auth` and `provider_limit` halt the provider, as in the plain Gemini adapter.

### Run company research in Gemini

`createGeminiHarnessAdapter({apiKey,models})` (`server/gemini.mjs`) runs one `generateContent` request per stage,
defaulting to `gemini-2.5-flash-lite` with `thinkingConfig: { thinkingBudget: 0 }`:

- `grounded_decision` (`maxWebSearchCalls: 0`): passes no tools and uses native `responseMimeType: 'application/json'`
  with `responseJsonSchema`.
- `web_discovery` (`maxWebSearchCalls > 0`): enables `tools: [{ google_search: {} }]` and embeds the stripped JSON
  schema in the system instructions, extracting and validating the returned JSON object.

Grounding chunks from `candidates[0].groundingMetadata.groundingChunks[].web` use `vertexaisearch.cloud.google.com`
redirect URIs that are never passed raw into `result.searches`. The adapter first synthesizes `https://<title>/` when
`chunk.web.title` is a valid public host (zero extra network hops), and falls back to bounded `HEAD` requests with
`redirect: 'manual'` only against `vertexaisearch.cloud.google.com/grounding-api-redirect/` (at most 3 chunks, 3
seconds timeout) to read and validate the public `Location` header without fetching external pages.

The reservation covers the request body bytes plus framing tokens (and a 32,768-token allowance for grounding context
when search is enabled) at the input price, the full output allowance at the output price, and the 0.035 USD grounded
prompt ceiling (`GOOGLE_SEARCH_NANODOLLARS`) when search is enabled.

## Evaluate

`server/evals/model-eval.mjs` validates the fixed cases. `intent-cases-v1.json` holds 30 synthetic search requests, ten of them in the
five interface languages, and two repeat observations; description cases expect an AI condition, never a filter. `company-cases-v1.json` holds 18 public
company-identity requests and 4 less known ones: Tailscale and Sourcegraph by name, and Horizon and Summit, which must end in a question or unresolved. Every case without a domain (ten) runs three times, accuracy counts all 42 runs, and every case must pass in most of its runs. A live run records the commit and refuses to start from a checkout with uncommitted changes. Name-only company cases must return the expected official domain or its bare-host or `www`
variant, with verified evidence.

`server/evals/live-eval-cli.mjs` runs the search, Wire, company and AI filter evaluations live on the production code path
and stops below a spend ceiling (default 1 USD, 2 USD for company, 0.30 USD for the AI filter). Search, Wire and company evaluations read
`GEMINI_API_KEY`; `matching` reads `TYPESAFE_API_KEY`. The command is local and never runs in CI; CI runs the same
evaluators on the fake clients. See [evals](../server/evals/README.md#run-a-live-evaluation).
