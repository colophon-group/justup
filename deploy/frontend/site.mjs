// Operator commands for the site's Cloudflare Worker: check DNS, deploy a release's web build, compare it, roll back.
// Run by hand. It changes one Worker and its hostname, and never a tunnel or another DNS record.
import { execFileSync } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { smoke } from '../../scripts/frontend-smoke.mjs';
import { verifyRelease } from '../release/release.mjs';
import { describeHealth, readHealth } from './health.mjs';

const ZONE = 'justup.work';
const USAGE = 'Usage: node deploy/frontend/site.mjs check | deploy <extracted-release> <build-id> | smoke <extracted-release> <build-id> | health | rollback [version-id]';
const path = name => fileURLToPath(new URL(name, import.meta.url));
export const SITE = JSON.parse(await readFile(new URL('./site.json', import.meta.url), 'utf8'));

// The Cloudflare account also serves other products. Only names in this zone and this Worker are ours.
export function checkSite(site) {
  if (!/^justup-[a-z0-9-]{2,50}$/u.test(site.worker)) throw new Error(`Not a Justup Worker: ${site.worker}`);
  const names = [new URL(site.publicOrigin).hostname, new URL(site.apiOrigin).hostname, ...Object.values(site.mail)];
  for (const name of names) if (!name.endsWith(`.${ZONE}`)) throw new Error(`Not a name in ${ZONE}: ${name}`);
  return site;
}

const absent = error => { if (['ENOTFOUND', 'ENODATA'].includes(error.code)) return []; throw error; };

// Returns one line per missing or wrong record, each naming the record.
export async function missingRecords(site, resolver) {
  const { domain, bounceDomain, dkim, dmarc } = checkSite(site).mail, missing = [];
  const text = async name => (await resolver.resolveTxt(name).catch(absent)).map(parts => parts.join(''));
  const origin = new URL(site.apiOrigin).hostname;
  if (!(await resolver.resolve4(origin).catch(absent)).length) {
    missing.push(`${origin}: no address. Add it as the public hostname of the tunnel ${site.worker} in the Cloudflare dashboard, for http://127.0.0.1:8787.`);
  }
  if (!(await text(bounceDomain)).some(value => /^v=spf1 .*include:amazonses\.com/u.test(value))) missing.push(`${bounceDomain}: no SPF record (TXT) for mail from ${domain}.`);
  if (!(await resolver.resolveMx(bounceDomain).catch(absent)).length) missing.push(`${bounceDomain}: no MX record for bounced mail.`);
  if (!(await text(dkim)).some(value => /(?:^|;)\s*p=[A-Za-z0-9+/]{100,}/u.test(value))) missing.push(`${dkim}: no DKIM key (TXT).`);
  if (!(await text(dmarc)).some(value => /^v=DMARC1;.*\bp=(?:quarantine|reject)\b/u.test(value))) missing.push(`${dmarc}: no DMARC record (TXT). Add: v=DMARC1; p=quarantine; adkim=s; aspf=r`);
  return missing;
}

function credentials(env) {
  const names = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'];
  for (const name of names) if (!env[name]) throw new Error(`Set ${name}`);
  return Object.fromEntries(names.map(name => [name, env[name]]));
}

// Wrangler takes over an existing DNS record or another Worker's hostname without asking, so that is refused here.
async function checkHostname(site, { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID }, resolver, request) {
  const { hostname } = new URL(site.publicOrigin);
  const response = await request(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(CLOUDFLARE_ACCOUNT_ID)}/workers/domains?hostname=${hostname}`,
    { headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Cloudflare answered ${response.status} when asked who serves ${hostname}`);
  const owner = (await response.json()).result.find(domain => domain.hostname === hostname);
  if (owner && owner.service !== site.worker) throw new Error(`${hostname} belongs to the Worker ${owner.service}`);
  if (!owner && (await resolver.resolve4(hostname).catch(absent)).length) throw new Error(`${hostname} already has a DNS record that is not this Worker's. Remove it first.`);
}

async function inPrivateDirectory(use) {
  const directory = await mkdtemp(join(tmpdir(), 'justup-site-'));
  try { return await use(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

// Wrangler sees the two credentials it needs and an empty home, so no stored login or configuration can stand in for them.
function wranglerIn(home, secrets, env, run) {
  const base = { PATH: env.PATH, HOME: home, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: path('./wrangler'), env: base });
  return (...args) => run(process.execPath, [path('./wrangler/node_modules/wrangler/bin/wrangler.js'), ...args], { cwd: home, env: { ...base, ...secrets } });
}

// A configured copy of the release's web build. The release itself stays as it was verified.
async function configuredWeb(directory, buildId, site, home) {
  const root = resolve(directory), release = await verifyRelease(root), web = join(home, 'web');
  if (release.buildId !== buildId) throw new Error(`The release has the build ID ${release.buildId}`);
  await cp(join(root, 'web'), web, { recursive: true });
  execFileSync(process.execPath, [path('../../scripts/frontend-configure.mjs'), web, site.worker, site.publicOrigin, site.apiOrigin, site.deploymentMode], { stdio: 'pipe' });
  return { web, release };
}

// The two keys of the Turnstile widget, or none. Cloudflare's published test keys would refuse everybody on this site.
function personCheckKeys({ TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY }) {
  const keys = { TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY }, given = Object.entries(keys).filter(([, value]) => value);
  if (!given.length) return null;
  for (const [name, value] of Object.entries(keys)) {
    if (!value) throw new Error(`Set ${name} too: the person check needs both keys`);
    if (!/^(?![1-3]x0{20})[\x21-\x7e]{20,512}$/u.test(value)) throw new Error(`${name} is not the key of a Turnstile widget`);
  }
  return keys;
}
// Without the keys no new browser could get a sign-in code, so sign-in has to be closed. The API is asked directly.
async function requireClosedSignIn(site, secret, request) {
  let enabled;
  try {
    const response = await request(`${site.apiOrigin}/api/v1/session`, { headers: { 'X-Justup-Ingress': secret, 'X-Justup-Client-IP': '127.0.0.1' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    enabled = (await response.json()).authentication?.loginEnabled;
  } catch { /* Refused below. */ }
  if (enabled !== false) throw new Error(`Set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY. Only a site with closed sign-in goes without them, and the API ${enabled === true ? 'says that sign-in is open' : 'did not say that it is closed'}`);
}

export async function deploySite(directory, buildId, { site = SITE, env = process.env, run = execute, resolver = publicResolver(), request = fetch } = {}) {
  const secret = env.JUSTUP_TRUSTED_INGRESS_SECRET, secrets = credentials(env);
  if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(secret ?? '')) throw new Error('Set JUSTUP_TRUSTED_INGRESS_SECRET to the value the API has');
  const keys = personCheckKeys(env), missing = await missingRecords(site, resolver);
  if (missing.length) throw new Error(`DNS is not ready:\n${missing.join('\n')}`);
  await checkHostname(site, secrets, resolver, request);
  if (!keys) await requireClosedSignIn(site, secret, request);
  return inPrivateDirectory(async home => {
    const { web, release: { sourceSha } } = await configuredWeb(directory, buildId, site, home);
    const secretsFile = join(home, 'secrets.json');
    await writeFile(secretsFile, JSON.stringify({ API_INGRESS_SECRET: secret, ...keys }), { flag: 'wx', mode: 0o600 });
    // Cloudflare keeps the secrets that the file does not name, so without keys those of an earlier deployment stay.
    // Code and secrets are one version: they go live together, and a rollback returns them.
    wranglerIn(home, secrets, env, run)('deploy', '--config', join(web, 'wrangler.json'), '--secrets-file', secretsFile, '--message', versionMessage(sourceSha));
    return { worker: site.worker, publicOrigin: site.publicOrigin, sourceSha, personCheck: keys ? 'uploaded' : 'unchanged' };
  });
}

const versionMessage = sourceSha => `Justup ${sourceSha}`;
const commitOf = version => /^Justup ([a-f0-9]{40})$/u.exec(version.annotations?.['workers/message'] ?? '')?.[1];

// The version of another commit that served before the active one. Going back to a version abandons those made after it,
// so a release that was rolled back is never the answer.
export function previousVersion(versions, deployments) {
  const byId = new Map(versions.map(version => [version.id, version])), served = [];
  for (const { versions: shares } of deployments.toSorted((a, b) => a.created_on.localeCompare(b.created_on))) {
    // Versions that shared the traffic, or are too old for the list, say nothing sure about what came before.
    const version = shares.length === 1 ? byId.get(shares[0].version_id) : undefined;
    if (!version) { served.length = 0; continue; }
    while (served.length && served.at(-1).metadata.created_on >= version.metadata.created_on) served.pop();
    served.push(version);
  }
  const commit = served.length ? commitOf(served.at(-1)) : undefined;
  const target = commit && served.findLast(version => commitOf(version) && commitOf(version) !== commit);
  if (!target) throw new Error('The last ten deployments show no earlier release. The Cloudflare dashboard lists older versions.');
  return target;
}

// The operator names the version, so that a command sent twice changes nothing the second time. Without a name it only says
// which one served before.
export async function rollbackSite(versionId, { site = SITE, env = process.env, run = execute } = {}) {
  checkSite(site);
  if (versionId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(versionId)) throw new Error('A version ID is a UUID');
  const secrets = credentials(env);
  return inPrivateDirectory(async home => {
    const wrangler = wranglerIn(home, secrets, env, run), named = ['--name', site.worker];
    const list = what => JSON.parse(wrangler(what, 'list', ...named, '--json')), deployments = list('deployments');
    if (!versionId) {
      const before = previousVersion(list('versions'), deployments);
      throw new Error(`Name the version to return to. Before the active one served ${commitOf(before)}: rollback ${before.id}`);
    }
    const active = deployments.toSorted((a, b) => a.created_on.localeCompare(b.created_on)).at(-1)?.versions ?? [], changed = active.length !== 1 || active[0].version_id !== versionId;
    if (changed) wrangler('rollback', versionId, ...named, '--yes', '--message', 'Return to an earlier release');
    return { worker: site.worker, version: versionId, changed };
  });
}

// Compares every served file with the release.
export async function smokeSite(directory, buildId, { site = SITE, request = fetch } = {}) {
  checkSite(site);
  return inPrivateDirectory(async home => smoke(site.publicOrigin, (await configuredWeb(directory, buildId, site, home)).web, request));
}

function execute(command, args, options) {
  // Wrangler's own output goes to the operator; standard output stays the command's result.
  const output = execFileSync(command, args, { ...options, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', process.stderr] });
  process.stderr.write(output);
  return output;
}
function publicResolver() {
  // A public resolver, so that a local cache cannot hide a missing record.
  const resolver = new Resolver(); resolver.setServers(['1.1.1.1', '8.8.8.8']);
  return resolver;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [command, ...args] = process.argv.slice(2);
  const print = value => console.log(JSON.stringify(value, null, 2));
  try {
    if (command === 'check' && !args.length) {
      const missing = await missingRecords(SITE, publicResolver());
      console.log(missing.length ? missing.join('\n') : 'All DNS records are present.');
      process.exitCode = missing.length ? 1 : 0;
    } else if (command === 'deploy' && args.length === 2) print(await deploySite(...args));
    else if (command === 'smoke' && args.length === 2) print(await smokeSite(...args));
    else if (command === 'health' && !args.length) {
      const health = describeHealth(await readHealth(checkSite(SITE).publicOrigin));
      print(health); process.exitCode = health.healthy ? 0 : 1;
    } else if (command === 'rollback' && args.length <= 1) print(await rollbackSite(args[0]));
    else throw new Error(USAGE);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
