// The membership page: what Plus gives, the free week or the current access, and the plan choice. Buying
// asks the server for a hosted Stripe Checkout, and "Manage plan ↗" for the Stripe billing portal, and follows
// the URL it returns; access changes only when the server confirms the payment.
import { useEffect, useRef, useState } from 'react';
import { type ApiClient, errorText, isAbortError } from '../../api/client.ts';
import type { BillingOperation, BillingPlan, Session } from '../../api/types.ts';
import { pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { DEFAULT_PLAN, membershipPlans, membershipView, planPrice } from './membership.ts';

/** How long the page waits for the server to prepare a hosted page before reporting a timeout. */
const HOSTED_WAIT_MS = 60_000;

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
  onSessionRefresh: () => Promise<void>;
}
export function MembershipPage({ client, session, onSignIn, onSettings, onSessionRefresh }: MembershipPageProps) {
  const { t, notice, locale } = useInterfaceLocale();
  const view = membershipView(session, locale);
  const [plan, setPlan] = useState<BillingPlan>(DEFAULT_PLAN);
  const [busy, setBusy] = useState<'checkout' | 'portal' | 'activate' | null>(null);
  const [status, setStatus] = useState('');
  // Kept until the server returns an operation, so a request whose reply was lost is not started twice.
  const requestKey = useRef(crypto.randomUUID());
  const controller = useRef<AbortController | null>(null);
  const owner = session?.user?.id ?? null;
  useEffect(() => {
    setBusy(null); setStatus('');
    return () => { controller.current?.abort(); controller.current = null; };
  }, [owner]);
  // Coming back from Checkout through the browser's history restores this page as it was left.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => { if (event.persisted) setBusy(null); };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  function begin() {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    return abort.signal;
  }
  /** Starts a hosted Stripe page (Checkout or the billing portal), waits until it is ready and follows it. */
  async function openHosted(kind: 'checkout' | 'portal') {
    if (busy) return;
    const signal = begin(), chosen = plan;
    setBusy(kind); setStatus('');
    try {
      let operation: BillingOperation = kind === 'checkout'
        ? await client.startCheckout(chosen, requestKey.current, signal) : await client.openBillingPortal(requestKey.current, signal);
      // The server has the operation; a later press asks for a new one.
      requestKey.current = crypto.randomUUID();
      const deadline = Date.now() + HOSTED_WAIT_MS;
      while (operation.status === 'pending') {
        if (Date.now() > deadline) throw new Error('The request timed out. Please try again.');
        await pause(operation.retryAfterMs ?? 1000, signal);
        operation = await client.getBillingOperation(operation.id, signal);
      }
      if (operation.kind === kind && operation.status === 'ready' && operation.url) { window.location.assign(operation.url); return; }
      throw new Error('The service is unavailable. Please try again.');
    } catch (error) {
      if (!signal.aborted && !isAbortError(error)) { setStatus(errorText(error)); setBusy(null); }
    }
  }
  async function activate() {
    if (busy) return;
    const signal = begin();
    setBusy('activate'); setStatus('');
    try {
      await client.activateFreePeriod(signal);
      if (signal.aborted) return;
      await onSessionRefresh();
    } catch (error) {
      if (!signal.aborted && !isAbortError(error)) setStatus(errorText(error));
    } finally { if (!signal.aborted) setBusy(null); }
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
          <li>{t('Every eligible match from the last 14 days')}</li>
          <li>{t('Live updates as matching jobs arrive')}</li>
          <li>{t('Saved searches and followed companies')}</li>
          <li>{t('Priority for your company requests')}</li>
        </ul>
        <p className="small-print">{t('Employers can’t buy a place in your results.')}</p>
      </div>
      {session ? <div className="membership-choice" aria-busy={busy !== null}>
        {box?.kind === 'free-week' ? <div className="membership-trial">
          <span className="eyebrow">{t('Your first week')}</span>
          <h2>{t('Start with full access.')}</h2>
          <p>{t('Try your edition free for a week. No card required.')}</p>
          <button type="button" className="button dark" id="start-free-week" disabled={busy !== null}
            onClick={() => { if (box.action === 'sign-in') onSignIn(); else void activate(); }}>{t('Start your free week ↗')}</button>
        </div> : box?.kind === 'status' ? <div className="membership-status">
          <span className="eyebrow">{t(box.eyebrow)}</span>
          {box.line ? <p>{box.line}</p> : null}
        </div> : null}
        {view.plans ? <fieldset className="plan-options" disabled={busy !== null}>
            <legend>{t('Choose your rhythm')}</legend>
            {membershipPlans.map(option => <label className="plan-option" key={option.plan}>
              <input type="radio" name="billing-period" value={option.plan} checked={plan === option.plan} onChange={() => { setPlan(option.plan); requestKey.current = crypto.randomUUID(); }} />
              <span><b>{t(option.name)}</b><small>{t('Cancel renewal at any time')}</small></span>
              <strong>{planPrice(option, locale)}<span>{t(option.per)}</span></strong>
            </label>)}
          </fieldset> : null}
        {view.action ? <button type="button" className="button dark membership-submit" id="membership-submit" disabled={busy !== null}
          aria-busy={busy === 'checkout' || busy === 'portal'}
          onClick={() => { if (view.action === 'sign-in') onSignIn(); else void openHosted(view.action === 'manage' ? 'portal' : 'checkout'); }}>
          {t(view.action === 'manage' ? 'Manage plan ↗' : 'Continue with Plus ↗')}</button> : null}
        <p className="settings-hint">{t(view.hint)}</p>
        <p id="membership-status" role="status" className={status ? undefined : 'sr-only'}>{notice(status)}</p>
      </div> : null}
    </div>
  </section>;
}
