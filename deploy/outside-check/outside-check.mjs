// Operator commands for the outside check: deploy it from this checkout of main, or remove it. They change one Worker and nothing else.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkSource } from '../release/build.mjs';
import { SITE, checkSite, credentials, execute, inPrivateDirectory, wranglerIn } from '../frontend/site.mjs';

const path = name => fileURLToPath(new URL(name, import.meta.url));
export const CONFIG = JSON.parse(await readFile(new URL('./wrangler.json', import.meta.url), 'utf8'));
// Cloudflare Email Sending is set up for this subdomain only, beside the one that account mail comes from.
export const senderFor = ({ zone }) => `outside-check@alerts.${zone}`;

export async function deployCheck({ site = SITE, env = process.env, run = execute } = {}) {
  const { publicOrigin, zone } = checkSite(site), sender = senderFor({ zone }), secrets = credentials(env);
  const { JUSTUP_ALERT_EMAIL: ALERT_EMAIL } = env;
  if (!ALERT_EMAIL) throw new Error('Set JUSTUP_ALERT_EMAIL in the environment');
  if (!/^[^\s@,;<>]{1,64}@[^\s@,;<>]+\.[^\s@,;<>]+$/u.test(ALERT_EMAIL)) throw new Error('JUSTUP_ALERT_EMAIL does not have the form of one mail address');
  const git = (...args) => run('git', args, { cwd: path('../../') }).trim();
  const sourceSha = git('rev-parse', 'HEAD');
  // The code can mail the operator, so it has to be a commit of main, unchanged.
  checkSource(git, sourceSha, false);
  return inPrivateDirectory(async home => {
    const config = join(home, 'wrangler.json'), secretsFile = join(home, 'secrets.json');
    await writeFile(config, JSON.stringify({
      ...CONFIG,
      main: path('./worker.mjs'),
      send_email: CONFIG.send_email.map(binding => ({ ...binding, allowed_sender_addresses: [sender] })),
      vars: { PUBLIC_ORIGIN: publicOrigin, ALERT_SENDER: sender },
    }));
    await writeFile(secretsFile, JSON.stringify({ ALERT_EMAIL }), { flag: 'wx', mode: 0o600 });
    // Code, schedule, memory and the address arrive together.
    wranglerIn(home, secrets, env, run)('deploy', '--config', config, '--secrets-file', secretsFile, '--message', `Justup ${sourceSha}`);
    return { worker: CONFIG.name, watches: publicOrigin, sourceSha };
  });
}

export async function removeCheck({ env = process.env, run = execute } = {}) {
  const secrets = credentials(env);
  return inPrivateDirectory(async home => {
    // Without --force Wrangler asks, and takes no answer for a no.
    wranglerIn(home, secrets, env, run)('delete', '--name', CONFIG.name, '--force');
    return { worker: CONFIG.name, removed: true };
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const command = process.argv.length === 3 && { deploy: deployCheck, remove: removeCheck }[process.argv[2]];
  try {
    if (!command) throw new Error('Usage: node deploy/outside-check/outside-check.mjs deploy | remove');
    console.log(JSON.stringify(await command(), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
