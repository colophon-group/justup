// Mails the operator when a Justup problem starts, changes or ends. Read before changing what is watched or when a
// mail goes out. systemd starts it every five minutes and whenever a unit fails; each run looks at everything, so it
// does not matter what started it. What was found, and what the operator has been told of it, is kept in one file on the volume.
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { sendAlert, validAccount } from '../../server/alert-mail.mjs';
import { SOURCE_FIELDS } from '../../server/source-contract.mjs';
import { CHECKS, describePart, isSilent, readHealth, readSignInCodes, UNNAMED } from '../frontend/health.mjs';

const VOLUME = '/srv/justup_preview';
const ASIDE = 'damaged deletion journal', SERVICES = ['justup-preview-api.service', 'justup-preview-runner.service', 'justup-preview-tunnel.service'];
const INGEST = 'justup-ingest.service', INGEST_TIMER = 'justup-ingest.timer', API = 'justup-preview-api.service', RUNNER = 'justup-preview-runner.service', EVENT_LOG = 'the log of events for the operator';
const BACKUP = 'justup-backup.service', BACKUP_TIMER = 'justup-backup.timer', ROOM = 'room for backups';
const ACTIVATION = 'activation', CODES = 'sign-in codes', LIMITS = 'sign-in mail', FAILURES = 'sign-in delivery', READINESS = 'readiness', UNUSED = 'use of sign-in codes', PERSON = 'check of a person', SWEEP = 'last accepted sweep', OUTSIDE = 'the outside check';
const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
// justup-deploy counts with the same number.
export const DEFAULT_MAX_DAILY = 6;
// An activation ends within minutes. Until then its restarts are not problems; after that it was cut off.
export const ACTIVATION_MS = 15 * 60_000;
// A problem has ended when it has been away for this long; one that comes back sooner is still the same. An ingest that
// fails every other hour is away for an hour each time.
export const WELL_MS = 90 * 60_000;
// Backups are due every hour and wait for an ingest, so on a slow day two of them can end more than two hours apart.
export const BACKUP_AGE_MS = 3 * HOUR_MS;
// A set is taken with the first run of each day.
export const SET_AGE_MS = DAY_MS + BACKUP_AGE_MS;
// Below this a sweep or a deployment soon fails. justup-deploy refuses one below 5 GB on the root disk.
const DISKS = { 'the volume': { least: 512 * 1024 ** 2, of: volume => volume }, 'the root disk': { least: 6e9, of: () => '/' } };
// What the operator has to know of each problem, the most serious first: what the subject says, what readers notice and what
// to do. Words in backticks are requests to justup-deploy.
export const PROBLEMS = {
  site: { title: 'readers cannot use the site', effect: 'Pages show no listings, and nobody can sign in or save anything.',
    todo: 'Send `status`, then `logs api` and `logs tunnel`. If `status` shows everything running, open the site. Cloudflare error 1027 means the daily Workers limit is used up. It ends at 00:00 UTC, and a rollback does not help. Otherwise, if it began with a deployment, send `rollback <release>` with the slot that `status` prints for `previous`.' },
  [API]: { title: 'the API is down', effect: 'While it is down, pages show no listings and nobody can sign in or save anything.',
    todo: 'Send `logs api`. It is started again by itself after a crash. When it is stopped, run `systemctl start justup-preview-api.service` as root, unless `status` says `restoreUnfinished`.' },
  'justup-preview-tunnel.service': { title: 'the tunnel to the site is down', effect: 'While it is down, pages show no listings and nobody can sign in or save anything.',
    todo: 'Send `logs tunnel`. When it is stopped, run `systemctl start justup-preview-tunnel.service` as root, unless `status` says `restoreUnfinished`.' },
  [ACTIVATION]: { title: 'a deployment was cut off', effect: 'Readers may be cut off: open the site to see.',
    todo: 'Send `status`. Then send the same `deploy` again, or `rollback <release>` with the slot that `status` prints for `previous`.' },
  [RUNNER]: { title: 'the runner is down', effect: 'While it is down, new searches do not finish and no sign-in code is sent.',
    todo: 'Send `logs runner`. When it is stopped, run `systemctl start justup-preview-runner.service` as root, unless `status` says `restoreUnfinished`.' },
  [READINESS]: { title: 'a part of the site does not work', effect: 'Listings are probably shown, but new searches or sign-in codes may not work.',
    todo: 'Send `status`, then `logs api` and `logs runner`.' },
  'the volume': { title: 'the volume is almost full', effect: 'Readers notice nothing yet. When it is full, nothing can be saved, and imports and backups fail.',
    todo: 'Send `status` for the free space. As root, `du -xh --max-depth=2 /srv/justup_preview | sort -h` shows what takes it.' },
  'deletion journal': { title: 'nobody can delete an account or a search', effect: 'Whoever deletes an account or a search gets an error, and nothing is deleted.',
    todo: 'Send `logs api` for the cause and `status` for the free space. The journal is in /srv/justup_preview/journal.' },
  [CODES]: { title: 'nobody can sign in', effect: 'Nobody gets a sign-in code. Whoever is signed in stays so.',
    todo: 'Send `logs runner`. When the code mails of a day or month are used up, they go on after it, or with a larger plan at Resend.' },
  [PERSON]: { title: 'new readers cannot sign in', effect: 'New readers get no sign-in code. Browsers that signed in before still can.',
    todo: 'Send `logs api` for the reason, and look at the Turnstile page of the Cloudflare dashboard.' },
  [INGEST]: { title: 'the listings are not renewed', effect: 'Listings get old and are then hidden.',
    todo: 'Send `logs ingest 20`. A failed run is repeated every hour. If there is no line at all, `status` shows whether the timer runs, and `systemctl status justup-ingest.service` as root why no run starts. After `sweep_incomplete`, look at the source: only when it really lists that many fewer, and `missing` is larger than `redated`, send `accept-drop <stored> <received>`. See deploy/ingest/README.md.' },
  [INGEST_TIMER]: { title: 'imports are switched off', effect: 'Listings get old and are then hidden.',
    todo: 'Send `status`. Unless it says `restoreUnfinished`, run `systemctl start justup-ingest.timer` as root.' },
  'model providers': { title: 'a model provider is off', effect: 'New searches or the AI filter are refused. Listings are still shown.',
    todo: 'Send `logs runner` and `logs api`: they name the provider and the reason, if this mail does not. Settle that with the provider, then send `clear-halt <provider> <reason>`.' },
  [FAILURES]: { title: 'sign-in codes were not delivered', effect: 'Some readers wait for a code that does not come.',
    todo: 'Send `logs runner` for the reason, and look at the state of Resend.' },
  [LIMITS]: { title: 'the sign-in mails run out', effect: 'Readers notice nothing while codes can be requested. When none are left, nobody can sign in until the day or month is over.',
    todo: 'Send `logs runner`. When readers and not abuse used them, a larger plan at Resend gives more.' },
  [UNUSED]: { title: 'many sign-in codes are not used', effect: 'Readers notice nothing yet. If the addresses are made up, the mails come back, and Resend may stop all our mail when 4% do: then nobody can sign in.',
    todo: 'Look at the bounce rate on https://resend.com/metrics now, and send `logs runner` for the numbers. Near 4%, write to the support of Resend before they stop the account.' },
  [BACKUP]: { title: 'no backup is made', effect: 'Readers notice nothing. What is saved after the last backup would be lost with the disk.',
    todo: 'Send `logs backup 20` and look up the codes in deploy/host/README.md, "Codes of a failed backup". The next run comes within the hour.' },
  [BACKUP_TIMER]: { title: 'backups are switched off', effect: 'Readers notice nothing. What is saved after the last backup would be lost with the disk.',
    todo: 'Send `status`. Unless it says `restoreUnfinished`, run `systemctl start justup-backup.timer` as root. On a new host, see "Backups" in deploy/host/README.md first.' },
  [ASIDE]: { title: 'a damaged deletion journal lies aside', effect: 'Readers notice nothing.',
    todo: 'As root, if this mail counts unreadable lines, look at them in /srv/justup_preview/journal/deletion-journal.jsonl.*.old and delete that file. Delete the earlier sets in /srv/justup_preview/backups/, which can no longer be restored, then run `systemctl start justup-backup.service` for a new one.' },
  database: { title: 'the database is getting full', effect: 'Readers notice nothing yet. When imports add nothing more, listings get old and are then hidden.',
    todo: 'Send `status` for the free space. A higher limit needs a release: see "When the database is nearly full" in deploy/ingest/README.md.' },
  [SWEEP]: { title: 'many postings are left out', effect: 'The site works, but these postings are missing or stay as they were.',
    todo: 'The format of the source has probably changed. Send `logs ingest 20`, compare a posting at the source with docs/job-data.md, and ask the maintainers of Jobseek.' },
  maintenance: { title: 'expired data is not deleted', effect: 'Readers notice nothing, but data stays longer than the privacy notice says.',
    todo: 'Send `logs api`: the lines `maintenance_failed` name the part and the error.' },
  [OUTSIDE]: { title: 'the outside check gives no sign', effect: 'Readers notice nothing, but nothing outside the host watches the site.',
    todo: 'Look at the cron events of the Worker justup-outside-check in the Cloudflare dashboard.' },
  [ROOM]: { title: 'the room for backups runs out', effect: 'Readers notice nothing. Fewer days can be restored.',
    todo: 'Send `status` for the free space. Decide for a larger volume or fewer sets.' },
  [EVENT_LOG]: { title: 'the log of events cannot be read', effect: 'A reader who is owed a refund or another task could be missed.',
    todo: 'As root, run `journalctl --namespace=justup -n 5` and look at the error. What is in the log is mailed once it can be read.' },
  'the root disk': { title: 'the root disk is almost full', effect: 'Readers notice nothing yet. Deployments are refused, and logs stop when it is full.',
    todo: 'As root, `du -xh --max-depth=2 / | sort -h` shows what takes it.' },
  'service manager': { title: 'the host does not say what runs', effect: 'Whether readers notice something is unknown: open the site.',
    todo: 'Send `status`. As root, `systemctl is-system-running` shows whether systemd answers.' },
};
// Before the first opening a closed site is told once and then left out: neither repeated nor counted. A site that was open
// before is closed again by a deployment with other notices, until somebody opens it. That is a problem like any other.
const CLOSED = 'cannot be requested, because sign-in and search are closed', CLOSED_AGAIN = `${CLOSED} again`;
const CLOSED_TEXTS = { title: 'sign-in and search are closed', effect: 'Listings stay visible, but nobody can sign in or search.',
  todo: 'Before the site opens and while new notices are not approved, this is expected and is not mailed again. Otherwise send `status` and `logs api`.' };
const CLOSED_AGAIN_TEXTS = { title: 'sign-in and search are closed again', effect: CLOSED_TEXTS.effect,
  todo: 'Unless you closed it, or new notices wait for approval, send `status`, then `open <build-id>`.' };
const settled = ({ summary, told }) => summary === CLOSED && told.includes(CLOSED);
// The state may name a problem that only another release knows.
const about = name => PROBLEMS[name] ?? { title: name.replaceAll(/[^ -~]/gu, '').slice(0, 45), effect: 'What readers notice is unknown.', todo: 'Send `status`.' };
const order = Object.keys(PROBLEMS), rank = name => { const at = order.indexOf(name); return at < 0 ? order.length : at; }, bySeverity = ([a, { summary: first }], [b, { summary: second }]) => (first === CLOSED) - (second === CLOSED) || rank(a) - rank(b);
export const FOOT = 'Send a request in backticks as: ssh justup-deploy@<host> <request>. See "Operator mail" in deploy/host/README.md.';

// What the API and the runner write to their log when only an operator can settle something. The log is
// deleted within a week, so each one is mailed. `id` names the field with the Stripe ID or the reason that is needed for it; of an event
// without one only the number is told. An account ID never is: `where` says where to find it.
// The most serious is first, as in a mail.
export const OPERATOR_EVENTS = {
  payment_during_deletion: { title: 'a refund is owed', id: 'subscriptionId', form: /^sub_[A-Za-z0-9]{1,128}$/u,
    todo: 'Stripe: A reader paid while the account was being deleted. Refund the payment of each subscription in Stripe. The account is gone, so nothing else shows this' },
  stripe_customer_unknown: { title: 'Stripe has customers without an account', id: 'customerId', form: /^cus_[A-Za-z0-9]{1,128}$/u,
    todo: 'Stripe: It reports customers that no account here knows, after a restore. Cancel their subscriptions, refund what was paid and ask them to subscribe again' },
  billing_check_unresolved: { title: 'a subscription cannot be settled with Stripe', todo: 'Stripe: The subscription or the deletion of these accounts could not be settled with Stripe three times in a row. After a restore their paid access stays paused until a check succeeds. Look them up in Stripe. While Stripe cannot be reached, one account stands for all', where: 'the logs of the API and the runner, which name the accounts and the reason' },
  account_deletion_overdue: { title: 'a confirmed deletion waits for Stripe', todo: 'Stripe: Readers confirmed the deletion of their account more than a day ago, and it still waits for the end of their subscription. End it in Stripe', where: 'the log of the API, which names the accounts' },
  dispute_without_charge: { title: 'Stripe sent a dispute without a known charge',
    todo: 'Stripe: It sent a dispute that names no known charge. The dispute changed nothing here. Look at the disputes in Stripe, and stop the renewal of that subscription there',
    where: 'the log of the API, which names the event type' },
  database_log_not_cut: { title: 'the database log is not emptied', id: 'reason', form: /^(?:busy|sqlite_[0-9]{1,5})$/u, repeat: true,
    todo: 'The API could not empty the log of the database for an hour. The log grows until the volume is full, and it keeps text that readers deleted. With the reason busy another process holds the database open: find it as the host guide describes under "The database log is not emptied". With sqlite_13 the volume is full: make room' },
  cards_only_failed: { title: 'a subscription is not limited to cards', id: 'subscriptionId', form: /^sub_[A-Za-z0-9]{1,128}$/u,
    todo: 'Stripe: It refused three times to let only cards pay these subscriptions. The readers have their access, and it is tried again by itself. Look at the subscription in Stripe' },
  opening_mail_held: { title: 'the mail about the opening of Plus waits',
    todo: 'The database was restored, and it does not know who has the mail. Until somebody says so, no reader gets it. Follow "Continue the mail about the opening" in server/README.md',
    where: 'the log of the runner' },
  opening_mail_refused: { title: 'Resend refuses the opening mail for Plus',
    todo: 'Three mails in a row were refused. Look at the key, the domain and the mails in Resend. The mails are tried again by themselves',
    where: 'the log of the runner' },
  opening_mail_late: { title: 'the Plus opening mail may not finish in time',
    todo: 'It is sent only within seven days after the opening. Send `logs runner`: the line says how many readers are open, and whether the mail waits, sales are closed or the mail limits leave too little room',
    where: 'the log of the runner' },
  opening_mail_incomplete: { title: 'readers did not get the Plus opening mail',
    todo: 'The seven days are over, and the mail is not sent any more. Send `logs runner` for the number of readers',
    where: 'the log of the runner' },
  opening_mail_unconfirmed: { title: 'some readers may not have the opening mail',
    todo: 'Resend confirmed no try for these accounts within a day, and the mail is not sent to them again. Look at the mails in Resend',
    where: 'the log of the runner, which names the accounts' },
  account_notice_overdue: { title: 'an account notice mail has waited an hour',
    todo: 'An address-change or closing notice has been queued for more than an hour without Resend accepting it. Send `logs runner` and look at Resend delivery and mail limits',
    where: 'the log of the runner' },
  payment_in_local_currency: { title: 'readers pay in another currency', id: 'subscriptionId', form: /^sub_[A-Za-z0-9]{1,128}$/u,
    todo: 'Stripe: Readers paid in another currency than our price. They have their access and nothing is owed. Switch Adaptive Pricing off in Stripe. If it is off already, nothing is left to do: these subscriptions keep their currency, so each is named once in a while' },
  database_log_cut: { title: 'the database log is emptied again',
    todo: 'The API has emptied the log of the database again. There is nothing left to do about it', where: 'the log of the API' },
};
// For a refused database and a backup that found one, because the first attempts to help can destroy what is left.
const KEEP = '. Do not restart, create or delete anything. Read "When the database is lost or refused" in the host guide first';
const IDS_A_MAIL = 50;
// What the log says of a problem that the health answer only counts: which part it is.
const FAULTS = { maintenance_failed: { problem: 'maintenance', name: ['service'] }, provider_halted: { problem: 'model providers', name: ['provider', 'reason'] } };
// Why the check of a person fails, by the reason of `person_check_unavailable`, and what to do. One that `passes` can be a short
// disturbance, so it is told only when it is still there an hour later. The API writes each reason at most once an hour.
const DEPLOY_KEYS = 'the Turnstile page of the Cloudflare dashboard, set it as deploy/frontend/README.md says and deploy the site again.';
const PERSON_REASONS = {
  not_configured: { says: 'the site has no keys for it', todo: `Take TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY from ${DEPLOY_KEYS.replace('set it', 'set them')}` },
  'invalid-input-secret': { says: 'Cloudflare does not accept the secret key', todo: `The key was replaced or belongs to another widget. Take TURNSTILE_SECRET_KEY from ${DEPLOY_KEYS}` },
  'missing-input-secret': { says: 'the secret key does not reach Cloudflare', todo: `Take TURNSTILE_SECRET_KEY from ${DEPLOY_KEYS}` },
  other_host: { says: 'the check was made for another host name', passes: true, todo: 'Compare the host names of the widget on the Turnstile page of the Cloudflare dashboard with the address of the site.' },
  no_answer: { says: 'Cloudflare gives no usable answer', passes: true, todo: 'Look at https://www.cloudflarestatus.com for Turnstile. While it lasts, nothing here helps.' },
  'internal-error': { says: 'Cloudflare reports an error of its own', passes: true, todo: 'Look at https://www.cloudflarestatus.com for Turnstile. While it lasts, nothing here helps.' },
  'bad-request': { says: 'Cloudflare does not understand the request', passes: true, todo: 'Look at https://www.cloudflarestatus.com for Turnstile. If nothing is reported there, the program of the site needs a change.' },
};
const READ = ['person_check_unavailable', ...Object.keys(OPERATOR_EVENTS), ...Object.keys(FAULTS)];
// Lines of the log are deleted within seven days.
const LOG_LIFE_MS = 8 * DAY_MS;
// The API and the runner write an account again each day while its problem lasts. This has to be shorter, so that each such line is told.
const ACCOUNT_MS = 20 * HOUR_MS;
// How far a time may be ahead of the look that reads it. Beyond that the clock was wrong when it was written.
const AHEAD_MS = 5 * 60_000;
// The timer starts an ingest every hour. A host that never had one and starts none in this time has a fault.
export const UNSTARTED_MS = 2 * HOUR_MS;
const PAUSED = '; listings are paused';
const EMPTY = { problems: {}, repeating: false, restarts: {}, codeMail: { limits: {}, failedAt: null, unusedUntil: null }, events: { cursor: null, waiting: {}, known: {}, key: null }, faults: { maintenance: [], 'model providers': [] }, unstartedSince: null, person: {}, lookedAt: null, sent: { day: null, count: 0, names: [], held: null }, unsent: false, answeredSince: null };

const dayOf = at => new Date(at).toISOString().slice(0, 10), nextDay = at => Math.floor(at / DAY_MS) * DAY_MS + DAY_MS;
const minutes = at => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// The runner's events about sign-in mail, reduced to known names and periods.
export function codeMailEvents(output) {
  const events = [];
  for (const line of output.split('\n')) {
    if (!line.includes('"sign_in_mail_')) continue;
    let value; try { value = JSON.parse(line); } catch { continue; }
    const name = /^sign_in_mail_(limit_near|limit_reached|quota_exhausted|failed|unused)$/u.exec(value?.event)?.[1];
    if (name) events.push({ name, period: /^\d{4}-\d\d(?:-\d\d)?$/u.test(value.period) ? value.period : null });
  }
  return events;
}

// The events after the last one read, and the place of the last. A place that cannot be read keeps the old one, so
// that nothing is skipped.
export function operatorEvents(output) {
  const events = [], faults = [], person = [];
  let cursor = null;
  for (const line of output.split('\n')) {
    cursor = /^-- cursor: (\S{1,1000})$/u.exec(line)?.[1] ?? cursor;
    if (!READ.some(name => line.includes(`"${name}"`))) continue;
    let value; try { value = JSON.parse(line); } catch { continue; }
    if (value?.event === 'person_check_unavailable') { if (value.reason !== 'not_configured' && Object.hasOwn(PERSON_REASONS, value.reason ?? '')) person.push(value.reason); }
    else if (Object.hasOwn(FAULTS, value?.event ?? '')) {
      const { problem, name } = FAULTS[value.event], words = name.map(key => value[key]);
      if (words.every(word => /^[a-z][a-z0-9_]{0,39}$/u.test(word))) faults.push({ problem, name: words.join(' ') });
    } else if (Object.hasOwn(OPERATOR_EVENTS, value?.event ?? '')) {
      const { id, form } = OPERATOR_EVENTS[value.event];
      events.push({ name: value.event, id: form?.test(value[id]) ? value[id] : null, account: typeof value.accountId === 'string' ? value.accountId : null, reason: String(value.reason) });
    }
  }
  return { cursor, events, faults, person };
}

// The log is searched by journalctl itself, because the ordinary lines of a long break do not fit into memory here. The end of
// the log is read first: whether a search that found nothing says where it ended is not certain. A search that prints both the
// lines and its end is exact, so no event is lost or read twice. `--lines` would reverse the order of a search.
function readOperatorEvents(journal, cursor) {
  const units = [`--unit=${API}`, `--unit=${RUNNER}`], end = operatorEvents(journal(...units, '--lines=1', '--show-cursor')).cursor;
  let output = '';
  try { output = journal(...units, ...cursor ? [`--after-cursor=${cursor}`] : [], `--grep=${READ.join('|')}`, '--show-cursor'); }
  // journalctl ends with 1 when nothing matches, and also when it fails, but then it says why.
  catch (error) { if (error.status !== 1 || error.stderr !== '') throw error; }
  const found = operatorEvents(output);
  return { ...found, cursor: found.cursor ?? end };
}

// What was read and not mailed yet: for each event how many things to settle, since when, the IDs or reasons, and the accounts by a
// keyed hash, so that each is counted once. The same thing is
// written again while a cancellation keeps failing and after a restart. So a Stripe ID is remembered for as long as a line about
// it can be in the log. An account has no such single thing: it can recover and fail again, or wait on. So it is remembered,
// by its hash with the reason, for less than a day from the first line and then told again when another line comes.
function eventState({ cursor, waiting, known, key }, seen, now) {
  key ??= randomBytes(32).toString('hex');
  known = Object.fromEntries(Object.entries(known).filter(([told, at]) => now - at < (OPERATOR_EVENTS[told.split(' ')[0]]?.id ? LOG_LIFE_MS : ACCOUNT_MS)));
  if (!seen) return { cursor, waiting, known, key };
  const next = { ...waiting };
  const hash = text => createHmac('sha256', key).update(text).digest('base64url').slice(0, 22);
  for (const { name, id, account, reason } of seen.events) {
    const repeat = OPERATOR_EVENTS[name].repeat;
    const thing = repeat ? null : id ?? (account === null ? null : hash(`${account} ${reason}`)), told = `${name} ${thing}`;
    if (thing !== null) { const again = Object.hasOwn(known, told); if (!again || id !== null) known[told] = now; if (again) continue; }
    // An entry that an earlier release wrote has no accounts.
    const { count, since, ids, accounts = [] } = next[name] ?? { count: 0, since: now, ids: [], accounts: [] }, person = id === null && account !== null ? hash(account) : null;
    if (accounts.includes(person) || repeat && id !== null && ids.includes(id)) continue;
    next[name] = { count: count + 1, since, ids: id === null ? ids : [...ids, id], accounts: person === null ? accounts : [...accounts, person] };
  }
  return { cursor: seen.cursor ?? cursor, waiting: next, known, key };
}
// The parts of a problem that the log names, until the API says that all of them work again.
function faultState(previous, seen, health) {
  const next = { maintenance: [...previous.maintenance], 'model providers': [...previous['model providers']] };
  const ok = part => Boolean(health && !health.failing.includes(part));
  if (ok('maintenance')) next.maintenance = []; if (ok('spend')) next['model providers'] = [];
  for (const { problem, name } of seen?.faults ?? []) if (!next[problem].includes(name) && !ok(problem === 'maintenance' ? 'maintenance' : 'spend')) next[problem] = [...next[problem], name].sort();
  return next;
}
// Each reason why the check of a person fails, with its first and last line. The log does not say when the check works again,
// so a reason counts for a day after its last line. Missing keys do harm only while sign-in is open, which the health answer knows.
function personState(previous, seen, health, now) {
  const next = Object.fromEntries(Object.entries(previous).filter(([, { last }]) => now - last < DAY_MS));
  for (const reason of seen?.person ?? []) {
    const known = next[reason], goesOn = known && (!PERSON_REASONS[reason].passes || now - known.last < 3 * HOUR_MS);
    next[reason] = { first: goesOn ? known.first : now, last: now };
  }
  if (health?.personCheckFault === 'not_configured') next.not_configured = { first: previous.not_configured?.first ?? now, last: now }; else if (health) delete next.not_configured;
  return next;
}
const personFaults = person => Object.entries(person).filter(([reason, { first, last }]) => PERSON_REASONS[reason] && (!PERSON_REASONS[reason].passes || last - first >= 50 * 60_000)).map(([reason]) => PERSON_REASONS[reason]);
const describeEvent = (name, { count, since, ids }) => {
  const { todo, id, where } = OPERATOR_EVENTS[name], told = ids.slice(0, IDS_A_MAIL), unnamed = count - ids.length;
  return `${todo}.\n${count} since ${minutes(since)}${id ? `: ${[...told, ...ids.length > told.length ? [`${ids.length - told.length} more in the next mail`] : [], ...unnamed ? [`${unnamed} without a readable ID, see the logs of the API and the runner`] : []].join(', ')}` : `. See ${where}`}.`;
};
const eventRanks = Object.keys(OPERATOR_EVENTS), eventsBySeverity = waiting => Object.entries(waiting).sort(([a], [b]) => eventRanks.indexOf(a) - eventRanks.indexOf(b));
// What is left for the next mail.
const eventsAfterMail = waiting => Object.fromEntries(Object.entries(waiting).filter(([, { ids }]) => ids.length > IDS_A_MAIL)
  .map(([name, { since, ids }]) => [name, { count: ids.length - IDS_A_MAIL, since, ids: ids.slice(IDS_A_MAIL), accounts: [] }]));

// The used-up limits, each until its day or month ends, and the last code mail that was given up.
function codeMailState({ limits, failedAt, unusedUntil }, events, now) {
  const next = Object.fromEntries(Object.entries(limits).filter(([, { until }]) => until > now));
  for (const { name, period } of events) {
    if (name === 'failed') failedAt = now;
    else if (name === 'quota_exhausted') next.Resend = { until: nextDay(now), used: 'refuses mail, because its quota is used up' };
    else if (period !== null) {
      const [year, month, day] = period.split('-').map(Number), until = day ? Date.UTC(year, month - 1, day + 1) : Date.UTC(year, month, 1);
      // The codes of a day can still be used on the next one, so the runner may count them then.
      if (name === 'unused') { if (day) unusedUntil = Math.max(unusedUntil ?? 0, until + DAY_MS); }
      else if (until > now) next[period] = { until, used: name === 'limit_reached' ? 'has no code mails left' : 'has used 80% of its code mails' };
    }
  }
  return { limits: next, failedAt, unusedUntil };
}

// What is wrong now. `units` is null when the service manager gave no answer, `health` when the site gave none; what they
// would show is then left as it was. `signIn` is null when the site did not say whether codes can be sent.
function findProblems(previous, { units, health, signIn, codeMail, activatingSince, wasOpen, disks, backup, events, faults, person, unstartedSince }, now) {
  const found = {}, open = name => previous.problems[name]?.wellSince === undefined ? previous.problems[name] : undefined;
  const leave = name => { if (open(name)) found[name] = open(name).summary; };
  for (const name of SERVICES) {
    if (!units) { leave(name); continue; }
    const { active, sub, restarts } = units[name] ?? {};
    // A service between two crashes looks healthy, but its restart count has grown since the last look.
    if (active === 'failed' || sub?.startsWith('auto-restart') || restarts > (previous.restarts[name] ?? restarts)) found[name] = 'keeps stopping';
    else if (active !== 'active') found[name] = 'is not running';
  }
  if (!units) { found['service manager'] = 'does not say which services run'; for (const timer of [INGEST_TIMER, BACKUP_TIMER]) leave(timer); }
  else for (const timer of [INGEST_TIMER, BACKUP_TIMER]) if (units[timer]?.active !== 'active') found[timer] = 'is not running';
  // Backups still work then. While the log does not say, it stays as it was.
  const room = backup?.roomBeside ?? null;
  if (room === null) leave(ROOM); else if (room < 3) found[ROOM] = `is running out: only ${room} earlier ${room === 1 ? 'set' : 'sets'} can stay when the next one is taken`;
  // Only a run that succeeded ends this problem: neither the next attempt nor a restarted host does.
  // Between two attempts it stays as it was, and another failure is a changed problem.
  if (backup?.failed) found[BACKUP] = `could not make, check or send a backup (${backup.codes.join(', ')})${backup.codes.includes('set_much_smaller') ? '. The new set is less than half as large as the one before. Look whether accounts are missing before the older sets are deleted' : ''}${backup.codes.some(code => code.startsWith('database_')) ? KEEP : ''}`;
  else if (backup?.finishedAt > now + AHEAD_MS) found[BACKUP] = 'names a time still to come for its last backup, because the clock was wrong, so its age is unknown';
  // This also finds a run that waits or hangs. Without the timer there is a problem already.
  else if (units?.[BACKUP_TIMER]?.active === 'active' && now - backup?.finishedAt >= BACKUP_AGE_MS) found[BACKUP] = 'has made no backup for three hours';
  else if (Number.isFinite(backup?.finishedAt) && now - backup.newestSetAt >= SET_AGE_MS) found[BACKUP] = `works, but the newest set that can be restored is from ${minutes(backup.newestSetAt)}`;
  else if (!units?.[BACKUP]?.succeeded) leave(BACKUP);
  if (units && events === null) found[EVENT_LOG] = 'cannot be read, so a refund that is owed or another task could be missed';
  if (activatingSince !== null) found[ACTIVATION] = 'was cut off, and the running release is not proven';
  for (const [name, free] of Object.entries(disks)) if (free === null || free < DISKS[name].least) found[name] = free === null ? 'does not say how much space is free' : 'is almost full';

  const named = {
    maintenance: () => `fails${faults.maintenance.length ? ` for ${faults.maintenance.join(', ')}` : ''}, so expired data or deleted accounts can stay stored`,
    spend: () => `are not all in use: ${faults['model providers'].length ? `${faults['model providers'].join(', ')} is off` : 'one is off'} until an operator clears it`,
  };
  if (!health) { found.site = 'does not answer'; leave(READINESS); }
  else if (!health.ready) found[READINESS] = 'is missing: the API answers that it or the runner is not ready';
  for (const part of health?.failing ?? []) {
    const { name, failure } = describePart(part);
    found[name] = named[part]?.() ?? failure;
  }
  // Without an answer a part that failed still counts as failing.
  if (!health) for (const name of Object.keys(previous.problems)) if (name.startsWith(UNNAMED) || Object.values(CHECKS).some(part => part.name === name)) leave(name);

  // The outside check cannot tell itself that its mails stopped.
  const silent = health ? isSilent(health.watchers, 'outside', previous.answeredSince ?? now, now) : null;
  if (silent) found[OUTSIDE] = 'has given no sign for more than an hour: it does not run, or its mails are refused';
  else if (silent === null) leave(OUTSIDE);

  // Told by mail as soon as it exists, and as over when it is gone.
  if (!health) leave(ASIDE); else if (health.journalSetAsideUntil) found[ASIDE] = `lies aside. It names deleted records and is deleted at ${minutes(health.journalSetAsideUntil)}. The new one holds what could be read of it${health.journalUnreadable ? `, but not ${health.journalUnreadable} unreadable lines` : ''}`;

  // Only a sweep accepted after the problem started or came back ends it: neither a run in progress nor a restarted host does.
  // The API judges the age of the listings, which also grows while the source stands still. A run in progress may be about to
  // renew them, so that alone starts no problem before it ends; the time limit of its unit bounds the wait.
  const known = open(INGEST), running = units?.[INGEST]?.active === 'activating', old = Boolean(health?.outdated || health?.paused) && health.acceptedAt !== null;
  const failed = units?.[INGEST]?.active === 'failed' || health?.lastRun?.status === 'failed' || unstartedSince !== null && now - unstartedSince >= UNSTARTED_MS;
  const paused = health ? health.paused : Boolean(known?.summary.endsWith(PAUSED));
  if (failed || (known ? old || !(health?.acceptedAt > known.from) : old && !running)) found[INGEST] = `has no accepted sweep: the last one failed, was refused, did not start or is overdue, or the source stands still${paused ? PAUSED : ''}`;

  if (signIn?.closed) found[CODES] = wasOpen ? CLOSED_AGAIN : CLOSED;
  else if (signIn?.enabled === false) found[CODES] = `cannot be requested${signIn.resumesAt === null ? '' : ` before ${minutes(signIn.resumesAt)}`}`;
  else if (!signIn) leave(CODES);
  const refused = personFaults(person);
  if (refused.length) found[PERSON] = `at sign-in fails: ${refused.map(({ says }) => says).join('; ')}`;
  const limits = Object.entries(codeMail.limits).sort(([a], [b]) => a < b ? -1 : 1).map(([name, { used }]) => `${name} ${used}`);
  if (limits.length) found[LIMITS] = `is limited: ${limits.join('; ')}`;
  if (codeMail.failedAt !== null && now - codeMail.failedAt < HOUR_MS) found[FAILURES] = 'gave up code mails within the last hour; the log of the runner has the reason';
  if (codeMail.unusedUntil > now) found[UNUSED] = 'is low: a third or more of the codes sent within a day were never entered, so the addresses may be made up';
  return found;
}

// While no backup is made, time runs out: the sets that are left are deleted one after the other.
const lastSet = at => at === undefined ? ' When the last set that can be restored is deleted is unknown.' : at === null ? ' No set on the host can be restored.'
  : ` The last set that can be restored is deleted from the host at ${minutes(Date.parse(at))}.`;

// The state after a look. A problem remembers what the operator was told about it, so that nothing is told twice and nothing
// is lost while no mail can be sent. `logLine(unit)` is asked only for a new, changed or repeated problem.
function note(previous, seen, now, logLine) {
  const codeMail = codeMailState(previous.codeMail, seen.codeMailEvents, now), faults = faultState(previous.faults, seen.events, seen.health), person = personState(previous.person, seen.events, seen.health, now), { units, health } = seen;
  // Without a first run there is no age that could be judged. When the API or systemd says nothing, the time goes on.
  const unstarted = units && health ? units[INGEST_TIMER]?.active === 'active' && units[INGEST]?.active === 'inactive' && !health.lastRun && health.acceptedAt === null : previous.unstartedSince !== null;
  const unstartedSince = unstarted ? previous.unstartedSince ?? now : null;
  const found = findProblems(previous, { ...seen, codeMail, faults, person, unstartedSince }, now), problems = {};
  for (const name of new Set([...Object.keys(previous.problems), ...Object.keys(found)])) {
    let known = previous.problems[name]; const summary = found[name];
    // Once the site says that it is open, a later closing is news, however soon it comes.
    if (name === CODES && known && seen.signIn && !seen.signIn.closed) known = { ...known, told: known.told.filter(told => ![CLOSED, CLOSED_AGAIN].includes(told)) };
    if (summary === undefined) {
      if (previous.problems[name].told.length || known.wellSince !== undefined) problems[name] = { ...known, wellSince: known.wellSince ?? now };
      continue;
    }
    // One that is away and of which nothing told still counts starts anew.
    const { wellSince, ...rest } = known && (known.wellSince === undefined || known.told.length) ? known : { since: now, from: now, told: [] };
    problems[name] = { ...rest, summary, from: wellSince === undefined ? rest.from : now,
      log: known?.summary === summary ? known.log : name.endsWith('.service') ? logLine(name) ?? 'no structured line; read the journal' : null };
  }
  if (found[INGEST]) Object.assign(problems[INGEST], found[INGEST].endsWith(PAUSED) ? { title: 'readers see no listings', effect: 'Readers see no listings.' } : { title: about(INGEST).title, effect: 'Readers see older listings. When these are too old, they are paused and readers see none.' });
  if (found[CODES]) Object.assign(problems[CODES], { [CLOSED]: CLOSED_TEXTS, [CLOSED_AGAIN]: CLOSED_AGAIN_TEXTS }[found[CODES]] ?? PROBLEMS[CODES]);
  if (found[PERSON]) problems[PERSON].todo = personFaults(person).map(({ todo }) => todo).join(' ');
  // The numbers change with every sweep, which is not a new problem.
  if (found[SWEEP] && Number.isSafeInteger(health?.lastSuccess?.failed) && Number.isSafeInteger(health.lastSuccess.found)) problems[SWEEP].note = ` These were ${health.lastSuccess.failed} of ${health.lastSuccess.found}.`;
  if (problems[BACKUP] && seen.backup) problems[BACKUP].note = lastSet(seen.backup.lastSetExpiresAt);
  // Whatever is still wrong a day after it was told is told again, and everything else with it. The state says so until that
  // mail is sent, so that every try has the same log lines.
  const repeating = Object.values(problems).some(problem => problem.told.length && problem.wellSince === undefined && !settled(problem) && now - problem.toldAt >= DAY_MS);
  if (repeating && !previous.repeating) for (const [name, problem] of Object.entries(problems)) if (problem.log && problem.wellSince === undefined) problem.log = logLine(name) ?? problem.log;
  return { ...previous, problems, repeating, codeMail, faults, person, unstartedSince, answeredSince: seen.health ? previous.answeredSince ?? now : null, events: eventState(previous.events, seen.events, now), lookedAt: now, restarts: seen.units ? Object.fromEntries(SERVICES.map(name => [name, seen.units[name]?.restarts ?? 0])) : previous.restarts };
}

const MAIL_LENGTH = 8000, CUT = '\n\nThe rest does not fit into this mail. Send `status`.\n';
// Resend delivers a mail with the same `id` once within 24 hours, so what repeats daily has the day in it.
const compose = (subject, text, day = '') => ({ subject: `Justup: ${subject}`, text: text.length > MAIL_LENGTH ? text.slice(0, MAIL_LENGTH - CUT.length) + CUT : text, id: createHash('sha256').update(`${day}\n${subject}\n${text}`).digest('hex') });
const describe = (name, { summary, note = '', effect = about(name).effect, todo = about(name).todo, since, wellSince, log }) => [`${name} ${summary}${log?.includes('"database_refused"') ? KEEP : ''}.${note} ${effect}`,
  ...wellSince === undefined ? [] : [`Not seen since ${minutes(wellSince)}, but not long enough to be over.`], `What to do: ${todo}`, `First seen at ${minutes(since)}.`, ...log ? [`Log: ${log}`] : []].join('\n');
const titleOf = ([name, { title }]) => title ?? about(name).title;
const andMore = count => count ? ` (${count} more wrong)` : '';

// The mail that is due, with the state to keep once it was sent, or null. It is made from what is wrong now, so after a
// time without mail one mail tells it all. At most `maxDaily` mails go out in a UTC day, because sign-in codes go out under
// the same Resend plan. The second half of them is kept for problems that were not told that day.
function dueMail(state, now, maxDaily) {
  let { sent } = state;
  if (sent.day !== dayOf(now)) sent = { day: dayOf(now), count: 0, names: [], held: null, resumes: sent.held };
  if (sent.count >= maxDaily) return null;
  const all = Object.entries(state.problems).sort(bySeverity), ended = all.filter(([, { wellSince }]) => now - wellSince >= WELL_MS);
  const started = all.filter(([, { summary, told, wellSince }]) => wellSince === undefined && !told.includes(summary));
  const events = eventsBySeverity(state.events.waiting), news = [...started, ...events].map(([name]) => name);
  const kept = sent.count >= Math.ceil(maxDaily / 2) && news.every(name => sent.names.includes(name));
  const repeats = Boolean(sent.resumes) || state.repeating;
  if (!repeats && (kept || !news.length && !ended.length)) return null;

  const still = repeats ? all.filter(entry => !started.includes(entry) && !ended.includes(entry) && !settled(entry[1])) : [], last = sent.count === maxDaily - 1;
  const open = all.filter(([, problem]) => problem.wellSince === undefined && !settled(problem)), others = open.filter(entry => !started.includes(entry) && !still.includes(entry));
  const parts = [...sent.resumes ? [`No more mails were sent on ${sent.resumes}, because the daily limit was reached.`] : [], ...events.map(([name, event]) => describeEvent(name, event)), ...started.map(([name, problem]) => describe(name, problem)),
    ...ended.map(([name, { since, wellSince }]) => `${name} is well again since ${minutes(wellSince)}. The problem was first seen at ${minutes(since)}.`),
    ...still.length ? ['Still wrong:', ...still.map(([name, problem]) => describe(name, problem))] : sent.resumes ? [started.length ? 'Nothing else is wrong now.' : 'Nothing is wrong now.'] : [],
    ...others.length ? [`Also still wrong: ${others.map(titleOf).join('; ')}. Send \`status\` or see the earlier mails.`] : [],
    ...last ? [`This is the last mail today: the limit of ${maxDaily} a day is reached. The next one comes after ${minutes(nextDay(now))}. Until then, justup-deploy status and the logs show what happens.`] : [],
    ...started.length || still.length ? [FOOT] : []];
  const [word, first] = started.length ? ['New', titleOf(started[0])] : events.length ? ['New', OPERATOR_EVENTS[events[0][0]].title]
    : ended.length ? ['Over', titleOf(ended[0])] : open.length ? ['Still wrong', titleOf(open[0])] : [];
  const subject = first ? `${word}: ${first}${andMore(open.length + events.length - (started.length || events.length || !ended.length ? 1 : 0))}` : 'Nothing is wrong now';
  const problems = Object.fromEntries(all.filter(entry => !ended.includes(entry)).map(entry => {
    const [name, problem] = entry;
    return [name, started.includes(entry) ? { ...problem, told: [...problem.told, problem.summary], toldAt: now } : still.includes(entry) ? { ...problem, toldAt: now } : problem];
  }));
  return { mail: compose(subject, `${parts.join('\n\n')}\n`, dayOf(now)), after: { ...state, problems, repeating: false, events: { ...state.events, waiting: eventsAfterMail(state.events.waiting) },
    sent: { day: sent.day, count: sent.count + 1, names: [...new Set([...sent.names, ...news])], held: last ? sent.day : null } } };
}

// What is sent while the state cannot be kept: everything that is wrong, with one key for a part of the day. Resend sends one
// mail for a key and refuses the others, so the number of mails stays at half the daily limit without any memory.
export const maxWithoutState = maxDaily => Math.min(6, Math.floor(maxDaily / 2));
function mailWithoutState(state, now, maxDaily) {
  const parts = maxWithoutState(maxDaily), part = Math.floor(now % DAY_MS / (DAY_MS / parts));
  const open = Object.entries(state.problems).filter(([, problem]) => problem.wellSince === undefined && !settled(problem)).sort(bySeverity);
  return { ...compose(`${open.length ? `${titleOf(open[0])}${andMore(open.length - 1)}, and the` : 'The'} operator mail lost its memory`, `The state of the operator mail in alert/state.json cannot be read or written, so this mail repeats what is wrong, at most ${parts} times a day.\n\n${[...eventsBySeverity(state.events.waiting).map(([name, event]) => describeEvent(name, event)), ...open.map(([name, problem]) => describe(name, problem))].join('\n\n') || 'Nothing else is wrong.'}${open.length ? `\n\n${FOOT}` : ''}\n`),
    id: createHash('sha256').update(`without state ${dayOf(now)} ${part}`).digest('hex') };
}

// The last backup, from the last line of its log, or null without one. Unknown text becomes a fixed word. A run that was
// stopped wrote no line, so its codes are not those of the line before.
export function readBackup(output, { failed, stopped }) {
  const line = output.trimEnd().split('\n').findLast(text => text.startsWith('{"event":"backup"'));
  if (!line && !failed) return null;
  let value = {}; try { value = JSON.parse(line); } catch { /* Told as unknown. */ }
  const codes = (Array.isArray(value.errors) ? value.errors : [value.error]).filter(code => typeof code === 'string' && /^[a-z_]{1,64}$/u.test(code)).slice(0, 8);
  return { failed, finishedAt: value.status === 'succeeded' ? Date.parse(value.finishedAt) : NaN, roomBeside: Number.isSafeInteger(value.roomBeside) && value.roomBeside >= 0 ? value.roomBeside : null, codes: stopped ? [stopped] : codes.length ? codes : ['unknown'],
    newestSetAt: Date.parse(value.newestSetAt),
    lastSetExpiresAt: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value.lastSetExpiresAt) ? value.lastSetExpiresAt : value.lastSetExpiresAt === null ? null : undefined };
}

// The last JSON line of a unit, reduced to fields that hold codes and counts. Anything else could hold personal data.
export function safeLogLine(output) {
  const code = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(value), count = value => Number.isSafeInteger(value);
  const counts = (value, names) => Object.fromEntries(names.filter(name => count(value?.[name])).map(name => [name, value[name]]));
  for (const line of output.trimEnd().split('\n').reverse()) {
    let value; try { value = JSON.parse(line); } catch { continue; }
    // A sweep also writes lines while it goes on; how it ended says more.
    if (value === null || typeof value !== 'object' || value.event === 'ingest' && !['succeeded', 'failed'].includes(value.status)) continue;
    const safe = {};
    for (const key of ['event', 'status', 'error', 'code']) if (code(value[key])) safe[key] = value[key];
    if (value.refused && typeof value.refused === 'object') safe.refused = counts(value.refused, ['stored', 'expected', 'received', 'distinct', 'malformed', 'missing', 'redated', 'closedBefore']);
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
    return [values.Id, { active: values.ActiveState, sub: values.SubState, restarts: Number(values.NRestarts ?? 0),
      succeeded: values.ActiveState === 'inactive' && values.Result === 'success' && Number(values.ExecMainExitTimestampMonotonic) > 0,
      // How a run ended that did not end itself, for example `timeout` or `oom-kill`. The units give 75 to a wait that was too long.
      stopped: values.ActiveState === 'failed' && values.Result === 'exit-code' && values.ExecMainStatus === '75' ? 'the ingest and the backup take turns, and the other one did not end in time' : values.ActiveState === 'failed' && values.Result !== 'exit-code' && /^[a-z-]{1,32}$/u.test(values.Result) ? `the run was stopped: ${values.Result}` : null }];
  }));
}

// The clock may have been ahead when the state was written. A time that is still to come would then keep a problem from being
// told again or from ending, so each is brought back to now, and each end to the longest time it can be away.
function withinNow(state, now) {
  const past = at => typeof at === 'number' ? Math.min(at, now) : at, each = (object, change) => Object.fromEntries(Object.entries(object).map(([name, value]) => [name, change(value)]));
  const times = (value, ...keys) => ({ ...value, ...Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, past(value[key])])) });
  const { codeMail, events } = state;
  return { ...times(state, 'lookedAt', 'unstartedSince', 'answeredSince'), problems: each(state.problems, problem => times(problem, 'since', 'from', 'toldAt', 'wellSince')), person: each(state.person, value => times(value, 'first', 'last')),
    codeMail: { ...times(codeMail, 'failedAt'), limits: each(codeMail.limits, value => ({ ...value, until: Math.min(value.until, now + 31 * DAY_MS) })), unusedUntil: codeMail.unusedUntil && Math.min(codeMail.unusedUntil, now + 2 * DAY_MS) },
    events: { ...events, waiting: each(events.waiting, value => times(value, 'since')), known: each(events.known, past) } };
}

// A file that holds no state is started anew, which tells everything that is wrong once more.
function readState(path, now) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return EMPTY; throw error; }
  try { const state = JSON.parse(text); return Object.keys(EMPTY).every(key => Object.hasOwn(state, key)) ? withinNow(state, now) : EMPTY; } catch { return EMPTY; }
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
  // justup-deploy leaves this mark when it opens the site for the first time. One that cannot be read counts as there.
  let wasOpen = true;
  try { statSync(join(volume, '.was-open')); } catch (error) { wasOpen = error.code !== 'ENOENT'; }
  let state = EMPTY, broken = null;
  try { state = readState(path, now); } catch (error) { broken = error; }
  if (activatingSince === null || now - activatingSince >= ACTIVATION_MS || activatingSince > now + AHEAD_MS) {
    const journal = (...args) => command('/usr/bin/journalctl', '--namespace=justup', ...args, '--output=cat', '--no-pager');
    const units = quietly(() => parseUnits(command('/usr/bin/systemctl', 'show', '--property=Id,ActiveState,SubState,NRestarts,Result,ExecMainStatus,ExecMainExitTimestampMonotonic', ...SERVICES, INGEST, INGEST_TIMER, BACKUP, BACKUP_TIMER)), null);
    // A minute more than since the last look: an event read twice changes nothing.
    const since = Math.floor(Math.max(state.lookedAt ?? 0, now - DAY_MS) / 1000) - 60;
    const events = quietly(() => codeMailEvents(journal(`--unit=${RUNNER}`, `--since=@${since}`, '--lines=2000')), []);
    // From where the last look ended, however long ago. The first look, or one after the state was lost, reads the whole log.
    const operator = quietly(() => readOperatorEvents(journal, state.events.cursor), null);
    const disks = Object.fromEntries(Object.entries(DISKS).map(([name, { of }]) => [name, quietly(() => free(of(volume)), null)]));
    const log = unit => quietly(() => journal(`--unit=${unit}`, '--lines=50'), ''), { active, stopped } = units?.[BACKUP] ?? {};
    const backup = readBackup(log(BACKUP), { failed: active === 'failed', stopped });
    // It names itself only while its mails go out, so that the outside check tells when they do not.
    state = note(state, { units, health: await health(broken || state.unsent ? null : 'host'), signIn: await signIn(), codeMailEvents: events, activatingSince, wasOpen, events: operator, disks, backup }, now,
      unit => [INGEST, BACKUP].includes(unit) && units?.[unit]?.stopped || safeLogLine(log(unit)));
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

// Sends what justup-deploy, which alone can read the audit log, says of a deployment, rollback, opening or closing. It keeps no state here: the
// audit log says what was told. The mail has the same id in every try, so it arrives once.
export async function tellChange(text, { send, wait = () => sleep(3_000) }) {
  if (!/^[\x20-\x7e\n]{1,7000}$/u.test(text) || !text.trim()) throw new Error('Not a line of the audit log.');
  const mail = compose('a deployment, rollback, opening or closing', `${text.trimEnd()}\n\nIf this was not you, someone else has the deployment key: remove it from the host, and look at what runs there.\n`);
  for (let left = 3; ; await wait()) {
    try { return await send(mail); } catch (error) { if (!--left) throw error; }
  }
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
export const patientSignIn = (origin, { request = fetch, wait } = {}) => patiently(() => readSignInCodes(origin, request), ({ enabled, closed }) => enabled || closed, wait);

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
    const { publicOrigin } = JSON.parse(readFileSync(new URL('../frontend/site.json', import.meta.url), 'utf8')), send = mail => sendAlert({ ...account, ...mail });
    if (process.argv[2] === 'change') await tellChange(readFileSync(0, 'utf8'), { send });
    else await check({ health: watcher => patientHealth(publicOrigin, { watcher }), signIn: () => patientSignIn(publicOrigin), maxDaily, send });
  } catch (error) {
    console.error(JSON.stringify({ event: 'alert', status: 'failed', error: error.code ?? 'internal_error' }));
    process.exitCode = 1;
  }
}
