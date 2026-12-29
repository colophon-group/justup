// The account catalogue and the priority action bind their owner, view and grant.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient } from './client.ts';
import { decodeAccountCompanyPage, decodeCompanyRequest } from './decode.ts';
import type { Session } from './types.ts';

const row = { id: 'meridian', name: 'Meridian', coverage: { state: 'requested' } };
const page = { accountId: 'reader', view: 'followed', items: [row], nextCursor: null, total: 1, monitoring: 0, coverage: { kind: 'imported_snapshot' } };

test('account catalogue pages carry their owner and must answer the requested view', () => {
  assert.deepEqual(decodeAccountCompanyPage(page, 'followed'), { accountId: 'reader', view: 'followed', items: [row], nextCursor: null, total: 1, monitoring: 0 });
  assert.throws(() => decodeAccountCompanyPage(page, 'requested'));
  assert.throws(() => decodeAccountCompanyPage({ ...page, accountId: '' }, 'followed'));
  assert.throws(() => decodeAccountCompanyPage({ ...page, items: [row, row] }, 'followed'));
});

test('accepted requests keep their priority grant and request day', () => {
  const request = { id: 'r', input: 'Meridian', status: 'accepted', candidate: null, previewRevision: 1, companyId: 'meridian', createdAt: '2026-12-06T08:00:00.000Z',
    setup: { companyId: 'meridian', revision: 1, state: 'queued', reason: 'operator_handoff_pending', nextAction: 'await_setup', updatedAt: '2026-12-06T08:00:00.000Z', priority: 'premium' } };
  const decoded = decodeCompanyRequest(request);
  assert.equal(decoded.priority, 'premium');
  assert.equal(decoded.createdAt, '2026-12-06T08:00:00.000Z');
  assert.throws(() => decodeCompanyRequest({ ...request, setup: { ...request.setup, priority: 'gold' } }));
  assert.equal(decodeCompanyRequest({ ...request, status: 'candidate', setup: null }).priority, undefined);
});

test('a request carries a known reason code, and an unknown one reads as none', () => {
  const request = { id: 'r', input: 'Meridian', status: 'unresolved', candidate: null, previewRevision: 1 };
  for (const reason of ['research_limit_own', 'research_limit_free', 'research_limit_free_month', 'research_limit_day', 'research_limit_month', 'research_unavailable', 'research_interrupted', 'official_website_needed', 'websites_conflict'] as const) assert.equal(decodeCompanyRequest({ ...request, reason }).reason, reason);
  assert.equal(decodeCompanyRequest({ ...request, reason: 'research_limit_day', reasonAt: '2026-12-06T08:00:00.000Z' }).reasonAt, '2026-12-06T08:00:00.000Z');
  assert.equal(decodeCompanyRequest({ ...request, reason: 'Some server text' }).reason, undefined);
  assert.equal(decodeCompanyRequest(request).reason, undefined);
});

test('the client reads the account view with its criteria and posts priority with a request key', async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const client = new ApiClient({ fetch: async (url, init) => {
    sent.push({ url: String(url), init: init! });
    return String(url).includes('/priority') ? Response.json({ request: { id: 'r', input: 'Meridian', status: 'accepted', candidate: null, previewRevision: 1, companyId: 'meridian' } }) : Response.json(page);
  } });
  client.setSession({ user: { id: 'reader' }, csrfToken: 'csrf' } as Session);
  await client.getAccountCompanyPage('followed', 'mer', 'next');
  assert.equal(sent[0]!.url, '/api/v1/account/companies?view=followed&q=mer&limit=20&cursor=next');
  const request = await client.prioritizeCompany('meridian', 'priority-1');
  assert.equal(request.companyId, 'meridian');
  assert.equal(sent[1]!.url, '/api/v1/account/companies/meridian/priority');
  assert.equal(sent[1]!.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(sent[1]!.init.body)), { requestKey: 'priority-1' });
});
