// The release format: a file tree described by release.json, and the archive that carries it.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createGzip } from 'node:zlib';

export const MANIFEST = 'release.json';
export const PLATFORM = 'linux-arm64';
const byPath = (a, b) => a.path < b.path ? -1 : 1;

async function fileDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Set-ID and sticky bits, and write access for group or others.
const UNSAFE_MODE = 0o7022;
async function checkedMode(root, path) {
  const metadata = await lstat(join(root, path));
  if (metadata.mode & UNSAFE_MODE) throw new Error(`Unsafe mode ${(metadata.mode & 0o7777).toString(8)}: ${path || 'release root'}`);
  return metadata;
}

// Every regular file under the release root except the manifest. Links, devices, hidden names and unsafe modes are refused.
async function inventory(root) {
  const files = [];
  await checkedMode(root, MANIFEST).catch(error => { if (error.code !== 'ENOENT') throw error; });
  async function walk(prefix) {
    await checkedMode(root, prefix);
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (path === MANIFEST) continue;
      if (!/^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/u.test(entry.name)) throw new Error(`Refusing release file name: ${path}`);
      if (entry.isDirectory()) { await walk(`${path}/`); continue; }
      if (!entry.isFile()) throw new Error(`Release contains a nonregular file: ${path}`);
      const metadata = await checkedMode(root, path);
      files.push({ path, mode: metadata.mode & 0o111 ? '755' : '644', bytes: metadata.size, sha256: await fileDigest(join(root, path)) });
    }
  }
  await walk('');
  return files.sort(byPath);
}

// The build ID names the content: equal source, runtimes and files give an equal ID. A release of a commit that is not
// on main has `unmerged: true`, which is part of its ID, so the mark cannot be taken off. `schemaVersion` is that of the
// database it opens: justup-deploy compares it with the file.
const buildIdOf = ({ sourceSha, treeSha, platform, runtimes, schemaVersion, files, unmerged }) =>
  createHash('sha256').update(JSON.stringify({ sourceSha, treeSha, platform, runtimes, schemaVersion, files, unmerged })).digest('hex');

const checkSchemaVersion = value => { if (!Number.isSafeInteger(value) || value < 1) throw new Error('The release does not say which database schema it has'); };

export async function describeRelease(root, { sourceSha, treeSha, runtimes, schemaVersion, unmerged = false }) {
  checkSchemaVersion(schemaVersion);
  const content = { sourceSha, treeSha, platform: PLATFORM, runtimes, schemaVersion, files: await inventory(root), ...(unmerged ? { unmerged } : {}) };
  const release = { buildId: buildIdOf(content), ...content };
  await writeFile(join(root, MANIFEST), `${JSON.stringify(release, null, 2)}\n`, { flag: 'wx' });
  return release;
}

export async function verifyRelease(root) {
  const metadata = await lstat(root);
  if (!metadata.isDirectory()) throw new Error('Release root must be a directory');
  const release = JSON.parse(await readFile(join(root, MANIFEST), 'utf8'));
  if (!/^[a-f0-9]{40}$/u.test(release.sourceSha) || !/^[a-f0-9]{40}$/u.test(release.treeSha)) throw new Error('Invalid release source identity');
  checkSchemaVersion(release.schemaVersion);
  if (release.platform !== PLATFORM) throw new Error('Release is for another platform');
  if (JSON.stringify(await inventory(root)) !== JSON.stringify(release.files)) throw new Error('Release files differ from the manifest');
  if (buildIdOf(release) !== release.buildId) throw new Error('Release build ID differs from its content');
  return release;
}

function header({ path, mode, bytes }) {
  let name = path, prefix = '';
  if (name.length > 100) {
    const split = path.lastIndexOf('/', 155);
    prefix = path.slice(0, split); name = path.slice(split + 1);
    if (split < 1 || name.length > 100) throw new Error(`Release path is too long: ${path}`);
  }
  const block = Buffer.alloc(512), octal = (value, width) => `${value.toString(8).padStart(width - 1, '0')}\0`;
  const put = (text, offset) => block.write(text, offset, 'latin1');
  put(name, 0); put(octal(parseInt(mode, 8), 8), 100); put(octal(0, 8), 108); put(octal(0, 8), 116);
  put(octal(bytes, 12), 124); put(octal(0, 12), 136); put('        ', 148); put('0', 156);
  put('ustar\x0000', 257); put(prefix, 345);
  put(`${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

// A plain ustar archive with root ownership, zero times and sorted names, whatever the build machine's tar does.
export async function packRelease(root, archive) {
  const release = await verifyRelease(root);
  const manifest = { path: MANIFEST, mode: '644', bytes: (await lstat(join(root, MANIFEST))).size };
  async function* blocks() {
    for (const file of [manifest, ...release.files]) {
      yield header(file);
      yield* createReadStream(join(root, file.path));
      yield Buffer.alloc((512 - file.bytes % 512) % 512);
    }
    yield Buffer.alloc(1024);
  }
  await pipeline(Readable.from(blocks()), createGzip({ level: 9 }), createWriteStream(archive, { flags: 'wx' }));
  return fileDigest(archive);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (process.argv.length !== 3) throw new Error('Usage: node deploy/release/release.mjs <extracted-release-directory>');
  const { buildId, sourceSha } = await verifyRelease(process.argv[2]);
  console.log(JSON.stringify({ buildId, sourceSha }, null, 2));
}
