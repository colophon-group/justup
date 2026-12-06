// Test backend suite availability without pretending an absent backend has passed its contracts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deploymentTests } from '../../scripts/test-deployment.mjs';
import { serverTests } from '../../scripts/test-server.mjs';
import { webTests } from '../../scripts/test-web.mjs';

test('server absence is explicit, while a present server without tests fails closed and nested tests are discovered', () => {
  const root = mkdtempSync(join(tmpdir(), 'justup-suite-'));
  try {
    assert.equal(serverTests(root), null);
    mkdirSync(join(root, 'server'));
    writeFileSync(join(root, 'server/auth.mjs'), '// fixture');
    assert.throws(() => serverTests(root), /without registered/);
    mkdirSync(join(root, 'server/nested'));
    writeFileSync(join(root, 'server/auth.test.mjs'), '// fixture');
    writeFileSync(join(root, 'server/nested/api.test.mjs'), '// fixture');
    assert.deepEqual(serverTests(root), [join(root, 'server/auth.test.mjs'), join(root, 'server/nested/api.test.mjs')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('deployment contracts are discovered in every deploy directory and a missing directory fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'justup-deploy-suite-'));
  try {
    assert.throws(() => deploymentTests(root), /directory is missing/);
    mkdirSync(join(root, 'deploy/frontend'), { recursive: true });
    mkdirSync(join(root, 'deploy/ingest'), { recursive: true });
    writeFileSync(join(root, 'deploy/frontend/edge.test.mjs'), '// fixture');
    writeFileSync(join(root, 'deploy/ingest/units.test.mjs'), '// fixture');
    writeFileSync(join(root, 'deploy/ingest/README.md'), '# fixture');
    assert.deepEqual(deploymentTests(root), [join(root, 'deploy/frontend/edge.test.mjs'), join(root, 'deploy/ingest/units.test.mjs')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('the typed web application cannot skip unit contracts and nested pure TypeScript tests are discovered', () => {
  const root = mkdtempSync(join(tmpdir(), 'justup-web-suite-'));
  try {
    mkdirSync(join(root, 'web/src/api'), { recursive: true });
    writeFileSync(join(root, 'web/src/api/client.ts'), '// fixture');
    assert.throws(() => webTests(root), /no registered/);
    writeFileSync(join(root, 'web/src/api/client.test.ts'), '// fixture');
    mkdirSync(join(root, 'web/src/features/search'), { recursive: true });
    writeFileSync(join(root, 'web/src/features/search/state.test.ts'), '// fixture');
    assert.deepEqual(webTests(root), [join(root, 'web/src/api/client.test.ts'), join(root, 'web/src/features/search/state.test.ts')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
