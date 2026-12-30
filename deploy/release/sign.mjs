// Sign a verified release archive and configuration digests with the owner's SSH key.
// Runs on the owner's machine (away from agents and host credentials) and writes statement.json + statement.json.sig.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyRelease } from './release.mjs';

const CHECKOUT = fileURLToPath(new URL('../../', import.meta.url));
export const REPO = 'colophon-group/justup';
export const SIGNER_WORKFLOW = 'colophon-group/justup/.github/workflows/release.yml';
export const SOURCE_REF = 'refs/heads/main';
export const NAMESPACE = 'justup-release';
export const STATEMENT_FILE = 'statement.json';
export const SIGNATURE_FILE = 'statement.json.sig';
export const STATEMENT_LIMIT = 4096;
export const SIGNATURE_LIMIT = 4096;

const CONFIG_FILES_LIMIT = 16;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const COMMIT_HEX = /^[a-f0-9]{40}$/u;
const SAFE_NAME = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/u;
const ISO_UTC = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?!24)[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/u;
const REASON_TEXT = /^[\x20-\x7e]{1,200}$/u;

const USAGE =
  'Usage: node deploy/release/sign.mjs --key <ssh-private-key> [--emergency <reason>] [--no-return | --oldest-allowed <utc>] ' +
  '[--last-commit <sha> | --previous-statement <path>] <archive> <config-digests-or-dir> <output-directory>';

function formatUtc(date) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime()) || value.getTime() <= 0) throw new Error('Invalid signing timestamp');
  return value.toISOString().replace(/\.\d{3}Z$/u, 'Z');
}

function parseUtc(value, label) {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) throw new Error(`${label} must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)`);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || formatUtc(parsed) !== value) throw new Error(`${label} is not a valid UTC timestamp: ${value}`);
  return parsed;
}

async function fileSha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function readRegularFile(path, label) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw new Error(`${label} is not a regular file: ${path}`);
    return await handle.readFile();
  } catch (error) {
    if (error?.code === 'ELOOP') throw new Error(`${label} must not be a symbolic link: ${path}`);
    throw error;
  } finally {
    await handle?.close();
  }
}

function validateConfigDigests(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Configuration digests must be a JSON object');
  const entries = Object.entries(raw);
  if (entries.length < 1 || entries.length > CONFIG_FILES_LIMIT) throw new Error(`Configuration digests must list between 1 and ${CONFIG_FILES_LIMIT} files`);
  const sorted = {};
  for (const [name, digest] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!SAFE_NAME.test(name)) throw new Error(`Invalid configuration file name: ${name}`);
    if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) throw new Error(`Invalid SHA-256 digest for ${name}`);
    sorted[name] = digest;
  }
  return sorted;
}

async function loadConfigDigests(input) {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    return validateConfigDigests('configDigests' in input ? input.configDigests : input);
  }
  if (typeof input !== 'string' || !input) throw new Error('Configuration digests path is required');
  const target = resolve(input), info = await lstat(target);
  if (info.isDirectory()) {
    const map = {};
    for (const entry of await readdir(target, { withFileTypes: true })) {
      if (!SAFE_NAME.test(entry.name)) throw new Error(`Invalid configuration file name: ${entry.name}`);
      if (!entry.isFile()) throw new Error(`Configuration directory holds a nonregular entry: ${entry.name}`);
      const bytes = await readRegularFile(join(target, entry.name), `config/${entry.name}`);
      map[entry.name] = createHash('sha256').update(bytes).digest('hex');
    }
    return validateConfigDigests(map);
  }
  if (!info.isFile()) throw new Error(`Configuration digests path is neither a file nor a directory: ${input}`);
  let parsed;
  try { parsed = JSON.parse((await readRegularFile(target, 'config digests')).toString('utf8')); }
  catch { throw new Error(`Configuration digests file is not valid JSON: ${input}`); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Configuration digests file must contain a JSON object');
  return validateConfigDigests('configDigests' in parsed ? parsed.configDigests : parsed);
}

function defaultRun(command, args, { cwd, interactive = false } = {}) {
  if (interactive) {
    execFileSync(command, args, { cwd, stdio: ['inherit', 'pipe', 'inherit'], timeout: 300_000 });
    return '';
  }
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
}

async function extractAndVerifyArchive(archivePath, scratch, run, cwd) {
  const extracted = join(scratch, 'release');
  await mkdir(extracted, { mode: 0o755 });
  // Ensure extracted permissions match release.mjs's umask 022 contract.
  const previousUmask = process.umask(0o022);
  try {
    run('tar', ['-xzf', archivePath, '-C', extracted], { cwd });
  } finally {
    process.umask(previousUmask);
  }
  const release = await verifyRelease(extracted);
  let expectedConfigFiles = null;
  const settingsPath = join(extracted, 'settings.json');
  if ((await stat(settingsPath).catch(() => null))?.isFile()) {
    const shipped = JSON.parse(await readFile(settingsPath, 'utf8'));
    expectedConfigFiles = [...new Set(shipped.settings.flatMap(entry => entry.in.map(place => place.split(':')[0])))].sort();
  }
  return { release, expectedConfigFiles };
}

async function readPreviousStatement(path) {
  const raw = await readRegularFile(resolve(path), 'previous statement');
  if (raw.length > STATEMENT_LIMIT) throw new Error('Previous statement exceeds 4 KiB');
  const parsed = JSON.parse(raw.toString('utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Previous statement must be a JSON object');
  if (typeof parsed.commit !== 'string' || !COMMIT_HEX.test(parsed.commit)) throw new Error('Previous statement has an invalid commit');
  if (parsed.oldestAllowed !== null && parsed.oldestAllowed !== undefined) parseUtc(parsed.oldestAllowed, 'previous oldestAllowed');
  return parsed;
}

export async function signRelease({
  archive,
  configDigests,
  key,
  outputDir,
  emergency,
  noReturn = false,
  oldestAllowed,
  lastCommit,
  previousStatement,
  repo = REPO,
  signerWorkflow = SIGNER_WORKFLOW,
  sourceRef = SOURCE_REF,
  now = () => new Date(),
  cwd = CHECKOUT,
  run = defaultRun,
  log = message => process.stderr.write(`${message}\n`),
} = {}) {
  if (!archive || !key || !outputDir) throw new Error('archive, key, and outputDir are required');
  if (noReturn && oldestAllowed !== undefined && oldestAllowed !== null) throw new Error('Pass either --no-return or --oldest-allowed, not both');
  if (lastCommit && previousStatement) throw new Error('Pass either --last-commit or --previous-statement, not both');

  const isEmergency = emergency !== undefined;
  let reason;
  if (isEmergency) {
    if (typeof emergency !== 'string' || emergency.trim() !== emergency || !REASON_TEXT.test(emergency)) {
      throw new Error('Emergency reason must be 1 to 200 printable ASCII characters with no leading or trailing whitespace');
    }
    reason = emergency;
  }

  const archivePath = resolve(archive), keyPath = resolve(key), outDir = resolve(outputDir);
  if (!(await stat(archivePath).catch(() => null))?.isFile()) throw new Error(`Release archive not found: ${archive}`);
  if (!(await stat(keyPath).catch(() => null))?.isFile()) throw new Error(`SSH signing key not found: ${key}`);

  const prev = previousStatement ? await readPreviousStatement(previousStatement) : null;
  const sinceCommit = lastCommit ?? prev?.commit ?? null;
  if (sinceCommit !== null && !COMMIT_HEX.test(sinceCommit)) throw new Error('Last signed commit must be a 40-character commit SHA');

  const signedAt = formatUtc(typeof now === 'function' ? now() : now);
  const signedDate = parseUtc(signedAt, 'signedAt');
  let resolvedOldest = null;
  if (noReturn) {
    resolvedOldest = signedAt;
  } else if (oldestAllowed !== undefined && oldestAllowed !== null) {
    if (parseUtc(oldestAllowed, 'oldestAllowed') > signedDate) throw new Error('oldestAllowed cannot be later than signedAt');
    resolvedOldest = oldestAllowed;
  } else if (prev?.oldestAllowed) {
    if (parseUtc(prev.oldestAllowed, 'previous oldestAllowed') > signedDate) throw new Error('Previous oldestAllowed is later than signedAt');
    resolvedOldest = prev.oldestAllowed;
  }

  const configSha256 = await loadConfigDigests(configDigests);
  const archiveSha256 = await fileSha256(archivePath);

  const scratch = await mkdtemp(join(tmpdir(), 'justup-sign-'));
  try {
    if (!isEmergency) {
      // Verify GitHub build-provenance attestation BEFORE unpacking the tarball on the owner's machine.
      run('gh', [
        'attestation', 'verify', archivePath,
        '--repo', repo,
        '--signer-workflow', signerWorkflow,
        '--source-ref', sourceRef,
        '--deny-self-hosted-runners',
      ], { cwd });
    }

    const { release, expectedConfigFiles } = await extractAndVerifyArchive(archivePath, scratch, run, cwd);
    if (!isEmergency && release.unmerged) throw new Error('Refusing to sign an unmerged release without --emergency');
    if (expectedConfigFiles) {
      const provided = Object.keys(configSha256);
      const missing = expectedConfigFiles.filter(name => !provided.includes(name));
      const extra = provided.filter(name => !expectedConfigFiles.includes(name));
      if (missing.length || extra.length) {
        const parts = [...(missing.length ? [`missing ${missing.join(', ')}`] : []), ...(extra.length ? [`unexpected ${extra.join(', ')}`] : [])];
        throw new Error(`Configuration digests do not match settings.json in this release: ${parts.join('; ')}`);
      }
    }

    let commits = [];
    if (!isEmergency && sinceCommit) {
      if (sinceCommit === release.sourceSha) {
        log(`No new commits since last signed commit ${sinceCommit}.`);
      } else {
        try {
          const output = String(run('git', ['log', '--oneline', '--no-decorate', `${sinceCommit}..${release.sourceSha}`], { cwd }) ?? '').trim();
          commits = output ? output.split('\n') : [];
          if (commits.length) {
            log(`Commits since ${sinceCommit.slice(0, 12)}:\n${commits.map(line => `  ${line}`).join('\n')}`);
          } else {
            log(`No commits found in ${sinceCommit.slice(0, 12)}..${release.sourceSha.slice(0, 12)}.`);
          }
        } catch {
          log(`Note: could not list commits between ${sinceCommit.slice(0, 12)} and ${release.sourceSha.slice(0, 12)} from local git history.`);
        }
      }
    }

    const statement = {
      buildId: release.buildId,
      commit: release.sourceSha,
      archiveSha256,
      configSha256,
      origin: isEmergency ? 'emergency' : 'main',
      ...(isEmergency ? { reason } : {}),
      signedAt,
      oldestAllowed: resolvedOldest,
    };

    const statementBytes = Buffer.from(`${JSON.stringify(statement, null, 2)}\n`, 'utf8');
    if (statementBytes.length > STATEMENT_LIMIT) throw new Error(`Statement exceeds ${STATEMENT_LIMIT} bytes (${statementBytes.length})`);

    const tmpStatement = join(scratch, STATEMENT_FILE);
    const tmpSignature = join(scratch, SIGNATURE_FILE);
    await writeFile(tmpStatement, statementBytes, { mode: 0o600 });
    run('ssh-keygen', ['-Y', 'sign', '-n', NAMESPACE, '-f', keyPath, tmpStatement], { cwd, interactive: true });
    const signatureBytes = await readRegularFile(tmpSignature, SIGNATURE_FILE);
    if (!signatureBytes.length || signatureBytes.length > SIGNATURE_LIMIT) {
      throw new Error(`Signature size is out of bounds (${signatureBytes.length} bytes)`);
    }

    await mkdir(outDir, { recursive: true });
    const statementPath = join(outDir, STATEMENT_FILE);
    const signaturePath = join(outDir, SIGNATURE_FILE);
    await writeFile(statementPath, statementBytes, { flag: 'wx', mode: 0o644 });
    try {
      await writeFile(signaturePath, signatureBytes, { flag: 'wx', mode: 0o644 });
    } catch (error) {
      await rm(statementPath, { force: true });
      throw error;
    }

    return { statement, statementPath, signaturePath, commits };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function parseCliArgs(argv) {
  let key, emergency, noReturn = false, oldestAllowed, lastCommit, previousStatement;
  const positional = [];
  const takeValue = (index, flag) => {
    if (index + 1 >= argv.length) throw new Error(`Missing value for ${flag}\n${USAGE}`);
    return argv[index + 1];
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') { positional.push(...argv.slice(index + 1)); break; }
    if (arg === '--no-return') { noReturn = true; continue; }
    if (arg === '--key') { if (key !== undefined) throw new Error(USAGE); key = takeValue(index++, arg); continue; }
    if (arg.startsWith('--key=')) { if (key !== undefined) throw new Error(USAGE); key = arg.slice('--key='.length); continue; }
    if (arg === '--emergency') { if (emergency !== undefined) throw new Error(USAGE); emergency = takeValue(index++, arg); continue; }
    if (arg.startsWith('--emergency=')) { if (emergency !== undefined) throw new Error(USAGE); emergency = arg.slice('--emergency='.length); continue; }
    if (arg === '--oldest-allowed') { if (oldestAllowed !== undefined) throw new Error(USAGE); oldestAllowed = takeValue(index++, arg); continue; }
    if (arg.startsWith('--oldest-allowed=')) { if (oldestAllowed !== undefined) throw new Error(USAGE); oldestAllowed = arg.slice('--oldest-allowed='.length); continue; }
    if (arg === '--last-commit') { if (lastCommit !== undefined) throw new Error(USAGE); lastCommit = takeValue(index++, arg); continue; }
    if (arg.startsWith('--last-commit=')) { if (lastCommit !== undefined) throw new Error(USAGE); lastCommit = arg.slice('--last-commit='.length); continue; }
    if (arg === '--previous-statement') { if (previousStatement !== undefined) throw new Error(USAGE); previousStatement = takeValue(index++, arg); continue; }
    if (arg.startsWith('--previous-statement=')) { if (previousStatement !== undefined) throw new Error(USAGE); previousStatement = arg.slice('--previous-statement='.length); continue; }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}\n${USAGE}`);
    positional.push(arg);
  }
  if (!key || positional.length !== 3) throw new Error(USAGE);
  return {
    key,
    emergency,
    noReturn,
    oldestAllowed,
    lastCommit,
    previousStatement,
    archive: positional[0],
    configDigests: positional[1],
    outputDir: positional[2],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  process.umask(0o022);
  try {
    const result = await signRelease(parseCliArgs(process.argv.slice(2)));
    console.log(JSON.stringify({ statementPath: result.statementPath, signaturePath: result.signaturePath, statement: result.statement }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
