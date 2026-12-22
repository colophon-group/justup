// "Where the roles are.": the hiring countries on a fixed-scale globe beside the five with the most listings.
import { release } from '../../shared/release.ts';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { CompanyHiringFootprint } from '../../api/types';
import { useInterfaceLocale } from '../../i18n/LocaleProvider';
import { useMissing } from './ReportFigures.tsx';
import { countryPainter, globePaths, hiringCentre, home, rotate, wheelRotation, type CountryBoundary, type Orientation } from './globe';

/** Countries named beside the globe; the rest of the list stays readable to screen readers. */
const LISTED_COUNTRIES = 5;
/** Degrees per arrow key press. */
const KEY_STEP = 8;

export function CompanyGlobe({ footprint, limited, paused }: { footprint?: CompanyHiringFootprint | undefined; limited: boolean; paused: boolean }) {
  const { locale, t } = useInterfaceLocale();
  const id = useId();
  const sphere = useRef<HTMLDivElement>(null);
  const frame = useRef<number | null>(null);
  const moved = useRef(false);
  const drag = useRef<{ id: number; x: number; y: number; touch: boolean; locked: boolean } | null>(null);
  const touchObserver = useRef<{ document: Document; listener: (event: globalThis.PointerEvent) => void } | null>(null);
  const observed = footprint?.state === 'observed', missing = useMissing()(paused ? { state: 'unavailable' } : footprint, limited);
  const [boundaries, setBoundaries] = useState<Readonly<Record<string, CountryBoundary>> | null>(null);
  useEffect(() => {
    if (import.meta.env.SSR || boundaries) return;
    let current = true;
    void release.load('country-boundaries', () => import('./country-boundaries')).then(({ countryBoundaries }) => {
      if (current) setBoundaries(countryBoundaries);
    }).catch(() => { /* The coastlines and the country list remain if the map asset cannot load. */ });
    return () => { current = false; };
  }, [boundaries]);
  const hiring = useMemo(() => observed ? footprint.countries : [], [observed, footprint]);
  const initial = useMemo<Orientation>(() => boundaries && hiringCentre(boundaries, hiring) || home, [boundaries, hiring]);
  const orientation = useRef(initial);
  const [view, setView] = useState(initial);
  useEffect(() => {
    // The view centres on the hiring countries once their shapes arrive, unless the reader has already turned it.
    if (moved.current) return;
    orientation.current = initial; setView(initial);
  }, [initial]);
  const paths = useMemo(() => globePaths(view), [view]);
  const painters = useMemo(() => {
    if (!boundaries) return null;
    const codes = new Set(hiring.map(country => country.code));
    return { land: countryPainter(boundaries, Object.keys(boundaries).filter(code => !codes.has(code))), hiring: countryPainter(boundaries, [...codes]) };
  }, [boundaries, hiring]);
  const land = useMemo(() => painters?.land(view) ?? [], [painters, view]);
  const countryPaths = useMemo(() => painters?.hiring(view) ?? [], [painters, view]);
  const names = useMemo(() => new Intl.DisplayNames(locale, { type: 'region' }), [locale]);
  const ranked = useMemo(() => [...hiring].sort((a, b) => b.count - a.count), [hiring]);
  function update(longitude: number, latitude = 0, reset = false) {
    if (!reset && longitude === 0 && latitude === 0) return;
    moved.current = !reset;
    orientation.current = reset ? initial : rotate(orientation.current, longitude, latitude);
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => { frame.current = null; setView(orientation.current); });
  }
  function onSphere(x: number, y: number) {
    const bounds = sphere.current?.getBoundingClientRect();
    return bounds && Math.hypot(x - bounds.left - bounds.width / 2, y - bounds.top - bounds.height / 2) <= bounds.width * 100 / 220;
  }
  function cancelDrag() {
    const active = drag.current; drag.current = null;
    const observer = touchObserver.current; touchObserver.current = null;
    observer?.document.removeEventListener('pointerdown', observer.listener, true);
    if (active && sphere.current?.hasPointerCapture(active.id)) sphere.current.releasePointerCapture(active.id);
  }
  useEffect(() => {
    const target = sphere.current!;
    const wheel = (event: WheelEvent) => { if (onSphere(event.clientX, event.clientY)) update(wheelRotation(event)); };
    // Native scrolling and Ctrl/pinch browser zoom remain available over the sphere.
    target.addEventListener('wheel', wheel, { passive: true });
    return () => { target.removeEventListener('wheel', wheel); cancelDrag(); if (frame.current !== null) cancelAnimationFrame(frame.current); };
  }, []);
  function start(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || !onSphere(event.clientX, event.clientY)) return;
    if (drag.current) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, touch: event.pointerType === 'touch', locked: false };
    event.currentTarget.setPointerCapture(event.pointerId);
    if (event.pointerType === 'touch') {
      // A second contact can start outside the globe, before native pinch cancellation.
      const document = event.currentTarget.ownerDocument;
      const listener = (event: globalThis.PointerEvent) => { if (event.pointerType === 'touch' && !event.isPrimary) cancelDrag(); };
      touchObserver.current = { document, listener };
      document.addEventListener('pointerdown', listener, { passive: true, capture: true });
    }
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const previous = drag.current;
    if (!previous || previous.id !== event.pointerId) return;
    if (previous.touch && !previous.locked) {
      const dx = Math.abs(event.clientX - previous.x), dy = Math.abs(event.clientY - previous.y);
      if (Math.max(dx, dy) < 6) return;
      if (dy > dx) { end(event); return; }
    }
    const width = event.currentTarget.getBoundingClientRect().width;
    update((previous.x - event.clientX) * 180 / width, previous.touch ? 0 : (event.clientY - previous.y) * 180 / width);
    drag.current = { ...previous, x: event.clientX, y: event.clientY, locked: true };
  }
  function end(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    cancelDrag();
  }
  function key(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // Each arrow moves the surface its way, as a drag in that direction does.
    const directions: Record<string, readonly [number, number]> = { ArrowLeft: [KEY_STEP, 0], ArrowRight: [-KEY_STEP, 0], ArrowUp: [0, -KEY_STEP], ArrowDown: [0, KEY_STEP], Home: [0, 0] };
    const direction = directions[event.key];
    if (!direction) return;
    event.preventDefault(); update(...direction, event.key === 'Home');
  }
  return <section className="report-footprint report-section company-footprint" aria-labelledby={`${id}-title`}>
    <div className="report-section-heading"><span className="eyebrow">{t('THE HIRING FOOTPRINT')}</span></div>
    <h2 id={`${id}-title`}>{t('Where the roles are.')}</h2>
    <div className="report-footprint-body">
      <div ref={sphere} className="company-globe" role="group" tabIndex={0} aria-label={t(observed ? 'Hiring country globe' : 'Neutral world globe')} aria-describedby={`${id}-evidence ${id}-instructions`} aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home"
        onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onKeyDown={key}>
        <svg viewBox="-110 -110 220 220" aria-hidden="true" focusable="false">
          <defs>
            <pattern id={`${id}-dots`} width="3.5" height="3.5" patternUnits="userSpaceOnUse"><circle cx=".7" cy=".7" r=".32" className="globe-dot" /></pattern>
            <radialGradient id={`${id}-shade`} cx="34%" cy="28%" r="74%"><stop offset="58%" className="globe-shade-clear" /><stop offset="100%" className="globe-shade-edge" /></radialGradient>
          </defs>
          <circle className="globe-ocean" r="100" />
          <circle r="100" fill={`url(#${id}-dots)`} />
          <path className="globe-grid" d={paths.grid} />
          {boundaries ? land.map(({ code, path }) => path ? <path key={code} className="globe-other-land" fillRule="evenodd" d={path} /> : null)
            : <path className="globe-land" d={paths.land} />}
          {countryPaths.map(({ code, path }) => path ? <path key={code} className="globe-country" data-country={code} fillRule="evenodd" d={path} /> : null)}
          <circle r="100" fill={`url(#${id}-shade)`} />
          <circle className="globe-rim" r="100" />
        </svg>
      </div>
      <div className="report-country-list">
        {observed ? <ul aria-label={t('Countries in recent listings')}>
          {ranked.map(({ code, count }, index) => <li key={code} className={index < LISTED_COUNTRIES ? undefined : 'sr-only'}>
            <span>{names.of(code) ?? code}</span> <b>{count.toLocaleString(locale)}</b>
          </li>)}
        </ul> : missing ? null : <span className="eyebrow">{t('UNKNOWN')}</span>}
        <p id={`${id}-evidence`}>{observed ? t('Country locations identified for {known} of {total} recent listings.', {
          known: footprint.knownSampleSize.toLocaleString(locale), total: footprint.sampleSize.toLocaleString(locale),
        }) : missing ?? t('Hiring countries are unknown.')}</p>
        <p className="globe-hint">{t('Drag or scroll to rotate.')}</p>
        <p className="sr-only" id={`${id}-instructions`}>{t('Use arrow keys to rotate and Home to reset. On touch screens, drag horizontally to rotate or vertically to scroll the page. Scrolling over the globe also scrolls the page. Browser zoom stays available.')}</p>
        <button type="button" className="text-link globe-reset" onClick={() => update(0, 0, true)}>{t('Reset view')}</button>
      </div>
    </div>
  </section>;
}
