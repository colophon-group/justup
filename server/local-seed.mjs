// Synthetic data for the local run. Every write goes through the product's own
// paths: the store import, the Wire publication, the HTTP API with the local
// queue runner, the operator setup command and the entitlement ledger.
// Company names are invented; posting links use example.test hosts, and
// identity and career-page links use example.com hosts, which the company and
// coverage validators accept.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { TEST_TOKEN } from './local-providers.mjs';
import { DAY_MS, SOURCE_WINDOW_MS } from './store.mjs';
import { normalizeDocument } from './ingest.mjs';
import { createDatabase } from './create-database.mjs';
import { createTasks } from './tasks.mjs';
import { createEntitlements } from './entitlements.mjs';
import { createFreeWeekRecords } from './free-week.mjs';
import { createHiringWireService } from './hiring-wire.mjs';
import { createHiringWireEditorial } from './hiring-wire-editorial.mjs';
import { createFakeModelClient } from './model-fake.mjs';
import { LOCAL_ORIGIN, LOCAL_ROOT, localConfig, localPaths, newLocalKeys, openLocalApplication, openLocalRunner } from './local-runtime.mjs';
import { companySetupCommand } from '../scripts/company-requests/setup.mjs';

export const LOCAL_ACCOUNTS = Object.freeze([
  { email: 'free-period-ended@example.test', access: 'expired', description: 'Free week over; full access while no opening date is set.' },
  { email: 'free-week@example.test', access: 'free', description: 'Free week active, or full access without an end; one saved search.' },
  { email: 'plus@example.test', access: 'paid', description: 'Plus (paid access) active; one saved search and six company requests.' },
]);
const POSTINGS = 600;
const HOUR_MS = 3_600_000, WEEK_MS = 7 * DAY_MS;

const IMPORTED = ['Quillfeather Labs', 'Brindlewick Analytics', 'Marrowgate Robotics', 'Pebblecrest Instruments', 'Lanternfish Logistics',
  'Saffrondale Health', 'Copperwhistle Studio', 'Thistledown Energy', 'Nimbleforge Software', 'Owlbridge Assurance',
  'Glimmerpost Media', 'Fernhollow Foods', 'Kestrelvane Aerospace', 'Mossbank Clinics', 'Tinderleaf Games',
  'Wrenfield Mobility', 'Driftmoor Shipping', 'Juniperline Retail', 'Puddlejump Bicycles', 'Starlingworks Payments',
  'Bramblecourt Legal', 'Cindervale Materials', 'Duskmere Security', 'Emberquay Pharma', 'Foxglade Hospitality',
  'Gullwing Telecom', 'Hazelrook Learning', 'Ivoryknoll Architects', 'Lumenbarrow Biotics', 'Nettlecombe Water'];
// Requested companies and the setup each one reaches.
const REQUESTED = [['Velvetmoss Cooperative', 'queued'], ['Zephyrquill Studios', 'queued'], ['Orchardlamp Robotics', 'in_progress'],
  ['Tumblestone Bakeries', 'blocked'], ['Wickerbeam Systems', 'monitoring'], ['Glasswren Labs', 'monitoring']];
// Jobseek's occupation IDs and names; it has none for nurses, so those postings are unlabelled.
const ROLES = [
  { titles: ['Software Engineer', 'Backend Engineer', 'Frontend Engineer', 'Platform Engineer'], occupation: [1, 'Software Engineer'], band: 1.15 },
  { titles: ['Data Analyst', 'Data Engineer', 'Data Scientist'], occupation: [8, 'Data Scientist'], band: 1.05 },
  { titles: ['Product Designer', 'UX Designer', 'Visual Designer'], occupation: [13, 'Designer'], band: 0.9 },
  { titles: ['Product Manager', 'Technical Product Manager'], occupation: [10, 'Product Manager'], band: 1.2 },
  { titles: ['Registered Nurse', 'Clinic Nurse'], occupation: null, band: 0.8 },
  { titles: ['Accountant', 'Financial Controller'], occupation: [96, 'Accountant'], band: 0.95 },
  { titles: ['Sales Representative', 'Account Executive'], occupation: [36, 'Account Executive'], band: 0.85 },
  { titles: ['Marketing Specialist', 'Content Marketing Lead'], occupation: [27, 'Marketing Manager'], band: 0.85 },
  { titles: ['Customer Support Specialist', 'Support Engineer'], occupation: [26, 'Support Engineer'], band: 0.65 },
  { titles: ['Logistics Coordinator', 'Warehouse Supervisor'], occupation: [97, 'Supply Chain Manager'], band: 0.7 },
];
// Jobseek's seniority IDs and names, with the word a title uses; most of its postings have none.
const SENIORITY = [[2, 'Entry Level', 'Junior ', 0.75], [null, null, '', 1], [4, 'Senior', 'Senior ', 1.3], [5, 'Lead', 'Lead ', 1.5]];
// GeoNames IDs and English names, as the source sends them: a city comes without its country.
const PLACES = [
  { city: 'Zurich', cityId: 2657896, country: 'Switzerland', countryId: 2658434, currency: 'CHF', yearly: 110_000, locale: 'de' },
  { city: 'Berlin', cityId: 2950159, country: 'Germany', countryId: 2921044, currency: 'EUR', yearly: 65_000, locale: 'de' },
  { city: 'Paris', cityId: 2988507, country: 'France', countryId: 3017382, currency: 'EUR', yearly: 55_000, locale: 'fr' },
  { city: 'Milan', cityId: 3173435, country: 'Italy', countryId: 3175395, currency: 'EUR', yearly: 42_000, locale: 'it' },
  { city: 'Madrid', cityId: 3117735, country: 'Spain', countryId: 2510769, currency: 'EUR', yearly: 40_000, locale: 'es' },
  { city: 'London', cityId: 2643743, country: 'United Kingdom', countryId: 2635167, currency: 'GBP', yearly: 60_000, locale: 'en' },
  { city: 'Amsterdam', cityId: 2759794, country: 'Netherlands', countryId: 2750405, currency: 'EUR', yearly: 58_000, locale: 'en' },
  { city: 'Stockholm', cityId: 2673730, country: 'Sweden', countryId: 2661886, currency: 'SEK', yearly: 550_000, locale: 'en' },
  { city: 'New York City', cityId: 5128581, country: 'United States', countryId: 6252001, currency: 'USD', yearly: 120_000, locale: 'en' },
];

// Deterministic choices, so every seed has the same shape.
function random(seed) {
  let state = seed >>> 0;
  const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, pick: list => list[Math.floor(next() * list.length)], int: (min, max) => min + Math.floor(next() * (max - min + 1)) };
}
const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');
const iso = value => new Date(value).toISOString();
const sha256 = value => createHash('sha256').update(value).digest('hex');
const round = (value, step) => Math.round(value / step) * step;

export function syntheticSnapshot(at) {
  const rng = random(20261206), snapshotAt = at - 60_000;
  const companies = IMPORTED.map((name, index) => ({ id: `local-${slug(name)}`, name, slug: slug(name), weight: 2 + (index * 7) % 5 }));
  const weighted = companies.flatMap(company => Array(company.weight).fill(company));
  const jobs = Array.from({ length: POSTINGS }, (_, index) => {
    const company = rng.pick(weighted), role = rng.pick(ROLES), [seniorityId, seniorityName, prefix, level] = rng.pick(SENIORITY), place = rng.pick(PLACES);
    const workplace = rng.next() < 0.55 ? 'onsite' : rng.next() < 0.65 ? 'hybrid' : 'remote';
    const employment = rng.next() < 0.8 ? 'full_time' : rng.next() < 0.5 ? 'part_time' : 'contract';
    const title = `${prefix}${rng.pick(role.titles)}`;
    // Spread over the 14-day window, with the newest two minutes before the snapshot.
    const firstObserved = snapshotAt - 2 * 60_000 - Math.floor(rng.next() * (14 * DAY_MS - HOUR_MS));
    // As the source sends pay: whole units a year or month, cents an hour.
    let salary = {};
    if (rng.next() < 0.65) {
      const yearly = place.yearly * role.band * level, pay = (period, min, max) => ({ salary_min: min, ...(max && { salary_max: max }), salary_currency: place.currency, salary_period: period });
      salary = employment === 'part_time' ? pay('hourly', round(yearly / 1900, 1) * 100, round(yearly / 1600, 1) * 100)
        : place.currency === 'EUR' && rng.next() < 0.25 ? pay('monthly', round(yearly / 13, 100), round(yearly / 11, 100))
        : rng.next() < 0.15 ? pay('yearly', round(yearly, 1000))
        : pay('yearly', round(yearly * 0.9, 1000), round(yearly * 1.15, 1000));
    }
    const countryLevel = rng.next() < 0.6;
    const id = `local-posting-${String(index + 1).padStart(4, '0')}`;
    return normalizeDocument({
      id, company_id: company.id, company_name: company.name, company_slug: company.slug, title,
      source_url: `https://jobs.${company.slug}.example.test/postings/${id}`, is_active: true, has_content: true, tdm_reserved: false,
      first_seen_at: Math.floor(firstObserved / 1000), last_seen_at: Math.floor(snapshotAt / 1000), locales: [rng.next() < 0.7 ? place.locale : 'en'],
      location_direct_ids: [countryLevel ? place.countryId : place.cityId], location_names: [countryLevel ? place.country : place.city],
      location_types: [workplace], location_geo_types: [countryLevel ? 'country' : 'city'], employment_type: employment,
      ...(seniorityId && { seniority_id: seniorityId, seniority_name: seniorityName }),
      ...(rng.next() < 0.85 && role.occupation && { occupation_id: role.occupation[0], occupation_name: role.occupation[1] }),
      ...salary, experience_min_years: Math.round(2 * level), experience_max_years: level >= 1.3 ? 99 : Math.round(2 * level) + 3,
    }, iso(snapshotAt), snapshotAt - SOURCE_WINDOW_MS, snapshotAt);
  });
  return { companies, snapshot: { schemaVersion: 1, snapshotAt: iso(snapshotAt), verifiedAt: iso(at), found: jobs.length, observations: [], jobs } };
}

// The last complete Wire week ends on a Monday at 00:00 UTC.
function wirePeriod(at) {
  const end = new Date(at); end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() - (end.getUTCDay() + 6) % 7);
  // Generation and publication need a moment after the period end.
  if (at - end.getTime() < 2000) end.setUTCDate(end.getUTCDate() - 7);
  return end.getTime();
}

// Two weeks of coverage history for every imported company. Every fifth company
// has no approved career-page link; every seventh has an interrupted week.
export function syntheticCoverage(companies, at) {
  const rng = random(42), end = wirePeriod(at), start = end - 2 * WEEK_MS;
  const publishedAt = Math.min(end + 2 * HOUR_MS, at - 1000), generatedAt = end + Math.floor((publishedAt - end) / 2);
  const trackedSince = iso(end - 6 * WEEK_MS), postings = [];
  const scopes = companies.map((company, index) => {
    const scope = `scope-${company.slug}`;
    for (const [weekStart, count] of [[start, rng.int(0, 9)], [start + WEEK_MS, rng.int(0, 12)]]) {
      for (let n = 0; n < count; n++) postings.push({ id: `history-${company.slug}-${weekStart}-${n}`, scopeId: scope, firstObserved: iso(weekStart + rng.int(0, WEEK_MS - 1)) });
    }
    return { id: scope, companyId: company.id, revision: 'r1', trackedSince, lastVerifiedAt: iso(end),
      publicLink: index % 5 === 4 ? null : { url: `https://${company.slug}.example.com/careers`, status: 'approved', provenance: 'employer-careers', approvedAt: trackedSince },
      coverage: index % 7 === 3 ? [{ start: iso(start), end: iso(start + WEEK_MS), state: 'complete' }, { start: iso(start + WEEK_MS), end: iso(end), state: 'interrupted' }]
        : [{ start: iso(start), end: iso(end), state: 'complete' }] };
  });
  return { publishedAt, snapshot: { schemaVersion: 2, sourceVersion: 'jobseek-coverage-v2', snapshotId: `local-${iso(end).slice(0, 10)}`, asOf: iso(end), generatedAt: iso(generatedAt),
    companies: companies.map(company => ({ id: company.id, name: company.name, url: `https://${company.slug}.example.com/` })), scopes, postings } };
}

async function publishWire(db, companies, at) {
  const { publishedAt, snapshot } = syntheticCoverage(companies, at), now = () => publishedAt;
  const tasks = createTasks({ db, now });
  const wire = createHiringWireService({ db, tasks, now, source: { authoritative: true, version: snapshot.sourceVersion, readSnapshot: async () => snapshot },
    editorial: createHiringWireEditorial({ client: createFakeModelClient({ db }) }) });
  wire.enqueuePeriod(snapshot.asOf);
  const task = tasks.claim({ workerId: 'local-seed', kinds: ['hiring_wire'] });
  if (!(await wire.runTask(task)).committed) throw new Error('The local Hiring Wire edition was not published.');
}

// A cookie-holding API client for one account, as the browser would use it.
export function apiClient(base) {
  const jar = new Map(); let csrf = '';
  return async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(`${base}/api/v1${path}`, { method, headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'X-Justup-Locale': 'en',
      ...(method === 'GET' ? {} : { Origin: LOCAL_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(';'), index = pair.indexOf('='); jar.set(pair.slice(0, index), pair.slice(index + 1)); }
    const json = await response.json();
    if (typeof json.csrfToken === 'string') csrf = json.csrfToken;
    if (response.status >= 400) throw new Error(`Local seed request ${method} ${path} failed with ${response.status} ${json.code ?? ''}`.trim());
    return json;
  };
}

async function drain(runner) { while (await runner.runOnce()); }

// Signs in like the browser: requests a code, reads it from the console mail and
// returns it. The first sign-in with an address creates the account.
export async function signInLocally(request, { email, policyVersion, deliver, mail }) {
  await request('/session');
  await request('/auth/code', { method: 'POST', body: { email, acceptance: { usageVersion: policyVersion, locale: 'en', adultAndCapable: true }, personCheck: TEST_TOKEN } });
  await deliver();
  const code = /code is (\d{8})$/u.exec(mail.findLast(line => line.includes(` ${email} `)) ?? '')?.[1];
  if (!code) throw new Error('The local sign-in code was not delivered.');
  return request('/auth/session', { method: 'POST', body: { code } });
}

// Plus without Stripe: one reconciled paid month in the entitlement ledger.
async function startPlus(db, accountId) {
  const ledger = createEntitlements({ db, billingEventVerifier: event => event });
  const subscriptionId = `local-subscription-${accountId}`;
  await ledger.applyBillingEvent({ accountId, eventId: `local-event-${accountId}`, subscriptionId,
    reconcile: async () => { const observedAt = Date.now(); return { accountId, subscriptionId, observedAt, status: 'active', plan: 'monthly', paidThroughAt: observedAt + 30 * DAY_MS }; } });
}

async function requestCompanies(account, runner, dbPath) {
  const setup = args => companySetupCommand({ env: { JUSTUP_DB_PATH: dbPath }, args });
  for (const [name, target] of REQUESTED) {
    const created = await account.request('/company-requests', { method: 'POST', body: { input: name, requestKey: randomUUID() } });
    await drain(runner);
    const { items } = await account.request('/company-requests');
    const preview = items.find(item => item.id === created.request.id);
    await account.request(`/company-requests/${preview.id}/accept`, { method: 'POST', headers: { 'Idempotency-Key': randomUUID() },
      body: { candidateId: preview.candidate.id, previewRevision: preview.previewRevision } });
    // The account has its own handle for the company; the operator queue has the company's ID.
    const { companyId, revision, websiteUrl } = setup(['pending', '--limit', '50']).items.find(item => item.name === name);
    if (target === 'in_progress') setup(['update', '--company', companyId, '--revision', String(revision), '--state', 'in_progress', '--reason', 'source_validation_pending']);
    if (target === 'blocked') setup(['update', '--company', companyId, '--revision', String(revision), '--state', 'blocked', '--reason', 'source_evidence_unavailable']);
    if (target === 'monitoring') {
      const at = Date.now() - 60_000, boardId = randomUUID(), revisionId = randomUUID(), sourceCompanyId = randomUUID();
      const receipt = Buffer.from(`${JSON.stringify({ schemaVersion: 1, sourceVersion: 'jobseek-monitoring-v1', companyId: sourceCompanyId, boardId, revision: revisionId,
        observedAt: iso(at), state: 'current', reason: null, verifiedAt: iso(at), expiresAt: iso(at + DAY_MS) })}\n`);
      const approval = { schemaVersion: 2, companyId, expectedRevision: revision, sourceCompanyId, company: { name, websiteUrl },
        receipts: [{ boardId, revision: revisionId, sha256: sha256(receipt), receiptBase64: receipt.toString('base64') }], requests: [{ id: preview.id, scope: null }] };
      companySetupCommand({ env: { JUSTUP_DB_PATH: dbPath }, args: ['record-monitoring', companyId, sourceCompanyId], stdin: () => Buffer.from(JSON.stringify(approval)) });
    }
  }
}

async function saveSearch(account, runner, query) {
  await account.request('/searches', { method: 'POST', body: { query, requestKey: randomUUID() } });
  await drain(runner);
}

// Replaces .justup/local with a freshly seeded store and returns what it holds.
export async function seedLocalStore({ root = LOCAL_ROOT, now = Date.now } = {}) {
  const paths = localPaths(root), at = now();
  rmSync(paths.directory, { recursive: true, force: true });
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  const keys = newLocalKeys();
  writeFileSync(paths.keysPath, JSON.stringify(keys), { mode: 0o600 });
  const config = await localConfig({ root, keys }), mail = [];
  createDatabase(paths.dbPath);
  const application = await openLocalApplication(config);
  let queue;
  try {
    const { companies, snapshot } = syntheticSnapshot(at);
    application.store.importSnapshot(snapshot);
    await publishWire(application.store.db, companies, at);
    queue = await openLocalRunner(config, { log: line => mail.push(line) });
    await new Promise(resolveListen => application.server.listen(0, '127.0.0.1', resolveListen));
    const base = `http://127.0.0.1:${application.server.address().port}`, version = config.api.policyLocales.en.version;
    // The address has used its week before, so its new account gets none.
    createFreeWeekRecords({ db: application.store.db, config: config.api }).recordUse(LOCAL_ACCOUNTS[0].email, at - DAY_MS);
    const [, free, plus] = await Promise.all(LOCAL_ACCOUNTS.map(async ({ email }) => {
      const request = apiClient(base), session = await signInLocally(request, { email, policyVersion: version, mail, deliver: queue.deps.signInMail.sendPending });
      return { request, accountId: session.user.id };
    }));
    await saveSearch(free, queue.runner, 'Designer, remote');
    await startPlus(application.store.db, plus.accountId);
    await requestCompanies(plus, queue.runner, paths.dbPath);
    await saveSearch(plus, queue.runner, 'Senior engineer in Zürich');
    const db = application.store.db;
    return {
      paths,
      postings: db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n,
      companies: { imported: companies.length, requested: REQUESTED.length },
      accounts: LOCAL_ACCOUNTS,
    };
  } finally {
    await queue?.deps.close();
    application.server.closeAllConnections();
    await application.close();
  }
}
