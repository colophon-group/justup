// Posting-origin admission against the reviewed lists in server/origin/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { admitOrigin, ORIGIN_POLICY_VERSION, ORIGIN_REASONS } from './posting-origin.mjs';

const company = { id: 'company-1', slug: 'example' };
const posting = (fields = {}) => ({ id: 'job-1', company_id: 'company-1', company_slug: 'example',
  source_url: 'https://careers.example.com/jobs/1', ...fields });

test('an employer posting from a known company is admitted', () => {
  assert.equal(admitOrigin(posting(), company), 'direct');
  assert.equal(admitOrigin(posting({ source_url: 'https://boards.greenhouse.io/example/jobs/1' }), company), 'direct');
});

test('each rejection reason', () => {
  assert.equal(admitOrigin(posting(), undefined), 'unknown_company');
  assert.equal(admitOrigin(posting(), { id: 'company-1' }), 'unknown_company');
  assert.equal(admitOrigin(posting(), { id: 'company-2', slug: 'example' }), 'unknown_company');
  assert.equal(admitOrigin(posting({ company_slug: 'renamed' }), company), 'unknown_company');
  assert.equal(admitOrigin(posting({ source_url: 'not a url' }), company), 'unclassified');
  assert.equal(admitOrigin(posting({ source_url: undefined }), company), 'unclassified');
  assert.equal(admitOrigin(posting({ source_url: 'https://www.linkedin.com/jobs/view/1' }), company), 'repost');
  assert.equal(admitOrigin(posting({ source_url: 'https://LINKEDIN.com./jobs/view/1' }), company), 'repost');
  assert.equal(admitOrigin(posting({ source_url: 'https://au.seek.com/job/1' }), company), 'repost');
  assert.equal(admitOrigin(posting({ source_url: 'https://careers.technicalstaffingresources.com/job/1' }), company), 'intermediary');
  assert.equal(admitOrigin(posting({ source_url: 'https://acme.talentnet.community/job/1' }), company), 'intermediary');
  assert.equal(admitOrigin(posting({ company_slug: 'hays' }), { id: 'company-1', slug: 'hays' }), 'intermediary');
});

test('a host matches a list entry or its subdomains, not a lookalike', () => {
  assert.equal(admitOrigin(posting({ source_url: 'https://notlinkedin.com/jobs/1' }), company), 'direct');
  assert.equal(admitOrigin(posting({ source_url: 'https://linkedin.com.example.org/jobs/1' }), company), 'direct');
});

test('the lists are plain host and slug entries, and the version follows their content', () => {
  for (const name of ['repost-hosts.txt', 'intermediary-hosts.txt', 'intermediary-companies.txt']) {
    const entries = readFileSync(new URL(`./origin/${name}`, import.meta.url), 'utf8').split('\n')
      .map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    assert.ok(entries.length > 0, name);
    assert.equal(new Set(entries).size, entries.length, `${name} has duplicates`);
    for (const entry of entries) assert.match(entry, name.endsWith('companies.txt') ? /^[a-z0-9]+(?:-[a-z0-9]+)*$/u : /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u, entry);
  }
  assert.match(ORIGIN_POLICY_VERSION, /^origin-[0-9a-f]{12}$/u);
  assert.deepEqual(ORIGIN_REASONS, ['unknown_company', 'repost', 'intermediary', 'unclassified']);
});
