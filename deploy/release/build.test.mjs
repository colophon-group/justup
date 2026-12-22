// The release is built from this checkout's commit with stand-in downloads and web bytes; no network.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARCHIVE, RUNTIMES, buildRelease, fetchPinned } from './build.mjs';
import { verifyRelease } from './release.mjs';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd }).toString().trim();
const elf = Buffer.alloc(64); elf.writeUInt32BE(0x7f454c46, 0); elf.writeUInt16LE(0xb7, 18);
const other = Buffer.from(elf); other.writeUInt16LE(0x3e, 18);
let temporary, sha, options, built, extracted;

// Archives hold the pinned member names, so the real pin file decides where each file lands.
async function standIn(executable) {
  const downloads = new Map();
  for (const { files } of Object.values(RUNTIMES)) for (const { url, path, members } of files) {
    if (!members) { downloads.set(url, path.includes('/bin/') ? executable : Buffer.from('licence')); continue; }
    const source = await mkdtemp(join(temporary, 'members-'));
    for (const [name, target] of Object.entries(members)) {
      await mkdir(join(source, name, '..'), { recursive: true });
      await writeFile(join(source, name), target.includes('/bin/') ? executable : 'licence');
    }
    const archive = join(source, 'archive.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', source, ...Object.keys(members)]);
    downloads.set(url, await readFile(archive));
  }
  return async url => downloads.get(url);
}
async function buildWeb(source, output) {
  await mkdir(join(output, 'assets'), { recursive: true });
  await writeFile(join(output, 'assets/index.html'), '<h1>Justup</h1>');
  await writeFile(join(output, 'release.json'), JSON.stringify({ sourceSha: source }));
}
async function extract(archive) {
  const directory = await mkdtemp(join(temporary, 'extracted-'));
  execFileSync('tar', ['-xzf', archive, '-C', directory]);
  return directory;
}

before(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), 'justup-release-test-')));
  sha = git('rev-parse', 'HEAD');
  options = { cwd, download: await standIn(elf), buildWeb };
  built = await buildRelease(sha, join(temporary, 'one'), options);
  extracted = await extract(built.archive);
});
after(() => rm(temporary, { recursive: true, force: true }));

test('the archive carries the server, web build, units and runtimes of one commit, and no test', async () => {
  const release = await verifyRelease(extracted);
  assert.equal(release.sourceSha, sha);
  assert.equal(release.treeSha, git('rev-parse', 'HEAD^{tree}'));
  assert.equal(release.buildId, built.buildId);
  assert.deepEqual(release.runtimes, Object.fromEntries(Object.entries(RUNTIMES).map(([name, { version }]) => [name, version])));
  const paths = new Set(release.files.map(file => file.path));
  for (const path of ['app/server/main.mjs', 'app/server/runner.mjs', 'app/server/ingest.mjs', 'app/scripts/company-requests/setup.mjs', 'app/scripts/hiring-wire/enqueue.mjs', 'units/justup-ingest.service', 'units/justup-ingest.timer',
    'web/assets/index.html', 'runtime/bin/node', 'runtime/LICENSE', 'cloudflared/bin/cloudflared', 'cloudflared/LICENSE']) assert.ok(paths.has(path), path);
  assert.deepEqual([...paths].filter(path => /\.test\.|\.md$|^app\/(?!server\/|scripts\/(?:company-requests|hiring-wire)\/)/u.test(path)), []);
  assert.deepEqual(release.files.filter(file => file.mode === '755').map(file => file.path), ['cloudflared/bin/cloudflared', 'runtime/bin/node']);
  assert.equal((await stat(join(extracted, 'runtime/bin/node'))).mode & 0o777, 0o755);
  assert.equal(await readFile(join(extracted, 'app/server/main.mjs'), 'utf8'), `${git('show', 'HEAD:server/main.mjs')}\n`);
});

test('building the same commit again gives the same build ID and archive', async () => {
  const again = await buildRelease(sha, join(temporary, 'two'), options);
  assert.equal(again.buildId, built.buildId);
  assert.equal(again.archiveSha256, built.archiveSha256);
});

test('the packaged API starts outside the checkout with the build identity', async () => {
  const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
  const { port } = probe.address(); probe.close(); await once(probe, 'close');
  const secret = Buffer.alloc(32, 7).toString('base64url'), headers = { 'X-Justup-Ingress': secret, 'X-Justup-Client-IP': '192.0.2.1' };
  const child = spawn(process.execPath, ['server/main.mjs'], { cwd: join(extracted, 'app'), stdio: ['ignore', 'ignore', 'pipe'], env: {
    JUSTUP_DB_PATH: join(temporary, 'api.sqlite'), JUSTUP_ORIGIN: 'https://site.example.test', JUSTUP_PORT: String(port),
    JUSTUP_TRUSTED_INGRESS_SECRET: secret, JUSTUP_SOURCE_COMMIT: sha, JUSTUP_BUILD_ID: built.buildId } });
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
  const exited = once(child, 'exit');
  try {
    let response;
    while (!response) {
      assert.equal(child.exitCode, null, errors);
      response = await fetch(`http://127.0.0.1:${port}/api/v1/version`, { headers }).catch(() => null);
      if (!response) await new Promise(done => setTimeout(done, 25));
    }
    const version = await response.json();
    assert.equal(response.status, 200, JSON.stringify(version));
    assert.equal(version.sourceCommit, sha);
    assert.equal(version.buildIdentity, built.buildId);
  } finally { child.kill('SIGTERM'); await exited; }
});

test('verification refuses changed, added, linked and re-moded files', async () => {
  const changes = {
    changed: root => appendFile(join(root, 'app/server/main.mjs'), '\n'),
    added: root => writeFile(join(root, 'app/extra.mjs'), ''),
    linked: root => symlink('/etc/hosts', join(root, 'app/hosts')),
    hidden: root => writeFile(join(root, 'app/.env'), ''),
    executable: root => chmod(join(root, 'app/server/main.mjs'), 0o755),
    renamed: async root => { const path = join(root, 'release.json'); await writeFile(path, (await readFile(path, 'utf8')).replace(sha, 'a'.repeat(40))); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const root = await extract(built.archive);
    await change(root);
    await assert.rejects(verifyRelease(root), /differ|Refusing|nonregular/u, name);
  }
});

test('a failed build leaves no output', async () => {
  await assert.rejects(buildRelease(sha, join(temporary, 'wrong-machine'), { ...options, download: await standIn(other) }), /Not a linux-arm64 executable/u);
  await assert.rejects(buildRelease('main', join(temporary, 'not-exact'), options), /exact 40-character/u);
  await assert.rejects(buildRelease(sha, join(cwd, 'release-output'), options), /outside the source checkout/u);
  await assert.rejects(buildRelease(sha, join(temporary, 'one'), options), { code: 'EEXIST' });
  assert.deepEqual((await readdir(temporary)).filter(name => /^(?:wrong|not)-/u.test(name)), []);
  assert.deepEqual(await readdir(join(temporary, 'one')), [ARCHIVE]);
});

test('a download that differs from its pin is refused', async () => {
  const bytes = Buffer.from('runtime'), url = `data:application/octet-stream;base64,${bytes.toString('base64')}`;
  await assert.rejects(fetchPinned(url, 'a'.repeat(64)), /checksum differs from its pin/u);
  assert.deepEqual(await fetchPinned(url, createHash('sha256').update(bytes).digest('hex')), bytes);
});

test('pins name their version, and the bundled Node is the one CI tests with', async () => {
  for (const { version, files } of Object.values(RUNTIMES)) for (const { url, sha256 } of files) {
    assert.ok(url.startsWith('https://') && url.includes(version), url);
    assert.match(sha256, /^[a-f0-9]{64}$/u);
  }
  const workflows = join(cwd, '.github/workflows');
  for (const name of await readdir(workflows)) {
    for (const [, version] of (await readFile(join(workflows, name), 'utf8')).matchAll(/node-version: '([^']+)'/gu)) assert.equal(version, RUNTIMES.node.version, name);
  }
});
