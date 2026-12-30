// The notice check over real HTTP against a server on loopback; the public origin is mapped to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeNotices } from '../../server/policy-proof.mjs';
import { describeRelease } from '../release/release.mjs';
import { SITE, checkNotices } from './site.mjs';

process.umask(0o022);
const page = (path, text = 'text') => `${path} ${text}<meta name="justup-policy-version" content="1"><meta name="justup-policy-plus" content="false"><meta name="justup-policy-reviewed" content="true">`;

// Serves the notices of the release unless a test changes one, and records what was asked.
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'justup-notices-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  const pages = new Map(), answers = new Map(), asked = [];
  const proof = await describeNotices(path => { pages.set(`/${path}`, page(path)); return page(path); });
  await writeFile(join(root, 'policy-proof.json'), JSON.stringify(proof));
  const { buildId } = await describeRelease(root, { sourceSha: 'a'.repeat(40), treeSha: 'b'.repeat(40), runtimes: {}, schemaVersion: 1 });
  const server = createServer((request, response) => {
    asked.push(request.url);
    if (answers.has(request.url)) return answers.get(request.url)(response);
    if (!pages.has(request.url)) response.statusCode = 404;
    response.end(pages.get(request.url));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (url, options) => { assert.ok(url.startsWith(`${SITE.publicOrigin}/`), url); return fetch(url.replace(SITE.publicOrigin, `http://127.0.0.1:${server.address().port}`), options); };
  const check = limits => checkNotices(root, buildId, { request, limits });
  const problems = async limits => { try { await check(limits); } catch (error) { assert.match(error.message, /^Do not open: /u); return error.message.split('\n').slice(1); } return []; };
  return { root, buildId, pages, answers, asked, check, problems };
}

test('a site with all ten notices of the release may be opened', async t => {
  const { buildId, check, asked, pages } = await setup(t);
  assert.equal((await check()).next, `open ${buildId}`);
  assert.equal(asked.length, 10);
  assert.deepEqual(asked.toSorted(), [...pages.keys()].toSorted());
});

test('a stale, partly updated, missing or foreign notice is named', async t => {
  const { pages, problems } = await setup(t), current = new Map(pages);
  for (const path of current.keys()) pages.set(path, page(path.slice(1), 'text of the release before'));
  assert.equal((await problems()).length, 10);
  for (const [path, text] of current) if (!path.includes('.fr.')) pages.set(path, text);
  assert.deepEqual(await problems(), ['privacy.fr.html: the site serves another text', 'usage.fr.html: the site serves another text']);
  for (const [path, text] of current) pages.set(path, text);
  pages.delete('/usage.html');
  assert.deepEqual(await problems(), ['usage.html: Expected 200: /usage.html']);
  // Another site, and the right text in another language.
  for (const text of ['<h1>Another site</h1>', current.get('/usage.de.html')]) {
    pages.set('/usage.html', text);
    assert.deepEqual(await problems(), ['usage.html: the site serves another text']);
  }
});

test('a redirect, an endless page and a silent server end the check of that page', async t => {
  const { answers, pages, asked, problems } = await setup(t);
  answers.set('/privacy.html', response => { response.writeHead(302, { Location: '/elsewhere.html' }); response.end(); });
  pages.set('/elsewhere.html', page('privacy.html'));
  let sent = 0;
  answers.set('/usage.html', response => {
    const more = () => { while (!response.destroyed && response.write('x'.repeat(16 * 1024))) sent += 16 * 1024; };
    response.on('drain', more); more();
  });
  answers.set('/privacy.de.html', response => { response.write('x'); });
  const found = await problems({ answerSeconds: 1 });
  assert.equal(found.length, 3, found.join('\n'));
  assert.equal(found[0], 'privacy.html: Expected 200: /privacy.html');
  assert.equal(found[1], 'usage.html: Answer above 262144 bytes: /usage.html');
  assert.match(found[2], /^privacy\.de\.html: .*(?:timeout|aborted)/iu);
  assert.ok(!asked.includes('/elsewhere.html'));
  assert.ok(sent < 64 * 1024 * 1024);
  assert.equal((await problems({ seconds: 0 })).length, 10, 'The whole check has a deadline');
});

test('another build ID or a changed release is refused before anything is fetched', async t => {
  const { root, buildId } = await setup(t), request = () => assert.fail('No request');
  await assert.rejects(checkNotices(root, 'c'.repeat(64), { request }), /has the build ID/u);
  await writeFile(join(root, 'policy-proof.json'), '{}');
  await assert.rejects(checkNotices(root, buildId, { request }), /differ from the manifest/u);
});
