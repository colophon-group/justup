// Complete deletion proofs over the composed application (one-schema.md section 4 tests 6, 7 and 8):
// - Test 6: seed two people in EVERY personal table, delete one, scan every column of every table;
//   repeat for an expired visitor and each standalone (`alone`) record.
// - Test 7: after visitor sign-in handoff, nothing but the receipt names the visitor.
// - Test 8: copy the database, delete, prepare restored copy: full scan finds nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createConfiguredApplication, prepareRestoredDatabase } from './main.mjs';
import { deletionJournalPath } from './database.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { TABLES } from './schema.mjs';
import { FREE_WEEK_CONFIG, SIGN_IN_CONFIG } from './sign-in-test-helper.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { GEMINI_PROVIDER, readModelLimits } from './gemini.mjs';

const AT = Date.parse('2026-12-01T12:00:00Z');
const DAY = 86_400_000;
const ORIGIN = 'https://preview.example';
const COMMIT = 'a'.repeat(40);
const STRIPE = {
  mode: 'test',
  accountId: 'acct_testdeletion0001',
  portalConfigurationId: 'bpc_testdeletion0001',
  origin: ORIGIN,
  webhookSecret: 'whsec_testdeletionsecret0001',
};

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

function userTables(db) {
  const shadows = new Set(db.prepare('PRAGMA table_list').all().filter((row) => row.type === 'shadow').map((row) => row.name));
  return db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map((row) => row.name)
    .filter((name) => !shadows.has(name));
}

/**
 * Scans every column of every table (except `skipTables`) for any case-insensitive match
 * against `needles`. Returns a list of `{ table, column, needle }` leaks.
 */
function scanDatabase(db, needles, { skipTables = [] } = {}) {
  const skip = new Set(skipTables);
  const lowered = needles.filter(Boolean).map((n) => [n, String(n).toLowerCase()]);
  const leaks = [];
  for (const table of userTables(db)) {
    if (skip.has(table)) continue;
    const rows = db.prepare(`SELECT * FROM "${table}"`).all();
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) {
        if (value == null) continue;
        const text = value instanceof Uint8Array
          ? `${Buffer.from(value).toString('hex')} ${Buffer.from(value).toString('utf8')}`.toLowerCase()
          : String(value).toLowerCase();
        for (const [raw, needle] of lowered) {
          if (text.includes(needle)) leaks.push({ table, column, needle: raw });
        }
      }
    }
  }
  return leaks;
}

/** Snapshots all rows of a table whose owner/account column matches `ownerId`. */
function snapshotOwnerTables(db, ownerId, extraOwnerIds = []) {
  const ids = new Set([ownerId, ...extraOwnerIds]);
  const snap = {};
  for (const [table, meta] of Object.entries(TABLES)) {
    if (meta.person === null) continue;
    const cols = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
    const idCols = cols.filter((c) => ['id', 'owner_id', 'account_id', 'first_owner_id', 'handed_to'].includes(c));
    const rows = db.prepare(`SELECT * FROM "${table}"`).all()
      .filter((row) => idCols.some((c) => ids.has(row[c])))
      .map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v])));
    snap[table] = rows;
  }
  return snap;
}

async function startApp(t, { dbPath = ':memory:', now = () => AT } = {}) {
  const config = {
    ...SIGN_IN_CONFIG,
    ...FREE_WEEK_CONFIG,
    dbPath,
    servicesEnabled: true,
    allowedOrigin: ORIGIN,
    sourceCommit: COMMIT,
    buildIdentity: 'deletion-test-build',
    policiesReviewed: true,
    policyVersion: 'deletion-test',
    privacyUrl: `${ORIGIN}/privacy.html`,
    usageUrl: `${ORIGIN}/usage.html`,
    policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: COMMIT, version: 'deletion-test' }),
    stripeBilling: STRIPE,
  };
  const app = await createConfiguredApplication({ config, now });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(close);
  app.store.importSnapshot({
    schemaVersion: 1,
    snapshotAt: new Date(AT).toISOString(),
    verifiedAt: new Date(AT).toISOString(),
    observations: [],
    jobs: [{
      id: 'job-public-1', companyId: 'public-co', companyName: 'Public Co', companySlug: 'public-co',
      title: 'Systems Engineer', sourceUrl: 'https://public-co.example/jobs/1',
      active: true, reserved: false, hasContent: true,
      firstObserved: new Date(AT - 3 * DAY).toISOString(), lastObserved: new Date(AT).toISOString(),
      locales: ['en'], locations: [{ name: 'Zurich, Switzerland', workplace: 'onsite' }],
      employmentTypes: ['full_time'], seniority: null, salary: null,
      evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(AT).toISOString() },
    }],
  });
  const byName = (name) => app.services.find((s) => s.name === name);
  return {
    app, db: app.store.db, close,
    intent: byName('searches'),
    companies: byName('companies'),
    visitor: byName('visitors'),
    reading: byName('reading_preferences'),
    records: byName('product_records'),
    billing: byName('billing'),
  };
}

/**
 * Seeds one complete person across EVERY single `person !== null` table in schema.sql,
 * including a handed-over visitor receipt, verified billing termination, exclusive unpublished
 * company request, shared and exclusive AI match conditions, and in-flight spend reservations.
 */
function seedFullPerson(f, label, { email, domain, sharedConditionId, terminationProven = true }) {
  const { db, app } = f;
  const signedIn = app.auth.signIn({ email });
  const id = signedIn.account.id;
  const oldEmail = `old-${label}@example.test`;
  const searchId = `search-${label}`;
  const reqId = `req-${label}`;
  const draftId = `draft-${label}`;
  const visitorId = `visitor:${label}-${randomUUID()}`;
  const visitorTokenHash = sha256Hex(`visitor-cookie-${label}`);
  const exclusiveCondHash = sha256Hex(`exclusive-cond-${label}`);

  // auth_terms_acceptances
  db.prepare(`INSERT INTO auth_terms_acceptances(account_id,accepted_at,usage_version,locale,reviewed_locale,adult_and_capable,policy_scope_json)
    VALUES(?,?,?,?,?,1,'{}')`).run(id, AT, 'deletion-test', 'en', 'en');
  // auth_address_changes
  db.prepare(`INSERT INTO auth_address_changes(id,account_id,old_email,changed_at,undo_until,closed_at)
    VALUES(?,?,?,?,?,NULL)`).run(`addr-${label}`, id, oldEmail, AT, AT + 14 * DAY);
  // justup_account_mails
  db.prepare(`INSERT INTO justup_account_mails(mail_id,account_id,email,kind,locale,created_at,about_at,sent_at)
    VALUES(?,?,?,?,?,?,?,NULL)`).run(`mail-${label}`, id, email, 'opening', 'en', AT, AT);
  // justup_sign_in_challenges: both an email-only sign_in challenge AND an account-bound change_address challenge
  db.prepare(`INSERT INTO justup_sign_in_challenges(token_hash,mail_id,purpose,account_id,email,locale,state,created_at,expires_at)
    VALUES(?,?,'sign_in',NULL,?,'en','queued',?,?)`).run(`ch-signin-${label}`, `cm-signin-${label}`, email, AT, AT + 600_000);
  db.prepare(`INSERT INTO justup_sign_in_challenges(token_hash,mail_id,purpose,account_id,email,locale,state,created_at,expires_at)
    VALUES(?,?,'change_address',?,?,'en','queued',?,?)`).run(`ch-change-${label}`, `cm-change-${label}`, id, `new-${label}@example.test`, AT, AT + 600_000);
  // access_subscriptions & access_billing_events (access_free_periods was already created by signIn)
  db.prepare(`INSERT INTO access_subscriptions(subscription_hash,account_id,state_version,status,plan,paid_through_at,reconcile_pending)
    VALUES(?,?,1,'ended','monthly',?,0)`).run(`sub-${label}`, id, AT + 7 * DAY);
  db.prepare(`INSERT INTO access_billing_events(event_hash,canonical_hash,account_id,subscription_hash,applied_version,received_at)
    VALUES(?,?,?,?,1,?)`).run(`ev-${label}`, `canon-${label}`, id, `sub-${label}`, AT);
  // justup_billing_accounts, justup_billing_operations, justup_billing_charges
  db.prepare(`INSERT INTO justup_billing_accounts(account_id,billing_reference,customer_id,locale,policy_key,closing_revision,termination_revision,termination_verified_at)
    VALUES(?,?,?,'en','pol',?,?,?)`).run(id, `bref-${label}`, `cus_${label}`, terminationProven ? 1 : 0, terminationProven ? 1 : null, terminationProven ? AT : null);
  db.prepare(`INSERT INTO justup_billing_operations(id,account_id,kind,request_key,input_hash,locale,policy_key,configuration_hash,created_at,updated_at,status)
    VALUES(?,?,'checkout','rk-bill','ih','en','pol','ch',?,?,'ready')`).run(`bop-${label}`, id, AT, AT);
  db.prepare(`INSERT INTO justup_billing_charges(charge_id,account_id,subscription_id,recorded_at,read_at,dispute_reported)
    VALUES(?,?,'sub_1',?,?,0)`).run(`ch_${label}`, id, AT, AT);
  // Handed-over visitor receipt (justup_owners + justup_visitors)
  db.prepare('INSERT INTO justup_owners(id) VALUES(?)').run(visitorId);
  db.prepare(`INSERT INTO justup_visitors(id,token_hash,created_at,expires_at,submissions,handed_to,handed_at,interface_locale)
    VALUES(?,?,?,?,1,?,?,'en')`).run(visitorId, visitorTokenHash, AT - 1000, AT + DAY, id, AT);
  // justup_workspaces, justup_recovered_drafts, justup_viewed
  db.prepare('INSERT INTO justup_workspaces(owner_id,state_json,updated_at,revision) VALUES(?,?,?,1)')
    .run(id, JSON.stringify({ activeSearchId: searchId, drafts: { [searchId]: `Draft for ${label}` } }), AT);
  db.prepare('INSERT INTO justup_recovered_drafts(id,owner_id,text,created_at) VALUES(?,?,?,?)').run(draftId, id, `Recovered ${label}`, AT);
  db.prepare('INSERT INTO justup_viewed(owner_id,job_id,first_viewed_at) VALUES(?,?,?)').run(id, 'job-public-1', AT);
  // justup_searches + children (submissions, proposals, options, match_links, match_work) + intent_cache
  const searchTask = app.tasks.enqueue({ ownerId: id, kind: 'search_intent', requestKey: `search-rk-${label}`, payload: { searchId } });
  db.prepare(`INSERT INTO justup_searches(id,owner_id,revision,accepted_json,draft_json,task_id,created_at,updated_at)
    VALUES(?,?,1,'{}',NULL,?,?,?)`).run(searchId, id, searchTask.id, AT, AT);
  db.prepare('INSERT INTO justup_search_submissions(owner_id,request_key,search_id,input_hash,task_id) VALUES(?,?,?,?,?)')
    .run(id, `sub-rk-${label}`, searchId, 'hash', searchTask.id);
  db.prepare("INSERT INTO justup_search_proposals(id,owner_id,search_id,expected_revision,task_id,proposal_json) VALUES(?,?,?,1,?,'{}')")
    .run(`prop-${label}`, id, searchId, searchTask.id);
  db.prepare("INSERT INTO justup_search_options(owner_id,search_id,options_json) VALUES(?,?,?)")
    .run(id, searchId, JSON.stringify({ followedOnly: false, postingLanguages: ['en'] }));
  db.prepare("INSERT INTO justup_intent_cache(key,output_json,created_at,first_owner_id) VALUES(?,'{}',?,?)")
    .run(`icache-${label}`, AT, id);
  // Exclusive and shared AI match conditions + decisions + links + work
  db.prepare('INSERT INTO justup_match_conditions(hash) VALUES(?)').run(exclusiveCondHash);
  const exclusiveConditionId = db.prepare('SELECT id FROM justup_match_conditions WHERE hash=?').get(exclusiveCondHash).id;
  db.prepare("INSERT INTO justup_match_decisions(condition_id,first_seen_at,job_id,evidence_key,decision,expires_at) VALUES(?,?,'job-public-1','ek','accepted',?)")
    .run(exclusiveConditionId, AT - 3 * DAY, AT + DAY);
  db.prepare('INSERT INTO justup_match_links(owner_id,search_id,condition_id,used_at) VALUES(?,?,?,?)').run(id, searchId, exclusiveConditionId, AT);
  db.prepare('INSERT INTO justup_match_links(owner_id,search_id,condition_id,used_at) VALUES(?,?,?,?)').run(id, searchId, sharedConditionId, AT);
  const matchTask = app.tasks.enqueue({ ownerId: id, kind: 'ai_match', requestKey: `match-rk-${label}`, payload: { searchId, cohort: 'visible' } });
  db.prepare(`INSERT INTO justup_match_work(owner_id,search_id,cohort,revision,condition_id,generation,read_at,task_id,updated_at)
    VALUES(?,?,'visible',1,?,'gen',?,?,?)`).run(id, searchId, exclusiveConditionId, AT, matchTask.id, AT);
  // reading-preferences
  db.prepare('INSERT INTO justup_company_follows(owner_id,company_id,followed,followed_at) VALUES(?,?,1,?)').run(id, 'public-co', AT);
  db.prepare('INSERT INTO justup_follow_revisions(owner_id,revision) VALUES(?,1)').run(id);
  db.prepare("INSERT INTO justup_preferences(owner_id,revision,interface_locale) VALUES(?,1,'de')").run(id);
  // Company request for an exclusive unpublished company (creates requested_company + handle + setup)
  const candidate = { id: `cand-${label}`, companyId: null, name: `Private ${label}`, domain, websiteUrl: `https://${domain}/`, evidenceUrls: [`https://${domain}/about`], coverage: { state: 'requested' } };
  candidate.companyId = app.feed.requestCompany(candidate, id);
  app.feed.ensureCompanySetup(candidate.companyId);
  const reqTask = app.tasks.enqueue({ ownerId: id, kind: 'company_resolution', requestKey: `req-rk-${label}`, payload: { requestId: reqId } });
  db.prepare(`INSERT INTO justup_company_requests(id,owner_id,input_text,domain,fingerprint,status,candidate_json,preview_revision,task_id,created_at)
    VALUES(?,?,?,?,?,'accepted',?,1,?,?)`).run(reqId, id, `Private ${label}`, domain, `fp-${label}`, JSON.stringify(candidate), reqTask.id, AT);
  db.prepare('INSERT INTO justup_company_request_keys(owner_id,request_key,input_json,request_id) VALUES(?,?,?,?)').run(id, `crk-${label}`, '{}', reqId);
  db.prepare("INSERT INTO justup_company_evidence(request_id,owner_id,preview_revision,provenance_json) VALUES(?,?,1,'[]')").run(reqId, id);
  db.prepare('INSERT INTO justup_company_request_tasks(owner_id,request_id,task_id) VALUES(?,?,?)').run(id, reqId, reqTask.id);
  db.prepare('INSERT INTO justup_company_request_deletions(owner_id,created_at) VALUES(?,?)').run(id, AT);
  db.prepare("INSERT INTO justup_company_host_asks(owner_id,network_key,host,asked_at) VALUES(?,'net-1',?,?)").run(id, domain, AT);
  // Spend ledger: settled spend + in-flight reservation
  const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, now: () => AT, openedAt: () => 0, mailboxKey: SIGN_IN_CONFIG.signInCodeKey });
  const subject = { scope: 'account', id, tier: 'open', email };
  ledger.settle(ledger.reserve({ provider: GEMINI_PROVIDER, workload: 'search_intent', subject, amountNanodollars: 1000 }).id, 500);
  const reservation = ledger.reserve({ provider: GEMINI_PROVIDER, workload: 'search_intent', subject, amountNanodollars: 2000 });
  // Product records & evaluation candidates
  db.prepare(`INSERT INTO justup_journey_events(owner_id,event_key,event,at,segment,locale,outcome,value,reference_id)
    VALUES(?,?,'search_submitted',?,'free','en','accepted',NULL,?)`).run(id, `evk-${label}`, AT, searchId);
  db.prepare(`INSERT INTO justup_model_executions(owner_id,task_id,attempt,kind,at,model,prompt_version,tool_version,outcome,duration_ms,compilation_failures,repairs)
    VALUES(?,?,1,'search_intent',?,'m','p','t','succeeded',10,0,0)`).run(id, searchTask.id, AT);
  db.prepare(`INSERT INTO justup_evaluation_candidates(owner_id,reference_id,revision,task,reason,at)
    VALUES(?,?,1,'search_intent','edit_requires_review',?)`).run(id, searchId, AT);

  return {
    signedIn, id, email, oldEmail, searchId, reqId, draftId, domain,
    visitorId, visitorTokenHash, exclusiveConditionId, reservationId: reservation.id,
    companyHandle: candidate.companyId,
  };
}

test('section 4 test 6: deleting one person removes all personal traces across every person table while keeping the second person untouched', async (t) => {
  const f = await startApp(t);
  const { db } = f;
  db.prepare("INSERT INTO justup_match_conditions(hash) VALUES('shared-condition-hash')").run();
  const sharedConditionId = db.prepare("SELECT id FROM justup_match_conditions WHERE hash='shared-condition-hash'").get().id;
  db.prepare("INSERT INTO justup_match_decisions(condition_id,first_seen_at,job_id,evidence_key,decision,expires_at) VALUES(?,?,'job-public-1','ek','accepted',?)")
    .run(sharedConditionId, AT - 3 * DAY, AT + DAY);

  const p1 = seedFullPerson(f, 'person1', { email: 'person1@example.test', domain: 'only-person-one.example', sharedConditionId });
  const p2 = seedFullPerson(f, 'person2', { email: 'person2@example.test', domain: 'only-person-two.example', sharedConditionId });

  // CRITICAL: fail if ANY person table in TABLES has fewer than 2 rows before deletion.
  for (const [table, meta] of Object.entries(TABLES)) {
    if (meta.person === null) continue;
    const count = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n;
    assert.ok(count >= 2, `person table ${table} must hold at least two people before test 6 (found ${count})`);
  }

  const p2Before = snapshotOwnerTables(db, p2.id, [p2.visitorId]);
  assert.deepEqual(await f.app.auth.deleteAccount(p1.signedIn.token), { deleted: true });

  // Full scan of EVERY column of EVERY table must find zero traces of person 1.
  const needles = [p1.id, p1.visitorId, p1.email, p1.oldEmail, `new-person1@example.test`, p1.searchId, p1.reqId, p1.draftId, p1.domain, p1.companyHandle];
  assert.deepEqual(scanDatabase(db, needles), []);

  // Exclusive condition & decision pruned; shared condition & decision kept.
  assert.equal(db.prepare('SELECT count(*) n FROM justup_match_conditions WHERE id=?').get(p1.exclusiveConditionId).n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_match_decisions WHERE condition_id=?').get(p1.exclusiveConditionId).n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_match_conditions WHERE id=?').get(sharedConditionId).n, 1);

  // Handed-over visitor cookie token is retired; in-flight spend reservation stays with owner_id = NULL.
  assert.equal(db.prepare('SELECT count(*) n FROM justup_retired_visitor_tokens WHERE token_hash=?').get(p1.visitorTokenHash).n, 1);
  const resRow = db.prepare('SELECT owner_id, amount_nano, tier, mailbox_key FROM justup_model_spend_reservations WHERE id=?').get(p1.reservationId);
  assert.equal(resRow.owner_id, null);
  assert.equal(resRow.amount_nano, 2000);
  assert.equal(resRow.tier, 'open');
  assert.ok(resRow.mailbox_key);

  // Person 2's rows in every single person table are 100% untouched.
  assert.deepEqual(snapshotOwnerTables(db, p2.id, [p2.visitorId]), p2Before);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_requested_companies WHERE domain=?').get(p2.domain).n, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('section 4 test 6 (expired visitor & standalone records): deleting an expired visitor or any alone record leaves no trace and keeps siblings intact', async (t) => {
  let clock = AT;
  const f = await startApp(t, { now: () => clock });
  const { db, app } = f;

  // Part A: Expired visitor deletion (seed two visitors v1 and v2).
  const seedVisitor = (label) => {
    const token = randomBytes(32).toString('base64url');
    const opened = f.visitor.openSession(token, { locale: 'en' });
    const id = opened.principal.visitor.id;
    const searchId = `vsearch-${label}`, draftId = `vdraft-${label}`;
    const task = app.tasks.enqueue({ ownerId: id, kind: 'search_intent', requestKey: `vrk-${label}`, payload: { searchId } });
    db.prepare("INSERT INTO justup_searches(id,owner_id,revision,accepted_json,task_id,created_at,updated_at) VALUES(?,?,1,'{}',?,?,?)").run(searchId, id, task.id, AT, AT);
    db.prepare("INSERT INTO justup_search_submissions VALUES(?,?,?,'h',?)").run(id, `vsub-${label}`, searchId, task.id);
    db.prepare("INSERT INTO justup_search_proposals VALUES(?,?,?,1,?,'{}')").run(`vprop-${label}`, id, searchId, task.id);
    db.prepare("INSERT INTO justup_search_options VALUES(?,?,'{}')").run(id, searchId);
    db.prepare("INSERT INTO justup_intent_cache VALUES(?,'{}',?,?)").run(`vicache-${label}`, AT, id);
    db.prepare('INSERT INTO justup_match_conditions(hash) VALUES(?)').run(`vcond-${label}`);
    const condId = db.prepare('SELECT id FROM justup_match_conditions WHERE hash=?').get(`vcond-${label}`).id;
    db.prepare("INSERT INTO justup_match_decisions VALUES(?,?,'job-public-1','ek','accepted',?)").run(condId, AT - 3 * DAY, AT + DAY);
    db.prepare('INSERT INTO justup_match_links VALUES(?,?,?,?)').run(id, searchId, condId, AT);
    db.prepare("INSERT INTO justup_match_work(owner_id,search_id,cohort,revision,condition_id,generation,read_at,updated_at) VALUES(?,?,'visible',1,?,'g',?,?)").run(id, searchId, condId, AT, AT);
    db.prepare('INSERT INTO justup_workspaces VALUES(?,?,?,1)').run(id, JSON.stringify({ activeSearchId: searchId, drafts: { [searchId]: 'text' } }), AT);
    db.prepare('INSERT INTO justup_recovered_drafts VALUES(?,?,?,?)').run(draftId, id, `Visitor draft ${label}`, AT);
    db.prepare('INSERT INTO justup_viewed VALUES(?,?,?)').run(id, 'job-public-1', AT);
    const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, now: () => AT, openedAt: () => 0 });
    ledger.reserve({ provider: GEMINI_PROVIDER, workload: 'search_intent', subject: { scope: 'visitor', id }, amountNanodollars: 500 });
    db.prepare("INSERT INTO justup_journey_events VALUES(?,?,'search_submitted',?,'visitor','en','accepted',NULL,?)").run(id, `vevk-${label}`, AT, searchId);
    db.prepare("INSERT INTO justup_model_executions VALUES(?,?,1,'search_intent',?,'m','p','t','succeeded',1,NULL,NULL,NULL,0,0,NULL,NULL,NULL)").run(id, task.id, AT);
    db.prepare("INSERT INTO justup_evaluation_candidates VALUES(?,?,1,'search_intent','edit_requires_review',?)").run(id, searchId, AT);
    return { id, token, searchId, draftId, condId };
  };

  const v1 = seedVisitor('v1'), v2 = seedVisitor('v2');
  db.prepare('UPDATE justup_visitors SET expires_at=? WHERE id=?').run(AT - 1, v1.id);
  const v2Before = snapshotOwnerTables(db, v2.id);
  f.visitor.cleanup();
  assert.deepEqual(scanDatabase(db, [v1.id, v1.searchId, v1.draftId]), []);
  assert.equal(db.prepare('SELECT count(*) n FROM justup_match_conditions WHERE id=?').get(v1.condId).n, 0);
  assert.equal(f.visitor.tokenRetired(v1.token), true);
  assert.deepEqual(snapshotOwnerTables(db, v2.id), v2Before);

  // Part B: Standalone (`alone`) records: search, company_request, recovered_draft.
  const acc = app.auth.signIn({ email: 'alone@example.test' }), owner = acc.account.id;
  for (const s of ['s-drop', 's-keep']) {
    const task = app.tasks.enqueue({ ownerId: owner, kind: 'search_intent', requestKey: `rk-${s}`, payload: { searchId: s } });
    db.prepare("INSERT INTO justup_searches(id,owner_id,revision,accepted_json,task_id,created_at,updated_at) VALUES(?,?,1,'{}',?,?,?)").run(s, owner, task.id, AT, AT);
    db.prepare("INSERT INTO justup_search_submissions VALUES(?,?,?,'h',?)").run(owner, `sub-${s}`, s, task.id);
    db.prepare("INSERT INTO justup_search_proposals VALUES(?,?,?,1,?,'{}')").run(`prop-${s}`, owner, s, task.id);
    db.prepare("INSERT INTO justup_search_options VALUES(?,?,'{}')").run(owner, s);
    db.prepare('INSERT INTO justup_match_conditions(hash) VALUES(?)').run(`cond-${s}`);
    const cid = db.prepare('SELECT id FROM justup_match_conditions WHERE hash=?').get(`cond-${s}`).id;
    db.prepare("INSERT INTO justup_match_decisions VALUES(?,?,'job-public-1','ek','accepted',?)").run(cid, AT - 3 * DAY, AT + DAY);
    db.prepare('INSERT INTO justup_match_links VALUES(?,?,?,?)').run(owner, s, cid, AT);
    db.prepare("INSERT INTO justup_match_work(owner_id,search_id,cohort,revision,condition_id,generation,read_at,updated_at) VALUES(?,?,'visible',1,?,'g',?,?)").run(owner, s, cid, AT, AT);
    db.prepare("INSERT INTO justup_journey_events VALUES(?,?,'search_submitted',?,'free','en','accepted',NULL,?)").run(owner, `ev-${s}`, AT, s);
    db.prepare("INSERT INTO justup_model_executions VALUES(?,?,1,'search_intent',?,'m','p','t','succeeded',1,NULL,NULL,NULL,0,0,NULL,NULL,NULL)").run(owner, task.id, AT);
    db.prepare("INSERT INTO justup_evaluation_candidates VALUES(?,?,1,'search_intent','edit_requires_review',?)").run(owner, s, AT);
  }
  db.prepare('INSERT INTO justup_workspaces VALUES(?,?,?,1)').run(owner, JSON.stringify({ activeSearchId: 's-drop', drafts: { 's-drop': 'gone', 's-keep': 'kept' } }), AT);
  app.store.transaction(() => app.deletion.deleteRecord('search', 's-drop', { ownerId: owner }));
  assert.deepEqual(scanDatabase(db, ['s-drop']), []);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_searches WHERE id='s-keep'").get().n, 1);
  assert.deepEqual(JSON.parse(db.prepare('SELECT state_json FROM justup_workspaces WHERE owner_id=?').get(owner).state_json), { activeSearchId: null, drafts: { 's-keep': 'kept' } });

  for (const [r, dom] of [['r-drop', 'drop-only.example'], ['r-keep', 'keep-only.example']]) {
    const cand = { id: `c-${r}`, companyId: null, name: `Co ${r}`, domain: dom, websiteUrl: `https://${dom}/`, evidenceUrls: [`https://${dom}/about`], coverage: { state: 'requested' } };
    cand.companyId = app.feed.requestCompany(cand, owner);
    app.feed.ensureCompanySetup(cand.companyId);
    const task = app.tasks.enqueue({ ownerId: owner, kind: 'company_resolution', requestKey: `rk-${r}`, payload: { requestId: r } });
    db.prepare("INSERT INTO justup_company_requests(id,owner_id,input_text,domain,fingerprint,status,candidate_json,preview_revision,task_id,created_at) VALUES(?,?,?,?,?,'accepted',?,1,?,?)")
      .run(r, owner, `Co ${r}`, dom, `fp-${r}`, JSON.stringify(cand), task.id, AT);
    db.prepare('INSERT INTO justup_company_request_keys VALUES(?,?,?,?)').run(owner, `crk-${r}`, '{}', r);
    db.prepare("INSERT INTO justup_company_evidence VALUES(?,?,1,'[]')").run(r, owner);
    db.prepare('INSERT INTO justup_company_request_tasks VALUES(?,?,?)').run(owner, r, task.id);
    db.prepare("INSERT INTO justup_journey_events VALUES(?,?,'company_accepted',?,'free','en','accepted',NULL,?)").run(owner, `ev-${r}`, AT, r);
    db.prepare("INSERT INTO justup_model_executions VALUES(?,?,1,'company_resolution',?,'m','p','t','succeeded',1,NULL,NULL,NULL,0,0,NULL,NULL,NULL)").run(owner, task.id, AT);
    db.prepare("INSERT INTO justup_evaluation_candidates VALUES(?,?,1,'company_resolution','candidate_rejected',?)").run(owner, r, AT);
  }
  app.store.transaction(() => app.deletion.deleteRecord('company_request', 'r-drop', { ownerId: owner }));
  assert.deepEqual(scanDatabase(db, ['r-drop', 'drop-only.example']), []);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_company_requests WHERE id='r-keep'").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_requested_companies WHERE domain='keep-only.example'").get().n, 1);

  for (const d of ['d-drop', 'd-keep']) db.prepare('INSERT INTO justup_recovered_drafts VALUES(?,?,?,?)').run(d, owner, `Text ${d}`, AT);
  app.store.transaction(() => app.deletion.deleteRecord('recovered_draft', 'd-drop', { ownerId: owner }));
  assert.deepEqual(scanDatabase(db, ['d-drop']), []);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_recovered_drafts WHERE id='d-keep'").get().n, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('section 4 test 7: after a visitor signs in, nothing but the receipt names the visitor', async (t) => {
  const f = await startApp(t);
  const { db, app } = f;
  const token = randomBytes(32).toString('base64url');
  const visitorId = f.visitor.openSession(token, { locale: 'en' }).principal.visitor.id;
  const searchId = 'handoff-search-1';
  const task = app.tasks.enqueue({ ownerId: visitorId, kind: 'search_intent', requestKey: 'shared-rk', payload: { searchId } });
  db.prepare("INSERT INTO justup_searches(id,owner_id,revision,accepted_json,draft_json,task_id,created_at,updated_at) VALUES(?,?,1,'{}',?,?,?,?)")
    .run(searchId, visitorId, JSON.stringify({ query: 'Engineer', taskId: task.id }), task.id, AT, AT);
  db.prepare("INSERT INTO justup_search_submissions VALUES(?,?,?,'h',?)").run(visitorId, 'shared-rk', searchId, task.id);
  db.prepare("INSERT INTO justup_search_proposals VALUES('hp-1',?,?,1,?,'{}')").run(visitorId, searchId, task.id);
  db.prepare("INSERT INTO justup_search_options VALUES(?,?,?)").run(visitorId, searchId, JSON.stringify({ followedOnly: false, postingLanguages: ['de'] }));
  db.prepare("INSERT INTO justup_intent_cache VALUES('hcache','{}',?,?)").run(AT, visitorId);
  db.prepare("INSERT INTO justup_match_conditions(hash) VALUES('handoff-cond')").run();
  const condId = db.prepare("SELECT id FROM justup_match_conditions WHERE hash='handoff-cond'").get().id;
  db.prepare('INSERT INTO justup_match_links VALUES(?,?,?,?)').run(visitorId, searchId, condId, AT);
  const matchTask = app.tasks.enqueue({ ownerId: visitorId, kind: 'ai_match', requestKey: 'match-rk', payload: { searchId, cohort: 'visible' } });
  db.prepare("INSERT INTO justup_match_work(owner_id,search_id,cohort,revision,condition_id,generation,read_at,task_id,updated_at) VALUES(?,?,'visible',1,?,'g',?,?,?)")
    .run(visitorId, searchId, condId, AT, matchTask.id, AT);
  db.prepare('INSERT INTO justup_workspaces VALUES(?,?,?,1)').run(visitorId, JSON.stringify({ activeSearchId: searchId, drafts: { [searchId]: 'Visitor draft', new: 'New draft' } }), AT);
  db.prepare("INSERT INTO justup_recovered_drafts VALUES('hdraft',?,'Earlier draft',?)").run(visitorId, AT);
  db.prepare('INSERT INTO justup_viewed VALUES(?,?,?)').run(visitorId, 'job-public-1', AT);
  const ledger = createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, now: () => AT, openedAt: () => 0 });
  ledger.reserve({ provider: GEMINI_PROVIDER, workload: 'search_intent', subject: { scope: 'visitor', id: visitorId }, amountNanodollars: 1000 });
  db.prepare("INSERT INTO justup_journey_events VALUES(?,'hev','search_submitted',?,'visitor','en','accepted',NULL,?)").run(visitorId, AT, searchId);
  db.prepare("INSERT INTO justup_model_executions VALUES(?,?,1,'search_intent',?,'m','p','t','succeeded',5,NULL,NULL,NULL,0,0,NULL,NULL,NULL)").run(visitorId, task.id, AT);
  db.prepare("INSERT INTO justup_evaluation_candidates VALUES(?,?,1,'search_intent','edit_requires_review',?)").run(visitorId, searchId, AT);

  // Sign in an existing account that already used the same request_key 'shared-rk' (verifying [P3]).
  const existing = app.auth.signIn({ email: 'handoff@example.test' });
  const existingSearch = 'acct-existing-search';
  const existingTask = app.tasks.enqueue({ ownerId: existing.account.id, kind: 'search_intent', requestKey: 'shared-rk', payload: { searchId: existingSearch } });
  db.prepare("INSERT INTO justup_searches(id,owner_id,revision,accepted_json,task_id,created_at,updated_at) VALUES(?,?,1,'{}',?,?,?)")
    .run(existingSearch, existing.account.id, existingTask.id, AT, AT);
  db.prepare("INSERT INTO justup_search_submissions VALUES(?,?,?,'h',?)").run(existing.account.id, 'shared-rk', existingSearch, existingTask.id);

  // Perform the real authenticated sign-in handoff.
  app.auth.signIn({ email: 'handoff@example.test' }, {
    afterAuthenticated: (context) => { assert.equal(f.visitor.handoff(token, context).status, 'complete'); },
  });

  // Scan EVERY column of EVERY table: the visitor ID appears ONLY in the receipt (justup_visitors) and its FK parent (justup_owners).
  const remaining = scanDatabase(db, [visitorId]);
  assert.deepEqual(
    remaining.map(({ table, column }) => `${table}.${column}`).sort(),
    ['justup_owners.id', 'justup_visitors.id'],
  );
  assert.equal(db.prepare('SELECT handed_to FROM justup_visitors WHERE id=?').get(visitorId).handed_to, existing.account.id);

  // Moved records now belong to the account (via ON UPDATE CASCADE for search children).
  assert.equal(db.prepare('SELECT owner_id FROM justup_searches WHERE id=?').get(searchId).owner_id, existing.account.id);
  assert.equal(db.prepare('SELECT owner_id FROM justup_search_options WHERE search_id=?').get(searchId).owner_id, existing.account.id);
  assert.equal(db.prepare("SELECT owner_id FROM justup_search_proposals WHERE id='hp-1'").get().owner_id, existing.account.id);
  assert.equal(db.prepare('SELECT owner_id FROM justup_match_links WHERE search_id=?').get(searchId).owner_id, existing.account.id);
  const work = db.prepare('SELECT owner_id, task_id FROM justup_match_work WHERE search_id=?').get(searchId);
  assert.deepEqual({ ...work }, { owner_id: existing.account.id, task_id: null });
  assert.equal(db.prepare("SELECT first_owner_id FROM justup_intent_cache WHERE key='hcache'").get().first_owner_id, existing.account.id);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('section 4 test 8: copying the database, deleting, and preparing the restored copy leaves nothing in the restored database', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-deletion-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const livePath = databaseFile(join(dir, 'live.sqlite'), { now: () => AT });
  const backupPath = join(dir, 'backup.sqlite');
  const journalPath = deletionJournalPath(livePath);

  const f = await startApp(t, { dbPath: livePath });
  const { db, app } = f;
  db.prepare("INSERT INTO justup_match_conditions(hash) VALUES('restore-shared-cond')").run();
  const sharedConditionId = db.prepare("SELECT id FROM justup_match_conditions WHERE hash='restore-shared-cond'").get().id;
  db.prepare("INSERT INTO justup_match_decisions(condition_id,first_seen_at,job_id,evidence_key,decision,expires_at) VALUES(?,?,'job-public-1','ek','accepted',?)")
    .run(sharedConditionId, AT - 3 * DAY, AT + DAY);

  const p1 = seedFullPerson(f, 'r1', { email: 'restore1@example.test', domain: 'restore-one.example', sharedConditionId });
  const p2 = seedFullPerson(f, 'r2', { email: 'restore2@example.test', domain: 'restore-two.example', sharedConditionId });
  // Extra standalone records on p2 that will be deleted alone after the backup.
  db.prepare("INSERT INTO justup_searches(id,owner_id,revision,accepted_json,created_at,updated_at) VALUES('p2-solo-search',?,1,'{}',?,?)").run(p2.id, AT, AT);
  db.prepare("INSERT INTO justup_search_options VALUES(?,'p2-solo-search','{}')").run(p2.id);
  db.prepare("INSERT INTO justup_recovered_drafts VALUES('p2-solo-draft',?,'Solo text',?)").run(p2.id, AT);
  const soloCand = { id: 'solo-cand', companyId: null, name: 'Solo Co', domain: 'solo-drop.example', websiteUrl: 'https://solo-drop.example/', evidenceUrls: ['https://solo-drop.example/about'], coverage: { state: 'requested' } };
  soloCand.companyId = app.feed.requestCompany(soloCand, p2.id);
  app.feed.ensureCompanySetup(soloCand.companyId);
  db.prepare("INSERT INTO justup_company_requests(id,owner_id,input_text,domain,fingerprint,status,candidate_json,preview_revision,created_at) VALUES('p2-solo-req',?,'Solo Co','solo-drop.example','fp-solo','accepted',?,1,?)")
    .run(p2.id, JSON.stringify(soloCand), AT);

  // Copy database BEFORE deletions.
  db.prepare('VACUUM INTO ?').run(backupPath);

  // Perform account deletion and standalone deletions on live database.
  assert.deepEqual(await app.auth.deleteAccount(p1.signedIn.token), { deleted: true });
  app.store.transaction(() => {
    app.deletion.deleteRecord('search', 'p2-solo-search', { ownerId: p2.id });
    app.deletion.deleteRecord('company_request', 'p2-solo-req', { ownerId: p2.id });
    app.deletion.deleteRecord('recovered_draft', 'p2-solo-draft', { ownerId: p2.id });
  });
  await f.close();

  // Prepare restored copy from backup + live deletion journal.
  const prepared = await prepareRestoredDatabase({
    dbPath: backupPath,
    journalPath,
    plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt,
    now: () => AT,
  });
  assert.equal(prepared.deletionsRepeated, 4);

  const restoredDb = new DatabaseSync(backupPath, { readOnly: true });
  t.after(() => restoredDb.close());
  const needles = [
    p1.id, p1.visitorId, p1.email, p1.oldEmail, 'new-r1@example.test',
    p1.searchId, p1.reqId, p1.draftId, p1.domain, p1.companyHandle,
    'p2-solo-search', 'p2-solo-req', 'solo-drop.example', soloCand.companyId, 'p2-solo-draft',
  ];
  assert.deepEqual(scanDatabase(restoredDb, needles), []);
  assert.equal(restoredDb.prepare('SELECT count(*) n FROM auth_accounts WHERE id=?').get(p2.id).n, 1);
  assert.equal(restoredDb.prepare('SELECT count(*) n FROM justup_searches WHERE id=?').get(p2.searchId).n, 1);
  assert.equal(restoredDb.prepare('SELECT count(*) n FROM justup_requested_companies WHERE domain=?').get(p2.domain).n, 1);
  assert.deepEqual(restoredDb.prepare('PRAGMA foreign_key_check').all(), []);
});
