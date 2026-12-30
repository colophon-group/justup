// Offline signing tests for sign.mjs: GitHub attestation flags, emergency path, --no-return, commit listing and ssh-keygen verification.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shippedSettings } from '../host/settings.mjs';
import { describeRelease, packRelease } from './release.mjs';
import {
  NAMESPACE,
  REPO,
  SIGNATURE_FILE,
  SIGNER_WORKFLOW,
  SOURCE_REF,
  STATEMENT_FILE,
  STATEMENT_LIMIT,
  parseCliArgs,
  signRelease,
} from './sign.mjs';

process.umask(0o022);

let scratch, keyPath, pubKey, signersFile, configDir, configDigests, mainArchive, mainRelease, mainArchiveSha, unmergedArchive, unmergedRelease, gitRepo, commit1, commit2;

const sha256 = data => createHash('sha256').update(data).digest('hex');

async function makeArchive(name, { sourceSha, unmerged = false, includeSettings = true }) {
  const root = join(scratch, `src-${name}`);
  await mkdir(join(root, 'app'), { recursive: true });
  await writeFile(join(root, 'app/main.mjs'), `// ${name}\n`);
  if (includeSettings) await writeFile(join(root, 'settings.json'), JSON.stringify(shippedSettings()));
  const release = await describeRelease(root, { sourceSha, treeSha: sourceSha, runtimes: { node: '24.24.0' }, schemaVersion: 1, unmerged });
  const archive = join(scratch, `${name}.tar.gz`);
  const archiveSha256 = await packRelease(root, archive);
  return { archive, release, archiveSha256 };
}

function verifySshSignature(statementPath, signaturePath, namespace = NAMESPACE) {
  const statement = execFileSync('cat', [statementPath]);
  return spawnSync('ssh-keygen', ['-Y', 'verify', '-f', signersFile, '-I', 'owner@justup', '-n', namespace, '-s', signaturePath], {
    input: statement,
    encoding: 'utf8',
  });
}

before(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'justup-sign-test-')));
  keyPath = join(scratch, 'owner_ed25519');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath]);
  pubKey = (await readFile(`${keyPath}.pub`, 'utf8')).trim();
  signersFile = join(scratch, 'release-signers');
  await writeFile(signersFile, `owner@justup ${pubKey}\n`);

  // Minimal local git repository with two commits for commit-range display tests.
  gitRepo = join(scratch, 'repo');
  await mkdir(gitRepo);
  const git = (...args) => execFileSync('git', args, { cwd: gitRepo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'owner@example.test');
  git('config', 'user.name', 'Owner');
  await writeFile(join(gitRepo, 'file.txt'), 'one\n');
  git('add', 'file.txt');
  git('commit', '-q', '-m', 'First signed release');
  commit1 = git('rev-parse', 'HEAD');
  await writeFile(join(gitRepo, 'file.txt'), 'two\n');
  git('add', 'file.txt');
  git('commit', '-q', '-m', 'Fix search timeout');
  commit2 = git('rev-parse', 'HEAD');

  // Config directory matching all files from settings.mjs.
  configDir = join(scratch, 'config');
  await mkdir(configDir, { mode: 0o700 });
  const expectedFiles = [...new Set(shippedSettings().settings.flatMap(entry => entry.in.map(place => place.split(':')[0])))].sort();
  configDigests = {};
  for (const name of expectedFiles) {
    const content = name === 'runner.json' ? '{"dbPath":"/srv/justup_preview/state/preview.sqlite"}\n' : `EXAMPLE_${name.replace('.', '_').toUpperCase()}=1\n`;
    await writeFile(join(configDir, name), content, { mode: 0o600 });
    configDigests[name] = sha256(content);
  }

  ({ archive: mainArchive, release: mainRelease, archiveSha256: mainArchiveSha } = await makeArchive('main', { sourceSha: commit2 }));
  ({ archive: unmergedArchive, release: unmergedRelease } = await makeArchive('unmerged', { sourceSha: commit2, unmerged: true }));
});

after(() => rm(scratch, { recursive: true, force: true }));

function makeRunner({ ghFails = false, calls = [] } = {}) {
  return (command, args, opts) => {
    calls.push({ command, args });
    if (command === 'gh') {
      if (ghFails) throw new Error('gh attestation verify failed: no matching attestation');
      return 'Verification succeeded\n';
    }
    if (command === 'ssh-keygen') {
      execFileSync(command, args, { cwd: opts.cwd, stdio: 'pipe' });
      return '';
    }
    return execFileSync(command, args, { cwd: opts.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
}

test('signs a main release after verifying GitHub attestation, prints merged commits, and passes ssh-keygen verify', async () => {
  const calls = [], logs = [], out = join(scratch, 'out-main');
  const reportFile = join(scratch, 'config-report.json');
  await writeFile(reportFile, JSON.stringify({ noticesApproved: true, payments: 'live', configDigests }));

  const result = await signRelease({
    archive: mainArchive,
    configDigests: reportFile,
    key: keyPath,
    outputDir: out,
    lastCommit: commit1,
    now: new Date('2026-12-30T12:00:00.456Z'),
    cwd: gitRepo,
    run: makeRunner({ calls }),
    log: line => logs.push(line),
  });

  // Verifies exact gh attestation flags.
  const ghCall = calls.find(entry => entry.command === 'gh');
  assert.ok(ghCall, 'gh attestation verify must be called for main releases');
  assert.deepEqual(ghCall.args, [
    'attestation', 'verify', mainArchive,
    '--repo', REPO,
    '--signer-workflow', SIGNER_WORKFLOW,
    '--source-ref', SOURCE_REF,
    '--deny-self-hosted-runners',
  ]);

  // Verifies commits merged since last signed commit were printed.
  assert.equal(result.commits.length, 1);
  assert.match(result.commits[0], /Fix search timeout/u);
  assert.ok(logs.some(line => line.includes('Fix search timeout')), String(logs));

  // Verifies exact statement fields, sorted configSha256, no reason on main, and <=4 KB bound.
  const rawStatement = await readFile(join(out, STATEMENT_FILE));
  assert.ok(rawStatement.length <= STATEMENT_LIMIT);
  const parsed = JSON.parse(rawStatement.toString('utf8'));
  assert.deepEqual(parsed, {
    buildId: mainRelease.buildId,
    commit: commit2,
    archiveSha256: mainArchiveSha,
    configSha256: configDigests,
    origin: 'main',
    signedAt: '2026-12-30T12:00:00Z',
    oldestAllowed: null,
  });
  assert.equal('reason' in parsed, false);

  // Verifies real ssh-keygen -Y verify succeeds for namespace justup-release and fails for another namespace.
  assert.equal(verifySshSignature(result.statementPath, result.signaturePath).status, 0);
  assert.notEqual(verifySshSignature(result.statementPath, result.signaturePath, 'other-namespace').status, 0);
});

test('refuses main release when gh attestation fails (without running tar) or release is unmerged', async () => {
  const failCalls = [];
  const fakeTarball = join(scratch, 'not-even-a-tarball.tar.gz');
  await writeFile(fakeTarball, 'corrupt-unattested-bytes');
  await assert.rejects(
    signRelease({
      archive: fakeTarball,
      configDigests: configDir,
      key: keyPath,
      outputDir: join(scratch, 'out-gh-fail'),
      run: makeRunner({ ghFails: true, calls: failCalls }),
    }),
    /attestation verify failed/u,
  );
  assert.deepEqual(failCalls.map(entry => entry.command), ['gh'], 'must not unpack archive with tar before gh attestation verify succeeds');

  const unmergedCalls = [];
  await assert.rejects(
    signRelease({
      archive: unmergedArchive,
      configDigests: configDir,
      key: keyPath,
      outputDir: join(scratch, 'out-unmerged-main'),
      run: makeRunner({ calls: unmergedCalls }),
    }),
    /unmerged release without --emergency/u,
  );
  assert.deepEqual(unmergedCalls.map(entry => entry.command), ['gh', 'tar'], 'must refuse unmerged release even if gh succeeds, before calling ssh-keygen');
});

test('signs an emergency release (including unmerged), skips gh attestation, and includes reason', async () => {
  const calls = [], out = join(scratch, 'out-emergency');
  const result = await signRelease({
    archive: unmergedArchive,
    configDigests: configDir,
    key: keyPath,
    outputDir: out,
    emergency: 'GitHub Actions unavailable during urgent outage fix',
    now: new Date('2026-12-30T13:00:00Z'),
    run: makeRunner({ calls }),
  });

  assert.equal(calls.some(entry => entry.command === 'gh'), false, 'emergency must skip gh attestation');
  assert.equal(result.statement.origin, 'emergency');
  assert.equal(result.statement.reason, 'GitHub Actions unavailable during urgent outage fix');
  assert.equal(result.statement.buildId, unmergedRelease.buildId);
  assert.equal(verifySshSignature(result.statementPath, result.signaturePath).status, 0);
});

test('--no-return sets oldestAllowed to signedAt, and --previous-statement carries oldestAllowed forward', async () => {
  const out1 = join(scratch, 'out-no-return');
  const first = await signRelease({
    archive: mainArchive,
    configDigests: configDir,
    key: keyPath,
    outputDir: out1,
    noReturn: true,
    now: new Date('2026-12-30T14:00:00Z'),
    run: makeRunner(),
  });
  assert.equal(first.statement.oldestAllowed, '2026-12-30T14:00:00Z');

  const out2 = join(scratch, 'out-carry');
  const second = await signRelease({
    archive: mainArchive,
    configDigests: configDir,
    key: keyPath,
    outputDir: out2,
    previousStatement: first.statementPath,
    now: new Date('2026-12-30T15:00:00Z'),
    cwd: gitRepo,
    run: makeRunner(),
    log: () => {},
  });
  assert.equal(second.statement.oldestAllowed, '2026-12-30T14:00:00Z');
  assert.equal(second.statement.signedAt, '2026-12-30T15:00:00Z');
});

test('rejects invalid emergency reasons, mismatched config files, symlinks, conflicting flags, and existing outputs', async () => {
  for (const badReason of ['', '   ', ' leading', 'line1\nline2', 'x'.repeat(201)]) {
    await assert.rejects(
      signRelease({ archive: mainArchive, configDigests: configDir, key: keyPath, outputDir: join(scratch, 'out-bad-reason'), emergency: badReason, run: makeRunner() }),
      /Emergency reason/u,
    );
  }

  // Missing config file in digests compared to settings.json in archive.
  const incomplete = { ...configDigests };
  delete incomplete['tunnel.env'];
  await assert.rejects(
    signRelease({ archive: mainArchive, configDigests: incomplete, key: keyPath, outputDir: join(scratch, 'out-incomplete'), run: makeRunner() }),
    /missing tunnel\.env/u,
  );

  // Symlink in config directory is refused.
  const badDir = join(scratch, 'bad-config-dir');
  await mkdir(badDir);
  await symlink(join(configDir, 'api.env'), join(badDir, 'api.env'));
  await assert.rejects(
    signRelease({ archive: mainArchive, configDigests: badDir, key: keyPath, outputDir: join(scratch, 'out-symlink'), run: makeRunner() }),
    /nonregular entry/u,
  );

  // Conflicting flags.
  await assert.rejects(
    signRelease({ archive: mainArchive, configDigests: configDir, key: keyPath, outputDir: join(scratch, 'out-conflict'), noReturn: true, oldestAllowed: '2026-12-30T10:00:00Z', run: makeRunner() }),
    /either --no-return or --oldest-allowed/u,
  );

  // oldestAllowed later than signedAt.
  await assert.rejects(
    signRelease({ archive: mainArchive, configDigests: configDir, key: keyPath, outputDir: join(scratch, 'out-future-oldest'), oldestAllowed: '2026-12-30T16:00:00Z', now: new Date('2026-12-30T15:00:00Z'), run: makeRunner() }),
    /cannot be later than signedAt/u,
  );

  // Refuses overwriting existing statement.json.
  const existingOut = join(scratch, 'out-existing');
  await signRelease({ archive: mainArchive, configDigests: configDir, key: keyPath, outputDir: existingOut, emergency: 'first', run: makeRunner() });
  await assert.rejects(
    signRelease({ archive: mainArchive, configDigests: configDir, key: keyPath, outputDir: existingOut, emergency: 'second', run: makeRunner() }),
    { code: 'EEXIST' },
  );
});

test('CLI parses flags and signs an emergency release end-to-end', async () => {
  assert.deepEqual(
    parseCliArgs(['--key', '/tmp/k', '--emergency=outage fix', '--no-return', 'a.tar.gz', 'cfg.json', 'out']),
    { key: '/tmp/k', emergency: 'outage fix', noReturn: true, oldestAllowed: undefined, lastCommit: undefined, previousStatement: undefined, archive: 'a.tar.gz', configDigests: 'cfg.json', outputDir: 'out' },
  );
  assert.throws(() => parseCliArgs(['--unknown', 'a', 'b', 'c']), /Unknown option/u);

  const cli = fileURLToPath(new URL('./sign.mjs', import.meta.url));
  const out = join(scratch, 'out-cli');
  const run = spawnSync(process.execPath, [cli, '--key', keyPath, '--emergency', 'offline CLI test', '--no-return', mainArchive, configDir, out], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.statement.origin, 'emergency');
  assert.equal(parsed.statement.oldestAllowed, parsed.statement.signedAt);
  assert.equal(verifySshSignature(join(out, STATEMENT_FILE), join(out, SIGNATURE_FILE)).status, 0);
});
