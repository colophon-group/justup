// The time behind the edition date: a page that stays open or sleeps past midnight shows the new day.
import { useEffect, useState } from 'react';
import { editionDay } from './topbar.ts';

/** `rendered` is the time of the server's HTML; the page starts with it so that hydration matches. */
export function useEditionTime(rendered: string | undefined): string {
  const [time, setTime] = useState(() => rendered ?? new Date().toISOString());
  useEffect(() => {
    let midnight: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(midnight);
      const now = new Date(), next = new Date(now);
      next.setHours(24, 0, 0, 0);
      midnight = setTimeout(update, next.getTime() - now.getTime());
      setTime(shown => editionDay(shown, undefined) === editionDay(now.toISOString(), undefined) ? shown : now.toISOString());
    };
    update();
    // Timers stand still while a device sleeps or a page rests in the browser's history.
    document.addEventListener('visibilitychange', update);
    window.addEventListener('pageshow', update);
    return () => { clearTimeout(midnight); document.removeEventListener('visibilitychange', update); window.removeEventListener('pageshow', update); };
  }, []);
  return time;
}
