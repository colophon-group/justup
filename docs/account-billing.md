---
summary: Stripe test-mode checkout, paid-access reconciliation and provider termination before account deletion.
read_when: Changing account billing or billing data handling.
---

# Account billing

The API and shared queue support **Stripe test-mode Checkout**. Billing defaults off. No live key, price, charge, tax arrangement or Managed Payments profile is implemented.

## Connect the account interface

All user routes require an authenticated session. Mutations retain the normal
exact Origin, CSRF and locale-policy checks. They accept no provider IDs, customer
email, return URL, account override or arbitrary Stripe fields.

| Route | Body and result |
| --- | --- |
| `GET /api/v1/account/billing` | `{billing:{available,mode,offers,closing,canCheckout,canManage,operation,termination}}`. `mode` is `test` or null. Offers contain `{plan,currency,amount,interval}` from approved test configuration, in currency minor units. `operation` recovers the latest checkout/portal operation; `termination` reports deletion progress. |
| `POST /api/v1/account/billing/checkout` | Exactly `{plan:"weekly"|"monthly",requestKey}`; returns `202 {operation}`. The queue checks the actual approved test price before creating one hosted subscription checkout. |
| `POST /api/v1/account/billing/manage` | Exactly `{requestKey}`; returns `202 {operation}` for the approved isolated hosted portal. The portal configuration must forbid subscription/price changes and allow cancellation at period end. |
| `POST /api/v1/account/billing/reconcile` | Exactly `{requestKey}`; returns `202 {operation}`. Use after returning from hosted payment/management or when payment status needs a fresh check. Then reread `/session`. A redirect alone grants no access. |
| `GET /api/v1/account/billing/operations/:id` | Only the current owner's operation. Unknown/other-owner IDs return 404. |

The [membership page](product.md#accounts-and-access) starts a checkout (without Plus) or the portal (with
Plus), reads the operation every `retryAfterMs` until it is ready and then follows its URL. It stops reading
after 60 seconds, when the operation fails, or when it is pending with `retryAfterMs: null` or
`error.retryable: false`. It keeps one request key per plan and one for the portal, and replaces a key only
after its operation comes back `failed` (which includes an expired or replaced checkout); when the first
answer to a press is already `failed`, the page asks once more with a new key. A retry after a timeout or a
press after returning from Stripe therefore gets the same operation and URL. Errors appear in the interface
language: the billing problem messages (`server/http.mjs`) are in the interface catalogue, and any other text
becomes "The service is unavailable. Please try again." ("The service could not complete this request." when
the operation is not retryable). The page offers neither action while `capabilities.billing` is false, nor
checkout to `limited` and `pending` accounts.

Stripe returns the reader to `/?billing=return#membership` (`/de/…`, `/fr/…`, `/it/…`, `/es/…` in those
languages), after a payment, after cancelling and from the portal. The page then calls `reconcile`, waits for
the operation, removes the marker and rereads the session. The public Worker lets exactly this query through on the
jobs page and leaves it out of the canonical URL. The marker only asks for a check. The page does the
same when a checkout fails with `billing_reconcile_required`: the reader has already paid.

An account has at most one payable checkout session. A new request for the same plan returns the open one while
it has more than five minutes left. Any other new checkout replaces it: the queue expires the open session at
Stripe before it creates the next, and fails with `billing_reconcile_required` if the session turns out to be
completed. From the moment the queue asks for the expiry, the old URL is not given out again.

An operation is `{id,kind,status,url,expiresAt,retryAfterMs,error}`. Kinds are
`checkout`, `portal`, `reconcile` and `terminate`; status is `pending`, `ready` or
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
the customer's open sessions first. When the response to a customer creation is lost, the next checkout repeats
it with its original key. An operation whose task ended without recording an outcome (the runner stopped) comes
back `failed`, and the next request can start.

`/session.capabilities.billing` and `access.billingEnabled` require enabled API
configuration, current locale policy and a fresh exact-build queue heartbeat.
Unavailable model capabilities do not disable a correctly configured billing
queue. Authoritative access remains the existing entitlement ledger.

## Deliver only role-specific configuration

The API keeps its loopback-only network boundary. It holds a webhook verification
secret, not an outbound provider key. Its protected environment accepts:

- `JUSTUP_STRIPE_TEST_BILLING_ENABLED=true`
- `JUSTUP_STRIPE_TEST_ACCOUNT_ID`
- `JUSTUP_STRIPE_TEST_OFFERS`, JSON with `weekly` and `monthly`, each exactly
  `{priceId,currency,amount}`
- `JUSTUP_STRIPE_TEST_PORTAL_CONFIGURATION_ID`
- `JUSTUP_STRIPE_TEST_WEBHOOK_SECRET`

The queue's optional `stripeBilling` is absent, `{enabled:false}`, or exactly
`{enabled:true,accountId,offers,portalConfigurationId,origin,apiKey}`. The origin
and offers must match the API's configuration; the payload binds their
canonical hash. Only a sandbox key (`rk_test_` or `sk_test_`) is accepted.
Missing key, offer or portal configuration leaves billing unavailable; source
code never provisions them.

All provider requests use the fixed Stripe API origin, pinned API version,
five-second request bounds, a 32 KiB response ceiling and rejected redirects.
The client checks the exact sandbox account before resource access. Mutations
use stable private operation idempotency keys. Hosted checkout expires after
30–31 minutes, uses the membership page for both return paths and
explicitly disables Managed Payments.

## Receive and reconcile provider events

Only `POST /api/v1/billing/stripe/webhook` bypasses browser Origin/CSRF. It accepts
one `Stripe-Signature` header and at most 256 KiB of raw JSON bytes, verifies the
exact bytes, five-minute signature recency and test mode before using the event.
Its snapshot API version must match the pinned client. Browser Origin is rejected.
The edge must preserve this header and the raw body only for that exact route.
Other mutations retain their normal checks.

A signed event selects a minimal resource reference for a locally known billing
customer or settled charge. It never establishes ownership or access from
metadata, event creation time or a success redirect. Unknown late events after
deletion create no owner, operation or provider binding. The API writes
`stripe_customer_unknown` with the Stripe customer ID to stderr when such an event
can mean that someone is charged without an account. It repeats this for the same
customer only after 30 days. Each newly accepted event
atomically advances existing entitlement versions and pauses the paid projection,
so a provider snapshot already in flight cannot clear that pause. Exact pending
duplicates reuse their operation; failed or lost tasks can retry after a short
cooldown. Already applied event receipts remain idempotent after operation history
expires and do not pause settled access again.

The queue uses the existing entitlement reservation/version transaction. It
checks the current subscription, approved recurring price, actual invoice service
line, successful invoice payment, PaymentIntent and current Charge. A paid invoice
alone cannot prove an unrefunded, undisputed paid period. Invoice aggregate dates
do not establish service duration. A failed renewal cannot extend a previously
settled period. Unavailable, contradictory, refunded or disputed evidence stays
fail-closed; this code invents no refund or grace policy. Current owner, lease,
session where applicable, policy and billing closure are checked again at commit.
A private current-checkout reference anchors replacement subscriptions; a late
event for a canceled subscription cannot reclaim ownership from its replacement.
The previous subscription remains bound until current provider evidence proves
the replacement; while the new session is unpaid, a reconciliation settles the
previous subscription. An ended or replaced subscription keeps the time it was
paid through. One that never settled a payment has none, and counts neither as
ended paid access nor against the free period.

## Check subscriptions after a restore

Preparing a restored database pauses every subscription that has not ended and
lists its account. API maintenance queues one reconciliation per listed account,
at most 4 at a time, with the current policy and configuration. Paid access
returns only from the provider's current state. A finished check leaves the
operation history at once. A temporary failure or an interrupted task is checked
again after five minutes; invalid evidence, such as a refunded charge, is reported
to the operator and not retried. An account stays in `justup_billing_restored`
until its check succeeds or nothing of it is paused any more. An account that is closing or has no customer is not
checked. Customers and
subscriptions created after the backup are missing from the restored database.
`restored-billing.mjs` compares it with Stripe before the API opens. It expires
every open checkout, so that none is paid afterwards, then links those whose `metadata.justup_reference` belongs to exactly one account and adds them to
the same list, and prints the others for the
[operator](../server/README.md#operate-backups).

## Delete only after provider termination

The deletion code is checked before billing closure and stays valid until the deletion succeeds or it expires. The API durably
closes billing and queues termination outside SQL; checkout/portal admission and
URL disclosure stop immediately. The account and its private data remain until
current provider termination is confirmed. `billing_termination_pending` (409) or
`billing_termination_unavailable` (503) never means `deleted:true`. Read the
termination operation, then retry the ordinary code-confirmed account delete.
Retries inspect the actual queue task, preserve a live lease and reuse the same
termination operation and provider idempotency keys after an exhausted or missing
task, with a five-second cooldown. One owner-bound termination reservation is
separate from ordinary operation history limits. A full system lane leaves
billing durably closed with that pending reservation; a later code-confirmed
retry can enqueue it when capacity returns. Termination, webhook reconciliation
and restored-subscription checks use the queue's 8-place system lane, where
reconciliation takes at most 6 places so that 2 stay for termination and the
Wire. Checkout, portal and reconciliation a reader asks for use the 4-place
billing lane, where one client network holds at most two places, and a full
billing lane refuses with 429 `billing_queue_busy` ("Many billing requests are waiting."). The queue keeps at most 64 retained receipts per owner and a default reserve of 16 billing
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
any subscription one of them started meanwhile, and verifies against the same
closure revision that the customer has no open session and no live subscription.
Lists are read in pages, up to 200 entries; a longer list is not a proof.

The Stripe customer is recorded before a session is created. An account without a
recorded customer therefore has no session and no subscription, and is deleted
without asking Stripe. Each checkout creates a missing customer under its own
idempotency key, because Stripe repeats a stored failure for the same key. If the
answer to a creation is lost, an empty customer can remain at Stripe; it cannot be
charged.

Only fresh termination proof and no remaining owned termination receipt allow
the existing atomic local deletion to erase
all owned billing, free-period and private application
rows. Session is rechecked after waits and during final SQL. Restore invalidation removes hosted
URLs and invalidates termination proof; it cannot revive payment authority.

## Private state

The application retains an owner mapping, random billing reference, minimal
customer/subscription/current settled invoice/charge IDs, locale/policy context
and closure proof while that account exists. Bounded private operations retain
request fingerprints, task/resource references, safe status and short-lived
hosted URLs. Ordinary operation history has a global cap of 128 and per-account cap of 32,
plus at most one reusable termination record per existing owner binding. Ordinary
completed/failed operations are removed after 24 hours; the current checkout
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
They cover signature tampering/replay closure, duplicate/order behavior, refunds,
current-state access, pending deletion, ambiguous customer creation, closure
races, temporary-account denial, restore and old/unaware deletion rollback.
