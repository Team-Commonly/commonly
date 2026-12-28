import assert from 'node:assert/strict';
import { test } from 'node:test';
import { podTalk } from '../arms/commonly.mjs';

const message = (n, username = 'owner-1') => ({ id: String(n), createdAt: new Date(n * 1000).toISOString(), content: `line ${n}`, userId: { username } });
// A server that answers like the real one: the newest 200, or the newest 200
// before a given time.
const server = (all, asked = []) => async (query) => {
  asked.push(query);
  const before = new URLSearchParams(query).get('before');
  return all.filter((m) => !before || m.createdAt < before).slice(-200);
};

test('a pod longer than one page is read whole and in order, and then only what is new', async () => {
  const all = Array.from({ length: 450 }, (_, i) => message(i + 1));
  const talk = podTalk(['owner-1', 'owner-2']);
  assert.deepEqual((await talk.read(server(all))).map((m) => m.text), all.map((m) => m.content));

  all.push(message(451, 'owner-2'));
  const asked = [];
  const now = await talk.read(server(all, asked));
  assert.equal(asked.length, 1);
  assert.equal(now.length, 451);
  assert.deepEqual(now.at(-1), { at: all.at(-1).createdAt, from: 'owner-2', text: 'line 451' });
});

test('lines that no agent wrote are left out', async () => {
  const talk = podTalk(['owner-1', 'owner-2']);
  assert.deepEqual(await talk.read(server([message(1, 'commonly'), message(2)])), [{ at: message(2).createdAt, from: 'owner-1', text: 'line 2' }]);
});
