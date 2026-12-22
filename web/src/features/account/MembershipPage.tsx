// The membership page: what Plus gives, the free week or the current access, and the plan choice. Buying
// asks the server for a hosted Stripe Checkout, and "Manage plan ↗" for the Stripe billing portal, and follows
// the URL it returns. Coming back from Stripe it has the server check the payment; access changes only when the
// server confirms it. While Plus is not on sale only subscribers have a page here; everyone else goes to the search
// page with Settings open.
import { useEffect, useRef, useState } from 'react';
import { type ApiClient, ApiError, errorText, isAbortError } from '../../api/client.ts';
import type { BillingOperation, BillingPlan, Session } from '../../api/types.ts';
import { pageHref, replaceLocation } from '../../app/useRoute.ts';
import { localeName } from '../../i18n/locales.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { messages } from '../../i18n/messages.ts';
import { reviewedPolicyLinks } from '../../i18n/policies.ts';
import { DEFAULT_PLAN, membershipPlans, membershipView, planPrice } from './membership.ts';

/** How long the page waits for a billing operation before reporting a timeout. */
const OPERATION_WAIT_MS = 60_000;
/** Stripe returns the reader to `?billing=return#membership`. It asks for a check, stays until one has finished, and proves nothing. */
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
  const [busy, setBusy] = useState<'checkout' | 'portal' | 'payment' | null>(null);
  const [status, setStatus] = useState('');
  // Set once the server has refused a checkout because this account has not accepted the current Terms.
  const [askTerms, setAskTerms] = useState(false);
  const policyLinks = askTerms ? reviewedPolicyLinks(session?.policies, locale, window.location.origin) : null;
  const usageVersion = policyLinks ? session?.policies.version ?? null : null;
  // One key per plan, one for the portal and one for the payment check, kept until their operation is spent: a
  // retry, or a press after coming back from Stripe, gets the same operation (and its URL) instead of a second one.
  const requestKeys = useRef<Record<BillingPlan | 'portal' | 'payment', string>>({ weekly: crypto.randomUUID(), monthly: crypto.randomUUID(), portal: crypto.randomUUID(), payment: crypto.randomUUID() });
  const controller = useRef<AbortController | null>(null);
  const owner = session?.user?.id ?? null;
  useEffect(() => {
    setBusy(null); setStatus(''); setAskTerms(false);
    return () => { controller.current?.abort(); controller.current = null; };
  }, [owner]);
  // Coming back from Checkout through the browser's history restores this page as it was left.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => { if (event.persisted) setBusy(null); };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  const billing = session?.capabilities.billing === true;
  // The session is a dependency because re-reading it drops the check in flight; the same key resumes it.
  useEffect(() => {
    if (owner && billing && returnedFromStripe()) void checkPayment();
  }, [session, owner, billing]);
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
    return abort.signal;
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
  /** Has the server compare its record with Stripe's, then shows the access the session has. */
  async function checkPayment() {
    const signal = begin();
    setBusy('payment'); setStatus('Payment status is being checked.');
    try {
      const operation = await finished(await client.reconcileBilling(requestKeys.current.payment, signal), signal);
      if (operation.status !== 'ready') throw operationError(operation);
    } catch (error) {
      // The marker stays for the next check, which a new session or a reload starts.
      if (!signal.aborted && !isAbortError(error)) { requestKeys.current.payment = crypto.randomUUID(); setStatus(pageError(error)); setBusy(null); }
      return;
    }
    requestKeys.current.payment = crypto.randomUUID();
    if (returnedFromStripe()) history.replaceState(history.state, '', `${location.pathname}${location.hash}`);
    await onSessionRefresh();
    if (!signal.aborted) { setStatus(''); setBusy(null); }
  }
  /** Starts a hosted Stripe page (Checkout or the billing portal), waits until it is ready and follows it. */
  async function openHosted(kind: 'checkout' | 'portal') {
    if (busy) return;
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
      if (signal.aborted || isAbortError(error)) return;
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

  if (!view) {
    const waiting = !session || !returned ? '' : !owner ? 'Your session expired. Sign in again.' : !billing ? 'Payments are temporarily unavailable. Please try again later.' : '';
    return <section id="membership-page" className="page">
      <a className="back" href={pageHref('jobs', locale)} onClick={onSettings}>{t('← Settings')}</a>
      {status || waiting ? <>
        <div className="section-heading"><h1>{t('Justup Plus')}</h1></div>
        <p id="membership-status" role="status">{notice(status || waiting)}</p>
        {session && !owner ? <button type="button" className="button dark" onClick={onSignIn}>{t('Sign in ↗')}</button> : null}
      </> : null}
    </section>;
  }
  const box = view.box;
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
        {policyLinks && view.action === 'checkout' ? <div id="membership-terms">
          {policyLinks.fallbackLocale ? <p className="small-print">{t('Our privacy notice and terms are in {language}.', { language: localeName[policyLinks.fallbackLocale] })}</p> : null}
          <p className="small-print">{t('By continuing, you accept the Terms and confirm that you are at least 18 and legally able to do so.')}{' '}<a href={policyLinks.usage} target="_blank" rel="noopener">{t('Read the Terms')}</a></p>
        </div> : null}
        {view.action ? <button type="button" className="button dark membership-submit" id="membership-submit" disabled={busy !== null}
          aria-busy={busy === 'checkout' || busy === 'portal'}
          onClick={() => { if (view.action === 'sign-in') onSignIn(); else void openHosted(view.action === 'manage' ? 'portal' : 'checkout'); }}>
          {t(view.action === 'manage' ? 'Manage plan ↗' : 'Continue with Plus ↗')}</button> : null}
        {view.hint ? <p className="settings-hint">{t(view.hint)}</p> : null}
        <p id="membership-status" role="status" className={status ? undefined : 'sr-only'}>{notice(status)}</p>
      </div>
    </div>
  </section>;
}
