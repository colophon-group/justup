// The rules of the outside check with a made-up site, clock, memory and mailbox. No network and no waiting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHECKS } from '../frontend/health.mjs';
import { MAX_DAILY, MAX_IMPORT_AGE_MS, PROBLEMS, check } from './look.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, origin = 'https://site.example.test', NOON = Date.parse('2026-01-01T12:00:00Z');
const page = () => new Response('<h1>Justup</h1>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });

// A world whose clock moves only when the check waits or the test says so.
function world({ at = NOON } = {}) {
  const w = {
    at, tries: 0, state: null, inbox: [], posts: [], accepts: true, reads: true, writes: true, importedAt: null, build: 'a'.repeat(64), address: 'first',
    page: () => page(),
    health: more => Response.json({ ready: true, ...Object.fromEntries(Object.keys(CHECKS).map(part => [part, { ok: true }])), coverage: { verifiedAt: new Date(w.at).toISOString(), stale: false },
      watchers: { since: new Date(w.apiSince ?? 0).toISOString(), outside: new Date(w.at).toISOString(), host: w.hostSeenAt === 'never' ? null : new Date(w.hostSeenAt ?? w.at).toISOString() },
      ingest: { lastRun: null, lastSuccess: { finishedAt: new Date(w.importedAt ?? w.at - HOUR).toISOString() } }, ...more }),
    answer: () => w.health(),
    version: () => Response.json({ buildIdentity: w.build }),
    async request(url, { headers } = {}) {
      if (url === `${origin}/`) { w.tries++; return w.page(); }
      if (url === `${origin}/api/v1/version`) return w.version();
      assert.equal(url, `${origin}/api/v1/health`); w.named = headers['X-Justup-Check'] ?? null; return w.answer();
    },
    async wait(ms) { w.at += ms; },
    store: {
      async read() { if (!w.reads) throw new Error('memory'); return structuredClone(w.state); },
      async write(state) { if (typeof w.writes === 'function' ? !w.writes(state) : !w.writes) throw new Error('memory'); w.state = structuredClone(state); },
    },
    async send(mail) {
      w.posts.push(mail);
      if (typeof w.accepts === 'function' ? !w.accepts(mail) : !w.accepts) throw Object.assign(new Error('refused'), { code: 'E_SYNTHETIC' });
      w.inbox.push({ ...mail, at: w.at });
      if (w.late) throw new Error('No answer');
    },
    look: () => check({ origin, request: w.request, now: () => w.at, scheduledAt: w.at, wait: w.wait, store: w.store, send: w.send, address: w.address }),
    // Looks every five minutes until `until`.
    async watch(until) { while (w.at < until) { const start = w.at; await w.look(); assert.ok(w.at - start < 5 * MINUTE); w.at = start + 5 * MINUTE; } },
    down() { w.page = () => { throw new Error('unreachable'); }; w.answer = w.page; },
    up() { w.page = page; w.answer = () => w.health(); },
    get subjects() { return w.inbox.map(({ subject }) => subject.replace('Justup, seen from outside: ', '')); },
  };
  return w;
}
const dayOf = at => new Date(at).toISOString().slice(0, 10);
const STARTED = 'New: No answer from the site', ENDED = 'Over: No answer from the site', STILL = 'Still wrong: No answer from the site';

test('the first run ever sends nothing for a healthy site and one mail for a missing one', async () => {
  const well = world(); await well.look();
  assert.deepEqual([well.inbox.length, well.tries, well.state.build.told, well.state.waiting], [0, 1, well.build, null]);
  const missing = world(); missing.down(); await missing.look();
  assert.deepEqual([missing.subjects, missing.tries], [[STARTED], 4]);
  assert.match(missing.inbox[0].text, /^The site does not answer.*\nWhat to do: .*\nFirst seen at 2026-01-01 12:03 UTC\.\n$/u);
});

test('an outage gives one mail when it starts and one when it is over', async () => {
  const w = world(); w.down(); await w.watch(NOON + 3 * HOUR);
  assert.deepEqual(w.subjects, [STARTED]);
  w.up(); await w.watch(NOON + 6 * HOUR);
  assert.deepEqual(w.subjects, [STARTED, ENDED]);
  assert.match(w.inbox[1].text, /^No answer from the site: this is over\. It was first seen at 2026-01-01 12:03 UTC\.\n\nNothing is wrong now\.\n$/u);
});

test('three failed tries and a good one are not a problem', async () => {
  for (const what of ['page', 'answer']) {
    const w = world(), good = w[what]; let calls = 0;
    w[what] = () => ++calls < 4 ? new Response('restarting', { status: 502 }) : good();
    await w.look();
    assert.deepEqual([w.inbox.length, w.tries, w.at - NOON], [0, 4, 3 * MINUTE]);
  }
});

// Ten mails: the site goes and comes five times.
async function useUp(w) { for (let round = 0; round < MAX_DAILY; round++) { if (round % 2) w.up(); else w.down(); await w.look(); w.at += 5 * MINUTE; } }

test('a site that keeps coming and going sends ten mails a day, then one an hour for a new outage, and the next day begins with the state', async () => {
  const midnight = Date.parse('2026-01-02T00:00:00Z'), w = world({ at: midnight - 6 * HOUR });
  await useUp(w); assert.deepEqual(w.subjects, Array(5).fill([STARTED, ENDED]).flat());
  assert.match(w.inbox[9].text, /The limit of 10 mails a day is reached\. Today only a new outage of the site is still told, once an hour at most\. The first look after 2026-01-02 00:00 UTC tells what is wrong then\.\n$/u);
  while (w.at < midnight) { w.down(); await w.look(); w.at += 5 * MINUTE; w.up(); await w.look(); w.at += 5 * MINUTE; }
  const later = w.inbox.slice(10); assert.ok(later.length >= 4 && later.length <= 5, `${later.length}`);
  later.forEach(({ at, subject }, i) => { assert.match(subject, new RegExp(STARTED, 'u')); if (i) assert.ok(at - later[i - 1].at >= HOUR - 5 * MINUTE); });
  const before = w.inbox.length; await w.watch(midnight + 2 * HOUR);
  assert.deepEqual(w.subjects.slice(before), [ENDED]);
  assert.match(w.inbox[before].text, /^No more mails were sent on 2026-01-01.*this is over.*\n\nNothing is wrong now\.\n$/su);
});

test('beyond the limit an outage that lasts is told once, and other problems wait for the next day', async () => {
  const w = world({ at: Date.parse('2026-01-01T06:00:00Z') }); await useUp(w); await w.watch(Date.parse('2026-01-01T09:00:00Z'));
  w.importedAt = w.at - 7 * HOUR; await w.watch(w.at + HOUR); assert.equal(w.inbox.length, 10);
  w.down(); await w.watch(Date.parse('2026-01-02T00:00:00Z'));
  assert.deepEqual(w.subjects.slice(10), [`${STARTED}`]);
  await w.watch(w.at + HOUR); assert.deepEqual(w.subjects.slice(11), [`${STILL}`]);
});

test('an outage over midnight is told again on the new day, also when the day before had no mails left', async () => {
  const midnight = Date.parse('2026-01-02T00:00:00Z'), quiet = world({ at: midnight - HOUR });
  quiet.down(); await quiet.watch(midnight + 5 * HOUR);
  assert.deepEqual(quiet.subjects, [STARTED, STILL]);
  quiet.up(); await quiet.look();
  assert.deepEqual(quiet.subjects, [STARTED, STILL, ENDED]);

  const spent = world({ at: midnight - 4 * HOUR });
  await useUp(spent); spent.down(); await spent.watch(midnight + 5 * HOUR);
  assert.deepEqual(spent.subjects.slice(10), [STARTED, STILL]);
  assert.match(spent.inbox[11].text, /^No more mails were sent on 2026-01-01.*Still wrong:\n\nThe site does not answer.*\nFirst seen at 2026-01-01 /su);
});

test('a slow answer is given up after 15 seconds and counts as a failed try', async t => {
  const w = world(), limits = [];
  // Both requests of a try run side by side, so the clock moves once for two limits.
  t.mock.method(AbortSignal, 'timeout', ms => { limits.push(ms); if (limits.length % 2) w.at += ms; return AbortSignal.abort(new DOMException('slow', 'TimeoutError')); });
  const slow = async (url, { signal }) => { w.tries += url === `${origin}/`; signal.throwIfAborted(); };
  w.request = slow; await w.look();
  assert.deepEqual([w.subjects, w.tries, w.at - NOON], [[STARTED], 4, 4 * MINUTE]);
  assert.deepEqual(new Set(limits), new Set([15_000]));
});

test('the answer decides which problem it is, and unusable fields never pass as healthy', async () => {
  const found = async more => { const w = world(); w.answer = () => w.health(more); return (await w.look()).problems; };
  assert.deepEqual(await found({}), []);
  for (const more of [{ ready: false }, ...Object.keys(CHECKS).filter(key => !CHECKS[key].works).map(key => ({ [key]: { ok: false } })), { maintenance: undefined }, { spend: null }, { spend: { ok: 1 } }, { ready: 'yes' }, { coverage: null }, { ingest: { lastSuccess: {} } }, { ingest: { lastSuccess: { finishedAt: 'soon' } } }]) {
    assert.deepEqual(await found(more), ['service'], JSON.stringify(more));
  }
  assert.deepEqual(await found({ ingest: { lastSuccess: null } }), ['imports']);
  assert.deepEqual(await found({ coverage: { verifiedAt: new Date(NOON).toISOString(), stale: true } }), ['paused']);
  // The site's Worker answers for an API that is away.
  const away = world(); away.answer = () => Response.json({ error: { code: 'dependency_unavailable' } }, { status: 503 });
  assert.deepEqual((await away.look()).problems, ['service']);
  for (const bad of [() => new Response(null, { status: 308 }), () => Response.json({}), () => new Response('x', { status: 503, headers: { 'Content-Type': 'text/html' } })]) {
    const w = world(); w.page = bad; assert.deepEqual((await w.look()).problems, ['site']);
  }
});

test('an import is late after six hours, at once and without more tries', async () => {
  for (const [age, problems] of [[MAX_IMPORT_AGE_MS, []], [MAX_IMPORT_AGE_MS + 1000, ['imports']]]) {
    const w = world(); w.importedAt = NOON - age;
    assert.deepEqual([(await w.look()).problems, w.tries], [problems, 1]);
  }
});

test('what an unreachable site hides is neither over nor new', async () => {
  const w = world(); w.importedAt = NOON - 7 * HOUR; await w.look(); w.at += 5 * MINUTE;
  w.down(); await w.look(); w.at += 5 * MINUTE;
  assert.doesNotMatch(w.inbox[1].text, /is over/u);
  w.up(); await w.look(); w.at += 5 * MINUTE;
  assert.match(w.inbox[2].text, /^No answer from the site: this is over/u); assert.doesNotMatch(w.inbox[2].text, /No new listings/u);
});

test('problems found together share a mail', async () => {
  const w = world(); w.answer = () => w.health({ ready: false, coverage: { verifiedAt: new Date(NOON).toISOString(), stale: true }, ingest: { lastSuccess: null } });
  await w.look();
  assert.equal(w.inbox.length, 1); assert.equal(w.inbox[0].text.match(/First seen at/gu).length, 3);
});

test('a run cut off after sending repeats the same mail once', async () => {
  const w = world(); w.down();
  // The state with the waiting mail is stored; the note that it was sent is not.
  w.writes = state => state.waiting !== null; await w.look();
  assert.ok(w.state.waiting); assert.equal(w.inbox.length, 1);
  w.writes = true; w.at += 5 * MINUTE; await w.look();
  assert.deepEqual([w.posts.length, w.state.waiting, w.state.sent.count], [2, null, 1]);
  assert.deepEqual(w.posts[0], w.posts[1]);
  w.at += 5 * MINUTE; await w.look(); assert.equal(w.posts.length, 2);
});

test('a memory that fails after a mail went out does not repeat it at every look', async () => {
  const w = world({ at: NOON + 5 * MINUTE }); w.down();
  w.writes = state => state.waiting !== null; await w.look(); w.at += 5 * MINUTE;
  w.writes = false; await w.watch(NOON + 3 * HOUR); assert.deepEqual(w.subjects, [STARTED]);
  await w.watch(NOON + 4 * HOUR); assert.deepEqual(w.subjects, [STARTED, 'Something is wrong']);
});

test('a mail that arrives although its answer is lost is not repeated at every look', async () => {
  const w = world({ at: Date.parse('2026-01-01T00:00:00Z') }); w.late = true; w.down(); await w.watch(Date.parse('2026-01-02T00:00:00Z'));
  assert.deepEqual(new Set(w.subjects), new Set([STARTED])); assert.equal(w.inbox.length, 3 + 7);
  assert.deepEqual(w.inbox.slice(3).map(({ at }) => new Date(at).getUTCHours()), [3, 6, 9, 12, 15, 18, 21]);
  // Also when everything keeps changing.
  const busy = world({ at: Date.parse('2026-01-01T00:00:00Z') }); busy.late = true;
  while (busy.at < Date.parse('2026-01-02T00:00:00Z')) { busy.down(); await busy.watch(busy.at + 20 * MINUTE); busy.up(); await busy.watch(busy.at + 20 * MINUTE); }
  // Three tries of each of the ten mails and of one an hour after them, and those of every three hours.
  assert.ok(busy.inbox.length <= 3 * (MAX_DAILY + 24) + 8, `${busy.inbox.length}`);
});

test('a mail that is not accepted waits unchanged, and the end follows it', async () => {
  const w = world(); w.accepts = false; w.down();
  assert.equal((await w.look()).refusals.length, 1); w.at += 5 * MINUTE;
  w.up(); await w.look(); w.at += 5 * MINUTE;
  assert.equal(new Set(w.posts.map(mail => JSON.stringify(mail))).size, 1);
  w.accepts = true; await w.look();
  assert.deepEqual(w.subjects, [STARTED, ENDED]);
});

test('without a memory a mail every three hours covers every problem, and neither an end nor a healthy site sends one', async () => {
  for (const broken of [{ reads: false, writes: false }, { writes: false }]) {
    const w = Object.assign(world({ at: Date.parse('2026-01-01T06:00:00Z') }), broken);
    w.importedAt = w.at - 7 * HOUR; assert.equal((await w.look()).remembers, false); w.at += 5 * MINUTE;
    w.down(); await w.watch(Date.parse('2026-01-02T03:00:00Z'));
    assert.deepEqual(w.subjects, Array(7).fill('Something is wrong'));
    assert.deepEqual(w.inbox.map(({ at }) => new Date(at).getUTCHours()), [6, 9, 12, 15, 18, 21, 0]);
    for (const { text } of w.inbox) assert.match(text, /^Something is wrong, and.*cannot use its memory.*The site does not answer.*No import/su);
    w.importedAt = null; w.up(); await w.watch(Date.parse('2026-01-02T06:00:00Z'));
    assert.equal(w.inbox.length, 7);
  }
});

test('a memory that can be read but not written does not tell a known problem again', async () => {
  const w = world(); w.importedAt = NOON - 7 * HOUR; await w.look(); w.at += 5 * MINUTE;
  w.writes = false; w.down(); await w.watch(NOON + 4 * HOUR);
  assert.deepEqual(w.subjects, ['New: No new listings', 'Something is wrong']); assert.match(w.inbox[1].text, /^Something is wrong/u);
  const known = world(); known.down(); await known.look(); known.writes = false; await known.watch(Date.parse('2026-01-02T00:00:00Z')); assert.equal(known.inbox.length, 1);
  await known.watch(NOON + 24 * HOUR); assert.deepEqual(known.subjects, [STARTED, ...Array(4).fill('Something is wrong')]);
});

test('an end that cannot be recorded is told every three hours, and a later outage too', async () => {
  const w = world(); w.down(); await w.look(); w.at += 5 * MINUTE;
  w.writes = false; w.up(); assert.equal((await w.look()).remembers, false); await w.watch(NOON + 4 * HOUR);
  assert.deepEqual(w.subjects, [STARTED, 'Over: a problem']);
  assert.match(w.inbox[1].text, /^A problem of the site is over, but .* cannot write .* A new problem is told in the same way/u);
  w.at = NOON + 72 * HOUR; w.down(); await w.look();
  assert.deepEqual(w.subjects.slice(2), ['Something is wrong']);
  w.at += 5 * MINUTE; w.writes = true; w.up(); await w.look(); w.at += 5 * MINUTE; w.down(); await w.look();
  assert.deepEqual(w.subjects, [STARTED, 'Over: a problem', 'Something is wrong', ENDED, STARTED]);
});

test('two weeks of outage give one mail a day, with builds and other problems inside it, and one at the end', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE; w.down(); await w.watch(NOON + 14 * 24 * HOUR);
  assert.deepEqual(w.subjects, [STARTED, ...Array(14).fill(STILL)]);
  assert.deepEqual(new Set(w.inbox.map(({ at }) => dayOf(at))).size, 15);
  for (const { text } of w.inbox.slice(1)) assert.match(text, /^Still wrong:\n\nThe site does not answer.*What to do: .*First seen at 2026-01-01 12:08 UTC\.\n$/su);
  w.up(); await w.watch(w.at + 48 * HOUR); assert.deepEqual(w.subjects.slice(15), [ENDED]);
});

test('two lasting problems share the mail of the day, and the subject names the more serious one', async () => {
  const w = world(); w.importedAt = NOON - 7 * HOUR; w.answer = () => w.health({ spend: { ok: false } }); await w.watch(NOON + 60 * HOUR);
  assert.deepEqual(w.subjects, ['New: Service not ready (1 more wrong)', ...Array(2).fill('Still wrong: Service not ready (1 more wrong)')]);
  assert.match(w.inbox[2].text, /^Still wrong:\n\nThe site answers, but.*First seen at 2026-01-01 .*No import of listings.*First seen at 2026-01-01 /su);
  w.up(); await w.look(); assert.deepEqual(w.subjects.slice(3), ['Over: Service not ready (1 more wrong)']);
  assert.match(w.inbox[3].text, /this is over.*Still wrong:\n\nNo import of listings/su);
});

test('a site that keeps coming and going and new builds leave the mail of the day its place', async () => {
  const w = world(); w.importedAt = NOON - 7 * HOUR; await w.look(); w.at = Date.parse('2026-01-02T00:00:00Z');
  for (let round = 0; round < 72; round++) { w.build = round.toString(16).padStart(64, '0'); if (round % 2) w.up(); else w.down(); await w.watch(w.at + HOUR); }
  for (const day of ['2026-01-02', '2026-01-03', '2026-01-04']) {
    const mails = w.inbox.filter(({ at }) => dayOf(at) === day); assert.ok(mails.length >= MAX_DAILY && mails.length <= MAX_DAILY + 24); assert.match(mails[0].text, /No import of listings.*First seen at 2026-01-01 /su);
  }
});

test('a refused mail of the day is tried again, and one that is refused all day is made anew', async () => {
  const w = world(); w.down(); await w.watch(Date.parse('2026-01-02T00:00:00Z')); w.accepts = false; await w.look(); w.at += 5 * MINUTE;
  assert.equal(w.inbox.length, 1); w.accepts = true; await w.look(); assert.deepEqual(w.subjects, [STARTED, STILL]); assert.deepEqual(w.posts.at(-1), w.posts.at(-2));
  w.accepts = false; await w.watch(Date.parse('2026-01-04T01:00:00Z')); w.accepts = true; await w.look();
  assert.deepEqual(w.subjects, [STARTED, STILL, STILL]); assert.match(w.inbox[2].text, /^The mail "Still wrong: .*" of 2026-01-03 .* was refused and is not sent again/u);
});

test('a refused mail is tried at every look, and one without an answer only a few times', async () => {
  const w = world(); w.accepts = false; w.down(); await w.watch(NOON + HOUR + 5 * MINUTE); assert.equal(w.posts.length, 13);
  w.accepts = true; w.late = true; await w.watch(NOON + 2 * HOUR); assert.equal(w.inbox.length, 3);
  w.late = false; await w.watch(NOON + 3 * HOUR); assert.equal(w.inbox.length, 3); await w.look(); assert.equal(w.inbox.length, 4); assert.equal(w.state.waiting, null);
});

test('another address is told once, there, and never the address itself', async () => {
  const w = world(); await w.watch(NOON + HOUR); assert.equal(w.inbox.length, 0);
  w.address = 'second'; await w.watch(NOON + 6 * HOUR);
  assert.deepEqual(w.subjects, ['New address for these mails']); assert.match(w.inbox[0].text, /^The mails of the outside check now go to this address\. If you did not change it, someone else may have/u);
  // Beside a problem and a lost mail it is not forgotten.
  w.accepts = false; w.address = 'third'; await w.watch(w.at + HOUR); w.accepts = mail => mail.subject.includes('No answer'); w.down(); await w.look();
  assert.deepEqual(w.subjects.slice(1), [`${STARTED}, New address for these mails`]); assert.match(w.inbox[1].text, /was refused.*The site does not answer.*now go to this address/su);
});

test('a part that has not stopped anything is left to the host, and one without a name is told as what it is', async () => {
  for (const part of Object.keys(CHECKS).filter(key => CHECKS[key].works)) {
    const quiet = world(); quiet.answer = () => quiet.health({ [part]: { ok: false } }); await quiet.watch(NOON + HOUR); assert.equal(quiet.inbox.length, 0, part);
  }
  const w = world();
  w.answer = () => w.health({ futurePart: { ok: false } }); await w.look(); w.at += 5 * MINUTE;
  assert.deepEqual(w.subjects, ['New: A check inside the service']); assert.match(w.inbox[0].text, /^A check inside the service reports a problem\. .*deploy the outside check again from that release\./su); assert.doesNotMatch(w.inbox[0].text, /futurePart|[Ll]istings/u);
  // A site without an answer says nothing about it.
  w.down(); await w.look(); w.at += 5 * MINUTE; assert.match(w.inbox[1].text, /Still wrong:\n\nA check inside/u);
  w.up(); await w.look(); assert.match(w.inbox[2].text, /A check inside the service: this is over/u);
});

test('a host that gives no sign for an hour is told once, and an outage or a new memory is no sign of silence', async () => {
  const w = world(); w.hostSeenAt = NOON; await w.watch(NOON + HOUR + 5 * MINUTE); assert.equal(w.inbox.length, 0);
  await w.watch(NOON + 3 * HOUR); assert.deepEqual(w.subjects, ['New: The mail of the host']); assert.match(w.inbox[0].text, /has given no sign for more than an hour.*First seen at 2026-01-01 13:05 UTC/su);
  // While the site is away, nobody can be seen: neither an end nor a start.
  w.down(); await w.watch(NOON + 5 * HOUR); w.up(); await w.look(); w.at += 5 * MINUTE; assert.deepEqual(w.subjects.slice(1), [STARTED + ' (1 more wrong)', ENDED + ' (1 more wrong)']);
  w.hostSeenAt = null; await w.look(); assert.equal(w.subjects.at(-1), 'Over: The mail of the host');
  const away = world(); await away.look(); away.at += 5 * MINUTE; away.down(); await away.watch(NOON + 3 * HOUR); away.up(); away.hostSeenAt = NOON; await away.look(); away.at += 5 * MINUTE;
  away.hostSeenAt = null; await away.watch(NOON + 5 * HOUR); assert.deepEqual(away.subjects, [STARTED, ENDED]);
});

test('a restart of the API during a silence neither ends it nor starts it again', async () => {
  const w = world(); w.hostSeenAt = NOON; await w.watch(NOON + 2 * HOUR); assert.deepEqual(w.subjects, ['New: The mail of the host']);
  for (const start of [w.at, w.at + 40 * MINUTE]) { w.hostSeenAt = 'never'; w.apiSince = start; await w.watch(start + 40 * MINUTE); }
  await w.watch(w.at + 3 * HOUR); assert.equal(w.inbox.length, 1);
  w.hostSeenAt = null; await w.look(); assert.deepEqual(w.subjects.slice(1), ['Over: The mail of the host']);
  // A host that never comes back after a start is told an hour later.
  const late = world(); late.hostSeenAt = 'never'; late.apiSince = NOON; await late.watch(NOON + HOUR); assert.equal(late.inbox.length, 0);
  await late.watch(NOON + HOUR + 15 * MINUTE); assert.deepEqual(late.subjects, ['New: The mail of the host']);
});

test('the check names itself only while no mail of its own waits', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE; assert.equal(w.named, 'outside');
  w.accepts = false; w.importedAt = w.at - 7 * HOUR; await w.look(); w.at += 5 * MINUTE; await w.look(); w.at += 5 * MINUTE; assert.equal(w.named, null);
  w.accepts = true; await w.look(); assert.equal(w.named, 'outside');
});

test('an import time in the future is not fresh', async () => {
  for (const [ahead, told] of [[4 * MINUTE, 0], [HOUR, 1]]) { const w = world(); w.importedAt = NOON + ahead; await w.look(); assert.equal(w.inbox.length, told); if (told) assert.deepEqual(w.subjects, ['New: No new listings']); }
});

test('each problem says what readers notice and what to do, and every subject can be sent', () => {
  for (const { name, text, effect, todo } of Object.values(PROBLEMS)) { assert.ok(text && todo); assert.match(effect, /[Rr]eaders/u); assert.ok(`Justup, seen from outside: Still wrong: ${name} (3 more wrong), New build`.length <= 100); }
});

const [A, B, C] = ['a', 'b', 'c'].map(digit => digit.repeat(64)), CHANGED = 'New build';

test('a new build ID is told once with the old and the new one', async () => {
  const w = world(); await w.watch(NOON + HOUR); assert.equal(w.inbox.length, 0);
  w.build = B; await w.watch(NOON + 3 * HOUR);
  assert.deepEqual(w.subjects, [CHANGED]);
  assert.match(w.inbox[0].text, new RegExp(`^The build ID that the site reports changed from ${A} to ${B}\\. This repeats what the site says of itself and does not prove .*\n$`, 'u'));
  w.at = NOON + 13 * HOUR; w.build = A; await w.look(); assert.match(w.inbox[1].text, new RegExp(`from ${B} to ${A}\\.`, 'u'));
});

test('a site that is down or names no build has not changed, and a build that comes back with it is told', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE;
  for (const version of [() => { throw new Error('unreachable'); }, () => new Response('gone', { status: 502 }), ...[null, {}, { buildIdentity: null }, { buildIdentity: '' }, { buildIdentity: 'soon' }].map(body => () => Response.json(body))]) {
    w.version = version; await w.look(); w.at += 5 * MINUTE;
  }
  assert.deepEqual([w.inbox.length, w.state.build], [0, { told: A, newest: A, changes: 0 }]);
  w.version = () => Response.json({ buildIdentity: w.build });
  w.down(); await w.look(); w.at += 5 * MINUTE;
  w.build = B; await w.look(); w.at += 5 * MINUTE; assert.deepEqual([w.subjects, w.state.build.newest], [[STARTED], A]);
  w.up(); await w.look();
  assert.deepEqual(w.subjects, [STARTED, `${ENDED}, ${CHANGED}`]);
});

test('builds never use up the mails that a problem of the same day needs', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE;
  for (const build of [B, C, A]) { w.build = build; await w.watch(w.at + HOUR); }
  assert.deepEqual(w.subjects, [CHANGED]);
  w.down(); await w.look(); w.at += 5 * MINUTE;
  assert.deepEqual(w.subjects, [CHANGED, `${STARTED}, ${CHANGED}`]);
  assert.match(w.inbox[1].text, new RegExp(`^The site does not answer.*from ${B} to ${A}, with 1 other between\\.`, 'su'));
  w.up(); await w.look(); assert.match(w.subjects[2], new RegExp(`^${ENDED}`, 'u'));
});

test('a build that waits is told at the first look of the next day', async () => {
  for (const steps of [['down', 'up'], ['down', 'up', 'down', 'up']]) {
    const w = world(); for (const step of steps) { w[step](); await w.look(); w.at += 5 * MINUTE; }
    const before = w.inbox.length; w.build = B; await w.watch(Date.parse('2026-01-02T00:00:00Z')); assert.equal(w.inbox.length, before);
    await w.watch(NOON + 14 * HOUR); assert.equal(w.inbox.length, before + 1); assert.match(w.inbox.at(-1).text, new RegExp(`from ${A} to ${B}\\.`, 'u'));
  }
});

test('hundreds of builds stay one short text, and the outage after them is told', async () => {
  const w = world(); w.accepts = mail => mail.text.length <= 8192;
  for (let n = 0; n <= 300; n++) { w.build = n.toString(16).padStart(64, '0'); await w.look(); w.at += 5 * MINUTE; }
  assert.ok(w.inbox.length <= 3); w.down(); await w.look();
  assert.match(w.subjects.at(-1), new RegExp(`^${STARTED}`, 'u'));
  assert.ok(w.posts.every(({ text }) => text.length < 2500)); assert.ok(JSON.stringify(w.state).length < 4000);
});

test('a mail that is refused for good gives way to the next one, which says so and repeats what it told', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE;
  const bad = mail => !mail.text.startsWith('The build ID'); w.accepts = bad;
  w.build = B; await w.watch(w.at + HOUR);
  assert.equal(w.inbox.length, 0); assert.equal(new Set(w.posts.map(({ text }) => text)).size, 1);
  w.down(); await w.look(); w.at += 5 * MINUTE;
  assert.deepEqual(w.subjects, [`${STARTED}, ${CHANGED}`]);
  assert.match(w.inbox[0].text, new RegExp(`^The mail "${CHANGED}" of 2026-01-01 12:05 UTC was refused and is not sent again\\.\n\nThe site does not answer.*from ${A} to ${B}\\.`, 'su'));
  w.up(); await w.look(); assert.deepEqual(w.subjects.slice(1), [ENDED]);

  // Also when the refused one was the last of its day.
  const spent = world(); for (let n = 1; n < MAX_DAILY; n++) { if (n % 2) spent.down(); else spent.up(); await spent.look(); spent.at += 5 * MINUTE; }
  spent.up(); const told = spent.inbox.length;
  spent.accepts = mail => !mail.text.startsWith('No import'); spent.importedAt = spent.at - 7 * HOUR; await spent.watch(spent.at + HOUR);
  assert.equal(spent.inbox.length, told); spent.down(); await spent.look();
  assert.equal(spent.inbox.length, told + 1); assert.match(spent.inbox.at(-1).text, /not sent again\.\n\nThe site does not answer.*Still wrong:\n\nNo import/su);
});

test('a mail that went out is not told again when the note of it fails', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE;
  w.build = B; w.writes = state => state.waiting !== null; await w.look();
  assert.deepEqual([w.posts.length, w.subjects], [1, [CHANGED]]);
});

test('a change that cannot be recorded is told every three hours, and nothing is claimed without the last ID', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE;
  w.writes = false; w.build = B; await w.watch(NOON + 4 * HOUR);
  assert.deepEqual(w.subjects, [CHANGED]); assert.match(w.inbox[0].text, /cannot write this to its memory/u);
  w.reads = false; await w.watch(NOON + 20 * HOUR); assert.equal(w.inbox.length, 1);
});
