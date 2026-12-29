// Cloudflare Turnstile, which checks that a person asks for a sign-in code. Its script comes from Cloudflare, only once
// the sign-in dialog needs it (https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/).
import { ApiError } from '../../api/client.ts';
import type { InterfaceLocale } from '../../i18n/locales.ts';

interface Turnstile {
  render: (container: HTMLElement, options: Record<string, unknown>) => string | undefined;
  remove: (widget: string) => void;
}
const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const LOAD_LIMIT_MS = 15_000, ANSWER_LIMIT_MS = 60_000;
const unavailable = () => new ApiError(0, 'person_check_unavailable', 'The check that you’re a person isn’t working right now. Try again in a few minutes or use another browser.');
// Only this browser knows the reason, such as a wrong site key: the server is never asked.
const log = (reason: unknown) => { console.error('Person check failed', reason); };

let loading: Promise<Turnstile> | null = null;
/** Loads the script once. A failed load is tried again by the next call. */
export function loadTurnstile(): Promise<Turnstile> {
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    const fail = () => { clearTimeout(limit); script.remove(); loading = null; reject(unavailable()); };
    const limit = setTimeout(() => { log('no answer'); fail(); }, LOAD_LIMIT_MS);
    script.src = SCRIPT; script.async = true; script.onerror = fail;
    script.onload = () => {
      const { turnstile } = window as { turnstile?: Turnstile };
      if (!turnstile) { fail(); return; }
      clearTimeout(limit); resolve(turnstile);
    };
    document.head.append(script);
  });
  return loading;
}

export interface PersonCheckRequest {
  siteKey: string;
  action: string;
  locale: InterfaceLocale;
  container: HTMLElement;
  signal: AbortSignal;
  /** Cloudflare asks this reader to tick a box. */
  onQuestion: () => void;
}
/** Runs one check in `container` and returns its token, which is good for one request. Most readers see nothing of it. */
export async function checkPerson({ siteKey, action, locale, container, signal, onQuestion }: PersonCheckRequest): Promise<string> {
  const turnstile = await loadTurnstile();
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    let widget: string | undefined, ended = false;
    const end = (settle: () => void) => {
      if (ended) return;
      ended = true; clearTimeout(limit); signal.removeEventListener('abort', cancel);
      if (widget !== undefined) turnstile.remove(widget);
      settle();
    };
    const cancel = () => end(() => reject(signal.reason));
    const failWith = (reason: unknown) => { log(reason); end(() => reject(unavailable())); };
    const giveUp = () => failWith('no answer');
    let limit = setTimeout(giveUp, ANSWER_LIMIT_MS);
    signal.addEventListener('abort', cancel);
    try {
      widget = turnstile.render(container, {
        sitekey: siteKey, action, language: locale, theme: 'light', appearance: 'interaction-only', 'response-field': false,
        // The flexible widget needs 300 pixels.
        size: container.clientWidth < 300 ? 'compact' : 'flexible',
        // Our own message says what to do after a failure. A reader who takes long to answer gets a new box.
        retry: 'never', 'refresh-timeout': 'auto',
        callback: (token: string) => end(() => resolve(token)),
        'error-callback': (code: unknown) => { failWith(code); return true; }, 'unsupported-callback': () => failWith('unsupported browser'),
        // From here on the reader decides how long it takes; closing the dialog ends it.
        'before-interactive-callback': () => { clearTimeout(limit); onQuestion(); },
        'after-interactive-callback': () => { clearTimeout(limit); if (!ended) limit = setTimeout(giveUp, ANSWER_LIMIT_MS); },
      });
    } catch (error) { failWith(error); return; }
    if (widget === undefined && !ended) failWith('no widget');
    else if (widget !== undefined && ended) turnstile.remove(widget);
  });
}
