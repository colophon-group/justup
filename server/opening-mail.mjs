// The one mail about the opening of Plus: it tells everybody who had an account before when their full access ends. Read
// when changing who gets it, its text, its limits, or what a restore means for it.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { normalizedEmail } from './account-provider-clients.mjs';
import { booleanEnv, runtimeEnv } from './config.mjs';
import { checkDatabase, reportRefusal } from './database.mjs';
import { createAccessReader } from './entitlements.mjs';
import { OPENING_WEEK_MS as WEEK_MS, readPlusSale, releaseOpeningMail } from './plus-sales.mjs';
import { openStore, transaction } from './store.mjs';

const HOUR_MS = 3_600_000, KIND = 'plus_opening', LOCALES = ['en', 'de', 'fr', 'it', 'es'];
// Resend answers a repeat with the same key for 24 hours without sending again
// (https://resend.com/docs/dashboard/emails/idempotency-keys). After that a repeat could be a second mail.
const REPEAT_MS = 23 * HOUR_MS, RETRY_MS = 10 * 60_000;
// So many mails without an answer mean that sending is disturbed; no further one is begun.
const UNANSWERED = 20;
// After so many refusals in a row the cause is probably here, such as a wrong key, so all mails wait for RETRY_MS.
const REFUSALS = 3;
// How long before the end the operator hears of every reader who is still without the mail.
const WARN_MS = 48 * HOUR_MS;
// The part of a day's and a month's code mails up to which this mail goes. The rest is for codes.
const SHARE = 0.7;
// How long after its first sight a visitor sees a match; the number the notices name (`web/policies/content.ts`).
const VISITOR_DELAY_HOURS = 48, CONTACT = 'business@colophon-group.org';

// Italian: "il 9 gennaio" and "al 9 gennaio", but "l’8 gennaio" and "all’11 gennaio".
const elided = date => /^(8|11) /.test(date), il = date => `${elided(date) ? 'l’' : 'il '}${date}`, al = date => `${elided(date) ? 'all’' : 'al '}${date}`;
const COPY = {
  en: { subject: date => `Your access to Justup changes on ${date}`,
    text: date => `Until now, your Justup account has had full access without an end date. This changes: your full access now lasts until ${date}. You don’t need to do anything. No card is needed, and nothing will be charged.

After that, you see matches ${VISITOR_DELAY_HOURS} hours after we first find them. Hiring reports then show fewer breakdowns, and your company requests no longer have priority. Your searches and followed companies stay saved. If you want to keep seeing the newest matches, you can choose Plus on Justup.

The terms and the privacy notice on Justup have changed too. Questions? Write to ${CONTACT}.` },
  de: { subject: date => `Dein Zugang zu Justup ändert sich am ${date}`,
    text: date => `Bisher hatte dein Justup-Konto vollen Zugang ohne Enddatum. Das ändert sich: Du hast jetzt noch bis ${date} vollen Zugang. Du musst nichts tun. Du brauchst keine Karte, und es wird nichts abgebucht.

Danach siehst du Treffer ${VISITOR_DELAY_HOURS} Stunden, nachdem wir sie zuerst gefunden haben. Stellenberichte zeigen dann weniger Aufschlüsselungen, und deine Unternehmensanfragen haben keine Priorität mehr. Deine Suchen und die Unternehmen, denen du folgst, bleiben gespeichert. Wenn du weiterhin die neuesten Treffer sehen möchtest, kannst du dich auf Justup für Plus entscheiden.

Auch die Nutzungsbedingungen und die Datenschutzhinweise auf Justup haben sich geändert. Fragen? Schreib an ${CONTACT}.` },
  fr: { subject: date => `Votre accès à Justup change le ${date}`,
    text: date => `Jusqu’à présent, votre compte Justup avait un accès complet sans date de fin. Cela change : votre accès complet dure maintenant jusqu’au ${date}. Vous n’avez rien à faire. Aucune carte n’est nécessaire et rien ne sera débité.

Ensuite, vous verrez les offres ${VISITOR_DELAY_HOURS} heures après leur découverte. Les rapports de recrutement affichent alors moins de détails, et vos demandes d’entreprises ne sont plus prioritaires. Vos recherches et entreprises suivies restent enregistrées. Si vous voulez continuer à voir les dernières offres, vous pouvez choisir Plus sur Justup.

Les conditions d’utilisation et la notice de confidentialité de Justup ont aussi changé. Une question ? Écrivez à ${CONTACT}.` },
  it: { subject: date => `Il tuo accesso a Justup cambia ${il(date)}`,
    text: date => `Finora il tuo account Justup aveva l’accesso completo senza una data di fine. Ora cambia: il tuo accesso completo dura fino ${al(date)}. Non devi fare nulla. Non serve una carta e non ti verrà addebitato nulla.

Dopo vedrai le offerte ${VISITOR_DELAY_HOURS} ore dopo che le abbiamo trovate per la prima volta. I rapporti sulle offerte mostrano allora meno dettagli e le tue richieste di aziende non hanno più la priorità. Le tue ricerche e le aziende seguite restano salvate. Se vuoi continuare a vedere le offerte più recenti, puoi scegliere Plus su Justup.

Sono cambiate anche le condizioni d’uso e l’informativa sulla privacy di Justup. Domande? Scrivi a ${CONTACT}.` },
  es: { subject: date => `Tu acceso a Justup cambia el ${date}`,
    text: date => `Hasta ahora, tu cuenta de Justup tenía acceso completo sin fecha de fin. Esto cambia: tu acceso completo dura ahora hasta el ${date}. No tienes que hacer nada. No necesitas tarjeta y no se te cobrará nada.

Después verás las coincidencias ${VISITOR_DELAY_HOURS} horas después de que las encontremos por primera vez. Los informes de empleo muestran entonces menos desgloses y tus solicitudes de empresas dejan de tener prioridad. Tus búsquedas y empresas seguidas se conservan. Si quieres seguir viendo las últimas coincidencias, puedes elegir Plus en Justup.

También han cambiado las condiciones de uso y el aviso de privacidad de Justup. ¿Preguntas? Escribe a ${CONTACT}.` },
};
/** Subject and text for one reader. The day is the one in UTC, because the server does not know the reader's time zone. */
export function openingMail(locale, endsAt) {
  const date = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, { dateStyle: 'long', timeZone: 'UTC' }).format(endsAt).replace(/^1 (?=janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre)/u, '1er ');
  return { subject: COPY[locale].subject(date), text: COPY[locale].text(date) };
}

// Mails about an account that must arrive once, or until they do. `sent_at` is the mark that a mail is settled, and goes
// with the account. `email` is empty for the present address of the account; `about_at` is the date in the text.
const initialize = db => db.exec(`CREATE TABLE IF NOT EXISTS justup_account_mails(
  mail_id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  email TEXT, kind TEXT NOT NULL, locale TEXT NOT NULL,
  created_at INTEGER NOT NULL, about_at INTEGER, sent_at INTEGER) STRICT;
  CREATE INDEX IF NOT EXISTS justup_account_mails_account ON justup_account_mails(account_id);`);
const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;
// The same account always has the same mail ID, in the form of a UUID.
const mailIdOf = accountId => createHash('sha256').update(`${KIND}:${accountId}`).digest('hex').slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

// Who still has to be told, oldest account first: free access that now has an end, and nothing bought. The access reader
// decides, so an account that is being deleted, pays, owes a payment or has one being checked is left out.
function* untold(db, now, opensAt) {
  const access = createAccessReader({ db, now });
  const rows = db.prepare(`SELECT id,email FROM auth_accounts a WHERE created_at<?
    AND NOT EXISTS (SELECT 1 FROM justup_account_mails WHERE account_id=a.id AND kind=?) ORDER BY created_at,id`).all(opensAt, KIND);
  for (const account of rows) { const endsAt = freeEnd(access(account.id)); if (endsAt !== null) yield { ...account, endsAt }; }
}
const freeEnd = access => access?.kind === 'free' && access.until !== null && !access.subscribed && !access.paymentDue ? Date.parse(access.until) : null;

function localeOf(db, accountId) {
  const chosen = hasTable(db, 'justup_preferences') ? db.prepare('SELECT interface_locale locale FROM justup_preferences WHERE owner_id=?').get(accountId)?.locale : null;
  const accepted = hasTable(db, 'auth_terms_acceptances')
    ? db.prepare('SELECT locale FROM auth_terms_acceptances WHERE account_id=? ORDER BY accepted_at DESC, usage_version DESC LIMIT 1').get(accountId)?.locale : null;
  const locale = chosen ?? accepted;
  return LOCALES.includes(locale) ? locale : 'en';
}

// How many accounts are done with, how many still have to get the mail, and how many of those have a try without an answer.
function openingMailCounts({ db, now, opensAt }) {
  const { settled, unanswered } = db.prepare('SELECT count(sent_at) settled,count(*)-count(sent_at) unanswered FROM justup_account_mails WHERE kind=?').get(KIND);
  return { settled, unanswered, open: [...untold(db, now, opensAt)].length + unanswered };
}

// Runner side. `mailer` is the code mailer, which owns the Resend client, the count of mails and their pace. `logger` gets
// events without addresses.
export function createOpeningMailer({ db, mailer, now = Date.now, logger = () => {} }) {
  initialize(db);
  const log = event => { try { logger(event); } catch { /* Logging cannot stop the mail. */ } };
  const triedAt = new Map(), refusedAt = new Map();
  let reportedAt = -Infinity, reported = '', warnedAt = -Infinity, ended = false, running = false, refusals = 0, pausedUntil = -Infinity, pauseToldAt = -Infinity;
  const settle = mailId => { triedAt.delete(mailId); db.prepare('UPDATE justup_account_mails SET sent_at=? WHERE mail_id=? AND sent_at IS NULL').run(now(), mailId); };
  const unanswered = () => db.prepare(`SELECT m.*,a.email address FROM justup_account_mails m JOIN auth_accounts a ON a.id=m.account_id
    WHERE m.kind=? AND m.sent_at IS NULL ORDER BY m.created_at,m.mail_id`).all(KIND);

  // The next mail: one whose answer is missing, repeated with the same ID and text, else that of the next account. The row
  // is written before the request, so that no crash can lead to a mail with another ID or text.
  function claim(opensAt) {
    const access = createAccessReader({ db, now }), waiting = unanswered();
    for (const row of waiting) {
      if (now() - row.created_at >= REPEAT_MS) { settle(row.mail_id); log({ event: 'opening_mail_unconfirmed', accountId: row.account_id }); continue; }
      if (now() - (triedAt.get(row.mail_id) ?? -Infinity) < RETRY_MS || freeEnd(access(row.account_id)) === null) continue;
      triedAt.set(row.mail_id, now());
      return { mailId: row.mail_id, accountId: row.account_id, email: row.address, locale: row.locale, endsAt: row.about_at, first: false };
    }
    if (waiting.length >= UNANSWERED) return null;
    // Refused ones come last, so that an address Resend never takes does not hold up the others.
    const open = [...untold(db, now, opensAt)], again = ({ id }) => now() - refusedAt.get(id) >= RETRY_MS;
    for (const { id, email, endsAt } of [...open.filter(({ id }) => !refusedAt.has(id)), ...open.filter(({ id }) => refusedAt.has(id)).filter(again)]) {
      const mailId = mailIdOf(id), locale = localeOf(db, id);
      db.prepare('INSERT INTO justup_account_mails(mail_id,account_id,kind,locale,created_at,about_at) VALUES(?,?,?,?,?,?)').run(mailId, id, KIND, locale, now(), endsAt);
      triedAt.set(mailId, now());
      return { mailId, accountId: id, email, locale, endsAt, first: true };
    }
    return null;
  }
  // How far it has come, whenever that changes in kind and then every hour, until nobody is left. What needs the operator
  // has events of its own: once a day that the mail is held or late, and once that its time ended with readers left.
  function report({ opensAt, onSale, held }) {
    const endsAt = opensAt + WEEK_MS;
    if (now() >= endsAt) {
      if (ended || now() >= endsAt + WEEK_MS) return;
      ended = true; const { settled, open } = openingMailCounts({ db, now: () => endsAt - 1, opensAt }); if (open) log({ event: 'opening_mail_incomplete', settled, open });
      return;
    }
    const state = held ? 'held' : onSale ? 'sending' : 'sale_closed';
    if (now() - reportedAt < HOUR_MS && reported.startsWith(state)) return;
    const { settled, open, unanswered } = openingMailCounts({ db, now, opensAt }), room = mailer.roomForOther({ share: SHARE, until: endsAt }), line = `${state}:${settled}:${open}`;
    if (open || line !== reported) log({ event: 'opening_mail', state, settled, open, unanswered, refused: refusedAt.size });
    if (now() - warnedAt >= 24 * HOUR_MS) {
      const late = open > room || open && now() >= endsAt - WARN_MS;
      if (held) log({ event: 'opening_mail_held', settled, open });
      if (late) log({ event: 'opening_mail_late', state, settled, open, room });
      if (held || late) warnedAt = now();
    }
    reportedAt = now(); reported = line;
  }
  function refuse(accountId) {
    refusedAt.set(accountId, now()); if (++refusals < REFUSALS) return;
    refusals = 0; pausedUntil = now() + RETRY_MS;
    if (now() - pauseToldAt >= 24 * HOUR_MS) { pauseToldAt = now(); log({ event: 'opening_mail_refused', refused: refusedAt.size }); }
  }
  return {
    // Sends at most one mail. The runner calls this every few seconds.
    async sendNext() {
      const sale = readPlusSale(db);
      if (running || !sale || now() < sale.opensAt) return false;
      report(sale);
      if (!mailer.available() || sale.held || !sale.onSale || now() >= sale.opensAt + WEEK_MS || now() < pausedUntil) return false;
      running = true;
      try {
        const result = await mailer.sendOther({ share: SHARE, claim: () => claim(sale.opensAt), compose: ({ mailId, email, locale, endsAt }) => ({ mailId, email, ...openingMail(locale, endsAt) }) });
        if (!result) return false;
        const { mailId, accountId, first } = result.mail;
        if (result.sent) { settle(mailId); refusedAt.delete(accountId); refusals = 0; }
        // Resend took nothing, so this account is as if never tried. After an earlier try without an answer it may have.
        if (result.unsent && first) { triedAt.delete(mailId); db.prepare('DELETE FROM justup_account_mails WHERE mail_id=? AND sent_at IS NULL').run(mailId); }
        if (result.refused) refuse(accountId);
        return result.sent;
      } finally { running = false; }
    },
  };
}

// After a restore the operator says who has the mail: `addresses` are those that Resend shows as recipients. Without
// `readers` this only counts, because a mark cannot be taken back and a wrong list would leave its readers without the mail.
// With the number that was counted it marks their accounts and lets the mail go on, all at once or not at all. Once the
// mail goes on, the same adds marks that were missing.
export function resumeOpeningMail({ db, addresses, readers = null, now = Date.now }) {
  initialize(db);
  return transaction(db, () => {
    const sale = readPlusSale(db); if (!sale) throw new Error('Plus was never put on sale, so there is no such mail.');
    const accounts = [...new Set(addresses)].map(address => db.prepare('SELECT id FROM auth_accounts WHERE email=?').get(address)?.id), told = new Set(accounts.filter(Boolean));
    if (accounts.length && !told.size) throw new Error('No address in the file belongs to an account, so it is probably the wrong list. Nothing was changed, and the file is kept.');
    const tried = db.prepare('SELECT account_id id FROM justup_account_mails WHERE kind=? AND sent_at IS NULL').all(KIND);
    const wouldGetIt = [...untold(db, now, sale.opensAt), ...tried].filter(({ id }) => !told.has(id)).length, counts = { told: told.size, unknown: accounts.length - told.size, wouldGetIt };
    if (readers === null) return { openingMail: sale.held ? 'held' : 'released', ...counts };
    if (readers !== wouldGetIt) throw new Error(`${wouldGetIt} readers would get the mail, not ${readers}. Nothing was changed.`);
    for (const id of told) db.prepare(`INSERT INTO justup_account_mails(mail_id,account_id,kind,locale,created_at,sent_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(mail_id) DO UPDATE SET sent_at=coalesce(sent_at,excluded.sent_at)`).run(mailIdOf(id), id, KIND, localeOf(db, id), now(), now());
    releaseOpeningMail(db);
    return { openingMail: 'released', ...counts };
  });
}

function readAddresses(path) {
  if (!lstatSync(path).isFile()) throw new Error('Name a regular file with one address per line.');
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).map(line => line.trim());
  // The message names the line, never the address.
  const addresses = lines.flatMap((line, index) => { if (!line) return []; try { return [normalizedEmail(line)]; } catch { throw new Error(`Line ${index + 1} is not one email address.`); } });
  if (!addresses.length) throw new Error('The file names no address. If Resend shows no such mail, use --sent-to-nobody.');
  return addresses;
}
// Prints counts only. The file with the addresses is deleted once their accounts are marked, and kept otherwise.
export function openingMailCommand({ args, env = process.env, now }) {
  const rest = [...args], file = rest[0] === '--sent-to' ? rest.splice(0, 2)[1] : null, listed = file === null ? rest.shift() === '--sent-to-nobody' : file !== undefined;
  const readers = rest.length === 2 && rest[0] === '--release' && /^\d{1,9}$/.test(rest[1]) ? Number(rest[1]) : null;
  if (!listed || rest.length && readers === null) throw new Error('Usage: node server/opening-mail.mjs (--sent-to <file> | --sent-to-nobody) [--release <number of readers>]');
  const dbPath = runtimeEnv(env, 'DB_PATH'), sharedState = booleanEnv(env, 'SHARED_STATE');
  if (!dbPath) throw new Error('Set explicit JUSTUP_DB_PATH to the live application database file.');
  checkDatabase(dbPath);
  const addresses = file === null ? [] : readAddresses(file);
  process.umask(sharedState ? 0o007 : 0o077);
  const store = openStore(dbPath, { sharedState });
  let result; try { result = resumeOpeningMail({ db: store.db, addresses, readers, now }); } finally { store.close(); }
  if (file === null) return result;
  if (readers === null) return { ...result, addressFile: 'kept' };
  try { unlinkSync(file); } catch { throw new Error(`The accounts are marked (${JSON.stringify(result)}), but the file with the addresses could not be deleted. Delete the file.`); }
  return { ...result, addressFile: 'deleted' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  try { console.log(JSON.stringify(openingMailCommand({ args: process.argv.slice(2) }), null, 2)); }
  catch (error) { if (!reportRefusal(error)) { console.error([error.code, error.message].filter(Boolean).join(': ')); process.exitCode = 1; } }
