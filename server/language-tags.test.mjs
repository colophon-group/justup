// Unit contracts for BCP 47 posting-language matching. No storage or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { intersectLanguageRanges, languageMatcher, languageMatches, languageRanges } from './language-tags.mjs';

const CASES=[
  ['de','de',true],['de','de-CH',true],['de','de-AT',true],['de-CH','de',false],['de-CH','de-AT',false],
  ['zh','zh-Hant-TW',true],['zh-Hant','zh-Hant-TW',true],['zh-Hans','zh-Hant-TW',false],
  ['sr-Latn','sr-Latn-RS',true],['sr-Latn','sr',false],['sr-Latn','sr-Cyrl-RS',false],
  ['no','nb',true],['no','nn-NO',true],['no','no-NO',true],['nb','no',false],['nb','nn',false],['nb','nb-NO',true],
  ['en','eng',false],['e','en',false],['de','gsw',false],
];

test('a range matches itself and tags that extend it by whole subtags, and a macrolanguage its members, never the reverse',()=>{
  for(const [range,tag,expected] of CASES)assert.equal(languageMatches(range,tag),expected,`${range} ~ ${tag}`);
});

test('the ranges of a tag run from the tag to its base language and macrolanguage',()=>{
  assert.deepEqual(languageRanges('de'),['de']);
  assert.deepEqual(languageRanges('zh-Hant-TW'),['zh-Hant-TW','zh-Hant','zh']);
  assert.deepEqual(languageRanges('nb-NO'),['nb-NO','nb','no']);
});

test('a matcher built from a range list agrees with languageMatches for every tag',()=>{
  const ranges=[...new Set(CASES.map(([range])=>range))],tags=[...new Set(CASES.map(([,tag])=>tag))];
  for(let size=0;size<=ranges.length;size++){
    const selection=ranges.slice(0,size),matches=languageMatcher(selection);
    for(const tag of tags)assert.equal(matches(tag),selection.some(range=>languageMatches(range,tag)),`${selection} ~ ${tag}`);
  }
});

test('range lists intersect to the narrower range of each matching pair, in either order',()=>{
  assert.deepEqual(intersectLanguageRanges(['de-CH'],['de']),['de-CH']);
  assert.deepEqual(intersectLanguageRanges(['de'],['de-CH']),['de-CH']);
  assert.deepEqual(intersectLanguageRanges(['de'],['de']),['de']);
  assert.deepEqual(intersectLanguageRanges(['de-CH'],['de-AT']),[]);
  assert.deepEqual(intersectLanguageRanges(['en'],['fr']),[]);
  assert.deepEqual(intersectLanguageRanges(['de','fr'],['de-CH','de-AT','fr','it']).sort(),['de-AT','de-CH','fr']);
  assert.deepEqual(intersectLanguageRanges(['sr'],['sr-Latn']),['sr-Latn']);
  assert.deepEqual(intersectLanguageRanges(['nb-NO'],['no']),['nb-NO']);
  assert.deepEqual(intersectLanguageRanges(['no'],['nb','nn']).sort(),['nb','nn']);
  assert.deepEqual(intersectLanguageRanges([],['de']),[]);
});
