// Change the signed-in account's email address in two steps: enter the new address,
// then confirm with the one-time code sent to it.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { type ApiClient, ApiError, isAbortError } from '../../api/client.ts';
import type { Session } from '../../api/types.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { Dialog, useDialogSuspended } from '../../shared/Dialog.tsx';
import { hasSubscription, sameAddress } from '../../shared/account.ts';
import { CodeField } from './CodeField.tsx';
import { codesPausedText, codeStatus, maybeDone, NO_STATUS, progress, requestStatus } from './codeStatus.ts';
import { loadTurnstile } from './turnstile.ts';
import { useCodeStep } from './useCodeStep.ts';
import { useLatestAction } from './useLatestAction.ts';
import { usePersonCheck } from './usePersonCheck.ts';

export interface ChangeAddressDialogProps {
  client: ApiClient;
  session: Session | null;
  open: boolean;
  onClose: () => void;
  onAddressChanged: (next: Session) => void;
  onSessionRefresh: () => Promise<Session | null>;
}

export function ChangeAddressDialog({ client, session, open, onClose, onAddressChanged, onSessionRefresh }: ChangeAddressDialogProps) {
  const { t, notice } = useInterfaceLocale();
  const suspended = useDialogSuspended();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [emailStep, setEmailStep] = useState(false);
  const [done, setDone] = useState<{ email: string; hasStripeCustomer: boolean } | null>(null);
  const [status, setStatus] = useState(NO_STATUS);
  const emailInput = useRef<HTMLInputElement>(null);
  const doneButton = useRef<HTMLButtonElement>(null);
  const { busy, begin, cancel } = useLatestAction();
  const { area, sendChecked, checkUnderWay } = usePersonCheck(client, session, setStatus);
  const currentEmail = session?.user?.email ?? '';
  const canRequest = Boolean(session?.user) && session?.authentication.method === 'email_code' && session.authentication.codesEnabled;
  const checkFirst = session?.authentication.personCheck?.required === true;

  const step = useCodeStep(session, 'change_address', () => {
    setCode('');
    if (!emailStep && !busy && !done) setStatus(progress('That code has expired. Send a new one to continue.'));
  });
  const codeFor = emailStep || done ? null : step.address;
  const sentTo = step.fullAddress;

  useLayoutEffect(() => { if (suspended && !checkUnderWay()) { cancel(); setStatus(NO_STATUS); } }, [suspended, cancel, checkUnderWay]);
  useLayoutEffect(() => {
    cancel();
    setStatus(NO_STATUS);
    setEmailStep(false);
    if (!open) { setDone(null); setEmail(''); setCode(''); }
  }, [open, cancel]);
  useLayoutEffect(() => { setEmail(''); step.reset(); setCode(''); setEmailStep(false); setDone(null); }, [session?.user?.id]);

  useEffect(() => { if (open && !suspended && !busy && !codeFor && !done && canRequest) emailInput.current?.focus(); }, [open, suspended, busy, codeFor, done, canRequest]);
  useEffect(() => { if (open && !suspended && done) doneButton.current?.focus(); }, [open, suspended, done]);
  useEffect(() => { if (open && !suspended && canRequest && checkFirst) loadTurnstile().catch(() => {}); }, [open, suspended, canRequest, checkFirst]);

  async function requestCode(address: string, sent: string) {
    if (busy || !canRequest) return;
    const action = begin(); setStatus(progress('Sending the code…'));
    try {
      await sendChecked(body => client.requestAddressCode({ email: address, ...body }, action.signal), action.signal, checkFirst);
      if (!action.valid()) return;
      step.start(address); setEmailStep(false); setCode(''); setStatus(progress(sent));
    } catch (error) {
      if (!action.valid() || isAbortError(error)) return;
      if (error instanceof ApiError && ['billing_termination_pending', 'address_change_pending'].includes(error.code)) {
        await onSessionRefresh();
      }
      if (error instanceof ApiError && ['rate_limit', 'codes_paused'].includes(error.code) && step.address && sameAddress(address.toLowerCase(), step.address)) {
        setEmailStep(false);
      }
      setStatus(requestStatus(error));
    } finally { action.finish(); }
  }

  function submitEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void requestCode(email.trim(), '');
  }

  function resendCode() {
    if (!sentTo) { setEmailStep(true); return; }
    void requestCode(sentTo, 'New code sent.');
  }

  async function confirmCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !codeFor) return;
    const action = begin(); setStatus(progress('Changing your address…'));
    let codeSent = false;
    try {
      codeSent = true;
      const result = await client.confirmAddressChange(code, action.signal);
      if (!action.valid()) return;
      onAddressChanged(result.session);
      step.reset();
      setCode('');
      setStatus(NO_STATUS);
      setDone({ email: result.session.user?.email ?? codeFor, hasStripeCustomer: result.hasStripeCustomer });
    } catch (error) {
      if (codeSent && action.valid() && maybeDone(error)) {
        const refreshed = await onSessionRefresh();
        if (refreshed?.user && refreshed.user.email !== currentEmail) {
          step.reset();
          setCode('');
          setStatus(NO_STATUS);
          setDone({ email: refreshed.user.email, hasStripeCustomer: hasSubscription(refreshed) });
          return;
        }
        setStatus(codeStatus(error));
      } else if (action.valid() && !isAbortError(error)) {
        if (error instanceof ApiError && ['address_in_use', 'address_unchanged'].includes(error.code)) {
          setEmailStep(true);
          setCode('');
          setStatus(codeStatus(error));
          return;
        }
        if (error instanceof ApiError && ['billing_termination_pending', 'address_change_pending'].includes(error.code)) {
          await onSessionRefresh();
        }
        if (error instanceof ApiError && error.code === 'code_expired') setCode('');
        setStatus(codeStatus(error));
      }
    } finally { action.finish(); }
  }

  return <Dialog id="change-address-dialog" open={open} onClose={onClose} labelledBy="change-address-title">
    <div className="dialog-heading">
      <span className="eyebrow">{t("Your account")}</span>
      <button type="button" className="icon-close" aria-label={t("Close change address")} onClick={onClose}>×</button>
    </div>
    {done ? <>
      <h2 id="change-address-title">{t("Address changed.")}</h2>
      <p id="change-address-done">{t("Your address is now {email}. Your other devices are signed out.", { email: done.email })}</p>
      {done.hasStripeCustomer ? <p id="change-address-stripe-note">{t("Stripe sends receipts to the address you gave there. Change it under Manage plan.")}</p> : null}
      <div className="dialog-actions">
        <button ref={doneButton} id="change-address-done-close" type="button" className="button dark" onClick={onClose}>{t("Done")}</button>
      </div>
    </> : codeFor ? <>
      <h2 id="change-address-title">{t("Check your email.")}</h2>
      <p id="change-address-sent">{t("We sent a code to {email}.", { email: codeFor })}</p>
      <form id="change-address-code-form" onSubmit={event => void confirmCode(event)}>
        <CodeField id="change-address-code" label={t("Verification code")} describedBy="change-address-sent change-address-status" value={code} open={open} busy={busy} refused={status.refused} onChange={setCode} />
        <button id="change-address-confirm" className="button dark" disabled={busy}>{t("Change address")}</button>
      </form>
      <p className="small-print">{t("The email comes from Justup. The code expires in 10 minutes.")}{" "}{t("Didn’t get it? Check your spam folder.")}</p>
      <div className="account-actions">
        <button id="change-address-resend" type="button" className="text-link" disabled={busy || !canRequest} onClick={resendCode}>{t("Send a new code")}</button>
        <button id="change-address-change-email" type="button" className="text-link" disabled={busy} onClick={() => { setEmailStep(true); setCode(''); setStatus(NO_STATUS); }}>{t("Use a different email")}</button>
      </div>
    </> : <>
      <h2 id="change-address-title">{t("Change address")}</h2>
      <p id="change-address-explanation">{t("We send a code to the new address, and a notice to {email}. For 14 days the change can be undone from {email}. If you delete the account in that time without a code from {email}, it closes at once and is deleted when the 14 days are over.", { email: currentEmail })}</p>
      <form id="change-address-form" hidden={!canRequest} onSubmit={submitEmail}>
        <label htmlFor="change-address-email">{t("New email address")}</label>
        <input ref={emailInput} id="change-address-email" name="email" type="email" placeholder="you@example.com" autoComplete="email" required readOnly={busy} aria-invalid={status.refused} aria-describedby="change-address-explanation change-address-status" maxLength={254} value={email} onChange={event => setEmail(event.target.value)} />
        <div className="dialog-actions">
          <button type="button" className="button outline" disabled={busy} onClick={onClose}>{t("Cancel")}</button>
          <button id="change-address-submit" className="button dark" type="submit" disabled={busy}>{t("Send the code")}</button>
        </div>
      </form>
      <p id="change-address-unavailable" role="status" hidden={canRequest}>{notice(session?.authentication.codesResumeAt ? codesPausedText(session.authentication.codesResumeAt) : "This is unavailable right now. Try again later.")}</p>
    </>}
    <div ref={area} className="person-check" />
    {done ? null : <p id="change-address-status" role="status">{notice(status.text)}</p>}
  </Dialog>;
}
