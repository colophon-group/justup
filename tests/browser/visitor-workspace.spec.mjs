// Owner-scoped snapshots are network fixtures, never a deployed substitute for persistence.
import { expect, test } from '@playwright/test';
import { signInWithCode } from './sign-in.mjs';
import { mockApi, session, search, job, completed, task } from './api-fixture.mjs';
import { fullCompanyReport } from './company-report-fixture.mjs';
const guest = () => session({ user: null, access: { kind: 'guest', fullAccess: false, billingEnabled: false }, capabilities: { search: true, visitorSearch: true, viewed: true } });
const empty = () => ({ revision: 0, state: { activeSearchId: null, drafts: {} }, viewed: [], recoveredDrafts: [] });
const copy = value => structuredClone(value);
const visibleJob = index => ({ ...job(index), firstObserved: '2026-10-29T08:00:00.000Z' });
function stored(initial = empty()) {
  let value = copy(initial);
  return {
    read: () => copy(value),
    replace: next => { value = copy(next); },
    save: call => {
      if (call.body.expectedRevision !== value.revision) return { status: 409, body: { error: { code: 'revision_conflict', message: 'Workspace changed.' } } };
      value = { ...value, revision: value.revision + 1, state: { activeSearchId: call.body.activeSearchId, drafts: call.body.drafts } };
      return copy(value);
    },
  };
}
test.beforeEach(async ({ page }) => { await page.setViewportSize({ width: 1280, height: 1100 }); });

test('held hydration preserves current typing and confirmed autosave restores it after reload', async ({ page }) => {
  await page.clock.install();
  const state = stored({ ...empty(), revision: 3, state: { activeSearchId: 'search-1', drafts: { 'search-1': 'Saved refinement' } } });
  let release; const held = new Promise(resolve => { release = resolve; }); let first = true;
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search()] },
    'GET /visitor/workspace': async () => { if (first) { first = false; await held; } return state.read(); },
    'PATCH /visitor/workspace': state.save,
  });
  await page.goto('/'); await page.locator('#query').fill('An unsent museum search'); release();
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toBeVisible();
  await expect(page.locator('#query')).toHaveValue('An unsent museum search');
  await page.clock.runFor(1000);
  await expect.poll(() => state.read().state.drafts.new).toBe('An unsent museum search');
  expect(state.read().state.drafts['search-1']).toBe('Saved refinement');
  await page.reload(); await expect(page.locator('#query')).toHaveValue('An unsent museum search');
  expect(calls.filter(call => /^(POST|PATCH) \/visitor\/searches/.test(call.key))).toHaveLength(0);
});

test('the code waits for an in-flight older save and then flush the latest unsent text', async ({ page }) => {
  await page.clock.install();
  const guestState = stored(), member = stored(); let signedIn = false, writes = 0;
  let release; const held = new Promise(resolve => { release = resolve; });
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(),
    'GET /visitor/workspace': guestState.read, 'GET /visitor/searches': { items: [] },
    'PATCH /visitor/workspace': async call => { const reply = guestState.save(call); if (++writes === 1) await held; return reply; },
    'POST /auth/session': () => { signedIn = true; member.replace(guestState.read()); return session(); },
    'GET /workspace': member.read, 'PATCH /workspace': member.save,
  });
  await page.goto('/'); await page.locator('#query').fill('Earlier draft');
  await page.clock.runFor(1000); await expect.poll(() => writes).toBe(1);
  await page.locator('#query').fill('The latest unsent draft'); await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#sign-in-confirm')).toBeDisabled();
  expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(0);
  release(); await expect(page.locator('#header-sign-in')).toBeHidden();
  await expect(page.locator('#query')).toHaveValue('The latest unsent draft');
  expect(member.read().state.drafts.new).toBe('The latest unsent draft');
  const auth = calls.findIndex(call => call.key === 'POST /auth/session');
  const saved = calls.findIndex(call => call.key === 'PATCH /visitor/workspace' && call.body.drafts.new === 'The latest unsent draft');
  expect(saved).toBeGreaterThan(-1); expect(auth).toBeGreaterThan(saved);
  expect(calls.filter(call => /^(POST|PATCH) \/(?:visitor\/)?searches/.test(call.key))).toHaveLength(0);
});

test('sign-in reconciles a committed workspace save whose response was lost without interpreting again', async ({ page }) => {
  await page.clock.install();
  const visitor = stored({ ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: { new: 'Another unsent draft' } } }), member = stored();
  let signedIn = false, writes = 0;
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(),
    'GET /visitor/searches': { items: [search()] }, 'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
    'GET /visitor/workspace': visitor.read,
    'PATCH /visitor/workspace': call => { const reply = visitor.save(call); return ++writes === 1 ? { abort: true } : reply; },
    'POST /auth/session': () => { signedIn = true; member.replace(visitor.read()); return session(); },
    'GET /searches': { items: [search()] }, 'GET /workspace': member.read, 'PATCH /workspace': member.save,
    'GET /searches/search-1/results': completed([visibleJob(1)]),
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Remote library jobs');
  await page.locator('#query').fill('Library roles without night shifts'); await page.clock.runFor(1000);
  await expect(page.locator('#workspace-sync-status')).toContainText('The service is unavailable');
  expect(visitor.read().state).toEqual({ activeSearchId: 'search-1', drafts: { new: 'Another unsent draft', 'search-1': 'Library roles without night shifts' } });
  await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#header-sign-in')).toBeHidden();
  await expect(page.locator('#query')).toHaveValue('Library roles without night shifts');
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  expect(member.read().state).toEqual(visitor.read().state);
  expect(calls.filter(call => call.key === 'PATCH /visitor/workspace')).toHaveLength(2);
  expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(1);
  expect(calls.some(call => /^(POST|PATCH) \/(?:visitor\/)?searches/.test(call.key))).toBe(false);
});

test('reconciling an earlier lost save preserves and flushes typing made while its authoritative read is held', async ({ page }) => {
  await page.clock.install();
  const visitor = stored(), member = stored(); let signedIn = false, writes = 0, reads = 0;
  let release; const held = new Promise(resolve => { release = resolve; });
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(), 'GET /visitor/searches': { items: [] },
    'GET /visitor/workspace': async () => { if (++reads === 2) await held; return visitor.read(); },
    'PATCH /visitor/workspace': call => { const reply = visitor.save(call); return ++writes === 1 ? { abort: true } : reply; },
    'POST /auth/session': () => { signedIn = true; member.replace(visitor.read()); return session(); },
    'GET /workspace': member.read, 'PATCH /workspace': member.save,
  });
  await page.goto('/'); await page.locator('#query').fill('An earlier unsent museum search'); await page.clock.runFor(1000);
  await expect(page.locator('#workspace-sync-status')).toContainText('The service is unavailable');
  await page.locator('#retry-workspace').click(); await expect.poll(() => reads).toBe(2);
  await page.locator('#query').fill('My latest museum search with no night shifts');
  await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#sign-in-confirm')).toBeDisabled();
  expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(0);
  release();
  await expect(page.locator('#header-sign-in')).toBeHidden();
  await expect(page.locator('#query')).toHaveValue('My latest museum search with no night shifts');
  expect(member.read().state.drafts.new).toBe('My latest museum search with no night shifts');
  const saved = calls.findIndex(call => call.key === 'PATCH /visitor/workspace' && call.body.drafts.new === 'My latest museum search with no night shifts');
  const auth = calls.findIndex(call => call.key === 'POST /auth/session');
  expect(saved).toBeGreaterThan(-1); expect(auth).toBeGreaterThan(saved);
  expect(calls.filter(call => call.key === 'PATCH /visitor/workspace')).toHaveLength(3);
  expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(1);
  expect(calls.some(call => /^(POST|PATCH) \/(?:visitor\/)?searches/.test(call.key))).toBe(false);
});

test('a lost workspace save still requires review when its remote draft differs', async ({ page }) => {
  await page.clock.install();
  const visitor = stored({ ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: {} } }); let writes = 0;
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search()] }, 'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
    'GET /visitor/workspace': visitor.read,
    'PATCH /visitor/workspace': call => {
      if (++writes !== 1) return visitor.save(call);
      visitor.save(call);
      const current = visitor.read();
      visitor.replace({ ...current, revision: current.revision + 1, state: { ...current.state, drafts: { 'search-1': 'A genuine edit in another tab' } } });
      return { abort: true };
    },
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Remote library jobs');
  await page.locator('#query').fill('My latest library edit'); await page.clock.runFor(1000);
  await expect(page.locator('#workspace-sync-status')).toContainText('The service is unavailable');
  await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#auth-status')).toContainText('Review');
  expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(0);
  await page.getByRole('button', { name: 'Close sign in', exact: true }).click();
  await expect(page.locator('#workspace-conflict')).toBeVisible();
  await expect(page.locator('#query')).toHaveValue('My latest library edit');
  expect(visitor.read().state.activeSearchId).toBe('search-1');
  expect(visitor.read().state.drafts['search-1']).toBe('A genuine edit in another tab');
  expect(calls.some(call => /^(POST|PATCH) \/(?:visitor\/)?searches/.test(call.key))).toBe(false);
});

const resumePage = page => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
const refusedSave = { status: 429, headers: { 'Retry-After': '2400' }, body: { error: { code: 'rate_limit', message: 'Too many requests. Try again later.' } } };
test('a refused draft save does not stop the sign-in, and the account gets the text afterwards', async ({ page }) => {
  const member = stored(); let signedIn = false;
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(), 'GET /visitor/searches': { items: [] }, 'GET /visitor/workspace': empty,
    'PATCH /visitor/workspace': refusedSave,
    'POST /auth/session': () => { signedIn = true; return session(); },
    'GET /searches': { items: [] }, 'GET /workspace': member.read, 'PATCH /workspace': member.save,
  });
  await page.goto('/'); await page.locator('#query').fill('Museum jobs near home');
  await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#header-sign-in')).toBeHidden(); await expect(page.locator('#query')).toHaveValue('Museum jobs near home');
  await expect.poll(() => member.read().state.drafts.new).toBe('Museum jobs near home');
  expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(1);
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
});
for (const [name, failures, again] of [
  ['', 0, null],
  [' although the first read fails and is retried', 1, page => page.locator('#retry-workspace').click()],
  [' although the first read fails and the reader returns to the tab', 1, page => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))],
]) test(`an unsaved edit of a transferred search opens with that search after the sign-in${name}`, async ({ page }) => {
  let failing = failures;
  const saved = { ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: {} } }, member = stored(saved); let signedIn = false;
  await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(), 'GET /visitor/searches': { items: [search()] }, 'GET /visitor/workspace': saved,
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]), 'PATCH /visitor/workspace': refusedSave,
    'POST /auth/session': () => { signedIn = true; return session(); },
    'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed([visibleJob(1)]), 'GET /workspace': () => failing-- > 0 ? { status: 503, body: { error: { code: 'dependency_unavailable', message: 'The service is unavailable.' } } } : member.read(), 'PATCH /workspace': member.save,
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Remote library jobs'); await page.locator('#query').fill('Library jobs without nights');
  await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#header-sign-in')).toBeHidden(); await expect(page.locator('#query')).toHaveValue('Library jobs without nights');
  if (again) { await expect(page.locator('#workspace-sync-status')).toContainText('Saved workspace unavailable'); await again(page); }
  await expect.poll(() => member.read().state).toEqual({ activeSearchId: 'search-1', drafts: { 'search-1': 'Library jobs without nights' } });
  await expect(page.locator('#query')).toHaveValue('Library jobs without nights');
});
test('unsaved text meets another unsent draft in the account: the reader chooses, nothing is overwritten', async ({ page }) => {
  const member = stored({ ...empty(), revision: 4, state: { activeSearchId: null, drafts: { new: 'Draft from the laptop' } } }); let signedIn = false;
  await page.clock.install();
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(), 'GET /visitor/searches': { items: [] }, 'GET /visitor/workspace': empty, 'PATCH /visitor/workspace': refusedSave,
    'POST /auth/session': () => { signedIn = true; return session(); },
    'GET /searches': { items: [] }, 'GET /workspace': member.read, 'PATCH /workspace': member.save,
  });
  await page.goto('/'); await page.locator('#query').fill('Draft from the phone');
  await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#workspace-conflict')).toContainText('Your account already has an unsent draft.'); await expect(page.locator('#query')).toHaveValue('Draft from the phone');
  // Looking at another tab and coming back does not answer the question.
  const reads = () => calls.filter(call => call.key === 'GET /workspace').length;
  for (let visit = 0; visit < 2; visit++) {
    const before = reads(); await resumePage(page); await expect.poll(reads).toBe(before + 1); await expect(page.locator('#keep-local-drafts')).toBeEnabled(); await page.clock.runFor(6000);
    await expect(page.locator('#workspace-conflict')).toContainText('Your account already has an unsent draft.'); await expect(page.locator('#query')).toHaveValue('Draft from the phone');
  }
  expect(calls.filter(call => call.key === 'PATCH /workspace')).toHaveLength(0);
  expect(member.read().state.drafts.new).toBe('Draft from the laptop');
  await page.locator('#keep-local-drafts').click();
  await expect.poll(() => member.read().state.drafts.new).toBe('Draft from the phone');
});
test('text written after a search deletion without an answer stops the sign-in until the reader has reviewed it', async ({ page }) => {
  let deleted = false; const saved = { ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: {} } };
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': () => ({ items: deleted ? [] : [search()] }), 'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
    'GET /visitor/workspace': () => deleted ? { ...empty(), revision: 2 } : saved,
    'DELETE /visitor/searches/search-1': () => { deleted = true; return { abort: true }; },
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Remote library jobs');
  const dialog = page.locator('#delete-search-dialog');
  await page.locator('.search-tab .tab-remove').click(); await page.locator('#confirm-delete-search').click();
  await expect(dialog.getByRole('alert')).not.toBeEmpty(); await dialog.getByRole('button', { name: 'Keep search' }).click();
  await page.locator('#query').fill('Library jobs in Lugano');
  await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#auth-status')).toContainText('Reconnect the saved workspace before continuing.');
  expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(0);
  await page.getByRole('button', { name: 'Close sign in' }).click(); await expect(page.locator('#query')).toHaveValue('Library jobs in Lugano');
  await page.locator('#retry-workspace').click();
  await expect(page.locator('#deleted-search-drafts')).toContainText('Library jobs in Lugano');
});

// Two saved searches, each with a stored draft. Only the first one is edited here.
const garden = { ...search(1, 'Garden jobs'), id: 'search-2', title: 'Garden desk' };
const twoDrafts = () => stored({ ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': 'Library draft', 'search-2': 'Garden draft' } } });
const elsewhere = (state, changes) => { const now = state.read(); state.replace({ ...now, revision: now.revision + 1, state: { ...now.state, drafts: { ...now.state.drafts, ...changes } } }); };
const workspaceReads = calls => calls.filter(call => call.key === 'GET /visitor/workspace').length;

for (const order of ['check first', 'page first']) test(`keeping my edits leaves a draft I did not touch as the other tab saved it, ${order}`, async ({ page }) => {
  await page.clock.install(); const state = twoDrafts(); let superseded = false;
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search(), garden] }, 'GET /visitor/searches/search-1/results': completed([]),
    'GET /visitor/workspace': state.read, 'PATCH /visitor/workspace': state.save,
    'PATCH /visitor/searches/search-1': { search: search(), task: task('check') },
    'GET /visitor/tasks/check': () => superseded ? { ...task('check', 'succeeded'), result: null } : task('check'),
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Library draft');
  await page.locator('#query').fill('Library check'); await page.locator('#job-search button[type=submit]').click();
  await expect.poll(() => calls.some(call => call.key === 'GET /visitor/tasks/check')).toBe(true);
  elsewhere(state, { 'search-1': 'Library elsewhere', 'search-2': 'Garden elsewhere' });
  await page.locator('#query').fill('Library here'); await page.clock.runFor(6000);
  const keep = page.locator('#keep-local-drafts'); await expect(keep).toBeEnabled();
  const read = async cause => { const before = workspaceReads(calls); await cause(); await expect.poll(() => workspaceReads(calls)).toBe(before + 1); await expect(keep).toBeEnabled(); };
  const causes = [() => { superseded = true; return page.clock.runFor(6000); }, () => resumePage(page)];
  for (const cause of order === 'check first' ? causes : causes.reverse()) await read(cause);
  await keep.click(); await expect.poll(() => state.read().state.drafts).toEqual({ 'search-1': 'Library here', 'search-2': 'Garden elsewhere' });
});

test('saving again after an outage keeps this edit and the other tab\'s draft without a question', async ({ page }) => {
  await page.clock.install(); const state = twoDrafts(); let down = false;
  await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search(), garden] }, 'GET /visitor/searches/search-1/results': completed([]),
    'GET /visitor/workspace': () => { if (!down) return state.read(); down = false; return { status: 503, body: { error: { code: 'unavailable', message: 'The service could not complete this request.' } } }; },
    'PATCH /visitor/workspace': state.save,
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Library draft');
  await page.clock.pauseAt(Date.now() + 3_600_000);
  elsewhere(state, { 'search-2': 'Garden elsewhere' }); down = true;
  await page.locator('#query').fill('Library here'); await resumePage(page);
  await expect(page.locator('#workspace-sync-status')).toContainText('Saved workspace unavailable');
  await page.locator('#retry-workspace').click(); await expect(page.locator('#retry-workspace')).toHaveCount(0);
  await expect(page.locator('#workspace-conflict')).toHaveCount(0); await expect(page.locator('#query')).toHaveValue('Library here');
  await page.clock.runFor(6000); await expect.poll(() => state.read().state.drafts).toEqual({ 'search-1': 'Library here', 'search-2': 'Garden elsewhere' });
});

test('after an interrupted first read, keeping my edits leaves drafts I did not touch as the other tab saved them', async ({ page }) => {
  await page.clock.install(); const state = twoDrafts(); let reads = 0;
  elsewhere(state, { new: 'Museum jobs elsewhere' });
  await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search(), garden] }, 'GET /visitor/searches/search-1/results': completed([]),
    'GET /visitor/workspace': () => ++reads === 1 ? new Promise(() => {}) : state.read(), 'PATCH /visitor/workspace': state.save,
  });
  await page.goto('/'); await expect.poll(() => reads).toBe(1); await page.locator('#query').fill('Museum jobs here');
  await resumePage(page); const keep = page.locator('#keep-local-drafts'); await expect(keep).toBeEnabled();
  elsewhere(state, { 'search-2': 'Garden elsewhere' });
  await resumePage(page); await expect.poll(() => reads).toBe(3); await expect(keep).toBeEnabled(); await keep.click();
  await expect.poll(() => state.read().state.drafts).toEqual({ 'search-1': 'Library draft', 'search-2': 'Garden elsewhere', new: 'Museum jobs here' });
});

for (const again of [false, true]) test(`text typed after a question that outlived a failed read ${again ? 'keeps a way to save it while reading fails' : 'is saved'}`, async ({ page }) => {
  await page.clock.install(); const state = twoDrafts(); let down = false;
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search(), garden] }, 'GET /visitor/searches/search-1/results': completed([]),
    'GET /visitor/workspace': () => down ? { status: 503, body: { error: { code: 'unavailable', message: 'The service could not complete this request.' } } } : state.read(),
    'PATCH /visitor/workspace': state.save,
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Library draft');
  elsewhere(state, { 'search-1': 'Library elsewhere' });
  await page.locator('#query').fill('Library here'); await page.clock.runFor(6000); await expect(page.locator('#workspace-conflict')).toBeVisible();
  down = true; await resumePage(page); await expect(page.locator('#workspace-sync-status')).toContainText('Saved workspace unavailable');
  down = again; const before = workspaceReads(calls);
  await page.locator('#use-saved-drafts').click(); await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  await expect.poll(() => workspaceReads(calls)).toBe(before + 1); await expect(page.locator('#query')).toHaveValue('Library elsewhere');
  await page.locator('#query').fill('Library afterwards'); await page.locator('#query').blur();
  if (again) {
    await expect(page.locator('#retry-workspace')).toBeVisible(); down = false; await page.locator('#retry-workspace').click();
    await expect(page.locator('#retry-workspace')).toHaveCount(0);
  }
  await page.clock.runFor(6000); await expect.poll(() => state.read().state.drafts['search-1']).toBe('Library afterwards');
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
});

for (const lost of [false, true]) test(`creating a search ${lost ? 'whose answer is lost ' : ''}leaves a draft changed elsewhere meanwhile`, async ({ page }) => {
  const state = twoDrafts(), made = { ...search(1, 'Archive jobs'), id: 'search-3', title: 'Archive desk' }; let created = false;
  let release; const held = new Promise(resolve => { release = resolve; });
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': () => ({ items: [search(), garden, ...(created ? [made] : [])] }),
    'GET /visitor/searches/search-1/results': completed([]), 'GET /visitor/searches/search-3/results': completed([], 1, 'search-3'),
    'GET /visitor/workspace': state.read, 'PATCH /visitor/workspace': state.save,
    'POST /visitor/searches': async () => {
      await held; created = true; const now = state.read(), { new: draft, ...drafts } = now.state.drafts;
      state.replace({ ...now, revision: now.revision + 1, state: { activeSearchId: 'search-3', drafts: { ...drafts, 'search-3': draft } } });
      return lost ? { abort: true } : { search: made };
    },
  });
  await page.goto('/'); await page.getByRole('button', { name: '+ New search' }).click(); await page.locator('#query').fill('Archive jobs');
  await page.locator('#job-search button[type=submit]').click(); await expect.poll(() => calls.some(call => call.key === 'POST /visitor/searches')).toBe(true);
  elsewhere(state, { 'search-2': 'Garden elsewhere' }); release();
  await expect(page.locator('#keep-local-drafts')).toBeEnabled(); await page.locator('#keep-local-drafts').click();
  await expect(page.locator('#workspace-conflict')).toHaveCount(0); await page.getByRole('tab', { name: 'Garden desk', exact: true }).click();
  await expect(page.locator('#query')).toHaveValue('Garden elsewhere'); expect(state.read().state.drafts['search-1']).toBe('Library draft');
});

test('a draft conflict waits for an answer however often the reader looks at the other tab', async ({ page }) => {
  await page.clock.install();
  const state = stored({ ...empty(), revision: 1, state: { activeSearchId: null, drafts: { new: 'Original stored draft' } } });
  let changed = false;
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/workspace': state.read,
    'PATCH /visitor/workspace': call => {
      if (!changed) { changed = true; state.replace({ ...empty(), revision: 2, state: { activeSearchId: null, drafts: { new: 'Nurse in Bern' } } }); }
      return state.save(call);
    },
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Original stored draft');
  await page.locator('#query').fill('Nurse in Basel'); await page.clock.runFor(6000); await expect(page.locator('#workspace-conflict')).toBeVisible();
  const saves = () => calls.filter(call => call.key === 'PATCH /visitor/workspace').length, before = saves();
  for (let visit = 0; visit < 3; visit++) {
    const answered = page.waitForResponse(response => response.url().endsWith('/visitor/workspace') && response.request().method() === 'GET');
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow'))); await answered;
    await expect(page.locator('#workspace-conflict')).toBeVisible(); await expect(page.locator('#query')).toHaveValue('Nurse in Basel');
  }
  await page.clock.runFor(6000); expect(saves()).toBe(before); expect(state.read().state.drafts.new).toBe('Nurse in Bern');
  await page.locator('#keep-local-drafts').click(); await page.clock.runFor(6000); await expect.poll(() => state.read().state.drafts.new).toBe('Nurse in Basel');
});

test('search handoff preserves a visitor company lead without starting discovery', async ({ page }) => {
  let signedIn = false;
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(),
    'POST /auth/session': () => { signedIn = true; return session(); },
  });
  await page.goto('/'); await page.locator('#query').fill('Part-time museum jobs');
  await page.getByRole('link', { name: 'Companies', exact: true }).click(); await page.getByRole('link', { name: 'Request a company +' }).click();
  await page.locator('#request-query').fill('A local museum'); await page.locator('#request-scope').fill('Education and visitor services');
  await page.getByRole('button', { name: 'Find company' }).click(); await signInWithCode(page);
  await expect(page.locator('#sign-in-dialog')).not.toBeVisible();
  await expect(page.locator('#request-query')).toHaveValue('A local museum');
  await expect(page.locator('#request-scope')).toHaveValue('Education and visitor services');
  await page.getByRole('link', { name: 'Positions', exact: true }).click();
  await expect(page.locator('#query')).toHaveValue('Part-time museum jobs');
  expect(calls.some(call => call.key === 'POST /company-requests' || /^(POST|PATCH) \/(?:visitor\/)?searches/.test(call.key))).toBe(false);
});

for (const choice of ['local', 'saved']) {
  test(`a CAS conflict preserves unsaved text until explicit ${choice} review`, async ({ page }) => {
    const state = stored({ ...empty(), revision: 1, state: { activeSearchId: null, drafts: { new: 'Original stored draft' } } });
    let changed = false;
    const other = { ...search(), id: 'other-search', title: 'Other desk' };
    const calls = await mockApi(page, {
      'GET /session': guest(), 'GET /visitor/searches': { items: [other] }, 'GET /visitor/workspace': state.read,
      'PATCH /visitor/workspace': call => {
        if (!changed) { changed = true; state.replace({ ...empty(), revision: 2, state: { activeSearchId: null, drafts: { new: 'Changed in another tab', 'other-search': 'An unrelated saved edit' } } }); }
        return state.save(call);
      },
    });
    await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Original stored draft');
    await page.locator('#query').fill('My latest unsent edit'); await page.locator('#header-sign-in').click(); await signInWithCode(page);
    await expect(page.locator('#auth-status')).toContainText('Review');
    expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(0);
    await page.getByRole('button', { name: 'Close sign in', exact: true }).click();
    await expect(page.locator('#workspace-conflict')).toBeVisible();
    await expect(page.locator('#query')).toHaveValue('My latest unsent edit');
    expect(state.read().state.drafts.new).toBe('Changed in another tab');
    await page.locator(choice === 'local' ? '#keep-local-drafts' : '#use-saved-drafts').click();
    await expect(page.locator('#workspace-conflict')).toHaveCount(0);
    const expected = choice === 'local' ? 'My latest unsent edit' : 'Changed in another tab';
    await expect(page.locator('#query')).toHaveValue(expected); await expect(page.locator('#query')).toBeFocused();
    await expect.poll(() => state.read().state.drafts.new).toBe(expected);
    expect(state.read().state.drafts['other-search']).toBe('An unrelated saved edit');
  });
}

test('a remotely deleted search keeps copyable edits until explicit discard and cannot reappear in the saved copy', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copiedDraftText = text; } } });
  });
  const state = stored({ ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: { 'search-1': 'Previously saved library edit' } } });
  const other = { ...search(), id: 'other-search', title: 'Museum desk', query: 'Museum jobs' };
  let deleted = false;
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/workspace': state.read,
    'GET /visitor/searches': () => ({ items: deleted ? [other] : [search(), other] }),
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
    'GET /visitor/searches/other-search/results': completed([], 1, 'other-search'),
    'PATCH /visitor/workspace': call => {
      if (!deleted) {
        deleted = true;
        // Deletion can leave an older saved workspace reference, and ownership
        // validation rejects that reference before checking its CAS revision.
        state.replace({ ...state.read(), revision: 2, state: { activeSearchId: 'search-1', drafts: { 'search-1': 'Previously saved library edit', 'other-search': 'Saved museum edit' } } });
        return { status: 404, body: { error: { code: 'not_found', message: 'Search no longer exists.' } } };
      }
      expect(call.body.activeSearchId).not.toBe('search-1');
      expect(Object.hasOwn(call.body.drafts, 'search-1')).toBe(false);
      return state.save(call);
    },
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Previously saved library edit');
  await page.locator('#query').fill('My unsent library search without night shifts'); await page.locator('#query').blur();
  await expect(page.locator('#deleted-search-drafts')).toContainText('A search was deleted in another tab');
  await expect(page.locator('#query')).toHaveValue('My unsent library search without night shifts');
  await expect(page.locator('#keep-local-drafts')).toBeDisabled();
  await page.getByRole('button', { name: 'Copy text from Library desk', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.copiedDraftText)).toBe('My unsent library search without night shifts');
  await expect(page.locator('#deleted-search-drafts')).toContainText('Copied.');
  await page.clock.runFor(10_000);
  expect(calls.filter(call => call.key === 'PATCH /visitor/workspace')).toHaveLength(1);
  await expect(page.locator('#query')).toHaveValue('My unsent library search without night shifts');
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toBeVisible();
  await page.locator('#use-saved-drafts').click();
  await expect(page.locator('#workspace-conflict')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toHaveCount(0);
  await page.clock.runFor(1000);
  await expect.poll(() => state.read().state.drafts['search-1']).toBeUndefined();
  expect(calls.filter(call => call.key === 'PATCH /visitor/workspace')).toHaveLength(2);
  expect(calls.some(call => /^(POST|PATCH) \/(?:visitor\/)?searches/.test(call.key))).toBe(false);
  await page.reload(); await expect(page.getByRole('tab', { name: 'Museum desk', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toHaveCount(0);
});

test('a lost committed sign-in reply restores both durable drafts and never repeats interpretation', async ({ page }) => {
  const visitor = stored(), member = stored(); let signedIn = false;
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(),
    'GET /visitor/workspace': visitor.read, 'PATCH /visitor/workspace': visitor.save, 'GET /visitor/searches': { items: [] },
    'POST /auth/session': () => {
      signedIn = true;
      member.replace({ ...empty(), revision: 5, state: { activeSearchId: null, drafts: { new: 'Existing member draft' } }, recoveredDrafts: [{ id: 'recovery-1', text: visitor.read().state.drafts.new, createdAt: '2026-11-01T12:00:00.000Z' }] });
      return { abort: true };
    },
    'GET /workspace': member.read, 'PATCH /workspace': member.save,
    'POST /workspace/recovered-drafts/recovery-1': call => recover(call), 'POST /workspace/recovered-drafts/recovery-2': call => recover(call),
  });
  // As on the server, the text that a used draft replaces becomes another record.
  function recover(call) {
    const state = member.read(); expect(call.body.expectedRevision).toBe(state.revision);
    if (call.body.action === 'use') {
      const previous = state.state.drafts.new;
      state.state.drafts.new = state.recoveredDrafts[0].text;
      state.recoveredDrafts = [{ ...state.recoveredDrafts[0], id: 'recovery-2', text: previous }];
    } else state.recoveredDrafts = [];
    state.revision++; member.replace(state); return state;
  }
  await page.goto('/'); await page.locator('#query').fill('Visitor draft before sign-in'); await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.locator('#header-sign-in')).toBeHidden();
  await expect(page.locator('#query')).toHaveValue('Existing member draft');
  await page.locator('#recovered-drafts summary').click();
  await expect(page.locator('#recovered-drafts')).toContainText('Visitor draft before sign-in');
  await page.getByRole('button', { name: 'Use this draft', exact: true }).click();
  await expect(page.locator('#query')).toHaveValue('Visitor draft before sign-in'); await expect(page.locator('#query')).toBeFocused();
  await expect(page.locator('#recovered-drafts')).toContainText('Existing member draft');
  await page.getByRole('button', { name: 'Discard this saved draft', exact: true }).click();
  expect(calls.filter(call => call.key === 'POST /workspace/recovered-drafts/recovery-1')).toHaveLength(1);
  await page.getByRole('button', { name: 'Keep draft', exact: true }).click();
  expect(member.read().recoveredDrafts).toHaveLength(1);
  await page.getByRole('button', { name: 'Discard this saved draft', exact: true }).click(); await page.locator('#confirm-discard-draft').click();
  await expect(page.locator('#recovered-drafts')).toHaveCount(0); await expect(page.locator('#query')).toBeFocused();
  expect(calls.filter(call => call.key === 'POST /auth/session')).toHaveLength(1);
  expect(calls.some(call => /^(POST|PATCH) \/(?:visitor\/)?searches/.test(call.key))).toBe(false);
});

test('source navigation stays native when viewed sync fails, then retry persists the eye without row movement', async ({ page, context }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  const state = stored({ ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: {} } }); let attempts = 0;
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search()] }, 'GET /visitor/workspace': state.read, 'PATCH /visitor/workspace': state.save,
    'GET /visitor/searches/search-1/results': completed([{ ...visibleJob(1), isNew: true, locations: [], employmentTypes: [] }]),
    'POST /visitor/viewed': call => {
      expect(call.body).toEqual({ jobId: 'job-1' });
      if (++attempts === 1) return { status: 503, body: { error: { code: 'unavailable', message: 'Viewed storage unavailable.' } } };
      state.replace({ ...state.read(), viewed: [{ jobId: 'job-1', firstViewedAt: '2026-11-01T12:00:00.000Z' }] }); return { viewed: true };
    },
  });
  await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  const row = page.locator('[data-job="job-1"]'); await expect(row).toBeVisible();
  const height = await row.evaluate(node => node.getBoundingClientRect().height);
  const opened = page.waitForEvent('popup'); await row.locator('.posting-link').click(); const first = await opened;
  await expect(first).toHaveURL('https://employer.test/careers/1'); await first.close(); await page.bringToFront();
  await expect(row).toHaveClass(/viewed/); await expect(row.getByRole('img', { name: 'Viewed', exact: true })).toBeVisible();
  await expect(page.locator('#workspace-sync-status')).toContainText('not synced yet');
  expect(await row.evaluate(node => node.getBoundingClientRect().height)).toBe(height);
  const retry = page.waitForEvent('popup'); await row.locator('.posting-link').press('Enter'); const second = await retry; await second.close(); await page.bringToFront();
  await expect.poll(() => attempts).toBe(2); await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  await page.reload(); await page.locator('#feed-tail').scrollIntoViewIfNeeded(); await expect(page.locator('[data-job="job-1"]')).toHaveClass(/viewed/);
  expect(calls.filter(call => call.key === 'POST /visitor/viewed')).toHaveLength(2);
});

test('a viewed mark that keeps failing does not hold back deleting a search', async ({ page, context }) => {
  let deleted = false, attempts = 0;
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': () => ({ items: deleted ? [] : [search()] }),
    'GET /visitor/workspace': () => deleted ? empty() : { ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: {} } },
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
    'POST /visitor/viewed': () => { attempts++; return { status: 429, body: { error: { code: 'task_limit', message: 'The task limit has been reached.' } } }; },
    'DELETE /visitor/searches/search-1': () => { deleted = true; return { deleted: true }; },
  });
  await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  const opened = page.waitForEvent('popup'); await page.locator('[data-job="job-1"] .posting-link').click(); await (await opened).close(); await page.bringToFront();
  await expect(page.locator('#workspace-sync-status')).toContainText('not synced yet');
  await page.getByRole('button', { name: 'Delete Library desk' }).click(); await page.locator('#confirm-delete-search').click();
  await expect(page.getByRole('tab', { name: 'Library desk' })).toHaveCount(0);
  expect(deleted).toBe(true); expect(attempts).toBeGreaterThan(1);
});

test('deleting a search repeats at most five refused marks', async ({ page, context }) => {
  const jobs = [1, 2, 3, 4, 5, 6].map(visibleJob), attempts = []; let atDeletion = null;
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': () => ({ items: atDeletion ? [] : [search()] }),
    'GET /visitor/workspace': () => atDeletion ? empty() : { ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: {} } },
    'GET /visitor/searches/search-1/results': completed(jobs),
    'POST /visitor/viewed': call => { attempts.push(call.body.jobId); return { status: 429, body: { error: { code: 'task_limit', message: 'The task limit has been reached.' } } }; },
    'DELETE /visitor/searches/search-1': () => { atDeletion = [...attempts]; return { deleted: true }; },
  });
  await page.goto('/'); await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  for (const { id } of jobs) {
    const opened = page.waitForEvent('popup'); await page.locator(`#feed [data-job="${id}"] .posting-link`).click(); await (await opened).close(); await page.bringToFront();
    await expect.poll(() => attempts.at(-1)).toBe(id);
  }
  await expect(page.locator('#workspace-sync-status')).toContainText('not synced yet');
  const before = attempts.length;
  await page.getByRole('button', { name: 'Delete Library desk' }).click(); await page.locator('#confirm-delete-search').click();
  await expect(page.getByRole('tab', { name: 'Library desk' })).toHaveCount(0);
  expect(atDeletion.slice(before)).toHaveLength(5);
});

test('one mark that keeps failing does not stop the others made before the workspace', async ({ page, context }) => {
  const jobs = [1, 2, 3, 4, 5, 6, 7].map(visibleJob), state = stored(), kept = new Set(); let created = false;
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  await mockApi(page, {
    'GET /session': { ...guest(), visitor: null }, 'GET /companies/library/report': fullCompanyReport('library'),
    'GET /companies/library/positions': { items: jobs, continuation: { state: 'exhausted', cursor: null } },
    'GET /visitor/searches': () => ({ items: created ? [search()] : [] }),
    'POST /visitor/searches': () => { created = true; return { search: search() }; },
    'GET /visitor/searches/search-1/results': completed(jobs),
    'GET /visitor/workspace': state.read, 'PATCH /visitor/workspace': state.save,
    'POST /visitor/viewed': call => {
      if (call.body.jobId === 'job-1') return { status: 503, body: { error: { code: 'unavailable', message: 'Viewed storage unavailable.' } } };
      kept.add(call.body.jobId); return { viewed: true };
    },
  });
  await page.goto('/companies/library#positions');
  for (const { id } of jobs) {
    const opened = page.waitForEvent('popup'); await page.locator(`#positions [data-job="${id}"] .posting-link`).click(); await (await opened).close(); await page.bringToFront();
  }
  expect(kept.size).toBe(0);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Positions', exact: true }).click();
  await page.locator('#query').fill('Library jobs'); await page.locator('#job-search button[type=submit]').click();
  await expect.poll(() => [...kept].sort()).toEqual(['job-2', 'job-3', 'job-4', 'job-5', 'job-6', 'job-7']);
  await expect(page.locator('#workspace-sync-status')).toContainText('not synced yet');
});

test('visitor expiry clears old rows and offers a fresh-session reconnect without forcing account sign-in', async ({ page }) => {
  let expired = false;
  const calls = await mockApi(page, {
    'GET /session': () => expired ? { ...guest(), visitor: null } : guest(), 'GET /visitor/searches': () => ({ items: expired ? [] : [search()] }),
    'GET /visitor/workspace': () => expired ? empty() : { ...empty(), revision: 1, state: { activeSearchId: 'search-1', drafts: {} } },
    'PATCH /visitor/workspace': call => ({ ...empty(), revision: call.body.expectedRevision + 1, state: { activeSearchId: call.body.activeSearchId, drafts: call.body.drafts } }),
    'GET /visitor/searches/search-1/results': () => {
      if (expired) return { status: 401, body: { error: { code: 'unauthenticated', message: 'Visitor expired.' } } };
      return completed([visibleJob(1)]);
    },
  });
  await page.goto('/'); await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  await page.locator('#query').fill('Typed before the end'); expired = true;
  await page.locator('#refresh-results').click(); await expect(page.locator('[data-job]')).toHaveCount(0);
  await expect(page.locator('#service-notice')).toContainText('Your searches without an account no longer exist.');
  await expect(page.locator('#sign-in-dialog')).not.toBeVisible(); await page.locator('#retry-session').click();
  await expect(page.locator('#job-search button[type=submit]')).toBeEnabled(); await expect(page.locator('#search-tabs [role=tab]')).toHaveCount(0);
  await expect(page.locator('#query')).toHaveValue('Typed before the end'); await expect(page.locator('#service-notice')).toBeHidden();
  // The kept text starts no new visitor by itself, also not on leaving the field; an edit does.
  const saves = () => calls.filter(call => call.key === 'PATCH /visitor/workspace').map(call => call.body.drafts.new), before = saves().length;
  await page.locator('#query').focus(); await page.locator('#header-sign-in').focus(); await page.waitForTimeout(1500);
  expect(saves()).toHaveLength(before);
  await page.locator('#query').fill('Typed after the end'); await page.locator('#header-sign-in').focus();
  await expect.poll(() => saves().slice(before)).toEqual(['Typed after the end']);
});

test('a page opened before its first save says when that visitor\'s searches end and keeps the text', async ({ page }) => {
  let saved = false, ended = false;
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString(), visitor = () => saved && !ended ? { id: 'visitor-1', expiresAt } : null;
  const calls = await mockApi(page, {
    'GET /session': () => ({ ...guest(), visitor: visitor() }), 'GET /visitor/searches': { items: [] }, 'GET /visitor/workspace': empty(),
    'PATCH /visitor/workspace': call => { saved = true; return { ...empty(), revision: call.body.expectedRevision + 1, state: { activeSearchId: null, drafts: call.body.drafts } }; },
  });
  const reads = () => calls.filter(call => call.key === 'GET /session').length;
  await page.clock.install(); await page.goto('/'); await expect(page.locator('#job-search button[type=submit]')).toBeEnabled();
  const before = reads();
  await page.locator('#query').fill('My first words'); await expect.poll(() => saved).toBe(true);
  await expect.poll(reads).toBe(before + 1); await expect(page.locator('#query')).toHaveValue('My first words');
  ended = true; await page.clock.fastForward(86_401_000);
  await expect(page.locator('#search-status')).toContainText('Your searches without an account no longer exist.');
  await expect(page.locator('#query')).toHaveValue('My first words');
});

test('a signed-out reader reads beside saved searches how long they are kept, and an account does not', async ({ page }) => {
  let user = null, items = [];
  await mockApi(page, { 'GET /session': () => user ? session() : guest(), 'GET /visitor/searches': () => ({ items }), 'GET /searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': completed(), 'GET /searches/search-1/results': completed() });
  const line = page.locator('#visitor-retention');
  await page.goto('/'); await expect(page.locator('#job-search button[type=submit]')).toBeEnabled(); await expect(line).toHaveCount(0);
  items = [search()]; await page.reload();
  await expect(line).toContainText('Without an account, all your searches are deleted at the latest 24 hours after the first one.');
  await line.getByRole('button', { name: 'Sign in to keep them' }).click();
  await expect(page.locator('#sign-in-reason')).toHaveText('Sign in to keep your searches and continue.');
  user = 'reader'; await page.reload();
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toBeVisible(); await expect(line).toHaveCount(0);
});

test('sign-in restores transferred searches, latest draft and viewed state alongside an existing member search', async ({ page, context }) => {
  const visitor = stored(), member = stored(); let signedIn = false, transferred = false;
  const other = { ...search(1, 'Museum roles'), id: 'member-search', title: 'Museum desk' };
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const calls = await mockApi(page, {
    'GET /session': () => signedIn ? session() : guest(),
    'GET /visitor/searches': () => ({ items: [] }),
    'GET /visitor/workspace': visitor.read, 'PATCH /visitor/workspace': visitor.save,
    'POST /visitor/searches': { search: search() },
    'GET /visitor/searches/search-1/results': { ...completed([visibleJob(1)]), hiddenMatches: { status: 'exact', count: 2 } },
    'POST /visitor/viewed': call => { visitor.replace({ ...visitor.read(), viewed: [{ jobId: call.body.jobId, firstViewedAt: '2026-11-01T12:00:00.000Z' }] }); return { viewed: true }; },
    'POST /auth/session': () => {
      signedIn = true; transferred = true;
      member.replace({ ...visitor.read(), revision: visitor.read().revision + 1, state: { activeSearchId: 'search-1', drafts: { ...visitor.read().state.drafts, 'member-search': 'Existing private museum edit' } } });
      visitor.replace(empty()); return session();
    },
    'GET /searches': () => ({ items: [other, search()] }), 'GET /workspace': member.read, 'PATCH /workspace': member.save,
    'GET /searches/search-1/results': { ...completed([job(2), visibleJob(1)]), hiddenMatches: { status: 'exact', count: 0 } },
    'POST /session/logout': () => { signedIn = false; return {}; },
  });
  await page.goto('/'); await page.locator('#query').fill('Remote library jobs'); await page.locator('#job-search button[type=submit]').click();
  // Enter the result viewport before exercising employer navigation/handoff.
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('[data-job="job-1"]')).toBeVisible();
  const opened = page.waitForEvent('popup'); await page.locator('.posting-link').click(); const source = await opened; await source.close(); await page.bringToFront();
  await page.locator('#query').fill('Remote library jobs without night shifts');
  await page.locator('#header-sign-in').click(); await signInWithCode(page);
  await expect(page.getByRole('tab', { name: 'Museum desk', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#query')).toHaveValue('Remote library jobs without night shifts');
  await expect(page.locator('[data-job="job-1"]')).toHaveClass(/viewed/);
  await expect(page.locator('[data-job="job-2"]')).toBeVisible();
  await expect(page.locator('#access-notice')).toHaveCount(0);
  expect(member.read().state.drafts['member-search']).toBe('Existing private museum edit');
  expect(transferred).toBe(true);
  expect(calls.filter(call => call.key === 'POST /visitor/searches')).toHaveLength(1);
  expect(calls.some(call => call.key === 'POST /searches' || call.key.startsWith('PATCH /searches'))).toBe(false);
  await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Log out ↗', exact: true }).click();
  await expect(page.locator('[data-job]')).toHaveCount(0); await expect(page.locator('#query')).toHaveValue('');
  await expect(page.locator('#search-tabs [role=tab]')).toHaveCount(0);
});

test('a position opened on a company page is viewed in the search, and the other way round', async ({ page, context }) => {
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const jobs = [visibleJob(1), visibleJob(2)];
  const calls = await mockApi(page, {
    'GET /session': session({ capabilities: { ...session().capabilities, viewed: true } }), 'GET /searches': { items: [search()] }, 'GET /searches/search-1/results': completed(jobs),
    'GET /companies/library/report': fullCompanyReport('library'),
    'GET /companies/library/positions': { items: jobs, continuation: { state: 'exhausted', cursor: null } },
  });
  const open = async row => { const popup = page.waitForEvent('popup'); await row.locator('.posting-link').click(); await (await popup).close(); await page.bringToFront(); };
  const onCompany = id => page.locator(`#positions [data-job="${id}"]`), inSearch = id => page.locator(`#feed [data-job="${id}"]`);
  await page.goto('/companies/library#positions');
  await open(onCompany('job-1'));
  await expect(onCompany('job-1')).toHaveClass(/viewed/); await expect(onCompany('job-2')).not.toHaveClass(/viewed/);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Positions', exact: true }).click();
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(inSearch('job-1')).toHaveClass(/viewed/); await expect(inSearch('job-2')).not.toHaveClass(/viewed/);
  await open(inSearch('job-2'));
  await inSearch('job-1').locator('.job-company').click();
  await page.getByRole('button', { name: 'View positions', exact: true }).click();
  await expect(onCompany('job-1')).toHaveClass(/viewed/); await expect(onCompany('job-2')).toHaveClass(/viewed/);
  expect(calls.filter(call => call.key === 'POST /viewed').map(call => call.body.jobId)).toEqual(['job-1', 'job-2']);
  // A later visit reads the marks back.
  await page.reload();
  await expect(onCompany('job-1')).toHaveClass(/viewed/); await expect(onCompany('job-2')).toHaveClass(/viewed/);
});

test('a signed-out reader without a workspace keeps marks on the page, and the first search stores them', async ({ page, context }) => {
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const state = stored(); let created = false;
  const calls = await mockApi(page, {
    'GET /session': { ...guest(), visitor: null }, 'GET /companies/library/report': fullCompanyReport('library'),
    'GET /companies/library/positions': { items: [visibleJob(1)], continuation: { state: 'exhausted', cursor: null } },
    'GET /visitor/searches': () => ({ items: created ? [search()] : [] }),
    'POST /visitor/searches': () => { created = true; return { search: search() }; },
    'GET /visitor/searches/search-1/results': completed([visibleJob(1)]),
    'GET /visitor/workspace': state.read, 'PATCH /visitor/workspace': state.save,
    // What the server answers while this reader owns nothing there.
    'POST /visitor/viewed': () => created || state.read().revision ? { viewed: true } : { status: 401, body: { error: { code: 'unauthenticated', message: 'Sign in.' } } },
  });
  const sent = () => calls.filter(call => call.key === 'POST /visitor/viewed').map(call => call.body.jobId);
  await page.goto('/companies/library#positions');
  const row = page.locator('#positions [data-job="job-1"]'), popup = page.waitForEvent('popup');
  await row.locator('.posting-link').click(); await (await popup).close(); await page.bringToFront();
  await expect(row).toHaveClass(/viewed/); expect(sent()).toEqual([]); await expect(page.getByText('Your visitor search session expired')).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Positions', exact: true }).click();
  await page.locator('#query').fill('Library jobs'); await page.locator('#job-search button[type=submit]').click();
  await expect.poll(sent).toEqual(['job-1']);
  await page.locator('#feed-tail').scrollIntoViewIfNeeded();
  await expect(page.locator('#feed [data-job="job-1"]')).toHaveClass(/viewed/);
});

for (const [name, email, elsewhereSignedIn, readFails] of [['the account they sign in to', 'tester@example.test', false],
  ['that account when the first session read after the code fails', 'tester@example.test', false, true], ['nobody when another tab signed in', 'other@example.test', true], ['nobody when the session is of another address', 'other@example.test', false]])
  test(`a mark made before any workspace goes to ${name}`, async ({ page, context }) => {
    await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
    let signedIn = false, down = false; const mine = email === 'tester@example.test';
    const calls = await mockApi(page, {
      'GET /session': () => down ? { abort: true } : signedIn ? session({ user: { id: 'reader', email }, csrfToken: 'account-csrf', capabilities: { ...session().capabilities, viewed: true } }) : { ...guest(), visitor: null },
      'GET /companies/library/report': fullCompanyReport('library'),
      'GET /companies/library/positions': { items: [visibleJob(1)], continuation: { state: 'exhausted', cursor: null } },
      'POST /auth/session': () => { signedIn = true; down = readFails === true; return {}; },
    });
    await page.goto('/companies/library#positions');
    const row = page.locator('#positions [data-job="job-1"]'), popup = page.waitForEvent('popup');
    await row.locator('.posting-link').click(); await (await popup).close(); await page.bringToFront();
    await expect(row).toHaveClass(/viewed/);
    if (elsewhereSignedIn) { signedIn = true; await resumePage(page); }
    else { await page.locator('#header-sign-in').click(); await signInWithCode(page); }
    if (readFails) { const reconnect = page.locator('#retry-session'); await expect(reconnect).toBeVisible(); down = false; await reconnect.click(); }
    await expect(page.locator('#header-sign-in')).toHaveCount(0);
    await expect.poll(() => calls.some(call => call.key === 'GET /workspace')).toBe(true);
    const sent = () => calls.filter(call => call.key.endsWith('/viewed')).map(call => [call.key, call.body.jobId]);
    if (mine) await expect.poll(sent).toEqual([['POST /viewed', 'job-1']]);
    // The other reader's page has read their workspace by now, and shows and sends nothing of this one.
    await page.waitForTimeout(200);
    expect(sent()).toHaveLength(mine ? 1 : 0);
    const opened = page.getByRole('button', { name: 'View positions', exact: true }); if (await opened.isVisible()) await opened.click();
    await (mine ? expect(row).toHaveClass(/viewed/) : expect(row).not.toHaveClass(/viewed/));
  });

async function openPositions(page) {
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Companies', exact: true }).click();
  await page.locator('.company-name.row-link').first().click();
  await page.getByRole('button', { name: 'View positions', exact: true }).click();
}
for (const ending of ['the server refuses it', 'the reader signs out']) test(`a mark on its way when ${ending} is not kept for the next reader`, async ({ page, context }) => {
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const member = id => session({ user: { id, email: `${id}@example.test` }, csrfToken: `${id}-csrf`, capabilities: { ...session().capabilities, viewed: true } });
  let reader = 'first', answer; const answered = new Promise(resolve => { answer = resolve; });
  const calls = await mockApi(page, {
    'GET /session': () => reader ? member(reader) : { ...guest(), visitor: null },
    'GET /companies/library/report': fullCompanyReport('library'),
    'GET /companies/library/positions': { items: [visibleJob(1)], continuation: { state: 'exhausted', cursor: null } },
    'POST /viewed': async () => {
      if (reader === 'second') return { viewed: true };
      await answered; return { status: 401, body: { error: { code: 'unauthenticated', message: 'Sign in.' } } };
    },
    'POST /session/logout': () => { reader = null; return { loggedOut: true }; },
    'POST /auth/session': () => { reader = 'second'; return {}; },
  });
  await page.goto('/companies/library#positions');
  const row = page.locator('#positions [data-job="job-1"]'), popup = page.waitForEvent('popup');
  await row.locator('.posting-link').click(); await (await popup).close(); await page.bringToFront();
  await expect(row).toHaveClass(/viewed/);
  const sent = () => calls.filter(call => call.key === 'POST /viewed').length; await expect.poll(sent).toBe(1);
  if (ending === 'the server refuses it') { reader = null; answer(); await expect(page.locator('#sign-in-dialog')).toBeVisible(); }
  else {
    await page.locator('#account-open').click(); await page.locator('#logout').click();
    await expect(page.locator('#header-sign-in')).toBeVisible(); answer(); await page.locator('#header-sign-in').click();
  }
  await signInWithCode(page, { email: 'second@example.test' });
  await expect(page.locator('#header-sign-in')).toHaveCount(0);
  await expect.poll(() => calls.filter(call => call.key === 'GET /workspace').length).toBeGreaterThan(1);
  // The second reader's page has read their workspace by now.
  await page.waitForTimeout(200); expect(sent()).toBe(1);
  // By links: a new page load would start without marks in any case.
  await openPositions(page); await expect(row).toBeVisible(); await expect(row).not.toHaveClass(/viewed/);
});

test('marks of a visitor whose searches ended go with the kept text when another account arrives', async ({ page, context }) => {
  await context.route('https://employer.test/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Employer source fixture</title>' }));
  const account = session({ user: { id: 'second', email: 'second@example.test' }, csrfToken: 'second-csrf', capabilities: { ...session().capabilities, viewed: true } });
  let arrived = false, ended = false;
  const calls = await mockApi(page, {
    'GET /session': () => arrived ? account : guest(), 'GET /visitor/searches': { items: [] },
    'GET /visitor/workspace': { ...empty(), revision: 1, state: { activeSearchId: null, drafts: { new: 'Typed by the visitor' } } },
    'GET /companies/library/report': fullCompanyReport('library'),
    'GET /companies/library/positions': { items: [visibleJob(1), visibleJob(2)], continuation: { state: 'exhausted', cursor: null } },
    // The first mark waits for another try, the second finds out that the visitor is gone.
    'POST /visitor/viewed': () => ended ? { status: 401, body: { error: { code: 'unauthenticated', message: 'Sign in.' } } } : { status: 503, body: { error: { code: 'unavailable', message: 'Viewed storage unavailable.' } } },
  });
  const row = id => page.locator(`#positions [data-job="${id}"]`), marks = path => calls.filter(call => call.key === `POST ${path}`).length;
  const open = async id => { const popup = page.waitForEvent('popup'); await row(id).locator('.posting-link').click(); await (await popup).close(); await page.bringToFront(); };
  await page.goto('/companies/library#positions'); await expect(row('job-1')).toBeVisible();
  await expect.poll(() => calls.some(call => call.key === 'GET /visitor/workspace')).toBe(true);
  await open('job-1'); await expect.poll(() => marks('/visitor/viewed')).toBe(1); await expect(row('job-1')).toHaveClass(/viewed/);
  ended = true; await open('job-2');
  const reconnect = page.locator('#retry-session'); await expect(reconnect).toBeVisible();
  arrived = true; await reconnect.click(); await expect(page.locator('#header-sign-in')).toHaveCount(0);
  await expect.poll(() => calls.some(call => call.key === 'GET /workspace')).toBe(true);
  // The account's page has read its workspace by now.
  await page.waitForTimeout(200); expect(marks('/viewed')).toBe(0);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Positions', exact: true }).click(); await expect(page.locator('#query')).toHaveValue('');
  await openPositions(page); for (const id of ['job-1', 'job-2']) { await expect(row(id)).toBeVisible(); await expect(row(id)).not.toHaveClass(/viewed/); }
});

for (const kind of ['selection', 'other draft']) test(`a save refused because another device changed its ${kind} is stored without a question`, async ({ page }) => {
  await page.clock.install(); const state = twoDrafts();
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search(), garden] },
    'GET /visitor/searches/search-1/results': completed([]), 'GET /visitor/searches/search-2/results': completed([], 1, 'search-2'),
    'GET /visitor/workspace': state.read, 'PATCH /visitor/workspace': state.save,
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Library draft');
  const now = state.read();
  if (kind === 'selection') state.replace({ ...now, revision: now.revision + 1, state: { ...now.state, activeSearchId: null } });
  else elsewhere(state, { 'search-1': 'Library elsewhere' });
  await page.getByRole('tab', { name: 'Garden desk', exact: true }).click();
  await page.locator('#query').fill('Garden here'); await page.clock.runFor(6000);
  await expect.poll(() => calls.filter(call => call.key === 'PATCH /visitor/workspace').length).toBeGreaterThan(0); await page.clock.runFor(6000);
  await expect.poll(() => state.read().state).toEqual({ activeSearchId: 'search-2', drafts: { 'search-1': kind === 'selection' ? 'Library draft' : 'Library elsewhere', 'search-2': 'Garden here' } });
  await expect(page.locator('#workspace-conflict')).toHaveCount(0); await expect(page.locator('#workspace-sync-status')).toBeEmpty();
  await expect(page.getByRole('tab', { name: 'Garden desk', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Library desk', exact: true }).click();
  await expect(page.locator('#query')).toHaveValue(kind === 'selection' ? 'Library draft' : 'Library elsewhere');
});

test('a search opened on another device does not change the one open here when the reader comes back', async ({ page }) => {
  const state = twoDrafts();
  const calls = await mockApi(page, {
    'GET /session': guest(), 'GET /visitor/searches': { items: [search(), garden] },
    'GET /visitor/searches/search-1/results': completed([]), 'GET /visitor/searches/search-2/results': completed([], 1, 'search-2'),
    'GET /visitor/workspace': state.read, 'PATCH /visitor/workspace': state.save,
  });
  await page.goto('/'); await expect(page.locator('#query')).toHaveValue('Library draft');
  const now = state.read(); state.replace({ ...now, revision: now.revision + 1, state: { ...now.state, activeSearchId: 'search-2' } });
  const before = workspaceReads(calls); await resumePage(page);
  await expect.poll(() => workspaceReads(calls)).toBe(before + 1); await expect(page.locator('#session-private-surfaces')).toHaveAttribute('aria-busy', 'false');
  await expect.poll(() => state.read().state.activeSearchId, { timeout: 10_000 }).toBe('search-1');
  await expect(page.getByRole('tab', { name: 'Library desk', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#query')).toHaveValue('Library draft'); await expect(page.locator('#workspace-conflict')).toHaveCount(0);
});
