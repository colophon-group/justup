// Public paths identify public documents. Workspace navigation stays in one mounted app.
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { parseInterfaceLocale, type InterfaceLocale } from '../i18n/locales.ts';
export type { InterfaceLocale } from '../i18n/locales.ts';
export type Route =
  | { page: 'jobs'; locale: InterfaceLocale }
  | { page: 'companies'; locale: InterfaceLocale }
  | { page: 'request'; locale: InterfaceLocale }
  | { page: 'membership'; locale: InterfaceLocale }
  | { page: 'company'; id: string; locale: InterfaceLocale }
  | { page: 'invalid'; locale: InterfaceLocale };

/** Pages that live on the workspace root under a hash. */
const hashPages = { '#request': 'request', '#membership': 'membership' } as const;
const hashPage = (hash: string) => Object.hasOwn(hashPages, hash) ? hashPages[hash as keyof typeof hashPages] : null;

// An unprefixed document has a render locale, but does not override a reader's preferences.
export function explicitRouteLocale(pathname: string): InterfaceLocale | undefined {
  const locale = parseInterfaceLocale(pathname.split('/').filter(Boolean)[0]);
  return locale && locale !== 'en' ? locale : undefined;
}
export function readRoute(pathname: string, hash = ''): Route {
  const parts = pathname.split('/').filter(Boolean);
  const parsed = parseInterfaceLocale(parts[0]);
  const locale = parsed ?? 'en';
  if (parsed) parts.shift();
  if (!parts.length) return { page: hashPage(hash) ?? 'jobs', locale };
  if (parts[0] === 'companies' && parts.length === 1) return { page: 'companies', locale };
  if (parts[0] === 'companies' && parts.length === 2) {
    try {
      const id = decodeURIComponent(parts[1]!);
      if (id && !/[\x00-\x1f/\\]/.test(id)) return { page: 'company', id, locale };
    } catch { /* Malformed IDs are missing pages, never upstream paths. */ }
  }
  return { page: 'invalid', locale };
}
export function pageHref(page: 'jobs' | 'companies' | 'request' | 'membership' | 'company', locale: InterfaceLocale = 'en', id?: string): string {
  const prefix = locale === 'en' ? '' : `/${locale}`;
  if (page === 'company') return `${prefix}/companies/${encodeURIComponent(id || '')}`;
  if (page === 'companies') return `${prefix}/companies`;
  return `${prefix}/#${page}`;
}
export function navigate(href: string) {
  const url = new URL(href, location.href);
  history.pushState(null, '', url);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
/** Goes on to the current address of the same page; Back does not return to the earlier one. */
export function replaceLocation(href: string) {
  history.replaceState(history.state, '', new URL(href, location.href));
  window.dispatchEvent(new PopStateEvent('popstate'));
}
/** Navigates as a followed link does: a page other than the workspace opens at its top. */
export function openPage(href: string) {
  navigate(href);
  if (readRoute(location.pathname, location.hash).page !== 'jobs') window.scrollTo({ top: 0, behavior: 'instant' });
}
/** Where the reader left a page that stays mounted behind the others. */
interface Place { scroll: number; focused: HTMLElement | null }
const kept = (page: Route['page']) => page === 'jobs' || page === 'companies' ? page : null;
/** `returnFocus` holds the control that was focused in the page being returned to, until the page change has given it the focus. */
export function useRoute(initialRoute?: Route): { route: Route; returnFocus: MutableRefObject<HTMLElement | null> } {
  const [route, setRoute] = useState(() => initialRoute ?? readRoute(location.pathname, location.hash));
  const current = useRef(route);
  const places = useRef<Partial<Record<'jobs' | 'companies', Place>>>({}), returnFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const update = (event?: Event) => {
      const next = readRoute(location.pathname, location.hash);
      const left = kept(current.current.page), entered = kept(next.page), changed = current.current.page !== next.page;
      if (changed && left) {
        // Once the page is hidden the focus is gone.
        const active = document.activeElement;
        places.current[left] = { scroll: window.scrollY, focused: active instanceof HTMLElement && active.closest('#main') ? active : null };
      }
      // The workspace always opens where it was left. The catalogue does so for the browser's Back and Forward; a link opens it at its top.
      const place = changed && (entered === 'jobs' || entered && event?.isTrusted) ? places.current[entered] : undefined;
      if (changed) returnFocus.current = place?.focused ?? null;
      current.current = next;
      setRoute(next);
      if (place || changed && entered === 'jobs') requestAnimationFrame(() => window.scrollTo({ top: place?.scroll ?? 0, behavior: 'instant' }));
    };
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[href]');
      if (!link || link.target || link.hasAttribute('download')) return;
      const target = new URL(link.href, location.href);
      if (target.origin !== location.origin || (target.pathname === location.pathname && target.hash !== '#jobs' && !hashPage(target.hash))) return;
      const next = readRoute(target.pathname, target.hash);
      if (next.page === 'invalid' || target.search) return;
      event.preventDefault();
      // Keep the workspace mounted and its search/scroll state intact when returning.
      openPage(target.href);
    };
    window.addEventListener('popstate', update);
    window.addEventListener('hashchange', update);
    document.addEventListener('click', click);
    update();
    return () => {
      window.removeEventListener('popstate', update);
      window.removeEventListener('hashchange', update);
      document.removeEventListener('click', click);
    };
  }, []);
  return { route, returnFocus };
}
