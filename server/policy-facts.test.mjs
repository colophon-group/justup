// The periods the notices state (web/policies/content.ts) are the ones the server applies.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FACTS, POLICY_LOCALES } from '../web/policies/content.ts';
import { policyCopy } from '../web/policies/render.ts';
import { ADDRESS_CHANGE_UNDO_DAYS, SESSION_DAYS } from './auth.mjs';
import { DELETION_RETENTION_MS } from './deletion-journal.mjs';
import { CASE_RETENTION_MS } from './evaluation-records.mjs';
import { FREE_WEEK_RECORD_DAYS } from './free-week.mjs';
import { INTENT_CACHE_TTL_MS } from './intent.mjs';
import { KNOWN_BROWSER_TTL_MS } from './known-browser.mjs';
import { RETENTION_MS as VERDICT_RETENTION_MS } from './match-verdicts.mjs';
import { RECORD_RETENTION_MS } from './product-records.mjs';
import { CODE_TTL_MS } from './sign-in-codes.mjs';
import { DAY_MS, POSTING_RETENTION_DAYS, SOURCE_WINDOW_MS } from './store.mjs';
import { UNKNOWN_CUSTOMER_MS } from './stripe-billing.mjs';

test('the periods in the notices are the ones the server applies', () => {
  assert.equal(FACTS.sessionDays, SESSION_DAYS);
  assert.equal(FACTS.verificationMinutes * 60_000, CODE_TTL_MS);
  assert.equal(FACTS.freshDays * DAY_MS, SOURCE_WINDOW_MS);
  assert.equal(FACTS.postingRetentionDays, POSTING_RETENTION_DAYS);
  assert.equal(FACTS.verdictRetentionDays * DAY_MS, VERDICT_RETENTION_MS);
  assert.equal(FACTS.knownBrowserDays * DAY_MS, KNOWN_BROWSER_TTL_MS);
  assert.equal(FACTS.recordRetentionDays * DAY_MS, RECORD_RETENTION_MS);
  assert.equal(FACTS.caseRetentionDays * DAY_MS, CASE_RETENTION_MS);
  assert.equal(FACTS.backupAgeDays * DAY_MS, DELETION_RETENTION_MS);
  assert.equal(FACTS.addressUndoDays, ADDRESS_CHANGE_UNDO_DAYS);
  assert.equal(FACTS.freeWeekRecordDays, FREE_WEEK_RECORD_DAYS);
  assert.equal(FACTS.unknownCustomerDays * DAY_MS, UNKNOWN_CUSTOMER_MS);
  // A number leaves the list after one period, and the last copy that holds it after another.
  assert.equal(FACTS.deletionNumberDays * DAY_MS, 2 * DELETION_RETENTION_MS);
  for (const locale of POLICY_LOCALES) for (const plus of [false, true]) assert.ok(policyCopy(locale, plus)['privacy.models.interpret'].includes(` ${INTENT_CACHE_TTL_MS / 60_000} `), locale);
});
