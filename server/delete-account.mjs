// Deletes the account of someone who asked for it by mail, for an operator on the host. Read when changing
// account deletion or the procedure in docs/auth.md. The address comes from standard input and is never printed,
// because the arguments of a command end up in shell histories and in the log of sudo.
import { realpathSync, lstatSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { normalizedEmail } from './account-provider-clients.mjs';
import { runtimeEnv } from './config.mjs';
import { connectDatabase } from './database.mjs';

const USAGE = 'Usage: node server/delete-account.mjs --find < address | --delete <account ID>';

/** What the database holds about the account of an address, or null. Row counts are by table and hold no content. */
export function findAccount({ db, address }) {
  let email;
  try { email = normalizedEmail(address.trim()); } catch { throw new Error('Standard input has to hold one email address.'); }
  const account = db.prepare('SELECT id,created_at FROM auth_accounts WHERE email=?').get(email);
  if (!account) return null;
  const rows = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all()) {
    const columns = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(name).map(column => column.name));
    const keys = Object.entries({ owner_id: account.id, account_id: account.id, email }).filter(([column]) => columns.has(column));
    if (!keys.length) continue;
    const { count } = db.prepare(`SELECT count(*) count FROM "${name}" WHERE ${keys.map(([column]) => `${column}=?`).join(' OR ')}`).get(...keys.map(([, value]) => value));
    if (count) rows[name] = count;
  }
  return { accountId: account.id, createdAt: new Date(account.created_at).toISOString(),
    subscriptions: db.prepare('SELECT status,paid_through_at FROM access_subscriptions WHERE account_id=?').all(account.id)
      .map(({ status, paid_through_at: until }) => ({ status, paidThrough: until === null ? null : new Date(until).toISOString() })), rows };
}

/** The same deletion as the reader's own. A subscription has to end at Stripe first; until then the account is closed, and the API finishes. */
export async function deleteAccount({ auth, accountId }) {
  try { return { accountId, deletion: await auth.deleteAccountById(accountId) ? 'done' : 'no_such_account' }; }
  catch (error) { if (error.code !== 'billing_termination_pending') throw error; return { accountId, deletion: 'waiting_for_billing' }; }
}

async function command([mode, accountId, ...rest]) {
  if (mode === '--find' && accountId === undefined) {
    const path = runtimeEnv(process.env, 'DB_PATH');
    if (!path || !lstatSync(path).isFile()) throw new Error('Set explicit JUSTUP_DB_PATH to the live application database file.');
    const db = connectDatabase(path, { readOnly: true });
    try { return findAccount({ db, address: await text(process.stdin) }) ?? { accountId: null }; } finally { db.close(); }
  }
  if (mode !== '--delete' || !/^[a-f0-9-]{36}$/.test(accountId ?? '') || rest.length) throw new Error(USAGE);
  const { configFromEnv, createConfiguredApplication } = await import('./main.mjs'), config = configFromEnv();
  if (!config.servicesEnabled || !config.dbPath || !lstatSync(config.dbPath).isFile()) throw new Error('Use the environment of the API.');
  process.umask(config.sharedState ? 0o007 : 0o077);
  const app = await createConfiguredApplication({ config, report: event => console.error(JSON.stringify(event)) });
  try { return await deleteAccount({ auth: app.auth, accountId }); } finally { await app.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  try { console.log(JSON.stringify(await command(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error([error.code, error.message].filter(Boolean).join(': ')); process.exitCode = 1; }
