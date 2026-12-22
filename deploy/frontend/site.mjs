// Operator commands for the site's Cloudflare Worker: check DNS, deploy a release's web build, roll back.
// Run by hand. It changes one Worker and its hostname, and never a tunnel or another DNS record.
import { execFileSync } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyArtifact } from '../../scripts/frontend-prepare.mjs';

const ZONE = 'justup.work';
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

// Wrangler sees the two credentials it needs and an empty home, so no stored login can stand in for them.
export async function withWrangler(env, run, use) {
  const secrets = credentials(env), home = await mkdtemp(join(tmpdir(), 'justup-wrangler-'));
  const base = { PATH: env.PATH, HOME: home, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
  try {
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: path('./wrangler'), env: base });
    return await use((args, options = {}) => run(process.execPath, [path('./wrangler/node_modules/wrangler/bin/wrangler.js'), ...args], { env: { ...base, ...secrets }, ...options }));
  } finally { await rm(home, { recursive: true, force: true }); }
}

export async function deploySite(directory, { site = SITE, env = process.env, run = execute, resolver = publicResolver() } = {}) {
  const web = resolve(directory), secret = env.JUSTUP_TRUSTED_INGRESS_SECRET;
  if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(secret ?? '')) throw new Error('Set JUSTUP_TRUSTED_INGRESS_SECRET to the value the API has');
  const missing = await missingRecords(site, resolver);
  if (missing.length) throw new Error(`DNS is not ready:\n${missing.join('\n')}`);
  const release = await verifyArtifact(web);
  return withWrangler(env, run, async wrangler => {
    // The configuration is written only once per file, so a repeated deployment removes the earlier one.
    await rm(join(web, 'wrangler.json'), { force: true });
    execFileSync(process.execPath, [path('../../scripts/frontend-configure.mjs'), web, site.worker, site.publicOrigin, site.apiOrigin, site.deploymentMode], { stdio: 'pipe' });
    const config = ['--config', join(web, 'wrangler.json')];
    wrangler(['deploy', ...config]);
    // Kept by Cloudflare across deployments, and set each time so that it follows a rotation. The API stays closed until it is there.
    wrangler(['secret', 'put', 'API_INGRESS_SECRET', ...config], { input: secret });
    return { worker: site.worker, publicOrigin: site.publicOrigin, sourceSha: release.sourceSha };
  });
}

export async function rollbackSite({ site = SITE, env = process.env, run = execute } = {}) {
  checkSite(site);
  return withWrangler(env, run, wrangler => {
    wrangler(['rollback', '--name', site.worker, '--yes', '--message', 'Return to the previous version']);
    return { worker: site.worker, rolledBack: true };
  });
}

function execute(command, args, options) {
  // Wrangler's own output goes to the operator; standard output stays the command's result.
  execFileSync(command, args, { ...options, stdio: [options.input === undefined ? 'ignore' : 'pipe', process.stderr, process.stderr] });
}
function publicResolver() {
  // A public resolver, so that a local cache cannot hide a missing record.
  const resolver = new Resolver(); resolver.setServers(['1.1.1.1', '8.8.8.8']);
  return resolver;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [command, directory, ...rest] = process.argv.slice(2);
  try {
    if (command === 'check' && !directory) {
      const missing = await missingRecords(SITE, publicResolver());
      console.log(missing.length ? missing.join('\n') : 'All DNS records are present.');
      process.exitCode = missing.length ? 1 : 0;
    } else if (command === 'deploy' && directory && !rest.length) console.log(JSON.stringify(await deploySite(directory), null, 2));
    else if (command === 'rollback' && !directory) console.log(JSON.stringify(await rollbackSite(), null, 2));
    else throw new Error('Usage: node deploy/frontend/site.mjs check | deploy <web-directory> | rollback');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
