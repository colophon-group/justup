// What the sign-in and deletion dialogs say about their last request.
import { CONTACT } from '../../../policies/content.ts';
import { ApiError, errorText } from '../../api/client.ts';

/** What a dialog says about its last request. `refused` marks the entered address or code as the problem. */
export interface ActionStatus { text: string; refused: boolean }
export const NO_STATUS: ActionStatus = { text: '', refused: false };
export const progress = (text: string): ActionStatus => ({ text, refused: false });

/** Used-up sign-in mail: the time is formatted in the reader's language and time zone when shown. */
export const codesPausedText = (resumeAt: string) => `We can’t send more codes right now. Codes are sent again from ${resumeAt}.`;

/** A network can block the check, or refuse a person again and again. Then only a mail helps. */
const withContact = (text: string) => `${text} If it still doesn’t work, write to ${CONTACT}.`;

/** A refusal is ordinary use, so its message carries no request reference. */
export function codeStatus(error: unknown): ActionStatus {
  if (error instanceof ApiError && ['code_invalid', 'code_expired', 'email_invalid', 'address_in_use', 'address_unchanged'].includes(error.code)) return { text: error.message, refused: true };
  if (error instanceof ApiError && ['address_change_pending', 'address_changed', 'address_change_expired', 'account_closed', 'billing_termination_pending'].includes(error.code)) return progress(error.message);
  if (error instanceof ApiError && ['person_check_required', 'person_check_unavailable'].includes(error.code)) return progress(withContact(error.message));
  if (error instanceof ApiError && error.code === 'codes_paused') return progress(error.retryAfter ? codesPausedText(new Date(Date.now() + error.retryAfter * 1000).toISOString()) : error.message);
  if (error instanceof ApiError && error.code === 'rate_limit' && error.retryAfter && error.retryAfter <= 3600) return progress(`Too many tries. Try again in ${Math.ceil(error.retryAfter / 60)} min.`);
  return progress(errorText(error));
}

/** After asking for a code. Others may have used up the limit, so the message does not speak of tries. */
export const requestStatus = (error: unknown): ActionStatus => error instanceof ApiError && error.code === 'rate_limit' && error.retryAfter
  ? progress(codesPausedText(new Date(Date.now() + error.retryAfter * 1000).toISOString())) : codeStatus(error);

/** The server may have acted although no usable answer arrived. Read the session before saying more. */
export const maybeDone = (error: unknown): boolean => error instanceof ApiError && (error.status === 0 || error.status >= 500 || error.code === 'invalid_response');

/** The server's own answers that a deletion did not happen. */
const deletionRefusals = new Set(['deletion_unavailable', 'billing_termination_unavailable', 'billing_operator_reconciliation_required']);
export const maybeDeleted = (error: unknown): boolean => maybeDone(error) && !(error instanceof ApiError && deletionRefusals.has(error.code));
