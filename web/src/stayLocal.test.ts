// Shows that this suite cannot reach another machine; fails when its runner was started without the block.
import test from 'node:test';
// @ts-expect-error The scripts have no declaration files.
import { provesTheBlock } from '../../scripts/stay-local-proof.mjs';

test('this suite cannot reach another machine', () => provesTheBlock('web/src/stayLocal.test.ts'));
