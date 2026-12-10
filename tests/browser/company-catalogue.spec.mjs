// Company catalogue: views, count, status rows, follow, priority, empty states and tail at desktop and 390px.
import { expect, test } from '@playwright/test';
import { access, company, mockApi, session } from './api-fixture.mjs';

const now = new Date().toISOString();
const monitored = { state: 'monitoring', updatedAt: now, verifiedAt: now, expiresAt: '2099-01-01T00:00:00.000Z' };
const northline = { id: 'northline', name: 'Northline', industry: 'Robotics & automation', coverage: { state: 'imported_snapshot' }, setup: monitored };
const meridian = { id: 'meridian', name: 'Meridian', industry: 'Developer tools', coverage: { state: 'requested' }, setup: { state: 'queued', updatedAt: now } };
const library = { ...company, industry: 'Libraries', setup: { state: 'blocked', updatedAt: null } };
const catalogue = [meridian, northline, library];
const capabilities = { search: true, companyRequests: true, follows: true, viewed: false, preferences: false, sse: false, hiddenMatchCounts: false };
const reader = (overrides = {}) => session({ serverTime: now, capabilities, ...overrides });
const follows = (ids, revision = 1) => ({ accountId: 'reader', revision, items: ids.map(companyId => ({ companyId, followedAt: now })), invalidatedSearchIds: [] });
const accepted = priority => ({ id: 'request-meridian', input: 'Meridian', status: 'accepted', candidate: null, previewRevision: 1, companyId: 'meridian', createdAt: '2026-12-06T08:00:00.000Z',
  setup: { companyId: 'meridian', revision: 1, state: 'queued', reason: 'operator_handoff_pending', nextAction: 'await_setup', updatedAt: now, priority } });

/** A signed-in reader who follows Northline and has a standard request for Meridian. */
async function readerApi(page, { followed = ['northline'], ...overrides } = {}) {
  let current = follows(followed);
  return mockApi(page, {
    'GET /session': reader(),
    'GET /follows': () => current,
    'PATCH /follows/northline': call => (current = follows(call.body.followed ? [...new Set([...current.items.map(item => item.companyId), 'northline'])] : current.items.map(item => item.companyId).filter(id => id !== 'northline'), current.revision + 1)),
    'GET /companies': call => ({ items: catalogue.filter(item => item.name.toLowerCase().includes((call.url.searchParams.get('q') || '').toLowerCase())), nextCursor: null }),
    'GET /account/companies': call => {
      const view = call.url.searchParams.get('view');
      const ids = view === 'followed' ? current.items.map(item => item.companyId) : ['meridian'];
      return { accountId: 'reader', view, items: catalogue.filter(item => ids.includes(item.id)), nextCursor: null };
    },
    'GET /company-requests': { items: [accepted('standard')] },
    'POST /account/companies/meridian/priority': { request: accepted('premium') },
    ...overrides,
  });
}
const row = (page, id) => page.locator(`#company-list [data-company="${id}"]`);
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
/** Rows are revealed as the list tail comes into view, so a narrow page scrolls to reveal them all. */
async function revealAll(page, count) {
  await expect.poll(async () => { await page.locator('#company-tail').scrollIntoViewIfNeeded(); return page.locator('#company-list [data-company]').count(); }).toBe(count);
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
      await expect(row(page, 'library').locator('.company-state')).toHaveText('Imported snapshot');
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

      await filters.getByRole('button', { name: 'Followed' }).click();
      await expect(filters.getByRole('button', { name: 'Followed' })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#company-list [data-company]')).toHaveCount(1);
      await expect(page.locator('#company-count')).toHaveText('1 company');
      await expect(page.locator('.coverage-stats')).toHaveText('1monitoring');
      await expect(page.locator('#company-scroll-status')).toContainText('All your followed companies.');
      expect(calls.some(call => call.key === 'GET /account/companies' && call.url.searchParams.get('view') === 'followed')).toBe(true);

      await filters.getByRole('button', { name: /^Requested/ }).click();
      await expect(row(page, 'meridian').locator('.status-note')).toHaveText(['Plus priority', 'Requested 6 Dec']);
      await expect(row(page, 'meridian').locator('.company-priority')).toHaveCount(0);
      await expect(page.locator('#company-scroll-status')).toContainText('All your requested companies.');
      await expect(page.getByRole('link', { name: 'Missing a company? Send us a lead ↗' })).toHaveAttribute('href', '/#request');
      expect(await fits(page)).toBe(true);
    });

    test('the catalogue speaks French with the mockup copy', async ({ page }) => {
      await readerApi(page);
      await page.goto('/fr/companies');
      await revealAll(page, 3);
      await expect(page.locator('.intro-grid')).toContainText('Toutes les entreprises suivies. En toute transparence.');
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

    test('without full access Prioritize opens Settings; signed out it opens sign-in and the account views are hidden', async ({ page }) => {
      let signedIn = true;
      const calls = await readerApi(page, { 'GET /session': () => signedIn ? reader({ access: access.freePeriodEnded }) : session({ user: null, serverTime: now, capabilities }) });
      await page.goto('/companies');
      await row(page, 'meridian').getByRole('button', { name: 'Request higher priority for Meridian' }).click();
      await expect(page.locator('#settings-dialog')).toBeVisible();
      expect(calls.some(call => call.key.startsWith('POST /account/companies'))).toBe(false);

      signedIn = false; await page.goto('/companies');
      await expect(page.getByRole('group', { name: 'Company filters' }).getByRole('button')).toHaveText(['All companies']);
      await expect(page.locator('.follow-company')).toHaveCount(0);
      await row(page, 'meridian').getByRole('button', { name: 'Request higher priority for Meridian' }).click();
      await expect(page.locator('#sign-in-reason')).toHaveText('Sign in to request priority for this company.');
    });
  });
}
