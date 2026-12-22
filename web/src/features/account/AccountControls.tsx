import { policyDocument, reviewedPolicyLinks } from "../../i18n/policies.ts";
import { localeName, parseInterfaceLocale, resolveInterfaceLocale } from "../../i18n/locales.ts";
import type { AccountLocaleControl } from "../../i18n/useAccountLocale.ts";
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
// Account dialogs use only authoritative session state and explicit server mutations.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { type ApiClient, ApiError, errorText, isAbortError } from '../../api/client';
import type { RegistrationAcceptance, Session } from '../../api/types';
import { useConfirmation } from '../../shared/Confirmation.tsx';
import { Dialog, useDialogSuspended } from '../../shared/Dialog';
import { accountInitials, accountPlan, type AccountPlan } from '../../shared/account.ts';
import type { MessageKey } from '../../i18n/messages.ts';
import { accessState, accessText } from './accessState.ts';
import { pageHref } from '../../app/useRoute.ts';

const planBadge = { plus: 'PLUS', 'free-week': 'FREE WEEK', 'welcome-month': 'WELCOME MONTH', free: 'FREE' } as const satisfies Record<AccountPlan, MessageKey>;

/** The top bar's settings button: the word "Settings" for visitors, initials and plan badge when signed in. */
export function AccountButton({ session, onOpen }: { session: Session | null; onOpen: () => void }) {
  const { t, locale } = useInterfaceLocale();
  return <button className="account" id="account-open" aria-label={t("Settings")} aria-haspopup="dialog" onClick={onOpen}>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="m9 3-.8 2.5-2.4 1L3.5 6 2 8.6l1.7 1.9v3L2 15.4 3.5 18l2.3-.5 2.4 1L9 21h6l.8-2.5 2.4-1 2.3.5 1.5-2.6-1.7-1.9v-3L22 8.6 20.5 6l-2.3.5-2.4-1L15 3Z" />
    </svg>
    {session?.user
      ? <><span className="account-initials">{accountInitials(session.user.username, locale)}</span><span className="account-plan">{t(planBadge[accountPlan(session.access)])}</span></>
      : <span className="account-label">{t("Settings")}</span>}
  </button>;
}

/** The sign-in dialog's line when no action asked for sign-in. */
export const DEFAULT_SIGN_IN_REASON = 'Sign in for your first free week, saved searches and followed companies.';

export type AccountDialog = 'settings' | 'sign-in' | 'delete-account' | null;
export interface AccountControlsProps {
  client: ApiClient;
  interfaceLanguage: AccountLocaleControl;
  session: Session | null;
  dialog: AccountDialog;
  onDialogChange: (dialog: AccountDialog) => void;
  /** Opens the sign-in dialog with its default reason. */
  onSignIn: () => void;
  onSessionRefresh: () => Promise<void>;
  onAuthenticationRecovery: (username: string) => Promise<void>;
  onSignedOut: () => Promise<void>;
  /** The user's own Reduce motion flag; the system preference applies regardless. */
  motionChoice: boolean;
  onMotionChoiceChange: (reduced: boolean) => void;
  signInReason?: string;
  onBeforeAuthenticate?: (signal: AbortSignal) => Promise<void>;
}
export function AccountControls({ client, interfaceLanguage, session, dialog, onDialogChange, onSignIn, onSessionRefresh, onAuthenticationRecovery, onSignedOut, motionChoice, onMotionChoiceChange, signInReason, onBeforeAuthenticate }: AccountControlsProps) {
  const { t, notice, override, locale, browserLanguages } = useInterfaceLocale();
  const state = accessState(session), access = accessText(state, locale);
  const browserLocale = resolveInterfaceLocale({ browserLanguages });
  const suspended = useDialogSuspended();
  const confirm = useConfirmation();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [invitation, setInvitation] = useState('');
  const [registration, setRegistration] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [authError, setAuthError] = useState('');
  const [accountError, setAccountError] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const operation = useRef(0);
  const mounted = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const deleteKey = useRef(crypto.randomUUID());
  const policyLinks = reviewedPolicyLinks(session?.policies, locale, window.location.origin);
  const reviewed = policyLinks !== null;
  const loginEnabled = reviewed && session?.authentication.method === 'username_password' && session.authentication.loginEnabled;
  const registrationEnabled = loginEnabled && session?.authentication.registrationEnabled === true;
  const requiresInvitation = session?.authentication.requiresInvitation !== false;
  const registrationScope = useRef({ session, locale, registrationEnabled });
  useLayoutEffect(() => { registrationScope.current = { session, locale, registrationEnabled }; }, [session, locale, registrationEnabled]);

  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; operation.current++; controller.current?.abort(); }; }, []);
  useLayoutEffect(() => {
    if (!suspended) return;
    operation.current++; controller.current?.abort(); setBusy(false);
    setPassword(''); setInvitation(''); setDeletePassword('');
  }, [suspended]);
  useLayoutEffect(() => {
    operation.current++; controller.current?.abort(); setBusy(false);
    setPassword(''); setInvitation(''); setDeletePassword('');
    setAuthError(''); setAccountError(''); setDeleteError('');
    if (dialog !== 'sign-in') setRegistration(false);
  }, [dialog]);
  useEffect(() => {
    if (!registrationEnabled) setRegistration(false);
    if (!registrationEnabled || !requiresInvitation) setInvitation('');
  }, [registrationEnabled, requiresInvitation]);
  useLayoutEffect(() => {
    operation.current++; controller.current?.abort(); setBusy(false);
    setUsername(''); setPassword(''); setInvitation(''); setDeletePassword('');
    deleteKey.current = crypto.randomUUID();
  }, [session?.user?.id]);
  function begin() {
    controller.current?.abort(); const abort = new AbortController(); controller.current = abort;
    const id = ++operation.current;
    return { abort, valid: () => mounted.current && id === operation.current && !abort.signal.aborted };
  }

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !loginEnabled) return;
    const creatingAccount = registration;
    const acceptance: RegistrationAcceptance | null = creatingAccount && registrationEnabled && session?.policies.version ? {
      usageVersion: session.policies.version, locale, adultAndCapable: true,
    } : null;
    if (creatingAccount && !acceptance) return;
    const action = begin();
    const credentials = { username, password };
    const inviteCode = invitation;
    setPassword(''); setInvitation(''); setBusy(true); setAuthError('Checking account access…');
    let credentialsSent = false;
    try {
      await onBeforeAuthenticate?.(action.abort.signal);
      if (!action.valid()) return;
      if (acceptance) {
        const current = registrationScope.current;
        const currentLinks = reviewedPolicyLinks(current.session?.policies, current.locale, window.location.origin);
        // Saving a visitor draft can outlast a policy or locale refresh. The
        // reader's action affirms only the notice scope visible when submitted.
        if (!current.registrationEnabled || !currentLinks
          || current.locale !== acceptance.locale || current.session?.policies.version !== acceptance.usageVersion
          || currentLinks.privacy !== policyLinks?.privacy || currentLinks.usage !== policyLinks?.usage
          || currentLinks.fallbackLocale !== policyLinks?.fallbackLocale) return;
      }
      credentialsSent = true;
      if (acceptance) await client.register({ ...credentials, ...(requiresInvitation ? { inviteCode } : {}), acceptance }, action.abort.signal);
      else await client.login(credentials, action.abort.signal);
      if (!action.valid()) return;
      onDialogChange(null);
      await onSessionRefresh();
    } catch (error) {
      if (credentialsSent && action.valid() && error instanceof ApiError && (error.status === 0 || error.status >= 500 || error.code === 'invalid_response')) {
        // A lost reply can follow a committed login and visitor handoff. Read the
        // authoritative session rather than submitting credentials a second time.
        await onAuthenticationRecovery(credentials.username);
      }
      if (action.valid() && !isAbortError(error)) setAuthError(errorText(error));
    } finally { if (action.valid()) setBusy(false); }
  }
  async function logout() {
    if (busy) return;
    const action = begin();
    setBusy(true); setAccountError('Signing out…');
    try {
      await client.logout(action.abort.signal);
      if (!action.valid()) return;
      onDialogChange(null);
      confirm('You’re signed out.');
      await onSignedOut();
    } catch (error) { if (action.valid() && !isAbortError(error)) setAccountError(errorText(error)); }
    finally { if (action.valid()) setBusy(false); }
  }
  async function removeAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !session?.user) return;
    const action = begin();
    const confirmation = deletePassword;
    setDeletePassword(''); setBusy(true); setDeleteError('Deleting your account…');
    try {
      await client.deleteAccount(confirmation, deleteKey.current, action.abort.signal);
      if (!action.valid()) return;
      onDialogChange(null);
      confirm('Your account has been deleted.');
      await onSignedOut();
    } catch (error) { if (action.valid() && !isAbortError(error)) setDeleteError(errorText(error)); }
    finally { if (action.valid()) setBusy(false); }
  }

  return <>
    <Dialog id="settings-dialog" open={dialog === 'settings'} onClose={() => onDialogChange(null)} labelledBy="settings-title">
      <div className="dialog-heading"><span className="eyebrow">{t("Your edition")}</span><button className="icon-close" aria-label={t("Close settings")} onClick={() => onDialogChange(null)}>×</button></div>
      <div id="settings-content">
        <h1 id="settings-title">{t("Settings.")}</h1>
        <p className="settings-intro">{t("Make this edition yours.")}</p>
        <div className="settings-grid">
          <div>
            <section className="settings-section" id="settings-account" aria-labelledby="settings-account-title">
              <span className="eyebrow" id="settings-account-title">{t("Account")}</span>
              {session?.user ? <>
                <h2 id="account-name">{session.user.username}</h2>
                <div className="account-actions"><button id="logout" className="button outline" disabled={busy} onClick={() => void logout()}>{t("Log out ↗")}</button><button id="delete-account" className="text-link" disabled={busy} onClick={() => onDialogChange('delete-account')}>{t("Delete account")}</button></div>
              </> : <>
                <h2>{t("Your edition starts here.")}</h2>
                <p>{t("Keep your searches, follow companies and see the latest matches.")}</p>
                <button className="button dark" data-sign-in onClick={() => onSignIn()}>{t("Sign in ↗")}</button>
              </>}
              <p id="account-status" role="status" className={accountError ? undefined : "sr-only"}>{notice(accountError)}</p>
            </section>
            <section className="settings-section" id="settings-access" aria-labelledby="settings-access-title">
              <span className="eyebrow" id="settings-access-title">{t("Your access")}</span>
              {access.heading ? <h2 id="access-plan">{access.heading}</h2> : null}
              {access.body ? <p id="account-access">{access.body}</p> : null}
              <a className="button dark" id="access-plans" href={pageHref('membership', locale)} onClick={() => onDialogChange(null)}>{t(state.kind === 'plus' ? 'Manage plan ↗' : 'Explore Plus ↗')}</a>
            </section>
          </div>
          <div>
            <section className="settings-section" id="settings-display" aria-labelledby="settings-display-title">
              <span className="eyebrow" id="settings-display-title">{t("Language & display")}</span>
              <label className="settings-label" htmlFor="interface-language">{t("Interface language")}</label>
              <select id="interface-language" value={override ?? ''} disabled={interfaceLanguage.disabled} aria-disabled={interfaceLanguage.busy} aria-busy={interfaceLanguage.busy}
                onChange={event => { if (!interfaceLanguage.busy) void interfaceLanguage.choose(parseInterfaceLocale(event.target.value)); }}>
                <option value="">{t("Browser preference")}</option>
                {interfaceLanguage.supported.map(value => <option key={value} value={value}>{localeName[value]}</option>)}
              </select>
              {interfaceLanguage.error ? <p role="status">{notice(interfaceLanguage.error)} <button className="text-link" onClick={interfaceLanguage.retry}>{t("Retry")}</button></p> : null}
              <p className="settings-hint">{t("Browser preference: {language}", { language: localeName[browserLocale] })}</p>
              <p className="settings-hint">{t("Job titles and company descriptions stay in their original language.")}</p>
              <label className="check-label settings-motion"><input id="settings-reduced" type="checkbox" checked={motionChoice} aria-describedby="settings-motion-hint" onChange={event => onMotionChoiceChange(event.target.checked)} />{" "}{t("Reduce motion")}</label>
              <p id="settings-motion-hint" className="settings-hint">{t("Your system motion preference is also respected.")}</p>
            </section>
          </div>
        </div>
        <nav className="settings-legal small-print" aria-label={t("Legal")}><a href={policyLinks?.privacy ?? policyDocument(locale, "privacy")}>{t("Privacy")}</a><a href={policyLinks?.usage ?? policyDocument(locale, "usage")}>{t("Terms")}</a></nav>
      </div>
    </Dialog>
    <Dialog id="sign-in-dialog" open={dialog === 'sign-in'} onClose={() => onDialogChange(null)} labelledBy="sign-in-title">
      <div className="dialog-heading"><span className="eyebrow">{t("Your Justup edition")}</span><button className="icon-close" aria-label={t("Close sign in")} onClick={() => onDialogChange(null)}>×</button></div>
      <h2 id="sign-in-title">{t("Your edition awaits.")}</h2>
      <p id="sign-in-reason">{notice(signInReason || DEFAULT_SIGN_IN_REASON)}</p>
      <form id="sign-in-form" hidden={!loginEnabled} onSubmit={event => void authenticate(event)}>
        <label htmlFor="auth-username">{t("Username")}</label><input id="auth-username" name="username" autoComplete="username" required disabled={busy} maxLength={32} value={username} onChange={event => setUsername(event.target.value)} />
        <label htmlFor="auth-password">{t("Password")}</label><input id="auth-password" name="password" type="password" autoComplete={registration ? 'new-password' : 'current-password'} required disabled={busy} value={password} onChange={event => setPassword(event.target.value)} />
        <label className="check-label" id="auth-register-choice" hidden={!registrationEnabled}><input id="auth-register" type="checkbox" disabled={!registrationEnabled || busy} checked={registration} onChange={event => setRegistration(event.target.checked)} />{" "}{t("Create an account")}</label>
        <div id="auth-invite-field" hidden={!registration || !requiresInvitation}><label htmlFor="auth-invite">{t("Invitation code")}</label><input id="auth-invite" type="password" autoComplete="off" required={registration && requiresInvitation} disabled={busy || !requiresInvitation} value={invitation} onChange={event => setInvitation(event.target.value)} /></div>
        <p id="registration-age-notice" className="small-print" hidden={!registration || !registrationEnabled}>{t("By creating an account, you confirm you are at least 18 and legally able to agree to the Terms.")}</p>
        <button id="auth-submit" className="button dark" disabled={busy}>{t("Continue ↗")}</button>
        <p id="auth-status" role="status">{notice(authError)}</p>
      </form>
      <p id="sign-in-unavailable" role="status" hidden={loginEnabled}>{!session || reviewed ? t("Account access is unavailable right now. Please try again later.") : t("Account access is unavailable until the published notices and data protections are verified for this service.")}</p>
      {policyLinks?.fallbackLocale ? <p className="small-print" id="policy-language-fallback">{t("For account access, the reviewed notices are in {language}.", {language: localeName[policyLinks.fallbackLocale]})}</p> : null}
      <p className="small-print">{t("Before signing in, read our")}{" "}<a href={policyLinks?.privacy ?? policyDocument(locale, "privacy")}>{t("Privacy notice")}</a>{" "}{t("and")}{" "}<a href={policyLinks?.usage ?? policyDocument(locale, "usage")}>{t("Terms")}</a>.</p>
    </Dialog>
    <Dialog id="delete-account-dialog" open={dialog === 'delete-account'} onClose={() => onDialogChange(null)} labelledBy="delete-account-title">
      <div className="dialog-heading"><span className="eyebrow">{t("Your account")}</span><button className="icon-close" aria-label={t("Keep account")} onClick={() => onDialogChange(null)}>×</button></div>
      <h2 id="delete-account-title">{t("Delete your account?")}</h2>
      <p>{t("This requests deletion of your account and saved data. Read the")}{" "}<a href={policyLinks?.privacy ?? policyDocument(locale, "privacy")}>{t("Privacy notice")}</a>{" "}{t("for retention details.")}</p>
      <form id="delete-account-form" onSubmit={event => void removeAccount(event)}>
        <label htmlFor="delete-password">{t("Confirm your password")}</label><input id="delete-password" type="password" autoComplete="current-password" required disabled={busy} value={deletePassword} onChange={event => setDeletePassword(event.target.value)} />
        <div className="dialog-actions"><button type="button" className="button outline" disabled={busy} onClick={() => onDialogChange(null)}>{t("Keep account")}</button><button className="button dark" id="confirm-delete-account" type="submit" disabled={busy}>{t("Delete account")}</button></div>
      </form>
      <p id="delete-account-status" role="status">{notice(deleteError)}</p>
    </Dialog>
  </>;
}
