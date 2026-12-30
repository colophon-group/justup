---
summary: Email-code sign-in, accounts, sessions, code limits and account deletion.
read_when: Changing sign-in, code delivery or limits, sessions or account deletion.
---

# Accounts and sessions

A person signs in with an email address and a one-time code sent to it. The first sign-in with an address creates its account. The same kind of code confirms account deletion. There is no password.

| File | Owns |
| --- | --- |
| [`server/sign-in-codes.mjs`](../server/sign-in-codes.mjs) | Code requests and checks in the API; the code generator and mail loop in the runner. |
| [`server/mail-server.mjs`](../server/mail-server.mjs) | Whether a domain can receive mail. |
| [`server/person-check.mjs`](../server/person-check.mjs) | What the API accepts as the check that a person asks for a code. |
| [`deploy/frontend/person-check.mjs`](../deploy/frontend/person-check.mjs) | The question to Cloudflare, in the frontend Worker. |
| [`server/known-browser.mjs`](../server/known-browser.mjs) | The cookie of a browser that has signed in before. |
| [`server/auth.mjs`](../server/auth.mjs) | Accounts, policy acceptance, sessions, address changes, undo, closing and deletion. |
| [`server/account-notices.mjs`](../server/account-notices.mjs) | Security and lifecycle notice mails queued in `justup_account_mails` and their runner delivery loop. |
| [`server/delete-account.mjs`](../server/delete-account.mjs) | Deletion by an operator, for a person who asks by mail. |
| [`server/http.mjs`](../server/http.mjs) | Routes, cookies, Origin and CSRF checks, request limits. |
| [`server/account-provider-clients.mjs`](../server/account-provider-clients.mjs) | Address normalisation, mail templates and the Resend client. |

## Sign in

| Request | Response |
| --- | --- |
| `POST /auth/code` with exactly `{email,acceptance}`, and `personCheck` where the [check](#check-that-a-person-asks) is needed | `202 {requested:true}` and the `__Host-justup_code` cookie. |
| `POST /auth/session` with exactly `{code}` | `201` for a new account, `200` for an existing one: the `/session` body plus `visitorHandoff`. |

Both are guest requests with the usual exact Origin, CSRF token and bounded JSON.

1. The API stores a challenge: the address, purpose, language, accepted policy scope and the hash of the cookie's token. A new request from the same browser replaces its previous challenge; a refused one leaves it working.
2. The runner's mail loop draws an eight-digit code with `crypto.randomInt`, stores its HMAC and sends the code.
3. The browser sends the code. The address, purpose and language come from the challenge, never from this request. One transaction spends the code, creates the account on first use, records the acceptance of a version it has not accepted before, revokes this browser's previous session, issues a session and [transfers the visitor's work](visitor-search.md). A failing step undoes all of them.

After a `201` the page says that the address had no account and that a new one was created.

A page whose account session ends says why. Past the session's own deadline it asks the reader to sign in again. Before it, the page says only that the reader is no longer signed in on this device: the server answers the same after a sign-out elsewhere and after a deletion of the account.

The reply to `POST /auth/code` is the same for an address with an account, without one or that rejects mail, and it never waits for the mail provider. An address that is not valid answers `email_invalid` (400). No account exists before the code is confirmed.

A code is valid for ten minutes, works once, and works only in the browser that requested it. It allows five wrong attempts; each is stored before the comparison, which is constant-time. A correct code whose later step fails stays usable. `code_invalid` (400) is a wrong code; `code_expired` (410) means there is no usable challenge and a new code is needed.

`acceptance` is `{usageVersion,locale,adultAndCapable:true}`: the person agrees to the Terms and confirms they are at least 18 and legally able to agree. The locale must equal the request's language. A version that is not the current one is refused with `409 terms_acceptance_required`; the dialog then reads the session and shows the current notices at the email step. Every sign-in stores it in `auth_terms_acceptances`, one row per account and version, with the acceptance time and the exact notice identities (URLs, version, fallback, source commit and page hashes). If the version or a text of the notices changes between the two steps, the code answers `code_expired`; a release that keeps them keeps the codes. The first acceptance of a version is never overwritten. `server/terms-acceptance.mjs` owns the table; buying Plus needs a row for a current version and can add it ([billing](account-billing.md)). `POST /auth/code` and `POST /auth/session` are closed until the policies are reviewed ([processing admission](processing-admission.md)).

Addresses are compared after `normalizedEmail`: ASCII syntax check and lower case. Plus and dot variants are different accounts. `auth_accounts.email` is unique.

`/session` reports `authentication:{method:'email_code',loginEnabled,codesEnabled,codesResumeAt,reason,pendingCode}`. `codesEnabled` is false while no code can be sent; a code already received still works. When the codes are used up, requests answer `codes_paused` (503) and `codesResumeAt` is the time when codes are sent again, also given by `Retry-After`. After a used-up monthly provider quota that time is unknown: `codesResumeAt` is null and the header is absent. `pendingCode` is null or `{purpose,email,expiresAt}` for the unused request of this browser, so a reload can return to the code step; `email` is shortened to `r…@example.test`.

## Check that a person asks

Before a sign-in code goes to an address nobody has signed in with on this browser, [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/) checks that a person is asking. Mails to made-up addresses come back, and a few of them a day are enough for the mail provider to stop all mail. The owner of an address, in a [known](#limits) browser or deleting the account, needs the check only when the [codes without one](#limits) are used up.

1. `/session` reports `authentication.personCheck`: null when no keys are set, else `{siteKey,action,required}`. `required` is false when the browser holds a `__Host-justup_known` cookie that is still valid by its date.
2. When the sign-in dialog opens and the check is required, the page loads Turnstile's script from `https://challenges.cloudflare.com`, the only foreign origin the [security headers](../deploy/frontend/worker.mjs) allow for scripts and frames. Each request, "Send a new code" included, runs a new check. Most readers see nothing; some are asked to tick a box, which the dialog's status line announces and the next Tab reaches. A check goes on while the page reads the session again, for example after a change of tabs, and its token is sent once the session is confirmed.
3. The page sends the token as `personCheck`. The [frontend Worker](../deploy/frontend/person-check.mjs) asks Cloudflare about it and waits at most five seconds. It sends Cloudflare the token and the secret key, never the address or the reader's IP address. It reads at most 16 KB of the request, whatever `Content-Length` says, and refuses a longer one with `invalid_json`.
4. The Worker passes the answer to the API in `X-Justup-Person-Check`, beside the ingress secret, and removes such a header from a browser. The API asks nobody: its unit allows no connection. Before anything is stored it accepts only a successful answer about this very token, for its own host name and the action `sign_in_code`, and takes each token once.

| Answer | Meaning |
| --- | --- |
| `person_check_required` (403) | No token, or one that Cloudflare or the action does not confirm. |
| `person_check_unavailable` (503) | The Worker has no keys, Cloudflare gave no usable answer, or the token is for another host name. The page shows the same message when the script or the check fails in the browser. |

Both are the same for every address. The page adds the contact address of the notices, `CONTACT` in [`web/policies/content.ts`](../web/policies/content.ts), because a network can block the check for good. After 60 seconds without an answer a check counts as failed; a reader who has a box to tick may take as long as they like. A request without a token does not count as one of a network's sign-in requests, because the page repeats it with one; it has its own limit of twelve a minute.

The API logs `person_check_unavailable` with its reason at most once an hour for each reason: `not_configured`, `no_answer`, `other_host` or Cloudflare's own code, such as `invalid-input-secret`. `/health` reports `personCheck:{ok,reason}`. A fault shows there from the second in a row and until a check works again, at most an hour. Cloudflare's refusal of a token also ends it, except for `other_host`: anybody can cause a refusal. The [operator mail](../deploy/host/README.md#operator-mail) tells it. Missing keys are a reason at all times, but `ok` is false only while sign-in is open. Without keys, `codesEnabled` is false for unknown browsers.

Every sign-in sets `__Host-justup_known` for 180 days. It holds its end and a hash of that end, the address and the account's `browser_secret`, keyed with the code key. The cookie itself is not stored on the server. It counts only for that address, so one sign-in does not open the way to others: a request for another address is refused with `person_check_required`, and the page then runs the check. Signing out keeps the cookie, deleting the account removes it from the browser that confirms the deletion, also while the deletion waits for Stripe; a sign-in to an account that is being deleted sets none.

A cookie also counts only from the account's `browsers_known_from` on, by the start of the session it came with, in whole seconds. [Signing out other devices](#sessions) raises that time. Otherwise a browser that lost its session could go on using up the address's codes without a check. Preparing a restored database gives every account a new random `browser_secret`, which ends all earlier cookies. Deleting an account removes its secret, so an old cookie does not count for a later account with the same address.

`TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` come from one widget in managed mode with the site's host name. Only the Worker holds them; the [site's deployment](../deploy/frontend/README.md#site) uploads them and says when they may be missing. The local run has no Worker: the page loads the real script with Cloudflare's [test key](https://developers.cloudflare.com/turnstile/troubleshooting/testing/), so signing in there needs a network connection, and a function gives the Worker's answer. In the tests nothing contacts Cloudflare.

## Limits

Code requests count in one of two ways. A **site** is an IPv4 address or an IPv6 /48, a **network** an IPv4 address or an IPv6 /64. A **mailbox** is where the mail for an address arrives. What follows `+` does not matter, nor do dots at Gmail and dots, hyphens and underscores at Proton. The domains of Gmail count as one, as do those of Proton, of iCloud and of Yandex, and `x@name.fastmail.com` counts as `name@fastmail.com`. The mailbox is used for counting only, here and for the [free week](account-billing.md#the-free-week), and never finds an account. Spellings that only a customer's own domain knows count apart.

| Who asks | Limit | An hour | A UTC day |
| --- | --- | --- | --- |
| Anyone who signs in, with a person check | All together, to one mailbox | 10 | 20 |
| | One site, to one mailbox | 5 | 10 |
| | One network an hour and one site a day, all addresses, deletion codes after a check included | 30 | a [share of the day's codes](#configure-mail) |
| A browser [known](#check-that-a-person-asks) for the address, without a check | All together, to one mailbox | 5 | 10 |
| A signed-in reader who deletes the account, with a check or without | All together, to one mailbox | 5 | 5 |
| A signed-in reader who changes the account's address | Same unknown-browser limits for the new mailbox/network/site, plus one account | | 5 per account |
| Both of these, without a check | One site, all mailboxes | | the same [share of the day's codes](#configure-mail) as with a check, counted apart |
| | All together | | [half of the day's codes](#configure-mail) |

A used-up limit answers `429 rate_limit` with the longest wait of all that are used up in `Retry-After`, and the page says when to try again. A refused request counts nowhere. The answer depends only on earlier requests. It is the same with and without an account and says nothing about known browsers.

When the codes without a check are used up, for the mailbox, the site or everybody, a known browser goes on like an unknown one: it needs the check, counts with the unknown browsers, and gets the same answers. So a lost phone that is still known does not keep its owner's laptop from signing in. The wait in a refusal is then that of the limits with a check, although codes without one may come back earlier. What the [mail settings](#configure-mail) keep for known browsers stays open to it.

A reader who deletes the account needs the check, too, when the site or everybody has used up the codes without one. The code then counts towards the site's share and the five of the mailbox, never with the codes that strangers ask for. When the five are used up, no check is asked for, because it would not help.

All accounts in one mailbox share these limits, so more accounts give a person no more codes. Without a check a site gets no more than its share, and all accounts together no more than half of the day. Somebody whose neighbour used up the share only gets the check.

What others ask for with somebody's address therefore holds up neither a browser that has signed in with that address nor the deletion of the account. One limit is accepted: strangers can use up the twenty codes of a mailbox. Until the next day its owner then cannot sign in on a new browser, nor on a known one once those without a check are used up. The owner's neighbours can do the same with the shares of their site, and hold up the deletion with them, too. A quarter of all sign-in codes is kept for known browsers, so strangers who use up the rest close sign-in for new browsers only.

Guesses need no limit of their own. A code allows five entries, so the limits above leave at most 150 sign-in guesses a UTC day at one mailbox, 100 of them with its twenty codes after a check and 50 with the ten of its known browsers. The codes for deleting an account are apart.

Two more limits: 10 new accounts an hour per network, and the total of the [mail settings](#configure-mail). When that is used up, `codesEnabled` is false until the next UTC day or month.

The daily counts are stored in `justup_sign_in_day_usage`, so a restart does not renew them. Each row has the day, a number and a hash of what is counted, such as a site or a mailbox, keyed with the code key and the day; it holds no address. Cleanup deletes it after the UTC day ends. The hourly counts are kept in the API process ([`server/rate-limit.mjs`](../server/rate-limit.mjs)) and reset with it.

## Configure mail

The runner configuration takes `signInMail:{apiKey,codeKey,maxDaily,maxMonthly,alertReserveDaily,alertReserveMonthly}`; all are required. On a host they come from the [host settings](../deploy/host/settings.md).

| Setting | Meaning |
| --- | --- |
| `maxDaily`, `maxMonthly` | The mails a day and a month that the [Resend plan](https://resend.com/docs/knowledge-base/account-quotas-and-limits) allows. Received mails count towards it too. |
| `alertReserveDaily`, `alertReserveMonthly` | How many of the day's mails, and of the month's, are kept for operator alerts. Sign-in and deletion codes stop at each limit minus its reserve. |

Each is a positive whole number, no daily number exceeds its monthly one, and each reserve is smaller than its limit. For a plan without a daily limit, set `maxDaily` to the monthly one. At least two code mails a day must be left. The rest follows from these settings:

- Code mails are the limits without the reserves. One day uses at most a tenth of the month's.
- The last twentieth of the code mails is only for deletion codes, so an account can be deleted when sign-in codes have stopped.
- A quarter of the sign-in codes is only for browsers known for their address. New browsers stop before it.
- Half of the day's code mails can be requested without a person check, by known browsers and for deletion together.
- One network can request a twentieth of a day's sign-in codes, but at least ten, and never more than a quarter. Codes without a person check have a share of the same size of their own.

What this gives for two plan sizes:

| Plan | Reserve, day and month | Code mails a day | Sign-in codes a day | Of these for new browsers | Without a check | One network a day |
| --- | --- | --- | --- | --- | --- | --- |
| 100 a day, 3,000 a month | 15 and 465 | 85 | 81 | 61 | 42 | 10 |
| 50,000 a month, no daily limit | 100 and 1,000 | 4,900 | 4,655 | 3,492 | 2,450 | 232 |

The runner stores the result at its start and the API reads it from there. When the sign-in codes are used up, nobody can request one until the next UTC day or month. If Resend reports a used-up quota, which mail outside this service can cause, all code requests close until the next UTC day and are then tried again; restarting the runner tries at once. `apiKey` is the Resend sending key; the API never holds it. `codeKey` is a random printable ASCII secret of 32 to 512 bytes. The API reads the same value from `JUSTUP_SIGN_IN_CODE_KEY`. The runner stores the key's SHA-256; if the API's key differs, `codesEnabled` stays false.

The runner reports `signInCodes` in its heartbeat while it can send. Its mail loop is separate from the task queue, so a full queue or a paused model does not delay codes. It checks for queued codes every 500 ms and sends them on four workers, starting at most five requests a second; [Resend accepts ten a second per team](https://resend.com/docs/api-reference/rate-limit). A failed send is tried three times with the same code and Resend idempotency key. A throttled one waits as long as Resend asks and is tried again until the code expires. A runner that stops while sending draws a new code for the request when it starts. When a mail cannot be sent, the challenge is marked failed and the browser is not told.

Before it sends, the runner looks up the domain of the address ([`server/mail-server.mjs`](../server/mail-server.mjs)). A domain without a mail server gets no mail, because returned mail can make the provider stop the account. That is a domain without MX and address records, or one whose MX record says that it takes no mail. The request was answered like any other by then, and the mail does not count towards the day and month. The look-up takes at most a second and does not hold up other mails: up to 24 codes are taken from the queue at a time, more than are sent in a second. If DNS gives no answer by then, the mail is sent. The API cannot do this: its service reaches neither DNS nor the internet.

The runner logs JSON events without addresses: `sign_in_mail_limit_near` when 80% of the sign-in codes for new browsers are used, `sign_in_mail_limit_reached` when all of them are, `sign_in_mail_unused` when at least ten sign-in codes of a day, and a third of the code mails or more, ended without being used, `sign_in_mail_quota_exhausted` when Resend refuses for its quota, `sign_in_mail_server_unknown` when DNS gave no answer, and `sign_in_mail_failed` for a mail that was given up, with the reason `no_mail_server` when the domain has none. The limit events follow the state, so a lowered limit or a restart reports it again.

The [mail about the opening of Plus](account-billing.md#the-mail-about-the-opening) uses the same client, pace and count, up to 70% of the code mails.

Mail is plain text from Justup in the request's language, with one fixed template per purpose. Its sender is `mailSender` in [`site.json`](../deploy/frontend/README.md#address). `npm run local` prints the code instead of sending it.

## Sessions

A session lasts 30 days from the sign-in (`SESSION_DAYS` in `server/auth.mjs`, the number the privacy notice names). Use does not extend it, and the free week ends in a living session. The browser holds a random 32-byte token in `__Host-justup_session`; the database stores its SHA-256. All account cookies are `HttpOnly; Secure; SameSite=Lax; Path=/` without a Domain. Local HTTP uses the names without `__Host-`. Tokens, codes and addresses never enter URLs, logs or error text.

`session(token)` returns `{account:{id,email},expiresAt,access}`. `access` is the current projection of [free and paid access](account-billing.md). Creating an account starts its [free week](account-billing.md#the-free-week) in the same transaction.

Signing out revokes one session. The reply also sets a fresh guest CSRF seed and visitor hint, so open tabs agree before they reload. Only the request that actually revoked the session publishes cookies. [Visitor search](visitor-search.md) describes guest ownership.

`POST /session/logout-others`, "Sign out other devices" in Settings, ends in one transaction the account's sessions that began before the caller's and the codes requested for the address before it, so a code already read elsewhere opens nothing. The caller's session stays, for all tabs of that browser. A session ends only what began before it: a later sign-in proved the address again, and an older session, which may be the stolen one, can end neither it nor the code it needs. A new sign-in is always the latest session, also in the same millisecond or after the server's clock was set back. For codes the clock alone counts: until it has caught up after such a step, an older session can still end a newly requested code. The reply is `{othersLoggedOut}`: false when another session is left, and Settings then asks the reader to log out and sign in again here first.

It also makes the [known browsers](#check-that-a-person-asks) unknown that signed in before the caller's session began, whether or not they are signed out by now. Such a browser needs the check again and can no longer use up the codes that known ones get [without it](#limits). A browser that signed in later stays known, so an older session cannot shut out the owner, not even while the owner is signed out everywhere. In whole seconds: a browser that signed in within the same second stays known too.

It needs no fresh code, because it only takes rights away, and it works while processing is closed. Whoever can still read the mailbox can request a new code. No list of browsers or devices is stored; the account only has the `browser_secret` and the `browsers_known_from` that its known browsers depend on. A copied cookie is the same session as this browser's: "Sign out other devices" does not end it, logging out here does, and Settings says so. A copied known-browser cookie gives no access, but its browser stays known until the reader signs in again and then presses "Sign out other devices".

An ended session is refused from its next request on. A request whose body was still arriving when its session ended answers `401` and changes nothing; a task accepted before goes on, because it belongs to the account. An open page finds out when it next asks for something of the account or comes back into view. A Stripe page that is already open is outside these sessions.

## Change address

A signed-in reader can move their account to a new email address by proving control of the new address with an 8-digit code (`purpose: 'change_address'`, 10-minute TTL, 5 attempts, bound to browser and account):

| Request | Response |
| --- | --- |
| `POST /account/address-code` with `{email,personCheck?}` | `202 {requested:true}` and the `__Host-justup_code` cookie. Refuses the account's current address immediately with `409 address_unchanged`, a pending deletion (`closing_revision > 0`) with `409 billing_termination_pending`, or an open 14-day undo window with `409 address_change_pending`. Never reveals whether the target address already has an account or is reserved. |
| `POST /account/address` with `{code}` | `200` with the updated `/session` body plus `hasStripeCustomer`. Refuses a taken or reserved address after the code is verified with `409 address_in_use`. |
| `POST /auth/address-undo` with `{code}` | `200` with the restored `/session` body plus `visitorHandoff`, `undone:true` and `wasClosed`. |

- **Person check and limits.** Being signed in does not exempt `POST /account/address-code` from the person check: Turnstile runs unless this browser is already known for the new address. The code draws from the new-browser mail pool, counts against the unknown-browser network/site/mailbox limits (10/hr and 20/day per mailbox), and is capped at 5 requests per UTC day per account.
- **Atomic change.** In one `BEGIN IMMEDIATE` transaction, confirming the code verifies the session, checks no deletion or undo is active, checks the new address is free across both `auth_accounts.email` and `auth_address_changes.old_email` via one shared helper (`addressInUse`), writes `auth_address_changes` (`undo_until = changed_at + 14 days`, `closed_at = NULL`), updates `auth_accounts.email`, revokes all other sessions (keeping the current browser session and its original deadline), clears open codes for the account and both addresses, copies any free-week mark (later date of old and new, leaving the old mark intact), and queues an `address_changed` notice to the old address without naming the new address. This browser gets a known-browser cookie for the new address. `GET /session` exposes `addressChange:{changedAt,undoUntil}` without `oldEmail` for 14 days.
- **14-day undo.** While `now < undo_until`, a browser already known for the old address stays recognised. Signing in with the reserved old address at `POST /auth/session` returns `409 address_changed` (with `changedAt`, `undoUntil`, `closedAt`) and leaves the sign-in code usable without creating a session. Calling `POST /auth/address-undo` with `{code}` consumes the code, restores `old_email`, deletes the `auth_address_changes` row, ends all sessions, advances `browsers_known_from`, signs this browser in with a known-browser cookie for the old address, records `address_change` in the deletion journal (plus `{kept}` for any prior `address_closing` if the account was closed), and queues an `address_change_undone` notice to the removed address without naming the old address. An undo never clears `cancel_requested`.
- **Notice delivery.** `server/account-notices.mjs` delivers queued `justup_account_mails` notices (`address_changed`, `address_change_undone`, `account_closed_old`, `account_closed_present`) from the deletion-code reserve, retries with the same `mail_id` and identical copy, deletes each notice row once Resend accepts it, and logs `account_notice_overdue` (without any address) when a notice waits longer than an hour.

## Delete an account

`POST /account/deletion-code` with `{personCheck?,target?}` sends a deletion code (`202 {requested:true,target}`). Outside the 14-day address-change window, `target` is `'current'` and the code goes to the account's address. During the 14-day window, `target` defaults to `'previous'` (sending the code to the reserved old address without revealing it in `pendingCode`), or accepts `'current'` when the reader no longer has access to the old mailbox. When the site or everybody has used up the [codes without a check](#limits), it answers `person_check_required` and the page repeats it with `personCheck`. `DELETE /account` with exactly `{code}` inspects which address the code went to:

- Outside the 14 days, or with a code sent to the previous address, it runs immediate deletion: billing must stop first (`billing_termination_pending` while waiting for Stripe, keeping account and code valid), then one transaction rechecks the session, spends the code, revokes all sessions and outstanding codes for both addresses, runs every feature's synchronous deletion hook, records `account` in the [deletion journal](../server/README.md#private-deletion-and-recovery), and deletes the account (`{deleted:true}`). The [record of the used free week](account-billing.md#the-free-week) stays.
- During the 14 days with a code sent to the present address, it **closes** the account atomically (`200 {deleted:false,closed:true,closedAt,deleteAt}`): sets `auth_address_changes.closed_at`, records `address_closing` in the deletion journal, ends all sessions and open codes, cancels waiting and running non-billing tasks, records `cancel_requested = 1` on `justup_billing_accounts` (expiring open Checkouts, stopping renewals even if a late payment completes, and cancelling pending `resume_renewal` tasks without setting `closing_revision`), and queues closing notices to both addresses. Opening-day mail skips closed accounts. While closed, signing in with the present address returns `409 account_closed` (with `closedAt` and `deleteAt`) and cannot reopen the account; the old address still receives `409 address_changed` with `closedAt` and can undo until `undo_until`.
- Once `now >= undo_until`, undo ends and `auth.cleanup()` removes expired unclosed `auth_address_changes` rows or starts ordinary deletion for expired closed accounts (immediate deletion without billing, or `closing_revision = 1` + Stripe termination proof when billing rows exist, leaving the account closed until Stripe confirms).

A sign-in code cannot delete an account, a deletion code cannot sign in or change an address, and an address-change code cannot sign in, undo or delete. `POST /account/deletion-code` and `DELETE /account` work while processing is closed.

### Delete an account by mail

The notices let a person ask for deletion by mail, for example after losing access to the app. `server/delete-account.mjs` takes the same path as `DELETE /account`: billing ends first, then the same transaction, hooks and journal entry. It needs no session and no code, so the operator has to know who is asking. The [host guide](../deploy/host/README.md#delete-an-account-by-mail) has the commands.

1. Copy the address from the mail and run `--find` with it. It searches both `auth_accounts.email` and active `auth_address_changes.old_email`, changes nothing and prints `{accountId,createdAt,matched,closing,closed,addressChange,subscriptions,rows}`. `matched` is `'current'` or `'previous'`; `closing: true` means that a confirmed deletion already waits for the subscription to end; `closed: true` and `addressChange:{changedAt,undoUntil,closedAt,requiresPreviousMailbox}` show whether an address change is within its 14-day window or closed. `rows` counts the rows of each table that name the account. It prints no address and no content.
2. Within 14 days of an address change (`addressChange.requiresPreviousMailbox: true`), the confirmation must come from the previous mailbox: `--delete` refuses the current address until the 14 days have passed.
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

Run `npm run test:node -- server/sign-in-codes.test.mjs server/person-check.test.mjs deploy/frontend/worker.test.mjs server/auth.test.mjs server/change-address.test.mjs server/registration-acceptance.test.mjs server/http.test.mjs server/delete-account.test.mjs`. They use real HTTP, SQLite and the mail loop with a captured mailbox ([`server/sign-in-test-helper.mjs`](../server/sign-in-test-helper.mjs)); nothing is sent.
