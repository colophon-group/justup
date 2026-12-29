// Looks at the public site and decides what the operator hears. Read before changing what counts as a problem or when
// a mail goes out. Everything outside comes in as a function, so this file knows no Cloudflare and no account.
import { CHECKS, isSilent, readBuild, readHealth } from '../frontend/health.mjs';

const MINUTE_MS = 60_000, HOUR_MS = 60 * MINUTE_MS, DAY_MS = 24 * HOUR_MS;
export const TRIES = 4, MAX_IMPORT_AGE_MS = 6 * HOUR_MS, MAX_AHEAD_MS = 5 * MINUTE_MS, MAX_DAILY = 10;
// A mail that was tried this often gives way to the next thing to tell.
const MAX_TRIED = 3;
// Some mails go out only in the looks that start these hours: without a memory, because nothing says what was already told, and
// a mail that got no answer often enough, because Cloudflare may have delivered it each time.
const SELDOM_MS = 3 * HOUR_MS, LOOK_EVERY_MS = 5 * MINUTE_MS;
const STATUS = '`ssh justup-deploy@<host> status`', HEALTH = '`node deploy/frontend/site.mjs health`';
// The most serious first: `text` is what is wrong, `effect` what readers notice and `todo` where the operator starts.
export const PROBLEMS = {
  site: { name: 'No answer from the site', text: 'The site does not answer: the public page or the health address fails.', effect: 'Readers probably cannot use it at all.',
    todo: `Run ${STATUS}. Without an answer, the host or its network is down. If all services run, look at the tunnel and the site Worker in the Cloudflare dashboard. Cloudflare error 1027 on the page means the daily Workers limit is used up. It ends at 00:00 UTC, and a rollback does not help.` },
  service: { name: 'Service not ready', text: 'The site answers, but the service behind it is not ready: the API or the runner is away, or a part that the API checks fails.', effect: 'Without the API readers see no listings, and without the runner no search is read. When only a part fails, they may notice nothing yet.',
    todo: `Run ${HEALTH}, which names the part, then ${STATUS}.` },
  paused: { name: 'Listings paused', text: 'Listings are paused.', effect: 'Readers see no results.', todo: `The next accepted import ends it. Run ${HEALTH}, which says why the last one failed, then ${STATUS}, which says whether its timer runs.` },
  imports: { name: 'No new listings', text: 'No import of listings was accepted for more than 6 hours.', effect: 'Readers see no new positions, and the listings pause if it lasts.', todo: `Run ${HEALTH}, which says why the last one failed, then ${STATUS}, which says whether its timer runs.` },
  unnamed: { name: 'A check inside the service', text: 'A check inside the service reports a problem. This outside check is older than the service and has no words for it.', effect: 'Readers may notice nothing yet.',
    todo: `Run ${HEALTH} from the release that runs, which explains it. Then deploy the outside check again from that release.` },
  host: { name: 'The mail of the host', text: 'The operator mail of the host has given no sign for more than an hour: it does not run, or its mails are refused.', effect: 'Readers notice nothing, but you hear of no problem that only the host can see.',
    todo: `Run ${STATUS}. As root on the host, look at \`systemctl status justup-alert.timer\` and \`journalctl --namespace=justup -u justup-alert.service\`. Look at the state of Resend too.` },
};
const explain = key => `${PROBLEMS[key].text} ${PROBLEMS[key].effect}\nWhat to do: ${PROBLEMS[key].todo}`;
const describe = (key, since) => `${explain(key)}\nFirst seen at ${minutes(since)}.`;
const FORGETFUL = `Something is wrong, and the outside check cannot use its memory. This mail comes every three hours until the problem or that of the memory ends, and nothing else is told until then. The Worker's cron events in the Cloudflare dashboard show the failed runs. At least one of these is wrong:

${Object.keys(PROBLEMS).map(explain).join('\n\n')}
`;
const UNRECORDED = `A problem of the site is over, but the outside check cannot write that to its memory. This mail comes every three hours until it can. A new problem is told in the same way, without its time.
What to do: look at the Worker's cron events in the Cloudflare dashboard.
`;
// `address` is the hash of the address that the mails went to last. `waiting` counts all tries of its mail (`tried`) and those
// that got no answer (`lost`). `build` holds the ID that was told last, or the first one ever seen, the newest one and how often it changed between them.
// `answeredSince` says since when the health address has answered each look. While mails are held back on the day `heldOn`, `siteWell` says that the site has answered since the last mail.
const EMPTY = { open: {}, address: null, answeredSince: null, build: null, waiting: null, sent: { day: null, count: 0 }, heldOn: null, siteWell: false, siteToldAt: 0 };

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
async function tryOnce(origin, request, now, watcher) {
  const [page, health] = await Promise.all([pageAnswers(origin, request).catch(() => false),
    readHealth(origin, request, watcher, { version: false }).catch(error => ({ failed: error.code === 'not_from_api' ? 'service' : 'site' }))]);
  const problems = page && health.failed !== 'site' ? [] : ['site'];
  if (health.failed) return health.failed === 'service' ? { problems: [...problems, 'service'], unknown: ['imports', 'paused', 'unnamed', 'host'] } : { problems, unknown: ['service', 'imports', 'paused', 'unnamed', 'host'] };
  if (!health.ready || health.failing.some(part => CHECKS[part] && !CHECKS[part].works)) problems.push('service');
  if (health.failing.some(part => !CHECKS[part])) problems.push('unnamed');
  // A time in the future would count as fresh for as long as it is ahead.
  const age = now() - (health.acceptedAt ?? -Infinity);
  if (age > MAX_IMPORT_AGE_MS || age < -MAX_AHEAD_MS) problems.push('imports');
  if (health.paused) problems.push('paused');
  return { problems, unknown: [], watchers: health.watchers };
}

// A site that fails is asked again within the same look, so that a deployment sends nothing. One good try is enough. The
// age of the listings does not change in a minute and needs no second try.
async function look(origin, request, now, wait, watcher) {
  for (let left = TRIES; ; await wait(MINUTE_MS)) {
    const seen = await tryOnce(origin, request, now, watcher);
    if (!--left || !seen.problems.some(problem => ['site', 'service', 'unnamed'].includes(problem))) return seen;
  }
}

const changeOf = ({ told, newest, changes }) => `The build ID that the site reports changed from ${told} to ${newest}${changes > 1 ? `, with ${changes - 1} other${changes > 2 ? 's' : ''} between` : ''}. This repeats what the site says of itself and does not prove what runs there. If you started no deployment and no rollback, someone else may have: compare it with ${STATUS}.`;

// Adds the host's silence to a look. How long the site has answered is in the state.
function noteHost(state, { watchers, ...seen }, at) {
  if (!watchers) return [state.answeredSince === null ? state : { ...state, answeredSince: null }, seen];
  const next = state.answeredSince === null ? { ...state, answeredSince: at } : state, silent = isSilent(watchers, 'host', next.answeredSince, at);
  return [next, silent === null ? { ...seen, unknown: [...seen.unknown, 'host'] } : silent ? { ...seen, problems: [...seen.problems, 'host'] } : seen];
}

// A site that is down or names no build has not changed.
function noteBuild(state, id) {
  const { build } = state;
  if (!id || id === build?.newest) return state;
  return { ...state, build: build ? { ...build, newest: id, changes: build.changes + 1 } : { told: id, newest: id, changes: 0 } };
}

// Compares with what was told. Returns the same state, or a new one with the mail that tells the difference.
function decide(state, { problems, unknown }, at, address) {
  const today = dayOf(at), { waiting } = state, sent = state.sent.day === today ? state.sent.count : 0;
  // Its text and what it told stay as they are while a mail waits.
  if (waiting && waiting.tried < MAX_TRIED) return state;
  if (state.heldOn === today) {
    // A new outage of the site is told beyond the limit, once an hour at most.
    const down = problems.includes('site'), siteWell = state.siteWell || !state.open.site || !down;
    if (!down || !siteWell || at - state.siteToldAt < HOUR_MS) return siteWell === state.siteWell ? state : { ...state, siteWell };
    const { site: _over, ...open } = state.open; state = { ...state, open };
  }
  const open = {};
  for (const key of Object.keys(PROBLEMS)) {
    if (problems.includes(key)) open[key] = state.open[key] ?? at;
    else if (unknown.includes(key) && state.open[key]) open[key] = state.open[key];
  }
  const started = Object.keys(open).filter(key => !state.open[key]), ended = Object.keys(state.open).filter(key => !open[key]);
  const lasting = Object.keys(open).filter(key => state.open[key]);
  // What lasts is told again in the first mail of each day, before anything else can use that mail up.
  const reminds = lasting.length && !sent;
  // A new build alone uses no mail that a problem of the same day may need.
  const elsewhere = state.address !== address, moved = elsewhere || waiting?.moved === true;
  const changed = state.build?.changes > 0, news = started.length || ended.length || reminds || elsewhere || changed && !sent;
  if (!news && (waiting || !state.heldOn)) return state;

  // What a lost mail told of a build was not told.
  const build = waiting?.build ? { ...state.build, told: waiting.build.told, changes: waiting.build.changes + state.build.changes } : state.build, tells = build?.changes > 0 ? build : null;
  const wrong = [...started, ...lasting], [word, first] = started.length ? ['New', started[0]] : ended.length ? ['Over', ended[0]] : lasting.length ? ['Still wrong', lasting[0]] : [];
  const others = wrong.filter(key => key !== first).length;
  const subject = [first ? `${word}: ${PROBLEMS[first].name}${others ? ` (${others} more wrong)` : ''}` : !tells && !moved && 'Nothing is wrong now', moved && 'New address for these mails', tells && 'New build'].filter(Boolean).join(', ');
  const parts = [];
  if (waiting) parts.push(`The mail "${waiting.subject}" of ${minutes(waiting.at)} ${waiting.lost ? 'may not have arrived' : 'was refused'} and is not sent again.`);
  else if (state.heldOn) parts.push(`No more mails were sent on ${state.heldOn}, because the daily limit was reached.`);
  parts.push(...started.map(key => describe(key, open[key])), ...ended.map(key => `${PROBLEMS[key].name}: this is over. It was first seen at ${minutes(state.open[key])}.`));
  if (lasting.length) parts.push('Still wrong:', ...lasting.map(key => describe(key, open[key])));
  if (moved) parts.push('The mails of the outside check now go to this address. If you did not change it, someone else may have: a deployment of the outside check sets it.');
  if (!wrong.length && (first || !tells || state.heldOn)) parts.push('Nothing is wrong now.');
  const last = sent >= MAX_DAILY - 1;
  if (tells) parts.push(changeOf(tells));
  if (last) parts.push(`The limit of ${MAX_DAILY} mails a day is reached. Today only a new outage of the site is still told, once an hour at most. The first look after ${minutes(midnightAfter(at))} tells what is wrong then.`);
  return { ...state, open, address, build: build && { told: build.newest, newest: build.newest, changes: 0 }, sent: { day: today, count: sent + 1 }, heldOn: last ? today : null,
    siteWell: false, siteToldAt: started.includes('site') ? at : state.siteToldAt,
    waiting: { at, subject, text: `${parts.join('\n\n')}\n`, tried: 1, lost: 1, moved, build: tells } };
}

// One run, started by the schedule for `scheduledAt`. `store` has read() and write(state); `send` takes one mail and rejects
// when it was not accepted, with a `code` when it certainly did not go out. `address` stands for where it goes. Cloudflare delivers a repeated mail again. So a mail goes out only after the state holds it and
// this try: a run that is cut off sends it once more, and a memory that cannot be written stops the repeats.
export async function check({ origin, request, now, scheduledAt, wait, store, send, address }) {
  let state = EMPTY, remembers = true;
  const seldom = scheduledAt % SELDOM_MS < LOOK_EVERY_MS;
  const refusals = [];
  const post = async ({ subject, text }) => {
    try { await send({ subject: `Justup, seen from outside: ${subject}`, text }); return 'taken'; } catch (error) { refusals.push(error.code ?? 'no answer'); return error.code ? 'refused' : 'lost'; }
  };
  const save = async next => { try { await store.write(next); state = next; return true; } catch { return remembers = false; } };
  const deliver = async () => {
    const answer = await post(state.waiting);
    if (answer === 'lost') return;
    // This run knows that the mail went out, also when the memory does not take it. A refused one did not.
    state = { ...state, waiting: answer === 'taken' ? null : { ...state.waiting, lost: state.waiting.lost - 1 } };
    await save(state);
  };

  try { state = await store.read() ?? EMPTY; } catch { remembers = false; }
  if (state.waiting && (state.waiting.lost < MAX_TRIED || seldom) && await save({ ...state, waiting: { ...state.waiting, tried: state.waiting.tried + 1, lost: state.waiting.lost + 1 } })) await deliver();
  // It names itself only while its mails go out, so that the host tells when they do not.
  const looked = await look(origin, request, now, wait, state.waiting ? null : 'outside'), [noted, seen] = noteHost(state, looked, now());
  const build = seen.problems.includes('site') ? null : await readBuild(origin, request).catch(() => null);
  if (remembers) {
    const { waiting } = state, next = decide(noteBuild(noted.address ? noted : { ...noted, address }, build), seen, now(), address);
    if (next !== state && await save(next) && state.waiting !== waiting) await deliver();
  }
  if (!remembers && seldom) {
    // Without a record of the end the problem still counts as told, so the next one like it would stay silent.
    if (Object.keys(state.open).some(key => !seen.problems.includes(key) && !seen.unknown.includes(key))) await post({ subject: 'Over: a problem', text: UNRECORDED });
    const unread = noteBuild(state, build).build;
    if (unread?.newest !== state.build?.newest && unread.changes) {
      await post({ subject: 'New build', text: `${changeOf(unread)}\n\nThe outside check cannot write this to its memory and repeats it every three hours until it can.\n` });
    }
    // What today's mails told needs no other.
    if (seen.problems.some(key => !state.open[key] || state.waiting || state.sent.day !== dayOf(now()))) await post({ subject: 'Something is wrong', text: FORGETFUL });
  }
  return { problems: seen.problems, remembers, refusals };
}
