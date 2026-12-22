// Which versions of the Terms each account has accepted, and the exact notices that were shown.
// Read when changing sign-in, buying Plus or the policy identities.
import { POLICY_LOCALES, policyScopes } from './policies.mjs';
import { problem } from './store.mjs';

// Statements are prepared at use: billing is composed before auth creates auth_accounts.
export function createTermsAcceptance({ db, config = {}, now = Date.now }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_terms_acceptances (
      account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
      accepted_at INTEGER NOT NULL,
      usage_version TEXT NOT NULL CHECK(length(usage_version) BETWEEN 1 AND 100),
      locale TEXT NOT NULL CHECK(locale IN ('en','de','fr','it','es')),
      reviewed_locale TEXT NOT NULL CHECK(reviewed_locale IN ('en','de','fr','it','es')),
      adult_and_capable INTEGER NOT NULL CHECK(adult_and_capable = 1),
      policy_scope_json TEXT NOT NULL CHECK(length(policy_scope_json) <= 4096),
      PRIMARY KEY (account_id, usage_version)
    ) STRICT;
  `);
  /** Checks a browser's declaration. Returns the exact notices it refers to, or null when it names another version than the current one. */
  function declared(declaration) {
    if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)
        || Object.keys(declaration).sort().join(',') !== 'adultAndCapable,locale,usageVersion'
        || declaration.adultAndCapable !== true || !POLICY_LOCALES.includes(declaration.locale)
        || typeof declaration.usageVersion !== 'string') throw problem('invalid_input', 400);
    // policyScopes returns only allowlisted notice metadata and exact asset
    // identities. Never copy runtime configuration or browser-provided hashes.
    const scope = policyScopes(config)[declaration.locale];
    if (!scope.reviewed) throw problem('policy_unavailable', 503);
    return declaration.usageVersion === scope.version ? JSON.stringify(scope) : null;
  }
  /** Whether these are still the current notices: the same version and the same texts, whichever release serves them. */
  function current(notices) {
    const shown = JSON.parse(notices), scope = policyScopes(config)[shown.locale];
    return scope.reviewed && ['version', 'privacySha256', 'usageSha256'].every(name => scope.assetProof[name] === shown.assetProof[name]);
  }
  /** Records an acceptance inside the caller's transaction. The first one of a version stays as it is. */
  function record(accountId, notices) {
    const scope = JSON.parse(notices);
    db.prepare(`INSERT INTO auth_terms_acceptances
      (account_id, accepted_at, usage_version, locale, reviewed_locale, adult_and_capable, policy_scope_json)
      VALUES (?, ?, ?, ?, ?, 1, ?) ON CONFLICT (account_id, usage_version) DO NOTHING`).run(accountId, now(), scope.version, scope.locale, scope.reviewedLocale, notices);
  }
  /** Whether the account has accepted a version that is current, in any language. */
  function accepted(accountId) {
    const valid = new Set(Object.values(policyScopes(config)).filter(scope => scope.reviewed).map(scope => scope.version));
    return db.prepare('SELECT usage_version FROM auth_terms_acceptances WHERE account_id = ?').all(accountId).some(row => valid.has(row.usage_version));
  }
  const remove = accountId => db.prepare('DELETE FROM auth_terms_acceptances WHERE account_id = ?').run(accountId);
  return { declared, current, record, accepted, remove };
}
