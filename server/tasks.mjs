// Durable task queue, owner isolation and compare-and-set leases. This module
// stores bounded private data; HTTP exposes only a feature-specific projection.
import { randomUUID } from 'node:crypto';
import { accessTier } from './entitlements.mjs';
import { boundedJson, problem, transaction, DAY_MS } from './store.mjs';

// Failures with their own user-visible text; every other failure says the task could not finish.
export const TASK_ERROR_MESSAGES = Object.freeze({
  processing_unavailable: 'This is unavailable right now. Try again later.',
  // The browser replaces "00:00 UTC" with the reader's local time.
  model_budget_exhausted: 'Search is paused: Justup has reached today’s limit for reading new searches. New searches are back at 00:00 UTC. Your saved searches and their results still work.',
  model_budget_exhausted_month: 'Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work.',
  free_searches_used: 'Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work.',
  free_searches_used_month: 'Free searches have reached their limit for the last 32 days. Try again later. Your saved searches and their results still work.',
  visitor_searches_used: 'Today’s limit for new searches without an account has been reached. New searches are back at 00:00 UTC. Your saved searches and their results still work.',
  visitor_searches_used_month: 'New searches without an account have reached their limit for the last 32 days. Try again later. Your saved searches and their results still work.',
  search_limit: 'You have reached today’s limit for new searches. New searches are back at 00:00 UTC. Your saved searches and their results still work.',
  task_limit: 'The task limit has been reached.',
  queue_busy: 'Many searches are waiting. Try again in a minute.',
  company_queue_busy: 'Many company requests are waiting. Try again in a minute.',
  billing_queue_busy: 'Many billing requests are waiting. Try again in a minute.',
  company_research_limit: 'Company research has reached its spending limit.',
});
// Every code a task may show or record as its failure. Billing adds its own (server/stripe-billing.mjs).
export const TASK_ERROR_CODES = new Set(['task_failed', 'task_interrupted', 'dependency_unavailable', 'provider_unavailable', 'task_timeout', 'rate_limit', 'invalid_output', 'revision_conflict', 'preview_conflict', ...Object.keys(TASK_ERROR_MESSAGES)]);
// A full lane refuses with the code of the work asked for. The refusal's sentence
// has no wait in it: the client adds the wait from Retry-After.
export const QUEUE_BUSY_MESSAGES = Object.freeze({
  queue_busy: 'Many searches are waiting.',
  company_queue_busy: 'Many company requests are waiting.',
  billing_queue_busy: 'Many billing requests are waiting.',
});
const busyCode = (kind) => kind === 'company_resolution' ? 'company_queue_busy' : kind.startsWith('billing_') ? 'billing_queue_busy' : 'queue_busy';
const RETRYABLE_TASK_ERRORS = new Set(['task_interrupted', 'dependency_unavailable', 'provider_unavailable', 'task_timeout', 'rate_limit', ...Object.keys(QUEUE_BUSY_MESSAGES)]);
const TERMINAL = new Set(['succeeded', 'warning', 'failed', 'cancelled']);
const KIND = /^[a-z][a-z0-9_.-]{0,63}$/;
const WIRE_KIND = 'hiring_wire', WIRE_OWNER = '__hiring_wire__';
// The runner works three tasks side by side, one in each place: the background
// place runs company research and the Wire, the billing place every `billing_*` kind, which only call Stripe,
// and the reader place every other kind. So neither a lookup nor a search holds up a payment or a termination.
// Only Hiring Wire yields once started; a started company lookup runs to completion.
const BACKGROUND_KINDS = Object.freeze(['company_resolution', WIRE_KIND]);
export const PREEMPTABLE_KINDS = Object.freeze([WIRE_KIND]);
const RANK = "CASE kind WHEN 'company_resolution' THEN 1 WHEN 'hiring_wire' THEN 2 ELSE 0 END";
// A preempted edition waits this long, so interruptions in quick succession do not each start a paid model call.
export const WIRE_PAUSE_MS = 10 * 60_000;
export const PLACES = Object.freeze(['reader', 'background', 'billing']);
export const placeOf = (kind) => kind.startsWith('billing_') ? 'billing' : BACKGROUND_KINDS.includes(kind) ? 'background' : 'reader';
const BACKGROUND_SQL = `kind IN ('company_resolution','${WIRE_KIND}')`;
// Billing receipts are evidence until billing absorbs them, so an owner's receipt
// limit never removes them; the 30-day sweep still does, except for termination.
const EVIDENCE = "kind LIKE 'billing\\_%' ESCAPE '\\'";
const PLACE_SQL = { reader: `NOT ${BACKGROUND_SQL} AND NOT ${EVIDENCE}`, background: BACKGROUND_SQL, billing: EVIDENCE };
const CLEANUP_KIND = 'billing_terminate';
const ACTIVE = "status IN ('pending','running')";
// Active places are split into lanes, so no kind of work takes another's places:
// system work (account termination, the Hiring Wire, scheduled billing checks;
// SYSTEM_KEPT places only for termination and the Wire),
// billing work readers ask for (checkout, portal, reconciliation), reader
// background work (company research, AI filter batches; backgroundPaid more places
// in that lane only paid access uses), and other reader work by access: paid,
// free week, everyone else.
export const DEFAULT_LANES = Object.freeze({ system: 8, billing: 4, background: 24, backgroundPaid: 8, paid: 16, trial: 12, open: 24 });
const SYSTEM_KEPT = 2;
// Lanes split by network: one network holds at most a third of the places.
const NETWORK_LANES = new Set(['billing', 'background', 'trial', 'open']);
// Lanes where a network holding nothing displaces another network's waiting task.
const DISPLACING_LANES = new Set(['background', 'trial', 'open']);
const READER_BACKGROUND_KINDS = new Set(['company_resolution', 'ai_match']);
const KEPT_KINDS = new Set([CLEANUP_KIND, WIRE_KIND]);
// Each place claims in a fixed cycle of slots, skipping a slot with nothing
// waiting. In the reader place two of every three slots are paid reader work,
// and the third alternates between a paid reader's AI filter batch and the other
// lanes, so a paid search waits for at most one other task besides the running
// one, and neither batches nor other lanes wait behind a run of paid searches. In the background place
// four of five slots are a paid reader's company research. The other lanes take
// turns in TURNS order, oldest task first within a lane, skipping empty lanes;
// the Wire has its own turn. Each place keeps its position in the cycle and in
// TURNS in its own stored row. In the billing place two of every three slots are the billing lane (checkout,
// portal, a reader's check), which a reader waits for, and the third is work no reader asked for (termination,
// scheduled checks).
const CYCLES = Object.freeze({
  reader: Object.freeze(['paid', 'paid', 'batch', 'paid', 'paid', 'other']),
  background: Object.freeze(['paid', 'paid', 'paid', 'paid', 'other']),
  billing: Object.freeze(['asked', 'asked', 'system']),
});
const SLOT_SQL = {
  reader: { paid: "lane='paid'", batch: "lane='background' AND access='paid'" },
  background: { paid: "lane='background' AND access='paid'" },
  billing: { system: "lane='system'", asked: "lane='billing'" },
};
// In the reader place the system turn serves work no reader asked for outside billing and the Wire; no
// feature queues such work today.
const TURNS = Object.freeze(['system', 'trial', 'open', 'background', 'wire']);
const TURN_FILTER = { system: "lane='system' AND kind<>'hiring_wire'", background: "lane='background' AND access IS NOT 'paid'", wire: "kind='hiring_wire'" };
const ownLimit = () => Object.assign(problem('task_limit', 429, 'The task limit has been reached.'), { retryAfter: 60 });
const queueBusy = (kind) => { const code = busyCode(kind); return Object.assign(problem(code, 429, QUEUE_BUSY_MESSAGES[code]), { retryAfter: 60 }); };
function checkedNetworkKey(key) {
  if (key == null) return 'unknown';
  if (typeof key !== 'string' || !key || key.length > 128) throw problem('invalid_input');
  return key;
}
// The admission of work a signed-in reader or visitor asked for in a request.
export function readerAdmission(ctx) {
  return { networkKey: ctx.networkKey ?? null, access: accessTier(ctx.viewer?.access) };
}
export function createTasks({ db, now = Date.now, lanes = DEFAULT_LANES, maxReceiptsPerOwner = 64,
  maxCleanupReceipts = 16, maxPendingPerOwner = 4, maxAttempts = 3, retentionMs = 30 * DAY_MS } = {}) {
  const laneSizes = Object.keys(DEFAULT_LANES).map((lane) => lanes?.[lane]);
  if (!db || ![...laneSizes, maxReceiptsPerOwner, maxCleanupReceipts, maxPendingPerOwner, maxAttempts, retentionMs].every((n) => Number.isSafeInteger(n) && n > 0)
      || Object.keys(lanes).length !== laneSizes.length || laneSizes.reduce((a, b) => a + b, 0) > 96 || maxReceiptsPerOwner > 256
      || maxReceiptsPerOwner < maxPendingPerOwner || maxCleanupReceipts > 96 || retentionMs > 30 * DAY_MS)
    throw new TypeError('Invalid task configuration.');
  db.exec(`CREATE TABLE IF NOT EXISTS justup_tasks (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, kind TEXT NOT NULL, request_key TEXT NOT NULL,
    payload_json TEXT NOT NULL, output_json TEXT, status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','warning','failed','cancelled')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT, worker_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, error_code TEXT, lane TEXT NOT NULL, network_key TEXT,
    access TEXT, UNIQUE(owner_id,kind,request_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS justup_tasks_owner ON justup_tasks(owner_id);
  CREATE INDEX IF NOT EXISTS justup_tasks_queue ON justup_tasks(status,created_at);
  -- The 30-day cleanup finds finished records by status and age without walking them all.
  CREATE INDEX IF NOT EXISTS justup_tasks_age ON justup_tasks(status,updated_at);`);
  // Per place: the next slot of its cycle and the next other-lane turn. Kept
  // apart from task rows, which owners can delete.
  db.exec(`CREATE TABLE IF NOT EXISTS justup_task_turn (place TEXT PRIMARY KEY CHECK(place IN ('reader','background','billing')),
    slot INTEGER NOT NULL CHECK(slot >= 0), position INTEGER NOT NULL CHECK(position >= 0)) STRICT`);
  // Called in the same transaction as each terminal failure of their kind, with
  // {id, ownerId, kind, errorCode}, however the task failed: by its handler, by
  // the runner, or by recovery of an expired lease.
  const failureListeners = new Map();
  function onTerminalFailure(kind, listener) {
    if (!KIND.test(kind ?? '') || typeof listener !== 'function') throw new TypeError('Invalid task failure listener.');
    failureListeners.set(kind, [...(failureListeners.get(kind) ?? []), listener]);
  }
  function failed(rows) {
    for (const row of rows) for (const listener of failureListeners.get(row.kind) ?? []) {
      // A listener cannot stop the queue from recording the failure.
      try { listener({ id: row.id, ownerId: row.owner_id, kind: row.kind, errorCode: row.error_code }); } catch { /* ignored */ }
    }
  }
  function hydrate(row) {
    return row ? { id: row.id, ownerId: row.owner_id, kind: row.kind, requestKey: row.request_key,
      payload: JSON.parse(row.payload_json), output: row.output_json == null ? null : JSON.parse(row.output_json),
      status: row.status, createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
      leaseUntil: row.lease_until, leaseToken: row.lease_token, workerId: row.worker_id, attempts: row.attempts,
      errorCode: row.error_code } : null;
  }
  const byId = (id) => hydrate(db.prepare('SELECT * FROM justup_tasks WHERE id=?').get(id));
  function get(ownerId, id) {
    const task = byId(id);
    return task?.ownerId === ownerId ? task : null;
  }
  // admission is readerAdmission(ctx) for work a reader asked for, and absent for system work. `ownerLimit: false`
  // is for work Justup starts by itself: the tasks its owner has waiting do not hold it up.
  function enqueue({ ownerId, kind, requestKey, payload, admission = null, ownerLimit = true }) {
    if (typeof ownerId !== 'string' || !ownerId || ownerId.length > 128 || !KIND.test(kind ?? '')
        || typeof requestKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestKey)
        || (kind === WIRE_KIND) !== (ownerId === WIRE_OWNER)
        || admission !== null && (typeof admission !== 'object' || !['paid', 'trial', 'open'].includes(admission.access))) throw problem('invalid_input');
    const json = boundedJson(payload, 16_384);
    const lane = KEPT_KINDS.has(kind) || admission === null ? 'system' : kind.startsWith('billing_') ? 'billing'
      : READER_BACKGROUND_KINDS.has(kind) ? 'background' : admission.access;
    const network = NETWORK_LANES.has(lane) ? checkedNetworkKey(admission?.networkKey ?? null) : null, access = admission?.access ?? null;
    const work=() => {
      const existing = db.prepare('SELECT * FROM justup_tasks WHERE owner_id=? AND kind=? AND request_key=?').get(ownerId, kind, requestKey);
      if (existing) {
        if (existing.payload_json !== json) throw problem('idempotency_conflict', 409, 'This request key was already used.');
        return hydrate(existing);
      }
      cleanup();
      if (kind === CLEANUP_KIND) {
        // Account termination has a small bounded reserve. Its receipt can be released
        // only after billing has absorbed the outcome.
        if (db.prepare('SELECT count(*) AS n FROM justup_tasks WHERE kind=?').get(CLEANUP_KIND).n >= maxCleanupReceipts) throw ownLimit();
      } else {
        // Each owner keeps its newest receipts; making room never touches another owner.
        const stored = () => db.prepare('SELECT count(*) AS n FROM justup_tasks WHERE owner_id=? AND kind<>?').get(ownerId, CLEANUP_KIND).n;
        const excess = stored() - maxReceiptsPerOwner + 1;
        if (excess > 0) db.prepare(`DELETE FROM justup_tasks WHERE id IN (SELECT id FROM justup_tasks WHERE owner_id=? AND NOT ${ACTIVE} AND NOT ${EVIDENCE}
          ORDER BY updated_at,id LIMIT ?)`).run(ownerId, excess);
        if (stored() >= maxReceiptsPerOwner) throw ownLimit();
      }
      if (ownerLimit && db.prepare(`SELECT count(*) AS n FROM justup_tasks WHERE ${ACTIVE} AND owner_id=?`).get(ownerId).n >= maxPendingPerOwner) throw ownLimit();
      admit(kind, lane, network, access);
      const id = randomUUID(), at = now();
      db.prepare('INSERT INTO justup_tasks (id,owner_id,kind,request_key,payload_json,status,created_at,updated_at,lane,network_key,access) VALUES (?,?,?,?,?,\'pending\',?,?,?,?,?)')
        .run(id, ownerId, kind, requestKey, json, at, at, lane, network, access);
      return byId(id);
    };
    return db.isTransaction?work():transaction(db,work);
  }
  // Makes a place in the lane or refuses. In a lane split by network, one network
  // holds at most a third of the places; in the background lane that counts only
  // other access, and paid access there is bounded per owner instead.
  // In a displacing lane, a newcomer from a network holding none gets in when the
  // lane is full: the newest waiting task of the network holding the most, if it
  // holds at least two, fails with its busy code, so its reader sees why and can
  // retry. In the background lane only paid access uses the backgroundPaid places,
  // and its tasks there are never displaced by others.
  function admit(kind, lane, network, access) {
    const count = (where, ...values) => db.prepare(`SELECT count(*) AS n FROM justup_tasks WHERE ${ACTIVE} AND lane=? AND ${where}`).get(lane, ...values).n;
    const size = lanes[lane];
    if (!NETWORK_LANES.has(lane)) {
      const kept = lane === 'system' && !KEPT_KINDS.has(kind) ? Math.min(SYSTEM_KEPT, size - 1) : 0;
      if (count('1') >= size || (kept && count(`kind NOT IN ('${CLEANUP_KIND}','${WIRE_KIND}')`) >= size - kept)) throw queueBusy(kind);
      return;
    }
    const paid = access === 'paid', reserved = lane === 'background' ? lanes.backgroundPaid : 0;
    const held = reserved ? count("network_key=? AND access IS NOT 'paid'", network) : count('network_key=?', network);
    const paidHeld = reserved ? count("access='paid'") : 0;
    if (!(paid && reserved) && held >= Math.ceil(size / 3)) throw queueBusy(kind);
    const total = count('1');
    if (total < size + reserved && (paid || total - paidHeld + Math.max(0, paidHeld - reserved) < size)) return;
    if (!DISPLACING_LANES.has(lane) || (!(paid && reserved) && held > 0)) throw queueBusy(kind);
    const spared = paid || paidHeld > reserved ? '' : "AND t.access IS NOT 'paid'";
    const victim = db.prepare(`SELECT t.id, t.kind, (SELECT count(*) FROM justup_tasks u WHERE u.${ACTIVE} AND u.lane=t.lane AND u.network_key=t.network_key) AS held
      FROM justup_tasks t WHERE t.status='pending' AND t.lane=? AND t.network_key IS NOT ? ${spared} ORDER BY held DESC, t.created_at DESC, t.id DESC LIMIT 1`).get(lane, network);
    if (!victim || victim.held < 2) throw queueBusy(kind);
    db.prepare('UPDATE justup_tasks SET status=\'failed\',error_code=?,network_key=NULL,updated_at=? WHERE id=?').run(busyCode(victim.kind), now(), victim.id);
    failed([db.prepare('SELECT * FROM justup_tasks WHERE id=?').get(victim.id)]);
  }
  // Ends the lease of the running tasks that match. Each waits again, or fails when that was its last attempt.
  function interrupt(where, ...values) {
    const rows = db.prepare(`UPDATE justup_tasks SET status=CASE WHEN attempts>=? THEN 'failed' ELSE 'pending' END,
      error_code=CASE WHEN attempts>=? THEN 'task_interrupted' ELSE NULL END,network_key=CASE WHEN attempts>=? THEN NULL ELSE network_key END,updated_at=?,lease_until=NULL,lease_token=NULL,worker_id=NULL
      WHERE status='running' AND ${where} RETURNING *`).all(maxAttempts, maxAttempts, maxAttempts, now(), ...values);
    failed(rows.filter((row) => row.status === 'failed'));
    return rows;
  }
  function recoverWithinTransaction() { interrupt('lease_until<=?', now()); }
  function recover() { return transaction(db, recoverWithinTransaction); }
  // Gives back a task that its worker cannot finish, as if its lease had ended. Returns its status, or null without a live lease.
  function release(id, leaseToken) {
    return transaction(db, () => interrupt('id=? AND lease_token=? AND lease_until>?', id, leaseToken, now())[0]?.status ?? null);
  }
  // Claims the next task of a place, or null while that place already runs one.
  // Without a place, kinds that all belong to one place name it.
  function claim({ workerId, kinds = null, leaseMs = 60_000,
    place = kinds?.length && new Set(kinds.map(placeOf)).size === 1 ? placeOf(kinds[0]) : 'reader' } = {}) {
    if (typeof workerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(workerId) || !PLACES.includes(place)
        || !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000
        || (kinds != null && (!Array.isArray(kinds) || kinds.length > 32 || kinds.some((k) => !KIND.test(k))))) throw problem('invalid_input');
    return transaction(db, () => {
      recoverWithinTransaction();
      const within = PLACE_SQL[place];
      if (db.prepare(`SELECT 1 FROM justup_tasks WHERE status='running' AND ${within} LIMIT 1`).get()) return null;
      const filter = `AND ${within} ${kinds == null ? '' : kinds.length ? `AND kind IN (${kinds.map(() => '?').join(',')})` : 'AND 0'}`;
      const pausedSince = now() - WIRE_PAUSE_MS;
      const notPaused = `NOT (kind='${WIRE_KIND}' AND error_code IS 'task_preempted' AND updated_at>?)`;
      const oldest = (where, ...values) => db.prepare(`SELECT id FROM justup_tasks WHERE status='pending' AND ${notPaused} AND ${where} ${filter} ORDER BY created_at,id LIMIT 1`)
        .get(pausedSince, ...values, ...(kinds ?? []));
      const state = db.prepare('SELECT slot, position FROM justup_task_turn WHERE place=?').get(place) ?? { slot: 0, position: 0 };
      const cycle = CYCLES[place];
      let row = null, { slot, position } = state;
      for (let step = 0; step < cycle.length && !row; step++) {
        const kind = cycle[(state.slot + step) % cycle.length];
        if (kind === 'other') for (let turn = 0; turn < TURNS.length && !row; turn++) {
          const lane = TURNS[(state.position + turn) % TURNS.length];
          row = TURN_FILTER[lane] ? oldest(TURN_FILTER[lane]) : oldest('lane=?', lane);
          if (row) position = (state.position + turn + 1) % TURNS.length;
        }
        else row = oldest(SLOT_SQL[place][kind]);
        if (row) slot = (state.slot + step + 1) % cycle.length;
      }
      if (!row) return null;
      db.prepare('INSERT INTO justup_task_turn VALUES(?,?,?) ON CONFLICT(place) DO UPDATE SET slot=excluded.slot,position=excluded.position').run(place, slot, position);
      db.prepare("UPDATE justup_tasks SET status='running',worker_id=?,lease_token=?,lease_until=?,attempts=attempts+1,error_code=NULL,updated_at=? WHERE id=?")
        .run(workerId, randomUUID(), now() + leaseMs, now(), row.id);
      return byId(row.id);
    });
  }
  function heartbeat(id, leaseToken, leaseMs = 60_000) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000) throw problem('invalid_input');
    return db.prepare("UPDATE justup_tasks SET lease_until=?,updated_at=? WHERE id=? AND status='running' AND lease_token=? AND lease_until>?")
      .run(now() + leaseMs, now(), id, leaseToken, now()).changes === 1;
  }
  function complete(id, leaseToken, { status, output = null, errorCode = null }) {
    if (!TERMINAL.has(status) || status === 'cancelled' || (errorCode != null && !KIND.test(errorCode))) throw problem('invalid_input');
    const json = boundedJson(output);
    const work = () => {
      const changed = db.prepare(`UPDATE justup_tasks SET status=?,output_json=?,error_code=?,network_key=NULL,lease_until=NULL,lease_token=NULL,worker_id=NULL,updated_at=?
        WHERE id=? AND status='running' AND lease_token=? AND lease_until>?`).run(status, json, errorCode, now(), id, leaseToken, now()).changes === 1;
      if (changed && status === 'failed') failed([db.prepare('SELECT * FROM justup_tasks WHERE id=?').get(id)]);
      return changed;
    };
    return db.isTransaction ? work() : transaction(db, work);
  }
  // Whether a pending task in the background place ranks ahead of a preemptable kind (only Hiring Wire, rank 2).
  function waitingAhead(kind) {
    const rank = kind === WIRE_KIND ? 2 : 0;
    return !!db.prepare(`SELECT 1 FROM justup_tasks WHERE status='pending' AND ${PLACE_SQL.background} AND ${RANK}<? LIMIT 1`).get(rank);
  }
  // Called after the runner has awaited a cancelled Hiring Wire task. It goes
  // back to the queue marked so that it waits; a preemption is not an attempt.
  function pauseBackground(id, leaseToken) {
    return db.prepare(`UPDATE justup_tasks SET status='pending',error_code='task_preempted',attempts=max(attempts-1,0),
      output_json=NULL,lease_until=NULL,lease_token=NULL,worker_id=NULL,updated_at=?
      WHERE id=? AND kind=? AND status='running' AND lease_token=? AND lease_until>?`)
      .run(now(), id, WIRE_KIND, leaseToken, now()).changes === 1;
  }
  // These helpers deliberately do not open transactions: auth and feature deletion
  // compose them inside their existing transaction, making late completions inert.
  function deleteOwner(ownerId) { db.prepare('DELETE FROM justup_tasks WHERE owner_id=?').run(ownerId); }
  function deleteTask(ownerId, id) { return db.prepare('DELETE FROM justup_tasks WHERE owner_id=? AND id=? AND kind<>?').run(ownerId, id, CLEANUP_KIND).changes === 1; }
  // The billing service supplies a synchronous proof from its authoritative
  // operation/account rows inside its transaction. Check and release happen in
  // that same transaction.
  // This is an internal API; no request handler accepts a caller proof.
  function releaseCleanupReceipt(ownerId, id, hasAbsorbedResult) {
    if (typeof hasAbsorbedResult !== 'function') throw new TypeError('A synchronous billing proof is required.');
    if (!db.isTransaction) throw new TypeError('A billing transaction is required.');
    const row = db.prepare('SELECT * FROM justup_tasks WHERE owner_id=? AND id=? AND kind=?').get(ownerId, id, CLEANUP_KIND);
    if (!row || !TERMINAL.has(row.status)) return false;
    const receipt = hydrate(row);
    const proved = hasAbsorbedResult(receipt);
    if (proved && typeof proved.then === 'function') throw new TypeError('Billing proof must be synchronous.');
    if (proved !== true) return false;
    return db.prepare('DELETE FROM justup_tasks WHERE owner_id=? AND id=? AND kind=? AND status=?')
      .run(ownerId, id, CLEANUP_KIND, row.status).changes === 1;
  }
  // A cancelled task that no worker ever claimed leaves nothing to report, so it is
  // deleted; one that ran keeps a cancelled receipt.
  const CANCEL = "SET status='cancelled',payload_json='null',output_json=NULL,network_key=NULL,lease_until=NULL,lease_token=NULL,worker_id=NULL,updated_at=?";
  const UNCLAIMED = "status='pending' AND attempts=0 AND kind<>?";
  function cancelOwner(ownerId) {
    db.prepare(`DELETE FROM justup_tasks WHERE owner_id=? AND ${UNCLAIMED}`).run(ownerId, CLEANUP_KIND);
    db.prepare(`UPDATE justup_tasks ${CANCEL} WHERE owner_id=? AND ${ACTIVE}`).run(now(), ownerId);
  }
  function cancel(ownerId, id) {
    return db.prepare(`DELETE FROM justup_tasks WHERE owner_id=? AND id=? AND ${UNCLAIMED}`).run(ownerId, id, CLEANUP_KIND).changes === 1
      || db.prepare(`UPDATE justup_tasks ${CANCEL} WHERE owner_id=? AND id=? AND ${ACTIVE}`).run(now(), ownerId, id).changes === 1;
  }
  function publicView(task, result = null) {
    if (task.kind === WIRE_KIND || task.ownerId === WIRE_OWNER) throw problem('not_found',404,'Task not found.');
    const failed = task.status === 'failed';
    const completed = task.status === 'succeeded' || task.status === 'warning';
    if (result != null && (!result || typeof result !== 'object' || Array.isArray(result)
        || Object.keys(result).length !== 1 || !['search', 'request', 'proposal'].includes(Object.keys(result)[0]))) throw new TypeError('Task projections must contain one typed result.');
    return { id: task.id, kind: task.kind, status: task.status, createdAt: task.createdAt, updatedAt: task.updatedAt,
      result: completed ? result : null,
      error: failed ? { code: TASK_ERROR_CODES.has(task.errorCode) ? task.errorCode : 'task_failed', message: TASK_ERROR_MESSAGES[task.errorCode] ?? 'This task could not finish.', retryable: RETRYABLE_TASK_ERRORS.has(task.errorCode) } : null };
  }
  // Finished records older than retentionMs go, termination receipts aside, whether or not new work arrives.
  // Enqueue, the minute maintenance and restore preparation call it.
  function cleanup() {
    db.prepare("DELETE FROM justup_tasks WHERE updated_at<=? AND kind<>? AND status IN ('succeeded','warning','failed','cancelled')")
      .run(now() - retentionMs, CLEANUP_KIND);
  }
  return { enqueue, cleanup, get, claim, heartbeat, complete, release, recover, onTerminalFailure, waitingAhead, pauseBackground, cancel, cancelOwner, deleteOwner, delete: deleteTask, releaseCleanupReceipt, publicView };
}
