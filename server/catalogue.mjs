// The public companies in the order of the catalogue. Read when changing that
// order, what the company search matches, or when a company becomes public.
import { isSharedHost, parentHosts } from './shared-hosts.mjs';

const compare = (a, b) => a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** Company names compare in this form. */
export const foldName = (name) => name.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');
const bare = (host) => host.replace(/\.$/u, '').replace(/^www\./u, '');
// Each host stands on its own line after a dot, so whole labels match up to
// the end: `.example.org` and a line end finds jobs.example.org, and neither
// myexample.org nor example.org.uk. A shared host has slashes for its dots:
// google.com is not the company at sites.google.com.
const hostLine = (host) => `.${isSharedHost(host) ? host.replaceAll('.', '/') : host}\n`;
const hostLines = (hosts) => (hosts.length ? `\n${hosts.map((host) => hostLine(bare(host))).sort().join('')}` : '');
const folded = ({ id, name, hosts }) => ({ id, name, nameFold: foldName(name), hosts });

export function initializeCatalogue(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS justup_catalogue (
    position INTEGER PRIMARY KEY, -- from 1, without gaps
    id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, name_fold TEXT NOT NULL,
    hosts TEXT NOT NULL -- the official hosts of the company, as in hostLines
  ) STRICT;
  CREATE INDEX IF NOT EXISTS justup_catalogue_name ON justup_catalogue(name_fold);`);
}

/**
 * Bring the catalogue up to date with the source companies and the published
 * requests. Everything that changes either calls this in the same transaction.
 */
export function updateCatalogue(db) {
  const companies = new Map();
  // The first name counts: that of the source with the newest posting, then the first published request for a source not yet imported.
  for (const { id, name, host } of [
    ...db.prepare(`SELECT coalesce(a.company_id,c.id) AS id,c.name,a.official_domain AS host FROM justup_companies c
      LEFT JOIN justup_company_aliases a ON a.source_company_id=c.id ORDER BY c.newest_posting_at DESC,c.id`).all(),
    ...db.prepare(`SELECT coalesce(a.company_id,r.catalogue_id) AS id,json_extract(r.data_json,'$.name') AS name,r.domain AS host
      FROM justup_requested_companies r LEFT JOIN justup_company_aliases a ON a.source_company_id=r.catalogue_id
      WHERE r.catalogue_id IS NOT NULL ORDER BY r.published_at,r.id`).all(),
  ]) {
    if (!companies.has(id)) companies.set(id, { id, name, hosts: new Set() });
    if (host) companies.get(id).hosts.add(bare(host));
  }
  const rows = [...companies.values()].sort(compare).map(({ id, name, hosts }) => folded({ id, name, hosts: hostLines([...hosts]) }));
  // The folded name is compared too: a release can fold differently.
  if (JSON.stringify(rows) === JSON.stringify(db.prepare('SELECT id,name,name_fold AS nameFold,hosts FROM justup_catalogue ORDER BY position').all())) return;
  db.exec('DELETE FROM justup_catalogue');
  const add = db.prepare('INSERT INTO justup_catalogue(position,id,name,name_fold,hosts) VALUES(?,?,?,?,?)');
  rows.forEach(({ id, name, nameFold, hosts }, index) => add.run(index + 1, id, name, nameFold, hosts));
}

// A company matches by a part of its name, or by its official host when the
// text is a web address: the host itself, one below it, or one above it that
// can belong to the same company. A shared host matches only itself, and a
// page on it belongs to a customer whom the host cannot tell.
const MATCHES = '(instr(name_fold,$text)>0 OR instr(hosts,$host)>0 OR EXISTS(SELECT 1 FROM json_each($exact) WHERE instr(hosts,value)>0))';
function search(text) {
  let url = null;
  try { url = new URL(/^https?:\/\//u.test(text) ? text : `https://${text}`); } catch { /* not an address */ }
  const host = url ? bare(url.hostname) : '', address = host.includes('.'), shared = isSharedHost(host);
  const exact = !address ? [] : !shared ? parentHosts(host) : url.pathname === '/' && !url.search ? [host] : [];
  return { text, host: address && !shared ? `.${host}\n` : null, exact: JSON.stringify(exact.map((value) => `\n${hostLine(value)}`)) };
}

// The position of the last company that does not come after `last`. The company
// itself may have been renamed or withdrawn since it was read.
function positionOf(db, last) {
  const at = db.prepare('SELECT id,name FROM justup_catalogue WHERE position=?');
  let low = 0, high = db.prepare('SELECT coalesce(max(position),0) AS position FROM justup_catalogue').get().position;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (compare(at.get(middle), last) <= 0) low = middle; else high = middle - 1;
  }
  return low;
}

/**
 * The public companies that match `text`, which is folded as a name:
 * their number `total`, and as `rows` at most `limit` of them ({id, name}),
 * after the company `last` ({id, name}) when given. It reads more than once, so
 * a sweep must not commit in between.
 */
export function cataloguePage(db, { text, last, limit }) {
  const criteria = search(text);
  const total = db.prepare(text ? `SELECT count(*) AS n FROM justup_catalogue WHERE ${MATCHES}` : 'SELECT coalesce(max(position),0) AS n FROM justup_catalogue')
    .get(text ? criteria : {}).n;
  const rows = db.prepare(`SELECT id,name FROM justup_catalogue WHERE position>$after AND ${MATCHES} ORDER BY position LIMIT $limit`)
    .all({ ...criteria, after: last ? positionOf(db, last) : 0, limit });
  return { total, rows };
}

/** The same for one account: of the public companies `ids`, and of `privateCompanies`, which only this account sees. */
export function accountCataloguePage(db, { ids, privateCompanies, text, last, limit }) {
  const unlisted = privateCompanies.map(({ id, name, websiteUrl }) => folded({ id, name, hosts: hostLines([new URL(websiteUrl).hostname]) }));
  const matching = db.prepare(`SELECT id,name FROM (SELECT id,name,name_fold,hosts FROM justup_catalogue WHERE id IN (SELECT value FROM json_each($ids))
      UNION ALL SELECT value->>'id',value->>'name' AS name,value->>'nameFold' AS name_fold,value->>'hosts' AS hosts FROM json_each($unlisted)) WHERE ${MATCHES}`)
    .all({ ...search(text), ids: JSON.stringify(ids), unlisted: JSON.stringify(unlisted) });
  return { total: matching.length, rows: matching.filter((company) => !last || compare(company, last) > 0).sort(compare).slice(0, limit) };
}

/** The IDs of the public companies with this name, in the order of the catalogue. */
export const companyIdsNamed = (db, name) => db.prepare('SELECT id FROM justup_catalogue WHERE name_fold=? ORDER BY position').all(foldName(name)).map((row) => row.id);

/** How many public companies have a current monitoring receipt at `at`. */
export function monitoredCompanies(db, at) {
  return db.prepare(`SELECT count(*) AS n FROM justup_catalogue WHERE id IN
    (SELECT company_id FROM justup_company_monitoring WHERE observed_at<=? AND expires_at>?)`).get(at, at).n;
}
