---
summary: The Claude adapter for search and Hiring Wire, its spend limits, and the Codex broker for company resolution.
read_when: Composing the runner, changing a model, prompt, price or spend limit, or adding an evaluation case.
---

# Model tasks

| Task | Runs on | Module |
| --- | --- | --- |
| Search interpretation | Claude Messages API | `server/anthropic.mjs`, called from `server/intent.mjs` |
| Hiring Wire editorial | Claude Messages API, with in-process tools | `server/anthropic.mjs`, called from `server/hiring-wire-editorial.mjs` |
| Company resolution | Pinned Codex CLI behind a dedicated-UID broker | `server/model-broker.mjs` |

`server/anthropic.mjs` is the only module that names the Claude provider: endpoint, models, prices, key variable and spend
limits. `server/model-output.mjs` holds the output checks both paths share. `server/model-fake.mjs` answers the same
Messages API requests locally for development and tests, behind the real adapter and ledger.

Use Node 24.22.2. These modules use Node built-ins only. Run the provider-free contracts with:

```sh
node --test server/anthropic.test.mjs server/spend-ledger.test.mjs server/model-broker.test.mjs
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
| `VISITOR_POOL_DAILY_LIMIT_NANODOLLARS` | 0.50 USD | All visitors together, per UTC day. |
| `VISITOR_DAILY_LIMIT_NANODOLLARS` | 0.05 USD | One visitor, per UTC day. |
| `ACCOUNT_DAILY_LIMIT_NANODOLLARS` | 0.25 USD | One account, per UTC day. |

A reservation is refused at the first limit it would cross, in this order: halt, month, day, workload, visitor pool,
subject. The runner enforces the limits when it dispatches a request. The API checks the same limits read-only when
a search is submitted, using a typical search reservation, and refuses early:

| Refusal | Code | Message |
| --- | --- | --- |
| Month, day, workload or visitor-pool limit | `model_budget_exhausted` (503) | Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work. |
| An account's daily limit | `search_limit` (429) | You have reached today's limit for new searches. Your saved searches and their results still work. |
| A visitor's daily limit | `task_limit` (429) | The task limit has been reached. |
| Halted provider | `dependency_unavailable` (503) | This feature is temporarily unavailable. |

A daily refusal carries `Retry-After` until the next UTC day; a monthly refusal carries none. The browser translates these messages in
all five languages and states a wait of more than an hour in hours.

## Configure the runner

The runner configuration's `anthropic` key is absent, which leaves search and Wire unavailable, or exactly
`{client:'live'}`, which reads `ANTHROPIC_API_KEY` from the runner's environment; nothing else reads it. The
configuration cannot select the fake. The local run (`server/local-runtime.mjs`) injects
`server/model-fake.mjs` through `composeRunnerDependencies({modelClient})` and reads no key. The API process
imports the limits, never the key.

## Search interpretation

Intent receives bounded query/prior-search/capability/repair data without account or billing identifiers or posting
bodies. Every user requirement must be accounted for as an ordinary filter, residual matching condition, nonbinding
preference or unsatisfied requirement. There is no posting-description filter: a condition on the description is a
residual AI condition when the AI filter is available, and unsatisfied otherwise. The strict schema and compiler
reject unsupported values, conflicts, missing/unrelated primary bindings and unavailable residual matching. At most
one repair is allowed. A model failure or invalid repair preserves the last accepted search and current draft; a
valid zero result remains valid.

The prompt version is a hash of the instructions and the schema. An identical model input (query, prior search,
capabilities and repair) with the same model and prompt version is answered from a ten-minute cache and compiled
again against the current catalogue. A cached answer costs nothing and counts against no limit. Each row belongs to the owner who first asked; a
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

Known catalogue identities use zero inference calls. Unknown official sites remain unknown. Other requests send exactly `{input,domain,careerUrl,scope}` as bounded task JSON to the broker. Ambiguous names return clarification; no candidate is accepted from a guessed domain or search result alone.

A whole public HTTPS URL or bare hostname in the normal input field becomes an explicit official-site hint. It skips discovery, fetches at most two logical official pages, and makes one grounded decision. The final model normally needs zero native web calls for this path. Conflicting sites ask for clarification; unsafe/private/ATS-only sites cannot bypass validation.

Name-only requests use the private `company-discovery.schema.json` stage. The model can search current web evidence and return one `discovered_domain`, one or two official source URLs, or clarification/unresolved. A domain requires at least one observed native web call, and each source URL must be safe and match the proposed official domain. These model-returned URLs are discovery hints, not verified provenance. The broker then inspects the domain through its existing trusted HTTPS fetcher and asks for a grounded final decision. Discovery failure stops the task; there is no broader tool or guessed-domain fallback.

Both stages share one deadline, output budget and observed native-call count. The remaining call allowance passes to the next stage; it never resets per inference. A grounded stage can use its remaining web allowance when identity is uncertain, but web results cannot replace fetched-page support. No model-selected URL is fetched after the final decision.

The trusted fetcher permits at most two logical pages, two redirects per page and 384 KiB per body. A redirect may stay on the checked HTTPS hostname or use its exact bare-host or `www` variant. Each hop resolves and pins a checked public IPv4 address with TLS validation for that hostname. It accepts identity-encoded UTF-8 HTML or XHTML and hashes the received bytes. Other destination hosts, private/link-local/reserved/mixed DNS results, IP literals, non-HTTPS URLs and oversized bodies fail closed. IPv6-only sites stay unresolved. The final prompt retains at most 12 KiB across statically retained body text and title/H1 markers within the 24,576-byte input cap. Evidence extraction excludes raw-text containers, foreign markup, templates, comments and explicitly hidden elements. Ambiguous tag boundaries fail closed. Excerpt truncation is marked.

A candidate's domain must match the inspected domain. Its website and evidence URLs must be exact fetched URLs. Its name must appear in retained visible content and title/H1 identity text, and correspond to the requested name unless the input is a whole website hint. Unicode numeric entities are bounded and controls/invalid scalars are removed. Mere mentions and page instructions cannot establish identity. Semantic official identity and ambiguity still need held-out model review; these checks do not prove corporate ownership. Only trusted fetched URL/status/byte/hash provenance is stored privately with the request and purged on deletion. Confirmation and later monitoring transitions belong to the company service, not the model broker.

### Run company research in the Codex broker

Company resolution uses pinned Codex **0.159.2**, named model **gpt-6-luna**, low reasoning and scoped ChatGPT
subscription authentication. It stays unavailable until a current-build attestation is configured. A policy hash
identifies configuration; it does not establish account entitlement, provider availability or an observed tool
catalogue.

| Native tools offered | Search mode | Budget |
| --- | --- | --- |
| Only native `web.run` | `live`, low context | Two observed native web starts across the whole company request, at most two inferences, 60 seconds and 6,000 observed output tokens total. Discovery output is at most 512 tokens. |

The profile uses the immutable `server/model-catalogue.json` metadata. Its `supports_search_tool:false` disables
deferred tool discovery; it does not disable the separate native web executor. The supported company path registers
the native `web.run` namespace when live web and provider namespace/web capabilities are available.

The CLI exposes no supported hard per-call or per-operation web ceiling for this path. The prompts request at most two queries/operations per call, short responses, and only company-identity `search_query`, `open` and `find`. This is a prompt constraint, not an operation allowlist in the native schema. `web.run` has the stock broader schema; there is no custom tool, proxy, hook or replacement provider. JSONL checks count observed starts, reject unrelated completed actions and terminate the process group on an overrun, incomplete call or unexpected tool. A search HTTP request may already be in flight when a start reaches the parent. One call can contain multiple operations, and a completed `search` action does not expose every input operation. These limits must not be described as an exact provider-request, provider-token or monetary cap.

Shell/command, patch/file, browser/computer, MCP/apps/plugins, skills, agents, REPL/code host, image/artifact, plan/input and permission utilities remain disabled by metadata and supported configuration. `unified_exec` can normalize to true in the pinned CLI; `shell_tool=false` is the independent command-registration gate. Runtime event rejection is an additional check, not pre-execution proof that an unexpected tool was absent.

### Operate the isolated broker

`server/main.mjs`, `composition.mjs` and `runner-adapter.mjs` compose API/queue roles. The API receives readiness metadata and cannot launch company research. The queue connects through a root-owned 0660 Unix socket; only its client group has access. The separate non-root model UID has no database, JEV, API, administration or Docker access.

The broker requires systemd activation on exactly FD 3 with matching `LISTEN_PID` and `LISTEN_FDS=1`. `JUSTUP_MODEL_BROKER_CONFIG` selects a root-owned non-writable JSON file containing `enabled`, `cliVersion`, `codexPath`, `protectedAuthHome`, `invocationRoot` and `taskCwd`. The trusted launcher supplies canonical `JUSTUP_BUILD_ID` and `JUSTUP_HOST_PLAN_SHA256`; the JSON file cannot override them. All paths are canonical absolute paths. The task directory is empty, root-owned and immutable. Auth and invocation directories are private to the model UID.

The socket accepts exactly `{schemaId:'company',prompt,timeoutMs}`. The private discovery schema is not a socket entry. Input is at most 24,576 UTF-8 bytes, a frame at most 32,768 bytes, deadline at most 60 seconds, and one task runs globally. Responses contain only schema-validated final data, numeric usage/counts and bounded verification provenance or safe error codes. Raw web content, tool traces and provider exception messages do not cross the socket.

Each request gets private invocation home/scratch. The broker copies only fresh scoped subscription auth from its protected home, invokes `--no-daemon exec --ignore-user-config --strict-config --ephemeral --json --sandbox read-only --output-schema`, and reconstructs the child environment from fixed HOME/CODEX_HOME/TMPDIR/PATH/locale settings. It inherits no API keys, proxies, database, SSH, Docker or administration variables. Existing local/Jobseek auth must not be copied into this boundary.

The parent bounds stdin/stdout/stderr, elapsed time, observed tool starts and completion usage; it sends TERM then KILL to the whole child group, including surviving descendants. The 6,000 output-token check uses actual completed usage, not a provider-side hard cap. Runs copy back only bounded subscription refresh state and remove invocation files after success or failure. Broker startup refuses any nonempty invocation root, including owned stale directories, and preserves its bytes rather than assuming native descendants are gone. Reviewed recovery must stop the broker/runner, prove native idle and cleanup, handle retained private refresh state, and promptly remove private invocation files within the approved retention boundary before restart; never copy their contents into logs or review artifacts. Crash recovery and retention still need actual host verification. `--ephemeral` is not proof that logs/caches contain no prompts, and no provider zero-retention promise is made.

### Bind policy and attestation to the artifact

The artifact must retain `model-broker.mjs`, `model-catalogue.json` and the company and company-discovery schemas in `model-schemas/`. Catalogue SHA256 is `0829441e0714986d05563eb5885fa7f22324eff3bf2446cc6be857a227c96402`. Argument construction rejects missing, changed, symlinked or hardlinked bytes. Broker readiness requires the file and ancestors to be root-owned and non-writable, with no group/world writable ancestor; install the asset as 0444. The fixed path comes from the installed module, never a caller/config path.

The catalogue preserves every non-tool field and model instruction from the public shipped `gpt-6-luna` record under the [retained Codex license](../server/codex-LICENSE). Seven reviewed selectors restrict shell, patch, experimental utilities, deferred search, tool mode, agent version and REPL. The static manager prevents remote refresh/cache/ETag replacement. This is supported client policy based on public metadata, not account-specific metadata or entitlement proof.

`MODEL_PROFILES` exports the one versioned policy descriptor, `company_resolution`, with `toolPolicySha256` `a073f7fab18af21ef90c16bce81a687159da19cda045b2a6f1d19069e45ea559`.

Queue model configuration requires `enabled`, `isolationVerified`, `cliVersion`, `socketPath`, `attestationPath`, and `taskProfiles`. The trusted launcher supplies artifact `buildIdentity` and installed `hostPlanSha256`. `taskProfiles.company_resolution` contains `{enabled:true,toolPolicySha256,modelCatalogueSha256}` matching the exported descriptor. It also requires `companyResearchVerified:true`.

The root-owned reviewed report binds those same global identities, exact socket, model/version, `approved:true`, `executorBoundary:'dedicated_uid_broker'`, `deniedPathsVerified:true` and `retentionVerified:true`. It repeats the approved task profile and adds `toolProof`:

- Actual complete-wire evidence uses `{kind:'actual_wire',actualWireObserved:true,toolNames,toolCatalogSha256}`. It requires only `['web.run']` and a catalogue hash other than the empty catalogue's, backed by review.
- Reviewed supported policy equivalence uses `{kind:'supported_static_policy',actualWireObserved:false,sourceCommit:'ff6aec96948b70d94983af2641a6b67c94faeff5',toolNames}`. It must not include an observed catalogue hash. Its toolNames is `['web.run']`.

An empty-catalogue proof or a matching arbitrary global hash cannot approve the profile. Missing, stale or mismatched identities keep company research unavailable. A model outage must not close existing sessions, account deletion or ordinary feed access. No approved report is generated by tests or by the profile constants.

## Evaluate

`server/evals/model-eval.mjs` validates the fixed cases. `intent-cases-v1.json` holds 20 synthetic search requests and two repeat observations; its
two description cases expect an AI condition, never a filter. `company-cases-v1.json` holds 18 public
company-identity requests. Name-only company cases must return the expected official domain or its bare-host or `www`
variant, with verified evidence.

`server/evals/live-eval-cli.mjs` runs the search and Wire evaluations live on the production code path and
stops below a spend ceiling (default 1 USD). The company evaluation runs only as a dry run, on the local
stand-in: company resolution runs only in the host's model broker, and the command refuses a live company run.
The command is local and never runs in CI; CI runs the same evaluators on the fake client. See [evals](../server/evals/README.md#run-a-live-evaluation).
