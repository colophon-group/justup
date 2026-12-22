// Looks at the public site and decides what the operator hears. Read before changing what counts as a problem or when
// a mail goes out. Everything outside comes in as a function, so this file knows no Cloudflare and no account.
import { readBuild, readHealth } from '../frontend/health.mjs';

const MINUTE_MS = 60_000, DAY_MS = 24 * 60 * MINUTE_MS;
export const TRIES = 4, MAX_IMPORT_AGE_MS = 6 * 60 * MINUTE_MS, MAX_DAILY = 3;
export const PROBLEMS = {
  site: { name: 'No answer from the site', text: 'The site does not answer: the public page or the health address fails. The host, its network, the tunnel or the site Worker can be the cause.' },
  service: { name: 'Service not ready', text: 'The site answers, but the service behind it is not ready: the API or the runner is away, or a part that the API checks fails, such as the deletion journal, a cleanup or a model provider. The health address says which.' },
  imports: { name: 'No new listings', text: 'No import of listings was accepted for more than 6 hours.' },
  paused: { name: 'Listings paused', text: 'Listings are paused, so readers see no results.' },
};
// One text for all problems: the same mail is sent at every look of the day, and only an unchanged one is not delivered again.
const FORGETFUL = `Something is wrong, and the outside check cannot use its memory. This is its only mail about it today, whatever else starts or ends. The health address says more. It is at least one of these:

${Object.values(PROBLEMS).map(({ text }) => `- ${text}`).join('\n')}
`;
const UNRECORDED = `A problem of the site is over, but the outside check cannot write that to its memory. A new outage may not be told until its memory works again.
`;
// `builds` holds the build ID that was told last, or the first one ever seen, and those that came after it.
const EMPTY = { open: {}, builds: [], waiting: null, sent: { day: null, count: 0 }, heldOn: null };

const dayOf = at => new Date(at).toISOString().slice(0, 10);
const minutes = at => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const midnightAfter = at => Math.floor(at / DAY_MS) * DAY_MS + DAY_MS;

async function pageAnswers(origin, request) {
  const response = await request(`${origin}/`, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  // Its text is not needed; an unread body would keep the connection.
  await response.body?.cancel().catch(() => {});
  return response.status === 200 && /^text\/html\b/u.test(response.headers.get('Content-Type') ?? '');
}

// The problems of one try, and those it can say nothing about because the health answer is missing.
async function tryOnce(origin, request, now) {
  const [page, health] = await Promise.all([pageAnswers(origin, request).catch(() => false),
    readHealth(origin, request).catch(error => ({ failed: error.code === 'not_from_api' ? 'service' : 'site' }))]);
  const problems = page && health.failed !== 'site' ? [] : ['site'];
  if (health.failed) return health.failed === 'service' ? { problems: [...problems, 'service'], unknown: ['imports', 'paused'] } : { problems, unknown: ['service', 'imports', 'paused'] };
  if (!health.ready || health.failing.length) problems.push('service');
  if (health.acceptedAt === null || now() - health.acceptedAt > MAX_IMPORT_AGE_MS) problems.push('imports');
  if (health.paused) problems.push('paused');
  return { problems, unknown: [] };
}

// A site that fails is asked again within the same look, so that a deployment sends nothing. One good try is enough. The
// age of the listings does not change in a minute and needs no second try.
async function look(origin, request, now, wait) {
  for (let left = TRIES; ; await wait(MINUTE_MS)) {
    const seen = await tryOnce(origin, request, now);
    if (!--left || !seen.problems.some(problem => problem === 'site' || problem === 'service')) return seen;
  }
}

const changeOf = builds => `The build ID that the site reports changed from ${builds[0]} to ${builds.slice(1).join(', then to ')}. This repeats what the site says of itself and does not prove what runs there. If you started no deployment and no rollback, someone else may have.`;

// A site that is down or names no build has not changed.
function noteBuild(state, build) {
  return build && build !== state.builds.at(-1) ? { ...state, builds: [...state.builds, build] } : state;
}

// Compares with what was told. Returns the same state, or a new one with the mail that tells the difference.
function decide(state, { problems, unknown }, at) {
  const today = dayOf(at);
  if (state.heldOn === today) return state;
  const open = {};
  for (const key of Object.keys(PROBLEMS)) {
    if (problems.includes(key)) open[key] = state.open[key] ?? at;
    else if (unknown.includes(key) && state.open[key]) open[key] = state.open[key];
  }
  const started = Object.keys(open).filter(key => !state.open[key]), ended = Object.keys(state.open).filter(key => !open[key]), changed = state.builds.length > 1;
  if (!state.heldOn && !started.length && !ended.length && !changed) return state;

  let subject, parts;
  if (state.heldOn) {
    const wrong = Object.entries(open).map(([key, since]) => `${PROBLEMS[key].text} Seen since ${minutes(since)}.`);
    subject = 'mails go on';
    parts = [`No more mails were sent on ${state.heldOn}, because the daily limit was reached.`, ...wrong.length ? ['Wrong now:', ...wrong] : ['Nothing is wrong now.']];
  } else {
    subject = [started.length ? 'a problem started' : ended.length && 'a problem ended', changed && 'the build changed'].filter(Boolean).join(', ');
    parts = [...started.map(key => `${PROBLEMS[key].text} Seen at ${minutes(at)}.`), ...ended.map(key => `${PROBLEMS[key].name}: this is over. It was first seen at ${minutes(state.open[key])}.`)];
  }
  if (changed) parts.push(`${changeOf(state.builds)} Seen at ${minutes(at)}.`);
  const last = (state.sent.day === today ? state.sent.count : 0) >= MAX_DAILY - 1;
  if (last) parts.push(`This is the last mail today: the limit of ${MAX_DAILY} a day is reached. The first look after ${minutes(midnightAfter(at))} tells what is wrong then.`);
  return { ...state, open, builds: state.builds.slice(-1), heldOn: last ? today : null, waiting: { key: new Date(at).toISOString(), subject, text: `${parts.join('\n\n')}\n` } };
}

async function mailId(key) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`outside/${key}`));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

// One run. `store` has read() and write(state); `send` takes one mail and rejects when it was not accepted. The state is
// written with its mail before the mail goes out, so a run that is cut off sends the same mail again under the same id.
export async function check({ origin, request, now, wait, store, send }) {
  let state = EMPTY, remembers = true;
  const refusals = [];
  const post = async ({ key, subject, text }) => {
    try { await send({ id: await mailId(key), subject: `Justup, seen from outside: ${subject}`, text }); return true; } catch (error) { refusals.push(error.status ?? error.code ?? 'no answer'); return false; }
  };
  const save = async next => { try { await store.write(next); state = next; } catch { remembers = false; } };
  const deliver = async () => {
    if (!await post(state.waiting)) return;
    const day = dayOf(now());
    await save({ ...state, waiting: null, sent: { day, count: state.sent.day === day ? state.sent.count + 1 : 1 } });
  };

  try { state = await store.read() ?? EMPTY; } catch { remembers = false; }
  if (state.waiting) await deliver();
  const seen = await look(origin, request, now, wait);
  const noted = noteBuild(state, seen.problems.includes('site') ? null : await readBuild(origin, request).catch(() => null));
  // While a mail waits, its text and what it told stay as they are. The next one tells what changed since.
  if (remembers) {
    const next = noted.waiting ? noted : decide(noted, seen, now()), decided = next.waiting !== state.waiting;
    if (next !== state) { await save(next); if (remembers && decided) await deliver(); }
  }
  // Without a record of the end the problem still counts as told, so the next one like it would stay silent.
  const mayMail = !remembers && state.heldOn !== dayOf(now());
  const unrecorded = Object.keys(state.open).some(key => !seen.problems.includes(key) && !seen.unknown.includes(key));
  if (mayMail && unrecorded) await post({ key: `${dayOf(now())}/end-not-recorded`, subject: 'a problem ended', text: UNRECORDED });
  if (mayMail && noted.builds.length > 1) {
    await post({ key: `${dayOf(now())}/build-not-recorded`, subject: 'the build changed', text: `${changeOf(noted.builds)}\n\nThe outside check cannot write this to its memory and repeats it every day until it can.\n` });
  }
  // Resend delivers it once under the day's key. What is known to have been told, and a day without mails left, need none.
  if (mayMail && seen.problems.some(key => !state.open[key])) {
    await post({ key: `${dayOf(now())}/without-memory`, subject: 'a problem', text: FORGETFUL });
  }
  return { problems: seen.problems, remembers, refusals };
}
