// Looks at the public site and decides what the operator hears. Read before changing what counts as a problem or when
// a mail goes out. Everything outside comes in as a function, so this file knows no Cloudflare and no account.
import { readBuild, readHealth } from '../frontend/health.mjs';

const MINUTE_MS = 60_000, DAY_MS = 24 * 60 * MINUTE_MS;
export const TRIES = 4, MAX_IMPORT_AGE_MS = 6 * 60 * MINUTE_MS, MAX_DAILY = 3;
// A mail refused this often gives way to the next thing to tell.
const MAX_REFUSALS = 3;
const STATUS = '`ssh justup-deploy@<host> status`', HEALTH = '`node deploy/frontend/site.mjs health`';
// The most serious first: `text` is what is wrong, `effect` what readers notice and `todo` where the operator starts.
export const PROBLEMS = {
  site: { name: 'No answer from the site', text: 'The site does not answer: the public page or the health address fails.', effect: 'Readers probably cannot use it at all.',
    todo: `Run ${STATUS}. Without an answer, the host or its network is down. If all services run, look at the tunnel and the site Worker in the Cloudflare dashboard.` },
  service: { name: 'Service not ready', text: 'The site answers, but the service behind it is not ready: the API or the runner is away, or a part that the API checks fails.', effect: 'Without the API readers see no listings, and without the runner no search is read. When only a part fails, they may notice nothing yet.',
    todo: `Run ${HEALTH}, which names the part, then ${STATUS}.` },
  paused: { name: 'Listings paused', text: 'Listings are paused.', effect: 'Readers see no results.', todo: `The next accepted import ends it. Run ${HEALTH}, which says why the last one failed, then ${STATUS}, which says whether its timer runs.` },
  imports: { name: 'No new listings', text: 'No import of listings was accepted for more than 6 hours.', effect: 'Readers see no new positions, and the listings pause if it lasts.', todo: `Run ${HEALTH}, which says why the last one failed, then ${STATUS}, which says whether its timer runs.` },
};
const explain = key => `${PROBLEMS[key].text} ${PROBLEMS[key].effect}\nWhat to do: ${PROBLEMS[key].todo}`;
const describe = (key, since) => `${explain(key)}\nFirst seen at ${minutes(since)}.`;
// One text for all problems: the same mail is sent at every look of the day, and only an unchanged one is not delivered again.
const FORGETFUL = `Something is wrong, and the outside check cannot use its memory. This is its only mail about it today, whatever else starts or ends; it comes every day until the problem or that of the memory ends. The Worker's cron events in the Cloudflare dashboard show the failed runs. At least one of these is wrong:

${Object.keys(PROBLEMS).map(explain).join('\n\n')}
`;
const UNRECORDED = `A problem of the site is over, but the outside check cannot write that to its memory. A new problem that starts today may stay untold, and a later one is told once a day without its time.
What to do: look at the Worker's cron events in the Cloudflare dashboard.
`;
// `build` holds the ID that was told last, or the first one ever seen, the newest one and how often it changed between them.
const EMPTY = { open: {}, build: null, waiting: null, sent: { day: null, count: 0 }, heldOn: null };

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

const changeOf = ({ told, newest, changes }) => `The build ID that the site reports changed from ${told} to ${newest}${changes > 1 ? `, with ${changes - 1} other${changes > 2 ? 's' : ''} between` : ''}. This repeats what the site says of itself and does not prove what runs there. If you started no deployment and no rollback, someone else may have: compare it with ${STATUS}.`;

// A site that is down or names no build has not changed.
function noteBuild(state, id) {
  const { build } = state;
  if (!id || id === build?.newest) return state;
  return { ...state, build: build ? { ...build, newest: id, changes: build.changes + 1 } : { told: id, newest: id, changes: 0 } };
}

// Compares with what was told. Returns the same state, or a new one with the mail that tells the difference.
function decide(state, { problems, unknown }, at) {
  const today = dayOf(at), { waiting } = state, sent = state.sent.day === today ? state.sent.count : 0;
  // Its text and what it told stay as they are while a mail waits, so that a repeated one arrives once.
  if (waiting ? waiting.refusals < MAX_REFUSALS : state.heldOn === today) return state;
  const open = {};
  for (const key of Object.keys(PROBLEMS)) {
    if (problems.includes(key)) open[key] = state.open[key] ?? at;
    else if (unknown.includes(key) && state.open[key]) open[key] = state.open[key];
  }
  const started = Object.keys(open).filter(key => !state.open[key]), ended = Object.keys(state.open).filter(key => !open[key]);
  const lasting = Object.keys(open).filter(key => state.open[key]);
  // What lasts is told again in the first mail of each day, before anything else can use that mail up.
  const reminds = lasting.length && !sent && !(waiting && dayOf(Date.parse(waiting.key)) === today);
  // A new build alone uses no mail that a problem of the same day may need.
  const changed = state.build?.changes > 0, news = started.length || ended.length || reminds || changed && !sent;
  if (!news && (waiting || !state.heldOn)) return state;

  // What a lost mail told of a build was not told.
  const build = waiting?.build ? { ...state.build, told: waiting.build.told, changes: waiting.build.changes + state.build.changes } : state.build, tells = build?.changes > 0 ? build : null;
  const wrong = [...started, ...lasting], [word, first] = started.length ? ['New', started[0]] : ended.length ? ['Over', ended[0]] : lasting.length ? ['Still wrong', lasting[0]] : [];
  const others = wrong.filter(key => key !== first).length;
  const subject = [first ? `${word}: ${PROBLEMS[first].name}${others ? ` (${others} more wrong)` : ''}` : !tells && 'Nothing is wrong now', tells && 'New build'].filter(Boolean).join(', ');
  const parts = [];
  if (waiting) parts.push(`The mail "${waiting.subject}" of ${minutes(Date.parse(waiting.key))} was not accepted and is not sent again.`);
  else if (state.heldOn) parts.push(`No more mails were sent on ${state.heldOn}, because the daily limit was reached.`);
  parts.push(...started.map(key => describe(key, open[key])), ...ended.map(key => `${PROBLEMS[key].name}: this is over. It was first seen at ${minutes(state.open[key])}.`));
  if (lasting.length) parts.push('Still wrong:', ...lasting.map(key => describe(key, open[key])));
  if (!wrong.length && (first || !tells || state.heldOn)) parts.push('Nothing is wrong now.');
  const last = sent >= MAX_DAILY - 1;
  if (tells) parts.push(changeOf(tells));
  if (last) parts.push(`This is the last mail today: the limit of ${MAX_DAILY} a day is reached. The first look after ${minutes(midnightAfter(at))} tells what is wrong then.`);
  return { ...state, open, build: build && { told: build.newest, newest: build.newest, changes: 0 }, heldOn: last ? today : null,
    waiting: { key: new Date(at).toISOString(), subject, text: `${parts.join('\n\n')}\n`, refusals: 0, build: tells } };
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
    if (!await post(state.waiting)) { await save({ ...state, waiting: { ...state.waiting, refusals: state.waiting.refusals + 1 } }); return; }
    const day = dayOf(now());
    await save({ ...state, waiting: null, sent: { day, count: state.sent.day === day ? state.sent.count + 1 : 1 } });
  };

  try { state = await store.read() ?? EMPTY; } catch { remembers = false; }
  if (state.waiting) await deliver();
  const seen = await look(origin, request, now, wait);
  const build = seen.problems.includes('site') ? null : await readBuild(origin, request).catch(() => null);
  if (remembers) {
    const { waiting } = state, next = decide(noteBuild(state, build), seen, now());
    if (next !== state) { await save(next); if (remembers && state.waiting !== waiting) await deliver(); }
  }
  // Without a record of the end the problem still counts as told, so the next one like it would stay silent.
  const mayMail = !remembers && state.heldOn !== dayOf(now());
  const unrecorded = Object.keys(state.open).some(key => !seen.problems.includes(key) && !seen.unknown.includes(key));
  if (mayMail && unrecorded) await post({ key: `${dayOf(now())}/end-not-recorded`, subject: 'Over: a problem', text: UNRECORDED });
  const unread = noteBuild(state, build).build;
  if (mayMail && unread?.newest !== state.build?.newest && unread.changes) {
    await post({ key: `${dayOf(now())}/build-not-recorded`, subject: 'New build', text: `${changeOf(unread)}\n\nThe outside check cannot write this to its memory and repeats it every day until it can.\n` });
  }
  // Resend delivers it once under the day's key. What was told today, waits to be told or has no mails left needs none.
  const toldToday = state.waiting || state.sent.day === dayOf(now());
  if (mayMail && seen.problems.some(key => !state.open[key] || !toldToday)) {
    await post({ key: `${dayOf(now())}/without-memory`, subject: 'Something is wrong', text: FORGETFUL });
  }
  return { problems: seen.problems, remembers, refusals };
}
