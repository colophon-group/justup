---
summary: Email-code sign-in, accounts, sessions, code limits and account deletion.
read_when: Changing sign-in, code delivery or limits, sessions or account deletion.
---

# Accounts and sessions

A person signs in with an email address and a one-time code sent to it. The first sign-in with an address creates its account. The same kind of code confirms account deletion. There is no password.

| File | Owns |
| --- | --- |
| [`server/sign-in-codes.mjs`](../server/sign-in-codes.mjs) | Code requests and checks in the API; the code generator and mail loop in the runner. |
| [`server/auth.mjs`](../server/auth.mjs) | Accounts, policy acceptance, sessions and deletion. |
| [`server/delete-account.mjs`](../server/delete-account.mjs) | Deletion by an operator, for a person who asks by mail. |
| [`server/http.mjs`](../server/http.mjs) | Routes, cookies, Origin and CSRF checks, request limits. |
| [`server/account-provider-clients.mjs`](../server/account-provider-clients.mjs) | Address normalisation, mail templates and the Resend client. |

## Sign in

| Request | Response |
| --- | --- |
| `POST /auth/code` with exactly `{email,acceptance}` | `202 {requested:true}` and the `__Host-justup_code` cookie. |
| `POST /auth/session` with exactly `{code}` | `201` for a new account, `200` for an existing one: the `/session` body plus `visitorHandoff`. |

Both are guest requests with the usual exact Origin, CSRF token and bounded JSON.

1. The API stores a challenge: the address, purpose, language, accepted policy scope and the hash of the cookie's token. A new request from the same browser replaces its previous challenge; a refused one leaves it working.
2. The runner's mail loop draws an eight-digit code with `crypto.randomInt`, stores its HMAC and sends the code.
3. The browser sends the code. The address, purpose and language come from the challenge, never from this request. One transaction spends the code, creates the account on first use, records the acceptance, revokes this browser's previous session, issues a session and [transfers the visitor's work](visitor-search.md). A failing step undoes all of them.

After a `201` the page says that the address had no account and that a new one was created.

A page whose account session ends says why. Past the session's own deadline it asks the reader to sign in again. Before it, the page says only that the reader is no longer signed in on this device: the server answers the same after a sign-out elsewhere and after a deletion of the account.

The reply to `POST /auth/code` is the same for an address with an account, without one or that rejects mail, and it never waits for the mail provider. An address that is not valid answers `email_invalid` (400). No account exists before the code is confirmed.

A code is valid for ten minutes, works once, and works only in the browser that requested it. It allows five wrong attempts; each is stored before the comparison, which is constant-time. A correct code whose later step fails stays usable. `code_invalid` (400) is a wrong code; `code_expired` (410) means there is no usable challenge and a new code is needed.

`acceptance` is `{usageVersion,locale,adultAndCapable:true}`: the person agrees to the Terms and confirms they are at least 18 and legally able to agree. The version must be the currently admitted one and the locale must equal the request's language. A new account stores it in `auth_registration_acceptance` with the acceptance time and the exact notice identities (URLs, version, fallback, source commit and page hashes). If the notices change between the two steps, the code answers `code_expired`. An existing account's record does not change. `POST /auth/code` and `POST /auth/session` are closed until the policies are reviewed ([processing admission](processing-admission.md)).

Addresses are compared after `normalizedEmail`: ASCII syntax check and lower case. Plus and dot variants are different accounts. `auth_accounts.email` is unique.

`/session` reports `authentication:{method:'email_code',loginEnabled,codesEnabled,codesResumeAt,reason,pendingCode}`. `codesEnabled` is false while no code can be sent; a code already received still works. When the codes are used up, requests answer `codes_paused` (503) and `codesResumeAt` is the time when codes are sent again, also given by `Retry-After`. After a used-up monthly provider quota that time is unknown: `codesResumeAt` is null and the header is absent. `pendingCode` is null or `{purpose,email,expiresAt}` for the unused request of this browser, so a reload can return to the code step; `email` is shortened to `r…@example.test`.

## Limits

| Limit | Default | When reached |
| --- | --- | --- |
| Codes per address and network | 5 an hour | `429` |
| Networks with that allowance per address | 20 an hour | A further network gets one code an hour, then `429` |
| Codes per network, all addresses | 30 an hour for an IPv4 address or IPv6 /64; a [share of the day's codes](#configure-mail) for an IPv4 address or IPv6 /48 | `429` |
| Code entries per address and network | 15 an hour | `429` |
| New accounts per network | 10 an hour | `429` |
| All sign-in codes | see the mail settings below | `codesEnabled` is false until the next UTC day or month |

Every `429` carries the true wait in `Retry-After`. It depends on requests only, never on whether an account exists. Unless the table says otherwise, a network is an IPv4 address or an IPv6 /64.

Requests from other networks do not use up an owner's allowance for an address. Two limits are accepted:

- Someone on the owner's own network can use up that network's allowance for the address, for at most an hour.
- Guesses at one address from many networks are bounded only by the limit for all sign-in codes, because each guess needs a sent code and every code allows five. A stricter limit per address would let others lock the owner out.

The daily count of a network is stored in `justup_sign_in_network_usage` under a hash keyed with the code key and the day. Cleanup deletes it after the UTC day ends, as the privacy notice says. The other per-network limits are counted in the API process ([`server/rate-limit.mjs`](../server/rate-limit.mjs)) and reset with it.

## Configure mail

The runner configuration takes `signInMail:{apiKey,codeKey,maxDaily,maxMonthly,alertReserveDaily,alertReserveMonthly}`; all are required. On a host they come from the [host settings](../deploy/host/settings.md).

| Setting | Meaning |
| --- | --- |
| `maxDaily`, `maxMonthly` | The mails a day and a month that the [Resend plan](https://resend.com/docs/knowledge-base/account-quotas-and-limits) allows. Received mails count towards it too. |
| `alertReserveDaily`, `alertReserveMonthly` | How many of the day's mails, and of the month's, are kept for operator alerts. Sign-in and deletion codes stop at each limit minus its reserve. |

Each is a positive whole number, no daily number exceeds its monthly one, and each reserve is smaller than its limit. For a plan without a daily limit, set `maxDaily` to the monthly one. At least two code mails a day must be left. The rest follows from these settings:

- Code mails are the limits without the reserves. One day uses at most a tenth of the month's.
- The last twentieth of the code mails is only for deletion codes, so an account can be deleted when sign-in codes have stopped.
- One network can request a twentieth of a day's sign-in codes, but at least ten, and never more than a quarter. Deletion codes count towards it.

What this gives for two plan sizes:

| Plan | Reserve, day and month | Code mails a day | Sign-in codes a day | One network a day |
| --- | --- | --- | --- | --- |
| 100 a day, 3,000 a month | 15 and 465 | 85 | 81 | 10 |
| 50,000 a month, no daily limit | 100 and 1,000 | 4,900 | 4,655 | 232 |

The runner stores the result at its start and the API reads it from there. When the sign-in codes are used up, nobody can request one until the next UTC day or month. If Resend reports a used-up quota, which mail outside this service can cause, all code requests close until the next UTC day and are then tried again; restarting the runner tries at once. `apiKey` is the Resend sending key; the API never holds it. `codeKey` is a random printable ASCII secret of 32 to 512 bytes. The API reads the same value from `JUSTUP_SIGN_IN_CODE_KEY`. The runner stores the key's SHA-256; if the API's key differs, `codesEnabled` stays false.

The runner reports `signInCodes` in its heartbeat while it can send. Its mail loop is separate from the task queue, so a full queue or a paused model does not delay codes. It checks for queued codes every 500 ms and sends them on four workers, starting at most five requests a second; [Resend accepts ten a second per team](https://resend.com/docs/api-reference/rate-limit). A failed send is tried three times with the same code and Resend idempotency key. A throttled one waits as long as Resend asks and is tried again until the code expires. A runner that stops while sending draws a new code for the request when it starts. When a mail cannot be sent, the challenge is marked failed and the browser is not told.

The runner logs JSON events without addresses: `sign_in_mail_limit_near` when 80% of the sign-in codes are used, `sign_in_mail_limit_reached` when all are, `sign_in_mail_unused` when at least ten sign-in codes of a day, and a third of the code mails or more, ended without being used, `sign_in_mail_quota_exhausted` when Resend refuses for its quota and `sign_in_mail_failed` for a mail that was given up. The limit events follow the state, so a lowered limit or a restart reports it again.

Mail is plain text from Justup in the request's language, with one fixed template per purpose. Its sender is `mailSender` in [`site.json`](../deploy/frontend/README.md#address). `npm run local` prints the code instead of sending it.

## Sessions

A session lasts 30 days from the sign-in (`SESSION_DAYS` in `server/auth.mjs`, the number the privacy notice names). Use does not extend it, and the free week ends in a living session. The browser holds a random 32-byte token in `__Host-justup_session`; the database stores its SHA-256. All account cookies are `HttpOnly; Secure; SameSite=Lax; Path=/` without a Domain. Local HTTP uses the names without `__Host-`. Tokens, codes and addresses never enter URLs, logs or error text.

`session(token)` returns `{account:{id,email},expiresAt,access}`. `access` is the current projection of [free and paid access](account-billing.md). Creating an account starts its [free week](account-billing.md#the-free-week) in the same transaction.

Signing out revokes one session. The reply also sets a fresh guest CSRF seed and visitor hint, so open tabs agree before they reload. Only the request that actually revoked the session publishes cookies. [Visitor search](visitor-search.md) describes guest ownership.

## Delete an account

`POST /account/deletion-code` with `{}` sends a code to the account's address (`202`). `DELETE /account` with exactly `{code}` uses it. A sign-in code cannot delete an account, and a deletion code cannot sign in. Both routes work while processing is closed.

Billing must stop first. While Stripe termination is pending the request answers `billing_termination_pending`, and the account and the code stay valid for a retry. Then one transaction rechecks the session, spends the code, revokes all sessions and outstanding codes for the address, runs every feature's synchronous deletion hook, and removes the acceptance and the account. The deletion is written to the [deletion journal](../server/README.md#private-deletion-and-recovery) in that transaction, before the private rows go. The [record of the used free week](account-billing.md#the-free-week) stays. If the journal or any hook fails, everything rolls back, the code included.

### Delete an account by mail

The notices let a person ask for deletion by mail, for example after losing access to the app. `server/delete-account.mjs` takes the same path as `DELETE /account`: billing ends first, then the same transaction, hooks and journal entry. It needs no session and no code, so the operator has to know who is asking. The [host guide](../deploy/host/README.md#delete-an-account-by-mail) has the commands.

1. Copy the address from the mail and run `--find` with it. It changes nothing and prints `{accountId,createdAt,closing,subscriptions,rows}`. `closing: true` means that a confirmed deletion already waits for the subscription to end: do not ask again, it finishes by itself. `rows` counts the rows of each table that name the account. It prints no address and no content.
2. If `accountId` is null, ask which address the person signed in with, and start again with the answer. The question goes as a new message to the address you gave `--find`, never to another sender. Never say whether an address has an account.
3. Do not trust the sender of the mail; it can be forged. Send the message below to the address you gave `--find`, as a new message and not as a reply. Make a new phrase for it with `openssl rand -hex 4`.
4. Wait for an answer that asks for the deletion in the person's own words and contains the phrase. Count only what is written above the quoted message. An automatic reply is never an answer, also when it quotes the phrase: an absence note, a receipt, or a mail without a sentence of its own.
5. Someone who no longer reads mail at that address cannot be identified this way. Do not delete on their word: whoever asks could be deleting someone else's account. See [the mailbox is lost](#the-mailbox-is-lost).
6. Run `--delete`. Copy the address from the confirmed answer, never type it, and put the `accountId` of step 1 on the next line. The command refuses when they do not belong together.
7. When it is `done`, or `--find` no longer finds an account that was waiting, send the [last answer](#the-account-is-deleted). It does not say that everything is gone, because backups and Stripe still hold data.

Keep the address out of tickets, chats, file names and command arguments.

Send the message in the language of the mail:

> **Deletion of your Justup account**
>
> Somebody asked us to delete the Justup account that uses this address. If that was not you, ignore this message. Nothing will be deleted.
>
> If it was you: we delete the account, its searches and the companies you follow at once and for good. A subscription ends at once too, and the rest of the time you paid for is lost.
>
> To confirm, answer with a sentence in your own words that says that you want this, and add this phrase: PHRASE

> **Löschung deines Justup-Kontos**
>
> Jemand hat uns gebeten, das Justup-Konto mit dieser Adresse zu löschen. Wenn du das nicht warst, ignoriere diese Nachricht. Dann wird nichts gelöscht.
>
> Wenn du es warst: Wir löschen das Konto, seine Suchen und die Unternehmen, denen du folgst, sofort und endgültig. Auch ein Abo endet sofort, und der Rest der bezahlten Zeit geht verloren.
>
> Zum Bestätigen antworte mit einem Satz in deinen eigenen Worten, dass du das möchtest, und füge diese Zeichenfolge hinzu: PHRASE

> **Suppression de votre compte Justup**
>
> Quelqu’un nous a demandé de supprimer le compte Justup lié à cette adresse. Si ce n’était pas vous, ignorez ce message. Rien ne sera supprimé.
>
> Si c’était vous : nous supprimons le compte, ses recherches et les entreprises que vous suivez immédiatement et définitivement. Un abonnement prend fin immédiatement lui aussi, et le reste de la période payée est perdu.
>
> Pour confirmer, répondez par une phrase, avec vos propres mots, qui dit que vous le souhaitez, et ajoutez ce code : PHRASE

> **Eliminazione del tuo account Justup**
>
> Qualcuno ci ha chiesto di eliminare l’account Justup con questo indirizzo. Se non sei stato tu, ignora questo messaggio. Non verrà eliminato nulla.
>
> Se sei stato tu: eliminiamo subito e definitivamente l’account, le sue ricerche e le aziende che segui. Anche un abbonamento termina subito, e il resto del periodo pagato va perso.
>
> Per confermare, rispondi con una frase, con parole tue, che dice che lo vuoi, e aggiungi questo codice: PHRASE

> **Eliminación de tu cuenta de Justup**
>
> Alguien nos ha pedido que eliminemos la cuenta de Justup con esta dirección. Si no has sido tú, ignora este mensaje. No se eliminará nada.
>
> Si has sido tú: eliminamos la cuenta, sus búsquedas y las empresas que sigues de inmediato y para siempre. Una suscripción también termina de inmediato, y el resto del tiempo pagado se pierde.
>
> Para confirmar, responde con una frase, con tus propias palabras, que diga que lo quieres, y añade este código: PHRASE

`--delete` works while the API runs. Its answer is the JSON object at the end, `{accountId,deletion}`. Lines before it are messages of the program and may concern other accounts: do not act on them for this person. `deletion` is one of these:

| Value | Meaning |
| --- | --- |
| `done` | The account and its data are deleted, and the journal repeats that after a restore. |
| `waiting_for_billing` | The account is closed. The queue ends its subscription, and the API then deletes the account by itself, normally within two minutes. Run `--find` again: `accountId` is null when it is done. |
| `no_such_account` | Neither the address nor the ID has an account, for example because it is deleted already. |

Without that object the command failed, and its last line says why:

| Error | Meaning |
| --- | --- |
| `billing_termination_pending` | Nothing was deleted; run it again. |
| `database is locked` | Nothing was deleted; run it again. |
| `billing_termination_unavailable` | Billing is switched off or the queue is not running, and the account stays as it is. Have the subscription cancelled in Stripe, so that nothing more is charged, tell the person that the deletion takes longer, and run `--delete` again once billing works. |

A subscription ends at once and nothing is refunded; a refund is made in Stripe.

Still `waiting_for_billing` after a day: the API writes `account_deletion_overdue` with the account ID to its log. The queue goes on trying at least once an hour. Cancel the customer's subscriptions in Stripe and look at the runner; the deletion finishes when Stripe confirms that nothing is left to charge.

#### The account is deleted

> **Your Justup account is deleted**
>
> We have deleted the account, its searches and the companies you followed. Copies stay in our backups for up to 7 more days and are then deleted too. If you paid for Justup, Stripe, our payment provider, keeps the payment data.

> **Dein Justup-Konto ist gelöscht**
>
> Wir haben das Konto, seine Suchen und die Unternehmen, denen du gefolgt bist, gelöscht. Kopien bleiben noch bis zu 7 Tage in unseren Sicherungen und werden dann ebenfalls gelöscht. Wenn du für Justup bezahlt hast, bewahrt unser Zahlungsanbieter Stripe die Zahlungsdaten auf.

> **Votre compte Justup est supprimé**
>
> Nous avons supprimé le compte, ses recherches et les entreprises que vous suiviez. Des copies restent encore 7 jours au plus dans nos sauvegardes, puis sont supprimées elles aussi. Si vous avez payé Justup, Stripe, notre prestataire de paiement, conserve les données de paiement.

> **Il tuo account Justup è stato eliminato**
>
> Abbiamo eliminato l’account, le sue ricerche e le aziende che seguivi. Alcune copie restano nei nostri backup ancora per un massimo di 7 giorni, poi vengono eliminate anch’esse. Se hai pagato Justup, Stripe, il nostro fornitore di pagamenti, conserva i dati di pagamento.

> **Tu cuenta de Justup está eliminada**
>
> Hemos eliminado la cuenta, sus búsquedas y las empresas que seguías. Quedan copias en nuestras copias de seguridad durante 7 días más como máximo, y después también se eliminan. Si pagaste Justup, Stripe, nuestro proveedor de pagos, conserva los datos de pago.

#### The mailbox is lost

Somebody who cannot read mail at the address of the account cannot have it deleted, but can stop paying for it.

1. Send the message below to the address the person writes from. It is the same whether or not there is an account, and nothing else in the answer may say so.
2. Look for the payment in Stripe with the evidence the person sends. It counts only when Stripe shows the same payment. An address or a name alone is no evidence, because others know them too.
3. Open the subscription of that payment and stop its renewal as [when billing is closed](account-billing.md#when-billing-is-closed), step 2. Do not run `--delete`, change nothing in the database, and refund nothing on this evidence.
4. Answer that the renewal is stopped and on which day the subscription ends. Do not name the address of the account. If the payment is not found, say only that.

> **Your Justup account**
>
> We delete an account only when the answer comes from its own address. Without that mailbox we cannot be sure whose account it is, so we cannot delete it.
>
> If you still pay for Justup, we can stop the renewal. Answer with evidence of a payment, but never send a full card number. If we find the payment, the subscription ends with the period that is already paid. The account stays.

> **Dein Justup-Konto**
>
> Wir löschen ein Konto nur, wenn die Antwort von seiner eigenen Adresse kommt. Ohne dieses Postfach können wir nicht sicher sein, wem das Konto gehört, und es deshalb nicht löschen.
>
> Wenn du noch für Justup bezahlst, können wir die Verlängerung stoppen. Antworte mit einem Nachweis einer Zahlung, aber schicke nie eine vollständige Kartennummer. Wenn wir die Zahlung finden, endet das Abo mit dem bereits bezahlten Zeitraum. Das Konto bleibt bestehen.

> **Votre compte Justup**
>
> Nous ne supprimons un compte que si la réponse vient de sa propre adresse. Sans cette boîte mail, nous ne pouvons pas être sûrs de savoir à qui est le compte, et nous ne pouvons donc pas le supprimer.
>
> Si vous payez encore Justup, nous pouvons arrêter le renouvellement. Répondez avec un justificatif de paiement, mais n’envoyez jamais un numéro de carte complet. Si nous trouvons le paiement, l’abonnement prend fin avec la période déjà payée. Le compte reste en place.

> **Il tuo account Justup**
>
> Eliminiamo un account solo se la risposta arriva dal suo stesso indirizzo. Senza quella casella non possiamo essere sicuri di chi sia l’account, quindi non possiamo eliminarlo.
>
> Se paghi ancora Justup, possiamo fermare il rinnovo. Rispondi con una prova di un pagamento, ma non inviare mai un numero di carta completo. Se troviamo il pagamento, l’abbonamento termina con il periodo già pagato. L’account rimane.

> **Tu cuenta de Justup**
>
> Solo eliminamos una cuenta si la respuesta llega desde su propia dirección. Sin ese buzón no podemos estar seguros de quién es la cuenta, así que no podemos eliminarla.
>
> Si todavía pagas Justup, podemos detener la renovación. Responde con un justificante de un pago, pero no envíes nunca un número de tarjeta completo. Si encontramos el pago, la suscripción termina con el periodo ya pagado. La cuenta se mantiene.

## Cleanup and restore

The API removes expired sessions and challenges at startup and once a minute. While expired sessions cannot be removed, sign-in is closed; an expired challenge that cannot be removed only shows in the [maintenance state](../server/README.md#maintenance), because a code is refused by its date. Accounts have no age limit.

Preparing a restored database [repeats the deletions](../server/README.md#private-deletion-and-recovery) made since the backup, revokes every session and outstanding code, counts at least half of the current day's and month's code mails as used, clears hosted billing URLs and invalidates billing-termination proof. Accounts and acceptance records remain.

## Tests

Run `npm run test:node -- server/sign-in-codes.test.mjs server/auth.test.mjs server/registration-acceptance.test.mjs server/http.test.mjs server/delete-account.test.mjs`. They use real HTTP, SQLite and the mail loop with a captured mailbox ([`server/sign-in-test-helper.mjs`](../server/sign-in-test-helper.mjs)); nothing is sent.
