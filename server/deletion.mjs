// Unified deletion of personal records and journal replay. Read when changing
// account deletion, visitor expiry, standalone record deletion or restore replay.
// SQLite foreign keys cascade children from the deleted parent row; this module
// runs only the rules no foreign key can express and writes the journal entry.
import { randomUUID } from 'node:crypto';
import { clearPendingAccountNotices } from './account-notices.mjs';
import { REMOVAL_KINDS, removeForGood, storedPostings } from './removals.mjs';
import { clearSignInChallenges } from './sign-in-codes.mjs';

const DAY_MS = 86_400_000;
const UNDO_MS = 14 * DAY_MS;

/** Named deletion rules referenced by RESTRICT / address tables in schema.mjs. */
export const DELETION_RULES = Object.freeze(['billing', 'company_request', 'address']);

/**
 * Creates the unified deletion coordinator over one SQLite connection.
 * Every call to `deleteRecord` must run inside the caller's SQL transaction.
 */
export function createDeletion({
  db,
  now = Date.now,
  recordDeletion = () => {},
  tasks = null,
  billing = null,
  feed = null,
  companies = null,
  visitor = null,
  records = null,
  readingPreferences = null,
  onSearchDeleted = null,
  visitorRetireMs = DAY_MS,
  assertBillingReady = true,
} = {}) {
  if (!db || typeof now !== 'function' || typeof recordDeletion !== 'function') {
    throw new TypeError('Invalid deletion configuration.');
  }

  function pruneOrphanVerdicts(conditionIds) {
    for (const conditionId of new Set(conditionIds)) {
      if (db.prepare('SELECT 1 FROM justup_match_links WHERE condition_id=? LIMIT 1').get(conditionId)) continue;
      db.prepare('DELETE FROM justup_match_decisions WHERE condition_id=?').run(conditionId);
      db.prepare('DELETE FROM justup_match_conditions WHERE id=?').run(conditionId);
    }
  }

  function deleteTask(ownerId, taskId) {
    if (tasks) tasks.delete(ownerId, taskId);
    else db.prepare("DELETE FROM justup_tasks WHERE owner_id=? AND id=? AND kind<>'billing_terminate'").run(ownerId, taskId);
  }

  function cancelAndDeleteTask(ownerId, taskId) {
    if (tasks) {
      tasks.cancel(ownerId, taskId);
      tasks.delete(ownerId, taskId);
    } else {
      db.prepare("DELETE FROM justup_tasks WHERE owner_id=? AND id=? AND kind<>'billing_terminate'").run(ownerId, taskId);
    }
  }

  function deleteReference(ownerId, referenceId) {
    if (records) {
      records.deleteReference(ownerId, referenceId);
      return;
    }
    db.prepare('DELETE FROM justup_evaluation_candidates WHERE owner_id=? AND reference_id=?').run(ownerId, referenceId);
    for (const row of db.prepare('SELECT task_id FROM justup_model_executions WHERE owner_id=?').all(ownerId)) {
      const task = tasks?.get(ownerId, row.task_id);
      if (!task || task.payload?.searchId === referenceId || task.payload?.requestId === referenceId) {
        db.prepare('DELETE FROM justup_model_executions WHERE owner_id=? AND task_id=?').run(ownerId, row.task_id);
      }
    }
    db.prepare('DELETE FROM justup_journey_events WHERE owner_id=? AND reference_id=?').run(ownerId, referenceId);
  }

  function cleanWorkspaceSearch(ownerId, searchId) {
    if (visitor?.searchDeleted) {
      const result = visitor.searchDeleted({ ownerId, searchId });
      if (result && typeof result.then === 'function') throw new TypeError('Search deletion hooks must be synchronous.');
      return;
    }
    if (onSearchDeleted) {
      const result = onSearchDeleted({ ownerId, searchId });
      if (result && typeof result.then === 'function') throw new TypeError('Search deletion hooks must be synchronous.');
      return;
    }
    const saved = db.prepare('SELECT state_json, revision FROM justup_workspaces WHERE owner_id=?').get(ownerId);
    if (!saved) return;
    const state = JSON.parse(saved.state_json);
    if (!Object.hasOwn(state.drafts, searchId) && state.activeSearchId !== searchId) return;
    delete state.drafts[searchId];
    if (state.activeSearchId === searchId) state.activeSearchId = null;
    db.prepare('UPDATE justup_workspaces SET state_json=?, revision=revision+1, updated_at=? WHERE owner_id=? AND revision=?')
      .run(JSON.stringify(state), now(), ownerId, saved.revision);
  }

  function retireVisitorToken(tokenHash) {
    if (!tokenHash) return;
    db.prepare('INSERT INTO justup_retired_visitor_tokens(token_hash,expires_at) VALUES(?,?) ON CONFLICT(token_hash) DO UPDATE SET expires_at=max(expires_at,excluded.expires_at)')
      .run(tokenHash, now() + Math.max(visitorRetireMs, DAY_MS));
  }

  function deleteVisitor(id) {
    const row = db.prepare('SELECT token_hash FROM justup_visitors WHERE id=?').get(id);
    if (!row) return false;
    const conditions = db.prepare('SELECT condition_id FROM justup_match_links WHERE owner_id=?').all(id).map((r) => r.condition_id);
    records?.dropPending?.(id);
    db.prepare('DELETE FROM justup_owners WHERE id=?').run(id);
    retireVisitorToken(row.token_hash);
    pruneOrphanVerdicts(conditions);
    return true;
  }

  function deleteSearch(id, { ownerId = null, journal = true, replay = false } = {}) {
    const found = ownerId == null
      ? db.prepare('SELECT owner_id, task_id FROM justup_searches WHERE id=?').get(id)
      : db.prepare('SELECT owner_id, task_id FROM justup_searches WHERE owner_id=? AND id=?').get(ownerId, id);
    if (!found) return false;
    const owner = found.owner_id;
    if (journal && !replay) recordDeletion('search', id);
    const taskIds = new Set([
      ...db.prepare('SELECT task_id FROM justup_search_submissions WHERE owner_id=? AND search_id=?').all(owner, id).map((r) => r.task_id),
      ...db.prepare('SELECT task_id FROM justup_match_work WHERE owner_id=? AND search_id=? AND task_id IS NOT NULL').all(owner, id).map((r) => r.task_id),
      ...(found.task_id ? [found.task_id] : []),
    ]);
    for (const taskId of taskIds) deleteTask(owner, taskId);
    const conditions = db.prepare('SELECT condition_id FROM justup_match_links WHERE owner_id=? AND search_id=?').all(owner, id).map((r) => r.condition_id);
    // Deletes justup_searches; ON DELETE CASCADE removes submissions, proposals, options, match_links and match_work.
    db.prepare('DELETE FROM justup_searches WHERE owner_id=? AND id=?').run(owner, id);
    pruneOrphanVerdicts(conditions);
    deleteReference(owner, id);
    cleanWorkspaceSearch(owner, id);
    return true;
  }

  function deleteCompanyRequest(id, { ownerId = null, journal = true, replay = false } = {}) {
    const found = ownerId == null
      ? db.prepare('SELECT * FROM justup_company_requests WHERE id=?').get(id)
      : db.prepare('SELECT * FROM justup_company_requests WHERE owner_id=? AND id=?').get(ownerId, id);
    if (!found) return false;
    const owner = found.owner_id;
    if (journal && !replay) recordDeletion('company_request', id);
    if (companies?.deleteRecord) return companies.deleteRecord(owner, id);
    for (const { task_id: taskId } of db.prepare('SELECT task_id FROM justup_company_request_tasks WHERE owner_id=? AND request_id=?').all(owner, id)) {
      cancelAndDeleteTask(owner, taskId);
    }
    if (found.task_id) deleteTask(owner, found.task_id);
    db.prepare('DELETE FROM justup_company_request_keys WHERE owner_id=? AND request_id=?').run(owner, id);
    // Deletes justup_company_requests; ON DELETE CASCADE removes justup_company_evidence and justup_company_request_tasks.
    db.prepare('DELETE FROM justup_company_requests WHERE owner_id=? AND id=?').run(owner, id);
    deleteReference(owner, id);
    const companyId = found.status === 'accepted' && found.candidate_json ? JSON.parse(found.candidate_json).companyId : null;
    if (companyId && feed?.withdrawRequest?.(owner, companyId)) readingPreferences?.forgetCompany(owner, companyId);
    return true;
  }

  function deleteRecoveredDraft(id, { ownerId = null, journal = true, replay = false } = {}) {
    const found = ownerId == null
      ? db.prepare('SELECT id FROM justup_recovered_drafts WHERE id=?').get(id)
      : db.prepare('SELECT id FROM justup_recovered_drafts WHERE owner_id=? AND id=?').get(ownerId, id);
    if (!found) return false;
    if (journal && !replay) recordDeletion('recovered_draft', id);
    return (ownerId == null
      ? db.prepare('DELETE FROM justup_recovered_drafts WHERE id=?').run(id)
      : db.prepare('DELETE FROM justup_recovered_drafts WHERE owner_id=? AND id=?').run(ownerId, id)).changes === 1;
  }

  function deleteAccount(id, { journal = true, replay = false } = {}) {
    const owner = db.prepare('SELECT id FROM justup_owners WHERE id=?').get(id);
    if (!owner) return false;
    const account = db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id);
    if (journal && !replay) recordDeletion('account', id);
    // Billing rule (RESTRICT): verify termination proof before removing billing rows.
    if (billing) {
      if (assertBillingReady && !replay) billing.assertDeletionReady(id);
      billing.deleteAccountData(id);
    }
    // Company request rule (RESTRICT): withdraw each request before deleting the owner.
    if (companies?.deleteAccountData) {
      companies.deleteAccountData(id);
    } else {
      for (const req of db.prepare('SELECT id FROM justup_company_requests WHERE owner_id=?').all(id)) {
        deleteCompanyRequest(req.id, { ownerId: id, journal: false });
      }
    }
    // Retired tokens for handed-over visitor receipts that reference this account.
    for (const receipt of db.prepare('SELECT id FROM justup_visitors WHERE handed_to=?').all(id)) {
      deleteVisitor(receipt.id);
    }
    // Open sign-in challenges keyed by email address (covering both present and reserved former address).
    const change = db.prepare('SELECT old_email FROM auth_address_changes WHERE account_id=?').get(id);
    if (account) clearSignInChallenges(db, account.email);
    if (change) clearSignInChallenges(db, change.old_email);
    const conditions = db.prepare('SELECT condition_id FROM justup_match_links WHERE owner_id=?').all(id).map((r) => r.condition_id);
    records?.dropPending?.(id);
    // Deleting the single owner row cascades all person-owned rows and sets reservation owner_id to NULL.
    db.prepare('DELETE FROM justup_owners WHERE id=?').run(id);
    pruneOrphanVerdicts(conditions);
    return true;
  }

  function replayAddressUndo(id) {
    const change = db.prepare('SELECT * FROM auth_address_changes WHERE id=?').get(id);
    if (!change) return false;
    db.prepare('UPDATE auth_accounts SET email=? WHERE id=?').run(change.old_email, change.account_id);
    db.prepare('DELETE FROM auth_address_changes WHERE id=?').run(id);
    clearPendingAccountNotices(db, change.account_id);
    return true;
  }

  function replayAddressClosing(id, at) {
    const account = db.prepare('SELECT id, email FROM auth_accounts WHERE id=?').get(id);
    if (!account) return false;
    const change = db.prepare('SELECT id FROM auth_address_changes WHERE account_id=?').get(id);
    if (change) {
      db.prepare('UPDATE auth_address_changes SET closed_at=coalesce(closed_at,?) WHERE id=?').run(at, change.id);
    } else {
      db.prepare('INSERT INTO auth_address_changes(id,account_id,old_email,changed_at,undo_until,closed_at) VALUES(?,?,?,?,?,?)')
        .run(randomUUID(), id, account.email, at, at + UNDO_MS, at);
    }
    if (tasks) tasks.cancelOwner(id, { keepBilling: true });
    else {
      db.prepare("DELETE FROM justup_tasks WHERE owner_id=? AND status='pending' AND attempts=0 AND NOT (kind LIKE 'billing\\_%' ESCAPE '\\')").run(id);
      db.prepare("UPDATE justup_tasks SET status='cancelled',payload_json='null',output_json=NULL,network_key=NULL,lease_until=NULL,lease_token=NULL,worker_id=NULL,updated_at=? WHERE owner_id=? AND status IN ('pending','running') AND NOT (kind LIKE 'billing\\_%' ESCAPE '\\')").run(now(), id);
    }
    billing?.closeAccount?.(id);
    return true;
  }

  /**
   * Deletes one record (or replays a journal entry on a restored database) inside the caller's transaction.
   * Supported kinds: 'account', 'visitor', 'search', 'company_request', 'recovered_draft',
   * 'account_closing', 'address_change', 'address_closing' (replay), and public removal kinds ('posting', 'company', 'address').
   */
  function deleteRecord(kind, id, options = {}) {
    if (!db.isTransaction) throw new TypeError('Deletion must run inside a SQL transaction.');
    if (kind === 'account') return deleteAccount(id, options);
    if (kind === 'visitor') return deleteVisitor(id);
    if (kind === 'search') return deleteSearch(id, options);
    if (kind === 'company_request') return deleteCompanyRequest(id, options);
    if (kind === 'recovered_draft') return deleteRecoveredDraft(id, options);
    if (kind === 'account_closing') {
      if (!billing?.replayClosing) throw new TypeError('Billing replay is required for account_closing.');
      billing.replayClosing(id);
      return true;
    }
    if (kind === 'address_change') return replayAddressUndo(id);
    if (kind === 'address_closing') return replayAddressClosing(id, options.at ?? now());
    if (REMOVAL_KINDS.includes(kind)) {
      removeForGood(db, kind, id, options.at ?? now(), [...new Set([...(options.postings ?? []), ...storedPostings(db, kind, id)])]);
      return true;
    }
    throw new TypeError(`Unknown deletion kind: ${kind}`);
  }

  return { deleteRecord };
}
