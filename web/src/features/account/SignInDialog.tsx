// Sign-in in two steps: an email address, then the one-time code sent to it.
// The first sign-in with an address creates its account.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { type ApiClient, ApiError, isAbortError } from '../../api/client.ts';
import type { Session } from '../../api/types.ts';
import { localeName } from '../../i18n/locales.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { policyDocument, reviewedPolicyLinks } from '../../i18n/policies.ts';
import { Dialog, useDialogSuspended } from '../../shared/Dialog.tsx';
import { sameAddress } from '../../shared/account.ts';
import { offersFreeWeek } from './accessState.ts';
import { CodeField } from './CodeField.tsx';
import { codesPausedText, codeStatus, maybeDone, NO_STATUS, progress } from './codeStatus.ts';
import { useCodeStep } from './useCodeStep.ts';
import { useLatestAction } from './useLatestAction.ts';

/** The sign-in dialog's line when no action asked for sign-in. Without a free week to offer the dialog names none. */
export const DEFAULT_SIGN_IN_REASON = 'Sign in for your first free week, saved searches and followed companies.';
const REASON_WITHOUT_WEEK = 'Keep your searches, follow companies and see the latest matches.';
/** Lines that need no second one about the free week: the first names it, the second speaks to someone with an account. */
const COMPLETE_REASONS = [DEFAULT_SIGN_IN_REASON, 'Your session expired. Sign in again.'];

export interface SignInDialogProps {
  client: ApiClient;
  session: Session | null;
  open: boolean;
  reason: string;
  onClose: () => void;
  /** Reopens the dialog after a reload that interrupted the code step. */
  onResume: () => void;
  /** Runs before the code is confirmed, while the visitor still owns their workspace. */
  onBeforeAuthenticate?: ((signal: AbortSignal) => Promise<void>) | undefined;
  /** The server accepted the code sent to this address: closes the dialog and reads the new session. */
  onSignedIn: (email: string, created: boolean) => Promise<void>;
  onAuthenticationRecovery: (email: string) => Promise<void>;
}

// Marks this history entry, never its URL, while the code step is on screen.
const STEP_MARK = 'signInCodeStep';
const stepMarked = () => (history.state as Record<string, unknown> | null)?.[STEP_MARK] === true;
const markStep = (shown: boolean) => { if (stepMarked() !== shown) history.replaceState({ ...history.state, [STEP_MARK]: shown }, ''); };

export function SignInDialog({ client, session, open, reason, onClose, onResume, onBeforeAuthenticate, onSignedIn, onAuthenticationRecovery }: SignInDialogProps) {
  const freeWeek = offersFreeWeek(session);
  const { t, notice, locale } = useInterfaceLocale();
  const suspended = useDialogSuspended();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [emailStep, setEmailStep] = useState(false);
  const [status, setStatus] = useState(NO_STATUS);
  const interrupted = useRef(stepMarked());
  const emailInput = useRef<HTMLInputElement>(null);
  const { busy, begin, cancel } = useLatestAction();
  const policyLinks = reviewedPolicyLinks(session?.policies, locale, window.location.origin);
  const usageVersion = policyLinks ? session?.policies.version : null;
  const canRequest = Boolean(usageVersion) && session?.authentication.method === 'email_code' && session.authentication.codesEnabled;

  const step = useCodeStep(session, 'sign_in', () => { setCode(''); if (!emailStep) setStatus(progress('That code has expired. Send a new one to continue.')); });
  const codeFor = emailStep ? null : step.address, sentTo = step.fullAddress;

  // Returning from the mail app revalidates the session, and closing the dialog
  // may be a slip: neither loses the code step.
  useLayoutEffect(() => { if (suspended) { cancel(); setStatus(NO_STATUS); } }, [suspended, cancel]);
  useLayoutEffect(() => { cancel(); setStatus(NO_STATUS); setEmailStep(false); }, [open, cancel]);
  useLayoutEffect(() => { setEmail(''); step.reset(); setCode(''); setEmailStep(false); }, [session?.user?.id]);
  useEffect(() => {
    if (!session || !interrupted.current) return;
    interrupted.current = false;
    if (codeFor) onResume(); else markStep(false);
  }, [session, codeFor, onResume]);
  useEffect(() => { if (!interrupted.current) markStep(open && codeFor !== null); }, [open, codeFor]);
  useEffect(() => { if (open && !suspended && !busy && !codeFor && canRequest) emailInput.current?.focus(); }, [open, suspended, busy, codeFor, canRequest]);

  async function requestCode(address: string, sent: string) {
    if (busy || !canRequest || !usageVersion) return;
    const action = begin(); setStatus(progress('Sending the code…'));
    try {
      // The request accepts exactly the notices shown beside the button.
      await client.requestSignInCode({ email: address, acceptance: { usageVersion, locale, adultAndCapable: true } }, action.signal);
      if (!action.valid()) return;
      step.start(address); setEmailStep(false); setCode(''); setStatus(progress(sent));
    } catch (error) {
      if (!action.valid() || isAbortError(error)) return;
      // A refusal leaves the code sent before working, so return to its step.
      if (error instanceof ApiError && ['rate_limit', 'codes_paused'].includes(error.code) && step.address && sameAddress(address.toLowerCase(), step.address)) setEmailStep(false);
      setStatus(codeStatus(error));
    }
    finally { action.finish(); }
  }
  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !codeFor) return;
    const action = begin(); setStatus(progress('Checking account access…'));
    let codeSent = false;
    try {
      await onBeforeAuthenticate?.(action.signal);
      if (!action.valid()) return;
      codeSent = true;
      const created = await client.signIn(code, action.signal);
      if (!action.valid()) return;
      await onSignedIn(codeFor, created);
    } catch (error) {
      if (codeSent && action.valid() && maybeDone(error)) {
        // The code may have been used although the reply was lost. Read the
        // authoritative session: the same code cannot be sent again.
        await onAuthenticationRecovery(codeFor);
        // Still here: nobody was signed in, and the entered code can be sent again.
        // After a sign-in the dialog closes, which clears this.
        setStatus(codeStatus(error));
      } else if (action.valid() && !isAbortError(error)) setStatus(codeStatus(error));
    } finally { action.finish(); }
  }

  return <Dialog id="sign-in-dialog" open={open} onClose={onClose} labelledBy="sign-in-title">
    <div className="dialog-heading"><span className="eyebrow">{t("Your Justup edition")}</span><button className="icon-close" aria-label={t("Close sign in")} onClick={onClose}>×</button></div>
    {codeFor ? <>
      <h2 id="sign-in-title">{t("Check your email.")}</h2>
      <p id="sign-in-sent">{t("We sent a sign-in code to {email}.", { email: codeFor })}</p>
      <form id="sign-in-code-form" onSubmit={event => void confirm(event)}>
        <CodeField id="sign-in-code" label={t("Sign-in code")} describedBy="sign-in-sent auth-status" value={code} open={open} busy={busy} refused={status.refused} onChange={setCode} />
        <button id="sign-in-confirm" className="button dark" disabled={busy}>{t("Sign in ↗")}</button>
      </form>
      <p className="small-print">{t("The email comes from Justup. The code expires in 10 minutes.")}{" "}{t("Didn’t get it? Check your spam folder.")}</p>
      <div className="account-actions">
        <button id="sign-in-resend" className="text-link" disabled={busy || !canRequest} onClick={() => { if (sentTo) void requestCode(sentTo, 'New code sent.'); else setEmailStep(true); }}>{t("Send a new code")}</button>
        <button id="sign-in-change-email" className="text-link" disabled={busy} onClick={() => { setEmailStep(true); setCode(''); setStatus(NO_STATUS); }}>{t("Use a different email")}</button>
      </div>
    </> : <>
      <h2 id="sign-in-title">{t("Your edition awaits.")}</h2>
      <p id="sign-in-reason">{notice(reason === DEFAULT_SIGN_IN_REASON && !freeWeek ? REASON_WITHOUT_WEEK : reason)}</p>
      {freeWeek && !COMPLETE_REASONS.includes(reason) ? <p id="sign-in-free-week" className="small-print">{t("Your first week of full access is free. No card required.")}</p> : null}
      <form id="sign-in-form" hidden={!canRequest} onSubmit={event => { event.preventDefault(); void requestCode(email.trim(), ''); }}>
        <label htmlFor="sign-in-email">{t("Email address")}</label><input ref={emailInput} id="sign-in-email" name="email" type="email" placeholder="you@example.com" autoComplete="email" required readOnly={busy} aria-invalid={status.refused} aria-describedby="auth-status" maxLength={254} value={email} onChange={event => setEmail(event.target.value)} />
        <p id="registration-age-notice" className="small-print">{t("By creating an account, you confirm you are at least 18 and legally able to agree to the Terms.")}</p>
        <button id="auth-submit" className="button dark" disabled={busy}>{t("Continue ↗")}</button>
      </form>
      <p id="sign-in-unavailable" role="status" hidden={canRequest}>{notice(session?.authentication.codesResumeAt ? codesPausedText(session.authentication.codesResumeAt) : "Sign-in is unavailable right now. Try again later.")}</p>
      {policyLinks?.fallbackLocale ? <p className="small-print" id="policy-language-fallback">{t("Our privacy notice and terms are in {language}.", { language: localeName[policyLinks.fallbackLocale] })}</p> : null}
      <p className="small-print">{t("Before signing in, read our")}{" "}<a href={policyLinks?.privacy ?? policyDocument(locale, "privacy")} target="_blank" rel="noopener">{t("Privacy notice")}</a>{" "}{t("and")}{" "}<a href={policyLinks?.usage ?? policyDocument(locale, "usage")} target="_blank" rel="noopener">{t("Terms")}</a>.</p>
    </>}
    <p id="auth-status" role="status">{notice(status.text)}</p>
  </Dialog>;
}
