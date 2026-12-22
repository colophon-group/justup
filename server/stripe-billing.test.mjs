// Real SQLite/auth/task contracts; every Stripe response is a local synthetic
// object. No test credentials, provider request or hosted page is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,unlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from './main.mjs';
import {createAuth} from './auth.mjs';
import {createRunner} from './runner.mjs';
import {createBillingRunnerHooks} from './runner-adapter.mjs';
import {createStripeBillingRunner,validateStripeBillingConfig} from './stripe-billing.mjs';
import {STRIPE_API_VERSION} from './account-provider-clients.mjs';
import {syntheticPolicyProof} from './policy-test-fixtures.mjs';

const PASSWORD='a sufficiently long password';
const ORIGIN='https://preview.justup.work';
const offers={weekly:{priceId:'price_Weekly',currency:'usd',amount:100},monthly:{priceId:'price_Monthly',currency:'usd',amount:400}};
const list=data=>({object:'list',has_more:false,data});
const hash=value=>createHash('sha256').update(value).digest('hex');
async function fixture(t,{storage={},hooks={}}={}) {
  let at=Date.parse('2026-11-01T15:00:00.000Z');const now=()=>at;
  const base={enabled:true,accountId:'acct_Sandbox',offers,portalConfigurationId:'bpc_Justup',origin:ORIGIN};
  const config={dbPath:':memory:',sourceCommit:'a'.repeat(40),buildIdentity:'b'.repeat(64),csrfSecret:'c'.repeat(32),
    allowedOrigin:ORIGIN,privacyUrl:`${ORIGIN}/privacy.html`,usageUrl:`${ORIGIN}/usage.html`,policiesReviewed:true,policyVersion:'test-v1',policyAssetProof:syntheticPolicyProof({origin:ORIGIN,sourceCommit:'a'.repeat(40),version:'test-v1'}),requiresInvitation:false,
    stripeBilling:{...base,webhookSecret:'whsec_synthetic_endpoint_secret_value'},readiness:()=>({capabilities:{stripeBilling:true}}),...storage};
  let app=await createApplication({config,now});t.after(()=>app.close());let api=app.services.find(service=>service.stripeBilling);
  const state={customer:null,checkouts:[],subscription:null,invoice:null,intent:null,charge:null,calls:[],customerKeys:[],terminationKeys:[],unavailable:false};
  function called(name){state.calls.push(name);if(state.unavailable)throw Object.assign(new Error('synthetic private failure'),{code:'provider_unavailable'});}
  const client={
    async retrievePrice(identifier){called('price');const [plan,offer]=Object.entries(offers).find(([,value])=>value.priceId===identifier);return {id:identifier,object:'price',livemode:false,active:true,type:'recurring',billing_scheme:'per_unit',unit_amount:offer.amount,currency:offer.currency,
      recurring:{interval:plan==='weekly'?'week':'month',interval_count:1,usage_type:'licensed',trial_period_days:null}};},
    async createCustomer(billingReference,options){called('customer-create');state.customerKeys.push(options.idempotencyKey);state.customer??={id:'cus_Owner',object:'customer',livemode:false,metadata:{justup_reference:billingReference}};await hooks.customer?.(options);return structuredClone(state.customer);},
    async retrieveCustomer(){called('customer-read');return structuredClone(state.customer);},
    async createCheckout(fields){called('checkout-create');await hooks.checkout?.();const identifier=`cs_test_Owner${state.checkouts.length||''}`,value={id:identifier,object:'checkout.session',livemode:false,mode:'subscription',status:'open',customer:fields.customer,client_reference_id:fields.client_reference_id,
      metadata:{justup_reference:fields['metadata[justup_reference]']},expires_at:Number(fields.expires_at),url:`https://checkout.stripe.com/c/pay/${identifier}#synthetic`,subscription:null,line_price:fields['line_items[0][price]']};state.checkouts.unshift(value);return structuredClone(value);},
    async retrieveCheckout(identifier){called('checkout-read');return structuredClone(state.checkouts.find(value=>value.id===identifier));},
    async retrievePortalConfiguration(){called('portal-config');return {id:'bpc_Justup',object:'billing_portal.configuration',livemode:false,active:true,features:{subscription_update:{enabled:false},subscription_cancel:{enabled:true,mode:'at_period_end'}}};},
    async createPortal(fields){called('portal-create');return {id:'bps_Owner',object:'billing_portal.session',livemode:false,customer:fields.customer,configuration:fields.configuration,url:'https://billing.stripe.com/p/session/test_Synthetic'};},
    async retrieveSubscription(identifier){called('subscription-read');await hooks.subscription?.();return structuredClone(state.previousSubscription?.id===identifier?state.previousSubscription:state.subscription);},
    async retrieveInvoice(identifier){called('invoice-read');if(identifier==='in_Unpaid')return {id:identifier,object:'invoice',livemode:false,customer:'cus_Owner',status:'open'};return structuredClone(state.invoices?.[identifier]??state.invoice);},
    async retrievePaymentIntent(identifier){called('intent-read');return structuredClone(state.intents?.[identifier]??state.intent);},
    async retrieveCharge(identifier){called('charge-read');const charge=structuredClone(state.charges?.[identifier]??state.charge);await hooks.charge?.();return charge;},
    async listOpenCheckouts(){called('checkout-list');await hooks.checkoutList?.();return list(structuredClone(state.checkouts.filter(value=>value.status==='open')));},
    async listLiveSubscriptions(){called('subscription-list');await hooks.subscriptionList?.();return list(state.subscription&&state.subscription.status!=='canceled'?[structuredClone(state.subscription)]:[]);},
    async expireCheckout(identifier,options){called('checkout-expire');state.terminationKeys.push(options.idempotencyKey);await hooks.expire?.();const value=state.checkouts.find(value=>value.id===identifier);if(value.status!=='open')throw Object.assign(new Error('synthetic refusal'),{code:'provider_unavailable'});value.status='expired';return structuredClone(value);},
    async setRenewal(identifier,renews){called('subscription-renewal');assert.equal(identifier,state.subscription.id);await hooks.renewal?.(renews);state.subscription.cancel_at_period_end=!renews;await hooks.renewed?.();return structuredClone(state.subscription);},
    async clearCancellationDate(identifier){called('subscription-renewal');assert.equal(identifier,state.subscription.id);state.subscription.cancel_at=null;return structuredClone(state.subscription);},
    async cancelSubscription(){called('subscription-cancel');state.subscription.status='canceled';await hooks.cancelled?.();return structuredClone(state.subscription);},
  };
  const queueConfig={...config,stripeBilling:{...base,apiKey:'rk_test_Synthetic'}};
  let queue=createStripeBillingRunner({db:app.store.db,tasks:app.tasks,config:queueConfig,now,client});
  const owner=await app.auth.register({username:'person',password:PASSWORD});
  app.store.db.prepare('INSERT INTO access_identities VALUES(?,?,NULL,?)').run(owner.account.id,hash('synthetic verified subject'),at);
  const ctx=(body,path='/account/billing/checkout',method='POST',person=owner)=>({method,path,url:new URL(`${ORIGIN}/api/v1${path}`),body,accountId:person.account.id,sessionHash:hash(person.token),interfaceLocale:'en'});
  const start=(requestKey='first',plan='weekly')=>api.handleBilling(ctx({plan,requestKey}));
  async function work({observe=true,...options}={}){queue.scheduleChecks();const task=app.tasks.claim({workerId:'test-worker',kinds:queue.kinds,leaseMs:90_000});assert.ok(task);const result=await queue.runTask(task,options);const completed=app.tasks.complete(task.id,task.leaseToken,{status:result.status,errorCode:result.errorCode??null,output:result.output??null});if(completed&&observe)queue.taskFinished?.(task);return {task,result};}
  // Runs everything that is due, checks included, and returns how many tasks that was.
  async function settle(){api.refreshAvailability();let count=0;for(;;){queue.scheduleChecks();if(!app.store.db.prepare("SELECT 1 FROM justup_tasks WHERE status='pending'").get())return count;await work();if(++count>20)throw new Error('The queue never becomes idle.');}}
  function paid(){
    const reference=state.customer.metadata.justup_reference,seconds=at/1000;
    const price={id:offers.weekly.priceId,object:'price',livemode:false,active:true,type:'recurring',billing_scheme:'per_unit',unit_amount:100,currency:'usd',recurring:{interval:'week',interval_count:1,usage_type:'licensed',trial_period_days:null}};
    state.subscription={id:'sub_Owner',object:'subscription',livemode:false,customer:'cus_Owner',metadata:{justup_reference:reference},collection_method:'charge_automatically',status:'active',cancel_at_period_end:false,latest_invoice:'in_Paid',
      items:list([{id:'si_Owner',object:'subscription_item',subscription:'sub_Owner',quantity:1,price,current_period_start:seconds-10,current_period_end:seconds+604790}])};
    state.invoice={id:'in_Paid',object:'invoice',livemode:false,customer:'cus_Owner',status:'paid',currency:'usd',collection_method:'charge_automatically',billing_reason:'subscription_create',parent:{type:'subscription_details',subscription_details:{subscription:'sub_Owner'}},
      amount_due:100,amount_paid:100,amount_remaining:0,pre_payment_credit_notes_amount:0,post_payment_credit_notes_amount:0,
      lines:list([{id:'il_Owner',object:'line_item',livemode:false,quantity:1,amount:100,currency:'usd',parent:{type:'subscription_item_details',subscription_item_details:{subscription:'sub_Owner',subscription_item:'si_Owner',proration:false}},
        pricing:{type:'price_details',price_details:{price:offers.weekly.priceId}},period:{start:seconds-10,end:seconds+604790}}]),
      payments:list([{id:'inpay_Owner',object:'invoice_payment',livemode:false,status:'paid',invoice:'in_Paid',amount_paid:100,currency:'usd',payment:{type:'payment_intent',payment_intent:'pi_Owner'}}])};
    state.intent={id:'pi_Owner',object:'payment_intent',livemode:false,customer:'cus_Owner',status:'succeeded',currency:'usd',amount:100,amount_received:100,latest_charge:'ch_Owner'};
    state.charge={id:'ch_Owner',object:'charge',livemode:false,customer:'cus_Owner',payment_intent:'pi_Owner',currency:'usd',amount:100,amount_captured:100,amount_refunded:0,paid:true,captured:true,refunded:false,disputed:false,status:'succeeded'};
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
    state.invoice={...next(state.invoice),status,billing_reason:'subscription_cycle'};state.invoice.lines.data[0].period=period;state.intent=next(state.intent);state.charge=next(state.charge);
    state.subscription.latest_invoice=state.invoice.id;
  }
  const access=()=>app.auth.accessForAccount(owner.account.id);
  function notification(identifier='evt_First',object=state.subscription,type='customer.subscription.updated',created=at/1000){const event={id:identifier,object:'event',livemode:false,api_version:STRIPE_API_VERSION,type,created,data:{object:structuredClone(object)}};
    const body=Buffer.from(JSON.stringify(event)),timestamp=Math.floor(at/1000),signature=`t=${timestamp},v1=${createHmac('sha256',config.stripeBilling.webhookSecret).update(`${timestamp}.`).update(body).digest('hex')}`;
    return {body,signature};}
  function realRunner({observe=true,maintenance=true,onFinished=()=>{},handler}={}){return createRunner({tasks:app.tasks,handlers:{billing_terminate:handler??queue.runTask},
    ...createBillingRunnerHooks({billing:{taskFinished:task=>observe&&queue.taskFinished?.(task),reconcileCompletedTasks:()=>maintenance&&queue.reconcileCompletedTasks?.(),scheduleChecks:()=>maintenance&&queue.scheduleChecks()},onTaskFinished:onFinished,beforeClaim:()=>{}})}); }
  async function reopen(){await app.close();app=await createApplication({config,now});api=app.services.find(service=>service.stripeBilling);queue=createStripeBillingRunner({db:app.store.db,tasks:app.tasks,config:queueConfig,now,client});}
  return {get app(){return app;},get api(){return api;},get queue(){return queue;},config,queueConfig,state,owner,ctx,start,work,settle,paid,renew,access,notification,now,reopen,realRunner,advance:ms=>{at+=ms;}};
}

function retainSyntheticHistory(f,count){
  const receipts=[];
  for(let index=0;index<count;index++){
    const input={ownerId:'retained-history-owner',kind:'synthetic_history',requestKey:`history-${index}`,payload:{entry:index}};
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
      f.state.invoice.status='open';f.state.subscription.status='past_due';await f.settle();assert.equal(f.access().kind,'past_due');assert.equal(f.access().fullAccess,false);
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

test('a full refund ends access and the subscription, a partial refund changes nothing',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.state.charge.amount_refunded=40;f.state.invoice.post_payment_credit_notes_amount=40;f.api.handleWebhook(f.notification('evt_Partial',f.state.charge,'charge.refunded'));
  await f.settle();assert.equal(f.access().kind,'paid');assert.equal(f.state.subscription.status,'active');
  f.state.charge.amount_refunded=100;f.state.charge.refunded=true;f.api.handleWebhook(f.notification('evt_Full',f.state.charge,'charge.refunded'));
  assert.equal(f.access().kind,'paid');await f.settle();assert.equal(f.state.subscription.status,'canceled');
  assert.equal(f.access().fullAccess,false);assert.equal(f.access().kind,'expired');
  // The reader can buy again.
  f.start('again');assert.equal((await f.work()).result.status,'succeeded');
});

test('a refund of an earlier period does not end the current one',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.advance(604_800_000);f.renew('paid');await f.settle();
  Object.assign(f.state.charges.ch_Owner,{amount_refunded:100,refunded:true});f.api.handleWebhook(f.notification('evt_Earlier',f.state.charges.ch_Owner,'charge.refunded'));
  await f.settle();assert.equal(f.access().kind,'paid');assert.equal(f.state.subscription.status,'active');
});

for(const earlier of [false,true])test(`a dispute on ${earlier?'an earlier':'the current'} charge keeps the paid period and stops the renewal`,async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  if(earlier)for(let week=0;week<2;week++){f.advance(604_800_000);f.renew('paid');await f.settle();}
  const until=f.access().until;(f.state.charges?.ch_Owner??f.state.charge).disputed=true;
  f.api.handleWebhook(f.notification('evt_Dispute',{id:'dp_Owner',object:'dispute',livemode:false,charge:'ch_Owner'},'charge.dispute.created'));
  assert.equal(await f.settle(),1);assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');assert.equal(f.access().until,until);
  // A dispute on a charge nobody here paid is ignored.
  f.api.handleWebhook(f.notification('evt_Other',{id:'dp_Other',object:'dispute',livemode:false,charge:'ch_Unknown'},'charge.dispute.created'));assert.equal(await f.settle(),0);
});

test('a reader who asks for a check while one waits gets that one',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();
  const ask=key=>f.api.handleBilling(f.ctx({requestKey:key},'/account/billing/reconcile')).body.operation.id;
  const first=ask('one');assert.equal(ask('two'),first);f.api.handleWebhook(f.notification());assert.equal(await f.settle(),1);
  assert.notEqual(ask('three'),first);
});

test('a deletion whose attempts fail is tried again without the reader, also after the billing settings changed',async t=>{
  const f=await fixture(t);f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.state.unavailable=true;await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'failed');f.api.cleanup();assert.equal(f.state.subscription.status,'active');
  for(const settings of [f.config.stripeBilling,f.queueConfig.stripeBilling])Object.assign(settings,{portalConfigurationId:'bpc_Changed',offers:{...offers,weekly:{...offers.weekly,priceId:'price_Changed'}}});
  f.state.unavailable=false;f.advance(60_000);assert.equal(await f.settle(),1);f.api.cleanup();assert.equal(f.state.subscription.status,'canceled');
  // The proof does not expire: the reader finishes whenever they come back.
  f.advance(3*86_400_000);assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('deletion waits only while a session whose creation went unanswered can still appear',async t=>{
  const f=await fixture(t,{hooks:{checkout:()=>{throw new Error('synthetic lost response');}}});f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_checkout_unconfirmed'});assert.equal((await f.work()).result.errorCode,'billing_termination_pending');f.api.cleanup();
  f.advance(5*60_000);await f.settle();f.api.cleanup();await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_checkout_unconfirmed'});
  f.advance(4*60_000);await f.settle();f.api.cleanup();assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('deletion goes on to the subscription a reader started while the session was being expired',async t=>{
  let f;f=await fixture(t,{hooks:{expire:()=>f.paid()}});f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.subscription.status,'canceled');
});

test('password-confirmed deletion keeps all data until termination, then erases every owned billing and redemption row',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,'the wrong long password'),{code:'invalid_credentials'});
  assert.equal(f.app.store.db.prepare('SELECT closing_revision FROM justup_billing_accounts').get().closing_revision,0);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  assert.ok(f.app.auth.session(f.owner.token));assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.subscription.status,'canceled');
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});f.app.afterPrivateTransaction();
  for(const table of ['auth_accounts','auth_sessions','access_identities','access_free_periods','access_subscriptions','access_billing_events','justup_billing_accounts','justup_billing_operations','justup_billing_charges','justup_tasks'])assert.equal(f.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0,table);
  f.api.handleWebhook(f.notification('evt_Late'));assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_accounts').get().n,0);
});

test('a provider outage never reports deletion and explicit retry can finish without tombstones',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.work();f.state.unavailable=true;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});assert.equal((await f.work()).result.status,'failed');
  assert.ok(f.app.auth.session(f.owner.token));assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM access_identities').get().n,1);
  f.state.unavailable=false;f.advance(5001);await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('billing closure fences a checkout already waiting on its provider and never reveals the late URL',async t=>{
  let started,release;const waiting=new Promise(resolve=>{started=resolve;});
  const f=await fixture(t,{hooks:{checkout:async()=>{started();await new Promise(resolve=>{release=resolve;});}}});
  const first=f.start(),working=f.work();await waiting;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});release();
  assert.equal((await working).result.status,'failed');
  assert.equal(f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${first.body.operation.id}`,'GET')).body.operation.url,null);
  assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.checkouts[0].status,'expired');
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('an unaware auth deletion is blocked by provider-table foreign keys and rolls back',async t=>{
  const f=await fixture(t);f.start();await f.work();
  const unaware=createAuth({db:f.app.store.db,config:{requiresInvitation:false},now:f.now});
  await assert.rejects(unaware.deleteAccount(f.owner.token,PASSWORD));
  assert.ok(unaware.session(f.owner.token));assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_billing_accounts').get().n,1);
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM access_identities').get().n,1);
});

test('a failed customer creation blocks neither another purchase nor deletion, however long ago it was',async t=>{
  for(const wait of [0,24*3_600_000]){
    // Stripe repeats a stored failure for the same key.
    const stored=new Set(),f=await fixture(t,{hooks:{customer:({idempotencyKey})=>{if(!stored.size)stored.add(idempotencyKey);if(stored.has(idempotencyKey))throw new Error('synthetic stored failure');}}});
    f.start();assert.equal((await f.work()).result.status,'failed');f.advance(wait);
    assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.canCheckout,true);
    f.start('again');assert.equal((await f.work()).result.status,'succeeded');
    assert.equal(new Set(f.state.customerKeys).size,2);assert.equal(f.state.checkouts.length,1);
    await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
    assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
  }
});

test('an account whose customer was never recorded is deleted without asking Stripe',async t=>{
  for(const wait of [0,24*3_600_000]){
    const f=await fixture(t,{hooks:{customer:()=>{throw new Error('synthetic lost response');}}});
    f.start();await f.work();f.advance(wait);const calls=f.state.calls.length;
    await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
    assert.equal((await f.work()).result.status,'succeeded');assert.equal(f.state.calls.length,calls);
    assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
  }
});

test('a customer created while the account is being deleted is not recorded and gets no session',async t=>{
  let started,release;const waiting=new Promise(resolve=>{started=resolve;});
  const f=await fixture(t,{hooks:{customer:async()=>{started();await new Promise(resolve=>{release=resolve;});}}});
  f.start();const working=f.work();await waiting;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  release();assert.equal((await working).result.status,'failed');assert.equal((await f.work()).result.status,'succeeded');
  assert.equal(f.app.store.db.prepare('SELECT customer_id FROM justup_billing_accounts').get().customer_id,null);assert.equal(f.state.checkouts.length,0);
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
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
  f=await fixture(t,{hooks:{subscription:async()=>{if(once){once=false;await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});}}}});
  f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());assert.equal((await f.work()).result.status,'failed');
  const paid=f.app.store.db.prepare('SELECT paid_through_at,reconcile_pending FROM access_subscriptions').get();assert.equal(paid.paid_through_at,null);assert.equal(paid.reconcile_pending,1);
  assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
});

test('temporary accounts cannot start billing, and restore invalidation removes URL and termination authority',async t=>{
  const limited=await fixture(t,{storage:{accountTtlMs:600_000}});
  assert.throws(()=>limited.start(),{code:'billing_account_lifetime'});assert.equal(limited.state.calls.length,0);
  limited.advance(600_001);assert.equal(limited.app.auth.cleanup().accountsDeleted,1);
  const f=await fixture(t);const operation=f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});await f.work();
  f.app.auth.invalidateAllSessions();
  const row=f.app.store.db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get();assert.equal(row.termination_verified_at,null);
  assert.equal(f.app.store.db.prepare('SELECT url FROM justup_billing_operations WHERE id=?').get(operation.body.operation.id).url,null);
  assert.equal(f.app.auth.session(f.owner.token),null);
});

test('policy closure blocks new billing and payment grants while provider termination remains available',async t=>{
  const f=await fixture(t);f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());
  f.config.policiesReviewed=false;f.api.refreshAvailability();assert.equal(await f.settle(),0);assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
  assert.throws(()=>f.api.handleBilling(f.ctx({requestKey:'manage'},'/account/billing/manage')),{code:'policy_unavailable'});
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});assert.equal((await f.work()).result.status,'succeeded');
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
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

test('signed events are not counted against a network, and events without a customer are accepted and ignored',async t=>{
  const f=await fixture(t,{storage:{rateLimits:{mutation:2}}});f.start();await f.work();f.paid();await new Promise(resolve=>f.app.server.listen(0,'127.0.0.1',resolve));
  const send=async(notice,signature=notice.signature)=>(await fetch(`http://127.0.0.1:${f.app.server.address().port}/api/v1/billing/stripe/webhook`,{method:'POST',headers:{'Content-Type':'application/json','Stripe-Signature':signature},body:notice.body})).status;
  for(let index=0;index<5;index++)assert.equal(await send(f.notification(`evt_${index}`)),200);
  assert.equal(await send(f.notification('evt_Guest',{...f.state.charge,customer:null},'charge.refunded')),200);
  assert.deepEqual([await send(f.notification(),'t=1,v1=bad'),await send(f.notification(),'t=1,v1=bad'),await send(f.notification(),'t=1,v1=bad')],[400,400,429]);
  assert.equal(await send(f.notification('evt_AfterLimit')),200);
});

test('API and queue roles reject live keys, extra fields and mismatched offer settings',async t=>{
  const f=await fixture(t);
  for(const bad of [{...f.queueConfig.stripeBilling,apiKey:'sk_live_Unsafe'},{...f.queueConfig.stripeBilling,apiKey:'rk_live_Unsafe'},
    {...f.queueConfig.stripeBilling,unexpected:true},{...f.queueConfig.stripeBilling,offers:{weekly:offers.weekly,monthly:offers.weekly}}])assert.throws(()=>validateStripeBillingConfig(bad));
  assert.throws(()=>validateStripeBillingConfig({...f.config.stripeBilling,apiKey:'rk_test_NotApi'},{role:'api'}));
  f.config.stripeBilling.offers={monthly:offers.monthly,weekly:offers.weekly};f.start();assert.equal((await f.work()).result.status,'succeeded');
});


test('a refund reported while a check is reading is settled by the next one',async t=>{
  let release,read;const paused=new Promise(resolve=>{read=resolve;});let block=false;
  const f=await fixture(t,{hooks:{charge:async()=>{if(block){block=false;read();await new Promise(resolve=>{release=resolve;});}}}});
  f.start();await f.work();f.paid();f.api.handleWebhook(f.notification());await f.settle();
  f.api.handleBilling(f.ctx({requestKey:'before-refund'},'/account/billing/reconcile'));block=true;const older=f.work();await paused;
  Object.assign(f.state.charge,{amount_refunded:100,refunded:true});f.api.handleWebhook(f.notification('evt_ConcurrentRefund',f.state.charge,'charge.refunded'));
  release();assert.equal((await older).result.status,'succeeded');assert.equal(await f.settle(),1);
  assert.equal(f.access().fullAccess,false);assert.equal(f.state.subscription.status,'canceled');
});

for(const restart of [false,'restart','upgrade'])test(`an unseen old subscription cannot take replacement ownership${restart?` after cleanup and ${restart}`:''}`,async t=>{
  const directory=mkdtempSync(join(tmpdir(),'justup-billing-generation-')),backupDir=join(directory,'backups'),privateGenerationPath=join(directory,'private-generation');
  mkdirSync(backupDir,{mode:0o700});writeFileSync(privateGenerationPath,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n',{mode:0o600});
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const f=await fixture(t,{storage:{dbPath:join(directory,'billing.sqlite'),backupDir,privateGenerationPath}});f.start();await f.work();f.paid();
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

test('password-confirmed deletion retries the same termination record after three crashed task leases',async t=>{
  const f=await fixture(t);f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const original=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();
  for(let attempt=0;attempt<3;attempt++){
    const task=f.app.tasks.claim({workerId:`crash-${attempt}`,kinds:['billing_terminate'],leaseMs:1000});assert.ok(task);f.advance(1001);f.app.tasks.recover();
  }
  assert.equal(f.app.tasks.get(f.owner.account.id,original.task_id).status,'failed');f.advance(5001);f.queue.reconcileCompletedTasks?.();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const retried=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();
  assert.equal(retried.id,original.id);assert.notEqual(retried.task_id,original.task_id);
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('accounts that use up their own limits block neither other buyers nor webhooks nor their own deletion',async t=>{
  const f=await fixture(t),db=f.app.store.db,people=[f.owner];
  for(let index=0;index<3;index++){const person=await f.app.auth.register({username:`busy-${index}`,password:PASSWORD});people.push(person);
    db.prepare('INSERT INTO access_identities VALUES(?,?,NULL,?)').run(person.account.id,hash(`subject ${index}`),f.now());}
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
  const buyer=await f.app.auth.register({username:'buyer',password:PASSWORD});db.prepare('INSERT INTO access_identities VALUES(?,?,NULL,?)').run(buyer.account.id,hash('buyer subject'),f.now());
  assert.equal(ask(buyer,'/account/billing/checkout',{plan:'weekly',requestKey:'buy'}).status,202);db.prepare("UPDATE justup_tasks SET status='cancelled' WHERE owner_id=?").run(buyer.account.id);
  f.paid();assert.equal(f.api.handleWebhook(f.notification()).status,200);await f.settle();assert.equal(f.access().kind,'paid');
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  await f.settle();f.api.cleanup();assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
  // Finished checks leave the store after an hour.
  f.advance(3_600_001);f.api.cleanup();assert.equal(db.prepare("SELECT count(*) n FROM justup_billing_operations WHERE kind='reconcile'").get().n,0);
});


test('96 completed task receipts leave billing termination and exact history retries available',async t=>{
  const f=await fixture(t);f.start();await f.work();const receipts=retainSyntheticHistory(f,95),db=f.app.store.db;
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks').get().n,96);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_tasks WHERE status IN ('pending','running')").get().n,0);
  const before=db.prepare('SELECT * FROM justup_tasks ORDER BY id').all();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const termination=db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.ok(termination.task_id);
  assert.deepEqual(db.prepare('SELECT * FROM justup_tasks WHERE id<>? ORDER BY id').all(termination.task_id),before);
  for(const receipt of receipts)assert.equal(f.app.tasks.enqueue(receipt.input).id,receipt.id);
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
  for(const receipt of receipts)assert.equal(f.app.tasks.get(receipt.input.ownerId,receipt.id).status,'succeeded');
});

test('2048 fresh terminal receipts retain evidence while first deletion gets bounded termination progress',async t=>{
  const f=await fixture(t);f.start();await f.work();retainSyntheticHistory(f,2047);const db=f.app.store.db;
  assert.equal(db.prepare('SELECT count(*) n FROM justup_tasks').get().n,2048);
  assert.equal(db.prepare("SELECT count(*) n FROM justup_tasks WHERE status IN ('pending','running')").get().n,0);
  const before=db.prepare('SELECT * FROM justup_tasks ORDER BY id').all(),calls=f.state.calls.length;
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const reserved=db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();
  assert.equal(db.prepare('SELECT closing_revision FROM justup_billing_accounts').get().closing_revision,1);
  assert.equal(db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get().termination_verified_at,null);
  assert.ok(f.app.auth.session(f.owner.token));assert.equal(f.app.auth.session(f.owner.token).access.fullAccess,false);
  assert.equal(f.state.calls.length,calls);assert.throws(()=>f.start('closed-at-retained-cap'),{code:'billing_termination_pending'});
  assert.deepEqual(db.prepare('SELECT * FROM justup_tasks WHERE id<>? ORDER BY id').all(reserved.task_id??''),before);
  assert.ok(reserved.task_id,'fresh ordinary receipts must leave bounded billing-termination progress');
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('96 active tasks keep billing closed and its single termination reservation retryable',async t=>{
  const f=await fixture(t);f.start();await f.work();
  const active=f.app.tasks.enqueue({ownerId:f.owner.account.id,kind:'synthetic_foreground',requestKey:'active',payload:{}});
  const claim=f.app.tasks.claim({workerId:'active-worker',kinds:['synthetic_foreground'],leaseMs:90_000});assert.equal(claim.id,active.id);
  for(let index=0;index<95;index++)f.app.tasks.enqueue({ownerId:`synthetic-owner-${index}`,kind:'synthetic_foreground',requestKey:`capacity-${index}`,payload:{}});
  assert.equal(f.app.store.db.prepare("SELECT count(*) n FROM justup_tasks WHERE status IN ('pending','running')").get().n,96);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const reserved=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.equal(reserved.task_id,null);
  assert.equal(f.app.store.db.prepare('SELECT closing_revision FROM justup_billing_accounts').get().closing_revision,1);
  assert.throws(()=>f.start('closed'),{code:'billing_termination_pending'});
  assert.equal(f.app.tasks.get(f.owner.account.id,claim.id).leaseToken,claim.leaseToken);
  assert.equal(f.app.tasks.complete(claim.id,claim.leaseToken,{status:'succeeded',output:{released:true}}),true);f.advance(5001);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const retry=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.equal(retry.id,reserved.id);assert.ok(retry.task_id);
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('termination retry preserves a live task lease and requires the current password-confirmed session',async t=>{
  const f=await fixture(t);f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const task=f.app.tasks.claim({workerId:'live-termination',kinds:['billing_terminate'],leaseMs:90_000});f.advance(5001);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  assert.equal(f.app.tasks.get(f.owner.account.id,task.id).leaseToken,task.leaseToken);
  f.app.auth.invalidateAllSessions();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'unauthenticated'});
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
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'failed');assert.equal(f.state.subscription.status,'canceled');
  outage.checkoutList=outage.subscriptionList=false;f.advance(5001);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('deletion cancels a subscription no event has reported yet while checkout sessions cannot be listed',async t=>{
  const f=await fixture(t,{hooks:{checkoutList:()=>{throw new Error('synthetic');}}});f.start();await f.work();f.paid();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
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
  const directory=mkdtempSync(join(tmpdir(),'justup-billing-legacy-')),backupDir=join(directory,'backups'),privateGenerationPath=join(directory,'private-generation');
  mkdirSync(backupDir,{mode:0o700});writeFileSync(privateGenerationPath,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n',{mode:0o600});t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const f=await fixture(t,{storage:{dbPath:join(directory,'billing.sqlite'),backupDir,privateGenerationPath},hooks:legacy==='single'?{}:{customer:()=>{throw new Error('synthetic lost customer response');}}});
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
    await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
    assert.equal((await f.work()).result.status,'succeeded');assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});f.app.afterPrivateTransaction();
  }
});


async function durableFixture(t,options={}){
  const directory=mkdtempSync(join(tmpdir(),'justup-billing-receipt-')),backupDir=join(directory,'backups'),privateGenerationPath=join(directory,'private-generation');
  mkdirSync(backupDir,{mode:0o700});writeFileSync(privateGenerationPath,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n',{mode:0o600});
  const f=await fixture(t,{...options,storage:{...options.storage,dbPath:join(directory,'billing.sqlite'),backupDir,privateGenerationPath}});t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return {f,backupDir,privateGenerationPath};
}

for(const recovery of ['startup','beforeClaim','observed','committed'])test(`terminal completion ${recovery} is released only by protected API cleanup`,async t=>{
  const observed=['observed','committed'].includes(recovery);
  const {f,backupDir,privateGenerationPath}=await durableFixture(t);f.start();await f.work();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const op=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();let finished=0;
  const handler=recovery==='committed'?async(task,options)=>{const result=await f.queue.runTask(task,options);assert.equal(f.app.tasks.complete(task.id,task.leaseToken,{status:result.status,output:result.output??null,errorCode:result.errorCode??null}),true);return {...result,committed:true};}:undefined;
  const runner=f.realRunner({observe:observed,handler,onFinished:task=>{finished++;assert.equal(f.app.tasks.get(task.ownerId,task.id).status,'succeeded');}});
  assert.equal(await runner.runOnce(),true);assert.equal(finished,1);assert.ok(f.app.tasks.get(f.owner.account.id,op.task_id));
  assert.equal(f.app.store.db.prepare('SELECT resource_kind FROM justup_billing_operations WHERE id=?').get(op.id).resource_kind,observed?'termination_receipt':null);
  const generation=readFileSync(privateGenerationPath,'utf8');writeFileSync(join(backupDir,'before-release.sqlite'),'synthetic retained backup',{mode:0o600});
  if(!observed){f.api.cleanup();assert.ok(f.app.tasks.get(f.owner.account.id,op.task_id));assert.equal(readFileSync(privateGenerationPath,'utf8'),generation);}
  if(recovery==='beforeClaim')assert.equal(await f.realRunner().runOnce(),false);else if(recovery!=='committed')await f.reopen();
  if(!observed){assert.ok(f.app.tasks.get(f.owner.account.id,op.task_id));assert.equal(readFileSync(privateGenerationPath,'utf8'),generation);}
  f.api.cleanup();assert.equal(f.app.tasks.get(f.owner.account.id,op.task_id),null);
  assert.equal(f.app.store.db.prepare('SELECT task_id FROM justup_billing_operations WHERE id=?').get(op.id).task_id,null);
  assert.notEqual(readFileSync(privateGenerationPath,'utf8'),generation);assert.equal(existsSync(join(backupDir,'before-release.sqlite')),false);assert.equal(existsSync(`${privateGenerationPath}.pending`),false);
  assert.ok(f.app.auth.session(f.owner.token));assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});f.app.afterPrivateTransaction();
});

test('more than sixteen completed termination cycles reuse the reserve while final DELETE is delayed',async t=>{
  const f=await fixture(t);f.start();await f.work();const runner=f.realRunner(),db=f.app.store.db;let canonical;
  for(let cycle=0;cycle<18;cycle++){
    await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
    const op=db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();
    canonical??=op;assert.equal(op.id,canonical.id);assert.equal(op.created_at,canonical.created_at);
    assert.equal(await runner.runOnce(),true);assert.ok(f.app.tasks.get(f.owner.account.id,op.task_id));
    f.api.cleanup();assert.equal(f.app.tasks.get(f.owner.account.id,op.task_id),null);
    assert.equal(db.prepare("SELECT count(*) n FROM justup_tasks WHERE kind='billing_terminate'").get().n,0);
    // A restore withdraws the proof.
    assert.ok(f.app.auth.session(f.owner.token));if(cycle<17){db.exec('UPDATE justup_billing_accounts SET termination_revision=NULL,termination_verified_at=NULL');f.advance(31_001);}
  }
  assert.equal(f.state.terminationKeys[0],`justup/${canonical.id}/expire:cs_test_Owner`);
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('failed terminal outcomes are absorbed without deletion authority and retries keep the original mutation keys',async t=>{
  let failures=2;const f=await fixture(t,{hooks:{expire:()=>{if(failures-->0)throw Error('synthetic response unavailable');}}});f.start();await f.work();const runner=f.realRunner();let canonical;
  for(let attempt=0;attempt<3;attempt++){
    await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
    const op=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();canonical??=op;
    assert.equal(op.id,canonical.id);assert.equal(op.created_at,canonical.created_at);assert.equal(await runner.runOnce(),true);f.api.cleanup();
    assert.equal(f.app.store.db.prepare("SELECT count(*) n FROM justup_tasks WHERE kind='billing_terminate'").get().n,0);
    if(attempt<2){assert.equal(f.app.store.db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get().termination_verified_at,null);assert.ok(f.app.auth.session(f.owner.token));f.advance(5001);}
  }
  assert.equal(f.state.terminationKeys.length,3);assert.ok(f.state.terminationKeys.every(value=>value===f.state.terminationKeys[0]));
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

for(const mismatch of ['output','operation','owner','error','canonical_resource'])test(`unabsorbed ${mismatch} evidence retains its cleanup receipt and original operation pointer`,async t=>{
  const f=await fixture(t);f.start();await f.work();await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const op=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get(),task=f.app.tasks.claim({workerId:'unknown-result',kinds:['billing_terminate'],leaseMs:90_000});
  if(mismatch==='canonical_resource')f.app.store.db.prepare("UPDATE justup_billing_operations SET resource_kind='unabsorbed_mutation',resource_id='retained-unknown-evidence' WHERE id=?").run(op.id);
  if(mismatch==='operation')f.app.store.db.prepare('UPDATE justup_tasks SET payload_json=? WHERE id=?').run(JSON.stringify({...task.payload,operationId:'unowned-operation'}),task.id);
  if(mismatch==='owner')f.app.store.db.prepare('UPDATE justup_tasks SET owner_id=? WHERE id=?').run('unowned-account',task.id);
  assert.equal(f.app.tasks.complete(task.id,task.leaseToken,{status:'failed',output:mismatch==='output'?{unknownMutation:'only-in-task'}:null,errorCode:mismatch==='error'?'unknown_provider_mutation':'provider_unavailable'}),true);
  f.queue.taskFinished?.(task);f.queue.reconcileCompletedTasks?.();f.api.cleanup();
  assert.ok(f.app.store.db.prepare('SELECT 1 FROM justup_tasks WHERE id=?').get(task.id));assert.equal(f.app.tasks.delete(mismatch==='owner'?'unowned-account':task.ownerId,task.id),false);
  f.advance(5001);await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const after=f.app.store.db.prepare('SELECT * FROM justup_billing_operations WHERE id=?').get(op.id);assert.equal(after.task_id,task.id);assert.equal(after.attempt,op.attempt);assert.equal(after.created_at,op.created_at);
  if(mismatch==='canonical_resource')assert.equal(after.resource_id,'retained-unknown-evidence');
  assert.equal(f.app.store.db.prepare("SELECT count(*) n FROM justup_tasks WHERE kind='billing_terminate'").get().n,1);
  assert.equal(f.app.store.db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get().termination_verified_at,null);
});

test('protected release and final deleteOwner roll back with the private deletion barrier',async t=>{
  const {f,privateGenerationPath}=await durableFixture(t);f.start();await f.work();await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const op=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();await f.realRunner().runOnce();
  const generation=readFileSync(privateGenerationPath,'utf8');writeFileSync(`${privateGenerationPath}.pending`,'synthetic foreign deletion marker',{mode:0o600});
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD));
  assert.ok(f.app.tasks.get(f.owner.account.id,op.task_id));assert.equal(f.app.store.db.prepare('SELECT task_id FROM justup_billing_operations WHERE id=?').get(op.id).task_id,op.task_id);assert.equal(readFileSync(privateGenerationPath,'utf8'),generation);
  unlinkSync(`${privateGenerationPath}.pending`);f.api.cleanup();assert.equal(f.app.tasks.get(f.owner.account.id,op.task_id),null);
  const owned=f.app.tasks.enqueue({ownerId:f.owner.account.id,kind:'synthetic_private',requestKey:'rollback-delete-owner',payload:{}}),original=f.app.tasks.deleteOwner;
  f.app.tasks.deleteOwner=owner=>{original(owner);throw Error('synthetic private deletion rollback');};
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD));
  assert.ok(f.app.auth.session(f.owner.token));assert.ok(f.app.tasks.get(f.owner.account.id,owned.id));assert.ok(f.app.store.db.prepare('SELECT 1 FROM justup_billing_accounts WHERE account_id=?').get(f.owner.account.id));
  f.app.afterPrivateTransaction();f.app.tasks.deleteOwner=original;assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});f.app.afterPrivateTransaction();
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_tasks WHERE owner_id=?').get(f.owner.account.id).n,0);assert.equal(existsSync(`${privateGenerationPath}.pending`),false);
});


test('committed provider proof cannot erase a running or not-yet-observed terminal cleanup receipt',async t=>{
  const f=await fixture(t);f.start();await f.work();await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const task=f.app.tasks.claim({workerId:'commit-before-observation',kinds:['billing_terminate'],leaseMs:90_000}),result=await f.queue.runTask(task);
  assert.equal(result.status,'succeeded');assert.equal(f.app.store.db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get().termination_verified_at,f.now());
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});assert.equal(f.app.tasks.get(task.ownerId,task.id).status,'running');
  assert.equal(f.app.tasks.complete(task.id,task.leaseToken,{status:'succeeded',output:null}),true);
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});assert.ok(f.app.tasks.get(task.ownerId,task.id));
  assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.termination.status,'pending');
  f.queue.taskFinished(task);f.api.cleanup();assert.equal(f.app.tasks.get(task.ownerId,task.id),null);assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});
});

test('unabsorbed successful cleanup evidence survives 31 days and cannot be overridden by provider proof',async t=>{
  const f=await fixture(t,{storage:{sessionTtlMs:40*86_400_000}});f.start();await f.work();await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const op=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();
  const runner=f.realRunner({handler:async(task,options)=>({...await f.queue.runTask(task,options),output:{unknownMutation:'only-in-receipt'}})});assert.equal(await runner.runOnce(),true);
  assert.equal(f.app.store.db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get().termination_verified_at,f.now());
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});assert.ok(f.app.tasks.get(f.owner.account.id,op.task_id));
  f.advance(31*86_400_000);f.api.refreshAvailability();f.app.tasks.enqueue({ownerId:'retention-probe',kind:'synthetic_retention_probe',requestKey:'after-31-days',payload:{}});
  assert.equal(f.app.store.db.prepare("SELECT count(*) n FROM justup_tasks WHERE kind='billing_checkout'").get().n,0);
  f.queue.reconcileCompletedTasks();f.api.cleanup();const retained=f.app.tasks.get(f.owner.account.id,op.task_id);assert.deepEqual(retained.output,{unknownMutation:'only-in-receipt'});
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});assert.ok(f.app.auth.session(f.owner.token));
  assert.equal(f.app.store.db.prepare('SELECT task_id,created_at FROM justup_billing_operations WHERE id=?').get(op.id).task_id,op.task_id);
});


test('billing completion hooks preserve the Wire pre-claim fence and survive a records callback failure',async t=>{
  const f=await fixture(t);f.start();await f.work();await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const op=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get(),events=[];
  const blocked=createRunner({tasks:f.app.tasks,handlers:{billing_terminate:f.queue.runTask},...createBillingRunnerHooks({billing:{taskFinished:()=>events.push('billing'),reconcileCompletedTasks:()=>events.push('billing-maintenance'),scheduleChecks:()=>events.push('checks')},onTaskFinished:()=>events.push('records'),beforeClaim:async()=>{events.push('wire');throw Error('synthetic Wire fence');}})});
  await assert.rejects(blocked.runOnce(),/synthetic Wire fence/);assert.deepEqual(events,['wire']);assert.equal(f.app.tasks.get(f.owner.account.id,op.task_id).attempts,0);
  const hooks=createBillingRunnerHooks({billing:{taskFinished:task=>{events.push('billing');f.queue.taskFinished(task);},reconcileCompletedTasks:()=>f.queue.reconcileCompletedTasks(),scheduleChecks:()=>f.queue.scheduleChecks()},onTaskFinished:()=>{events.push('records');throw Error('synthetic records failure');},beforeClaim:async()=>{events.push('wire');}});
  const runner=createRunner({tasks:f.app.tasks,handlers:{billing_terminate:f.queue.runTask},...hooks});assert.equal(await runner.runOnce(),true);assert.deepEqual(events,['wire','wire','records','billing']);
  assert.ok(f.app.tasks.get(f.owner.account.id,op.task_id));f.api.cleanup();assert.equal(f.app.tasks.get(f.owner.account.id,op.task_id),null);
});


for(const observed of [false,true])test(`restore after successful termination ${observed?'observation':'completion before observation'} releases known receipt but requires fresh provider proof`,async t=>{
  const f=await fixture(t);f.start();await f.work();await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const original=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.equal(await f.realRunner({observe:observed}).runOnce(),true);
  assert.ok(f.app.tasks.get(f.owner.account.id,original.task_id));f.app.auth.invalidateAllSessions();
  const signed=await f.app.auth.login({username:'person',password:PASSWORD});f.owner.token=signed.token;f.advance(5001);f.api.refreshAvailability();
  f.queue.reconcileCompletedTasks();f.api.cleanup();
  assert.equal(f.app.tasks.get(f.owner.account.id,original.task_id),null);
  const invalidated=f.app.store.db.prepare('SELECT termination_revision,termination_verified_at FROM justup_billing_accounts').get();assert.deepEqual({...invalidated},{termination_revision:null,termination_verified_at:null});
  assert.equal(f.api.handleBilling(f.ctx(undefined,'/account/billing','GET')).body.billing.termination.status,'pending');assert.ok(f.app.auth.session(f.owner.token));
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const retry=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.equal(retry.id,original.id);assert.equal(retry.created_at,original.created_at);assert.notEqual(retry.task_id,original.task_id);assert.ok(retry.task_id);
  assert.equal(f.app.store.db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get().termination_verified_at,null);
  const reads=f.state.calls.length;assert.equal(await f.realRunner().runOnce(),true);assert.ok(f.state.calls.length>reads);assert.equal(f.app.store.db.prepare('SELECT termination_verified_at FROM justup_billing_accounts').get().termination_verified_at,f.now());
  assert.deepEqual(await f.app.auth.deleteAccount(f.owner.token,PASSWORD),{deleted:true});f.app.afterPrivateTransaction();
});


test('an unexpected canonical task kind cannot erase its unknown output through final deletion',async t=>{
  const f=await fixture(t);f.start();await f.work();await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const op=f.app.store.db.prepare("SELECT * FROM justup_billing_operations WHERE kind='terminate'").get();assert.equal(await f.realRunner().runOnce(),true);
  f.app.store.db.prepare('UPDATE justup_tasks SET kind=?,output_json=? WHERE id=?').run('synthetic_unexpected',JSON.stringify({unknownMutation:'canonical-task-only'}),op.task_id);
  f.queue.reconcileCompletedTasks();f.api.cleanup();
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  assert.deepEqual(f.app.tasks.get(f.owner.account.id,op.task_id).output,{unknownMutation:'canonical-task-only'});assert.ok(f.app.auth.session(f.owner.token));
  f.advance(5001);await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  const unchanged=f.app.store.db.prepare('SELECT task_id,attempt FROM justup_billing_operations WHERE id=?').get(op.id);assert.equal(unchanged.task_id,op.task_id);assert.equal(unchanged.attempt,op.attempt);
});

// An account with a paid weekly subscription, and the two requests a reader has for its renewal.
async function subscriber(t,options={}) {
  const f=await fixture(t,{storage:{sessionTtlMs:40*86_400_000},...options});f.start();await f.settle();f.paid();f.api.handleWebhook(f.notification());await f.settle();let presses=0;
  const press=change=>{f.api.refreshAvailability();return f.api.handleBilling(f.ctx({requestKey:`press-${++presses}`},`/account/billing/${change}-renewal`)).body.operation;};
  const read=operation=>f.api.handleBilling(f.ctx(undefined,`/account/billing/operations/${operation.id}`,'GET')).body.operation;
  const renewals=()=>f.state.calls.filter(name=>name==='subscription-renewal').length;
  return Object.assign(f,{press,read,renewals,async change(kind){const operation=press(kind);await f.settle();return read(operation);}});
}

test('cancelling keeps access to the end of the paid period and resuming takes it back',async t=>{
  const f=await subscriber(t),until=f.access().until;assert.equal(f.access().plan,'weekly');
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
  const f=await subscriber(t),first=f.press('cancel');assert.equal(f.press('cancel').id,first.id);
  assert.throws(()=>f.press('resume'),{code:'billing_pending',status:409});await f.settle();assert.equal(f.access().kind,'cancelled');
  assert.equal((await f.change('resume')).status,'ready');assert.equal(f.access().kind,'paid');
});

test('signing out after the press does not lose the cancellation',async t=>{
  const f=await subscriber(t);f.press('cancel');f.app.store.db.prepare('DELETE FROM auth_sessions').run();await f.settle();
  assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.access().kind,'cancelled');
});

test('a lost answer from Stripe is settled by reading the subscription, and a failed change by the next check',async t=>{
  const hooks={},f=await subscriber(t,{hooks}),lost=()=>{throw Object.assign(new Error('synthetic lost answer'),{code:'provider_unavailable'});};
  hooks.renewed=lost;assert.equal((await f.change('cancel')).status,'ready');assert.equal(f.access().kind,'cancelled');
  // Nothing reached Stripe: the change failed and nothing else did.
  delete hooks.renewed;hooks.renewal=lost;const failed=await f.change('resume');assert.equal(failed.status,'failed');assert.equal(failed.error.retryable,true);
  assert.equal(f.access().kind,'cancelled');f.advance(60_000);assert.equal(await f.settle(),1);
  delete hooks.renewal;assert.equal((await f.change('resume')).status,'ready');assert.equal(f.access().kind,'paid');
  // The change reached Stripe and nothing could be read afterwards: the check records it.
  hooks.renewed=()=>{f.state.unavailable=true;lost();};assert.equal((await f.change('cancel')).status,'failed');assert.equal(f.access().kind,'paid');
  delete hooks.renewed;f.state.unavailable=false;f.advance(60_000);await f.settle();assert.equal(f.access().kind,'cancelled');
});

test('cancelling while a renewal is being billed keeps the allowance, and the paid renewal its period',async t=>{
  for(const outcome of ['paid','stuck']){
    const f=await subscriber(t),end=f.state.subscription.items.data[0].current_period_end*1000,allowance=end+3*3_600_000;
    // The reader is told before cancelling, with the end of that period as soon as a check has seen it.
    assert.equal('billedUntil' in f.access(),false);f.advance(end-f.now());assert.equal(f.access().billedUntil,null);
    f.advance(60_000);f.renew('draft');await f.settle();assert.equal(f.access().billedUntil,new Date(end+7*86_400_000).toISOString());
    assert.equal((await f.change('cancel')).status,'ready');
    assert.equal(f.state.subscription.cancel_at_period_end,true);assert.equal(f.state.subscription.status,'active');
    assert.equal(f.access().kind,'cancelled');assert.equal(f.access().fullAccess,true);assert.equal(f.access().until,new Date(allowance).toISOString());
    if(outcome==='paid'){f.state.invoice.status='paid';f.api.handleWebhook(f.notification('evt_Renewed'));await f.settle();
      assert.equal(f.access().kind,'cancelled');assert.equal(f.access().until,new Date(end+7*86_400_000).toISOString());}
    else{f.advance(allowance-f.now());await f.settle();assert.equal(f.access().fullAccess,false);}
  }
});

test('cancelling after a failed renewal ends the subscription at once',async t=>{
  const f=await subscriber(t),end=f.state.subscription.items.data[0].current_period_end*1000;
  f.advance(end-f.now()+60_000);f.renew('open');f.state.subscription.status='past_due';await f.settle();
  assert.equal(f.access().kind,'past_due');assert.equal(f.access().fullAccess,false);
  assert.equal((await f.change('cancel')).status,'ready');assert.equal(f.state.subscription.status,'canceled');assert.equal(f.renewals(),0);assert.equal(f.access().kind,'expired');
  const resumed=await f.change('resume');assert.equal(resumed.status,'failed');assert.equal(resumed.error.code,'billing_subscription_ended');
  assert.equal((await f.change('cancel')).status,'ready');
  f.start('again');assert.equal((await f.work()).result.status,'succeeded');
});

test('resuming is refused, with the reason, after the period, a refund, a dispute or a failed payment',async t=>{
  for(const [change,code] of [
    [f=>{f.advance(604_800_000);f.state.subscription.status='canceled';},'billing_subscription_ended'],
    [f=>Object.assign(f.state.charge,{amount_refunded:100,refunded:true}),'billing_subscription_ended'],
    [f=>{f.state.charge.disputed=true;},'billing_renewal_refused'],
    [f=>{f.state.subscription.status='past_due';f.state.subscription.latest_invoice='in_Unpaid';},'billing_payment_due'],
  ]){
    const f=await subscriber(t);await f.change('cancel');change(f);const changed=f.renewals(),refused=await f.change('resume');
    assert.equal(refused.status,'failed');assert.equal(refused.error.code,code);assert.equal(f.renewals(),changed);assert.notEqual(f.access()?.kind,'paid');
  }
  // The period ends while the request is on its way to Stripe.
  const hooks={},f=await subscriber(t,{hooks});await f.change('cancel');
  hooks.renewal=()=>{f.state.subscription.status='canceled';throw Object.assign(new Error('synthetic refusal'),{code:'provider_unavailable'});};
  assert.equal((await f.change('resume')).error.code,'billing_subscription_ended');
});

test('a deletion wins over a change of the renewal',async t=>{
  // Asked for before the deletion, claimed after it.
  const f=await subscriber(t);await f.change('cancel');f.press('resume');
  await assert.rejects(f.app.auth.deleteAccount(f.owner.token,PASSWORD),{code:'billing_termination_pending'});
  await f.settle();assert.equal(f.state.subscription.status,'canceled');assert.equal(f.renewals(),1);
  assert.throws(()=>f.press('resume'),{code:'billing_termination_pending'});
});

test('an account without a subscription has no renewal to change',async t=>{
  const f=await fixture(t),ask=()=>f.api.handleBilling(f.ctx({requestKey:'press'},'/account/billing/cancel-renewal'));
  assert.throws(ask,{code:'billing_unavailable'});f.start();await f.settle();assert.throws(ask,{code:'billing_subscription_ended',status:409});
});

test('an account can change its renewal ten times in an hour, apart from its checks',async t=>{
  const f=await subscriber(t);for(let index=0;index<10;index++)await f.change(index%2?'resume':'cancel');
  assert.throws(()=>f.press('cancel'),{code:'rate_limit'});f.api.handleBilling(f.ctx({requestKey:'check'},'/account/billing/reconcile'));await f.settle();
  f.advance(3_600_000);assert.equal((await f.change('cancel')).status,'ready');
});
