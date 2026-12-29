// Fixed-host account provider protocol contracts; all responses are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import site from '../deploy/frontend/site.json' with { type: 'json' };
import { createResendClient, verifyStripeWebhook, createStripeTestClient } from './account-provider-clients.mjs';

const now = () => Date.parse('2026-11-01T15:00:00.000Z');
const secret = 'whsec_synthetic_endpoint_secret';
const signature = (body, timestamp = now()/1000) => `t=${timestamp},v1=${createHmac('sha256',secret).update(`${timestamp}.`).update(body).digest('hex')}`;

test('Stripe verifies exact raw bytes, rotated v1 signatures and five-minute recency before parsing', () => {
  const body = Buffer.from('{"id":"evt_synthetic","livemode":false}');
  assert.equal(verifyStripeWebhook({body,signature:`${signature(body)},v1=${'0'.repeat(64)}`,secret,now}).id,'evt_synthetic');
  for (const input of [
    {body:Buffer.from(`${body}\n`),signature:signature(body)},
    {body,signature:signature(body,now()/1000-301)},
    {body,signature:signature(body,now()/1000+301)},
    {body,signature:`${signature(body)},t=${now()/1000}`},
    {body,signature:'t=1793545200,v0=unsupported'},
  ]) assert.throws(()=>verifyStripeWebhook({...input,secret,now}),{code:'invalid_provider_signature'});
  const live=Buffer.from('{"id":"evt_live","livemode":true}');
  assert.throws(()=>verifyStripeWebhook({body:live,signature:signature(live),secret,now}),{code:'provider_mode_mismatch'});
});

test('Resend sends only the fixed sender, text template and message idempotency key', async () => {
  const requests=[];
  const client=createResendClient({apiKey:'synthetic_sending_key',fetchImpl:async(url,options)=>{requests.push({url,options});return new Response('{"id":"synthetic-message"}',{status:200});}});
  await client.sendCode({email:'person@example.org',code:'12345678',purpose:'sign_in',mailId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',locale:'en'});
  assert.equal(requests.length,1);
  const {url,options}=requests[0];
  assert.equal(url,'https://api.resend.com/emails');
  assert.equal(options.redirect,'error');
  assert.equal(options.headers['Idempotency-Key'],'justup-code/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.deepEqual(JSON.parse(options.body),{
    from:`Justup <${site.mailSender}>`,to:['person@example.org'],subject:'Your Justup sign-in code',
    text:'Your Justup sign-in code is 12345678. It expires in 10 minutes. If you did not request it, you can ignore this email.',
  });
  for(const email of ['person@example.org\r\nBcc: victim@example.org','https://person@example.org','bad address']) {
    await assert.rejects(client.sendCode({email,code:'12345678',purpose:'sign_in',mailId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',locale:'en'}),{code:'invalid_input'});
  }
  assert.equal(requests.length,1);
});

test('Provider errors and oversized responses are redacted and never retried implicitly', async () => {
  for(const response of [new Response('private provider error detail',{status:429}),new Response('x'.repeat(32769),{status:200})]) {
    let requests=0;
    const client=createResendClient({apiKey:'synthetic_key',fetchImpl:async()=>{requests++;return response;}});
    await assert.rejects(client.sendCode({email:'person@example.org',code:'12345678',purpose:'sign_in',mailId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',locale:'en'}),error=>error.message==='Account provider is unavailable.'&&!error.message.includes('private'));
    assert.equal(requests,1);
  }
});

test('a throttled request carries the wait the provider asked for, within bounds',async()=>{
  for(const [header,expected] of [['3',3000],['0',1000],['900',60000],['soon',1000],[null,1000]]){
    const client=createResendClient({apiKey:'synthetic_key',fetchImpl:async()=>new Response('{}',{status:429,headers:header===null?{}:{'retry-after':header}})});
    await assert.rejects(client.sendCode({email:'person@example.org',code:'12345678',purpose:'sign_in',mailId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',locale:'en'}),{code:'provider_rate_limit',retryAfterMs:expected});
  }
});

test('a used-up quota is not taken for throttling',async()=>{
  for(const [name,period] of [['daily_quota_exceeded','day'],['monthly_quota_exceeded','month']]){
    const client=createResendClient({apiKey:'synthetic_key',fetchImpl:async()=>new Response(JSON.stringify({statusCode:429,name,message:'x'}),{status:429,headers:{'retry-after':'3'}})});
    await assert.rejects(client.sendCode({email:'person@example.org',code:'12345678',purpose:'sign_in',mailId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',locale:'en'}),{code:'provider_quota',period});
  }
});

test('codes use fixed templates for both purposes in all five languages without provider-selected prose',async()=>{
  const bodies=[],client=createResendClient({apiKey:'synthetic_sending_key',fetchImpl:async(_url,options)=>{bodies.push(JSON.parse(options.body));return new Response('{"id":"synthetic-message"}',{status:200});}});
  for(const purpose of ['sign_in','delete_account'])for(const locale of ['en','de','fr','it','es'])await client.sendCode({email:'person@example.org',code:'12345678',purpose,mailId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',locale});
  assert.equal(new Set(bodies.map(body=>body.subject)).size,10);
  for(const body of bodies){assert.ok(body.text.includes('12345678'));assert.ok(body.text.includes('10'));assert.equal(Object.hasOwn(body,'html'),false);}
  for(const locale of ['__proto__','en,de','nl'])await assert.rejects(client.sendCode({email:'person@example.org',code:'12345678',purpose:'sign_in',mailId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',locale}),{code:'invalid_input'});
  assert.equal(bodies.length,10);
});

test('Stripe test client pins API version and sandbox account before resource access', async () => {
  const requests=[];
  const client=createStripeTestClient({apiKey:'rk_test_synthetic',accountId:'acct_justuptest',fetchImpl:async(url,options)=>{requests.push({url,options});return new Response(JSON.stringify(url.endsWith('/account')?{id:'acct_justuptest',object:'account'}:{id:'sub_test',object:'subscription',livemode:false}),{status:200});}});
  const result=await client.retrieveSubscription('sub_test');
  assert.equal(result.id,'sub_test');
  assert.deepEqual(requests.map(r=>r.url),['https://api.stripe.com/v1/account','https://api.stripe.com/v1/subscriptions/sub_test']);
  assert.equal(requests[1].options.headers['Stripe-Version'],'2026-10-28.endive');
  assert.throws(()=>createStripeTestClient({apiKey:'rk_live_forbidden',accountId:'acct_justuptest'}),{code:'provider_mode_mismatch'});
  const wrong=createStripeTestClient({apiKey:'rk_test_synthetic',accountId:'acct_justuptest',fetchImpl:async()=>new Response('{"id":"acct_other","object":"account"}',{status:200})});
  await assert.rejects(wrong.retrieveSubscription('sub_test'),{code:'provider_account_mismatch'});
});

test('only a rejected Stripe request counts as refused, never one whose outcome is unknown',async()=>{
  const outcome=async respond=>{
    const client=createStripeTestClient({apiKey:'sk_test_Synthetic',accountId:'acct_Sandbox',fetchImpl:async url=>url.endsWith('/account')?new Response('{"id":"acct_Sandbox","object":"account"}'):respond()});
    return client.createCheckout({mode:'subscription'},{idempotencyKey:'justup/synthetic-operation/checkout'}).then(()=>null,error=>[error.code,error.refused]);
  };
  for(const status of [400,402,403,404])assert.deepEqual(await outcome(()=>new Response('{"error":{}}',{status})),['provider_unavailable',true],String(status));
  for(const status of [409,500,503])assert.deepEqual(await outcome(()=>new Response('{"error":{}}',{status})),['provider_unavailable',false],String(status));
  assert.deepEqual(await outcome(()=>new Response('{}',{status:429})),['provider_rate_limit',false]);
  assert.deepEqual(await outcome(()=>{throw new Error('synthetic lost response');}),['provider_unavailable',false]);
});

test('lists are read page by page, bounded, and hold only what can still charge',async()=>{
  const urls=[];let total=25;
  const client=createStripeTestClient({apiKey:'rk_test_Synthetic',accountId:'acct_Sandbox',fetchImpl:async url=>{
    if(url.endsWith('/account'))return new Response('{"id":"acct_Sandbox","object":"account"}');
    urls.push(url);const after=/starting_after=\w+?(\d+)$/.exec(url),from=after?Number(after[1])+1:0;
    const data=Array.from({length:Math.min(10,total-from)},(_,index)=>({id:`${url.includes('sessions')?'cs_test_':'sub_'}${from+index}`,livemode:false,status:from+index===3?'incomplete_expired':'open',padding:'x'.repeat(5000)}));
    return new Response(JSON.stringify({object:'list',has_more:from+data.length<total,data}));
  }});
  const sessions=await client.listOpenCheckouts('cus_Owner');
  assert.equal(sessions.data.length,25);assert.equal(sessions.has_more,false);
  assert.deepEqual(urls,['','&starting_after=cs_test_9','&starting_after=cs_test_19'].map(tail=>`https://api.stripe.com/v1/checkout/sessions?customer=cus_Owner&status=open&limit=10${tail}`));
  assert.equal((await client.listLiveSubscriptions('cus_Owner')).data.length,24);
  total=1000;assert.equal((await client.listOpenCheckouts('cus_Owner')).has_more,true);
});

test('a renewal is stopped or taken back with one field, which at Stripe also clears an end date',async()=>{
  const bodies=[],subscription={id:'sub_Owner',object:'subscription',livemode:false,cancel_at_period_end:false,cancel_at:null};
  const client=createStripeTestClient({apiKey:'rk_test_Synthetic',accountId:'acct_Sandbox',fetchImpl:async(url,options)=>{
    if(url.endsWith('/account'))return new Response(JSON.stringify({id:'acct_Sandbox',object:'account'}));
    assert.equal(url,'https://api.stripe.com/v1/subscriptions/sub_Owner');assert.equal(options.method,'POST');bodies.push(options.body);
    return new Response(JSON.stringify({...subscription,cancel_at_period_end:options.body==='cancel_at_period_end=true'}));
  }}),options={idempotencyKey:'justup/synthetic-operation/renewal'};
  await client.setRenewal('sub_Owner',false,options);await client.setRenewal('sub_Owner',true,options);
  assert.deepEqual(bodies,['cancel_at_period_end=true','cancel_at_period_end=false']);
});

test('Stripe mutations preserve stable keys and fixed form fields while invoice evidence requests payments',async()=>{
  const requests=[],reference='b'.repeat(43),client=createStripeTestClient({apiKey:'rk_test_Synthetic',accountId:'acct_Sandbox',fetchImpl:async(url,options)=>{
    requests.push({url,options});let result;
    if(url.endsWith('/account'))result={id:'acct_Sandbox',object:'account'};
    else if(url.endsWith('/customers'))result={id:'cus_Owner',object:'customer',livemode:false,metadata:{justup_reference:reference}};
    else if(url.includes('/invoices/'))result={id:'in_Owner',object:'invoice',livemode:false};
    else if(url.endsWith('/subscriptions/sub_Owner'))result={id:'sub_Owner',object:'subscription',livemode:false,status:'canceled'};
    else if(url.includes('/subscriptions?'))result={object:'list',has_more:false,data:[]};
    else throw new Error('Unexpected synthetic destination');
    return new Response(JSON.stringify(result),{status:200});
  }});
  const key='justup/synthetic-operation/customer';
  await client.createCustomer(reference,{idempotencyKey:key});
  await client.createCustomer(reference,{idempotencyKey:key});
  const writes=requests.filter(value=>value.options.method==='POST');
  assert.equal(writes.length,2);assert.deepEqual(writes.map(value=>value.options.headers['Idempotency-Key']),[key,key]);
  assert.deepEqual([...new URLSearchParams(writes[0].options.body)],[[ 'metadata[justup_reference]',reference]]);
  await client.retrieveInvoice('in_Owner');assert.equal(requests.at(-1).url,'https://api.stripe.com/v1/invoices/in_Owner?expand%5B%5D=payments');
  await client.cancelSubscription('sub_Owner',{idempotencyKey:'justup/synthetic-operation/cancel'});
  assert.equal(requests.at(-1).options.method,'DELETE');assert.equal(requests.at(-1).options.body,'invoice_now=false&prorate=false');
  await client.listLiveSubscriptions('cus_Owner');assert.equal(requests.at(-1).url,'https://api.stripe.com/v1/subscriptions?customer=cus_Owner&limit=10');
  const before=requests.length;
  await assert.rejects(client.retrieveInvoice('in_../Other'),{code:'invalid_input'});assert.equal(requests.length,before);
  const controller=new AbortController();controller.abort();
  await assert.rejects(client.retrieveInvoice('in_Owner',{signal:controller.signal}));assert.equal(requests.length,before);
});

test('complete customer and live subscription lists follow every page and refuse a broken one',async()=>{
  const requests=[],pages={customers:[['cus_A','cus_B'],['cus_C']],subscriptions:[['sub_A'],['sub_B']],sessions:[['cs_test_A'],['cs_test_B']]};let stuck=false;
  const client=createStripeTestClient({apiKey:'rk_test_Synthetic',accountId:'acct_Sandbox',fetchImpl:async url=>{
    if(url.endsWith('/account'))return new Response('{"id":"acct_Sandbox","object":"account"}');
    requests.push(url.slice('https://api.stripe.com/v1/'.length));const kind=new URL(url).pathname.split('/').at(-1),page=url.includes('starting_after')&&!stuck?1:0;
    return new Response(JSON.stringify({object:'list',has_more:page===0,data:pages[kind][page].map(id=>({id,livemode:false,status:id==='sub_B'?'incomplete_expired':'active',padding:'x'.repeat(20_000)}))}));
  }});
  assert.deepEqual((await client.everyCustomer()).map(value=>value.id),['cus_A','cus_B','cus_C']);
  assert.deepEqual(requests,['customers?limit=100','customers?limit=100&starting_after=cus_B']);
  assert.deepEqual((await client.everyLiveSubscription()).map(value=>value.id),['sub_A']);
  assert.deepEqual((await client.everyOpenCheckout()).map(value=>value.id),['cs_test_A','cs_test_B']);
  assert.equal(requests.at(-1),'checkout/sessions?status=open&limit=100&starting_after=cs_test_A');
  assert.equal((await client.listLiveSubscriptions('cus_A')).data.length,1);
  stuck=true;await assert.rejects(client.everyCustomer(),{code:'provider_unavailable'});
});

test('active prices are looked up by lookup key with limit 2 and reject malformed keys or objects',async()=>{
  const requests=[];let listResponse={object:'list',has_more:false,data:[{id:'price_Found',object:'price',livemode:false,active:true}]};
  const client=createStripeTestClient({apiKey:'rk_test_Synthetic',accountId:'acct_Sandbox',fetchImpl:async url=>{
    if(url.endsWith('/account'))return new Response('{"id":"acct_Sandbox","object":"account"}');
    requests.push(url);return new Response(JSON.stringify(listResponse));
  }});
  assert.equal('retrievePrice' in client,false);
  const found=await client.lookupActivePrice('justup_plus_weekly_usd_300');
  assert.equal(found.data[0].id,'price_Found');
  assert.deepEqual(requests,['https://api.stripe.com/v1/prices?lookup_keys%5B%5D=justup_plus_weekly_usd_300&active=true&limit=2']);
  for(const bad of ['',null,'../other','key with space'])await assert.rejects(client.lookupActivePrice(bad),{code:'invalid_input'});
  listResponse={object:'list',has_more:false,data:[{id:'price_1',object:'price',livemode:true}]};
  await assert.rejects(client.lookupActivePrice('justup_plus_weekly_usd_300'),{code:'provider_mode_mismatch'});
  listResponse={object:'list',has_more:false,data:[{id:'prod_1',object:'product',livemode:false}]};
  await assert.rejects(client.lookupActivePrice('justup_plus_weekly_usd_300'),{code:'provider_unavailable'});
});
