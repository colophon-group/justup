// Every setting an operator gives a host. config.mjs writes and checks the config/ files from this list, and
// settings.md is its printed form. The release carries it as settings.json, from which justup-deploy checks a
// configuration. To add a setting, add one entry here and print the guide again. This file imports nothing.
//
// name      The setting in the operator's environment, and in the .env files.
// in        Where it is written: 'api.env', or 'runner.json:path.in.the.file'. A value with several places is the
//           same in all of them.
// about     What it is.
// secret    Its value must never be shown.
// type      'boolean' (a switch), 'integer', 'json', or text when absent.
// on        What an enabled switch writes into runner.json, instead of true. A disabled one writes nothing.
// fallback  What applies when it is not given. An entry without one is required.
// when      The switches that make it required and used, if any of them is true.
// needs     Another switch that must be true for this one to be true.
// group     Settings of one group depend on each other. config.mjs tries them together.
// pattern   The form of a valid value.
// example   A valid value, for the entries without a fallback. config.mjs tries every other setting beside these.
const LONG_SECRET = /^[\x21-\x7e]{32,512}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const STRIPE = ['JUSTUP_STRIPE_TEST_BILLING_ENABLED'];

const limit = (name, fallback, about, files) => ({ name: `JUSTUP_${name}_LIMIT_NANODOLLARS`, in: files, type: 'integer', fallback, about });
const gemini = (name, fallback, about) => limit(`GEMINI_${name}`, fallback, about, ['api.env', 'runner.env']);
const jev = (name, fallback, about) => limit(`JEV_${name}`, fallback, about, ['runner.env']);
const ingest = (name, fallback, about) => ({ name: `JUSTUP_INGEST_${name}`, in: ['ingest.env'], ...(typeof fallback === 'number' ? { type: 'integer', fallback: String(fallback) } : { fallback }), about });

export const SETTINGS = [
  // Site and notices
  { name: 'JUSTUP_ORIGIN', in: ['api.env', 'runner.json:stripeBilling.origin'], pattern: HTTPS_ORIGIN, example: 'https://site.example.test', about: 'The public HTTPS origin of the site, without a slash at the end. The Worker has it as `PUBLIC_ORIGIN`.' },
  { name: 'JUSTUP_POLICIES_REVIEWED', in: ['api.env'], type: 'boolean', example: 'true', about: 'Whether the notices are approved. `false` keeps sign-in and search closed; with `true` the request `open` opens them.' },
  { name: 'JUSTUP_NOTICES_SHA256', in: ['api.env'], pattern: DIGEST, example: '0'.repeat(64), about: 'The approved text: `noticesSha256` of the release whose notices were read. It changes only when a notice does. `justup-deploy` compares it with the release.' },
  { name: 'JUSTUP_POLICY_LOCALES', in: ['api.env'], type: 'json', example: '{}', about: 'The approved notices per language ([form](../../docs/processing-admission.md#bind-approval-to-the-served-language)).' },
  { name: 'JUSTUP_POLICY_FALLBACKS', in: ['api.env'], type: 'json', fallback: 'none', about: 'Languages that use the notices of another language.' },
  // Secrets of the API
  { name: 'JUSTUP_TRUSTED_INGRESS_SECRET', in: ['api.env'], secret: true, pattern: /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u, example: 'A'.repeat(43), about: '32 random bytes as base64url. The Worker has the same value as `API_INGRESS_SECRET`.' },
  { name: 'JUSTUP_CSRF_SECRET', in: ['api.env'], secret: true, pattern: LONG_SECRET, example: 'example-csrf-'.repeat(3), about: 'At least 32 random characters that protect form requests.' },
  { name: 'JUSTUP_CURSOR_SECRET', in: ['api.env'], secret: true, pattern: LONG_SECRET, example: 'example-cursor-'.repeat(3), about: 'At least 32 random characters that sign list positions.' },
  // Sign-in and its mail
  { name: 'JUSTUP_SIGN_IN_CODE_KEY', in: ['api.env', 'runner.json:signInMail.codeKey'], secret: true, pattern: LONG_SECRET, example: 'example-code-key-'.repeat(3), about: 'At least 32 random characters that protect the stored sign-in codes.' },
  { name: 'JUSTUP_FREE_WEEK_KEY', in: ['api.env'], secret: true, pattern: LONG_SECRET, example: 'example-free-week-'.repeat(2), about: 'At least 32 random characters that protect the record of used free weeks. Never change it without keeping the old one as the previous key.' },
  { name: 'JUSTUP_FREE_WEEK_PREVIOUS_KEY', in: ['api.env'], secret: true, pattern: LONG_SECRET, fallback: 'none', about: 'The key before a change, until no record needs it.' },
  { name: 'JUSTUP_SIGN_IN_RESEND_API_KEY', in: ['runner.json:signInMail.apiKey'], secret: true, pattern: /^[\x21-\x7e]{8,512}$/u, example: 'example-mail-key', about: 'The Resend sending key.' },
  { name: 'JUSTUP_MAIL_MAX_DAILY', in: ['runner.json:signInMail.maxDaily'], type: 'integer', group: 'mail limits', example: '100', about: 'The mails a day that the Resend plan allows ([limits](../../docs/auth.md#configure-mail)). Without a daily limit, the monthly number.' },
  { name: 'JUSTUP_MAIL_MAX_MONTHLY', in: ['runner.json:signInMail.maxMonthly'], type: 'integer', group: 'mail limits', example: '3000', about: 'The mails a month that the Resend plan allows.' },
  { name: 'JUSTUP_MAIL_ALERT_RESERVE_DAILY', in: ['runner.json:signInMail.alertReserveDaily'], type: 'integer', group: 'mail limits', example: '15', about: 'How many mails of a day are kept for operator alerts: at least `JUSTUP_ALERT_MAX_DAILY`, half of it again but at most 6 for a day when the operator mail loses its state, and the 6 about changes by `justup-deploy`.' },
  { name: 'JUSTUP_MAIL_ALERT_RESERVE_MONTHLY', in: ['runner.json:signInMail.alertReserveMonthly'], type: 'integer', group: 'mail limits', example: '465', about: 'How many mails of a month are kept for operator alerts: at least 31 times what a day needs.' },
  // Mail to the operator
  { name: 'JUSTUP_ALERT_EMAIL', in: ['alert.env'], pattern: /^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/u, example: 'operator@site.example.test', about: 'The address that gets the operator mail.' },
  { name: 'JUSTUP_ALERT_RESEND_API_KEY', in: ['alert.env'], secret: true, pattern: /^[\x21-\x7e]{8,512}$/u, example: 'example-alert-key', about: 'The Resend sending key of the operator mail.' },
  { name: 'JUSTUP_ALERT_MAX_DAILY', in: ['alert.env'], type: 'integer', fallback: '6', about: 'The most mails a day about problems on the host, at least 2.' },
  // Backups
  { name: 'JUSTUP_BACKUP_RECIPIENT', in: ['backup.env'], pattern: /^age1[a-z0-9]{58}$/u, example: `age1${'q'.repeat(58)}`, about: 'The public half (`age1…`) of the [owner\'s key pair](README.md#set-up-the-keys-and-the-bucket).' },
  { name: 'JUSTUP_BACKUP_ENDPOINT', in: ['backup.env'], pattern: /^https:\/\/[a-f0-9]{32}(?:\.eu)?\.r2\.cloudflarestorage\.com$/u, example: `https://${'0'.repeat(32)}.r2.cloudflarestorage.com`, about: 'The R2 address of the account.' },
  { name: 'JUSTUP_BACKUP_ACCESS_KEY_ID', in: ['backup.env'], secret: true, pattern: /^[a-f0-9]{32}$/u, example: '0'.repeat(32), about: 'The ID of the R2 key, which is limited to the bucket.' },
  { name: 'JUSTUP_BACKUP_SECRET_ACCESS_KEY', in: ['backup.env'], secret: true, pattern: /^[a-f0-9]{64}$/u, example: '1'.repeat(64), about: 'The secret of the R2 key.' },
  // Billing
  { name: 'JUSTUP_STRIPE_TEST_BILLING_ENABLED', in: ['api.env', 'runner.json:stripeBilling.enabled'], type: 'boolean', example: 'true', about: 'Whether Stripe test billing is on.' },
  { name: 'JUSTUP_STRIPE_TEST_ACCOUNT_ID', in: ['api.env', 'runner.json:stripeBilling.accountId'], when: STRIPE, pattern: /^acct_[A-Za-z0-9]{1,128}$/u, example: 'acct_example', about: 'The Stripe account (`acct_…`).' },
  { name: 'JUSTUP_STRIPE_TEST_OFFERS', in: ['api.env', 'runner.json:stripeBilling.offers'], type: 'json', when: STRIPE, example: '{"weekly":{"priceId":"price_week","currency":"usd","amount":300},"monthly":{"priceId":"price_month","currency":"usd","amount":1000}}', about: 'The two prices, each with `priceId`, `currency` in lower case and `amount` ([form](../../docs/account-billing.md)).' },
  { name: 'JUSTUP_STRIPE_TEST_PORTAL_CONFIGURATION_ID', in: ['api.env', 'runner.json:stripeBilling.portalConfigurationId'], when: STRIPE, pattern: /^bpc_[A-Za-z0-9]{1,128}$/u, example: 'bpc_example', about: 'The customer portal configuration (`bpc_…`).' },
  { name: 'JUSTUP_STRIPE_TEST_WEBHOOK_SECRET', in: ['api.env'], secret: true, when: STRIPE, pattern: /^whsec_[A-Za-z0-9_]{16,256}$/u, example: `whsec_${'example'.repeat(4)}`, about: 'The signing secret of the webhook endpoint (`whsec_…`).' },
  { name: 'JUSTUP_STRIPE_TEST_API_KEY', in: ['runner.json:stripeBilling.apiKey'], secret: true, when: STRIPE, pattern: /^rk_test_[A-Za-z0-9_]{1,256}$/u, example: 'rk_test_example', about: 'The restricted Stripe key (`rk_test_…`).' },
  { name: 'JUSTUP_PLUS_ON_SALE', in: ['api.env'], type: 'boolean', group: 'plus', needs: 'JUSTUP_STRIPE_TEST_BILLING_ENABLED', fallback: 'false', about: 'Whether Plus can be bought. Needs billing and `JUSTUP_PLUS_OPENED_AT`. Subscribers keep everything when it is `false` ([states](../../docs/account-billing.md#open-and-close-the-sale)).' },
  { name: 'JUSTUP_PLUS_OPENED_AT', in: ['api.env'], group: 'plus', pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u, fallback: 'none', about: 'When Plus first went or goes on sale, as `2027-01-15T08:00:00Z`. It can be moved or removed until it has passed with Plus on sale; then the date stored in the database decides.' },
  // What the runner does
  { name: 'JUSTUP_GEMINI_ENABLED', in: ['runner.json:gemini'], type: 'boolean', on: { client: 'live' }, example: 'true', about: 'Whether Gemini reads searches. Without it search is closed.' },
  { name: 'JUSTUP_COMPANY_RESEARCH_ENABLED', in: ['runner.json:harness'], type: 'boolean', on: { client: 'gemini' }, example: 'true', about: 'Whether Gemini looks up requested companies.' },
  { name: 'JUSTUP_HIRING_WIRE_ENABLED', in: ['runner.json:hiringWire.enabled'], type: 'boolean', needs: 'JUSTUP_GEMINI_ENABLED', example: 'true', about: 'Whether the weekly Hiring Wire is written.' },
  { name: 'JUSTUP_AI_FILTER_ENABLED', in: ['runner.json:jev'], type: 'boolean', on: { client: 'live' }, example: 'true', about: 'Whether JEV filters results. The release needs a recorded [evaluation pass](../../docs/matching.md).' },
  { name: 'GEMINI_API_KEY', in: ['runner.env'], secret: true, when: ['JUSTUP_GEMINI_ENABLED', 'JUSTUP_COMPANY_RESEARCH_ENABLED'], pattern: /^[\x21-\x7e]{20,}$/u, example: 'example-gemini-key-value', about: 'The Gemini API key.' },
  { name: 'TYPESAFE_API_KEY', in: ['runner.env'], secret: true, when: ['JUSTUP_AI_FILTER_ENABLED'], pattern: /^[\x21-\x7e]{8,}$/u, example: 'example-filter-key', about: 'The JEV key.' },
  // Spending, in billionths of a US dollar
  gemini('MONTHLY', '40000000000', 'Gemini, a month. At most 45 USD.'),
  gemini('DAILY', '1300000000', 'Gemini, a day.'),
  gemini('VISITOR_DAILY', '50000000', 'Gemini, a day for one visitor.'),
  gemini('ACCOUNT_DAILY', '250000000', 'Gemini, a day for one account.'),
  gemini('SEARCH_DAILY', '1000000000', 'Gemini, a day for searches.'),
  gemini('WIRE_DAILY', '500000000', 'Gemini, a day for the Hiring Wire.'),
  gemini('WIRE_HELD_BACK_DAILY', '150000000', 'Gemini, the part of a day that only the Hiring Wire may use.'),
  gemini('COMPANY_DAILY', '600000000', 'Gemini, a day for company research.'),
  { name: 'JUSTUP_GEMINI_SEARCH_MODEL', in: ['api.env', 'runner.env'], fallback: 'gemini-2.5-flash-lite', about: 'The model that reads searches.' },
  { name: 'JUSTUP_GEMINI_WIRE_MODEL', in: ['api.env', 'runner.env'], fallback: 'gemini-2.5-flash-lite', about: 'The model that writes the Hiring Wire.' },
  { name: 'JUSTUP_GEMINI_COMPANY_MODEL', in: ['api.env', 'runner.env'], fallback: 'gemini-2.5-flash-lite', about: 'The model that looks up requested companies.' },
  jev('MONTHLY', '4500000000', 'JEV, a month. Below 5 USD.'),
  jev('DAILY', '500000000', 'JEV, a day.'),
  jev('VISITOR_DAILY', '50000000', 'JEV, a day for one visitor.'),
  jev('ACCOUNT_DAILY', '250000000', 'JEV, a day for one account.'),
  // Request limits
  { name: 'JUSTUP_RESULTS_PER_MINUTE', in: ['api.env'], type: 'integer', fallback: '30', about: 'The pages of search results one account or visitor gets a minute, openings of a live stream included ([limits](../../docs/api.md)).' },
  { name: 'JUSTUP_RESULTS_SITE_PER_MINUTE', in: ['api.env'], type: 'integer', fallback: '120', about: 'The same for all accounts of one IPv4 address or IPv6 /48 together, and as much again for its visitors.' },
  // Jobs
  { name: 'JUSTUP_SWEEP_TTL_MS', in: ['api.env', 'runner.json:sweepTtlMs'], type: 'integer', fallback: '86400000', about: 'The age of the source\'s last change at which listings pause, in milliseconds, up to a day.' },
  { name: 'JUSTUP_CURRENT_TTL_MS', in: ['api.env'], type: 'integer', fallback: '10800000', about: 'The age of the source\'s last change from which the site shows that age and calls nothing new, in milliseconds, up to a day.' },
  { name: 'JUSTUP_DESCRIPTION_ORIGIN', in: ['runner.env'], fallback: 'https://jobseek-assets.colophon-group.org', about: 'The origin of the job descriptions, which the AI filter reads.' },
  { name: 'JUSTUP_DESCRIPTION_REQUESTS_PER_MINUTE', in: ['runner.env'], type: 'integer', fallback: '480', about: 'The request rate to that origin.' },
  ingest('KEY_URL', 'https://jseek.co/api/typesense-key', 'Where the ingest gets its public search key.'),
  ingest('SEARCH_ORIGIN', 'https://typesense.colophon-group.org', 'The search service of the job source.'),
  ingest('SEARCH_REQUESTS_PER_MINUTE', 120, 'The request rate to the search service.'),
  ingest('DEADLINE_MS', 3_300_000, 'Length of a run in milliseconds, more than five minutes. The last five are for the commit; no request is sent in them.'),
  // Tunnel
  { name: 'TUNNEL_TOKEN', in: ['tunnel.env'], secret: true, pattern: /^[A-Za-z0-9+/=_-]{20,}$/u, example: 'example-tunnel-token-value', about: 'The connector token of the Cloudflare tunnel.' },
];

// The same on every host, so not a setting.
export const RUNNER_BASE = { dbPath: '/srv/justup_preview/state/preview.sqlite', sharedState: true };
// Accepted by the code, but not on a host. Everything else the code reads is a setting, or set by a unit or a release.
export const NOT_ON_A_HOST = {
  JUSTUP_ALLOW_LOCAL_HTTP: 'for a run on loopback',
  JUSTUP_RUNNER_STATUS_PATH: 'the file beside the database serves',
  JUSTUP_PRIVACY_URL: 'JUSTUP_POLICY_LOCALES covers English too',
  JUSTUP_USAGE_URL: 'JUSTUP_POLICY_LOCALES covers English too',
  JUSTUP_POLICY_VERSION: 'JUSTUP_POLICY_LOCALES covers English too',
  'runner.json:runnerStatusPath': 'the file beside the database serves',
  'runner.json:matching': 'for tests',
  'runner.json:sourceCoverage': 'no unit provides the snapshots',
};

export const placesOf = setting => setting.in.map(place => { const [file, path] = place.split(':'); return { file, path }; });
export const FILES = [...new Set(SETTINGS.flatMap(setting => placesOf(setting).map(({ file }) => file)))];

// What justup-deploy needs to tell whether a configuration names every setting, and only settings, of this release.
export const shippedSettings = () => ({ runner: RUNNER_BASE, settings: SETTINGS.map(({ name, in: places, type, fallback, when }) =>
  ({ name, in: places, switch: type === 'boolean', required: fallback === undefined, ...(when ? { when } : {}) })) });

export function settingsGuide() {
  const needed = ({ fallback, when }) => fallback !== undefined ? `No: ${fallback}` : when ? `With ${when.map(name => `\`${name}\``).join(' or ')}` : 'Yes';
  const rows = SETTINGS.map(setting => `| \`${setting.name}\` | ${FILES.filter(file => placesOf(setting).some(place => place.file === file)).join(', ')} | ${needed(setting)} | ${setting.secret ? 'Secret' : ''} | ${setting.about} |`);
  return `---
summary: Every setting of a host, the files it goes to, and whether it is required or secret.
read_when: Filling in or changing the configuration of a host.
---

# Host settings

\`node deploy/host/config.mjs guide\` prints this page from \`settings.mjs\`; do not edit it by hand. The
[host guide](README.md#configuration) explains the command that writes the files. A setting that is not required
shows what applies without it. Amounts are in billionths of a US dollar.

| Setting | Files | Required | | Meaning |
| --- | --- | --- | --- | --- |
${rows.join('\n')}
`;
}
