// Shows that this suite cannot reach another machine; fails when its runner was started without the block.
import test from 'node:test';
import { provesTheBlock } from '../scripts/stay-local-proof.mjs';

test('this suite cannot reach another machine', () => provesTheBlock('server/stay-local.test.mjs'));
