// Bounded live transport contracts, independent of browser rendering.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiClient } from './client.ts';
import { decodeLiveSnapshot, decodeLiveUnavailable, decodeShownRows, LiveFrameParser, liveResultsPath, readLiveResults, type EventFrame } from './liveResults.ts';
const id = 'A'.repeat(43);
const envelope = () => ({ schemaVersion: 1, scope: 'active_search', searchId: 's', revision: 1, asOf: '2026-11-02T12:00:00Z', reason: 'changed', basis: 'import-1', access: 'paid', newestVisible: '2026-11-01T12:00:00.000Z' as string | null, searches: [{ searchId: 's', revision: 1, items: [], continuation: { state: 'exhausted', cursor: null }}] });
test('event decoder rejects foreign revisions, unbounded prefixes, a missing basis and unsupported events', t => {
  t.mock.method(console, 'error', () => {});
  assert.equal(decodeLiveSnapshot(envelope(), 's', 1).reason, 'changed');
  assert.equal(decodeLiveSnapshot({ ...envelope(), newestVisible: null }, 's', 1).newestVisible, null);
  for (const value of [{ ...envelope(), newestVisible: undefined }, { ...envelope(), newestVisible: 'today' }, { ...envelope(), revision: 2 }, { ...envelope(), searches: [] }, { ...envelope(), schemaVersion: 2 }, { ...envelope(), reason: 'fake' }, { ...envelope(), basis: undefined }, { ...envelope(), basis: '' }, { ...envelope(), access: undefined }]) assert.throws(() => decodeLiveSnapshot(value, 's', 1));
  const position = (id: string) => ({ id, title: 'Role', company: { id: 'c', name: 'Company' }, sourceUrl: 'https://example.test/' + id, firstObserved: '2026-11-01T12:00:00Z', locations: [], employmentTypes: [], salary: null });
  const oversized = envelope();
  assert.throws(() => decodeLiveSnapshot({ ...oversized, searches: [{ ...oversized.searches[0], items: Array.from({ length: 97 }, (_, i) => position(String(i))) }] }, 's', 1));
  assert.throws(() => decodeLiveSnapshot({ ...oversized, searches: [{ ...oversized.searches[0], items: [position('x'), position('x')] }] }, 's', 1));
  const unreadable = { ...oversized, searches: [{ ...oversized.searches[0], items: [position('x'), { ...position('y'), title: null }] }] };
  assert.deepEqual(decodeLiveSnapshot(unreadable, 's', 1).page.items.map(item => item.id), ['x'], 'a position that cannot be read is left out');
  assert.throws(() => decodeLiveUnavailable({ schemaVersion: 1, reason: 'zero', retryAfterMs: 1000 }));
  assert.equal(decodeLiveUnavailable({ schemaVersion: 1, reason: 'authority_lost', retryAfterMs: 1000 }), 'authority_lost');
});
test('an event without a readable position ends the stream and leaves the list on screen', async () => {
  const position = (id: string, title: string | null) => ({ id, title, company: { id: 'c', name: 'Company' }, sourceUrl: 'https://example.test/' + id, firstObserved: '2026-11-01T12:00:00Z', locations: [], employmentTypes: [], salary: null });
  const event = (items: unknown[]) => `id: ${id}\nevent: snapshot\ndata: ${JSON.stringify({ ...envelope(), searches: [{ ...envelope().searches[0], items }] })}\n\n`;
  const body = event([position('x', 'Role')]) + event([position('x', null), position('y', null)]);
  let shown: string[] = [];
  await assert.rejects(readLiveResults(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }), new AbortController().signal,
    frame => { shown = decodeLiveSnapshot(JSON.parse(frame.data), 's', 1).page.items.map(item => item.id); }), /position title/);
  assert.deepEqual(shown, ['x']);
});
test('an answer about shown rows names only rows of this question', async () => {
  const answer = { searchId: 's', revision: 1, matching: ['b'] };
  assert.deepEqual(decodeShownRows(answer, 's', 1, ['a', 'b']), new Set(['b']));
  for (const value of [{ ...answer, searchId: 'other' }, { ...answer, revision: 2 }, { ...answer, matching: ['c'] }, { ...answer, matching: null }]) assert.throws(() => decodeShownRows(value, 's', 1, ['a', 'b']));
  let sent: { path: string; init: RequestInit } | undefined;
  const client = new ApiClient({ fetch: (async (input, init) => { sent = { path: String(input), init: init! }; return Response.json(answer); }) as typeof fetch });
  await assert.rejects(client.getMatchingRows('s', 1, ['a', 'b'], new AbortController().signal, 'visitor'), { name: 'ApiError' });
  assert.equal(sent, undefined);
});
test('incremental SSE supports split CRLF, comments and multiline JSON, with bounded unfinished frames', () => {
  const frames: EventFrame[] = [], parser = new LiveFrameParser(frame => frames.push(frame));
  for (const part of [': heartbeat\r\n\r\nretry: 1000\n\nid: ' + id + '\r', '\nevent: snapshot\ndata: {\n', 'data: "ok":true}\n\n']) parser.push(part);
  assert.deepEqual(frames, [{ id, event: 'snapshot', data: '{\n"ok":true}' }]);
  assert.throws(() => new LiveFrameParser(() => {}).push('x'.repeat(1_048_577)));
  const unfinished = new LiveFrameParser(() => {});
  assert.throws(() => { for (let i = 0; i < 2000; i++) unfinished.push('data: ' + 'x'.repeat(1000) + '\n'); });
});
test('stream cancellation releases a waiting reader and rejects JSON transport', async () => {
  let cancelled = false;
  const request = new AbortController();
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const reading = readLiveResults(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }), request.signal, () => {});
  request.abort(); await reading;
  assert.equal(cancelled, true);
  await assert.rejects(readLiveResults(new Response('{}'), new AbortController().signal, () => {}));
});
test('same-origin transport resumes exact scope with Last-Event-ID and session suspension blocks late chunks', async () => {
  const chunks: Uint8Array[] = [], encoder = new TextEncoder(); let controller!: ReadableStreamDefaultController<Uint8Array>; let options!: RequestInit; let path = '';
  const client = new ApiClient({ fetch: (async (input, init) => {
    path = String(input); options = init!;
    return new Response(new ReadableStream({ start(value) { controller = value; }, cancel() {} }), { headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch });
  const request = new AbortController();
  const reading = client.streamResults('visitor', 's', 1, 'de', id, request.signal, frame => chunks.push(encoder.encode(frame.data)));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(path, liveResultsPath('visitor', 's', 1, 'de'));
  assert.equal((options.headers as Record<string, string>)['Last-Event-ID'], id);
  assert.equal(options.credentials, 'same-origin');
  client.suspendSession();
  try { controller.enqueue(encoder.encode(`id: ${id}\nevent: snapshot\ndata: {}\n\n`)); } catch {}
  await reading; assert.deepEqual(chunks, []);
  await assert.rejects(client.streamResults('account', 's', 1, 'en', null, request.signal, () => {}), { name: 'AbortError' });
});
