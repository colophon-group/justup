// The settings list against the code that reads it, and the command that writes and checks config/. Synthetic values only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readGeminiApiKey, readModelChoice, readModelLimits, WORKLOADS } from '../../server/gemini.mjs';
import { descriptionConfigFromEnv } from '../../server/descriptions.mjs';
import { CURRENT_TTL_MS, SWEEP_TTL_MS } from '../../server/feed.mjs';
import { readRateLimits } from '../../server/rate-limit.mjs';
import { ingestConfigFromEnv } from '../../server/ingest.mjs';
import { readJevApiKey, readJevLimits } from '../../server/jev.mjs';
import { configFromEnv } from '../../server/main.mjs';
import { describeNotices, noticePath } from '../../server/policy-proof.mjs';
import { POLICY_LOCALES, policyState } from '../../server/policies.mjs';
import { bindRunnerConfig, RUNNER_KEYS } from '../../server/runner-adapter.mjs';
import { SITE } from '../frontend/site.mjs';
import { describeRelease } from '../release/release.mjs';
import { alertConfigFromEnv } from './alert.mjs';
import { backupSettings } from './backup.mjs';
import { CHANGE_MAX_DAILY, checkConfig, exampleSettings, unitEnvironment, Unfit, writeConfig } from './config.mjs';
import { FILES, NOT_ON_A_HOST, placesOf, RUNNER_BASE, SETTINGS, settingsGuide } from './settings.mjs';

process.umask(0o022);
const COMMIT = 'a'.repeat(40), ORIGIN = SITE.publicOrigin, VERSION = 'synthetic-1';
const page = (path, version = VERSION, plus = true) => `<title>${path}</title><meta name="justup-policy-version" content="${version}"><meta name="justup-policy-plus" content="${plus}"><meta name="justup-policy-reviewed" content="true">`;
const locales = version => FULL.JUSTUP_POLICY_LOCALES.replaceAll(VERSION, version);
const proofOf = async plus => ({ sourceCommit: COMMIT, assetsSha256: 'b'.repeat(64), ...await describeNotices(path => page(path, VERSION, plus)) });
const proof = await proofOf(true), proofWithoutPlus = await proofOf(false);
// Every switch on, and every setting given that has no fallback.
const FULL = Object.fromEntries(exampleSettings(ORIGIN, proof));
const OFF = Object.fromEntries(Object.entries({ ...FULL, JUSTUP_NOTICES_SHA256: proofWithoutPlus.noticesSha256 }).map(([name, value]) => [name, name === 'JUSTUP_STRIPE_MODE' ? 'off' : value === 'true' && name !== 'JUSTUP_POLICIES_REVIEWED' ? 'false' : value]));
let temporary, release, releaseWithoutPlus, count = 0;
// The recorded evaluation pass of the AI filter belongs to the repository, not to these settings.
const options = { commit: COMMIT, qualify: () => {} };
const place = async () => { const parent = join(temporary, `case-${++count}`); await mkdir(parent); return join(parent, 'config'); };
const write = async (env, extra = {}) => {
  const { from = release, ...rest } = typeof extra === 'string' ? { from: extra } : extra;
  const directory = await place();
  return { directory, report: await writeConfig(from, directory, { env, ...options, ...rest }) };
};
const problemsOf = async promise => { try { await promise; } catch (error) { assert.ok(error instanceof Unfit, error.stack); return error.problems; } return []; };
const without = (env, ...names) => Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

before(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), 'justup-config-test-')));
  release = join(temporary, 'release');
  releaseWithoutPlus = join(temporary, 'release-without-plus');
  for (const [root, content] of [[release, proof], [releaseWithoutPlus, proofWithoutPlus]]) {
    await mkdir(root);
    await writeFile(join(root, 'policy-proof.json'), JSON.stringify(content));
    await describeRelease(root, { sourceSha: COMMIT, treeSha: COMMIT, runtimes: {}, schemaVersion: 1 });
  }
});
after(() => rm(temporary, { recursive: true, force: true }));

// The names a reader asks an environment for.
function readBy(env, ...readers) {
  const names = new Set(), seen = new Proxy(env, { get: (target, name) => { names.add(name); return target[name]; } });
  for (const reader of readers) reader(seen);
  return names;
}

test('everything a unit sets is read by its program', async () => {
  // The program reads the address and the port itself, after its configuration.
  const program = await readFile(new URL('../../server/main.mjs', import.meta.url), 'utf8');
  for (const name of ['HOST', 'PORT']) assert.ok(program.includes(`runtimeEnv(process.env, '${name}')`), name);
  const read = { 'justup-preview-api.service': readBy(FULL, configFromEnv).add('JUSTUP_PORT').add('JUSTUP_HOST'), '../ingest/justup-ingest.service': readBy({}, ingestConfigFromEnv), 'justup-preview-runner.service': new Set() };
  for (const [unit, names] of Object.entries(read)) assert.deepEqual(Object.keys(await unitEnvironment(unit)).filter(name => !names.has(name)), [], unit);
});

// justup-deploy takes the files from this list too, through the release. A unit that loads another file, or a file no unit loads, fails here.
test('the list holds exactly the files the units load', async () => {
  const loaded = new Set();
  for (const directory of ['./', '../ingest/']) for (const name of await readdir(new URL(directory, import.meta.url))) {
    if (!name.endsWith('.service')) continue;
    const unit = await readFile(new URL(`${directory}${name}`, import.meta.url), 'utf8');
    for (const [, path] of unit.matchAll(/^EnvironmentFile=(.*)$/gmu)) {
      // justup-deploy writes this one.
      if (path === '/srv/justup_preview/current/identity.env') continue;
      const file = /^\/srv\/justup_preview\/current\/config\/([a-z]+\.env)$/u.exec(path)?.[1];
      assert.ok(file, `${name}: ${path}`);
      loaded.add(file);
    }
  }
  assert.match(await readFile(new URL('./justup-deploy', import.meta.url), 'utf8'), /"JUSTUP_RUNNER_CONFIG": f"[^"]*\/config\/runner\.json"/u);
  assert.deepEqual([...FILES].sort(), [...loaded, 'runner.json'].sort());
});

test('the list holds exactly the settings the code reads', async () => {
  const listed = file => new Set(SETTINGS.filter(setting => setting.in.includes(file)).map(({ name }) => name));
  const elsewhere = new Set([...Object.keys(await unitEnvironment('justup-preview-api.service')), ...Object.keys(NOT_ON_A_HOST),
    'JUSTUP_SOURCE_COMMIT', 'JUSTUP_BUILD_ID', 'JUSTUP_POLICY_ASSET_PROOF']);
  const settings = names => [...names].filter(name => !elsewhere.has(name)).sort();
  // justup-deploy, not the API, compares the approved text with the release.
  const api = listed('api.env'); assert.ok(api.delete('JUSTUP_NOTICES_SHA256'));
  assert.match(await readFile(new URL('./justup-deploy', import.meta.url), 'utf8'), /api\.get\("JUSTUP_NOTICES_SHA256"\)/u);
  assert.deepEqual([...api].sort(), settings(readBy(FULL, configFromEnv)));
  assert.deepEqual([...listed('runner.env')].sort(), settings(readBy(FULL, readModelLimits, readModelChoice, readJevLimits, descriptionConfigFromEnv, readGeminiApiKey, readJevApiKey)));
  assert.deepEqual([...listed('alert.env')].sort(), settings(readBy(FULL, alertConfigFromEnv)));
  assert.deepEqual([...listed('backup.env')].sort(), settings(readBy(FULL, backupSettings)));
  assert.deepEqual([...listed('ingest.env')].sort(), settings(readBy({}, ingestConfigFromEnv)));
  const keys = new Set([...Object.keys(RUNNER_BASE), ...SETTINGS.flatMap(placesOf).filter(({ file }) => file === 'runner.json').map(({ path }) => path.split('.')[0]),
    ...Object.keys(NOT_ON_A_HOST).filter(name => name.startsWith('runner.json:')).map(name => name.slice(12))]);
  assert.deepEqual([...keys].sort(), [...RUNNER_KEYS].sort());
  assert.equal(RUNNER_BASE.dbPath, (await unitEnvironment('justup-preview-api.service')).JUSTUP_DB_PATH);
});

test('the printed guide comes from the list', async () => {
  assert.equal(await readFile(new URL('./settings.md', import.meta.url), 'utf8'), settingsGuide(), 'run: node deploy/host/config.mjs guide > deploy/host/settings.md');
});

test('the fallbacks in the list are the ones the code uses', () => {
  const given = Object.fromEntries(SETTINGS.filter(({ fallback }) => fallback !== undefined).map(({ name, fallback }) => [name, fallback]));
  for (const read of [readModelLimits, readJevLimits, descriptionConfigFromEnv, ingestConfigFromEnv, readRateLimits]) assert.deepEqual(read(given), read({}));
  assert.deepEqual(readModelChoice(given), Object.fromEntries(Object.entries(WORKLOADS).map(([name, { model }]) => [name, model])));
  assert.deepEqual(alertConfigFromEnv({ ...FULL, ...given }), alertConfigFromEnv(FULL));
  assert.deepEqual([Number(given.JUSTUP_CURRENT_TTL_MS), Number(given.JUSTUP_SWEEP_TTL_MS)], [CURRENT_TTL_MS, SWEEP_TTL_MS]);
});

test('a complete set opens the site in every language, in private files that pass the check', async () => {
  const { directory, report } = await write(FULL);
  assert.equal(report.noticesApproved, true);
  assert.equal(report.payments, 'live');
  assert.deepEqual((await readdir(directory)).sort(), [...FILES].sort());
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const file of FILES) assert.equal((await stat(join(directory, file))).mode & 0o777, 0o600);
  const env = Object.fromEntries((await readFile(join(directory, 'api.env'), 'utf8')).trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const { noticesSha256, ...bound } = proof;
  const config = configFromEnv({ ...env, JUSTUP_SOURCE_COMMIT: COMMIT, JUSTUP_POLICY_ASSET_PROOF: JSON.stringify({ origin: ORIGIN, ...bound }) });
  for (const locale of POLICY_LOCALES) assert.equal(policyState(config, locale).reviewed, true, locale);
  const runner = bindRunnerConfig(JSON.parse(await readFile(join(directory, 'runner.json'), 'utf8')), { JUSTUP_SOURCE_COMMIT: COMMIT, JUSTUP_BUILD_ID: 'c'.repeat(64) });
  assert.equal(runner.stripeBilling.origin, ORIGIN);
  assert.equal(runner.stripeBilling.accountId, config.stripeBilling.accountId);
  assert.equal(runner.stripeBilling.portalConfigurationId, config.stripeBilling.portalConfigurationId);
  assert.deepEqual(Object.keys(report.configDigests), [...FILES].sort());
  for (const file of FILES) {
    const expectedDigest = createHash('sha256').update(await readFile(join(directory, file))).digest('hex');
    assert.equal(report.configDigests[file], expectedDigest, file);
  }
  assert.deepEqual(await checkConfig(release, directory, options), report);
});

test('configDigests in checkConfig hashes the exact file bytes on disk', async () => {
  const { directory, report } = await write(FULL);
  const annotated = `# operator note\n${await readFile(join(directory, 'api.env'), 'utf8')}`;
  await writeFile(join(directory, 'api.env'), annotated, { mode: 0o600 });
  const checked = await checkConfig(release, directory, options);
  assert.equal(checked.configDigests['api.env'], createHash('sha256').update(annotated).digest('hex'));
  assert.notEqual(checked.configDigests['api.env'], report.configDigests['api.env']);
  for (const file of FILES.filter(name => name !== 'api.env')) {
    assert.equal(checked.configDigests[file], report.configDigests[file], file);
  }
});

test('the switch and the opening date of Plus go to the API, which stores the date for the runner', async () => {
  const opened = { JUSTUP_PLUS_OPENED_AT: '2026-01-15T08:00:00Z' };
  for (const [env, from] of [[{ ...FULL, ...opened, JUSTUP_PLUS_ON_SALE: 'true' }, release], [{ ...FULL, ...opened }, release], [{ ...OFF, ...opened }, releaseWithoutPlus]]) {
    const { directory } = await write(env, from), api = await readFile(join(directory, 'api.env'), 'utf8'), runner = await readFile(join(directory, 'runner.json'), 'utf8');
    assert.match(api, /^JUSTUP_PLUS_OPENED_AT=2026-01-15T08:00:00Z$/mu); assert.equal(api.includes('JUSTUP_PLUS_ON_SALE=true'), env.JUSTUP_PLUS_ON_SALE === 'true'); assert.doesNotMatch(runner, /plus/iu);
  }
});

test('the notices of the release have to match the Stripe connection', async () => {
  assert.deepEqual(await problemsOf(write(OFF)), ['The notices of this release describe Plus, but JUSTUP_STRIPE_MODE is off. Build the release with the other notices (PLUS in web/policies/content.ts), or change the setting']);
  assert.match((await problemsOf(write({ ...FULL, JUSTUP_NOTICES_SHA256: proofWithoutPlus.noticesSha256 }, releaseWithoutPlus))).join(), /^The notices of this release do not describe Plus, but JUSTUP_STRIPE_MODE is on\./u);
});

test('what is switched off is not written, and its values are not needed', async () => {
  const { directory, report } = await write(OFF, releaseWithoutPlus);
  assert.equal(report.payments, 'off');
  // Sign-in has no switch, so its mail stays.
  const { signInMail, ...rest } = JSON.parse(await readFile(join(directory, 'runner.json'), 'utf8'));
  assert.deepEqual(rest, RUNNER_BASE);
  assert.equal(signInMail.codeKey, OFF.JUSTUP_SIGN_IN_CODE_KEY);
  assert.equal(await readFile(join(directory, 'runner.env'), 'utf8'), '');
  assert.ok(report.notUsed.includes('GEMINI_API_KEY'));
  assert.ok(report.notUsed.includes('JUSTUP_STRIPE_API_KEY'));
  const switched = SETTINGS.filter(({ when }) => when).map(({ name }) => name);
  const offReport = await checkConfig(releaseWithoutPlus, (await write(without(OFF, ...switched), releaseWithoutPlus)).directory, options);
  assert.equal(offReport.payments, 'off');
});

test('test payments require --allow-test-payments on both write and check, and mode must match key', async () => {
  const staging = { ...FULL, JUSTUP_STRIPE_MODE: 'test', JUSTUP_STRIPE_API_KEY: 'rk_test_example' };
  assert.match((await problemsOf(writeConfig(release, await place(), { env: staging, ...options })))[0], /--allow-test-payments/u);
  const { directory, report } = await write(staging, { allowTestPayments: true });
  assert.equal(report.payments, 'test');
  assert.equal(JSON.parse(await readFile(join(directory, 'runner.json'), 'utf8')).stripeBilling.mode, 'test');
  assert.match((await problemsOf(checkConfig(release, directory, options)))[0], /--allow-test-payments/u);
  assert.deepEqual(await checkConfig(release, directory, { ...options, allowTestPayments: true }), report);
  // Key/mode mismatches are refused by the server validator.
  for (const mismatched of [
    { ...FULL, JUSTUP_STRIPE_MODE: 'live', JUSTUP_STRIPE_API_KEY: 'rk_test_example' },
    { ...FULL, JUSTUP_STRIPE_MODE: 'test', JUSTUP_STRIPE_API_KEY: 'rk_live_example' },
  ]) {
    const problems = await problemsOf(writeConfig(release, await place(), { env: mismatched, ...options, allowTestPayments: true }));
    assert.ok(problems.some(problem => /JUSTUP_STRIPE_MODE, JUSTUP_STRIPE_API_KEY are refused by the server/u.test(problem)), String(problems));
  }
  // CLI flag handling.
  const cli = fileURLToPath(new URL('./config.mjs', import.meta.url));
  const badFlag = spawnSync(process.execPath, [cli, 'write', '--unknown', release, await place()], { encoding: 'utf8', env: { PATH: process.env.PATH, ...staging } });
  assert.equal(badFlag.status, 1);
  assert.match(badFlag.stderr, /--allow-test-payments/u);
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
    [{ JUSTUP_GEMINI_ENABLED: 'false' }, /^JUSTUP_HIRING_WIRE_ENABLED is on, but needs JUSTUP_GEMINI_ENABLED/u],
    [{ JUSTUP_NOTICES_SHA256: 'd'.repeat(64) }, /^JUSTUP_NOTICES_SHA256 is not the text of this release/u],
    [{ JUSTUP_POLICY_LOCALES: locales('another-version') }, /^JUSTUP_POLICY_LOCALES does not approve .* en, de, fr, it, es$/u],
    [{ JUSTUP_ORIGIN: 'https://other.example.test', JUSTUP_POLICY_LOCALES: FULL.JUSTUP_POLICY_LOCALES.replaceAll(ORIGIN, 'https://other.example.test') }, /^JUSTUP_ORIGIN is not the publicOrigin/u],
    [{ JUSTUP_POLICY_ASSET_PROOF: '{}' }, /^JUSTUP_POLICY_ASSET_PROOF is not a setting of a host/u],
    [{ JUSTUP_ALLOW_LOCAL_HTTP: 'true' }, /^JUSTUP_ALLOW_LOCAL_HTTP is not a setting of a host/u],
    [{ JUSTUP_ORIGN: ORIGIN }, /^JUSTUP_ORIGN is not a setting of a host/u],
    [{ JUSTUP_GEMINI_ENABLED: 'yes' }, /^JUSTUP_GEMINI_ENABLED must be true or false/u],
    [{ JUSTUP_MAIL_MAX_DAILY: '0' }, /^JUSTUP_MAIL_MAX_DAILY must be a whole number/u],
    [{ JUSTUP_POLICY_LOCALES: FULL.JUSTUP_POLICY_LOCALES.replace('"it"', '"xx"') }, /^JUSTUP_POLICY_LOCALES is refused/u],
    // Fine alone, but the fallback goes to a language without an approval.
    [{ JUSTUP_POLICY_LOCALES: FULL.JUSTUP_POLICY_LOCALES.replace('"reviewed":true', '"reviewed":false'), JUSTUP_POLICY_FALLBACKS: '{"it":"en"}' }, /do not fit together: JUSTUP_POLICY_LOCALES, JUSTUP_POLICY_FALLBACKS$/u],
    // Plus is sold only with billing on, and from an opening date on.
    [{ JUSTUP_PLUS_ON_SALE: 'true', JUSTUP_STRIPE_MODE: 'off', JUSTUP_PLUS_OPENED_AT: '2026-01-15T08:00:00Z' }, /^JUSTUP_PLUS_ON_SALE is on, but needs JUSTUP_STRIPE_MODE$/u],
    [{ JUSTUP_PLUS_ON_SALE: 'true' }, /^JUSTUP_PLUS_ON_SALE is refused by the server/u],
    [{ JUSTUP_PLUS_ON_SALE: 'true', JUSTUP_PLUS_OPENED_AT: '2999-01-15T08:00:00Z' }, /^JUSTUP_PLUS_ON_SALE, JUSTUP_PLUS_OPENED_AT are refused by the server/u],
    [{ JUSTUP_PLUS_OPENED_AT: '2026-02-30T08:00:00Z' }, /^JUSTUP_PLUS_OPENED_AT is refused by the server/u],
    // The record of used free weeks keeps its own key, and a changed key differs from the one before.
    [{ JUSTUP_FREE_WEEK_KEY: 'k'.repeat(40), JUSTUP_FREE_WEEK_PREVIOUS_KEY: 'k'.repeat(40) }, /do not fit together: JUSTUP_FREE_WEEK_KEY, JUSTUP_FREE_WEEK_PREVIOUS_KEY$/u],
    [{ JUSTUP_SIGN_IN_CODE_KEY: 'k'.repeat(40), JUSTUP_FREE_WEEK_KEY: 'k'.repeat(40) }, /do not fit together: JUSTUP_SIGN_IN_CODE_KEY, JUSTUP_FREE_WEEK_KEY$/u],
  ];
  for (const [change, message] of cases) {
    const problems = await problemsOf(writeConfig(release, await place(), { env: { ...FULL, ...change }, ...options }));
    assert.ok(problems.some(problem => message.test(problem)), `${message}: ${problems}`);
  }
});

test('a value the services refuse is refused by the name of its setting', async () => {
  const day = 86_400_000;
  const wrong = {
    // The bounds of createFeed and createAuth.
    JUSTUP_SWEEP_TTL_MS: String(day + 1), JUSTUP_CURRENT_TTL_MS: String(day + 1),
    JUSTUP_GEMINI_MONTHLY_LIMIT_NANODOLLARS: '46000000000', JUSTUP_GEMINI_SEARCH_MODEL: 'another-model', JUSTUP_JEV_MONTHLY_LIMIT_NANODOLLARS: '5000000000',
    JUSTUP_INGEST_KEY_URL: 'http://source.example.test', JUSTUP_INGEST_DEADLINE_MS: '300000', JUSTUP_DESCRIPTION_ORIGIN: 'http://assets.example.test', JUSTUP_ALERT_MAX_DAILY: '1',
  };
  for (const [name, value] of Object.entries(wrong)) {
    const problems = await problemsOf(writeConfig(release, await place(), { env: { ...FULL, [name]: value }, ...options }));
    assert.equal(problems.length, 1, `${name}: ${problems}`);
    assert.ok(problems[0].startsWith(`${name} is refused by the server: `), `${name}: ${problems}`);
  }
  // The largest values the services take.
  await write({ ...FULL, JUSTUP_SWEEP_TTL_MS: String(day), JUSTUP_CURRENT_TTL_MS: String(day) });
  assert.equal((await problemsOf(writeConfig(release, await place(), { env: { ...FULL, JUSTUP_CURRENT_TTL_MS: String(day + 1), JUSTUP_SWEEP_TTL_MS: String(day + 1) }, ...options }))).length, 2);
});

test('the mail limits are judged together, so any plan fits', async () => {
  const limits = (daily, monthly, reserveDaily, reserveMonthly) => ({ ...FULL, JUSTUP_MAIL_MAX_DAILY: daily, JUSTUP_MAIL_MAX_MONTHLY: monthly, JUSTUP_MAIL_ALERT_RESERVE_DAILY: reserveDaily, JUSTUP_MAIL_ALERT_RESERVE_MONTHLY: reserveMonthly });
  // More a day than the example has a month.
  const { directory } = await write(limits('50000', '50000', '100', '1000'));
  const { codeKey, apiKey, ...written } = JSON.parse(await readFile(join(directory, 'runner.json'), 'utf8')).signInMail;
  assert.deepEqual(written, { maxDaily: 50_000, maxMonthly: 50_000, alertReserveDaily: 100, alertReserveMonthly: 1000 });
  for (const wrong of [limits('3001', '3000', '10', '300'), limits('100', '3000', '99', '300'), limits('100', '3000', '10', '9')]) {
    assert.deepEqual(await problemsOf(writeConfig(release, await place(), { env: wrong, ...options })),
      ['JUSTUP_MAIL_MAX_DAILY, JUSTUP_MAIL_MAX_MONTHLY, JUSTUP_MAIL_ALERT_RESERVE_DAILY, JUSTUP_MAIL_ALERT_RESERVE_MONTHLY are refused by the server: they do not fit each other']);
  }
});

test('the reserve holds every mail that is not a sign-in code', async () => {
  const problems = async change => (await problemsOf(writeConfig(release, await place(), { env: { ...FULL, ...change }, ...options }))).map(problem => problem.split(',')[0]);
  assert.deepEqual(await problems({ JUSTUP_MAIL_ALERT_RESERVE_DAILY: '15', JUSTUP_MAIL_ALERT_RESERVE_MONTHLY: '465' }), []);
  assert.deepEqual(await problems({ JUSTUP_MAIL_ALERT_RESERVE_DAILY: '14', JUSTUP_MAIL_ALERT_RESERVE_MONTHLY: '464' }), ['JUSTUP_MAIL_ALERT_RESERVE_DAILY must be at least 15', 'JUSTUP_MAIL_ALERT_RESERVE_MONTHLY must be at least 465']);
  assert.deepEqual(await problems({ JUSTUP_ALERT_MAX_DAILY: '7' }), ['JUSTUP_MAIL_ALERT_RESERVE_DAILY must be at least 16', 'JUSTUP_MAIL_ALERT_RESERVE_MONTHLY must be at least 496']);
  assert.match(await readFile(new URL('./justup-deploy', import.meta.url), 'utf8'), new RegExp(`^CHANGE_MAX_DAILY, .* = ${CHANGE_MAX_DAILY}, `, 'mu'));
});

test('the AI filter needs a recorded evaluation pass, and only when it is on', async () => {
  const unqualified = { ...options, qualify: () => { throw new Error('no pass'); } };
  assert.deepEqual(await problemsOf(writeConfig(release, await place(), { env: FULL, ...unqualified })), ['JUSTUP_AI_FILTER_ENABLED is on, but this release has no recorded evaluation pass of the AI filter']);
  assert.deepEqual(await problemsOf(checkConfig(release, (await write(FULL)).directory, unqualified)), ['JUSTUP_AI_FILTER_ENABLED is on, but this release has no recorded evaluation pass of the AI filter']);
  await writeConfig(release, await place(), { env: { ...FULL, JUSTUP_AI_FILTER_ENABLED: 'false' }, ...unqualified });
});

test('a value of the wrong form is refused by name and not printed', async () => {
  const wrong = {
    JUSTUP_ORIGIN: ['https://site.example.test/', 'http://site.example.test'], JUSTUP_NOTICES_SHA256: ['ABCDEF'.repeat(11)],
    JUSTUP_TRUSTED_INGRESS_SECRET: ['A'.repeat(42), `${'A'.repeat(42)}B`], JUSTUP_CSRF_SECRET: ['short-value'], JUSTUP_CURSOR_SECRET: ['short-value'],
    JUSTUP_SIGN_IN_CODE_KEY: ['short-value'], JUSTUP_FREE_WEEK_KEY: ['short-value'], JUSTUP_FREE_WEEK_PREVIOUS_KEY: ['short-value'], JUSTUP_PLUS_OPENED_AT: ['2026-12-31', '2027-01-15T08:00:00+01:00'], JUSTUP_SIGN_IN_RESEND_API_KEY: ['short'],
    JUSTUP_STRIPE_MODE: ['true', 'sandbox'], JUSTUP_STRIPE_ACCOUNT_ID: ['cus_wrongkind'], JUSTUP_STRIPE_PORTAL_CONFIGURATION_ID: ['prod_wrongkind'],
    JUSTUP_STRIPE_WEBHOOK_SECRET: ['whsec_short'], JUSTUP_STRIPE_API_KEY: ['sk_live_wrongkind', 'sk_test_wrongkind'],
    GEMINI_API_KEY: ['short-gemini-key'], TYPESAFE_API_KEY: ['seven77'], JUSTUP_ALERT_EMAIL: ['nobody', 'nobody@host'], JUSTUP_ALERT_RESEND_API_KEY: ['short'],
    JUSTUP_BACKUP_RECIPIENT: ['AGE-SECRET-KEY-1WRONGHALF'], JUSTUP_BACKUP_ENDPOINT: ['https://storage.example.test'], JUSTUP_BACKUP_ACCESS_KEY_ID: ['short-id'], JUSTUP_BACKUP_SECRET_ACCESS_KEY: ['short-secret'], TUNNEL_TOKEN: ['short-token'],
  };
  assert.deepEqual(Object.keys(wrong).sort(), SETTINGS.filter(({ pattern }) => pattern).map(({ name }) => name).sort());
  for (const [name, values] of Object.entries(wrong)) for (const value of values) {
    const problems = await problemsOf(writeConfig(release, await place(), { env: { ...FULL, [name]: value }, ...options }));
    assert.equal(problems.length, 1, `${name}: ${problems}`);
    assert.ok(problems[0].startsWith(`${name} has the wrong form: `), `${name}: ${problems}`);
    assert.ok(!problems[0].includes(value), name);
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
  assert.match((await edit('api.env', text => text.replace('acct_example', 'acct_other')))[0], /^JUSTUP_STRIPE_ACCOUNT_ID differs between api\.env and runner\.json/u);
  assert.match((await edit('api.env', text => `${text}JUSTUP_ORIGIN=${ORIGIN}\n`))[0], /^JUSTUP_ORIGIN is in api\.env twice/u);
  assert.match((await edit('tunnel.env', text => `${text}TYPESAFE_API_KEY=example-filter-key\n`))[0], /^TYPESAFE_API_KEY does not belong in tunnel\.env/u);
  assert.match((await edit('runner.env', text => `${text}JUSTUP_GEMINI_DAILY_LIMIT_NANODOLLARS=1200000000\n`))[0], /^api\.env does not hold exactly/u);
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
