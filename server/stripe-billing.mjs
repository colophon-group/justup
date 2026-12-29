// Stripe billing on the existing API/queue. Provider identifiers and
// hosted URLs stay private; only the queue can contact fixed Stripe endpoints.
import {createHash,randomUUID} from 'node:crypto';
import {createProcessingAdmission} from './processing-admission.mjs';
import {createStripeClient,readStripeSignature,stripeKeyFits,verifyStripeWebhook,STRIPE_API_VERSION} from './account-provider-clients.mjs';
import {PRICES,currentPrice,currentPrices,portalDiffers,recognised,sellable} from './plus-catalogue.mjs';
import {stripeEventReference,stripeReturnUrl,stripeCheckoutFields,stripePortalFields,stripeHostedUrl,
  STRIPE_GIVE_UP_MS,stripeSettledPeriod,stripeRenewalStopped,stripeRequiredStop,stripeSubscriptionLive,stripeNeedsCardsOnly,stripeEntitlementSnapshot,stripeTerminationReady} from './stripe-billing-protocol.mjs';
import {tidy} from './maintenance.mjs';
import {createEntitlements} from './entitlements.mjs';
import {RENEWAL_KINDS,changeRenewal,renewalCancelled,renewalUnderWay,resumeReplaced} from './stripe-renewal.mjs';
import {noDeletionJournal} from './deletion-journal.mjs';
import {refuseUnlessOnSale} from './plus-sales.mjs';
import {problem,transaction} from './store.mjs';
import {TASK_ERROR_CODES,readerAdmission} from './tasks.mjs';
import {createTermsAcceptance} from './terms-acceptance.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
const id=(value,prefix)=>typeof value==='string'&&new RegExp(`^${prefix}_[A-Za-z0-9]{1,128}$`).test(value);
const requestKey=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const ref=value=>typeof value==='string'?value:value?.id;
const fail=(code='billing_unavailable',status=503)=>{throw problem(code,status);};
const iso=value=>value==null?null:new Date(value).toISOString();
// A checkout offered again has at least this long left; one closer to its deadline is replaced.
const CHECKOUT_REUSE_MS=5*60_000;
// How long the queue may take to begin a checkout or a portal page.
const PAGE_WAIT_MS={checkout:31*60_000,portal:5*60_000};
// A session ends 31 minutes after it is first asked for. Stripe asks for 30 minutes to run and accepts slightly
// less, but not 25, so a request whose answer was lost can create nothing once less than this is left.
const CHECKOUT_MS=31*60_000,CHECKOUT_REFUSED_MS=25*60_000;
// When an account's billing state is read again without a webhook: every ten minutes while a checkout is open, a
// minute after a paid period ends and then every fifteen until the renewal settles, and every subscription once a
// day. A failed attempt is repeated after a minute, then after twice as long each time, up to an hour.
const PURCHASE_CHECK_MS=10*60_000,BOUNDARY_MS=60_000,RENEWAL_CHECK_MS=15*60_000,DAILY_MS=24*3_600_000,RETRY_MS=60_000,MAX_RETRY_MS=3_600_000;
// Failures in a row after which the operator hears of an account, once. While Stripe is unreachable every account
// fails, so one of them is named each hour.
const REPORT_AFTER=3,OUTAGE_REPORT_MS=3_600_000;
// Banks take disputes for about four months. A charge is read again weekly meanwhile, a few in one check, in case
// the event was lost. A dispute on a charge not recorded yet is kept a month for the check that records it.
const DISPUTABLE_MS=120*DAILY_MS,CHARGE_READ_MS=7*DAILY_MS,CHARGES_READ=4,UNKNOWN_CHARGE_MS=30*DAILY_MS;
// How many due accounts one poll tries to queue.
const DUE_BATCH=8;
// What a reader can start for their own account: hosted pages in a day, and checks and renewal changes in an hour.
const HOSTED_PAGES={kinds:"'checkout','portal'",most:32,within:DAILY_MS},READER_CHECKS={kinds:"'reconcile'",most:10,within:3_600_000},
  RENEWAL_CHANGES={kinds:"'cancel_renewal','resume_renewal'",most:10,within:3_600_000};
// These operations read the state at Stripe. One that fails is followed by a scheduled check.
const CHECKING_KINDS=['reconcile',...RENEWAL_KINDS];
// The one operation per account that carries these checks. A reader's request key cannot contain a space.
const CHECK_KEY='scheduled check';
const KINDS=['checkout','portal','terminate',...CHECKING_KINDS].map(kind=>`billing_${kind}`);
const BILLING_FAILURES=new Set(['billing_unavailable','billing_termination_pending','billing_operator_reconciliation_required','billing_evidence_invalid','billing_configuration_mismatch','processing_unavailable']);
const RECEIPT_FAILURES=new Set([...BILLING_FAILURES,...TASK_ERROR_CODES]);

export function validateStripeBillingConfig(value,{role='queue'}={}) {
  if(value===undefined||exact(value,['mode'])&&value.mode==='off')return value;
  if(!exact(value,['mode','accountId','portalConfigurationId','origin',role==='api'?'webhookSecret':'apiKey'])
      ||!['test','live'].includes(value.mode)||!id(value.accountId,'acct')||!id(value.portalConfigurationId,'bpc'))fail();
  let origin;try{origin=new URL(value.origin);}catch{fail();}
  if(origin.protocol!=='https:'||origin.origin!==value.origin||origin.username||origin.password||origin.port
      ||!/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value.origin))fail();
  if(role==='api'?!/^whsec_[A-Za-z0-9_]{16,256}$/.test(value.webhookSecret??''):!stripeKeyFits(value.mode,value.apiKey))fail();
  return value;
}
export function stripeBillingFromEnv(env) {
  const mode=env.JUSTUP_STRIPE_MODE;
  if(mode===undefined||mode==='off')return {mode:'off'};
  if(!['test','live'].includes(mode))fail();
  return validateStripeBillingConfig({mode,accountId:env.JUSTUP_STRIPE_ACCOUNT_ID,
    portalConfigurationId:env.JUSTUP_STRIPE_PORTAL_CONFIGURATION_ID,origin:env.JUSTUP_ORIGIN,
    webhookSecret:env.JUSTUP_STRIPE_WEBHOOK_SECRET},{role:'api'});
}
function configurationHash(value,catalogue=PRICES){return hash(JSON.stringify({mode:value.mode,accountId:value.accountId,
  prices:currentPrices(catalogue).map(({plan,currency,amount,interval,lookupKey})=>({plan,currency,amount,interval,lookupKey})),
  portalConfigurationId:value.portalConfigurationId,origin:value.origin}));}
// A database that holds Stripe customers belongs to one mode and one Stripe account.
// Runs in one write transaction when API or queue start with billing on; when off, refuses while any
// billing account has unproven termination without modifying the database.
export function bindStripeScope(db,settings) {
  const mode=settings?.mode??'off';
  if(mode==='off'){
    const open=db.prepare('SELECT 1 FROM justup_billing_accounts WHERE closing_revision<=0 OR termination_revision IS NOT closing_revision OR termination_verified_at IS NULL LIMIT 1').get();
    if(open)throw Object.assign(new Error('Billing accounts are stored, so billing cannot be off. To stop selling, keep billing on and set JUSTUP_PLUS_ON_SALE=false.'),{code:'billing_mode_changed',status:503});
    return;
  }
  transaction(db,()=>{
    const stored=db.prepare('SELECT mode,stripe_account_id FROM justup_billing_scope WHERE id=1').get();
    if(stored?.mode===mode&&stored?.stripe_account_id===settings.accountId)return;
    const hasCustomers=Boolean(db.prepare('SELECT 1 FROM justup_billing_accounts WHERE customer_id IS NOT NULL LIMIT 1').get());
    if(!hasCustomers){
      db.prepare('INSERT INTO justup_billing_scope(id,mode,stripe_account_id) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET mode=excluded.mode,stripe_account_id=excluded.stripe_account_id').run(mode,settings.accountId);
      return;
    }
    if(!stored&&mode==='test'){
      db.prepare('INSERT INTO justup_billing_scope(id,mode,stripe_account_id) VALUES(1,?,?)').run(mode,settings.accountId);
      return;
    }
    const owner=stored?`${stored.mode} ${stored.stripe_account_id}`:'test (unrecorded account)';
    throw Object.assign(new Error(`This database holds customers of Stripe ${owner}.`),{code:'billing_mode_changed',status:503});
  });
}
function initialize(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS justup_billing_accounts(
    account_id TEXT PRIMARY KEY REFERENCES auth_accounts(id) ON DELETE RESTRICT,billing_reference TEXT NOT NULL UNIQUE,
    customer_id TEXT UNIQUE,subscription_id TEXT UNIQUE,settled_invoice_id TEXT,
    locale TEXT NOT NULL,policy_key TEXT NOT NULL,closing_revision INTEGER NOT NULL DEFAULT 0,
    termination_revision INTEGER,termination_verified_at INTEGER,current_checkout_operation_id TEXT,
    next_check_at INTEGER,check_failures INTEGER NOT NULL DEFAULT 0,period_ends_at INTEGER,renewal_stopped INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,cancel_subscription_id TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS justup_billing_operations(
    id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL,request_key TEXT NOT NULL,input_hash TEXT NOT NULL,plan TEXT,
    locale TEXT NOT NULL,policy_key TEXT NOT NULL,session_hash TEXT,
    configuration_hash TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,expires_at INTEGER,
    status TEXT NOT NULL,resource_kind TEXT,resource_id TEXT,url TEXT,error_code TEXT,
    task_id TEXT,attempt INTEGER NOT NULL DEFAULT 0,UNIQUE(account_id,kind,request_key)) STRICT;
    CREATE TABLE IF NOT EXISTS justup_billing_charges(
    charge_id TEXT PRIMARY KEY,account_id TEXT REFERENCES auth_accounts(id) ON DELETE RESTRICT,subscription_id TEXT,
    recorded_at INTEGER NOT NULL,read_at INTEGER NOT NULL,dispute_reported INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE INDEX IF NOT EXISTS justup_billing_charges_account ON justup_billing_charges(account_id);
    CREATE TABLE IF NOT EXISTS justup_billing_restore(id INTEGER PRIMARY KEY CHECK(id=1),
    state TEXT NOT NULL CHECK(state IN ('pending','checked','skipped')),updated_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS justup_billing_unknown_customers(customer_id TEXT PRIMARY KEY,reported_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS justup_billing_scope(id INTEGER PRIMARY KEY CHECK(id=1),
    mode TEXT NOT NULL CHECK(mode IN ('test','live')),stripe_account_id TEXT NOT NULL) STRICT;`);
  // Accounts from before checks were scheduled are checked at once.
  const scheduled=()=>db.prepare('PRAGMA table_info(justup_billing_accounts)').all().some(column=>column.name==='next_check_at');
  if(!scheduled())transaction(db,()=>{if(!scheduled())db.exec(`ALTER TABLE justup_billing_accounts ADD COLUMN next_check_at INTEGER;
    ALTER TABLE justup_billing_accounts ADD COLUMN check_failures INTEGER NOT NULL DEFAULT 0;
    UPDATE justup_billing_accounts SET next_check_at=0;`);});
  // So are those from before the renewal was recorded, which the check fills in.
  const renewing=()=>db.prepare('PRAGMA table_info(justup_billing_accounts)').all().some(column=>column.name==='cancel_requested');
  if(!renewing())transaction(db,()=>{if(!renewing())db.exec(`ALTER TABLE justup_billing_accounts ADD COLUMN period_ends_at INTEGER;
    ALTER TABLE justup_billing_accounts ADD COLUMN renewal_stopped INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE justup_billing_accounts ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE justup_billing_accounts ADD COLUMN cancel_subscription_id TEXT;
    UPDATE justup_billing_accounts SET next_check_at=0 WHERE closing_revision=0;`);});
  db.exec('CREATE INDEX IF NOT EXISTS justup_billing_accounts_check ON justup_billing_accounts(next_check_at)');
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
function liveOwner(db,owner){return db.prepare('SELECT id FROM auth_accounts WHERE id=?').get(owner);}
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
const waitingCheck=(db,owner)=>db.prepare(`SELECT * FROM justup_billing_operations WHERE account_id=? AND kind='reconcile' AND status='pending'
  AND EXISTS(SELECT 1 FROM justup_tasks WHERE justup_tasks.id=task_id AND justup_tasks.status='pending')`).get(owner);
const sessionMayAppear=(db,owner,at)=>Boolean(db.prepare(`SELECT 1 FROM justup_billing_operations WHERE account_id=? AND kind='checkout'
  AND resource_kind='checkout' AND resource_id IS NULL AND status IN ('running','ambiguous') AND expires_at>?`).get(owner,at+CHECKOUT_REFUSED_MS));
function requestCheck(db,owner,at){db.prepare('UPDATE justup_billing_accounts SET next_check_at=min(coalesce(next_check_at,?),?) WHERE account_id=?').run(at,at,owner);}
// The latest change of the renewal, if that was a cancellation and the account has used up its changes.
function repeatedCancellation(db,owner,at){
  const {kinds,most,within}=RENEWAL_CHANGES,changes=db.prepare(`SELECT * FROM justup_billing_operations WHERE account_id=? AND kind IN (${kinds}) AND created_at>? ORDER BY created_at DESC,rowid DESC`).all(owner,at-within);
  return changes.length>=most&&changes[0].kind==='cancel_renewal'?changes[0]:null;
}
function retryCheck(db,owner,at,reason,unresolved){
  const failures=(accountRow(db,owner)?.check_failures??0)+1;
  requestCheck(db,owner,at+Math.min(RETRY_MS*2**Math.min(failures-1,10),MAX_RETRY_MS));
  db.prepare('UPDATE justup_billing_accounts SET check_failures=? WHERE account_id=?').run(failures,owner);
  unresolved(owner,failures,reason,at);
}
// Writes what an operator has to settle for an account: at once for another reason, and each day while it lasts, because the log
// is deleted within a week. Success does not reset the day. Each process remembers this alone, so a restart writes it once more.
// The operator mail (deploy/host/alert.mjs) forgets an account in less than a day, so that it tells each daily line.
function createDailyReport(report){
  const told=new Map();
  return (event,at)=>{
    for(const [accountId,last] of told)if(Math.abs(at-last.at)>=DAILY_MS)told.delete(accountId);
    const last=told.get(event.accountId);if(last&&last.reason===event.reason)return false;
    told.set(event.accountId,{reason:event.reason,at});tell(report,event);return true;
  };
}
function createUnresolvedReport(report){
  const tellDaily=createDailyReport(report);let outageAt=-Infinity;
  return (accountId,failures,reason,at)=>{
    if(failures<REPORT_AFTER||reason==='billing_unavailable'&&Math.abs(at-outageAt)<OUTAGE_REPORT_MS)return;
    if(tellDaily({event:'billing_check_unresolved',accountId,reason},at)&&reason==='billing_unavailable')outageAt=at;
  };
}
function tell(report,event){try{report(event);}catch{ /* Reporting cannot stop billing. */ }}
// The shared queue has no place, or none left for this account.
const queueRefused=error=>error?.status===429;
// An operation whose task has ended without recording an outcome (the runner stopped) will never get one. A
// checkout that had begun to create a session at Stripe keeps its evidence for the next checkout to settle; a check
// is repeated.
function settleInterrupted(db,at,unresolved){
  const lost=db.prepare(`SELECT id,account_id,kind FROM justup_billing_operations WHERE kind<>'terminate' AND status IN ('pending','running')
    AND NOT EXISTS(SELECT 1 FROM justup_tasks WHERE justup_tasks.id=task_id AND justup_tasks.status IN ('pending','running'))`).all();
  if(lost.length)transaction(db,()=>{for(const row of lost){
    const settled=db.prepare(`UPDATE justup_billing_operations SET error_code=coalesce(error_code,'billing_unavailable'),updated_at=?,
      status=CASE WHEN kind='checkout' AND status='running' AND resource_kind='checkout' THEN 'ambiguous' ELSE 'failed' END WHERE id=? AND status IN ('pending','running')`).run(at,row.id);
    if(settled.changes&&CHECKING_KINDS.includes(row.kind))retryCheck(db,row.account_id,at,'task_interrupted',unresolved);
  }});
}
// The hashes of the subscriptions that are not over, as `access.subscribed` counts them: one whose paid time is over after a
// cancellation is not among them.
const openSubscriptions=(db,owner,at)=>db.prepare("SELECT subscription_hash FROM access_subscriptions WHERE account_id=? AND status<>'ended' AND NOT(status='cancelled' AND coalesce(paid_through_at,0)<=?)").all(owner,at).map(row=>row.subscription_hash);
// Why the reader cannot buy: a subscription still exists. Its own rows say so; a free period gives access without one.
function purchaseObstacle(db,owner,at){
  const rows=db.prepare('SELECT status,paid_through_at FROM access_subscriptions WHERE account_id=?').all(owner);
  if(rows.some(row=>row.status==='past_due'))return 'billing_payment_due';
  return rows.some(row=>['unknown','active'].includes(row.status)||row.status==='cancelled'&&row.paid_through_at>at)?'billing_conflict':null;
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
// Once an account is closed it can start nothing at Stripe, so the proof holds until a restore withdraws it.
function terminationProven(binding){return binding?.closing_revision>0&&binding.termination_revision===binding.closing_revision&&binding.termination_verified_at!==null;}
function enqueue(db,tasks,operation,now,admission=null) {
  if(operation.task_id&&['pending','running'].includes(tasks.get(operation.account_id,operation.task_id)?.status))return;
  // A terminal cleanup receipt must be observed and released through the API's
  // protected transaction before a retry can replace its canonical pointer.
  if(operation.kind==='terminate'&&operation.task_id&&db.prepare('SELECT 1 FROM justup_tasks WHERE id=?').get(operation.task_id))return;
  if(operation.task_id)tasks.delete(operation.account_id,operation.task_id);
  const attempt=operation.attempt+1,task=tasks.enqueue({ownerId:operation.account_id,kind:`billing_${operation.kind}`,
    requestKey:`${operation.id}:${attempt}`,admission,payload:{operationId:operation.id,locale:operation.locale,policyKey:operation.policy_key},
    ownerLimit:operation.kind!=='terminate'&&operation.request_key!==CHECK_KEY});
  db.prepare("UPDATE justup_billing_operations SET task_id=?,attempt=?,status='pending',updated_at=?,error_code=NULL WHERE id=?").run(task.id,attempt,now(),operation.id);
}
function insertOperation(db,tasks,{owner,kind,key,inputHash,plan=null,locale,policyKey,sessionHash=null,configHash,expiresAt=null,admission=null},now) {
  // The termination and the scheduled check are one reusable operation each and outside the reader's limits, which
  // count one account alone: nobody can use up another account's. All obey the shared task queue limits.
  if(kind==='terminate'){if(db.prepare("SELECT 1 FROM justup_billing_operations WHERE account_id=? AND kind='terminate'").get(owner))fail('billing_conflict',409);}
  else if(key!==CHECK_KEY&&kind!=='cancel_renewal'){
    const {kinds,most,within}=kind==='reconcile'?READER_CHECKS:RENEWAL_KINDS.includes(kind)?RENEWAL_CHANGES:HOSTED_PAGES;
    const {n,oldest}=db.prepare(`SELECT count(*) n,min(created_at) oldest FROM justup_billing_operations WHERE account_id=? AND kind IN (${kinds}) AND request_key<>? AND created_at>?`).get(owner,CHECK_KEY,now()-within);
    if(n>=most)throw Object.assign(problem('rate_limit',429),{retryAfter:Math.max(1,Math.ceil((oldest+within-now())/1000))});
  }
  const identifier=randomUUID();
  db.prepare(`INSERT INTO justup_billing_operations(id,account_id,kind,request_key,input_hash,plan,locale,policy_key,session_hash,
    configuration_hash,created_at,updated_at,expires_at,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`)
    .run(identifier,owner,kind,key,inputHash,plan,locale,policyKey,sessionHash,configHash,now(),now(),expiresAt);
  const operation=operationRow(db,owner,identifier);
  try{enqueue(db,tasks,operation,now,admission);}catch(error){if(!['terminate','cancel_renewal'].includes(kind)||!queueRefused(error))throw error;}
  return operationRow(db,owner,identifier);
}

// A customer without an account is reported again after this long, if Stripe still sends events for it.
const UNKNOWN_CUSTOMER_MS=30*86_400_000;
// These can follow a deletion or an operator's refund and charge nobody.
const CLOSING_EVENTS=['customer.subscription.deleted','checkout.session.expired','invoice.voided','invoice.marked_uncollectible','charge.refunded'];

export function createStripeBillingApi({db,tasks,config={},now=Date.now,terms=createTermsAcceptance({db,config,now}),availability=()=>false,processingAvailability,recordDeletion=noDeletionJournal,report=()=>{},bindScope=true}={}) {
  initialize(db);const settings=validateStripeBillingConfig(config.stripeBilling,{role:'api'}),mode=settings?.mode??'off',configured=mode!=='off';
  if(configured&&settings.origin!==config.allowedOrigin)fail();
  if(bindScope)bindStripeScope(db,settings);
  const admission=createProcessingAdmission({db,config,now,availability:processingAvailability});
  const unresolved=createUnresolvedReport(report);
  const enabled=()=>{try{return configured&&availability()===true;}catch{return false;}};
  function current(ctx,{cleanup=false}={}) {
    const owner=liveOwner(db,ctx.accountId);
    if(!owner||!liveSession(db,ctx.accountId,ctx.sessionHash,now))fail('unauthenticated',401);
    if(!cleanup&&!admission.processingPolicy(ctx.interfaceLocale))fail('policy_unavailable',503);
    return owner;
  }
  function view(operation) {
    const binding=accountRow(db,operation.account_id),closing=binding?.closing_revision>0;
    const awaitingTermination=operation.kind==='terminate'&&(!terminationProven(binding)||hasTerminationReceipt(db,operation.account_id));
    const allowed=operation.kind==='terminate'||enabled()&&admission.processingPolicy(operation.locale)?.key===operation.policy_key&&operation.configuration_hash===configurationHash(settings);
    const ready=operation.status==='ready'&&!awaitingTermination&&allowed&&(!closing||operation.kind==='terminate')&&(operation.expires_at==null||operation.expires_at>now());
    const pending=awaitingTermination&&operation.status==='ready'||['pending','running'].includes(operation.status)||operation.error_code==='billing_operator_reconciliation_required';
    return {id:operation.id,kind:operation.kind,status:ready?'ready':pending?'pending':'failed',
      url:ready&&operation.url?operation.url:null,expiresAt:iso(operation.expires_at),retryAfterMs:ready||operation.error_code==='billing_operator_reconciliation_required'?null:5000,
      error:operation.error_code||!allowed?{code:operation.error_code??'processing_unavailable',retryable:operation.error_code!=='billing_operator_reconciliation_required'}:null};
  }
  function cleanup() {
    settleInterrupted(db,now(),unresolved);
    const unclaimed=db.prepare('SELECT charge_id FROM justup_billing_charges WHERE account_id IS NULL AND recorded_at<?').all(now()-UNKNOWN_CHARGE_MS);
    const expired=db.prepare('SELECT id FROM justup_billing_operations WHERE url IS NOT NULL AND expires_at<=?').all(now());
    const old=db.prepare("SELECT id FROM justup_billing_operations WHERE kind<>'terminate' AND status IN ('ready','failed') AND updated_at<CASE WHEN kind='reconcile' THEN ? ELSE ? END AND id NOT IN (SELECT current_checkout_operation_id FROM justup_billing_accounts WHERE current_checkout_operation_id IS NOT NULL)").all(now()-READER_CHECKS.within,now()-DAILY_MS);
    const receipts=db.prepare("SELECT id,account_id FROM justup_billing_operations WHERE kind='terminate' AND resource_kind='termination_receipt' AND task_id IS NOT NULL LIMIT 96").all();
    if(!unclaimed.length&&!expired.length&&!old.length&&!receipts.length)return;
    transaction(db,()=>{
      for(const row of unclaimed)db.prepare('DELETE FROM justup_billing_charges WHERE charge_id=?').run(row.charge_id);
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
    if(added)tell(report,{event:'stripe_customer_unknown',customerId});
  }
  // A backup can hold a subscription that has since ended or been refunded. Its access waits until a check has read
  // the current state; the queue checks every account, and finishes the deletions the backup had begun.
  function pauseRestoredSubscriptions() {
    return transaction(db,()=>{
      const paused=db.prepare("UPDATE access_subscriptions SET state_version=state_version+1,status='unknown',reconcile_pending=1 WHERE status<>'ended'").run().changes;
      db.exec('UPDATE justup_billing_accounts SET next_check_at=0,check_failures=0');
      // Subscriptions bought since the backup are missing here; restored-billing.mjs compares with Stripe before the API opens.
      db.prepare("INSERT OR REPLACE INTO justup_billing_restore VALUES(1,'pending',?)").run(now());
      return paused;
    });
  }
  function start(ctx,kind) {
    // A cancellation is accepted whenever billing is configured, and waits for the queue. Everything else can lead to a charge.
    const cancel=kind==='cancel_renewal';current(ctx,{cleanup:cancel});if(kind==='checkout')refuseUnlessOnSale(config);if(cancel?!configured:!enabled())fail();
    const {acceptance,...input}=ctx.body??{},required=kind==='checkout'?['plan','requestKey']:['requestKey'];
    if(acceptance!==undefined&&(kind!=='checkout'||acceptance?.locale!==ctx.interfaceLocale)||!exact(input,required)||!requestKey(ctx.body.requestKey)||kind==='checkout'&&!['weekly','monthly'].includes(ctx.body.plan))fail('invalid_input',400);
    const notices=acceptance===undefined?null:terms.declared(acceptance);
    const fingerprint=hash(JSON.stringify({kind,plan:ctx.body.plan??null})),policy=admission.processingPolicy(ctx.interfaceLocale),renewal=RENEWAL_KINDS.includes(kind);
    return transaction(db,()=>{
      current(ctx,{cleanup:cancel});const prior=db.prepare('SELECT * FROM justup_billing_operations WHERE account_id=? AND kind=? AND request_key=?').get(ctx.accountId,kind,ctx.body.requestKey);
      if(prior){if(prior.input_hash!==fingerprint)fail('idempotency_conflict',409);return prior;}
      let binding=accountRow(db,ctx.accountId);
      if(binding?.closing_revision>0)fail('billing_termination_pending',409);
      const checkout=kind==='checkout'?currentCheckout(db,binding):null;
      if(checkout?.blocked)fail('billing_pending',409);
      const obstacle=kind==='checkout'?purchaseObstacle(db,ctx.accountId,now()):null;if(obstacle)fail(obstacle,409);
      // Nothing was ever asked of Stripe for this account, so there is nothing to check.
      if(kind==='reconcile'&&!binding?.customer_id)return {id:randomUUID(),account_id:ctx.accountId,kind,status:'ready',locale:ctx.interfaceLocale,policy_key:policy.key,configuration_hash:configurationHash(settings),url:null,expires_at:null,error_code:null};
      if(kind!=='checkout'&&!binding?.customer_id)fail('billing_unavailable',503);
      // The access row decides, also before a first check has linked the subscription to the account.
      const open=renewal?openSubscriptions(db,ctx.accountId,now()):[];if(renewal&&!open.length)fail('billing_subscription_ended',409);
      if(['checkout','portal'].includes(kind)&&db.prepare("SELECT 1 FROM justup_billing_operations WHERE account_id=? AND kind IN ('checkout','portal') AND status IN ('pending','running')").get(ctx.accountId))fail('billing_pending',409);
      // The reader's last word on the renewal. A cancellation holds until Stripe has it, whatever becomes of this operation.
      // It names its subscription, so that it never reaches another one. After a purchase whose first check has not
      // succeeded, the linked one is the one before, or none: the wish then takes the first one that is linked.
      if(renewal)db.prepare('UPDATE justup_billing_accounts SET cancel_requested=?,cancel_subscription_id=? WHERE account_id=?')
        .run(cancel?1:0,cancel&&open.includes(hash(`subscription:${binding.subscription_id}`))?binding.subscription_id:null,ctx.accountId);
      // A check that has not started yet will read the same state as another one.
      const waiting=kind==='reconcile'?waitingCheck(db,ctx.accountId):renewal?renewalUnderWay(db,ctx.accountId,kind):null;if(waiting)return waiting;
      // Buying needs the current Terms: accepted before, or with this request.
      if(kind==='checkout'){if(notices)terms.record(ctx.accountId,notices);if(!terms.accepted(ctx.accountId))fail('terms_acceptance_required',409);}
      if(kind==='cancel_renewal'){
        // A cancellation is never refused by the limit. Above it, another press gets the last one and the account is checked now.
        const last=repeatedCancellation(db,ctx.accountId,now());if(last){requestCheck(db,ctx.accountId,now());return last;}
      }
      if(!binding){db.prepare('INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES(?,?,?,?)').run(ctx.accountId,randomUUID(),ctx.interfaceLocale,policy.key);binding=accountRow(db,ctx.accountId);}
      // Only a cancellation gets here without a current policy; it keeps the account's last one.
      if(policy)db.prepare('UPDATE justup_billing_accounts SET locale=?,policy_key=? WHERE account_id=?').run(ctx.interfaceLocale,policy.key,ctx.accountId);
      // Both are about the subscription before this purchase.
      if(kind==='checkout')db.prepare('UPDATE justup_billing_accounts SET cancel_requested=0,cancel_subscription_id=NULL,renewal_stopped=0 WHERE account_id=?').run(ctx.accountId);
      const operation=insertOperation(db,tasks,{owner:ctx.accountId,kind,key:ctx.body.requestKey,inputHash:fingerprint,plan:ctx.body.plan??null,
        locale:policy?ctx.interfaceLocale:binding.locale,policyKey:policy?.key??binding.policy_key,
        // Signing out does not take back a change of the renewal, and its operation carries no URL.
        sessionHash:renewal?null:ctx.sessionHash,configHash:configurationHash(settings),
        expiresAt:CHECKING_KINDS.includes(kind)?null:now()+PAGE_WAIT_MS[kind],admission:readerAdmission(ctx)},now);
      // An open session keeps its place as the current checkout until the queue has expired it at Stripe.
      if(checkout&&!checkout.open)db.prepare('UPDATE justup_billing_accounts SET current_checkout_operation_id=? WHERE account_id=?').run(operation.id,ctx.accountId);
      return operation;
    });
  }
  // An operator has no session of the account (delete-account.mjs).
  function prepareDeletion({accountId,token,byOperator=false}) {
    const confirmed=()=>byOperator?liveOwner(db,accountId)??fail('not_found',404):current({accountId,sessionHash:hash(token),interfaceLocale:'en'},{cleanup:true});
    confirmed();
    tidy(cleanup);
    let binding=accountRow(db,accountId);if(!binding)return true;
    if(terminationProven(binding)&&!hasTerminationReceipt(db,accountId))return true;
    if(!enabled())fail('billing_termination_unavailable',503);
    transaction(db,()=>{
      confirmed();binding=accountRow(db,accountId);
      if(binding.closing_revision===0){
        // The reader is told that the deletion finishes by itself, so a restored backup has to know of it too.
        recordDeletion('account_closing',accountId);
        db.prepare('UPDATE justup_billing_accounts SET closing_revision=1,termination_revision=NULL,termination_verified_at=NULL,next_check_at=NULL,check_failures=0 WHERE account_id=?').run(accountId);
        db.prepare('UPDATE justup_billing_operations SET url=NULL WHERE account_id=?').run(accountId);}
      binding=accountRow(db,accountId);
      let operation=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind='terminate' ORDER BY created_at DESC LIMIT 1").get(accountId);
      if(operation){
        const task=operation.task_id?tasks.get(accountId,operation.task_id):null;
        const active=task&&['pending','running'].includes(task.status);
        if(!active&&Math.max(operation.updated_at,task?Date.parse(task.updatedAt):0)+5000<=now()){
          try{enqueue(db,tasks,operation,now);}catch(error){if(!queueRefused(error))throw error;requestCheck(db,accountId,now()+RETRY_MS);}
        }return;}
      const inserted=insertOperation(db,tasks,{owner:accountId,kind:'terminate',key:`termination:${binding.closing_revision}`,inputHash:hash(`termination:${binding.closing_revision}`),
        locale:binding.locale,policyKey:binding.policy_key,configHash:configurationHash(settings)},now);
      // Without a place in the queue the scheduled attempts take over.
      if(!inserted.task_id)requestCheck(db,accountId,now()+RETRY_MS);
    });
    fail('billing_termination_pending',409);
  }
  // True from a confirmed deletion until the account is gone.
  const deletionConfirmed=accountId=>accountRow(db,accountId)?.closing_revision>0;
  // Closes the account of a restored backup again. The queue then ends its billing, and the API deletes it.
  function replayClosing(owner){
    if(!liveOwner(db,owner)||accountRow(db,owner)?.closing_revision>0)return;
    if(!accountRow(db,owner))db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES(?,?,'en','')").run(owner,randomUUID());
    db.prepare('UPDATE justup_billing_accounts SET closing_revision=1,termination_revision=NULL,termination_verified_at=NULL,next_check_at=NULL,check_failures=0 WHERE account_id=?').run(owner);
    const {locale,policy_key:policyKey}=accountRow(db,owner);
    insertOperation(db,tasks,{owner,kind:'terminate',key:'termination:1',inputHash:hash('termination:1'),locale,policyKey,configHash:''},now);
    requestCheck(db,owner,now()+RETRY_MS);
  }
  function assertDeletionReady(owner) {
    const binding=accountRow(db,owner);if(!binding)return;
    if(!terminationProven(binding)||hasTerminationReceipt(db,owner))fail('billing_termination_pending',409);
  }
  // Accounts whose confirmed deletion waits for nothing but the deletion itself.
  function terminatedAccounts(){return db.prepare(`SELECT account_id FROM justup_billing_accounts WHERE closing_revision>0 AND termination_revision=closing_revision
    AND termination_verified_at IS NOT NULL ORDER BY termination_verified_at LIMIT 32`).all().map(row=>row.account_id).filter(owner=>!hasTerminationReceipt(db,owner));}
  // A deletion that waits for Stripe for longer than a day is told to the operator each day. When the end of the
  // subscription is proven, only the deletion itself can fail, which maintenance reports.
  const tellOverdue=createDailyReport(report);
  function reportOverdue(){for(const {account_id:accountId} of db.prepare(`SELECT o.account_id FROM justup_billing_operations o JOIN justup_billing_accounts a ON a.account_id=o.account_id
    WHERE o.kind='terminate' AND o.created_at<=? AND (a.termination_verified_at IS NULL OR a.termination_revision IS NOT a.closing_revision)`).all(now()-DAILY_MS))
    tellOverdue({event:'account_deletion_overdue',accountId},now());}
  function deleteAccountData(owner){if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='auth_accounts' AND type='table'").get())return;
    for(const table of ['justup_billing_charges','justup_billing_operations'])db.prepare(`DELETE FROM ${table} WHERE account_id=?`).run(owner);
    db.prepare('DELETE FROM justup_billing_accounts WHERE account_id=?').run(owner);}
  // Refuses a header that signs nothing, before the body is read.
  const checkWebhook=signature=>{readStripeSignature(signature,now);};
  function handleWebhook({body,signature}) {
    if(!configured)fail();
    const event=verifyStripeWebhook({body,signature,secret:settings.webhookSecret,mode,now});
    if(event.api_version!==STRIPE_API_VERSION)fail('invalid_provider_signature',400);
    const reference=stripeEventReference(event,{accountId:settings.accountId,mode});if(!reference)return {status:200,body:{received:true}};
    // The event only says that something changed: the queue reads the current state at Stripe. Repeated, late and
    // unordered events therefore cost at most one more check. A dispute on an unknown charge is kept, because it can
    // arrive before the check that records the charge.
    if(reference.customerId&&!CLOSING_EVENTS.includes(event.type)&&!db.prepare('SELECT 1 FROM justup_billing_accounts WHERE customer_id=?').get(reference.customerId))reportUnknownCustomer(reference.customerId);
    if(!reference.customerId&&!reference.chargeId){tell(report,{event:'dispute_without_charge',type:event.type});return {status:200,body:{received:true}};}
    transaction(db,()=>{
      if(reference.chargeId)db.prepare(`INSERT INTO justup_billing_charges(charge_id,recorded_at,read_at,dispute_reported) VALUES(?,?,0,1)
        ON CONFLICT(charge_id) DO UPDATE SET dispute_reported=1`).run(reference.chargeId,now());
      db.prepare(`UPDATE justup_billing_accounts SET next_check_at=? WHERE closing_revision=0
        AND (customer_id=? OR account_id=(SELECT account_id FROM justup_billing_charges WHERE charge_id=?))`).run(now(),reference.customerId,reference.chargeId);
    });
    return {status:200,body:{received:true}};
  }
  function handleBilling(ctx) {
    if(!ctx.path.startsWith('/account/billing'))return null;
    if([...ctx.url.searchParams].length)fail('invalid_query',400);tidy(cleanup);current(ctx,{cleanup:ctx.method==='GET'||ctx.method==='POST'&&ctx.path==='/account/billing/cancel-renewal'});
    if(ctx.method==='GET'&&ctx.path==='/account/billing'){
      const binding=accountRow(db,ctx.accountId),available=enabled()&&Boolean(admission.processingPolicy(ctx.interfaceLocale)),closing=Boolean(binding?.closing_revision>0);
      const operation=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind='terminate' ORDER BY created_at DESC LIMIT 1").get(ctx.accountId);
      const active=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind IN ('checkout','portal') ORDER BY created_at DESC,id DESC LIMIT 1").get(ctx.accountId);
      const activeCheckout=active?.kind==='checkout'&&active.expires_at>now()&&['pending','running'].includes(active.status);
      return {status:200,body:{billing:{available,mode:configured?mode:null,offers:configured?['weekly','monthly'].map(plan=>currentPrice(plan)).map(({plan,currency,amount,interval})=>({plan,currency,amount,interval})):[],
        closing,cancelling:binding?.cancel_requested===1,canCheckout:available&&config.plusOnSale===true&&!closing&&!activeCheckout&&!currentCheckout(db,binding).blocked&&!purchaseObstacle(db,ctx.accountId,now()),
        canManage:available&&!closing&&Boolean(binding?.customer_id),operation:active?view(active):null,termination:operation?view(operation):null}}};
    }
    const match=/^\/account\/billing\/operations\/([a-f0-9-]{36})$/.exec(ctx.path);
    if(ctx.method==='GET'&&match){const operation=operationRow(db,ctx.accountId,match[1]);if(!operation)return fail('not_found',404);return {status:200,body:{operation:view(operation)}};}
    if(ctx.method==='POST'&&ctx.path==='/account/billing/checkout')return {status:202,body:{operation:view(start(ctx,'checkout'))}};
    if(ctx.method==='POST'&&ctx.path==='/account/billing/manage')return {status:202,body:{operation:view(start(ctx,'portal'))}};
    if(ctx.method==='POST'&&ctx.path==='/account/billing/reconcile')return {status:202,body:{operation:view(start(ctx,'reconcile'))}};
    if(ctx.method==='POST'&&ctx.path==='/account/billing/cancel-renewal')return {status:202,body:{operation:view(start(ctx,'cancel_renewal'))}};
    if(ctx.method==='POST'&&ctx.path==='/account/billing/resume-renewal')return {status:202,body:{operation:view(start(ctx,'resume_renewal'))}};
    fail('not_found',404);
  }
  return {name:'billing',stripeBilling:true,receivesWebhooks:configured,handleBilling,checkWebhook,handleWebhook,prepareDeletion,deletionConfirmed,assertDeletionReady,terminatedAccounts,deleteAccountData,replayDeletion:{account_closing:replayClosing},pauseRestoredSubscriptions,cleanup:()=>{cleanup();db.prepare('DELETE FROM justup_billing_unknown_customers WHERE reported_at<=?').run(now()-UNKNOWN_CUSTOMER_MS);reportOverdue();},
    capabilities:()=>({billing:enabled(),cancelRenewal:configured}),refreshAvailability:admission.refreshAvailability};
}

export function createStripeBillingRunner({db,tasks,config={},now=Date.now,client,report=()=>{},catalogue=PRICES}={}) {
  initialize(db);const settings=validateStripeBillingConfig(config.stripeBilling),mode=settings?.mode??'off',enabled=mode!=='off';
  bindStripeScope(db,settings);
  if(enabled)client??=createStripeClient({mode,apiKey:settings.apiKey,accountId:settings.accountId});
  const admission=createProcessingAdmission({db,config,now});
  const ledger=enabled?createEntitlements({db,now,billingEventVerifier:event=>event}):null;
  const signals=new WeakMap(),unresolved=createUnresolvedReport(report);
  // Subscriptions named since the start. Stripe keeps charging one in its currency after conversion is switched off,
  // so each payment would be told again.
  const localCurrency=new Set();
  function observeReceipt(receipt){
    const state=terminationReceipt(db,receipt);if(!state)return false;
    const outcome=terminationOutcome(receipt,state);if(!outcome)return false;
    if(absorbedTermination(db,receipt))return true;
    // Only bounded status and the receipt identity are absorbed here. Original
    // provider keys, mutation times and uncertain checkout evidence stay owned.
    db.prepare("UPDATE justup_billing_operations SET status=?,error_code=?,resource_kind='termination_receipt',resource_id=?,updated_at=max(updated_at,?) WHERE id=? AND task_id=?")
      .run(outcome.status,outcome.error,receipt.id,Date.parse(receipt.updatedAt),state.operation.id,receipt.id);
    if(outcome.status==='failed')retryCheck(db,receipt.ownerId,now(),outcome.error,unresolved);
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
    if(!enabled||!operation||!binding||!liveOwner(db,task.ownerId)||operation.task_id!==task.id||task.kind!==`billing_${operation.kind}`
        ||task.payload.locale!==operation.locale||task.payload.policyKey!==operation.policy_key||!taskActive(tasks,task,now)
        )fail('processing_unavailable');
    if(!cleanup){if(operation.configuration_hash!==configurationHash(settings,catalogue))fail('processing_unavailable');
      if(operation.error_code==='billing_operator_reconciliation_required')fail('billing_operator_reconciliation_required');
      const policy=admission.processingPolicy(operation.locale);
      if(!policy||policy.key!==operation.policy_key||task.payload.policyKey!==policy.key)fail('processing_unavailable');
      if(operation.session_hash&&!liveSession(db,task.ownerId,operation.session_hash,now))fail('unauthenticated',401);}
    return {operation,binding};
  }
  function save(task,work){return transaction(db,()=>{const state=current(task,{cleanup:task.kind==='billing_terminate'});return work(state);});}
  // Each attempt has its own keys, because Stripe repeats a stored failure for the same one.
  const providerOptions=(operation,signal,suffix='')=>({signal,idempotencyKey:`justup/${operation.id}/${operation.attempt}/${suffix||operation.kind}`});
  // Makes sure that nothing of an ended subscription is collected any more. More than one invoice can be unpaid.
  async function stopInvoices(subscription,operation,signal){
    const invoices=await client.listUnpaidInvoices(subscription.id,{signal});if(invoices.has_more)fail();
    for(const invoice of invoices.data){if(ref(invoice.customer)!==ref(subscription.customer))fail('billing_evidence_invalid');
      await client.stopInvoice(invoice,providerOptions(operation,signal,`invoice:${invoice.id}`));}
  }
  async function readCheckout(anchor,binding,signal){
    const session=await client.retrieveCheckout(anchor.resource_id,{signal});
    if(session.id!==anchor.resource_id||ref(session.customer)!==binding.customer_id||session.client_reference_id!==binding.billing_reference
        ||session.metadata?.justup_reference!==binding.billing_reference||session.mode!=='subscription'||!['open','complete','expired'].includes(session.status))fail('billing_evidence_invalid');
    return session;
  }
  // Makes this operation the current checkout. It takes the reader's open session over if that is the same purchase,
  // which finishes the operation, and expires any other, so that at most one can be paid. A completed session is a purchase: it stays current and must be reconciled.
  async function replaceCheckout(task,signal){
    const {operation,binding}=current(task);if(binding.current_checkout_operation_id===operation.id)return null;
    const {blocked,open}=currentCheckout(db,binding);if(blocked)fail('billing_operator_reconciliation_required');
    if(open?.resource_id){
      let session=await readCheckout(open,binding,signal);
      // The same purchase again, seen to be unpaid just now: this operation takes the open session over.
      if(session.status==='open'&&open.status==='ready'&&open.plan===operation.plan&&open.locale===operation.locale&&open.configuration_hash===operation.configuration_hash
          &&session.expires_at*1000>now()+CHECKOUT_REUSE_MS){
        const url=stripeHostedUrl('checkout',session.url,mode);
        return save(task,({binding:latest})=>{
          if(latest.current_checkout_operation_id!==open.id||latest.closing_revision>0)fail('billing_reconcile_required',409);
          db.prepare("UPDATE justup_billing_operations SET resource_kind='replaced_checkout',resource_id=NULL,status='failed',url=NULL,updated_at=? WHERE id=?").run(now(),open.id);
          db.prepare("UPDATE justup_billing_operations SET resource_kind='checkout',resource_id=?,url=?,status='ready',expires_at=?,updated_at=? WHERE id=?").run(session.id,url,session.expires_at*1000,now(),operation.id);
          db.prepare('UPDATE justup_billing_accounts SET current_checkout_operation_id=? WHERE account_id=?').run(operation.id,task.ownerId);
          return {status:'succeeded',output:null};
        });
      }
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
    return null;
  }
  async function checkout(task,signal) {
    let {operation,binding}=current(task);if(binding.closing_revision>0)fail('billing_termination_pending',409);
    if(operation.expires_at<=now())fail('billing_unavailable');
    const wanted=currentPrice(operation.plan,catalogue);if(!wanted)fail('billing_configuration_mismatch');
    const found=await client.lookupActivePrice(wanted.lookupKey,{signal});
    if(found?.object!=='list'||found.has_more!==false||!Array.isArray(found.data)||found.data.length!==1
        ||!sellable(found.data[0],operation.plan,mode,catalogue))fail('billing_configuration_mismatch');
    const price=found.data[0];
    ({operation,binding}=current(task));if(binding.closing_revision>0)fail('billing_termination_pending',409);
    if(binding.customer_id){const customer=await client.retrieveCustomer(binding.customer_id,{signal});if(customer.metadata?.justup_reference!==binding.billing_reference)fail('billing_evidence_invalid');}
    if(binding.subscription_id){
      const previous=await client.retrieveSubscription(binding.subscription_id,{signal});
      if(stripeSubscriptionLive(previous)||ref(previous.customer)!==binding.customer_id||previous.metadata?.justup_reference!==binding.billing_reference)fail('billing_conflict',409);
      // Retain the canceled binding until the current checkout proves its
      // replacement. Late events cannot become a new ownership generation.
    }
    const takenOver=await replaceCheckout(task,signal);if(takenOver)return takenOver;
    ({operation,binding}=current(task));
    if(!binding.customer_id){
      save(task,()=>db.prepare("UPDATE justup_billing_operations SET status='running',resource_kind='customer',updated_at=? WHERE id=?").run(now(),operation.id));
      // Each checkout has its own key, because Stripe repeats a stored failure for the same one. An earlier customer
      // whose creation was not confirmed has no session and cannot be charged.
      const customer=await client.createCustomer(binding.billing_reference,providerOptions(operation,signal,'customer'));
      save(task,({binding:latest})=>latest.closing_revision>0?fail('billing_termination_pending',409):db.prepare('UPDATE justup_billing_accounts SET customer_id=? WHERE account_id=? AND customer_id IS NULL').run(customer.id,task.ownerId));
      binding=accountRow(db,task.ownerId);
    }
    ({operation,binding}=current(task));if(binding.closing_revision>0)fail('billing_termination_pending',409);
    // The session's end is stored before it is asked for. A task that is run again, because its answer was lost, sends the
    // same end with the same key and so gets the same session.
    const begun=operation.status==='running'&&operation.resource_kind==='checkout',endsAt=begun?operation.expires_at:Math.floor((now()+CHECKOUT_MS)/1000)*1000;
    const fields=stripeCheckoutFields({priceId:price.id,customerId:binding.customer_id,billingReference:binding.billing_reference,
      locale:operation.locale,returnTo:stripeReturnUrl(settings.origin,operation.locale),expiresAt:endsAt/1000,now:endsAt-CHECKOUT_MS});
    save(task,()=>db.prepare("UPDATE justup_billing_operations SET status='running',resource_kind='checkout',expires_at=?,updated_at=? WHERE id=?").run(endsAt,now(),operation.id));
    const session=await client.createCheckout(fields,providerOptions(operation,signal));
    if(ref(session.customer)!==binding.customer_id||session.client_reference_id!==binding.billing_reference
        ||session.metadata?.justup_reference!==binding.billing_reference||session.mode!=='subscription'||session.status!=='open'
        ||session.managed_payments?.enabled===true
        ||session.expires_at*1000>endsAt)fail('billing_evidence_invalid');
    const url=stripeHostedUrl('checkout',session.url,mode);
    return save(task,({binding:latest})=>{
      db.prepare('UPDATE justup_billing_operations SET resource_kind=\'checkout\',resource_id=?,url=?,status=?,updated_at=? WHERE id=?')
        .run(session.id,latest.closing_revision>0?null:url,latest.closing_revision>0?'ambiguous':'ready',now(),operation.id);
      if(latest.closing_revision===0)requestCheck(db,task.ownerId,now()+PURCHASE_CHECK_MS);
      return latest.closing_revision>0?{status:'failed',errorCode:'billing_termination_pending'}:{status:'succeeded',output:null};
    });
  }
  async function portal(task,signal) {
    const {operation,binding}=current(task);if(binding.closing_revision>0||!binding.customer_id)fail('billing_termination_pending',409);
    const ready=url=>save(task,({binding:latest})=>{if(latest.closing_revision>0)fail('billing_termination_pending',409);
      db.prepare("UPDATE justup_billing_operations SET status='ready',url=?,updated_at=? WHERE id=?").run(url,now(),operation.id);return {status:'succeeded',output:null};});
    // A new card in the portal does not pay an invoice that has already failed; the invoice's own page does.
    if(subscriptionRow(binding.subscription_id)?.status==='past_due'){
      const subscription=await client.retrieveSubscription(binding.subscription_id,{signal}),invoiceId=ref(subscription.latest_invoice);
      const invoice=invoiceId?await client.retrieveInvoice(invoiceId,{signal}):null;
      if(ref(subscription.customer)!==binding.customer_id||invoice&&ref(invoice.customer)!==binding.customer_id)fail('billing_evidence_invalid');
      requestCheck(db,task.ownerId,now()+(invoice?.status==='open'?PURCHASE_CHECK_MS:0));
      if(stripeSubscriptionLive(subscription)&&invoice?.status==='open')return ready(stripeHostedUrl('invoice',invoice.hosted_invoice_url,mode));
    }
    const portalConfig=await client.retrievePortalConfiguration(settings.portalConfigurationId,{signal});
    if(portalDiffers(portalConfig,settings.origin).length)fail('billing_configuration_mismatch');
    current(task);const session=await client.createPortal(stripePortalFields({customerId:binding.customer_id,configurationId:settings.portalConfigurationId,locale:operation.locale,returnTo:stripeReturnUrl(settings.origin,operation.locale)}),providerOptions(operation,signal));
    if(session.customer!==binding.customer_id||session.configuration!==settings.portalConfigurationId)fail('billing_evidence_invalid');
    const url=stripeHostedUrl('portal',session.url,mode);
    return ready(url);
  }
  const subscriptionRow=subscriptionId=>subscriptionId?db.prepare('SELECT status,plan,paid_through_at FROM access_subscriptions WHERE subscription_hash=?').get(hash(`subscription:${subscriptionId}`)):undefined;
  // Records a completed check and decides when to look again. A change of the renewal fails if it was refused, or if
  // the check never came to a subscription.
  function finishCheck(operation,subscription=null,refused=null) {
    const owner=operation.account_id,at=now(),binding=accountRow(db,owner),times=[];
    const error=refused??(!subscription&&RENEWAL_KINDS.includes(operation.kind)?'billing_unavailable':null);
    db.prepare('UPDATE justup_billing_operations SET status=?,error_code=?,updated_at=? WHERE id=?').run(error?'failed':'ready',error,at,operation.id);
    db.prepare('UPDATE justup_billing_accounts SET check_failures=0 WHERE account_id=?').run(owner);
    if(currentCheckout(db,binding).open)times.push(at+PURCHASE_CHECK_MS);
    const row=subscriptionRow(subscription?.id),ahead=row&&row.status!=='ended'&&row.paid_through_at>at;
    if(ahead)times.push(at+DAILY_MS,row.paid_through_at+BOUNDARY_MS);
    else if(row&&stripeSubscriptionLive(subscription)){
      if(row.status==='past_due'&&row.paid_through_at!==null)times.push(at+DAILY_MS,Math.max(at+RENEWAL_CHECK_MS,row.paid_through_at+STRIPE_GIVE_UP_MS[row.plan]));
      // The renewal is being billed, or the cancelled subscription is about to end.
      else times.push(at+(['active','cancelled'].includes(row.status)&&at<row.paid_through_at+DAILY_MS?RENEWAL_CHECK_MS:DAILY_MS));
    }
    if(times.length)requestCheck(db,owner,Math.min(...times));
    return {status:'succeeded',output:null};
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
          return finishCheck(operation);
        });
      }else if(anchor.resource_kind!=='settled_checkout'||!subscriptionId){
        const session=await readCheckout(anchor,binding,signal);
        subscriptionId=ref(session.subscription);
        if(!subscriptionId){
          // An unpaid session leaves the previous subscription as the one that decides access.
          if(session.status!=='complete'&&binding.subscription_id){subscriptionId=binding.subscription_id;anchorKind=session.status==='expired'?'expired_checkout':'checkout';}
          else return save(task,({binding:latest})=>{
            if(latest.current_checkout_operation_id!==anchor.id)fail('billing_reconcile_required',409);
            if(session.status==='expired')db.prepare("UPDATE justup_billing_operations SET resource_kind='expired_checkout',updated_at=? WHERE id=?").run(now(),anchor.id);
            return finishCheck(operation);
          });
        }else if(session.status!=='complete')fail('billing_evidence_invalid');
      }
    }
    else if(!subscriptionId){
      const values=await client.listLiveSubscriptions(binding.customer_id,{signal});if(values.has_more||values.data.length>1)fail('billing_evidence_invalid');
      if(!values.data.length)return save(task,()=>finishCheck(operation));
      subscriptionId=values.data[0].id;
    }
    if(!id(subscriptionId,'sub')||!anchor&&binding.subscription_id&&binding.subscription_id!==subscriptionId)fail('billing_evidence_invalid');
    const localBinding={accountId:task.ownerId,customerId:binding.customer_id,subscriptionId,billingReference:binding.billing_reference,settledInvoiceId:binding.subscription_id===subscriptionId?binding.settled_invoice_id:null};
    const settled=[],reread=[];let subscription=null,refused=null;
    await ledger.applyBillingEvent({eventId:`operation:${operation.id}:${operation.attempt}`,accountId:task.ownerId,subscriptionId,
      commit(){const latest=current(task);if(latest.binding.closing_revision>0)fail('billing_termination_pending',409);
        if(latest.binding.current_checkout_operation_id!==binding.current_checkout_operation_id||latest.binding.subscription_id!==binding.subscription_id)fail('billing_reconcile_required',409);
        if(anchor)db.prepare("UPDATE justup_billing_operations SET resource_kind=?,status=CASE WHEN ?='unstarted_checkout' THEN 'failed' ELSE status END,updated_at=? WHERE id=?").run(anchorKind,anchorKind,now(),anchor.id);
        // Current checkout ownership supersedes older generations atomically.
        // Their reservations must not revive access or leave a permanent pause.
        db.prepare("UPDATE access_subscriptions SET state_version=state_version+1,status='ended',plan=NULL,reconcile_pending=0 WHERE account_id=? AND subscription_hash<>?").run(task.ownerId,hash(`subscription:${subscriptionId}`));
        db.prepare('UPDATE justup_billing_accounts SET subscription_id=?,period_ends_at=?,cancel_requested=CASE WHEN ?=0 AND coalesce(cancel_subscription_id,?)=? THEN cancel_requested ELSE 0 END,cancel_subscription_id=coalesce(cancel_subscription_id,?),renewal_stopped=?,settled_invoice_id=? WHERE account_id=?')
          .run(subscriptionId,subscription.items.data[0].current_period_end*1000,renewalCancelled(subscription)?1:0,subscriptionId,subscriptionId,subscriptionId,stripeRenewalStopped(subscription)?1:0,settled.reduce((newest,period)=>!newest||period.paidThroughAt>newest.paidThroughAt?period:newest,null)?.invoiceId??localBinding.settledInvoiceId,task.ownerId);
        for(const period of settled){
          // A dispute was reported before this check recorded the charge, possibly after it was read.
          if(db.prepare('SELECT 1 FROM justup_billing_charges WHERE charge_id=? AND account_id IS NULL').get(period.chargeId))requestCheck(db,task.ownerId,now());
          db.prepare(`INSERT INTO justup_billing_charges(charge_id,account_id,subscription_id,recorded_at,read_at,dispute_reported) VALUES(?,?,?,?,?,?)
            ON CONFLICT(charge_id) DO UPDATE SET account_id=excluded.account_id,subscription_id=excluded.subscription_id,read_at=excluded.read_at,dispute_reported=max(dispute_reported,excluded.dispute_reported)`)
            .run(period.chargeId,task.ownerId,subscriptionId,now(),now(),period.disputed?1:0);
        }
        for(const charge of reread)db.prepare('UPDATE justup_billing_charges SET read_at=?,dispute_reported=max(dispute_reported,?) WHERE charge_id=?').run(now(),charge.disputed?1:0,charge.id);
        // With the access itself, so that a runner that stops right after it leaves no account without a next check.
        finishCheck(operation,subscription,refused);return true;},reconcile:async()=>{
      current(task);subscription=await client.retrieveSubscription(subscriptionId,{signal});
      // Any check carries out a cancellation Stripe does not have, before anything that a changed price or unclear
      // evidence can fail on. A failed resume is not repeated: it leads to a charge.
      const latest=accountRow(db,task.ownerId);
      if(operation.kind!=='resume_renewal'&&latest.cancel_requested&&[null,subscriptionId].includes(latest.cancel_subscription_id)){
        if(ref(subscription.customer)!==binding.customer_id)fail('billing_evidence_invalid');
        ({subscription}=await changeRenewal({client,change:'cancel_renewal',operationId:operation.id,subscription,signal}));
      }
      const offer=recognised(subscription.items?.data?.[0]?.price,mode,catalogue);
      if(!offer)fail('billing_configuration_mismatch');
      const newestId=ref(subscription.latest_invoice);let newest=null;
      for(const invoiceId of [...new Set([newestId,localBinding.settledInvoiceId].filter(Boolean))]){
        const invoice=await client.retrieveInvoice(invoiceId,{signal});if(invoiceId===newestId)newest=invoice;if(invoice.status!=='paid')continue;
        const paymentId=invoice.payments?.data?.[0]?.payment?.payment_intent;if(!id(paymentId,'pi'))fail('billing_evidence_invalid');
        const intent=await client.retrievePaymentIntent(paymentId,{signal}),charge=await client.retrieveCharge(ref(intent.latest_charge),{signal});
        settled.push(stripeSettledPeriod({subscription,invoice,paymentIntent:intent,charge,binding:localBinding,offer,mode,now:now()}));
      }
      const earlier=stripeSubscriptionLive(subscription)?db.prepare(`SELECT charge_id FROM justup_billing_charges WHERE account_id=? AND subscription_id=?
        AND (dispute_reported=1 OR recorded_at>? AND read_at<=?) ORDER BY dispute_reported DESC,read_at LIMIT ?`).all(task.ownerId,subscriptionId,now()-DISPUTABLE_MS,now()-CHARGE_READ_MS,CHARGES_READ):[];
      for(const {charge_id} of earlier)if(!settled.some(period=>period.chargeId===charge_id))reread.push(await client.retrieveCharge(charge_id,{signal}));
      const earlierDispute=reread.some(charge=>charge.disputed===true);
      if(current(task).binding.closing_revision>0)fail('billing_termination_pending',409);
      const stop=stripeRequiredStop({subscription,settledPeriods:settled,earlierDispute,now:now()}),options=providerOptions(operation,signal,'stop');
      if(stop==='now')subscription=await client.cancelSubscription(subscriptionId,options);
      if(stop==='at_period_end')subscription=await client.setRenewal(subscriptionId,false,options);
      if(operation.kind==='resume_renewal'&&resumeReplaced(db,operation))refused='billing_renewal_replaced';
      else if(operation.kind==='resume_renewal')({subscription,refused}=await changeRenewal({client,change:operation.kind,operationId:operation.id,subscription,settledPeriods:settled,earlierDispute,now:now(),signal}));
      // The cancellation was for an earlier subscription.
      if(operation.kind==='cancel_renewal'&&!renewalCancelled(subscription))refused='billing_subscription_ended';
      if(!stripeSubscriptionLive(subscription))await stopInvoices(subscription,operation,signal);
      return stripeEntitlementSnapshot({subscription,settledPeriods:settled,newestInvoice:newest,binding:localBinding,offer,mode,observedAt:now()});
    }});
    if(settled.some(period=>period.localCurrency)&&!localCurrency.has(subscriptionId)){
      localCurrency.add(subscriptionId);tell(report,{event:'payment_in_local_currency',accountId:task.ownerId,subscriptionId});}
    await cardsOnly(subscription,operation,signal);
    return {status:'succeeded',output:null};
  }
  // After the access is stored, so that a failure here never costs a reader theirs. It is tried again with a check a
  // quarter of an hour later; the operator hears of an account once, after several failures in a row.
  const cardsOnlyFailures=new Map();
  async function cardsOnly(subscription,operation,signal) {
    // A repeated check whose access was already stored has read no subscription.
    const owner=operation.account_id;if(!subscription||!stripeNeedsCardsOnly(subscription)||accountRow(db,owner)?.closing_revision!==0)return;
    try{await client.setCardsOnly(subscription.id,providerOptions(operation,signal,'cards'));cardsOnlyFailures.delete(owner);}
    catch{
      const failures=(cardsOnlyFailures.get(owner)??0)+1;cardsOnlyFailures.set(owner,failures);
      requestCheck(db,owner,now()+RENEWAL_CHECK_MS);
      if(failures===REPORT_AFTER)tell(report,{event:'cards_only_failed',accountId:owner,subscriptionId:subscription.id});
    }
  }
  // Cancels everything that charges the customer. The recorded subscription goes first and on its own, so that a
  // failing list cannot keep it running; the first failure is reported once everything has been tried.
  async function stopSubscriptions(task,signal) {
    const {operation,binding}=current(task,{cleanup:true}),attempt=async work=>{try{await work();}catch(error){failure??=error;}};let failure=null;
    async function cancel(subscription){
      if(ref(subscription.customer)!==binding.customer_id)fail('billing_evidence_invalid');
      if(stripeSubscriptionLive(subscription)){
        // The reader paid for something they never got, and the account that says so is about to go. Told before the
        // cancellation, because the next attempt no longer finds the subscription when Stripe's answer is lost.
        if(subscription.id!==binding.subscription_id)tell(report,{event:'payment_during_deletion',accountId:task.ownerId,subscriptionId:subscription.id});
        await client.cancelSubscription(subscription.id,providerOptions(operation,signal,`cancel:${subscription.id}`));
      }
      await stopInvoices(subscription,operation,signal);
    }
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
    if(sessionMayAppear(db,task.ownerId,now()))fail('billing_termination_pending',409);
    const customer=await client.retrieveCustomer(binding.customer_id,{signal});
    if(customer.metadata?.justup_reference!==binding.billing_reference)fail('billing_evidence_invalid');
    // An expiry Stripe refuses means the reader has just paid, which started a subscription: the second stop ends it.
    // Whatever stays open or unread fails the proof below.
    const checkouts=await client.listOpenCheckouts(binding.customer_id,{signal}).catch(()=>({data:[]}));
    for(const session of checkouts.data)if(ref(session.customer)===binding.customer_id)await client.expireCheckout(session.id,providerOptions(operation,signal,`expire:${session.id}`)).catch(()=>{});
    await stopSubscriptions(task,signal);
    const openCheckouts=await client.listOpenCheckouts(binding.customer_id,{signal}),liveSubscriptions=await client.listLiveSubscriptions(binding.customer_id,{signal});
    const proof={closureRevision:binding.closing_revision,unresolvedOperations:0,verifiedAt:now(),customer,openCheckouts,liveSubscriptions};
    if(!stripeTerminationReady({closingRevision:binding.closing_revision,proof,binding:{customerId:binding.customer_id,billingReference:binding.billing_reference},mode,now:now()}))fail('billing_termination_pending',409);
    return save(task,({binding:latest})=>{if(latest.closing_revision!==binding.closing_revision)fail('billing_termination_pending',409);
      db.prepare('UPDATE justup_billing_accounts SET termination_revision=closing_revision,termination_verified_at=? WHERE account_id=?').run(now(),task.ownerId);
      db.prepare("UPDATE justup_billing_operations SET status='ready',updated_at=? WHERE id=?").run(now(),operation.id);return {status:'succeeded',output:null};});
  }
  async function runTask(task,{signal}={}) {
    signals.set(task,signal);
    try{
      if(signal?.aborted)fail('task_interrupted');
      const handler={billing_checkout:checkout,billing_portal:portal,billing_reconcile:reconcile,billing_cancel_renewal:reconcile,billing_resume_renewal:reconcile,billing_terminate:terminate}[task.kind];
      if(!handler)fail('invalid_input',400);
      const result=await handler(task,signal);if(signal?.aborted)fail('task_interrupted');return result;
    }catch(error){
      const operation=operationRow(db,task.ownerId,task.payload?.operationId);
      // Only a session whose creation was sent and not refused can exist without its id being recorded here.
      const unfinished=operation?.kind==='checkout'&&['running','ambiguous'].includes(operation.status);
      const ambiguous=unfinished&&operation.resource_kind==='checkout'&&(error.refused!==true||operation.resource_id!==null),unstarted=unfinished&&!ambiguous;
      if(operation&&taskActive(tasks,task,now))transaction(db,()=>{
        db.prepare("UPDATE justup_billing_operations SET status=?,resource_kind=CASE WHEN ? THEN 'unstarted_checkout' ELSE resource_kind END,error_code=?,updated_at=? WHERE id=?")
          .run(ambiguous?'ambiguous':'failed',unstarted?1:0,['billing_termination_pending','billing_reconcile_required','billing_operator_reconciliation_required','billing_evidence_invalid','billing_configuration_mismatch','processing_unavailable'].includes(error.code)?error.code:'billing_unavailable',now(),operation.id);
        if(CHECKING_KINDS.includes(operation.kind))retryCheck(db,task.ownerId,now(),BILLING_FAILURES.has(error.code)?error.code:'billing_unavailable',unresolved);
      });
      return {status:'failed',errorCode:['billing_termination_pending','billing_reconcile_required','billing_operator_reconciliation_required','billing_evidence_invalid','billing_configuration_mismatch','processing_unavailable','task_interrupted'].includes(error.code)?error.code:'billing_unavailable'};
    }finally{signals.delete(task);}
  }
  // Queues what is due longest: a check, or another attempt to stop billing for an account that is being deleted.
  // One check at a time, so that checks never fill the runner's billing place ahead of a reader's checkout or
  // portal page. An account that cannot be queued now steps back a minute, so that it never keeps the others waiting.
  function scheduleChecks() {
    if(!enabled)return;
    settleInterrupted(db,now(),unresolved);
    for(let tries=0;tries<DUE_BATCH;tries++){
      const due=db.prepare(`SELECT account_id FROM justup_billing_accounts WHERE next_check_at<=? AND (closing_revision>0 OR NOT EXISTS(
        SELECT 1 FROM justup_billing_operations WHERE kind='reconcile' AND request_key=? AND status IN ('pending','running'))) ORDER BY next_check_at,account_id LIMIT 1`).get(now(),CHECK_KEY);
      if(!due)return;
      try{if(transaction(db,()=>queueDue(due.account_id)))return;}
      catch(error){db.prepare('UPDATE justup_billing_accounts SET next_check_at=? WHERE account_id=?').run(now()+RETRY_MS,due.account_id);if(!queueRefused(error))throw error;}
    }
  }
  function queueDue(owner) {
    const due=accountRow(db,owner);if(due?.next_check_at==null||due.next_check_at>now())return false;
    const configHash=configurationHash(settings,catalogue),wait=at=>{db.prepare('UPDATE justup_billing_accounts SET next_check_at=? WHERE account_id=?').run(at,owner);return false;};
    if(due.closing_revision>0){
      const operation=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind='terminate'").get(owner);
      if(!operation||terminationProven(due))return wait(null);
      // The API releases the last attempt's receipt within a minute.
      if(operation.task_id&&db.prepare('SELECT 1 FROM justup_tasks WHERE id=?').get(operation.task_id))return wait(now()+RETRY_MS);
      wait(null);enqueue(db,tasks,operation,now);return true;
    }
    if(!due.customer_id||waitingCheck(db,owner))return wait(null);
    const policy=admission.processingPolicy(due.locale);if(!policy)return wait(now()+RETRY_MS);
    wait(null);
    const operation=db.prepare("SELECT * FROM justup_billing_operations WHERE account_id=? AND kind='reconcile' AND request_key=?").get(owner,CHECK_KEY);
    if(!operation)insertOperation(db,tasks,{owner,kind:'reconcile',key:CHECK_KEY,inputHash:hash(CHECK_KEY),locale:due.locale,policyKey:policy.key,configHash},now);
    else {
      db.prepare('UPDATE justup_billing_operations SET locale=?,policy_key=?,configuration_hash=? WHERE id=?').run(due.locale,policy.key,configHash,operation.id);
      enqueue(db,tasks,operationRow(db,owner,operation.id),now);
    }
    return true;
  }
  reconcileCompletedTasks();
  return {available:()=>enabled,runTask,kinds:KINDS,taskFinished,reconcileCompletedTasks,scheduleChecks};
}
