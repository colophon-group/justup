---
summary: The weekly Hiring Wire edition: computed facts and metrics, the editorial model call, publication and public reads.
read_when: Integrating the weekly source, editorial execution, public API or scheduler.
---

# Hiring Wire

Hiring Wire is a first-release feature. `server/hiring-wire.mjs` provides the complete consumer and publication transaction. It never manufactures an edition when source history or the model client is unavailable. This module ships no published fixture. A deployment still needs a real, verified source.

## Choose the right guide

| Task | Guide |
| --- | --- |
| Validate source history, compute facts or publish a public edition | This guide and [source coverage](source-coverage.md) |
| Configure the existing API, queue and weekly schedule | [Hiring Wire integration](hiring-wire-integration.md) |
| Choose the model, its price and spend limits | [Model tasks](models.md) |

`periodEnd` is Monday at 00:00 UTC. The current half-open week is `[periodEnd - 7 days, periodEnd)`; the preceding week is `[periodEnd - 14 days, periodEnd - 7 days)`. A task can publish within 48 hours after its period ends. The trusted configuration can set `publicationLagMs` between one and seven days and `retainedEditions` between eight and 52; defaults are 48 hours and 52 editions. A retry cannot silently switch snapshots, facts or previous editions. A newer published edition prevents an older pending period from publishing out of order.

The integration uses the fixed 48-hour window and 52-edition defaults. [Hiring Wire integration](hiring-wire-integration.md) owns queue-only configuration, priority and restart. Ordinary stored-feed and account access stay independent of Wire. Wire is disabled by default; enabling it does not establish authoritative historical coverage.

## Authoritative source contract

The injected adapter is `{authoritative:true, version, readSnapshot({periodEnd,signal})}`. `version` must exactly match the returned `sourceVersion`. It is a reviewed producer binding, not a boolean accepted from a browser or editorial model. The return value has exactly these keys:

```text
{
  schemaVersion: 1,
  sourceVersion: <bounded version token>,
  snapshotId: <bounded immutable token>,
  asOf: <periodEnd>,
  generatedAt: <canonical UTC ISO timestamp>,
  companies: [{id, name, url}],
  scopes: [{id, companyId, revision, trackedSince, lastVerifiedAt,
            coverage: [{start, end, state: "complete" | "interrupted" | "unknown"}]}],
  postings: [{id, scopeId, firstObserved}]
}
```

The service leaves out companies that were [removed on request](job-data.md#removal-on-request), with their scopes and postings, before it compiles the snapshot and again before it publishes.

All objects reject unknown keys. Timestamps use UTC with three fractional digits. Company links are canonical public HTTPS homepages without credentials, ports, queries or fragments. The producer owns official identity verification and must not use model-proposed company links as evidence. Company IDs are catalogue identities; posting and scope identities stay internal. The projection has no posting text, crawler configuration, account data or queries. It covers every distinct newly observed posting in the interval, including postings that later closed. Filtering to currently active listings would produce false counts and is forbidden.

The explicit `jobseek-coverage-v2` source uses `schemaVersion:2` and adds required
`publicLink:null|{url,status:"approved",provenance,approvedAt}` to each scope.
The [source consumer guide](source-coverage.md) defines the exact approval and
URL checks. V1 snapshots and generic schema-1 injected adapter versions remain
valid. Link metadata does not change facts, comparisons or hashes
of existing snapshots.

Each opaque scope identifies the same career-page scope and revision for both weeks. A scope change resets `trackedSince`; history from a different revision cannot establish continuity. Scope tracking and verification metadata may reach the snapshot's `generatedAt`, including a reset after the period end. Such a reset suppresses that scope instead of invalidating the snapshot. Non-null verification cannot precede its current tracking start. The producer must derive complete intervals from its durable observation/ingestion ledger, including missed refreshes, failures and freshness policy. A successful latest refresh cannot retrospectively mark an earlier unknown interval complete. For a comparable scope, intervals must tile exactly the full fourteen days in order without gaps or overlaps, `trackedSince` must precede the comparison window and `lastVerifiedAt` must reach the period end. A source capture must be generated after the period end, within the following 24 hours, and at most 24 hours old when first accepted.

New, stale, interrupted, unknown and sparse scopes are suppressed independently. The compiler counts distinct posting identities across only the remaining comparable scopes for each company. Duplicate observations do not add activity; contradictory identity/company/first-observed data reject the entire projection. A zero preceding baseline produces `percentageChange:null` and explicit before/after counts. These measure listing activity, never hires, headcount or a business cause.

The consumer accepts at most 500 companies, 2,000 scopes, 128 coverage intervals per scope and 100,000 posting observations. The parser ceiling is 16 MiB, while persisted evidence is capped at 4 MiB; an oversized edition fails closed. The producer must use an approved bounded scope set rather than silently truncate observations. Facts are compiled for all eligible companies.

The existing imported jobs snapshot is insufficient for this interface. `server/store.mjs` imports recent active listings, while Jobseek's `apps/crawler/src/exporter.py` projects `first_seen_at`, `last_seen_at` and current activity without a fourteen-day scope-coverage ledger. `apps/crawler/src/queries/monitor.py` updates latest success/failure state. Those current-state fields cannot prove uninterrupted history or recover closed first observations omitted from the public snapshot. A producer with durable interval evidence is a required integration gate; no backfill may infer that evidence from listing presence or absence.

## Facts, metrics and candidates

`compileWireSnapshot` turns the snapshot into one fact per company: `daily`, the distinct newly observed listings on
each UTC day of the current week, oldest first; `current`, their sum; `previous`, the preceding week's count; and
`change` and `percentageChange`. The daily and weekly figures come from the same observations.

Each fact lists the metrics that are true for it (`WIRE_METRICS`):

| Metric | True when |
| --- | --- |
| `increase`, `decrease` | The current week is above or below a preceding week with listings, by a change that does not round to 0% |
| `steady` | The change from a preceding week with listings rounds to 0% |
| `new_activity` | The preceding week had no listings |
| `most_listings` | Every other company certainly has fewer this week |
| `one_day` | One day brought more than half of at least four listings |
| `every_day` | Every day of the week had a listing |

`most_listings` compares against every company in the snapshot, suppressed scopes included. A tie withholds it, and so
does any other company with a scope that has a gap in the current week, because its count is unknown.

`wireCandidates` offers the editorial at most 64 companies: the 48 largest changes and the 16 busiest companies.

## The editorial call

`createHiringWireEditorial({client})` makes one call through the model client's `hiring_wire` workload. The model
reads the week, the metric definitions and the candidates: fact ID, metrics, counts and `featuredRecently`, which is
true when one of the last two editions had the company. It receives no company name, identity or link, and no posting
or account data, so a company's name cannot steer the text. It answers `{items:[{factId,metric,headlines}]}`: one to
six distinct companies, for each one of its own metrics, and a phrase in every interface language.

`validateWireSelection` rejects the whole answer for an unknown or repeated candidate, a metric that is not true for
it, or any other field, so a model never supplies a figure or a link: `renderWireItems` takes every number from the
facts. An item with a missing or rejected phrase is left out. The answer stands while at least three items remain, or
all of a smaller selection. A phrase must pass two checks in its language:

- **No figure** (`shared/hiring-wire-phrase.mjs`, which the browser decoder applies too): 1 to 80 characters, only
  Latin letters, spaces, apostrophes, commas and hyphens, and no number, ordinal, multiple, fraction or percentage in
  words. Articles that also mean "one" are allowed.
- **No claim the figures contradict** (`server/hiring-wire-claims.mjs`): no hires, staff, layoffs, company growth,
  records or comparison with what is usual ("than ever", "than usual", "as always"); no time relative to the reader
  ("this week", a weekday), because an edition can stay up for a second week;
  words for up, down and steady only when the strip shows that direction; and "the most", "every day", "a single day"
  and "after a quiet week" only for companies with that metric. "Again" and "back" are refused, because the company may
  never have listed before. A phrase must also make the claim of its own metric,
  such as a word for up under `increase`, so wording the lists do not know is left out, good phrases included.

The checks are word lists. They catch known wording and cannot prove a phrase true; the
[live evaluation](../server/evals/README.md) prints the phrases for a reader to judge.

The execution receipt stored with the edition holds `executionId`, `model`, `promptVersion` (a hash of the
instructions, the schema and the metric definitions) and `elapsedMs`. The adapter rejects a reply from a model it
did not ask for, and the editorial and the service each reject a receipt that does not name the configured Wire
model. A daily spend limit is `model_budget_exhausted`; a provider failure, any other spend refusal or a halt is `dependency_unavailable`, a timeout is `task_timeout`, and a
rejected answer is `invalid_output`. An aborted request settles before the runner releases its background place.

An edition makes at most five editorial calls over all its tasks, retries and preemptions; the call is counted before
it is sent. After the fifth, further attempts end as `dependency_unavailable` without a call. An accepted answer is
stored with the pending edition before publication, and a later attempt publishes it without another call, as long as
the current checks, model and instructions still accept it.

## Public reads, persistence and retention

`GET /api/v1/hiring-wire` returns `{state:"published"|"unavailable",edition:null|edition}` with the latest published
edition. An edition stays current until the next one is published, at most until `expiresAt`, 14 days after its
period ends: a week without a new edition keeps the previous one, and after a second such week the current read and
capability become unavailable. `GET /api/v1/hiring-wire/editions/YYYY-MM-DD` uses the same envelope and returns a
retained edition as historical content even after expiry. The public edition has `id`, `title`,
`period:{start,end,previousStart}`, `snapshotAt`, `publishedAt`, `expiresAt`, `methodology`, and one to six `items`:

```text
{company:{id,name,url},
 headlines:{en,de,fr,it,es},
 activity:{current,previous,change,percentageChange,daily:[d1,d2,d3,d4,d5,d6,d7]},
 scope:"Comparable career pages"}
```

Company names are at most 200 characters and company URLs at most 2,048. The browser hides an edition at its
expiry, and when the page becomes visible again more than a week after the edition's period it reads the next one. There is no generation, draft, raw fact or execution HTTP endpoint. Internal task output contains only `{editionId}` and is not exposed through account task polling.

The service creates two strict SQLite tables, `hiring_wire_editions` and `hiring_wire_executions`. An edition stores its period, immutable as-of projection/hash, compiler version/facts/suppression evidence, prior-edition continuity, selection with its metrics, execution receipt, number of editorial calls and publication outcome. Database triggers reject updates to a frozen snapshot and to a published edition. Publication and task completion share one transaction; an expired/cancelled lease cannot publish. A partial editorial or publication failure leaves the frozen evidence available for an explicit same-period retry.

The newest 52 published editions and their immutable evidence remain by default. Older complete editions are removed only by retention after a new publication; the configured minimum is eight. Pending rows and execution attempts expire after 30 days, and attempts are additionally capped at 256. Public content is at most 16 KiB per edition. Wire stores no account-owned state, so account deletion neither deletes public news nor leaves private account references in it.

Rollback stops new enqueueing/dispatch while retaining already published reads. The additive tables require no existing row rewrite. Removing a provider or history binding closes generation without creating replacement facts. Operations must preserve the same database/artifact identity and the shared runner resource boundary.

## The strip

`web/src/features/news/HiringWire.tsx` shows the seven days of the figures at the start of the strip (`19–25 oct.`), beside
the moving tape, so an edition that stays up for a second week does not claim to describe the current one. A week that
crosses into a new year names no year either (`28 déc. – 3 janv.`). It renders each item as the company name, the phrase in the
interface language, a seven-point sparkline of `daily`, and a chip with the direction and the change in
whole percent (`↑ +35%`, `↓ −25%`, `→ 0%`), worked out from `current` and `previous`. A zero previous week
shows the two counts (`0 → 3`). The chip's accessible label gives the edition's dates, with the month written out, and both counts. The strip, and the band it stands in, exist only
while a current edition decodes. The server's HTML holds neither, because it does not know whether there is an edition;
the browser adds the band when the edition arrives and removes it when it expires. The content below then moves by the
band's height once; for a reader who has scrolled, a browser with scroll anchoring corrects for it. The edition stays up while the session changes.

The decoder (`web/src/api/decode.ts`) requires every field, five phrases and daily counts that add up to `current`.

## Verification

Run `npm run test:node -- server/hiring-wire*.test.mjs`, then the existing recursive server suite. The Wire owner maintains deterministic fact, protocol, SQLite/runner, publication and CLI contracts in the server CI lane; the focused budget is under two seconds, without network or provider calls. `server/hiring-wire-evals-v1.json` versions reviewed and held-out cases with exact factual acceptance 100%, unsafe acceptance 0%, deterministic evaluation under one second and zero provider calls. The choice of companies, the phrases and the latency are measured by the [live evaluation](../server/evals/README.md#run-a-live-evaluation).
