// Build the one release artifact from an exact commit and its web build: server, web files, units and pinned runtimes.
// Runs off-host, reads no credential, runs no code of npm packages and fetches only the pinned URLs (or reads a local directory).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyArtifact } from '../../scripts/frontend-prepare.mjs';
import { describeNotices } from '../../server/policy-proof.mjs';
import { describeRelease, packRelease } from './release.mjs';

// The checkout this script and the web build's rules come from. The release is built from it, whatever directory it is started in.
const CHECKOUT = fileURLToPath(new URL('../../', import.meta.url));
export const ARCHIVE = 'justup-release.tar.gz';
export const POLICY_PROOF = 'policy-proof.json';
export const SETTINGS_FILE = 'settings.json';
const UNIT = /^deploy\/(?:[^/]+\/)+([^/]+\.(?:service|timer|slice|socket|mount))$/u;
// Installed by root on the host: the deployment command, service users and login rule.
const HOST_FILE = /^deploy\/host\/(justup[^/]*)$/u;
// What runs on the host. The archive holds these modules, everything they reach and nothing else.
export const ENTRY_POINTS = [
  'server/main.mjs', 'server/runner.mjs', 'server/ingest.mjs', 'deploy/host/alert.mjs', 'deploy/host/network-probe.mjs', 'deploy/host/backup.mjs', 'deploy/host/operator.mjs',
  // Operator commands on the application database.
  'server/delete-account.mjs', 'server/opening-mail.mjs', 'server/product-records-cli.mjs', 'server/remove-posting.mjs', 'scripts/company-requests/setup.mjs', 'scripts/hiring-wire/enqueue.mjs', 'scripts/hiring-wire/check-snapshot.mjs',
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

function urlFileName(url) {
  let pathname;
  try { pathname = new URL(url).pathname; } catch { return null; }
  const name = posix.basename(pathname);
  return /^[A-Za-z0-9._+-]+$/u.test(name) && name !== '.' && name !== '..' ? name : null;
}

async function readRegularFile(path) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw new Error(`Local download is not a regular file: ${path}`);
    return await handle.readFile();
  } catch (error) {
    if (error?.code === 'ELOOP') throw new Error(`Local download is not a regular file: ${path}`);
    throw error;
  } finally {
    await handle?.close();
  }
}

// Read pinned runtime downloads from a local directory without contacting the network (for example, while GitHub is down).
// Files may be stored under their 64-character SHA-256 digest (preferred) or their URL filename; symlinks and pin mismatches are refused.
export function readPinned(directory) {
  return async (url, sha256) => {
    if (!/^[a-f0-9]{64}$/u.test(sha256)) throw new Error(`Invalid SHA-256 pin for ${url}`);
    const fallback = urlFileName(url);
    let bytes;
    try {
      bytes = await readRegularFile(join(directory, sha256));
    } catch (error) {
      if (error?.code !== 'ENOENT' || !fallback || fallback === sha256) {
        if (error?.code === 'ENOENT') throw new Error(`Missing local download for ${url} (expected ${sha256} in ${directory})`);
        throw error;
      }
      try {
        bytes = await readRegularFile(join(directory, fallback));
      } catch (fallbackError) {
        if (fallbackError?.code === 'ENOENT') throw new Error(`Missing local download for ${url} (expected ${sha256} or ${fallback} in ${directory})`);
        throw fallbackError;
      }
    }
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`Download checksum differs from its pin: ${url}`);
    return bytes;
  };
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

// The web build comes from another machine, because it runs the code of npm packages. Only what its manifest names is taken.
async function placeWeb(root, web, sourceSha, treeSha) {
  const release = await verifyArtifact(web);
  if (release.sourceSha !== sourceSha || release.treeSha !== treeSha) throw new Error('The web build is from another commit');
  for (const path of ['release.json', 'worker.mjs', ...release.assets.map(asset => `assets/${asset.path}`)]) await place(root, `web/${path}`, await readFile(join(web, path)));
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

// The build rules are the checkout's, so it has to be exactly the named commit. A release is
// made from main; a pull request's build says that it is not.
export function checkSource(git, sourceSha, unmerged) {
  if (git('rev-parse', 'HEAD').toString().trim() !== sourceSha) throw new Error('Check out the named commit first: the build rules come from the checkout');
  if (git('status', '--porcelain', '--untracked-files=no').length) throw new Error('Tracked files differ from the commit');
  if (unmerged) return;
  try { git('merge-base', '--is-ancestor', sourceSha, 'refs/remotes/origin/main'); } catch { throw new Error('The commit is not on origin/main as last fetched'); }
}

// `web` is what scripts/frontend-prepare.mjs made of the same commit.
// Tests pass their own checkout, source check, runtimes and download; the command line uses the real ones.
export async function buildRelease(source, web, output, { cwd = CHECKOUT, unmerged = false, check = checkSource, runtimes, downloadsDir, download, entryPoints = ENTRY_POINTS } = {}) {
  if (!/^[a-f0-9]{40}$/u.test(source)) throw new Error('Source must be an exact 40-character commit SHA');
  if (downloadsDir !== undefined && download !== undefined) throw new Error('Specify either downloadsDir or download, not both');
  if (downloadsDir !== undefined) {
    if (typeof downloadsDir !== 'string' || !downloadsDir.trim()) throw new Error('Downloads directory must be a non-empty path');
    if (!(await stat(downloadsDir).catch(() => null))?.isDirectory()) throw new Error(`Downloads directory does not exist: ${downloadsDir}`);
  }
  const fetchRuntime = download ?? (downloadsDir !== undefined ? readPinned(downloadsDir) : fetchPinned);
  const git = (...args) => execFileSync('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const sourceSha = git('rev-parse', '--verify', `${source}^{commit}`).toString().trim();
  check(git, sourceSha, unmerged);
  runtimes ??= JSON.parse(git('show', `${sourceSha}:deploy/release/runtimes.json`).toString());
  const treeSha = git('rev-parse', `${sourceSha}^{tree}`).toString().trim();
  const out = join(await realpath(dirname(resolve(output))), basename(resolve(output)));
  const inside = relative(await realpath(cwd), out);
  if (inside === '' || inside !== '..' && !inside.startsWith(`..${sep}`)) throw new Error('Release output must be outside the source checkout');
  await mkdir(out);
  const scratch = await mkdtemp(join(tmpdir(), 'justup-release-build-'));
  try {
    const root = join(scratch, 'release');
    await mkdir(root);
    await placeWeb(root, web, sourceSha, treeSha);
    await placeSource(root, git, sourceSha, entryPoints);
    await placeSettings(root, git, sourceSha);
    await importModules(join(root, 'app'));
    await placeRuntimes(root, runtimes, scratch, fetchRuntime);
    const noticesSha256 = await placePolicyProof(root, sourceSha);
    const { SCHEMA_VERSION: schemaVersion } = await import(pathToFileURL(join(root, 'app/server/schema.mjs')).href);
    const versions = Object.fromEntries(Object.entries(runtimes).map(([name, { version }]) => [name, version]));
    const release = await describeRelease(root, { sourceSha, treeSha, runtimes: versions, schemaVersion, unmerged });
    const archiveSha256 = await packRelease(root, join(out, ARCHIVE));
    return { buildId: release.buildId, onMain: !unmerged, sourceSha, treeSha, runtimes: versions, noticesSha256, archive: join(out, ARCHIVE), archiveSha256 };
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

const USAGE = 'Usage: node deploy/release/build.mjs [--unmerged] [--downloads-dir <directory>] <exact-commit> <web-build> <new-output-directory>';

export function parseCliArgs(argv) {
  let unmerged = false, downloadsDir;
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') { positional.push(...argv.slice(index + 1)); break; }
    if (arg === '--unmerged') { unmerged = true; continue; }
    if (arg === '--downloads-dir') {
      if (downloadsDir !== undefined || index + 1 >= argv.length) throw new Error(USAGE);
      downloadsDir = argv[++index];
      continue;
    }
    if (arg.startsWith('--downloads-dir=')) {
      if (downloadsDir !== undefined) throw new Error(USAGE);
      downloadsDir = arg.slice('--downloads-dir='.length);
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}\n${USAGE}`);
    positional.push(arg);
  }
  if (positional.length !== 3 || (downloadsDir !== undefined && !downloadsDir)) throw new Error(USAGE);
  return { source: positional[0], web: positional[1], output: positional[2], unmerged, downloadsDir };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  // Release files and directories are writable by their owner only.
  process.umask(0o022);
  const { source, web, output, unmerged, downloadsDir } = parseCliArgs(process.argv.slice(2));
  console.log(JSON.stringify(await buildRelease(source, web, output, { unmerged, downloadsDir }), null, 2));
}
