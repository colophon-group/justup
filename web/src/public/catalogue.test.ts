import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCompanyCataloguePage } from '../api/decode.ts';
test('a public company page has an explicit, bounded continuation, no repeated company and totals over all pages', () => {
  const company = { id: 'public', name: 'Public company' }, page = { items: [company], nextCursor: null, total: 1, monitoring: 0 };
  assert.deepEqual(decodeCompanyCataloguePage(page), page);
  const partial = { ...page, nextCursor: 'signed-public-cursor', total: 6414, monitoring: 120 };
  assert.deepEqual(decodeCompanyCataloguePage(partial), partial);
  for (const invalid of [{ nextCursor: undefined }, { items: [], nextCursor: 'cursor' }, { items: [company, company], total: 2 }, { total: 0 }, { total: undefined }, { total: 1.5 }, { monitoring: -1 }, { monitoring: undefined },
    { items: Array.from({ length: 51 }, (_, i) => ({ id: String(i), name: 'Company' })), total: 51 }]) assert.throws(() => decodeCompanyCataloguePage({ ...page, ...invalid }));
});
