---
summary: The free week, Stripe checkout, paid-access reconciliation and provider termination before account deletion.
read_when: Changing the free week, account billing or billing data handling.
---

# Account billing

The API and shared queue support **Stripe Checkout** in `test` or `live` mode (`JUSTUP_STRIPE_MODE`). Billing defaults to `off`. No tax arrangement or Managed Payments profile is enabled.

## Connect the account interface

All user routes require an authenticated session. Mutations retain the normal
exact Origin, CSRF and locale-policy checks. They accept no provider IDs, customer
email, return URL, account override or arbitrary Stripe fields.

| Route | Body and result |
| --- | --- |
| `GET /api/v1/account/billing` | `{billing:{available,mode,offers,closing,cancelling,canCheckout,canManage,operation,termination}}`. `mode` is `test`, `live` or null. Offers contain `{plan,currency,amount,interval}` from the current catalogue (`server/plus-catalogue.mjs`), in currency minor units. `operation` recovers the latest checkout/portal operation; `termination` reports deletion progress. `cancelling` is true while an accepted cancellation has not reached Stripe. |
| `POST /api/v1/account/billing/checkout` | `{plan:"weekly"|"monthly",requestKey}` and optionally `acceptance`, the [declaration known from sign-in](auth.md); returns `202 {operation}`, or 409 `plus_not_on_sale` while [Plus is not on sale](#open-and-close-the-sale). The queue looks up the current active price for the configured mode by its lookup key from `server/plus-catalogue.mjs` and checks it with `sellable` before creating one hosted subscription checkout. |
| `POST /api/v1/account/billing/manage` | Exactly `{requestKey}`; returns `202 {operation}` for the approved isolated hosted portal. The portal configuration must match `portalDiffers` in `server/plus-catalogue.mjs` (forbidding subscription changes and cancellation, which happen in Justup's own dialogs). |
| `POST /api/v1/account/billing/cancel-renewal` | Exactly `{requestKey}`; returns `202 {operation}`. Stops the renewal; see [Cancel and resume](#cancel-and-resume). |
| `POST /api/v1/account/billing/resume-renewal` | Exactly `{requestKey}`; returns `202 {operation}`. Takes a cancellation back while the subscription runs. |
| `POST /api/v1/account/billing/reconcile` | Exactly `{requestKey}`; returns `202 {operation}`. Use after returning from hosted payment/management or when payment status needs a fresh check. For an account without a Stripe customer the operation is `ready` at once. Then reread `/session`. A redirect alone grants no access. |
| `GET /api/v1/account/billing/operations/:id` | Only the current owner's operation. Unknown/other-owner IDs return 404. |

The [membership page](product.md#accounts-and-access) starts a checkout (without Plus) or the portal (with
Plus, or when a renewal payment failed), reads the operation every `retryAfterMs` until it is ready and then
follows its URL. It stops reading after 60 seconds, when the operation fails, or when it is pending with
`retryAfterMs: null` or `error.retryable: false`. It keeps one request key per plan and one for the portal, and
replaces a key once its operation has come back `failed` or the page has followed its URL; when the first answer
to a press is already `failed`, the page asks once more with a new key. A retry after a timeout therefore gets
the same operation, and a press after returning from Stripe has the queue look at the session first. Errors appear in the interface
language: the billing problem messages (`server/http.mjs`) are in the interface catalogue, and any other text
becomes "The service is unavailable. Please try again." ("The service could not complete this request." when
the operation is not retryable). The page offers neither action while `capabilities.billing` is false, nor
checkout to `limited`, `pending` and `past_due` accounts.

Stripe returns the reader to `/?billing=return#membership` (`/de/…`, `/fr/…`, `/it/…`, `/es/…` in those
languages), after a payment, after cancelling and from the portal. The page then calls `reconcile`, waits for
the operation, removes the marker and rereads the session. The public Worker lets exactly this query through on the
jobs page and leaves it out of the canonical URL. The marker only asks for a check. The page does the
same when a checkout fails with `billing_reconcile_required`: the reader has already paid.

An account has at most one payable checkout session, and the queue reads it at Stripe before it does anything
else. The same plan again takes the open session over while it has more than five minutes left. Any other new
checkout replaces it: the queue expires the open session before it creates the next. If the reader has already
paid, the operation fails with `billing_reconcile_required`. From the moment the queue asks for the expiry, the
old URL is not given out again.

A checkout needs the current Terms. When the account has accepted no current version and the request brings no
`acceptance` of one, the answer is `409 terms_acceptance_required` and nothing is stored. The membership page then
shows the declaration and sends it with the same request key. The acceptance is stored in the transaction that
creates the operation.

An operation is `{id,kind,status,url,expiresAt,retryAfterMs,error}`. Kinds are
`checkout`, `portal`, `reconcile`, `cancel_renewal`, `resume_renewal` and `terminate`; status is `pending`, `ready` or
`failed`. Only a ready checkout/portal can disclose its approved HTTPS hosted URL.
The URL is credential-like private state, never a generic task result or log
field. Exact creation retries reuse the same operation. Use a new request key for
a deliberate fresh reconciliation. A failed or pending operation never proves a
payment, completed cancellation or account deletion. A hosted URL deadline alone
does not resolve a checkout: its outcome is recorded by a reconciliation or by the queue when it replaces the
session, never assumed. The current checkout reference remains private ownership evidence
through ordinary cleanup and restart. Recovery can resolve a conclusively
unstarted checkout without a mutation. A request Stripe rejects creates nothing. When the response to a
session creation is lost, nobody has the session's URL, so it cannot have been paid; the next checkout expires
the customer's open sessions first. When a customer creation fails or its response is lost, the next checkout
creates a customer with a new key. An operation whose task ended without recording an outcome (the runner stopped) comes
back `failed`, and the next request can start.

`/session.capabilities.billing` and `access.billingEnabled` require enabled API
configuration, current locale policy and a fresh exact-build queue heartbeat.
Unavailable model capabilities do not disable a correctly configured billing
queue. Authoritative access remains the existing entitlement ledger.

## Cancel and resume

`server/stripe-renewal.mjs` changes the renewal at Stripe inside an ordinary check of the subscription, so the operation
becomes `ready` only once the access is recorded; the page then rereads `/session`. `access.plan` is the plan of the
running subscription. While the payment for the next period is being taken, `access.billedUntil` is the
end of that period (null until a check has seen it), and the page's dialog says before the reader cancels that this
payment is still taken. `access.renewalStopped` says that no renewal follows the running or billed period; while a
cancelled period is still being billed, `access.kind` stays `paid`. A plan cannot be changed: neither this API nor the portal offers it.

| Request | State at Stripe | Result |
| --- | --- | --- |
| Cancel | Active | `cancel_at_period_end`: access to the end of the paid period |
| Cancel | Active, with the next period already being billed | The same. That payment is still taken and access runs to the end of the period it pays for; until it settles, access goes on for at most 3 hours |
| Cancel | The payment failed | The subscription ends at once, because no paid period is left |
| Resume | Cancelled and still running | The renewal is back, also when the end was set as a date |
| Resume | Ended, also because a payment failed after the cancellation | Refused: `billing_subscription_ended` |
| Resume | A charge was refunded or disputed so that the renewal has to stop | Refused: `billing_renewal_refused` |

A request for a state the subscription already has changes nothing and succeeds. Once the account has no open
subscription, both requests answer `billing_subscription_ended` and store nothing. While one change is under way, the same
request from any device gets its operation, and a resume during a cancellation is answered `billing_pending`. A
cancellation is accepted during a resume and runs after it; a resume that has not been sent to Stripe by then is not
sent and fails with `billing_renewal_replaced`. When Stripe's answer to a change is lost, the queue reads the
subscription to see whether it arrived.

An accepted cancellation holds until Stripe has it. If the operation fails, `access.cancelling` is true, and every later check
of the account tries again, also after the billing configuration has changed, on the schedule for [failed checks](#when-the-state-is-checked), until the renewal has stopped, the
subscription has ended, the reader resumes, or the reader starts a new purchase. That includes a subscription whose first check has not succeeded yet. It names its
subscription and is dropped when another one is linked. The page then says that the cancellation is not confirmed yet and offers to keep the subscription. A
resume that fails is not repeated, because it leads to a charge. Signing out does not stop a change that was accepted; account deletion does. An account can start 10 changes
in an hour. A cancellation is never refused by that limit, nor by a full queue: above the limit, another press gets the last
cancellation and has the account checked at once.

### When billing is closed

Without current policy approval for the reader's language, or without a fresh signal from the queue, nothing that can lead to a
charge is accepted. A cancellation is accepted and stored as long as billing is configured (`capabilities.cancelRenewal`), and the
page goes on offering it. No checks run meanwhile, so cancellations Stripe does not have yet wait, while Stripe goes on charging. The
operator then cancels by hand:

1. Find who is waiting. `SELECT account_id,subscription_id,customer_id FROM justup_billing_accounts WHERE cancel_requested=1`
   lists cancellations that have not reached Stripe. For a reader who writes instead, look up the account's `id` by `email` in `auth_accounts`,
   after making sure that the message comes from the account's owner.
2. Open that `subscription_id` in the Stripe Dashboard and choose **Cancel subscription**, at the end of the current period. If
   its last payment failed, cancel it immediately.
3. Change nothing in the database. The next check records what Stripe says once billing is open again, and clears
   the request.

## Deliver only role-specific configuration

The API keeps its loopback-only network boundary. It holds a webhook verification
secret, not an outbound provider key. Its protected environment accepts:

- `JUSTUP_STRIPE_MODE` (`off`, `test` or `live`; absent means `off`, any other value stops startup)
- `JUSTUP_STRIPE_ACCOUNT_ID`
- `JUSTUP_STRIPE_PORTAL_CONFIGURATION_ID`
- `JUSTUP_STRIPE_WEBHOOK_SECRET`

The queue's optional `stripeBilling` is absent, `{mode:'off'}`, or exactly
`{mode,accountId,portalConfigurationId,origin,apiKey}` where `mode` is `'test'` or
`'live'`. The mode, account, origin, portal configuration and current catalogue
prices (`server/plus-catalogue.mjs`) must match the API's configuration; the
payload binds their canonical hash. Test mode accepts `rk_test_` or `sk_test_`;
live mode accepts only a restricted key (`rk_live_`) and refuses `sk_live_`.
Missing key or portal configuration leaves billing unavailable; source code never
provisions them.

A database that holds Stripe customers belongs to one mode and one Stripe account
(`justup_billing_scope`). At startup, API and queue verify and bind that scope in
one write transaction: switching modes or accounts while a customer is stored is
refused with `billing_mode_changed`, and starting with `mode: 'off'` is refused
while any billing account has unproven termination (set `JUSTUP_PLUS_ON_SALE=false`
to stop new sales instead).

Stripe gives each webhook endpoint its own secret, and the API knows one. When the public address
changes, change the URL of the existing endpoint in Stripe and keep its secret; events of a second
endpoint would be refused.

All provider requests use the fixed Stripe API origin, pinned API version,
five-second request bounds, a 32 KiB response ceiling and rejected redirects.
The client checks the exact Stripe account and `livemode` before resource access. Mutations
use private idempotency keys, one per attempt of an operation and step, because Stripe repeats
a stored failure for the same key. Hosted checkout expires
30–31 minutes after the queue asks Stripe for it, however long the request waited (up to 31 minutes); a repeated attempt sends the
same end and gets the same session. It uses the membership page for both return paths and
explicitly disables Managed Payments.

## Receive and reconcile provider events

Only `POST /api/v1/billing/stripe/webhook` bypasses browser Origin/CSRF. It accepts
one `Stripe-Signature` header and at most 256 KiB of raw JSON bytes, verifies the
exact bytes, five-minute signature recency and the configured mode (`livemode`) before using the event.
Its snapshot API version must match the pinned client. Browser Origin is rejected.
The edge must preserve this header and the raw body only for that exact route.
Other mutations retain their normal checks.

A signed event only says that something changed. If it names a known customer, or a
charge that paid for a known subscription, the API makes that account's next check
due at once and answers 200. It never establishes ownership or access from
metadata, event creation time or a success redirect. Events about anyone else are
answered 200. When such an event can mean that someone is charged without an account,
the API writes `stripe_customer_unknown` with the Stripe customer ID to stderr, for the
same customer again only after 30 days. Repeated, late and unordered events therefore cost at
most one more check, and none of them changes access by itself.

Without a well-formed signature header of the last five minutes, a request is refused with
400 before its body is read. It counts for its IPv4 address or IPv6 /48: after 30 a minute
the answer is 429. A request with such a header is never counted and never refused for its
address, because Stripe sends the events of every account from the same addresses, and only
the body shows whose secret signed it. The API reads at most 16 bodies at once, each for at
most 5 seconds. When all places are taken, the address that holds the most of them, the new
request counted, has the body it began first ended with 503. Slow senders at about 16
addresses at once can therefore still delay an event, and about 8 are enough when several
events arrive at once. Stripe sends an event again after any such answer. Without configured
billing the address does not exist: 404, before anything is read.

### When the state is checked

Each account has one next check time (`next_check_at`) and one reusable operation for
it. The runner looks for the account that is due longest before it claims a task, and
runs one such check at a time. A check is due:

| Reason | When |
| --- | --- |
| A webhook | At once |
| An open checkout | Every 10 minutes until it is paid or expired |
| Any subscription that has not ended | At least once a day |
| The end of a paid period | A minute after it, then every 15 minutes until the renewal settles, for a day |
| A failed renewal | Daily, ten minutes after the reader opens its payment page, and when it is given up |
| A failed or interrupted check | After a minute, then after twice as long each time, up to an hour |

A reader can also start a check. If one is waiting for the account, the reader gets
that one. An account can start 10 checks in an hour and 32 checkout or portal pages in a day; above
that the API answers `rate_limit` with the time to wait. The limits count one account
alone. Webhooks, scheduled checks and account deletion are outside them, and the tasks an
account has waiting do not hold up its scheduled check or its deletion. An account that
finds no place in the shared queue is tried again after a minute, after the others.

When an account's checks or its termination fail three times in a row, the API or the
runner writes `billing_check_unresolved` with the account ID and the reason to stderr. For
the same reason that line comes again after a day while the failures go on; a success in between
does not bring it forward. Another reason is written at once, and a restart writes the line once more. While Stripe cannot be reached every
account fails, so with the reason `billing_unavailable` each program names one account an hour.

### What a check decides

The queue uses the existing entitlement reservation/version transaction. It
checks the current subscription, a recurring price recognised by
`server/plus-catalogue.mjs` (by currency, amount and interval, also when
archived or without a lookup key), actual invoice service line, successful
invoice payment, PaymentIntent and current Charge. Invoice aggregate dates do
not establish service duration. Unavailable or contradictory evidence changes
nothing. Current owner, lease, session where applicable, policy and billing closure are
checked again at commit.

| State at Stripe | Access |
| --- | --- |
| The renewal is being billed | Full access until 3 hours after the paid period, unless the first attempt fails sooner |
| A renewal attempt failed | `past_due` without full access. "Manage plan" opens the invoice's own Stripe page, which takes another card, and the reader cannot buy a second subscription |
| A failed renewal stays unpaid for 3 days (weekly) or 14 days (monthly) after the paid period, or its renewal is cancelled | None; the queue cancels the subscription |
| The first payment is still open | None; `past_due`, as for a failed renewal. During a free period, which gives access itself, `paymentDue:true` |
| Renewal cancelled (`cancel_at_period_end`, or `cancel_at` within the current period) | To the end of the paid period. A renewal already being billed keeps the first rule |
| The charge of the newest paid period was refunded in full | Ends at once; the queue also cancels the subscription |
| A partial refund, or a refund of an earlier period | Unchanged |
| A dispute on any charge of the subscription | To the end of the paid period; the queue also stops the renewal. If that period is over, the queue cancels the subscription at once |

A check that is waiting, running or failing leaves the last settled access in place,
within the same limits. The access, the finished check and the next check time are written
together. A new subscription gives access only once its payment is confirmed.

Prices are charged in their own currency: the checkout switches conversion off, and the Stripe account must too
([catalogue](../deploy/stripe/README.md)). When Stripe lets a reader pay in another currency anyway, the invoice, the
payment and the charge still carry the amounts of our price, and `presentment_details` names what the reader saw. The
check uses the first and never the second, so the reader has access. The runner writes `payment_in_local_currency` with
the account and subscription ID, once per subscription until it restarts, because Stripe keeps that currency for its renewals.

When a subscription has ended, the check voids each of its open invoices, so that their pages take
no late payment, and switches off the collection of a draft. Account deletion does the same.

Each charge that paid for a subscription is read again weekly for four months, in case the
event about a dispute was lost. A dispute on a charge that is not recorded yet is kept for 30
days and applied when a check records the charge.

Only cards are accepted. Checkout asks for them, and it has no field that passes this on to the subscription. So the check sets
`payment_settings.payment_method_types` to `card` on a subscription that goes on and names anything else, after the access is
stored. A failure is tried again after 15 minutes and never costs access; after three in a row the runner writes
`cards_only_failed` with the account and subscription ID, once. Stripe then refuses another
method as the default of the subscription and names only cards on its invoices. It still charges the customer's default method, also a bank
account, when the subscription has none of its own. The portal follows the payment methods of the Stripe account, so only cards may be on there.
A payment by another method, whose charge can begin with `py_`, is checked like any other and gives access.

A dispute event without a charge ID of a known form is answered with 200, because Stripe could only send the same again.
Nothing is stored, and the API writes `dispute_without_charge` with the event type.

A private current-checkout reference anchors replacement subscriptions; a late
event for a canceled subscription cannot reclaim ownership from its replacement.
The previous subscription remains bound until current provider evidence proves
the replacement; while the new session is unpaid, a check settles the
previous subscription. An ended or replaced subscription keeps the time it was
paid through. One that never settled a payment has none, and counts neither as
ended paid access nor against the free period.

## Open and close the sale

`JUSTUP_PLUS_ON_SALE` says whether Plus can be bought. `JUSTUP_PLUS_OPENED_AT` is the instant at which it first goes on
sale, in UTC. Both belong to the API and are absent until then.

| Billing | On sale | Opening date | Result |
| --- | --- | --- | --- |
| off or on | no | none, or planned | Not opened. Free access has no end, also when a planned date passes. |
| on | yes | at most a day ahead, or opened | On sale. |
| on | no | opened | Closed. Nobody can start to buy; subscribers keep access, portal, checks and cancellation. |
| off | no | opened | Closed, only while no billing account is stored. |

The API refuses to start when Plus is on sale without billing or without such a date, and when billing accounts are stored
but billing is off: to stop selling, keep billing on and set the switch to `false`. Billing is therefore switched on one
deployment before the sale, so that the release before the opening can serve subscribers too.

The database keeps the opening date in `justup_plus_opening`, and `plus-sales.mjs` owns it. Only the API writes it, in one
transaction at startup; API and runner read it whenever they decide access. `selling` in the same row is the switch as the API last
started with it, for the runner's [mail about the opening](#the-mail-about-the-opening).

- Plus has opened when the date has passed with Plus on sale, or when somebody has begun to buy. From then on the date stays.
- Before that, a coming date in the setting replaces the stored one, and removing the setting removes it.
- A date that is already past never replaces a stored one, and is refused while none is stored.
- When a planned date passes with Plus not on sale, the API reports `plus_opening_missed` at every start. The sale then needs a later
  date: the API refuses to begin it with the passed one, which would end everybody's access at once.
- A backup can be older than the opening or its last change. Its [preparation](schema.md#prepare-a-restored-database) asks when Plus opened.

When the stored date overrides the setting, the API starts and reports `plus_opening_differs` with both dates. Reports go to stderr. An older
release can therefore be deployed again: without the setting, or with the date from before it was moved, it follows the stored one.
Correct the setting afterwards.

`createAccessReader` in `entitlements.mjs` holds the rule, for the API, the runner and the billing ledger. Paid access comes
first, then free access, then a payment that is due. Until Plus goes on sale the free access of an account has no end
(`until: null`). Then it ends at the later of the account's own free week and seven days after the opening date. The switch is
not part of the rule, so closing the sale gives nobody access back.

`GET /session` carries `plusOnSale`. While it is false, a checkout is refused with 409 `plus_not_on_sale` before anything is
written, and `canCheckout` is false. A checkout started before is finished.

## The mail about the opening

Everybody who had an account before Plus opened gets one mail that says when their full access ends. `opening-mail.mjs` owns
it: who gets it, the text in five languages and the pace. The runner sends it through the [code mailer](auth.md#configure-mail), which holds the Resend client
and counts all mails.

- It goes to an account created before the opening date whose access is free and has an end. That is read again before every
  request, so an account that is being deleted, has a subscription, owes a payment or has one being checked gets none.
- It is sent from the opening date until seven days later, only while Plus is on sale. Closing the sale stops it within seconds, and
  opening it again continues. The end of access does not depend on the mail.
- One mail starts at most every five seconds, never while a code waits, and only while less than 70% of the code mails of the day and
  the month are used. When that share or Resend's quota is used up, it goes on the next UTC day.
- The row in `justup_account_mails` is written before the request, and `sent_at` marks the mail as settled. Its ID comes from the account,
  and Resend answers a repeated ID for 24 hours without a second mail. So a mail without an answer is repeated with the same ID and text
  every ten minutes for 23 hours. After that it counts as settled, because another try could be a second mail. While 20 mails are
  without an answer, no further account is begun.
- A mail that Resend refuses counts neither as a try nor as a sent mail. Its account comes last, ten minutes later at the earliest. After three
  refusals in a row all mails wait for ten minutes.
- The row is deleted with the account. An account created again is younger than the opening and gets no mail.

The runner logs these events, without addresses:

| Event | Meaning |
| --- | --- |
| `opening_mail` | Every hour: `state` (`sending` or `sale_closed`), and how many accounts are `settled`, `open` and, among the open ones, `unanswered` or `refused`. The last one has `open: 0`. |
| `opening_mail_held` | At the start and once a day: the mail waits after a restore. |
| `opening_mail_refused` | Resend refused three mails in a row. At most once a day. |
| `opening_mail_late` | Once a day while `open` is more than the `room` that the mail limits leave until the end, and in the last two of the seven days while anybody is open. |
| `opening_mail_incomplete` | The seven days are over, and `open` readers did not get the mail, those refused included. |
| `opening_mail_unconfirmed` | Resend confirmed no try for this `accountId` within 23 hours. The reader may not have the mail. |

A backup does not know who was sent the mail after it was taken. A database prepared within the seven days therefore holds the
mail until the operator [says who has it](../server/README.md#continue-the-mail-about-the-opening). After a restore in the week after that,
`opening_mail_incomplete` can count readers who have the mail.

## The free week

The first sign-in with an address creates the account and its free week in one transaction. The week gives full
access for seven days, or longer around the [opening of the sale](#open-and-close-the-sale). Nothing else starts one, and paid access neither stops nor extends it.

An address gets one week. When a week starts, `free-week.mjs` writes an HMAC-SHA-256 of the address and the date the
week ends (the next 00:00 UTC) to `access_free_week_uses`, without a link to the account. Deleting the account leaves that row. An account created
again has access until that date, but never longer than a week, or none. A row counts until 365 days after that date
(`FREE_WEEK_RECORD_DAYS`, the number the privacy notice names) and is then removed by maintenance. For this check
all spellings of one [mailbox](auth.md#limits) count as one address, for example with `+anything` or with dots at Gmail; accounts stay separate.

`JUSTUP_FREE_WEEK_KEY` is the HMAC key. It must differ from the sign-in code key. Without it the server can read,
delete and prepare a restored database, but a first sign-in answers `dependency_unavailable`. To change it, set the old
key as `JUSTUP_FREE_WEEK_PREVIOUS_KEY`, set the new one and restart: new rows use the new key and old ones are still
found. Remove the previous key once no row carries its `key_id`, at the latest after 372 days. When rows that count
belong to a key the API does not have, it writes `free_week_key_unknown` with their number to stderr at startup and
starts anyway; those addresses can have another week.

## Check subscriptions after a restore

Preparing a restored database sets every subscription that has not ended to `unknown`,
which gives no access, and makes every account due for a check. The checks above then
bring back paid access from the current state at Stripe. A deletion the backup had begun is
finished the same way.

Customers and subscriptions created after the backup are missing from the restored
database. `restored-billing.mjs` compares it with Stripe before the API opens. It expires
every open checkout, so that none is paid afterwards, then links those whose
`metadata.justup_reference` belongs to exactly one account and makes that account due for a
check, and prints the others for the [operator](../server/README.md#operate-backups).

## Delete only after provider termination

The deletion code is checked before billing closure and stays valid until the deletion succeeds or it expires. The API durably
closes billing and queues termination outside SQL; checkout/portal admission and
URL disclosure stop immediately. The account and its private data remain until
current provider termination is confirmed; then API maintenance deletes the account through
the deletion journal, whether or not the reader comes back. `billing_termination_pending` (409) or
`billing_termination_unavailable` (503) never means `deleted:true`. The reader
has nothing more to do; asking again finishes at once when the proof exists.
The queue repeats a failed termination by itself, after a minute and then after twice as
long each time, up to an hour, so a subscription is cancelled even if the reader does not
come back. A deletion whose termination is still not proven after a day is written to stderr as
`account_deletion_overdue` each day until it is proven, and a subscription the reader started during the deletion, which is
cancelled, as `payment_during_deletion`, so that the operator can refund it. That line is written before the cancellation and again when it has to be repeated. The attempts do not depend on the configured prices, portal or origin.
Retries inspect the actual queue task, preserve a live lease and reuse the same
termination operation, with new provider idempotency keys, after an exhausted or missing
task, with a five-second cooldown. One owner-bound termination reservation is
separate from ordinary operation history limits. A full system lane leaves
billing durably closed with that pending reservation; the scheduled attempts enqueue it
when capacity returns. A webhook only makes the account's scheduled check due. Termination
and the scheduled checks use the queue's 8-place system lane, where checks take at most 6
places so that 2 stay for termination and the Wire; the tasks an account has waiting do not hold up its
termination or its scheduled check. Checkout, portal and reconciliation a reader asks for
use the 4-place billing lane, where one client network holds at most two places, and a full
billing lane refuses with 429 `billing_queue_busy` ("Many billing requests are waiting.").
All billing tasks run one at a time in the runner's own billing place, so no search or
company lookup delays a checkout, a portal page or a termination.
The queue keeps at most 64 retained receipts per owner and a default reserve of 16 billing
termination receipts (hard maximum 96). Completed history does not spend active
capacity, and an owner's receipt limit never removes billing receipts.

After the generic runner observes terminal completion, billing records the
outcome in its existing private operation. A bounded startup/before-claim check
recovers completion-observation crash gaps. This queue-side observation removes
no receipt. API maintenance and code-confirmed retries release only fully
absorbed receipts, together with their task pointer, inside the deletion
transaction. Failed outcomes may be
absorbed while all original uncertainty, provider idempotency keys and mutation
times remain in canonical owner storage; absorption never proves deletion.
Unknown or mismatched task evidence is retained beyond ordinary receipt expiry.
This lets delayed final deletion reuse the bounded reserve without early
ordinary receipt eviction or a new queue, service or outbox.

Provider bindings and operation reservations exist **before** the first external
mutation. Their foreign keys use `ON DELETE RESTRICT`, so an older or unaware
API cannot erase ownership while leaving a possible renewal. Closure
fences queued and in-flight checkout. The queue first cancels the recorded
subscription and every other live one, each on its own, so that no failing list
keeps a subscription running. It then expires the open hosted sessions, cancels
any subscription one of them started meanwhile (also when Stripe refuses an expiry
because the reader has just paid), and verifies against the same closure revision that the customer has no open session and no live subscription.
Lists are read in pages, up to 200 entries; a longer list is not a proof. A session
whose creation went unanswered can still appear for up to six minutes, because it asks
for 31 minutes and Stripe refuses one with 25 minutes or less to run. The proof waits for
that long.

The Stripe customer is recorded before a session is created. An account without a
recorded customer therefore has no session and no subscription, and is deleted
without asking Stripe. Each checkout creates a missing customer under its own
idempotency key, because Stripe repeats a stored failure for the same key. If the
answer to a creation is lost, an empty customer can remain at Stripe; it cannot be
charged.

The proof stays valid, since a closed account can start nothing at Stripe; a restore
withdraws it. Only this proof and no remaining owned termination receipt allow
the existing atomic local deletion to erase
all owned billing, free-period and private application
rows. Session is rechecked after waits and during final SQL. Restore invalidation removes hosted
URLs and invalidates termination proof; it cannot revive payment authority.

## Private state

The application retains an owner mapping, random billing reference, minimal
customer/subscription/current settled invoice IDs, the ID of every charge that paid for
a subscription (so that a later dispute is recognised), locale/policy context
and closure proof while that account exists. Bounded private operations retain
request fingerprints, task/resource references, safe status and short-lived
hosted URLs. Completed and failed checkout and portal operations are removed after 24 hours,
checks after an hour; the current checkout
reference, unresolved outcomes and termination remain until resolved, superseded
by a safely admitted checkout, or account deletion. Adding the current-checkout
field to older storage automatically anchors only an unambiguous single
checkout and still requires provider confirmation. Competing generations or
missing history stay held for operator reconciliation; local or provider event
timestamps never select ownership. URL expiry is enforced
on reads and cleanup scrubs expired URLs while the composed API runs. Neither a
logical expiry nor deletion promises immediate physical removal from SQLite/WAL
or provider copies.

Generic task payloads carry operation ID, locale and policy key only, and outputs
are null. The application does not retain raw webhook bodies, provider traces,
email, billing address or card information from Stripe. Hosted payment pages can
collect those fields at Stripe; exact provider retention and processing remain
part of reviewed notices and real qualification. No new analytics recipient,
daemon, database epoch or package dependency is introduced.

Adjacent suites use real SQLite/auth/task/HTTP boundaries and fake providers.
They cover signature tampering/replay closure, repeated, unordered and missing events, refunds, disputes, renewals,
current-state access, pending deletion, ambiguous customer creation, closure
races, temporary-account denial, restore and old/unaware deletion rollback.
