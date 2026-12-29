// Lifecycle timing and in-memory principal identity; no browser, API or provider needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeSession } from '../api/decode.ts';
import type { Session } from '../api/types.ts';
import { sameReader } from '../api/sessionOwner.ts';
import { accessState, accessText } from '../features/account/accessState.ts';
import { accountSessionExpired, confirmsCredentialRecovery, expiredSessionSnapshot, keepsOwnedVisitorEditor, nextSessionDeadline, retiredVisitor, sessionBarrier, sessionDeadlineRemaining, sessionOfferChanged } from './sessionCoherence.ts';

const AT = Date.parse('2026-11-01T12:00:00Z');
const iso = (offset: number) => new Date(AT + offset).toISOString();
const wire = () => ({ user: { id: 'one', email: 'reader@example.test' }, csrfToken: 'test-csrf', serverTime: iso(0), expiresAt: iso(60_000),
  access: { kind: 'paid', fullAccess: true, billingEnabled: false, until: iso(30_000) }, plusOnSale: true, capabilities: {},
  authentication: { method: 'email_code', loginEnabled: false, codesEnabled: false, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null },
  policies: { locale: 'en', reviewedLocale: null, fallback: false, reviewed: false, version: null, privacyUrl: null, usageUrl: null } });

test('nearest deadline follows server time and includes the complete request elapsed time', () => {
  const session = decodeSession(wire());
  assert.equal(nextSessionDeadline(session, 10_000, 12_000), 28_000);
  assert.equal(expiredSessionSnapshot(session, 10_000, 40_000), true);
  assert.equal(expiredSessionSnapshot(session, 10_000, 39_999), false);
  assert.equal(nextSessionDeadline(session, 10_000, 50_000), 0);
});

test('a session read beside the page counts as changed only by its owner, access or offer', () => {
  const shown = decodeSession(wire());
  assert.equal(sessionOfferChanged(shown, decodeSession({ ...wire(), serverTime: iso(9000), expiresAt: iso(90_000), csrfToken: 'rotated' })), false);
  assert.equal(sessionOfferChanged(shown, decodeSession({ ...wire(), plusOnSale: false })), true);
  assert.equal(sessionOfferChanged(shown, decodeSession({ ...wire(), access: { ...wire().access, until: iso(60_000) } })), true);
  assert.equal(sessionOfferChanged(shown, decodeSession({ ...wire(), user: { id: 'two', email: 'other@example.test' } })), true);
});

test('a capped early wake leaves the real long-lived deadline unconsumed', () => {
  const session = decodeSession({ ...wire(), expiresAt: iso(30 * 86_400_000), access: { ...wire().access, fullAccess: false, until: null } });
  const cap = 2_147_483_647;
  assert.equal(nextSessionDeadline(session, 0, 0), cap);
  assert.equal(sessionDeadlineRemaining(session, 0, cap), 30 * 86_400_000 - cap);
  assert.equal(expiredSessionSnapshot(session, 0, cap), false);
  assert.equal(nextSessionDeadline(session, 0, cap), 30 * 86_400_000 - cap);
  assert.equal(sessionDeadlineRemaining(session, 0, 30 * 86_400_000), 0);
});

test('wire deadlines reject malformed values while nullable absent legacy fields remain compatible', () => {
  for (const patch of [{ serverTime: 'yesterday' }, { expiresAt: 'soon' }, { access: { ...wire().access, until: 123 } }])
    assert.throws(() => decodeSession({ ...wire(), ...patch }));
  const value = wire();
  assert.equal(decodeSession({ ...value, expiresAt: null }).expiresAt, null);
  const { serverTime: _clock, expiresAt: _expiry, ...legacy } = value;
  assert.equal(decodeSession(legacy).serverTime, undefined);
});

test('a renewed request token keeps the reader, and another account or visitor does not', () => {
  const account = decodeSession(wire()), renewed = (session: Session) => ({ ...session, csrfToken: 'renewed' });
  const guest = { ...account, user: null, visitor: null };
  const visitor = (id: string) => ({ ...guest, visitor: { id, expiresAt: iso(60_000) } });
  for (const session of [account, guest, visitor('one')]) assert.equal(sameReader(session, renewed(session)), true);
  // The workspace of a signed-out reader starts with their first text, perhaps in another tab.
  assert.equal(sameReader(guest, renewed(visitor('one'))), true);
  for (const [previous, next] of [[account, guest], [account, { ...account, user: { id: 'other', email: 'other@example.test' } }], [guest, account],
    [visitor('one'), account], [visitor('one'), visitor('two')], [visitor('one'), guest]] as const) assert.equal(sameReader(previous, next), false);
  assert.equal(sameReader(null, guest), false);
});

test('after a possible sign-in elsewhere only a named reader or an unchanged token keeps the page', () => {
  const account = decodeSession(wire()), guest = { ...account, user: null, visitor: null }, visitor = { ...guest, visitor: { id: 'one', expiresAt: iso(60_000) } };
  for (const session of [account, visitor]) assert.equal(sameReader(session, { ...session, csrfToken: 'renewed' }, true), true);
  assert.equal(sameReader(guest, guest, true), true); assert.equal(sameReader(guest, visitor, true), true);
  assert.equal(sameReader(guest, { ...guest, csrfToken: 'renewed' }, true), false);
  assert.equal(sameReader(guest, { ...visitor, csrfToken: 'renewed' }, true), false);
});

test('a lost credential acknowledgement is local only when the authoritative address matches', () => {
  const session = decodeSession(wire());
  assert.equal(confirmsCredentialRecovery(session, ' READER@Example.test '), true);
  assert.equal(confirmsCredentialRecovery(session, 'another@example.test'), false);
  assert.equal(confirmsCredentialRecovery(session, 'r…@example.test'), true);
  for (const other of ['a…@example.test', 'r…@example.org', '…']) assert.equal(confirmsCredentialRecovery(session, other), false);
  assert.equal(confirmsCredentialRecovery({ ...session, user: null }, 'reader@example.test'), false);
  assert.equal(confirmsCredentialRecovery(session, undefined), false);
  assert.equal(confirmsCredentialRecovery(session, 'reader@example.test', session), false);
  assert.equal(confirmsCredentialRecovery({ ...session, csrfToken: 'rotated' }, 'reader@example.test', session), true);
});

test('only an owned visitor renewal keeps editing available, never an external identity barrier', () => {
  const account = decodeSession(wire());
  const visitor = { ...account, user: null, capabilities: { visitorSearch: true } };
  assert.equal(keepsOwnedVisitorEditor(visitor, true, false), true);
  assert.equal(keepsOwnedVisitorEditor(visitor, false, false), false);
  assert.equal(keepsOwnedVisitorEditor(visitor, true, true), false);
  assert.equal(keepsOwnedVisitorEditor(account, true, false), false);
  assert.equal(keepsOwnedVisitorEditor(null, true, false), false);
  const guest = { ...visitor, visitor: null }, other = { ...visitor, visitor: { id: 'one', expiresAt: iso(60_000) } };
  assert.equal(retiredVisitor(other, guest), true);
  for (const [previous, next] of [[other, account], [other, other], [account, guest], [null, guest]] as const) assert.equal(retiredVisitor(previous, next), false);
});

test('a session check keeps content visible but inert, and hides it once its owner or access is in doubt', () => {
  const session = decodeSession(wire());
  const settled = { keepEditor: false, ownerInDoubt: false, requestStarted: 10_000, now: 12_000 };
  assert.equal(sessionBarrier(null, settled), 'open');
  assert.equal(sessionBarrier(session, settled), 'inert');
  assert.equal(sessionBarrier(session, { ...settled, ownerInDoubt: true }), 'hidden');
  assert.equal(sessionBarrier(session, { ...settled, now: 39_999 }), 'inert');
  assert.equal(sessionBarrier(session, { ...settled, now: 40_000 }), 'hidden');
  assert.equal(sessionBarrier(session, { ...settled, keepEditor: true }), 'open');
});

test('a session expired only when its own deadline has passed on the server clock and nobody is signed in', () => {
  const session = decodeSession(wire());
  const guest = (offset: number) => ({ ...session, user: null, serverTime: iso(offset) });
  assert.equal(accountSessionExpired(session, guest(60_000)), true);
  assert.equal(accountSessionExpired(session, guest(59_999)), false);
  assert.equal(accountSessionExpired(session, { ...session, serverTime: iso(60_000) }), false);
  assert.equal(accountSessionExpired(guest(0), guest(60_000)), false);
  assert.equal(accountSessionExpired(null, guest(60_000)), false);
});

test('a free week that ends in a living session is a change of access, not a lost sign-in', () => {
  const day = 86_400_000, week = { ...wire(), expiresAt: iso(30 * day), access: { kind: 'free', fullAccess: true, billingEnabled: false, until: iso(7 * day) } };
  const during = decodeSession(week);
  const after = decodeSession({ ...week, serverTime: iso(7 * day), access: { kind: 'expired', ended: 'free_period', fullAccess: false, billingEnabled: false, description: 'Your free period has ended.' } });
  assert.equal(sessionDeadlineRemaining(during, 0, 0), 7 * day); assert.equal(expiredSessionSnapshot(during, 0, 7 * day), true);
  assert.equal(accountSessionExpired(during, after), false); assert.equal(sameReader(during, after), true);
  assert.deepEqual(accessState(after), { kind: 'free-period-ended' }); assert.equal(accessText(accessState(after), true, 'en').heading, 'Free period ended');
});
