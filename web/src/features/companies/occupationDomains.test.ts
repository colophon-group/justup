import test from 'node:test';
import assert from 'node:assert/strict';
import { messages, translate } from '../../i18n/messages.ts';
import { occupationDomainLabel } from './occupationDomains.ts';
// @ts-expect-error The server's untyped domain table is what the browser has to cover.
import { OCCUPATION_DOMAINS } from '../../../../server/occupation-domains.mjs';

test('every domain the server can send has a label in the five interface languages', () => {
  const domains = OCCUPATION_DOMAINS as { id: string; name: string }[];
  assert.equal(domains.length, 9);
  for (const { id, name } of domains) {
    const label = occupationDomainLabel(id);
    assert.ok(label, id);
    assert.equal(translate('en', label), name);
    assert.equal(messages[label].length, 4);
  }
  assert.equal(translate('de', occupationDomainLabel('data-ai')!), 'Daten & KI');
});
test('a slug without a label has none, inherited property names included', () => {
  for (const slug of ['unknown-domain', 'constructor']) assert.equal(occupationDomainLabel(slug), null);
});
