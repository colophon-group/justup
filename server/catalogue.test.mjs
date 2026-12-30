// The company catalogue over real SQLite: its order, its search, and pages that
// continue while sweeps change it. Who sees a requested company is covered in
// requested-companies.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, DAY_MS } from './store.mjs';
import { createFeed } from './feed.mjs';
import { updateCatalogue } from './catalogue.mjs';
import { isRecruitingHost, parentHosts } from './shared-hosts.mjs';
import { listRequestedCompany } from './company-test-fixtures.mjs';
import { publishRequestedCompany, requestedCompanyId, unpublishRequestedCompany } from './requested-companies.mjs';
import { createCompanyService } from './companies.mjs';
import { createReadingPreferencesService } from './reading-preferences.mjs';
import { createTasks } from './tasks.mjs';
import { removeForGood } from './removals.mjs';
import { openWindowStore, postingAccess, recordReads, WINDOW_AT } from './fixtures/window-store.mjs';

const AT = Date.parse('2026-11-01T12:00:00Z'), MINUTE = 60_000;
const ids = (page) => page.items.map((company) => company.id);
function fixture(t) {
  const store = openStore(); t.after(() => store.close());
  let clock = AT;
  const feed = createFeed({ db: store.db, now: () => clock, cursorSecret: 'x'.repeat(32) });
  // One sweep, a minute after the last, with one posting of each company [id, name, official host].
  function sweep(companies) {
    clock += MINUTE;
    const at = new Date(clock).toISOString();
    store.importSnapshot({ schemaVersion: 1, snapshotAt: at, verifiedAt: at, observations: [],
      companyIdentities: companies.filter(([, , host]) => host).map(([companyId, , officialDomain]) => ({ companyId, officialDomain })),
      jobs: companies.map(([companyId, companyName]) => ({ id: `job-${companyId}`, companyId, companyName, companySlug: null, title: 'Engineer',
        sourceUrl: `https://jobs.example.org/${companyId}`, active: true, reserved: false, hasContent: true, firstObserved: new Date(AT - 3 * DAY_MS).toISOString(), lastObserved: at,
        locales: ['en'], locations: [], employmentTypes: [], seniority: null, salary: null,
        evidence: { source: 'jobseek_public', metadataFetchedAt: at } })) });
  }
  function walk(options = {}) {
    const found = []; let cursor = null;
    do { const page = feed.companies({ ...options, cursor }); found.push(...ids(page)); cursor = page.nextCursor; } while (cursor);
    return found;
  }
  return { store, db: store.db, feed, sweep, walk, advance: (ms) => { clock += ms; } };
}

test('pages hold every matching company once, in name order and by ID for equal names', (t) => {
  const f = fixture(t), names = ['Zürich Labs', 'zebra', 'Ångström', 'apple', 'Apple', 'Élan', 'elan', 'Same', 'Same', 'Same', '3M', '北京', 'O’Neil', 'ONeil', 'İstanbul Works'];
  const companies = Array.from({ length: 60 }, (_, index) => [`c${String(59 - index).padStart(2, '0')}`, `${names[index % names.length]}${index % 4 ? '' : ` ${index}`}`]);
  f.sweep(companies);
  for (const q of ['', 'SAME', 'e', ' apple ', 'zü', 'nothing here']) {
    const expected = companies.filter(([, name]) => name.toLocaleLowerCase('en').includes(q.trim().toLocaleLowerCase('en')))
      .sort(([a, x], [b, y]) => x.localeCompare(y, 'en') || (a < b ? -1 : 1)).map(([id]) => id);
    for (const limit of [1, 7, 50]) assert.deepEqual(f.walk({ q, limit }), expected, `${q} by ${limit}`);
    assert.equal(f.feed.companies({ q, limit: 1 }).total, expected.length, q);
  }
});

test('a cursor continues at its place after sweeps that add, rename and drop companies', (t) => {
  const f = fixture(t), base = [['a', 'Alder'], ['b', 'Birch'], ['d', 'Damson'], ['e', 'Elm']];
  f.sweep(base);
  const first = f.feed.companies({ limit: 2 });
  assert.deepEqual(ids(first), ['a', 'b']);
  f.sweep([...base, ['before', 'Aspen'], ['after', 'Cedar']]);
  assert.deepEqual(ids(f.feed.companies({ limit: 2, cursor: first.nextCursor })), ['after', 'd']);
  // The last company served moves to the end: the rows it stood before are still served.
  f.sweep([['b', 'Zelkova'], ['d', 'Damson']]);
  const next = f.feed.companies({ limit: 2, cursor: first.nextCursor });
  assert.deepEqual(ids(next), ['after', 'd']);
  assert.deepEqual(ids(f.feed.companies({ limit: 2, cursor: next.nextCursor })), ['e', 'b']);
});

test('a company with several sources has one row, named as on its page', (t) => {
  const f = fixture(t), sources = [['a', 'Alder', 'alder.example.org'], ['b', 'Birch', 'birch.example.org']];
  f.sweep(sources);
  assert.deepEqual(f.walk(), ['a', 'b']);
  f.db.exec("UPDATE justup_company_aliases SET company_id='a' WHERE source_company_id='b'");
  f.sweep(sources);
  assert.deepEqual(f.walk(), ['a']);
  for (const host of ['alder.example.org', 'birch.example.org']) assert.deepEqual(f.walk({ q: host }), ['a']);
  const [row] = f.feed.companies().items;
  assert.deepEqual(row, f.feed.company('a')); assert.deepEqual(f.walk({ q: row.name }), ['a']);
});

test('a published request uses its catalogue ID, takes the import name once imported, and leaves on unpublish or removal', (t) => {
  const f = fixture(t);
  createCompanyService({ db: f.db, feed: f.feed, tasks: createTasks({ db: f.db, now: () => AT }), now: () => AT });
  createReadingPreferencesService({ db: f.db, feed: f.feed, now: () => AT, ownerAuthority: () => null });
  const handle = f.feed.requestCompany({ name: 'Approved Name', domain: 'approved.example.org', websiteUrl: 'https://approved.example.org/', evidenceUrls: ['https://approved.example.org/about'] }, 'alice');
  const entryId = requestedCompanyId(f.db, handle);
  assert.deepEqual(f.walk(), []);
  // Published before the source is imported: catalogue ID, approved name, searchable by host.
  publishRequestedCompany(f.db, entryId, { catalogueId: 'src-1', name: 'Approved Name', websiteUrl: 'https://approved.example.org/', publishedAt: AT });
  assert.deepEqual(f.walk(), ['src-1']);
  assert.equal(f.feed.companies().items[0].name, 'Approved Name');
  assert.deepEqual(f.walk({ q: 'approved.example.org' }), ['src-1']);
  // Once the source is imported, the import name wins while the approved website host stays searchable.
  f.sweep([['src-1', 'Imported Name']]);
  assert.deepEqual(f.walk(), ['src-1']);
  assert.equal(f.feed.companies().items[0].name, 'Imported Name');
  assert.deepEqual(f.walk({ q: 'Imported Name' }), ['src-1']);
  assert.deepEqual(f.walk({ q: 'Approved Name' }), []);
  assert.deepEqual(f.walk({ q: 'approved.example.org' }), ['src-1']);
  // A second company published without an import leaves the catalogue immediately when unpublished.
  const otherHandle = f.feed.requestCompany({ name: 'Taken Back', domain: 'taken.example.org', websiteUrl: 'https://taken.example.org/', evidenceUrls: ['https://taken.example.org/about'] }, 'alice');
  const otherEntry = requestedCompanyId(f.db, otherHandle);
  publishRequestedCompany(f.db, otherEntry, { catalogueId: 'src-2', name: 'Taken Back', websiteUrl: 'https://taken.example.org/', publishedAt: AT });
  assert.deepEqual(f.walk(), ['src-1', 'src-2']);
  unpublishRequestedCompany(f.db, otherEntry);
  assert.deepEqual(f.walk(), ['src-1']);
  // Removing an imported company takes it out of the catalogue at once.
  f.store.transaction(() => removeForGood(f.db, 'company', 'src-1', AT));
  assert.deepEqual(f.walk(), []);
});

test('a web address finds the company with that official host, and a plain word only names', (t) => {
  const f = fixture(t);
  f.sweep([['acme', 'Acme', 'www.acme-group.example.org'], ['other', 'Other', 'notacme-group.example.org'], ['dotted', 'Example.org Partners'], ['umlaut', 'Muller', 'xn--mller-kva.example.org']]);
  const listed = listRequestedCompany(f, { name: 'Quillmoss', domain: 'quillmoss.example.net', websiteUrl: 'https://quillmoss.example.net/', evidenceUrls: [] });
  for (const q of ['acme-group.example.org', 'www.acme-group.example.org', 'https://www.Acme-Group.example.org/careers?x=1', 'acme-group.example.org.', 'careers.acme-group.example.org', 'https://jobs.eu.acme-group.example.org./x']) assert.deepEqual(f.walk({ q }), ['acme'], q);
  assert.deepEqual(f.walk({ q: 'müller.example.org' }), ['umlaut']);
  assert.deepEqual(f.walk({ q: 'quillmoss.example.net' }), [listed]);
  assert.deepEqual(new Set(f.walk({ q: 'example.org' })), new Set(['acme', 'other', 'dotted', 'umlaut']));
  // A host counts to its end, and one below another company's host is not that company's.
  for (const q of ['group', 'net', 'https://', 'www.', 'acme-group.', 'acme-group.example', 'acme-group.example.or', 'acme-group.example.org.uk', 'myacme-group.example.net']) assert.deepEqual(f.walk({ q }), [], q);
});

test('an address on a shared host finds neither the service nor another customer of it', (t) => {
  const f = fixture(t);
  f.sweep([['one', 'One', 'one.github.io'], ['board', 'Board', 'www.workable.com'], ['search', 'Search', 'www.google.com'],
    ['site', 'Site', 'sites.google.com'], ['stories', 'Stories', 'medium.com'], ['applied', 'Applied', 'apply.workable.com']]);
  for (const q of ['two.github.io', 'https://apply.workable.com/two', 'https://sites.google.com/view/two', 'https://medium.com/@two', 'medium.com/@two', 'https://sites.google.com/?two', 'https://github.io/two', 'two.medium.com']) assert.deepEqual(f.walk({ q }), [], q);
  for (const [q, id] of [['https://www.medium.com/', 'stories'], ['sites.google.com', 'site'], ['one.github.io', 'one'], ['https://one.github.io/jobs', 'one'], ['docs.one.github.io', 'one'], ['workable.com', 'board'], ['careers.google.com', 'search']]) assert.deepEqual(f.walk({ q }), [id], q);
});

test('an address above a shared host does not find the company on it', (t) => {
  const f = fixture(t);
  f.sweep([['site', 'Site', 'sites.google.com'], ['search', 'Search', 'www.google.com'], ['careers', 'Careers', 'careers.google.com']]);
  const check = () => {
    for (const q of ['google.com', 'https://www.google.com/careers']) assert.deepEqual(f.walk({ q }).sort(), ['careers', 'search'], q);
    assert.deepEqual(f.walk({ q: 'sites.google.com' }), ['site']);
  };
  check();
  // Hosts that an earlier release stored otherwise.
  f.db.exec("UPDATE justup_catalogue SET hosts=replace(hosts,'/','.')"); assert.equal(f.walk({ q: 'google.com' }).length, 3);
  updateCatalogue(f.db); check();
});

test('host rules know recruiting services and the hosts above one', () => {
  assert.equal(isRecruitingHost('boards.greenhouse.io'), true); assert.equal(isRecruitingHost('greenhouse.io.example.org'), false);
  assert.deepEqual(parentHosts('jobs.eu.example.org'), ['eu.example.org', 'example.org']);
  for (const host of ['example.org', 'x.greenhouse.io', 'github.io', 'sites.google.com']) assert.deepEqual(parentHosts(host), [], host);
});

test('the monitoring total covers the whole catalogue and counts what the rows call monitored', (t) => {
  const f = fixture(t), receipt = f.db.prepare("INSERT INTO justup_company_monitoring VALUES(?,?,?,'rev','sha',?,?,?)");
  f.sweep([['a', 'Alder'], ['b', 'Birch'], ['c', 'Cedar'], ['d', 'Damson']]);
  for (const [board, company, expiresAt] of [['a1', 'a', AT + 10 * MINUTE], ['a2', 'a', AT + 20 * MINUTE], ['b1', 'b', AT + 10 * MINUTE], ['absent', 'absent', AT + 20 * MINUTE]]) receipt.run(board, company, company, AT, AT, expiresAt);
  receipt.run('d1', 'd', 'd', AT, null, null);
  const counted = () => { const { items, monitoring } = f.feed.companies(); assert.equal(items.filter((company) => company.setup.state === 'monitoring').length, monitoring); return monitoring; };
  assert.equal(counted(), 2); assert.equal(f.feed.companies({ q: 'cedar', limit: 1 }).monitoring, 2);
  f.advance(9 * MINUTE); assert.equal(counted(), 1);
  f.advance(10 * MINUTE); assert.equal(counted(), 0);
});

test('a sweep that changes no company leaves the catalogue unwritten', (t) => {
  const f = fixture(t), written = () => f.db.prepare('SELECT total_changes() AS n').get().n;
  f.sweep([['a', 'Alder'], ['b', 'Birch']]);
  const before = written(); updateCatalogue(f.db); assert.equal(written(), before);
  f.db.exec("UPDATE justup_companies SET name='Aspen' WHERE id='b'"); updateCatalogue(f.db);
  assert.ok(written() > before + 1); assert.deepEqual(f.walk({ q: 'aspen' }), ['b']);
  // Names that an earlier release folded otherwise.
  f.db.exec("UPDATE justup_catalogue SET name_fold='other'"); updateCatalogue(f.db);
  assert.deepEqual(f.walk({ q: 'aspen' }), ['b']); assert.deepEqual(f.feed.companiesNamed('ALDER').map((company) => company.id), ['a']);
});

test('a page reads its own rows, however many companies there are', (t) => {
  const store = openWindowStore(); t.after(() => store.close());
  const recorded = recordReads(store.db), feed = createFeed({ db: recorded.db, now: () => WINDOW_AT + MINUTE, cursorSecret: 'x'.repeat(32) });
  const { nextCursor } = feed.companies({ limit: 5 });
  recorded.reads();
  assert.equal(feed.companies({ limit: 5, cursor: nextCursor }).items.length, 5);
  for (const { sql, rows } of recorded.reads()) {
    assert.ok(rows <= 6, `${rows} rows: ${sql}`);
    assert.deepEqual(postingAccess(store.db, sql), [], sql);
    for (const { detail } of store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) assert.doesNotMatch(detail, /^SCAN justup_(?:companies|catalogue|company_aliases)/u, sql);
  }
});
