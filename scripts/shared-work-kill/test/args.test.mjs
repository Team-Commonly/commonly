import test from 'node:test';
import assert from 'node:assert/strict';
import { checkArgs } from '../lib/args.mjs';

const good = { mode: 'gaps', shard: '1/4', kills: '300', repeats: '3', only: 'claim', wait: '150' };
test('settings that would test nothing are refused', () => {
  assert.deepEqual(checkArgs(good, ['claim a task']), { kills: 300, repeats: 3, wait: 150 });
  for (const bad of ['0', '-1', '', 'many', '1.5', 'Infinity']) {
    assert.throws(() => checkArgs({ ...good, kills: bad }, ['claim a task']), /--kills/);
    assert.throws(() => checkArgs({ ...good, repeats: bad }, ['claim a task']), /--repeats/);
    assert.throws(() => checkArgs({ ...good, wait: bad }, ['claim a task']), /--wait/);
  }
  for (const bad of ['0/4', '5/4', '1/0', '1', '', '1/4/2', '-1/4', '1.5/4', 'a/b']) {
    assert.throws(() => checkArgs({ ...good, shard: bad }, ['claim a task']), /--shard/);
  }
  assert.doesNotThrow(() => checkArgs({ ...good, shard: '4/4' }, ['claim a task']));
  assert.throws(() => checkArgs({ ...good, only: 'nothing' }, ['claim a task']), /matches no action/);
  // Every planted fault needs its own actions, so faults mode always runs them all.
  assert.throws(() => checkArgs({ ...good, mode: 'faults' }, ['claim a task']), /--only can't be used/);
  assert.doesNotThrow(() => checkArgs({ ...good, mode: 'faults', only: '' }, ['claim a task']));
});
