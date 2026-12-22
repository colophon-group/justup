// What the built client and Worker bundles must and must not contain. Read when adding a package, data or a lazy import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

const web = new URL('../../web/', import.meta.url);

test('the client build carries the notice of every bundled package, data source and font', async () => {
  const [npm, data, ...rest] = (await readFile(new URL('dist/licenses.txt', web), 'utf8')).split('\n# Data and fonts\n');
  assert.ok(data); assert.equal(rest.length, 0);
  const [, ...packages] = npm.split(/^## /m);
  const names = packages.map(entry => entry.slice(0, entry.indexOf(' - ')));
  for (const name of ['react', 'react-dom', 'scheduler']) assert.ok(names.includes(name), name);
  for (const entry of packages) assert.match(entry, /Copyright[\s\S]*Permission is hereby granted/, entry.split('\n')[0]);
  const section = heading => data.split(/^## /m).find(entry => entry.startsWith(heading)) ?? assert.fail(heading);
  assert.match(section('Unicode CLDR'), /COPYRIGHT AND PERMISSION NOTICE[\s\S]*Copyright © 2016-2025 Unicode, Inc\.[\s\S]*Permission is hereby granted[\s\S]*SPDX-License-Identifier: Unicode-3\.0/);
  assert.match(section('GeoNames'), /https:\/\/www\.geonames\.org\/[\s\S]*https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/[\s\S]*Changes: /);
  assert.match(section('Anton'), /Copyright 2020 The Anton Project Authors[\s\S]*\/fonts\/OFL\.txt/);
  assert.match(await readFile(new URL('dist/fonts/OFL.txt', web), 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/);
});

// One value from each data module that only the browser loads. The client is minified and the Worker is not, so
// both are compared without whitespace.
const lazy = { 'language-catalogue.ts': '"Alumu-Tesu"', 'country-boundaries.ts': '[33.26,-10.89]' };
const compact = source => source.replace(/\s+/g, '').replace(/[`']/g, '"');
const lazyModulesIn = source => Object.keys(lazy).filter(module => compact(source).includes(lazy[module]));

test('browser-only data stays in lazy client chunks and out of the Worker', async () => {
  // First prove that the check recognises both values, spaced as the Worker bundle prints them and in the client build.
  assert.deepEqual(lazyModulesIn('["aab", "Alumu-Tesu"], [[33.26, -10.89], [33.51,\n\t-12.35]]'), Object.keys(lazy));
  const directory = new URL('dist/assets/', web), scripts = (await readdir(directory)).filter(name => name.endsWith('.js'));
  const client = await Promise.all(scripts.map(name => readFile(new URL(name, directory), 'utf8')));
  assert.deepEqual(lazyModulesIn(client.join('\n')), Object.keys(lazy));
  assert.deepEqual(lazyModulesIn(await readFile(new URL('worker-dist/worker.mjs', web), 'utf8')), [], 'guard the import() with import.meta.env.SSR');
});
