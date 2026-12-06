// Posting origin admission: a swept posting is admitted only when it is the
// employer's own posting. Read docs/job-data.md#posting-origin before changing
// the rule or the lists in server/origin/.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const LISTS = ['repost-hosts.txt', 'intermediary-hosts.txt', 'intermediary-companies.txt'];
const texts = LISTS.map((name) => readFileSync(new URL(`./origin/${name}`, import.meta.url), 'utf8'));
const entries = (text) => new Set(text.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')));
const [REPOST_HOSTS, INTERMEDIARY_HOSTS, INTERMEDIARY_COMPANIES] = texts.map(entries);

// The version changes whenever a list changes, so a coverage claim is never
// made for a sweep admitted under different lists.
export const ORIGIN_POLICY_VERSION = `origin-${createHash('sha256').update(texts.join('\0')).digest('hex').slice(0, 12)}`;
export const ORIGIN_REASONS = Object.freeze(['unknown_company', 'repost', 'intermediary', 'unclassified']);

const onHost = (host, hosts) => [...hosts].some((entry) => host === entry || host.endsWith(`.${entry}`));
function sourceHost(value) {
  try { return new URL(value).hostname.toLowerCase().replace(/\.$/u, '') || null; } catch { return null; }
}

// `direct`, or the reason a posting is rejected. `document` holds the posting's
// allowlisted source fields; `company` is its row from the source's company
// index ({id, slug}), or undefined when the index has none. A posting that
// cannot be classified is rejected.
export function admitOrigin(document, company) {
  if (!company || typeof company.slug !== 'string' || !company.slug || company.id !== document?.company_id
      || company.slug !== document.company_slug) return 'unknown_company';
  const host = sourceHost(document.source_url);
  if (!host) return 'unclassified';
  if (onHost(host, REPOST_HOSTS)) return 'repost';
  if (onHost(host, INTERMEDIARY_HOSTS) || INTERMEDIARY_COMPANIES.has(company.slug)) return 'intermediary';
  return 'direct';
}
