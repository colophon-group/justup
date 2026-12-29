// Generate runtime-only Cloudflare config after hostname/resource approval; never embeds values in assets.
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { digest, verifyArtifact } from './frontend-prepare.mjs';
import { headersFile, httpsOrigin, workerFirst } from '../deploy/frontend/worker.mjs';

const { positionals, values: { indexed: indexing, former } } = parseArgs({ allowPositionals: true, options: { indexed: { type: 'boolean', default: false }, former: { type: 'string', multiple: true, default: [] } } });
const [artifact, workerName, publicUrl, apiUrl, deploymentMode = 'preview'] = positionals;
if (positionals.length > 5 || !['preview', 'production'].includes(deploymentMode) || !artifact || !/^[a-z][a-z0-9-]{2,62}$/.test(workerName || '') || !publicUrl || !apiUrl) throw new Error('Usage: node scripts/frontend-configure.mjs <artifact-directory> <worker-name> <approved-public-origin> <approved-api-origin|disabled> [preview|production] [--indexed] [--former <earlier-origin>]...');
const publicOrigin = httpsOrigin(publicUrl);
const apiDisabled = apiUrl === 'disabled';
if (apiDisabled && deploymentMode !== 'preview') throw new Error('Disabled API is permitted only for a test preview');
const apiOrigin = apiDisabled ? null : httpsOrigin(apiUrl);
if (publicOrigin === apiOrigin) throw new Error('API origin must be a separate HTTPS upstream');
const publicHost = new URL(publicOrigin).hostname, formerOrigins = former.map(httpsOrigin);
const workersDev = publicHost.endsWith('.workers.dev');
if (workersDev && (deploymentMode !== 'preview' || publicHost.split('.').length !== 4 || publicHost.split('.')[0] !== workerName)) throw new Error('workers.dev requires a matching preview Worker name');
if (indexing && (apiDisabled || workersDev)) throw new Error('A test deployment is never indexed');
if (formerOrigins.length && workersDev || new Set([publicOrigin, apiOrigin, ...formerOrigins]).size !== formerOrigins.length + 2) throw new Error('An earlier origin is another hostname than the public one and the API');
const formerHosts = formerOrigins.map(origin => new URL(origin).hostname);
const release = await verifyArtifact(artifact);
const identity = Object.fromEntries(['sourceSha', 'treeSha', 'assetsSha256', 'workerSha256', 'artifactSha256'].map(key => [key, release[key]]));
const runtime = { publicOrigin, apiOrigin, apiPrefix: '/api/v1', deploymentMode, indexing, formerHosts };
const config = {
  name: workerName, main: './worker.mjs', compatibility_date: '2026-10-30',
  workers_dev: workersDev, preview_urls: false, no_bundle: true, find_additional_modules: false,
  assets: { directory: './assets', binding: 'ASSETS', run_worker_first: workerFirst(release.assets.map(({ path }) => path)), html_handling: 'none', not_found_handling: 'none' },
  ...(workersDev ? {} : { routes: [publicHost, ...formerHosts].map(pattern => ({ pattern, custom_domain: true })) }),
  vars: { DEPLOYMENT_MODE: deploymentMode, PUBLIC_ORIGIN: publicOrigin, ...(indexing ? { INDEXING: 'allowed' } : {}), ...(formerHosts.length ? { FORMER_HOSTS: formerHosts.join(' ') } : {}), ...(apiDisabled ? { API_DISABLED: 'true' } : { API_ORIGIN: apiOrigin }), RELEASE_JSON: JSON.stringify(identity), RUNTIME_CONFIG_SHA256: digest(JSON.stringify(runtime)) },
  observability: { enabled: false },
};
await writeFile(resolve(artifact, 'assets/_headers'), headersFile(), { flag: 'wx' });
await writeFile(resolve(artifact, 'wrangler.json'), `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
console.log(`Prepared ${resolve(artifact, 'wrangler.json')}; no service has been provisioned or deployed.`);
