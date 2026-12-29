// When an open page offers to reload; the browser journey owns the notice itself.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReleaseWatch } from './release.ts';
const OLD = 'a'.repeat(40), NEW = 'b'.repeat(40);
const settle = () => new Promise(resolve => setImmediate(resolve));
function open(page: string | null = OLD) {
  const state = { served: OLD as string | null, now: 0, checks: 0, told: 0 };
  const watch = new ReleaseWatch(page, async () => { state.checks++; if (state.served === null) throw new Error('offline'); return state.served; }, () => state.now);
  watch.subscribe(() => { state.told++; });
  return { state, watch };
}
const missing = (watch: ReleaseWatch) => assert.rejects(watch.load('list', async () => { throw new Error('gone'); }), /gone/);

test('another release alone says nothing', async () => {
  const { state, watch } = open(); state.served = NEW;
  watch.answered(); await settle();
  assert.deepEqual([watch.outdated, state.checks], [false, 0]);
});
test('a failure within one release says nothing, and neither does an answer without a commit', async () => {
  const { state, watch } = open();
  watch.unreadable(OLD, 'GET /a'); watch.unreadable(null, 'GET /a'); watch.unreadable('not a commit', 'GET /a'); await settle();
  assert.deepEqual([watch.outdated, state.checks], [false, 0]);
  await missing(watch); await settle(); assert.deepEqual([watch.outdated, state.checks], [false, 1]);
});
test('an unreadable answer or a missing file of another release offers the reload once', async () => {
  for (const fail of [async (watch: ReleaseWatch) => watch.unreadable(NEW, 'GET /a'), async (watch: ReleaseWatch) => { watch.answered(); await missing(watch); }]) {
    const { state, watch } = open(); state.served = NEW;
    await fail(watch); await settle(); watch.unreadable(NEW, 'GET /a'); await settle();
    assert.deepEqual([watch.outdated, state.told, state.checks], [true, 1, 1]);
  }
});
test('while the site still serves this page a reload is not offered; it is once the site follows', async () => {
  const { state, watch } = open();
  watch.unreadable(NEW, 'GET /a'); await settle(); assert.equal(watch.outdated, false);
  state.now = 30_000; state.served = NEW; watch.answered(); await settle(); assert.deepEqual([watch.outdated, state.checks], [false, 1]);
  state.now = 60_000; watch.answered(); await settle(); assert.equal(watch.outdated, true);
});
test('when the site goes first, a missing file is explained at once', async () => {
  const { state, watch } = open(); state.served = NEW;
  await missing(watch); await settle(); assert.equal(watch.outdated, true);
});
test('a file that loads after all ends the failure', async () => {
  const { state, watch } = open();
  await missing(watch); await settle(); assert.equal(await watch.load('list', async () => 'file'), 'file');
  state.now = 60_000; state.served = NEW; watch.answered(); await settle();
  assert.deepEqual([watch.outdated, state.checks], [false, 1]);
});
test('a rollback counts as another release', async () => {
  const { state, watch } = open(NEW);
  watch.unreadable(OLD, 'GET /a'); await settle(); assert.equal(watch.outdated, true); assert.equal(state.told, 1);
});
test('a page without a commit, and a site that cannot be read, offer nothing', async () => {
  const local = open(null); local.state.served = NEW; local.watch.unreadable(NEW, 'GET /a'); await settle(); assert.equal(local.state.checks, 0);
  const offline = open(); offline.state.served = null; offline.watch.unreadable(NEW, 'GET /a'); await settle(); assert.equal(offline.watch.outdated, false);
});
test('a failure ends when the same request can be read or the same file loads, not with another one', async () => {
  const { state, watch } = open();
  watch.unreadable(NEW, 'GET /a'); await missing(watch); watch.read('GET /b'); await watch.load('map', async () => 'map');
  watch.read('GET /a'); state.now = 60_000; watch.answered(); await settle(); assert.equal(state.checks, 2);
  await watch.load('list', async () => 'list'); state.now = 120_000; state.served = NEW; watch.answered(); await settle();
  assert.deepEqual([watch.outdated, state.checks], [false, 2]);
});
