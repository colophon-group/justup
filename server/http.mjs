// Same-origin application HTTP boundary. All mutation, cookie, policy and private route
// checks are centralized here before feature service code receives a request.
import { errorFacts } from './error-facts.mjs';
import { SCHEMA_VERSION } from './schema.mjs';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { POLICY_LOCALES,policyState,policyScopes,requestLocale,validatePolicyConfig } from './policies.mjs';
import { problem, boundedJson, storageOk, sweepOk } from './store.mjs';
import { sessionHash } from './auth.mjs';
import { normalizedEmail } from './account-provider-clients.mjs';
import { clientSite, createTrustedIngress } from './ingress.mjs';
import { PERSON_CHECK_HEADER } from './person-check.mjs';
import { createRateLimiter } from './rate-limit.mjs';
import { TASK_ERROR_MESSAGES, QUEUE_BUSY_MESSAGES } from './tasks.mjs';

const DISABLED = { sse: false };
// Bodies read at once: for one account, visitor or site, and for all webhook requests together.
const READER_BODIES = 32, WEBHOOK_BODIES = 16, WEBHOOK_BODY_MS = 5000, WEBHOOK_BODY_BYTES = 262_144;
const GUEST_ACCESS = { kind: 'guest', fullAccess: false, legacy: false, billingEnabled: false, until: null };
const SAFE_ERRORS = new Map([
  ['invalid_input', 'Invalid request.'], ['unauthenticated', 'Sign in to continue.'],
  ['policy_unavailable', 'This is unavailable right now. Try again later.'],
  ['deletion_unavailable', 'Deletion is temporarily unavailable.'],
  ['forbidden', 'This request is not allowed.'], ['invalid_json', 'Send a bounded JSON object.'],
  ['access_denied','Your access does not include priority for companies.'],
  ['plus_not_on_sale','Plus is not on sale. Nothing was charged.'],
  ['email_invalid','Check the email address.'],
  ['codes_paused','We can’t send more codes right now.'],
  ['person_check_required','We couldn’t confirm that you’re a person. Try again.'],
  ['person_check_unavailable','The check that you’re a person isn’t working right now. Try again in a few minutes or use another browser.'],
  ['code_invalid','That code didn’t work. Check it and try again.'],
  ['code_expired','That code has expired. Send a new one to continue.'],
  ['address_in_use','There is already an account with this address. Choose another, or delete that account first.'],
  ['address_unchanged','This is already your address.'],
  ['address_change_pending','Your address was changed recently. Wait until the 14-day undo period ends before changing it again.'],
  ['address_changed','The address of this account was changed.'],
  ['address_change_expired','This address change can no longer be undone.'],
  ['account_closed','This account is closed and will be deleted when the 14-day period ends.'],
  ['billing_unavailable','Payments are temporarily unavailable. Please try again later.'],
  ['billing_pending','Your last request is still being processed. Please try again in a moment.'],
  ['billing_conflict','Your plan has changed. Reload the page and try again.'],
  ['terms_acceptance_required','Accept the current Terms to continue.'],
  ['billing_payment_due','Your last payment failed. Update your payment method to get full access back.'],
  ['billing_subscription_ended','Your subscription has ended. Choose a plan to continue.'],
  ['billing_termination_pending','Your account is being deleted. This finishes by itself as soon as it is certain that you will not be charged again.'],
  ['billing_termination_unavailable','Your subscription could not be stopped yet. Your account has not been deleted.'],
  ['billing_operator_reconciliation_required','We need to check your subscription first. Your account has not been deleted.'],
  ['billing_evidence_invalid','Your payment could not be confirmed yet. Please try again later.'],
  ['billing_configuration_mismatch','Payments are temporarily unavailable. Please try again later.'],
  ['invalid_provider_signature','Invalid provider notification.'],
  ['provider_mode_mismatch','Invalid provider notification.'],
  ['not_found', 'Not found.'], ['rate_limit', 'Too many requests. Try again later.'],
  ['task_limit', TASK_ERROR_MESSAGES.task_limit], ['search_limit', TASK_ERROR_MESSAGES.search_limit],
  ...Object.entries(QUEUE_BUSY_MESSAGES),
  ['model_budget_exhausted', TASK_ERROR_MESSAGES.model_budget_exhausted], ['model_budget_exhausted_month', TASK_ERROR_MESSAGES.model_budget_exhausted_month], ['idempotency_conflict', 'This request key was already used.'],
  ['free_searches_used', TASK_ERROR_MESSAGES.free_searches_used], ['free_searches_used_month', TASK_ERROR_MESSAGES.free_searches_used_month],
  ['visitor_searches_used', TASK_ERROR_MESSAGES.visitor_searches_used], ['visitor_searches_used_month', TASK_ERROR_MESSAGES.visitor_searches_used_month],
  ['stale_cursor', 'This list changed. Reload it and try again.'], ['invalid_cursor', 'Invalid cursor.'],
  ['invalid_limit', 'Invalid page size.'], ['invalid_query', 'Invalid query.'],
  ['dependency_unavailable', 'This feature is temporarily unavailable.'],
  ['revision_conflict', 'This search changed. Reload it and try again.'],
  ['preview_conflict', 'This company match changed. Reload it and try again.'],
]);
export {policyState} from './policies.mjs';
function decodePath(value) { try { return decodeURIComponent(value); } catch { throw problem('invalid_input'); } }
function cookies(header) {
  const result = {};
  if (typeof header !== 'string' || header.length > 8192) return result;
  for (const entry of header.split(';')) {
    const [name, value, ...rest] = entry.trim().split('=');
    if (!rest.length && /^[A-Za-z0-9_-]{43}$/.test(value ?? '') && !(name in result)) result[name] = value;
  }
  return result;
}
// Holds one body in a buffer of the largest size. Kept as they arrive, one-byte pieces would each cost far more
// memory than their byte.
function createBodyBuffer(maxBytes) {
  const buffer = Buffer.allocUnsafe(maxBytes); let size = 0;
  return {
    add(chunk) {
      if (size + chunk.length > maxBytes) throw problem('invalid_json');
      chunk.copy(buffer, size); size += chunk.length;
    },
    bytes: () => buffer.subarray(0, size),
  };
}
async function readBody(req, maxBytes) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) throw problem('invalid_json');
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) throw problem('invalid_json');
  const received = createBodyBuffer(maxBytes);
  for await (const chunk of req) received.add(chunk);
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(received.bytes())); } catch { throw problem('invalid_json'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('invalid_json');
  return body;
}
// Reads webhook bodies, a bounded number at once. When all places are taken, the site that holds the most, the new
// request counted, gives up the body it began first. Slow bodies from one site therefore never end another site's.
function createWebhookReader(maxMs) {
  const unfinished=new Set();
  return async function read(req,site){
    if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']??'')
        ||Number(req.headers['content-length']??0)>WEBHOOK_BODY_BYTES)throw problem('invalid_json');
    const place={site,received:createBodyBuffer(WEBHOOK_BODY_BYTES)};let timer;
    const ended=new Promise((_,reject)=>{place.end=reject;timer=setTimeout(()=>reject(problem('invalid_json')),maxMs);});
    unfinished.add(place);
    if(unfinished.size>WEBHOOK_BODIES){
      const held=new Map();for(const {site} of unfinished)held.set(site,(held.get(site)??0)+1);
      const most=Math.max(...held.values()),given=[...unfinished].find(({site})=>held.get(site)===most);
      unfinished.delete(given);given.end(Object.assign(problem('billing_unavailable',503),{retryAfter:5}));
    }
    async function readAll(){
      for await(const chunk of req)place.received?.add(chunk);
      return place.received?.bytes();
    }
    const reading=readAll();reading.catch(()=>{ /* A body that was given up ends with its connection. */ });
    try{return await Promise.race([reading,ended]);}finally{clearTimeout(timer);unfinished.delete(place);place.received=null;}
  };
}
// Limits how many bodies are read at once for one key, so that whoever sends slowly takes only their own places.
function createBodyPlaces() {
  const places=new Map();
  return async function read(key,most,refusal,work){
    const taken=places.get(key)??0;if(taken>=most)throw refusal();
    places.set(key,taken+1);
    try{return await work();}finally{const left=places.get(key)-1;if(left)places.set(key,left);else places.delete(key);}
  };
}
// The fixed words of the API's paths. Anything else in a path is written as ':id' to the log.
const PATH_WORDS = new Set(['account', 'address', 'address-code', 'address-undo', 'billing', 'checkout', 'manage', 'reconcile', 'cancel-renewal', 'resume-renewal', 'operations', 'companies', 'priority', 'deletion-code', 'confirm',
  'auth', 'code', 'stripe', 'webhook', 'positions', 'report', 'company-requests', 'accept', 'follows', 'health', 'version', 'hiring-wire', 'editions', 'jobs',
  'preferences', 'search-options', 'searches', 'results', 'shown', 'options', 'session', 'logout', 'logout-others', 'tasks', 'viewed', 'visitor', 'workspace', 'events', 'recovered-drafts']);
const routePattern = (method, path) => `${method} /${path.split('/').slice(1, 7).map((part) => PATH_WORDS.has(part) ? part : ':id').join('/')}`;

export function createHandler({ auth, feed, tasks, db, services = [], config = {}, policyConfig=config, now = Date.now, logger = () => {} }) {
  const ingressNetwork = createTrustedIngress(config);
  validatePolicyConfig(policyConfig);
  const origin = URL.parse(config.allowedOrigin ?? '');
  if (!origin) throw new TypeError('Set one allowed HTTPS browser origin.');
  const insecure = config.allowInsecureLocalhost === true && origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.origin !== config.allowedOrigin || (!insecure && origin.protocol !== 'https:')) throw new TypeError('Set one allowed HTTPS browser origin.');
  const cookieName = insecure ? 'justup_session' : '__Host-justup_session';
  const visitorCookie = insecure ? 'justup_visitor' : '__Host-justup_visitor';
  const visitorService=services.find(service=>typeof service.visitorRoute==='function');
  const liveResults=services.find(service=>typeof service.openStream==='function');
  const signInCodes=services.find(service=>service.signInCodes===true);
  const personCheck=services.find(service=>service.personCheck===true);
  const billing=services.find(service=>service.stripeBilling===true);
  const codeCookie = insecure ? 'justup_code' : '__Host-justup_code';
  const knownCookie = insecure ? 'justup_known' : '__Host-justup_known';
  const csrfCookie = insecure ? 'justup_csrf' : '__Host-justup_csrf';
  const secret = config.csrfSecret ?? randomBytes(32);
  if (Buffer.byteLength(secret) < 32) throw new TypeError('CSRF secret must contain at least 32 bytes.');
  const maxBodyBytes = config.maxBodyBytes ?? 16_384;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 65_536) throw new TypeError('Invalid body limit.');
  const policies = (locale='en') => policyState(policyConfig,locale);
  // `browser` holds the values of this browser's code and known-browser cookies, and what the Worker says of its person check.
  function authentication(locale, browser = {}, accountId = null, currentEmail = null) {
    const reason = !policies(locale).reviewed ? 'policy_unavailable'
      : typeof auth.cleanup !== 'function' || config.authMaintenanceReady?.() === false ? 'dependency_unavailable' : null;
    const known = personCheck?.known.remembered(browser.known) === true, resumesAt = reason == null ? signInCodes?.resumesAt({ known }) ?? null : null;
    const check = personCheck?.page(browser.check ?? null, browser.known) ?? null, checkable = check !== null || known;
    return { loginEnabled: reason == null, codesEnabled: reason == null && checkable && signInCodes?.available({ known }) === true, codesResumeAt: resumesAt === null ? null : new Date(resumesAt).toISOString(),
      method: 'email_code', reason, personCheck: check, pendingCode: signInCodes?.pending({ token: browser.code, accountId, currentEmail }) ?? null };
  }
  const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
  const digest = (value) => createHmac('sha256', secret).update(value).digest('base64url');
  const visitorHint = seed => digest(`visitor-owner:${seed}`);
  const csrf = (token, guestToken) => digest(token ? `session:${token}` : `guest:${guestToken}`);
  const cookie = (name, value, expiresAt) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${insecure ? '' : '; Secure'}; Max-Age=${Math.max(0, Math.floor((expiresAt - now()) / 1000))}`;
  const readPlaced = createBodyPlaces(), readWebhook = createWebhookReader(config.webhookBodyMs ?? WEBHOOK_BODY_MS);
  // Makes this browser known for the account: `cookies` for the reply. An account that is being deleted leaves no trace.
  function rememberBrowser({ account, createdAt }) {
    const known = billing?.deletionConfirmed(account.id) ? null : personCheck?.known.issue(account.email, createdAt) ?? null;
    return { token: known?.token, cookies: known ? [cookie(knownCookie, known.token, known.expiresAt)] : [] };
  }
  const limit = createRateLimiter({ ceilings: config.rateLimits, keyOf: digest, now });
  function capabilities(locale) {
    const result = { search: false, aiMatching: false, companyRequests: false, hiringWire: false };
    for (const service of services) Object.assign(result, typeof service.capabilities === 'function' ? service.capabilities() : service.capabilities);
    return { follows:false,preferences:false,viewed:false,hiddenMatchCounts:false,visitorSearch:false,...result, ...DISABLED,
      search:authentication(locale).loginEnabled&&result.search===true,aiMatching:authentication(locale).loginEnabled&&result.aiMatching===true,companyRequests:authentication(locale).loginEnabled&&result.companyRequests===true,
      billing:authentication(locale).loginEnabled&&result.billing===true,
      sse:authentication(locale).loginEnabled&&result.sse===true,
      visitorSearch:policies(locale).reviewed&&result.visitorSearch===true };
  }
  function sessionBody(viewer, token, guestToken, visitor=null,locale='en',browser={}) {
    const features=capabilities(locale);
    return { serverTime: new Date(now()).toISOString(), user: viewer?.account ?? null, expiresAt: viewer ? new Date(viewer.expiresAt).toISOString() : null,
      addressChange: viewer?.addressChange ?? null,
      access: viewer?{...viewer.access,billingEnabled:features.billing===true}:GUEST_ACCESS, visitor:visitorService?.publicVisitor(visitor)??null, csrfToken: csrf(token, guestToken), capabilities: features, plusOnSale: config.plusOnSale===true,
      policies:policies(locale), authentication: authentication(locale,browser,viewer?.account.id??null,viewer?.account.email??null) };
  }
  // When this process started, and when each program that watches the site last asked it for its health.
  const watchers = { since: new Date(now()).toISOString(), outside: null, host: null };
  return async function handler(req, res) {
    const requestId = randomUUID(), started = now(); let category = 'unknown', route = null, failure = null;
    res.setHeader('X-Request-ID', requestId);
    // An open page compares it with its own commit when something fails.
    if (config.sourceCommit) res.setHeader('X-Justup-Release', config.sourceCommit);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex');
    const finish = (status, body) => {
      const serialized = boundedJson(body, 1_048_576);
      // An answer before the end of the body ends the connection too. Otherwise a slow sender would keep it open.
      if (!req.complete && (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0)) res.setHeader('Connection', 'close');
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(serialized);
    };
    try {
      // The key under which everything of one client site is counted; no address leaves this function.
      // Task admission, company host counts and live-result places compare sites only for equality.
      const network = ingressNetwork(req), site = clientSite(network), networkKey = digest(`network:${site}`);
      const url = new URL(req.url, origin.origin);
      if (!url.pathname.startsWith('/api/v1/')) throw problem('not_found', 404);
      const path = url.pathname.slice('/api/v1'.length), method = req.method;
      if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) throw problem('not_found', 404);
      route = routePattern(method, path);
      if(path==='/billing/stripe/webhook'){
        // Without configured billing there is no such address. Closed sales leave it open: subscriptions still run.
        if(!billing?.receivesWebhooks)throw problem('not_found',404);
        // A request without a well-formed signature header is refused unread and counted for its site. With one it is
        // never counted and never refused for its address: Stripe sends other accounts' events, signed with their
        // secrets, from the same addresses as ours, and only the body tells them apart.
        category='webhook';
        const refuse=error=>{limit(networkKey,category);throw error;},signature=req.headers['stripe-signature'];
        if(method!=='POST'||[...url.searchParams].length)refuse(problem('not_found',404));
        if(req.headers.origin!==undefined||req.headersDistinct?.['stripe-signature']?.length!==1)refuse(problem('invalid_provider_signature',400));
        try{billing.checkWebhook(signature);}catch(error){refuse(error);}
        const result=await billing.handleWebhook({body:await readWebhook(req,site),signature});
        return finish(result.status,result.body);
      }
      const explicitLocale=req.headers['x-justup-locale'];
      if(explicitLocale!==undefined&&(!POLICY_LOCALES.includes(explicitLocale)||(req.headersDistinct?.['x-justup-locale']?.length??1)!==1))throw problem('invalid_input');
      const parsedCookies = cookies(req.headers.cookie);
      const browser = { code: parsedCookies[codeCookie], known: parsedCookies[knownCookie], check: personCheck?.read(req.headers[PERSON_CHECK_HEADER]) ?? null };
      const token = parsedCookies[cookieName] ?? null, viewer = token ? auth.session(token) : null;
      const sessionToken = viewer ? token : null;
      const productRecords=services.find(s=>typeof s.observe==='function'&&typeof s.onModelMetric==='function');
      const readingPreferences=services.find(s=>typeof s.preferences==='function');
      const interfaceLocale=requestLocale({explicitLocale,cookie:req.headers.cookie,acceptLanguage:req.headers['accept-language'],savedLocale:viewer?readingPreferences?.preferences(viewer.account.id).interfaceLocale??null:undefined});
      let guestToken = parsedCookies[csrfCookie] ?? randomBytes(32).toString('base64url');
      const visitorToken=parsedCookies[visitorCookie]??null,visitorSession=viewer?null:visitorService?.liveSession(visitorToken)??null,visitorId=visitorSession?.visitor.id??null;
      const visitorRoute=Boolean(visitorService)&&/^\/visitor\/(?:searches(?:\/[^/]+(?:\/(?:confirm|results(?:\/shown)?|options))?)?|search-options|tasks\/[^/]+|workspace(?:\/recovered-drafts\/[^/]+)?|viewed|session)$/.test(path);
      const authRoute = method === 'POST' && ['/auth/code', '/auth/session', '/auth/address-undo'].includes(path);
      const mutation = method !== 'GET';
      // Asking which shown rows still match changes nothing. It is a POST only because its list is too long for an address.
      const shownRows = method === 'POST' && /^(?:\/visitor)?\/searches\/[^/]+\/results\/shown$/.test(path);
      category = authRoute ? 'auth' : mutation && !shownRows ? 'mutation' : path === '/health' || path === '/version' ? 'health' : 'read';
      // A live stream computes a page when it opens. Without a reader there is nothing to compute, only a refusal.
      const resultPage = method === 'GET' && (viewer || visitorId) && /^(?:\/visitor)?\/(?:searches\/[^/]+\/results|workspace\/events)$/.test(path);
      if (category !== 'health') limit.request(resultPage ? 'results' : category === 'read' ? 'read' : 'mutation', { network, site: networkKey, accountId: viewer?.account.id, visitorId });
      let body;
      if (mutation) {
        if (req.headers.origin !== origin.origin) throw problem('forbidden', 403);
        if (!authRoute && !viewer && !visitorRoute) throw problem('unauthenticated', 401);
        const supplied = req.headers['x-csrf-token'], expected = csrf(sessionToken, guestToken);
        if (typeof supplied !== 'string' || !tokenPattern.test(supplied)
            || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)) || (!viewer && !parsedCookies[csrfCookie])) throw problem('forbidden', 403);
        if (authRoute) {
          const state = authentication(interfaceLocale);
          if (!state.loginEnabled) throw problem(state.reason, 503);
        }
        body = await readPlaced(viewer?.account.id??visitorId??site,READER_BODIES,()=>Object.assign(problem('rate_limit',429),{retryAfter:5}),
          ()=>readBody(req,method==='PATCH'&&['/workspace','/visitor/workspace'].includes(path)?65_536:maxBodyBytes));
        if(body.presentationLocale!==undefined&&body.presentationLocale!==interfaceLocale)throw problem('invalid_input');
        // Reading the body takes as long as the sender likes. A session that ended meanwhile changes nothing any more.
        if(viewer&&!authRoute&&!auth.session(sessionToken))throw problem('unauthenticated',401);
      }
      if (method === 'GET' && path === '/session') {
        let visitor=null;
        if (!viewer) {
          // Closed policies or maintenance end no visitor. Without the name the page would drop what its reader typed.
          visitor=visitorSession;
          const validHint=Boolean(visitorService)&&visitorToken===visitorHint(guestToken)&&!visitorService.tokenRetired(visitorToken);
          // A stale cookie pair must not deterministically bootstrap the same
          // future owner in two browsers. Only a live owner or valid current
          // unallocated hint may retain its prior CSRF seed.
          if(visitorService&&!visitor&&!validHint)guestToken=randomBytes(32).toString('base64url');
          // Unchanged reads publish metadata only. A held seeded response must
          // not overwrite a newer login/logout cookie transition.
          const nextCookies=parsedCookies[csrfCookie]===guestToken?[]:[cookie(csrfCookie, guestToken, now() + 3_600_000)];
          // This opaque ownership hint is stateless until an admitted search.
          // Repair lost allocation-cookie replies to the fixed owner deadline.
          // Keep live ownership; replace unknown hints only here, never during a
          // POST whose entire response could be lost.
          if(visitorService){const hint=visitor?visitorToken:visitorHint(guestToken);if(visitor||hint!==visitorToken)nextCookies.push(cookie(visitorCookie,hint,visitor?.expiresAt??now()+86_400_000));}
          if(nextCookies.length)res.setHeader('Set-Cookie',nextCookies);
        }
        return finish(200, sessionBody(viewer, sessionToken, guestToken,visitor,interfaceLocale,browser));
      }
      const requestCode = ({ checkToken, signedIn, extraBody = {}, ...options }) => {
        if (!personCheck || !signInCodes) throw problem('dependency_unavailable', 503);
        let admitted;
        try { admitted = personCheck.admit({ check: browser.check, knownToken: browser.known, email: options.email, token: checkToken, signedIn,
          codesLeft: () => signInCodes.uncheckedCodesLeft({ ...options, network }, limit) }); } catch (error) {
          // The page repeats this one with a check, so it has a limit of its own.
          if (checkToken === undefined && error.code === 'person_check_required') { limit.releaseRequest('mutation', { network, site: networkKey, accountId: viewer?.account.id, visitorId }); limit(network, 'unchecked'); }
          throw error;
        }
        const { token: codeToken, expiresAt } = signInCodes.request({ ...options, ...admitted, locale: interfaceLocale, previousToken: parsedCookies[codeCookie], network, limit });
        res.setHeader('Set-Cookie', cookie(codeCookie, codeToken, expiresAt));
        return finish(202, { requested: true, ...extraBody });
      };
      const confirmCode = options => signInCodes.confirm({ ...options, token: parsedCookies[codeCookie], code: body.code });
      if (path === '/auth/code' && authRoute) {
        const { personCheck: checkToken, ...asked } = body;
        if (Object.keys(asked).sort().join(',') !== 'acceptance,email' || asked.acceptance?.locale !== interfaceLocale) throw problem('invalid_input');
        const acceptance = auth.acceptPolicy(asked.acceptance);
        return requestCode({ purpose: 'sign_in', email: asked.email, acceptance, checkToken });
      }
      if (path === '/auth/address-undo' && authRoute) {
        if (Object.keys(body).join(',') !== 'code') throw problem('invalid_input');
        const proof = confirmCode({ purpose: 'sign_in' });
        let visitorHandoff = { status: 'none' };
        const afterAuthenticated = context => {
          const locale = requestLocale({ explicitLocale, cookie: req.headers.cookie, acceptLanguage: req.headers['accept-language'], savedLocale: readingPreferences?.preferences(context.accountId).interfaceLocale ?? null });
          const state = authentication(locale); if (!state.loginEnabled) throw problem(state.reason, 503);
          if (visitorToken && visitorService) visitorHandoff = visitorService.handoff(visitorToken, context);
        };
        const result = auth.undoAddressChange(proof, { consume: proof.consume, previousToken: sessionToken, afterAuthenticated, locale: interfaceLocale });
        const signedIn = auth.session(result.token);
        const known = rememberBrowser(result);
        res.setHeader('Set-Cookie', [cookie(cookieName, result.token, result.expiresAt), ...known.cookies,
          ...[csrfCookie, visitorCookie, codeCookie].map(name => cookie(name, '', now()))]);
        const resolvedLocale = requestLocale({ explicitLocale, cookie: req.headers.cookie, acceptLanguage: req.headers['accept-language'], savedLocale: readingPreferences?.preferences(signedIn.account.id).interfaceLocale ?? null });
        return finish(200, { ...sessionBody(signedIn, result.token, guestToken, null, resolvedLocale, { known: known.token, check: browser.check }), visitorHandoff, undone: true, wasClosed: result.wasClosed });
      }
      if (authRoute) {
        if (Object.keys(body).join(',') !== 'code') throw problem('invalid_input');
        const proof = confirmCode({ purpose: 'sign_in' });
        let visitorHandoff={status:'none'};
        const afterAuthenticated=context=>{
          const locale=requestLocale({explicitLocale,cookie:req.headers.cookie,acceptLanguage:req.headers['accept-language'],savedLocale:readingPreferences?.preferences(context.accountId).interfaceLocale??null});
          const state=authentication(locale);if(!state.loginEnabled)throw problem(state.reason,503);
          if(visitorToken&&visitorService)visitorHandoff=visitorService.handoff(visitorToken,context);
        };
        const result = auth.signIn(proof, { consume: proof.consume, beforeCreate: () => limit(network, 'signup'), previousToken: sessionToken, afterAuthenticated });
        const signedIn=auth.session(result.token);
        if(result.created)try{productRecords?.observe({ownerId:signedIn.account.id,event:'account_registered',key:'registration',viewer:signedIn,locale:interfaceLocale,outcome:'accepted'});}catch{}
        const known = rememberBrowser(result);
        res.setHeader('Set-Cookie', [cookie(cookieName, result.token, result.expiresAt), ...known.cookies,
          ...[csrfCookie, visitorCookie, codeCookie].map(name => cookie(name, '', now()))]);
        return finish(result.created ? 201 : 200, {...sessionBody(signedIn, result.token, guestToken,null,requestLocale({explicitLocale,cookie:req.headers.cookie,acceptLanguage:req.headers['accept-language'],savedLocale:readingPreferences?.preferences(signedIn.account.id).interfaceLocale??null}),{known:known.token,check:browser.check}),visitorHandoff});
      }
      // Signing out, deleting the account and cancelling a renewal stay possible while processing is closed.
      if(viewer&&mutation&&method!=='DELETE'&&!(method==='POST'&&['/session/logout','/session/logout-others','/account/deletion-code','/account/billing/cancel-renewal'].includes(path))){const state=authentication(interfaceLocale);if(!state.loginEnabled)throw problem(state.reason,503);}
      if(billing&&path.startsWith('/account/billing')){
        if(!viewer)throw problem('unauthenticated',401);
        const result=await billing.handleBilling({method,path,url,body,viewer,networkKey,accountId:viewer.account.id,sessionHash:sessionHash(sessionToken),interfaceLocale});
        return finish(result.status,result.body);
      }
      if (method === 'POST' && path === '/session/logout') {
        // Another process may have revoked this session since it was checked.
        // Only its first live transition may publish cookies.
        if(auth.logout(sessionToken, parsedCookies[codeCookie])===false)throw problem('unauthenticated',401);
        const seed=randomBytes(32).toString('base64url');
        const hint=visitorService?visitorHint(seed):null;
        // Establish shared guest authority before either tab revalidates. Reads
        // then retain this pair rather than racing to publish independent seeds.
        res.setHeader('Set-Cookie',[cookie(cookieName,'',now()),cookie(codeCookie,'',now()),cookie(csrfCookie,seed,now()+3_600_000),cookie(visitorCookie,hint??'',hint==null?now():now()+86_400_000)]);
        return finish(200, { loggedOut: true });
      }
      if (method === 'POST' && path === '/session/logout-others') {
        if (Object.keys(body).length) throw problem('invalid_input');
        return finish(200, { othersLoggedOut: auth.logoutOthers(sessionToken, parsedCookies[codeCookie]) });
      }
      if (method === 'POST' && path === '/account/address-code') {
        const { personCheck: checkToken, ...asked } = body;
        if (Object.keys(asked).join(',') !== 'email') throw problem('invalid_input');
        let targetEmail;
        try { targetEmail = normalizedEmail(asked.email); } catch { throw problem('email_invalid', 400); }
        if (targetEmail === viewer.account.email) throw problem('address_unchanged', 409);
        if (billing?.deletionConfirmed(viewer.account.id)) throw problem('billing_termination_pending', 409);
        if (auth.addressChangeFor?.(viewer.account.id)) throw problem('address_change_pending', 409);
        return requestCode({ purpose: 'change_address', email: targetEmail, accountId: viewer.account.id, signedIn: false, checkToken });
      }
      if (method === 'POST' && path === '/account/address') {
        if (Object.keys(body).join(',') !== 'code') throw problem('invalid_input');
        const proof = confirmCode({ purpose: 'change_address', accountId: viewer.account.id });
        const result = auth.changeAddress(sessionToken, { email: proof.email, locale: interfaceLocale, consume: proof.consume });
        const updated = auth.session(sessionToken);
        const known = rememberBrowser({ account: result.account, createdAt: Math.max(now(), result.createdAt) });
        res.setHeader('Set-Cookie', [...known.cookies, cookie(codeCookie, '', now())]);
        return finish(200, { ...sessionBody(updated, sessionToken, guestToken, null, interfaceLocale, { known: known.token, check: browser.check }), hasStripeCustomer: billing?.hasCustomer?.(result.account.id) === true });
      }
      if (method === 'POST' && path === '/account/deletion-code') {
        const { personCheck: checkToken, target: askedTarget, ...rest } = body;
        if (Object.keys(rest).length || (askedTarget !== undefined && !['previous', 'current'].includes(askedTarget))) throw problem('invalid_input');
        const activeChange = auth.addressChangeFor?.(viewer.account.id) ?? null;
        if (!activeChange && askedTarget === 'previous') throw problem('address_change_expired', 409);
        const target = activeChange ? (askedTarget ?? 'previous') : 'current';
        const email = target === 'previous' ? activeChange.oldEmail : viewer.account.email;
        return requestCode({ purpose: 'delete_account', email, accountId: viewer.account.id, signedIn: true, checkToken, extraBody: { target } });
      }
      if (method === 'DELETE' && path === '/account') {
        if (Object.keys(body).join(',') !== 'code') throw problem('invalid_input');
        const proof = confirmCode({ purpose: 'delete_account', accountId: viewer.account.id });
        let result;
        try { result = await auth.deleteAccount(token, { ...proof, locale: interfaceLocale }); } catch (error) {
          // The deletion is confirmed and finishes without this browser, so its cookie goes now.
          if (error.code === 'billing_termination_pending') res.setHeader('Set-Cookie', cookie(knownCookie, '', now()));
          throw error;
        }
        res.setHeader('Set-Cookie', [cookieName, codeCookie, knownCookie].map(name => cookie(name, '', now()))); return finish(200, result);
      }
      if (method === 'GET' && path === '/companies') {
        if ([...url.searchParams.keys()].some(key => !['q', 'limit', 'cursor'].includes(key))
            || ['q', 'limit', 'cursor'].some(key => url.searchParams.getAll(key).length > 1)) throw problem('invalid_query');
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit == null ? 20 : /^[1-9]\d?$/.test(rawLimit) ? Number(rawLimit) : NaN;
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw problem('invalid_limit');
        const catalogue=feed.companies({ q: url.searchParams.get('q') ?? '', cursor: url.searchParams.get('cursor'), limit });
        try{productRecords?.inspect({viewer,interfaceLocale},'coverage_served');}catch{}
        return finish(200,catalogue);
      }
      const positionsMatch = method === 'GET' && /^\/companies\/([^/]+)\/positions$/u.exec(path);
      if (positionsMatch) {
        if ([...url.searchParams.keys()].some(key => key !== 'cursor') || url.searchParams.getAll('cursor').length > 1)
          throw problem('invalid_query');
        return finish(200, feed.companyPositions(decodePath(positionsMatch[1]), {viewer, cursor:url.searchParams.get('cursor')}));
      }
      if (method === 'GET' && /^\/companies\/[^/]+$/.test(path)) {
        const id = decodePath(path.split('/')[2]), company = feed.company(id, {ownerId:viewer?.account?.id});
        // An earlier ID of the company: the browser goes on to the current address.
        return finish(200, company.id === id ? company : {...company, movedFrom:id});
      }
      if (method === 'GET' && path === '/health') {
        const watcher = req.headers['x-justup-check'];
        if (watcher === 'outside' || watcher === 'host') watchers[watcher] = new Date(now()).toISOString();
        const readiness = typeof config.readiness === 'function' ? config.readiness() : { ready: true, runner: { ready: false, identity: null } };
        const ingest = feed.ingestStatus();
        return finish(readiness.ready ? 200 : 503, { ...readiness, ...config.operations?.(), storage: { ok: storageOk(db) }, sweep: { ok: sweepOk(ingest.lastSuccess) }, personCheck: personCheck?.health(browser.check, authentication(interfaceLocale).loginEnabled) ?? { ok: true, reason: null }, coverage: feed.coverage(), ingest, watchers });
      }
      if (method === 'GET' && path === '/version') return finish(200, {
        sourceCommit: config.sourceCommit ?? null, schemaVersion: SCHEMA_VERSION, buildIdentity: config.buildIdentity ?? null,
        runner: (typeof config.readiness === 'function' ? config.readiness().runner : null) ?? { ready: false, identity: null },
        importGeneration: feed.generation(),
        // The address the API was configured for: the site has to have the same.
        origin: config.allowedOrigin,
        // Whether search and sign-in are open in any language. New notices reach the site only while they are not.
        open: POLICY_LOCALES.some(locale => policies(locale).reviewed),
      });
      if (method === 'GET' && ['/workspace/events','/visitor/workspace/events'].includes(path)) {
        if (!liveResults) throw problem('dependency_unavailable', 503);
        if ((req.headers.origin != null && req.headers.origin !== origin.origin)
            || (req.headers['sec-fetch-site'] != null && !['same-origin','none'].includes(req.headers['sec-fetch-site']))) throw problem('forbidden', 403);
        const searchId = url.searchParams.get('searchId'), revisionInput = url.searchParams.get('revision');
        if (!['revision,searchId','locale,revision,searchId'].includes([...url.searchParams.keys()].sort().join(','))
            || typeof searchId !== 'string' || !searchId || searchId.length > 128
            || !/^[1-9][0-9]{0,8}$/.test(revisionInput ?? '')) throw problem('invalid_input');
        const queryLocale=url.searchParams.get('locale')??undefined;
        if(queryLocale!==undefined&&(!POLICY_LOCALES.includes(queryLocale)||explicitLocale!==undefined&&explicitLocale!==queryLocale))throw problem('invalid_input');
        const revision = Number(revisionInput);
        const anonymous = path.startsWith('/visitor/');
        let admittedPolicy=null;
        const readAuthority = () => {
          const current = token ? auth.session(token) : null;
          const locale=requestLocale({explicitLocale:queryLocale??explicitLocale,cookie:req.headers.cookie,acceptLanguage:req.headers['accept-language'],savedLocale:current?readingPreferences?.preferences(current.account.id).interfaceLocale??null:undefined});
          const state = authentication(locale);
          if (!state.loginEnabled) throw problem(state.reason, 503);
          const policy=JSON.stringify(policyScopes(policyConfig)[locale]);
          if(admittedPolicy!==null&&admittedPolicy!==policy)throw problem('policy_unavailable',503);
          admittedPolicy=policy;
          if (!anonymous) { if (!current) throw problem('unauthenticated',401); return {...current,interfaceLocale:locale}; }
          if (current) throw problem('forbidden',403);
          const principal = visitorService?.identity?.fromToken(visitorToken,{locale});
          if (!principal) throw problem('unauthenticated',401);
          return principal;
        };
        readAuthority();
        liveResults.openStream({req,res,readAuthority,searchId,revision,networkKey,authorityKey:digest(`${anonymous?'visitor':'session'}:${anonymous?visitorToken:token}:${admittedPolicy}`),
          lastEventId:req.headers['last-event-id']??null});
        return;
      }
      // Only explicit read-only public projections run without account ownership.
      // The fixed runtime composes these services; mutations never use this hook.
      if (method === 'GET') for (const service of services) {
        const result = await service.publicRoute?.({ method, path, url, viewer, accountId: viewer?.account.id ?? null, requestId, db });
        if (result != null) {if(/^\/companies\/[^/]+\/report$/.test(path))try{productRecords?.inspect({viewer,interfaceLocale},'report_served');}catch{}return finish(result.status ?? 200, result.body);}
      }
      if(visitorRoute) {
        if(method!=='DELETE'){
          if(!policies(interfaceLocale).reviewed)throw problem('policy_unavailable',503);
          if(config.authMaintenanceReady?.()===false)throw problem('dependency_unavailable',503);
        }
        let ownerToken=visitorToken,opened;
        const mayAllocate=hint=>hint===visitorHint(guestToken)&&!visitorService.tokenRetired(hint);
        const allocation={locale:interfaceLocale,beforeAllocate:()=>{if(site!==network)limit(network,'visitor');limit(networkKey,'visitorSite');}};
        if((path==='/visitor/workspace'&&['GET','PATCH'].includes(method)||path==='/visitor/searches'&&method==='GET')&&!viewer&&!visitorService.currentSession(ownerToken,{locale:interfaceLocale})){
          if(!mayAllocate(ownerToken))throw problem('unauthenticated',401);
          if(method==='GET')return finish(200,path==='/visitor/searches'?{items:[]}:visitorService.emptyWorkspace());
          const saved=visitorService.bootstrapWorkspace(ownerToken,allocation,body);
          if(saved.principal)res.setHeader('Set-Cookie',cookie(visitorCookie,ownerToken,saved.principal.expiresAt));
          return finish(200,saved.workspace);
        }
        if(method==='POST'&&path==='/visitor/searches'&&!viewer&&!visitorService.currentSession(ownerToken,{locale:interfaceLocale})){
          visitorService.admitCreation(body);
          // Only the exact current pre-issued hint may become new ownership.
          // A stale/deleted/unknown cookie must bootstrap through GET /session.
          if(!mayAllocate(ownerToken))throw problem('unauthenticated',401);
          opened=visitorService.openSession(ownerToken,allocation);ownerToken=opened.token;
        }
        let result;
        try{result=await visitorService.visitorRoute({method,path,url,body,viewer,visitorToken:ownerToken,interfaceLocale,requestId,db,networkKey});}
        catch(error){if(opened)visitorService.discardEmptySession(ownerToken);throw error;}
        if(opened)res.setHeader('Set-Cookie',cookie(visitorCookie,ownerToken,opened.principal.expiresAt));
        if(result!=null)return finish(result.status??200,result.body);
        throw problem('not_found',404);
      }
      if (!viewer) throw problem('unauthenticated', 401);
      if(method==='GET'&&/^\/searches\/[^/]+\/results$/.test(path)){const state=authentication(interfaceLocale);if(!state.loginEnabled)throw problem(state.reason,503);}
      const idempotencyKey = req.headers['idempotency-key'] ?? null;
      if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey))) throw problem('invalid_input');
      const ctx = { method, path, url, body, viewer, accountId: viewer.account.id, requestId, db, idempotencyKey,interfaceLocale,networkKey };
      if (method === 'GET' && /^\/tasks\/[^/]+$/.test(path)) {
        const task = tasks.get(viewer.account.id, decodePath(path.split('/')[2]));
        if (!task) throw problem('not_found', 404);
        let output = null;
        for (const service of services) if (service.taskResult) {
          const candidate = await service.taskResult(task, ctx);
          if (candidate !== undefined) { output = candidate; break; }
        }
        return finish(200, tasks.publicView(task, output));
      }
      for (const service of services) {
        const result = await service.route?.(ctx);
        if (result != null) return finish(result.status ?? 200, result.body);
      }
      throw problem('not_found', 404);
    } catch (error) {
      const known = SAFE_ERRORS.has(error.code), status = known && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
      if (status === 500) failure = { route, ...errorFacts(error) };
      if (!res.headersSent) {
        // retryAfter: seconds to wait, null when no wait helps, absent for an outage of unknown length.
        if ((status === 429 || status === 503) && error.retryAfter !== null) res.setHeader('Retry-After', String(Number.isInteger(error.retryAfter) ? Math.min(31 * 86_400, Math.max(1, error.retryAfter)) : 60));
        finish(status, { error: { code: known ? error.code : 'internal_error', message: known ? SAFE_ERRORS.get(error.code) : 'The request could not be completed.', requestId, ...(known && error.details ? error.details : {}) } });
      } else res.destroy();
    } finally {
      // Only approved metadata reaches diagnostics; error messages, URLs, bodies,
      // tokens, email addresses and IP addresses never reach this sink.
      try { logger({ requestId, category, status: res.statusCode, durationMs: Math.max(0, now() - started), ...failure }); } catch { /* Logging cannot change request behavior. */ }
    }
  };
}
