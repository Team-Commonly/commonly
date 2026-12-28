import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepare, talkOf, version } from '../arms/concord.mjs';
import { getArm } from '../arms/index.mjs';

const message = (messageId, senderAgentId, content) => ({ messageId, senderAgentId, content, createdAt: '2026-01-01T00:00:00.000Z' });

test('a message keeps its place when a later read lists it elsewhere', () => {
  const read = talkOf();
  read([message('b', 'owner-1', 'first')]);
  const lines = read([message('a', 'owner-2', 'second'), message('b', 'owner-1', 'first')]);
  assert.deepEqual(lines.map((l) => `${l.from}: ${l.text}`), ['owner-1: first', 'owner-2: second']);
});

test('the version on record is the one the lock file pins', () => {
  assert.equal(version().version, '0.29.1');
  assert.match(version().integrity, /^sha512-/);
});

test('it runs on one machine only, and never installs outside CI', async () => {
  assert.deepEqual(getArm('concord').settings, ['one_machine']);
  const { CI } = process.env;
  delete process.env.CI;
  try {
    await assert.rejects(prepare(), /clean CI machine/);
  } finally {
    if (CI !== undefined) process.env.CI = CI;
  }
});
