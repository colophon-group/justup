// Operator commands for the outside check: deploy it from this checkout of main, or remove it. They change one Worker and nothing else.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validAccount } from '../../server/alert-mail.mjs';
import { checkSource } from '../release/build.mjs';
import { SITE, checkSite, credentials, execute, inPrivateDirectory, wranglerIn } from '../frontend/site.mjs';

const path = name => fileURLToPath(new URL(name, import.meta.url));
export const CONFIG = JSON.parse(await readFile(new URL('./wrangler.json', import.meta.url), 'utf8'));

export async function deployCheck({ site = SITE, env = process.env, run = execute } = {}) {
  const { publicOrigin } = checkSite(site), secrets = credentials(env);
  const { JUSTUP_ALERT_RESEND_API_KEY: RESEND_API_KEY, JUSTUP_ALERT_EMAIL: ALERT_EMAIL } = env;
  if (!RESEND_API_KEY || !ALERT_EMAIL) throw new Error('Set JUSTUP_ALERT_RESEND_API_KEY and JUSTUP_ALERT_EMAIL in the environment');
  if (!validAccount({ apiKey: RESEND_API_KEY, email: ALERT_EMAIL })) throw new Error('JUSTUP_ALERT_RESEND_API_KEY or JUSTUP_ALERT_EMAIL does not have the form of a key and one mail address');
  const git = (...args) => run('git', args, { cwd: path('../../') }).trim();
  const sourceSha = git('rev-parse', 'HEAD');
  // The code gets the mail key, so it has to be a commit of main, unchanged.
  checkSource(git, sourceSha, false);
  return inPrivateDirectory(async home => {
    const config = join(home, 'wrangler.json'), secretsFile = join(home, 'secrets.json');
    await writeFile(config, JSON.stringify({ ...CONFIG, main: path('./worker.mjs'), vars: { PUBLIC_ORIGIN: publicOrigin } }));
    await writeFile(secretsFile, JSON.stringify({ RESEND_API_KEY, ALERT_EMAIL }), { flag: 'wx', mode: 0o600 });
    // Code, schedule, memory and secrets arrive together.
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
