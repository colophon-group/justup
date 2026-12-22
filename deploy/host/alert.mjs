// Mails the operator when a Justup problem starts, changes or ends. Read before changing what is watched or when a
// mail goes out. systemd starts it every five minutes and whenever a unit fails; each run looks at everything, so it
// does not matter what started it. What was found and what still has to be sent is kept in one file on the volume.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createResendClient } from '../../server/account-provider-clients.mjs';
import { SWEEP_TTL_MS, readHealth } from '../frontend/health.mjs';

const VOLUME = '/srv/justup_preview';
const SERVICES = ['justup-preview-api.service', 'justup-preview-runner.service', 'justup-preview-tunnel.service'];
const INGEST = 'justup-ingest.service', INGEST_TIMER = 'justup-ingest.timer';
const BACKUP = 'justup-backup.service', BACKUP_TIMER = 'justup-backup.timer', ROOM = 'room for backups';
export const REMINDER_AGE_MS = 12 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
// An activation ends within minutes. Until then its restarts are not problems; after that it was cut off.
export const ACTIVATION_MS = 15 * 60_000;
const EMPTY = { problems: {}, restarts: {}, outbox: [] };

const minutes = at => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// What is wrong now. `health` is null when the site gave no answer; the ingest is then unknown and left as it was.
function findProblems(previous, { units, health, activatingSince, backup }, now) {
  const found = {};
  for (const name of SERVICES) {
    const { active, sub, restarts } = units[name] ?? {};
    // A service between two crashes looks healthy, but its restart count has grown since the last look.
    if (active === 'failed' || sub?.startsWith('auto-restart') || restarts > (previous.restarts[name] ?? restarts)) found[name] = 'keeps stopping';
    else if (active !== 'active') found[name] = 'is not running';
  }
  for (const timer of [INGEST_TIMER, BACKUP_TIMER]) if (units[timer]?.active !== 'active') found[timer] = 'is not running';
  // Backups still work then. While the log does not say, it stays as it was.
  if (backup?.roomLow ?? Boolean(previous.problems[ROOM])) found[ROOM] = 'is running out: soon a backup will not fit any more';
  // Only a run that succeeded ends this problem: neither the next attempt nor a restarted host does.
  // Between two attempts it stays as it was, and another failure is a changed problem.
  if (backup?.failed) found[BACKUP] = `could not make, check or send a backup (${backup.codes.join(', ')})`;
  else if (previous.problems[BACKUP] && !units[BACKUP]?.succeeded) found[BACKUP] = previous.problems[BACKUP].summary;
  if (activatingSince !== null) found.activation = 'was cut off, and the running release is not proven';
  if (!health) found.site = 'does not answer';
  else if (!health.ready) found.site = 'is not ready';

  // Only a sweep accepted after the problem started ends it: neither a run in progress nor a restarted host does.
  const since = previous.problems[INGEST]?.since, accepted = health?.lastAcceptedAt ?? null;
  const failing = units[INGEST]?.active === 'failed' || health?.lastRun?.status === 'failed' || accepted !== null && now - accepted >= SWEEP_TTL_MS;
  if (failing || since !== undefined && !(accepted > since)) found[INGEST] = 'has no accepted sweep: the last one failed, was refused or is overdue';
  else if (health?.paused && accepted !== null) found.listings = 'are paused, because the source data is too old';
  return found;
}

// Compares with the last look. Returns the next state and at most one mail; `logLine(unit)` is asked only for new problems.
export function decide(previous, seen, now, logLine) {
  const found = findProblems(previous, seen, now), problems = {}, started = [], reminded = [], ended = [];
  for (const [name, summary] of Object.entries(found)) {
    const known = previous.problems[name];
    if (known?.summary === summary) { problems[name] = { ...known }; continue; }
    problems[name] = { summary, since: now };
    started.push(`${name} ${summary}.\nSeen at ${minutes(now)}.${name.endsWith('.service') ? `\nLog: ${logLine(name) ?? 'no structured line; read the journal'}` : ''}`);
  }
  const ingest = problems[INGEST];
  if (ingest && !ingest.reminded && now - (seen.health?.lastAcceptedAt ?? ingest.since) >= REMINDER_AGE_MS) {
    // A problem that is already this old when it is first seen needs no second mail.
    ingest.reminded = true;
    if (previous.problems[INGEST]) reminded.push(`${INGEST} still has no accepted sweep after 12 hours.`);
  }
  // While no backup is made, time runs out: the sets that are left are deleted one after the other.
  for (const name of [BACKUP, BACKUP_TIMER]) {
    const problem = problems[name];
    if (!problem) continue;
    if (name === BACKUP && seen.backup?.failed) problem.lastSetExpiresAt = seen.backup.lastSetExpiresAt;
    if (!previous.problems[name] || previous.problems[name].summary !== problem.summary) problem.told = now;
    else if (now - problem.told >= DAY_MS) {
      problem.told = now;
      const left = name !== BACKUP ? '' : problem.lastSetExpiresAt ? ` The last set that can be restored is deleted from the host at ${minutes(Date.parse(problem.lastSetExpiresAt))}.` : ' No set on the host can be restored.';
      reminded.push(`${name} still ${problem.summary}.${left}`);
    }
  }
  for (const [name, { since }] of Object.entries(previous.problems)) if (!found[name]) ended.push(`${name} is well again. The problem was first seen at ${minutes(since)}.`);

  const restarts = Object.fromEntries(SERVICES.map(name => [name, seen.units[name]?.restarts ?? 0])), parts = [...started, ...reminded, ...ended];
  const subject = started.length ? 'Justup: a problem started' : reminded.length ? 'Justup: a problem goes on' : 'Justup: a problem ended';
  const mails = parts.length ? [{ subject, text: `${parts.join('\n\n')}\n` }] : [];
  return { problems, restarts, outbox: [...previous.outbox, ...mails.map(mail => ({ ...mail, id: createHash('sha256').update(`${now}\n${mail.text}`).digest('hex') }))] };
}

// The last backup, from the last line of its log, or null without one. Unknown text becomes a fixed word.
export function readBackup(output, failed) {
  const line = output.trimEnd().split('\n').findLast(text => text.startsWith('{"event":"backup"'));
  if (!line && !failed) return null;
  let value = {}; try { value = JSON.parse(line); } catch { /* Told as unknown. */ }
  const codes = (Array.isArray(value.errors) ? value.errors : [value.error]).filter(code => typeof code === 'string' && /^[a-z_]{1,64}$/u.test(code)).slice(0, 8);
  return { failed, roomLow: typeof value.roomLow === 'boolean' ? value.roomLow : null, codes: codes.length ? codes : ['unknown'], lastSetExpiresAt: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value.lastSetExpiresAt) ? value.lastSetExpiresAt : null };
}

// The last JSON line of a unit, reduced to fields that hold codes and counts. Anything else could hold personal data.
export function safeLogLine(output) {
  const code = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(value), count = value => Number.isSafeInteger(value);
  for (const line of output.trimEnd().split('\n').reverse()) {
    let value; try { value = JSON.parse(line); } catch { continue; }
    if (value === null || typeof value !== 'object') continue;
    const safe = {};
    for (const key of ['event', 'status', 'error', 'code']) if (code(value[key])) safe[key] = value[key];
    if (value.refused && typeof value.refused === 'object') safe.refused = Object.fromEntries(['stored', 'received', 'malformed', 'withdrawn'].filter(key => count(value.refused[key])).map(key => [key, value.refused[key]]));
    for (const key of ['found', 'durationMs']) if (count(value[key])) safe[key] = value[key];
    if (Object.keys(safe).length) return JSON.stringify(safe);
  }
  return null;
}

export function parseUnits(output) {
  return Object.fromEntries(output.trim().split(/\n\n+/u).map(block => {
    const values = Object.fromEntries(block.split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    return [values.Id, { active: values.ActiveState, sub: values.SubState, restarts: Number(values.NRestarts ?? 0),
      succeeded: values.ActiveState === 'inactive' && values.Result === 'success' && Number(values.ExecMainExitTimestampMonotonic) > 0 }];
  }));
}

function readState(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return EMPTY; throw error; }
}
function writeState(path, state) {
  const descriptor = openSync(`${path}.new`, 'w', 0o600);
  try { writeFileSync(descriptor, JSON.stringify(state)); fsyncSync(descriptor); } finally { closeSync(descriptor); }
  renameSync(`${path}.new`, path);
}

// One look. The state with its unsent mails is stored before anything is sent, so a failed or interrupted run
// sends the same mail later, under the same key.
export async function check({ volume = VOLUME, now = Date.now(), command = run, health, send }) {
  let activatingSince = null;
  try { activatingSince = statSync(join(volume, '.activating')).mtimeMs; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const path = join(volume, 'alert/state.json');
  let state = readState(path);
  if (activatingSince === null || now - activatingSince >= ACTIVATION_MS) {
    const units = parseUnits(command('/usr/bin/systemctl', 'show', '--property=Id,ActiveState,SubState,NRestarts,Result,ExecMainExitTimestampMonotonic', ...SERVICES, INGEST, INGEST_TIMER, BACKUP, BACKUP_TIMER));
    const log = unit => { try { return command('/usr/bin/journalctl', '--namespace=justup', `--unit=${unit}`, '--lines=50', '--output=cat', '--no-pager'); } catch { return ''; } };
    const backup = readBackup(log(BACKUP), units[BACKUP]?.active === 'failed');
    state = decide(state, { units, health: await health(), activatingSince, backup }, now, unit => safeLogLine(log(unit)));
    writeState(path, state);
  }
  while (state.outbox.length) {
    await send(state.outbox[0]);
    state = { ...state, outbox: state.outbox.slice(1) };
    writeState(path, state);
  }
}

function run(command, ...args) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 20_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

// One lost request is not a problem of the site.
export async function patientHealth(origin, { request = fetch, wait = () => sleep(30_000) } = {}) {
  for (const last of [false, true]) {
    try { return await readHealth(origin, request); } catch { if (!last) await wait(); }
  }
  return null;
}

// The host starts this through the link to the active release.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const { JUSTUP_ALERT_EMAIL: email, JUSTUP_ALERT_RESEND_API_KEY: apiKey } = process.env;
    if (!email || !apiKey) throw new Error('Set JUSTUP_ALERT_EMAIL and JUSTUP_ALERT_RESEND_API_KEY');
    const { publicOrigin } = JSON.parse(readFileSync(new URL('../frontend/site.json', import.meta.url), 'utf8')), client = createResendClient({ apiKey });
    await check({ health: () => patientHealth(publicOrigin), send: mail => client.sendAlert({ email, ...mail }) });
  } catch (error) {
    console.error(JSON.stringify({ event: 'alert', status: 'failed', error: error.code ?? 'internal_error' }));
    process.exitCode = 1;
  }
}
