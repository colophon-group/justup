// The settings list against the code that reads it, and the command that writes and checks config/. Synthetic values only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAnthropicApiKey, readModelChoice, readModelLimits, WORKLOADS } from '../../server/anthropic.mjs';
import { SOURCE_TTL_MS, SWEEP_TTL_MS } from '../../server/feed.mjs';
import { ingestConfigFromEnv } from '../../server/ingest.mjs';
import { readJevApiKey, readJevLimits } from '../../server/jev.mjs';
import { configFromEnv } from '../../server/main.mjs';
import { describeNotices, noticePath } from '../../server/policy-proof.mjs';
import { POLICY_LOCALES, policyState } from '../../server/policies.mjs';
import { bindRunnerConfig, RUNNER_KEYS } from '../../server/runner-adapter.mjs';
import { describeRelease } from '../release/release.mjs';
import { checkConfig, unitEnvironment, Unfit, writeConfig } from './config.mjs';
import { FILES, NOT_ON_A_HOST, placesOf, RUNNER_BASE, SETTINGS, settingsGuide } from './settings.mjs';

process.umask(0o022);
const COMMIT = 'a'.repeat(40), ORIGIN = 'https://site.example.test', VERSION = 'synthetic-1';
const page = (path, version = VERSION) => `<title>${path}</title><meta name="justup-policy-version" content="${version}"><meta name="justup-policy-reviewed" content="true">`;
const locales = version => JSON.stringify(Object.fromEntries(POLICY_LOCALES.map(locale => [locale,
  { reviewed: true, version, privacyUrl: `${ORIGIN}/${noticePath('privacy', locale)}`, usageUrl: `${ORIGIN}/${noticePath('usage', locale)}` }])));
const notices = await describeNotices(path => page(path));
const proof = { sourceCommit: COMMIT, assetsSha256: 'b'.repeat(64), ...notices };
// Every switch on, and every setting given that has no fallback.
const FULL = {
  JUSTUP_ORIGIN: ORIGIN, JUSTUP_POLICIES_REVIEWED: 'true', JUSTUP_NOTICES_SHA256: notices.noticesSha256, JUSTUP_POLICY_LOCALES: locales(VERSION),
  JUSTUP_TRUSTED_INGRESS_SECRET: Buffer.alloc(32, 7).toString('base64url'), JUSTUP_CSRF_SECRET: 'synthetic-csrf-'.repeat(3), JUSTUP_CURSOR_SECRET: 'synthetic-cursor-'.repeat(3),
  JUSTUP_REQUIRES_INVITATION: 'true', JUSTUP_INVITE_CODE: 'synthetic-invitation',
  JUSTUP_EMAIL_VERIFICATION_ENABLED: 'true', JUSTUP_EMAIL_VERIFICATION_KEY: 'synthetic-code-key-'.repeat(3), JUSTUP_EMAIL_RESEND_API_KEY: 'synthetic-mail-key', JUSTUP_EMAIL_MAX_DAILY: '5', JUSTUP_EMAIL_MAX_MONTHLY: '50',
  JUSTUP_STRIPE_TEST_BILLING_ENABLED: 'true', JUSTUP_STRIPE_TEST_ACCOUNT_ID: 'acct_synthetic', JUSTUP_STRIPE_TEST_PORTAL_CONFIGURATION_ID: 'bpc_synthetic',
  JUSTUP_STRIPE_TEST_OFFERS: JSON.stringify({ weekly: { priceId: 'price_week', currency: 'usd', amount: 300 }, monthly: { priceId: 'price_month', currency: 'usd', amount: 1000 } }),
  JUSTUP_STRIPE_TEST_WEBHOOK_SECRET: `whsec_${'synthetic'.repeat(3)}`, JUSTUP_STRIPE_TEST_API_KEY: 'rk_test_synthetic',
  JUSTUP_CLAUDE_ENABLED: 'true', JUSTUP_COMPANY_RESEARCH_ENABLED: 'true', JUSTUP_HIRING_WIRE_ENABLED: 'true', JUSTUP_AI_FILTER_ENABLED: 'true',
  ANTHROPIC_API_KEY: 'synthetic-claude-key-value', TYPESAFE_API_KEY: 'synthetic-filter-key', TUNNEL_TOKEN: 'synthetic-tunnel-token',
};
const OFF = Object.fromEntries(Object.entries(FULL).map(([name, value]) => [name, value === 'true' && name !== 'JUSTUP_POLICIES_REVIEWED' ? 'false' : value]));
let temporary, release, count = 0;
const options = { commit: COMMIT };
const place = async () => { const parent = join(temporary, `case-${++count}`); await mkdir(parent); return join(parent, 'config'); };
const write = async env => { const directory = await place(); return { directory, report: await writeConfig(release, directory, { env, ...options }) }; };
const problemsOf = async promise => { try { await promise; } catch (error) { assert.ok(error instanceof Unfit, error.stack); return error.problems; } return []; };
const without = (env, ...names) => Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

before(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), 'justup-config-test-')));
  release = join(temporary, 'release');
  await mkdir(release);
  await writeFile(join(release, 'policy-proof.json'), JSON.stringify(proof));
  await describeRelease(release, { sourceSha: COMMIT, treeSha: COMMIT, runtimes: {} });
});
after(() => rm(temporary, { recursive: true, force: true }));

test('the list holds exactly the settings the code reads', async () => {
  const readBy = (env, ...readers) => { const names = new Set(); const seen = new Proxy(env, { get: (target, name) => { names.add(name); return target[name]; } }); for (const reader of readers) reader(seen); return names; };
  const listed = file => new Set(SETTINGS.filter(setting => setting.in.includes(file)).map(({ name }) => name));
  const elsewhere = new Set([...Object.keys(await unitEnvironment('justup-preview-api.service')), ...Object.keys(NOT_ON_A_HOST),
    'JUSTUP_SOURCE_COMMIT', 'JUSTUP_BUILD_ID', 'JUSTUP_POLICY_ASSET_PROOF']);
  const settings = names => [...names].filter(name => !elsewhere.has(name)).sort();
  // justup-deploy, not the API, compares the approved text with the release.
  const api = listed('api.env'); assert.ok(api.delete('JUSTUP_NOTICES_SHA256'));
  assert.match(await readFile(new URL('./justup-deploy', import.meta.url), 'utf8'), /api\.get\("JUSTUP_NOTICES_SHA256"\)/u);
  assert.deepEqual([...api].sort(), settings(readBy(FULL, configFromEnv)));
  assert.deepEqual([...listed('runner.env')].sort(), settings(readBy(FULL, readModelLimits, readModelChoice, readJevLimits, readAnthropicApiKey, readJevApiKey)));
  assert.deepEqual([...listed('ingest.env')].sort(), settings(readBy({}, ingestConfigFromEnv)));
  const keys = new Set([...Object.keys(RUNNER_BASE), ...SETTINGS.flatMap(placesOf).filter(({ file }) => file === 'runner.json').map(({ path }) => path.split('.')[0]),
    ...Object.keys(NOT_ON_A_HOST).filter(name => name.startsWith('runner.json:')).map(name => name.slice(12))]);
  assert.deepEqual([...keys].sort(), [...RUNNER_KEYS].sort());
  assert.equal(RUNNER_BASE.dbPath, (await unitEnvironment('justup-preview-api.service')).JUSTUP_DB_PATH);
});

test('the printed guide and the files justup-deploy accepts come from the list', async () => {
  assert.equal(await readFile(new URL('./settings.md', import.meta.url), 'utf8'), settingsGuide(), 'run: node deploy/host/config.mjs guide > deploy/host/settings.md');
  const accepted = /^CONFIG = \{(.*)\}$/mu.exec(await readFile(new URL('./justup-deploy', import.meta.url), 'utf8'))[1];
  assert.deepEqual([...accepted.matchAll(/"([^"]+)":/gu)].map(([, name]) => name).sort(), [...FILES].sort());
});

test('the fallbacks in the list are the ones the code uses', () => {
  const given = Object.fromEntries(SETTINGS.filter(({ fallback }) => fallback !== undefined).map(({ name, fallback }) => [name, fallback]));
  for (const read of [readModelLimits, readJevLimits, ingestConfigFromEnv]) assert.deepEqual(read(given), read({}));
  assert.deepEqual(readModelChoice(given), Object.fromEntries(Object.entries(WORKLOADS).map(([name, { model }]) => [name, model])));
  assert.deepEqual([Number(given.JUSTUP_SWEEP_TTL_MS), Number(given.JUSTUP_SOURCE_TTL_MS)], [SWEEP_TTL_MS, SOURCE_TTL_MS]);
});

test('a complete set opens the site in every language, in private files that pass the check', async () => {
  const { directory, report } = await write(FULL);
  assert.equal(report.noticesApproved, true);
  assert.deepEqual((await readdir(directory)).sort(), [...FILES].sort());
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const file of FILES) assert.equal((await stat(join(directory, file))).mode & 0o777, 0o600);
  const env = Object.fromEntries((await readFile(join(directory, 'api.env'), 'utf8')).trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const { noticesSha256, ...bound } = proof;
  const config = configFromEnv({ ...env, JUSTUP_SOURCE_COMMIT: COMMIT, JUSTUP_POLICY_ASSET_PROOF: JSON.stringify({ origin: ORIGIN, ...bound }) });
  for (const locale of POLICY_LOCALES) assert.equal(policyState(config, locale).reviewed, true, locale);
  const runner = bindRunnerConfig(JSON.parse(await readFile(join(directory, 'runner.json'), 'utf8')), { JUSTUP_SOURCE_COMMIT: COMMIT, JUSTUP_BUILD_ID: 'c'.repeat(64) });
  assert.equal(runner.stripeBilling.origin, ORIGIN);
  assert.deepEqual(runner.stripeBilling.offers, config.stripeBilling.offers);
  assert.deepEqual(await checkConfig(release, directory, options), report);
});

test('what is switched off is not written, and its values are not needed', async () => {
  const { directory, report } = await write(OFF);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'runner.json'), 'utf8')), RUNNER_BASE);
  assert.equal(await readFile(join(directory, 'runner.env'), 'utf8'), '');
  assert.ok(report.notUsed.includes('ANTHROPIC_API_KEY'));
  const switched = SETTINGS.filter(({ when }) => when).map(({ name }) => name);
  await checkConfig(release, (await write(without(OFF, ...switched))).directory, options);
});

test('an incomplete set names every missing setting and writes nothing', async () => {
  const missing = async env => {
    const directory = await place(), problems = await problemsOf(writeConfig(release, directory, { env, ...options }));
    await assert.rejects(stat(directory), { code: 'ENOENT' });
    return problems.filter(problem => / is missing/u.test(problem)).map(problem => problem.split(' ')[0]);
  };
  for (const { name } of SETTINGS.filter(({ fallback }) => fallback === undefined)) {
    assert.deepEqual(await missing(without(FULL, name)), [name]);
    assert.deepEqual(await missing({ ...FULL, [name]: '' }), [name]);
  }
  assert.deepEqual(await missing({}), SETTINGS.filter(({ fallback, when }) => fallback === undefined && !when).map(({ name }) => name));
});

test('a contradictory, unknown or malformed setting is refused by name', async () => {
  const cases = [
    [{ JUSTUP_CLAUDE_ENABLED: 'false' }, /^JUSTUP_HIRING_WIRE_ENABLED is on, but needs JUSTUP_CLAUDE_ENABLED/u],
    [{ JUSTUP_NOTICES_SHA256: 'd'.repeat(64) }, /^JUSTUP_NOTICES_SHA256 is not the text of this release/u],
    [{ JUSTUP_POLICY_LOCALES: locales('another-version') }, /^JUSTUP_POLICY_LOCALES does not approve .* en, de, fr, it, es$/u],
    [{ JUSTUP_ORIGIN: 'https://other.example.test' }, /^api\.env is refused by the server/u],
    [{ JUSTUP_POLICY_ASSET_PROOF: '{}' }, /^JUSTUP_POLICY_ASSET_PROOF is not a setting of a host/u],
    [{ JUSTUP_ALLOW_LOCAL_HTTP: 'true' }, /^JUSTUP_ALLOW_LOCAL_HTTP is not a setting of a host/u],
    [{ JUSTUP_ORIGN: ORIGIN }, /^JUSTUP_ORIGN is not a setting of a host/u],
    [{ JUSTUP_CLAUDE_ENABLED: 'yes' }, /^JUSTUP_CLAUDE_ENABLED must be true or false/u],
    [{ JUSTUP_EMAIL_MAX_DAILY: '0' }, /^JUSTUP_EMAIL_MAX_DAILY must be a whole number/u],
    [{ JUSTUP_EMAIL_MAX_DAILY: '11' }, /^runner\.json is refused by the server/u],
    [{ JUSTUP_ANTHROPIC_MONTHLY_LIMIT_NANODOLLARS: '46000000000' }, /^runner\.env is refused by the server: .*45 USD/u],
  ];
  for (const [change, message] of cases) {
    const problems = await problemsOf(writeConfig(release, await place(), { env: { ...FULL, ...change }, ...options }));
    assert.ok(problems.some(problem => message.test(problem)), `${message}: ${problems}`);
  }
});

test('no message or report holds the value of a secret', async () => {
  const secrets = SETTINGS.filter(({ secret }) => secret).map(({ name }) => name), canary = 'canary value\\';
  for (const name of secrets) {
    const problems = await problemsOf(writeConfig(release, await place(), { env: { ...FULL, [name]: canary }, ...options }));
    assert.ok(problems.some(problem => problem.startsWith(name)), name);
    assert.ok(!problems.join('\n').includes('canary'), name);
  }
  const { directory, report } = await write(FULL);
  for (const name of secrets) assert.ok(!JSON.stringify(report).includes(FULL[name]), name);
  await writeFile(join(directory, 'runner.json'), '{"stripeBilling":{"apiKey":canary}}');
  assert.deepEqual(await problemsOf(checkConfig(release, directory, options)), ['runner.json is not a JSON object']);
  const command = spawnSync(process.execPath, [fileURLToPath(new URL('./config.mjs', import.meta.url)), 'write', release, join(temporary, 'config')], { encoding: 'utf8', env: { PATH: process.env.PATH, ...FULL } });
  assert.equal(command.status, 1);
  assert.match(command.stderr, /check that commit out first/u);
  for (const name of secrets) assert.ok(!(command.stdout + command.stderr).includes(FULL[name]), name);
});

test('the check finds hand edits, open files and links', async () => {
  const { directory } = await write(FULL);
  const edit = async (file, change) => { const copy = await place(); await cp(directory, copy, { recursive: true, preserveTimestamps: true }); await writeFile(join(copy, file), change(await readFile(join(copy, file), 'utf8'))); return problemsOf(checkConfig(release, copy, options)); };
  assert.deepEqual(await edit('api.env', text => `# a note\n${text}`), []);
  assert.match((await edit('api.env', text => text.replace('acct_synthetic', 'acct_other')))[0], /^JUSTUP_STRIPE_TEST_ACCOUNT_ID differs between api\.env and runner\.json/u);
  assert.match((await edit('api.env', text => `${text}JUSTUP_ORIGIN=${ORIGIN}\n`))[0], /^JUSTUP_ORIGIN is in api\.env twice/u);
  assert.match((await edit('tunnel.env', text => `${text}TYPESAFE_API_KEY=synthetic-filter-key\n`))[0], /^TYPESAFE_API_KEY does not belong in tunnel\.env/u);
  assert.match((await edit('runner.env', text => `${text}JUSTUP_ANTHROPIC_DAILY_LIMIT_NANODOLLARS=5\n`))[0], /^api\.env does not hold exactly/u);
  assert.match((await edit('runner.json', text => text.replace('{', '{"matching":{},')))[0], /^runner\.json does not hold exactly/u);
  assert.match((await edit('api.env', text => text.replace(/^JUSTUP_CSRF_SECRET=.*\n/mu, '')))[0], /^JUSTUP_CSRF_SECRET is missing/u);
  await chmod(join(directory, 'api.env'), 0o640);
  await rm(join(directory, 'tunnel.env')); await symlink('/etc/hosts', join(directory, 'tunnel.env'));
  assert.deepEqual((await problemsOf(checkConfig(release, directory, options))).sort(),
    ['api.env must belong to you, without access for others', 'tunnel.env is missing', 'tunnel.env is not a configuration file']);
});

test('the files go outside the checkout, into a new directory named config, for the release of this checkout', async () => {
  const env = FULL, checkout = fileURLToPath(new URL('./config', import.meta.url));
  assert.match((await problemsOf(writeConfig(release, checkout, { env, ...options })))[0], /outside the source checkout/u);
  assert.match((await problemsOf(writeConfig(release, join(temporary, 'other'), { env, ...options })))[0], /Name the new directory config/u);
  const { directory } = await write(FULL);
  await assert.rejects(writeConfig(release, directory, { env, ...options }), { code: 'EEXIST' });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8' }).trim();
  assert.notEqual(head, COMMIT);
  assert.match((await problemsOf(checkConfig(release, directory)))[0], /check that commit out first/u);
});
