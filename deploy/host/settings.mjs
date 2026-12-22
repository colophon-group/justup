// Every setting an operator gives a host. config.mjs writes and checks the config/ files from this list, and
// settings.md is its printed form. To add a setting, add one entry here and print the guide again.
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
// pattern   The form of a valid value.
const LONG_SECRET = /^[\x21-\x7e]{32,512}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const EMAIL = ['JUSTUP_EMAIL_VERIFICATION_ENABLED'], STRIPE = ['JUSTUP_STRIPE_TEST_BILLING_ENABLED'];

const limit = (name, fallback, about, files) => ({ name: `JUSTUP_${name}_LIMIT_NANODOLLARS`, in: files, type: 'integer', fallback, about });
const claude = (name, fallback, about) => limit(`ANTHROPIC_${name}`, fallback, about, ['api.env', 'runner.env']);
const jev = (name, fallback, about) => limit(`JEV_${name}`, fallback, about, ['runner.env']);
const ingest = (name, fallback, about) => ({ name: `JUSTUP_INGEST_${name}`, in: ['ingest.env'], ...(typeof fallback === 'number' ? { type: 'integer', fallback: String(fallback) } : { fallback }), about });

export const SETTINGS = [
  // Site and notices
  { name: 'JUSTUP_ORIGIN', in: ['api.env', 'runner.json:stripeBilling.origin'], pattern: HTTPS_ORIGIN, about: 'The public HTTPS origin of the site, without a slash at the end.' },
  { name: 'JUSTUP_POLICIES_REVIEWED', in: ['api.env'], type: 'boolean', about: 'Whether the notices are approved. `false` closes sign-in and search.' },
  { name: 'JUSTUP_NOTICES_SHA256', in: ['api.env'], pattern: DIGEST, about: 'The approved text: `noticesSha256` of the release whose notices were read. It changes only when a notice does. `justup-deploy` compares it with the release.' },
  { name: 'JUSTUP_POLICY_LOCALES', in: ['api.env'], type: 'json', about: 'The approved notices per language ([form](../../docs/processing-admission.md#bind-approval-to-the-served-language)).' },
  { name: 'JUSTUP_POLICY_FALLBACKS', in: ['api.env'], type: 'json', fallback: 'none', about: 'Languages that use the notices of another language.' },
  // Secrets of the API
  { name: 'JUSTUP_TRUSTED_INGRESS_SECRET', in: ['api.env'], secret: true, pattern: /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u, about: '32 random bytes as base64url. The Worker has the same value.' },
  { name: 'JUSTUP_CSRF_SECRET', in: ['api.env'], secret: true, pattern: LONG_SECRET, about: 'At least 32 random characters that protect form requests.' },
  { name: 'JUSTUP_CURSOR_SECRET', in: ['api.env'], secret: true, pattern: LONG_SECRET, about: 'At least 32 random characters that sign list positions.' },
  // Accounts
  { name: 'JUSTUP_REQUIRES_INVITATION', in: ['api.env'], type: 'boolean', about: 'Whether registration needs the invitation code.' },
  { name: 'JUSTUP_INVITE_CODE', in: ['api.env'], secret: true, when: ['JUSTUP_REQUIRES_INVITATION'], about: 'The invitation code.' },
  { name: 'JUSTUP_MAX_ACCOUNTS', in: ['api.env'], fallback: '30', about: 'The largest number of accounts, or `none`.' },
  { name: 'JUSTUP_SESSION_TTL_MS', in: ['api.env'], type: 'integer', fallback: '604800000', about: 'How long a session lasts.' },
  { name: 'JUSTUP_ACCOUNT_TTL_MS', in: ['api.env'], fallback: 'none', about: 'How long a new account lasts.' },
  { name: 'JUSTUP_ACCOUNT_EXPIRES_AT', in: ['api.env'], fallback: 'none', about: 'When new accounts end, in milliseconds since 1970.' },
  { name: 'JUSTUP_EMAIL_VERIFICATION_ENABLED', in: ['api.env', 'runner.json:emailVerification.enabled'], type: 'boolean', about: 'Whether codes confirm email addresses.' },
  { name: 'JUSTUP_EMAIL_VERIFICATION_KEY', in: ['runner.json:emailVerification.verificationKey'], secret: true, when: EMAIL, pattern: LONG_SECRET, about: 'At least 32 random characters that sign the codes. The database is bound to the first value.' },
  { name: 'JUSTUP_EMAIL_RESEND_API_KEY', in: ['runner.json:emailVerification.apiKey'], secret: true, when: EMAIL, pattern: /^[\x21-\x7e]{8,512}$/u, about: 'The Resend sending key.' },
  { name: 'JUSTUP_EMAIL_MAX_DAILY', in: ['runner.json:emailVerification.maxDaily'], type: 'integer', when: EMAIL, about: 'The most code mails a day, up to 10.' },
  { name: 'JUSTUP_EMAIL_MAX_MONTHLY', in: ['runner.json:emailVerification.maxMonthly'], type: 'integer', when: EMAIL, about: 'The most code mails a month, up to 100.' },
  // Billing
  { name: 'JUSTUP_STRIPE_TEST_BILLING_ENABLED', in: ['api.env', 'runner.json:stripeBilling.enabled'], type: 'boolean', about: 'Whether Stripe test billing is on.' },
  { name: 'JUSTUP_STRIPE_TEST_ACCOUNT_ID', in: ['api.env', 'runner.json:stripeBilling.accountId'], when: STRIPE, pattern: /^acct_[A-Za-z0-9]{1,128}$/u, about: 'The Stripe account (`acct_…`).' },
  { name: 'JUSTUP_STRIPE_TEST_OFFERS', in: ['api.env', 'runner.json:stripeBilling.offers'], type: 'json', when: STRIPE, about: 'The two prices ([form](../../docs/account-billing.md)).' },
  { name: 'JUSTUP_STRIPE_TEST_PORTAL_CONFIGURATION_ID', in: ['api.env', 'runner.json:stripeBilling.portalConfigurationId'], when: STRIPE, pattern: /^bpc_[A-Za-z0-9]{1,128}$/u, about: 'The customer portal configuration (`bpc_…`).' },
  { name: 'JUSTUP_STRIPE_TEST_WEBHOOK_SECRET', in: ['api.env'], secret: true, when: STRIPE, pattern: /^whsec_[A-Za-z0-9_]{16,256}$/u, about: 'The signing secret of the webhook endpoint (`whsec_…`).' },
  { name: 'JUSTUP_STRIPE_TEST_API_KEY', in: ['runner.json:stripeBilling.apiKey'], secret: true, when: STRIPE, pattern: /^rk_test_[A-Za-z0-9_]{1,256}$/u, about: 'The restricted Stripe key (`rk_test_…`).' },
  // What the runner does
  { name: 'JUSTUP_CLAUDE_ENABLED', in: ['runner.json:anthropic'], type: 'boolean', on: { client: 'live' }, about: 'Whether Claude reads searches. Without it search is closed.' },
  { name: 'JUSTUP_COMPANY_RESEARCH_ENABLED', in: ['runner.json:harness'], type: 'boolean', on: { client: 'claude-code', executable: '/srv/justup_preview/claude/claude' }, about: 'Whether Claude Code looks up requested companies.' },
  { name: 'JUSTUP_HIRING_WIRE_ENABLED', in: ['runner.json:hiringWire.enabled'], type: 'boolean', needs: 'JUSTUP_CLAUDE_ENABLED', about: 'Whether the weekly Hiring Wire is written.' },
  { name: 'JUSTUP_AI_FILTER_ENABLED', in: ['runner.json:jev'], type: 'boolean', on: { client: 'live' }, about: 'Whether JEV filters results.' },
  { name: 'ANTHROPIC_API_KEY', in: ['runner.env'], secret: true, when: ['JUSTUP_CLAUDE_ENABLED', 'JUSTUP_COMPANY_RESEARCH_ENABLED'], pattern: /^[\x21-\x7e]{20,}$/u, about: 'The Claude API key.' },
  { name: 'TYPESAFE_API_KEY', in: ['runner.env'], secret: true, when: ['JUSTUP_AI_FILTER_ENABLED'], pattern: /^[\x21-\x7e]{8,}$/u, about: 'The JEV key.' },
  // Spending, in billionths of a US dollar
  claude('MONTHLY', '40000000000', 'Claude, a month. At most 45 USD.'),
  claude('DAILY', '1300000000', 'Claude, a day.'),
  claude('VISITOR_DAILY', '50000000', 'Claude, a day for one visitor.'),
  claude('ACCOUNT_DAILY', '250000000', 'Claude, a day for one account.'),
  claude('VISITOR_POOL_DAILY', '500000000', 'Claude, a day for all visitors together.'),
  claude('SEARCH_DAILY', '1000000000', 'Claude, a day for searches.'),
  claude('WIRE_DAILY', '500000000', 'Claude, a day for the Hiring Wire.'),
  claude('COMPANY_DAILY', '600000000', 'Claude, a day for company research.'),
  { name: 'JUSTUP_ANTHROPIC_SEARCH_MODEL', in: ['api.env', 'runner.env'], fallback: 'claude-haiku-5-5', about: 'The model that reads searches.' },
  { name: 'JUSTUP_ANTHROPIC_WIRE_MODEL', in: ['api.env', 'runner.env'], fallback: 'claude-haiku-5-5', about: 'The model that writes the Hiring Wire.' },
  jev('MONTHLY', '4500000000', 'JEV, a month.'),
  jev('DAILY', '500000000', 'JEV, a day.'),
  jev('VISITOR_DAILY', '50000000', 'JEV, a day for one visitor.'),
  jev('ACCOUNT_DAILY', '250000000', 'JEV, a day for one account.'),
  // Jobs
  { name: 'JUSTUP_SWEEP_TTL_MS', in: ['api.env', 'runner.json:sweepTtlMs'], type: 'integer', fallback: '10800000', about: 'The age of the last ingest at which listings pause.' },
  { name: 'JUSTUP_SOURCE_TTL_MS', in: ['api.env', 'runner.json:sourceTtlMs'], type: 'integer', fallback: '43200000', about: 'The age of the newest source observation at which listings pause.' },
  ingest('KEY_URL', 'https://jseek.co/api/typesense-key', 'Where the ingest gets its public search key.'),
  ingest('SEARCH_ORIGIN', 'https://typesense.colophon-group.org', 'The search service of the job source.'),
  ingest('ASSET_ORIGIN', 'https://jobseek-assets.colophon-group.org', 'The origin of the job descriptions.'),
  ingest('BODY_BUDGET_BYTES', 67_108_864, 'The most description bytes one run reads.'),
  ingest('MAX_BODY_REQUESTS', 10_000, 'The most descriptions one run asks for.'),
  ingest('SEARCH_REQUESTS_PER_MINUTE', 120, 'The request rate to the search service.'),
  ingest('ASSET_REQUESTS_PER_MINUTE', 480, 'The request rate to the asset origin.'),
  ingest('DEADLINE_MS', 2_400_000, 'When a run ends itself.'),
  // Tunnel
  { name: 'TUNNEL_TOKEN', in: ['tunnel.env'], secret: true, pattern: /^[A-Za-z0-9+/=_-]{20,}$/u, about: 'The connector token of the Cloudflare tunnel.' },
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
