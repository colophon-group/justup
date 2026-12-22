// Role families of a company report: Jobseek's occupation domains by slug (server/occupation-domains.mjs).
import type { MessageKey } from '../../i18n/messages.ts';

const labels: Record<string, MessageKey> = {
  'software-engineering': 'Software Engineering',
  'data-ai': 'Data & AI',
  'infrastructure-security': 'Infrastructure & Security',
  'product-design': 'Product & Design',
  'management-consulting': 'Management & Consulting',
  'sales-customer': 'Sales & Customer',
  'corporate-functions': 'Corporate Functions',
  'operations-facilities': 'Operations & Facilities',
  'healthcare': 'Healthcare',
};
/** The message key of a domain's label; null for a slug this table does not have. */
export function occupationDomainLabel(slug: string): MessageKey | null {
  return Object.hasOwn(labels, slug) ? labels[slug]! : null;
}
