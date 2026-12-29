// The mail about the opening of Plus: who gets it, that nobody gets it twice, and when it waits or stops. Real SQLite and
// the runner's mail loop with a stand-in for Resend; fixed clock; nothing is sent.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createResendClient } from './account-provider-clients.mjs';
import { createAuth } from './auth.mjs';
import { databaseFile } from './fixtures/database-file.mjs';
import { createOpeningMailer, openingMail, openingMailCommand } from './opening-mail.mjs';
import { settlePlusSale, statePlusOpening } from './plus-sales.mjs';
import { createSignInCodes, createSignInMailer } from './sign-in-codes.mjs';
import { FREE_WEEK_CONFIG, instantClock, SIGN_IN_CONFIG } from './sign-in-test-helper.mjs';
import { openStore } from './store.mjs';
import { FACTS } from '../web/policies/content.ts';

const HOUR = 3_600_000, DAY = 24 * HOUR, OPENED_AT = '2027-01-15T08:00:00Z', OPENING = Date.parse(OPENED_AT);
const failing = (code, extra) => { throw Object.assign(new Error('synthetic'), { code, ...extra }); };

// Resend as documented: a repeated key within 24 hours is answered without another mail.
function resend(clock) {
  const inbox = [], keys = new Map(), state = { requests: 0, answer: null };
  return { inbox, state, client: {
    async sendCode(mail) { inbox.push({ code: true, email: mail.email }); return { sent: true }; },
    async sendNotice(mail) {
      state.requests++;
      const answer = state.answer?.(mail); if (answer === 'before') failing('provider_unavailable');
      const known = keys.get(mail.mailId);
      if (known && clock() - known.at < DAY) assert.deepEqual(mail, known.mail, 'a repeat has the same content');
      else { keys.set(mail.mailId, { at: clock(), mail }); inbox.push(mail); }
      if (answer === 'after') failing('provider_unavailable');
      return { sent: true };
    } } };
}
function setup(t, { maxDaily = 1010, maxMonthly = 31_310, path } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'justup-opening-mail-')), dbPath = path ?? databaseFile(join(directory, 'state.sqlite')), store = openStore(dbPath), { db } = store;
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  let at = OPENING - 10 * DAY; const now = () => at, provider = resend(now), events = [];
  const auth = createAuth({ db, now, config: { freeWeekKey: FREE_WEEK_CONFIG.freeWeekKey }, recordDeletion: () => {} });
  const stripeBilling = { enabled: true };
  const sale = (plusOnSale, when = at) => settlePlusSale({ db, now: () => when, config: { stripeBilling, plusOnSale, plusOpenedAt: OPENED_AT } });
  const mailer = () => createSignInMailer({ db, now, client: provider.client, ...instantClock(), config: { codeKey: SIGN_IN_CONFIG.signInCodeKey, maxDaily, maxMonthly, alertReserveDaily: 10, alertReserveMonthly: 310 } });
  let codes, opening; const start = () => { codes = mailer(); opening = createOpeningMailer({ db, mailer: codes, now, logger: event => events.push(event) }); };
  const f = { db, dbPath, directory, auth, sale, events, provider, start, now, set: value => { at = value; }, advance: ms => { at += ms; },
    join: name => auth.signIn({ email: `${name}@example.test` }), get codes() { return codes; },
    next: () => opening.sendNext(),
    // Runs the loop as the runner does, every five seconds, for a time.
    async run(ms = 5 * 60_000) { for (const end = at + ms; at < end; at += 5000) await opening.sendNext(); },
    got: () => provider.inbox.filter(mail => !mail.code).map(mail => mail.email.split('@')[0]),
    subscribe(account, status, paidThroughAt = null) { db.prepare('INSERT INTO access_subscriptions VALUES(?,?,1,?,?,?,0)').run(`hash-${account.id}`, account.id, status, 'weekly', paidThroughAt); } };
  return f;
}
// Accounts from before the opening, Plus on sale, and the opening reached.
async function opened(t, names, options) {
  const f = setup(t, options), people = {}; for (const name of names) { people[name] = f.join(name); f.advance(1000); }
  f.set(OPENING - 2 * HOUR); f.sale(true); f.start(); return Object.assign(f, { people });
}

test('everybody from before the opening gets one mail from the opening on, and nobody else', async t => {
  const f = await opened(t, ['first', 'second']);
  await f.run(HOUR); assert.deepEqual(f.got(), [], 'nothing before the opening');
  f.set(OPENING); f.advance(1000); f.join('later'); await f.run();
  assert.deepEqual(f.got(), ['first', 'second']);
  const [mail] = f.provider.inbox; assert.equal(mail.subject, 'Your access to Justup changes on 22 January 2027'); assert.match(mail.text, /now lasts until 22 January 2027/);
  f.start(); await f.run(DAY); assert.equal(f.got().length, 2, 'a restarted runner sends nothing again');
  assert.deepEqual(f.events.at(-1), { event: 'opening_mail', state: 'sending', settled: 2, open: 0, unanswered: 0, refused: 0 });
});

test('who has bought, owes a payment or is deleted gets none; one mail leaves at a time', async t => {
  const f = await opened(t, ['paid', 'due', 'checked', 'ended', 'deleted', 'closing', 'free']), { people } = f;
  f.subscribe(people.paid.account, 'active', OPENING + 30 * DAY); f.subscribe(people.due.account, 'past_due'); f.subscribe(people.checked.account, 'unknown'); f.subscribe(people.ended.account, 'ended');
  f.db.exec('CREATE TABLE justup_billing_accounts(account_id TEXT PRIMARY KEY,closing_revision INTEGER NOT NULL)');
  f.db.prepare('INSERT INTO justup_billing_accounts VALUES(?,1)').run(people.closing.account.id);
  await f.auth.deleteAccount(people.deleted.token);
  f.set(OPENING); await f.next(); assert.deepEqual(f.got(), ['ended']);
  await f.run(DAY); assert.deepEqual(f.got(), ['ended', 'free']);
  // Its mark goes with the account.
  await f.auth.deleteAccount(f.join('free').token); assert.equal(f.db.prepare('SELECT count(*) n FROM justup_account_mails').get().n, 1);
});

test('a lost answer or a runner that stops while sending leads to a repeat, never to a second mail', async t => {
  const f = await opened(t, ['lost', 'other']); f.set(OPENING);
  f.provider.state.answer = mail => mail.email.startsWith('lost') ? 'after' : null;
  await f.run(HOUR); assert.deepEqual(f.got(), ['lost', 'other']); assert.ok(f.provider.state.requests > 3);
  // The same text goes out again although the reader has chosen another language since.
  f.db.exec('CREATE TABLE IF NOT EXISTS justup_preferences(owner_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,interface_locale TEXT) STRICT');
  f.db.prepare("INSERT INTO justup_preferences VALUES(?,1,'de')").run(f.people.lost.account.id);
  f.start(); await f.run(2 * DAY); assert.deepEqual(f.got(), ['lost', 'other'], 'not after Resend has forgotten the key either');
  assert.deepEqual(f.events.filter(({ event }) => event === 'opening_mail_unconfirmed'), [{ event: 'opening_mail_unconfirmed', accountId: f.people.lost.account.id }]);
  assert.equal(JSON.stringify(f.events).includes('example.test'), false);
});

test('an outage delays the mails and loses none', async t => {
  const names = Array.from({ length: 30 }, (_, i) => `reader-${i}`), f = await opened(t, names); f.set(OPENING);
  f.provider.state.answer = () => 'before'; await f.run(3 * HOUR); assert.deepEqual(f.got(), []);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_account_mails').get().n, 20, 'no more are begun while so many wait');
  f.provider.state.answer = null; await f.run(HOUR); assert.deepEqual(f.got().sort(), names.sort());
});

test('it stops when the sale closes and goes on when it opens again; free access keeps its end', async t => {
  const f = await opened(t, ['first', 'second']); f.set(OPENING); await f.next(); f.sale(false);
  await f.run(HOUR); assert.deepEqual(f.got(), ['first']);
  assert.deepEqual(f.events.at(-1), { event: 'opening_mail', state: 'sale_closed', settled: 1, open: 1, unanswered: 0, refused: 0 });
  assert.equal(f.auth.accessForAccount(f.people.second.account.id).until, '2027-01-22T08:00:00.000Z');
  f.sale(true); await f.run(); assert.deepEqual(f.got(), ['first', 'second']);
});

const told = (f, name) => f.events.filter(({ event }) => event === name);
test('nothing is sent once free access has ended; the operator is warned before and told how many are left', async t => {
  const f = await opened(t, ['late', 'paid']); f.subscribe(f.people.paid.account, 'active', OPENING + 30 * DAY); f.set(OPENING); f.sale(false); await f.run(HOUR);
  f.set(OPENING + 5 * DAY - 2 * HOUR); await f.run(HOUR); assert.deepEqual(told(f, 'opening_mail_late'), []);
  f.set(OPENING + 5 * DAY); await f.run(2 * HOUR); assert.deepEqual(told(f, 'opening_mail_late').map(({ state, open }) => [state, open]), [['sale_closed', 1]]);
  f.set(OPENING + 7 * DAY); f.sale(true); await f.run(HOUR); assert.deepEqual(f.got(), []);
  assert.deepEqual(told(f, 'opening_mail_incomplete'), [{ event: 'opening_mail_incomplete', settled: 0, open: 1 }]);
});

test('the operator hears at once when the mails do not fit into the days left', async t => {
  // One mail a day of two code mails: at most eight on the eight days that the week touches.
  const f = await opened(t, Array.from({ length: 9 }, (_, i) => `reader-${i}`), { maxDaily: 12, maxMonthly: 3000 }); f.set(OPENING); await f.next();
  assert.deepEqual(told(f, 'opening_mail_late'), [{ event: 'opening_mail_late', state: 'sending', settled: 0, open: 9, room: 8 }]);
});

test('mails that Resend refuses are no tries and no mails, pause the rest and hold up nobody', async t => {
  const f = await opened(t, ['refused', 'other-1', 'other-2', 'other-3']), send = f.provider.client.sendNotice, used = () => f.db.prepare('SELECT max(sends) n FROM justup_sign_in_mail_usage').get()?.n ?? 0; f.set(OPENING);
  let wrongKey = true, asked = 0; f.provider.client.sendNotice = async mail => { asked++; if (wrongKey || mail.email.startsWith('refused')) failing('provider_unavailable', { refused: true }); return send(mail); };
  await f.run(9 * 60_000); assert.equal(asked, 3); await f.run(30 * HOUR); assert.deepEqual(f.got(), []); assert.equal(used(), 0); assert.ok(asked < 600);
  assert.equal(f.db.prepare('SELECT count(*) n FROM justup_account_mails').get().n, 0); assert.equal(told(f, 'opening_mail_refused').length, 2);
  wrongKey = false; await f.run(HOUR); assert.deepEqual(f.got().sort(), ['other-1', 'other-2', 'other-3']); assert.equal(used(), 3);
  assert.deepEqual(told(f, 'opening_mail_unconfirmed'), []); f.set(OPENING + 7 * DAY); await f.next(); assert.equal(told(f, 'opening_mail_incomplete')[0].open, 1);
});

test('codes go first and keep three tenths of the day; the rest follows the next day', async t => {
  // 20 code mails a day, so 14 of these.
  const names = Array.from({ length: 20 }, (_, i) => `reader-${String(i).padStart(2, '0')}`), f = await opened(t, names, { maxDaily: 30, maxMonthly: 3000 }); f.set(OPENING);
  const limit = Object.assign(() => 1, { check() {} }), codes = createSignInCodes({ db: f.db, now: f.now, config: SIGN_IN_CONFIG, mailReady: () => true });
  codes.request({ purpose: 'sign_in', email: 'visitor@example.test', locale: 'en', network: 'n', limit });
  assert.equal(await f.next(), false, 'a code is waiting'); await f.codes.sendPending(); assert.equal(f.provider.inbox[0].code, true);
  await f.run(HOUR); assert.equal(f.got().length, 13); assert.equal(codes.available({ known: false }), true);
  await f.run(DAY); assert.deepEqual(f.got(), names);
});

test('a quota used up at Resend ends the day, and the refused mail goes out on the next', async t => {
  const f = await opened(t, ['first', 'second']); f.set(OPENING);
  f.provider.client.sendNotice = (send => async mail => f.now() < OPENING + 6 * HOUR ? (f.provider.state.requests++, failing('provider_quota', { period: 'day' })) : send(mail))(f.provider.client.sendNotice);
  await f.run(6 * HOUR); assert.equal(f.provider.state.requests, 1); assert.equal(f.db.prepare('SELECT count(*) n FROM justup_account_mails').get().n, 0);
  await f.run(DAY); assert.deepEqual(f.got(), ['first', 'second']);
});

test('after a restore the mail waits until the operator names who already has it', async t => {
  const f = await opened(t, ['before', 'after', 'open']); f.set(OPENING); await f.next();
  const backup = join(f.directory, 'backup.sqlite'); f.db.prepare('VACUUM INTO ?').run(backup); await f.next(); assert.deepEqual(f.got(), ['before', 'after']);
  const r = setup(t, { path: backup }); r.set(OPENING + DAY); statePlusOpening({ db: r.db, plusOpenedAt: OPENED_AT, now: r.now }); r.sale(true); r.start();
  await r.run(HOUR); assert.deepEqual(r.got(), []); assert.deepEqual(told(r, 'opening_mail_held'), [{ event: 'opening_mail_held', settled: 1, open: 2 }]);
  const list = join(f.directory, 'sent.txt'), command = (...args) => openingMailCommand({ args, env: { JUSTUP_DB_PATH: backup }, now: r.now });
  writeFileSync(list, 'before@example.test\nnot an address\n'); assert.throws(() => command('--sent-to', list), /^Error: Line 2 is not one email address\.$/);
  writeFileSync(list, '\n'); assert.throws(() => command('--sent-to', list), /names no address/); assert.ok(existsSync(list), 'a file that was not used stays');
  await r.run(); assert.deepEqual(r.got(), [], 'a command that failed releases nothing');
  writeFileSync(list, 'gone@example.test\nstranger@example.test\n'); assert.throws(() => command('--sent-to', list), /probably the wrong list/); assert.ok(existsSync(list));
  const marks = () => r.db.prepare('SELECT count(sent_at) n FROM justup_account_mails').get().n, write = text => writeFileSync(list, text), waits = async () => { await r.run(); assert.deepEqual(r.got(), []); assert.equal(marks(), 1); };
  assert.deepEqual(command('--sent-to-nobody'), { openingMail: 'held', told: 0, unknown: 0, wouldGetIt: 2 });
  // The wrong export, with addresses of readers, changes nothing; the right one follows.
  write('open@example.test\nafter@example.test\n'); assert.deepEqual(command('--sent-to', list), { openingMail: 'held', told: 2, unknown: 0, wouldGetIt: 0, addressFile: 'kept' }); await waits();
  write('Before@example.test\nafter@example.test\ngone@example.test\n'); assert.deepEqual(command('--sent-to', list), { openingMail: 'held', told: 2, unknown: 1, wouldGetIt: 1, addressFile: 'kept' }); await waits();
  assert.throws(() => command('--sent-to', list, '--release', '2'), /^Error: 1 readers would get the mail, not 2\. Nothing was changed\.$/); assert.ok(existsSync(list)); await waits();
  for (const args of [['--release', '1'], ['--sent-to', list, '--release'], ['--sent-to', list, '--release', 'x'], ['--sent-to'], []]) assert.throws(() => command(...args), /^Error: Usage/);
  // A list that was too short can still be completed after the release.
  write('Before@example.test\n'); assert.deepEqual(command('--sent-to', list, '--release', '2'), { openingMail: 'released', told: 1, unknown: 0, wouldGetIt: 2, addressFile: 'deleted' }); assert.equal(existsSync(list), false);
  write('Before@example.test\nafter@example.test\n'); assert.equal(command('--sent-to', list, '--release', '1').told, 2); assert.equal(marks(), 2);
  await r.run(); assert.deepEqual(r.got(), ['open']);
});

test('a runner without mail settings still tells who is left', async t => {
  const f = await opened(t, ['first']); f.set(OPENING);
  const mailer = createOpeningMailer({ db: f.db, now: f.now, logger: event => f.events.push(event), mailer: createSignInMailer({ db: f.db, now: f.now }) });
  await mailer.sendNext(); f.set(OPENING + 7 * DAY); await mailer.sendNext();
  assert.deepEqual(told(f, 'opening_mail_late'), [{ event: 'opening_mail_late', state: 'sending', settled: 0, open: 1, room: 0 }]);
  assert.deepEqual(told(f, 'opening_mail_incomplete'), [{ event: 'opening_mail_incomplete', settled: 0, open: 1 }]);
});

test('a restore outside the week of the opening holds nothing', t => {
  const f = setup(t);
  assert.throws(() => statePlusOpening({ db: f.db, plusOpenedAt: OPENED_AT, now: () => OPENING - 1 }), { code: 'opening_date_invalid' });
  statePlusOpening({ db: f.db, plusOpenedAt: null, now: () => OPENING - 1 });
  assert.equal(f.db.prepare('SELECT mail_held FROM justup_plus_opening').get(), undefined);
  for (const [at, held] of [[OPENING, 1], [OPENING + 7 * DAY - 1, 1], [OPENING + 7 * DAY, 0]]) {
    f.db.exec('DROP TABLE IF EXISTS justup_plus_opening'); statePlusOpening({ db: f.db, plusOpenedAt: OPENED_AT, now: () => at });
    assert.equal(f.db.prepare('SELECT mail_held FROM justup_plus_opening').get().mail_held, held);
  }
});

test('the mail uses the chosen language, else the newest Terms acceptance, else English', async t => {
  const f = await opened(t, ['chosen', 'accepted', 'fallback']), { people } = f;
  f.db.exec('CREATE TABLE IF NOT EXISTS justup_preferences(owner_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,interface_locale TEXT) STRICT');
  f.db.prepare("INSERT INTO justup_preferences VALUES(?,1,'fr')").run(people.chosen.account.id);
  const accept = (id, at, version, locale) => f.db.prepare("INSERT INTO auth_terms_acceptances VALUES(?,?,?,?,?,1,'{}')").run(id, at, version, locale, locale);
  accept(people.chosen.account.id, OPENING - 5 * DAY, 'v1', 'de');
  accept(people.accepted.account.id, OPENING - 6 * DAY, 'v1', 'de');
  accept(people.accepted.account.id, OPENING - 2 * DAY, 'v2', 'it');
  f.set(OPENING); await f.run();
  const byName = Object.fromEntries(f.provider.inbox.map(mail => [mail.email.split('@')[0], mail.subject]));
  assert.match(byName.chosen, /^Votre accès à Justup change/);
  assert.match(byName.accepted, /^Il tuo accesso a Justup cambia/);
  assert.match(byName.fallback, /^Your access to Justup changes/);
});

test('each language names the day, the delay the notices name and the contact, in one plain request', async () => {
  const days = { en: '22 January 2027', de: '22. Januar 2027', fr: '22 janvier 2027', it: '22 gennaio 2027', es: '22 de enero de 2027' }, requests = [];
  const client = createResendClient({ apiKey: 're_synthetic_key', fetchImpl: async (url, options) => { requests.push(options); return new Response('{"id":"synthetic"}'); } });
  for (const [locale, day] of Object.entries(days)) {
    const mail = openingMail(locale, OPENING + 7 * DAY);
    assert.ok(mail.subject.endsWith(day)); assert.ok(mail.text.includes(day)); assert.ok(mail.text.includes(`${FACTS.visitorDelayHours} `)); assert.ok(mail.text.includes(FACTS.email));
    assert.doesNotMatch(mail.subject + mail.text, /trial|preview|beta|undefined/i);
    await client.sendNotice({ ...mail, email: 'reader@example.test', mailId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  }
  const it = day => openingMail('it', Date.parse(`2027-01-${day}T08:00:00Z`));
  assert.match(it('08').subject, /cambia l’8 gennaio 2027$/); assert.match(it('11').text, /fino all’11 gennaio 2027\./); assert.match(it('09').subject, /cambia il 9 gennaio/); assert.match(it('09').text, /fino al 9 gennaio/);
  assert.match(openingMail('fr', Date.parse('2027-02-01T08:00:00Z')).subject, /change le 1er février 2027$/);
  assert.deepEqual([...new Set(requests.map(({ headers }) => headers['Idempotency-Key']))], ['justup-notice/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']);
  assert.deepEqual(Object.keys(JSON.parse(requests[0].body)), ['from', 'to', 'subject', 'text']);
  await assert.rejects(client.sendNotice({ email: 'reader@example.test', subject: 'a\nBcc: b', text: 'x', mailId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), { code: 'invalid_input' });
});
