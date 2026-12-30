// Code sign-in for tests: a mailbox that captures what the runner would send.
import { createHash } from 'node:crypto';
import { localPersonCheck, TEST_SITE_KEY, TEST_TOKEN } from './local-providers.mjs';
import { statePlusOpening } from './plus-sales.mjs';
import { createSignInMailer } from './sign-in-codes.mjs';

const CODE_KEY = 'synthetic-sign-in-code-key-0123456789';
// Creating an account needs this key. Free access ends only after sales opened, here long before every test's clock.
export const FREE_WEEK_CONFIG = Object.freeze({ acceptPastOpening: true, freeWeekKey: 'synthetic-free-week-key-0123456789012', plusOpenedAt: '2026-01-01T00:00:00Z' });
// Application settings that let codes be requested without a runner process.
export const SIGN_IN_CONFIG = Object.freeze({ ...FREE_WEEK_CONFIG, signInCodeKey: CODE_KEY, personCheck: localPersonCheck(),
  readiness: () => ({ ready: true, runner: { ready: true, identity: 'synthetic-runner' }, capabilities: { signInCodes: true } }) });

// The header the frontend Worker adds to each request, and with which it confirms a token, for tests that call the API
// behind an ingress secret.
export const personCheckHeader = (origin, token) => ({ 'X-Justup-Person-Check': JSON.stringify({ siteKey: TEST_SITE_KEY,
  result: token === undefined ? null : { token: createHash('sha256').update(token).digest('base64url'), success: true, hostname: new URL(origin).hostname, action: 'sign_in_code' } }) });

// Waiting moves the clock, so pauses are measurable and take no time.
export function instantClock() { let at = 0; return { clock: () => at, wait: async ms => { at += ms; } }; }

export function createCodeMailbox({ db, now = Date.now, client, acceptsMail, logger, maxDaily = 1010, maxMonthly = 31_310, alertReserveDaily = 10, alertReserveMonthly = 310 }) {
  const mails = [];
  const mailer = createSignInMailer({ db, now, logger, acceptsMail, ...instantClock(), config: { codeKey: CODE_KEY, maxDaily, maxMonthly, alertReserveDaily, alertReserveMonthly },
    client: client ?? { async sendCode(mail) { mails.push(mail); return { sent: true }; } } });
  return { mails, mailer,
    // The newest code sent to an address, or to anyone.
    async codeFor(email) { await mailer.sendPending(); return mails.findLast(mail => email === undefined || mail.email === email)?.code; } };
}

// For a database that no application has opened.
export const openPlus = db => statePlusOpening({ db, plusOpenedAt: FREE_WEEK_CONFIG.plusOpenedAt });

// A new account has full access for a week. This ends it, for a test that needs an account without access.
export function endFreeWeek(db, accountId) {
  db.prepare('UPDATE access_free_periods SET started_at=1,ends_at=2 WHERE account_id=?').run(accountId);
}

// Both sign-in steps. `post(path, body)` sends JSON as one browser and returns
// { status, ... }. Returns the last reply: a refused request or the confirmation.
export async function signInWithCode({ post, mailbox, email, usageVersion, locale = 'en' }) {
  const requested = await post('/auth/code', { email, acceptance: { usageVersion, locale, adultAndCapable: true }, personCheck: TEST_TOKEN });
  return requested.status === 202 ? post('/auth/session', { code: await mailbox.codeFor(email) }) : requested;
}

// `call(method, path, body)` acts as one signed-in browser.
export async function deleteAccountWithCode({ call, mailbox }) {
  const requested = await call('POST', '/account/deletion-code', {});
  return requested.status === 202 ? call('DELETE', '/account', { code: await mailbox.codeFor() }) : requested;
}
