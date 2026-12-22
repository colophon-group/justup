// The operator's mails with synthetic units, health answers and a fake sender; nothing is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResendClient } from '../../server/account-provider-clients.mjs';
import { check, patientHealth, safeLogLine } from './alert.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, start = Date.parse('2026-01-01T00:00:00Z');
const refusal = { event: 'ingest', status: 'failed', error: 'sweep_incomplete', found: 900, refused: { stored: 1000, received: 700, malformed: 0, withdrawn: 300 }, durationMs: 1200, hosts: { 'example.org': 1 } };

// A host with settable unit states, a clock and a mailbox. Everything the notifier keeps is in its files.
async function host(t) {
  const volume = await mkdtemp(join(tmpdir(), 'justup-alert-test-')); t.after(() => rm(volume, { recursive: true, force: true }));
  await mkdir(join(volume, 'alert'));
  const healthy = () => ({ active: 'active', sub: 'running', restarts: 0 });
  const self = {
    volume, now: start, mails: [], broken: false, log: JSON.stringify(refusal), commands: [],
    units: { 'justup-preview-api.service': healthy(), 'justup-preview-runner.service': healthy(), 'justup-preview-tunnel.service': healthy(),
      'justup-ingest.service': { active: 'inactive', sub: 'dead', restarts: 0 }, 'justup-ingest.timer': { active: 'active', sub: 'waiting', restarts: 0 },
      'justup-backup.service': { active: 'inactive', sub: 'dead', restarts: 0 }, 'justup-backup.timer': { active: 'active', sub: 'waiting', restarts: 0 } },
    health: { ready: true, paused: false, lastRun: { status: 'succeeded' }, lastAcceptedAt: start },
    async look(minutes = 5) {
      self.now += minutes * MINUTE;
      const before = self.mails.length;
      await check({ volume, now: self.now, health: async () => self.health && { ...self.health }, command: (program, ...args) => {
        self.commands.push([program, ...args]);
        return program.endsWith('journalctl') ? self.log : Object.entries(self.units).map(([id, unit]) => `Id=${id}\nActiveState=${unit.active}\nSubState=${unit.sub}\nNRestarts=${unit.restarts}\nResult=${unit.result ?? 'success'}\nExecMainExitTimestampMonotonic=${unit.ended ?? 0}`).join('\n\n');
      }, send: async mail => { if (self.broken) throw Object.assign(new Error('down'), { code: 'provider_unavailable' }); self.mails.push(mail); } });
      return self.mails.slice(before);
    },
    sweep(accepted) {
      self.units['justup-ingest.service'] = { active: accepted ? 'inactive' : 'failed', sub: accepted ? 'dead' : 'failed', restarts: 0 };
      self.health.lastRun = { status: accepted ? 'succeeded' : 'failed' };
      if (accepted) self.health.lastAcceptedAt = self.now;
    },
  };
  return self;
}

test('refused sweeps give one mail, one reminder at twelve hours and one mail at the end, across a restart of the host', async t => {
  const site = await host(t);
  assert.deepEqual(await site.look(), []);
  site.sweep(false);
  const [first, ...more] = await site.look();
  assert.deepEqual(more, []);
  assert.equal(first.subject, 'Justup: a problem started');
  assert.match(first.text, /^justup-ingest\.service has no accepted sweep.*\nSeen at 2026-01-01 00:10 UTC\.\nLog: \{"event":"ingest","status":"failed","error":"sweep_incomplete","refused":\{"stored":1000,"received":700,"malformed":0,"withdrawn":300\},"found":900,"durationMs":1200\}\n$/u);

  const sent = [];
  for (let step = 0; site.now + 5 * MINUTE < start + 11 * HOUR; step++) {
    // Runs start, are refused again and fail with other codes. After four hours the host restarts and forgets its unit states.
    if (step % 12 === 0) Object.assign(site.units['justup-ingest.service'], { active: 'activating', sub: 'start' });
    if (step % 12 === 6) { site.sweep(false); site.log = JSON.stringify({ ...refusal, error: 'timeout' }); }
    if (step === 48) for (const unit of Object.values(site.units)) unit.restarts = 0;
    if (step === 48) Object.assign(site.units['justup-ingest.service'], { active: 'inactive', sub: 'dead' });
    sent.push(...await site.look());
  }
  assert.deepEqual(sent, []);
  while (site.now < start + 20 * HOUR) sent.push(...(await site.look()).map(mail => [mail.subject, site.now - start]));
  assert.deepEqual(sent, [['Justup: a problem goes on', 12 * HOUR]]);

  site.sweep(true);
  assert.deepEqual((await site.look()).map(mail => [mail.subject, mail.text]), [['Justup: a problem ended', 'justup-ingest.service is well again. The problem was first seen at 2026-01-01 00:10 UTC.\n']]);
  assert.deepEqual(await site.look(), []);
  site.sweep(false);
  assert.equal((await site.look()).length, 1, 'A later refusal is a new problem');
});

test('a sweep that is overdue without a failure is a problem', async t => {
  const site = await host(t);
  assert.deepEqual(await site.look(179), []);
  assert.equal((await site.look(1))[0].subject, 'Justup: a problem started');
  assert.deepEqual(await site.look(60), []);
});

test('a failed backup gives one mail until a run succeeds, across attempts and a restart of the host', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'];
  site.log = '{"event":"backup","status":"failed","error":"journal_copy_failed"}';
  assert.deepEqual(await site.look(), []);
  Object.assign(backup, { active: 'failed', sub: 'failed', result: 'exit-code', ended: 5 });
  assert.match((await site.look())[0].text, /^justup-backup\.service could not make, check or send a backup \(journal_copy_failed\)\.\n.*\nLog: \{"event":"backup","status":"failed","error":"journal_copy_failed"\}\n$/u);
  Object.assign(backup, { active: 'activating', sub: 'start', result: 'success', ended: 0 });
  assert.deepEqual(await site.look(), [], 'The next attempt runs');
  Object.assign(backup, { active: 'inactive', sub: 'dead' });
  assert.deepEqual(await site.look(), [], 'The host restarted');
  backup.ended = 9;
  assert.deepEqual((await site.look()).map(({ subject }) => subject), ['Justup: a problem ended']);
  site.units['justup-backup.timer'].active = 'inactive';
  assert.match((await site.look())[0].text, /^justup-backup\.timer is not running/u);
});

test('room for backups that runs out is told once while they still work', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'], done = roomLow => JSON.stringify({ event: 'backup', status: 'succeeded', roomLow });
  site.log = done(false); backup.ended = 5;
  assert.deepEqual(await site.look(), []);
  site.log = done(true);
  assert.match((await site.look())[0].text, /^room for backups is running out/u);
  site.log = '';
  assert.deepEqual(await site.look(), []);
  site.log = done(false);
  assert.deepEqual((await site.look()).map(({ subject }) => subject), ['Justup: a problem ended']);
});

test('another backup failure is told, and a lasting one every day with the time the last set expires', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'];
  const failed = (errors, lastSetExpiresAt) => JSON.stringify({ event: 'backup', status: 'failed', error: errors[0], errors, lastSetExpiresAt });
  await site.look();
  Object.assign(backup, { active: 'failed', sub: 'failed', result: 'exit-code', ended: 5 });
  site.log = failed(['journal_upload_failed'], '2026-01-06T22:20:00.000Z');
  assert.equal((await site.look()).length, 1);
  assert.deepEqual(await site.look(), []);
  site.log = failed(['journal_upload_failed', 'backup_no_room'], '2026-01-06T22:20:00.000Z');
  assert.match((await site.look())[0].text, /\(journal_upload_failed, backup_no_room\)/u);
  const sent = [];
  // The ingest goes on, so that only the backup is told.
  for (let step = 0; step < 50; step++) { site.health.lastAcceptedAt = site.now; sent.push(...await site.look(60)); }
  assert.deepEqual(sent.map(({ subject }) => subject), ['Justup: a problem goes on', 'Justup: a problem goes on']);
  assert.match(sent[0].text, /still could not make.*deleted from the host at 2026-01-06 22:20 UTC\.\n$/u);
  site.log = failed(['reader@example.org'], 'reader@example.org');
  const [mail] = await site.look(5);
  assert.match(mail.text, /\(unknown\)/u); assert.doesNotMatch(mail.text, /example/u);
});

test('a service that crashes again and again gives one mail, and one when it stays up', async t => {
  const site = await host(t), api = site.units['justup-preview-api.service'];
  await site.look();
  Object.assign(api, { active: 'activating', sub: 'auto-restart', restarts: 1 });
  site.log = 'TypeError: reader@example.org\n{"event":"startup","status":"failed","error":"Mail reader@example.org"}';
  const [mail] = await site.look();
  assert.match(mail.text, /^justup-preview-api\.service keeps stopping\.\n.*\nLog: \{"event":"startup","status":"failed"\}\n$/u);
  Object.assign(api, { active: 'active', sub: 'running', restarts: 4 });
  assert.deepEqual(await site.look(), [], 'Up at this moment, but restarted since the last look');
  assert.deepEqual((await site.look()).map(({ subject }) => subject), ['Justup: a problem ended']);
  Object.assign(api, { active: 'inactive', sub: 'dead' });
  assert.match((await site.look())[0].text, /is not running/u);
  Object.assign(api, { active: 'failed', sub: 'failed' });
  assert.match((await site.look())[0].text, /keeps stopping/u, 'A changed problem is told');
});

test('a site without an answer is a problem, and leaves the ingest as it was', async t => {
  const site = await host(t), { health } = site;
  site.sweep(false); await site.look();
  site.units['justup-ingest.service'] = { active: 'inactive', sub: 'dead', restarts: 0 };
  site.health = null;
  const [mail] = await site.look();
  assert.match(mail.text, /^site does not answer\./u); assert.doesNotMatch(mail.text, /ingest/u);
  site.health = health;
  assert.match((await site.look())[0].text, /^site is well again/u);
});

test('an activation is left alone while it runs and told when it was cut off', async t => {
  const site = await host(t), mark = join(site.volume, '.activating');
  await writeFile(mark, ''); await utimes(mark, start / 1000, start / 1000);
  site.units['justup-preview-api.service'].active = 'inactive'; site.health = null;
  assert.deepEqual(await site.look(10), []);
  assert.deepEqual(site.commands, []);
  assert.match((await site.look(5))[0].text, /activation was cut off/u);
});

test('a mail that cannot be sent fails the run and is sent once, unchanged, later', async t => {
  const site = await host(t);
  site.sweep(false); site.broken = true;
  await assert.rejects(site.look(), { code: 'provider_unavailable' });
  const [waiting] = JSON.parse(await readFile(join(site.volume, 'alert/state.json'), 'utf8')).outbox;
  await assert.rejects(site.look(), { code: 'provider_unavailable' });
  site.broken = false;
  assert.deepEqual(await site.look(), [waiting]);
  assert.deepEqual(await site.look(), []);
});

test('one lost request is not a problem', async () => {
  const answer = { ready: true, coverage: { stale: false }, ingest: { lastRun: null, lastSuccess: null } };
  let calls = 0, waits = 0;
  const lose = count => ({ request: async () => { if (++calls <= count) throw new TypeError('lost'); return Response.json(answer); }, wait: async () => { waits++; } });
  assert.equal((await patientHealth('https://preview.justup.work', lose(1))).ready, true);
  calls = 0;
  assert.equal(await patientHealth('https://preview.justup.work', lose(2)), null);
  assert.equal(waits, 2);
});

test('a log line keeps codes and counts only', () => {
  assert.equal(safeLogLine('plain text\n{"message":"reader@example.org"}\n'), null);
  assert.equal(safeLogLine(''), null);
  assert.equal(safeLogLine('{"error":"timeout","found":"reader@example.org","refused":{"stored":1,"token":"secret"}}'), '{"error":"timeout","refused":{"stored":1}}');
});

test('the mail goes to the configured address with a stable key', async () => {
  let sent;
  const client = createResendClient({ apiKey: 'synthetic-key', fetchImpl: async (url, options) => { sent = { url, ...options }; return Response.json({ id: 'synthetic' }); } });
  await client.sendAlert({ email: 'operator@example.org', subject: 'Justup: a problem started', text: 'Text\n', id: 'a'.repeat(64) });
  assert.equal(sent.url, 'https://api.resend.com/emails');
  assert.equal(sent.headers['Idempotency-Key'], `justup-alert/${'a'.repeat(64)}`);
  assert.deepEqual(JSON.parse(sent.body), { from: 'Justup <accounts@notify.justup.work>', to: ['operator@example.org'], subject: 'Justup: a problem started', text: 'Text\n' });
});
