// Host contracts: unit confinement, systemd's own checks where available, and the deployment command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describeRelease, packRelease } from '../release/release.mjs';
import { describeNotices } from '../../server/policy-proof.mjs';
import { exampleSettings, render } from './config.mjs';
import { probe } from './network-probe.mjs';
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
  // The run that accepts a drop is an ingest.
  assert.equal(new Set(users).size, services.length - 1);
  for (const [name, text] of services) {
    for (const line of ['NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateDevices=yes',
      'LogNamespace=justup', 'ProtectProc=invisible', 'RestrictNamespaces=yes', 'RestrictSUIDSGID=yes', 'SystemCallFilter=@system-service', 'LimitCORE=0']) {
      assert.ok(text.split('\n').includes(line), `${name}: ${line}`);
    }
    assert.match(text, /^Slice=justup-preview(?:-background)?\.slice$/mu, name);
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
  // When the slice is full, the kernel stops the ingest first, and the API and the tunnel last. No value is negative: that
  // would let a service outside the slice be stopped in place of Justup.
  const adjust = name => Number(/^OOMScoreAdjust=(-?\d+)$/mu.exec(units.get(name))?.[1] ?? 0);
  assert.deepEqual(services.map(([name]) => name).sort((a, b) => adjust(b) - adjust(a)).slice(0, 5).filter(name => !name.includes('accept-drop')),
    ['justup-ingest.service', 'justup-backup.service', 'justup-alert.service', 'justup-preview-runner.service']);
  for (const name of ['justup-preview-api.service', 'justup-preview-tunnel.service']) assert.equal(adjust(name), 0, name);
  assert.doesNotMatch(units.get('justup-preview.slice'), /^MemoryHigh=/mu);
  // The ingest and the backup have a quota below that of the parent slice, so they cannot use all of it.
  const quota = name => Number(/^CPUQuota=(\d+)%$/mu.exec(units.get(name))?.[1]), background = 'justup-preview-background.slice';
  assert.deepEqual(services.filter(([, text]) => text.includes(`\nSlice=${background}\n`)).map(([name]) => name).sort(), ['justup-backup.service', 'justup-ingest-accept-drop@.service', 'justup-ingest.service']);
  assert.ok(quota(background) < quota('justup-preview.slice'));
  assert.match(units.get(background), /^CPUWeight=10$/mu);
  for (const [name, text] of services) assert.doesNotMatch(text, /^CPU(?:Quota|Weight)=/mu, name);
  // A dash makes justup.slice the parent, and siblings compete by the parent's weight.
  assert.match(units.get('justup.slice'), /^CPUWeight=10$/mu);
  assert.match(units.get('justup.slice'), /^IOWeight=10$/mu);
});

// The unit's own words before its program, with another directory and wait.
const turn = (name, directory, wait) => {
  const [program, ...words] = /^ExecStart=(.+? )\/srv\/justup_preview\/current\//mu.exec(units.get(name))[1].trim().split(' ');
  return [program, words.map(word => word === '/srv/justup_preview/state' ? directory : word.replace(/^--wait=\d+$/u, `--wait=${wait}`))];
};

test('the ingest and the backup take turns, and each waits longer than the other may run', () => {
  const limits = name => {
    const number = pattern => Number(pattern.exec(units.get(name))[1]), wait = number(/--wait=(\d+) /u) / 60;
    return { wait, run: number(/^TimeoutStartSec=(\d+)min$/mu) - wait };
  };
  const ingest = limits('justup-ingest.service'), backup = limits('justup-backup.service');
  assert.deepEqual([ingest.run, backup.run], [60, 40]);
  assert.ok(ingest.wait > backup.run && backup.wait > ingest.run);
  for (const name of ['justup-ingest.service', 'justup-backup.service']) assert.deepEqual(turn(name, 'here', 1), ['/usr/bin/flock', ['--no-fork', '--conflict-exit-code=75', '--wait=1', 'here']]);
});

test('the lock keeps the second run waiting until the first has ended', { skip: existsSync('/usr/bin/flock') ? false : 'flock is not available' }, async t => {
  const directory = await temporary(t), run = (name, wait, script) => { const [program, words] = turn(name, directory, wait); return [program, [...words, process.execPath, '-e', script]]; };
  const first = spawn(...run('justup-ingest.service', 60, "console.log('has it'); process.stdin.on('end', () => console.log(Date.now())).resume()"), { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => first.kill());
  let ended = '', started = '';
  first.stdout.on('data', chunk => { ended += chunk; });
  await once(first.stdout, 'data');
  assert.equal(spawnSync(...run('justup-backup.service', 0, '')).status, 75);
  const second = spawn(...run('justup-backup.service', 60, 'console.log(Date.now())'), { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => second.kill());
  second.stdout.on('data', chunk => { started += chunk; });
  await sleep(500);
  assert.equal(started, '');
  first.stdin.end();
  await Promise.all([once(first, 'close'), once(second, 'close')]);
  assert.ok(Number(started) >= Number(ended.split('\n')[1]));
});

test('a stop reaches only the runner itself, with time for its running tasks', () => {
  const lines = units.get('justup-preview-runner.service').split('\n');
  for (const line of ['KillMode=mixed', 'TimeoutStopSec=60s']) assert.ok(lines.includes(line), line);
});

test('logs leave within seven days: one-day files, deleted at six days', async () => {
  const lines = (await readFile(join(here, 'justup.journald.conf'), 'utf8')).split('\n');
  for (const line of ['MaxFileSec=1day', 'MaxRetentionSec=6day']) assert.ok(lines.includes(line), line);
});

test('the login rule allows one command without arguments', async () => {
  const rule = await readFile(join(here, 'justup-deploy.sudoers'), 'utf8');
  assert.match(rule, /^justup-deploy ALL=\(root\) NOPASSWD: \/usr\/local\/sbin\/justup-deploy ""$/mu);
});

test('the probe tells what it reaches', async t => {
  const directory = await temporary(t), server = createServer(socket => socket.end()).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address(), gone = join(directory, 'gone');
  assert.deepEqual(await Promise.all([{ tcp: ['127.0.0.1', port] }, { udp: ['127.0.0.1', port] }, { path: directory }, { path: gone }].map(target => probe(target))), ['reached', 'reached', 'reached', 'ENOENT']);
  await new Promise(resolve => server.close(resolve));
  assert.equal(await probe({ tcp: ['127.0.0.1', port] }), 'ECONNREFUSED');
});

// The proof needs the CI machine: its systemd, and leave to start units as root.
const isRunner = process.platform === 'linux' && process.env.CI === 'true';
test('the API answers but opens no connection, and the tunnel reaches nothing on the host but the API', { skip: isRunner ? false : 'only the CI machine starts units' }, async t => {
  const directory = await temporary(t), main = fileURLToPath(new URL('../../server/main.mjs', import.meta.url)), id = `justup-test-${process.pid}`;
  const NETWORK = /^(?:RestrictAddressFamilies|IPAddress(?:Allow|Deny)|SystemCall(?:Filter|ErrorNumber|Architectures))=/u;
  const sudo = (...args) => execFileSync('sudo', ['-n', ...args], { encoding: 'utf8', timeout: 60_000 }), installed = [];
  t.after(() => { for (const unit of installed) spawnSync('sudo', ['-n', 'systemctl', 'stop', unit]); sudo('rm', '-rf', ...installed.flatMap(unit => [`/run/systemd/system/${unit}`, `/run/systemd/system/${unit}.d`])); sudo('systemctl', 'daemon-reload'); });
  // A unit file with the shipped lines as they are, because systemd reads a file and the arguments of systemd-run differently.
  // `denied` comes in a file of its own, as `install` writes it.
  const start = async (unit, name, lines, denied) => {
    const file = join(directory, unit), more = `${file}.conf`;
    await writeFile(file, ['[Service]', `User=${process.getuid()}`, ...(units.get(name) ?? '').split('\n').filter(line => NETWORK.test(line)), ...lines, ''].join('\n'));
    await writeFile(more, `[Service]\n${denied ? `IPAddressDeny=${denied}\n` : ''}`);
    installed.push(unit);
    sudo('install', '-D', '-m', '644', file, `/run/systemd/system/${unit}`); sudo('install', '-D', '-m', '644', more, `/run/systemd/system/${unit}.d/own-addresses.conf`);
    sudo('systemctl', 'daemon-reload'); sudo('systemctl', 'start', unit);
  };
  const [, host] = /^Environment=JUSTUP_HOST=(.+)$/mu.exec(units.get('justup-preview-api.service')), secret = 'A'.repeat(43);
  const other = createServer(socket => socket.on('error', () => {}).end()).listen(0, '127.0.0.1');
  t.after(() => other.close());
  await once(other, 'listening');
  const env = { JUSTUP_DB_PATH: join(directory, 'preview.sqlite'), JUSTUP_ORIGIN: 'http://127.0.0.1:8787', JUSTUP_ALLOW_LOCAL_HTTP: 'true', JUSTUP_TRUSTED_INGRESS_SECRET: secret, JUSTUP_HOST: host, JUSTUP_PORT: '18787' };
  execFileSync(process.execPath, [main, '--create-database'], { env: { JUSTUP_DB_PATH: env.JUSTUP_DB_PATH }, stdio: 'ignore' });
  await start(`${id}-api.service`, 'justup-preview-api.service', [...Object.entries(env).map(([key, value]) => `Environment=${key}=${value}`), `ExecStart=${process.execPath} ${main}`]);
  let answer;
  for (let tries = 0; !answer && tries < 60; tries++) {
    await sleep(500);
    answer = await fetch(`http://${host}:18787/api/v1/version`, { headers: { 'X-Justup-Ingress': secret, 'X-Justup-Client-IP': '127.0.0.1' }, signal: AbortSignal.timeout(2000) }).catch(() => null);
  }
  assert.equal(answer?.status, 200, `The API answers under its own restrictions\n${spawnSync('sudo', ['-n', 'journalctl', '--no-pager', `--unit=${id}-api.service`], { encoding: 'utf8' }).stdout}`);
  await answer.body.cancel();

  // The address of the machine itself, which `install` denies.
  const own = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === 'IPv4' && !internal).address, { port } = other.address();
  const outside = createServer(socket => socket.on('error', () => {}).end()).listen(0, own);
  t.after(() => outside.close());
  await once(outside, 'listening');
  const targets = { api: { tcp: [host, 18787] }, loopback: { tcp: ['127.0.0.1', port] }, datagram: { udp: ['127.0.0.1', port] }, own: { tcp: [own, outside.address().port] } };
  const program = fileURLToPath(new URL('./network-probe.mjs', import.meta.url)), systemBus = { path: '/run/dbus' };
  const all = Object.fromEntries([...Object.keys(targets), 'systemBus'].map(name => [name, 'reached']));
  const inside = async (service, name, wanted, lines = [], denied) => {
    const output = join(directory, `${service}.json`);
    await start(`${id}-${service}.service`, name, ['Type=oneshot', `StandardOutput=file:${output}`, ...lines, `ExecStart=${process.execPath} ${program} '${JSON.stringify(wanted)}'`], denied);
    return JSON.parse(await readFile(output, 'utf8'));
  };
  assert.deepEqual(await inside('from-any', null, { ...targets, systemBus }), all, 'Without limits everything is reached');
  assert.deepEqual(await inside('from-api', 'justup-preview-api.service', targets), Object.fromEntries(Object.keys(targets).map(name => [name, 'EPERM'])));
  // The unit also hides /home, where the checkout of the CI machine is.
  assert.match(units.get('justup-preview-tunnel.service'), /^InaccessiblePaths=(?:.* )?-\/run\/dbus /mu);
  const tunnel = await inside('from-tunnel', 'justup-preview-tunnel.service', { ...targets, systemBus }, ['InaccessiblePaths=-/run/dbus'], own);
  assert.deepEqual(Object.keys(tunnel).filter(name => tunnel[name] === 'reached'), ['api'], JSON.stringify(tunnel));
});

test('systemd accepts the units and rates their exposure', { skip: hasSystemd ? false : 'systemd-analyze is not available' }, async t => {
  const root = await temporary(t), directory = join(root, 'etc/systemd/system');
  await mkdir(directory, { recursive: true });
  // The host's own targets, so that verification resolves the standard dependencies.
  await cp('/usr/lib/systemd/system', join(root, 'usr/lib/systemd/system'), { recursive: true, verbatimSymlinks: true });
  for (const [name, text] of units) {
    await writeFile(join(directory, name), text);
    for (const [, program] of text.matchAll(/^Exec\w+=[-+!@:]*(\S+)/gmu)) {
      await mkdir(dirname(join(root, program)), { recursive: true });
      await writeFile(join(root, program), '#!/bin/sh\n');
      await chmod(join(root, program), 0o755);
    }
  }
  const verified = spawnSync('systemd-analyze', ['verify', '--man=no', `--root=${root}`, ...units.keys()], { encoding: 'utf8' });
  const own = verified.stderr.split('\n').filter(line => [...units.keys()].some(name => line.includes(name)));
  assert.deepEqual(own, [], verified.stderr);
  for (const [name] of services) {
    const rated = spawnSync('systemd-analyze', ['security', '--offline=true', '--threshold=30', '--no-pager', join(directory, name)], { encoding: 'utf8' });
    assert.equal(rated.status, 0, `${name}\n${rated.stdout}${rated.stderr}`);
  }
});

test('justup-deploy installs, activates, rolls back and refuses against a temporary root', async t => {
  const directory = await temporary(t), releases = {};
  let config;
  // Two good releases with the same notices, one with changed notices, three with a proof that is not theirs, one that was not built from main,
  // and one with another schema.
  const kinds = { first: 'a', second: 'b', changed: 'c', missing: 'd', stale: 'e', foreign: 'f', unmerged: '1', raised: '2' };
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
    const release = await describeRelease(root, { sourceSha: sha.repeat(40), treeSha: sha.repeat(40), runtimes: { node: '1.0.0' }, schemaVersion: kind === 'raised' ? 43 : 42, unmerged: kind === 'unmerged' });
    const archive = join(directory, `${sha}.tar.gz`);
    await packRelease(root, archive);
    releases[kind] = [archive, release.buildId, proof.noticesSha256];
  }
  const lost = new DatabaseSync(join(directory, 'lost.sqlite'));
  lost.exec("PRAGMA cache_size=1; CREATE TABLE t(x); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO t SELECT hex(randomblob(200)) FROM n; BEGIN; UPDATE t SET x='new'||x;");
  await copyFile(join(directory, 'lost.sqlite-journal'), join(directory, 'cut-off-journal')); lost.close();
  execFileSync('python3', ['-B', join(here, 'test_justup_deploy.py')], { stdio: ['ignore', 'inherit', 'inherit'],
    env: { PATH: process.env.PATH, TMPDIR: directory, JUSTUP_TEST_RELEASES: JSON.stringify(releases), JUSTUP_TEST_CONFIG: JSON.stringify(config), JUSTUP_TEST_JOURNAL: join(directory, 'cut-off-journal'), ...isRunner && { JUSTUP_TEST_NODE: process.execPath } } });
});
