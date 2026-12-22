// Sign-in in two steps: an email address, then the one-time code sent to it.
// The first sign-in with an address creates its account.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { type ApiClient, ApiError, isAbortError } from '../../api/client.ts';
import type { Session } from '../../api/types.ts';
import { localeName } from '../../i18n/locales.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { policyDocument, reviewedPolicyLinks } from '../../i18n/policies.ts';
import { Dialog, useDialogSuspended } from '../../shared/Dialog.tsx';
import { CodeField } from './CodeField.tsx';
import { codeErrorText, useLatestAction } from './useLatestAction.ts';

/** The sign-in dialog's line when no action asked for sign-in. */
export const DEFAULT_SIGN_IN_REASON = 'Sign in for your first free week, saved searches and followed companies.';

export interface SignInDialogProps {
  client: ApiClient;
  session: Session | null;
  open: boolean;
  reason: string;
  onClose: () => void;
  /** Runs before the code is confirmed, while the visitor still owns their workspace. */
  onBeforeAuthenticate?: ((signal: AbortSignal) => Promise<void>) | undefined;
  onSessionRefresh: () => Promise<void>;
  onAuthenticationRecovery: (email: string) => Promise<void>;
}

export function SignInDialog({ client, session, open, reason, onClose, onBeforeAuthenticate, onSessionRefresh, onAuthenticationRecovery }: SignInDialogProps) {
  const { t, notice, locale } = useInterfaceLocale();
  const suspended = useDialogSuspended();
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [status, setStatus] = useState('');
  const emailInput = useRef<HTMLInputElement>(null);
  const { busy, begin, cancel } = useLatestAction();
  const policyLinks = reviewedPolicyLinks(session?.policies, locale, window.location.origin);
  const usageVersion = policyLinks ? session?.policies.version : null;
  const canRequest = Boolean(usageVersion) && session?.authentication.method === 'email_code' && session.authentication.codesEnabled;

  // Returning from the mail app revalidates the session: the code step stays.
  useLayoutEffect(() => { if (suspended) { cancel(); setCode(''); setStatus(''); } }, [suspended, cancel]);
  useLayoutEffect(() => { cancel(); setSentTo(null); setCode(''); setStatus(''); }, [open, cancel]);
  useLayoutEffect(() => { setEmail(''); }, [session?.user?.id]);
  useEffect(() => { if (open && !suspended && !sentTo && canRequest) emailInput.current?.focus(); }, [open, suspended, sentTo, canRequest]);

  async function requestCode(address: string, sent: string) {
    if (busy || !canRequest || !usageVersion) return;
    const action = begin(); setStatus('Sending the code…');
    try {
      // The request accepts exactly the notices shown beside the button.
      await client.requestSignInCode({ email: address, acceptance: { usageVersion, locale, adultAndCapable: true } }, action.signal);
      if (!action.valid()) return;
      setSentTo(address); setCode(''); setStatus(sent);
    } catch (error) { if (action.valid() && !isAbortError(error)) setStatus(codeErrorText(error)); }
    finally { action.finish(); }
  }
  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !sentTo) return;
    const action = begin(); setStatus('Checking account access…');
    let codeSent = false;
    try {
      await onBeforeAuthenticate?.(action.signal);
      if (!action.valid()) return;
      codeSent = true;
      await client.signIn(code, action.signal);
      if (!action.valid()) return;
      onClose();
      await onSessionRefresh();
    } catch (error) {
      if (codeSent && action.valid() && error instanceof ApiError && (error.status === 0 || error.status >= 500 || error.code === 'invalid_response')) {
        // The code may have been used although the reply was lost. Read the
        // authoritative session: the same code cannot be sent again.
        await onAuthenticationRecovery(sentTo);
      }
      if (action.valid() && !isAbortError(error)) setStatus(codeErrorText(error));
    } finally { action.finish(); }
  }

  return <Dialog id="sign-in-dialog" open={open} onClose={onClose} labelledBy="sign-in-title">
    <div className="dialog-heading"><span className="eyebrow">{t("Your Justup edition")}</span><button className="icon-close" aria-label={t("Close sign in")} onClick={onClose}>×</button></div>
    {sentTo ? <>
      <h2 id="sign-in-title">{t("Check your email.")}</h2>
      <p id="sign-in-sent">{t("We sent a sign-in code to {email}.", { email: sentTo })}</p>
      <form id="sign-in-code-form" onSubmit={event => void confirm(event)}>
        <CodeField id="sign-in-code" label={t("Sign-in code")} describedBy="sign-in-sent" value={code} disabled={busy} onChange={setCode} />
        <button id="sign-in-confirm" className="button dark" disabled={busy}>{t("Sign in ↗")}</button>
      </form>
      <p className="small-print">{t("The email comes from Justup. The code expires in 10 minutes.")}{" "}{t("Didn’t get it? Check your spam folder.")}</p>
      <div className="account-actions">
        <button id="sign-in-resend" className="text-link" disabled={busy || !canRequest} onClick={() => void requestCode(sentTo, 'New code sent.')}>{t("Send a new code")}</button>
        <button id="sign-in-change-email" className="text-link" disabled={busy} onClick={() => { setSentTo(null); setCode(''); setStatus(''); }}>{t("Use a different email")}</button>
      </div>
    </> : <>
      <h2 id="sign-in-title">{t("Your edition awaits.")}</h2>
      <p id="sign-in-reason">{notice(reason)}</p>
      <form id="sign-in-form" hidden={!canRequest} onSubmit={event => { event.preventDefault(); void requestCode(email.trim(), ''); }}>
        <label htmlFor="sign-in-email">{t("Email address")}</label><input ref={emailInput} id="sign-in-email" name="email" type="email" placeholder="you@example.com" autoComplete="email" required disabled={busy} maxLength={254} value={email} onChange={event => setEmail(event.target.value)} />
        <p id="registration-age-notice" className="small-print">{t("By creating an account, you confirm you are at least 18 and legally able to agree to the Terms.")}</p>
        <button id="auth-submit" className="button dark" disabled={busy}>{t("Continue ↗")}</button>
      </form>
      <p id="sign-in-unavailable" role="status" hidden={canRequest}>{t("Sign-in is unavailable right now. Try again later.")}</p>
      {policyLinks?.fallbackLocale ? <p className="small-print" id="policy-language-fallback">{t("For account access, the reviewed notices are in {language}.", { language: localeName[policyLinks.fallbackLocale] })}</p> : null}
      <p className="small-print">{t("Before signing in, read our")}{" "}<a href={policyLinks?.privacy ?? policyDocument(locale, "privacy")} target="_blank" rel="noopener">{t("Privacy notice")}</a>{" "}{t("and")}{" "}<a href={policyLinks?.usage ?? policyDocument(locale, "usage")} target="_blank" rel="noopener">{t("Terms")}</a>.</p>
    </>}
    <p id="auth-status" role="status">{notice(status)}</p>
  </Dialog>;
}
