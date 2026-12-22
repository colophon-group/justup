// Compares the privacy and usage notices a site serves with those of a release, and reads whether its sign-in is closed.
// site.mjs uses both; deploy/host/README.md has the steps around them.
import { digest } from '../../scripts/frontend-prepare.mjs';
import { POLICY_LOCALES } from '../../server/policies.mjs';
import { noticePath } from '../../server/policy-proof.mjs';

const NOTICE_LIMIT = 256 * 1024;

// One line per notice that is missing or has another text. `proof` is the release's policy-proof.json, `read` a siteReader.
export async function differingNotices({ locales }, read) {
  const problems = [];
  for (const locale of POLICY_LOCALES) for (const kind of ['privacy', 'usage']) {
    const path = noticePath(kind, locale);
    try {
      const page = await read(`/${path}`, { limit: NOTICE_LIMIT });
      if (digest(new Uint8Array(await page.arrayBuffer())) !== locales[locale][`${kind}Sha256`]) problems.push(`${path}: the site serves another text`);
    } catch (error) { problems.push(`${path}: ${error.message.split('\n')[0]}`); }
  }
  return problems;
}

// What the site serves now, as one digest per notice; null where it serves none.
export function servedNotices(read) {
  return Promise.all(POLICY_LOCALES.flatMap(locale => ['privacy', 'usage'].map(async kind => {
    try { return digest(new Uint8Array(await (await read(`/${noticePath(kind, locale)}`, { limit: NOTICE_LIMIT })).arrayBuffer())); } catch { return null; }
  })));
}
export const sameNotices = (before, after) => before.every((notice, index) => notice !== null && notice === after[index]);

// 'open', 'closed' or 'unknown'. Only the API itself can say that sign-in is closed: the Worker also answers for an API
// that restarts and is open again a moment later.
export async function signIn(read) {
  try {
    const { open } = await (await read('/api/v1/version')).json();
    return open === true ? 'open' : open === false ? 'closed' : 'unknown';
  } catch { return 'unknown'; }
}
