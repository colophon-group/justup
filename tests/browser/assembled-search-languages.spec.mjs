// Retained browser/Worker -> real language catalogue, HTTP ownership/revision boundary and SQLite filtering.
import { expect, test } from '@playwright/test';
import { startVisitorRuntime } from '../assembled/visitor-runtime.mjs';

async function json(read, path) {
  const response = await read(path);
  if (response.status !== 200) throw new Error('Reading-state request failed.');
  return response.json;
}

function reply(page, method, path) {
  const origin = new URL(page.url()).origin;
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === path && response.request().method() === method;
  }, { timeout: 15_000 });
}

function resultsPath(search) {
  return `/api/v1/searches/${encodeURIComponent(search.id)}/results?revision=${search.revision}&limit=12`;
}

async function positionRow(page, jobId) {
  const id = await page.evaluate(value => CSS.escape(value), jobId);
  return page.locator(`[data-job=${id}]`);
}

async function viewSource(page, read, job) {
  const target = new URL(job.sourceUrl);
  if (target.protocol !== 'https:' || target.origin === new URL(page.url()).origin) {
    throw new Error('Choose an external HTTPS employer posting for the viewed check.');
  }
  const context = page.context();
  const matchesSource = url => url.href === target.href;
  // Keep the actual outbound link and app write, with no request to the employer.
  const stopAtSource = route => route.fulfill({ body: '', contentType: 'text/html' });
  const row = await positionRow(page, job.id);
  const posting = row.locator('a.posting-link');
  expect(await posting.evaluate((link, url) => link.href === url && link.target === '_blank', target.href)).toBe(true);
  let popup;
  await context.route(matchesSource, stopAtSource);
  try {
    const [opened, response] = await Promise.all([
      page.waitForEvent('popup', { timeout: 10_000 }),
      reply(page, 'POST', '/api/v1/viewed'),
      posting.click(),
    ]);
    popup = opened;
    await popup.waitForURL(matchesSource, { timeout: 10_000 });
    expect(response.status() === 200 && response.request().postDataJSON()?.jobId === job.id
      && (await response.json()).viewed === true).toBe(true);
  } finally {
    await popup?.close();
    await context.unroute(matchesSource, stopAtSource);
  }
  await page.bringToFront();
  await expect(row).toHaveClass(/\bviewed\b/);
  const records = (await json(read, '/api/v1/workspace')).viewed;
  const viewed = records?.find(record => record.jobId === job.id);
  if (!viewed || !Number.isFinite(Date.parse(viewed.firstViewedAt))) {
    throw new Error('The accepted employer link did not create a viewed observation.');
  }
  return viewed;
}

async function exerciseReadingState(page, read, accepted, sourceUrl) {
  const original = await json(read, resultsPath(accepted));
  const job = original.items?.find(item => item.sourceUrl === sourceUrl);
  const catalogue = await json(read, '/api/v1/search-options');
  const rendered = new Set(await page.locator('[data-job]').evaluateAll(rows => rows.map(row => row.dataset.job)));
  const alternatives = original.items?.filter(item => item.id !== job?.id && rendered.has(item.id)
    && Array.isArray(item.postingLanguages)) ?? [];
  const language = catalogue.postingLanguages?.find(value => job?.postingLanguages?.includes(value.id)
    && alternatives.some(item => !item.postingLanguages.includes(value.id)))?.id;
  const excluded = alternatives.find(item => !item.postingLanguages.includes(language));
  if (!language || !excluded) {
    throw new Error('Choose a reviewed posting with a selectable language and a rendered contrasting result from the first page.');
  }

  await page.locator('#posting-languages').click();
  await page.locator(`#posting-language-dialog input[value=${JSON.stringify(language)}]`).check();
  const [response] = await Promise.all([
    reply(page, 'PATCH', `/api/v1/searches/${encodeURIComponent(accepted.id)}/options`),
    page.locator('#posting-language-done').click(),
  ]);
  expect(response.status()).toBe(200);
  const revised = (await response.json()).search;
  expect(revised?.id === accepted.id && revised.revision === accepted.revision + 1
    && revised.query === accepted.query && revised.status === 'ready'
    && revised.options?.followedOnly === accepted.options?.followedOnly
    && revised.options?.postingLanguages?.length === 1 && revised.options.postingLanguages[0] === language).toBe(true);
  await expect(page.locator('#posting-language-dialog')).toBeHidden();
  const filtered = await json(read, resultsPath(revised));
  expect(filtered.revision === revised.revision && filtered.items?.some(item => item.id === job.id)
    && filtered.items.every(item => item.id !== excluded.id && item.postingLanguages?.includes(language))).toBe(true);
  await expect(await positionRow(page, excluded.id)).toHaveCount(0);
  return { search: revised, language, viewed: await viewSource(page, read, job) };
}

async function saveInterfaceLanguage(page, read, accountId) {
  const before = await json(read, '/api/v1/preferences');
  expect(before.accountId === accountId && before.interfaceLocale === null).toBe(true);
  await page.locator('#account-open').click();
  const [response] = await Promise.all([
    reply(page, 'PATCH', '/api/v1/preferences'),
    page.locator('#interface-language').selectOption('fr'),
  ]);
  expect(response.status()).toBe(200);
  const after = await response.json();
  expect(after.accountId === accountId && after.revision === before.revision + 1
    && after.interfaceLocale === 'fr' && after.resolvedInterfaceLocale === 'fr').toBe(true);
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
  await page.keyboard.press('Escape');
}

async function verifyReadingState(page, read, { accountId, companyId, search, reading }) {
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
  const [preferences, follows, workspace, searches] = await Promise.all([
    json(read, '/api/v1/preferences'), json(read, '/api/v1/follows'),
    json(read, '/api/v1/workspace'), json(read, '/api/v1/searches'),
  ]);
  expect(preferences.accountId === accountId && preferences.interfaceLocale === 'fr'
    && preferences.resolvedInterfaceLocale === 'fr').toBe(true);
  expect(follows.accountId === accountId && follows.items?.some(item => item.companyId === companyId)).toBe(true);
  const observed = workspace.viewed?.find(record => record.jobId === reading.viewed.jobId);
  expect(observed?.firstViewedAt === reading.viewed.firstViewedAt).toBe(true);
  const saved = searches.items?.find(item => item.id === search.id);
  expect(saved?.revision === search.revision && saved.query === search.query && saved.options?.postingLanguages?.length === 1
    && saved.options.postingLanguages[0] === reading.language).toBe(true);
}

test.use({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 1100 } });
let runtime;
test.beforeEach(async () => { runtime = await startVisitorRuntime({ knownCompanyRequests: true }); });
test.afterEach(async () => { await runtime?.close(); });
function multilingual() {
  const at = Date.now(), jobs = ['en', 'fr', 'de-CH', null].map((locale, index) => ({
    id: `language-${locale ?? 'unknown'}`, companyId: 'assembled', companyName: 'Assembled Company', companySlug: 'assembled', title: `Engineer ${locale ?? 'unknown'}`,
    sourceUrl: `https://example.org/careers/${index}`, active: true, reserved: false, hasContent: true,
    firstObserved: new Date(at - 3 * 86400000 - index * 3600000).toISOString(), lastObserved: new Date(at).toISOString(), locales: locale ? [locale] : [], locations: [], employmentTypes: [], seniority: null, salary: null, bodyText: null,
    evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(at).toISOString(), bodyFetchedAt: null, bodyUrl: null, bodySha256: null, textSha256: null, bodyBytes: 0, normalizationVersion: 1, truncated: false },
  }));
  runtime.app.store.importSnapshot({ schemaVersion: 1, snapshotAt: new Date(at).toISOString(), verifiedAt: new Date(at).toISOString(), observations: [{ id: "assembled-engineer", active: false, observedAt: new Date(at).toISOString() }], jobs });
}
async function choose(page, ids) {
  await expect(page.locator('#posting-languages')).toBeEnabled(); await page.locator('#posting-languages').click();
  await page.getByRole('button', { name: 'Any language', exact: true }).click();
  for (const id of ids) await page.locator(`#posting-language-choices input[value="${id}"]`).check();
  await page.locator('#posting-language-done').click();
}
async function revealAll(page, count) {
  for (let attempt = 0; attempt < 8 && await page.locator('[data-job]').count() < count; attempt++) {
    await page.locator('#feed-tail').scrollIntoViewIfNeeded();
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(480);
  }
  await expect(page.locator('[data-job]')).toHaveCount(count);
}
async function login(page) {
  await page.locator('#header-sign-in').click(); await page.locator('#auth-username').fill('assembled-reader');
  await page.locator('#auth-password').fill('Synthetic-local-account-password'); await page.locator('#auth-submit').click();
  await expect(page.locator('#header-sign-in')).toBeHidden();
}
test('real visitor catalogue allocates no owner; creation, filtering, handoff and account revision save retain exact draft', async ({ page }) => {
  multilingual(); await page.goto(runtime.origin); await expect(page.locator('#posting-languages')).toBeEnabled();
  expect(runtime.count('justup_visitors')).toBe(0);
  await choose(page, ['fr', 'de-CH']);
  expect(runtime.count('justup_visitors')).toBe(0); expect(runtime.modelCalls()).toBe(0);
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('[data-job]')).toHaveCount(2);
  await expect(page.locator('[data-job="language-fr"]')).toBeVisible(); await expect(page.locator('[data-job="language-de-CH"]')).toBeVisible();
  await expect(page.locator('[data-job="language-unknown"]')).toHaveCount(0);
  const created = runtime.calls.find(call => call.method === 'POST' && call.path === '/api/v1/visitor/searches');
  expect(created.body.options).toEqual({ followedOnly: false, postingLanguages: ['de-CH', 'fr'] });
  const text = '  My unsent text\nremains exact  '; await page.locator('#query').fill(text); await page.locator('#query').blur();
  await login(page); await expect(page.locator('#query')).toHaveValue(text);
  await choose(page, ['fr']); await expect(page.locator('#posting-language-dialog')).not.toBeVisible();
  await expect(page.locator('[data-job]')).toHaveCount(1); await expect(page.locator('[data-job="language-fr"]')).toBeVisible();
  await expect(page.locator('#query')).toHaveValue(text);
  expect(runtime.calls.some(call => call.method === 'PATCH' && /^\/api\/v1\/searches\/[^/]+\/options$/.test(call.path) && call.body.expectedRevision === 1)).toBe(true);
  await page.reload(); await expect(page.locator('#query')).toHaveValue(text);
  await choose(page, []); await expect(page.locator('#posting-language-dialog')).not.toBeVisible();
  await revealAll(page, 4);
  await expect(page.locator('[data-job="language-unknown"]')).toBeVisible();
  expect(runtime.modelCalls()).toBe(1);
  expect(runtime.calls.filter(call => call.method === 'POST' && /\/searches$/.test(call.path))).toHaveLength(1);
});
test('lost real option acknowledgement reads committed canonical revision without interpreting again', async ({ page }) => {
  multilingual(); await page.goto(runtime.origin); await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await revealAll(page, 4);
  await expect(page.locator('[data-job="language-unknown"]')).toBeVisible();
  const id = runtime.db.prepare('SELECT id FROM justup_searches').get().id;
  runtime.loseNext('PATCH', `/visitor/searches/${id}/options`);
  await page.locator('#query').fill('Newer unsent text  '); await choose(page, ['fr']);
  await expect(page.locator('#posting-language-dialog')).toContainText('could not be confirmed');
  await expect(page.locator('#query')).toHaveValue('Newer unsent text  ');
  await page.keyboard.press('Escape'); await expect(page.locator('[data-job]')).toHaveCount(1);
  await page.locator('#posting-languages').click(); await expect(page.locator('#posting-language-choices input[value="fr"]')).toBeChecked();
  await page.keyboard.press('Escape'); expect(runtime.modelCalls()).toBe(1);
  const patches = runtime.calls.filter(call => call.method === 'PATCH' && call.path.endsWith('/options'));
  expect(patches).toHaveLength(1); expect(runtime.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(id).revision).toBe(2);
});

test('the reading-state check verifies real persisted choices after fresh sign-in', async ({ page }) => {
  multilingual();
  runtime.app.feed.ensureCompanySetup('assembled'); runtime.grantPlus(); // Still being set up, so a Plus reader can request its priority.
  await page.goto(runtime.origin);
  await login(page);
  const read = async path => {
    const response = await page.request.get(runtime.origin + path);
    return { status: response.status(), json: await response.json() };
  };
  const accountId = (await read('/api/v1/session')).json.user.id;
  await page.locator('#query').fill('Engineer');
  await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('[data-job="language-fr"]')).toBeVisible();
  const [search] = (await read('/api/v1/searches')).json.items;
  const reading = await exerciseReadingState(page, read, search, 'https://example.org/careers/1');
  await page.goto(runtime.origin + '/#request');
  await page.locator('#request-query').fill('Assembled Company');
  await page.locator('#request-form button[type=submit]').click();
  await page.locator('#accept-company').click();
  await expect(page.locator('#request-content a[href="/companies/assembled"]')).toBeVisible();
  await page.goto(runtime.origin);
  await saveInterfaceLanguage(page, read, accountId);
  await page.locator('#account-open').click();
  await page.locator('#logout').click();
  await expect(page.locator('#header-sign-in')).toBeVisible();
  for (const path of ['/api/v1/preferences', '/api/v1/follows', '/api/v1/workspace']) {
    expect((await read(path)).status).toBe(401);
  }
  await login(page);
  await page.goto(runtime.origin);
  await verifyReadingState(page, read, { accountId, companyId: 'assembled', search: reading.search, reading });
  expect(runtime.modelCalls()).toBe(1);
});
