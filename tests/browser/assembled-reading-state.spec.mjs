// Retained browser/Worker -> actual follow/viewed/options HTTP routes and isolated SQLite.
import { expect, test } from '@playwright/test';
import { CODE, enterSignInCode, openSignIn, PERSON_TOKEN, READER, requestSignInCode, signInWithCode } from './sign-in.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { companySetupCommand } from '../../scripts/company-requests/setup.mjs';
import { startVisitorRuntime } from '../assembled/visitor-runtime.mjs';
test.use({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 1100 } });
let runtime;
test.beforeEach(async () => { runtime = await startVisitorRuntime(); });
test.afterEach(async () => { await runtime?.close(); });
const SECOND_READER = 'second-reader@example.test';
async function login(page, email = READER) {
  await openSignIn(page); await signInWithCode(page, { email, code: runtime.codeFor });
  await expect(page.locator('#header-sign-in')).toBeHidden();
}
async function logout(page) {
  await page.locator('#account-open').click(); await page.getByRole('button', { name: 'Log out ↗', exact: true }).click();
  await expect(page.locator('#header-sign-in')).toBeVisible();
}
async function company(page) { await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Companies', exact: true }).click(); }
async function positions(page) { await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Positions', exact: true }).click(); }
// The crawler's ID of a listed company, which the catalogue already leads to `companyId`.
function linkedSource(companyId) {
  const id = randomUUID();
  runtime.db.prepare("INSERT INTO justup_company_aliases VALUES(?,?,'assembled.example.org',1)").run(id, companyId);
  return id;
}
function secondCompany() {
  const at = Date.now();
  // A sweep is complete: it carries the runtime's seeded listing again next to the new company.
  const seeded = JSON.parse(runtime.app.store.db.prepare("SELECT data_json FROM justup_jobs WHERE id='assembled-engineer'").get().data_json);
  runtime.app.store.importSnapshot({ schemaVersion: 1, snapshotAt: new Date(at).toISOString(), verifiedAt: new Date(at).toISOString(), observations: [], jobs: [{
    ...seeded, active: true, reserved: false, hasContent: true, lastObserved: new Date(at).toISOString(),
    evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(at).toISOString() } }, {
    id: 'other-engineer', companyId: 'other', companyName: 'Other Company', companySlug: 'other', title: 'Engineer elsewhere', sourceUrl: 'https://example.org/careers/other', active: true, reserved: false, hasContent: true,
    firstObserved: new Date(at - 4 * 86400000).toISOString(), lastObserved: new Date(at).toISOString(), locales: ['en'], locations: [], employmentTypes: [], seniority: null, salary: null,
    evidence: { source: 'jobseek_public', metadataFetchedAt: new Date(at).toISOString() },
  }] });
}
test('follows filter real saved results; unfollow refreshes revisions without changing raw draft; source viewing survives a new session', async ({ page, browser }) => {
  secondCompany(); await page.goto(runtime.origin); await login(page); await company(page);
  const row = page.locator('[data-company="assembled"]');
  await row.evaluate(row => { window.followRow = { row, height: row.getBoundingClientRect().height, button: row.querySelector('.follow-company') }; });
  await row.getByRole('button', { name: 'Follow Assembled Company', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Unfollow Assembled Company', exact: true })).toBeEnabled();
  await expect(row.locator('.follow-company')).toBeFocused();
  expect(await row.evaluate(row => ({ same: row === window.followRow.row, height: row.getBoundingClientRect().height === window.followRow.height, button: row.querySelector('.follow-company') === window.followRow.button }))).toEqual({ same: true, height: true, button: true });
  await positions(page); await page.locator('#followed-only').check();
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('[data-job]')).toHaveCount(1); await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible();
  const id = runtime.db.prepare('SELECT id FROM justup_searches').get().id;
  const canonical = await (await page.request.get(`${runtime.origin}/api/v1/searches/${id}/results?revision=1`)).json();
  expect(canonical.items.map(job => job.id)).toEqual(['assembled-engineer']);
  const raw = '  Unsent exact draft\nkeep this  '; await page.locator('#query').fill(raw); await page.locator('#query').blur();
  const posting = page.locator('[data-job="assembled-engineer"] .posting-link');
  await posting.evaluate(link => { window.readingHeld = { row: link.closest('[data-job]'), link, height: link.closest('[data-job]').getBoundingClientRect().height }; });
  // Real native target=_blank navigation opens a page while the same-origin POST records the outbound event.
  await posting.focus(); await expect(posting).toBeFocused();
  await page.context().route('https://example.org/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const popupPromise = page.waitForEvent('popup'); await posting.click(); const popup = await popupPromise; await popup.close();
  await page.bringToFront(); await expect(page.locator('[data-job="assembled-engineer"]')).toHaveClass(/viewed/); await expect(posting).toBeFocused();
  expect(await posting.evaluate(link => ({ same: link === window.readingHeld.link, row: link.closest('[data-job]') === window.readingHeld.row, height: link.closest('[data-job]').getBoundingClientRect().height === window.readingHeld.height }))).toEqual({ same: true, row: true, height: true });
  await expect.poll(() => runtime.calls.filter(call => call.method === 'POST' && call.path === '/api/v1/viewed' && call.status === 200).length).toBe(1);
  await page.locator('[data-job="assembled-engineer"] .job-company').click();
  await expect(page.getByRole('button', { name: 'Unfollow Assembled Company', exact: true }).last()).toBeEnabled();
  const viewedWrites = runtime.calls.filter(call => call.path.endsWith('/viewed')).length;
  await page.locator('#company-page').getByRole('button', { name: 'Unfollow Assembled Company', exact: true }).click();
  await expect(page.locator('#company-page').getByRole('button', { name: 'Follow Assembled Company', exact: true })).toBeEnabled();
  await positions(page); await expect(page.locator('[data-job]')).toHaveCount(0); await expect(page.locator('#query')).toHaveValue(raw);
  expect(runtime.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(id).revision).toBe(2);
  expect(runtime.calls.filter(call => call.path.endsWith('/viewed'))).toHaveLength(viewedWrites);
  expect(runtime.modelCalls()).toBe(1);
  await logout(page); await expect(page.locator('#followed-only')).toHaveCount(0);
  const device = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const other = await device.newPage(); await other.goto(runtime.origin); await login(other);
    await expect(other.locator('#query')).toHaveValue(raw); await expect(other.locator('#followed-only')).toBeChecked();
    await company(other); await expect(other.locator('[data-company="assembled"]').getByRole('button', { name: 'Follow Assembled Company', exact: true })).toBeEnabled();
    await other.locator('[data-company="assembled"]').getByRole('button', { name: 'Follow Assembled Company', exact: true }).click();
    await positions(other); await expect(other.locator('[data-job="assembled-engineer"]')).toHaveClass(/viewed/);
    await other.locator('#followed-only').click(); await expect(other.locator('#followed-only')).not.toBeChecked(); await expect(other.locator('[data-job]')).toHaveCount(2);
    expect(runtime.modelCalls()).toBe(1);
  } finally { await device.close(); }
});
test('signing out other devices ends the session in another browser and keeps every tab of this one', async ({ page, context, browser }) => {
  await page.goto(runtime.origin); await login(page);
  const tab = await context.newPage(); await tab.goto(runtime.origin); await expect(tab.locator('#account-open')).toContainText('FREE');
  const device = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const other = await device.newPage(); await other.goto(runtime.origin); await login(other);
    await page.bringToFront(); await page.locator('#account-open').click();
    const button = page.getByRole('button', { name: 'Sign out other devices', exact: true });
    await button.focus(); await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Other devices are signed out.' })).toBeVisible(); await expect(button).toBeFocused();
    // The other browser learns it from its next request: saving what is typed there.
    await other.locator('#query').fill('Typed on the other device');
    await expect(other.locator('#sign-in-reason')).toHaveText('Your session expired. Sign in again.'); await expect(other.locator('#query')).toHaveValue('');
    expect((await (await other.request.get(`${runtime.origin}/api/v1/session`)).json()).user).toBeNull();
    for (const kept of [page, tab]) { await kept.reload(); await expect(kept.locator('#account-open')).toContainText('FREE'); await expect(kept.locator('#header-sign-in')).toBeHidden(); }
    await expect(page.locator('#query')).toHaveValue('');
  } finally { await device.close(); }
});
test('lost follow and option acknowledgements reconcile committed state without retrying writes or interpretation', async ({ page }) => {
  await page.goto(runtime.origin); await login(page); await company(page);
  runtime.loseNext('PATCH', '/follows/assembled');
  await page.locator('[data-company="assembled"]').getByRole('button', { name: 'Follow Assembled Company', exact: true }).click();
  await expect(page.locator('#companies-page .follow-notice')).toContainText('could not be confirmed');
  await expect(page.locator('[data-company="assembled"] .follow-company')).toBeDisabled();
  await page.getByRole('button', { name: 'Reload follows', exact: true }).click();
  await expect(page.locator('[data-company="assembled"]').getByRole('button', { name: 'Unfollow Assembled Company', exact: true })).toBeEnabled();
  expect(runtime.calls.filter(call => call.method === 'PATCH' && call.path.endsWith('/follows/assembled'))).toHaveLength(1);
  await positions(page); await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('[data-job]')).toHaveCount(1);
  const id = runtime.db.prepare('SELECT id FROM justup_searches').get().id;
  runtime.loseNext('PATCH', `/searches/${id}/options`);
  await page.locator('#query').fill('Exact unsent text  '); await page.locator('#followed-only').click();
  await expect(page.locator('#search-status')).toContainText('could not be confirmed'); await expect(page.locator('#followed-only')).toBeChecked();
  await expect(page.locator('#query')).toHaveValue('Exact unsent text  ');
  expect(runtime.calls.filter(call => call.method === 'PATCH' && call.path.endsWith('/options'))).toHaveLength(1); expect(runtime.modelCalls()).toBe(1);
});
for(const order of [[0,1],[1,0]])test(`competing logout bootstraps in order ${order.join('-')} permit the next account and fence a held follow reply`, async ({ page, context }) => {
  runtime.app.auth.signIn({ email: SECOND_READER });
  await page.goto(runtime.origin); await login(page); await company(page);
  const other = await context.newPage(); await other.goto(runtime.origin); await expect(other.locator('#header-sign-in')).toBeHidden();
  const held = runtime.holdNext('PATCH', '/follows/assembled');
  const bootstraps=[];
  try {
    await page.locator('[data-company="assembled"]').getByRole('button', { name: 'Follow Assembled Company', exact: true }).click(); await held.arrived;
    // Arm both transport holds before logout. They buffer actual API/Worker
    // bytes and headers before Chromium can publish either response's cookies.
    bootstraps.push(runtime.holdNext('GET','/session'),runtime.holdNext('GET','/session'));
    const responses=[page,other].map(tab=>tab.waitForResponse(response=>response.url()===runtime.origin+'/api/v1/session'));
    const before=runtime.calls.filter(call=>call.path==='/api/v1/session').length;
    await other.locator('#account-open').click(); await other.getByRole('button',{name:'Log out ↗',exact:true}).click();
    await Promise.all(bootstraps.map(hold=>hold.arrived));
    await expect(page.locator('.follow-company')).toBeHidden();
    await expect(page.locator('#session-private-surfaces')).toHaveAttribute('aria-busy','true');
    await expect(other.locator('#header-sign-in')).toBeVisible();
    bootstraps[order[0]].release(); const first=await Promise.race(responses); await first.finished();
    bootstraps[order[1]].release(); const delivered=await Promise.all(responses); await Promise.all(delivered.map(response=>response.finished()));
    const metadata=await Promise.all(delivered.map(response=>response.json()));
    expect(metadata.every(body=>body.user===null&&body.visitor===null)).toBe(true);
    expect(metadata[0].csrfToken===metadata[1].csrfToken).toBe(true);
    // Both metadata reads are complete; no reload or additional canonical read.
    await expect(page.locator('#live-label')).toHaveText('LIVE EDITION'); await expect(other.locator('#live-label')).toHaveText('LIVE EDITION');
    expect(runtime.calls.filter(call=>call.path==='/api/v1/session').length-before).toBe(2);
    await openSignIn(other); await requestSignInCode(other, SECOND_READER);
    const code = await runtime.codeFor(SECOND_READER), wrong = code === CODE ? '87654321' : CODE;
    await enterSignInCode(other, wrong);
    await expect(other.locator('#auth-status')).toContainText('That code didn’t work'); await expect(other.locator('#sign-in-confirm')).toBeEnabled();
    expect(runtime.calls.filter(call=>call.path==='/api/v1/auth/session').map(call=>call.status)).toEqual([200,400]);
    expect(runtime.calls.filter(call=>call.path==='/api/v1/session').length-before).toBe(2);
    await enterSignInCode(other, code);
    await expect(other.locator('#header-sign-in')).toBeHidden(); await expect(page.locator('#header-sign-in')).toBeHidden();
    expect(runtime.calls.filter(call=>call.path==='/api/v1/auth/session').map(call=>call.status)).toEqual([200,400,200]);
    await expect(page.locator('[data-company="assembled"]').getByRole('button', { name: 'Follow Assembled Company', exact: true })).toBeEnabled();
    held.release();
    await expect(page.locator('[data-company="assembled"]').getByRole('button', { name: 'Follow Assembled Company', exact: true })).toBeEnabled();
    const follows = await (await page.request.get(runtime.origin + '/api/v1/follows')).json(); expect(follows.items).toEqual([]);
    expect(runtime.db.prepare('SELECT count(*) n FROM justup_company_follows WHERE followed=1').get().n).toBe(1);
    expect(runtime.modelCalls()).toBe(0);
  } finally { held.release(); for(const hold of bootstraps)hold.release(); await other.close(); }
});

for(const seeded of [false,true])for(const releasing of ['logout','next-login'])test(`a ${seeded?'live-visitor':'unseeded'} session reply canceled by account invalidation cannot publish cookies after ${releasing}`,async ({page,context})=>{
  runtime.app.auth.signIn({email:SECOND_READER});
  let held;
  const other=await context.newPage();
  try {
    if(seeded){
      await page.goto(runtime.origin);await expect(page.locator('#live-label')).toHaveText('LIVE EDITION');
      await page.locator('#query').fill('Prior visitor private draft');await expect.poll(()=>runtime.count('justup_visitors')).toBe(1);
      held=runtime.holdNext('GET','/session');
      await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
    }else{held=runtime.holdNext('GET','/session');await page.goto(runtime.origin);}
    await held.arrived;
    const canceled=page.waitForEvent('requestfailed',{predicate:request=>request.url()===runtime.origin+'/api/v1/session'});
    await other.goto(runtime.origin);await login(other);await canceled;
    await expect(page.locator('#header-sign-in')).toBeHidden();
    await logout(other);await expect(page.locator('#header-sign-in')).toBeVisible();
    await expect(page.locator('#live-label')).toHaveText('LIVE EDITION');await expect(other.locator('#live-label')).toHaveText('LIVE EDITION');
    if(releasing==='next-login'){await login(other,SECOND_READER);await expect(page.locator('#header-sign-in')).toBeHidden();}
    const cookies=await context.cookies(runtime.origin),reads=runtime.calls.filter(call=>call.path==='/api/v1/session').length;
    held.release();await held.finished;
    expect(JSON.stringify(await context.cookies(runtime.origin))===JSON.stringify(cookies)).toBe(true);
    expect(runtime.calls.filter(call=>call.path==='/api/v1/session')).toHaveLength(reads);
    if(releasing==='logout'){await login(other,SECOND_READER);await expect(page.locator('#header-sign-in')).toBeHidden();}
    const current=await (await other.request.get(runtime.origin+'/api/v1/session')).json();expect(current.user.email).toBe(SECOND_READER);
    expect(runtime.calls.filter(call=>call.path==='/api/v1/auth/session').map(call=>call.status)).toEqual([200,200]);
    expect(runtime.db.prepare('SELECT count(*) n FROM justup_visitors WHERE handed_to IS NULL').get().n).toBe(0);expect(runtime.modelCalls()).toBe(0);
    expect(JSON.stringify((await (await other.request.get(runtime.origin+'/api/v1/workspace')).json()).state.drafts)).not.toContain('Prior visitor');
  } finally {held?.release();await other.close();}
});

test('a stale same-choice success reconciles another session’s invalidated followed search', async ({ page, browser }) => {
  await page.goto(runtime.origin); await login(page);
  await page.locator('#followed-only').check(); await page.locator('#query').fill('Engineer');
  await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('#search-status')).toContainText('Search saved.');
  await expect(page.locator('#job-search button[type=submit]')).toBeEnabled();
  const id = runtime.db.prepare('SELECT id FROM justup_searches').get().id;
  const raw = 'Unsent text across same-choice follow  '; await page.locator('#query').fill(raw); await page.locator('#query').blur();
  await company(page);
  const follow = page.locator('[data-company="assembled"]').getByRole('button', { name: 'Follow Assembled Company', exact: true });
  await expect(follow).toBeEnabled();
  // Another real HTTP client makes the same choice while this tab retains
  // revision zero. The second idempotent success returns an empty ID list.
  const device = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const bootstrap = await (await device.request.get(runtime.origin + '/api/v1/session')).json();
    const headers = { Origin: runtime.origin, 'X-CSRF-Token': bootstrap.csrfToken };
    const requested = await device.request.post(runtime.origin + '/api/v1/auth/code', { headers, data: { email: READER, acceptance: { usageVersion: bootstrap.policies.version, locale: 'en', adultAndCapable: true }, personCheck: PERSON_TOKEN + 'device' } });
    expect(requested.status()).toBe(202);
    const signedIn = await device.request.post(runtime.origin + '/api/v1/auth/session', { headers, data: { code: await runtime.codeFor(READER) } });
    expect(signedIn.status()).toBe(200);
    const session = await (await device.request.get(runtime.origin + '/api/v1/session')).json();
    const remote = await device.request.patch(runtime.origin + '/api/v1/follows/assembled', { headers: { Origin: runtime.origin, 'X-CSRF-Token': session.csrfToken }, data: { followed: true, expectedRevision: 0 } });
    expect(remote.status()).toBe(200); expect((await remote.json()).invalidatedSearchIds).toEqual([id]);
  } finally { await device.close(); }
  const acknowledged = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/follows/assembled'));
  await follow.click();
  const sameChoice = await (await acknowledged).json(); expect(sameChoice.revision).toBe(1); expect(sameChoice.invalidatedSearchIds).toEqual([]);
 await expect(page.locator('[data-company="assembled"]').getByRole('button', { name: 'Unfollow Assembled Company', exact: true })).toBeEnabled();
  await positions(page); await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible(); await expect(page.locator('#query')).toHaveValue(raw);
  const writes = runtime.calls.filter(call => call.method === 'PATCH' && call.path.endsWith('/follows/assembled'));
  expect(writes.map(call => call.body.expectedRevision)).toEqual([0, 0]);
  expect(runtime.db.prepare('SELECT revision FROM justup_searches WHERE id=?').get(id).revision).toBe(2);
  expect(runtime.modelCalls()).toBe(1);
});

test('accepted known-company requests refresh shared follows and searches while preserving explicit unfollow', async ({ page }) => {
  await runtime.close(); runtime = await startVisitorRuntime({ knownCompanyRequests: true });
  runtime.app.feed.ensureCompanySetup('assembled'); runtime.grantPlus(); // Still being set up, so a Plus reader can request its priority.
  await page.goto(runtime.origin); await login(page); await page.locator('#followed-only').check();
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('#search-status')).toContainText('Search saved.');
  const raw = 'Unsent text across automatic follow  '; await page.locator('#query').fill(raw); await page.locator('#query').blur();
  const requestCompany = async scope => {
    await company(page); await page.getByRole('link', { name: 'Request a company +', exact: true }).click();
    await page.locator('#request-query').fill('Assembled Company'); await page.locator('#request-scope').fill(scope);
    await page.locator('#request-form button[type=submit]').click();
    await page.locator('#accept-company').click(); await expect(page.locator('#request-page')).toContainText('Assembled Company is in the catalogue.');
    await company(page); await page.locator('[data-company="assembled"] .company-name').click();
  };
  await requestCompany('First known-company scope');
  await expect(page.locator('#company-page').getByRole('button', { name: 'Unfollow Assembled Company', exact: true })).toBeEnabled();
  await positions(page); await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible(); await expect(page.locator('#query')).toHaveValue(raw);
  await page.locator('[data-job="assembled-engineer"] .job-company').click();
  await page.locator('#company-page').getByRole('button', { name: 'Unfollow Assembled Company', exact: true }).click();
  await expect(page.locator('#company-page').getByRole('button', { name: 'Follow Assembled Company', exact: true })).toBeEnabled();
  await requestCompany('Second scope after explicit unfollow');
  await expect(page.locator('#company-page').getByRole('button', { name: 'Follow Assembled Company', exact: true })).toBeEnabled();
  await positions(page); await expect(page.locator('[data-job]')).toHaveCount(0); await expect(page.locator('#query')).toHaveValue(raw);
  expect(runtime.modelCalls()).toBe(1); expect(runtime.count('justup_company_requests')).toBe(2);
});

test('a company monitoring update survives reload and links to positions for that company', async ({page}) => {
  await runtime.close();
  runtime = await startVisitorRuntime({knownCompanyRequests:true});
  runtime.app.feed.ensureCompanySetup('assembled'); runtime.grantPlus(); // Still being set up, so a Plus reader can request its priority.
  secondCompany();
  await page.goto(runtime.origin + '/#request');
  await login(page);
  await page.locator('#request-query').fill('Assembled Company');
  await page.locator('#request-scope').fill('Engineering');
  await page.locator('#request-form button[type=submit]').click();
  await page.locator('#accept-company').click();
  const update = page.getByRole('region', {name:'Your company requests'});
  await expect(update.getByRole('link', {name:'In the company catalogue'})).toBeVisible();
  await expect(update.getByText('Monitoring setup pending')).toBeVisible();
  const request = runtime.db.prepare('SELECT id,scope FROM justup_company_requests').get();
  const companyId = 'assembled', sourceCompanyId = linkedSource(companyId), boardId = randomUUID(), revision = randomUUID();
  const at = Date.now();
  const raw = Buffer.from(JSON.stringify({
    schemaVersion:1, sourceVersion:'jobseek-monitoring-v1', companyId:sourceCompanyId, boardId, revision,
    observedAt:new Date(at).toISOString(), state:'current', reason:null,
    verifiedAt:new Date(at-1000).toISOString(), expiresAt:new Date(at+60_000).toISOString()
  })+'\n');
  const entry = {boardId,revision,sha256:createHash('sha256').update(raw).digest('hex'),receiptBase64:raw.toString('base64')};
  const approval = {schemaVersion:2,companyId:sourceCompanyId,expectedRevision:1,sourceCompanyId,company:null,receipts:[entry],requests:[request]};
  const path = realpathSync(runtime.db.prepare('PRAGMA database_list').get().file);
  expect(companySetupCommand({env:{JUSTUP_DB_PATH:path},args:['record-monitoring',sourceCompanyId,sourceCompanyId],
    stdin:()=>Buffer.from(JSON.stringify(approval))})).toEqual({event:'record_monitoring',companyId:sourceCompanyId,catalogueId:companyId,revision:2,changed:true});
  await page.reload();
  await expect(update.getByText('Monitoring confirmed')).toBeVisible();
  await expect(update.getByText('Engineering', {exact:true})).toBeVisible();
  await update.getByRole('link',{name:'View positions'}).click();
  await expect(page).toHaveURL(/\/companies\/assembled#positions$/u);
  const positions = page.locator('#positions');
  await expect(positions.getByRole('link',{name:'Engineer',exact:true})).toHaveAttribute('href','https://example.org/careers/engineer');
  await expect(positions.getByRole('link',{name:'Engineer elsewhere'})).toHaveCount(0);
  const published = await (await page.request.get(runtime.origin+'/api/v1/companies/assembled')).json();
  expect(published.setup.state).toBe('monitoring');
  expect(JSON.stringify(published)).not.toContain('Engineering');
  await logout(page);
  await page.goto(runtime.origin + '/#request');
  await expect(update).toHaveCount(0);
});

test('company positions wait for session authority and monitoring expires with a skewed browser clock', async ({page}) => {
  const companyId = 'assembled', sourceCompanyId = linkedSource(companyId), boardId = randomUUID(), revision = randomUUID();
  const at = Date.now();
  const raw = Buffer.from(JSON.stringify({
    schemaVersion:1, sourceVersion:'jobseek-monitoring-v1', companyId:sourceCompanyId, boardId, revision,
    observedAt:new Date(at).toISOString(), state:'current', reason:null,
    verifiedAt:new Date(at-1000).toISOString(), expiresAt:new Date(at+7000).toISOString()
  })+'\n');
  const entry = {boardId,revision,sha256:createHash('sha256').update(raw).digest('hex'),receiptBase64:raw.toString('base64')};
  const approval = {schemaVersion:2,companyId:sourceCompanyId,expectedRevision:0,sourceCompanyId,company:null,receipts:[entry],requests:[]};
  const path = realpathSync(runtime.db.prepare('PRAGMA database_list').get().file);
  expect(companySetupCommand({env:{JUSTUP_DB_PATH:path},args:['record-monitoring',sourceCompanyId,sourceCompanyId],
    stdin:()=>Buffer.from(JSON.stringify(approval))})).toEqual({event:'record_monitoring',companyId:sourceCompanyId,catalogueId:companyId,revision:1,changed:true});
  await page.addInitScript(() => {
    const clock = Date.now;
    Date.now = () => clock() - 86_400_000;
  });
  const held = runtime.holdNext('GET','/session');
  try {
    await page.goto(runtime.origin+'/companies/assembled#positions');
    await held.arrived;
    await expect(page.getByRole('heading',{name:'Assembled Company'})).toBeVisible();
    await expect(page.locator('#positions')).toHaveCount(0);
    expect(runtime.calls.some(call=>call.path.endsWith('/positions'))).toBe(false);
  } finally {held.release();}
  await expect(page.locator('#positions').getByRole('link',{name:'Engineer',exact:true})).toBeVisible();
  const status = page.locator('.report-facts');
  await expect(status.getByText('Monitoring',{exact:true})).toBeVisible();
  await expect(status.getByText('Monitoring evidence unavailable')).toBeVisible({timeout:10000});
});
test('long French Italian and Spanish follow labels retain row geometry and keyboard focus during held acknowledgements', async ({ page }) => {
  await page.goto(runtime.origin); await login(page);
  for (const locale of ['fr', 'it', 'es']) {
    await page.goto(`${runtime.origin}/${locale}/companies`);
    const button = page.locator('[data-company="assembled"] .follow-company'), row = page.locator('[data-company="assembled"]');
    await expect(button).toBeEnabled();
    const geometry = await row.evaluate(row => ({ height: row.getBoundingClientRect().height, width: row.querySelector('.follow-company').getBoundingClientRect().width }));
    const held = runtime.holdNext('PATCH', '/follows/assembled');
    try {
      await button.focus(); await page.keyboard.press('Space'); await held.arrived;
      await expect(button).toBeFocused(); await expect(button).toBeDisabled();
      const writes = runtime.calls.filter(call => call.method === 'PATCH' && call.path.endsWith('/follows/assembled')).length;
      await page.keyboard.press('Space'); expect(runtime.calls.filter(call => call.method === 'PATCH' && call.path.endsWith('/follows/assembled'))).toHaveLength(writes);
      held.release(); await expect(button).toBeEnabled(); await expect(button).toBeFocused();
      expect(await row.evaluate(row => ({ height: row.getBoundingClientRect().height, width: row.querySelector('.follow-company').getBoundingClientRect().width }))).toEqual(geometry);
      await button.click(); await expect(button).toBeEnabled();
      expect(await row.evaluate(row => ({ height: row.getBoundingClientRect().height, width: row.querySelector('.follow-company').getBoundingClientRect().width }))).toEqual(geometry);
    } finally { held.release(); }
  }
});
