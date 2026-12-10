// Retained public HTML/client globe contracts; local API fixtures, no provider calls.
import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { mockApi, session } from './api-fixture.mjs';
import { companyReportSample, hiringFootprintSample } from './company-report-fixture.mjs';

async function openReport(page, companyId, origin) {
  const url = `${origin}/companies/${encodeURIComponent(companyId)}`;
  const response = await page.goto(url);
  expect(response?.status() === 200 && response.url() === url
    && /noindex/.test(response.headers()['x-robots-tag'] ?? '')).toBe(true);
  const panel = page.locator('.company-footprint');
  await expect(panel).toBeVisible();
  return panel;
}

async function observedReport(page, { observedCompanyId, countryCode, listingCount }, origin, { scripted = true } = {}) {
  const panel = await openReport(page, observedCompanyId, origin);
  const name = new Intl.DisplayNames('en', { type: 'region' }).of(countryCode);
  await expect(panel.getByRole('list', { name: 'Countries listed in the sample' }))
    .toContainText(`${name} ${listingCount.toLocaleString('en')}`);
  const globe = panel.getByRole('group', { name: 'Hiring country globe' });
  await expect(globe).toHaveAccessibleDescription(/Country locations identified.*sampled listings/s);
  // With scripts, the land shapes arrive and the view centres on the hiring countries before any reading.
  if (scripted) await expect(globe.locator('.globe-other-land').first()).toBeAttached();
  return globe;
}

async function unknownReport(page, companyId, origin) {
  const panel = await openReport(page, companyId, origin);
  const globe = panel.getByRole('group', { name: 'Neutral world globe' });
  await expect(globe).toHaveAccessibleDescription(/Hiring countries are unknown/);
  await expect(globe.locator('[data-country]')).toHaveCount(0);
  await expect(panel.getByRole('list')).toHaveCount(0);
}

async function globeCenter(globe) {
  await globe.scrollIntoViewIfNeeded();
  const box = await globe.boundingBox();
  if (!box) throw new Error('The company globe has no interactive area.');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function verifyPublicFootprint(browser, page, config) {
  const sample = config.scenario.hiringFootprint;
  const origin = config.origin;
  const globe = await observedReport(page, sample, origin);
  const coast = globe.locator('.globe-grid');
  const initial = await coast.getAttribute('d');
  await globe.press('ArrowRight');
  await expect(coast).not.toHaveAttribute('d', initial);
  const country = globe.locator(`[data-country="${sample.countryCode}"]`);
  // A reviewed country may start on the far hemisphere. Follow the same
  // keyboard rotation that a reader can use until the highlighted path appears.
  await expect.poll(async () => {
    if (await country.count() === 1) return true;
    const before = await coast.getAttribute('d');
    await globe.press('ArrowRight');
    await expect(coast).not.toHaveAttribute('d', before);
    return false;
  }, { timeout: 15_000, intervals: [60] }).toBe(true);
  await expect(country).toBeVisible();
  await expect(country).toHaveAttribute('d', /^M.+Z$/);
  expect(await country.evaluate(path => {
    const ocean = path.ownerSVGElement?.querySelector('.globe-ocean');
    const style = getComputedStyle(path);
    const transparentFill = style.fill === 'transparent' || /^rgba\(.*,\s*0\)$/.test(style.fill);
    if (!ocean || style.fill === 'none' || transparentFill || style.fill === getComputedStyle(ocean).fill || Number(style.fillOpacity) === 0) return false;
    for (let element = path; element; element = element.parentElement) {
      if (Number(getComputedStyle(element).opacity) === 0) return false;
    }
    return true;
  }), 'The evidenced country has a visible fill.').toBe(true);
  await globe.press('Home');
  await expect(coast).toHaveAttribute('d', initial);
  const center = await globeCenter(globe);
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  try { await page.mouse.move(center.x + 40, center.y + 12); } finally { await page.mouse.up(); }
  await expect(coast).not.toHaveAttribute('d', initial);
  const moved = await coast.getAttribute('d');
  expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(coast).toHaveAttribute('d', moved);
  await unknownReport(page, sample.unknownCompanyId, origin);

  const noScript = await browser.newContext({ locale: 'en', javaScriptEnabled: false });
  try {
    const staticPage = await noScript.newPage();
    await observedReport(staticPage, sample, origin, { scripted: false });
    await unknownReport(staticPage, sample.unknownCompanyId, origin);
  } finally { await noScript.close(); }

  const mobile = await browser.newContext({ locale: 'en', viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  try {
    const mobilePage = await mobile.newPage();
    const touchGlobe = await observedReport(mobilePage, sample, origin);
    const outline = touchGlobe.locator('.globe-grid');
    const before = await outline.getAttribute('d');
    await expect(touchGlobe).toHaveCSS('touch-action', 'pan-y pinch-zoom');
    const { x, y } = await globeCenter(touchGlobe);
    const cdp = await mobile.newCDPSession(mobilePage);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 48, y }] });
    } finally { await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
    await expect(outline).not.toHaveAttribute('d', before);
  } finally { await mobile.close(); }
}

const origin = `http://127.0.0.1:${process.env.JUSTUP_PUBLIC_TEST_PORT || 4207}`;
test.use({ baseURL: origin, viewport: { width: 1280, height: 900 } });
const globe = page => page.getByRole('group', { name: 'Neutral world globe' });
// The graticule turns with every view, before and after the land shapes load.
const coast = page => page.locator('.globe-grid');
const footprintConfig = { origin, scenario: { hiringFootprint: {
  observedCompanyId: 'footprint', unknownCompanyId: 'library', countryCode: 'JP', listingCount: 1,
} } };
async function open(page) {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/companies/library');
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeEnabled();
  await globe(page).scrollIntoViewIfNeeded();
  return errors;
}
async function center(page) { const box = await globe(page).boundingBox(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; }
async function pinchWithTwoContacts(page, cdp, at, secondY = at.y) {
  const contacts = radius => [{ x: at.x - radius, y: at.y, id: 1 }, { x: at.x + radius, y: secondY, id: 2 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: contacts(35) });
  for (let step = 1; step <= 12; step++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: contacts(35 + step * 5) });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
async function capture(page, name) {
  if (!process.env.JUSTUP_GLOBE_QA_DIR) return;
  await mkdir(process.env.JUSTUP_GLOBE_QA_DIR, { recursive: true });
  await page.screenshot({ path: join(process.env.JUSTUP_GLOBE_QA_DIR, `${name}.png`), fullPage: true });
}

test('public HTML has a neutral textual alternative and no hiring-country inference, including a failed report', async ({ browser, page }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const staticPage = await context.newPage(); await staticPage.goto(origin + '/companies/library');
  await expect(staticPage.locator('.company-footprint')).toContainText('UNKNOWN');
  await expect(staticPage.locator('.company-footprint')).toContainText('Hiring countries are unknown.');
  await expect(globe(staticPage)).toHaveAccessibleDescription(/Hiring countries are unknown.*arrow keys.*vertical.*Browser zoom/s);
  await context.close();
  await mockApi(page, { 'GET /session': session({ user: null }), 'GET /companies/library/report': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable' } } } });
  // Client navigation starts from source-independent HTML and uses the failed API report.
  await page.goto('/'); await page.getByRole('link', { name: 'Companies', exact: true }).click();
  await page.getByRole('link', { name: 'Test Library', exact: true }).click();
  await expect(page.locator('.company-footprint')).toContainText('Hiring countries are unknown.');
  await expect(page.locator('.report-record').getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.locator('.company-footprint [data-country], .company-footprint [data-hiring]')).toHaveCount(0);
});

test('known countries are listed in public HTML and fill only their visible globe areas after navigation', async ({ browser, page }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const staticPage = await context.newPage();
  await staticPage.goto(origin + '/companies/footprint');
  const list = current => current.getByRole('list', { name: 'Countries listed in the sample' });
  for (const label of ['Switzerland 3', 'Japan 1', 'Tuvalu 1']) await expect(list(staticPage)).toContainText(label);
  await expect(staticPage.getByRole('group', { name: 'Hiring country globe' }))
    .toHaveAccessibleDescription(/Country locations identified for 3 of 6 sampled listings/);
  await context.close();

  await mockApi(page, { 'GET /session': session({ user: null }), 'GET /companies/library/report': {
    ...companyReportSample('library'), hiringFootprint: hiringFootprintSample,
  } });
  await page.goto('/'); await page.getByRole('link', { name: 'Companies', exact: true }).click();
  await page.getByRole('link', { name: 'Test Library', exact: true }).click();
  const target = page.getByRole('group', { name: 'Hiring country globe' });
  const swiss = target.locator('[data-country="CH"]'), japan = target.locator('[data-country="JP"]');
  // The view centres on Switzerland and Japan together, so both are in sight from the start.
  await expect(swiss).toHaveAttribute('d', /^M.+Z$/);
  await expect(japan).toHaveAttribute('d', /^M.+Z$/);
  await expect(target.locator('.globe-other-land').first()).toBeAttached();
  await expect(list(page)).toContainText('Tuvalu 1');
  await capture(page, 'desktop-evidenced-countries');
  // Fifteen 8-degree steps south turn both away; Tuvalu has no shape to draw.
  for (let i = 0; i < 15; i++) await target.press('ArrowDown');
  await expect(swiss).toHaveCount(0);
  await expect(japan).toHaveCount(0);
  await expect(target.locator('[data-country="TV"]')).toHaveCount(0);
  await capture(page, 'desktop-evidenced-opposite-hemisphere');
  await target.press('Home');
  await expect(swiss).toHaveCount(1);
  await expect(japan).toHaveCount(1);
});

test('deployed footprint checks exercise the built public reports with static, desktop and touch views', async ({ browser, page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await verifyPublicFootprint(browser, page, footprintConfig);
});

test('the deployed footprint check refuses an invisible highlighted country', async ({ browser, page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/assets/*.css', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: `${await response.text()}\n.globe-country { opacity: 0 !important; }` });
  });
  await expect(verifyPublicFootprint(browser, page, footprintConfig)).rejects.toThrow('The evidenced country has a visible fill.');
});

test('pointer drag, release, arrows and Home rotate a square globe with keyboard-only focus and no idle movement', async ({ page }) => {
  const errors = await open(page); const target = globe(page), land = coast(page);
  const box = await target.boundingBox(); expect(box.width).toBe(box.height);
  const initial = await land.getAttribute('d'); const at = await center(page);
  await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.mouse.move(at.x + 90, at.y + 20, { steps: 5 }); await page.mouse.up();
  await expect(land).not.toHaveAttribute('d', initial); await expect(target).toHaveCSS('outline-style', 'none');
  const released = await land.getAttribute('d'); await page.mouse.move(at.x - 50, at.y); await expect(land).toHaveAttribute('d', released);
  await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab'); await expect(target).toBeFocused();
  await expect(target).toHaveCSS('outline-style', 'solid');
  for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) { const before = await land.getAttribute('d'); await target.press(key); await expect(land).not.toHaveAttribute('d', before); }
  const beforeModifiers = await land.getAttribute('d');
  const shortcuts = await target.evaluate(element => ['ctrlKey', 'metaKey', 'altKey'].map(modifier => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', [modifier]: true, bubbles: true, cancelable: true }))));
  expect(shortcuts).toEqual([true, true, true]); await expect(land).toHaveAttribute('d', beforeModifiers);
  await target.press('Home'); await expect(land).toHaveAttribute('d', initial);
  await page.clock.install(); await page.clock.runFor(5000); await expect(land).toHaveAttribute('d', initial);
  await capture(page, 'desktop-keyboard-focus');
  // A pointer focus shows no ring. Clicking the globe while it keeps keyboard focus would leave the ring on.
  await target.evaluate(element => element.blur());
  await page.mouse.click(at.x, at.y); await expect(target).toBeFocused(); await expect(target).toHaveCSS('outline-style', 'none');
  await capture(page, 'desktop-neutral-globe');
  for (let i = 0; i < 12; i++) await target.press('ArrowRight');
  await page.mouse.click(at.x, at.y); await capture(page, 'desktop-opposite-hemisphere');
  // A synchronous input burst schedules one frame rather than one render per event.
  await page.clock.runFor(20);
  const beforeBurst = await land.getAttribute('d');
  const frames = await target.evaluate(element => {
    const original = window.requestAnimationFrame; let scheduled = 0;
    window.requestAnimationFrame = callback => { scheduled++; return original.call(window, callback); };
    const box = element.getBoundingClientRect();
    try { for (let i = 0; i < 50; i++) element.dispatchEvent(new WheelEvent('wheel', { deltaY: 10, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 })); }
    finally { window.requestAnimationFrame = original; }
    return scheduled;
  });
  expect(frames).toBe(1); await page.clock.runFor(20); await expect(land).not.toHaveAttribute('d', beforeBurst);
  await target.evaluate(element => element.addEventListener('pointerdown', event => { element.dataset.testPointerId = String(event.pointerId); }, { once: true }));
  await page.mouse.move(at.x, at.y); await page.mouse.down();
  const pointerId = Number(await target.getAttribute('data-test-pointer-id'));
  await target.dispatchEvent('pointercancel', { pointerId });
  await target.evaluate(element => delete element.dataset.testPointerId);
  const cancelled = await land.getAttribute('d'); await page.mouse.move(at.x + 40, at.y); await page.mouse.up(); await page.clock.runFor(20); await expect(land).toHaveAttribute('d', cancelled);
  expect(errors).toEqual([]);
});

test('native wheel rotates without zoom or a scroll trap and leaves outside input and Ctrl zoom available', async ({ page }) => {
  await open(page); const target = globe(page), land = coast(page), at = await center(page);
  const initial = await land.getAttribute('d'), size = await target.boundingBox(), beforeScroll = await page.evaluate(() => scrollY);
  const focused = await page.evaluateHandle(() => document.activeElement);
  await page.mouse.move(at.x, at.y); await page.mouse.wheel(0, 90);
  await expect(land).not.toHaveAttribute('d', initial);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(beforeScroll);
  expect((await target.boundingBox()).width).toBe(size.width);
  expect(await page.evaluate(element => document.activeElement === element, focused)).toBe(true); await focused.dispose();
  await target.scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: 'Reset view' }).click(); await expect(land).toHaveAttribute('d', initial);
  const next = await center(page); await page.mouse.move(next.x, next.y); await page.mouse.wheel(50, 0); await expect(land).not.toHaveAttribute('d', initial);
  const horizontal = await land.getAttribute('d'); await page.keyboard.down('Shift'); await page.mouse.wheel(0, 40); await page.keyboard.up('Shift'); await expect(land).not.toHaveAttribute('d', horizontal);
  const rotated = await land.getAttribute('d');
  const allowed = await target.evaluate(element => element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: 100, clientX: element.getBoundingClientRect().x + element.clientWidth / 2, clientY: element.getBoundingClientRect().y + element.clientHeight / 2 })));
  expect(allowed).toBe(true); await expect(land).toHaveAttribute('d', rotated);
  const bounds = await target.boundingBox(); await page.mouse.move(bounds.x + 2, bounds.y + 2); await page.mouse.wheel(30, 0); await expect(land).toHaveAttribute('d', rotated);
  await page.mouse.move(10, 100); await page.mouse.wheel(0, 80); await expect(land).toHaveAttribute('d', rotated);
});

test('narrow touch horizontal rotation preserves native vertical scrolling, pinch zoom and reset under reduced motion', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  const page = await context.newPage(); const errors = await open(page); const target = globe(page), land = coast(page);
  await expect(target).toHaveCSS('touch-action', 'pan-y pinch-zoom');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const box = await target.boundingBox(); expect(box.width).toBe(box.height);
  const initial = await land.getAttribute('d'), at = await center(page); const cdp = await context.newCDPSession(page);
  async function swipe(from, to) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
    for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + (to.x - from.x) * i / 6, y: from.y + (to.y - from.y) * i / 6 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await swipe(at, { x: at.x - 80, y: at.y }); await expect(land).not.toHaveAttribute('d', initial);
  await page.getByRole('button', { name: 'Reset view' }).click(); await expect(land).toHaveAttribute('d', initial);
  await target.scrollIntoViewIfNeeded(); const vertical = await center(page), before = await page.evaluate(() => scrollY);
  await swipe(vertical, { x: vertical.x, y: vertical.y - 100 });
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(before); await expect(land).toHaveAttribute('d', initial);
  await target.focus(); await target.press('ArrowRight'); await expect(land).not.toHaveAttribute('d', initial); await target.press('Home'); await expect(land).toHaveAttribute('d', initial);
  await expect(page.locator('.company-footprint')).toContainText('Hiring countries are unknown.');
  await target.blur(); await capture(page, 'narrow-neutral-globe');
  // Native touch scrolling runs on the compositor, independently of mocked JS time.
  // Settle it and keep the whole sphere visible before choosing pinch contacts.
  await target.scrollIntoViewIfNeeded(); await expect(target).toBeInViewport({ ratio: 1 });
  await expect.poll(() => target.evaluate(async element => {
    const positions = [];
    for (let i = 0; i < 4; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const rect = element.getBoundingClientRect(); positions.push([scrollY, rect.x, rect.y].join(','));
    }
    return positions.every(position => position === positions[0]);
  })).toBe(true);
  // Keep the real pinch and its scale assertion outside the mocked clock.
  const zoom = await page.evaluate(() => visualViewport.scale), pinch = await center(page);
  const viewport = page.viewportSize();
  expect(pinch.x).toBeGreaterThan(100); expect(pinch.x).toBeLessThan(viewport.width - 100);
  expect(pinch.y).toBeGreaterThan(100); expect(pinch.y).toBeLessThan(viewport.height - 100);
  const diagnostics = await target.evaluate(element => ({ scrollY, sphere: element.getBoundingClientRect().toJSON(),
    viewport: { width: visualViewport.width, height: visualViewport.height, scale: visualViewport.scale, offsetTop: visualViewport.offsetTop } }));
  await pinchWithTwoContacts(page, cdp, pinch);
  await expect.poll(() => page.evaluate(() => visualViewport.scale), { message: `Native pinch at ${JSON.stringify({ pinch, ...diagnostics })}` }).toBeGreaterThan(zoom);
  await expect(land).toHaveAttribute('d', initial);
  await page.clock.install(); await page.clock.runFor(5000); await expect(land).toHaveAttribute('d', initial);
  expect(errors).toEqual([]); await context.close();
});

test('a second pinch contact outside the globe stops rotation while preserving native browser zoom', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  const page = await context.newPage(); const errors = await open(page), target = globe(page), land = coast(page);
  // Leave room for the contact above the globe, independent of masthead height.
  await target.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await expect(target).toBeInViewport({ ratio: 1 });
  const box = await target.boundingBox(), at = await center(page), secondY = box.y - 24;
  expect(secondY).toBeGreaterThan(0);
  const initial = await land.getAttribute('d'), zoom = await page.evaluate(() => visualViewport.scale);
  const cdp = await context.newCDPSession(page);
  await pinchWithTwoContacts(page, cdp, at, secondY);
  await expect.poll(() => page.evaluate(() => visualViewport.scale)).toBeGreaterThan(zoom);
  await expect(land).toHaveAttribute('d', initial);
  expect(errors).toEqual([]); await context.close();
});
