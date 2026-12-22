import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from './rate-limit.mjs';

const limited = { code: 'rate_limit', status: 429 };

test('a check counts nothing, and a use can be taken back', () => {
  const limit = createRateLimiter({ ceilings: { code: 2 }, now: () => 0 });
  for (let index = 0; index < 5; index++) limit.check('a', 'code');
  limit('a', 'code'); limit('a', 'code'); limit.release('a', 'code'); limit('a', 'code');
  assert.throws(() => limit.check('a', 'code'), limited); assert.throws(() => limit('a', 'code'), limited);
});

test('a full table admits new networks and forgets the oldest first', () => {
  const limit = createRateLimiter({ ceilings: { code: 1 }, maxEntries: 3, now: () => 0 });
  for (const network of ['a', 'b', 'c']) limit(network, 'code');
  for (const network of ['a', 'b', 'c']) assert.throws(() => limit(network, 'code'), limited);
  limit('new', 'code');
  assert.throws(() => limit('b', 'code'), limited);
  assert.throws(() => limit('c', 'code'), limited);
  assert.throws(() => limit('new', 'code'), limited);
  limit('a', 'code');
});

test('one reader gets 30 result pages a minute, all accounts of a site 120, and its visitors 120 of their own', () => {
  const limit = createRateLimiter({ now: () => 0 }), page = reader => limit.request('results', { network: 'n', site: 's', ...reader });
  for (let account = 1; account <= 4; account++) {
    for (let index = 0; index < 30; index++) page({ accountId: `account-${account}` });
    assert.throws(() => page({ accountId: `account-${account}` }), limited);
  }
  assert.throws(() => page({ accountId: 'account-5' }), limited);
  limit.request('read', { network: 'n', site: 's', accountId: 'account-1' });
  page({ visitorId: 'visitor-1' }); page({ accountId: 'account-1000', site: 'elsewhere' });
});

test('filling one category leaves the counts of the others', () => {
  const limit = createRateLimiter({ ceilings: { signup: 1 }, maxEntries: 2, now: () => 0 });
  limit('a', 'signup');
  for (let index = 0; index < 10; index++) limit(`reader-${index}`, 'read');
  assert.throws(() => limit('a', 'signup'), limited);
});

test('a renewed window counts from zero and is no longer the oldest', () => {
  let at = 0;
  const limit = createRateLimiter({ ceilings: { code: 1 }, maxEntries: 2, now: () => at });
  limit('a', 'code'); at = 30 * 60_000; limit('b', 'code');
  assert.throws(() => limit('a', 'code'), { ...limited, retryAfter: 1800 });
  at = 60 * 60_000; limit('a', 'code');
  limit('c', 'code');
  assert.throws(() => limit('a', 'code'), { ...limited, retryAfter: 3600 });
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

test('a site has a ceiling for all its networks, and refused requests do not count', () => {
  for (const category of ['read', 'mutation']) {
    const limit = createRateLimiter({ ceilings: { [`${category}Guest`]: 1, [`${category}GuestSite`]: 3 }, now: () => 0 });
    const from = network => () => limit.request(category, { network, site: 'site' });
    from('one')(); for (let index = 0; index < 5; index++) assert.throws(from('one'), limited);
    from('two')(); from('three')(); assert.throws(from('four'), limited);
    limit.request(category, { network: 'four', site: 'other' });
  }
});

test('requests without a reader, visitors and accounts of one site cannot use up each other\'s part', () => {
  const people = { guest: () => ({}), visitor: id => ({ visitorId: `visitor:${id}` }), account: id => ({ accountId: `account:${id}` }) };
  const send = (limit, reader) => limit.request('read', { network: 'office', site: 'office', ...reader });
  for (const [attacker, others] of [['guest', ['visitor', 'account']], ['visitor', ['account']]]) {
    const limit = createRateLimiter({ now: () => 0 });
    for (let index = 0; index < 20_000; index++) try { send(limit, people[attacker](index % 200)); } catch { /* refused */ }
    assert.throws(() => send(limit, people[attacker](0)), limited);
    for (const kind of others) for (let index = 0; index < 100; index++) send(limit, people[kind]('neighbour'));
  }
});

test('fifty readers of one kind can use their whole allowance at one site', () => {
  const limit = createRateLimiter({ now: () => 0 });
  for (const kind of ['accountId', 'visitorId']) for (let reader = 0; reader < 50; reader++) for (let index = 0; index < 120; index++)
    limit.request('read', { network: 'campus', site: 'campus', [kind]: `${kind}-${reader}` });
});
