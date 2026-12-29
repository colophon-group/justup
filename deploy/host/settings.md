---
summary: Every setting of a host, the files it goes to, and whether it is required or secret.
read_when: Filling in or changing the configuration of a host.
---

# Host settings

`node deploy/host/config.mjs guide` prints this page from `settings.mjs`; do not edit it by hand. The
[host guide](README.md#configuration) explains the command that writes the files. A setting that is not required
shows what applies without it. Amounts are in billionths of a US dollar.

| Setting | Files | Required | | Meaning |
| --- | --- | --- | --- | --- |
| `JUSTUP_ORIGIN` | api.env, runner.json | Yes |  | The public HTTPS origin of the site, without a slash at the end. The Worker has it as `PUBLIC_ORIGIN`. |
| `JUSTUP_POLICIES_REVIEWED` | api.env | Yes |  | Whether the notices are approved. `false` keeps sign-in and search closed; with `true` the request `open` opens them. |
| `JUSTUP_NOTICES_SHA256` | api.env | Yes |  | The approved text: `noticesSha256` of the release whose notices were read. It changes only when a notice does. `justup-deploy` compares it with the release. |
| `JUSTUP_POLICY_LOCALES` | api.env | Yes |  | The approved notices per language ([form](../../docs/processing-admission.md#bind-approval-to-the-served-language)). |
| `JUSTUP_POLICY_FALLBACKS` | api.env | No: none |  | Languages that use the notices of another language. |
| `JUSTUP_TRUSTED_INGRESS_SECRET` | api.env | Yes | Secret | 32 random bytes as base64url. The Worker has the same value as `API_INGRESS_SECRET`. |
| `JUSTUP_CSRF_SECRET` | api.env | Yes | Secret | At least 32 random characters that protect form requests. |
| `JUSTUP_CURSOR_SECRET` | api.env | Yes | Secret | At least 32 random characters that sign list positions. |
| `JUSTUP_SIGN_IN_CODE_KEY` | api.env, runner.json | Yes | Secret | At least 32 random characters that protect the stored sign-in codes. |
| `JUSTUP_FREE_WEEK_KEY` | api.env | Yes | Secret | At least 32 random characters that protect the record of used free weeks. Never change it without keeping the old one as the previous key. |
| `JUSTUP_FREE_WEEK_PREVIOUS_KEY` | api.env | No: none | Secret | The key before a change, until no record needs it. |
| `JUSTUP_SIGN_IN_RESEND_API_KEY` | runner.json | Yes | Secret | The Resend sending key. |
| `JUSTUP_MAIL_MAX_DAILY` | runner.json | Yes |  | The mails a day that the Resend plan allows ([limits](../../docs/auth.md#configure-mail)). Without a daily limit, the monthly number. |
| `JUSTUP_MAIL_MAX_MONTHLY` | runner.json | Yes |  | The mails a month that the Resend plan allows. |
| `JUSTUP_MAIL_ALERT_RESERVE_DAILY` | runner.json | Yes |  | How many mails of a day are kept for operator alerts: at least `JUSTUP_ALERT_MAX_DAILY`, half of it again but at most 6 for a day when the operator mail loses its state, and the 6 about changes by `justup-deploy`. |
| `JUSTUP_MAIL_ALERT_RESERVE_MONTHLY` | runner.json | Yes |  | How many mails of a month are kept for operator alerts: at least 31 times what a day needs. |
| `JUSTUP_ALERT_EMAIL` | alert.env | Yes |  | The address that gets the operator mail. |
| `JUSTUP_ALERT_RESEND_API_KEY` | alert.env | Yes | Secret | The Resend sending key of the operator mail. |
| `JUSTUP_ALERT_MAX_DAILY` | alert.env | No: 6 |  | The most mails a day about problems on the host, at least 2. |
| `JUSTUP_BACKUP_RECIPIENT` | backup.env | Yes |  | The public half (`age1…`) of the [owner's key pair](README.md#set-up-the-keys-and-the-bucket). |
| `JUSTUP_BACKUP_ENDPOINT` | backup.env | Yes |  | The R2 address of the account. |
| `JUSTUP_BACKUP_ACCESS_KEY_ID` | backup.env | Yes | Secret | The ID of the R2 key, which is limited to the bucket. |
| `JUSTUP_BACKUP_SECRET_ACCESS_KEY` | backup.env | Yes | Secret | The secret of the R2 key. |
| `JUSTUP_STRIPE_TEST_BILLING_ENABLED` | api.env, runner.json | Yes |  | Whether Stripe test billing is on. |
| `JUSTUP_STRIPE_TEST_ACCOUNT_ID` | api.env, runner.json | With `JUSTUP_STRIPE_TEST_BILLING_ENABLED` |  | The Stripe account (`acct_…`). |
| `JUSTUP_STRIPE_TEST_OFFERS` | api.env, runner.json | With `JUSTUP_STRIPE_TEST_BILLING_ENABLED` |  | The two prices, each with `priceId`, `currency` in lower case and `amount` ([form](../../docs/account-billing.md)). |
| `JUSTUP_STRIPE_TEST_PORTAL_CONFIGURATION_ID` | api.env, runner.json | With `JUSTUP_STRIPE_TEST_BILLING_ENABLED` |  | The customer portal configuration (`bpc_…`). |
| `JUSTUP_STRIPE_TEST_WEBHOOK_SECRET` | api.env | With `JUSTUP_STRIPE_TEST_BILLING_ENABLED` | Secret | The signing secret of the webhook endpoint (`whsec_…`). |
| `JUSTUP_STRIPE_TEST_API_KEY` | runner.json | With `JUSTUP_STRIPE_TEST_BILLING_ENABLED` | Secret | The restricted Stripe key (`rk_test_…`). |
| `JUSTUP_PLUS_ON_SALE` | api.env | No: false |  | Whether Plus can be bought. Needs billing and `JUSTUP_PLUS_OPENED_AT`. Subscribers keep everything when it is `false` ([states](../../docs/account-billing.md#open-and-close-the-sale)). |
| `JUSTUP_PLUS_OPENED_AT` | api.env | No: none |  | When Plus first went or goes on sale, as `2027-01-15T08:00:00Z`. It can be moved or removed until it has passed with Plus on sale; then the date stored in the database decides. |
| `JUSTUP_GEMINI_ENABLED` | runner.json | Yes |  | Whether Gemini reads searches. Without it search is closed. |
| `JUSTUP_COMPANY_RESEARCH_ENABLED` | runner.json | Yes |  | Whether Gemini looks up requested companies. |
| `JUSTUP_HIRING_WIRE_ENABLED` | runner.json | Yes |  | Whether the weekly Hiring Wire is written. |
| `JUSTUP_AI_FILTER_ENABLED` | runner.json | Yes |  | Whether JEV filters results. The release needs a recorded [evaluation pass](../../docs/matching.md). |
| `GEMINI_API_KEY` | runner.env | With `JUSTUP_GEMINI_ENABLED` or `JUSTUP_COMPANY_RESEARCH_ENABLED` | Secret | The Gemini API key. |
| `TYPESAFE_API_KEY` | runner.env | With `JUSTUP_AI_FILTER_ENABLED` | Secret | The JEV key. |
| `JUSTUP_GEMINI_MONTHLY_LIMIT_NANODOLLARS` | api.env, runner.env | No: 40000000000 |  | Gemini, a month. At most 45 USD. |
| `JUSTUP_GEMINI_DAILY_LIMIT_NANODOLLARS` | api.env, runner.env | No: 1300000000 |  | Gemini, a day. |
| `JUSTUP_GEMINI_VISITOR_DAILY_LIMIT_NANODOLLARS` | api.env, runner.env | No: 50000000 |  | Gemini, a day for one visitor. |
| `JUSTUP_GEMINI_ACCOUNT_DAILY_LIMIT_NANODOLLARS` | api.env, runner.env | No: 250000000 |  | Gemini, a day for one account. |
| `JUSTUP_GEMINI_SEARCH_DAILY_LIMIT_NANODOLLARS` | api.env, runner.env | No: 1000000000 |  | Gemini, a day for searches. |
| `JUSTUP_GEMINI_WIRE_DAILY_LIMIT_NANODOLLARS` | api.env, runner.env | No: 500000000 |  | Gemini, a day for the Hiring Wire. |
| `JUSTUP_GEMINI_WIRE_HELD_BACK_DAILY_LIMIT_NANODOLLARS` | api.env, runner.env | No: 150000000 |  | Gemini, the part of a day that only the Hiring Wire may use. |
| `JUSTUP_GEMINI_COMPANY_DAILY_LIMIT_NANODOLLARS` | api.env, runner.env | No: 600000000 |  | Gemini, a day for company research. |
| `JUSTUP_GEMINI_SEARCH_MODEL` | api.env, runner.env | No: gemini-2.5-flash-lite |  | The model that reads searches. |
| `JUSTUP_GEMINI_WIRE_MODEL` | api.env, runner.env | No: gemini-2.5-flash-lite |  | The model that writes the Hiring Wire. |
| `JUSTUP_GEMINI_COMPANY_MODEL` | api.env, runner.env | No: gemini-2.5-flash-lite |  | The model that looks up requested companies. |
| `JUSTUP_JEV_MONTHLY_LIMIT_NANODOLLARS` | runner.env | No: 4500000000 |  | JEV, a month. Below 5 USD. |
| `JUSTUP_JEV_DAILY_LIMIT_NANODOLLARS` | runner.env | No: 500000000 |  | JEV, a day. |
| `JUSTUP_JEV_VISITOR_DAILY_LIMIT_NANODOLLARS` | runner.env | No: 50000000 |  | JEV, a day for one visitor. |
| `JUSTUP_JEV_ACCOUNT_DAILY_LIMIT_NANODOLLARS` | runner.env | No: 250000000 |  | JEV, a day for one account. |
| `JUSTUP_RESULTS_PER_MINUTE` | api.env | No: 30 |  | The pages of search results one account or visitor gets a minute, openings of a live stream included ([limits](../../docs/api.md)). |
| `JUSTUP_RESULTS_SITE_PER_MINUTE` | api.env | No: 120 |  | The same for all accounts of one IPv4 address or IPv6 /48 together, and as much again for its visitors. |
| `JUSTUP_SWEEP_TTL_MS` | api.env, runner.json | No: 86400000 |  | The age of the source's last change at which listings pause, in milliseconds, up to a day. |
| `JUSTUP_CURRENT_TTL_MS` | api.env | No: 10800000 |  | The age of the source's last change from which the site shows that age and calls nothing new, in milliseconds, up to a day. |
| `JUSTUP_DESCRIPTION_ORIGIN` | runner.env | No: https://jobseek-assets.colophon-group.org |  | The origin of the job descriptions, which the AI filter reads. |
| `JUSTUP_DESCRIPTION_REQUESTS_PER_MINUTE` | runner.env | No: 480 |  | The request rate to that origin. |
| `JUSTUP_INGEST_KEY_URL` | ingest.env | No: https://jseek.co/api/typesense-key |  | Where the ingest gets its public search key. |
| `JUSTUP_INGEST_SEARCH_ORIGIN` | ingest.env | No: https://typesense.colophon-group.org |  | The search service of the job source. |
| `JUSTUP_INGEST_SEARCH_REQUESTS_PER_MINUTE` | ingest.env | No: 120 |  | The request rate to the search service. |
| `JUSTUP_INGEST_DEADLINE_MS` | ingest.env | No: 3300000 |  | Length of a run in milliseconds, more than five minutes. The last five are for the commit; no request is sent in them. |
| `TUNNEL_TOKEN` | tunnel.env | Yes | Secret | The connector token of the Cloudflare tunnel. |
