// Application SQLite epoch. Read before changing launch compatibility, backups or persisted product names.

export const SCHEMA_VERSION = 14; // company host counts and deleted-request counts
const fail = () => { throw new Error('Unsupported or inconsistent application database schema.'); };
export function assertCurrentSchema(db, { allowEmpty = false } = {}) {
  const rows = db.prepare("SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
  const epoch = db.prepare('PRAGMA user_version').get().user_version;
  if (allowEmpty && epoch === 0 && rows.length === 0) return 0;
  if (epoch !== SCHEMA_VERSION
      || !['justup_jobs','justup_companies'].every(name => rows.some(row => row.type === 'table' && row.name === name))) fail();
  return epoch;
}
