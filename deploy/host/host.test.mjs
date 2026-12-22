// Host contracts: unit confinement, systemd's own checks where available, and the deployment command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeRelease, packRelease } from '../release/release.mjs';
import { createConfiguredApplication } from '../../server/main.mjs';
import { describeNotices } from '../../server/policy-proof.mjs';
import { exampleSettings, render } from './config.mjs';
import { shippedSettings } from './settings.mjs';

process.umask(0o022);
const here = fileURLToPath(new URL('./', import.meta.url)), ingest = join(here, '../ingest');
const isUnit = name => /\.(?:service|timer|slice|mount)$/u.test(name);
const units = new Map();
for (const directory of [here, ingest]) for (const name of await readdir(directory)) if (isUnit(name)) units.set(name, await readFile(join(directory, name), 'utf8'));
const services = [...units].filter(([name]) => name.endsWith('.service'));
const hasSystemd = spawnSync('systemd-analyze', ['--version']).status === 0;

async function temporary(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'justup-host-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('every service has its own user, a memory limit, the shared slice and the same confinement', () => {
  const users = services.map(([, text]) => /^User=(.+)$/mu.exec(text)[1]);
  assert.equal(new Set(users).size, services.length);
  for (const [name, text] of services) {
    for (const line of ['Slice=justup-preview.slice', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateDevices=yes',
      'LogNamespace=justup', 'ProtectProc=invisible', 'RestrictNamespaces=yes', 'RestrictSUIDSGID=yes', 'SystemCallFilter=@system-service', 'LimitCORE=0']) {
      assert.ok(text.split('\n').includes(line), `${name}: ${line}`);
    }
    assert.match(text, /^MemoryMax=\d+M$/mu, name);
    assert.match(text, /^TemporaryFileSystem=\/tmp:size=\d+M/mu, name);
    assert.match(text, /\/var\/tmp:size=\d+M|^BindPaths=\/srv\/justup_preview\/tmp\/[a-z]+:\/var\/tmp$/mu, name);
    assert.match(text, /^InaccessiblePaths=.*docker\.sock/mu, name);
    assert.match(text, /^IPAddressDeny=(?:any$|.*10\.0\.0\.0\/8 172\.16\.0\.0\/12 192\.168\.0\.0\/16)/mu, name);
  }
});

test('services wait for a release, and repeated failures are retried ever more rarely', () => {
  for (const [name, text] of services) assert.match(text, /^ConditionPathExists=\/srv\/justup_preview\/current$/mu, name);
  for (const [name, text] of services.filter(([, body]) => /^Restart=/mu.test(body))) {
    for (const line of ['RestartSec=5s', 'RestartSteps=6', 'RestartMaxDelaySec=10min']) assert.ok(text.split('\n').includes(line), `${name}: ${line}`);
  }
  // A dash makes justup.slice the parent, and siblings compete by the parent's weight.
  assert.match(units.get('justup.slice'), /^CPUWeight=10$/mu);
  assert.match(units.get('justup.slice'), /^IOWeight=10$/mu);
});

test('logs leave within seven days: one-day files, deleted at six days', async () => {
  const lines = (await readFile(join(here, 'justup.journald.conf'), 'utf8')).split('\n');
  for (const line of ['MaxFileSec=1day', 'MaxRetentionSec=6day']) assert.ok(lines.includes(line), line);
});

test('the login rule allows one command without arguments', async () => {
  const rule = await readFile(join(here, 'justup-deploy.sudoers'), 'utf8');
  assert.match(rule, /^justup-deploy ALL=\(root\) NOPASSWD: \/usr\/local\/sbin\/justup-deploy ""$/mu);
});

test('systemd accepts the units and rates their exposure', { skip: hasSystemd ? false : 'systemd-analyze is not available' }, async t => {
  const root = await temporary(t), directory = join(root, 'etc/systemd/system');
  await mkdir(directory, { recursive: true });
  // The host's own targets, so that verification resolves the standard dependencies.
  await cp('/usr/lib/systemd/system', join(root, 'usr/lib/systemd/system'), { recursive: true, verbatimSymlinks: true });
  for (const [name, text] of units) {
    await writeFile(join(directory, name), text);
    const program = /^ExecStart=(\S+)/mu.exec(text)?.[1];
    if (!program) continue;
    await mkdir(dirname(join(root, program)), { recursive: true });
    await writeFile(join(root, program), '#!/bin/sh\n');
    await chmod(join(root, program), 0o755);
  }
  const verified = spawnSync('systemd-analyze', ['verify', '--man=no', `--root=${root}`, ...units.keys()], { encoding: 'utf8' });
  const own = verified.stderr.split('\n').filter(line => [...units.keys()].some(name => line.includes(name)));
  assert.deepEqual(own, [], verified.stderr);
  for (const [name] of services) {
    const rated = spawnSync('systemd-analyze', ['security', '--offline=true', '--threshold=30', '--no-pager', join(directory, name)], { encoding: 'utf8' });
    assert.equal(rated.status, 0, `${name}\n${rated.stdout}${rated.stderr}`);
  }
});

// The command of the guide that deletes an account, as one line, and its options.
async function deletionCommand() {
  const block = (await readFile(join(here, 'README.md'), 'utf8')).split('```').find(text => text.includes('delete_account() {')).replace(/^sh\n/u, '');
  const words = block.replaceAll('\\\n', ' ').split(/\s+/u), after = flag => words.filter((_, index) => words[index - 1] === flag);
  return { block, properties: after('-p'), environment: after('-E'), words };
}

test('the guide deletes an account as the API: same user, files, environment and limits', async () => {
  const { properties, environment, words } = await deletionCommand(), api = units.get('justup-preview-api.service').split('\n');
  for (const [option, setting] of [['--uid=', 'User='], ['--gid=', 'Group='], ['--slice=', 'Slice=']])
    assert.ok(api.includes(`${setting}${words.find(word => word.startsWith(option)).slice(option.length)}`), option);
  for (const property of properties) assert.ok(api.includes(property), property);
  for (const file of api.filter(line => line.startsWith('EnvironmentFile='))) assert.ok(properties.includes(file), file);
  assert.deepEqual(environment.map(value => `Environment=${value}`), api.filter(line => line.startsWith('Environment=') && !line.includes('JUSTUP_PORT=')));
  assert.ok(api.some(line => line.startsWith(`ExecStart=${words[words.indexOf('server/delete-account.mjs') - 1]} `)));
});

const isCi = process.env.CI === 'true' && spawnSync('sudo', ['-n', 'systemctl', 'show', '--property=Version']).status === 0;
test('systemd runs that command beside a running API', { skip: isCi ? false : 'needs root on a throw-away machine' }, async t => {
  const volume = await temporary(t), current = join(volume, 'current'), dbPath = join(volume, 'state/preview.sqlite'), origin = 'https://site.example.test';
  for (const directory of ['state', 'tmp/api', 'current/config', 'current/runtime/bin']) await mkdir(join(volume, directory), { recursive: true });
  await chmod(join(volume, 'state'), 0o2770);
  await symlink(process.execPath, join(current, 'runtime/bin/node')); await symlink(fileURLToPath(new URL('../../', import.meta.url)), join(current, 'app'));
  const notices = await describeNotices(path => `${path}<meta name="justup-policy-version" content="1"><meta name="justup-policy-reviewed" content="true">`);
  await writeFile(join(current, 'config/api.env'), render(exampleSettings(origin, notices)).get('api.env')); await writeFile(join(current, 'identity.env'), '');
  const umask = process.umask(0o007); t.after(() => process.umask(umask));
  const app = await createConfiguredApplication({ config: { servicesEnabled: true, sharedState: true, dbPath, allowedOrigin: origin } }); t.after(() => app.close());
  const [leaver, other] = ['leaver@example.test', 'other@example.test'].map(email => app.auth.signIn({ email }));
  const user = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim(), group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
  const { block } = await deletionCommand(), definition = block.replaceAll('/srv/justup_preview', volume).replaceAll('justup-preview-state', group)
    .replace('--uid=justup-preview-api --gid=justup-preview-api', `--uid=${user} --gid=${group}`).replace('sudo ', 'sudo -n ');
  const run = (mode, input) => { const { status, stdout, stderr } = spawnSync('bash', ['-c', `${definition}\ndelete_account ${mode}`], { input, encoding: 'utf8' }); assert.equal(status, 0, stderr); return JSON.parse(stdout); };
  const { accountId } = run('--find', 'leaver@example.test\n');
  assert.equal(accountId, leaver.account.id);
  assert.deepEqual(run('--delete', `leaver@example.test\n${accountId}\n`), { accountId, deletion: 'done' });
  assert.equal(app.auth.session(leaver.token), null); assert.ok(app.auth.session(other.token));
  assert.deepEqual(await app.auth.deleteAccount(other.token), { deleted: true });
});

test('justup-deploy installs, activates, rolls back and refuses against a temporary root', async t => {
  const directory = await temporary(t), releases = {};
  let config;
  // Two good releases with the same notices, one with changed notices, and three with a proof that is not theirs.
  const kinds = { first: 'a', second: 'b', changed: 'c', missing: 'd', stale: 'e', foreign: 'f' };
  for (const [kind, sha] of Object.entries(kinds)) {
    const root = join(directory, sha), page = text => path => `${path} ${text}<meta name="justup-policy-version" content="1"><meta name="justup-policy-reviewed" content="true">`;
    const served = page(kind === 'changed' ? 'new text' : 'text');
    await mkdir(join(root, 'web/assets'), { recursive: true });
    await describeNotices(async path => { await writeFile(join(root, 'web/assets', path), served(path)); return served(path); });
    const proof = { sourceCommit: (kind === 'stale' ? 'a' : sha).repeat(40), assetsSha256: '0'.repeat(64), ...await describeNotices(kind === 'foreign' ? page('of another build') : served) };
    await writeFile(join(root, 'settings.json'), JSON.stringify(shippedSettings()));
    config ??= Object.fromEntries(render(exampleSettings('https://site.example.test', proof)));
    if (kind !== 'missing') await writeFile(join(root, 'policy-proof.json'), JSON.stringify(proof));
    await mkdir(join(root, 'units'), { recursive: true }); await mkdir(join(root, 'host')); await mkdir(join(root, 'app/server'), { recursive: true });
    for (const [name, text] of units) await writeFile(join(root, 'units', name), text);
    for (const name of await readdir(here)) if (name.startsWith('justup') && !isUnit(name)) await writeFile(join(root, 'host', name), await readFile(join(here, name)));
    await writeFile(join(root, 'app/server/main.mjs'), `// release ${sha}\n`);
    await mkdir(join(root, 'runtime/bin'), { recursive: true });
    await writeFile(join(root, 'runtime/bin/node'), 'x'.repeat(70_000)); await chmod(join(root, 'runtime/bin/node'), 0o755);
    const release = await describeRelease(root, { sourceSha: sha.repeat(40), treeSha: sha.repeat(40), runtimes: { node: '1.0.0' } });
    const archive = join(directory, `${sha}.tar.gz`);
    await packRelease(root, archive);
    releases[kind] = [archive, release.buildId, proof.noticesSha256];
  }
  execFileSync('python3', ['-B', join(here, 'test_justup_deploy.py')], { stdio: ['ignore', 'inherit', 'inherit'],
    env: { PATH: process.env.PATH, TMPDIR: directory, JUSTUP_TEST_RELEASES: JSON.stringify(releases), JUSTUP_TEST_CONFIG: JSON.stringify(config) } });
});
