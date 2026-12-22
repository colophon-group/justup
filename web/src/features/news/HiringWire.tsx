// Published public editions move independently of a user's search; no sample stories or inferred facts.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { pageHref } from "../../app/useRoute.ts";
import { useInterfaceLocale } from "../../i18n/LocaleProvider.tsx";
import type { InterfaceLocale } from "../../i18n/locales.ts";
import type { CSSProperties, FocusEvent, ReactNode } from "react";
import type { ApiClient } from "../../api/client.ts";
import type { HiringWireEdition, HiringWireItem } from "../../api/types.ts";

const WEEK = 7 * 86_400_000;
interface Props {
  client: ApiClient;
  connected: boolean;
  reducedMotion: boolean;
  dialogOpen: boolean;
  onFocusExit: () => void;
}
/** The chip: direction and whole percent, or the two counts when the previous week had none. */
function comparison(item: HiringWireItem, locale: InterfaceLocale): { chip: string; change: string | null } {
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const { previous, current, change } = item.activity;
  if (previous === 0) return { chip: `${number.format(previous)} → ${number.format(current)}`, change: null };
  const whole = Math.round(Math.abs(change) / previous * 100);
  const sign = whole === 0 ? 0 : Math.sign(change);
  const value = sign > 0 ? `+${number.format(whole)}%` : sign < 0 ? `−${number.format(whole)}%` : `${number.format(0)}%`;
  return { chip: `${sign > 0 ? "↑" : sign < 0 ? "↓" : "→"} ${value}`, change: value };
}
function Sparkline({ daily }: { daily: readonly number[] }) {
  const maximum = Math.max(...daily), minimum = Math.min(...daily);
  const points = daily.map((value, index) =>
    `${2 + index * 5},${maximum === minimum ? 8 : 13 - (value - minimum) / (maximum - minimum) * 11}`).join(" ");
  return <svg className="wire-spark" viewBox="0 0 34 16" aria-hidden="true"><polyline points={points} /></svg>;
}
/** The edition's seven days, in UTC; its period ends at midnight after the last one. */
function periodDays(edition: HiringWireEdition, locale: InterfaceLocale): string {
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone: "UTC" })
    .formatRange(Date.parse(edition.period.start), Date.parse(edition.period.end) - 1);
}
function Story({ item, period, duplicate }: { item: HiringWireItem; period: string; duplicate: boolean }) {
  const { t, locale } = useInterfaceLocale();
  const { previous, current, daily } = item.activity;
  const facts = { period, current: current.toLocaleString(locale), previous: previous.toLocaleString(locale) };
  const { chip, change } = comparison(item, locale);
  return <li>
    <a className="wire-item" href={pageHref("company", locale, item.company.id)} tabIndex={duplicate ? -1 : undefined}
      onMouseDown={event => { if (duplicate) event.preventDefault(); }}>
      <span className="wire-company">{item.company.name}</span>
      <span className="wire-headline">{item.headlines[locale]}</span>
      <Sparkline daily={daily} />
      <span className="wire-change" aria-label={change === null
        ? t("Newly observed listings, {period}: {current}; week before: {previous}", facts)
        : t("Newly observed listings changed {change}, {period}: {current}; week before: {previous}", { change, ...facts })}>{chip}</span>
    </a>
  </li>;
}
function PublishedWire({ edition, reducedMotion, dialogOpen, onFocusExit }: {
  edition: HiringWireEdition; reducedMotion: boolean; dialogOpen: boolean; onFocusExit: () => void;
}) {
  const { t, locale } = useInterfaceLocale();
  const period = periodDays(edition, locale);
  const host = useRef<HTMLElement>(null), viewport = useRef<HTMLDivElement>(null), items = useRef<HTMLUListElement>(null);
  const [measurements, setMeasurements] = useState({ width: 0, repeats: 1 }), [keyboardReading, setKeyboardReading] = useState(false);
  const [away, setAway] = useState(() => typeof document !== "undefined" && document.hidden);
  const [offscreen, setOffscreen] = useState(false);
  const staticReading = reducedMotion || keyboardReading;
  useLayoutEffect(() => () => {
    // Recover only a focus target that is about to disappear, before host-node removal.
    if (host.current?.contains(document.activeElement)) onFocusExit();
  }, [onFocusExit]);
  useLayoutEffect(() => {
    const node = items.current, frame = viewport.current;
    if (!node || !frame) return;
    const measure = () => {
      const itemWidth = node.getBoundingClientRect().width;
      const repeats = itemWidth > 0 ? Math.max(1, Math.ceil(frame.clientWidth / itemWidth)) : 1;
      const width = itemWidth * repeats;
      setMeasurements(previous => previous.width === width && previous.repeats === repeats ? previous : { width, repeats });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node); observer.observe(frame); measure();
    return () => observer.disconnect();
  }, [edition.id, locale]);
  useEffect(() => {
    const update = () => setAway(document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  useEffect(() => {
    const node = host.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) setOffscreen(!entry.isIntersecting);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!staticReading) { if (viewport.current) viewport.current.scrollLeft = 0; return; }
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && viewport.current?.contains(focused))
      focused.scrollIntoView({ block: "nearest", inline: "start", behavior: "instant" });
  }, [staticReading]);
  const onFocus = (event: FocusEvent<HTMLElement>) => {
    if (event.target instanceof HTMLElement && viewport.current?.contains(event.target) && event.target.matches(":focus-visible")) {
      setKeyboardReading(true);
      event.target.scrollIntoView({ block: "nearest", inline: "start", behavior: "instant" });
    }
  };
  const style = { "--wire-distance": `${measurements.width}px`, "--wire-duration": `${Math.max(45, measurements.width / 27)}s` } as CSSProperties;
  return <section id="hiring-wire" ref={host} className={`hiring-wire${staticReading ? " wire-reading" : ""}`}
    aria-label={t("Company updates")} data-edition={edition.id}
    data-paused={dialogOpen || away || offscreen || !measurements.width}
    onFocusCapture={onFocus}
    onBlurCapture={event => { if (!viewport.current?.contains(event.relatedTarget)) setKeyboardReading(false); }}
    onPointerDownCapture={() => setKeyboardReading(false)}>
    <div ref={viewport} className="wire-viewport">
      <div className="wire-track" style={style}>
        <div className="wire-group">
          <ul ref={items} className="wire-items">{edition.items.map(item => <Story key={item.company.id} item={item} period={period} duplicate={false} />)}</ul>
          {Array.from({ length: measurements.repeats - 1 }, (_, index) => <ul key={index} className="wire-items wire-visual-copy" aria-hidden="true">{edition.items.map(item => <Story key={item.company.id} item={item} period={period} duplicate />)}</ul>)}
        </div>
        <div className="wire-group wire-duplicate" aria-hidden="true">{Array.from({ length: measurements.repeats }, (_, index) => <ul key={index} className="wire-items">{edition.items.map(item => <Story key={item.company.id} item={item} period={period} duplicate />)}</ul>)}</div>
      </div>
    </div>
  </section>;
}
/** Scrolls by the strip's height as it comes (1) or goes (-1), so a reader who has scrolled keeps their place. */
function holdPlace(band: HTMLElement, direction: 1 | -1) {
  // First of all, because measuring lays the page out: a browser with scroll anchoring would make the same correction again.
  const { style } = document.documentElement;
  style.setProperty("overflow-anchor", "none");
  if (window.scrollY > 0) window.scrollBy({ top: direction * band.offsetHeight, behavior: "instant" });
  requestAnimationFrame(() => requestAnimationFrame(() => style.removeProperty("overflow-anchor")));
}
/** Present only while there is an edition; its cleanup runs before the strip leaves the page. */
function Band({ children }: { children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const band = host.current;
    if (!band) return;
    holdPlace(band, 1);
    return () => holdPlace(band, -1);
  }, []);
  return <div ref={host} className="wire-band">{children}</div>;
}
/** The edition is public, so it stays up while the session changes; it is only read while connected. */
export function HiringWire({ client, connected, reducedMotion, dialogOpen, onFocusExit }: Props) {
  const [edition, setEdition] = useState<HiringWireEdition | null>(null);
  const held = useRef<HiringWireEdition | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = () => !held.current || Date.parse(held.current.expiresAt) <= Date.now();
    const show = (next: HiringWireEdition | null) => { held.current = next; setEdition(next); schedule(); };
    const expire = () => {
      if (!held.current || controller.signal.aborted) return;
      if (!expired()) { schedule(); return; }
      show(null);
      // One request at a reported deadline; stale responses never schedule another request.
      if (!document.hidden) void load();
    };
    const schedule = () => {
      clearTimeout(timer);
      if (held.current) timer = setTimeout(expire, Math.min(2_147_483_647, Math.max(0, Date.parse(held.current.expiresAt) - Date.now())));
    };
    const load = async () => {
      if (!connected || inFlight || controller.signal.aborted) return;
      inFlight = true;
      try {
        const result = await client.getHiringWire(controller.signal);
        if (controller.signal.aborted) return;
        show(result.state === "published" && Date.parse(result.edition.expiresAt) > Date.now()
          && Date.parse(result.edition.publishedAt) <= Date.now() ? result.edition : null);
      } catch {
        // A failed read never blocks search or schedules a polling loop, and keeps a current edition.
        if (!controller.signal.aborted && expired()) show(null);
      } finally { inFlight = false; }
    };
    const resume = () => {
      if (document.hidden) return;
      if (expired()) show(null);
      // The next edition is due a week after this one's period ended.
      if (!held.current || Date.parse(held.current.period.end) + WEEK <= Date.now()) void load();
    };
    document.addEventListener("visibilitychange", resume);
    schedule();
    void load();
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", resume); };
  }, [client, connected]);
  if (!edition || Date.parse(edition.expiresAt) <= Date.now()) return null;
  return <Band><PublishedWire key={edition.id} edition={edition} reducedMotion={reducedMotion} dialogOpen={dialogOpen} onFocusExit={onFocusExit} /></Band>;
}
