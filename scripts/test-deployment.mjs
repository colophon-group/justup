// Run deployment contracts; read when adding hosting or host unit contracts.
import { pathToFileURL } from 'node:url';
import { runNodeTests } from './test-node.mjs';
import { discoverNodeTests } from './test-server.mjs';

export function deploymentTests(root) {
  const tests = discoverNodeTests(root, 'deploy');
  if (!tests) throw new Error('Deployment contract directory is missing');
  return tests.sort();
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const files = deploymentTests(process.cwd());
  console.log(`Deployment contract files:\n${files.join('\n')}`);
  runNodeTests(files);
}
