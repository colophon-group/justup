// Code sign-in for tests: a mailbox that captures what the runner would send,
// and a stand-in for suites that only need someone to be signed in.
import { createSignInMailer } from './sign-in-codes.mjs';

const CODE_KEY = 'synthetic-sign-in-code-key-0123456789';
// Application settings that let codes be requested without a runner process.
export const SIGN_IN_CONFIG = Object.freeze({ signInCodeKey: CODE_KEY,
  readiness: () => ({ ready: true, runner: { ready: true, identity: 'synthetic-runner' }, capabilities: { signInCodes: true } }) });

export function createCodeMailbox({ db, now = Date.now, client, maxDaily = 1000, maxMonthly = 1000 }) {
  const mails = [];
  const mailer = createSignInMailer({ db, now, wait: async () => {}, config: { codeKey: CODE_KEY, maxDaily, maxMonthly },
    client: client ?? { async sendCode(mail) { mails.push(mail); return { sent: true }; } } });
  return { mails, mailer, async codeFor(email) { await mailer.sendPending(); return mails.findLast(mail => mail.email === email)?.code; } };
}

// A service that takes the address itself as the code: POST /auth/session
// {code: 'reader@example.test'} signs that address in.
export const trustingSignInCodes = () => ({ signInCodes: true, available: () => true,
  request: () => ({ token: 'c'.repeat(43), expiresAt: Date.now() + 600_000 }),
  confirm: ({ code }) => ({ email: code, acceptance: null, consume() {} }) });
