// Test-only minimal v1 contract fixtures. Never included in the deployed static tree.
import { mkdir } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
export const search = (revision = 1, query = 'Remote library jobs') => ({ id: 'search-1', revision, query, title: 'Library desk', description: 'Metadata only; not a visible summary.', configuration: {}, options: { followedOnly: false, postingLanguages: [] }, status: 'ready', requirements: [{ text: 'Remote work', handling: 'primary' }, { text: 'No night shifts', handling: 'residual_ai' }], warnings: [{ code: 'incomplete_salary_evidence', message: 'Salary evidence is not available for every posting.' }] });
export const postingLanguageCatalogue = { postingLanguages: [{ id: 'en', name: 'English' }], emptySelection: 'any', selectionOperator: 'or', queryCombination: 'intersection' };
export const company = { id: 'library', name: 'Test Library', description: 'A test-only public library.', coverage: { state: 'imported_snapshot' }, sources: [{ url: 'https://employer.test/careers' }] };
export const job = index => ({ id: `job-${index}`, title: `Librarian ${index}`, company, sourceUrl: `https://employer.test/careers/${index}`, firstObserved: '2026-10-31T08:00:00Z', locations: [{ name: 'London', workplace: 'remote' }], employmentTypes: ['full_time'], postingLanguages: ['en'], salary: null });
export const session = (overrides = {}) => {
  const result = { user: { id: 'reader', email: 'tester@example.test' }, visitor: null, csrfToken: 'test-only-csrf', access: overrides.user === null ? access.visitor : { ...access.plus, until: '9999-12-31T23:59:59.000Z' }, plusOnSale: true, capabilities: { search: true, companyRequests: true, follows: false, viewed: true, preferences: false, sse: false, hiddenMatchCounts: false }, authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: { siteKey: '1x00000000000000000000AA', action: 'sign_in_code', required: false }, pendingCode: null, codesResumeAt: null }, policies: { locale:'en', reviewedLocale:'en', fallback:false, reviewed: true, version: 'test-v1', privacyUrl: '/privacy.html', usageUrl: '/usage.html' }, ...overrides };
  if (result.user === null && result.policies.reviewed) {
    // Most browser journeys use the real clock; deadline behavior has its own clock-controlled tests.
    if (!Object.hasOwn(overrides, 'visitor')) result.visitor = { id: 'visitor-1', expiresAt: '9999-12-31T23:59:59.000Z' };
    result.capabilities = { ...result.capabilities, visitorSearch: overrides.capabilities?.visitorSearch ?? result.visitor !== null };
  }
  return result;
};
// Session access in the server's own kinds (server/entitlements.mjs), one per state the results panel shows.
export const access = {
  visitor: { kind: 'guest', fullAccess: false, legacy: false, billingEnabled: false },
  freePeriodEnded: { kind: 'expired', ended: 'free_period', fullAccess: false, legacy: false, billingEnabled: false, description: 'Your free period has ended.' },
  paidEnded: { kind: 'expired', ended: 'paid', fullAccess: false, legacy: false, billingEnabled: false, description: 'Paid access has ended.' },
  openEnded: { kind: 'free', fullAccess: true, legacy: false, billingEnabled: false, until: null },
  freeWeek: { kind: 'free', fullAccess: true, legacy: false, billingEnabled: false, until: '2026-12-17T12:00:00.000Z' },
  welcomeMonth: { kind: 'free', fullAccess: true, legacy: true, billingEnabled: false, until: '2027-01-05T12:00:00.000Z' },
  plus: { kind: 'paid', subscribed: true, fullAccess: true, legacy: false, billingEnabled: false, plan: 'monthly', until: '2027-01-10T12:00:00.000Z' },
};
export const capture = async (page, name) => {
  const directory = process.env.JUSTUP_CAPTURE_DIR;
  if (!directory) return;
  if (!isAbsolute(directory)) throw new Error('JUSTUP_CAPTURE_DIR must be an absolute review-artifact directory.');
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, name + '.png'), fullPage: false });
};
export const completed = (items = [job(1)], revision = 1, searchId = 'search-1') => ({ searchId, revision, items, continuation: { state: 'exhausted', cursor: null, retryAfterMs: null }, ai: { status: 'not_required' } });
export const task = (id, status = 'pending', result = null, kind = 'search_intent') => ({ id, kind, status, createdAt: '2026-10-31T08:00:00Z', updatedAt: '2026-10-31T08:00:01Z', result, error: null });
export const proposal = (overrides = {}) => ({ proposalId: 'proposal-1', searchId: 'search-1', expectedRevision: 1, query: 'Library jobs with visa support', title: 'Library desk', configuration: { schemaVersion: 1, filters: {}, residualAi: null }, requirements: [], warnings: [], ...overrides });
export const companyRequest = (overrides = {}) => {
  const status = overrides.status || 'candidate';
  return { id: 'request-1', input: 'Library', scope: null, status, candidate: status === 'candidate' || status === 'accepted' ? company : null, previewRevision: status === 'candidate' || status === 'accepted' ? 1 : null, clarification: null, taskId: null, createdAt: '2026-10-31T08:00:00Z', ...overrides };
};
export async function mockApi(page, handlers = {}) {
  const calls = [];
  const emptyWorkspace = () => ({ revision: 0, state: { activeSearchId: null, drafts: {} }, viewed: [], recoveredDrafts: [] });
  const workspaces = new Map(); let owner = null;
  const currentWorkspace = key => { if (!workspaces.has(key)) workspaces.set(key, emptyWorkspace()); return workspaces.get(key); };
  const replaceState = (key, state) => { const previous = currentWorkspace(key); workspaces.set(key, { ...previous, revision: previous.revision + 1, state }); };
  // The server's searchCreated and searchDeleted (server/visitor.mjs): creation moves the submitted new draft to
  // the search, unless the reader has since typed or selected something else; deletion drops the search's draft and selection.
  const searchCreated = (key, search, rawQuery) => {
    const { activeSearchId, drafts: { new: draft, ...drafts } } = currentWorkspace(key).state;
    if (draft === undefined ? activeSearchId !== null : draft.trim() !== rawQuery.trim()) return;
    replaceState(key, { activeSearchId: activeSearchId ?? search.id, drafts: { ...drafts, [search.id]: draft ?? rawQuery } });
  };
  const searchDeleted = (key, id) => {
    const { activeSearchId, drafts: { [id]: draft, ...drafts } } = currentWorkspace(key).state;
    if (draft === undefined && activeSearchId !== id) return;
    replaceState(key, { activeSearchId: activeSearchId === id ? null : activeSearchId, drafts });
  };
  await page.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v1', '');
    const key = `${request.method()} ${path}`;
    const call = { key, url, body: request.postDataJSON(), headers: request.headers() }; calls.push(call);
    let result = handlers[key]; if (typeof result === 'function') result = await result(call, calls);
    if (result === undefined) {
      if (key === 'GET /session') result = session();
      else if (key === 'GET /search-options' || key === 'GET /visitor/search-options') result = postingLanguageCatalogue;
      else if (key === 'GET /searches' || key === 'GET /visitor/searches') result = { items: [] };
      else if (key === 'GET /workspace' || key === 'GET /visitor/workspace') result = structuredClone(currentWorkspace(path.startsWith('/visitor/') ? 'visitor' : owner));
      else if (key === 'PATCH /workspace' || key === 'PATCH /visitor/workspace') {
        const workspaceOwner = path.startsWith('/visitor/') ? 'visitor' : owner;
        const previous = currentWorkspace(workspaceOwner);
        if (call.body.expectedRevision !== previous.revision) result = { status: 409, body: { error: { code: 'revision_conflict', message: 'Workspace changed.' } } };
        else { result = { ...previous, revision: previous.revision + 1, state: { activeSearchId: call.body.activeSearchId, drafts: call.body.drafts } }; workspaces.set(workspaceOwner, structuredClone(result)); }
      }
      else if (key === 'POST /viewed' || key === 'POST /visitor/viewed') {
        const state = currentWorkspace(path.startsWith('/visitor/') ? 'visitor' : owner);
        if (!state.viewed.some(item => item.jobId === call.body.jobId)) state.viewed.push({ jobId: call.body.jobId, firstViewedAt: '2026-11-01T12:00:00.000Z' });
        result = { viewed: true };
      }
      else if (key === 'POST /auth/code' || key === 'POST /account/deletion-code') result = { requested: true };
      else if (key === 'GET /companies') result = { items: [company] };
      else if (key === 'GET /companies/library') result = company;
      else result = { status: 503, body: { error: { code: 'unavailable', message: 'Endpoint unavailable in this test.' } } };
    }
    if ((key === 'GET /companies' || key === 'GET /account/companies') && Array.isArray((result.body || result).items)) {
      const { items } = result.body || result, page = { nextCursor: null, total: items.length, monitoring: 0, ...(result.body || result) };
      result = result.body ? { ...result, body: page } : page;
    }
    const status = result.httpStatus || (typeof result.status === 'number' ? result.status : 200), succeeded = !result.abort && status < 400;
    const changedSearch = path.match(/^(\/visitor)?\/searches(?:\/([^/]+))?$/);
    if (succeeded && changedSearch) {
      const [, visitor, id] = changedSearch, workspaceOwner = visitor ? 'visitor' : owner;
      if (request.method() === 'POST' && !id) searchCreated(workspaceOwner, (result.body || result).search, call.body.query);
      if (request.method() === 'DELETE' && id) searchDeleted(workspaceOwner, id);
    }
    if (key === 'GET /session' && succeeded) {
      const next = (result.body || result).user?.id || 'visitor';
      if (owner === 'visitor' && next !== 'visitor') {
        const incoming = currentWorkspace('visitor'), member = currentWorkspace(next);
        const incomingDrafts = { ...incoming.state.drafts }, newDraft = incomingDrafts.new; delete incomingDrafts.new;
        const drafts = { ...member.state.drafts, ...incomingDrafts }, recoveredDrafts = [...member.recoveredDrafts];
        if (newDraft !== undefined && !Object.hasOwn(drafts, 'new')) drafts.new = newDraft;
        else if (newDraft !== undefined && newDraft !== drafts.new) recoveredDrafts.push({ id: 'fixture-recovered', text: newDraft, createdAt: '2026-11-01T12:00:00.000Z' });
        workspaces.set(next, { ...member, revision: member.revision + 1, recoveredDrafts, viewed: [...member.viewed, ...incoming.viewed], state: { activeSearchId: incoming.state.activeSearchId ?? member.state.activeSearchId, drafts } });
      } else if (owner !== 'visitor' && next === 'visitor') workspaces.set('visitor', emptyWorkspace());
      owner = next;
    }
    if (result.abort) { await route.abort(); return; }
    await route.fulfill({ status, contentType: 'application/json', headers: result.headers || {}, body: JSON.stringify(result.body || result) });
  });
  return calls;
}
