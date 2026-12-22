// The fixture, the contract and the ingest agree on what Jobseek sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, DAY_MS, SOURCE_WINDOW_MS } from './store.mjs';
import { runIngest, createSourceClient, normalizeDocument } from './ingest.mjs';
import { SOURCE_CONTRACT, SOURCE_FIELDS, OPTIONAL_FIELDS, contractProblems } from './source-contract.mjs';
import { createFakeSource, sourceDocument, SOURCE_DOCUMENTS, FAKE_SOURCE } from './fixtures/job-source.mjs';

const AT = Date.parse('2026-11-01T12:00:00.000Z'), iso = (ms) => new Date(ms).toISOString();
const without = (document, field) => Object.fromEntries(Object.entries(document).filter(([name]) => name !== field));

// Sweeps `count` postings, each changed by `change`, into an empty store and returns the log line.
async function sweep(t, count, change) {
  const store = openStore(); t.after(() => store.close());
  const source = createFakeSource();
  // Rewritten after the source has filtered, so a field the filter reads can be changed too.
  source.jobs.push(...Array.from({ length: count }, (_, index) => sourceDocument(`job-${index}`, AT - DAY_MS - index * 1000)));
  source.page = (search, result) => search.collection === 'job_posting' ? { ...result, hits: result.hits.map(({ document }) => ({ document: change(document) })) } : result;
  const client = createSourceClient({ ...FAKE_SOURCE, fetch: source.fetch, now: () => AT, sleep: async () => {} });
  let line;
  await runIngest({ store, client, now: () => AT, log: (value) => { line = value; } }).catch(() => {});
  return line;
}

test('every fixture document meets the contract, and together they hold every requested field and no other', () => {
  const { postings } = SOURCE_DOCUMENTS;
  for (const posting of postings) assert.deepEqual(contractProblems(posting), [], posting.title);
  assert.deepEqual([...new Set(postings.flatMap(Object.keys))].sort(), [...SOURCE_FIELDS].sort());
  // What the contract calls optional is what some fixture document lacks.
  assert.deepEqual(OPTIONAL_FIELDS.filter((field) => postings.every((posting) => Object.hasOwn(posting, field))), []);
});

test('the fixture documents are stored exactly so', () => {
  const start = Math.min(...SOURCE_DOCUMENTS.postings.map((posting) => posting.first_seen_at)) * 1000;
  const [senior, hourly, intern, remote] = SOURCE_DOCUMENTS.postings.map((posting) => normalizeDocument(posting, iso(start + SOURCE_WINDOW_MS), start, start + SOURCE_WINDOW_MS));
  const kept = (job) => ({ locales: job.locales, employmentTypes: job.employmentTypes, seniority: job.seniority, occupation: job.occupation, salary: job.salary, experience: job.experience,
    locations: job.locations.map(({ id, workplace, geoType }) => [id, workplace, geoType]) });
  assert.deepEqual(kept(senior), { locales: ['en'], employmentTypes: ['full_time'], seniority: { id: '4', name: 'Senior' }, occupation: { id: '1', name: 'Software Engineer' },
    salary: { min: 115_000, max: 140_000, currency: 'USD', period: 'year' }, experience: { min: 5, max: null, openEnded: true },
    locations: [['2657896', 'hybrid', 'city'], ['2921044', 'remote', 'country']] });
  assert.deepEqual(kept(hourly), { locales: ['en'], employmentTypes: ['part_time'], seniority: null, occupation: null,
    salary: { min: 19.5, max: null, currency: 'USD', period: 'hour' }, experience: { min: 0.5, max: null, openEnded: true }, locations: [['6252001', 'onsite', 'country']] });
  assert.deepEqual(kept(intern), { locales: ['de', 'en'], employmentTypes: [], seniority: { id: '1', name: 'Intern' }, occupation: null,
    salary: { min: 2000, max: null, currency: 'EUR', period: 'month' }, experience: { min: null, max: null, openEnded: false }, locations: [] });
  assert.deepEqual(kept(remote), { locales: [], employmentTypes: [], seniority: null, occupation: null, salary: null,
    experience: { min: 3, max: 4, openEnded: false }, locations: [['1', 'remote', 'macro']] });
  assert.deepEqual([remote.descriptionLocale, remote.lastObserved], ['en', null]);
});

test('pay is unknown when its unit is: another period, or an hourly amount that may be whole units', () => {
  const salary = (fields) => normalizeDocument(sourceDocument('a', AT, fields), iso(AT), AT - DAY_MS, AT).salary;
  assert.equal(salary({ salary_period: 'weekly' }), null); assert.equal(salary({ salary_period: undefined }), null);
  assert.deepEqual(salary({ salary_period: 'hourly', salary_min: 14_999, salary_max: undefined }), { min: 149.99, max: null, currency: 'USD', period: 'hour' });
  assert.equal(salary({ salary_period: 'hourly', salary_min: 2000, salary_max: 15_000 }), null);
  assert.equal(salary({ salary_period: 'hourly', salary_min: 15_000, salary_max: undefined }), null);
});

test('a sweep in which a field has another type is refused and names the field', async (t) => {
  const wrong = (value) => typeof value === 'number' ? String(value) : typeof value === 'string' ? 7 : typeof value === 'boolean' ? 'true' : 'text';
  for (const field of SOURCE_FIELDS) {
    const line = await sweep(t, 25, (document) => ({ ...document, [field]: wrong(document[field]) }));
    assert.deepEqual([line.status, line.error, line.refused?.malformed, line.fields], ['failed', 'sweep_incomplete', 25, { [field]: 'type' }], field);
  }
});

test('a sweep without an always-sent field is refused and names the field', async (t) => {
  for (const field of SOURCE_FIELDS.filter((name) => SOURCE_CONTRACT[name].always)) {
    const line = await sweep(t, 25, (document) => without(document, field));
    assert.deepEqual([line.status, line.error, line.fields], ['failed', 'sweep_incomplete', { [field]: 'missing' }], field);
  }
  const line = await sweep(t, 25, (document) => ({ ...document, location_names: ['Zurich'] }));
  assert.deepEqual([line.error, line.fields], ['sweep_incomplete', { location_names: 'length' }]);
});

test('a thousand hits without an optional field are refused; 999 are not', async (t) => {
  for (const field of OPTIONAL_FIELDS) {
    const refused = await sweep(t, 1000, (document) => without(document, field));
    assert.deepEqual([refused.error, refused.fields], ['source_field_missing', { [field]: 'missing' }], field);
  }
  const accepted = await sweep(t, 999, (document) => without(document, 'seniority_id'));
  assert.deepEqual([accepted.status, accepted.seen, accepted.fields], ['succeeded', 999, undefined]);
});

test('unknown words are counted per field, do not refuse a sweep and are stored as unknown', async (t) => {
  const line = await sweep(t, 30, (document) => ({ ...document, employment_type: 'seasonal', location_types: ['orbit', 'remote'], salary_period: 'weekly' }));
  assert.deepEqual([line.status, line.seen, line.unknownWords], ['succeeded', 30, { employment_type: 30, location_types: 30, salary_period: 30 }]);
  assert.ok(!JSON.stringify(line).includes('seasonal'));
});
