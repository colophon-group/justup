// The public companies in the order of the catalogue. Read when changing that
// order, what the company search matches, or when a company becomes public.

const compare = (a, b) => a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
// Hosts start with a dot, so a search matches whole labels: example.org finds
// jobs.example.org and not myexample.org.
const dotted = (host) => `.${host}`;
const folded = ({ id, name, hosts }) => ({ id, name, nameFold: name.toLocaleLowerCase('en'), hosts });

export function initializeCatalogue(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS justup_catalogue (
    position INTEGER PRIMARY KEY, -- from 1, without gaps
    id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, name_fold TEXT NOT NULL,
    hosts TEXT NOT NULL -- the official hosts of the company, one a line
  ) STRICT`);
}

/**
 * Bring the catalogue up to date with the source companies and the published
 * requests. Everything that changes either calls this in the same transaction.
 */
export function updateCatalogue(db) {
  const companies = new Map();
  // The first name counts: that of a published request, then that of the source with the newest posting.
  for (const { id, name, host } of [
    ...db.prepare("SELECT id,json_extract(data_json,'$.name') AS name,domain AS host FROM justup_requested_companies WHERE published_at IS NOT NULL").all(),
    ...db.prepare(`SELECT coalesce(a.company_id,c.id) AS id,c.name,a.official_domain AS host FROM justup_companies c
      LEFT JOIN justup_company_aliases a ON a.source_company_id=c.id ORDER BY c.newest_posting_at DESC,c.id`).all(),
  ]) {
    if (!companies.has(id)) companies.set(id, { id, name, hosts: new Set() });
    if (host) companies.get(id).hosts.add(dotted(host));
  }
  const rows = [...companies.values()].sort(compare).map(({ id, name, hosts }) => ({ id, name, hosts: [...hosts].sort().join('\n') }));
  if (JSON.stringify(rows) === JSON.stringify(db.prepare('SELECT id,name,hosts FROM justup_catalogue ORDER BY position').all())) return;
  db.exec('DELETE FROM justup_catalogue');
  const add = db.prepare('INSERT INTO justup_catalogue(position,id,name,name_fold,hosts) VALUES(?,?,?,?,?)');
  rows.map(folded).forEach(({ id, name, nameFold, hosts }, index) => add.run(index + 1, id, name, nameFold, hosts));
}

// A company matches by a part of its name, or by its official host when the
// text is a web address.
const MATCHES = '(instr(name_fold,$text)>0 OR instr(hosts,$host)>0)';
function search(text) {
  let host = null;
  try { host = new URL(/^https?:\/\//u.test(text) ? text : `https://${text}`).hostname.replace(/^www\./u, ''); } catch { /* not an address */ }
  return { text, host: host?.includes('.') ? dotted(host) : null };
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
 * The public companies that match `text`, which is trimmed and in lower case:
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
  const unlisted = privateCompanies.map(({ id, name, websiteUrl }) => folded({ id, name, hosts: dotted(new URL(websiteUrl).hostname) }));
  const matching = db.prepare(`SELECT id,name FROM (SELECT id,name,name_fold,hosts FROM justup_catalogue WHERE id IN (SELECT value FROM json_each($ids))
      UNION ALL SELECT value->>'id',value->>'name' AS name,value->>'nameFold' AS name_fold,value->>'hosts' AS hosts FROM json_each($unlisted)) WHERE ${MATCHES}`)
    .all({ ...search(text), ids: JSON.stringify(ids), unlisted: JSON.stringify(unlisted) });
  return { total: matching.length, rows: matching.filter((company) => !last || compare(company, last) > 0).sort(compare).slice(0, limit) };
}

/** How many public companies have a current monitoring receipt at `at`. */
export function monitoredCompanies(db, at) {
  return db.prepare(`SELECT count(*) AS n FROM justup_catalogue WHERE id IN
    (SELECT company_id FROM justup_company_monitoring WHERE observed_at<=? AND expires_at>?)`).get(at, at).n;
}
