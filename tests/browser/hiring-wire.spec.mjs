// Real public response contracts are fixtures here; no edition data ships in web assets.
import { expect, test } from '@playwright/test';
import { completed, job, mockApi, search } from './api-fixture.mjs';
import { variedWireEdition, wireEdition } from './hiring-wire-fixture.mjs';
const published = wireEdition;
const motion = page => page.locator('.wire-track').evaluate(node => getComputedStyle(node).animationPlayState);
test.beforeEach(async ({ page }) => { await page.clock.install({ time: new Date('2026-10-27T12:00:00.000Z') }); });

test('published facts move past hover and click while company links stay internal and accessible', async ({ page }) => {
  const edition = published();
  edition.edition.items[0].company.url = 'https://example.com/about/company/';
  const calls = await mockApi(page, { 'GET /hiring-wire': edition });
  await page.goto('/');
  const wire = page.getByRole('region', { name: 'Company updates', exact: true });
  await expect(wire).toBeVisible();
  await expect(wire.getByRole('link')).toHaveCount(2);
  const first = wire.getByRole('link').first();
  await expect(first.locator('.wire-change')).toHaveText('↑ +50%');
  await expect(wire.getByRole('link').nth(1).locator('.wire-change')).toHaveText('0 → 3');
  await expect(first).toHaveAttribute('href', '/companies/library');
  await expect(first.locator('.wire-headline')).toHaveText('More roles on the board');
  await expect(wire.locator('.wire-items').first().locator('.wire-spark')).toHaveCount(2);
  await expect(wire).not.toContainText('WoW');
  await expect(wire.getByRole('button')).toHaveCount(0);
  const before = await page.locator('.wire-track').evaluate(node => getComputedStyle(node).transform);
  await first.hover({ force: true });
  await expect.poll(() => motion(page)).toBe('running');
  await expect.poll(() => page.locator('.wire-track').evaluate(node => getComputedStyle(node).transform)).not.toBe(before);
  await first.click({ force: true });
  await expect(page).toHaveURL(/\/companies\/library$/);
  await expect.poll(() => motion(page)).toBe('running');
  await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  expect(calls.filter(call => call.key === 'GET /hiring-wire')).toHaveLength(1);
});

test('reduced motion freezes the tape and preserves keyboard access to every story', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 375, height: 780 });
  await mockApi(page, { 'GET /hiring-wire': published() });
  await page.goto('/');
  const wire = page.locator('#hiring-wire');
  await expect(wire).toBeVisible();
  await expect.poll(() => page.locator('.wire-track').evaluate(node => getComputedStyle(node).animationName)).toBe('none');
  await expect.poll(() => wire.locator('.wire-viewport').evaluate(node => getComputedStyle(node).overflowX)).toBe('auto');
  await page.locator('.brand').focus();
  await page.keyboard.press('Tab');
  await expect(wire.getByRole('link').first()).toBeFocused();
  await page.keyboard.press('Tab');
  const last = wire.getByRole('link').last();
  await expect(last).toBeFocused();
  const geometry = await last.evaluate(node => {
    const link = node.getBoundingClientRect(), frame = node.closest('.wire-viewport').getBoundingClientRect();
    return { right: link.right, left: link.left, frameRight: frame.right, frameLeft: frame.left };
  });
  expect(geometry.left).toBeGreaterThanOrEqual(geometry.frameLeft - 1);
  expect(geometry.left).toBeLessThan(geometry.frameRight);
});

test('dialogs and document visibility pause the tape without changing its height', async ({ page }) => {
  await mockApi(page, { 'GET /hiring-wire': published(), 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed([]) });
  await page.goto('/'); await expect(page.locator('#hiring-wire')).toBeVisible();
  const height = await page.locator('#hiring-wire').evaluate(node => node.getBoundingClientRect().height);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect.poll(() => motion(page)).toBe('paused');
  expect(await page.locator('#hiring-wire').evaluate(node => node.getBoundingClientRect().height)).toBe(height);
  await page.keyboard.press('Escape');
  await expect.poll(() => motion(page)).toBe('running');
  await page.getByRole('button', { name: 'Delete Library desk', exact: true }).click();
  await expect(page.locator('#delete-search-dialog')).toBeVisible();
  await expect.poll(() => motion(page)).toBe('paused');
  await page.keyboard.press('Escape');
  await expect.poll(() => motion(page)).toBe('running');
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => motion(page)).toBe('paused');
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => motion(page)).toBe('running');
});

const top = locator => locator.evaluate(node => node.getBoundingClientRect().top);

test('a late edition adds its band and keeps focus and unsent text', async ({ page }) => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const calls = await mockApi(page, { 'GET /hiring-wire': async () => { await pending; return published(); } });
  await page.goto('/');
  const query = page.locator('#query');
  await query.fill('Museum jobs');
  await expect.poll(() => calls.some(call => call.key === 'GET /hiring-wire')).toBe(true);
  await expect(page.locator('.wire-band')).toHaveCount(0);
  const before = await top(query);
  release();
  await expect(page.locator('#hiring-wire')).toBeVisible();
  await expect(query).toHaveValue('Museum jobs');
  await expect(query).toBeFocused();
  expect(await top(query)).toBeCloseTo(before + 49, 1);
});

test('scroll anchoring holds the place of a reader who has scrolled when an edition arrives or expires', async ({ page }) => {
  await page.clock.pauseAt(new Date('2026-11-08T23:59:59.000Z'));
  await page.setViewportSize({ width: 1280, height: 550 });
  let release, reads = 0;
  const pending = new Promise(resolve => { release = resolve; });
  await mockApi(page, { 'GET /hiring-wire': async () => { if (++reads > 1) return { state: 'unavailable', edition: null }; await pending; return published(); } });
  await page.goto('/'); await expect.poll(() => reads).toBe(1);
  await page.evaluate(() => scrollTo(0, 300));
  const main = page.locator('#main'), before = await top(main);
  release();
  await expect(page.locator('#hiring-wire')).toHaveCount(1); await page.clock.runFor(100);
  expect(await page.evaluate(() => scrollY)).toBeCloseTo(349, 0); expect(await top(main)).toBeCloseTo(before, 1);
  await page.clock.runFor(1000);
  await expect(page.locator('.wire-band')).toHaveCount(0); await page.clock.runFor(100);
  expect(await page.evaluate(() => scrollY)).toBeCloseTo(300, 0); expect(await top(main)).toBeCloseTo(before, 1);
});

test('keyboard reading freezes the ordinary-motion tape and reveals the focused company', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 780 });
  await mockApi(page, { 'GET /hiring-wire': variedWireEdition() });
  await page.goto('/'); await expect(page.locator('#hiring-wire')).toBeVisible();
  await expect.poll(() => page.locator('.wire-track').evaluate(node => getComputedStyle(node).animationName)).toBe('wire-ride');
  await page.locator('.brand').focus(); await page.keyboard.press('Tab');
  await expect(page.locator('#hiring-wire').getByRole('link').first()).toBeFocused();
  await expect.poll(() => page.locator('.wire-track').evaluate(node => getComputedStyle(node).animationName)).toBe('none');
  await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
  await expect(page.locator('#hiring-wire').getByRole('link').last()).toBeFocused();
  await expect.poll(() => page.locator('.wire-viewport').evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
});

test('the exact edition deadline hides news, refreshes once and removes its band', async ({ page }) => {
  await page.clock.pauseAt(new Date('2026-11-08T23:59:59.000Z'));
  let reads = 0;
  await mockApi(page, { 'GET /hiring-wire': () => ++reads === 1 ? published() : { state: 'unavailable', edition: null } });
  await page.goto('/'); await expect(page.locator('#hiring-wire')).toBeVisible();
  const query = page.locator('#query'); await query.fill('Museum jobs'); const before = await top(query);
  await page.clock.runFor(999); await expect(page.locator('#hiring-wire')).toBeVisible();
  await page.clock.runFor(1); await expect(page.locator('#hiring-wire')).toHaveCount(0);
  await expect.poll(() => reads).toBe(2);
  await expect(query).toBeFocused(); await expect(query).toHaveValue('Museum jobs');
  await expect(page.locator('.wire-band')).toHaveCount(0); expect(await top(query)).toBeCloseTo(before - 49, 1);
  await page.clock.runFor(30_000); expect(reads).toBe(2);
});

test('an expired returned payload stays hidden without an immediate refetch loop', async ({ page }) => {
  await page.clock.pauseAt(new Date('2026-11-09T00:00:01.000Z'));
  let reads = 0;
  await mockApi(page, { 'GET /hiring-wire': () => { reads++; return published(); } });
  await page.goto('/'); await page.locator('#query').fill('Museum jobs');
  await expect.poll(() => reads).toBe(1); await expect(page.locator('#hiring-wire')).toHaveCount(0);
  await page.clock.runFor(30_000); expect(reads).toBe(1);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => reads).toBe(2);
  await page.clock.runFor(30_000); expect(reads).toBe(2);
  await expect(page.locator('#hiring-wire')).toHaveCount(0);
});

test('expiry moves only a removed news focus to the main landmark without scrolling', async ({ page }) => {
  await page.clock.pauseAt(new Date('2026-11-08T23:59:59.000Z'));
  let reads = 0;
  await mockApi(page, { 'GET /hiring-wire': () => ++reads === 1 ? published() : { state: 'unavailable', edition: null } });
  await page.goto('/'); await expect(page.locator('#hiring-wire')).toBeVisible();
  await page.locator('.brand').focus(); await page.keyboard.press('Tab');
  await expect(page.locator('#hiring-wire').getByRole('link').first()).toBeFocused();
  const before = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
  await page.clock.runFor(1000);
  await expect(page.locator('#hiring-wire')).toHaveCount(0); await expect(page.locator('#main')).toBeFocused();
  expect(await page.evaluate(() => ({ x: scrollX, y: scrollY }))).toEqual(before);
});

test('render-driven deadline removal recovers news focus before its DOM is removed', async ({ page }) => {
  await page.clock.pauseAt(new Date('2026-10-27T12:00:01.000Z'));
  await page.setViewportSize({ width: 1280, height: 400 });
  await mockApi(page, { 'GET /hiring-wire': published() });
  await page.goto('/'); await expect(page.locator('#hiring-wire')).toBeVisible();
  await page.locator('#query').fill('Museum jobs');
  await page.locator('.brand').focus(); await page.keyboard.press('Tab');
  await expect(page.locator('#hiring-wire').getByRole('link').first()).toBeFocused();
  // Advance wall time without running the queued expiry timer. Scrolling then rerenders App.
  await page.clock.setSystemTime(new Date('2026-11-09T00:00:01.000Z'));
  const target = await page.evaluate(() => {
    const y = Math.min(600, document.documentElement.scrollHeight - innerHeight);
    scrollTo(0, y); return { y, top: document.querySelector('#main').getBoundingClientRect().top };
  });
  // Beyond the 500 pixels that show the control, with the band and without it.
  expect(target.y).toBeGreaterThan(550);
  await expect(page.locator('#back-to-top')).toBeVisible();
  await expect(page.locator('#hiring-wire')).toHaveCount(0);
  await expect(page.locator('#main')).toBeFocused();
  expect(await page.evaluate(() => scrollY)).toBeCloseTo(target.y - 49, 0);
  expect(await top(page.locator('#main'))).toBeCloseTo(target.top, 1);
  await expect(page.locator('#query')).toHaveValue('Museum jobs');
});

test('visibility return after the week ends shows the next published edition', async ({ page }) => {
  await page.clock.pauseAt(new Date('2026-11-01T23:59:59.000Z'));
  const next = published();
  Object.assign(next.edition, {
    id: '2026-11-02', period: { start: '2026-10-26T00:00:00.000Z', end: '2026-11-02T00:00:00.000Z', previousStart: '2026-10-19T00:00:00.000Z' },
    snapshotAt: '2026-11-02T00:00:00.000Z', publishedAt: '2026-11-02T00:00:00.000Z', expiresAt: '2026-11-16T00:00:00.000Z',
  });
  let reads = 0;
  await mockApi(page, { 'GET /hiring-wire': () => ++reads === 1 ? published() : next });
  await page.goto('/'); await expect(page.locator('#hiring-wire')).toHaveAttribute('data-edition', '2026-10-26');
  await page.locator('#query').fill('Museum jobs'); const before = await page.locator('#query').boundingBox();
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.setSystemTime(new Date('2026-11-02T00:00:01.000Z'));
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('#hiring-wire')).toHaveAttribute('data-edition', '2026-11-02');
  expect(reads).toBe(2); expect((await page.locator('#query').boundingBox()).y).toBe(before.y);
});

for (const response of [{ state: 'unavailable', edition: null }, { abort: true }, { ...published(), edition: { ...published().edition, items: [] } }]) {
  test(`unavailable or malformed company news leaves search usable: ${JSON.stringify(response).slice(0, 80)}`, async ({ page }) => {
    await mockApi(page, { 'GET /hiring-wire': response }); await page.goto('/');
    await expect(page.locator('#query')).toBeVisible();
    await expect(page.locator('#hiring-wire')).toHaveCount(0); await expect(page.locator('.wire-band')).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelector('#main').getBoundingClientRect().top - document.querySelector('.masthead').getBoundingClientRect().bottom)).toBeCloseTo(0, 1);
    await page.locator('#query').fill('Museum jobs');
    await expect(page.locator('#query')).toHaveValue('Museum jobs');
  });
}

test('an editorial edition shows the phrase, a seven-day sparkline and a whole-percent chip at desktop width', async ({ page }) => {
  await page.setViewportSize({ width: 1411, height: 900 });
  await mockApi(page, { 'GET /hiring-wire': variedWireEdition() });
  await page.goto('/');
  const links = page.locator('#hiring-wire').getByRole('link');
  await expect(links).toHaveCount(3);
  await expect(links.nth(0).locator('.wire-headline')).toHaveText('Listing activity picks up');
  await expect(links.nth(0).locator('.wire-change')).toHaveText('↑ +35%');
  await expect(links.nth(0).locator('.wire-change')).toHaveAttribute('aria-label', /^Newly observed listings changed \+35%, October 19\s–\s25: 31; week before: 23$/u);
  await expect(links.nth(1).locator('.wire-change')).toHaveText('↓ −25%');
  await expect(links.nth(2).locator('.wire-change')).toHaveText('→ 0%');
  const points = (await links.nth(0).locator('.wire-spark polyline').getAttribute('points')).split(' ').map(point => point.split(',').map(Number));
  expect(points.map(([x]) => x)).toEqual([2, 7, 12, 17, 22, 27, 32]);
  expect(points.map(([, y]) => Math.round(y * 10) / 10)).toEqual([13, 9.3, 13, 5.7, 9.3, 2, 2]);
  for (const link of await links.all()) await expect(link.locator('.wire-headline')).toBeVisible();
  const type = await links.nth(0).evaluate(node => ({ size: getComputedStyle(node).fontSize, chip: getComputedStyle(node.querySelector('.wire-change')).backgroundColor }));
  expect(type).toEqual({ size: '12px', chip: 'rgb(17, 16, 14)' });
  // The loop takes at least 45 seconds, and longer once the tape is wider than 45 × 27 pixels.
  const duration = await page.locator('.wire-track').evaluate(node => parseFloat(getComputedStyle(node).animationDuration));
  const width = await page.locator('.wire-group').first().evaluate(node => node.getBoundingClientRect().width);
  expect(duration).toBeCloseTo(Math.max(45, width / 27), 1);
});

test('the phrase follows the interface language and the headline column is hidden at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, { 'GET /hiring-wire': variedWireEdition() });
  await page.goto('/de/');
  const first = page.locator('#hiring-wire').getByRole('link').first();
  await expect(first.locator('.wire-headline')).toHaveText('Stellenaktivität nimmt zu');
  await expect(first.locator('.wire-headline')).toBeHidden();
  await expect(first.locator('.wire-company')).toBeVisible();
  await expect(first.locator('.wire-spark')).toBeVisible();
  await expect(first.locator('.wire-change')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

// A week that crosses into a new year names both years and leaves the tape less room.
const weeks = {
  'the edition\'s second week': { start: '2026-10-19', now: '2026-11-08', tape: { 320: 150, 390: 220 },
    text: { en: /^Oct 19\s?–\s?25$/u, de: /^19\.\s?–\s?25\. Okt\.$/u, fr: /^19\s?–\s?25 oct\.$/u, it: /^19\s?–\s?25 ott$/u, es: /^19\s?–\s?25 oct$/u } },
  'the week of the new year': { start: '2026-12-28', now: '2027-01-05', tape: { 320: 100, 390: 170 },
    text: { en: /^Dec 28, 2026\s–\sJan 3, 2027$/u, de: /^28\. Dez\. 2026\s–\s3\. Jan\. 2027$/u, fr: /^28 déc\. 2026\s–\s3 janv\. 2027$/u, it: /^28 dic 2026\s–\s0?3 gen 2027$/u, es: /^28 dic 2026\s–\s3 ene 2027$/u } },
};
for (const [name, { start, now, tape: room, text }] of Object.entries(weeks)) for (const [locale, week] of Object.entries(text)) {
  test(`the week of the figures stands still at the start of the strip in ${name}: ${locale}`, async ({ page }) => {
    await page.clock.setSystemTime(new Date(`${now}T12:00:00.000Z`));
    const published = variedWireEdition(), { edition } = published;
    const later = Date.parse(start) - Date.parse(edition.period.start), moved = time => new Date(Date.parse(time) + later).toISOString();
    for (const key of Object.keys(edition.period)) edition.period[key] = moved(edition.period[key]);
    for (const key of ['snapshotAt', 'publishedAt', 'expiresAt']) edition[key] = moved(edition[key]);
    edition.id = moved(edition.id).slice(0, 10);
    await mockApi(page, { 'GET /hiring-wire': published });
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 640 });
      if (width === 320) await page.goto(locale === 'en' ? '/' : `/${locale}/`);
      const period = page.locator('.wire-period'), viewport = page.locator('.wire-viewport');
      await expect(period).toHaveText(week); await expect(period).toBeInViewport({ ratio: 1 });
      const [label, tape] = [await period.boundingBox(), await viewport.boundingBox()];
      expect(label.x + label.width).toBeLessThanOrEqual(tape.x); expect(tape.width).toBeGreaterThan(room[width]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  });
}

test('Reduce motion in Settings survives a reload and keeps the tape static over the system preference', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await mockApi(page, { 'GET /hiring-wire': variedWireEdition() });
  await page.goto('/'); await expect(page.locator('#hiring-wire')).toBeVisible();
  const animation = () => page.locator('.wire-track').evaluate(node => getComputedStyle(node).animationName);
  await expect.poll(animation).toBe('wire-ride');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const setting = page.getByRole('checkbox', { name: 'Reduce motion' });
  await expect(setting).not.toBeChecked();
  await setting.check();
  await page.keyboard.press('Escape');
  await expect.poll(animation).toBe('none');
  await page.reload(); await expect(page.locator('#hiring-wire')).toBeVisible();
  await expect.poll(animation).toBe('none');
  await expect.poll(() => page.locator('.wire-viewport').evaluate(node => getComputedStyle(node).overflowX)).toBe('auto');
  await expect(page.locator('.wire-duplicate')).toBeHidden();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect.poll(animation).toBe('none');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(setting).toBeChecked();
  await setting.uncheck();
  await page.keyboard.press('Escape');
  await page.reload(); await expect(page.locator('#hiring-wire')).toBeVisible();
  await expect.poll(animation).toBe('wire-ride');
});

test('with the Settings flag off, the system reduced-motion preference still holds the tape and row entrances', async ({ page }) => {
  // Count script-driven entrances on result rows; the CSS media query alone cannot stop them.
  await page.addInitScript(() => {
    window.rowAnimations = 0;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) { if (this.closest?.('[data-job]')) window.rowAnimations++; return animate.apply(this, args); };
  });
  await page.setViewportSize({ width: 1280, height: 550 });
  const first = { ...completed(Array.from({ length: 6 }, (_, index) => job(index))), continuation: { state: 'open', cursor: 'next', retryAfterMs: null } };
  await mockApi(page, { 'GET /hiring-wire': variedWireEdition(), 'GET /searches': { items: [search()] },
    'GET /searches/search-1/results': call => call.url.searchParams.get('cursor') ? completed(Array.from({ length: 4 }, (_, index) => job(index + 6))) : first });
  const revealSecondPage = async () => {
    await page.goto('/'); await expect(page.locator('#hiring-wire')).toBeVisible();
    await expect(page.locator('[data-job]')).toHaveCount(6);
    await page.locator('#feed-tail').scrollIntoViewIfNeeded();
    await expect.poll(() => page.locator('[data-job]').count()).toBeGreaterThan(6);
    await page.evaluate(() => scrollTo(0, 0));
    return page.evaluate(() => window.rowAnimations);
  };
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(await revealSecondPage()).toBeGreaterThan(0);
  // A stored "false" is not a choice against the system preference.
  await page.evaluate(() => localStorage.setItem('justup.reduce-motion', 'false'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await revealSecondPage()).toBe(0);
  await expect.poll(() => page.locator('.wire-track').evaluate(node => getComputedStyle(node).animationName)).toBe('none');
  await expect(page.locator('#hiring-wire')).toHaveClass(/wire-reading/);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const setting = page.getByRole('checkbox', { name: 'Reduce motion' });
  await expect(setting).not.toBeChecked();
  await expect(setting).toHaveAccessibleDescription('Your system motion preference is also respected.');
});

test('the tape holds while the strip is scrolled off screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await mockApi(page, { 'GET /hiring-wire': published(), 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed([]) });
  await page.goto('/'); await expect(page.locator('#hiring-wire')).toBeVisible();
  await expect.poll(() => motion(page)).toBe('running');
  await page.evaluate(() => document.querySelector('.wire-band').style.marginBottom = '3000px');
  await page.evaluate(() => scrollTo(0, 2000));
  await expect.poll(() => motion(page)).toBe('paused');
  await page.evaluate(() => scrollTo(0, 0));
  await expect.poll(() => motion(page)).toBe('running');
});
