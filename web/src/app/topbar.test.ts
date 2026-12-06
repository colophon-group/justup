import assert from 'node:assert/strict';
import test from 'node:test';
import { accountInitials, accountPlan, editionDate, editionDay } from './topbar.ts';

const day = '2026-12-06T08:30:00.000Z';

test('the edition date is long, upper-cased and ordered by the interface locale', () => {
  assert.equal(editionDate(day, 'en'), 'SUNDAY, DECEMBER 6, 2026');
  assert.equal(editionDate(day, 'de'), 'SONNTAG, 6. DEZEMBER 2026');
  assert.equal(editionDate(day, 'fr'), 'DIMANCHE 6 DÉCEMBRE 2026');
  assert.equal(editionDate(day, 'it'), 'DOMENICA 6 DICEMBRE 2026');
  assert.equal(editionDate(day, 'es'), 'DOMINGO, 6 DE DICIEMBRE DE 2026');
  assert.equal(editionDate('2026-12-06T23:59:00.000Z', 'en'), 'SUNDAY, DECEMBER 6, 2026');
  assert.equal(editionDay(day), '2026-12-06');
});

test('the plan badge follows the server access kind', () => {
  const access = (kind: string, fullAccess: boolean, legacy = false) => ({ kind, fullAccess, legacy, billingEnabled: false });
  for (const kind of ['paid', 'cancelled', 'past_due']) assert.equal(accountPlan(access(kind, true)), 'plus');
  assert.equal(accountPlan(access('free', true)), 'free-week');
  assert.equal(accountPlan(access('free', true, true)), 'welcome-month');
  assert.equal(accountPlan(access('expired', false, true)), 'free');
  for (const kind of ['free', 'expired', 'pending', 'ready', 'limited', 'guest']) assert.equal(accountPlan(access(kind, false)), 'free');
});

test('initials are the first two characters of the account name', () => {
  assert.equal(accountInitials('tester', 'en'), 'TE');
  assert.equal(accountInitials('  ivy', 'en'), 'IV');
  assert.equal(accountInitials('élodie', 'fr'), 'ÉL');
  assert.equal(accountInitials('😀x', 'en'), '😀X');
});
