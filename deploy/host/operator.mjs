// The operator commands that work on the application database. justup-deploy starts it in a sandbox as the API's user,
// without a network and without settings. It prints one JSON line; nothing else about a failure leaves it.
import { readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectDatabase } from '../../server/database.mjs';
import { recordProvenDeletion, takeOverDeletions, withdrawProvenDeletion } from '../../server/deletion-journal.mjs';
import { ANTHROPIC_PROVIDER } from '../../server/anthropic.mjs';
import { JEV_PROVIDER } from '../../server/jev.mjs';
import { createSpendLedger } from '../../server/spend-ledger.mjs';
import { findStripe, restore, soldIn } from './restore.mjs';

const VOLUME = '/srv/justup_preview';

// The word of a restore that says when Plus opened. justup-deploy has checked it before it stopped anything.
export function openingDate(word) {
  if (word === 'never') return null;
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(word) ? new Date(word) : new Date(NaN);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== word.replace('Z', '.000Z')) throw Object.assign(new Error('The opening date is not one.'), { code: 'opening_date_invalid' });
  return word;
}

// Clears a halt only when the operator names its reason, so a halt nobody has read stays. The totals are for comparing
// the ledger with the provider's console.
export function clearHalt({ dbPath, provider, reason }) {
  if (![ANTHROPIC_PROVIDER, JEV_PROVIDER].includes(provider)) throw Object.assign(new Error('Unknown provider.'), { code: 'unknown_provider' });
  const db = connectDatabase(dbPath);
  try {
    return { event: 'clear_halt', provider, ...createSpendLedger({ db }).clearHalt(provider, reason) };
  } finally { db.close(); }
}

// On a stopped site, for the preparation that follows. The database is only read.
export function recordDeletion({ dbPath, journalPath, id }) {
  const db = connectDatabase(dbPath, { state: 'any', readOnly: true });
  try { return { event: 'record_deletion', ...recordProvenDeletion({ db, path: journalPath, id }) }; } finally { db.close(); }
}

export function withdrawDeletion({ dbPath, journalPath, id }) {
  const db = connectDatabase(dbPath, { state: 'any', readOnly: true });
  try { return { event: 'withdraw_deletion', ...withdrawProvenDeletion({ db, path: journalPath, id }) }; } finally { db.close(); }
}

export function takeOver({ dbPath, journalPath, directory }) {
  const from = readdirSync(directory).filter(name => /^begun-[A-Za-z0-9_.:-]+\.jsonl$/u.test(name)).sort().map(name => join(directory, name));
  const db = connectDatabase(dbPath, { state: 'any', readOnly: true });
  try { return { event: 'take_over_deletions', ...takeOverDeletions({ db, path: journalPath, from }) }; } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    let result;
    const live = `${VOLUME}/journal/deletion-journal.jsonl`, dbPath = `${VOLUME}/state/preview.sqlite`;
    const backup = { state: `${VOLUME}/state`, work: '/var/tmp', name: args[0], publicKey: args[1] };
    if (command === 'restore' && args.length === 3) result = await restore({ ...backup, plusOpenedAt: openingDate(args[2]), live });
    else if (command === 'find-stripe' && args.length === 2) result = { stripe: await findStripe(backup) };
    else if (command === 'stripe-customers' && !args.length) result = { stripe: soldIn(dbPath) ? 'found' : 'none' };
    else if (command === 'clear-halt' && args.length === 2) result = clearHalt({ dbPath, provider: args[0], reason: args[1] });
    else if (command === 'record-deletion' && args.length === 1) result = recordDeletion({ dbPath, journalPath: live, id: args[0] });
    else if (command === 'withdraw-deletion' && args.length === 1) result = withdrawDeletion({ dbPath, journalPath: live, id: args[0] });
    else if (command === 'take-over-deletions' && !args.length) result = takeOver({ dbPath, journalPath: live, directory: '/var/tmp' });
    else throw Object.assign(new Error('Unknown command.'), { code: 'unknown_command' });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.log(JSON.stringify({ event: 'operator', status: 'failed', error: /^[a-z_]{1,64}$/u.test(error.code) ? error.code : 'internal_error' }));
    process.exitCode = 1;
  }
}
