// Isolated test billing on the existing API/queue. Provider identifiers and
// hosted URLs stay private; only the queue can contact fixed Stripe endpoints.
import {createHash,randomUUID} from 'node:crypto';
import {createProcessingAdmission} from './processing-admission.mjs';
import {createStripeTestClient,verifyStripeWebhook,STRIPE_API_VERSION,STRIPE_TEST_KEY} from './account-provider-clients.mjs';
import {stripeEventReference,stripeOffer,stripeReturnUrl,stripeCheckoutFields,stripePortalFields,stripeHostedUrl,
  stripeSettledPeriod,stripeEntitlementSnapshot,stripeTerminationReady} from './stripe-billing-protocol.mjs';
import {createEntitlements} from './entitlements.mjs';
import {problem,transaction} from './store.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
const id=(value,prefix)=>typeof value==='string'&&new RegExp(`^${prefix}_[A-Za-z0-9]{1,128}$`).test(value);
const requestKey=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const ref=value=>typeof value==='string'?value:value?.id;
const fail=(code='billing_unavailable',status=503)=>{throw problem(code,status);};
const iso=value=>value==null?null:new Date(value).toISOString();
// A returned checkout has at least this long left; one closer to its deadline is replaced.
const CHECKOUT_REUSE_MS=5*60_000;
const KINDS=['billing_checkout','billing_portal','billing_reconcile','billing_terminate'];
const BILLING_FAILURES=new Set(['billing_unavailable','billing_termination_pending','billing_operator_reconciliation_required','billing_evidence_invalid','billing_configuration_mismatch','processing_unavailable']);
const RECEIPT_FAILURES=new Set([...BILLING_FAILURES,'task_failed','task_timeout','task_interrupted','revision_conflict','provider_unavailable','provider_down','timeout','rate_limit','provider_rate_limit']);

export function validateStripeBillingConfig(value,{role='queue'}={}) {
  if(value===undefined||exact(value,['enabled'])&&value.enabled===false)return value;
  if(!exact(value,['enabled','accountId','offers','portalConfigurationId','origin',role==='api'?'webhookSecret':'apiKey'])
      ||value.enabled!==true||!id(value.accountId,'acct')||!id(value.portalConfigurationId,'bpc')
      ||!exact(value.offers,['weekly','monthly']))fail();
  let origin;try{origin=new URL(value.origin);}catch{fail();}
  if(origin.protocol!=='https:'||origin.origin!==value.origin||origin.username||origin.password||origin.port
      ||!/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value.origin))fail();
  for(const plan of ['weekly','monthly']){
    const offer=value.offers[plan];
    if(!exact(offer,['priceId','currency','amount'])||!id(offer.priceId,'price')||!/^[a-z]{3}$/.test(offer.currency??'')
        ||!Number.isSafeInteger(offer.amount)||offer.amount<1||offer.amount>1_000_000_000)fail();
  }
  if(value.offers.weekly.priceId===value.offers.monthly.priceId)fail();
  if(role==='api'?!/^whsec_[A-Za-z0-9_]{16,256}$/.test(value.webhookSecret??''):!STRIPE_TEST_KEY.test(value.apiKey??''))fail();
  return value;
}
export function stripeBillingFromEnv(env) {
  const enabled=env.JUSTUP_STRIPE_TEST_BILLING_ENABLED;
  if(enabled===undefined||enabled==='false')return enabled===undefined?undefined:{enabled:false};
  if(enabled!=='true')fail();
  let offers;try{offers=JSON.parse(env.JUSTUP_STRIPE_TEST_OFFERS);}catch{fail();}
  return validateStripeBillingConfig({enabled:true,accountId:env.JUSTUP_STRIPE_TEST_ACCOUNT_ID,offers,
    portalConfigurationId:env.JUSTUP_STRIPE_TEST_PORTAL_CONFIGURATION_ID,origin:env.JUSTUP_ORIGIN,
    webhookSecret:env.JUSTUP_STRIPE_TEST_WEBHOOK_SECRET},{role:'api'});
}
function configurationHash(value){return hash(JSON.stringify({accountId:value.accountId,offers:Object.fromEntries(['weekly','monthly'].map(plan=>[plan,
  {priceId:value.offers[plan].priceId,currency:value.offers[plan].currency,amount:value.offers[plan].amount}])),portalConfigurationId:value.portalConfigurationId,origin:value.origin}));}
function initialize(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS justup_billing_accounts(
    account_id TEXT PRIMARY KEY REFERENCES auth_accounts(id) ON DELETE RESTRICT,billing_reference TEXT NOT NULL UNIQUE,
    customer_id TEXT UNIQUE,subscription_id TEXT UNIQUE,settled_invoice_id TEXT,settled_charge_id TEXT,
    locale TEXT NOT NULL,policy_key TEXT NOT NULL,closing_revision INTEGER NOT NULL DEFAULT 0,
    termination_revision INTEGER,termination_verified_at INTEGER,current_checkout_operation_id TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS justup_billing_operations(
    id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL,request_key TEXT NOT NULL,input_hash TEXT NOT NULL,plan TEXT,
    locale TEXT NOT NULL,policy_key TEXT NOT NULL,session_hash TEXT,
    configuration_hash TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,expires_at INTEGER,
    status TEXT NOT NULL,resource_kind TEXT,resource_id TEXT,event_id TEXT,url TEXT,error_code TEXT,
    task_id TEXT,attempt INTEGER NOT NULL DEFAULT 0,UNIQUE(account_id,kind,request_key)) STRICT;
    CREATE TABLE IF NOT EXISTS justup_billing_restored(account_id TEXT PRIMARY KEY REFERENCES auth_accounts(id) ON DELETE CASCADE,
    failures INTEGER NOT NULL DEFAULT 0,failure TEXT,retry_at INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE IF NOT EXISTS justup_billing_restore(id INTEGER PRIMARY KEY CHECK(id=1),
    state TEXT NOT NULL CHECK(state IN ('pending','checked','skipped')),updated_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS justup_billing_unknown_customers(customer_id TEXT PRIMARY KEY,reported_at INTEGER NOT NULL) STRICT;`);
  const anchored=()=>db.prepare('PRAGMA table_info(justup_billing_accounts)').all().some(column=>column.name==='current_checkout_operation_id');
  // Older rows have no durable generation pointer. One checkout can be
  // provider-confirmed; competing or missing history requires reconciliation.
  if(!anchored())transaction(db,()=>{if(!anchored()){
    db.exec(`ALTER TABLE justup_billing_accounts ADD COLUMN current_checkout_operation_id TEXT;
      UPDATE justup_billing_accounts SET current_checkout_operation_id=(
        SELECT min(id) FROM justup_billing_operations WHERE account_id=justup_billing_accounts.account_id AND kind='checkout');
      UPDATE justup_billing_accounts SET current_checkout_operation_id='legacy-unresolved' WHERE current_checkout_operation_id IS NULL;
      UPDATE justup_billing_operations SET status='ambiguous',error_code='billing_operator_reconciliation_required'
        WHERE kind='checkout' AND (account_id IN (SELECT account_id FROM justup_billing_operations WHERE kind='checkout' GROUP BY account_id HAVING count(*)>1));
      UPDATE justup_billing_accounts SET termination_revision=NULL,termination_verified_at=NULL;
      UPDATE justup_billing_operations SET status='failed',error_code='billing_termination_pending' WHERE kind='terminate';`);
  }});
}
const accountRow=(db,owner)=>db.prepare('SELECT * FROM justup_billing_accounts WHERE account_id=?').get(owner);
function liveOwner(db,owner,now){return db.prepare('SELECT id,account_expires_at FROM auth_accounts WHERE id=? AND (account_expires_at IS NULL OR account_expires_at>?)').get(owner,now());}
function liveSession(db,owner,sessionHash,now){return typeof sessionHash==='string'&&/^[a-f0-9]{64}$/.test(sessionHash)&&Boolean(db.prepare('SELECT 1 FROM auth_sessions WHERE account_id=? AND token_hash=? AND expires_at>?').get(owner,Buffer.from(sessionHash,'hex'),now()));}
const operationRow=(db,owner,identifier)=>db.prepare('SELECT * FROM justup_billing_operations WHERE id=? AND account_id=?').get(identifier,owner);
// The current checkout if its outcome is not recorded yet: a hosted session, or a creation whose response was
// lost. A new checkout may take its place once the queue has settled it. Missing or operator-held evidence
// blocks checkout instead. The customer is recorded before any session is created, so without one there is none.
function currentCheckout(db,binding){
  if(!binding?.customer_id||!binding.current_checkout_operation_id)return {blocked:false,open:null};
  const anchor=operationRow(db,binding.account_id,binding.current_checkout_operation_id);
  if(!anchor||anchor.error_code==='billing_operator_reconciliation_required')return {blocked:true,open:null};
  return {blocked:false,open:anchor.resource_kind==='checkout'&&(anchor.resource_id||anchor.status==='ambiguous')?anchor:null};
}
function taskActive(tasks,task,now){const current=tasks.get(task.ownerId,task.id);return current?.status==='running'&&current.leaseToken===task.leaseToken&&current.leaseUntil>now();}
function terminationReceipt(db,receipt){
  if(!receipt||receipt.kind!=='billing_terminate'||!['succeeded','failed'].includes(receipt.status)||receipt.output!==null
      ||!exact(receipt.payload,['operationId','locale','policyKey'])||typeof receipt.payload.operationId!=='string'
      ||receipt.errorCode!==null&&!RECEIPT_FAILURES.has(receipt.errorCode))return null;
  const operation=operationRow(db,receipt.ownerId,receipt.payload.operationId),binding=accountRow(db,receipt.ownerId);
  if(!operation||!binding||operation.kind!=='terminate'||operation.task_id!==receipt.id||binding.closing_revision<1
      ||!(operation.resource_kind===null&&operation.resource_id===null||operation.resource_kind==='termination_receipt')
      ||operation.error_code!==null&&!BILLING_FAILURES.has(operation.error_code)
      ||receipt.payload.locale!==operation.locale||receipt.payload.policyKey!==operation.policy_key
      ||operation.request_key!==`termination:${binding.closing_revision}`||operation.input_hash!==hash(operation.request_key))return null;
  return {operation,binding};
}
function receiptFailure(receipt,operation){return BILLING_FAILURES.has(operation.error_code)?operation.error_code:BILLING_FAILURES.has(receipt.errorCode)?receipt.errorCode:'billing_unavailable';}
function terminationOutcome(receipt,{operation}){
  if(receipt.status==='failed')return {status:'failed',error:receiptFailure(receipt,operation)};
  // The operation records the handler's committed outcome. Restore can revoke
  // deletion proof later without making that known receipt unabsorbable.
  if(receipt.errorCode===null&&operation.status==='ready'&&operation.error_code===null)return {status:'ready',error:null};
  return null;
}
function absorbedTermination(db,receipt){
  const state=terminationReceipt(db,receipt);if(!state)return false;
  const outcome=terminationOutcome(receipt,state),{operation}=state;
  return outcome!==null&&operation.resource_kind==='termination_receipt'&&operation.resource_id===receipt.id
    &&operation.status===outcome.status&&operation.error_code===outcome.error;
}
function hasTerminationReceipt(db,owner){return Boolean(db.prepare("SELECT 1 FROM justup_tasks WHERE ((kind='billing_terminate' AND owner_id=?) OR id IN (SELECT task_id FROM justup_billing_operations WHERE account_id=? AND kind='terminate')) LIMIT 1").get(owner,owner));}
function freshTerminationProof(binding,at){return binding?.closing_revision>0&&binding.termination_revision===binding.closing_revision&&binding.termination_verified_at<=at&&binding.termination_verified_at>=at-30_000;}
function enqueue(db,tasks,operation,now) {
  if(operation.task_id&&['pending','running'].includes(tasks.get(operation.account_id,operation.task_id)?.status))return;
  // A terminal cleanup receipt must be observed and released through the API's
  // protected transaction before a retry can replace its canonical pointer.
  if(operation.kind==='terminate'&&operation.task_id&&db.prepare('SELECT 1 FROM justup_tasks WHERE id=?').get(operation.task_id))return;
  if(operation.task_id)tasks.delete(operation.account_id,operation.task_id);
  const attempt=operation.attempt+1,task=tasks.enqueue({ownerId:operation.account_id,kind:`billing_${operation.kind}`,
    requestKey:`${operation.id}:${attempt}`,payload:{operationId:operation.id,locale:operation.locale,policyKey:operation.policy_key}});
  db.prepare("UPDATE justup_billing_operations SET task_id=?,attempt=?,status='pending',updated_at=?,error_code=NULL WHERE id=?").run(task.id,attempt,now(),operation.id);
}
function insertOperation(db,tasks,{owner,kind,key,inputHash,plan=null,locale,policyKey,sessionHash=null,configHash,expiresAt=null,resourceKind=null,resourceId=null,eventId=null},now) {
  // One reusable termination reservation per binding is outside ordinary history
  // capacity. It remains owner-bound and still obeys the shared task queue limits.
  if(kind==='terminate'){if(db.prepare("SELECT 1 FROM justup_billing_operations WHERE account_id=? AND kind='terminate'").get(owner))fail('billing_conflict',409);}
  else if(db.prepare("SELECT count(*) n FROM justup_billing_operations WHERE kind<>'terminate'").get().n>=128
      ||db.prepare("SELECT count(*) n FROM justup_billing_operations WHERE account_id=? AND kind<>'terminate'").get(owner).n>=32)fail('rate_limit',429);
  const identifier=randomUUID();
  db.prepare(`INSERT INTO justup_billing_operations(id,account_id,kind,request_key,input_hash,plan,locale,policy_key,session_hash,
    configuration_hash,created_at,updated_at,expires_at,status,resource_kind,resource_id,event_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)`)
    .run(identifier,owner,kind,key,inputHash,plan,locale,policyKey,sessionHash,configHash,now(),now(),expiresAt,resourceKind,resourceId,eventId);
  const operation=operationRow(db,owner,identifier);
  try{enqueue(db,tasks,operation,now);}catch(error){if(kind!=='terminate'||error.code!=='task_limit')throw error;}
  return operationRow(db,owner,identifier);
}

// Checks of restored subscriptions: how many may wait in the queue together, when a
// failed one is tried again, and how many failures in a row the operator hears of.
const RESTORED_BATCH=32,RESTORED_RETRY_MS=5*60_000,RESTORED_REPORT_AFTER=3;
const RESTORED="kind='reconcile' AND session_hash IS NULL AND event_id IS NULL AND request_key LIKE 'restored:%'";
// Trying again cannot change these; the operator has to look at the account in Stripe.
const RESTORED_UNRESOLVED=['billing_evidence_invalid','billing_operator_reconciliation_required'];

// A customer without an account is reported again after this long, if Stripe still sends events for it.
const UNKNOWN_CUSTOMER_MS=30*86_400_000;
// These can follow a deletion or an operator's refund and charge nobody.
const CLOSING_EVENTS=['customer.subscription.deleted','checkout.session.expired','invoice.voided','invoice.marked_uncollectible','charge.refunded'];

export function createStripeBillingApi({db,tasks,config={},now=Date.now,getAuth,availability=()=>false,processingAvailability,report=()=>{}}={}) {
  initialize(db);const settings=validateStripeBillingConfig(config.stripeBilling,{role:'api'}),configured=settings?.enabled===true;
  if(configured&&settings.origin!==config.allowedOrigin)fail();
  const admission=createProcessingAdmission({db,config,now,availability:processingAvailability});
  const enabled=()=>{try{return configured&&availability()===true;}catch{return false;}};
  function current(ctx,{cleanup=false}={}) {
    const owner=liveOwner(db,ctx.accountId,now);
    if(!owner||!liveSession(db,ctx.accountId,ctx.sessionHash,now))fail('unauthenticated',401);
    if(!cleanup&&!admission.processingPolicy(ctx.interfaceLocale))fail('policy_unavailable',503);
    return owner;
  }
  function view(operation) {
    const binding=accountRow(db,operation.account_id),closing=binding?.closing_revision>0;
    const awaitingTermination=operation.kind==='terminate'&&(!freshTerminationProof(binding,now())||hasTerminationReceipt(db,operation.account_id));
    const allowed=operation.kind==='terminate'||enabled()&&admission.processingPolicy(operation.locale)?.key===operation.policy_key&&operation.configuration_hash===configurationHash(settings);
    const ready=operation.status==='ready'&&!awaitingTermination&&allowed&&(!closing||operation.kind==='terminate')&&(operation.expires_at==null||operation.expires_at>now());
    const pending=awaitingTermination&&operation.status==='ready'||['pending','running'].includes(operation.status)||operation.error_code==='billing_operator_reconciliation_required';
    return {id:operation.id,kind:operation.kind,status:ready?'ready':pending?'pending':'failed',
      url:ready&&operation.url?operation.url:null,expiresAt:iso(operation.expires_at),retryAfterMs:ready||operation.error_code==='billing_operator_reconciliation_required'?null:5000,
      error:operation.error_code||!allowed?{code:operation.error_code??'processing_unavailable',retryable:operation.error_code!=='billing_operator_reconciliation_required'}:null};
  }
  // An operation whose task has ended without recording an outcome (the runner stopped) will never get one. A
  // checkout that had begun to create something at Stripe keeps its evidence for the next checkout to settle.
  function settleInterrupted() {
    const lost=db.prepare(`SELECT id FROM justup_billing_operations WHERE kind<>'terminate' AND status IN ('pending','running')
      AND NOT EXISTS(SELECT 1 FROM justup_tasks WHERE justup_tasks.id=task_id AND justup_tasks.status IN ('pending','running'))`).all();
    if(lost.length)transaction(db,()=>{for(const row of lost)db.prepare(`UPDATE justup_billing_operations SET error_code=coalesce(error_code,'billing_unavailable'),updated_at=?,
      status=CASE WHEN kind='checkout' AND status='running' AND resource_kind='checkout' THEN 'ambiguous' ELSE 'failed' END WHERE id=? AND status IN ('pending','running')`).run(now(),row.id);});
  }
  function cleanup() {
    settleInterrupted();
    const expired=db.prepare('SELECT id FROM justup_billing_operations WHERE url IS NOT NULL AND expires_at<=?').all(now());
    const old=db.prepare("SELECT id FROM justup_billing_operations WHERE kind<>'terminate' AND status IN ('ready','failed') AND updated_at<? AND id NOT IN (SELECT current_checkout_operation_id FROM justup_billing_accounts WHERE current_checkout_operation_id IS NOT NULL)").all(now()-86_400_000);
    const receipts=db.prepare("SELECT id,account_id FROM justup_billing_operations WHERE kind='terminate' AND resource_kind='termination_receipt' AND task_id IS NOT NULL LIMIT 96").all();
    if(!expired.length&&!old.length&&!receipts.length)return;
    transaction(db,()=>{
      for(const row of receipts){
        const operation=operationRow(db,row.account_id,row.id);let receipt;
        try{receipt=tasks.get(row.account_id,operation?.task_id);}catch{continue;}
        if(!absorbedTermination(db,receipt))continue;
        if(tasks.releaseCleanupReceipt(row.account_id,receipt.id,current=>absorbedTermination(db,current)))
          db.prepare('UPDATE justup_billing_operations SET task_id=NULL WHERE id=? AND task_id=?').run(operation.id,receipt.id);
      }
      for(const row of expired)db.prepare('UPDATE justup_billing_operations SET url=NULL WHERE id=?').run(row.id);
      for(const row of old){const operation=db.prepare('SELECT * FROM justup_billing_operations WHERE id=?').get(row.id);if(operation.task_id)tasks.delete(operation.account_id,operation.task_id);db.prepare('DELETE FROM justup_billing_operations WHERE id=?').run(row.id);}});
  }
  // Someone may be charged without an account here: bought after the backup, or a deletion that missed a subscription.
  function reportUnknownCustomer(customerId) {
    const added=db.prepare(`INSERT INTO justup_billing_unknown_customers VALUES(?,?) ON CONFLICT(customer_id)
      DO UPDATE SET reported_at=excluded.reported_at WHERE reported_at<=?`).run(customerId,now(),now()-UNKNOWN_CUSTOMER_MS).changes;
    if(added)try{report({event:'stripe_customer_unknown',customerId});}catch{ /* Reporting cannot reject a verified event. */ }
  }
  // A backup can hold a subscription that has since ended or been refunded. Its access
  // waits until the provider's current state is read; the serving API queues that.
  function pauseRestoredSubscriptions() {
    return transaction(db,()=>{
      const paused=db.prepare("UPDATE access_subscriptions SET state_version=state_version+1,reconcile_pending=1 WHERE status<>'ended'").run().changes;
      // Subscriptions bought since the backup are missing here; restored-billing.mjs compares with Stripe before the API opens.
      db.prepare("INSERT OR REPLACE INTO justup_billing_restore VALUES(1,'pending',?)").run(now());
      db.exec("INSERT OR IGNORE INTO justup_billing_restored(account_id) SELECT account_id FROM access_subscriptions WHERE status<>'ended'");
      return paused;
    });
  }
  // An account stays listed until its check succeeds or nothing of it is paused any more.
  function reconcileRestored() {
    if(!db.prepare('SELECT 1 FROM justup_billing_restored LIMIT 1').get()||!enabled())return;
    const unresolved=[];
    transaction(db,()=>{
      const forget=db.prepare('DELETE FROM justup_billing_restored WHERE account_id=?');let active=0;
      for(const row of db.prepare(`SELECT * FROM justup_billing_operations WHERE ${RESTORED}`).all()){
        const owner=row.account_id;
        if(row.status==='ready')forget.run(owner);
        else if(['pending','running'].includes(tasks.get(owner,row.task_id)?.status)){active++;continue;}
        else {
          // An interrupted task leaves its operation pending without a code.
          const code=row.error_code??'billing_unavailable',entry=db.prepare(`UPDATE justup_billing_restored
            SET failures=failures+1,failure=?,retry_at=? WHERE account_id=? RETURNING failures`).get(code,now()+RESTORED_RETRY_MS,owner);
          if(entry&&(RESTORED_UNRESOLVED.includes(code)||entry.failures===RESTORED_REPORT_AFTER))unresolved.push({event:'restored_subscription_unresolved',accountId:owner,reason:code});
        }
        // A finished check frees its place in the bounded operation history at once.
        if(row.task_id)tasks.delete(owner,row.task_id);db.prepare('DELETE FROM justup_billing_operations WHERE id=?').run(row.id);
      }
      db.exec('DELETE FROM justup_billing_restored WHERE account_id NOT IN (SELECT account_id FROM access_subscriptions WHERE reconcile_pending=1)');
      const due=db.prepare(`SELECT account_id FROM justup_billing_restored WHERE retry_at<=? AND (failure IS NULL OR failure NOT IN (${RESTORED_UNRESOLVED.map(()=>'?')}))
        AND account_id NOT IN (SELECT account_id FROM justup_billing_operations WHERE ${RESTORED}) ORDER BY retry_at,account_id`).all(now(),...RESTORED_UNRESOLVED);
      for(const {account_id:owner} of due){
        if(active>=RESTORED_BATCH)break;
        const binding=accountRow(db,owner);
        if(!binding?.customer_id||binding.closing_revision>0||!liveOwner(db,owner,now)){forget.run(owner);continue;}
        const policy=admission.processingPolicy(binding.locale);if(!policy)continue;
        db.exec('SAVEPOINT restored_subscription');
        try{insertOperation(db,tasks,{owner,kind:'reconcile',key:`restored:${randomUUID()}`,inputHash:hash('restored'),locale:binding.locale,policyKey:policy.key,
          configHash:configurationHash(settings),resourceKind:binding.subscription_id?'subscription':'customer',resourceId:binding.subscription_id??binding.customer_id},now);
          db.exec('RELEASE restored_subscription');active++;
        }catch(error){db.exec('ROLLBACK TO restored_subscription; RELEASE restored_subscription');if(!['rate_limit','task_limit'].includes(error.code))throw error;}
      }
    });
    for(const event of unresolved)try{report(event);}catch{ /* Reporting cannot stop maintenance. */ }
  }
  function start(ctx,kind) {
    const owner=current(ctx);if(!enabled())fail();
    if(owner.account_expires_at!==null)fail('billing_account_lifetime',403);
    if(!db.prepare('SELECT 1 FROM access_identities WHERE account_id=?').get(ctx.accountId))fail('identity_unverified',403);
    const required=kind==='checkout'?['plan','requestKey']:['requestKey'];if(!exact(ctx.body,required)||!requestKey(ctx.body.requestKey)||kind==='checkout'&&!['weekly','monthly'].includes(ctx.body.plan))fail('invalid_input',400);
    const fingerprint=hash(JSON.stringify({kind,plan:ctx.body.plan??null})),policy=admission.processingPolicy(ctx.interfaceLocale);
    return transaction(db,()=>{
      current(ctx);const prior=db.prepare('SELECT * FROM justup_billing_operations WHERE account_id=? AND kind=? AND request_key=?').get(ctx.accountId,kind,ctx.body.requestKey);
      if(prior){if(prior.input_hash!==fingerprint)fail('idempotency_conflict',409);return prior;}
      let binding=accountRow(db,ctx.accountId);
      if(binding?.closing_revision>0)fail('billing_termination_pending',409);
      const checkout=kind==='checkout'?currentCheckout(db,binding):null;
      if(checkout?.blocked)fail('billing_pending',409);
      const access=getAuth?.()?.accessForAccount?.(ctx.accountId);
      if(kind==='checkout'&&binding?.subscription_id&&(access?.fullAccess!==false||access?.kind==='pending'))fail('billing_conflict',409);
      if(['portal','reconcile'].includes(kind)&&!binding?.customer_id)fail('billing_unavailable',503);
      if(kind!=='reconcile'&&db.prepare("SELECT 1 FROM justup_billing_operations WHERE account_id=? AND kind IN ('checkout','portal') AND status IN ('pending','running')").get(ctx.accountId))fail('billing_pending',409);
      const open=checkout?.open;if(open&&open.plan===ctx.body.plan&&view(open).url&&open.expires_at>now()+CHECKOUT_REUSE_MS)return open;
      if(!binding){db.prepare('INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES(?,?,?,?)').run(ctx.accountId,randomUUID(),ctx.interfaceLocale,policy.key);binding=accountRow(db,ctx.accountId);}
      db.prepare('UPDATE justup_billing_accounts SET locale=?,policy_key=? WHERE account_id=?').run(ctx.interfaceLocale,policy.key,ctx.accountId);
      const operation=insertOperation(db,tasks,{owner:ctx.accountId,kind,key:ctx.body.requestKey,inputHash:fingerprint,plan:ctx.body.plan??null,
        locale:ctx.interfaceLocale,policyKey:policy.key,sessionHash:ctx.sessionHash,configHash:configurationHash(settings),
        resourceKind:kind==='reconcile'?(binding.subscription_id?'subscription':'customer'):null,resourceId:kind==='reconcile'?(binding.subscription_id??binding.customer_id):null,
        expiresAt:kind==='reconcile'?null:now()+(kind==='checkout'?31*60_000:5*60_000)},now);
      // An open session keeps its place as the current checkout until the queue has expired it at Stripe.
      if(checkout&&!open)db.prepare('UPDATE justup_billing_accounts SET current_checkout_operation_id=? WHERE account_id=?').run(operation.id,ctx.accountId);
      return operation;
    });
  }
  function prepareDeletion({accountId,token}) {
    const ctx={accountId,sessionHash:hash(token),interfaceLocale:'en'};current(ctx,{cleanup:true});
    cleanup();
    let binding=accountRow(db,accountId);if(!binding)return true;
    if(freshTerminationProof(binding,now())&&!hasTerminationReceipt(db,accountId))return true;
    if(!enabled())fail('billing_termination_unavailable',503);
    transaction(db,()=>{
      current(ctx,{cleanup:true});binding=accountRow(db,accountId);
      if(binding.closing_revision===0){db.prepare('UPDATE justup_billing_accounts SET closing_revision=1,termination_revision=NULL,termination_verified_at=NULL WHERE account_id=?').run(accountId);
        db.prepare('UPDATE justup_billing_operations SET url=NULL WHERE account_id=?').run(accountId);}
      binding=accountRow(db,accountId);
      let operation=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind='terminate' ORDER BY created_at DESC LIMIT 1").get(accountId);
      if(operation){
        const task=operation.task_id?tasks.get(accountId,operation.task_id):null;
        const active=task&&['pending','running'].includes(task.status);
        if(!active&&Math.max(operation.updated_at,task?Date.parse(task.updatedAt):0)+5000<=now()){
          try{enqueue(db,tasks,operation,now);}catch(error){if(error.code!=='task_limit')throw error;}
        }return;}
      insertOperation(db,tasks,{owner:accountId,kind:'terminate',key:`termination:${binding.closing_revision}`,inputHash:hash(`termination:${binding.closing_revision}`),
        locale:binding.locale,policyKey:binding.policy_key,configHash:configurationHash(settings)},now);
    });
    fail('billing_termination_pending',409);
  }
  function assertDeletionReady(owner) {
    const binding=accountRow(db,owner);if(!binding)return;
    if(!freshTerminationProof(binding,now())||hasTerminationReceipt(db,owner))fail('billing_termination_pending',409);
  }
  function deleteAccountData(owner){if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='auth_accounts' AND type='table'").get())return;
    db.prepare('DELETE FROM justup_billing_operations WHERE account_id=?').run(owner);db.prepare('DELETE FROM justup_billing_accounts WHERE account_id=?').run(owner);}
  function handleWebhook({body,signature}) {
    if(!configured)fail();
    const event=verifyStripeWebhook({body,signature,secret:settings.webhookSecret,now});
    if(event.api_version!==STRIPE_API_VERSION)fail('invalid_provider_signature',400);
    const reference=stripeEventReference(event,{accountId:settings.accountId});if(!reference)return {status:200,body:{received:true}};
    const binding=reference.customerId?db.prepare('SELECT * FROM justup_billing_accounts WHERE customer_id=?').get(reference.customerId)
      :db.prepare('SELECT * FROM justup_billing_accounts WHERE settled_charge_id=?').get(reference.resourceId);
    if(!binding||!liveOwner(db,binding.account_id,now)){
      if(!binding&&reference.customerId&&!CLOSING_EVENTS.includes(event.type))reportUnknownCustomer(reference.customerId);
      return {status:200,body:{received:true}};
    }
    if(!enabled())fail();
    transaction(db,()=>{
      if(!liveOwner(db,binding.account_id,now))return;
      const previous=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind='reconcile' AND request_key=?").get(binding.account_id,event.id);
      const fingerprint=hash(JSON.stringify(reference));if(previous){
        if(previous.input_hash!==fingerprint)fail('billing_conflict',409);
        const task=previous.task_id?tasks.get(binding.account_id,previous.task_id):null;
        if(previous.status!=='ready'&&(!task||!['pending','running'].includes(task.status))&&previous.updated_at+5000<=now())enqueue(db,tasks,previous,now);
        return;
      }
      // Applied event receipts outlive short-lived operation history. A delivery
      // retry must not pause a projection that the ledger has already settled.
      if(db.prepare('SELECT 1 FROM access_billing_events WHERE event_hash=? AND account_id=?').get(hash(`billing-event:${event.id}`),binding.account_id))return;
      db.prepare("UPDATE access_subscriptions SET state_version=state_version+1,reconcile_pending=1 WHERE account_id=? AND (status<>'ended' OR reconcile_pending=1)").run(binding.account_id);
      insertOperation(db,tasks,{owner:binding.account_id,kind:'reconcile',key:event.id,inputHash:fingerprint,locale:binding.locale,policyKey:binding.policy_key,
        configHash:configurationHash(settings),resourceKind:reference.kind,resourceId:reference.resourceId,eventId:event.id},now);
    });
    return {status:200,body:{received:true}};
  }
  function handleBilling(ctx) {
    if(!ctx.path.startsWith('/account/billing'))return null;
    if([...ctx.url.searchParams].length)fail('invalid_query',400);cleanup();current(ctx,{cleanup:ctx.method==='GET'});
    if(ctx.method==='GET'&&ctx.path==='/account/billing'){
      const binding=accountRow(db,ctx.accountId),owner=liveOwner(db,ctx.accountId,now),available=enabled()&&Boolean(admission.processingPolicy(ctx.interfaceLocale)),closing=Boolean(binding?.closing_revision>0);
      const operation=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind='terminate' ORDER BY created_at DESC LIMIT 1").get(ctx.accountId);
      const active=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind IN ('checkout','portal') ORDER BY created_at DESC,id DESC LIMIT 1").get(ctx.accountId);
      const access=getAuth?.()?.accessForAccount?.(ctx.accountId),activeCheckout=active?.kind==='checkout'&&active.expires_at>now()&&['pending','running'].includes(active.status);
      return {status:200,body:{billing:{available,mode:configured?'test':null,offers:configured?['weekly','monthly'].map(plan=>({plan,currency:settings.offers[plan].currency,amount:settings.offers[plan].amount,interval:plan==='weekly'?'week':'month'})):[],
        closing,canCheckout:available&&!closing&&!activeCheckout&&!currentCheckout(db,binding).blocked&&owner.account_expires_at===null&&(!binding?.subscription_id||access?.fullAccess===false&&access?.kind!=='pending')&&Boolean(db.prepare('SELECT 1 FROM access_identities WHERE account_id=?').get(ctx.accountId)),
        canManage:available&&!closing&&Boolean(binding?.customer_id),operation:active?view(active):null,termination:operation?view(operation):null}}};
    }
    const match=/^\/account\/billing\/operations\/([a-f0-9-]{36})$/.exec(ctx.path);
    if(ctx.method==='GET'&&match){const operation=operationRow(db,ctx.accountId,match[1]);if(!operation)return fail('not_found',404);return {status:200,body:{operation:view(operation)}};}
    if(ctx.method==='POST'&&ctx.path==='/account/billing/checkout')return {status:202,body:{operation:view(start(ctx,'checkout'))}};
    if(ctx.method==='POST'&&ctx.path==='/account/billing/manage')return {status:202,body:{operation:view(start(ctx,'portal'))}};
    if(ctx.method==='POST'&&ctx.path==='/account/billing/reconcile')return {status:202,body:{operation:view(start(ctx,'reconcile'))}};
    fail('not_found',404);
  }
  return {stripeBilling:true,handleBilling,handleWebhook,prepareDeletion,assertDeletionReady,deleteAccountData,pauseRestoredSubscriptions,cleanup:()=>{cleanup();db.prepare('DELETE FROM justup_billing_unknown_customers WHERE reported_at<=?').run(now()-UNKNOWN_CUSTOMER_MS);reconcileRestored();},
    capabilities:()=>({billing:enabled()}),refreshAvailability:admission.refreshAvailability};
}

export function createStripeBillingRunner({db,tasks,config={},now=Date.now,client}={}) {
  initialize(db);const settings=validateStripeBillingConfig(config.stripeBilling),enabled=settings?.enabled===true;
  if(enabled)client??=createStripeTestClient({apiKey:settings.apiKey,accountId:settings.accountId});
  const admission=createProcessingAdmission({db,config,now});
  const ledger=enabled?createEntitlements({db,now,billingEventVerifier:event=>event}):null;
  const signals=new WeakMap();
  function observeReceipt(receipt){
    const state=terminationReceipt(db,receipt);if(!state)return false;
    const outcome=terminationOutcome(receipt,state);if(!outcome)return false;
    if(absorbedTermination(db,receipt))return true;
    // Only bounded status and the receipt identity are absorbed here. Original
    // provider keys, mutation times and uncertain checkout evidence stay owned.
    db.prepare("UPDATE justup_billing_operations SET status=?,error_code=?,resource_kind='termination_receipt',resource_id=?,updated_at=max(updated_at,?) WHERE id=? AND task_id=?")
      .run(outcome.status,outcome.error,receipt.id,Date.parse(receipt.updatedAt),state.operation.id,receipt.id);
    return true;
  }
  function taskFinished(task){
    if(task.kind!=='billing_terminate')return false;
    return transaction(db,()=>{try{return observeReceipt(tasks.get(task.ownerId,task.id));}catch{return false;}});
  }
  function reconcileCompletedTasks(){
    return transaction(db,()=>{
      const rows=db.prepare("SELECT id,owner_id FROM justup_tasks WHERE kind='billing_terminate' AND status IN ('succeeded','failed') ORDER BY updated_at,id LIMIT 96").all();let absorbed=0;
      for(const row of rows)try{if(observeReceipt(tasks.get(row.owner_id,row.id)))absorbed++;}catch{ /* Unknown evidence remains in its receipt. */ }
      return absorbed;
    });
  }
  function current(task,{cleanup=false}={}) {
    if(signals.get(task)?.aborted)fail('task_interrupted');
    const operation=operationRow(db,task.ownerId,task.payload?.operationId),binding=accountRow(db,task.ownerId);
    if(!enabled||!operation||!binding||!liveOwner(db,task.ownerId,now)||operation.task_id!==task.id||task.kind!==`billing_${operation.kind}`
        ||task.payload.locale!==operation.locale||task.payload.policyKey!==operation.policy_key||!taskActive(tasks,task,now)
        ||operation.configuration_hash!==configurationHash(settings))fail('processing_unavailable');
    if(!cleanup){if(operation.error_code==='billing_operator_reconciliation_required')fail('billing_operator_reconciliation_required');
      const policy=admission.processingPolicy(operation.locale);
      if(!policy||policy.key!==operation.policy_key||task.payload.policyKey!==policy.key)fail('processing_unavailable');
      if(operation.session_hash&&!liveSession(db,task.ownerId,operation.session_hash,now))fail('unauthenticated',401);}
    return {operation,binding};
  }
  function save(task,work){return transaction(db,()=>{const state=current(task,{cleanup:task.kind==='billing_terminate'});return work(state);});}
  const providerOptions=(operation,signal,suffix='')=>({signal,idempotencyKey:`justup/${operation.id}/${suffix||operation.kind}`});
  async function readCheckout(anchor,binding,signal){
    const session=await client.retrieveCheckout(anchor.resource_id,{signal});
    if(session.id!==anchor.resource_id||ref(session.customer)!==binding.customer_id||session.client_reference_id!==binding.billing_reference
        ||session.metadata?.justup_reference!==binding.billing_reference||session.mode!=='subscription'||!['open','complete','expired'].includes(session.status))fail('billing_evidence_invalid');
    return session;
  }
  // Expires the reader's earlier hosted session, so that at most one can be paid, and makes this operation
  // the current checkout. A completed session is a purchase: it stays current and must be reconciled.
  async function replaceCheckout(task,signal){
    const {operation,binding}=current(task);if(binding.current_checkout_operation_id===operation.id)return;
    const {blocked,open}=currentCheckout(db,binding);if(blocked)fail('billing_operator_reconciliation_required');
    if(open?.resource_id){
      let session=await readCheckout(open,binding,signal);
      if(session.status==='open'){
        // From here on the session may be expired, whatever becomes of this task: its URL is not given out again.
        save(task,()=>db.prepare("UPDATE justup_billing_operations SET status='ambiguous',url=NULL,updated_at=? WHERE id=?").run(now(),open.id));
        try{session=await client.expireCheckout(session.id,providerOptions(operation,signal,`expire:${session.id}`));}
        catch(error){
          // The reader paid first, or only the response was lost. The session itself says which.
          session=await readCheckout(open,binding,signal);if(session.status==='open')throw error;
        }
      }
      if(session.status!=='expired'||ref(session.subscription))fail('billing_reconcile_required',409);
    }else if(open?.resource_kind==='checkout'){
      // The response was lost, so nobody has its URL and it cannot have been paid.
      const sessions=await client.listOpenCheckouts(binding.customer_id,{signal});if(sessions.has_more)fail();
      for(const session of sessions.data){if(ref(session.customer)!==binding.customer_id)fail('billing_evidence_invalid');
        await client.expireCheckout(session.id,providerOptions(operation,signal,`expire:${session.id}`));}
    }
    save(task,({binding:latest})=>{
      if(latest.current_checkout_operation_id!==binding.current_checkout_operation_id)fail('billing_reconcile_required',409);
      if(open)db.prepare("UPDATE justup_billing_operations SET resource_kind='expired_checkout',status='failed',url=NULL,updated_at=? WHERE id=?").run(now(),open.id);
      db.prepare('UPDATE justup_billing_accounts SET current_checkout_operation_id=? WHERE account_id=?').run(operation.id,task.ownerId);
    });
  }
  async function checkout(task,signal) {
    let {operation,binding}=current(task);if(binding.closing_revision>0||liveOwner(db,task.ownerId,now).account_expires_at!==null)fail('billing_termination_pending',409);
    if(operation.expires_at<=now())fail('billing_unavailable');
    const prices=Object.fromEntries(Object.entries(settings.offers).map(([plan,value])=>[plan,value.priceId]));
    const price=await client.retrievePrice(prices[operation.plan],{signal}),offer=stripeOffer(price,{plan:operation.plan,prices});
    if(offer.currency!==settings.offers[operation.plan].currency||offer.amount!==settings.offers[operation.plan].amount)fail('billing_configuration_mismatch');
    ({operation,binding}=current(task));if(binding.closing_revision>0)fail('billing_termination_pending',409);
    if(binding.customer_id){const customer=await client.retrieveCustomer(binding.customer_id,{signal});if(customer.metadata?.justup_reference!==binding.billing_reference)fail('billing_evidence_invalid');}
    if(binding.subscription_id){
      const previous=await client.retrieveSubscription(binding.subscription_id,{signal});
      if(previous.status!=='canceled'||ref(previous.customer)!==binding.customer_id||previous.metadata?.justup_reference!==binding.billing_reference)fail('billing_conflict',409);
      // Retain the canceled binding until the current checkout proves its
      // replacement. Late events cannot become a new ownership generation.
    }
    await replaceCheckout(task,signal);({operation,binding}=current(task));
    if(!binding.customer_id){
      save(task,()=>db.prepare("UPDATE justup_billing_operations SET status='running',resource_kind='customer',updated_at=? WHERE id=?").run(now(),operation.id));
      // Each checkout has its own key, because Stripe repeats a stored failure for the same one. An earlier customer
      // whose creation was not confirmed has no session and cannot be charged.
      const customer=await client.createCustomer(binding.billing_reference,providerOptions(operation,signal,'customer'));
      save(task,({binding:latest})=>latest.closing_revision>0?fail('billing_termination_pending',409):db.prepare('UPDATE justup_billing_accounts SET customer_id=? WHERE account_id=? AND customer_id IS NULL').run(customer.id,task.ownerId));
      binding=accountRow(db,task.ownerId);
    }
    ({operation,binding}=current(task));if(binding.closing_revision>0)fail('billing_termination_pending',409);
    const fields=stripeCheckoutFields({plan:operation.plan,prices,customerId:binding.customer_id,billingReference:binding.billing_reference,
      returnTo:stripeReturnUrl(settings.origin,operation.locale),expiresAt:Math.floor(operation.expires_at/1000),now:now()});
    save(task,()=>db.prepare("UPDATE justup_billing_operations SET status='running',resource_kind='checkout',updated_at=? WHERE id=?").run(now(),operation.id));
    const session=await client.createCheckout(fields,providerOptions(operation,signal));
    if(ref(session.customer)!==binding.customer_id||session.client_reference_id!==binding.billing_reference
        ||session.metadata?.justup_reference!==binding.billing_reference||session.mode!=='subscription'||session.status!=='open'
        ||session.managed_payments?.enabled===true
        ||session.expires_at*1000>operation.expires_at)fail('billing_evidence_invalid');
    const url=stripeHostedUrl('checkout',session.url);
    return save(task,({binding:latest})=>{
      db.prepare('UPDATE justup_billing_operations SET resource_kind=\'checkout\',resource_id=?,url=?,status=?,updated_at=? WHERE id=?')
        .run(session.id,latest.closing_revision>0?null:url,latest.closing_revision>0?'ambiguous':'ready',now(),operation.id);
      return latest.closing_revision>0?{status:'failed',errorCode:'billing_termination_pending'}:{status:'succeeded',output:null};
    });
  }
  async function portal(task,signal) {
    const {operation,binding}=current(task);if(binding.closing_revision>0||!binding.customer_id)fail('billing_termination_pending',409);
    const portalConfig=await client.retrievePortalConfiguration(settings.portalConfigurationId,{signal});
    if(portalConfig.active!==true||portalConfig.features?.subscription_update?.enabled!==false
        ||portalConfig.features?.subscription_cancel?.enabled!==true||portalConfig.features.subscription_cancel.mode!=='at_period_end')fail('billing_configuration_mismatch');
    current(task);const session=await client.createPortal(stripePortalFields({customerId:binding.customer_id,configurationId:settings.portalConfigurationId,returnTo:stripeReturnUrl(settings.origin,operation.locale)}),providerOptions(operation,signal));
    if(session.customer!==binding.customer_id||session.configuration!==settings.portalConfigurationId)fail('billing_evidence_invalid');
    const url=stripeHostedUrl('portal',session.url);
    return save(task,({binding:latest})=>{if(latest.closing_revision>0)fail('billing_termination_pending',409);
      db.prepare("UPDATE justup_billing_operations SET status='ready',url=?,updated_at=? WHERE id=?").run(url,now(),operation.id);return {status:'succeeded',output:null};});
  }
  async function reconcile(task,signal) {
    const {operation,binding}=current(task);if(binding.closing_revision>0)fail('billing_termination_pending',409);
    let subscriptionId=binding.subscription_id,anchorKind='settled_checkout';
    const anchor=binding.current_checkout_operation_id?operationRow(db,task.ownerId,binding.current_checkout_operation_id):null;
    if(binding.current_checkout_operation_id){
      if(!anchor)fail('billing_operator_reconciliation_required');
      if(anchor.kind!=='checkout')fail('billing_evidence_invalid');
      if(anchor.error_code==='billing_operator_reconciliation_required')fail('billing_operator_reconciliation_required');
      if(!anchor.resource_id){
        const anchorTask=anchor.task_id?tasks.get(anchor.account_id,anchor.task_id):null;
        if(anchorTask&&['pending','running'].includes(anchorTask.status))fail('billing_reconcile_required',409);
        anchorKind='unstarted_checkout';
        if(!subscriptionId)return save(task,({binding:latest})=>{
          if(latest.current_checkout_operation_id!==anchor.id)fail('billing_reconcile_required',409);
          db.prepare("UPDATE justup_billing_operations SET resource_kind='unstarted_checkout',status='failed',updated_at=? WHERE id=?").run(now(),anchor.id);
          db.prepare("UPDATE justup_billing_operations SET status='ready',updated_at=? WHERE id=?").run(now(),operation.id);return {status:'succeeded',output:null};
        });
      }else{
        const session=await readCheckout(anchor,binding,signal);
        subscriptionId=ref(session.subscription);
        if(!subscriptionId){
          // An unpaid session leaves the previous subscription as the one that decides access.
          if(session.status!=='complete'&&binding.subscription_id){subscriptionId=binding.subscription_id;anchorKind=session.status==='expired'?'expired_checkout':'checkout';}
          else return save(task,({binding:latest})=>{
            if(latest.current_checkout_operation_id!==anchor.id)fail('billing_reconcile_required',409);
            if(session.status==='expired')db.prepare("UPDATE justup_billing_operations SET resource_kind='expired_checkout',updated_at=? WHERE id=?").run(now(),anchor.id);
            db.prepare("UPDATE justup_billing_operations SET status='ready',updated_at=? WHERE id=?").run(now(),operation.id);return {status:'succeeded',output:null};
          });
        }else if(session.status!=='complete')fail('billing_evidence_invalid');
      }
    }
    else if(binding.subscription_id){/* The recorded subscription decides access, whichever one the event names. */}
    else if(operation.resource_kind==='subscription')subscriptionId=operation.resource_id;
    else if(operation.resource_kind==='invoice'){const invoice=await client.retrieveInvoice(operation.resource_id,{signal});if(ref(invoice.customer)!==binding.customer_id)fail('billing_evidence_invalid');subscriptionId=ref(invoice.parent?.subscription_details?.subscription);}
    else if(operation.resource_kind==='checkout'){const session=await client.retrieveCheckout(operation.resource_id,{signal});if(ref(session.customer)!==binding.customer_id||session.client_reference_id!==binding.billing_reference)fail('billing_evidence_invalid');subscriptionId=ref(session.subscription);if(!subscriptionId)return {status:'succeeded',output:null};}
    else if(operation.resource_kind==='charge'){const charge=await client.retrieveCharge(operation.resource_id,{signal});if(ref(charge.customer)!==binding.customer_id)fail('billing_evidence_invalid');}
    else if(operation.resource_kind==='customer'){
      const values=await client.listLiveSubscriptions(binding.customer_id,{signal});if(values.has_more||values.data.length>1)fail('billing_evidence_invalid');
      if(!values.data.length)return save(task,()=>{
        db.prepare("UPDATE justup_billing_operations SET status='ready',updated_at=? WHERE id=?").run(now(),operation.id);return {status:'succeeded',output:null};});
      subscriptionId=values.data[0].id;
    }
    if(!id(subscriptionId,'sub')||!anchor&&binding.subscription_id&&binding.subscription_id!==subscriptionId)fail('billing_evidence_invalid');
    const localBinding={accountId:task.ownerId,customerId:binding.customer_id,subscriptionId,billingReference:binding.billing_reference,settledInvoiceId:binding.subscription_id===subscriptionId?binding.settled_invoice_id:null};
    let newest=null;
    await ledger.applyBillingEvent({eventId:operation.event_id??`operation:${operation.id}`,accountId:task.ownerId,subscriptionId,
      commit(){const latest=current(task);if(latest.binding.closing_revision>0)fail('billing_termination_pending',409);
        if(latest.binding.current_checkout_operation_id!==binding.current_checkout_operation_id)fail('billing_reconcile_required',409);
        if(anchor)db.prepare("UPDATE justup_billing_operations SET resource_kind=?,status=CASE WHEN ?='unstarted_checkout' THEN 'failed' ELSE status END,updated_at=? WHERE id=?").run(anchorKind,anchorKind,now(),anchor.id);
        // Current checkout ownership supersedes older generations atomically.
        // Their reservations must not revive access or leave a permanent pause.
        db.prepare("UPDATE access_subscriptions SET state_version=state_version+1,status='ended',plan=NULL,reconcile_pending=0 WHERE account_id=? AND subscription_hash<>?").run(task.ownerId,hash(`subscription:${subscriptionId}`));
        db.prepare('UPDATE justup_billing_accounts SET subscription_id=?,settled_invoice_id=?,settled_charge_id=? WHERE account_id=?')
          .run(subscriptionId,newest?.period.invoiceId??localBinding.settledInvoiceId,newest?.chargeId??(binding.subscription_id===subscriptionId?binding.settled_charge_id:null),task.ownerId);return true;},reconcile:async()=>{
      current(task);const subscription=await client.retrieveSubscription(subscriptionId,{signal}),settled=[];
      const approved=Object.values(settings.offers).find(offer=>offer.priceId===subscription.items?.data?.[0]?.price?.id);
      if(!approved||subscription.items.data[0].price.unit_amount!==approved.amount||subscription.items.data[0].price.currency!==approved.currency)fail('billing_configuration_mismatch');
      for(const invoiceId of [...new Set([ref(subscription.latest_invoice),localBinding.settledInvoiceId].filter(Boolean))]){
        const invoice=await client.retrieveInvoice(invoiceId,{signal});if(invoice.status!=='paid')continue;
        const paymentId=invoice.payments?.data?.[0]?.payment?.payment_intent;if(!id(paymentId,'pi'))fail('billing_evidence_invalid');
        const intent=await client.retrievePaymentIntent(paymentId,{signal}),charge=await client.retrieveCharge(ref(intent.latest_charge),{signal});
        const period=stripeSettledPeriod({subscription,invoice,paymentIntent:intent,charge,binding:localBinding,
          prices:Object.fromEntries(Object.entries(settings.offers).map(([plan,offer])=>[plan,offer.priceId])),now:now()});
        settled.push(period);if(!newest||period.paidThroughAt>newest.period.paidThroughAt)newest={period,chargeId:charge.id};
      }
      if(current(task).binding.closing_revision>0)fail('billing_termination_pending',409);
      return stripeEntitlementSnapshot({subscription,settledPeriods:settled,binding:localBinding,
        prices:Object.fromEntries(Object.entries(settings.offers).map(([plan,offer])=>[plan,offer.priceId])),observedAt:now()});
    }});
    return save(task,()=>{db.prepare("UPDATE justup_billing_operations SET status='ready',updated_at=? WHERE id=?").run(now(),operation.id);return {status:'succeeded',output:null};});
  }
  // Cancels everything that charges the customer. The recorded subscription goes first and on its own, so that a
  // failing list cannot keep it running; the first failure is reported once everything has been tried.
  async function stopSubscriptions(task,signal) {
    const {operation,binding}=current(task,{cleanup:true}),live=subscription=>!['canceled','incomplete_expired'].includes(subscription.status);let failure=null;
    async function cancel(subscription){
      if(ref(subscription.customer)!==binding.customer_id)fail('billing_evidence_invalid');
      if(live(subscription))await client.cancelSubscription(subscription.id,providerOptions(operation,signal,`cancel:${subscription.id}`));
    }
    const attempt=async work=>{try{await work();}catch(error){failure??=error;}};
    if(binding.subscription_id)await attempt(async()=>cancel(await client.retrieveSubscription(binding.subscription_id,{signal})));
    await attempt(async()=>{
      const subscriptions=await client.listLiveSubscriptions(binding.customer_id,{signal});
      for(const subscription of subscriptions.data)await attempt(()=>cancel(subscription));
      if(subscriptions.has_more)fail('billing_termination_unavailable');
    });
    if(failure)throw failure;
  }
  async function terminate(task,signal) {
    const {operation,binding}=current(task,{cleanup:true});if(binding.closing_revision<1)fail('billing_termination_pending');
    // The customer is recorded before a session is created, so an account without one can have no subscription.
    if(!binding.customer_id)return save(task,({binding:latest})=>{if(latest.customer_id)fail('billing_termination_pending',409);
      db.prepare('UPDATE justup_billing_accounts SET termination_revision=closing_revision,termination_verified_at=? WHERE account_id=?').run(now(),task.ownerId);
      db.prepare("UPDATE justup_billing_operations SET status='ready',updated_at=? WHERE id=?").run(now(),operation.id);return {status:'succeeded',output:null};});
    await stopSubscriptions(task,signal);
    const unfinished=db.prepare("SELECT 1 FROM justup_billing_operations WHERE account_id=? AND kind='checkout' AND resource_kind='checkout' AND resource_id IS NULL AND status IN ('running','ambiguous') AND expires_at>?").get(task.ownerId,now());
    if(unfinished)fail('billing_termination_pending',409);
    const customer=await client.retrieveCustomer(binding.customer_id,{signal});
    if(customer.metadata?.justup_reference!==binding.billing_reference)fail('billing_evidence_invalid');
    const checkouts=await client.listOpenCheckouts(binding.customer_id,{signal});
    for(const session of checkouts.data){if(ref(session.customer)!==binding.customer_id)fail('billing_evidence_invalid');await client.expireCheckout(session.id,providerOptions(operation,signal,`expire:${session.id}`));}
    if(checkouts.has_more)fail('billing_termination_unavailable');
    // A session paid just before it could be expired has started a subscription.
    await stopSubscriptions(task,signal);
    const openCheckouts=await client.listOpenCheckouts(binding.customer_id,{signal}),liveSubscriptions=await client.listLiveSubscriptions(binding.customer_id,{signal});
    const proof={closureRevision:binding.closing_revision,unresolvedOperations:0,verifiedAt:now(),customer,openCheckouts,liveSubscriptions};
    if(!stripeTerminationReady({closingRevision:binding.closing_revision,proof,binding:{customerId:binding.customer_id,billingReference:binding.billing_reference},now:now()}))fail('billing_termination_pending',409);
    return save(task,({binding:latest})=>{if(latest.closing_revision!==binding.closing_revision)fail('billing_termination_pending',409);
      db.prepare('UPDATE justup_billing_accounts SET termination_revision=closing_revision,termination_verified_at=? WHERE account_id=?').run(now(),task.ownerId);
      db.prepare("UPDATE justup_billing_operations SET status='ready',updated_at=? WHERE id=?").run(now(),operation.id);return {status:'succeeded',output:null};});
  }
  async function runTask(task,{signal}={}) {
    signals.set(task,signal);
    try{
      if(signal?.aborted)fail('task_interrupted');
      const handler={billing_checkout:checkout,billing_portal:portal,billing_reconcile:reconcile,billing_terminate:terminate}[task.kind];
      if(!handler)fail('invalid_input',400);
      const result=await handler(task,signal);if(signal?.aborted)fail('task_interrupted');return result;
    }catch(error){
      const operation=operationRow(db,task.ownerId,task.payload?.operationId);
      // Only a session whose creation was sent and not refused can exist without its id being recorded here.
      const unfinished=operation?.kind==='checkout'&&['running','ambiguous'].includes(operation.status);
      const ambiguous=unfinished&&operation.resource_kind==='checkout'&&(error.refused!==true||operation.resource_id!==null),unstarted=unfinished&&!ambiguous;
      if(operation&&taskActive(tasks,task,now))db.prepare("UPDATE justup_billing_operations SET status=?,resource_kind=CASE WHEN ? THEN 'unstarted_checkout' ELSE resource_kind END,error_code=?,updated_at=? WHERE id=?")
        .run(ambiguous?'ambiguous':'failed',unstarted?1:0,['billing_termination_pending','billing_reconcile_required','billing_operator_reconciliation_required','billing_evidence_invalid','billing_configuration_mismatch','processing_unavailable'].includes(error.code)?error.code:'billing_unavailable',now(),operation.id);
      return {status:'failed',errorCode:['billing_termination_pending','billing_reconcile_required','billing_operator_reconciliation_required','billing_evidence_invalid','billing_configuration_mismatch','processing_unavailable','task_interrupted'].includes(error.code)?error.code:'billing_unavailable'};
    }finally{signals.delete(task);}
  }
  reconcileCompletedTasks();
  return {available:()=>enabled,runTask,kinds:KINDS,taskFinished,reconcileCompletedTasks};
}
