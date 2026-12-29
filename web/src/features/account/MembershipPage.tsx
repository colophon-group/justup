// The membership page: what Plus gives, the free week or the current access, and the plan choice. Buying
// asks the server for a hosted Stripe Checkout, and "Manage plan ↗" for the Stripe billing portal, and follows
// the URL it returns. Renewal is cancelled and resumed here. Coming back from Stripe it has the server check the payment; access changes only when the
// server confirms it. While Plus is not on sale only subscribers have a page here; everyone else goes to the search
// page with Settings open.
import { useEffect, useRef, useState } from 'react';
import { type ApiClient, ApiError, errorText, isAbortError } from '../../api/client.ts';
import type { BillingOperation, BillingPlan, RenewalChange, Session } from '../../api/types.ts';
import { pageHref, replaceLocation } from '../../app/useRoute.ts';
import { localeName } from '../../i18n/locales.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { messages } from '../../i18n/messages.ts';
import { reviewedPolicyLinks } from '../../i18n/policies.ts';
import { accountPlan } from '../../shared/account.ts';
import { Dialog } from '../../shared/Dialog.tsx';
import { DEFAULT_PLAN, membershipPlans, membershipView, planPrice, renewalRefusals } from './membership.ts';

/** How long the page waits for a billing operation before reporting a timeout. */
const OPERATION_WAIT_MS = 60_000;
/** How long to wait before asking again after a check that failed: longer each time, up to ten minutes. */
const paymentWait = (failures: number) => Math.min(15_000 * 2 ** (failures - 1), 600_000);
/** Stripe returns the reader to `?billing=return#membership`. It asks for a check, stays until one has succeeded, and proves nothing. */
const returnedFromStripe = () => new URLSearchParams(location.search).get('billing') === 'return';

/**
 * An error as this page shows it: the message when the catalogue can show it in every language (with its retry
 * time and reference), otherwise the generic one.
 */
function pageError(error: unknown): string {
  return error instanceof Error && Object.hasOwn(messages, error.message) ? errorText(error) : 'The service is unavailable. Please try again.';
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')); }, { once: true });
  });
}

export interface MembershipPageProps {
  client: ApiClient;
  session: Session | null;
  onSignIn: () => void;
  onSettings: () => void;
  onSessionRefresh: () => Promise<unknown>;
}
export function MembershipPage({ client, session, onSignIn, onSettings, onSessionRefresh }: MembershipPageProps) {
  const { t, notice, locale } = useInterfaceLocale();
  const view = membershipView(session, locale);
  const [plan, setPlan] = useState<BillingPlan>(DEFAULT_PLAN);
  const [busy, setBusy] = useState<'checkout' | 'portal' | 'payment' | 'renewal' | null>(null);
  const [status, setStatus] = useState('');
  // Set once the server has refused a checkout because this account has not accepted the current Terms.
  const [askTerms, setAskTerms] = useState(false);
  const policyLinks = askTerms ? reviewedPolicyLinks(session?.policies, locale, window.location.origin) : null;
  const usageVersion = policyLinks ? session?.policies.version ?? null : null;
  // Payment checks that failed in a row. Until one succeeds, nobody knows whether the reader has paid.
  const [failedChecks, setFailedChecks] = useState(0);
  const [confirming, setConfirming] = useState(false);
  // The change just made. What it means for the reader's access is read from the session.
  const [changed, setChanged] = useState<RenewalChange | null>(null);
  const [resumeFailed, setResumeFailed] = useState(false);
  // One key per plan, one for the portal and one for the payment check, kept until their operation is spent: a
  // retry, or a press after coming back from Stripe, gets the same operation (and its URL) instead of a second one.
  const requestKeys = useRef<Record<BillingPlan | 'portal' | 'payment', string>>({ weekly: crypto.randomUUID(), monthly: crypto.randomUUID(), portal: crypto.randomUUID(), payment: crypto.randomUUID() });
  const controller = useRef<AbortController | null>(null);
  // What to go on with when the session has been read again: reading it drops the requests in flight.
  const interrupted = useRef<(() => Promise<void>) | null>(null);
  const keepButton = useRef<HTMLButtonElement>(null), renewalButton = useRef<HTMLButtonElement>(null), submitButton = useRef<HTMLButtonElement>(null);
  // The renewal button had the focus when its change was finished; it can be gone once the page shows the result.
  const focusNext = useRef(false);
  const owner = session?.user?.id ?? null;
  useEffect(() => {
    setBusy(null); setStatus(''); setAskTerms(false); setChanged(null); setResumeFailed(false); setConfirming(false); setFailedChecks(0);
    return () => { controller.current?.abort(); controller.current = null; interrupted.current = null; };
  }, [owner]);
  // Coming back from Checkout through the browser's history restores this page as it was left.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => { if (event.persisted) setBusy(null); };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  const billing = session?.capabilities.billing === true;
  useEffect(() => client.onSessionResumed(() => {
    const again = interrupted.current;
    interrupted.current = null;
    void again?.();
  }), [client]);
  useEffect(() => {
    if (busy !== null || !focusNext.current) return;
    focusNext.current = false;
    if (!renewalButton.current) submitButton.current?.focus();
  }, [busy]);
  useEffect(() => {
    if (owner && billing && returnedFromStripe()) void checkPayment();
  }, [owner, billing]);
  useEffect(() => {
    if (failedChecks === 0 || busy !== null) return;
    const check = () => { if (document.visibilityState !== 'hidden') void checkPayment(); };
    const timer = setTimeout(() => { document.addEventListener('visibilitychange', check); check(); }, paymentWait(failedChecks));
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', check); };
  }, [failedChecks, busy]);
  // A payment made just before sales closed is still checked here, after an outage or a new sign-in if need be, and a
  // result to read keeps the page.
  const returned = returnedFromStripe(), closed = session !== null && !view && !status && !returned;
  useEffect(() => {
    if (!closed) return;
    replaceLocation(pageHref('jobs', locale));
    onSettings();
  }, [closed]);

  function begin() {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    interrupted.current = null;
    setChanged(null); setResumeFailed(false);
    return abort.signal;
  }
  /** After a failure: true when nothing is to be shown, because the page has moved on or `again` runs once the session is read. */
  function dropped(error: unknown, signal: AbortSignal, again: () => Promise<void>): boolean {
    if (signal.aborted) return true;
    if (!isAbortError(error)) return false;
    interrupted.current = again;
    return true;
  }
  /** Reads an operation until the server has finished it, one way or the other. */
  async function finished(operation: BillingOperation, signal: AbortSignal): Promise<BillingOperation> {
    const deadline = Date.now() + OPERATION_WAIT_MS;
    while (operation.status === 'pending' && operation.error?.retryable !== false && operation.retryAfterMs !== null) {
      if (Date.now() > deadline) throw new Error('The request timed out. Please try again.');
      await pause(operation.retryAfterMs, signal);
      operation = await client.getBillingOperation(operation.id, signal);
    }
    return operation;
  }
  function operationError(operation: BillingOperation): Error {
    return new Error(operation.error?.retryable === false ? 'The service could not complete this request.' : 'The service is unavailable. Please try again.');
  }
  /** Has the server compare its record with Stripe's, then shows the access the session has. A check that fails is repeated. */
  async function checkPayment() {
    const signal = begin();
    setBusy('payment'); setStatus('Payment status is being checked.');
    if (!returnedFromStripe()) history.replaceState(history.state, '', `${location.pathname}?billing=return${location.hash}`);
    try {
      const operation = await finished(await client.reconcileBilling(requestKeys.current.payment, signal), signal);
      if (operation.status !== 'ready') throw operationError(operation);
    } catch (error) {
      if (dropped(error, signal, checkPayment)) return;
      requestKeys.current.payment = crypto.randomUUID();
      setFailedChecks(failures => failures + 1); setStatus(''); setBusy(null);
      // The server repeats a failed check too, and may have settled the payment meanwhile.
      await onSessionRefresh();
      return;
    }
    requestKeys.current.payment = crypto.randomUUID();
    history.replaceState(history.state, '', `${location.pathname}${location.hash}`);
    await onSessionRefresh();
    if (!signal.aborted) { setFailedChecks(0); setStatus(''); setBusy(null); }
  }
  /** Starts a hosted Stripe page (Checkout or the billing portal), waits until it is ready and follows it. */
  async function openHosted(kind: 'checkout' | 'portal') {
    const signal = begin(), slot = kind === 'checkout' ? plan : 'portal';
    setBusy(kind); setStatus('');
    try {
      const request = () => kind === 'checkout'
        ? client.startCheckout(plan, requestKeys.current[slot], usageVersion ? { usageVersion, locale, adultAndCapable: true } : null, signal) : client.openBillingPortal(requestKeys.current[slot], signal);
      let started = await request();
      // The key's earlier operation is spent: its page expired, or a checkout for the other plan replaced it.
      if (started.status === 'failed') { requestKeys.current[slot] = crypto.randomUUID(); started = await request(); }
      const operation = await finished(started, signal);
      if (operation.kind === kind && operation.status === 'ready' && operation.url) {
        // A reader who comes back and presses again may have paid: a new key has the server look first.
        requestKeys.current[slot] = crypto.randomUUID(); window.location.assign(operation.url); return;
      }
      // A failed or expired operation is spent; the next press asks for a new one.
      if (operation.status === 'failed') requestKeys.current[slot] = crypto.randomUUID();
      // The reader has already paid in the checkout this one would replace.
      if (operation.error?.code === 'billing_reconcile_required') { await checkPayment(); return; }
      throw operationError(operation);
    } catch (error) {
      if (dropped(error, signal, () => openHosted(kind))) return;
      // The page shows the declaration for the version the session names now; pressing again sends it.
      if (error instanceof ApiError && error.code === 'terms_acceptance_required') {
        await onSessionRefresh(); setAskTerms(true);
        if (signal.aborted) return;
      }
      setStatus(pageError(error)); setBusy(null);
      // Sales closed while this page was open: the session no longer offers Plus.
      if (error instanceof ApiError && error.code === 'plus_not_on_sale') await onSessionRefresh();
    }
  }
  /** Cancels or resumes the renewal, then shows the access the session has. A second press of the same change gets the first one's operation. */
  async function changeRenewal(change: RenewalChange, requestKey: string = crypto.randomUUID()) {
    const signal = begin();
    setConfirming(false); setBusy('renewal'); setStatus('');
    // `replaced`: the reader has cancelled elsewhere since; the access read below shows it.
    let result = '', replaced = false;
    try {
      const operation = await finished(await client.changeRenewal(change, requestKey, signal), signal);
      if (operation.error?.code === 'billing_reconcile_required') { await checkPayment(); return; }
      replaced = operation.error?.code === 'billing_renewal_replaced';
      const refusal = renewalRefusals[operation.error?.code ?? ''];
      if (operation.status !== 'ready' && !replaced) throw refusal ? new Error(refusal) : operationError(operation);
    } catch (error) {
      if (dropped(error, signal, () => changeRenewal(change, requestKey))) return;
      result = pageError(error);
    }
    focusNext.current = document.activeElement === renewalButton.current;
    // Also after a failure: Stripe may have made the change although the answer was lost.
    await onSessionRefresh();
    if (!signal.aborted) { setStatus(result); setChanged(result || replaced ? null : change); setResumeFailed(result !== '' && change === 'resume'); setBusy(null); }
  }

  const unconfirmed = failedChecks > 0 && session !== null && accountPlan(session.access) !== 'plus';
  if (!view) {
    const waiting = !session || !returned ? '' : !owner ? 'Your session expired. Sign in again.' : !billing ? 'Payments are temporarily unavailable. Please try again later.' : unconfirmed ? 'We couldn’t check yet whether a payment was made. This page keeps trying.' : '';
    return <section id="membership-page" className="page">
      <a className="back" href={pageHref('jobs', locale)} onClick={onSettings}>{t('← Settings')}</a>
      {status || waiting ? <>
        <div className="section-heading"><h1>{t('Justup Plus')}</h1></div>
        <p id="membership-status" role="status">{notice(status || waiting)}</p>
        {session && !owner ? <button type="button" className="button dark" onClick={onSignIn}>{t('Sign in ↗')}</button> : null}
      </> : null}
    </section>;
  }
  // Buying again could look like the only way on for someone who has just paid.
  const action = unconfirmed && view.action === 'checkout' ? null : view.action, hint = unconfirmed ? null : view.hint;
  const box = view.box, current = membershipPlans.find(option => option.plan === view.current);
  // Said instead of the error of a cancellation, which stands and is repeated by the server. A refused resume shows its error.
  const cancelling = busy === null && !resumeFailed && session?.access.cancelling === true;
  // What this tab did last is shown only while the access agrees: another tab may have changed the renewal since.
  const stopped = session?.access.renewalStopped === true, subscribed = session?.access.subscribed === true;
  const done = changed === 'resume' && subscribed && !stopped ? t('Renewal resumed.')
    : changed === 'cancel' && stopped ? t(session?.access.fullAccess ? 'Renewal cancelled. Your current access stays open.' : 'Renewal cancelled.')
      : changed === 'cancel' && session?.user && !subscribed ? t('Subscription ended. You won’t be charged again.') : '';
  const shownStatus = cancelling ? t('Your cancellation is not confirmed yet. We keep trying until it is.')
    : done || notice(status) || (unconfirmed ? t('We couldn’t check yet whether a payment was made. This page keeps trying.') : '');
  return <section id="membership-page" className="page">
    <a className="back" href={pageHref('jobs', locale)} onClick={onSettings}>{t('← Settings')}</a>
    <div className="section-heading"><h1>{t(view.heading)}</h1><span className="eyebrow">{t('Justup Plus')}</span></div>
    <div className="membership-layout">
      <div className="membership-pitch">
        <h2>{t('Full access.')}<br />{t('Clear sources.')}</h2>
        <p>{t('See the newest matches from company career pages, always in recency order.')}</p>
        <ul>
          <li>{t('Matches from the last 14 days, including the newest')}</li>
          <li>{t('Live updates as matching jobs arrive')}</li>
          <li>{t('Saved searches and followed companies')}</li>
          <li>{t('Priority for your company requests')}</li>
        </ul>
        <p className="small-print">{t('Employers can’t buy a place in your results.')}</p>
      </div>
      <div className="membership-choice" aria-busy={busy !== null}>
        {box?.kind === 'free-week' ? <div className="membership-trial">
          <span className="eyebrow">{t('Your first week')}</span>
          <h2>{t('Start with full access.')}</h2>
          <p>{t('Try your edition free for a week. No card required.')}</p>
          <button type="button" className="button dark" id="start-free-week" onClick={onSignIn}>{t('Start your free week ↗')}</button>
        </div> : box?.kind === 'status' ? <div className="membership-status">
          <span className="eyebrow">{t(box.eyebrow)}</span>
          {box.line ? <p>{box.line}</p> : null}
        </div> : null}
        {view.plans ? <fieldset className="plan-options" disabled={busy !== null}>
            <legend>{t('Choose your rhythm')}</legend>
            {membershipPlans.map(option => <label className="plan-option" key={option.plan}>
              <input type="radio" name="billing-period" value={option.plan} checked={plan === option.plan} onChange={() => setPlan(option.plan)} />
              <span><b>{t(option.name)}</b><small>{t('Cancel renewal at any time')}</small></span>
              <strong>{planPrice(option, locale)}<span>{t(option.per)}</span></strong>
            </label>)}
          </fieldset> : null}
        {current ? <div className="plan-option current-plan">
          <span><b>{t(current.name)}</b><small>{t('Cancel renewal at any time')}</small></span>
          <strong>{planPrice(current, locale)}<span>{t(current.per)}</span></strong>
        </div> : null}
        {policyLinks && action === 'checkout' ? <div id="membership-terms">
          {policyLinks.fallbackLocale ? <p className="small-print">{t('Our privacy notice and terms are in {language}.', { language: localeName[policyLinks.fallbackLocale] })}</p> : null}
          <p className="small-print">{t('By continuing, you accept the Terms and confirm that you are at least 18 and legally able to do so.')}{' '}<a href={policyLinks.usage} target="_blank" rel="noopener">{t('Read the Terms')}</a></p>
        </div> : null}
        {action ? <button ref={submitButton} type="button" className="button dark membership-submit" id="membership-submit" disabled={busy !== null}
          aria-busy={busy === 'checkout' || busy === 'portal'}
          onClick={() => { if (action === 'sign-in') onSignIn(); else void openHosted(action === 'manage' ? 'portal' : 'checkout'); }}>
          {t(action === 'manage' ? 'Manage plan ↗' : 'Continue with Plus ↗')}</button> : null}
        {/* Not `disabled` while busy: it would lose the focus the closing dialog gives back. */}
        {view.renewal ? <button ref={renewalButton} type="button" className="text-link cancel-renewal" id="membership-renewal" aria-disabled={busy !== null} aria-busy={busy === 'renewal'}
          onClick={() => { if (busy !== null) return; if (view.renewal?.change === 'resume') void changeRenewal('resume'); else setConfirming(true); }}>
          {t(view.renewal.change === 'cancel' ? 'Cancel renewal' : view.renewal.unconfirmed ? 'Keep subscription' : 'Resume renewal')}</button> : null}
        {hint ? <p className="settings-hint">{hint}</p> : null}
        <p id="membership-status" role="status" className={shownStatus ? undefined : 'sr-only'}>{shownStatus}</p>
      </div>
    </div>
    <Dialog id="cancel-plan-dialog" open={confirming && view.renewal?.change === 'cancel'} onClose={() => setConfirming(false)}
      labelledBy="cancel-plan-title" describedBy="cancel-plan-description" initialFocus={keepButton}>
      <div className="dialog-heading">
        <span className="eyebrow">{t('Your subscription')}</span>
        <button type="button" className="icon-close" aria-label={t('Keep subscription')} onClick={() => setConfirming(false)}>×</button>
      </div>
      <h2 id="cancel-plan-title">{t('Cancel renewal?')}</h2>
      <p id="cancel-plan-description">{view.renewal?.change === 'cancel' ? view.renewal.confirm : null}</p>
      <div className="dialog-actions">
        <button ref={keepButton} type="button" className="button outline" onClick={() => setConfirming(false)}>{t('Keep subscription')}</button>
        <button type="button" className="button dark" id="confirm-cancel-plan" onClick={() => void changeRenewal('cancel')}>{t('Cancel renewal')}</button>
      </div>
    </Dialog>
  </section>;
}
