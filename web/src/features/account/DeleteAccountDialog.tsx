// Account deletion, confirmed with a one-time code sent to the account's address
// (or, within 14 days of an address change, to the previous address for immediate deletion
// or to the present address to close the account until the 14 days end).
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { type ApiClient, ApiError, isAbortError } from '../../api/client.ts';
import type { DeletionCodeTarget, Session } from '../../api/types.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { deletionChanged } from '../../app/signedInBefore.ts';
import { policyDocument, reviewedPolicyLinks } from '../../i18n/policies.ts';
import { useConfirmation } from '../../shared/Confirmation.tsx';
import { Dialog, useDialogSuspended } from '../../shared/Dialog.tsx';
import { accessDate, deletionEndsSubscription } from './accessState.ts';
import { CodeField } from './CodeField.tsx';
import { codeStatus, requestStatus, maybeDeleted, NO_STATUS, progress } from './codeStatus.ts';
import { useCodeStep } from './useCodeStep.ts';
import { useLatestAction } from './useLatestAction.ts';
import { usePersonCheck } from './usePersonCheck.ts';

export interface DeleteAccountDialogProps {
  client: ApiClient;
  session: Session | null;
  open: boolean;
  onClose: () => void;
  onDeleted: () => Promise<void>;
  /** Reads the session again and resolves with it, or with null when that failed. */
  onDeletionCheck: () => Promise<Session | null>;
  onSessionRefresh: () => Promise<Session | null>;
}

export function DeleteAccountDialog({ client, session, open, onClose, onDeleted, onDeletionCheck, onSessionRefresh }: DeleteAccountDialogProps) {
  const { t, notice, locale } = useInterfaceLocale();
  const suspended = useDialogSuspended();
  const confirm = useConfirmation();
  const [code, setCode] = useState('');
  const [status, setStatus] = useState(NO_STATUS);
  const [targetMode, setTargetMode] = useState<DeletionCodeTarget>('previous');
  const { busy, begin, cancel } = useLatestAction();
  const { area, sendChecked, checkUnderWay } = usePersonCheck(client, session, setStatus);
  const requestKey = useRef(crypto.randomUUID());
  const email = session?.user?.email ?? '';
  const addressChange = session?.addressChange ?? null;
  const step = useCodeStep(session, 'delete_account', () => { setCode(''); if (!busy) setStatus(progress('That code has expired. Send a new one to continue.')); });
  const closingPath = addressChange !== null && targetMode === 'current';
  const codeSent = addressChange ? (step.active && step.target === targetMode) : step.active;
  const ending = closingPath ? null : deletionEndsSubscription(session, locale);
  const keepButton = useRef<HTMLButtonElement>(null), sendButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => { if (suspended && !checkUnderWay()) { cancel(); setStatus(NO_STATUS); } }, [suspended, cancel, checkUnderWay]);
  useLayoutEffect(() => {
    cancel();
    setStatus(NO_STATUS);
    if (open && addressChange) {
      const pending = session?.authentication.pendingCode;
      setTargetMode(pending?.purpose === 'delete_account' ? (pending.target ?? 'current') : 'previous');
    } else if (!addressChange) {
      setTargetMode('previous');
    }
  }, [open, addressChange?.changedAt, cancel]);
  // A check that is still open must not ask for a code for another account.
  useLayoutEffect(() => { cancel(); setStatus(NO_STATUS); requestKey.current = crypto.randomUUID(); step.reset(); setCode(''); setTargetMode('previous'); }, [session?.user?.id, cancel]);

  // A button loses focus while it is disabled: give it back after a failed request.
  useEffect(() => { if (open && !suspended && !busy && !codeSent && status.text) sendButton.current?.focus(); }, [open, suspended, busy, codeSent, status.text]);

  async function requestCode(sent: string, explicitTarget?: DeletionCodeTarget) {
    if (busy || !session?.user) return;
    const target = addressChange ? (explicitTarget ?? targetMode) : undefined;
    const action = begin(); setStatus(progress('Sending the code…'));
    try {
      const response = await sendChecked(
        body => client.requestDeletionCode(target ? { ...body, target } : body, action.signal),
        action.signal,
      );
      if (!action.valid()) return;
      const actualTarget = response.target ?? target ?? 'current';
      step.start(actualTarget === 'previous' ? null : email, actualTarget);
      setCode(''); setStatus(progress(sent));
    } catch (error) {
      if (!action.valid() || isAbortError(error)) return;
      if (error instanceof ApiError && error.code === 'address_change_expired') await onSessionRefresh();
      setStatus(requestStatus(error));
    } finally { action.finish(); }
  }
  function switchToCurrentMailbox() {
    if (busy || !session?.user || !addressChange) return;
    setTargetMode('current');
    step.reset();
    setCode('');
    void requestCode('', 'current');
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!codeSent) { await requestCode(''); return; }
    if (busy || !session?.user) return;
    const action = begin(); setStatus(progress(closingPath ? 'Closing your account…' : 'Deleting your account…')); deletionChanged('sent');
    try {
      const result = await client.deleteAccount(code, requestKey.current, action.signal);
      deletionChanged('deleted');
      if (!action.valid()) return;
      onClose();
      if (result.closed) confirm('Your account is closed and will be deleted on {date}.', { date: accessDate(result.deleteAt, locale) });
      else confirm('Your account has been deleted.');
      await onDeleted();
    } catch (error) {
      // A deletion that finishes later stays sent: the first signed-out session after it settles the mark.
      const finishesLater = error instanceof ApiError && error.code === 'billing_termination_pending';
      if (!isAbortError(error) && !maybeDeleted(error) && !finishesLater) deletionChanged('refused');
      if (!action.valid() || isAbortError(error)) return;
      if (maybeDeleted(error)) {
        // The session tells whether it worked. Asking again would end in a refusal that reads as an expired one.
        const current = await onDeletionCheck();
        if (current && !current.user) {
          if (closingPath && addressChange) confirm('Your account is closed and will be deleted on {date}.', { date: accessDate(addressChange.undoUntil, locale) });
          else confirm('Your account has been deleted.');
          return;
        }
        if (current) deletionChanged('refused');
      }
      // The code stays entered for a retry unless it is spent: billing may have to stop first.
      if (error instanceof ApiError && error.code === 'code_expired') setCode('');
      setStatus(codeStatus(error));
    } finally { action.finish(); }
  }

  const promptText = addressChange
    ? closingPath
      ? (codeSent ? t("We sent a code to {email}. Enter it to close your account.", { email }) : t("To confirm, we’ll send a code to {email}.", { email }))
      : (codeSent ? t("We sent a code to your previous address. Enter it to delete your account.") : t("Your address was changed on {date}. To delete the account now, we send a code to your previous address.", { date: accessDate(addressChange.changedAt, locale) }))
    : (codeSent ? t("We sent a code to {email}. Enter it to delete your account.", { email }) : t("To confirm, we’ll send a code to {email}.", { email }));

  return <Dialog id="delete-account-dialog" open={open} onClose={onClose} labelledBy="delete-account-title" initialFocus={keepButton}>
    <div className="dialog-heading"><span className="eyebrow">{t("Your account")}</span><button className="icon-close" aria-label={t("Keep account")} onClick={onClose}>×</button></div>
    <h2 id="delete-account-title">{t("Delete your account?")}</h2>
    <p>{t("This deletes your account and saved data. Read the")}{" "}<a href={reviewedPolicyLinks(session?.policies, locale, window.location.origin)?.privacy ?? policyDocument(locale, "privacy")} target="_blank" rel="noopener">{t("Privacy notice")}</a>{" "}{t("for retention details.")}</p>
    {closingPath && addressChange ? <p id="delete-account-closing-notice"><strong>{t("Your account closes now and Plus is not renewed. It is deleted on {date}. Until then only your previous address can take it back.", { date: accessDate(addressChange.undoUntil, locale) })}</strong></p> : null}
    {ending ? <p id="delete-account-subscription"><strong>{ending}</strong></p> : null}
    <form id="delete-account-form" onSubmit={event => void submit(event)}>
      <p id="delete-account-code-sent">{promptText}</p>
      {codeSent ? <CodeField id="delete-code" label={t("Deletion code")} describedBy="delete-account-code-sent delete-account-status" value={code} open={open} busy={busy} refused={status.refused} onChange={setCode} /> : null}
      <div className="dialog-actions"><button ref={keepButton} type="button" className="button outline" disabled={busy} onClick={onClose}>{t("Keep account")}</button><button ref={sendButton} className="button dark" id="confirm-delete-account" type="submit" disabled={busy}>{codeSent ? t(closingPath ? "Close account" : "Delete account") : t("Send the code")}</button></div>
      <div className="delete-secondary-actions">
        {codeSent ? <button type="button" id="delete-resend" className="text-link" disabled={busy} onClick={() => void requestCode('New code sent.')}>{t("Send a new code")}</button> : null}
        {addressChange && !closingPath ? <button type="button" id="delete-no-previous-mailbox" className="text-link" disabled={busy} onClick={switchToCurrentMailbox}>{t("I can no longer read that mailbox.")}</button> : null}
      </div>
    </form>
    <div ref={area} className="person-check" />
    <p id="delete-account-status" role="status">{notice(status.text)}</p>
  </Dialog>;
}
