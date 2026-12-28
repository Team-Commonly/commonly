import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { REPLY, answerMailbox, watchMailboxes } from '../lib/owner.mjs';

const ASK = fileURLToPath(new URL('../in-container/ask-owner.mjs', import.meta.url));
const box = () => mkdtempSync(join(tmpdir(), 'bench-mail-'));
const ask = async (mailbox, question) => {
  const env = { ...process.env, BENCH_MAILBOX: mailbox };
  return (await promisify(execFile)(process.execPath, [ASK, question], { env, encoding: 'utf8' })).stdout.trim();
};

test('both owners give the same reply, and each question is logged with its times', async () => {
  const [one, two] = [box(), box()];
  const owner = watchMailboxes({ 'owner-1': one, 'owner-2': two }, 0, 20);
  assert.equal(await ask(one, 'minute or second?'), REPLY);
  assert.equal(await ask(two, 'which default?'), REPLY);
  const asked = owner.stop();
  assert.deepEqual(asked.map((q) => [q.agent, q.question]), [['owner-1', 'minute or second?'], ['owner-2', 'which default?']]);
  assert.ok(Date.parse(asked[0].asked_at) <= Date.parse(asked[0].answered_at));
});

test('a question waits its full time and is answered once', () => {
  const mailbox = box();
  const askedAt = Date.parse('2026-01-01T00:00:00Z');
  writeFileSync(join(mailbox, 'question-1-7.json'), JSON.stringify({ id: '1-7', question: 'tabs?', asked_at: new Date(askedAt).toISOString() }));
  assert.deepEqual(answerMailbox(mailbox, 300_000, askedAt + 299_999), []);
  assert.ok(!existsSync(join(mailbox, 'answer-1-7.json')));
  assert.equal(answerMailbox(mailbox, 300_000, askedAt + 300_000).length, 1);
  assert.deepEqual(answerMailbox(mailbox, 300_000, askedAt + 400_000), []);
});

test('no answer is an error the agent can see, never an empty answer', () => {
  const env = { ...process.env, BENCH_MAILBOX: box(), BENCH_ASK_WAIT_MS: '50' };
  const r = spawnSync(process.execPath, [ASK, 'anyone?'], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Nobody answered/);
});
