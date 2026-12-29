import assert from 'node:assert/strict';
import test from 'node:test';
import { UnsentLead } from './unsentLead.ts';

const lead = { input: 'Fjord Energy', scope: 'Offshore wind' };

test('a lead returns to the account it was typed under and is not shown while nobody is signed in', () => {
  const unsent = new UnsentLead();
  unsent.write('alpha', lead);
  assert.equal(unsent.read(null), null);
  assert.deepEqual(unsent.read('alpha'), lead);
});

test('another account never sees the lead and ends it', () => {
  const unsent = new UnsentLead();
  unsent.write('alpha', lead);
  assert.equal(unsent.read('beta'), null);
  assert.equal(unsent.read('alpha'), null);
});

test('a lead typed signed out goes to the account that signs in, and then to no other', () => {
  const unsent = new UnsentLead();
  unsent.write(null, lead);
  assert.deepEqual(unsent.read(null), lead);
  assert.deepEqual(unsent.read('alpha'), lead);
  assert.equal(unsent.read(null), null);
  assert.equal(unsent.read('beta'), null);
});

test('an emptied form and a sign-out leave nothing behind', () => {
  const unsent = new UnsentLead();
  unsent.write('alpha', lead);
  unsent.write('alpha', { input: '', scope: '' });
  assert.equal(unsent.read('alpha'), null);
  unsent.write('alpha', lead);
  unsent.clear();
  assert.equal(unsent.read('alpha'), null);
});

test('text that a reload would lose is named only to the account it belongs to', () => {
  const unsent = new UnsentLead(), nothing = { texts: [], more: false }; assert.deepEqual(unsent.unsaved(null), nothing);
  unsent.write('a', { input: 'A small foundry', scope: '' });
  assert.deepEqual(unsent.unsaved('a'), { texts: ['A small foundry'], more: false });
  for (const other of [null, 'b']) assert.deepEqual(unsent.unsaved(other), { texts: [], more: true });
  unsent.write(null, { input: 'A small foundry', scope: 'Bern' }); assert.deepEqual(unsent.unsaved('b'), { texts: ['A small foundry', 'Bern'], more: false });
  unsent.write('a', { input: '', scope: '' }); assert.deepEqual(unsent.unsaved('a'), nothing);
});
