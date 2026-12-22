// Shows that this suite cannot reach another machine; fails when its runner was started without the block.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { provesTheBlock } from '../scripts/stay-local-proof.mjs';

test('this suite cannot reach another machine', () => provesTheBlock('deploy/stay-local.test.mjs'));

test('a run fails when a passing test tried to leave and swallowed the error', async () => {
  // Imported here, because the import itself would start the block and hide a runner without it from the test above.
  const { attemptsDuring } = await import('../scripts/stay-local.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'justup-swallowed-')), file = join(directory, 'quiet.test.mjs');
  const runner = fileURLToPath(new URL('../scripts/test-node.mjs', import.meta.url)), { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  const run = body => { writeFileSync(file, `import test from 'node:test'; test('quiet', async () => { ${body} });`); return spawnSync(process.execPath, [runner, file], { env, encoding: 'utf8' }); };
  try {
    await attemptsDuring(() => { assert.equal(run('').status, 0); });
    const found = await attemptsDuring(() => {
      const { status, stdout, stderr } = run("await fetch('http://192.0.2.1/').catch(() => {});");
      assert.match(stdout, /pass 1/u); assert.equal(status, 1);
      assert.match(stderr, /These tests tried to reach another machine:\n {2}192\.0\.2\.1 \(.*quiet\.test\.mjs\)/u);
    });
    assert.equal(found.length, 1);
    assert.match(spawnSync(process.execPath, [runner], { env, encoding: 'utf8' }).stderr, /^Usage/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
