---
summary: Verify mailbox ownership with a bounded one-time code delivered by the task queue.
read_when: Changing account verification, email delivery or verification data handling.
---

# Verify account ownership

The API keeps username/password sign-in and uses Resend only to deliver a one-time mailbox ownership code. Verification marks an account ready for its ordinary free period; the person must still choose the `POST /access/activate` action. A mailbox is not proof of a unique person or former Jobseek membership, and no matching name, email or invitation grants the welcome month. A former-user proof source is not configured.

## Browser contract

All paths below are under `/api/v1` and require the current signed-in session. Writes use the existing exact Origin, session-bound CSRF and `X-Justup-Locale` admission. Email adds no edge header or public callback.

| Request | Response |
| --- | --- |
| `GET /account/verification` | `200 {verification}`; a stored read remains available during a processing pause. No query parameters. |
| `POST /account/verification` with exactly `{email,requestKey}` | `202 {verification}`; queues one send. Repeating the same key, normalized email and original session returns the same challenge. Changed input conflicts. |
| `POST /account/verification/confirm` with exactly `{challengeId,code}` | `200 {verification}` in verified state. `code` is an eight-digit string. Read `/session` afterward for current access. |

`verification` is `{state,challengeId,challengeLocale,expiresAt,retryAfterMs}`. State is `unavailable`, `unverified`, `pending`, `sent`, `failed` or `verified`. Challenge ID, original `challengeLocale` (`en`, `de`, `fr`, `it` or `es`) and ISO expiry exist only for an unexpired challenge belonging to this login session; otherwise they are null. Retry delay is a nonnegative number of milliseconds for that challenge, otherwise null. Email, code, keyed subject, session hash and provider response never enter this projection. A failed delivery requires a new request key after the cooldown.

Changing the interface language does not change an existing challenge's policy binding. Read its status, then send confirmation with `X-Justup-Locale` set to that response's `challengeLocale`; this is a request-only override and does not change the saved preference. A different current locale cannot confirm the code. The original locale must still have the exact reviewed policy binding: revocation, changed policy or expired/session-invalid proof continues to fail closed. The locale field neither approves a policy nor justifies resending a code automatically.

One challenge exists per account, lasts ten minutes and permits five code attempts. A new send has a sixty-second cooldown. A second login session for the same account cannot confirm the first session's challenge. Sign-out, session expiry, account deletion and restore invalidate outstanding proof. An already consumed code cannot grant another proof or period.

Safe errors include `verification_unavailable` (503), `verification_invalid` (400), `verification_pending` (409), `verification_locked` (429), `verification_conflict` (409), `rate_limit` (429), `idempotency_conflict` (409), and the existing auth/policy errors. An expired row is removed and its code becomes invalid. Generic task inspection exposes only ordinary status and a null result.

## Runtime and limits

The API has no outbound provider key or internet egress. `JUSTUP_EMAIL_VERIFICATION_ENABLED=true` enables new send requests only when the exact-build, recent queue heartbeat also reports `emailVerification:true`. An absent flag is disabled. An already delivered code remains confirmable during queue/model unavailability; current API enablement, locale policy, private-generation and original-session checks still apply. The capability describes new-send availability, so a browser should preserve a `sent` challenge even when that capability becomes false. Queue delivery rechecks its current processing proof, lease and original live session before and after the provider wait; the existing processing proof has a bounded revocation window described in [processing admission](processing-admission.md).

The existing protected queue JSON accepts an optional `emailVerification` object. It is absent, exactly `{enabled:false}`, or exactly `{enabled:true,apiKey,verificationKey,maxDaily,maxMonthly}`. The API launcher accepts only its boolean enable flag and rejects provider keys. Enabled queue configuration requires the two fixed modules `email-verification.mjs` and `account-provider-clients.mjs` in the exact artifact.

The queue loads the domain-restricted Resend sending key into `apiKey` from its protected configuration. Provider keys never reach the API, browser, model broker or CI.

`verificationKey` is a separate stable, high-entropy, printable ASCII secret of 32–512 bytes delivered only to the queue. It derives codes and pseudonymous mailbox subjects with distinct HMAC purposes. Its nonsecret SHA-256 fingerprint is pinned in storage; changing the key refuses startup instead of silently creating another identity namespace. Key rotation or replacing this pin requires a separately reviewed identity migration. Preserve it through backup/restore; it is global configuration evidence, not a personal redemption tombstone.

`maxDaily` is 1–10 and `maxMonthly` is 1–100. Both must be explicit. The queue atomically reserves a send against UTC day/month counters before calling Resend. An uncertain provider outcome still spends the reservation. The same challenge's crash retry reuses its reservation, derived code and provider idempotency key. There is no automatic new challenge, paid fallback or allowance expansion. Account deletion removes personal proof but does not reduce aggregate send counts.

The fixed client sends a plain-text template from `Justup <accounts@notify.justup.work>` to exactly one recipient at `https://api.resend.com/emails`. It rejects redirects, bounds response bytes to 32 KiB and each HTTP attempt to five seconds, and redacts errors. Resend's [documented idempotency header](https://resend.com/docs/dashboard/emails/idempotency-keys) retains a key for 24 hours; a challenge expires within that window. Cancellation or deletion during a started network request cannot recall an email already accepted by Resend; the late response cannot recreate a challenge, identity or access grant.

## Private data and lifecycle

Delivery uses fixed, code-only templates in the admitted request locale: English, German, French, Italian or Spanish (`en`, `de`, `fr`, `it`, `es`). No translation model or provider-authored message is involved.

| Data | Storage and removal |
| --- | --- |
| Recipient email | Dedicated challenge row only; normalized by ASCII validation and case folding, without collapsing plus/dot aliases. Removed by API cleanup after delivery/failure or at challenge expiry, and on account deletion/restore. |
| Code | Derived only in queue memory and sent to Resend. No task payload or stored plaintext. A salted challenge/code digest remains until consumption, expiry or deletion. |
| Challenge metadata | Random ID, account and original session hash, keyed request fingerprint, keyed subject, locale/policy binding, counters, task/key and expiry. At most 100 rows; removed on consumption, expiry, dead session, disabled API or account deletion. |
| Verified identity | Existing entitlement ledger stores its hash of a keyed mailbox subject. It prevents overlapping active-account claims. Deletion erases it and the free-period record; fresh registration can qualify again. No recipient or redemption tombstone remains. |
| Queue task | Challenge ID, locale and policy key only; no recipient/code/subject/provider response. Existing owner deletion and bounded 30-day task retention apply. |
| Usage and key identity | Aggregate attempted-send day/month counters, plus one global key fingerprint. Neither identifies a mailbox or proves a former claim. Counters are bounded by routine queue cleanup. |

API cleanup runs at startup, ordinary verification reads/writes and the existing one-minute maintenance tick. Recipient scrubbing, proof consumption and personal row deletion use the existing deletion barrier so old backups cannot restore removed bytes. Physical removal has no elapsed-time guarantee while the API is stopped. Restore preparation clears all outstanding challenges as it invalidates every session; it preserves verified account identity and existing period deadlines in the deletion-safe restored database.

Resend receives the recipient, a fixed subject and the code-bearing message. Local deletion cannot erase a delivered message or the provider's copy.

## Tests

`server/email-verification.test.mjs` exercises real SQLite/auth/queue/HTTP with fake delivery: retry, original session, attempt budget, explicit activation, overlap, deletion/re-registration, deletion and policy pause during a provider wait, restore invalidation and send ceilings. `account-provider-clients.test.mjs` covers fixed requests, response bounds/redaction and preparatory Stripe test signatures/account isolation. No provider is contacted.

`scripts/account-test-journey.mjs` drives one disposable account through registration, a verification email, code confirmation, activation of the ordinary week and password-confirmed deletion over HTTP. Its adjacent
`server/account-test-journey.test.mjs` uses real HTTP/auth/SQLite, the existing
leased runner and the actual fixed Resend client with synthetic transport and
mailbox input. This source proof sends no real message. Its receipt explicitly
reports `emailControl:synthetic_code` and `stripeTestMode:not_run`.
