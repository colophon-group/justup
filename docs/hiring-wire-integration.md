---
summary: Compose published Hiring Wire reads and bounded weekly work in the existing API and queue.
read_when: Reviewing Wire configuration, weekly scheduling, claim order or release evidence.
---

# Hiring Wire integration

`server/hiring-wire-integration.mjs` owns fixed composition for the existing API
and runner. It starts no listener, process, timer or external request. The API
uses `createHiringWireApi({db,now})`, which exposes only published GET reads and
published-edition availability. It receives no task queue, source directory,
model client or private runner configuration.

The queue awaits `createHiringWireRunner({db,tasks,now,hiringWire,sourceCoverage,
client})`, where `client` is the runner's model client ([model tasks](models.md))
or null. Its `runTask` handles the private `hiring_wire` kind; its `beforeClaim`
is the existing runner's maintenance hook. The fixed source reader and editorial
are imported only inside queue composition. The `factories.source` argument is an
isolated-test seam; protected operator JSON cannot select factories, modules,
commands, models, provider paths or schemas.

## Protected configuration

Wire defaults to disabled. The optional queue `hiringWire` configuration is
absent, `{enabled:false}` or `{enabled:true}`; any other key is rejected. An
enabled Wire without a model client (no `gemini` runner configuration) keeps
editions unpublished as `dependency_unavailable`.

The optional queue-only `sourceCoverage` is exactly
`{directory,sourceVersion}`. The version explicitly selects `jobseek-coverage-v1`
or `jobseek-coverage-v2`; the returned snapshot must match that selection. The
[source consumer contract](source-coverage.md) defines schemas, immutable v1
compatibility and approved public links. The directory is an absolute,
normalized protected source-input path, separate from writable shared state.
The fixed reader chooses the UTC period's artifact name. No request or editorial
tool chooses an artifact path. Read the source reader's contract before preparing
an export. Configuration does not provision this directory or prove historical
coverage. Omitted source input leaves publication unavailable and makes no model
call. No actual producer or complete 14-day history is assumed by this integration.

## Weekly admission and failures

Before claiming work, the runner computes the most recent Monday at 00:00 UTC.
Within the consumer's fixed two-day publication window it records one durable
schedule row and checks for the protected period file at most every 15 minutes.
A missing, unsafe or unreadable file spends no task attempt and holds no lease. This
leaves time for the producer's 24-hour export window and transfer. Once the
file appears, the runner enqueues the period through `enqueuePeriod`. The task
still reads, hashes and validates the artifact under its normal lease before
asking for editorial work. Retries use the frozen snapshot after it has been
recorded, including after inbox retirement. The system
owner is `__hiring_wire__`; ordinary owners cannot enqueue this kind, and its
task cannot produce a public task envelope. There is no public generation route.

The schedule persists across restarts and retains 52 weeks of small metadata.
Task insertion and its schedule reference commit together. An older pending
task left without a reference is still recovered by its idempotent period key.
Polls do not create new
tasks. A failed attempt, whatever its cause, is repeated on the frozen facts after 15 minutes and then two hours,
with at most three scheduled attempts in the week. Queue-capacity admission
uses the same bounded backoff. A task refused because a daily AI budget is
spent does not count as an attempt; the next one starts at 00:00 UTC, with the new day's budget. A cancelled task is not repeated. When every attempt fails, the previous edition
stays published ([public reads](hiring-wire.md#public-reads-persistence-and-retention)).

The Wire runs in the runner's background place, beside reader and billing work,
and has its own turn there next to company research (see `server/README.md`), so
searches never starve it. If company research waits in the background place
while Wire runs, the runner checks within at most 250 milliseconds, aborts the
editorial signal and awaits the handler's cancellation cleanup before performing
a lease-token compare-and-set pause; a started company lookup finishes without
preemption. The same Wire task and frozen period resume after a ten-minute pause
so repeated interruptions do not each start a paid call, and a pause is not an
attempt. A stopping runner lets a running Wire task finish for 30 seconds before
aborting it. Publication checks the abort signal and live lease before committing,
so an aborted or preempted attempt publishes nothing, and only claims that end
in a failure count toward its bound. An edition is limited to
[five editorial calls](hiring-wire.md#the-editorial-call) in all.

An aborted editorial request settles its spend reservation before the handler
returns, and the background place starts nothing else before it has. A runner that dies mid-edition
leaves an expired lease, and one that is stopped releases the task; either way it
returns to the queue like any other task, within the same attempt bound. A code change does not activate the
scheduler; reviewed configuration and release evidence are required.

## Verification and release boundary

The integration suite uses real SQLite with a deterministic synthetic source and
the real editorial and model client over the fake Gemini API. It verifies
enabled weekly publication, restart and crash-gap idempotence, default disabled
behavior, zero editorial calls without source or model client, bounded retries,
rejected facts and editorial answers, private configuration separation,
expiry/archive behavior and recovery of a dead runner's task.
Tasks and runner suites independently verify owner isolation, claim order,
one lease per place and cancellation.

These tests do not establish a live historical producer, complete source history,
model selection quality or a deployed candidate. Those remain separate release
evidence. The default configuration performs no model call or scheduler work.
Activation requires the separately reviewed source, host and policy evidence.
