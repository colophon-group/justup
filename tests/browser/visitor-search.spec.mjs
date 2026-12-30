// These synthetic public DTOs stay outside the compiled application and exercise explicit visitor ownership.
import { expect, test } from '@playwright/test';
import { mockApi, session, search, job, completed, task, proposal } from './api-fixture.mjs';
const visitor = () => session({ user: null, access: { kind: 'guest', fullAccess: false, billingEnabled: false }, capabilities: { search: true, visitorSearch: true, viewed: true, companyRequests: false } });
const freezeClock = async page => { await page.clock.install({ time: new Date('2026-11-02T08:00:00Z') }); await page.clock.pauseAt(new Date('2026-11-02T08:01:00Z')); };
const visibleJob = index => ({ ...job(index), firstObserved: '2026-10-29T08:00:00.000Z' });
const submit = async (page, query) => { await page.locator('#query').fill(query); await page.locator('#job-search button[type=submit]').click(); };
test.beforeEach(async ({ page }) => { await page.setViewportSize({ width: 1280, height: 1100 }); });

test('a visitor interprets their own search and sees delayed matches without opening account sign-in', async ({ page }) => {
  const calls = await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [] },
    'POST /visitor/searches': { httpStatus: 202, body: { search: { ...search(0), status: 'pending' }, task: task('visitor-task') } },
    'GET /visitor/tasks/visitor-task': task('visitor-task', 'succeeded', { search: search() }),
    'GET /visitor/searches/search-1/results': { ...completed([visibleJob(1)]), hiddenMatches: { status: 'exact', count: 7 } },
  });
  await page.goto('/'); await submit(page, 'Remote library jobs');
  // Result admission follows the real viewport after the options/control area.
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await expect(page.locator('#hidden-matches-title')).toHaveText('7 recent matches hidden');
  await expect(page.locator('#query')).toHaveValue('Remote library jobs');
  await expect(page.locator('#sign-in-dialog')).not.toBeVisible();
  expect(calls.some(call => ['GET /searches', 'POST /searches', 'GET /tasks/visitor-task'].includes(call.key))).toBe(false);
  const create = calls.find(call => call.key === 'POST /visitor/searches');
  expect(Object.keys(create.body).sort()).toEqual(['query', 'requestKey']);
  expect(create.headers['x-csrf-token']).toBe('test-only-csrf');
});

test('visitor refinements keep accepted rows until their exact warning is confirmed', async ({ page }) => {
  const query = 'Remote library jobs with visa support';
  const calls = await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'PATCH /visitor/searches/search-1': { search: search(), task: task('visitor-warning') },
    'GET /visitor/tasks/visitor-warning': task('visitor-warning', 'warning', { proposal: proposal({ query, message: 'Visa support is not verified.' }) }),
    'POST /visitor/searches/search-1/confirm': { search: search(2, query) },
    'GET /visitor/searches/search-1/results': call => {
      const revision = Number(call.url.searchParams.get('revision'));
      return { ...completed([visibleJob(revision)], revision), hiddenMatches: { status: 'lower_bound', count: 2 } };
    },
  });
  await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await submit(page, query); await expect(page.locator('#confirm-search-proposal')).toBeVisible();
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await expect(page.locator('#hidden-matches-title')).toHaveText('At least 2 recent matches hidden');
  await expect(page.locator('#sign-in-dialog')).not.toBeVisible();
  await page.locator('#confirm-search-proposal').click();
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('[data-job="job-2"]')).toBeVisible();
  await expect(page.locator('[data-job="job-1"]')).toHaveCount(0);
  expect(calls.find(call => call.key === 'PATCH /visitor/searches/search-1').body.expectedRevision).toBe(1);
  expect(calls.filter(call => call.key === 'POST /visitor/searches/search-1/confirm')).toHaveLength(1);
  expect(calls.some(call => /^POST \/auth\//.test(call.key))).toBe(false);
});

test('a visitor interpretation limit preserves the accepted search and unsent edit', async ({ page }) => {
  const calls = await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
    'PATCH /visitor/searches/search-1': { status: 429, body: { error: { code: 'task_limit', message: 'Your visitor search limit has been reached.' } } },
  });
  await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await submit(page, 'Library jobs without night shifts');
  await expect(page.locator('#search-status')).toContainText('visitor search limit');
  await expect(page.locator('#search-status')).toContainText('last accepted revision');
  await expect(page.locator('#query')).toHaveValue('Library jobs without night shifts');
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await expect(page.locator('#sign-in-dialog')).not.toBeVisible();
  await expect(page.locator('#visitor-sign-in')).toBeVisible();
  expect(calls.filter(call => call.key === 'PATCH /visitor/searches/search-1')).toHaveLength(1);
});

test.describe('when today’s free searches are used up', () => {
  // 00:00 UTC is 17:00 in Phoenix all year.
  test.use({ timezoneId: 'America/Phoenix' });
  test('a visitor sees when they are back, in local time, and no sign-in', async ({ page }) => {
    let refusal = { code: 'search_limit', message: 'You have reached today’s limit for new searches. New searches are back at 00:00 UTC. Your saved searches and their results still work.' };
    await mockApi(page, {
      'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
      'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
      'PATCH /visitor/searches/search-1': () => ({ status: 429, body: { error: refusal } }),
    });
    await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
    await submit(page, 'Library jobs without night shifts');
    await expect(page.locator('#visitor-sign-in')).toBeVisible();
    refusal = { code: 'free_searches_used', message: 'Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work.' };
    await submit(page, 'Library jobs without weekend shifts');
    await expect(page.locator('#search-status')).toContainText('Today’s free searches are used up. They are back at 17:00.');
    await expect(page.locator('#search-status')).not.toContainText('Try again after');
    await expect(page.locator('#visitor-sign-in')).toHaveCount(0);
  });
  test('a search refused on an earlier day does not call today’s searches used up', async ({ page }) => {
    let updatedAt = new Date().toISOString();
    await mockApi(page, {
      'GET /session': visitor(), 'GET /visitor/searches': { items: [{ ...search(0), status: 'pending', draft: { query: 'Remote library jobs', taskId: 'refused-task' } }] },
      'GET /visitor/workspace': { revision: 1, state: { activeSearchId: 'search-1', drafts: {} }, viewed: [], recoveredDrafts: [] },
      'GET /visitor/tasks/refused-task': () => ({ ...task('refused-task', 'failed'), updatedAt, error: { code: 'free_searches_used', message: 'Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work.', retryable: false } }),
    });
    const status = page.locator('#search-status');
    await page.goto('/'); await expect(status).toContainText('Today’s free searches are used up. They are back at 17:00.');
    updatedAt = new Date(Date.now() - 86_400_000).toISOString();
    const read = page.waitForResponse(response => response.url().includes('/visitor/tasks/refused-task'));
    await page.reload(); await read;
    await expect(page.locator('#query')).toHaveValue('Remote library jobs'); await expect(status).toHaveText('');
  });
  for (const [status, text] of [['own_checks_used', 'You have reached today’s limit for AI filter checks. Checks are back at 17:00.'],
    ['free_checks_used', 'Today’s free AI filter checks are used up. They are back at 17:00.'],
    ['visitor_checks_used', 'The AI filter has reached today’s limit for searches without an account. It is back at 17:00.'],
    ['visitor_checks_used_month', 'The AI filter has reached its 32-day limit for searches without an account. Try again later.'],
    ['free_checks_used_month', 'Free AI filter checks have reached their limit for the last 32 days. Try again later.'],
    ['budget_exhausted', 'The AI filter has reached today’s limit. It is back at 17:00.'], ['budget_exhausted_month', 'The AI filter has reached its limit for the last 32 days. Try again in a few days.']]) {
    test(`the AI filter paused by ${status} says so under the results`, async ({ page }) => {
      await mockApi(page, {
        'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
        'GET /visitor/searches/search-1/results': { ...completed([]), continuation: { state: 'paused', cursor: 'next', retryAfterMs: 60_000 }, ai: { status } },
      });
      await page.goto('/');
      await expect(page.locator('#feed-status')).toContainText(text);
      await expect(page.locator('#resume-results')).toHaveCount(status.endsWith('_month') ? 0 : 1);
    });
  }
});

test('a limit that names a time stays on the page while the search retries, and goes when that time comes', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-02T23:50:00Z') });
  let state = 'paused';
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': () => ({ ...completed([]), continuation: { state, cursor: 'next', retryAfterMs: 60_000 },
      ai: { status: 'free_checks_used' } }),
    'PATCH /visitor/searches/search-1': { status: 429, body: { error: { code: 'free_searches_used', message: 'Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work.' } } },
  });
  const checks = page.locator('#feed-status'), searches = page.locator('#search-status');
  await page.goto('/'); await expect(checks).toContainText('Today’s free AI filter checks are used up.');
  await submit(page, 'Library jobs without weekend shifts'); await expect(searches).toContainText('Today’s free searches are used up.');
  state = 'pending';
  const retried = page.waitForResponse(response => response.url().includes('/visitor/searches/search-1/results'));
  await page.locator('#resume-results').click(); await (await retried).finished(); await page.clock.runFor(1000);
  await expect(checks).toContainText('Today’s free AI filter checks are used up.'); await expect(checks).not.toContainText('Looking for more matches');
  await page.clock.fastForward(11 * 60_000);
  await expect(checks).not.toContainText('used up'); await expect(searches).not.toContainText('used up');
});

test('a shared request-rate pause never suggests that signing in bypasses it', async ({ page }) => {
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
    'PATCH /visitor/searches/search-1': { status: 429, body: { error: { code: 'rate_limit', message: 'Please wait before trying again.' } } },
  });
  await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await submit(page, 'Library jobs without night shifts');
  await expect(page.locator('#search-status')).toContainText('Please wait');
  await expect(page.locator('#visitor-sign-in')).toHaveCount(0);
});

test('restored warnings require explicit confirmation without restarting interpretation', async ({ page }) => {
  const query = 'Remote library jobs with visa support';
  const warned = proposal({ query, message: 'Visa support could not be verified.' });
  let workspace = { revision: 3, state: { activeSearchId: 'search-1', drafts: { 'search-1': query } }, viewed: [], recoveredDrafts: [] };
  const calls = await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [{ ...search(), draft: { query, status: 'interrupted' }, proposal: warned }] },
    'GET /visitor/workspace': () => workspace,
    'PATCH /visitor/workspace': call => { expect(call.body.expectedRevision).toBe(workspace.revision); workspace = { ...workspace, revision: workspace.revision + 1, state: { activeSearchId: call.body.activeSearchId, drafts: call.body.drafts } }; return workspace; },
    'GET /visitor/searches/search-1/results': call => completed([visibleJob(Number(call.url.searchParams.get('revision')))], Number(call.url.searchParams.get('revision'))),
    'POST /visitor/searches/search-1/confirm': { search: search(2, query) },
  });
  await page.goto('/'); await expect(page.locator('#confirm-search-proposal')).toBeVisible(); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('#query')).toHaveValue(query);
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  expect(calls.some(call => call.key === 'POST /visitor/searches' || call.key === 'PATCH /visitor/searches/search-1' || call.key.startsWith('GET /visitor/tasks'))).toBe(false);
  await page.locator('#confirm-search-proposal').click(); await expect(page.locator('[data-job="job-2"]')).toBeVisible();
  expect(calls.find(call => call.key === 'POST /visitor/searches/search-1/confirm').body).toEqual({ proposalId: 'proposal-1', expectedRevision: 1 });
});

test('restoring a pending search resumes its existing task instead of spending another interpretation', async ({ page }) => {
  let workspace = { revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': 'Remote library jobs' } }, viewed: [], recoveredDrafts: [] };
  const calls = await mockApi(page, {
    'GET /session': visitor(),
    'GET /visitor/searches': { items: [{ ...search(0), status: 'pending', draft: { query: 'Remote library jobs', taskId: 'restored-task' } }] },
    'GET /visitor/workspace': () => workspace,
    'PATCH /visitor/workspace': call => { workspace = { ...workspace, revision: workspace.revision + 1, state: { activeSearchId: call.body.activeSearchId, drafts: call.body.drafts } }; return workspace; },
    'GET /visitor/tasks/restored-task': task('restored-task', 'succeeded', { search: search() }),
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
  });
  await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  expect(calls.filter(call => call.key === 'GET /visitor/tasks/restored-task')).toHaveLength(1);
  expect(calls.some(call => call.key === 'POST /visitor/searches' || call.key === 'PATCH /visitor/searches/search-1')).toBe(false);
});

test('an interrupted handoff stays an unsent edit until the user explicitly retries', async ({ page }) => {
  const query = 'Remote library jobs without night shifts';
  let workspace = { revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': query } }, viewed: [], recoveredDrafts: [] };
  const calls = await mockApi(page, {
    'GET /session': visitor(),
    'GET /visitor/searches': { items: [{ ...search(), draft: { query, taskId: null, status: 'interrupted' } }] },
    'GET /visitor/workspace': () => workspace,
    'PATCH /visitor/workspace': call => { workspace = { ...workspace, revision: workspace.revision + 1, state: { activeSearchId: call.body.activeSearchId, drafts: call.body.drafts } }; return workspace; },
    'PATCH /visitor/searches/search-1': { search: search(2, query) },
    'GET /visitor/searches/search-1/results': call => completed([visibleJob(Number(call.url.searchParams.get('revision')))], Number(call.url.searchParams.get('revision'))),
  });
  await page.goto('/'); await expect(page.locator('#search-status')).toContainText('interrupted');
  await expect(page.locator('#query')).toHaveValue(query); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  expect(calls.some(call => /^(POST|PATCH) \/visitor\/searches/.test(call.key) || call.key.startsWith('GET /visitor/tasks/'))).toBe(false);
  await page.locator('#job-search button[type=submit]').click(); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-2"]')).toBeVisible();
  expect(calls.filter(call => call.key === 'PATCH /visitor/searches/search-1')).toHaveLength(1);
});

test('a failed restored task can be retried explicitly without repeatedly polling its terminal result', async ({ page }) => {
  let workspace = { revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': 'Remote library jobs' } }, viewed: [], recoveredDrafts: [] };
  const calls = await mockApi(page, {
    'GET /session': visitor(),
    'GET /visitor/searches': { items: [{ ...search(0), status: 'pending', draft: { query: 'Remote library jobs', taskId: 'failed-task' } }] },
    'GET /visitor/workspace': () => workspace,
    'PATCH /visitor/workspace': call => { workspace = { ...workspace, revision: workspace.revision + 1, state: { activeSearchId: call.body.activeSearchId, drafts: call.body.drafts } }; return workspace; },
    'GET /visitor/tasks/failed-task': { ...task('failed-task', 'failed'), error: { code: 'provider_unavailable', message: 'Interpretation is unavailable.', retryable: true } },
    'PATCH /visitor/searches/search-1': { search: search() },
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
  });
  await page.goto('/'); await expect(page.locator('#search-status')).toContainText('Interpretation is unavailable');
  await page.locator('#job-search button[type=submit]').click(); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  expect(calls.filter(call => call.key === 'GET /visitor/tasks/failed-task')).toHaveLength(1);
  expect(calls.filter(call => call.key === 'PATCH /visitor/searches/search-1')).toHaveLength(1);
});

test('hidden refresh preserves loaded rows and pagination, pauses for dialogs and stops after 30 checks without a change', async ({ page }) => {
  await freezeClock(page); let reads = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  const title = count => count === 1 ? 'At least 1 recent match hidden' : `At least ${count} recent matches hidden`;
  const calls = await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': async () => {
      const read = ++reads;
      if (read === 3) await held;
      return { ...completed([visibleJob(read === 1 ? 1 : 2)]), hiddenMatches: { status: 'lower_bound', count: Math.min(read - 1, 4) } };
    },
  });
  try {
    await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
    await page.locator('[data-job="job-1"]').evaluate(row => { window.originalHiddenRow = row; });
    await page.locator('#header-sign-in').click(); await page.clock.runFor(10_000);
    expect(reads).toBe(1); await page.keyboard.press('Escape');
    await page.locator('#posting-languages').click(); await expect(page.locator('#posting-language-dialog')).toBeVisible();
    await page.clock.runFor(10_000); expect(reads).toBe(1); await page.keyboard.press('Escape');
    for (let count = 2; count <= 5; count++) {
      const response = page.waitForResponse(response => response.url().includes('/visitor/searches/search-1/results'));
      await page.clock.runFor(3000); await expect.poll(() => reads).toBe(count);
      if (count === 3) {
        // Route entry does not acknowledge consumption. Another timer tick must
        // skip this deliberately held response without consuming another read.
        await page.clock.runFor(3000); expect(reads).toBe(3);
        await expect(page.locator('#hidden-matches-title')).toHaveText(title(1));
        release();
      }
      await (await response).finished();
      // A unique confirmed lower bound acknowledges application publication,
      // including its in-flight cleanup, before advancing the next timer tick.
      await expect(page.locator('#hidden-matches-title')).toHaveText(title(count - 1));
    }
    // The fifth read brought the last change; 30 more follow. A tick during a read in flight is skipped.
    await expect.poll(async () => { await page.clock.runFor(3000); return reads; }, { timeout: 30_000, intervals: [50] }).toBe(35);
    await page.waitForTimeout(200); await page.clock.runFor(10_000); expect(reads).toBe(35);
    await expect(page.locator('[data-job="job-2"]')).toHaveCount(0);
    expect(await page.locator('[data-job="job-1"]').evaluate(row => window.originalHiddenRow === row)).toBe(true);
    await page.locator('#query').fill('Exact unsent text  '); await expect(page.locator('#query')).toHaveValue('Exact unsent text  ');
    expect(calls.filter(call => /^(POST|PATCH) \/visitor\/searches/.test(call.key))).toHaveLength(0);
    const refresh = page.waitForResponse(response => response.url().includes('/visitor/searches/search-1/results'));
    await page.locator('#refresh-results').click(); await (await refresh).finished();
    await page.clock.runFor(120); await expect(page.locator('#hidden-matches-title')).toHaveText(title(4));
    await expect(page.locator('#refresh-results')).toBeEnabled(); expect(reads).toBe(36);
    const resumed = page.waitForResponse(response => response.url().includes('/visitor/searches/search-1/results'));
    await page.clock.runFor(3000); await (await resumed).finished();
    await expect(page.locator('#hidden-matches-title')).toHaveText(title(4)); expect(reads).toBe(37);
  } finally { release(); }
});

test('the page says that hidden matches are being checked only while it keeps asking', async ({ page }) => {
  await freezeClock(page); let reads = 0, state = 'open';
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': () => { reads++; return { ...completed([visibleJob(1)]), hiddenMatches: { status: 'pending', count: null },
      continuation: state === 'open' ? { state: 'paused', cursor: 'page-2', retryAfterMs: 60_000 } : { state: 'exhausted', cursor: null, retryAfterMs: null } }; },
  });
  const notice = page.locator('#hidden-matches-status'), resting = 'No recent hidden matches confirmed yet.', checking = 'Checking recent hidden matches…';
  // Hidden postings wait until the visible ones are checked.
  await page.goto('/'); await expect(notice).toHaveText(resting); await page.clock.runFor(10_000); expect(reads).toBe(1);
  state = 'exhausted'; await page.reload(); await expect(notice).toHaveText(checking);
  await expect.poll(async () => { await page.clock.runFor(3000); return reads; }, { timeout: 30_000, intervals: [50] }).toBe(32);
  await expect.poll(async () => { await page.clock.runFor(3000); return notice.textContent(); }, { timeout: 10_000, intervals: [100] }).toBe(resting);
  await page.clock.runFor(10_000); expect(reads).toBe(32);
  await page.locator('#refresh-results').click(); await page.clock.runFor(120); await expect(notice).toHaveText(checking);
});

test('a failed hidden metadata read keeps rows, reports unavailable and waits for explicit recovery', async ({ page }) => {
  await freezeClock(page); let reads = 0;
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': () => ++reads === 2 ? { abort: true } : { ...completed([visibleJob(1)]), hiddenMatches: reads === 1 ? { status: 'pending', count: null } : { status: 'exact', count: 0 } },
  });
  await page.goto('/'); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await page.clock.runFor(3000); await expect(page.locator('#hidden-matches-status')).toHaveText('The recent hidden-match count is unavailable.');
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await page.clock.runFor(10_000); expect(reads).toBe(2);
  const recovered = page.waitForResponse(response => response.url().includes('/visitor/searches/search-1/results'));
  await page.locator('#retry-results').click(); await (await recovered).finished(); await page.evaluate(() => {});
  await page.clock.runFor(120); await expect(page.locator('#hidden-matches-status')).toHaveCount(0);
  expect(reads).toBe(3); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
});

test('a held hidden metadata reply waits for pointer release and settling without an SSE frame', async ({ page }) => {
  await page.clock.install(); let reads = 0, release, reached;
  const held = new Promise(resolve => { release = resolve; }), arrived = new Promise(resolve => { reached = resolve; });
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': async () => {
      if (++reads === 2) { reached(); await held; }
      return { ...completed([visibleJob(1)]), hiddenMatches: reads === 1 ? { status: 'pending', count: null } : { status: 'exact', count: 0 } };
    },
  });
  try {
    await page.goto('/'); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
    await page.clock.runFor(3200); await arrived;
    await page.locator('[data-job="job-1"]').evaluate(row => {
      row.scrollIntoView({ block: 'start' }); row.querySelector('.posting-link').focus({ preventScroll: true });
      window.hiddenAnchor = { row, top: row.getBoundingClientRect().top, link: document.activeElement };
      document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    release(); await page.waitForLoadState('networkidle');
    await expect(page.locator('#hidden-matches-status')).toHaveText('Checking recent hidden matches…');
    await page.clock.runFor(3000); await expect(page.locator('#hidden-matches-status')).toBeVisible();
    await page.evaluate(() => document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })));
    await expect(page.locator('#hidden-matches-status')).toBeVisible();
    await page.clock.runFor(120); await expect(page.locator('#hidden-matches-status')).toHaveCount(0);
    const anchor = await page.evaluate(() => ({ same: window.hiddenAnchor.row === document.querySelector('[data-job="job-1"]'), focus: window.hiddenAnchor.link === document.activeElement,
      offset: Math.abs(window.hiddenAnchor.row.getBoundingClientRect().top - window.hiddenAnchor.top) }));
    expect(anchor.same).toBe(true); expect(anchor.focus).toBe(true);
    // Native scrolling rounds fractional line-box removal to a device pixel.
    expect(anchor.offset).toBeLessThan(1);
  } finally { release(); }
});

test('keyboard opening the language picker stages an in-flight hidden reply until the dialog closes', async ({ page }) => {
  await freezeClock(page); let reads = 0, release, reached;
  const held = new Promise(resolve => { release = resolve; }), arrived = new Promise(resolve => { reached = resolve; });
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': async () => {
      if (++reads === 2) { reached(); await held; }
      return { ...completed([visibleJob(1)]), hiddenMatches: reads === 1 ? { status: 'pending', count: null } : { status: 'exact', count: 0 } };
    },
  });
  try {
    await page.goto('/'); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
    await page.clock.runFor(3000); await arrived;
    await page.locator('#posting-languages').focus(); await page.locator('#posting-languages').press('Enter');
    await expect(page.locator('#posting-language-dialog')).toBeVisible();
    release(); await page.waitForLoadState('networkidle'); await page.clock.runFor(3000);
    await expect(page.locator('#hidden-matches-status')).toHaveText('Checking recent hidden matches…');
    await page.keyboard.press('Escape'); await page.clock.runFor(120);
    await expect(page.locator('#hidden-matches-status')).toHaveCount(0);
    await expect(page.locator('[data-job="job-1"]')).toBeVisible(); expect(reads).toBe(2);
  } finally { release(); }
});

test('a page that pauses with its own cursor keeps the rows and resumes from the same place', async ({ page }) => {
  let paused = true; const cursors = [];
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': call => {
      const cursor = call.url.searchParams.get('cursor'); cursors.push(cursor);
      const hiddenMatches = { status: 'exact', count: 0 };
      if (!cursor) return { ...completed(Array.from({ length: 12 }, (_, index) => visibleJob(index + 1))), hiddenMatches, continuation: { state: 'open', cursor: 'page-2', retryAfterMs: null } };
      if (paused) return { ...completed([]), hiddenMatches, continuation: { state: 'paused', cursor: 'page-2', retryAfterMs: 5000 } };
      return { ...completed([visibleJob(13)]), hiddenMatches };
    },
  });
  await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('#feed-status')).toContainText('Search paused. There may be more matches.');
  await expect(page.locator('[data-job]')).toHaveCount(12);
  paused = false; await page.locator('#resume-results').click();
  await expect(page.locator('[data-job="job-13"]')).toBeVisible(); await expect(page.locator('[data-job]')).toHaveCount(13);
  expect(cursors).toEqual([null, 'page-2', 'page-2']);
});

test('known matches stay on the page while newer positions are unchecked, and the line says how checking goes on', async ({ page }) => {
  let ai = { status: 'matching', newerUnchecked: true }, state = 'pending';
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': () => ({ ...completed([visibleJob(1), visibleJob(2)]), ai, hiddenMatches: { status: 'lower_bound', count: 3 },
      continuation: { state, cursor: state === 'exhausted' ? null : 'page-2', retryAfterMs: state === 'exhausted' ? null : 60_000 } }),
  });
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(2);
  await expect(page.locator('#newer-unchecked')).toHaveText('These are the matches so far. Newer positions are still being checked.');
  await expect(page.locator('#hidden-matches-title')).toHaveText('At least 3 recent matches hidden');
  ai = { status: 'waiting', newerUnchecked: true }; await page.reload();
  await expect(page.locator('#newer-unchecked')).toHaveText('These are the matches so far. Newer positions are not all checked yet.');
  ai = { status: 'budget_exhausted', newerUnchecked: true }; state = 'paused'; await page.reload();
  await expect(page.locator('#newer-unchecked')).toContainText('These are the matches so far. Newer positions are not all checked yet. The AI filter has reached today’s limit. It is back at ');
  await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('#feed-status')).toContainText('The AI filter has reached today’s limit. It is back at ');
  await expect(page.locator('#feed-status')).not.toContainText('No older matches');
  ai = { status: 'budget_exhausted_month', newerUnchecked: true }; state = 'paused'; await page.reload();
  await expect(page.locator('#newer-unchecked')).toHaveText('These are the matches so far. Newer positions are not all checked yet. The AI filter has reached its limit for the last 32 days. Try again in a few days.');
  await expect(page.locator('#newer-unchecked')).not.toContainText(/tomorrow|00:00/i);
  ai = { status: 'complete', newerUnchecked: false }; state = 'exhausted'; await page.reload();
  await expect(page.locator('[data-job]')).toHaveCount(2); await expect(page.locator('#newer-unchecked')).toHaveCount(0);
});

test('the footer keeps saying that the limit is used up while the page asks again', async ({ page }) => {
  let reads = 0, release; const held = new Promise(resolve => { release = resolve; });
  await mockApi(page, {
    'GET /session': visitor(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': async () => {
      if (++reads === 3) await held;
      return { ...completed([visibleJob(1)]), ai: { status: 'budget_exhausted', newerUnchecked: true }, hiddenMatches: { status: 'lower_bound', count: 3 },
        continuation: { state: reads === 1 ? 'pending' : 'paused', cursor: 'page-2', retryAfterMs: reads === 1 ? 300 : 60_000 } };
    },
  });
  await page.addInitScript(() => {
    window.footerTexts = [];
    new MutationObserver(() => { const text = document.querySelector('#feed-status')?.textContent; if (text && window.footerTexts.at(-1) !== text) window.footerTexts.push(text); })
      .observe(document, { childList: true, subtree: true, characterData: true });
  });
  const footer = page.locator('#feed-status'), said = 'The AI filter has reached today’s limit. It is back at ';
  await page.goto('/'); await expect(page.locator('[data-job]')).toHaveCount(1); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect.poll(() => reads).toBe(2); await expect(footer).toContainText(said);
  await page.locator('#resume-results').click(); await expect.poll(() => reads).toBe(3); await expect(footer).toContainText(said);
  release(); await expect(footer).toContainText(said);
  const texts = await page.evaluate(() => window.footerTexts), first = texts.findIndex(text => text.includes(said));
  expect(first).toBeGreaterThanOrEqual(0); expect(texts.slice(first).filter(text => !text.includes(said))).toEqual([]);
});

test('same-owner resume keeps interrupted hidden reads metadata-only and within the original budget after multiple pages', async ({ page }) => {
  await freezeClock(page); let reads = 0, metadataStarted = false, releaseMetadata, releaseSession, reachedSession;
  const metadata = new Promise(resolve => { releaseMetadata = resolve; }), sessionHeld = new Promise(resolve => { releaseSession = resolve; });
  const sessionStarted = new Promise(resolve => { reachedSession = resolve; }); let sessionReads = 0;
  const calls = await mockApi(page, {
    'GET /session': async () => { if (++sessionReads === 2) { reachedSession(); await sessionHeld; } return visitor(); },
    'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': async call => {
      reads++;
      if (reads === 3) { metadataStarted = true; await metadata; }
      const second = call.url.searchParams.get('cursor') === 'page-2';
      return { ...completed(second ? [visibleJob(13), visibleJob(14)] : reads > 2 ? [visibleJob(999)] : Array.from({ length: 12 }, (_, index) => visibleJob(index + 1))),
        continuation: { state: second ? 'exhausted' : 'open', cursor: second ? null : 'page-2', retryAfterMs: null }, hiddenMatches: { status: 'lower_bound', count: 0 } };
    },
  });
  try {
    await page.goto('/'); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
    for (let attempt = 0; attempt < 24 && !metadataStarted; attempt++) {
      await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await page.clock.runFor(500); await page.evaluate(() => {});
    }
    await expect.poll(() => metadataStarted).toBe(true);
    expect(calls.filter(call => call.key.endsWith('/results') && call.url.searchParams.get('cursor') === 'page-2')).toHaveLength(1);
    await page.evaluate(() => { window.metadataRows = [...document.querySelectorAll('[data-job]')]; window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await sessionStarted; releaseMetadata(); releaseSession();
    await expect(page.locator('#query')).toBeEditable(); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
    expect(reads).toBe(3);
    for (let count = 4; count <= 32; count++) {
      const response = page.waitForResponse(response => response.url().includes('/visitor/searches/search-1/results'));
      await page.clock.runFor(3000); await (await response).finished(); await page.evaluate(() => {});
      expect(reads).toBe(count);
    }
    await page.clock.runFor(10_000); expect(reads).toBe(32);
    await expect(page.locator('#feed-status')).toContainText('No more older matches.');
    await expect(page.locator('#feed-status')).not.toContainText('cursor'); await expect(page.locator('[data-job="job-999"]')).toHaveCount(0);
    expect(await page.evaluate(() => window.metadataRows.every(row => row === document.querySelector(`[data-job="${row.dataset.job}"]`)))).toBe(true);
    expect(calls.filter(call => /^(POST|PATCH) \/visitor\/searches/.test(call.key))).toHaveLength(0);
  } finally { releaseMetadata(); releaseSession(); }
});

test('a signed-out page left open for over an hour still accepts a search, and keeps its text at the next session read', async ({ page }) => {
  let token = 'test-only-csrf';
  const guarded = answer => call => call.headers['x-csrf-token'] === token ? answer : { httpStatus: 403, body: { error: { code: 'forbidden', message: 'This request is not allowed.' } } };
  const calls = await mockApi(page, {
    'GET /session': () => ({ ...visitor(), csrfToken: token }), 'GET /visitor/searches': { items: [] },
    'POST /visitor/searches': guarded({ httpStatus: 202, body: { search: { ...search(0), status: 'pending' }, task: task('visitor-task') } }),
    'GET /visitor/tasks/visitor-task': task('visitor-task', 'succeeded', { search: search() }),
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
  });
  await page.goto('/'); await expect(page.locator('#query')).toBeEditable();
  token = 'renewed-csrf';
  await submit(page, 'Remote library jobs'); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  const sent = calls.filter(call => call.key === 'POST /visitor/searches');
  expect(sent.map(call => call.headers['x-csrf-token'])).toEqual(['test-only-csrf', 'renewed-csrf']); expect(sent[1].body).toEqual(sent[0].body);
  await page.locator('#query').fill('An unsent edit'); const reads = calls.filter(call => call.key === 'GET /session').length;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => calls.filter(call => call.key === 'GET /session').length).toBeGreaterThan(reads);
  await expect(page.locator('#query')).toHaveValue('An unsent edit'); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
});

const readSessionAgain = async (page, calls) => {
  const reads = calls.filter(call => call.key === 'GET /session').length;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => calls.filter(call => call.key === 'GET /session').length).toBeGreaterThan(reads);
  await expect(page.locator('#session-private-surfaces')).toHaveAttribute('aria-busy', 'false');
};
for (const workspace of ['a saved workspace', 'no saved workspace']) test(`a renewed request token keeps the text, results and position of a reader with ${workspace}`, async ({ page }) => {
  let token = 'test-only-csrf'; const saved = workspace === 'a saved workspace';
  const calls = await mockApi(page, {
    'GET /session': () => ({ ...visitor(), ...(saved ? {} : { visitor: null }), csrfToken: token }), 'GET /visitor/searches': { items: saved ? [search()] : [] },
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
  });
  await page.goto('/'); await expect(page.locator('#query')).toBeEditable();
  if (saved) { await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toBeVisible(); }
  const results = () => calls.filter(call => call.key === 'GET /visitor/searches/search-1/results').length;
  token = 'renewed-csrf';
  await page.locator('#query').fill('Typed after the hour'); await page.evaluate(() => scrollTo(0, 60));
  const before = { reads: results(), y: await page.evaluate(() => scrollY) };
  await readSessionAgain(page, calls);
  await expect(page.locator('#query')).toHaveValue('Typed after the hour');
  if (saved) await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  expect({ reads: results(), y: await page.evaluate(() => scrollY) }).toEqual(before);
  await expect.poll(() => calls.some(call => call.key === 'PATCH /visitor/workspace' && call.headers['x-csrf-token'] === 'renewed-csrf' && JSON.stringify(call.body).includes('Typed after the hour')), { timeout: 10_000 }).toBe(true);
});

test('the first return after a first search keeps the results and the position', async ({ page }) => {
  let named = false;
  const calls = await mockApi(page, {
    'GET /session': () => ({ ...visitor(), ...(named ? {} : { visitor: null }) }), 'GET /visitor/searches': { items: [] },
    'POST /visitor/searches': () => { named = true; return { httpStatus: 202, body: { search: { ...search(0), status: 'pending' }, task: task('visitor-task') } }; },
    'GET /visitor/tasks/visitor-task': task('visitor-task', 'succeeded', { search: search() }),
    'GET /visitor/searches/search-1/results': completed(Array.from({ length: 12 }, (_, index) => visibleJob(index + 1))),
  });
  await page.goto('/'); await submit(page, 'Remote library jobs'); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('[data-job="job-1"]')).toBeVisible(); await page.evaluate(() => scrollTo(0, 400));
  const state = async () => ({ reads: calls.filter(call => call.key === 'GET /visitor/searches/search-1/results').length, y: await page.evaluate(() => scrollY), rows: await page.locator('[data-job]').count() });
  const before = await state(); expect(before.y).toBeGreaterThan(0);
  await readSessionAgain(page, calls);
  await expect(page.locator('#query')).toHaveValue('Remote library jobs'); expect(await state()).toEqual(before);
});

for (const [change, next] of [['another visitor', () => ({ ...visitor(), visitor: { id: 'visitor-2', expiresAt: '9999-12-31T23:59:59.000Z' } })], ['an account', () => session()]])
  test(`${change} in the same browser never sees the text of the visitor before`, async ({ page }) => {
    let current = visitor();
    const calls = await mockApi(page, { 'GET /session': () => current, 'GET /visitor/searches': { items: [] }, 'GET /searches': { items: [] } });
    await page.goto('/'); await page.locator('#query').fill('Private words of the first visitor');
    current = { ...next(), csrfToken: 'other-csrf' };
    await readSessionAgain(page, calls);
    await expect(page.locator('#query')).toHaveValue('');
    expect(calls.filter(call => call.headers['x-csrf-token'] === 'other-csrf' && JSON.stringify(call.body ?? '').includes('Private words'))).toEqual([]);
  });
