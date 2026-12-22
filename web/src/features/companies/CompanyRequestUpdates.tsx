// Durable request milestones are fetched only in the active owner's workspace. A confirmed request is deleted here.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, errorText, isAbortError, type ApiClient } from '../../api/client.ts';
import type { CompanyRequest } from '../../api/types.ts';
import { pageHref } from '../../app/useRoute.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
import { useConfirmation } from '../../shared/Confirmation.tsx';
import { Dialog } from '../../shared/Dialog.tsx';
import { isBeingAdded, monitoringLabel, reportDate, useMonitoringClock, type MonitoringClock } from './presentation.ts';

export function CompanyRequestUpdates({client, owner, active, latest, monitoringClock, onFollowsChanged, onDeleted}: {
  client: ApiClient;
  owner: string | undefined;
  active: boolean;
  latest: CompanyRequest | null;
  monitoringClock: MonitoringClock | null;
  /** Deleting a request may end the follow of its company. */
  onFollowsChanged: (() => void) | undefined;
  /** After a request is deleted. `last` is true when none is left, so the focus belongs elsewhere on the page. */
  onDeleted: (requestId: string, last: boolean) => void;
}) {
  const {locale, t, notice} = useInterfaceLocale();
  const confirm = useConfirmation();
  const [history, setHistory] = useState<{owner:string; items:CompanyRequest[]; failed:boolean}>();
  const [read, setRead] = useState(0);
  const [askedId, setAskedId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  const keepButton = useRef<HTMLButtonElement>(null);
  // Changes when the page or the account is left: a deletion begun before then no longer touches the question.
  const visit = useRef(0);
  // A deletion ended without the server's confirmation, so the list and the follows may be out of date.
  const unconfirmed = useRef(false);
  const currentOwner = useRef(owner); currentOwner.current = owner;
  const current = history?.owner === owner ? history : undefined;
  const items = (current?.items ?? []).filter(item => item.status === 'accepted' && item.companyId);
  const accepted = latest?.status === 'accepted' && latest.companyId
    ? items.find(item => item.id === latest.id) ?? latest : null;
  const visible = accepted ? [accepted, ...items.filter(item => item.id !== accepted.id)] : items;

  useEffect(() => {
    if (!active || !owner) return;
    const controller = new AbortController();
    client.listCompanyRequests(controller.signal).then(items => {
      if (!controller.signal.aborted) setHistory({owner, items, failed:false});
    }).catch(() => {
      if (!controller.signal.aborted) setHistory(previous => ({
        owner, items:previous?.owner === owner ? previous.items : [], failed:true,
      }));
    });
    return () => controller.abort();
  }, [active, client, owner, read]);

  useEffect(() => { visit.current++; unconfirmed.current = false; setAskedId(null); setDeleting(false); setDeleteError(''); }, [active, owner]);
  // Runs after the dialog has closed, which returns the focus to the button that is gone now.
  useLayoutEffect(() => {
    if (!focusHeading.current) return;
    focusHeading.current = false;
    heading.current?.focus();
  }, [history]);
  const asked = visible.find(item => item.id === askedId);
  const name = asked?.candidate?.name ?? asked?.input ?? '';
  const others = visible.filter(item => item.id !== askedId && item.companyId === asked?.companyId).length;
  const outcome = !isBeingAdded(asked?.candidate) ? t('Your request for {company} will be deleted. The company stays in the catalogue. If you follow it, you still will.', {company:name})
    : others === 1 ? t('This request for {company} will be deleted. Your other request for it stays.', {company:name})
    : others ? t('This request for {company} will be deleted. Your other requests for it stay.', {company:name})
    : t('Your request for {company} will be deleted. We’re still adding the company, so you’ll no longer see or follow it.', {company:name});
  // The dialog's buttons stay enabled during a deletion, so a failed one leaves the focus where it was.
  function keep(closed = false) {
    if (deleting && !closed) return;
    setAskedId(null); setDeleteError('');
    if (unconfirmed.current) { unconfirmed.current = false; readAgain(); }
  }
  function readAgain() { setRead(previous => previous + 1); onFollowsChanged?.(); }
  async function remove() {
    if (!asked || !owner || deleting) return;
    const id = asked.id, last = visible.length === 1, started = visit.current, valid = () => currentOwner.current === owner;
    setDeleting(true); setDeleteError('');
    try {
      await client.deleteCompanyRequest(id).catch(failure => {
        // Already deleted, in another tab or by an earlier attempt whose answer was lost.
        if (!(failure instanceof ApiError && failure.status === 404)) throw failure;
      });
      if (!valid()) return;
      focusHeading.current = !last;
      if (started === visit.current) { unconfirmed.current = false; setAskedId(null); }
      setHistory({owner, items:(current?.items ?? []).filter(item => item.id !== id), failed:current?.failed ?? false});
      readAgain();
      onDeleted(id, last);
      confirm('Your request has been deleted.');
    } catch (failure) {
      if (started !== visit.current) return;
      unconfirmed.current = true;
      // A session check ends the request without an answer: the question stays and can be answered again.
      if (isAbortError(failure)) return;
      // Asked again with the error if the browser closed the question meanwhile.
      setAskedId(id); setDeleteError(errorText(failure));
    } finally { if (started === visit.current) setDeleting(false); }
  }

  const at = useMonitoringClock(visible.map(item => item.setup), active ? monitoringClock : null);

  if (!active || !owner || (!visible.length && !current?.failed)) return null;
  return <section className="request-updates" aria-label={t('Your company requests')}>
    <h2 ref={heading} tabIndex={-1}>{t('Your company requests')}</h2>
    <ul>{visible.map(item => {
      const url = pageHref('company', locale, item.companyId);
      return <li key={item.id}>
        <h3>{item.candidate?.name ?? item.input}</h3>
        {item.scope ? <p>{item.scope}</p> : null}
        <a href={url}>{t(isBeingAdded(item.candidate) ? 'Being added' : 'In the company catalogue')}</a>
        {item.monitoringStartedAt ? <p>{t('Monitoring confirmed')}{' '}
          <time dateTime={item.monitoringStartedAt}>{reportDate(item.monitoringStartedAt, locale)}</time>
          {' · '}<a href={url + '#positions'}>{t('View positions')}</a>
        </p> : null}
        {item.setup && !isBeingAdded(item.candidate) ? <p>{monitoringLabel(item.setup, locale, at)}</p> : null}
        <p><button className="text-link" aria-label={t('Delete request: {company}', {company:[item.candidate?.name ?? item.input, item.scope].filter(Boolean).join(', ')})}
          aria-disabled={deleting} onClick={() => { if (!deleting) { setDeleteError(''); setAskedId(item.id); } }}>{t('Delete request')}</button></p>
      </li>;
    })}</ul>
    <button className="text-link" onClick={() => setRead(previous => previous + 1)}>{t('Refresh company requests')}</button>
    <Dialog id="delete-request-dialog" open={!!asked} onClose={keep} labelledBy="delete-request-title" describedBy="delete-request-description" initialFocus={keepButton}>
      <div className="dialog-heading"><span className="eyebrow">{t('Your company requests')}</span><button className="icon-close" aria-label={t('Keep request')} aria-disabled={deleting} onClick={() => keep()}>×</button></div>
      <h2 id="delete-request-title">{t('Delete this request?')}</h2>
      <p id="delete-request-description">{outcome}</p>
      <div className="dialog-actions"><button ref={keepButton} className="button outline" aria-disabled={deleting} onClick={() => keep()}>{t('Keep request')}</button>
        <button className="button dark" id="confirm-delete-request" aria-busy={deleting} onClick={() => void remove()}>{t('Delete request')}</button></div>
      <p role="status">{notice(deleteError)}</p>
    </Dialog>
  </section>;
}
