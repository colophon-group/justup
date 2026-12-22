// Durable task queue, owner isolation and compare-and-set leases. This module
// stores bounded private data; HTTP exposes only a feature-specific projection.
import { randomUUID } from 'node:crypto';
import { boundedJson, problem, transaction, DAY_MS } from './store.mjs';

const QUEUE_BUSY = 'Many searches are waiting. Try again in a minute.';
const SAFE_TASK_ERRORS = new Set(['processing_unavailable', 'task_failed', 'task_interrupted', 'dependency_unavailable', 'provider_unavailable', 'provider_down', 'task_timeout', 'timeout', 'rate_limit', 'provider_rate_limit', 'invalid_output', 'unsupported_requirements', 'revision_conflict', 'preview_conflict', 'model_budget_exhausted', 'search_limit', 'task_limit', 'queue_busy', 'company_research_limit']);
// Failures with their own user-visible text; every other failure says the task could not finish.
export const TASK_ERROR_MESSAGES = Object.freeze({
  processing_unavailable: 'Processing is paused until current policy and data protections are available.',
  model_budget_exhausted: 'Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work.',
  search_limit: 'You have reached today\'s limit for new searches. Your saved searches and their results still work.',
  task_limit: 'The task limit has been reached.',
  queue_busy: QUEUE_BUSY,
  company_research_limit: 'Company research has reached its spending limit.',
});
const RETRYABLE_TASK_ERRORS = new Set(['dependency_unavailable', 'provider_unavailable', 'provider_down', 'task_timeout', 'timeout', 'rate_limit', 'provider_rate_limit', 'queue_busy']);
const TERMINAL = new Set(['succeeded', 'warning', 'failed', 'cancelled']);
const KIND = /^[a-z][a-z0-9_.-]{0,63}$/;
const WIRE_KIND = 'hiring_wire', WIRE_OWNER = '__hiring_wire__';
// Background work runs only while nothing of an earlier rank waits, and yields
// when such work arrives: company research, then the Hiring Wire. Every other kind
// ranks 0. After BACKGROUND_TURN_AFTER claims of rank 0 while background work waits,
// the next claim is a background turn, which is not preempted.
export const BACKGROUND_KINDS = Object.freeze(['company_resolution', WIRE_KIND]);
const RANK = "CASE kind WHEN 'company_resolution' THEN 1 WHEN 'hiring_wire' THEN 2 ELSE 0 END";
const BACKGROUND_TURN_AFTER = 4;
const CLEANUP_KIND = 'billing_terminate';
// Billing receipts are evidence until billing absorbs them, so an owner's receipt
// limit never removes them; the 30-day sweep still does, except for termination.
const EVIDENCE = "kind LIKE 'billing\\_%' ESCAPE '\\'";
const ACTIVE = "status IN ('pending','running')";
// Active places are split into lanes, so no kind of work takes another's places:
// system work (billing, the Hiring Wire), background work for readers (company
// research, AI filter batches), and searches by access: paid, free week, and
// everyone else. Lanes shared by strangers are split by network.
export const DEFAULT_LANES = Object.freeze({ system: 8, background: 24, paid: 16, trial: 24, open: 24 });
const STRANGER_LANES = new Set(['background', 'trial', 'open']);
const READER_BACKGROUND_KINDS = new Set(['company_resolution', 'ai_match']);
const ownLimit = () => Object.assign(problem('task_limit', 429, 'The task limit has been reached.'), { retryAfter: 60 });
// The client adds the wait from Retry-After to the refusal's sentence.
const queueBusy = () => Object.assign(problem('queue_busy', 429, 'Many searches are waiting.'), { retryAfter: 60 });
// The network a lane share counts: an IPv4 address, or the /48 of an IPv6 /64,
// since one subscriber usually holds a whole /48. HTTP stores only a keyed hash of it.
export function networkGroup(network) {
  const v6 = /^([0-9a-f]{1,4}:[0-9a-f]{1,4}:[0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/.exec(network);
  return v6 ? `${v6[1]}::/48` : network;
}
function checkedNetworkKey(key) {
  if (key == null) return 'unknown';
  if (typeof key !== 'string' || !key || key.length > 128) throw problem('invalid_input');
  return key;
}
// The admission of work a signed-in reader or visitor asked for in a request.
export function readerAdmission(ctx) {
  const access = ctx.viewer?.access;
  return { networkKey: ctx.networkKey ?? null,
    access: access?.fullAccess !== true ? 'open' : access.kind === 'free' && access.legacy !== true ? 'trial' : 'paid' };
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
    attempts INTEGER NOT NULL DEFAULT 0, error_code TEXT, lane TEXT NOT NULL DEFAULT 'system', network_key TEXT,
    claimed_at INTEGER, turn INTEGER NOT NULL DEFAULT 0 CHECK(turn IN (0,1)), UNIQUE(owner_id,kind,request_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS justup_tasks_owner ON justup_tasks(owner_id);
  CREATE INDEX IF NOT EXISTS justup_tasks_queue ON justup_tasks(status,created_at);`);
  const columns = new Set(db.prepare('PRAGMA table_info(justup_tasks)').all().map((column) => column.name));
  for (const [column, definition] of [['lane', "TEXT NOT NULL DEFAULT 'system'"], ['network_key', 'TEXT'], ['claimed_at', 'INTEGER'],
    ['turn', 'INTEGER NOT NULL DEFAULT 0 CHECK(turn IN (0,1))']]) if (!columns.has(column)) db.exec(`ALTER TABLE justup_tasks ADD COLUMN ${column} ${definition}`);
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
  // admission is readerAdmission(ctx) for work a reader asked for, and absent for system work.
  function enqueue({ ownerId, kind, requestKey, payload, admission = null }) {
    if (typeof ownerId !== 'string' || !ownerId || ownerId.length > 128 || !KIND.test(kind ?? '')
        || typeof requestKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestKey)
        || (kind === WIRE_KIND) !== (ownerId === WIRE_OWNER)
        || admission !== null && (typeof admission !== 'object' || !['paid', 'trial', 'open'].includes(admission.access))) throw problem('invalid_input');
    const json = boundedJson(payload, 16_384);
    const lane = READER_BACKGROUND_KINDS.has(kind) ? 'background' : admission === null ? 'system' : admission.access;
    const network = STRANGER_LANES.has(lane) ? checkedNetworkKey(admission?.networkKey ?? null) : null;
    const work=() => {
      const existing = db.prepare('SELECT * FROM justup_tasks WHERE owner_id=? AND kind=? AND request_key=?').get(ownerId, kind, requestKey);
      if (existing) {
        if (existing.payload_json !== json) throw problem('idempotency_conflict', 409, 'This request key was already used.');
        return hydrate(existing);
      }
      db.prepare("DELETE FROM justup_tasks WHERE updated_at<=? AND kind<>? AND status IN ('succeeded','warning','failed','cancelled')")
        .run(now() - retentionMs, CLEANUP_KIND);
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
      if (db.prepare(`SELECT count(*) AS n FROM justup_tasks WHERE ${ACTIVE} AND owner_id=?`).get(ownerId).n >= maxPendingPerOwner) throw ownLimit();
      admit(lane, network);
      const id = randomUUID(), at = now();
      db.prepare('INSERT INTO justup_tasks (id,owner_id,kind,request_key,payload_json,status,created_at,updated_at,lane,network_key) VALUES (?,?,?,?,?,\'pending\',?,?,?,?)')
        .run(id, ownerId, kind, requestKey, json, at, at, lane, network);
      return byId(id);
    };
    return db.isTransaction?work():transaction(db,work);
  }
  // Makes a place in the lane or refuses. In a lane shared by strangers, a network
  // may hold a third of the places, and a network that holds none always gets in:
  // when the lane is full, the newest waiting task of the network holding the most
  // fails with queue_busy, so its reader sees why and can retry.
  function admit(lane, network) {
    const size = lanes[lane], inLane = db.prepare(`SELECT count(*) AS n FROM justup_tasks WHERE ${ACTIVE} AND lane=?`).get(lane).n;
    if (!STRANGER_LANES.has(lane)) { if (inLane >= size) throw queueBusy(); return; }
    const held = db.prepare(`SELECT count(*) AS n FROM justup_tasks WHERE ${ACTIVE} AND lane=? AND network_key=?`).get(lane, network).n;
    if (held >= Math.ceil(size / 3) || inLane >= size && held > 0) throw queueBusy();
    if (inLane < size) return;
    const displaced = db.prepare(`SELECT * FROM justup_tasks t WHERE status='pending' AND lane=?
      ORDER BY (SELECT count(*) FROM justup_tasks u WHERE u.${ACTIVE} AND u.lane=t.lane AND u.network_key=t.network_key) DESC, created_at DESC, id DESC LIMIT 1`).get(lane);
    if (!displaced) throw queueBusy();
    db.prepare("UPDATE justup_tasks SET status='failed',error_code='queue_busy',network_key=NULL,updated_at=? WHERE id=?").run(now(), displaced.id);
    failed([db.prepare('SELECT * FROM justup_tasks WHERE id=?').get(displaced.id)]);
  }
  function recoverWithinTransaction() {
    const exhausted = db.prepare("SELECT id FROM justup_tasks WHERE status='running' AND lease_until<=? AND attempts>=?").all(now(), maxAttempts);
    db.prepare(`UPDATE justup_tasks SET status=CASE WHEN attempts>=? THEN 'failed' ELSE 'pending' END,
      error_code=CASE WHEN attempts>=? THEN 'task_interrupted' ELSE NULL END,network_key=CASE WHEN attempts>=? THEN NULL ELSE network_key END,updated_at=?,lease_until=NULL,lease_token=NULL,worker_id=NULL
      WHERE status='running' AND lease_until<=?`).run(maxAttempts, maxAttempts, maxAttempts, now(), now());
    failed(exhausted.map(({ id }) => db.prepare('SELECT * FROM justup_tasks WHERE id=?').get(id)).filter((row) => row?.status === 'failed'));
  }
  function recover() { return transaction(db, recoverWithinTransaction); }
  function claim({ workerId, kinds = null, leaseMs = 60_000 } = {}) {
    if (typeof workerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(workerId)
        || !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000
        || (kinds != null && (!Array.isArray(kinds) || kinds.length > 32 || kinds.some((k) => !KIND.test(k))))) throw problem('invalid_input');
    return transaction(db, () => {
      recoverWithinTransaction();
      if (db.prepare("SELECT 1 FROM justup_tasks WHERE status='running' LIMIT 1").get()) return null;
      const filter = kinds == null ? '' : kinds.length ? `AND kind IN (${kinds.map(() => '?').join(',')})` : 'AND 0';
      const pending = (order) => db.prepare(`SELECT id FROM justup_tasks WHERE status='pending' ${filter} ORDER BY ${order} LIMIT 1`).get(...(kinds ?? []));
      // Rank 0 claims since background work started waiting or last had a turn.
      const waiting = db.prepare(`SELECT min(created_at) AS at FROM justup_tasks WHERE status='pending' AND ${RANK}>0`).get().at;
      const lastTurn = db.prepare(`SELECT coalesce(max(claimed_at),0) AS at FROM justup_tasks WHERE ${RANK}>0`).get().at;
      const since = waiting == null ? 0
        : db.prepare(`SELECT count(*) AS n FROM justup_tasks WHERE ${RANK}=0 AND claimed_at>?`).get(Math.max(waiting, lastTurn)).n;
      const background = since >= BACKGROUND_TURN_AFTER ? pending(`${RANK}=0,${RANK},created_at,id`) : null;
      const turn = Boolean(background) && db.prepare(`SELECT ${RANK} AS rank FROM justup_tasks WHERE id=?`).get(background.id).rank > 0;
      const row = turn ? background : pending(`${RANK},created_at,id`);
      if (!row) return null;
      db.prepare("UPDATE justup_tasks SET status='running',worker_id=?,lease_token=?,lease_until=?,attempts=attempts+1,updated_at=?,claimed_at=?,turn=? WHERE id=?")
        .run(workerId, randomUUID(), now() + leaseMs, now(), now(), turn ? 1 : 0, row.id);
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
  // Whether a pending task ranks ahead of this running task, which then yields.
  // A background turn never yields.
  function waitingAhead(task) {
    if (db.prepare('SELECT turn FROM justup_tasks WHERE id=?').get(task.id)?.turn === 1) return false;
    const rank = BACKGROUND_KINDS.indexOf(task.kind) + 1;
    return !!db.prepare(`SELECT 1 FROM justup_tasks WHERE status='pending' AND ${RANK}<? LIMIT 1`).get(rank);
  }
  // Called after the runner has awaited the cancelled background task. It goes
  // back to the queue unchanged; a preemption is not an attempt.
  function pauseBackground(id, leaseToken) {
    return db.prepare(`UPDATE justup_tasks SET status='pending',error_code=NULL,attempts=max(attempts-1,0),
      output_json=NULL,lease_until=NULL,lease_token=NULL,worker_id=NULL,updated_at=?
      WHERE id=? AND kind IN (${BACKGROUND_KINDS.map(() => '?').join(',')}) AND status='running' AND lease_token=? AND lease_until>?`)
      .run(now(),id,...BACKGROUND_KINDS,leaseToken,now()).changes === 1;
  }
  // These helpers deliberately do not open transactions: auth and feature deletion
  // compose them inside their existing transaction, making late completions inert.
  function deleteOwner(ownerId) { db.prepare('DELETE FROM justup_tasks WHERE owner_id=?').run(ownerId); }
  function deleteTask(ownerId, id) { return db.prepare('DELETE FROM justup_tasks WHERE owner_id=? AND id=? AND kind<>?').run(ownerId, id, CLEANUP_KIND).changes === 1; }
  // The billing service supplies a synchronous proof from its authoritative
  // operation/account rows inside its private-deletion transaction. Check and
  // release in that same transaction so backup protection covers the removal.
  // This is an internal API; no request handler accepts a caller proof.
  function releaseCleanupReceipt(ownerId, id, hasAbsorbedResult) {
    if (typeof hasAbsorbedResult !== 'function') throw new TypeError('A synchronous billing proof is required.');
    if (!db.isTransaction) throw new TypeError('A private billing transaction is required.');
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
      error: failed ? { code: SAFE_TASK_ERRORS.has(task.errorCode) ? task.errorCode : 'task_failed', message: TASK_ERROR_MESSAGES[task.errorCode] ?? 'This task could not finish.', retryable: RETRYABLE_TASK_ERRORS.has(task.errorCode) } : null };
  }
  return { enqueue, get, claim, heartbeat, complete, recover, onTerminalFailure, waitingAhead, pauseBackground, cancel, cancelOwner, deleteOwner, delete: deleteTask, releaseCleanupReceipt, publicView };
}
