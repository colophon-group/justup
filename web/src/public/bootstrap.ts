import type { Company, CompanyReport } from '../api/types.ts';
import type { InterfaceLocale } from '../i18n/locales.ts';
import type { Route } from '../app/useRoute.ts';
export interface PublicBootstrap {
  route: Route;
  explicitLocale?: InterfaceLocale;
  renderedAt: string;
  companies?: Company[];
  catalogue?: { query: string; nextCursor: string | null; cursor: string | null; total: number; monitoring: number };
  company?: Company;
  companyReport?: CompanyReport;
  outcome: 'ready' | 'not-found' | 'unavailable';
}
