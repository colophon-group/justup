// Retained browser/Worker → real HTTP SSE and SQLite imports. No API interception.
import { expect, test } from '@playwright/test';
import { READER, signInWithCode } from './sign-in.mjs';
import { startVisitorRuntime } from '../assembled/visitor-runtime.mjs';
import { endFreeWeek } from '../../server/sign-in-test-helper.mjs';
import { createHash } from 'node:crypto';
import { liveResultsPath, validEventId } from '../../web/src/api/liveResults.ts';
import { decodeResults } from '../../web/src/api/decode.ts';

const streamPath = '/api/v1/workspace/events';
const snapshotDeadlineMs = 20_000;

function isWorkspaceStream(response, origin) {
  const url = new URL(response.url());
  return url.origin === origin && url.pathname === streamPath && url.searchParams.get('locale') === 'en'
    && response.request().method() === 'GET';
}

function isSearchStream(response, search) {
  const query = new URL(response.url()).searchParams;
  return query.get('searchId') === search.id && query.get('revision') === String(search.revision);
}

async function connectedSnapshot(page, response) {
  const startedAt = response.request().timing().startTime;
  const headers = response.headers();
  if (response.status() !== 200 || response.request().redirectedFrom() !== null
      || !/^text\/event-stream(?:;|$)/i.test(headers['content-type'] ?? '')
      || !/\bprivate\b/i.test(headers['cache-control'] ?? '')
      || !/\bno-store\b/i.test(headers['cache-control'] ?? '')
      || !/\bnoindex\b/i.test(headers['x-robots-tag'] ?? '')) {
    throw new Error('Invalid live stream response boundary.');
  }
  // The application displays this only after decoding an accepted snapshot.
  // Record an upper bound that includes browser rendering and test observation.
  const remainingMs = snapshotDeadlineMs - (Date.now() - startedAt);
  if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > snapshotDeadlineMs) {
    throw new Error('Live stream response missed its deadline.');
  }
  await Promise.race([
    expect(page.locator('#live-status')).toContainText('Live results connected.', { timeout: remainingMs }),
    response.finished().then(() => { throw new Error('Live stream closed before its snapshot was observed.'); }),
  ]);
  const observedMs = Math.ceil(Date.now() - startedAt);
  if (observedMs < 0 || observedMs > snapshotDeadlineMs) throw new Error('Live stream snapshot missed its deadline.');
  return observedMs;
}

async function openLiveStream(page, origin, submitSearch) {
  const [response] = await Promise.all([
    page.waitForResponse(value => isWorkspaceStream(value, origin), { timeout: 110_000 }),
    submitSearch(),
  ]);
  if (response.request().headers()['last-event-id'] !== undefined) {
    throw new Error('A new search unexpectedly reused a stream identity.');
  }
  return { response, firstSnapshotMs: await connectedSnapshot(page, response) };
}

async function verifyResumeIdentity(page, search, eventId) {
  if (!validEventId(eventId)) throw new Error('Reopened browser stream has an invalid event identity.');
  // A well-formed unknown token also opens successfully. Ask for one frame
  // with the exact observed header and require the server to recognize it.
  const resumed = await page.evaluate(async ({ path, eventId, searchId, revision, deadline }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deadline);
    try {
      const response = await fetch(path, {
        credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal,
        headers: { Accept: 'text/event-stream', 'Last-Event-ID': eventId },
      });
      if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'text/event-stream' || !response.body) return false;
      const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
      let text = '', size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return false;
        size += value.byteLength;
        if (size > 1_048_640) return false;
        text += decoder.decode(value, { stream: true });
        for (let end = text.indexOf('\n\n'); end !== -1; end = text.indexOf('\n\n')) {
          const lines = text.slice(0, end).split('\n');
          text = text.slice(end + 2);
          const payload = lines.find(line => line.startsWith('data: '));
          if (!payload) continue;
          const snapshot = JSON.parse(payload.slice(6));
          return lines.includes('event: snapshot') && snapshot.schemaVersion === 1
            && snapshot.scope === 'active_search' && snapshot.searchId === searchId
            && snapshot.revision === revision && snapshot.reason === 'resumed';
        }
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }, { path: accountStreamUrl(search), eventId,
    searchId: search.id, revision: search.revision, deadline: snapshotDeadlineMs });
  if (!resumed) throw new Error('The server did not recognize the browser resume identity.');
}

async function verifyStreamReconnect(page, origin, opening, acceptedSearch, sourceUrl) {
  if (!isSearchStream(opening.response, acceptedSearch)) throw new Error('Initial stream search identity changed.');
  const sourceRow = await page.evaluateHandle(url =>
    [...document.querySelectorAll('a.posting-link')].find(link => link.href === url)?.closest('[data-job]') ?? null,
  sourceUrl);
  try {
    if (!await sourceRow.evaluate(row => Boolean(row?.isConnected))) {
      throw new Error('Expected source row is absent before reconnect.');
    }
    await Promise.all([
      page.waitForEvent('requestfailed', { predicate: request => request === opening.response.request(), timeout: 10_000 }),
      page.locator('#account-open').click(),
    ]);
    await expect(page.locator('#settings-dialog')).toBeVisible();
    await expect(page.locator('#live-status')).toContainText('Live results connected.');
    const [response] = await Promise.all([
      page.waitForResponse(value => isWorkspaceStream(value, origin) && isSearchStream(value, acceptedSearch),
        { timeout: snapshotDeadlineMs }),
      page.keyboard.press('Escape'),
    ]);
    const reconnectSnapshotMs = await connectedSnapshot(page, response);
    await verifyResumeIdentity(page, acceptedSearch, response.request().headers()['last-event-id']);
    if (!await sourceRow.evaluate(row => row.isConnected
        && [...document.querySelectorAll('[data-job]')].filter(value => value.dataset.job === row.dataset.job).length === 1)) {
      throw new Error('Reconnect replaced or duplicated the accepted source row.');
    }
    return { firstSnapshotMs: opening.firstSnapshotMs, reconnectSnapshotMs };
  } finally {
    await sourceRow.dispose();
  }
}

function accountStreamUrl(search) {
  return liveResultsPath('account', search.id, search.revision, 'en');
}

// Qualify an actual arrival while holding one reader and one connected response.
// A later operator readback ties the observed import generation to the source receipt.
async function verifyFeedArrival(page, { opening, search, sourceUrl, baselineGeneration, read, observeImport, timeout = 150_000 }) {
  if (!isSearchStream(opening.response, search) || search.configuration?.residualAi !== null) {
    throw new Error('Feed arrival needs the exact primary-only search stream.');
  }
  const resultsPath = `/api/v1/searches/${encodeURIComponent(search.id)}/results?revision=${search.revision}&limit=50`;
  const results = async () => {
    const { status, json } = await read(resultsPath);
    const page = decodeResults(json), asOf = Date.parse(json.asOf);
    if (status !== 200 || page.searchId !== search.id || page.revision !== search.revision
      || page.ai.status !== 'not_required' || page.coverage?.kind !== 'imported_snapshot' || page.coverage.stale !== false
      || !Number.isFinite(asOf) || Math.abs(Date.now() - asOf) >= 30_000) throw new Error('Search results are out of scope or stale.');
    return { items: page.items, asOf };
  };
  const before = await results();
  if (!before.items.some(item => item.sourceUrl === sourceUrl)) throw new Error('The reviewed reading anchor is absent.');
  const row = await page.evaluateHandle(url => [...document.querySelectorAll('#feed a.posting-link')]
    .find(link => link.href === url)?.closest('[data-job]') ?? null, sourceUrl);
  let selection;
  try {
    selection = await row.evaluateHandle(anchor => {
      if (!anchor?.isConnected) throw new Error('The reading anchor is outside the rendered results.');
      anchor.scrollIntoView({ block: 'start', behavior: 'instant' });
      const link = anchor.querySelector('.posting-link');
      link.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(link);
      const selected = getSelection();
      selected.removeAllRanges();
      selected.addRange(range);
      return { anchor, link, text: selected.toString() };
    });
    // Let the application settle the scroll so this measures an idle reader.
    await page.waitForTimeout(250);
    const anchorTop = await selection.evaluate(({ anchor, link, text }) => {
      const bounds = anchor.getBoundingClientRect();
      if (document.activeElement !== link || !text || getSelection().toString() !== text
        || scrollY <= 0 || bounds.bottom <= 0 || bounds.top >= innerHeight) throw new Error('Could not establish the reader position.');
      return bounds.top;
    });
    if (await observeImport() !== baselineGeneration) throw new Error('Import changed before the reader baseline.');
    await expect(page.locator('#new-results')).toHaveCount(0);
    const startedAt = Date.now();
    const arrival = await Promise.race([
      page.waitForFunction(asOf => {
        const found = [...document.querySelectorAll('#feed [data-job].is-new')]
          .find(item => Date.parse(item.querySelector('time')?.dateTime) > asOf);
        return found ? { id: found.dataset.job, sourceUrl: found.querySelector('.posting-link')?.href,
          firstObserved: found.querySelector('time').dateTime } : false;
      }, before.asOf, { timeout }).then(async handle => {
        try { return await handle.jsonValue(); } finally { await handle.dispose(); }
      }),
      opening.response.finished().then(() => { throw new Error('The stream closed before the feed arrival.'); }),
    ]);
    const observedAfterMs = Date.now() - startedAt;
    if (observedAfterMs < 0 || observedAfterMs > timeout) throw new Error('The feed arrival missed its observation window.');
    const generation = await observeImport();
    if (generation === baselineGeneration || before.items.some(item => item.id === arrival.id)) throw new Error('The observed posting did not come from a new import.');
    const after = await results();
    const published = after.items.find(item => item.id === arrival.id);
    if (published?.sourceUrl !== arrival.sourceUrl || published?.firstObserved !== arrival.firstObserved
      || Date.parse(arrival.firstObserved) > after.asOf || await observeImport() !== generation) {
      throw new Error('Could not bind the arriving posting to the new import.');
    }
    const stable = await selection.evaluate(({ anchor, link, text }, top) => anchor.isConnected && link.isConnected
      && anchor.querySelector('.posting-link') === link && document.activeElement === link && getSelection().toString() === text
      && Math.abs(anchor.getBoundingClientRect().top - top) <= 1, anchorTop);
    if (!stable) throw new Error('The feed arrival moved the reader or replaced the selected row.');
    const rendered = page.locator(`[data-job=${JSON.stringify(arrival.id)}]`);
    await expect(rendered).toHaveCount(1);
    await expect(page.locator('#live-arrivals')).toContainText(/new matching positions? added\./);
    await page.locator('#new-results').click();
    await expect(rendered.locator('.posting-link')).toBeFocused();
    const sourcePostingSha256 = createHash('sha256').update(JSON.stringify([arrival.id, arrival.sourceUrl, arrival.firstObserved])).digest('hex');
    return { baselineGeneration, baselineAsOf: new Date(before.asOf).toISOString(),
      arrivalGeneration: generation, firstObserved: arrival.firstObserved,
      sourcePostingSha256, observedAfterMs, readerPreserved: true };
  } finally {
    await selection?.dispose();
    await row.dispose();
  }
}

test.use({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 1100 } });
let runtime, initial, clock;
const DAY = 86400000;
test.beforeEach(async () => { initial = Date.now(); clock = initial; runtime = await startVisitorRuntime({ now: () => clock, plusOpenedAt: '2026-01-01T00:00:00Z' }); });
test.afterEach(async () => { await runtime?.close(); });

function job(id, firstObserved, changes = {}) {
  return { id, companyId: 'assembled', companyName: 'Assembled Company', companySlug: 'assembled', title: `Engineer ${id}`,
    sourceUrl: `https://example.org/careers/${id}`, active: true, reserved: false, hasContent: true,
    firstObserved: new Date(firstObserved).toISOString(), lastObserved: new Date(clock).toISOString(), locales: ['en'], locations: [], employmentTypes: [], seniority: null,
    salary: null, bodyText: null, evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(clock).toISOString(),
      bodyFetchedAt: null, bodyUrl: null, bodySha256: null, textSha256: null, bodyBytes: 0, normalizationVersion: 1, truncated: false }, ...changes };
}
function baseline() {
  return Array.from({ length: 32 }, (_, index) => job(index ? `baseline-${String(index).padStart(2, '0')}` : 'assembled-engineer', initial - 3 * DAY - index * 3600000));
}
// Every run observes its whole sweep at the current clock.
function importJobs(jobs, observations = []) {
  const at = new Date(clock).toISOString();
  runtime.app.store.importSnapshot({ schemaVersion: 1, snapshotAt: at, verifiedAt: at, observations,
    jobs: jobs.map(row => ({ ...row, lastObserved: at, evidence: { ...row.evidence, metadataFetchedAt: at } })) });
}
async function startSearch(page, account = false) {
  await page.goto(runtime.origin);
  if (account) {
    await page.locator('#header-sign-in').click();
    await signInWithCode(page, { email: READER, code: runtime.codeFor });
    await expect(page.locator('#header-sign-in')).toBeHidden();
  }
  await page.locator('#query').fill('Engineer');
  const submitSearch = () => page.locator('#job-search button[type=submit]').click();
  const opening = account ? await openLiveStream(page, runtime.origin, submitSearch) : null;
  if (opening === null) await submitSearch();
  await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible();
  await expect(page.locator('#live-status')).toContainText('Live results connected.');
  // The initial valid frame may be coalesced until the submit gesture finishes.
  await page.waitForTimeout(200);
  await expect.poll(() => runtime.liveConnections()).toBe(1);
  return opening;
}
async function reveal(page, count) {
  for (let attempt = 0; attempt < count + 4 && await page.locator('[data-job]').count() < count; attempt++) {
    await page.locator('#feed-tail').scrollIntoViewIfNeeded();
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(480);
  }
  await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThanOrEqual(count);
}
async function holdReader(page) {
  await page.locator('[data-job="baseline-05"]').evaluate(row => {
    row.scrollIntoView({ block: 'start', behavior: 'instant' });
    row.querySelector('.posting-link').focus({ preventScroll: true });
    const range = document.createRange(); range.selectNodeContents(row.querySelector('.posting-link'));
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    window.liveHeld = { row, link: document.activeElement, text: selection.toString() };
  });
  // Finish the reading gesture before measuring the stable pre-arrival position.
  await page.waitForTimeout(250);
  await page.evaluate(() => { window.liveHeld.top = window.liveHeld.row.getBoundingClientRect().top; });
}
async function expectReader(page) {
  expect(await page.evaluate(() => ({ node: window.liveHeld.row === document.querySelector('[data-job="baseline-05"]'),
    focus: window.liveHeld.link === document.activeElement, selection: getSelection().toString() === window.liveHeld.text,
    offset: Math.abs(window.liveHeld.row.getBoundingClientRect().top - window.liveHeld.top), animations: window.liveHeld.row.getAnimations().length })))
    .toEqual({ node: true, focus: true, selection: true, offset: 0, animations: 0 });
}

test('real visitor arrivals preserve the reader and resume the actual event identity without duplicate New rows', async ({ page }) => {
  const rows = baseline(); importJobs(rows); await startSearch(page); await reveal(page, 16); await holdReader(page);
  await expect(page.locator('#new-results')).toHaveCount(0);
  const arrival = job('live-arrival', initial - 2 * DAY - 3600000);
  importJobs([...rows, arrival]);
  await expect(page.locator('[data-job="live-arrival"]')).toHaveCount(1);
  await expect(page.locator('#new-results')).toHaveText('1 new ↑');
  await expectReader(page);
  const beforeReconnect = runtime.calls.filter(call => call.path === '/api/v1/visitor/workspace/events').length;
  runtime.dropLiveConnections();
  await expect(page.locator('#live-status')).not.toContainText('Live results connected.');
  await expect.poll(() => runtime.calls.filter(call => call.path === '/api/v1/visitor/workspace/events').length).toBeGreaterThan(beforeReconnect);
  await expect(page.locator('#live-status')).toContainText('Live results connected.');
  const reconnect = runtime.calls.filter(call => call.path === '/api/v1/visitor/workspace/events').at(-1);
  expect(reconnect.lastEventId).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await expect(page.locator('[data-job="live-arrival"]')).toHaveCount(1);
  await expect(page.locator('#new-results')).toHaveText('1 new ↑'); await expectReader(page);
  await page.locator('#new-results').click();
  await expect(page.locator('[data-job="live-arrival"] .posting-link')).toBeFocused();
  expect(runtime.modelCalls()).toBe(1);
  expect(runtime.calls.filter(call => call.method === 'POST' && call.path === '/api/v1/visitor/searches')).toHaveLength(1);
});

test('real account streams remove closed rows, never expose withheld arrivals and pause stale source evidence without zero claims', async ({ page }) => {
  endFreeWeek(runtime.db, runtime.db.prepare('SELECT id FROM auth_accounts WHERE email=?').get(READER).id);
  const rows = baseline(); importJobs(rows);
  const opening = await startSearch(page, true);
  const { items: [accepted] } = await (await page.request.get(runtime.origin + '/api/v1/searches')).json();
  const timings = await verifyStreamReconnect(page, runtime.origin, opening, accepted, rows[0].sourceUrl);
  expect(timings.firstSnapshotMs).toBeGreaterThanOrEqual(0);
  expect(timings.reconnectSnapshotMs).toBeGreaterThanOrEqual(0);
  await expect.poll(() => runtime.liveConnections()).toBe(1);
  await expect(verifyResumeIdentity(page, accepted, 'z'.repeat(43))).rejects.toThrow('did not recognize');
  const signedOut = await page.context().browser().newContext({ ignoreHTTPSErrors: true });
  try {
    expect((await signedOut.request.get(runtime.origin + accountStreamUrl(accepted))).status()).toBe(401);
  } finally { await signedOut.close(); }
  const hidden = job('withheld-arrival', initial - DAY, { title: 'Engineer PRIVATE_WITHHELD_ROLE' });
  importJobs([...rows.filter(row => row.id !== 'assembled-engineer'), hidden], [
    { id: 'assembled-engineer', active: false, observedAt: new Date(clock).toISOString() },
  ]);
  await expect(page.locator('[data-job="assembled-engineer"]')).toHaveCount(0);
  await expect(page.locator('[data-job="withheld-arrival"]')).toHaveCount(0);
  await expect(page.locator('#feed')).not.toContainText('PRIVATE_WITHHELD_ROLE');
  await expect(page.locator('#new-results')).toHaveCount(0);
  expect(runtime.calls.some(call => call.path === '/api/v1/workspace/events' && call.status === 200)).toBe(true);
  const streamsBeforeAging = runtime.calls.filter(call => call.path === '/api/v1/workspace/events').length;
  clock += 2 * DAY; runtime.refreshHeartbeat();
  // Business-time advancement also reaches the real server's connection lifetime.
  // Reopen through the browser's bounded retry before expecting stale coverage.
  await expect.poll(() => runtime.calls.filter(call => call.path === '/api/v1/workspace/events').length).toBeGreaterThan(streamsBeforeAging);
  await expect(page.locator('[data-job]')).toHaveCount(0);
  await expect(page.locator('#feed-status')).toContainText('Listings are out of date.');
  await expect(page.locator('#feed-status')).not.toContainText('No matches for this search');
  await expect(page.locator('#header-sign-in')).toBeHidden();
  expect(runtime.modelCalls()).toBe(1);
});

test('the arrival observer preserves the reader through an advancing HTTP import generation', async ({ page }) => {
  const owner = runtime.db.prepare("SELECT id FROM auth_accounts WHERE email=?").get(READER).id;
  runtime.db.prepare("INSERT INTO access_subscriptions VALUES(?,?,1,'active','monthly',?,0)").run('synthetic-arrival', owner, clock + DAY);
  const rows = baseline(); importJobs(rows);
  const opening = await startSearch(page, true);
  await reveal(page, 12);
  const read = async path => {
    const response = await page.request.get(runtime.origin + path);
    return { status: response.status(), json: await response.json() };
  };
  const { json: { items: [search] } } = await read('/api/v1/searches');
  const generation = async () => (await read('/api/v1/version')).json.importGeneration;
  const baselineGeneration = await generation();
  const baselineRead = Promise.withResolvers();
  let observations = 0;
  const observed = verifyFeedArrival(page, { opening, search, sourceUrl: rows[5].sourceUrl, baselineGeneration, read,
    observeImport: async () => {
      const current = await generation();
      if (++observations === 1) baselineRead.resolve();
      return current;
    }, timeout: 10_000 });
  await Promise.race([baselineRead.promise, observed]);
  await page.waitForTimeout(150);
  const older = job('synthetic-backfill', initial - DAY);
  clock = Date.now(); runtime.refreshHeartbeat();
  importJobs([...rows, older]);
  await expect(page.locator('[data-job="synthetic-backfill"].is-new')).toHaveCount(1);
  const arrival = job('synthetic-live-arrival', clock);
  importJobs([...rows, older, arrival]);
  const evidence = await observed;
  expect(evidence).toMatchObject({ baselineGeneration, arrivalGeneration: await generation(),
    firstObserved: arrival.firstObserved, sourcePostingSha256: expect.stringMatching(/^[a-f0-9]{64}$/), readerPreserved: true });
  expect(evidence.arrivalGeneration).not.toBe(baselineGeneration);
  expect(evidence).not.toHaveProperty('sourceUrl');
  expect(runtime.modelCalls()).toBe(1);
  expect(runtime.calls.filter(call => call.path === '/api/v1/workspace/events')).toHaveLength(1);
});
