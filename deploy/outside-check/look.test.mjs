// The rules of the outside check with a made-up site, clock, memory and mailbox. No network and no waiting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHECKS } from '../frontend/health.mjs';
import { MAX_IMPORT_AGE_MS, check } from './look.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, origin = 'https://preview.justup.work', NOON = Date.parse('2026-01-01T12:00:00Z');
const page = () => new Response('<h1>Justup</h1>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });

// A world whose clock moves only when the check waits or the test says so. Resend keeps a mail's id for 24 hours.
function world({ at = NOON } = {}) {
  const w = {
    at, tries: 0, state: null, inbox: [], posts: [], accepts: true, reads: true, writes: true, importedAt: null, build: 'a'.repeat(64),
    page: () => page(),
    health: more => Response.json({ ready: true, deletionJournal: { ok: true }, maintenance: { ok: true }, spend: { ok: true }, coverage: { verifiedAt: new Date(w.at).toISOString(), stale: false },
      ingest: { lastRun: null, lastSuccess: { finishedAt: new Date(w.importedAt ?? w.at - HOUR).toISOString() } }, ...more }),
    answer: () => w.health(),
    version: () => Response.json({ buildIdentity: w.build }),
    async request(url) {
      if (url === `${origin}/`) { w.tries++; return w.page(); }
      if (url === `${origin}/api/v1/version`) return w.version();
      assert.equal(url, `${origin}/api/v1/health`); return w.answer();
    },
    async wait(ms) { w.at += ms; },
    store: {
      async read() { if (!w.reads) throw new Error('memory'); return structuredClone(w.state); },
      async write(state) { if (typeof w.writes === 'function' ? !w.writes(state) : !w.writes) throw new Error('memory'); w.state = structuredClone(state); },
    },
    async send(mail) {
      w.posts.push(mail);
      if (typeof w.accepts === 'function' ? !w.accepts(mail) : !w.accepts) throw new Error('refused');
      assert.match(mail.id, /^[a-f0-9]{64}$/u);
      const known = w.inbox.find(({ id, at: first }) => id === mail.id && w.at - first < 24 * HOUR);
      if (known) assert.equal(mail.text, known.text, 'one id, one text'); else w.inbox.push({ ...mail, at: w.at });
    },
    look: () => check({ origin, request: w.request, now: () => w.at, wait: w.wait, store: w.store, send: w.send }),
    // Looks every five minutes until `until`.
    async watch(until) { while (w.at < until) { const start = w.at; await w.look(); assert.ok(w.at - start < 5 * MINUTE); w.at = start + 5 * MINUTE; } },
    down() { w.page = () => { throw new Error('unreachable'); }; w.answer = w.page; },
    up() { w.page = page; w.answer = () => w.health(); },
    get subjects() { return w.inbox.map(({ subject }) => subject.replace('Justup, seen from outside: ', '')); },
  };
  return w;
}
const STARTED = 'a problem started', ENDED = 'a problem ended';

test('the first run ever sends nothing for a healthy site and one mail for a missing one', async () => {
  const well = world(); await well.look();
  assert.deepEqual([well.inbox.length, well.tries, well.state.build.told, well.state.waiting], [0, 1, well.build, null]);
  const missing = world(); missing.down(); await missing.look();
  assert.deepEqual([missing.subjects, missing.tries], [[STARTED], 4]);
  assert.match(missing.inbox[0].text, /^The site does not answer.* Seen at 2026-01-01 12:03 UTC\.\n$/u);
});

test('an outage gives one mail when it starts and one when it is over', async () => {
  const w = world(); w.down(); await w.watch(NOON + 3 * HOUR);
  assert.deepEqual(w.subjects, [STARTED]);
  w.up(); await w.watch(NOON + 6 * HOUR);
  assert.deepEqual(w.subjects, [STARTED, ENDED]);
  assert.match(w.inbox[1].text, /^No answer from the site: this is over\. It was first seen at 2026-01-01 12:03 UTC\.\n$/u);
});

test('three failed tries and a good one are not a problem', async () => {
  for (const what of ['page', 'answer']) {
    const w = world(), good = w[what]; let calls = 0;
    w[what] = () => ++calls < 4 ? new Response('restarting', { status: 502 }) : good();
    await w.look();
    assert.deepEqual([w.inbox.length, w.tries, w.at - NOON], [0, 4, 3 * MINUTE]);
  }
});

test('a site that keeps coming and going sends three mails a day, and the next day begins with the state', async () => {
  const w = world({ at: Date.parse('2026-01-01T00:00:00Z') }), midnight = Date.parse('2026-01-02T00:00:00Z');
  for (let round = 0; w.at < midnight; round++) { if (round % 2) w.up(); else w.down(); await w.watch(w.at + HOUR); }
  assert.deepEqual(w.subjects, [STARTED, ENDED, STARTED]);
  assert.match(w.inbox[2].text, /This is the last mail today: the limit of 3 a day is reached\. The first look after 2026-01-02 00:00 UTC tells what is wrong then\.\n$/u);
  w.up(); await w.watch(midnight + 2 * HOUR);
  assert.deepEqual(w.subjects.slice(3), ['mails go on']);
  assert.match(w.inbox[3].text, /^No more mails were sent on 2026-01-01.*\n\nNothing is wrong now\.\n$/u);
  w.down(); await w.watch(midnight + 3 * HOUR); w.up(); await w.watch(midnight + 4 * HOUR);
  assert.deepEqual(w.subjects.slice(4), [STARTED, ENDED]);
  assert.match(w.inbox[5].text, /last mail today/u);
});

test('an outage over midnight is told once, also when the day before had no mails left', async () => {
  const midnight = Date.parse('2026-01-02T00:00:00Z'), quiet = world({ at: midnight - HOUR });
  quiet.down(); await quiet.watch(midnight + 5 * HOUR);
  assert.deepEqual(quiet.subjects, [STARTED]);
  quiet.up(); await quiet.look();
  assert.deepEqual(quiet.subjects, [STARTED, ENDED]);

  const spent = world({ at: midnight - 4 * HOUR });
  for (const step of ['down', 'up', 'down', 'up', 'down']) { spent[step](); await spent.look(); spent.at += 5 * MINUTE; }
  await spent.watch(midnight + 5 * HOUR);
  assert.deepEqual(spent.subjects, [STARTED, ENDED, STARTED, 'mails go on']);
  assert.match(spent.inbox[3].text, /Wrong now:\n\nThe site does not answer.* Seen since 2026-01-01 /u);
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
  for (const more of [{ ready: false }, ...Object.keys(CHECKS).map(key => ({ [key]: { ok: false } })), { maintenance: undefined }, { spend: null }, { spend: { ok: 1 } }, { ready: 'yes' }, { coverage: null }, { ingest: { lastSuccess: {} } }, { ingest: { lastSuccess: { finishedAt: 'soon' } } }]) {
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
  assert.equal(w.inbox.length, 1); assert.equal(w.inbox[0].text.match(/Seen at/gu).length, 3);
});

test('a run cut off after sending repeats the same mail, and it arrives once', async () => {
  const w = world(); w.down();
  // The state with the waiting mail is stored; the note that it was sent is not.
  w.writes = state => state.waiting !== null; await w.look();
  assert.ok(w.state.waiting); assert.equal(w.inbox.length, 1);
  w.writes = true; w.at += 5 * MINUTE; await w.look();
  assert.deepEqual([w.posts.length, w.inbox.length, w.state.waiting, w.state.sent.count], [2, 1, null, 1]);
  assert.deepEqual(w.posts[0], w.posts[1]);
});

test('a mail that Resend does not take waits unchanged, and the end follows it', async () => {
  const w = world(); w.accepts = false; w.down();
  assert.equal((await w.look()).refusals.length, 1); w.at += 5 * MINUTE;
  w.up(); await w.look(); w.at += 5 * MINUTE;
  assert.equal(new Set(w.posts.map(mail => JSON.stringify(mail))).size, 1);
  w.accepts = true; await w.look();
  assert.deepEqual(w.subjects, [STARTED, ENDED]);
});

test('without a memory one mail a day covers every problem, and neither an end nor a healthy site sends one', async () => {
  for (const broken of [{ reads: false, writes: false }, { writes: false }]) {
    const w = Object.assign(world({ at: Date.parse('2026-01-01T06:00:00Z') }), broken);
    w.importedAt = w.at - 7 * HOUR; assert.equal((await w.look()).remembers, false); w.at += 5 * MINUTE;
    w.down(); await w.watch(Date.parse('2026-01-02T03:00:00Z'));
    assert.deepEqual(w.subjects, ['a problem', 'a problem']);
    for (const { text } of w.inbox) assert.match(text, /^Something is wrong, and.*cannot use its memory.*- The site does not answer.*- No import/su);
    w.importedAt = null; w.up(); await w.watch(Date.parse('2026-01-02T06:00:00Z'));
    assert.equal(w.inbox.length, 2);
  }
});

test('a memory that can be read but not written does not tell a known problem again', async () => {
  const w = world(); w.importedAt = NOON - 7 * HOUR; await w.look(); w.at += 5 * MINUTE;
  w.writes = false; w.down(); await w.look();
  assert.deepEqual(w.subjects, [STARTED, 'a problem']); assert.match(w.inbox[1].text, /^Something is wrong/u);
  const known = world(); known.down(); await known.look(); known.writes = false; await known.look(); assert.equal(known.inbox.length, 1);
});

test('an end that cannot be recorded is told once a day, with the warning that a new outage may stay silent', async () => {
  const w = world(); w.down(); await w.look(); w.at += 5 * MINUTE;
  w.writes = false; w.up(); assert.equal((await w.look()).remembers, false); await w.watch(NOON + 3 * HOUR);
  assert.deepEqual(w.subjects, [STARTED, ENDED]);
  assert.match(w.inbox[1].text, /^A problem of the site is over, but .* cannot write .* A new outage may not be told/u);
  w.at = NOON + 72 * HOUR; w.down(); await w.look();
  assert.equal(w.inbox.length, 2, 'the memory still says that this outage was told');
  w.at += 5 * MINUTE; w.writes = true; w.up(); await w.look(); w.at += 5 * MINUTE; w.down(); await w.look();
  assert.deepEqual(w.subjects, [STARTED, ENDED, ENDED, STARTED]);
});

const [A, B, C] = ['a', 'b', 'c'].map(digit => digit.repeat(64)), CHANGED = 'the build changed';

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
  assert.match(w.inbox[0].text, new RegExp(`^The mail "${CHANGED}" of 2026-01-01 12:05 UTC was not accepted and is not sent again\\.\n\nWrong now:\n\nThe site does not answer.*from ${A} to ${B}\\.`, 'su'));
  w.up(); await w.look(); assert.deepEqual(w.subjects.slice(1), [ENDED]);

  // Also when the refused one was the last of its day.
  const spent = world(); for (const step of ['down', 'up']) { spent[step](); await spent.look(); spent.at += 5 * MINUTE; }
  spent.accepts = mail => !mail.text.startsWith('No import'); spent.importedAt = spent.at - 7 * HOUR; await spent.watch(spent.at + HOUR);
  assert.equal(spent.inbox.length, 2); spent.down(); await spent.look();
  assert.equal(spent.inbox.length, 3); assert.match(spent.inbox[2].text, /Wrong now:\n\nThe site does not answer/u);
});

test('a mail that went out is not told again when the note of it fails', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE;
  w.build = B; w.writes = state => state.waiting !== null; await w.look();
  assert.deepEqual([w.posts.length, w.subjects], [1, [CHANGED]]);
});

test('a change that cannot be recorded is told once a day, and nothing is claimed without the last ID', async () => {
  const w = world(); await w.look(); w.at += 5 * MINUTE;
  w.writes = false; w.build = B; await w.watch(NOON + 3 * HOUR);
  assert.deepEqual(w.subjects, [CHANGED]); assert.match(w.inbox[0].text, /cannot write this to its memory/u);
  w.reads = false; await w.watch(NOON + 20 * HOUR); assert.equal(w.inbox.length, 1);
});
