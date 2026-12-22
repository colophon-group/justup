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
