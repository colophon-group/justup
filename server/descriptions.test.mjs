// Reading job descriptions on demand, against a fake source. No test reaches a real host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDescriptionReader, descriptionConfigFromEnv, htmlText, MAX_DESCRIPTION_BYTES } from './descriptions.mjs';
import { createFakeSource, FAKE_SOURCE } from './fixtures/job-source.mjs';

const job = (id, fields = {}) => ({ id, title: 'Engineer', companyName: 'Example', descriptionLocale: 'en', ...fields });
const html = (text) => `<html><head><title>x</title></head><body><p>${text}</p></body></html>`;
// Sleeping advances the clock, as a real pause would.
function setup({ bodies = { a: html('A role.'), b: html('B role.') }, ...options } = {}) {
  let at = 0;
  const source = createFakeSource({ bodies }), urls = [];
  const reader = createDescriptionReader({ origin: FAKE_SOURCE.assetOrigin, now: () => at, sleep: async (ms) => { at += ms; },
    fetch: (url, init) => { urls.push([url.pathname, at]); return source.fetch(url, init); }, ...options });
  return { source, reader, urls, now: () => at, advance: (ms) => { at += ms; } };
}

test('a description is read at the source locale and shared for an hour, until the posting changes', async () => {
  const f = setup();
  assert.deepEqual(await f.reader.read(job('a', { descriptionLocale: 'de_CH' })), { text: 'A role.' });
  await f.reader.read(job('a', { descriptionLocale: 'de_CH' }));
  assert.deepEqual(f.urls.map(([path]) => path), ['/job/a/de_CH/latest.html']);
  await f.reader.read(job('a', { descriptionLocale: 'de_CH', title: 'Senior Engineer' }));
  await f.reader.read(job('a', { descriptionLocale: null }));
  assert.deepEqual(f.urls.map(([path]) => path).slice(1), ['/job/a/de_CH/latest.html', '/job/a/en/latest.html']);
  f.advance(3_600_000); await f.reader.read(job('a'));
  assert.equal(f.urls.length, 4);
});

test('the texts kept in memory are bounded and the least recently used goes first', async () => {
  const f = setup({ bodies: Object.fromEntries(['a', 'b', 'c'].map((id) => [id, html(id.repeat(40))])), cacheCharacters: 100 });
  for (const id of ['a', 'b', 'a', 'c', 'a', 'b']) await f.reader.read(job(id));
  assert.deepEqual(f.source.calls.body, ['a', 'b', 'c', 'b']);
  assert.deepEqual([f.reader.stats().cached, f.reader.stats().cachedCharacters], [2, 80]);
});

test('a description that cannot be read says whether that can change, and nothing of it is kept', async () => {
  const f = setup({ bodies: { empty: '<div></div>', large: 'x'.repeat(MAX_DESCRIPTION_BYTES + 1), nested: '<div>'.repeat(1025) } });
  f.source.fail = (kind, call, id) => id === 'gone' ? new Response('', { status: 410 }) : id === 'refused' ? new Response('', { status: 403 })
    : id === 'binary' ? new Response(new Uint8Array([0xff, 0xfe])) : null;
  const errors = async (...ids) => { const list = []; for (const id of ids) list.push((await f.reader.read(job(id))).error); return list; };
  assert.deepEqual(await errors('empty', 'absent', 'gone', 'large', 'nested', 'binary', 'refused'),
    ['missing', 'missing', 'missing', 'too_large', 'invalid', 'invalid', 'unavailable']);
  f.source.bodies.empty = html('Filled in later.');
  assert.deepEqual(await f.reader.read(job('empty')), { text: 'Filled in later.' });
});

test('a slow or failing host answers within the given time, and requests keep the configured rate', async () => {
  const f = setup();
  for (const id of ['a', 'b', 'c']) await f.reader.read(job(id));
  assert.deepEqual(f.urls.map(([, at]) => at), [0, 125, 250], '480 a minute');
  f.source.fail = (kind, call, id) => id === 'busy' ? new Response('', { status: 503 }) : id === 'limited' ? new Response('', { status: 429, headers: { 'Retry-After': '30' } }) : null;
  assert.deepEqual(await f.reader.read(job('busy')), { error: 'unavailable' });
  assert.equal(f.source.calls.body.filter((id) => id === 'busy').length, 2);
  // The wait the host asks for is longer than the caller has.
  const started = f.now();
  const deferred = await f.reader.read(job('limited'), { until: started + 15_000 });
  assert.deepEqual(deferred, { error: 'deferred', retryAt: f.urls.at(-1)[1] + 30_000 });
  assert.ok(f.now() < started + 15_000); assert.equal(f.source.calls.body.filter((id) => id === 'limited').length, 1);
  // Aborting the task sends nothing more.
  const before = f.urls.length;
  assert.equal((await f.reader.read(job('d'), { signal: AbortSignal.abort() })).error, 'deferred');
  assert.equal(f.urls.length, before);
});

test('a posting the host was never asked for is deferred until the host can be asked', async () => {
  const f = setup();
  // Longer than a request may wait: later reads are held as well, for an hour at most.
  f.source.fail = (kind, call) => call === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '86400' } }) : null;
  const retryAt = f.now() + 3_600_000;
  assert.deepEqual(await f.reader.read(job('a')), { error: 'deferred', retryAt });
  assert.deepEqual(await f.reader.read(job('b')), { error: 'deferred', retryAt });
  assert.deepEqual(f.source.calls.body, ['a']);
  f.advance(3_600_000); assert.deepEqual(await f.reader.read(job('b')), { text: 'B role.' });
});

test('texts older than an hour leave memory when another one is read', async () => {
  const f = setup();
  await f.reader.read(job('a')); f.advance(3_600_000); await f.reader.read(job('b'));
  assert.deepEqual([f.reader.stats().cached, f.reader.stats().cachedCharacters], [1, 'B role.'.length]);
});

test('a rate halved by a 429 returns to the configured one after ten minutes without another', async () => {
  const f = setup({ bodies: {} });
  f.source.fail = (kind, call) => call === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '1' } }) : null;
  const spacing = async () => { const from = f.urls.length; for (const id of ['x', 'y']) await f.reader.read(job(id)); return f.urls.at(-1)[1] - f.urls[from][1]; };
  await f.reader.read(job('a'));
  assert.equal(await spacing(), 250);
  f.advance(10 * 60_000);
  assert.equal(await spacing(), 125);
});

test('the description host is configuration with an HTTPS default', () => {
  assert.deepEqual(descriptionConfigFromEnv({}), { origin: 'https://jobseek-assets.colophon-group.org', requestsPerMinute: 480 });
  assert.deepEqual(descriptionConfigFromEnv({ JUSTUP_DESCRIPTION_ORIGIN: 'https://assets.example/', JUSTUP_DESCRIPTION_REQUESTS_PER_MINUTE: '60' }),
    { origin: 'https://assets.example', requestsPerMinute: 60 });
  for (const [name, value] of [['ORIGIN', 'http://assets.example'], ['ORIGIN', 'https://assets.example/path'], ['REQUESTS_PER_MINUTE', '1.5']]) {
    assert.throws(() => descriptionConfigFromEnv({ [`JUSTUP_DESCRIPTION_${name}`]: value }), /Invalid runtime configuration/);
  }
});

test('description text keeps visible content only', () => {
  assert.equal(htmlText('<div>Hello &amp; <b>world</b>&#33;<script>if (a<b) "</div>"</script><style>p{}</style>'
    + '<p hidden>no</p><p style="display: none">no</p><p aria-hidden="true">no</p><ul><li>One</li><li>Two&nbsp;&#x2713;</li></ul>'
    + '<br><img src=x>after<!-- comment --> end</div>'), 'Hello & world!\nOne\nTwo ✓\nafter end');
  assert.throws(() => htmlText('<div>'.repeat(1025)), { code: 'invalid_html' });
  assert.equal(htmlText('x < y and a<b c'), 'x < y and a<b c');
  assert.equal(htmlText('<p>kept</p><a href="unterminated'), 'kept\n<a href="unterminated');
});

test('description text is linear in the input: pathological 512 KiB bodies parse quickly', () => {
  const size = 512 * 1024, fill = (unit) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  for (const body of [fill('<a '), fill('<a "'), fill('<script></script>'), fill('<!--'), fill('a<b '),
    '<div>'.repeat(1000) + fill('</x>').slice(5000), '<span>' + fill('<div></div>')]) {
    // The best of three runs, so a busy machine does not fail a linear parser.
    const elapsed = Math.min(...[0, 1, 2].map(() => { const started = performance.now(); htmlText(body); return performance.now() - started; }));
    assert.ok(elapsed < 200, `${body.slice(0, 16)}… took ${Math.round(elapsed)} ms`);
  }
});
