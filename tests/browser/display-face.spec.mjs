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
    await context.close();
  });
}

for (const path of ['/privacy.fr.html', '/usage.de.html']) test(`policy notice ${path} loads the display face under its own content policy and keeps whole words at 375px`, async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(path);
  await page.evaluate(() => document.fonts.load('900 54px Anton'));
  for (const selector of ['h1', '.policy-brand']) expect(await renderedFamilies(page, selector)).toEqual(['Anton']);
  expect(await brokenWords(page, 'h1')).toEqual([]);
});
