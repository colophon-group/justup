// Runs Node test files where nothing outside this machine can be reached. Every suite of Node tests starts here.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { attempts, describe } from './stay-local.mjs';

// Ends the process with the result of the tests; an attempt to leave the machine fails them. Children get the block from this
// process (stay-local.mjs).
export function runNodeTests(args) {
  const { status } = spawnSync(process.execPath, ['--test', ...args], { stdio: 'inherit' }), found = attempts();
  if (found.length) console.error(`These tests tried to reach another machine:\n${describe(found)}\nUse a local server or pass a function in.`);
  process.exit(found.length ? 1 : status ?? 1);
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  if (!args.some(arg => !arg.startsWith('-'))) { console.error('Usage: npm run test:node -- [--test-option ...] <file> ...'); process.exit(1); }
  runNodeTests(args);
}
