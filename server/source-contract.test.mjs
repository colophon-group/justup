// The fixture, the contract and the ingest agree on what Jobseek sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, DAY_MS, SOURCE_WINDOW_MS } from './store.mjs';
import { createFeed } from './feed.mjs';
import { runIngest, createSourceClient, normalizeDocument } from './ingest.mjs';
import { SOURCE_CONTRACT, SOURCE_FIELDS, OPTIONAL_FIELDS, contractProblems } from './source-contract.mjs';
import { createFakeSource, sourceDocument, SOURCE_DOCUMENTS, FAKE_SOURCE } from './fixtures/job-source.mjs';
import { decodeJob, decodeResults } from '../web/src/api/decode.ts';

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
  const [senior, hourly, intern, remote, crossed] = SOURCE_DOCUMENTS.postings.map((posting) => normalizeDocument(posting, iso(start + SOURCE_WINDOW_MS), start, start + SOURCE_WINDOW_MS));
  const kept = (job) => ({ locales: job.locales, employmentTypes: job.employmentTypes, seniority: job.seniority, occupation: job.occupation, salary: job.salary, experience: job.experience,
    locations: job.locations.map(({ id, workplace }) => [id, workplace]) });
  assert.deepEqual(kept(senior), { locales: ['en'], employmentTypes: ['full_time'], seniority: { id: '4', name: 'Senior' }, occupation: { id: '1', name: 'Software Engineer' },
    salary: { min: 115_000, max: 140_000, currency: 'USD', period: 'year' }, experience: { min: 5, max: null, openEnded: true },
    locations: [['2657896', 'hybrid'], ['2921044', 'remote']] });
  assert.deepEqual(kept(hourly), { locales: ['en'], employmentTypes: ['part_time'], seniority: null, occupation: null,
    salary: { min: 19.5, max: null, currency: 'USD', period: 'hour' }, experience: { min: 0.5, max: null, openEnded: true }, locations: [['6252001', 'onsite']] });
  assert.deepEqual(kept(intern), { locales: ['de', 'en'], employmentTypes: [], seniority: { id: '1', name: 'Intern' }, occupation: null,
    salary: { min: 2000, max: null, currency: 'EUR', period: 'month' }, experience: { min: null, max: null, openEnded: false }, locations: [] });
  assert.deepEqual(kept(remote), { locales: [], employmentTypes: [], seniority: null, occupation: null, salary: null,
    experience: { min: 3, max: 4, openEnded: false }, locations: [['1', 'remote']] });
  // A range with its bounds crossed is no pay, and a place without a name keeps its ID and workplace.
  assert.deepEqual([crossed.salary, crossed.employmentTypes, crossed.locations.map(({ id, name, workplace }) => [id, name, workplace])],
    [null, ['full_or_part'], [['5128581', null, 'onsite'], ['6252001', 'United States', 'remote']]]);
  assert.deepEqual([remote.descriptionLocale, remote.lastObserved], ['en', null]);
});

test('pay is unknown when its unit is: another period, or an hourly amount that may be whole units', () => {
  const salary = (fields) => normalizeDocument(sourceDocument('a', AT, fields), iso(AT), AT - DAY_MS, AT).salary;
  assert.equal(salary({ salary_period: 'weekly' }), null); assert.equal(salary({ salary_period: undefined }), null);
  assert.deepEqual(salary({ salary_period: 'hourly', salary_min: 14_999, salary_max: undefined }), { min: 149.99, max: null, currency: 'USD', period: 'hour' });
  assert.equal(salary({ salary_period: 'hourly', salary_min: 2000, salary_max: 15_000 }), null);
  assert.equal(salary({ salary_period: 'hourly', salary_min: 15_000, salary_max: undefined }), null);
  assert.equal(salary({ salary_min: 0, salary_max: 0 }), null, 'zero states no pay');
  assert.deepEqual(salary({ salary_min: 0, salary_max: 90_000 }), { min: null, max: 90_000, currency: 'USD', period: 'year' });
});

test('a sweep in which a field has another type is refused and names the field', async (t) => {
  const wrong = (value) => typeof value === 'number' ? String(value) : typeof value === 'string' ? 7 : typeof value === 'boolean' ? 'true' : 'text';
  for (const field of SOURCE_FIELDS) {
    const line = await sweep(t, 25, (document) => ({ ...document, [field]: wrong(document[field]) }));
    assert.deepEqual([line.status, line.error, line.refused?.malformed, line.fields], ['failed', 'source_field_changed', 25, { [field]: { type: 25 } }], field);
  }
});

test('a sweep without an always-sent field is refused and names the field', async (t) => {
  for (const field of SOURCE_FIELDS.filter((name) => SOURCE_CONTRACT[name].always)) {
    const line = await sweep(t, 25, (document) => without(document, field));
    assert.deepEqual([line.status, line.error, line.fields], ['failed', 'source_field_missing', { [field]: { missing: 25 } }], field);
  }
  const line = await sweep(t, 25, (document) => ({ ...document, location_names: ['Zurich'] }));
  assert.deepEqual([line.error, line.fields], ['source_field_changed', { location_names: { length: 25 } }]);
});

test('a thousand hits without an optional field are refused; 999 are not', async (t) => {
  for (const field of OPTIONAL_FIELDS) {
    const refused = await sweep(t, 1000, (document) => without(document, field));
    assert.deepEqual([refused.error, refused.fields], ['source_field_missing', { [field]: { missing: 1000 } }], field);
  }
  const accepted = await sweep(t, 999, (document) => without(document, 'seniority_id'));
  assert.deepEqual([accepted.status, accepted.seen, accepted.fields], ['succeeded', 999, undefined]);
});

test('null in an optional field is an absent value; in a field that is always sent it is a wrong type', async (t) => {
  const nulled = (field, share) => { let index = 0; return (document) => index++ % 100 < share ? { ...document, [field]: null } : document; };
  for (const field of OPTIONAL_FIELDS) {
    const most = await sweep(t, 1000, nulled(field, 86));
    assert.deepEqual([most.status, most.seen, most.failed, most.fields], ['succeeded', 1000, 0, undefined], field);
    const all = await sweep(t, 1000, nulled(field, 100));
    assert.deepEqual([all.error, all.fields], ['source_field_missing', { [field]: { missing: 1000 } }], field);
  }
  for (const field of SOURCE_FIELDS.filter((name) => SOURCE_CONTRACT[name].always)) {
    const line = await sweep(t, 100, nulled(field, 86));
    assert.deepEqual([line.error, line.fields], ['source_field_changed', { [field]: { type: 86 } }], field);
  }
});

test('a changed type is refused by its share of the hits that carry the field, however few they are', async (t) => {
  // Seniority occurs in 13.5% of the window: 135 of 1,000 hits, with `wrong` of them changed.
  const seniority = (wrong) => { let index = 0; return (document) => { const n = index++; return n >= 135 ? without(without(document, 'seniority_id'), 'seniority_name')
    : { ...document, seniority_id: n < wrong ? '4' : 4 }; }; };
  const refused = await sweep(t, 1000, seniority(135));
  assert.deepEqual([refused.error, refused.refused.malformed, refused.fields], ['source_field_changed', 135, { seniority_id: { type: 135 } }]);
  assert.equal((await sweep(t, 1000, seniority(28))).error, 'source_field_changed');
  // A fifth of the carriers, or fewer than 25, is not a change of the source.
  const accepted = await sweep(t, 1000, seniority(27));
  assert.deepEqual([accepted.status, accepted.failed, accepted.fields], ['succeeded', 27, { seniority_id: { type: 27 } }]);
});

test('values the ingest cannot use are counted per field, do not refuse a sweep and are stored as unknown', async (t) => {
  const line = await sweep(t, 30, (document) => ({ ...document, employment_type: 'seasonal', location_types: ['orbit', 'remote'], salary_period: 'weekly' }));
  assert.deepEqual([line.status, line.seen, line.unusedValues], ['succeeded', 30, { employment_type: 30, location_types: 30, salary_period: 30 }]);
  assert.ok(!JSON.stringify(line).includes('seasonal'));
  const partial = await sweep(t, 30, (document) => ({ ...document, salary_min: 180_000, salary_max: 18_000, location_direct_ids: [1000000001, 2921044], location_names: ['', 'Germany'] }));
  assert.deepEqual([partial.status, partial.seen, partial.failed, partial.unusedValues], ['succeeded', 30, 0, { location_names: 30, salary_min: 30 }]);
  // The table of places names a known place, so nothing is lost without the name of the source.
  assert.equal((await sweep(t, 30, (document) => ({ ...document, location_names: ['', ''] }))).unusedValues, undefined);
});

test('whatever the source sends, every stored posting reaches the page through the browser decoder', async (t) => {
  const strings = ['', ' ', '_none', '\u0000\u001f', 'x'.repeat(5000), '\ud800', '\u202eabc', '<b>&amp;</b>', '__proto__', 'constructor', 'null', '\u{1F680}', 'https://user:pw@x.example/', 'javascript:alert(1)', 'http://[', 'http://\u{1F680}.example/a b'];
  const integers = [0, -0, -1, 1, 99, 100, 2 ** 31 - 1, 2 ** 31, 1e12, -(2 ** 53), Number.MAX_SAFE_INTEGER, 1e300];
  const wrong = [null, {}, [null], [{}]];
  const template = sourceDocument('template', AT);
  const variants = Object.entries(template).filter(([field]) => field !== 'id').flatMap(([field, value]) =>
    [...(typeof value === 'string' ? strings : typeof value === 'number' ? [...integers, 0.5] : typeof value === 'boolean' ? [true, false] : typeof value[0] === 'string' ? strings.map((text) => [text, text]) : integers.map((number) => [number, number])),
      ...wrong].map((strange) => ({ [field]: strange })));
  // Every pair of bounds, in every period and with a strange currency.
  const bounds = [undefined, 0, -1, 1, 1951, 14_999, 15_000, 18_000, 180_000, 1e12];
  for (const salary_period of ['yearly', 'monthly', 'hourly', 'weekly', undefined]) for (const salary_min of bounds) for (const salary_max of bounds)
    variants.push({ salary_period, salary_min, salary_max, salary_currency: variants.length % 2 ? '' : 'EUR' });
  variants.push({ location_direct_ids: Array(200).fill(7), location_names: Array(200).fill(''), location_types: Array(200).fill('orbit') });
  const store = openStore(); t.after(() => store.close());
  const source = createFakeSource({ jobs: variants.map((_, index) => sourceDocument(`job-${index}`, AT - DAY_MS - index * 1000)) });
  const changed = (document) => Object.fromEntries(Object.entries({ ...document, ...variants[Number(document.id.slice(4))] }).filter(([, value]) => value !== undefined));
  source.page = (search, result) => search.collection === 'job_posting' ? { ...result, hits: result.hits.map(({ document }) => ({ document: changed(document) })) } : result;
  const client = createSourceClient({ ...FAKE_SOURCE, fetch: source.fetch, now: () => AT, sleep: async () => {} });
  const summary = await runIngest({ store, client, now: () => AT });
  const feed = createFeed({ db: store.db, now: () => AT, cursorSecret: 'x'.repeat(32) }), viewer = { account: { id: 'a' }, access: { fullAccess: true } };
  const items = [];
  for (let cursor; ;) {
    const page = feed.searchResults({}, { scope: {}, viewer, limit: 50, cursor });
    items.push(...JSON.parse(JSON.stringify(page.items)));
    cursor = page.continuation.cursor;
    if (!cursor) break;
  }
  assert.equal(items.length, summary.seen); assert.ok(summary.seen > 500 && summary.failed > 0, `${summary.seen} stored, ${summary.failed} malformed`);
  for (const item of items) assert.doesNotThrow(() => decodeJob(item), JSON.stringify(variants[Number(item.id.slice(4))]).slice(0, 200));
  const page = { searchId: 's', revision: 1, items, continuation: { state: 'exhausted', cursor: null } };
  assert.equal(decodeResults(page).items.length, items.length);
});
