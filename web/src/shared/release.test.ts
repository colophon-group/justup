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
const missing = (watch: ReleaseWatch) => assert.rejects(watch.load(async () => { throw new Error('gone'); }), /gone/);

test('another release alone says nothing', async () => {
  const { state, watch } = open(); state.served = NEW;
  watch.answered(NEW); await settle();
  assert.deepEqual([watch.outdated, state.checks], [false, 0]);
});
test('a failure within one release says nothing, and neither does an answer without a commit', async () => {
  const { state, watch } = open();
  watch.answered(OLD); watch.unreadable(OLD); watch.unreadable(null); watch.unreadable('not a commit'); await missing(watch); await settle();
  assert.deepEqual([watch.outdated, state.checks], [false, 0]);
});
test('an unreadable answer or a missing file of another release offers the reload once', async () => {
  for (const fail of [async (watch: ReleaseWatch) => watch.unreadable(NEW), async (watch: ReleaseWatch) => { watch.answered(NEW); await missing(watch); }]) {
    const { state, watch } = open(); state.served = NEW;
    await fail(watch); await settle(); watch.unreadable(NEW); await settle();
    assert.deepEqual([watch.outdated, state.told, state.checks], [true, 1, 1]);
  }
});
test('while the site still serves this page a reload is not offered; it is once the site follows', async () => {
  const { state, watch } = open();
  watch.unreadable(NEW); await settle(); assert.equal(watch.outdated, false);
  state.now = 30_000; state.served = NEW; watch.answered(NEW); await settle(); assert.deepEqual([watch.outdated, state.checks], [false, 1]);
  state.now = 60_000; watch.answered(NEW); await settle(); assert.equal(watch.outdated, true);
});
test('when the site goes first, a missing file is explained once the service follows', async () => {
  const { state, watch } = open(); state.served = NEW;
  watch.answered(OLD); await missing(watch); await settle(); assert.equal(watch.outdated, false);
  watch.answered(NEW); await settle(); assert.equal(watch.outdated, true);
});
test('a rollback counts as another release', async () => {
  const { state, watch } = open(NEW);
  watch.unreadable(OLD); await settle(); assert.equal(watch.outdated, true); assert.equal(state.told, 1);
});
test('a page without a commit, and a site that cannot be read, offer nothing', async () => {
  const local = open(null); local.state.served = NEW; local.watch.unreadable(NEW); await settle(); assert.equal(local.state.checks, 0);
  const offline = open(); offline.state.served = null; offline.watch.unreadable(NEW); await settle(); assert.equal(offline.watch.outdated, false);
});
