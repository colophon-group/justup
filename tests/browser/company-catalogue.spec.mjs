// Company catalogue: views, count, status rows, follow, priority, empty states and tail at desktop and 390px.
import { expect, test } from '@playwright/test';
import { enterSignInCode, requestSignInCode, signInWithCode, watchConfirmations } from './sign-in.mjs';
import { pendingCompanyReport } from './company-report-fixture.mjs';
import { access, company, companyRequest, mockApi, session, task } from './api-fixture.mjs';

const now = new Date().toISOString();
const monitored = { state: 'monitoring', updatedAt: now, verifiedAt: now, expiresAt: '2099-01-01T00:00:00.000Z' };
const northline = { id: 'northline', name: 'Northline', industry: 'Robotics & automation', coverage: { state: 'imported_snapshot' }, setup: monitored };
const meridian = { id: 'meridian', name: 'Meridian', industry: 'Developer tools', coverage: { state: 'requested' }, setup: { state: 'queued', updatedAt: now } };
const library = { ...company, coverage: { state: 'imported_snapshot', verifiedAt: '2026-12-06T08:05:00.000Z' }, industry: 'Libraries', setup: { state: 'blocked', updatedAt: null } };
const catalogue = [meridian, northline, library];
const capabilities = { search: true, companyRequests: true, follows: true, viewed: false, preferences: false, sse: false, hiddenMatchCounts: false };
const reader = (overrides = {}) => session({ serverTime: now, capabilities, ...overrides });
const accepted = (companyId, priority, createdAt = '2026-12-06T08:00:00.000Z') => ({ id: `request-${companyId}`, input: companyId, status: 'accepted', candidate: null, previewRevision: 1, companyId, createdAt,
  setup: { companyId, revision: 1, state: 'queued', reason: 'operator_handoff_pending', nextAction: 'await_setup', updatedAt: now, priority } });

/**
 * A signed-in reader who follows Northline and has a standard request for Meridian. The fake account keeps
 * follows and requests the way the server does: a confirmed priority request or an accepted company
 * request also follows the company.
 */
async function readerApi(page, { followed = ['northline'], ...overrides } = {}) {
  const account = { follows: new Set(followed), revision: 1, requests: new Map([['meridian', 'standard']]) };
  const snapshot = () => ({ accountId: 'reader', revision: account.revision, items: [...account.follows].map(companyId => ({ companyId, followedAt: now })), invalidatedSearchIds: [] });
  const follow = id => { if (!account.follows.has(id)) { account.follows.add(id); account.revision++; } };
  const handlers = {
    'GET /session': reader(),
    'GET /follows': snapshot,
    'GET /companies': call => ({ items: catalogue.filter(item => item.name.toLowerCase().includes((call.url.searchParams.get('q') || '').toLowerCase())), monitoring: 1 }),
    'GET /account/companies': call => {
      const view = call.url.searchParams.get('view');
      const ids = view === 'followed' ? account.follows : account.requests;
      const query = (call.url.searchParams.get('q') || '').toLowerCase();
      return { accountId: 'reader', view, items: catalogue.filter(item => ids.has(item.id) && item.name.toLowerCase().includes(query)), monitoring: 1 };
    },
    'GET /company-requests': () => ({ items: [...account.requests].map(([id, priority]) => accepted(id, priority)) }),
    'POST /account/companies/meridian/priority': () => { account.requests.set('meridian', 'premium'); follow('meridian'); return { request: accepted('meridian', 'premium') }; },
    'POST /company-requests': { request: companyRequest() },
    'POST /company-requests/request-1/accept': () => { account.requests.set('library', 'standard'); follow('library'); return { request: { ...companyRequest({ status: 'accepted', company }), companyId: 'library' } }; },
  };
  for (const { id } of catalogue) handlers[`PATCH /follows/${id}`] = call => {
    if (call.body.followed) follow(id); else if (account.follows.delete(id)) account.revision++;
    return snapshot();
  };
  return mockApi(page, { ...handlers, ...overrides });
}
const row = (page, id) => page.locator(`#company-list [data-company="${id}"]`);
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
/** Rows are revealed as the list tail comes into view, so a narrow page scrolls to reveal them all. */
async function revealAll(page, count, timeout = 5_000) {
  await expect.poll(async () => { await page.locator('#company-tail').scrollIntoViewIfNeeded(); return page.locator('#company-list [data-company]').count(); }, { timeout }).toBe(count);
}

for (const width of [1411, 390]) {
  test.describe(`at ${width}px`, () => {
    test.beforeEach(async ({ page }) => { await page.setViewportSize({ width, height: 1000 }); });

    test('views, count, status rows, follow and priority use the account data', async ({ page }) => {
      const calls = await readerApi(page);
      await page.goto('/companies');
      await revealAll(page, 3);
      await expect(page.locator('.intro-grid')).toContainText('Every company we monitor. On the record.');
      await expect(page.locator('.coverage-stats')).toHaveText('1monitoring');
      await expect(page.locator('#company-count')).toHaveText('3 companies');
      const filters = page.getByRole('group', { name: 'Company filters' });
      await expect(filters.getByRole('button')).toHaveText(['All companies', 'Followed', 'Requested (1)']);
      await expect(filters.getByRole('button', { name: 'All companies' })).toHaveAttribute('aria-pressed', 'true');

      await expect(row(page, 'northline').locator('.company-state')).toHaveText('MonitoringCompany career pages');
      await expect(row(page, 'meridian').locator('.status.configuring')).toHaveText('Monitoring setup pending');
      await expect(row(page, 'meridian').locator('.status-note')).toHaveText('Jobs not available yet');
      await expect(row(page, 'library').locator('.company-state')).toHaveText('In the company catalogueListings updated 6 Dec, 08:05 UTC');
      await expect(row(page, 'library').locator('.mark')).toHaveText('T');

      const follow = row(page, 'northline').getByRole('button', { name: 'Unfollow Northline', exact: true });
      await expect(follow).toHaveText('✓ Following');
      const width = await follow.evaluate(element => element.getBoundingClientRect().width);
      await follow.click();
      const again = row(page, 'northline').getByRole('button', { name: 'Follow Northline', exact: true });
      await expect(again).toHaveText('+ Follow');
      expect(await again.evaluate(element => element.getBoundingClientRect().width)).toBe(width);
      await again.click(); await expect(follow).toBeEnabled();

      const priority = row(page, 'meridian').getByRole('button', { name: 'Request higher priority for Meridian' });
      await expect(priority).toHaveText('Prioritize ↑');
      await expect(row(page, 'northline').locator('.company-priority')).toHaveCount(0);
      await priority.click();
      const requested = row(page, 'meridian').getByRole('button', { name: 'Priority already requested for Meridian' });
      await expect(requested).toHaveText('Requested ✓'); await expect(requested).toHaveAttribute('aria-pressed', 'true');
      const posts = calls.filter(call => call.key === 'POST /account/companies/meridian/priority');
      expect(posts).toHaveLength(1); expect(posts[0].body.requestKey).toMatch(/^priority-/);
      await expect(requested).toHaveAttribute('aria-disabled', 'true');
      // The server follows a company it accepts a priority request for.
      const following = row(page, 'meridian').getByRole('button', { name: 'Unfollow Meridian', exact: true });
      await expect(following).toHaveText('✓ Following'); await expect(following).toHaveAttribute('aria-pressed', 'true');

      const followedFilter = filters.getByRole('button', { name: 'Followed' });
      await followedFilter.click();
      await expect(followedFilter).toHaveAttribute('aria-pressed', 'true');
      await revealAll(page, 2);
      await expect(page.locator('#company-count')).toHaveText('2 companies');
      await expect(page.locator('.coverage-stats')).toHaveText('1monitoring');
      await expect(page.locator('#company-scroll-status')).toContainText('All your followed companies.');
      expect(calls.some(call => call.key === 'GET /account/companies' && call.url.searchParams.get('view') === 'followed')).toBe(true);
      // Unfollowing in the Followed view removes the row at once and returns focus to the filter.
      await row(page, 'meridian').getByRole('button', { name: 'Unfollow Meridian', exact: true }).click();
      await expect(row(page, 'meridian')).toHaveCount(0);
      await expect(page.locator('#company-count')).toHaveText('1 company');
      await expect(followedFilter).toBeFocused();

      await filters.getByRole('button', { name: /^Requested/ }).click();
      await expect(row(page, 'meridian').locator('.status-note')).toHaveText(['Priority request', 'Requested 6 Dec']);
      await expect(row(page, 'meridian').locator('.company-priority')).toHaveCount(0);
      await expect(page.locator('#company-scroll-status')).toContainText('All your requested companies.');
      await expect(page.locator('#company-tail')).not.toContainText('Send us a lead');
      expect(await fits(page)).toBe(true);
    });

    test('the catalogue speaks French with the mockup copy', async ({ page }) => {
      await readerApi(page);
      await page.goto('/fr/companies');
      await revealAll(page, 3);
      await expect(page.locator('.intro-grid')).toContainText('Toutes les entreprises que nous suivons. En toute transparence.');
      await expect(page.locator('.coverage-stats')).toHaveText('1Suivi actif');
      await expect(page.locator('#company-count')).toHaveText('3 entreprises');
      await expect(page.getByRole('group', { name: 'Filtres des entreprises' }).getByRole('button')).toHaveText(['Toutes les entreprises', 'Suivies', 'Demandées (1)']);
      await expect(row(page, 'northline').locator('.follow-company')).toHaveText('✓ Suivie');
      await expect(row(page, 'meridian').locator('.company-priority')).toHaveText('Prioriser ↑');
      await expect(page.locator('#company-scroll-status')).toContainText('Toutes les entreprises de notre catalogue.');
      expect(await fits(page)).toBe(true);
    });

    test('an empty search and an empty Followed view have their own states', async ({ page }) => {
      await readerApi(page, { followed: [] });
      await page.goto('/companies');
      await revealAll(page, 3);
      await page.locator('#company-query').fill('zzzz'); await page.locator('#company-query').press('Enter');
      await expect(page.locator('.empty-state h2')).toHaveText('Not in our edition. Yet.');
      await expect(page.locator('.empty-state p')).toHaveText('We don’t monitor a company matching “zzzz”.');
      await expect(page.locator('#company-count')).toHaveText('0 companies');
      await expect(page.locator('#company-tail')).toBeHidden();
      expect(await fits(page)).toBe(true);

      await page.locator('#company-query').fill(''); await page.locator('#company-query').press('Enter');
      await page.getByRole('button', { name: 'Followed', exact: true }).click();
      await expect(page.locator('.empty-state h2')).toHaveText('Your companies start here.');
      await expect(page.locator('.empty-state p')).toHaveText('Follow companies to find them here.');
      await page.getByRole('button', { name: 'Browse all companies ↗' }).click();
      await expect(page.getByRole('button', { name: 'All companies' })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#company-query')).toBeFocused();
      await revealAll(page, 3);

      await page.locator('#company-query').fill('Acme'); await page.locator('#company-query').press('Enter');
      await page.getByRole('link', { name: 'Request this company +' }).click();
      await expect(page.locator('#request-query')).toHaveValue('Acme');
    });

    test('an empty catalogue offers a request without a search sentence', async ({ page }) => {
      await readerApi(page, { 'GET /companies': { items: [], nextCursor: null } });
      await page.goto('/companies');
      await expect(page.locator('.empty-state h2')).toHaveText('Not in our edition. Yet.');
      await expect(page.locator('.empty-state p')).toHaveCount(0);
      await expect(page.locator('.empty-state').getByRole('link', { name: 'Request a company +' })).toHaveAttribute('href', '/#request');
    });

    test('a follow from a report and an accepted request appear when the reader comes back', async ({ page }) => {
      await readerApi(page);
      await page.goto('/companies');
      const filters = page.getByRole('group', { name: 'Company filters' });
      await filters.getByRole('button', { name: 'Followed' }).click();
      await revealAll(page, 1);
      // In-app navigation keeps the catalogue mounted with its Followed view.
      await page.evaluate(() => { history.pushState(null, '', '/companies/library'); dispatchEvent(new PopStateEvent('popstate')); });
      await page.locator('#company-page').getByRole('button', { name: 'Follow Test Library', exact: true }).click();
      await expect(page.locator('#company-page').getByRole('button', { name: 'Unfollow Test Library', exact: true })).toBeEnabled();
      await page.getByRole('link', { name: 'Companies', exact: true }).click();
      await filters.getByRole('button', { name: 'Followed' }).click();
      await revealAll(page, 2);
      await expect(page.locator('#company-count')).toHaveText('2 companies');
      await expect(row(page, 'library')).toHaveCount(1);

      await filters.getByRole('button', { name: /^Requested/ }).click();
      await revealAll(page, 1);
      await page.getByRole('link', { name: 'Request a company +' }).first().click();
      await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click();
      await page.locator('#accept-company').click();
      await expect(page.locator('#accept-company')).toHaveCount(0);
      await page.getByRole('link', { name: 'Companies', exact: true }).click();
      await expect(filters.getByRole('button', { name: /^Requested/ })).toHaveText('Requested (2)');
      await revealAll(page, 2);
      await expect(page.locator('#company-count')).toHaveText('2 companies');
      await expect(page.locator('#company-scroll-status')).toContainText('All your requested companies.');
    });

    test('while the request list is read again, the Requested view shows no count and no end line', async ({ page }) => {
      let hold = null;
      await readerApi(page, { 'GET /company-requests': async () => { if (hold) await hold.promise; return { items: [accepted('meridian', 'standard')] }; } });
      await page.goto('/companies');
      const requested = page.getByRole('group', { name: 'Company filters' }).getByRole('button', { name: /^Requested/ });
      await requested.click();
      await revealAll(page, 1);
      await expect(page.locator('#company-count')).toHaveText('1 company');
      await page.evaluate(() => { history.pushState(null, '', '/companies/library'); dispatchEvent(new PopStateEvent('popstate')); });
      await expect(page.locator('#company-page')).toBeVisible();
      let release; hold = { promise: new Promise(resolve => { release = resolve; }) };
      await page.getByRole('link', { name: 'Companies', exact: true }).click();
      await expect(page.locator('#companies-page')).toBeVisible();
      await page.waitForTimeout(300);
      await expect(page.locator('#company-count')).toHaveCount(0);
      await expect(page.locator('#company-scroll-status')).not.toContainText('All your requested companies.');
      await expect(requested).toHaveText('Requested');
      release();
      await expect(page.locator('#company-count')).toHaveText('1 company');
      await expect(requested).toHaveText('Requested (1)');
      await expect(page.locator('#company-scroll-status')).toContainText('All your requested companies.');
    });

    test('a failed request list shows a notice and does not claim the reader has no requests', async ({ page }) => {
      await readerApi(page, { 'GET /company-requests': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } } });
      await page.goto('/companies');
      await page.locator('#company-query').fill('zzzz'); await page.locator('#company-query').press('Enter');
      await expect(page.getByText('Company requests are unavailable right now. Please try again later.')).toBeVisible();
      const requested = page.getByRole('group', { name: 'Company filters' }).getByRole('button', { name: 'Requested' });
      await expect(requested).toHaveText('Requested');
      await requested.click();
      await expect(page.locator('.empty-state h2')).toHaveText('No requested companies match.');
    });

    test('without full access Prioritize opens the membership page; without the capability the account views are hidden', async ({ page }) => {
      let reading = reader({ access: access.freePeriodEnded });
      const calls = await readerApi(page, { 'GET /session': () => reading });
      await page.goto('/companies');
      await row(page, 'meridian').getByRole('button', { name: 'Request higher priority for Meridian' }).click();
      await expect(page).toHaveURL(/\/#membership$/);
      await expect(page.locator('#membership-page')).toBeVisible();
      expect(calls.some(call => call.key.startsWith('POST /account/companies'))).toBe(false);

      reading = reader({ capabilities: { ...capabilities, follows: false, companyRequests: false } });
      await page.goto('/companies');
      await expect(row(page, 'meridian')).toHaveCount(1);
      await expect(page.getByRole('group', { name: 'Company filters' }).getByRole('button')).toHaveText(['All companies']);
      await expect(page.locator('.follow-company')).toHaveCount(0);
    });

    test('while Plus is not on sale only readers who can request priority are offered it', async ({ page }) => {
      let reading = { ...reader({ access: access.freePeriodEnded }), plusOnSale: false };
      await readerApi(page, { 'GET /session': () => reading });
      const prioritize = row(page, 'meridian').getByRole('button', { name: 'Request higher priority for Meridian' });
      await page.goto('/companies');
      await expect(row(page, 'meridian').locator('.follow-company')).toBeVisible();
      await expect(prioritize).toHaveCount(0);
      reading = { ...reader({ access: access.openEnded }), plusOnSale: false };
      await page.goto('about:blank'); await page.goto('/companies');
      await expect(prioritize).toBeVisible();
      reading = session({ user: null, serverTime: now, capabilities, plusOnSale: false });
      await page.goto('about:blank'); await page.goto('/companies');
      await prioritize.click();
      await expect(page.locator('#sign-in-reason')).toHaveText('Sign in to request priority for this company.');
      await expect(page.locator('#sign-in-free-week')).toHaveCount(0);
    });

    test('signed out, every view and Follow are offered as in the mockup', async ({ page }) => {
      const calls = await readerApi(page, { 'GET /session': session({ user: null, serverTime: now, capabilities }) });
      await page.goto('/companies');
      await revealAll(page, 3);
      const filters = page.getByRole('group', { name: 'Company filters' });
      await expect(filters.getByRole('button')).toHaveText(['All companies', 'Followed', 'Requested']);
      await expect(page.locator('.follow-company')).toHaveText(['+ Follow', '+ Follow', '+ Follow']);
      await row(page, 'northline').getByRole('button', { name: 'Follow Northline', exact: true }).click();
      await expect(page.locator('#sign-in-reason')).toHaveText('Follow companies and keep them in your edition.');
      await page.keyboard.press('Escape');
      await row(page, 'meridian').getByRole('button', { name: 'Request higher priority for Meridian' }).click();
      await expect(page.locator('#sign-in-reason')).toHaveText('Sign in to request priority for this company.');
      await expect(page.locator('#sign-in-free-week')).toHaveText('Your first week of full access is free. No card required.');
      await page.keyboard.press('Escape');
      // Sign-in from Settings carries the default reason, not the last action's.
      await page.locator('#account-open').click();
      await page.locator('#settings-dialog').getByRole('button', { name: 'Sign in ↗', exact: true }).click();
      await expect(page.locator('#sign-in-reason')).toHaveText('Sign in for your first free week, saved searches and followed companies.');
      await page.keyboard.press('Escape');
      await filters.getByRole('button', { name: 'Followed' }).click();
      await expect(page.locator('.empty-state h2')).toHaveText('Your companies start here.');
      await filters.getByRole('button', { name: 'Requested' }).click();
      await expect(page.locator('.empty-state h2')).toHaveText('Every edition needs its sources.');
      await expect(page.locator('.empty-state').getByRole('link', { name: 'Request a company +' })).toBeVisible();
      // A guest has no requests, so a search does not change that.
      await page.locator('#company-query').fill('zzzz'); await page.locator('#company-query').press('Enter');
      await expect(page.locator('.empty-state h2')).toHaveText('Every edition needs its sources.');
      // The report's Follow asks to sign in too.
      await page.evaluate(() => { history.pushState(null, '', '/companies/library'); dispatchEvent(new PopStateEvent('popstate')); });
      await page.locator('#company-page').getByRole('button', { name: 'Follow Test Library', exact: true }).click();
      await expect(page.locator('#sign-in-reason')).toHaveText('Follow companies and keep them in your edition.');
      expect(calls.some(call => call.key === 'GET /account/companies' || call.key.startsWith('PATCH /follows'))).toBe(false);
    });
  });
}

/** The catalogue for a signed-out reader whose sign-in leads to `next`. */
async function visitorApi(page, { next = reader(), ...overrides } = {}) {
  let current = session({ user: null, serverTime: now, capabilities });
  const calls = await readerApi(page, { 'GET /session': () => current,
    'POST /auth/session': () => { current = { ...next, csrfToken: 'account-csrf' }; return {}; }, ...overrides });
  await page.goto('/companies'); await revealAll(page, 3);
  return { calls, changes: () => calls.filter(call => call.key.startsWith('PATCH /follows') || call.key.endsWith('/priority')) };
}
const confirmation = page => page.locator('#confirmation[role=status]');
const followButton = (page, id, name) => row(page, id).getByRole('button', { name, exact: true });
const plainSignIn = 'You’re signed in. Your edition is ready.';

test('Follow pressed signed out is carried out once after the sign-in, for that company, and said', async ({ page }) => {
  const { calls, changes } = await visitorApi(page);
  await followButton(page, 'library', 'Follow Test Library').click();
  await signInWithCode(page);
  await expect(confirmation(page)).toHaveText('You’re signed in. You’re following Test Library.');
  const followed = followButton(page, 'library', 'Unfollow Test Library');
  await expect(followed).toHaveAttribute('aria-pressed', 'true'); await expect(followed).toBeFocused();
  await expect(followButton(page, 'meridian', 'Follow Meridian')).toBeVisible();
  expect(changes().map(call => [call.key, call.body.followed])).toEqual([['PATCH /follows/library', true]]);
  // Another read of the session does not repeat it, also after the reader has taken it back.
  await followed.click(); await expect(followButton(page, 'library', 'Follow Test Library')).toBeEnabled();
  const reads = () => calls.filter(call => call.key === 'GET /session').length, before = reads();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(reads).toBe(before + 1); await expect(followButton(page, 'library', 'Follow Test Library')).not.toHaveAttribute('aria-disabled', 'true');
  expect(changes()).toHaveLength(2);
});

for (const asked of [false, true]) test(`a sign-in that created an account says so${asked ? ' before what it did' : ''}`, async ({ page }) => {
  let current = session({ user: null, serverTime: now, capabilities });
  await visitorApi(page, { 'GET /session': () => current, 'POST /auth/session': () => { current = { ...reader(), csrfToken: 'account-csrf' }; return { status: 201, body: {} }; } });
  if (asked) await followButton(page, 'library', 'Follow Test Library').click(); else await page.locator('#header-sign-in').click();
  await signInWithCode(page);
  await expect(confirmation(page)).toHaveText(`This address had no account, so we created a new one. ${asked ? 'You’re signed in. You’re following Test Library.' : plainSignIn}`);
});

test('a company the account already follows stays followed', async ({ page }) => {
  const { changes } = await visitorApi(page);
  await followButton(page, 'northline', 'Follow Northline').click();
  await signInWithCode(page);
  await expect(confirmation(page)).toHaveText('You’re signed in. You’re following Northline.');
  await expect(followButton(page, 'northline', 'Unfollow Northline')).toBeVisible();
  expect(changes()).toHaveLength(0);
});

test('Prioritize pressed signed out is carried out once after the sign-in and said', async ({ page }) => {
  const { changes } = await visitorApi(page);
  await followButton(page, 'meridian', 'Request higher priority for Meridian').click();
  await signInWithCode(page);
  await expect(confirmation(page)).toHaveText('You’re signed in. Priority requested for Meridian.');
  await expect(followButton(page, 'meridian', 'Priority already requested for Meridian')).toBeFocused();
  expect(changes().map(call => call.key)).toEqual(['POST /account/companies/meridian/priority']);
});

// The account's saved language differs from the page's, so the page reads its session again right after the sign-in.
const inGerman = { next: reader({ capabilities: { ...capabilities, preferences: true } }),
  'GET /preferences': { accountId: 'reader', revision: 1, interfaceLocale: 'de', supportedInterfaceLocales: ['en', 'de', 'fr', 'it', 'es'], defaultInterfaceLocale: 'en', resolvedInterfaceLocale: 'de' } };
for (const [name, held, answer] of [
  ['the list of requests', 'GET /company-requests', { items: [accepted('meridian', 'standard')] }],
  ['the priority request', 'POST /account/companies/meridian/priority', { request: accepted('meridian', 'premium') }],
  ['the follow', 'PATCH /follows/library', { accountId: 'reader', revision: 2, items: ['northline', 'library'].map(companyId => ({ companyId, followedAt: now })), invalidatedSearchIds: [] }],
]) test(`a session check that cancels ${name} after the sign-in does not lose what was pressed`, async ({ page }) => {
  const follow = held.startsWith('PATCH'), write = !held.startsWith('GET');
  let calls = [], first = true, release; const cancelled = new Promise(resolve => { release = resolve; });
  const count = key => calls.filter(call => call.key === key).length;
  const api = await visitorApi(page, { ...inGerman,
    // The saved language arrives while the held request is under way.
    'GET /preferences': async () => { await expect.poll(() => count(held)).toBeGreaterThan(0); return inGerman['GET /preferences']; },
    [held]: async () => { if (first) { first = false; await cancelled; } return answer; } });
  calls = api.calls;
  await (follow ? followButton(page, 'library', 'Follow Test Library') : followButton(page, 'meridian', 'Request higher priority for Meridian')).click();
  await signInWithCode(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(confirmation(page)).toHaveText(follow ? 'Du bist angemeldet. Du folgst Test Library.' : 'Du bist angemeldet. Priorität für Meridian angefragt.');
  release();
  // The cancelled write never reached the server here, so it is sent once more, and only once.
  expect(api.changes()).toHaveLength(write ? 2 : 1);
});

for (const first of ['company', 'session']) test(`priority pressed on a report survives a change of language when the ${first} is read again first`, async ({ page }) => {
  let calls = [], held = true, german = false, end; const ended = new Promise(resolve => { end = resolve; });
  const count = key => calls.filter(call => call.key === key).length, priority = 'POST /account/companies/meridian/priority';
  // The first list, or the first priority request, is still under way when the language changes.
  const interrupted = first === 'company' ? 'GET /company-requests' : priority, answers = {};
  const answered = Object.fromEntries(['company', 'session'].map(name => [name, new Promise(resolve => { answers[name] = resolve; })]));
  const api = await visitorApi(page, { ...inGerman, 'GET /companies/meridian': meridian, 'GET /companies/meridian/report': pendingCompanyReport('meridian'),
    'GET /preferences': async () => { await expect.poll(() => count(interrupted)).toBeGreaterThan(0); german = true; return inGerman['GET /preferences']; },
    ...(first === 'company' ? { 'GET /company-requests': async () => { if (held) { held = false; await ended; } return { items: [accepted('meridian', 'standard')] }; } }
      : { [priority]: async () => { if (held) { held = false; await ended; } else await answered.company; return { request: accepted('meridian', 'premium') }; } }) });
  calls = api.calls;
  for (const [name, path] of [['company', 'companies/meridian'], ['session', 'session']]) await page.route(`**/api/v1/${path}`, async route => {
    if (german) {
      if (name !== first) await answered[first];
      // The page takes the answer in before the other one goes out.
      page.waitForResponse(`**/api/v1/${path}`).then(() => setTimeout(answers[name], 100), () => {});
    }
    return route.fallback();
  });
  await openReport(page, 'meridian');
  await page.getByRole('button', { name: 'Request priority', exact: true }).click();
  await signInWithCode(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(confirmation(page)).toHaveText('Du bist angemeldet. Priorität für Meridian angefragt.');
  end();
  expect(count(priority)).toBe(first === 'company' ? 1 : 2);
});

test('a priority request made while the one from before the sign-in waits replaces it', async ({ page }) => {
  let release; const list = new Promise(resolve => { release = resolve; });
  const waiting = { ...library, coverage: { state: 'requested' }, setup: { state: 'queued', updatedAt: now } };
  const { changes } = await visitorApi(page, { 'GET /companies': { items: [meridian, northline, waiting], nextCursor: null },
    'GET /company-requests': async () => { await list; return { items: [accepted('meridian', 'standard')] }; },
    'POST /account/companies/library/priority': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } } });
  await followButton(page, 'meridian', 'Request higher priority for Meridian').click();
  await signInWithCode(page); await expect(page.locator('#account-open .account-initials')).toBeVisible();
  await followButton(page, 'library', 'Request higher priority for Test Library').click();
  await expect(confirmation(page)).toHaveText(plainSignIn);
  await expect(page.locator('.follow-notice')).not.toBeEmpty();
  release();
  await expect(page.getByRole('group', { name: 'Company filters' }).getByRole('button', { name: 'Requested (1)' })).toBeVisible();
  await page.waitForTimeout(200); // Time for a second request to arrive, if there were one.
  expect(changes().map(call => call.key)).toEqual(['POST /account/companies/library/priority']);
});

test('Prioritize pressed signed out by an account without that access says so and asks for nothing', async ({ page }) => {
  const { changes } = await visitorApi(page, { next: reader({ access: access.freePeriodEnded }) });
  await followButton(page, 'meridian', 'Request higher priority for Meridian').click();
  await signInWithCode(page);
  await expect(confirmation(page)).toHaveText('You’re signed in. Your access does not include priority for companies.');
  await expect(page).toHaveURL(/\/companies$/);
  expect(changes()).toHaveLength(0);
});

test('a follow the server refuses after the sign-in is not said to be done and is not repeated', async ({ page }) => {
  const { changes } = await visitorApi(page, { 'PATCH /follows/library': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } } });
  await followButton(page, 'library', 'Follow Test Library').click();
  await signInWithCode(page);
  await expect(page.locator('.follow-notice')).toContainText('The follow change could not be confirmed.');
  await expect(confirmation(page)).toHaveText(plainSignIn);
  await page.getByRole('button', { name: 'Reload follows' }).click();
  await expect(page.locator('.follow-notice')).toHaveCount(0); await expect(followButton(page, 'library', 'Follow Test Library')).toBeEnabled();
  expect(changes()).toHaveLength(1);
});

for (const [name, leave] of [
  ['closed the dialog', async page => {
    await page.keyboard.press('Escape'); await expect(page.locator('#sign-in-dialog')).toBeHidden();
    await page.locator('#header-sign-in').click(); await enterSignInCode(page);
  }],
  ['left the page', async page => {
    await page.evaluate(() => { history.pushState(null, '', '/companies/library'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.locator('#company-page')).toBeAttached(); await enterSignInCode(page);
  }],
]) test(`a Follow pressed signed out is forgotten once the reader ${name}`, async ({ page }) => {
  const { calls, changes } = await visitorApi(page);
  await followButton(page, 'library', 'Follow Test Library').click();
  await requestSignInCode(page);
  await leave(page);
  await expect(confirmation(page)).toHaveText(plainSignIn);
  await expect.poll(() => calls.some(call => call.key === 'GET /follows')).toBe(true);
  await expect(page.getByRole('button', { name: 'Follow Test Library', exact: true })).not.toHaveAttribute('aria-disabled', 'true');
  expect(changes()).toHaveLength(0);
});

test('a Follow pressed signed out is never carried out for another account', async ({ page }) => {
  const other = { id: 'other', email: 'other@example.test' };
  const { calls, changes } = await visitorApi(page, { next: reader({ user: other }), 'GET /follows': { accountId: 'other', revision: 0, items: [], invalidatedSearchIds: [] } });
  await followButton(page, 'library', 'Follow Test Library').click();
  const shown = await watchConfirmations(page);
  await signInWithCode(page);
  await expect(page.locator('#account-open .account-initials')).toHaveText('OT');
  await expect.poll(() => calls.some(call => call.key === 'GET /follows')).toBe(true);
  await expect(followButton(page, 'library', 'Follow Test Library')).not.toHaveAttribute('aria-disabled', 'true');
  expect(await shown()).toEqual([]);
  expect(changes()).toHaveLength(0);
});

const openReport = (page, id) => page.evaluate(id => { history.pushState(null, '', `/companies/${id}`); dispatchEvent(new PopStateEvent('popstate')); }, id);
const noReport = { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };

for (const width of [1411, 390]) test(`the page of a company being added offers priority to its requester at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const calls = await readerApi(page, { 'GET /companies/meridian': { id: 'meridian', name: 'Meridian', coverage: { state: 'being_added' } }, 'GET /companies/meridian/report': noReport,
    'GET /companies/library/report': noReport });
  await page.goto('/companies'); await openReport(page, 'meridian');
  const header = page.locator('.report-header-actions'), pending = page.locator('.report-pending');
  await expect(header.getByRole('button')).toHaveText(['+ Follow', 'Request priority ↑']);
  await expect(pending.getByRole('button')).toHaveText('Request higher priority ↑');
  expect(await fits(page)).toBe(true);
  await pending.getByRole('button', { name: 'Request higher priority' }).press('Enter');
  for (const button of [header.getByRole('button', { name: 'Priority requested' }), pending.getByRole('button', { name: 'Priority requested' })]) {
    await expect(button).toHaveText('Priority requested ✓'); await expect(button).toHaveAttribute('aria-disabled', 'true');
    await button.click({ force: true });
  }
  await expect(header.getByRole('button', { name: 'Unfollow Meridian' })).toBeVisible();
  expect(calls.filter(call => call.key.endsWith('/priority')).map(call => call.key)).toEqual(['POST /account/companies/meridian/priority']);
  // The grant is the account's, so the page shows it again when it is opened again; a monitored company offers none.
  await openReport(page, 'library'); await expect(page.locator('#company-page h1')).toHaveText('Test Library');
  await expect(page.locator('#company-page').getByRole('button', { name: /priority/i })).toHaveCount(0);
  await openReport(page, 'meridian'); await expect(header).toContainText('Priority requested ✓');
});

test('a priority request that fails on the report says so there', async ({ page }) => {
  await readerApi(page, { 'GET /companies/meridian': meridian, 'GET /companies/meridian/report': pendingCompanyReport('meridian'),
    'POST /account/companies/meridian/priority': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } } });
  await page.goto('/companies'); await openReport(page, 'meridian');
  await page.getByRole('button', { name: 'Request priority', exact: true }).click();
  await expect(page.locator('#company-page .follow-notice')).not.toBeEmpty();
  await expect(page.getByRole('button', { name: 'Request priority', exact: true })).not.toHaveAttribute('aria-disabled', 'true');
});

test('priority pressed signed out on a report is carried out there after the sign-in', async ({ page }) => {
  const { changes } = await visitorApi(page, { 'GET /companies/meridian': meridian, 'GET /companies/meridian/report': pendingCompanyReport('meridian') });
  await openReport(page, 'meridian');
  await page.getByRole('button', { name: 'Request priority', exact: true }).click();
  await signInWithCode(page);
  await expect(confirmation(page)).toHaveText('You’re signed in. Priority requested for Meridian.');
  await expect(page.locator('.report-header-actions')).toContainText('Priority requested ✓');
  expect(changes()).toHaveLength(1);
});

const lookUp = async page => {
  await page.goto('/#request');
  await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click();
};
const listedCandidate = setup => ({ request: companyRequest({ companyId: 'library',
  candidate: { id: 'preview', name: 'Test Library', coverage: { state: 'requested' }, setup } }) });

test('the headline of the request page stays in one line on a narrow phone in every language', async ({ page }) => {
  await readerApi(page);
  for (const width of [360, 375]) for (const path of ['/#request', '/de/#request', '/fr/#request', '/it/#request', '/es/#request']) {
    await page.setViewportSize({ width, height: 800 }); await page.goto('about:blank'); await page.goto(path);
    const heading = page.locator('#request-page h1'); await expect(heading).toBeVisible();
    const lines = await heading.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); return new Set([...range.getClientRects()].map(rect => rect.top)).size; });
    expect(lines, `${path} at ${width}`).toBe(1); expect(await fits(page), `${path} at ${width}`).toBe(true);
  }
});

test('Follow and Prioritize do nothing until the session is known, then act for the signed-in reader', async ({ page }) => {
  let answer;
  const calls = await readerApi(page, { 'GET /session': () => new Promise(resolve => { answer = resolve; }),
    'GET /companies/meridian': { id: 'meridian', name: 'Meridian', coverage: { state: 'being_added' } }, 'GET /companies/meridian/report': noReport });
  const signIn = page.locator('#sign-in-dialog');
  for (const [path, open] of [['/companies', () => row(page, 'meridian').getByRole('button')], ['/companies/library', () => page.locator('#company-page').getByRole('button', { name: 'Follow Test Library', exact: true })],
    ['/companies/meridian', () => page.locator('.report-header-actions, .report-pending').getByRole('button')]]) {
    await page.goto('about:blank'); answer = undefined; await page.goto(path);
    await expect.poll(() => typeof answer).toBe('function');
    if (path === '/companies') await revealAll(page, 1);
    const buttons = open(); await expect(buttons.last()).toBeVisible();
    if (path === '/companies/meridian') await expect(buttons).toHaveText(['+ Follow', 'Request priority ↑', 'Request higher priority ↑']);
    for (const button of await buttons.all()) {
      await expect(button).toHaveAttribute('aria-disabled', 'true'); await expect(button).toHaveAttribute('aria-busy', 'true');
      await button.click({ force: true });
    }
    await expect(signIn).toBeHidden();
    answer(reader());
    await expect(buttons.last()).not.toHaveAttribute('aria-disabled', 'true'); await expect(signIn).toBeHidden();
    expect(calls.some(call => call.key.startsWith('PATCH /follows') || call.key.endsWith('/priority'))).toBe(false);
  }
});

test('a lead sent before the session arrives is looked up once, or asks a guest to sign in; editing or leaving takes it back', async ({ page }) => {
  let answer;
  const calls = await readerApi(page, { 'GET /session': () => new Promise(resolve => { answer = resolve; }), 'POST /company-requests': { request: companyRequest() } });
  const lookups = () => calls.filter(call => call.key === 'POST /company-requests').length;
  const status = page.locator('#request-status'), button = page.getByRole('button', { name: 'Find company' });
  const signIn = page.locator('#sign-in-dialog'), signedIn = page.locator('#account-open .account-initials');
  const press = async () => { await page.goto('about:blank'); answer = undefined; await page.goto('/#request'); await expect.poll(() => typeof answer).toBe('function');
    await page.locator('#request-query').fill('Library'); await button.click();
    await expect(status).toHaveText('Waiting for the connection. Your text is kept.'); await expect(button).toHaveAttribute('aria-busy', 'true'); };

  await press(); await button.click();
  expect(lookups()).toBe(0); await expect(signIn).toBeHidden();
  answer(reader());
  await expect(page.getByRole('heading', { name: 'Test Library' })).toBeFocused();
  expect(lookups()).toBe(1); await expect(signIn).toBeHidden();

  await press(); await page.locator('#request-query').fill('Library, London');
  await expect(status).toHaveText(''); await expect(button).not.toHaveAttribute('aria-busy');
  answer(reader()); await expect(signedIn).toBeVisible();
  await expect(page.locator('#request-query')).toHaveValue('Library, London');

  await press(); await page.getByRole('link', { name: 'Companies', exact: true }).click();
  answer(reader()); await expect(signedIn).toBeVisible();
  await page.goBack(); await expect(page.locator('#request-query')).toHaveValue('Library');
  expect(lookups()).toBe(1);

  await press(); answer(session({ user: null }));
  await expect(page.locator('#sign-in-reason')).toHaveText('Sign in to request a company. Your lead stays here.');
  await expect(page.locator('#request-query')).toHaveValue('Library');
  expect(lookups()).toBe(1);
});

test('the outcome of a search or filter is announced once', async ({ page }) => {
  await readerApi(page, { 'GET /companies': call => {
    const query = call.url.searchParams.get('q') || '', cursor = call.url.searchParams.get('cursor');
    if (query === 'nobody') return { items: [], nextCursor: null, total: 0 };
    if (query === 'library') return { items: [library], nextCursor: null, total: 1 };
    return cursor ? { items: [library], nextCursor: null, total: 3 } : { items: [meridian, northline], nextCursor: 'rest', total: 3 };
  } });
  const outcome = page.locator('#company-outcome'), find = async text => { await page.locator('#company-query').fill(text); await page.locator('#company-query').press('Enter'); };
  await page.goto('/companies'); await revealAll(page, 3); await expect(outcome).toHaveRole('status'); await expect(outcome).toHaveText('');
  await find('library'); await expect(outcome).toHaveText('1 company');
  await find('nobody'); await expect(outcome).toHaveText('Not in our edition. Yet.');
  await find(''); await expect(outcome).toHaveText('3 companies');
  await revealAll(page, 3); await expect(outcome).toHaveText('3 companies');
  await page.getByRole('button', { name: 'Followed', exact: true }).click(); await expect(outcome).toHaveText('1 company');
});

test('looking up a monitored company opens its page and leaves no request', async ({ page }) => {
  const calls = await readerApi(page, {
    'POST /company-requests': listedCandidate(monitored),
    'DELETE /company-requests/request-1': {},
  });
  await lookUp(page);
  await expect(page.locator('#request-content .eyebrow')).toHaveText('Already in our catalogue');
  await expect(page.locator('#request-content .status')).toHaveText('Monitoring');
  await expect(page.locator('#step-confirm')).toHaveClass('active');
  await expect(page.locator('#accept-company')).toHaveCount(0);
  await page.getByRole('button', { name: 'See company coverage ↗' }).click();
  await expect(page).toHaveURL(/\/companies\/library$/u);
  await expect.poll(() => calls.filter(call => call.key === 'DELETE /company-requests/request-1').length).toBe(1);
  expect(calls.some(call => call.key.endsWith('/accept'))).toBe(false);
});

for (const fullAccess of [true, false]) {
  test(`looking up a listed company that is being set up ${fullAccess ? 'requests its priority' : 'opens the membership page without full access'}`, async ({ page }) => {
    const calls = await readerApi(page, {
      'GET /session': reader({ access: { ...session().access, fullAccess } }),
      'POST /company-requests': listedCandidate({ state: 'in_progress', updatedAt: now }),
      'POST /company-requests/request-1/accept': { request: { ...accepted('library', 'premium'), id: 'request-1', candidate: { id: 'preview', name: 'Test Library', coverage: { state: 'requested' } } } },
    });
    await lookUp(page);
    await page.getByRole('button', { name: 'Yes, request priority ↗' }).click();
    if (fullAccess) {
      await expect(page.locator('#request-content')).toContainText('Priority request · Your request gets priority.');
      // The company may have jobs already, so nothing is said about when they will appear.
      await expect(page.locator('#request-content')).not.toContainText(/We review requests|Jobs will appear/u);
    }
    else await expect(page).toHaveURL(/#membership$/u);
    expect(calls.some(call => call.key.endsWith('/accept'))).toBe(fullAccess);
  });
}

test('a confirmed request ends on the list, keeps its three steps in columns on a phone and leads to the Requested view', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await readerApi(page, {
    'POST /company-requests': { request: companyRequest() },
    'POST /company-requests/request-1/accept': { request: { ...accepted('meridian', 'standard'), id: 'request-1', candidate: { id: 'preview', name: 'Meridian', coverage: { state: 'being_added' } } } },
  });
  // An earlier catalogue search must not narrow the view that "Track your request" opens.
  await page.goto('/companies');
  await page.locator('#company-query').fill('Northline'); await page.locator('#company-query').press('Enter');
  await expect(row(page, 'northline')).toHaveCount(1);
  await expect(row(page, 'meridian')).toHaveCount(0);
  await page.getByRole('link', { name: 'Request a company +' }).first().click();
  await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click();
  await expect(page.locator('#request-status')).toHaveText('Company found: Test Library');
  await expect(page.getByRole('heading', { name: 'Test Library' })).toBeFocused();
  await page.getByRole('button', { name: 'Yes, that’s the one ↗' }).click();
  await expect(page.locator('.success-stamp')).toHaveText('On the list.');
  await expect(page.getByRole('heading', { name: 'Meridian is being added.' })).toBeFocused();
  await expect(page.locator('#request-status')).toHaveText('Meridian is being added.');
  await expect(page.locator('#request-content')).toContainText('We review requests one by one. For now, only people who requested this company can see it.');
  await expect(page.locator('#request-content')).toContainText('Jobs will appear once we start checking the company’s career page.');
  await expect(page.locator('#request-content .status')).toHaveText('Being added');
  await expect(page.locator('#request-content .status-note')).toHaveText('Standard request');
  await expect(page.locator('#step-add')).toHaveClass('active');
  const tops = await page.locator('.request-steps li').evaluateAll(steps => steps.map(step => step.getBoundingClientRect().top));
  expect(new Set(tops).size).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'Track your request' }).click();
  await expect(page.getByRole('group', { name: 'Company filters' }).getByRole('button', { name: /^Requested/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#company-query')).toHaveValue('');
  await expect(row(page, 'meridian')).toHaveCount(1);
  // The finished request is over: the page starts again with an empty form.
  await page.getByRole('link', { name: 'Request a company +' }).first().click();
  await expect(page.locator('#request-query')).toHaveValue('');
});

test('a lookup interrupted by leaving the page resumes on return with the same request', async ({ page }) => {
  let done = false;
  const calls = await readerApi(page, {
    'POST /company-requests': { httpStatus: 202, body: { request: companyRequest({ status: 'pending' }), task: task('lookup', 'pending', null, 'company_resolution') } },
    'GET /tasks/lookup': () => done ? task('lookup', 'succeeded', { request: companyRequest() }, 'company_resolution') : task('lookup', 'pending', null, 'company_resolution'),
  });
  await lookUp(page);
  await expect(page.locator('#request-status')).toHaveText('Finding the company…');
  await expect.poll(() => calls.some(call => call.key === 'GET /tasks/lookup')).toBe(true);
  await page.getByRole('link', { name: 'Companies', exact: true }).click();
  await expect(page.locator('#request-page')).toBeHidden();
  done = true;
  await page.getByRole('link', { name: 'Request a company +' }).first().click();
  await expect(page.getByRole('heading', { name: 'Test Library' })).toBeVisible();
  expect(calls.filter(call => call.key === 'POST /company-requests')).toHaveLength(1);
});

test('details that fail to send stay in the field, within what the server accepts', async ({ page }) => {
  const lead = 'L'.repeat(200); let attempts = 0;
  const calls = await readerApi(page, { 'POST /company-requests': () => ++attempts === 2
    ? { status: 503, body: { error: { code: 'unavailable', message: 'Discovery is unavailable.' } } }
    : { request: attempts === 1 ? companyRequest({ input: lead, status: 'clarification', clarification: 'Which one?' }) : companyRequest({ id: 'request-2' }) } });
  await page.goto('/#request');
  await page.locator('#request-query').fill(lead); await page.getByRole('button', { name: 'Find company' }).click();
  const field = page.locator('#company-clarification');
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute('maxlength', '97');
  await field.fill('London'); await page.getByRole('button', { name: 'Continue ↗' }).click();
  await expect(page.locator('#request-status')).toContainText('Discovery is unavailable.');
  await expect(field).toHaveValue('London');
  await page.getByRole('button', { name: 'Continue ↗' }).click();
  await expect(page.getByRole('heading', { name: 'Test Library' })).toBeFocused();
  expect(calls.filter(call => call.key === 'POST /company-requests').at(-1).body.input).toBe(`${lead} — London`);
});

test('a refused link is explained in the reader\'s language, and the answer replaces it', async ({ page }) => {
  let attempts = 0;
  const calls = await readerApi(page, { 'POST /company-requests': () => ({ request: ++attempts === 1
    ? companyRequest({ input: 'http://library.example', status: 'clarification', reason: 'official_website_needed' }) : companyRequest({ id: 'request-2' }) }) });
  await page.goto('/de/#request');
  await page.locator('#request-query').fill('http://library.example'); await page.locator('#request-form button[type=submit]').click();
  await expect(page.locator('#request-content')).toContainText('Gib die offizielle Website des Unternehmens mit https:// ein.');
  await page.locator('#company-clarification').fill('https://library.example'); await page.locator('#clarification-form button[type=submit]').click();
  await expect(page.getByRole('heading', { name: 'Test Library' })).toBeFocused();
  expect(calls.filter(call => call.key === 'POST /company-requests').at(-1).body.input).toBe('https://library.example');
});

test('a website that does not confirm the company is not answered with "try its website"', async ({ page }) => {
  await readerApi(page, { 'POST /company-requests': ({ body }) => ({ request: companyRequest({ input: body.input, status: 'unresolved', ...(body.input === 'wrong.example' ? { inputWebsite: 'https://wrong.example' } : {}) }) }) });
  await page.goto('/#request');
  await page.locator('#request-query').fill('wrong.example'); await page.getByRole('button', { name: 'Find company' }).click();
  await expect(page.locator('#request-content')).toContainText('Check the address or try the company’s full name.');
  await page.getByRole('button', { name: 'Try another lead' }).click();
  await page.locator('#request-query').fill('Acme'); await page.getByRole('button', { name: 'Find company' }).click();
  await expect(page.locator('#request-content')).toContainText('Try its website or full name.');
});

// 00:00 UTC is 17:00 in Phoenix all year.
test.describe('spend limits', () => {
  test.use({ timezoneId: 'America/Phoenix' });
  for (const [reason, text] of [['research_limit_own', 'You have reached today’s limit for company requests. New requests are back at 17:00.'],
    ['research_limit_free', 'Today’s free company requests are used up. They are back at 17:00.'],
    ['research_limit_free_month', 'Free company requests have reached their limit for the last 32 days. Try again later.'],
    ['research_limit_day', 'Company research has reached today’s limit. Try again after 17:00.'],
    ['research_limit_month', 'Company research has reached Justup’s limit for the last 32 days. Try again in a few days; room returns each day at 00:00 UTC.']]) {
    test(`a lookup stopped by the ${reason} spend limit says when research resumes`, async ({ page }) => {
      let failed = false;
      await readerApi(page, {
        'POST /company-requests': { request: companyRequest({ status: 'pending', taskId: 'lookup-task' }), task: task('lookup-task', 'pending', null, 'company_resolution') },
        'GET /tasks/lookup-task': () => { failed = true; return { ...task('lookup-task', 'failed', null, 'company_resolution'),
          error: { code: 'company_research_limit', message: 'Company research has reached its spending limit.', retryable: false } }; },
        'GET /company-requests': () => ({ items: failed ? [companyRequest({ status: 'unresolved', taskId: 'lookup-task', previewRevision: 1, reason })] : [] }),
      });
      await page.goto('/#request');
      await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click();
      await expect(page.locator('#request-content')).toContainText(text);
      await expect(page.locator('#request-status')).toHaveText(`No confirmed match. ${text}`);
      await expect(page.getByRole('heading', { name: 'No confirmed match.' })).toBeFocused();
    });
  }
  test('a lookup a daily limit stopped on an earlier day names no time', async ({ page }) => {
    let failed = false;
    await readerApi(page, {
      'POST /company-requests': { request: companyRequest({ status: 'pending', taskId: 'lookup-task' }), task: task('lookup-task', 'pending', null, 'company_resolution') },
      'GET /tasks/lookup-task': () => { failed = true; return { ...task('lookup-task', 'failed', null, 'company_resolution'),
        error: { code: 'company_research_limit', message: 'Company research has reached its spending limit.', retryable: false } }; },
      'GET /company-requests': () => ({ items: failed ? [companyRequest({ status: 'unresolved', taskId: 'lookup-task', previewRevision: 1, reason: 'research_limit_day', reasonAt: '2026-01-05T23:00:00.000Z' })] : [] }),
    });
    await page.goto('/#request');
    await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click();
    await expect(page.locator('#request-content')).toContainText('This request reached a daily limit that has since been renewed. Try again.');
  });
});

test('a lookup that was interrupted says that it can be tried again now', async ({ page }) => {
  await readerApi(page, { 'POST /company-requests': { request: companyRequest({ status: 'unresolved', reason: 'research_interrupted' }) } });
  await page.goto('/#request'); await page.locator('#request-query').fill('Library'); await page.getByRole('button', { name: 'Find company' }).click();
  await expect(page.locator('#request-status')).toHaveText('No confirmed match. The search for this company was interrupted. You can try again now.');
});

test('while Plus is not on sale the request page names no Plus and leads to coverage without full access', async ({ page }) => {
  await readerApi(page, {
    'GET /session': { ...reader({ access: access.freePeriodEnded }), plusOnSale: false },
    'POST /company-requests': listedCandidate({ state: 'in_progress', updatedAt: now }),
    'DELETE /company-requests/request-1': {},
  });
  await page.goto('/#request');
  await expect(page.locator('#request-query')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(/Plus/);
  await lookUp(page);
  await expect(page.getByRole('button', { name: 'Yes, request priority ↗' })).toHaveCount(0);
  await page.getByRole('button', { name: 'See company coverage ↗' }).click();
  await expect(page).toHaveURL(/\/companies\/library$/u);
});

const requestList = page => page.getByRole('region', { name: 'Your company requests' });
const beingAdded = { ...accepted('newcomer', 'standard'), candidate: { ...company, id: 'newcomer', name: 'Newcomer', coverage: { state: 'being_added' } }, setup: undefined };
const listed = { ...accepted('meridian', 'standard'), candidate: meridian };

test('a confirmed request is deleted from the list after a question', async ({ page }) => {
  let items = [beingAdded, listed];
  const remove = id => () => { items = items.filter(item => item.id !== id); return { deleted: true }; };
  const calls = await readerApi(page, {
    'GET /company-requests': () => ({ items }),
    'DELETE /company-requests/request-newcomer': remove('request-newcomer'),
    'DELETE /company-requests/request-meridian': remove('request-meridian'),
  });
  const deletions = () => calls.filter(call => call.key.startsWith('DELETE /company-requests/')).map(call => call.key);
  await page.setViewportSize({ width: 390, height: 1000 });
  await page.goto('/#request');
  const open = requestList(page).getByRole('button', { name: 'Delete request: Newcomer', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Delete this request?' });
  await open.focus(); await page.keyboard.press('Enter');
  await expect(dialog).toHaveAccessibleDescription('Your request for Newcomer will be deleted. We’re still adding the company, so you’ll no longer see or follow it.');
  await expect(dialog.locator('.dialog-actions').getByRole('button', { name: 'Keep request' })).toBeFocused();
  expect(await fits(page)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0); await expect(open).toBeFocused();
  expect(deletions()).toEqual([]);

  const follows = calls.filter(call => call.key === 'GET /follows').length;
  await open.click(); await dialog.getByRole('button', { name: 'Delete request' }).click();
  await expect(page.locator('#confirmation')).toHaveText('Your request has been deleted.');
  await expect(open).toHaveCount(0);
  await expect(requestList(page).getByRole('heading', { name: 'Your company requests' })).toBeFocused();
  await expect.poll(() => calls.filter(call => call.key === 'GET /follows').length).toBeGreaterThan(follows);

  await requestList(page).getByRole('button', { name: 'Delete request: Meridian' }).click();
  await expect(dialog).toHaveAccessibleDescription('Your request for Meridian will be deleted. The company stays in the catalogue. If you follow it, you still will.');
  await dialog.getByRole('button', { name: 'Delete request' }).click();
  await expect(requestList(page)).toHaveCount(0);
  await expect(page.locator('#request-query')).toBeFocused();
  expect(deletions()).toEqual(['DELETE /company-requests/request-newcomer', 'DELETE /company-requests/request-meridian']);
});

test('a deletion that fails keeps the request and can be repeated; one already done counts as deleted', async ({ page }) => {
  let items = [{ ...beingAdded, scope: 'Research' }, { ...beingAdded, id: 'request-again' }], attempts = 0;
  await readerApi(page, {
    'GET /company-requests': () => ({ items }),
    'DELETE /company-requests/request-again': () => {
      if (++attempts === 1) return { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } };
      items = items.filter(item => item.id !== 'request-again');
      return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
    },
  });
  await page.goto('/#request');
  await requestList(page).getByRole('button', { name: 'Delete request: Newcomer', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete this request?' });
  await expect(dialog).toHaveAccessibleDescription('This request for Newcomer will be deleted. Your other request for it stays.');
  await dialog.getByRole('button', { name: 'Delete request' }).click();
  await expect(dialog.getByRole('status')).not.toBeEmpty();
  await expect(page.locator('.request-updates li')).toHaveCount(2);
  await expect(dialog.getByRole('button', { name: 'Delete request' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(requestList(page).getByRole('button', { name: /^Delete request:/ })).toHaveAccessibleName('Delete request: Newcomer, Research');
});

test('a session check that ends a deletion shows no error, and the question can be answered again', async ({ page }) => {
  let items = [beingAdded, { ...beingAdded, id: 'request-second' }, { ...beingAdded, id: 'request-third' }], attempts = 0;
  const calls = await readerApi(page, {
    'GET /company-requests': () => ({ items }),
    'DELETE /company-requests/request-newcomer': () => {
      if (++attempts === 1) return new Promise(() => {});
      items = items.filter(item => item.id !== 'request-newcomer');
      return { deleted: true };
    },
  });
  const count = key => calls.filter(call => call.key === key).length;
  await page.goto('/#request');
  await requestList(page).getByRole('button', { name: 'Delete request: Newcomer', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Delete this request?' }), confirm = dialog.getByRole('button', { name: 'Delete request' });
  await expect(dialog).toHaveAccessibleDescription('This request for Newcomer will be deleted. Your other requests for it stay.');
  await confirm.click();
  await expect(confirm).toHaveAttribute('aria-busy', 'true');
  await expect.poll(() => attempts).toBe(1);
  const sessions = count('GET /session');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => count('GET /session')).toBeGreaterThan(sessions);
  await expect(confirm).toHaveAttribute('aria-busy', 'false');
  await expect(dialog.getByRole('status')).toBeEmpty();
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#confirmation')).toHaveText('Your request has been deleted.');
  await expect(page.locator('.request-updates li')).toHaveCount(2);
  expect(attempts).toBe(2);
});

test('closing the question after a failed deletion reads the requests and follows again', async ({ page }) => {
  const calls = await readerApi(page, {
    'GET /company-requests': { items: [beingAdded] },
    'DELETE /company-requests/request-newcomer': { status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } },
  });
  const count = key => calls.filter(call => call.key === key).length;
  await page.goto('/#request');
  const open = requestList(page).getByRole('button', { name: 'Delete request: Newcomer', exact: true });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Delete this request?' });
  await dialog.getByRole('button', { name: 'Delete request' }).click();
  await expect(dialog.getByRole('status')).not.toBeEmpty();
  const requests = count('GET /company-requests'), follows = count('GET /follows');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => [count('GET /company-requests') > requests, count('GET /follows') > follows]).toEqual([true, true]);
  await open.click(); await expect(dialog).toBeVisible(); await expect(dialog.getByRole('status')).toBeEmpty();
});

test('returning to the browser tab keeps the followed companies that were loaded and the place among them', async ({ page }) => {
  const many = Array.from({ length: 16 }, (_, index) => ({ ...northline, id: `company-${index}`, name: `Company ${String(index).padStart(2, '0')}` }));
  const calls = await readerApi(page, { followed: many.map(item => item.id),
    'GET /account/companies': call => ({ accountId: 'reader', view: 'followed', total: many.length, ...call.url.searchParams.get('cursor') ? { items: many.slice(8), nextCursor: null } : { items: many.slice(0, 8), nextCursor: 'next' } }) });
  await page.goto('/companies'); await page.getByRole('button', { name: 'Followed', exact: true }).click(); await revealAll(page, 16, 20_000);
  const link = row(page, 'company-13').getByRole('link').first(); await link.focus();
  const place = await page.evaluate(() => scrollY), count = key => calls.filter(call => call.key === key).length;
  const follows = count('GET /follows'), pages = count('GET /account/companies');
  await page.evaluate(() => {
    window.fewest = 16; new MutationObserver(() => { window.fewest = Math.min(window.fewest, document.querySelectorAll('#company-list [data-company]').length); }).observe(document.querySelector('#companies-page'), { childList: true, subtree: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => count('GET /follows')).toBeGreaterThan(follows); await expect(page.locator('#session-private-surfaces')).not.toHaveAttribute('inert', '');
  await expect(row(page, 'company-13').getByRole('button').first()).toBeEnabled(); await expect(link).toBeFocused();
  expect(await page.evaluate(() => [window.fewest, scrollY])).toEqual([16, place]); expect(count('GET /account/companies')).toBe(pages);
});

test('another account never sees the follows that were kept for the previous one', async ({ page }) => {
  const other = { id: 'other', email: 'other@example.test' }; let account = 'reader', release; const held = new Promise(resolve => { release = resolve; });
  const snapshot = (accountId, companyId) => ({ accountId, revision: 1, items: [{ companyId, followedAt: now }], invalidatedSearchIds: [] });
  await readerApi(page, { 'GET /session': () => account === 'reader' ? reader() : reader({ user: other, csrfToken: 'other-csrf' }),
    'GET /follows': async () => { if (account === 'reader') return snapshot('reader', 'northline'); await held; return snapshot('other', 'library'); } });
  await page.goto('/companies'); await revealAll(page, 3);
  const pressed = id => row(page, id).locator('button[aria-pressed]');
  await expect(pressed('northline')).toHaveAttribute('aria-pressed', 'true');
  account = 'other'; await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(page.locator('#account-open .account-initials')).toHaveText('OT'); await revealAll(page, 3);
  await expect(pressed('northline')).toHaveAttribute('aria-pressed', 'false');
  release(); await expect(pressed('library')).toHaveAttribute('aria-pressed', 'true'); await expect(pressed('northline')).toHaveAttribute('aria-pressed', 'false');
});
