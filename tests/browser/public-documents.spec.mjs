import { test, expect } from '@playwright/test';
import { stripeReturnUrl } from '../../server/stripe-billing-protocol.mjs';
import { companyReportSample } from './company-report-fixture.mjs';
import { mockApi, company, search, completed, job, session } from './api-fixture.mjs';
const origin = `http://127.0.0.1:${process.env.JUSTUP_PUBLIC_TEST_PORT || 4207}`;
test.use({ baseURL: origin, timezoneId: 'Pacific/Kiritimati' });
test('public company reports and catalogue work without JavaScript', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false }); const page = await context.newPage();
  const response = await page.goto(`${origin}/companies`); expect(response.status()).toBe(200);
  const favicon = page.locator('link[rel="icon"]');
  await expect(favicon).toHaveAttribute('href', /^\/assets\/justup-icon-[\w-]+\.svg$/);
  const faviconPath = await favicon.getAttribute('href');
  const iconResponse = await context.request.get(new URL(faviconPath, origin).href);
  expect(iconResponse.ok()).toBe(true);
  expect(iconResponse.headers()['content-type']).toBe('image/svg+xml');
  await expect(page.locator('#company-list [data-company]')).toHaveCount(20);
  await expect(page.locator('#company-count')).toHaveText('30 companies');
  await page.getByRole('link', { name: 'More companies' }).click();
  await expect(page.locator('#company-list [data-company]')).toHaveCount(10);
  await expect(page.locator('#company-count')).toHaveText('30 companies');
  await page.goBack();
  await page.getByRole('link', { name: 'Test Library', exact: true }).click();
  await expect(page).toHaveURL(/\/companies\/library$/); await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  await expect(favicon).toHaveAttribute('href', faviconPath);
  await expect(page.locator('#company-page a[href="https://careers.example.com/library"]')).toHaveCount(1);
  await expect(page.locator('#company-page a[href="https://employer.test/careers"]')).toHaveCount(0);
  await page.goto(`${origin}/companies/missing`); await expect(page.getByRole('heading', { name: 'Page not found.' })).toBeVisible();
  await context.close();
});
test('a company page that the server may not read is loaded by the browser with its own cookies', async ({ page }) => {
  const known = { ...company, id: 'refused', name: 'Test Refused' };
  await mockApi(page, { 'GET /companies/refused': known, 'GET /companies/refused/report': companyReportSample('refused') });
  const response = await page.goto('/companies/refused');
  expect(response.status()).toBe(429); expect(response.headers()['retry-after']).toBe('40');
  await expect(page.getByRole('heading', { name: 'Test Refused', exact: true })).toBeVisible();
  await expect(page.getByText('Coverage temporarily unavailable')).toHaveCount(0);
});
test('the return from Stripe keeps its marker in every language, and no other query survives', async ({ request }) => {
  for (const locale of ['en', 'de', 'fr', 'it', 'es']) {
    const target = new URL(stripeReturnUrl('https://public.justup.test', locale));
    const response = await request.get(origin + target.pathname + target.search, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(await response.text()).toContain(`<link rel="canonical" href="https://public.justup.test${target.pathname}">`);
    for (const query of ['?billing=other', '?billing=return&source=mail']) {
      const other = await request.get(origin + target.pathname + query, { maxRedirects: 0 });
      expect(other.status()).toBe(308); expect(other.headers().location).toBe(origin + target.pathname);
    }
  }
  expect((await request.get(`${origin}/companies?billing=return`, { maxRedirects: 0 })).status()).toBe(308);
});
test('built public HTML hydrates without errors and buffers unseen catalogue rows until scrolling', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-01T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-01T12:00:01Z'));
  await page.setViewportSize({ width: 1280, height: 900 });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/companies');
  await expect(page.locator('#live-label')).toHaveText('LIVE EDITION');
  const rows = page.locator('#company-list [data-company]');
  await expect(rows).not.toHaveCount(30);
  const initial = await rows.count(); expect(initial).toBeLessThan(30);
  await page.locator('#company-query').focus(); await page.clock.runFor(1100); expect(await rows.count()).toBe(initial); await expect(page.locator('#company-query')).toBeFocused();
  await page.locator('#company-tail').scrollIntoViewIfNeeded();
  // Start the interval from a delivered scroll event, not Playwright's return
  // from scrolling before the browser has dispatched that event.
  await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
  const before = await rows.count();
  await page.clock.runFor(449); expect(await rows.count()).toBe(before);
  await page.clock.runFor(1); await expect(rows).toHaveCount(before + 1);
  expect(errors).toEqual([]);
});
test('client company navigation preserves search draft and browser history', async ({ page }) => {
  await mockApi(page, { 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed([job(1)]) });
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1);
  await page.locator('#query').fill('Unsent detailed request');
  await page.locator('.job-company').click(); await expect(page).toHaveURL(/\/companies\/library$/);
  await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', `${origin}/companies/library`);
  await page.getByRole('link', { name: '← Back to search' }).click(); await expect(page.locator('#query')).toHaveValue('Unsent detailed request');
  await page.goBack(); await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  await page.goBack(); await expect(page.locator('#query')).toHaveValue('Unsent detailed request');
});
test('catalogue continuation keeps buffered rows and reports stale cursors without a false end', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  let pages = 0;
  await page.route('**/api/v1/companies?**', route => {
    pages++;
    return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'stale_cursor', message: 'The catalogue changed. Reload to continue.' } }) });
  });
  await page.goto('/companies');
  const rows = page.locator('#company-list [data-company]');
  for (let index = 0; index < 25 && pages === 0; index++) { await page.locator('#company-tail').scrollIntoViewIfNeeded(); await page.waitForTimeout(460); }
  await expect(page.locator('#company-scroll-status')).toContainText('The catalogue changed');
  await expect(page.getByRole('button', { name: 'Reload directory' })).toBeVisible();
  await expect(page.locator('#company-tail').getByRole('link')).toHaveCount(0);
  await expect(rows).toHaveCount(20); expect(pages).toBe(1);
  await page.waitForTimeout(600); expect(pages).toBe(1);
  await expect(page.locator('#company-scroll-status')).not.toContainText('All companies in our catalogue.');
});

test('a company that comes again after a rename keeps its first row and paging goes on', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/companies');
  const rows = page.locator('#company-list [data-company]');
  const held = await rows.first().getAttribute('data-company');
  const name = await rows.first().locator('.company-name').textContent();
  await page.route('**/api/v1/companies?**', async route => {
    const body = await (await route.fetch()).json(), [renamed, ...others] = body.items;
    return route.fulfill({ json: { ...body, items: [{ ...renamed, id: held, name: 'Renamed company' }, ...others] } });
  });
  await expect(async () => {
    await page.locator('#company-tail').scrollIntoViewIfNeeded();
    await expect(rows).toHaveCount(29, { timeout: 500 });
  }).toPass();
  await expect(page.locator(`[data-company="${held}"]`)).toHaveCount(1);
  await expect(rows.first().locator('.company-name')).toHaveText(name);
  await expect(page.getByRole('button', { name: 'Reload directory' })).toHaveCount(0);
});

test('company report dates hydrate consistently across browser time zones', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/companies/library');
  await expect(page.locator('time[datetime="2026-10-31T23:30:00Z"]')).toHaveText('31 Oct 2026');
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeEnabled();
  expect(errors).toEqual([]);
});

test('sample reports name role families in the interface language and stay readable in five locales on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  for (const [locale, software, data] of [['en', 'Software Engineering', 'Data & AI'], ['de', 'Softwareentwicklung', 'Daten & KI'],
    ['fr', 'Génie logiciel', 'Données et IA'], ['it', 'Ingegneria del software', 'Dati e IA'], ['es', 'Ingeniería de software', 'Datos e IA']]) {
    const response = await page.goto(`${locale === 'en' ? '' : '/' + locale}/companies/library`);
    const source = await response.text();
    const readHead = html => {
      const doc = html ? new DOMParser().parseFromString(html, 'text/html') : document;
      return { title: doc.title, description: doc.querySelector('meta[name=description]').content,
        canonical: new URL(doc.querySelector('link[rel=canonical]').href).pathname,
        alternates: [...doc.querySelectorAll('link[rel=alternate][hreflang]')].map(link => [link.hreflang, new URL(link.href).pathname]) };
    };
    const httpMetadata = await page.evaluate(readHead, source);
    await expect.poll(() => page.evaluate(readHead)).toEqual(httpMetadata);
    await expect(page.locator('.report-role-row').first()).toContainText(software);
    await expect(page.locator('.report-role-row').last()).toContainText(data);
    await expect(page.locator('.report-metric').nth(0)).toContainText('5 / 6');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
});
test('client company refetch cannot restore unsafe metadata or unsupported legacy career links', async ({ page }) => {
  const privateRequests = [];
  await page.route(/https?:\/\/(?:127\.0\.0\.1:5432|192\.168\.0\.1|internal\.lan)/, route => { privateRequests.push(route.request().url()); return route.abort(); });
  await mockApi(page, { 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed([job(1)]),
    'GET /companies/library': { id: 'library', name: 'Test Library', logoUrl: 'https://192.168.0.1/logo.svg', websiteUrl: 'http://127.0.0.1:5432/internal',
      sources: [{ url: 'http://127.0.0.1:5432/internal' }, { url: 'https://boards.greenhouse.io/public/jobs?location=remote' }] } });
  await page.setViewportSize({ width: 1280, height: 1100 }); await page.goto('/');
  await page.locator('.job-company').click(); await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  await expect(page.locator('#company-page a[href*="127.0.0.1:5432"], #company-page a[href*="boards.greenhouse.io"], #company-page img[src*="192.168.0.1"]')).toHaveCount(0);
  await expect(page.locator('#company-page')).not.toContainText('Verified career-page links are unavailable.');
  expect(privateRequests).toEqual([]);
});
test('a direct request fragment reconciles after public HTML hydration', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/#request');
  await expect(page.locator('#request-page')).toBeVisible();
  await expect(page.locator('#jobs-page')).toBeHidden();
  expect(errors).toEqual([]);
});
test('changing interface language preserves accepted catalogue criteria and cursor while keeping an unsent edit', async ({ page }) => {
  await page.goto('/companies?q=Public&cursor=public-next');
  await page.locator('#company-query').fill('Unsent company search');
  await page.locator('#account-open').click();
  await page.locator('#interface-language').selectOption('de');
  await expect.poll(() => new URL(page.url()).pathname).toBe('/de/companies');
  expect(new URL(page.url()).searchParams.get('q')).toBe('Public');
  expect(new URL(page.url()).searchParams.get('cursor')).toBe('public-next');
  await expect(page.locator('#company-query')).toHaveValue('Unsent company search');
  await page.reload(); await expect(page.locator('#company-query')).toHaveValue('Public');
});

for (const width of [1280, 375]) test(`public navigation resets metadata and moves keyboard focus through history and reload at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const response = await page.goto('/companies');
  expect(response.status()).toBe(200); expect(response.headers()['x-robots-tag']).toBeUndefined();
  const catalogueDescription = await page.locator('meta[name=description]').getAttribute('content');
  const company = page.getByRole('link', { name: 'Test Library', exact: true });
  await company.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  await expect(page.locator('#main')).toBeFocused();
  await expect(page.locator('meta[name=description]')).toHaveAttribute('content', /Test Library: A test-only public library/);
  await expect(page.locator('link[rel=alternate][hreflang=de]')).toHaveAttribute('href', `${origin}/de/companies/library`);
  const companyDescription = await page.locator('meta[name=description]').getAttribute('content');
  await page.reload();
  await expect(page.locator('meta[name=description]')).toHaveAttribute('content', companyDescription);
  const catalogueLink = page.getByRole('link', { name: 'Companies', exact: true });
  await catalogueLink.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#companies-page')).toBeVisible(); await expect(page.locator('#main')).toBeFocused();
  await expect(page.locator('meta[name=description]')).toHaveAttribute('content', catalogueDescription);
  await expect(page.locator('link[rel=alternate][hreflang=de]')).toHaveAttribute('href', `${origin}/de/companies`);
  await page.goBack(); await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  await page.goForward(); await expect(page.locator('meta[name=description]')).toHaveAttribute('content', catalogueDescription);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('private fragments, catalogue queries and account dialogs keep noindex through client history', async ({ page }) => {
  await mockApi(page, { 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed([job(1)]) });
  await page.goto('/companies/library');
  await expect(page.locator('meta[name=robots]')).toHaveCount(0);
  await page.getByRole('link', { name: '← Back to search' }).click();
  await expect(page.locator('#query')).toBeVisible();
  await page.locator('#query').fill('PRIVATE_QUERY_CANARY');
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  await expect(page.locator('head')).not.toContainText('PRIVATE_QUERY_CANARY');
  expect(await page.locator('head').innerHTML()).not.toContain('PRIVATE_QUERY_CANARY');
  await page.goBack(); await expect(page.locator('meta[name=robots]')).toHaveCount(0);
  await page.locator('#account-open').click(); await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  await page.keyboard.press('Escape'); await expect(page.locator('meta[name=robots]')).toHaveCount(0);
  await page.getByRole('link', { name: 'Companies', exact: true }).click();
  await page.locator('#company-query').fill('Public'); await page.locator('#company-search button[type=submit]').click();
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', `${origin}/companies`);
  await page.getByRole('link', { name: 'Request a company +' }).click();
  await expect(page.locator('#request-page')).toBeVisible(); await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  await page.goBack(); await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  await page.goForward(); await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
});

test('a requester opens a company being added, also after a reload; signed out it does not exist', async ({ page }) => {
  let user = { id: 'reader', email: 'tester@example.test' };
  const missing = { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  await mockApi(page, { 'GET /session': () => session({ user }),
    'GET /companies/missing': () => user ? { id: 'missing', name: 'Quillmoss', coverage: { state: 'being_added' } } : missing, 'GET /companies/missing/report': missing });
  // The public HTML answers 404 for this address; only the signed-in read knows the company.
  for (const open of [() => page.goto('/companies/missing'), () => page.reload()]) {
    expect((await open()).status()).toBe(404);
    await expect(page.getByRole('heading', { name: 'Quillmoss', exact: true })).toBeVisible();
    await expect(page.locator('.report-facts')).toHaveText('Being added');
    await expect(page.getByRole('region', { name: 'No report yet.' })).toContainText('For now, only people who requested this company can see it. Its hiring history starts');
    await expect(page.locator('#positions')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  }
  user = null; await page.reload();
  await expect(page.getByRole('heading', { name: 'Page not found.' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('Quillmoss');
});

for (const status of [404, 503]) test(`a client company ${status} clears prior public metadata and survives direct reload`, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await mockApi(page, { 'GET /companies/library': { status, body: { error: { code: status === 404 ? 'not_found' : 'unavailable', message: 'Company evidence missing.' } } },
    'GET /companies/missing': { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } } });
  await page.goto('/companies');
  await page.getByRole('link', { name: 'Test Library', exact: true }).click();
  await expect(page.getByRole('heading', { name: status === 404 ? 'Page not found.' : 'Report unavailable.' })).toBeVisible();
  await expect(page).toHaveTitle(status === 404 ? 'Page not found — Justup' : 'Coverage temporarily unavailable — Justup');
  // An outage is no reason to leave a search index; a page that does not exist is.
  if (status === 404) await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  else await expect(page.locator('meta[name=robots]')).toHaveCount(0);
  await expect(page.locator('meta[name=description]')).not.toHaveAttribute('content', /Test Library/);
  await expect(page.locator('link[rel=alternate]')).toHaveCount(0);
  // The HTTP fixture still has this company: reload must recover real public facts,
  // rather than treating a previous client failure as authoritative server state.
  const response = await page.reload(); expect(response.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Test Library', exact: true })).toBeVisible();
  await expect(page.locator('meta[name=robots]')).toHaveCount(0);
  const missing = await page.goto('/companies/missing'); expect(missing.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Page not found.' })).toBeVisible();
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
});

test('a pending company navigation clears previous company facts before the source responds', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/api/v1/companies/company-1', async route => {
    await held;
    await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'not_found', message: 'Not found.' } }) });
  });
  await page.goto('/companies/library');
  await page.getByRole('link', { name: 'Companies', exact: true }).click();
  // Rows are revealed only while the list tail is in view.
  const target = page.getByRole('link', { name: 'Public company 1', exact: true });
  await expect.poll(async () => { await page.locator('#company-tail').scrollIntoViewIfNeeded(); return target.count(); }).toBe(1);
  await target.click();
  await expect(page).toHaveTitle('Opening the company report… — Justup');
  await expect(page.locator('meta[name=description]')).not.toHaveAttribute('content', /Test Library/);
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  await expect(page.locator('link[rel=alternate]')).toHaveCount(0);
  release();
  await expect(page.getByRole('heading', { name: 'Page not found.' })).toBeVisible();
});

for (const allocated of [false, true]) test(`anonymous landing after session bootstrap is ${allocated ? 'private for an allocated visitor' : 'public before any private work'}`, async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ user: null, visitor: allocated ? { id: 'visitor-1', expiresAt: '2099-01-01T00:00:00Z' } : null }) });
  await page.goto('/');
  await expect(page.locator('#live-label')).toHaveText('LIVE EDITION');
  if (allocated) await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  else await expect(page.locator('meta[name=robots]')).toHaveCount(0);
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', `${origin}/`);
  await expect(page.locator('meta[name=description]')).toHaveAttribute('content', /Find fresh jobs first observed/);
});

test('a mismatched company identity cannot publish wrong facts under the requested canonical URL', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await mockApi(page, { 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed([job(1)]),
    'GET /companies/library': { id: 'different-company', name: 'WRONG_COMPANY_CANARY', description: 'Wrong company facts.' } });
  await page.goto('/fr/'); await page.locator('.job-company').click();
  await expect(page.getByRole('heading', { name: 'Rapport indisponible.' })).toBeVisible();
  await expect(page).toHaveTitle('Couverture temporairement indisponible — Justup');
  await expect(page.locator('meta[name=robots]')).toHaveCount(0);
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', `${origin}/fr/companies/library`);
  await expect(page.locator('#company-page [role=status]')).toHaveText('Le catalogue des entreprises n’a pas pu être vérifié. Réessayez dans un instant.');
  expect(await page.content()).not.toContain('WRONG_COMPANY_CANARY');
  expect(await page.locator('head').innerHTML()).not.toContain('Wrong company facts.');
});

test('the edition date hydrates from the server render and then shows the reader\'s own day', async ({ page }) => {
  const problems = []; page.on('pageerror', error => problems.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && /hydrat/i.test(message.text())) problems.push(message.text()); });
  await mockApi(page, { 'GET /session': session({ user: null }) });
  // Fix the server's render time and the browser's: Sunday in UTC is already Monday in this file's time zone, UTC+14.
  await page.clock.setFixedTime(new Date('2026-12-06T12:00:00.000Z'));
  let rendered;
  await page.route(origin + '/', async route => {
    const response = await route.fetch(), html = await response.text();
    rendered = html.match(/&quot;renderedAt&quot;:&quot;([^&]+)&quot;/)[1];
    const serverDate = /(<time id="edition-date")[^>]*>[^<]*</;
    expect(html).toMatch(serverDate);
    await route.fulfill({ response, body: html.replaceAll(rendered, '2026-12-06T12:00:00.000Z').replace(serverDate, '$1 datetime="2026-12-06">SUNDAY, 6 DECEMBER 2026<') });
  });
  await page.goto('/');
  await expect(page.locator('#edition-date')).toHaveText('MONDAY, 7 DECEMBER 2026');
  await expect(page.locator('#edition-date')).toHaveAttribute('datetime', '2026-12-07');
  expect(problems).toEqual([]);
});
