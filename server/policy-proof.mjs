// The hashes that tie the served privacy and usage notices to an approval. The release build and the local run make
// them; the API only checks them (policies.mjs) and never imports this file.
import { createHash } from 'node:crypto';
import { POLICY_LOCALES } from './policies.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const meta = (page, name) => new RegExp(`<meta name="justup-policy-${name}" content="([A-Za-z0-9_.:-]{1,100})">`, 'u').exec(page)?.[1];

export const noticePath = (kind, locale) => `${kind}${locale === 'en' ? '' : `.${locale}`}.html`;

// read(path) returns the text of a notice as it is served. The version is the one the page itself shows.
// noticesSha256 names the text of all notices: it stays the same from release to release until one of them changes.
export async function describeNotices(read) {
  const locales = {}, hashes = [];
  for (const locale of POLICY_LOCALES) {
    const entry = locales[locale] = {};
    for (const kind of ['privacy', 'usage']) {
      const path = noticePath(kind, locale), page = await read(path), version = meta(page, 'version');
      if (!version || meta(page, 'reviewed') !== 'true') throw new Error(`Not an approved notice with a version: ${path}`);
      if ((entry.version ??= version) !== version) throw new Error(`The notices in one language have different versions: ${path}`);
      entry[`${kind}Sha256`] = sha256(page);
      hashes.push(`${path} ${entry[`${kind}Sha256`]}\n`);
    }
  }
  return { noticesSha256: sha256(hashes.join('')), locales };
}
