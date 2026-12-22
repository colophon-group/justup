// Build the one release artifact from an exact commit: server, web build, units and pinned runtimes.
// Runs off-host, reads no credential and contacts only the npm registry and the pinned download URLs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepare } from '../../scripts/frontend-prepare.mjs';
import { describeNotices } from '../../server/policy-proof.mjs';
import { describeRelease, packRelease } from './release.mjs';

export const RUNTIMES = JSON.parse(await readFile(new URL('./runtimes.json', import.meta.url), 'utf8'));
export const ARCHIVE = 'justup-release.tar.gz';
export const POLICY_PROOF = 'policy-proof.json';
export const SETTINGS_FILE = 'settings.json';
const UNIT = /^deploy\/(?:[^/]+\/)+([^/]+\.(?:service|timer|slice|socket|mount))$/u;
// Installed by root on the host: the deployment command, service users and login rule.
const HOST_FILE = /^deploy\/host\/(justup[^/]*)$/u;
// What runs on the host. The archive holds these modules, everything they reach and nothing else.
export const ENTRY_POINTS = [
  'server/main.mjs', 'server/runner.mjs', 'server/ingest.mjs',
  // Operator commands on the application database.
  'server/product-records-cli.mjs', 'scripts/company-requests/setup.mjs', 'scripts/hiring-wire/enqueue.mjs', 'scripts/hiring-wire/check-snapshot.mjs',
  // Qualifies the JEV provider with the runner's key, limits and database; it refuses to run anywhere but the host.
  'server/evals/jev-qualification-cli.mjs',
];

async function place(root, path, bytes, mode = 0o644) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), bytes, { flag: 'wx' });
  await chmod(join(root, path), mode);
}

// The files a module names: static and dynamic imports, and data read beside it through import.meta.url.
// A name computed at run time cannot be followed, so it is refused.
function references(name, source) {
  if (/\bimport\(\s*[^'"\s]|\bnew URL\(\s*[^'"\s][^,()]*,\s*import\.meta\.url/u.test(source)) throw new Error(`Computed module or data path: ${name}`);
  const found = [];
  for (const [, , specifier] of source.matchAll(/(?:\bfrom\s*|\bimport\s*|\bimport\(\s*)(['"])([\w@.][\w@./:-]*)\1/gu)) {
    if (specifier.startsWith('node:')) continue;
    if (!/^\.{1,2}\//u.test(specifier)) throw new Error(`Import of a package that is not shipped: ${specifier} in ${name}`);
    found.push(specifier);
  }
  for (const [, , path] of source.matchAll(/\bnew URL\(\s*(['"])([^'"\n]+)\1\s*,\s*import\.meta\.url/gu)) found.push(path);
  return found.map(path => posix.join(posix.dirname(name), path));
}

async function placeSource(root, git, sourceSha, entryPoints) {
  const blobs = new Map();
  for (const entry of git('ls-tree', '-rz', '--full-tree', sourceSha).toString().split('\0').filter(Boolean)) {
    const split = entry.indexOf('\t');
    blobs.set(entry.slice(split + 1), /^100(?:644|755) blob ([a-f0-9]+)$/u.exec(entry.slice(0, split))?.[1]);
  }
  const read = (name, from) => {
    if (!blobs.get(name)) throw new Error(`Not a regular committed file: ${name}${from ? `, named by ${from}` : ''}`);
    if (/\.test\.mjs$|\.(?:env|pem|key|sqlite)$/iu.test(name)) throw new Error(`Refusing release input: ${name}`);
    return git('cat-file', 'blob', blobs.get(name));
  };
  const reached = new Map(entryPoints.map(name => [name, null]));
  // A Map visits the entries added while it is iterated, so this follows every reference once.
  for (const [name, from] of reached) {
    const bytes = read(name, from);
    await place(root, `app/${name}`, bytes);
    for (const next of name.endsWith('.mjs') ? references(name, bytes.toString()) : []) if (!reached.has(next)) reached.set(next, name);
  }
  for (const name of blobs.keys()) {
    const unit = UNIT.exec(name), file = unit ? null : HOST_FILE.exec(name);
    if (unit) await place(root, `units/${unit[1]}`, read(name));
    if (file) await place(root, `host/${file[1]}`, read(name));
  }
}

// Import every shipped module away from the checkout, so one that cannot load fails the build, not the host.
async function importModules(app) {
  const modules = (await readdir(app, { recursive: true })).filter(name => name.endsWith('.mjs')).sort();
  // Entry points start themselves when argv names them, so the list arrives on standard input.
  const program = "import { readFileSync } from 'node:fs'; for (const url of JSON.parse(readFileSync(0, 'utf8'))) await import(url);";
  execFileSync(process.execPath, ['--input-type=module', '-e', program], { cwd: app, env: {}, timeout: 60_000,
    input: JSON.stringify(modules.map(name => pathToFileURL(join(app, name)).href)), stdio: ['pipe', 'ignore', 'inherit'] });
}

export async function fetchPinned(url, sha256) {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`Download failed with ${response.status}: ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`Download checksum differs from its pin: ${url}`);
  return bytes;
}

async function placeRuntimes(root, runtimes, scratch, download) {
  for (const { files } of Object.values(runtimes)) for (const { url, sha256, path, members } of files) {
    const bytes = await download(url, sha256);
    const placed = members ? await unpack(bytes, members, scratch) : [[path, bytes]];
    for (const [target, content] of placed) {
      const executable = target.includes('/bin/');
      // ELF, machine 0xB7 (AArch64): a pin for another platform must not reach the host.
      if (executable && (content.readUInt32BE(0) !== 0x7f454c46 || content.readUInt16LE(18) !== 0xb7)) throw new Error(`Not a linux-arm64 executable: ${url}`);
      await place(root, target, content, executable ? 0o755 : 0o644);
    }
  }
}

async function unpack(bytes, members, scratch) {
  const directory = await mkdtemp(join(scratch, 'archive-')), archive = join(directory, 'archive.tar.gz'), names = Object.keys(members);
  await writeFile(archive, bytes);
  execFileSync('tar', ['-xzf', archive, '-C', directory, ...names]);
  return Promise.all(names.map(async name => {
    if (!(await lstat(join(directory, name))).isFile()) throw new Error(`Archive member is not a regular file: ${name}`);
    return [members[name], await readFile(join(directory, name))];
  }));
}

// The proof of the notices in this web build. justup-deploy gives it to the API with the origin of the site.
async function placePolicyProof(root, sourceSha) {
  const { assetsSha256 } = JSON.parse(await readFile(join(root, 'web/release.json'), 'utf8'));
  const notices = await describeNotices(path => readFile(join(root, 'web/assets', path), 'utf8'));
  await place(root, POLICY_PROOF, `${JSON.stringify({ sourceCommit: sourceSha, assetsSha256, ...notices }, null, 2)}\n`);
  return notices.noticesSha256;
}

// The settings of this commit, as data for justup-deploy. The module imports nothing.
async function placeSettings(root, git, sourceSha) {
  const source = git('show', `${sourceSha}:deploy/host/settings.mjs`).toString();
  const { shippedSettings } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  await place(root, SETTINGS_FILE, `${JSON.stringify(shippedSettings(), null, 2)}\n`);
}

// Tests pass their own runtimes, download and web build; the command line uses the pinned ones.
export async function buildRelease(source, output, { cwd = process.cwd(), runtimes = RUNTIMES, download = fetchPinned, buildWeb = prepare, entryPoints = ENTRY_POINTS } = {}) {
  if (!/^[a-f0-9]{40}$/u.test(source)) throw new Error('Source must be an exact 40-character commit SHA');
  const git = (...args) => execFileSync('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
  const sourceSha = git('rev-parse', '--verify', `${source}^{commit}`).toString().trim();
  const treeSha = git('rev-parse', `${sourceSha}^{tree}`).toString().trim();
  const out = join(await realpath(dirname(resolve(output))), basename(resolve(output)));
  const inside = relative(await realpath(cwd), out);
  if (inside === '' || inside !== '..' && !inside.startsWith(`..${sep}`)) throw new Error('Release output must be outside the source checkout');
  await mkdir(out);
  const scratch = await mkdtemp(join(tmpdir(), 'justup-release-build-'));
  try {
    const root = join(scratch, 'release');
    await placeSource(root, git, sourceSha, entryPoints);
    await placeSettings(root, git, sourceSha);
    await importModules(join(root, 'app'));
    await placeRuntimes(root, runtimes, scratch, download);
    await buildWeb(sourceSha, join(root, 'web'), cwd);
    const noticesSha256 = await placePolicyProof(root, sourceSha);
    const versions = Object.fromEntries(Object.entries(runtimes).map(([name, { version }]) => [name, version]));
    const release = await describeRelease(root, { sourceSha, treeSha, runtimes: versions });
    const archiveSha256 = await packRelease(root, join(out, ARCHIVE));
    return { buildId: release.buildId, sourceSha, treeSha, runtimes: versions, noticesSha256, archive: join(out, ARCHIVE), archiveSha256 };
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  // Release files and directories are writable by their owner only.
  process.umask(0o022);
  if (process.argv.length !== 4) throw new Error('Usage: node deploy/release/build.mjs <exact-commit> <new-output-directory>');
  console.log(JSON.stringify(await buildRelease(process.argv[2], process.argv[3]), null, 2));
}
