// The operator's mails with synthetic units, health answers and a fake sender; nothing is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATOR_EVENTS, check, codeMailEvents, patientHealth, patientSignIn, run, safeLogLine, tellChange } from './alert.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, start = Date.parse('2026-01-01T00:00:00Z');
const refusal = { event: 'ingest', status: 'failed', error: 'sweep_incomplete', found: 900, refused: { stored: 1000, received: 700, malformed: 0, missing: 300, redated: 0 }, durationMs: 1200, hosts: { 'example.org': 1 } };

// A host with settable unit states, a clock and a mailbox. Everything the notifier keeps is in its files.
async function host(t) {
  const volume = await mkdtemp(join(tmpdir(), 'justup-alert-test-')); t.after(() => rm(volume, { recursive: true, force: true }));
  await mkdir(join(volume, 'alert'));
  const healthy = () => ({ active: 'active', sub: 'running', restarts: 0 });
  const self = {
    volume, now: start, mails: [], attempts: [], broken: false, silent: false, fresh: false, log: JSON.stringify(refusal), runnerLog: '', events: [], unreadable: false, commands: [], maxDaily: 50, signIn: { enabled: true, resumesAt: null },
    free: { [volume]: 4e9, '/': 20e9 },
    units: { 'justup-preview-api.service': healthy(), 'justup-preview-runner.service': healthy(), 'justup-preview-tunnel.service': healthy(),
      'justup-ingest.service': { active: 'inactive', sub: 'dead', restarts: 0 }, 'justup-ingest.timer': { active: 'active', sub: 'waiting', restarts: 0 },
      'justup-backup.service': { active: 'inactive', sub: 'dead', restarts: 0 }, 'justup-backup.timer': { active: 'active', sub: 'waiting', restarts: 0 } },
    health: { ready: true, paused: false, lastRun: { status: 'succeeded' }, acceptedAt: start, changedAt: start, journalOk: true, maintenanceOk: true, spendOk: true, storageOk: true, sweepOk: true },
    async look(minutes = 5) {
      self.now += minutes * MINUTE;
      if (self.fresh) self.health.changedAt = self.now;
      const before = self.mails.length;
      await check({ volume, now: self.now, maxDaily: self.maxDaily, free: path => self.free[path], signIn: async () => self.signIn,
        // The API calls listings current for three hours after the source's last change.
        health: async () => self.health && { outdated: self.now - self.health.changedAt >= 3 * HOUR, ...self.health }, command: (program, ...args) => {
        self.commands.push([program, ...args]);
        if (self.silent) throw new Error('no answer');
        if (args.includes('--show-cursor')) {
          if (self.unreadable) throw new Error('too long');
          // As journalctl does: a search that finds nothing ends with 1 and need not say where it ended.
          const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3), lines = self.events.map(value => typeof value === 'string' ? value : JSON.stringify(value));
          assert.ok(!option('grep') || !option('lines'), 'Together they reverse the order');
          const found = lines.slice(Number(option('after-cursor') ?? 0)).filter(line => new RegExp(option('grep') ?? '', 'u').test(line)).slice(-(option('lines') ?? Infinity));
          if (option('grep') && !found.length) throw Object.assign(new Error('Nothing matches'), { status: 1, stdout: '-- No entries --\n', stderr: '' });
          const output = found.length ? `${found.join('\n')}\n-- cursor: ${lines.length}\n` : '-- No entries --\n';
          if (output.length > 4 * 1024 * 1024) throw Object.assign(new Error('ENOBUFS'), { code: 'ENOBUFS', status: null, stderr: '' });
          return output;
        }
        if (program.endsWith('journalctl')) return args.some(arg => arg.startsWith('--since=')) ? self.runnerLog : self.log;
        return Object.entries(self.units).map(([id, unit]) => `Id=${id}\nActiveState=${unit.active}\nSubState=${unit.sub}\nNRestarts=${unit.restarts}\nResult=${unit.result ?? (unit.active === 'failed' ? 'exit-code' : 'success')}\nExecMainStatus=${unit.status ?? 0}\nExecMainExitTimestampMonotonic=${unit.ended ?? 0}`).join('\n\n');
      }, send: async mail => { self.attempts.push(mail); if (self.broken) throw Object.assign(new Error('down'), { code: 'provider_unavailable' }); self.mails.push(mail); } });
      return self.mails.slice(before);
    },
    sweep(accepted) {
      self.units['justup-ingest.service'] = { active: accepted ? 'inactive' : 'failed', sub: accepted ? 'dead' : 'failed', restarts: 0 };
      self.health.lastRun = { status: accepted ? 'succeeded' : 'failed' };
      if (accepted) self.health.acceptedAt = self.health.changedAt = self.now;
    },
    // A problem that stays away for ninety minutes has ended.
    async ends() { assert.deepEqual(await self.look(), []); return self.look(90); },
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
  assert.match(first.text, /^justup-ingest\.service has no accepted sweep.*\nFirst seen at 2026-01-01 00:10 UTC\.\nLog: \{"event":"ingest","status":"failed","error":"sweep_incomplete","refused":\{"stored":1000,"received":700,"malformed":0,"missing":300,"redated":0\},"found":900,"durationMs":1200\}\n$/u);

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
  assert.deepEqual((await site.ends()).map(mail => [mail.subject, mail.text]), [['Justup: a problem ended', 'justup-ingest.service is well again since 2026-01-01 20:05 UTC. The problem was first seen at 2026-01-01 00:10 UTC.\n']]);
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

test('listings that grow old while a run is in progress are judged when it ends', async t => {
  const site = await host(t), run = () => Object.assign(site.units['justup-ingest.service'], { active: 'activating', sub: 'start' });
  // One hour is skipped, and the next run takes fifty minutes.
  run();
  for (const minutes of [170, 20, 20]) assert.deepEqual(await site.look(minutes), []);
  site.sweep(true);
  assert.deepEqual(await site.look(), []);
  // This one hangs until the time limit of its unit.
  run();
  for (const minutes of [170, 20, 20]) assert.deepEqual(await site.look(minutes), []);
  site.sweep(false);
  assert.equal((await site.look()).length, 1);
  run();
  assert.deepEqual(await site.look(), []);
});

test('a failed backup gives one mail until a run succeeds, across attempts and a restart of the host', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'];
  site.log = '{"event":"backup","status":"failed","error":"journal_copy_failed"}';
  assert.deepEqual(await site.look(), []);
  Object.assign(backup, { active: 'failed', sub: 'failed', result: 'exit-code', ended: 5 });
  assert.match((await site.look())[0].text, /^justup-backup\.service could not make, check or send a backup \(journal_copy_failed\)\. When the last set that can be restored is deleted is unknown\.\n.*\nLog: \{"event":"backup","status":"failed","error":"journal_copy_failed"\}\n$/u);
  Object.assign(backup, { active: 'activating', sub: 'start', result: 'success', ended: 0 });
  assert.deepEqual(await site.look(), [], 'The next attempt runs');
  Object.assign(backup, { active: 'inactive', sub: 'dead' });
  assert.deepEqual(await site.look(), [], 'The host restarted');
  backup.ended = 9;
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: a problem ended']);
  site.units['justup-backup.timer'].active = 'inactive';
  assert.match((await site.look())[0].text, /^justup-backup\.timer is not running/u);
});

test('a backup that is three hours old is a problem, also while the next run waits, and a new one ends it', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'];
  const done = () => JSON.stringify({ event: 'backup', status: 'succeeded', roomBeside: 6, lastSetExpiresAt: '2026-01-06T22:20:00.000Z', finishedAt: new Date(site.now).toISOString() });
  site.fresh = true; site.log = done();
  Object.assign(backup, { active: 'activating', sub: 'start' });
  assert.deepEqual(await site.look(179), []);
  assert.match((await site.look())[0].text, /^justup-backup\.service has made no backup for three hours\. The last set that can be restored is deleted from the host at 2026-01-06 22:20 UTC\./u);
  assert.deepEqual(await site.look(), []);
  site.log = done(); Object.assign(backup, { active: 'inactive', sub: 'dead', ended: 5 });
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: a problem ended']);
});

test('a day without a new set is a problem although the backup works, and the mail names the day the last one goes', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'], set = start;
  const done = newestSetAt => { site.log = JSON.stringify({ event: 'backup', status: 'succeeded', roomBeside: 6, newestSetAt: new Date(newestSetAt).toISOString(), lastSetExpiresAt: '2026-01-06T22:20:00.000Z', finishedAt: new Date(site.now).toISOString() }); };
  const hours = async count => { const mails = []; for (let hour = 0; hour < count; hour++) { done(set); mails.push(...await site.look(60)); } return mails; };
  backup.ended = 5; site.fresh = true;
  assert.deepEqual(await hours(26), []);
  const told = await hours(3);
  assert.equal(told.length, 1);
  assert.match(told[0].text, /^justup-backup\.service works, but the newest set that can be restored is from .* UTC\. The last set that can be restored is deleted from the host at 2026-01-06 22:20 UTC\./u);
  const reminded = await hours(24);
  assert.equal(reminded.length, 1);
  assert.match(reminded[0].text, /^justup-backup\.service still works, but .* deleted from the host at 2026-01-06 22:20 UTC\./u);
  done(site.now);
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: a problem ended']);
});

test('a refused database and a much smaller set are told with what they mean', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'];
  const failed = error => { site.log = JSON.stringify({ event: 'backup', status: 'failed', error, errors: [error], lastSetExpiresAt: '2026-01-06T22:20:00.000Z' }); };
  Object.assign(backup, { active: 'failed', sub: 'failed', status: 1 });
  failed('database_missing');
  assert.match((await site.look())[0].text, /\(database_missing\)\. Do not restart, create or delete anything\. Read "When the database is lost or refused" in the host guide first\. The last set that can be restored is deleted/u);
  failed('set_much_smaller');
  assert.match((await site.look())[0].text, /less than half as large as the one before\. Look whether accounts are missing/u);
});

test('a run that never got its turn says so', async t => {
  const site = await host(t);
  site.log = JSON.stringify({ event: 'backup', status: 'succeeded', roomBeside: 6, finishedAt: new Date(start).toISOString() });
  Object.assign(site.units['justup-backup.service'], { active: 'failed', sub: 'failed', status: 75 });
  assert.match((await site.look())[0].text, /\(the ingest and the backup take turns, and the other one did not end in time\)/u);
});

test('room for backups that runs out is told once while they still work', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'], done = roomBeside => JSON.stringify({ event: 'backup', status: 'succeeded', roomBeside });
  site.log = done(3); backup.ended = 5;
  assert.deepEqual(await site.look(), []);
  site.log = done(2);
  assert.match((await site.look())[0].text, /^room for backups is running out: only 2 earlier sets can stay/u);
  site.log = '';
  assert.deepEqual(await site.look(), []);
  site.log = done(1);
  assert.match((await site.look())[0].text, /only 1 earlier set can stay/u);
  site.log = done(6);
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: a problem ended']);
});

test('another backup failure is told, and a lasting one every day with the time the last set expires', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'];
  const failed = (errors, lastSetExpiresAt) => JSON.stringify({ event: 'backup', status: 'failed', error: errors[0], errors, lastSetExpiresAt });
  await site.look();
  Object.assign(backup, { active: 'failed', sub: 'failed', result: 'exit-code', ended: 5 });
  site.log = failed(['journal_upload_failed'], '2026-01-06T22:20:00.000Z');
  assert.match((await site.look())[0].text, /\(journal_upload_failed\)\. The last set that can be restored is deleted from the host at 2026-01-06 22:20 UTC\./u);
  assert.deepEqual(await site.look(), []);
  site.log = failed(['journal_upload_failed', 'backup_no_room'], null);
  assert.match((await site.look())[0].text, /\(journal_upload_failed, backup_no_room\)\. No set on the host can be restored\./u);
  site.log = failed(['journal_upload_failed'], '2026-01-06T22:20:00.000Z');
  assert.deepEqual(await site.look(), [], 'It changed back to what was told');
  const sent = [];
  // The ingest goes on, so that only the backup is told.
  site.fresh = true;
  for (let step = 0; step < 50; step++) sent.push(...await site.look(60));
  assert.deepEqual(sent.map(({ subject }) => subject), ['Justup: a problem goes on', 'Justup: a problem goes on']);
  assert.match(sent[0].text, /still could not make.*deleted from the host at 2026-01-06 22:20 UTC\.\n$/u);
  site.log = failed(['reader@example.org'], 'reader@example.org');
  const [mail] = await site.look(5);
  assert.match(mail.text, /\(unknown\)/u); assert.doesNotMatch(mail.text, /example/u);
});

test('a run that was stopped is told as stopped, not with the line of an earlier run', async t => {
  const site = await host(t);
  site.log = '{"event":"backup","status":"failed","error":"journal_upload_failed","lastSetExpiresAt":null}';
  Object.assign(site.units['justup-backup.service'], { active: 'failed', sub: 'failed', result: 'oom-kill', ended: 5 });
  const [mail] = await site.look();
  assert.match(mail.text, /a backup \(the run was stopped: oom-kill\)\. No set on the host can be restored\.\n.*\nLog: the run was stopped: oom-kill\n$/u);
  site.sweep(false); site.units['justup-ingest.service'].result = 'timeout';
  assert.match((await site.look())[0].text, /\nLog: the run was stopped: timeout\n$/u);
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
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: a problem ended']);
  Object.assign(api, { active: 'inactive', sub: 'dead' });
  assert.match((await site.look())[0].text, /is not running/u);
  Object.assign(api, { active: 'failed', sub: 'failed' });
  assert.match((await site.look())[0].text, /keeps stopping/u, 'A changed problem is told');
  Object.assign(api, { active: 'inactive', sub: 'dead' });
  assert.deepEqual(await site.look(), [], 'It changed back to what was told');
});

test('a site without an answer is a problem, and leaves the ingest as it was', async t => {
  const site = await host(t), { health } = site;
  site.sweep(false); await site.look();
  site.units['justup-ingest.service'] = { active: 'inactive', sub: 'dead', restarts: 0 };
  site.health = null;
  const [mail] = await site.look();
  assert.match(mail.text, /^site does not answer\./u); assert.doesNotMatch(mail.text, /ingest/u);
  site.health = health;
  assert.match((await site.ends())[0].text, /^site is well again/u);
});

test('what the API reports about itself is told by kind', async t => {
  const site = await host(t);
  for (const [field, words] of [['journalOk', /^deletion journal cannot be written/u], ['maintenanceOk', /^maintenance fails.*maintenance_failed/u], ['spendOk', /^model providers are not all in use/u], ['storageOk', /^database has used three quarters.*storage_reserved/u], ['sweepOk', /^last accepted ingest left out many postings/u]]) {
    site.health[field] = false;
    assert.match((await site.look())[0].text, words);
  }
});

test('a damaged journal that was set aside is told once, with the time it is deleted', async t => {
  const site = await host(t);
  site.health.journalSetAsideUntil = start + 24 * HOUR;
  assert.match((await site.look())[0].text, /^damaged deletion journal lies aside\..* is deleted at 2026-01-02 00:00 UTC\./u);
  assert.deepEqual(await site.look(), []);
  site.health.journalSetAsideUntil = null;
  assert.equal((await site.ends())[0].subject, 'Justup: a problem ended');
  // What could not be read needs the operator, who is reminded every day.
  Object.assign(site.health, { journalSetAsideUntil: site.now + 72 * HOUR, journalUnreadable: 2 });
  assert.match((await site.look())[0].text, /but not 2 unreadable lines: look at them and delete the file/u);
  assert.deepEqual(await site.look(), []);
  site.health.changedAt = site.health.acceptedAt = site.now += 24 * HOUR;
  assert.match((await site.look())[0].text, /damaged deletion journal still lies aside/u);
});

test('a deployment is told from the lines of the audit log, with one id in every try', async () => {
  const line = '2026-01-01T00:00:00Z deploy abc: done\n', mails = [], wait = async () => {};
  await tellChange(line, { wait, send: async mail => { mails.push(mail); if (mails.length < 3) throw new Error('refused'); } });
  assert.equal(mails.length, 3); assert.equal(new Set(mails.map(({ id }) => id)).size, 1);
  assert.equal(mails[0].subject, 'Justup: a deployment, rollback, opening or closing'); assert.ok(mails[0].text.startsWith(line));
  await assert.rejects(tellChange(line, { wait, send: async () => { throw new Error('refused'); } }), /refused/);
  for (const text of ['', '\n', 'a\tb', 'x'.repeat(7001)]) await assert.rejects(tellChange(text, { wait, send: async () => assert.fail() }), /audit log/);
});

test('a disk that fills up is told before it is full', async t => {
  const site = await host(t);
  site.free[site.volume] = 400e6;
  assert.match((await site.look())[0].text, /^the volume is almost full\./u);
  site.free['/'] = 5.5e9;
  assert.match((await site.look())[0].text, /^the root disk is almost full\./u);
});

test('without a usable state the mail still goes out, a few times a day', async t => {
  for (const blocked of ['alert/state.json', 'alert/state.json.new']) {
    const site = await host(t);
    site.maxDaily = 4; site.fresh = true;
    await mkdir(join(site.volume, blocked));
    site.units['justup-preview-api.service'].active = 'inactive';
    for (const minutes of [5, 5, 12 * 60]) await assert.rejects(site.look(minutes), { code: 'state_unavailable' });
    assert.match(site.mails[0].text, /at most 2 times a day\.\n\njustup-preview-api\.service is not running\./u);
    // Resend sends one mail for a key.
    const [first, second, later] = site.mails.map(({ id }) => id);
    assert.equal(first, second); assert.notEqual(later, first);
  }
  const site = await host(t);
  await writeFile(join(site.volume, 'alert/state.json'), '{"problems":');
  site.units['justup-preview-api.service'].active = 'inactive';
  assert.equal((await site.look()).length, 1);
  assert.deepEqual(await site.look(), []);
});

test('a service manager that does not answer is a problem and hides nothing else', async t => {
  const site = await host(t);
  site.silent = true; site.health.ready = false;
  assert.match((await site.look())[0].text, /^service manager does not say which services run\.[^]*site is not ready\./u);
});

test('an activation is left alone while it runs and told when it was cut off', async t => {
  const site = await host(t), mark = join(site.volume, '.activating');
  await writeFile(mark, ''); await utimes(mark, start / 1000, start / 1000);
  site.units['justup-preview-api.service'].active = 'inactive'; site.health = null;
  assert.deepEqual(await site.look(10), []);
  assert.deepEqual(site.commands, []);
  assert.match((await site.look(5))[0].text, /activation was cut off/u);
});

test('a mail that cannot be sent fails the run, and one mail with what is wrong by then follows', async t => {
  const site = await host(t), tunnel = site.units['justup-preview-tunnel.service'];
  site.sweep(false); site.broken = true;
  for (let look = 0; look < 2; look++) await assert.rejects(site.look(), { code: 'provider_unavailable' });
  assert.deepEqual(site.attempts[1], site.attempts[0], 'The same mail under the same key');
  tunnel.active = 'inactive'; await assert.rejects(site.look());
  tunnel.active = 'active'; site.units['justup-preview-runner.service'].active = 'inactive'; await assert.rejects(site.look());
  site.broken = false;
  const [mail, ...more] = await site.look();
  assert.deepEqual(more, []);
  assert.match(mail.text, /justup-ingest\.service/u); assert.match(mail.text, /justup-preview-runner\.service is not running/u); assert.doesNotMatch(mail.text, /tunnel/u);
  assert.deepEqual(await site.look(), []);
});

test('a source that stands still is a problem although its sweeps are accepted', async t => {
  const site = await host(t);
  site.health.paused = true;
  assert.match((await site.look())[0].text, /the source stands still/u);
  site.health.acceptedAt = site.now;
  assert.deepEqual(await site.look(), []);
  site.health.paused = false; site.sweep(true);
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: a problem ended']);
});

test('used-up sign-in mail is told, at the warning, at the end and until the day is over', async t => {
  const site = await host(t), event = (name, period) => JSON.stringify({ event: `sign_in_mail_${name}`, period, sends: 36, limit: 38 });
  await site.look();
  site.runnerLog = event('limit_near', '2026-01-01');
  assert.match((await site.look())[0].text, /^sign-in mail is limited: 2026-01-01 has used 80% of its code mails\./u);
  assert.deepEqual(await site.look(), [], 'The same event read twice');
  site.runnerLog = event('limit_reached', '2026-01-01'); site.signIn = { enabled: false, resumesAt: start + 24 * HOUR };
  const [mail, ...more] = await site.look();
  assert.deepEqual(more, []);
  assert.match(mail.text, /^sign-in mail is limited: 2026-01-01 has no code mails left\.\n[^]*sign-in codes cannot be requested before 2026-01-02 00:00 UTC\./u);
  site.runnerLog = ''; site.signIn = null;
  assert.deepEqual(await site.look(), [], 'Neither an empty log nor a lost answer ends it');
  site.signIn = { enabled: true, resumesAt: null }; site.now = start + 24 * HOUR; site.sweep(true);
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: a problem ended']);
});

test('a refused quota and a given-up code mail are told', async t => {
  const site = await host(t);
  site.runnerLog = '{"event":"sign_in_mail_quota_exhausted","period":"month"}\n{"event":"sign_in_mail_failed","reason":"provider_quota"}\n{"event":"sign_in_mail_unknown"}\n"sign_in_mail_';
  const [mail] = await site.look();
  assert.match(mail.text, /Resend refuses mail, because its quota is used up/u); assert.match(mail.text, /gave up code mails/u);
  site.runnerLog = '';
  assert.deepEqual(await site.look(56), []);
  assert.match((await site.ends())[0].text, /^sign-in delivery is well again/u);
  assert.deepEqual(codeMailEvents('{"event":"sign_in_mail_limit_near","period":"reader@example.org"}'), [{ name: 'limit_near', period: null }]);
});

test('a problem that comes and goes gives one mail, and leaves room for another problem of that day', async t => {
  const site = await host(t), tunnel = site.units['justup-preview-tunnel.service'], sent = [];
  site.maxDaily = 4; site.fresh = true;
  for (let step = 0; step < 100; step++) { tunnel.active = tunnel.active === 'active' ? 'inactive' : 'active'; sent.push(...await site.look()); }
  assert.equal(sent.length, 1);
  assert.equal((await site.look(90))[0].subject, 'Justup: a problem ended');
  tunnel.active = 'inactive';
  assert.deepEqual(await site.look(), [], 'The second half of the day\'s mails is kept for other problems');
  site.units['justup-preview-api.service'].active = 'inactive';
  assert.match((await site.look())[0].text, /^justup-preview-tunnel\.service is not running[^]*justup-preview-api\.service is not running/u);
  site.units['justup-preview-runner.service'].active = 'inactive';
  assert.match((await site.look())[0].text, /This is the last mail today: the limit of 4 a day is reached\. The next one comes after 2026-01-02 00:00 UTC\./u);
  site.free['/'] = 1e9;
  assert.deepEqual(await site.look(), []);
  site.now = start + 24 * HOUR;
  const [next, ...more] = await site.look();
  assert.deepEqual(more, []);
  assert.match(next.text, /^No more mails were sent on 2026-01-01, because the daily limit was reached\.\n\nthe root disk is almost full\.[^]*Still wrong:\njustup-preview-tunnel\.service is not running\./u);
  assert.deepEqual(await site.look(), []);
});

test('codes that are back at the second look were not gone', async () => {
  const answers = [false, true, false, false], request = async () => Response.json({ authentication: { codesEnabled: answers.shift(), codesResumeAt: null } }), wait = async () => {};
  assert.equal((await patientSignIn('https://preview.justup.work', { request, wait })).enabled, true);
  assert.equal((await patientSignIn('https://preview.justup.work', { request, wait })).enabled, false);
  assert.equal(await patientSignIn('https://preview.justup.work', { request: async () => Response.json({ authentication: {} }), wait }), null);
});

test('one lost request is not a problem', async () => {
  const ok = { ok: true }, answer = { ready: true, coverage: { stale: false }, ingest: { lastRun: null, lastSuccess: null }, deletionJournal: ok, maintenance: ok, spend: ok, storage: ok, sweep: ok };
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
  assert.equal(safeLogLine('{"event":"ingest","status":"failed","error":"timeout"}\n{"event":"ingest","status":"reading","page":100}'), '{"event":"ingest","status":"failed","error":"timeout"}');
  assert.equal(safeLogLine('{"error":"timeout","found":"reader@example.org","refused":{"stored":1,"closedBefore":2,"token":"secret"}}'), '{"error":"timeout","refused":{"stored":1,"closedBefore":2}}');
  assert.equal(safeLogLine('{"error":"source_field_changed","fields":{"seniority_id":{"type":41800,"note":"secret"},"reader@example.org":{"type":1}}}'),
    '{"error":"source_field_changed","fields":{"seniority_id":{"type":41800}}}');
});

test('what only an operator can settle at Stripe is mailed once, with the Stripe ID and nothing about the person', async t => {
  const site = await host(t), paid = id => ({ event: 'payment_during_deletion', accountId: 'account-secret', subscriptionId: id });
  site.fresh = true;
  site.events = ['plain "payment_during_deletion" text', { event: 'maintenance' }];
  assert.deepEqual(await site.look(), []);
  site.events.push(paid('sub_One'), { event: 'other' }, paid('sub_Two'), paid('reader@example.org'));
  // Nothing is lost while the log or the mail does not work.
  site.unreadable = true;
  assert.match((await site.look())[0].text, /^the log of events for the operator cannot be read, so a refund that is owed or another task could be missed\./u);
  site.unreadable = false; site.broken = true;
  await assert.rejects(site.look());
  site.broken = false;
  const [mail, ...more] = await site.look();
  assert.deepEqual([mail.subject, more], ['Justup: something to settle', []]);
  assert.match(mail.text, /^Stripe: A reader paid while the account was being deleted\. Refund .*\n3 since 2026-01-01 00:15 UTC: sub_One, sub_Two, 1 without a readable ID, see the logs of the API and the runner\.\n$/u);
  assert.deepEqual(await site.look(), []);

  // Many at once are one mail; IDs that do not fit follow, and an event without one is only counted.
  site.events.push(...Array.from({ length: 60 }, (_, index) => paid(`sub_${index}x`)), ...Array.from({ length: 40 }, () => ({ event: 'billing_check_unresolved', accountId: 'account-secret', reason: 'billing_evidence_invalid' })));
  const [first] = await site.look(), [second] = await site.look();
  assert.match(first.text, /60 since .*: sub_0x, .*sub_49x, 10 more in the next mail\.\n\nStripe: The subscription or the deletion .*\n40 since 2026-01-01 00:\d\d UTC\. See the logs of the API and the runner/u);
  assert.match(second.text, /\n10 since .*: sub_50x, .*sub_59x\.\n$/u);
  assert.ok(site.mails.every(({ text }) => !/account-secret|reader@/u.test(text)));
});

test('a refund that is owed is told on a day without mails left, on the next one', async t => {
  const site = await host(t);
  site.fresh = true; site.maxDaily = 2;
  for (const id of ['sub_One', 'sub_Two', 'sub_Three']) {
    site.events.push({ event: 'payment_during_deletion', subscriptionId: id });
    await site.look();
  }
  assert.equal(site.mails.length, 1);
  await site.look(24 * 60);
  assert.match(site.mails.at(-1).text, /2 since .*: sub_Two, sub_Three\./u);
});

test('a long break without looks hides no refund, and neither does a lost state', async t => {
  const site = await host(t), paid = id => ({ event: 'payment_during_deletion', subscriptionId: id }), ordinary = JSON.stringify({ event: 'request', path: '/api/v1/jobs', padding: 'x'.repeat(80) });
  const wait = () => site.events.push(...Array.from({ length: 40_000 }, () => ordinary));
  site.fresh = true;
  await site.look();
  site.events.push(paid('sub_One')); wait();
  assert.match((await site.look())[0].text, /: sub_One\.\n$/u);
  wait();
  assert.deepEqual(await site.look(), []);
  assert.equal(JSON.parse(await readFile(join(site.volume, 'alert/state.json'), 'utf8')).events.cursor, `${site.events.length}`, 'A look that finds nothing is not repeated');
  await rm(join(site.volume, 'alert/state.json'));
  assert.match((await site.look())[0].text, /: sub_One\.\n$/u, 'The whole log is read');
});

test('a database log that is not emptied is mailed with its reason, and so is its end', async t => {
  const site = await host(t);
  site.fresh = true;
  site.events.push({ event: 'database_log_not_cut', since: '2026-01-01T00:00:00.000Z', reason: 'busy' });
  const [mail] = await site.look();
  assert.equal(mail.subject, 'Justup: something to settle');
  assert.match(mail.text, /^The API could not empty the log .* find it as the host guide describes .*\n1 since [^:]*:\d\d UTC: busy\.\n$/u);
  site.events.push({ event: 'database_log_cut' });
  assert.match((await site.look())[0].text, /^The API has emptied the log of the database again\./u);
  assert.match(await readFile(new URL('README.md', import.meta.url), 'utf8'), /^#+ The database log is not emptied$/mu);
});

test('an event that is written twice is one thing to settle', async t => {
  const site = await host(t);
  site.events = Array.from({ length: 2 }, () => ({ event: 'payment_during_deletion', subscriptionId: 'sub_One' }));
  assert.match((await site.look())[0].text, /\n1 since [^:]*:\d\d UTC: sub_One\.\n$/u);
});

test('every event for the operator in the log is mailed', async () => {
  const server = new URL('../../server/', import.meta.url), written = new Set();
  for (const name of await readdir(server)) if (/stripe|billing/u.test(name) && name.endsWith('.mjs') && !name.includes('.test.')) {
    for (const [, event] of (await readFile(new URL(name, server), 'utf8')).matchAll(/\bevent:\s*['"`]([a-z_]+)/gu)) written.add(event);
  }
  for (const [, event] of (await readFile(new URL('maintenance.mjs', server), 'utf8')).matchAll(/\bevent:\s*'(database_log_[a-z_]+)/gu)) written.add(event);
  assert.ok(['billing_check_unresolved', 'database_log_not_cut'].every(event => written.has(event)));
  assert.deepEqual([...written].filter(event => !Object.hasOwn(OPERATOR_EVENTS, event)), [], 'Add it to OPERATOR_EVENTS, or nobody reads it');
});

// Real entries of this machine's own log, under a name that only this test uses.
const tag = `justup-alert-test-${randomUUID()}`, write = text => spawnSync('systemd-cat', ['--identifier', tag], { input: text });
// A user who may not read the whole log gets a hint on standard error, which counts as a failure here.
function readable() {
  const { stdout, stderr } = spawnSync('journalctl', [`--identifier=${tag}`, '--output=cat'], { encoding: 'utf8' });
  return stderr === '' && stdout.includes('ready');
}
async function loggingWorks() {
  if (write('ready\n').status !== 0) return false;
  for (let attempt = 0; attempt < 20; attempt++) { if (readable()) return true; await new Promise(resolve => setTimeout(resolve, 100)); }
  return false;
}
test('journalctl finds the events between ordinary lines, in order and once', { skip: await loggingWorks() ? false : 'the system log is not available' }, async t => {
  const site = await host(t), paid = id => `${JSON.stringify({ event: 'payment_during_deletion', subscriptionId: id })}\n`;
  const settled = async () => { spawnSync('journalctl', ['--sync']); await new Promise(resolve => setTimeout(resolve, 500)); };
  const look = async () => {
    await settled();
    const mails = [];
    await check({ volume: site.volume, now: site.now += 5 * MINUTE, maxDaily: 50, free: () => 20e9, signIn: async () => site.signIn, health: async () => site.health, send: async mail => mails.push(mail),
      command: (program, ...args) => program.endsWith('systemctl') ? Object.entries(site.units).map(([id, unit]) => `Id=${id}\nActiveState=${unit.active}\nSubState=${unit.sub}\nNRestarts=0`).join('\n\n')
        : run('journalctl', `--identifier=${tag}`, ...args.filter(arg => !/^--(?:unit|namespace)=/u.test(arg))) });
    return mails.map(({ text }) => text);
  };
  assert.deepEqual(await look(), [], 'Nothing matches');
  write(`one\n${paid('sub_One')}two\n${paid('sub_Two')}three\n`);
  assert.match((await look()).join(), /\n2 since [^:]*:\d\d UTC: sub_One, sub_Two\.\n$/u);
  write('four\n');
  assert.deepEqual(await look(), []);
  write(`${paid('sub_Three')}five\n`);
  assert.match((await look()).join(), /\n1 since [^:]*:\d\d UTC: sub_Three\.\n$/u);
  assert.deepEqual(await look(), []);
});
