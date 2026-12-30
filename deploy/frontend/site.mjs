// Operator commands for the site's Cloudflare Worker: check DNS, deploy a release's web build, compare it, roll back.
// Run by hand. It changes one Worker and its hostname, and never a tunnel or another DNS record.
import { execFileSync } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { siteReader, smoke } from '../../scripts/frontend-smoke.mjs';
import { POLICY_PROOF } from '../release/build.mjs';
import { verifyRelease } from '../release/release.mjs';
import { httpsOrigin } from './worker.mjs';
import { describeHealth, readHealth } from './health.mjs';
import { differingNotices, sameNotices, servedNotices, signIn } from './notices.mjs';

const USAGE = 'Usage: node deploy/frontend/site.mjs check | deploy <extracted-release> <build-id> [--host-closed] | smoke <extracted-release> <build-id> <open or closed> | notices <extracted-release> <build-id> | health | rollback [version-id]';
const path = name => fileURLToPath(new URL(name, import.meta.url));
export const SITE = JSON.parse(await readFile(new URL('./site.json', import.meta.url), 'utf8'));

// The DNS records sign-in mail needs, from the address it is sent from. Resend uses these two names below the sender's domain.
export function mailRecords({ zone, mailSender }) {
  const domain = /^[a-z0-9.-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/u.exec(mailSender)?.[1];
  if (!domain) throw new Error('mailSender is not a mail address');
  return { domain, bounceDomain: `send.${domain}`, dkim: `resend._domainkey.${domain}`, dmarc: `_dmarc.${zone}` };
}

// The address of the site, then the earlier ones that lead to it.
const origins = ({ publicOrigin, formerOrigins = [] }) => [publicOrigin, ...formerOrigins];

// The Cloudflare account also serves other products. Only names in the site's own zone and its Worker are ours.
export function checkSite(site) {
  if (!/^justup-[a-z0-9-]{2,50}$/u.test(site.worker)) throw new Error(`Not a Justup Worker: ${site.worker}`);
  const names = [...origins(site), site.apiOrigin].map(origin => new URL(origin).hostname).concat(mailRecords(site).domain);
  for (const name of names) if (name !== site.zone && !name.endsWith(`.${site.zone}`)) throw new Error(`Not a name in ${site.zone}: ${name}`);
  const all = [...origins(site), site.apiOrigin].map(httpsOrigin);
  if (new Set(all).size !== all.length) throw new Error('publicOrigin, formerOrigins and apiOrigin are different addresses');
  if (![undefined, true, false].includes(site.indexing)) throw new Error('indexing is true or false; without it search engines stay out');
  return site;
}

// The host and the site each have the address, and only together do they work: with two addresses pages load, but every
// change is refused. Null when the API does not answer through the site. While the site moves, it may still answer at an earlier one.
export async function addressProblem(site, request = fetch) {
  for (const origin of origins(checkSite(site))) {
    let answer;
    try { answer = await (await siteReader(origin, request)('/api/v1/version')).json(); } catch { continue; }
    if (typeof answer.origin !== 'string') continue;
    return answer.origin === site.publicOrigin ? undefined
      : `The host has the address ${answer.origin} (JUSTUP_ORIGIN), and site.json has ${site.publicOrigin} (publicOrigin). Deploy the host with a configuration for this site.json first.`;
  }
  return null;
}

const NOT_COMPARED = 'The addresses of the host and the site were not compared: the API does not answer through the site, or does not name its address.';

const absent = error => { if (['ENOTFOUND', 'ENODATA'].includes(error.code)) return []; throw error; };

const hasAddress = async (name, resolver) => (await Promise.all([resolver.resolve4(name).catch(absent), resolver.resolve6(name).catch(absent)])).flat().length > 0;

// Returns one line per missing or wrong record, each naming the record.
export async function missingRecords(site, resolver) {
  const { domain, bounceDomain, dkim, dmarc } = mailRecords(checkSite(site)), missing = [];
  const text = async name => (await resolver.resolveTxt(name).catch(absent)).map(parts => parts.join(''));
  const origin = new URL(site.apiOrigin).hostname;
  if (!await hasAddress(origin, resolver)) {
    missing.push(`${origin}: no address. Add it as the public hostname of the tunnel ${site.worker} in the Cloudflare dashboard, for http://127.0.87.1:8787.`);
  }
  if (!(await text(bounceDomain)).some(value => /^v=spf1 .*include:amazonses\.com/u.test(value))) missing.push(`${bounceDomain}: no SPF record (TXT) for mail from ${domain}.`);
  if (!(await resolver.resolveMx(bounceDomain).catch(absent)).length) missing.push(`${bounceDomain}: no MX record for bounced mail.`);
  if (!(await text(dkim)).some(value => /(?:^|;)\s*p=[A-Za-z0-9+/]{100,}/u.test(value))) missing.push(`${dkim}: no DKIM key (TXT).`);
  if (!(await text(dmarc)).some(value => /^v=DMARC1;.*\bp=(?:quarantine|reject)\b/u.test(value))) missing.push(`${dmarc}: no DMARC record (TXT). Add: v=DMARC1; p=quarantine; adkim=s; aspf=r`);
  return missing;
}

export function credentials(env) {
  const names = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'];
  for (const name of names) if (!env[name]) throw new Error(`Set ${name}`);
  return Object.fromEntries(names.map(name => [name, env[name]]));
}

// Wrangler takes over an existing DNS record or another Worker's hostname without asking, so that is refused here. So is a
// hostname this Worker has and site.json does not name: it would lose its page without a redirect.
// Returns the addresses of the site that this Worker already has.
async function servedOrigins(site, { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID }, resolver, request) {
  const domains = async query => {
    const response = await request(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(CLOUDFLARE_ACCOUNT_ID)}/workers/domains?${query}`,
      { headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Cloudflare answered ${response.status} when asked who serves ${query.split('=')[1]}`);
    return (await response.json()).result;
  };
  const named = new Map(origins(site).map(origin => [new URL(origin).hostname, origin]));
  const own = (await domains(`service=${site.worker}`)).filter(({ service }) => service === site.worker).map(({ hostname }) => hostname);
  const forgotten = own.filter(hostname => !named.has(hostname));
  if (forgotten.length) throw new Error(`The Worker ${site.worker} also has ${forgotten.join(' and ')}, which site.json does not name. Put it into formerOrigins, so that it leads to ${site.publicOrigin}. A name that is to be given up is removed from the Worker in the Cloudflare dashboard first.`);
  for (const hostname of named.keys()) if (!own.includes(hostname)) {
    const owner = (await domains(`hostname=${hostname}`)).find(domain => domain.hostname === hostname);
    if (owner) throw new Error(`${hostname} belongs to the Worker ${owner.service}`);
    if (await hasAddress(hostname, resolver)) throw new Error(`${hostname} already has a DNS record that is not this Worker's. Remove it first.`);
  }
  return [...named].filter(([hostname]) => own.includes(hostname)).map(([, origin]) => origin);
}

export async function inPrivateDirectory(use) {
  const directory = await mkdtemp(join(tmpdir(), 'justup-site-'));
  try { return await use(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

// Wrangler sees the two credentials it needs and an empty home, so no stored login or configuration can stand in for them.
export function wranglerIn(home, secrets, env, run) {
  const base = { PATH: env.PATH, HOME: home, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: path('./wrangler'), env: base });
  return (...args) => run(process.execPath, [path('./wrangler/node_modules/wrangler/bin/wrangler.js'), ...args], { cwd: home, env: { ...base, ...secrets } });
}

// A version takes a moment to reach the place that answers here.
async function servesCommit(read, commit, { seconds = 60, pauseMs = 2000 } = {}) {
  for (const deadline = Date.now() + seconds * 1000; ;) {
    try { if ((await (await read('/__release/version')).json()).sourceSha === commit) return true; } catch { /* Not yet. */ }
    if (Date.now() + pauseMs >= deadline) return false;
    await new Promise(done => setTimeout(done, pauseMs));
  }
}

async function namedRelease(directory, buildId) {
  const root = resolve(directory), release = await verifyRelease(root);
  if (release.buildId !== buildId) throw new Error(`The release has the build ID ${release.buildId}`);
  return { root, release };
}
// A configured copy of the release's web build. The release itself stays as it was verified.
async function configuredWeb(directory, buildId, site, home) {
  const { root, release } = await namedRelease(directory, buildId), web = join(home, 'web');
  await cp(join(root, 'web'), web, { recursive: true });
  execFileSync(process.execPath, [path('../../scripts/frontend-configure.mjs'), web, site.worker, site.publicOrigin, site.apiOrigin, site.deploymentMode, ...(site.indexing ? ['--indexed'] : []), ...(site.formerOrigins ?? []).flatMap(origin => ['--former', origin])], { stdio: 'pipe' });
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

export async function deploySite(directory, buildId, { site = SITE, env = process.env, run = execute, resolver = publicResolver(), request = fetch, hostClosed = false } = {}) {
  const secret = env.JUSTUP_TRUSTED_INGRESS_SECRET, secrets = credentials(env);
  if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(secret ?? '')) throw new Error('Set JUSTUP_TRUSTED_INGRESS_SECRET to the value the API has');
  const keys = personCheckKeys(env), missing = await missingRecords(site, resolver);
  if (missing.length) throw new Error(`DNS is not ready:\n${missing.join('\n')}`);
  const serves = await servedOrigins(site, secrets, resolver, request);
  const problem = serves.length ? await addressProblem(site, request) : null;
  if (problem) throw new Error(problem);
  if (!keys) await requireClosedSignIn(site, secret, request);
  return inPrivateDirectory(async home => {
    const { web, release: { sourceSha } } = await configuredWeb(directory, buildId, site, home);
    if (serves.length) await refuseUnderOpenSignIn(directory, await servingOrigin(serves, request), request, hostClosed);
    const secretsFile = join(home, 'secrets.json');
    await writeFile(secretsFile, JSON.stringify({ API_INGRESS_SECRET: secret, ...keys }), { flag: 'wx', mode: 0o600 });
    // Cloudflare keeps the secrets that the file does not name, so without keys those of an earlier deployment stay.
    // Code and secrets are one version: they go live together, and a rollback returns them.
    wranglerIn(home, secrets, env, run)('deploy', '--config', join(web, 'wrangler.json'), '--secrets-file', secretsFile, '--message', versionMessage(sourceSha, site.publicOrigin));
    return { worker: site.worker, publicOrigin: site.publicOrigin, sourceSha, host: problem === null ? NOT_COMPARED : 'The host has the same address.', personCheck: keys ? 'uploaded' : 'unchanged' };
  });
}

// Before a move the site still answers at another of its hostnames than the one it is about to get.
async function servingOrigin([first, ...others], request) {
  for (const origin of [first, ...others]) {
    try { await siteReader(origin, request)('/__release/version'); return origin; } catch { /* Redirected, or not answering. */ }
  }
  return first;
}

// A version keeps the address it was deployed for, and its hostnames stay with the Worker. So its message names both.
const versionMessage = (sourceSha, publicOrigin) => `Justup ${sourceSha} at ${publicOrigin}`;
function described(version) {
  const [, commit, origin] = /^Justup ([a-f0-9]{40}) at (https:\/\/[a-z0-9.-]+)$/u.exec(version?.annotations?.['workers/message'] ?? '') ?? [];
  return { commit, origin };
}

// The version of another commit that served before the active one, at the same address. Going back to a version abandons those
// made after it, so a release that was rolled back is never the answer.
export function previousVersion(versions, deployments, publicOrigin) {
  const byId = new Map(versions.map(version => [version.id, version])), served = [];
  for (const { versions: shares } of deployments.toSorted((a, b) => a.created_on.localeCompare(b.created_on))) {
    // Versions that shared the traffic, or are too old for the list, say nothing sure about what came before.
    const version = shares.length === 1 ? byId.get(shares[0].version_id) : undefined;
    if (!version) { served.length = 0; continue; }
    while (served.length && served.at(-1).metadata.created_on >= version.metadata.created_on) served.pop();
    served.push(version);
  }
  const active = described(served.at(-1));
  const target = active.commit && active.origin === publicOrigin && served.findLast(version => described(version).origin === publicOrigin && described(version).commit !== active.commit);
  if (!target) throw new Error(`The last ten deployments show no earlier release at ${publicOrigin}. The Cloudflare dashboard lists older versions. To run older code after a move, revert it in a new release.`);
  return target;
}

// A rollback returns to the address of that version, while the host keeps its own.
function refuseAnotherAddress(site, versionId, target, active) {
  const way = 'Nothing was changed. To run its code at the present address, revert to it in a new commit, and deploy that release on the host and then here.';
  if (target.id !== versionId || !described(target).origin) throw new Error(`The version ${versionId} does not say which address it was deployed for. ${way}`);
  for (const [name, origin] of [['site.json', site.publicOrigin], ['the active version', described(active).origin]]) {
    if (origin && origin !== described(target).origin) throw new Error(`The version ${versionId} is for ${described(target).origin}, and ${name} for ${origin}. ${way}`);
  }
}

// The operator names the version, so that a command sent twice changes nothing the second time. Without a name it only says
// which one served before.
export async function rollbackSite(versionId, { site = SITE, env = process.env, run = execute, request = fetch, limits } = {}) {
  checkSite(site);
  if (versionId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(versionId)) throw new Error('A version ID is a UUID');
  const secrets = credentials(env);
  return inPrivateDirectory(async home => {
    const wrangler = wranglerIn(home, secrets, env, run), named = ['--name', site.worker];
    const list = what => JSON.parse(wrangler(what, 'list', ...named, '--json')), deployments = list('deployments');
    if (!versionId) {
      const before = previousVersion(list('versions'), deployments, site.publicOrigin);
      throw new Error(`Name the version to return to. Before the active one served ${described(before).commit}: rollback ${before.id}`);
    }
    const active = deployments.toSorted((a, b) => a.created_on.localeCompare(b.created_on)).at(-1)?.versions ?? [], changed = active.length !== 1 || active[0].version_id !== versionId;
    if (changed) {
      const view = id => JSON.parse(wrangler('versions', 'view', id, ...named, '--json')), target = view(versionId);
      refuseAnotherAddress(site, versionId, target, active.length === 1 ? view(active[0].version_id) : undefined);
      const reader = () => siteReader(site.publicOrigin, request), before = await servedNotices(reader());
      wrangler('rollback', versionId, ...named, '--yes', '--message', 'Return to an earlier release');
      const same = await servesCommit(reader(), described(target).commit, limits) && sameNotices(before, await servedNotices(reader()));
      // The rollback itself is never held up: it may be the way out of a broken site.
      if (!same && await signIn(reader()) !== 'closed') throw new Error(`The site is back at ${versionId}, but its notices changed or could not be compared, and it does not say that sign-in is closed. Roll the host back now, and see that its status says "open": false.`);
    }
    return { worker: site.worker, version: versionId, changed };
  });
}

// Compares every served file with the release.
const proofOf = async root => JSON.parse(await readFile(join(root, POLICY_PROOF), 'utf8'));

// The host closes sign-in by itself when it gets a release with other notices, so the host comes first. hostClosed is the
// operator's word for it when the site cannot reach the API; it does not count against an API that says it is open.
async function refuseUnderOpenSignIn(directory, origin, request, hostClosed) {
  const problems = await differingNotices(await proofOf(resolve(directory)), siteReader(origin, request));
  const state = problems.length ? await signIn(siteReader(origin, request)) : 'closed';
  if (state === 'open') throw new Error('Sign-in is open under other notices than those of this release. Deploy the release on the host first; it closes sign-in.');
  if (state === 'unknown' && !hostClosed) throw new Error('This release has other notices than the site serves, and the site does not say that sign-in is closed. Deploy the release on the host first. When its status says "open": false, repeat this command with --host-closed.');
}

// The check before a host opens: does the site serve exactly the notices of this release, in every language? It only reads.
export async function checkNotices(directory, buildId, { site = SITE, request = fetch, limits } = {}) {
  const { publicOrigin } = checkSite(site), { root, release } = await namedRelease(directory, buildId);
  const problems = await differingNotices(await proofOf(root), siteReader(publicOrigin, request, limits));
  if (problems.length) throw new Error(`Do not open: ${publicOrigin} does not serve the notices of this release.\n${problems.join('\n')}`);
  return { publicOrigin, sourceSha: release.sourceSha, next: `open ${buildId}` };
}

export async function smokeSite(directory, buildId, state, { site = SITE, request = fetch } = {}) {
  checkSite(site);
  return inPrivateDirectory(async home => smoke(site.publicOrigin, (await configuredWeb(directory, buildId, site, home)).web, request, state));
}

export function execute(command, args, options) {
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
      const missing = await missingRecords(SITE, publicResolver()), address = await addressProblem(SITE);
      console.log(missing.length ? missing.join('\n') : 'All DNS records are present.');
      console.log(address === null ? NOT_COMPARED : address ?? `The host and the site have the address ${SITE.publicOrigin}.`);
      process.exitCode = missing.length || address ? 1 : 0;
    } else if (command === 'deploy' && (args.length === 2 || args.length === 3 && args[2] === '--host-closed')) print(await deploySite(args[0], args[1], { hostClosed: args.length === 3 }));
    else if (command === 'smoke' && args.length === 3 && ['open', 'closed'].includes(args[2])) print(await smokeSite(...args));
    else if (command === 'notices' && args.length === 2) print(await checkNotices(...args));
    else if (command === 'health' && !args.length) {
      const health = describeHealth(await readHealth(checkSite(SITE).publicOrigin));
      print(health); process.exitCode = health.healthy ? 0 : 1;
    } else if (command === 'rollback' && args.length <= 1) print(await rollbackSite(args[0]));
    else throw new Error(USAGE);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
