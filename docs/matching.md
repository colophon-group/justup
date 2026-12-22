---
summary: Integrate and verify bounded residual matching for Justup.
read_when: Wiring the search runner, reviewing matching privacy or approving a real-provider benchmark.
---

# Residual matching

`server/matching.mjs` evaluates only the accepted search configuration's
`residualAi.condition`. The intent service first applies freshness, account access
and every primary filter. It passes only that narrowed internal candidate list to
matching. Neither provider failure nor insufficient evidence removes a requirement
or substitutes unprocessed jobs. `feed.publicJob` supplies the final public
projection; raw bodies, evidence hashes, scan counts and task output stay private.

The AI filter is off unless the runner configures a JEV client. Every provider
request is paid for from the shared spend ledger, which stops the filter before
TypeSafe's free monthly top-up is used up. No real provider request is part of
the test suite.

## Compose the service

Create `createMatchingService({db,feed,tasks,provider,ledger,config,now})`, then pass
the instance to the intent service as `matching`. The runner passes the JEV client
as `provider` and the spend ledger as `ledger`. Register
`ai_match: (task, options) => matching.runTask(task, options)` with the shared
runner. That runner must claim one global model task at a time and heartbeat its
lease. Its 90-second task bound contains matching's 60-second work deadline.
Matching performs decision writes and the final task completion with live lease
checks; `committed:true` means the runner must not complete the task again.

The API process must not receive a JEV key or any other provider credential. Compose its
instance with `readOnlyProvider:true` and a `runnerClassifier` callback returning
the `classifierVersion` of a trusted fresh same-build heartbeat whose
`aiMatching` capability is true, otherwise null. Only this queue/read role uses
the callback: `available()`, capabilities and readiness reflect that heartbeat,
scans the API creates carry the runner's version, and page reads can enqueue work
and deliver exact cached decisions without a local provider credential. A
missing, throwing or null callback closes availability; the API then keys reads by
the last version it saw, so a missed heartbeat replaces no scan. The worker role
ignores this callback and requires its actual provider to be configured. Independently, `runTask` always refuses
provider execution in the API role, even if a provider was accidentally injected;
it pauses unresolved work with `dependency_unavailable` and makes no request.
The API passes a ledger without JEV limits; it deletes owner spend rows and checks the Claude limits
read-only when a search is submitted ([model tasks](models.md)). No
fake successful provider is substituted for the heartbeat.

The page interface is:

```js
matching.page({ownerId,searchId,revision,configuration,jobs,viewer,cursor,limit,
  coverage,generation,now})
```

It returns the complete results envelope with `searchId`, `revision`, `asOf`,
allowlisted `items`, `continuation`, `ai` and `coverage`. Ownership comes from the
validated session. `available()` and `capabilities().aiMatching` report the
role's actual worker or trusted queue readiness. Do not set a separate optimistic
capability flag. The
module's `taskResult` deliberately returns no raw task output to the browser.

Register `deleteAccountData(ownerId)` with the auth deletion transaction. The
intent service calls `deleteSearchData(ownerId,searchId)` from its deletion
transaction, after the deletion is recorded. These synchronous hooks
open no nested transaction. They remove matching tasks, scans, cursors, the
owner's verdict links, verdicts no other search links, and the owner's spend rows.
App-wide spend remains without an identity, so deletion does not return spend.

Run `cleanup()` at startup and at least once per minute to enforce idle retention
and prune old spend rows; page reads also invoke cleanup. The service exposes this
hook but does not start another scheduler.

## Provider client and spend ledger

`server/jev.mjs` is the TypeSafe System One client and the only module that names
the provider. The runner chooses the client from `jev` in its configuration:

| `jev` | Client |
|---|---|
| absent | none: the AI filter is unavailable |
| `{client:"live"}` | `createJevClient`, with the bearer token read from `TYPESAFE_API_KEY` in the runner's environment |

Any other value stops the runner at startup. The fake client, `createFakeJevClient`
from `server/jev-fake.mjs`, cannot be selected by configuration. The local run
passes it to `composeRunnerDependencies` as `jevClient`, a factory that receives the
runner's spend ledger; tests pass it to the matching service directly.

`timeoutMs` (default 15,000, at most 20,000) and `maxRetries` (0 or 1, default 1)
apply to the live client. The API process never receives the key or a client.
Development and CI never set `TYPESAFE_API_KEY`; tests use the fake client, which
answers the real request shape behind the ordinary client and ledger.

Scans and verdicts are keyed by a classifier version, and a worker executes only
scans of its own client's version. The fake client has its own version
(`FAKE_CLASSIFIER_VERSION`), so its verdicts can never be served to a live scan.
The runner publishes its client's version in its heartbeat as `classifierVersion`,
and the API creates scans with that version, so the API and runner cannot
disagree. A heartbeat without a version reports `aiMatching` as unavailable.

`server/spend-ledger.mjs` keeps spend in SQLite, shared by every paid provider:
`justup_model_spend` holds one row per provider, UTC day, scope (`app`, `visitor`,
`account`, or the anonymous reader shares `open` and `trial`), owner and workload, with the call count, outstanding reservations
and settled spend in nanodollars. JEV uses provider `typesafe` and workload
`ai_filter`. The runner reads its limits at startup, in nanodollars:

| Variable | Default | Limit |
|---|---|---|
| `JUSTUP_JEV_MONTHLY_LIMIT_NANODOLLARS` | 4,500,000,000 (4.50 USD) | all JEV spend in the rolling 32 days: today and the 31 UTC days before it |
| `JUSTUP_JEV_DAILY_LIMIT_NANODOLLARS` | 500,000,000 (0.50 USD) | all JEV spend in the UTC day |
| `JUSTUP_JEV_VISITOR_DAILY_LIMIT_NANODOLLARS` | 50,000,000 (0.05 USD) | one visitor's JEV spend in the UTC day |
| `JUSTUP_JEV_ACCOUNT_DAILY_LIMIT_NANODOLLARS` | 250,000,000 (0.25 USD) | one account's JEV spend in the UTC day |

The monthly window rolls because TypeSafe's reset day and time zone are unknown.
A 31-day billing cycle that does not start at 00:00 UTC touches 32 UTC days, so
any provider billing cycle of 31 days or less stays within the limit. The runner
refuses to start with a monthly limit above 5 USD minus the largest single bill:
TypeSafe's 65,536-token context at 42 nanodollars, 2,752,512 nanodollars, so the
highest accepted limit is 4,997,247,488. One request admitted just under the limit
can overrun it by at most that before the halt stops JEV. It also refuses a daily limit above the monthly one,
a per-visitor or per-account limit above the daily one, and any of the visitor limit, the account limit and 40 % of
the daily limit below the largest batch reservation, 2,395,008 nanodollars.

Readers share the rolling month and the day by their access: those without full access use at most 40 % (1.80 USD and
0.20 USD), they and readers in a free week together at most 70 % (3.15 USD and 0.35 USD), and paid readers whatever is left. [Model tasks](models.md#spend-limits)
defines the shares.

Every attempt, including a retry, works like this:

1. **Reserve.** The bound is twice the request's UTF-8 bytes plus 1,024 input tokens,
   at 42 nanodollars per input token (output is free). In one `BEGIN IMMEDIATE`
   transaction the ledger adds settled spend and outstanding reservations for the
   rolling 32 days, the day and the owner's day. Rows dated after today still
   count, so a clock stepping back cannot reopen spend. If the reservation would pass any limit,
   or a halt is recorded, the attempt fails with `budget_exhausted` or
   `budget_halted` before any network access. Two runners or connections cannot
   both pass the check on stale totals.
2. **Settle.** A valid reply settles at its reported `input_tokens`, releasing the
   rest. An error status settles at zero: TypeSafe bills input tokens used to evaluate a
   request, and its [error reference](https://docs.typesafe.ai/api/errors) names no charge for a
   refused or failed one. A timeout, lost connection, abort or invalid reply settles
   at the full reservation, because the provider may have billed it.
3. **Halt.** Some events record a durable halt in `justup_model_spend_halts`, with
   the first reason kept:
   - `usage_overrun`: reported usage above the reservation, which is settled as
     reported;
   - `provider_auth`: a 401 or 403 reply, so a rejected key is not retried;
   - `restored_database`: restore preparation (below).

   JEV then stays unavailable until an operator has compared the provider console
   with the ledger and deleted that row:
   `DELETE FROM justup_model_spend_halts WHERE provider='typesafe'`.

Visitor and account rows are deleted with the owner; app rows have no identity
and stay, so deleting an account does not return spend. Rows older than 40 days
are pruned, which never drops a row the 32-day window counts. A reservation left
by a crash stays outstanding until pruned, which only ever overstates spend.
Restoring an older database rolls the ledger back to that backup's spend, so
`node server/main.mjs --prepare-restored-db` records a `restored_database` halt
for every paid provider; clear it only after comparing the provider's usage with
the ledger.

When the rolling month or the day is spent to the last nanodollar, or a halt is recorded, the runner's heartbeat
reports `aiMatching:false` and scans pause with `ai.status:"dependency_unavailable"`.
When a reservation does not fit a limit, that owner's scan pauses and retries after a minute. `ai.status` names the
limit, and the browser words it with "Check again". After a provider refusal, error or timeout the scan pauses for ten
seconds, doubling with each failure in a row over all scans up to two minutes, until a batch succeeds:

| `ai.status` | Limit | Text |
|---|---|---|
| `free_checks_used` | The share of the day for readers without paid access | Today’s free AI filter checks are used up. They are back at 01:00. |
| `free_checks_used_month` | The share of the rolling month for readers without paid access | Free AI filter checks have reached their limit for the last 32 days. Try again later. |
| `budget_exhausted` | The owner's daily limit, or the whole day for a paid reader | The AI filter has reached today’s limit. It is back at 01:00. |
| `budget_exhausted_month`, `dependency_unavailable` | The rolling month, or an unavailable provider | Search paused. There may be more matches. |

The time is 00:00 UTC in the reader's local time, 01:00 in a Swiss winter. Searches without an AI requirement are unaffected.

## Provider data and request limits

Requests go only to `https://api.typesafe.ai/v1/systemone`, with redirects denied.
They contain the residual condition and the fixed judging rules once, in the
shared `state`, plus one question per selected public posting with its title,
company name and complete normalized body text. Owner, search and source job IDs,
usernames, source URLs and private task metadata are omitted. Response parsing
requires the pinned model, exactly the requested opaque keys, complete three-way
probability distributions, valid confidence and bounded integer usage. Replies
are limited to 64 KiB and timeouts cover body reads. No heuristic classifier is
used when JEV is unavailable.

The transport pins `jev-1.14.0` and leaves long context disabled. Recheck the current TypeSafe [model limits](https://docs.typesafe.ai/models), [Choice behavior](https://docs.typesafe.ai/primitives/choice), [API envelope](https://docs.typesafe.ai/api/system-one) and [request rules](https://docs.typesafe.ai/api/errors) before benchmarking. Confirm organization limits and actual account pricing privately; public documentation does not approve spending.

The local planner is stricter: at most 24 candidates, 28,000 UTF-8 request bytes,
14,000 bytes for one question with shared state and a reservation of twice the
request bytes plus 1,024 input tokens. This is a conservative estimate, not an
official tokenizer or measured usage. It stays below the documented default
context limits under the estimator; the real benchmark must validate its margin.
Missing, weak, truncated and oversized evidence resolves to insufficient evidence
without a confident acceptance. Evidence is never cut down silently to fit.
An answer needs at least 0.9 selected-option probability and 0.85 confidence for
accept/reject; otherwise it becomes insufficient evidence. The
thresholds are part of the classifier version.

## Ordering, recovery and retention

A scan orders primary-filtered candidates by descending source first-observed
time, then source ID, and stores them 1,000 at a time ahead of the first
undecided one. At most 24 candidates form a request, and a work task sends one
request. Adaptive byte/token planning can reduce the actual count.

Checking follows the reader. A visible scan keeps `lookahead` accepted rows
(`config.matching.lookahead`, 12 to 48, default 12: one page) checked beyond the
last row the reader has fetched; a page fetch moves that point on. A scan is
watched while a page or count read happened in the last 10 seconds; creating a
scan counts as a read, and live snapshots do not. A read schedules one task when
the scan is watched and below its look-ahead; a task stops before its request
when nobody has read the scan for 10 seconds. A closed or hidden tab therefore
stops spending within 10 seconds and one request. The hidden-count scan for
visitors and accounts without full access follows the same watch rule, starts
only once the visible scan has no undecided row, and has no look-ahead, because
an exact count needs every candidate. Pending cache hits resolve before another
network request.

Only a resolved newest-first prefix can be delivered: an older accepted row waits
behind any newer unresolved row. Exhaustion requires the full candidate scan to
be resolved and its accepted buffer to be drained. Empty open/pending pages are
not exhaustion. Provider or budget pauses retain the condition and scan position.
Current access, primary membership and evidence are rechecked before delivery.

An exhausted visible scan reports `ai.status:insufficient_evidence` when an
eligible position lacked enough evidence to confirm a match. This status gives
the browser an evidence notice while preserving any already confirmed results.
The same status reaches live snapshots. An exhausted scan without that
limitation reports `complete`, so explicit rejections may produce a normal
empty result. Outages stay paused with a retry. The uncertainty notice contains
no position count, job identifier or hidden-cohort evidence.

Random database-backed cursors reveal no job identifiers. They bind owner,
search/revision, exact configuration, access mode, import generation and classifier
version, expire after ten minutes and return 409 on stale state. Each scan keeps
at most 64 live cursors. A new revision/import/classifier read cancels older scan
tasks. The service caps scans at 96 globally and 16 per account.

A verdict's identity is the canonical condition, the model-visible semantic
evidence hash and the classifier/prompt version, with no owner. Everyone whose
search has the same rewritten request reuses the verdict for the same posting
version, within a batch and across searches and owners; freshness timestamps
alone do not invalidate unchanged semantic evidence. `justup_match_verdicts`
holds no owner data; `justup_match_verdict_links` records which owner's search
uses each verdict, and a verdict is deleted once no search links it. Verdict and
scan lifetimes are at most seven days, with 32,768 verdicts in total. Requests,
verdict links and spend rows are private. The provider's actual retention terms and account
settings remain a release inventory requirement: this implementation does not
claim zero retention. See TypeSafe's [legal reference](https://docs.typesafe.ai/legal).

## Verification and remaining release work

Run Node.js 24.24.0:

```sh
node --test server/spend-ledger.test.mjs server/jev.test.mjs server/matching.test.mjs
```

The focused suite uses fixed clocks, SQLite and the fake JEV client or fake
network responses. It proves primary candidate narrowing, uncertainty, provider
outages, strict reply parsing, reservation before the request, settlement to
actual usage and at the full reservation, retries, usage-overrun halts, the
rolling 32-day, daily, visitor and account limits at UTC boundaries, a billing
cycle starting at 08:00 UTC, a clock stepping back, the startup refusal one
full-context bill below 5 USD, the restore and
rejected-key halts, fake and live verdicts kept apart, chronological blocking, look-ahead and the watch rule, one request per
task, stale/expired/access-bound cursors, verdicts shared across owners,
evidence/version invalidation, cancellation and private deletion. Concurrent
reservations from separate SQLite connections never pass a limit. API-role tests
also prove trusted-heartbeat queueing without credentials, an independent
execution denial with no HTTP, and deletion of owner spend rows by the keyless
API while app rows survive.

## Qualification

The live filter starts only with a recorded pass of its own version. `CLASSIFIER_VERSION` is the model, a hash of
sample request batches with the planner's limits and the thresholds, and the version of the description text. A change
to the rules, criteria, question layout, limits, thresholds or handling of the condition and posting text therefore
changes it. The number of postings per request is fixed with it and is no operator setting; `matching` in the
configuration takes `workMs` and `lookahead` only. The text version (`evidence-v1`) is the one part raised by hand, with
the HTML conversion in `server/ingest.mjs`.

`server/jev-qualification.json` holds the pass: classifier version, hash of the held-out cases, commit, date, number of
calls, cost, and the counts of each round per posting language. `null` means that no run has passed. With `jev`
configured, the runner stops at startup when the pass is missing, incomplete, below the mark or of another version, and
its log says which of the two: "The live AI filter has no recorded evaluation pass." or "The recorded evaluation pass of
the AI filter is invalid or for another version." `server/jev-qualification.mjs` holds the mark and this check. The same
check runs in `server/evals/matching-eval.test.mjs`, there with the hash of the cases. That test is skipped with "NOT
QUALIFIED" while no pass is recorded.

`node server/evals/live-eval-cli.mjs matching --record` measures the filter and writes the file after a pass. The
[evaluation guide](../server/evals/README.md#the-ai-filter) has the cases, the pass mark and the limits. It is not a
measurement of real postings: the cases are synthetic.

Also measure actual-slice acceptance, throughput,
p50/p95 latency, priced usage, ready-buffer starvation and failure recovery.
Agree numeric responsiveness and spending ceilings from that evidence.
