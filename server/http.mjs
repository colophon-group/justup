// Same-origin application HTTP boundary. All mutation, cookie, policy and private route
// checks are centralized here before feature service code receives a request.
import { SCHEMA_VERSION } from './schema.mjs';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { POLICY_LOCALES,policyState,policyScopes,requestLocale,validatePolicyConfig } from './policies.mjs';
import { problem, boundedJson } from './store.mjs';
import { emailSessionHash } from './email-verification.mjs';
import { clientSite, createTrustedIngress } from './ingress.mjs';
import { createRateLimiter } from './rate-limit.mjs';
import { TASK_ERROR_MESSAGES } from './tasks.mjs';

const DISABLED = { sse: false };
const GUEST_ACCESS = { kind: 'guest', fullAccess: false, legacy: false, billingEnabled: false, until: null };
const SAFE_ERRORS = new Map([
  ['invalid_input', 'Invalid request.'], ['invalid_credentials', 'Invalid username, password or invite code.'],
  ['registration_closed', 'Registration is closed.'], ['account_limit', 'The account limit has been reached.'],
  ['username_taken', 'That username is unavailable.'], ['unauthenticated', 'Sign in to continue.'],
  ['policy_unavailable', 'This is unavailable right now. Try again later.'],
  ['deletion_unavailable', 'Account access is temporarily unavailable.'],
  ['forbidden', 'This request is not allowed.'], ['invalid_json', 'Send a bounded JSON object.'],
  ['access_denied','Active free or paid access is required for company priority.'],
  ['identity_unverified','Verify your account to activate the free period.'], ['free_period_unavailable','The free period is unavailable.'],
  ['verification_unavailable','Account verification is temporarily unavailable.'],
  ['verification_invalid','That verification code is invalid or no longer available.'],
  ['verification_expired','That verification code has expired. Request a new one.'],
  ['verification_locked','Too many attempts. Request a new code later.'],
  ['verification_pending','The verification email has not been sent yet.'],
  ['verification_conflict','This account or email is already verified elsewhere.'],
  ['billing_unavailable','Payments are temporarily unavailable. Please try again later.'],
  ['billing_pending','Your last request is still being processed. Please try again in a moment.'],
  ['billing_conflict','Your plan has changed. Reload the page and try again.'],
  ['billing_account_lifetime','This account cannot start a subscription.'],
  ['billing_payment_due','Your last payment failed. Update your payment method to get full access back.'],
  ['billing_subscription_ended','Your subscription has ended. Choose a plan to continue.'],
  ['billing_termination_pending','We are making sure you will not be charged again. Try deleting your account again in a moment.'],
  ['billing_checkout_unconfirmed','A payment you started has not been confirmed yet. Try deleting your account again in ten minutes.'],
  ['billing_termination_unavailable','Your subscription could not be stopped yet. Your account has not been deleted.'],
  ['billing_operator_reconciliation_required','We need to check your subscription first. Your account has not been deleted.'],
  ['billing_evidence_invalid','Your payment could not be confirmed yet. Please try again later.'],
  ['billing_configuration_mismatch','Payments are temporarily unavailable. Please try again later.'],
  ['invalid_provider_signature','Invalid provider notification.'],
  ['provider_mode_mismatch','Invalid provider notification.'],
  ['not_found', 'Not found.'], ['rate_limit', 'Too many requests. Try again later.'],
  ['task_limit', TASK_ERROR_MESSAGES.task_limit], ['search_limit', TASK_ERROR_MESSAGES.search_limit],
  ['model_budget_exhausted', TASK_ERROR_MESSAGES.model_budget_exhausted], ['idempotency_conflict', 'This request key was already used.'],
  ['stale_cursor', 'This feed changed. Reload it and try again.'], ['invalid_cursor', 'Invalid cursor.'],
  ['invalid_limit', 'Invalid page size.'], ['invalid_query', 'Invalid query.'],
  ['dependency_unavailable', 'This feature is temporarily unavailable.'],
  ['revision_conflict', 'This search changed. Reload it and try again.'],
  ['preview_conflict', 'This company match changed. Reload it and try again.'],
  ['unsupported_requirements', 'Some requirements are unsupported.'],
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
async function readBody(req, maxBytes) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) throw problem('invalid_json');
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) throw problem('invalid_json');
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw problem('invalid_json');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { throw problem('invalid_json'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('invalid_json');
  return body;
}
async function readProviderBody(req) {
  if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']??'')
      ||Number(req.headers['content-length']??0)>262_144)throw problem('invalid_json');
  const chunks=[];let bytes=0;
  for await(const chunk of req){bytes+=chunk.length;if(bytes>262_144)throw problem('invalid_json');chunks.push(chunk);}
  return Buffer.concat(chunks);
}
export function createHandler({ auth, feed, tasks, db, services = [], config = {}, policyConfig=config, now = Date.now, logger = () => {}, afterPrivateTransaction = () => {} }) {
  const ingressNetwork = createTrustedIngress(config);
  validatePolicyConfig(policyConfig);
  const origin = new URL(config.allowedOrigin ?? 'https://preview.justup.work');
  const insecure = config.allowInsecureLocalhost === true && origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.origin !== (config.allowedOrigin ?? 'https://preview.justup.work') || (!insecure && origin.protocol !== 'https:')) throw new TypeError('Set one allowed HTTPS browser origin.');
  const cookieName = insecure ? 'justup_session' : '__Host-justup_session';
  const visitorCookie = insecure ? 'justup_visitor' : '__Host-justup_visitor';
  const visitorService=services.find(service=>typeof service.visitorRoute==='function');
  const liveResults=services.find(service=>typeof service.openStream==='function');
  const verification=services.find(service=>service.emailVerification===true);
  const billing=services.find(service=>service.stripeBilling===true);
  const csrfCookie = insecure ? 'justup_csrf' : '__Host-justup_csrf';
  const secret = config.csrfSecret ?? randomBytes(32);
  if (Buffer.byteLength(secret) < 32) throw new TypeError('CSRF secret must contain at least 32 bytes.');
  const maxBodyBytes = config.maxBodyBytes ?? 16_384;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 65_536) throw new TypeError('Invalid body limit.');
  const policies = (locale='en') => policyState(policyConfig,locale);
  function authentication(locale) {
    const reason = !policies(locale).reviewed ? 'policy_unavailable'
      : config.deletionReady?.() === false ? 'deletion_unavailable'
      : typeof auth.cleanup !== 'function' || config.authMaintenanceReady?.() === false ? 'dependency_unavailable' : null;
    const requiresInvitation = config.requiresInvitation !== false;
    const registration = typeof auth.registrationState === 'function' ? auth.registrationState() : { enabled: false, reason: 'registration_closed' };
    return { loginEnabled: reason == null, registrationEnabled: reason == null && registration.enabled, requiresInvitation,
      method: 'username_password', reason, registrationReason: reason ?? registration.reason ?? null };
  }
  const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
  const digest = (value) => createHmac('sha256', secret).update(value).digest('base64url');
  const visitorHint = seed => digest(`visitor-owner:${seed}`);
  const csrf = (token, guestToken) => digest(token ? `session:${token}` : `guest:${guestToken}`);
  const cookie = (name, value, expiresAt) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${insecure ? '' : '; Secure'}; Max-Age=${Math.max(0, Math.floor((expiresAt - now()) / 1000))}`;
  const limit = createRateLimiter({ ceilings: config.rateLimits, keyOf: digest, now });
  function capabilities(locale) {
    const result = { search: false, aiMatching: false, companyRequests: false, hiringWire: false };
    for (const service of services) Object.assign(result, typeof service.capabilities === 'function' ? service.capabilities() : service.capabilities);
    return { follows:false,preferences:false,viewed:false,hiddenMatchCounts:false,visitorSearch:false,...result, ...DISABLED,
      search:authentication(locale).loginEnabled&&result.search===true,aiMatching:authentication(locale).loginEnabled&&result.aiMatching===true,companyRequests:authentication(locale).loginEnabled&&result.companyRequests===true,
      emailVerification:authentication(locale).loginEnabled&&result.emailVerification===true,
      billing:authentication(locale).loginEnabled&&result.billing===true,
      sse:authentication(locale).loginEnabled&&result.sse===true,
      visitorSearch:policies(locale).reviewed&&config.deletionReady?.()!==false&&result.visitorSearch===true };
  }
  function sessionBody(viewer, token, guestToken, visitor=null,locale='en') {
    const features=capabilities(locale);
    return { serverTime: new Date(now()).toISOString(), user: viewer?.account ?? null, expiresAt: viewer ? new Date(viewer.expiresAt).toISOString() : null,
      access: viewer?{...viewer.access,billingEnabled:features.billing===true}:GUEST_ACCESS, visitor:visitorService?.publicVisitor(visitor)??null, csrfToken: csrf(token, guestToken), capabilities: features,
      policies:policies(locale), authentication: authentication(locale) };
  }
  return async function handler(req, res) {
    const requestId = randomUUID(), started = now(); let category = 'unknown';
    res.setHeader('X-Request-ID', requestId);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex');
    const send = (status, body) => {
      const serialized = boundedJson(body, 1_048_576);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(serialized);
    };
    const finish = (status, body) => { afterPrivateTransaction(); return send(status, body); };
    try {
      const network = ingressNetwork(req);
      const url = new URL(req.url, origin.origin);
      if (!url.pathname.startsWith('/api/v1/')) throw problem('not_found', 404);
      const path = url.pathname.slice('/api/v1'.length), method = req.method;
      if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) throw problem('not_found', 404);
      if(path==='/billing/stripe/webhook'){
        // Stripe sends for every subscriber from a few addresses, so a signed event is never limited. Anything else
        // counts against its network.
        category='mutation';
        const refuse=error=>{limit(network,category);throw error;};
        if(method!=='POST'||[...url.searchParams].length)refuse(problem('not_found',404));
        if(req.headers.origin!==undefined||(req.headersDistinct?.['stripe-signature']?.length??1)!==1)refuse(problem('invalid_provider_signature',400));
        if(!billing)refuse(problem('billing_unavailable',503));
        let body;try{body=await readProviderBody(req);}catch(error){refuse(error);}
        let result;try{result=await billing.handleWebhook({body,signature:req.headers['stripe-signature']});}
        catch(error){if(error.status<500)refuse(error);throw error;}
        return finish(result.status,result.body);
      }
      const explicitLocale=req.headers['x-justup-locale'];
      if(explicitLocale!==undefined&&(!POLICY_LOCALES.includes(explicitLocale)||(req.headersDistinct?.['x-justup-locale']?.length??1)!==1))throw problem('invalid_input');
      const parsedCookies = cookies(req.headers.cookie);
      const token = parsedCookies[cookieName] ?? null, viewer = token ? auth.session(token) : null;
      const sessionToken = viewer ? token : null;
      const productRecords=services.find(s=>typeof s.observe==='function'&&typeof s.onModelMetric==='function');
      const readingPreferences=services.find(s=>typeof s.preferences==='function');
      const interfaceLocale=requestLocale({explicitLocale,cookie:req.headers.cookie,acceptLanguage:req.headers['accept-language'],savedLocale:viewer?readingPreferences?.preferences(viewer.account.id).interfaceLocale??null:undefined});
      let guestToken = parsedCookies[csrfCookie] ?? randomBytes(32).toString('base64url');
      const visitorToken=parsedCookies[visitorCookie]??null;
      const visitorRoute=Boolean(visitorService)&&/^\/visitor\/(?:searches(?:\/[^/]+(?:\/(?:confirm|results|options))?)?|search-options|tasks\/[^/]+|workspace(?:\/recovered-drafts\/[^/]+)?|viewed|session)$/.test(path);
      const authRoute = method === 'POST' && ['/auth/register', '/auth/login'].includes(path);
      const mutation = method !== 'GET';
      category = authRoute ? 'auth' : mutation ? 'mutation' : path === '/health' || path === '/version' ? 'health' : 'read';
      if (category !== 'health') limit(network, category);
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
          if (path === '/auth/register' && !state.registrationEnabled) throw problem(state.registrationReason ?? 'registration_closed', 403);
        }
        body = await readBody(req,method==='PATCH'&&['/workspace','/visitor/workspace'].includes(path)?65_536:maxBodyBytes);
        if(body.presentationLocale!==undefined&&body.presentationLocale!==interfaceLocale)throw problem('invalid_input');
      }
      if (method === 'GET' && path === '/session') {
        let visitor=null;
        if (!viewer) {
          if(visitorService&&policies(interfaceLocale).reviewed&&config.deletionReady?.()!==false)visitor=visitorService.currentSession(visitorToken,{locale:interfaceLocale});
          const liveOwner=visitorService?.sessionExists(visitorToken)??false;
          const issuing=visitorService?.issuing()===true;
          const validHint=issuing&&visitorToken===visitorHint(guestToken)&&!visitorService.tokenRetired(visitorToken);
          // A stale cookie pair must not deterministically bootstrap the same
          // future owner in two browsers. Only a live owner or valid current
          // unallocated hint may retain its prior CSRF seed.
          if(visitorService&&!liveOwner&&!validHint)guestToken=randomBytes(32).toString('base64url');
          // Unchanged reads publish metadata only. A held seeded response must
          // not overwrite a newer login/logout cookie transition.
          const nextCookies=parsedCookies[csrfCookie]===guestToken?[]:[cookie(csrfCookie, guestToken, now() + 3_600_000)];
          // This opaque ownership hint is stateless until an admitted search.
          // Repair lost allocation-cookie replies to the fixed owner deadline.
          // Keep live ownership; replace unknown hints only here, never during a
          // POST whose entire response could be lost.
          if(visitorService){const hint=liveOwner?visitorToken:issuing?visitorHint(guestToken):null;if(liveOwner||hint!==visitorToken)nextCookies.push(cookie(visitorCookie,hint??'',hint==null?now():visitor?.expiresAt??now()+86_400_000));}
          if(nextCookies.length)res.setHeader('Set-Cookie',nextCookies);
        }
        return finish(200, sessionBody(viewer, sessionToken, guestToken,visitor,interfaceLocale));
      }
      if (authRoute) {
        let visitorHandoff={status:'none'},handoffRan=!visitorToken||!visitorService;
        const afterAuthenticated=context=>{
          const locale=requestLocale({explicitLocale,cookie:req.headers.cookie,acceptLanguage:req.headers['accept-language'],savedLocale:readingPreferences?.preferences(context.accountId).interfaceLocale??null});
          const state=authentication(locale);if(!state.loginEnabled)throw problem(state.reason,503);
          if(visitorToken&&visitorService){handoffRan=true;visitorHandoff=visitorService.handoff(visitorToken,context);}
          return visitorHandoff;
        };
        if (path === '/auth/register') {
          const acceptance = body.acceptance;
          if (!acceptance || typeof acceptance !== 'object' || Array.isArray(acceptance)
              || Object.keys(acceptance).sort().join(',') !== 'adultAndCapable,locale,usageVersion'
              || acceptance.locale !== interfaceLocale || acceptance.usageVersion !== policies(interfaceLocale).version
              || acceptance.adultAndCapable !== true) throw problem('invalid_input');
          limit(network, 'signup');
        }
        const result = path === '/auth/register'
          ? await auth.register(body,{afterAuthenticated,registrationAcceptance:body.acceptance})
          : await auth.login(body,{afterAuthenticated});
        const verifiedViewer=auth.session(result.token);
        if(!handoffRan)throw problem('dependency_unavailable',503);
        if(path==='/auth/register')try{productRecords?.observe({ownerId:verifiedViewer.account.id,event:'account_registered',key:'registration',viewer:verifiedViewer,locale:interfaceLocale,outcome:'accepted'});}catch{}
        res.setHeader('Set-Cookie', [cookie(cookieName, result.token, result.expiresAt), cookie(csrfCookie, '', now()),cookie(visitorCookie,'',now())]);
        return finish(path === '/auth/register' ? 201 : 200, {...sessionBody(verifiedViewer, result.token, guestToken,null,requestLocale({explicitLocale,cookie:req.headers.cookie,acceptLanguage:req.headers['accept-language'],savedLocale:readingPreferences?.preferences(verifiedViewer.account.id).interfaceLocale??null})),visitorHandoff});
      }
      if(viewer&&mutation&&method!=='DELETE'&&path!=='/session/logout'){const state=authentication(interfaceLocale);if(!state.loginEnabled)throw problem(state.reason,503);}
      if(verification&&['/account/verification','/account/verification/confirm'].includes(path)){
        if(!viewer)throw problem('unauthenticated',401);
        const result=await verification.handleVerification({method,path,url,body,accountId:viewer.account.id,sessionHash:emailSessionHash(sessionToken),interfaceLocale});
        return finish(result.status,result.body);
      }
      if(billing&&path.startsWith('/account/billing')){
        if(!viewer)throw problem('unauthenticated',401);
        const result=await billing.handleBilling({method,path,url,body,accountId:viewer.account.id,sessionHash:emailSessionHash(sessionToken),interfaceLocale});
        return finish(result.status,result.body);
      }
      if(method==='POST'&&path==='/access/activate') {
        if(Object.keys(body).length)throw problem('invalid_input');
        if(typeof auth.activateFreePeriod!=='function')throw problem('dependency_unavailable',503);
        auth.activateFreePeriod(sessionToken);
        return finish(200,sessionBody(auth.session(sessionToken),sessionToken,guestToken,null,interfaceLocale));
      }
      if (method === 'POST' && path === '/session/logout') {
        // Body consumption yields: a competing logout may already have revoked
        // this session. Only its first live transition may publish cookies.
        if(!auth.session(sessionToken))throw problem('unauthenticated',401);
        if(auth.logout(sessionToken)===false)throw problem('unauthenticated',401);
        const seed=randomBytes(32).toString('base64url');
        const hint=visitorService?.issuing()?visitorHint(seed):null;
        // Establish shared guest authority before either tab revalidates. Reads
        // then retain this pair rather than racing to publish independent seeds.
        res.setHeader('Set-Cookie',[cookie(cookieName,'',now()),cookie(csrfCookie,seed,now()+3_600_000),cookie(visitorCookie,hint??'',hint==null?now():now()+86_400_000)]);
        return finish(200, { loggedOut: true });
      }
      if (method === 'DELETE' && path === '/account') {
        const result = await auth.deleteAccount(token, body.password);
        res.setHeader('Set-Cookie', cookie(cookieName, '', now())); return finish(200, result);
      }
      if (method === 'GET' && path === '/jobs') {
        const rawLimit = url.searchParams.get('limit');
        const pageLimit = rawLimit == null ? 12 : /^\d{1,2}$/.test(rawLimit) ? Number(rawLimit) : NaN;
        return finish(200, feed.list({ viewer, cursor: url.searchParams.get('cursor'), limit: pageLimit }));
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
      if (method === 'GET' && /^\/companies\/[^/]+$/.test(path)) return finish(200, feed.company(decodePath(path.split('/')[2])));
      if (method === 'GET' && path === '/health') {
        const readiness = typeof config.readiness === 'function' ? config.readiness() : { ready: true, runner: { ready: false, identity: null } };
        return finish(readiness.ready ? 200 : 503, { ...readiness, coverage: feed.coverage(), ingest: feed.ingestStatus() });
      }
      if (method === 'GET' && path === '/version') return finish(200, {
        sourceCommit: config.sourceCommit ?? null, schemaVersion: SCHEMA_VERSION, buildIdentity: config.buildIdentity ?? null,
        runner: (typeof config.readiness === 'function' ? config.readiness().runner : null) ?? { ready: false, identity: null },
        importGeneration: feed.generation(),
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
        afterPrivateTransaction();
        readAuthority();
        liveResults.openStream({req,res,readAuthority,searchId,revision,authorityKey:digest(`${anonymous?'visitor':'session'}:${anonymous?visitorToken:token}:${admittedPolicy}`),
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
          if(config.deletionReady?.()===false)throw problem('deletion_unavailable',503);
          if(config.authMaintenanceReady?.()===false)throw problem('dependency_unavailable',503);
        }
        let ownerToken=visitorToken,opened;
        const mayAllocate=hint=>visitorService.issuing()&&hint===visitorHint(guestToken)&&!visitorService.tokenRetired(hint);
        const allocation={locale:interfaceLocale,beforeAllocate:()=>{limit(network,'visitor');limit(clientSite(network),'visitorSite');}};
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
        try{result=await visitorService.visitorRoute({method,path,url,body,viewer,visitorToken:ownerToken,interfaceLocale,requestId,db});}
        catch(error){if(opened)visitorService.discardEmptySession(ownerToken);throw error;}
        if(opened)res.setHeader('Set-Cookie',cookie(visitorCookie,ownerToken,opened.principal.expiresAt));
        if(result!=null)return finish(result.status??200,result.body);
        throw problem('not_found',404);
      }
      if (!viewer) throw problem('unauthenticated', 401);
      if(method==='GET'&&/^\/searches\/[^/]+\/results$/.test(path)){const state=authentication(interfaceLocale);if(!state.loginEnabled)throw problem(state.reason,503);}
      const idempotencyKey = req.headers['idempotency-key'] ?? null;
      if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey))) throw problem('invalid_input');
      const ctx = { method, path, url, body, viewer, accountId: viewer.account.id, requestId, db, idempotencyKey,interfaceLocale };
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
      if (!res.headersSent) {
        // retryAfter: seconds to wait, null when no wait helps, absent for an outage of unknown length.
        if ((status === 429 || status === 503) && error.retryAfter !== null) res.setHeader('Retry-After', String(Number.isInteger(error.retryAfter) ? Math.min(86_400, Math.max(1, error.retryAfter)) : 60));
        send(status, { error: { code: known ? error.code : 'internal_error', message: known ? SAFE_ERRORS.get(error.code) : 'The request could not be completed.', requestId } });
      } else res.destroy();
    } finally {
      try { afterPrivateTransaction(); } catch { /* Retain unsafe pending state; never clear a foreign marker. */ }
      // Only approved metadata reaches diagnostics; exceptions, URLs, bodies,
      // tokens, usernames and IP addresses never reach this sink.
      try { logger({ requestId, category, status: res.statusCode, durationMs: Math.max(0, now() - started) }); } catch { /* Logging cannot change request behavior. */ }
    }
  };
}
