// The release is built from this checkout's commit with stand-in downloads and web bytes; no network.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../../scripts/frontend-prepare.mjs';
import { ARCHIVE, ENTRY_POINTS, POLICY_PROOF, buildRelease, fetchPinned, parseCliArgs, readPinned } from './build.mjs';
import { verifyRelease } from './release.mjs';
import { noticePath } from '../../server/policy-proof.mjs';
import { POLICY_LOCALES, policyState, validatePolicyConfig } from '../../server/policies.mjs';

process.umask(0o022);
const RUNTIMES = JSON.parse(await readFile(new URL('./runtimes.json', import.meta.url), 'utf8'));
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd }).toString().trim();
const elf = Buffer.alloc(64); elf.writeUInt32BE(0x7f454c46, 0); elf.writeUInt16LE(0xb7, 18);
const other = Buffer.from(elf); other.writeUInt16LE(0x3e, 18);
let temporary, sha, web, options, built, extracted;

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
const notice = path => `${path}<meta name="justup-policy-version" content="synthetic-1"><meta name="justup-policy-plus" content="false"><meta name="justup-policy-reviewed" content="true">`;
// A web build as another machine hands it over; `change` edits its files before the manifest is made.
let builds = 0;
async function webBuild(sourceSha, treeSha, change = () => {}) {
  const output = join(temporary, `web-${++builds}`), names = ['index.html', ...POLICY_LOCALES.flatMap(locale => ['privacy', 'usage'].map(kind => noticePath(kind, locale)))].sort();
  await mkdir(join(output, 'assets'), { recursive: true });
  for (const name of names) await writeFile(join(output, 'assets', name), name === 'index.html' ? '<h1>Justup</h1>' : notice(name));
  await writeFile(join(output, 'worker.mjs'), 'export default {};');
  await change(output);
  const assets = [];
  for (const path of names) { const bytes = await readFile(join(output, 'assets', path)).catch(() => null); if (bytes) assets.push({ path, sha256: digest(bytes), bytes: bytes.length }); }
  const assetsSha256 = digest(JSON.stringify(assets)), workerSha256 = digest(await readFile(join(output, 'worker.mjs')));
  await writeFile(join(output, 'release.json'), JSON.stringify({ sourceSha, treeSha, assetsSha256, workerSha256, artifactSha256: digest(JSON.stringify({ assetsSha256, workerSha256 })), assets }));
  return output;
}
async function extract(archive) {
  const directory = await mkdtemp(join(temporary, 'extracted-'));
  execFileSync('tar', ['-xzf', archive, '-C', directory]);
  return directory;
}

before(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), 'justup-release-test-')));
  sha = git('rev-parse', 'HEAD');
  // Most tests are about the content, so they also run in a shallow or edited checkout.
  options = { cwd, check: () => {}, download: await standIn(elf) };
  web = await webBuild(sha, git('rev-parse', 'HEAD^{tree}'));
  built = await buildRelease(sha, web, join(temporary, 'one'), options);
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
  for (const path of [...ENTRY_POINTS.map(name => `app/${name}`), 'app/server/composition.mjs', 'app/server/runner-adapter.mjs', 'app/server/gemini.mjs', 'app/server/model-schemas/intent.schema.json',
    'app/server/jev-qualification.json', 'settings.json', 'units/justup-ingest.service', 'units/justup-ingest.timer', 'units/justup-preview-api.service', 'host/justup-deploy',
    'web/assets/index.html', 'runtime/bin/node', 'runtime/LICENSE', 'cloudflared/bin/cloudflared', 'cloudflared/LICENSE', 'age/bin/age', 'age/LICENSE']) assert.ok(paths.has(path), path);
  assert.deepEqual([...paths].filter(path => /\.test\.|\.md$|fixture|-fake\.|\/local-|live-eval|model-eval|test_/u.test(path)), []);
  assert.deepEqual([...paths].filter(path => path.startsWith('app/server/evals/')), []);
  assert.deepEqual(release.files.filter(file => file.mode === '755').map(file => file.path), ['age/bin/age', 'cloudflared/bin/cloudflared', 'runtime/bin/node']);
  assert.equal((await stat(join(extracted, 'runtime/bin/node'))).mode & 0o777, 0o755);
  assert.equal(await readFile(join(extracted, 'app/server/main.mjs'), 'utf8'), `${git('show', 'HEAD:server/main.mjs')}\n`);
});

test('the release proves its own notices, which the API accepts for this commit only', async () => {
  const { noticesSha256, ...proof } = JSON.parse(await readFile(join(extracted, POLICY_PROOF), 'utf8')), origin = 'https://site.example.test';
  assert.equal(noticesSha256, built.noticesSha256);
  assert.equal(proof.locales.de.usageSha256, createHash('sha256').update(await readFile(join(extracted, 'web/assets/usage.de.html'))).digest('hex'));
  const approved = locale => ({ reviewed: true, version: 'synthetic-1', privacyUrl: `${origin}/${noticePath('privacy', locale)}`, usageUrl: `${origin}/${noticePath('usage', locale)}` });
  const config = { allowedOrigin: origin, sourceCommit: sha, policiesReviewed: true, policyAssetProof: { origin, ...proof },
    policyLocales: Object.fromEntries(POLICY_LOCALES.map(locale => [locale, approved(locale)])) };
  validatePolicyConfig(config);
  for (const locale of POLICY_LOCALES) assert.equal(policyState(config, locale).reviewed, true, locale);
  assert.equal(policyState({ ...config, policyAssetProof: undefined }).reviewed, false);
  assert.throws(() => validatePolicyConfig({ ...config, sourceCommit: 'b'.repeat(40) }), /Invalid policy asset proof/u);
});

test('a web build with a missing or unapproved notice is not a release', async () => {
  const build = async (name, change) => buildRelease(sha, await webBuild(sha, git('rev-parse', 'HEAD^{tree}'), output => change(join(output, 'assets/privacy.fr.html'))), join(temporary, name), options);
  await assert.rejects(build('not-served', path => rm(path)), { code: 'ENOENT' });
  await assert.rejects(build('not-approved', path => writeFile(path, notice('x').replace('"true"', '"false"'))), /Not an approved notice/u);
  await assert.rejects(build('not-aligned', path => writeFile(path, notice('x').replace('synthetic-1', 'synthetic-2'))), /different versions/u);
  await assert.rejects(build('mixed', path => writeFile(path, notice('x').replace('plus" content="false"', 'plus" content="true"'))), /Some notices describe Plus/u);
  await assert.rejects(build('unmarked', path => writeFile(path, notice('x').replace('justup-policy-plus', 'other'))), /Not an approved notice/u);
});

test('of the web build only what its manifest names is taken, and only from the same commit', async () => {
  const tree = git('rev-parse', 'HEAD^{tree}');
  for (const [name, path, text] of [['asset', 'assets/index.html', 'changed'], ['worker', 'worker.mjs', 'changed'], ['added', 'assets/extra.js', '']]) {
    const directory = await webBuild(sha, tree); await writeFile(join(directory, path), text);
    await assert.rejects(buildRelease(sha, directory, join(temporary, `not-${name}`), options), /differ from manifest/u, name);
  }
  for (const [source, sourceTree] of [['a'.repeat(40), tree], [sha, 'b'.repeat(40)]]) {
    await assert.rejects(buildRelease(sha, await webBuild(source, sourceTree), join(temporary, 'not-this'), options), /from another commit/u);
  }
  const directory = await webBuild(sha, tree); await mkdir(join(directory, 'app')); await writeFile(join(directory, 'app/main.mjs'), ''); await writeFile(join(directory, 'extra'), '');
  assert.equal((await buildRelease(sha, directory, join(temporary, 'extra'), options)).buildId, built.buildId);
});

test('the job that makes the archive runs no code of npm packages', async () => {
  const workflow = await readFile(join(cwd, '.github/workflows/release-build.yml'), 'utf8'), jobs = workflow.slice(workflow.indexOf('\njobs:\n')).split(/\n(?= {2}[a-z-]+:\n)/u).slice(1);
  assert.deepEqual(jobs.map(job => job.trim().split(':')[0].replace(/^#.*\n\s*/u, '')), ['web', 'release-build']);
  const [builds, assembles] = jobs, npm = /\bnpm\b|\bnpx\b|frontend-prepare/u;
  assert.match(builds, npm); assert.doesNotMatch(builds, /justup-release/u);
  assert.match(assembles, /\n {4}needs: web\n/u); assert.match(assembles, /name: justup-release\n/u); assert.doesNotMatch(assembles, npm);
  // Callable by ci.yml and release.yml with read-only permissions; no permission escalation inside release-build.yml.
  assert.match(workflow, /\non:\n {2}workflow_call:\n/u);
  assert.doesNotMatch(workflow, /\n {2}(?:push|workflow_dispatch):/u);
  assert.match(workflow, /\npermissions:\n {2}contents: read\n/u);
  assert.doesNotMatch(workflow, /\b(?:id-token|attestations)\b|:\s*write\b/u);
});

test('release.yml isolates attestation permissions in a job that runs no repository or npm code', async () => {
  const workflow = await readFile(join(cwd, '.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /\non:\n {2}push:\n {4}branches:\n {6}- main\n {2}workflow_dispatch:\n {4}inputs:\n {6}commit:\n/u);
  assert.match(workflow, /\npermissions: \{\}\n/u);
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n')).split(/\n(?= {2}[a-z-]+:\n)/u).slice(1);
  assert.deepEqual(jobs.map(job => job.trim().split(':')[0].replace(/^#.*\n\s*/u, '')), ['build', 'attest']);
  const [build, attest] = jobs;

  // Job 1 calls release-build.yml with read-only contents permission only.
  assert.match(build, /\n {4}uses: \.\/\.github\/workflows\/release-build\.yml\n/u);
  assert.match(build, /\n {4}permissions:\n {6}contents: read\n/u);
  assert.doesNotMatch(build, /\b(?:id-token|attestations)\b|:\s*write\b/u);

  // Job 2 attests the built archive without checking out or running any repository or npm code.
  assert.match(attest, /\n {4}needs: (?:build|\[build\])\n/u);
  const permissionBlock = /\n {4}permissions:\n((?: {6}[a-z-]+: [a-z]+\n)+)/u.exec(attest)?.[1];
  assert.ok(permissionBlock, 'attest job must declare explicit permissions');
  const permissions = Object.fromEntries(permissionBlock.trim().split('\n').map(line => line.trim().split(/:\s+/u)));
  assert.deepEqual(permissions, { contents: 'read', 'id-token': 'write', attestations: 'write' });
  assert.doesNotMatch(attest, /\n {8}run:/u);
  assert.doesNotMatch(attest, /actions\/checkout|\bnpm\b|\bnpx\b|deploy\/|scripts\//u);
  assert.match(attest, /uses: actions\/download-artifact@[a-f0-9]{40}\b/u);
  assert.match(attest, /\n {10}name: justup-release\n/u);
  assert.match(attest, /uses: actions\/attest-build-provenance@[a-f0-9]{40}\b/u);
  assert.match(attest, /\n {10}subject-path: \$\{\{ runner\.temp \}\}\/release\/justup-release\.tar\.gz\n/u);

  // Every external action in release.yml is pinned to a full 40-character commit SHA.
  const externalUses = [...workflow.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gmu)].map(([, target]) => target).filter(target => !target.startsWith('./'));
  assert.ok(externalUses.length >= 2);
  for (const target of externalUses) assert.match(target, /^[^@]+@[a-f0-9]{40}$/u, target);
});

test('building the same commit again gives the same build ID and archive', async () => {
  const again = await buildRelease(sha, web, join(temporary, 'two'), options);
  assert.equal(again.buildId, built.buildId);
  assert.equal(again.archiveSha256, built.archiveSha256);
});

test('the packaged API starts outside the checkout with the build identity', async () => {
  const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
  const { port } = probe.address(); probe.close(); await once(probe, 'close');
  const secret = Buffer.alloc(32, 7).toString('base64url'), headers = { 'X-Justup-Ingress': secret, 'X-Justup-Client-IP': '192.0.2.1' };
  const dbPath = join(temporary, 'api.sqlite'), app = join(extracted, 'app');
  const created = execFileSync(process.execPath, ['server/main.mjs', '--create-database'], { cwd: app, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { JUSTUP_DB_PATH: dbPath } });
  assert.equal(JSON.parse(created).database, 'created');
  const child = spawn(process.execPath, ['server/main.mjs'], { cwd: app, stdio: ['ignore', 'ignore', 'pipe'], env: {
    JUSTUP_DB_PATH: dbPath, JUSTUP_ORIGIN: 'https://site.example.test', JUSTUP_PORT: String(port),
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

test('verification refuses set-ID, sticky and shared-writable modes on files and directories', async () => {
  for (const path of ['app/server/main.mjs', 'app/server', 'release.json', '.']) for (const bit of [0o4000, 0o2000, 0o1000, 0o020, 0o002]) {
    const root = await extract(built.archive), target = join(root, path), wanted = (await stat(target)).mode & 0o777 | bit;
    // Some systems refuse or drop a bit an unprivileged user may not set; only a mode that took effect is a case.
    await chmod(target, wanted).catch(() => {});
    if (((await stat(target)).mode & 0o7777) !== wanted) continue;
    await assert.rejects(verifyRelease(root), /Unsafe mode/u, `${path} ${wanted.toString(8)}`);
  }
});

test('the build ships what an entry point reaches and refuses references it cannot ship', async () => {
  const repository = join(temporary, 'repository');
  await mkdir(join(repository, 'server'), { recursive: true });
  await mkdir(join(repository, 'deploy/host'), { recursive: true });
  await cp(join(cwd, 'deploy/host/settings.mjs'), join(repository, 'deploy/host/settings.mjs'));
  const run = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd: repository }).toString().trim();
  run('init', '-q');
  const build = async (name, source) => {
    await writeFile(join(repository, 'server/main.mjs'), source);
    run('add', '-A'); run('commit', '-qm', name);
    const revision = run('rev-parse', 'HEAD');
    return buildRelease(revision, await webBuild(revision, run('rev-parse', 'HEAD^{tree}')), join(temporary, `reach-${name}`), { ...options, cwd: repository, runtimes: RUNTIMES, entryPoints: ['server/main.mjs', 'server/schema.mjs'] });
  };
  await writeFile(join(repository, 'server/lazy.mjs'), 'export const data = new URL("./data/table.tsv", import.meta.url);');
  await mkdir(join(repository, 'server/data'));
  await writeFile(join(repository, 'server/data/table.tsv'), '');
  await writeFile(join(repository, 'server/data/table-source.json'), '{}');
  await writeFile(join(repository, 'server/unreached.mjs'), '');
  await writeFile(join(repository, 'server/schema.mjs'), 'export const SCHEMA_VERSION = 42;');
  const { archive } = await build('dynamic', "export const load = () => import('./lazy.mjs');");
  const { files } = await verifyRelease(await extract(archive));
  assert.deepEqual(files.map(file => file.path).filter(path => path.startsWith('app/')), ['app/server/data/table.tsv', 'app/server/lazy.mjs', 'app/server/main.mjs', 'app/server/schema.mjs']);
  await assert.rejects(build('missing', "export const load = () => import('./absent.mjs');"), /absent\.mjs, named by server\/main\.mjs/u);
  await assert.rejects(build('missing-data', "export const data = new URL('./absent.json', import.meta.url);"), /absent\.json, named by server\/main\.mjs/u);
  await assert.rejects(build('computed', 'export const load = name => import(name);'), /Computed module or data path/u);
  await assert.rejects(build('package', "export const load = () => import('react');"), /package that is not shipped: react/u);
});

test('only a clean checkout of a commit on main is built, or of another commit when that is said', async () => {
  const repository = join(temporary, 'source');
  await mkdir(join(repository, 'server'), { recursive: true });
  await mkdir(join(repository, 'deploy/host'), { recursive: true });
  await writeFile(join(repository, 'deploy/host/settings.mjs'), 'export const shippedSettings = () => ({});');
  const run = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd: repository }).toString().trim();
  await mkdir(join(repository, 'server'), { recursive: true });
  await writeFile(join(repository, 'server/schema.mjs'), 'export const SCHEMA_VERSION = 42;');
  const commit = async text => { await writeFile(join(repository, 'server/main.mjs'), text); run('add', '-A'); run('commit', '-qm', 'change'); return run('rev-parse', 'HEAD'); };
  run('init', '-q');
  const first = await commit('// 1'), second = await commit('// 2');
  let count = 0;
  const build = async (source, more = {}) => buildRelease(source, await webBuild(source, run('rev-parse', `${source}^{tree}`)), join(temporary, `source-${++count}`), { ...options, check: undefined, cwd: repository, runtimes: RUNTIMES, entryPoints: ['server/main.mjs', 'server/schema.mjs'], ...more });
  await assert.rejects(build(second), /not on origin\/main/u, 'without origin/main');
  run('update-ref', 'refs/remotes/origin/main', first);
  await assert.rejects(build(second), /not on origin\/main/u);
  const marked = await build(second, { unmerged: true }), unmerged = await extract(marked.archive);
  assert.equal(marked.onMain, false);
  assert.equal((await verifyRelease(unmerged)).unmerged, true);
  assert.equal((await verifyRelease(unmerged)).schemaVersion, 42);
  const manifest = JSON.parse(await readFile(join(unmerged, 'release.json'), 'utf8')); delete manifest.unmerged;
  await writeFile(join(unmerged, 'release.json'), JSON.stringify(manifest));
  await assert.rejects(verifyRelease(unmerged), /build ID differs/u, 'the mark is taken off');
  run('update-ref', 'refs/remotes/origin/main', second);
  const merged = await build(second);
  assert.equal(merged.onMain, true);
  assert.notEqual(merged.buildId, marked.buildId);
  assert.equal('unmerged' in await verifyRelease(await extract(merged.archive)), false);
  await writeFile(join(repository, 'untracked'), '');
  await build(second);
  for (const more of [{}, { unmerged: true }]) {
    await assert.rejects(build(first, more), /Check out the named commit/u);
    await writeFile(join(repository, 'server/main.mjs'), '// edited');
    await assert.rejects(build(second, more), /Tracked files differ/u);
    run('add', '-A');
    await assert.rejects(build(second, more), /Tracked files differ/u, 'staged');
    run('reset', '-q', '--hard');
  }
  run('checkout', '-q', first);
  assert.equal((await build(first)).onMain, true, 'an older commit on main');
});

test('a failed web build shows what the compiler said, apart from the result', async () => {
  const repository = join(temporary, 'broken-web'), name = 'broken-web', compilerError = 'app.ts(3,5): error TS2322';
  const files = {
    'package.json': JSON.stringify({ name, version: '1.0.0', scripts: { build: 'node web/build.mjs' } }),
    'package-lock.json': JSON.stringify({ name, version: '1.0.0', lockfileVersion: 3, packages: { '': { name, version: '1.0.0' } } }),
    'web/index.html': '', 'web/build.mjs': `console.log(${JSON.stringify(compilerError)}); process.exitCode = 2;`, 'deploy/frontend/worker.mjs': '',
  };
  for (const [path, text] of Object.entries(files)) { await mkdir(join(repository, path, '..'), { recursive: true }); await writeFile(join(repository, path), text); }
  const run = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd: repository }).toString().trim();
  run('init', '-q'); run('add', '-A'); run('commit', '-qm', 'fixture');
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(cwd, 'scripts/frontend-prepare.mjs'), run('rev-parse', 'HEAD'), join(temporary, 'broken-output')], { cwd: repository, encoding: 'utf8' });
  assert.notEqual(status, 0);
  assert.equal(stdout, '');
  // The compiler's own line; the stack trace quotes the command, not the message.
  assert.ok(stderr.includes(compilerError), stderr);
});

test('a failed build leaves no output', async () => {
  await assert.rejects(buildRelease(sha, web, join(temporary, 'wrong-machine'), { ...options, download: await standIn(other) }), /Not a linux-arm64 executable/u);
  await assert.rejects(buildRelease('main', web, join(temporary, 'not-exact'), options), /exact 40-character/u);
  await assert.rejects(buildRelease(sha, web, join(cwd, 'release-output'), options), /outside the source checkout/u);
  await assert.rejects(buildRelease(sha, web, join(temporary, 'one'), options), { code: 'EEXIST' });
  assert.deepEqual((await readdir(temporary)).filter(name => /^(?:wrong|not)-/u.test(name)), []);
  assert.deepEqual(await readdir(join(temporary, 'one')), [ARCHIVE]);
});

test('a download that differs from its pin is refused', async () => {
  const bytes = Buffer.from('runtime'), url = `data:application/octet-stream;base64,${bytes.toString('base64')}`;
  await assert.rejects(fetchPinned(url, 'a'.repeat(64)), /checksum differs from its pin/u);
  assert.deepEqual(await fetchPinned(url, createHash('sha256').update(bytes).digest('hex')), bytes);
});

test('downloadsDir loads pinned runtimes without network and produces a byte-identical archive', async () => {
  const fakeDownload = await standIn(elf);
  const pinnedFiles = new Map();
  // Mirror real runtimes.json with stand-in bytes and their exact SHA-256 digests.
  const localRuntimes = Object.fromEntries(await Promise.all(Object.entries(RUNTIMES).map(async ([name, { version, files }]) => [name, {
    version,
    files: await Promise.all(files.map(async file => {
      const bytes = await fakeDownload(file.url);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      pinnedFiles.set(file.url, { bytes, sha256, filename: new URL(file.url).pathname.split('/').pop() });
      return { ...file, sha256 };
    })),
  }])));

  const byHash = await mkdtemp(join(temporary, 'downloads-hash-'));
  const byName = await mkdtemp(join(temporary, 'downloads-name-'));
  for (const { bytes, sha256, filename } of pinnedFiles.values()) {
    await writeFile(join(byHash, sha256), bytes);
    await writeFile(join(byName, filename), bytes);
  }

  // Reference build using the fetched/download path; then offline builds using downloadsDir must match byte-for-byte.
  const fetched = await buildRelease(sha, web, join(temporary, 'fetched-ref'), { cwd, check: () => {}, runtimes: localRuntimes, download: fakeDownload });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('Network fetch must not be called when downloadsDir is set'); };
  try {
    const fromHash = await buildRelease(sha, web, join(temporary, 'local-hash'), { cwd, check: () => {}, runtimes: localRuntimes, downloadsDir: byHash });
    const fromName = await buildRelease(sha, web, join(temporary, 'local-name'), { cwd, check: () => {}, runtimes: localRuntimes, downloadsDir: byName });
    assert.equal(fromHash.buildId, fetched.buildId);
    assert.equal(fromHash.archiveSha256, fetched.archiveSha256);
    assert.deepEqual(await readFile(fromHash.archive), await readFile(fetched.archive));
    assert.equal(fromName.buildId, fetched.buildId);
    assert.equal(fromName.archiveSha256, fetched.archiveSha256);
    assert.deepEqual(await readFile(fromName.archive), await readFile(fetched.archive));
  } finally { globalThis.fetch = originalFetch; }

  // Wrong hash in <sha256> is refused even when a valid <filename> exists alongside it.
  const [firstUrl, first] = [...pinnedFiles.entries()][0];
  const badHashDir = await mkdtemp(join(temporary, 'downloads-bad-hash-'));
  await writeFile(join(badHashDir, first.sha256), Buffer.from('tampered'));
  await writeFile(join(badHashDir, first.filename), first.bytes);
  await assert.rejects(readPinned(badHashDir)(firstUrl, first.sha256), /checksum differs from its pin/u);

  // Wrong hash in <filename> is refused.
  const badNameDir = await mkdtemp(join(temporary, 'downloads-bad-name-'));
  await writeFile(join(badNameDir, first.filename), Buffer.from('tampered'));
  await assert.rejects(readPinned(badNameDir)(firstUrl, first.sha256), /checksum differs from its pin/u);

  // Missing file fails closed and leaves no output directory.
  const incompleteDir = await mkdtemp(join(temporary, 'downloads-missing-'));
  for (const [url, { bytes, sha256 }] of pinnedFiles.entries()) if (url !== firstUrl) await writeFile(join(incompleteDir, sha256), bytes);
  const missingOut = join(temporary, 'local-missing');
  await assert.rejects(buildRelease(sha, web, missingOut, { cwd, check: () => {}, runtimes: localRuntimes, downloadsDir: incompleteDir }), /Missing local download/u);
  assert.equal(await stat(missingOut).catch(() => null), null);

  // Symlinks (at <sha256>, at <filename>, or dangling) and directories are refused.
  const targetFile = join(temporary, 'symlink-target');
  await writeFile(targetFile, first.bytes);
  const symlinkHashDir = await mkdtemp(join(temporary, 'downloads-link-hash-'));
  await symlink(targetFile, join(symlinkHashDir, first.sha256));
  await assert.rejects(readPinned(symlinkHashDir)(firstUrl, first.sha256), /not a regular file/u);

  const symlinkNameDir = await mkdtemp(join(temporary, 'downloads-link-name-'));
  await symlink(targetFile, join(symlinkNameDir, first.filename));
  await assert.rejects(readPinned(symlinkNameDir)(firstUrl, first.sha256), /not a regular file/u);

  const danglingDir = await mkdtemp(join(temporary, 'downloads-dangling-'));
  await symlink(join(temporary, 'does-not-exist'), join(danglingDir, first.sha256));
  await assert.rejects(readPinned(danglingDir)(firstUrl, first.sha256), /not a regular file/u);

  const subdirCache = await mkdtemp(join(temporary, 'downloads-subdir-'));
  await mkdir(join(subdirCache, first.sha256));
  await assert.rejects(readPinned(subdirCache)(firstUrl, first.sha256), /not a regular file/u);

  // Invalid downloadsDir or conflicting download option fails closed.
  await assert.rejects(buildRelease(sha, web, join(temporary, 'local-nodir'), { cwd, check: () => {}, runtimes: localRuntimes, downloadsDir: join(temporary, 'absent') }), /Downloads directory does not exist/u);
  await assert.rejects(buildRelease(sha, web, join(temporary, 'local-both'), { cwd, check: () => {}, runtimes: localRuntimes, downloadsDir: byHash, download: fakeDownload }), /either downloadsDir or download/u);
});

test('build CLI accepts --downloads-dir and rejects malformed flags', () => {
  assert.deepEqual(parseCliArgs([sha, 'web', 'out']), { source: sha, web: 'web', output: 'out', unmerged: false, downloadsDir: undefined });
  assert.deepEqual(parseCliArgs(['--unmerged', '--downloads-dir', '/tmp/dl', sha, 'web', 'out']), { source: sha, web: 'web', output: 'out', unmerged: true, downloadsDir: '/tmp/dl' });
  assert.deepEqual(parseCliArgs(['--downloads-dir=/tmp/dl', '--unmerged', sha, 'web', 'out']), { source: sha, web: 'web', output: 'out', unmerged: true, downloadsDir: '/tmp/dl' });
  assert.throws(() => parseCliArgs(['--downloads-dir']), /Usage:/u);
  assert.throws(() => parseCliArgs(['--downloads-dir=', sha, 'web', 'out']), /Usage:/u);
  assert.throws(() => parseCliArgs(['--downloads-dir', '/a', '--downloads-dir', '/b', sha, 'web', 'out']), /Usage:/u);
  assert.throws(() => parseCliArgs(['--unknown', sha, 'web', 'out']), /Unknown option: --unknown/u);

  const { status, stderr } = spawnSync(process.execPath, [join(cwd, 'deploy/release/build.mjs'), '--unmerged', '--downloads-dir', join(temporary, 'no-such-dir'), sha, web, join(temporary, 'cli-out')], { encoding: 'utf8' });
  assert.notEqual(status, 0);
  assert.match(stderr, /Downloads directory does not exist/u);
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
