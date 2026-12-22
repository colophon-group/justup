// Jobseek's occupation domains, the role families of a company report, by Jobseek occupation ID.
// The IDs come from Jobseek's public `occupation` search collection; its registry assigns each one a domain.
// An ID that is not listed has no family.
const DOMAINS = {
  'software-engineering': { name: 'Software Engineering', occupations: {
    1: 'software-engineer', 2: 'frontend-developer', 3: 'backend-developer', 4: 'fullstack-developer',
    5: 'mobile-developer', 6: 'devops-engineer', 16: 'qa-engineer', 38: 'research-engineer',
    39: 'embedded-engineer', 40: 'game-developer', 42: 'release-engineer', 85: 'ai-engineer',
    36140: 'site-reliability-engineer', 36141: 'platform-engineer', 36142: 'cloud-engineer',
    36148: 'firmware-engineer', 36149: 'hardware-engineer', 36150: 'asic-engineer', 36151: 'sdet',
    36159: 'robotics-engineer', 36161: 'performance-engineer', 36162: 'product-engineer',
  } },
  'data-ai': { name: 'Data & AI', occupations: {
    7: 'data-engineer', 8: 'data-scientist', 9: 'data-analyst', 101: 'data-annotator', 381: 'ml-engineer',
    36143: 'analytics-engineer', 36144: 'mlops-engineer', 36145: 'computer-vision-engineer', 36146: 'nlp-engineer',
    36153: 'data-architect', 36155: 'research-scientist', 36156: 'applied-scientist', 36157: 'quantitative-analyst',
    36158: 'bioinformatician', 36164: 'geospatial-analyst',
  } },
  'infrastructure-security': { name: 'Infrastructure & Security', occupations: {
    17: 'security-engineer', 18: 'solutions-architect', 19: 'database-administrator', 20: 'network-engineer',
    21: 'systems-administrator', 36147: 'application-security-engineer', 36152: 'cloud-architect',
    36163: 'cybersecurity-analyst',
  } },
  'product-design': { name: 'Product & Design', occupations: {
    10: 'product-manager', 13: 'designer', 14: 'ux-researcher', 15: 'technical-writer', 36160: 'developer-advocate',
  } },
  'management-consulting': { name: 'Management & Consulting', occupations: {
    11: 'project-manager', 12: 'engineering-manager', 22: 'business-analyst', 23: 'scrum-master', 37: 'consultant',
    41: 'technical-program-manager', 36154: 'tech-lead',
  } },
  'sales-customer': { name: 'Sales & Customer', occupations: {
    24: 'sales-engineer', 25: 'customer-success-manager', 26: 'support-engineer', 36: 'account-executive',
    105: 'sales-manager', 106: 'customer-engineer',
  } },
  'corporate-functions': { name: 'Corporate Functions', occupations: {
    27: 'marketing-manager', 28: 'content-strategist', 29: 'hr-manager', 30: 'recruiter', 31: 'finance-manager',
    32: 'legal-counsel', 33: 'compliance-officer', 35: 'executive-assistant', 90: 'auditor', 91: 'tax-advisor',
    96: 'accountant', 99: 'risk-manager',
  } },
  'operations-facilities': { name: 'Operations & Facilities', occupations: {
    34: 'operations-manager', 86: 'data-center-technician', 87: 'data-center-manager', 88: 'maintenance-technician',
    89: 'ehs-specialist', 93: 'construction-manager', 94: 'electrical-engineer', 95: 'mechanical-engineer',
    97: 'supply-chain-manager', 98: 'facilities-manager', 100: 'loss-prevention-specialist',
    102: 'automation-engineer', 103: 'warehouse-associate', 107: 'quality-manager',
  } },
  'healthcare': { name: 'Healthcare', occupations: {
    92: 'pharmacist', 104: 'medical-representative',
  } },
};
/** Every domain as `{id,name}`: its slug and English name. */
export const OCCUPATION_DOMAINS = Object.freeze(Object.entries(DOMAINS).map(([id, { name }]) => Object.freeze({ id, name })));
const byOccupation = new Map(OCCUPATION_DOMAINS.flatMap(domain => Object.keys(DOMAINS[domain.id].occupations).map(id => [id, domain])));
/** The domain of a stored occupation ID, or null for one that is not listed. */
export const occupationDomain = id => byOccupation.get(id) ?? null;
