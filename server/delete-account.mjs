// Deletes the account of someone who asked for it by mail, for an operator on the host. Read when changing
// account deletion or the procedure in docs/auth.md. The address and the account ID come from standard input, and the
// address is never printed: arguments end up in shell histories, in the process list and in the log of sudo.
import { lstatSync, realpathSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { normalizedEmail } from './account-provider-clients.mjs';
import { booleanEnv, runtimeEnv } from './config.mjs';
import { checkDatabase, connectDatabase, deletionJournalPath, reportRefusal } from './database.mjs';

const USAGE = `Usage: node server/delete-account.mjs --find     then paste the address
       node server/delete-account.mjs --delete   then paste the address, and the account ID on the next line
End the input with Ctrl-D. Do not use "echo … |": the shell would keep the address.`;

// Whether a confirmed deletion waits for the account's billing to end.
const isClosing = (db, accountId) => Boolean(db.prepare('SELECT 1 FROM justup_billing_accounts WHERE account_id=? AND closing_revision>0').get(accountId));

/** What the database holds about the account of an address, or null. Row counts are by table and hold no content. */
export function findAccount({ db, address }) {
  let email;
  try { email = normalizedEmail(address.trim()); } catch { throw new Error('Standard input has to hold one email address.'); }
  const account = db.prepare('SELECT id,created_at FROM auth_accounts WHERE email=?').get(email);
  if (!account) return null;
  const rows = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all()) {
    const columns = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(name).map(column => column.name));
    const keys = Object.entries({ owner_id: account.id, first_owner_id: account.id, account_id: account.id, email }).filter(([column]) => columns.has(column));
    if (!keys.length) continue;
    const { count } = db.prepare(`SELECT count(*) count FROM "${name}" WHERE ${keys.map(([column]) => `${column}=?`).join(' OR ')}`).get(...keys.map(([, value]) => value));
    if (count) rows[name] = count;
  }
  return { accountId: account.id, createdAt: new Date(account.created_at).toISOString(), closing: isClosing(db, account.id),
    subscriptions: db.prepare('SELECT status,paid_through_at FROM access_subscriptions WHERE account_id=?').all(account.id)
      .map(({ status, paid_through_at: until }) => ({ status, paidThrough: until === null ? null : new Date(until).toISOString() })), rows };
}

/**
 * The same deletion as the reader's own. `input` holds the address and, on the next line, the account ID, which have to
 * belong together. A subscription has to end at Stripe first; until then the account is closed, and the API finishes.
 */
export async function deleteAccount({ db, auth, input }) {
  const [address, accountId, ...rest] = input.trim().split(/\s*\n\s*/u);
  if (!/^[a-f0-9-]{36}$/u.test(accountId ?? '') || rest.length) throw new Error('Standard input has to hold the address and, on the next line, the account ID.');
  const found = findAccount({ db, address })?.accountId ?? null;
  if (found === null && !db.prepare('SELECT 1 FROM auth_accounts WHERE id=?').get(accountId)) return { accountId, deletion: 'no_such_account' };
  if (found !== accountId) throw new Error('The address and the account ID do not belong together. Nothing was deleted.');
  try { return { accountId, deletion: await auth.deleteAccountById(accountId) ? 'done' : 'no_such_account' }; }
  catch (error) {
    if (error.code !== 'billing_termination_pending' || !isClosing(db, accountId)) throw error;
    return { accountId, deletion: 'waiting_for_billing' };
  }
}

// Another user, root above all, would leave files behind that the API cannot write, and then no deletion works.
function assertOwnFiles(journalPath) {
  let owner;
  try { owner = lstatSync(journalPath).uid; } catch { throw new Error('There is no deletion journal at the configured path.'); }
  if (owner !== process.getuid()) throw new Error('Run this as the user of the API, who owns the deletion journal.');
}

async function command([mode, ...rest]) {
  if (!['--find', '--delete'].includes(mode) || rest.length) throw new Error(USAGE);
  const path = runtimeEnv(process.env, 'DB_PATH');
  if (!path) throw new Error('Set explicit JUSTUP_DB_PATH to the live application database file.');
  checkDatabase(path);
  const sharedState = booleanEnv(process.env, 'SHARED_STATE');
  assertOwnFiles(deletionJournalPath(path, { path: runtimeEnv(process.env, 'DELETION_JOURNAL_PATH'), sharedState }));
  const input = await text(process.stdin);
  if (mode === '--find') {
    const db = connectDatabase(path, { readOnly: true });
    try { return findAccount({ db, address: input }) ?? { accountId: null }; } finally { db.close(); }
  }
  const { configFromEnv, createConfiguredApplication } = await import('./main.mjs'), config = configFromEnv();
  if (!config.servicesEnabled) throw new Error('Use the environment of the API.');
  process.umask(config.sharedState ? 0o007 : 0o077);
  const app = await createConfiguredApplication({ config, report: event => console.error(JSON.stringify(event)) });
  try { return await deleteAccount({ db: app.store.db, auth: app.auth, input }); } finally { await app.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  try { console.log(JSON.stringify(await command(process.argv.slice(2)), null, 2)); }
  catch (error) { if (!reportRefusal(error)) { console.error([error.code, error.message].filter(Boolean).join(': ')); process.exitCode = 1; } }
