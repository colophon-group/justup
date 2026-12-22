// Run deployment contracts; read when adding hosting or host unit contracts.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { discoverNodeTests } from './test-server.mjs';

export const deploymentTests = root => discoverNodeTests(root, 'deploy');
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const files = deploymentTests(process.cwd());
  console.log(`Deployment contract files:\n${files.join('\n')}`);
  const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
