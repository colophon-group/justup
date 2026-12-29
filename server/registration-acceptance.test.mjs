// Registration acceptance at the real HTTP/SQLite boundary; no provider is used.
// Run when changing account admission, policy identity or private deletion.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { TEST_TOKEN } from './local-providers.mjs';
import { createApplication } from './main.mjs';
import { createAuth } from './auth.mjs';
import { POLICY_LOCALES, policyScopes } from './policies.mjs';
import { syntheticPolicyProof } from './policy-test-fixtures.mjs';
import { createCodeMailbox, SIGN_IN_CONFIG } from './sign-in-test-helper.mjs';
import { databaseFile } from './fixtures/database-file.mjs';

const ORIGIN = 'https://site.example.test';
const VERSION = '2026-11-01.1';
const START = Date.parse('2026-11-01T19:00:00Z');
const acceptance = (locale = 'en') => ({ usageVersion: VERSION, locale, adultAndCapable: true });

async function fixture(t, extra = {}) {
  const config = { dbPath: ':memory:', allowedOrigin: ORIGIN, ...SIGN_IN_CONFIG,
    sourceCommit: 'a'.repeat(40), buildIdentity: 'b'.repeat(64), policiesReviewed: true,
    policyVersion: VERSION, csrfSecret: 'c'.repeat(32), rateLimits: { code: 100, mutation: 100 },
    policyLocales: Object.fromEntries(POLICY_LOCALES.map(locale => {
      const suffix = locale === 'en' ? '' : `.${locale}`;
      return [locale, { privacyUrl: `${ORIGIN}/privacy${suffix}.html`, usageUrl: `${ORIGIN}/usage${suffix}.html`, version: VERSION, reviewed: true }];
    })),
    policyAssetProof: syntheticPolicyProof({ origin: ORIGIN, sourceCommit: 'a'.repeat(40), version: VERSION, locales: POLICY_LOCALES }),
    ...extra.config };
  const app = await createApplication({ config, now: () => START, authFactory: extra.authFactory });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`, mailbox = createCodeMailbox({ db: app.store.db, now: () => START });
  async function guest(locale = 'en') {
    const res = await fetch(`${base}/session`, { headers: { 'X-Justup-Locale': locale } });
    const body = await res.json();
    return { body, cookie: res.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
  }
  // Requests a code with this declaration and, unless that is refused, signs in with it.
  async function signIn(email, declaration, { locale = 'en', beforeConfirm } = {}) {
    const session = await guest(locale); let cookie = session.cookie;
    const send = async (path, input) => {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie, 'X-CSRF-Token': session.body.csrfToken,
        'X-Justup-Locale': locale, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
      for (const value of res.headers.getSetCookie()) cookie += `; ${value.split(';')[0]}`;
      return { status: res.status, body: await res.json(), retryAfter: res.headers.get('retry-after') };
    };
    const requested = await send('/auth/code', { email, ...(declaration === undefined ? {} : { acceptance: declaration }), personCheck: TEST_TOKEN });
    if (requested.status !== 202) return requested;
    beforeConfirm?.();
    return send('/auth/session', { code: await mailbox.codeFor(email) });
  }
  return { app, config, mailbox, signIn };
}

test('a code request requires affirmative current-version adult/capacity acceptance and stores nothing otherwise', async t => {
  const f = await fixture(t);
  for (const declaration of [undefined, null, {}, { ...acceptance(), adultAndCapable: false },
    { ...acceptance(), adultAndCapable: 'true' },
    { ...acceptance(), locale: 'de' }, { ...acceptance(), dateOfBirth: '2000-01-01' }]) {
    const result = await f.signIn('reader@example.test', declaration);
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'invalid_input');
    for (const table of ['auth_accounts', 'auth_sessions', 'justup_sign_in_challenges']) assert.equal(f.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  }
  const stale = await f.signIn('reader@example.test', { ...acceptance(), usageVersion: 'older' });
  assert.deepEqual([stale.status, stale.body.error.code], [409, 'terms_acceptance_required']);
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM justup_sign_in_challenges').get().n, 0);
  await f.mailbox.mailer.sendPending(); assert.equal(f.mailbox.mails.length, 0);
});

test('sign-up is limited per network by the hour; refused declarations do not count and sign-in stays open', async t => {
  const f = await fixture(t, { config: { rateLimits: { code: 100, signup: 2 } } });
  for (let index = 0; index < 3; index++) assert.equal((await f.signIn('reader-one@example.test')).status, 400);
  for (const name of ['reader-one', 'reader-two']) assert.equal((await f.signIn(`${name}@example.test`, acceptance())).status, 201);
  const refused = await f.signIn('reader-three@example.test', acceptance());
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error.code, 'rate_limit');
  assert.equal(refused.retryAfter, '3600');
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM auth_accounts').get().n, 2);
  assert.equal((await f.signIn('reader-one@example.test', acceptance())).status, 200);
});

test('all five locales bind acceptance to exact admitted notice bytes and a new account has its free week', async t => {
  const f = await fixture(t);
  for (const locale of POLICY_LOCALES) {
    const result = await f.signIn(`reader-${locale}@example.test`, acceptance(locale), { locale });
    assert.equal(result.status, 201);
    assert.equal(result.body.access.kind, 'free');
    assert.equal(result.body.access.fullAccess, true);
    const row = f.app.store.db.prepare('SELECT * FROM auth_terms_acceptances WHERE account_id=?').get(result.body.user.id);
    assert.equal(row.accepted_at, START);
    assert.equal(row.usage_version, VERSION);
    assert.equal(row.locale, locale);
    assert.equal(row.reviewed_locale, locale);
    assert.equal(row.adult_and_capable, 1);
    assert.deepEqual(JSON.parse(row.policy_scope_json), policyScopes(f.config)[locale]);
    assert.equal(JSON.stringify(result.body).includes('adult_and_capable'), false);
  }
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM access_free_periods').get().n, POLICY_LOCALES.length);
});

test('a later sign-in adds the acceptance of a new version and keeps the first one of each', async t => {
  const f = await fixture(t), email = 'reader@example.test', next = '2027-01-01.1';
  const rows = () => f.app.store.db.prepare('SELECT * FROM auth_terms_acceptances ORDER BY accepted_at,rowid').all();
  assert.equal((await f.signIn(email, acceptance())).status, 201);
  const [first] = rows();
  assert.equal((await f.signIn(email, acceptance('de'), { locale: 'de' })).status, 200);
  assert.deepEqual(rows(), [first], 'the same version again changes nothing');
  for (const entry of [...Object.values(f.config.policyLocales), ...Object.values(f.config.policyAssetProof.locales)]) entry.version = next;
  assert.equal((await f.signIn(email, acceptance())).status, 409, 'the old version is no longer accepted');
  assert.equal((await f.signIn(email, { ...acceptance('fr'), usageVersion: next }, { locale: 'fr' })).status, 200);
  assert.deepEqual(rows()[0], first);
  assert.deepEqual(rows().map(row => [row.usage_version, row.locale]), [[VERSION, 'en'], [next, 'fr']]);
  assert.deepEqual(JSON.parse(rows()[1].policy_scope_json), policyScopes(f.config).fr);
});

test('notices replaced between the code request and its confirmation ask for a new code', async t => {
  const f = await fixture(t);
  const result = await f.signIn('reader@example.test', acceptance(), { beforeConfirm: () => { f.config.policyAssetProof.locales.en.usageSha256 = 'e'.repeat(64); } });
  assert.equal(result.status, 410);
  assert.equal(result.body.error.code, 'code_expired');
  for (const table of ['auth_accounts', 'auth_sessions', 'auth_terms_acceptances']) {
    assert.equal(f.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  }
});

test('a release that keeps the notices keeps the codes that are waiting', async t => {
  const f = await fixture(t);
  const result = await f.signIn('reader@example.test', acceptance(), { beforeConfirm: () => {
    f.config.sourceCommit = f.config.policyAssetProof.sourceCommit = 'd'.repeat(40); f.config.policyAssetProof.assetsSha256 = 'e'.repeat(64);
  } });
  assert.equal(result.status, 201);
});

test('a failed synchronous handoff rolls back the account, acceptance and session together', async t => {
  const f = await fixture(t, { authFactory: options => {
    const auth = createAuth(options);
    return { ...auth, signIn: (proof, steps) => auth.signIn(proof, { ...steps,
      afterAuthenticated: context => {
        steps.afterAuthenticated(context);
        assert.equal(options.db.prepare('SELECT count(*) n FROM auth_terms_acceptances').get().n, 1);
        throw Object.assign(new Error('Synthetic handoff failure.'), { code: 'dependency_unavailable', status: 503 });
      } }) };
  } });
  const result = await f.signIn('reader@example.test', acceptance());
  assert.equal(result.status, 503);
  for (const table of ['auth_accounts', 'auth_sessions', 'auth_terms_acceptances']) {
    assert.equal(f.app.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  }
});

test('an approved fallback stores both requested language and the actual reviewed notice language', async t => {
  const f = await fixture(t);
  f.config.policyLocales.de.reviewed = false;
  f.config.policyFallbacks = { de: 'en' };
  const result = await f.signIn('fallback-reader@example.test', acceptance('de'), { locale: 'de' });
  assert.equal(result.status, 201);
  const row = f.app.store.db.prepare('SELECT * FROM auth_terms_acceptances').get();
  assert.equal(row.locale, 'de');
  assert.equal(row.reviewed_locale, 'en');
  assert.deepEqual(JSON.parse(row.policy_scope_json), policyScopes(f.config).de);
});

test('acceptance survives reopen and failed deletion; final deletion erases it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'justup-registration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const f = await fixture(t, { config: { dbPath: databaseFile(join(root, 'accounts.sqlite'), { now: () => START }) } });
  const older = f.app.auth.signIn({ email: 'older-account@example.test' });
  f.app.store.db.exec('DROP TABLE auth_terms_acceptances');
  // Existing storage acquires only the empty feature-owned table.
  createAuth({ db: f.app.store.db, config: f.config, now: () => START });
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM auth_terms_acceptances').get().n, 0);
  const result = await f.signIn('reader@example.test', acceptance());
  assert.equal(result.status, 201);
  const before = f.app.store.db.prepare('SELECT * FROM auth_terms_acceptances').get();
  const reopenedDb = new DatabaseSync(f.config.dbPath);
  t.after(() => reopenedDb.close());
  const reopened = createAuth({ db: reopenedDb, config: f.config, now: () => START });
  assert.deepEqual(reopenedDb.prepare('SELECT * FROM auth_terms_acceptances').get(), before);
  assert.deepEqual(f.app.store.db.prepare('SELECT * FROM auth_terms_acceptances').get(), before);
  assert.equal(f.app.store.db.prepare('SELECT * FROM auth_terms_acceptances WHERE account_id=?').get(older.account.id), undefined);
  reopened.invalidateAllSessions();
  assert.deepEqual(f.app.store.db.prepare('SELECT * FROM auth_terms_acceptances').get(), before);
  const owner = f.app.auth.signIn({ email: 'reader@example.test' });
  const failingDelete = createAuth({ db: f.app.store.db, config: f.config, now: () => START,
    deleteAccountData: accountId => {
      f.app.store.db.prepare('DELETE FROM auth_terms_acceptances WHERE account_id=?').run(accountId);
      throw new Error('Synthetic synchronous deletion failure.');
    } });
  await assert.rejects(failingDelete.deleteAccount(owner.token), /Synthetic synchronous deletion failure/);
  assert.deepEqual(f.app.store.db.prepare('SELECT * FROM auth_terms_acceptances').get(), before);
  assert.ok(f.app.auth.session(owner.token));
  await f.app.auth.deleteAccount(owner.token);
  assert.equal(f.app.store.db.prepare('SELECT count(*) n FROM auth_terms_acceptances').get().n, 0);
});
