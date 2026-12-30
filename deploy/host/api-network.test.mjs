// The real API under the network limits of its unit, asked for a sign-in code. A step that calls out fails here, although it
// works on any other machine. It needs the CI machine: its systemd, and leave to start a unit as root.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { databaseFile } from '../../server/fixtures/database-file.mjs';
import { describeNotices } from '../../server/policy-proof.mjs';
import { exampleSettings, render } from './config.mjs';

const isRunner = process.platform === 'linux' && process.env.CI === 'true';
const COMMIT = 'a'.repeat(40), ORIGIN = 'https://site.example.test', PORT = 18788;

test('the API decides about a sign-in code without calling out', { skip: isRunner ? false : 'only the CI machine starts units' }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'justup-api-network-'))), unit = `justup-test-code-${process.pid}.service`, installed = `/run/systemd/system/${unit}`;
  const sudo = (...args) => execFileSync('sudo', ['-n', ...args], { encoding: 'utf8', timeout: 60_000 });
  t.after(async () => { spawnSync('sudo', ['-n', 'systemctl', 'stop', unit]); sudo('rm', '-f', installed); sudo('systemctl', 'daemon-reload'); await rm(directory, { recursive: true, force: true }); });

  const { noticesSha256, plus, locales } = await describeNotices(path => `<title>${path}</title><meta name="justup-policy-version" content="v1"><meta name="justup-policy-plus" content="false"><meta name="justup-policy-reviewed" content="true">`);
  const settings = exampleSettings(ORIGIN, { noticesSha256, plus, locales });
  const own = { JUSTUP_DB_PATH: databaseFile(join(directory, 'preview.sqlite')), JUSTUP_SERVICES_ENABLED: 'true', JUSTUP_PORT: String(PORT), JUSTUP_SOURCE_COMMIT: COMMIT, JUSTUP_BUILD_ID: 'b'.repeat(64),
    JUSTUP_POLICY_ASSET_PROOF: JSON.stringify({ origin: ORIGIN, sourceCommit: COMMIT, assetsSha256: 'c'.repeat(64), plus, locales }) };
  await writeFile(join(directory, 'api.env'), render(settings).get('api.env') + Object.entries(own).map(([name, value]) => `${name}=${value}\n`).join(''));
  const shipped = await readFile(new URL('./justup-preview-api.service', import.meta.url), 'utf8');
  const limits = shipped.split('\n').filter(line => /^(?:RestrictAddressFamilies|IPAddress(?:Allow|Deny)|SystemCall(?:Filter|ErrorNumber|Architectures))=/u.test(line));
  assert.ok(limits.includes('IPAddressDeny=any'));
  await writeFile(join(directory, unit), ['[Service]', `User=${process.getuid()}`, ...limits, `EnvironmentFile=${directory}/api.env`,
    `ExecStart=${process.execPath} ${fileURLToPath(new URL('../../server/main.mjs', import.meta.url))}`, ''].join('\n'));
  sudo('install', '-m', '644', join(directory, unit), installed); sudo('systemctl', 'daemon-reload'); sudo('systemctl', 'start', unit);

  const jar = new Map(); let csrf;
  const call = async (path, { body, check } = {}) => {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/v1${path}`, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      headers: { 'X-Justup-Ingress': settings.get('JUSTUP_TRUSTED_INGRESS_SECRET'), 'X-Justup-Client-IP': '192.0.2.1', 'X-Justup-Person-Check': JSON.stringify({ siteKey: 'example-site-key-value', result: check ?? null }),
        Cookie: [...jar].map(pair => pair.join('=')).join('; '), ...(body ? { Origin: ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' } : {}) } });
    for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(';'), at = pair.indexOf('='); jar.set(pair.slice(0, at), pair.slice(at + 1)); }
    const json = await response.json(); csrf = json.csrfToken ?? csrf;
    return { status: response.status, body: json, code: json.error?.code };
  };
  let session;
  for (let tries = 0; !session && tries < 60; tries++) { await sleep(500); session = await call('/session').catch(() => null); }
  assert.equal(session?.status, 200, spawnSync('sudo', ['-n', 'journalctl', '--no-pager', `--unit=${unit}`], { encoding: 'utf8' }).stdout);
  assert.equal(session.body.authentication.loginEnabled, true);

  const ask = check => call('/auth/code', { check, body: { email: 'reader@example.test', acceptance: { usageVersion: session.body.policies.version, locale: 'en', adultAndCapable: true }, personCheck: 'token' } });
  assert.equal((await ask()).code, 'person_check_required');
  // With the Worker's answer the check is passed. Only the runner, which sends the code, is missing here.
  const passed = await ask({ token: createHash('sha256').update('token').digest('base64url'), success: true, hostname: new URL(ORIGIN).hostname, action: 'sign_in_code' });
  assert.equal(passed.status, 503); assert.equal(passed.code, 'dependency_unavailable');
});
