// Durable task queue, owner isolation and compare-and-set leases. This module
// stores bounded private data; HTTP exposes only a feature-specific projection.
import { randomUUID } from 'node:crypto';
import { boundedJson, problem, transaction, DAY_MS } from './store.mjs';

const SAFE_TASK_ERRORS = new Set(['processing_unavailable', 'task_failed', 'task_interrupted', 'dependency_unavailable', 'provider_unavailable', 'provider_down', 'task_timeout', 'timeout', 'rate_limit', 'provider_rate_limit', 'invalid_output', 'unsupported_requirements', 'revision_conflict', 'preview_conflict', 'model_budget_exhausted', 'search_limit', 'task_limit', 'company_research_limit']);
// Failures with their own user-visible text; every other failure says the task could not finish.
export const TASK_ERROR_MESSAGES = Object.freeze({
  processing_unavailable: 'Processing is paused until current policy and data protections are available.',
  model_budget_exhausted: 'Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work.',
  search_limit: 'You have reached today\'s limit for new searches. Your saved searches and their results still work.',
  task_limit: 'The task limit has been reached.',
  company_research_limit: 'Company research has reached its spending limit.',
});
const RETRYABLE_TASK_ERRORS = new Set(['dependency_unavailable', 'provider_unavailable', 'provider_down', 'task_timeout', 'timeout', 'rate_limit', 'provider_rate_limit']);
const TERMINAL = new Set(['succeeded', 'warning', 'failed', 'cancelled']);
const KIND = /^[a-z][a-z0-9_.-]{0,63}$/;
const WIRE_KIND = 'hiring_wire', WIRE_OWNER = '__hiring_wire__';
// Background work runs only while nothing of an earlier rank waits, and yields
// when such work arrives: company research, then the Hiring Wire. Every other kind ranks 0.
export const BACKGROUND_KINDS = Object.freeze(['company_resolution', WIRE_KIND]);
const RANK = "CASE kind WHEN 'company_resolution' THEN 1 WHEN 'hiring_wire' THEN 2 ELSE 0 END";
const CLEANUP_KIND = 'billing_terminate';
// Billing receipts are evidence until billing absorbs them, so an owner's receipt
// limit never removes them; the 30-day sweep still does, except for termination.
const EVIDENCE = "kind LIKE 'billing\\_%' ESCAPE '\\'";
const ACTIVE = "status IN ('pending','running')";
const limitReached = () => Object.assign(problem('task_limit', 429, 'The task limit has been reached.'), { retryAfter: 60 });
// One subscriber usually holds a whole IPv6 /48, so its /64s count as one network.
function fairnessNetwork(network) {
  if (network == null) return null;
  if (typeof network !== 'string' || !network || network.length > 64) throw problem('invalid_input');
  const v6 = /^([0-9a-f]{1,4}:[0-9a-f]{1,4}:[0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/.exec(network);
  return v6 ? `${v6[1]}::/48` : network;
}
// The admission of work a signed-in reader or visitor asked for in a request.
export const readerAdmission = (ctx) => ({ network: ctx.network ?? null, fullAccess: ctx.viewer?.access?.fullAccess === true });
export function createTasks({ db, now = Date.now, maxActiveTasks = 96, maxSharedTasks = 48, maxTasksPerNetwork = 8, maxReceiptsPerOwner = 64,
  maxCleanupReceipts = 16, maxPendingPerOwner = 4, maxAttempts = 3, retentionMs = 30 * DAY_MS } = {}) {
  if (!db || ![maxActiveTasks, maxSharedTasks, maxTasksPerNetwork, maxReceiptsPerOwner, maxCleanupReceipts, maxPendingPerOwner, maxAttempts, retentionMs]
    .every((n) => Number.isSafeInteger(n) && n > 0)
      || maxActiveTasks > 96 || maxSharedTasks > maxActiveTasks || maxTasksPerNetwork > maxSharedTasks || maxReceiptsPerOwner > 256
      || maxReceiptsPerOwner < maxPendingPerOwner || maxCleanupReceipts > 96 || retentionMs > 30 * DAY_MS)
    throw new TypeError('Invalid task configuration.');
  db.exec(`CREATE TABLE IF NOT EXISTS justup_tasks (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, kind TEXT NOT NULL, request_key TEXT NOT NULL,
    payload_json TEXT NOT NULL, output_json TEXT, status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','warning','failed','cancelled')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT, worker_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, error_code TEXT, shared INTEGER NOT NULL DEFAULT 0 CHECK(shared IN (0,1)), network TEXT,
    UNIQUE(owner_id,kind,request_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS justup_tasks_owner ON justup_tasks(owner_id);
  CREATE INDEX IF NOT EXISTS justup_tasks_queue ON justup_tasks(status,created_at);`);
  const columns = new Set(db.prepare('PRAGMA table_info(justup_tasks)').all().map((column) => column.name));
  if (!columns.has('shared')) db.exec('ALTER TABLE justup_tasks ADD COLUMN shared INTEGER NOT NULL DEFAULT 0 CHECK(shared IN (0,1))');
  if (!columns.has('network')) db.exec('ALTER TABLE justup_tasks ADD COLUMN network TEXT');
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
  // admission is {network, fullAccess} for work a reader asked for, and absent for
  // system work. Work without full access shares a smaller pool, split by network.
  function enqueue({ ownerId, kind, requestKey, payload, admission = null }) {
    if (typeof ownerId !== 'string' || !ownerId || ownerId.length > 128 || !KIND.test(kind ?? '')
        || typeof requestKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestKey)
        || (kind === WIRE_KIND) !== (ownerId === WIRE_OWNER)
        || admission !== null && (typeof admission !== 'object' || typeof admission.fullAccess !== 'boolean')) throw problem('invalid_input');
    const json = boundedJson(payload, 16_384);
    const shared = admission !== null && !admission.fullAccess, network = shared ? fairnessNetwork(admission.network ?? null) : null;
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
        if (db.prepare('SELECT count(*) AS n FROM justup_tasks WHERE kind=?').get(CLEANUP_KIND).n >= maxCleanupReceipts) throw limitReached();
      } else {
        // Each owner keeps its newest receipts; making room never touches another owner.
        const stored = () => db.prepare('SELECT count(*) AS n FROM justup_tasks WHERE owner_id=? AND kind<>?').get(ownerId, CLEANUP_KIND).n;
        const excess = stored() - maxReceiptsPerOwner + 1;
        if (excess > 0) db.prepare(`DELETE FROM justup_tasks WHERE id IN (SELECT id FROM justup_tasks WHERE owner_id=? AND NOT ${ACTIVE} AND NOT ${EVIDENCE}
          ORDER BY updated_at,id LIMIT ?)`).run(ownerId, excess);
        if (stored() >= maxReceiptsPerOwner) throw limitReached();
      }
      const active = (where = '1', ...values) => db.prepare(`SELECT count(*) AS n FROM justup_tasks WHERE ${ACTIVE} AND ${where}`).get(...values).n;
      if (active() >= maxActiveTasks || active('owner_id=?', ownerId) >= maxPendingPerOwner
          || shared && (active('shared=1') >= maxSharedTasks || network !== null && active('shared=1 AND network=?', network) >= maxTasksPerNetwork)) throw limitReached();
      const id = randomUUID(), at = now();
      db.prepare('INSERT INTO justup_tasks (id,owner_id,kind,request_key,payload_json,status,created_at,updated_at,shared,network) VALUES (?,?,?,?,?,\'pending\',?,?,?,?)')
        .run(id, ownerId, kind, requestKey, json, at, at, shared ? 1 : 0, network);
      return byId(id);
    };
    return db.isTransaction?work():transaction(db,work);
  }
  function recoverWithinTransaction() {
    const exhausted = db.prepare("SELECT id FROM justup_tasks WHERE status='running' AND lease_until<=? AND attempts>=?").all(now(), maxAttempts);
    db.prepare(`UPDATE justup_tasks SET status=CASE WHEN attempts>=? THEN 'failed' ELSE 'pending' END,
      error_code=CASE WHEN attempts>=? THEN 'task_interrupted' ELSE NULL END,network=CASE WHEN attempts>=? THEN NULL ELSE network END,updated_at=?,lease_until=NULL,lease_token=NULL,worker_id=NULL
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
      const priority = `${RANK},created_at,id`;
      const row = kinds == null ? db.prepare(`SELECT id FROM justup_tasks WHERE status='pending' ORDER BY ${priority} LIMIT 1`).get()
        : kinds.length ? db.prepare(`SELECT id FROM justup_tasks WHERE status='pending' AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY ${priority} LIMIT 1`).get(...kinds) : null;
      if (!row) return null;
      db.prepare("UPDATE justup_tasks SET status='running',worker_id=?,lease_token=?,lease_until=?,attempts=attempts+1,updated_at=? WHERE id=?")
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
      const changed = db.prepare(`UPDATE justup_tasks SET status=?,output_json=?,error_code=?,network=NULL,lease_until=NULL,lease_token=NULL,worker_id=NULL,updated_at=?
        WHERE id=? AND status='running' AND lease_token=? AND lease_until>?`).run(status, json, errorCode, now(), id, leaseToken, now()).changes === 1;
      if (changed && status === 'failed') failed([db.prepare('SELECT * FROM justup_tasks WHERE id=?').get(id)]);
      return changed;
    };
    return db.isTransaction ? work() : transaction(db, work);
  }
  // Whether a pending task ranks ahead of the given kind.
  function waitingAhead(kind) {
    const rank = BACKGROUND_KINDS.indexOf(kind) + 1;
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
  const CANCEL = "SET status='cancelled',payload_json='null',output_json=NULL,network=NULL,lease_until=NULL,lease_token=NULL,worker_id=NULL,updated_at=?";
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
