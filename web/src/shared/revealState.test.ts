// Import churn must not retain deleted identities or reset surviving row admissions.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shownRows } from './revealState.ts';
test('long-open import churn retains only current revealed identities and leaves survivors admitted', () => {
  let admitted: ReadonlySet<string> = new Set(['reading', 'focused']);
  for (let generation = 0; generation < 10_000; generation++) {
    const arrival = `import-${generation}`;
    admitted = new Set([...admitted, arrival]);
    const before = admitted;
    admitted = shownRows(admitted, ['reading', 'focused', arrival]);
    assert.equal(admitted.size, 3);
    assert.ok(admitted.has('reading') && admitted.has('focused') && admitted.has(arrival));
    assert.ok(before.has(arrival));
    assert.equal(shownRows(admitted, ['reading', 'focused', arrival, 'buffered']), admitted);
  }
});
test('a row that joins above a shown one is shown at once and stays when that one leaves; rows below wait', () => {
  const shown = shownRows(new Set(['b', 'd']), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual([...shown], ['a', 'b', 'c', 'd']);
  assert.deepEqual([...shownRows(shown, ['a', 'b', 'c', 'e', 'f'])], ['a', 'b', 'c']);
  assert.deepEqual([...shownRows(new Set(), ['new', 'a', 'b'], new Set(['new']))], ['new']);
  assert.deepEqual([...shownRows(new Set(), ['a', 'b'])], []);
});
