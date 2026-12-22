import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from './rate-limit.mjs';

const limited = { code: 'rate_limit', status: 429 };

test('a check counts nothing, and a use can take all that is left', () => {
  const limit = createRateLimiter({ ceilings: { code: 2 }, now: () => 0 });
  for (let index = 0; index < 5; index++) limit.check('a', 'code');
  assert.equal(limit('a', 'code'), 1); limit('a', 'code', { all: true });
  assert.throws(() => limit.check('a', 'code'), limited); assert.throws(() => limit('a', 'code'), limited);
});

test('a full table admits new networks and forgets the oldest first', () => {
  const limit = createRateLimiter({ ceilings: { auth: 1 }, maxEntries: 3, now: () => 0 });
  for (const network of ['a', 'b', 'c']) limit(network, 'auth');
  for (const network of ['a', 'b', 'c']) assert.throws(() => limit(network, 'auth'), limited);
  limit('new', 'auth');
  assert.throws(() => limit('b', 'auth'), limited);
  assert.throws(() => limit('c', 'auth'), limited);
  assert.throws(() => limit('new', 'auth'), limited);
  limit('a', 'auth');
});

test('filling one category leaves the counts of the others', () => {
  const limit = createRateLimiter({ ceilings: { signup: 1 }, maxEntries: 2, now: () => 0 });
  limit('a', 'signup');
  for (let index = 0; index < 10; index++) limit(`reader-${index}`, 'read');
  assert.throws(() => limit('a', 'signup'), limited);
});

test('a renewed window counts from zero and is no longer the oldest', () => {
  let at = 0;
  const limit = createRateLimiter({ ceilings: { auth: 1 }, maxEntries: 2, now: () => at });
  limit('a', 'auth'); at = 30_000; limit('b', 'auth');
  assert.throws(() => limit('a', 'auth'), { ...limited, retryAfter: 30 });
  at = 60_000; limit('a', 'auth');
  limit('c', 'auth');
  assert.throws(() => limit('a', 'auth'), { ...limited, retryAfter: 60 });
});

test('sign-up counts over an hour', () => {
  let at = 0;
  const limit = createRateLimiter({ now: () => at });
  for (let index = 0; index < 10; index++) limit('a', 'signup');
  at = 30 * 60_000;
  assert.throws(() => limit('a', 'signup'), { ...limited, retryAfter: 1800 });
  limit('b', 'signup');
  at = 60 * 60_000; limit('a', 'signup');
});

test('readers at one address have their own counts, and strangers share one', () => {
  const limit = createRateLimiter({ ceilings: { read: 2, readGuest: 3 }, now: () => 0 }), at = (network, reader = {}) => () => limit.request('read', { network, site: network, ...reader });
  for (const reader of [{ accountId: 'a' }, { accountId: 'b' }, { visitorId: 'visitor:a' }]) {
    at('office', reader)(); at('office', reader)(); assert.throws(at('office', reader), limited);
    // The count follows the reader to another network.
    assert.throws(at('home', reader), limited);
  }
  for (let index = 0; index < 3; index++) at('office')();
  assert.throws(at('office'), limited); at('home')();
});

test('a site has a ceiling for all its networks, apart for accounts, and refused requests do not count', () => {
  for (const category of ['read', 'mutation', 'auth']) {
    const limit = createRateLimiter({ ceilings: { [category]: 1, [`${category}Guest`]: 1, [`${category}Site`]: 3 }, now: () => 0 });
    const from = (network, reader) => () => limit.request(category, { network, site: 'site', ...reader });
    from('one')(); for (let index = 0; index < 5; index++) assert.throws(from('one'), limited);
    from('two')(); from('three')(); assert.throws(from('four'), limited);
    limit.request(category, { network: 'four', site: 'other' });
    if (category !== 'auth') { from('one', { accountId: 'a' })(); assert.throws(from('five', { visitorId: 'visitor:a' }), limited); }
  }
});
