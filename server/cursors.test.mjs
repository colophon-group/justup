import test from 'node:test';
import assert from 'node:assert/strict';
import { createCursors } from './cursors.mjs';

const SECRET = 'x'.repeat(32), INVALID = { code: 'invalid_cursor', status: 400 }, STALE = { code: 'stale_cursor', status: 409 };
const scope = { owner: 'alice', access: 'guest', search: 's', revision: 1 }, position = { first: 1_700_000_000_000, id: 'a' };

test('a cursor returns its position for its own kind and scope only', () => {
  const cursors = createCursors({ secret: SECRET, now: () => 1000 }), cursor = cursors.issue('search', scope, position);
  assert.deepEqual(cursors.read(cursor, 'search', { ...scope }), { position, createdAt: 1000 });
  assert.throws(() => cursors.read(cursor, 'jobs', scope), INVALID);
  for (const other of [{ owner: 'bob' }, { access: 'account' }, { search: 't' }, { revision: 2 }]) assert.throws(() => cursors.read(cursor, 'search', { ...scope, ...other }), STALE);
  assert.throws(() => createCursors({ secret: 'y'.repeat(32), now: () => 1000 }).read(cursor, 'search', scope), INVALID);
  assert.doesNotMatch(Buffer.from(cursor.split('.')[0], 'base64url').toString(), /alice/u);
});

test('a changed or malformed cursor is invalid', () => {
  const cursors = createCursors({ secret: SECRET }), cursor = cursors.issue('search', scope, position), [data, signature] = cursor.split('.');
  const forged = Buffer.from(Buffer.from(data, 'base64url').toString().replace('"a"', '"b"')).toString('base64url');
  assert.notEqual(forged, data);
  for (const bad of [`${cursor}x`, `${cursor}.`, `${forged}.${signature}`, data, `.${signature}`, '', '.', 'x'.repeat(2049), 7, null, {}]) assert.throws(() => cursors.read(bad, 'search', scope), INVALID, String(bad));
});

test('the age counts from the first page', () => {
  let at = 1000; const cursors = createCursors({ secret: SECRET, now: () => at, ttlMs: 100 });
  const first = cursors.issue('search', scope, position); at = 1099;
  const { createdAt } = cursors.read(first, 'search', scope), second = cursors.issue('search', scope, position, createdAt);
  at = 1100; for (const cursor of [first, second]) assert.throws(() => cursors.read(cursor, 'search', scope), STALE);
  at = 999; assert.throws(() => cursors.read(first, 'search', scope), STALE);
});

test('a short or missing secret is refused', () => { for (const secret of [undefined, '', 'x'.repeat(31)]) assert.throws(() => createCursors({ secret }), TypeError); });
