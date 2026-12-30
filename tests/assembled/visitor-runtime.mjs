// Local assembled proof: current or explicitly archived API source, real HTTP/SQLite/auth/composition,
// built Worker/assets, and a deterministic interpreter behind the real model client. No provider calls.
import { createServer } from 'node:https';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, extname, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { PERSON_TOKEN } from '../browser/sign-in.mjs';
import { createPublicHandler } from '../../web/worker-dist/worker.mjs';
/** Where the journeys of this Playwright worker serve the app. Each worker has its own port. */
export const assembledOrigin = `https://127.0.0.1:${Number(process.env.JUSTUP_ASSEMBLED_TEST_PORT || 4204) + Number(process.env.TEST_PARALLEL_INDEX || 0)}`;
export async function startVisitorRuntime({ now = Date.now, interpretIntent, classify, knownCompanyRequests = false, plusOpenedAt } = {}) {
  const ingressSecret = 'A'.repeat(43);
  const dir = mkdtempSync(join(tmpdir(), 'justup-assembled-visitor-')), ref = process.env.JUSTUP_ASSEMBLED_API_REF;
  let app, server, heartbeatTimer, queue, closing = false, closePromise;
  let queueWork = Promise.resolve(), activeTask;
  const modelAbort = new AbortController();
  const invokeModel = async (callback, input) => {
    modelAbort.signal.throwIfAborted();
    let cancel;
    const cancelled = new Promise((_, reject) => { cancel = () => reject(modelAbort.signal.reason); modelAbort.signal.addEventListener('abort', cancel, { once: true }); });
    try { return await Promise.race([Promise.resolve().then(() => callback(input)), cancelled]); }
    finally { modelAbort.signal.removeEventListener('abort', cancel); }
  };
  const liveConnections = new Set(), frontendSockets = new Set(), apiSockets = new Set();
  const controllers = new Set(), heldReplies = new Set();
  const trackSockets = (listener, sockets) => listener.on('connection', socket => {
    // HTTPS closeAllConnections does not cover sockets waiting for TLS/HTTP.
    // A connection already accepted when close starts must retire as well.
    if (closing) { socket.destroy(); return; }
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
  });
  const stopListener = (listener, sockets) => {
    if (!listener) return Promise.resolve();
    const stopped = new Promise((resolve, reject) => listener.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve()));
    listener.closeAllConnections();
    for (const socket of sockets) socket.destroy();
    return stopped;
  };
  const close = () => closePromise ??= (async () => {
    closing = true;
    if (activeTask) app.tasks.cancel(activeTask.ownerId, activeTask.id);
    modelAbort.abort(new Error('Local synthetic model cancelled during fixture shutdown'));
    clearInterval(queue); clearInterval(heartbeatTimer);
    // Stop each listener before destroying its accepted sockets; waiting on only
    // the frontend would leave service streams or pre-TLS connections alive.
    const frontendStopped = stopListener(server, frontendSockets);
    const apiStopped = stopListener(app?.server, apiSockets);
    for (const controller of controllers) controller.abort();
    for (const reply of heldReplies) reply.release();
    const drained = await Promise.allSettled([frontendStopped, apiStopped, queueWork]);
    try { await app?.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
    const failed = drained.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  })();
  try {
  const API_COMMIT = execFileSync('git', ['rev-parse', '--verify', `${ref || 'HEAD'}^{commit}`], { encoding: 'utf8' }).trim();
  let source = process.cwd();
  if (ref) {
    source = join(dir, 'api'); mkdirSync(source);
    execFileSync('tar', ['-x', '-C', source], { input: execFileSync('git', ['archive', API_COMMIT], { maxBuffer: 64 * 1024 * 1024 }), env: { ...process.env, LC_ALL: 'C' } });
  }
  const load = name => import(pathToFileURL(join(source, 'server', name)).href);
  const { createConfiguredApplication } = await load('main.mjs'), { createIntentService } = await load('intent.mjs'), { createMatchingService } = await load('matching.mjs'), { CLASSIFIER_VERSION: classifierVersion } = await load('jev.mjs'), { fakeDescriptions } = await load('jev-fake.mjs'), { createFakeModelClient } = await load('model-fake.mjs'), { databaseFile } = await load('fixtures/database-file.mjs'), { localInterpretation } = await load('local-providers.mjs'), { createCodeMailbox, SIGN_IN_CONFIG } = await load('sign-in-test-helper.mjs');
  const origin = assembledOrigin;
  const status = join(dir, 'runner-status.json');
  let available = true, matchingAvailable = typeof classify === 'function', modelCalls = 0, busy = false, loss = null;
  const holds = [];
  const calls = [], modelInputs = [];
  const locales = ['en', 'de', 'fr', 'it', 'es'], version = 'synthetic-reviewed';
  const policyLocales = Object.fromEntries(locales.map(locale => { const suffix = locale === 'en' ? '' : `.${locale}`; return [locale, { reviewed: true, version, privacyUrl: `${origin}/privacy${suffix}.html`, usageUrl: `${origin}/usage${suffix}.html` }]; }));
  // Local synthetic admission only: these hashes bind the exact built drafts;
  // they do not approve any notice or activate a deployment.
  const policyAssetProof = { origin, sourceCommit: API_COMMIT, assetsSha256: 'f'.repeat(64), plus: false, locales: Object.fromEntries(locales.map(locale => {
    const suffix = locale === 'en' ? '' : `.${locale}`, hash = kind => createHash('sha256').update(readFileSync(`web/dist/${kind}${suffix}.html`)).digest('hex');
    return [locale, { version, privacySha256: hash('privacy'), usageSha256: hash('usage') }];
  })) };
  const heartbeat = () => writeFileSync(status, JSON.stringify({ schemaVersion: 1, identity: 'assembled-local-queue', sourceCommit: API_COMMIT, buildIdentity: 'assembled-local', ready: true, updatedAt: new Date(now()).toISOString(), classifierVersion, capabilities: { search: available, companyRequests: knownCompanyRequests, aiMatching: matchingAvailable, signInCodes: true } }), { mode: 0o640 });
  heartbeat(); heartbeatTimer = setInterval(heartbeat, 5000);
  app = await createConfiguredApplication({ now, config: { dbPath: databaseFile(join(dir, 'state.sqlite'), { now }),
    servicesEnabled: true, sourceCommit: API_COMMIT, buildIdentity: 'assembled-local', runnerStatusPath: status,
    allowedOrigin: origin, trustedIngressSecret: ingressSecret, policiesReviewed: true, policyVersion: 'synthetic-reviewed', privacyUrl: origin + '/privacy.html', usageUrl: origin + '/usage.html',
    policyLocales, policyAssetProof, freeWeekKey: SIGN_IN_CONFIG.freeWeekKey, plusOpenedAt, acceptPastOpening: true, signInCodeKey: SIGN_IN_CONFIG.signInCodeKey,
  } });
  trackSockets(app.server, apiSockets);
  const db = app.store.db, records = app.services.find(service => typeof service.onModelMetric === 'function'), identity = app.services.find(service => service.identity)?.identity;
  const reading = app.services.find(service => typeof service.preferences === 'function');
  if (!records?.runTask || !identity?.principal || !reading?.preferences)
    throw new Error('API source must include the reviewed visitor, reading-preferences and product-record composition before current-source assembly can pass.');
  const ownership = { ownerAuthority: identity.principal, visitorIdentity: identity, taskAdmission: identity.admitMatching };
  const matching = createMatchingService({ db, feed: app.feed, tasks: app.tasks, now, ...ownership, readingPreferences: reading, records,
    descriptions: fakeDescriptions('Synthetic documented four day working week with full compensation. '.repeat(5)),
    provider: { classifierVersion, available: () => matchingAvailable, classify: input => invokeModel(classify, input) } });
  const worker = createIntentService({ db, feed: app.feed, tasks: app.tasks, now, ...ownership, matching, readingPreferences: reading, records,
    client: createFakeModelClient({ db, answers: { search_intent: input => { modelCalls++; modelInputs.push(input);
      return interpretIntent ? invokeModel(interpretIntent, input) : localInterpretation(input); } } }),
  });
  queue = setInterval(() => {
    if (busy || !available || closing) return;
    busy = true;
    queueWork = (async () => {
      try { const task = app.tasks.claim({ workerId: 'assembled-local', kinds: matchingAvailable ? ['search_intent', 'ai_match'] : ['search_intent'] }); if (task) { activeTask = task; const result = await records.runTask(task, task.kind === 'ai_match' ? matching.runTask : worker.runTask); if (!result.committed) app.tasks.complete(task.id, task.leaseToken, result); records.taskFinished(task); } }
      finally { activeTask = undefined; busy = false; }
    })();
  }, 20);
  const at = now();
  app.store.importSnapshot({ schemaVersion: 1, snapshotAt: new Date(at).toISOString(), verifiedAt: new Date(at).toISOString(), observations: [], jobs: [{
    id: 'assembled-engineer', companyId: 'assembled', companyName: 'Assembled Company', companySlug: 'assembled', title: 'Engineer', sourceUrl: 'https://example.org/careers/engineer', active: true, reserved: false, hasContent: true,
    firstObserved: new Date(at - 3 * 86400000).toISOString(), lastObserved: new Date(at).toISOString(), locales: ['en'], locations: [], employmentTypes: [], seniority: null, salary: null, bodyText: null,
    evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(at).toISOString(), bodyFetchedAt: null, bodyUrl: null, bodySha256: null, textSha256: null, bodyBytes: 0, normalizationVersion: 1, truncated: false },
  }] });
  app.auth.signIn({ email: 'assembled-reader@example.test' });
  const mailbox = createCodeMailbox({ db, now });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const api = `http://127.0.0.1:${app.server.address().port}`, assetsRoot = resolve('web/dist');
  const upstream = async (target, options) => {
    const url = new URL(target), path = url.pathname, method = options?.method || 'GET';
    // Cloudflare, which confirms the tokens of the stand-in for its script (tests/browser/sign-in.mjs).
    if (url.hostname === 'challenges.cloudflare.com') return Response.json(JSON.parse(options.body).response.startsWith(PERSON_TOKEN)
      ? { success: true, hostname: new URL(origin).hostname, action: 'sign_in_code' } : { success: false, 'error-codes': ['invalid-input-response'] });
    const body = options?.body ? await new Response(options.body).text() : undefined;
    const headers = new Headers(options?.headers);
    const call = { path, method, body: body ? JSON.parse(body) : null, locale: headers.get('X-Justup-Locale'),
      ...(/\/workspace\/events$/.test(path) ? { lastEventId: headers.get('Last-Event-ID') } : {}) }; calls.push(call);
    const result = await fetch(api + path + url.search, { ...options, body, duplex: 'half' });
    call.status = result.status;
    if (path === '/api/v1/session') call.session = await result.clone().json();
    return result;
  };
  const handle = createPublicHandler(upstream);
  const key = join(dir, 'tls.key'), cert = join(dir, 'tls.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' });
  server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    if (closing) { req.socket.destroy(); return; }
    const abort = new AbortController();
    let heldReply;
    controllers.add(abort);
    const disconnected = () => abort.abort();
    res.once('close', disconnected);
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const incomingHeaders = new Headers(req.headers); incomingHeaders.set('CF-Connecting-IP', '203.0.113.25');
      const request = new Request(origin + req.url, { method: req.method, headers: incomingHeaders, signal: abort.signal, ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }) });
      const result = await handle(request, { API_INGRESS_SECRET: ingressSecret, TURNSTILE_SITE_KEY: 'synthetic-site-key-value', TURNSTILE_SECRET_KEY: 'synthetic-secret-key-value', PUBLIC_ORIGIN: origin, API_ORIGIN: 'https://api.fixture.example', DEPLOYMENT_MODE: 'preview', RELEASE_JSON: JSON.stringify({ sourceSha: 'a'.repeat(40) }), RUNTIME_CONFIG_SHA256: 'f'.repeat(64), ASSETS: { fetch: async request => {
        const path = resolve(assetsRoot, '.' + new URL(request.url).pathname); if (!path.startsWith(assetsRoot + sep)) return new Response(null, { status: 404 });
        try { return new Response(readFileSync(path), { headers: { 'Content-Type': ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' })[extname(path)] || 'application/octet-stream' } }); } catch { return new Response(null, { status: 404 }); }
      } } });
      const headers = Object.fromEntries(result.headers); const cookies = result.headers.getSetCookie(); if (cookies.length) headers['set-cookie'] = cookies;
      if (/^text\/event-stream(?:;|$)/i.test(result.headers.get('Content-Type') || '')) {
        // Stream actual Worker/API frames immediately; JSON response fault injection
        // below remains buffered so its existing committed-response semantics stay intact.
        const reader = result.body?.getReader();
        const cancel = () => { abort.abort(); void reader?.cancel().catch(() => {}); };
        liveConnections.add(res); res.once('close', cancel);
        res.writeHead(result.status, headers); res.flushHeaders();
        try {
          while (reader && !res.destroyed) {
            const part = await reader.read(); if (part.done) break;
            if (!res.write(Buffer.from(part.value))) await new Promise(resolve => {
              const drained = () => { res.off('drain', drained); res.off('close', drained); resolve(); };
              res.once('drain', drained); res.once('close', drained);
              if (res.destroyed) drained();
            });
          }
          if (!res.destroyed) res.end();
        } finally {
          liveConnections.delete(res); res.off('close', cancel);
          await reader?.cancel().catch(() => {});
        }
        return;
      }
      const bytes = Buffer.from(await result.arrayBuffer());
      const matched = fault => fault && req.method === fault.method && new URL(origin + req.url).pathname === '/api/v1' + fault.path && fault.when(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null);
      const holdIndex=holds.findIndex(matched);
      if (holdIndex!==-1) { const [waiting]=holds.splice(holdIndex,1); heldReply=waiting; heldReplies.add(waiting); waiting.reached(); try { await waiting.wait; } finally { heldReplies.delete(waiting); } }
      if (matched(loss)) { loss = null; res.writeHead(result.status, { ...headers, 'Content-Length': bytes.length }); res.flushHeaders(); res.destroy(); return; }
      res.writeHead(result.status, headers); res.end(bytes);
    } catch { if (!res.destroyed) { if (res.headersSent) res.destroy(); else { res.writeHead(500); res.end('Local assembled fixture failed'); } } }
    finally { res.off('close', disconnected); controllers.delete(abort); heldReply?.complete(); }
  });
  trackSockets(server, frontendSockets);
  await new Promise(resolve => server.listen(Number(new URL(origin).port), '127.0.0.1', resolve));
  return { origin, calls, modelInputs, app, db, codeFor: mailbox.codeFor, sourceCommit: API_COMMIT, modelCalls: () => modelCalls,
    refreshHeartbeat: heartbeat,
    liveConnections: () => liveConnections.size,
    dropLiveConnections() { for (const connection of liveConnections) connection.destroy(); },
    setMatchingAvailable(value) { matchingAvailable = value; heartbeat(); },
    setAvailable(value) { available = value; heartbeat(); },
    loseNext(method, path, when = () => true) { loss = { method, path, when }; },
    holdNext(method, path, when = () => true) { let reached, release, complete; const arrived = new Promise(resolve => { reached = resolve; }); const wait = new Promise(resolve => { release = resolve; }); const finished = new Promise(resolve => { complete = resolve; }); holds.push({ method, path, when, reached, wait, release, complete }); return { arrived, release, finished }; },
    /** Gives an account a running paid period, as reconciled billing records it. */
    grantPlus(email = 'assembled-reader@example.test') {
      db.prepare(`INSERT INTO access_subscriptions(subscription_hash,account_id,state_version,status,plan,paid_through_at,reconcile_pending)
        SELECT ?,id,1,'active','monthly',?,0 FROM auth_accounts WHERE email=?`).run(`assembled-${email}`, now() + 30 * 86400000, email);
    },
    count: table => db.prepare(`SELECT count(*) n FROM ${table}`).get().n,
    workspaces: () => db.prepare('SELECT state_json,revision FROM justup_workspaces').all().map(row => ({ revision: row.revision, ...JSON.parse(row.state_json) })),
    close,
  };
  } catch (cause) {
    await close();
    throw new Error(`Assembled API source ${ref || 'checked-out/current'} is not compatible with this candidate.`, { cause });
  }
}
