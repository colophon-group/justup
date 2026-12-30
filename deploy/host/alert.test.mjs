// The operator's mails with synthetic units, health answers and a fake sender; nothing is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CHECKS, readHealth } from '../frontend/health.mjs';
import { FOOT, OPERATOR_EVENTS, PROBLEMS, UNSTARTED_MS, check, codeMailEvents, patientHealth, patientSignIn, run, safeLogLine, tellChange } from './alert.mjs';
import { HOUR, MINUTE, host, refusal, start } from './alert-test-helper.mjs';

test('refused sweeps are told at once, every day with the latest numbers and at the end, across a restart of the host', async t => {
  const site = await host(t);
  assert.deepEqual(await site.look(), []);
  site.sweep(false);
  const [first, ...more] = await site.look();
  assert.deepEqual(more, []);
  assert.equal(first.subject, 'Justup: New: the listings are not renewed');
  assert.match(first.text, /^justup-ingest\.service has no accepted sweep.* Readers see older listings\..*\nWhat to do: Send `logs ingest 20`\..*`accept-drop <stored> <received>`.*\nFirst seen at 2026-01-01 00:10 UTC\.\nLog: \{"event":"ingest","status":"failed","error":"sweep_incomplete","refused":\{"stored":1000,"received":700,"malformed":0,"missing":290,"redated":10\},"found":900,"durationMs":1200\}\n\nSend a request in backticks as: ssh justup-deploy@<host> <request>\./u);

  const sent = [];
  for (let step = 0; site.now < start + 60 * HOUR; step++) {
    // Runs start, are refused again and fail with other codes. After four hours the host restarts and forgets its unit states.
    if (step % 12 === 0) Object.assign(site.units['justup-ingest.service'], { active: 'activating', sub: 'start' });
    if (step % 12 === 6) { site.sweep(false); site.log = JSON.stringify({ ...refusal, error: 'timeout' }); }
    if (step === 48) for (const unit of Object.values(site.units)) unit.restarts = 0;
    if (step === 48) Object.assign(site.units['justup-ingest.service'], { active: 'inactive', sub: 'dead' });
    site.health.paused = site.now >= start + 3 * HOUR;
    sent.push(...(await site.look()).map(mail => ({ ...mail, at: site.now - start })));
  }
  assert.deepEqual(sent.map(({ subject, at }) => [subject, at]), [['New', 3], ['Still wrong', 27], ['Still wrong', 51]].map(([word, hours]) => [`Justup: ${word}: readers see no listings`, hours * HOUR + 5 * MINUTE]));
  assert.match(sent[0].text, /stands still; listings are paused\. Readers see no listings\.\n/u);
  assert.match(sent[1].text, /^Still wrong:\n\n[^]*First seen at 2026-01-01 00:10 UTC\.\nLog: .*"error":"timeout"/u);
  assert.notEqual(sent[1].id, sent[2].id, 'Resend delivers one mail for an id');

  site.health.paused = false; site.sweep(true);
  assert.deepEqual((await site.ends()).map(mail => [mail.subject, mail.text]), [['Justup: Over: readers see no listings', 'justup-ingest.service is well again since 2026-01-03 12:05 UTC. The problem was first seen at 2026-01-01 00:10 UTC.\n']]);
  assert.deepEqual(await site.look(), []);
  site.sweep(false);
  assert.equal((await site.look()).length, 1, 'A later refusal is a new problem');
});

test('problems that last share one mail a day, which a failed attempt or a restart in between does not use up', async t => {
  const site = await host(t), tunnel = site.units['justup-preview-tunnel.service'];
  site.fresh = true; site.maxDaily = 6;
  site.health.failing = ['maintenance']; assert.equal((await site.look()).length, 1);
  await site.look(5 * 60); tunnel.active = 'inactive';
  assert.equal((await site.look())[0].subject, 'Justup: New: the tunnel to the site is down (1 more wrong)');
  // The older one is due first and takes the other with it. The most serious one names the mail.
  site.broken = true;
  await assert.rejects(site.look(19 * 60));
  for (let look = 0; look < 3; look++) await assert.rejects(site.look(), { code: 'provider_unavailable' });
  const { problems, repeating } = JSON.parse(await readFile(join(site.volume, 'alert/state.json'), 'utf8'));
  assert.deepEqual([repeating, problems.maintenance.toldAt], [true, start + 5 * MINUTE], 'Not told');
  site.broken = false;
  const [mail, ...more] = await site.look();
  assert.deepEqual(more, []);
  assert.equal(mail.subject, 'Justup: Still wrong: the tunnel to the site is down (1 more wrong)');
  assert.match(mail.text, /^Still wrong:\n\njustup-preview-tunnel\.service is not running\.[^]*First seen at 2026-01-01 05:10 UTC\.[^]*\n\nmaintenance fails[^]*First seen at 2026-01-01 00:05 UTC\./u);
  assert.equal(site.attempts.at(-1).id, site.attempts.at(-2).id, 'Every try is the same mail');
  const sent = [];
  for (let step = 0; step < 47; step++) sent.push(...await site.look(60));
  assert.equal(sent.length, 1, 'One mail a day for both');
  // One ends; the other goes on.
  tunnel.active = 'active';
  const [end, ...none] = await site.ends();
  assert.deepEqual([end.subject, none], ['Justup: Over: the tunnel to the site is down (1 more wrong)', []]);
  assert.match(end.text, /tunnel\.service is well again[^]*\n\nStill wrong:\n\nmaintenance fails/u);
});

test('a problem that is away for a moment stays in the daily mail and starts none', async t => {
  const site = await host(t), tunnel = site.units['justup-preview-tunnel.service'];
  site.fresh = true; tunnel.active = 'inactive'; site.health.failing = ['maintenance']; await site.look();
  await site.look(23 * 60 + 30); tunnel.active = 'active'; await site.look();
  const [mail] = await site.look(25);
  assert.match(mail.text, /tunnel\.service is not running\.[^\n]*\nNot seen since 2026-01-01 23:40 UTC, but not long enough to be over\./u);
  assert.equal(mail.subject, 'Justup: Still wrong: expired data is not deleted');
});

test('every problem says what readers notice and what to do, and a mail that gets too long says so', async t => {
  const site = await host(t);
  for (const [name, { title, effect, todo }] of Object.entries(PROBLEMS)) {
    assert.match(title, /^[\x20-\x7e]{1,45}$/u, name); assert.match(effect, /\.$/u, name); assert.match(todo, /\.$/u, name);
  }
  for (const unit of Object.values(site.units)) unit.active = 'failed';
  site.free = { [site.volume]: 1, '/': 1 }; site.unreadable = true; site.signIn = { enabled: false, resumesAt: null };
  site.runnerLog = '{"event":"sign_in_mail_quota_exhausted"}\n{"event":"sign_in_mail_failed"}\n{"event":"sign_in_mail_unused","period":"2026-01-01"}';
  site.log = '{"event":"backup","status":"failed","error":"backup_no_room","roomBeside":1}'; site.events.push({ event: 'person_check_unavailable', reason: 'invalid-input-secret' });
  Object.assign(site.health, { ready: false, failing: Object.keys(CHECKS), journalSetAsideUntil: start + 24 * HOUR });
  site.outsideSeenAt = start; await site.look(); await site.look(65);
  site.silent = true; site.health = null; await site.look();
  const mark = join(site.volume, '.activating');
  await writeFile(mark, ''); await utimes(mark, start / 1000 - 3600, start / 1000 - 3600);
  site.silent = site.unreadable = false; await site.look();
  const { problems } = JSON.parse(await readFile(join(site.volume, 'alert/state.json'), 'utf8'));
  assert.deepEqual(Object.keys(problems).sort(), Object.keys(PROBLEMS).sort(), 'Name the effect and the command of each problem in PROBLEMS');
  site.unreadable = true;
  // What was over in between is told first.
  for (let step = 0; step < 24; step++) await site.look();
  const [mail] = await site.look(25 * 60);
  assert.match(mail.subject, /^Justup: Still wrong: readers cannot use the site \(\d+ more wrong\)$/u);
  assert.ok(mail.text.length < 8000 && mail.text.endsWith(`${FOOT}\n`) || mail.text.endsWith('The rest does not fit into this mail. Send `status`.\n'));
});

test('a problem that only another release knows still ends', async t => {
  const site = await host(t);
  await site.look();
  const path = join(site.volume, 'alert/state.json'), state = JSON.parse(await readFile(path, 'utf8'));
  state.problems.other = { since: start, from: start, told: ['is wrong'], toldAt: start, summary: 'is wrong', log: null };
  await writeFile(path, JSON.stringify(state));
  assert.equal((await site.ends())[0].subject, 'Justup: Over: other');
});

test('a sweep that is overdue without a failure is a problem', async t => {
  const site = await host(t);
  assert.deepEqual(await site.look(179), []);
  assert.equal((await site.look(1))[0].subject, 'Justup: New: the listings are not renewed');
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

test('a failed backup is one problem until a run succeeds, across attempts and a restart of the host', async t => {
  const site = await host(t), backup = site.units['justup-backup.service'];
  site.log = '{"event":"backup","status":"failed","error":"journal_copy_failed"}';
  assert.deepEqual(await site.look(), []);
  Object.assign(backup, { active: 'failed', sub: 'failed', result: 'exit-code', ended: 5 });
  assert.match((await site.look())[0].text, /^justup-backup\.service could not make, check or send a backup \(journal_copy_failed\)\. When the last set that can be restored is deleted is unknown\.[^]*\nLog: \{"event":"backup","status":"failed","error":"journal_copy_failed"\}\n\nSend/u);
  Object.assign(backup, { active: 'activating', sub: 'start', result: 'success', ended: 0 });
  assert.deepEqual(await site.look(), [], 'The next attempt runs');
  Object.assign(backup, { active: 'inactive', sub: 'dead' });
  assert.deepEqual(await site.look(), [], 'The host restarted');
  backup.ended = 9;
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: Over: no backup is made']);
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
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: Over: no backup is made']);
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
  assert.equal(reminded[0].subject, 'Justup: Still wrong: no backup is made');
  assert.match(reminded[0].text, /^Still wrong:\n\njustup-backup\.service works, but .* deleted from the host at 2026-01-06 22:20 UTC\./u);
  done(site.now);
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: Over: no backup is made']);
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
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: Over: the room for backups runs out']);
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
  assert.deepEqual(sent.map(({ subject }) => subject), ['Justup: Still wrong: no backup is made', 'Justup: Still wrong: no backup is made']);
  assert.match(sent[0].text, /could not make.*deleted from the host at 2026-01-06 22:20 UTC\. /u);
  site.log = failed(['reader@example.org'], 'reader@example.org');
  const [mail] = await site.look(5);
  assert.match(mail.text, /\(unknown\)/u); assert.doesNotMatch(mail.text, /example/u);
});

test('a run that was stopped is told as stopped, not with the line of an earlier run', async t => {
  const site = await host(t);
  site.log = '{"event":"backup","status":"failed","error":"journal_upload_failed","lastSetExpiresAt":null}';
  Object.assign(site.units['justup-backup.service'], { active: 'failed', sub: 'failed', result: 'oom-kill', ended: 5 });
  const [mail] = await site.look();
  assert.match(mail.text, /a backup \(the run was stopped: oom-kill\)\. No set on the host can be restored\.[^]*\nLog: the run was stopped: oom-kill\n\nSend/u);
  site.sweep(false); site.units['justup-ingest.service'].result = 'timeout';
  assert.match((await site.look())[0].text, /\nLog: the run was stopped: timeout\n\n/u);
});

test('a service that crashes again and again gives one mail, and one when it stays up', async t => {
  const site = await host(t), api = site.units['justup-preview-api.service'];
  await site.look();
  Object.assign(api, { active: 'activating', sub: 'auto-restart', restarts: 1 });
  site.log = 'TypeError: reader@example.org\n{"event":"startup","status":"failed","error":"Mail reader@example.org"}';
  const [mail] = await site.look();
  assert.match(mail.text, /^justup-preview-api\.service keeps stopping\.[^]*\nLog: \{"event":"startup","status":"failed"\}\n\nSend/u);
  Object.assign(api, { active: 'active', sub: 'running', restarts: 4 });
  assert.deepEqual(await site.look(), [], 'Up at this moment, but restarted since the last look');
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: Over: the API is down']);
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
  assert.match(mail.text, /^site does not answer\./u); assert.match(mail.text, /error 1027 means the daily Workers limit is used up\. It ends at 00:00 UTC, and a rollback does not help\./u); assert.doesNotMatch(mail.text, /ingest/u);
  site.health = health;
  assert.match((await site.ends())[0].text, /^site is well again/u);
});

test('every part that the API checks itself is told by its name, from the health answer as it is read', async t => {
  const words = { deletionJournal: /^deletion journal cannot be written/u, maintenance: /^maintenance fails[^]*maintenance_failed/u, spend: /^model providers are not all in use/u,
    storage: /^database has used three quarters.*storage_reserved/u, sweep: /^last accepted sweep left out many postings/u, futurePart: /^unnamed part futurePart reports a problem/u };
  for (const part of [...Object.keys(CHECKS), 'futurePart']) {
    const site = await host(t), at = new Date(start).toISOString(), well = Object.fromEntries(Object.keys(CHECKS).map(key => [key, { ok: true }])), run = { status: 'succeeded', finishedAt: at, error: null };
    const read = changed => readHealth('https://site.example.test', async () => Response.json({ ready: true, coverage: { verifiedAt: at, current: true, stale: false }, ingest: { lastRun: run, lastSuccess: run }, watchers: { since: at, outside: at, host: at }, ...well, ...changed }));
    site.health = await read({}); assert.deepEqual(await site.look(), []);
    site.health = await read({ [part]: { ok: false } }); const [mail, ...more] = await site.look();
    assert.match(mail.text, words[part]); assert.deepEqual(more, []);
    site.health = null; const [silent] = await site.look(); assert.doesNotMatch(silent.text, words[part]); assert.doesNotMatch(silent.text, /well again/u);
  }
});

test('an outside check that gives no sign for an hour is told, but not because the site was away', async t => {
  const site = await host(t), since = site.now; site.fresh = true; site.outsideSeenAt = since;
  for (let looks = 0; looks < 12; looks++) assert.deepEqual(await site.look(), []);
  await site.look(); const [mail] = await site.look(); assert.match(mail.text, /^the outside check has given no sign for more than an hour[^]*justup-outside-check/u);
  // Each restart of the API forgets the last sighting, which neither ends the silence nor starts it again.
  site.outsideSeenAt = 'never';
  for (const looks of [10, 10, 40]) { site.apiSince = site.now; for (let look = 0; look < looks; look++) assert.deepEqual(await site.look(), []); }
  site.outsideSeenAt = null; assert.match((await site.ends())[0].text, /^the outside check is well again/u);
  const away = await host(t); away.fresh = true; await away.look(); const { health } = away; away.health = null; away.fresh = false; for (let looks = 0; looks < 24; looks++) await away.look();
  away.fresh = true;
  away.health = health; away.outsideSeenAt = start; assert.deepEqual(await away.look(), []); away.outsideSeenAt = null; for (let looks = 0; looks < 15; looks++) assert.deepEqual(await away.look(), []);
});

test('the host names itself only while its mails are accepted, and the same text is another mail on another day', async t => {
  const site = await host(t); await site.look(); assert.equal(site.named, 'host');
  site.broken = true; site.health.ready = false; await assert.rejects(site.look()); assert.equal(site.named, 'host'); await assert.rejects(site.look()); assert.equal(site.named, null);
  site.broken = false; await site.look(); await site.look(); assert.equal(site.named, 'host');
  // A refused mail keeps its text, and its ID within a day.
  const ids = async at => { const other = await host(t); other.now = at; other.broken = true; other.free[other.volume] = 400e6; await assert.rejects(other.look()); await assert.rejects(other.look()); return other.attempts.map(({ id }) => id); };
  const [first, second] = await ids(start + 60 * MINUTE); assert.equal(first, second);
  const late = await ids(start + 24 * HOUR - 10 * MINUTE); assert.notEqual(late[0], late[1]);
});

test('a damaged journal that was set aside is told with the time it is deleted', async t => {
  const site = await host(t);
  site.health.journalSetAsideUntil = start + 24 * HOUR;
  assert.match((await site.look())[0].text, /^damaged deletion journal lies aside\..* is deleted at 2026-01-02 00:00 UTC\./u);
  assert.deepEqual(await site.look(), []);
  site.health.journalSetAsideUntil = null;
  assert.equal((await site.ends())[0].subject, 'Justup: Over: a damaged deletion journal lies aside');
  // What could not be read needs the operator, who is reminded every day.
  Object.assign(site.health, { journalSetAsideUntil: site.now + 72 * HOUR, journalUnreadable: 2 });
  assert.match((await site.look())[0].text, /but not 2 unreadable lines\. [^]*look at them in \/srv\/justup_preview\/journal\/deletion-journal\.jsonl\.\*\.old and delete that file\./u);
  assert.deepEqual(await site.look(), []);
  site.health.changedAt = site.health.acceptedAt = site.now += 24 * HOUR;
  assert.match((await site.look())[0].text, /^Still wrong:\n\ndamaged deletion journal lies aside/u);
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
  assert.match((await site.look())[0].text, /^service manager does not say which services run\./mu); assert.match(site.mails[0].text, /^readiness is missing/mu);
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
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: Over: readers see no listings']);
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
  assert.match(mail.text, /^sign-in codes cannot be requested before 2026-01-02 00:00 UTC\.[^]*\nsign-in mail is limited: 2026-01-01 has no code mails left\./u);
  site.runnerLog = ''; site.signIn = null;
  assert.deepEqual(await site.look(), [], 'Neither an empty log nor a lost answer ends it');
  site.signIn = { enabled: true, resumesAt: null }; site.now = start + 24 * HOUR; site.sweep(true);
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: Over: nobody can sign in']);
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
  assert.equal((await site.look(90))[0].subject, 'Justup: Over: the tunnel to the site is down');
  tunnel.active = 'inactive';
  assert.deepEqual(await site.look(), [], 'The second half of the day\'s mails is kept for other problems');
  site.units['justup-preview-api.service'].active = 'inactive';
  assert.match((await site.look())[0].text, /^justup-preview-api\.service is not running[^]*justup-preview-tunnel\.service is not running/u);
  site.units['justup-preview-runner.service'].active = 'inactive';
  assert.match((await site.look())[0].text, /This is the last mail today: the limit of 4 a day is reached\. The next one comes after 2026-01-02 00:00 UTC\./u);
  site.free['/'] = 1e9;
  assert.deepEqual(await site.look(), []);
  site.now = start + 24 * HOUR;
  const [next, ...more] = await site.look();
  assert.deepEqual(more, []);
  assert.match(next.text, /^No more mails were sent on 2026-01-01, because the daily limit was reached\.\n\nthe root disk is almost full\.[^]*Still wrong:\n[^]*\njustup-preview-tunnel\.service is not running\./u);
  assert.deepEqual(await site.look(), []);
});

test('codes that are back at the second look were not gone', async () => {
  const answers = [false, true, false, false], request = async () => Response.json({ authentication: { codesEnabled: answers.shift(), codesResumeAt: null } }), wait = async () => {};
  assert.equal((await patientSignIn('https://site.example.test', { request, wait })).enabled, true);
  assert.equal((await patientSignIn('https://site.example.test', { request, wait })).enabled, false);
  assert.equal(await patientSignIn('https://site.example.test', { request: async () => Response.json({ authentication: {} }), wait }), null);
});

test('one lost request is not a problem', async () => {
  const ok = { ok: true }, answer = { ready: true, coverage: { stale: false }, ingest: { lastRun: null, lastSuccess: null }, deletionJournal: ok, maintenance: ok, spend: ok, storage: ok, sweep: ok, watchers: { since: '2026-01-01T00:00:00Z', outside: null, host: null } };
  let calls = 0, waits = 0;
  const lose = count => ({ request: async () => { if (++calls <= count) throw new TypeError('lost'); return Response.json(answer); }, wait: async () => { waits++; } });
  assert.equal((await patientHealth('https://site.example.test', lose(1))).ready, true);
  calls = 0;
  assert.equal(await patientHealth('https://site.example.test', lose(2)), null);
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
  assert.deepEqual([mail.subject, more], ['Justup: New: a refund is owed', []]);
  assert.match(mail.text, /^Stripe: A reader paid while the account was being deleted\. Refund .*\n3 since 2026-01-01 00:15 UTC: sub_One, sub_Two, 1 without a readable ID, see the logs of the API and the runner\.\n$/u);
  assert.deepEqual(await site.look(), []);

  // Many at once are one mail; IDs that do not fit follow, and an event without one is only counted.
  site.events.push(...Array.from({ length: 60 }, (_, index) => paid(`sub_${index}x`)), ...Array.from({ length: 40 }, (_, index) => ({ event: 'billing_check_unresolved', accountId: `account-secret-${index % 20}`, reason: 'billing_evidence_invalid' })));
  const [first] = await site.look(), [second] = await site.look();
  assert.match(first.text, /60 since .*: sub_0x, .*sub_49x, 10 more in the next mail\.\n\nStripe: The subscription or the deletion .*\n20 since 2026-01-01 00:\d\d UTC\. See the logs of the API and the runner/u);
  assert.match(second.text, /\n10 since .*: sub_50x, .*sub_59x\.\n$/u);
  assert.ok(site.mails.every(({ text }) => !/account-secret|reader@/u.test(text)));
});

test('a refund is mailed once however often it is written, and a waiting account again when its line comes after most of a day', async t => {
  const site = await host(t), refund = { event: 'payment_during_deletion', accountId: 'account-secret', subscriptionId: 'sub_One' }, waiting = { event: 'account_deletion_overdue', accountId: 'account-secret' }, sent = [];
  site.fresh = true;
  // A cancellation that keeps failing writes the line again every hour, and each restart of the API the other.
  for (let hour = 0; hour < 240; hour++) { site.events.push(refund, waiting); sent.push(...await site.look(60)); }
  assert.equal(sent.length, 12); assert.equal(sent.filter(({ text }) => /sub_One/u.test(text)).length, 1);
  assert.ok(sent.every(({ text }) => /1 since [^\n]*See the log of the API/u.test(text)));
  assert.doesNotMatch(await readFile(join(site.volume, 'alert/state.json'), 'utf8'), /account-secret/u);
  site.events.push({ ...waiting, accountId: 'account-other' });
  assert.equal((await site.look()).length, 1, 'Another account');
  await site.look(9 * 24 * 60); site.events.push(refund);
  assert.equal((await site.look()).length, 1);
});

test('a check of a person that refuses new readers is told with what to do, and a short disturbance is not', async t => {
  const site = await host(t), line = reason => ({ event: 'person_check_unavailable', reason, effect: 'reader@example.org' });
  site.fresh = true;
  // A closed site starts without keys, and a reason that is not known here is not repeated in a mail.
  site.events.push(line('not_configured'), line('something new'), line('no_answer'));
  assert.deepEqual(await site.look(), []);
  // Another disturbance hours later is not the same one.
  await site.look(5 * 60); site.events.push(line('no_answer')); assert.deepEqual(await site.look(), []);
  await site.look(60); site.events.push(line('no_answer'));
  const [mail] = await site.look();
  assert.equal(mail.subject, 'Justup: New: new readers cannot sign in');
  assert.match(mail.text, /^check of a person at sign-in fails: Cloudflare gives no usable answer\. New readers get no sign-in code\. Browsers that signed in before still can\.\nWhat to do: Look at https:\/\/www\.cloudflarestatus\.com/u);
  // A key that is not accepted does not pass by itself.
  site.events.push(line('invalid-input-secret'));
  const [key] = await site.look();
  assert.match(key.text, /does not accept the secret key/u); assert.match(key.text, /Take TURNSTILE_SECRET_KEY from the Turnstile page [^\n]*deploy the site again\./u);
  assert.ok(site.mails.every(({ text }) => !/reader@/u.test(text)));
  assert.match((await site.look(26 * 60)).concat(await site.look(95)).map(({ subject }) => subject).join(), /Over: new readers cannot sign in/u);
});

test('keys of the check that are missing while sign-in is open are told until they are there', async t => {
  const site = await host(t); site.fresh = true; site.health.personCheckFault = 'not_configured';
  assert.match((await site.look())[0].text, /^check of a person at sign-in fails: the site has no keys for it\.[^]*Take TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY from .* set them as deploy\/frontend\/README\.md says/u);
  site.health.personCheckFault = null;
  assert.equal((await site.ends())[0].subject, 'Justup: Over: new readers cannot sign in');
});

test('a sweep that left out many postings is told once while its numbers change, and its end', async t => {
  const site = await host(t); site.fresh = true;
  assert.deepEqual(await site.look(), [], 'An API that does not say it has no problem');
  Object.assign(site.health, { failing: ['sweep'], lastSuccess: { failed: 30, found: 1000 } });
  const [mail] = await site.look();
  assert.equal(mail.subject, 'Justup: New: many postings are left out');
  assert.match(mail.text, /^last accepted sweep left out many postings as unusable\. These were 30 of 1000\. The site works/u);
  for (let failed = 31; failed < 50; failed++) { site.health.lastSuccess = { failed, found: 1000 }; assert.deepEqual(await site.look(60), []); }
  site.health.failing = [];
  assert.deepEqual((await site.ends()).map(({ subject }) => subject), ['Justup: Over: many postings are left out']);
  site.health.failing = ['storage'];
  assert.match((await site.look())[0].text, /^database has used three quarters of its allowed size; .*storage_reserved\. Readers notice nothing yet\./u);
});

test('every subject counts all that is wrong, and what a mail does not describe is named', async t => {
  const site = await host(t); site.fresh = true;
  site.health.failing = ['maintenance']; await site.look();
  site.units['justup-preview-tunnel.service'].active = 'inactive';
  const [mail] = await site.look();
  assert.equal(mail.subject, 'Justup: New: the tunnel to the site is down (1 more wrong)');
  assert.match(mail.text, /\n\nAlso still wrong: expired data is not deleted\. Send `status`/u);
  site.units['justup-preview-tunnel.service'].active = 'active';
  const [end] = await site.ends();
  assert.equal(end.subject, 'Justup: Over: the tunnel to the site is down (1 more wrong)'); assert.match(end.text, /Also still wrong: expired data is not deleted/u);
  site.events.push({ event: 'payment_during_deletion', subscriptionId: 'sub_One' });
  assert.equal((await site.look())[0].subject, 'Justup: New: a refund is owed (1 more wrong)');
});

test('a clock that was ahead delays neither the daily mail nor the end of a problem', async t => {
  const site = await host(t); site.fresh = true;
  site.runnerLog = '{"event":"sign_in_mail_limit_near","period":"2026-03"}\n{"event":"sign_in_mail_unused","period":"2026-03-01"}';
  site.health.failing = ['maintenance']; site.now += 60 * 24 * HOUR; assert.equal((await site.look()).length, 1);
  site.runnerLog = ''; site.now -= 60 * 24 * HOUR; await site.look();
  const state = JSON.parse(await readFile(join(site.volume, 'alert/state.json'), 'utf8'));
  assert.ok(state.problems.maintenance.toldAt <= site.now && state.codeMail.unusedUntil <= site.now + 48 * HOUR && state.codeMail.limits['2026-03'].until <= site.now + 31 * 24 * HOUR);
  assert.match((await site.look(24 * 60)).map(({ subject }) => subject).join(), /Still wrong/u);
  site.health.failing = [];
  assert.match((await site.ends()).map(({ subject }) => subject).join(), /Over/u);
});

test('unused codes are told until the end of the day after theirs', async t => {
  const site = await host(t); site.fresh = true;
  site.runnerLog = '{"event":"sign_in_mail_unused","period":"2026-01-01"}';
  assert.equal((await site.look())[0].subject, 'Justup: New: many sign-in codes are not used');
  site.runnerLog = ''; const over = [];
  while (!over.length) over.push(...(await site.look(30)).filter(({ subject }) => /Over/u.test(subject)));
  assert.equal(new Date(site.now).toISOString().slice(0, 10), '2026-01-03'); assert.match(over[0].text, /well again since 2026-01-03 00:/u);
});

test('an account that recovers and fails again is told again, at once for another reason', async t => {
  const site = await host(t), failed = reason => ({ event: 'billing_check_unresolved', accountId: 'account-secret', reason }), monday = failed('stripe_unavailable');
  site.fresh = true;
  site.events.push(monday); assert.equal((await site.look()).length, 1);
  site.events.push(monday); assert.deepEqual(await site.look(60), [], 'A restart writes it again');
  site.events.push(failed('billing_evidence_invalid')); assert.equal((await site.look()).length, 1);
  site.events.push(monday); assert.equal((await site.look(2 * 24 * 60)).length, 1);
  // While no mail goes out, an account counts once, whatever its lines say.
  site.broken = true; site.events.push(failed('one')); await assert.rejects(site.look(24 * 60)); site.events.push(failed('two'), { ...failed('one'), accountId: 'account-other' }); await assert.rejects(site.look(24 * 60));
  site.events.push(failed('one')); site.broken = false; assert.match((await site.look())[0].text, /\n2 since [^\n]*See the logs/u);
  assert.ok(site.mails.every(({ text }) => !/account-secret/u.test(text)));
});

test('a second fault of the same kind is told, with its name', async t => {
  const site = await host(t), failed = service => ({ event: 'maintenance_failed', service, error: 'reader@example.org' }), halted = (provider, reason) => ({ event: 'provider_halted', provider, reason, since: 1 });
  site.fresh = true; site.health.failing = ['maintenance', 'spend'];
  site.events.push(failed('searches'), halted('gemini', 'provider_auth'), halted('reader@example.org', 'x'));
  const [first] = await site.look();
  assert.match(first.text, /are not all in use: gemini provider_auth is off until an operator clears it\./u); assert.match(first.text, /maintenance fails for searches, so/u); assert.doesNotMatch(first.text, /reader@/u);
  site.events.push(failed('searches'), halted('gemini', 'provider_auth'));
  assert.deepEqual(await site.look(), [], 'Written again after a restart');
  site.events.push(failed('account_deletions'));
  assert.match((await site.look())[0].text, /^maintenance fails for account_deletions, searches, so/u);
  site.events.push(halted('typesafe', 'usage_overrun'));
  assert.match((await site.look())[0].text, /gemini provider_auth, typesafe usage_overrun is off/u);
  site.health.failing = []; await site.ends();
  site.health.failing = ['maintenance']; site.events.push(failed('visitor'));
  assert.match((await site.look())[0].text, /^maintenance fails for visitor, so/u);
});

test('a host whose timer runs but that never started an ingest is told, and a first run is waited for', async t => {
  const site = await host(t), ingest = site.units['justup-ingest.service'], timer = site.units['justup-ingest.timer'];
  Object.assign(site.health, { changedAt: null, acceptedAt: null, lastRun: null, outdated: true, paused: true });
  timer.active = 'inactive'; await site.look();
  for (let step = 0; step < 5; step++) assert.deepEqual(await site.look(60), [], 'The timer is a problem of its own');
  timer.active = 'active'; ingest.active = 'activating'; await site.look(60);
  ingest.active = 'inactive'; assert.deepEqual(await site.look(), []);
  assert.deepEqual((await site.look(UNSTARTED_MS / MINUTE - 5)).map(({ subject }) => subject), ['Justup: Over: imports are switched off']);
  assert.match((await site.look()).map(({ text }) => text).join(), /justup-ingest\.service has no accepted sweep: .*did not start/u);
  site.now += MINUTE; site.sweep(true); Object.assign(site.health, { outdated: false, paused: false });
  assert.match((await site.ends())[0].subject, /^Justup: Over: readers see no listings/u);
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
  assert.equal(mail.subject, 'Justup: New: the database log is not emptied');
  assert.match(mail.text, /^The API could not empty the log .* find it as the host guide describes .*\n1 since [^:]*:\d\d UTC: busy\.\n$/u);
  site.events.push({ event: 'database_log_cut' });
  const [ended] = await site.look();
  assert.equal(ended.subject, 'Justup: New: the database log is emptied again');
  assert.match(ended.text, /^The API has emptied the log of the database again\./u);
  site.events.push({ event: 'database_log_not_cut', since: '2026-01-02T00:00:00.000Z', reason: 'busy' });
  assert.equal((await site.look(24 * 60))[0].subject, 'Justup: New: the database log is not emptied');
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
  for (const [, event] of (await readFile(new URL('opening-mail.mjs', server), 'utf8')).matchAll(/\bevent:\s*'(opening_mail_[a-z_]+)/gu)) written.add(event);
  for (const [, event] of (await readFile(new URL('account-notices.mjs', server), 'utf8')).matchAll(/\bevent:\s*'(account_notice_[a-z_]+)/gu)) written.add(event);
  assert.ok(['billing_check_unresolved', 'database_log_not_cut', 'opening_mail_held', 'account_notice_overdue'].every(event => written.has(event)));
  assert.deepEqual([...written].filter(event => !Object.hasOwn(OPERATOR_EVENTS, event)), [], 'Add it to OPERATOR_EVENTS, or nobody reads it');
  for (const [name, { title, id, form, where }] of Object.entries(OPERATOR_EVENTS)) {
    assert.match(title, /^[\x20-\x7e]{1,45}$/u, name);
    assert.ok(id && form instanceof RegExp || typeof where === 'string' && where.length > 0, `${name} needs id with form, or where`);
  }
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
    await check({ volume: site.volume, now: site.now += 5 * MINUTE, maxDaily: 50, free: () => 20e9, signIn: async () => site.signIn, health: async () => ({ watchers: { since: 0, outside: site.now, host: site.now }, ...site.health }), send: async mail => mails.push(mail),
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

test('a refund comes first among the Stripe events, and another currency last', async t => {
  const site = await host(t); site.fresh = true;
  site.events.push({ event: 'payment_in_local_currency', subscriptionId: 'sub_Euro' }, { event: 'account_deletion_overdue', accountId: 'account-secret' }, { event: 'payment_during_deletion', subscriptionId: 'sub_Refund' });
  const [mail] = await site.look();
  assert.equal(mail.subject, 'Justup: New: a refund is owed (2 more wrong)');
  assert.match(mail.text, /sub_Refund[^]*confirmed the deletion[^]*sub_Euro/u);
});

test('a site that was never open is told as closed once, and every other fault as always', async t => {
  const site = await host(t); site.fresh = true;
  site.signIn = { enabled: false, closed: true, resumesAt: null };
  const [mail] = await site.look();
  assert.equal(mail.subject, 'Justup: New: sign-in and search are closed'); assert.match(mail.text, /is expected and is not mailed again/u);
  for (let hour = 0; hour < 72; hour++) assert.deepEqual(await site.look(60), []);
  site.health.failing = ['maintenance']; assert.equal((await site.look())[0].subject, 'Justup: New: expired data is not deleted');
  const [daily] = await site.look(24 * 60); assert.equal(daily.subject, 'Justup: Still wrong: expired data is not deleted'); assert.doesNotMatch(daily.text, /closed/u);
  site.health.failing = []; assert.equal((await site.ends())[0].subject, 'Justup: Over: expired data is not deleted');
  // Open, but without codes: that is a fault, and is repeated.
  site.signIn = { enabled: false, closed: false, resumesAt: null };
  assert.equal((await site.look())[0].subject, 'Justup: New: nobody can sign in'); assert.equal((await site.look(24 * 60))[0].subject, 'Justup: Still wrong: nobody can sign in');
});

const OPEN = { enabled: true, closed: false, resumesAt: null }, SHUT = { enabled: false, closed: true, resumesAt: null }, NO_CODES = { enabled: false, closed: false, resumesAt: null };
const again = ['Justup: New: sign-in and search are closed again', ...Array(4).fill('Justup: Still wrong: sign-in and search are closed again')];
// The subjects of the mails of so many hours, with a look every five minutes.
const hours = async (site, count) => { const subjects = []; for (let look = 0; look < count * 12; look++) subjects.push(...(await site.look()).map(({ subject }) => subject)); return subjects; };
const mark = site => writeFile(join(site.volume, '.was-open'), '');

test('a site that was open and is closed again is told every day, ranked where the sign-in codes stand', async t => {
  const site = await host(t); site.fresh = true; await mark(site);
  site.signIn = OPEN; assert.deepEqual(await hours(site, 24), []);
  site.signIn = SHUT; assert.deepEqual(await hours(site, 5 * 24), again);
  assert.match(site.mails[0].text, /^sign-in codes cannot be requested, because sign-in and search are closed again\. Listings stay visible, but nobody can sign in or search\.\nWhat to do: Unless you closed it, or new notices wait for approval, send `status`, then `open <build-id>`\.\n/u);
  site.health.failing = ['maintenance']; assert.equal((await site.look())[0].subject, 'Justup: New: expired data is not deleted (1 more wrong)');
  assert.equal((await hours(site, 24))[0], 'Justup: Still wrong: sign-in and search are closed again (1 more wrong)');
});

test('a site that is closed again an hour after its first opening is told as a new problem', async t => {
  const site = await host(t); site.fresh = true;
  site.signIn = SHUT; assert.deepEqual(await hours(site, 48), ['Justup: New: sign-in and search are closed']);
  await mark(site); site.signIn = OPEN; assert.deepEqual(await hours(site, 1), []);
  const closedAt = site.now; site.signIn = SHUT; assert.deepEqual(await hours(site, 5 * 24), again);
  assert.ok(site.mails[1].text.includes(`First seen at ${new Date(closedAt + 5 * MINUTE).toISOString().slice(0, 16).replace('T', ' ')} UTC.`));
  // Each further opening counts too, and one that lasts is told as the end.
  site.signIn = OPEN; assert.deepEqual(await hours(site, 1), []); site.signIn = SHUT; assert.deepEqual(await hours(site, 1), again.slice(0, 1));
  site.signIn = OPEN; assert.deepEqual(await hours(site, 3), ['Justup: Over: sign-in and search are closed again']);
});

test('a site that opens without codes and is closed again is told each time', async t => {
  const site = await host(t); site.fresh = true;
  site.signIn = SHUT; assert.deepEqual(await hours(site, 1), ['Justup: New: sign-in and search are closed']);
  await mark(site); site.signIn = NO_CODES; assert.deepEqual(await hours(site, 1), ['Justup: New: nobody can sign in']);
  site.signIn = SHUT; assert.deepEqual(await hours(site, 1), again.slice(0, 1));
  site.signIn = NO_CODES; await hours(site, 1); site.signIn = SHUT; assert.deepEqual(await hours(site, 1), again.slice(0, 1));
  // An answer that does not come says nothing about an opening.
  site.signIn = null; assert.deepEqual(await hours(site, 1), []); site.signIn = SHUT; assert.deepEqual(await hours(site, 1), []);
});

test('a Stripe event that an earlier release noted without accounts is counted on', async t => {
  const site = await host(t), path = join(site.volume, 'alert/state.json'); await site.look();
  const state = JSON.parse(await readFile(path, 'utf8'));
  state.events.waiting = { account_deletion_overdue: { count: 2, since: start, ids: [] } }; await writeFile(path, JSON.stringify(state));
  site.events.push({ event: 'account_deletion_overdue', accountId: 'account-1' });
  const [mail] = await site.look(); assert.match(mail.text, /\n3 since 2026-01-01 00:00 UTC\./u);
});

test('a mark of the first opening that cannot be read counts as there', async t => {
  const site = await host(t); await symlink('.was-open', join(site.volume, '.was-open'));
  site.signIn = SHUT; assert.equal((await site.look())[0].subject, again[0]);
});

test('the end of a closed site is told, and a closed site needs no second request', async t => {
  const site = await host(t); site.fresh = true;
  site.signIn = { enabled: false, closed: true, resumesAt: null }; await site.look();
  site.signIn = { enabled: true, closed: false, resumesAt: null }; assert.equal((await site.ends())[0].subject, 'Justup: Over: sign-in and search are closed');
  let asked = 0; const answer = reason => async () => { asked++; return Response.json({ authentication: { codesEnabled: false, codesResumeAt: null, reason } }); };
  assert.deepEqual(await patientSignIn('https://site.example.test', { request: answer('policy_unavailable'), wait: async () => {} }), { enabled: false, closed: true, resumesAt: null }); assert.equal(asked, 1);
  assert.equal((await patientSignIn('https://site.example.test', { request: answer('dependency_unavailable'), wait: async () => {} })).closed, false); assert.equal(asked, 3);
});

test('a time still to come hides neither a cut-off activation nor that no backup is made', async t => {
  const site = await host(t); site.fresh = true;
  const mark = join(site.volume, '.activating'), at = time => utimes(mark, new Date(time), new Date(time)); await writeFile(mark, '');
  await at(site.now); assert.deepEqual(await site.look(), []);
  await at(site.now + 24 * HOUR); assert.equal((await site.look())[0].subject, 'Justup: New: a deployment was cut off');
  await rm(mark); await site.ends();
  const backup = finishedAt => { site.log = JSON.stringify({ event: 'backup', status: 'succeeded', finishedAt: new Date(finishedAt).toISOString() }); };
  backup(site.now + 24 * HOUR); const [mail] = await site.look();
  assert.equal(mail.subject, 'Justup: New: no backup is made'); assert.match(mail.text, /names a time still to come/u);
  site.units['justup-backup.service'].ended = 5; backup(site.now); assert.equal((await site.ends())[0].subject, 'Justup: Over: no backup is made');
});

test('cards-only failures and disputes without a known charge are mailed without missing fields', async t => {
  const site = await host(t); site.fresh = true;
  site.events.push({ event: 'cards_only_failed', accountId: 'account-secret', subscriptionId: 'sub_Owner' }, { event: 'cards_only_failed', accountId: 'account-secret', subscriptionId: 'sub_Owner' }, { event: 'cards_only_failed', accountId: 'account-other', subscriptionId: 'reader@example.org' });
  const [cardsMail, ...extraCards] = await site.look();
  assert.deepEqual([cardsMail.subject, extraCards], ['Justup: New: a subscription is not limited to cards', []]);
  assert.match(cardsMail.text, /^Stripe: It refused three times to let only cards pay these subscriptions\.[^\n]*\n2 since 2026-01-01 00:05 UTC: sub_Owner, 1 without a readable ID, see the logs of the API and the runner\.\n$/u);
  assert.doesNotMatch(cardsMail.text, /undefined|account-secret|reader@/u);
  site.events.push({ event: 'cards_only_failed', accountId: 'account-secret', subscriptionId: 'sub_Owner' });
  assert.deepEqual(await site.look(), []);

  site.events.push({ event: 'dispute_without_charge', type: 'charge.dispute.created' }, { event: 'dispute_without_charge', type: 'charge.dispute.updated' });
  const [disputeMail, ...extraDispute] = await site.look();
  assert.deepEqual([disputeMail.subject, extraDispute], ['Justup: New: Stripe sent a dispute without a known charge', []]);
  assert.match(disputeMail.text, /^Stripe: It sent a dispute that names no known charge\.[^\n]*\n2 since 2026-01-01 00:15 UTC\. See the log of the API, which names the event type\.\n$/u);
  assert.doesNotMatch(disputeMail.text, /undefined/u);
});

test('opening-mail operator events are mailed without exposing account IDs', async t => {
  const site = await host(t); site.fresh = true;
  site.events.push(
    { event: 'opening_mail_held', settled: 1, open: 5 },
    { event: 'opening_mail_refused', refused: 3 },
    { event: 'opening_mail_late', state: 'sending', settled: 1, open: 5, room: 2 },
    { event: 'opening_mail_incomplete', settled: 1, open: 4 },
    { event: 'opening_mail_unconfirmed', accountId: 'account-secret-1' },
    { event: 'opening_mail_unconfirmed', accountId: 'account-secret-2' },
  );
  const [mail, ...more] = await site.look();
  assert.deepEqual(more, []);
  assert.equal(mail.subject, 'Justup: New: the mail about the opening of Plus waits (4 more wrong)');
  assert.match(mail.text, /Continue the mail about the opening" in server\/README\.md\.\n1 since [^\n]*\. See the log of the runner\./u);
  assert.match(mail.text, /Three mails in a row were refused\.[^\n]*\n1 since [^\n]*\. See the log of the runner\./u);
  assert.match(mail.text, /within seven days after the opening\.[^\n]*\n1 since [^\n]*\. See the log of the runner\./u);
  assert.match(mail.text, /The seven days are over[^\n]*\n1 since [^\n]*\. See the log of the runner\./u);
  assert.match(mail.text, /Resend confirmed no try for these accounts[^\n]*\n2 since [^\n]*\. See the log of the runner, which names the accounts\./u);
  assert.doesNotMatch(mail.text, /undefined|account-secret/u);
});
