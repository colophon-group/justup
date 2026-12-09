import assert from 'node:assert/strict';
import test from 'node:test';
import { INTERFACE_LOCALES } from '../../i18n/locales.ts';
import { searchExamples } from './examples.ts';
import { holdDelay, initialTyping, shownText, stepTyping, typingTiming, type TypingState } from './typingSchedule.ts';

test('every interface language has the same prompts, all non-empty', () => {
  const count = searchExamples.en.length;
  assert.equal(count, 40);
  for (const locale of INTERFACE_LOCALES) {
    assert.equal(searchExamples[locale].length, count, locale);
    for (const prompt of searchExamples[locale]) assert.ok(prompt.trim(), locale);
  }
  assert.equal(searchExamples.de[0], 'Remote-Jobs.');
  assert.equal(searchExamples.it[0], 'Lavori da remoto.');
});

test('typing waits 24 ms a character, 16 ms after a space and 90 ms after punctuation', () => {
  const prompts = ['Go, now.'];
  const delays: number[] = [];
  let state: TypingState = initialTyping;
  assert.equal(state.delay, typingTiming.between);
  while (state.phase === 'typing') { state = stepTyping(state, prompts); delays.push(state.delay); }
  //                  G   o   ,   ␠   n   o   w   . (end: hold)
  assert.deepEqual(delays, [24, 24, 90, 16, 24, 24, 24, holdDelay(8)]);
  assert.equal(shownText(state, prompts), 'Go, now.');
});

test('a prompt is held, erased at 13 ms a character, then the next one starts', () => {
  const prompts = ['Ab', 'Cd'];
  let state: TypingState = { index: 0, position: 2, phase: 'holding', delay: holdDelay(2) };
  assert.equal(holdDelay(2), 3200);
  assert.equal(holdDelay(100), 3200 + 30 * 22);
  assert.equal(holdDelay(1000), 6200);
  state = stepTyping(state, prompts); assert.deepEqual(state, { index: 0, position: 2, phase: 'erasing', delay: 13 });
  state = stepTyping(state, prompts); assert.deepEqual(state, { index: 0, position: 1, phase: 'erasing', delay: 13 });
  state = stepTyping(state, prompts); assert.deepEqual(state, { index: 0, position: 0, phase: 'next', delay: 350 });
  state = stepTyping(state, prompts); assert.deepEqual(state, { index: 1, position: 0, phase: 'typing', delay: 100 });
  state = { ...state, phase: 'next' };
  assert.equal(stepTyping(state, prompts).index, 0);
});

test('characters outside the basic plane are typed whole', () => {
  const prompts = ['😀x'];
  const state = stepTyping(initialTyping, prompts);
  assert.equal(shownText(state, prompts), '😀');
});
