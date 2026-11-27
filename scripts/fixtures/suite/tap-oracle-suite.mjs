// Not a test of this repo: scripts/test-suite-audit.mjs runs it under
// `node --test --test-reporter=tap` to get a REAL TAP report, then checks the
// suite_audit TAP parser against node's own footer. One of each bucket node
// counts (pass, fail, skip, todo), a nested subtest failure, and a describe
// block (a `type: 'suite'` point, which node does not count as a test).
import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';

test('passes', () => {});
test('fails', () => assert.equal(1, 2, 'one is not two'));
test('skipped', { skip: 'not on this machine' }, () => {});
test('todo', { todo: 'not built yet' }, () => {
  throw new Error('unfinished');
});
test('parent', async (t) => {
  await t.test('child passes', () => {});
  await t.test('child fails', () => {
    throw new Error('child broke');
  });
  await t.test('child skipped', { skip: true }, () => {});
});
describe('group', () => {
  it('in a group, passes', () => {});
  it('in a group, fails', () => {
    throw new Error('grouped failure');
  });
});
