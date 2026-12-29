// Account deletion, confirmed with a one-time code sent to the account's address.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { type ApiClient, ApiError, isAbortError } from '../../api/client.ts';
import type { Session } from '../../api/types.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { deletionChanged } from '../../app/signedInBefore.ts';
import { policyDocument, reviewedPolicyLinks } from '../../i18n/policies.ts';
import { useConfirmation } from '../../shared/Confirmation.tsx';
import { Dialog, useDialogSuspended } from '../../shared/Dialog.tsx';
import { deletionEndsSubscription } from './accessState.ts';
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
}

export function DeleteAccountDialog({ client, session, open, onClose, onDeleted, onDeletionCheck }: DeleteAccountDialogProps) {
  const { t, notice, locale } = useInterfaceLocale();
  const suspended = useDialogSuspended();
  const confirm = useConfirmation();
  const [code, setCode] = useState('');
  const [status, setStatus] = useState(NO_STATUS);
  const { busy, begin, cancel } = useLatestAction();
  const { area, sendChecked, checkUnderWay } = usePersonCheck(client, session, setStatus);
  const requestKey = useRef(crypto.randomUUID());
  const email = session?.user?.email ?? '';
  const step = useCodeStep(session, 'delete_account', () => { setCode(''); if (!busy) setStatus(progress('That code has expired. Send a new one to continue.')); });
  const codeSent = step.address !== null, ending = deletionEndsSubscription(session, locale);
  const keepButton = useRef<HTMLButtonElement>(null), sendButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => { if (suspended && !checkUnderWay()) { cancel(); setStatus(NO_STATUS); } }, [suspended, cancel, checkUnderWay]);
  useLayoutEffect(() => { cancel(); setStatus(NO_STATUS); }, [open, cancel]);
  // A check that is still open must not ask for a code for another account.
  useLayoutEffect(() => { cancel(); setStatus(NO_STATUS); requestKey.current = crypto.randomUUID(); step.reset(); setCode(''); }, [session?.user?.id, cancel]);

  // A button loses focus while it is disabled: give it back after a failed request.
  useEffect(() => { if (open && !suspended && !busy && !codeSent && status.text) sendButton.current?.focus(); }, [open, suspended, busy, codeSent, status.text]);

  async function requestCode(sent: string) {
    if (busy || !session?.user) return;
    const action = begin(); setStatus(progress('Sending the code…'));
    try {
      await sendChecked(body => client.requestDeletionCode(body, action.signal), action.signal);
      if (!action.valid()) return;
      step.start(email); setCode(''); setStatus(progress(sent));
    } catch (error) { if (action.valid() && !isAbortError(error)) setStatus(requestStatus(error)); }
    finally { action.finish(); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!codeSent) { await requestCode(''); return; }
    if (busy || !session?.user) return;
    const action = begin(); setStatus(progress('Deleting your account…')); deletionChanged('sent');
    try {
      await client.deleteAccount(code, requestKey.current, action.signal);
      deletionChanged('deleted');
      if (!action.valid()) return;
      onClose();
      confirm('Your account has been deleted.');
      await onDeleted();
    } catch (error) {
      // A deletion that finishes later stays sent: the first signed-out session after it settles the mark.
      const finishesLater = error instanceof ApiError && error.code === 'billing_termination_pending';
      if (!isAbortError(error) && !maybeDeleted(error) && !finishesLater) deletionChanged('refused');
      if (!action.valid() || isAbortError(error)) return;
      if (maybeDeleted(error)) {
        // The session tells whether it worked. Asking again would end in a refusal that reads as an expired one.
        const current = await onDeletionCheck();
        if (current && !current.user) { confirm('Your account has been deleted.'); return; }
        if (current) deletionChanged('refused');
      }
      // The code stays entered for a retry unless it is spent: billing may have to stop first.
      if (error instanceof ApiError && error.code === 'code_expired') setCode('');
      setStatus(codeStatus(error));
    } finally { action.finish(); }
  }

  return <Dialog id="delete-account-dialog" open={open} onClose={onClose} labelledBy="delete-account-title" initialFocus={keepButton}>
    <div className="dialog-heading"><span className="eyebrow">{t("Your account")}</span><button className="icon-close" aria-label={t("Keep account")} onClick={onClose}>×</button></div>
    <h2 id="delete-account-title">{t("Delete your account?")}</h2>
    <p>{t("This deletes your account and saved data. Read the")}{" "}<a href={reviewedPolicyLinks(session?.policies, locale, window.location.origin)?.privacy ?? policyDocument(locale, "privacy")} target="_blank" rel="noopener">{t("Privacy notice")}</a>{" "}{t("for retention details.")}</p>
    {ending ? <p id="delete-account-subscription"><strong>{ending}</strong></p> : null}
    <form id="delete-account-form" onSubmit={event => void submit(event)}>
      <p id="delete-account-code-sent">{codeSent ? t("We sent a code to {email}. Enter it to delete your account.", { email }) : t("To confirm, we’ll send a code to {email}.", { email })}</p>
      {codeSent ? <CodeField id="delete-code" label={t("Deletion code")} describedBy="delete-account-code-sent delete-account-status" value={code} open={open} busy={busy} refused={status.refused} onChange={setCode} /> : null}
      <div className="dialog-actions"><button ref={keepButton} type="button" className="button outline" disabled={busy} onClick={onClose}>{t("Keep account")}</button><button ref={sendButton} className="button dark" id="confirm-delete-account" type="submit" disabled={busy}>{codeSent ? t("Delete account") : t("Send the code")}</button></div>
      {codeSent ? <button type="button" id="delete-resend" className="text-link" disabled={busy} onClick={() => void requestCode('New code sent.')}>{t("Send a new code")}</button> : null}
    </form>
    <div ref={area} className="person-check" />
    <p id="delete-account-status" role="status">{notice(status.text)}</p>
  </Dialog>;
}
