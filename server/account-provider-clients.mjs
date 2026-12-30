// Bounded fixed-origin account provider protocols. Read before changing email
// delivery, Stripe mode isolation or raw-body webhook signature verification.
import { createHmac, timingSafeEqual } from 'node:crypto';
import site from '../deploy/frontend/site.json' with { type: 'json' };
import { stripeChargeId } from './stripe-billing-protocol.mjs';

export const STRIPE_API_VERSION='2026-10-28.endive';
// Sandbox keys may be full or restricted; live mode accepts only a restricted key.
const STRIPE_KEYS={test:/^[rs]k_test_[A-Za-z0-9_]{1,256}$/,live:/^rk_live_[A-Za-z0-9_]{1,256}$/};
export const stripeKeyFits=(mode,key)=>Object.hasOwn(STRIPE_KEYS,mode)&&typeof key==='string'&&STRIPE_KEYS[mode].test(key);
// The notices name the same address (web/policies/content.ts).
export const MAIL_FROM=`Justup <${site.mailSender}>`;
const MAX_RESPONSE=32_768, TIMEOUT_MS=5_000;
// How a list is read: one customer's in pages of 10, up to 200 entries; the whole Stripe account's to its end.
const CUSTOMER_LIST={size:10,pages:20,maxResponse:262_144}, WHOLE_LIST={size:100,pages:Infinity,maxResponse:1_048_576};
// Stripe leaves cancelled subscriptions out of its lists, but not those that expired unpaid.
const canCharge=subscription=>!['canceled','incomplete_expired'].includes(subscription.status);
const failure=(code='provider_unavailable',status=503)=>Object.assign(new Error('Account provider is unavailable.'),{code,status});
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const identifier=(value,prefix)=>typeof value==='string'&&new RegExp(`^${prefix}_[A-Za-z0-9]{1,128}$`).test(value);
const MAIL_ID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAIL_COPY={
  sign_in:{
    en:{subject:'Your Justup sign-in code',text:code=>`Your Justup sign-in code is ${code}. It expires in 10 minutes. If you did not request it, you can ignore this email.`},
    de:{subject:'Dein Anmeldecode für Justup',text:code=>`Dein Anmeldecode für Justup ist ${code}. Er ist 10 Minuten gültig. Wenn du ihn nicht angefordert hast, kannst du diese E-Mail ignorieren.`},
    fr:{subject:'Votre code de connexion Justup',text:code=>`Votre code de connexion Justup est ${code}. Il expire dans 10 minutes. Si vous ne l’avez pas demandé, vous pouvez ignorer cet e-mail.`},
    it:{subject:'Il tuo codice di accesso a Justup',text:code=>`Il tuo codice di accesso a Justup è ${code}. Scade tra 10 minuti. Se non lo hai richiesto, puoi ignorare questa email.`},
    es:{subject:'Tu código de acceso a Justup',text:code=>`Tu código de acceso a Justup es ${code}. Caduca en 10 minutos. Si no lo has solicitado, puedes ignorar este correo.`},
  },
  delete_account:{
    en:{subject:'Confirm that you want to delete your Justup account',text:code=>`Your code to delete your Justup account is ${code}. It expires in 10 minutes. If you did not request it, do not share it: your account stays as it is.`},
    de:{subject:'Bestätige die Löschung deines Justup-Kontos',text:code=>`Dein Code zum Löschen deines Justup-Kontos ist ${code}. Er ist 10 Minuten gültig. Wenn du ihn nicht angefordert hast, gib ihn nicht weiter: Dein Konto bleibt unverändert.`},
    fr:{subject:'Confirmez la suppression de votre compte Justup',text:code=>`Votre code pour supprimer votre compte Justup est ${code}. Il expire dans 10 minutes. Si vous ne l’avez pas demandé, ne le communiquez à personne : votre compte reste inchangé.`},
    it:{subject:'Conferma l’eliminazione del tuo account Justup',text:code=>`Il tuo codice per eliminare l’account Justup è ${code}. Scade tra 10 minuti. Se non lo hai richiesto, non condividerlo: il tuo account resta com’è.`},
    es:{subject:'Confirma la eliminación de tu cuenta de Justup',text:code=>`Tu código para eliminar tu cuenta de Justup es ${code}. Caduca en 10 minutos. Si no lo has solicitado, no lo compartas: tu cuenta sigue igual.`},
  },
  change_address:{
    en:{subject:'Confirm your new Justup email address',text:code=>`Your code to move a Justup account to this address is ${code}. It expires in 10 minutes. If you did not ask for this, do not give the code to anybody.`},
    de:{subject:'Bestätige deine neue E-Mail-Adresse für Justup',text:code=>`Dein Code, um ein Justup-Konto auf diese Adresse umzustellen, ist ${code}. Er ist 10 Minuten gültig. Wenn du das nicht angefordert hast, gib den Code an niemanden weiter.`},
    fr:{subject:'Confirmez votre nouvelle adresse e-mail Justup',text:code=>`Votre code pour transférer un compte Justup vers cette adresse est ${code}. Il expire dans 10 minutes. Si vous ne l’avez pas demandé, ne donnez ce code à personne.`},
    it:{subject:'Conferma il tuo nuovo indirizzo email per Justup',text:code=>`Il tuo codice per spostare un account Justup su questo indirizzo è ${code}. Scade tra 10 minuti. Se non lo hai richiesto, non dare il codice a nessuno.`},
    es:{subject:'Confirma tu nueva dirección de correo para Justup',text:code=>`Tu código para mover una cuenta de Justup a esta dirección es ${code}. Caduca en 10 minutos. Si no lo has solicitado, no le des el código a nadie.`},
  },
};

// The one spelling of an address used for accounts, codes and limits.
export function normalizedEmail(value) {
  if(typeof value!=='string'||value.length>254||value!==value.trim()||!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(value))throw failure('invalid_input',400);
  const [local,domain]=value.split('@');
  if(local.startsWith('.')||local.endsWith('.')||local.includes('..')||domain.split('.').some(label=>label.length>63||label.startsWith('-')||label.endsWith('-')||!label))throw failure('invalid_input',400);
  // Do not collapse plus addressing, dots, aliases or provider-specific domains.
  return `${local.toLowerCase()}@${domain.toLowerCase()}`;
}
// Providers whose addresses have more than one spelling for one mailbox, besides what follows `+`.
// Proton: canonicalizeEmailByGuess in https://github.com/ProtonMail/WebClients/blob/main/packages/shared/lib/helpers/email.ts
// and its domains in https://proton.me/support/addresses-and-aliases. Gmail: https://support.google.com/mail/answer/7436150.
const MAILBOX_RULES=[
  {domains:['gmail.com','googlemail.com'],ignored:/\./g},
  {domains:['proton.me','protonmail.com','protonmail.ch','pm.me'],ignored:/[._-]/g},
  // One account has its name at each of the domains.
  {domains:['icloud.com','me.com','mac.com']},
  {domains:['yandex.ru','ya.ru','yandex.com','yandex.by','yandex.kz','yandex.ua','yandex.com.tr']},
];
// Anything at <name>.fastmail.com reaches <name>@fastmail.com
// (https://www.fastmail.help/hc/en-us/articles/360060591053). Its other domains and customers' own are not known here.
const SUBDOMAIN_MAILBOX=/^([^.]+)\.(fastmail\.(?:com|fm))$/;
// The mailbox that receives mail for an address. For counting code mails, free weeks and daily AI spend only: it never finds an account,
// and two addresses with one mailbox stay two accounts.
export function mailboxOf(email) {
  let [local,domain]=normalizedEmail(email).split('@');
  local=local.replace(/^([^+]+)\+.*$/,'$1');
  const subdomain=SUBDOMAIN_MAILBOX.exec(domain);if(subdomain)[,local,domain]=subdomain;
  const rule=MAILBOX_RULES.find(({domains})=>domains.includes(domain));
  if(rule){if(rule.ignored)local=local.replace(rule.ignored,'')||local;domain=rule.domains[0];}
  return `${local}@${domain}`;
}
async function boundedText(response,maxResponse) {
  const chunks=[];let bytes=0;
  for await(const chunk of response.body){bytes+=chunk.byteLength;if(bytes>maxResponse)throw failure();chunks.push(Buffer.from(chunk));}
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
}
async function requestJson(fetchImpl,url,options,{signal,maxResponse=MAX_RESPONSE}={}) {
  const controller=new AbortController(),abort=()=>controller.abort();
  const timer=setTimeout(abort,TIMEOUT_MS);timer.unref?.();
  signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  try {
    if(controller.signal.aborted)throw failure();
    const response=await fetchImpl(url,{...options,redirect:'error',signal:controller.signal});
    if(controller.signal.aborted)throw failure();
    if(response?.status===429){
      // Resend uses 429 both for its request rate and for a used-up quota.
      const quota=/"(daily|monthly)_quota_exceeded"/.exec(await boundedText(response,MAX_RESPONSE).catch(()=>''))?.[1];
      if(quota)throw Object.assign(failure('provider_quota'),{refused:false,period:quota==='daily'?'day':'month'});
      const seconds=Number(response.headers.get('retry-after')??1);
      throw Object.assign(failure('provider_rate_limit'),{refused:false,retryAfterMs:Number.isFinite(seconds)?Math.min(60,Math.max(1,seconds))*1000:1000});
    }
    // `refused`: the provider rejected the request itself, so nothing was created. Conflicts, rate limits,
    // timeouts and server errors leave the outcome unknown.
    if(!response?.ok||!response.body)throw Object.assign(failure(),{refused:response?.status>=400&&response.status<500&&![408,409].includes(response.status)});
    const length=response.headers.get('content-length');
    if(length!==null&&(!/^\d+$/.test(length)||Number(length)>maxResponse))throw failure();
    const result=JSON.parse(await boundedText(response,maxResponse));
    if(!plain(result))throw failure();
    return result;
  } catch(error) {throw ['provider_rate_limit','provider_quota'].includes(error?.code)?error:Object.assign(failure(),{refused:error?.refused===true});}
  finally {clearTimeout(timer);controller.abort();signal?.removeEventListener('abort',abort);}
}
export function createResendClient({apiKey,fetchImpl=fetch}={}) {
  if(typeof apiKey!=='string'||apiKey.length<8||apiKey.length>512||/[\x00-\x20\x7f]/.test(apiKey)||typeof fetchImpl!=='function')throw failure();
  return {
    async sendCode({email,code,purpose,mailId,locale,signal}={}) {
      email=normalizedEmail(email);
      if(typeof code!=='string'||!/^\d{8}$/.test(code)||!MAIL_ID.test(mailId??'')||!Object.hasOwn(MAIL_COPY,purpose)||!Object.hasOwn(MAIL_COPY[purpose],locale))throw failure('invalid_input',400);
      const copy=MAIL_COPY[purpose][locale];
      const value=await requestJson(fetchImpl,'https://api.resend.com/emails',{
        method:'POST',headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json','Idempotency-Key':`justup-code/${mailId}`},
        body:JSON.stringify({from:MAIL_FROM,to:[email],subject:copy.subject,text:copy.text(code)}),
      },{signal});
      if(typeof value.id!=='string'||!value.id||value.id.length>128)throw failure();
      return {sent:true}; // Provider message IDs are unnecessary local identity data.
    },
    // A mail that is not a code. The caller owns the text and keeps it the same for a repeated ID.
    async sendNotice({email,subject,text,mailId,signal}={}) {
      email=normalizedEmail(email);
      if(![subject,text].every(value=>typeof value==='string'&&value.length>0&&value.length<=4000)||/[\r\n]/.test(subject)||!MAIL_ID.test(mailId??''))throw failure('invalid_input',400);
      const value=await requestJson(fetchImpl,'https://api.resend.com/emails',{
        method:'POST',headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json','Idempotency-Key':`justup-notice/${mailId}`},
        body:JSON.stringify({from:MAIL_FROM,to:[email],subject,text}),
      },{signal});
      if(typeof value.id!=='string'||!value.id||value.id.length>128)throw failure();
      return {sent:true};
    },
  };
}

// Reads a Stripe-Signature header: well-formed and at most five minutes old. This needs no body, so it can refuse one unread.
export function readStripeSignature(signature,now=Date.now) {
  if(typeof signature!=='string'||signature.length>2048)throw failure('invalid_provider_signature',400);
  let timestamp=null;const signatures=[];
  for(const part of signature.split(',')){
    const entry=part.trim().split('=');if(entry.length!==2)throw failure('invalid_provider_signature',400);
    const [scheme,value]=entry;
    if(scheme==='t'){if(timestamp!==null||!/^\d{1,12}$/.test(value))throw failure('invalid_provider_signature',400);timestamp=value;}
    if(scheme==='v1'){if(!/^[a-f0-9]{64}$/.test(value)||signatures.length>=10)throw failure('invalid_provider_signature',400);signatures.push(value);}
  }
  const at=now();
  if(timestamp===null||!signatures.length||!Number.isSafeInteger(at)||Math.abs(at-Number(timestamp)*1000)>300_000)throw failure('invalid_provider_signature',400);
  return {timestamp,signatures};
}
export function verifyStripeWebhook({body,signature,secret,mode,now=Date.now}={}) {
  if(!['test','live'].includes(mode))throw failure('provider_mode_mismatch',400);
  if(!Buffer.isBuffer(body)||body.length===0||body.length>262_144
      ||typeof secret!=='string'||secret.length<16||secret.length>512||typeof now!=='function')throw failure('invalid_provider_signature',400);
  const {timestamp,signatures}=readStripeSignature(signature,now);
  const expected=createHmac('sha256',secret).update(`${timestamp}.`).update(body).digest();
  let valid=false;for(const value of signatures)valid=timingSafeEqual(expected,Buffer.from(value,'hex'))||valid;
  if(!valid)throw failure('invalid_provider_signature',400);
  let event;try{event=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));}catch{throw failure('invalid_provider_signature',400);}
  if(!plain(event))throw failure('invalid_provider_signature',400);
  if(event.livemode!==(mode==='live'))throw failure('provider_mode_mismatch',400);
  return event;
}

export function createStripeClient({mode,apiKey,accountId,fetchImpl=fetch}={}) {
  if(!stripeKeyFits(mode,apiKey))throw failure('provider_mode_mismatch',503);
  if(!identifier(accountId,'acct')||typeof fetchImpl!=='function')throw failure();
  const live=mode==='live',checkoutPrefix=live?'cs_live':'cs_test';
  const headers={Authorization:`Bearer ${apiKey}`,'Stripe-Version':STRIPE_API_VERSION};
  async function request(path,{method='GET',fields,idempotencyKey,signal,maxResponse,maxEntries=32}={}){
    const account=await requestJson(fetchImpl,'https://api.stripe.com/v1/account',{method:'GET',headers},{signal});
    if(account.object!=='account'||account.id!==accountId)throw failure('provider_account_mismatch');
    const supplied={...headers};let body;
    if(method!=='GET'){
      if(typeof idempotencyKey!=='string'||!/^[A-Za-z0-9_.:/-]{16,200}$/.test(idempotencyKey))throw failure('invalid_input',400);
      supplied['Idempotency-Key']=idempotencyKey;supplied['Content-Type']='application/x-www-form-urlencoded';
      body=new URLSearchParams(fields??{}).toString();
    }
    const result=await requestJson(fetchImpl,`https://api.stripe.com/v1/${path}`,{method,headers:supplied,...(body===undefined?{}:{body})},{signal,maxResponse});
    if(result.object==='list'){
      if(!Array.isArray(result.data)||result.data.length>maxEntries||typeof result.has_more!=='boolean'||result.data.some(value=>value?.livemode!==live))throw failure('provider_mode_mismatch');
    }else if(result.livemode!==live)throw failure('provider_mode_mismatch');
    return result;
  }
  // `has_more` stays true when the bound was reached, so a caller never takes a partial list for a complete one.
  async function listAll(path,{size,pages,maxResponse},options){
    const data=[];
    for(let page=0;page<pages;page++){
      const last=data.at(-1)?.id,value=await request(`${path}${path.includes('?')?'&':'?'}limit=${size}${last?`&starting_after=${last}`:''}`,{...options,maxResponse,maxEntries:size});
      if(value.object!=='list'||value.has_more&&(!value.data.length||value.data.at(-1).id===last)||value.data.some(item=>typeof item.id!=='string'||!/^[A-Za-z0-9_]{1,140}$/.test(item.id)))throw failure();
      data.push(...value.data);if(!value.has_more)return {object:'list',has_more:false,data};
    }
    return {object:'list',has_more:true,data};
  }
  const optionsFor=(options,fields)=>({...options,fields});
  const owned=(result,object,id)=>{if(result.object!==object||result.id!==id)throw failure();return result;};
  const requireId=(id,prefix)=>{if(!identifier(id,prefix))throw failure('invalid_input',400);return id;};
  return {
    async retrieveSubscription(id,options){requireId(id,'sub');return owned(await request(`subscriptions/${id}`,options),'subscription',id);},
    async retrieveInvoice(id,options){requireId(id,'in');return owned(await request(`invoices/${id}?expand%5B%5D=payments`,options),'invoice',id);},
    async lookupActivePrice(lookupKey,options){
      if(typeof lookupKey!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(lookupKey))throw failure('invalid_input',400);
      const result=await request(`prices?lookup_keys%5B%5D=${encodeURIComponent(lookupKey)}&active=true&limit=2`,{...options,maxEntries:2});
      if(result.object!=='list'||result.data.some(item=>!plain(item)||item.object!=='price'||!identifier(item.id,'price')))throw failure();
      return result;
    },
    async retrieveCustomer(id,options){requireId(id,'cus');return owned(await request(`customers/${id}`,options),'customer',id);},
    async retrievePaymentIntent(id,options){requireId(id,'pi');return owned(await request(`payment_intents/${id}`,options),'payment_intent',id);},
    async retrieveCharge(id,options){if(!stripeChargeId(id))throw failure('invalid_input',400);return owned(await request(`charges/${id}`,options),'charge',id);},
    async retrieveCheckout(id,options){requireId(id,checkoutPrefix);return owned(await request(`checkout/sessions/${id}`,options),'checkout.session',id);},
    async retrievePortalConfiguration(id,options){requireId(id,'bpc');return owned(await request(`billing_portal/configurations/${id}`,options),'billing_portal.configuration',id);},
    async createCustomer(billingReference,options){
      if(typeof billingReference!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(billingReference))throw failure('invalid_input',400);
      const result=await request('customers',{...optionsFor(options,{'metadata[justup_reference]':billingReference}),method:'POST'});
      if(result.object!=='customer'||!identifier(result.id,'cus')||result.metadata?.justup_reference!==billingReference)throw failure();return result;
    },
    async createCheckout(fields,options){const result=await request('checkout/sessions',{...optionsFor(options,fields),method:'POST'});if(result.object!=='checkout.session'||!identifier(result.id,checkoutPrefix))throw failure();return result;},
    async createPortal(fields,options){const result=await request('billing_portal/sessions',{...optionsFor(options,fields),method:'POST'});if(result.object!=='billing_portal.session'||!identifier(result.id,'bps'))throw failure();return result;},
    async expireCheckout(id,options){requireId(id,checkoutPrefix);return owned(await request(`checkout/sessions/${id}/expire`,{...options,method:'POST'}),'checkout.session',id);},
    async cancelSubscription(id,options){requireId(id,'sub');return owned(await request(`subscriptions/${id}`,{...options,method:'DELETE',fields:{invoice_now:'false',prorate:'false'}}),'subscription',id);},
    /** Makes sure that an unpaid invoice of an ended subscription is never collected. Stripe would still take a payment
        on the page of an open one, and leaves a draft in place, which it does not let anyone delete. */
    async stopInvoice({id,status},options){requireId(id,'in');
      if(status==='open')owned(await request(`invoices/${id}/void`,{...options,method:'POST'}),'invoice',id);
      if(status==='draft')owned(await request(`invoices/${id}`,{...optionsFor(options,{auto_advance:'false'}),method:'POST'}),'invoice',id);},
    /** What could still be collected for a subscription: open invoices, and drafts Stripe would finalise by itself. */
    async listUnpaidInvoices(subscriptionId,options){requireId(subscriptionId,'sub');
      const lists=[];for(const status of ['open','draft'])lists.push(await listAll(`invoices?subscription=${subscriptionId}&status=${status}`,CUSTOMER_LIST,options));
      return {object:'list',has_more:lists.some(value=>value.has_more),data:lists.flatMap(value=>value.data).filter(invoice=>invoice.status==='open'||invoice.auto_advance!==false)};},
    /** Lets the paid period run out without another charge, or (`renews`) takes that back, also an end that was set as a date. */
    async setRenewal(id,renews,options){requireId(id,'sub');const result=owned(await request(`subscriptions/${id}`,{...optionsFor(options,{cancel_at_period_end:String(!renews)}),method:'POST'}),'subscription',id);
      if(result.cancel_at_period_end!==!renews)throw failure();return result;},
    /** Lets only cards pay the invoices of a subscription from now on. */
    async setCardsOnly(id,options){requireId(id,'sub');const result=owned(await request(`subscriptions/${id}`,{...optionsFor(options,{'payment_settings[payment_method_types][0]':'card'}),method:'POST'}),'subscription',id);
      if(result.payment_settings?.payment_method_types?.join()!=='card')throw failure();return result;},
    /** One customer's subscriptions that can still charge. */
    async listLiveSubscriptions(customerId,options){requireId(customerId,'cus');const value=await listAll(`subscriptions?customer=${customerId}`,CUSTOMER_LIST,options);return {...value,data:value.data.filter(canCharge)};},
    /** One customer's checkout sessions that can still be paid. */
    async listOpenCheckouts(customerId,options){requireId(customerId,'cus');return listAll(`checkout/sessions?customer=${customerId}&status=open`,CUSTOMER_LIST,options);},
    /** The same for the whole Stripe account, however long the list is. */
    async everyCustomer(options){return (await listAll('customers',WHOLE_LIST,options)).data;},
    async everyLiveSubscription(options){return (await listAll('subscriptions',WHOLE_LIST,options)).data.filter(canCharge);},
    async everyOpenCheckout(options){return (await listAll('checkout/sessions?status=open',WHOLE_LIST,options)).data;},
  };
}
