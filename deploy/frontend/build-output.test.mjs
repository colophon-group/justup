// What the built client and Worker bundles must and must not contain. Read when adding a package or a lazy import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

const web = new URL('../../web/', import.meta.url);

test('the client build carries the licence text of every bundled package', async () => {
  const [, ...packages] = (await readFile(new URL('dist/licenses.txt', web), 'utf8')).split(/^## /m);
  const names = packages.map(entry => entry.slice(0, entry.indexOf(' - ')));
  for (const name of ['react', 'react-dom', 'scheduler']) assert.ok(names.includes(name), name);
  for (const entry of packages) assert.match(entry, /Copyright[\s\S]*Permission is hereby granted/, entry.split('\n')[0]);
});

test('browser-only data stays in lazy client chunks and out of the Worker', async () => {
  // One value from each data module that only the browser loads.
  const lazy = { 'language-catalogue.ts': 'Alumu-Tesu', 'country-boundaries.ts': '33.26,-10.89' };
  const directory = new URL('dist/assets/', web), scripts = (await readdir(directory)).filter(name => name.endsWith('.js'));
  const client = await Promise.all(scripts.map(name => readFile(new URL(name, directory), 'utf8')));
  const worker = await readFile(new URL('worker-dist/worker.mjs', web), 'utf8');
  for (const [module, value] of Object.entries(lazy)) {
    assert.ok(client.some(source => source.includes(value)), `${module} is no longer recognised by its value`);
    assert.ok(!worker.includes(value), `${module} is in the Worker: guard its import() with import.meta.env.SSR`);
  }
});
