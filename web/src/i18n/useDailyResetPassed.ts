// Texts that name the end of a daily limit stop being true when it comes.
import { useEffect, useState } from 'react';
import { nextDailyReset } from './locales.ts';

/** Whether the first 00:00 UTC after `since` has passed; null: no daily limit is shown. */
export function useDailyResetPassed(since: number | null): boolean {
  const reset = since === null ? null : nextDailyReset(since);
  const [, render] = useState(0);
  useEffect(() => {
    if (reset === null || Date.now() >= reset) return;
    const check = () => { if (Date.now() >= reset) render(count => count + 1); };
    // A sleeping device can hold the timer back, so a page that becomes visible checks too.
    const timer = window.setTimeout(check, reset - Date.now() + 100);
    document.addEventListener('visibilitychange', check);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', check); };
  }, [reset]);
  return reset !== null && Date.now() >= reset;
}
