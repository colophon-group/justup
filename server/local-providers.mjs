// Deterministic stand-ins for search interpretation, job descriptions, the mail provider and the person check. The
// local run (scripts/local.mjs), its seed, the assembled browser runtime and the
// fake model client (server/model-fake.mjs) use them; the deployed runner
// composes the real providers. Company research has its own fake
// (server/harness-fake.mjs).
import { createHash } from 'node:crypto';
import { placeName } from './places.mjs';

const FILTERS = ['companyInclude', 'companyExclude', 'titleAny', 'locations', 'workplaces', 'employmentTypes', 'postingLanguages', 'seniority'];
const REASON = 'Synthetic title evidence.';
// Recognized words in a query. Everything else falls back to the engineering interpretation.
const ROLES = [
  { pattern: /\bdesign/iu, title: 'Design', text: 'Designer', terms: ['designer'] },
  { pattern: /\bdata\b|\banalyst/iu, title: 'Data', text: 'Data roles', terms: ['data', 'analyst'] },
  { pattern: /\bproduct\b/iu, title: 'Product', text: 'Product manager', terms: ['product'] },
  { pattern: /\bnurs/iu, title: 'Nursing', text: 'Nurse', terms: ['nurse'] },
  { pattern: /\baccount(?:ant|ing)/iu, title: 'Accounting', text: 'Accountant', terms: ['accountant'] },
  { pattern: /\bsales\b/iu, title: 'Sales', text: 'Sales', terms: ['sales'] },
  { pattern: /\bmarketing\b/iu, title: 'Marketing', text: 'Marketing', terms: ['marketing'] },
  { pattern: /\bsupport\b/iu, title: 'Support', text: 'Customer support', terms: ['support'] },
  { pattern: /\blogistic|\bwarehouse/iu, title: 'Logistics', text: 'Logistics', terms: ['logistics', 'warehouse'] },
  { pattern: /\bengineer/iu, title: 'Engineering', text: 'Engineer', terms: ['engineer'] },
];
const PLACES = [
  [/\bz(?:ü|u|ue)rich\b|\bswitzerland\b|\bschweiz\b|\bsuisse\b/iu, 'Switzerland'],
  [/\bberlin\b|\bmunich\b|\bgermany\b|\bdeutschland\b/iu, 'Germany'],
  [/\bparis\b|\blyon\b|\bfrance\b/iu, 'France'],
  [/\bmilan\b|\bmilano\b|\bital(?:y|ia)\b/iu, 'Italy'],
  [/\bmadrid\b|\bbarcelona\b|\bspain\b|\bespaña\b/iu, 'Spain'],
  [/\blondon\b|\bunited kingdom\b|\buk\b/iu, 'United Kingdom'],
  [/\bamsterdam\b|\bnetherlands\b/iu, 'Netherlands'],
  [/\bnew york\b|\bunited states\b|\busa\b/iu, 'United States'],
  [/\bstockholm\b|\bsweden\b|\bsverige\b/iu, 'Sweden'],
];
const FALLBACK = ROLES.at(-1);

// A canned search interpretation: one recognized role (or engineering), plus
// recognized countries, remote work and a "mentioning …" description condition. The same text always gives the same result.
export function localInterpretation({ query = '' } = {}) {
  const role = ROLES.find(item => item.pattern.test(query)) ?? FALLBACK;
  const places = PLACES.filter(([pattern]) => pattern.test(query)).map(([, country]) => country);
  const remote = /\bremote\b/iu.test(query);
  const filters = { ...Object.fromEntries(FILTERS.map(key => [key, null])), titleAny: role.terms };
  const requirements = [{ id: 'role', text: role.text, handling: 'primary', reason: REASON, bindings: [{ field: 'titleAny', values: role.terms }], companyReference: null }];
  if (places.length) {
    filters.locations = places;
    requirements.push({ id: 'place', text: places.join(', '), handling: 'primary', reason: 'Synthetic location evidence.', bindings: [{ field: 'locations', values: places }], companyReference: null });
  }
  if (remote) {
    filters.workplaces = ['remote'];
    requirements.push({ id: 'remote', text: 'Remote', handling: 'primary', reason: 'Synthetic workplace evidence.', bindings: [{ field: 'workplaces', values: ['remote'] }], companyReference: null });
  }
  // "mentioning …" becomes the AI filter's condition, answered by the fake JEV client.
  const mention = /\bmention(?:s|ing)?\s+(.{3,200})$/iu.exec(query.trim())?.[1];
  const residualAi = mention ? { condition: mention, requirementIds: ['mention'] } : null;
  if (mention) requirements.push({ id: 'mention', text: `Mentions ${mention}`, handling: 'ai', reason: 'Synthetic description condition.', bindings: [], companyReference: null });
  const title = [role.title, places.length ? `in ${places.join(', ')}` : null, remote ? '(remote)' : null].filter(Boolean).join(' ');
  return { title, configuration: { schemaVersion: 1, filters, residualAi }, requirements };
}

// The description of a seeded posting, for the AI filter.
export function localDescription(job) {
  const [place] = job.locations;
  return `${job.companyName} is hiring a ${job.title} in ${placeName(place)} (${place.workplace}). This is a synthetic posting `
    + 'created for the local Justup run. You will work with a small team, own a clear area of responsibility and help us '
    + `improve how we serve our customers. Requirements: ${job.experience.min > 2 ? 'several years' : 'some'} of relevant experience and good communication.`;
}

// The sign-in mail client: prints the message instead of sending it.
export function createConsoleMailClient({ write = line => console.log(line) } = {}) {
  return {
    async sendCode({ email, code, purpose, locale }) {
      const label = purpose === 'sign_in' ? 'sign-in' : purpose === 'change_address' ? 'address change' : 'account deletion';
      write(`[local mail] To ${email} (${locale}): your Justup ${label} code is ${code}`);
      return { sent: true };
    },
    async sendNotice({ email, subject, text }) {
      write(`[local mail] To ${email}: ${subject}\n${text}`);
      return { sent: true };
    },
  };
}

// Cloudflare's published test key of a widget that lets everyone through, and the token it gives.
export const TEST_SITE_KEY = '1x00000000000000000000AA', TEST_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
// Stands in for the frontend Worker, which asks Cloudflare whether a person wants a sign-in code. The page runs the real
// widget with the test key.
export function localPersonCheck() {
  return { siteKey: TEST_SITE_KEY, answer: (token, hostname) => ({ token: createHash('sha256').update(token).digest('base64url'), success: token === TEST_TOKEN, hostname, action: 'sign_in_code' }) };
}
