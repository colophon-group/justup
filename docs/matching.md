---
summary: Integrate and verify bounded residual matching for Justup.
read_when: Wiring the search runner, reviewing matching privacy or approving a real-provider benchmark.
---

# Residual matching

`server/matching.mjs` evaluates only the accepted search configuration's
`residualAi.condition`. Every other filter is applied by the query over the
search tables ([job data](job-data.md)), which the page joins to stored verdicts,
so a page always reflects the current search, access and postings. Neither
provider failure nor insufficient evidence removes a requirement or shows a
posting nobody checked. `feed.publicJob` supplies the final public projection;
descriptions, evidence hashes and task output stay private.

The AI filter is off unless the runner configures a JEV client. Every provider
request is paid for from the shared spend ledger, which stops the filter before
TypeSafe's free monthly top-up is used up. No real provider request is part of
the test suite.

## Compose the service

Create `createMatchingService({db,feed,tasks,provider,descriptions,ledger,config,now})`,
then pass the instance to the intent service as `matching`. The runner passes the JEV
client as `provider`, the spend ledger as `ledger` and the reader of
`server/descriptions.mjs` as `descriptions`; a provider needs one. Register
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
the API reads and queues under the runner's version, and page reads can enqueue work
and deliver stored verdicts without a local provider credential. A
missing, throwing or null callback closes availability; the API then keys reads by
the last version it saw, so a missed heartbeat hides no verdict. The worker role
ignores this callback and requires its actual provider to be configured. Independently, `runTask` always refuses
provider execution in the API role, even if a provider was accidentally injected;
it pauses unresolved work with `dependency_unavailable` and makes no request.
The API passes a ledger without JEV limits; it deletes owner spend rows and checks the Gemini limits
read-only when a search is submitted ([model tasks](models.md)). No
fake successful provider is substituted for the heartbeat.

The read interface is:

```js
matching.page({ownerId,searchId,revision,viewer,position,limit,snapshot})
matching.hiddenCount({ownerId,searchId,revision,viewer,snapshot})
matching.progress(ownerId,searchId)
matching.acceptedIds(condition,ids)
```

The service reads the accepted search itself and refuses another revision with 409.
`position` is the last row served, `{first,id}`, or null for the start. The intent
service turns it into an opaque cursor bound to the owner, search, revision and
access. An empty page returns the position it was given. `snapshot` marks a live
snapshot, which has up to 96 rows and moves no reading position. `progress` changes
when such a snapshot could differ: with each kept verdict, pause and change of
availability. `acceptedIds` returns the given postings that are accepted for their
current text; it writes nothing.

`page` returns the results envelope with `searchId`, `revision`, `asOf`,
allowlisted `items`, `continuation`, `ai` and `coverage`. Ownership comes from the
validated session. `available()` and `capabilities().aiMatching` report the
role's actual worker or trusted queue readiness. Do not set a separate optimistic
capability flag. The
module's `taskResult` deliberately returns no raw task output to the browser.

Account, visitor, and search deletions run through `server/deletion.mjs` inside the
caller's transaction: deleting the owner or search row lets SQLite foreign-key
cascades remove matching work rows, the owner's links, and owner-scoped spend rows,
while `server/deletion.mjs` removes matching tasks and prunes verdicts no other
search links. The intent service still calls `resetSearch` after an option or follow
change, which keeps links and verdicts without opening a nested transaction.
App-wide and mailbox spend rows stay without an `owner_id`, so deletion does not
return spend.

`cleanup()` enforces retention and prunes old spend rows. The API's
[maintenance](../server/README.md#maintenance) and the runner call it at startup and
once a minute; no read does. The service starts no scheduler of its own.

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
runner's spend ledger, with synthetic `descriptions`; tests pass both to the matching
service directly.

`timeoutMs` (default 15,000, at most 20,000) and `maxRetries` (0 or 1, default 1)
apply to the live client. The API process never receives the key or a client.
Development and CI never set `TYPESAFE_API_KEY`; tests use the fake client, which
answers the real request shape behind the ordinary client and ledger.

Verdicts and work are keyed by a classifier version, and a worker executes only
work of its own client's version. The fake client has its own version
(`FAKE_CLASSIFIER_VERSION`), so its verdicts can never be served to a live search.
The runner publishes its client's version in its heartbeat as `classifierVersion`,
and the API reads and queues with that version, so the API and runner cannot
disagree. A heartbeat without a version reports `aiMatching` as unavailable.

`server/spend-ledger.mjs` keeps spend in SQLite, shared by every paid provider:
`justup_model_spend` holds one row per provider, UTC day, scope (`app`, `visitor`,
`account`, `mailbox`, or the anonymous reader shares `open` and `trial`), owner and workload, with the call count, outstanding reservations
and settled spend in nanodollars. JEV uses provider `typesafe` and workload
`ai_filter`. The runner reads its limits at startup, in nanodollars:

| Variable | Default | Limit |
|---|---|---|
| `JUSTUP_JEV_MONTHLY_LIMIT_NANODOLLARS` | 4,500,000,000 (4.50 USD) | all JEV spend in the rolling 32 days: today and the 31 UTC days before it |
| `JUSTUP_JEV_DAILY_LIMIT_NANODOLLARS` | 500,000,000 (0.50 USD) | the most any UTC day may cost; the month usually sets less, see below |
| `JUSTUP_JEV_VISITOR_DAILY_LIMIT_NANODOLLARS` | 50,000,000 (0.05 USD) | one visitor's JEV spend in the UTC day, with the same half |
| `JUSTUP_JEV_ACCOUNT_DAILY_LIMIT_NANODOLLARS` | 250,000,000 (0.25 USD) | one account's JEV spend in the UTC day, and never more than half of what the day may cost |

A day's limit follows the month, so that busy days never leave a later day without checks. The daily limit is spent only
as far as each remaining day of every 32-day window that contains today keeps at least 0.129 USD, which is
(4.50 − 0.50) / 31. With the filter used up every day, one day in 32 costs 0.50 USD and the others 0.129 USD, 0.14 USD
on average. Quiet days leave room for one day of up to 0.50 USD. The limit is computed from the spend rows at each
reservation (`dayAllowance`), so a restart changes nothing. At about 1,220 input tokens a posting (a description of
4,300 characters, five postings in a request, four bytes a token) 0.129 USD pays for about 2,500 postings and 0.50 USD for about 9,800.
These are estimates, not measurements.

The monthly window rolls because TypeSafe's reset day and time zone are unknown.
A 31-day billing cycle that does not start at 00:00 UTC touches 32 UTC days, so
any provider billing cycle of 31 days or less stays within the limit. The runner
refuses to start with a monthly limit above 5 USD minus the largest single bill:
TypeSafe's 65,536-token context at 42 nanodollars, 2,752,512 nanodollars, so the
highest accepted limit is 4,997,247,488. One request admitted just under the limit
can overrun it by at most that before the halt stops JEV. It also refuses
a per-visitor or per-account limit above the daily one, and any of the visitor limit, the account limit and 40 % of
the least a day may cost (0.129 USD) below the largest batch reservation, 2,395,008 nanodollars.

Readers share the rolling month and the day's limit by their access: those without full access use at most 40 %, they
and readers in a free week together at most 70 %, and paid readers whatever is left. Each share is paced by its own part of
the month in the same way, so readers who use it up every day also find checks the next day. [Model tasks](models.md#spend-limits)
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
   rest. A 4xx other than 408, a 503 and a 529 settle at zero. TypeSafe's
   [error reference](https://docs.typesafe.ai/api/errors) says nothing about billing; we read these
   statuses as requests turned away before the model ran. Any other 5xx, a 408, a
   timeout, lost connection, abort or invalid reply settles at the full reservation,
   because the model may have worked.
3. **Halt.** Some events record a durable halt in `justup_model_spend_halts`, with
   the first reason kept:
   - `usage_overrun`: reported usage above the reservation, which is settled as
     reported;
   - `provider_auth`: a 401 or 403 reply, so a rejected key is not retried;
   - `restored_database`: restore preparation (below).

   JEV then stays unavailable until an operator has compared the provider console
   with the ledger and cleared the halt with
   [`clear-halt`](../deploy/host/README.md#justup-deploy).

Visitor and account rows are deleted with the owner; app rows have no identity
and stay, so deleting an account does not return spend. Today's `mailbox` row
(a day-salted keyed hash of `mailboxOf(email)`) also survives deletion until
`00:00 UTC` so deleting and re-registering on the same UTC day does not reset
the reader's daily part, and cleanup deletes it as soon as the UTC day ends.
Other rows older than 40 days
are pruned, which never drops a row the 32-day window counts. A reservation left
by a crash stays outstanding until pruned, which only ever overstates spend.
Restoring an older database rolls the ledger back to that backup's spend, so
`node server/main.mjs --prepare-restored-db` records a `restored_database` halt
for every paid provider; clear it only after comparing the provider's usage with
the ledger.

When a halt is recorded or JEV is not configured, the runner's heartbeat
reports `aiMatching:false` and searches pause with `ai.status:"dependency_unavailable"`
(a search whose own check was stopped by a limit keeps that reason instead — a daily limit for that UTC day, a monthly
limit past midnight). When a budget is spent, `available()` stays true so the check is queued and refused by `reserve`
with its exact scope at no cost, and retries after a minute. `ai.status` names the
limit, and the browser words it, with "Check again" unless it is a limit of the month. The text stays while the search
retries, and a text that names a time goes when that time comes. After a failed batch the search pauses for ten seconds.
While the provider is overloaded or unreachable (408, 429, 5xx, timeout, lost connection) the pause doubles with each such
failure in a row over all searches, up to two minutes, until a batch succeeds, and no search asks the provider before it
ends. `ai.status` by limit:

| `ai.status` | Limit | Text |
|---|---|---|
| `own_checks_used` | The owner's own part of the day | You have reached today’s limit for AI filter checks. Checks are back at 01:00. |
| `free_checks_used` | The share of the day for readers without paid access | Today’s free AI filter checks are used up. They are back at 01:00. |
| `free_checks_used_month` | The share of the rolling month for readers without paid access | Free AI filter checks have reached their limit for the last 32 days. Try again later. |
| `visitor_checks_used` | The visitors' share of the day before Plus is on sale | The AI filter has reached today’s limit for searches without an account. It is back at 01:00. |
| `visitor_checks_used_month` | The visitors' share of the rolling month before Plus is on sale | The AI filter has reached its 32-day limit for searches without an account. Try again later. |
| `budget_exhausted` | The whole day | The AI filter has reached today’s limit. It is back at 01:00. |
| `budget_exhausted_month` | The rolling month | The AI filter has reached its limit for the last 32 days. Try again in a few days. |
| `dependency_unavailable` | An unavailable provider | Search paused. There may be more matches. |

A limit of the month is named only when the next UTC day has no room in it either, which takes limits that were
lowered. A month that is full today and has room tomorrow, as on an ordinary day in full use, reads as a limit of the day.

The time is 00:00 UTC in the reader's local time, 01:00 in a Swiss winter. Searches without an AI requirement are unaffected.

## Provider data and request limits

Requests go only to `https://api.typesafe.ai/v1/systemone`, with redirects denied.
They contain the residual condition and the fixed judging rules once, in the
shared `state`, plus one question per selected public posting with its title,
company name and complete normalized body text. Owner, search and source job IDs,
email addresses, source URLs and private task metadata are omitted. Response parsing
requires the pinned model, exactly the requested opaque keys, complete three-way
probability distributions, valid confidence and bounded integer usage. Replies
are limited to 64 KiB and timeouts cover body reads. No heuristic classifier is
used when JEV is unavailable.

The transport pins `jev-1.14.0` and leaves long context disabled. Recheck the current TypeSafe [model limits](https://docs.typesafe.ai/models), [Choice behavior](https://docs.typesafe.ai/primitives/choice), [API envelope](https://docs.typesafe.ai/api/system-one) and [request rules](https://docs.typesafe.ai/api/errors) before benchmarking. Confirm organization limits and actual account pricing privately; public documentation does not approve spending.

The local planner is stricter: at most 9 candidates (`JEV_MAX_CANDIDATES`), 28,000 UTF-8 request bytes,
14,000 bytes for one question with shared state and a reservation of twice the
request bytes plus 1,024 input tokens. This is a conservative estimate, not an
official tokenizer or measured usage. It stays below the documented default
context limits under the estimator; the real benchmark must validate its margin.
The runner reads descriptions in feed order, six at a time, until they fill one
request ([descriptions](job-data.md#descriptions)). A description that cannot be
read, is under 200 characters or does not fit one question resolves to insufficient
evidence. A posting whose description was not asked for, because the host's rate or
the time for reads was used up, stays undecided, and the search pauses until the
host can be asked again. No provider call starts in the last 15 seconds of a task.
Evidence is never cut down silently to fit.
An answer needs at least 0.8 selected-option probability and 0.7 confidence for
accept/reject; otherwise it becomes insufficient evidence. The
thresholds are part of the classifier version.

## Reading, checking and retention

**Reading.** A page holds the accepted postings after its position in feed order
(newest first, then ID), whatever is undecided above or between them. A posting is
undecided until a verdict exists for its current evidence, and an undecided one is
never shown. Known matches are served during a pause or an outage too.

| `continuation.state` | When |
|---|---|
| `open` | More accepted postings follow this page |
| `pending`, `paused` | None follow, but some posting is undecided, above or below the position |
| `exhausted` | Nothing is undecided and no accepted posting follows |

`ai.newerUnchecked` is true when an undecided posting lies above the last row of the
page, or above the position of an empty page. The browser then says that these are
the matches so far and that newer positions are still being checked or, when a spend
limit paused checking, appends that limit's text (never naming "tomorrow" for a
monthly limit). On a list longer than a live
snapshot the browser keeps this line until checking ends or a page reaches its last row. "No matches" appears only
with `exhausted`, when everything in the window was checked.

While anything is undecided, `ai.status` is `matching` when a check is queued, running
or due, `waiting` when enough rows are checked ahead or nobody has read the search for
10 seconds, or the reason of a pause. The page says that newer positions are still being
checked only with `matching`, and otherwise that they are not all checked yet.
The reason stays until a check succeeds, also while the retry waits or runs: then the
state is `pending` with that status, so the text does not change with every retry.
With nothing left to check it is `insufficient_evidence` when any candidate lacks
evidence, otherwise `complete`. The notice holds no count, job identifier or
hidden-cohort evidence.

The hidden count covers all known matches of the newest two days for a reader
without full access. It is `exact` only with nothing undecided and nothing lacking
evidence, and otherwise a `lower_bound`, shown as "at least". Before the first
verdict it is `pending`.

**Checking.** One task makes one request, with at most `JEV_MAX_CANDIDATES` of the
newest undecided postings; byte and token planning can reduce the count. Every
filter of the search applies first, so a posting outside them is never sent. A task
stops looking once `lookahead` accepted rows (`config.matching.lookahead`, 12 to 48,
default 12: one page) lie below the lowest row the reader has fetched. New postings
therefore come first and a sweep restarts nothing. Work for the hidden count waits
until the visible part has no undecided posting, and has no look-ahead.

Checks run only while a page or count was read in the last 10 seconds. A live
snapshot counts as a read once after each sweep, so an open tab gets new postings
checked and a closed one stops spending. One row per search and cohort in
`justup_match_work` holds the reading position, the current task and a pause; it
is reset by a new revision. A full task queue, a used-up limit and an outage pause
the search and are tried again. A read never waits for the write lock of a sweep: it
answers, and a later read records its mark and queues the check.

**Verdicts.** `justup_match_conditions` gives each condition a number. Its key is a
hash of the canonical text and the classifier version, without an owner, so everyone
whose search has the same condition shares the verdicts and no posting is paid for
twice. `justup_match_decisions` holds one decision per condition and posting in feed
order, with a hash that identifies the posting's ID, title and company name. A new
title makes a posting undecided again; a change of the description alone is not seen
until the verdict expires. A withdrawn posting that returns has its verdict at once.

The service remembers in memory, per search, how far down everything is decided, so a
page does not pass the same rejected postings again. It forgets this once a sweep
has written postings, even if that sweep never ends, when the first verdict in that
stretch expires, and when a verdict of the condition is deleted before its expiry. The last is counted in `justup_match_conditions.removals`, so
the API and the runner both notice.

Every paid answer is kept. The verdict is stored for the evidence that was sent
while the search is still linked to the condition (`justup_match_links`) and its
owner may still be processed, even if a sweep, an edited search or a lost lease
came during the call. Only completing the task needs the lease. A posting too
large for a request is stored as `insufficient_evidence` without one.

Verdicts, links and work rows last at most 14 days, links and work rows from
their last use. A verdict for a posting whose description was unavailable or missing
lasts one hour. At most 131,072 verdicts are kept; those closest to their expiry go
first. Verdicts of a condition no search links are deleted. Requests, links, work and
spend rows are private. The provider's actual retention terms and account settings
remain a release inventory requirement: this implementation does not claim zero
retention. See TypeSafe's [legal reference](https://docs.typesafe.ai/legal).

## Verification and remaining release work

Run Node.js 24.24.0:

```sh
npm run test:node -- server/spend-ledger.test.mjs server/jev.test.mjs server/matching.test.mjs
```

The focused suite uses fixed clocks, SQLite and the fake JEV client or fake
network responses. It proves primary candidate narrowing, uncertainty, provider
outages, strict reply parsing, reservation before the request, settlement to
actual usage and at the full reservation, retries, usage-overrun halts, the
rolling 32-day, daily, visitor and account limits at UTC boundaries, a billing
cycle starting at 08:00 UTC, a clock stepping back, the startup refusal one
full-context bill below 5 USD, the restore and
rejected-key halts, fake and live verdicts kept apart, known matches above, between and below unchecked postings, also with 4,000 of them,
look-ahead and the watch rule, one request per task, access-bound positions, verdicts shared across owners,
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
