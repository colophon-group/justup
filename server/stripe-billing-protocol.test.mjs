// Provider-free Stripe object contracts use only synthetic IDs and fixed clocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  stripeRequiredStop,stripeEventReference,stripeHostedUrl,stripeReturnUrl,stripeCheckoutFields,stripePortalFields,
  stripeSettledPeriod,stripeEntitlementSnapshot,stripeTerminationReady,
} from './stripe-billing-protocol.mjs';

const AT = Date.parse('2026-11-01T12:00:00.000Z'), SECOND = AT/1000, WEEK = 7*86_400;
const weeklyOffer = {plan:'weekly',currency:'usd',amount:300,interval:'week'};
const binding = {accountId:'local-account',customerId:'cus_Owner',subscriptionId:'sub_Owner',billingReference:'b'.repeat(43)};
const list = data => ({object:'list',has_more:false,data});
const MODES = [
  {mode:'test',live:false,cs:'cs_test_',otherCs:'cs_live_',marker:'test_',otherMarker:'live_'},
  {mode:'live',live:true,cs:'cs_live_',otherCs:'cs_test_',marker:'live_',otherMarker:'test_'},
];
function fixture(mode='test') {
  const live = mode === 'live';
  const price = {id:'price_Weekly',object:'price',livemode:live,active:true,type:'recurring',billing_scheme:'per_unit',
    unit_amount:300,currency:'usd',custom_unit_amount:null,transform_quantity:null,
    recurring:{interval:'week',interval_count:1,usage_type:'licensed',trial_period_days:null}};
  const subscription = {id:binding.subscriptionId,object:'subscription',livemode:live,customer:binding.customerId,
    metadata:{justup_reference:binding.billingReference},collection_method:'charge_automatically',status:'active',cancel_at_period_end:false,
    application:null,on_behalf_of:null,transfer_data:null,latest_invoice:'in_Current',
    items:list([{id:'si_Owner',object:'subscription_item',subscription:binding.subscriptionId,quantity:1,price,
      current_period_start:SECOND-100,current_period_end:SECOND+WEEK-100}])};
  const invoice = {id:'in_Current',object:'invoice',livemode:live,customer:binding.customerId,status:'paid',currency:'usd',
    collection_method:'charge_automatically',billing_reason:'subscription_cycle',
    parent:{type:'subscription_details',subscription_details:{subscription:binding.subscriptionId}},
    amount_due:300,amount_paid:300,amount_remaining:0,pre_payment_credit_notes_amount:0,post_payment_credit_notes_amount:0,
    // These intentionally disagree with service dates and must not grant time.
    period_start:SECOND-60,period_end:SECOND+62*86_400,
    lines:list([{id:'il_Line',object:'line_item',livemode:live,quantity:1,amount:300,currency:'usd',
      parent:{type:'subscription_item_details',subscription_item_details:{subscription:binding.subscriptionId,subscription_item:'si_Owner',proration:false}},
      pricing:{type:'price_details',price_details:{price:'price_Weekly'}},period:{start:SECOND-100,end:SECOND+WEEK-100}}]),
    payments:list([{id:'inpay_Paid',object:'invoice_payment',livemode:live,status:'paid',invoice:'in_Current',amount_paid:300,currency:'usd',
      payment:{type:'payment_intent',payment_intent:'pi_Paid'}}])};
  const paymentIntent = {id:'pi_Paid',object:'payment_intent',livemode:live,customer:binding.customerId,status:'succeeded',currency:'usd',
    amount:300,amount_received:300,latest_charge:'ch_Paid',client_secret:'synthetic-not-to-be-projected'};
  const charge = {id:'ch_Paid',object:'charge',livemode:live,customer:binding.customerId,payment_intent:'pi_Paid',currency:'usd',amount:300,
    amount_captured:300,amount_refunded:0,paid:true,captured:true,refunded:false,disputed:false,status:'succeeded'};
  return {subscription,invoice,paymentIntent,charge,binding:structuredClone(binding),offer:{...weeklyOffer},mode,now:AT};
}

for (const {mode,live,cs,otherCs,marker,otherMarker} of MODES) {
  test(`settled periods (${mode}) accept an archived price without a lookup key and reject mismatched price evidence`,()=>{
    const archived=fixture(mode);
    archived.subscription.items.data[0].price.active=false;
    archived.subscription.items.data[0].price.id='price_ArchivedOld';
    archived.invoice.lines.data[0].pricing.price_details.price='price_ArchivedOld';
    assert.equal(stripeSettledPeriod(archived).invoiceId,'in_Current');
    for(const mutate of [f=>f.subscription.items.data[0].price.livemode=!live,f=>f.subscription.items.data[0].price.recurring.interval='year',
      f=>f.subscription.items.data[0].price.recurring.interval_count=2,f=>f.subscription.items.data[0].price.recurring.trial_period_days=7,
      f=>f.subscription.items.data[0].price.recurring.usage_type='metered',f=>f.subscription.items.data[0].price.unit_amount=200,
      f=>f.offer.amount=0,f=>f.offer.plan='yearly',f=>delete f.mode]) {
      const f=fixture(mode);mutate(f);assert.throws(()=>stripeSettledPeriod(f),{code:'billing_evidence_invalid'});
    }
  });

  test(`webhook references (${mode}) ignore event time and owner metadata and reject cross-account or other-mode resources`,()=>{
    const value={id:'evt_Update',object:'event',livemode:live,type:'customer.subscription.updated',created:SECOND+999999,
      data:{object:{id:'sub_Owner',object:'subscription',livemode:live,customer:binding.customerId,metadata:{accountId:'attacker'}}}};
    assert.deepEqual(stripeEventReference(value,{accountId:'acct_Sandbox',mode}),{customerId:binding.customerId,chargeId:null});
    value.created=1;assert.equal(stripeEventReference(value,{accountId:'acct_Sandbox',mode}).customerId,binding.customerId);
    assert.equal(stripeEventReference({...value,type:'customer.created'},{accountId:'acct_Sandbox',mode}),null);
    assert.equal(stripeEventReference({...value,type:'__proto__'},{accountId:'acct_Sandbox',mode}),null);
    assert.throws(()=>stripeEventReference(value,{accountId:'acct_Sandbox'}));
    for(const mutate of [v=>v.account='acct_Other',v=>v.context='acct_Organization',v=>v.livemode=!live,
      v=>v.data.object.livemode=!live,v=>v.data.object.object='customer']){
      const event=structuredClone(value);mutate(event);assert.throws(()=>stripeEventReference(event,{accountId:'acct_Sandbox',mode}));
    }
    const disputed=(id,charge='ch_Paid')=>stripeEventReference({...value,type:'charge.dispute.created',data:{object:{id,object:'dispute',livemode:live,charge}}},{accountId:'acct_Sandbox',mode});
    // Stripe sends `du_`. Nothing reads the ID of a dispute, so its form does not matter.
    for(const id of ['du_Dispute','dp_Dispute'])assert.deepEqual(disputed(id),{customerId:null,chargeId:'ch_Paid'});
    assert.deepEqual(disputed('du_Dispute','py_Paid'),{customerId:null,chargeId:'py_Paid'});
    for(const charge of [null,7,'','ch_../Other','pi_Paid',{id:null},`ch_${'x'.repeat(200)}`])assert.deepEqual(disputed('du_Dispute',charge),{customerId:null,chargeId:null});
  });

  test(`hosted URLs (${mode}) accept this mode and unprefixed portal tokens and reject the other mode or foreign hosts`,()=>{
    const checkout=`https://checkout.stripe.com/c/pay/${cs}Owned#synthetic`;
    for(const url of [checkout,checkout.replace('/c/','/g/')])assert.equal(stripeHostedUrl('checkout',url,mode),url);
    assert.throws(()=>stripeHostedUrl('checkout',checkout));
    for(const url of [`https://checkout.stripe.com.evil.example/c/pay/${cs}Owned`,`https://checkout.stripe.com/c/pay/${otherCs}Owned`,
      `https://user@checkout.stripe.com/c/pay/${cs}Owned`,`https://checkout.stripe.com/c/pay/${cs}Owned?redirect=elsewhere`,
      `http://checkout.stripe.com/c/pay/${cs}Owned`,`https://billing.stripe.com/p/session?secret=${otherMarker}abc`])assert.throws(()=>stripeHostedUrl('checkout',url,mode));
    for(const url of [
      `https://billing.stripe.com/p/session/${marker}Synthetic`,
      `https://billing.stripe.com/p/session/${marker}Synthetic-a_b`,
      `https://billing.stripe.com/p/session?secret=${marker}Synthetic`,
      'https://billing.stripe.com/p/session/opaqueToken-1_2',
      'https://billing.stripe.com/p/session?secret=opaqueToken-1_2',
    ]) assert.equal(stripeHostedUrl('portal',url,mode),url);
    for(const url of [
      `https://billing.stripe.com/p/session/${otherMarker}Synthetic`,
      `https://billing.stripe.com/p/session?secret=${otherMarker}Synthetic`,
      `https://billing.stripe.com/p/session?secret=${marker}A&secret=${marker}B`,
      'https://billing.stripe.com/p/session?other=abc',
      'https://billing.stripe.com/p/session/token?extra=1',
      'https://billing.stripe.com/p/session/token#hash',
      'https://billing.stripe.com/p/session/a/b',
      'https://billing.stripe.com.evil.example/p/session/token',
    ]) assert.throws(()=>stripeHostedUrl('portal',url,mode),url);
    const invoicePage=`https://invoice.stripe.com/i/acct_Owner/${marker}Synthetic-a_b?s=ap`;
    assert.equal(stripeHostedUrl('invoice',invoicePage,mode),invoicePage);
    assert.equal(stripeHostedUrl('invoice','https://invoice.stripe.com/i/acct_Owner/opaqueInvoiceToken-1?s=ap',mode),'https://invoice.stripe.com/i/acct_Owner/opaqueInvoiceToken-1?s=ap');
    for(const url of [undefined,invoicePage.replace(marker,otherMarker),invoicePage.replace('invoice.','invoices.'),`${invoicePage}#x`,invoicePage.replace('https','http')])assert.throws(()=>stripeHostedUrl('invoice',url,mode));
  });

  test(`settlement (${mode}) uses the actual service line and current successful charge`,()=>{
    const f=fixture(mode),period=stripeSettledPeriod(f);
    assert.deepEqual(period,{invoiceId:'in_Current',chargeId:f.charge.id,paidThroughAt:AT+(WEEK-100)*1000,refunded:false,disputed:false,localCurrency:false});
    const projected=stripeEntitlementSnapshot({...f,settledPeriods:[period],observedAt:AT});
    assert.deepEqual(projected,{accountId:binding.accountId,subscriptionId:binding.subscriptionId,observedAt:AT,status:'active',plan:'weekly',paidThroughAt:period.paidThroughAt});
    assert.equal(JSON.stringify(projected).includes('synthetic-not-to-be-projected'),false);
    assert.throws(()=>stripeEntitlementSnapshot({...f,mode:undefined,settledPeriods:[period],observedAt:AT}));
  });

  test(`unpaid, out-of-band, mismatched and other-mode evidence (${mode}) cannot establish paid access`,()=>{
    const cases={
      'wrong customer':f=>f.invoice.customer='cus_Other',
      'wrong subscription':f=>f.invoice.parent.subscription_details.subscription='sub_Other',
      'unpaid invoice':f=>{f.invoice.status='open';f.invoice.amount_paid=0;},
      'out of band paid':f=>f.invoice.payments=list([]),
      'contradictory refund':f=>f.charge.refunded=true,
      'uncaptured charge':f=>f.charge.captured=false,
      'wrong intent':f=>f.charge.payment_intent='pi_Other',
      'wrong amount':f=>f.paymentIntent.amount_received=99,
      'other-mode subscription':f=>f.subscription.livemode=!live,
      'other-mode invoice':f=>f.invoice.livemode=!live,
      'other-mode line':f=>f.invoice.lines.data[0].livemode=!live,
      'other-mode payment':f=>f.invoice.payments.data[0].livemode=!live,
      'other-mode intent':f=>f.paymentIntent.livemode=!live,
      'other-mode charge':f=>f.charge.livemode=!live,
      'unowned subscription':f=>f.subscription.metadata.justup_reference='other'.repeat(11),
      'extra item':f=>f.subscription.items.data.push(structuredClone(f.subscription.items.data[0])),
      'proration':f=>f.invoice.lines.data[0].parent.subscription_item_details.proration=true,
      'line mismatch':f=>f.invoice.lines.data[0].pricing.price_details.price='price_Monthly',
      'unread lines':f=>f.invoice.lines.has_more=true,
      'unread payments':f=>f.invoice.payments.has_more=true,
      'future service':f=>f.invoice.lines.data[0].period.start=SECOND+1,
      'service beyond current item':f=>f.invoice.lines.data[0].period.end+=1,
      'unbounded service':f=>f.invoice.lines.data[0].period.end=SECOND+63*86_400,
    };
    for(const [name,mutate] of Object.entries(cases)){const f=fixture(mode);mutate(f);assert.throws(()=>stripeSettledPeriod(f),{code:'billing_evidence_invalid'},name);}
  });

  test(`billing termination (${mode}) requires current closure proof, matching livemode, complete owned lists and no ambiguous operation`,()=>{
    const proof={closureRevision:3,unresolvedOperations:0,verifiedAt:AT,
      customer:{id:binding.customerId,object:'customer',livemode:live,metadata:{justup_reference:binding.billingReference}},
      openCheckouts:list([]),liveSubscriptions:list([])};
    assert.equal(stripeTerminationReady({closingRevision:3,proof,binding,mode,now:AT}),true);
    assert.equal(stripeTerminationReady({closingRevision:3,proof,binding,now:AT}),false);
    for(const mutate of [p=>p.closureRevision=2,p=>p.unresolvedOperations=1,p=>p.verifiedAt=AT-30_001,
      p=>p.openCheckouts.has_more=true,p=>p.liveSubscriptions.has_more=true,p=>p.openCheckouts.data=[{id:`${cs}Owned`}],
      p=>p.liveSubscriptions.data=[{id:'sub_Owner'}],p=>p.customer.metadata.justup_reference='wrong',p=>delete p.openCheckouts,p=>p.customer.livemode=!live]){
      const changed=structuredClone(proof);mutate(changed);assert.equal(stripeTerminationReady({closingRevision:3,proof:changed,binding,mode,now:AT}),false);
    }
  });
}

test('checkout and portal fields enforce fixed parameters and return paths',()=>{
  const args={priceId:'price_Weekly',customerId:binding.customerId,billingReference:binding.billingReference,returnTo:stripeReturnUrl('https://preview.example','en'),locale:'de',expiresAt:SECOND+1800,now:AT};
  const fields=stripeCheckoutFields(args);
  assert.equal(fields['line_items[0][price]'],'price_Weekly');assert.equal(fields.mode,'subscription');assert.equal(fields.locale,'de');
  assert.equal(args.returnTo,'https://preview.example/?billing=return#membership');assert.equal(stripeReturnUrl('https://preview.example','de'),'https://preview.example/de/?billing=return#membership');
  for(const locale of ['../account','xx',undefined])assert.throws(()=>stripeReturnUrl('https://preview.example',locale));
  assert.equal(fields.success_url,args.returnTo);assert.equal(fields.cancel_url,args.returnTo);
  assert.equal(fields['subscription_data[metadata][justup_reference]'],binding.billingReference);
  assert.equal(fields['managed_payments[enabled]'],'false');assert.equal(fields['allowed_payment_method_types[0]'],'card');assert.equal(fields['adaptive_pricing[enabled]'],'false');
  for(const change of [{returnTo:'https://preview.example/?token=private'},{returnTo:'https://preview.example/account'},
    {expiresAt:SECOND+1799},{expiresAt:SECOND+3600},{priceId:'prod_Wrong'},{priceId:'price_../Other'},{customerId:'cus_../Other'},{locale:'pt'},{locale:undefined}])assert.throws(()=>stripeCheckoutFields({...args,...change}));
  assert.deepEqual(stripePortalFields({customerId:binding.customerId,configurationId:'bpc_Approved',returnTo:args.returnTo,locale:'it'}),
    {locale:'it',customer:binding.customerId,configuration:'bpc_Approved',return_url:args.returnTo});
});

test('a payment shown in another currency is judged by the amounts of our price alone',()=>{
  // As Stripe answers when the reader pays in euros: only the intent and the charge name the euros.
  const presented={presentment_amount:97,presentment_currency:'eur'},euro=()=>{const f=fixture();f.paymentIntent.presentment_details={...presented};f.charge.presentment_details={...presented};return f;};
  assert.deepEqual(stripeSettledPeriod(euro()),{...stripeSettledPeriod(fixture()),localCurrency:true});
  const same=euro();for(const value of [same.paymentIntent,same.charge])value.presentment_details={presentment_amount:300,presentment_currency:'usd'};
  assert.equal(stripeSettledPeriod(same).localCurrency,false);
  for(const mutate of [f=>{f.invoice.currency='eur';},f=>{f.invoice.amount_paid=97;},f=>{f.paymentIntent.currency='eur';},f=>{f.paymentIntent.amount_received=97;},
    f=>{f.charge.currency='eur';f.charge.amount=97;f.charge.amount_captured=97;}]){const f=euro();mutate(f);assert.throws(()=>stripeSettledPeriod(f),{code:'billing_evidence_invalid'});}
});

test('cancelled and past-due states retain only freshly verified settled periods, not event-suggested extensions',()=>{
  const f=fixture(),period=stripeSettledPeriod(f);
  f.subscription.cancel_at_period_end=true;
  assert.equal(stripeEntitlementSnapshot({...f,settledPeriods:[period],observedAt:AT}).status,'cancelled');
  f.subscription.status='past_due';f.subscription.latest_invoice='in_Unpaid';
  f.binding.settledInvoiceId='in_Current';
  const result=stripeEntitlementSnapshot({...f,settledPeriods:[period],observedAt:AT});
  assert.equal(result.status,'past_due');assert.equal(result.paidThroughAt,period.paidThroughAt);
  assert.equal(stripeEntitlementSnapshot({...f,settledPeriods:[],observedAt:AT}).paidThroughAt,null);
  assert.throws(()=>stripeEntitlementSnapshot({...f,settledPeriods:[{invoiceId:'in_Unrelated',paidThroughAt:period.paidThroughAt}],observedAt:AT}));
  f.subscription.status='unpaid';assert.equal(stripeEntitlementSnapshot({...f,settledPeriods:[period],observedAt:AT}).status,'past_due');
  f.subscription.status='incomplete';assert.equal(stripeEntitlementSnapshot({...f,settledPeriods:[],observedAt:AT}).status,'past_due');
  f.subscription.status='incomplete_expired';assert.equal(stripeEntitlementSnapshot({...f,settledPeriods:[],observedAt:AT}).status,'ended');
});

test('a full refund of the newest period ends a subscription; a dispute on any period stops its renewal',()=>{
  const f=fixture(),stop=(periods,extra)=>stripeRequiredStop({subscription:f.subscription,settledPeriods:periods,now:AT,...extra});
  const charge=change=>{const next=fixture();Object.assign(next.charge,change);return stripeSettledPeriod(next);};
  const paid=charge({}),partial=charge({amount_refunded:1}),refunded=charge({refunded:true,amount_refunded:300}),disputed=charge({disputed:true}),earlier=value=>({...value,paidThroughAt:value.paidThroughAt-WEEK*1000});
  assert.equal(stop([paid]),null);assert.equal(stop([partial]),null);assert.equal(partial.refunded,false);
  assert.equal(stop([refunded]),'now');assert.equal(stop([paid,earlier(refunded)]),null);
  assert.equal(stop([disputed]),'at_period_end');assert.equal(stop([paid,earlier(disputed)]),'at_period_end');assert.equal(stop([paid],{earlierDispute:true}),'at_period_end');
  assert.equal(stripeEntitlementSnapshot({...f,settledPeriods:[refunded],observedAt:AT}).status,'ended');
  f.subscription.cancel_at=SECOND+100;assert.equal(stop([disputed]),null);assert.equal(stripeEntitlementSnapshot({...f,settledPeriods:[paid],observedAt:AT}).status,'cancelled');
  f.subscription.status='canceled';assert.equal(stop([refunded]),null);
});

test('a subscription whose paid period is over ends at once if it is disputed, unwanted or unpaid too long',()=>{
  const f=fixture(),DAY=86_400_000,period=stripeSettledPeriod(f),end=period.paidThroughAt,stop=(now,extra)=>stripeRequiredStop({subscription:f.subscription,settledPeriods:[period],now,...extra});
  assert.equal(stop(end-1,{earlierDispute:true}),'at_period_end');assert.equal(stop(end,{earlierDispute:true}),'now');assert.equal(stop(end),null);
  f.subscription.status='past_due';f.subscription.items.data[0].current_period_start=end/1000;
  for(const [interval,days] of [['week',3],['month',14]]){
    f.subscription.items.data[0].price.recurring.interval=interval;assert.equal(stop(end+days*DAY-1),null);assert.equal(stop(end+days*DAY),'now');
  }
  f.subscription.cancel_at_period_end=true;assert.equal(stop(end),'now');
});

test('a renewal counts as being billed until its first attempt, whatever happens to the next one',()=>{
  const f=fixture(),period=stripeSettledPeriod(f),status=newestInvoice=>stripeEntitlementSnapshot({...f,settledPeriods:[period],newestInvoice,observedAt:AT}).status;
  f.subscription.cancel_at_period_end=true;
  for(const [invoice,expected] of [[{status:'draft',attempt_count:0},'active'],[{status:'open',attempt_count:0},'active'],[{status:'open',attempt_count:1},'cancelled'],[{status:'paid',attempt_count:1},'cancelled'],[{status:'void',attempt_count:0},'cancelled'],[null,'cancelled']])assert.equal(status(invoice),expected);
});
