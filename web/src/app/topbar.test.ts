import assert from 'node:assert/strict';
import test from 'node:test';
import { editionDate, editionDay } from './topbar.ts';

const day = '2026-12-06T08:30:00.000Z';

test('the edition date is long, upper-cased and ordered by the interface locale', () => {
  assert.equal(editionDate(day, 'en', 'UTC'), 'SUNDAY, 6 DECEMBER 2026');
  assert.equal(editionDate(day, 'de', 'UTC'), 'SONNTAG, 6. DEZEMBER 2026');
  assert.equal(editionDate(day, 'fr', 'UTC'), 'DIMANCHE 6 DÉCEMBRE 2026');
  assert.equal(editionDate(day, 'it', 'UTC'), 'DOMENICA 6 DICEMBRE 2026');
  assert.equal(editionDate(day, 'es', 'UTC'), 'DOMINGO, 6 DE DICIEMBRE DE 2026');
  assert.equal(editionDate('2026-12-06T23:59:00.000Z', 'en', 'UTC'), 'SUNDAY, 6 DECEMBER 2026');
  assert.equal(editionDay(day, 'UTC'), '2026-12-06');
});

test('the edition date is the reader\'s own day, in text and in the machine-readable date', () => {
  const evening = '2026-12-07T01:00:00.000Z', night = '2026-12-06T23:30:00.000Z';
  assert.equal(editionDate(evening, 'en', 'America/New_York'), 'SUNDAY, 6 DECEMBER 2026');
  assert.equal(editionDay(evening, 'America/New_York'), '2026-12-06');
  assert.equal(editionDate(night, 'en', 'Europe/Zurich'), 'MONDAY, 7 DECEMBER 2026');
  assert.equal(editionDay(night, 'Europe/Zurich'), '2026-12-07');
});
