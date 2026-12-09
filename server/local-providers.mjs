// Deterministic stand-ins for the model broker, the Wire editorial model and the
// mail provider. The local run (scripts/local.mjs), its seed and the assembled
// browser runtime use them; the deployed runner composes the real providers.
import { WIRE_PROFILE } from './hiring-wire-editorial.mjs';

const FILTERS = ['companyInclude', 'companyExclude', 'titleAny', 'bodyAll', 'bodyNone', 'locations', 'workplaces', 'employmentTypes', 'postingLanguages', 'seniority'];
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

const slug = value => value.normalize('NFKD').replace(/[̀-ͯ]/gu, '').toLowerCase()
  .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40).replace(/-+$/u, '') || 'company';

// A canned company resolution: the typed name on an example.com host.
export function localCompanyResolution({ input = '' } = {}) {
  const host = `${slug(input)}.example.com`;
  return { data: { status: 'candidate', clarification: null, candidate: { name: input.trim().slice(0, 200), domain: host,
    websiteUrl: `https://${host}/`, evidenceUrls: [`https://${host}/careers`] } }, evidenceVerified: true };
}

// The queue's model interface (search interpretation and company resolution).
export function createLocalModel() {
  return {
    available: kind => kind === 'search_intent' || kind === 'company_resolution',
    interpretIntent: async input => localInterpretation(input),
    resolveCompany: async input => localCompanyResolution(input),
  };
}

// The Wire editorial transport: selects up to six facts with the most current activity.
export function createLocalWireTransport() {
  let executions = 0;
  return {
    qualified: descriptor => descriptor?.profile === WIRE_PROFILE,
    executionId: () => `local-wire-${++executions}`,
    step: async ({ context }) => ({ type: 'final', data: { snapshotId: context.snapshot.id,
      items: [...context.facts].sort((a, b) => b.current - a.current || a.id.localeCompare(b.id)).slice(0, 6)
        .map(fact => ({ factId: fact.id, angle: 'counts' })) } }),
  };
}

// The verification mail client: prints the message instead of sending it.
export function createConsoleMailClient({ write = line => console.log(line) } = {}) {
  return {
    async sendVerification({ email, code, locale }) {
      write(`[local mail] To ${email} (${locale}): your Justup verification code is ${code}`);
      return { sent: true };
    },
  };
}
