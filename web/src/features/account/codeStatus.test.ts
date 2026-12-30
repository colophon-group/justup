// Which failed requests may still have been carried out by the server.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CONTACT } from '../../../policies/content.ts';
import { ApiError } from '../../api/client.ts';
import { INTERFACE_LOCALES } from '../../i18n/locales.ts';
import { translateNotice } from '../../i18n/messages.ts';
import { codeStatus, maybeDeleted, maybeDone } from './codeStatus.ts';

const error = (status: number, code: string) => new ApiError(status, code, 'Synthetic.');

test('a lost or unreadable answer may hide a finished deletion, a stated refusal does not', () => {
  for (const lost of [error(0, 'network'), error(502, 'unavailable'), error(200, 'invalid_response')]) assert.deepEqual([maybeDone(lost), maybeDeleted(lost)], [true, true]);
  for (const code of ['deletion_unavailable', 'billing_termination_unavailable', 'billing_operator_reconciliation_required']) assert.equal(maybeDeleted(error(503, code)), false);
  for (const refused of [error(400, 'code_invalid'), error(409, 'billing_termination_pending')]) assert.equal(maybeDeleted(refused), false);
});

test('a person check that fails names the contact address of the notices in every language', () => {
  const messages = { person_check_required: 'We couldn’t confirm that you’re a person. Try again.', person_check_unavailable: 'The check that you’re a person isn’t working right now. Try again in a few minutes or use another browser.' };
  for (const [code, message] of Object.entries(messages)) {
    const { text, refused } = codeStatus(new ApiError(403, code, message)); assert.equal(refused, false);
    const shown = INTERFACE_LOCALES.map(locale => translateNotice(locale, text));
    assert.equal(new Set(shown).size, INTERFACE_LOCALES.length);
    for (const line of shown) assert.ok(line.endsWith(` ${CONTACT}.`), line);
  }
});

test('address-change conflicts carry no request reference and translate in every language', () => {
  const cases: [string, string, boolean][] = [
    ['address_in_use', 'There is already an account with this address. Choose another, or delete that account first.', true],
    ['address_unchanged', 'This is already your address.', true],
    ['address_change_pending', 'Your address was changed recently. Wait until the 14-day undo period ends before changing it again.', false],
    ['address_change_expired', 'This address change can no longer be undone.', false],
    ['account_closed', 'This account is closed and will be deleted when the 14-day period ends.', false],
  ];
  for (const [code, message, expectedRefused] of cases) {
    const status = codeStatus(new ApiError(409, code, message, 'req-123'));
    assert.equal(status.refused, expectedRefused, code);
    assert.equal(status.text, message, code);
    const localized = INTERFACE_LOCALES.map(locale => translateNotice(locale, status.text));
    assert.equal(new Set(localized).size, INTERFACE_LOCALES.length, code);
  }
});
