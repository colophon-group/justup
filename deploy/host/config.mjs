// The operator's command for a host's config/ files: write them from the environment, or check existing ones, against
// one extracted release. It runs on the operator's machine, contacts nothing, and never prints a value.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readGeminiApiKey, readModelChoice, readModelLimits } from '../../server/gemini.mjs';
import { descriptionConfigFromEnv } from '../../server/descriptions.mjs';
import { ingestConfigFromEnv } from '../../server/ingest.mjs';
import { assertJevQualified } from '../../server/jev-qualification.mjs';
import { readJevApiKey, readJevLimits } from '../../server/jev.mjs';
import { configFromEnv, createConfiguredApplication } from '../../server/main.mjs';
import { POLICY_LOCALES, policyState } from '../../server/policies.mjs';
import { noticePath } from '../../server/policy-proof.mjs';
import { bindRunnerConfig } from '../../server/runner-adapter.mjs';
import { SITE } from '../frontend/site.mjs';
import { POLICY_PROOF } from '../release/build.mjs';
import { verifyRelease } from '../release/release.mjs';
import { alertConfigFromEnv, maxWithoutState } from './alert.mjs';
import { backupSettings } from './backup.mjs';
import { FILES, NOT_ON_A_HOST, placesOf, RUNNER_BASE, SETTINGS, settingsGuide } from './settings.mjs';

const USAGE = 'Usage: node deploy/host/config.mjs write [--allow-test-payments] <extracted-release> <new-directory>/config | check [--allow-test-payments] <extracted-release> <directory>/config | guide';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUNNER = 'runner.json', STRIPE = 'JUSTUP_STRIPE_MODE';
// The mails a day of justup-deploy about changes. They use the same plan.
export const CHANGE_MAX_DAILY = 6;
const byName = new Map(SETTINGS.map(setting => [setting.name, setting]));
const on = (values, name) => {
  const setting = byName.get(name), value = values.get(name);
  if (setting.off !== undefined) return value !== undefined && value !== setting.off && (!setting.pattern || setting.pattern.test(value));
  return value === 'true';
};

export class Unfit extends Error {
  constructor(problems) { super(problems.join('\n')); this.problems = problems; }
}

// What the API's unit sets, so that the files are checked in the environment they run in.
export async function unitEnvironment(name) {
  const unit = await readFile(new URL(`./${name}`, import.meta.url), 'utf8');
  return Object.fromEntries([...unit.matchAll(/^Environment=([A-Z_]+)=(.*)$/gmu)].map(([, key, value]) => [key, value]));
}

export async function readRelease(directory, commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()) {
  const root = resolve(directory), { buildId, sourceSha } = await verifyRelease(root);
  // This checkout holds the list of settings and the checks, so it has to be the release's own.
  if (sourceSha !== commit) throw new Unfit([`The release is commit ${sourceSha}; check that commit out first`]);
  return { buildId, sourceSha, proof: JSON.parse(await readFile(join(root, POLICY_PROOF), 'utf8')) };
}

// A section of runner.json that has a switch exists only while it is on.
function written({ file, path }, values) {
  if (file !== RUNNER || !path.includes('.')) return true;
  const section = path.split('.')[0];
  const toggle = SETTINGS.find(setting => (setting.type === 'boolean' || setting.off !== undefined) && setting.in.some(place => place.startsWith(`${RUNNER}:${section}.`)));
  return !toggle || on(values, toggle.name);
}
const used = (setting, values) => !setting.when || setting.when.some(name => on(values, name));

// Problems that need no server code: what is missing, malformed or contradictory. Each names its setting, never a value.
function settingProblems(values, { allowTestPayments = false } = {}) {
  const problems = [];
  for (const setting of SETTINGS) {
    const { name, type, pattern, when, needs, about, fallback } = setting, value = values.get(name);
    if (!used(setting, values)) continue;
    if (value === undefined) {
      if (fallback === undefined) problems.push(`${name} is missing${when ? `, and ${when.filter(other => on(values, other)).join(' and ')} is on` : ''}: ${about}`);
      continue;
    }
    // The service manager and justup-deploy read one plain line per setting, without quotes or escapes.
    if (!/^(?![\s"'])[\x20-\x7e]+(?<!\s)$/u.test(value) || value.includes('\\')) problems.push(`${name} must be one line of plain characters without a backslash or a quote at the start`);
    else if (type === 'boolean' && !['true', 'false'].includes(value)) problems.push(`${name} must be true or false`);
    else if (type === 'integer' && !(/^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value)))) problems.push(`${name} must be a whole number above zero`);
    else if (type === 'json' && !isObject(value)) problems.push(`${name} must be a JSON object`);
    else if (pattern && !pattern.test(value)) problems.push(`${name} has the wrong form: ${about}`);
    if (needs && on(values, name) && !on(values, needs)) problems.push(`${name} is on, but needs ${needs}`);
  }
  if (values.get('JUSTUP_STRIPE_MODE') === 'test' && !allowTestPayments) {
    problems.push('JUSTUP_STRIPE_MODE is test, which accepts sandbox payments. Pass --allow-test-payments for staging');
  }
  return problems;
}
function isObject(text) {
  try { const value = JSON.parse(text); return value !== null && typeof value === 'object' && !Array.isArray(value); } catch { return false; }
}

// The content of every file, from valid settings.
export function render(values) {
  const lines = new Map(FILES.filter(file => file !== RUNNER).map(file => [file, []])), runner = { ...RUNNER_BASE };
  for (const setting of SETTINGS) {
    const value = values.get(setting.name);
    if (value === undefined || !used(setting, values)) continue;
    for (const place of placesOf(setting)) {
      if (!written(place, values)) continue;
      if (place.file !== RUNNER) { lines.get(place.file).push(`${setting.name}=${value}\n`); continue; }
      if (value === (setting.off ?? 'false')) continue;
      const [section, key] = place.path.split('.'), parsed = setting.on ?? (setting.type ? JSON.parse(value) : value);
      if (key) (runner[section] ??= {})[key] = parsed; else runner[section] = parsed;
    }
  }
  return new Map([...[...lines].map(([file, content]) => [file, content.join('')]), [RUNNER, `${JSON.stringify(runner, null, 2)}\n`]]);
}

const environment = content => Object.fromEntries(content.split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));

// A complete set of valid settings for a release, with every switch on. The Stripe switch follows the release's notices.
export function exampleSettings(origin, { noticesSha256, plus, locales }) {
  const approved = Object.fromEntries(Object.entries(locales).map(([locale, { version }]) => [locale,
    { reviewed: true, version, privacyUrl: `${origin}/${noticePath('privacy', locale)}`, usageUrl: `${origin}/${noticePath('usage', locale)}` }]));
  return new Map([...SETTINGS.filter(({ example }) => example).map(({ name, example }) => [name, example]),
    ['JUSTUP_ORIGIN', origin], ['JUSTUP_NOTICES_SHA256', noticesSha256], ['JUSTUP_POLICY_LOCALES', JSON.stringify(approved)], [STRIPE, plus ? 'live' : 'off']]);
}

// The API's configuration on a host, from the content of the files and the environment of its unit.
export function apiConfig(values, files, unit, { buildId, sourceSha, proof: { noticesSha256, ...proof } }) {
  return configFromEnv({ ...unit, ...environment(files.get('api.env')), JUSTUP_SOURCE_COMMIT: sourceSha, JUSTUP_BUILD_ID: buildId,
    JUSTUP_POLICY_ASSET_PROOF: JSON.stringify({ origin: values.get('JUSTUP_ORIGIN'), ...proof }) });
}

// Starts what the units start with these settings, as far as it opens nothing outside this process: the API on an
// empty database in memory, and the readers of the runner and the ingest. An error of the server can quote its
// input, so only the file is reported.
async function refusedFile(values, unit, release) {
  const files = render(values);
  const starts = {
    'api.env': async () => {
      const config = { ...apiConfig(values, files, unit, release), dbPath: ':memory:', acceptPastOpening: true, sharedState: false, runnerStatusPath: '/nonexistent/runner-status.json' };
      await (await createConfiguredApplication({ config })).close();
    },
    'runner.env': () => {
      const runner = environment(files.get('runner.env'));
      readModelLimits(runner); readModelChoice(runner); readJevLimits(runner); descriptionConfigFromEnv(runner);
      if (runner.GEMINI_API_KEY !== undefined) readGeminiApiKey(runner);
      if (runner.TYPESAFE_API_KEY !== undefined) readJevApiKey(runner);
    },
    [RUNNER]: () => bindRunnerConfig(JSON.parse(files.get(RUNNER)), { JUSTUP_SOURCE_COMMIT: release.sourceSha, JUSTUP_BUILD_ID: release.buildId }),
    'alert.env': () => alertConfigFromEnv(environment(files.get('alert.env'))),
    'backup.env': () => backupSettings(environment(files.get('backup.env'))),
    'ingest.env': () => ingestConfigFromEnv(environment(files.get('ingest.env'))),
  };
  for (const [file, start] of Object.entries(starts)) try { await start(); } catch { return file; }
  return null;
}

// Each setting, or each group of them, is tried alone beside the examples, so that a refusal has a name. Settings that
// are fine alone but not together are found by exchanging one after the other for its example.
async function serverProblems(values, release, qualify) {
  const unit = await unitEnvironment('justup-preview-api.service'), { proof } = release, problems = [];
  // First, because no setting beside it is accepted while these two disagree.
  if (proof.plus !== on(values, STRIPE)) return [`The notices of this release ${proof.plus ? 'describe' : 'do not describe'} Plus, but ${STRIPE} is ${on(values, STRIPE) ? 'on' : 'off'}. Build the release with the other notices (PLUS in web/policies/content.ts), or change the setting`];
  const examples = exampleSettings(values.get('JUSTUP_ORIGIN'), proof), names = SETTINGS.filter(setting => values.has(setting.name) && used(setting, values));
  for (const tried of Map.groupBy(names, ({ name, group }) => group ?? name).values()) {
    if (!await refusedFile(new Map([...examples, ...tried.map(({ name }) => [name, values.get(name)])]), unit, release)) continue;
    problems.push(tried.length === 1 ? `${tried[0].name} is refused by the server: ${tried[0].about}` : `${tried.map(({ name }) => name).join(', ')} are refused by the server: they do not fit each other`);
  }
  const file = problems.length ? null : await refusedFile(values, unit, release);
  if (file) {
    const involved = [];
    for (const { name } of names) {
      const exchanged = new Map(values);
      if (examples.has(name)) exchanged.set(name, examples.get(name)); else exchanged.delete(name);
      if (!await refusedFile(exchanged, unit, release)) involved.push(name);
    }
    problems.push(`${file} is refused by the server: these settings do not fit together: ${involved.join(', ') || 'more than one'}`);
  }
  // The runner does not start with the filter on and no pass for its version. No setting can change that.
  if (on(values, 'JUSTUP_AI_FILTER_ENABLED')) try { qualify(); } catch { problems.push('JUSTUP_AI_FILTER_ENABLED is on, but this release has no recorded evaluation pass of the AI filter'); }
  if (values.get('JUSTUP_ORIGIN') !== SITE.publicOrigin) problems.push(`JUSTUP_ORIGIN is not the publicOrigin of deploy/frontend/site.json, ${SITE.publicOrigin}`);
  if (values.get('JUSTUP_NOTICES_SHA256') !== proof.noticesSha256) {
    problems.push(`JUSTUP_NOTICES_SHA256 is not the text of this release, which is ${proof.noticesSha256}. Set it after the notices are approved`);
  }
  // Sign-in codes leave this reserve of the shared mail plan, so it has to hold every other sender.
  if (!problems.length) {
    const { maxDaily } = alertConfigFromEnv(Object.fromEntries(values)), daily = maxDaily + maxWithoutState(maxDaily) + CHANGE_MAX_DAILY;
    for (const [name, least] of [['JUSTUP_MAIL_ALERT_RESERVE_DAILY', daily], ['JUSTUP_MAIL_ALERT_RESERVE_MONTHLY', 31 * daily]]) {
      if (Number(values.get(name)) < least) problems.push(`${name} must be at least ${least}, for every mail that is not a sign-in code`);
    }
  }
  if (!problems.length && on(values, 'JUSTUP_POLICIES_REVIEWED')) {
    const config = apiConfig(values, render(values), unit, release), closed = POLICY_LOCALES.filter(locale => !policyState(config, locale).reviewed);
    if (closed.length) problems.push(`JUSTUP_POLICY_LOCALES does not approve the notices of this release (version ${proof.locales.en.version}) for: ${closed.join(', ')}`);
  }
  return problems;
}

async function checked(values, release, qualify, { allowTestPayments = false } = {}) {
  const problems = settingProblems(values, { allowTestPayments });
  if (problems.length) throw new Unfit(problems);
  const refused = await serverProblems(values, release, qualify);
  if (refused.length) throw new Unfit(refused);
  return render(values);
}

// Names and file digests only; never a value.
const sha256 = content => createHash('sha256').update(content).digest('hex');
const configDigests = files => Object.fromEntries([...files.keys()].sort().map(name => [name, sha256(files.get(name))]));

function report(values, files) {
  const names = test => SETTINGS.filter(test).map(({ name }) => name);
  const given = setting => values.has(setting.name);
  return { noticesApproved: on(values, 'JUSTUP_POLICIES_REVIEWED'), payments: values.get('JUSTUP_STRIPE_MODE'),
    given: names(setting => given(setting) && used(setting, values)),
    default: names(setting => !given(setting) && used(setting, values)), notUsed: names(setting => given(setting) && !used(setting, values)),
    configDigests: configDigests(files) };
}

export async function writeConfig(releaseDirectory, output, { env = process.env, commit, qualify = assertJevQualified, allowTestPayments = false } = {}) {
  const parent = await realpath(dirname(resolve(output))), directory = join(parent, basename(output));
  // justup-deploy accepts the files only below this name.
  if (basename(directory) !== 'config') throw new Unfit(['Name the new directory config']);
  if (!relative(await realpath(ROOT), directory).startsWith('..')) throw new Unfit(['Write the configuration outside the source checkout']);
  const release = await readRelease(releaseDirectory, commit);
  // An empty value counts as missing.
  const values = new Map(SETTINGS.filter(({ name }) => env[name]).map(({ name }) => [name, env[name]]));
  const unknown = Object.keys(env).filter(name => name.startsWith('JUSTUP_') && !byName.has(name));
  if (unknown.length) throw new Unfit(unknown.map(name => `${name} is not a setting of a host${NOT_ON_A_HOST[name] ? `: ${NOT_ON_A_HOST[name]}` : ''}`));
  const files = await checked(values, release, qualify, { allowTestPayments });
  await mkdir(directory, { mode: 0o700 });
  try {
    for (const [file, content] of files) await writeFile(join(directory, file), content, { flag: 'wx', mode: 0o600 });
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  return report(values, files);
}

// Existing files must be private, and exactly what their own settings would write.
export async function checkConfig(releaseDirectory, input, { commit, qualify = assertJevQualified, allowTestPayments = false } = {}) {
  const directory = resolve(input), release = await readRelease(releaseDirectory, commit), problems = [], files = new Map(), rawFiles = new Map();
  const isPrivate = (info, label) => { if (info.uid !== process.getuid() || info.mode & 0o077) problems.push(`${label} must belong to you, without access for others`); };
  const info = await lstat(directory);
  if (!info.isDirectory()) throw new Unfit(['The configuration is not a directory']);
  isPrivate(info, 'The directory');
  for (const name of await readdir(directory)) {
    const file = await lstat(join(directory, name));
    if (!FILES.includes(name) || !file.isFile()) { problems.push(`${name} is not a configuration file`); continue; }
    isPrivate(file, name);
    const bytes = await readFile(join(directory, name));
    rawFiles.set(name, bytes);
    files.set(name, bytes.toString('utf8'));
  }
  for (const file of FILES) if (!files.has(file)) problems.push(`${file} is missing`);
  if (problems.length) throw new Unfit(problems);
  const values = collect(files, problems);
  if (problems.length) throw new Unfit(problems);
  const expected = await checked(values, release, qualify, { allowTestPayments });
  for (const [file, content] of files) {
    const same = file === RUNNER ? isDeepStrictEqual(JSON.parse(content), JSON.parse(expected.get(file))) : isDeepStrictEqual(environment(content), environment(expected.get(file)));
    if (!same) problems.push(`${file} does not hold exactly what its settings give; write the files again`);
  }
  if (problems.length) throw new Unfit(problems);
  return report(values, rawFiles);
}

// The settings the files hold. A name twice, an unknown name and two different values for one setting are problems.
function collect(files, problems) {
  const values = new Map(), found = new Map();
  let runner;
  try { runner = JSON.parse(files.get(RUNNER)); } catch { /* reported below */ }
  if (!isObject(files.get(RUNNER))) { problems.push(`${RUNNER} is not a JSON object`); return values; }
  for (const [file, content] of files) {
    if (file === RUNNER) continue;
    const names = new Set();
    for (const [index, line] of content.split('\n').entries()) {
      if (!line || line.startsWith('#')) continue;
      const name = /^([A-Z][A-Z0-9_]*)=/u.exec(line)?.[1];
      if (!name) problems.push(`${file} line ${index + 1} is not a setting`);
      else if (!byName.get(name)?.in.includes(file)) problems.push(`${name} does not belong in ${file}`);
      else if (names.has(name)) problems.push(`${name} is in ${file} twice`);
      else { names.add(name); found.set(`${file}:${name}`, line.slice(name.length + 1)); }
    }
    files.set(file, content.split('\n').filter(line => line && !line.startsWith('#')).map(line => `${line}\n`).join(''));
  }
  const text = (setting, value) => {
    if (setting.type === 'boolean') return value === undefined ? 'false' : isDeepStrictEqual(value, setting.on ?? true) ? 'true' : 'other';
    if (setting.off !== undefined) return value === undefined ? setting.off : typeof value === 'string' ? value : JSON.stringify(value);
    return value === undefined || typeof value === 'string' ? value : JSON.stringify(value);
  };
  for (const setting of SETTINGS) for (const { file, path } of placesOf(setting)) {
    const value = file === RUNNER ? text(setting, path.split('.').reduce((node, key) => node?.[key], runner)) : found.get(`${file}:${setting.name}`);
    if (value === undefined) continue;
    const known = values.get(setting.name);
    const same = known === undefined || (setting.type === 'json' ? isObject(known) && isObject(value) && isDeepStrictEqual(JSON.parse(known), JSON.parse(value)) : known === value);
    if (same) values.set(setting.name, known ?? value);
    else problems.push(`${setting.name} differs between ${setting.in.map(place => place.split(':')[0]).join(' and ')}`);
  }
  return values;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [command, ...rawArgs] = process.argv.slice(2);
  const allowTestPayments = rawArgs.includes('--allow-test-payments');
  const args = rawArgs.filter(arg => arg !== '--allow-test-payments');
  const duplicateFlag = rawArgs.length - args.length > 1;
  try {
    if (command === 'guide' && !rawArgs.length) process.stdout.write(settingsGuide());
    else if (command === 'write' && args.length === 2 && !duplicateFlag && !args.some(arg => arg.startsWith('-'))) console.log(JSON.stringify(await writeConfig(...args, { allowTestPayments }), null, 2));
    else if (command === 'check' && args.length === 2 && !duplicateFlag && !args.some(arg => arg.startsWith('-'))) console.log(JSON.stringify(await checkConfig(...args, { allowTestPayments }), null, 2));
    else throw new Error(USAGE);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
