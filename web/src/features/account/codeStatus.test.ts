// Which failed requests may still have been carried out by the server.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../../api/client.ts';
import { maybeDeleted, maybeDone } from './codeStatus.ts';

const error = (status: number, code: string) => new ApiError(status, code, 'Synthetic.');

test('a lost or unreadable answer may hide a finished deletion, a stated refusal does not', () => {
  for (const lost of [error(0, 'network'), error(502, 'unavailable'), error(200, 'invalid_response')]) assert.deepEqual([maybeDone(lost), maybeDeleted(lost)], [true, true]);
  for (const code of ['deletion_unavailable', 'billing_termination_unavailable', 'billing_operator_reconciliation_required']) assert.equal(maybeDeleted(error(503, code)), false);
  for (const refused of [error(400, 'code_invalid'), error(409, 'billing_termination_pending')]) assert.equal(maybeDeleted(refused), false);
});
