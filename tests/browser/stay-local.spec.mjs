// Shows that neither the browser nor the processes of a browser run can reach another machine, and that a test which tries
// is found. Fails when the configuration does not load the block.
import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { provesTheBlock } from '../../scripts/stay-local-proof.mjs';

const nameOf = ({ titlePath }) => titlePath.join(' > ');

test('the test process and its children cannot reach another machine', async ({}, info) => {
  await provesTheBlock(nameOf(info));
});

test('no page can reach another machine, by name or address, in any context', async ({ browser, page }, info) => {
  const { attemptsDuring } = await import('../../scripts/stay-local.mjs');
  const found = await attemptsDuring(async () => {
    const own = await browser.newContext(), other = await own.newPage();
    for (const [tab, url] of [[page, 'http://outside.invalid/'], [page, 'http://192.0.2.1/'], [other, 'https://outside.invalid/']]) {
      await expect(tab.goto(url)).rejects.toThrow('net::ERR_NAME_NOT_RESOLVED');
    }
    await page.goto('/');
    expect(await page.evaluate(() => fetch('https://outside.invalid/data', { mode: 'no-cors' }).then(() => 'reached', () => 'refused'))).toBe('refused');
    await own.close();
  });
  expect(found).toEqual(['outside.invalid', '192.0.2.1', 'outside.invalid', 'outside.invalid'].map(host => ({ host, test: nameOf(info) })));

  await page.route('https://outside.invalid/**', route => route.fulfill({ body: 'made up' }));
  expect(await attemptsDuring(async () => {
    await page.goto('https://outside.invalid/');
    await expect(page.getByText('made up')).toBeVisible();
  })).toEqual([]);
});

test('the run fails at its end for every attempt', async ({}, { config }) => {
  const { attemptsDuring, record } = await import('../../scripts/stay-local.mjs'), { default: atTheEnd } = await import('./stay-local.mjs');
  expect(config.globalTeardown).toBe(fileURLToPath(new URL('./stay-local.mjs', import.meta.url)));
  await attemptsDuring(() => {
    expect(atTheEnd).not.toThrow();
    record('outside.invalid', 'some test');
    expect(atTheEnd).toThrow('outside.invalid (some test)');
  });
});
