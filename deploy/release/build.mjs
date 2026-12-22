// Build the one release artifact from an exact commit: server, web build, units and pinned runtimes.
// Runs off-host, reads no credential and contacts only the npm registry and the pinned download URLs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepare } from '../../scripts/frontend-prepare.mjs';
import { describeRelease, packRelease } from './release.mjs';

export const RUNTIMES = JSON.parse(await readFile(new URL('./runtimes.json', import.meta.url), 'utf8'));
export const ARCHIVE = 'justup-release.tar.gz';
const UNIT = /^deploy\/(?:[^/]+\/)+([^/]+\.(?:service|timer|slice|socket|mount))$/u;

async function place(root, path, bytes, mode = 0o644) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), bytes, { flag: 'wx' });
  await chmod(join(root, path), mode);
}

// The server and the operator commands that work on its database go to app/, unit files to units/.
function releasePath(name) {
  if (/^(?:server|scripts\/company-requests|scripts\/hiring-wire)\//u.test(name)) return /\.test\.mjs$|\.md$|\.d\.mts$/u.test(name) ? null : `app/${name}`;
  const unit = UNIT.exec(name);
  return unit ? `units/${unit[1]}` : null;
}

async function placeSource(root, git, sourceSha) {
  for (const entry of git('ls-tree', '-rz', '--full-tree', sourceSha).toString().split('\0').filter(Boolean)) {
    const [description, name] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)];
    const path = releasePath(name);
    if (!path) continue;
    const blob = /^100(?:644|755) blob ([a-f0-9]+)$/u.exec(description);
    if (!blob) throw new Error(`Release inputs must be regular committed files: ${name}`);
    if (/\.(?:env|pem|key|sqlite)$/iu.test(name)) throw new Error(`Refusing release input: ${name}`);
    await place(root, path, git('cat-file', 'blob', blob[1]));
  }
}

// Import every shipped module away from the checkout, so a missing file or package fails the build, not the host.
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

// Tests pass their own runtimes, download and web build; the command line uses the pinned ones.
export async function buildRelease(source, output, { cwd = process.cwd(), runtimes = RUNTIMES, download = fetchPinned, buildWeb = prepare } = {}) {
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
    await placeSource(root, git, sourceSha);
    await importModules(join(root, 'app'));
    await placeRuntimes(root, runtimes, scratch, download);
    await buildWeb(sourceSha, join(root, 'web'), cwd);
    const versions = Object.fromEntries(Object.entries(runtimes).map(([name, { version }]) => [name, version]));
    const release = await describeRelease(root, { sourceSha, treeSha, runtimes: versions });
    const archiveSha256 = await packRelease(root, join(out, ARCHIVE));
    return { buildId: release.buildId, sourceSha, treeSha, runtimes: versions, archive: join(out, ARCHIVE), archiveSha256 };
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (process.argv.length !== 4) throw new Error('Usage: node deploy/release/build.mjs <exact-commit> <new-output-directory>');
  console.log(JSON.stringify(await buildRelease(process.argv[2], process.argv[3]), null, 2));
}
