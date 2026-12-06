// No API interception: compiled Worker/browser → real HTTP API/SQLite → frozen published coverage.
import { expect, test } from '@playwright/test';
import { startVisitorRuntime } from '../assembled/visitor-runtime.mjs';
import { createTasks } from '../../server/tasks.mjs';
import { createHiringWireService } from '../../server/hiring-wire.mjs';
import { createHiringWireEditorial } from '../../server/hiring-wire-editorial.mjs';
import { DAY, digest } from '../../server/hiring-wire-facts.mjs';
import { decodeHiringWire } from '../../web/src/api/decode.ts';

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

async function verifyPublishedWire(expected, read, clock = Date.now) {
  const current = (await read('/api/v1/hiring-wire')).json;
  const { edition, state } = decodeHiringWire(current);
  requireThat(state === 'published' && edition.period.end === expected.periodEnd
    && Date.parse(edition.publishedAt) <= Date.parse(edition.period.end) + 2 * DAY
    && digest(edition) === expected.editionSha256 && digest(current) === digest({ state, edition }),
  'The current public Hiring Wire edition differs from the reviewed publication.');
  const retained = (await read(`/api/v1/hiring-wire/editions/${edition.id}`)).json;
  requireThat(digest(retained) === digest(current), 'The period-addressed Hiring Wire edition differs from the current edition.');
  const at = clock();
  requireThat(Date.parse(edition.publishedAt) <= at && at < Date.parse(edition.expiresAt),
    'The reviewed Hiring Wire edition is no longer current at the end of verification.');
  return edition;
}

const englishNumbers = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
const englishPeriod = new Intl.DateTimeFormat('en', {
  month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
});

async function scrollWireOnTouch(page, wire, overflow) {
  const box = await wire.boundingBox();
  const start = Math.round(box.x + box.width * 0.84), end = Math.round(box.x + box.width * 0.16);
  const y = Math.round(box.y + box.height / 2);
  const currentScroll = () => wire.evaluate(node => node.scrollLeft);
  const maxSwipes = Math.ceil(overflow / ((start - end) / 2)) + 2;
  const cdp = await page.context().newCDPSession(page);
  try {
    for (let swipe = 0; swipe < maxSwipes; swipe++) {
      const before = await currentScroll();
      if (overflow - before <= 1) break;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start, y }] });
      try {
        // Stay within the touch viewport. Between moves, let Chromium process the native gesture.
        for (const fraction of [0.2, 0.4, 0.6, 0.8, 1]) {
          const x = Math.round(start + (end - start) * fraction);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        }
      } finally { await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
      await expect.poll(currentScroll).toBeGreaterThan(before);
    }
    expect(await currentScroll()).toBeGreaterThanOrEqual(overflow - 1);
  } finally { await cdp.detach(); }
}

async function verifyWireStrip(page, origin, edition, { reducedMotion }) {
  await page.emulateMedia({ reducedMotion: reducedMotion ? 'reduce' : 'no-preference' });
  const response = await page.goto(`${origin}/`);
  expect(response.status()).toBe(200);
  expect(response.headers()['x-robots-tag']).toContain('noindex');
  const wire = page.getByRole('region', {
    name: `Company listing activity, week ending ${englishPeriod.format(new Date(edition.period.end))}`, exact: true,
  });
  await expect(wire).toBeVisible();
  // Accessible reads must expose each original story once, regardless of the visual repeats.
  const links = wire.getByRole('link');
  await expect(links).toHaveCount(edition.items.length);
  for (const [index, item] of edition.items.entries()) {
    const link = links.nth(index);
    const { current, previous, percentageChange } = item.activity;
    const currentText = englishNumbers.format(current), previousText = englishNumbers.format(previous);
    await expect(link).toHaveAttribute('href', `/companies/${encodeURIComponent(item.company.id)}`);
    await expect(link.locator('.wire-company')).toHaveText(item.company.name);
    const noun = current === 1 ? 'listing' : 'listings';
    await expect(link.locator('.wire-headline')).toHaveText(`${currentText} newly observed ${noun}, compared with ${previousText} the previous week`);
    const comparison = percentageChange === null
      ? `${previousText} → ${currentText}` : `${percentageChange > 0 ? '+' : ''}${englishNumbers.format(percentageChange)}%`;
    await expect(link.locator('.wire-change')).toHaveText(comparison);
  }

  const track = wire.locator('.wire-track');
  if (reducedMotion) {
    await expect(track).toHaveCSS('animation-name', 'none');
    await expect(wire).toHaveCSS('overflow-x', 'auto');
    await wire.scrollIntoViewIfNeeded();
    const overflow = await wire.evaluate(node => node.scrollWidth - node.clientWidth);
    if (overflow > 1) await scrollWireOnTouch(page, wire, overflow);
    await expect(links.last().locator('.wire-change')).toBeInViewport({ ratio: 0.9 });
    return;
  }
  await expect(track).toHaveCSS('animation-name', 'wire-ride');
  await expect(track).toHaveCSS('animation-play-state', 'running');
  await page.locator('.brand').focus();
  for (const link of await links.all()) {
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
  }
  await expect(track).toHaveCSS('animation-name', 'none');
  const last = edition.items.at(-1).company;
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${origin}/companies/${encodeURIComponent(last.id)}`);
  await expect(page.getByRole('heading', { name: last.name, level: 1, exact: true })).toBeVisible();
}

test.use({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 1100 } });
const periodEnd = new Date();
periodEnd.setUTCHours(0, 0, 0, 0);
periodEnd.setUTCDate(periodEnd.getUTCDate() - (periodEnd.getUTCDay() + 6) % 7);
const publicationTime = +periodEnd + 2 * 3600000;
const verificationTime = Math.max(publicationTime + 1000, Date.now());
let runtime;
test.beforeEach(async () => { runtime = await startVisitorRuntime({ now: () => verificationTime }); });
test.afterEach(async () => { await runtime?.close(); });
async function publishSources({ completeCompany = false } = {}) {
  const end = periodEnd;
  const iso = value => new Date(value).toISOString(), period = end.toISOString();
  const trackedSince = iso(+end - 21 * DAY), start = iso(+end - 14 * DAY), now = () => publicationTime;
  const snapshot = { schemaVersion: 2, sourceVersion: 'jobseek-coverage-v2', snapshotId: 'assembled-approved-links', asOf: period, generatedAt: iso(+end + 3600000),
    companies: [
      { id: 'assembled', name: 'Assembled Company', url: 'https://example.org/' },
      { id: 'museum', name: 'Museum for the History of Science and Engineering', url: 'https://example.com/' },
    ],
    scopes: [
      { id: 'private-linked-scope', companyId: 'assembled', revision: 'one', trackedSince, lastVerifiedAt: period,
        publicLink: { url: 'https://careers.example.com/jobs', status: 'approved', provenance: 'employer-careers', approvedAt: trackedSince }, coverage: [{ start, end: period, state: 'complete' }] },
      { id: 'private-unverified-scope', companyId: 'assembled', revision: 'one', trackedSince, lastVerifiedAt: null,
        publicLink: { url: 'https://ats.example.org/openings', status: 'approved', provenance: 'ats-careers', approvedAt: trackedSince }, coverage: [{ start, end: period, state: 'unknown' }] },
      { id: 'private-unlinked-scope', companyId: 'assembled', revision: 'one', trackedSince, lastVerifiedAt: null, publicLink: null, coverage: [{ start, end: period, state: 'unknown' }] },
      { id: 'private-museum-scope', companyId: 'museum', revision: 'one', trackedSince, lastVerifiedAt: period, publicLink: null, coverage: [{ start, end: period, state: 'complete' }] },
    ], postings: [
      { id: 'old-observation', scopeId: 'private-linked-scope', firstObserved: iso(+end - 3 * DAY) },
      { id: 'museum-observation', scopeId: 'private-museum-scope', firstObserved: iso(+end - 2 * DAY) },
      { id: 'museum-prior-observation', scopeId: 'private-museum-scope', firstObserved: iso(+end - 8 * DAY) },
    ],
  };
  if (completeCompany) snapshot.scopes = snapshot.scopes.filter(scope => scope.lastVerifiedAt !== null);
  const tasks = createTasks({ db: runtime.db, now });
  const editorial = createHiringWireEditorial({ transport: { qualified: () => true, executionId: () => 'assembled-publication',
    step: async ({ context }) => ({ type: 'final', data: { snapshotId: context.snapshot.id, items: ['museum', 'assembled'].map(id =>
      ({ factId: context.facts.find(fact => fact.company.id === id).id, angle: 'counts' })) } }) } });
  const wire = createHiringWireService({ db: runtime.db, tasks, now, source: { authoritative: true, version: snapshot.sourceVersion, readSnapshot: async () => snapshot }, editorial });
  wire.enqueuePeriod(period); const task = tasks.claim({ workerId: 'assembled-company', kinds: ['hiring_wire'] });
  expect((await wire.runTask(task)).committed).toBe(true);
  return period;
}

test('the deployed Wire assertions verify real current and retained HTTP reads and render the exact published facts', async ({ page, browser }) => {
  const periodEnd = await publishSources();
  const read = async (path, context = page.request) => {
    const response = await context.get(runtime.origin + path);
    expect(response.status()).toBe(200);
    expect(response.headers()['x-robots-tag']).toContain('noindex');
    expect(response.headers()['cache-control']).toContain('no-store');
    return { json: await response.json() };
  };
  const stored = runtime.db.prepare('SELECT public_json FROM hiring_wire_editions WHERE status = ?').get('published');
  const expected = { periodEnd, editionSha256: digest(JSON.parse(stored.public_json)) };
  const edition = await verifyPublishedWire(expected, read, () => verificationTime);
  await page.clock.setFixedTime(verificationTime);
  await verifyWireStrip(page, runtime.origin, edition, { reducedMotion: false });

  const mobile = await browser.newContext({
    ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  });
  try {
    const mobilePage = await mobile.newPage();
    await mobilePage.clock.setFixedTime(verificationTime);
    await verifyWireStrip(mobilePage, runtime.origin, edition, { reducedMotion: true });
    expect(await mobilePage.locator('#hiring-wire').evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  } finally { await mobile.close(); }
  expect(runtime.modelCalls()).toBe(0);
});

test('real approved source evidence appears in public HTML and client company navigation without invented checks', async ({ browser, page }) => {
  const checked = await publishSources();
  const context = await browser.newContext({ javaScriptEnabled: false, ignoreHTTPSErrors: true }); const staticPage = await context.newPage();
  const response = await staticPage.goto(runtime.origin + '/companies/assembled'); expect(response.status()).toBe(200);
  await expect(staticPage.locator('.tracked-sources a')).toHaveCount(2);
  await expect(staticPage.locator('.tracked-sources a').first()).toHaveAttribute('href', 'https://careers.example.com/jobs');
  await expect(staticPage.locator('.tracked-sources time')).toHaveCount(1);
  await expect(staticPage.locator('.tracked-sources time')).toHaveAttribute('datetime', checked);
  await expect(staticPage.locator('.tracked-sources')).not.toContainText(/No successful|unavailable|private-/);
  const incomplete = staticPage.getByRole('region', { name: 'Historical hiring' });
  await expect(incomplete.locator('li b')).toHaveText(['Incomplete coverage', 'Incomplete coverage']);
  await expect(incomplete.locator('.history-bar')).toHaveCount(0);
  await context.close();
  await page.goto(runtime.origin); await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible();
  await page.locator('.job-company').click();
  await expect(page.locator('.tracked-sources a')).toHaveCount(2);
  await expect(page.locator('.tracked-sources a').last()).toHaveAttribute('href', 'https://ats.example.org/openings');
  await expect(page.locator('.tracked-sources time')).toHaveCount(1);
  expect(runtime.calls.some(call => call.path === '/api/v1/companies/assembled/report' && call.status === 200)).toBe(true);
  expect(runtime.modelCalls()).toBe(1);
  // Clearing only the published history removes links; it never recycles raw company sources.
  runtime.db.prepare('DELETE FROM hiring_wire_editions').run();
  await page.reload(); await expect(page.getByRole('heading', { name: 'Assembled Company', exact: true })).toBeVisible();
  await expect(page.locator('.tracked-sources')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Historical hiring' })).toHaveCount(0);
  await expect(page.locator('.report-facts time')).toHaveCount(0);
});

test('published complete weeks show the tracking start and a true zero through the public report in every locale', async ({ page }) => {
  const period = await publishSources({ completeCompany: true });
  const monitoring = new Date(Date.parse(period) - 21 * 86_400_000).toISOString();
  const hydrationErrors = [];
  const recordHydrationError = message => {
    if (/hydrat|Minified React error #(418|423|425)/iu.test(message)) hydrationErrors.push(message);
  };
  page.on('pageerror', error => recordHydrationError(error.message));
  page.on('console', message => { if (message.type() === 'error') recordHydrationError(message.text()); });
  for (const prefix of ['', '/de', '/fr', '/it', '/es']) {
    await page.goto(runtime.origin + prefix + '/companies/assembled');
    await expect(page.locator('.report-facts time')).toHaveAttribute('datetime', monitoring);
    const history = page.locator('.hiring-history');
    await expect(history.locator('li[data-coverage="complete"] b')).toHaveText(['0', '1']);
    await expect(history.locator('.history-bar')).toHaveCount(1);
    await page.locator('#header-sign-in').click();
    await expect(page.locator('#sign-in-dialog')).toBeVisible();
  }
  expect(hydrationErrors).toEqual([]);
});
