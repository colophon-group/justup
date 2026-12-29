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

## Cleanup and restore

The API removes expired sessions and challenges at startup and once a minute. While expired sessions cannot be removed, sign-in is closed; an expired challenge that cannot be removed only shows in the [maintenance state](../server/README.md#maintenance), because a code is refused by its date. Accounts have no age limit.

Preparing a restored database [repeats the deletions](../server/README.md#private-deletion-and-recovery) made since the backup, revokes every session and outstanding code, counts at least half of the current day's and month's code mails as used, clears hosted billing URLs and invalidates billing-termination proof. Accounts and acceptance records remain.

## Tests

Run `npm run test:node -- server/sign-in-codes.test.mjs server/auth.test.mjs server/registration-acceptance.test.mjs server/http.test.mjs`. They use real HTTP, SQLite and the mail loop with a captured mailbox ([`server/sign-in-test-helper.mjs`](../server/sign-in-test-helper.mjs)); nothing is sent.
