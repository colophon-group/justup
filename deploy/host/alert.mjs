// Mails the operator when a Justup problem starts, changes or ends. Read before changing what is watched or when a
// mail goes out. systemd starts it every five minutes and whenever a unit fails; each run looks at everything, so it
// does not matter what started it. What was found, and what the operator has been told of it, is kept in one file on the volume.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { sendAlert, validAccount } from '../../server/alert-mail.mjs';
import { SOURCE_FIELDS } from '../../server/source-contract.mjs';
import { CHECKS, describePart, isSilent, readHealth, readSignInCodes, UNNAMED } from '../frontend/health.mjs';

const VOLUME = '/srv/justup_preview';
const SERVICES = ['justup-preview-api.service', 'justup-preview-runner.service', 'justup-preview-tunnel.service'];
const INGEST = 'justup-ingest.service', INGEST_TIMER = 'justup-ingest.timer', API = 'justup-preview-api.service', RUNNER = 'justup-preview-runner.service', BILLING_LOG = 'the log of Stripe events', OUTSIDE = 'the outside check';
const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
// justup-deploy counts with the same number.
export const DEFAULT_MAX_DAILY = 6;
export const REMINDER_AGE_MS = 12 * HOUR_MS;
// An activation ends within minutes. Until then its restarts are not problems; after that it was cut off.
export const ACTIVATION_MS = 15 * 60_000;
// A problem has ended when it has been away for this long; one that comes back sooner is still the same. An ingest that
// fails every other hour is away for an hour each time.
export const WELL_MS = 90 * 60_000;
// Below this a sweep or a deployment soon fails. justup-deploy refuses one below 5 GB on the root disk.
const DISKS = { 'the volume': { least: 512 * 1024 ** 2, of: volume => volume }, 'the root disk': { least: 6e9, of: () => '/' } };
// What the API and the runner write once to their log when only an operator can settle something at Stripe. The log is
// deleted within a week, so each one is mailed. `id` names the field with the Stripe ID that is needed for it; of an event
// without one only the number is told. An account ID never is: `where` says where to find it.
export const BILLING_EVENTS = {
  payment_during_deletion: { id: 'subscriptionId', form: /^sub_[A-Za-z0-9]{1,128}$/u,
    todo: 'A reader paid while the account was being deleted. Refund the payment of each subscription in Stripe. The account is gone, so nothing else shows this' },
  stripe_customer_unknown: { id: 'customerId', form: /^cus_[A-Za-z0-9]{1,128}$/u,
    todo: 'Stripe reports customers that no account here knows, after a restore. Cancel their subscriptions, refund what was paid and ask them to subscribe again' },
  billing_check_unresolved: { todo: 'The subscription or the deletion of these accounts could not be settled with Stripe three times in a row. After a restore their paid access stays paused until a check succeeds. Look them up in Stripe. While Stripe cannot be reached, one account stands for all', where: 'the logs of the API and the runner, which name the accounts and the reason' },
  account_deletion_overdue: { todo: 'Readers confirmed the deletion of their account more than a day ago, and it still waits for the end of their subscription. End it in Stripe', where: 'the log of the API, which names the accounts' },
};
const IDS_A_MAIL = 50;
const EMPTY = { problems: {}, restarts: {}, codeMail: { limits: {}, failedAt: null }, billing: { cursor: null, waiting: {} }, lookedAt: null, sent: { day: null, count: 0, names: [], held: null }, unsent: false, answeredSince: null };

const dayOf = at => new Date(at).toISOString().slice(0, 10), nextDay = at => Math.floor(at / DAY_MS) * DAY_MS + DAY_MS;
const minutes = at => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// The runner's events about sign-in mail, reduced to known names and periods.
export function codeMailEvents(output) {
  const events = [];
  for (const line of output.split('\n')) {
    if (!line.includes('"sign_in_mail_')) continue;
    let value; try { value = JSON.parse(line); } catch { continue; }
    const name = /^sign_in_mail_(limit_near|limit_reached|quota_exhausted|failed)$/u.exec(value?.event)?.[1];
    if (name) events.push({ name, period: /^\d{4}-\d\d(?:-\d\d)?$/u.test(value.period) ? value.period : null });
  }
  return events;
}

// The Stripe events after the last one read, and the place of the last. A place that cannot be read keeps the old one, so
// that nothing is skipped.
export function billingEvents(output) {
  const events = [];
  let cursor = null;
  for (const line of output.split('\n')) {
    cursor = /^-- cursor: (\S{1,1000})$/u.exec(line)?.[1] ?? cursor;
    if (!Object.keys(BILLING_EVENTS).some(name => line.includes(`"${name}"`))) continue;
    let value; try { value = JSON.parse(line); } catch { continue; }
    if (!Object.hasOwn(BILLING_EVENTS, value?.event ?? '')) continue;
    const { id, form } = BILLING_EVENTS[value.event];
    events.push({ name: value.event, id: form?.test(value[id]) ? value[id] : null });
  }
  return { cursor, events };
}

// The log is searched by journalctl itself, because the ordinary lines of a long break do not fit into memory here. The end of
// the log is read first: whether a search that found nothing says where it ended is not certain. A search that prints both the
// lines and its end is exact, so no event is lost or read twice. `--lines` would reverse the order of a search.
function readBillingEvents(journal, cursor) {
  const units = [`--unit=${API}`, `--unit=${RUNNER}`], end = billingEvents(journal(...units, '--lines=1', '--show-cursor')).cursor;
  let output = '';
  try { output = journal(...units, ...cursor ? [`--after-cursor=${cursor}`] : [], `--grep=${Object.keys(BILLING_EVENTS).join('|')}`, '--show-cursor'); }
  // journalctl ends with 1 when nothing matches, and also when it fails, but then it says why.
  catch (error) { if (error.status !== 1 || error.stderr !== '') throw error; }
  const found = billingEvents(output);
  return { cursor: found.cursor ?? end, events: found.events };
}

// What was read and not mailed yet: for each event how often, since when, and the Stripe IDs.
function billingState({ cursor, waiting }, seen, now) {
  if (!seen) return { cursor, waiting };
  const next = { ...waiting };
  for (const { name, id } of seen.events) {
    const { count, since, ids } = next[name] ?? { count: 0, since: now, ids: [] };
    // One thing to settle can be written twice, when what was cut off after the first line is repeated.
    if (id === null || !ids.includes(id)) next[name] = { count: count + 1, since, ids: id === null ? ids : [...ids, id] };
  }
  return { cursor: seen.cursor ?? cursor, waiting: next };
}
const describeEvent = (name, { count, since, ids }) => {
  const { todo, id, where } = BILLING_EVENTS[name], told = ids.slice(0, IDS_A_MAIL), unnamed = count - ids.length;
  return `Stripe: ${todo}.\n${count} since ${minutes(since)}${id ? `: ${[...told, ...ids.length > told.length ? [`${ids.length - told.length} more in the next mail`] : [], ...unnamed ? [`${unnamed} without a readable ID, see the log of the runner`] : []].join(', ')}` : `. See ${where}`}.`;
};
// What is left for the next mail.
const eventsAfterMail = waiting => Object.fromEntries(Object.entries(waiting).filter(([, { ids }]) => ids.length > IDS_A_MAIL)
  .map(([name, { since, ids }]) => [name, { count: ids.length - IDS_A_MAIL, since, ids: ids.slice(IDS_A_MAIL) }]));

// The used-up limits, each until its day or month ends, and the last code mail that was given up.
function codeMailState({ limits, failedAt }, events, now) {
  const next = Object.fromEntries(Object.entries(limits).filter(([, { until }]) => until > now));
  for (const { name, period } of events) {
    if (name === 'failed') failedAt = now;
    else if (name === 'quota_exhausted') next.Resend = { until: nextDay(now), used: 'refuses mail, because its quota is used up' };
    else if (period !== null) {
      const [year, month, day] = period.split('-').map(Number), until = day ? Date.UTC(year, month - 1, day + 1) : Date.UTC(year, month, 1);
      if (until > now) next[period] = { until, used: name === 'limit_reached' ? 'has no code mails left' : 'has used 80% of its code mails' };
    }
  }
  return { limits: next, failedAt };
}

// What is wrong now. `units` is null when the service manager gave no answer, `health` when the site gave none; what they
// would show is then left as it was. `signIn` is null when the site did not say whether codes can be sent.
function findProblems(previous, { units, health, signIn, codeMail, activatingSince, disks, billing }, now) {
  const found = {}, open = name => previous.problems[name]?.wellSince === undefined ? previous.problems[name] : undefined;
  const leave = name => { if (open(name)) found[name] = open(name).summary; };
  for (const name of SERVICES) {
    if (!units) { leave(name); continue; }
    const { active, sub, restarts } = units[name] ?? {};
    // A service between two crashes looks healthy, but its restart count has grown since the last look.
    if (active === 'failed' || sub?.startsWith('auto-restart') || restarts > (previous.restarts[name] ?? restarts)) found[name] = 'keeps stopping';
    else if (active !== 'active') found[name] = 'is not running';
  }
  if (!units) { found['service manager'] = 'does not say which services run'; leave(INGEST_TIMER); }
  else if (units[INGEST_TIMER]?.active !== 'active') found[INGEST_TIMER] = 'is not running';
  if (units && billing === null) found[BILLING_LOG] = 'cannot be read, so a refund that is owed could be missed';
  if (activatingSince !== null) found.activation = 'was cut off, and the running release is not proven';
  for (const [name, free] of Object.entries(disks)) if (free === null || free < DISKS[name].least) found[name] = free === null ? 'does not say how much space is free' : 'is almost full';

  if (!health) found.site = 'does not answer';
  else if (!health.ready) found.site = 'is not ready';
  for (const { name, failure } of (health?.failing ?? []).map(describePart)) found[name] = failure;
  // Without an answer a part that failed still counts as failing.
  if (!health) for (const name of Object.keys(previous.problems)) if (name.startsWith(UNNAMED) || Object.values(CHECKS).some(part => part.name === name)) leave(name);

  // The outside check cannot tell itself that its mails stopped.
  const silent = health ? isSilent(health.watchers, 'outside', previous.answeredSince ?? now, now) : null;
  if (silent) found[OUTSIDE] = 'has given no sign for more than an hour: it does not run, or its mails are refused. Look at the cron events of the Worker justup-outside-check in the Cloudflare dashboard';
  else if (silent === null) leave(OUTSIDE);

  // Only a sweep accepted after the problem started or came back ends it: neither a run in progress nor a restarted host does.
  // The API judges the age of the listings, which also grows while the source stands still. A run in progress may be about to
  // renew them, so that alone starts no problem before it ends; the time limit of its unit bounds the wait.
  const known = open(INGEST), running = units?.[INGEST]?.active === 'activating', old = Boolean(health?.outdated || health?.paused) && health.acceptedAt !== null;
  const failed = units?.[INGEST]?.active === 'failed' || health?.lastRun?.status === 'failed';
  if (failed || (known ? old || !(health?.acceptedAt > known.from) : old && !running)) found[INGEST] = 'has no accepted sweep: the last one failed, was refused or is overdue, or the source stands still';

  const CODES = 'sign-in codes', LIMITS = 'sign-in mail', FAILURES = 'sign-in delivery';
  if (signIn?.enabled === false) found[CODES] = `cannot be requested${signIn.resumesAt === null ? '' : ` before ${minutes(signIn.resumesAt)}`}`;
  else if (!signIn) leave(CODES);
  const limits = Object.entries(codeMail.limits).sort(([a], [b]) => a < b ? -1 : 1).map(([name, { used }]) => `${name} ${used}`);
  if (limits.length) found[LIMITS] = `is limited: ${limits.join('; ')}`;
  if (codeMail.failedAt !== null && now - codeMail.failedAt < HOUR_MS) found[FAILURES] = 'gave up code mails within the last hour; the log of the runner has the reason';
  return found;
}

// The state after a look. A problem remembers what the operator was told about it, so that nothing is told twice and nothing
// is lost while no mail can be sent. `logLine(unit)` is asked only for a new or changed problem.
function note(previous, seen, now, logLine) {
  const codeMail = codeMailState(previous.codeMail, seen.codeMailEvents, now), found = findProblems(previous, { ...seen, codeMail }, now), problems = {};
  for (const name of new Set([...Object.keys(previous.problems), ...Object.keys(found)])) {
    const known = previous.problems[name], summary = found[name];
    if (summary === undefined) {
      if (known.told.length) problems[name] = { ...known, wellSince: known.wellSince ?? now };
      continue;
    }
    const { wellSince, ...rest } = known ?? { since: now, from: now, told: [] };
    problems[name] = { ...rest, summary, from: wellSince === undefined ? rest.from : now,
      log: known?.summary === summary ? known.log : name.endsWith('.service') ? logLine(name) ?? 'no structured line; read the journal' : null };
  }
  const ingest = problems[INGEST];
  if (ingest && ingest.wellSince === undefined && !ingest.reminded && now - (seen.health?.changedAt ?? ingest.since) >= REMINDER_AGE_MS) {
    // A problem that is already this old when it is first seen needs no second mail.
    ingest.reminded = true;
    if (ingest.told.length) ingest.reminder = `${INGEST} still has no accepted sweep, or the source stands still, after 12 hours.`;
  }
  return { ...previous, problems, codeMail, answeredSince: seen.health ? previous.answeredSince ?? now : null, billing: billingState(previous.billing, seen.billing, now), lookedAt: now, restarts: seen.units ? Object.fromEntries(SERVICES.map(name => [name, seen.units[name]?.restarts ?? 0])) : previous.restarts };
}

// Resend delivers a mail with the same `id` once within 24 hours, so the day is in it: a text that comes back is sent again.
const compose = (subject, text, day) => ({ subject, text: text.slice(0, 8000), id: createHash('sha256').update(`${day}\n${subject}\n${text}`).digest('hex') });
const describe = (name, { summary, since, log }) => `${name} ${summary}.\nFirst seen at ${minutes(since)}.${log ? `\nLog: ${log}` : ''}`;

// The mail that is due, with the state to keep once it was sent, or null. It is made from what is wrong now, so after a
// time without mail one mail tells it all. At most `maxDaily` mails go out in a UTC day, because sign-in codes go out under
// the same Resend plan. The second half of them is kept for problems that were not told that day.
function dueMail(state, now, maxDaily) {
  let { sent } = state;
  if (sent.day !== dayOf(now)) sent = { day: dayOf(now), count: 0, names: [], held: null, resumes: sent.held };
  if (sent.count >= maxDaily) return null;
  const open = Object.entries(state.problems).filter(([, { wellSince }]) => wellSince === undefined);
  const started = open.filter(([, { summary, told }]) => !told.includes(summary)), reminded = open.filter(([, { reminder }]) => reminder);
  const ended = Object.entries(state.problems).filter(([, { wellSince }]) => now - wellSince >= WELL_MS);
  const events = Object.entries(state.billing.waiting), news = [...started, ...events].map(([name]) => name);
  const kept = sent.count >= Math.ceil(maxDaily / 2) && news.every(name => sent.names.includes(name));
  if (!sent.resumes && (kept || !news.length && !reminded.length && !ended.length)) return null;

  const others = open.filter(entry => !started.includes(entry)), last = sent.count === maxDaily - 1;
  const parts = [...sent.resumes ? [`No more mails were sent on ${sent.resumes}, because the daily limit was reached.`] : [], ...events.map(([name, event]) => describeEvent(name, event)), ...started.map(([name, problem]) => describe(name, problem)),
    ...reminded.map(([, { reminder }]) => reminder), ...ended.map(([name, { since, wellSince }]) => `${name} is well again since ${minutes(wellSince)}. The problem was first seen at ${minutes(since)}.`),
    ...sent.resumes ? [others.length ? `Still wrong:\n${others.map(([name, { summary, since }]) => `${name} ${summary}. First seen at ${minutes(since)}.`).join('\n')}` : started.length ? 'Nothing else is wrong now.' : 'Nothing is wrong now.'] : [],
    ...last ? [`This is the last mail today: the limit of ${maxDaily} a day is reached. The next one comes after ${minutes(nextDay(now))}. Until then, justup-deploy status and the logs show what happens.`] : []];
  const subject = started.length ? 'Justup: a problem started' : events.length ? 'Justup: something to settle at Stripe' : reminded.length ? 'Justup: a problem goes on' : ended.length ? 'Justup: a problem ended' : 'Justup: mails go on';
  const problems = Object.fromEntries(Object.entries(state.problems).filter(entry => !ended.some(([name]) => name === entry[0])).map(([name, { reminder, ...problem }]) =>
    [name, started.some(([other]) => other === name) ? { ...problem, told: [...problem.told, problem.summary] } : problem]));
  return { mail: compose(subject, `${parts.join('\n\n')}\n`, dayOf(now)), after: { ...state, problems, billing: { ...state.billing, waiting: eventsAfterMail(state.billing.waiting) },
    sent: { day: sent.day, count: sent.count + 1, names: [...new Set([...sent.names, ...news])], held: last ? sent.day : null } } };
}

// What is sent while the state cannot be kept: everything that is wrong, with one key for a part of the day. Resend sends one
// mail for a key and refuses the others, so the number of mails stays at half the daily limit without any memory.
function mailWithoutState(state, now, maxDaily) {
  const parts = Math.min(6, Math.floor(maxDaily / 2)), part = Math.floor(now % DAY_MS / (DAY_MS / parts));
  const open = Object.entries(state.problems).filter(([, { wellSince }]) => wellSince === undefined);
  return { ...compose('Justup: the operator mail lost its memory', `The state of the operator mail in alert/state.json cannot be read or written, so this mail repeats what is wrong, at most ${parts} times a day.\n\n${[...Object.entries(state.billing.waiting).map(([name, event]) => describeEvent(name, event)), ...open.map(([name, problem]) => describe(name, problem))].join('\n\n') || 'Nothing else is wrong.'}\n`),
    id: createHash('sha256').update(`without state ${dayOf(now)} ${part}`).digest('hex') };
}

// The last JSON line of a unit, reduced to fields that hold codes and counts. Anything else could hold personal data.
export function safeLogLine(output) {
  const code = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(value), count = value => Number.isSafeInteger(value);
  const counts = (value, names) => Object.fromEntries(names.filter(name => count(value?.[name])).map(name => [name, value[name]]));
  for (const line of output.trimEnd().split('\n').reverse()) {
    let value; try { value = JSON.parse(line); } catch { continue; }
    if (value === null || typeof value !== 'object') continue;
    const safe = {};
    for (const key of ['event', 'status', 'error', 'code']) if (code(value[key])) safe[key] = value[key];
    if (value.refused && typeof value.refused === 'object') safe.refused = counts(value.refused, ['stored', 'expected', 'received', 'distinct', 'malformed', 'missing', 'redated']);
    // The source fields that broke the contract, by the names the ingest asks for.
    const fields = SOURCE_FIELDS.map(field => [field, counts(value.fields?.[field], ['missing', 'type', 'length'])]).filter(([, found]) => Object.keys(found).length);
    if (fields.length) safe.fields = Object.fromEntries(fields);
    for (const key of ['found', 'durationMs']) if (count(value[key])) safe[key] = value[key];
    if (Object.keys(safe).length) return JSON.stringify(safe);
  }
  return null;
}

export function parseUnits(output) {
  return Object.fromEntries(output.trim().split(/\n\n+/u).map(block => {
    const values = Object.fromEntries(block.split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    return [values.Id, { active: values.ActiveState, sub: values.SubState, restarts: Number(values.NRestarts ?? 0) }];
  }));
}

// A file that holds no state is started anew, which tells everything that is wrong once more.
function readState(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return EMPTY; throw error; }
  try { const state = JSON.parse(text); return Object.keys(EMPTY).every(key => Object.hasOwn(state, key)) ? state : EMPTY; } catch { return EMPTY; }
}
function writeState(path, state) {
  const descriptor = openSync(`${path}.new`, 'w', 0o600);
  try { writeFileSync(descriptor, JSON.stringify(state)); fsyncSync(descriptor); } finally { closeSync(descriptor); }
  renameSync(`${path}.new`, path);
}
const freeBytes = path => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; };

// One look. What was found is stored before a mail is sent, and that it was told after, so a run that is cut off sends the
// same mail again, under the same key. Nothing that cannot be read or stored stops a mail.
export async function check({ volume = VOLUME, now = Date.now(), command = run, free = freeBytes, health, signIn, send, maxDaily }) {
  const path = join(volume, 'alert/state.json'), quietly = (read, otherwise) => { try { return read(); } catch { return otherwise; } };
  const activatingSince = quietly(() => statSync(join(volume, '.activating')).mtimeMs, null);
  let state = EMPTY, broken = null;
  try { state = readState(path); } catch (error) { broken = error; }
  if (activatingSince === null || now - activatingSince >= ACTIVATION_MS) {
    const journal = (...args) => command('/usr/bin/journalctl', '--namespace=justup', ...args, '--output=cat', '--no-pager');
    const units = quietly(() => parseUnits(command('/usr/bin/systemctl', 'show', '--property=Id,ActiveState,SubState,NRestarts', ...SERVICES, INGEST, INGEST_TIMER)), null);
    // A minute more than since the last look: an event read twice changes nothing.
    const since = Math.floor(Math.max(state.lookedAt ?? 0, now - DAY_MS) / 1000) - 60;
    const events = quietly(() => codeMailEvents(journal(`--unit=${RUNNER}`, `--since=@${since}`, '--lines=2000')), []);
    // From where the last look ended, however long ago. The first look, or one after the state was lost, reads the whole log.
    const billing = quietly(() => readBillingEvents(journal, state.billing.cursor), null);
    const disks = Object.fromEntries(Object.entries(DISKS).map(([name, { of }]) => [name, quietly(() => free(of(volume)), null)]));
    // It names itself only while its mails go out, so that the outside check tells when they do not.
    state = note(state, { units, health: await health(broken || state.unsent ? null : 'host'), signIn: await signIn(), codeMailEvents: events, billing, activatingSince, disks }, now, unit => quietly(() => safeLogLine(journal(`--unit=${unit}`, '--lines=50')), null));
  }
  if (!broken) try { writeState(path, state); } catch (error) { broken = error; }
  if (broken) {
    await send(mailWithoutState(state, now, maxDaily));
    throw Object.assign(new Error('The state cannot be kept.', { cause: broken }), { code: 'state_unavailable' });
  }
  const due = dueMail(state, now, maxDaily);
  if (!due) { if (state.unsent) writeState(path, { ...state, unsent: false }); return; }
  try { await send(due.mail); } catch (error) { writeState(path, { ...state, unsent: true }); throw error; }
  writeState(path, { ...due.after, unsent: false });
}

export function run(command, ...args) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 20_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

// One lost request is not a problem of the site, and neither are codes that stop while the runner restarts.
async function patiently(read, settled, wait = () => sleep(30_000)) {
  let answer = null;
  for (const last of [false, true]) {
    try { answer = await read(); if (settled(answer)) return answer; } catch { answer = null; }
    if (!last) await wait();
  }
  return answer;
}
export const patientHealth = (origin, { request = fetch, wait, watcher } = {}) => patiently(() => readHealth(origin, request, watcher), () => true, wait);
export const patientSignIn = (origin, { request = fetch, wait } = {}) => patiently(() => readSignInCodes(origin, request), ({ enabled }) => enabled, wait);

// The account and the limit from the unit's environment.
export function alertConfigFromEnv(env) {
  const { JUSTUP_ALERT_EMAIL: email, JUSTUP_ALERT_RESEND_API_KEY: apiKey } = env, maxDaily = Number(env.JUSTUP_ALERT_MAX_DAILY ?? DEFAULT_MAX_DAILY);
  if (!validAccount({ apiKey, email }) || !Number.isSafeInteger(maxDaily) || maxDaily < 2) throw new Error('Set JUSTUP_ALERT_EMAIL, JUSTUP_ALERT_RESEND_API_KEY and, if at all, JUSTUP_ALERT_MAX_DAILY to at least 2');
  return { apiKey, email, maxDaily };
}

// The host starts this through the link to the active release.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const { maxDaily, ...account } = alertConfigFromEnv(process.env);
    const { publicOrigin } = JSON.parse(readFileSync(new URL('../frontend/site.json', import.meta.url), 'utf8'));
    await check({ health: watcher => patientHealth(publicOrigin, { watcher }), signIn: () => patientSignIn(publicOrigin), maxDaily, send: mail => sendAlert({ ...account, ...mail }) });
  } catch (error) {
    console.error(JSON.stringify({ event: 'alert', status: 'failed', error: error.code ?? 'internal_error' }));
    process.exitCode = 1;
  }
}
