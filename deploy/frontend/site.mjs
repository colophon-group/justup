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

export async function deploySite(directory, buildId, { site = SITE, env = process.env, run = execute, resolver = publicResolver(), request = fetch } = {}) {
  const secret = env.JUSTUP_TRUSTED_INGRESS_SECRET, secrets = credentials(env);
  if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(secret ?? '')) throw new Error('Set JUSTUP_TRUSTED_INGRESS_SECRET to the value the API has');
  const missing = await missingRecords(site, resolver);
  if (missing.length) throw new Error(`DNS is not ready:\n${missing.join('\n')}`);
  await checkHostname(site, secrets, resolver, request);
  return inPrivateDirectory(async home => {
    const { web, release: { sourceSha } } = await configuredWeb(directory, buildId, site, home);
    const secretsFile = join(home, 'secrets.json');
    await writeFile(secretsFile, JSON.stringify({ API_INGRESS_SECRET: secret }), { flag: 'wx', mode: 0o600 });
    // Code and secret are one version: both go live together, and a rollback returns both.
    wranglerIn(home, secrets, env, run)('deploy', '--config', join(web, 'wrangler.json'), '--secrets-file', secretsFile, '--message', versionMessage(sourceSha));
    return { worker: site.worker, publicOrigin: site.publicOrigin, sourceSha };
  });
}

const versionMessage = sourceSha => `Justup ${sourceSha}`;
const commitOf = version => /^Justup ([a-f0-9]{40})$/u.exec(version.annotations?.['workers/message'] ?? '')?.[1];

// The newest version from before the active one that holds another commit. Repeating a rollback goes further back.
export function previousVersion(versions, activeId) {
  const sorted = versions.toSorted((a, b) => a.metadata.created_on.localeCompare(b.metadata.created_on));
  const active = sorted.findIndex(version => version.id === activeId), commit = commitOf(sorted[active] ?? {});
  const target = commit && sorted.slice(0, active).findLast(version => commitOf(version) && commitOf(version) !== commit);
  if (!target) throw new Error('No earlier release among the last ten versions. Name one: rollback <version-id>');
  return target.id;
}

export async function rollbackSite(versionId, { site = SITE, env = process.env, run = execute } = {}) {
  checkSite(site);
  if (versionId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(versionId)) throw new Error('A version ID is a UUID');
  const secrets = credentials(env);
  return inPrivateDirectory(async home => {
    const wrangler = wranglerIn(home, secrets, env, run), named = ['--name', site.worker];
    let target = versionId;
    if (!target) {
      const { versions } = JSON.parse(wrangler('deployments', 'status', ...named, '--json'));
      if (versions.length !== 1) throw new Error('Two versions share the traffic. Name one: rollback <version-id>');
      target = previousVersion(JSON.parse(wrangler('versions', 'list', ...named, '--json')), versions[0].version_id);
    }
    wrangler('rollback', target, ...named, '--yes', '--message', 'Return to an earlier release');
    return { worker: site.worker, version: target };
  });
}

// Compares every served file with the release.
export async function smokeSite(directory, buildId, { site = SITE, request = fetch } = {}) {
  checkSite(site);
  return inPrivateDirectory(async home => smoke(site.publicOrigin, (await configuredWeb(directory, buildId, site, home)).web, request));
}

// One line per problem an operator has to act on. The API records each ingest run, so a failed run shows here at
// once, and one that was killed shows when the listings pass the coverage limit.
export async function siteHealth({ site = SITE, request = fetch, now = Date.now } = {}) {
  checkSite(site);
  const response = await request(`${site.publicOrigin}/api/v1/health`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  // An API that is up but not ready answers 503 with the same body.
  if (![200, 503].includes(response.status) || !/^application\/json\b/u.test(response.headers.get('Content-Type') ?? '')) throw new Error(`The health request was answered with ${response.status}`);
  const { ready, coverage, ingest } = await response.json();
  if (typeof ready !== 'boolean' || typeof coverage?.stale !== 'boolean' || !ingest) throw new Error('The health answer is not from the Justup API');
  const { lastRun, lastSuccess } = ingest, problems = [];
  const lastSweepAgeMinutes = lastSuccess ? Math.floor((now() - Date.parse(lastSuccess.finishedAt)) / 60_000) : null;
  if (!ready) problems.push('The API or the runner is not ready.');
  if (coverage.stale) problems.push(lastSuccess ? `Listings are paused: the last accepted sweep ended ${lastSweepAgeMinutes} minutes ago, or its source data is too old.` : 'Listings are paused: no sweep was accepted yet.');
  if (lastRun?.status === 'failed') problems.push(`The last ingest run failed: ${lastRun.error}`);
  return { healthy: !problems.length, lastSweepAgeMinutes, problems };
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
      const health = await siteHealth();
      print(health); process.exitCode = health.healthy ? 0 : 1;
    } else if (command === 'rollback' && args.length <= 1) print(await rollbackSite(args[0]));
    else throw new Error(USAGE);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
