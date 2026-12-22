---
summary: The Claude adapter for search and Hiring Wire, the Claude Code harness for company resolution, and their spend limits.
read_when: Composing the runner, changing a model, prompt, price or spend limit, or adding an evaluation case.
---

# Model tasks

| Task | Runs on | Module |
| --- | --- | --- |
| Search interpretation | Claude Messages API | `server/anthropic.mjs`, called from `server/intent.mjs` |
| Hiring Wire editorial | Claude Messages API, with in-process tools | `server/anthropic.mjs`, called from `server/hiring-wire-editorial.mjs` |
| Company resolution | Claude Code with web search, behind the harness | `server/harness.mjs`, `server/harness-claude-code.mjs`, called from `server/company-resolution.mjs` |

`server/anthropic.mjs` is the only module that names the Claude provider: endpoint, models, prices, key variable and spend
limits. `server/model-output.mjs` holds the output checks both paths share. `server/model-fake.mjs` answers the same
Messages API requests locally for development and tests, behind the real adapter and ledger. `server/harness-fake.mjs`
does the same for company research.

Use Node 24.24.0. These modules use Node built-ins only. Run the provider-free contracts with:

```sh
node --test server/anthropic.test.mjs server/spend-ledger.test.mjs server/harness-claude-code.test.mjs server/company-resolution.test.mjs
```

The service contracts are `server/intent.test.mjs`, `server/hiring-wire*.test.mjs`, `server/companies.test.mjs` and
`server/runner.test.mjs`. They never read a key or call a provider. Evaluation cases live in `server/evals/`
([evals](../server/evals/README.md)).

## The Claude adapter

`createModelClient({ledger,apiKey,models})` returns `{available(workload),call(request),modelFor(workload)}`. A call
names its workload, a system prompt, the input, the output JSON schema and, for Wire, the tools it may run. It
returns `{data,usage,costNanodollars,model,durationMs,turns}`, where `model` is the one the reply names. A reply naming
another model than the request is settled at its reported usage and fails as `invalid_output`. A failed call that
was billed carries `{model,usage,costNanodollars}` on the error as `spent`, so execution records keep the cost.
Callers cannot choose a model, endpoint or price.

| Workload | Model | Output tokens | Deadline | Requests | Prompt cache |
| --- | --- | --- | --- | --- | --- |
| `search_intent` | `claude-haiku-5-5` | 2,000 | 30 s | 1 | No |
| `hiring_wire` | `claude-haiku-5-5` | 4,000 | 90 s | 13 (twelve tool calls) | System prompt and newest message |

`JUSTUP_ANTHROPIC_SEARCH_MODEL` and `JUSTUP_ANTHROPIC_WIRE_MODEL` may name another priced model. Prices are pinned
with each model, in nanodollars per token:

| Model | Input | Output | Cache read | Cache write |
| --- | --- | --- | --- | --- |
| `claude-haiku-5-5` | 100 | 500 | 10 | 125 |
| `claude-sonnet-5-5` | 2,000 | 10,000 | 100 | 2,500 |

The listed input price holds up to 100,000 input tokens, so a request whose bound exceeds that is refused before it
is sent. Output uses the provider's structured JSON output; the adapter strips the schema keywords the decoder does
not accept and validates the full schema on the reply. A refusal, a `max_tokens` stop, any other stop reason, an
unknown tool or a schema failure is `invalid_output`. Validation issues carry paths and rule codes only, never
output text; the intent service uses them for its one repair.

Each request first reserves its upper bound in the spend ledger: (request bytes + 1,024) at the higher of the input
and cache-write prices, plus the full output allowance. The reply's usage settles it. A refused HTTP response
settles at zero; a request with no usable reply keeps its whole reservation, since the provider may have billed it.
A settled cost above the reservation halts the provider. A 429 or a 5xx is retried once, after at most five
seconds. A 401 or 403 halts the provider (`provider_auth`), and so does a 400 that reports an exhausted credit or
usage limit (`provider_limit`). A halt is durable: it survives restart, restore preparation adds one, and only an operator clears it, after
comparing the provider console with the ledger:
`DELETE FROM justup_model_spend_halts WHERE provider='anthropic'`.

## Spend limits

The ledger (`server/spend-ledger.mjs`) is shared with the AI filter. The provider is `anthropic`. Limits come from
these variables, in nanodollars; the runner and the API read the same ones. Each unset variable takes the
default below.

| Variable `JUSTUP_ANTHROPIC_…` | Default | Counts |
| --- | --- | --- |
| `MONTHLY_LIMIT_NANODOLLARS` | 40 USD | All workloads over the rolling 32-day window. At most 45 USD, under the key's own 50 USD limit. |
| `DAILY_LIMIT_NANODOLLARS` | 1.30 USD | All workloads, per UTC day. |
| `SEARCH_DAILY_LIMIT_NANODOLLARS` | 1.00 USD | Search interpretation, per UTC day. |
| `WIRE_DAILY_LIMIT_NANODOLLARS` | 0.50 USD | Hiring Wire, per UTC day. |
| `WIRE_HELD_BACK_DAILY_LIMIT_NANODOLLARS` | 0.15 USD | The part of the daily limit only the Hiring Wire may use. All other workloads together stay within the rest, 1.15 USD. |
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
| Everyone, with paid access and former-Jobseek welcome months | 100 % | 35.20 USD | 1.15 USD | 1.00 USD | 0.60 USD | 4.50 USD | 0.50 USD |

What the Wire spends beyond its part comes off the month or day before the shares are taken, so the shares of readers
without paid access shrink and the 30 % for paid readers stays 30 % of the rest. Once readers without paid access have
used more than the smaller shares would allow, the Wire gets its own part and no more.

A subject without a tier counts as a reader without full access. A reader whose payment is being checked, with paid time running or ended within a day, keeps
the paid tier here, though not full access. Work for no reader (`subject:null`) counts against the month, the day and
its workload only. The runner and the API refuse to start when some reader could not run one typical search: when it
does not fit the visitor or account limit, or 40 % of the search limit, of the month, or of a day on which the Wire
spends its whole limit. The runner checks the largest company resolution reservation the same way, without the visitor
limit, because company requests need an account.

A reservation is refused at the first limit it would cross, in this order: halt, month, reader share of the month, day,
workload, reader share of the day, subject. For a reader without paid access, a full day, workload or daily share is one
refusal, `share`; a full share of the month is `share_month`. A reservation for a task first checks, in the same
transaction, that the task is still running, so a deleted reader gets no new rows. The runner enforces the limits when it dispatches a request. The API checks the same limits read-only when
a search is submitted, using a typical search reservation, and refuses early:

| Refusal | Code | Message |
| --- | --- | --- |
| Share of readers without paid access | `free_searches_used` (429) | Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work. |
| Share of the month for readers without paid access | `free_searches_used_month` (429) | Free searches have reached their limit for the last 32 days. Try again later. Your saved searches and their results still work. |
| Month, or the day or workload for a paid reader | `model_budget_exhausted` (503) | Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work. |
| An account's daily limit | `search_limit` (429) | You have reached today's limit for new searches. Your saved searches and their results still work. |
| A visitor's daily limit | `task_limit` (429) | The task limit has been reached. |
| Halted provider | `dependency_unavailable` (503) | This feature is temporarily unavailable. |

A daily refusal carries `Retry-After` until the next UTC day; a monthly refusal carries none. The browser translates these messages in
all five languages, shows 00:00 UTC in the reader's local time, and otherwise states a wait of more than an hour in hours.

## Configure the runner

The runner configuration's `anthropic` key is absent, which leaves search and Wire unavailable, or exactly
`{client:'live'}`, which reads `ANTHROPIC_API_KEY` from the runner's environment; nothing else reads it. The
configuration cannot select the fake. The local run (`server/local-runtime.mjs`) injects
`server/model-fake.mjs` through `composeRunnerDependencies({modelClient})` and reads no key.

The `harness` key is absent, which leaves company research unavailable, or
`{client:'claude-code',executable:'/absolute/path/to/claude'}`. It reads the same `ANTHROPIC_API_KEY`. The binary
is never looked up on `PATH`: a missing, relative or non-executable path, or a version below 2.1.286, stops runner
start with `The Claude Code executable is not configured: …`. The local run injects
`createFakeCompanyResearch` from `server/harness-fake.mjs` through `composeRunnerDependencies({companyResearch})`. The API process
imports the limits, never the key.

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
again against the current catalogue. A cached answer costs nothing and counts against no limit. Only an answer the compiler accepts is cached. Each row belongs to the owner who first asked; a
visitor's rows move to the account at sign-in, and they are deleted with that owner. The runner's cleanup cycle
removes expired rows every minute.

The full catalogue compiler remains authoritative even when the prompt carries a partial relevance projection. A
known company with no eligible jobs is still a known identity. An unsatisfied positive company requirement can offer
a bounded company-request prefill, which requires the user's form action and never starts monitoring.

## Hiring Wire

The editorial offers the model five in-process tools over fixed aggregate facts and a declarative selection recipe;
see [Hiring Wire](hiring-wire.md). The adapter rejects a reply from a model other than the one it requested; the edition's receipt must name the
configured Wire model and is stored with the edition. A provider failure or spend refusal leaves the edition unpublished as `dependency_unavailable`.

## Resolve a company

Known catalogue identities use zero inference calls. Unknown official sites remain unknown. Other requests send exactly `{input,domain,careerUrl,scope}` as bounded task JSON to `resolveCompanyIdentity` in `server/company-resolution.mjs`. Ambiguous names return clarification; no candidate is accepted from a guessed domain or search result alone.

A whole public HTTPS URL or bare hostname in the normal input field becomes an explicit official-site hint. It skips discovery, fetches at most two logical official pages, and makes one grounded decision. The grounded decision has no tools. Conflicting sites ask for clarification; unsafe/private/ATS-only sites cannot bypass validation.

Name-only requests use the private `company-discovery.schema.json` stage. The model can search current web evidence and return one `discovered_domain`, one or two official source URLs, or clarification/unresolved. Discovery may make one WebSearch call; each source URL must be safe and match the proposed official domain. These model-returned URLs are discovery hints, not verified provenance. The runner then inspects the domain through its existing trusted HTTPS fetcher and asks for a grounded final decision. Discovery failure stops the task; there is no broader tool or guessed-domain fallback.

Both stages share one 60-second deadline. The grounded decision cannot search, so web results cannot replace fetched-page support. No model-selected URL is fetched after the final decision.

The trusted fetcher permits at most two logical pages, two redirects per page and 384 KiB per body. A redirect may stay on the checked HTTPS hostname or use its exact bare-host or `www` variant. Each hop resolves and pins a checked public IPv4 address with TLS validation for that hostname. It accepts identity-encoded UTF-8 HTML or XHTML and hashes the received bytes. Other destination hosts, private/link-local/reserved/mixed DNS results, IP literals, non-HTTPS URLs and oversized bodies fail closed. IPv6-only sites stay unresolved. The final prompt retains at most 12 KiB across statically retained body text and title/H1 markers within the 24,576-byte input cap. Evidence extraction excludes raw-text containers, foreign markup, templates, comments and explicitly hidden elements. Ambiguous tag boundaries fail closed. Excerpt truncation is marked.

A candidate's domain must match the inspected domain. Its website and evidence URLs must be exact fetched URLs. Its name must appear in retained visible content and title/H1 identity text, and correspond to the requested name unless the input is a whole website hint. Unicode numeric entities are bounded and controls/invalid scalars are removed. Mere mentions and page instructions cannot establish identity. Semantic official identity and ambiguity still need held-out model review; these checks do not prove corporate ownership. Only trusted fetched URL/status/byte/hash provenance is stored privately with the request and purged on deletion. Confirmation and later monitoring transitions belong to the company service, not the model.

### The harness

`createHarness({ledger,adapter})` (`server/harness.mjs`) returns `{available(),run(task),modelFor(workload),toolVersion}`.
A task names the workload (`company_resolution`), the stage, a system prompt, JSON input of at most 24,576 bytes,
the output schema, `webSearch:{maxUses}` (0 to 2), `maxOutputTokens` (at most 4,096), the spend subject, a signal
and a deadline of at most 60 seconds. `run` reserves the adapter's upper bound in the spend ledger, runs the
adapter, prices the per-model usage it reports with the adapter's price table, settles, and then checks the tools
and the output. It returns `{data,usage,webSearches,toolCalls,costNanodollars,model,durationMs}`. Every failure
after the reservation carries `spent` like the Claude adapter's errors.

| Check | Code |
| --- | --- |
| A ledger limit or halt | `budget_exhausted`, `budget_halted`, `budget_unavailable`, before any process starts |
| Any tool other than WebSearch, a permission denial, a WebFetch request, or another tool offered at start | `tool_not_allowed` |
| More WebSearch calls than `maxUses`, or more searches than eight per call | `tool_limit` |
| Output missing or off the schema | `invalid_output`, with paths and rule codes |
| Abort, deadline or preemption | `task_timeout` |
| More than 256 KiB of stdout or 16 KiB of stderr | `output_limit` |
| Settled cost above the reservation | `usage_overrun`, and the provider halts |
| A 401/403, a usage limit, a 429, or no usable reply | `provider_auth`, `provider_limit`, `provider_rate_limited`, `provider_unavailable` |

Settlement follows what the run shows. A run that reports usage settles at its priced usage. A request the API
refused (401, 403, 429, a usage limit) with no usage report settles at zero. A run that stops without a usage
report (abort, deadline, preemption, crash, a size cap) settles at the adapter's bound for what the stream
showed: the main requests, plus one WebSearch part for each WebSearch call announced before it stopped. Anything
else keeps the whole reservation. `provider_auth` and `provider_limit` halt the provider, as in the Claude
adapter.

### Run company research in Claude Code

`createClaudeCodeAdapter({executable,apiKey})` (`server/harness-claude-code.mjs`) runs Claude Code 2.1.286 or newer
once per stage, with model `claude-haiku-5-5`, low effort and at most four turns:

```sh
claude --safe-mode --setting-sources '' --print --output-format stream-json --verbose \
  --model claude-haiku-5-5 --effort low --system-prompt <stage instructions> --json-schema <schema> \
  --tools WebSearch --allowedTools WebSearch --strict-mcp-config --disable-slash-commands \
  --no-session-persistence --permission-mode dontAsk --max-turns 4 --max-budget-usd <reservation>
```

The grounded decision passes `--tools ''` and no `--allowedTools`. `--bare` is not used: it removes WebSearch.
The input is written to stdin. Each run gets a fresh temporary directory holding its `HOME` (also
`CLAUDE_CONFIG_DIR`), `TMPDIR` and an empty read-only working directory, removed afterwards. The environment is
built from nothing: the key, those directories, `PATH=/usr/bin:/bin`, `LANG`, the switches that turn off updates,
telemetry, error reporting and other non-essential traffic, one retry, and the output-token and web-search caps of
the stage. The process runs in its own group; abort or deadline sends `SIGTERM` to the group and `SIGKILL` 100 ms
later. The adapter then waits up to two seconds for the process to close, removes its directory, retrying a
busy removal, and settles even if the removal fails.

The adapter reads the stream as it arrives. The start event is required, before any other event, and must list exactly
`StructuredOutput` and the allowed tools, an empty MCP server list, the key from `ANTHROPIC_API_KEY` and the requested model. Each tool use is counted as it is
announced. The final result must succeed and carry `structured_output`; a string `"null"` where the schema allows
null is read as null. Usage is taken per model from `modelUsage`, which includes the request the WebSearch tool
makes inside each call; the top-level `usage` leaves it out.

The reservation assumes the worst run in two parts. The main part: every one of the four turns sends the whole
prompt, plus each WebSearch answer of up to 8,192 tokens, at the cache-write price, and uses the full output
allowance. The WebSearch part, per call: eight inner searches at 0.01 USD each, a context that grows by 16,384
tokens per search at the input price (the inner request has no prompt caching), and 8,192 output tokens.

The 16,384 tokens per search are not a measured maximum. The only measurement is the whole run: a live discovery
with one search cost 0.0118 USD, of which 0.0100 was the search fee, so every request of that run together,
the inner one with its search result included, used at most about 18,000 tokens at the input price. One search
result is therefore well below 18,000 tokens in that run, and 16,384 per search, with the context growing by
that much for each of eight searches, keeps a call under its reservation; a call above it would halt every
Claude workload.

A discovery reserves about 0.156 USD (0.009 main, 0.147 search) and a grounded decision at most about 0.02 USD.
The company daily limit is 0.60 USD, so a discovery stopped mid-search, which settles at about 0.156 USD, leaves
room for others. The account it ran for cannot start another discovery that UTC day: two worst-case discoveries
need 0.312 USD, above the 0.25 USD account limit, so its request becomes unresolved with `research_limit_day`.
A discovery with one search has cost about 0.012 USD; the claude process peaks at about 220 MB of memory.

## Evaluate

`server/evals/model-eval.mjs` validates the fixed cases. `intent-cases-v1.json` holds 30 synthetic search requests, ten of them in the
five interface languages, and two repeat observations; description cases expect an AI condition, never a filter. `company-cases-v1.json` holds 18 public
company-identity requests. Name-only company cases must return the expected official domain or its bare-host or `www`
variant, with verified evidence.

`server/evals/live-eval-cli.mjs` runs the search, Wire, company and AI filter evaluations live on the production code path
and stops below a spend ceiling (default 1 USD, for the AI filter 0.30 USD). The company evaluation runs Claude Code from
`JUSTUP_CLAUDE_CODE_PATH`. The command is local and never runs in CI; CI runs the same evaluators on the fake
clients. See [evals](../server/evals/README.md#run-a-live-evaluation).
