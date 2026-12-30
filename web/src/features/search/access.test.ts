import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../../api/types.ts';
import { feedAccess, ghostRows } from './access.ts';

const session = (user: boolean, access: Partial<Session['access']>): Session => ({
  user: user ? { id: 'a', email: 'reader@example.test' } : null, addressChange: null, visitor: user ? null : { id: 'visitor-1', expiresAt: '2026-12-31T00:00:00.000Z' }, csrfToken: 'c',
  access: { kind: 'guest', fullAccess: false, legacy: false, billingEnabled: false, ...access }, plusOnSale: true, capabilities: {},
  authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null },
  policies: { reviewed: true, version: null, privacyUrl: null, usageUrl: null, locale: 'en', reviewedLocale: null, fallback: false },
});

test('the four access states follow the server access fields', () => {
  assert.deepEqual(feedAccess(null), { kind: 'visitor', freeWeek: false });
  assert.deepEqual(feedAccess(session(false, {})), { kind: 'visitor', freeWeek: true });
  assert.deepEqual(feedAccess(session(true, { kind: 'expired', ended: 'free_period' })), { kind: 'member', ended: 'free_period' });
  assert.deepEqual(feedAccess(session(true, { kind: 'expired', ended: 'paid' })), { kind: 'member', ended: 'paid' });
  assert.deepEqual(feedAccess(session(true, { kind: 'expired' })), { kind: 'member', ended: null });
  assert.deepEqual(feedAccess(session(true, { kind: 'pending', ended: 'paid' })), { kind: 'member', ended: null });
  assert.deepEqual(feedAccess(session(true, { kind: 'past_due' })), { kind: 'member', ended: 'payment_due' });
  const until = '2026-12-17T09:00:00.000Z';
  assert.deepEqual(feedAccess(session(true, { kind: 'free', fullAccess: true, until })), { kind: 'free-period', legacy: false, until });
  assert.deepEqual(feedAccess(session(true, { kind: 'free', fullAccess: true, legacy: true, until })), { kind: 'free-period', legacy: true, until });
  for (const kind of ['paid', 'cancelled', 'past_due']) assert.deepEqual(feedAccess(session(true, { kind, fullAccess: true, until })), { kind: 'full' });
  assert.deepEqual(feedAccess(session(true, { kind: 'free', fullAccess: true, until: null })), { kind: 'full' });
});

test('the gate shows one ghost row per hidden match, at most four', () => {
  assert.deepEqual([0, 1, 2, 4, 5, 300].map(ghostRows), [0, 1, 2, 4, 4, 4]);
});
