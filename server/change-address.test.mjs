// "Change address" in Settings — server contracts and security review (plan/specs/change-address.md):
// change, 14-day undo, closed account, deletion by either code, notice mail queue,
// journal & restore replay (section 6), free-week transfer, limits, races and attack list 1–14.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { accountNoticeCopy, createAccountNoticeMailer } from './account-notices.mjs';
import { createResendClient } from './account-provider-clients.mjs';
import { ADDRESS_CHANGE_UNDO_MS, addressInUse, SESSION_DAYS } from './auth.mjs';
import { deletionJournalPath } from './database.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { createLiveResultsService } from './live-results.mjs';
import { TEST_TOKEN } from './local-providers.mjs';
import { createApiServices } from './composition.mjs';
import { createApplication, prepareRestoredDatabase } from './main.mjs';
import { currentPrice, portalFields, PRICES } from './plus-catalogue.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createSignInMailer } from './sign-in-codes.mjs';
import { endFreeWeek, FREE_WEEK_CONFIG, instantClock, SIGN_IN_CONFIG } from './sign-in-test-helper.mjs';
import { createStripeBillingRunner } from './stripe-billing.mjs';

const AT = Date.parse('2026-12-01T12:00:00Z');
const HOUR = 3_600_000, DAY = 24 * HOUR, UNDO_MS = ADDRESS_CHANGE_UNDO_MS;
const ORIGIN = 'https://preview.example';
const COMMIT = 'a'.repeat(40);
const CODE_KEY = SIGN_IN_CONFIG.signInCodeKey;
const VERSION = 'change-addr-v1';

const sha256Hex = value => createHash('sha256').update(value).digest('hex');

function userTables(db) {
  const shadows = new Set(db.prepare('PRAGMA table_list').all().filter(row => row.type === 'shadow').map(row => row.name));
  return db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => row.name).filter(name => !shadows.has(name));
}

function scanDatabase(db, needles) {
  const lowered = needles.filter(Boolean).map(n => [n, String(n).toLowerCase()]);
  const leaks = [];
  for (const table of userTables(db)) {
    for (const row of db.prepare(`SELECT * FROM "${table}"`).all()) {
      for (const [column, value] of Object.entries(row)) {
        if (value == null) continue;
        const text = value instanceof Uint8Array
          ? `${Buffer.from(value).toString('hex')} ${Buffer.from(value).toString('utf8')}`.toLowerCase()
          : String(value).toLowerCase();
        for (const [raw, needle] of lowered) {
          if (text.includes(needle)) leaks.push({ table, column, needle: raw });
        }
      }
    }
  }
  return leaks;
}

async function setup(t, {
  dbPath = ':memory:',
  stripe = false,
  maxDaily = 1010,
  maxMonthly = 31_310,
  alertReserveDaily = 10,
  alertReserveMonthly = 310,
  extraConfig = {},
  configured = true,
  services = [],
} = {}) {
  let at = AT;
  const now = () => at;
  const logs = [], mailEvents = [], reports = [];
  let stripeAvailable = true;
  const stripeConfig = stripe ? {
    mode: 'test',
    accountId: 'acct_ChangeAddr',
    portalConfigurationId: 'bpc_ChangeAddr',
    origin: ORIGIN,
    webhookSecret: 'whsec_change_address_test_secret_12345',
  } : undefined;

  const config = {
    ...SIGN_IN_CONFIG,
    ...FREE_WEEK_CONFIG,
    dbPath,
    servicesEnabled: configured,
    allowedOrigin: ORIGIN,
    sourceCommit: COMMIT,
    buildIdentity: 'change-address-test',
    policiesReviewed: true,
    policyVersion: VERSION,
    privacyUrl: `${ORIGIN}/privacy.html`,
    usageUrl: `${ORIGIN}/usage.html`,
    policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: COMMIT, version: VERSION }),
    plusOnSale: stripe,
    ...(stripeConfig ? { stripeBilling: stripeConfig } : {}),
    readiness: () => ({
      ready: true,
      runner: { ready: true, identity: 'synthetic-runner' },
      capabilities: { signInCodes: true, ...(stripe ? { stripeBilling: stripeAvailable } : {}) },
    }),
    ...extraConfig,
  };

  const app = await createApplication({
    config, now,
    serviceFactories: configured ? [createApiServices, ...services] : services,
    logger: event => logs.push(event), report: event => reports.push(event),
  });

  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(close);
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  const port = app.server.address().port;

  const sentCodes = [], sentNotices = [], resendKeys = new Map();
  let noticeBehavior = null;
  const mailClient = {
    async sendCode(mail) { sentCodes.push(mail); return { sent: true }; },
    async sendNotice(mail) {
      const outcome = noticeBehavior?.(mail);
      if (outcome === 'fail') throw Object.assign(new Error('synthetic failure'), { code: 'provider_unavailable' });
      if (outcome === 'refuse') throw Object.assign(new Error('synthetic refusal'), { code: 'provider_unavailable', refused: true });
      if (outcome === 'quota') throw Object.assign(new Error('synthetic quota'), { code: 'provider_quota', period: 'day' });
      const known = resendKeys.get(mail.mailId);
      if (known && now() - known.at < DAY) {
        assert.deepEqual(mail, known.mail, 'repeated notice must send identical content');
      } else {
        resendKeys.set(mail.mailId, { at: now(), mail });
        sentNotices.push(mail);
      }
      if (outcome === 'lost_after') throw Object.assign(new Error('lost answer'), { code: 'provider_unavailable' });
      return { sent: true };
    },
  };

  const mailer = createSignInMailer({
    db: app.store.db, now, client: mailClient, logger: event => mailEvents.push(event), ...instantClock(),
    config: { codeKey: CODE_KEY, maxDaily, maxMonthly, alertReserveDaily, alertReserveMonthly },
  });
  const notices = createAccountNoticeMailer({ db: app.store.db, mailer, now, logger: event => mailEvents.push(event) });

  const codeFor = async email => {
    await mailer.sendPending();
    return sentCodes.findLast(mail => email === undefined || mail.email === email)?.code;
  };
  const deliverNotices = () => notices.sendPending();

  function browser({ ip = '198.51.100.1' } = {}) {
    const jar = new Map();
    let csrf = null;
    const call = async (method, path, body, { origin = ORIGIN, csrfOverride, locale = 'en', extraHeaders = {} } = {}) => {
      const headers = {
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        'X-Justup-Locale': locale,
        ...extraHeaders,
      };
      if (origin !== null) headers.Origin = origin;
      if (method !== 'GET') {
        headers['Content-Type'] = 'application/json';
        const token = csrfOverride !== undefined ? csrfOverride : csrf;
        if (token !== null) headers['X-CSRF-Token'] = token;
      }
      const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
        method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      for (const raw of res.headers.getSetCookie()) {
        const [name, ...rest] = raw.split(';')[0].split('=');
        const value = rest.join('=');
        if (value === '') jar.delete(name); else jar.set(name, value);
      }
      const parsed = await res.json();
      if (parsed?.csrfToken) csrf = parsed.csrfToken;
      return { status: res.status, body: parsed, headers: res.headers, code: parsed?.error?.code };
    };
    const session = (opts) => call('GET', '/session', undefined, opts);
    const signIn = async (email, { check = TEST_TOKEN, locale = 'en' } = {}) => {
      await session({ locale });
      const payload = { email, acceptance: { usageVersion: VERSION, locale, adultAndCapable: true }, ...(check !== undefined ? { personCheck: check } : {}) };
      const req = await call('POST', '/auth/code', payload, { locale });
      if (req.status !== 202) return req;
      return call('POST', '/auth/session', { code: await codeFor(email.toLowerCase()) }, { locale });
    };
    const changeAddress = async (newEmail, { check = TEST_TOKEN, locale = 'en' } = {}) => {
      const payload = { email: newEmail, ...(check !== undefined ? { personCheck: check } : {}) };
      const req = await call('POST', '/account/address-code', payload, { locale });
      if (req.status !== 202) return req;
      return call('POST', '/account/address', { code: await codeFor(newEmail.toLowerCase()) }, { locale });
    };
    return { call, session, signIn, changeAddress, jar, get csrf() { return csrf; }, ip };
  }

  return {
    app, db: app.store.db, port, close, now,
    setTime: value => { at = value; },
    advance: ms => { at += ms; },
    setStripeAvailable: value => { stripeAvailable = value; },
    setNoticeBehavior: fn => { noticeBehavior = fn; },
    sentCodes, sentNotices, logs, mailEvents, reports,
    mailer, notices, codeFor, deliverNotices, browser,
    stripeConfig, config,
  };
}

test('happy path: change address atomically, keep current session expiry, revoke others, send notice and hide oldEmail in /session', async t => {
  const f = await setup(t);
  const owner = f.browser(), other = f.browser();
  const s1 = await owner.signIn('old@example.test');
  assert.equal(s1.status, 201);
  const originalExpiry = s1.body.expiresAt;
  assert.equal(s1.body.addressChange, null);
  assert.equal((await other.signIn('old@example.test')).status, 200);

  // Advance clock by 2 days so we can prove current session keeps its original expiry (D77).
  f.advance(2 * DAY);
  const changedAt = f.now();
  const undoUntil = changedAt + UNDO_MS;

  // Browser is known for old@example.test, NOT for new@example.test: Turnstile is required!
  const missingCheck = await owner.call('POST', '/account/address-code', { email: 'new@example.test' });
  assert.equal(missingCheck.status, 403);
  assert.equal(missingCheck.code, 'person_check_required');

  // Request with personCheck succeeds; code mail has exact security wording.
  const req = await owner.call('POST', '/account/address-code', { email: 'New@Example.test', personCheck: TEST_TOKEN });
  assert.equal(req.status, 202);
  assert.deepEqual(req.body, { requested: true });
  const code = await f.codeFor('new@example.test');
  assert.match(code, /^\d{8}$/);
  assert.equal(f.sentCodes.at(-1).purpose, 'change_address');

  // Queue another waiting sign-in code for both addresses to verify they are cleared on change.
  const bystander = f.browser();
  await bystander.session();
  await bystander.call('POST', '/auth/code', { email: 'old@example.test', acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true }, personCheck: TEST_TOKEN });
  await f.mailer.sendPending();

  const confirmed = await owner.call('POST', '/account/address', { code });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.user.email, 'new@example.test');
  assert.equal(confirmed.body.user.id, s1.body.user.id);
  assert.equal(confirmed.body.expiresAt, originalExpiry, 'current session keeps its original expiry');
  assert.deepEqual(confirmed.body.addressChange, {
    changedAt: new Date(changedAt).toISOString(),
    undoUntil: new Date(undoUntil).toISOString(),
  });
  assert.equal(JSON.stringify(confirmed.body).includes('old@example.test'), false, 'old address must never appear in session DTO');

  // GET /session matches and exposes addressChange without oldEmail.
  const sess = await owner.session();
  assert.equal(sess.body.user.email, 'new@example.test');
  assert.deepEqual(sess.body.addressChange, {
    changedAt: new Date(changedAt).toISOString(),
    undoUntil: new Date(undoUntil).toISOString(),
  });
  assert.equal(JSON.stringify(sess.body).includes('old@example.test'), false);

  // Other browser's session was revoked; bystander's waiting code was cleared.
  assert.equal((await other.session()).body.user, null);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_sign_in_challenges').get().n, 0);

  // Notice to old@example.test is queued in justup_account_mails and deleted once accepted.
  assert.equal(f.db.prepare("SELECT count(*) n FROM justup_account_mails WHERE kind='address_changed'").get().n, 1);
  assert.equal(await f.deliverNotices(), 1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_account_mails').get().n, 0, 'notice row deleted once accepted');
  assert.equal(f.sentNotices.length, 1);
  assert.equal(f.sentNotices[0].email, 'old@example.test');
  assert.match(f.sentNotices[0].text, /was changed on 3 December 2026/);
  assert.match(f.sentNotices[0].text, /before 17 December 2026/);
  assert.equal(f.sentNotices[0].text.includes('new@example.test'), false, 'notice must not name new address');
  assert.equal(f.sentNotices[0].text.includes('http'), false, 'notice has no link');

  // Known-browser cookie is now valid for new@example.test (no Turnstile needed to sign in on this browser).
  await owner.call('POST', '/session/logout', {});
  await owner.session();
  const knownSignIn = await owner.call('POST', '/auth/code', { email: 'new@example.test', acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true } });
  assert.equal(knownSignIn.status, 202);
});

test('code mail and notice copy cover all 5 locales with exact required wording and no address leaks', async () => {
  const requests = [];
  const client = createResendClient({
    apiKey: 're_synthetic_key_1234',
    fetchImpl: async (url, options) => { requests.push(JSON.parse(options.body)); return new Response('{"id":"m1"}'); },
  });
  for (const locale of ['en', 'de', 'fr', 'it', 'es']) {
    await client.sendCode({ email: 'target@example.test', code: '12345678', purpose: 'change_address', locale, mailId: randomUUID() });
    const sent = requests.at(-1);
    assert.ok(sent.subject.length > 5 && sent.text.includes('12345678'), locale);
    if (locale === 'en') {
      assert.ok(sent.text.includes('to move a Justup account to this address'));
      assert.ok(sent.text.includes('If you did not ask for this, do not give the code to anybody.'));
    }
    for (const kind of ['address_changed', 'address_change_undone', 'account_closed_old', 'account_closed_present']) {
      const copy = accountNoticeCopy(kind, locale, { createdAt: AT, aboutAt: AT + UNDO_MS });
      assert.ok(copy.subject.length > 5 && copy.text.length > 20, `${kind} ${locale}`);
      assert.doesNotMatch(copy.subject + copy.text, /\b(?:undefined|null)\b|https?:\/\//iu);
    }
  }
});

test('attack 1 & 2: takeover defenses, edge of 14 days, and known-browser undo exemption when old address is flooded', async t => {
  // Small daily mail budget: 20 total code mails -> 19 sign-in -> 15 for new browsers (4 reserved for known browsers, 1 for deletion).
  const f = await setup(t, { maxDaily: 30, maxMonthly: 3000, alertReserveDaily: 10, alertReserveMonthly: 310 });
  const ownerLaptop = f.browser(), openBrowser = f.browser(), attacker = f.browser();
  const s1 = await ownerLaptop.signIn('victim@example.test');
  assert.equal(s1.status, 201);
  assert.equal((await openBrowser.signIn('victim@example.test')).status, 200);

  // Stranger at openBrowser changes address to attacker@example.test.
  assert.equal((await openBrowser.changeAddress('attacker@example.test')).status, 200);

  // Attack 1a: second change during 14 days is refused immediately.
  const secondChange = await openBrowser.call('POST', '/account/address-code', { email: 'third@example.test', personCheck: TEST_TOKEN });
  assert.equal(secondChange.status, 409);
  assert.equal(secondChange.code, 'address_change_pending');

  // Attack 1b: sign-out does not defeat undo.
  await openBrowser.call('POST', '/session/logout', {});

  // Attack 2: attacker exhausts the 'new' browser daily mail budget (15 of 20 mails used)
  // AND exhausts the 20/day mailbox limit for victim@example.test!
  const day = new Date(f.now()).toISOString().slice(0, 10);
  f.db.prepare('INSERT INTO justup_sign_in_mail_usage VALUES(?,15) ON CONFLICT(period) DO UPDATE SET sends=15').run(day);
  await attacker.session();
  // An unknown browser can no longer request a sign-in code for victim@example.test.
  const blocked = await attacker.call('POST', '/auth/code', {
    email: 'victim@example.test',
    acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true },
    personCheck: TEST_TOKEN,
  });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.code, 'codes_paused');

  // Owner's known browser (ownerLaptop) is STILL recognised for victim@example.test, needs NO Turnstile, and uses the known-browser reserve!
  await ownerLaptop.session();
  const ownerCodeReq = await ownerLaptop.call('POST', '/auth/code', {
    email: 'victim@example.test',
    acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true },
  });
  assert.equal(ownerCodeReq.status, 202);
  const undoCode = await f.codeFor('victim@example.test');

  // Step 1 of undo: POST /auth/session returns 409 address_changed and leaves code usable (no session created).
  const checkUndo = await ownerLaptop.call('POST', '/auth/session', { code: undoCode });
  assert.equal(checkUndo.status, 409);
  assert.equal(checkUndo.code, 'address_changed');
  assert.equal(checkUndo.body.error.changedAt, new Date(AT).toISOString());
  assert.equal(checkUndo.body.error.undoUntil, new Date(AT + UNDO_MS).toISOString());
  assert.equal(checkUndo.body.error.closedAt, null);
  assert.equal((await ownerLaptop.session()).body.user, null, 'no session exists before undo confirmation');

  // Step 2 of undo: POST /auth/address-undo consumes code, restores old email, ends all sessions, signs ownerLaptop in.
  const undone = await ownerLaptop.call('POST', '/auth/address-undo', { code: undoCode });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.undone, true);
  assert.equal(undone.body.wasClosed, false);
  assert.equal(undone.body.user.email, 'victim@example.test');
  assert.equal(undone.body.addressChange, null);

  // Code cannot be reused a second time.
  const replayUndo = await ownerLaptop.call('POST', '/auth/address-undo', { code: undoCode });
  assert.equal(replayUndo.status, 410);
  assert.equal(replayUndo.code, 'code_expired');

  // Attacker's known-browser cookie for attacker@example.test is no longer recognised.
  assert.equal(f.app.auth.browsersOf('attacker@example.test'), null);

  // Notice to attacker@example.test is queued and sent from deletion reserve even while sign-in codes are paused!
  assert.equal(await f.deliverNotices(), 1);
  assert.equal(f.sentNotices.at(-1).email, 'attacker@example.test');
  assert.equal(f.sentNotices.at(-1).text.includes('victim@example.test'), false);
});

test('attack 1c: exact 14-day edge without waiting for cleanup', async t => {
  const f = await setup(t);
  const b = f.browser(), oldBrowser = f.browser();
  await b.signIn('first@example.test');
  assert.equal((await b.changeAddress('second@example.test')).status, 200);

  // 1 ms before 14 days end: undo is still offered, second change still refused.
  f.setTime(AT + UNDO_MS - 1);
  assert.equal((await b.call('POST', '/account/address-code', { email: 'third@example.test', personCheck: TEST_TOKEN })).code, 'address_change_pending');
  assert.equal((await oldBrowser.signIn('first@example.test')).code, 'address_changed');

  // Exact millisecond 14 days end (WITHOUT calling auth.cleanup()):
  f.setTime(AT + UNDO_MS);
  // Undo with the code obtained 1ms earlier is refused!
  const prevCode = await f.codeFor('first@example.test');
  const lateUndo = await oldBrowser.call('POST', '/auth/address-undo', { code: prevCode });
  assert.equal(lateUndo.status, 409);
  assert.equal(lateUndo.code, 'address_change_expired');

  // Signing in with first@example.test now creates a brand-new account!
  const newAccount = await oldBrowser.call('POST', '/auth/session', { code: prevCode });
  assert.equal(newAccount.status, 201);
  assert.equal(newAccount.body.user.email, 'first@example.test');

  // Original account can now change address a second time.
  assert.equal((await b.changeAddress('third@example.test')).status, 200);
});

test('attack 3: notice mail retries with same mail_id, draws from deletion reserve, deletes on accept, logs overdue after 1h without email', async t => {
  // 20 total mails/day: 19 sign-in, 1 deletion reserve.
  const f = await setup(t, { maxDaily: 30, maxMonthly: 3000, alertReserveDaily: 10, alertReserveMonthly: 310 });
  const b = f.browser(), c = f.browser();
  await b.signIn('owner@example.test');
  await c.signIn('other@example.test');
  assert.equal((await b.changeAddress('moved@example.test')).status, 200);

  // Simulate Resend outage for 65 minutes: notice retries with same mail_id and logs overdue event without email.
  f.setNoticeBehavior(() => 'fail');
  assert.equal(await f.deliverNotices(), 0);
  f.advance(65 * 60_000);
  assert.equal(await f.deliverNotices(), 0);
  const overdue = f.mailEvents.filter(e => e.event === 'account_notice_overdue');
  assert.equal(overdue.length, 1);
  assert.equal(overdue[0].kind, 'address_changed');
  assert.equal(JSON.stringify(f.mailEvents).includes('example.test'), false, 'logs never contain email');

  // Simulate lost answer (Resend actually accepted, then network dropped): next retry sends identical content & idempotency key.
  f.setNoticeBehavior(() => 'lost_after');
  f.advance(15_000);
  assert.equal(await f.deliverNotices(), 0);
  assert.equal(f.sentNotices.length, 1);

  // Exhaust all 19 sign-in codes (leaving ONLY the 1 deletion-reserve slot): notice still sends!
  f.db.prepare('INSERT INTO justup_sign_in_mail_usage VALUES(?,19) ON CONFLICT(period) DO UPDATE SET sends=19').run(new Date(f.now()).toISOString().slice(0, 10));
  f.setNoticeBehavior(null);
  f.advance(15_000);
  assert.equal(await f.deliverNotices(), 1);
  assert.equal(f.sentNotices.length, 1, 'Resend idempotency prevented duplicate delivery');
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_account_mails').get().n, 0, 'row deleted after accept');

  // When sign-in mail is paused, POST /account/address-code is refused with 503 codes_paused.
  const paused = await c.call('POST', '/account/address-code', { email: 'dest@example.test', personCheck: TEST_TOKEN });
  assert.equal(paused.status, 503);
  assert.equal(paused.code, 'codes_paused');
});

test('attack 4: no account enumeration across free, taken, and reserved addresses; same address refused immediately', async t => {
  const f = await setup(t);
  const a = f.browser(), b = f.browser(), c = f.browser();
  await a.signIn('existing@example.test');
  await b.signIn('reserved-old@example.test');
  assert.equal((await b.changeAddress('reserved-new@example.test')).status, 200);
  await c.signIn('caller@example.test');

  // Same address (case-insensitive after normalizedEmail) refused at once!
  const same = await c.call('POST', '/account/address-code', { email: 'Caller@Example.TEST', personCheck: TEST_TOKEN });
  assert.equal(same.status, 409);
  assert.equal(same.code, 'address_unchanged');
  assert.equal(same.body.error.message, 'This is already your address.');

  // Free, taken, and reserved addresses return IDENTICAL 202 response and send identical code mails!
  const responses = [];
  for (const target of ['free@example.test', 'existing@example.test', 'reserved-old@example.test']) {
    const res = await c.call('POST', '/account/address-code', { email: target, personCheck: TEST_TOKEN });
    responses.push({ status: res.status, body: res.body });
  }
  assert.deepEqual(responses, [
    { status: 202, body: { requested: true } },
    { status: 202, body: { requested: true } },
    { status: 202, body: { requested: true } },
  ]);

  // Confirming the code for reserved-old@example.test returns 409 address_in_use!
  const reservedConfirm = await c.call('POST', '/account/address', { code: await f.codeFor('reserved-old@example.test') });
  assert.equal(reservedConfirm.status, 409);
  assert.equal(reservedConfirm.code, 'address_in_use');
  assert.equal(reservedConfirm.body.error.message, 'There is already an account with this address. Choose another, or delete that account first.');

  // Confirming the code for existing@example.test also returns 409 address_in_use!
  const takenReq = await c.call('POST', '/account/address-code', { email: 'existing@example.test', personCheck: TEST_TOKEN });
  assert.equal(takenReq.status, 202);
  const takenConfirm = await c.call('POST', '/account/address', { code: await f.codeFor('existing@example.test') });
  assert.equal(takenConfirm.status, 409);
  assert.equal(takenConfirm.code, 'address_in_use');
});

test('attack 5 & 13: cross-purpose, cross-account, cross-browser code rejection and Origin/CSRF enforcement', async t => {
  const f = await setup(t);
  const b1 = f.browser(), b2 = f.browser(), guest = f.browser();
  await b1.signIn('one@example.test');
  await b2.signIn('two@example.test');

  // Forged origin and missing/bad CSRF rejected on all new routes.
  for (const [who, path, body] of [
    [b1, '/account/address-code', { email: 'x@example.test', personCheck: TEST_TOKEN }],
    [b1, '/account/address', { code: '12345678' }],
    [guest, '/auth/address-undo', { code: '12345678' }],
  ]) {
    await guest.session();
    assert.equal((await who.call('POST', path, body, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await who.call('POST', path, body, { origin: null })).status, 403);
    assert.equal((await who.call('POST', path, body, { csrfOverride: 'wrong-token' })).status, 403);
  }

  // Request change_address code in b1: cannot use at /auth/session, /auth/address-undo, DELETE /account, or from b2.
  assert.equal((await b1.call('POST', '/account/address-code', { email: 'moved@example.test', personCheck: TEST_TOKEN })).status, 202);
  const changeCode = await f.codeFor('moved@example.test');
  assert.equal((await b1.call('POST', '/auth/session', { code: changeCode })).code, 'code_expired');
  assert.equal((await b1.call('POST', '/auth/address-undo', { code: changeCode })).code, 'code_expired');
  assert.equal((await b1.call('DELETE', '/account', { code: changeCode })).code, 'code_expired');
  assert.equal((await b2.call('POST', '/account/address', { code: changeCode })).code, 'code_expired');

  // Request delete_account code in b1: cannot use at /account/address, /auth/session, or /auth/address-undo.
  assert.equal((await b1.call('POST', '/account/deletion-code', {})).status, 202);
  const delCode = await f.codeFor('one@example.test');
  assert.equal((await b1.call('POST', '/account/address', { code: delCode })).code, 'code_expired');
  assert.equal((await b1.call('POST', '/auth/session', { code: delCode })).code, 'code_expired');
  assert.equal((await b1.call('POST', '/auth/address-undo', { code: delCode })).code, 'code_expired');

  // Request sign_in code in guest and copy its code cookie onto b1: cannot use sign_in code at /account/address or DELETE /account.
  await guest.session();
  assert.equal((await guest.call('POST', '/auth/code', { email: 'other@example.test', acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true }, personCheck: TEST_TOKEN })).status, 202);
  const signCode = await f.codeFor('other@example.test');
  b1.jar.set('__Host-justup_code', guest.jar.get('__Host-justup_code'));
  assert.equal((await b1.call('POST', '/account/address', { code: signCode })).code, 'code_expired');
  assert.equal((await b1.call('DELETE', '/account', { code: signCode })).code, 'code_expired');

  // After POST /session/logout: codeCookie is cleared AND the account-bound challenge row is deleted.
  assert.equal((await b1.call('POST', '/account/address-code', { email: 'after-logout@example.test', personCheck: TEST_TOKEN })).status, 202);
  const afterLogoutCode = await f.codeFor('after-logout@example.test');
  const savedCodeCookie = b1.jar.get('__Host-justup_code');
  assert.ok(savedCodeCookie);
  assert.equal((await b1.call('POST', '/session/logout', {})).status, 200);
  assert.equal(b1.jar.has('__Host-justup_code'), false, 'logout clears codeCookie');
  // Even signing back in and replaying the saved codeCookie cannot use the revoked challenge.
  assert.equal((await b1.signIn('one@example.test')).status, 200);
  b1.jar.set('__Host-justup_code', savedCodeCookie);
  assert.equal((await b1.call('POST', '/account/address', { code: afterLogoutCode })).code, 'code_expired');

  // POST /session/logout-others revokes earlier account-bound change_address challenges,
  // while leaving guest sign_in challenges for a reserved old_email intact.
  const older = f.browser(), newer = f.browser(), oldGuest = f.browser();
  assert.equal((await older.signIn('two@example.test')).status, 200);
  assert.equal((await older.call('POST', '/account/address-code', { email: 'stale-target@example.test', personCheck: TEST_TOKEN })).status, 202);
  const staleChangeCode = await f.codeFor('stale-target@example.test');
  const staleCookie = older.jar.get('__Host-justup_code');
  // Also create a guest sign_in challenge for an unrelated reserved old_email (account_id IS NULL).
  await oldGuest.session();
  assert.equal((await oldGuest.call('POST', '/auth/code', { email: 'reserved-guest@example.test', acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true }, personCheck: TEST_TOKEN })).status, 202);
  const guestSignCode = await f.codeFor('reserved-guest@example.test');
  f.advance(2000);
  assert.equal((await newer.signIn('two@example.test')).status, 200);
  assert.equal((await newer.call('POST', '/session/logout-others', {})).status, 200);
  // Stale change_address challenge was deleted; guest sign_in challenge still exists!
  newer.jar.set('__Host-justup_code', staleCookie);
  assert.equal((await newer.call('POST', '/account/address', { code: staleChangeCode })).code, 'code_expired');
  assert.equal((await oldGuest.call('POST', '/auth/session', { code: guestSignCode })).status, 201);
});

test('attack 7: races — two accounts targeting the same address, and change vs sign-up', async t => {
  const f = await setup(t);
  const a = f.browser(), b = f.browser(), signup = f.browser();
  await a.signIn('a@example.test');
  await b.signIn('b@example.test');

  // Both request change_address codes for the same target address.
  assert.equal((await a.call('POST', '/account/address-code', { email: 'contested@example.test', personCheck: TEST_TOKEN })).status, 202);
  const codeA = await f.codeFor('contested@example.test');
  assert.equal((await b.call('POST', '/account/address-code', { email: 'contested@example.test', personCheck: TEST_TOKEN })).status, 202);
  const codeB = await f.codeFor('contested@example.test');
  // A third browser also requests a sign-in code for contested@example.test.
  await signup.session();
  assert.equal((await signup.call('POST', '/auth/code', { email: 'contested@example.test', acceptance: { usageVersion: VERSION, locale: 'en', adultAndCapable: true }, personCheck: TEST_TOKEN })).status, 202);
  const signCode = await f.codeFor('contested@example.test');

  // Account A wins the change: B's code and signup's code for contested@example.test were both cleared!
  assert.equal((await a.call('POST', '/account/address', { code: codeA })).status, 200);
  assert.equal((await b.call('POST', '/account/address', { code: codeB })).code, 'code_expired');
  assert.equal((await signup.call('POST', '/auth/session', { code: signCode })).code, 'code_expired');

  // Shared helper reports both current and reserved addresses as in use.
  assert.equal(addressInUse(f.db, 'contested@example.test'), true);
  assert.equal(addressInUse(f.db, 'a@example.test'), true);
  assert.equal(addressInUse(f.db, 'free@example.test'), false);
});

test('attack 8: live SSE stream of another session terminates after address change', async t => {
  const f = await setup(t, {
    configured: false,
    services: [({ db, feed, now }) => createLiveResultsService({
      db, feed, now,
      intent: { snapshotKey: () => 'k1', snapshot: async () => ({ searchId: 's1', revision: 1, items: [], continuation: { cursor: null, state: 'exhausted', retryAfterMs: null }, ai: { status: 'not_required' } }) },
      config: { liveResults: { pollMs: 25, heartbeatMs: 100, lifetimeMs: 10_000 } },
    })],
  });
  const main = f.browser(), watcher = f.browser();
  const s1 = await main.signIn('stream@example.test');
  await watcher.signIn('stream@example.test');
  f.db.prepare("INSERT INTO justup_searches(id,owner_id,revision,accepted_json,created_at,updated_at) VALUES('s1',?,1,'{\"configuration\":{}}',?,?)").run(s1.body.user.id, AT, AT);

  const streamRes = await fetch(`http://127.0.0.1:${f.port}/api/v1/workspace/events?searchId=s1&revision=1`, {
    headers: { Origin: ORIGIN, Cookie: [...watcher.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const readUntil = async pattern => {
    while (!pattern.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  };
  await readUntil(/event: snapshot/);

  // Main browser changes address -> watcher session is revoked -> SSE stream receives authority_lost and closes!
  assert.equal((await main.changeAddress('stream-new@example.test')).status, 200);
  await readUntil(/authority_lost/);
  assert.match(text, /"reason":"authority_lost"/);
  await reader.cancel();
});

test('attack 9: free-week mark copies across change with +, Gmail dots and rotated keys; keeps later date; undo removes nothing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-fw-change-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = databaseFile(join(dir, 'live.sqlite'), { now: () => AT });

  // Phase 1: create account with Gmail address under key 1 -> gets 7-day free week.
  const key1 = 'free-week-key-one-0123456789abcdef';
  const key2 = 'free-week-key-two-0123456789abcdef';
  const f1 = await setup(t, { dbPath, extraConfig: { freeWeekKey: key1 } });
  const b1 = f1.browser();
  const s1 = await b1.signIn('a.l.i.c.e+first@gmail.com');
  assert.equal(s1.status, 201);
  assert.equal(s1.body.access.kind, 'free');
  assert.equal(s1.body.access.fullAccess, true);
  await f1.close();

  // Phase 2: rotate to key 2 (with key 1 as previous), change address to bob@example.test.
  const f2 = await setup(t, { dbPath, extraConfig: { freeWeekKey: key2, freeWeekPreviousKey: key1 } });
  const b2 = f2.browser();
  await b2.signIn('a.l.i.c.e+first@gmail.com');
  f2.advance(10 * DAY);
  assert.equal((await b2.changeAddress('bob@example.test')).status, 200);

  // Delete immediately via previous address, then sign up fresh with bob+tag@example.test -> NO second free week!
  assert.equal((await b2.call('POST', '/account/deletion-code', { target: 'previous' })).status, 202);
  assert.equal((await b2.call('DELETE', '/account', { code: await f2.codeFor('a.l.i.c.e+first@gmail.com') })).status, 200);
  const b3 = f2.browser();
  const fresh = await b3.signIn('bob+tag@example.test');
  assert.equal(fresh.status, 201);
  assert.equal(fresh.body.access.kind, 'expired', 'no second free week after change + delete + re-signup');
  assert.equal(fresh.body.access.fullAccess, false);

  // Signing up again with alice@googlemail.com also has no second free week (old mark stayed!).
  const b4 = f2.browser();
  const oldAgain = await b4.signIn('alice@googlemail.com');
  assert.equal(oldAgain.status, 201);
  assert.equal(oldAgain.body.access.kind, 'expired');

  // Later date is kept when target already had a newer free week mark; and undo removes nothing.
  f2.advance(20 * DAY);
  const laterOwner = f2.browser();
  await laterOwner.signIn('later@example.test');
  assert.equal((await laterOwner.call('POST', '/account/deletion-code', {})).status, 202);
  assert.equal((await laterOwner.call('DELETE', '/account', { code: await f2.codeFor('later@example.test') })).status, 200);
  const laterUntilBefore = f2.db.prepare('SELECT ends_at FROM access_free_week_uses ORDER BY ends_at DESC LIMIT 1').get().ends_at;
  assert.equal((await b3.changeAddress('later@example.test')).status, 200);
  const laterUntilAfter = f2.db.prepare('SELECT ends_at FROM access_free_week_uses ORDER BY ends_at DESC LIMIT 1').get().ends_at;
  assert.equal(laterUntilAfter, laterUntilBefore, 'later mark date preserved');

  // Undo keeps both marks untouched.
  const undoB = f2.browser();
  assert.equal((await undoB.signIn('bob+tag@example.test')).code, 'address_changed');
  assert.equal((await undoB.call('POST', '/auth/address-undo', { code: await f2.codeFor('bob+tag@example.test') })).status, 200);
  assert.equal(f2.db.prepare('SELECT ends_at FROM access_free_week_uses ORDER BY ends_at DESC LIMIT 1').get().ends_at, laterUntilBefore);
});

test('attack 10: flooding — 5/day per account limit and 10/hr mailbox limit across accounts', async t => {
  const f = await setup(t);
  const a = f.browser();
  await a.signIn('flooder@example.test');

  for (let i = 0; i < 5; i++) {
    const res = await a.call('POST', '/account/address-code', { email: `dest${i}@example.test`, personCheck: TEST_TOKEN });
    assert.equal(res.status, 202, `attempt ${i}`);
  }
  const sixth = await a.call('POST', '/account/address-code', { email: 'dest5@example.test', personCheck: TEST_TOKEN });
  assert.equal(sixth.status, 429);
  assert.equal(sixth.code, 'rate_limit');

  // Many accounts targeting one mailbox hit the hourly mailbox limit (10/hr, 5/hr per site).
  const b1 = f.browser(), b2 = f.browser();
  await b1.signIn('u1@example.test');
  await b2.signIn('u2@example.test');
  for (let i = 0; i < 5; i++) {
    assert.equal((await b1.call('POST', '/account/address-code', { email: `shared+a${i}@example.test`, personCheck: TEST_TOKEN })).status, 202);
  }
  const siteBlocked = await b2.call('POST', '/account/address-code', { email: 'shared+b@example.test', personCheck: TEST_TOKEN });
  assert.equal(siteBlocked.status, 429);
  assert.equal(siteBlocked.code, 'rate_limit');
});

test('attack 14 & section 5: closed account without billing, deletion by either code, undo reopens, and post-14-day auto-deletion', async t => {
  const f = await setup(t);
  const present = f.browser(), old = f.browser();
  const s1 = await present.signIn('orig@example.test');
  const accountId = s1.body.user.id;
  assert.equal((await present.changeAddress('curr@example.test')).status, 200);

  // Enqueue a non-billing task to verify closing cancels it.
  const searchTask = f.app.tasks.enqueue({ ownerId: accountId, kind: 'search_intent', requestKey: 'rk-1', payload: { searchId: 's1' } });
  const runningTask = f.app.tasks.enqueue({ ownerId: accountId, kind: 'company_resolution', requestKey: 'rk-2', payload: { requestId: 'r1' } });
  f.app.tasks.claim({ workerId: 'w1', kinds: ['company_resolution'], leaseMs: 60_000, place: 'background' });

  // Request deletion code with default target ('previous'): pendingCode does NOT reveal old email!
  const defaultDel = await present.call('POST', '/account/deletion-code', {});
  assert.equal(defaultDel.status, 202);
  assert.deepEqual(defaultDel.body, { requested: true, target: 'previous' });
  const sessWithPending = await present.session();
  assert.equal(sessWithPending.body.authentication.pendingCode.purpose, 'delete_account');
  assert.equal(sessWithPending.body.authentication.pendingCode.email, null, 'old email not exposed in pendingCode');
  assert.equal(sessWithPending.body.authentication.pendingCode.target, 'previous');

  // Advance 3 days, then request deletion code to 'current' ("I can no longer read that mailbox").
  f.advance(3 * DAY);
  const currDel = await present.call('POST', '/account/deletion-code', { target: 'current' });
  assert.equal(currDel.status, 202);
  assert.deepEqual(currDel.body, { requested: true, target: 'current' });
  const currCode = await f.codeFor('curr@example.test');

  // DELETE /account with present-address code closes the account instead of deleting!
  const closedAt = f.now();
  const deleteAt = AT + UNDO_MS; // 14 days from change, NOT from close!
  const closeRes = await present.call('DELETE', '/account', { code: currCode });
  assert.equal(closeRes.status, 200);
  assert.deepEqual(closeRes.body, {
    deleted: false,
    closed: true,
    closedAt: new Date(closedAt).toISOString(),
    deleteAt: new Date(deleteAt).toISOString(),
  });

  // Session ended at once; unclaimed task deleted; running task cancelled.
  assert.equal((await present.session()).body.user, null);
  assert.equal(f.app.tasks.get(accountId, searchTask.id), null);
  assert.equal(f.app.tasks.get(accountId, runningTask.id).status, 'cancelled');

  // Notices sent to BOTH old and present addresses with exact dates!
  await f.deliverNotices();
  const closedOld = f.sentNotices.find(m => m.email === 'orig@example.test' && m.text.includes('closed'));
  const closedPresent = f.sentNotices.find(m => m.email === 'curr@example.test' && m.text.includes('closed'));
  assert.ok(closedOld && closedPresent);
  assert.match(closedOld.text, /closed on 4 December 2026 and will be deleted on 15 December 2026/);
  assert.match(closedPresent.text, /closed on 4 December 2026 and will be deleted on 15 December 2026/);
  assert.equal(closedOld.text.includes('curr@example.test'), false);
  assert.equal(closedPresent.text.includes('orig@example.test'), false);

  // Signing in with present address returns 409 account_closed and cannot reopen.
  const presentSignIn = await present.signIn('curr@example.test');
  assert.equal(presentSignIn.status, 409);
  assert.equal(presentSignIn.code, 'account_closed');
  assert.equal(presentSignIn.body.error.closedAt, new Date(closedAt).toISOString());
  assert.equal(presentSignIn.body.error.deleteAt, new Date(deleteAt).toISOString());
  assert.equal((await present.call('POST', '/auth/address-undo', { code: await f.codeFor('curr@example.test') })).code, 'address_change_expired');

  // Signing in with old address 1ms before 14 days end gets 409 address_changed WITH closedAt and undoUntil.
  f.setTime(deleteAt - 1);
  const oldSignIn = await old.signIn('orig@example.test');
  assert.equal(oldSignIn.status, 409);
  assert.equal(oldSignIn.code, 'address_changed');
  assert.equal(oldSignIn.body.error.closedAt, new Date(closedAt).toISOString());
  assert.equal(oldSignIn.body.error.undoUntil, new Date(deleteAt).toISOString());
  const oldCode = await f.codeFor('orig@example.test');

  // At exact deleteAt (now === undo_until, 1ms later while code is still live): undo is REFUSED!
  f.setTime(deleteAt);
  const lateUndo = await old.call('POST', '/auth/address-undo', { code: oldCode });
  assert.equal(lateUndo.status, 409);
  assert.equal(lateUndo.code, 'account_closed');

  // Cleanup deletes the closed account immediately (no billing), and two cleanups in a row are safe.
  f.app.auth.cleanup();
  f.app.auth.cleanup();
  assert.deepEqual(scanDatabase(f.db, [accountId, 'orig@example.test', 'curr@example.test']), []);
});

test('attack 14: closed account with Stripe billing — stops renewal, blocks resume, expires checkout, handles late payment, survives Stripe outage and deletes after proof', async t => {
  const f = await setup(t, { stripe: true });
  const api = f.app.services.find(s => s.stripeBilling);
  const state = {
    customer: null, checkouts: [], subscription: null, invoice: null, intent: null, charge: null,
    calls: [], unavailable: false, paidOnExpire: false,
  };
  const list = data => ({ object: 'list', has_more: false, data });
  const weekly = currentPrice('weekly', PRICES);
  const price = {
    id: 'price_weekly', object: 'price', livemode: false, active: true, type: 'recurring', billing_scheme: 'per_unit',
    unit_amount: weekly.amount, currency: weekly.currency, lookup_key: weekly.lookupKey,
    custom_unit_amount: null, transform_quantity: null,
    recurring: { interval: weekly.interval, interval_count: 1, usage_type: 'licensed', trial_period_days: null },
  };
  const called = name => { state.calls.push(name); if (state.unavailable) throw Object.assign(new Error('stripe down'), { code: 'provider_unavailable' }); };
  const markPaid = () => {
    const ref = state.customer.metadata.justup_reference, sec = Math.floor(f.now() / 1000);
    state.subscription = {
      id: 'sub_Closed', object: 'subscription', livemode: false, customer: 'cus_Closed',
      metadata: { justup_reference: ref }, collection_method: 'charge_automatically', status: 'active',
      cancel_at_period_end: false, latest_invoice: 'in_Closed',
      items: list([{ id: 'si_1', object: 'subscription_item', subscription: 'sub_Closed', quantity: 1, price, current_period_start: sec - 10, current_period_end: sec + 604790 }]),
    };
    state.invoice = {
      id: 'in_Closed', object: 'invoice', livemode: false, customer: 'cus_Closed', status: 'paid', currency: weekly.currency,
      collection_method: 'charge_automatically', billing_reason: 'subscription_create',
      parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_Closed' } },
      amount_due: weekly.amount, amount_paid: weekly.amount, amount_remaining: 0, pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
      lines: list([{ id: 'il_1', object: 'line_item', livemode: false, quantity: 1, amount: weekly.amount, currency: weekly.currency,
        parent: { type: 'subscription_item_details', subscription_item_details: { subscription: 'sub_Closed', subscription_item: 'si_1', proration: false } },
        pricing: { type: 'price_details', price_details: { price: price.id } }, period: { start: sec - 10, end: sec + 604790 } }]),
      payments: list([{ id: 'inpay_1', object: 'invoice_payment', livemode: false, status: 'paid', invoice: 'in_Closed', amount_paid: weekly.amount, currency: weekly.currency, payment: { type: 'payment_intent', payment_intent: 'pi_Closed' } }]),
    };
    state.intent = { id: 'pi_Closed', object: 'payment_intent', livemode: false, customer: 'cus_Closed', status: 'succeeded', currency: weekly.currency, amount: weekly.amount, amount_received: weekly.amount, latest_charge: 'ch_Closed' };
    state.charge = { id: 'ch_Closed', object: 'charge', livemode: false, customer: 'cus_Closed', payment_intent: 'pi_Closed', currency: weekly.currency, amount: weekly.amount, amount_captured: weekly.amount, amount_refunded: 0, paid: true, captured: true, refunded: false, disputed: false, status: 'succeeded' };
    if (state.checkouts[0]) { state.checkouts[0].status = 'complete'; state.checkouts[0].subscription = 'sub_Closed'; }
  };
  const client = {
    async lookupActivePrice() { called('price'); return list([structuredClone(price)]); },
    async createCustomer(ref) { called('customer-create'); state.customer = { id: 'cus_Closed', object: 'customer', livemode: false, metadata: { justup_reference: ref } }; return structuredClone(state.customer); },
    async retrieveCustomer() { called('customer-read'); return structuredClone(state.customer); },
    async createCheckout(fields) {
      called('checkout-create');
      const value = { id: `cs_test_C${state.checkouts.length}`, object: 'checkout.session', livemode: false, mode: 'subscription', status: 'open',
        customer: fields.customer, client_reference_id: fields.client_reference_id, metadata: { justup_reference: fields['metadata[justup_reference]'] },
        expires_at: Number(fields.expires_at), url: `https://checkout.stripe.com/c/pay/cs_test_C${state.checkouts.length}#s`, subscription: null };
      state.checkouts.unshift(value); return structuredClone(value);
    },
    async retrieveCheckout(id) { called('checkout-read'); return structuredClone(state.checkouts.find(c => c.id === id)); },
    async retrievePortalConfiguration() { called('portal-config'); return { id: 'bpc_ChangeAddr', object: 'billing_portal.configuration', livemode: false, active: true, ...portalFields(ORIGIN) }; },
    async retrieveSubscription() { called('sub-read'); return structuredClone(state.subscription); },
    async retrieveInvoice() { called('inv-read'); return structuredClone(state.invoice); },
    async retrievePaymentIntent() { called('pi-read'); return structuredClone(state.intent); },
    async retrieveCharge() { called('ch-read'); return structuredClone(state.charge); },
    async listOpenCheckouts() { called('checkout-list'); return list(structuredClone(state.checkouts.filter(c => c.status === 'open'))); },
    async listLiveSubscriptions() { called('sub-list'); return list(state.subscription && state.subscription.status !== 'canceled' ? [structuredClone(state.subscription)] : []); },
    async expireCheckout(id) {
      called('checkout-expire');
      if (state.paidOnExpire) { markPaid(); throw Object.assign(new Error('already paid'), { code: 'provider_unavailable' }); }
      const item = state.checkouts.find(c => c.id === id);
      item.status = 'expired'; return structuredClone(item);
    },
    async setRenewal(id, renews) { called(`set-renewal:${renews}`); state.subscription.cancel_at_period_end = !renews; return structuredClone(state.subscription); },
    async setCardsOnly() { called('cards-only'); state.subscription.payment_settings = { payment_method_types: ['card'] }; return structuredClone(state.subscription); },
    async listUnpaidInvoices() { called('inv-list'); return list([]); },
    async cancelSubscription() { called('sub-cancel'); state.subscription.status = 'canceled'; return structuredClone(state.subscription); },
  };
  const queue = createStripeBillingRunner({
    db: f.db, tasks: f.app.tasks, now: f.now, client,
    config: { ...f.config, stripeBilling: { mode: 'test', accountId: 'acct_ChangeAddr', portalConfigurationId: 'bpc_ChangeAddr', origin: ORIGIN, apiKey: 'rk_test_Synthetic' } },
  });
  const settleBilling = async () => {
    api.refreshAvailability();
    for (let i = 0; i < 20; i++) {
      queue.scheduleChecks();
      const task = f.app.tasks.claim({ workerId: 'w', kinds: queue.kinds, leaseMs: 90_000 });
      if (!task) return;
      const result = await queue.runTask(task);
      const done = f.app.tasks.complete(task.id, task.leaseToken, { status: result.status, errorCode: result.errorCode ?? null, output: result.output ?? null });
      if (done) queue.taskFinished(task);
    }
    throw new Error('billing queue did not settle');
  };

  // Sign in, start a Checkout, leave it OPEN, change address, then close account while Checkout gets paid during expiry!
  const b = f.browser(), old = f.browser();
  const s1 = await b.signIn('payer@example.test');
  const accountId = s1.body.user.id;
  endFreeWeek(f.db, accountId);
  assert.equal((await b.call('POST', '/account/billing/checkout', { plan: 'weekly', requestKey: 'ck-1' })).status, 202);
  await settleBilling();
  assert.equal(state.checkouts[0].status, 'open');

  // Change address -> response reports hasStripeCustomer: true.
  const changed = await b.changeAddress('payer-new@example.test');
  assert.equal(changed.status, 200);
  assert.equal(changed.body.hasStripeCustomer, true);

  // Close account via current address -> sets cancel_requested=1 (NOT closing_revision!), expires open Checkout.
  // Here simulate a payment slipping through right as expiry is attempted: renewal is stopped immediately!
  state.paidOnExpire = true;
  assert.equal((await b.call('POST', '/account/deletion-code', { target: 'current' })).status, 202);
  const closed = await b.call('DELETE', '/account', { code: await f.codeFor('payer-new@example.test') });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.closed, true);
  assert.equal(f.db.prepare('SELECT closing_revision, cancel_requested FROM justup_billing_accounts WHERE account_id=?').get(accountId).closing_revision, 0);
  assert.equal(f.db.prepare('SELECT cancel_requested FROM justup_billing_accounts WHERE account_id=?').get(accountId).cancel_requested, 1);

  await settleBilling();
  assert.ok(state.calls.includes('checkout-expire'));
  assert.equal(state.subscription.cancel_at_period_end, true, 'late checkout payment had its renewal stopped automatically');

  // Now test undo of a closed account: renewal stays ended (cancel_requested is NOT cleared on undo!).
  // First simulate cancel_requested still pending, undo, and verify cancel_requested stays 1.
  f.db.prepare('UPDATE justup_billing_accounts SET cancel_requested=1 WHERE account_id=?').run(accountId);
  assert.equal((await old.signIn('payer@example.test')).code, 'address_changed');
  const undone = await old.call('POST', '/auth/address-undo', { code: await f.codeFor('payer@example.test') });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.wasClosed, true);
  assert.equal(f.db.prepare('SELECT cancel_requested FROM justup_billing_accounts WHERE account_id=?').get(accountId).cancel_requested, 1, 'undo does not clear cancel_requested');

  // Test "Resume" pressed just before closing: closing cancels pending resume_renewal and sets cancel_requested=1.
  assert.equal((await old.changeAddress('payer-again@example.test')).status, 200);
  assert.equal((await old.call('POST', '/account/billing/resume-renewal', { requestKey: 'res-1' })).status, 202);
  // Immediately close BEFORE the resume task runs!
  assert.equal((await old.call('POST', '/account/deletion-code', { target: 'current' })).status, 202);
  assert.equal((await old.call('DELETE', '/account', { code: await f.codeFor('payer-again@example.test') })).body.closed, true);
  await settleBilling();
  assert.equal(state.subscription.cancel_at_period_end, true, 'pending resume_renewal did not re-enable renewal after close');

  // Advance past 14 days while Stripe is DOWN: account stays closed, cannot be undone, not deleted yet!
  f.advance(UNDO_MS);
  f.setStripeAvailable(false);
  f.app.auth.cleanup();
  assert.equal(f.db.prepare('SELECT count(*) n FROM auth_accounts WHERE id=?').get(accountId).n, 1);
  assert.equal(f.db.prepare('SELECT closing_revision FROM justup_billing_accounts WHERE account_id=?').get(accountId).closing_revision, 0);

  // Stripe comes back: cleanup starts ordinary termination (closing_revision=1), runner proves termination, maintenance finishes deletion!
  f.setStripeAvailable(true);
  f.app.auth.cleanup();
  assert.equal(f.db.prepare('SELECT closing_revision FROM justup_billing_accounts WHERE account_id=?').get(accountId).closing_revision, 1);
  await settleBilling();
  api.cleanup();
  assert.deepEqual(api.terminatedAccounts(), [accountId]);
  assert.equal(f.app.auth.finishDeletion(accountId), true);
  assert.equal(state.subscription.status, 'canceled');
  assert.deepEqual(scanDatabase(f.db, [accountId, 'payer@example.test', 'payer-again@example.test']), []);
});

test('attack 14 regression: transient expireCheckout failure on a closed account retries instead of marking expired, and stalled closing_revision does not starve other expired closed accounts', async t => {
  const f = await setup(t, { stripe: true });
  const api = f.app.services.find(s => s.stripeBilling);
  const openSession = {
    id: 'cs_test_LostId', object: 'checkout.session', livemode: false, mode: 'subscription', status: 'open',
    customer: 'cus_Retry', client_reference_id: 'ref-retry', metadata: { justup_reference: 'ref-retry' },
    expires_at: Math.floor((AT + 1800_000) / 1000), url: 'https://checkout.stripe.com/c/pay/cs_test_LostId#s', subscription: null,
  };
  let failExpire = true;
  const list = data => ({ object: 'list', has_more: false, data });
  const client = {
    async listOpenCheckouts() { return list(openSession.status === 'open' ? [structuredClone(openSession)] : []); },
    async listLiveSubscriptions() { return list([]); },
    async retrieveCheckout(id) { assert.equal(id, openSession.id); return structuredClone(openSession); },
    async expireCheckout(id) {
      assert.equal(id, openSession.id);
      if (failExpire) throw Object.assign(new Error('transient stripe outage'), { code: 'provider_unavailable' });
      openSession.status = 'expired';
      return structuredClone(openSession);
    },
  };
  const queue = createStripeBillingRunner({
    db: f.db, tasks: f.app.tasks, now: f.now, client,
    config: { ...f.config, stripeBilling: { mode: 'test', accountId: 'acct_ChangeAddr', portalConfigurationId: 'bpc_ChangeAddr', origin: ORIGIN, apiKey: 'rk_test_Synthetic' } },
  });
  const runOneBillingTask = async () => {
    api.refreshAvailability();
    queue.scheduleChecks();
    const task = f.app.tasks.claim({ workerId: 'w', kinds: queue.kinds, leaseMs: 90_000 });
    assert.ok(task, 'expected scheduled billing check');
    const result = await queue.runTask(task);
    f.app.tasks.complete(task.id, task.leaseToken, { status: result.status, errorCode: result.errorCode ?? null, output: result.output ?? null });
    return result;
  };

  // Seed a closed account with an ambiguous lost-response checkout (resource_id IS NULL, resource_kind='checkout').
  const b = f.browser();
  const s1 = await b.signIn('lost-ck@example.test');
  const id = s1.body.user.id;
  f.db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,customer_id,locale,policy_key,current_checkout_operation_id) VALUES(?,'ref-retry','cus_Retry','en','pol','op-lost')").run(id);
  f.db.prepare("INSERT INTO justup_billing_operations(id,account_id,kind,request_key,input_hash,plan,locale,policy_key,configuration_hash,created_at,updated_at,status,resource_kind) VALUES('op-lost',?,'checkout','rk','ih','weekly','en','pol','ch',?,?,'ambiguous','checkout')").run(id, AT, AT);
  assert.equal((await b.changeAddress('lost-ck-new@example.test')).status, 200);
  assert.equal((await b.call('POST', '/account/deletion-code', { target: 'current' })).status, 202);
  assert.equal((await b.call('DELETE', '/account', { code: await f.codeFor('lost-ck-new@example.test') })).body.closed, true);

  // First attempt: expireCheckout fails while session.status === 'open' -> task MUST fail, NOT mark expired_checkout, and schedule retry!
  const first = await runOneBillingTask();
  assert.equal(first.status, 'failed');
  assert.equal(f.db.prepare("SELECT resource_kind FROM justup_billing_operations WHERE id='op-lost'").get().resource_kind, 'checkout');
  const nextCheck = f.db.prepare('SELECT next_check_at FROM justup_billing_accounts WHERE account_id=?').get(id).next_check_at;
  assert.ok(nextCheck > f.now(), 'retry check must remain scheduled while checkout is open');

  // Once Stripe recovers, the retry expires the open checkout and marks it expired_checkout!
  failExpire = false;
  f.setTime(nextCheck);
  const second = await runOneBillingTask();
  assert.equal(second.status, 'succeeded');
  assert.equal(openSession.status, 'expired');
  assert.equal(f.db.prepare("SELECT resource_kind FROM justup_billing_operations WHERE id='op-lost'").get().resource_kind, 'expired_checkout');

  // Also verify stalled closing_revision=1 accounts do not starve other expired closed accounts past the 32-row batch!
  for (let i = 0; i < 33; i++) {
    const stalled = f.app.auth.signIn({ email: `stalled-${i}@example.test` }).account.id;
    f.db.prepare('INSERT INTO auth_address_changes(id,account_id,old_email,changed_at,undo_until,closed_at) VALUES(?,?,?,?,?,?)')
      .run(randomUUID(), stalled, `stalled-old-${i}@example.test`, AT, AT + 1000 + i, AT + 10);
    f.db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key,closing_revision) VALUES(?,?, 'en','pol',1)")
      .run(stalled, `ref-stalled-${i}`);
  }
  const victim = f.app.auth.signIn({ email: 'starved-victim@example.test' }).account.id;
  f.db.prepare('INSERT INTO auth_address_changes(id,account_id,old_email,changed_at,undo_until,closed_at) VALUES(?,?,?,?,?,?)')
    .run(randomUUID(), victim, 'starved-old@example.test', AT, AT + 5000, AT + 10);
  f.setTime(AT + 10_000);
  f.app.auth.cleanup();
  assert.equal(f.db.prepare('SELECT count(*) n FROM auth_accounts WHERE id=?').get(victim).n, 0, 'non-stalled expired closed account must not be starved');
});

test('attack 11 & section 6: restore replay covers every row of section 6 table, second change, undo-of-closed, rollback, and double cycle', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'justup-ca-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const livePath = databaseFile(join(dir, 'live.sqlite'), { now: () => AT });
  const journalPath = deletionJournalPath(livePath);

  const f = await setup(t, { dbPath: livePath });
  const backup = name => {
    const path = join(dir, `${name}.sqlite`);
    f.db.prepare('VACUUM INTO ?').run(path);
    return path;
  };
  const restoreCopy = async (path) => {
    const prepared = await prepareRestoredDatabase({ dbPath: path, journalPath, plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt, now: f.now });
    const db = new DatabaseSync(path, { readOnly: true });
    t.after(() => db.close());
    return { prepared, db };
  };

  // Create 5 test accounts for each row of section 6!
  const a1 = f.browser(), a2 = f.browser(), a3 = f.browser(), a4 = f.browser(), a5 = f.browser(), a6 = f.browser();
  const id1 = (await a1.signIn('row1-old@example.test')).body.user.id;
  const id2 = (await a2.signIn('row2-old@example.test')).body.user.id;
  const id3 = (await a3.signIn('row3-old@example.test')).body.user.id;
  const id4 = (await a4.signIn('row4-old@example.test')).body.user.id;
  const id5 = (await a5.signIn('row5-old@example.test')).body.user.id;
  const id6 = (await a6.signIn('row6-old@example.test')).body.user.id;
  // Give a4 a billing account to verify cancel_requested is set on replay too!
  f.db.prepare("INSERT INTO justup_billing_accounts(account_id,billing_reference,locale,policy_key) VALUES(?,'ref-4','en','p')").run(id4);

  const bBeforeAll = backup('before-all');

  // Change addresses for all 6 accounts.
  assert.equal((await a1.changeAddress('row1-new@example.test')).status, 200);
  assert.equal((await a2.changeAddress('row2-new@example.test')).status, 200);
  assert.equal((await a3.changeAddress('row3-new@example.test')).status, 200);
  assert.equal((await a4.changeAddress('row4-new@example.test')).status, 200);
  assert.equal((await a5.changeAddress('row5-new@example.test')).status, 200);
  assert.equal((await a6.changeAddress('row6-new@example.test')).status, 200);

  const bAfterChanges = backup('after-changes');

  // Row 3: a3 undoes, THEN performs a second change!
  const u3 = f.browser();
  assert.equal((await u3.signIn('row3-old@example.test')).code, 'address_changed');
  assert.equal((await u3.call('POST', '/auth/address-undo', { code: await f.codeFor('row3-old@example.test') })).status, 200);
  assert.equal((await u3.changeAddress('row3-second@example.test')).status, 200);
  const bAfterA3Second = backup('after-a3-second');

  // Row 4: a4 closes (from present address).
  assert.equal((await a4.call('POST', '/account/deletion-code', { target: 'current' })).status, 202);
  assert.equal((await a4.call('DELETE', '/account', { code: await f.codeFor('row4-new@example.test') })).body.closed, true);

  // Row 5: a5 closes, backup taken while closed, then a5 undoes!
  assert.equal((await a5.call('POST', '/account/deletion-code', { target: 'current' })).status, 202);
  assert.equal((await a5.call('DELETE', '/account', { code: await f.codeFor('row5-new@example.test') })).body.closed, true);
  const bWhileA5Closed = backup('while-a5-closed');

  const u5 = f.browser();
  assert.equal((await u5.signIn('row5-old@example.test')).code, 'address_changed');
  assert.equal((await u5.call('POST', '/auth/address-undo', { code: await f.codeFor('row5-old@example.test') })).status, 200);

  // Row 6: a6 closes, backup taken while closed, then a6 undoes, changes again, and closes AGAIN!
  assert.equal((await a6.call('POST', '/account/deletion-code', { target: 'current' })).status, 202);
  assert.equal((await a6.call('DELETE', '/account', { code: await f.codeFor('row6-new@example.test') })).body.closed, true);
  const bWhileA6Closed1 = backup('while-a6-closed-1');
  const u6 = f.browser();
  assert.equal((await u6.signIn('row6-old@example.test')).code, 'address_changed');
  assert.equal((await u6.call('POST', '/auth/address-undo', { code: await f.codeFor('row6-old@example.test') })).status, 200);
  assert.equal((await u6.changeAddress('row6-new2@example.test')).status, 200);
  assert.equal((await u6.call('POST', '/account/deletion-code', { target: 'current' })).status, 202);
  assert.equal((await u6.call('DELETE', '/account', { code: await f.codeFor('row6-new2@example.test') })).body.closed, true);

  // Also test rolled-back undo of closed a4: journal writes {kept} for change and restores address_closing!
  assert.throws(() => f.app.auth.undoAddressChange({ email: 'row4-old@example.test' }, {
    afterAuthenticated: () => { throw new Error('synthetic rollback'); },
  }), /synthetic rollback/);
  await nextTurn();
  assert.ok(f.db.prepare('SELECT closed_at FROM auth_address_changes WHERE account_id=?').get(id4).closed_at != null);

  await f.close();

  // Verify NO email addresses leaked into deletion journal!
  const journalText = readFileSync(journalPath, 'utf8');
  assert.equal(journalText.includes('example.test'), false, 'journal contains no addresses');

  // Restore 1: from BEFORE all changes!
  const r1 = await restoreCopy(bBeforeAll);
  // Row 1 (only changed): old address is back.
  assert.equal(r1.db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id1).email, 'row1-old@example.test');
  assert.equal(r1.db.prepare('SELECT * FROM auth_address_changes WHERE account_id=?').get(id1), undefined);
  // Row 4 (closed after change, restored from before change): synthetic row created with old_email = restored address, undo_until = at + 14d, closed_at set, cancel_requested = 1!
  const r1Row4 = r1.db.prepare('SELECT * FROM auth_address_changes WHERE account_id=?').get(id4);
  assert.equal(r1Row4.old_email, 'row4-old@example.test');
  assert.equal(r1Row4.closed_at, AT);
  assert.equal(r1Row4.undo_until, AT + UNDO_MS);
  assert.equal(r1.db.prepare('SELECT cancel_requested FROM justup_billing_accounts WHERE account_id=?').get(id4).cancel_requested, 1);
  // Row 5 (closed then undone): {kept} cancelled closing, so a5 is OPEN with row5-old@example.test!
  assert.equal(r1.db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id5).email, 'row5-old@example.test');
  assert.equal(r1.db.prepare('SELECT * FROM auth_address_changes WHERE account_id=?').get(id5), undefined);

  // Restore 2: from AFTER all changes (before undos/closings)!
  const r2 = await restoreCopy(bAfterChanges);
  // Row 2 (only changed): stays new address with undo row intact.
  assert.equal(r2.db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id2).email, 'row2-new@example.test');
  assert.equal(r2.db.prepare('SELECT old_email, closed_at FROM auth_address_changes WHERE account_id=?').get(id2).old_email, 'row2-old@example.test');
  // Row 3 (undone): undo replayed -> back to row3-old@example.test, change row deleted!
  assert.equal(r2.db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id3).email, 'row3-old@example.test');
  assert.equal(r2.db.prepare('SELECT * FROM auth_address_changes WHERE account_id=?').get(id3), undefined);
  // Row 4 (closed): closed_at set on existing change row!
  const r2Row4 = r2.db.prepare('SELECT old_email, closed_at FROM auth_address_changes WHERE account_id=?').get(id4);
  assert.equal(r2Row4.old_email, 'row4-old@example.test');
  assert.equal(r2Row4.closed_at, AT);
  // Row 5 (closed then undone): undo replayed, closing kept -> OPEN with row5-old@example.test!
  assert.equal(r2.db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id5).email, 'row5-old@example.test');
  assert.equal(r2.db.prepare('SELECT * FROM auth_address_changes WHERE account_id=?').get(id5), undefined);

  // Restore 3: from AFTER a3's second change -> first undo entry (id=change1) MUST NOT undo change2!
  const r3 = await restoreCopy(bAfterA3Second);
  assert.equal(r3.db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id3).email, 'row3-second@example.test');
  assert.equal(r3.db.prepare('SELECT old_email FROM auth_address_changes WHERE account_id=?').get(id3).old_email, 'row3-old@example.test');

  // Restore 4: from WHILE a5 was closed -> undo replayed, a5 is OPEN with row5-old@example.test!
  const r4 = await restoreCopy(bWhileA5Closed);
  assert.equal(r4.db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id5).email, 'row5-old@example.test');
  assert.equal(r4.db.prepare('SELECT * FROM auth_address_changes WHERE account_id=?').get(id5), undefined);

  // Restore 5: from WHILE a6 was closed #1 (before undo + change2 + close2) -> undo #1 replayed AND close #2 replayed!
  const r5 = await restoreCopy(bWhileA6Closed1);
  assert.equal(r5.db.prepare('SELECT email FROM auth_accounts WHERE id=?').get(id6).email, 'row6-old@example.test');
  const r5Row6 = r5.db.prepare('SELECT old_email, closed_at FROM auth_address_changes WHERE account_id=?').get(id6);
  assert.equal(r5Row6.old_email, 'row6-old@example.test');
  assert.ok(r5Row6.closed_at != null, 'second closing replayed even after undo #1 reopened the first closing');
});

test('attack 12: zero traces of old address after 14-day expiry, after undo, and after deletion', async t => {
  const f = await setup(t);
  const b1 = f.browser(), b2 = f.browser(), b3 = f.browser();

  // Case 1: 14-day expiry removes all traces of old1@example.test.
  await b1.signIn('old1@example.test');
  assert.equal((await b1.changeAddress('new1@example.test')).status, 200);
  await f.deliverNotices();
  f.advance(UNDO_MS);
  f.app.auth.cleanup();
  assert.deepEqual(scanDatabase(f.db, ['old1@example.test']), []);

  // Case 2: undo removes all traces of new2@example.test (once notice is sent).
  await b2.signIn('old2@example.test');
  assert.equal((await b2.changeAddress('new2@example.test')).status, 200);
  await f.deliverNotices();
  const undo2 = f.browser();
  assert.equal((await undo2.signIn('old2@example.test')).code, 'address_changed');
  assert.equal((await undo2.call('POST', '/auth/address-undo', { code: await f.codeFor('old2@example.test') })).status, 200);
  await f.deliverNotices();
  assert.deepEqual(scanDatabase(f.db, ['new2@example.test']), []);

  // Case 3: immediate deletion (via previous address code) removes all traces of both addresses!
  await b3.signIn('old3@example.test');
  assert.equal((await b3.changeAddress('new3@example.test')).status, 200);
  assert.equal((await b3.call('POST', '/account/deletion-code', { target: 'previous' })).status, 202);
  assert.equal((await b3.call('DELETE', '/account', { code: await f.codeFor('old3@example.test') })).status, 200);
  assert.deepEqual(scanDatabase(f.db, ['old3@example.test', 'new3@example.test']), []);
  assert.equal(JSON.stringify(f.logs).includes('example.test'), false);
});
