import test from 'node:test';
import assert from 'node:assert/strict';
import { OCCUPATION_DOMAINS, occupationDomain } from './occupation-domains.mjs';

test('an occupation ID resolves to its domain and an unlisted one to none', () => {
  assert.equal(OCCUPATION_DOMAINS.length, 9);
  assert.deepEqual(occupationDomain('8'), { id: 'data-ai', name: 'Data & AI' });
  assert.deepEqual(occupationDomain('36140'), { id: 'software-engineering', name: 'Software Engineering' });
  for (const id of ['0', '999999', 'data-scientist', 'constructor', undefined]) assert.equal(occupationDomain(id), null);
});
