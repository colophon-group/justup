// Real SQLite/auth/task contracts; every Stripe response is a local synthetic
// object. No test credentials, provider request or hosted page is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {createApplication,prepareRestoredDatabase} from './main.mjs';
import {deleteAccount,findAccount} from './delete-account.mjs';
import {deletionJournalPath} from './database.mjs';
import {checkRestoredBilling,restoredBillingCommand,skipRestoredBilling} from './restored-billing.mjs';
import {createAuth} from './auth.mjs';
import {openStore} from './store.mjs';
import {createRunner} from './runner.mjs';
import {DEFAULT_LANES} from './tasks.mjs';
import {composeRunnerDependencies,createBillingRunnerHooks} from './runner-adapter.mjs';
import {bindStripeScope,createStripeBillingRunner,stripeBillingFromEnv,validateStripeBillingConfig} from './stripe-billing.mjs';
import {connect} from 'node:net';
import {request as httpRequest} from 'node:http';
import {STRIPE_API_VERSION} from './account-provider-clients.mjs';
import {PRICES,currentPrice,portalFields} from './plus-catalogue.mjs';
import {policyScopes} from './policies.mjs';
import {syntheticPolicyProof} from './policy-test-fixtures.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import {host} from '../deploy/host/alert-test-helper.mjs';
import {createCodeMailbox,deleteAccountWithCode,endFreeWeek,FREE_WEEK_CONFIG,SIGN_IN_CONFIG,signInWithCode} from './sign-in-test-helper.mjs';

const ORIGIN='https://site.example.test';
const SIGN_IN_CONFIG_WITH_BILLING={...SIGN_IN_CONFIG,readiness:()=>({...SIGN_IN_CONFIG.readiness(),capabilities:{signInCodes:true,stripeBilling:true}})};
const list=data=>({object:'list',has_more:false,data});
const hash=value=>createHash('sha256').update(value).digest('hex');
function catalogPrice(line,id=`price_${line.plan}`,livemode=false){
  return {id,object:'price',livemode,active:true,type:'recurring',billing_scheme:'per_unit',unit_amount:line.amount,currency:line.currency,
    lookup_key:line.lookupKey,custom_unit_amount:null,transform_quantity:null,
    recurring:{interval:line.interval,interval_count:1,usage_type:'licensed',trial_period_days:null}};
}
async function fixture(t,{storage={},hooks={},catalogue=PRICES,mode='test'}={}) {
  let at=Date.parse('2026-11-01T15:00:00.000Z');const now=()=>at,live=mode==='live',cs=live?'cs_live':'cs_test',marker=live?'live_':'test_';
  const base={mode,accountId:'acct_Sandbox',portalConfigurationId:'bpc_Justup',origin:ORIGIN};
  const config={...FREE_WEEK_CONFIG,plusOnSale:true,dbPath:':memory:',sourceCommit:'a'.repeat(40),buildIdentity:'b'.repeat(64),csrfSecret:'c'.repeat(32),
    allowedOrigin:ORIGIN,privacyUrl:`${ORIGIN}/privacy.html`,usageUrl:`${ORIGIN}/usage.html`,policiesReviewed:true,policyVersion:'test-v1',policyAssetProof:syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'test-v1'}),
    stripeBilling:{...base,webhookSecret:'whsec_synthetic_endpoint_secret_value'},personCheck:SIGN_IN_CONFIG.personCheck,readiness:()=>({capabilities:{stripeBilling:true}}),...storage};
  databaseFile(config.dbPath,{now});
  const events=[],report=event=>events.push(event);let app=await createApplication({config,now,report});t.after(()=>app.close());let api=app.services.find(service=>service.stripeBilling);
  const state={customer:null,checkouts:[],subscription:null,invoice:null,intent:null,charge:null,calls:[],customerKeys:[],terminationKeys:[],unavailable:false,
    prices:catalogue.filter(line=>line.current).map(line=>catalogPrice(line,`price_${line.plan}`,live)),portalConfig:null};
  function called(name){state.calls.push(name);if(state.unavailable)throw Object.assign(new Error('synthetic private failure'),{code:'provider_unavailable'});}
  const client={
    async lookupActivePrice(lookupKey){called('price');if(hooks.lookupPrice)return hooks.lookupPrice(lookupKey);return list(structuredClone(state.prices.filter(price=>price.active&&price.lookup_key===lookupKey)));},
    async createCustomer(billingReference,options){called('customer-create');state.customerKeys.push(options.idempotencyKey);state.customer??={id:'cus_Owner',object:'customer',livemode:live,metadata:{justup_reference:billingReference}};await hooks.customer?.(options);return structuredClone(state.customer);},
    async retrieveCustomer(){called('customer-read');return structuredClone(state.customer);},
    async createCheckout(fields){called('checkout-create');await hooks.checkout?.();const identifier=`${cs}_Owner${state.checkouts.length||''}`,value={id:identifier,object:'checkout.session',livemode:live,mode:'subscription',status:'open',customer:fields.customer,client_reference_id:fields.client_reference_id,
      metadata:{justup_reference:fields['metadata[justup_reference]']},expires_at:Number(fields.expires_at),url:`https://checkout.stripe.com/c/pay/${identifier}#synthetic`,subscription:null,line_price:fields['line_items[0][price]']};state.checkouts.unshift(value);return structuredClone(value);},
    async retrieveCheckout(identifier){called('checkout-read');return structuredClone(state.checkouts.find(value=>value.id===identifier));},
    async retrievePortalConfiguration(){called('portal-config');if(state.portalConfig)return structuredClone(state.portalConfig);const portal={id:'bpc_Justup',object:'billing_portal.configuration',livemode:live,active:true,...portalFields(config.stripeBilling.origin)};if(state.cardUpdate===false)portal.features.payment_method_update.enabled=false;return portal;},
    async createPortal(fields){called('portal-create');return {id:'bps_Owner',object:'billing_portal.session',livemode:live,customer:fields.customer,configuration:fields.configuration,url:state.portalUrl??`https://billing.stripe.com/p/session/${marker}Synthetic`};},
    async retrieveSubscription(identifier){called('subscription-read');await hooks.subscription?.();return structuredClone(state.previousSubscription?.id===identifier?state.previousSubscription:state.subscription);},
    async retrieveInvoice(identifier){called('invoice-read');if(identifier==='in_Unpaid')return {id:identifier,object:'invoice',livemode:live,customer:'cus_Owner',status:'open',attempt_count:1,hosted_invoice_url:`https://invoice.stripe.com/i/acct_Sandbox/${marker}Synthetic?s=ap`};return structuredClone(state.invoices?.[identifier]??state.invoice);},
    async retrievePaymentIntent(identifier){called('intent-read');return structuredClone(state.intents?.[identifier]??state.intent);},
    async retrieveCharge(identifier){called('charge-read');const charge=structuredClone(state.charges?.[identifier]??state.charge);await hooks.charge?.();return charge;},
    async everyOpenCheckout(){called('open-checkouts');return structuredClone(state.checkouts.filter(value=>value.status==='open'));},
    async everyCustomer(){called('customers');return structuredClone(state.customers??(state.customer?[state.customer]:[]));},
    async everyLiveSubscription(){called('subscriptions');return structuredClone(state.subscriptions??(state.subscription?[state.subscription]:[]));},
    async listOpenCheckouts(){called('checkout-list');await hooks.checkoutList?.();return list(structuredClone(state.checkouts.filter(value=>value.status==='open')));},
    async listLiveSubscriptions(){called('subscription-list');await hooks.subscriptionList?.();return list(state.subscription&&state.subscription.status!=='canceled'?[structuredClone(state.subscription)]:[]);},
    async expireCheckout(identifier,options){called('checkout-expire');state.terminationKeys.push(options.idempotencyKey);await hooks.expire?.(options);const value=state.checkouts.find(value=>value.id===identifier);if(value.status!=='open')throw Object.assign(new Error('synthetic refusal'),{code:'provider_unavailable'});value.status='expired';return structuredClone(value);},
    async setRenewal(identifier,renews){called('subscription-renewal');assert.equal(identifier,state.subscription.id);await hooks.renewal?.(renews);state.subscription.cancel_at_period_end=!renews;if(renews)state.subscription.cancel_at=null;await hooks.renewed?.();return structuredClone(state.subscription);},
    async setCardsOnly(identifier){called('subscription-cards');assert.equal(identifier,state.subscription.id);if(state.cardsRefused)throw Object.assign(new Error('synthetic refusal'),{code:'provider_unavailable'});state.subscription.payment_settings={payment_method_types:['card']};return structuredClone(state.subscription);},
    async listUnpaidInvoices(){called('invoice-list');return list(structuredClone([...Object.values(state.invoices??{}),state.invoice].filter(value=>value?.status==='open'||value?.status==='draft'&&value.auto_advance!==false)));},
    async stopInvoice({id,status},options){called('invoice-stop');await hooks.stopInvoice?.(options);const invoice=[...Object.values(state.invoices??{}),state.invoice].find(value=>value.id===id);assert.equal(status,invoice.status);if(status==='open')invoice.status='void';if(status==='draft')invoice.auto_advance=false;},
    async cancelSubscription(){called('subscription-cancel');state.subscription.status='canceled';await hooks.cancelled?.();return structuredClone(state.subscription);},
  };
  const queueConfig={...config,stripeBilling:config.stripeBilling?.mode&&config.stripeBilling.mode!=='off'?{...base,apiKey:live?'rk_live_Synthetic':'rk_test_Synthetic'}:{mode:'off'}};
  let queue=createStripeBillingRunner({db:app.store.db,tasks:app.tasks,config:queueConfig,now,client,report,catalogue});
  // The account has accepted the current Terms, as every account made in the browser has.
  const signIn=email=>app.auth.signIn({email,acceptance:JSON.stringify(policyScopes(config).en)}),owner=signIn('person@example.test');endFreeWeek(app.store.db,owner.account.id);
  const ctx=(body,path='/account/billing/checkout',method='POST',person=owner)=>({method,path,url:new URL(`${ORIGIN}/api/v1${path}`),body,accountId:person.account.id,sessionHash:hash(person.token),interfaceLocale:'en'});
  const start=(requestKey='first',plan='weekly')=>api.handleBilling(ctx({plan,requestKey}));
  async function work({observe=true,...options}={}){queue.scheduleChecks();const task=app.tasks.claim({workerId:'test-worker',kinds:queue.kinds,leaseMs:90_000});assert.ok(task);const result=await queue.runTask(task,options);const completed=app.tasks.complete(task.id,task.leaseToken,{status:result.status,errorCode:result.errorCode??null,output:result.output??null});if(completed&&observe)queue.taskFinished?.(task);return {task,result};}
  // Runs everything that is due, checks included, and returns how many tasks that was.
  async function settle(){api.refreshAvailability();let count=0;for(;;){queue.scheduleChecks();if(!app.store.db.prepare("SELECT 1 FROM justup_tasks WHERE status='pending'").get())return count;await work();if(++count>20)throw new Error('The queue never becomes idle.');}}
  function paid(priceOverrides={}){
    const reference=state.customer.metadata.justup_reference,seconds=at/1000,weekly=currentPrice('weekly',catalogue);
    const price={...catalogPrice(weekly,'price_Weekly',live),...priceOverrides};
    const amount=price.unit_amount,currency=price.currency;
    state.subscription={id:'sub_Owner',object:'subscription',livemode:live,customer:'cus_Owner',metadata:{justup_reference:reference},collection_method:'charge_automatically',status:'active',cancel_at_period_end:false,latest_invoice:'in_Paid',
      items:list([{id:'si_Owner',object:'subscription_item',subscription:'sub_Owner',quantity:1,price,current_period_start:seconds-10,current_period_end:seconds+604790}])};
    state.invoice={id:'in_Paid',object:'invoice',livemode:live,customer:'cus_Owner',status:'paid',currency,collection_method:'charge_automatically',billing_reason:'subscription_create',parent:{type:'subscription_details',subscription_details:{subscription:'sub_Owner'}},
      amount_due:amount,amount_paid:amount,amount_remaining:0,pre_payment_credit_notes_amount:0,post_payment_credit_notes_amount:0,
      lines:list([{id:'il_Owner',object:'line_item',livemode:live,quantity:1,amount,currency,parent:{type:'subscription_item_details',subscription_item_details:{subscription:'sub_Owner',subscription_item:'si_Owner',proration:false}},
        pricing:{type:'price_details',price_details:{price:price.id}},period:{start:seconds-10,end:seconds+604790}}]),
      payments:list([{id:'inpay_Owner',object:'invoice_payment',livemode:live,status:'paid',invoice:'in_Paid',amount_paid:amount,currency,payment:{type:'payment_intent',payment_intent:'pi_Owner'}}])};
    state.intent={id:'pi_Owner',object:'payment_intent',livemode:live,customer:'cus_Owner',status:'succeeded',currency,amount,amount_received:amount,latest_charge:'ch_Owner'};
    state.charge={id:'ch_Owner',object:'charge',livemode:live,customer:'cus_Owner',payment_intent:'pi_Owner',currency,amount,amount_captured:amount,amount_refunded:0,paid:true,captured:true,refunded:false,disputed:false,status:'succeeded'};
    if(state.checkouts[0]){state.checkouts[0].status='complete';state.checkouts[0].subscription='sub_Owner';}
  }
  // Stripe has moved the subscription to its next period, whose invoice has the given status.
  function renew(status='draft'){
    const seconds=at/1000,item=state.subscription.items.data[0],period={start:item.current_period_end,end:item.current_period_end+604800};
    assert.ok(seconds>=period.start);Object.assign(item,{current_period_start:period.start,current_period_end:period.end});
    // The earlier invoices and charges stay readable under their own ids.
    const number=Object.keys(state.invoices??{}).length+1,ids=[state.invoice.id,state.intent.id,state.charge.id];
    state.invoices={...state.invoices,[state.invoice.id]:state.invoice};state.intents={...state.intents,[state.intent.id]:state.intent};state.charges={...state.charges,[state.charge.id]:state.charge};
    const next=value=>JSON.parse(ids.reduce((text,identifier)=>text.replaceAll(identifier,`${identifier.split('_')[0]}_Period${number}`),JSON.stringify(value)));
    state.invoice={...next(state.invoice),status,attempt_count:status==='draft'?0:1,hosted_invoice_url:`https://invoice.stripe.com/i/acct_Sandbox/${marker}Synthetic?s=ap`,billing_reason:'subscription_cycle'};state.invoice.lines.data[0].period=period;state.intent=next(state.intent);state.charge=next(state.charge);
    state.subscription.latest_invoice=state.invoice.id;
  }
  const access=()=>app.auth.accessForAccount(owner.account.id);
  function notification(identifier='evt_First',object=state.subscription,type='customer.subscription.updated',created=at/1000,eventLivemode=live){const event={id:identifier,object:'event',livemode:eventLivemode,api_version:STRIPE_API_VERSION,type,created,data:{object:structuredClone(object)}};
    const body=Buffer.from(JSON.stringify(event)),timestamp=Math.floor(at/1000),signature=`t=${timestamp},v1=${createHmac('sha256',config.stripeBilling.webhookSecret).update(`${timestamp}.`).update(body).digest('hex')}`;
    return {body,signature};}
  function realRunner({observe=true,maintenance=true,onFinished=()=>{},handler}={}){return createRunner({tasks:app.tasks,handlers:{billing_terminate:handler??queue.runTask},
    ...createBillingRunnerHooks({billing:{taskFinished:task=>observe&&queue.taskFinished?.(task),reconcileCompletedTasks:()=>maintenance&&queue.reconcileCompletedTasks?.(),scheduleChecks:()=>maintenance&&queue.scheduleChecks()},onTaskFinished:onFinished,beforeClaim:()=>{}})}); }
  async function reopen(){await app.close();app=await createApplication({config,now,report});api=app.services.find(service=>service.stripeBilling);queue=createStripeBillingRunner({db:app.store.db,tasks:app.tasks,config:queueConfig,now,client,report,catalogue});}
  return {events,client,get app(){return app;},get api(){return api;},get queue(){return queue;},config,queueConfig,state,owner,signIn,ctx,start,work,settle,paid,renew,access,notification,now,reopen,realRunner,advance:ms=>{at+=ms;}};
}

function retainSyntheticHistory(f,count){
  const receipts=[];
  for(let index=0;index<count;index++){
    const input={ownerId:`retained-history-owner-${index%32}`,kind:'synthetic_history',requestKey:`history-${index}`,payload:{entry:index}};
    const task=f.app.tasks.enqueue(input),lease=f.app.tasks.claim({workerId:'history-worker',kinds:['synthetic_history'],leaseMs:90_000});
    assert.equal(lease.id,task.id);assert.equal(f.app.tasks.complete(task.id,lease.leaseToken,{status:'succeeded',output:{recorded:index}}),true);
    receipts.push({input,id:task.id});
  }
  return receipts;
}

test('checkout, signed current-state reconciliation and hosted management compose without exposing queue secrets',async t=>{
  const f=await fixture(t),first=f.start();assert.deepEqual(f.start(),first);
  assert.equal(first.body.operation.status,'pending');const task=f.app.store.db.prepare('SELECT payload_json FROM justup_tasks').get();
  for(const value of ['cus_','price_','rk_test_','whsec_','url'])assert.equal(task.payload_json.includes(value),false);
  assert.equal((await f.work()).result.status,'succeeded');
  const operation=f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${first.body.operation.id}`,'GET')).body.operation;
  assert.equal(operation.status,'ready');assert.equal(operation.url,'https://checkout.stripe.com/c/pay/cs_test_Owner#synthetic');
  assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
  f.paid();const notice=f.notification();assert.deepEqual(f.api.handleWebhook(notice),{status:200,body:{received:true}});
  const before=f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_operations').get().n;f.api.handleWebhook(notice);
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_operations').get().n,before);
  assert.equal((await f.work()).result.status,'succeeded');const access=f.app.auth.session(f.owner.token).access;
  assert.equal(access.kind,'paid');assert.equal(access.premium,true);assert.equal(access.until,new Date(f.now()+604790000).toISOString());
  const portal=f.api.handleBilling(f.ctx({requestKey:'manage'},'/account/billing/manage'));assert.equal(portal.status,202);
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${portal.body.operation.id}`,'GET')).body.operation.url,'https://billing.stripe.com/p/session/test_Synthetic');
});

test('events that are repeated, late, unordered or missing leave the state Stripe reports now',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();
  const first=structuredClone(f.state.subscription),until=new Date(f.state.subscription.items.data[0].current_period_end*1000).toISOString();
  for(let index=0;index<40;index++)assert.equal(f.api.handleWebhook(f.notification(`evt_${index}`,first,'customer.subscription.updated',index)).status,200);
  // The whole burst costs one check.
  assert.equal(await f.settle(),1);assert.equal(f.access().kind,'paid');assert.equal(f.access().until,until);
  f.state.subscription.status='past_due';f.state.subscription.latest_invoice='in_Unpaid';
  f.api.handleWebhook(f.notification('evt_Old',first,'customer.subscription.created',1));assert.equal(f.access().fullAccess,true);
  assert.equal(await f.settle(),1);assert.equal(f.access().kind,'past_due');assert.equal(f.access().until,until);
  f.api.handleWebhook(f.notification('evt_Old',first,'customer.subscription.created',1));assert.equal(await f.settle(),1);assert.equal(f.access().kind,'past_due');
  // An event during a check asks for another one.
  f.api.handleWebhook(f.notification('evt_Before'));f.queue.scheduleChecks();f.api.handleWebhook(f.notification('evt_During'));assert.equal(await f.settle(),2);
});

test('a purchase, a renewal and a cancellation are found without any webhook',async t=>{
  const f=await fixture(t),end=()=>f.state.subscription.items.data[0].current_period_end*1000;f.start();await f.settle();
  f.paid();f.advance(9*60_000);assert.equal(await f.settle(),0);f.advance(60_000);assert.equal(await f.settle(),1);assert.equal(f.access().kind,'paid');
  // Once a day while nothing happens.
  for(let day=0;day<3;day++){f.advance(23*3_600_000);assert.equal(await f.settle(),0);f.advance(3_600_000);assert.equal(await f.settle(),1);}
  // A minute after the period ends, long before the next daily check.
  f.advance(end()-f.now()-12*3_600_000);assert.equal(await f.settle(),1);f.advance(12*3_600_000+59_999);f.renew('paid');assert.equal(await f.settle(),0);
  f.advance(1);assert.equal(await f.settle(),1);assert.equal(f.access().until,new Date(end()).toISOString());
  // The portal may set only a date.
  f.state.subscription.cancel_at=end()/1000;f.advance(86_400_000);assert.equal(await f.settle(),1);assert.equal(f.access().kind,'cancelled');
  f.advance(end()-f.now()+60_000);f.state.subscription.status='canceled';assert.equal(f.access().kind,'expired');await f.settle();
  // An ended subscription is not checked any more.
  f.advance(30*86_400_000);assert.equal(await f.settle(),0);
});

test('a renewal being billed keeps access for at most three hours, and only until its first attempt fails',async t=>{
  for(const outcome of ['paid','failed','stuck']){
    const f=await fixture(t,{storage:{sessionTtlMs:40*86_400_000}});f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
    const end=f.state.subscription.items.data[0].current_period_end*1000;
    f.advance(end-f.now()+60_000);f.renew('draft');await f.settle();
    assert.equal(f.access().kind,'paid');assert.equal(f.access().until,new Date(end+3*3_600_000).toISOString());
    f.advance(3_600_000);
    if(outcome==='paid'){f.state.invoice.status='paid';await f.settle();assert.equal(f.access().until,new Date(end+7*86_400_000).toISOString());}
    if(outcome==='failed'){
      f.state.invoice.status='open';f.state.invoice.attempt_count=1;f.state.subscription.status='past_due';await f.settle();assert.equal(f.access().kind,'past_due');assert.equal(f.access().fullAccess,false);
      const billing=f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing;assert.equal(billing.canCheckout,false);assert.equal(billing.canManage,true);
      assert.throws(()=>f.start('buy-again'),{code:'billing_payment_due'});
      f.state.invoice.status='paid';f.state.subscription.status='active';f.advance(86_400_000);await f.settle();assert.equal(f.access().kind,'paid');
    }
    if(outcome==='stuck'){f.advance(end+3*3_600_000-1-f.now());await f.settle();assert.equal(f.access().fullAccess,true);f.advance(1);assert.equal(f.access().fullAccess,false);assert.equal(f.access().kind,'pending');}
  }
});

test('a check that is waiting, fails or is interrupted leaves settled access alone and is repeated until it succeeds',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.api.handleWebhook(f.notification('evt_Later'));f.queue.scheduleChecks();assert.equal(f.access().kind,'paid');
  f.state.unavailable=true;assert.equal((await f.work()).result.status,'failed');assert.equal(f.access().kind,'paid');
  // After one, two and four minutes, and never more than an hour apart.
  for(const minutes of [1,2,4]){f.advance(minutes*60_000-1);assert.equal(await f.settle(),0);f.advance(1);assert.equal(await f.settle(),1);}
  for(let hour=0;hour<6;hour++){f.advance(3_600_000);assert.ok(await f.settle()>=1);}assert.equal(f.access().kind,'paid');
  f.state.unavailable=false;f.advance(3_600_000);assert.equal(await f.settle(),1);
  assert.equal(f.app.store.db.prepare('SELECT reconcile_pending FROM access_subscriptions').get().reconcile_pending,0);
  // The runner stops during three attempts.
  f.api.handleWebhook(f.notification('evt_Interrupted'));f.queue.scheduleChecks();
  for(let attempt=0;attempt<3;attempt++){assert.ok(f.app.tasks.claim({workerId:'stopped',kinds:f.queue.kinds,leaseMs:90_000}));f.advance(90_001);f.app.tasks.recover();}
  f.queue.scheduleChecks();f.advance(60_000);assert.equal(await f.settle(),1);assert.equal(f.access().kind,'paid');
});

test('a reader who pays in another currency has access like any other, and the operator hears of it once per subscription until a restart',async t=>{
  const f=await fixture(t),euros=()=>{for(const value of [f.state.intent,f.state.charge])value.presentment_details={presentment_amount:97,presentment_currency:'eur'};};
  const told=()=>f.events.filter(event=>event.event==='payment_in_local_currency');
  f.start();await f.settle();f.paid();euros();f.api.handleWebhook(f.notification());await f.settle();
  assert.equal(f.access().kind,'paid');assert.deepEqual(told(),[{event:'payment_in_local_currency',accountId:f.owner.account.id,subscriptionId:'sub_Owner'}]);
  const end=f.state.subscription.items.data[0].current_period_end*1000;
  f.advance(end-f.now()+60_000);f.renew('paid');euros();await f.settle();
  assert.equal(f.access().kind,'paid');assert.ok(Date.parse(f.access().until)>end);assert.equal(told().length,1);
  f.state.charge.amount_refunded=300;f.state.charge.refunded=true;f.api.handleWebhook(f.notification('evt_Refund',f.state.charge,'charge.refunded'));await f.settle();
  assert.equal(f.access().fullAccess,false);assert.equal(f.state.subscription.status,'canceled');assert.equal(told().length,1);
});

test('a full refund ends access and the subscription, a partial refund changes nothing',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.state.charge.amount_refunded=40;f.state.invoice.post_payment_credit_notes_amount=40;f.api.handleWebhook(f.notification('evt_Partial',f.state.charge,'charge.refunded'));
  await f.settle();assert.equal(f.access().kind,'paid');assert.equal(f.state.subscription.status,'active');
  f.state.charge.amount_refunded=300;f.state.charge.refunded=true;f.api.handleWebhook(f.notification('evt_Full',f.state.charge,'charge.refunded'));
  assert.equal(f.access().kind,'paid');await f.settle();assert.equal(f.state.subscription.status,'canceled');
  assert.equal(f.access().fullAccess,false);assert.equal(f.access().kind,'expired');
  // The reader can buy again.
  f.start('again');assert.equal((await f.work()).result.status,'succeeded');
});

test('a refund of an earlier period does not end the current one',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.advance(604_800_000);f.renew('paid');await f.settle();
  Object.assign(f.state.charges.ch_Owner,{amount_refunded:300,refunded:true});f.api.handleWebhook(f.notification('evt_Earlier',f.state.charges.ch_Owner,'charge.refunded'));
  await f.settle();assert.equal(f.access().kind,'paid');assert.equal(f.state.subscription.status,'active');
});

for(const [earlier,disputeId] of [[false,'du_Owner'],[true,'du_Owner'],[true,'dp_Owner']])test(`a dispute (${disputeId.slice(0,3)}) on ${earlier?'an earlier':'the current'} charge keeps the paid period and stops the renewal`,async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  if(earlier)for(let week=0;week<2;week++){f.advance(604_800_000);f.renew('paid');await f.settle();}
  const until=f.access().until;(f.state.charges?.ch_Owner??f.state.charge).disputed=true;
  f.api.handleWebhook(f.notification('evt_Dispute',{id:disputeId,object:'dispute',livemode:false,charge:'ch_Owner'},'charge.dispute.created'));
  assert.equal(await f.settle(),1);assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');assert.equal(f.access().until,until);
  // A dispute on a charge nobody here paid is ignored.
  f.api.handleWebhook(f.notification('evt_Other',{id:'du_Other',object:'dispute',livemode:false,charge:'ch_Unknown'},'charge.dispute.created'));assert.equal(await f.settle(),0);
});

test('a dispute without a charge it can name is answered, told and not stored',async t=>{
  const f=await fixture(t),rows=()=>f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_charges').get().n;
  for(const charge of [undefined,null,'pi_Owner'])assert.equal(f.api.handleWebhook(f.notification('evt_Odd',{id:'du_Odd',object:'dispute',livemode:false,charge},'charge.dispute.created')).status,200);
  assert.equal(rows(),0);assert.deepEqual(f.events,Array(3).fill({event:'dispute_without_charge',type:'charge.dispute.created'}));
});

test('a payment whose charge begins with py_ gives access, renews and can be disputed',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.state.charge.id=f.state.intent.latest_charge='py_Owner';f.api.handleWebhook(f.notification());await f.settle();
  assert.equal(f.access().kind,'paid');f.advance(604_800_000);f.renew('paid');await f.settle();const {kind,until}=f.access();assert.equal(kind,'paid');
  f.state.charges.py_Owner.disputed=true;f.api.handleWebhook(f.notification('evt_Dispute',{id:'du_Owner',object:'dispute',livemode:false,charge:'py_Owner'},'charge.dispute.created'));
  await f.settle();assert.equal(f.state.subscription.cancel_at_period_end,true);assert.deepEqual([f.access().kind,f.access().until],['cancelled',until]);
});

test('a subscription is limited to cards once, after the access, and again after a failure',async t=>{
  const f=await fixture(t),asked=()=>f.state.calls.filter(name=>name==='subscription-cards').length;f.start();await f.settle();f.paid();f.state.cardsRefused=true;
  f.api.handleWebhook(f.notification());await f.settle();assert.equal(f.access().kind,'paid');assert.equal(asked(),1);
  for(let i=0;i<3;i++){f.advance(15*60_000);await f.settle();}
  assert.equal(asked(),4);assert.equal(f.access().kind,'paid');assert.deepEqual(f.events,[{event:'cards_only_failed',accountId:f.owner.account.id,subscriptionId:'sub_Owner'}]);
  f.state.cardsRefused=false;f.advance(15*60_000);await f.settle();assert.equal(asked(),5);assert.deepEqual(f.state.subscription.payment_settings.payment_method_types,['card']);
  f.advance(86_400_000);assert.equal(await f.settle(),1);assert.equal(asked(),5);
});

test('a subscription that is ending is not limited to cards',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.state.subscription.cancel_at_period_end=true;f.api.handleWebhook(f.notification());await f.settle();
  assert.equal(f.access().kind,'cancelled');assert.equal(f.state.calls.includes('subscription-cards'),false);
});

test('a reader who asks for a check while one waits gets that one',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();
  const ask=key=>f.api.handleBilling(f.ctx({requestKey:key},'/account/billing/reconcile')).body.operation.id;
  const first=ask('one');assert.equal(ask('two'),first);f.api.handleWebhook(f.notification());assert.equal(await f.settle(),1);
  assert.notEqual(ask('three'),first);
});

test('a deletion whose attempts fail is tried again without the reader, also after the billing settings changed',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.state.unavailable=true;await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'failed');f.api.cleanup();assert.equal(f.state.subscription.status,'active');
  for(const settings of [f.config.stripeBilling,f.queueConfig.stripeBilling])Object.assign(settings,{portalConfigurationId:'bpc_Changed'});
  f.state.unavailable=false;f.advance(60_000);assert.equal(await f.settle(),1);f.api.cleanup();assert.equal(f.state.subscription.status,'canceled');
  // The proof does not expire: the reader finishes whenever they come back.
  f.advance(3*86_400_000);assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('deletion waits only while a session whose creation went unanswered can still appear',async t=>{
  const f=await fixture(t,{hooks:{checkout:()=>{throw new Error('synthetic lost response');}}});f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});assert.equal((await f.work()).result.errorCode,'billing_termination_pending');f.api.cleanup();
  f.advance(5*60_000);await f.settle();f.api.cleanup();await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  f.advance(4*60_000);await f.settle();f.api.cleanup();assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('deletion goes on to the subscription a reader started while the session was being expired',async t=>{
  let f;f=await fixture(t,{hooks:{expire:()=>f.paid()}});f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.subscription.status,'canceled');
});

test('an operator deletes an account without its session, and its subscription ends first',async t=>{
  const f=await durableFixture(t),accountId=f.owner.account.id,remove=()=>deleteAccount({db:f.app.store.db,auth:f.app.auth,input:`person@example.test\n${accountId}\n`});f.start();await f.work();f.paid();f.api.handleBilling(f.ctx({requestKey:'paid'},'/account/billing/reconcile'));await f.work();
  assert.equal(findAccount({db:f.app.store.db,address:'person@example.test'}).subscriptions[0].status,'active');assert.equal(findAccount({db:f.app.store.db,address:'person@example.test'}).closing,false);f.app.auth.logout(f.owner.token);
  assert.deepEqual(await remove(),{accountId,deletion:'waiting_for_billing'});assert.equal(findAccount({db:f.app.store.db,address:'person@example.test'}).closing,true);
  assert.deepEqual(readFileSync(deletionJournalPath(f.config.dbPath),'utf8').trimEnd().split('\n').slice(1).map(line=>JSON.parse(line).kind),['account_closing']);
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.subscription.status,'canceled');
  // Nobody has to ask again: the API's maintenance finishes it.
  f.advance(60_000);await f.reopen();assert.deepEqual(await remove(),{accountId,deletion:'no_such_account'});assert.equal(findAccount({db:f.app.store.db,address:'person@example.test'}),null);
});

test('a failing billing cleanup stops neither another account nor its deletion',async t=>{
  const f=await fixture(t);f.start();await f.work();f.advance(2*86_400_000);
  f.app.store.db.exec("CREATE TRIGGER keep_url BEFORE UPDATE OF url ON justup_billing_operations BEGIN SELECT raise(ABORT,'synthetic damage'); END");
  assert.throws(()=>f.api.cleanup(),/synthetic damage/);
  const other=f.app.auth.signIn({email:'unrelated@example.test'});
  assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET',other)).status,200);
  assert.deepEqual(await f.app.auth.deleteAccount(other.token),{deleted:true});
});

test('account deletion keeps all data until termination, then erases every owned billing and redemption row',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.ok(f.app.auth.session(f.owner.token));assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.subscription.status,'canceled');
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
  for(const table of ['auth_accounts','auth_sessions','access_free_periods','access_subscriptions','access_billing_events','justup_billing_accounts','justup_billing_operations','justup_billing_charges','justup_tasks'])assert.equal(f.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  f.api.handleWebhook(f.notification('evt_Late'));assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_accounts').get().n,0);
});

test('a provider outage never reports deletion and explicit retry can finish without tombstones',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.work();f.state.unavailable=true;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});assert.equal((await f.work()).result.status,'failed');
  assert.ok(f.app.auth.session(f.owner.token));assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM auth_accounts').get().n,1);
  f.state.unavailable=false;f.advance(5001);await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('billing closure fences a checkout already waiting on its provider and never reveals the late URL',async t=>{
  let started,release;const waiting=new Promise(resolve=>{started=resolve;});
  const f=await fixture(t,{hooks:{checkout:async()=>{started();await new Promise(resolve=>{release=resolve;});}}});
  const first=f.start(),working=f.work();await waiting;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});release();
  assert.equal((await working).result.status,'failed');
  assert.equal(f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${first.body.operation.id}`,'GET')).body.operation.url,null);
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.checkouts[0].status,'expired');
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('a cancelled subscription counts for the deletion notice only while its paid time runs',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();
  const period={start:f.now()/1000-604740,end:f.now()/1000+60},access=()=>f.app.auth.accessForAccount(f.owner.account.id);
  Object.assign(f.state.subscription.items.data[0],{current_period_start:period.start,current_period_end:period.end});f.state.invoice.lines.data[0].period=period;
  f.state.subscription.cancel_at_period_end=true;f.api.handleWebhook(f.notification());await f.work();
  assert.deepEqual([access().kind,access().subscribed],['cancelled',true]);
  f.advance(120_000);f.api.refreshAvailability();f.state.subscription.status='canceled';f.api.handleWebhook(f.notification('evt_PeriodOver'));assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.store.db.prepare('SELECT status FROM access_subscriptions').get().status,'cancelled');
  assert.equal(access().kind,'expired');assert.equal('subscribed' in access(),false);
});

test('an unaware auth deletion is blocked by provider-table foreign keys and rolls back',async t=>{
  const f=await fixture(t);f.start();await f.work();
  const unaware=createAuth({db:f.app.store.db,now:f.now});
  await assert.rejects(unaware.deleteAccount(f.owner.token));
  assert.ok(unaware.session(f.owner.token));assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_accounts').get().n,1);
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM auth_accounts').get().n,1);
});

test('a failed customer creation blocks neither another purchase nor deletion, however long ago it was',async t=>{
  for(const wait of [0,24*3_600_000]){
    // Stripe repeats a stored failure for the same key.
    const stored=new Set(),f=await fixture(t,{hooks:{customer:({idempotencyKey})=>{if(!stored.size)stored.add(idempotencyKey);if(stored.has(idempotencyKey))throw new Error('synthetic stored failure');}}});
    f.start();assert.equal((await f.work()).result.status,'failed');f.advance(wait);
    assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.canCheckout,true);
    f.start('again');assert.equal((await f.work()).result.status,'succeeded');
    assert.equal(new Set(f.state.customerKeys).size,2);assert.equal(f.state.checkouts.length,1);
    await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
    assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
  }
});

test('an account whose customer was never recorded is deleted without asking Stripe',async t=>{
  for(const wait of [0,24*3_600_000]){
    const f=await fixture(t,{hooks:{customer:()=>{throw new Error('synthetic lost response');}}});
    f.start();await f.work();f.advance(wait);const calls=f.state.calls.length;
    await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
    assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.calls.length,calls);
    assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
  }
});

test('a customer created while the account is being deleted is not recorded and gets no session',async t=>{
  let started,release;const waiting=new Promise(resolve=>{started=resolve;});
  const f=await fixture(t,{hooks:{customer:async()=>{started();await new Promise(resolve=>{release=resolve;});}}});
  f.start();const working=f.work();await waiting;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  release();assert.equal((await working).result.status,'failed');assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.store.db.prepare('SELECT customer_id FROM justup_billing_accounts').get().customer_id,null);assert.equal(f.state.checkouts.length,0);
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('an aborted checkout cannot commit a hosted URL even when a fake provider ignores cancellation',async t=>{
  const controller=new AbortController();
  const f=await fixture(t,{hooks:{checkout:()=>controller.abort()}});const operation=f.start();
  assert.equal((await f.work({signal:controller.signal})).result.errorCode,'task_interrupted');
  assert.equal(f.app.store.db.prepare('SELECT url FROM justup_billing_operations WHERE id=?').get(operation.body.operation.id).url,null);
  assert.equal(f.app.store.db.prepare('SELECT status FROM justup_billing_operations WHERE id=?').get(operation.body.operation.id).status,'ambiguous');
});

test('closure during payment retrieval cannot publish a paid entitlement or recreate provider identity',async t=>{
  let f,once=true;
  f=await fixture(t,{hooks:{subscription:async()=>{if(once){once=false;await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});}}}});
  f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());assert.equal((await f.work()).result.status,'failed');
  const paid=f.app.store.db.prepare('SELECT paid_through_at,reconcile_pending FROM access_subscriptions').get();assert.equal(paid.paid_through_at,null);assert.equal(paid.reconcile_pending,1);
  assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
});

test('restore invalidation removes URL and termination authority',async t=>{
  const f=await fixture(t);const operation=f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});await f.work();
  f.app.auth.invalidateAllSessions();
  const row=f.app.store.db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get();assert.equal(row.termination_verified_at,null);
  assert.equal(f.app.store.db.prepare('SELECT url FROM justup_billing_operations WHERE id=?').get(operation.body.operation.id).url,null);
  assert.equal(f.app.auth.session(f.owner.token),null);
});

test('policy closure blocks new billing and payment grants while provider termination remains available',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());
  f.config.policiesReviewed=false;f.api.refreshAvailability();assert.equal(await f.settle(),0);assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
  assert.throws(()=>f.api.handleBilling(f.ctx({requestKey:'manage'},'/account/billing/manage')),{code:'policy_unavailable'});
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});assert.equal((await f.work()).result.status,'succeeded');
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('HTTP webhook exception is exact and signed, ordinary billing still requires owner Origin CSRF and locale',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();await new Promise(resolve=>f.app.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${f.app.server.address().port}/api/v1`,cookie=`__Host-justup_session=${f.owner.token}`;
  const session=await(await fetch(`${base}/session`,{headers:{Cookie:cookie}})).json();assert.equal(session.capabilities.billing,true);assert.equal(session.access.billingEnabled,true);
  const notice=f.notification();
  const sent=await fetch(`${base}/billing/stripe/webhook`,{method:'POST',headers:{'Content-Type':'application/json','Stripe-Signature':notice.signature},body:notice.body});assert.equal(sent.status,200);
  const bad=await fetch(`${base}/billing/stripe/webhook`,{method:'POST',headers:{'Content-Type':'application/json','Stripe-Signature':notice.signature},body:Buffer.from('{}')});assert.equal(bad.status,400);
  const browser=await fetch(`${base}/billing/stripe/webhook`,{method:'POST',headers:{'Content-Type':'application/json','Stripe-Signature':notice.signature,Origin:ORIGIN},body:notice.body});assert.equal(browser.status,400);
  const headers={Cookie:cookie,'Content-Type':'application/json',Origin:ORIGIN,'X-CSRF-Token':session.csrfToken};
  assert.equal((await fetch(`${base}/account/billing/manage`,{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json'},body:'{"requestKey":"no-origin"}'})).status,403);
  assert.equal((await fetch(`${base}/account/billing/manage`,{method:'POST',headers,body:'{"requestKey":"proper"}'})).status,202);
});

test('a deletion that waits for Stripe takes the known-browser cookie at once, and a sign-in meanwhile sets none',async t=>{
  const f=await fixture(t,{storage:SIGN_IN_CONFIG_WITH_BILLING});f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  await new Promise(resolve=>f.app.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${f.app.server.address().port}/api/v1`,mailbox=createCodeMailbox({db:f.app.store.db,now:f.now}),email=f.owner.account.email;
  const browser=(...start)=>{const jar=new Map(start);let csrf;return {jar,async call(method,path,body){
    const response=await fetch(base+path,{method,headers:{Cookie:[...jar].map(pair=>pair.join('=')).join('; '),...(method==='GET'?{}:{Origin:ORIGIN,'X-CSRF-Token':csrf,'Content-Type':'application/json'})},...(body?{body:JSON.stringify(body)}:{})});
    for(const value of response.headers.getSetCookie()){const [pair]=value.split(';'),at=pair.indexOf('=');if(/Max-Age=0$/.test(value))jar.delete(pair.slice(0,at));else jar.set(pair.slice(0,at),pair.slice(at+1));}
    const json=await response.json();csrf=json.csrfToken??csrf;return {status:response.status,code:json.error?.code,body:json};}};};
  const signIn=async({call})=>{await call('GET','/session');return signInWithCode({post:(path,body)=>call('POST',path,body),mailbox,email,usageVersion:'test-v1'});};
  const first=browser();assert.equal((await signIn(first)).status,200);assert.ok(first.jar.has('__Host-justup_known'));await first.call('GET','/session');
  const waiting=await deleteAccountWithCode({call:first.call,mailbox});assert.equal(waiting.status,409);assert.equal(waiting.code,'billing_termination_pending');
  assert.equal(first.jar.has('__Host-justup_known'),false);assert.ok(first.jar.has('__Host-justup_session'));
  const second=browser(),again=await signIn(second);assert.equal(again.status,200);assert.equal(second.jar.has('__Host-justup_known'),false);assert.equal(again.body.authentication.personCheck.required,true);
});

// Opens the webhook route by hand, so that a test decides how much of the body is sent. `answer` resolves with the
// status, or with null when the server ends the connection without one; `closed` when the connection is gone.
async function webhookRoute(f){
  await new Promise(resolve=>f.app.server.listen(0,'127.0.0.1',resolve));
  const {port}=f.app.server.address(),path='/api/v1/billing/stripe/webhook';
  return {
    async send({body,signature},headers={}){const response=await fetch(`http://127.0.0.1:${port}${path}`,{method:'POST',headers:{'Content-Type':'application/json',...(signature===undefined?{}:{'Stripe-Signature':signature}),...headers},body});await response.arrayBuffer();return response.status;},
    slow({body,signature},{sent=1,to=path,headers={}}={}){
      const socket=connect(port,'127.0.0.1');let answered,ended;const answer=new Promise(resolve=>{answered=resolve;}),closed=new Promise(resolve=>{ended=resolve;});
      socket.once('data',data=>answered(Number(String(data).split(' ')[1])));socket.on('error',()=>{});socket.on('close',()=>{answered(null);ended();});
      const lines={Host:'127.0.0.1','Content-Type':'application/json','Content-Length':body.length,...(signature===undefined?{}:{'Stripe-Signature':signature}),...headers};
      socket.write(`POST ${to} HTTP/1.1\r\n${Object.entries(lines).map(([k,v])=>`${k}: ${v}\r\n`).join('')}\r\n`);socket.write(body.subarray(0,sent));
      return {answer,closed,finish:()=>socket.write(body.subarray(sent)),drop:()=>socket.destroy()};
    }};
}
const wellFormed=f=>`t=${Math.floor(f.now()/1000)},v1=${'a'.repeat(64)}`;

test('signed events are not counted against a network, and events without a customer are accepted and ignored',async t=>{
  const f=await fixture(t,{storage:{rateLimits:{webhook:2}}});f.start();await f.work();f.paid();const route=await webhookRoute(f);
  for(let index=0;index<5;index++)assert.equal(await route.send(f.notification(`evt_${index}`)),200);
  assert.equal(await route.send(f.notification('evt_Guest',{...f.state.charge,customer:null},'charge.refunded')),200);
  const bad={...f.notification(),signature:'t=1,v1=bad'};
  assert.deepEqual([await route.send(bad),await route.send(bad),await route.send(bad)],[400,400,429]);
  assert.equal(await route.send(f.notification('evt_AfterLimit')),200);
});

test('events of another Stripe account from the same address do not keep ours out',async t=>{
  const f=await fixture(t,{storage:{rateLimits:{webhook:2}}});f.start();await f.work();f.paid();const route=await webhookRoute(f);
  for(let index=0;index<40;index++)assert.equal(await route.send({...f.notification(`evt_Foreign${index}`),signature:wellFormed(f)}),400);
  assert.equal(await route.send(f.notification('evt_Ours')),200);
});

test('what the webhook can refuse without the body is refused before the body arrives, and the connection ends',async t=>{
  const body=Buffer.alloc(100_000,' ');
  const f=await fixture(t),route=await webhookRoute(f);
  for(const [signature,headers] of [[undefined,{}],['',{}],['garbage',{}],[`t=1,v1=${'a'.repeat(64)}`,{}],[wellFormed(f),{Origin:ORIGIN}]]){
    const request=route.slow({body,signature},{headers});assert.equal(await request.answer,400,`${signature}`);await request.closed;
  }
});

test('without configured billing the webhook address does not exist, and nothing of a request is read or counted',async t=>{
  const f=await fixture(t,{storage:{stripeBilling:undefined,plusOnSale:false,rateLimits:{webhook:1}}}),route=await webhookRoute(f),body=Buffer.alloc(200_000,' ');
  let read=0;f.app.server.prependListener('request',request=>{const on=request.on;request.on=function(name,...rest){if(['data','readable'].includes(name))read++;return on.call(this,name,...rest);};});
  for(const signature of [undefined,'garbage',wellFormed(f),wellFormed(f)]){
    const request=route.slow({body,signature});assert.equal(await request.answer,404);await request.closed;
  }
  assert.equal(read,0);
});

test('slow bodies cannot hold every place: the oldest gives up its own, and a real event is accepted at once',async t=>{
  const f=await fixture(t,{storage:{webhookBodyMs:3000}});f.start();await f.work();f.paid();const route=await webhookRoute(f),body=Buffer.alloc(1000,' ');
  const held=Array.from({length:17},()=>route.slow({body,signature:wellFormed(f)})),answers=held.map(request=>request.answer);
  // The first answer shows that sixteen are being read and the seventeenth has taken a place.
  assert.equal(await Promise.race(answers),503);
  assert.equal(await route.send(f.notification('evt_Ours')),200);
  assert.deepEqual((await Promise.all(answers)).sort(),[...Array(15).fill(400),503,503]);await Promise.all(held.map(request=>request.closed));
});

test('slow bodies from one address never end the body of another',async t=>{
  const secret=Buffer.alloc(32,7).toString('base64url'),from=ip=>({headers:{'X-Justup-Ingress':secret,'X-Justup-Client-IP':ip}});
  const f=await fixture(t,{storage:{trustedIngressSecret:secret}});f.start();await f.work();f.paid();const route=await webhookRoute(f),body=Buffer.alloc(1000,' ');
  let ended=0;const flood=()=>Array.from({length:16},()=>{const request=route.slow({body,signature:wellFormed(f)},from('192.0.2.1'));void request.answer.then(status=>{if(status===503)ended++;});return request;});
  const until=async count=>{while(ended<count)await new Promise(resolve=>setTimeout(resolve,5));};
  const slow=flood(),real=route.slow(f.notification('evt_Ours'),from('198.51.100.1'));
  // Every place is taken once the first slow body has ended. The next sixteen each end another one.
  await until(1);slow.push(...flood());await until(17);
  real.finish();assert.equal(await real.answer,200);real.drop();slow.forEach(request=>request.drop());
});

test('a signed event whose body arrives in two parts is accepted',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();const route=await webhookRoute(f),request=route.slow(f.notification());
  await new Promise(resolve=>setTimeout(resolve,50));request.finish();assert.equal(await request.answer,200);request.drop();
});

test('a signed event that arrives in many small pieces is accepted, and a body of undeclared length ends at 256 KiB',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();const route=await webhookRoute(f),notice=f.notification(),port=f.app.server.address().port;
  const send=async(pieces,signature)=>new Promise((resolve,reject)=>{
    const request=httpRequest({port,host:'127.0.0.1',path:'/api/v1/billing/stripe/webhook',method:'POST',agent:false,headers:{'Content-Type':'application/json','Stripe-Signature':signature}},response=>{response.resume();resolve(response.statusCode);});
    request.on('error',reject);for(const piece of pieces)request.write(piece);request.end();});
  const bytes=Buffer.from(notice.body);assert.equal(await send(Array.from(bytes,(_,index)=>bytes.subarray(index,index+1)),notice.signature),200);
  assert.equal(await send(Array(5).fill(Buffer.alloc(60_000,' ')),wellFormed(f)),400);
});

test('one account holds at most 32 unfinished bodies, and others are not affected',async t=>{
  const f=await fixture(t,{storage:{rateLimits:{mutation:100}}}),route=await webhookRoute(f),base=`http://127.0.0.1:${f.app.server.address().port}/api/v1`;
  const Cookie=`__Host-justup_session=${f.owner.token}`,{csrfToken}=await(await fetch(`${base}/session`,{headers:{Cookie}})).json(),headers={Cookie,Origin:ORIGIN,'X-CSRF-Token':csrfToken},body=Buffer.alloc(1000,' ');
  const held=Array.from({length:32},()=>route.slow({body},{to:'/api/v1/workspace',headers}));
  const next=async()=>(await fetch(`${base}/auth/logout-check`,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:'{}'})).status;
  let status;do{status=await next();}while(status!==429);
  held.forEach(request=>request.drop());
  do{status=await next();}while(status===429);assert.equal(status,404);
});

test('API and queue roles enforce mode/key matching, reject sk_live_, extra fields and legacy enabled/offers settings',async t=>{
  const f=await fixture(t);
  const liveQueue={...f.queueConfig.stripeBilling,mode:'live',apiKey:'rk_live_Synthetic'};
  assert.deepEqual(validateStripeBillingConfig(liveQueue),liveQueue);
  assert.deepEqual(validateStripeBillingConfig({mode:'off'}),{mode:'off'});
  assert.deepEqual(validateStripeBillingConfig({mode:'off'},{role:'api'}),{mode:'off'});
  for(const bad of [
    {...f.queueConfig.stripeBilling,apiKey:'sk_live_Unsafe'},{...f.queueConfig.stripeBilling,apiKey:'rk_live_Unsafe'},
    {...liveQueue,apiKey:'sk_live_Unsafe'},{...liveQueue,apiKey:'rk_test_Unsafe'},{...liveQueue,apiKey:'sk_test_Unsafe'},
    {enabled:true,accountId:'acct_Sandbox',portalConfigurationId:'bpc_Justup',origin:ORIGIN,apiKey:'rk_test_Legacy'},
    {enabled:false},{mode:'off',accountId:'acct_Sandbox'},{...f.queueConfig.stripeBilling,mode:'sandbox'},
    {...f.queueConfig.stripeBilling,unexpected:true},{...f.queueConfig.stripeBilling,offers:{weekly:{priceId:'price_W',currency:'usd',amount:300},monthly:{priceId:'price_M',currency:'usd',amount:1000}}},
  ])assert.throws(()=>validateStripeBillingConfig(bad));
  assert.throws(()=>validateStripeBillingConfig({...f.config.stripeBilling,apiKey:'rk_test_NotApi'},{role:'api'}));
  // stripeBillingFromEnv: absent or off -> {mode:'off'}, test/live valid, any other word fails.
  assert.deepEqual(stripeBillingFromEnv({}),{mode:'off'});
  assert.deepEqual(stripeBillingFromEnv({JUSTUP_STRIPE_MODE:'off'}),{mode:'off'});
  const envBase={JUSTUP_ORIGIN:ORIGIN,JUSTUP_STRIPE_ACCOUNT_ID:'acct_Env',JUSTUP_STRIPE_PORTAL_CONFIGURATION_ID:'bpc_Env',JUSTUP_STRIPE_WEBHOOK_SECRET:'whsec_synthetic_endpoint_secret_value'};
  for(const mode of ['test','live'])assert.equal(stripeBillingFromEnv({...envBase,JUSTUP_STRIPE_MODE:mode}).mode,mode);
  for(const bad of ['','true','false','sandbox','LIVE'])assert.throws(()=>stripeBillingFromEnv({...envBase,JUSTUP_STRIPE_MODE:bad}));
  assert.deepEqual(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.offers,[
    {plan:'weekly',currency:'usd',amount:300,interval:'week'},{plan:'monthly',currency:'usd',amount:1000,interval:'month'}]);
});


test('a refund reported while a check is reading is settled by the next one',async t=>{
  let release,read;const paused=new Promise(resolve=>{read=resolve;});let block=false;
  const f=await fixture(t,{hooks:{charge:async()=>{if(block){block=false;read();await new Promise(resolve=>{release=resolve;});}}}});
  f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.api.handleBilling(f.ctx({requestKey:'before-refund'},'/account/billing/reconcile'));block=true;const older=f.work();await paused;
  Object.assign(f.state.charge,{amount_refunded:300,refunded:true});f.api.handleWebhook(f.notification('evt_ConcurrentRefund',f.state.charge,'charge.refunded'));
  release();assert.equal((await older).result.status,'succeeded');assert.equal(await f.settle(),1);
  assert.equal(f.access().fullAccess,false);assert.equal(f.state.subscription.status,'canceled');
});

for(const restart of [false,'restart','upgrade'])test(`an unseen old subscription cannot take replacement ownership${restart?` after cleanup and ${restart}`:''}`,async t=>{
  const directory=mkdtempSync(join(tmpdir(),'justup-billing-generation-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const f=await fixture(t,{storage:{dbPath:join(directory,'billing.sqlite')}});f.start();await f.work();f.paid();
  const period={start:f.now()/1000-604740,end:f.now()/1000+60};
  Object.assign(f.state.subscription.items.data[0],{current_period_start:period.start,current_period_end:period.end});f.state.invoice.lines.data[0].period=period;
  f.api.handleWebhook(f.notification());await f.work();
  f.state.subscription.status='canceled';f.api.handleWebhook(f.notification('evt_Canceled'));await f.work();
  f.advance(32*60_000);await f.settle();const replacement=f.start('replacement');await f.work();
  const canceled=structuredClone(f.state.subscription);f.state.previousSubscription=canceled;
  const paidReplacement=()=>{f.paid();for(const name of ['subscription','invoice','intent','charge','checkouts'])f.state[name]=JSON.parse(JSON.stringify(f.state[name]).replaceAll('sub_Owner','sub_Replacement').replaceAll('in_Paid','in_Replacement').replaceAll('pi_Owner','pi_Replacement').replaceAll('ch_Owner','ch_Replacement'));};
  if(restart){
    paidReplacement();f.advance(2*86_400_000);
    if(restart==='upgrade'){
      f.app.store.db.prepare("UPDATE justup_billing_operations SET created_at=CASE WHEN id=? THEN 1 ELSE ? END,resource_kind='checkout' WHERE kind='checkout'").run(replacement.body.operation.id,f.now()+86_400_000);
      f.app.store.db.exec('ALTER TABLE justup_billing_accounts DROP COLUMN current_checkout_operation_id');
    }else f.api.cleanup();
    await f.reopen();f.api.cleanup();
    if(restart==='upgrade'){
      const held=f.app.store.db.prepare("SELECT status,error_code FROM justup_billing_operations WHERE kind='checkout'").all();
      assert.equal(held.length,2);assert.ok(held.every(row=>row.status==='ambiguous'&&row.error_code==='billing_operator_reconciliation_required'));
      const before=f.app.store.db.prepare('SELECT subscription_id FROM justup_billing_accounts').get().subscription_id;
      for(const [event,object] of [['evt_LegacyOld',canceled],['evt_LegacyNew',f.state.subscription]]){
        f.api.handleWebhook(f.notification(event,object));assert.equal((await f.work()).result.errorCode,'billing_operator_reconciliation_required');
        assert.equal(f.app.store.db.prepare('SELECT subscription_id FROM justup_billing_accounts').get().subscription_id,before);assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
      }
      assert.throws(()=>f.start('legacy-ambiguous-replacement'),{code:'billing_pending'});return;
    }
    assert.equal(f.app.store.db.prepare('SELECT current_checkout_operation_id FROM justup_billing_accounts').get().current_checkout_operation_id,replacement.body.operation.id);
    const proof=f.app.store.db.prepare('SELECT resource_id,url FROM justup_billing_operations WHERE id=?').get(replacement.body.operation.id);assert.ok(proof.resource_id);assert.equal(proof.url,null);
  }
  f.api.handleWebhook(f.notification('evt_UnseenOld',canceled));assert.equal((await f.work()).result.status,'succeeded');
  if(!restart)paidReplacement();
  f.api.handleWebhook(f.notification('evt_NewSubscription'));assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.store.db.prepare('SELECT subscription_id FROM justup_billing_accounts').get().subscription_id,'sub_Replacement');
  assert.equal(f.app.auth.session(f.owner.token).access.kind,'paid');
});

test('account deletion retries the same termination record after three crashed task leases',async t=>{
  const f=await fixture(t);f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  const original=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();
  for(let attempt=0;attempt<3;attempt++){
    const task=f.app.tasks.claim({workerId:`crash-${attempt}`,kinds:['billing_terminate'],leaseMs:1000});assert.ok(task);f.advance(1001);f.app.tasks.recover();
  }
  assert.equal(f.app.tasks.get(f.owner.account.id,original.task_id).status,'failed');f.advance(5001);f.queue.reconcileCompletedTasks?.();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  const retried=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();
  assert.equal(retried.id,original.id);assert.notEqual(retried.task_id,original.task_id);
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('accounts that use up their own limits block neither other buyers nor webhooks nor their own deletion',async t=>{
  const f=await fixture(t),db=f.app.store.db,people=[f.owner];
  for(let index=0;index<3;index++){const person=f.signIn(`busy-${index}@example.test`);people.push(person);}
  const ask=(person,path,body)=>f.api.handleBilling(f.ctx(body,path,'POST',person));
  // Four accounts fill the store with everything a reader can start. None of them has paid.
  const fill=db.prepare(`INSERT INTO justup_billing_operations(id,account_id,kind,request_key,input_hash,locale,policy_key,configuration_hash,created_at,updated_at,status) VALUES(?,?,?,?,'x','en','x','x',?,?,'ready')`);
  f.start();await f.work();
  for(const person of people){
    if(person!==f.owner)db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,customer_id,locale,policy_key) VALUES(?,?,?,'en','x')").run(person.account.id,person.account.id,`cus_${people.indexOf(person)}`);
    for(let index=0;index<32;index++)fill.run(`page-${person.account.id}-${index}`,person.account.id,'checkout',`page-${index}`,f.now(),f.now());
    for(let index=0;index<10;index++){ask(person,'/account/billing/reconcile',{requestKey:`check-${index}`});await f.work();}
    assert.throws(()=>ask(person,'/account/billing/reconcile',{requestKey:'one-more'}),error=>error.code==='rate_limit'&&error.retryAfter===3600);
    assert.throws(()=>ask(person,'/account/billing/checkout',{plan:'weekly',requestKey:'one-more'}),error=>error.code==='rate_limit'&&error.retryAfter===86_400);
  }
  assert.ok(db.prepare('SELECT count(*) n FROM justup_billing_operations').get().n>128);
  // Someone else buys; the first of the four pays and its webhook grants access.
  const buyer=f.signIn('buyer@example.test');
  assert.equal(ask(buyer,'/account/billing/checkout',{plan:'weekly',requestKey:'buy'}).status,202);db.prepare("UPDATE justup_tasks SET status='cancelled' WHERE owner_id=?").run(buyer.account.id);
  f.paid();assert.equal(f.api.handleWebhook(f.notification()).status,200);await f.settle();assert.equal(f.access().kind,'paid');
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  await f.settle();f.api.cleanup();assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
  // Finished checks leave the store after an hour.
  f.advance(3_600_001);f.api.cleanup();assert.equal(db.prepare("SELECT count(*) n FROM justup_billing_operations WHERE kind='reconcile'").get().n,0);
});


test('96 completed task receipts leave billing termination and exact history retries available',async t=>{
  const f=await fixture(t);f.start();await f.work();const receipts=retainSyntheticHistory(f,95),db=f.app.store.db;
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks').get().n,96);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_tasks WHERE status IN ('pending','running')").get().n,0);
  const before=db.prepare('SELECT * FROM justup_tasks ORDER BY id').all();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  const termination=db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.ok(termination.task_id);
  assert.deepEqual(db.prepare('SELECT * FROM justup_tasks WHERE id<>? ORDER BY id').all(termination.task_id),before);
  for(const receipt of receipts)assert.equal(f.app.tasks.enqueue(receipt.input).id,receipt.id);
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
  for(const receipt of receipts)assert.equal(f.app.tasks.get(receipt.input.ownerId,receipt.id).status,'succeeded');
});

test('2048 fresh terminal receipts retain evidence while first deletion gets bounded termination progress',async t=>{
  const f=await fixture(t);f.start();await f.work();retainSyntheticHistory(f,2047);const db=f.app.store.db;
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks').get().n,2048);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_tasks WHERE status IN ('pending','running')").get().n,0);
  const before=db.prepare('SELECT * FROM justup_tasks ORDER BY id').all(),calls=f.state.calls.length;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  const reserved=db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();
  assert.equal(db.prepare('SELECT closing_revision FROM justup_billing_accounts').get().closing_revision,1);
  assert.equal(db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get().termination_verified_at,null);
  assert.ok(f.app.auth.session(f.owner.token));assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
  assert.equal(f.state.calls.length,calls);assert.throws(()=>f.start('closed-at-retained-cap'),{code:'billing_termination_pending'});
  assert.deepEqual(db.prepare('SELECT * FROM justup_tasks WHERE id<>? ORDER BY id').all(reserved.task_id??''),before);
  assert.ok(reserved.task_id,'fresh ordinary receipts must leave bounded billing-termination progress');
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('a full system lane keeps billing closed and its single termination reservation retryable',async t=>{
  const f=await fixture(t);f.start();await f.work();
  const active=f.app.tasks.enqueue({ownerId:f.owner.account.id,kind:'synthetic_foreground',requestKey:'active',payload:{}});
  const claim=f.app.tasks.claim({workerId:'active-worker',kinds:['synthetic_foreground'],leaseMs:90_000});assert.equal(claim.id,active.id);
  // Other system work takes all but the two places kept for termination and the Wire; two Wire tasks take those.
  for(let index=0;index<DEFAULT_LANES.system-3;index++)f.app.tasks.enqueue({ownerId:`synthetic-owner-${index}`,kind:'synthetic_foreground',requestKey:`capacity-${index}`,payload:{}});
  for(const week of ['one','two'])f.app.tasks.enqueue({ownerId:'__hiring_wire__',kind:'hiring_wire',requestKey:`week-${week}`,payload:{}});
  assert.equal(f.app.store.db.prepare("SELECT count(*) n FROM justup_tasks WHERE status IN ('pending','running')").get().n,DEFAULT_LANES.system);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  const reserved=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.equal(reserved.task_id,null);
  assert.equal(f.app.store.db.prepare('SELECT closing_revision FROM justup_billing_accounts').get().closing_revision,1);
  assert.throws(()=>f.start('closed'),{code:'billing_termination_pending'});
  assert.equal(f.app.tasks.get(f.owner.account.id,claim.id).leaseToken,claim.leaseToken);
  assert.equal(f.app.tasks.complete(claim.id,claim.leaseToken,{status:'succeeded',output:{released:true}}),true);f.advance(5001);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  const retry=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.equal(retry.id,reserved.id);assert.ok(retry.task_id);
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('termination retry preserves a live task lease and requires the current session',async t=>{
  const f=await fixture(t);f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  const task=f.app.tasks.claim({workerId:'live-termination',kinds:['billing_terminate'],leaseMs:90_000});f.advance(5001);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.equal(f.app.tasks.get(f.owner.account.id,task.id).leaseToken,task.leaseToken);
  f.app.auth.invalidateAllSessions();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'unauthenticated'});
  assert.equal(f.app.tasks.get(f.owner.account.id,task.id).leaseToken,task.leaseToken);
});


test('an abandoned checkout is offered again for the same plan and expired at Stripe before another one is created',async t=>{
  const f=await fixture(t),operation=identifier=>f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${identifier}`,'GET')).body.operation;
  const weekly=f.start().body.operation.id;await f.work();
  assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.canCheckout,true);
  const again=f.start('fresh-page').body.operation;assert.equal(again.status,'pending');assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(operation(again.id).url,'https://checkout.stripe.com/c/pay/cs_test_Owner#synthetic');assert.equal(operation(weekly).url,null);
  assert.equal(f.state.calls.filter(name=>name==='checkout-create').length,1);assert.equal(f.state.calls.includes('checkout-expire'),false);
  const monthly=f.start('other-plan','monthly').body.operation.id;
  assert.throws(()=>f.start('third-press'),{code:'billing_pending'});
  assert.equal((await f.work()).result.status,'succeeded');
  assert.deepEqual(f.state.checkouts.map(value=>[value.id,value.status]),[['cs_test_Owner1','open'],['cs_test_Owner','expired']]);
  assert.ok(f.state.calls.lastIndexOf('checkout-expire')<f.state.calls.lastIndexOf('checkout-create'));
  assert.equal(operation(again.id).status,'failed');assert.equal(operation(again.id).url,null);
  assert.equal(operation(monthly).url,'https://checkout.stripe.com/c/pay/cs_test_Owner1#synthetic');
  // Too little time left to pay in: the same plan gets a new session.
  f.advance(27*60_000);await f.settle();f.start('late','monthly');
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.checkouts.length,3);assert.equal(f.state.checkouts.filter(value=>value.status==='open').length,1);
});

test('the same plan pressed again after paying has the payment checked instead of offering the paid page',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();
  const again=f.start('fresh-page').body.operation.id;assert.equal((await f.work()).result.errorCode,'billing_reconcile_required');
  assert.equal(f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${again}`,'GET')).body.operation.url,null);
  f.api.handleBilling(f.ctx({requestKey:'check'},'/account/billing/reconcile'));await f.settle();assert.equal(f.access().kind,'paid');
});

for(const wait of [90_000,600_000])test(`a purchase that waits ${wait/1000} seconds in the queue still opens a session that runs 31 minutes`,async t=>{
  const f=await fixture(t),{id}=f.start().body.operation;f.advance(wait);assert.equal(f.start().body.operation.id,id);
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.checkouts[0].expires_at,Math.floor((f.now()+31*60_000)/1000));
  const {operation}=f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${id}`,'GET')).body;assert.ok(operation.url);assert.equal(Date.parse(operation.expiresAt),f.state.checkouts[0].expires_at*1000);
});

test('a checkout that is run again after its answer was lost asks for the same session',async t=>{
  const asked=[],stored=new Map();let stop=true;const f=await fixture(t),{createCheckout}=f.client;f.start();f.advance(120_000);f.api.refreshAvailability();
  // Stripe answers a repeated key with the first session; the runner stops before it hears of that one.
  f.client.createCheckout=async(fields,options)=>{asked.push([options.idempotencyKey,fields]);
    if(!stored.has(options.idempotencyKey))stored.set(options.idempotencyKey,await createCheckout(fields,options));
    if(stop){stop=false;f.advance(90_001);f.app.tasks.recover();throw new Error('synthetic lost response');}return structuredClone(stored.get(options.idempotencyKey));};
  const task=f.app.tasks.claim({workerId:'stopped',kinds:f.queue.kinds,leaseMs:90_000});await f.queue.runTask(task);f.api.refreshAvailability();
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(asked.length,2);assert.deepEqual(asked[1],asked[0]);
  assert.equal(f.state.checkouts.length,1);assert.ok(f.start().body.operation.url);
});

test('neither a checkout Stripe refuses to create nor one whose response was lost blocks the next one',async t=>{
  let refused=true;const f=await fixture(t,{hooks:{checkout:()=>{throw Object.assign(new Error('synthetic refusal'),{code:'provider_unavailable',refused});}}});
  f.start();assert.equal((await f.work()).result.status,'failed');
  assert.equal(f.start('after-refusal','monthly').status,202);refused=false;assert.equal((await f.work()).result.status,'failed');
  // The lost request did create a session. Nobody has its URL; it is expired before the next one exists.
  f.state.checkouts.unshift({id:'cs_test_Lost',object:'checkout.session',livemode:false,status:'open',customer:'cus_Owner'});
  const next=f.start('after-lost-response').body.operation;refused=true;await f.work();
  assert.equal(f.state.checkouts.find(value=>value.id==='cs_test_Lost').status,'expired');
  assert.equal(f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${next.id}`,'GET')).body.operation.status,'failed');
});

for(const begun of [false,true])test(`a replacement whose task was lost ${begun?'after':'before'} it reached Stripe does not hold the account`,async t=>{
  const f=await fixture(t);f.start();await f.work();
  const replacement=f.start('other-plan','monthly').body.operation.id;
  if(begun)f.app.store.db.prepare("UPDATE justup_billing_operations SET status='running' WHERE id=?").run(replacement);
  for(let attempt=0;attempt<3;attempt++){assert.ok(f.app.tasks.claim({workerId:'stopped',kinds:f.queue.kinds,leaseMs:90_000}));
    assert.throws(()=>f.start(`while-running-${attempt}`),{code:'billing_pending'});f.advance(90_001);}
  f.app.tasks.recover();
  assert.equal(f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${replacement}`,'GET')).body.operation.status,'failed');
  assert.equal(f.start('next','monthly').status,202);assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.state.checkouts.filter(value=>value.status==='open').length,1);
});

test('an expiry whose response is lost never gives out the dead link again',async t=>{
  let lose='response';const f=await fixture(t,{hooks:{expire:()=>{if(!lose)return;f.state.checkouts[0].status='expired';if(lose==='everything')f.state.unavailable=true;throw new Error('synthetic lost response');}}});
  f.start();await f.work();
  // The session itself shows that it is expired, so the replacement goes on.
  f.start('monthly','monthly');assert.equal((await f.work()).result.status,'succeeded');
  // Nothing can be read any more: the old plan gets a new session, not the old URL.
  lose='everything';f.start('weekly-again');assert.equal((await f.work()).result.status,'failed');lose=null;f.state.unavailable=false;
  const same=f.start('monthly','monthly').body.operation;assert.equal(same.status,'failed');assert.equal(same.url,null);
  const fresh=f.start('monthly-fresh','monthly').body.operation;assert.equal(fresh.status,'pending');assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.state.checkouts.filter(value=>value.status==='open').length,1);
});

test('deletion cancels the subscription even when Stripe cannot list anything, and ignores expired sessions',async t=>{
  const outage={checkoutList:false,subscriptionList:false};
  const f=await fixture(t,{hooks:{checkoutList:()=>{if(outage.checkoutList)throw new Error('synthetic');},subscriptionList:()=>{if(outage.subscriptionList)throw new Error('synthetic');}}});
  f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.work();
  for(let index=0;index<60;index++)f.state.checkouts.push({id:`cs_test_Old${index}`,object:'checkout.session',livemode:false,status:'expired',customer:'cus_Owner'});
  outage.checkoutList=outage.subscriptionList=true;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'failed');assert.equal(f.state.subscription.status,'canceled');
  outage.checkoutList=outage.subscriptionList=false;f.advance(5001);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('deletion cancels a subscription no event has reported yet while checkout sessions cannot be listed',async t=>{
  const f=await fixture(t,{hooks:{checkoutList:()=>{throw new Error('synthetic');}}});f.start();await f.work();f.paid();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'failed');assert.equal(f.state.subscription.status,'canceled');
});

test('a checkout that was paid is never replaced, and a check on return grants the access it bought',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();
  const second=f.start('other-plan','monthly').body.operation.id;assert.equal((await f.work()).result.errorCode,'billing_reconcile_required');
  assert.equal(f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${second}`,'GET')).body.operation.error.code,'billing_reconcile_required');
  assert.equal(f.state.calls.includes('checkout-expire'),false);assert.equal(f.state.calls.filter(name=>name==='checkout-create').length,1);
  f.api.handleBilling(f.ctx({requestKey:'returned'},'/account/billing/reconcile'));assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.auth.session(f.owner.token).access.kind,'paid');
  // The webhook for the same purchase changes nothing.
  f.api.handleWebhook(f.notification());assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.app.auth.session(f.owner.token).access.kind,'paid');
});

test('a reader who pays while the replacement is being prepared keeps the purchase',async t=>{
  let f;f=await fixture(t,{hooks:{expire:()=>f.paid()}});f.start();await f.work();
  f.start('other-plan','monthly');assert.equal((await f.work()).result.errorCode,'billing_reconcile_required');
  assert.equal(f.state.checkouts.length,1);
  f.api.handleBilling(f.ctx({requestKey:'returned'},'/account/billing/reconcile'));assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.auth.session(f.owner.token).access.kind,'paid');
});

test('a first payment that never completes does not stand in the way of another purchase',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();f.state.subscription.status='incomplete';f.state.invoice.status='open';
  f.api.handleWebhook(f.notification());await f.settle();assert.equal(f.access().fullAccess,false);
  f.state.subscription.status='incomplete_expired';f.api.handleWebhook(f.notification('evt_Expired'));await f.settle();
  f.start('again');assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.checkouts[0].status,'open');
  f.advance(86_400_000);f.state.checkouts[0].status='expired';await f.settle();f.advance(86_400_000);assert.equal(await f.settle(),0);
});

test('a former subscriber who abandons a checkout can start another',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();
  const period={start:f.now()/1000-604740,end:f.now()/1000+60};
  Object.assign(f.state.subscription.items.data[0],{current_period_start:period.start,current_period_end:period.end});f.state.invoice.lines.data[0].period=period;
  f.api.handleWebhook(f.notification());await f.work();f.state.subscription.status='canceled';f.api.handleWebhook(f.notification('evt_Canceled'));await f.work();
  f.advance(32*60_000);await f.settle();f.start('abandoned');assert.equal(f.app.auth.session(f.owner.token).access.kind,'expired');await f.work();
  // A late event about the old subscription is settled while the new session is still open.
  f.api.handleWebhook(f.notification('evt_LateCanceled'));assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.auth.session(f.owner.token).access.kind,'expired');assert.equal(f.state.checkouts[0].status,'open');
  f.start('other-plan','monthly');assert.equal((await f.work()).result.status,'succeeded');
  assert.deepEqual(f.state.checkouts.map(value=>value.status),['open','expired','complete']);
});

test('a check settles a session Stripe has expired, and another checkout can start',async t=>{
  const f=await fixture(t);const original=f.start();await f.work();f.advance(32*60_000);
  f.state.checkouts[0].status='expired';f.api.handleBilling(f.ctx({requestKey:'verify-expired'},'/account/billing/reconcile'));assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.store.db.prepare('SELECT resource_kind FROM justup_billing_operations WHERE id=?').get(original.body.operation.id).resource_kind,'expired_checkout');
  assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.canCheckout,true);
  assert.equal(f.start('resolved-replacement').status,202);
});


test('an expired replacement checkout clears the prior subscription pause before another checkout',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();
  const period={start:f.now()/1000-604740,end:f.now()/1000+60};
  Object.assign(f.state.subscription.items.data[0],{current_period_start:period.start,current_period_end:period.end});f.state.invoice.lines.data[0].period=period;
  f.api.handleWebhook(f.notification());await f.work();f.state.subscription.status='canceled';f.api.handleWebhook(f.notification('evt_CanceledForExpiry'));await f.work();
  f.advance(32*60_000);await f.settle();f.start('expires-without-payment');await f.work();f.state.checkouts[0].status='expired';f.advance(32*60_000);
  f.api.handleBilling(f.ctx({requestKey:'verify-replacement-expiry'},'/account/billing/reconcile'));assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.auth.session(f.owner.token).access.kind,'expired');
  assert.equal(f.start('after-proven-expiry').status,202);
});


test('settled replacement retires prior reservations so a third checkout remains possible',async t=>{
  const f=await fixture(t);f.start();await f.work();
  function shortPaid(){f.paid();const period={start:f.now()/1000-604740,end:f.now()/1000+60};Object.assign(f.state.subscription.items.data[0],{current_period_start:period.start,current_period_end:period.end});f.state.invoice.lines.data[0].period=period;}
  shortPaid();f.api.handleWebhook(f.notification());await f.work();f.state.subscription.status='canceled';f.api.handleWebhook(f.notification('evt_FirstCanceled'));await f.work();f.advance(32*60_000);await f.settle();
  f.start('second-generation');await f.work();shortPaid();
  for(const name of ['subscription','invoice','intent','charge','checkouts'])f.state[name]=JSON.parse(JSON.stringify(f.state[name]).replaceAll('sub_Owner','sub_Second').replaceAll('in_Paid','in_Second').replaceAll('pi_Owner','pi_Second').replaceAll('ch_Owner','ch_Second'));
  f.api.handleWebhook(f.notification('evt_SecondPaid'));assert.equal((await f.work()).result.status,'succeeded');
  const first=f.app.store.db.prepare('SELECT status,reconcile_pending FROM access_subscriptions WHERE subscription_hash=?').get(hash('subscription:sub_Owner'));
  assert.deepEqual({...first},{status:'ended',reconcile_pending:0});
  f.state.subscription.status='canceled';f.api.handleWebhook(f.notification('evt_SecondCanceled'));await f.work();f.advance(32*60_000);
  assert.equal(f.app.auth.session(f.owner.token).access.kind,'expired');assert.equal(f.start('third-generation').status,202);
});

test('a checkout that failed before a mutation can reconcile its prior binding and retry safely',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();const period={start:f.now()/1000-604740,end:f.now()/1000+60};
  Object.assign(f.state.subscription.items.data[0],{current_period_start:period.start,current_period_end:period.end});f.state.invoice.lines.data[0].period=period;
  f.api.handleWebhook(f.notification());await f.work();f.state.subscription.status='canceled';f.api.handleWebhook(f.notification('evt_PreMutationCanceled'));await f.work();f.advance(32*60_000);await f.settle();
  f.state.unavailable=true;const failed=f.start('failed-before-price');assert.equal((await f.work()).result.status,'failed');f.state.unavailable=false;
  const before=f.state.calls.filter(name=>name==='checkout-create').length;
  f.api.handleBilling(f.ctx({requestKey:'resolve-no-mutation'},'/account/billing/reconcile'));assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.state.calls.filter(name=>name==='checkout-create').length,before);
  assert.equal(f.app.store.db.prepare('SELECT resource_kind FROM justup_billing_operations WHERE id=?').get(failed.body.operation.id).resource_kind,'unstarted_checkout');
  assert.equal(f.app.auth.session(f.owner.token).access.kind,'expired');assert.equal(f.start('safe-after-price-failure').status,202);
});


for(const legacy of ['single','unknown_customer','unknown_customer_failed','missing_history'])test(`legacy ${legacy} accounts keep their purchase or can be deleted`,async t=>{
  const directory=mkdtempSync(join(tmpdir(),'justup-billing-legacy-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const f=await fixture(t,{storage:{dbPath:join(directory,'billing.sqlite')},hooks:legacy==='single'?{}:{customer:()=>{throw new Error('synthetic lost customer response');}}});
  const first=f.start();await f.work();
  if(legacy==='single')f.paid();
  else if(legacy==='unknown_customer_failed'){
    f.advance(24*3_600_000);f.app.store.db.prepare("UPDATE justup_billing_operations SET status='failed' WHERE id=?").run(first.body.operation.id);
    f.app.store.db.prepare('UPDATE justup_billing_accounts SET closing_revision=1,termination_revision=1,termination_verified_at=?').run(f.now());
  }else if(legacy==='unknown_customer'){
    f.advance(24*3_600_000);f.state.customer.id='cus_SecondUnknown';
    f.app.store.db.prepare('UPDATE justup_billing_accounts SET customer_id=?').run(f.state.customer.id);
  }else{
    const operation=f.app.store.db.prepare('SELECT task_id FROM justup_billing_operations WHERE id=?').get(first.body.operation.id);
    f.app.tasks.delete(f.owner.account.id,operation.task_id);f.app.store.db.prepare('DELETE FROM justup_billing_operations WHERE id=?').run(first.body.operation.id);
  }
  f.app.store.db.exec('ALTER TABLE justup_billing_accounts DROP COLUMN current_checkout_operation_id');await f.reopen();
  if(legacy==='single'){
    f.api.handleWebhook(f.notification('evt_LegacySingle'));assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.app.auth.session(f.owner.token).access.kind,'paid');
  }else{
    await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
    assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
  }
});


async function durableFixture(t,options={}){
  const directory=mkdtempSync(join(tmpdir(),'justup-billing-receipt-'));
  const f=await fixture(t,{...options,storage:{...options.storage,dbPath:join(directory,'billing.sqlite')}});t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return f;
}

function settleRestored(path){const store=openStore(path);try{skipRestoredBilling({db:store.db});}finally{store.close();}}
const billingRow=f=>({...f.app.store.db.prepare('SELECT customer_id,subscription_id FROM justup_billing_accounts').get()});

test('a customer who paid after the backup is linked again and gets paid access',async t=>{
  const f=await durableFixture(t),live=f.config.dbPath,restored=join(dirname(live),'restored.sqlite'),access=()=>f.app.auth.accessForAccount(f.owner.account.id).kind;
  f.start();f.app.store.db.prepare('VACUUM INTO ?').run(restored);await f.work();f.paid();f.api.handleWebhook(f.notification());await f.work();assert.equal(access(),'paid');
  await prepareRestoredDatabase({plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath:restored,journalPath:deletionJournalPath(live),now:f.now});
  await assert.rejects(createApplication({config:{...f.config,dbPath:restored},now:f.now}),/Compare the restored database with Stripe/);
  await assert.rejects(composeRunnerDependencies({config:{dbPath:restored}}),/Compare the restored database with Stripe/);
  const store=openStore(restored);let result;
  try{
    // A failed read changes nothing and the API stays closed.
    f.state.unavailable=true;await assert.rejects(checkRestoredBilling({db:store.db,client:f.client,now:f.now}),/comparison with Stripe failed/);f.state.unavailable=false;
    assert.equal(store.db.prepare('SELECT state FROM justup_billing_restore').get().state,'pending');
    f.state.calls=[];result=await checkRestoredBilling({db:store.db,client:f.client,now:f.now});
  }finally{store.close();}
  assert.deepEqual(f.state.calls,['open-checkouts','open-checkouts','customers','subscriptions']);
  assert.deepEqual(result,{customersLinked:1,subscriptionsLinked:1,unmatchedSubscriptions:[],unmatchedCustomers:[]});
  f.config.dbPath=restored;await f.reopen();assert.equal(access(),'pending');assert.deepEqual(billingRow(f),{customer_id:'cus_Owner',subscription_id:'sub_Owner'});
  await f.settle();assert.equal(access(),'paid');
  // Comparing again does not pause settled access.
  await checkRestoredBilling({db:f.app.store.db,client:f.client,now:f.now});assert.equal(access(),'paid');
});

test('deleting an account whose customer was linked after a restore cancels its subscription',async t=>{
  const f=await fixture(t),db=f.app.store.db;f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.work();
  db.exec('UPDATE justup_billing_accounts SET customer_id=NULL,subscription_id=NULL,settled_invoice_id=NULL');db.exec('DELETE FROM access_subscriptions');
  f.api.pauseRestoredSubscriptions();await checkRestoredBilling({db,client:f.client,now:f.now});
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});await f.work();
  assert.equal(f.state.subscription.status,'canceled');
});

test('customers and subscriptions without exactly one account are listed and stay unlinked',async t=>{
  const f=await fixture(t),db=f.app.store.db;
  await assert.rejects(checkRestoredBilling({db,client:f.client,now:f.now}),/was not restored/);
  f.start();const {billing_reference:reference}=db.prepare('SELECT billing_reference FROM justup_billing_accounts').get(),check=()=>checkRestoredBilling({db,client:f.client,now:f.now});
  const customer=(id,value=reference)=>({id,object:'customer',livemode:false,metadata:value===null?{}:{justup_reference:value}});
  const subscription=(id,owner,value=reference)=>({id,object:'subscription',livemode:false,customer:owner,status:'active',metadata:value===null?{}:{justup_reference:value}});
  f.api.pauseRestoredSubscriptions();
  // Two paying customers claim one reference, one has a reference the backup lacks, and one has none.
  f.state.customers=[customer('cus_First'),customer('cus_Second'),customer('cus_Later','later-reference'),customer('cus_Bare',null)];
  f.state.subscriptions=[subscription('sub_First','cus_First'),subscription('sub_Second','cus_Second'),subscription('sub_Later','cus_Later','later-reference')];
  assert.deepEqual(await check(),{customersLinked:0,subscriptionsLinked:0,unmatchedCustomers:['cus_Bare'],
    unmatchedSubscriptions:[{subscription:'sub_First',customer:'cus_First'},{subscription:'sub_Later',customer:'cus_Later'},{subscription:'sub_Second',customer:'cus_Second'}]});
  assert.deepEqual(billingRow(f),{customer_id:null,subscription_id:null});
  // One listed without a subscription who pays later is reported; the listed payer is not reported twice.
  const event=customer=>f.api.handleWebhook(f.notification(`evt_${customer.slice(4)}`,{...subscription('sub_New',customer),status:'active'}));
  event('cus_Later');assert.deepEqual(f.events,[]);event('cus_Bare');assert.deepEqual(f.events,[{event:'stripe_customer_unknown',customerId:'cus_Bare'}]);
  // One customer with two subscriptions is linked, so that deletion ends both, but the operator picks the right one.
  f.state.customers=[customer('cus_Owner')];f.state.subscriptions=[subscription('sub_One','cus_Owner'),subscription('sub_Two','cus_Owner')];
  const twice=await check();assert.equal(twice.customersLinked,1);assert.equal(twice.subscriptionsLinked,0);assert.equal(twice.unmatchedSubscriptions.length,2);
  // A subscription that contradicts its customer is not linked.
  f.state.subscriptions=[subscription('sub_One','cus_Owner','another-reference')];assert.equal((await check()).unmatchedSubscriptions.length,1);
  assert.deepEqual(billingRow(f),{customer_id:'cus_Owner',subscription_id:null});
});

test('a repeated event of the subscription the operator cancelled leaves access with the linked one',async t=>{
  const f=await fixture(t),db=f.app.store.db,check=()=>checkRestoredBilling({db,client:f.client,now:f.now}),access=()=>f.app.auth.accessForAccount(f.owner.account.id).kind;
  f.start();await f.work();f.paid();f.api.pauseRestoredSubscriptions();
  const extra={...structuredClone(f.state.subscription),id:'sub_Extra'};f.state.subscriptions=[f.state.subscription,extra];
  assert.equal((await check()).unmatchedSubscriptions.length,2);
  // The backup's checkout has to be over before the second comparison can link past it.
  f.advance(32*60_000);f.api.refreshAvailability();extra.status='canceled';f.state.previousSubscription=extra;f.state.subscriptions=[f.state.subscription];
  assert.equal((await check()).subscriptionsLinked,1);await f.settle();assert.equal(access(),'paid');
  f.api.handleWebhook(f.notification('evt_Cancelled',extra,'customer.subscription.deleted'));await f.settle();
  assert.equal(access(),'paid');assert.equal(billingRow(f).subscription_id,'sub_Owner');
});

test('the comparison ends every open checkout of ours first and stays pending while one is open',async t=>{
  let refuse=true;const f=await fixture(t,{hooks:{expire:()=>{if(refuse)throw new Error('synthetic refusal');}}}),db=f.app.store.db,state=()=>db.prepare('SELECT state FROM justup_billing_restore').get().state;
  f.start();await f.work();f.api.pauseRestoredSubscriptions();
  const foreign={id:'cs_test_Foreign',object:'checkout.session',livemode:false,status:'open',customer:'cus_Foreign',metadata:{}};f.state.checkouts.push(foreign);
  const check=()=>checkRestoredBilling({db,client:f.client,now:f.now});
  await assert.rejects(check(),/1 open checkouts could not be expired/);assert.equal(state(),'pending');
  refuse=false;await check();assert.equal(state(),'checked');assert.deepEqual(f.state.checkouts.map(value=>value.status),['expired','open']);
  // With the API open again, a checkout belongs to a reader who may be paying.
  f.state.checkouts[0].status='open';await check();assert.equal(f.state.checkouts[0].status,'open');
});

test('a known customer who completes a second checkout while the comparison expires it gets access once',async t=>{
  // The backup knows an expired checkout; the one opened after it is paid just before it would be expired.
  let f;f=await fixture(t,{hooks:{expire:()=>{f.paid();throw new Error('synthetic refusal of a completed session');}}});const db=f.app.store.db;
  f.start();await f.work();const first=f.state.checkouts[0];first.status='expired';
  f.state.checkouts=[{...structuredClone(first),id:'cs_test_Later',status:'open'},first];f.advance(3_600_000);f.api.refreshAvailability();
  f.api.pauseRestoredSubscriptions();const result=await checkRestoredBilling({db,client:f.client,now:f.now});
  assert.equal(result.subscriptionsLinked,1);assert.deepEqual(result.unmatchedSubscriptions,[]);
  f.api.handleWebhook(f.notification());await f.settle();
  assert.equal(billingRow(f).subscription_id,'sub_Owner');assert.equal(f.app.auth.accessForAccount(f.owner.account.id).kind,'paid');assert.deepEqual(f.events,[]);
  // Nothing of the old checkout holds up the portal, and a second purchase is refused.
  assert.equal(f.api.handleBilling(f.ctx({requestKey:'manage'},'/account/billing/manage')).status,202);assert.throws(()=>f.start('again'),{status:409});
});

test('a closing account gets its customer back for termination',async t=>{
  const f=await fixture(t),db=f.app.store.db;f.start();await f.work();f.paid();
  const forget=()=>{db.exec('UPDATE justup_billing_accounts SET customer_id=NULL,subscription_id=NULL');f.api.pauseRestoredSubscriptions();},check=()=>checkRestoredBilling({db,client:f.client,now:f.now});
  forget();
  db.prepare('UPDATE justup_billing_accounts SET closing_revision=1,termination_revision=1,termination_verified_at=?').run(f.now());
  assert.deepEqual(await check(),{customersLinked:1,subscriptionsLinked:0,unmatchedSubscriptions:[],unmatchedCustomers:[]});
  // The old proof was made without this customer.
  assert.deepEqual({...db.prepare('SELECT customer_id,subscription_id,termination_revision,termination_verified_at FROM justup_billing_accounts').get()},
    {customer_id:'cus_Owner',subscription_id:null,termination_revision:null,termination_verified_at:null});
  assert.equal(db.prepare('SELECT next_check_at FROM justup_billing_accounts').get().next_check_at,0);
});

test('the comparison command reads the runner configuration and names what is missing',async t=>{
  const f=await durableFixture(t),live=f.config.dbPath;f.start();f.api.pauseRestoredSubscriptions();
  const run=(args,stripeBilling=f.queueConfig.stripeBilling)=>restoredBillingCommand({args,env:{JUSTUP_DB_PATH:live},readConfig:async()=>({dbPath:live,stripeBilling}),createClient:()=>f.client,now:f.now});
  await assert.rejects(run([]),/Usage/);await assert.rejects(run(['--check'],{mode:'off'}),/no Stripe key/);
  await assert.rejects(restoredBillingCommand({args:['--check'],env:{}}),/Runner configuration is unavailable/);
  assert.deepEqual(await run(['--check']),{restoredBilling:'checked',customersLinked:0,subscriptionsLinked:0,unmatchedSubscriptions:[],unmatchedCustomers:[]});
  assert.deepEqual(await run(['--skip']),{restoredBilling:'skipped'});
});

test('a failed comparison has a code that tells a wrong key from an outage',async t=>{
  const f=await fixture(t),db=f.app.store.db;
  await assert.rejects(checkRestoredBilling({db,client:f.client,now:f.now}),{code:'not_restored'});
  f.api.pauseRestoredSubscriptions();
  for(const [error,code] of [[{refused:true},'stripe_refused'],[{refused:false},'stripe_unavailable'],[{code:'provider_account_mismatch'},'provider_account_mismatch']])
    await assert.rejects(checkRestoredBilling({db,client:{...f.client,everyCustomer:async()=>{throw Object.assign(new Error('synthetic'),error);}},now:f.now}),{code});
});

test('of two customers with one reference the paying one is linked',async t=>{
  const f=await fixture(t),db=f.app.store.db;f.start();const metadata={justup_reference:db.prepare('SELECT billing_reference FROM justup_billing_accounts').get().billing_reference};
  f.api.pauseRestoredSubscriptions();f.state.customers=['cus_Idle','cus_Paying'].map(id=>({id,object:'customer',livemode:false,metadata}));
  f.state.subscriptions=[{id:'sub_Paid',object:'subscription',livemode:false,customer:'cus_Paying',status:'active',metadata}];
  assert.deepEqual(await checkRestoredBilling({db,client:f.client,now:f.now}),{customersLinked:1,subscriptionsLinked:1,unmatchedSubscriptions:[],unmatchedCustomers:['cus_Idle']});
  assert.deepEqual(billingRow(f),{customer_id:'cus_Paying',subscription_id:'sub_Paid'});
});

test('comparing while the API is open leaves a settled subscription and an open checkout alone',async t=>{
  const f=await fixture(t),db=f.app.store.db,check=()=>checkRestoredBilling({db,client:f.client,now:f.now});
  const row=()=>({...db.prepare('SELECT subscription_id,current_checkout_operation_id FROM justup_billing_accounts').get()});
  f.api.pauseRestoredSubscriptions();skipRestoredBilling({db});
  // The checkout is hosted and unpaid here, while the list still holds an earlier subscription.
  f.start();await f.work();const opened=row(),old={id:'sub_Old',object:'subscription',livemode:false,customer:'cus_Owner',status:'active',metadata:f.state.customer.metadata};
  f.state.subscriptions=[old];assert.equal((await check()).subscriptionsLinked,0);assert.deepEqual(row(),opened);
  f.paid();f.api.handleWebhook(f.notification());await f.work();const paid=row();assert.equal(paid.subscription_id,'sub_Owner');f.advance(3_600_000);
  assert.deepEqual((await check()).unmatchedSubscriptions,[{subscription:'sub_Old',customer:'cus_Owner'}]);assert.deepEqual(row(),paid);
  assert.equal(f.app.auth.accessForAccount(f.owner.account.id).kind,'paid');
});

test('a verified event of an unknown customer is reported once and one that ends billing is not',async t=>{
  const f=await fixture(t),event=(id,customer,type)=>f.api.handleWebhook(f.notification(id,{id:'sub_Unknown',object:'subscription',livemode:false,customer},type));
  assert.deepEqual(event('evt_Ended','cus_Gone','customer.subscription.deleted'),{status:200,body:{received:true}});assert.deepEqual(f.events,[]);
  assert.deepEqual(event('evt_One','cus_Unknown'),{status:200,body:{received:true}});event('evt_Two','cus_Unknown');
  assert.deepEqual(f.events,[{event:'stripe_customer_unknown',customerId:'cus_Unknown'}]);
  f.advance(30*86_400_000);f.api.cleanup();assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_unknown_customers').get().n,0);
});

const DAY=86_400_000;
async function subscriber(t,options={}){const f=await durableFixture(t,{...options,storage:{sessionTtlMs:60*DAY,...options.storage}});f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();assert.equal(f.access().kind,'paid');
  return Object.assign(f,{end:()=>f.state.subscription.items.data[0].current_period_end*1000});}
const dispute=(f,charge='ch_Owner')=>f.api.handleWebhook(f.notification('evt_Dispute',{id:'du_Owner',object:'dispute',livemode:false,charge},'charge.dispute.created'));
// The renewal of the running period: a draft, then (`failed`) an open invoice whose first attempt failed.
async function renewal(f,failed){f.advance(f.end()-f.now()+60_000);f.renew('draft');await f.settle();if(failed){f.advance(3_600_000);f.state.subscription.status='past_due';Object.assign(f.state.invoice,{status:'open',attempt_count:1});await f.settle();assert.equal(f.access().kind,'past_due');}}

for(const [outcome,expected] of [['active','paid'],['canceled','cancelled'],['refunded','expired']])test(`a restored paid subscription waits for Stripe and follows it when ${outcome}`,async t=>{
  const f=await subscriber(t),live=f.config.dbPath,restored=join(dirname(live),'restored.sqlite');
  f.app.store.db.prepare('VACUUM INTO ?').run(restored);if(outcome==='refunded')Object.assign(f.state.charge,{amount_refunded:300,refunded:true});else f.state.subscription.status=outcome;
  const prepared=await prepareRestoredDatabase({plusOpenedAt:FREE_WEEK_CONFIG.plusOpenedAt,dbPath:restored,journalPath:deletionJournalPath(live),now:f.now});assert.equal(prepared.subscriptionsPaused,1);
  settleRestored(restored);f.config.dbPath=restored;await f.reopen();assert.equal(f.access().kind,'pending');assert.equal(f.access().fullAccess,false);
  assert.equal(await f.settle(),1);assert.equal(f.access().kind,expected);
  // The restored database also keeps the paid model providers off, which the log says once each, and nothing else.
  assert.deepEqual(f.events.map(({event,provider,reason})=>[event,provider,reason]).sort(),prepared.spendHalted.map(provider=>['provider_halted',provider,'restored_database']).sort());
});

test('an account whose check keeps failing is told to the operator once a day, and stays paused after a restore',async t=>{
  const f=await subscriber(t);f.api.pauseRestoredSubscriptions();f.state.charge.currency='eur';
  for(let failure=0;failure<6;failure++){await f.settle();f.advance(3_600_000);}
  assert.equal(f.access().kind,'pending');assert.deepEqual(f.events,[{event:'billing_check_unresolved',accountId:f.owner.account.id,reason:'billing_evidence_invalid'}]);
  f.state.charge.currency='usd';await f.settle();assert.equal(f.access().kind,'paid');
  // The next trouble is told again.
  f.state.unavailable=true;f.advance(DAY);for(let failure=0;failure<4;failure++){await f.settle();f.advance(3_600_000);}assert.equal(f.events.length,2);assert.equal(f.access().kind,'paid');
});

test('restored subscriptions are checked again once an unrecognised price is corrected',async t=>{
  const f=await subscriber(t);
  f.api.pauseRestoredSubscriptions();skipRestoredBilling({db:f.app.store.db});f.state.subscription.items.data[0].price.unit_amount=500;
  assert.equal((await f.work()).result.errorCode,'billing_configuration_mismatch');assert.equal(f.access().kind,'pending');
  f.state.subscription.items.data[0].price.unit_amount=300;assert.equal(await f.settle(),0);f.advance(60_000);assert.equal(await f.settle(),1);assert.equal(f.access().kind,'paid');
});

test('an account with a full queue of its own is checked, and one that cannot be queued does not hold up the others',async t=>{
  const f=await subscriber(t),{db}=f.app.store;
  for(let index=0;index<4;index++)f.app.tasks.enqueue({ownerId:f.owner.account.id,kind:'synthetic_work',requestKey:`own-${index}`,payload:{}});
  const other=f.signIn('other@example.test');
  db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,customer_id,locale,policy_key,next_check_at) VALUES(?,'reference','cus_Other','en','x',1)").run(other.account.id);
  const due=owner=>db.prepare('SELECT next_check_at FROM justup_billing_accounts WHERE account_id=?').get(owner).next_check_at;
  db.prepare('UPDATE justup_billing_accounts SET next_check_at=2 WHERE account_id=?').run(f.owner.account.id);
  const {enqueue}=f.app.tasks;f.app.tasks.enqueue=input=>{if(input.ownerId===other.account.id)throw Object.assign(new Error('synthetic full queue'),{code:'queue_busy',status:429});return enqueue(input);};
  f.queue.scheduleChecks();f.app.tasks.enqueue=enqueue;
  assert.equal(due(other.account.id),f.now()+60_000);assert.equal(due(f.owner.account.id),null);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_tasks WHERE owner_id=? AND kind='billing_reconcile' AND status='pending'").get(f.owner.account.id).n,1);
});

test('a deletion whose subscription has provably ended is not reported as waiting for Stripe',async t=>{
  const f=await subscriber(t),db=f.app.store.db;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});assert.equal(await f.settle(),1);
  // The proof exists, and only the deletion itself has not run.
  assert.notEqual(db.prepare('SELECT termination_verified_at v FROM justup_billing_accounts WHERE account_id=?').get(f.owner.account.id).v,null);
  f.advance(DAY);f.api.cleanup();
  assert.deepEqual(f.events.filter(({event})=>event==='account_deletion_overdue'),[]);
});

test('a deletion that found no place in the queue is queued later without the reader, and the account then goes by itself',async t=>{
  const f=await subscriber(t),{enqueue}=f.app.tasks;
  f.app.tasks.enqueue=()=>{throw Object.assign(new Error('synthetic full queue'),{code:'task_limit',status:429});};
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});f.app.tasks.enqueue=enqueue;
  assert.equal(await f.settle(),0);f.advance(DAY);f.api.cleanup();f.api.cleanup();
  assert.deepEqual(f.events,[{event:'account_deletion_overdue',accountId:f.owner.account.id}]);
  assert.equal(await f.settle(),1);assert.equal(f.state.subscription.status,'canceled');
  // Maintenance also runs when the API starts.
  await f.reopen();assert.equal(f.app.auth.session(f.owner.token),null);
  for(const table of ['auth_accounts','justup_billing_accounts','justup_billing_operations','justup_billing_charges','access_subscriptions'])assert.equal(f.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  assert.match(readFileSync(deletionJournalPath(f.config.dbPath),'utf8'),new RegExp(f.owner.account.id));
});

test('an account deleted while its renewal is a draft leaves nothing that can be charged',async t=>{
  const f=await subscriber(t);await renewal(f,false);await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.subscription.status,'canceled');assert.equal(f.state.invoice.auto_advance,false);
});

for(const known of [true,false])test(`a deletion that waited for Stripe goes on after a restore of a backup ${known?'with':'without'} the subscription`,async t=>{
  const f=known?await subscriber(t):await durableFixture(t),live=f.config.dbPath,restored=join(dirname(live),'restored.sqlite');f.app.store.db.prepare('VACUUM INTO ?').run(restored);
  if(!known){f.start();await f.work();f.paid();f.api.handleBilling(f.ctx({requestKey:'paid'},'/account/billing/reconcile'));await f.settle();}
  f.state.unavailable=true;await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});await f.work();
  assert.deepEqual(readFileSync(deletionJournalPath(live),'utf8').trimEnd().split('\n').slice(1).map(line=>JSON.parse(line).kind),['account_closing']);
  assert.equal((await prepareRestoredDatabase({plusOpenedAt:FREE_WEEK_CONFIG.plusOpenedAt,dbPath:restored,journalPath:deletionJournalPath(live),now:f.now})).deletionsRepeated,1);
  f.state.unavailable=false;const store=openStore(restored);let compared;try{compared=await checkRestoredBilling({db:store.db,client:f.client,now:f.now});}finally{store.close();}
  // A subscription the backup does not know is left to the operator.
  assert.deepEqual(compared.unmatchedSubscriptions,known?[]:[{subscription:'sub_Owner',customer:'cus_Owner'}]);
  f.config.dbPath=restored;await f.reopen();
  assert.equal(f.app.store.db.prepare('SELECT closing_revision FROM justup_billing_accounts').get().closing_revision,1);
  f.advance(120_000);await f.settle();f.advance(60_000);await f.reopen();assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM auth_accounts').get().n,0);
  assert.equal(f.state.subscription.status,known?'canceled':'active');
});

test('a restore repeats the deletion of an account the backup knows as a subscriber',async t=>{
  const f=await subscriber(t),live=f.config.dbPath,restored=join(dirname(live),'restored.sqlite');f.app.store.db.prepare('VACUUM INTO ?').run(restored);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});await f.work();assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
  assert.equal((await prepareRestoredDatabase({plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath:restored,journalPath:deletionJournalPath(live),now:f.now})).deletionsRepeated,1);
  settleRestored(restored);f.config.dbPath=restored;await f.reopen();for(const table of ['auth_accounts','justup_billing_accounts','justup_billing_charges'])assert.equal(f.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
});

test('a deletion the backup had begun is finished after the restore, and ends a subscription bought since',async t=>{
  const f=await durableFixture(t),live=f.config.dbPath,restored=join(dirname(live),'restored.sqlite');f.start();await f.settle();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});f.app.store.db.prepare('VACUUM INTO ?').run(restored);f.paid();
  await prepareRestoredDatabase({plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, dbPath:restored,journalPath:deletionJournalPath(live),now:f.now});const store=openStore(restored);
  // The comparison has nothing for the operator to do about it.
  try{assert.deepEqual(await checkRestoredBilling({db:store.db,client:f.client,now:f.now}),{customersLinked:0,subscriptionsLinked:0,unmatchedSubscriptions:[],unmatchedCustomers:[]});}finally{store.close();}
  f.config.dbPath=restored;await f.reopen();f.state.calls.length=0;for(let minute=0;minute<5;minute++){await f.settle();f.api.cleanup();f.advance(60_000);}
  assert.equal(f.state.subscription.status,'canceled');assert.equal(f.state.calls.filter(call=>call==='subscription-cancel').length,1);
  assert.deepEqual(f.events.filter(({event})=>event!=='provider_halted'),[{event:'payment_during_deletion',accountId:f.owner.account.id,subscriptionId:'sub_Owner'}]);
  await f.reopen();assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM auth_accounts').get().n,0);
});

test('a payment made while the account is being deleted is told to the operator',async t=>{
  let f;f=await fixture(t,{hooks:{expire:()=>f.paid()}});f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});await f.work();
  assert.deepEqual(f.events,[{event:'payment_during_deletion',accountId:f.owner.account.id,subscriptionId:'sub_Owner'}]);
});

for(const failed of [false,true])test(`a dispute while the next renewal is ${failed?'unpaid':'being billed'} ends the subscription before it can charge`,async t=>{
  const f=await subscriber(t);await renewal(f,failed);f.state.charges.ch_Owner.disputed=true;dispute(f);await f.settle();
  assert.equal(f.state.subscription.status,'canceled');assert.equal(failed?f.state.invoice.status:f.state.invoice.auto_advance,failed?'void':false);assert.equal(f.access().fullAccess,false);assert.equal(f.access().kind,'expired');
});

test('a reader with a failed renewal is sent to the page that pays it, others to the portal if it can change the card',async t=>{
  const f=await subscriber(t),manage=async key=>{const {id}=f.api.handleBilling(f.ctx({requestKey:key},'/account/billing/manage')).body.operation;await f.work();return f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${id}`,'GET')).body.operation;};
  assert.equal((await manage('paid')).url,'https://billing.stripe.com/p/session/test_Synthetic');
  f.state.cardUpdate=false;assert.equal((await manage('no-card')).error.code,'billing_configuration_mismatch');f.state.cardUpdate=true;
  await renewal(f,true);assert.equal((await manage('due')).url,'https://invoice.stripe.com/i/acct_Sandbox/test_Synthetic?s=ap');
  f.state.invoice.status='paid';f.state.subscription.status='active';f.advance(600_000);await f.settle();assert.equal(f.access().kind,'paid');
});

test('a failed renewal is given up after three days on the weekly plan, and its invoice can no longer be paid',async t=>{
  const f=await subscriber(t),end=f.end();await renewal(f,true);
  f.advance(end+3*DAY-900_000-f.now());await f.settle();assert.equal(f.state.subscription.status,'past_due');
  f.advance(900_000);assert.equal(await f.settle(),1);assert.equal(f.state.subscription.status,'canceled');assert.equal(f.state.invoice.status,'void');assert.equal(f.access().kind,'expired');
  f.start('again');assert.equal((await f.work()).result.status,'succeeded');
});

test('a failed renewal found again after a long outage is checked calmly and leaves no invoice that can be paid',async t=>{
  const f=await subscriber(t);await renewal(f,true);f.state.unavailable=true;f.advance(DAY);await f.settle();
  // Stripe went on to the next period, whose invoice failed as well.
  f.advance(f.end()-f.now()+3_600_000);f.renew('open');f.state.subscription.status='past_due';f.state.unavailable=false;
  assert.equal(await f.settle(),1);assert.equal(f.state.subscription.status,'canceled');assert.deepEqual([f.state.invoices.in_Period1.status,f.state.invoice.status],['void','void']);
  f.advance(DAY);assert.equal(await f.settle(),0);
});

test('a refusal Stripe has stored does not hold up the next attempt to end the billing of a deleted account',async t=>{
  const stored=new Set(),refuseOnce=({idempotencyKey})=>{const step=idempotencyKey.split('/').at(-1);if(![...stored].some(key=>key.endsWith(step)))stored.add(idempotencyKey);if(stored.has(idempotencyKey))throw new Error('synthetic stored refusal');};
  const f=await subscriber(t,{hooks:{stopInvoice:refuseOnce,expire:refuseOnce}});await renewal(f,true);f.state.checkouts.unshift({...structuredClone(f.state.checkouts[0]),id:'cs_test_Open',status:'open',subscription:null});
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  for(let attempt=0;attempt<4;attempt++){await f.settle();f.api.cleanup();f.advance(600_000);}
  assert.equal(stored.size,2);assert.equal(f.state.invoice.status,'void');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('a refund owed after a deletion is reported although the answer to the cancellation is lost',async t=>{
  let lost=true;const f=await durableFixture(t,{hooks:{cancelled:()=>{if(lost){lost=false;throw new Error('synthetic lost answer');}}}});
  // The payment arrives while the account is being deleted, so the subscription was never recorded.
  f.start();await f.settle();f.paid();await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  for(let attempt=0;attempt<3;attempt++){await f.settle();f.api.cleanup();f.advance(600_000);}assert.equal(lost,false);assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
  assert.deepEqual(f.events,[{event:'payment_during_deletion',accountId:f.owner.account.id,subscriptionId:'sub_Owner'}]);
});

test('while Stripe is unreachable one account is named each hour, not all of them',async t=>{
  const f=await subscriber(t),{db}=f.app.store,policy=db.prepare('SELECT policy_key FROM justup_billing_accounts').get().policy_key;f.state.unavailable=true;
  for(const name of ['second','third']){const person=f.signIn(`${name}@example.test`);
    db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,customer_id,locale,policy_key,next_check_at) VALUES(?,?,?,'en',?,0)").run(person.account.id,name,`cus_${name}`,policy);}
  f.api.handleWebhook(f.notification('evt_Outage'));for(let minute=0;minute<10;minute++){await f.settle();f.advance(60_000);}
  assert.equal(f.events.length,1);for(let hour=0;hour<4;hour++){f.advance(3_600_000);await f.settle();}
  assert.equal(new Set(f.events.map(event=>event.accountId)).size,3);assert.equal(f.events.length,3);
});

test('a comparison leaves the access of an account alone whose ordinary check has just failed',async t=>{
  const f=await subscriber(t),{db}=f.app.store;f.api.pauseRestoredSubscriptions();await f.settle();
  f.state.unavailable=true;f.api.handleWebhook(f.notification('evt_Failing'));await f.settle();f.state.unavailable=false;
  assert.equal(db.prepare('SELECT reconcile_pending FROM access_subscriptions').get().reconcile_pending,1);
  assert.equal((await checkRestoredBilling({db,client:f.client,now:f.now})).subscriptionsLinked,0);assert.equal(f.access().kind,'paid');
  f.state.subscriptions=[{...structuredClone(f.state.subscription),id:'sub_Other'}];
  assert.equal((await checkRestoredBilling({db,client:f.client,now:f.now})).unmatchedSubscriptions.length,1);assert.equal(billingRow(f).subscription_id,'sub_Owner');assert.equal(f.access().kind,'paid');
});

test('a check that was running while a comparison linked another subscription does not undo the link',async t=>{
  let compare;const f=await subscriber(t,{hooks:{subscription:async()=>{const run=compare;compare=null;await run?.();}}}),{db}=f.app.store;
  f.api.pauseRestoredSubscriptions();const ended={...structuredClone(f.state.subscription),id:'sub_Ended',status:'canceled',latest_invoice:null};ended.items.data[0].subscription='sub_Ended';f.state.previousSubscription=ended;
  db.prepare("UPDATE justup_billing_accounts SET subscription_id='sub_Ended',settled_invoice_id=NULL,current_checkout_operation_id=NULL").run();
  compare=async()=>{assert.equal((await checkRestoredBilling({db,client:f.client,now:f.now})).subscriptionsLinked,1);};
  assert.equal((await f.work()).result.errorCode,'billing_reconcile_required');assert.equal(billingRow(f).subscription_id,'sub_Owner');
  await f.settle();assert.equal(billingRow(f).subscription_id,'sub_Owner');assert.equal(f.access().kind,'paid');
});

test('a cancellation stored for one subscription does not reach the one a comparison links',async t=>{
  const f=await subscriber(t),{db}=f.app.store;f.api.pauseRestoredSubscriptions();
  const ended={...structuredClone(f.state.subscription),id:'sub_Ended',status:'canceled',latest_invoice:null};ended.items.data[0].subscription='sub_Ended';f.state.previousSubscription=ended;
  db.prepare("UPDATE justup_billing_accounts SET subscription_id='sub_Ended',settled_invoice_id=NULL,current_checkout_operation_id=NULL,cancel_requested=1").run();
  assert.equal((await checkRestoredBilling({db,client:f.client,now:f.now})).subscriptionsLinked,1);
  await f.settle();assert.equal(billingRow(f).subscription_id,'sub_Owner');assert.equal(f.access().kind,'paid');
  assert.equal(f.state.subscription.cancel_at_period_end,false);assert.equal(f.state.calls.includes('subscription-renewal'),false);
});

// The policy key that every check carries depends on the release's commit and on the public address.
function release(f,{commit='d'.repeat(40),origin=ORIGIN}){
  for(const target of [f.config,f.queueConfig])Object.assign(target,{sourceCommit:commit,allowedOrigin:origin,privacyUrl:`${origin}/privacy.html`,usageUrl:`${origin}/usage.html`,
    policyAssetProof:syntheticPolicyProof({origin,sourceCommit:commit,version:'test-v1'}),stripeBilling:{...target.stripeBilling,origin}});
  return f.reopen();
}
for(const [name,next] of [['another commit',{}],['another public address',{commit:'a'.repeat(40),origin:'https://moved.example'}]])test(`a subscriber of a release with ${name} is checked without doing anything`,async t=>{
  const f=await subscriber(t),key=()=>f.app.store.db.prepare("SELECT policy_key FROM justup_billing_operations WHERE kind='reconcile'").get().policy_key,before=key();
  // One check waits in the queue while the release changes: it is refused once and repeated with the present policy.
  f.api.handleWebhook(f.notification('evt_Waiting'));f.queue.scheduleChecks();await release(f,next);
  assert.equal((await f.work()).result.errorCode,'processing_unavailable');assert.equal(f.access().kind,'paid');
  f.advance(60_000);assert.equal(await f.settle(),1);assert.notEqual(key(),before);assert.equal(f.access().kind,'paid');
  f.advance(f.end()-f.now()+60_000);f.renew('paid');f.api.handleWebhook(f.notification('evt_Renewed'));await f.settle();
  assert.equal(f.access().kind,'paid');assert.equal(f.access().until,new Date(f.end()).toISOString());
  f.state.subscription.cancel_at_period_end=true;f.api.handleWebhook(f.notification('evt_Cancelled'));await f.settle();assert.equal(f.access().kind,'cancelled');
  assert.deepEqual(f.events,[]);
});

test('a check whose runner stopped after the access was written is not lost',async t=>{
  const f=await subscriber(t),{db}=f.app.store;f.api.handleWebhook(f.notification('evt_Killed'));f.queue.scheduleChecks();
  const task=f.app.tasks.claim({workerId:'stopped',kinds:f.queue.kinds,leaseMs:60_000});assert.equal((await f.queue.runTask(task,{})).status,'succeeded');
  const due=()=>db.prepare('SELECT next_check_at FROM justup_billing_accounts').get().next_check_at,at=due();assert.ok(at>f.now()&&at<=f.now()+DAY);
  f.advance(120_000);f.api.refreshAvailability();assert.equal((await f.work()).result.status,'succeeded');assert.equal(due(),at);assert.equal(f.access().kind,'paid');
});

// The fixture has ended the week that came with the account.
const startFreeWeek=f=>f.app.store.db.prepare('UPDATE access_free_periods SET started_at=?,ends_at=? WHERE account_id=?').run(f.now(),f.now()+7*DAY,f.owner.account.id);
for(const [status,time,code] of [['past_due',null,'billing_payment_due'],['past_due',1,'billing_payment_due'],['unknown',null,'billing_conflict'],['active',null,'billing_conflict'],['active',1,'billing_conflict'],
  ['cancelled',1,'billing_conflict'],['cancelled',-1,null],['ended',null,null],['ended',1,null],[null,null,null]])test(`in the free week a subscription that is ${status} (${time}) ${code?`refuses another purchase with ${code}`:'leaves the reader free to buy'}`,async t=>{
  const f=await fixture(t),{db}=f.app.store;startFreeWeek(f);
  if(status)db.prepare('INSERT INTO access_subscriptions(subscription_hash,account_id,state_version,status,plan,paid_through_at,reconcile_pending) VALUES(?,?,1,?,?,?,0)').run('a'.repeat(64),f.owner.account.id,status,'weekly',time===null?null:f.now()+time*DAY);
  assert.equal(f.access().fullAccess,true);assert.equal(f.access().paymentDue,status==='past_due'&&time===null?true:undefined);
  assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.canCheckout,code===null);
  if(code)assert.throws(()=>f.start(),{code});else assert.equal(f.start().status,202);
});

test('a reader whose first payment was refunded in the free week buys again',async t=>{
  const f=await subscriber(t);startFreeWeek(f);
  Object.assign(f.state.charge,{amount_refunded:300,refunded:true});f.api.handleWebhook(f.notification('evt_Refund'));await f.settle();assert.equal(f.access().kind,'free');
  assert.equal(f.start('again').status,202);
});

test('a renewal being billed keeps its allowance after the reader cancels, and a failed attempt then ends the subscription',async t=>{
  for(const paid of [true,false]){
    const f=await subscriber(t),end=f.end();await renewal(f,false);f.state.subscription.cancel_at_period_end=true;f.api.handleWebhook(f.notification('evt_Cancel'));await f.settle();
    assert.equal(f.access().fullAccess,true);assert.equal(f.access().until,new Date(end+3*3_600_000).toISOString());
    f.advance(3_600_000);Object.assign(f.state.invoice,paid?{status:'paid',attempt_count:1}:{status:'open',attempt_count:1});if(!paid)f.state.subscription.status='past_due';await f.settle();
    if(paid){assert.equal(f.access().kind,'cancelled');assert.equal(f.access().until,new Date(f.end()).toISOString());}
    else {assert.equal(f.state.subscription.status,'canceled');assert.equal(f.state.invoice.status,'void');assert.equal(f.access().fullAccess,false);}
  }
});

test('a date after the current period does not stop its renewal',async t=>{
  const f=await subscriber(t);f.state.subscription.cancel_at=f.end()/1000+3*86_400;f.api.handleWebhook(f.notification('evt_Later'));await f.settle();assert.equal(f.access().kind,'paid');
  f.state.subscription.cancel_at=f.end()/1000;f.api.handleWebhook(f.notification('evt_Now'));await f.settle();assert.equal(f.access().kind,'cancelled');
});

test('a dispute is found without its event, and one whose event came before the charge was recorded',async t=>{
  const f=await subscriber(t);f.advance(7*DAY);f.renew('paid');await f.settle();
  // Last read a week ago: this check reads it again.
  f.state.charges.ch_Owner.disputed=true;f.advance(7*DAY);f.renew('paid');await f.settle();assert.equal(f.state.subscription.cancel_at_period_end,true);
  const early=await fixture(t,{hooks:{charge:()=>{if(!early.sent){early.sent=true;early.state.charge.disputed=true;dispute(early);}}}});
  early.start();await early.settle();early.paid();early.api.handleWebhook(early.notification());assert.equal(await early.settle(),2);assert.equal(early.state.subscription.cancel_at_period_end,true);
});

test('a first payment left open is owed instead of offered again, and a paid checkout is not read twice',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.state.subscription.status='incomplete';Object.assign(f.state.invoice,{status:'open',attempt_count:1});f.api.handleWebhook(f.notification());await f.settle();
  assert.equal(f.access().kind,'past_due');assert.throws(()=>f.start('again'),{code:'billing_payment_due'});
  f.state.invoice.status='paid';f.state.subscription.status='active';f.state.calls.length=0;f.api.handleWebhook(f.notification('evt_Paid'));await f.settle();assert.equal(f.access().kind,'paid');assert.equal(f.state.calls.includes('checkout-read'),false);
});

test('while Plus is not on sale no purchase starts, and everything else about a subscription goes on',async t=>{
  const f=await fixture(t),count=table=>f.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,view=()=>f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing;
  assert.equal(view().canCheckout,true);
  f.config.plusOnSale=false;
  assert.equal(view().canCheckout,false);
  assert.throws(()=>f.start(),{code:'plus_not_on_sale',status:409});
  // Nothing else is said first, so nobody corrects an entry or accepts the Terms for a purchase that cannot start.
  for(const body of [undefined,{},{plan:'yearly',requestKey:'first'},{plan:'weekly',requestKey:'first',acceptance:null}])assert.throws(()=>f.api.handleBilling(f.ctx(body)),{code:'plus_not_on_sale',status:409});
  f.app.store.db.prepare('DELETE FROM auth_terms_acceptances').run();assert.throws(()=>f.start(),{code:'plus_not_on_sale',status:409});
  f.config.plusOnSale=true;assert.throws(()=>f.start(),{code:'terms_acceptance_required'});f.config.plusOnSale=false;
  f.app.auth.signIn({email:'person@example.test',acceptance:JSON.stringify(policyScopes(f.config).en)});
  assert.equal(count('justup_billing_accounts'),0);assert.equal(count('justup_billing_operations'),0);assert.equal(count('justup_tasks'),0);
  // A checkout begun before the sale closed is finished, and the portal and the check stay open.
  f.config.plusOnSale=true;f.start();f.config.plusOnSale=false;assert.equal((await f.work()).result.status,'succeeded');
  assert.throws(()=>f.start(),{code:'plus_not_on_sale'});
  f.paid();assert.deepEqual(f.api.handleWebhook(f.notification()),{status:200,body:{received:true}});assert.equal(await f.settle(),1);assert.equal(f.access().kind,'paid');
  assert.equal(f.api.handleBilling(f.ctx({requestKey:'check'},'/account/billing/reconcile')).status,202);assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.access().kind,'paid');assert.equal(view().canManage,true);
  assert.equal(f.api.handleBilling(f.ctx({requestKey:'manage'},'/account/billing/manage')).status,202);
});

// Lets hours pass with the queue, maintenance and the operator mail at work. `during` changes what is wrong at an hour.
// Returns the hours in which the operator was told of an account.
async function hoursTold(t,f,hours,during={}){
  const site=await host(t),told=[];Object.assign(site,{fresh:true,events:f.events});f.events.length=0;
  for(let hour=0;hour<hours;hour++){
    during[hour]?.();await f.settle();f.api.cleanup();site.now=f.now();
    for(const mail of await site.look(0)){assert.match(mail.text,/^Stripe: /u);assert.equal(mail.text.includes(f.owner.account.id),false);told.push(hour);}
    f.advance(3_600_000);
  }
  return told;
}
const breaks=f=>()=>{f.api.pauseRestoredSubscriptions();f.state.charge.currency='eur';};

test('the operator is mailed each day while an account cannot be settled',async t=>{
  const f=await subscriber(t);assert.deepEqual(await hoursTold(t,f,75,{0:breaks(f)}),[2,26,50,74]);assert.equal(f.access().kind,'pending');
  // Each mail points to a line with the account.
  assert.equal(f.events.length,4);assert.ok(f.events.every(({event,accountId})=>event==='billing_check_unresolved'&&accountId===f.owner.account.id));
});

test('an account that recovers and fails again within a day is mailed again a day after the first time',async t=>{
  const f=await subscriber(t),kinds=[];
  assert.deepEqual(await hoursTold(t,f,51,{0:breaks(f),4:()=>{f.state.charge.currency='usd';},6:()=>kinds.push(f.access().kind),8:breaks(f)}),[2,26,50]);assert.deepEqual(kinds,['paid']);
});

test('another reason is mailed at once, without a success in between',async t=>{
  const f=await subscriber(t);
  assert.deepEqual(await hoursTold(t,f,30,{0:()=>{f.api.pauseRestoredSubscriptions();f.state.unavailable=true;},5:()=>{f.state.unavailable=false;f.state.charge.currency='eur';}}),[2,5,29]);
  assert.deepEqual(f.events.map(({reason})=>reason),['billing_unavailable','billing_evidence_invalid','billing_evidence_invalid']);
});

test('a deletion that waits for Stripe is mailed each day',async t=>{
  const f=await subscriber(t);f.app.tasks.enqueue=()=>{throw Object.assign(new Error('synthetic full queue'),{code:'task_limit',status:429});};
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  assert.deepEqual(await hoursTold(t,f,73),[24,48,72]);assert.deepEqual([...new Set(f.events.map(({event})=>event))],['account_deletion_overdue']);
});

test('a checkout needs the current Terms, accepted before or with the request',async t=>{
  const f=await fixture(t),{db}=f.app.store,owner=f.owner.account.id;
  const versions=()=>db.prepare('SELECT usage_version FROM auth_terms_acceptances WHERE account_id=? ORDER BY accepted_at,rowid').all(owner).map(row=>row.usage_version);
  const count=name=>db.prepare(`SELECT count(*) n FROM ${name}`).get().n;
  const buy=(requestKey,acceptance)=>f.api.handleBilling(f.ctx({plan:'weekly',requestKey,...(acceptance===undefined?{}:{acceptance})}));
  // The notices change after the account was made.
  f.config.policyVersion='test-v2';f.config.policyAssetProof.locales.en.version='test-v2';
  const refused=acceptance=>assert.rejects(async()=>buy('first',acceptance),{code:'terms_acceptance_required',status:409});
  await refused();
  await refused({usageVersion:'test-v1',locale:'en',adultAndCapable:true});
  for(const wrong of [null,{},{usageVersion:'test-v2',locale:'de',adultAndCapable:true},{usageVersion:'test-v2',locale:'en',adultAndCapable:false},{usageVersion:'test-v2',locale:'en',adultAndCapable:true,extra:1}])
    await assert.rejects(async()=>buy('first',wrong),{code:'invalid_input',status:400});
  await assert.rejects(async()=>f.api.handleBilling(f.ctx({requestKey:'check',acceptance:{usageVersion:'test-v2',locale:'en',adultAndCapable:true}},'/account/billing/reconcile')),{code:'invalid_input'});
  assert.deepEqual([versions(),count('justup_billing_operations'),count('justup_billing_accounts')],[['test-v1'],0,0]);
  const started=await buy('first',{usageVersion:'test-v2',locale:'en',adultAndCapable:true});
  assert.equal(started.status,202);assert.deepEqual(versions(),['test-v1','test-v2']);
  // The answer was lost: the same key finds the same operation, with or without the declaration.
  assert.equal((await buy('first')).body.operation.id,started.body.operation.id);
});

// A subscriber and the two requests a reader has for the renewal.
async function changing(t,options={}) {
  const f=await subscriber(t,options);let presses=0;
  const press=change=>{f.api.refreshAvailability();return f.api.handleBilling(f.ctx({requestKey:`press-${++presses}`},`/account/billing/${change}-renewal`)).body.operation;};
  const read=operation=>f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${operation.id}`,'GET')).body.operation;
  const renewals=()=>f.state.calls.filter(name=>name==='subscription-renewal').length;
  return Object.assign(f,{press,read,renewals,async change(kind){const operation=press(kind);await f.settle();return read(operation);}});
}

test('cancelling keeps access to the end of the paid period and resuming takes it back',async t=>{
  const f=await changing(t),until=f.access().until;assert.equal(f.access().plan,'weekly');
  assert.throws(()=>f.api.handleBilling(f.ctx({requestKey:'x',subscription:'sub_Other'},'/account/billing/cancel-renewal')),{code:'invalid_input'});
  assert.equal((await f.change('cancel')).status,'ready');
  assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');assert.equal(f.access().until,until);
  // Again, for example on another device: nothing is left to change at Stripe.
  assert.equal((await f.change('cancel')).status,'ready');assert.equal(f.renewals(),1);
  assert.equal((await f.change('resume')).status,'ready');
  assert.equal(f.state.subscription.cancel_at_period_end,false);assert.equal(f.access().kind,'paid');assert.equal(f.access().until,until);
  // An end set as a date in the Dashboard is taken back too.
  f.state.subscription.cancel_at=Date.parse(until)/1000;assert.equal((await f.change('resume')).status,'ready');
  assert.equal(f.state.subscription.cancel_at,null);assert.equal(f.access().kind,'paid');
});

test('two devices share one change, and the opposite one waits for it',async t=>{
  const f=await changing(t),first=f.press('cancel');assert.equal(f.press('cancel').id,first.id);
  assert.throws(()=>f.press('resume'),{code:'billing_pending',status:409});await f.settle();assert.equal(f.access().kind,'cancelled');
  assert.equal((await f.change('resume')).status,'ready');assert.equal(f.access().kind,'paid');
});

test('a cancellation replaces a resume that Stripe does not have yet, also above the limit of changes',async t=>{
  const f=await changing(t);await f.change('cancel');const resumed=f.press('resume'),cancelled=f.press('cancel');assert.notEqual(cancelled.id,resumed.id);
  assert.throws(()=>f.press('resume'),{code:'billing_pending',status:409});await f.settle();
  assert.equal(f.read(resumed).error.code,'billing_renewal_replaced');assert.equal(f.read(cancelled).status,'ready');
  assert.equal(f.renewals(),1);assert.equal(f.access().kind,'cancelled');assert.equal('cancelling' in f.access(),false);
  f.advance(3_600_000);for(let index=0;index<8;index++)await f.change(index%2?'cancel':'resume');
  await f.change('cancel');f.advance(1);f.press('resume');f.press('cancel');await f.settle();f.advance(60_000);await f.settle();
  assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');
});

test('a cancellation pressed while Stripe is being asked to resume is carried out after it',async t=>{
  const hooks={},f=await changing(t,{hooks});await f.change('cancel');let cancelled;
  hooks.renewal=renews=>{if(renews)cancelled??=f.press('cancel');};await f.change('resume');
  assert.equal(f.read(cancelled).status,'ready');assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');
});

test('signing out after the press does not lose the cancellation',async t=>{
  const f=await changing(t);f.press('cancel');f.app.store.db.prepare('DELETE FROM auth_sessions').run();await f.settle();
  assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');
});

test('a lost answer from Stripe is settled by reading the subscription, and a failed change by the next check',async t=>{
  const hooks={},f=await changing(t,{hooks}),lost=()=>{throw Object.assign(new Error('synthetic lost answer'),{code:'provider_unavailable'});};
  hooks.renewed=lost;assert.equal((await f.change('cancel')).status,'ready');assert.equal(f.access().kind,'cancelled');
  // Nothing reached Stripe: the change failed and nothing else did.
  delete hooks.renewed;hooks.renewal=lost;const failed=await f.change('resume');assert.equal(failed.status,'failed');assert.equal(failed.error.retryable,true);
  assert.equal(f.access().kind,'cancelled');f.advance(60_000);assert.equal(await f.settle(),1);
  delete hooks.renewal;assert.equal((await f.change('resume')).status,'ready');assert.equal(f.access().kind,'paid');
  // The change reached Stripe and nothing could be read afterwards: the check records it.
  hooks.renewed=()=>{f.state.unavailable=true;lost();};assert.equal((await f.change('cancel')).status,'failed');assert.equal(f.access().kind,'paid');
  delete hooks.renewed;f.state.unavailable=false;f.advance(60_000);await f.settle();assert.equal(f.access().kind,'cancelled');
});

test('a cancellation that fails is repeated by the checks until Stripe has it, a failed resume is not',async t=>{
  const hooks={},f=await changing(t,{hooks}),lost=()=>{throw Object.assign(new Error('synthetic outage'),{code:'provider_unavailable'});};
  hooks.renewal=lost;assert.equal((await f.change('cancel')).status,'failed');
  // Nothing says that the renewal is cancelled, and the reader can leave.
  assert.equal(f.access().kind,'paid');assert.equal(f.access().renewalStopped,false);assert.equal(f.access().cancelling,true);
  f.app.store.db.prepare('DELETE FROM auth_sessions').run();
  f.advance(60_000);assert.equal(await f.settle(),1);assert.equal(f.access().kind,'paid');assert.equal(f.access().cancelling,true);
  delete hooks.renewal;f.advance(2*60_000);assert.equal(await f.settle(),1);
  assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');assert.equal('cancelling' in f.access(),false);
  const g=await changing(t,{hooks});await g.change('cancel');hooks.renewal=lost;assert.equal((await g.change('resume')).status,'failed');delete hooks.renewal;
  const asked=g.renewals();g.advance(60_000);assert.equal(await g.settle(),1);assert.equal(g.renewals(),asked);assert.equal(g.access().kind,'cancelled');
});

test('a cancellation outlives a changed billing configuration and an unrecognised price, although no access can be recorded for it',async t=>{
  const f=await changing(t),configured=f.queueConfig.stripeBilling.portalConfigurationId;
  const status=()=>f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.cancelling;
  assert.equal(status(),false);f.press('cancel');assert.equal(status(),true);
  f.queueConfig.stripeBilling.portalConfigurationId='bpc_Next';f.state.subscription.items.data[0].price.unit_amount=500;await f.reopen();
  // The operation belongs to the old configuration and fails. The check that follows cancels before checking the price.
  await f.settle();assert.equal(f.state.subscription.cancel_at_period_end,false);assert.equal(status(),true);
  f.advance(60_000);await f.settle();assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(status(),true);
  f.queueConfig.stripeBilling.portalConfigurationId=configured;f.state.subscription.items.data[0].price.unit_amount=300;await f.reopen();f.advance(3_600_000);await f.settle();
  assert.equal(status(),false);assert.equal(f.access().kind,'cancelled');
});

// The reader pays for another subscription after the first one has ended.
function paidAgain(f){
  const previous=f.state.subscription;Object.assign(f.state,{invoices:undefined,intents:undefined,charges:undefined});f.paid();
  f.state.previousSubscription=previous;f.state.subscription.id='sub_Next';f.state.checkouts[0].subscription='sub_Next';f.state.subscription.items.data[0].subscription='sub_Next';
  f.state.invoice.parent.subscription_details.subscription='sub_Next';f.state.invoice.lines.data[0].parent.subscription_item_details.subscription='sub_Next';
}
for(const purchase of ['first','second'])test(`a cancellation after a ${purchase} purchase whose check failed is stored and carried out`,async t=>{
  const hooks={},f=purchase==='first'?await durableFixture(t,{hooks,storage:{sessionTtlMs:60*DAY}}):await changing(t,{hooks}),cancelled=()=>f.state.subscription.cancel_at_period_end;
  if(purchase==='first'){f.start();await f.settle();f.paid();}
  else{f.state.subscription.status='canceled';f.advance(f.end()-f.now()+60_000);await f.settle();assert.equal(f.access().kind,'expired');f.start('again');await f.settle();paidAgain(f);}
  hooks.subscription=()=>{throw Object.assign(new Error('synthetic outage'),{code:'provider_unavailable'});};
  f.api.handleWebhook(f.notification('evt_Bought'));await f.settle();
  assert.deepEqual([f.access().kind,f.access().subscribed,f.access().renewalStopped],['pending',true,undefined]);
  f.api.refreshAvailability();const {operation}=f.api.handleBilling(f.ctx({requestKey:'stop'},'/account/billing/cancel-renewal')).body;assert.equal(operation.status,'pending');
  await f.settle();assert.equal(f.access().cancelling,true);assert.equal(cancelled(),false);
  delete hooks.subscription;f.advance(3_600_000);await f.settle();
  assert.equal(cancelled(),true);assert.equal(f.access().kind,'cancelled');assert.equal('cancelling' in f.access(),false);
});

for(const [state,failed] of [['over after a cancellation',false],['ended after a failed payment',true]])test(`a stale page cannot cancel a subscription that is ${state}, and the next one renews`,async t=>{
  const f=await changing(t);if(failed)await renewal(f,true);await f.change('cancel');
  if(!failed){f.state.subscription.status='canceled';f.advance(f.end()-f.now()+60_000);await f.settle();}
  assert.equal(f.access().kind,'expired');assert.equal('subscribed' in f.access(),false);
  const stale=()=>assert.throws(()=>f.press('cancel'),{code:'billing_subscription_ended',status:409});
  stale();assert.equal(f.start('again').status,202);stale();await f.settle();stale();
  paidAgain(f);const asked=f.renewals();f.advance(DAY);await f.settle();
  assert.equal(f.access().kind,'paid');assert.equal(f.renewals(),asked);assert.equal(f.state.subscription.cancel_at_period_end,false);
});

test('a cancellation names its subscription, and one that names another is dropped',async t=>{
  const hooks={},f=await changing(t,{hooks}),{db}=f.app.store,wish=()=>({...db.prepare('SELECT cancel_requested,cancel_subscription_id FROM justup_billing_accounts').get()});
  hooks.renewal=()=>{throw Object.assign(new Error('synthetic outage'),{code:'provider_unavailable'});};
  await f.change('cancel');assert.deepEqual(wish(),{cancel_requested:1,cancel_subscription_id:'sub_Owner'});
  delete hooks.renewal;f.state.subscription.status='canceled';f.advance(f.end()-f.now()+60_000);await f.settle();assert.equal(wish().cancel_requested,0);
  f.start('again');await f.settle();assert.deepEqual(wish(),{cancel_requested:0,cancel_subscription_id:null});paidAgain(f);
  // However it got there, a wish for the earlier subscription stops at the check that links the next one.
  db.prepare("UPDATE justup_billing_accounts SET cancel_requested=1,cancel_subscription_id='sub_Owner'").run();
  const asked=f.renewals();f.advance(DAY);await f.settle();
  assert.equal(f.access().kind,'paid');assert.equal(f.renewals(),asked);assert.equal(f.state.subscription.cancel_at_period_end,false);assert.equal(wish().cancel_requested,0);
  assert.equal((await f.change('cancel')).status,'ready');assert.equal(f.access().kind,'cancelled');
});

test('a wish to cancel ends with its subscription and never reaches the next one',async t=>{
  const f=await changing(t),{db}=f.app.store;
  f.state.subscription.status='canceled';f.advance(f.end()-f.now()+60_000);await f.settle();assert.equal(f.access().kind,'expired');
  db.prepare('UPDATE justup_billing_accounts SET cancel_requested=1').run();
  f.start('again');await f.settle();paidAgain(f);
  const asked=f.renewals();f.advance(DAY);await f.settle();
  assert.equal(f.renewals(),asked);assert.equal(f.state.subscription.cancel_at_period_end,false);assert.equal(f.access().kind,'paid');
  assert.equal(db.prepare('SELECT cancel_requested FROM justup_billing_accounts').get().cancel_requested,0);
});

test('a reader who takes back a cancellation Stripe never got stays subscribed',async t=>{
  const hooks={},f=await changing(t,{hooks});hooks.renewal=()=>{throw Object.assign(new Error('synthetic outage'),{code:'provider_unavailable'});};
  await f.change('cancel');assert.equal(f.access().cancelling,true);delete hooks.renewal;
  const asked=f.renewals();assert.equal((await f.change('resume')).status,'ready');assert.equal('cancelling' in f.access(),false);
  f.advance(DAY);await f.settle();assert.equal(f.renewals(),asked);assert.equal(f.state.subscription.cancel_at_period_end,false);assert.equal(f.access().kind,'paid');
});

test('a cancellation Stripe has not got when the payment fails ends the subscription',async t=>{
  const hooks={},f=await changing(t,{hooks});await renewal(f,false);
  hooks.renewal=()=>{throw Object.assign(new Error('synthetic outage'),{code:'provider_unavailable'});};await f.change('cancel');
  f.state.unavailable=true;f.advance(3_600_000);await f.settle();
  f.state.unavailable=false;f.state.subscription.status='past_due';Object.assign(f.state.invoice,{status:'open',attempt_count:1});f.advance(3_600_000);await f.settle();
  assert.equal(f.state.subscription.status,'canceled');assert.equal(f.state.invoice.status,'void');assert.equal(f.access().kind,'expired');assert.equal('cancelling' in f.access(),false);
});

test('a database from before the renewal was recorded gets the new columns, and the next check fills them',async t=>{
  const f=await changing(t);f.state.subscription.cancel_at_period_end=true;
  for(const column of ['period_ends_at','renewal_stopped','cancel_requested','cancel_subscription_id'])f.app.store.db.exec(`ALTER TABLE justup_billing_accounts DROP COLUMN ${column}`);
  await f.reopen();assert.equal(await f.settle(),1);assert.equal(f.access().kind,'cancelled');
  const row=f.app.store.db.prepare('SELECT period_ends_at,renewal_stopped,cancel_requested FROM justup_billing_accounts').get();
  assert.deepEqual({...row},{period_ends_at:f.end(),renewal_stopped:1,cancel_requested:0});
  assert.equal((await f.change('resume')).status,'ready');
});

test('cancelling while a renewal is being billed keeps access, and the access says that no other renewal follows',async t=>{
  for(const outcome of ['paid','stuck']){
    const f=await changing(t),end=f.end(),next=new Date(end+7*DAY).toISOString(),allowance=end+3*3_600_000;
    assert.equal(f.access().renewalStopped,false);
    // The reader is told before cancelling, with the end of that period as soon as a check has seen it.
    assert.equal('billedUntil' in f.access(),false);f.advance(end-f.now());assert.equal(f.access().billedUntil,null);
    f.advance(60_000);f.renew('draft');await f.settle();assert.equal(f.access().billedUntil,next);
    assert.equal((await f.change('cancel')).status,'ready');
    assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.state.subscription.status,'active');
    const {kind,fullAccess,renewalStopped,until,billedUntil}=f.access();
    assert.deepEqual({kind,fullAccess,renewalStopped,until,billedUntil},{kind:'paid',fullAccess:true,renewalStopped:true,until:new Date(allowance).toISOString(),billedUntil:next});
    // Taken back and cancelled again within that hour.
    assert.equal((await f.change('resume')).status,'ready');assert.equal(f.access().renewalStopped,false);
    assert.equal((await f.change('cancel')).status,'ready');assert.equal(f.access().renewalStopped,true);
    if(outcome==='paid'){Object.assign(f.state.invoice,{status:'paid',attempt_count:1});f.api.handleWebhook(f.notification('evt_Renewed'));await f.settle();
      assert.equal(f.access().kind,'cancelled');assert.equal(f.access().renewalStopped,true);assert.equal(f.access().until,next);assert.equal('billedUntil' in f.access(),false);}
    // That payment can still be taken, so nothing says that the subscription has ended.
    else{f.advance(allowance-f.now());await f.settle();const {kind,fullAccess,subscribed,renewalStopped}=f.access();
      assert.deepEqual({kind,fullAccess,subscribed,renewalStopped},{kind:'pending',fullAccess:false,subscribed:true,renewalStopped:true});}
  }
});

test('cancelling after a failed renewal ends the subscription at once',async t=>{
  const f=await changing(t);await renewal(f,true);assert.equal(f.access().fullAccess,false);
  assert.equal((await f.change('cancel')).status,'ready');assert.equal(f.state.subscription.status,'canceled');assert.equal(f.renewals(),0);assert.equal(f.access().kind,'expired');
  for(const change of ['resume','cancel'])assert.throws(()=>f.press(change),{code:'billing_subscription_ended',status:409});
  f.start('again');assert.equal((await f.work()).result.status,'succeeded');
});

test('resuming is refused, with the reason, after the period, a refund, a dispute or a failed payment',async t=>{
  for(const [change,code] of [
    [f=>Object.assign(f.state.charge,{amount_refunded:300,refunded:true}),'billing_subscription_ended'],
    [f=>{f.state.charge.disputed=true;},'billing_renewal_refused'],
    [f=>{f.state.subscription.status='past_due';f.state.subscription.latest_invoice='in_Unpaid';},'billing_subscription_ended'],
  ]){
    const f=await changing(t);await f.change('cancel');change(f);const changed=f.renewals(),refused=await f.change('resume');
    assert.equal(refused.status,'failed');assert.equal(refused.error.code,code);assert.equal(f.renewals(),changed);assert.notEqual(f.access()?.kind,'paid');
  }
  // After the period nothing is asked of Stripe, whether or not a check has seen the end.
  const over=await changing(t);await over.change('cancel');over.advance(604_800_000);over.state.subscription.status='canceled';
  assert.throws(()=>over.press('resume'),{code:'billing_subscription_ended',status:409});await over.settle();assert.throws(()=>over.press('resume'),{code:'billing_subscription_ended',status:409});
  // The period ends while the request is on its way to Stripe.
  const hooks={},f=await changing(t,{hooks});await f.change('cancel');
  hooks.renewal=()=>{f.state.subscription.status='canceled';throw Object.assign(new Error('synthetic refusal'),{code:'provider_unavailable'});};
  assert.equal((await f.change('resume')).error.code,'billing_subscription_ended');
});

test('a deletion wins over a change of the renewal',async t=>{
  // Asked for before the deletion, claimed after it.
  const f=await changing(t);await f.change('cancel');f.press('resume');
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  await f.settle();assert.equal(f.state.subscription.status,'canceled');assert.equal(f.renewals(),1);
  assert.throws(()=>f.press('resume'),{code:'billing_termination_pending'});
});

test('an account without a subscription has no renewal to change',async t=>{
  const f=await fixture(t),ask=()=>f.api.handleBilling(f.ctx({requestKey:'press'},'/account/billing/cancel-renewal'));
  assert.throws(ask,{code:'billing_unavailable'});f.start();await f.settle();assert.throws(ask,{code:'billing_subscription_ended',status:409});
});

test('a subscription that waits for a payment in a free week can be cancelled there',async t=>{
  const f=await changing(t);await renewal(f,true);
  startFreeWeek(f);
  assert.equal(f.access().paymentDue,true);assert.equal('cancelling' in f.access(),false);
  const operation=f.press('cancel');assert.equal(f.access().paymentDue,true);assert.equal(f.access().cancelling,true);
  await f.settle();assert.equal(f.read(operation).status,'ready');assert.equal(f.state.subscription.status,'canceled');
  assert.equal(f.access().kind,'free');assert.equal(f.access().paymentDue,undefined);assert.equal(f.access().cancelling,undefined);
});

test('a cancellation is accepted while the queue is not running, and nothing else is',async t=>{
  let running=true;const f=await changing(t,{storage:{readiness:()=>({capabilities:{stripeBilling:running}})}});
  running=false;assert.deepEqual(f.api.capabilities(),{billing:false,cancelRenewal:true});
  const operation=f.press('cancel');assert.equal(f.access().cancelling,true);
  assert.throws(()=>f.press('resume'),{code:'billing_unavailable'});assert.throws(()=>f.start('another'),{code:'billing_unavailable'});
  running=true;f.advance(3_600_000);f.api.refreshAvailability();await f.settle();assert.equal(f.read(operation).status,'ready');assert.equal(f.access().kind,'cancelled');
});

test('cancelling a renewal over HTTP stays open while policies are unreviewed, while resuming is refused',async t=>{
  const f=await changing(t);
  f.config.policiesReviewed=false;f.api.refreshAvailability();
  await new Promise(resolve=>f.app.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${f.app.server.address().port}/api/v1`,cookie=`__Host-justup_session=${f.owner.token}`;
  const session=await(await fetch(`${base}/session`,{headers:{Cookie:cookie}})).json();
  assert.equal(session.capabilities.billing,false);assert.equal(session.capabilities.cancelRenewal,true);
  const headers={Cookie:cookie,'Content-Type':'application/json',Origin:ORIGIN,'X-CSRF-Token':session.csrfToken};
  const resume=await fetch(`${base}/account/billing/resume-renewal`,{method:'POST',headers,body:'{"requestKey":"resume-closed"}'});
  assert.equal(resume.status,503);assert.equal((await resume.json()).error.code,'policy_unavailable');
  const cancel=await fetch(`${base}/account/billing/cancel-renewal`,{method:'POST',headers,body:'{"requestKey":"cancel-closed"}'});
  assert.equal(cancel.status,202);
  assert.equal(f.app.store.db.prepare('SELECT cancel_requested FROM justup_billing_accounts WHERE account_id=?').get(f.owner.account.id).cancel_requested,1);
  assert.equal(f.access().cancelling,true);
  f.config.policiesReviewed=true;f.api.refreshAvailability();await f.settle();f.advance(60_000);await f.settle();
  assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');
});

for(const [name,next] of [['another commit',{}],['another public address',{commit:'a'.repeat(40),origin:'https://moved.example'}]])test(`a cancellation pressed before a release with ${name} is carried out by it`,async t=>{
  const f=await changing(t),operation=f.press('cancel');await release(f,next);assert.equal(f.access().cancelling,true);
  await f.settle();f.advance(60_000);await f.settle();
  assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');assert.equal('cancelling' in f.access(),false);
  assert.equal(f.app.store.db.prepare('SELECT status FROM justup_billing_operations WHERE id=?').get(operation.id).status,'failed');
});

test('a cancellation that finds no place in the queue is still accepted',async t=>{
  const f=await changing(t);let refused=0;const {enqueue}=f.app.tasks;
  f.app.tasks.enqueue=()=>{refused++;throw Object.assign(new Error('synthetic full queue'),{code:'capacity',status:429});};
  const operation=f.press('cancel');assert.equal(operation.status,'pending');assert.equal(refused,1);assert.equal(f.access().cancelling,true);
  f.app.tasks.enqueue=enqueue;assert.equal(f.read(operation).status,'failed');
  f.advance(60_000);await f.settle();assert.equal(f.access().kind,'cancelled');
});

test('an account Stripe does not know has nothing to check, so its check is finished at once',async t=>{
  const f=await fixture(t),{operation}=f.api.handleBilling(f.ctx({requestKey:'back'},'/account/billing/reconcile')).body;
  assert.equal(operation.status,'ready');assert.equal(operation.error,null);assert.deepEqual(f.state.calls,[]);
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_operations').get().n,0);
});

test('an account can change its renewal ten times in an hour, apart from its checks and from cancelling',async t=>{
  const f=await changing(t);for(let index=0;index<10;index++)await f.change(index%2?'resume':'cancel');
  // Cancelling is never refused. Above the limit one more goes to Stripe, and every other press gets that one.
  const last=await f.change('cancel');assert.equal(last.status,'ready');assert.equal(f.access().kind,'cancelled');
  assert.equal(f.press('cancel').id,last.id);await f.settle();assert.equal(f.access().kind,'cancelled');assert.equal('cancelling' in f.access(),false);
  assert.throws(()=>f.press('resume'),{code:'rate_limit'});f.api.handleBilling(f.ctx({requestKey:'check'},'/account/billing/reconcile'));await f.settle();
  f.advance(3_600_000);assert.equal((await f.change('cancel')).status,'ready');
});

test('new checkout resolves the active price by lookup key and refuses missing, duplicate or unsellable prices',async t=>{
  const weekly=currentPrice('weekly'),valid=catalogPrice(weekly,'price_FromLookup');
  let reply=()=>list([valid]);
  const f=await fixture(t,{hooks:{lookupPrice:key=>{assert.equal(key,weekly.lookupKey);return reply();}}});
  f.start('ok','weekly');assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.state.checkouts[0].line_price,'price_FromLookup');

  // Every invalid lookup outcome fails with billing_configuration_mismatch without creating a checkout.
  const older={plan:'weekly',currency:'usd',amount:200,interval:'week',lookupKey:'justup_plus_weekly_usd_200',current:false};
  const badReplies=[
    ['zero matches',()=>list([])],
    ['two matches',()=>list([valid,{...valid,id:'price_Second'}])],
    ['has_more true',()=>({object:'list',has_more:true,data:[valid]})],
    ['wrong amount',()=>list([{...valid,unit_amount:200}])],
    ['wrong interval',()=>list([{...valid,recurring:{...valid.recurring,interval:'month'}}])],
    ['inactive price',()=>list([{...valid,active:false}])],
    ['missing lookup key',()=>list([{...valid,lookup_key:null}])],
    ['old non-current line',()=>list([catalogPrice(older,'price_Old')])],
  ];
  for(const [label,makeReply] of badReplies){
    const g=await fixture(t,{catalogue:[...PRICES,older],hooks:{lookupPrice:makeReply}});
    g.start('try','weekly');
    const {result}=await g.work();
    assert.equal(result.status,'failed',label);
    assert.equal(result.errorCode,'billing_configuration_mismatch',label);
    assert.equal(g.state.checkouts.length,0,label);
  }
});

test('an existing subscriber on an archived price, different price id, or no lookup key keeps working end to end',async t=>{
  const f=await durableFixture(t,{storage:{sessionTtlMs:60*DAY}});
  f.start();await f.settle();
  // Price has a completely different ID from the lookup price, is archived, and has no lookup key.
  f.paid({id:'price_ArchivedLegacy',active:false,lookup_key:null});
  f.api.handleWebhook(f.notification());await f.settle();
  assert.equal(f.access().kind,'paid');
  assert.equal(f.access().plan,'weekly');
  // Renewal extends access on the same archived price.
  const end=f.state.subscription.items.data[0].current_period_end*1000;
  f.advance(end-f.now()+60_000);f.renew('paid');await f.settle();
  assert.equal(f.access().kind,'paid');assert.ok(Date.parse(f.access().until)>end);
  // Cancel and resume work on the archived price.
  f.api.handleBilling(f.ctx({requestKey:'cancel-old'},'/account/billing/cancel-renewal'));await f.settle();
  assert.equal(f.access().kind,'cancelled');assert.equal(f.state.subscription.cancel_at_period_end,true);
  f.api.handleBilling(f.ctx({requestKey:'resume-old'},'/account/billing/resume-renewal'));await f.settle();
  assert.equal(f.access().kind,'paid');assert.equal(f.state.subscription.cancel_at_period_end,false);
  // Full refund ends access and cancels the subscription.
  Object.assign(f.state.charge,{amount_refunded:300,refunded:true});
  f.api.handleWebhook(f.notification('evt_RefundOld',f.state.charge,'charge.refunded'));await f.settle();
  assert.equal(f.access().fullAccess,false);assert.equal(f.state.subscription.status,'canceled');
});

test('a subscriber on an older no-longer-sold catalogue amount keeps access, while unknown prices fail reconciliation',async t=>{
  const older={plan:'weekly',currency:'usd',amount:200,interval:'week',lookupKey:'justup_plus_weekly_usd_200',current:false};
  const f=await durableFixture(t,{catalogue:[...PRICES,older],storage:{sessionTtlMs:60*DAY}});
  f.start();await f.settle();
  f.paid({id:'price_Grandfathered',active:false,lookup_key:null,unit_amount:200});
  f.api.handleWebhook(f.notification());await f.settle();
  assert.equal(f.access().kind,'paid');assert.equal(f.access().plan,'weekly');
  // Renewal at the grandfathered 200 amount extends access.
  const end=f.state.subscription.items.data[0].current_period_end*1000;
  f.advance(end-f.now()+60_000);f.renew('paid');await f.settle();
  assert.equal(f.access().kind,'paid');assert.ok(Date.parse(f.access().until)>end);
  // Cancel and resume work, and a full refund at 200 ends it.
  f.api.handleBilling(f.ctx({requestKey:'cancel-grandfathered'},'/account/billing/cancel-renewal'));await f.settle();
  assert.equal(f.access().kind,'cancelled');
  f.api.handleBilling(f.ctx({requestKey:'resume-grandfathered'},'/account/billing/resume-renewal'));await f.settle();
  assert.equal(f.access().kind,'paid');
  Object.assign(f.state.charge,{amount_refunded:200,refunded:true});
  f.api.handleWebhook(f.notification('evt_RefundGrandfathered',f.state.charge,'charge.refunded'));await f.settle();
  assert.equal(f.access().fullAccess,false);assert.equal(f.state.subscription.status,'canceled');

  // Unrecognised third amount, another currency, or two-week interval fail with billing_configuration_mismatch.
  for(const [label,override] of [
    ['third amount',{unit_amount:500}],
    ['another currency',{currency:'eur'}],
    ['two-week interval',{recurring:{interval:'week',interval_count:2,usage_type:'licensed',trial_period_days:null}}],
  ]){
    const g=await fixture(t,{catalogue:[...PRICES,older]});
    g.start();await g.settle();g.paid(override);
    g.api.handleWebhook(g.notification());
    const {result}=await g.work();
    assert.equal(result.errorCode,'billing_configuration_mismatch',label);
    assert.equal(g.access().fullAccess,false,label);
  }
});

test('portal creation checks portalDiffers and rejects a configuration with subscription_cancel enabled or other drift',async t=>{
  const basePortal=()=>({id:'bpc_Justup',object:'billing_portal.configuration',livemode:false,active:true,...portalFields(ORIGIN)});
  for(const [label,mutate] of [
    ['subscription_cancel enabled',p=>{p.features.subscription_cancel={enabled:true,mode:'at_period_end'};}],
    ['subscription_update enabled',p=>{p.features.subscription_update.enabled=true;}],
    ['payment_method_update disabled',p=>{p.features.payment_method_update.enabled=false;}],
    ['unknown feature enabled',p=>{p.features.subscription_pause={enabled:true};}],
    ['wrong return url',p=>{p.default_return_url='https://other.example/';}],
    ['wrong metadata mark',p=>{p.metadata.justup_catalogue='0000000000000000';}],
  ]){
    const f=await fixture(t);f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.settle();
    const portal=basePortal();mutate(portal);f.state.portalConfig=portal;
    f.api.handleBilling(f.ctx({requestKey:'manage-bad'},'/account/billing/manage'));
    const {result}=await f.work();
    assert.equal(result.status,'failed',label);
    assert.equal(result.errorCode,'billing_configuration_mismatch',label);
    assert.equal(f.state.calls.includes('portal-create'),false,label);
  }
});

test('live mode runs checkout (cs_live_), portal (with and without live_ marker), webhooks, disputes and deletion, while rejecting test-mode events',async t=>{
  const f=await fixture(t,{mode:'live'});
  assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.mode,'live');
  const checkout=f.start('live-checkout');await f.work();
  const ready=f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${checkout.body.operation.id}`,'GET')).body.operation;
  assert.equal(ready.status,'ready');assert.equal(ready.url,'https://checkout.stripe.com/c/pay/cs_live_Owner#synthetic');
  f.paid();
  // A rightly signed event of the other mode (livemode: false) is rejected with 400 and stores nothing.
  const beforeCheck=f.app.store.db.prepare('SELECT next_check_at FROM justup_billing_accounts').get().next_check_at;
  assert.throws(()=>f.api.handleWebhook(f.notification('evt_WrongMode',{...f.state.subscription,livemode:false},'customer.subscription.updated',f.now()/1000,false)),{code:'provider_mode_mismatch',status:400});
  assert.equal(f.app.store.db.prepare('SELECT next_check_at FROM justup_billing_accounts').get().next_check_at,beforeCheck);
  // Live webhook (livemode: true) triggers reconciliation and grants paid access.
  assert.equal(f.api.handleWebhook(f.notification('evt_LivePaid')).status,200);
  await f.settle();assert.equal(f.access().kind,'paid');
  // Portal works with live_ prefix and with an unprefixed opaque token.
  for(const [requestKey,url] of [['portal-live','https://billing.stripe.com/p/session/live_Synthetic'],['portal-opaque','https://billing.stripe.com/p/session/opaqueToken-1_2']]){
    f.state.portalUrl=url;
    const op=f.api.handleBilling(f.ctx({requestKey},'/account/billing/manage')).body.operation;await f.work();
    const view=f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${op.id}`,'GET')).body.operation;
    assert.equal(view.status,'ready');assert.equal(view.url,url);
  }
  // Dispute with livemode: true stops renewal at period end.
  assert.equal(f.api.handleWebhook(f.notification('evt_LiveDispute',{id:'du_Live',object:'dispute',livemode:true,charge:'ch_Owner'},'charge.dispute.created')).status,200);
  f.state.charge.disputed=true;await f.settle();assert.equal(f.access().kind,'cancelled');
  // Account deletion succeeds with livemode: true proof.
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token),{code:'billing_termination_pending'});
  await f.settle();
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token),{deleted:true});
});

test('API in live mode and queue in test mode disagree in configurationHash and run no operation',async t=>{
  const f=await fixture(t,{mode:'live'});
  const dir=mkdtempSync(join(tmpdir(),'justup-mode-mismatch-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const dbPath=databaseFile(join(dir,'state.sqlite'),{now:f.now});
  const baseApi={mode:'live',accountId:'acct_One',portalConfigurationId:'bpc_Justup',origin:ORIGIN,webhookSecret:'whsec_synthetic_endpoint_secret_value'};
  const apiConfig={...FREE_WEEK_CONFIG,plusOnSale:true,dbPath,sourceCommit:'a'.repeat(40),buildIdentity:'b'.repeat(64),csrfSecret:'c'.repeat(32),
    allowedOrigin:ORIGIN,privacyUrl:`${ORIGIN}/privacy.html`,usageUrl:`${ORIGIN}/usage.html`,policiesReviewed:true,policyVersion:'test-v1',
    policyAssetProof:syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'test-v1'}),
    stripeBilling:baseApi,personCheck:SIGN_IN_CONFIG.personCheck,readiness:()=>({capabilities:{stripeBilling:true}})};
  const app=await createApplication({config:apiConfig,now:f.now});t.after(()=>app.close());
  const api=app.services.find(s=>s.stripeBilling);
  const person=app.auth.signIn({email:'mismatch@example.test',acceptance:JSON.stringify(policyScopes(apiConfig).en)});endFreeWeek(app.store.db,person.account.id);
  api.handleBilling({method:'POST',path:'/account/billing/checkout',url:new URL(`${ORIGIN}/api/v1/account/billing/checkout`),body:{plan:'weekly',requestKey:'cross-mode'},accountId:person.account.id,sessionHash:hash(person.token),interfaceLocale:'en'});
  let called=false;
  const runner=createStripeBillingRunner({db:app.store.db,tasks:app.tasks,config:{...apiConfig,stripeBilling:{mode:'test',accountId:'acct_One',portalConfigurationId:'bpc_Justup',origin:ORIGIN,apiKey:'rk_test_Synthetic'}},now:f.now,client:{lookupActivePrice:async()=>{called=true;}}});
  const task=app.tasks.claim({workerId:'mismatch',kinds:runner.kinds,leaseMs:90_000});assert.ok(task);
  const result=await runner.runTask(task);
  assert.equal(result.status,'failed');assert.equal(result.errorCode,'processing_unavailable');assert.equal(called,false);
});

test('bindStripeScope enforces the four scope rules, concurrent startup, refusal without mutation, deletion then live, and off refusal',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'justup-scope-guard-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const dbPath=databaseFile(join(dir,'scope.sqlite'));
  const makeConfig=(stripeBilling)=>({...FREE_WEEK_CONFIG,plusOnSale:false,dbPath,sourceCommit:'a'.repeat(40),buildIdentity:'b'.repeat(64),csrfSecret:'c'.repeat(32),
    allowedOrigin:ORIGIN,privacyUrl:`${ORIGIN}/privacy.html`,usageUrl:`${ORIGIN}/usage.html`,policiesReviewed:true,policyVersion:'test-v1',
    policyAssetProof:syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'test-v1'}),
    stripeBilling,personCheck:SIGN_IN_CONFIG.personCheck,readiness:()=>({capabilities:{stripeBilling:true}})});
  const apiBilling=(mode,accountId='acct_One')=>mode==='off'?{mode:'off'}:{mode,accountId,portalConfigurationId:'bpc_Justup',origin:ORIGIN,webhookSecret:'whsec_synthetic_endpoint_secret_value'};
  const queueBilling=(mode,accountId='acct_One')=>mode==='off'?{mode:'off'}:{mode,accountId,portalConfigurationId:'bpc_Justup',origin:ORIGIN,apiKey:mode==='live'?'rk_live_Synthetic':'rk_test_Synthetic'};
  const readScope=db=>db.prepare('SELECT mode,stripe_account_id FROM justup_billing_scope WHERE id=1').get();

  // Rule 2: empty database switches freely between test, live and accounts; off starts and changes nothing.
  let app=await createApplication({config:makeConfig(apiBilling('off'))});
  assert.equal(readScope(app.store.db),undefined);await app.close();
  app=await createApplication({config:makeConfig(apiBilling('test','acct_TestA'))});
  assert.deepEqual({...readScope(app.store.db)},{mode:'test',stripe_account_id:'acct_TestA'});
  // Rule 1 + two processes starting together (API + runner) agree on scope.
  createStripeBillingRunner({db:app.store.db,tasks:app.tasks,config:makeConfig(queueBilling('test','acct_TestA'))});
  await app.close();
  // Empty DB switches from test/acct_TestA to live/acct_LiveA and back to test/acct_TestA.
  app=await createApplication({config:makeConfig(apiBilling('live','acct_LiveA'))});
  assert.deepEqual({...readScope(app.store.db)},{mode:'live',stripe_account_id:'acct_LiveA'});await app.close();
  app=await createApplication({config:makeConfig(apiBilling('test','acct_TestA'))});
  assert.deepEqual({...readScope(app.store.db)},{mode:'test',stripe_account_id:'acct_TestA'});

  // Insert an unterminated billing account WITHOUT customer_id: off is refused, mode switch still allowed.
  const person=app.auth.signIn({email:'nocust@example.test'});
  app.store.db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES(?,'ref-nocust','en','p')").run(person.account.id);
  const scopeBefore=readScope(app.store.db);
  await app.close();
  await assert.rejects(createApplication({config:makeConfig(apiBilling('off'))}),{code:'billing_mode_changed',message:/JUSTUP_PLUS_ON_SALE=false/});
  const runnerStore=openStore(dbPath);
  try{
    assert.throws(()=>createStripeBillingRunner({db:runnerStore.db,config:makeConfig(queueBilling('off'))}),{code:'billing_mode_changed',message:/JUSTUP_PLUS_ON_SALE=false/});
    assert.deepEqual({...readScope(runnerStore.db)},{...scopeBefore});
    // Now attach a customer_id: switching to live or another account is refused without mutating scope.
    runnerStore.db.prepare("UPDATE justup_billing_accounts SET customer_id='cus_Sandbox1' WHERE account_id=?").run(person.account.id);
    assert.throws(()=>bindStripeScope(runnerStore.db,queueBilling('live','acct_TestA')),{code:'billing_mode_changed',message:/This database holds customers of Stripe test acct_TestA\./});
    assert.throws(()=>bindStripeScope(runnerStore.db,queueBilling('test','acct_TestB')),{code:'billing_mode_changed',message:/This database holds customers of Stripe test acct_TestA\./});
    assert.throws(()=>bindStripeScope(runnerStore.db,queueBilling('off')),{code:'billing_mode_changed',message:/JUSTUP_PLUS_ON_SALE=false/});
    assert.deepEqual({...readScope(runnerStore.db)},{mode:'test',stripe_account_id:'acct_TestA'});
    // Rule 3: pre-existing DB with customer_id and no scope row -> live refused (no row written), test stores it.
    runnerStore.db.exec('DELETE FROM justup_billing_scope');
    assert.throws(()=>bindStripeScope(runnerStore.db,queueBilling('live','acct_LiveA')),{code:'billing_mode_changed'});
    assert.equal(readScope(runnerStore.db),undefined);
    bindStripeScope(runnerStore.db,queueBilling('test','acct_TestA'));
    assert.deepEqual({...readScope(runnerStore.db)},{mode:'test',stripe_account_id:'acct_TestA'});
    // Termination proven row allows `off` to start without mutating anything.
    runnerStore.db.prepare('UPDATE justup_billing_accounts SET closing_revision=1,termination_revision=1,termination_verified_at=1000 WHERE account_id=?').run(person.account.id);
    bindStripeScope(runnerStore.db,{mode:'off'});
    // Deleting the sandbox customer row lets `live` start and claim the scope (Rule 2).
    runnerStore.db.prepare('DELETE FROM justup_billing_accounts WHERE account_id=?').run(person.account.id);
    bindStripeScope(runnerStore.db,queueBilling('live','acct_LiveA'));
    assert.deepEqual({...readScope(runnerStore.db)},{mode:'live',stripe_account_id:'acct_LiveA'});
    // Live DB with live customer refuses test and refuses another live account.
    runnerStore.db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,customer_id,locale,policy_key) VALUES(?,'ref-live','cus_Live1','en','p')").run(person.account.id);
    assert.throws(()=>bindStripeScope(runnerStore.db,queueBilling('test','acct_LiveA')),{code:'billing_mode_changed',message:/This database holds customers of Stripe live acct_LiveA\./});
    assert.throws(()=>bindStripeScope(runnerStore.db,queueBilling('live','acct_LiveB')),{code:'billing_mode_changed',message:/This database holds customers of Stripe live acct_LiveA\./});
    assert.deepEqual({...readScope(runnerStore.db)},{mode:'live',stripe_account_id:'acct_LiveA'});
  }finally{runnerStore.close();}
});
