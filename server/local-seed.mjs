// Synthetic data for the local run. Every write goes through the product's own
// paths: the store import, the Wire publication, the HTTP API with the local
// queue runner, the operator setup command and the entitlement ledger.
// Company names are invented; posting links use example.test hosts, and
// identity and career-page links use example.com hosts, which the company and
// coverage validators accept.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { DAY_MS } from './store.mjs';
import { createTasks } from './tasks.mjs';
import { createEntitlements } from './entitlements.mjs';
import { createHiringWireService } from './hiring-wire.mjs';
import { createHiringWireEditorial } from './hiring-wire-editorial.mjs';
import { createLocalWireTransport } from './local-providers.mjs';
import { LOCAL_ORIGIN, LOCAL_ROOT, localConfig, localPaths, newLocalKeys, openLocalApplication, openLocalRunner } from './local-runtime.mjs';
import { companySetupCommand } from '../scripts/company-requests/setup.mjs';

export const LOCAL_PASSWORD = 'local-password';
export const LOCAL_ACCOUNTS = Object.freeze([
  { username: 'new-reader', access: 'limited', description: 'Signed up, not verified; no free period yet.' },
  { username: 'free-week', access: 'free', description: 'Verified, free week active.' },
  { username: 'plus', access: 'paid', description: 'Plus (paid access) active; has accepted company requests.' },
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
const ROLES = [
  { titles: ['Software Engineer', 'Backend Engineer', 'Frontend Engineer', 'Platform Engineer'], occupation: ['15-1252', 'Software developers'], band: 1.15 },
  { titles: ['Data Analyst', 'Data Engineer', 'Data Scientist'], occupation: ['15-2051', 'Data scientists'], band: 1.05 },
  { titles: ['Product Designer', 'UX Designer', 'Visual Designer'], occupation: ['27-1024', 'Graphic designers'], band: 0.9 },
  { titles: ['Product Manager', 'Technical Product Manager'], occupation: ['11-2021', 'Marketing and product managers'], band: 1.2 },
  { titles: ['Registered Nurse', 'Clinic Nurse'], occupation: ['29-1141', 'Registered nurses'], band: 0.8 },
  { titles: ['Accountant', 'Financial Controller'], occupation: ['13-2011', 'Accountants and auditors'], band: 0.95 },
  { titles: ['Sales Representative', 'Account Executive'], occupation: ['41-4011', 'Sales representatives'], band: 0.85 },
  { titles: ['Marketing Specialist', 'Content Marketing Lead'], occupation: ['13-1161', 'Marketing specialists'], band: 0.85 },
  { titles: ['Customer Support Specialist', 'Support Engineer'], occupation: ['43-4051', 'Customer service representatives'], band: 0.65 },
  { titles: ['Logistics Coordinator', 'Warehouse Supervisor'], occupation: ['43-5011', 'Cargo and freight agents'], band: 0.7 },
];
const SENIORITY = [['junior', 'Junior', 0.75], ['mid', 'Mid-level', 1], ['senior', 'Senior', 1.3], ['lead', 'Lead', 1.5]];
// GeoNames country IDs give the company report's globe its country evidence.
const PLACES = [
  { city: 'Zürich', country: 'Switzerland', geonames: '2658434', currency: 'CHF', yearly: 110_000, locale: 'de' },
  { city: 'Berlin', country: 'Germany', geonames: '2921044', currency: 'EUR', yearly: 65_000, locale: 'de' },
  { city: 'Paris', country: 'France', geonames: '3017382', currency: 'EUR', yearly: 55_000, locale: 'fr' },
  { city: 'Milan', country: 'Italy', geonames: '3175395', currency: 'EUR', yearly: 42_000, locale: 'it' },
  { city: 'Madrid', country: 'Spain', geonames: '2510769', currency: 'EUR', yearly: 40_000, locale: 'es' },
  { city: 'London', country: 'United Kingdom', geonames: '2635167', currency: 'GBP', yearly: 60_000, locale: 'en' },
  { city: 'Amsterdam', country: 'Netherlands', geonames: '2750405', currency: 'EUR', yearly: 58_000, locale: 'en' },
  { city: 'Stockholm', country: 'Sweden', geonames: '2661886', currency: 'SEK', yearly: 550_000, locale: 'en' },
  { city: 'New York', country: 'United States', geonames: '6252001', currency: 'USD', yearly: 120_000, locale: 'en' },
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
    const company = rng.pick(weighted), role = rng.pick(ROLES), [seniorityId, seniorityName, level] = rng.pick(SENIORITY), place = rng.pick(PLACES);
    const workplace = rng.next() < 0.55 ? 'onsite' : rng.next() < 0.65 ? 'hybrid' : 'remote';
    const employment = rng.next() < 0.8 ? 'full_time' : rng.next() < 0.5 ? 'part_time' : 'contract';
    const title = `${seniorityId === 'mid' ? '' : `${seniorityName} `}${rng.pick(role.titles)}`;
    // Spread over the 14-day window, with the newest two minutes before the snapshot.
    const firstObserved = snapshotAt - 2 * 60_000 - Math.floor(rng.next() * (14 * DAY_MS - HOUR_MS));
    let salary = null;
    if (rng.next() < 0.65) {
      const yearly = place.yearly * role.band * level;
      salary = employment === 'part_time' ? { min: round(yearly / 1900, 1), max: round(yearly / 1600, 1), currency: place.currency, period: 'hour' }
        : place.currency === 'EUR' && rng.next() < 0.25 ? { min: round(yearly / 13, 100), max: round(yearly / 11, 100), currency: 'EUR', period: 'month' }
        : rng.next() < 0.15 ? { min: round(yearly, 1000), max: null, currency: place.currency, period: 'year' }
        : { min: round(yearly * 0.9, 1000), max: round(yearly * 1.15, 1000), currency: place.currency, period: 'year' };
    }
    const countryLevel = rng.next() < 0.6;
    const body = `${company.name} is hiring a ${title} in ${place.city}, ${place.country} (${workplace}). This is a synthetic posting `
      + 'created for the local Justup run. You will work with a small team, own a clear area of responsibility and help us '
      + `improve how we serve our customers. Requirements: ${level > 1 ? 'several years' : 'some'} of relevant experience and good communication.`;
    const id = `local-posting-${String(index + 1).padStart(4, '0')}`;
    return {
      id, companyId: company.id, companyName: company.name, companySlug: company.slug, title,
      sourceUrl: `https://jobs.${company.slug}.example.test/postings/${id}`, active: true, reserved: false, hasContent: true,
      firstObserved: iso(firstObserved), lastObserved: iso(snapshotAt), locales: [rng.next() < 0.7 ? place.locale : 'en'],
      locations: [countryLevel ? { id: place.geonames, name: place.country, workplace, geoType: 'country' }
        : { id: null, name: `${place.city}, ${place.country}`, workplace, geoType: 'city' }],
      employmentTypes: [employment], seniority: { id: seniorityId, name: seniorityName },
      occupation: rng.next() < 0.85 ? { id: role.occupation[0], name: role.occupation[1] } : null,
      salary, experience: { min: Math.round(2 * level), max: level >= 1.3 ? 99 : Math.round(2 * level) + 3 }, bodyText: body,
      evidence: { source: 'jobseek_public', metadataFetchedAt: iso(snapshotAt), bodyFetchedAt: iso(snapshotAt), bodyUrl: null, bodySha256: null,
        textSha256: sha256(body), bodyBytes: Buffer.byteLength(body), normalizationVersion: 1, truncated: false },
    };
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
    editorial: createHiringWireEditorial({ transport: createLocalWireTransport() }) });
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

async function register(base, username, policyVersion) {
  const request = apiClient(base);
  await request('/session');
  const result = await request('/auth/register', { method: 'POST', body: { username, password: LOCAL_PASSWORD, acceptance: { usageVersion: policyVersion, locale: 'en', adultAndCapable: true } } });
  return { request, accountId: result.user.id };
}

// Verification by email (the code arrives on the console client) and the free week.
async function startFreeWeek(account, runner, mail) {
  const { verification } = await account.request('/account/verification', { method: 'POST', body: { email: 'free-week@example.test', requestKey: randomUUID() } });
  await drain(runner);
  const code = /verification code is (\d{8})/u.exec(mail.at(-1) ?? '')?.[1];
  if (!code) throw new Error('The local verification code was not delivered.');
  await account.request('/account/verification/confirm', { method: 'POST', body: { challengeId: verification.challengeId, code } });
  await account.request('/access/activate', { method: 'POST', body: {} });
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
    const { request } = await account.request(`/company-requests/${preview.id}/accept`, { method: 'POST', headers: { 'Idempotency-Key': randomUUID() },
      body: { candidateId: preview.candidate.id, previewRevision: preview.previewRevision } });
    const revision = setup(['pending', '--limit', '50']).items.find(item => item.companyId === request.companyId).revision;
    if (target === 'in_progress') setup(['update', '--company', request.companyId, '--revision', String(revision), '--state', 'in_progress', '--reason', 'source_validation_pending']);
    if (target === 'blocked') setup(['update', '--company', request.companyId, '--revision', String(revision), '--state', 'blocked', '--reason', 'source_evidence_unavailable']);
    if (target === 'monitoring') {
      const at = Date.now() - 60_000, boardId = randomUUID(), revisionId = randomUUID();
      const receipt = Buffer.from(`${JSON.stringify({ schemaVersion: 1, sourceVersion: 'jobseek-monitoring-v1', companyId: request.companyId, boardId, revision: revisionId,
        observedAt: iso(at), state: 'current', reason: null, verifiedAt: iso(at), expiresAt: iso(at + DAY_MS) })}\n`);
      const approval = { schemaVersion: 1, companyId: request.companyId, expectedRevision: revision, sourceCompanyId: request.companyId,
        receipts: [{ boardId, revision: revisionId, sha256: sha256(receipt), receiptBase64: receipt.toString('base64') }], requests: [{ id: request.id, scope: null }] };
      companySetupCommand({ env: { JUSTUP_DB_PATH: dbPath }, args: ['apply-monitoring'], stdin: () => Buffer.from(JSON.stringify(approval)) });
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
  mkdirSync(paths.backupDir, { mode: 0o700 });
  writeFileSync(paths.privateGenerationPath, `${randomUUID()}\n`, { mode: 0o600 });
  const keys = newLocalKeys();
  writeFileSync(paths.keysPath, JSON.stringify(keys), { mode: 0o600 });
  const config = await localConfig({ root, keys }), mail = [];
  const application = await openLocalApplication(config);
  let queue;
  try {
    const { companies, snapshot } = syntheticSnapshot(at);
    application.store.importSnapshot(snapshot);
    await publishWire(application.store.db, companies, at);
    queue = await openLocalRunner(config, { log: line => mail.push(line) });
    await new Promise(resolveListen => application.server.listen(0, '127.0.0.1', resolveListen));
    const base = `http://127.0.0.1:${application.server.address().port}`, version = config.api.policyLocales.en.version;
    await register(base, 'new-reader', version);
    const free = await register(base, 'free-week', version);
    await startFreeWeek(free, queue.runner, mail);
    await saveSearch(free, queue.runner, 'Designer, remote');
    const plus = await register(base, 'plus', version);
    await startPlus(application.store.db, plus.accountId);
    await requestCompanies(plus, queue.runner, paths.dbPath);
    await saveSearch(plus, queue.runner, 'Senior engineer in Zürich');
    const db = application.store.db;
    return {
      paths,
      postings: db.prepare('SELECT count(*) AS n FROM justup_jobs').get().n,
      companies: { imported: companies.length, requested: REQUESTED.length },
      accounts: LOCAL_ACCOUNTS.map(account => ({ ...account, password: LOCAL_PASSWORD })),
    };
  } finally {
    queue?.deps.close();
    application.server.closeAllConnections();
    await application.close();
  }
}
