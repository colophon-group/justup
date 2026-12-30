import { policyDocument, reviewedPolicyLinks } from "../../i18n/policies.ts";
import { localeName, parseInterfaceLocale, resolveInterfaceLocale } from "../../i18n/locales.ts";
import type { AccountLocaleControl } from "../../i18n/useAccountLocale.ts";
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
// Account dialogs use only authoritative session state and explicit server mutations.
import { useLayoutEffect, useState, type RefObject } from 'react';
import { type ApiClient, errorText, isAbortError } from '../../api/client';
import type { Session } from '../../api/types';
import { useConfirmation } from '../../shared/Confirmation.tsx';
import { Dialog, useDialogSuspended } from '../../shared/Dialog';
import { accountInitials, accountName, accountPlan, type AccountPlan, hasSubscription } from '../../shared/account.ts';
import { ChangeAddressDialog } from './ChangeAddressDialog.tsx';
import { DeleteAccountDialog } from './DeleteAccountDialog.tsx';
import { SignInDialog, type SignInOutcome } from './SignInDialog.tsx';
import { useLatestAction } from './useLatestAction.ts';
import type { MessageKey } from '../../i18n/messages.ts';
import { accessDate, accessState, accessText, isDeletionUnderWay } from './accessState.ts';
import { pageHref } from '../../app/useRoute.ts';

const planBadge = { plus: 'PLUS', 'free-week': 'FREE WEEK', 'welcome-month': 'WELCOME MONTH', 'open-ended': null, free: 'FREE' } as const satisfies Record<AccountPlan, MessageKey | null>;

/** The top bar's settings button: the word "Settings" for visitors, initials and plan badge (see `planBadge`) when signed in. */
export function AccountButton({ session, onOpen, buttonRef }: { session: Session | null; onOpen: () => void; buttonRef?: RefObject<HTMLButtonElement | null> }) {
  const { t, locale } = useInterfaceLocale();
  const plan = session?.user ? accountPlan(session.access) : null;
  // While Plus is not on sale only its own badge shows: "FREE" would suggest that something else costs money.
  const badge = plan && (session?.plusOnSale || plan === 'plus') ? planBadge[plan] : null;
  return <button ref={buttonRef} className="account" id="account-open" aria-label={t("Settings")} aria-haspopup="dialog" onClick={onOpen}>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="m9 3-.8 2.5-2.4 1L3.5 6 2 8.6l1.7 1.9v3L2 15.4 3.5 18l2.3-.5 2.4 1L9 21h6l.8-2.5 2.4-1 2.3.5 1.5-2.6-1.7-1.9v-3L22 8.6 20.5 6l-2.3.5-2.4-1L15 3Z" />
    </svg>
    {session?.user
      ? <><span className="account-initials">{accountInitials(session.user.email, locale)}</span>{badge ? <span className="account-plan">{t(badge)}</span> : null}</>
      : <span className="account-label">{t("Settings")}</span>}
  </button>;
}

export type AccountDialog = 'settings' | 'sign-in' | 'delete-account' | 'change-address' | null;
export interface AccountControlsProps {
  client: ApiClient;
  interfaceLanguage: AccountLocaleControl;
  session: Session | null;
  dialog: AccountDialog;
  onDialogChange: (dialog: AccountDialog) => void;
  /** Opens the sign-in dialog with its default reason. */
  onSignIn: () => void;
  onSessionRefresh: () => Promise<Session | null>;
  onAddressChanged: (next: Session) => void;
  onDeletionCheck: () => Promise<Session | null>;
  onSignedIn: (email: string, created: boolean, outcome?: SignInOutcome) => Promise<void>;
  onAuthenticationRecovery: (email: string) => Promise<void>;
  onSignedOut: () => Promise<void>;
  /** The user's own Reduce motion flag; the system preference applies regardless. */
  motionChoice: boolean;
  onMotionChoiceChange: (reduced: boolean) => void;
  signInReason: string;
  onBeforeAuthenticate?: (signal: AbortSignal) => Promise<void>;
}
export function AccountControls({ client, interfaceLanguage, session, dialog, onDialogChange, onSignIn, onSessionRefresh, onAddressChanged, onDeletionCheck, onSignedIn, onAuthenticationRecovery, onSignedOut, motionChoice, onMotionChoiceChange, signInReason, onBeforeAuthenticate }: AccountControlsProps) {
  const { t, notice, override, explicitRequestLocale, locale, browserLanguages } = useInterfaceLocale();
  const state = accessState(session), plusOnSale = session?.plusOnSale === true, subscriber = hasSubscription(session), access = accessText(state, plusOnSale, locale);
  const addressChange = session?.addressChange ?? null, deletingAccount = isDeletionUnderWay(session);
  const browserLocale = resolveInterfaceLocale({ browserLanguages });
  const suspended = useDialogSuspended();
  const confirm = useConfirmation();
  const [accountStatus, setAccountStatus] = useState('');
  const { busy, begin, cancel } = useLatestAction();
  const policyLinks = reviewedPolicyLinks(session?.policies, locale, window.location.origin);
  useLayoutEffect(() => { if (suspended) cancel(); }, [suspended, cancel]);
  useLayoutEffect(() => { cancel(); setAccountStatus(''); }, [dialog, session?.user?.id, cancel]);

  // One account request at a time. The status says what is happening, then what went wrong or what `work` returns.
  async function run(inProgress: MessageKey, work: (signal: AbortSignal, valid: () => boolean) => Promise<MessageKey | ''>) {
    if (busy) return;
    const action = begin(); setAccountStatus(inProgress);
    try {
      const done = await work(action.signal, action.valid);
      if (action.valid()) setAccountStatus(done);
    } catch (error) {
      if (action.valid() && !isAbortError(error)) setAccountStatus(errorText(error));
      // Cancelled: nobody knows here how it ended, so the status must not go on saying that it runs.
      else setAccountStatus(current => current === inProgress ? '' : current);
    } finally { action.finish(); }
  }
  const logout = () => run('Signing out…', async (signal, valid) => {
    await client.logout(signal);
    if (!valid()) return '';
    onDialogChange(null);
    confirm('You’re signed out.');
    await onSignedOut();
    return '';
  });
  const logoutOthers = () => run('Signing out other devices…', async signal => {
    return await client.logoutOthers(signal) ? 'Other devices are signed out.'
      : 'A more recent sign-in is active on another device. Log out and sign in again here, then sign out other devices.';
  });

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
                <h2 id="account-name">{accountName(session.user.email)}</h2>
                <p id="account-email">{session.user.email}</p>
                {addressChange ? (
                  <p id="account-address-changed" className="settings-hint">{t("Changed on {changedDate}. Can be undone from the previous address until {undoDate}.", { changedDate: accessDate(addressChange.changedAt, locale), undoDate: accessDate(addressChange.undoUntil, locale) })}</p>
                ) : deletingAccount ? null : (
                  <p className="account-change-address"><button id="change-address" type="button" className="text-link" disabled={busy} onClick={() => onDialogChange('change-address')}>{t("Change address")}</button></p>
                )}
                <div className="account-actions"><button id="logout" className="button outline" disabled={busy} onClick={() => void logout()}>{t("Log out ↗")}</button><button id="logout-others" className="text-link" aria-disabled={busy} onClick={() => void logoutOthers()}>{t("Sign out other devices")}</button><button id="delete-account" className="text-link" disabled={busy} onClick={() => onDialogChange('delete-account')}>{t("Delete account")}</button></div>
                <p className="settings-hint">{t("If you think this browser’s own sign-in was copied, log out here too.")}</p>
              </> : <>
                <h2>{t("Your edition starts here.")}</h2>
                <p>{t("Keep your searches, follow companies and see the latest matches.")}</p>
                <button className="button dark" data-sign-in onClick={() => onSignIn()}>{t("Sign in ↗")}</button>
              </>}
              <p id="account-status" role="status" className={accountStatus ? undefined : "sr-only"}>{notice(accountStatus)}</p>
            </section>
            <section className="settings-section" id="settings-access" aria-labelledby="settings-access-title">
              <span className="eyebrow" id="settings-access-title">{t("Your access")}</span>
              {access.heading ? <h2 id="access-plan">{access.heading}</h2> : null}
              {access.body ? <p id="account-access">{access.body}</p> : null}
              {session?.access.cancelling ? <p id="access-cancelling">{t('Your cancellation is not confirmed yet. We keep trying until it is.')}</p> : null}
              {plusOnSale || subscriber ? <a className="button dark" id="access-plans" href={pageHref('membership', locale)} onClick={() => onDialogChange(null)}>{t(subscriber ? 'Manage plan ↗' : 'Explore Plus ↗')}</a> : null}
            </section>
          </div>
          <div>
            <section className="settings-section" id="settings-display" aria-labelledby="settings-display-title">
              <span className="eyebrow" id="settings-display-title">{t("Language & display")}</span>
              <label className="settings-label" htmlFor="interface-language">{t("Interface language")}</label>
              <select id="interface-language" value={explicitRequestLocale ?? override ?? ''} disabled={interfaceLanguage.disabled} aria-disabled={interfaceLanguage.busy} aria-busy={interfaceLanguage.busy}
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
    <SignInDialog client={client} session={session} open={dialog === 'sign-in'} reason={signInReason} onClose={() => onDialogChange(null)} onResume={onSignIn}
      onBeforeAuthenticate={onBeforeAuthenticate} onSignedIn={onSignedIn} onSessionRefresh={onSessionRefresh} onAuthenticationRecovery={onAuthenticationRecovery} />
    <ChangeAddressDialog client={client} session={session} open={dialog === 'change-address'} onClose={() => onDialogChange(null)} onAddressChanged={onAddressChanged} onSessionRefresh={onSessionRefresh} />
    <DeleteAccountDialog client={client} session={session} open={dialog === 'delete-account'} onClose={() => onDialogChange(null)} onDeleted={onSignedOut} onDeletionCheck={onDeletionCheck} onSessionRefresh={onSessionRefresh} />
  </>;
}
