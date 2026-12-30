// The self-hosted display face: headings render in Anton, not a machine font, and break only between words.
import { expect, test } from '@playwright/test';
import { mockApi, session } from './api-fixture.mjs';

// Families Chromium actually drew a heading's text with, including descendants such as the hero's second line.
async function renderedFamilies(page, selector) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId, selector: '*' });
  const families = new Set();
  for (const id of [nodeId, ...nodeIds]) for (const font of (await cdp.send('CSS.getPlatformFontsForNode', { nodeId: id })).fonts) families.add(`${font.familyName}${font.isCustomFont ? '' : ' (system)'}`);
  await cdp.detach();
  return [...families];
}

// Words whose glyphs sit on more than one line, i.e. broken or hyphenated inside the word.
const brokenWords = (page, selector) => page.locator(selector).evaluate(node => {
  const broken = [];
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text; (text = walker.nextNode());) for (const word of text.data.matchAll(/\S+/g)) {
    const range = document.createRange();
    range.setStart(text, word.index); range.setEnd(text, word.index + word[0].length);
    if (new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top))).size > 1) broken.push(word[0]);
  }
  return broken;
});

test('the display face is served from the application origin as woff2', async ({ request }) => {
  const font = await request.get('/fonts/anton-latin.woff2');
  expect(font.status()).toBe(200);
  expect(font.headers()['content-type']).toBe('font/woff2');
  expect((await font.body()).subarray(0, 4).toString('latin1')).toBe('wOF2');
  expect((await request.get('/fonts/OFL.txt')).status()).toBe(200);
});

for (const locale of ['en', 'de', 'fr', 'it', 'es']) for (const width of [375, 390]) {
  test(`${locale} front-page headings use Anton and keep whole words at ${width}px`, async ({ browser }) => {
    const context = await browser.newContext({ locale: `${locale}-CH`, viewport: { width, height: 812 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    await mockApi(page, { 'GET /session': session({ user: null }) });
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await page.evaluate(() => document.fonts.load('900 64px Anton'));
    for (const selector of ['#search-intro-title', '#landing-overview-title']) {
      await expect(page.locator(selector)).toBeVisible();
      expect(await renderedFamilies(page, selector)).toEqual(['Anton']);
      expect(await brokenWords(page, selector)).toEqual([]);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // The preload and the stylesheet share one request.
    expect(await page.evaluate(() => performance.getEntriesByName(new URL('/fonts/anton-latin.woff2', location.href).href).length)).toBe(1);
    await context.close();
  });
}

// The local faces display-face.css rescales to Anton, in stack order.
const rescaled = ['Anton Impact', 'Anton Arial Black', 'Anton Helvetica Neue Condensed Black', 'Anton Helvetica Neue Condensed Bold', 'Anton Arial Bold', 'Anton Roboto'];
// The page's own stack first, then each phone face on its own; a machine without the face paints the generic sans.
const stacks = [null, 'Anton Helvetica Neue Condensed Black', 'Anton Helvetica Neue Condensed Bold', 'Anton Arial Bold', 'Anton Roboto'];
for (const face of stacks) for (const locale of ['en', 'de', 'fr', 'it', 'es']) test(`${locale} hero keeps its lines when Anton replaces ${face ?? 'the first local fallback'} at 390px`, async ({ browser }) => {
  const context = await browser.newContext({ locale: `${locale}-CH`, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/fonts/anton-latin.woff2', async route => { await held; await route.continue(); });
  await mockApi(page, { 'GET /session': session({ user: null }) });
  // The held preload also holds the load event.
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (face) await page.addStyleTag({ content: `:root { --display: Anton, "${face}", sans-serif; }` });
  const hero = page.locator('#search-intro-title');
  await expect(hero).toBeVisible();
  // A rescaled face loads only if its local font exists on this machine.
  const present = await page.evaluate(async families => {
    const found = [];
    for (const font of document.fonts) {
      const family = font.family.replace(/"/g, '');
      if (families.includes(family)) await font.load().then(() => found.push(family), () => {});
    }
    return found;
  }, face ? [face] : rescaled);
  const fallback = await renderedFamilies(page, '#search-intro-title');
  expect(fallback).not.toContain('Anton');
  const before = await hero.evaluate(node => node.getBoundingClientRect().height);
  release();
  await page.evaluate(() => document.fonts.load('900 64px Anton'));
  await expect.poll(() => renderedFamilies(page, '#search-intro-title')).toEqual(['Anton']);
  const after = await hero.evaluate(node => node.getBoundingClientRect().height);
  // Without any of the local fonts the generic sans paints, which is not rescaled, so there is nothing to compare.
  const note = `${locale} ${face ?? 'page stack'}: ${present[0] ?? 'no rescaled face'}, drawn as ${fallback.join(', ')}: ${before}px, then Anton ${after}px`;
  test.info().annotations.push({ type: 'pre-font face', description: note });
  console.log(note);
  // CI has Liberation Sans Bold, so its page-stack run must compare rather than only record.
  if (process.env.CI && !face) expect(present.length).toBeGreaterThan(0);
  if (present.length) expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
  await context.close();
});

for (const path of ['en', 'de', 'fr', 'it', 'es'].flatMap(locale => ['privacy', 'usage'].map(kind => `/${kind}${locale === 'en' ? '' : `.${locale}`}.html`))) test(`policy notice ${path} loads the display face under its own content policy and keeps whole words at 375px`, async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(path);
  await page.evaluate(() => document.fonts.load('900 54px Anton'));
  expect(await renderedFamilies(page, 'h1')).toEqual(['Anton']);
  expect(await brokenWords(page, 'h1')).toEqual([]);
  await expect(page.locator('.policy-brand img')).toHaveJSProperty('complete', true);
  expect(await page.locator('.policy-brand img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
});
