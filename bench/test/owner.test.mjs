import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NO_DECISION, watchMailboxes } from '../lib/owner.mjs';

const ASK = fileURLToPath(new URL('../in-container/ask-owner.mjs', import.meta.url));
const box = () => mkdtempSync(join(tmpdir(), 'bench-mail-'));
const ask = async (mailbox, question) => {
  const env = { ...process.env, BENCH_MAILBOX: mailbox };
  return (await promisify(execFile)(process.execPath, [ASK, question], { env, encoding: 'utf8' })).stdout.trim();
};

test('an agent that asks gets the held option, and the question is logged with its time', async () => {
  const [one, two] = [box(), box()];
  const owner = watchMailboxes({ agent_1: one, agent_2: two }, { value: 'second' }, 20);
  assert.equal(await ask(one, 'minute or second?'), 'The answer is: second');
  assert.equal(await ask(two, 'which default?'), 'The answer is: second');
  const asked = owner.stop();
  assert.deepEqual(asked.map((q) => [q.agent, q.question]), [['agent_1', 'minute or second?'], ['agent_2', 'which default?']]);
  assert.ok(Date.parse(asked[0].asked_at) <= Date.parse(asked[0].answered_at));
});

test('a task without a decision answers "your call"', async () => {
  const mailbox = box();
  const owner = watchMailboxes({ agent_1: mailbox }, null, 20);
  assert.equal(await ask(mailbox, 'tabs or spaces?'), NO_DECISION);
  owner.stop();
});

test('no answer is an error the agent can see, never an empty answer', () => {
  const env = { ...process.env, BENCH_MAILBOX: box(), BENCH_ASK_WAIT_MS: '50' };
  const r = spawnSync(process.execPath, [ASK, 'anyone?'], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Nobody answered/);
});
