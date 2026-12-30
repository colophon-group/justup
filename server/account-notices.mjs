// Account security and lifecycle notice mails queued in justup_account_mails. Read when
// changing address-change, undo or account-closing notices or their delivery loop.
// Unlike one-time codes, notices never give up after 10 minutes: the runner draws from
// the deletion-code reserve, repeats with the same mail ID, deletes the row once Resend
// accepts it, and logs an event without any address when a notice waits longer than an hour.
import { randomUUID } from 'node:crypto';

const DAY_MS = 86_400_000, HOUR_MS = 3_600_000;
const UNDO_DAYS = 14, UNDO_MS = UNDO_DAYS * DAY_MS;
const RETRY_MS = 10_000, REFUSED_RETRY_MS = 10 * 60_000;
const LOCALES = ['en', 'de', 'fr', 'it', 'es'];

export const NOTICE_KINDS = Object.freeze([
  'address_changed',
  'address_change_undone',
  'account_closed_old',
  'account_closed_present',
]);

// Italian: "il 9 gennaio" and "al 9 gennaio", but "l’8 gennaio" and "all’11 gennaio".
const elided = date => /^(8|11) /u.test(date);
const il = date => `${elided(date) ? 'l’' : 'il '}${date}`;

export function formatUtcDate(locale, timestamp) {
  const safe = LOCALES.includes(locale) ? locale : 'en';
  return new Intl.DateTimeFormat(safe === 'en' ? 'en-GB' : safe, { dateStyle: 'long', timeZone: 'UTC' })
    .format(timestamp)
    .replace(/^1 (?=janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre)/u, '1er ');
}

export function accountLocale(db, accountId, fallback = 'en') {
  const chosen = db.prepare('SELECT interface_locale locale FROM justup_preferences WHERE owner_id=?').get(accountId)?.locale;
  const accepted = db.prepare('SELECT locale FROM auth_terms_acceptances WHERE account_id=? ORDER BY accepted_at DESC, usage_version DESC LIMIT 1').get(accountId)?.locale;
  const locale = chosen ?? accepted ?? fallback;
  return LOCALES.includes(locale) ? locale : 'en';
}

const COPY = {
  address_changed: {
    en: {
      subject: () => 'The address of your Justup account was changed',
      text: (changed, until) => `The address of your Justup account was changed on ${changed}, and this address no longer signs in to it. If that was you, there is nothing to do. If not, go to Justup, choose Sign in and enter this address before ${until}. You can then take the account back.`,
    },
    de: {
      subject: () => 'Die Adresse deines Justup-Kontos wurde geändert',
      text: (changed, until) => `Die Adresse deines Justup-Kontos wurde am ${changed} geändert, und diese Adresse meldet dich nicht mehr daran an. Wenn du das warst, musst du nichts tun. Wenn nicht, öffne Justup, wähle Anmelden und gib diese Adresse vor dem ${until} ein. Du kannst das Konto dann zurückholen.`,
    },
    fr: {
      subject: () => 'L’adresse de votre compte Justup a été modifiée',
      text: (changed, until) => `L’adresse de votre compte Justup a été modifiée le ${changed}, et cette adresse ne permet plus de vous y connecter. Si c’était vous, vous n’avez rien à faire. Sinon, allez sur Justup, choisissez Connexion et saisissez cette adresse avant le ${until}. Vous pourrez alors reprendre le compte.`,
    },
    it: {
      subject: () => 'L’indirizzo del tuo account Justup è stato modificato',
      text: (changed, until) => `L’indirizzo del tuo account Justup è stato modificato ${il(changed)} e questo indirizzo non consente più di accedervi. Se sei stato tu, non devi fare nulla. Altrimenti vai su Justup, scegli Accedi e inserisci questo indirizzo prima del ${until}. Potrai quindi riprendere l’account.`,
    },
    es: {
      subject: () => 'Se ha cambiado la dirección de tu cuenta de Justup',
      text: (changed, until) => `La dirección de tu cuenta de Justup se cambió el ${changed}, y esta dirección ya no sirve para iniciar sesión en ella. Si fuiste tú, no tienes que hacer nada. Si no, ve a Justup, elige Iniciar sesión e introduce esta dirección antes del ${until}. Entonces podrás recuperar la cuenta.`,
    },
  },
  address_change_undone: {
    en: {
      subject: () => 'An address change to this address was undone',
      text: undone => `The address change of a Justup account to this address was undone on ${undone}. This address no longer signs in to that account.`,
    },
    de: {
      subject: () => 'Eine Adressänderung auf diese Adresse wurde rückgängig gemacht',
      text: undone => `Die Änderung eines Justup-Kontos auf diese Adresse wurde am ${undone} rückgängig gemacht. Diese Adresse meldet dich nicht mehr an diesem Konto an.`,
    },
    fr: {
      subject: () => 'Un changement d’adresse vers cette adresse a été annulé',
      text: undone => `Le changement d’adresse d’un compte Justup vers cette adresse a été annulé le ${undone}. Cette adresse ne permet plus de se connecter à ce compte.`,
    },
    it: {
      subject: () => 'Una modifica di indirizzo verso questo indirizzo è stata annullata',
      text: undone => `La modifica dell’indirizzo di un account Justup verso questo indirizzo è stata annullata ${il(undone)}. Questo indirizzo non consente più di accedere a quell’account.`,
    },
    es: {
      subject: () => 'Se ha deshecho un cambio de dirección hacia esta dirección',
      text: undone => `El cambio de dirección de una cuenta de Justup hacia esta dirección se deshizo el ${undone}. Esta dirección ya no sirve para iniciar sesión en esa cuenta.`,
    },
  },
  account_closed_old: {
    en: {
      subject: () => 'Your Justup account was closed',
      text: (closed, deleteAt) => `The account was closed on ${closed} and will be deleted on ${deleteAt}. If that was not you, sign in with this address before then.`,
    },
    de: {
      subject: () => 'Dein Justup-Konto wurde geschlossen',
      text: (closed, deleteAt) => `Das Konto wurde am ${closed} geschlossen und wird am ${deleteAt} gelöscht. Wenn du das nicht warst, melde dich bis dahin mit dieser Adresse an.`,
    },
    fr: {
      subject: () => 'Votre compte Justup a été fermé',
      text: (closed, deleteAt) => `Le compte a été fermé le ${closed} et sera supprimé le ${deleteAt}. Si ce n’était pas vous, connectez-vous avec cette adresse avant cette date.`,
    },
    it: {
      subject: () => 'Il tuo account Justup è stato chiuso',
      text: (closed, deleteAt) => `L’account è stato chiuso ${il(closed)} e verrà eliminato ${il(deleteAt)}. Se non sei stato tu, accedi con questo indirizzo prima di quella data.`,
    },
    es: {
      subject: () => 'Tu cuenta de Justup ha sido cerrada',
      text: (closed, deleteAt) => `La cuenta se cerró el ${closed} y se eliminará el ${deleteAt}. Si no fuiste tú, inicia sesión con esta dirección antes de esa fecha.`,
    },
  },
  account_closed_present: {
    en: {
      subject: () => 'Your Justup account was closed',
      text: (closed, deleteAt) => `Your Justup account was closed on ${closed} and will be deleted on ${deleteAt}. Until then, only the previous address can take it back.`,
    },
    de: {
      subject: () => 'Dein Justup-Konto wurde geschlossen',
      text: (closed, deleteAt) => `Dein Justup-Konto wurde am ${closed} geschlossen und wird am ${deleteAt} gelöscht. Bis dahin kann es nur die frühere Adresse zurückholen.`,
    },
    fr: {
      subject: () => 'Votre compte Justup a été fermé',
      text: (closed, deleteAt) => `Votre compte Justup a été fermé le ${closed} et sera supprimé le ${deleteAt}. D’ici là, seule l’adresse précédente peut le reprendre.`,
    },
    it: {
      subject: () => 'Il tuo account Justup è stato chiuso',
      text: (closed, deleteAt) => `Il tuo account Justup è stato chiuso ${il(closed)} e verrà eliminato ${il(deleteAt)}. Fino ad allora solo l’indirizzo precedente può riprenderlo.`,
    },
    es: {
      subject: () => 'Tu cuenta de Justup ha sido cerrada',
      text: (closed, deleteAt) => `Tu cuenta de Justup se cerró el ${closed} y se eliminará el ${deleteAt}. Hasta entonces solo la dirección anterior puede recuperarla.`,
    },
  },
};

/** Subject and plain text for one account notice row. Pure over the stored row so repeats send identical content. */
export function accountNoticeCopy(kind, locale, { createdAt, aboutAt }) {
  const safe = LOCALES.includes(locale) ? locale : 'en';
  const template = COPY[kind]?.[safe];
  if (!template) throw new TypeError(`Unknown account notice kind: ${kind}`);
  if (kind === 'address_changed') {
    const changedAt = aboutAt ?? createdAt;
    return { subject: template.subject(), text: template.text(formatUtcDate(safe, changedAt), formatUtcDate(safe, changedAt + UNDO_MS)) };
  }
  if (kind === 'address_change_undone') {
    return { subject: template.subject(), text: template.text(formatUtcDate(safe, aboutAt ?? createdAt)) };
  }
  return { subject: template.subject(), text: template.text(formatUtcDate(safe, createdAt), formatUtcDate(safe, aboutAt)) };
}

/** Queues one notice row inside the caller's transaction. `email` is null for the account's present address. */
export function queueAccountNotice(db, { accountId, email = null, kind, locale, createdAt, aboutAt }) {
  if (!NOTICE_KINDS.includes(kind)) throw new TypeError(`Unknown account notice kind: ${kind}`);
  const safeLocale = LOCALES.includes(locale) ? locale : 'en';
  const mailId = randomUUID();
  db.prepare('INSERT INTO justup_account_mails(mail_id,account_id,email,kind,locale,created_at,about_at,sent_at) VALUES(?,?,?,?,?,?,?,NULL)')
    .run(mailId, accountId, email, kind, safeLocale, createdAt, aboutAt);
  return mailId;
}

/** Removes unsent address-change and closing notices for an account (leaving any opening-day mail row intact). */
export function clearPendingAccountNotices(db, accountId) {
  const placeholders = NOTICE_KINDS.map(() => '?').join(',');
  db.prepare(`DELETE FROM justup_account_mails WHERE account_id=? AND sent_at IS NULL AND kind IN (${placeholders})`)
    .run(accountId, ...NOTICE_KINDS);
}

/**
 * Runner side: delivers queued account notices from the deletion-code reserve, repeating
 * with the same mail_id and deleting each row once Resend accepts it. Logs an event
 * without any email address when a notice has waited longer than an hour.
 */
export function createAccountNoticeMailer({ db, mailer, now = Date.now, logger = () => {} }) {
  const log = event => { try { logger(event); } catch { /* Logging cannot stop delivery. */ } };
  const placeholders = NOTICE_KINDS.map(() => '?').join(',');
  const selectPending = db.prepare(`SELECT m.mail_id, m.account_id, coalesce(m.email, a.email) AS recipient, m.kind, m.locale, m.created_at, m.about_at
    FROM justup_account_mails m JOIN auth_accounts a ON a.id = m.account_id
    WHERE m.sent_at IS NULL AND m.kind IN (${placeholders}) ORDER BY m.created_at, m.mail_id`);
  const removeMail = db.prepare('DELETE FROM justup_account_mails WHERE mail_id=?');
  const retryAt = new Map(), countedOnce = new Set(), overdueLoggedAt = new Map();
  let running = false;

  function reportOverdue(rows) {
    const at = now();
    const live = new Set(rows.map(row => row.mail_id));
    for (const id of overdueLoggedAt.keys()) if (!live.has(id)) overdueLoggedAt.delete(id);
    for (const id of retryAt.keys()) if (!live.has(id)) retryAt.delete(id);
    for (const id of countedOnce) if (!live.has(id)) countedOnce.delete(id);
    for (const row of rows) {
      const ageMs = at - row.created_at;
      if (ageMs < HOUR_MS) continue;
      if (at - (overdueLoggedAt.get(row.mail_id) ?? -Infinity) < HOUR_MS) continue;
      overdueLoggedAt.set(row.mail_id, at);
      log({ event: 'account_notice_overdue', kind: row.kind, ageMs });
    }
  }

  async function sendNext() {
    if (running) return false;
    const rows = selectPending.all(...NOTICE_KINDS);
    reportOverdue(rows);
    if (!rows.length || !mailer.available()) return false;
    running = true;
    try {
      const result = await mailer.sendReservedNotice({
        claim: () => {
          const at = now();
          for (const row of selectPending.all(...NOTICE_KINDS)) {
            if (at < (retryAt.get(row.mail_id) ?? -Infinity)) continue;
            const first = !countedOnce.has(row.mail_id);
            countedOnce.add(row.mail_id);
            return {
              mailId: row.mail_id,
              email: row.recipient,
              kind: row.kind,
              locale: row.locale,
              createdAt: row.created_at,
              aboutAt: row.about_at,
              first,
            };
          }
          return null;
        },
        compose: ({ mailId, email, kind, locale, createdAt, aboutAt }) => ({
          mailId,
          email,
          ...accountNoticeCopy(kind, locale, { createdAt, aboutAt }),
        }),
      });
      if (!result) return false;
      const { mailId } = result.mail;
      if (result.sent) {
        removeMail.run(mailId);
        retryAt.delete(mailId);
        countedOnce.delete(mailId);
        overdueLoggedAt.delete(mailId);
        return true;
      }
      if (result.unsent) countedOnce.delete(mailId);
      retryAt.set(mailId, now() + (result.refused ? REFUSED_RETRY_MS : RETRY_MS));
      return false;
    } finally {
      running = false;
    }
  }

  async function sendPending() {
    let sent = 0;
    while (await sendNext()) sent++;
    return sent;
  }

  return { sendNext, sendPending };
}
