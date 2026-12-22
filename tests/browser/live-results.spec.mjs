// Real incremental HTTP stream plus deterministic canonical events; no providers or deployed claims.
import { test, expect } from '@playwright/test';
import { liveFixture } from './live-results-fixture.mjs';
import { access, job, session, search } from './api-fixture.mjs';
let fixture;
test.beforeEach(async ({ page, context }) => {
  fixture = await liveFixture(); await page.setViewportSize({ width: 1280, height: 900 });
  await context.route('https://employer.test/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
});
test.afterEach(async () => { await fixture?.close(); });
async function open(page) {
  await page.goto(fixture.origin);
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await expect.poll(() => fixture.streams.length).toBe(1);
  fixture.snapshot({ reason: 'initial' });
  await expect(page.locator('#live-status')).toContainText('Live results connected.');
}
async function reveal(page, count) {
  for (let i = 0; i < count + 3 && await page.locator('[data-job]').count() < count; i++) {
    await page.locator('#feed-tail').scrollIntoViewIfNeeded();
    await page.waitForTimeout(480);
  }
  await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThanOrEqual(count);
}
test('live insertion preserves keyed nodes, anchor, focused link and selected text; duplicate recovery stays quiet', async ({ page }) => {
  await open(page); await reveal(page, 8);
  await page.locator('[data-job="job-6"]').evaluate(row => { row.scrollIntoView({ block: 'start' }); row.querySelector('.posting-link').focus({ preventScroll: true }); window.heldRow = row; window.heldLink = row.querySelector('.posting-link'); const range = document.createRange(); range.selectNodeContents(row.querySelector('.posting-link')); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); window.heldText = selection.toString(); window.heldTop = row.getBoundingClientRect().top; });
  // Establish the settled reading position after native selection/scroll layout.
  await page.waitForTimeout(250);
  await page.evaluate(() => { window.heldTop = window.heldRow.getBoundingClientRect().top; });
  const fresh = { ...job(99), firstObserved: '2026-11-02T11:00:00Z' };
  fixture.setJobs([fresh, ...fixture.jobs]); const delivered = fixture.snapshot();
  await expect(page.locator('[data-job="job-99"]')).toHaveCount(1);
  await expect(page.locator('#new-results')).toHaveText('1 new ↑');
  await expect(page.locator('#live-arrivals')).toHaveText('1 new matching position added.');
  expect(await page.evaluate(() => ({ row: window.heldRow === document.querySelector('[data-job="job-6"]'), link: window.heldLink === document.activeElement, selection: getSelection().toString() === window.heldText, offset: Math.abs(window.heldRow.getBoundingClientRect().top - window.heldTop), animations: window.heldRow.getAnimations().length }))).toEqual({ row: true, link: true, selection: true, offset: 0, animations: 0 });
  fixture.snapshot({ id: delivered.id }); fixture.snapshot({ reason: 'resumed' });
  await expect(page.locator('[data-job="job-99"]')).toHaveCount(1);
  await expect(page.locator('#new-results')).toHaveText('1 new ↑');
  await page.locator('#new-results').click();
  await expect(page.locator('[data-job="job-99"] .posting-link')).toBeFocused();
  const popup = page.waitForEvent('popup'); await page.locator('[data-job="job-99"] .posting-link').click(); (await popup).close();
  await expect(page.locator('[data-job="job-99"]')).toHaveClass(/viewed/);
  await expect(page.locator('#new-results')).toHaveCount(0);
});
test('partial snapshots and buffered older rows remain paced and never New; only the answer about a shown row removes it', async ({ page }) => {
  await open(page); await reveal(page, 7);
  await page.evaluate(() => window.scrollTo(0, 0));
  const count = await page.locator('[data-job]').count();
  fixture.snapshot({ items: fixture.jobs.slice(0, 20) });
  await page.waitForTimeout(1000);
  expect(await page.locator('[data-job]').count()).toBe(count);
  await expect(page.locator('.is-new')).toHaveCount(0);
  const saved = await page.locator('[data-job="job-6"]').elementHandle();
  fixture.snapshot({ items: fixture.jobs.slice(0, 2) });
  await expect(page.locator('[data-job="job-6"]')).toHaveCount(1);
  expect(await saved.evaluate(element => element === document.querySelector('[data-job="job-6"]'))).toBe(true);
  expect(fixture.questions()).toEqual([]);
  fixture.setJobs(fixture.jobs.filter(item => item.id !== 'job-6')); fixture.snapshot({ items: fixture.jobs.slice(0, 2) });
  await expect(page.locator('[data-job="job-6"]')).toHaveCount(0);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded(); const before = await page.locator('[data-job]').count();
  await page.waitForTimeout(200); expect(await page.locator('[data-job]').count()).toBe(before);
  await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThan(before);
  await expect(page.locator('.is-new')).toHaveCount(0);
});
test('reconnect sends Last-Event-ID; dialog and hidden document cancel streams and do not consume reveals', async ({ page }) => {
  await open(page);
  const baseline = fixture.snapshot({ reason: 'resumed', items: [{ ...fixture.jobs[0], title: 'Reconnect acknowledged' }, ...fixture.jobs.slice(1)] });
  await expect(page.locator('[data-job="job-1"] .job-title')).toHaveText('Reconnect acknowledged');
  fixture.disconnect(); await expect.poll(() => fixture.streams.length).toBe(2);
  expect(fixture.streams[1].call.headers['last-event-id']).toBe(baseline.id);
  fixture.snapshot({ reason: 'resumed' });
  await page.locator('#account-open').click();
  await expect(page.locator('#settings-dialog')).toBeVisible();
  await expect.poll(() => fixture.streams[1].closed).toBe(true);
  const count = await page.locator('[data-job]').count(); await page.waitForTimeout(700); expect(await page.locator('[data-job]').count()).toBe(count);
  await page.keyboard.press('Escape'); await expect.poll(() => fixture.streams.length).toBe(3);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => fixture.streams[2].closed).toBe(true);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => fixture.streams.length).toBeGreaterThanOrEqual(4);
  fixture.snapshot({ reason: 'recovery' }); await expect(page.locator('.is-new')).toHaveCount(0);
});
test('revision rejection and authority loss cannot repopulate private rows; manual recovery never interprets', async ({ page }) => {
  await open(page);
  fixture.snapshot({ items: [{ ...job(98), firstObserved: '2026-11-02T11:00:00Z' }], revision: 2 });
  await expect(page.locator('[data-job="job-98"]')).toHaveCount(0);
  fixture.setSession(session({ user: null, visitor: null, capabilities: { sse: false, search: false, visitorSearch: false } }));
  fixture.unavailable('authority_lost');
  // The rejected revision terminates its connection; reconnect then delivers the authority loss.
  await expect.poll(() => fixture.streams.length).toBeGreaterThanOrEqual(2);
  fixture.unavailable('authority_lost');
  await expect(page.locator('[data-job]')).toHaveCount(0);
  expect(fixture.changedSearches()).toEqual([]);
});
test('a snapshot shorter than the loaded pages preserves older paginated rows and recovers a stale cursor without New', async ({ page }) => {
  const many = Array.from({ length: 120 }, (_, index) => ({ ...job(index + 1), firstObserved: new Date(Date.UTC(2026, 10, 1, 12, 0, -index)).toISOString() }));
  fixture.setJobs(many);
  await page.goto(fixture.origin); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await expect.poll(() => fixture.streams.length).toBe(1);
  fixture.snapshot({ items: many.slice(0, 2), reason: 'initial' });
  await reveal(page, 13);
  await expect.poll(() => fixture.calls.filter(call => call.path.endsWith('/results')).length).toBeGreaterThanOrEqual(2);
  const loaded = fixture.calls.filter(call => call.path.endsWith('/results'));
  expect(loaded[1].query.cursor).toBe('12');
  const row = await page.locator('[data-job="job-13"]').elementHandle();
  fixture.staleCursor(); fixture.snapshot({ items: many.slice(0, 4) });
  await reveal(page, 25);
  const reads = fixture.calls.filter(call => call.path.endsWith('/results'));
  expect(reads.some((call, index) => call.query.cursor === '24' && !reads[index + 1]?.query.cursor)).toBe(true);
  expect(await row.evaluate(element => element === document.querySelector('[data-job="job-13"]'))).toBe(true);
  await expect(page.locator('.is-new')).toHaveCount(0);
  await expect(page.locator('#new-results')).toHaveCount(0);
});
test('a settled reconnect keeps its evidence notice and fetches only when retained results are missing', async ({ page }) => {
  const confirmed = fixture.jobs.slice(0, 13);
  const prefix = confirmed.slice(0, 12);
  const ai = 'insufficient_evidence';
  fixture.setJobs(confirmed, ai);
  await page.goto(fixture.origin);
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await expect.poll(() => fixture.streams.length).toBe(1);
  const initial = fixture.snapshot({ items: prefix, reason: 'initial' });
  await reveal(page, 13);

  const notice = 'Some positions lacked enough evidence to confirm a match.';
  await expect(page.locator('#feed-status')).toHaveText(notice);
  const reads = () => fixture.calls.filter(call => call.path.endsWith('/results'));
  expect(reads().map(call => call.query.cursor)).toEqual([undefined, '12']);
  const older = await page.locator('[data-job="job-13"]').elementHandle();
  fixture.disconnect();
  await expect.poll(() => fixture.streams.length).toBe(2);
  expect(fixture.streams[1].call.headers['last-event-id']).toBe(initial.id);
  fixture.snapshot({ items: prefix, reason: 'resumed' });
  await expect(page.locator('#live-status')).toContainText('Live results connected.');
  await expect(page.locator('#feed-status')).toHaveText(notice);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await page.waitForTimeout(550);
  expect(reads()).toHaveLength(2);

  fixture.setJobs(fixture.jobs.slice(0, 14), ai);
  fixture.snapshot({ items: prefix });
  await reveal(page, 14);
  await expect(page.locator('[data-job="job-14"]')).toBeVisible();
  await expect(page.locator('#feed-status')).toHaveText(notice);
  expect(reads().slice(2).map(call => [call.query.cursor, call.query.limit])).toEqual([[undefined, '50']]);
  expect(await older.evaluate(element => element === document.querySelector('[data-job="job-13"]'))).toBe(true);
  await expect(page.locator('#new-results')).toHaveCount(0);
});
test('pointer selection gesture coalesces live arrivals; editor caret and scroll stay stable through manual recovery', async ({ page }) => {
  await open(page); await reveal(page, 6);
  await page.locator('[data-job="job-4"]').scrollIntoViewIfNeeded();
  await page.locator('[data-job="job-4"] .posting-link').dispatchEvent('pointerdown');
  const fresh = { ...job(97), firstObserved: '2026-11-02T11:00:00Z' };
  fixture.setJobs([fresh, ...fixture.jobs]); fixture.snapshot();
  await page.waitForTimeout(300); await expect(page.locator('[data-job="job-97"]')).toHaveCount(0);
  await expect(page.locator('#live-arrivals')).toBeEmpty();
  await page.locator('[data-job="job-4"] .posting-link').dispatchEvent('pointerup');
  await expect(page.locator('[data-job="job-97"]')).toHaveCount(1);
  await expect(page.locator('#live-arrivals')).toHaveText('1 new matching position added.');
  await page.locator('#query').fill('Unsent reader text');
  await page.locator('#query').evaluate(input => { input.focus(); input.setSelectionRange(3, 9); window.editor = input; window.editorY = scrollY; });
  fixture.setJobs([{ ...job(96), firstObserved: '2026-11-02T11:30:00Z' }, fresh, ...fixture.jobs]); fixture.snapshot();
  await expect(page.locator('[data-job="job-96"]')).toHaveCount(1);
  expect(await page.locator('#query').evaluate(input => ({ same: input === window.editor && document.activeElement === input, start: input.selectionStart, end: input.selectionEnd, y: scrollY === window.editorY }))).toEqual({ same: true, start: 3, end: 9, y: true });
  await page.locator('#refresh-results').click();
  await expect(page.locator('#query')).toHaveValue('Unsent reader text');
  await expect(page.locator('#new-results')).toHaveText('2 new ↑');
  expect(fixture.changedSearches()).toEqual([]);
});
test('reduced motion removes live movement while retaining older-row viewport pacing', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' }); await open(page); await reveal(page, 7);
  await page.evaluate(() => window.scrollTo(0, 0)); const before = await page.locator('[data-job]').count();
  const fresh = { ...job(95), firstObserved: '2026-11-02T11:00:00Z' };
  fixture.setJobs([fresh, ...fixture.jobs]); fixture.snapshot(); await expect(page.locator('[data-job="job-95"]')).toHaveCount(1);
  expect(await page.locator('[data-job="job-95"]').evaluate(row => row.getAnimations().length)).toBe(0);
  await page.waitForTimeout(600); expect(await page.locator('[data-job]').count()).toBe(before + 1);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded(); const atTail = await page.locator('[data-job]').count();
  await page.waitForTimeout(200); expect(await page.locator('[data-job]').count()).toBe(atTail);
  await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThan(atTail);
});
test('active tabs, accepted revisions, interface locale and owner changes retire old stream scopes', async ({ page }) => {
  fixture.setSearch([search(), { ...search(), id: 'search-2', title: 'Second desk' }]);
  fixture.setSession(session({ capabilities: { ...session().capabilities, sse: true, viewed: true, preferences: true } }));
  await open(page); const old = fixture.snapshot();
  await page.getByRole('tab', { name: 'Second desk', exact: true }).click();
  await expect.poll(() => fixture.streams[0].closed).toBe(true);
  await expect.poll(() => fixture.streams.at(-1).call.query.searchId).toBe('search-2');
  expect(fixture.streams.at(-1).call.headers['last-event-id']).toBeUndefined();
  await page.getByRole('tab', { name: 'Library desk', exact: true }).click();
  await expect.poll(() => fixture.streams.at(-1).call.query.searchId).toBe('search-1');
  await page.locator('#account-open').click(); await page.locator('#interface-language').selectOption('de');
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await page.locator('#settings-dialog .icon-close').click();
  await expect.poll(() => fixture.streams.at(-1).call.query.locale).toBe('de');
  expect(fixture.streams.at(-1).call.headers['last-event-id']).toBeUndefined();
  fixture.setSearch(search(2)); fixture.unavailable('search_changed');
  await expect.poll(() => fixture.streams.at(-1).call.query.revision).toBe('2');
  const beforeOwner = fixture.streams.at(-1); fixture.setSession(session({ user: { id: 'other-reader', email: 'another@example.test' }, capabilities: { ...session().capabilities, sse: true } }));
  fixture.setJobs([{ ...job(91), firstObserved: '2026-11-02T11:00:00Z' }]);
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await expect.poll(() => beforeOwner.closed).toBe(true);
  await expect(page.locator('[data-job="job-91"]')).toBeVisible();
  await expect(page.locator('[data-job="job-1"]')).toHaveCount(0);
  expect(fixture.streams.at(-1).call.headers['last-event-id']).not.toBe(old.id);
  expect(fixture.changedSearches()).toEqual([]);
});
test('an HTTP authority rejection on reconnect clears private rows and rechecks the session', async ({ page }) => {
  await open(page);
  fixture.setSession(session({ user: null, visitor: null, capabilities: { sse: false, search: false, visitorSearch: false } }));
  fixture.rejectStreams(401); fixture.disconnect();
  await expect(page.locator('[data-job]')).toHaveCount(0);
  expect(fixture.calls.filter(call => call.path === '/api/v1/session').length).toBeGreaterThanOrEqual(2);
});
test('a refused stream hides private content even when the session cannot be read afterwards', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('tab', { name: 'Library desk' })).toBeVisible();
  await page.route('**/api/v1/session', route => route.abort('internetdisconnected'));
  fixture.rejectStreams(401); fixture.disconnect();
  await expect(page.locator('#live-label')).toHaveText('SERVICE UNAVAILABLE');
  await expect(page.locator('#session-private-surfaces')).toBeHidden();
  await expect(page.locator('#query')).toBeHidden();
});
test('a policy rejection revalidates authority and pauses until explicit recovery without a fabricated empty search', async ({ page }) => {
  await open(page); fixture.rejectStreams(403); fixture.disconnect();
  await expect(page.locator('#live-status')).toContainText('Live results paused.');
  await expect.poll(() => fixture.calls.filter(call => call.path === '/api/v1/session').length).toBeGreaterThanOrEqual(2);
  await expect(page.locator('[data-job="job-1"]')).toHaveCount(1);
  const connections = fixture.calls.filter(call => call.path.endsWith('/workspace/events')).length;
  await page.waitForTimeout(1200); expect(fixture.calls.filter(call => call.path.endsWith('/workspace/events')).length).toBe(connections);
  await page.locator('#refresh-results').click(); await expect.poll(() => fixture.streams.length).toBe(2);
  fixture.snapshot({ reason: 'recovery' }); await expect(page.locator('.is-new')).toHaveCount(0);
  expect(fixture.changedSearches()).toEqual([]);
});
/** Keeps every text the status regions of the page take from now on, as a screen reader would hear them. */
async function listen(page) {
  await page.evaluate(() => {
    window.heard = []; const last = new Map([...document.querySelectorAll('[role="status"]')].map(region => [region, region.textContent]));
    new MutationObserver(() => { for (const region of document.querySelectorAll('[role="status"]')) {
      const text = region.textContent; if (last.get(region) !== text) { last.set(region, text); if (text) window.heard.push(text); }
    } }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  return () => page.evaluate(() => window.heard);
}
test('a planned reconnect and an open dialog keep the results connected and say nothing', async ({ page }) => {
  await open(page); const heard = await listen(page);
  await page.evaluate(() => { const status = document.querySelector('#live-status'); window.lines = new Set();
    new MutationObserver(() => window.lines.add(status.textContent)).observe(status, { childList: true, subtree: true, characterData: true }); });
  fixture.unavailable('reconnect'); await expect.poll(() => fixture.streams.length).toBe(2);
  fixture.snapshot({ reason: 'resumed' });
  await page.locator('#account-open').click(); await expect.poll(() => fixture.streams[1].closed).toBe(true);
  await expect(page.locator('#live-status')).toContainText('Live results connected.');
  await page.keyboard.press('Escape'); await expect.poll(() => fixture.streams.length).toBe(3);
  fixture.snapshot({ reason: 'resumed' }); await page.waitForTimeout(300);
  expect(await page.evaluate(() => [...window.lines])).toEqual([]);
  expect(await heard()).toEqual([]);
});
test('a lost connection is announced once when reconnecting keeps failing, and its return once', async ({ page }) => {
  await open(page); const heard = await listen(page);
  // One failed attempt is no news.
  fixture.rejectStreams(503); fixture.disconnect(); await expect.poll(() => fixture.streams.length, { timeout: 10_000 }).toBe(2);
  fixture.snapshot({ reason: 'resumed' }); await expect(page.locator('#live-status')).toContainText('Live results connected.');
  expect(await heard()).toEqual([]);
  fixture.rejectStreams(503, 4); fixture.disconnect(); await expect.poll(() => fixture.streams.length, { timeout: 20_000 }).toBe(3);
  fixture.snapshot({ reason: 'resumed' }); await expect(page.locator('#live-supply')).toHaveText('Live results connected.');
  expect(await heard()).toEqual(['Live results paused. Check again to reconnect.', 'Live results connected.']);
});
test('requirement checks are announced at their start and end, and the hidden count at its end, while the numbers change on screen', async ({ page }) => {
  fixture.setJobs(fixture.jobs.slice(0, 2));
  fixture.setSession(session({ access: access.freePeriodEnded, capabilities: { ...session().capabilities, sse: true, viewed: true } }));
  await open(page); await expect(page.locator('#feed-status')).toContainText('No more older matches.');
  const heard = await listen(page);
  const checking = (pending, insufficientEvidence, hiddenMatches) => fixture.snapshot({ page: { continuation: { state: 'pending', cursor: null, retryAfterMs: 60_000 },
    ai: { status: 'matching', pending, insufficientEvidence }, hiddenMatches } });
  checking(30, 0, { status: 'pending', count: null });
  await expect(page.locator('#feed-status')).toContainText('30 positions still awaiting requirement checks.');
  for (const [pending, found] of [[20, 1], [10, 2], [5, 3]]) {
    checking(pending, found, { status: 'lower_bound', count: found });
    await expect(page.locator('#feed-status')).toContainText(`${pending} positions still awaiting requirement checks.`);
    await expect(page.locator('#hidden-matches-title')).toContainText(`At least ${found} recent`);
  }
  // The hidden count waits for the visible checks, so nothing is said about it yet.
  expect(await heard()).toEqual(['Looking for more matches…']);
  fixture.snapshot({ page: { ai: { status: 'complete', insufficientEvidence: 4 }, hiddenMatches: { status: 'exact', count: 3 } } });
  await expect(page.locator('#hidden-matches-title')).toHaveText('3 recent matches hidden');
  await expect.poll(async () => (await heard()).length).toBe(4);
  const [, ...ended] = await heard();
  expect(ended.sort()).toEqual(['3 recent matches hidden', '4 positions lack enough evidence to confirm a match.', 'No more older matches.The latest matches stay hidden until you have full access.']);
});
for (const [count, said] of [[12, 'At least 12 recent matches hidden'], [0, 'No recent hidden matches confirmed yet.']]) test(`a hidden count that stays a lower bound is read out once when it rests (${count})`, async ({ page }) => {
  fixture.setJobs(fixture.jobs.slice(0, 2));
  fixture.setSession(session({ access: access.freePeriodEnded, capabilities: { ...session().capabilities, sse: true, viewed: true } }));
  await open(page); await expect(page.locator('#feed-status')).toContainText('No more older matches.'); await expect(page.locator('#hidden-matches-announcement')).toBeAttached();
  // The page's own reads would end the count. They stay unanswered, so the stream alone drives it.
  await page.route('**/searches/search-1/results?*', () => {});
  const heard = await listen(page), state = hiddenMatches => fixture.snapshot({ page: { hiddenMatches } });
  state({ status: 'pending', count: null }); await expect(page.locator('#hidden-matches-announcement')).toHaveText('Checking recent hidden matches…');
  if (count) { state({ status: 'lower_bound', count: 5 }); await expect(page.locator('#hidden-matches-title')).toContainText('At least 5'); }
  state({ status: 'lower_bound', count }); if (count) await expect(page.locator('#hidden-matches-title')).toHaveText(said); else await expect(page.locator('#hidden-matches-status')).toHaveText(said);
  expect(await heard()).toEqual(['Checking recent hidden matches…']);
  await expect(page.locator('#hidden-matches-announcement')).toHaveText(said, { timeout: 15_000 });
  expect(await heard()).toEqual(['Checking recent hidden matches…', said]);
});
test('a hidden count that ends at none is not read out', async ({ page }) => {
  fixture.setJobs(fixture.jobs.slice(0, 2));
  fixture.setSession(session({ access: access.freePeriodEnded, capabilities: { ...session().capabilities, sse: true, viewed: true } }));
  await open(page); await expect(page.locator('#feed-status')).toContainText('No more older matches.');
  await page.route('**/searches/search-1/results?*', () => {});
  const heard = await listen(page), state = hiddenMatches => fixture.snapshot({ page: { hiddenMatches } });
  state({ status: 'pending', count: null }); await expect(page.locator('#hidden-matches-announcement')).toHaveText('Checking recent hidden matches…');
  state({ status: 'exact', count: 0 }); await expect(page.locator('#hidden-matches-status')).toHaveCount(0);
  await expect(page.locator('#hidden-matches-title')).toHaveText('Keep your search fresh.'); await expect(page.locator('#hidden-matches-announcement')).toBeEmpty();
  expect(await heard()).toEqual(['Checking recent hidden matches…']);
});
test('the end of the list is read out without the state of the live connection', async ({ page }) => {
  fixture.setJobs(fixture.jobs.slice(0, 2)); await open(page);
  const end = page.locator('#feed-status'), checks = state => fixture.snapshot({ page: { continuation: { state, cursor: null, retryAfterMs: 60_000 } } });
  await page.route('**/searches/search-1/results?*', () => {});
  checks('pending'); await expect(end).toContainText('Looking for more matches…'); const heard = await listen(page);
  checks('exhausted'); await expect(end).toContainText('No more matches in the last 14 days. Live updates stay on.');
  expect(await heard()).toEqual(['—You’ve reached the back page.', 'No more matches in the last 14 days.']);
});
test('the end of the list is not read out again when the connection is lost and returns', async ({ page }) => {
  fixture.setJobs(fixture.jobs.slice(0, 2)); await open(page); fixture.snapshot({ reason: 'initial' });
  const end = page.locator('#feed-status'); await expect(end).toContainText('You’ve reached the back page.'); await expect(end).toContainText('Live updates stay on.');
  const heard = await listen(page);
  fixture.rejectStreams(503, 4); fixture.disconnect(); await expect(end).not.toContainText('Live updates stay on.', { timeout: 20_000 }); await expect(end).toContainText('No more matches in the last 14 days.');
  await expect.poll(() => fixture.streams.length, { timeout: 20_000 }).toBe(2); fixture.snapshot({ reason: 'resumed' }); await expect(end).toContainText('Live updates stay on.');
  expect(await heard()).toEqual(['Live results paused. Check again to reconnect.', 'Live results connected.']);
});
test('results that arrive again after a lost connection re-read the session, and the page follows a changed offer once', async ({ page }) => {
  const freeWeek = { ...session().access, kind: 'free', subscribed: false, until: '9999-12-31T23:59:59.000Z' };
  const reading = plusOnSale => session({ access: freeWeek, plusOnSale, capabilities: { ...session().capabilities, sse: true, viewed: true } });
  const sessionReads = () => fixture.calls.filter(call => call.path === '/api/v1/session').length;
  fixture.setSession(reading(true));
  await page.goto(fixture.origin); await expect.poll(() => fixture.streams.length).toBe(1);
  fixture.snapshot({ reason: 'initial' });
  const plans = page.locator('#access-notice a');
  await expect(plans).toHaveText('Explore Plus ↗');
  // Nothing changed: the session is read beside the page, and the page and its stream stay.
  let before = sessionReads();
  fixture.disconnect(); await expect.poll(() => fixture.streams.length).toBe(2);
  fixture.snapshot(); await expect.poll(sessionReads).toBe(before + 1);
  await expect(plans).toBeVisible();
  expect(fixture.streams).toHaveLength(2);
  fixture.setSession(reading(false));
  fixture.disconnect(); await expect.poll(() => fixture.streams.length).toBe(3);
  fixture.snapshot();
  await expect(page.locator('#access-notice')).toBeVisible();
  await expect(plans).toHaveCount(0);
  // The page takes the new session over and opens its stream again, without another round of reads.
  await expect.poll(() => fixture.streams.length).toBe(4);
  before = sessionReads(); fixture.snapshot();
  await page.waitForTimeout(1500);
  expect(sessionReads()).toBe(before);
});
test('a line that breaks after every delivery is opened again after a longer wait each time', async ({ page }) => {
  await page.clock.install(); await open(page);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 10_000);
  const status = page.locator('#live-status');
  for (let drop = 1; drop <= 4; drop++) {
    fixture.disconnect(); await expect(status).toContainText('Live results paused.');
    // The paused status means that the next opening is scheduled.
    await page.clock.runFor(drop * 1000 - 100);
    await page.evaluate(() => fetch('/api/v1/session').then(response => response.text())); expect(fixture.streams).toHaveLength(drop);
    await page.clock.runFor(100); await expect.poll(() => fixture.streams.length).toBe(drop + 1);
    fixture.snapshot({ reason: 'resumed' }); await expect(status).toContainText('Live results connected.');
  }
});
test('consecutive unavailable reconnects stop after eight retries', async ({ page }) => {
  await page.clock.install(); await open(page);
  // Far enough ahead for a slow runner, and well before the stream's 45-second idle timeout.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 10_000);
  const status = page.locator('#live-status'); let retries = 0, fail;
  await page.route('**/workspace/events?*', async route => {
    retries++; await new Promise(resolve => { fail = resolve; });
    await route.fulfill({ status: 503, json: { error: { code: 'live_unavailable' } } });
  });
  fixture.disconnect(); await expect(status).toContainText('Live results paused.');
  for (let retry = 1; retry <= 8; retry++) {
    // The paused status means the next retry is scheduled, `retry` seconds after the failure.
    await page.clock.fastForward(retry * 1000);
    await expect.poll(() => retries).toBe(retry);
    // Each attempt is held until its own status shows, so the next paused status is this attempt's failure.
    await expect(status).toContainText('Connecting live results');
    fail(); await expect(status).toContainText('Live results paused.');
  }
  await page.clock.fastForward(60_000);
  // Requests arrive in order: a ninth retry would be counted before this one is answered.
  await page.evaluate(() => fetch('/api/v1/session').then(response => response.text()));
  expect(retries).toBe(8);
  await expect(page.locator('[data-job="job-1"]')).toHaveCount(1);
  await expect(status).toContainText('Live results paused.');
});

test('arrivals keep the header position while the reader is above the results', async ({ page }) => {
  await open(page);
  await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
  const before = await page.locator('.topbar').evaluate(element => ({ top: element.getBoundingClientRect().top, y: scrollY }));
  const fresh = { ...job(92), firstObserved: '2026-11-02T11:00:00Z' };
  fixture.setJobs([fresh, ...fixture.jobs]); fixture.snapshot();
  await expect(page.locator('[data-job="job-92"]')).toHaveCount(1);
  expect(await page.locator('.topbar').evaluate(element => ({ top: element.getBoundingClientRect().top, y: scrollY }))).toEqual(before);
});

for (const focus of ['#query', '#refresh-results', '#main']) test(`rows that join above keep the row being read in place while the focus is still on ${focus}`, async ({ page }) => {
  await open(page); await reveal(page, 10);
  fixture.setJobs(fixture.jobs.filter(item => item.id !== 'job-3')); fixture.snapshot(); await expect(page.locator('[data-job="job-3"]')).toHaveCount(0);
  // The reader used a control above the results and then turned the wheel. That does not move the focus.
  await page.evaluate(selector => { window.scrollTo(0, 0); document.querySelector(selector).focus(); }, focus);
  await page.mouse.move(400, 300); await page.mouse.wheel(0, await page.locator('[data-job="job-6"]').evaluate(row => row.getBoundingClientRect().top - 40));
  await page.waitForTimeout(400); await expect(page.locator(focus)).toBeFocused();
  const top = () => page.locator('[data-job="job-6"]').evaluate(row => row.getBoundingClientRect().top), before = await top(); expect(before).toBeLessThan(200);
  // A row that returns, without the New mark, and then a new one.
  fixture.setJobs(fixture.jobs); fixture.snapshot(); await expect(page.locator('[data-job="job-3"]')).toHaveCount(1);
  await expect(page.locator('.is-new')).toHaveCount(0); expect(Math.abs(await top() - before)).toBeLessThanOrEqual(1);
  fixture.setJobs([{ ...job(95), firstObserved: '2026-11-02T11:00:00Z' }, ...fixture.jobs]); fixture.snapshot(); await expect(page.locator('[data-job="job-95"]')).toHaveClass(/is-new/);
  expect(Math.abs(await top() - before)).toBeLessThanOrEqual(1); await expect(page.locator(focus)).toBeFocused();
});
test('arrivals keep a focused search field in place while it is on the screen', async ({ page }) => {
  await open(page); await page.locator('#query').focus();
  const top = () => page.locator('#query').evaluate(field => field.getBoundingClientRect().top), before = await top();
  fixture.setJobs([{ ...job(96), firstObserved: '2026-11-02T11:00:00Z' }, ...fixture.jobs]); fixture.snapshot(); await expect(page.locator('[data-job="job-96"]')).toHaveCount(1);
  expect(await top()).toBe(before); await expect(page.locator('#query')).toBeFocused();
});

test('import churn retains surviving nodes, and an older row that returns above a shown one takes its place at once', async ({ page }) => {
  await open(page); await reveal(page, 8);
  const retained = await page.locator('[data-job="job-5"]').elementHandle();
  await page.evaluate(() => window.scrollTo(0, 0));
  const removed = fixture.jobs.filter(item => item.id !== 'job-6');
  fixture.setJobs(removed); fixture.snapshot({ items: removed });
  await expect(page.locator('[data-job="job-6"]')).toHaveCount(0);
  fixture.setJobs(fixture.jobs); fixture.snapshot({ items: fixture.jobs.slice(0, 2) });
  await page.waitForTimeout(600); await expect(page.locator('[data-job="job-6"]')).toHaveCount(0);
  fixture.snapshot({ items: fixture.jobs });
  await expect(page.locator('[data-job="job-6"]')).toHaveCount(1);
  expect(await page.locator('[data-job]').evaluateAll(rows => rows.slice(4, 7).map(row => row.dataset.job))).toEqual(['job-5', 'job-6', 'job-7']);
  expect(await retained.evaluate(element => element === document.querySelector('[data-job="job-5"]'))).toBe(true);
  await expect(page.locator('.is-new')).toHaveCount(0);
});
test('a gesture holds back the removal of a withdrawn row, and a later partial snapshot keeps it', async ({ page }) => {
  await open(page); await reveal(page, 8);
  const survivor = await page.locator('[data-job="job-5"]').elementHandle();
  await page.locator('[data-job="job-4"] .posting-link').dispatchEvent('pointerdown');
  const removed = fixture.jobs.filter(item => item.id !== 'job-6');
  fixture.setJobs(removed); fixture.snapshot({ items: removed.slice(0, 3) }); fixture.snapshot({ items: removed.slice(0, 2) });
  await expect.poll(() => fixture.questions().length).toBe(1);
  await page.waitForTimeout(300);
  await expect(page.locator('[data-job="job-6"]')).toHaveCount(1);
  await page.locator('[data-job="job-4"] .posting-link').dispatchEvent('pointerup');
  await expect(page.locator('[data-job="job-6"]')).toHaveCount(0);
  await expect(page.locator('.is-new')).toHaveCount(0);
  expect(await survivor.evaluate(element => element === document.querySelector('[data-job="job-5"]'))).toBe(true);
});
test('interrupted pointer gestures recover after window blur and a hidden-document return without a pointerup', async ({ page }) => {
  await open(page); await reveal(page, 6);
  await page.locator('[data-job="job-4"] .posting-link').dispatchEvent('pointerdown');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  const first = { ...job(93), firstObserved: '2026-11-02T11:00:00Z' };
  fixture.setJobs([first, ...fixture.jobs]); fixture.snapshot();
  await expect(page.locator('[data-job="job-93"]')).toHaveCount(1);
  await page.locator('[data-job="job-4"] .posting-link').dispatchEvent('pointerdown');
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => fixture.streams.at(-1).closed).toBe(true);
  const streamCount = fixture.streams.length;
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('#session-private-surfaces')).toHaveAttribute('aria-busy', 'false');
  await expect.poll(() => fixture.streams.length).toBeGreaterThan(streamCount);
  await expect.poll(() => fixture.streams.at(-1).closed).toBe(false);
  const second = { ...job(94), firstObserved: '2026-11-02T11:30:00Z' };
  fixture.setJobs([second, first, ...fixture.jobs]); fixture.snapshot({ reason: 'recovery' });
  await expect(page.locator('[data-job="job-94"]')).toHaveCount(1);
});
test('HTTP404 on reconnect reloads a deleted accepted search without interpretation', async ({ page }) => {
  await open(page); fixture.setSearch([]); fixture.rejectStreams(404); fixture.disconnect();
  await expect(page.locator('[data-job]')).toHaveCount(0);
  await expect(page.getByRole('tab')).toHaveCount(0);
  expect(fixture.calls.filter(call => call.path === '/api/v1/searches').length).toBeGreaterThanOrEqual(2);
  expect(fixture.changedSearches()).toEqual([]);
});

test('HTTP404 invalidation keeps a real orphan draft in explicit recovery without retaining accepted results', async ({ page }) => {
  await open(page); await page.locator('#query').fill('My unsent museum draft');
  fixture.setSearch([]); fixture.rejectStreams(404); fixture.disconnect();
  await expect(page.locator('[data-job]')).toHaveCount(0);
  await expect(page.locator('#workspace-conflict')).toBeVisible();
  await expect(page.locator('#deleted-search-drafts')).toContainText('My unsent museum draft');
  await expect(page.locator('#query')).toHaveValue('My unsent museum draft');
  await expect(page.locator('#keep-local-drafts')).toBeDisabled();
  expect(fixture.changedSearches()).toEqual([]);
});
test('tail continuation cannot publish a deferred removal while a pointer gesture holds a drained page', async ({ page }) => {
  await page.clock.install();
  await page.goto(fixture.origin); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await expect.poll(() => fixture.streams.length).toBe(1);
  fixture.snapshot({ reason: 'initial', items: fixture.jobs.slice(0, 12) });
  await expect(page.locator('#live-status')).toContainText('Live results connected.');
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  for (let attempt = 0; attempt < 16 && await page.locator('[data-job]').count() < 12; attempt++) {
    await page.locator('#feed-tail').scrollIntoViewIfNeeded();
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.clock.runFor(450);
  }
  await expect(page.locator('[data-job]')).toHaveCount(12);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  expect(await page.locator('#feed-tail').evaluate(element => { const box = element.getBoundingClientRect(); return box.top < innerHeight && box.bottom > 0; })).toBe(true);
  const survivor = await page.locator('[data-job="job-12"]').elementHandle();
  await page.locator('[data-job="job-12"] .posting-link').dispatchEvent('pointerdown');
  const removed = fixture.jobs.filter(item => item.id !== 'job-11');
  fixture.setJobs(removed); fixture.snapshot({ items: removed.slice(0, 12) });
  // Let the real HTTP frame reach the paused browser before advancing its reveal clock.
  await page.waitForTimeout(300);
  await expect(page.locator('[data-job="job-11"]')).toHaveCount(1);
  const response = page.waitForResponse(value => new URL(value.url()).pathname.endsWith('/results') && new URL(value.url()).searchParams.get('cursor') === '12');
  await page.clock.runFor(450); await (await response).finished(); await page.clock.runFor(16);
  expect(fixture.calls.filter(call => call.path.endsWith('/results'))).toHaveLength(2);
  await expect(page.locator('[data-job="job-11"]')).toHaveCount(1);
  await expect(page.locator('[data-job="job-13"]')).toHaveCount(0);
  await page.locator('[data-job="job-12"] .posting-link').dispatchEvent('pointerup');
  await page.clock.runFor(120);
  await expect(page.locator('[data-job="job-11"]')).toHaveCount(0);
  await expect(page.locator('#refresh-results')).toBeEnabled();
  expect(await survivor.evaluate(element => element === document.querySelector('[data-job="job-12"]'))).toBe(true);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await page.clock.runFor(450);
  await expect(page.locator('[data-job="job-13"]')).toHaveCount(1);
});
test('arrival announcements describe each committed batch and stay unchanged for Viewed, removals and recovery', async ({ page }) => {
  await open(page);
  const first = { ...job(88), firstObserved: '2026-11-02T11:00:00Z' };
  fixture.setJobs([first, ...fixture.jobs]); fixture.snapshot();
  await expect(page.locator('[data-job="job-88"]')).toHaveCount(1);
  await expect(page.locator('#live-arrivals')).toHaveText('1 new matching position added.');
  await page.locator('#live-arrivals').evaluate(element => { window.firstBatchNode = element.firstElementChild; });
  const second = { ...job(89), firstObserved: '2026-11-02T11:30:00Z' };
  fixture.setJobs([second, first, ...fixture.jobs]); fixture.snapshot();
  await expect(page.locator('#new-results')).toHaveText('2 new ↑');
  await expect(page.locator('#live-arrivals')).toHaveText('1 new matching position added.');
  await page.locator('#live-arrivals').evaluate(element => {
    window.batchNodeReplaced = element.firstElementChild !== window.firstBatchNode;
    window.committedBatchNode = element.firstElementChild; window.arrivalMutations = [];
    new MutationObserver(records => window.arrivalMutations.push(...records.map(record => record.type))).observe(element, { childList: true, subtree: true, characterData: true });
  });
  expect(await page.evaluate(() => window.batchNodeReplaced)).toBe(true);
  const popup = page.waitForEvent('popup'); await page.locator('[data-job="job-88"] .posting-link').click(); await (await popup).close();
  await expect(page.locator('#new-results')).toHaveText('1 new ↑');
  const recovered = fixture.jobs.map((item, index) => index === 0 ? { ...item, title: 'Recovery acknowledged' } : item);
  fixture.setJobs([first, ...recovered]); fixture.snapshot({ reason: 'recovery' });
  await expect(page.locator('[data-job="job-1"] .job-title')).toHaveText('Recovery acknowledged');
  await expect(page.locator('#new-results')).toHaveCount(0);
  await expect(page.locator('#live-arrivals')).toHaveText('1 new matching position added.');
  expect(await page.locator('#live-arrivals').evaluate(element => ({ same: element.firstElementChild === window.committedBatchNode, mutations: window.arrivalMutations.length }))).toEqual({ same: true, mutations: 0 });
});

test('a quiet stream scroll settlement cannot leave an anchor that undoes a later scroll during row reveal', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-02T08:00:00Z') }); await page.clock.pauseAt(new Date('2026-11-02T08:01:00Z'));
  await open(page);
  for (let attempt = 0; attempt < 12 && await page.locator('[data-job]').count() < 8; attempt++) {
    await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await page.clock.runFor(500);
  }
  await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThanOrEqual(8);
  await page.evaluate(() => { window.scrollTo(0, 0); window.dispatchEvent(new Event('scroll')); });
  await page.clock.runFor(1000);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await page.locator('[data-job]').last().locator('.posting-link').focus();
  await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
  const before = await page.locator('[data-job]').count();
  await page.clock.runFor(400);
  await page.evaluate(() => { window.scrollBy(0, -10); window.dispatchEvent(new Event('scroll')); window.quietScroll = window.scrollY; });
  await page.clock.runFor(50);
  await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThan(before);
  expect(await page.evaluate(() => window.scrollY)).toBe(await page.evaluate(() => window.quietScroll));
});
test('a failed question removes nothing, and a row delivered while its question runs stays', async ({ page }) => {
  await open(page); await reveal(page, 8);
  const row = id => page.locator(`[data-job="job-${id}"]`), left = ids => fixture.jobs.filter(item => !ids.includes(item.id));
  fixture.answerShown(() => 503); fixture.setJobs(left(['job-6'])); fixture.snapshot({ items: fixture.jobs.slice(0, 2) });
  await expect.poll(() => fixture.questions().length).toBe(1); expect(fixture.questions()[0]).toContain('job-6');
  await page.waitForTimeout(300); await expect(row(6)).toHaveCount(1); await expect(page.locator('#live-status')).toContainText('Live results connected.');
  // The next connection asks again. job-5 comes back in a snapshot before the answer that lacks it.
  const held = Promise.withResolvers(); fixture.answerShown(() => held.promise); fixture.setJobs(left(['job-5', 'job-6']));
  fixture.disconnect(); await expect.poll(() => fixture.streams.length).toBe(2);
  fixture.snapshot({ items: fixture.jobs.slice(0, 2), reason: 'recovery' }); await expect.poll(() => fixture.questions().length).toBe(2);
  fixture.snapshot({ items: [{ ...fixture.jobs[0], title: 'Restored edition' }, ...fixture.jobs.slice(1, 5)] });
  await expect(page.locator('[data-job="job-1"] .job-title')).toHaveText('Restored edition');
  held.resolve(); await expect(row(6)).toHaveCount(0); await expect(row(5)).toHaveCount(1); await expect(page.locator('.is-new')).toHaveCount(0);
});
test('a late answer for the previous revision removes nothing', async ({ page }) => {
  await open(page); await reveal(page, 6);
  const held = Promise.withResolvers(); fixture.answerShown(() => held.promise); fixture.setJobs(fixture.jobs.filter(item => item.id !== 'job-4'));
  fixture.snapshot({ items: fixture.jobs.slice(0, 2) }); await expect.poll(() => fixture.questions().length).toBe(1);
  fixture.setJobs(fixture.jobs); fixture.setSearch(search(2)); fixture.unavailable('search_changed');
  await expect.poll(() => fixture.streams.at(-1).call.query.revision).toBe('2');
  await reveal(page, 4); held.resolve(); await page.waitForTimeout(300);
  await expect(page.locator('[data-job="job-4"]')).toHaveCount(1);
});
test('more arrivals than one snapshot holds are all reachable without a reload', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page); await reveal(page, 6);
  const arrivals = Array.from({ length: 10 }, (_, index) => ({ ...job(200 + index), firstObserved: new Date(Date.UTC(2026, 10, 2, 11, 0, -index)).toISOString() }));
  fixture.setJobs([...arrivals, ...fixture.jobs]); fixture.snapshot({ items: arrivals.slice(0, 4) });
  await expect(page.locator('#new-results')).toHaveText('4 new ↑');
  await reveal(page, arrivals.length + fixture.jobs.length);
  for (const arrival of arrivals) await expect(page.locator(`[data-job="${arrival.id}"]`)).toHaveCount(1);
});
test('a match accepted above a reader below the snapshot comes by paging once checks stop, and is not New', async ({ page }) => {
  const known = fixture.jobs.filter(item => item.id !== 'job-4'); fixture.setJobs(known, 'matching');
  await page.goto(fixture.origin); await expect(page.locator('[data-job="job-1"]')).toBeVisible(); await expect.poll(() => fixture.streams.length).toBe(1);
  fixture.snapshot({ items: known.slice(0, 2), reason: 'initial' }); await reveal(page, 14);
  fixture.checkJobs(fixture.jobs, 'matching'); fixture.snapshot({ items: known.slice(0, 2) });
  await page.waitForTimeout(500); await expect(page.locator('[data-job="job-4"]')).toHaveCount(0);
  fixture.checkJobs(fixture.jobs, 'complete'); fixture.snapshot({ items: known.slice(0, 2) });
  await reveal(page, fixture.jobs.length); await expect(page.locator('[data-job="job-4"]')).toHaveCount(1);
  await expect(page.locator('.is-new')).toHaveCount(0);
});
test('a manual check shows new rows after the stream was lost', async ({ page }) => {
  await open(page); fixture.rejectStreams(403); fixture.disconnect();
  await expect(page.locator('#live-status')).toContainText('Live results paused.');
  fixture.setJobs([{ ...job(87), firstObserved: '2026-11-02T11:00:00Z' }, ...fixture.jobs]);
  fixture.rejectStreams(403); await page.locator('#refresh-results').click();
  await expect(page.locator('[data-job="job-87"]')).toHaveCount(1);
  await expect(page.locator('#live-status')).toContainText('Live results paused.');
});
test('without a free place for a stream the page is an ordinary list with a manual check', async ({ page }) => {
  fixture.rejectStreams(429, Infinity); await page.goto(fixture.origin);
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  const status = page.locator('#live-status'), text = 'Check the latest results without changing your search. Check for new positions';
  await expect(status).toHaveText(text);
  // The retries behind it change nothing that a screen reader would announce.
  await status.evaluate(element => { window.statusChanges = 0; new MutationObserver(records => { window.statusChanges += records.length; }).observe(element, { childList: true, subtree: true, characterData: true }); });
  const attempts = () => fixture.calls.filter(call => call.path.endsWith('/workspace/events')).length, before = attempts();
  await expect.poll(attempts).toBeGreaterThan(before); await expect(status).toHaveText(text);
  expect(await page.evaluate(() => window.statusChanges)).toBe(0);
  await expect(page.locator('#feed-status')).not.toContainText('Live');
  fixture.setJobs([{ ...job(86), firstObserved: '2026-11-02T11:00:00Z' }, ...fixture.jobs.filter(item => item.id !== 'job-2')]);
  await page.locator('#refresh-results').click();
  await expect(page.locator('[data-job="job-86"]')).toHaveCount(1); await expect(page.locator('[data-job="job-2"]')).toHaveCount(0);
  await expect(status).toHaveText(text);
  // A place becomes free.
  fixture.rejectStreams(null); await page.locator('#refresh-results').click();
  await expect.poll(() => fixture.streams.length).toBe(1); fixture.snapshot({ reason: 'initial' });
  await expect(status).toContainText('Live results connected.');
});
test('two tabs at different depths each ask about their own rows and keep the rest', async ({ page, context }) => {
  const many = Array.from({ length: 36 }, (_, index) => ({ ...job(index + 1), firstObserved: new Date(Date.UTC(2026, 10, 1, 12, 0, -index)).toISOString() }));
  fixture.setJobs(many); await open(page); await reveal(page, 14);
  const other = await context.newPage(); await other.setViewportSize({ width: 1280, height: 900 }); await other.goto(fixture.origin);
  await expect(other.locator('[data-job="job-1"]')).toBeVisible(); await expect.poll(() => fixture.streams.length).toBe(2);
  // The first tab holds every row, the second only its first page.
  fixture.snapshot({ items: many.slice(0, 12), reason: 'initial' }); await expect(other.locator('#live-status')).toContainText('Live results connected.');
  await reveal(other, 6); await expect.poll(() => fixture.questions().length).toBe(1);
  const settled = 1;
  fixture.setJobs(many.filter(item => !['job-6', 'job-14'].includes(item.id))); fixture.snapshot({ items: many.slice(0, 2) });
  await expect.poll(() => fixture.questions().length).toBe(settled + 2);
  const [shallow, deep] = fixture.questions().slice(settled).sort((a, b) => a.length - b.length);
  expect(deep).toContain('job-14'); expect(shallow).toContain('job-6'); expect(shallow).not.toContain('job-14');
  await expect(page.locator('[data-job="job-6"], [data-job="job-14"]')).toHaveCount(0); await expect(other.locator('[data-job="job-6"]')).toHaveCount(0);
  for (const id of [1, 5, 7, 13]) await expect(page.locator(`[data-job="job-${id}"]`)).toHaveCount(1);
  for (const id of [1, 5]) await expect(other.locator(`[data-job="job-${id}"]`)).toHaveCount(1);
  for (const tab of [page, other]) await expect(tab.locator('.is-new')).toHaveCount(0);
  await other.close();
});
test('without a stream a manual check removes withdrawn rows below the first page and keeps the place', async ({ page }) => {
  await open(page); await reveal(page, 14); fixture.rejectStreams(403, Infinity); fixture.disconnect();
  await expect(page.locator('#live-status')).toContainText('Live results paused.');
  fixture.setJobs(fixture.jobs.filter(item => !['job-2', 'job-14'].includes(item.id)));
  await page.locator('#refresh-results').click();
  // The refused stream makes the page check its session. A question that this cancels is asked again after it.
  await expect(page.locator('[data-job="job-2"], [data-job="job-14"]')).toHaveCount(0);
  await expect(page.locator('[data-job="job-13"]')).toHaveCount(1);
});
const sessionReads = () => fixture.calls.filter(call => call.path === '/api/v1/session').length;
test('rows held back while the page moves are shown although a session check came and went meanwhile', async ({ page }) => {
  await page.clock.install(); await open(page); await reveal(page, 8);
  const refusal = Promise.withResolvers(), answer = Promise.withResolvers();
  await page.route('**/workspace/events?*', async route => { await refusal.promise; await route.fallback(); });
  fixture.rejectStreams(403, Infinity); fixture.answerShown(() => answer.promise); fixture.disconnect();
  await expect(page.locator('#live-status')).not.toContainText('Live results connected.');
  // Timers stand still from here on, so the page does not come to rest.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  fixture.setJobs(fixture.jobs.filter(item => item.id !== 'job-2'));
  await page.locator('#refresh-results').click(); await expect.poll(() => fixture.questions().length).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
  const answered = page.waitForResponse('**/results/shown'); answer.resolve(); await answered; await page.waitForTimeout(100);
  await expect(page.locator('[data-job="job-2"]')).toHaveCount(1);
  const before = sessionReads(); refusal.resolve();
  await expect.poll(sessionReads).toBe(before + 1); await expect(page.locator('#session-private-surfaces')).toHaveAttribute('aria-busy', 'false');
  await page.waitForTimeout(100);
  await page.clock.runFor(1000);
  await expect(page.locator('[data-job="job-2"]')).toHaveCount(0); await expect(page.locator('#refresh-results')).toBeEnabled();
  expect(fixture.questions()).toHaveLength(1);
});
test('a question cancelled by a long session check is asked again once the session is confirmed', async ({ page }) => {
  await page.clock.install(); await open(page); await reveal(page, 8);
  const answer = Promise.withResolvers(), confirmed = Promise.withResolvers();
  fixture.answerShown(() => answer.promise); fixture.setJobs(fixture.jobs.filter(item => item.id !== 'job-6'));
  fixture.snapshot({ items: fixture.jobs.slice(0, 2) }); await expect.poll(() => fixture.questions().length).toBe(1);
  await page.route('**/api/v1/session', async route => { await confirmed.promise; await route.fallback(); });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('#session-private-surfaces')).toHaveAttribute('aria-busy', 'true');
  answer.resolve(); fixture.answerShown(null);
  // Longer than the page waits before it repeats a question that failed.
  await page.clock.runFor(8000); expect(fixture.questions()).toHaveLength(1);
  confirmed.resolve();
  await expect(page.locator('[data-job="job-6"]')).toHaveCount(0);
  expect(fixture.questions()).toHaveLength(2); expect(fixture.questions()[1]).toEqual(fixture.questions()[0]);
});
test('a failed question is repeated once after a few seconds', async ({ page }) => {
  await open(page); await reveal(page, 8);
  let refusals = 0; fixture.answerShown(() => ++refusals === 1 ? 503 : null);
  fixture.setJobs(fixture.jobs.filter(item => item.id !== 'job-6')); fixture.snapshot({ items: fixture.jobs.slice(0, 2) });
  await expect.poll(() => fixture.questions().length).toBe(1); await expect(page.locator('[data-job="job-6"]')).toHaveCount(1);
  await expect(page.locator('[data-job="job-6"]')).toHaveCount(0, { timeout: 10_000 });
  expect(fixture.questions()).toHaveLength(2); expect(fixture.questions()[1]).toEqual(fixture.questions()[0]);
});
test('paging again from the first result passes rows already held in larger pages', async ({ page }) => {
  test.setTimeout(90_000);
  const many = Array.from({ length: 130 }, (_, index) => ({ ...job(index + 1), firstObserved: new Date(Date.UTC(2026, 10, 1, 12, 0, -index)).toISOString() }));
  // The first 60 rows are the whole result; after the next import older ones match too.
  fixture.setJobs(many.slice(0, 60)); await open(page); await reveal(page, 14);
  const before = fixture.calls.filter(call => call.path.endsWith('/results')).length;
  fixture.setJobs(many); fixture.snapshot({ items: many.slice(0, 40) });
  await reveal(page, 62);
  const reads = fixture.calls.filter(call => call.path.endsWith('/results')).slice(before).map(call => [call.query.cursor ?? null, call.query.limit]);
  expect(reads.slice(0, 2)).toEqual([[null, '50'], ['50', '50']]);
});
test('a page without a free place keeps asking once a minute and turns live by itself', async ({ page }) => {
  await page.clock.install(); fixture.rejectStreams(429, 10); await page.goto(fixture.origin);
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  const attempts = () => fixture.calls.filter(call => call.path.endsWith('/workspace/events')).length;
  await expect.poll(async () => { await page.clock.runFor(1000); return attempts(); }, { timeout: 30_000, intervals: [50] }).toBe(9);
  await page.waitForTimeout(200); await page.clock.runFor(50_000); await page.waitForTimeout(200); expect(attempts()).toBe(9);
  await expect.poll(async () => { await page.clock.runFor(10_000); return fixture.streams.length; }, { timeout: 30_000, intervals: [100] }).toBe(1);
  fixture.snapshot({ reason: 'initial' }); await page.clock.runFor(1000);
  await expect(page.locator('#live-status')).toContainText('Live results connected.');
});
test('a connected stream leaves the page asking for the hidden count until the first hidden posting is checked', async ({ page }) => {
  await page.clock.install(); fixture.setSession(session({ access: { kind: 'expired', fullAccess: false, billingEnabled: false }, capabilities: { ...session().capabilities, sse: true } }));
  fixture.setJobs(fixture.jobs.slice(0, 2)); fixture.setHidden({ status: 'pending', count: null }); await open(page);
  const reads = () => fixture.calls.filter(call => call.path.endsWith('/results')).length, notice = page.locator('#hidden-matches-status');
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  const before = reads(); await expect.poll(async () => { await page.clock.runFor(2000); return reads(); }, { timeout: 20_000, intervals: [100] }).toBeGreaterThanOrEqual(before + 3);
  await expect(page.locator('#live-status')).toContainText('Live results connected.'); await expect(notice).toHaveText('Checking recent hidden matches…');
  // A verdict without a match: the page reads the changed count at most once more and leaves the rest to the stream.
  fixture.setHidden({ status: 'lower_bound', count: 0 });
  await expect.poll(async () => { await page.clock.runFor(2000); return notice.textContent(); }, { timeout: 20_000, intervals: [100] }).toBe('No recent hidden matches confirmed yet.');
  const answered = reads(); for (let tick = 0; tick < 5; tick++) { await page.clock.runFor(2000); await page.waitForTimeout(100); }
  expect(reads()).toBeLessThanOrEqual(answered + 1); await expect(page.locator('#live-status')).toContainText('Live results connected.');
});
test('refusals for a full service do not use up the retries after lost connections', async ({ page }) => {
  await page.clock.install(); fixture.rejectStreams(429, 6); await page.goto(fixture.origin);
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  const attempts = () => fixture.calls.filter(call => call.path.endsWith('/workspace/events')).length;
  await expect.poll(async () => { await page.clock.runFor(500); return attempts(); }, { timeout: 30_000, intervals: [50] }).toBe(6);
  fixture.rejectStreams(503, 4);
  await expect.poll(async () => { await page.clock.runFor(1000); return fixture.streams.length; }, { timeout: 30_000, intervals: [100] }).toBe(1);
  expect(attempts()).toBe(11);
});
