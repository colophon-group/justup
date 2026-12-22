import test from 'node:test';
import assert from 'node:assert/strict';
import type { Company, CompanySetup } from '../../api/types.ts';
import {
  canPrioritize, catalogueCount, catalogueEmptyState, catalogueEndLine, catalogueStatus, companyCountText, monitoringCount, requestNotes,
} from './presentation.ts';

const AT = Date.parse('2026-12-01T12:00:00.000Z');
const monitoring: CompanySetup = { state: 'monitoring', updatedAt: '2026-12-01T00:00:00.000Z', verifiedAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-02T00:00:00.000Z' };
const company = (coverage: string | undefined, setup?: CompanySetup): Company =>
  ({ id: `${coverage}-${setup?.state ?? 'none'}`, name: 'Company', ...(coverage ? { coverage: { state: coverage } } : {}), ...(setup ? { setup } : {}) });
const shown = (item: Company, at: number | null = AT) => {
  const { tone, label, note } = catalogueStatus(item, 'en', at);
  return [tone, label, note];
};

test('a shared setup record decides the status, and the note never claims what the company lacks', () => {
  assert.deepEqual(shown(company('imported_snapshot', monitoring)), ['monitoring', 'Monitoring', 'Company career pages']);
  assert.deepEqual(shown(company('being_added')), ['configuring', 'Being added', 'Jobs not available yet']);
  assert.deepEqual(shown(company('requested', monitoring)), ['monitoring', 'Monitoring', 'Company career pages']);
  assert.deepEqual(shown(company('requested', { state: 'queued', updatedAt: '2026-12-01T00:00:00.000Z' })), ['configuring', 'Monitoring setup pending', 'Jobs not available yet']);
  assert.deepEqual(shown(company('requested', { state: 'in_progress', updatedAt: '2026-12-01T00:00:00.000Z' })), ['configuring', 'Setting up monitoring', 'Jobs not available yet']);
  // An imported company being set up already has listings.
  assert.deepEqual(shown(company('imported_snapshot', { state: 'queued', updatedAt: '2026-12-01T00:00:00.000Z' })), ['configuring', 'Monitoring setup pending', null]);
  assert.deepEqual(shown(company('imported_snapshot', { state: 'blocked', updatedAt: '2026-12-01T00:00:00.000Z' })), ['attention', 'Monitoring evidence unavailable', 'Updates paused']);
  assert.deepEqual(shown(company('requested', { state: 'blocked', updatedAt: '2026-12-01T00:00:00.000Z' })), ['attention', 'Monitoring evidence unavailable', 'Jobs not available yet']);
});

test('monitoring is shown only while its receipt is current on the server clock', () => {
  assert.deepEqual(shown(company('imported_snapshot', monitoring), Date.parse(monitoring.expiresAt)), ['attention', 'Monitoring evidence unavailable', 'Updates paused']);
  assert.deepEqual(shown(company('imported_snapshot', monitoring), null), ['attention', 'Monitoring evidence unavailable', 'Updates paused']);
});

test('a lapsed monitoring record does not say that updates of an imported company are paused', () => {
  const coverage = { state: 'imported_snapshot', verifiedAt: '2026-12-01T09:05:00.000Z' };
  const expired = { ...company('imported_snapshot', monitoring), coverage };
  assert.deepEqual(shown(expired, Date.parse(monitoring.expiresAt)), ['attention', 'Monitoring evidence unavailable', 'Listings updated 1 Dec, 09:05 UTC']);
  assert.deepEqual(shown({ ...company('imported_snapshot', { state: 'blocked', updatedAt: '2026-12-01T00:00:00.000Z' }), coverage }), ['attention', 'Monitoring evidence unavailable', 'Listings updated 1 Dec, 09:05 UTC']);
});

test('without a setup record the coverage state decides, and an imported company says when its listings were updated, not that it is monitored', () => {
  const unrecorded: CompanySetup = { state: 'blocked', updatedAt: null };
  assert.deepEqual(shown(company('imported_snapshot', unrecorded)), ['recorded', 'In the company catalogue', null]);
  const imported = { ...company('imported_snapshot', unrecorded), coverage: { state: 'imported_snapshot', verifiedAt: '2026-12-01T09:05:59.000Z' } };
  assert.deepEqual(shown(imported), ['recorded', 'In the company catalogue', 'Listings updated 1 Dec, 09:05 UTC']);
  assert.equal(catalogueStatus(imported, 'de', AT).note, 'Stellenanzeigen aktualisiert: 1. Dez., 09:05 UTC');
  assert.deepEqual(shown({ ...imported, coverage: { ...imported.coverage, verifiedAt: null } }), ['recorded', 'In the company catalogue', null]);
  assert.deepEqual(shown(company('requested')), ['configuring', 'Identity requested · collection not confirmed', 'Jobs not available yet']);
  assert.deepEqual(shown(company('monitoring')), ['monitoring', 'Monitoring', 'Company career pages']);
  assert.deepEqual(shown(company(undefined)), ['recorded', 'Coverage not reported', null]);
  assert.deepEqual(catalogueStatus(company('requested'), 'de', AT).note, 'Stellen noch nicht verfügbar');
});

test('priority is offered only for a company being set up', () => {
  assert.equal(canPrioritize(catalogueStatus(company('requested'), 'en', AT)), true);
  assert.equal(canPrioritize(catalogueStatus(company('imported_snapshot', monitoring), 'en', AT)), false);
  assert.equal(canPrioritize(catalogueStatus(company('imported_snapshot'), 'en', AT)), false);
});

test('count and monitoring figures appear only for a whole list', () => {
  const items = [company('imported_snapshot', monitoring), company('requested'), company('monitoring')];
  assert.equal(catalogueCount(items, true), 3);
  assert.equal(catalogueCount(items, false), null);
  assert.equal(monitoringCount(items, true, AT), 2);
  assert.equal(monitoringCount(items, false, AT), null);
  assert.equal(companyCountText(1, 'en'), '1 company');
  assert.equal(companyCountText(20, 'en'), '20 companies');
  assert.equal(companyCountText(1, 'fr'), '1 entreprise');
  assert.equal(companyCountText(1200, 'de'), '1.200 Unternehmen');
  assert.equal(companyCountText(2, 'es'), '2 empresas');
});

test('each view has its own empty state and end line', () => {
  assert.deepEqual(catalogueEmptyState('all', 'zzzz', false), { heading: 'Not in our edition. Yet.', body: 'We don’t monitor a company matching “{query}”.', action: 'request-query' });
  assert.deepEqual(catalogueEmptyState('all', '', false), { heading: 'Not in our edition. Yet.', body: null, action: 'request' });
  assert.equal(catalogueEmptyState('followed', '', false).heading, 'Your companies start here.');
  assert.equal(catalogueEmptyState('followed', 'x', true).heading, 'No followed companies match.');
  assert.equal(catalogueEmptyState('followed', '', false).action, 'browse-all');
  assert.equal(catalogueEmptyState('requested', '', false).heading, 'Every edition needs its sources.');
  assert.equal(catalogueEmptyState('requested', 'x', true).heading, 'No requested companies match.');
  assert.equal(catalogueEndLine('all', ''), 'All companies in our catalogue.');
  assert.equal(catalogueEndLine('followed', ''), 'All your followed companies.');
  assert.equal(catalogueEndLine('requested', ''), 'All your requested companies.');
  assert.equal(catalogueEndLine('followed', 'lib'), 'All matching companies.');
});

test('requested rows show the priority grant and the request day', () => {
  assert.deepEqual(requestNotes({ priority: 'premium', createdAt: '2026-12-06T23:30:00.000Z' }, 'en'), ['Priority request', 'Requested 6 Dec']);
  assert.deepEqual(requestNotes({ priority: 'standard', createdAt: '2026-12-06T08:00:00.000Z' }, 'de'), ['Standardanfrage', 'Angefragt am 6. Dez.']);
  // One company, so the French and Spanish participles are singular.
  assert.deepEqual(requestNotes({ createdAt: '2026-12-06T08:00:00.000Z' }, 'fr'), ['Demandée le 6 déc.']);
  assert.deepEqual(requestNotes({ createdAt: '2026-12-06T08:00:00.000Z' }, 'es'), ['Solicitada el 6 dic']);
  assert.deepEqual(requestNotes({}, 'en'), []);
});
