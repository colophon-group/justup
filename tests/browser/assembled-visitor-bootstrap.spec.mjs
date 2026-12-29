// No route interception, except to cut one tab's session checks: compiled frontend/Worker → selected real HTTP API/SQLite → deterministic local queue.
import { expect, test } from '@playwright/test';
import { READER, signInWithCode } from './sign-in.mjs';
import { SCHEMA_VERSION } from '../../server/schema.mjs';
import { startVisitorRuntime } from '../assembled/visitor-runtime.mjs';
test.use({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 1100 } });
let runtime;
test.beforeEach(async ({ context }) => {
  await context.route('https://example.org/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  runtime = undefined; runtime = await startVisitorRuntime();
});
test.afterEach(async () => { await runtime?.close(); });
async function login(page) {
  await page.locator('#header-sign-in').click();
  await signInWithCode(page, { email: READER, code: runtime.codeFor });
  await expect(page.locator('#header-sign-in')).toBeHidden();
}
test('a real first visitor search accepts its owned task and displays real imported result', async ({ page }) => {
  await page.goto(runtime.origin);
  await expect(page.locator('#job-search button[type=submit]')).toBeEnabled();
  const boot = runtime.calls.find(call => call.path === '/api/v1/session').session;
  expect(boot.visitor).toBeNull(); expect(boot.capabilities.visitorSearch).toBe(true);
  const version = await (await page.request.get(runtime.origin + '/api/v1/version')).json();
  expect(version.sourceCommit).toBe(runtime.sourceCommit); expect(version.schemaVersion).toBe(SCHEMA_VERSION);
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible();
  await login(page);
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  expect(runtime.modelCalls()).toBe(1);
  expect(runtime.count('justup_searches')).toBe(1);
  expect(runtime.count('justup_journey_events')).toBeGreaterThan(0);
  expect(runtime.count('justup_model_executions')).toBe(1);
  expect(runtime.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
});

test('real draft storage and lost-PATCH recovery hand off exact text without model availability', async ({ page }) => {
  runtime.setAvailable(false); runtime.loseNext('PATCH', '/visitor/workspace');
  const raw = '  musée roles\nwithout night shifts  ';
  await page.goto(runtime.origin); await expect(page.locator('#job-search button[type=submit]')).toBeDisabled();
  await page.locator('#query').fill(raw); await page.locator('#query').blur();
  await expect(page.locator('#workspace-sync-status')).toContainText(/unavailable|unreadable/);
  expect(runtime.workspaces()[0].drafts.new).toBe(raw);
  await login(page); await expect(page.locator('#query')).toHaveValue(raw);
  expect(runtime.workspaces()[0].drafts.new).toBe(raw); expect(runtime.modelCalls()).toBe(0);
  expect(runtime.count('justup_model_executions')).toBe(0);
  expect(runtime.calls.filter(call => call.path === '/api/v1/auth/session')).toHaveLength(1);
});

for (const autosaveDelay of [0, 6500]) test(`a lost real create response recovers the same request key and retains raw outer whitespace after ${autosaveDelay ? 'background autosave' : 'immediate retry'}`, async ({ page }) => {
  await page.clock.install();
  runtime.loseNext('POST', '/visitor/searches'); const raw = '  Engineer  ';
  await page.goto(runtime.origin); await page.locator('#query').fill(raw); await page.locator('#job-search button[type=submit]').click();
  await expect(page.locator('#search-status')).toContainText(/unavailable|unreadable/);
  const id = runtime.db.prepare('SELECT id FROM justup_searches').get().id;
  expect(runtime.workspaces()[0].drafts[id]).toBe(raw);
  if (autosaveDelay) {
    // Exercise the ordinary background writer before retrying the ambiguous
    // request; a forced submission flush alone missed this resurrection bug.
    await page.clock.runFor(autosaveDelay);
    await page.waitForLoadState('networkidle');
  }
  await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible();
  await expect(page.locator('#query')).toHaveValue(raw);
  const creates = runtime.calls.filter(call => call.path === '/api/v1/visitor/searches' && call.method === 'POST');
  expect(creates).toHaveLength(2); expect(creates[1].body.requestKey).toBe(creates[0].body.requestKey);
  expect(runtime.modelCalls()).toBe(1); expect(runtime.count('justup_searches')).toBe(1);
  await page.locator('#add-search').click();
  await expect(page.locator('#query')).toHaveValue('');
  await page.getByRole('tab', { name: 'Engineering', exact: true }).click();
  await expect(page.locator('#query')).toHaveValue(raw);
  await login(page); await expect(page.locator('#query')).toHaveValue(raw);
  expect(runtime.workspaces()[0].drafts[id]).toBe(raw);
});

test('newer independent text after a lost create survives autosave, tab changes and sign-in without another interpretation', async ({ page }) => {
  await page.clock.install();
  runtime.loseNext('POST', '/visitor/searches'); const raw = '  Engineer  ';
  await page.goto(runtime.origin); await page.waitForLoadState('networkidle'); await page.locator('#query').fill(raw);
  const recovering = runtime.holdNext('GET', '/visitor/workspace');
  await page.locator('#job-search button[type=submit]').click(); await recovering.arrived;
  const newer = 'A genuinely newer unsent search\nwithout night shifts  ';
  await page.locator('#query').fill(newer); recovering.release();
  await expect(page.locator('#search-status')).toContainText(/unavailable|unreadable/);
  const id = runtime.db.prepare('SELECT id FROM justup_searches').get().id;
  await page.clock.runFor(6500); await page.waitForLoadState('networkidle');
  await expect(page.locator('#query')).toHaveValue(newer);
  await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected', 'false');
  await expect.poll(() => runtime.workspaces()[0].drafts.new).toBe(newer);
  expect(runtime.workspaces()[0].drafts[id]).toBe(raw);
  expect(runtime.workspaces()[0].activeSearchId).toBeNull();
  await page.getByRole('tab').first().click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  await expect(page.locator('#query')).toHaveValue(raw);
  await page.locator('#add-search').click(); await expect(page.locator('#query')).toHaveValue(newer);
  await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected', 'false');
  await login(page); await expect(page.locator('#query')).toHaveValue(newer);
  await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected', 'false');
  expect(runtime.workspaces()[0].drafts.new).toBe(newer);
  expect(runtime.workspaces()[0].drafts[id]).toBe(raw);
  expect(runtime.calls.filter(call => call.path === '/api/v1/visitor/searches' && call.method === 'POST')).toHaveLength(1);
  expect(runtime.modelCalls()).toBe(1); expect(runtime.count('justup_searches')).toBe(1);
});

for (const recovered of [false, true]) for (const remaining of [false, true]) test(`owned ${recovered ? 'recovered' : 'normal'} search deletion preserves fresh drafting ${remaining ? 'with another search' : 'after last-search reclamation'}`, async ({ page }) => {
  await page.clock.install(); await page.goto(runtime.origin);
  if (remaining) {
    await page.locator('#query').fill('Engineer first'); await page.locator('#job-search button[type=submit]').click();
    await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
    await page.locator('#add-search').click();
  }
  const before = new Set(runtime.db.prepare('SELECT id FROM justup_searches').all().map(row => row.id));
  if (recovered) runtime.loseNext('POST', '/visitor/searches');
  await page.locator('#query').fill('  Engineer  '); await page.locator('#job-search button[type=submit]').click();
  if (recovered) await expect(page.locator('#search-status')).toContainText(/unavailable|unreadable/);
  else await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toHaveCount(remaining ? 2 : 1);
  const id = runtime.db.prepare('SELECT id FROM justup_searches').all().find(row => !before.has(row.id)).id;
  const callsBefore = runtime.calls.length;
  // The created search is the last saved tab. After a lost create the unsaved tab still holds the text, listed after it.
  const removes = page.locator('.search-tab .tab-remove'), saved = remaining ? 2 : 1;
  await expect(removes).toHaveCount(saved + (recovered ? 1 : 0)); await removes.nth(saved - 1).click(); await page.locator('#confirm-delete-search').click();
  await expect(page.locator('#delete-search-dialog')).not.toBeVisible();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toHaveCount(remaining ? 1 : 0);
  // A lost create leaves its text on the unsaved tab, which stays listed beside the remaining search.
  await expect(page.getByRole('tab', { name: 'New search', exact: true })).toHaveCount(remaining && recovered ? 1 : 0);
  await expect(page.getByRole('tab')).toHaveCount(remaining ? (recovered ? 2 : 1) : 0);
  if (remaining) await page.locator('#add-search').click();
  const newer = '  A fresh genuine new draft\nno night shifts  '; await page.locator('#query').fill(newer);
  await page.clock.runFor(6500);
  await expect(page.locator('#query')).toHaveValue(newer);
  await expect.poll(() => runtime.workspaces()[0]?.drafts.new).toBe(newer);
  expect(Object.hasOwn(runtime.workspaces()[0].drafts, id)).toBe(false);
  expect(runtime.workspaces()[0].activeSearchId).toBeNull();
  await expect.poll(() => runtime.calls.slice(callsBefore).filter(call => call.path === '/api/v1/visitor/workspace' && call.method === 'PATCH').every(call => call.status === 200)).toBe(true);
  expect(runtime.calls.filter(call => call.path === `/api/v1/visitor/searches/${id}` && call.method === 'DELETE' && call.status === 200)).toHaveLength(1);
  expect(runtime.modelCalls()).toBe(remaining ? 2 : 1); expect(runtime.count('justup_searches')).toBe(remaining ? 1 : 0);
});

test('acknowledged last deletion with a lost renewal keeps writes blocked until a fresh retry preserves later typing', async ({ page }) => {
  await page.clock.install(); await page.goto(runtime.origin);
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  runtime.loseNext('GET', '/session');
  await page.locator('.search-tab .tab-remove').click(); await page.locator('#confirm-delete-search').click();
  await expect(page.locator('#delete-search-dialog')).not.toBeVisible();
  await expect(page.locator('#workspace-sync-status')).toContainText('Reconnect');
  expect(runtime.count('justup_visitors')).toBe(0);
  const beforeRetry = runtime.calls.length, newer = 'Exact text while renewal is unavailable  ';
  await page.locator('#query').fill(newer); await page.clock.runFor(6500); await page.waitForLoadState('networkidle');
  await expect(page.locator('#query')).toHaveValue(newer);
  expect(runtime.calls.slice(beforeRetry).some(call => call.path === '/api/v1/visitor/workspace' && call.method === 'PATCH')).toBe(false);
  const held = runtime.holdNext('GET', '/session');
  await page.locator('#retry-workspace').click(); await held.arrived;
  const latest = '  Latest exact draft\nwhile the retry read is held  '; await page.locator('#query').fill(latest); held.release();
  await expect.poll(() => runtime.workspaces()[0]?.drafts.new).toBe(latest);
  await expect(page.locator('#query')).toHaveValue(latest);
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  await expect(page.getByRole('tab')).toHaveCount(0);
  expect(runtime.calls.slice(beforeRetry).filter(call => call.path === '/api/v1/visitor/workspace' && call.method === 'PATCH').every(call => call.status === 200)).toBe(true);
  expect(runtime.modelCalls()).toBe(1); expect(runtime.count('justup_searches')).toBe(0);
});

test('a deletion whose answer is lost is finished by pressing again', async ({ page }) => {
  await page.goto(runtime.origin);
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  const { id } = runtime.db.prepare('SELECT id FROM justup_searches').get();
  runtime.loseNext('DELETE', `/visitor/searches/${id}`);
  const dialog = page.locator('#delete-search-dialog');
  await page.locator('.search-tab .tab-remove').click(); await page.locator('#confirm-delete-search').click();
  await expect(dialog.getByRole('alert')).not.toBeEmpty();
  expect(runtime.count('justup_searches')).toBe(0);
  await page.locator('#confirm-delete-search').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
});

for (const written of [true, false]) test(`Retry saving after a lost deletion of the only search ${written ? 'keeps the text written since' : 'finishes the deletion'}`, async ({ page }) => {
  await page.goto(runtime.origin);
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  const { id } = runtime.db.prepare('SELECT id FROM justup_searches').get(), text = 'Engineer in Lugano';
  runtime.loseNext('DELETE', `/visitor/searches/${id}`);
  const dialog = page.locator('#delete-search-dialog');
  await page.locator('.search-tab .tab-remove').click(); await page.locator('#confirm-delete-search').click();
  await expect(dialog.getByRole('alert')).not.toBeEmpty();
  await dialog.getByRole('button', { name: 'Keep search' }).click();
  if (written) await page.locator('#query').fill(text);
  await page.locator('#retry-workspace').click();
  if (written) {
    await expect(page.locator('#deleted-search-drafts')).toContainText(text);
    await expect(page.locator('#query')).toHaveValue(text);
    await page.locator('#use-saved-drafts').click();
  }
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  // The page still works for the renewed visitor.
  await page.locator('#query').fill('A new draft');
  await expect.poll(() => runtime.workspaces()[0]?.drafts.new).toBe('A new draft');
});

async function openSearch(page) {
  await page.goto(runtime.origin);
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  await expect(page.locator('[data-job="assembled-engineer"]')).toBeVisible();
}
/** Deletes the only search, loses the answer, closes the dialog and writes on. */
async function writeAfterLostDeletion(page, text) {
  const { id } = runtime.db.prepare('SELECT id FROM justup_searches').get();
  runtime.loseNext('DELETE', `/visitor/searches/${id}`);
  const dialog = page.locator('#delete-search-dialog');
  await page.locator('.search-tab .tab-remove').click(); await page.locator('#confirm-delete-search').click();
  await expect(dialog.getByRole('alert')).not.toBeEmpty();
  expect(runtime.count('justup_visitors')).toBe(0);
  await dialog.getByRole('button', { name: 'Keep search' }).click();
  await page.locator('#query').fill(text);
}
const checkSession = page => page.evaluate(() => window.dispatchEvent(new Event('online')));
async function failSessionCheck(page) {
  runtime.loseNext('GET', '/session'); await checkSession(page);
  await expect(page.locator('#live-label')).toHaveText('SERVICE UNAVAILABLE');
}
async function expectWrittenText(page, text) {
  await expect(page.locator('#deleted-search-drafts')).toContainText(text);
  await expect(page.locator('#live-label')).toHaveText('LIVE EDITION');
  await expect(page.locator('#query')).toHaveValue(text);
  await page.locator('#use-saved-drafts').click();
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  // The page still works for the new visitor.
  await page.locator('#query').fill('A new draft');
  await expect.poll(() => runtime.workspaces()[0]?.drafts.new).toBe('A new draft');
}
for (const [name, check] of [
  ['a session check', checkSession],
  ['a session check after a failed one', async page => { await failSessionCheck(page); await checkSession(page); }],
  ['Reconnect after a failed session check', async page => { await failSessionCheck(page); await page.locator('#retry-session').click(); }],
]) test(`${name} keeps the text written after a lost deletion of the only search`, async ({ page }) => {
  const text = 'Engineer in Lugano';
  await openSearch(page); await writeAfterLostDeletion(page, text);
  await check(page);
  await expectWrittenText(page, text);
});

const refused = path => () => runtime.calls.some(call => call.path.startsWith('/api/v1/visitor/') && call.path.endsWith(path) && call.status === 401);
test('opening a position after a lost deletion of the only search keeps the text written since', async ({ page }) => {
  const text = 'Engineer in Lugano';
  await openSearch(page); await writeAfterLostDeletion(page, text);
  const popup = page.waitForEvent('popup');
  await page.locator('[data-job="assembled-engineer"] .posting-link').click(); await (await popup).close(); await page.bringToFront();
  await expect.poll(refused('/viewed')).toBe(true);
  await expectWrittenText(page, text);
});

test('changing posting languages after a lost deletion of the only search keeps the text written since', async ({ page }) => {
  const text = 'Engineer in Lugano';
  await openSearch(page); await writeAfterLostDeletion(page, text);
  await page.locator('#posting-languages').click();
  await page.locator('#posting-language-choices input[value="en"]').check(); await page.locator('#posting-language-done').click();
  await expect.poll(refused('/options')).toBe(true);
  await expect(page.locator('#deleted-search-drafts')).toContainText(text);
  await page.keyboard.press('Escape');
  await expect(page.locator('#posting-language-dialog')).toBeHidden();
  await expectWrittenText(page, text);
});

test('Check again after a lost deletion of the only search keeps the text written since', async ({ page }) => {
  const text = 'Engineer in Lugano';
  await openSearch(page);
  runtime.app.store.db.prepare('UPDATE justup_ingest_runs SET newest_source_at=newest_source_at-?').run(30 * 86400000);
  await page.locator('#refresh-results').click();
  await expect(page.locator('#resume-results')).toBeVisible();
  await writeAfterLostDeletion(page, text);
  await page.locator('#resume-results').click();
  await expect.poll(refused('/results')).toBe(true);
  await expectWrittenText(page, text);
});

test('a session check finishes an acknowledged deletion whose renewal was lost and keeps later typing', async ({ page }) => {
  await page.goto(runtime.origin);
  await page.locator('#query').fill('Engineer'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  runtime.loseNext('GET', '/session');
  await page.locator('.search-tab .tab-remove').click(); await page.locator('#confirm-delete-search').click();
  await expect(page.locator('#workspace-sync-status')).toContainText('Reconnect');
  const text = 'Written while the renewal is missing';
  await page.locator('#query').fill(text);
  await checkSession(page);
  // Saves in the background keep five seconds between them.
  await expect.poll(() => runtime.workspaces()[0]?.drafts.new, { timeout: 10_000 }).toBe(text);
  await expect(page.locator('#query')).toHaveValue(text);
  await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
});

test('a sign-in in another tab clears the text written after a lost deletion', async ({ page, context }) => {
  await openSearch(page); await writeAfterLostDeletion(page, 'Engineer in Lugano');
  const other = await context.newPage();
  await other.goto(runtime.origin); await login(other);
  await expect(page.locator('#header-sign-in')).toBeHidden();
  await expect(page.locator('#query')).toHaveValue('');
  await expect(page.locator('#deleted-search-drafts')).toHaveCount(0);
});

test('a sign-in and sign-out in another tab between two session checks clear the text written after a lost deletion', async ({ page, context }) => {
  await openSearch(page); await writeAfterLostDeletion(page, 'Engineer in Lugano');
  await page.route('**/api/v1/session', route => route.abort());
  const other = await context.newPage();
  await other.goto(runtime.origin); await login(other);
  await expect(page.locator('#live-label')).toHaveText('SERVICE UNAVAILABLE');
  await expect(page.locator('#query')).toBeHidden();
  await other.locator('#account-open').click(); await other.getByRole('button', { name: 'Log out ↗', exact: true }).click();
  await expect(other.locator('#header-sign-in')).toBeVisible();
  await page.unroute('**/api/v1/session'); await checkSession(page);
  await expect(page.locator('#live-label')).toHaveText('LIVE EDITION');
  await expect(page.locator('#query')).toHaveValue('');
  await expect(page.locator('#deleted-search-drafts')).toHaveCount(0);
});

test('a request token that lapsed while writing after a lost deletion does not clear the text', async ({ page, context }) => {
  const text = 'Engineer in Lugano';
  await openSearch(page); await writeAfterLostDeletion(page, text);
  // The browser drops this cookie after an hour.
  await context.clearCookies({ name: '__Host-justup_csrf' });
  const popup = page.waitForEvent('popup');
  await page.locator('[data-job="assembled-engineer"] .posting-link').click(); await (await popup).close(); await page.bringToFront();
  await expect.poll(() => runtime.calls.some(call => call.path === '/api/v1/visitor/viewed' && call.status === 403)).toBe(true);
  await expectWrittenText(page, text);
});

test('an account found when a request token is renewed hides and clears the text written after a lost deletion', async ({ page, context }) => {
  await openSearch(page); await writeAfterLostDeletion(page, 'Engineer in Lugano');
  // A sign-in in this browser that sends the page no signal.
  const other = await context.newPage();
  await other.addInitScript(() => { Object.defineProperty(window, 'BroadcastChannel', { value: undefined }); Storage.prototype.setItem = () => {}; });
  await other.goto(runtime.origin); await login(other); await other.close();
  await expect(page.locator('#query')).toHaveValue('Engineer in Lugano');
  const renewal = runtime.holdNext('GET', '/session');
  // The click marks the position viewed; no other tab takes the page's place.
  await page.evaluate(() => document.addEventListener('click', event => event.preventDefault(), { capture: true, once: true }));
  await page.locator('[data-job="assembled-engineer"] .posting-link').click();
  await renewal.arrived;
  const check = runtime.holdNext('GET', '/session');
  renewal.release(); await check.arrived;
  await expect(page.locator('#query')).toBeHidden();
  check.release();
  await expect(page.locator('#header-sign-in')).toBeHidden();
  await expect(page.locator('#query')).toBeVisible(); await expect(page.locator('#query')).toHaveValue('');
  await expect(page.locator('#deleted-search-drafts')).toHaveCount(0);
});

test('owned deletion retains a genuine remote conflict when newer local text predates the hydration read', async ({ page }) => {
  await page.clock.install(); await page.goto(runtime.origin);
  await page.locator('#query').fill('Engineer first'); await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  await page.locator('#add-search').click(); await page.locator('#query').fill('Engineer second');
  await page.locator('#job-search button[type=submit]').click();
  await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toHaveCount(2);
  runtime.loseNext('GET', '/session');
  await page.locator('.search-tab .tab-remove').last().click(); await page.locator('#confirm-delete-search').click();
  await expect(page.locator('#delete-search-dialog')).not.toBeVisible();
  await expect(page.locator('#workspace-sync-status')).toContainText('Reconnect');
  const held = runtime.holdNext('GET', '/session');
  await page.locator('#retry-workspace').click(); await held.arrived;
  const local = '  Local edit before hydration  ', remote = 'Independent edit from another browser';
  const remainingId = runtime.db.prepare('SELECT id FROM justup_searches').get().id;
  await page.locator('#query').fill(local);
  const session = await (await page.request.get(runtime.origin + '/api/v1/session')).json();
  const workspace = await (await page.request.get(runtime.origin + '/api/v1/visitor/workspace')).json();
  const updated = await page.request.patch(runtime.origin + '/api/v1/visitor/workspace', {
    headers: { Origin: runtime.origin, 'X-CSRF-Token': session.csrfToken },
    data: { expectedRevision: workspace.revision, activeSearchId: null, drafts: { ...workspace.state.drafts, [remainingId]: remote } },
  }); expect(updated.status()).toBe(200);
  await expect(page.locator('#query')).toHaveValue(local);
  held.release(); await expect(page.locator('#delete-search-dialog')).not.toBeVisible();
  await expect(page.locator('#workspace-conflict')).toBeVisible();
  await expect(page.locator('#query')).toHaveValue(local);
  const writesBeforeConflict = runtime.calls.filter(call => call.path === '/api/v1/visitor/workspace' && call.method === 'PATCH').length;
  await page.clock.runFor(6500);
  expect(runtime.calls.filter(call => call.path === '/api/v1/visitor/workspace' && call.method === 'PATCH')).toHaveLength(writesBeforeConflict);
  expect(runtime.workspaces()[0].drafts[remainingId]).toBe(remote);
  await page.locator('#keep-local-drafts').click();
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  await expect.poll(() => runtime.workspaces()[0].drafts[remainingId]).toBe(local);
  await expect(page.locator('#query')).toHaveValue(local);
  expect(runtime.modelCalls()).toBe(2); expect(runtime.count('justup_searches')).toBe(1);
});

for (const lost of [false, true]) test(`real clear/rebootstrap preserves typing while the clearing reply is ${lost ? 'lost' : 'held'}`, async ({ page }) => {
  await page.goto(runtime.origin); await page.locator('#query').fill('An earlier draft'); await page.locator('#query').blur();
  await expect.poll(() => runtime.workspaces()[0]?.drafts.new).toBe('An earlier draft');
  const cleared = body => body?.drafts?.new === '';
  const held = runtime.holdNext('PATCH', '/visitor/workspace', cleared); if (lost) runtime.loseNext('PATCH', '/visitor/workspace', cleared);
  await page.locator('#query').fill(''); await page.locator('#query').blur(); await held.arrived;
  expect(runtime.count('justup_visitors')).toBe(0);
  const newer = 'A newer exact draft\nwith more details'; await page.locator('#query').fill(newer); held.release();
  await page.locator('#query').blur();
  await expect.poll(() => runtime.workspaces()[0]?.drafts.new).toBe(newer);
  await expect(page.locator('#query')).toHaveValue(newer); await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  expect(runtime.count('justup_visitors')).toBe(1); expect(runtime.modelCalls()).toBe(0);
  await login(page); await expect(page.locator('#query')).toHaveValue(newer);
});

test('a real new account takes over the language its visitor chose and sends it as model context', async ({ browser }) => {
  const context = await browser.newContext({ locale: 'fr-CA', ignoreHTTPSErrors: true, viewport: { width: 1280, height: 1100 } }); const page = await context.newPage();
  await context.addCookies([{ name: 'justup_interface_locale', value: 'es', url: runtime.origin }]);
  await page.goto(runtime.origin); await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await page.locator('#query').fill('  Engineer  '); await login(page);
  await expect.poll(async () => (await (await page.request.get(runtime.origin + '/api/v1/preferences')).json()).interfaceLocale).toBe('es');
  await expect.poll(() => runtime.calls.filter(call => call.session?.user).at(-1)?.session.policies.locale).toBe('es');
  await expect(page.locator('html')).toHaveAttribute('lang', 'es'); await expect(page.locator('#query')).toHaveValue('  Engineer  ');
  expect(runtime.modelCalls()).toBe(0);
  await page.locator('#job-search button[type=submit]').click(); await expect(page.getByRole('tab', { name: 'Engineering', exact: true })).toBeVisible();
  expect(runtime.modelInputs[0].presentationLocale).toBe('es'); await expect(page.locator('#query')).toHaveValue('  Engineer  ');
  await context.close();
});

test('real explicit Italian overrides saved German and default navigation clears the request hint without rewriting the draft', async ({ page }) => {
  await page.goto(runtime.origin); await page.locator('#query').fill('Exact unsent text'); await login(page);
  const session = await (await page.request.get(runtime.origin + '/api/v1/session')).json();
  const preferences = await (await page.request.get(runtime.origin + '/api/v1/preferences')).json();
  const saved = await page.request.patch(runtime.origin + '/api/v1/preferences', { headers: { Origin: runtime.origin, 'X-CSRF-Token': session.csrfToken }, data: { expectedRevision: preferences.revision, interfaceLocale: 'de' } }); expect(saved.status()).toBe(200);
  await page.goto(runtime.origin + '/it/'); await expect(page.locator('html')).toHaveAttribute('lang', 'it');
  await expect(page.locator('#query')).toHaveValue('Exact unsent text');
  const explicit = runtime.calls.filter(call => call.path === '/api/v1/session').at(-1); expect(explicit.locale).toBe('it'); expect(explicit.session.policies.locale).toBe('it');
  await page.goto(runtime.origin + '/'); await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.locator('#query')).toHaveValue('Exact unsent text');
  await expect.poll(() => runtime.calls.filter(call => call.path === '/api/v1/session').at(-1)?.locale).toBeNull();
  expect(runtime.calls.filter(call => call.path === '/api/v1/session').at(-1).session.policies.locale).toBe('de');
  expect(runtime.modelCalls()).toBe(0);
});
